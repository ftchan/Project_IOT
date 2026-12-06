import { useCallback, useEffect, useRef, useState } from "react";
import { startBrowserMicrophone } from "./browserMicrophone";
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

function isWorkstation() {
  return ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
}

export type SpeechCommandHandler = (commandId: string) => string | Promise<string>;
export type SpeechUtterance = { text: string } & SpeechMatch;
type SpeechUtteranceHandler = (utterance: SpeechUtterance) => void;

export function useLocalSpeech(
  onUtterance: SpeechUtteranceHandler,
  options?: { autoStart?: boolean; onWake?: (keyword: string, reply: string, interrupted: boolean) => void },
) {
  const [input, setInput] = useState(initial);
  const socket = useRef<WebSocket | null>(null);
  const microphone = useRef<AbortController | null>(null);
  const suspended = useRef(false);
  const suspendMode = useRef<"none" | "full" | "barge_in">("none");
  const pauseAck = useRef<{ promise: Promise<boolean>; finish(ok: boolean): void } | null>(null);
  const utteranceHandler = useRef(onUtterance);
  const wakeHandler = useRef(options?.onWake);
  const autoStart = options?.autoStart ?? false;

  useEffect(() => { utteranceHandler.current = onUtterance; }, [onUtterance]);
  useEffect(() => { wakeHandler.current = options?.onWake; }, [options?.onWake]);

  const release = useCallback(() => {
    const capture = microphone.current;
    microphone.current = null;
    capture?.abort();
    const current = socket.current;
    socket.current = null;
    pauseAck.current?.finish(false);
    current?.close();
  }, []);

  const stop = useCallback(() => {
    release();
    setInput(initial);
  }, [release]);

  const start = useCallback(async () => {
    if (microphone.current) return;
    if (!isWorkstation()) {
      setInput(current => ({ ...current, status: "error", message: "请通过工作站本机地址打开页面后使用麦克风。" }));
      return;
    }
    const capture = new AbortController();
    microphone.current = capture;
    suspended.current = false;
    suspendMode.current = "none";
    setInput(current => ({ ...initial, wakeWord: current.wakeWord || initial.wakeWord, status: "starting" }));
    const fail = (message: string) => {
      if (microphone.current !== capture) return;
      release();
      setInput(current => ({ ...current, status: "error", message, partial: "" }));
    };
    let client: WebSocket;
    let audioReady = false;
    try {
      const rate = await startBrowserMicrophone(capture.signal, frame => {
        if (!audioReady || client.readyState !== WebSocket.OPEN || suspendMode.current === "full") return;
        if (client.bufferedAmount > 256 * 1024) {
          fail("本机语音连接过慢，请重新开启监听。");
          return;
        }
        client.send(frame);
      }, fail);
      if (capture.signal.aborted) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      client = new WebSocket(`${protocol}//${window.location.host}/ws/v1/speech?source=browser&rate=${rate}`);
      socket.current = client;
    } catch (error) {
      fail(error instanceof Error ? error.message : "无法启动浏览器麦克风，请重试。");
      return;
    }

    const seenFinals = new Set<string>();
    let stopReason: string | undefined;
    client.onmessage = ({ data }) => {
      if (socket.current !== client) return;
      const event: SpeechEvent = JSON.parse(data);
      if (event.type === "state") {
        if (event.state === "stopped") {
          audioReady = false;
          stopReason = event.reason;
          suspended.current = true;
          suspendMode.current = "full";
          pauseAck.current?.finish(true);
          return;
        }
        audioReady = true;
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
          fail(event.message);
          return;
        }
        setInput(current => ({
          ...current,
          message: event.message,
          partial: "",
        }));
      }
    };
    client.onclose = () => {
      if (socket.current !== client) return;
      if (stopReason !== undefined) {
        release();
        setInput(current => ({ ...initial, wakeWord: current.wakeWord, reason: stopReason ?? "" }));
        return;
      }
      fail("本地语音连接已断开，请重新开启监听。");
    };
  }, [release]);

  useEffect(() => {
    window.addEventListener("pagehide", release);
    window.addEventListener("beforeunload", release);
    return () => {
      window.removeEventListener("pagehide", release);
      window.removeEventListener("beforeunload", release);
      release();
    };
  }, [release]);

  useEffect(() => {
    if (!autoStart || !isWorkstation()) return;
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
