import { useEffect, useRef, useState, type PointerEvent } from "react";
import { imageUrl } from "./api";
import { downloadJson, labRequest } from "../vision/labRequest";
import "./defects.css";

type Point = [number, number];
type Stroke = { label: number; width: number; points: Point[] };
type Split = "exclude" | "train" | "validation";
type Item = { id: string; name: string; digest: string; revision: number; strokes: Stroke[]; split: Split };
type Scores = { precision: number | null; recall: number | null; f1: number | null; iou: number | null };
type Metrics = { accuracy: number; miss: number | null; falseAlarm: number | null; matrix: number[][]; classes: Scores[]; defects: Scores };
type Version = { version: string; snapshot: string; created: string; stale: boolean; trees: number; depth: number; meanMs: number; metrics: Metrics };
type Report = Version & { records: { id: string; name: string; ms: number; metrics: Metrics }[]; labels: number[] };
type Preview = { original: string; output: string; truth?: string; counts: number[]; ms: number };
type Dataset = { items: Item[]; snapshot: string; shared: boolean; colors: string[]; classes: string[]; history: Version[] };
type Quality = Record<string, { flags: string[]; sharpness: number; bright: number; dark: number }>;
const groups = { exclude: "排除", train: "训练", validation: "验证" };
const pct = (v: number | null) => v === null ? "—" : (v * 100).toFixed(1) + "%";
const api = <T,>(suffix = "", method = "GET", data?: File | object) =>
  labRequest<T>("annotations/defects" + suffix, method, data);
const versionLabel = (v: Version) => new Date(v.created).toLocaleString() + " · " + v.version.slice(0,7) + (v.stale ? " · 分组或标注已变" : "");

function Paint({ item, data, update }: { item: Item; data: Dataset; update(s: Stroke[]): void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const drag = useRef<Stroke | null>(null);
  const [label, setLabel] = useState(1);
  const [width, setWidth] = useState(14);
  const [zoom, setZoom] = useState(100);
  const [visible, setVisible] = useState(true);
  const [ratio, setRatio] = useState(1);
  function paint() {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.lineJoin = "round"; ctx.lineCap = "round";
    for (const s of drag.current ? [...item.strokes, drag.current] : item.strokes) {
      ctx.globalCompositeOperation = s.label ? "source-over" : "destination-out";
      ctx.lineWidth = s.width * canvas.width;
      ctx.strokeStyle = data.colors[s.label];
      ctx.beginPath();
      const [x,y] = s.points[0];
      ctx.moveTo(x*canvas.width, y*canvas.height);
      if (s.points.length === 1) ctx.lineTo(x*canvas.width + .01, y*canvas.height);
      for (const [a,b] of s.points) ctx.lineTo(a*canvas.width, b*canvas.height);
      ctx.stroke();
    }
  }
  useEffect(paint, [item, ratio, data]);
  function point(e: PointerEvent<HTMLCanvasElement>): Point {
    const box = e.currentTarget.getBoundingClientRect();
    const clamp = (n: number) => Math.min(1, Math.max(0,n));
    return [clamp((e.clientX-box.left)/box.width), clamp((e.clientY-box.top)/box.height)];
  }
  function end() {
    if (!drag.current) return;
    update([...item.strokes, drag.current]); drag.current = null;
  }
  return <>
    <div className="df-row">{[1,2,3,4,5,0].map(i =>
      <button key={i} className={"lens-button" + (i === label ? " primary" : "")} aria-pressed={i === label}
        onClick={() => { setLabel(i); setVisible(true); }}>
        <i style={{background:data.colors[i]}}/>{i ? data.classes[i] : "橡皮擦"}
      </button>)}</div>
    <div className="df-view"><div style={{width: zoom + "%", position:"relative"}}>
      <img src={imageUrl(item.id)} alt={item.name} onLoad={e => setRatio(e.currentTarget.naturalHeight/e.currentTarget.naturalWidth)} />
      <canvas ref={ref} width={1280} height={Math.round(1280*ratio)} aria-label="缺陷标注画布"
        style={{ opacity: visible ? .65 : 0 }} onPointerDown={e => {
          if (!visible || !e.isPrimary || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { label, width:width/1000, points:[point(e)] }; paint();
        }} onPointerMove={e => {
          if (drag.current && e.isPrimary && drag.current.points.length < 5000) { drag.current.points.push(point(e)); paint(); }
        }} onPointerUp={end} onLostPointerCapture={end} />
    </div></div>
    <div className="df-row">
      <label>笔宽 {width}‰ <input type="range" min={3} max={95} value={width} onChange={e => setWidth(+e.target.value)} /></label>
      <label>缩放 <select value={zoom} onChange={e => setZoom(+e.target.value)}>{[100,150,200,300,400].map(n => <option key={n} value={n}>{n}%</option>)}</select></label>
      <button className="lens-button" onClick={() => setVisible(!visible)}>{visible ? "查看原图" : "显示标注"}</button>
      <button className="lens-button" disabled={!item.strokes.length} onClick={() => update(item.strokes.slice(0,-1))}>撤销一笔</button>
      <button className="lens-button" disabled={!item.strokes.length} onClick={() => update([])}>清空笔迹</button>
    </div>
  </>;
}

function Evaluation({ data, version }: { data: Dataset; version: Version }) {
  const [report,setReport] = useState<Report>();
  const [preview,setPreview] = useState<Preview>();
  const [error,setError] = useState("");
  const [loading,setLoading] = useState(false);
  const [fileName,setFileName] = useState("");
  const [other,setOther] = useState("");
  const comparable = data.history.filter(v => v.snapshot === version.snapshot && v.version !== version.version);
  const previous = comparable.find(v => v.version === other);
  useEffect(() => {
    void api<Report>("/reports/"+version.version).then(setReport).catch(e => setError(e.message));
  },[version.version]);
  async function inspect(name: string, request: Promise<Preview>) {
    setLoading(true); setPreview(undefined); setError(""); setFileName(name);
    try { setPreview(await request); } catch(e) { setError((e as Error).message); } finally { setLoading(false); }
  }
  const m = version.metrics;
  return <section className="lens-panel df-eval">
    <div className="df-row"><h2>验证报告</h2><span>{version.trees} 棵树 · 最大深度 {version.depth} · {version.meanMs} ms / 张</span>
      {report && <button className="lens-button" onClick={() => downloadJson("defect-"+version.version.slice(0,8)+".json",report)}>导出报告</button>}
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="df-stats">{[["像素准确率",pct(m.accuracy)],["缺陷精确率",pct(m.defects.precision)],["缺陷召回率",pct(m.defects.recall)],
      ["缺陷 F1",pct(m.defects.f1)],["缺陷 IoU",pct(m.defects.iou)],["漏检率",pct(m.miss)],["误报率",pct(m.falseAlarm)]].map(([name,value]) =>
      <div key={name}>{name}<strong>{value}</strong></div>)}</div>
    <p>统计单位为像素。缺陷汇总将四种异常合并，分母为零时显示 — 。训练包含{report?.labels.map(i => data.classes[i]).join("、")}。</p>
    {comparable.length > 0 && <div className="df-row"><label>同组对照 <select value={other} onChange={e => setOther(e.target.value)}>
      <option value="">选择历史版本</option>{comparable.map(v => <option key={v.version} value={v.version}>{versionLabel(v)}</option>)}</select></label>
      {previous && <span>缺陷 F1 {pct(previous.metrics.defects.f1)} → {pct(m.defects.f1)}　推理 {previous.meanMs} → {version.meanMs} ms</span>}</div>}
    <details><summary>混淆矩阵与分类指标 · 行为人工标注，列为模型预测</summary>
      <div className="df-scroll"><table><thead><tr><th>人工 / 预测</th>{data.classes.map(label => <th key={label}>{label}</th>)}<th>F1</th><th>IoU</th></tr></thead>
      <tbody>{m.matrix.map((row,i) => <tr key={i}><th>{data.classes[i]}</th>{row.map((n,j) => <td key={j} data-hit={i === j}>{n}</td>)}
        <td>{pct(m.classes[i].f1)}</td><td>{pct(m.classes[i].iou)}</td></tr>)}</tbody></table></div>
    </details>
    <div className="df-row"><h3>验证图复核</h3>{report?.records.map(r => <button key={r.id} className="lens-button" disabled={loading}
      onClick={() => void inspect(r.name,api<Preview>("/reports/"+version.version+"/"+r.id))}>{r.name} · F1 {pct(r.metrics.defects.f1)}</button>)}</div>
    <label>新图试识别，不写入样本库　<input type="file" disabled={loading} accept="image/jpeg,image/png" onChange={e => {
      const f=e.target.files?.[0]; e.target.value=""; if (f) void inspect(f.name,api<Preview>("/predict/"+version.version,"POST",f));
    }} /></label>
    {loading && <p role="status">正在分析…</p>}
    {preview && <><strong>{fileName} · {preview.ms} ms</strong><div className="df-compare">
      {[[preview.original,"原图"],[preview.truth,"人工标注"],[preview.output,"模型预测"]].map(([src,title]) => src &&
        <figure key={title}><img src={src} alt={title} /><figcaption>{title}</figcaption></figure>)}</div>
      <div className="df-row">{preview.counts.map((n,i) => i > 0 && <span key={i}><i style={{background:data.colors[i]}}/> {data.classes[i]} {n} px</span>)}</div></>}
  </section>;
}

export default function DefectStudio({ markDirty }: { markDirty(value:boolean):void }) {
  const [data,setData] = useState<Dataset>();
  const [item,setItem] = useState<Item>();
  const [dirty,setDirty] = useState(false);
  const [busy,setBusy] = useState("");
  const [error,setError] = useState("");
  const [message,setMessage] = useState("");
  const [quality,setQuality] = useState<Quality>({});
  const [suspects,setSuspects] = useState(false);
  const [trees,setTrees] = useState(24);
  const [depth,setDepth] = useState(12);
  const [selected,setSelected] = useState("");
  const [page,setPage] = useState<"editor" | "experiment">("editor");
  async function action(title:string, task:()=>Promise<void>) {
    setBusy(title); setError(""); setMessage("");
    try { await task(); } catch(e) { setError((e as Error).message); } finally { setBusy(""); }
  }
  function select(next?:Item) {
    setItem(next); setDirty(false); markDirty(false);
  }
  async function refresh(id?:string) {
    const result = await api<Dataset>();
    setData(result); select(result.items.find(s => s.id === id) ?? result.items[0]);
  }
  useEffect(() => { void action("读取标注", () => refresh()); }, []);
  function edit(delta:Partial<Item>) { if (item) { setItem({...item,...delta}); setDirty(true); markDirty(true); } }
  const persist = (s: Item) => api("/"+s.id,"PUT",{split:s.split,strokes:s.strokes,digest:s.digest,revision:s.revision});
  const version = data?.history.find(v => v.version === selected) ?? data?.history[0];
  const flagged = data?.items.filter(s => quality[s.id]?.flags.length) ?? [];
  const review = item && quality[item.id];
  return <main className="df-wrap">
    <div className="df-row df-head"><h2>胶路与缺陷</h2>
      <button className={"lens-button"+(page === "editor"?" primary":"")} onClick={() => setPage("editor")}>标注与清洗</button>
      <button className={"lens-button"+(page === "experiment"?" primary":"")} disabled={dirty || !!busy} onClick={() => setPage("experiment")}>训练与评估</button>
      <span>{data?.shared ? "共享目录已接入" : "本地样本"} · 仅用于实验，不参与产线分流</span>
      <button className="lens-button" disabled={dirty || !!busy} onClick={() => void action("刷新",async () => { await refresh(item?.id); setQuality({}); setSuspects(false); })}>刷新</button>
    </div>
    {busy && <p role="status">{busy}中…</p>}{message && <p role="status">{message}</p>}{error && <p role="alert">{error}</p>}
    {data && page === "editor" && <div className="df-layout">
      <section className="lens-panel df-list">
        <div className="df-row"><h3>样本 · {data.items.length}</h3>
          <button className="lens-button" disabled={!!busy || !item} onClick={() => void action("批量检查",async () => {
            const q = await api<Quality>("/scan","POST"); setQuality(q); setMessage("筛查完成，疑似模糊、曝光异常和近似图请人工复核。");
          })}>批量筛查</button></div>
        {Object.keys(quality).length > 0 && <><label><input type="checkbox" checked={suspects} onChange={e => setSuspects(e.target.checked)} /> 仅疑似异常 · {flagged.length}</label>
          <button className="lens-button" disabled={dirty || !!busy || !flagged.some(s => s.split!=="exclude")} onClick={() => {
            if(confirm("从本次实验排除筛查标记的样本？原图和笔迹保留。")) void action("排除异常样本", async () => {
              try { for(const s of flagged) if(s.split !== "exclude") await persist({...s,split:"exclude"}); }
              finally { await refresh(item?.id); }
            });
          }}>批量排除异常</button></>}
        {(suspects ? flagged : data.items).map(s => <button key={s.id} className="df-sample" aria-pressed={s.id===item?.id}
          disabled={!!busy} onClick={() => { if (s.id !== item?.id && (!dirty || confirm("放弃未保存的笔迹和分组？"))) select(s); }}>
          <img loading="lazy" src={imageUrl(s.id,true)} alt="" /><span>{s.name}<small>{s.revision ? groups[s.split] : "待标注"} · {s.strokes.length} 笔</small>
            <small>{quality[s.id]?.flags.join(" / ")}</small></span></button>)}
        <a className="lens-button" href="#annotate?view=capture">采集或导入图片</a>
      </section>
      {item ? <fieldset className="lens-panel df-editor" disabled={!!busy}>
        <div className="df-row"><h3>{item.name}</h3><span>{dirty ? "未保存" : "版本 "+item.revision}</span>
          <label>样本用途 <select value={item.split} onChange={e => edit({split:e.target.value as Split})}>
            {Object.entries(groups).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <button className="lens-button primary" disabled={!dirty} onClick={() => void action("保存",async () => {
            await persist(item); await refresh(item.id); setMessage("标注和分组已保存。");
          })}>保存标注</button>
          <button className="lens-button" disabled={!dirty} onClick={() => select(data.items.find(s => s.id === item.id))}>还原</button>
        </div>
        <p>涂满全部可见正常胶路及异常区域，未涂处计为背景。将不同图片分别设为训练和验证，保存后进入训练与评估。</p>
        {review && <p>清晰度 {review.sharpness} · 高亮 {review.bright}% · 暗部 {review.dark}%　{review.flags.join(" / ") || "未发现筛查异常"}</p>}
        <Paint key={item.id} item={item} data={data} update={strokes => edit({strokes})} />
      </fieldset> : <div className="lens-state">请先到图像采集页面添加照片。</div>}
    </div>}
    {data && page === "experiment" && <>
      <section className="lens-panel df-eval"><h3>OpenCV 随机森林 · 像素分割</h3>
        <div className="df-row">{Object.entries(groups).map(([k,v]) => <span key={k}>{v} {data.items.filter(s => s.split===k).length} 张</span>)}
          <label>树数量 {trees} <input type="range" min={4} max={64} step={4} value={trees} onChange={e => setTrees(+e.target.value)}/></label>
          <label>最大深度 {depth} <input type="range" min={3} max={18} value={depth} onChange={e => setDepth(+e.target.value)}/></label>
          <button className="lens-button primary" disabled={!!busy} onClick={() => void action("训练并验证",async () => {
            const r=await api<{version:string}>("/train","POST",{trees,depth,snapshot:data.snapshot}); await refresh(item?.id); setSelected(r.version);
          })}>训练并验证</button></div>
        <p>每组至少一张，训练集需要缺陷区域。长边最多 640 px，使用颜色、邻域亮度和位置特征。建议使用同一视角下的不同工件。</p>
        {version && <label>历史模型 <select value={version.version} onChange={e => setSelected(e.target.value)}>
          {data.history.map(v => <option key={v.version} value={v.version}>{versionLabel(v)}</option>)}</select></label>}
      </section>
      {version && <Evaluation key={version.version} data={data} version={version} />}
    </>}
  </main>;
}
