import { LINE_API, STEPS } from "../sim/types";

export const replyApi = "/api/v1/speech/replies";
export type ReplyMode = "fixed" | "ai";
export type RuleMatch = { id: string; revision: string; mode: ReplyMode };
export type SpeechMatch = {
  commandId?: string | null;
  declined?: boolean;
  replyRule?: RuleMatch | null;
  correctedText?: string;
  rawText?: string;
};
export type RuleDraft = {
  keyword: string;
  match: "exact" | "contains";
  mode: ReplyMode;
  text: string;
  voice: string;
  enabled: boolean;
};
export type ReplyRule = RuleDraft & RuleMatch & { audioReady: boolean };
export type AISettings = { apiUrl: string; model: string; hasApiKey: boolean };
export type SpeechEngine = "backend" | "system";
export type PlaybackSettings = { speed: number; autoPlay: boolean | null; engine: SpeechEngine };
export const defaultPlayback: PlaybackSettings = { speed: 1, autoPlay: null, engine: "backend" };
export type ReplyConfig = { ai: AISettings; rules: ReplyRule[]; playback: PlaybackSettings };
export type OperationSource = { label: string; rowCount: number; truncated: boolean };
export type TokenUsage = { promptTokens: number; completionTokens: number; totalTokens: number; contextWindowTokens?: number };
export type ConversationTurn = { question: string; answer: string; structured: boolean };
export type OperationAnswer = {
  title: string;
  text: string;
  facts: { label: string; value: string }[];
  notes: string[];
};
export type ReplyAudioResult = { audio?: string; audioError?: string };
type ReplyOptions = { engine: SpeechEngine; onDelta?(text: string, localOpening?: boolean): void };
type StreamMessage<T> =
  | { type: "delta"; text: string; localOpening?: boolean }
  | { type: "complete"; result: T }
  | { type: "error"; message: string };

class ReplyHttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function replyError(response: Response, fallback: string) {
  const body = await response.json().catch(() => null);
  return new ReplyHttpError(typeof body?.detail === "string" ? body.detail : fallback, response.status);
}

export function ruleUrl(rule: RuleMatch) {
  return replyApi + "/rules/" + encodeURIComponent(rule.id);
}

export async function loadContextWindow(signal: AbortSignal) {
  const response = await fetch(replyApi + "/context-window", { signal });
  if (!response.ok) return undefined;
  const data: { contextWindowTokens: number | null } = await response.json();
  return data.contextWindowTokens ?? undefined;
}

export async function loadPlaybackSettings(signal: AbortSignal) {
  const response = await fetch(replyApi + "/playback", { signal, cache: "no-store" });
  if (!response.ok) throw await replyError(response, "无法读取语音播报设置。");
  return response.json() as Promise<PlaybackSettings>;
}

async function requestReply<T>(url: string, body: object, signal: AbortSignal, fallback: string, onDelta?: ReplyOptions["onDelta"]) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw await replyError(response, fallback);
  if (!response.headers.get("Content-Type")?.includes("text/event-stream")) {
    return response.json() as Promise<T>;
  }
  if (!response.body) throw new Error(fallback);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let scanned = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("AI 流式回复未完整结束，请重试。");
      pending += decoder.decode(value, { stream: true });
      let boundary = pending.indexOf("\n\n", scanned);
      while (boundary >= 0) {
        const event = pending.slice(0, boundary);
        pending = pending.slice(boundary + 2);
        boundary = pending.indexOf("\n\n");
        if (!event.startsWith("data:")) continue;
        const message = JSON.parse(event.slice(5)) as StreamMessage<T>;
        if (message.type === "complete") return message.result;
        if (message.type === "error") throw new Error(message.message);
        if (message.type === "delta") onDelta?.(message.text, message.localOpening);
      }
      scanned = Math.max(0, pending.length - 1);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function matchSpeechText(text: string, signal: AbortSignal) {
  return requestReply<SpeechMatch>(replyApi + "/match", { text }, signal, "无法匹配产线指令，请重试。");
}

export function loadRuleAnswer(rule: RuleMatch, text: string, signal: AbortSignal,
  { engine, onDelta, preview = false }: ReplyOptions & { preview?: boolean }) {
  const query = new URLSearchParams({ stream: "true", audio: String(engine === "backend" && rule.mode === "ai") });
  if (preview) query.set("preview", "true");
  return requestReply<{ text: string; voice: string; usage?: TokenUsage } & ReplyAudioResult>(
    ruleUrl(rule) + "/answer?" + query,
    { text, revision: rule.revision }, signal, "无法取得助手回复，请重试。", onDelta,
  );
}

type OperationReply = ({
  answer: OperationAnswer | Pick<OperationAnswer, "text">;
  inspectionId?: string | null;
  sources: OperationSource[]; voice: string | null; usage?: TokenUsage; local?: boolean;
} & ReplyAudioResult) | { answer: null };

export async function askOperationData(question: string,
  context: { contextCycleId?: string; contextInspectionId?: string; contextStage?: string; history: ConversationTurn[] },
  signal: AbortSignal, { engine, onDelta, voice = "3", localOnly = false }: ReplyOptions & { voice?: string; localOnly?: boolean }) {
  const query = new URLSearchParams({ stream: "true", audio: String(engine === "backend"), voice });
  const cycleId = context.contextCycleId?.trim();
  const contextCycleId = cycleId && Array.from(cycleId).length <= 80 ? cycleId : undefined;
  const inspectionId = context.contextInspectionId?.trim();
  const contextInspectionId = inspectionId && /^[A-Za-z0-9-]{1,80}$/.test(inspectionId) ? inspectionId : undefined;
  const contextStage = STEPS.find(step => step.id === context.contextStage)?.id;
  const history = context.history
    .map(turn => ({ question: turn.question.trim(), answer: turn.answer.trim(), structured: turn.structured }))
    .filter(turn => turn.question && turn.answer && Array.from(turn.question).length <= 2000)
    .slice(-4);
  const body = { question, contextCycleId, contextInspectionId, contextStage, history };
  const url = LINE_API + "/operations/ask?";
  const unavailable = "无法取得产线助手回复，请重试。";
  const readLocal = () => requestReply<OperationReply>(url + new URLSearchParams({ localOnly: "true" }), body, signal, unavailable);
  if (localOnly) return readLocal();
  try {
    return await requestReply<OperationReply>(url + query, body, signal, unavailable, onDelta);
  } catch (error) {
    if (signal.aborted || (error instanceof ReplyHttpError && error.status < 500)) throw error;
    try {
      const local = await readLocal();
      signal.throwIfAborted();
      if (local.answer) return local;
    } catch (localError) {
      signal.throwIfAborted();
      if (localError instanceof ReplyHttpError && localError.message !== unavailable) throw localError;
    }
    throw error;
  }
}
