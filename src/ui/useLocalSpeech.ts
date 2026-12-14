import { useCallback, useEffect, useRef, useState } from "react";
import { startBrowserMicrophone } from "./browserMicrophone";
import type { SpeechMatch } from "./speechReplies";

type CaptureState = "idle" | "listening" | "finalizing" | "suspended" | "stopped";
type Status = CaptureState | "starting" | "error";
type SpeechEvent =
  | { type: "state"; state: CaptureState; reason: string; wakeWord?: string; wakeReply?: string }
  | { type: "wake"; keyword: string; reply?: string; interrupted?: boolean }
  | ({ type: "transcript"; id: string; isFinal: boolean } & SpeechUtterance)
  | { type: "error"; code: string; message: string; recoverable: boolean };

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
  return window.isSecureContext || ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
}

export type SpeechCommandHandler = (commandId: string) => string | Promise<string>;
export type SpeechUtterance = { text: string } & SpeechMatch;
type SpeechUtteranceHandler = (utterance: SpeechUtterance) => void;

export function useLocalSpeech(
  onUtterance: SpeechUtteranceHandler,
  options?: { autoStart?: boolean; onWake?: (keyword: string, reply: string, interrupted: boolean) => void },
) {
  const [input, setInput] = useState(initial);
  const transport = useRef<Worker | null>(null);
  const connected = useRef(false);
  const warningTimer = useRef<number | undefined>(undefined);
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
    window.clearTimeout(warningTimer.current);
    transport.current?.terminate();
    transport.current = null;
    connected.current = false;
    pauseAck.current?.finish(false);
  }, []);

  const stop = useCallback(() => {
    release();
    setInput(initial);
  }, [release]);

  const start = useCallback(async () => {
    if (microphone.current) return;
    if (!isWorkstation()) {
      setInput(current => ({ ...current, status: "error", message: "副屏麦克风需要本机入口或 HTTPS，当前可打字和收听播报。" }));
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
    let client: Worker;
    try {
      const { rate, port } = await startBrowserMicrophone(capture.signal, fail);
      if (capture.signal.aborted) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url = `${protocol}//${window.location.host}/ws/v1/speech?source=browser&rate=${rate}`;
      client = new Worker(new URL("./speechTransport.worker.ts", import.meta.url), { type: "module" });
      transport.current = client;
      client.onerror = () => fail("浏览器音频传输已中断，请重新开启监听。");
      client.postMessage({ url, port }, [port]);
    } catch (error) {
      fail(error instanceof Error ? error.message : "无法启动浏览器麦克风，请重试。");
      return;
    }

    const seenFinals = new Set<string>();
    client.onmessage = ({ data: event }: MessageEvent<SpeechEvent | { type: "connected" }>) => {
      if (transport.current !== client) return;
      if (event.type === "connected") {
        connected.current = true;
      } else if (event.type === "state") {
        if (event.state === "stopped") {
          release();
          setInput(current => ({ ...initial, wakeWord: current.wakeWord, reason: event.reason }));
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
        window.clearTimeout(warningTimer.current);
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
        window.clearTimeout(warningTimer.current);
        if (event.code === "audio_overflow") {
          warningTimer.current = window.setTimeout(() => {
            setInput(current => current.message === event.message ? { ...current, message: "" } : current);
          }, 4000);
        }
        setInput(current => ({
          ...current,
          message: event.message,
          partial: "",
        }));
      }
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
    const client = transport.current;
    if (!client) return Promise.resolve(true);
    if (!connected.current) return Promise.resolve(false);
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
    client.postMessage(targetMode === "barge_in" ? "monitor_wake" : "suspend");
    return promise;
  }, []);

  const resume = useCallback(() => {
    pauseAck.current?.finish(false);
    suspended.current = false;
    suspendMode.current = "none";
    const client = transport.current;
    if (connected.current) client?.postMessage("resume");
  }, []);

  const resumeListening = useCallback(() => {
    pauseAck.current?.finish(false);
    suspended.current = false;
    suspendMode.current = "none";
    const client = transport.current;
    if (connected.current) client?.postMessage("resume_listening");
  }, []);

  return { input, start, stop, suspend, resume, resumeListening };
}
