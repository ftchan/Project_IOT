import { useCallback, useEffect, useState } from "react";
import type { PhotoCompression } from "../vision/cameraPhoto";
import { useUsbCamera } from "../vision/useUsbCamera";
import { localHost } from "../ui/assistantLan";

export function useCaptureCamera(active: boolean) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [choice, select] = useState(() => localHost() ? "" : "default");
  const [visible, setVisible] = useState(!document.hidden);
  const camera = useUsbCamera(active, choice);
  const { snapshot, stream } = camera;

  useEffect(() => {
    if (!active) return;
    const update = () => setVisible(!document.hidden);
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [active]);

  useEffect(() => {
    const media = navigator.mediaDevices;
    if (!active || !media?.enumerateDevices) return;
    let disposed = false;
    async function scan() {
      const list = await media.enumerateDevices().catch(() => []);
      if (!disposed) setDevices(list.filter(d => d.kind === "videoinput" && d.deviceId && d.deviceId !== "default"));
    }
    void scan();
    media.addEventListener?.("devicechange", scan);
    return () => {
      disposed = true;
      media.removeEventListener?.("devicechange", scan);
    };
  }, [active, stream]);

  const photograph = useCallback(async (compression?: PhotoCompression) => {
    const photo = await snapshot(compression);
    const name = "PCB_" + new Date().toISOString().replace(/[-:.TZ]/g, "") + ".jpg";
    return new File([photo], name, { type: photo.type });
  }, [snapshot]);

  return {
    ...camera, devices, select, deviceId: choice, photograph,
    settings: camera.canCapture ? camera.settings : undefined,
    preview: visible ? camera.preview : "",
  };
}
