import { useCallback, useEffect, useRef, useState } from "react";
import { encodePhoto, type PhotoCompression } from "./cameraPhoto";
import { localHost } from "../ui/assistantLan";
import { cameraApi, type CameraStats } from "./api";

const usb = /usb|uvc|industrial|工业/i;

function usbInput(devices: readonly MediaDeviceInfo[]) {
  return devices.find(device => device.kind === "videoinput" && device.deviceId && usb.test(device.label));
}

function accessDenied(error: unknown) {
  return error instanceof DOMException && ["NotAllowedError", "SecurityError"].includes(error.name);
}

function cameraError(error: unknown) {
  if (accessDenied(error)) return "相机访问未获授权，请检查浏览器与系统的相机权限";
  if (error instanceof DOMException) {
    if (error.name === "NotReadableError") return "无法读取相机，请关闭占用相机的应用";
    if (["NotFoundError", "OverconstrainedError"].includes(error.name)) return "所选 USB 相机不可用";
    if (error.name === "NotSupportedError") return "当前浏览器不支持访问这台 USB 相机";
  }
  return error instanceof Error ? error.message : "无法连接 USB 相机";
}

// An empty annotation selection follows the workstation. A specific browser
// input remains available for collecting samples with a different camera.
export function useUsbCamera(enabled: boolean, annotationDevice?: string) {
  const annotation = annotationDevice !== undefined;
  const video = useRef<HTMLVideoElement>(null);
  const hosted = useRef<string | null>(null);
  const previewFailed = useRef<(url: string) => void>(() => {});
  const detectConnection = useRef(() => {});
  const [preview, setPreview] = useState<{ url: string; token: string }>();
  const [settings, setSettings] = useState<MediaTrackSettings>();
  const [rtcToken, setRtcToken] = useState<string>();
  const [stats, setStats] = useState<CameraStats>();
  const [label, setLabel] = useState("");
  const [online, setOnline] = useState(false);
  const [canCapture, setCanCapture] = useState(false);
  const [opening, setOpening] = useState(enabled);
  const [problem, setProblem] = useState("");
  const [stream, setStream] = useState<MediaStream>();

  useEffect(() => {
    setPreview(undefined);
    setRtcToken(undefined);
    setStream(undefined);
    setOnline(false);
    setCanCapture(false);
    setOpening(enabled);
    setProblem("");
    setSettings(undefined);
    setStats(undefined);
    setLabel("");
    if (!enabled) return;
    const controller = new AbortController();
    const element = video.current;
    const media = navigator.mediaDevices;
    let browserStream: MediaStream | undefined;
    let browserEvents: AbortController | undefined;
    let busy = false;
    let rescanQueued = false;
    let browserAccessRequested = annotation;
    let browserAccessDenied = false;
    const remoteStation = annotation && !annotationDevice && !localHost();
    let hostedAttempted = false;
    let hostedProblem = "";
    let pageHidden = false;
    let timer: number;
    let healthFailures = 0;
    let previewUrl = "";
    let previewAttempts = 0;
    let previewRetry: number | undefined;
    let muteTimer: number | undefined;

    function release() {
      window.clearTimeout(previewRetry);
      window.clearTimeout(muteTimer);
      previewRetry = undefined;
      previewAttempts = 0;
      previewUrl = "";
      healthFailures = 0;
      const token = hosted.current;
      hosted.current = null;
      if (token) void cameraApi.close(token).catch(() => {});
      const previousStream = browserStream;
      browserStream = undefined;
      browserEvents?.abort();
      browserEvents = undefined;
      previousStream?.getTracks().forEach(track => track.stop());
      if (element) element.srcObject = null;
    }

    function disconnect(message: string) {
      release();
      setSettings(undefined);
      setStats(undefined);
      setLabel("");
      setStream(undefined);
      setPreview(undefined);
      setRtcToken(undefined);
      setOnline(false);
      setCanCapture(false);
      setProblem(message);
    }

    function showHostedPreview(token: string) {
      const query = new URLSearchParams();
      if (annotation && !remoteStation) query.set("fps", "15");
      if (previewAttempts) query.set("retry", String(previewAttempts));
      previewUrl = cameraApi.preview(token) + (query.size ? "?" + query : "");
      setPreview({ url: previewUrl, token });
    }

    async function checkHosted(token: string) {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]);
        const status = await cameraApi.stats(token, signal);
        if (hosted.current !== token || controller.signal.aborted) return;
        healthFailures = 0;
        setStats(status);
        if (annotation) {
          const fps = Math.round(status.fps);
          setSettings(prev => !prev || prev.frameRate === fps ? prev : { ...prev, frameRate: fps });
        }
        const fresh = status.fresh !== false;
        setCanCapture(fresh);
        setProblem(fresh ? "" : status.recovering ? "正在重新连接 USB 相机" : "USB 相机暂未输出画面，正在恢复");
      } catch (error) {
        if (hosted.current !== token || controller.signal.aborted) return;
        if (++healthFailures >= 2) {
          hostedAttempted = false;
          disconnect(cameraError(error));
        } else {
          setStats(undefined);
          setCanCapture(false);
          setProblem("正在恢复 USB 相机连接");
        }
      }
    }

    async function connectHosted() {
      hostedAttempted = true;
      try {
        let deviceId = "workstation";
        if (!remoteStation) {
          const result = await cameraApi.devices(controller.signal);
          if (controller.signal.aborted || pageHidden || !result.native || !result.devices.length) return false;
          deviceId = result.devices[0].deviceId;
        }
        setOpening(true);
        setProblem("");
        const opened = await (remoteStation ? cameraApi.openAnnotation() : cameraApi.open(deviceId));
        if (controller.signal.aborted || pageHidden) {
          void cameraApi.close(opened.token).catch(() => {});
          return false;
        }
        hosted.current = opened.token;
        showHostedPreview(opened.token);
        if (remoteStation && opened.webRtc) setRtcToken(opened.token);
        setCanCapture(opened.fresh !== false);
        setStats(opened);
        setLabel(opened.label);
        setSettings({ deviceId, width: opened.width, height: opened.height, frameRate: opened.fps });
        setOnline(true);
        hostedProblem = "";
        return true;
      } catch (error) {
        hostedProblem = cameraError(error);
        return false;
      }
    }

    async function refresh() {
      if (busy || controller.signal.aborted || pageHidden) return;
      busy = true;
      window.clearTimeout(timer);
      const requestAccess = browserAccessRequested;
      browserAccessRequested = false;
      try {
        const token = hosted.current;
        if (token) {
          await checkHosted(token);
          return;
        }
        if (browserStream) return;

        if (!annotationDevice && !hostedAttempted && await connectHosted()) return;
        if (controller.signal.aborted || pageHidden || browserAccessDenied) return;
        if (remoteStation) {
          setProblem(hostedProblem || "未连接工作站相机，请重新连接");
          return;
        }
        const inputs = element && typeof media?.enumerateDevices === "function"
          ? await media.enumerateDevices().catch(() => []) : [];
        if (controller.signal.aborted || pageHidden) return;
        const hasNamedCamera = inputs.some(input => input.kind === "videoinput" && input.deviceId && input.label);
        let device = annotationDevice ? undefined : usbInput(inputs);
        if (!element || !media?.getUserMedia) {
          throw new Error(hostedProblem || (window.isSecureContext ? "当前浏览器不支持相机访问" : "相机需要本机地址或 HTTPS 页面"));
        }
        if (!annotationDevice && !device && !hasNamedCamera && requestAccess && media.enumerateDevices) {
          setProblem("请在浏览器提示中允许相机访问");
          const permissionStream = await media.getUserMedia({ video: true, audio: false });
          try {
            if (controller.signal.aborted || pageHidden) return;
            device = usbInput(await media.enumerateDevices());
          } finally {
            permissionStream.getTracks().forEach(track => track.stop());
          }
        }
        if (controller.signal.aborted || pageHidden) return;
        if (!device && !annotationDevice) {
          setProblem(annotation ? "未检测到工作站相机，请检查 USB 连接或选择其他输入设备。" :
            hasNamedCamera || requestAccess ? "未检测到 USB 工业相机" : "点击检测连接并允许相机访问");
          return;
        }
        const deviceId = annotationDevice === "default" ? undefined : annotationDevice || device?.deviceId;
        setOpening(true);
        setProblem("");
        const stream = await media.getUserMedia({
          video: { deviceId: deviceId ? { exact: deviceId } : undefined, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
          audio: false,
        });
        if (controller.signal.aborted || pageHidden) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }
        browserStream = stream;
        const track = stream.getVideoTracks()[0];
        if (!track || (deviceId && track.getSettings().deviceId && track.getSettings().deviceId !== deviceId)) {
          throw new Error("浏览器未打开所选的 USB 相机");
        }
        function reconnect() {
          if (browserStream !== stream || controller.signal.aborted) return;
          hostedAttempted = false;
          disconnect("USB 相机画面中断，正在重新连接");
          rescan();
        }
        function onMute() {
          if (browserStream !== stream || controller.signal.aborted) return;
          setCanCapture(false);
          setProblem("USB 相机暂未输出画面，正在恢复");
          window.clearTimeout(muteTimer);
          muteTimer = window.setTimeout(() => {
            if (track.muted) reconnect();
          }, 6000);
        }
        browserEvents = new AbortController();
        const signal = browserEvents.signal;
        track.addEventListener("ended", reconnect, { once: true, signal });
        track.addEventListener("mute", onMute, { signal });
        track.addEventListener("unmute", () => {
          if (browserStream !== stream || controller.signal.aborted) return;
          window.clearTimeout(muteTimer);
          setCanCapture(true);
          setProblem("");
        }, { signal });
        element.srcObject = stream;
        if (track.muted) onMute();
        await element.play();
        if (browserStream !== stream || controller.signal.aborted) return;
        setSettings({ ...track.getSettings(), width: element.videoWidth, height: element.videoHeight });
        setLabel(track.label || "浏览器相机");
        setStream(stream);
        setCanCapture(!track.muted);
        setOnline(true);
      } catch (error) {
        if (!controller.signal.aborted && !pageHidden) {
          if (accessDenied(error)) browserAccessDenied = true;
          disconnect(cameraError(error));
        }
      } finally {
        busy = false;
        if (!controller.signal.aborted && !pageHidden) {
          if (!rescanQueued) setOpening(false);
          timer = window.setTimeout(refresh, rescanQueued ? 0 : hosted.current ? 1000 : 2000);
          rescanQueued = false;
        }
      }
    }

    function rescan() {
      browserAccessDenied = false;
      if (busy) rescanQueued = true;
      else void refresh();
    }

    detectConnection.current = () => {
      browserAccessRequested = true;
      if (annotation && !busy) disconnect("");
      if (annotation || !element || !media?.getUserMedia || !hostedProblem) hostedAttempted = false;
      setOpening(true);
      rescan();
    };
    previewFailed.current = (url) => {
      const token = hosted.current;
      if (!token || url !== previewUrl || previewRetry !== undefined || controller.signal.aborted) return;
      // An interrupted image stream can reconnect to the same capture session.
      const delay = Math.min(2000, 250 * 2 ** Math.min(previewAttempts, 3));
      previewRetry = window.setTimeout(() => {
        previewRetry = undefined;
        if (hosted.current !== token || controller.signal.aborted) return;
        previewAttempts++;
        showHostedPreview(token);
      }, delay);
    };
    void refresh();
    function deviceChanged() {
      if (!hosted.current && !browserStream) hostedAttempted = false;
      rescan();
    }
    function pageHide() {
      pageHidden = true;
      window.clearTimeout(timer);
      hostedAttempted = false;
      disconnect("");
    }
    function pageShow(event: PageTransitionEvent) {
      if (event.persisted) {
        pageHidden = false;
        rescan();
      }
    }
    window.addEventListener("pagehide", pageHide);
    window.addEventListener("pageshow", pageShow);
    media?.addEventListener("devicechange", deviceChanged);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", pageHide);
      window.removeEventListener("pageshow", pageShow);
      media?.removeEventListener("devicechange", deviceChanged);
      previewFailed.current = () => {};
      detectConnection.current = () => {};
      release();
    };
  }, [enabled, annotation, annotationDevice]);

  const snapshot = useCallback(async (compression?: PhotoCompression) => {
    if (!canCapture) throw new Error("相机还未输出可用图像");
    if (hosted.current) {
      const frame = await cameraApi.frame(hosted.current);
      if (!compression) return frame;
      const bitmap = await createImageBitmap(frame);
      try { return await encodePhoto(bitmap, bitmap.width, bitmap.height, compression); }
      finally { bitmap.close(); }
    }
    const element = video.current;
    const track = stream?.getVideoTracks()[0];
    if (!online || !element || !track || track.muted || track.readyState === "ended" ||
      element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !element.videoWidth) {
      throw new Error("相机还未输出可用图像");
    }
    return encodePhoto(element, element.videoWidth, element.videoHeight, compression);
  }, [canCapture, online, stream]);

  const subscribers = stats ? stats.subscribers ?? 1 : 0;
  return { video, stream, settings, stats, subscribers, label, rtcToken, preview: preview?.url ?? "", previewToken: preview?.token,
    previewFailed: (url: string) => previewFailed.current(url),
    detectConnection: () => detectConnection.current(), online, canCapture, opening, problem, snapshot };
}
