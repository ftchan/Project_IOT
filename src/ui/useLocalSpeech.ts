import { useCallback, useEffect, useRef, useState } from "react";
import type { SpeechMatch } from "./speechReplies";

type CaptureState = "idle" | "listening" | "finalizing" | "suspended" | "stopped";
type Status = CaptureState | "starting" | "error";
type SpeechEvent =
  | { type: "state"; state: CaptureState; reason: string; wakeWord?: string; wakeReply?: string }
  | { type: "wake"; keyword: string; reply?: string; interrupted?: boolean }
  | ({ type: "transcript"; id: string; isFinal: boolean } & SpeechUtterance)
  | { type: "error"; message: string; recoverable: boolean };

const initial = {
  status: "stopped" as Status,
  wakeWord: "你好，小智",
  wakeReply: "我在，请说",
  reason: "",
  message: "",
  partial: "",
  wakeSeq: 0,
};

export type SpeechCommandHandler = (commandId: string) => string | Promise<string>;
export type SpeechUtterance = { text: string } & SpeechMatch;
type SpeechUtteranceHandler = (utterance: SpeechUtterance) => void;

export function useLocalSpeech(
  onUtterance: SpeechUtteranceHandler,
  options?: { autoStart?: boolean; onWake?: (keyword: string, reply: string, interrupted: boolean) => void },
) {
  const [input, setInput] = useState(initial);
  const socket = useRef<WebSocket | null>(null);
  const suspended = useRef(false);
  const suspendMode = useRef<"none" | "full" | "barge_in">("none");
  const pauseAck = useRef<{ promise: Promise<boolean>; finish(ok: boolean): void } | null>(null);
  const utteranceHandler = useRef(onUtterance);
  const wakeHandler = useRef(options?.onWake);
  const autoStart = options?.autoStart ?? false;

  useEffect(() => { utteranceHandler.current = onUtterance; }, [onUtterance]);
  useEffect(() => { wakeHandler.current = options?.onWake; }, [options?.onWake]);

  const stop = useCallback(() => {
    const current = socket.current;
    socket.current = null;
    pauseAck.current?.finish(false);
    current?.close();
    setInput(initial);
  }, []);

  const start = useCallback(() => {
    if (socket.current) return;
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    // Wake-word mode: always listens for "你好小智", captures one utterance, then returns to standby.
    const client = new WebSocket(`${protocol}//${location.host}/ws/v1/speech`);
    socket.current = client;
    suspended.current = false;
    setInput(current => ({ ...initial, wakeWord: current.wakeWord || initial.wakeWord, status: "starting" }));

    const seenFinals = new Set<string>();
    let stopReason: string | undefined;
    client.onmessage = ({ data }) => {
      if (socket.current !== client) return;
      const event: SpeechEvent = JSON.parse(data);
      if (event.type === "state") {
        if (event.state === "stopped") {
          stopReason = event.reason;
          suspended.current = true;
          suspendMode.current = "full";
          pauseAck.current?.finish(true);
          return;
        }
        suspended.current = event.state === "suspended";
        if (suspended.current) {
          suspendMode.current = event.reason === "barge_in" ? "barge_in" : "full";
          pauseAck.current?.finish(true);
        } else {
          suspendMode.current = "none";
        }
        setInput(current => ({
          ...current,
          status: event.state,
          reason: event.reason,
          wakeWord: event.wakeWord ?? current.wakeWord,
          wakeReply: event.wakeReply ?? current.wakeReply,
          partial: event.state === "idle" || event.state === "suspended" ? "" : current.partial,
          message: event.reason === "started" ? "" : current.message,
        }));
      } else if (event.type === "wake") {
        const wakeReply = event.reply || initial.wakeReply;
        suspended.current = false;
        suspendMode.current = "none";
        pauseAck.current?.finish(false);
        setInput(current => ({
          ...current,
          status: "listening",
          reason: "wake",
          wakeReply: event.reply ?? current.wakeReply,
          message: "",
          partial: "",
          wakeSeq: current.wakeSeq + 1,
        }));
        wakeHandler.current?.(event.keyword, wakeReply, Boolean(event.interrupted));
      } else if (event.type === "transcript") {
        if (!event.isFinal) {
          setInput(current => ({ ...current, partial: event.text }));
          return;
        }
        if (!event.id || seenFinals.has(event.id)) return;
        seenFinals.add(event.id);
        const oldest = seenFinals.values().next().value;
        if (seenFinals.size > 64 && oldest) seenFinals.delete(oldest);
        setInput(current => ({ ...current, partial: "" }));
        utteranceHandler.current(event);
      } else if (event.type === "error") {
        if (!event.recoverable) {
          socket.current = null;
          pauseAck.current?.finish(false);
          client.close();
        }
        setInput(current => ({
          ...current,
          status: event.recoverable ? current.status : "error",
          message: event.message,
          partial: "",
        }));
      }
    };
    client.onclose = () => {
      if (socket.current !== client) return;
      socket.current = null;
      pauseAck.current?.finish(false);
      if (stopReason !== undefined) {
        setInput(current => ({ ...initial, wakeWord: current.wakeWord, reason: stopReason ?? "" }));
        return;
      }
      setInput(current => ({
        ...current,
        status: "error",
        partial: "",
        message: "本地语音连接已断开，请重新开启监听。",
      }));
    };
  }, []);

  useEffect(() => {
    const releaseOnUnload = () => {
      const current = socket.current;
      socket.current = null;
      current?.close();
    };
    window.addEventListener("pagehide", releaseOnUnload);
    window.addEventListener("beforeunload", releaseOnUnload);
    return () => {
      window.removeEventListener("pagehide", releaseOnUnload);
      window.removeEventListener("beforeunload", releaseOnUnload);
      stop();
    };
  }, [stop]);

  useEffect(() => {
    if (!autoStart) return;
    const timer = window.setTimeout(() => start(), 120);
    return () => {
      window.clearTimeout(timer);
    };
  }, [autoStart, start]);

  const suspend = useCallback((options?: { allowBargeIn?: boolean }) => {
    const client = socket.current;
    if (!client) return Promise.resolve(true);
    if (client.readyState !== WebSocket.OPEN) return Promise.resolve(false);
    const targetMode: "full" | "barge_in" = options?.allowBargeIn ? "barge_in" : "full";
    if (suspended.current && suspendMode.current === targetMode) return Promise.resolve(true);
    if (pauseAck.current) {
      pauseAck.current.finish(false);
    }
    let resolve!: (ok: boolean) => void;
    const promise = new Promise<boolean>(done => { resolve = done; });
    const timeout = window.setTimeout(() => pauseAck.current?.finish(false), 1500);
    pauseAck.current = {
      promise,
      finish(ok) {
        window.clearTimeout(timeout);
        pauseAck.current = null;
        resolve(ok);
      },
    };
    client.send(targetMode === "barge_in" ? "monitor_wake" : "suspend");
    return promise;
  }, []);

  const resume = useCallback(() => {
    pauseAck.current?.finish(false);
    suspended.current = false;
    suspendMode.current = "none";
    const client = socket.current;
    if (client?.readyState === WebSocket.OPEN) client.send("resume");
  }, []);

  const resumeListening = useCallback(() => {
    pauseAck.current?.finish(false);
    suspended.current = false;
    suspendMode.current = "none";
    const client = socket.current;
    if (client?.readyState === WebSocket.OPEN) client.send("resume_listening");
  }, []);

  return { input, start, stop, suspend, resume, resumeListening };
}
