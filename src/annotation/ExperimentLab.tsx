import { ArrowLeft, ArrowRight, Camera, Check, ChevronRight, Image as ImageIcon, ImagePlus, Play, RotateCcw, SlidersHorizontal, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import * as api from "./api";
import { LensSelect } from "./LensSelect";
import { ExperimentResults, type Run } from "./ExperimentResults";
import "./experiment.css";

type Props = { data: api.Dataset; update(data: api.Dataset): void; open(id: string): void };
type Role = "train" | "validation" | "exclude";
type Groups = Record<string, Role>;
const defaults: api.Settings = { brightness: 0, contrast: 20, blur: 0, maxFeatures: 300, threshold: 40, margin: 1 };
const roles = { train: "训练", validation: "验证", exclude: "排除" };
const stages = ["选择与分组", "调参与训练", "验证与部署"];

function split(items: api.Sample[], ratio: number, previous: Groups = {}) {
  const included = items.filter(s => s.split && previous[s.id] !== "exclude");
  const held = Math.min(Math.max(0, included.length - 1), Math.ceil(included.length * ratio / 100));
  const groups: Groups = { ...previous };
  included.forEach((s, i) => { groups[s.id] = i < included.length - held ? "train" : "validation"; });
  return groups;
}

function sampleQuality(image: HTMLImageElement) {
  // Use the same thumbnail scale for a relative sharpness comparison, not a production pass/fail rule.
  const canvas = document.createElement("canvas");
  const w = canvas.width = 240;
  const h = canvas.height = Math.max(3, Math.min(420, Math.round(w * image.naturalHeight / image.naturalWidth)));
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  ctx.drawImage(image, 0, 0, w, h);
  const pixels = ctx.getImageData(0, 0, w, h).data;
  const gray = new Uint8Array(w * h);
  let total = 0, edges = 0;
  for (let i = 0; i < gray.length; i++) {
    const k = i * 4;
    gray[i] = (pixels[k] * 77 + pixels[k+1] * 150 + pixels[k+2] * 29) >> 8;
    total += gray[i];
  }
  for (let y = 1; y < h-1; y++) for (let x = 1; x < w-1; x++) {
    const i = y*w+x;
    edges += Math.abs(4*gray[i] - gray[i-1] - gray[i+1] - gray[i-w] - gray[i+w]);
  }
  return `亮度 ${Math.round(total / gray.length)}　边缘强度 ${(edges / ((w-2)*(h-2))).toFixed(1)}`;
}

function SampleTile({ item, role, assign, edit }: {
  item: api.Sample; role: Role; assign(role: Role): void; edit(): void;
}) {
  const [quality, setQuality] = useState("");
  return <article className="lx-tile" data-role={role}>
    <img alt={item.name} loading="lazy" src={api.imageUrl(item.id, true)}
      onLoad={event => setQuality(sampleQuality(event.currentTarget))} />
    <strong title={item.name}>{item.name}</strong>
    <small>{quality || "读取缩略图…"}</small>
    {item.split ? <div role="group" aria-label={item.name}>{(Object.keys(roles) as Role[]).map(k =>
      <button key={k} onClick={() => assign(k)} aria-pressed={role === k}>{roles[k]}</button>)}</div>
      : <button className="ld-link" onClick={edit}>补全标注 <ArrowRight size={15} /></button>}
  </article>;
}

const controls: [keyof api.Settings, string, number, number, number, string][] = [
  ["brightness", "灰度亮度", -60, 60, 5, "调亮或调暗板面，观察暗处细节是否更容易辨认。"],
  ["contrast", "局部对比度", 0, 50, 5, "增强局部明暗差异。设为 0 可关闭增强。"],
  ["blur", "降噪强度", 0, 3, 1, "平滑噪点，过强时也会抹掉细小纹理。"],
  ["maxFeatures", "特征点上限", 100, 3000, 100, "限制整个模型保留的点数。点太少时，可能找不到电路板。"],
  ["threshold", "特征提取阈值", 5, 120, 5, "阈值越高，保留的弱纹理越少。"],
  ["margin", "顶盖模板外扩", 0, 10, 1, "在标准顶盖半径外多取几圈像素，观察背景是否混入模板。"],
];
const views = ["原图", "预处理", "特征点", "顶盖模板"];

function Tuning({ items, options, change, busy }: {
  items: api.Sample[]; options: api.Settings; change(value: api.Settings): void; busy: boolean;
}) {
  const [selected, select] = useState(items[0].id);
  const item = items.find(s => s.id === selected) ?? items[0];
  const [view, setView] = useState(2);
  const [hint, setHint] = useState(3);
  const [preview, setPreview] = useState<api.FeaturePreview>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    setPending(true);
    setError("");
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.previewFeatures(item, options, controller.signal);
        if (!controller.signal.aborted) setPreview(result);
      } catch (e) {
        if (!controller.signal.aborted) {
          setPreview(undefined);
          setError(e instanceof Error ? e.message : "预览失败");
        }
      } finally {
        if (!controller.signal.aborted) setPending(false);
      }
    }, 230);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [item, options]);
  function adjust(index: number) {
    setHint(index);
    setView(index < 3 ? 1 : index === 5 ? 3 : 2);
  }
  return <div className="lx-columns">
    <section className="lens-panel lx-display">
      <div className="lx-row">
        <LensSelect label="预览训练图" value={item.id} icon={ImageIcon}
          onChange={id => { setPreview(undefined); select(id); }}
          options={items.map((s,i) => ({
            value: s.id, label: `训练图 ${i+1} · ${s.name}`, thumbnail: api.imageUrl(s.id, true),
            detail: `${s.width} × ${s.height} 像素`,
          }))} />
        <div className="lx-tabs">{views.map((v,i) =>
          <button key={v} aria-pressed={view === i} onClick={() => setView(i)}>{v}</button>)}</div>
      </div>
      <div className="lx-stage" aria-busy={pending}>
        {view === 3 && preview ? <div className="lx-patches">
          {(["blue", "green"] as const).map((color,i) => <figure key={color}>
            <img src={"data:image/png;base64," + preview.templates[color].png} alt={i ? "绿色电容" : "蓝色电容"} />
            <figcaption>{i ? "绿色" : "蓝色"}电容 · {41 + 2 * options.margin} × {41 + 2 * options.margin} 像素</figcaption>
          </figure>)}</div> :
          <svg viewBox={`0 0 ${item.width} ${item.height}`} role="img" aria-label={views[view] + "预览"}>
            <image width={item.width} height={item.height} preserveAspectRatio="none"
              href={!view || !preview ? api.imageUrl(item.id) : "data:image/jpeg;base64," + preview.processed} />
            {view === 2 && preview && <>
              <rect width={item.width} height={item.height} fill="var(--canvas)" opacity=".58" />
              <path stroke="var(--validation)" strokeWidth={Math.max(item.width,item.height)/235} strokeLinecap="round"
                d={preview.points.map(([x,y]) => `M${x} ${y}h.01`).join("")} />
            </>}
          </svg>}
        {pending && <span className="lx-pending">正在计算…</span>}
      </div>
      <div className="lx-row lx-explain" role="status">
        {error ? <span className="lx-error">{error} 可尝试降低阈值或降噪强度。</span> : <>
          <strong>{pending ? "…" : preview?.points.length} <small>个特征点 · 上限 {options.maxFeatures}</small></strong>
          <span>单图预览 · {controls[hint][5]}</span></>}
      </div>
    </section>
    <section className="lens-panel lx-controls">
      <div className="lx-row"><h2><SlidersHorizontal size={18}/>训练参数</h2>
        <button className="ld-link" disabled={busy} onClick={() => { change(defaults); adjust(3); }}><RotateCcw size={15}/>重置</button></div>
      <div className="lx-tabs">
        {[300,2000].map(n => <button key={n} disabled={busy} aria-pressed={options.maxFeatures === n}
          onClick={() => { change({ ...options, maxFeatures: n }); adjust(3); }}>{n} 点方案</button>)}
      </div>
      {controls.map(([key,label,min,max,step], i) => <label key={key}>
        <span>{label}</span><b>{key === "contrast" ? (options[key]/10).toFixed(1) : key === "threshold" ?
          (options[key]/1000).toFixed(3) : options[key]}{key === "margin" && " 像素"}</b>
        <input type="range" min={min} max={max} step={step} aria-label={label} disabled={busy}
          value={options[key]} onFocus={() => adjust(i)} onChange={e => {
            adjust(i); change({ ...options, [key]: Number(e.target.value) });
          }} />
      </label>)}
    </section>
  </div>;
}

export function ExperimentLab({ data, update, open }: Props) {
  const { samples, active } = data;
  const records = data.history.filter((r): r is Run => !!r.experiment && !r.stale);
  const [phase, setPhase] = useState(0);
  const [ratio, setRatio] = useState(20);
  const [groups, setGroups] = useState<Groups>(() => split(samples, 20));
  const [options, change] = useState(defaults);
  const [version, selectVersion] = useState<number>();
  const [baseline, setBaseline] = useState<number>();
  const [trial, setTrial] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const container = useRef<HTMLDivElement>(null);
  const available = samples.filter(s => s.split);
  const training = available.filter(s => groups[s.id] === "train");
  const validation = available.filter(s => groups[s.id] === "validation");
  const ready = !!training.length && !!validation.length;
  const selection: api.Selection = [...training, ...validation].map(s => [s.id, s.revision,
    groups[s.id] === "train" ? "train" : "validation"]);
  const current = records.find(r => r.version === version) ?? records[0];
  function go(i: number) {
    setPhase(i); setError(""); setMessage("");
    const page = container.current?.closest(".ld-page");
    if (page) page.scrollTop = 0;
  }
  async function run(mode: "examples" | "train" | "deploy", target?: number) {
    if (busy) return;
    setBusy(mode === "examples" ? "正在补充样图…" : mode === "train" ? "正在提取特征、生成模板并验证…" : "正在切换模型…");
    setError(""); setMessage("");
    try {
      const fresh = await (mode === "examples" ? api.addExamples() : mode === "train"
        ? api.experiment(selection, options) : api.activate(target ?? null));
      update(fresh);
      if (mode === "examples") {
        const added = fresh.samples.length - samples.length;
        if (added) setGroups(split(fresh.samples, ratio, groups));
        setMessage(added ? `新增 ${added} 张样图，已有照片和标注已保留。` : "两张样图已在样本库中，已保留原标注和分组。");
      } else if (mode === "train") {
        selectVersion(fresh.model?.version);
        go(2);
      } else setMessage(target ? `工作站已启用版本 ${target}，可到实时预览检查定位效果。` : "工作站已恢复内置定位。");
    } catch (e) { setError(e instanceof Error ? e.message : "操作失败，请重试"); }
    finally { setBusy(""); }
  }
  function adjust(record: Run, contrast: boolean) {
    setBaseline(record.version);
    const { selection, options } = record.experiment;
    const next: Groups = Object.fromEntries(samples.map(s => [s.id, "exclude"]));
    for (const [id,,group] of selection) next[id] = group;
    setGroups(next);
    const limit = options.maxFeatures === 300 ? 2000 : 300;
    change(contrast ? { ...options, maxFeatures: limit } : options);
    go(1);
    setMessage(contrast ? `已载入版本 ${record.version} 的分组和参数，预选了 ${limit} 点方案。可继续调整参数。`
      : `已载入版本 ${record.version} 的参数和分组。`);
  }

  return <div className="lx-lab" ref={container}>
    <header className="lens-panel lx-flow">
      <nav aria-label="实验步骤">{stages.map((name,i) => <button key={name} disabled={!!busy || (i === 1 && !ready) || (i === 2 && !current)}
        aria-current={i === phase ? "step" : undefined} onClick={() => go(i)}>
        <b>{i < phase ? <Check size={16}/> : i+1}</b>{name}{i < 2 && <ChevronRight size={17}/>}</button>)}</nav>
      <div className="lx-row">
        {phase < 2 && <span className="lx-count">训练 {training.length}　验证 {validation.length}</span>}
        {phase === 0 && <button className="lens-button primary" disabled={!ready || !!busy} onClick={() => go(1)}>下一步，调整参数<ArrowRight size={16}/></button>}
        {phase === 1 && <>
          <button className="lens-button" disabled={!!busy} onClick={() => go(0)}><ArrowLeft size={16}/>分组</button>
          <button className="lens-button primary" disabled={!ready || !!busy} onClick={() => run("train")}><Play size={16}/>训练并验证</button>
        </>}
        {phase === 2 && current && <>
          {active && <button disabled={!!busy} className="ld-link" onClick={() => run("deploy")}>恢复内置定位</button>}
          <button className="lens-button" disabled={!!busy} onClick={() => adjust(current,true)}>
            <SlidersHorizontal size={16}/>做对照实验</button>
          <button className="lens-button primary" disabled={!!busy} onClick={() => setTrial(true)}>
            <Camera size={17}/>现场试识别</button>
        </>}
      </div>
    </header>
    {data.sharing?.error && <p role="alert" className="ld-error">{data.sharing.error}</p>}
    {error && <p role="alert" className="ld-error">{error}</p>}
    {(busy || message) && <div role="status" className="lx-note">{busy || message}</div>}
    {phase === 0 && <div className="lx-columns">
      <section className="lens-panel lx-pool">
        <div className="lx-row"><h2>实验样本 <small>已完整标注 {available.length} / {samples.length}</small></h2>
          <button className="lens-button" disabled={!!busy} onClick={() => run("examples")}><ImagePlus size={16}/>补充已标注样图</button></div>
        <p>选择每张照片的用途。排除只对本次实验生效。补充样图会把缺少的涂胶前、后照片加入样本库。</p>
        {!samples.length && <div className="ld-empty"><ImagePlus size={32}/>先补充两张教学样图，或到图像采集页拍摄电路板。</div>}
        <div className="lx-tiles">{samples.map(s => <SampleTile key={s.id} item={s} role={groups[s.id] ?? "exclude"}
          assign={r => setGroups({ ...groups, [s.id]: r })} edit={() => open(s.id)} />)}</div>
        {samples.length > 0 && <small>缩略图亮度范围为 0–255。边缘强度越高，明暗变化越明显。可用来比较同一场景下的清晰度。</small>}
      </section>
      <section className="lens-panel lx-assign">
        <h2>划分训练集和验证集</h2>
        <p>用训练图学习板面和电容，再用没参与学习的照片检验定位。尽量选择不同批次的工件。</p>
        <div className="lx-row"><label htmlFor="lx-ratio">自动分组 · 目标验证占比</label><b>{ratio}%</b></div>
        <input id="lx-ratio" type="range" min="10" max="50" step="5" value={ratio} disabled={!!busy}
          onChange={e => { const r = Number(e.target.value); setRatio(r); setGroups(split(samples,r,groups)); }} />
        <div className={"ld-track" + (selection.length ? " has-data" : "")}><i style={{ width: (selection.length ? training.length/selection.length*100 : 0) + "%" }} /></div>
        <div className="ld-labels"><span><i/>训练 {training.length} 张</span><span><i/>验证 {validation.length} 张</span></div>
        <small>拖动时按导入顺序重新分组，验证张数向上取整，至少保留一张训练图。也可手动分配。</small>
        {!ready && <div className="lx-note">开始前需要至少一张训练图和一张验证图。</div>}
        <button className="ld-link" disabled={!!busy} onClick={() => { setRatio(20); setGroups(split(samples,20)); }}>
          <RotateCcw size={15}/>恢复默认分组</button>
        <div className="lx-guide"><h3><Sparkles size={17}/>实操任务</h3><p>先用 300 点方案训练，再把上限调到 2,000。保持样本分组不变，检查漏检数和识别耗时。</p></div>
      </section>
    </div>}
    {phase === 1 && ready && <Tuning items={training} options={options} change={change} busy={!!busy} />}
    {phase === 2 && current && <ExperimentResults key={current.version} record={current} records={records} active={active}
      trial={trial} closeTrial={() => setTrial(false)} baseline={baseline}
      select={v => { setBaseline(undefined); selectVersion(v); }} busy={!!busy} deploy={v => run("deploy", v)} edit={r => adjust(r,false)} />}
  </div>;
}
