import { Check, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button, Notice } from "../ui/common";
import { visionApi, type ManualPrecheck, type ManualVerdict } from "./api";
import "./manual-inspection.css";

export function ManualInspection({ cycleId, imageUrl, presetImages, acquisitionError, cameraProblem, cameraReady, detectCamera,
  retryCapture, onDecide, onCancel, precheckId }: {
  precheckId?: string;
  cycleId?: string;
  imageUrl?: string;
  presetImages?: Partial<Record<ManualVerdict, string>>;
  acquisitionError?: string;
  cameraProblem: string;
  cameraReady: boolean;
  detectCamera(): void;
  retryCapture?(): void;
  onCancel?(): void;
  onDecide(verdict: ManualVerdict): Promise<void>;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const submitting = useRef(false);
  const [saving, setSaving] = useState(false);
  const [submissionError, setSubmissionError] = useState("");
  const [imageState, setImageState] = useState<"loading" | "ready" | "error">("loading");
  const [imageAttempt, setImageAttempt] = useState(0);
  const [precheck, setPrecheck] = useState<ManualPrecheck>();
  const [showMarks, setShowMarks] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const realPhotoReady = Boolean(imageUrl && imageState === "ready");
  const showPresets = !realPhotoReady && Boolean(presetImages?.ok || presetImages?.ng);
  const acquiring = cameraReady && !imageUrl && !acquisitionError;
  const hasEvidence = (verdict: ManualVerdict) => Boolean(realPhotoReady || (!acquiring && presetImages?.[verdict]));

  useEffect(() => {
    if (!precheckId || !imageUrl) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    // The preview stays in this dialog. Only the submitted verdict generates a spoken report.
    void visionApi.precheckManualInspection(precheckId, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
      .catch(() => ({ text: "实拍初检暂不可用，请质量人员复核。" }))
      .then(result => { if (!signal.aborted) setPrecheck(result); });
    return () => controller.abort();
  }, [precheckId, imageUrl]);

  async function choose(verdict: ManualVerdict) {
    if (submitting.current || !hasEvidence(verdict)) return;
    submitting.current = true;
    pending.current?.abort();
    setSaving(true);
    setSubmissionError("");
    try {
      await onDecide(verdict);
    } catch (error) {
      setSubmissionError(error instanceof Error ? error.message : "判定提交失败，请重试。");
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  function reloadPhoto() {
    setImageState("loading");
    setImageAttempt(value => value + 1);
  }

  const canDecide = (verdict: ManualVerdict) => !saving && hasEvidence(verdict);
  return <Dialog open>
    <DialogContent className="manual-inspection" overlayClassName="manual-inspection-overlay" showCloseButton={false}
      onInteractOutside={event => event.preventDefault()} onEscapeKeyDown={event => {
        event.preventDefault();
        if (!submitting.current) onCancel?.();
      }}
      onOpenAutoFocus={event => {
        event.preventDefault();
        title.current?.focus({ preventScroll: true });
      }}>
      <DialogHeader>
        <DialogTitle ref={title} tabIndex={-1}>人工质检</DialogTitle>
        <DialogDescription>{cycleId ? `工件 ${cycleId}` : "独立采图"} · {showPresets ? "选择 OK 或 NG，使用对应的下一张照片" : "查看现场照片，选择 OK 或 NG"}</DialogDescription>
      </DialogHeader>
      <div className="manual-inspection-photo">
        {imageUrl && <img key={imageAttempt} src={imageUrl + "?attempt=" + imageAttempt} alt="当前工件的现场质检原图"
          onLoad={() => setImageState("ready")} onError={() => setImageState("error")} />}
        {realPhotoReady && showMarks && precheck?.overlay &&
          <img className="manual-inspection-marks" src={precheck.overlay} alt="实拍初检胶路标注"
            onError={() => setShowMarks(false)} />}
        {showPresets ? <div className="manual-inspection-presets">
          {(["ok", "ng"] as const).map(verdict => presetImages?.[verdict] && <figure key={verdict}>
            <img src={presetImages[verdict]} alt={`${verdict.toUpperCase()} 预设照片`} />
            <figcaption>{verdict.toUpperCase()} 预设</figcaption>
          </figure>)}
        </div> : acquisitionError ? <div className="manual-inspection-message">
          <Notice>{acquisitionError}</Notice>
          {retryCapture && <Button onClick={retryCapture}>重试拍照</Button>}
        </div> : imageState === "error" ? <div className="manual-inspection-message">
          <Notice>无法显示质检照片。</Notice>
          <Button onClick={reloadPhoto}>重新加载照片</Button>
        </div> : imageState !== "ready" && <div className="manual-inspection-message">
          <p role="status">{imageUrl ? "正在加载质检原图…" : cameraProblem || "正在等待 USB 相机取图…"}</p>
          {!imageUrl && !cameraReady && <Button onClick={detectCamera}>检测相机</Button>}
        </div>}
      </div>
      <footer className="manual-inspection-actions">
        <div aria-live="polite">{submissionError ? <Notice>{submissionError}</Notice> : saving ? "正在提交判定…" :
          precheckId && imageUrl && realPhotoReady ? <div className="manual-inspection-precheck">
            <span>{precheck ? `实拍初检 · ${precheck.text.replace(/^实拍初检/, "")}` : "正在分析现场照片，可直接人工判定。"}</span>
            {precheck?.overlay && <Button tone="plain" aria-pressed={showMarks} onClick={() => setShowMarks(value => !value)}>
              {showMarks ? "查看原图" : "查看标注"}
            </Button>}
          </div> : null}</div>
        {onCancel && <Button className="manual-inspection-cancel" tone="plain" disabled={saving} onClick={onCancel}>取消</Button>}
        <Button className="manual-inspection-ng" icon={<X size={19} aria-hidden="true" />}
          disabled={!canDecide("ng")} onClick={() => void choose("ng")}>NG 不合格</Button>
        <Button tone="accent" icon={<Check size={19} aria-hidden="true" />}
          disabled={!canDecide("ok")} onClick={() => void choose("ok")}>OK 合格</Button>
      </footer>
    </DialogContent>
  </Dialog>;
}
