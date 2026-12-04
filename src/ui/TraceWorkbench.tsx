import { Pause, Play, SkipForward, Trash2 } from "lucide-react";
import { useId, useState } from "react";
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
import { axisLoads, rapidPosition } from "../sim/rapid";
import {
  fmtTime,
  STEPS,
  type Cycle,
  type CycleSummary,
  type Frame,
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

function StageTimings({ cycle }: { cycle: Cycle }) {
  return <section><h4>PLC 工序事件计时</h4>{cycle.stageTimings?.length ? <ul>
    {cycle.stageTimings.map(item => <li key={item.stage + item.visit}>
      {STEPS.find(step => step.id === item.stage)?.label ?? item.stage} · 第 {item.visit} 次 ·
      {item.source === "io" && " I/O 识别 · "}
      起 {item.startElapsed ?? "—"} s / 止 {item.endElapsed ?? "—"} s ·
      {item.startElapsed !== null && item.endElapsed !== null ? " 耗时 " + Number((item.endElapsed - item.startElapsed).toFixed(3)) + " s" : " 起止事件未齐"}
    </li>)}
  </ul> : <p>暂无 PLC 工序起止事件</p>}</section>;
}

interface Props {
  registerRail(node: HTMLElement | null): void;
  frame: Frame | null;
  stage: number;
  samples: readonly Frame[];
  archivedPoints: number;
  reviewing: boolean;
  following: boolean;
  recordId: string | null;
  historyResult: "loading" | "ready" | "error";
  cycles: CycleSummary[];
  cycle?: Cycle;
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

function AxesPanel({ frame }: { frame: Frame | null }) {
  const loads = frame ? axisLoads(frame) : undefined;
  const peakLoad = loads?.length ? Math.max(...loads) : undefined;
  const program = frame ? rapidPosition(frame) : undefined;
  return (
    <section className="trace-axes">
      <div className="trace-card-heading">
        <h2>当前命令</h2>
      </div>
      {program?.statement && (
        <code className="trace-program">{program.statement}</code>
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
  cycle,
  elapsed,
  playing,
  loading,
  speed,
  onToggle,
  onStep,
  onSpeed,
  onSeek,
  onEvidence,
  onRecord,
}: Props) {
  const [record, setRecord] = useState<VisionRecordSelection | null>(null);
  if (!cycle) return null;
  return (
    <div className="trace-playback" role="region" aria-label="场景回放时间轴">
      <div className="trace-transport">
        <strong>场景回放</strong>
        <Button
          disabled={loading}
          aria-label={playing ? "暂停" : "播放"}
          title={playing ? "暂停" : "播放"}
          icon={playing ? <Pause size={15} /> : <Play size={15} />}
          onClick={onToggle}
        />
        <Button
          disabled={loading}
          aria-label="单步"
          title="单步"
          icon={<SkipForward size={15} />}
          onClick={onStep}
        />
        <Select
          disabled={loading}
          value={String(speed)}
          onValueChange={(value) => onSpeed(Number(value))}
        >
          <SelectTrigger size="sm" aria-label="播放倍速"><SelectValue /></SelectTrigger>
          <SelectContent>
            {[0.5, 1, 2].map((rate) => (
              <SelectItem key={rate} value={String(rate)}>{rate}×</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <time>
          {fmtTime(elapsed)} / {fmtTime(cycle.duration)}
        </time>
      </div>
      <Slider
        className="replay-slider"
        aria-label="回放进度"
        min={0}
        max={Math.max(cycle.duration, 0.1)}
        step={0.1}
        value={[elapsed]}
        disabled={loading || cycle.duration === 0}
        onValueChange={([value]) => onSeek(value)}
      />
      <RoutingEvidence cycle={cycle} />
      <Button tone="plain" disabled={loading} onClick={() => onRecord(cycle.cycleId)}>刷新工件记录</Button>
      <details className="trace-evidence">
        <summary>工件证据与关键事件</summary>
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
    </div>
  );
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
  } = props;
  const recordListId = useId();
  const stageSelectId = useId();
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const optionIds = cycles.map((record) => record.cycleId);
  if (recordId && !optionIds.includes(recordId)) optionIds.unshift(recordId);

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
    <div className="trace-workbench">
      <h1 className="sr-only">轨迹点云</h1>
      <ViewportTools
        trace={trace}
        onTrace={props.onTrace}
        onReset={props.onReset}
        traceLabel="TCP 点云"
      />
      <aside
        ref={registerRail}
        className="trace-rail"
        aria-label="轨迹点云工作台"
      >
        <section className="trace-controls">
          <div className="trace-field">
            <h2 id={recordListId} className="trace-field-label">数据列表</h2>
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
            {reviewing && cycle && cycles.some(record => record.cycleId === cycle.cycleId) && (
              <Button tone="plain" disabled={loading || deleting} icon={<Trash2 size={14} aria-hidden="true" />}
                onClick={() => { setDeleteError(""); setPendingDelete(cycle.cycleId); }}>
                删除作业
              </Button>
            )}
          </div>
          {historyResult === "error" && (
            <div className="trace-history-message">
              <span>无法读取历史列表</span>
              <Button onClick={props.onRetry}>重试</Button>
            </div>
          )}
          <div className="trace-field">
            <h2 id={stageSelectId} className="trace-field-label">流程选择</h2>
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
                    !cycle?.events.some(event => event.type === "stage" && event.stage === step.id) &&
                    !cycle?.frames.some(sample => sample.stage === step.id)}>
                    {step.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <p className="trace-history-message">
            {props.archivedPoints ? `已载入 ${props.archivedPoints} 个归档轨迹点` :
              samples.length ? `当前 ${samples.length} 个遥测样本` : "当前工序暂无轨迹点"}
          </p>
          {reviewing && cycle?.end && <p className="trace-history-message">
            {workpieceEndLabel(cycle.end)} │ {fmtTime(cycle.end.elapsed)}
          </p>}
          {!reviewing && !following && (
            <Button
              className="trace-follow"
              tone="plain"
              onClick={props.onFollow}
            >
              跟随当前工序
            </Button>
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
          {reviewing && <PlaybackControls {...props} />}
        </section>
        <AxesPanel frame={frame} />
        <TraceDiagnosisSummary frame={frame} />
      </aside>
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
    </div>
  );
}
