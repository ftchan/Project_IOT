import { useEffect, useState } from "react";
import { LINE_API, PROCESS, type Frame, type OperationAnnouncement, type PlcReadings, type QualityAnnouncement,
  type Snapshot, type WorkcellStatus } from "./types";

export type Connection = "connecting" | "online" | "offline";

const uiNotifyIntervalMs = 85;
const maxTelemetrySamples = 1200;
const keepTelemetrySamples = 1000;

function retainPlcValues<T>(previous: Readonly<Record<string, T>> | null, incoming?: Readonly<Record<string, T>> | null) {
  let updated: Record<string, T> | undefined;
  for (const [address, value] of Object.entries(incoming ?? {})) {
    if (value == null || previous?.[address] === value) continue;
    updated ??= { ...previous };
    updated[address] = value;
  }
  return updated ?? previous;
}

function createTelemetryFeed() {
  const listeners = new Set<() => void>();
  const samples = { current: [] as Frame[] };
  let snapshot: Snapshot | null = null;
  let connection: Connection = "connecting";
  let currentFrame: Frame | null = null;
  let workcell: WorkcellStatus | null = null;
  let qualityAnnouncements: QualityAnnouncement[] = [];
  let operationAnnouncements: OperationAnnouncement[] = [];
  let liveCaptureId: string | null = null;
  let lastPlcReadings: PlcReadings = { io: null, registers: null };
  let workcellKey: string | undefined;
  let lastNotifyAt = 0;
  let pendingNotify: number | undefined;

  function notifyNow() {
    if (pendingNotify !== undefined) {
      window.clearTimeout(pendingNotify);
      pendingNotify = undefined;
    }
    lastNotifyAt = performance.now();
    for (const listener of listeners) listener();
  }

  function scheduleNotify() {
    const elapsed = performance.now() - lastNotifyAt;
    if (elapsed >= uiNotifyIntervalMs) {
      notifyNow();
      return;
    }
    if (pendingNotify !== undefined) return;
    pendingNotify = window.setTimeout(() => {
      pendingNotify = undefined;
      notifyNow();
    }, uiNotifyIntervalMs - elapsed);
  }

  function clearFrames() {
    currentFrame = null;
    if (samples.current.length) samples.current = [];
  }

  function updateWorkcell(status?: WorkcellStatus) {
    const key = status ? JSON.stringify(status) : undefined;
    if (key === workcellKey) return false;
    workcell = status ?? null;
    workcellKey = key;
    return true;
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    getConnection: () => connection,
    getWorkcell: () => workcell,
    getAbbLive: () => snapshot?.abbLive ?? null,
    getQualityAnnouncements: () => qualityAnnouncements,
    getOperationAnnouncements: () => operationAnnouncements,
    getLiveCaptureId: () => liveCaptureId,
    getSimulationCaptureId: () => snapshot?.simulationCaptureId ?? null,
    getPlcIO: () => snapshot?.plcIO ?? null,
    getPlcRegisters: () => snapshot?.plcRegisters ?? null,
    getLastPlcReadings: () => lastPlcReadings,
    samples,
    receive(message: Snapshot, fromSocket: boolean) {
      const prevSnapshot = snapshot;
      const prevFrame = currentFrame;
      if (!message.frame) clearFrames();
      if (message.frame && (!prevFrame || prevFrame.cycleId !== message.frame.cycleId || message.frame.sequence > prevFrame.sequence)) {
        if (prevFrame && prevFrame.cycleId !== message.frame.cycleId) samples.current = [];
        samples.current.push(message.frame);
        if (samples.current.length > maxTelemetrySamples) {
          samples.current = samples.current.slice(-keepTelemetrySamples);
        }
        currentFrame = message.frame;
      }
      snapshot = message;
      if (message.workcell?.plc === "online" && !message.workcell.ioDebugEnabled) {
        const io = retainPlcValues(lastPlcReadings.io, message.plcIO);
        const registers = retainPlcValues(lastPlcReadings.registers, message.plcRegisters);
        if (io !== lastPlcReadings.io || registers !== lastPlcReadings.registers) lastPlcReadings = { io, registers };
      }
      const events = message.qualityAnnouncements ?? [];
      const announcementChanged = events.length !== qualityAnnouncements.length || events.some((event, index) =>
        event.id !== qualityAnnouncements[index]?.id || event.text !== qualityAnnouncements[index].text);
      if (announcementChanged) qualityAnnouncements = events;
      const operationEvents = message.operationAnnouncements ?? [];
      const operationAnnouncementChanged = operationEvents.length !== operationAnnouncements.length ||
        operationEvents.at(-1)?.id !== operationAnnouncements.at(-1)?.id;
      if (operationAnnouncementChanged) operationAnnouncements = operationEvents;
      const triggerChanged = liveCaptureId !== (message.liveCaptureId ?? null);
      liveCaptureId = message.liveCaptureId ?? null;
      const workcellChanged = updateWorkcell(message.workcell);
      const connectionChanged = fromSocket && connection !== "online";
      if (connectionChanged) connection = "online";
      const cycleChanged = prevFrame?.cycleId !== currentFrame?.cycleId;
      const framePresenceChanged = Boolean(prevFrame) !== Boolean(currentFrame);
      const operationChanged = prevSnapshot?.operation !== message.operation;
      const prevAbb = prevSnapshot?.abbLive;
      const nextAbb = message.abbLive;
      const abbImportantChanged =
        Boolean(prevAbb) !== Boolean(nextAbb) ||
        prevAbb?.opMode !== nextAbb?.opMode ||
        prevAbb?.ctrlState !== nextAbb?.ctrlState ||
        prevAbb?.execState !== nextAbb?.execState ||
        prevAbb?.program !== nextAbb?.program ||
        prevAbb?.line !== nextAbb?.line ||
        prevAbb?.programSync !== nextAbb?.programSync ||
        prevAbb?.programRevision !== nextAbb?.programRevision;
      if (!prevSnapshot || connectionChanged || workcellChanged || cycleChanged || framePresenceChanged ||
          operationChanged || abbImportantChanged || announcementChanged || operationAnnouncementChanged || triggerChanged) {
        notifyNow();
      } else {
        scheduleNotify();
      }
    },
    setConnection(next: Connection) {
      if (connection === next) return;
      connection = next;
      if (next === "offline") {
        const debugStatus = workcell?.ioDebugEnabled ? workcell : undefined;
        const run = debugStatus?.blueprintRun;
        updateWorkcell(debugStatus && run?.state === "running"
          ? { ...debugStatus, blueprintRun: { ...run, state: "paused" } }
          : debugStatus);
        liveCaptureId = null;
        if (snapshot) {
          clearFrames();
          snapshot = { ...snapshot, operation: "idle", frame: null, liveCaptureId: null, simulationCaptureId: null,
            plcIO: null, plcRegisters: null, abbTcp: null, robotIO: null, abbLive: null, workcell: workcell ?? undefined };
        }
      }
      notifyNow();
    },
    dispose() {
      if (pendingNotify !== undefined) {
        window.clearTimeout(pendingNotify);
        pendingNotify = undefined;
      }
    },
    readFrame: () => currentFrame,
  };
}

export type TelemetryFeed = Omit<ReturnType<typeof createTelemetryFeed>, "receive" | "setConnection" | "dispose">;

export function useTelemetry(): TelemetryFeed {
  const [feed] = useState(createTelemetryFeed);

  useEffect(() => {
    let closed = false;
    let socket: WebSocket | undefined;
    let retry: number | undefined;
    let attempts = 0;
    let lastReception = 0;
    const controller = new AbortController();
    let initialSnapshotAt = 0;

    function receive(message: Snapshot, fromSocket = false) {
      if (closed || message.type !== "snapshot" || message.source !== "live" || message.frame === undefined) return;
      // A shared WebSocket frame can predate this tab's initial HTTP snapshot.
      const olderThanInitial = fromSocket && message.sentAt < initialSnapshotAt;
      initialSnapshotAt = fromSocket ? 0 : message.sentAt;
      if (olderThanInitial) return;
      lastReception = performance.now();
      feed.receive(message, fromSocket);
    }

    function connect() {
      if (closed) return;
      const url = new URL("/ws/v1/lines/" + PROCESS.line, location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const current = new WebSocket(url);
      socket = current;
      current.onmessage = (event) => {
        try {
          receive(JSON.parse(event.data) as Snapshot, true);
          attempts = 0;
        } catch {
          current.close();
        }
      };
      current.onerror = () => current.close();
      current.onclose = () => {
        if (closed) return;
        feed.setConnection("offline");
        retry = window.setTimeout(connect, Math.min(8000, 600 * 2 ** attempts++));
      };
    }

    fetch(LINE_API + "/snapshot", { signal: controller.signal })
      .then(response => response.ok ? response.json() as Promise<Snapshot> : null)
      .then(data => { if (data && !feed.getSnapshot()) receive(data); })
      .catch(() => {});
    connect();
    const heartbeat = window.setInterval(() => {
      if (lastReception && performance.now() - lastReception > 2500 && socket?.readyState === WebSocket.OPEN) {
        socket.close();
      }
    }, 900);
    return () => {
      closed = true;
      feed.dispose();
      controller.abort();
      socket?.close();
      window.clearTimeout(retry);
      window.clearInterval(heartbeat);
    };
  }, [feed]);

  return feed;
}
