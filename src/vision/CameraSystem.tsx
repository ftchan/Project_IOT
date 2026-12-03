import { createContext, useContext, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { Notice } from "../ui/common";
import { visionApi } from "./api";
import { useUsbCamera } from "./useUsbCamera";

const CameraContext = createContext<ReturnType<typeof useUsbCamera> | null>(null);

export function useWorkcellCamera() {
  const camera = useContext(CameraContext);
  if (!camera) throw new Error("相机服务尚未初始化");
  return camera;
}

export function CameraSystem({ enabled, triggerId, children }: {
  enabled: boolean;
  triggerId: string | null;
  children: ReactNode;
}) {
  const camera = useUsbCamera(enabled);
  const submitted = useRef<string | null>(null);
  const [notice, setNotice] = useState("");
  const readFrame = useEffectEvent(() => camera.snapshot());

  useEffect(() => {
    if (!triggerId || submitted.current === triggerId) return;
    if (!camera.canCapture) {
      const timer = window.setTimeout(() => setNotice("已收到拍照信号，USB 相机尚无可用画面。"), 1200);
      return () => window.clearTimeout(timer);
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const context = await visionApi.captureContext(controller.signal);
        if (!context.token || context.triggerId !== triggerId) return;
        const image = await readFrame();
        if (controller.signal.aborted) return;
        submitted.current = triggerId;
        await visionApi.cameraCapture(image, context.token, triggerId, triggerId);
        setNotice("");
      } catch (error) {
        if (!controller.signal.aborted) {
          setNotice(error instanceof Error ? error.message : "拍照质检失败");
        }
      }
    }, 120);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [triggerId, camera.canCapture]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  return <CameraContext.Provider value={camera}>
    <video ref={camera.video} muted playsInline hidden aria-hidden="true" />
    {children}
    {notice && <div className="app-notice"><Notice>{notice}</Notice></div>}
  </CameraContext.Provider>;
}
