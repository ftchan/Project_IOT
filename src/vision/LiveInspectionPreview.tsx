import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { QualityAnnouncement } from "../sim/types";
import { LoadBoundary } from "../ui/Loading";

const InspectionPhotoOverlay = lazy(() => import("./InspectionPhotoOverlay"));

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

  if (!current) return null;
  return <LoadBoundary>
    <Suspense fallback={null}>
      <InspectionPhotoOverlay current={current} simulation={simulation} />
    </Suspense>
  </LoadBoundary>;
}
