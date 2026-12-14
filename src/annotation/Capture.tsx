import { ArrowRight, Camera, Check, CircleAlert, Download, FileArchive, FlipHorizontal2, ImagePlus, Images, Maximize, Monitor,
  RefreshCw, Square, UploadCloud, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { sampleUrl, type Sample, upload } from "./api";
import { packPhotos, photoLimit, unpackPhotos } from "./captureArchive";
import { LensSelect } from "./LensSelect";
import { useCaptureCamera } from "./useCaptureCamera";
import { photoSize, type PhotoCompression } from "../vision/cameraPhoto";
import { localHost } from "../ui/assistantLan";
import "./capture.css";

type Source = "files" | "camera";
const compressionOptions: { value: string; label: string; settings?: PhotoCompression }[] = [
  { value: "original", label: "不压缩" },
  { value: "light", label: "轻度", settings: { quality: 0.85 } },
  { value: "standard", label: "标准", settings: { quality: 0.82, maxEdge: 1280 } },
  { value: "small", label: "小图", settings: { quality: 0.78, maxEdge: 960 } },
];
const mirrorKey = "annotation.capture.mirrorPreview";
type Shot = {
  file: File; source: Source; url: string; selected: boolean; size: string;
  error?: string; saved?: Sample;
};
type Props = { onImported(samples: Sample[]): void; onDirty(dirty: boolean): void };
const examples = [
  { variant: "before", label: "涂胶前", filename: "pcb-capacitors-before.jpg" },
  { variant: "after", label: "涂胶后", filename: "pcb-capacitors-reference.png" },
] as const;

function reason(error: unknown) {
  return error instanceof Error ? error.message : "无法处理这张照片。";
}

function attachPreview(image: HTMLImageElement | null) {
  // A detached MJPEG image can continue downloading until garbage collection.
  if (image) return () => image.removeAttribute("src");
}

async function prepare(file: File, source: Source): Promise<Shot> {
  if (file.size > photoLimit) throw new Error("照片超过 12 MiB。");
  if (!/^(image\/jpeg|image\/png)$/.test(file.type) && !/\.(jpe?g|png)$/i.test(file.name)) {
    throw new Error("请选择 JPEG 或 PNG 照片。");
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => { throw new Error("无法读取照片。"); });
    const { naturalWidth: width, naturalHeight: height } = image;
    if (Math.min(width, height) < 200) throw new Error("照片短边需至少 200 像素。");
    if (width * height > 24000000) throw new Error("照片不能超过 2400 万像素。");
    return { file, source, url, size: width + " × " + height, selected: true };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

export default function Capture({ onImported, onDirty }: Props) {
  const [source, setSource] = useState<Source>("files");
  const [mirrored, setMirrored] = useState(() => {
    try { return window.localStorage.getItem(mirrorKey) === "true"; } catch { return false; }
  });
  const live = source === "camera";
  const workstation = localHost();
  const cameraAvailable = workstation || !!navigator.mediaDevices?.getUserMedia;
  const { video, devices, deviceId, problem: error, settings, detectConnection: reconnect, select,
    preview, previewFailed, previewToken, photograph, label, subscribers, opening } = useCaptureCamera(live);
  const ready = !!settings;
  const [shots, setShots] = useState<Shot[]>([]);
  const [focusUrl, setFocusUrl] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState("");
  const [compressionMode, setCompressionMode] = useState("original");
  const compression = compressionOptions.find(option => option.value === compressionMode)?.settings;
  const [timed, setTimed] = useState(false);
  const [delay, setDelay] = useState(2);
  const [running, setRunning] = useState(false);
  const [dragging, setDragging] = useState(false);
  const alive = useRef(true);
  const processing = useRef(false);
  const urls = useRef(new Set<string>());
  const fileInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const viewer = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const pending = shots.filter(s => !s.saved);
  const checked = pending.filter(s => s.selected);
  const focus = shots.find(s => s.url === focusUrl) || shots.at(-1);

  useEffect(() => {
    alive.current = true;
    const collection = urls.current;
    return () => {
      alive.current = false;
      collection.forEach(url => URL.revokeObjectURL(url));
      collection.clear();
    };
  }, []);
  useEffect(() => { onDirty(Boolean(pending.length || busy || running)); }, [pending.length, busy, running, onDirty]);
  useEffect(() => {
    if (strip.current) strip.current.scrollLeft = strip.current.scrollWidth;
  }, [shots.length]);

  const add = useCallback((shot: Shot) => {
    if (!alive.current) return URL.revokeObjectURL(shot.url);
    urls.current.add(shot.url);
    setShots(prev => [...prev, shot]);
    setFocusUrl(shot.url);
  }, []);

  async function read(files: File[] | typeof examples[number]) {
    if (processing.current) return;
    processing.current = true;
    setBusy("正在读取照片…");
    setProblem("");
    try {
      let list: File[];
      if (Array.isArray(files)) list = files;
      else {
        const response = await fetch(sampleUrl(files.variant));
        if (!response.ok) throw new Error("无法读取样图，请稍后重试。");
        const blob = await response.blob();
        list = [new File([blob], files.filename, { type: blob.type })];
      }
      const skipped: string[] = [];
      for (const file of list) {
        if (!alive.current) return;
        let photos = [file];
        if (/\.zip$/i.test(file.name) || file.type === "application/zip") {
          setBusy("正在解压…");
          try {
            const batch = await unpackPhotos(file);
            photos = batch.photos;
            if (batch.skipped) skipped.push(file.name + " 中有 " + batch.skipped + " 张重复、过大或格式不支持的照片。");
          } catch (e) { skipped.push(file.name + "：" + reason(e)); continue; }
        }
        for (const [i, photo] of photos.entries()) {
          if (!alive.current) return;
          if (photos.length > 1) setBusy("正在读取 " + (i + 1) + " / " + photos.length);
          try { add(await prepare(photo, "files")); }
          catch (e) { skipped.push(photo.name + "：" + reason(e)); }
        }
      }
      if (skipped.length) setProblem("已跳过：" + skipped[0] + (skipped.length > 1 ? " 另有 " + (skipped.length - 1) + " 项。" : ""));
    } catch (e) { setProblem(reason(e)); }
    finally { processing.current = false; setBusy(""); }
  }

  async function exportZip() {
    if (processing.current || running || !checked.length) return;
    processing.current = true;
    setProblem("");
    setBusy("正在打包…");
    try {
      const blob = await packPhotos(checked.map(shot => shot.file), done => {
        setBusy("正在打包 " + done + " / " + checked.length);
      });
      if (!alive.current) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = "小智AI-本次采集-" + new Date().toISOString().replace(/[-:.TZ]/g, "") + ".zip";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    } catch (e) { setProblem(reason(e)); }
    finally { processing.current = false; setBusy(""); }
  }

  const snap = useCallback(async () => {
    if (processing.current) return;
    processing.current = true;
    setProblem("");
    setBusy("正在采集…");
    try { add(await prepare(await photograph(compression), "camera")); }
    catch (e) { setProblem(reason(e)); setRunning(false); }
    finally { processing.current = false; setBusy(""); }
  }, [photograph, compression]);

  const capture = useCallback(() => {
    if (running) return setRunning(false);
    if (!live || !ready || processing.current) return;
    if (timed) setRunning(true);
    void snap();
  }, [running, live, ready, timed, snap]);

  useEffect(() => {
    if (!running) return;
    if (!live || !ready) { setRunning(false); return; }
    const timer = window.setInterval(snap, delay * 1000);
    function pause() {
      if (document.hidden) {
        setRunning(false);
        setProblem("页面进入后台，已暂停间隔采集。");
      }
    }
    document.addEventListener("visibilitychange", pause);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", pause); };
  }, [running, live, ready, delay, snap]);

  useEffect(() => {
    if (!live || !ready) return;
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.code !== "Space" || event.repeat || event.altKey || event.metaKey || event.ctrlKey) return;
      if ((event.target as Element)?.closest("input, [role=listbox], button, a, [contenteditable]")) return;
      event.preventDefault();
      capture();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [live, ready, capture]);

  function remove(shot: Shot) {
    if (shot.error) setProblem("");
    urls.current.delete(shot.url);
    URL.revokeObjectURL(shot.url);
    setShots(prev => prev.filter(s => s !== shot));
  }

  function finish(list: Shot[]) {
    const remaining = list.filter(s => !s.saved).length;
    if (remaining && !window.confirm("还有 " + remaining + " 张照片尚未导入。放弃这些照片，前往标注？")) return;
    const saved = new Map<string, Sample>();
    for (const shot of list) if (shot.saved) saved.set(shot.saved.id, shot.saved);
    onDirty(false);
    onImported([...saved.values()]);
  }

  async function submit() {
    if (processing.current || !checked.length || running) return;
    processing.current = true;
    setProblem("");
    let list = shots;
    let failures = 0;
    for (const [i, shot] of checked.entries()) {
      setBusy("正在导入 " + (i + 1) + " / " + checked.length);
      let update: Partial<Shot>;
      try { update = { saved: await upload(shot.file, shot.source), selected: false, error: "" }; }
      catch (e) { failures++; update = { error: reason(e) }; }
      if (!alive.current) return;
      list = list.map(s => s === shot ? { ...s, ...update } : s);
      setShots(list);
    }
    processing.current = false;
    setBusy("");
    if (failures) {
      const failed = list.find(s => s.error && s.selected);
      setProblem(failures + " 张导入失败。" + (failed?.error ?? "") + " 可重试或移除失败项。");
    } else if (list.every(s => s.saved)) finish(list);
  }

  function switchSource(next: Source) {
    setRunning(false);
    setSource(next);
    setProblem("");
  }

  function toggleMirror() {
    setMirrored(!mirrored);
    try { window.localStorage.setItem(mirrorKey, String(!mirrored)); } catch { /* Keep the in-page preference. */ }
  }

  return <section className="lc-capture" aria-label="图像采集">
    <div className="lens-panel lc-left">
      <div className="lc-bar">
        {live ? <><Monitor /><h2>实时预览</h2>
          {settings && <span className="lc-online">{subscribers > 1 ? subscribers + " 路共享" :
            previewToken ? "工作站相机" : "浏览器直连"}</span>}
        </> : <><Images /><h2>照片预览</h2><span className="lc-filename">{focus?.file.name}</span></>}
        <span className="lc-meta">{live ? settings && <>{settings.width} × {settings.height}
          {settings.frameRate ? "  ·  采集 " + Math.round(settings.frameRate) + " FPS" : ""}</> : focus?.size}</span>
        {live && <button type="button" className="lens-button lc-mirror" aria-pressed={mirrored}
          onClick={toggleMirror} title="左右翻转实时预览，拍照保留原始方向">
          <FlipHorizontal2 size={17} />镜像预览
        </button>}
        {(live ? settings : focus) && document.fullscreenEnabled &&
          <button className="lens-icon" title="全屏预览" aria-label="全屏预览"
            onClick={() => viewer.current?.requestFullscreen().catch(() => setProblem("无法进入全屏预览。"))}>
            <Maximize size={17} />
          </button>}
      </div>
      <div ref={viewer} className={"lc-viewer" + (dragging ? " is-dragging" : "")} data-mirrored={live && mirrored}
        onDragOver={e => { e.preventDefault(); if (!live && !busy) setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => {
          e.preventDefault();
          setDragging(false);
          if (!live && !busy) void read(Array.from(e.dataTransfer.files));
        }}>
        {live ? <>
          <video ref={video} muted autoPlay playsInline hidden={!!previewToken} />
          {preview && <img ref={attachPreview} key={preview} src={preview} alt="工作站相机实时预览"
            onError={() => previewFailed(preview)} />}
          {settings ? <div className="lc-sight" aria-hidden="true"><i /><i /><i /><i /><span /></div> :
            <div className="lc-message" role="status">
              <Camera size={38} />
              {error || "正在连接相机…"}
              {error && <button className="lens-button" onClick={reconnect}>重新连接</button>}
            </div>}
        </> : <>
          {focus && <img src={focus.url} alt={focus.file.name} />}
          {(!focus || dragging) && <button className="lc-drop" disabled={Boolean(busy)} onClick={() => fileInput.current?.click()}>
            <UploadCloud size={42} />
            <strong>拖放照片或 ZIP 到这里，或点击选择</strong>
            <span>支持 JPEG、PNG 和 ZIP，每张照片不超过 12 MiB</span>
          </button>}
        </>}
      </div>

      <div className="lc-tray">
        <div className="lc-bar">
          <h3>本次采集</h3><span className="lc-count">{shots.length}</span>
          {shots.length > pending.length && <span className="lc-done">已导入 {shots.length - pending.length} 张</span>}
          <label><input type="checkbox" disabled={!pending.length || !!busy} checked={!!pending.length && checked.length === pending.length}
            onChange={e => setShots(shots.map(s => s.saved ? s : { ...s, selected: e.target.checked }))} /> 全选</label>
          <input ref={zipInput} type="file" accept=".zip,application/zip" hidden
            onChange={e => { void read(Array.from(e.target.files || [])); e.target.value = ""; }} />
          <button className="lens-button" disabled={!!busy || running} title="读取 ZIP 中的 JPEG 和 PNG 照片"
            onClick={() => zipInput.current?.click()}><FileArchive size={16} />导入 ZIP</button>
          <button className="lens-button" disabled={!checked.length || !!busy || running}
            title="按采集时的画质打包勾选的照片，不再压缩" onClick={exportZip}><Download size={16} />导出 ZIP</button>
        </div>
        <div className="lc-strip" ref={strip}>
          {!shots.length && <span>添加照片或拍摄画面后，在这里选择要标注的图像。</span>}
          {shots.map(shot => <div className="lc-shot" key={shot.url} title={shot.error || shot.file.name}>
            <button type="button" data-active={!live && focus === shot}
              aria-label={"预览 " + shot.file.name} disabled={!!busy || running}
              onClick={() => { setFocusUrl(shot.url); if (live) switchSource("files"); }}>
              <img src={shot.url} alt="" loading="lazy" />
              <span>{shot.file.name}</span>
            </button>
            {shot.saved ? <Check aria-label="已导入" className="lc-check" size={19} /> : <>
              <input type="checkbox" checked={shot.selected} disabled={!!busy}
                aria-label={"选择 " + shot.file.name}
                onChange={() => setShots(shots.map(s => s === shot ? { ...s, selected: !s.selected } : s))} />
              <button className="lc-remove" disabled={!!busy} title="移除" aria-label={"移除 " + shot.file.name}
                onClick={() => remove(shot)}><X size={14} /></button>
              {shot.error && <span className="lc-error">导入失败</span>}
            </>}
          </div>)}
        </div>
      </div>
    </div>

    <aside className="lens-panel lc-side">
      <section>
        <h2>图像来源</h2>
        <div className="lc-switch">
          <button aria-pressed={!live} disabled={!!busy} onClick={() => switchSource("files")}><ImagePlus size={19} />上传照片</button>
          <button aria-pressed={live} disabled={!!busy || !cameraAvailable} onClick={() => switchSource("camera")}><Camera size={19} />实时相机</button>
        </div>
        {!cameraAvailable && <p>工作站相机仅限主机使用。可上传照片或选择内置样图。</p>}
      </section>
      {live ? <>
        <section>
          <div className="lc-bar">
            <h3><label htmlFor="lc-source">输入设备</label></h3>
            <button className="lens-icon" title="重新检测并连接" aria-label="重新检测并连接"
              disabled={!!busy || running || opening} onClick={reconnect}><RefreshCw size={18} /></button>
          </div>
          <LensSelect id="lc-source" label="输入设备" icon={Camera} value={deviceId || "workstation"}
            disabled={!!busy || running} onChange={value => { select(value === "workstation" ? "" : value); setProblem(""); }}
            options={[
              ...(workstation ? [{ value: "workstation", label: "跟随工作站" + (!deviceId && label ? " · " + label : "") }] : []),
              { value: "default", label: "浏览器默认相机" },
              ...devices.map((device, i) => ({ value: device.deviceId, label: "浏览器 · " + (device.label || "相机 " + (i + 1)) })),
            ]} />
          {mirrored && <p role="status">预览已左右翻转，拍照保留原始方向。</p>}
        </section>
        <section>
          <h3>采集方式</h3>
          <label><input type="radio" name="mode" checked={!timed} disabled={running} onChange={() => setTimed(false)} />单张拍摄</label>
          <label><input type="radio" name="mode" checked={timed} disabled={running} onChange={() => setTimed(true)} />间隔采集</label>
          {timed && <div className="lc-interval">每隔
            <LensSelect label="采集间隔" value={String(delay)} disabled={running} onChange={v => setDelay(Number(v))}
              options={[1, 2, 5, 10, 30].map(s => ({ value: String(s), label: s + " 秒" }))} />
            拍摄一张</div>}
          <div className="lc-bar">
            <label htmlFor="lc-compression">图片压缩</label>
            <LensSelect id="lc-compression" label="图片压缩" value={compressionMode}
              disabled={running || !!busy} onChange={setCompressionMode}
              options={compressionOptions.map(option => {
                const edge = option.settings?.maxEdge;
                const size = settings?.width && settings.height ? photoSize(settings.width, settings.height, edge) : null;
                const output = size ? size.width + " × " + size.height : edge ? "长边 ≤ " + edge : "原分辨率";
                return { value: option.value, label: option.label + " · " + output,
                  detail: option.settings ? "JPEG 质量 " + Math.round(option.settings.quality * 100) + "%" : "保留相机原图" };
              })} />
          </div>
          <button className="lens-button primary lc-action" disabled={!running && (!settings || !!busy)} onClick={capture}>
            {running ? <Square size={16} /> : <Camera size={18} />}
            {running ? "停止采集" : timed ? "开始间隔采集" : "拍摄当前帧"}<kbd>Space</kbd>
          </button>
        </section>
      </> : <>
        <section>
          <h3>本地照片</h3>
          <p>选择照片或 ZIP 压缩包。建议使用电路板四角和两个电容顶盖均清晰可见的原图。</p>
          <input ref={fileInput} type="file" multiple accept="image/jpeg,image/png,.zip" hidden
            onChange={e => { void read(Array.from(e.target.files || [])); e.target.value = ""; }} />
          <button className="lens-button primary lc-action" disabled={!!busy}
            onClick={() => fileInput.current?.click()}><ImagePlus size={18} />选择照片</button>
        </section>
        <section>
          <h3>内置样图</h3>
          <div className="lc-examples">
            {examples.map(example => <button key={example.variant} disabled={!!busy} onClick={() => void read(example)}
              title={"添加" + example.label + "样图"}>
              <img src={sampleUrl(example.variant)} alt="" />＋ {example.label}
            </button>)}
          </div>
        </section>
      </>}
      <footer>
        {problem && <p role="alert"><CircleAlert size={17} />{problem}</p>}
        <div className="lc-bar">
          <span role="status">{busy || "已选择 " + checked.length + " 张"}</span>
          {checked.length || shots.length === pending.length ?
            <button className="lens-button lc-submit" disabled={!checked.length || !!busy || running}
              onClick={submit}>加入待标注 <ArrowRight size={17} /></button> :
            <button className="lens-button lc-submit" disabled={!!busy || running}
              onClick={() => finish(shots)}>前往标注 <ArrowRight size={17} /></button>}
        </div>
      </footer>
    </aside>
  </section>;
}
