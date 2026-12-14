import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Camera, Check, CircleHelp, Layers, SquarePen, X } from "lucide-react";
import * as api from "./api";
import { localHost } from "../ui/assistantLan";
import { LensSelect } from "./LensSelect";
import Capture from "./Capture";
import Editor from "./Editor";
import DatasetPage from "./DatasetPage";
import "./studio.css";

const DefectStudio = lazy(() => import("./DefectStudio"));

const pages = [
  { view: "capture", label: "图像采集", icon: Camera },
  { view: "editor", label: "标注工作台", icon: SquarePen },
  { view: "defects", label: "胶路缺陷", icon: SquarePen },
  { view: "dataset", label: "数据集与训练", icon: Layers },
] as const;

function Help() {
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button className="lens-icon" aria-label="使用说明" onClick={() => dialog.current?.showModal()}><CircleHelp size={20} /></button>
    <dialog ref={dialog} className="lens-dialog" aria-labelledby="lens-help">
      <header><h2 id="lens-help">双电容板定位</h2>
        <button className="lens-icon" aria-label="关闭" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </header>
      <h3>采集照片</h3>
      <p>上传 JPEG 或 PNG，或选择相机拍摄。检查缩略图，勾选需要的照片后加入待标注。首次打开的示例需保存后才会加入样本库。</p>
      <p>已入库的照片可在「标注工作台」点击「导出 ZIP」，勾选原图后下载。在「图像采集」点击「导入 ZIP」即可读取照片。</p>
      <h3>标注电路板和电容</h3>
      <p>从板子左上角开始，顺时针点击四角。分别在蓝色、绿色电容金属顶盖的中心按下，向外拖到边缘。可以拖动控制点，或在右侧调整像素值。</p>
      <p>预标注只补充空缺对象。请逐一核对后保存。草稿不会参与训练。</p>
      <h3>训练与验证</h3>
      <p>快速训练会学习板面特征和顶盖外观。两张以上时，最后约两成完整样本留作验证。实验训练可以手动分组、调节特征提取参数，再用同一张新照片对比两个版本。启用后仅改变工作站定位预览和智能预标注，可随时恢复内置定位。</p>
    </dialog>
  </>;
}

export default function Studio({ fragment, markDirty }: { fragment: string; markDirty(value: boolean): void }) {
  const params = new URLSearchParams(fragment.split("?")[1]);
  const view = pages.find(item => item.view === params.get("view"))?.view ?? "editor";
  const [data, setData] = useState<api.Dataset>();
  const [problem, setProblem] = useState("");
  const [message, setMessage] = useState("");
  const request = useRef(0);
  const reload = useCallback(async () => {
    const token = ++request.current;
    setProblem("");
    try {
      const fresh = await api.dataset();
      if (request.current === token) setData(fresh);
    } catch (error) {
      if (request.current === token) setProblem(error instanceof Error ? error.message : "样本库加载失败");
    }
  }, []);

  useEffect(() => { void reload(); }, [reload, view]);
  useEffect(() => {
    if (!message) return;
    const timeout = window.setTimeout(() => setMessage(""), 2800);
    return () => clearTimeout(timeout);
  }, [message]);
  useEffect(() => {
    const previous = document.title;
    document.title = "小智 AI 视觉标注 · 双电容板定位";
    return () => { document.title = previous; };
  }, []);

  const list = data?.example ? [data.example] : data?.samples ?? [];
  const current = list.find(item => item.id === params.get("id")) ?? list.find(item => !item.split) ?? list[0];
  const open = (id: string) => { location.hash = "annotate?id=" + id; };

  async function save(id: string, marks: api.Marks, next: boolean) {
    const saved = await api.save(current, marks);
    markDirty(false);
    const following = next ? list[list.findIndex(item => item.id === id) + 1] : undefined;
    if (id === "example") setMessage("示例已保存至样本库");
    else if (next && !following) setMessage("已保存最后一张，可前往数据集与训练");
    if (location.hash !== "#" + fragment) return;
    if (following || id !== saved.id || !params.has("id")) open(following?.id ?? saved.id);
    await reload();
  }

  return <div className="lens">
    <header className="lens-top">
      <div className="lens-brand">小智 AI 视觉标注
        {view !== "defects" && <div className="lens-project">
          <LensSelect label="当前项目" value="pcb" options={[{ value: "pcb", label: "双电容板定位", detail: "当前项目" }]} />
        </div>}
      </div>
      <nav aria-label="小智 AI 视觉标注">
        {pages.map(({ view: key, label, icon: Icon }) =>
          <a key={key} href={key === "editor" ? "#annotate" : "#annotate?view=" + key}
            onClick={event => { if (view === key) event.preventDefault(); }} aria-current={view === key ? "page" : undefined}>
            <Icon size={20} aria-hidden="true" />{label}</a>)}
      </nav>
      <div className="lens-actions">{localHost()
        ? <a href="#developer?tool=camera"><ArrowLeft size={18} />返回工作站</a>
        : <span title="样本和模型保存在主机，修改会同步到工作站">局域网共享</span>}<Help /></div>
    </header>
    {problem ? <div role="alert" className="lens-state">{problem}
      <button className="lens-button" onClick={reload}>重试</button></div>
      : !data ? <div className="lens-state" role="status">正在加载样本…</div>
      : view === "defects" ? <Suspense fallback={<div className="lens-state">加载胶路标注…</div>}>
        <DefectStudio markDirty={markDirty} />
      </Suspense>
      : view === "capture" ? <Capture onDirty={markDirty} onImported={items => {
        markDirty(false);
        open(items[0].id);
      }} />
      : view === "dataset" ? <DatasetPage data={data} update={setData} open={open} experiment={params.get("mode") === "experiment"} />
      : current ? <Editor key={current.id} samples={list} selected={current} onDirty={markDirty}
        onSelect={open} onSave={save} />
      : <div className="lens-state"><a className="lens-button primary" href="#annotate?view=capture">添加照片</a></div>}
    {message && <div className="lens-toast" role="status"><Check size={17} />{message}</div>}
  </div>;
}
