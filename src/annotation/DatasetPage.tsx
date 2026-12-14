import { ArrowUpRight, Box, Check, ChevronLeft, ChevronRight, Circle, Clapperboard, Download, GitBranch, History, ImagePlus, ListFilter, MonitorPlay, Play, Search, Trash2, VectorPolygon, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import * as api from "./api";
import { TrainingReplay, type ReplaySession } from "./TrainingReplay";
import { LensSelect } from "./LensSelect";
import { ExperimentLab } from "./ExperimentLab";
import "./dataset.css";

const splits = { train: "训练集", validation: "验证集", pending: "待标注" };
const classes = { board: "电路板", blue: "蓝色电容", green: "绿色电容" } as const;
const keys = ["board", "blue", "green"] as const;

type PreviewItem = Pick<api.Sample, "width" | "height" | "name" | "marks"> & ({ id: string } | { url: string });

function Preview({ item, marks = item.marks, large = false }: { item: PreviewItem; marks?: api.Marks; large?: boolean }) {
  const { width, height } = item;
  const points = marks.board ?? [];
  return <div className="ld-preview">
    <img src={"url" in item ? item.url : api.imageUrl(item.id, !large)} alt={item.name} loading="lazy" />
    <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`} fill="none" strokeWidth={width / 160}>
      {points.length === 4 && <polygon points={points.join(" ")} stroke="var(--board)" />}
      {points.map(([x, y], i) => <circle key={i} cx={x} cy={y} r={width / 105} fill="var(--board)" stroke="white" strokeWidth={width / 260} />)}
      {(["blue", "green"] as const).map(key => {
        const lid = marks[key];
        return lid && <circle key={key} cx={lid.x} cy={lid.y} r={lid.r} stroke={`var(--${key})`} />;
      })}
    </svg>
  </div>;
}

function TryPhoto({ version }: { version: number }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [result, setResult] = useState<PreviewItem & { url: string }>();
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const url = result?.url;
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);

  async function run(file: File) {
    dialog.current?.showModal();
    setLoading(true);
    setMessage("");
    setResult(undefined);
    try {
      const prediction = await api.predict(version, file);
      if (dialog.current?.open) setResult({ ...prediction, name: file.name, url: URL.createObjectURL(file) });
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "暂时无法识别照片");
    } finally {
      setLoading(false);
    }
  }

  return <>
    <input ref={picker} type="file" accept="image/jpeg,image/png" hidden onChange={e => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (file) void run(file);
    }} />
    <button className="lens-button" disabled={loading} onClick={() => picker.current?.click()}>
      <ImagePlus size={17} />试识别照片
    </button>
    <dialog ref={dialog} className="lens-dialog ld-dialog" aria-labelledby="ld-trial" onClose={() => setResult(undefined)}>
      <header><h2 id="ld-trial">试识别 · 版本 {version}</h2>
        <button className="lens-icon" aria-label="关闭" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </header>
      <p role="status">{loading ? "正在定位…" : message || "本次照片仅供测试，不会加入样本库。"}</p>
      {result && <section>
        <h3>{result.name}</h3>
        <div>{keys.map(key => <span key={key} className={result.marks[key] ? "ld-good" : "ld-bad"}>
          {classes[key]} {result.marks[key] ? "已定位" : "未找到"}</span>)}</div>
        <Preview item={result} />
      </section>}
    </dialog>
  </>;
}

function ValidationResults({ results, samples }: { results: api.Validation[]; samples: api.Sample[] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button className="ld-link" onClick={() => dialog.current?.showModal()}>查看验证结果 <ArrowUpRight size={16} /></button>
    <dialog ref={dialog} className="lens-dialog ld-dialog" aria-labelledby="ld-results">
      <header><h2 id="ld-results">验证结果</h2>
        <button className="lens-icon" aria-label="关闭" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </header>
      <p>四角误差均不超过图片对角线的 2% 时，板框定位合格。电容的圆心偏差和半径误差分别不超过标注半径的 35% 和 30% 时，顶盖定位合格。</p>
      {results.map(result => {
        const item = samples.find(s => s.id === result.id);
        return <section key={result.id}>
          <h3>{result.name}</h3>
          <div>{keys.map(key => <span key={key} className={result[key] ? "ld-good" : "ld-bad"}>
            {classes[key]} {result[key] ? "通过" : "未通过"}</span>)}</div>
          {item ? <div>
            <figure>人工标注<Preview item={item} large /></figure>
            <figure>模型定位<Preview item={item} marks={result.prediction} large /></figure>
          </div> : <p>原图已移除</p>}
        </section>;
      })}
    </dialog>
  </>;
}

type Props = { data: api.Dataset; update(value: api.Dataset): void; open(id: string): void; experiment?: boolean };

function Sharing({ sharing }: { sharing: api.Dataset["sharing"] }) {
  if (sharing?.error) return <p className="ld-error" role="alert">Git 共享异常。{sharing.error} 请修复后刷新页面。当前显示工作站数据。</p>;
  return <div className="ld-sharing" role="status">
    <GitBranch size={16} aria-hidden="true" />
    {sharing?.enabled
      ? <span>原图、标注和训练记录自动写入 {sharing.custom ? <>自定义目录 <code>IOT_VISION_TRAINING_DIR</code></> : <code>shared/vision-training/</code>}。用 Git 提交并推送此目录后，其他电脑拉取并启动项目即可加载。</span>
      : <span>Git 共享未启用，训练数据仅保存在工作站主机。</span>}
  </div>;
}

const versionLabel = (version: number) => "版本 " + String(version).padStart(2, "0");
const localTime = (created: string) => new Date(created).toLocaleString("zh-CN", { hour12: false });

function TrainingHistory({ records, active, current, select }: {
  records: api.TrainingRecord[];
  active: number | null;
  current?: number;
  select(version: number): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button type="button" className="lens-button ld-history-button" aria-haspopup="dialog"
      disabled={!records.length} onClick={() => dialog.current?.showModal()}>
      <History size={16} />训练历史 {records.length}
    </button>
    <dialog ref={dialog} className="lens-dialog ld-history" aria-labelledby="ld-history-title">
      <header>
        <h2 id="ld-history-title">训练历史</h2>
        <button className="lens-icon" aria-label="关闭" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </header>
      <p>选择版本查看详情和试识别照片。只有与当前标注一致的版本才能应用到工作站。</p>
      {records.map(record => <button className="ld-record" key={record.version}
        aria-current={current === record.version ? "true" : undefined}
        onClick={() => { select(record.version); dialog.current?.close(); }}>
        <span>
          <b>{versionLabel(record.version)}</b>
          {record.version === active && <small className="ld-good">已启用</small>}
          {record.stale && <small>标注已变更</small>}
          <time dateTime={record.created}>{localTime(record.created)}</time>
        </span>
        <span>{record.experiment && "实验 · "}训练 {record.training} 张 · 验证 {record.validation} 张
          <small>{record.validation
            ? `板框命中 ${record.boards}/${record.validation} · 电容命中 ${record.capacitors}/${2 * record.validation}`
            : "暂无独立验证结果"}</small>
        </span>
        <ChevronRight size={17} aria-hidden="true" />
      </button>)}
    </dialog>
  </>;
}

export default function DatasetPage({ data, update, open, experiment = false }: Props) {
  const { samples, active, history = [] } = data;
  const [version, setVersion] = useState<number>();
  const older = version && version !== data.model?.version ? history.find(item => item.version === version) : undefined;
  const model = older ?? data.model;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [session, setSession] = useState<ReplaySession>();
  const total = samples.length;
  const training = samples.filter(item => item.split === "train").length;
  const validation = samples.filter(item => item.split === "validation").length;
  const ready = training + validation;
  const percent = total ? Math.round(ready / total * 100) : 0;
  const filtered = samples.filter(s => (filter === "all" || (s.split ?? "pending") === filter)
    && s.name.toLowerCase().includes(query.trim().toLowerCase()));
  const count = Math.max(1, Math.ceil(filtered.length / 6));
  const current = Math.min(count - 1, page);
  const results = older ? [] : data.model?.results ?? [];
  const checked = older ? older.validation : results.length;
  const boards = older ? older.boards : results.filter(r => r.board).length;
  const capacitors = older ? older.capacitors : results.reduce((n, r) => n + Number(r.blue) + Number(r.green), 0);
  const preview = model && !model.stale ? samples.find(item => item.id === results[0]?.id) : undefined;
  const deployed = model && active === model.version;

  async function visualize(action: ReplaySession["action"]) {
    if (busy) return;
    setBusy(action === "train" ? "训练中…" : "准备回放…");
    setError("");
    let version = action === "replay" ? model?.version : undefined;
    let trainingMs = action === "replay" ? model?.experiment?.trainingMs ?? (!older ? data.trainingMs : undefined) : undefined;
    setSession({ action, version });
    try {
      if (action === "train") {
        const fresh = await api.train();
        update(fresh);
        setVersion(undefined);
        version = fresh.model?.version;
        trainingMs = fresh.trainingMs;
      }
      if (action !== "demo" && !version) throw new Error("找不到训练版本，请刷新后重试。");
      const replay = version ? await api.replay(version) : await api.demo();
      setSession(current => current && { action, version, replay, trainingMs: replay.trainingMs ?? trainingMs });
    } catch (e) {
      const message = (version ? "版本 " + version + " 回放失败。" : "") +
        (e instanceof Error ? e.message : "操作失败，请重试。");
      setError(message);
      setSession(current => current && { ...current, error: message });
    } finally {
      setBusy("");
    }
  }

  async function perform(action: string, run: () => Promise<api.Dataset>) {
    if (busy) return;
    setBusy(action);
    setError("");
    try {
      const fresh = await run();
      if (fresh.model?.version !== data.model?.version) setVersion(undefined);
      update(fresh);
    }
    catch (e) { setError(e instanceof Error ? e.message : "操作失败，请重试。"); }
    finally { setBusy(""); }
  }

  return <div className="ld-page"><div className="ld-content">
    {session && <TrainingReplay session={session} close={() => setSession(undefined)} />}
    <div className="ld-head">
      <h1>双电容板定位</h1><span className="ld-count">{total} 张图像</span>
      <nav className="lx-switch" aria-label="训练模式">
        <a href="#annotate?view=dataset" aria-current={!experiment ? "page" : undefined}>快速训练</a>
        <a href="#annotate?view=dataset&mode=experiment" aria-current={experiment ? "page" : undefined}>实验训练</a>
      </nav>
      {!experiment && <div className="ld-actions">
        {total > 0 && <a href={api.exportUrl} className="lens-button" download><Download size={17} />导出标注</a>}
        <button className="lens-button" disabled={!!busy} onClick={() => visualize("demo")}>
          <Clapperboard size={17} />示例演练</button>
        <button className="lens-button primary" disabled={!training || !!busy} onClick={() => visualize("train")}>
          <Play size={16} fill="currentColor" />{busy === "训练中…" ? busy : "开始训练"}</button>
      </div>}
    </div>
    {experiment ? <ExperimentLab data={data} update={fresh => { setVersion(undefined); update(fresh); }} open={open} /> : <>
    <Sharing sharing={data.sharing} />
    {error && <p className="ld-error" role="alert">{error}</p>}
    <section className="lens-panel ld-summary" aria-label="样本统计">
      <div>
        <h3>标注进度</h3>
        <div className="ld-line"><strong>{ready} / {total}</strong>
          <div className="ld-track"><i style={{ width: percent + "%" }} /></div>{percent}%</div>
        <p>待标注 {total - ready} 张</p>
      </div>
      <div>
        <h3>数据划分</h3>
        <div className="ld-line">
          <div className={"ld-track" + (ready ? " has-data" : "")}>
            <i style={{ width: (ready ? training / ready * 100 : 0) + "%" }} />
          </div>
        </div>
        <div className="ld-labels"><span><i />训练集 {training}</span><span><i />验证集 {validation}</span></div>
      </div>
      <div>
        <h3>标注对象</h3>
        <div className="ld-labels">{keys.map(key => {
          const Icon = key === "board" ? VectorPolygon : Circle;
          return <span key={key}><Icon size={18} color={`var(--${key})`} />{classes[key]} {samples.filter(
            item => key === "board" ? item.marks.board?.length === 4 : item.marks[key]).length}</span>;
        })}</div>
      </div>
    </section>
    <div className="ld-panels">
      <section className="lens-panel ld-gallery">
        <header>
          <h2>样本库</h2>
          <label><Search size={16} /><input type="search" aria-label="搜索文件名" placeholder="搜索文件名" value={query}
            onChange={e => { setQuery(e.target.value); setPage(0); }} /></label>
          <LensSelect label="标注状态" value={filter} icon={ListFilter} onChange={v => { setFilter(v); setPage(0); }}
            options={Object.entries({ all: "全部状态", ...splits }).map(([value, label]) => ({ value, label }))} />
          <a className="lens-icon" aria-label="添加照片" title="添加照片" href="#annotate?view=capture"><ImagePlus size={19} /></a>
        </header>
        {filtered.length ? <div className="ld-grid">
          {filtered.slice(current * 6, current * 6 + 6).map(item =>
            <article key={item.id}>
              <button className="ld-photo" onClick={() => open(item.id)} title={"标注 " + item.name}>
                <Preview item={item} />
                <span><b>{item.name}</b><small data-split={item.split}>{splits[item.split ?? "pending"]}</small></span>
              </button>
              <button className="lens-icon ld-trash" aria-label={"删除 " + item.name} disabled={!!busy}
                onClick={() => {
                  if (window.confirm("从样本库永久删除「" + item.name + "」及其标注？已启用的定位模型会保留。")) {
                    void perform("正在删除…", () => api.remove(item));
                  }
                }}><Trash2 size={16} /></button>
            </article>)}
        </div> : <div className="ld-empty">
          {total ? "没有符合条件的图片" : <><ImagePlus size={36} /><h3>还没有保存的样本</h3>
            <p>可上传照片、从相机采集，或到标注工作台保存内置示例。</p>
            <a className="lens-button primary" href="#annotate?view=capture">添加照片</a></>}
        </div>}
        {count > 1 && <footer>
          <button className="lens-button" aria-label="上一页" disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft size={16} /></button>
          第 {current + 1} / {count} 页
          <button className="lens-button" aria-label="下一页" disabled={current === count - 1} onClick={() => setPage(current + 1)}><ChevronRight size={16} /></button>
        </footer>}
      </section>
      <section className="lens-panel ld-model">
        <header><Box size={22} /><h2>识别模型</h2>
          <TrainingHistory active={active} records={history} current={model?.version} select={setVersion} />
        </header>
        <div className="ld-model-body">
          {model ? <>
            <div className="ld-line"><strong>{versionLabel(model.version)}</strong>
              <span className="ld-good"><Check size={15} />{deployed ? "已启用" : "已训练"}</span>
              {older && <button className="ld-link" onClick={() => setVersion(undefined)}>返回最新版本</button>}</div>
            <p>{model.experiment && "实验训练 · "}训练集 {model.training} 张 · {localTime(model.created)}</p>
            {model.stale && <p className="ld-warning">标注数据已变更，重新训练可更新模型和验证结果。</p>}
            {!model.stale && <button className="lens-button ld-replay-button" disabled={!!busy} onClick={() => visualize("replay")}>
              <MonitorPlay size={18} />回放训练过程</button>}
            {preview && <Preview item={preview} marks={results[0].prediction} />}
            {checked ? <>
              <div className="ld-metrics">
                <div>电路板定位<strong>{boards} / {checked}</strong></div>
                <div>电容定位<strong>{capacitors} / {checked * 2}</strong></div>
              </div>
              {!older && !model.stale && <ValidationResults results={results} samples={samples} />}
            </> : <p>本次训练暂无独立验证结果。</p>}
          </> : <>
            <h3>尚未训练</h3>
            <p>至少完整标注一张照片后即可训练。模型会从图中学习板面特征和两颗电容的顶盖外观。</p>
            <p>有两张以上完整样本时，最后约 20% 留作验证。建议选用不同角度和光照下的图像。</p>
          </>}
          <div className="ld-deploy">
            <p>{active ? "工作站正在使用版本 " + active : "工作站正在使用内置定位"}。切换仅影响定位预览和预标注。</p>
            {model && <TryPhoto key={model.version} version={model.version} />}
            {model && !deployed && <button className="lens-button" disabled={!!busy || model.stale}
              onClick={() => perform("应用中…", () => api.activate(model.version))}>应用到工作站</button>}
            {!!active && <button className="lens-button" disabled={!!busy}
              onClick={() => perform("恢复中…", () => api.activate(null))}>恢复内置定位</button>}
          </div>
        </div>
      </section>
    </div>
    </>}
  </div></div>;
}
