import { Camera, CameraOff, Image as ImageIcon, ScanLine } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../ui/common";
import { visionApi, type CaptureContext, type ManualInspectionStatus, type VisionSession } from "./api";
import { useWorkcellCamera } from "./CameraSystem";
import { ManualInspection } from "./ManualInspection";
import { captureDiagnosticFrame, ImageDiagnosticsDialog, type DiagnosticFrame } from "./ImageDiagnostics";
import { CameraMetrics } from "./CameraMetrics";
import { PreviewOverlay } from "./PreviewOverlay";
import { status } from "./presentation";
import "./camera.css";

export function CameraCapture({ onCaptured, settings, extraActions, reviewOnCapture = false, showImageCapture = false }: {
  onCaptured(record: VisionSession): void;
  settings?: ReactNode;
  extraActions?: ReactNode;
  reviewOnCapture?: boolean;
  showImageCapture?: boolean;
}) {
  const camera = useWorkcellCamera();
  const video = useRef<HTMLVideoElement>(null);
  const hostedImage = useRef<HTMLImageElement>(null);
  const [annotated, setAnnotated] = useState(true);
  const canAnnotate = camera.online && ["127.0.0.1", "localhost", "[::1]"].includes(window.location.hostname);
  const pending = useRef(false);
  const [action, setAction] = useState<"inspection" | "image">();
  const [feedback, setFeedback] = useState<{ text: string; failed?: boolean }>();
  const [imageProblem, setImageProblem] = useState("");
  const [target, setTarget] = useState<CaptureContext>();
  const [review, setReview] = useState<{ id: string; robotManual?: boolean; photo: ManualInspectionStatus; cycleId?: string; error?: string }>();
  const [frame, setFrame] = useState<{ photo: DiagnosticFrame; trigger: HTMLButtonElement }>();
  const canCapture = camera.canCapture || Boolean(target?.presetAvailable && (reviewOnCapture || target.manualReview));
  const busy = Boolean(action || review || frame);
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    element.srcObject = camera.stream ?? null;
    if (camera.stream) void element.play().catch(() => {});
    return () => { element.srcObject = null; };
  }, [camera.stream]);
  useEffect(() => {
    if (!camera.online && !reviewOnCapture) return;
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
  }, [camera.online, reviewOnCapture]);

  function showRecord(record: VisionSession, cycleId?: string | null) {
    onCaptured(record);
    setFeedback({ text: (cycleId ? "工件 " : "独立采图 ") + record.workpiece + " · " + status(record.captures[0]) });
  }

  async function capture() {
    if (pending.current || busy || !canCapture) return;
    pending.current = true;
    setAction("inspection");
    setFeedback(undefined);
    setImageProblem("");
    try {
      const context = await visionApi.captureContext();
      const binding = context.token ?? (reviewOnCapture ? "standalone" : null);
      if (!binding) throw new Error(context.reason || "工件绑定暂不可用");
      if (target && target.token !== context.token) {
        setTarget(context);
        throw new Error("当前工件已切换，请核对编号后重新拍照");
      }
      const id = crypto.randomUUID();
      if (reviewOnCapture || context.manualReview) {
        if (context.manualReview && context.triggerId && !(await visionApi.manualInspection(context.triggerId)).decided) {
          camera.openTriggerReview();
          return;
        }
        const image = camera.canCapture ? await camera.captureForReview(id, context.manualReview).catch(error => {
          if (!context.presetAvailable) throw error;
          return undefined;
        }) : undefined;
        const photo = await visionApi.stageManualInspection(id, image, undefined, binding);
        setReview({ id, photo, robotManual: context.manualReview, cycleId: context.cycleId ?? undefined,
          error: image ? undefined : "相机未取得现场照片。" });
      } else {
        showRecord(await visionApi.cameraCapture(await camera.captureForInspection(), binding, id), context.cycleId);
      }
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : "拍照失败", failed: true });
    } finally {
      pending.current = false;
      setAction(undefined);
    }
  }

  async function captureImage(trigger: HTMLButtonElement) {
    if (pending.current || busy || !camera.canCapture) return;
    pending.current = true;
    setAction("image");
    setImageProblem("");
    try {
      setFrame({ photo: await captureDiagnosticFrame(camera), trigger });
    } catch (error) {
      setImageProblem(error instanceof Error ? error.message : "图像采集失败");
    } finally {
      pending.current = false;
      setAction(undefined);
    }
  }

  return <div className="camera-capture">
    <div className="camera-feed">
      <video ref={video} autoPlay muted playsInline hidden={!camera.stream} aria-label="USB 摄像头实时预览" />
      {camera.preview && <img ref={hostedImage} key={camera.preview} src={camera.preview} alt="USB 摄像头实时预览"
        onError={() => camera.previewFailed(camera.preview)} />}
      {canAnnotate && annotated && camera.canCapture && !busy && <PreviewOverlay
        key={"overlay-" + (camera.preview || camera.stream?.id)} source={camera.preview ? hostedImage : video}
        token={camera.previewToken} tracking={camera.stats?.sharedTracking} />}
      {!camera.online && <div className="camera-placeholder">
        <CameraOff aria-hidden="true" size={28} />
        <span role="status">{camera.problem || (camera.opening ? "正在检测 USB 摄像头…" : "未接入 USB 摄像头")}</span>
        <Button disabled={camera.opening} onClick={camera.detectConnection}>检测连接</Button>
      </div>}
    </div>
    <CameraMetrics stats={camera.stats} />
    <div className="camera-actions">
      <div className="camera-action-status">
        {camera.online && camera.subscribers > 1 && <span className="camera-feedback-ok">
          {camera.label} · {camera.subscribers} 路共享</span>}
        {camera.online && target && <span>{target.cycleId ? "当前工件 " + target.cycleId :
          target.mode === "standalone" ? "独立采图" : target.reason}</span>}
        {(reviewOnCapture || target?.manualReview) && <span>拍照后选择 OK 或 NG。</span>}
        {camera.online && camera.problem && <span role="status" className="muted">{camera.problem}</span>}
        {feedback && <span role={feedback.failed ? "alert" : "status"} className={feedback.failed ? "text-review" : "camera-feedback-ok"}>
          {feedback.text}
        </span>}
        {imageProblem && <span role="alert" className="text-review">{imageProblem}</span>}
      </div>
      {settings}
      <div className="camera-action-buttons">
        {extraActions}
        {canAnnotate && <Button className="camera-action" icon={<ScanLine size={17} aria-hidden="true" />}
          aria-pressed={annotated} onClick={() => setAnnotated(value => !value)}>实时标注</Button>}
        {showImageCapture && <Button className="camera-action" icon={<ImageIcon size={17} aria-hidden="true" />}
          disabled={!camera.canCapture || busy} onClick={event => void captureImage(event.currentTarget)}>
          {action === "image" ? "采集中…" : "图像采集"}
        </Button>}
        <Button className="camera-action" tone="accent" icon={<Camera size={17} />}
          disabled={!canCapture || busy} onClick={() => void capture()}>
          {action === "inspection" ? "保存中…" : "拍照"}
        </Button>
      </div>
    </div>
    {review && <ManualInspection key={review.id} cycleId={review.cycleId} imageUrl={review.photo.imageUrl ?? undefined}
      precheckId={review.robotManual ? review.id : undefined}
      presetImages={review.photo.presetImages} acquisitionError={review.error} onCancel={() => setReview(undefined)}
      cameraProblem={camera.problem} detectCamera={camera.detectConnection} cameraReady={camera.canCapture}
      onDecide={async verdict => {
        const record = await visionApi.decideManualInspection(review.id, verdict);
        setReview(undefined);
        showRecord(record, review.cycleId);
      }} />}
    {frame && <ImageDiagnosticsDialog initial={frame.photo} trigger={frame.trigger} onClose={() => setFrame(undefined)} />}
  </div>;
}
