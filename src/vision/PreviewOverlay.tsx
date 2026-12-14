import { useEffect, useRef, useState, type RefObject } from "react";
import { visionApi, type Pixel, type PreviewLocation } from "./api";
import { trackPreview } from "./previewTracking";

const intervalMs = 80;
const maxAgeMs = 450;

function sampleVideo(video: HTMLVideoElement, canvas: HTMLCanvasElement) {
  const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
  const width = Math.round(video.videoWidth * scale);
  const height = Math.round(video.videoHeight * scale);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法读取预览");
  context.drawImage(video, 0, 0, width, height);
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error("无法编码预览"));
  }, "image/jpeg", 0.89));
}

function usePreviewLocation(source: RefObject<HTMLVideoElement | HTMLImageElement | null>, token?: string) {
  const [frame, setFrame] = useState<PreviewLocation>();
  const [problem, setProblem] = useState("");
  const [visible, setVisible] = useState(!document.hidden);

  useEffect(() => {
    const element = source.current;
    if (!element) return;
    let inView = true;
    const update = () => setVisible(inView && !document.hidden);
    const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      update();
    });
    observer?.observe(element);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [source]);

  useEffect(() => {
    const element = source.current;
    if (!visible || !element) return;
    const controller = new AbortController();
    const canvas = document.createElement("canvas");
    let next: number;
    let expiry: number;
    let lastTime = -1;

    function clear(message: string) {
      window.clearTimeout(expiry);
      setFrame(undefined);
      setProblem(message);
    }

    async function locate() {
      const started = performance.now();
      let delay = intervalMs;
      try {
        let input: string | Blob;
        if (element instanceof HTMLVideoElement) {
          if (element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !element.videoWidth ||
            !element.videoHeight || element.currentTime === lastTime) return;
          lastTime = element.currentTime;
          input = await sampleVideo(element, canvas);
        } else {
          if (!element?.naturalWidth || !token) return;
          input = token;
        }
        if (controller.signal.aborted) return;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]);
        const result = await visionApi.previewLocation(input, signal);
        if (controller.signal.aborted) return;
        const remaining = maxAgeMs - result.frameAgeMs - (performance.now() - started);
        if (remaining <= 0) {
          clear("定位延迟，正在重试");
          return;
        }
        window.clearTimeout(expiry);
        setProblem("");
        setFrame(previous => trackPreview(result, previous));
        expiry = window.setTimeout(() => clear("等待新画面"), remaining);
      } catch {
        if (!controller.signal.aborted) clear("定位暂不可用，正在重试");
        delay = 1000;
      } finally {
        // Schedule only after this sample is finished. Slow frames are skipped.
        if (!controller.signal.aborted) next = window.setTimeout(locate, Math.max(0, delay - (performance.now() - started)));
      }
    }
    void locate();
    return () => {
      controller.abort();
      window.clearTimeout(next);
      clear("");
    };
  }, [source, token, visible]);

  return { frame, problem };
}

function Trace({ points, closed, dashed, glue }: {
  points: Pixel[]; closed?: boolean; dashed?: boolean; glue?: boolean;
}) {
  const path = "M" + points.join("L") + (closed ? "Z" : "");
  return <g className={glue ? "preview-glue" : undefined} strokeDasharray={dashed ? "5 4" : undefined}>
    <path d={path} className="preview-keyline" />
    <path d={path} />
  </g>;
}

function Geometry({ frame }: { frame: PreviewLocation }) {
  const svg = useRef<SVGSVGElement>(null);
  const [width, height] = frame.imageSizePx;
  const [unit, setUnit] = useState(1);
  useEffect(() => {
    if (!svg.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([{ contentRect }]) => {
      if (contentRect.width && contentRect.height) setUnit(Math.max(width / contentRect.width, height / contentRect.height));
    });
    observer.observe(svg.current);
    return () => observer.disconnect();
  }, [width, height]);

  const edges = frame.boardVisibleEdgesPx;
  return <svg ref={svg} className="preview-geometry text-cyan-300" viewBox={`0 0 ${width} ${height}`}
    preserveAspectRatio="xMidYMid meet" aria-hidden="true">
    {edges?.length ? edges.map((edge, index) => <g key={index}>
      <Trace points={edge} />
      <Trace points={[edge[edge.length - 1], edges[(index + 1) % edges.length][0]]} dashed />
    </g>) : frame.boardCornersPx && <Trace points={frame.boardCornersPx} closed />}
    {frame.capacitors.map(body => {
      const blue = body.id === "blue_capacitor_front";
      const [x, y] = body.centerPx;
      const top = Math.min(...body.contourPx.map(p => p[1]));
      const labelX = Math.max(31 * unit, Math.min(width - 31 * unit, x));
      const labelY = Math.max(11 * unit, top - 14 * unit);
      return <g key={body.id} className={blue ? "text-blue-400" : "text-emerald-300"}>
        <Trace points={body.pathPx} glue />
        <Trace points={body.contourPx} closed />
        <Trace points={[[x - 6 * unit, y], [x + 6 * unit, y]]} />
        <Trace points={[[x, y - 6 * unit], [x, y + 6 * unit]]} />
        <g transform={`translate(${labelX} ${labelY}) scale(${unit})`}>
          <rect x="-29" y="-10" width="58" height="20" />
          <text textAnchor="middle" y="4.5">{blue ? "蓝色电容" : "绿色电容"}</text>
        </g>
      </g>;
    })}
  </svg>;
}

function describe(frame: PreviewLocation) {
  if (!frame.boardCornersPx) return "未定位 PCB";
  if (!frame.boardVisibleEdgesPx && !frame.capacitors.length) return "仅定位到板框";
  if (frame.capacitors.length === 2) return "已定位 PCB 和两颗电容";
  if (!frame.capacitors.length) return "已定位 PCB，电容未确认";
  return (frame.capacitors[0].id === "blue_capacitor_front" ? "绿色" : "蓝色") + "电容未确认";
}

export function PreviewOverlay({ source, token }: {
  source: RefObject<HTMLVideoElement | HTMLImageElement | null>; token?: string;
}) {
  const { frame, problem } = usePreviewLocation(source, token);
  return <>
    {frame?.boardCornersPx && <Geometry frame={frame} />}
    <div className="preview-caption" role="status">
      {frame ? describe(frame) : problem || "正在定位 PCB…"}
      {Boolean(frame?.capacitors.length) && <span>预期胶路</span>}
    </div>
  </>;
}
