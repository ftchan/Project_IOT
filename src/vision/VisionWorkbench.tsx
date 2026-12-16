import xiaozhiLogo from "../assets/xiaozhi-logo.svg";
import { Eraser, ListChecks, Aperture, ArrowUpRight, AudioLines, Bot, Camera, ChevronDown, CircuitBoard, FlaskConical, History, ImagePlus, Images, ScanLine, Search, SlidersHorizontal, Trash2 } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Button as DialogButton } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { TelemetryFeed } from "../sim/useTelemetry";
import { maintenancePreview, maintainSamples, type MaintenanceAction } from "../annotation/api";
import { clearWorkstationHistory } from "../sim/usePlayer";
import { Button, Notice, Panel, ResultBadge, developerTools, type DeveloperTool } from "../ui/common";
import { LabPage } from "../ui/LabPage";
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

const XiaozhiWorkbench = lazy(() => import("../ui/XiaozhiWorkbench"));
const SpeechReplyWorkbench = lazy(() => import("../ui/SpeechReplyWorkbench"));
const ProcessLab = lazy(() => import("./ProcessLab"));
const VisionComparison = lazy(() => import("./VisionComparison"));
const toolGroups = ["现场配置", "视觉检测", "产线助手"] as const;
const toolMenu: Record<DeveloperTool, { group: typeof toolGroups[number]; icon: typeof Camera }> = {
  operation: { group: "现场配置", icon: CircuitBoard },
  camera: { group: "现场配置", icon: Camera },
  presets: { group: "现场配置", icon: Images },
  photo: { group: "视觉检测", icon: ScanLine },
  profiles: { group: "视觉检测", icon: ListChecks },
  review: { group: "产线助手", icon: Search },
  comparison: { group: "视觉检测", icon: SlidersHorizontal },
  history: { group: "视觉检测", icon: History },
  speech: { group: "产线助手", icon: AudioLines },
  avatar: { group: "产线助手", icon: Bot },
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
  const [menuOpen, setMenuOpen] = useState(false);
  const menuToggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setMenuOpen(false);
    window.scrollTo(0, 0);
  }, [view]);

  return <div className="developer-tools">
    <nav className="developer-tool-menu" aria-label="AI 实验室" onKeyDown={event => {
      if (event.key === "Escape" && menuOpen && !event.defaultPrevented) {
        setMenuOpen(false);
        menuToggle.current?.focus();
      }
    }}>
      <div className="developer-menu-caption">
        <span><FlaskConical size={20} aria-hidden="true" />AI 实验室</span>
        <Button ref={menuToggle} tone="plain" aria-expanded={menuOpen} aria-controls="lab-tools"
          onClick={() => setMenuOpen(open => !open)}>
          {menuOpen ? "收起工具" : "切换工具"}<ChevronDown size={16} aria-hidden="true" />
        </Button>
      </div>
      <div className="lab-tools" id="lab-tools" data-open={menuOpen}>
        {toolGroups.map(group => <div className="lab-tool-group" key={group}>
          <h2>{group}</h2>
          {developerTools.filter(tool => toolMenu[tool.id].group === group).map(tool => {
            const Icon = toolMenu[tool.id].icon;
            return <a key={tool.id} href={"#developer?tool=" + tool.id} onClick={() => setMenuOpen(false)}
              aria-current={view === tool.id ? "page" : undefined}>
              <Icon size={18} aria-hidden="true" />
              <span>{tool.label}</span>
            </a>;
          })}
          {group === "产线助手" && <a href="#knowledge" target="_blank" rel="noopener" title="在新标签页打开「小智 AI 工艺知识库」" onClick={() => setMenuOpen(false)}>
            <img src={xiaozhiLogo} width={18} height={18} alt="" /><span>小智 AI 工艺知识库</span><ArrowUpRight size={15} aria-hidden="true" />
          </a>}
          {group === "视觉检测" && <a href="#annotate" target="_blank" rel="noopener" title="在新标签页打开小智 AI 视觉标注" onClick={() => setMenuOpen(false)}>
            <Aperture size={18} aria-hidden="true" /><span>小智 AI 视觉标注</span><ArrowUpRight size={15} aria-hidden="true" />
          </a>}
        </div>)}
        <div className="developer-history-reset">
          <ResetDialog action="重置全部标注" />
          <ResetDialog action="清空标注图片" />
          <ResetDialog action="清空所有数据" onCleared={() => {
            setHistoryRevision(revision => revision + 1);
            onHistoryCleared();
          }} />
        </div>
      </div>
    </nav>
    {view === "profiles" || view === "review" ? <Suspense fallback={<LoadingPanel message="正在加载实验工具…" />}>
      <ProcessLab view={view} />
    </Suspense> : view === "avatar" ? <Suspense fallback={<LoadingPanel message="正在加载小智形象…" />}>
      <XiaozhiWorkbench />
    </Suspense> : view === "presets" ? <InspectionPresets /> : view === "operation" ? <OperationWorkbench feed={feed} onBlueprint={onBlueprint}
      focusIo={query.get("section") === "io"} /> :
      view === "comparison" ? <Suspense fallback={<LoadingPanel message="正在加载同图调参…" />}>
      <VisionComparison key={historyRevision} />
    </Suspense> : view === "speech" ? <Suspense fallback={<LoadingPanel message="正在加载语音回复配置…" />}>
      <SpeechReplyWorkbench />
    </Suspense> : <VisionWorkbench key={`${view}/${query.get("record") ?? ""}/${historyRevision}`} view={view} query={query}
      onCamera={() => onToolChange("camera")} displaySeconds={displaySeconds} onSaveDisplaySeconds={onSaveDisplaySeconds} />}
  </div>;
}

function ResetDialog({ action, onCleared }: { action: MaintenanceAction | "清空所有数据"; onCleared?(): void }) {
  const history = action === "清空所有数据";
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof maintenancePreview>>>();
  const [open, setOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState("");
  const [cleared, setCleared] = useState(false);
  const pending = useRef(false);

  useEffect(() => {
    if (!open || history) return;
    let active = true;
    maintenancePreview().then(result => {
      if (active) setPreview(result);
    }).catch(cause => {
      if (active) setError(cause.message);
    });
    return () => { active = false; };
  }, [open, history]);

  const ready = history || !!preview?.count;
  async function clear() {
    if (pending.current || !ready) return;
    pending.current = true;
    setClearing(true);
    setError("");
    try {
      if (history) await clearWorkstationHistory(action);
      else if (preview) await maintainSamples(action, preview.snapshot);
      else return;
      setOpen(false);
      setCleared(true);
      onCleared?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败，请重试。");
    } finally {
      pending.current = false;
      setClearing(false);
    }
  }

  return <div>
    <Dialog open={open} onOpenChange={next => {
      if (pending.current) return;
      if (next) {
        setPreview(undefined);
        setError("");
        setCleared(false);
      }
      setOpen(next);
    }}>
      <DialogTrigger asChild>
        <DialogButton variant="ghost" className="lab-reset-button">
          {action === "重置全部标注" ? <Eraser aria-hidden="true" /> : <Trash2 aria-hidden="true" />}{action}
        </DialogButton>
      </DialogTrigger>
      <DialogContent showCloseButton={!clearing}>
        <DialogHeader>
          <DialogTitle>{action}</DialogTitle>
          <DialogDescription>
            {history ? "将删除本工作站的全部轨迹作业、回放、分流记录、质检结果及照片，以及产线助手对话和其中的质检证据。此操作无法在应用内撤销。"
              : !preview ? (error ? "无法读取标注样本库。" : "正在核对标注样本库…")
              : !preview.count ? "标注样本库中没有图片。"
              : <>
                {action === "重置全部标注"
                  ? `保留全部 ${preview.count} 张原图，清除普通标注、胶路和缺陷笔迹，并恢复默认分组。`
                  : `将从标注工作台和胶路缺陷中删除全部 ${preview.count} 张共享图片及其标注和笔迹。`}
                已训练模型和训练历史会保留。此操作无法在应用内撤销。
              </>}
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={event => { event.preventDefault(); void clear(); }}>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <DialogClose asChild><DialogButton type="button" variant="outline" disabled={clearing}>取消</DialogButton></DialogClose>
            <DialogButton type="submit" variant="destructive" disabled={clearing || !ready}>
              {clearing ? "正在处理…" : action === "重置全部标注" ? "确认重置" : "确认清空"}
            </DialogButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    {cleared && <p role="status" className="px-3 text-sm">{history ? "工作站历史数据已清空" : action === "重置全部标注" ? "全部标注已重置" : "标注图片已清空"}</p>}
  </div>;
}

function DisplaySettings({ displaySeconds, onSaveDisplaySeconds }: InspectionDisplaySettings) {
  const [draft, setDraft] = useState<string>();
  const [feedback, setFeedback] = useState("");
  return <form className="vision-display-settings" onSubmit={event => {
    event.preventDefault();
    const duration = Number(draft ?? displaySeconds);
    if (!Number.isInteger(duration) || duration < 1 || duration > maxInspectionDisplaySeconds) return;
    const stored = onSaveDisplaySeconds(duration);
    setDraft(undefined);
    setFeedback(stored ? "已保存" : "已应用到当前页面");
  }}>
    <Label htmlFor="vision-display-seconds">现场质检照片展示时长（秒）</Label>
    <Input id="vision-display-seconds" type="number" min={1} max={maxInspectionDisplaySeconds} step={1}
      required value={draft ?? String(displaySeconds)}
      onChange={event => { setDraft(event.target.value); setFeedback(""); }} />
    <Button type="submit">保存</Button>
    {feedback && <span role="status">{feedback}</span>}
  </form>;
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

  return <LabPage tool={view} className={cameraView ? "camera-workbench" : ""}
    actions={cameraView && archive && <Button ref={cameraButton} onClick={onCamera} icon={<Camera size={16} />}>返回相机</Button>}>
    {cameraView && !archive && <Panel className="vision-input-panel">
      <CameraCapture onCaptured={setSession}
        settings={<DisplaySettings displaySeconds={displaySeconds} onSaveDisplaySeconds={onSaveDisplaySeconds} />}
        extraActions={session && (
          <Button ref={cameraButton} onClick={() => setOpenRecord({ id: session.id, session })}>查看质检记录</Button>
        )} />
    </Panel>}
    {view === "history" && <Panel className="vision-input-panel vision-history-panel">
      <div className="vision-history-toolbar">
        <form className="vision-field" onSubmit={event => { event.preventDefault(); setFilter(search.trim()); }}>
          <Label htmlFor="vision-history-workpiece">按工件号查找</Label>
          <div className="flex items-center gap-2"><Input id="vision-history-workpiece" value={search}
            placeholder="输入完整工件号" maxLength={80} onChange={event => setSearch(event.target.value)} />
            <Button type="submit" tone="accent" icon={<Search size={16} />}>查询</Button>
            {filter && <Button onClick={() => { setSearch(""); setFilter(""); }}>清除</Button>}
          </div>
        </form>
        {recent.length > 0 && <div className="vision-field">
          <Label htmlFor="vision-history-select">质检记录</Label>
          <Select value={historySelection?.id ?? ""}
            onValueChange={id => setOpenRecord({ id })}>
            <SelectTrigger id="vision-history-select" ref={historySelect} className="vision-history-select" aria-label="质检记录">
              <SelectValue placeholder="选择质检记录" />
            </SelectTrigger>
            <SelectContent onCloseAutoFocus={event => { if (openRecord) event.preventDefault(); }}>
              {recent.map(item => <SelectItem key={item.id} value={item.id}>
                {item.workpiece} · {sources[item.source]} · {time(item.createdAt)}
              </SelectItem>)}
            </SelectContent>
          </Select>
        </div>}
        {recent.length > 0 && <span className="vision-history-count">共 {recent.length} 条记录</span>}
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
  </LabPage>;
}
