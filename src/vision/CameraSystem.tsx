import { createContext, useContext, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import type { OperationAnnouncement } from "../sim/types";
import { Notice } from "../ui/common";
import { visionApi, type ManualVerdict } from "./api";
import { ManualInspection } from "./ManualInspection";
import { useUsbCamera } from "./useUsbCamera";

const CameraContext = createContext<(ReturnType<typeof useUsbCamera> & {
  captureForInspection(): Promise<Blob>;
  captureForReview(id: string, robotManual?: boolean): Promise<Blob>;
  announceDiagnostics(text: string): void;
  openTriggerReview(): void;
}) | null>(null);

interface OperatorReview {
  triggerId: string;
  cycleId?: string;
  imageUrl?: string;
  presetImages?: Partial<Record<ManualVerdict, string>>;
  error?: string;
}

export function useWorkcellCamera() {
  const camera = useContext(CameraContext);
  if (!camera) throw new Error("相机服务尚未初始化");
  return camera;
}

export function CameraSystem({ enabled, triggerId, simulationCaptureId, onAnnouncement, children }: {
  enabled: boolean;
  triggerId: string | null;
  simulationCaptureId?: string | null;
  onAnnouncement: (event: OperationAnnouncement) => void;
  children: ReactNode;
}) {
  const camera = useUsbCamera(enabled);
  const submitted = useRef<string | null>(null);
  const simulated = useRef<string | null>(null);
  const [notice, setNotice] = useState("");
  const [review, setReview] = useState<OperatorReview | null>(null);
  const [attempt, setAttempt] = useState(0);
  async function captureFrame(id: string = crypto.randomUUID(), manualReview = false) {
    onAnnouncement({ id: `camera-start-${id}`, text: "正在质检。", observedAtMs: Date.now() });
    const image = await camera.snapshot();
    onAnnouncement({ id: `camera-end-${id}`,
      text: manualReview ? "拍照完成，请人工判定。" : "质检完成。", observedAtMs: Date.now() });
    return image;
  }
  const readFrame = useEffectEvent(captureFrame);
  const readSimulationFrame = useEffectEvent(() => camera.snapshot());

  useEffect(() => {
    if (!simulationCaptureId || !camera.canCapture || simulated.current === simulationCaptureId) return;
    simulated.current = simulationCaptureId;
    void (async () => {
      try {
        const image = await readSimulationFrame();
        await visionApi.simulationCapture(simulationCaptureId, image);
      } catch {
        await visionApi.simulationCapture(simulationCaptureId).catch(() => {});
      }
    })();
  }, [simulationCaptureId, camera.canCapture]);

  useEffect(() => {
    if (!triggerId || submitted.current === triggerId) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      let pending: OperatorReview | undefined;
      try {
        const context = await visionApi.captureContext(controller.signal);
        if (controller.signal.aborted || !context.token || context.triggerId !== triggerId) return;
        if (context.manualReview) {
          pending = { triggerId, cycleId: context.cycleId ?? undefined };
          setReview(pending);
          let photo = await visionApi.manualInspection(triggerId, controller.signal);
          if (controller.signal.aborted) return;
          pending = { ...pending, presetImages: photo.presetImages };
          setReview(pending);
          if (!photo.decided && !photo.imageUrl && camera.canCapture) {
            const image = await readFrame(triggerId, true);
            if (controller.signal.aborted) return;
            photo = await visionApi.stageManualInspection(triggerId, image, controller.signal);
            if (controller.signal.aborted) return;
          }
          if (photo.decided || photo.imageUrl) submitted.current = triggerId;
          setReview(photo.decided ? null : { ...pending, presetImages: photo.presetImages, imageUrl: photo.imageUrl ?? undefined });
          return;
        }
        const reportMissingPhoto = async () => {
          const preset = await visionApi.reportPreset(triggerId, controller.signal);
          if (!controller.signal.aborted) setNotice(preset.inspection
            ? "相机未取得现场照片，已生成预设图报告。" : "已收到拍照信号，USB 相机尚无可用画面。");
        };
        if (!camera.canCapture) {
          await reportMissingPhoto();
          return;
        }
        let image: Blob;
        try {
          image = await readFrame(triggerId);
        } catch {
          await reportMissingPhoto();
          return;
        }
        if (controller.signal.aborted) return;
        await visionApi.cameraCapture(image, context.token, triggerId, triggerId);
        submitted.current = triggerId;
        setNotice("");
      } catch (error) {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : "拍照质检失败";
          if (pending) setReview({ ...pending, error: message });
          else setNotice(message);
        }
      }
    }, camera.canCapture ? 120 : 1500);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [triggerId, camera.canCapture, attempt]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  async function decide(id: string, verdict: ManualVerdict) {
    try {
      await visionApi.decideManualInspection(id, verdict);
    } catch (error) {
      const status = await visionApi.manualInspection(id, AbortSignal.timeout(2500)).catch(() => null);
      if (!status?.decided) throw error;
      setNotice("本次质检已完成，请在质检记录查看已提交的判定。");
    }
    setReview(current => current?.triggerId === id ? null : current);
  }

  return <CameraContext.Provider value={{ ...camera, captureForInspection: () => captureFrame(),
    announceDiagnostics: text => onAnnouncement({ id: crypto.randomUUID(), text, observedAtMs: Date.now(), kind: "diagnostic" }),
    captureForReview: (id, robotManual) => robotManual ? camera.snapshot() : captureFrame(id, true),
    openTriggerReview: () => setAttempt(value => value + 1) }}>
    <video ref={camera.video} muted playsInline hidden aria-hidden="true" />
    {children}
    {notice && <div className="app-notice"><Notice>{notice}</Notice></div>}
    {review && review.triggerId === triggerId && <ManualInspection key={triggerId}
      cycleId={review.cycleId} imageUrl={review.imageUrl} presetImages={review.presetImages} acquisitionError={review.error}
      cameraProblem={camera.problem} detectCamera={camera.detectConnection} cameraReady={camera.canCapture}
      retryCapture={() => setAttempt(value => value + 1)} onDecide={verdict => decide(review.triggerId, verdict)} />}
  </CameraContext.Provider>;
}
