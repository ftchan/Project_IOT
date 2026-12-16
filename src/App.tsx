import { preload } from "react-dom";
import { previewUrls } from "./scene/previewModels";
import { localHost } from "./ui/assistantLan";
import xiaozhiLogo from "./assets/xiaozhi-logo.svg";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { publishRevision, readWorkspace, saveWorkPlan } from "./scene/workspace";
import { ASSETS, DEFAULT_BUNDLE, DEFAULT_WORK_PLAN, newInstance, validateDocument, validateWorkPlan, type Instance, type Operation, type SceneBundle } from "./scene/document";
import type { Runtime, Tool, Transform } from "./scene/Runtime";
import { controlBlueprintRun } from "./sim/ioDebug";
import { useTelemetry } from "./sim/useTelemetry";
import { robotStateSpeech } from "./sim/workcellIo";
import { deleteCycle, getCycles, getTracePoints, usePlayer } from "./sim/usePlayer";
import { currentReplayStage, replayStages } from "./sim/replayStages";
import { clamp, PLC_START_SIGNAL, STEPS, type CycleSummary, type Frame, type OperationAnnouncement, type QualityAnnouncement, type TracePoint, type Vec3 } from "./sim/types";
import { developerTools, Header, Notice, workspaceTabs, type DeveloperTool, type Mode, type Route, type Workspace } from "./ui/common";
import { LoadBoundary, LoadingPanel, MonitorLoading, StartSceneAfterPaint } from "./ui/Loading";
import { applyTheme, toggleTheme } from "./ui/theme";
import { resetAssistantHistory, selectConversation } from "./ui/assistantHistory";
import { useAssistantLink, type AssistantRequest } from "./ui/assistantLink";
import { answerTraceQuestion } from "./ui/TraceDiagnosis";
import type { BlueprintLiveTelemetry } from "./blueprint/types";
import type { SceneEditorProps } from "./ui/Editor";
import type { MonitorEntry, MonitorTab } from "./ui/Monitor";
import type { InspectionSelection } from "./ui/InspectionPanel";
import type { TraceTab } from "./ui/TraceWorkbench";
import { CameraSystem } from "./vision/CameraSystem";
import { LiveInspectionPreview, readInspectionDisplaySeconds, storeInspectionDisplaySeconds,
  watchInspectionDisplaySeconds } from "./vision/LiveInspectionPreview";

const Monitor = lazy(() => import("./ui/Monitor").then(module => ({ default: module.Monitor })));
const MonitorAssistant = lazy(() => import("./ui/MonitorAssistant").then(module => ({ default: module.MonitorAssistant })));
const TraceWorkbench = lazy(() => import("./ui/TraceWorkbench").then(module => ({ default: module.TraceWorkbench })));
const SceneEditor = lazy(() => import("./ui/Editor").then(module => ({ default: module.SceneEditor })));
const Blueprint = lazy(() => import("./ui/Blueprint").then(module => ({ default: module.Blueprint })));
const Communication = lazy(() => import("./ui/Communication").then(module => ({ default: module.Communication })));
const Exchange = lazy(() => import("./ui/Exchange").then(module => ({ default: module.Exchange })));
const DeveloperWorkbench = lazy(() => import("./vision/VisionWorkbench").then(module => ({ default: module.DeveloperWorkbench })));
const loadScene = () => import("./scene/SceneCanvas");
const SceneCanvas = lazy(() => loadScene().then(module => ({ default: module.SceneCanvas })));
const XiaozhiReporter = lazy(() => import("./ui/XiaozhiReporter"));
const KnowledgePage = lazy(() => import("./knowledge/KnowledgePage"));
const AnnotationStudio = lazy(() => import("./annotation/Studio"));

type Draft = { present: SceneBundle; past: SceneBundle[]; future: SceneBundle[] };
const draftAt = (present: SceneBundle): Draft => ({ present, past: [], future: [] });
const noFrames: Frame[] = [];
const noTracePoints: TracePoint[] = [];
const noSelection: string[] = [];
const noSnapshot = () => null;
const ignoreUpdates = () => () => {};

function browserRoute(fragment: string): Route {
  const [name] = fragment.split("?");
  if (!localHost()) return name === "replay" ? "replay" : "monitor";
  if (name === "developer" || name === "exchange" || name === "vision") return name;
  return workspaceTabs.find(tab => tab.id === name)?.id ?? "monitor";
}

export function App() {
  const [fragment, setFragment] = useState(() => location.hash.slice(1));
  const annotationDirty = useRef(false);
  const onAnnotationDirty = useCallback((dirty: boolean) => { annotationDirty.current = dirty; }, []);
  useEffect(() => {
    const listener = (event: HashChangeEvent) => {
      if (annotationDirty.current && !window.confirm("有尚未保存的更改或照片。放弃并离开当前页面？")) {
        history.replaceState(null, "", event.oldURL);
        return;
      }
      annotationDirty.current = false;
      setFragment(location.hash.slice(1));
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (annotationDirty.current) event.preventDefault();
    };
    window.addEventListener("hashchange", listener);
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      window.removeEventListener("hashchange", listener);
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, []);

  const [page, params] = fragment.split("?");
  const legacyKnowledge = page === "developer" && new URLSearchParams(params).get("tool") === "knowledge";
  const showXiaozhiIcon = page === "xiaozhi" || page === "knowledge" || legacyKnowledge;
  useEffect(() => {
    if (!showXiaozhiIcon) return;
    const favicon = document.createElement("link");
    favicon.rel = "icon";
    favicon.type = "image/svg+xml";
    favicon.setAttribute("sizes", "any");
    favicon.href = xiaozhiLogo;
    document.head.append(favicon);
    return () => favicon.remove();
  }, [showXiaozhiIcon]);

  useEffect(() => {
    if (legacyKnowledge) {
      window.history.replaceState(window.history.state, "", "#knowledge");
      setFragment("knowledge");
    }
  }, [legacyKnowledge]);

  if (page === "knowledge" || legacyKnowledge) {
    return <LoadBoundary><Suspense fallback={<LoadingPanel message="正在加载「小智 AI 工艺知识库」…" />}>
      <KnowledgePage />
    </Suspense></LoadBoundary>;
  }
  if (page === "annotate") {
    return <LoadBoundary><Suspense fallback={null}>
      <AnnotationStudio fragment={fragment} markDirty={onAnnotationDirty} />
    </Suspense></LoadBoundary>;
  }
  if (page === "xiaozhi") {
    return <LoadBoundary><Suspense fallback={null}><XiaozhiReporter /></Suspense></LoadBoundary>;
  }
  return <WorkspaceApp fragment={fragment} setFragment={setFragment} />;
}

function WorkspaceApp({ fragment, setFragment }: { fragment: string; setFragment(value: string): void }) {
  const local = localHost();
  const route = browserRoute(fragment);
  const query = new URLSearchParams(fragment.split("?")[1]);
  const [monitorTab, setMonitorTab] = useState<MonitorTab>("production");
  const [monitorRail, setMonitorRail] = useState<HTMLElement | null>(null);
  const [traceRail, setTraceRail] = useState<HTMLElement | null>(null);
  const [monitorEntry, setMonitorEntry] = useState<MonitorEntry>("waiting");
  const [monitorProgress, setMonitorProgress] = useState({ loaded: 0, total: 0 });
  const [monitorPanelOpen, setMonitorPanelOpen] = useState(true);
  const [hasMonitorVoice, setHasMonitorVoice] = useState(false);
  const [viewRequest, setViewRequest] = useState<AssistantRequest>();
  const assistantLink = useAssistantLink("workspace", handleAssistantRequest, local);
  const monitorLoading = route === "monitor" && (monitorEntry === "waiting" || monitorEntry === "revealing");
  const [headerShown, setHeaderShown] = useState(!monitorLoading);
  const finishMonitorEntry = useCallback((ready: boolean) => {
    setMonitorEntry(current => {
      if (current === "waiting") return ready ? "revealing" : "static";
      if (current === "revealing" && !ready) return "static";
      return current;
    });
    if (!ready) setHasMonitorVoice(true);
  }, []);
  const reportMonitorProgress = useCallback((loaded: number, total: number) => {
    setMonitorProgress({ loaded, total });
  }, []);
  const resetMonitorEntry = useCallback(() => {
    setMonitorEntry("waiting");
    setMonitorProgress({ loaded: 0, total: 0 });
  }, []);
  const recoverMonitorEntry = useCallback(() => finishMonitorEntry(false), [finishMonitorEntry]);
  const [inspectionSelection, setInspectionSelection] = useState<InspectionSelection>({ kind: "latest" });
  const [monitorTrace, setMonitorTrace] = useState(false);
  const [replayTrace, setReplayTrace] = useState(true);
  const trace = route === "monitor" ? monitorTrace : replayTrace;
  const setTrace = route === "monitor" ? setMonitorTrace : setReplayTrace;
  const [traceRecord, setTraceRecord] = useState<string | null>(null);
  const [traceStage, setTraceStage] = useState<number | null>(null);
  const [traceTab, setTraceTab] = useState<TraceTab>("scene");
  const [liveTrace, setLiveTrace] = useState<{ cycle: string; stage?: string; points: TracePoint[]; error: boolean } | null>(null);
  const viewingPointCloud = route === "replay" && traceTab === "cloud";
  const [cycles, setCycles] = useState<CycleSummary[]>([]);
  const [historyResult, setHistoryResult] = useState<"loading" | "ready" | "error">("loading");
  const [historyAttempt, retryHistory] = useState(0);
  const [sceneReady, setSceneReady] = useState(false);
  const [sceneRequested, setSceneRequested] = useState(false);
  const [active, setActive] = useState(DEFAULT_BUNDLE);
  const [previous, setPrevious] = useState<SceneBundle>();
  const [draft, setDraft] = useState(() => draftAt(DEFAULT_BUNDLE));
  const [selectedIds, setSelected] = useState<string[]>(["cam-01"]);
  const [savedPlan, setSavedPlan] = useState<Operation[] | null>(null);
  const [tool, setTool] = useState<Tool>("translate");
  const [snap, setSnap] = useState(true);
  const [exchange, setExchange] = useState<"import" | "export">("import");
  const [publishing, setPublishing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [blueprintTelemetry, setBlueprintTelemetry] = useState<BlueprintLiveTelemetry | null>(null);
  const [localAnnouncements, setLocalAnnouncements] = useState<OperationAnnouncement[]>([]);
  const [inspectionDisplaySeconds, setInspectionDisplaySeconds] = useState(readInspectionDisplaySeconds);
  useEffect(() => watchInspectionDisplaySeconds(setInspectionDisplaySeconds), []);
  function saveInspectionDisplay(seconds: number) {
    setInspectionDisplaySeconds(seconds);
    return storeInspectionDisplaySeconds(seconds);
  }
  const announceLocal = useCallback((event: OperationAnnouncement) => {
    setLocalAnnouncements(events => [...events.slice(-31), event]);
  }, []);
  const lastSimulatedState = useRef<BlueprintLiveTelemetry["goShuchu"]>(undefined);
  const runtime = useRef<Runtime | null>(null);
  const dismissMonitorLoading = useCallback(() => {
    runtime.current?.startMonitorIntro();
    setMonitorEntry("enter");
    setHasMonitorVoice(true);
  }, []);
  const edited = useRef(false);
  const saving = useRef(false);
  const feed = useTelemetry();
  const { subscribe, getConnection, getSnapshot, getWorkcell, getAbbLive, readFrame: liveRead, samples } = feed;
  const usesFrameUi = route === "monitor" || route === "replay";
  const connection = useSyncExternalStore(subscribe, getConnection);
  const workcell = useSyncExternalStore(subscribe, getWorkcell);
  const abbLive = useSyncExternalStore(subscribe, getAbbLive);
  const qualityAnnouncements = useSyncExternalStore(subscribe, feed.getQualityAnnouncements);
  const operationAnnouncements = useSyncExternalStore(subscribe, feed.getOperationAnnouncements);
  const announcements = useMemo(() => [...localAnnouncements, ...operationAnnouncements]
    .sort((first, next) => first.observedAtMs - next.observedAtMs), [localAnnouncements, operationAnnouncements]);
  const liveCaptureId = useSyncExternalStore(subscribe, feed.getLiveCaptureId);
  const simulationCaptureId = useSyncExternalStore(subscribe, feed.getSimulationCaptureId);
  const ioDebugEnabled = workcell?.ioDebugEnabled ?? false;
  const simulatedInspection = ioDebugEnabled ? qualityAnnouncements.reduce<QualityAnnouncement | undefined>((latest, event) =>
    event.source === "simulation" && (!latest || event.capturedAt >= latest.capturedAt) ? event : latest, undefined) : undefined;
  const forcedRobotState = workcell?.blueprintIoPoints?.find(point => point.address === PLC_START_SIGNAL)?.override;
  const simulatedRobotState = !ioDebugEnabled ? undefined : typeof forcedRobotState === "number"
    ? forcedRobotState as BlueprintLiveTelemetry["goShuchu"]
    : blueprintTelemetry?.mode === "debug" ? blueprintTelemetry.goShuchu : undefined;
  useEffect(() => {
    const previous = lastSimulatedState.current;
    lastSimulatedState.current = simulatedRobotState;
    const text = robotStateSpeech(simulatedRobotState);
    if (!local || !text || simulatedRobotState === previous) return;
    announceLocal({ id: crypto.randomUUID(), text, observedAtMs: Date.now(), kind: "stage" });
  }, [announceLocal, local, simulatedRobotState]);
  const openIoDebug = local && route === "monitor" && query.get("panel") === "io-debug";
  const telemetry = useSyncExternalStore(usesFrameUi ? subscribe : ignoreUpdates, usesFrameUi ? getSnapshot : noSnapshot);
  const player = usePlayer(usesFrameUi);
  const pin = player.pin;
  const followLive = player.follow;
  const liveFrame = telemetry?.frame ?? null;
  const liveTraceId = liveFrame?.cycleId || workcell?.liveCycleId || undefined;
  const playback = player.playback;
  const showScene = route === "monitor" || (route === "replay" && !viewingPointCloud) || route === "editor";
  // Fetch the renderer while the workspace and monitor UI load. Keep WebGL creation after paint.
  useEffect(() => {
    if (showScene) void loadScene().catch(() => {}); // SceneCanvas handles a failed import on mount.
  }, [showScene]);
  useEffect(() => {
    if (route !== "monitor" || !sceneReady) return;
    let current = true;
    void previewUrls(active).then(urls => {
      if (!current) return;
      for (const url of urls) preload(url, { as: "fetch", crossOrigin: "anonymous", fetchPriority: "low" });
    });
    return () => { current = false; };
  }, [route, sceneReady, active]);
  const startScene = useCallback(() => setSceneRequested(true), []);
  const latestIsHistory = cycles.length > 0 && traceRecord === null &&
    (telemetry?.operation === "idle" || connection === "offline");
  const latestReplayId = latestIsHistory ? cycles[0]?.cycleId : undefined;
  const showHistory = traceRecord !== null || latestIsHistory;
  const instances = draft.present.document.instances;
  const selected = useMemo(() => selectedIds.filter(id => instances.some(instance => instance.id === id)), [instances, selectedIds]);

  const navigate = useCallback((destination: Route, query?: URLSearchParams) => {
    const next = destination + (query ? "?" + query.toString() : "");
    setFragment(next);
    if (location.hash.slice(1) !== next) location.hash = next;
  }, [setFragment]);

  useEffect(() => {
    if (!monitorLoading) setHeaderShown(true);
  }, [monitorLoading]);

  useEffect(() => {
    if (openIoDebug && ioDebugEnabled) {
      setMonitorTab("io-debug");
      setMonitorPanelOpen(true);
    } else if (!ioDebugEnabled) {
      setMonitorTab(current => current === "io-debug" ? "production" : current);
    }
  }, [ioDebugEnabled, openIoDebug]);

  useEffect(() => {
    if (route === "monitor") return;
    resetMonitorEntry();
    setMonitorPanelOpen(true);
  }, [route, resetMonitorEntry]);

  useEffect(() => {
    let current = true;
    readWorkspace().then(({ revisions, workPlan, notice }) => {
      if (!current) return;
      const published = revisions.active;
      const plan = validateWorkPlan(workPlan ?? published.document.workPlan ?? DEFAULT_WORK_PLAN);
      setActive(published);
      setPrevious(revisions.previous);
      if (notice) setProblem(notice);
      if (!edited.current) {
        if (workPlan !== undefined || published.document.workPlan) setSavedPlan(plan);
        setDraft(draftAt({ ...published, document: { ...published.document, workPlan: plan } }));
      }
    }).catch(error => {
      if (current) setProblem(`无法完整加载仓库场景。${error instanceof Error ? error.message : ""}`);
    }).finally(() => {
      if (current) setSceneReady(true);
    });
    return () => { current = false; };
  }, []);

  useEffect(() => {
    if (route !== "replay") return;
    const controller = new AbortController();
    getCycles(controller.signal).then(list => {
      if (controller.signal.aborted) return;
      setCycles(list);
      setHistoryResult("ready");
    }).catch(() => {
      if (!controller.signal.aborted) setHistoryResult("error");
    });
    return () => controller.abort();
  }, [route, liveTraceId, connection, historyAttempt]);

  useEffect(() => {
    if (route !== "replay" || traceRecord !== null) return;
    if (latestReplayId) void pin(latestReplayId, 0, false, 1, true);
    else followLive();
  }, [route, traceRecord, latestReplayId, pin, followLive]);

  const readPlayback = player.readFrame;
  const frame = playback ? readPlayback() : liveFrame;
  const history = playback?.cycle ?? null;
  const editing = route === "editor";
  const mode: Mode = route === "replay" && showHistory ? "replay" : route === "monitor" && playback ? "paused" : "following";
  const traceCycle = showHistory && playback?.cycle.cycleId === (traceRecord ?? latestReplayId)
    ? playback?.cycle : undefined;
  const traceFrame = showHistory ? traceCycle ? readPlayback() : null : liveFrame;
  const traceStages = useMemo(() => traceCycle ? replayStages(traceCycle) : [], [traceCycle]);
  const currentTraceStage = currentReplayStage(traceStages, player.elapsed, traceCycle?.duration ?? 0);
  const historicalStage = traceStages[currentTraceStage]?.stage
    ?? traceCycle?.events.filter(event => event.type === "stage" && event.at <= player.elapsed).at(-1)?.stage
    ?? traceFrame?.stage ?? traceCycle?.events.find(event => event.type === "stage")?.stage ?? traceCycle?.frames[0]?.stage;
  const liveStage = STEPS.findIndex(step => step.id === workcell?.liveStage);
  const stageIndex = showHistory ? STEPS.findIndex(step => step.id === historicalStage)
    : traceStage ?? traceFrame?.stageIndex ?? Math.max(0, liveStage);
  const stageName = STEPS[stageIndex]?.id;
  const requestedTraceStage = viewingPointCloud ? undefined : stageName;
  useEffect(() => {
    if (route !== "replay" || showHistory || !liveTraceId || (!viewingPointCloud && !requestedTraceStage)) return;
    const controller = new AbortController();
    let loading = false;
    const readTrace = async () => {
      if (loading) return;
      loading = true;
      try {
        const points = await getTracePoints(liveTraceId, controller.signal, requestedTraceStage);
        if (!controller.signal.aborted) {
          setLiveTrace({ cycle: liveTraceId, stage: requestedTraceStage, points, error: false });
        }
      } catch {
        if (!controller.signal.aborted) setLiveTrace(current => ({
          cycle: liveTraceId, stage: requestedTraceStage, error: true,
          points: current?.cycle === liveTraceId && current.stage === requestedTraceStage ? current.points : [],
        }));
      } finally { loading = false; }
    };
    void readTrace();
    const timer = window.setInterval(readTrace, viewingPointCloud ? 2000 : 10000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [route, showHistory, liveTraceId, requestedTraceStage, viewingPointCloud]);
  const matchingLiveTrace = liveTrace?.cycle === liveTraceId && liveTrace?.stage === requestedTraceStage ? liveTrace : null;
  const stageTracePoints = useMemo(() => {
    if (route !== "replay" || viewingPointCloud || !stageName) return noTracePoints;
    if (showHistory) return traceCycle?.tracePoints?.filter(point => point.stage === stageName) ?? noTracePoints;
    return matchingLiveTrace?.points ?? noTracePoints;
  }, [route, viewingPointCloud, stageName, showHistory, traceCycle, matchingLiveTrace]);
  const displayedTraceId = showHistory ? traceRecord ?? latestReplayId : liveTraceId;
  const cloudPoints = (showHistory ? traceCycle?.tracePoints : matchingLiveTrace?.points) ?? noTracePoints;
  const cloudMessage = !displayedTraceId ? "暂无作业" :
    showHistory ? (player.error ? "无法读取作业轨迹" : traceCycle ? "该作业暂无 TCP 轨迹点" : "正在读取作业轨迹…") :
      matchingLiveTrace?.error ? "暂时无法读取作业轨迹，正在重试" : "正在等待作业的 TCP 轨迹点…";
  const stageSamples = route !== "replay" ? noFrames : (showHistory ? traceCycle?.frames ?? noFrames : samples.current)
    .filter(sample => sample.stageIndex === stageIndex && (showHistory || sample.cycleId === liveTraceId && sample.elapsed <= (liveFrame?.elapsed ?? -1)));
  const sectionFrame = traceFrame?.stageIndex === stageIndex ? traceFrame : showHistory ? null : stageSamples.at(-1) ?? null;
  const pinnedSection = route === "replay" && !showHistory && traceStage !== null && liveFrame?.stageIndex !== stageIndex ? sectionFrame : undefined;
  const readLiveScene = route === "replay" ? !showHistory && pinnedSection === undefined : !playback;
  const read = useCallback(() => route === "replay"
    ? showHistory ? traceCycle ? readPlayback() : null : pinnedSection === undefined ? liveRead() : pinnedSection
    : playback ? readPlayback() : liveRead(),
    [route, showHistory, traceCycle, pinnedSection, playback, readPlayback, liveRead]);

  const resume = useCallback(() => {
    followLive();
    setInspectionSelection(selection => selection.kind === "operation" || selection.kind === "announcement" ? { kind: "latest" } : selection);
    setProblem(null);
    navigate("monitor");
  }, [followLive, navigate]);

  function openMonitorTab(tab: MonitorTab) {
    if (route !== "monitor") navigate("monitor");
    setMonitorTab(tab);
    setMonitorPanelOpen(true);
  }

  function showAnnouncement(inspectionId: string) {
    const event = qualityAnnouncements.find(item => item.id === inspectionId);
    if (!event?.imageUrl) throw new Error("主屏已无法取得这次质检的照片。");
    setInspectionSelection({ kind: "announcement", event });
    openMonitorTab("inspection");
  }

  async function handleAssistantRequest(request: AssistantRequest) {
    switch (request.type) {
      case "command":
        if (request.commandId.startsWith("show_") || request.commandId === "expand_panel" || request.commandId === "focus_robot") {
          setViewRequest(request);
        }
        return handleVoiceCommand(request.commandId);
      case "trace": {
        if (route !== "replay") return "请先在主屏打开轨迹点云，选择要查询的工序。";
        const answer = answerTraceQuestion(request.question, sectionFrame, stageSamples, traceCycle);
        return [answer.title, answer.text].filter(Boolean).join("\n");
      }
      case "evidence":
        if (request.inspectionId) showAnnouncement(request.inspectionId);
        else showCapture(request.shot, request.cycleId);
        setViewRequest(request);
        return "已在主屏打开质检证据。";
      case "conversation":
        await selectConversation(request.conversationId);
        return "已切换对话。";
    }
  }

  async function handleVoiceCommand(commandId: string) {
    switch (commandId) {
      case "show_overview":
        resume();
        openMonitorTab("production");
        runtime.current?.resetView(true);
        return "已切换到全景监控";
      case "show_replay":
        nav("replay");
        return "已切换到轨迹点云";
      case "show_editor":
        navigate("editor");
        return "已切换到场景编辑";
      case "show_blueprint":
        navigate("blueprint");
        return "已打开作业蓝图";
      case "show_communication":
        navigate("communication");
        return "已切换到后端通信";
      case "show_developer":
        openDeveloper("camera");
        return "已打开 AI 实验室";
      case "show_dev_operation":
        openDeveloper("operation");
        return "已打开真实作业配置";
      case "show_dev_camera":
        openDeveloper("camera");
        return "已打开 USB 相机";
      case "show_dev_samples":
      case "show_dev_files":
        openDeveloper("photo");
        return "已打开照片质检";
      case "show_dev_comparison":
        openDeveloper("comparison");
        return "已打开同图调参";
      case "show_dev_history":
        openDeveloper("history");
        return "已打开质检历史";
      case "show_dev_speech":
        openDeveloper("speech");
        return "已打开语音回复配置";
      case "show_exchange":
        setExchange("import");
        navigate("exchange");
        return "已打开场景导入导出";
      case "show_production":
        openMonitorTab("production");
        return "已打开产品监控";
      case "show_inspection":
        openMonitorTab("inspection");
        return "已打开视觉质检";
      case "show_program_monitor":
        openMonitorTab("program");
        return "已打开程序监控";
      case "show_hmi":
        openMonitorTab("hmi");
        return "已打开 HMI 监控";
      case "show_io_debug":
        if (ioDebugEnabled) {
          openMonitorTab("io-debug");
          return "已打开 I/O 调试";
        }
        openDeveloper("operation");
        return "当前未开启 I/O 调试，已为你打开真实作业配置。";
      case "focus_robot":
        if (route !== "monitor" && route !== "replay") navigate("monitor");
        if (!runtime.current?.focusRobot()) return "已切换到监控视图，正在等待场景就绪。";
        return "视角已聚焦到机器人";
      case "reset_view":
        runtime.current?.resetView(true);
        return "已复位三维视角";
      case "show_trace":
        setTrace(true);
        return "已开启 TCP 轨迹显示";
      case "hide_trace":
        setTrace(false);
        return "已关闭 TCP 轨迹显示";
      case "toggle_trace":
        setTrace(current => !current);
        return "已切换 TCP 轨迹显示";
      case "collapse_panel":
        setMonitorPanelOpen(false);
        return "已收起监控面板";
      case "expand_panel":
        if (route !== "monitor") navigate("monitor");
        setMonitorPanelOpen(true);
        return "已展开监控面板";
      case "blueprint_start":
        await controlBlueprintRun("start");
        return `作业蓝图已就绪，等待模拟 机器人 ${PLC_START_SIGNAL} 启动`;
      case "blueprint_pause":
        await controlBlueprintRun("pause");
        return "已暂停作业蓝图运行";
      case "blueprint_stop":
        await controlBlueprintRun("stop");
        return "已停止作业蓝图并复位";
      case "theme_dark":
        applyTheme("dark");
        return "已切换到深色主题";
      case "theme_light":
        applyTheme("light");
        return "已切换到浅色主题";
      case "toggle_theme": {
        const next = toggleTheme();
        return next === "dark" ? "已切换到深色主题" : "已切换到浅色主题";
      }
      case "end_session":
        return "好的，有需要请再说「你好小智」。";
      default:
        return "工作站未绑定此指令";
    }
  }

  function nav(destination: Workspace) {
    if (destination === "monitor") resume();
    else if (destination === "replay") {
      followLive();
      setTraceRecord(null);
      setTraceStage(null);
      setProblem(null);
      navigate("replay");
    } else navigate(destination);
  }

  function replay(cycleId: string) {
    setTraceRecord(cycleId);
    navigate("replay");
    void pin(cycleId, frame?.cycleId === cycleId ? frame.elapsed : 0, false, 1, true);
  }

  function changeTraceRecord(cycleId: string | null) {
    setTraceRecord(cycleId);
    setTraceStage(null);
    followLive();
    if (cycleId !== null) void pin(cycleId, 0, false, 1, true);
  }

  async function removeTraceRecord(cycleId: string) {
    await deleteCycle(cycleId);
    setCycles(records => records.filter(record => record.cycleId !== cycleId));
    if ((traceRecord ?? latestReplayId) === cycleId) changeTraceRecord(null);
    retryHistory(attempt => attempt + 1);
  }

  function onHistoryCleared() {
    setCycles([]);
    changeTraceRecord(null);
    setLiveTrace(null);
    setInspectionSelection({ kind: "latest" });
    setLocalAnnouncements([]);
    resetAssistantHistory();
    if (query.has("record")) openDeveloper(visionView);
  }

  function showCapture(seq: 1 | 2, cycleId?: string) {
    setMonitorPanelOpen(true);
    setMonitorTab("inspection");
    const id = cycleId ?? frame?.cycleId;
    setInspectionSelection({ kind: "operation", cycleId: cycleId ?? (route === "replay" ? id : undefined), shot: seq });
    if (id) {
      const cycle = player.playback?.cycle;
      const captures = cycle?.cycleId === id ? cycle.captures : frame?.cycleId === id ? frame.captures : [];
      const at = captures.find(shot => shot.captureSeq === seq && (!cycle?.decisionInspectionId || shot.sessionId === cycle.decisionInspectionId))?.at;
      if (cycle?.cycleId === id) {
        if (at != null) player.seek(at);
      } else if (cycles.some(record => record.cycleId === id)) void pin(id, at ?? 0);
    }
    if (route !== "monitor") navigate("monitor");
  }

  function openDeveloper(tool: DeveloperTool) {
    navigate("developer", new URLSearchParams({ tool }));
  }

  const commit = useCallback((update: SceneBundle | ((current: SceneBundle) => SceneBundle)) => {
    if (saving.current) return;
    edited.current = true;
    setDraft(state => {
      const present = typeof update === "function" ? update(state.present) : update;
      if (present === state.present) return state;
      return {
        past: [...state.past.slice(-19), state.present], present, future: [],
      };
    });
  }, []);

  const undo = useCallback(() => setDraft(state => {
    const prior = state.past.at(-1);
    return prior ? { past: state.past.slice(0, -1), present: prior, future: [state.present, ...state.future] } : state;
  }), []);

  const redo = useCallback(() => setDraft(state => {
    const future = state.future[0];
    return future ? { past: [...state.past, state.present], present: future, future: state.future.slice(1) } : state;
  }), []);

  const patch = useCallback((id: string, value: Partial<Instance>) => {
    commit(bundle => ({
      ...bundle, document: {
        ...bundle.document, instances: bundle.document.instances.map(item => item.id === id ? { ...item, ...value } : item),
      },
    }));
  }, [commit]);

  function select(id: string | null, multiple = false) {
    if (!id) setSelected([]);
    else if (!multiple) setSelected([id]);
    else setSelected(ids => ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id]);
  }

  function patchSelection(update: (item: Instance) => Partial<Instance>) {
    const ids = new Set(selected);
    commit(bundle => ({ ...bundle, document: { ...bundle.document,
      instances: bundle.document.instances.map(item => ids.has(item.id) ? { ...item, ...update(item) } : item),
    } }));
  }

  const editSelection: SceneEditorProps["editSelection"] = update => {
    if (!selected.length || saving.current) return;
    setProblem(null);
    try {
      const next = update(draft.present.document, new Set(selected));
      commit({ ...draft.present, document: next.document });
      setSelected(next.selection);
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "无法修改所选模型");
    }
  };

  function addAsset(id: string, spot?: Vec3) {
    if (saving.current) return;
    if (instances.length >= 128) { setProblem("模型数量已达 128 项上限"); return; }
    const asset = draft.present.document.assets.find(a => a.id === id) ?? ASSETS.find(a => a.id === id);
    if (!asset) return;
    const anchor = draft.present.document.anchors.find(a => a.id === "table.top");
    const attach = anchor && asset.kind !== "table";
    const grid = (n: number) => Math.round(n * 100) / 100;
    const offset = (draft.present.document.instances.filter(i => i.assetId === asset.id).length % 8) * 0.17;
    const target: Vec3 = spot ? [...spot] : [offset - 0.32, attach ? anchor.position[1] : 0, -0.12];
    if (snap && attach) {
      target[0] = grid(clamp(target[0], -2.42, 3.36));
      target[1] = anchor.position[1];
      target[2] = grid(clamp(target[2], -0.39, 0.39));
    }
    const item = newInstance(asset, target, attach ? anchor.ownerId : null, snap && attach ? anchor.id : null);
    commit(bundle => ({
      ...bundle,
      document: {
        ...bundle.document,
        assets: bundle.document.assets.some(a => a.id === id) ? bundle.document.assets : [...bundle.document.assets, asset],
        instances: [...bundle.document.instances, item],
      },
    }));
    setSelected([item.id]);
  }

  async function publish() {
    if (saving.current || !sceneReady) return;
    saving.current = true;
    setProblem(null);
    setPublishing(true);
    try {
      validateDocument(draft.present.document);
      const saved = await publishRevision(draft.present, active);
      setActive(saved.active);
      setPrevious(saved.previous);
      setSavedPlan(saved.active.document.workPlan ?? DEFAULT_WORK_PLAN);
      setDraft(draftAt(saved.active));
      resume();
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "无法发布场景");
    } finally {
      saving.current = false;
      setPublishing(false);
    }
  }

  const workPlan = draft.present.document.workPlan ?? DEFAULT_WORK_PLAN;

  function updatePlan(workPlan: Operation[]) {
    commit(bundle => ({ ...bundle, document: { ...bundle.document, workPlan: validateWorkPlan(workPlan) } }));
  }

  async function persistPlan() {
    if (saving.current || !sceneReady) return;
    saving.current = true;
    setProblem(null);
    try {
      await saveWorkPlan(workPlan);
      setSavedPlan(workPlan);
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "无法保存作业蓝图");
    } finally {
      saving.current = false;
    }
  }

  async function rollback() {
    if (!previous) return;
    const saved = await publishRevision(previous, active);
    setActive(saved.active);
    setPrevious(saved.previous);
    setSavedPlan(saved.active.document.workPlan ?? DEFAULT_WORK_PLAN);
    setDraft(draftAt(saved.active));
  }

  function swapScene(bundle: SceneBundle) {
    commit(bundle);
    const first = bundle.document.instances.find(i => i.id === "cam-01") ?? bundle.document.instances[0];
    setSelected(first ? [first.id] : []);
    setProblem(null);
    navigate("editor");
  }

  const inspectionPage = route === "vision" || route === "developer";
  const requestedTool = query.get("tool");
  const visionTool = requestedTool === "samples" || requestedTool === "files" ? "photo" : requestedTool;
  const visionView = route === "vision" ? "camera" : developerTools.find(tool => tool.id === visionTool)?.id ?? "camera";
  const workspace = route === "vision" ? "developer" : route === "exchange" ? "editor" : route;

  const monitorLoadError = route === "monitor" ? recoverMonitorEntry : undefined;
  const scene = showScene && sceneRequested && (sceneReady ? <LoadBoundary scene onError={monitorLoadError}>
    <Suspense fallback={monitorLoading ? null : <LoadingPanel message="正在加载三维场景…" scene />}>
      <SceneCanvas bundle={editing ? draft.present : active} runtime={runtime} editing={editing}
        onReferencePoint={(id, point) => {
          patch(id, { referenceCheck: { point } });
          select(id, false);
        }}
        framing={route === "monitor" ? "monitor" : route === "replay" ? "trace" : "editor"}
        framingRail={route === "monitor" ? monitorRail : route === "replay" ? traceRail : null} monitorLoading={monitorLoading}
        selected={editing ? selected : noSelection} tool={tool} snap={snap} trace={trace}
        readFrame={read} readIo={readLiveScene ? getWorkcell : noSnapshot}
        conveyorDirections={workcell?.conveyorDirections}
        readAbbLive={() => readLiveScene ? getAbbLive() : null}
        readPlcRegisters={() => readLiveScene ? feed.getPlcRegisters() : null}
        readPlcIo={() => readLiveScene ? feed.getPlcIO() : null}
        onBlueprintTelemetry={setBlueprintTelemetry}
        history={route === "replay" ? traceCycle ?? null : history}
        readHistoryTime={route === "replay" && traceCycle ? player.readTime : undefined}
        stageSamples={stageSamples} stageTracePoints={stageTracePoints} onSelect={select}
        onTransform={(id: string, value: Transform) => patch(id, value)} onAsset={addAsset}
        onMonitorEntry={finishMonitorEntry} onMonitorProgress={reportMonitorProgress}
        onMonitorRetry={resetMonitorEntry} />
    </Suspense>
  </LoadBoundary> : !monitorLoading && <LoadingPanel message="正在读取场景版本…" scene />);

  const monitorReadings = {
    mode, frame, workcell, abbLive: playback ? null : abbLive, plcIO: playback ? null : telemetry?.plcIO ?? null,
  };
  const content = inspectionPage ? <DeveloperWorkbench view={visionView} query={query} onToolChange={openDeveloper}
      feed={feed} onBlueprint={() => navigate("blueprint")}
      displaySeconds={inspectionDisplaySeconds} onSaveDisplaySeconds={saveInspectionDisplay} onHistoryCleared={onHistoryCleared} /> :
      route === "communication" ? <Communication connection={connection} feed={feed}
        plan={workcell?.plan ?? null} /> :
      route === "editor" ? <SceneEditor feed={feed} scene={draft.present} viewport={scene} selected={selected} tool={tool} snap={snap}
      motionBindings={id => runtime.current?.motionBindings(id)}
      loading={publishing} ready={sceneReady}
      canUndo={Boolean(draft.past.length)} canRedo={Boolean(draft.future.length)}
      select={select} selectAll={() => setSelected(instances.map(item => item.id))} editSelection={editSelection}
      setTool={setTool} toggleSnap={() => setSnap(s => !s)} patch={patch} patchSelection={patchSelection}
      add={addAsset} undo={undo} redo={redo} reset={() => runtime.current?.resetView()}
      preview={() => runtime.current?.previewSelected()} exchange={action => { setExchange(action); navigate("exchange"); }}
      publish={() => void publish()} /> :
      route === "blueprint" ? <div className="blueprint-page">
        {sceneReady ? <Blueprint feed={feed} plan={workPlan} update={updatePlan} saved={savedPlan === workPlan}
          onSave={() => void persistPlan()} onOpenSimulation={() => { followLive(); openMonitorTab("production"); }} />
          : <LoadingPanel message="正在读取作业蓝图…" />}
      </div> :
      route === "exchange" ? <Exchange bundle={draft.present} focus={exchange} onApply={swapScene} back={() => navigate("editor")}
        canRollback={Boolean(previous)} rollback={rollback} /> :
      route === "replay" ? <TraceWorkbench registerRail={setTraceRail} frame={sectionFrame} stage={stageIndex} samples={stageSamples}
        archivedPoints={stageTracePoints.length}
        tab={traceTab} onTab={setTraceTab} traceId={displayedTraceId} cloudPoints={cloudPoints} cloudMessage={cloudMessage}
        reviewing={showHistory} following={traceStage === null} recordId={traceRecord}
        historyResult={historyResult} cycles={cycles} cycle={traceCycle}
        replayStages={traceStages} currentReplayStage={currentTraceStage}
        elapsed={player.elapsed} playing={player.playing} loading={player.loading} speed={player.playback?.speed ?? 1} trace={trace}
        onRecord={changeTraceRecord}
        onDeleteRecord={removeTraceRecord}
        onRetry={() => { setHistoryResult("loading"); retryHistory(attempt => attempt + 1); }}
        onStage={index => {
          if (!showHistory) { setTraceStage(index); return; }
          const stage = STEPS[index].id;
          const at = traceStages.find(item => item.stage === stage)?.start;
          if (at !== undefined) player.seek(at);
        }} onFollow={() => setTraceStage(null)}
        onTrace={() => setTrace(value => !value)} onReset={() => runtime.current?.resetView()}
        onToggle={player.toggle} onStep={() => player.seek(player.elapsed + 0.1)} onSpeed={player.changeSpeed} onSeek={player.seek}
        onEvidence={showCapture} /> :
      <Monitor {...monitorReadings}
        plcRegisters={playback ? null : telemetry?.plcRegisters ?? null} entry={monitorEntry}
        lastPlcReadings={playback ? null : feed.getLastPlcReadings()}
        panelOpen={monitorPanelOpen} setPanelOpen={setMonitorPanelOpen}
        tab={monitorTab} setTab={setMonitorTab} registerRail={setMonitorRail}
        inspectionSelection={inspectionSelection} setInspectionSelection={setInspectionSelection}
        simulatedInspection={simulatedInspection}
        playbackCycle={player.playback?.cycle} showCapture={showCapture}
        trace={trace}
        blueprintTelemetry={blueprintTelemetry}
        onTrace={() => setTrace(s => !s)} onReset={() => runtime.current?.resetView(true)}
        onAddPcb={() => runtime.current?.addPcb() ?? false}
        onResetPcbs={() => runtime.current?.resetPcbs()}
        onStageHover={index => runtime.current?.highlightStage(index)} onStageFocus={index => runtime.current?.focusStage(index)}
        onResume={resume} onReplay={replay}
        onOpenBlueprint={() => navigate("blueprint")} />;

  const viewingAnnouncement = route === "monitor" && monitorPanelOpen && monitorTab === "inspection" && inspectionSelection.kind === "announcement";
  const page = <LoadBoundary key={route} onError={monitorLoadError}>
    <Suspense fallback={monitorLoading ? null : <LoadingPanel message="正在加载页面…" />}>
      {content}
      {showScene && !sceneRequested && <StartSceneAfterPaint start={startScene} />}
    </Suspense>
  </LoadBoundary>;

  return <Tabs asChild activationMode="manual" className={"app route-" + route} value={workspace} onValueChange={value => {
    const destination = workspaceTabs.find(tab => tab.id === value);
    if (destination) nav(destination.id);
  }}>
    <main data-monitor-entry={route === "monitor" ? monitorEntry : undefined}>
      <CameraSystem enabled={local && (Boolean(simulationCaptureId) || (!ioDebugEnabled && workcell?.plc === "online") ||
        (inspectionPage && visionView === "camera") || (route === "monitor" && monitorTab === "inspection" && inspectionSelection.kind === "latest"))}
        triggerId={local ? liveCaptureId : null} simulationCaptureId={local ? simulationCaptureId : null} onAnnouncement={announceLocal}>
      {!editing && scene}
      <div className="world-gradient" />
      <Header workspace={workspace} connection={connection} workcell={workcell} abbLive={abbLive}
        assistantLink={local ? assistantLink : undefined} inert={monitorLoading && !headerShown} />
      {workspace === "developer"
        ? <section className="workspace-panel" aria-label="AI 实验室">{page}</section>
        : <TabsContent value={workspace} className="workspace-panel">{page}</TabsContent>}
      {local && (!monitorLoading || hasMonitorVoice) && <LoadBoundary fallback={null}>
        <Suspense fallback={null}>
          <MonitorAssistant
            workspace={assistantLink}
            viewRequest={viewRequest}
            connection={connection}
            active
            visible={!monitorLoading}
            frame={route === "replay" ? sectionFrame : frame}
            contextCycleId={route === "replay" ? displayedTraceId ?? undefined : undefined}
            contextStage={route === "replay" && !viewingPointCloud ? stageName : undefined}
            workcell={workcell}
            qualityAnnouncements={qualityAnnouncements}
            operationAnnouncements={announcements}
            onEvidence={showCapture}
            onInspection={showAnnouncement}
            onCommand={handleVoiceCommand}
            answerQuestion={route === "replay" ? text => answerTraceQuestion(text, sectionFrame, stageSamples, traceCycle) : undefined}
          />
        </Suspense>
      </LoadBoundary>}
      {!viewingAnnouncement && <LiveInspectionPreview events={qualityAnnouncements} seconds={inspectionDisplaySeconds} simulation={ioDebugEnabled} />}
      {monitorLoading && <MonitorLoading {...monitorProgress} revealing={monitorEntry === "revealing"}
        onDismissed={dismissMonitorLoading} />}
      {(problem || player.error) && <div className="app-notice"><Notice>{problem || player.error}</Notice></div>}
      </CameraSystem>
    </main>
  </Tabs>;
}
