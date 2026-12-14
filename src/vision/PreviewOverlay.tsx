import { useEffect, useRef, useState, type RefObject } from "react";
import { cameraApi, visionApi, type Pixel, type PreviewLocation } from "./api";
import { PreviewCadence, PreviewTracker, displayUntil, holdMs, previewExpired, previewCoordinates, sharedPollMs } from "./previewTracking";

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

function usePreviewLocation(source: RefObject<HTMLVideoElement | HTMLImageElement | null>, token?: string, tracking?: boolean) {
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
    const shared = tracking || Boolean(token?.startsWith("annotation-"));
    let lastSample: number | undefined;
    let retryMs = 200;
    let lateFrames = 0;
    let resizingUntil = -Infinity;
    let lastStarted = -Infinity;
    function onResize() {
      // Let layout and WebGL settle. A drag must not starve video sampling.
      resizingUntil = performance.now() + 180;
      lateFrames = 0;
    }
    window.addEventListener("resize", onResize);
    const cadence = new PreviewCadence();
    let tracker = new PreviewTracker();

    function clear(message: string) {
      window.clearTimeout(expiry);
      tracker = new PreviewTracker();
      setFrame(undefined);
      setProblem(message);
    }

    async function locate() {
      const started = performance.now();
      const resume = Math.min(resizingUntil, lastStarted + 400);
      if (started < resume) {
        next = window.setTimeout(locate, Math.ceil(resume - started));
        return;
      }
      lastStarted = started;
      let retryDelay = 0;
      try {
        let input: string | Blob;
        if (shared && token) {
          input = token;
        } else if (element instanceof HTMLVideoElement) {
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
        let response: PreviewLocation;
        if (shared && token) {
          const location = await (tracking ? cameraApi.tracking : cameraApi.location)(token, signal);
          if (controller.signal.aborted) return;
          if (!location) {
            clear(tracking ? "正在等待主机定位…" : "等待主机开启实时标注");
            retryDelay = tracking ? 150 : 500;
            return;
          }
          // A repeated read must not extend the lifetime of a previous detection.
          if (location.sampleId === lastSample) return;
          lastSample = location.sampleId;
          response = location;
        } else {
          response = await visionApi.previewLocation(input, signal);
        }
        if (controller.signal.aborted) return;
        const now = performance.now();
        // A hosted camera is sampled after server queueing. Browser frames
        // already existed at request start, so their entire trip counts.
        const beforeSample = typeof input === "string" ? response.beforeSampleMs ?? 0 : 0;
        const sampled = Math.min(now, started + beforeSample) - response.frameAgeMs;
        if (previewExpired(now - sampled, response.processingMs, shared)) {
          // A resize can stall the main thread after the server has replied.
          // Discard the expired frame without counting a camera failure.
          if (started < resizingUntil) return;
          // A late result is not a missed PCB. Keep the normal polling rate.
          lateFrames++;
          if (lateFrames >= 2) clear("定位延迟，正在重试");
          return;
        }
        window.clearTimeout(expiry);
        setProblem("");
        retryMs = 200;
        lateFrames = 0;
        const result = previewCoordinates(response);
        const until = displayUntil(sampled, now);
        cadence.record(Boolean(result.boardCornersPx));
        tracker.update(result, until, now);
        function render() {
          const time = performance.now();
          if (time >= until) return clear("等待新画面");
          const view = tracker.display(result, time);
          setFrame(view.frame);
          // Keep the empty caption through a slow poll, but clear it if video stalls.
          if (!view.frame.boardCornersPx) {
            expiry = window.setTimeout(() => clear("等待新画面"), 1000);
            return;
          }
          expiry = window.setTimeout(render, Math.ceil(Math.min(until, view.nextExpiry) - time));
        }
        render();
      } catch {
        if (!controller.signal.aborted) setProblem("定位暂不可用，正在重试");
        retryDelay = retryMs;
        retryMs = Math.min(1000, retryMs * 2);
      } finally {
        // Schedule only after this sample is finished. Slow frames are skipped.
        if (!controller.signal.aborted) {
          const elapsed = performance.now() - started;
          const delay = shared ? Math.max(50, retryDelay, sharedPollMs - elapsed) : cadence.delay(elapsed, retryDelay);
          next = window.setTimeout(locate, delay);
        }
      }
    }
    void locate();
    return () => {
      window.removeEventListener("resize", onResize);
      controller.abort();
      window.clearTimeout(next);
      clear("");
    };
  }, [source, token, tracking, visible]);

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
  if (frame.capacitors.length === 2) return "PCB · 蓝色电容 · 绿色电容";
  if (!frame.capacitors.length) return "PCB · 电容未确认";
  return "PCB · " + (frame.capacitors[0].id === "blue_capacitor_front" ? "蓝色" : "绿色") + "电容";
}

export function PreviewOverlay({ source, token, tracking }: {
  source: RefObject<HTMLVideoElement | HTMLImageElement | null>; token?: string; tracking?: boolean;
}) {
  const { frame, problem } = usePreviewLocation(source, token, tracking);
  return <>
    {frame?.boardCornersPx && <Geometry frame={frame} />}
    <div className="preview-caption" role="status">
      <div>{frame ? describe(frame) : problem || "正在定位 PCB…"}{frame?.boardCornersPx && ` · 标记保留最长 ${holdMs / 1000} 秒`}</div>
      {Boolean(frame?.capacitors.length) && <span>预期胶路</span>}
    </div>
  </>;
}
