import { STEPS, type Snapshot, type WorkcellStatus } from "../sim/types";
import { robotStateSpeech } from "../sim/workcellIo";
import type { Connection } from "../sim/useTelemetry";

export type LineReport = { text: string; id?: string; stage?: boolean };
type ReportSnapshot = Pick<Snapshot, "workcell" | "sentAt" | "operationAnnouncements" | "qualityAnnouncements">;

const idleSpeech = "等待产线作业。";

function stageSpeech(cell: WorkcellStatus) {
  const run = cell.blueprintRun;
  if (cell.ioDebugEnabled) {
    if (!run || run.state === "idle") return "调试模式，等待模拟作业。";
    if (run.state === "paused") return "模拟作业已暂停。";
    if (run.state === "completed") return "模拟作业已完成。";
    if (run.waitingFor || run.state === "waiting") return "模拟作业，" + (run.waitingFor || "等待启动") + "。";
    let elapsed = run.elapsed;
    for (const step of cell.blueprint?.steps ?? []) {
      elapsed -= Math.max(.2, step.duration);
      if (elapsed < 0) return "模拟作业，" + step.label + "。";
    }
    return "模拟作业运行中。";
  }
  if (cell.liveStopped) return "产线已停止。";
  const stage = STEPS.find(item => item.id === cell.liveStage);
  const robot = cell.abb === "online" && robotStateSpeech(cell.robotWorkState);
  if (cell.liveRunning && stage) {
    if (robot && (stage.id === "dispense" || stage.id === "inspect") && (cell.robotWorkState ?? 0) >= 2) return robot;
    return stage.label + "。";
  }
  if (run?.mode === "plc" && run.state === "running" && run.stepIndex != null) {
    return run.waitingFor || `产线联动，第${run.stepIndex + 1}步。`;
  }
  if (cell.liveEnd) return {
    ok: "合格电路板已放到成品托盘。", ng: "不合格电路板已放到废料托盘。",
    completed: "作业完成。", stopped: "作业已停止。",
  }[cell.liveEnd.status];
  return robot || (cell.liveRunning ? "产线运行中。" : idleSpeech);
}

function devices(cell: WorkcellStatus, previous?: WorkcellStatus) {
  if (cell.ioDebugEnabled) return "";
  let text = "";
  for (const key of ["plc", "abb"] as const) {
    const online = cell[key] === "online";
    if (previous && !previous.ioDebugEnabled && online === (previous[key] === "online")) continue;
    const name = key === "plc" ? "PLC" : "机器人";
    text += name + (online ? "已连接。" : "未连接。");
  }
  return text;
}

// Start from the current state, never replay the snapshot's recent history.
// Subsequent server events take precedence over inferred stage changes.
export function createLineReporter() {
  let previous: WorkcellStatus | undefined;
  let lastStage = "";
  let connection: Connection | undefined;
  let reporting = false;
  const seen = new Map<string, number>();
  return (next: Connection, snapshot: ReportSnapshot | null, detailed = true, refresh = false): LineReport[] => {
    const cell = snapshot?.workcell;
    const changed = next !== connection;
    const joined = detailed && (!reporting || refresh);
    reporting = detailed;
    connection = next;
    // A locally captured frame can be diagnosed even without PLC telemetry.
    const reports: LineReport[] = [];
    const cutoff = snapshot ? snapshot.sentAt - 60000 : -Infinity;
    for (const [id, at] of seen) if (at <= cutoff) seen.delete(id);
    for (const event of snapshot?.operationAnnouncements ?? []) {
      if (event.kind !== "diagnostic" || seen.has(event.id) || event.observedAtMs <= cutoff) continue;
      seen.set(event.id, event.observedAtMs);
      reports.push({ id: event.id, text: event.text });
    }
    if (next !== "online" || !cell) {
      previous = undefined;
      if (detailed && (changed || joined)) reports.push({ text: next === "offline" ? "产线数据连接已断开。" : "正在连接产线。", stage: true });
      return reports;
    }
    const startingLive = !previous && cell.liveRunning && !cell.ioDebugEnabled;
    const startAtCurrent = !previous && (detailed || startingLive);
    // Seed the display silently so only subsequent device changes are spoken.
    const opening = joined || !previous;
    const deviceChange = detailed && !opening && devices(cell, previous);
    if (deviceChange) reports.push({ text: deviceChange });
    for (const event of snapshot.operationAnnouncements ?? []) {
      if (seen.has(event.id) || event.observedAtMs <= cutoff) continue;
      seen.set(event.id, event.observedAtMs);
      if (startAtCurrent) continue;
      reports.push({ id: event.id, text: event.text, stage: event.kind === "stage" });
    }
    if (detailed) {
      const stage = stageSpeech(cell);
      const announceStage = opening ? stage !== idleSpeech : stage !== lastStage;
      if (announceStage && !reports.some(item => item.stage)) {
        reports.push({ text: stage, stage: true });
      }
      lastStage = stage;
    } else if (startingLive) {
      const state = cell.robotWorkState;
      const robot = state != null && state >= 2 && state <= 6 ? robotStateSpeech(state) : undefined;
      const stage = STEPS.find(step => step.id === cell.liveStage);
      const text = robot ?? (stage && `${stage.label}。`);
      if (text) reports.push({ text, stage: true });
    }
    for (const event of snapshot.qualityAnnouncements ?? []) {
      if (!event.text || event.speechInOperationFeed || seen.has(event.id)) continue;
      const at = event.completedAtMs ?? Date.parse(event.capturedAt);
      if (!Number.isFinite(at) || at <= cutoff) continue;
      seen.set(event.id, at);
      if (startAtCurrent) continue;
      const prefix = detailed && event.source === "simulation" ? "模拟质检，" : "";
      const result = event.result === "ok" ? "质检合格。" : "质检不合格。";
      // The local synthesis endpoint accepts up to 600 characters per request.
      const text = prefix + event.text;
      reports.push({ id: event.id, text: text.length > 600 ? prefix + result : text });
    }
    previous = cell;
    return reports;
  };
}
