import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Frame } from "../sim/types";
import { defaultLan, openLan, saveLan, type AvatarState, type CaptionSegment, type LanAction, type LanStatus, type LinkChannel, type Output } from "./assistantLan";
import { reportDelivery, type ReportPacket, type ReportPlayer } from "./reportDelivery";

export const companionName = "小智 AI 工业智能体";

export type AssistantRequest =
  | { type: "command"; commandId: string }
  | { type: "evidence"; shot: 1 | 2; cycleId?: string; inspectionId?: string }
  | { type: "conversation"; conversationId: string }
  | { type: "trace"; question: string };

export type AssistantContext = {
  cycleId?: string;
  stage?: string;
  inspectionId?: string;
  conversationId?: string;
  resetId?: string;
  savedInspectionTurnId?: string;
  replaying?: boolean;
  frame?: Pick<Frame, "source" | "cycleId" | "captures" | "stage" | "stageIndex">;
};

type Role = "workspace" | "companion";
type Handler = (request: AssistantRequest) => Promise<string> | string;
export type AssistantLink = ReturnType<typeof useAssistantLink>;

function identifier() {
  return window.crypto.randomUUID?.() ?? window.crypto.getRandomValues(new Uint32Array(4)).join("-");
}

const workspaceKey = "iot.assistant.workspace";
let temporaryWorkspace: string | undefined;

export function assistantWorkspaceId() {
  try {
    const stored = window.sessionStorage.getItem(workspaceKey);
    if (stored) return stored;
    const workspace = identifier();
    window.sessionStorage.setItem(workspaceKey, workspace);
    return workspace;
  } catch {
    return temporaryWorkspace ??= identifier();
  }
}

type Message =
  | ReportPacket
  | { type: "discover" }
  | { type: "offer"; workspace: string }
  | { type: "join" | "accept" | "confirm" }
  | { type: "ready"; context: AssistantContext }
  | { type: "context"; context: AssistantContext }
  | { type: "ping" | "pong"; busy: boolean }
  | { type: "leave" }
  | { type: "request"; sequence: number; request: AssistantRequest }
  | { type: "response"; sequence: number; result: string; failed?: boolean };

type Packet = Message & { from: string; to?: string; sent: number };
type State = { session?: string; busy: boolean; context: AssistantContext };
type Pending = { resolve(value: string): void; reject(reason: Error): void; timer: number };
type Connection = {
  caption(segment: CaptionSegment): void;
  avatar(state: AvatarState): void;
  manage(action: LanAction): void;
  report: ReturnType<typeof reportDelivery>["send"];
  ready(session: string): void;
  setBusy(value: boolean): void;
  setContext(value: AssistantContext): void;
  request(request: AssistantRequest): Promise<string>;
};

const displayCommands = new Set([
  "show_overview", "show_replay", "show_production", "show_inspection", "show_program_monitor", "show_hmi",
  "focus_robot", "reset_view", "show_trace", "hide_trace", "toggle_trace", "collapse_panel", "expand_panel",
  "theme_dark", "theme_light", "toggle_theme", "end_session",
]);

const disconnected: State = { busy: false, context: {} };
const noWorkspace = "未连接主屏，请先在同一浏览器中打开工作台。";
const heartbeatMs = 1500;
const timeoutMs = 6000;

export function useAssistantLink(role: Role, onRequest?: Handler, enabled = true) {
  const [lan, setLan] = useState(() => defaultLan(role));
  const [lanStatus, setLanStatus] = useState<LanStatus>({ message: "" });
  const [output, setOutputState] = useState<Output>(() => {
    try {
      const stored = window.sessionStorage.getItem("iot.assistant.output");
      if (stored === "both" || stored === "main") return stored;
    } catch { /* Use the display by default. */ }
    return "display";
  });
  const setOutput = useCallback((next: Output) => {
    setOutputState(next);
    try { window.sessionStorage.setItem("iot.assistant.output", next); } catch { /* Session only. */ }
  }, []);
  const testReport = useRef<(() => void) | undefined>(undefined);
  const player = useRef<ReportPlayer | undefined>(undefined);
  const [available, setAvailable] = useState(() => typeof window.BroadcastChannel === "function");
  const [state, setState] = useState(disconnected);
  const connection = useRef<Connection | null>(null);
  const handler = useRef(onRequest);
  const context = useRef<AssistantContext>({});
  const fragment = role === "companion" ? window.location.hash : "";
  const workspace = useMemo(() => role === "workspace" ? assistantWorkspaceId()
    : lan ? null : new URLSearchParams(fragment.split("?")[1]).get("workspace"), [role, fragment, lan]);

  useEffect(() => { handler.current = onRequest; }, [onRequest]);
  useEffect(() => {
    if (!enabled || (!lan && !available)) {
      setLanStatus({ message: "" });
      return;
    }
    let stop: (() => void) | undefined;
    function open() {
      if (stop) return;
      let channel: LinkChannel<Packet>;
      let from = identifier();
      const pending = new Map<number, Pending>();
      let peer: string | undefined;
      let lastSeen = 0;
      let sequence = 0;
      let connected = false;
      let busy = false;
      let lastContext = "";
      const post = (message: Message, to = peer) => {
        channel.postMessage({ ...message, from, to, sent: Date.now() });
      };
      const delivery = reportDelivery(post, () => player.current);
      const reset = (notify = true) => {
        if (notify && peer) post({ type: "leave" });
        from = identifier();
        peer = undefined;
        connected = false;
        busy = false;
        sequence = 0;
        for (const item of pending.values()) {
          window.clearTimeout(item.timer);
          item.reject(new Error("主屏连接已断开，请在主屏核对操作结果。"));
        }
        pending.clear();
        delivery.reset();
        setState(disconnected);
      };
      let viewer = false;
      const tick = () => {
        if (viewer) return;
        if (peer && Date.now() - lastSeen >= (lan ? 10000 : timeoutMs)) reset();
        if (connected) post({ type: "ping", busy });
        else if (!peer && role === "companion") post({ type: "discover" });
      };
      if (lan) channel = openLan(role, status => {
        viewer = Boolean(status.viewer);
        setLanStatus(status);
      }, () => reset(false), tick);
      else {
        try {
          channel = new window.BroadcastChannel("iot.assistant.link.v1");
        } catch {
          setAvailable(false);
          return;
        }
      }
      channel.onmessage = async ({ data }: MessageEvent<Packet>) => {
        if (!data || !data.from || (data.to && data.to !== from) || (!lan && Date.now() - data.sent >= timeoutMs)) return;
        if (role === "workspace" && workspace) {
          if (data.type === "discover" && !peer) {
            post({ type: "offer", workspace }, data.from);
            return;
          }
          if (data.type === "join" && data.to === from) {
            if (peer) {
              if (peer !== data.from) post({ type: "leave" }, data.from);
              return;
            }
            peer = data.from;
            lastSeen = Date.now();
            post({ type: "accept" });
            return;
          }
        } else if (data.type === "offer" && !peer && (!workspace || data.workspace === workspace)) {
          peer = data.from;
          lastSeen = Date.now();
          post({ type: "join" });
          return;
        }
        if (data.from !== peer || data.to !== from) return;
        if (data.type === "leave") return reset(false);
        if (!connected) {
          if (role === "companion" && data.type === "accept") post({ type: "confirm" });
          if (role === "workspace" && data.type === "confirm") setState({ ...disconnected, session: from });
          if (role === "companion" && data.type === "ready") {
            connected = true;
            lastSeen = Date.now();
            setState({ session: from, busy: false, context: data.context });
          }
          return;
        }
        lastSeen = Date.now();
        if (lan && (role === "workspace" ? data.type === "ack" : data.type === "report" || data.type === "cancel")) {
          delivery.receive(data as ReportPacket);
          return;
        }
        if (data.type === "ping") post({ type: "pong", busy });
        if (role === "workspace") {
          if ((data.type === "ping" || data.type === "pong") && busy !== data.busy) {
            busy = data.busy;
            setState(current => ({ ...current, busy: data.busy }));
          }
          if (data.type !== "request" || data.sequence <= sequence) return;
          sequence = data.sequence;
          try {
            if (!handler.current) throw new Error("主屏暂时无法执行操作。");
            if (lan && data.request.type === "command" && !displayCommands.has(data.request.commandId)) {
              throw new Error("该操作仅限主屏执行。");
            }
            const result = await handler.current(data.request);
            if (from === data.to) post({ type: "response", sequence: data.sequence, result });
          } catch (error) {
            if (from === data.to) post({ type: "response", sequence: data.sequence, failed: true,
              result: error instanceof Error ? error.message : "主屏操作失败。" });
          }
        } else if (data.type === "context") {
          setState(current => ({ ...current, context: data.context }));
        } else if (data.type === "response") {
          const item = pending.get(data.sequence);
          if (!item) return;
          window.clearTimeout(item.timer);
          pending.delete(data.sequence);
          if (data.failed) item.reject(new Error(data.result));
          else item.resolve(data.result);
        }
      };
      connection.current = {
        caption(segment) { if (connected) channel.caption?.(segment); },
        avatar(state) { if (connected) channel.avatar?.(state); },
        manage(action) { channel.manage?.(action); },
        report(report, started, finish, signal) {
          if (!lan || role !== "workspace" || !connected || signal.aborted) return finish(false);
          delivery.send(report, started, finish, signal);
        },
        ready(session) {
          if (from !== session || !peer || connected) return;
          connected = true;
          lastSeen = Date.now();
          lastContext = JSON.stringify(context.current);
          post({ type: "ready", context: context.current });
        },
        setBusy(value) {
          if (role !== "companion" || !connected || busy === value) return;
          busy = value;
          post({ type: "ping", busy });
        },
        setContext(value) {
          if (role !== "workspace" || !connected) return;
          const key = JSON.stringify(value);
          if (key === lastContext) return;
          lastContext = key;
          post({ type: "context", context: value });
        },
        request(request) {
          if (role !== "companion" || !connected) return Promise.reject(new Error(noWorkspace));
          const id = ++sequence;
          return new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => {
              pending.delete(id);
              reject(new Error("主屏未及时回应，请在主屏核对操作结果。"));
            }, timeoutMs);
            pending.set(id, { resolve, reject, timer });
            post({ type: "request", sequence: id, request });
          });
        },
      };
      const timer = window.setInterval(tick, lan ? 3000 : heartbeatMs);
      stop = () => {
        window.clearInterval(timer);
        reset();
        connection.current = null;
        channel.close();
        stop = undefined;
      };
      if (role === "workspace" && workspace) post({ type: "offer", workspace });
      else tick();
    }
    const close = () => stop?.();
    open();
    window.addEventListener("pagehide", close);
    window.addEventListener("pageshow", open);
    document.addEventListener("freeze", close);
    document.addEventListener("resume", open);
    return () => {
      window.removeEventListener("pagehide", close);
      window.removeEventListener("pageshow", open);
      document.removeEventListener("freeze", close);
      document.removeEventListener("resume", open);
      close();
    };
  }, [available, enabled, role, workspace, lan]);
  useEffect(() => {
    if (role === "workspace" && state.session) connection.current?.ready(state.session);
  }, [role, state.session]);

  const setBusy = useCallback((value: boolean) => connection.current?.setBusy(value), []);
  const setContext = useCallback((value: AssistantContext) => {
    context.current = value;
    connection.current?.setContext(value);
  }, []);
  const request = useCallback((value: AssistantRequest) =>
    connection.current?.request(value) ?? Promise.reject(new Error(noWorkspace)), []);
  const report = useCallback<Connection["report"]>((item, started, finish, signal) => {
    if (connection.current) connection.current.report(item, started, finish, signal);
    else finish(false);
  }, []);
  const changeLan = useCallback((enable: boolean) => {
    setLanStatus({ message: "" });
    saveLan(enable);
    setLan(enable);
  }, []);
  const manage = useCallback((action: LanAction) => connection.current?.manage(action), []);
  const sendAvatar = useCallback((state: AvatarState) => connection.current?.avatar(state), []);
  const sendCaption = useCallback((segment: CaptionSegment) => connection.current?.caption(segment), []);
  return { sendCaption, sendAvatar, manage, connected: Boolean(state.session || lanStatus.viewer), available: lan || available, lan, lanStatus,
    changeLan, output, setOutput, report, player, testReport, busy: state.busy, context: state.context, setBusy, setContext, request };
}
