import { Copy, Pause, Play, SkipForward, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { axisLoads, rapidPosition } from "../sim/rapid";
import type { ReplayStage } from "../sim/replayStages";
import {
  fmtTime,
  formatDuration,
  STEPS,
  type Cycle,
  type CycleSummary,
  type Frame,
  type TracePoint,
} from "../sim/types";
import {
  Button,
  ResultBadge,
  ViewportTools,
  workpieceEndLabel,
} from "./common";
import { RoutingEvidence } from "./RoutingEvidence";
import { VisionRecordDialog } from "../vision/VisionRecordDialog";
import type { VisionRecordSelection } from "../vision/VisionResults";
import { TraceDiagnosisSummary } from "./TraceDiagnosis";
import { TracePointCloud } from "./TracePointCloud";
import { useRightRailWidth } from "./useRightRailWidth";

export type TraceTab = "scene" | "cloud";

const minTraceRailWidth = 340;
const maxTraceRailWidth = 680;

function traceRailBounds() {
  const viewportWidth = window.innerWidth;
  return {
    initial: Math.round(Math.max(350, Math.min(460, viewportWidth * 0.295))),
    max: Math.max(minTraceRailWidth, Math.min(maxTraceRailWidth, Math.floor(viewportWidth / 2))),
  };
}

function StageTimings({ cycle }: { cycle: Cycle }) {
  return <section><h4>PLC 工序事件计时</h4>{cycle.stageTimings?.length ? <ul>
    {cycle.stageTimings.map(item => <li key={item.stage + item.visit}>
      {STEPS.find(step => step.id === item.stage)?.label ?? item.stage} │ 第 {item.visit} 次 │
      {item.source === "io" && " I/O 识别 │ "}
      起 {formatDuration(item.startElapsed, 3)} / 止 {formatDuration(item.endElapsed, 3)} │
      {item.startElapsed !== null && item.endElapsed !== null
        ? " 耗时 " + formatDuration(item.endElapsed - item.startElapsed, 3)
        : " 起止事件未齐"}
    </li>)}
  </ul> : <p>暂无 PLC 工序起止事件</p>}</section>;
}

interface Props {
  registerRail(node: HTMLElement | null): void;
  frame: Frame | null;
  stage: number;
  samples: readonly Frame[];
  archivedPoints: number;
  tab: TraceTab;
  onTab(tab: TraceTab): void;
  traceId?: string;
  cloudPoints: readonly TracePoint[];
  cloudMessage: string;
  reviewing: boolean;
  following: boolean;
  recordId: string | null;
  historyResult: "loading" | "ready" | "error";
  cycles: CycleSummary[];
  cycle?: Cycle;
  replayStages: readonly ReplayStage[];
  currentReplayStage: number;
  elapsed: number;
  playing: boolean;
  loading: boolean;
  speed: number;
  trace: boolean;
  onRecord(id: string | null): void;
  onDeleteRecord(id: string): Promise<void>;
  onRetry(): void;
  onStage(index: number): void;
  onFollow(): void;
  onTrace(): void;
  onReset(): void;
  onToggle(): void;
  onStep(): void;
  onSpeed(speed: number): void;
  onSeek(at: number): void;
  onEvidence(seq: 1 | 2, id?: string): void;
}

function TraceSectionHeading({ id, label, title }: { id?: string; label: string; title: string }) {
  return <div className="trace-section-heading">
    <span className="ef-eyebrow slash" lang="en" aria-hidden="true">{label}</span>
    <h2 id={id}>{title}</h2>
  </div>;
}

function AxesPanel({ frame }: { frame: Frame | null }) {
  const loads = frame ? axisLoads(frame) : undefined;
  const peakLoad = loads?.length ? Math.max(...loads) : undefined;
  const program = frame ? rapidPosition(frame) : undefined;
  return (
    <section className="trace-axes">
      <TraceSectionHeading label="ROBOT AXES" title="机械臂轴状态" />
      {program?.statement && (
        <code className="trace-program" aria-label="当前命令">{program.statement}</code>
      )}
      <table className="trace-axis-table">
        <thead>
          <tr>
            <th scope="col">轴</th>
            <th scope="col">角度</th>
            <th scope="col">
              {frame?.source === "simulation" ? "负载（估算）" : "负载"}
            </th>
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: 6 }, (_, index) => {
            const angle = frame?.abb.joints[index];
            const load = loads?.[index];
            return (
              <tr key={index}>
                <th scope="row">J{index + 1}</th>
                <td>
                  {angle === undefined
                    ? "—"
                    : (angle > 0 ? "+" : "") + angle.toFixed(1) + "°"}
                </td>
                <td
                  className={
                    load !== undefined && load === peakLoad
                      ? "trace-peak-load"
                      : undefined
                  }
                >
                  {load === undefined ? "—" : load + "%"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function PlaybackControls({
  duration,
  replayStages: stages,
  currentReplayStage: activeStage,
  elapsed,
  playing,
  loading,
  speed,
  onToggle,
  onStep,
  onSpeed,
  onSeek,
}: Pick<Props, "replayStages" | "currentReplayStage" | "elapsed" | "playing" | "loading" | "speed" |
  "onToggle" | "onStep" | "onSpeed" | "onSeek"> & {
  duration: number;
}) {
  const sliderEnd = Math.max(0.1, Math.ceil(duration * 10) / 10);
  const stageList = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const list = stageList.current;
    const active = list?.querySelector('[aria-current="step"]');
    if (!list || !active) return;
    const row = list.getBoundingClientRect();
    const item = active.getBoundingClientRect();
    if (item.left < row.left) list.scrollLeft -= row.left - item.left;
    else if (item.right > row.right) list.scrollLeft += item.right - row.right;
  }, [activeStage, stages]);

  return (
    <section className="trace-playback-bar" aria-label="场景回放时间轴">
      {stages.length > 0 && <div className="trace-playback-stages" ref={stageList} role="group" aria-label="按工序跳转">
        {stages.map((stage, index) => <button key={`${stage.stage}/${stage.start}`} type="button"
          aria-current={index === activeStage ? "step" : undefined}
          disabled={loading} onClick={() => onSeek(stage.start)}>
          <span>{stage.label}</span><span className="trace-stage-time">{fmtTime(stage.start)}</span>
        </button>)}
      </div>}
      <div className="trace-playback-timeline">
        <div className="trace-playback-bands" aria-hidden="true">
          {stages.map((stage, index) => <span key={`${stage.stage}/${stage.start}`}
            data-current={index === activeStage}
            style={{ left: `${100 * stage.start / sliderEnd}%`, width: `${100 * (stage.end - stage.start) / sliderEnd}%` }} />)}
        </div>
        <Slider
          className="trace-playback-progress"
          aria-label="回放进度"
          min={0}
          max={sliderEnd}
          step={0.1}
          value={[duration > 0 && elapsed >= duration ? sliderEnd : elapsed]}
          disabled={loading || duration === 0}
          onValueChange={([value]) => onSeek(Math.min(value, duration))}
        />
      </div>
      <div className="trace-playback-controls">
        <div className="trace-playback-actions">
          <Button
            tone="accent"
            disabled={loading}
            aria-label={playing ? "暂停" : "播放"}
            title={playing ? "暂停" : "播放"}
            icon={playing ? <Pause size={18} /> : <Play size={18} />}
            onClick={onToggle}
          />
          <Button
            disabled={loading}
            aria-label="单步"
            title="单步"
            icon={<SkipForward size={15} />}
            onClick={onStep}
          />
        </div>
        <time>{fmtTime(elapsed)} / {fmtTime(duration)}</time>
        <Select disabled={loading} value={String(speed)} onValueChange={(value) => onSpeed(Number(value))}>
          <SelectTrigger size="sm" aria-label="播放倍速"><SelectValue /></SelectTrigger>
          <SelectContent>
            {[0.5, 1, 2].map((rate) => <SelectItem key={rate} value={String(rate)}>{rate}×</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
    </section>
  );
}

function WorkpieceEvidence({ cycle, loading, onEvidence, onRecord, onSeek }:
  Pick<Props, "loading" | "onEvidence" | "onRecord" | "onSeek"> & { cycle: Cycle }) {
  const [record, setRecord] = useState<VisionRecordSelection | null>(null);
  return (
    <section className="trace-evidence-section">
      <header className="trace-section-toolbar">
        <TraceSectionHeading label="WORKPIECE EVIDENCE" title="工件证据" />
        <Button tone="plain" disabled={loading} onClick={() => onRecord(cycle.cycleId)}>刷新工件记录</Button>
      </header>
      <RoutingEvidence cycle={cycle} />
      <details className="trace-evidence">
        <summary>质检照片与关键事件</summary>
        <StageTimings cycle={cycle} />
        <div className="trace-evidence-items">
          {cycle.captures.map((shot) => (
            <Button
              key={(shot.sessionId || shot.cycleId) + "/" + shot.captureSeq}
              onClick={() => shot.sessionId ? setRecord({ id: shot.sessionId, sequence: shot.captureSeq }) : onEvidence(shot.captureSeq, shot.cycleId)}
            >
              {shot.captureSeq === 1 ? "首次定位" : "红胶复检"}{" "}
              {shot.captureSeq === 2 && <ResultBadge result={shot.result} />}
            </Button>
          ))}
        </div>
        {cycle.events.length > 0 && (
          <ol className="trace-events">
            {cycle.events.map((event, index) => (
              <li key={index}>
                <Button tone="plain" onClick={() => onSeek(event.at)}>
                  <time>{fmtTime(event.at)}</time>
                  {event.label}
                </Button>
              </li>
            ))}
          </ol>
        )}
      </details>
      <VisionRecordDialog record={record} onOpenChange={open => { if (!open) setRecord(null); }} />
    </section>
  );
}

async function copyId(id: string) {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(id);
      return true;
    }
  } catch { /* Fall back to selection-based copy in restricted contexts. */ }
  const focused = document.activeElement;
  const input = document.createElement("textarea");
  input.className = "trace-copy-buffer";
  input.value = id;
  input.readOnly = true;
  document.body.append(input);
  input.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    input.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

export function TraceWorkbench(props: Props) {
  const {
    registerRail,
    stage,
    samples,
    cycle,
    frame,
    reviewing,
    following,
    recordId,
    cycles,
    historyResult,
    loading,
    trace,
    tab,
    traceId,
  } = props;
  const recordListId = useId();
  const stageSelectId = useId();
  const railBodyId = useId();
  const { width, handleProps } = useRightRailWidth({
    min: minTraceRailWidth, max: maxTraceRailWidth, storageKey: "iot.trace.panel-width", viewportBounds: traceRailBounds,
  });
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [copyFeedback, setCopyFeedback] = useState<{ id: string; copied: boolean } | null>(null);
  const optionIds = cycles.map((record) => record.cycleId);
  if (recordId && !optionIds.includes(recordId)) optionIds.unshift(recordId);
  const deletableRecordId = reviewing && cycle && cycles.some(record => record.cycleId === cycle.cycleId)
    ? cycle.cycleId : null;

  async function confirmDelete() {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      await props.onDeleteRecord(pendingDelete);
      setPendingDelete(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : "无法删除往期作业。");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Tabs className={tab === "cloud" ? "trace-workbench is-cloud" : "trace-workbench"}
      style={{ "--trace-rail-width": `${width}px` } as CSSProperties}
      value={tab} onValueChange={value => props.onTab(value === "cloud" ? "cloud" : "scene")}>
      <h1 className="sr-only">轨迹点云</h1>
      <div className="trace-rail-dock">
        <div {...handleProps} className="right-rail-resize trace-resize" aria-label="调整轨迹面板宽度"
          aria-controls={railBodyId} title="拖动调整面板宽度" />
        <aside
          ref={registerRail}
          className="trace-rail"
          aria-label="轨迹点云工作台"
        >
          <header className="panel-tab-header">
            <TabsList className="panel-tabs" aria-label="轨迹点云视图">
              <TabsTrigger value="scene">场景回放</TabsTrigger>
              <TabsTrigger value="cloud">点云可视化</TabsTrigger>
            </TabsList>
          </header>
          <div className="trace-rail-body" id={railBodyId}>
            <section className="trace-controls">
              <TraceSectionHeading id={recordListId} label="TRACE DATA" title="轨迹数据" />
              <div className="trace-field">
                <Select
                  value={recordId ? "cycle/" + recordId : "latest"}
                  onValueChange={(value) =>
                    props.onRecord(value === "latest" ? null : value.slice("cycle/".length))
                  }
                >
                  <SelectTrigger aria-labelledby={recordListId} className="trace-select-trigger">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent
                    position="popper"
                    align="start"
                    className="trace-select-options"
                  >
                    <SelectGroup>
                      <SelectLabel>选择数据</SelectLabel>
                      <SelectItem value="latest">最新数据</SelectItem>
                    </SelectGroup>
                    <SelectSeparator />
                    <SelectGroup>
                      <SelectLabel>往期作业</SelectLabel>
                      {optionIds.map((id) => (
                        <SelectItem key={id} value={"cycle/" + id}>
                          {id}
                        </SelectItem>
                      ))}
                      {!optionIds.length && (
                        <SelectItem value="empty" disabled>
                          {historyResult === "loading"
                            ? "正在读取作业…"
                            : historyResult === "error"
                              ? "历史列表暂不可用"
                              : "暂无往期作业"}
                        </SelectItem>
                      )}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              {(traceId || deletableRecordId) && <div className="trace-record">
                {traceId && <div className="trace-id"><span>作业 ID</span><span className="trace-record-id">{traceId}</span></div>}
                <div className="trace-record-actions">
                  {traceId && <Button tone="plain" icon={<Copy size={14} aria-hidden="true" />} onClick={async () => {
                    setCopyFeedback({ id: traceId, copied: await copyId(traceId) });
                  }}>复制 ID</Button>}
                  {deletableRecordId && <Button tone="plain" className="trace-delete" disabled={loading || deleting} icon={<Trash2 size={14} aria-hidden="true" />}
                    onClick={() => { setDeleteError(""); setPendingDelete(deletableRecordId); }}>删除作业</Button>}
                </div>
                <span className="trace-copy-status" role="status">
                  {copyFeedback && copyFeedback.id === traceId && (copyFeedback.copied ? "已复制" : "复制失败，可选中 ID 手动复制")}
                </span>
              </div>}
              {historyResult === "error" && (
                <div className="trace-history-message trace-status">
                  <span>无法读取历史列表</span>
                  <Button onClick={props.onRetry}>重试</Button>
                </div>
              )}
              {reviewing &&
                historyResult !== "error" &&
                (loading || historyResult === "loading") &&
                !cycle && (
                  <p className="trace-history-message" role="status">
                    正在读取历史作业…
                  </p>
                )}
              {reviewing &&
                historyResult === "ready" &&
                !cycles.length &&
                !cycle &&
                !loading && <p className="trace-history-message">暂无历史作业</p>}
            </section>
            {tab === "scene" && <>
              <section className="trace-process">
                <TraceSectionHeading label="PROCESS" title="工序与状态" />
                <div className="trace-field">
                  <span id={stageSelectId} className="trace-field-label">流程选择</span>
                  <Select
                    value={stage < 0 ? "" : String(stage)}
                    disabled={reviewing && (!cycle || loading)}
                    onValueChange={(value) => props.onStage(Number(value))}
                  >
                    <SelectTrigger
                      aria-labelledby={stageSelectId}
                      className="trace-select-trigger"
                    >
                      <SelectValue placeholder="暂无工序记录" />
                    </SelectTrigger>
                    <SelectContent
                      position="popper"
                      align="start"
                      className="trace-select-options"
                    >
                        {STEPS.map((step, index) => (
                          <SelectItem key={step.id} value={String(index)} disabled={reviewing &&
                            !props.replayStages.some(segment => segment.stage === step.id)}>
                          {step.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="trace-status trace-history-message">
                  <span>{props.archivedPoints ? `已载入 ${props.archivedPoints} 个归档轨迹点` :
                    samples.length ? `当前 ${samples.length} 个遥测样本` : "当前工序暂无轨迹点"}</span>
                  {reviewing && cycle?.end && <span>{workpieceEndLabel(cycle.end)} │ {fmtTime(cycle.end.elapsed)}</span>}
                  {!reviewing && !following && <Button className="trace-follow" tone="plain" onClick={props.onFollow}>
                    跟随当前工序
                  </Button>}
                </div>
              </section>
              {reviewing && cycle && <WorkpieceEvidence {...props} cycle={cycle} />}
              <AxesPanel frame={frame} />
              <TraceDiagnosisSummary frame={frame} />
            </>}
          </div>
        </aside>
      </div>
      <TabsContent value="scene">
        {tab === "scene" && reviewing && cycle && <PlaybackControls {...props} duration={cycle.duration} />}
        <ViewportTools trace={trace} onTrace={props.onTrace} onReset={props.onReset} traceLabel="TCP 点云" />
      </TabsContent>
      <TabsContent value="cloud" className="trace-cloud-viewport">
        <TracePointCloud key={traceId} points={props.cloudPoints} emptyMessage={props.cloudMessage} />
      </TabsContent>
      <Dialog open={pendingDelete !== null} onOpenChange={open => { if (!open && !deleting) setPendingDelete(null); }}>
        <DialogContent showCloseButton={!deleting}>
          <DialogHeader>
            <DialogTitle>删除往期作业</DialogTitle>
            <DialogDescription>删除「{pendingDelete}」的轨迹点云和回放记录。下次导出会把这条删除同步到 Git。</DialogDescription>
          </DialogHeader>
          {deleteError && <p role="alert">{deleteError}</p>}
          <DialogFooter>
            <Button onClick={() => setPendingDelete(null)} disabled={deleting}>取消</Button>
            <Button tone="accent" onClick={() => void confirmDelete()} disabled={deleting}>
              {deleting ? "正在删除…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Tabs>
  );
}
