import { useEffect, useId, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { getCycle } from "../sim/usePlayer";
import { fmtTime, STEPS, type Cycle, type CycleSummary } from "../sim/types";
import { checkReading, glueRows } from "../vision/presentation";
import { VisionRecordDialog } from "../vision/VisionRecordDialog";
import { Button, ResultBadge } from "./common";
import { RoutingEvidence } from "./RoutingEvidence";

export function StageTimings({ cycle }: { cycle: Cycle }) {
  return <section><h4>PLC 工序事件计时</h4>{cycle.stageTimings?.length ? <ul>
    {cycle.stageTimings.map(item => <li key={item.stage + item.visit}>
      {STEPS.find(step => step.id === item.stage)?.label ?? item.stage} · 第 {item.visit} 次 ·
      {item.source === "io" && " I/O 识别 · "}
      起 {item.startElapsed ?? "—"} s / 止 {item.endElapsed ?? "—"} s ·
      {item.startElapsed !== null && item.endElapsed !== null ? " 耗时 " + Number((item.endElapsed - item.startElapsed).toFixed(3)) + " s" : " 起止事件未齐"}
    </li>)}
  </ul> : <p>暂无 PLC 工序起止事件</p>}</section>;
}

function BoardEvidence({ cycle }: { cycle: Cycle }) {
  const [annotated, setAnnotated] = useState(true);
  const [record, setRecord] = useState<string | null>(null);
  const shot = cycle.captures.find(item => item.captureSeq === 2 && item.sessionId === cycle.decisionInspectionId);
  const stages = cycle.events.filter(event => event.type === "stage");
  const alerts = shot?.checks?.filter(check => check.state !== "pass") ?? [];
  const values = shot?.glue ? glueRows(shot.glue) : null;
  return <article className="cycle-board" aria-label={cycle.cycleId}>
    <header><h3>{cycle.cycleId}</h3>{cycle.result ? <ResultBadge result={cycle.result} /> : <span>暂无质检结论</span>}</header>
    <RoutingEvidence cycle={cycle} />
    {shot ? <>
      <figure>
        <img src={(annotated ? shot.overlay : shot.image) ?? undefined} alt={cycle.cycleId + (annotated ? " 缺陷标注" : " 原始照片")} />
        <figcaption>
          <Button tone="plain" onClick={() => setAnnotated(value => !value)}>{annotated ? "查看原图" : "查看标注"}</Button>
          {shot.sessionId && <Button tone="plain" onClick={() => setRecord(shot.sessionId!)}>测量详情</Button>}
        </figcaption>
      </figure>
      <p>{shot.reason}</p>
      <small>{shot.recipe?.name} · v{shot.recipe?.revision} · {shot.bindingSource === "plc" ? "PLC 绑定" : "人工指定工件号"}</small>
      {values && <dl>{[values.coverage, values.gap, values.median].map(([label, reading]) =>
        <div key={label}><dt>{label}</dt><dd>{reading}</dd></div>)}</dl>}
      {alerts.length > 0 && <details><summary>超限及未测项（{alerts.length}）</summary><dl>{alerts.map(check => <div key={check.key}>
        <dt>{check.label}</dt><dd>{checkReading(check)}</dd>
      </div>)}</dl></details>}
    </> : <p>暂无该工件的固化前质检照片</p>}
    <section><h4>已记录工序</h4>{stages.length ? <ol>
      {stages.map((event, index) => <li key={index}><time>{fmtTime(event.at)}</time><span>{event.label}</span></li>)}
    </ol> : <p>暂无 PLC 工序记录</p>}</section>
    <StageTimings cycle={cycle} />
    <VisionRecordDialog record={record ? { id: record } : null} onOpenChange={open => { if (!open) setRecord(null); }} />
  </article>;
}

function useComparisonBoard(id: string) {
  const [cycle, setCycle] = useState<Cycle>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    setCycle(undefined);
    setError("");
    void getCycle(id, controller.signal, false, true).then(result => {
      if (!controller.signal.aborted) setCycle(result);
    }).catch(problem => {
      if (!controller.signal.aborted) setError(problem instanceof Error ? problem.message : "读取失败");
    });
    return () => controller.abort();
  }, [id]);
  return { id, cycle, error };
}

function BoardPair({ ids }: { ids: string[] }) {
  const first = useComparisonBoard(ids[0]);
  const second = useComparisonBoard(ids[1]);
  const boards = [first, second];
  const plot = useRef<HTMLCanvasElement>(null);
  const [axis, setAxis] = useState<1 | 2>(2);
  const hashes = boards.map(({ cycle }) => cycle?.captures.find(s => s.sessionId === cycle.decisionInspectionId && s.captureSeq === 2)?.recipe?.digest);
  useEffect(() => {
    const canvas = plot.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const paths = [first.cycle?.tracePoints ?? [], second.cycle?.tracePoints ?? []];
    const points = paths.flat();
    if (!points.length) return;
    const xs = points.map(p => p.tcpM[0] * 1000);
    const ys = points.map(p => p.tcpM[axis] * 1000);
    const x = Math.min(...xs), y = Math.min(...ys);
    const xmax = Math.max(...xs), ymax = Math.max(...ys);
    const scale = Math.min(690 / Math.max(xmax - x, 1), 184 / Math.max(ymax - y, 1));
    const style = getComputedStyle(canvas);
    ctx.font = "15px sans-serif";
    ctx.fillStyle = style.color;
    ctx.fillText("X " + x.toFixed(1) + " … " + xmax.toFixed(1) + " mm", 12, 231);
    ctx.fillText((axis === 2 ? "Z " : "Y ") + y.toFixed(1) + " … " + ymax.toFixed(1) + " mm", 370, 231);
    paths.forEach((path, i) => {
      ctx.strokeStyle = ctx.fillStyle = style.getPropertyValue(i ? "--ef-ink-2" : "--ef-trace").trim() || (i ? "#5c5c5c" : "#161616");
      for (const p of path) {
        const u = 360 + (p.tcpM[0] * 1000 - (x + xmax) / 2) * scale;
        const v = 104 - (p.tcpM[axis] * 1000 - (y + ymax) / 2) * scale;
        if (i) ctx.strokeRect(u - 3, v - 3, 6, 6);
        else ctx.fillRect(u - 2.5, v - 2.5, 5, 5);
      }
    });
  }, [axis, first.cycle, second.cycle]);
  return <>
    {first.cycle && second.cycle && <p><strong>检测配方</strong> · {hashes.every(Boolean)
      ? (hashes[0] === hashes[1] ? "两板归档的全部配方参数一致" : "两板归档的配方不同")
      : "缺少可核对的配方记录"}</p>}
    <div className="cycle-columns">{boards.map(({ id, cycle, error }, i) =>
      <div key={i}>{error ? <p role="alert">{error}</p> : cycle ? <BoardEvidence cycle={cycle} /> :
        <p>{id ? "正在读取 " + id + "…" : "选择要对照的工件"}</p>}</div>)}</div>
    {boards.some(b => b.cycle) && <section className="cycle-paths"><h3>两板实测 TCP 轨迹</h3>
      <Button onClick={() => setAxis(axis === 2 ? 1 : 2)}>投影平面 X–{axis === 2 ? "Z" : "Y"} · 切换</Button>
      {boards.some(b => b.cycle?.tracePoints?.length) && <canvas ref={plot} width={720} height={242} aria-label="两板同坐标系 TCP 采样点投影" />}
      {boards.map(({ id, cycle }, i) => {
        if (!cycle) return null;
        const points = cycle.tracePoints ?? [];
        const lines = [...new Set(points.filter(p => p.line != null).map(p => (p.program || "RAPID") + " 第 " + p.line + " 行"))];
        return <div key={i}>{i ? "□" : "●"} {id} · {cycle.traceTruncated ? "最近 " : ""}{points.length} 个采样点
          {lines.length ? <details><summary>已记录的 RAPID 行号（{lines.length}）</summary>{lines.join("、")}</details> : " · 暂无 RAPID 行号"}</div>;
      })}
    </section>}
  </>;
}

function ComparisonForm({ cycles, selected }: { cycles: CycleSummary[]; selected?: string }) {
  const first = selected || cycles[1]?.cycleId || cycles[0]?.cycleId || "";
  const second = cycles.find(cycle => cycle.cycleId !== first)?.cycleId || "";
  const [pair, setPair] = useState([first, second]);
  const [draft, setDraft] = useState(pair);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const list = useId();
  return <>
    <form onSubmit={event => {
      event.preventDefault();
      const ids = draft.map(value => value.trim());
      if (ids[0] && ids[0] === ids[1]) { setError("请选择两个不同的工件号"); return; }
      setError("");
      setPair(ids);
      setRevision(value => value + 1);
    }}>
      {draft.map((id, index) => <label key={index}>{index === 0 ? "第一块板" : "第二块板"}
        <Input list={list} value={id} placeholder="选择或输入工件号" maxLength={80} onChange={event =>
          setDraft(current => current.map((value, i) => i === index ? event.target.value : value))} />
      </label>)}
      <datalist id={list}>{cycles.map(item => <option key={item.cycleId} value={item.cycleId} />)}</datalist>
      <Button type="submit">查看对照</Button>
    </form>
    {error && <p role="alert">{error}</p>}
    <BoardPair key={JSON.stringify([pair, revision])} ids={pair} />
  </>;
}

export function CycleComparison({ cycles, selected }: { cycles: CycleSummary[]; selected?: string }) {
  return <Dialog>
    <DialogTrigger asChild><Button>双工件对照</Button></DialogTrigger>
    <DialogContent className="cycle-compare-dialog" aria-describedby={undefined}>
      <DialogTitle>双工件对照</DialogTitle>
      <ComparisonForm cycles={cycles} selected={selected} />
    </DialogContent>
  </Dialog>;
}
