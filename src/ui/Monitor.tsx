import { localHost } from "./assistantLan";
import {
  Box, Check, ChevronDown, ChevronRight, CircuitBoard, PanelsTopLeft, PanelRightClose,
  PanelRightOpen, Pause, Play, Repeat, RotateCcw, ScanLine, Search, SlidersHorizontal,
  Square, SquareTerminal, Timer, Workflow,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useRightRailWidth } from "./useRightRailWidth";
import { defaultBlueprintProgram } from "../blueprint/compiler";
import {
  lookupRobotIo,
  PLC_MEMORY_MAP,
  type PlcMemoryEntry,
} from "../blueprint/plcMemoryMap";
import type { BlueprintLiveTelemetry } from "../blueprint/types";
import { CONVEYOR_ARRIVAL } from "../sim/conveyorFeedback";
import { formatPlcNumber, GANTRY_PLC, gantryAxes, gantryReading } from "../sim/gantryFeedback";
import { controlBlueprintRun, pulseBlueprintStart, saveRemoteBlueprint } from "../sim/ioDebug";
import {
  clamp,
  DURATION,
  fmtTime,
  formatDuration,
  LINE_API,
  PLC_START_SIGNAL,
  STEPS,
  type AbbLiveData,
  type AbbProgramSource,
  type AbbSignal,
  type Cycle,
  type Frame,
  type PlcBits,
  type PlcReadings,
  type PlcRegisters,
  type QualityAnnouncement,
  type WorkcellStatus,
} from "../sim/types";
import { rapidPosition, RAPID_FIRST_LINE, RAPID_PREVIEW } from "../sim/rapid";
import { tokenizeRapid } from "../sim/rapidSyntax";
import { ROBOT_STATE_SIGNAL, robotStateLabel, workcellPointByAddress } from "../sim/workcellIo";
import {
  abbCtrlStateInfo,
  abbOpModeInfo,
  Button,
  formatJointAngle,
  Panel,
  ViewportTools,
  isGripperTracking,
  liveOperationLabel,
  workpieceEndLabel,
  type MonitorReadings,
} from "./common";
import type { InspectionSelection } from "./InspectionPanel";
import { LoadBoundary, LoadingPanel } from "./Loading";
import "./monitor.css";

const InspectionPanel = lazy(() => import("./InspectionPanel").then(module => ({ default: module.InspectionPanel })));
const HmiMonitor = lazy(() => import("./HmiMonitor").then(module => ({ default: module.HmiMonitor })));
const MonitorIoDebug = lazy(() => import("./MonitorIoDebug").then(module => ({ default: module.MonitorIoDebug })));

const monitorTabs = [
  { id: "production", label: "产品监控", icon: Box },
  { id: "inspection", label: "视觉质检", icon: ScanLine },
  { id: "program", label: "程序监控", icon: SquareTerminal },
  { id: "hmi", label: "HMI 监控", icon: PanelsTopLeft },
] as const;
const ioDebugTab = { id: "io-debug", label: "I/O 调试", icon: SlidersHorizontal } as const;
export type MonitorTab = (typeof monitorTabs)[number]["id"] | typeof ioDebugTab.id;
export type MonitorEntry = "waiting" | "revealing" | "enter" | "static";

function waitingForEntry(entry: MonitorEntry) {
  return entry === "waiting" || entry === "revealing";
}

interface Props extends MonitorReadings {
  plcRegisters: PlcRegisters | null;
  lastPlcReadings: PlcReadings | null;
  entry: MonitorEntry;
  panelOpen: boolean;
  setPanelOpen(open: boolean): void;
  tab: MonitorTab;
  setTab(value: MonitorTab): void;
  registerRail(element: HTMLElement | null): void;
  inspectionSelection: InspectionSelection;
  simulatedInspection?: QualityAnnouncement;
  setInspectionSelection(selection: InspectionSelection): void;
  playbackCycle?: Cycle;
  showCapture(seq: 1 | 2, cycleId?: string): void;
  trace: boolean;
  blueprintTelemetry: BlueprintLiveTelemetry | null;
  onTrace(): void;
  onReset(): void;
  onAddPcb(): boolean;
  onResetPcbs(): void;
  onStageHover(index: number | null): void;
  onStageFocus(index: number): void;
  onResume(): void;
  onReplay(cycleId: string): void;
  onOpenBlueprint(): void;
}

function SectionHead({ id, title, meta }: {
  id: string;
  title: string;
  meta?: ReactNode;
}) {
  return (
    <div className="monitor-section-head">
      <h3 id={id}>{title}</h3>
      {meta != null && <span className="monitor-section-meta ef-field">{meta}</span>}
    </div>
  );
}

function JointReading({ index, angle }: { index: number; angle?: number }) {
  const width = clamp(Math.abs(angle ?? 0) / 180) * 50;
  return (
    <div className="joint-cell">
      <dt>J{index + 1}</dt>
      <dd>
        <span className="joint-track" aria-hidden="true">
          {angle !== undefined && angle !== 0 && (
            <span
              className="joint-fill"
              data-negative={angle < 0}
              style={{ width: `${width}%` }}
            />
          )}
        </span>
        <span className="joint-angle">{formatJointAngle(angle)}</span>
      </dd>
    </div>
  );
}

const SIGNAL_ADDR_RE =
  /^((?:[IQMV][BWD]?\d+(?:\.\d+)?|D[IO]\d+_\d+)(?:\s*\/\s*(?:[IQMV][BWD]?\d+(?:\.\d+)?|D[IO]\d+_\d+))*)(?:\s+(.*))?$/;

function parseActiveSignal(raw: string): { addr: string | null; desc: string } {
  const trimmed = raw.trim();
  const match = SIGNAL_ADDR_RE.exec(trimmed);
  if (!match) return { addr: null, desc: trimmed };
  const addr = match[1].replace(/\s*\/\s*/g, " / ").trim();
  let desc = (match[2] ?? "").trim();
  if (!desc) {
    const firstAddr = addr.split(" / ")[0];
    const plcMeta = plcEntryByAddress.get(firstAddr);
    const robotMeta = !plcMeta ? lookupRobotIo(firstAddr) : undefined;
    desc =
      plcMeta?.name ??
      (robotMeta?.name && robotMeta.name.toLowerCase() !== firstAddr.toLowerCase()
        ? robotMeta.name
        : "");
  }
  return { addr, desc };
}

function BlueprintBar({
  workcell,
  telemetry,
  onOpenBlueprint,
}: Pick<Props, "workcell" | "onOpenBlueprint"> & { telemetry: BlueprintLiveTelemetry | null }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const run = workcell?.blueprintRun;
  const blueprint = workcell?.blueprint;
  const runState = run?.state ?? telemetry?.state ?? "idle";
  const isRunning = runState === "running";
  const isPaused = runState === "paused";
  const isWaiting = runState === "waiting";
  const isCompleted = runState === "completed";
  const isActive = runState !== "idle";
  const loop = run?.loop ?? blueprint?.loop ?? false;
  const speed = run?.speed ?? 1;
  const hasSteps = Boolean(blueprint?.steps?.length);

  async function trigger(action: "start" | "pause" | "resume" | "stop" | "reset" | "pulse", options?: { loop?: boolean; speed?: number }) {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      if (action === "start" && !blueprint) {
        const preset = await defaultBlueprintProgram();
        await saveRemoteBlueprint(preset);
      }
      if (action === "pulse") await pulseBlueprintStart();
      else await controlBlueprintRun(action, options);
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "无法控制蓝图运行。");
    } finally {
      setBusy(false);
    }
  }

  const parsedSignals = telemetry?.activeSignals.map(signal => ({
    raw: signal,
    ...parseActiveSignal(signal),
  })) ?? [];

  return (
    <section className="monitor-blueprint-wrap" aria-label="仿真运行控制">
      <div className="monitor-blueprint-box">
        <div className="monitor-blueprint-bar" role="toolbar" aria-label="蓝图运行控制">
          <div className="monitor-blueprint-primary" role="group" aria-label="启停控制">
            {!isRunning ? (
              <button
                type="button"
                className="bp-bar-play"
                disabled={busy || !workcell || (Boolean(blueprint) && !hasSteps)}
                title={blueprint && !hasSteps ? `请先在蓝图中将动作连接到 机器人 ${PLC_START_SIGNAL} 启动积木` : undefined}
                onClick={() => void trigger(isWaiting ? "pulse" : isPaused ? "resume" : "start")}
              >
                <Play size={13} aria-hidden="true" />
                <span>{isWaiting ? `触发 ${PLC_START_SIGNAL}` : isPaused ? "继续" : isCompleted ? "重新运行" : "准备运行"}</span>
              </button>
            ) : (
              <button
                type="button"
                className="bp-bar-play bp-bar-pause"
                disabled={busy}
                onClick={() => void trigger("pause")}
              >
                <Pause size={13} aria-hidden="true" />
                <span>暂停</span>
              </button>
            )}
            <button
              type="button"
              className="bp-bar-icon"
              disabled={busy || !isActive}
              aria-label="停止蓝图"
              title="停止并复位"
              onClick={() => void trigger("stop")}
            >
              <Square size={12} aria-hidden="true" />
            </button>
          </div>
          <div className="monitor-blueprint-utils" role="group" aria-label="运行参数与编排">
            <button
              type="button"
              className="bp-bar-chip"
              disabled={busy || !workcell}
              aria-pressed={loop}
              title={loop ? "当前：循环运行（点击切为单次）" : "当前：单次运行（点击切为循环）"}
              onClick={() => void trigger(isRunning ? "resume" : "pause", { loop: !loop })}
            >
              <Repeat size={12} aria-hidden="true" />
              <span>{loop ? "循环" : "单次"}</span>
            </button>
            <button
              type="button"
              className="bp-bar-chip bp-bar-speed"
              disabled={busy || !workcell}
              title="切换播放倍速"
              onClick={() => {
                const nextSpeed = speed >= 2 ? 0.5 : speed >= 1 ? 2 : 1;
                void trigger(isRunning ? "resume" : "pause", { speed: nextSpeed });
              }}
            >
              {speed}×
            </button>
            <button
              type="button"
              className="bp-bar-chip"
              title="前往作业蓝图编排积木"
              onClick={onOpenBlueprint}
            >
              <Workflow size={12} aria-hidden="true" />
              <span>编排</span>
            </button>
          </div>
        </div>
        <div className="bp-signals-pane" aria-label="当前触发信号反馈">
          <div className="bp-signals-head">
            <span className="bp-signals-title">当前触发点位</span>
            <span
              className="bp-signals-count ef-field"
              data-active={parsedSignals.length > 0 || undefined}
            >
              {parsedSignals.length > 0 ? `${parsedSignals.length} 项激活` : "0 项"}
            </span>
          </div>
          <div className="bp-signals-viewport" role="status" aria-live="polite">
            {problem ? (
              <p className="bp-signals-placeholder is-warn">{problem}</p>
            ) : parsedSignals.length > 0 ? (
              <ul className="bp-active-signals">
                {parsedSignals.map(({ raw, addr, desc }) => (
                  <li
                    key={raw}
                    className="bp-signal-row"
                    data-has-addr={Boolean(addr) || undefined}
                    title={desc && addr ? `${addr} · ${desc}` : raw}
                  >
                    {addr ? (
                      <code className="bp-signal-addr ef-field">{addr}</code>
                    ) : (
                      <span className="bp-signal-kind">状态</span>
                    )}
                    <span className="bp-signal-desc">{desc || addr}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="bp-signals-placeholder">
                {run?.waitingFor || "暂无触发点位，运行仿真后将在此实时显示当前激活信号。"}
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function AbbControllerSection({ abbLive, workcell }: { abbLive: AbbLiveData | null; workcell: WorkcellStatus | null }) {
  const online = Boolean(abbLive) && workcell?.abb === "online";
  const opMode = online ? abbOpModeInfo(abbLive?.opMode) : { label: "未连接", code: "", tone: "standby" as const };
  const ctrl = online ? abbCtrlStateInfo(abbLive?.ctrlState) : { label: "未读取", code: "", tone: "standby" as const };
  const execTone = !online ? "standby" : abbLive?.running ? "active" : "standby";
  const execLabel = !online ? "待机" : abbLive?.running ? "运行中" : "已停止";
  const speedText = online && abbLive?.speedRatio !== undefined ? `${abbLive.speedRatio}%` : "—";
  const tcpText = online && abbLive?.tcpM
    ? abbLive.tcpM.map(v => (v * 1000).toFixed(0)).join(" / ") + " mm"
    : null;

  return (
    <section className="abb-controller-block" aria-labelledby="abb-controller-heading">
      <SectionHead
        id="abb-controller-heading"
        title="控制器状态"
        meta={online ? `${abbLive?.mechUnit || "ROB_1"} │ ${speedText}` : "未连接"}
      />
      <dl className="status-matrix is-three">
        <div className="status-matrix-cell" data-tone={opMode.tone}>
          <dt>运行模式</dt>
          <dd><strong>{opMode.label}</strong></dd>
        </div>
        <div className="status-matrix-cell" data-tone={ctrl.tone}>
          <dt>控制柜</dt>
          <dd><strong>{ctrl.label}</strong></dd>
        </div>
        <div className="status-matrix-cell" data-tone={execTone}>
          <dt>程序执行</dt>
          <dd>
            <strong>{execLabel}</strong>
            {online && abbLive?.speedRatio !== undefined && (
              <span className="ef-field">{speedText}</span>
            )}
          </dd>
        </div>
      </dl>
      {online && (
        <div className="abb-live-meta ef-field">
          <span>{ROBOT_STATE_SIGNAL}={abbLive?.goShuchu ?? "—"} │ {robotStateLabel(abbLive?.goShuchu)}</span>
          <span>程序 {abbLive?.program || "未加载"}</span>
          {abbLive?.line !== undefined && <span>第 {abbLive.line} 行</span>}
          {tcpText && <span>TCP {tcpText}</span>}
        </div>
      )}
    </section>
  );
}

type SignalFilter = "all" | "high" | "DI" | "DO";

const OTHER_IO = "其他点位";

function ioPriority(groups: readonly (readonly [string, readonly string[]])[]) {
  const points = new Map<string, { group: string; order: number }>();
  const order = new Map<string, number>();
  for (const [group, addresses] of groups) {
    order.set(group, order.size);
    for (const address of addresses) points.set(address, { group, order: points.size });
  }
  order.set(OTHER_IO, order.size);
  return { points, order };
}

const ROBOT_PRIORITY = ioPriority([
  ["机器人作业", [ROBOT_STATE_SIGNAL, "DO10_4", "DO10_3"]],
]);

const PLC_PRIORITY = ioPriority([
  ["急停", ["I0.0"]],
  ["普通传送带", ["Q8.6", CONVEYOR_ARRIVAL.infeed]],
  ["UV 输送与固化", ["I3.6", "Q8.7", CONVEYOR_ARRIVAL.uv, "Q8.4"]],
  ["相机与视觉判定", ["Q1.5", "M10.7", "M10.0", "M10.4", "M10.5", "M10.6"]],
  ["龙门滑台与夹爪", ["VD702", "VD706", "VD802", "VD806", "Q1.7"]],
]);

function normalizeAbbSignals(abbLive: AbbLiveData | null): AbbSignal[] {
  const signals = new Map<string, AbbSignal>();
  for (const signal of abbLive?.signals ?? []) {
    const meta = lookupRobotIo(signal.name);
    const address = meta?.area === signal.type ? meta.address : signal.name;
    const direct = address.toLowerCase() === signal.name.toLowerCase();
    if (!signals.has(address) || direct) signals.set(address, { ...signal, name: address });
  }
  if (abbLive?.goShuchu !== undefined) {
    signals.set(ROBOT_STATE_SIGNAL, { name: ROBOT_STATE_SIGNAL, type: "GO", value: abbLive.goShuchu });
  }
  for (const [name, value] of Object.entries(abbLive?.io ?? {})) {
    const canonical = lookupRobotIo(name)?.address ?? name;
    signals.set(canonical, {
      ...signals.get(canonical),
      name: canonical,
      type: canonical.toUpperCase().startsWith("DO") ? "DO" : "DI",
      value: Number(value),
    });
  }
  return [...signals.values()].filter(signal => ROBOT_PRIORITY.points.has(signal.name));
}

function AbbSignalsSection({ abbLive, workcell }: { abbLive: AbbLiveData | null; workcell: WorkcellStatus | null }) {
  const [filter, setFilter] = useState<SignalFilter>("all");
  const [highFirst, setHighFirst] = useState(false);
  const [query, setQuery] = useState("");
  const [groupToggle, setGroupToggle] = useState<Record<string, boolean>>({});

  const rawSignals = normalizeAbbSignals(abbLive);
  const enriched = rawSignals.map(sig => {
    const meta = lookupRobotIo(sig.name);
    const high = Boolean(sig.value);
    return {
      ...sig,
      high,
      label: workcellPointByAddress.get(sig.name)?.label ?? "",
      group: ROBOT_PRIORITY.points.get(sig.name)?.group ?? OTHER_IO,
      originalGroup: meta?.group ?? sig.category ?? "",
    };
  });

  const diList = enriched.filter(s => s.type === "DI");
  const doList = enriched.filter(s => s.type === "DO");
  const diHigh = diList.filter(s => s.high).length;
  const doHigh = doList.filter(s => s.high).length;
  const highCount = diHigh + doHigh;
  const needle = query.trim().toLowerCase();

  const visibleSignals = enriched
    .filter(sig => {
      if (filter === "DI" && sig.type !== "DI") return false;
      if (filter === "DO" && sig.type !== "DO") return false;
      if (filter === "high" && !sig.high) return false;
      if (needle) {
        return (
          sig.name.toLowerCase().includes(needle) ||
          sig.label.toLowerCase().includes(needle) ||
          sig.group.toLowerCase().includes(needle) ||
          sig.originalGroup.toLowerCase().includes(needle)
        );
      }
      return true;
    })
    .sort((a, b) => {
      if (highFirst && a.high !== b.high) return a.high ? -1 : 1;
      const priority = (ROBOT_PRIORITY.points.get(a.name)?.order ?? Infinity) -
        (ROBOT_PRIORITY.points.get(b.name)?.order ?? Infinity);
      return priority || a.name.localeCompare(b.name, undefined, { numeric: true });
    });

  const grouped = new Map<string, typeof visibleSignals>();
  for (const sig of visibleSignals) {
    const list = grouped.get(sig.group) ?? [];
    list.push(sig);
    grouped.set(sig.group, list);
  }
  const groupEntries = [...grouped.entries()].sort(([a], [b]) =>
    (ROBOT_PRIORITY.order.get(a) ?? 0) - (ROBOT_PRIORITY.order.get(b) ?? 0));

  const filters: readonly { id: SignalFilter; label: string; count: number }[] = [
    { id: "all", label: "全部", count: enriched.length },
    { id: "high", label: "高电平", count: highCount },
    { id: "DI", label: "DI 输入", count: diList.length },
    { id: "DO", label: "DO 输出", count: doList.length },
  ];

  const forceExpand = Boolean(needle) || filter === "high";

  return (
    <div className="product-subview">
      <AbbControllerSection abbLive={abbLive} workcell={workcell} />
      <section className="io-panel-section" aria-labelledby="abb-io-heading">
        <SectionHead
          id="abb-io-heading"
          title="机器人 DI / DO / GO 信号"
          meta={enriched.length > 0 ? `DI ${diHigh}/${diList.length} │ DO ${doHigh}/${doList.length}` : "0 路"}
        />
        {enriched.length === 0 ? (
          <div className="abb-empty-state">
            <p>连接机器人控制器后，将按功能分组实时显示全部 DI / DO 信号与电平状态。</p>
          </div>
        ) : (
          <>
            <div className="io-sticky-controls">
              <div className="abb-io-chips" role="group" aria-label="信号类型筛选">
                {filters.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className="abb-ef-chip"
                    data-active={filter === item.id || undefined}
                    aria-pressed={filter === item.id}
                    onClick={() => setFilter(item.id)}
                  >
                    <span>{item.label}</span>
                    <em className="ef-field">{item.count}</em>
                  </button>
                ))}
              </div>
              <label className="io-search-box">
                <Search className="io-search-prefix" size={15} aria-hidden="true" />
                <input
                  type="search"
                  className="abb-io-search"
                  placeholder="搜索变量名、说明或 PLC 地址"
                  aria-label="筛选 DI / DO 变量名"
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                />
              </label>
              <button
                type="button"
                className="abb-ef-chip io-sort-chip"
                data-active={highFirst || undefined}
                aria-pressed={highFirst}
                onClick={() => setHighFirst(v => !v)}
              >
                <span>高电平置顶</span>
              </button>
            </div>
            {groupEntries.length === 0 ? (
              <div className="abb-empty-state">
                <p>当前筛选条件下没有匹配的 DI / DO 变量。</p>
              </div>
            ) : (
              <div className="io-groups" role="list" aria-label="机器人 DI 与 DO 实时信号">
                {groupEntries.map(([groupName, items]) => {
                  const groupHigh = items.filter(item => item.high).length;
                  const expanded = forceExpand || (groupToggle[groupName] ?? groupName !== OTHER_IO);
                  return (
                    <div key={groupName} className="io-group" role="listitem">
                      <button
                        type="button"
                        className="io-group-head"
                        aria-expanded={expanded}
                        disabled={forceExpand}
                        onClick={() => setGroupToggle(prev => ({ ...prev, [groupName]: !expanded }))}
                      >
                        <span className="io-group-title">
                          {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                          <span>{groupName}</span>
                        </span>
                        <span className="io-group-count ef-field" data-has-high={groupHigh > 0 || undefined}>
                          {groupHigh > 0 ? `${groupHigh} 高 │ ` : ""}{items.length} 路
                        </span>
                      </button>
                      {expanded && (
                        <ul className="io-record-list">
                          {items.map(sig => (
                            <li key={sig.name} className="io-record-row" data-high={sig.high || undefined}>
                              <span className="io-record-kind ef-field" lang="en">{sig.type}</span>
                              <div className="io-record-main">
                                <code className="io-record-code" title={sig.name}>{sig.name}</code>
                                {sig.label && (
                                  <span className="io-record-desc">
                                    {sig.label}
                                  </span>
                                )}
                              </div>
                              <span className="abb-io-bit ef-field" aria-label={sig.high ? "高电平 1" : "低电平 0"}>
                                {sig.high ? "1" : "0"}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}

type PlcFilter = "high" | "I" | "Q" | "M" | "V" | "all";

const plcEntryByAddress = new Map<string, PlcMemoryEntry>(
  PLC_MEMORY_MAP.map(entry => [entry.address, entry]),
);

const plcAddressOrder = new Map<string, number>(
  PLC_MEMORY_MAP.map((entry, idx) => [entry.address, idx]),
);
const gantryRegisterUnits = new Map(gantryAxes.flatMap(axis => [
  [GANTRY_PLC[axis].position, "mm"],
  [GANTRY_PLC[axis].speed, "mm/s"],
]));

function parsePlcSortKey(address: string): [number, number, number] {
  const areaRank = address.startsWith("I") ? 0 : address.startsWith("Q") ? 1 : address.startsWith("M") ? 2 : 3;
  const match = /^[IQMV][BWD]?(\d+)(?:\.(\d+))?$/.exec(address);
  return [areaRank, match ? Number(match[1]) : 99999, match?.[2] ? Number(match[2]) : -1];
}

function plcRegisterText(address: string, value: number) {
  const unit = gantryRegisterUnits.get(address);
  if (unit) return `${formatPlcNumber.format(value)} ${unit}`;
  if (address.startsWith("VD")) return "0x" + value.toString(16).toUpperCase().padStart(8, "0");
  return formatPlcNumber.format(value);
}

interface NormalizedPlcPoint {
  address: string;
  value: number;
  bit: boolean;
  area: "I" | "Q" | "M" | "V";
  name: string;
  group: string;
  originalGroup: string;
  high: boolean;
}

function normalizePlcPoints(
  plcIO: PlcBits | null,
  plcRegisters: PlcRegisters | null,
  online: boolean,
): NormalizedPlcPoint[] {
  if (!online || !plcIO) return [];
  return [
    ...Object.entries(plcIO).map(([address, value]) => ({ address, value: Number(value), bit: true })),
    ...Object.entries(plcRegisters ?? {}).flatMap(([address, value]) =>
      value === undefined ? [] : [{ address, value, bit: false }]),
  ]
    .filter(point => PLC_PRIORITY.points.has(point.address))
    .map(point => {
      const { address } = point;
      const entry = plcEntryByAddress.get(address);
      const area = address[0] as "I" | "Q" | "M" | "V";
      const high = point.bit && point.value === 1;
      return {
        ...point,
        area,
        name: workcellPointByAddress.get(address)?.label ?? entry?.name ?? `${area} 区未命名点位`,
        group: PLC_PRIORITY.points.get(address)?.group ?? OTHER_IO,
        originalGroup: entry?.group ?? "",
        high,
      };
    })
    .sort((a, b) => {
      const oa = plcAddressOrder.get(a.address);
      const ob = plcAddressOrder.get(b.address);
      if (oa !== undefined && ob !== undefined) return oa - ob;
      if (oa !== undefined) return -1;
      if (ob !== undefined) return 1;
      const ka = parsePlcSortKey(a.address);
      const kb = parsePlcSortKey(b.address);
      return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
    });
}

function PlcLiveSection({ plcIO, plcRegisters, workcell }: {
  plcIO: PlcBits | null;
  plcRegisters: PlcRegisters | null;
  workcell: WorkcellStatus | null;
}) {
  const [filter, setFilter] = useState<PlcFilter>("all");
  const [highFirst, setHighFirst] = useState(false);
  const [query, setQuery] = useState("");
  const [groupToggle, setGroupToggle] = useState<Record<string, boolean>>({});
  const online = Boolean(plcIO) && workcell?.plc === "online";

  const allPoints = normalizePlcPoints(plcIO, plcRegisters, online);
  const iHigh = allPoints.filter(p => p.area === "I" && p.high).length;
  const qHigh = allPoints.filter(p => p.area === "Q" && p.high).length;
  const mHigh = allPoints.filter(p => p.area === "M" && p.high).length;
  const vHigh = allPoints.filter(p => p.area === "V" && p.high).length;
  const totalHigh = iHigh + qHigh + mHigh + vHigh;

  const emergencyInput = plcIO?.["I0.0"];

  const needle = query.trim().toLowerCase();
  const visiblePoints = allPoints
    .filter(point => {
      if (filter === "high" && !point.high) return false;
      if (filter !== "all" && filter !== "high" && point.area !== filter) return false;
      return !needle ||
        point.address.toLowerCase().includes(needle) ||
        point.name.toLowerCase().includes(needle) ||
        point.group.toLowerCase().includes(needle) ||
        point.originalGroup.toLowerCase().includes(needle);
    })
    .sort((a, b) => {
      if (highFirst && a.high !== b.high) return a.high ? -1 : 1;
      return (PLC_PRIORITY.points.get(a.address)?.order ?? Infinity) -
        (PLC_PRIORITY.points.get(b.address)?.order ?? Infinity) || 0;
    });

  const grouped = new Map<string, NormalizedPlcPoint[]>();
  for (const point of visiblePoints) {
    const list = grouped.get(point.group) ?? [];
    list.push(point);
    grouped.set(point.group, list);
  }
  const groupEntries = [...grouped.entries()].sort(([a], [b]) =>
    (PLC_PRIORITY.order.get(a) ?? 0) - (PLC_PRIORITY.order.get(b) ?? 0));

  const filters: readonly { id: PlcFilter; label: string; count: number }[] = [
    { id: "all", label: "全部", count: allPoints.length },
    { id: "high", label: "高电平", count: totalHigh },
    { id: "I", label: "I 输入", count: allPoints.filter(point => point.area === "I").length },
    { id: "Q", label: "Q 输出", count: allPoints.filter(point => point.area === "Q").length },
    { id: "M", label: "M 标志", count: allPoints.filter(point => point.area === "M").length },
    { id: "V", label: "V 轴控", count: allPoints.filter(point => point.area === "V").length },
  ];

  const forceExpand = Boolean(needle) || filter === "high";

  return (
    <div className="product-subview">
      <section className="io-panel-section" aria-labelledby="plc-live-heading">
        <SectionHead
          id="plc-live-heading"
          title="PLC 实时数据"
          meta={online ? `I ${iHigh} │ Q ${qHigh} │ M ${mHigh} │ V ${vHigh}` : "未连接"}
        />
        {!online ? (
          <div className="abb-empty-state">
            <p>连接西门子 S7-200 SMART PLC 后，将按工位分组实时显示运行模式与 I / Q / M / V 点位状态。</p>
          </div>
        ) : (
          <>
            <dl className="status-matrix plc-readings">
              <div className="status-matrix-cell" data-tone="standby">
                <dt>急停输入</dt>
                <dd>
                  <strong>{emergencyInput === undefined ? "未上报" : emergencyInput ? "正常" : "急停启动"}</strong>
                  <span className="ef-field">I0.0={emergencyInput === undefined ? "—" : Number(emergencyInput)}</span>
                </dd>
              </div>
              {gantryAxes.map(axis => {
                const { positionMm, speedMmS } = gantryReading(axis, plcRegisters);
                return (
                  <div key={axis} className="status-matrix-cell">
                    <dt>龙门 {axis.toUpperCase()} 轴</dt>
                    <dd>
                      <strong>{positionMm === undefined ? "—" : `${formatPlcNumber.format(positionMm)} mm`}</strong>
                      <span className="ef-field">{speedMmS === undefined ? "—" : `${formatPlcNumber.format(speedMmS)} mm/s`}</span>
                    </dd>
                  </div>
                );
              })}
            </dl>
            <div className="io-sticky-controls">
              <div className="abb-io-chips" role="group" aria-label="PLC 存储区筛选">
                {filters.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className="abb-ef-chip"
                    data-active={filter === item.id || undefined}
                    aria-pressed={filter === item.id}
                    onClick={() => setFilter(item.id)}
                  >
                    <span>{item.label}</span>
                    <em className="ef-field">{item.count}</em>
                  </button>
                ))}
              </div>
              <label className="io-search-box">
                <Search className="io-search-prefix" size={15} aria-hidden="true" />
                <input
                  type="search"
                  className="abb-io-search"
                  placeholder="搜索地址、名称或分组"
                  aria-label="筛选 PLC 点位"
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                />
              </label>
              <button
                type="button"
                className="abb-ef-chip io-sort-chip"
                data-active={highFirst || undefined}
                aria-pressed={highFirst}
                onClick={() => setHighFirst(v => !v)}
              >
                <span>高电平置顶</span>
              </button>
            </div>
            {groupEntries.length === 0 ? (
              <div className="abb-empty-state">
                <p>当前筛选条件下没有匹配的 PLC 点位。</p>
              </div>
            ) : (
              <div className="io-groups" role="list" aria-label="Siemens PLC 实时点位">
                {groupEntries.map(([groupName, items]) => {
                  const groupHigh = items.filter(item => item.high).length;
                  const expanded = forceExpand || (groupToggle[groupName] ?? groupName !== OTHER_IO);
                  return (
                    <div key={groupName} className="io-group" role="listitem">
                      <button
                        type="button"
                        className="io-group-head"
                        aria-expanded={expanded}
                        disabled={forceExpand}
                        onClick={() => setGroupToggle(prev => ({ ...prev, [groupName]: !expanded }))}
                      >
                        <span className="io-group-title">
                          {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                          <span>{groupName}</span>
                        </span>
                        <span className="io-group-count ef-field" data-has-high={groupHigh > 0 || undefined}>
                          {groupHigh > 0 ? `${groupHigh} 高 │ ` : ""}{items.length} 点
                        </span>
                      </button>
                      {expanded && (
                        <ul className="io-record-list">
                          {items.map(point => (
                            <li key={point.address} className="io-record-row is-plc" data-high={point.high || undefined}>
                              <code className="io-record-addr ef-field">{point.address}</code>
                              <span className="io-record-label" title={`${point.address} · ${point.name}（${point.group}）`}>
                                {point.name}
                              </span>
                              {point.bit
                                ? <span className="abb-io-bit ef-field" aria-label={point.high ? "高电平 1" : "低电平 0"}>{point.value}</span>
                                : <span className="plc-io-register ef-field">{plcRegisterText(point.address, point.value)}</span>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}

type ProductSubTab = "overview" | "robot-io" | "plc-io";
const PRODUCT_SUBTABS: readonly ProductSubTab[] = ["overview", "robot-io", "plc-io"];

function ProductPanel({
  frame,
  abbLive,
  plcIO,
  plcRegisters,
  mode,
  workcell,
  blueprintTelemetry,
  onResume,
  onStageHover,
  onStageFocus,
  onOpenBlueprint,
}: Props) {
  const [subTab, setSubTab] = useState<ProductSubTab>("overview");
  const subTabRefs = useRef<Partial<Record<ProductSubTab, HTMLButtonElement | null>>>({});
  const debugActive = Boolean(workcell?.ioDebugEnabled);
  const plcDrivenBlueprint = !debugActive && blueprintTelemetry?.mode === "plc";
  const activeBlueprint = debugActive
    ? (blueprintTelemetry?.mode === "debug" ? blueprintTelemetry : null)
    : (plcDrivenBlueprint ? blueprintTelemetry : null);
  const liveStage = mode === "following" && workcell?.liveRunning ? workcell.liveStage : null;
  const liveEnd = mode === "following" && !debugActive && !frame ? workcell?.liveEnd : null;
  const stopped = mode === "following" && !debugActive && !frame && workcell?.liveStopped;
  const grippersOnly = isGripperTracking(mode, frame, workcell);
  const activeStageIndex = frame?.stageIndex ?? activeBlueprint?.stageIndex ?? STEPS.findIndex(step => step.id === liveStage);
  const elapsedDisplay = frame?.elapsed ?? activeBlueprint?.elapsed ?? liveEnd?.elapsed ?? (liveStage ? workcell?.liveElapsed ?? null : null);
  const jointAngles = frame?.abb.joints ?? abbLive?.joints ?? activeBlueprint?.joints;
  const blueprintProgress = activeBlueprint && activeBlueprint.totalDuration > 0
    ? clamp(activeBlueprint.elapsed / activeBlueprint.totalDuration) * 100
    : 0;
  const statusSubtitle = activeBlueprint
    ? activeBlueprint.mode === "plc" && activeBlueprint.waitingFor
      ? `${activeBlueprint.stepIndex + 1}/${activeBlueprint.stepCount} │ ${activeBlueprint.waitingFor}`
      : activeBlueprint.mode === "plc" && activeBlueprint.triggeredBy
        ? `${activeBlueprint.stepIndex + 1}/${activeBlueprint.stepCount} │ ${activeBlueprint.stepLabel}（${activeBlueprint.triggeredBy}）`
        : `${activeBlueprint.stepIndex + 1}/${activeBlueprint.stepCount} │ ${activeBlueprint.stepLabel}`
    : liveOperationLabel(workcell, abbLive);

  const plcOnline = Boolean(plcIO) && workcell?.plc === "online";
  const robotSignals = normalizeAbbSignals(abbLive);
  const robotHighList = robotSignals.filter(sig => Boolean(sig.value));
  const plcAllPoints = normalizePlcPoints(plcIO, plcRegisters, plcOnline);
  const plcHighList = plcAllPoints.filter(point => point.high);
  const activeHighTotal = robotHighList.length + plcHighList.length;

  function onSubTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const currentIndex = PRODUCT_SUBTABS.indexOf(subTab);
    let nextIndex = currentIndex;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % PRODUCT_SUBTABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + PRODUCT_SUBTABS.length) % PRODUCT_SUBTABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = PRODUCT_SUBTABS.length - 1;
    else return;
    event.preventDefault();
    const next = PRODUCT_SUBTABS[nextIndex];
    setSubTab(next);
    subTabRefs.current[next]?.focus();
  }

  return (
    <>
      <section className="production-hero" aria-label="当前作业摘要" data-progress={activeBlueprint ? "true" : undefined}>
        <div className="production-hero-main">
          <div className="production-summary-main">
            <span className="production-summary-label">{grippersOnly ? "当前状态" : "当前工序"}</span>
            <h2>
              {stopped ? (grippersOnly ? "设备急停" : "作业强制结束") : liveEnd ? workpieceEndLabel(liveEnd) :
                grippersOnly ? "手动夹爪跟踪" :
                STEPS[activeStageIndex]?.label ?? frame?.stage ?? activeBlueprint?.stepLabel ??
                (abbLive ? abbLive.running ? "机器人实机运行" : "机器人实机待机" : "等待数据")}
            </h2>
          </div>
          {!grippersOnly && <div className="production-summary-time">
            <span className="production-summary-label"><Timer size={14} aria-hidden="true" />作业时长</span>
            <strong className="production-time" aria-label={formatDuration(elapsedDisplay)}>
              {elapsedDisplay != null && Number.isFinite(elapsedDisplay) ? fmtTime(elapsedDisplay) : "—"}
            </strong>
          </div>}
        </div>
        <p className="production-summary-sub" role="status">{statusSubtitle}</p>
        {activeBlueprint && (
          <div className="production-summary-progress" aria-hidden="true">
            <span style={{ width: `${blueprintProgress.toFixed(1)}%` }} />
          </div>
        )}
      </section>

      {debugActive && localHost() && (
        <BlueprintBar
          workcell={workcell}
          telemetry={activeBlueprint}
          onOpenBlueprint={onOpenBlueprint}
        />
      )}

      {/* Keep the tablist before its panel for keyboard navigation. CSS docks it below the readings. */}
      <div
        className="product-subtabs"
        role="tablist"
        aria-label="产品监控子视图"
        onKeyDown={onSubTabKeyDown}
      >
        {PRODUCT_SUBTABS.map(id => {
          const selected = id === subTab;
          const robot = id === "robot-io";
          const total = robot ? robotSignals.length : plcAllPoints.length;
          const high = robot ? robotHighList.length : plcHighList.length;
          return (
            <button
              key={id}
              ref={el => { subTabRefs.current[id] = el; }}
              id={`product-tab-${id}`}
              type="button"
              role="tab"
              className="product-subtab"
              tabIndex={selected ? 0 : -1}
              aria-selected={selected}
              aria-controls={`product-panel-${id}`}
              onClick={() => setSubTab(id)}
            >
              <span>{id === "overview" ? "总览" : robot ? "机器人 I/O" : "PLC I/O"}</span>
              {id !== "overview" && total > 0 && <em className="ef-field">{high}/{total}</em>}
            </button>
          );
        })}
      </div>

      <div
        key={subTab}
        id={`product-panel-${subTab}`}
        role="tabpanel"
        aria-labelledby={`product-tab-${subTab}`}
        className="product-content"
        data-offline={!plcOnline && !abbLive && !frame && !activeBlueprint || undefined}
        tabIndex={0}
      >
        {subTab === "overview" && <>
          {!grippersOnly && <section className="product-section" aria-labelledby="stages-heading">
            <SectionHead
              id="stages-heading"
              title="作业工序"
              meta={activeStageIndex >= 0 ? `${String(activeStageIndex + 1).padStart(2, "0")} / 0${STEPS.length}` : `共 ${STEPS.length} 步`}
            />
            <table className="production-stages" aria-label="选择工序聚焦对应工位">
              <thead className="sr-only">
                <tr>
                  <th scope="col">工序（点击聚焦）</th>
                  <th scope="col">耗时</th>
                </tr>
              </thead>
              <tbody>
                {STEPS.map((step, index) => {
                  const current = activeStageIndex === index;
                  const complete = Boolean(
                    (frame?.source === "simulation" && index < frame.stageIndex) ||
                    (!frame && activeBlueprint && index < activeBlueprint.stageIndex),
                  );
                  const end = STEPS[index + 1]?.at ?? DURATION;
                  const elapsed = frame
                    ? Math.min(end, Math.max(step.at, frame.elapsed)) - step.at
                    : 0;
                  return (
                    <tr
                      key={step.id}
                      className={
                        current
                          ? "production-stage-active"
                          : complete
                            ? "production-stage-done"
                            : "production-stage-pending"
                      }
                      aria-current={current ? "step" : undefined}
                      onPointerEnter={() => onStageHover(index)}
                      onPointerLeave={() => onStageHover(null)}
                      onClick={() => onStageFocus(index)}
                    >
                      <th scope="row">
                        <button
                          type="button"
                          className="production-stage-label"
                          title={`聚焦${step.label}`}
                          onFocus={() => onStageHover(index)}
                          onBlur={() => onStageHover(null)}
                        >
                          <span className="production-stage-no ef-field">
                            {complete ? (
                              <Check size={13} aria-hidden="true" />
                            ) : (
                              String(index + 1).padStart(2, "0")
                            )}
                          </span>
                          <span className="production-stage-name">{step.label}</span>
                        </button>
                      </th>
                      <td>
                        <span className="production-stage-duration">
                          {frame?.source === "simulation" && (current || complete)
                            ? formatDuration(elapsed)
                            : current
                              ? "执行中"
                              : !frame && activeBlueprint && complete
                                ? "完成"
                                : "—"}
                        </span>
                        <ChevronRight className="production-stage-arrow" size={13} aria-hidden="true" />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>}

          <section className="product-section" aria-labelledby="abb-axes-heading">
            <SectionHead
              id="abb-axes-heading"
              title="机器人六轴"
              meta={`${abbLive?.mechUnit || "IRB 120"} │ °`}
            />
            <dl className="joint-readings">
              {Array.from({ length: 6 }, (_, index) => (
                <JointReading key={index} index={index} angle={jointAngles?.[index]} />
              ))}
            </dl>
          </section>

          {plcOnline && (
            <section className="product-section" aria-labelledby="gantry-axes-heading">
              <SectionHead
                id="gantry-axes-heading"
                title="龙门滑台"
                meta="位置 / 速度"
              />
              <dl className="status-matrix">
                {gantryAxes.map(axis => {
                  const { positionMm, speedMmS } = gantryReading(axis, plcRegisters);
                  return (
                    <div key={axis} className="status-matrix-cell">
                      <dt>{axis.toUpperCase()} 轴<span className="sr-only">位置 / 速度</span></dt>
                      <dd>
                        <strong>{positionMm === undefined ? "—" : `${formatPlcNumber.format(positionMm)} mm`}</strong>
                        <span className="ef-field">{speedMmS === undefined ? "—" : `${formatPlcNumber.format(speedMmS)} mm/s`}</span>
                      </dd>
                    </div>
                  );
                })}
              </dl>
            </section>
          )}

          {mode === "paused" && (
            <Button tone="accent" onClick={onResume} icon={<Play size={15} />}>
              返回当前作业
            </Button>
          )}

          {activeHighTotal > 0 && (
            <section className="product-section" aria-labelledby="io-digest-heading">
              <SectionHead
                id="io-digest-heading"
                title="当前触发信号"
                meta={`非零 ${activeHighTotal} 路`}
              />
              <ul className="io-digest-tags" aria-label="当前非零信号">
                {robotHighList.slice(0, 4).map(sig => {
                  const meta = lookupRobotIo(sig.name);
                  return (
                    <li key={`r-${sig.name}`} className="io-digest-tag">
                      <code className="ef-field">{sig.name}</code>
                      <span>{sig.name === ROBOT_STATE_SIGNAL ? robotStateLabel(abbLive?.goShuchu) :
                        meta?.name.replace(/\s*\(.*?\)\s*/g, "")}</span>
                      <strong>{sig.value}</strong>
                    </li>
                  );
                })}
                {plcHighList.slice(0, 4).map(point => (
                  <li key={`p-${point.address}`} className="io-digest-tag">
                    <code className="ef-field">{point.address}</code>
                    <span>{point.name}</span>
                    <strong>{point.value}</strong>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>}
        {subTab === "robot-io" && <AbbSignalsSection abbLive={abbLive} workcell={workcell} />}
        {subTab === "plc-io" && <PlcLiveSection plcIO={plcIO} plcRegisters={plcRegisters} workcell={workcell} />}
      </div>
    </>
  );
}

function highlightRapid(line: string) {
  return tokenizeRapid(line).map(({ start, kind, text }) => kind
    ? <span key={start} className={`rapid-${kind}`}>{text}</span>
    : text);
}

const rapidSyncHints = {
  denied: "控制器拒绝读取程序，请在主机的机器人实时接入面板查看权限提示",
  mode: "等待确认机器人处于稳定的手动或自动模式",
  pending: "正在等待同步当前模块源码",
  unavailable: "未取得可用的模块源码，采集器将自动重试",
};

const highlightedRapidPreview = RAPID_PREVIEW.map(highlightRapid);

function ProgramPanel({ frame, abbLive }: { frame: Frame | null; abbLive: AbbLiveData | null }) {
  const simulated = frame?.source === "simulation";
  const [loadedSource, setSource] = useState<AbbProgramSource | null>(null);
  const [followLine, setFollowLine] = useState(true);
  const activeLineRef = useRef<HTMLLIElement | null>(null);
  const revision = abbLive ? abbLive.programRevision : frame?.abb.programRevision;
  const sync = abbLive?.programSync;
  const syncHint = sync ? rapidSyncHints[sync] : revision ? "正在加载模块源码" : "已读取当前行号，未同步模块源码";
  const source = loadedSource?.revision === revision ? loadedSource : null;
  const activeAbb = frame?.source === "live" ? frame.abb : abbLive;
  const position = frame ? rapidPosition(frame) : abbLive ? { line: abbLive.line, statement: abbLive.statement } : undefined;
  const line = position?.line;
  const highlightedSource = useMemo(() => source?.lines.map(rawLine => highlightRapid(rawLine || " ")), [source]);

  useEffect(() => {
    if (simulated || !revision) {
      setSource(null);
      return;
    }
    const controller = new AbortController();
    fetch(LINE_API + "/abb/program", { signal: controller.signal, cache: "no-store" })
      .then(res => (res.ok ? res.json() as Promise<{ program: AbbProgramSource | null }> : null))
      .then(data => {
        if (!controller.signal.aborted) setSource(data?.program ?? null);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [simulated, revision]);

  useEffect(() => {
    if (!followLine || line === undefined) return;
    activeLineRef.current?.scrollIntoView({ block: "center", behavior: "auto" });
  }, [followLine, line, source?.revision]);

  const opMode = abbOpModeInfo(abbLive?.opMode);
  const ctrl = abbCtrlStateInfo(abbLive?.ctrlState);
  const task = simulated ? "T_ROB1" : source?.task ?? (activeAbb?.task || "T_ROB1");
  const module = simulated ? "MainModule" : source?.module;
  const routine = simulated ? "PCB_Dispense" : activeAbb?.routine;

  return (
    <section className="rapid-program-panel" aria-labelledby="rapid-program-heading">
      <div className="rapid-meta-bar">
        <SectionHead
          id="rapid-program-heading"
          title="RAPID 程序"
          meta={abbLive && (
            <span className="ef-state-pill" data-tone={abbLive.running ? "active" : "standby"}>
              {abbLive.running ? "运行中" : "已停止"}
              {abbLive.speedRatio !== undefined ? ` · ${abbLive.speedRatio}%` : ""}
            </span>
          )}
        />
        {module || activeAbb?.program ? (
          <dl className="rapid-meta-main">
            <div><dt>任务</dt><dd>{task}</dd></div>
            {module
              ? <div><dt>模块</dt><dd>{module}</dd></div>
              : <div><dt>程序</dt><dd>{activeAbb?.program}</dd></div>}
            {module && routine && <div><dt>例程</dt><dd>{routine}</dd></div>}
          </dl>
        ) : (
          <span className="rapid-waiting"><SquareTerminal size={17} aria-hidden />等待机器人控制器程序数据</span>
        )}
        {abbLive && <div className="rapid-meta-tags">
          <span className="ef-state-pill" data-tone={opMode.tone}>{opMode.label}</span>
          <span className="ef-state-pill" data-tone={ctrl.tone}>{ctrl.label}</span>
        </div>}
      </div>
      <div className="rapid-code-block">
        {(simulated || line !== undefined || Boolean(source?.lines.length)) && (
          <div className="rapid-meta-footer">
            <div className="rapid-meta-tags">
              <h3>{simulated ? "程序示例" : source?.lines.length ? "程序源码" : "当前语句"}</h3>
              {line !== undefined && <span className="ef-state-pill" data-tone="current">第 {line} 行</span>}
              {!simulated && source && source.lines.length > 0 && <span>共 {source.lines.length} 行</span>}
            </div>
            {!simulated && source && source.lines.length > 0 && (
              <button
                type="button"
                className="abb-ef-chip"
                data-active={followLine || undefined}
                aria-pressed={followLine}
                onClick={() => setFollowLine(v => !v)}
              >
                <span>跟随当前行</span>
              </button>
            )}
          </div>
        )}

        {simulated && (
          <ol className="program-lines" aria-label="RAPID 程序示例">
            {highlightedRapidPreview.map((code, index) => {
              const lineNumber = RAPID_FIRST_LINE + index;
              const current = lineNumber === line;
              return (
                <li
                  key={lineNumber}
                  ref={current ? activeLineRef : undefined}
                  aria-current={current ? "true" : undefined}
                >
                  <span className="program-line-no">{current ? "▶ " : ""}{lineNumber}</span>
                  <code>{code}</code>
                </li>
              );
            })}
          </ol>
        )}

        {!simulated && highlightedSource && highlightedSource.length > 0 && (
          <ol className="program-lines program-lines-live" aria-label="RAPID 实时程序">
            {highlightedSource.map((code, index) => {
              const lineNumber = index + 1;
              const current = lineNumber === line;
              return (
                <li
                  key={lineNumber}
                  ref={current ? activeLineRef : undefined}
                  aria-current={current ? "true" : undefined}
                >
                  <span className="program-line-no">{current ? "▶ " : ""}{lineNumber}</span>
                  <code>{code}</code>
                </li>
              );
            })}
          </ol>
        )}

        {!simulated && (!source || source.lines.length === 0) && line !== undefined && (
          <ol className="program-lines" aria-label="RAPID 当前程序行">
            <li aria-current="true">
              <span className="program-line-no">▶ {line}</span>
              <code>{position?.statement ? highlightRapid(position.statement) : syncHint}</code>
            </li>
          </ol>
        )}

        {!simulated && (!source || source.lines.length === 0) && line === undefined && (
          <div className="abb-empty-state">
            <p>配置 RAPID 任务后可查看程序行号。主机仅在自动模式下同步模块源码。</p>
          </div>
        )}
      </div>
    </section>
  );
}

function MonitorCard({ props }: { props: Props }) {
  const scroll = useRef<HTMLDivElement>(null);
  const debugEnabled = localHost() && Boolean(props.workcell?.ioDebugEnabled);
  const tabs = debugEnabled ? [...monitorTabs, ioDebugTab] : monitorTabs;
  const activeTab = !debugEnabled && props.tab === ioDebugTab.id ? "production" : props.tab;
  useEffect(() => {
    scroll.current?.scrollTo(0, 0);
  }, [activeTab]);
  return (
    <Panel
      id="monitor-card"
      className="monitor-card"
      role="region"
      aria-label="产线监控"
    >
      <Tabs
        activationMode="manual"
        value={activeTab}
        onValueChange={(value) => {
          const tab = tabs.find((item) => item.id === value);
          if (tab) props.setTab(tab.id);
        }}
      >
        <div className="panel-tab-header">
          <TabsList
            className="panel-tabs monitor-tabs"
            data-io-debug={debugEnabled}
            aria-label="监控面板"
          >
            {tabs.map(({ id, label, icon: Icon }) => (
              <TabsTrigger key={id} value={id}>
                <Icon size={15} aria-hidden="true" />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <div className="monitor-scroll" ref={scroll}>
          <TabsContent
            value="production"
            className="monitor-panel monitor-production"
          >
            <ProductPanel {...props} />
          </TabsContent>
          <LoadBoundary key={activeTab}>
            <Suspense fallback={<LoadingPanel message="正在加载监控面板…" />}>
              <TabsContent value="inspection" className="monitor-panel">
                <InspectionPanel
                  selection={props.inspectionSelection}
                  onSelect={props.setInspectionSelection}
                  frame={props.frame}
                  playbackCycle={props.playbackCycle}
                  simulation={Boolean(props.workcell?.ioDebugEnabled)}
                  simulatedInspection={props.simulatedInspection}
                  onReplay={props.onReplay}
                />
              </TabsContent>
              <TabsContent value="program" className="monitor-panel">
                <ProgramPanel frame={props.frame} abbLive={props.abbLive} />
              </TabsContent>
              <TabsContent value="hmi" className="monitor-panel">
                <HmiMonitor io={props.plcIO} registers={props.plcRegisters} lastReadings={props.lastPlcReadings}
                  workcell={props.workcell} frame={props.frame} />
              </TabsContent>
              {debugEnabled && <TabsContent value={ioDebugTab.id} className="monitor-panel monitor-io">
                <MonitorIoDebug
                  points={props.workcell?.blueprintIoPoints ?? []}
                  io={props.blueprintTelemetry?.io}
                  onOpenBlueprint={props.onOpenBlueprint}
                  blueprintRunning={props.workcell?.blueprintRun?.state === "running" || props.workcell?.blueprintRun?.state === "paused"}
                  blueprintWaiting={props.workcell?.blueprintRun?.state === "waiting"}
                />
              </TabsContent>}
            </Suspense>
          </LoadBoundary>
        </div>
      </Tabs>
    </Panel>
  );
}

const minMonitorWidth = 356;
const minMonitorSceneWidth = 240;
const monitorWidthKey = "iot.monitor.panel-width";

function monitorWidthBounds() {
  const { innerWidth } = window;
  return {
    initial: Math.round(clamp(innerWidth / 3, 432, 616)),
    max: Math.max(
      minMonitorWidth,
      Math.min(Math.floor(innerWidth * 0.8), innerWidth - minMonitorSceneWidth),
    ),
  };
}

export function Monitor(props: Props) {
  const { panelOpen, setPanelOpen } = props;
  const panelLabel = panelOpen ? "收起面板" : "展开面板";
  const { width, handleProps } = useRightRailWidth({
    min: minMonitorWidth, storageKey: monitorWidthKey, viewportBounds: monitorWidthBounds,
  });
  const [pcbMessage, setPcbMessage] = useState("");
  const canAddPcb = localHost() && props.mode === "following" && props.workcell?.liveMode === "manual" &&
    !props.workcell.ioDebugEnabled && props.frame?.source !== "simulation";
  useEffect(() => { if (!canAddPcb) setPcbMessage(""); }, [canAddPcb]);
  useEffect(() => {
    setPanelOpen(true);
  }, [props.tab, setPanelOpen]);

  return (
    <div className="monitor-controls" inert={waitingForEntry(props.entry)}>
      <h1 className="sr-only">全景监控</h1>
      <div className="monitor-scene-tools" style={{ "--rail-inset": panelOpen ? `calc(${width}px + var(--edge))` : "0px" } as CSSProperties}>
        <ViewportTools
          trace={props.trace}
          onTrace={props.onTrace}
          onReset={props.onReset}
        >
          {canAddPcb && <>
            <Button tone="plain" onClick={() => setPcbMessage(props.onAddPcb() ? "" : "进料带无空位")}
              title="在普通传送带上新增一块 PCB">
              <span className="viewport-tool-icon" aria-hidden="true"><CircuitBoard /></span>
              <span>新增 PCB</span>
            </Button>
            <Button tone="plain" onClick={() => {
              props.onResetPcbs();
              setPcbMessage("");
            }} title="清空画面中的 PCB，并在普通传送带上放回一块">
              <span className="viewport-tool-icon" aria-hidden="true"><RotateCcw /></span>
              <span>复位 PCB</span>
            </Button>
            {pcbMessage && <span className="viewport-tool-status" role="status">{pcbMessage}</span>}
          </>}
        </ViewportTools>
      </div>
      <button
        type="button"
        className="monitor-panel-toggle"
        aria-label={panelLabel}
        title={panelLabel}
        aria-expanded={panelOpen}
        aria-controls="monitor-rail"
        onClick={() => setPanelOpen(!panelOpen)}
      >
        {panelOpen ? <PanelRightClose aria-hidden="true" /> : <PanelRightOpen aria-hidden="true" />}
      </button>
      <aside
        ref={props.registerRail}
        id="monitor-rail"
        className="monitor-stack"
        aria-label="工位面板"
        data-collapsed={!panelOpen}
        style={{ "--monitor-width": `${width}px` } as CSSProperties}
      >
        <div
          {...handleProps}
          className="right-rail-resize monitor-resize"
          aria-label="调整监控面板宽度"
          aria-controls="monitor-card"
          title="拖动调整面板宽度"
        />
        <MonitorCard props={props} />
      </aside>
    </div>
  );
}
