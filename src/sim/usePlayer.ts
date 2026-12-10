import { useCallback, useEffect, useRef, useState } from "react";
import { clamp, frameFromHistory, LINE_API, type Cycle, type CycleSummary, type TracePoint } from "./types";

export async function getCycle(id: string, signal?: AbortSignal, includeFrames = true, includeTrace = false): Promise<Cycle> {
  const params = new URLSearchParams();
  if (!includeFrames) params.set("includeFrames", "false");
  if (includeTrace) params.set("includeTrace", "true");
  const response = await fetch(LINE_API + "/cycles/" + encodeURIComponent(id) + (params.size ? "?" + params : ""),
    { signal, cache: "no-store" });
  if (!response.ok) throw new Error(response.status === 404 ? "未找到工件 " + id : "工件历史暂不可用");
  return response.json();
}

export async function getCycles(signal?: AbortSignal): Promise<CycleSummary[]> {
  const response = await fetch(LINE_API + "/cycles", { signal, cache: "no-store" });
  if (!response.ok) throw new Error("无法读取工件列表");
  return (await response.json()).cycles;
}

export async function getCycleRecords(search: string, cursor: string | null, signal: AbortSignal): Promise<{
  cycleIds: string[];
  nextCursor: string | null;
}> {
  const params = new URLSearchParams();
  if (search) params.set("search", search);
  if (cursor) params.set("cursor", cursor);
  const response = await fetch(LINE_API + "/cycle-records?" + params, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("无法读取往期作业");
  return response.json();
}

export async function deleteCycle(id: string): Promise<void> {
  const response = await fetch(LINE_API + "/cycles/" + encodeURIComponent(id), { method: "DELETE" });
  if (response.ok) return;
  const error = await response.json().catch(() => null);
  throw new Error(typeof error?.detail === "string" ? error.detail : "无法删除往期作业。");
}

export async function clearWorkstationHistory(confirmation: string): Promise<void> {
  const response = await fetch(LINE_API + "/history", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ confirmation }),
  });
  if (response.ok) return;
  const error = await response.json().catch(() => null);
  throw new Error(typeof error?.detail === "string" ? error.detail : "无法清空工作站历史数据。");
}

export async function getTracePoints(id: string, signal: AbortSignal, stage?: string): Promise<TracePoint[]> {
  const query = stage ? "?" + new URLSearchParams({ stage }) : "";
  const response = await fetch(LINE_API + "/trace/" + encodeURIComponent(id) + query, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("无法读取轨迹点");
  return (await response.json()).tracePoints;
}

type Playback = { cycle: Cycle; at: number; epoch: number; speed: number; playing: boolean };

const readElapsed = (p: Playback, now = performance.now()) =>
  clamp(p.at + (p.playing ? (now - p.epoch) / 1000 * p.speed : 0), 0, p.cycle.duration);

export function usePlayer(refreshUi = true) {
  const [playback, setPlayback] = useState<Playback | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);

  const elapsed = playback ? readElapsed(playback) : 0;
  const playing = Boolean(playback?.playing && elapsed < playback.cycle.duration);

  useEffect(() => {
    if (!refreshUi || !playing) return;
    const timer = window.setInterval(() => setRefresh(n => n + 1), 85);
    return () => window.clearInterval(timer);
  }, [playing, refreshUi]);

  const pin = useCallback(async (id: string, at: number, play = false, speed = 1, includeTrace = false) => {
    const request = ++generation.current;
    setLoading(true);
    setError(null);
    try {
      const cycle = await getCycle(id, undefined, true, includeTrace);
      if (request === generation.current) {
        setPlayback({ cycle, at: clamp(at, 0, cycle.duration), playing: play, epoch: performance.now(), speed });
      }
    } catch (cause) {
      if (request === generation.current) setError(cause instanceof Error ? cause.message : "无法读取工件");
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }, []);

  function seek(seconds: number) {
    setPlayback(p => p ? { ...p, at: clamp(seconds, 0, p.cycle.duration), epoch: performance.now(), playing: false } : p);
  }

  function toggle() {
    setPlayback(p => {
      if (!p) return p;
      const t = readElapsed(p);
      const ended = t >= p.cycle.duration;
      return { ...p, at: ended ? 0 : t, epoch: performance.now(), playing: ended || !p.playing };
    });
  }

  function changeSpeed(speed: number) {
    setPlayback(p => p ? { ...p, at: readElapsed(p), epoch: performance.now(), speed } : p);
  }

  const follow = useCallback(() => {
    generation.current++;
    setPlayback(null);
    setLoading(false);
    setError(null);
  }, []);

  const readTime = useCallback(() => playback ? readElapsed(playback) : 0, [playback]);
  const readFrame = useCallback(() => playback ? frameFromHistory(playback.cycle, readTime()) : null, [playback, readTime]);

  // A lightweight UI tick re-renders the timeline, while Three.js interpolates independently.
  void refresh;
  return { playback, elapsed, playing, loading, error, pin, seek, toggle, changeSpeed, follow, readFrame, readTime };
}
