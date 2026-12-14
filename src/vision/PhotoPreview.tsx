import { Maximize2, Minus, Plus, Scan, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import "./photo-preview.css";

type Point = { x: number; y: number };
type PhotoView = Point & { zoom: number };

const minZoom = 0.25;
const maxZoom = 4;
const zoomStep = 0.5;
const center: Point = { x: 0, y: 0 };
const initialView: PhotoView = { ...center, zoom: 1 };
const keyboardPan: Record<string, Point | undefined> = {
  ArrowLeft: { x: -48, y: 0 }, ArrowRight: { x: 48, y: 0 },
  ArrowUp: { x: 0, y: -48 }, ArrowDown: { x: 0, y: 48 },
};

export type InspectionPhoto = { src: string; alt: string };
export type OpenPhotoPreview = (photo: InspectionPhoto, trigger: HTMLButtonElement) => void;
export type PhotoPreviewSelection = InspectionPhoto & { trigger: HTMLButtonElement };

function viewportPoint(area: DOMRect, x: number, y: number): Point {
  return { x: x - area.left - area.width / 2, y: y - area.top - area.height / 2 };
}

function scaleView(view: PhotoView, zoom: number, from = center, to = from): PhotoView {
  const boundedZoom = Math.max(minZoom, Math.min(maxZoom, zoom));
  if (boundedZoom === view.zoom && from.x === to.x && from.y === to.y) return view;
  // Keep the image point under the cursor or pinch midpoint as it moves.
  const ratio = boundedZoom / view.zoom;
  return { x: to.x + (view.x - from.x) * ratio, y: to.y + (view.y - from.y) * ratio, zoom: boundedZoom };
}

export function PhotoViewer({ src, alt, closing = false, onClose, onClosed, overlay }: InspectionPhoto & {
  overlay?: ReactNode;
  closing?: boolean; onClose(): void; onClosed?(): void;
}) {
  const [view, setView] = useState(initialView);
  const [aspectRatio, setAspectRatio] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const dragged = useRef(false);
  const atDefaultView = view.zoom === initialView.zoom && view.x === 0 && view.y === 0;

  useLayoutEffect(() => {
    viewport.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const element = viewport.current;
    if (!element || !aspectRatio || closing) return;
    const area = element;

    let gestureScale: number | null = null;
    function wheel(event: WheelEvent) {
      const units = event.deltaMode;
      const delta = event.deltaY * (units === WheelEvent.DOM_DELTA_LINE ? 16
        : units === WheelEvent.DOM_DELTA_PAGE ? area.clientHeight : 1);
      if (delta === 0) return;
      event.preventDefault();
      if (pointers.current.size > 0 || gestureScale !== null) return;
      const anchor = viewportPoint(area.getBoundingClientRect(), event.clientX, event.clientY);
      const ratio = Math.exp(-delta * (event.ctrlKey ? 0.009 : 0.0025));
      setView(current => scaleView(current, current.zoom * ratio, anchor));
    }

    // Safari can report trackpad pinches as gesture events instead of wheel events.
    function startGesture(event: Event) {
      event.preventDefault();
      if (pointers.current.size === 0) gestureScale = 1;
    }
    function changeGesture(event: Event) {
      event.preventDefault();
      if (gestureScale === null || pointers.current.size > 0) return;
      const { scale, clientX, clientY } = event as Event & { scale: number; clientX?: number; clientY?: number };
      if (!Number.isFinite(scale) || scale <= 0) return;
      const ratio = scale / gestureScale;
      const anchor = clientX === undefined || clientY === undefined
        ? center : viewportPoint(area.getBoundingClientRect(), clientX, clientY);
      gestureScale = scale;
      setView(current => scaleView(current, current.zoom * ratio, anchor));
    }
    function endGesture() { gestureScale = null; }

    area.addEventListener("wheel", wheel, { passive: false });
    area.addEventListener("gesturestart", startGesture, { passive: false });
    area.addEventListener("gesturechange", changeGesture, { passive: false });
    area.addEventListener("gestureend", endGesture);
    return () => {
      area.removeEventListener("wheel", wheel);
      area.removeEventListener("gesturestart", startGesture);
      area.removeEventListener("gesturechange", changeGesture);
      area.removeEventListener("gestureend", endGesture);
    };
  }, [aspectRatio, closing]);

  function startPointer(event: PointerEvent<HTMLDivElement>) {
    if (!aspectRatio || closing || event.button !== 0) return;
    dragged.current = pointers.current.size > 0;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    event.currentTarget.focus({ preventScroll: true });
    if (event.target instanceof Element) event.target.setPointerCapture(event.pointerId);
  }

  function movePointer(event: PointerEvent<HTMLDivElement>) {
    const points = pointers.current;
    const previous = points.get(event.pointerId);
    if (!previous || closing) return;
    const next = { x: event.clientX, y: event.clientY };
    if (previous.x === next.x && previous.y === next.y) return;
    dragged.current = true;

    if (points.size === 1) {
      points.set(event.pointerId, next);
      setView(current => ({ ...current, x: current.x + next.x - previous.x, y: current.y + next.y - previous.y }));
      return;
    }

    const [first, second] = points.values();
    points.set(event.pointerId, next);
    const [nextFirst, nextSecond] = points.values();
    if (first === nextFirst && second === nextSecond) return;
    const distance = Math.hypot(first.x - second.x, first.y - second.y);
    const nextDistance = Math.hypot(nextFirst.x - nextSecond.x, nextFirst.y - nextSecond.y);
    const ratio = distance > 0 ? nextDistance / distance : 1;
    const area = event.currentTarget.getBoundingClientRect();
    const from = viewportPoint(area, (first.x + second.x) / 2, (first.y + second.y) / 2);
    const to = viewportPoint(area, (nextFirst.x + nextSecond.x) / 2, (nextFirst.y + nextSecond.y) / 2);
    setView(current => scaleView(current, current.zoom * ratio, from, to));
  }

  function endPointer(event: PointerEvent<HTMLDivElement>) {
    pointers.current.delete(event.pointerId);
  }

  function stepZoom(amount: number) {
    setView(current => scaleView(current, current.zoom + amount));
  }

  function handleViewportKey(event: KeyboardEvent<HTMLDivElement>) {
    if (!aspectRatio || closing || event.altKey || event.ctrlKey || event.metaKey) return;
    const pan = keyboardPan[event.key];
    if (pan) setView(current => ({ ...current, x: current.x + pan.x, y: current.y + pan.y }));
    else if (event.key === "+" || event.key === "=") stepZoom(zoomStep);
    else if (event.key === "-") stepZoom(-zoomStep);
    else if (event.key === "0") setView(initialView);
    else return;
    event.preventDefault();
  }

  return <div className="vision-photo-overlay" role="region" aria-label="照片预览" data-closing={closing || undefined}
    onAnimationEnd={event => {
      if (closing && event.target === event.currentTarget && event.animationName === "vision-photo-fade-out") onClosed?.();
    }}
    onKeyDown={event => {
      // Embedded viewers share the parent dialog's tab loop with its controls.
      if (overlay !== undefined || event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
      const first = viewport.current;
      const last = closeButton.current;
      if (event.target !== (event.shiftKey ? first : last)) return;
      event.preventDefault();
      event.stopPropagation();
      (event.shiftKey ? last : first)?.focus({ preventScroll: true });
    }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="vision-photo-viewport" ref={viewport} tabIndex={0} role="group" aria-label="检测照片"
      data-ready={Boolean(aspectRatio) || undefined}
      onClick={event => { if (!dragged.current && atDefaultView && event.target !== image.current) onClose(); }}
      onKeyDown={handleViewportKey}
      onPointerDown={startPointer} onPointerMove={movePointer}
      onPointerUp={endPointer} onPointerCancel={endPointer} onLostPointerCapture={endPointer}>
      {aspectRatio === null && <p className="vision-photo-load-status" role="status">
        {failed ? "照片加载失败" : "正在加载照片…"}
      </p>}
      {!failed && <div className="vision-photo-stage" style={{ "--photo-ratio": aspectRatio ?? 1 } as CSSProperties}>
        <div className="vision-photo-plane" data-zoomed={view.zoom > 1.1 || undefined}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
          <img ref={image} src={src} alt={alt} draggable={false} data-loading={aspectRatio === null || undefined}
            onLoad={event => setAspectRatio(event.currentTarget.naturalWidth / event.currentTarget.naturalHeight)}
            onError={() => { setAspectRatio(null); setFailed(true); }} />
          {aspectRatio && overlay}
        </div>
      </div>}
    </div>
    <div className="vision-photo-tools" role="group" aria-label="照片预览操作">
      <div className="vision-photo-zoom-controls" role="group" aria-label="缩放">
        <Button variant="ghost" size="icon-lg" type="button" aria-label="缩小" title="缩小"
          disabled={!aspectRatio || view.zoom <= minZoom} onClick={() => stepZoom(-zoomStep)}>
          <Minus aria-hidden="true" />
        </Button>
        <output className="vision-photo-zoom" aria-label="相对默认尺寸的缩放比例">{Math.round(view.zoom * 100)}%</output>
        <Button variant="ghost" size="icon-lg" type="button" aria-label="放大" title="放大"
          disabled={!aspectRatio || view.zoom >= maxZoom} onClick={() => stepZoom(zoomStep)}>
          <Plus aria-hidden="true" />
        </Button>
      </div>
      <Button variant="ghost" size="icon-lg" type="button" aria-label="适应窗口" title="适应窗口"
        disabled={!aspectRatio || atDefaultView} onClick={() => setView(initialView)}>
        <Scan aria-hidden="true" />
      </Button>
      <Button ref={closeButton} variant="ghost" size="icon-lg" type="button"
        aria-label="关闭照片预览" title="关闭照片预览" onClick={onClose}>
        <X aria-hidden="true" />
      </Button>
    </div>
  </div>;
}

export function PhotoPreviewTrigger({ src, alt, onPreview, imageProps }: InspectionPhoto & {
  onPreview: OpenPhotoPreview;
  imageProps?: Pick<ComponentProps<"img">, "onLoad" | "onError">;
}) {
  return <button className="vision-photo vision-photo-trigger" type="button" aria-label="查看检测照片大图"
    onClick={event => onPreview({ src, alt }, event.currentTarget)}>
    <img src={src} alt={alt} {...imageProps} />
    <span className="vision-photo-action"><Maximize2 size={16} aria-hidden="true" />查看大图</span>
  </button>;
}

export function PhotoViewerDialog({ selection, onClose, title = "质检照片大图" }: {
  selection?: PhotoPreviewSelection; onClose(): void; title?: string;
}) {
  const trigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (selection) trigger.current = selection.trigger;
  }, [selection]);
  return <Dialog open={Boolean(selection)} onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="vision-photo-dialog" overlayClassName="vision-photo-dialog-overlay"
      showCloseButton={false} aria-describedby={undefined}
      onOpenAutoFocus={event => event.preventDefault()}
      onCloseAutoFocus={event => {
        event.preventDefault();
        trigger.current?.focus({ preventScroll: true });
      }}>
      <DialogTitle className="sr-only">{title}</DialogTitle>
      {selection && <PhotoViewer src={selection.src} alt={selection.alt} onClose={onClose} />}
    </DialogContent>
  </Dialog>;
}

export function PhotoPreviewDialog({ src, alt }: InspectionPhoto) {
  const [selection, setSelection] = useState<PhotoPreviewSelection>();
  return <>
    <PhotoPreviewTrigger src={src} alt={alt} onPreview={(photo, trigger) => setSelection({ ...photo, trigger })} />
    <PhotoViewerDialog selection={selection} onClose={() => setSelection(undefined)} />
  </>;
}
