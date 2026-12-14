import { Download, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { imageUrl, type Sample } from "./api";
import { downloadPhotoZip, packPhotos } from "./captureArchive";

type Props = { samples: Sample[]; current: string };

export function PhotoExport({ samples, current, disabled }: Props & { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="lens-button le-export" disabled={disabled} aria-label="导出 ZIP"
      title="选择标注工作台的照片，导出原图 ZIP" onClick={() => setOpen(true)}>
      <Download /><span>导出 ZIP</span>
    </button>
    {open && <ExportDialog samples={samples} current={current} dismiss={() => setOpen(false)} />}
  </>;
}

function ids(samples: Sample[]) {
  return new Set(samples.map(sample => sample.id));
}

function ExportDialog({ samples, current, dismiss }: Props & { dismiss(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const camera = samples.filter(sample => sample.source === "camera");
  const [chosen, setChosen] = useState(() => {
    const photos = camera.length ? camera : samples.filter(sample => sample.source !== "example");
    return photos.length ? ids(photos) : new Set([current]);
  });
  const [done, setDone] = useState<number | null>(null);
  const [error, setError] = useState("");
  const busy = done !== null;
  const selected = samples.filter(sample => chosen.has(sample.id));

  useEffect(() => {
    dialog.current?.showModal();
    return () => request.current?.abort();
  }, []);

  function close() {
    request.current?.abort();
    dialog.current?.close();
  }

  function select(next: Set<string>) {
    setError("");
    setChosen(next);
  }

  async function download() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setError("");
    setDone(0);
    try {
      const zip = await packPhotos(selected.map(sample => async () => {
        const res = await fetch(imageUrl(sample.id), { signal });
        const blob = res.ok && await res.blob();
        if (!blob || !/^image\/(jpeg|png)$/.test(blob.type)) {
          throw new Error("无法读取原图「" + sample.name + "」，请重试或取消勾选。");
        }
        return new File([blob], sample.name, { type: blob.type });
      }), setDone);
      if (signal.aborted) return;
      downloadPhotoZip(zip, "标注原图" + selected.length + "张");
      close();
    } catch (e) {
      if (!signal.aborted) {
        setError(e instanceof Error && !(e instanceof TypeError) ? e.message : "读取原图失败，请检查连接后重试。");
        setDone(null);
      }
    } finally {
      request.current = null;
    }
  }

  return <dialog ref={dialog} className="lens-dialog le-archive" aria-labelledby="le-archive-title"
    onCancel={() => request.current?.abort()} onClose={dismiss}>
    <div>
      <header><h2 id="le-archive-title">导出标注页原图</h2>
        <button className="lens-icon" aria-label="关闭" onClick={close}><X /></button>
      </header>
      <p>仅打包原图，不含标注和模型。可在「图像采集」中导入 ZIP。</p>
    </div>
    <div className="le-choices">
      <button className="lens-button" disabled={busy || !camera.length} onClick={() => select(ids(camera))}>仅相机实拍 {camera.length}</button>
      <button className="lens-button" disabled={busy} onClick={() => select(ids(samples))}>全部 {samples.length}</button>
      <button className="lens-button" disabled={busy} onClick={() => select(new Set([current]))}>仅当前</button>
      <button className="lens-button" disabled={busy || !selected.length} onClick={() => select(new Set())}>清空选择</button>
    </div>
    <div className="le-photos">
      {samples.map((sample, i) => <label key={sample.id} title={sample.name}>
        <img src={imageUrl(sample.id, true)} alt="" loading="lazy" />
        <input type="checkbox" checked={chosen.has(sample.id)} disabled={busy} aria-label={"选择 " + sample.name}
          onChange={e => {
            const next = new Set(chosen);
            if (e.target.checked) next.add(sample.id);
            else next.delete(sample.id);
            select(next);
          }} />
        <span>{i + 1} · {sample.source === "camera" ? "相机" : sample.source === "example" ? "示例" : "导入"}
          {sample.id === current && <b>当前</b>}</span>
        <small>{sample.name}</small>
      </label>)}
    </div>
    <div>
      {error && <div role="alert">{error}</div>}
      <footer>
        <strong aria-live="polite">{busy ? "打包中 " + done + " / " + selected.length : "已选 " + selected.length + " 张"}</strong>
        <button className="lens-button" onClick={close}>取消</button>
        <button className="lens-button primary" disabled={busy || !selected.length} onClick={download}>
          <Download />下载 ZIP
        </button>
      </footer>
    </div>
  </dialog>;
}
