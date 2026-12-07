import { Camera, CameraOff } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../ui/common";
import { visionApi, type CaptureContext, type VisionSession } from "./api";
import { useWorkcellCamera } from "./CameraSystem";
import { ManualInspection } from "./ManualInspection";
import { status } from "./presentation";
import "./camera.css";

export function CameraCapture({ onCaptured, extraActions }: {
  onCaptured(record: VisionSession): void;
  extraActions?: ReactNode;
}) {
  const camera = useWorkcellCamera();
  const video = useRef<HTMLVideoElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; failed?: boolean }>();
  const [target, setTarget] = useState<CaptureContext>();
  const [review, setReview] = useState<{ id: string; imageUrl: string; cycleId?: string }>();
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    element.srcObject = camera.stream ?? null;
    if (camera.stream) void element.play().catch(() => {});
    return () => { element.srcObject = null; };
  }, [camera.stream]);
  useEffect(() => {
    if (!camera.online) return;
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      try {
        const current = await visionApi.captureContext(controller.signal);
        if (!controller.signal.aborted) setTarget(current);
      } catch {
        if (!controller.signal.aborted) setTarget(undefined);
      }
      if (!controller.signal.aborted) timer = window.setTimeout(refresh, 1000);
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [camera.online]);

  function showRecord(record: VisionSession, cycleId?: string | null) {
    onCaptured(record);
    setFeedback({ text: (cycleId ? "工件 " : "独立采图 ") + record.workpiece + " · " + status(record.captures[0]) });
  }

  async function capture() {
    if (pending.current || review || !camera.online || !camera.canCapture) return;
    pending.current = true;
    setBusy(true);
    setFeedback(undefined);
    try {
      const context = await visionApi.captureContext();
      if (!context.token) throw new Error(context.reason || "工件绑定暂不可用");
      if (target && target.token !== context.token) {
        setTarget(context);
        throw new Error("当前工件已切换，请核对编号后重新拍照");
      }
      const id = crypto.randomUUID();
      if (context.manualReview) {
        if (context.triggerId && !(await visionApi.manualInspection(context.triggerId)).decided) {
          camera.openTriggerReview();
          return;
        }
        const image = await camera.captureForReview(id);
        const photo = await visionApi.stageManualInspection(id, image, undefined, context.token);
        if (!photo.imageUrl) throw new Error("无法读取本次质检照片，请重试。");
        setReview({ id, imageUrl: photo.imageUrl, cycleId: context.cycleId ?? undefined });
      } else {
        showRecord(await visionApi.cameraCapture(await camera.snapshot(), context.token, id), context.cycleId);
      }
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : "拍照失败", failed: true });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <div className="camera-capture">
    <div className="camera-feed">
      <video ref={video} autoPlay muted playsInline hidden={!camera.stream} aria-label="USB 摄像头实时预览" />
      {camera.preview && <img key={camera.preview} src={camera.preview} alt="USB 摄像头实时预览"
        onError={() => camera.previewFailed(camera.preview)} />}
      {!camera.online && <div className="camera-placeholder">
        <CameraOff aria-hidden="true" size={28} />
        <span role="status">{camera.problem || (camera.opening ? "正在检测 USB 摄像头…" : "未接入 USB 摄像头")}</span>
        <Button disabled={camera.opening} onClick={camera.detectConnection}>检测连接</Button>
      </div>}
    </div>
    <div className="camera-actions">
      <div className="camera-action-status">
        {camera.online && target && <span>{target.cycleId ? "当前工件 " + target.cycleId :
          target.mode === "standalone" ? "独立采图" : target.reason}</span>}
        {camera.online && target?.manualReview && <span>拍照后由操作员判定。</span>}
        {camera.online && camera.problem && <span role="status" className="muted">{camera.problem}</span>}
        {feedback && <span role={feedback.failed ? "alert" : "status"} className={feedback.failed ? "text-review" : "camera-feedback-ok"}>
          {feedback.text}
        </span>}
      </div>
      <div className="camera-action-buttons">
        {extraActions}
        <Button className="camera-action" tone="accent" icon={<Camera size={17} />}
          disabled={!camera.online || !camera.canCapture || busy || Boolean(review)} onClick={() => void capture()}>
          {busy ? "保存中…" : "拍照"}
        </Button>
      </div>
    </div>
    {review && <ManualInspection key={review.id} cycleId={review.cycleId} imageUrl={review.imageUrl}
      cameraProblem={camera.problem} detectCamera={camera.detectConnection} cameraReady={camera.canCapture}
      onDecide={async verdict => {
        const record = await visionApi.decideManualInspection(review.id, verdict);
        setReview(undefined);
        showRecord(record, review.cycleId);
      }} />}
  </div>;
}
