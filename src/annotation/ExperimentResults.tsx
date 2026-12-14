import { Camera, Check, ChevronLeft, ChevronRight, ImagePlus, MonitorPlay, SlidersHorizontal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useUsbCamera } from "../vision/useUsbCamera";
import { localHost } from "../ui/assistantLan";
import * as api from "./api";
import { LensSelect } from "./LensSelect";
import { TrainingReplay } from "./TrainingReplay";

export type Run = api.TrainingRecord & { experiment: api.Experiment };
type Props = {
  record: Run; records: Run[]; active: number | null; busy: boolean;
  trial: boolean; closeTrial(): void; baseline?: number;
  select(version: number): void; deploy(version?: number): void; edit(record: Run): void;
};

const metrics: [string, (run: Run) => string][] = [
  ["板框定位通过率", r => ratio(r.boards, r.validation)],
  ["电容定位通过率", r => ratio(r.capacitors, r.validation * 2)],
  ["平均圆心偏差", ({experiment:e}) => e.centerError === null ? "无检出" : e.centerError + " 像素"],
  ["未检出的电容", r => r.validation * 2 - r.experiment.detected + " 颗"],
  ["平均识别耗时", r => r.experiment.predictionMs + " ms"],
  ["特征点上限", r => String(r.experiment.options.maxFeatures)],
  ["模型保留点数", r => String(r.experiment.features)],
  ["模型大小", r => (r.experiment.bytes/1024).toFixed(1) + " KB"],
  ["训练耗时", r => r.experiment.trainingMs + " ms"],
];

function ratio(hits: number, total: number) {
  return Math.round(hits / total * 1000)/10 + "% (" + hits + "/" + total + ")";
}

function Markers({ marks, truth = false }: { marks: api.Marks; truth?: boolean }) {
  return <g fill="none" stroke={truth ? "var(--lx-truth)" : "var(--validation)"}
    strokeDasharray={truth ? "7 5" : undefined} strokeWidth={truth ? 2 : 3}>
    {marks.board && <polygon vectorEffect="non-scaling-stroke" points={marks.board.join(" ")} />}
    {([marks.blue, marks.green]).map((lid,i) => lid && <circle key={i} cx={lid.x} cy={lid.y} r={lid.r} vectorEffect="non-scaling-stroke" />)}
  </g>;
}

function FieldTrial({ runs, close }: { runs: Run[]; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [live, setLive] = useState(false);
  const workstation = localHost();
  const camera = useUsbCamera(live, workstation ? "" : "default");
  const [photo, setPhoto] = useState<File>();
  const [url, setUrl] = useState("");
  const [predictions, setPredictions] = useState<Awaited<ReturnType<typeof api.predict>>[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    if (!photo) return;
    const src = URL.createObjectURL(photo);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [photo]);
  async function identify(file?: File) {
    setError(""); setBusy(true);
    setPredictions([]);
    try {
      const frame = file ?? new File([await camera.snapshot()], "现场拍照.jpg", { type: "image/jpeg" });
      if (frame.size > 12 * 1024 * 1024) throw new Error("照片超过 12 MiB");
      setLive(false);
      const results = await Promise.all(runs.map(r => api.predict(r.version, frame)));
      setPhoto(frame);
      setPredictions(results);
    } catch (e) { setError(e instanceof Error ? e.message : "试识别失败"); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialog} className="lens-dialog lx-trial" aria-label="现场试识别" onClose={close}>
    <header><h2>现场试识别</h2><button className="lens-icon" aria-label="关闭试识别" onClick={() => dialog.current?.close()}><X size={19}/></button></header>
    <p>用同一张照片测试{runs.map(r => "版本 " + r.version).join("、")}。本次只显示定位，不保存样本或提交质检结果。</p>
    <div className="lx-row">
      <input type="file" hidden ref={input} accept="image/jpeg,image/png" onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (file) void identify(file);
      }}/>
      <button className="lens-button" disabled={busy} onClick={() => input.current?.click()}><ImagePlus size={17}/>选择照片</button>
      {live ? <button className="lens-button primary" disabled={busy || !camera.canCapture} onClick={() => identify()}>
        <Camera size={17}/>拍照并识别</button> :
      (workstation || !!window.navigator.mediaDevices?.getUserMedia) &&
        <button className="lens-button primary" disabled={busy} onClick={() => { setError(""); setPredictions([]); setLive(true); }}>
          <Camera size={17}/>{workstation ? "打开工作站相机" : "打开此电脑相机"}</button>}
    </div>
    {live && <>
      <div className="lx-frame">
        <video ref={camera.video} hidden={!!camera.preview} muted playsInline autoPlay/>
        {camera.preview && <img src={camera.preview} alt="工作站相机" onError={() => camera.previewFailed(camera.preview)}/>}
        {!camera.canCapture && <span>{camera.problem || "正在连接相机…"}</span>}
      </div>
      {camera.problem && <button className="lens-button" onClick={camera.detectConnection}>重新连接</button>}
    </>}
    {busy && <p role="status">正在定位板框和电容…</p>}
    {error && <p role="alert" className="ld-error">{error}</p>}
    <div className="lx-pair">{url && predictions.map(({width,height,marks},i) => <figure key={runs[i].version}>
      <div className="lx-frame">
        <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={"版本 " + runs[i].version + " 定位"}>
          <image href={url} width={width} height={height}/><Markers marks={marks}/>
        </svg>
      </div>
      <figcaption>版本 {runs[i].version}　{marks.board ? "已找到板框" : "未找到板框"} · 检出电容 {Number(!!marks.blue) + Number(!!marks.green)} / 2</figcaption>
    </figure>)}</div>
  </dialog>;
}

function ResultView({ run, index, overlay, active, deploy, edit, busy }: {
  run: Run; index: number; overlay: number; active: boolean; busy: boolean; deploy(): void; edit(): void;
}) {
  const [replay, setReplay] = useState<api.Replay>();
  const [playing, setPlaying] = useState(false);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    let ignore = false;
    api.replay(run.version).then(r => { if (!ignore) setReplay(r); })
      .catch(e => { if (!ignore) setProblem(e.message); });
    return () => { ignore = true; };
  }, [run.version]);
  const check = replay?.checks[index];
  const e = run.experiment;
  const p = e.options;
  return <section className="lens-panel lx-result">
    <div className="lx-row">
      <h2>版本 {run.version}</h2>
      <button className="ld-link" disabled={!replay} onClick={() => setPlaying(true)}><MonitorPlay size={16}/>训练回放</button>
      <button className="ld-link" disabled={busy} onClick={edit}><SlidersHorizontal size={15}/>载入参数</button>
      <button className={"lens-button" + (active ? "" : " primary")} disabled={busy || active || !check} onClick={deploy}>
        {active ? <><Check size={16}/>已启用</> : "应用到工作站"}</button>
    </div>
    <div className="lx-frame">
      {check ? <svg viewBox={`0 0 ${check.sample.width} ${check.sample.height}`} role="img" aria-label={check.sample.name + " 定位结果"}>
        <image href={api.imageUrl(check.sample.id)} width={check.sample.width} height={check.sample.height}/>
        {overlay !== 2 && <Markers marks={check.result.prediction}/>}
        {overlay !== 1 && <Markers marks={check.sample.marks} truth/>}
      </svg> : <span role="status">{problem || "正在加载验证图…"}</span>}
    </div>
    {check && <div className="lx-hit">{(["board","blue","green"] as const).map((key,i) =>
      <span key={key} className={check.result[key] ? "ld-good" : "ld-bad"}>
        {["板框","蓝电容","绿电容"][i]} · {check.result[key] ? "通过" : check.result.prediction[key] ? "偏差大" : "未检出"}</span>)}</div>}
    <details>
      <summary>训练日志 · 使用 {e.used.length}/{run.training} 张训练图 · 验证 {run.validation} 张</summary>
      <ol>
        <li>灰度亮度 {p.brightness}，局部对比度 {(p.contrast/10).toFixed(1)}，降噪 {p.blur} 级。</li>
        <li>提取阈值 {(p.threshold/1000).toFixed(3)}，最多保留 {p.maxFeatures} 个特征点，实际保留 {e.features} 个。</li>
        {run.training > e.used.length && <li>特征不足，跳过 {run.training - e.used.length} 张训练图。</li>}
        <li>模板外扩 {p.margin} 像素，生成两张 {41+2*p.margin} × {41+2*p.margin} 的顶盖模板，训练耗时 {e.trainingMs} ms。</li>
        <li>逐张验证，在 {2*run.validation} 颗电容中定位到 {e.detected} 颗，{run.capacitors} 颗通过误差检查。</li>
      </ol>
    </details>
    {playing && replay && <TrainingReplay session={{action:"replay", version:run.version, replay, trainingMs:e.trainingMs}}
      close={() => setPlaying(false)} />}
  </section>;
}

export function ExperimentResults({ record, records, select, active, busy, deploy, edit, trial, closeTrial, baseline }: Props) {
  const signature = JSON.stringify(record.experiment.selection);
  const compatible = records.filter(r => r.version !== record.version && JSON.stringify(r.experiment.selection) === signature);
  const [other, setOther] = useState(compatible.find(r => r.version === baseline)?.version ?? compatible[0]?.version);
  const [index, setIndex] = useState(0);
  const [overlay, setOverlay] = useState(0);
  const previous = compatible.find(r => r.version === other);
  const runs = previous ? [previous,record] : [record];
  const versionOption = (run: Run) => ({
    value: String(run.version), label: "版本 " + run.version, tag: "上限 " + run.experiment.options.maxFeatures + " 点",
    detail: `保留 ${run.experiment.features} 点 · 电容通过 ${run.capacitors}/${2*run.validation}` +
      (run.version === active ? " · 已启用" : ""),
  });
  return <>
    <div className="lx-row lx-versions">
      <label>查看版本<LensSelect label="查看版本" value={String(record.version)} disabled={busy}
        onChange={v => select(Number(v))} options={records.map(versionOption)} /></label>
      <label>同组对照<LensSelect label="同组对照" value={String(previous?.version ?? 0)}
        disabled={!compatible.length || busy} onChange={v => setOther(Number(v))}
        options={[{ value: "0", label: "单独查看" }, ...compatible.map(versionOption)]} /></label>
      <div className="lx-tabs">{["叠加对比","模型定位","人工标注"].map((name,i) => <button key={name} aria-pressed={overlay === i} onClick={() => setOverlay(i)}>
        {i > 0 && <i data-line={i}/>} {name}</button>)}</div>
      <div className="lx-row">
        <button className="lens-icon" disabled={!index} aria-label="上一张验证图" onClick={() => setIndex(index-1)}><ChevronLeft size={18}/></button>
        验证图 {index+1} / {record.validation}
        <button className="lens-icon" disabled={index+1 >= record.validation} aria-label="下一张验证图" onClick={() => setIndex(index+1)}><ChevronRight size={18}/></button>
      </div>
    </div>
    <div className="lx-results">
      <div className="lx-pair">
        {runs.map(run => <ResultView key={run.version} run={run} index={index} overlay={overlay}
          active={run.version === active} busy={busy} deploy={() => deploy(run.version)} edit={() => edit(run)} />)}
      </div>
      <section className="lens-panel lx-metrics">
        <h2>{previous ? "同组验证对比" : "验证结果"}</h2>
        <table>
          <thead><tr><th>指标</th>{runs.map(r => <th key={r.version}>版本 {r.version}</th>)}</tr></thead>
          <tbody>{metrics.map(([name,read]) => <tr key={name}><th>{name}</th>
            {runs.map(r => <td key={r.version}>{read(r)}</td>)}</tr>)}</tbody>
        </table>
        <small>圆心偏差仅统计检出的电容，请结合漏检数判断。耗时为本次实测，包含图片解码。</small>
        {record.validation === 1 && <small>只有 1 张验证图，结果仅供演示。</small>}
      </section>
    </div>
    <div className="lx-row lx-end">
      <span>{previous ? "两个版本使用相同的训练图、验证图和标注版本。" : "点击「做对照实验」，保留样本分组并修改参数后再次训练。"}
        应用只影响定位预览与智能预标注。</span>
    </div>
    {trial && <FieldTrial runs={runs} close={closeTrial}/>}
  </>;
}
