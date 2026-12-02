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
import { REAL_WORK_PLAN } from "../blueprint/plcMemoryMap";
import type { BlueprintLiveTelemetry } from "../blueprint/types";
import { controlBlueprintRun, saveRemoteBlueprint } from "../sim/ioDebug";
import {
  clamp,
  DURATION,
  STEPS,
  type Cycle,
  type Frame,
  type Statistics,
  type WorkcellStatus,
} from "../sim/types";
import { rapidPosition, RAPID_FIRST_LINE, RAPID_PREVIEW } from "../sim/rapid";
import { Button, Panel, ViewportTools, liveOperationLabel, type Mode } from "./common";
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

function ProductPanel({
  frame,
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
  const jointAngles = frame?.abb.joints ?? activeBlueprint?.joints;
  const blueprintProgress = activeBlueprint && activeBlueprint.totalDuration > 0
    ? clamp(activeBlueprint.elapsed / activeBlueprint.totalDuration) * 100
    : 0;
  const statusSubtitle = activeBlueprint
    ? activeBlueprint.mode === "plc" && activeBlueprint.waitingFor
      ? `${activeBlueprint.stepIndex + 1}/${activeBlueprint.stepCount} · ${activeBlueprint.waitingFor}`
      : activeBlueprint.mode === "plc" && activeBlueprint.triggeredBy
        ? `${activeBlueprint.stepIndex + 1}/${activeBlueprint.stepCount} · ${activeBlueprint.stepLabel}（${activeBlueprint.triggeredBy}）`
        : `${activeBlueprint.stepIndex + 1}/${activeBlueprint.stepCount} · ${activeBlueprint.stepLabel}`
    : liveOperationLabel(workcell);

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
      {debugActive && (
        <BlueprintBar
          workcell={workcell}
          telemetry={activeBlueprint}
          onOpenBlueprint={onOpenBlueprint}
        />
      )}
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

      <section className="production-axes" aria-labelledby="abb-axes-heading">
        <div className="production-section-heading">
          <h3 id="abb-axes-heading">ABB 六轴</h3>
          <small>IRB 120 · °</small>
        </div>
        <dl className="joint-readings">
          {Array.from({ length: 6 }, (_, index) => (
            <JointReading key={index} index={index} angle={jointAngles?.[index]} />
          ))}
        </dl>
      </section>
      {mode === "paused" && (
        <Button onClick={onResume} icon={<Play size={15} />}>
          返回当前作业
        </Button>
      )}
    </>
  );
}

const rapidTokens =
  /\b(?:(?<instruction>PROC|ENDPROC|MoveJ|MoveL|WaitDI|SetDO|Reset)|(?:[vz]?\d+(?:\.\d+)?|fine))\b/gi;

function highlightRapid(line: string) {
  const content: ReactNode[] = [];
  let offset = 0;
  for (const match of line.matchAll(rapidTokens)) {
    const token = match[0];
    content.push(line.slice(offset, match.index));
    content.push(
      <span
        key={match.index}
        className={
          match.groups?.instruction ? "rapid-instruction" : "rapid-value"
        }
      >
        {token}
      </span>,
    );
    offset = match.index + token.length;
  }
  content.push(line.slice(offset));
  return content;
}

const highlightedRapidPreview = RAPID_PREVIEW.map(highlightRapid);

function ProgramPanel({ frame }: { frame: Frame | null }) {
  const simulated = frame?.source === "simulation";
  const position = frame ? rapidPosition(frame) : undefined;
  const line = position?.line;
  return (
    <>
      <p className="monitor-panel-caption">
        {simulated
          ? "T_ROB1 / MainModule · 程序示例"
          : line === undefined ? "等待 ABB 控制器程序行数据" : frame?.abb.program || "ABB RAPID"}
      </p>
      {simulated && (
        <ol className="program-lines" aria-label="RAPID 程序示例">
          {highlightedRapidPreview.map((code, index) => {
            const lineNumber = RAPID_FIRST_LINE + index;
            return (
              <li
                key={lineNumber}
                aria-current={lineNumber === line ? "true" : undefined}
              >
                <span>{lineNumber}</span>
                <code>{code}</code>
              </li>
            );
          })}
        </ol>
      )}
      {!simulated && line !== undefined && <ol className="program-lines" aria-label="RAPID 当前程序行">
        <li aria-current="true"><span>{line}</span><code>{position?.statement ? highlightRapid(position.statement) : "—"}</code></li>
      </ol>}
    </>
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
            <ProgramPanel frame={props.frame} />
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
