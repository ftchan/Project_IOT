import AVFoundation
import CoreImage
import Darwin
import Foundation
import IOKit.audio
import ImageIO

struct Mode {
    let format: AVCaptureDevice.Format
    let dimensions: CMVideoDimensions
    let duration: CMTime

    var fps: Double { 1 / duration.seconds }
    var area: Int { Int(dimensions.width) * Int(dimensions.height) }
}

func mode(for device: AVCaptureDevice) -> Mode? {
    let modes = device.formats.flatMap { format in
        let dimensions = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
        return format.videoSupportedFrameRateRanges.map { range in
            let duration = range.minFrameRate <= 30 && range.maxFrameRate > 30.05
                ? CMTime(value: 1, timescale: 30) : range.minFrameDuration
            return Mode(format: format, dimensions: dimensions, duration: duration)
        }
    }
    let standard = modes.filter { $0.dimensions.width <= 1920 && $0.dimensions.height <= 1200 }
    return (standard.isEmpty ? modes : standard).max {
        let lhs = min(Int($0.fps.rounded()), 30)
        let rhs = min(Int($1.fps.rounded()), 30)
        return lhs == rhs ? $0.area < $1.area : lhs < rhs
    }
}

func externalUSBDevices() -> [AVCaptureDevice] {
    let type: AVCaptureDevice.DeviceType
    if #available(macOS 14, *) { type = .external } else { type = .externalUnknown }
    return AVCaptureDevice.DiscoverySession(deviceTypes: [type], mediaType: .video, position: .unspecified)
        .devices.filter { $0.transportType == kIOAudioDeviceTransportTypeUSB }
}

struct CameraInfo: Encodable {
    let uid: String
    let label: String
    let width: Int32
    let height: Int32
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func connect(to path: String) -> Int32 {
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8CString)
    guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { fail("本机相机连接路径过长") }
    withUnsafeMutableBytes(of: &address.sun_path) { target in
        bytes.withUnsafeBytes { target.copyBytes(from: $0) }
    }
    let channel = socket(AF_UNIX, SOCK_STREAM, 0)
    guard channel >= 0 else { fail("无法建立本机相机连接") }
    let size = socklen_t(MemoryLayout<sockaddr_un>.size)
    let result = withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(channel, $0, size) }
    }
    guard result == 0 else { fail("无法连接工作站相机服务") }
    DispatchQueue.global(qos: .utility).async {
        var byte: UInt8 = 0
        while Darwin.read(channel, &byte, 1) > 0 {}
        exit(0)
    }
    return channel
}

func authorizeCamera() {
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized:
        return
    case .notDetermined:
        let ready = DispatchSemaphore(value: 0)
        AVCaptureDevice.requestAccess(for: .video) { _ in ready.signal() }
        ready.wait()
        guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else {
            fail("请在 macOS 系统设置的相机权限中允许 PCBA USB 相机")
        }
    default:
        fail("请在 macOS 系统设置的相机权限中允许 PCBA USB 相机")
    }
}

final class JPEGOutput: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    let context = CIContext(options: [.cacheIntermediates: false])
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    let destination: FileHandle

    init(destination: FileHandle) {
        self.destination = destination
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let pixels = sampleBuffer.imageBuffer else { return }
        let options = [CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.88]
        var image = CIImage(cvPixelBuffer: pixels)
        // Keep only acquisition values actually supplied with this frame.
        if let exif = CMGetAttachment(sampleBuffer, key: kCGImagePropertyExifDictionary,
                                      attachmentModeOut: nil) as? [String: Any] {
            let keys = [kCGImagePropertyExifExposureTime, kCGImagePropertyExifISOSpeedRatings,
                        kCGImagePropertyExifFocalLength] as [String]
            let acquisition = exif.filter { keys.contains($0.key) }
            if !acquisition.isEmpty {
                image = image.settingProperties([kCGImagePropertyExifDictionary as String: acquisition])
            }
        }
        guard let jpeg = context.jpegRepresentation(of: image, colorSpace: colorSpace, options: options) else { return }
        // A big-endian length precedes each JPEG on stdout.
        var length = UInt32(jpeg.count).bigEndian
        do {
            try destination.write(contentsOf: withUnsafeBytes(of: &length) { Data($0) })
            try destination.write(contentsOf: jpeg)
        } catch {
            exit(0)
        }
    }
}

let args = CommandLine.arguments
let devices = externalUSBDevices()
if args.count == 2 && args[1] == "--list" {
    let rows = devices.compactMap { device -> CameraInfo? in
        guard let selected = mode(for: device) else { return nil }
        return CameraInfo(uid: device.uniqueID, label: device.localizedName,
                          width: selected.dimensions.width, height: selected.dimensions.height)
    }
    FileHandle.standardOutput.write(try JSONEncoder().encode(rows))
    exit(0)
}

guard args.count == 4 && args[1] == "--capture",
      let device = devices.first(where: { $0.uniqueID == args[2] }),
      let selected = mode(for: device) else { fail("所选 USB 相机已断开或不支持采集") }

let channel = connect(to: args[3])
authorizeCamera()
let session = AVCaptureSession()
let delegate = JPEGOutput(destination: FileHandle(fileDescriptor: channel, closeOnDealloc: true))
let output = AVCaptureVideoDataOutput()
let queue = DispatchQueue(label: "vision.usb.camera")

let notifications = NotificationCenter.default
let deviceID = device.uniqueID
let disconnectObserver = notifications.addObserver(
    forName: AVCaptureDevice.wasDisconnectedNotification, object: nil, queue: nil
) { notice in
    guard let disconnected = notice.object as? AVCaptureDevice, disconnected.uniqueID == deviceID else { return }
    fail("macOS 报告 USB 相机已断开")
}
let runtimeErrorObserver = notifications.addObserver(
    forName: AVCaptureSession.runtimeErrorNotification, object: session, queue: nil
) { notice in
    let error = notice.userInfo?[AVCaptureSessionErrorKey] as? NSError
    fail(error.map { "AVFoundation 采集异常（\($0.domain) \($0.code)）" } ?? "AVFoundation 采集异常")
}

do {
    let input = try AVCaptureDeviceInput(device: device)
    session.beginConfiguration()
    guard session.canAddInput(input), session.canAddOutput(output) else { fail("无法配置所选的 USB 相机") }
    session.addInput(input)
    session.addOutput(output)
    if output.availableVideoPixelFormatTypes.contains(kCVPixelFormatType_32BGRA) {
        output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
    }
    output.alwaysDiscardsLateVideoFrames = true
    output.setSampleBufferDelegate(delegate, queue: queue)
    session.commitConfiguration()
    try device.lockForConfiguration()
    device.activeFormat = selected.format
    device.activeVideoMinFrameDuration = selected.duration
    device.activeVideoMaxFrameDuration = selected.duration
    device.unlockForConfiguration()
    session.startRunning()
    guard session.isRunning else { fail("USB 相机未能启动，请检查系统相机权限") }
    dispatchMain()
} catch {
    fail("无法打开所选的 USB 相机，请检查系统权限和相机占用")
}
