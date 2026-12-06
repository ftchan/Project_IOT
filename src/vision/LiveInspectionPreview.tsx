import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { QualityAnnouncement } from "../sim/types";
import { Button, ResultBadge } from "../ui/common";
import { PhotoPreviewTrigger, PhotoViewerDialog, type OpenPhotoPreview, type PhotoPreviewSelection } from "./PhotoPreview";
import "./live-inspection-preview.css";

const displaySecondsKey = "iot.vision.live-display-seconds";
export const defaultInspectionDisplaySeconds = 5;
export const maxInspectionDisplaySeconds = Math.floor(2_147_483_647 / 1000);

export function readInspectionDisplaySeconds() {
  try {
    const value = Number(localStorage.getItem(displaySecondsKey));
    if (Number.isInteger(value) && value >= 1 && value <= maxInspectionDisplaySeconds) return value;
  } catch { /* Browser storage can be unavailable. */ }
  return defaultInspectionDisplaySeconds;
}

export function storeInspectionDisplaySeconds(seconds: number) {
  try {
    localStorage.setItem(displaySecondsKey, String(seconds));
    return true;
  } catch {
    return false;
  }
}

export function watchInspectionDisplaySeconds(update: (seconds: number) => void) {
  function onStorage(event: StorageEvent) {
    if (event.key === displaySecondsKey || event.key === null) update(readInspectionDisplaySeconds());
  }
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

export function LiveInspectionPreview({ events, seconds, simulation }: {
  events: QualityAnnouncement[];
  seconds: number;
  simulation: boolean;
}) {
  const [openedAt] = useState(Date.now);
  const last = useRef<QualityAnnouncement | null>(null);
  const [current, setCurrent] = useState<{ event: QualityAnnouncement; seconds: number }>();
  const [preview, setPreview] = useState<PhotoPreviewSelection>();

  useEffect(() => {
    let candidate: QualityAnnouncement | undefined;
    for (const event of events) {
      const completedAt = event.completedAtMs;
      const eligible = simulation ? event.source === "simulation" : event.source === "live" && (event.bindingSource === "plc" || event.sampleOnly);
      if (!eligible || !event.imageUrl || !completedAt || completedAt < openedAt) continue;
      if (!candidate || event.capturedAt >= candidate.capturedAt) candidate = event;
    }
    if (candidate && (!last.current || candidate.id !== last.current.id && candidate.capturedAt >= last.current.capturedAt)) {
      last.current = candidate;
      setCurrent({ event: candidate, seconds });
    }
  }, [events, openedAt, seconds, simulation]);

  return <>
    {current && (current.event.source === "simulation") === simulation &&
      <InspectionPhoto key={current.event.id} event={current.event} seconds={current.seconds} paused={Boolean(preview)}
        onPreview={(photo, trigger) => setPreview({ ...photo, trigger })} />}
    <PhotoViewerDialog selection={preview} onClose={() => setPreview(undefined)} />
  </>;
}

function InspectionPhoto({ event, seconds, paused, onPreview }: {
  event: QualityAnnouncement; seconds: number; paused: boolean; onPreview: OpenPhotoPreview;
}) {
  const [source, setSource] = useState(event.annotationUrl ?? event.imageUrl);
  const [photo, setPhoto] = useState<"loading" | "ready" | "failed">("loading");
  const [open, setOpen] = useState(true);

  useEffect(() => {
    if (!open) return;
    if (photo === "loading") {
      const timeout = window.setTimeout(() => {
        if (source !== event.imageUrl) setSource(event.imageUrl);
        else setPhoto("failed");
      }, 6000);
      return () => window.clearTimeout(timeout);
    }
    if (paused) return;
    const timeout = window.setTimeout(() => setOpen(false), seconds * 1000);
    return () => window.clearTimeout(timeout);
  }, [open, photo, paused, seconds, source, event.imageUrl]);

  useEffect(() => {
    if (!open || paused) return;
    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) setOpen(false);
    }
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [open, paused]);

  if (!open) return null;
  const caption = event.source === "simulation" ? "仿真质检" : "现场质检";
  return <div className="live-inspection-preview">
    <section className="live-inspection-result" role="region" aria-label={caption + "结果"}>
      <header>
        <div className="live-inspection-caption">
          <strong>{event.sampleOnly ? "预设图报告" : event.source === "simulation" ? caption : event.judgmentSource === "operator" ? "人工质检" : "自动质检"}</strong>
          <ResultBadge result={event.result} />
          {event.evidenceSource === "preset" && <span>预设照片</span>}
          <span>{event.cycleId}</span>
        </div>
        <Button tone="plain" aria-label={`关闭${caption}结果`} icon={<X size={20} />} onClick={() => setOpen(false)} />
      </header>
      <div className="live-inspection-photo">
        {photo !== "failed" && <PhotoPreviewTrigger key={source} src={source}
          alt={source === event.annotationUrl ? "OpenCV 识别标注照片" : caption + "照片"} onPreview={onPreview}
          imageProps={{ onLoad: () => setPhoto("ready"), onError: () => {
            if (source !== event.imageUrl) setSource(event.imageUrl);
            else setPhoto("failed");
          } }} />}
        {photo !== "ready" && <p role="status">{photo === "loading" ? "正在加载质检照片…" : "质检照片加载失败"}</p>}
      </div>
    </section>
  </div>;
}
