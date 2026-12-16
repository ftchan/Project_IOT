import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { productionReportWording } from "../lib/reportWording";
import type { QualityAnnouncement } from "../sim/types";
import { Button, ResultBadge } from "../ui/common";
import { PhotoPreviewTrigger, PhotoViewerDialog, type OpenPhotoPreview, type PhotoPreviewSelection } from "./PhotoPreview";
import "./live-inspection-preview.css";

export default function InspectionPhotoOverlay({ current, simulation }: {
  current: { event: QualityAnnouncement; seconds: number };
  simulation: boolean;
}) {
  const [preview, setPreview] = useState<PhotoPreviewSelection>();

  return <>
    {(current.event.source === "simulation") === simulation &&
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
  const caption = "视觉质检";
  return <div className="live-inspection-preview">
    <section className="live-inspection-result" role="region" aria-label={caption + "结果"}>
      <header>
        <div className="live-inspection-caption">
          <strong>{event.sampleOnly ? "图像检测" : event.judgmentSource === "operator" ? "人工质检" : caption}</strong>
          <ResultBadge result={event.result} />
          <span>{productionReportWording(event.cycleId)}</span>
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
