import { AudioLines, Camera, Cpu, FlaskConical, History, ImagePlus, Plus } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Operation } from "../scene/document";
import type { TelemetryFeed } from "../sim/useTelemetry";
import { Button, Notice, Panel, ResultBadge, developerTools, type DeveloperTool } from "../ui/common";
import { LoadingPanel } from "../ui/Loading";
import { OperationWorkbench } from "../ui/OperationWorkbench";
import { visionApi, type ShotNumber, type VisionSession, type VisionSessionSummary } from "./api";
import { CameraCapture } from "./CameraCapture";
import { time } from "./presentation";
import { sources, VisionResults, type VisionRecordSelection } from "./VisionResults";
import { VisionRecordDialog } from "./VisionRecordDialog";
import "./vision.css";

const SpeechReplyWorkbench = lazy(() => import("../ui/SpeechReplyWorkbench"));
const VisionComparison = lazy(() => import("./VisionComparison"));
const toolIcons: Record<DeveloperTool, typeof Camera> = {
  operation: Cpu,
  camera: Camera,
  samples: FlaskConical,
  comparison: FlaskConical,
  files: ImagePlus,
  history: History,
  speech: AudioLines,
};
const toolDescriptions: Record<DeveloperTool, string> = {
  operation: "管理现场 PLC / ABB 接入状态、点位绑定与 I/O 模拟调试。",
  camera: "连接本地 USB 工业相机，实时预览并手动采集质检照片。",
  samples: "使用内置双拍测试样图，快速验证 PCB 定位与胶路分析算法。",
  comparison: "",
  files: "手动上传定位与胶路照片，分步执行双拍视觉质检。",
  history: "检索并查看往期采集与质检记录的完整标注图像和测量数据。",
  speech: "配置关键词语音回复规则、语音合成引擎与 AI 问答接口。",
};

export function DeveloperWorkbench({ view, query, onToolChange, feed, plan, onBlueprint }: {
  view: DeveloperTool; query: URLSearchParams; onToolChange(tool: DeveloperTool): void;
  feed: TelemetryFeed; plan: readonly Operation[] | null; onBlueprint(): void;
}) {
  return <div className="developer-tools">
    <nav className="developer-tool-menu" aria-label="开发者工具">
      <span className="developer-menu-caption">开发者工具</span>
      {developerTools.map(tool => {
        const Icon = toolIcons[tool.id];
        return <a key={tool.id} href={"#developer?tool=" + tool.id}
          aria-current={view === tool.id ? "page" : undefined}>
          <Icon size={17} aria-hidden="true" />
          <span>{tool.label}</span>
        </a>;
      })}
    </nav>
    {view === "operation" ? <OperationWorkbench feed={feed} plan={plan} onBlueprint={onBlueprint}
      focusIo={query.get("section") === "io"} /> :
      view === "comparison" ? <Suspense fallback={<LoadingPanel message="正在加载同图调参…" />}>
      <VisionComparison />
    </Suspense> : view === "speech" ? <Suspense fallback={<LoadingPanel message="正在加载语音回复配置…" />}>
      <SpeechReplyWorkbench />
    </Suspense> : <VisionWorkbench key={`${view}/${query.get("record") ?? ""}`} view={view} query={query}
      onCamera={() => onToolChange("camera")} />}
  </div>;
}

function VisionWorkbench({ view, query, onCamera }: {
  view: DeveloperTool;
  query: URLSearchParams;
  onCamera(): void;
}) {
  const record = query.get("record") ?? "";
  const cameraView = view === "camera";
  const archive = view === "history" || (cameraView && Boolean(record));
  const [openRecord, setOpenRecord] = useState<VisionRecordSelection | null>(() => archive && record ? {
    id: record, cameraOnly: cameraView,
  } : null);
  const [session, setSession] = useState<VisionSession | null>(null);
  const [recent, setRecent] = useState<VisionSessionSummary[]>([]);
  const [selected, setSelected] = useState<ShotNumber>(1);
  const [annotated, setAnnotated] = useState(true);
  const [workpiece, setWorkpiece] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const pending = useRef(false);
  const interacted = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const historySelect = useRef<HTMLButtonElement>(null);
  const cameraButton = useRef<HTMLButtonElement>(null);
  const uploadPhase = useRef<ShotNumber>(1);
  const first = session?.captures.find(shot => shot.sequence === 1);
  const second = session?.captures.find(shot => shot.sequence === 2);
  const historySelection = recent.find(item => item.id === openRecord?.id);

  useEffect(() => {
    if (view !== "samples" && view !== "history") return;
    const controller = new AbortController();
    const { signal } = controller;
    void visionApi.list(signal, filter).then(async response => {
      if (signal.aborted) return;
      if (view === "history") {
        setProblem("");
        setRecent(response.sessions.filter(item => item.captureCount > 0));
        return;
      }
      const sample = response.sessions.find(item => item.source === "samples");
      if (!sample || interacted.current) return;
      const saved = await visionApi.session(sample.id, signal);
      if (!signal.aborted && !interacted.current) {
        setSession(saved);
        setSelected(2);
      }
    }).catch(error => {
      if (!signal.aborted && view === "history") setProblem(error.message);
    });
    return () => controller.abort();
  }, [view, filter]);

  async function run(task: () => Promise<void>) {
    if (pending.current) return;
    interacted.current = true;
    pending.current = true;
    setBusy(true);
    setProblem("");
    try {
      await task();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "质检请求失败");
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }

  function reset() {
    setSession(null);
    setWorkpiece("");
    setSelected(1);
    setProblem("");
  }

  function submit(file: File) {
    const sequence = uploadPhase.current;
    void run(async () => {
      if (!["image/jpeg", "image/png"].includes(file.type)) throw new Error("请选择 JPEG 或 PNG 照片");
      if (file.size > 12 * 1024 * 1024) throw new Error("照片超过 12 MiB");
      const active = session ?? await visionApi.create("files", workpiece.trim());
      setSession(active);
      setSession(await visionApi.capture(active.id, sequence, file));
      setSelected(sequence);
    });
  }

  function choosePhoto(sequence: ShotNumber) {
    uploadPhase.current = sequence;
    fileInput.current?.click();
  }

  return <section className={"vision-workbench " + (cameraView ? "camera-workbench" : "")} aria-label="质检开发工具">
    <header className="vision-title">
      <div className="vision-title-copy">
        <h1>{developerTools.find(tool => tool.id === view)?.label}</h1>
        <p className="developer-page-desc">{toolDescriptions[view]}</p>
      </div>
      {cameraView && archive && <Button ref={cameraButton} onClick={onCamera} icon={<Camera size={16} />}>返回相机</Button>}
      {view === "samples" && <Button tone="accent" disabled={busy} icon={<FlaskConical size={16} />} onClick={() => void run(async () => {
        setSession(await visionApi.samples());
        setSelected(2);
      })}>{busy ? "检测中…" : "运行双拍测试"}</Button>}
    </header>
    {cameraView && !archive && <Panel className="vision-input-panel">
      <CameraCapture onCaptured={setSession} extraActions={session && (
        <Button ref={cameraButton} onClick={() => setOpenRecord({ id: session.id, session })}>查看质检记录</Button>
      )} />
    </Panel>}
    {view === "history" && <Panel className="vision-input-panel vision-history-panel">
      <div className="vision-history-toolbar">
        <form className="vision-field" onSubmit={event => { event.preventDefault(); setFilter(search.trim()); }}>
          <Label htmlFor="vision-history-workpiece">按工件号查找</Label>
          <div className="flex items-center gap-2"><Input id="vision-history-workpiece" value={search}
            placeholder="输入完整工件号" maxLength={80} onChange={event => setSearch(event.target.value)} />
            <Button type="submit">查询</Button>
            {filter && <Button onClick={() => { setSearch(""); setFilter(""); }}>清除</Button>}
          </div>
        </form>
        <div className="vision-field">
          <Label htmlFor="vision-history-select">质检记录</Label>
          <Select disabled={!recent.length} value={historySelection?.id ?? ""}
            onValueChange={id => setOpenRecord({ id })}>
            <SelectTrigger id="vision-history-select" ref={historySelect} className="vision-history-select" aria-label="质检记录">
              <SelectValue placeholder={recent.length ? "选择质检记录" : "暂无质检记录"} />
            </SelectTrigger>
            <SelectContent onCloseAutoFocus={event => { if (openRecord) event.preventDefault(); }}>
              {recent.map(item => <SelectItem key={item.id} value={item.id}>
                {item.workpiece} · {sources[item.source]} · {time(item.createdAt)}
              </SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <span className="vision-history-count">{recent.length ? `共 ${recent.length} 条记录` : "暂无历史记录"}</span>
      </div>
      {recent.length > 0 ? (
        <ul className="vision-history-list" aria-label="最近质检记录">
          {recent.slice(0, 12).map(item => (
            <li key={item.id}>
              <button type="button" className="vision-history-row"
                data-selected={openRecord?.id === item.id || undefined}
                onClick={() => setOpenRecord({ id: item.id })}>
                <strong>{item.workpiece}</strong>
                <span className="vision-history-source">{item.result && <ResultBadge result={item.result} />} {sources[item.source]}</span>
                <time dateTime={item.createdAt}>{time(item.createdAt)}</time>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="vision-history-hint">{filter ? "未找到该工件的质检记录" : "采集或上传质检照片后，记录会显示在这里。"}</p>
      )}
    </Panel>}
    {view === "files" && <Panel className="vision-input-panel">
      <div className="vision-upload-row">
        <div className="vision-field">
          <Label htmlFor="vision-workpiece">工件编号</Label>
          <Input id="vision-workpiece" placeholder="自动生成" maxLength={80} disabled={Boolean(session) || busy}
            value={session?.workpiece ?? workpiece} onChange={event => setWorkpiece(event.target.value)} />
        </div>
        <div className="vision-capture-buttons">
          <Button tone={!first?.located ? "accent" : "soft"} icon={<ImagePlus size={16} />} disabled={busy || Boolean(second)}
            onClick={() => choosePhoto(1)}>1. 上传定位照片</Button>
          <Button tone={first?.located && !second ? "accent" : "soft"} icon={<ImagePlus size={16} />}
            disabled={busy || !first?.located} onClick={() => choosePhoto(2)}>2. 上传胶路照片</Button>
          {session && <Button icon={<Plus size={15} />} disabled={busy} onClick={reset}>新建工件</Button>}
          {busy && <span className="muted" role="status">分析中…</span>}
        </div>
      </div>
      <input ref={fileInput} type="file" accept="image/jpeg,image/png" aria-label="上传质检照片" hidden
        onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) submit(file);
        }} />
    </Panel>}
    {problem && <Notice>{problem}</Notice>}
    <VisionRecordDialog record={openRecord} onOpenChange={open => { if (!open) setOpenRecord(null); }}
      restoreFocus={() => (cameraView ? cameraButton.current : historySelect.current)?.focus()} />
    {!cameraView && session && (first || second) && <VisionResults session={session} selected={selected} onSelect={setSelected}
      annotated={annotated} onToggleAnnotation={() => setAnnotated(show => !show)} />}
  </section>;
}
