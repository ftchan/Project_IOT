import { Aperture, ArrowLeft, ArrowRight, Check, ChevronLeft, ChevronRight, Maximize, Minimize, Pause, Play, RotateCcw, X } from "lucide-react";
import { domAnimation, LazyMotion, useReducedMotion } from "motion/react";
import * as m from "motion/react-m";
import { useEffect, useRef, useState } from "react";
import { imageUrl, sampleUrl, type Marks, type Replay } from "./api";
import "./training-replay.css";

export type ReplaySession = {
  action: "train" | "demo" | "replay";
  version?: number;
  trainingMs?: number;
  replay?: Replay;
  error?: string;
};

const lids = ["blue", "green"] as const;
const labels = { board: "板框", blue: "蓝色电容", green: "绿色电容" };
const last = 4;
const interval = 6000;

function Outline({ marks, unit, dashed, animate }: {
  marks: Marks; unit: number; dashed?: boolean; animate?: boolean;
}) {
  const draw = animate ? { pathLength: 0 } : false;
  return <g fill="none" stroke={dashed ? "var(--lr-gold)" : "var(--lr-mint)"}
    strokeWidth={unit * 3} strokeDasharray={dashed ? [unit * 8, unit * 6].join(" ") : undefined}>
    {marks.board && <>
      <m.path d={"M" + marks.board.join(" L") + " Z"} initial={draw} animate={animate ? { pathLength: 1 } : undefined}
        transition={{ duration: .8 }} />
      {marks.board.map(([x, y], i) => <circle key={i} cx={x} cy={y} r={unit * 5} fill="var(--canvas)" />)}
    </>}
    {lids.map((key, i) => {
      const lid = marks[key];
      return lid && <g key={key} transform={`translate(${lid.x} ${lid.y})`}>
        <m.circle r={lid.r} initial={draw} animate={animate ? { pathLength: 1 } : undefined}
          transition={{ delay: .5 + i * .25, duration: .6 }} />
        <path d={`M${-unit * 9} 0 H${unit * 9} M0 ${-unit * 9} V${unit * 9}`} strokeDasharray="none" />
      </g>;
    })}
  </g>;
}

function BoardView({ data, step, index, demo, reduced }: {
  data: Replay; step: number; index: number; demo: boolean; reduced: boolean;
}) {
  const [original, setOriginal] = useState(false);
  const [selectedLayer, setSelectedLayer] = useState<number>();
  const [showTruth, setShowTruth] = useState(reduced);
  useEffect(() => {
    if (step !== last || reduced) return;
    const timer = window.setTimeout(() => setShowTruth(true), 2400);
    return () => window.clearTimeout(timer);
  }, [step, reduced]);
  const layer = selectedLayer ?? (showTruth ? 0 : 1);
  const [failed, setFailed] = useState(false);
  const { sample, result } = data.checks[index];
  const source = step === last ? sample : data.first;
  const aligned = step > 0 && step < last && !original;
  const { width, height } = aligned ? data : source;
  const src = aligned ? "data:image/jpeg;base64," + data.aligned
    : demo ? sampleUrl(step === last ? "after" : "before") : imageUrl(source.id);
  const caption = ["人工标注", original ? "原始照片" : "四角对齐", "板面特征点", "顶盖参考位置",
    data.validation ? "验证照片" : "训练原图"][step];
  const unit = Math.max(width, height) / 800;

  return <div className="lr-media">
    <div className="lr-caption"><b>{caption}</b><span>{source.name}</span></div>
    <div className="lr-image">
      {failed ? <p role="alert">图片加载失败，请刷新样本库后重试。</p> :
        <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={caption + " · " + source.name}>
          <image width={width} height={height} href={src} onError={() => setFailed(true)} />
          {(step === 0 || original) && <g className="lr-ink">
            {source.marks.board && <path d={`M0 0 H${width} V${height} H0 Z M${source.marks.board.join(" L")} Z`}
              fillRule="evenodd" fill="var(--canvas)" opacity=".52" />}
            <Outline marks={source.marks} unit={unit} animate={!reduced} />
          </g>}
          {step === 1 && !original && <g stroke="var(--lr-mint)" fill="none">
            <rect width={width} height={height} strokeWidth={5} />
            {[1,2,3].map(i => <path key={i} opacity=".5" strokeWidth={1.2}
              d={`M${width*i/4} 0 V${height} M0 ${height*i/4} H${width}`} />)}
          </g>}
          {step === 2 && <>
            <rect width={width} height={height} fill="var(--canvas)" opacity=".6" />
            <defs><clipPath id="lr-sweep"><m.rect height={height} initial={reduced ? false : { width: 0 }}
              animate={{ width }} transition={{ duration: 2, ease: "linear" }} /></clipPath></defs>
            <path clipPath="url(#lr-sweep)" stroke="var(--lr-mint)" strokeWidth={3.1} strokeLinecap="round"
              d={data.points.map(([x,y]) => `M${x} ${y}h.01`).join("")} />
            {!reduced && <m.rect width={2} height={height} fill="var(--lr-mint)" initial={{ x: 0 }}
              animate={{ x: width, opacity: [1,1,0] }} transition={{ duration: 2, times: [0,.95,1], ease: "linear" }} />}
          </>}
          {step === 3 && <g className="lr-ink">
            <path fillRule="evenodd" fill="var(--canvas)" opacity=".65" d={`M0 0 H${width} V${height} H0 Z ` +
              lids.map(key => {
                const { x, y, r } = data.templates[key];
                return `M${x-r} ${y}a${r} ${r} 0 1 0 ${2*r} 0a${r} ${r} 0 1 0 ${-2*r} 0Z`;
              }).join(" ")} />
            <Outline marks={data.templates} unit={unit} animate={!reduced} />
          </g>}
          {step === last && <g className="lr-ink">
            {layer !== 2 && <Outline marks={result.prediction} unit={unit} animate={!reduced && selectedLayer == null} />}
            {layer !== 1 && <Outline marks={sample.marks} unit={unit} dashed />}
          </g>}
        </svg>}
    </div>
    <div className="lr-legend">
      {step === 0 && <span>人工圈出板框和两颗电容</span>}
      {step === 1 && ["原始照片", "校正后"].map((name,i) => <button key={name} aria-pressed={original === !i}
        onClick={() => { setOriginal(!i); setFailed(false); }}>{name}</button>)}
      {step === 2 && <span>亮点代表模型保留的板面特征</span>}
      {step === 3 && <span>圆圈标出模型学到的顶盖位置</span>}
      {step === last && ["叠加对比", "模型定位", "人工标注"].map((name,i) => <button key={name}
        aria-pressed={layer === i} onClick={() => setSelectedLayer(i)}>{i > 0 && <i data-line={i} />}{name}</button>)}
    </div>
  </div>;
}

function CheckResult({ data, index, select }: { data: Replay; index: number; select(i: number): void }) {
  const { sample, result } = data.checks[index];
  const boards = data.checks.filter(c => c.result.board).length;
  const caps = data.checks.reduce((n,c) => n + Number(c.result.blue) + Number(c.result.green), 0);
  return <>
    <div className="lr-results">
      {(["board", ...lids] as const).map(key => {
        const prediction = result.prediction[key];
        const truth = sample.marks[key];
        const offset = prediction && truth && !Array.isArray(prediction) && !Array.isArray(truth)
          ? Math.hypot(prediction.x - truth.x, prediction.y - truth.y) : null;
        return <div key={key}><span>{labels[key]}</span>
          {offset !== null && <small>圆心偏差 {offset.toFixed(1)} 像素</small>}
          <b className={result[key] ? "lr-hit" : "lr-miss"}>{result[key] ? "通过" : prediction ? "偏差大" : "未找到"}</b>
        </div>;
      })}
    </div>
    {data.validation > 0 && <div className="lr-total">验证通过数 · 板框 {boards}/{data.validation}　电容 {caps}/{data.validation * 2}</div>}
    {data.validation > 1 && <div className="lr-pager">
      <button className="lens-icon" aria-label="上一张验证图" disabled={!index} onClick={() => select(index-1)}><ChevronLeft /></button>
      验证图 {index+1} / {data.validation}
      <button className="lens-icon" aria-label="下一张验证图" disabled={index+1 === data.validation} onClick={() => select(index+1)}><ChevronRight /></button>
    </div>}
  </>;
}

export function TrainingReplay({ session, close }: { session: ReplaySession; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const reduced = !!useReducedMotion();
  const [step, setStep] = useState(0);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(!reduced);
  const [expanded, setExpanded] = useState(false);
  const { replay: data, trainingMs, version, action, error } = session;
  const demo = action === "demo";
  const independent = !!data?.validation;
  const steps = [
    ["人工标注", "先告诉电脑看哪里", "沿电路板标出四个角，再圈出蓝、绿两颗电容的顶盖。电脑就知道要找哪些目标了。"],
    ["校正角度", "把拍斜的板子摆正", "用四个角把不同角度的电路板对齐。这样，同一块芯片在不同照片里就有了统一的位置。"],
    ["提取特征", "记住板上的细节", "电脑记下焊点、文字和芯片边缘附近的纹理。以后再看到这些细节，就能判断整块板的位置。"],
    ["学习电容", "记住两颗电容的样子", "把顶盖调整到相同尺寸，分别生成蓝、绿电容的参考图。识别时，电脑会在圆圈附近寻找相似的顶盖。"],
    independent ? ["新图验证", "换张照片，找得准吗？", "这张照片没有参与训练。把电脑找到的位置和人工标注叠在一起，线条越接近，定位越准。"]
      : ["原图回测", "在原图上再找一次", "只有一张完整照片，暂时只能检查原图。再标注一张不同的照片并重新训练，才能验证新图表现。"],
  ];
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    if (!playing || !data || step === last) return;
    const timer = window.setTimeout(() => setStep(step + 1), interval);
    return () => window.clearTimeout(timer);
  }, [playing, step, data]);

  function go(i: number) {
    setPlaying(false);
    setStep(Math.max(0, Math.min(last, i)));
  }
  function toggle() {
    if (step === last) { setStep(0); setIndex(0); setPlaying(true); }
    else setPlaying(!playing);
  }
  const PlayIcon = step === last ? RotateCcw : playing ? Pause : Play;
  return <dialog className={"lens-dialog lr-dialog" + (expanded ? " lr-expanded" : "")} ref={dialog}
    aria-labelledby="lr-title" onClose={close} onKeyDown={e => {
      if (!data || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        go(step + (e.key === "ArrowRight" ? 1 : -1));
      }
    }}>
    <header>
      <Aperture size={24} /><h2 id="lr-title">{data ? "训练过程回放" : "OpenCV 定位训练"}</h2>
      <span>{demo ? "示例演练 · 不保存" : version ? "版本 " + version : "双电容板"}</span>
      <button className="lens-icon" aria-label={expanded ? "还原窗口" : "放大窗口"} onClick={() => setExpanded(!expanded)}>
        {expanded ? <Minimize size={18} /> : <Maximize size={18} />}</button>
      <button className="lens-icon" aria-label="关闭训练窗口" onClick={() => dialog.current?.close()}><X size={21} /></button>
    </header>
    {!data ? <div className="lr-loading" role={error ? "alert" : "status"}>{error ||
      (action === "replay" ? "正在读取已保存的模型…" : "工作站正在提取板面特征、学习电容并检查定位…")}</div> :
      <LazyMotion features={domAnimation}>
        <nav aria-label="训练步骤">{steps.map(([name], i) => <button key={name} onClick={() => go(i)} aria-label={`第 ${i+1} 步，${name}`}
          aria-current={step === i ? "step" : undefined} data-past={i < step}>
          <b>{i < step ? <Check size={16} /> : i+1}</b>{name}</button>)}</nav>
        <div className="lr-content">
          <BoardView key={step + "-" + index} data={data} step={step} index={index} reduced={reduced} demo={demo} />
          <m.section key={step} initial={reduced ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
            <div aria-live="polite">
              <div className="lr-number">第 {step+1} 步　/　共 {steps.length} 步</div>
              <h3>{steps[step][1]}</h3><p>{steps[step][2]}</p>
            </div>
            {step === 0 && <div className="lr-stats"><div><b>{data.training}</b> 张用来学习</div>
              <div><b>{data.validation}</b> 张留作验证</div></div>}
            {step === 1 && <div className="lr-stats"><div><b>4</b> 个角对齐</div><div><b>1</b> 个统一视角</div></div>}
            {step === 2 && <div className="lr-stats"><div><b>{data.points.length.toLocaleString("zh-CN")}</b> 个板面特征点</div></div>}
            {step === 3 && <div className="lr-templates">{lids.map(key => <figure key={key}>
              <img alt={labels[key] + "顶盖模板"} src={"data:image/png;base64," + data.templates[key].png} />
              <figcaption>{labels[key]}</figcaption></figure>)}</div>}
            {step === last && <CheckResult data={data} index={index} select={setIndex} />}
          </m.section>
        </div>
        <footer>
          <span>OpenCV · 模型 {(data.bytes / 1024).toFixed(1)} KB{trainingMs != null && " · 建模 " + trainingMs + " ms"}</span>
          <button className="lens-button" onClick={() => go(step-1)} disabled={!step}><ArrowLeft size={16} />上一步</button>
          <button className="lens-button primary" onClick={toggle}><PlayIcon size={16} />
            {step === last ? "重新播放" : playing ? "暂停" : "自动播放"}</button>
          {step < last ? <button className="lens-button" onClick={() => go(step+1)}>下一步<ArrowRight size={16} /></button>
            : <button className="lens-button" onClick={() => dialog.current?.close()}>完成<Check size={16} /></button>}
        </footer>
      </LazyMotion>}
  </dialog>;
}
