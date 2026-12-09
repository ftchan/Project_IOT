import { ArrowUp, History, Mic, MicOff, Plus, Settings2, Square, SquarePen, Trash2, Volume1, Volume2, VolumeX, X } from "lucide-react";
import { AnimatePresence, domAnimation, LazyMotion, useReducedMotion } from "motion/react";
import { div as MotionDiv } from "motion/react-m";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties,
  type KeyboardEvent, type PointerEvent } from "react";
import { AnimatedCircularProgressBar } from "@/components/ui/animated-circular-progress-bar";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import { productionReportWording } from "../lib/reportWording";
import { clamp, fmtTime, STEPS, type Frame, type OperationAnnouncement, type QualityAnnouncement, type WorkcellStatus } from "../sim/types";
import { robotStateSpeech } from "../sim/workcellIo";
import { Button, formatBeijingDateTime } from "./common";
import { AssistantVoicePicker } from "./AssistantVoicePicker";
import { InspectionEvidenceCard } from "./InspectionEvidence";
import { PhotoViewerDialog, type OpenPhotoPreview, type PhotoPreviewSelection } from "../vision/PhotoPreview";
import { addAssistantTurn, addInspectionTurn, deleteConversation, finishAssistantTurn, getAssistantHistory, previewAssistantTurn,
  refreshAssistantConversations, restoreAssistantHistory, selectConversation, startNewConversation,
  subscribeAssistantHistory, type AssistantConversation, type AssistantReply as Reply, type AssistantTurn } from "./assistantHistory";
import { askOperationData, defaultPlayback, loadContextWindow, loadPlaybackSettings, loadRuleAnswer, matchSpeechText,
  type RuleMatch, type SpeechMatch, type TokenUsage } from "./speechReplies";
import { useLocalSpeech, type SpeechCommandHandler } from "./useLocalSpeech";
import { useSpeechPlayback } from "./useSpeechPlayback";
import "./assistant-drawer.css";

const readbackKey = "iot.speech.readback";
const autoSpeakKey = "iot.speech.auto-speak-answers";
const wakeListeningKey = "iot.speech.wake-listening";
const qualitySpeechKey = "iot.quality.speech";
const noQualityAnnouncements: QualityAnnouncement[] = [];
const noOperationAnnouncements: OperationAnnouncement[] = [];
const tokenNumber = new Intl.NumberFormat("zh-CN");
const contextPercent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
const minVisibleContextArc = 4;
const reportTimestamp = /(?<!\d)\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?(?!\d)/gi;
const unfinishedTimestamp = /(?<!\d)\d{4}-\d{2}-\d{2}T[\d:.+-]*$/i;
const widthKey = "iot.monitor.assistant-width";
const minWidth = 360;
const maxWidthRatio = 0.9;
const fixedReplyDelay = 550;
const bubbleEase = [0.22, 1, 0.36, 1] as const;
const stoppedStatus: Partial<Record<string, string>> = {
  no_speech: "未听到语音，点击麦克风重试",
  idle_timeout: "监听已结束，点击麦克风继续",
  end_session: "对话已结束，点击麦克风继续",
};

function cancelAssistantRequests(requests: Map<string, AbortController>) {
  for (const [id, request] of requests) {
    request.abort();
    finishAssistantTurn(id, { text: "回复已取消。" });
  }
  requests.clear();
}

function readAssistantWidth() {
  try {
    const value = Number(localStorage.getItem(widthKey));
    if (Number.isFinite(value) && value >= minWidth) return Math.round(value);
  } catch { /* Keep the default when storage is unavailable. */ }
  return undefined;
}

function assistantWidthLimit() {
  return Math.max(minWidth, Math.floor(window.innerWidth * maxWidthRatio));
}

function defaultAssistantWidth() {
  return clamp(Math.round(window.innerWidth * 0.34), 460, 560);
}

function waitUntil(time: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const remaining = time - performance.now();
  if (remaining <= 0) return;
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      window.clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, remaining);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function analyzeWorkpiece(frame: Frame | null): Reply {
  const result = frame?.captures.find(shot => shot.captureSeq === 2);
  if (!frame) return { text: "正在等待产线数据。" };
  if (frame.source === "live" && !result) return {
    title: STEPS[frame.stageIndex]?.label ?? "现场待机",
    text: frame.cycleId ? `当前工件 ${frame.cycleId}。` : "正在接收现场设备数据。",
  };
  if (!result) return {
    title: "当前正在" + (STEPS[frame.stageIndex]?.label ?? frame.stage),
    text: productionReportWording(frame.cycleId) + " · 等待红胶复检",
  };
  const label = { ng: "胶路检查不合格", ok: "胶路检查通过", located: "已定位" }[result.result];
  const gap = result.measurements.gapMm;
  return {
    title: frame.cycleId + " " + label,
    text: result.result === "ng" && gap !== undefined
      ? result.reason + "。断点长 " + gap.toFixed(2) + " mm。"
      : result.reason,
    evidence: result,
  };
}

function formatCompactUnit(value: number, suffix: "K" | "M", decimals: number) {
  return `${Number(value.toFixed(decimals))}${suffix}`;
}

function formatContextTokens(total?: number) {
  if (total === undefined) return "—";
  if (total <= 0) return "0K";
  if (total >= 1_048_576 && total % 1_048_576 === 0) {
    return `${total / 1_048_576}M`;
  }
  if (total >= 1_000_000) {
    const millions = total / 1_000_000;
    return formatCompactUnit(millions, "M", millions < 10 ? 2 : 1);
  }
  if (total >= 4096 && total % 1024 === 0) {
    return `${total / 1024}K`;
  }
  const thousands = total / 1000;
  if (thousands < 1) {
    return formatCompactUnit(thousands, "K", thousands < 0.1 ? 2 : 1);
  }
  if (thousands < 100) {
    return formatCompactUnit(thousands, "K", 1);
  }
  return formatCompactUnit(thousands, "K", 0);
}

function formatContextRatio(ratio: number) {
  if (ratio <= 0) return "0%";
  const pct = ratio * 100;
  if (pct < 0.1) return "<0.1%";
  if (pct < 10) return `${pct.toFixed(1)}%`;
  return `${Math.round(pct)}%`;
}

function reportDateTime(date: Date, precision: "minute" | "second" = "second") {
  const [day, clock] = formatBeijingDateTime(date, precision).split(" ");
  const [year, month, dateOfMonth] = day.split(".").map(Number);
  const [hour, minute, second] = clock.split(":").map(Number);
  return `${year}年${month}月${dateOfMonth}日${hour}点${minute}分`
    + (precision === "second" ? `${second}秒` : "");
}

function formatReplyTimes(text: string, streaming = false, report = false) {
  const content = streaming ? text.replace(unfinishedTimestamp, "") : text;
  const formatted = content.replace(reportTimestamp, timestamp => {
    const iso = timestamp.replace(" ", "T").toUpperCase();
    const date = new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(iso) ? iso : `${iso}+08:00`);
    return Number.isNaN(date.getTime()) ? timestamp : reportDateTime(date, /T\d{2}:\d{2}:/.test(iso) ? "second" : "minute");
  })
    .replace(/(?:[（(] *)?(?:北京时间|上海时间|中国标准时间|中国时间|东八区(?:时间)?|协调世界时|格林尼治标准时间|当地时间|本地时间|\b(?:UTC|GMT)(?:[+-]\d{1,2}(?::[0-5]\d)?)?\b|\bCST\b)(?: *[）)])?(?: *[:：] *)?/gi, "")
    .replace(/(?<![\d:：])(\d{1,2})[:：]([0-5]\d)(?:[:：]([0-5]\d)(?:\.\d+)?)?(?![\d:：])/g,
      (_, hour: string, minute: string, second?: string) => `${Number(hour)}点${Number(minute)}分${second ? `${Number(second)}秒` : ""}`)
    .replaceAll("预设图像", "图像")
    .replace(/预设(?:样图|图(?:片)?|照片)/g, "样图");
  return report ? productionReportWording(formatted) : formatted;
}

function isProductionReply(reply?: Reply) {
  return Boolean(reply?.ai?.structured || reply?.evidence);
}

function AssistantOrb({
  size = "sm",
  active = false,
  awakened = false,
  withOrbit = false,
}: {
  size?: "sm" | "lg";
  active?: boolean;
  awakened?: boolean;
  withOrbit?: boolean;
}) {
  const frontClipId = useId();
  return (
    <span
      className="assistant-ai-orb-wrap"
      data-size={size}
      data-active={active || undefined}
      data-awakened={awakened || undefined}
      data-orbit={withOrbit || undefined}
      aria-hidden="true"
    >
      {withOrbit && (
        <svg className="assistant-orbit-svg is-back" viewBox="0 0 88 88" fill="none">
          <g className="assistant-orbit-tilt">
            <ellipse className="assistant-orbit-track" cx="44" cy="44" rx="37" ry="13.5" />
            <ellipse className="assistant-orbit-sweep" cx="44" cy="44" rx="37" ry="13.5" pathLength="100" />
          </g>
        </svg>
      )}
      <span className="assistant-ai-orb">
        <span className="assistant-ai-orb-fluid" />
        <span className="assistant-ai-orb-core" />
      </span>
      {withOrbit && (
        <>
          <svg className="assistant-orbit-svg is-front" viewBox="0 0 88 88" fill="none">
            <defs>
              <clipPath id={frontClipId}>
                <rect x="0" y="44" width="88" height="44" />
              </clipPath>
            </defs>
            <g className="assistant-orbit-tilt">
              <g clipPath={`url(#${frontClipId})`}>
                <ellipse className="assistant-orbit-track" cx="44" cy="44" rx="37" ry="13.5" />
                <ellipse className="assistant-orbit-sweep" cx="44" cy="44" rx="37" ry="13.5" pathLength="100" />
              </g>
            </g>
          </svg>
          <span className="assistant-ai-badge" data-live={awakened || active || undefined}>
            AI
          </span>
        </>
      )}
    </span>
  );
}

function AssistantContextUsage({ usage, configuredLimit }: { usage?: TokenUsage | null; configuredLimit?: number }) {
  const total = usage === undefined ? 0 : usage?.totalTokens;
  const limit = usage ? usage.contextWindowTokens : configuredLimit;
  const ratio = total !== undefined && limit ? total / limit : undefined;
  const percent = ratio === undefined ? undefined : clamp(ratio * 100, 0, 100);
  // Preserve a visible arc when the real proportion is too small to distinguish.
  const arcPercent = percent ? Math.max(minVisibleContextArc, percent) : 0;
  const tone = percent !== undefined && percent >= 90 ? "danger"
    : percent !== undefined && percent >= 70 ? "warn"
      : "normal";
  const toneColor = tone === "danger" || tone === "warn"
    ? "var(--ef-on-signal)"
    : "var(--ef-trace)";

  let details = usage === null ? "AI 接口未返回用量" : "本次会话尚无 AI 用量";
  if (total !== undefined && limit && ratio !== undefined) {
    const requestUsage = usage ? "本次 AI 请求使用 " : "";
    details = `${requestUsage}${formatContextTokens(total)} / ${formatContextTokens(limit)} tokens（${contextPercent.format(ratio)}）`;
  } else if (usage) details = `已使用 ${formatContextTokens(usage.totalTokens)} tokens，上下文上限未知`;

  return (
    <div className="assistant-context-usage" data-tone={tone} tabIndex={0}
      role={percent === undefined ? "img" : "meter"}
      aria-label={percent === undefined ? details : "AI 上下文用量"}
      aria-valuemin={percent === undefined ? undefined : 0} aria-valuemax={percent === undefined ? undefined : 100}
      aria-valuenow={percent} aria-valuetext={percent === undefined ? undefined : details}>
      <AnimatedCircularProgressBar className="size-[18px]" strokeWidth={12} value={arcPercent} showValue={false}
        gaugePrimaryColor={toneColor} gaugeSecondaryColor="var(--iot-color-progress)" />
      <span className="assistant-context-readout" aria-hidden="true">
        {ratio !== undefined ? (
          <>
            <strong className="assistant-context-percent">{formatContextRatio(ratio)}</strong>
            <span className="assistant-context-sep">│</span>
            <span className="assistant-context-tokens">{formatContextTokens(total)}/{formatContextTokens(limit)}</span>
          </>
        ) : usage ? (
          <span className="assistant-context-tokens">{formatContextTokens(total)} tokens</span>
        ) : (
          <span className="assistant-context-tokens">{usage === null ? "未返回用量" : "尚无用量"}</span>
        )}
      </span>
      <div className="assistant-context-popover" role="tooltip">
        <div className="assistant-context-popover-head">
          <span>上下文窗口</span>
          {ratio !== undefined && <strong>{contextPercent.format(ratio)}</strong>}
        </div>
        {percent !== undefined && (
          <div className="assistant-context-bar" aria-hidden="true">
            <span style={{ width: `${arcPercent}%` }} />
          </div>
        )}
        <dl className="assistant-context-breakdown">
          {total !== undefined && limit ? (
            <div>
              <dt>已用 / 上限</dt>
              <dd title={`${tokenNumber.format(total)} / ${tokenNumber.format(limit)}`}>
                {formatContextTokens(total)} / {formatContextTokens(limit)}
              </dd>
            </div>
          ) : usage ? (
            <div>
              <dt>已用总计</dt>
              <dd title={tokenNumber.format(usage.totalTokens)}>{formatContextTokens(usage.totalTokens)}</dd>
            </div>
          ) : (
            <div><dt>状态</dt><dd>{usage === null ? "接口未返回用量" : "尚无请求"}</dd></div>
          )}
          {usage && (
            <>
              <div>
                <dt>输入 (Prompt)</dt>
                <dd title={tokenNumber.format(usage.promptTokens)}>{formatContextTokens(usage.promptTokens)}</dd>
              </div>
              <div>
                <dt>输出 (Completion)</dt>
                <dd title={tokenNumber.format(usage.completionTokens)}>{formatContextTokens(usage.completionTokens)}</dd>
              </div>
            </>
          )}
        </dl>
      </div>
    </div>
  );
}

export function MonitorAssistant({ active, visible = true, frame, workcell = null, qualityAnnouncements = noQualityAnnouncements,
  operationAnnouncements = noOperationAnnouncements, contextCycleId, contextStage, onEvidence, onCommand, answerQuestion }: {
  active: boolean;
  visible?: boolean;
  frame: Frame | null;
  contextCycleId?: string;
  contextStage?: string;
  workcell?: WorkcellStatus | null;
  qualityAnnouncements?: QualityAnnouncement[];
  operationAnnouncements?: OperationAnnouncement[];
  onEvidence(shot: 1 | 2, id?: string): void;
  onCommand: SpeechCommandHandler;
  answerQuestion?(question: string): Reply;
}) {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<AssistantConversation>();
  const [deleting, setDeleting] = useState(false);
  const [deleteProblem, setDeleteProblem] = useState("");
  const [floatOpen, setFloatOpen] = useState(false);
  const [floatTurnId, setFloatTurnId] = useState<string | null>(null);
  const [floatNote, setFloatNote] = useState<{ user?: string; reply?: string } | null>(null);
  const [floatHovered, setFloatHovered] = useState(false);
  const [qualityBubble, setQualityBubble] = useState<{ id: string; problem?: string; played?: boolean }>();
  const [inspectionPhoto, setInspectionPhoto] = useState<PhotoPreviewSelection>();
  const openInspectionPhoto: OpenPhotoPreview = (photo, trigger) => setInspectionPhoto({ ...photo, trigger });
  const lastQualityCapture = useRef<string>(undefined);
  const operationSpeechStarted = useRef(false);
  const seenOperationAnnouncements = useRef(new Map<string, number>());
  const previousQualitySpeech = useRef(new Set<string>());
  const qualityBubbleElement = useRef<HTMLElement>(null);
  const seenQualityTurns = useRef(new Set<string>());
  const [localOnly, setLocalOnly] = useState(false);
  const [draft, setDraft] = useState("");
  const {
    conversations,
    activeConversationId,
    turns,
    loadingConversations,
    loadingTurns,
    loadError,
    saveError,
  } = useSyncExternalStore(subscribeAssistantHistory, getAssistantHistory);
  const [preferredWidth, setPreferredWidth] = useState(readAssistantWidth);
  const [widthBounds, setWidthBounds] = useState(() => ({
    defaultWidth: defaultAssistantWidth(),
    limit: assistantWidthLimit(),
    viewport: window.innerWidth,
  }));
  const [isResizing, setIsResizing] = useState(false);
  const [readback, setReadback] = useState(() => {
    try { return localStorage.getItem(readbackKey) === "true"; }
    catch { return false; }
  });
  const [autoSpeak, setAutoSpeak] = useState(() => {
    try { return localStorage.getItem(autoSpeakKey) !== "false"; }
    catch { return true; }
  });
  const [wakeListening, setWakeListening] = useState(() => {
    try { return localStorage.getItem(wakeListeningKey) !== "false"; }
    catch { return true; }
  });
  const autoSpeakEnabled = useRef(autoSpeak);
  const lastNonZeroVolume = useRef(1.8);
  const [replyPlayback, setReplyPlayback] = useState(defaultPlayback);
  const [replyReplayPending, setReplyReplayPending] = useState(false);
  const [replyReplayProblem, setReplyReplayProblem] = useState("");
  const replyReplayRequest = useRef<AbortController | null>(null);
  const latestAI = turns.reduce<Reply["ai"]>((latest, turn) => turn.reply?.ai ?? latest, undefined);
  const usage = latestAI ? latestAI.usage ?? null : undefined;
  const [contextWindow, setContextWindow] = useState<number>();
  const [textPending, setTextPending] = useState(false);
  const reduceMotion = useReducedMotion();
  const settingsId = useId();
  const historyPanelId = useId();
  const threadId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const composerInput = useRef<HTMLInputElement>(null);
  const liveTurnIds = useRef(new Set<string>());
  const widthDrag = useRef<{ pointer: number; x: number; initial: number; current: number; preference?: number }>(null);
  const historyRequest = useRef<Promise<void> | null>(null);
  const requests = useRef(new Map<string, AbortController>());
  const qualityPlaybackQueue = useRef(Promise.resolve());
  const operationSpeech = useRef(new AbortController());
  const waitingQualitySpeech = useRef(new Map<string, { text: string; operationSignal?: AbortSignal }>());
  const queuedQualitySpeech = useRef(new Map<string, AbortSignal | undefined>());
  const drawerOpen = active && open;
  const drawerOpenRef = useRef(drawerOpen);
  useEffect(() => { drawerOpenRef.current = drawerOpen; }, [drawerOpen]);
  const replyPlaybackRef = useRef(replyPlayback);
  useEffect(() => { replyPlaybackRef.current = replyPlayback; }, [replyPlayback]);
  const speakWakeRef = useRef<(reply: string) => void>(() => {});
  const widthLimit = widthBounds.limit;
  const drawerWidth = clamp(preferredWidth ?? widthBounds.defaultWidth, minWidth, widthLimit);
  const widthPercent = Math.round((drawerWidth / Math.max(1, widthBounds.viewport)) * 100);
  const localSpeech = useLocalSpeech(
    ({ text, ...match }) => void send(text, "voice", match),
    {
      autoStart: active && wakeListening,
      onWake: (_keyword, reply, interrupted) => {
        if (interrupted) {
          cancelAssistantRequests(requests.current);
          setTextPending(false);
        }
        if (!drawerOpenRef.current) {
          setFloatTurnId(null);
          setFloatNote(null);
          setFloatOpen(true);
        }
        speakWakeRef.current(reply);
      },
    },
  );
  const { input } = localSpeech;
  const playback = useSpeechPlayback(
    localSpeech.suspend,
    localSpeech.resume,
    active || hasOpened,
    localSpeech.resumeListening,
  );

  async function replayReply(reply: Reply) {
    if (replyReplayRequest.current) return;
    const request = new AbortController();
    replyReplayRequest.current = request;
    setReplyReplayPending(true);
    setReplyReplayProblem("");
    playback.prepareOutput();
    try {
      const settings = await loadPlaybackSettings(AbortSignal.any([request.signal, AbortSignal.timeout(3000)]));
      if (request.signal.aborted) return;
      replyPlaybackRef.current = settings;
      setReplyPlayback(settings);
      const speech = reply.speech;
      const text = formatReplyTimes(speech?.text ?? [reply.title, reply.text].filter(Boolean).join("。"), false, isProductionReply(reply));
      if (settings.engine === "system") playback.enqueueSystem(text, settings.speed);
      else playback.enqueue(text, speech?.voice);
    } catch (error) {
      if (!request.signal.aborted) setReplyReplayProblem(error instanceof Error && error.name !== "TimeoutError"
        ? error.message : "无法读取语音播报设置，请重试。");
    } finally {
      replyReplayRequest.current = null;
      setReplyReplayPending(false);
    }
  }

  function playQuality(text: string, fromClick = false, id?: string, operationSignal?: AbortSignal) {
    if (operationSignal?.aborted) return;
    if (id && queuedQualitySpeech.current.has(id)) return;
    if (fromClick && id) waitingQualitySpeech.current.delete(id);
    if (fromClick) playback.prepareOutput();
    if (id) queuedQualitySpeech.current.set(id, operationSignal);
    qualityPlaybackQueue.current = qualityPlaybackQueue.current.then(async () => {
      if (operationSignal?.aborted) return;
      const timeout = AbortSignal.timeout(3000);
      const signal = operationSignal ? AbortSignal.any([operationSignal, timeout]) : timeout;
      const settings = await loadPlaybackSettings(signal).catch(() => replyPlaybackRef.current);
      if (operationSignal?.aborted) return;
      replyPlaybackRef.current = settings;
      setReplyPlayback(settings);
      const updateBubble = (problem?: string, played = false) => {
        if (id) setQualityBubble(current => current?.id === id ? { id, problem, played } : current);
      };
      if (id && !fromClick && (document.hidden || navigator.userActivation?.hasBeenActive === false)) {
        waitingQualitySpeech.current.set(id, { text, operationSignal });
        queuedQualitySpeech.current.delete(id);
        if (!document.hidden) updateBubble("与页面交互后将自动播报，也可点击重播。");
        return;
      }
      updateBubble();
      playback.enqueueInspection(formatReplyTimes(text, false, true), settings, (played, problem) => {
        if (id) {
          queuedQualitySpeech.current.delete(id);
          if (played) {
            try {
              const announced = (localStorage.getItem(qualitySpeechKey) ?? "").split(",").filter(Boolean);
              localStorage.setItem(qualitySpeechKey, [...announced.filter(item => item !== id).slice(-95), id].join(","));
            } catch { /* Playback still works without shared storage. */ }
          }
        }
        updateBubble(played ? undefined : problem ?? "播报已中断，可点击重播。", played);
      }, () => {
        if (fromClick || !id) return true;
        try { return !(localStorage.getItem(qualitySpeechKey) ?? "").split(",").includes(id); }
        catch { return true; }
      }, Boolean(operationSignal));
    }).finally(() => {
      if (id && operationSignal?.aborted) queuedQualitySpeech.current.delete(id);
    });
  }
  const enqueueQuality = useEffectEvent(playQuality);
  const discardOldOperationSpeech = useEffectEvent(() => {
    const previous = operationSpeech.current;
    let backlogged = Array.from(queuedQualitySpeech.current.values()).includes(previous.signal);
    previous.abort();
    operationSpeech.current = new AbortController();
    for (const [id, waiting] of waitingQualitySpeech.current) {
      if (waiting.operationSignal !== previous.signal) continue;
      waitingQualitySpeech.current.delete(id);
      backlogged = true;
    }
    playback.discardOperationSpeech();
    return backlogged;
  });
  const saveQuality = useEffectEvent(async (event: QualityAnnouncement, time: number) => {
    if (!event.text) return;
    if (!getAssistantHistory().activeConversationId) await restoreAssistantHistory();
    addInspectionTurn(event, time);
  });
  useEffect(() => {
    if (!active || !visible || !workcell) return;
    const cutoff = Date.now() - 60000;
    const seen = seenOperationAnnouncements.current;
    for (const [id, observedAtMs] of seen) {
      if (observedAtMs <= cutoff) seen.delete(id);
    }
    if (!operationSpeechStarted.current) {
      operationSpeechStarted.current = true;
      if (workcell.liveRunning && !workcell.ioDebugEnabled) {
        for (const event of operationAnnouncements) seen.set(event.id, event.observedAtMs);
        for (const event of qualityAnnouncements) {
          if (!event.speechInOperationFeed) previousQualitySpeech.current.add(event.id);
        }
        const state = workcell.robotWorkState;
        const robotSpeech = state != null && state >= 2 && state <= 6 ? robotStateSpeech(state) : undefined;
        const stage = STEPS.find(step => step.id === workcell.liveStage);
        const text = robotSpeech ?? (stage && `${stage.label}。`);
        if (text) enqueueQuality(text, false, crypto.randomUUID(), operationSpeech.current.signal);
        return;
      }
    }
    const fresh: OperationAnnouncement[] = [];
    let latestStage = -1;
    let stageCount = 0;
    for (const event of operationAnnouncements) {
      if (event.observedAtMs <= cutoff || seen.has(event.id)) continue;
      seen.set(event.id, event.observedAtMs);
      if (event.kind === "stage") {
        latestStage = fresh.length;
        stageCount++;
      }
      fresh.push(event);
    }
    const backlogged = latestStage >= 0 && discardOldOperationSpeech();
    const start = backlogged || stageCount > 1 ? latestStage : 0;
    for (const event of fresh.slice(start)) {
      enqueueQuality(event.text, false, event.id, operationSpeech.current.signal);
    }
  }, [active, visible, workcell, operationAnnouncements, qualityAnnouncements]);
  const operationTelemetryReady = workcell !== null;
  useEffect(() => {
    if (!active || !visible || !operationTelemetryReady) return;
    const completedAt = (event: QualityAnnouncement) => event.completedAtMs ?? Date.parse(event.capturedAt);
    const recent = qualityAnnouncements.filter(event => {
      const time = completedAt(event);
      return Number.isFinite(time) && Date.now() - time < 60000;
    }).sort((first, next) => completedAt(first) - completedAt(next));
    const latest = recent.at(-1);
    if (latest && latest.id !== lastQualityCapture.current) {
      lastQualityCapture.current = latest.id;
      setQualityBubble({ id: latest.id });
    }
    const key = "iot.quality.announcements";
    for (const event of recent) {
      if (!event.text || seenQualityTurns.current.has(event.id)) continue;
      seenQualityTurns.current.add(event.id);
      try {
        const saved = (sessionStorage.getItem(key) ?? "").split(",");
        if (saved.includes(event.id)) continue;
        sessionStorage.setItem(key, [...saved.slice(-23), event.id].join(","));
      } catch { /* The in-memory ids still prevent repeats during this session. */ }
      void saveQuality(event, Date.parse(event.capturedAt));
      if (!event.speechInOperationFeed && !previousQualitySpeech.current.delete(event.id)) {
        enqueueQuality(event.text, false, event.id);
      }
    }
  }, [active, visible, operationTelemetryReady, qualityAnnouncements]);
  const qualityReportReady = qualityAnnouncements.some(event => event.id === qualityBubble?.id && Boolean(event.text));
  useEffect(() => {
    if (!qualityBubble?.played || !qualityReportReady || inspectionPhoto) return;
    const timer = window.setTimeout(() => {
      if (qualityBubbleElement.current?.matches(":hover, :focus-within")) return;
      setQualityBubble(current => current === qualityBubble ? undefined : current);
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [qualityBubble, qualityReportReady, inspectionPhoto]);
  useEffect(() => {
    if (!active) return;
    let timer: number;
    function resumeQualitySpeech() {
      if (document.hidden || !waitingQualitySpeech.current.size) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        for (const [id, { text, operationSignal }] of waitingQualitySpeech.current) {
          waitingQualitySpeech.current.delete(id);
          enqueueQuality(text, false, id, operationSignal);
        }
      }, 0);
    }
    window.addEventListener("pointerup", resumeQualitySpeech);
    window.addEventListener("keydown", resumeQualitySpeech);
    document.addEventListener("visibilitychange", resumeQualitySpeech);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerup", resumeQualitySpeech);
      window.removeEventListener("keydown", resumeQualitySpeech);
      document.removeEventListener("visibilitychange", resumeQualitySpeech);
    };
  }, [active]);
  speakWakeRef.current = (reply: string) => {
    const settings = replyPlaybackRef.current;
    playback.speakWakeReply(reply || input.wakeReply || "我在，请说", {
      engine: settings.engine,
      speed: settings.speed,
    });
  };
  useEffect(() => {
    if (!active || replyPlayback.engine !== "backend" || !playback.voice?.id) return;
    playback.warmWakeReply(input.wakeReply || "我在，请说", playback.voice.id);
  }, [active, replyPlayback.engine, playback.voice?.id, input.wakeReply]);
  const playbackMessage = replyReplayProblem || playback.message || (replyPlayback.engine === "backend" && playback.catalogProblem);
  const speaking = Boolean(playback.status);
  const awakened = input.status === "listening" || input.status === "finalizing" || playback.wakeSpeaking;
  const listening = input.status !== "stopped" && input.status !== "error";
  const listenAction = listening ? "关闭语音监听" : "开启语音监听";
  const listenStatus = playback.wakeSpeaking
    ? `已唤醒 │ ${input.wakeReply || "我在，请说"}`
    : {
      stopped: stoppedStatus[input.reason] ?? "语音监听未开启，点击麦克风开启",
      starting: "正在启动语音监听…",
      idle: input.wakeWord ? `待命中 │ 请说「${input.wakeWord.replace(/[，,]/g, "")}」唤醒` : "待命中 │ 等待语音唤醒",
      listening: "已唤醒 │ 请说出指令或问题",
      finalizing: "正在识别语音指令…",
      suspended: input.reason === "barge_in"
        ? `播报中 │ 说「${(input.wakeWord || "你好小智").replace(/[，,]/g, "")}」可随时打断`
        : "播报期间暂停监听",
      error: "点击麦克风重新开启语音监听",
    }[input.status];

  function changeOpen(next: boolean) {
    setOpen(next);
    if (next) {
      setFloatOpen(false);
      historyRequest.current = restoreAssistantHistory();
      setHasOpened(true);
      return;
    }
    setHistoryOpen(false);
    setSettingsOpen(false);
  }

  function handleNewConversation() {
    playback.interruptReplies();
    cancelAssistantRequests(requests.current);
    setTextPending(false);
    setSettingsOpen(false);
    setHistoryOpen(false);
    startNewConversation();
    requestAnimationFrame(() => composerInput.current?.focus());
  }

  function handleToggleHistory() {
    setSettingsOpen(false);
    setHistoryOpen(current => {
      const next = !current;
      if (next) void refreshAssistantConversations();
      return next;
    });
  }

  function handleSelectConversation(conversationId: string) {
    if (conversationId !== activeConversationId) {
      playback.interruptReplies();
      cancelAssistantRequests(requests.current);
      setTextPending(false);
      void selectConversation(conversationId);
    }
    setHistoryOpen(false);
  }

  async function removeConversation() {
    if (!pendingDelete || deleting) return;
    const target = pendingDelete.id;
    setDeleting(true);
    setDeleteProblem("");
    try {
      if (target === activeConversationId) {
        playback.interruptReplies();
        cancelAssistantRequests(requests.current);
        setTextPending(false);
      }
      await deleteConversation(target);
      setPendingDelete(undefined);
    } catch (error) {
      setDeleteProblem(error instanceof Error ? error.message : "无法删除产线助手对话。");
    } finally {
      setDeleting(false);
    }
  }

  const closeOnExit = useEffectEvent(() => {
    changeOpen(false);
    if (listening) localSpeech.stop();
  });
  useEffect(() => { if (!active) closeOnExit(); }, [active]);
  useEffect(() => {
    if (!active) return;
    historyRequest.current = restoreAssistantHistory();
    const controller = new AbortController();
    loadPlaybackSettings(controller.signal).then(settings => {
      if (!controller.signal.aborted) setReplyPlayback(settings);
    }).catch(() => {});
    const unlockAudio = () => playback.prepareOutput();
    window.addEventListener("pointerdown", unlockAudio, { once: true, passive: true });
    window.addEventListener("keydown", unlockAudio, { once: true, passive: true });
    return () => {
      controller.abort();
      window.removeEventListener("pointerdown", unlockAudio);
      window.removeEventListener("keydown", unlockAudio);
    };
  }, [active]);
  useEffect(() => {
    if (!drawerOpen) return;
    const controller = new AbortController();
    loadContextWindow(controller.signal).then(limit => {
      if (!controller.signal.aborted) setContextWindow(limit);
    }).catch(() => {
      if (!controller.signal.aborted) setContextWindow(undefined);
    });
    loadPlaybackSettings(controller.signal).then(settings => {
      if (!controller.signal.aborted) setReplyPlayback(settings);
    }).catch(() => {});
    return () => {
      controller.abort();
      replyReplayRequest.current?.abort();
    };
  }, [drawerOpen]);
  useEffect(() => {
    const update = () => setWidthBounds({
      defaultWidth: defaultAssistantWidth(),
      limit: assistantWidthLimit(),
      viewport: window.innerWidth,
    });
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  useEffect(() => {
    const pending = requests.current;
    return () => cancelAssistantRequests(pending);
  }, []);
  useLayoutEffect(() => {
    if (drawerOpen && thread.current) thread.current.scrollTop = thread.current.scrollHeight;
  }, [drawerOpen, turns, input.partial]);

  function saveWidth(width: number) {
    setPreferredWidth(width);
    try { localStorage.setItem(widthKey, String(width)); } catch { /* Width still applies for this session. */ }
  }

  function resetWidth() {
    setPreferredWidth(undefined);
    try { localStorage.removeItem(widthKey); } catch { /* Width still applies for this session. */ }
  }

  useEffect(() => {
    if (!settingsOpen) return;
    function handlePointerDown(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest("[data-settings-toggle], .assistant-settings, .voice-picker-dialog, .voice-picker-overlay")) {
        return;
      }
      setSettingsOpen(false);
    }
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [settingsOpen]);

  function startWidthDrag(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    widthDrag.current = {
      pointer: event.pointerId, x: event.clientX, initial: drawerWidth, current: drawerWidth, preference: preferredWidth,
    };
    setIsResizing(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveWidthDrag(event: PointerEvent<HTMLDivElement>) {
    const drag = widthDrag.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    const next = clamp(Math.round(drag.initial + event.clientX - drag.x), minWidth, widthLimit);
    if (next === drag.current) return;
    drag.current = next;
    setPreferredWidth(next);
  }

  function endWidthDrag(event: PointerEvent<HTMLDivElement>) {
    const drag = widthDrag.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    widthDrag.current = null;
    setIsResizing(false);
    if (drag.current === drag.initial) setPreferredWidth(drag.preference);
    else saveWidth(drag.current);
  }

  function resizeWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    const widths: Partial<Record<string, number>> = {
      ArrowLeft: drawerWidth - 16, ArrowRight: drawerWidth + 16, Home: minWidth, End: widthLimit,
    };
    const next = widths[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const width = clamp(next, minWidth, widthLimit);
    if (width !== drawerWidth) saveWidth(width);
  }

  async function send(text: string, source: AssistantTurn["source"], match?: SpeechMatch) {
    text = text.trim();
    if (!text || !active) return;
    if (source === "text" && (!drawerOpen || textPending)) return;
    const sentAt = performance.now();
    if (source === "text") {
      setTextPending(true);
      playback.prepareOutput();
    }
    const id = addAssistantTurn(text, source);
    liveTurnIds.current.add(id);
    if (source === "voice" && !drawerOpenRef.current) {
      setFloatTurnId(id);
      setFloatNote(null);
      setFloatOpen(true);
    }
    const request = new AbortController();
    const { signal } = request;
    requests.current.set(id, request);
    const reply = (result: Reply) => finishAssistantTurn(id, result);

    let confirmation = "";
    let effectiveText = text;
    let settings = replyPlayback;
    let streamed = "";
    let system: ReturnType<typeof playback.streamSystem> | undefined;
    const complete = (result: Reply, { play = settings.autoPlay === true, fixedRule, replace = false }:
      { play?: boolean; fixedRule?: RuleMatch; replace?: boolean } = {}) => {
      const correctionNote = effectiveText !== text ? `已自动纠偏：${text} → ${effectiveText}` : undefined;
      const withCorrection = correctionNote
        ? { ...result, notes: [correctionNote, ...(result.notes ?? [])] }
        : result;
      const replyText = withCorrection.speech?.text ?? [withCorrection.title, withCorrection.text].filter(Boolean).join("。");
      const speechText = isProductionReply(withCorrection) ? productionReportWording(replyText) : replyText;
      if (settings.engine === "system") {
        reply({ ...withCorrection, speech: withCorrection.error ? undefined : { text: speechText, systemRate: settings.speed } });
        if (play) {
          if (system) system.finish(speechText.startsWith(streamed.trimEnd()) ? speechText.slice(streamed.length) : "");
          else playback.enqueueSystem(speechText, settings.speed);
        }
        return;
      }
      reply(withCorrection);
      if (play) {
        if (replace) playback.interruptReplies();
        if (fixedRule && !confirmation) playback.enqueueRule(fixedRule, effectiveText);
        else if (withCorrection.speech?.audio) playback.enqueueAudio(withCorrection.speech.audio);
        else if (!withCorrection.speech?.audioError) playback.enqueue(speechText, withCorrection.speech?.voice);
      }
    };
    try {
      const playbackSettings = loadPlaybackSettings(signal).catch(() => null);
      const [matched, savedPlayback] = await Promise.all([
        match ?? matchSpeechText(text, signal), playbackSettings, historyRequest.current,
      ]);
      const { commandId, replyRule } = matched;
      effectiveText = matched.correctedText?.trim() || text;
      signal.throwIfAborted();
      if (savedPlayback) {
        settings = savedPlayback;
        setReplyPlayback(savedPlayback);
      }
      const { engine, autoPlay } = settings;
      const legacyPlayback = autoPlay === null;
      if (matched.declined) {
        complete({ text: "好的。" }, { play: autoPlay === true || (legacyPlayback && (source === "voice" || readback)) });
        return;
      }
      const playAI = autoPlay === true || commandId === "speak_analysis" || (legacyPlayback && autoSpeakEnabled.current);
      const onDelta = engine === "system" ? (delta: string) => {
        if (signal.aborted) return;
        streamed += delta;
        previewAssistantTurn(id, streamed);
        if (playAI) {
          system ??= playback.streamSystem(settings.speed);
          system.append(delta);
        }
      } : undefined;
      const analyze = !replyRule && (commandId === "analyze_workpiece" || commandId === "speak_analysis");
      if (!replyRule && commandId && !analyze) {
        if (commandId === "new_conversation") {
          playback.interruptReplies();
          for (const [reqId, controller] of requests.current) {
            if (reqId !== id) {
              controller.abort();
              requests.current.delete(reqId);
            }
          }
          setSettingsOpen(false);
          setHistoryOpen(false);
          startNewConversation();
          confirmation = "已为你开启新对话，之前的历史记录已保存在数据库中。";
          if (!drawerOpenRef.current) {
            setFloatTurnId(null);
            setFloatNote({ user: text, reply: confirmation });
            setFloatOpen(true);
          }
          if (autoPlay === true || (legacyPlayback && (source === "voice" || readback))) {
            if (engine === "system") playback.enqueueSystem(confirmation, settings.speed);
            else playback.enqueue(confirmation);
          }
          return;
        } else if (commandId === "open_history") {
          setOpen(true);
          setFloatOpen(false);
          setSettingsOpen(false);
          setHistoryOpen(true);
          void refreshAssistantConversations();
          confirmation = "已打开对话历史列表";
        } else if (commandId === "open_assistant") {
          setOpen(true);
          setFloatOpen(false);
          setHistoryOpen(false);
          confirmation = "已打开产线助手";
        } else if (commandId === "close_assistant") {
          setOpen(false);
          setHistoryOpen(false);
          setSettingsOpen(false);
          confirmation = "已收起产线助手";
          if (source === "voice") {
            setFloatTurnId(id);
            setFloatNote(null);
            setFloatOpen(true);
          }
        } else {
          confirmation = await onCommand(commandId);
        }
      }
      const history = getAssistantHistory().turns.flatMap(turn => turn.reply?.ai
        ? [{ question: turn.text, answer: turn.reply.speech?.text.trim() || turn.reply.text, structured: turn.reply.ai.structured }]
        : []);
      const operation = (!replyRule || localOnly) && (analyze || !commandId)
        ? await askOperationData(effectiveText, { contextCycleId: (contextCycleId ?? frame?.cycleId) || undefined, contextStage, history }, signal,
          { engine, onDelta, voice: playback.voice?.id, localOnly })
        : null;
      signal.throwIfAborted();
      if (operation?.answer) {
        if (operation.local && system) { system.cancel(); system = undefined; streamed = ""; }
        const replyText = [confirmation, operation.answer.text].filter(Boolean).join("\n");
        const speech = { text: operation.answer.text, voice: operation.voice ?? undefined,
          audio: operation.audio, audioError: operation.audioError };
        complete({ ...operation.answer, text: replyText, sources: operation.sources,
          ai: { structured: "title" in operation.answer, usage: operation.usage }, speech,
          evidence: analyze ? frame?.captures.find(shot => shot.captureSeq === 2) : undefined },
          { play: playAI, replace: autoPlay !== true });
        return;
      }
      if (analyze && !replyRule) {
        complete(analyzeWorkpiece(frame), { play: playAI });
        return;
      }
      if (replyRule) {
        const result = await loadRuleAnswer(replyRule, effectiveText, signal, { engine, onDelta });
        if (replyRule.mode === "fixed") await waitUntil(sentAt + fixedReplyDelay, signal);
        signal.throwIfAborted();
        if (replyRule.mode === "ai") {
          complete({ text: result.text, speech: result, ai: { structured: false, usage: result.usage } },
            { play: playAI, replace: legacyPlayback });
        } else {
          complete({ text: result.text }, {
            fixedRule: replyRule, play: autoPlay === true || (legacyPlayback && (source === "voice" || readback)),
          });
        }
      } else {
        const result = !commandId && answerQuestion ? answerQuestion(effectiveText)
          : { text: confirmation || "请先在开发者模式的「语音回复」中配置 AI 接口。" };
        complete(result, { play: autoPlay === true || Boolean(legacyPlayback && confirmation && readback) });
      }
    } catch (error) {
      system?.cancel();
      if (!signal.aborted) {
        const message = error instanceof TypeError ? "无法连接产线助手，请重试。"
          : error instanceof Error ? error.message : "无法取得助手回复，请重试。";
        complete({ text: [confirmation, message].filter(Boolean).join("\n"), error: true },
          { play: settings.engine === "backend" && settings.autoPlay === true });
      }
    } finally {
      requests.current.delete(id);
      if (source === "text" && !signal.aborted) setTextPending(false);
    }
  }

  function showEvidence(shot: 1 | 2, id?: string) {
    changeOpen(false);
    setFloatOpen(false);
    onEvidence(shot, id);
  }

  const activeFloatTurn = floatTurnId ? turns.find(item => item.id === floatTurnId) : undefined;
  const floatPending = Boolean(activeFloatTurn && !activeFloatTurn.reply);
  const showFloat = visible && !drawerOpen && (floatOpen || awakened || Boolean(input.partial));
  const wakeLabel = (input.wakeWord || "你好小智").replace(/[，,]/g, "");

  useEffect(() => {
    if (!showFloat) return;
    if (awakened || speaking || floatHovered || floatPending || input.partial) return;
    const delay = activeFloatTurn?.reply || floatNote?.reply ? 7000 : 3200;
    const timer = window.setTimeout(() => {
      setFloatOpen(false);
      setFloatTurnId(null);
      setFloatNote(null);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [showFloat, awakened, speaking, floatHovered, floatPending, input.partial, activeFloatTurn?.reply, floatNote?.reply]);

  const canPlay = !speaking && !replyReplayPending && input.status !== "starting";
  const volumePercent = Math.round(playback.volume * 100);
  if (playback.volume > 0) lastNonZeroVolume.current = playback.volume;
  const VolumeIcon = volumePercent === 0 ? VolumeX : volumePercent < 120 ? Volume1 : Volume2;
  const activeConversation = conversations.find(item => item.id === activeConversationId);
  const headerSubtitle = activeConversation
    ? `${activeConversation.title} │ ${activeConversation.turnCount} 轮对话`
    : "新对话 │ 质量分析 / 故障排查 / 语音与数据问答";
  const stageLabel = frame ? (STEPS[frame.stageIndex]?.label ?? frame.stage) : undefined;
  const headerState = textPending ? "正在思考"
    : awakened ? "已唤醒 │ 聆听中"
      : speaking ? "语音播报中"
        : listening ? `待命 │ ${wakeLabel}`
          : frame?.cycleId ? `${frame.cycleId}${stageLabel ? ` / ${stageLabel}` : ""}` : "就绪";
  const floatUserText = input.partial || activeFloatTurn?.text || floatNote?.user || "";
  const floatReply = activeFloatTurn?.reply;
  const floatReport = isProductionReply(floatReply);
  const floatPreview = activeFloatTurn?.preview;
  const floatReplyText = floatReply?.text || floatPreview || floatNote?.reply || "";
  const floatStatusLabel = input.status === "finalizing" ? "识别中"
    : awakened ? "已唤醒 │ 请说出指令"
      : floatPending ? "正在处理"
        : floatReplyText ? "已回复"
          : input.reason === "no_speech" ? "未听到指令 │ 已返回待命"
            : `待命 │ ${wakeLabel}`;
  const floatStatusLive = awakened || floatPending || speaking;
  const qualityEvent = !drawerOpen && qualityAnnouncements.find(event => event.id === qualityBubble?.id);
  const triggerTitle = awakened
    ? "产线助手（已唤醒，正在聆听指令）"
    : listening
      ? `产线助手（请说「${wakeLabel}」唤醒，或点击打开）`
      : "产线助手（点击打开）";
  return (
    <Dialog open={drawerOpen} onOpenChange={changeOpen}>
      {visible && (
        <div className="scene-assistant">
          {qualityEvent && (
            <aside ref={qualityBubbleElement} className="assistant-float-stack quality-result-bubble" aria-label="质检播报">
              <div className="assistant-float-head">
                <strong className="assistant-float-eyebrow">质检播报</strong>
                <div className="assistant-float-head-actions">
                  {qualityEvent.text && <button type="button" className="assistant-float-btn" disabled={!canPlay}
                    onClick={() => { if (qualityEvent.text) playQuality(qualityEvent.text, true, qualityEvent.id); }}>重播</button>}
                  <button type="button" className="assistant-float-btn" onClick={() => changeOpen(true)}>打开对话</button>
                  <button type="button" className="assistant-float-btn is-icon" aria-label="关闭质检播报"
                    onClick={() => setQualityBubble(undefined)}><X size={13} aria-hidden="true" /></button>
                </div>
              </div>
              <div className="assistant-float-reply quality-bubble-body">
                <InspectionEvidenceCard key={qualityEvent.id} evidence={qualityEvent} analysis={qualityEvent.text && formatReplyTimes(qualityEvent.text, false, true)}
                  onPreview={openInspectionPhoto} />
                {qualityBubble?.problem && <p className="quality-photo-caption assistant-error" role="status">{qualityBubble.problem}</p>}
              </div>
            </aside>
          )}
          {showFloat && !qualityEvent && (
            <aside
              className="assistant-float-stack"
              aria-live="polite"
              aria-label="产线助手语音气泡"
              onMouseEnter={() => setFloatHovered(true)}
              onMouseLeave={() => setFloatHovered(false)}
            >
              <div className="assistant-float-head">
                <strong className="assistant-float-eyebrow">语音助手</strong>
                <span className="assistant-float-tag" data-live={floatStatusLive || undefined}>
                  {floatStatusLabel}
                </span>
                <div className="assistant-float-head-actions">
                  <button type="button" className="assistant-float-btn" onClick={() => changeOpen(true)}>
                    展开
                  </button>
                  <button
                    type="button"
                    className="assistant-float-btn is-icon"
                    aria-label="关闭语音气泡"
                    title="关闭"
                    onClick={() => {
                      setFloatOpen(false);
                      setFloatTurnId(null);
                      setFloatNote(null);
                    }}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>

              {floatUserText && (
                <div className="assistant-float-user" data-streaming={Boolean(input.partial) || undefined}>
                  <span className="assistant-float-role">
                    <Mic size={11} aria-hidden="true" />
                    {input.partial ? "识别中" : "语音指令"}
                  </span>
                  <p>{floatUserText}</p>
                </div>
              )}

              <div className="assistant-float-reply" data-error={floatReply?.error || undefined}>
                {floatReply ? (
                  <>
                    {floatReply.title && <h4>{formatReplyTimes(floatReply.title, false, floatReport)}</h4>}
                    {floatReply.text && <p>{formatReplyTimes(floatReply.text, false, floatReport)}</p>}
                    {!!floatReply.facts?.length && (
                      <dl className="assistant-float-facts">
                        {floatReply.facts.slice(0, 3).map((fact, index) => (
                          <div key={index}>
                            <dt>{formatReplyTimes(fact.label, false, floatReport)}</dt>
                            <dd>{formatReplyTimes(fact.value, false, floatReport)}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    {floatReply.evidence && (
                      <div className="assistant-float-actions">
                        <Button onClick={() => showEvidence(2, floatReply.evidence?.cycleId)}>
                          查看质检证据
                        </Button>
                      </div>
                    )}
                  </>
                ) : floatPreview ? (
                  <p>
                    {formatReplyTimes(floatPreview, true)}
                    <span className="assistant-stream-cursor" aria-hidden="true" />
                  </p>
                ) : floatPending ? (
                  <div className="assistant-pending" role="status">
                    <span className="assistant-thinking-dots" aria-hidden="true">
                      <i /><i /><i />
                    </span>
                    <span>正在处理指令…</span>
                  </div>
                ) : floatNote?.reply ? (
                  <p>{floatNote.reply}</p>
                ) : awakened ? (
                  <>
                    <p>{input.wakeReply || "我在，请说"}</p>
                    <small className="assistant-float-hint">可说：打开轨迹点云 / 打开场景编辑 / 打开后端通信</small>
                  </>
                ) : (
                  <p>未听到指令，已返回待命。再次说「{wakeLabel}」即可唤醒。</p>
                )}
              </div>
            </aside>
          )}
          <DialogTrigger asChild>
            <Button tone="plain" className="voice-trigger glass-capsule"
              data-awakened={awakened || undefined}
              icon={
                <AssistantOrb
                  size="lg"
                  withOrbit
                  awakened={awakened}
                  active={drawerOpen || awakened || speaking || textPending}
                />
              }
              aria-label={triggerTitle} title={triggerTitle} />
          </DialogTrigger>
        </div>
      )}
      <DialogContent className="assistant-drawer" overlayClassName="assistant-drawer-overlay"
        data-resizing={isResizing || undefined}
        style={{ "--assistant-width": `${drawerWidth}px` } as CSSProperties}
        showCloseButton={false} aria-describedby={undefined}
        onEscapeKeyDown={event => {
          if (settingsOpen) {
            event.preventDefault();
            setSettingsOpen(false);
            return;
          }
          if (historyOpen) {
            event.preventDefault();
            setHistoryOpen(false);
          }
        }}
        onOpenAutoFocus={event => {
          event.preventDefault();
          title.current?.focus({ preventScroll: true });
        }}>
        <header className="assistant-drawer-header">
          <div className="assistant-toolbar">
            <span className="assistant-mark">
              <AssistantOrb size="sm" awakened={awakened} active={textPending || awakened || speaking} />
            </span>
            <div className="assistant-title-group">
              <div className="assistant-title-row">
                <DialogTitle ref={title} tabIndex={-1}>产线助手</DialogTitle>
                <span className="assistant-header-badge" data-live={textPending || awakened || speaking || undefined}>
                  {headerState}
                </span>
              </div>
              <p className="assistant-header-subtitle" title={headerSubtitle}>{headerSubtitle}</p>
            </div>
            <div className="assistant-toolbar-actions">
              <Button tone="plain" className="assistant-icon-button"
                aria-label="新增对话" title="新增对话（保留历史记录）"
                onClick={handleNewConversation} icon={<SquarePen size={16} aria-hidden="true" />} />
              <Button tone="plain" className="assistant-icon-button assistant-history-toggle"
                data-history-toggle="true"
                aria-label="对话历史" title={conversations.length ? `对话历史（共 ${conversations.length} 条）` : "对话历史"}
                aria-controls={historyPanelId} aria-expanded={historyOpen}
                onClick={handleToggleHistory}
                icon={<History size={16} aria-hidden="true" />}>
                {conversations.length > 0 && <span className="assistant-history-count ef-field">{conversations.length}</span>}
              </Button>
              <Button tone="plain" className="assistant-icon-button" data-settings-toggle="true"
                aria-label="语音设置" title="语音设置"
                aria-controls={settingsId} aria-expanded={settingsOpen} aria-haspopup="menu"
                onClick={() => { setHistoryOpen(false); setSettingsOpen(value => !value); }}
                icon={<Settings2 size={17} aria-hidden="true" />} />
              <DialogClose asChild>
                <Button tone="plain" className="assistant-icon-button" aria-label="关闭产线助手" title="关闭"
                  icon={<X size={18} aria-hidden="true" />} />
              </DialogClose>
            </div>
          </div>
          <div className="assistant-settings" id={settingsId} hidden={!settingsOpen}
            role="region" aria-label="语音与播报设置">
            <div className="assistant-settings-heading">语音与播报设置</div>
            <label className="assistant-readback"><input type="checkbox" checked={localOnly}
              onChange={event => setLocalOnly(event.target.checked)} />生产记录直接从本机查询</label>
            <div className="assistant-volume-control">
              <Button tone="plain" className="assistant-volume-mute"
                aria-label={volumePercent === 0 ? "取消静音" : "静音"}
                title={volumePercent === 0 ? "恢复音量" : "静音"}
                onClick={() => playback.setVolume(volumePercent === 0 ? lastNonZeroVolume.current : 0)}
                icon={<VolumeIcon size={16} aria-hidden="true" />} />
              <span className="assistant-volume-label">播报音量</span>
              <Slider className="assistant-volume-slider" min={0} max={300} step={5}
                value={[volumePercent]} aria-label="播报音量"
                onValueChange={([value]) => playback.setVolume((value ?? 0) / 100)} />
              <span className="assistant-volume-value" data-boosted={volumePercent > 100 || undefined}>
                {volumePercent}%
              </span>
            </div>
            {replyPlayback.engine === "system" ? <small>当前使用系统语音</small>
              : <AssistantVoicePicker playback={playback} micStarting={input.status === "starting"} />}
            {replyPlayback.autoPlay === null && <>
              <label className="assistant-readback">
                <input type="checkbox" checked={autoSpeak} onChange={event => {
                  const enabled = event.target.checked;
                  autoSpeakEnabled.current = enabled;
                  setAutoSpeak(enabled);
                  try { localStorage.setItem(autoSpeakKey, String(enabled)); } catch { /* The setting still works in this session. */ }
                }} />
                AI 回复自动播报
              </label>
              <label className="assistant-readback">
                <input type="checkbox" checked={readback} onChange={event => {
                  const enabled = event.target.checked;
                  setReadback(enabled);
                  try { localStorage.setItem(readbackKey, String(enabled)); } catch { /* The setting still works in this session. */ }
                }} />
                播报操作反馈
              </label>
            </>}
            {replyPlayback.engine === "backend" && playback.loading && <small role="status">正在读取播报人声…</small>}
          </div>
        </header>
        {historyOpen ? (
          <section id={historyPanelId} className="assistant-history-panel" aria-label="对话历史列表">
            <div className="assistant-history-head">
              <div className="assistant-history-title">
                <div className="assistant-history-heading-row">
                  <h3>对话历史</h3>
                  <span className="ef-field assistant-history-total">共 {conversations.length} 条</span>
                </div>
              </div>
              <div className="assistant-history-actions">
                <Button tone="accent" className="assistant-history-new" onClick={handleNewConversation}
                  icon={<Plus size={14} aria-hidden="true" />}>
                  新建对话
                </Button>
                <Button tone="soft" onClick={() => setHistoryOpen(false)}>返回</Button>
              </div>
            </div>
            <div className="assistant-history-scroll">
              {loadingConversations && conversations.length === 0 ? (
                <div className="assistant-history-loading" role="status">
                  <div className="ef-progress is-unknown" aria-hidden="true">
                    <span className="ef-eyebrow slash">历史对话</span>
                    <span className="ef-field">读取中</span>
                    <i />
                  </div>
                </div>
              ) : conversations.length === 0 ? (
                <p className="assistant-history-empty">
                  还没有历史对话。发送第一条消息后，对话记录会自动保存在本地数据库中。
                </p>
              ) : (
                <ol className="assistant-history-list">
                  {conversations.map((item, index) => {
                    const isCurrent = item.id === activeConversationId;
                    const numberTag = `No.${String(conversations.length - index).padStart(2, "0")}`;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          className="assistant-history-row"
                          aria-current={isCurrent ? "true" : undefined}
                          onClick={() => handleSelectConversation(item.id)}
                        >
                          <span className={isCurrent ? "ef-tag is-current" : "ef-tag"}>{numberTag}</span>
                          <span className="assistant-history-copy">
                            <strong>{item.title}</strong>
                            <span className="assistant-history-meta ef-field">
                              <span>{reportDateTime(new Date(item.updatedAt), "minute")}</span>
                              <span aria-hidden="true">│</span>
                              <span>{item.turnCount} 轮对话</span>
                            </span>
                          </span>
                        </button>
                        <Button tone="plain" className="assistant-history-delete" aria-label={`删除对话 ${item.title}`} title="删除对话"
                          icon={<Trash2 size={16} aria-hidden="true" />}
                          onClick={() => { setDeleteProblem(""); setPendingDelete(item); }} />
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
            <Dialog open={Boolean(pendingDelete)} onOpenChange={next => { if (!next && !deleting) setPendingDelete(undefined); }}>
              <DialogContent showCloseButton={false}>
                <DialogHeader>
                  <DialogTitle>删除对话</DialogTitle>
                  <DialogDescription>将永久删除「{pendingDelete?.title}」及其消息、质检数据和照片。</DialogDescription>
                </DialogHeader>
                {deleteProblem && <p className="assistant-error" role="alert">{deleteProblem}</p>}
                <DialogFooter>
                  <DialogClose asChild><Button disabled={deleting}>取消</Button></DialogClose>
                  <Button tone="accent" disabled={deleting} onClick={() => void removeConversation()}>
                    {deleting ? "正在删除…" : "确认删除"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </section>
        ) : (
        <div ref={thread} id={threadId} className="assistant-thread" tabIndex={0} role="region" aria-label="对话记录">
          <LazyMotion features={domAnimation}>
            <div className="assistant-log" role="log" aria-label="对话消息" aria-relevant="additions text">
              {loadingTurns && turns.length === 0 ? (
                <div className="assistant-history-loading" role="status">
                  <div className="ef-progress is-unknown" aria-hidden="true">
                    <span className="ef-eyebrow slash">恢复会话</span>
                    <span className="ef-field">载入对话</span>
                    <i />
                  </div>
                </div>
              ) : (
              <div className="assistant-message is-welcome">
                <span className="sr-only">助手：</span>
                <p>可以做质量分析、问题诊断、轨迹优化和作业数据整合。查询时可指定工件编号、工序或时间。</p>
              </div>
              )}
              {turns.map(turn => {
                const animateTurn = !reduceMotion && liveTurnIds.current.has(turn.id);
                const pending = !turn.reply && !turn.preview;
                const report = turn.source === "inspection" || isProductionReply(turn.reply);
                return (
                  <div className="assistant-turn" key={turn.id}>
                    {turn.source !== "inspection" && <MotionDiv className="assistant-message is-user"
                      initial={animateTurn ? { opacity: 0, y: 10, scale: 0.96 } : false}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      transition={{ duration: 0.24, ease: bubbleEase }}
                      style={{ transformOrigin: "bottom right" }}>
                      <span className="sr-only">你：</span>
                      {turn.source === "voice" && <span className="assistant-voice-label"><Mic size={12} aria-hidden="true" />语音</span>}
                      <p>{turn.text}</p>
                    </MotionDiv>}
                    <MotionDiv className="assistant-message"
                      data-error={turn.reply?.error}
                      data-structured={turn.reply?.ai?.structured || undefined}
                      data-pending={pending || undefined}
                      aria-busy={!turn.reply || undefined}
                      initial={animateTurn ? { opacity: 0, y: 10, scale: 0.97 } : false}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      transition={{ duration: 0.28, delay: animateTurn ? 0.05 : 0, ease: bubbleEase }}
                      style={{ transformOrigin: "bottom left" }}>
                      <span className="sr-only">助手：</span>
                      {turn.reply ? (
                        <MotionDiv key="reply" className="assistant-reply-body"
                          initial={animateTurn ? { opacity: 0, y: 4 } : false}
                          animate={{ opacity: 1, y: 0 }}
                          transition={{ duration: 0.22, ease: bubbleEase }}>
                          {turn.inspection ? <InspectionEvidenceCard evidence={turn.inspection} analysis={formatReplyTimes(turn.reply.text, false, true)}
                            onPreview={openInspectionPhoto} /> : <>
                            {turn.reply.title && <h3>{formatReplyTimes(turn.reply.title, false, report)}</h3>}
                            {turn.source === "inspection" && <small>{productionReportWording(turn.text)}</small>}
                            {turn.reply.text && <p>{formatReplyTimes(turn.reply.text, false, report)}</p>}
                          </>}
                          {turn.reply.speech?.audioError && <small className="assistant-error">语音暂不可用，可点击「播报回复」重试。</small>}
                          {!!turn.reply.facts?.length && <dl className="assistant-facts">
                            {turn.reply.facts.map((fact, index) => (
                              <div key={index}><dt>{formatReplyTimes(fact.label, false, report)}</dt><dd>{formatReplyTimes(fact.value, false, report)}</dd></div>
                            ))}
                          </dl>}
                          {!!turn.reply.notes?.length && <ul className="assistant-notes">
                            {turn.reply.notes.map((note, index) => <li key={index}>{formatReplyTimes(note, false, report)}</li>)}
                          </ul>}
                          {!!turn.reply.sources?.length && <small className="assistant-data-sources">
                            数据来源 · {turn.reply.sources.map(source => source.label + (source.truncated ? "（部分记录）" : "")).join("、")}
                          </small>}
                          {turn.reply.evidence && (
                            <small>胶路拍照{turn.reply.evidence.at != null && " · " + fmtTime(turn.reply.evidence.at, false)
                              .replace(":", "分") + "秒"}</small>
                          )}
                          {(turn.reply.evidence || turn.reply.title || turn.reply.speech) && (
                            <div className="assistant-message-actions">
                              {turn.reply.evidence && <Button onClick={() => showEvidence(2, turn.reply?.evidence?.cycleId)}>
                                查看质检证据
                              </Button>}
                              {(turn.reply.title || turn.reply.speech) && <Button
                                disabled={!canPlay}
                                icon={<Volume2 size={15} />}
                                onClick={() => {
                                  if (!turn.reply) return;
                                  if (turn.source === "inspection") playQuality(turn.reply.text, true);
                                  else void replayReply(turn.reply);
                                }}>播报回复</Button>}
                            </div>
                          )}
                        </MotionDiv>
                      ) : turn.preview ? (
                        <p>{formatReplyTimes(turn.preview, true)}<span className="assistant-stream-cursor" aria-hidden="true" /></p>
                      ) : (
                        <div className="assistant-pending" role="status">
                          <span className="assistant-thinking-dots" aria-hidden="true">
                            <i /><i /><i />
                          </span>
                          <span>正在思考…</span>
                        </div>
                      )}
                    </MotionDiv>
                  </div>
                );
              })}
            </div>
            <AnimatePresence>
              {input.partial && (
                <MotionDiv key="transcribing" className="assistant-message is-user is-transcribing" aria-hidden="true"
                  initial={reduceMotion ? false : { opacity: 0, y: 8, scale: 0.96 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={reduceMotion ? undefined : { opacity: 0, y: -4, scale: 0.96 }}
                  transition={{ duration: 0.18, ease: bubbleEase }}
                  style={{ transformOrigin: "bottom right" }}>
                  <span className="assistant-voice-label"><Mic size={12} />识别中</span>
                  <p>{input.partial}</p>
                </MotionDiv>
              )}
            </AnimatePresence>
          </LazyMotion>
        </div>
        )}
        <footer className="assistant-footer">
          <form className="assistant-composer" onSubmit={event => {
            event.preventDefault();
            if (!draft.trim() || textPending) return;
            if (historyOpen) setHistoryOpen(false);
            void send(draft, "text");
            setDraft("");
          }}>
            <Input ref={composerInput} aria-label="输入消息" placeholder="输入消息…" value={draft} maxLength={2000}
              onChange={event => setDraft(event.target.value)} />
            <div className="assistant-composer-actions">
              <Button tone="plain" className="assistant-icon-button assistant-mic-button" data-listening={listening}
                aria-label={listenAction} title={listenAction} disabled={speaking && !listening}
                onClick={() => {
                  const enabled = !listening;
                  setWakeListening(enabled);
                  try { localStorage.setItem(wakeListeningKey, String(enabled)); } catch { /* The setting still works in this session. */ }
                  if (listening) localSpeech.stop();
                  else {
                    playback.prepareOutput();
                    localSpeech.start();
                  }
                }} icon={listening ? <MicOff size={18} aria-hidden="true" /> : <Mic size={18} aria-hidden="true" />} />
              <AssistantContextUsage usage={usage} configuredLimit={contextWindow} />
              <Button type="submit" tone="accent" className="assistant-icon-button" aria-label="发送消息" title="发送消息"
                disabled={textPending || !draft.trim()} icon={<ArrowUp size={19} aria-hidden="true" />} />
            </div>
          </form>
          <div className="assistant-status-row">
            <small role="status">
              {input.reason === "no_speech" && input.status === "idle" ? "未听到语音。 " : ""}{listenStatus}
            </small>
            <div className="assistant-status-actions">
              <Button tone="plain" className="assistant-volume-pill" data-settings-toggle="true"
                aria-label={`播报音量 ${volumePercent}%`} aria-expanded={settingsOpen} aria-controls={settingsId}
                title="调整播报音量（支持最高 300% 增益）"
                onClick={() => setSettingsOpen(value => !value)}
                icon={<VolumeIcon size={14} aria-hidden="true" />}>
                {volumePercent}%
              </Button>
              {speaking && <Button tone="plain" onClick={playback.stop} icon={<Square size={13} />}>停止播报</Button>}
            </div>
          </div>
          {input.message && <small className="assistant-error" role="status">{input.message}</small>}
          {playbackMessage && <small className="assistant-error" role="status">{playbackMessage}</small>}
          {(saveError || loadError) && <small className="assistant-error" role="status">{saveError || loadError}</small>}
        </footer>
        <div className="assistant-resize" role="separator" tabIndex={0} aria-orientation="vertical"
          data-resizing={isResizing || undefined}
          aria-label="调整产线助手宽度" aria-controls={threadId} aria-valuemin={minWidth} aria-valuemax={widthLimit}
          aria-valuenow={drawerWidth} aria-valuetext={`${drawerWidth} 像素（约 ${widthPercent}% 宽度）`}
          title="拖动调整宽度（最大 90%），双击恢复默认"
          onPointerDown={startWidthDrag} onPointerMove={moveWidthDrag} onLostPointerCapture={endWidthDrag}
          onKeyDown={resizeWithKeyboard} onDoubleClick={resetWidth}>
          {isResizing && (
            <span className="assistant-resize-badge" aria-hidden="true">{widthPercent}% · {drawerWidth}px</span>
          )}
        </div>
      </DialogContent>
      <PhotoViewerDialog selection={inspectionPhoto} onClose={() => setInspectionPhoto(undefined)} />
    </Dialog>
  );
}
