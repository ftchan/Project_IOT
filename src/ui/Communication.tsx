import {
  Activity, Camera, ChevronDown, Cpu, Database, Focus, Minus, Monitor, Network,
  Pause, Play, Plus, Radio, RobotArm, ScanLine, Server,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent,
} from "react";
import type { Operation } from "../scene/document";
import { clamp } from "../sim/types";
import type { Connection, TelemetryFeed } from "../sim/useTelemetry";
import { visionApi } from "../vision/api";
import { Button, Panel, StatusBadge, deviceLabels } from "./common";
import { PlcPoints, RobotIoPoints } from "./PlcPoints";
import "./communication.css";

type Check = { online: boolean; duration?: number };

async function measure(request: () => Promise<unknown>): Promise<Check> {
  const started = performance.now();
  try {
    await request();
    return { online: true, duration: Math.round(performance.now() - started) };
  } catch {
    return { online: false };
  }
}

function checkText(result?: Check) {
  return result === undefined
    ? "检测中"
    : result.online
      ? "接口可用"
      : "接口离线";
}

const nodeCells = {
  camera: [0, 0],
  plc: [0, 1],
  robot: [0, 2],
  vision: [1, 0],
  router: [1, 1],
  push: [2, 1],
  archive: [2, 2],
  workstation: [3, 1],
} as const;
type NodeId = keyof typeof nodeCells;

const col0Width = 408;
const nodeWidth = 304;
const nodeHeight = 172;
const plcHeight = 406;
const robotHeight = 404;
const columnGap = 160;
const rowGap = 64;
const insetX = 56;
const insetY = 36;
const insetBottom = 84;
const boardWidth = col0Width + nodeWidth * 3 + columnGap * 3 + insetX * 2;
const boardHeight = nodeHeight + plcHeight + robotHeight + rowGap * 2 + insetY + insetBottom;
const defaultZoom = 0.8;
const maxFitZoom = 0.92;
const boardStyle = {
  "--network-width": `${boardWidth}px`,
  "--network-height": `${boardHeight}px`,
  "--network-scale": defaultZoom,
} as CSSProperties;
const minZoom = 0.35;
const maxZoom = 2;
const zoomStep = 1.2;

function computeFitZoom(viewportWidth: number, viewportHeight: number) {
  if (viewportWidth <= 0 || viewportHeight <= 0) return defaultZoom;
  const fitX = (viewportWidth - 28) / boardWidth;
  const fitY = (viewportHeight - 68) / boardHeight;
  return clamp(Math.floor(Math.min(fitX, fitY, maxFitZoom) * 100) / 100, minZoom, maxFitZoom);
}

function nodeRect(id: NodeId) {
  const [column, row] = nodeCells[id];
  const width = column === 0 ? col0Width : nodeWidth;
  const height = id === "plc" ? plcHeight : id === "robot" ? robotHeight : nodeHeight;
  const x = column === 0
    ? insetX
    : insetX + col0Width + columnGap + (column - 1) * (nodeWidth + columnGap);
  const y = insetY + row * (nodeHeight + rowGap) + (row === 2 ? plcHeight - nodeHeight : 0);
  return { x, y, width, height };
}

const links = [
  ["camera", "vision", "视频帧"],
  ["plc", "router", "PLC I/O 与工序"],
  ["robot", "router", "六轴与机器人 I/O"],
  ["vision", "router", "质检结果"],
  ["router", "push", "状态与事件"],
  ["router", "archive", "历史归档"],
  ["push", "workstation", "持续推送"],
] as const satisfies readonly (readonly [NodeId, NodeId, string])[];

function linkGeometry(from: NodeId, to: NodeId) {
  const source = nodeRect(from);
  const target = nodeRect(to);
  if (source.x === target.x) {
    const x = source.x + source.width / 2;
    const y = source.y + source.height;
    return {
      path: `M ${x} ${y} V ${target.y - 6}`,
      x: x + 10,
      y: y + rowGap / 2,
      align: "start" as const,
      placement: "right" as const,
    };
  }
  const x = source.x + source.width;
  const endX = target.x - 6;
  const y = source.y + nodeHeight / 2 + (target.y > source.y ? 42 : 0);
  if (source.y === target.y) {
    return {
      path: `M ${x} ${y} H ${endX}`,
      x: x + columnGap / 2,
      y: y - 8,
      align: "middle" as const,
      placement: "above" as const,
    };
  }
  const goingUp = target.y < source.y;
  const turnX = x + columnGap * (goingUp ? 0.78 : 0.65);
  const endY = target.y + nodeHeight / 2 + (goingUp ? 40 : 0);
  return {
    path: `M ${x} ${y} H ${turnX} V ${endY} H ${endX}`,
    x: (x + turnX) / 2,
    y: goingUp ? y - 8 : y + 8,
    align: "middle" as const,
    placement: goingUp ? ("above" as const) : ("below" as const),
  };
}

export function Communication({
  connection,
  feed,
  plan,
}: {
  connection: Connection;
  feed: TelemetryFeed;
  plan: readonly Operation[] | null;
}) {
  const workcell = useSyncExternalStore(feed.subscribe, feed.getWorkcell);
  const [checks, setChecks] = useState<{ api: Check; vision: Check }>();
  const [flowing, setFlowing] = useState(true);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [zoom, setZoom] = useState(defaultZoom);
  const currentZoom = useRef(defaultZoom);
  const hasInteracted = useRef(false);
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    pointerId: number;
    x: number;
    y: number;
    left: number;
    top: number;
  } | null>(null);
  const arrowId = useId();

  const zoomBy = useCallback((factor: number, x?: number, y?: number) => {
    const canvas = viewport.current;
    if (!canvas || drag.current) return;
    const previous = currentZoom.current;
    const next = clamp(previous * factor, minZoom, maxZoom);
    if (previous === next) return;
    const { clientWidth, clientHeight, scrollLeft, scrollTop } = canvas;
    const zoomAnchor = (
      anchor: number,
      offset: number,
      viewportSize: number,
      boardSize: number,
    ) => {
      const previousGutter = Math.max(
        0,
        (viewportSize - boardSize * previous) / 2,
      );
      const nextGutter = Math.max(0, (viewportSize - boardSize * next) / 2);
      return (
        ((offset + anchor - previousGutter) * next) / previous +
        nextGutter -
        anchor
      );
    };
    // Preserve the board point under the cursor before native scrolling clamps it to the new bounds.
    const left = zoomAnchor(
      x ?? clientWidth / 2,
      scrollLeft,
      clientWidth,
      boardWidth,
    );
    const top = zoomAnchor(
      y ?? clientHeight / 2,
      scrollTop,
      clientHeight,
      boardHeight,
    );
    currentZoom.current = next;
    hasInteracted.current = true;
    canvas.style.setProperty("--network-scale", String(next));
    canvas.scrollTo(left, top);
    setZoom(next);
  }, []);

  const fitView = useCallback(() => {
    const canvas = viewport.current;
    if (!canvas) return;
    const fitted = computeFitZoom(canvas.clientWidth, canvas.clientHeight);
    currentZoom.current = fitted;
    canvas.style.setProperty("--network-scale", String(fitted));
    canvas.scrollTo(0, 0);
    setZoom(fitted);
  }, []);

  useLayoutEffect(() => {
    const canvas = viewport.current;
    if (!canvas) return;
    fitView();
    const observer = new ResizeObserver(() => {
      if (!hasInteracted.current) fitView();
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [fitView]);

  useEffect(() => {
    const canvas = viewport.current;
    if (!canvas) return;
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY || event.shiftKey) return;
      const scrollBox = (event.target as Element | null)?.closest?.(".plc-io-scroll");
      if (scrollBox && scrollBox.scrollHeight > scrollBox.clientHeight + 1) return;
      event.preventDefault();
      const area = canvas.getBoundingClientRect();
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? canvas.clientHeight
            : 1;
      const factor = Math.exp(
        -event.deltaY * unit * (event.ctrlKey ? 0.009 : 0.0025),
      );
      zoomBy(
        factor,
        event.clientX - area.left - canvas.clientLeft,
        event.clientY - area.top - canvas.clientTop,
      );
    };
    canvas.addEventListener("wheel", wheel, { passive: false });
    return () => canvas.removeEventListener("wheel", wheel);
  }, [zoomBy]);

  function resetView() {
    hasInteracted.current = false;
    fitView();
  }

  useEffect(() => {
    const canvas = viewport.current;
    if (!canvas) return;
    let onScreen = true;
    const sync = () => setVisible(onScreen && !document.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting;
      sync();
    });
    observer.observe(canvas);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  function startPan(event: PointerEvent<HTMLDivElement>) {
    const canvas = event.currentTarget;
    // Touch panning uses the browser's native scrolling.
    if (!event.isPrimary || event.button !== 0 || event.pointerType === "touch")
      return;
    const target = event.target as Element | null;
    if (target?.closest?.("button, a, summary, input, select")) return;
    const scrollBox = target?.closest?.(".plc-io-scroll");
    if (scrollBox && scrollBox.scrollHeight > scrollBox.clientHeight + 1) return;
    event.preventDefault();
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: canvas.scrollLeft,
      top: canvas.scrollTop,
    };
    canvas.dataset.dragging = "true";
  }

  function pan(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.pointerId !== event.pointerId) return;
    event.currentTarget.scrollTo(
      start.left + start.x - event.clientX,
      start.top + start.y - event.clientY,
    );
  }

  function endPan(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
  }

  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(4000),
      ]);
      const [api, vision] = await Promise.all([
        measure(async () => {
          const response = await fetch("/api/health", {
            signal,
            cache: "no-store",
          });
          if (!response.ok || (await response.json()).status !== "ok")
            throw new Error("Health check failed");
        }),
        measure(() => visionApi.monitor(signal)),
      ]);
      if (controller.signal.aborted) return;
      setChecks({ api, vision });
      timer = window.setTimeout(refresh, 5000);
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, []);

  const pushStatus = {
    connecting: "连接中",
    online: "推送中",
    offline: "数据失联",
  }[connection];
  const modules: {
    id: NodeId;
    layer: string;
    icon: typeof Camera;
    title: string;
    tech: string;
    status: string;
    tone: "ok" | "review" | "ng" | "neutral";
    check?: Check;
  }[] = [
    {
      id: "camera",
      layer: "现场采集",
      icon: Camera,
      title: "USB 工业相机",
      tech: "UVC 视频流",
      status: "在相机工作台检测",
      tone: "neutral",
    },
    {
      id: "plc",
      layer: "现场设备",
      icon: Cpu,
      title: "西门子 PLC",
      tech: "S7-200 SMART · S7comm",
      status: deviceLabels[workcell?.plc ?? "waiting"],
      tone: workcell?.plc === "online" ? "ok" : workcell?.plc === "stale" ? "review" : "neutral",
    },
    {
      id: "robot",
      layer: "现场设备",
      icon: RobotArm,
      title: "六轴机器人",
      tech: "Robot Web Services",
      status: deviceLabels[workcell?.abb ?? "waiting"],
      tone: workcell?.abb === "online" ? "ok" : workcell?.abb === "stale" ? "review" : "neutral",
    },
    {
      id: "vision",
      layer: "算法引擎",
      icon: ScanLine,
      title: "视觉质检",
      tech: "OpenCV",
      status: checkText(checks?.vision),
      tone: checks?.vision ? (checks.vision.online ? "ok" : "ng") : "neutral",
      check: checks?.vision,
    },
    {
      id: "router",
      layer: "后端服务",
      icon: Server,
      title: "采集与事件路由",
      tech: "Python · FastAPI",
      status: checkText(checks?.api),
      tone: checks?.api ? (checks.api.online ? "ok" : "ng") : "neutral",
      check: checks?.api,
    },
    {
      id: "push",
      layer: "实时链路",
      icon: Radio,
      title: "实时数据推送",
      tech: "WebSocket · JSON",
      status: pushStatus,
      tone: connection === "online" ? "ok" : connection === "offline" ? "ng" : "review",
    },
    {
      id: "archive",
      layer: "持久化存储",
      icon: Database,
      title: "质检与作业归档",
      tech: "SQLite · 工件历史",
      status: "可从质检与回放查询",
      tone: "neutral",
    },
    {
      id: "workstation",
      layer: "数字孪生",
      icon: Monitor,
      title: "数字孪生工作台",
      tech: "React · Three.js",
      status: "运行中",
      tone: "ok",
    },
  ];
  const onlineCount = modules.filter(item => item.tone === "ok").length;
  return (
    <section className="communication" aria-label="通信流程">
      <div className="network-canvas-shell">
        <header className="network-toolbar">
          <div className="network-hud-summary" role="status" aria-label="链路概览">
            <strong><Network size={20} aria-hidden="true" />通信架构拓扑</strong>
            <span className="network-hud-count">在线节点 {onlineCount} / {modules.length}</span>
            {checks?.api.duration !== undefined && (
              <span className="network-hud-latency">API {checks.api.duration} ms</span>
            )}
          </div>
          <div className="network-actions" role="group" aria-label="画布操作">
            <details className="network-timing">
              <summary>
                <Activity size={16} aria-hidden="true" />
                断流实测
                <ChevronDown size={14} aria-hidden="true" />
              </summary>
              <div>
                {(["plc", "abb"] as const).map(device => {
                  const event = workcell?.interruptions?.[device];
                  return <p key={device}><strong>{device === "plc" ? "PLC" : "机器人"}</strong> · {event
                    ? <>末次上报 {new Date(event.lastPacketAtMs).toLocaleTimeString("zh-CN")} ·
                      {event.delayMs === null ? " 未观测到失效时刻" : " 首次判超时 " + (event.delayMs / 1000).toFixed(3) + " s"} ·
                      {event.recoveredAtMs === null ? " 等待恢复" : " 恢复于 " + new Date(event.recoveredAtMs).toLocaleTimeString("zh-CN")}</>
                    : "暂无断流记录"}</p>;
                })}
              </div>
            </details>
            <Button
              className="network-flow-toggle"
              tone="plain"
              icon={flowing ? <Pause size={16} /> : <Play size={16} />}
              onClick={() => setFlowing((value) => !value)}
            >
              {flowing ? "暂停流动" : "恢复流动"}
            </Button>
            <Button icon={<Focus size={16} />} onClick={resetView}>
              自适应视图
            </Button>
          </div>
        </header>
        <p id="communication-pan-hint" className="sr-only">
          拖动平移，滚轮缩放。聚焦画布后可用方向键移动。
        </p>
        <div className="network-stage">
          <div
            className="network-canvas"
            ref={viewport}
            style={boardStyle}
            role="region"
            tabIndex={0}
            aria-label="通信流程画布"
            aria-describedby="communication-pan-hint"
            data-flowing={flowing && visible}
            onPointerDown={startPan}
            onPointerMove={pan}
            onPointerUp={endPan}
            onPointerCancel={endPan}
            onLostPointerCapture={endPan}
          >
          <div className="network-board">
            <div className="network-map-frame">
              <div className="network-map">
                <svg
                  className="network-links"
                  width={boardWidth}
                  height={boardHeight}
                  viewBox={`0 0 ${boardWidth} ${boardHeight}`}
                  role="img"
                  aria-label="数据流向"
                >
                  <desc>
                    {links
                      .map(
                        ([from, to, label]) =>
                          `${modules.find((item) => item.id === from)?.title} → ${modules.find((item) => item.id === to)?.title}：${label}`,
                      )
                      .join("。")}
                  </desc>
                  <defs>
                    <marker
                      id={arrowId}
                      markerWidth={9}
                      markerHeight={10}
                      refX={8}
                      refY={5}
                      orient="auto"
                      markerUnits="userSpaceOnUse"
                    >
                      <path
                        d="M 1 1 L 8 5 L 1 9"
                        className="network-link-arrow"
                      />
                    </marker>
                  </defs>
                  {links.map(([from, to]) => {
                    const shape = linkGeometry(from, to);
                    return (
                      <g key={from + "-" + to}>
                        <path
                          className="network-link-track"
                          d={shape.path}
                        />
                        <path
                          className="network-link-flow"
                          d={shape.path}
                          markerEnd={`url(#${arrowId})`}
                        />
                      </g>
                    );
                  })}
                </svg>
                {links.map(([from, to, label]) => {
                  const shape = linkGeometry(from, to);
                  return (
                    <span
                      key={`label-${from}-${to}`}
                      className="network-link-label"
                      data-placement={shape.placement}
                      aria-hidden="true"
                      style={{ left: shape.x, top: shape.y }}
                    >
                      {label}
                    </span>
                  );
                })}
                {modules.map(({ id, layer, icon: Icon, title, tech, status, tone, check }) => {
                  const rect = nodeRect(id);
                  const ioCard = id === "plc" || id === "robot";
                  return (
                    <Panel
                      className={ioCard ? "network-node network-plc" : "network-node"}
                      data-node={id}
                      data-tone={tone}
                      key={id}
                      style={{
                        left: rect.x,
                        top: rect.y,
                        width: rect.width,
                        height: rect.height,
                      }}
                    >
                      <div className="network-node-head">
                        <span className="network-node-icon" aria-hidden="true">
                          <Icon size={23} />
                        </span>
                        <div className="network-node-title">
                          <span className="network-node-layer">{layer}</span>
                          <h2>{title}</h2>
                        </div>
                        {ioCard && (
                          <div className="network-node-head-status">
                            <StatusBadge tone={tone}>{status}</StatusBadge>
                          </div>
                        )}
                      </div>
                      <p className="network-node-tech">{tech}</p>
                      {!ioCard && (
                        <div className="network-status">
                          <StatusBadge tone={tone}>
                            {status}
                          </StatusBadge>
                          {check?.duration !== undefined && (
                            <span className="network-latency" title="浏览器到接口的请求耗时">
                              {check.duration} ms
                            </span>
                          )}
                        </div>
                      )}
                      {id === "plc" && <PlcPoints plan={plan} feed={feed} paused={workcell?.ioDebugEnabled ?? false} />}
                      {id === "robot" && <RobotIoPoints feed={feed} />}
                    </Panel>
                  );
                })}
              </div>
            </div>
          </div>
          </div>
          <div className="network-zoom" role="group" aria-label="画布缩放">
            <Button
              tone="plain"
              icon={<Minus size={16} />}
              aria-label="缩小画布"
              title="缩小画布"
              disabled={zoom <= minZoom}
              onClick={() => zoomBy(1 / zoomStep)}
            />
            <output aria-label="缩放比例" aria-live="off">
              {Math.round(zoom * 100)}%
            </output>
            <Button
              tone="plain"
              icon={<Plus size={16} />}
              aria-label="放大画布"
              title="放大画布"
              disabled={zoom >= maxZoom}
              onClick={() => zoomBy(zoomStep)}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
