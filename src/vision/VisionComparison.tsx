import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Input } from "@/components/ui/input";
import { Button, Notice, Panel, ResultBadge } from "../ui/common";
import { LabPage } from "../ui/LabPage";
import { labRequest } from "./labRequest";
import { visionApi, type PhotoComparison, type SegmentationParameter, type VisionSessionSummary } from "./api";
import { LensCorrectionOption, useLensCorrection } from "./LensCorrection";
import "./vision.css";

const names = { minSaturation: "饱和度下限", minRedDifference: "红色分量差下限" };
const percent = (value: number) => (100 * value).toFixed(1) + "%";

function correspondence(bits: string, pixels: Uint8ClampedArray) {
  const packed = atob(bits);
  let intersection = 0;
  let union = 0;
  for (let i = 0; i < pixels.length / 4; i++) {
    const predicted = Boolean(packed.charCodeAt(i >> 3) & (128 >> (i % 8)));
    const actual = pixels[4 * i + 3] >= 128;
    if (actual || predicted) union++;
    if (actual && predicted) intersection++;
  }
  return union ? intersection / union : 1;
}

function Results({ result }: { result: PhotoComparison }) {
  const [saved, setSaved] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  async function saveTrial() {
    const original = result.recipe;
    const keys = ["minSaturation", "minRedDifference", "minCoveragePct", "maxGapPx", "minWidthPx",
      "maxWidthPx", "maxWidthSpreadPx", "maxOutsidePixels", "imageQuality"];
    const settings = Object.fromEntries(Object.entries(original).filter(([k]) => keys.includes(k)));
    settings[result.parameter] = result.trials[1].value;
    setSaving(true); setProblem("");
    try {
      const record = await labRequest<{version:number}>("lab/profiles","POST",{
        board:"targets" in original ? "capacitors" : "u6", name:(original.name.slice(0,52)+" · "+names[result.parameter]+" "+result.trials[1].value), settings });
      setSaved(record.version);
    } catch(e) { setProblem((e as Error).message); } finally { setSaving(false); }
  }
  const canvas = useRef<HTMLCanvasElement>(null);
  const last = useRef<[number, number] | null>(null);
  const [brush, setBrush] = useState(8);
  const [erase, setErase] = useState(false);
  const [confirmed, setConfirmed] = useState<ImageData | null>(null);
  const [, , width, height] = result.crop;
  const scores = confirmed ? result.trials.map(t => correspondence(t.maskBits, confirmed.data)) : null;

  function stroke(event: PointerEvent<HTMLCanvasElement>, start: boolean) {
    if (!start && !last.current) return;
    const element = event.currentTarget;
    const ctx = element.getContext("2d");
    if (!ctx) return;
    if (start) {
      element.setPointerCapture(event.pointerId);
      setConfirmed(null);
    }
    const rect = element.getBoundingClientRect();
    const point: [number, number] = [(event.clientX - rect.left) * width / rect.width, (event.clientY - rect.top) * height / rect.height];
    const from = last.current ?? point;
    ctx.globalCompositeOperation = erase ? "destination-out" : "source-over";
    ctx.lineWidth = brush;
    ctx.fillStyle = ctx.strokeStyle = getComputedStyle(element).getPropertyValue("--iot-color-accent").trim();
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(...from);
    ctx.lineTo(...point);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(...point, brush / 2, 0, 2 * Math.PI);
    ctx.fill();
    last.current = point;
  }

  function exportReport() {
    const report = {
      imageSha256: result.imageSha256, recipe: result.recipe, parameter: result.parameter, rectifiedCropPx: result.crop,
      lensCalibration: result.lensCalibration,
      trials: result.trials.map(({ value, status, reason, glue, regions }, i) =>
        ({ value, status, reason, glue, regions, manualIoU: scores?.[i] ?? null })),
      manualMask: confirmed ? canvas.current?.toDataURL("image/png") : null,
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "glue-comparison-" + result.imageSha256.slice(0, 12) + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <>
    <Panel className="comparison-panel">
      <h2>同图检测结果</h2>
      <p>{result.recipe.name} · v{result.recipe.revision} · 原图 SHA-256 {result.imageSha256.slice(0, 12)}</p>
      {result.lensCalibration && <p>已去畸变 · {result.lensCalibration.name}</p>}
      <div className="comparison-images">
        <figure><img src={result.original} alt="本次实验原图" /><figcaption>涂胶后原图</figcaption></figure>
        {result.trials.map((trial, i) => <figure key={i}>
          <img src={trial.overlay} alt={i ? "调整后胶路分割" : "原配方胶路分割"} />
          <figcaption><strong>{i ? "调整后" : "原配方"}</strong> · {names[result.parameter]} {trial.value} <ResultBadge result={trial.status} /></figcaption>
          <dl className="vision-metrics">
            <div><dt>覆盖率</dt><dd>{trial.glue.coveragePct}%</dd></div>
            <div><dt>中位胶宽</dt><dd>{trial.glue.widthMedianPx ?? "—"} px</dd></div>
            <div><dt>最长疑似缺口</dt><dd>{trial.glue.longestGapPx ?? "—"} px</dd></div>
            {trial.regions?.map(region => <div key={region.id}>
              <dt>{region.label}</dt><dd>{region.glue.coveragePct}% <ResultBadge result={region.status} /></dd>
            </div>)}
            <div><dt>与人工标注交并比</dt><dd>{scores ? percent(scores[i]) : "待标注"}</dd></div>
          </dl>
        </figure>)}
      </div>
      <div className="comparison-controls">
        <Button onClick={exportReport}>导出本次对照</Button>
        {saved ? <a href={"#developer?tool=profiles&version="+saved}>查看实验配方 V{saved}</a>
          : <Button tone="accent" disabled={saving} onClick={() => void saveTrial()}>保存调整后的实验配方</Button>}
      </div>
      {problem && <Notice>{problem}</Notice>}
    </Panel>
    <Panel className="comparison-panel">
      <h2>人工标注</h2>
      <p>在校正图中涂出全部可见红胶。确认后计算两组分割结果与人工标注的交并比（IoU）。</p>
      <div className="comparison-paint" style={{ aspectRatio: width + " / " + height }}>
        <img src={result.rectified} alt="目标胶路校正图" />
        <canvas ref={canvas} width={width} height={height} aria-label="描绘人工胶路"
          onPointerDown={event => stroke(event, true)} onPointerMove={event => stroke(event, false)}
          onLostPointerCapture={() => { last.current = null; }} onPointerUp={() => { last.current = null; }} />
      </div>
      <div className="comparison-controls">
        <label>笔宽 {brush} px <input aria-label="标注笔宽" type="range" min={1} max={32} value={brush} onChange={e => setBrush(Number(e.target.value))} /></label>
        <Button aria-pressed={erase} onClick={() => setErase(!erase)}>{erase ? "切换为画笔" : "切换为橡皮"}</Button>
        <Button onClick={() => { canvas.current?.getContext("2d")?.clearRect(0, 0, width, height); setConfirmed(null); }}>清空标注</Button>
        <Button tone="accent" onClick={() => setConfirmed(canvas.current?.getContext("2d")?.getImageData(0, 0, width, height) ?? null)}>确认人工标注</Button>
      </div>
      <small>若整块区域确实无胶，可直接确认空标注。</small>
    </Panel>
  </>;
}

export default function VisionComparison() {
  const [source, setSource] = useState("sample");
  const lensCorrection = useLensCorrection(source === "upload");
  const [parameter, setParameter] = useState<SegmentationParameter>("minSaturation");
  const [value, setValue] = useState("110");
  const [record, setRecord] = useState("");
  const [records, setRecords] = useState<VisionSessionSummary[]>([]);
  const [file, setFile] = useState<File>();
  const [result, setResult] = useState<PhotoComparison>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (source !== "record") return;
    const abort = new AbortController();
    void visionApi.list(abort.signal).then(data => setRecords(data.sessions.filter(item => item.result)))
      .catch(err => { if (!abort.signal.aborted) setError(err.message); });
    return () => abort.abort();
  }, [source]);
  async function compare() {
    setBusy(true);
    setError("");
    const params = new URLSearchParams({ source, parameter, candidate: value });
    if (source === "record") params.set("inspectionId", record);
    if (source === "upload" && lensCorrection.apply) params.set("applyLens", "true");
    try {
      setResult(await visionApi.compare(params, source === "upload" ? file : undefined));
    } catch (err) {
      setError(err instanceof Error ? err.message : "检测失败");
    } finally { setBusy(false); }
  }
  return <LabPage tool="comparison">
    <Panel className="comparison-panel"><form className="comparison-controls" onSubmit={e => { e.preventDefault(); void compare(); }}>
      <fieldset disabled={busy} className="comparison-controls">
        <label>原图来源<select value={source} onChange={e => { setSource(e.target.value); setResult(undefined); setError(""); }}>
          <option value="sample">内置 U6 样图</option><option value="upload">上传实板照片</option><option value="record">质检历史原图</option></select></label>
        {source === "upload" && <label>涂胶后原图<Input type="file" accept="image/png,image/jpeg" required onChange={e => { setFile(e.target.files?.[0]); setResult(undefined); }} /></label>}
        {source === "upload" && <LensCorrectionOption correction={lensCorrection} disabled={busy} />}
        {source === "record" && <label>质检记录<select required value={record} onChange={e => { setRecord(e.target.value); setResult(undefined); }}>
          <option value="">选择工件记录</option>{records.map(row => <option key={row.id} value={row.id}>{row.workpiece} · {row.id}</option>)}</select></label>}
        <label>调整参数<select value={parameter} onChange={e => setParameter(e.target.value as SegmentationParameter)}>
          {Object.entries(names).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
        <label>调整后数值<Input type="number" min={0} max={255} step={1} required value={value} onChange={e => setValue(e.target.value)} /></label>
        <Button tone="accent" type="submit" disabled={lensCorrection.loading}>{busy ? "计算中…" : "运行同图对照"}</Button>
      </fieldset>
    </form></Panel>
    {error && <Notice>{error}</Notice>}
    {result && <Results key={result.imageSha256 + result.crop.join("/") + result.parameter + result.trials[1].value} result={result} />}
  </LabPage>;
}
