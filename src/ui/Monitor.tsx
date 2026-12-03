import { Check, ChevronDown, ChevronRight, PanelRight, Pause, Play, Repeat, Square, Workflow } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { defaultBlueprintProgram } from "../blueprint/compiler";
import {
  lookupRobotIo,
  PLC_MEMORY_MAP,
  type PlcMemoryEntry,
} from "../blueprint/plcMemoryMap";
import type { BlueprintLiveTelemetry } from "../blueprint/types";
import { formatPlcNumber, GANTRY_PLC, gantryAxes, gantryReading } from "../sim/gantryFeedback";
import { controlBlueprintRun, pulseBlueprintStart, saveRemoteBlueprint } from "../sim/ioDebug";
import {
  clamp,
  DURATION,
  LINE_API,
  PLC_START_SIGNAL,
  STEPS,
  type AbbLiveData,
  type AbbProgramSource,
  type AbbSignal,
  type Cycle,
  type Frame,
  type PlcBits,
  type PlcRegisters,
  type Statistics,
  type WorkcellStatus,
} from "../sim/types";
import { rapidPosition, RAPID_FIRST_LINE, RAPID_PREVIEW } from "../sim/rapid";
import { PLC_MODE_SELECTOR, ROBOT_STATE_SIGNAL, readPlcSelectedMode, robotStateLabel } from "../sim/workcellIo";
import {
  abbCtrlStateInfo,
  abbOpModeInfo,
  Button,
  formatJointAngle,
  Panel,
  ViewportTools,
  liveOperationLabel,
  workpieceEndLabel,
  type Mode,
} from "./common";
import { InspectionPanel, type InspectionSelection } from "./InspectionPanel";
import { MonitorAssistant } from "./MonitorAssistant";
import { MonitorIoDebug } from "./MonitorIoDebug";
import type { SpeechCommandHandler } from "./useLocalSpeech";
import "./monitor.css";

const monitorTabs = [
  { id: "production", label: "产品监控" },
  { id: "inspection", label: "视觉质检" },
  { id: "program", label: "程序监控" },
  { id: "statistics", label: "生产数据" },
] as const;
const ioDebugTab = { id: "io-debug", label: "I/O 调试" } as const;
export type MonitorTab = (typeof monitorTabs)[number]["id"] | typeof ioDebugTab.id;
export type MonitorEntry = "waiting" | "revealing" | "enter" | "static";

function waitingForEntry(entry: MonitorEntry) {
  return entry === "waiting" || entry === "revealing";
}

interface Props {
  mode: Mode;
  frame: Frame | null;
  abbLive: AbbLiveData | null;
  plcIO: PlcBits | null;
  plcRegisters: PlcRegisters | null;
  entry: MonitorEntry;
  panelOpen: boolean;
  setPanelOpen(open: boolean): void;
  tab: MonitorTab;
  setTab(value: MonitorTab): void;
  registerRail(element: HTMLElement | null): void;
  inspectionSelection: InspectionSelection;
  setInspectionSelection(selection: InspectionSelection): void;
  playbackCycle?: Cycle;
  showCapture(seq: 1 | 2, cycleId?: string): void;
  trace: boolean;
  statistics?: Statistics;
  workcell: WorkcellStatus | null;
  blueprintTelemetry: BlueprintLiveTelemetry | null;
  onTrace(): void;
  onReset(): void;
  onStageHover(index: number | null): void;
  onStageFocus(index: number): void;
  onResume(): void;
  onReplay(cycleId: string): void;
  onOpenBlueprint(): void;
}

const seconds = (value: number) => value.toFixed(1) + " s";

function SectionHead({
  id,
  title,
  meta,
}: {
  id: string;
  title: string;
  meta?: ReactNode;
}) {
  return (
    <div className="monitor-section-head">
      <h3 id={id}>{title}</h3>
      <span className="monitor-section-rule" aria-hidden="true" />
      {meta !== undefined && meta !== null && (
        <span className="monitor-section-meta ef-field">{meta}</span>
      )}
    </div>
  );
}

function JointReading({ index, angle }: { index: number; angle?: number }) {
  const width = clamp(Math.abs(angle ?? 0) / 180) * 50;
  return (
    <div className="joint-cell">
      <div className="joint-head">
        <dt>J{index + 1}</dt>
        <dd className="joint-angle">{formatJointAngle(angle)}</dd>
      </div>
      <span className="joint-track" aria-hidden="true">
        {angle !== undefined && angle !== 0 && (
          <span
            className="joint-fill"
            data-negative={angle < 0}
            style={{ width: `${width}%` }}
          />
        )}
      </span>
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
                title={blueprint && !hasSteps ? `请先在蓝图中将动作连接到 PLC ${PLC_START_SIGNAL} 启动积木` : undefined}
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
          <div className="monitor-blueprint-right">
            <span className="bp-bar-sep" role="separator" aria-orientation="vertical" />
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
          <span>{ROBOT_STATE_SIGNAL}={abbLive?.goShuchu ?? "—"} · {robotStateLabel(abbLive?.goShuchu)}</span>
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
  ["启动、停止与运行状态", [ROBOT_STATE_SIGNAL, "DI10_10", "DI10_11", "DI10_9", "DI10_7", "DI10_8", "DO10_10", "DO10_11", "DO10_12"]],
  ["喷胶与夹爪", ["DO10_3", "DO10_4", "DI10_4", "DI10_5"]],
  ["进料、质检与 UV 交接", ["DI10_6", "DI10_14", "DI10_15", "DO10_5"]],
]);

const PLC_PRIORITY = ioPriority([
  ["启动、停止与急停", [
    PLC_MODE_SELECTOR, "I0.2", "I0.3", "I0.0", "M0.2", "M0.3", "M0.0", "M0.1", "Q8.2", "Q8.3", "Q8.1", "Q12.7", "I3.3", "I3.4", "I3.5",
  ]],
  ["普通传送带", ["Q8.6", "I2.2", "M4.7", "Q12.6"]],
  ["抓取与点胶", ["I1.3", "I1.4", "M4.3", "M4.2", "Q12.4", "Q12.5", "Q1.6"]],
  ["相机与视觉判定", ["Q1.5", "M10.7", "M10.4", "M10.5", "M10.6", "M10.0", "M10.1", "Q2.0", "Q2.1"]],
  ["UV 与上带交接", ["I3.6", "Q8.4", "Q8.7", "I1.7", "M4.4"]],
  ["龙门滑台与夹爪", ["VD702", "VD706", "VD802", "VD806", "I2.0", "I2.1", "M4.1", "M4.0", "Q1.7", "M12.2"]],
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
  return [...signals.values()];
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
      label: meta?.name && meta.name.toLowerCase() !== sig.name.toLowerCase() ? meta.name : "",
      group: ROBOT_PRIORITY.points.get(sig.name)?.group ?? OTHER_IO,
      originalGroup: meta?.group ?? sig.category ?? "",
      linkedPlc: meta?.linkedPlc,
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
          sig.originalGroup.toLowerCase().includes(needle) ||
          (sig.linkedPlc?.toLowerCase().includes(needle) ?? false)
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
          <div className="abb-empty-state ef-hatch-fill">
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
              <label className="io-search-box">
                <span className="io-search-prefix" aria-hidden="true">//</span>
                <input
                  type="search"
                  className="abb-io-search"
                  placeholder="筛选变量名、中文说明或联动 PLC 地址…"
                  aria-label="筛选 DI / DO 变量名"
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                />
              </label>
            </div>
            {groupEntries.length === 0 ? (
              <div className="abb-empty-state ef-hatch-fill">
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
                                {(sig.label || sig.linkedPlc) && (
                                  <span className="io-record-desc">
                                    {sig.label}
                                    {sig.linkedPlc ? `${sig.label ? " │ " : ""}PLC ${sig.linkedPlc}` : ""}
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
    .map(point => {
      const { address } = point;
      const entry = plcEntryByAddress.get(address);
      const area = address[0] as "I" | "Q" | "M" | "V";
      const high = point.bit && point.value === 1;
      return {
        ...point,
        area,
        name: entry?.name ?? `${area} 区未命名点位`,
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

  const plcMode = readPlcSelectedMode(plcIO);
  const modeSelector = plcIO?.[PLC_MODE_SELECTOR];
  const isRunning = Boolean(plcIO?.["M0.2"]);
  const isStopped = Boolean(plcIO?.["M0.3"]);
  const emergencyInput = plcIO?.["I0.0"];
  const yHomed = Boolean(plcIO?.["V710.1"]);
  const zHomed = Boolean(plcIO?.["V810.1"]);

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
          <div className="abb-empty-state ef-hatch-fill">
            <p>连接西门子 S7-200 SMART PLC 后，将按工位分组实时显示运行模式与 I / Q / M / V 点位状态。</p>
          </div>
        ) : (
          <>
            <dl className="status-matrix">
              <div className="status-matrix-cell" data-tone={plcMode === "auto" ? "active" : plcMode === "manual" ? "warn" : "standby"}>
                <dt>运行模式</dt>
                <dd>
                  <strong>{plcMode === "auto" ? "自动模式" : plcMode === "manual" ? "手动模式" : "未知"}</strong>
                  <span className="ef-field">{PLC_MODE_SELECTOR}={modeSelector == null ? "—" : Number(modeSelector)}</span>
                </dd>
              </div>
              <div className="status-matrix-cell" data-tone={isRunning ? "active" : "standby"}>
                <dt>设备运行</dt>
                <dd>
                  <strong>{isRunning ? "运行中" : isStopped ? "停止指示亮" : "待机"}</strong>
                  <span className="ef-field">M0.2={plcIO?.["M0.2"] === undefined ? "—" : Number(isRunning)}</span>
                </dd>
              </div>
              <div className="status-matrix-cell" data-tone="standby">
                <dt>急停输入</dt>
                <dd>
                  <strong>{emergencyInput === undefined ? "未上报" : emergencyInput ? "高电平" : "低电平"}</strong>
                  <span className="ef-field">I0.0={emergencyInput === undefined ? "—" : Number(emergencyInput)}</span>
                </dd>
              </div>
              <div className="status-matrix-cell" data-tone={yHomed && zHomed ? "active" : "standby"}>
                <dt>龙门回零</dt>
                <dd>
                  <strong>{yHomed && zHomed ? "双轴已回零" : yHomed || zHomed ? "单轴回零" : "待回零"}</strong>
                  <span className="ef-field">Y{yHomed ? 1 : 0} │ Z{zHomed ? 1 : 0}</span>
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
              <label className="io-search-box">
                <span className="io-search-prefix" aria-hidden="true">//</span>
                <input
                  type="search"
                  className="abb-io-search"
                  placeholder="筛选地址、名称或分组（如 VD702、夹爪、龙门）…"
                  aria-label="筛选 PLC 点位"
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                />
              </label>
            </div>
            {groupEntries.length === 0 ? (
              <div className="abb-empty-state ef-hatch-fill">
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
  const job = mode === "following" && !debugActive ? workcell?.monitorJob : null;
  const plcDrivenBlueprint = !debugActive && blueprintTelemetry?.mode === "plc";
  const activeBlueprint = debugActive
    ? (blueprintTelemetry?.mode === "debug" ? blueprintTelemetry : null)
    : (plcDrivenBlueprint ? blueprintTelemetry : null);
  const liveStage = mode === "following" && workcell?.liveRunning ? workcell.liveStage : null;
  const liveEnd = mode === "following" && !debugActive && !frame ? workcell?.liveEnd : null;
  const stopped = mode === "following" && !debugActive && !frame && workcell?.liveStopped;
  const activeStageIndex = frame?.stageIndex ?? activeBlueprint?.stageIndex ?? STEPS.findIndex(step => step.id === liveStage);
  const elapsedDisplay = job ? job.duration ?? Math.max(0, (Date.now() - job.startedAtMs) / 1000) :
    frame?.elapsed ?? activeBlueprint?.elapsed ?? liveEnd?.elapsed ?? (liveStage ? workcell?.liveElapsed ?? null : null);
  const jointAngles = frame?.abb.joints ?? abbLive?.joints ?? activeBlueprint?.joints;
  const blueprintProgress = activeBlueprint && activeBlueprint.totalDuration > 0
    ? clamp(activeBlueprint.elapsed / activeBlueprint.totalDuration) * 100
    : 0;
  const statusSubtitle = job
    ? job.running ? workcell?.abb === "online" ? "正在记录 TCP 轨迹" : "作业已开始，等待机器人数据" : "本次 TCP 轨迹记录已结束"
    : activeBlueprint
    ? activeBlueprint.mode === "plc" && activeBlueprint.waitingFor
      ? `${activeBlueprint.stepIndex + 1}/${activeBlueprint.stepCount} │ ${activeBlueprint.waitingFor}`
      : activeBlueprint.mode === "plc" && activeBlueprint.triggeredBy
        ? `${activeBlueprint.stepIndex + 1}/${activeBlueprint.stepCount} │ ${activeBlueprint.stepLabel}（${activeBlueprint.triggeredBy}）`
        : `${activeBlueprint.stepIndex + 1}/${activeBlueprint.stepCount} │ ${activeBlueprint.stepLabel}`
    : liveOperationLabel(workcell, abbLive);

  const abbOnline = Boolean(abbLive) && workcell?.abb === "online";
  const plcOnline = Boolean(plcIO) && workcell?.plc === "online";
  const abbOp = abbOnline ? abbOpModeInfo(abbLive?.opMode) : null;
  const plcMode = readPlcSelectedMode(plcIO);
  const abbTone = !abbOnline ? "standby" : abbOp?.tone === "warn" ? "warn" : abbLive?.running ? "active" : "ready";
  const plcTone = !plcOnline ? "standby" : plcMode === "manual" ? "warn" : plcIO?.["M0.2"] ? "active" : "ready";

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
      {/* Zone 1: Read-only live status hero (rectangular, never cut-corner) */}
      <section className="production-hero" aria-label="当前作业摘要" data-progress={activeBlueprint ? "true" : undefined}>
        <div className="production-hero-main">
          <div className="production-summary-main">
            <span className="production-summary-label">当前工序</span>
            <h2>
              {job ? job.running ? STEPS[activeStageIndex]?.label ?? "作业进行中" : "作业已结束" :
                stopped ? "作业强制结束" : liveEnd ? workpieceEndLabel(liveEnd) :
                STEPS[activeStageIndex]?.label ?? frame?.stage ?? activeBlueprint?.stepLabel ??
                (abbLive ? abbLive.running ? "机器人实机运行" : "机器人实机待机" : "等待数据")}
            </h2>
            <p className="production-summary-sub" role="status">{statusSubtitle}</p>
          </div>
          <div className="production-summary-time">
            <span className="production-summary-label">作业时长</span>
            <strong className="production-time">
              {elapsedDisplay !== null ? (
                <>
                  {elapsedDisplay.toFixed(1)}
                  <small> s</small>
                </>
              ) : (
                "—"
              )}
            </strong>
          </div>
        </div>
        <div className="production-device-bar" aria-label="现场控制器联机状态">
          <div className="production-device-item">
            <span className="production-device-name">机器人</span>
            <span className="ef-state-pill" data-tone={abbTone}>
              {abbOnline
                ? `${abbOp?.label ?? "在线"} │ ${abbLive?.goShuchu != null ? robotStateLabel(abbLive.goShuchu) :
                  abbLive?.running ? "运行中" : "待机"}`
                : "未连接"}
            </span>
          </div>
          <div className="production-device-item">
            <span className="production-device-name">PLC</span>
            <span className="ef-state-pill" data-tone={plcTone}>
              {plcOnline
                ? `${plcMode === "auto" ? "自动" : plcMode === "manual" ? "手动" : "在线"} │ ${plcIO?.["M0.2"] ? "运行中" : plcIO?.["M0.3"] ? "已停止" : "待机"}`
                : "未连接"}
            </span>
          </div>
        </div>
        {activeBlueprint && (
          <div className="production-summary-progress" aria-hidden="true">
            <span style={{ width: `${blueprintProgress.toFixed(1)}%` }} />
          </div>
        )}
      </section>

      {/* Zone 2: Dedicated interactive simulation controls (cut-corner buttons) */}
      {debugActive && (
        <BlueprintBar
          workcell={workcell}
          telemetry={activeBlueprint}
          onOpenBlueprint={onOpenBlueprint}
        />
      )}

      {/* Zone 3: Level-2 segmented view switcher (Endfield ink-fill active segment) */}
      <div className="product-subtabs-band">
        <div
          className="product-subtabs"
          role="tablist"
          aria-label="产品监控子视图"
          onKeyDown={onSubTabKeyDown}
        >
          <button
            ref={el => { subTabRefs.current.overview = el; }}
            id="product-tab-overview"
            type="button"
            role="tab"
            className="product-subtab"
            tabIndex={subTab === "overview" ? 0 : -1}
            aria-selected={subTab === "overview"}
            aria-controls="product-panel-overview"
            onClick={() => setSubTab("overview")}
          >
            <span>总览</span>
          </button>
          <button
            ref={el => { subTabRefs.current["robot-io"] = el; }}
            id="product-tab-robot-io"
            type="button"
            role="tab"
            className="product-subtab"
            tabIndex={subTab === "robot-io" ? 0 : -1}
            aria-selected={subTab === "robot-io"}
            aria-controls="product-panel-robot-io"
            onClick={() => setSubTab("robot-io")}
          >
            <span>机器人 I/O</span>
            {robotSignals.length > 0 && (
              <em className="ef-field" data-has-high={robotHighList.length > 0 || undefined}>
                {robotHighList.length}/{robotSignals.length}
              </em>
            )}
          </button>
          <button
            ref={el => { subTabRefs.current["plc-io"] = el; }}
            id="product-tab-plc-io"
            type="button"
            role="tab"
            className="product-subtab"
            tabIndex={subTab === "plc-io" ? 0 : -1}
            aria-selected={subTab === "plc-io"}
            aria-controls="product-panel-plc-io"
            onClick={() => setSubTab("plc-io")}
          >
            <span>PLC I/O</span>
            {plcAllPoints.length > 0 && (
              <em className="ef-field" data-has-high={plcHighList.length > 0 || undefined}>
                {plcHighList.length}/{plcAllPoints.length}
              </em>
            )}
          </button>
        </div>
      </div>

      {/* Zone 4: Sub-view content */}
      {subTab === "overview" && (
        <div
          id="product-panel-overview"
          role="tabpanel"
          aria-labelledby="product-tab-overview"
          className="product-subview"
        >
          <section className="product-section" aria-labelledby="stages-heading">
            <SectionHead
              id="stages-heading"
              title="作业工序"
              meta={activeStageIndex >= 0 ? `${String(activeStageIndex + 1).padStart(2, "0")} / 0${STEPS.length}` : `共 ${STEPS.length} 步`}
            />
            <table className="production-stages">
              <thead>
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
                            ? seconds(elapsed)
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
          </section>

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
                meta={`Y${plcIO?.["V710.1"] ? "已回零" : "待回零"} │ Z${plcIO?.["V810.1"] ? "已回零" : "待回零"}`}
              />
              <dl className="status-matrix">
                {gantryAxes.map(axis => {
                  const { positionMm, speedMmS } = gantryReading(axis, plcRegisters);
                  return (
                    <div key={axis} className="status-matrix-cell">
                      <dt>{axis.toUpperCase()} 轴位置 / 速度</dt>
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

          {activeHighTotal > 0 && (
            <section className="product-section" aria-labelledby="io-digest-heading">
              <SectionHead
                id="io-digest-heading"
                title="当前触发信号"
                meta={`高电平 ${activeHighTotal} 路`}
              />
              <ul className="io-digest-tags" aria-label="当前高电平信号">
                {robotHighList.slice(0, 4).map(sig => {
                  const meta = lookupRobotIo(sig.name);
                  return (
                    <li key={`r-${sig.name}`} className="io-digest-tag">
                      <code className="ef-field">{sig.name}</code>
                      {meta?.name && meta.name.toLowerCase() !== sig.name.toLowerCase() && (
                        <span>{meta.name.replace(/\s*\(.*?\)\s*/g, "")}</span>
                      )}
                    </li>
                  );
                })}
                {plcHighList.slice(0, 4).map(point => (
                  <li key={`p-${point.address}`} className="io-digest-tag">
                    <code className="ef-field">{point.address}</code>
                    <span>{point.name}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {mode === "paused" && (
            <Button tone="accent" onClick={onResume} icon={<Play size={15} />}>
              返回当前作业
            </Button>
          )}
        </div>
      )}

      {subTab === "robot-io" && (
        <div
          id="product-panel-robot-io"
          role="tabpanel"
          aria-labelledby="product-tab-robot-io"
        >
          <AbbSignalsSection abbLive={abbLive} workcell={workcell} />
        </div>
      )}

      {subTab === "plc-io" && (
        <div
          id="product-panel-plc-io"
          role="tabpanel"
          aria-labelledby="product-tab-plc-io"
        >
          <PlcLiveSection plcIO={plcIO} plcRegisters={plcRegisters} workcell={workcell} />
        </div>
      )}
    </>
  );
}

const rapidTokens =
  /(?<comment>!.*$)|(?<string>"(?:""|[^"])*")|\b(?:(?<instruction>MODULE|ENDMODULE|PROC|ENDPROC|FUNC|ENDFUNC|TRAP|ENDTRAP|MoveJ|MoveL|MoveC|MoveAbsJ|WaitDI|WaitDO|WaitTime|WaitUntil|SetDO|SetGO|SetAO|Set|Reset|PulseDO|IF|THEN|ELSEIF|ELSE|ENDIF|WHILE|DO|ENDWHILE|FOR|FROM|TO|STEP|ENDFOR|TEST|CASE|DEFAULT|ENDTEST|RETURN|EXIT|Stop|TPWrite|VAR|CONST|PERS|LOCAL|TASK)|(?<value>[vz]?\d+(?:\.\d+)?|fine|TRUE|FALSE))\b/gi;

function highlightRapid(line: string) {
  const content: ReactNode[] = [];
  let offset = 0;
  for (const match of line.matchAll(rapidTokens)) {
    const token = match[0];
    content.push(line.slice(offset, match.index));
    const cls = match.groups?.comment
      ? "rapid-comment"
      : match.groups?.string
        ? "rapid-string"
        : match.groups?.instruction
          ? "rapid-instruction"
          : "rapid-value";
    content.push(
      <span key={match.index} className={cls}>
        {token}
      </span>,
    );
    offset = match.index + token.length;
  }
  content.push(line.slice(offset));
  return content;
}

const highlightedRapidPreview = RAPID_PREVIEW.map(highlightRapid);

function ProgramPanel({ frame, abbLive }: { frame: Frame | null; abbLive: AbbLiveData | null }) {
  const simulated = frame?.source === "simulation";
  const [source, setSource] = useState<AbbProgramSource | null>(null);
  const [followLine, setFollowLine] = useState(true);
  const activeLineRef = useRef<HTMLLIElement | null>(null);
  const revision = abbLive?.programRevision ?? frame?.abb.programRevision;
  const activeAbb = frame?.source === "live" ? frame.abb : abbLive;
  const position = frame ? rapidPosition(frame) : abbLive ? { line: abbLive.line, statement: abbLive.statement } : undefined;
  const line = position?.line;

  useEffect(() => {
    if (simulated || (!revision && !activeAbb?.module && !activeAbb?.program)) {
      if (!activeAbb) setSource(null);
      return;
    }
    const controller = new AbortController();
    fetch(LINE_API + "/abb/program", { signal: controller.signal, cache: "no-store" })
      .then(res => (res.ok ? res.json() as Promise<{ program: AbbProgramSource | null }> : null))
      .then(data => {
        if (!controller.signal.aborted && data) setSource(data.program);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [simulated, revision, activeAbb?.module, activeAbb?.program]);

  useEffect(() => {
    if (!followLine || line === undefined) return;
    activeLineRef.current?.scrollIntoView({ block: "center", behavior: "auto" });
  }, [followLine, line, source?.revision]);

  const opMode = abbOpModeInfo(abbLive?.opMode);
  const ctrl = abbCtrlStateInfo(abbLive?.ctrlState);
  const programTitle = simulated
    ? "T_ROB1 │ MainModule / PCB_Dispense"
    : source
      ? `${source.task} │ ${source.module}${activeAbb?.routine ? ` / ${activeAbb.routine}` : ""}`
      : activeAbb?.program
        ? `${activeAbb.task || "T_ROB1"} │ ${activeAbb.program}`
        : "等待机器人控制器程序数据";

  return (
    <section className="rapid-program-panel" aria-labelledby="rapid-program-heading">
      <SectionHead
        id="rapid-program-heading"
        title="运行程序"
        meta={line !== undefined ? <span className="ef-tag is-current ef-field">第 {line} 行</span> : undefined}
      />
      <div className="rapid-meta-bar">
        <div className="rapid-meta-main ef-field">{programTitle}</div>
        <div className="rapid-meta-footer">
          <div className="rapid-meta-tags">
            {abbLive && (
              <>
                <span className="ef-state-pill" data-tone={opMode.tone}>{opMode.label}</span>
                <span className="ef-state-pill" data-tone={ctrl.tone}>{ctrl.label}</span>
                <span className="ef-state-pill" data-tone={abbLive.running ? "active" : "standby"}>
                  {abbLive.running ? "运行中" : "已停止"}
                  {abbLive.speedRatio !== undefined ? ` │ ${abbLive.speedRatio}%` : ""}
                </span>
              </>
            )}
            {!simulated && source && source.lines.length > 0 && (
              <span className="ef-state-pill ef-field">{source.lines.length} 行</span>
            )}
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
      </div>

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

      {!simulated && source && source.lines.length > 0 && (
        <ol className="program-lines program-lines-live" aria-label="RAPID 实时程序">
          {source.lines.map((rawLine, index) => {
            const lineNumber = index + 1;
            const current = lineNumber === line;
            return (
              <li
                key={lineNumber}
                ref={current ? activeLineRef : undefined}
                aria-current={current ? "true" : undefined}
              >
                <span className="program-line-no">{current ? "▶ " : ""}{lineNumber}</span>
                <code>{highlightRapid(rawLine || " ")}</code>
              </li>
            );
          })}
        </ol>
      )}

      {!simulated && (!source || source.lines.length === 0) && line !== undefined && (
        <ol className="program-lines" aria-label="RAPID 当前程序行">
          <li aria-current="true">
            <span className="program-line-no">▶ {line}</span>
            <code>{position?.statement ? highlightRapid(position.statement) : "（已读取当前行号，控制器未开放整模块文本）"}</code>
          </li>
        </ol>
      )}

      {!simulated && (!source || source.lines.length === 0) && line === undefined && (
        <div className="abb-empty-state ef-hatch-fill">
          <p>连接机器人控制器后，将在此载入当前运行的 RAPID 模块源码并实时高亮当前执行行。</p>
        </div>
      )}
    </section>
  );
}

function StatisticsPanel({
  statistics,
}: Pick<Props, "statistics">) {
  if (!statistics) return <p className="monitor-panel-caption">等待生产数据</p>;
  const rows = [
    ["累计工件", statistics.total.toLocaleString("zh-CN")],
    ["合格", statistics.ok.toLocaleString("zh-CN")],
    ["不合格", statistics.ng.toLocaleString("zh-CN")],
    ["待复核", statistics.review.toLocaleString("zh-CN")],
    [
      "合格率",
      statistics.yield === null ? "—" : statistics.yield.toFixed(1) + "%",
    ],
    ["生产节拍", seconds(statistics.takt)],
  ];
  return (
    <section
      className="production-statistics"
      aria-labelledby="statistics-heading"
    >
      <SectionHead id="statistics-heading" title="生产统计" meta="实时累计" />
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function MonitorCard({ props }: { props: Props }) {
  const scroll = useRef<HTMLDivElement>(null);
  const debugEnabled = props.workcell?.ioDebugEnabled ?? false;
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
        <div className="monitor-tab-header">
          <TabsList
            className="monitor-tabs"
            data-io-debug={debugEnabled}
            aria-label="监控面板"
          >
            {tabs.map(({ id, label }) => (
              <TabsTrigger key={id} value={id}>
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
          <TabsContent value="inspection" className="monitor-panel">
            <InspectionPanel
              selection={props.inspectionSelection}
              onSelect={props.setInspectionSelection}
              frame={props.frame}
              playbackCycle={props.playbackCycle}
              onReplay={props.onReplay}
            />
          </TabsContent>
          <TabsContent value="program" className="monitor-panel">
            <ProgramPanel frame={props.frame} abbLive={props.abbLive} />
          </TabsContent>
          <TabsContent value="statistics" className="monitor-panel">
            <StatisticsPanel statistics={props.statistics} />
          </TabsContent>
          {debugEnabled && <TabsContent value={ioDebugTab.id} className="monitor-panel monitor-io">
            <MonitorIoDebug
              points={props.workcell?.ioPoints ?? []}
              blueprintRunning={props.workcell?.blueprintRun?.state === "running" || props.workcell?.blueprintRun?.state === "paused"}
              blueprintWaiting={props.workcell?.blueprintRun?.state === "waiting"}
            />
          </TabsContent>}
        </div>
      </Tabs>
    </Panel>
  );
}

const minMonitorWidth = 356;
const maxMonitorWidth = 720;
const monitorWidthKey = "iot.monitor.panel-width";

function monitorWidthBounds() {
  const { innerWidth, innerHeight } = window;
  return {
    initial:
      innerWidth >= 1600 && innerHeight >= 860
        ? Math.round(clamp(innerWidth * 0.25, 420, 520)) + 40
        : 432,
    max: Math.max(
      minMonitorWidth,
      Math.min(maxMonitorWidth, Math.floor(innerWidth * 0.6)),
    ),
  };
}

function readMonitorWidth() {
  try {
    const width = Number(window.localStorage.getItem(monitorWidthKey));
    return Number.isInteger(width) &&
      width >= minMonitorWidth &&
      width <= maxMonitorWidth
      ? width
      : undefined;
  } catch {
    return undefined;
  }
}

function rememberMonitorWidth(width: number) {
  try {
    window.localStorage.setItem(monitorWidthKey, String(width));
  } catch {
    // Resizing still works when browser storage is unavailable.
  }
}

function MonitorRail({ props, open }: { props: Props; open: boolean }) {
  const [bounds, setBounds] = useState(monitorWidthBounds);
  const [preferredWidth, setPreferredWidth] = useState(readMonitorWidth);
  const drag = useRef<{
    pointer: number;
    x: number;
    startWidth: number;
    preferredWidth?: number;
    width: number;
  } | null>(null);
  const width = clamp(
    preferredWidth ?? bounds.initial,
    minMonitorWidth,
    bounds.max,
  );

  useEffect(() => {
    const resize = () => setBounds(monitorWidthBounds());
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    drag.current = {
      pointer: event.pointerId,
      x: event.clientX,
      startWidth: width,
      preferredWidth,
      width,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    const next = clamp(
      Math.round(current.startWidth + current.x - event.clientX),
      minMonitorWidth,
      bounds.max,
    );
    if (next === current.width) return;
    current.width = next;
    setPreferredWidth(next);
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    if (current.width === current.startWidth)
      setPreferredWidth(current.preferredWidth);
    else rememberMonitorWidth(current.width);
    drag.current = null;
  }

  function resizeWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
        next = width + 16;
        break;
      case "ArrowRight":
        next = width - 16;
        break;
      case "Home":
        next = minMonitorWidth;
        break;
      case "End":
        next = bounds.max;
        break;
      default:
        return;
    }
    event.preventDefault();
    next = clamp(next, minMonitorWidth, bounds.max);
    if (next === width) return;
    setPreferredWidth(next);
    rememberMonitorWidth(next);
  }

  return (
    <aside
      ref={props.registerRail}
      id="monitor-rail"
      className="monitor-stack"
      aria-label="工位面板"
      data-collapsed={!open}
      style={{ "--monitor-width": `${width}px` } as CSSProperties}
    >
      <div
        className="monitor-resize"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="调整监控面板宽度"
        aria-controls="monitor-card"
        aria-valuemin={minMonitorWidth}
        aria-valuemax={bounds.max}
        aria-valuenow={width}
        aria-valuetext={`${width} 像素`}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onLostPointerCapture={endDrag}
        onKeyDown={resizeWithKeyboard}
      />
      <MonitorCard props={props} />
    </aside>
  );
}

export function Monitor(props: Props) {
  const { panelOpen, setPanelOpen } = props;
  const [jobPending, setJobPending] = useState(false);
  const [jobError, setJobError] = useState("");
  const jobRequest = useRef(false);
  const job = props.workcell?.monitorJob;
  const recording = job?.running === true;
  useEffect(() => {
    setPanelOpen(true);
  }, [props.tab, setPanelOpen]);
  const panelLabel = panelOpen ? "收起面板" : "展开面板";

  async function toggleJob() {
    if (jobRequest.current || !props.workcell) return;
    jobRequest.current = true;
    setJobPending(true);
    setJobError("");
    try {
      const response = await fetch(LINE_API + "/monitor-job", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(recording ? { action: "stop", cycleId: job.cycleId } : { action: "start" }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(typeof error?.detail === "string" ? error.detail : "作业指令未完成，请重试。");
      }
      if (!recording && props.mode !== "following") props.onResume();
    } catch (error) {
      setJobError(error instanceof Error ? error.message : "作业指令未完成，请重试。");
    } finally {
      jobRequest.current = false;
      setJobPending(false);
    }
  }

  return (
    <div className="monitor-controls" inert={waitingForEntry(props.entry)}>
      <h1 className="sr-only">全景监控</h1>
      <Button
        tone="plain"
        className="monitor-mobile-toggle"
        onClick={() => setPanelOpen(!panelOpen)}
        aria-expanded={panelOpen}
        aria-controls="monitor-rail"
        aria-label={panelLabel}
        icon={<PanelRight size={16} />}
      />
      <ViewportTools
        trace={props.trace}
        onTrace={props.onTrace}
        onReset={props.onReset}
      >
        <Button tone="plain" aria-label={recording ? "停止作业" : "开始作业"} aria-pressed={recording}
          title={props.workcell?.ioDebugEnabled ? "退出仿真 I/O 调试后可记录实机轨迹" : undefined}
          disabled={jobPending || !props.workcell || props.workcell.ioDebugEnabled}
          onClick={() => void toggleJob()}>
          <span className="viewport-tool-icon" aria-hidden="true">{recording ? <Square /> : <Play />}</span>
          <span>{recording ? "停止" : "开始"}</span>
        </Button>
        {jobError && <p className="viewport-tool-error" role="alert">{jobError}</p>}
      </ViewportTools>
      <MonitorRail props={props} open={panelOpen} />
    </div>
  );
}

type VoiceProps = Pick<Props, "frame" | "showCapture"> & {
  animate: boolean;
  onCommand: SpeechCommandHandler;
};

export function MonitorVoice({
  visible,
  frame,
  showCapture,
  onCommand,
}: VoiceProps & { visible: boolean }) {
  if (!visible) return null;
  return (
    <MonitorAssistant
      active
      frame={frame}
      onEvidence={showCapture}
      onCommand={onCommand}
    />
  );
}
