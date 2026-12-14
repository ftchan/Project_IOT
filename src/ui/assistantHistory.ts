import { LINE_API, type Capture, type InspectionEvidence, type QualityAnnouncement } from "../sim/types";
import { replyError, type OperationAnswer, type OperationSource, type ReplyAudioResult, type TokenUsage } from "./speechReplies";

export type ReplySpeech = ReplyAudioResult & { text: string; voice?: string; systemRate?: number };
export type AssistantReply = {
  text: string;
  title?: string;
  evidence?: Pick<Capture, "cycleId" | "at">;
  error?: boolean;
  sources?: OperationSource[];
  speech?: ReplySpeech;
  ai?: { structured: boolean; usage?: TokenUsage | null };
} & Partial<Pick<OperationAnswer, "facts" | "notes">>;

export type AssistantTurn = {
  id: string;
  conversationId: string;
  sentAt: number;
  text: string;
  source: "text" | "voice" | "inspection";
  preview?: string;
  reply?: AssistantReply;
  inspection?: InspectionEvidence;
  inspectionRef?: {
    id: string;
    source: InspectionEvidence["source"];
    preset?: "ok" | "ng";
    analysisSource?: InspectionEvidence["analysisSource"];
  };
};

export type AssistantConversation = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  turnCount: number;
  lastMessage?: string;
};

type AssistantHistoryState = {
  conversations: AssistantConversation[];
  activeConversationId: string | null;
  resetId?: string;
  savedInspectionTurnId?: string;
  turns: AssistantTurn[];
  loadingConversations: boolean;
  loadingTurns: boolean;
  loadError: string;
  saveError: string;
};

// randomUUID is unavailable on an HTTP intranet origin. Keep RFC 4122 IDs for the history API.
function conversationIdV4() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

const historyApi = LINE_API + "/assistant/history";
const conversationsApi = historyApi + "/conversations";
const interrupted: AssistantReply = { text: "回复已中断。" };
const listeners = new Set<() => void>();
const pendingWrites = new Map<string, AssistantTurn>();
const turnsByConversation = new Map<string, AssistantTurn[]>();
const deletedConversations = new Set<string>();
let restoring: { seq: number; promise: Promise<void> } | undefined;
let conversationRequestSeq = 0;
let historyResetVersion = 0;

let history: AssistantHistoryState = {
  conversations: [],
  activeConversationId: null,
  turns: [],
  loadingConversations: false,
  loadingTurns: false,
  loadError: "",
  saveError: "",
};

function sortTurns(turns: AssistantTurn[]) {
  return [...turns].sort((first, next) => first.sentAt - next.sentAt || first.id.localeCompare(next.id));
}

function sortConversations(conversations: AssistantConversation[]) {
  return [...conversations].sort((first, next) => next.updatedAt - first.updatedAt || first.id.localeCompare(next.id));
}

function deriveTitle(text: string) {
  const firstLine = text.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return "新对话";
  return firstLine.length > 36 ? firstLine.slice(0, 36) + "…" : firstLine;
}

export function getAssistantHistory() {
  return history;
}

function updateHistory(change: Partial<AssistantHistoryState>) {
  history = { ...history, ...change };
  for (const notify of listeners) notify();
}

export function subscribeAssistantHistory(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

function upsertConversationFromTurn(turn: AssistantTurn, isNewTurn: boolean) {
  const existing = history.conversations.find(item => item.id === turn.conversationId);
  const updated: AssistantConversation = existing
    ? {
        ...existing,
        title: existing.title && existing.title !== "新对话" ? existing.title : deriveTitle(turn.text),
        updatedAt: Math.max(existing.updatedAt, turn.sentAt),
        turnCount: isNewTurn ? existing.turnCount + 1 : existing.turnCount,
        lastMessage: turn.text,
      }
    : {
        id: turn.conversationId,
        title: deriveTitle(turn.text),
        createdAt: turn.sentAt,
        updatedAt: turn.sentAt,
        turnCount: 1,
        lastMessage: turn.text,
      };
  const nextList = existing
    ? history.conversations.map(item => item.id === updated.id ? updated : item)
    : [updated, ...history.conversations];
  return sortConversations(nextList);
}

function setTurn(turn: AssistantTurn) {
  if (deletedConversations.has(turn.conversationId)) return;
  const list = turnsByConversation.get(turn.conversationId) ?? [];
  const exists = list.some(current => current.id === turn.id);
  const nextTurns = exists
    ? list.map(current => current.id === turn.id ? turn : current)
    : sortTurns([...list, turn]);
  turnsByConversation.set(turn.conversationId, nextTurns);
  const conversations = upsertConversationFromTurn(turn, !exists);
  if (history.activeConversationId === turn.conversationId) {
    updateHistory({ turns: nextTurns, conversations });
  } else {
    updateHistory({ conversations });
  }
}

async function fetchConversationList(): Promise<AssistantConversation[]> {
  const response = await fetch(conversationsApi, { cache: "no-store" });
  if (!response.ok) throw await replyError(response, "无法读取产线助手对话列表。");
  const saved: AssistantConversation[] = await response.json();
  const merged = new Map(saved.map(item => [item.id, item]));
  for (const pending of pendingWrites.values()) {
    const existing = merged.get(pending.conversationId);
    if (!existing) {
      merged.set(pending.conversationId, {
        id: pending.conversationId,
        title: deriveTitle(pending.text),
        createdAt: pending.sentAt,
        updatedAt: pending.sentAt,
        turnCount: (turnsByConversation.get(pending.conversationId) ?? [pending]).length,
        lastMessage: pending.text,
      });
    }
  }
  return sortConversations([...merged.values()].filter(item => !deletedConversations.has(item.id)));
}

async function fetchConversationTurns(conversationId: string): Promise<AssistantTurn[]> {
  const url = `${historyApi}?conversationId=${encodeURIComponent(conversationId)}`;
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw await replyError(response, "无法读取产线助手聊天记录。");
  const saved: AssistantTurn[] = await response.json();
  if (deletedConversations.has(conversationId)) return [];
  const inMemory = turnsByConversation.get(conversationId) ?? [];
  const merged = new Map(inMemory.map(turn => [turn.id, turn]));
  for (const turn of saved) {
    const normalized: AssistantTurn = { ...turn, conversationId: turn.conversationId || conversationId };
    const existing = merged.get(normalized.id);
    if (!existing || normalized.inspection || (existing.reply === interrupted && normalized.reply)) {
      merged.set(normalized.id, { ...normalized, reply: normalized.reply ?? interrupted });
    }
  }
  const sorted = sortTurns([...merged.values()]);
  turnsByConversation.set(conversationId, sorted);
  return sorted;
}

export async function refreshAssistantConversations() {
  const version = historyResetVersion;
  updateHistory({ loadingConversations: true });
  try {
    const conversations = await fetchConversationList();
    if (version === historyResetVersion) updateHistory({ conversations, loadingConversations: false, loadError: "" });
  } catch (error) {
    if (version !== historyResetVersion) return;
    updateHistory({
      loadingConversations: false,
      loadError: error instanceof Error ? error.message : "无法读取产线助手对话列表。",
    });
  }
}

export function resetAssistantHistory(resetId: string = conversationIdV4(), conversationId = resetId) {
  historyResetVersion++;
  conversationRequestSeq++;
  for (const { id } of history.conversations) deletedConversations.add(id);
  for (const id of turnsByConversation.keys()) deletedConversations.add(id);
  if (history.activeConversationId) deletedConversations.add(history.activeConversationId);
  deletedConversations.delete(conversationId);
  turnsByConversation.clear();
  pendingWrites.clear();
  updateHistory({ conversations: [], activeConversationId: conversationId, resetId, savedInspectionTurnId: undefined,
    turns: [], loadingConversations: false,
    loadingTurns: false, loadError: "", saveError: "" });
}

export function restoreAssistantHistory() {
  if (restoring?.seq === conversationRequestSeq) return restoring.promise;
  for (const turn of pendingWrites.values()) void persistTurn(turn);
  const seq = ++conversationRequestSeq;
  updateHistory({ loadingConversations: true, loadingTurns: true });
  const promise = (async () => {
    try {
      const conversations = await fetchConversationList();
      if (seq !== conversationRequestSeq) return;
      let targetId = history.activeConversationId;
      if (!targetId) {
        targetId = conversations[0]?.id ?? conversationIdV4();
      }
      const persistedInDb = conversations.some(item => item.id === targetId);
      const turns = persistedInDb
        ? await fetchConversationTurns(targetId)
        : (turnsByConversation.get(targetId) ?? []);
      if (seq !== conversationRequestSeq) return;
      updateHistory({
        conversations,
        activeConversationId: targetId,
        turns,
        loadingConversations: false,
        loadingTurns: false,
        loadError: "",
      });
    } catch (error) {
      if (seq !== conversationRequestSeq) return;
      updateHistory({
        loadingConversations: false,
        loadingTurns: false,
        loadError: error instanceof Error ? error.message : "无法读取产线助手聊天记录。",
      });
    } finally {
      if (restoring?.seq === seq) restoring = undefined;
    }
  })();
  restoring = { seq, promise };
  return promise;
}

export function startNewConversation() {
  conversationRequestSeq++;
  const currentId = history.activeConversationId;
  const currentTurns = currentId ? (turnsByConversation.get(currentId) ?? history.turns) : [];
  if (currentId && currentTurns.length === 0) {
    updateHistory({ turns: [], loadingTurns: false, loadError: "" });
    return currentId;
  }
  const nextId = conversationIdV4();
  turnsByConversation.set(nextId, []);
  updateHistory({
    activeConversationId: nextId,
    turns: [],
    loadingTurns: false,
    loadError: "",
  });
  return nextId;
}

export async function selectConversation(conversationId: string) {
  if (deletedConversations.has(conversationId)) return;
  const seq = ++conversationRequestSeq;
  const cached = turnsByConversation.get(conversationId) ?? [];
  updateHistory({
    activeConversationId: conversationId,
    turns: cached,
    loadingTurns: true,
    loadError: "",
  });
  try {
    const turns = await fetchConversationTurns(conversationId);
    if (seq !== conversationRequestSeq) return;
    updateHistory({ turns, loadingTurns: false, loadError: "" });
  } catch (error) {
    if (seq !== conversationRequestSeq) return;
    updateHistory({
      loadingTurns: false,
      loadError: error instanceof Error ? error.message : "无法读取产线助手聊天记录。",
    });
  }
}

export async function deleteConversation(conversationId: string) {
  const response = await fetch(conversationsApi + "/" + encodeURIComponent(conversationId), { method: "DELETE" });
  if (!response.ok) throw await replyError(response, "无法删除产线助手对话。");
  deletedConversations.add(conversationId);
  turnsByConversation.delete(conversationId);
  for (const [id, turn] of pendingWrites) {
    if (turn.conversationId === conversationId) pendingWrites.delete(id);
  }
  const conversations = history.conversations.filter(item => item.id !== conversationId);
  const saveError = pendingWrites.size ? history.saveError : "";
  if (history.activeConversationId !== conversationId) {
    updateHistory({ conversations, saveError });
  } else if (conversations[0]) {
    updateHistory({ conversations, saveError });
    await selectConversation(conversations[0].id);
  } else {
    conversationRequestSeq++;
    updateHistory({ conversations, activeConversationId: conversationIdV4(), turns: [], loadingTurns: false, saveError });
  }
}

async function persistTurn(turn: AssistantTurn) {
  const { reply } = turn;
  const speech = reply?.speech;
  const savedReply = reply && {
    ...reply,
    evidence: reply.evidence && { cycleId: reply.evidence.cycleId, at: reply.evidence.at },
    speech: speech && { text: speech.text, voice: speech.voice, systemRate: speech.systemRate, audioError: speech.audioError },
  };
  const body = JSON.stringify({
    conversationId: turn.conversationId,
    sentAt: turn.sentAt,
    text: turn.text,
    source: turn.source,
    reply: savedReply,
    inspectionRef: turn.inspectionRef,
  });
  try {
    const response = await fetch(historyApi + "/" + encodeURIComponent(turn.id), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: new TextEncoder().encode(body).byteLength <= 64 * 1024,
    });
    if (response.status === 410 || (response.status === 409 && turn.source === "inspection")) {
      if (pendingWrites.get(turn.id) === turn) pendingWrites.delete(turn.id);
      if (!deletedConversations.has(turn.conversationId)) {
        const remaining = (turnsByConversation.get(turn.conversationId) ?? []).filter(item => item.id !== turn.id);
        turnsByConversation.set(turn.conversationId, remaining);
        if (history.activeConversationId === turn.conversationId) updateHistory({ turns: remaining });
        await refreshAssistantConversations();
      }
      return;
    }
    if (!response.ok) throw await replyError(response, "无法保存产线助手聊天记录。");
    if (pendingWrites.get(turn.id) === turn) {
      pendingWrites.delete(turn.id);
      if (turn.source === "inspection" && turn.conversationId === history.activeConversationId) {
        updateHistory({ savedInspectionTurnId: turn.id });
      }
    }
    if (!pendingWrites.size && history.saveError) updateHistory({ saveError: "" });
  } catch {
    if (pendingWrites.get(turn.id) === turn) updateHistory({ saveError: "聊天记录暂未保存，重新打开助手时会重试。" });
  }
}

function saveTurn(turn: AssistantTurn) {
  pendingWrites.set(turn.id, turn);
  void persistTurn(turn);
}

function ensureActiveConversationId() {
  if (history.activeConversationId) return history.activeConversationId;
  const created = conversationIdV4();
  turnsByConversation.set(created, []);
  updateHistory({ activeConversationId: created, turns: [] });
  return created;
}

function findTurn(id: string): AssistantTurn | undefined {
  for (const list of turnsByConversation.values()) {
    const match = list.find(current => current.id === id);
    if (match) return match;
  }
  return history.turns.find(current => current.id === id);
}

export function addAssistantTurn(text: string, source: AssistantTurn["source"]) {
  const conversationId = ensureActiveConversationId();
  const turn: AssistantTurn = { id: conversationIdV4(), conversationId, sentAt: Date.now(), text, source };
  saveTurn(turn);
  setTurn(turn);
  return turn.id;
}

export function addInspectionTurn(event: QualityAnnouncement, sentAt: number) {
  if (!event.text || findTurn(event.turnId)) return;
  const preset = event.imageUrl.match(/\/simulation-evidence\/(ok|ng)\/image$/)?.[1];
  const turn: AssistantTurn = {
    id: event.turnId, conversationId: ensureActiveConversationId(), sentAt, text: event.cycleId,
    source: "inspection", reply: { title: "拍照质检", text: event.text }, inspection: event.imageUrl ? event : undefined,
    inspectionRef: event.imageUrl ? { id: event.id, source: event.source, analysisSource: event.analysisSource,
      preset: preset === "ok" || preset === "ng" ? preset : undefined } : undefined,
  };
  saveTurn(turn);
  setTurn(turn);
}

export function previewAssistantTurn(id: string, preview: string) {
  const turn = findTurn(id);
  if (turn && !turn.reply) setTurn({ ...turn, preview });
}

export function finishAssistantTurn(id: string, reply: AssistantReply) {
  const turn = findTurn(id);
  if (!turn || turn.reply) return;
  const complete = { ...turn, preview: undefined, reply };
  saveTurn(complete);
  setTurn(complete);
}
