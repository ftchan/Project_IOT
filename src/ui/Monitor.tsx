import { Check, PanelRight, Pause, Play, Repeat, Square, Workflow } from "lucide-react";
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
import { createDefaultWorkspaceState, defaultBlueprintProgram } from "../blueprint/compiler";
import { PLC_MEMORY_MAP, REAL_WORK_PLAN, type PlcMemoryEntry } from "../blueprint/plcMemoryMap";
import type { BlueprintLiveTelemetry } from "../blueprint/types";
import { formatPlcNumber, GANTRY_PLC, gantryAxes, gantryReading } from "../sim/gantryFeedback";
import { controlBlueprintRun, saveRemoteBlueprint } from "../sim/ioDebug";
import {
  clamp,
  DURATION,
  LINE_API,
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
import {
  abbCtrlStateInfo,
  abbOpModeInfo,
  Button,
  Panel,
  ViewportTools,
  liveOperationLabel,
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

function JointReading({ index, angle }: { index: number; angle?: number }) {
  const width = clamp(Math.abs(angle ?? 0) / 180) * 50;
  return (
    <div className="joint-cell">
      <div className="joint-head">
        <dt>J{index + 1}</dt>
        <dd className="joint-angle">
          {angle === undefined
            ? "—"
            : (angle > 0 ? "+" : "") + angle.toFixed(1) + "°"}
        </dd>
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

function BlueprintBar({
  workcell,
  telemetry,
  onOpenBlueprint,
}: Pick<Props, "workcell" | "onOpenBlueprint"> & { telemetry: BlueprintLiveTelemetry | null }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const run = workcell?.blueprintRun;
  const blueprint = workcell?.blueprint;
  const runState = telemetry?.state ?? run?.state ?? "idle";
  const isRunning = runState === "running";
  const isPaused = runState === "paused";
  const isCompleted = runState === "completed";
  const isActive = runState !== "idle";
  const loop = run?.loop ?? blueprint?.loop ?? false;
  const speed = run?.speed ?? 1;
  const hasSteps = Boolean(blueprint?.steps?.length);

  async function trigger(action: "start" | "pause" | "resume" | "stop" | "reset", options?: { loop?: boolean; speed?: number }) {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      if (action === "start" && !hasSteps) {
        const preset = defaultBlueprintProgram(createDefaultWorkspaceState());
        await saveRemoteBlueprint(preset, REAL_WORK_PLAN);
      }
      await controlBlueprintRun(action, options);
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "无法控制蓝图运行。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="monitor-blueprint-wrap">
      <div className="monitor-blueprint-bar" role="toolbar" aria-label="蓝图运行控制">
        <div className="monitor-blueprint-primary">
          {!isRunning ? (
            <button
              type="button"
              className="bp-bar-play"
              disabled={busy || !workcell}
              onClick={() => void trigger(isPaused ? "resume" : "start")}
            >
              <Play size={13} aria-hidden="true" />
              <span>{isPaused ? "继续" : isCompleted ? "重跑" : "运行"}</span>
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
        <div className="monitor-blueprint-utils">
          <button
            type="button"
            className="bp-bar-chip"
            disabled={busy || !workcell}
            aria-pressed={loop}
            title={loop ? "当前：循环运行（点击切为单次）" : "当前：单次运行（点击切为循环）"}
            onClick={() => void trigger(isRunning ? "resume" : isPaused ? "pause" : "reset", { loop: !loop })}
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
              void trigger(isRunning ? "resume" : isPaused ? "pause" : "reset", { speed: nextSpeed });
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
      {problem && <p className="monitor-panel-caption text-review">{problem}</p>}
    </div>
  );
}

function AbbControllerSection({ abbLive, workcell }: { abbLive: AbbLiveData | null; workcell: WorkcellStatus | null }) {
  const online = Boolean(abbLive) && workcell?.abb === "online";
  const opMode = online ? abbOpModeInfo(abbLive?.opMode) : { label: "未连接", code: "OFFLINE", tone: "standby" as const };
  const ctrl = online ? abbCtrlStateInfo(abbLive?.ctrlState) : { label: "未读取", code: "—", tone: "standby" as const };
  const execTone = !online ? "standby" : abbLive?.running ? "active" : "standby";
  const execLabel = !online ? "待机" : abbLive?.running ? "运行中" : "已停止";
  const execCode = !online ? "IDLE" : abbLive?.running ? "RUNNING" : "STOPPED";
  const speedText = online && abbLive?.speedRatio !== undefined ? `${abbLive.speedRatio}%` : "—";
  const syncTone = online ? "active" : "standby";
  const tcpText = online && abbLive?.tcpM
    ? abbLive.tcpM.map(v => (v * 1000).toFixed(0)).join(" / ") + " mm"
    : null;

  return (
    <section className="abb-controller-block" aria-labelledby="abb-controller-heading">
      <div className="abb-block-head">
        <div>
          <span className="ef-eyebrow slash" lang="en">ABB CONTROLLER</span>
          <h3 id="abb-controller-heading">机器人运行状态</h3>
        </div>
        <span className="ef-field abb-controller-meta">
          {online ? `${abbLive?.mechUnit || "ROB_1"} │ ${speedText}` : "等待接入"}
        </span>
      </div>
      <dl className="abb-state-grid">
        <div className="abb-state-cell" data-tone={opMode.tone}>
          <dt>运行模式</dt>
          <dd>
            <strong>{opMode.label}</strong>
            <span className="ef-field" lang="en">{opMode.code}</span>
          </dd>
        </div>
        <div className="abb-state-cell" data-tone={ctrl.tone}>
          <dt>控制柜状态</dt>
          <dd>
            <strong>{ctrl.label}</strong>
            <span className="ef-field" lang="en">{ctrl.code}</span>
          </dd>
        </div>
        <div className="abb-state-cell" data-tone={execTone}>
          <dt>程序执行</dt>
          <dd>
            <strong>{execLabel}</strong>
            <span className="ef-field" lang="en">{execCode} │ {speedText}</span>
          </dd>
        </div>
        <div className="abb-state-cell" data-tone={syncTone}>
          <dt>三维孪生同步</dt>
          <dd>
            <strong>{online ? "六轴实时同步" : "等待同步"}</strong>
            <span className="ef-field" lang="en">{online ? "3D SYNC" : "STANDBY"}</span>
          </dd>
        </div>
      </dl>
      {online && (
        <div className="abb-live-meta ef-field">
          <span>程序 {abbLive?.program || "未加载"}</span>
          {abbLive?.line !== undefined && <span>LN {abbLive.line}</span>}
          {tcpText && <span>TCP {tcpText}</span>}
        </div>
      )}
    </section>
  );
}

type SignalFilter = "all" | "DI" | "DO" | "high";

function AbbSignalsSection({ abbLive }: { abbLive: AbbLiveData | null }) {
  const [filter, setFilter] = useState<SignalFilter>("all");
  const [query, setQuery] = useState("");
  const rawSignals: AbbSignal[] = abbLive?.signals?.length
    ? abbLive.signals
    : abbLive?.io
      ? Object.entries(abbLive.io).map(([name, val]) => ({
          name,
          type: name.toUpperCase().startsWith("DO") ? "DO" : "DI",
          value: val ? 1 : 0,
        }))
      : [];

  const diList = rawSignals.filter(s => s.type === "DI");
  const doList = rawSignals.filter(s => s.type === "DO");
  const diHigh = diList.filter(s => Boolean(s.value)).length;
  const doHigh = doList.filter(s => Boolean(s.value)).length;
  const highCount = diHigh + doHigh;
  const needle = query.trim().toLowerCase();
  const visibleSignals = rawSignals.filter(sig => {
    if (filter === "DI" && sig.type !== "DI") return false;
    if (filter === "DO" && sig.type !== "DO") return false;
    if (filter === "high" && !sig.value) return false;
    if (needle && !sig.name.toLowerCase().includes(needle)) return false;
    return true;
  });

  const filters: readonly { id: SignalFilter; label: string; count: number }[] = [
    { id: "all", label: "全部", count: rawSignals.length },
    { id: "DI", label: "DI 输入", count: diList.length },
    { id: "DO", label: "DO 输出", count: doList.length },
    { id: "high", label: "高电平", count: highCount },
  ];

  return (
    <section className="abb-io-section" aria-labelledby="abb-io-heading">
      <div className="abb-block-head">
        <div>
          <span className="ef-eyebrow slash" lang="en">ROBOT I/O</span>
          <h3 id="abb-io-heading">DI / DO 变量</h3>
        </div>
        <span className="ef-field abb-controller-meta">
          {rawSignals.length > 0
            ? `DI ${diHigh}/${diList.length} │ DO ${doHigh}/${doList.length}`
            : "0 路信号"}
        </span>
      </div>
      {rawSignals.length === 0 ? (
        <p className="abb-empty-state ef-hatch-fill">
          连接 ABB 控制器后，将在此实时显示全部 DI / DO 数字量变量与电平状态。
        </p>
      ) : (
        <>
          <div className="abb-io-toolbar">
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
            <input
              type="search"
              className="abb-io-search"
              placeholder="筛选变量名…"
              aria-label="筛选 DI / DO 变量名"
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
          </div>
          {visibleSignals.length === 0 ? (
            <p className="abb-empty-state ef-hatch-fill">
              当前筛选条件下没有匹配的 DI / DO 变量。
            </p>
          ) : (
            <ul className="abb-io-grid" aria-label="机器人 DI 与 DO 实时信号">
              {visibleSignals.map(sig => {
                const high = Boolean(sig.value);
                return (
                  <li key={sig.name} className="abb-io-cell" data-high={high || undefined}>
                    <span className="abb-io-kind ef-field" lang="en">{sig.type}</span>
                    <code className="abb-io-name" title={sig.category ? `${sig.name} (${sig.category})` : sig.name}>
                      {sig.name}
                    </code>
                    <span className="abb-io-bit ef-field" aria-label={high ? "高电平 1" : "低电平 0"}>
                      {high ? "1" : "0"}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

type PlcFilter = "all" | "I" | "Q" | "M" | "V" | "high";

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

function PlcLiveSection({ plcIO, plcRegisters, workcell }: {
  plcIO: PlcBits | null;
  plcRegisters: PlcRegisters | null;
  workcell: WorkcellStatus | null;
}) {
  const [filter, setFilter] = useState<PlcFilter>("all");
  const [query, setQuery] = useState("");
  const online = Boolean(plcIO) && workcell?.plc === "online";

  const allPoints = online && plcIO
    ? [
        ...Object.entries(plcIO).map(([address, value]) => ({ address, value: Number(value), bit: true })),
        ...Object.entries(plcRegisters ?? {}).flatMap(([address, value]) =>
          value === undefined ? [] : [{ address, value, bit: false }]),
      ].map(point => {
          const { address } = point;
          const entry = plcEntryByAddress.get(address);
          const area = address[0] as "I" | "Q" | "M" | "V";
          return {
            ...point,
            area,
            name: entry?.name ?? `${area} 区位`,
            group: entry?.group ?? "",
            named: Boolean(entry),
            high: point.bit && point.value === 1,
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
        })
    : [];

  const iHigh = allPoints.filter(p => p.area === "I" && p.high).length;
  const qHigh = allPoints.filter(p => p.area === "Q" && p.high).length;
  const mHigh = allPoints.filter(p => p.area === "M" && p.high).length;
  const vHigh = allPoints.filter(p => p.area === "V" && p.high).length;
  const totalHigh = iHigh + qHigh + mHigh + vHigh;

  const isAuto = Boolean(plcIO?.["M0.1"]);
  const isManual = Boolean(plcIO?.["M0.0"]);
  const isRunning = Boolean(plcIO?.["M0.2"]);
  const yHomed = Boolean(plcIO?.["V710.1"]);
  const zHomed = Boolean(plcIO?.["V810.1"]);

  const needle = query.trim().toLowerCase();
  const visiblePoints = allPoints.filter(point => {
    if (filter === "high") {
      if (!point.high) return false;
    } else if (filter !== "all") {
      if (point.area !== filter) return false;
      if (!needle && !point.named && !point.high) return false;
    } else if (!needle && !point.named && !point.high) {
      return false;
    }
    if (needle) {
      return (
        point.address.toLowerCase().includes(needle) ||
        point.name.toLowerCase().includes(needle) ||
        point.group.toLowerCase().includes(needle)
      );
    }
    return true;
  });

  const filters: readonly { id: PlcFilter; label: string; count: number }[] = [
    { id: "all", label: "核心点位", count: allPoints.filter(p => p.named || p.high).length },
    { id: "high", label: "高电平", count: totalHigh },
    { id: "I", label: "I 输入", count: iHigh },
    { id: "Q", label: "Q 输出", count: qHigh },
    { id: "M", label: "M 标志", count: mHigh },
    { id: "V", label: "V 轴控", count: vHigh },
  ];

  return (
    <section className="abb-io-section" aria-labelledby="plc-live-heading">
      <div className="abb-block-head">
        <div>
          <span className="ef-eyebrow slash" lang="en">SIEMENS S7-200 SMART</span>
          <h3 id="plc-live-heading">PLC 实时数据</h3>
        </div>
        <span className="ef-field abb-controller-meta">
          {online ? `I ${iHigh} │ Q ${qHigh} │ M ${mHigh} │ V ${vHigh}` : "等待接入"}
        </span>
      </div>
      {!online ? (
        <p className="abb-empty-state ef-hatch-fill">
          连接 Siemens S7-200 SMART PLC 后，将在此实时显示运行模式与 I / Q / M / V 点位状态。
        </p>
      ) : (
        <>
          <dl className="abb-state-grid">
            <div className="abb-state-cell" data-tone={isAuto ? "active" : isManual ? "warn" : "standby"}>
              <dt>PLC 模式</dt>
              <dd>
                <strong>{isAuto ? "自动模式" : isManual ? "手动模式" : "未知模式"}</strong>
                <span className="ef-field" lang="en">{isAuto ? "AUTO" : isManual ? "MANUAL" : "IDLE"}</span>
              </dd>
            </div>
            <div className="abb-state-cell" data-tone={isRunning ? "active" : "standby"}>
              <dt>设备运行</dt>
              <dd>
                <strong>{isRunning ? "运行中" : "已停止"}</strong>
                <span className="ef-field" lang="en">{isRunning ? "M0.2=1" : "M0.3=1"}</span>
              </dd>
            </div>
            <div className="abb-state-cell" data-tone={plcIO?.["I0.0"] ? "active" : "warn"}>
              <dt>急停回路</dt>
              <dd>
                <strong>{plcIO?.["I0.0"] ? "闭合" : "断开"}</strong>
                <span className="ef-field" lang="en">I0.0={plcIO?.["I0.0"] ? 1 : 0}</span>
              </dd>
            </div>
            <div className="abb-state-cell" data-tone={yHomed && zHomed ? "active" : "standby"}>
              <dt>龙门 Y / Z 轴</dt>
              <dd>
                <strong>{yHomed && zHomed ? "双轴已回零" : yHomed || zHomed ? "单轴回零" : "待回零"}</strong>
                <span className="ef-field" lang="en">Y{yHomed ? 1 : 0} │ Z{zHomed ? 1 : 0}</span>
              </dd>
            </div>
            {gantryAxes.map(axis => {
              const { positionMm, speedMmS } = gantryReading(axis, plcRegisters);
              return (
                <div key={axis} className="abb-state-cell">
                  <dt>龙门架 {axis.toUpperCase()} 轴位置与速度</dt>
                  <dd>
                    <strong>{positionMm === undefined ? "—" : `${formatPlcNumber.format(positionMm)} mm`}</strong>
                    <span className="ef-field">{speedMmS === undefined ? "—" : `${formatPlcNumber.format(speedMmS)} mm/s`}</span>
                  </dd>
                </div>
              );
            })}
          </dl>
          <div className="abb-io-toolbar">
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
            <input
              type="search"
              className="abb-io-search"
              placeholder="筛选地址或名称（如 VD702、夹爪、传送带）…"
              aria-label="筛选 PLC 点位"
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
          </div>
          {visiblePoints.length === 0 ? (
            <p className="abb-empty-state ef-hatch-fill">
              当前筛选条件下没有匹配的 PLC 点位。
            </p>
          ) : (
            <ul className="plc-io-list" aria-label="Siemens PLC 实时点位">
              {visiblePoints.map(point => {
                return (
                  <li key={point.address} className="plc-io-cell" data-high={point.high || undefined}>
                    <code className="plc-io-addr ef-field">{point.address}</code>
                    <span className="plc-io-label" title={point.group ? `${point.name}（${point.group}）` : point.name}>
                      {point.name}
                    </span>
                    {point.bit
                      ? <span className="abb-io-bit ef-field" aria-label={point.high ? "高电平 1" : "低电平 0"}>{point.value}</span>
                      : <span className="plc-io-register ef-field">{plcRegisterText(point.address, point.value)}</span>}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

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
  const debugActive = Boolean(workcell?.ioDebugEnabled);
  const plcDrivenBlueprint = !debugActive && blueprintTelemetry?.mode === "plc";
  const activeBlueprint = debugActive
    ? (blueprintTelemetry?.mode === "debug" ? blueprintTelemetry : null)
    : (plcDrivenBlueprint ? blueprintTelemetry : null);
  const activeStageIndex = frame ? frame.stageIndex : activeBlueprint ? activeBlueprint.stageIndex : -1;
  const elapsedDisplay = frame ? frame.elapsed : activeBlueprint ? activeBlueprint.elapsed : null;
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

  return (
    <>
      <div className="production-summary" data-progress={activeBlueprint ? "true" : undefined}>
        <div className="production-summary-main">
          <span>当前工序</span>
          <h2>
            {frame
              ? (STEPS[frame.stageIndex]?.label ?? frame.stage)
              : activeBlueprint
                ? (STEPS[activeBlueprint.stageIndex]?.label ?? activeBlueprint.stepLabel)
                : abbLive
                  ? (abbLive.running ? "ABB 实机运行" : "ABB 实机待机")
                  : "等待数据"}
          </h2>
          <p className="production-summary-sub" role="status">{statusSubtitle}</p>
        </div>
        <div className="production-summary-time">
          <span>作业累计时长</span>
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
        {activeBlueprint && (
          <div className="production-summary-progress" aria-hidden="true">
            <span style={{ width: `${blueprintProgress.toFixed(1)}%` }} />
          </div>
        )}
      </div>
      <AbbControllerSection abbLive={abbLive} workcell={workcell} />
      {debugActive && (
        <BlueprintBar
          workcell={workcell}
          telemetry={activeBlueprint}
          onOpenBlueprint={onOpenBlueprint}
        />
      )}
      <section className="production-axes" aria-labelledby="abb-axes-heading">
        <div className="abb-block-head">
          <div>
            <span className="ef-eyebrow slash" lang="en">ABB AXES</span>
            <h3 id="abb-axes-heading">ABB 六轴</h3>
          </div>
          <small className="ef-field">{abbLive?.mechUnit || "IRB 120"} │ °</small>
        </div>
        <dl className="joint-readings">
          {Array.from({ length: 6 }, (_, index) => (
            <JointReading key={index} index={index} angle={jointAngles?.[index]} />
          ))}
        </dl>
      </section>
      <AbbSignalsSection abbLive={abbLive} />
      <PlcLiveSection plcIO={plcIO} plcRegisters={plcRegisters} workcell={workcell} />
      <table className="production-stages">
        <thead>
          <tr>
            <th scope="col">工序</th>
            <th scope="col">作业时长</th>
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
                      ? undefined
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
                    {complete ? (
                      <Check size={14} aria-hidden="true" />
                    ) : (
                      <i aria-hidden="true" />
                    )}
                    {step.label}
                  </button>
                </th>
                <td>
                  {frame?.source === "simulation" && (current || complete)
                    ? seconds(elapsed)
                    : !frame && activeBlueprint && current
                      ? "执行中"
                      : !frame && activeBlueprint && complete
                        ? "完成"
                        : "—"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {mode === "paused" && (
        <Button onClick={onResume} icon={<Play size={15} />}>
          返回当前作业
        </Button>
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
        : "等待 ABB 控制器程序数据";

  return (
    <section className="rapid-program-panel" aria-labelledby="rapid-program-heading">
      <div className="abb-block-head">
        <div>
          <span className="ef-eyebrow slash" lang="en">RAPID PROGRAM</span>
          <h3 id="rapid-program-heading">运行程序</h3>
        </div>
        {line !== undefined && (
          <span className="ef-tag is-current ef-field">LN {line}</span>
        )}
      </div>
      <div className="rapid-meta-bar">
        <div className="rapid-meta-main ef-field">{programTitle}</div>
        <div className="rapid-meta-tags">
          {abbLive && (
            <>
              <span className="rapid-pill" data-tone={opMode.tone}>{opMode.label}</span>
              <span className="rapid-pill" data-tone={ctrl.tone}>{ctrl.label}</span>
              <span className="rapid-pill" data-tone={abbLive.running ? "active" : "standby"}>
                {abbLive.running ? "运行中" : "已停止"}
                {abbLive.speedRatio !== undefined ? ` │ ${abbLive.speedRatio}%` : ""}
              </span>
            </>
          )}
          {!simulated && source && source.lines.length > 0 && (
            <>
              <span className="rapid-pill ef-field">{source.lines.length} 行</span>
              <button
                type="button"
                className="abb-ef-chip"
                data-active={followLine || undefined}
                aria-pressed={followLine}
                onClick={() => setFollowLine(v => !v)}
              >
                <span>跟随当前行</span>
              </button>
            </>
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
        <ol className="program-lines program-lines-live" aria-label="ABB RAPID 实时程序">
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
        <p className="abb-empty-state ef-hatch-fill">
          连接 ABB 控制器后，将在此载入当前运行的 RAPID 模块源码并实时高亮当前执行行。
        </p>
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
      <div className="production-section-heading">
        <h3 id="statistics-heading">生产统计</h3>
      </div>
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
            className="monitor-tabs studio-segments"
            data-io-debug={debugEnabled}
            aria-label="监控面板"
            style={
              {
                "--segments": tabs.length,
                "--active-segment": tabs.findIndex(
                  (tab) => tab.id === activeTab,
                ),
              } as CSSProperties
            }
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
  useEffect(() => {
    setPanelOpen(true);
  }, [props.tab, setPanelOpen]);
  const panelLabel = panelOpen ? "收起面板" : "展开面板";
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
      />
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
