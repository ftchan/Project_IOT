import { Camera, Layers, RefreshCw, ScanLine, Volume2, X } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button } from "../ui/common";
import { visionApi, type CameraMetadata, type DiagnosticLayer, type ImageDiagnostics } from "./api";
import { useWorkcellCamera } from "./CameraSystem";
import { DiagnosticOverlay, layerRatio, layers } from "./DiagnosticOverlay";
import { PhotoViewer } from "./PhotoPreview";
import "./image-diagnostics.css";

export type DiagnosticFrame = { image: Blob; settings: CameraMetadata };
const autoSpeakKey = "iot.vision.diagnostics.speech";

export async function captureDiagnosticFrame(camera: ReturnType<typeof useWorkcellCamera>): Promise<DiagnosticFrame> {
  const settings: CameraMetadata = {};
  // Browser canvas JPEGs lose EXIF. Sample the track at capture, never after the analysis.
  const track = camera.stream?.getVideoTracks()[0];
  if (track) {
    const { exposureTime, iso } = track.getSettings() as MediaTrackSettings & { exposureTime?: number; iso?: number };
    // MediaTrackSettings uses 100 μs units for exposureTime.
    if (exposureTime && Number.isFinite(exposureTime) && exposureTime > 0) settings.exposureMs = exposureTime / 10;
    if (iso && Number.isFinite(iso) && iso > 0) settings.iso = iso;
  }
  return { image: await camera.snapshot(), settings };
}

function reportText(result: ImageDiagnostics) {
  const focus = result.focus === null ? "清晰度无法判断" : "清晰度" + result.focus + "分";
  const exposure = result.exposure === "正常" ? "曝光正常" : result.exposure;
  return (result.boardCornersPx ? "电路板区域" : "全图") +
    "采集质量" + result.score + "分，" + exposure + "，" + focus + "。" +
    (result.retake ? result.suggestions.join("") + "建议重新采集。" : "画面质量良好。");
}

function HardwareValues({ result, settings }: { result: ImageDiagnostics; settings: CameraMetadata }) {
  const fields = [["exposureMs", "曝光时间", "ms"], ["focalLengthMm", "镜头焦距", "mm"], ["iso", "ISO", ""]] as const;
  return <section className="diagnostic-hardware">
    <h3>相机参数</h3>
    <dl>{fields.map(([key, label, unit]) => {
      const value = result.metadata[key] ?? settings[key];
      return <div key={key}><dt>{label}</dt>
        <dd>{value === undefined ? "未提供" : <>
          {Number(value.toPrecision(5))} {unit} <small>{result.metadata[key] === undefined ? "相机" : "EXIF"}</small>
        </>}</dd></div>;
    })}</dl>
  </section>;
}

function Diagnostics({ result, settings }: { result: ImageDiagnostics; settings: CameraMetadata }) {
  const focus = result.focus === null ? "边缘不足" : result.focus < 40 ? "明显模糊" : result.focus < 65 ? "偏软" : "清晰";
  return <>
    <div className="diagnostic-summary" data-retake={result.retake} role="status">
      <div><strong>{result.score}</strong> / 100</div>
      <div><h3>{result.retake ? "建议重新采集" : "画面质量良好"}</h3>
        <span>{result.boardCornersPx ? "分析范围 · 电路板区域" : "分析范围 · 全图"}</span></div>
    </div>
    {result.retake && <ul className="diagnostic-advice">{result.suggestions.map(text => <li key={text}>{text}</li>)}</ul>}
    <section>
      <h3>画面指标</h3>
      <dl>
        <div><dt>曝光状态</dt><dd>{result.exposure}</dd></div>
        <div><dt>清晰度</dt><dd>{focus}{result.focus !== null && " · " + result.focus + " 分"}</dd></div>
        <div><dt>平均亮度</dt><dd>{result.brightness} / 255</dd></div>
        <div><dt>对比度 <small>灰度标准差</small></dt><dd>{result.contrast}</dd></div>
        <div><dt>光照均匀度 <small>估算</small></dt><dd>{result.uniformity === null ? "样本不足" : result.uniformity + "%"}</dd></div>
        <div><dt>噪声 <small>灰度估算</small></dt><dd>{result.noise ?? "样本不足"}</dd></div>
      </dl>
    </section>
    <HardwareValues result={result} settings={settings} />
    <p className="diagnostic-note">评分仅用于采集调试。画面颜色和纹理会影响估算。</p>
    <details className="diagnostic-note">
      <summary>如何看标注和评分</summary>
      <p>{result.boardCornersPx ? "青色框圈出电路板分析区域。" : "本次分析覆盖整个画面。"}圆环标出每类的一处代表位置，百分比表示该类像素占整个分析区域的比例。反光与过曝可能重叠，比例不能相加。</p>
      <p>清晰度根据边缘估算，无纹理区域不判断模糊。评分综合清晰度、曝光、均匀度、对比度和噪声，单项异常也会提示重拍。</p>
      <p>曝光时间、镜头焦距和 ISO 仅在照片或相机提供读数时显示。</p>
    </details>
  </>;
}

export function ImageDiagnosticsDialog({ initial, trigger, onClose }: {
  initial: DiagnosticFrame; trigger: HTMLButtonElement; onClose(): void;
}) {
  const camera = useWorkcellCamera();
  const [frame, setFrame] = useState(initial);
  const [src, setSrc] = useState("");
  const [result, setResult] = useState<ImageDiagnostics>();
  const [problem, setProblem] = useState("");
  const [retry, setRetry] = useState(0);
  const [capturing, setCapturing] = useState(false);
  const [captureProblem, setCaptureProblem] = useState("");
  const [replay, setReplay] = useState(0);
  const [selected, setSelected] = useState<DiagnosticLayer | "all" | "none">("all");
  const [autoSpeak, setAutoSpeak] = useState(() => {
    try { return localStorage.getItem(autoSpeakKey) !== "false"; } catch { return true; }
  });
  const pending = useRef(false);
  const announce = useEffectEvent((data: ImageDiagnostics) => {
    if (autoSpeak && !pending.current) camera.announceDiagnostics(reportText(data));
  });

  useEffect(() => {
    const url = URL.createObjectURL(frame.image);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [frame]);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(15000);
    setProblem("");
    setResult(undefined);
    void visionApi.diagnose(frame.image, AbortSignal.any([controller.signal, timeout])).then(data => {
      if (controller.signal.aborted) return;
      setResult(data);
      announce(data);
    }).catch(error => {
      if (!controller.signal.aborted) setProblem(timeout.aborted ? "分析超时，请重试。" : error.message || "图像分析失败");
    });
    return () => controller.abort();
  }, [frame, retry]);

  async function retake() {
    if (pending.current) return;
    pending.current = true;
    setCapturing(true);
    setCaptureProblem("");
    try {
      const next = await captureDiagnosticFrame(camera);
      setFrame(next);
      setSelected("all");
    } catch (error) {
      setCaptureProblem(error instanceof Error ? error.message : "重新采集失败，已保留原图。");
    } finally {
      pending.current = false;
      setCapturing(false);
    }
  }

  const overlay = result && selected !== "none"
    ? <DiagnosticOverlay key={selected} result={result} selected={selected} />
    : null;

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent showCloseButton={false} className="diagnostic-dialog" overlayClassName="vision-photo-dialog-overlay"
      aria-describedby={undefined} onOpenAutoFocus={event => event.preventDefault()}
      onCloseAutoFocus={event => { event.preventDefault(); trigger.focus({ preventScroll: true }); }}>
      <header>
        <DialogTitle>图像采集</DialogTitle>
        {result && <span className="ef-field">{result.imageSizePx.join(" × ")} px</span>}
        <Button className="diagnostic-replay" icon={<ScanLine />} disabled={!result || capturing}
          onClick={() => { setSelected("all"); setReplay(value => value + 1); }}>重播标注</Button>
        <Button tone="plain" aria-label="关闭图像采集" icon={<X />} onClick={onClose} />
      </header>
      <div className="diagnostic-layers" role="group" aria-label="诊断图层">
        <Button tone="plain" disabled={!result} aria-pressed={selected === "none"} onClick={() => setSelected("none")}>原图</Button>
        <Button tone="plain" icon={<Layers />} disabled={!result} aria-pressed={selected === "all"} onClick={() => setSelected("all")}>全部标注</Button>
        {layers.map(([key, label]) => <Button tone="plain" key={key} data-layer={key} disabled={!result?.layers[key]}
          aria-pressed={selected === key} onClick={() => setSelected(key)}>{label}
          {result && <span className="ef-field">{layerRatio(result, key)}</span>}
        </Button>)}
      </div>
      <div className="diagnostic-image">
        {src && <PhotoViewer key={src + replay} src={src} alt="当前相机画面" overlay={overlay} onClose={onClose} />}
      </div>
      <aside className="diagnostic-panel" aria-label="图像质量诊断">
        <div className="diagnostic-body">
          <h2>图像质量诊断</h2>
          {result ? <Diagnostics result={result} settings={frame.settings} /> : problem ? <div role="alert">{problem} <Button onClick={() => setRetry(value => value + 1)}
            icon={<RefreshCw />}>重新分析</Button></div> : <p role="status">正在分析采集图像…</p>}
        </div>
        <div className="diagnostic-actions">
          {captureProblem && <p role="alert">{captureProblem}</p>}
          {!camera.canCapture && <p role="status">相机暂不可用，已保留当前画面。</p>}
          <label><input type="checkbox" checked={autoSpeak} onChange={event => {
            setAutoSpeak(event.target.checked);
            try { localStorage.setItem(autoSpeakKey, String(event.target.checked)); } catch { /* Session only. */ }
          }} />小智自动播报</label>
          <div>
            <Button icon={<Volume2 />} disabled={!result || capturing}
              onClick={() => result && camera.announceDiagnostics(reportText(result))}>播报诊断</Button>
            <Button tone="accent" icon={<Camera />} disabled={capturing || !camera.canCapture}
              onClick={() => void retake()}>{capturing ? "采集中…" : "重新采集"}</Button>
          </div>
        </div>
      </aside>
    </DialogContent>
  </Dialog>;
}
