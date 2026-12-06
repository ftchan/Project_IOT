import { useEffect, useRef, useState } from "react";
import { cameraApi } from "./api";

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

export function useUsbCamera(enabled: boolean) {
  const video = useRef<HTMLVideoElement>(null);
  const hosted = useRef<string | null>(null);
  const previewFailed = useRef<(url: string) => void>(() => {});
  const detectConnection = useRef(() => {});
  const [preview, setPreview] = useState("");
  const [online, setOnline] = useState(false);
  const [canCapture, setCanCapture] = useState(false);
  const [opening, setOpening] = useState(enabled);
  const [problem, setProblem] = useState("");
  const [stream, setStream] = useState<MediaStream>();

  useEffect(() => {
    if (!enabled) {
      setPreview("");
      setStream(undefined);
      setOnline(false);
      setCanCapture(false);
      setOpening(false);
      setProblem("");
      return;
    }
    const controller = new AbortController();
    const element = video.current;
    const media = navigator.mediaDevices;
    let browserStream: MediaStream | undefined;
    let browserEvents: AbortController | undefined;
    let busy = false;
    let rescanQueued = false;
    let browserAccessRequested = false;
    let browserAccessDenied = false;
    let hostedAttempted = false;
    let hostedProblem = "";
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
      setStream(undefined);
      setPreview("");
      setOnline(false);
      setCanCapture(false);
      setProblem(message);
    }

    function showHostedPreview(token: string) {
      previewUrl = cameraApi.preview(token) + (previewAttempts ? "?retry=" + previewAttempts : "");
      setPreview(previewUrl);
    }

    async function checkHosted(token: string) {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]);
        const status = await cameraApi.stats(token, signal);
        if (hosted.current !== token || controller.signal.aborted) return;
        healthFailures = 0;
        const fresh = status.fresh !== false;
        setCanCapture(fresh);
        setProblem(fresh ? "" : status.recovering ? "正在重新连接 USB 相机" : "USB 相机暂未输出画面，正在恢复");
      } catch (error) {
        if (hosted.current !== token || controller.signal.aborted) return;
        if (++healthFailures >= 2) {
          hostedAttempted = false;
          disconnect(cameraError(error));
        } else {
          setCanCapture(false);
          setProblem("正在恢复 USB 相机连接");
        }
      }
    }

    async function connectHosted() {
      hostedAttempted = true;
      try {
        const result = await cameraApi.devices(controller.signal);
        if (controller.signal.aborted || !result.native) return false;
        const device = result.devices[0];
        if (!device) return false;
        setOpening(true);
        setProblem("");
        const opened = await cameraApi.open(device.deviceId);
        if (controller.signal.aborted) {
          void cameraApi.close(opened.token).catch(() => {});
          return false;
        }
        hosted.current = opened.token;
        showHostedPreview(opened.token);
        setCanCapture(true);
        setOnline(true);
        hostedProblem = "";
        return true;
      } catch (error) {
        hostedProblem = cameraError(error);
        return false;
      }
    }

    async function refresh() {
      if (busy || controller.signal.aborted) return;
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

        const inputs = element && typeof media?.enumerateDevices === "function"
          ? await media.enumerateDevices().catch(() => []) : [];
        if (controller.signal.aborted) return;
        const hasNamedCamera = inputs.some(input => input.kind === "videoinput" && input.deviceId && input.label);
        let device = usbInput(inputs);
        if (!device && !hostedAttempted && await connectHosted()) return;
        if (controller.signal.aborted || browserAccessDenied) return;
        if (!element || !media?.getUserMedia) {
          throw new Error(hostedProblem || (window.isSecureContext ? "当前浏览器不支持相机访问" : "相机需要本机地址或 HTTPS 页面"));
        }
        if (!device && !hasNamedCamera && requestAccess) {
          setProblem("请在浏览器提示中允许相机访问");
          const permissionStream = await media.getUserMedia({ video: true, audio: false });
          try {
            if (controller.signal.aborted) return;
            device = usbInput(await media.enumerateDevices());
          } finally {
            permissionStream.getTracks().forEach(track => track.stop());
          }
        }
        if (controller.signal.aborted) return;
        if (!device) {
          setProblem(hasNamedCamera || requestAccess ? "未检测到 USB 工业相机" : "点击检测连接并允许相机访问");
          return;
        }
        const { deviceId } = device;
        setOpening(true);
        setProblem("");
        const stream = await media.getUserMedia({
          video: { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
          audio: false,
        });
        if (controller.signal.aborted) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }
        browserStream = stream;
        const track = stream.getVideoTracks()[0];
        if (!track || (track.getSettings().deviceId && track.getSettings().deviceId !== deviceId)) {
          throw new Error("浏览器未打开所选的 USB 相机");
        }
        function reconnect() {
          if (browserStream !== stream || controller.signal.aborted) return;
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
        setStream(stream);
        setCanCapture(!track.muted);
        setOnline(true);
      } catch (error) {
        if (!controller.signal.aborted) {
          if (accessDenied(error)) browserAccessDenied = true;
          disconnect(cameraError(error));
        }
      } finally {
        busy = false;
        if (!controller.signal.aborted) {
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
      if (!element || !media?.getUserMedia) hostedAttempted = false;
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
    media?.addEventListener("devicechange", rescan);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      media?.removeEventListener("devicechange", rescan);
      previewFailed.current = () => {};
      detectConnection.current = () => {};
      release();
    };
  }, [enabled]);

  async function snapshot() {
    if (!canCapture) throw new Error("相机还未输出可用图像");
    if (hosted.current) return cameraApi.frame(hosted.current);
    const element = video.current;
    if (!online || !element || element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !element.videoWidth) {
      throw new Error("相机还未输出可用图像");
    }
    const canvas = document.createElement("canvas");
    canvas.width = element.videoWidth;
    canvas.height = element.videoHeight;
    const drawing = canvas.getContext("2d");
    if (!drawing) throw new Error("无法读取相机画面");
    drawing.drawImage(element, 0, 0);
    return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error("无法编码相机图像"));
    }, "image/jpeg", 0.94));
  }

  return { video, stream, preview, previewFailed: (url: string) => previewFailed.current(url),
    detectConnection: () => detectConnection.current(), online, canCapture, opening, problem, snapshot };
}
