import { domAnimation, LazyMotion, useReducedMotion } from "motion/react";
import * as m from "motion/react-m";
import { useLayoutEffect, useRef, useState } from "react";
import type { DiagnosticLayer, ImageDiagnostics, Pixel } from "./api";

export const layers: Array<[DiagnosticLayer, string]> = [
  ["over", "过曝"], ["under", "欠曝"], ["glare", "疑似反光"], ["blur", "疑似模糊"],
];

export function layerRatio(result: ImageDiagnostics, key: DiagnosticLayer) {
  if (key === "blur" && result.focus === null) return "—";
  const value = result[`${key}Pct`];
  return value === 0 && result.layers[key] ? "<0.01%" : value + "%";
}

type Point = { x: number; y: number };

// At most 4! assignments. Give each label its own corner and minimise leader length.
function placeLabels(points: Point[], slots: Point[]): { cost: number; labels: Point[] } {
  if (!points.length) return { cost: 0, labels: [] };
  const [point, ...rest] = points;
  return slots.map(slot => {
    const next = placeLabels(rest, slots.filter(other => other !== slot));
    return {
      cost: Math.hypot(point.x - slot.x, point.y - slot.y) + next.cost,
      labels: [slot, ...next.labels],
    };
  }).reduce((a, b) => a.cost <= b.cost ? a : b);
}

function boardBrackets(corners: Point[], length: number) {
  return corners.map(({ x, y }, i) => {
    function towards(p: Point) {
      const ratio = Math.min(.2, length / Math.max(1, Math.hypot(p.x - x, p.y - y)));
      return [x + ratio * (p.x - x), y + ratio * (p.y - y)];
    }
    return `M${towards(corners[(i + 3) % 4])} L${x},${y} L${towards(corners[(i + 1) % 4])}`;
  }).join(" ");
}

export function DiagnosticOverlay({ result, selected }: {
  result: ImageDiagnostics; selected: DiagnosticLayer | "all";
}) {
  const element = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const scan = !reduced && selected === "all";
  const [width, setWidth] = useState(900);
  useLayoutEffect(() => {
    // Layout pixels keep type legible across camera resolutions, independent of CSS zoom.
    const node = element.current!;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const [cols, rows] = result.analysisSizePx;
  const w = Math.max(340, width);
  const h = w * rows / cols;
  const unit = Math.min(1.2, Math.max(.8, w / 900), h / 180);
  const project = ([x, y]: Pixel) => ({ x: (x + .5) * w / cols, y: (y + .5) * h / rows });
  const board = result.boardCornersPx?.map(project);
  const outline = board && "M" + board.map(p => [p.x, p.y].join(",")).join(" L") + " Z";
  const visible = layers.filter(([key]) => result.layers[key] && (selected === "all" || key === selected));
  const marks = visible.flatMap(([key, label]) => {
    const point = result.anchorsPx?.[key];
    return point ? [{ key, label, ...project(point) }] : [];
  });
  const inset = 18 * unit;
  const boxW = 152 * unit, boxH = 36 * unit;
  const dx = inset + boxW / 2, dy = inset + boxH / 2;
  // Slide a corner label inward if a marked pixel would be underneath it.
  const slots = [dx, w - dx].flatMap(x => [1, -1].map(direction => {
    let y = direction === 1 ? dy : h - dy;
    const clearance = boxH / 2 + 15 * unit;
    for (const point of marks.slice().sort((a, b) => direction * (a.y - b.y))) {
      if (Math.abs(x - point.x) < dx && Math.abs(y - point.y) < clearance) y = point.y + direction * clearance;
    }
    return { x, y: direction === 1 ? Math.min(y, h / 2 - dy) : Math.max(y, h / 2 + dy) };
  }));
  const { labels } = placeLabels(marks, slots);
  const sweep = 1.45;

  return <div className="diagnostic-overlay" ref={element} aria-hidden>
    <LazyMotion features={domAnimation}>
      <m.div className="diagnostic-coverage" initial={scan ? { clipPath: "inset(0% 0% 100% 0%)" } : false}
        animate={{ clipPath: "inset(0% 0% 0% 0%)" }} transition={{ duration: sweep, ease: "linear" }}>
        {visible.map(([key]) => <span key={key} className="diagnostic-mask" data-layer={key}
          style={{ maskImage: "url(data:image/png;base64," + result.layers[key] + ")" }} />)}
      </m.div>
      {scan && <m.div className="diagnostic-scan" initial={{ y: "0%" }}
        animate={{ y: ["0%", "6%", "93%", "100%"], opacity: [0, 1, 1, 0] }}
        transition={{ duration: sweep, ease: "linear", times: [0, .06, .93, 1] }} />}
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
        {board && outline && <g className="diagnostic-outline">
          <path d={`M0 0 H${w} V${h} H0 Z ${outline}`} fillRule="evenodd" fill="var(--photo-ink)" fillOpacity=".52" />
          <path d={outline} fill="none" stroke="var(--photo-ink)" strokeWidth={4 * unit} />
          <m.path d={outline} fill="none" stroke="currentColor" strokeWidth={2 * unit}
            initial={scan ? { pathLength: 0 } : false} animate={{ pathLength: 1 }} transition={{ duration: .65 }} />
          <path d={boardBrackets(board, 28 * unit)} fill="none" stroke="currentColor"
            strokeWidth={6 * unit} strokeLinecap="square" />
        </g>}
        {marks.map(({ key, label, x, y }, i) => {
          const center = labels[i];
          const elbow = center.x + Math.sign(x - center.x) * Math.min(boxW / 2 + inset, Math.abs(x - center.x) / 2);
          const line = `M${x},${y} L${elbow},${center.y} H${center.x}`;
          const delay = scan ? sweep * y / h : 0;
          return <m.g key={key} data-layer={key} className="diagnostic-mark"
            initial={reduced ? false : { opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay, duration: .16 }}>
            <g className="diagnostic-leader">
              <path d={line} fill="none" stroke="var(--photo-ink)" strokeWidth={4 * unit} />
              <path d={line} fill="none" stroke="currentColor" strokeWidth={2 * unit} />
              <g transform={`translate(${center.x} ${center.y}) scale(${unit})`}>
                <rect x="-76" y="-18" width="152" height="36" rx="7" fill="var(--photo-ink)" stroke="currentColor" strokeWidth="1.5" />
                <circle cx="-63" r="4" fill="currentColor" />
                <text x="-53" y="5" fill="var(--color-white)">{label}</text>
                <text x="65" y="5" fill="currentColor" textAnchor="end">{layerRatio(result, key)}</text>
              </g>
            </g>
            <g transform={`translate(${x} ${y}) scale(${unit})`} fill="none">
              {!reduced && <m.circle stroke="currentColor" strokeWidth="3" initial={{ r: 10, opacity: 1 }}
                animate={{ r: 34, opacity: 0 }} transition={{ delay, duration: .65, repeat: 1 }} />}
              <circle r="11" stroke="var(--photo-ink)" strokeWidth="5" />
              <circle r="11" stroke="currentColor" strokeWidth="2.5" />
              <circle r="4" fill="currentColor" stroke="var(--photo-ink)" strokeWidth="1.5" />
            </g>
          </m.g>;
        })}
      </svg>
    </LazyMotion>
  </div>;
}
