import { AudioLines, Camera, Cpu, FlaskConical, History, ImagePlus, Images, Trash2 } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Button as DialogButton } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { TelemetryFeed } from "../sim/useTelemetry";
import { clearWorkstationHistory } from "../sim/usePlayer";
import { Button, Notice, Panel, ResultBadge, developerTools, type DeveloperTool } from "../ui/common";
import { LoadingPanel } from "../ui/Loading";
import { OperationWorkbench } from "../ui/OperationWorkbench";
import { visionApi, type VisionSession, type VisionSessionSummary } from "./api";
import { CameraCapture } from "./CameraCapture";
import { LensCorrectionOption, useLensCorrection } from "./LensCorrection";
import { InspectionPresets } from "./InspectionPresets";
import { maxInspectionDisplaySeconds } from "./LiveInspectionPreview";
import { time } from "./presentation";
import { sources, VisionResults, type VisionRecordSelection } from "./VisionResults";
import { VisionRecordDialog } from "./VisionRecordDialog";
import "./vision.css";

const SpeechReplyWorkbench = lazy(() => import("../ui/SpeechReplyWorkbench"));
const VisionComparison = lazy(() => import("./VisionComparison"));
const toolIcons: Record<DeveloperTool, typeof Camera> = {
  operation: Cpu,
  camera: Camera,
  presets: Images,
  photo: ImagePlus,
  comparison: FlaskConical,
  history: History,
  speech: AudioLines,
};
const toolDescriptions: Record<DeveloperTool, string> = {
  operation: "管理现场 PLC / 机器人接入状态、点位绑定与 I/O 模拟调试。",
  camera: "连接本地 USB 工业相机，实时预览并手动采集质检照片。",
  presets: "",
  photo: "运行内置样本或上传一张 PCB 照片，定位工件并检测涂胶质量。",
  comparison: "",
  history: "检索并查看往期采集与质检记录的完整标注图像和测量数据。",
  speech: "配置关键词语音回复规则、语音合成引擎与 AI 问答接口。",
};

interface InspectionDisplaySettings {
  displaySeconds: number;
  onSaveDisplaySeconds(seconds: number): boolean;
}

export function DeveloperWorkbench({ view, query, onToolChange, feed, onBlueprint,
  displaySeconds, onSaveDisplaySeconds, onHistoryCleared }: InspectionDisplaySettings & {
  view: DeveloperTool; query: URLSearchParams; onToolChange(tool: DeveloperTool): void;
  feed: TelemetryFeed; onBlueprint(): void; onHistoryCleared(): void;
}) {
  const [historyRevision, setHistoryRevision] = useState(0);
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
      <HistoryReset onCleared={() => {
        setHistoryRevision(revision => revision + 1);
        onHistoryCleared();
      }} />
    </nav>
    {view === "presets" ? <InspectionPresets /> : view === "operation" ? <OperationWorkbench feed={feed} onBlueprint={onBlueprint}
      focusIo={query.get("section") === "io"} /> :
      view === "comparison" ? <Suspense fallback={<LoadingPanel message="正在加载同图调参…" />}>
      <VisionComparison key={historyRevision} />
    </Suspense> : view === "speech" ? <Suspense fallback={<LoadingPanel message="正在加载语音回复配置…" />}>
      <SpeechReplyWorkbench />
    </Suspense> : <VisionWorkbench key={`${view}/${query.get("record") ?? ""}/${historyRevision}`} view={view} query={query}
      onCamera={() => onToolChange("camera")} displaySeconds={displaySeconds} onSaveDisplaySeconds={onSaveDisplaySeconds} />}
  </div>;
}

const historyResetConfirmation = "清空所有数据";

function HistoryReset({ onCleared }: { onCleared(): void }) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState("");
  const [cleared, setCleared] = useState(false);
  const pending = useRef(false);

  async function clear() {
    if (pending.current || confirmation !== historyResetConfirmation) return;
    pending.current = true;
    setClearing(true);
    setError("");
    try {
      await clearWorkstationHistory(confirmation);
      setOpen(false);
      setCleared(true);
      onCleared();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法清空工作站历史数据。");
    } finally {
      pending.current = false;
      setClearing(false);
    }
  }

  return <div className="developer-history-reset">
    <Dialog open={open} onOpenChange={next => {
      if (pending.current) return;
      if (next) {
        setConfirmation("");
        setError("");
        setCleared(false);
      }
      setOpen(next);
    }}>
      <DialogTrigger asChild>
        <DialogButton variant="ghost" className="w-full justify-start text-destructive">
          <Trash2 aria-hidden="true" />{historyResetConfirmation}
        </DialogButton>
      </DialogTrigger>
      <DialogContent showCloseButton={!clearing}>
        <DialogHeader>
          <DialogTitle>{historyResetConfirmation}</DialogTitle>
          <DialogDescription>
            将删除本工作站的全部轨迹作业、回放、分流记录、质检结果及照片，以及产线助手对话和其中的质检证据。此操作无法在应用内撤销。
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={event => { event.preventDefault(); void clear(); }}>
          <div className="grid gap-2">
            <Label htmlFor="developer-history-confirm">输入「{historyResetConfirmation}」确认</Label>
            <Input id="developer-history-confirm" autoComplete="off" value={confirmation} disabled={clearing}
              onChange={event => setConfirmation(event.target.value)} />
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <DialogClose asChild><DialogButton type="button" variant="outline" disabled={clearing}>取消</DialogButton></DialogClose>
            <DialogButton type="submit" variant="destructive" disabled={clearing || confirmation !== historyResetConfirmation}>
              {clearing ? "正在清空…" : "确认清空"}
            </DialogButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    {cleared && <p role="status" className="px-3 text-sm">工作站历史数据已清空</p>}
  </div>;
}

function DisplaySettings({ displaySeconds, onSaveDisplaySeconds }: InspectionDisplaySettings) {
  const [draft, setDraft] = useState<string>();
  const [feedback, setFeedback] = useState("");
  return <Panel className="vision-input-panel">
    <form className="vision-display-settings" onSubmit={event => {
      event.preventDefault();
      const duration = Number(draft ?? displaySeconds);
      if (!Number.isInteger(duration) || duration < 1 || duration > maxInspectionDisplaySeconds) return;
      const stored = onSaveDisplaySeconds(duration);
      setDraft(undefined);
      setFeedback(stored ? "已保存" : "已应用到当前页面");
    }}>
      <div className="vision-field">
        <Label htmlFor="vision-display-seconds">现场质检照片展示时长（秒）</Label>
        <Input id="vision-display-seconds" type="number" min={1} max={maxInspectionDisplaySeconds} step={1}
          required value={draft ?? String(displaySeconds)}
          onChange={event => { setDraft(event.target.value); setFeedback(""); }} />
      </div>
      <Button type="submit">保存</Button>
      {feedback && <span role="status">{feedback}</span>}
    </form>
  </Panel>;
}

function VisionWorkbench({ view, query, onCamera, displaySeconds, onSaveDisplaySeconds }: InspectionDisplaySettings & {
  view: DeveloperTool;
  query: URLSearchParams;
  onCamera(): void;
}) {
  const record = query.get("record") ?? "";
  const cameraView = view === "camera";
  const lensCorrection = useLensCorrection(view === "photo");
  const archive = view === "history" || (cameraView && Boolean(record));
  const [openRecord, setOpenRecord] = useState<VisionRecordSelection | null>(() => archive && record ? {
    id: record, cameraOnly: cameraView,
  } : null);
  const [session, setSession] = useState<VisionSession | null>(null);
  const [recent, setRecent] = useState<VisionSessionSummary[]>([]);
  const [annotated, setAnnotated] = useState(true);
  const [workpiece, setWorkpiece] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const pending = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const historySelect = useRef<HTMLButtonElement>(null);
  const cameraButton = useRef<HTMLButtonElement>(null);
  const historySelection = recent.find(item => item.id === openRecord?.id);

  useEffect(() => {
    if (view !== "history") return;
    const controller = new AbortController();
    const { signal } = controller;
    void visionApi.list(signal, filter).then(response => {
      if (signal.aborted) return;
      setProblem("");
      setRecent(response.sessions.filter(item => item.captureCount > 0));
    }).catch(error => {
      if (!signal.aborted) setProblem(error.message);
    });
    return () => controller.abort();
  }, [view, filter]);

  async function run(task: () => Promise<VisionSession>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setProblem("");
    setSession(null);
    try {
      setSession(await task());
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "质检请求失败");
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }

  function submit(file: File) {
    void run(async () => {
      if (!["image/jpeg", "image/png"].includes(file.type)) throw new Error("请选择 JPEG 或 PNG 照片");
      if (file.size > 12 * 1024 * 1024) throw new Error("照片超过 12 MiB");
      return visionApi.inspectPhoto(file, workpiece.trim(), lensCorrection.apply);
    });
  }

  return <section className={"vision-workbench " + (cameraView ? "camera-workbench" : "")} aria-label="质检开发工具">
    <header className="vision-title">
      <div className="vision-title-copy">
        <h1>{developerTools.find(tool => tool.id === view)?.label}</h1>
        <p className="developer-page-desc">{toolDescriptions[view]}</p>
      </div>
      {cameraView && archive && <Button ref={cameraButton} onClick={onCamera} icon={<Camera size={16} />}>返回相机</Button>}
    </header>
    {cameraView && !archive && <Panel className="vision-input-panel">
      <CameraCapture onCaptured={setSession} extraActions={session && (
        <Button ref={cameraButton} onClick={() => setOpenRecord({ id: session.id, session })}>查看质检记录</Button>
      )} />
    </Panel>}
    {cameraView && !archive && <DisplaySettings displaySeconds={displaySeconds} onSaveDisplaySeconds={onSaveDisplaySeconds} />}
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
    {view === "photo" && <Panel className="vision-input-panel">
      <div className="vision-upload-row">
        <div className="vision-field">
          <Label htmlFor="vision-workpiece">工件编号</Label>
          <Input id="vision-workpiece" placeholder="上传时可填，留空自动生成" maxLength={80} disabled={busy}
            value={workpiece} onChange={event => setWorkpiece(event.target.value)} />
        </div>
        <LensCorrectionOption correction={lensCorrection} disabled={busy} />
        <div className="vision-capture-buttons">
          <Button tone="accent" icon={<ImagePlus size={16} />} disabled={busy || lensCorrection.loading}
            onClick={() => fileInput.current?.click()}>上传照片</Button>
          <Button icon={<FlaskConical size={16} />} disabled={busy}
            onClick={() => void run(visionApi.inspectSample)}>运行测试样本</Button>
          {busy && <span className="muted" role="status">正在定位并检测胶路…</span>}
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
    {view === "photo" && session && <VisionResults session={session}
      annotated={annotated} onToggleAnnotation={() => setAnnotated(show => !show)} />}
  </section>;
}
