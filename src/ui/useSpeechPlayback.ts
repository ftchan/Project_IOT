import { useEffect, useRef, useState } from "react";
import { replyError, ruleUrl, type RuleMatch } from "./speechReplies";

export type KokoroVoice = { id: string; name: string; group: "female" | "male" };
type ResumeMode = "standby" | "listening";
type SegmentStart = (length: number, ms: number) => void;
type SpeechOptions = {
  onSegment?: SegmentStart;
  afterMode?: ResumeMode;
  silentOnError?: boolean;
  inspection?: boolean;
  operation?: boolean;
  onStarted?: () => void;
  onFinished?: SpeechFinished;
  shouldPlay?: () => boolean;
  cancellation?: AbortSignal;
};
type Playback = SpeechOptions & {
  controller: AbortController;
  pauseRequested?: boolean;
  resumeDelayMs?: number;
  stop?: () => void;
};
type SystemRequest = {
  phrases: ReadableStream<string>;
  rate: number;
  signal: AbortSignal;
  waitingForAI?: boolean;
  cancel(): void;
};
type AudioRequest = (
  | {
    url: string;
    body: object;
    cacheKey?: string;
    fallbackText?: string;
    fallbackRate?: number;
  }
  | {
    wavBytes: ArrayBuffer;
    fallbackText?: string;
    fallbackRate?: number;
  }
  | { audio: string }
  | SystemRequest
) & SpeechOptions;
type SpeechFinished = (played: boolean, problem?: string) => void;
const defaultVolume = 1.8;
const minVolume = 0;
const maxVolume = 3;
const speechApi = "/api/v1/speech";
const sentenceBreak = /[。！？!?；;\n]+/gu;
const thinkingDelay = 5000;
const initialism = /(?<![A-Za-z0-9])(?:ABB|PLC|TCP|UV|PCB|I\/O)(?![A-Za-z0-9])/gi;

function storedVoice(key: string) {
  try { return localStorage.getItem(key) ?? ""; }
  catch { return ""; }
}

function clampVolume(value: number) {
  return Number.isFinite(value) ? Math.min(maxVolume, Math.max(minVolume, Math.round(value * 100) / 100)) : defaultVolume;
}

function storedVolume(key: string) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return defaultVolume;
    return clampVolume(Number(raw));
  } catch {
    return defaultVolume;
  }
}

function decodeWavBytes(audio: string) {
  const binary = atob(audio);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

function chineseSystemVoice(voices: SpeechSynthesisVoice[]) {
  const chinese = voices.filter(voice => voice.localService && /^zh(?:[-_]|$)/i.test(voice.lang));
  const simplified = chinese.filter(voice => /^zh[-_](?:CN|Hans)(?:[-_]|$)/i.test(voice.lang));
  return simplified.find(voice => voice.default) ?? simplified[0] ?? chinese.find(voice => voice.default) ?? chinese[0];
}

function waitForSystemVoice(synthesis: SpeechSynthesis, signal: AbortSignal) {
  const available = chineseSystemVoice(synthesis.getVoices());
  if (available || signal.aborted) return Promise.resolve(available);
  return new Promise<SpeechSynthesisVoice | undefined>(resolve => {
    const finish = () => {
      window.clearTimeout(timer);
      synthesis.removeEventListener("voiceschanged", findVoice);
      signal.removeEventListener("abort", finish);
      resolve(signal.aborted ? undefined : chineseSystemVoice(synthesis.getVoices()));
    };
    const findVoice = () => { if (chineseSystemVoice(synthesis.getVoices())) finish(); };
    const timer = window.setTimeout(finish, 1600);
    synthesis.addEventListener("voiceschanged", findVoice);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function acquireSpeechOutput(signal: AbortSignal) {
  if (!navigator.locks) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    // Hold the lock until playback ends or the job is stopped, including in another tab.
    void navigator.locks.request("iot.speech.output", { signal }, () => new Promise<void>(release => {
      if (signal.aborted) release();
      else signal.addEventListener("abort", () => release(), { once: true });
      resolve();
    })).catch(reject);
  });
}

export function useSpeechPlayback(
  suspend: (options?: { allowBargeIn?: boolean }) => Promise<boolean>,
  resume: () => void,
  enabled = true,
  resumeListening?: () => void,
  companion = false,
) {
  const storageKey = companion ? "iot.speech.companion.voice" : "iot.speech.voice";
  const volumeStorageKey = companion ? "iot.speech.companion.volume" : "iot.speech.volume";
  const [catalog, setCatalog] = useState<KokoroVoice[] | null>(null);
  const [catalogProblem, setCatalogProblem] = useState("");
  const [selected, setSelected] = useState(() => storedVoice(storageKey));
  const [volume, setVolumeState] = useState(() => storedVolume(volumeStorageKey));
  const [status, setStatus] = useState<"preparing" | "playing" | null>(null);
  const [wakeSpeaking, setWakeSpeaking] = useState(false);
  const [message, setMessage] = useState("");
  const active = useRef<Playback | null>(null);
  const queue = useRef<AudioRequest[]>([]);
  const pendingSystem = useRef(new Set<() => void>());
  const wakeCache = useRef(new Map<string, ArrayBuffer>());
  const output = useRef<AudioContext>(null);
  const gainNode = useRef<GainNode | null>(null);
  const compressorNode = useRef<DynamicsCompressorNode | null>(null);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const resumeTimer = useRef<number>(undefined);

  useEffect(() => {
    if (!enabled) return;
    window.speechSynthesis?.getVoices();
    const controller = new AbortController();
    fetch(speechApi + "/voices", { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw await replyError(response, "无法读取 Kokoro 人声。");
        return response.json() as Promise<{ voices: KokoroVoice[] }>;
      })
      .then(result => {
        if (controller.signal.aborted) return;
        setCatalog(result.voices);
        setCatalogProblem("");
      })
      .catch((error: Error) => {
        if (controller.signal.aborted) return;
        setCatalog([]);
        setCatalogProblem(error.message || "无法读取 Kokoro 人声。");
      });
    return () => {
      controller.abort();
      const job = active.current;
      active.current = null;
      queue.current = [];
      for (const cancel of pendingSystem.current) cancel();
      job?.controller.abort();
      job?.stop?.();
      window.clearTimeout(resumeTimer.current);
      gainNode.current?.disconnect();
      compressorNode.current?.disconnect();
      gainNode.current = null;
      compressorNode.current = null;
      void output.current?.close().catch(() => {});
      output.current = null;
    };
  }, [enabled]);

  const voices = catalog ?? [];
  const voice = voices.find(item => item.id === selected) ?? (companion ? voices[1] : undefined) ?? voices[0];
  const loading = catalog === null;

  function select(id: string) {
    setSelected(id);
    setMessage("");
    try { localStorage.setItem(storageKey, id); } catch { /* Private browsing may disable storage. */ }
  }

  function ensureAudioChain(context: AudioContext) {
    if (!gainNode.current || !compressorNode.current || gainNode.current.context !== context) {
      const gain = context.createGain();
      const compressor = context.createDynamicsCompressor();
      gain.gain.value = volumeRef.current;
      compressor.threshold.value = -8;
      compressor.knee.value = 10;
      compressor.ratio.value = 6;
      compressor.attack.value = 0.003;
      compressor.release.value = 0.12;
      gain.connect(compressor);
      compressor.connect(context.destination);
      gainNode.current = gain;
      compressorNode.current = compressor;
    }
    return gainNode.current;
  }

  function setVolume(next: number) {
    const clamped = clampVolume(next);
    volumeRef.current = clamped;
    setVolumeState(clamped);
    try { localStorage.setItem(volumeStorageKey, String(clamped)); } catch { /* Ignore disabled storage. */ }
    const context = output.current;
    const gain = gainNode.current;
    if (context && gain && context.state !== "closed") {
      gain.gain.setTargetAtTime(clamped, context.currentTime, 0.015);
    }
  }

  function prepareOutput() {
    try {
      const context = output.current ??= new AudioContext();
      ensureAudioChain(context);
      if (context.state !== "running") void context.resume().catch(() => {});
    } catch {
      // Report the playback failure through play().
    }
  }

  function finishPlayback(suppressResume = false) {
    const job = active.current;
    if (!job) return;
    active.current = null;
    job.controller.abort();
    job.stop?.();
    setStatus(null);
    setWakeSpeaking(false);
    if (suppressResume || !job.pauseRequested) return;
    const finishResume = job.afterMode === "listening" && resumeListening ? resumeListening : resume;
    window.clearTimeout(resumeTimer.current);
    if (job.resumeDelayMs === undefined) finishResume();
    else resumeTimer.current = window.setTimeout(finishResume, job.resumeDelayMs);
  }

  function stop() {
    const stopped = [active.current, ...queue.current];
    queue.current = [];
    finishPlayback();
    for (const cancel of pendingSystem.current) cancel();
    for (const item of stopped) item?.onFinished?.(false, "播报已停止。");
  }

  function discardOperationSpeech() {
    const discarded = queue.current.filter(item => item.operation);
    queue.current = queue.current.filter(item => !item.operation);
    for (const request of discarded) {
      if ("phrases" in request) request.cancel();
      request.onFinished?.(false);
    }
    playNext();
  }

  function interruptReplies(suppressResume = false) {
    queue.current = queue.current.filter(item => item.inspection);
    if (!active.current?.inspection) finishPlayback(suppressResume);
    for (const cancel of pendingSystem.current) cancel();
    if (!suppressResume) playNext();
  }

  function warmWakeReply(text: string, voiceId = voice?.id) {
    const phrase = text.trim();
    if (!phrase || !voiceId) return;
    const key = `${voiceId}:${phrase}`;
    if (wakeCache.current.has(key)) return;
    void fetch(speechApi + "/synthesis", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: voiceId, text: phrase, waitForTurn: true }),
    })
      .then(response => (response.ok ? response.arrayBuffer() : null))
      .then(bytes => {
        if (bytes && bytes.byteLength > 0) wakeCache.current.set(key, bytes);
      })
      .catch(() => {});
  }

  function speakWakeReply(
    text: string,
    options: { engine: "backend" | "system"; speed: number; voiceId?: string },
  ) {
    const phrase = text.trim() || "我在，请说";
    interruptReplies(true);

    if (options.engine === "system") {
      const stream = streamSystem(options.speed, { afterMode: "listening", silentOnError: true });
      stream.finish(phrase);
      return;
    }
    prepareOutput();
    const voiceId = options.voiceId ?? voice?.id ?? "3";
    const cacheKey = `${voiceId}:${phrase}`;
    const cached = wakeCache.current.get(cacheKey);
    if (cached) {
      queue.current.push({
        wavBytes: cached,
        afterMode: "listening",
        fallbackText: phrase,
        fallbackRate: options.speed,
        silentOnError: true,
      });
    } else {
      queue.current.push({
        url: speechApi + "/synthesis",
        body: { voice: voiceId, text: phrase },
        cacheKey,
        afterMode: "listening",
        fallbackText: phrase,
        fallbackRate: options.speed,
        silentOnError: true,
      });
    }
    playNext();
  }

  async function play(text: string, voiceId = voice?.id) {
    if (!voiceId) {
      setMessage(loading ? "正在读取 Kokoro 人声，请稍候。" : "Kokoro 人声暂不可用。");
      return false;
    }
    return playRequest({ url: speechApi + "/synthesis", body: { voice: voiceId, text } });
  }

  function playRule(rule: RuleMatch, text: string, preview = false) {
    return playRequest({ url: ruleUrl(rule) + "/render", body: { text, revision: rule.revision, preview } });
  }

  function playNext() {
    if (active.current) return;
    const next = queue.current.shift();
    if (next) void playRequest(next);
  }

  function enqueue(text: string, voiceId = voice?.id ?? "3", onSegment?: SegmentStart) {
    const chunks = text.trim().match(/[\s\S]{1,600}/gu) ?? [];
    chunks.forEach(chunk => {
      if (chunk.trim()) queue.current.push({ url: speechApi + "/synthesis", body: { voice: voiceId, text: chunk },
        onSegment: (_, ms) => onSegment?.(chunk.length, ms) });
    });
    playNext();
  }

  function enqueueRule(rule: RuleMatch, text: string, onSegment?: SegmentStart) {
    queue.current.push({ onSegment, url: ruleUrl(rule) + "/render", body: { revision: rule.revision, text } });
    playNext();
  }

  function enqueueAudio(audio: string, onSegment?: SegmentStart) {
    queue.current.push({ audio, onSegment });
    playNext();
  }

  function streamSystem(rate: number, options?: SpeechOptions & { waitingForAI?: boolean }) {
    let pending = "";
    let queued = false;
    let closed = false;
    let writer!: ReadableStreamDefaultController<string>;
    const controller = new AbortController();
    const request: Extract<AudioRequest, SystemRequest> = {
      phrases: new ReadableStream({ start(value) { writer = value; } }),
      rate,
      signal: controller.signal,
      ...options,
      cancel: () => controller.abort(),
    };
    pendingSystem.current.add(request.cancel);
    const waitingTimer = request.waitingForAI ? window.setTimeout(start, thinkingDelay) : undefined;

    function close() {
      if (closed) return;
      closed = true;
      window.clearTimeout(waitingTimer);
      request.waitingForAI = false;
      pending = "";
      writer.close();
      pendingSystem.current.delete(request.cancel);
    }

    request.signal.addEventListener("abort", () => {
      queue.current = queue.current.filter(item => item !== request);
      close();
    }, { once: true });

    function start() {
      if (closed || queued) return;
      queued = true;
      queue.current.push(request);
      playNext();
    }

    function send(text: string, localOpening = false) {
      const phrase = text.trim();
      if (!phrase || !/[\p{L}\p{N}]/u.test(phrase)) return;
      window.clearTimeout(waitingTimer);
      if (!localOpening) request.waitingForAI = false;
      writer.enqueue(phrase);
      start();
    }

    function append(text: string, localOpening = false) {
      if (closed) return;
      pending += text;
      let start = 0;
      for (const match of pending.matchAll(sentenceBreak)) {
        const end = match.index + match[0].length;
        send(pending.slice(start, end), localOpening);
        start = end;
      }
      pending = pending.slice(start);
    }

    function finish(text = "") {
      if (closed) return;
      append(text);
      send(pending);
      close();
    }

    return { append, finish, cancel: request.cancel, send, close };
  }

  function enqueueSystem(text: string, rate: number, onSegment?: SegmentStart) {
    streamSystem(rate, { onSegment }).finish(text);
  }

  function enqueueInspection(text: string, settings: { engine: "system" | "backend"; speed: number },
    onFinished: SpeechFinished, shouldPlay?: () => boolean, operation = false, onStarted?: () => void, cancellation?: AbortSignal) {
    if (volumeRef.current === 0) {
      onFinished(false, "语音已静音。调高产线助手的音量后可重播。");
      return;
    }
    const options = { inspection: true, operation, onStarted, onFinished, shouldPlay, cancellation };
    if (settings.engine === "system") {
      const stream = streamSystem(settings.speed, options);
      stream.send(text);
      stream.close();
      return;
    }
    queue.current.push({ url: speechApi + "/synthesis", body: { voice: voice?.id ?? "3", text, waitForTurn: true },
      ...options });
    playNext();
  }

  function markPlaying(job: Playback) {
    if (active.current !== job) return;
    setStatus("playing");
    // System speech can start several phrases for a single queued request.
    job.onStarted?.();
    job.onStarted = undefined;
  }

  function speakPhrase(synthesis: SpeechSynthesis, text: string, voice: SpeechSynthesisVoice, rate: number, job: Playback,
    prompt = false) {
    return new Promise<void>((resolve, reject) => {
      const pronounced = text.replace(initialism, value => " " + Array.from(value.toUpperCase().replace("/", "")).join(" ") + " ");
      const utterance = new SpeechSynthesisUtterance(pronounced.trim());
      utterance.voice = voice;
      utterance.lang = voice.lang;
      utterance.rate = rate;
      utterance.volume = Math.min(1, Math.max(0, volumeRef.current));
      let startTimer: number | undefined;
      const reset = () => {
        if (startTimer !== undefined) window.clearTimeout(startTimer);
        utterance.onstart = utterance.onend = utterance.onerror = null;
        job.stop = undefined;
      };
      utterance.onstart = () => {
        window.clearTimeout(startTimer);
        if (!prompt) job.onSegment?.(text.length, Math.round(text.length * 240 / rate));
        markPlaying(job);
      };
      utterance.onend = () => { reset(); resolve(); };
      utterance.onerror = event => {
        reset();
        reject(new Error(event.error === "not-allowed" ? "请点击重播，允许浏览器播放系统语音。" : "系统语音播放失败，请点击重播。"));
      };
      job.stop = () => { reset(); synthesis.cancel(); resolve(); };
      startTimer = window.setTimeout(() => {
        reset();
        synthesis.cancel();
        reject(new Error("系统语音未开始播放，请点击重播。"));
      }, 3000);
      if (synthesis.paused) synthesis.resume();
      synthesis.speak(utterance);
    });
  }

  async function playSystemText(text: string, rate: number, job: Playback) {
    const synthesis = window.speechSynthesis;
    const systemVoice = synthesis && chineseSystemVoice(synthesis.getVoices());
    if (!systemVoice) throw new Error("当前浏览器未提供系统中文语音。");
    window.clearTimeout(resumeTimer.current);
    job.pauseRequested = true;
    job.resumeDelayMs = job.afterMode === "listening" ? 20 : 120;
    if (!await suspend({ allowBargeIn: !job.inspection && job.afterMode !== "listening" })) throw new Error("暂时无法暂停监听，请重试播报。");
    if (active.current !== job) return;
    await speakPhrase(synthesis, text, systemVoice, rate, job);
  }

  async function playSystem(request: SystemRequest, job: Playback) {
    const synthesis = window.speechSynthesis;
    const voice = synthesis && await waitForSystemVoice(synthesis, job.controller.signal);
    if (!voice) throw new Error("当前浏览器未提供系统中文语音。");
    window.clearTimeout(resumeTimer.current);
    job.pauseRequested = true;
    job.resumeDelayMs = job.afterMode === "listening" ? 20 : 120;
    if (!await suspend({ allowBargeIn: !job.inspection && job.afterMode !== "listening" })) throw new Error("暂时无法暂停监听，请重试播报。");
    if (active.current !== job) return;

    const reader = request.phrases.getReader();
    job.controller.signal.addEventListener("abort", request.cancel, { once: true });
    let playedOpening = false;
    try {
      while (!job.controller.signal.aborted) {
        // The initial wait elapsed before queueing. After a local summary, count from its end.
        let prompt: Promise<void> | undefined;
        const timer = request.waitingForAI ? window.setTimeout(() => {
          if (!request.waitingForAI || job.controller.signal.aborted) return;
          request.waitingForAI = false;
          prompt = speakPhrase(synthesis, "小智正在思考中，请稍候", voice, request.rate, job, true)
            .catch(() => {}) // A failed hint must not discard the answer.
            .finally(() => { if (active.current === job) setStatus("preparing"); });
        }, playedOpening ? thinkingDelay : 0) : undefined;
        const { done, value } = await reader.read();
        window.clearTimeout(timer);
        if (prompt) {
          job.stop?.();
          await prompt;
        }
        if (done || job.controller.signal.aborted) break;
        await speakPhrase(synthesis, value, voice, request.rate, job);
        playedOpening = true;
        if (request.waitingForAI && active.current === job) setStatus("preparing");
      }
    } finally {
      job.controller.signal.removeEventListener("abort", request.cancel);
      reader.releaseLock();
    }
  }

  async function fetchWav(request: Extract<AudioRequest, { url: string }>, signal: AbortSignal) {
    const response = await fetch(request.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request.body),
      signal,
    });
    if (!response.ok) throw await replyError(response, "无法取得回复音频，请重试。");
    return response.arrayBuffer();
  }

  async function playRequest(request: AudioRequest) {
    if (active.current) return false;
    setMessage("");
    const job: Playback = {
      controller: new AbortController(),
      afterMode: request.afterMode,
      silentOnError: request.silentOnError,
      inspection: request.inspection,
      operation: request.operation,
      onSegment: request.onSegment,
      onStarted: request.onStarted,
      onFinished: request.onFinished,
    };
    active.current = job;
    setStatus("preparing");
    setWakeSpeaking(request.afterMode === "listening");
    const complete = (played: boolean, problem?: string) => {
      if (active.current !== job) return;
      finishPlayback();
      request.onFinished?.(played, problem);
      playNext();
    };

    const cancel = () => complete(false);
    if (request.cancellation?.aborted) { cancel(); return false; }
    request.cancellation?.addEventListener("abort", cancel, { once: true, signal: job.controller.signal });
    if ("phrases" in request) request.signal.addEventListener("abort", cancel, { once: true });
    try {
      await acquireSpeechOutput(job.controller.signal);
      if (active.current !== job) return false;
      if (request.shouldPlay?.() === false) {
        complete(true);
        return false;
      }
      if ("phrases" in request) {
        await playSystem(request, job);
        complete(true);
        return true;
      }
      const fallbackText = "fallbackText" in request ? request.fallbackText : undefined;
      const fallbackRate = "fallbackRate" in request ? (request.fallbackRate ?? 1.05) : 1.05;
      try {
        const context = output.current ??= new AudioContext();
        ensureAudioChain(context);
        if (context.state !== "running") await context.resume().catch(() => {});
        if (active.current !== job) return false;
        if (context.state !== "running") throw new Error("请点击播报按钮以开启声音。");
        let bytes: ArrayBuffer;
        if ("wavBytes" in request) {
          bytes = request.wavBytes.slice(0);
        } else if ("audio" in request) {
          bytes = decodeWavBytes(request.audio);
        } else {
          bytes = await fetchWav(request, job.controller.signal);
          if (request.cacheKey && bytes.byteLength > 0) {
            wakeCache.current.set(request.cacheKey, bytes.slice(0));
          }
        }
        const buffer = await context.decodeAudioData(bytes);
        if (active.current !== job) return false;
        // Keep listening while the reply is generated and decoded.
        window.clearTimeout(resumeTimer.current);
        job.pauseRequested = true;
        if (!await suspend({ allowBargeIn: !job.inspection && job.afterMode !== "listening" })) {
          throw new Error("暂时无法暂停监听，请重试播报。");
        }
        if (active.current !== job) return false;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(ensureAudioChain(context));
        source.onended = () => {
          source.disconnect();
          job.stop = undefined;
          complete(true);
        };
        job.stop = () => {
          source.onended = null;
          source.stop();
          source.disconnect();
        };
        source.start();
        job.onSegment?.(0, Math.round(buffer.duration * 1000));
        // Give the device buffer and the acoustic tail time to clear before reopening the mic.
        const outputLatency = (context.baseLatency || 0) + (context.outputLatency || 0.05);
        job.resumeDelayMs = Math.ceil(outputLatency * 1000) + (job.afterMode === "listening" ? 20 : 60);
        markPlaying(job);
        return true;
      } catch (audioError) {
        if (fallbackText && active.current === job && !job.controller.signal.aborted) {
          await playSystemText(fallbackText, fallbackRate, job);
          complete(true);
          return true;
        }
        throw audioError;
      }
    } catch (error) {
      if (active.current === job) {
        const problem = error instanceof Error ? error.message : "语音播报未完成，请重试。";
        if (!job.silentOnError) setMessage(problem);
        complete(false, problem);
      }
      if ("phrases" in request) request.cancel();
      return false;
    } finally {
      if ("phrases" in request) request.signal.removeEventListener("abort", cancel);
    }
  }

  return {
    voices, voice, loading, catalogProblem, select, volume, setVolume, status, wakeSpeaking, message,
    play, playRule, enqueue, enqueueRule, enqueueAudio, enqueueSystem, streamSystem,
    warmWakeReply, speakWakeReply, stop, interruptReplies, enqueueInspection, discardOperationSpeech, prepareOutput,
  };
}
