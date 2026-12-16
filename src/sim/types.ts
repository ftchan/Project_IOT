import process from "../../shared/process.json";
import type { BlueprintProgram, BlueprintRunStatus } from "../blueprint/types";
import type { VisionCapture, QualityCheck } from "../vision/api";

export const PROCESS = process;
export const STEPS = process.steps;
export const DURATION = process.duration;
export const IO_ACTIONS = process.ioActions;
export const PLC_START_SIGNAL = process.startSignal;
export const PLC_STOP_SIGNAL = process.stopSignal;
export const LINE_API = "/api/v1/lines/" + process.line;
export type Vec3 = [number, number, number];
export type JointAngles = [number, number, number, number, number, number];
export type Result = "ok" | "ng";
export type RobotWorkState = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface Capture {
  cycleId: string;
  captureSeq: 1 | 2;
  at: number | null;
  result: Result | "located";
  image: string | null;
  reason: string;
  sessionId?: string;
  source?: "camera" | "files";
  bindingSource?: "plc" | "manual";
  evidenceSource?: "preset";
  capturedAt?: string;
  overlay?: string;
  recipe?: { name: string; revision: number; digest?: string | null };
  checks?: QualityCheck[];
  glue?: VisionCapture["glue"];
  measurements: {
    xMm?: number;
    yMm?: number;
    angleDeg?: number;
    widthMm?: number;
    widthMinMm?: number;
    widthMaxMm?: number;
    gapMm?: number;
  };
}

export type PlcBits = Readonly<Record<string, boolean | 0 | 1>>;
export type PlcRegisters = Readonly<Record<string, number | undefined>>;
export type PlcReadings = { io: PlcBits | null; registers: PlcRegisters | null };

interface FrameBase {
  cycleId: string;
  sequence: number;
  elapsed: number;
  stage: string;
  stageIndex: number;
  stageProgress: number;
  captures: Capture[];
}

interface PlcFrame {
  io?: PlcBits;
  step: number;
  captureSeq: number;
}

export interface AbbSignal {
  name: string;
  type: "DI" | "DO" | "GI" | "GO" | "AI" | "AO";
  value: number;
  category?: string;
}

export interface AbbProgramSource {
  task: string;
  module: string;
  routine: string;
  revision: string;
  lines: string[];
}

export interface AbbCollectorStatus {
  enabled: boolean;
  url: string;
  user: string;
  hasPassword: boolean;
  unit: string;
  task: string;
  tool: string;
  interval: number;
  connected: boolean;
  paused?: boolean;
  lastSampleAtMs: number | null;
  latencyMs: number | null;
  error: string;
  warning?: string;
  events?: { at: number; source: "PLC" | "ABB" | "主机"; text: string }[];
  sampleCount: number;
}

export type PlcAccessMode = "read-only" | "read-write";

export interface PlcCollectorSummary {
  pduSize: number | null;
  readTransport?: "s7" | "web";
  webWriteAllowed?: boolean;
  webWriteError?: string;
  mode: "auto" | "manual" | "unknown";
  running: boolean;
  stopped: boolean;
  pointCount: number;
  registerCount: number;
  activeCounts: Record<"I" | "Q" | "M" | "V", number>;
  yAxisPos: number | null;
  yAxisSpeed: number | null;
  zAxisPos: number | null;
  zAxisSpeed: number | null;
  yHomed: boolean;
  zHomed: boolean;
  rawHex: Record<"I" | "Q" | "M", string>;
}

export interface PlcCollectorStatus {
  enabled: boolean;
  accessMode: PlcAccessMode;
  host: string;
  port: number;
  localTsap: string;
  remoteTsap: string;
  interval: number;
  webInterval: number;
  connected: boolean;
  paused?: boolean;
  lastSampleAtMs: number | null;
  latencyMs: number | null;
  error: string;
  sampleCount: number;
  summary: PlcCollectorSummary | null;
}

interface AbbFrame {
  program: string;
  joints: JointAngles;
  tcpM: Vec3;
  tcpValid?: boolean;
  gripperFresh?: boolean;
  observedAtMs?: number;
  io?: PlcBits;
  signals?: AbbSignal[];
  goShuchu?: RobotWorkState;
  opMode?: string;
  ctrlState?: string;
  execState?: string;
  speedRatio?: number;
  mechUnit?: string;
  tool?: string;
  task?: string;
  module?: string;
  routine?: string;
  loads?: JointAngles;
  line?: number;
  statement?: string;
  programRevision?: string;
  programSync?: "denied" | "mode" | "pending" | "unavailable";
}

export interface AbbLiveData extends AbbFrame {
  running: boolean;
  opening?: number;
}

export interface SimulationFrame extends FrameBase {
  source: "simulation";
  plc: PlcFrame & {
    infrared?: boolean;
    infeedTravel?: number;
    dispensing?: boolean;
    uvLampOn: boolean;
    beltTravel: number;
    gantryX: number;
    gantryY: number;
    gantryOpening: number;
    glueProgress: number;
    glueGap?: boolean;
  };
  abb: AbbFrame & { opening: number };
}

export interface LiveFrame extends FrameBase {
  source: "live";
  plc: PlcFrame & { io: PlcBits; registers?: PlcRegisters };
  abb: AbbFrame & { opening?: number };
  validUntil?: number;
}

export type Frame = SimulationFrame | LiveFrame;

export interface Statistics {
  total: number;
  ok: number;
  ng: number;
  yield: number | null;
  takt: number;
}

export type DeviceStatus = "waiting" | "online" | "stale";
export type ConveyorDirection = "forward" | "reverse";

export interface ConveyorDirections {
  infeed: ConveyorDirection;
  uv: ConveyorDirection;
}

export interface IoPointStatus {
  address: string;
  action: string;
  plcValue: boolean | null;
  robotValue?: boolean | null;
  override: boolean | number | null;
  active: boolean;
}

export interface WorkpieceEnd {
  cycleId: string;
  status: "ok" | "ng" | "stopped" | "completed";
  source?: "manual-reject";
  elapsed: number;
  observedAtMs: number;
}

export interface WorkcellStatus {
  interruptions?: Partial<Record<"plc" | "abb", {
    lastPacketAtMs: number; detectedAtMs: number | null; delayMs: number | null; recoveredAtMs: number | null;
  }>>;
  mode: "live";
  plc: DeviceStatus;
  abb: DeviceStatus;
  planValid: boolean | null;
  plan: { stage: string; input: string; output: string }[];
  pointCount: number;
  missingPoints: string[];
  unlinkedStage: string | null;
  liveReady: boolean;
  liveCycleId?: string | null;
  liveStage?: string | null;
  liveElapsed?: number | null;
  liveMode?: "auto" | "manual" | "unknown";
  liveEnd?: WorkpieceEnd | null;
  liveStopped?: boolean;
  liveRunning: boolean;
  robotMode?: "auto" | "manual" | "unknown";
  robotWorkState?: RobotWorkState | null;
  manualIoOverrides?: Record<string, boolean | number>;
  liveStartLatched?: boolean;
  ioDebugEnabled: boolean;
  ioPoints: IoPointStatus[];
  liveIoPoints?: IoPointStatus[];
  blueprintIoPoints?: IoPointStatus[];
  conveyorDirections?: ConveyorDirections;
  blueprintDirections?: ConveyorDirections;
  blueprint?: BlueprintProgram | null;
  blueprintRun?: BlueprintRunStatus;
}

export interface InspectionEvidence {
  cycleId: string;
  imageUrl: string;
  annotationUrl?: string;
  detailUrl?: string;
  checks?: import("../vision/api").QualityCheck[];
  located?: boolean;
  reason?: string;
  pose?: import("../vision/api").VisionCapture["pose"];
  judgmentSource?: "operator";
  evidenceSource?: "preset";
  sampleOnly?: boolean;
  source: "live" | "simulation";
  analysisSource?: "deepseek" | "local";
  result: Result;
}

export interface QualityAnnouncement extends InspectionEvidence {
  id: string;
  turnId: string;
  capturedAt: string;
  completedAtMs?: number;
  bindingSource?: "plc" | "standalone" | null;
  text: string | null;
  speechInOperationFeed?: boolean;
}

export interface OperationAnnouncement {
  id: string;
  text: string;
  observedAtMs: number;
  kind?: "stage" | "diagnostic";
}

export interface Snapshot {
  type: "snapshot";
  lineId: string;
  source: "live";
  operation?: "running" | "idle";
  sentAt: number;
  frame: Frame | null;
  statistics: Statistics | null;
  workcell?: WorkcellStatus;
  qualityAnnouncements?: QualityAnnouncement[];
  operationAnnouncements?: OperationAnnouncement[];
  liveCaptureId?: string | null;
  simulationCaptureId?: string | null;
  plcIO?: PlcBits | null;
  plcRegisters?: PlcRegisters | null;
  abbTcp?: { tcpM: Vec3; observedAtMs: number } | null;
  robotIO?: PlcBits | null;
  abbLive?: AbbLiveData | null;
}

export interface CycleSummary {
  cycleId: string;
  duration: number;
  result: Result | null;
  captureCount: number;
  decisionInspectionId?: string | null;
  destination?: "finished" | "reject" | null;
  routingConflict?: boolean;
  end?: WorkpieceEnd;
}

export interface RoutingEvent {
  eventId: string;
  source: "plc" | "abb";
  inspectionId: string;
  verdict: Result;
  phase: "accepted" | "completed";
  destination: "uv" | "finished" | "reject";
  observedAt: string;
  receivedAt: string;
}

export interface TracePoint {
  stage: string;
  at: number;
  tcpM: Vec3;
  program?: string | null;
  line?: number | null;
}

export interface RecordedPlcSample {
  elapsed: number;
  validUntil: number;
  stage: string;
  io: PlcBits;
  registers: PlcRegisters;
}

export interface Cycle extends CycleSummary {
  tracePoints?: TracePoint[];
  traceTruncated?: boolean;
  stageTimings?: Array<{ stage: string; visit: number; startElapsed: number | null; endElapsed: number | null; source?: "io" }>;
  captures: Capture[];
  frames: Frame[];
  plcSamples?: RecordedPlcSample[];
  events: Array<{ at: number; label: string; type: "stage" | "capture"; stage?: string; captureSeq?: 1 | 2; result?: Capture["result"] }>;
  routingEvents?: RoutingEvent[];
}

export const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export function smooth(t: number) {
  const x = clamp(t);
  return x * x * (3 - 2 * x);
}

function durationParts(seconds: number, fractionDigits: number) {
  const scale = 10 ** fractionDigits;
  const total = Math.round(Math.max(0, seconds) * scale);
  return {
    hours: Math.floor(total / (3600 * scale)),
    minutes: Math.floor(total / (60 * scale)) % 60,
    remainder: (total % (60 * scale)) / scale,
  };
}

export function formatDuration(seconds: number | null, fractionDigits = 1) {
  if (seconds === null || !Number.isFinite(seconds)) return "—";
  const { hours, minutes, remainder } = durationParts(seconds, fractionDigits);
  const parts = [];
  if (hours) parts.push(`${hours} 小时`);
  if (hours || minutes) parts.push(`${minutes} 分`);
  parts.push(`${remainder} 秒`);
  return parts.join(" ");
}

export function fmtTime(seconds: number, decimal = true) {
  const { hours, minutes, remainder } = durationParts(seconds, 1);
  const minute = String(minutes).padStart(2, "0");
  const second = decimal ? remainder.toFixed(1).padStart(4, "0") : String(Math.floor(remainder)).padStart(2, "0");
  return (hours ? String(hours).padStart(2, "0") + ":" : "") + `${minute}:${second}`;
}

export function interpolate(first: Frame, next: Frame, t: number): Frame {
  if (first.source !== "simulation" || next.source !== "simulation" || first.cycleId !== next.cycleId || t >= 1) return next;
  const f = clamp(t);
  return {
    ...first, elapsed: lerp(first.elapsed, next.elapsed, f),
    stageProgress: first.stage === next.stage ? lerp(first.stageProgress, next.stageProgress, f) : first.stageProgress,
    abb: {
      ...first.abb,
      joints: first.abb.joints.map((a, i) => lerp(a, next.abb.joints[i], f)) as JointAngles,
      tcpM: first.abb.tcpM.map((a, i) => lerp(a, next.abb.tcpM[i], f)) as Vec3,
      opening: lerp(first.abb.opening, next.abb.opening, f),
    },
    plc: {
      ...first.plc,
      infeedTravel: first.plc.infeedTravel === undefined || next.plc.infeedTravel === undefined
        ? first.plc.infeedTravel : lerp(first.plc.infeedTravel, next.plc.infeedTravel, f),
      beltTravel: lerp(first.plc.beltTravel, next.plc.beltTravel, f),
      gantryX: lerp(first.plc.gantryX, next.plc.gantryX, f),
      gantryY: lerp(first.plc.gantryY, next.plc.gantryY, f),
      gantryOpening: lerp(first.plc.gantryOpening, next.plc.gantryOpening, f),
      glueProgress: lerp(first.plc.glueProgress, next.plc.glueProgress, f),
    },
  };
}

export function sampleIndexAt(samples: readonly { elapsed: number }[], seconds: number) {
  if (!samples.length || seconds < samples[0].elapsed) return -1;
  let low = 0, high = samples.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (samples[mid].elapsed <= seconds) low = mid;
    else high = mid;
  }
  return low;
}

export function frameFromHistory(cycle: Cycle, seconds: number) {
  const index = sampleIndexAt(cycle.frames, seconds);
  if (index < 0) return null;
  const first = cycle.frames[index], next = cycle.frames[index + 1];
  if (first.source === "live") {
    const validUntil = first.validUntil ?? first.elapsed;
    if (seconds > validUntil) return null;
    if (next?.source !== "live" || first.cycleId !== next.cycleId) return first;
    const gap = next.elapsed - first.elapsed;
    if (gap <= 0 || gap > 1.5 || next.elapsed > validUntil) return first;
    const fraction = (seconds - first.elapsed) / gap;
    return {
      ...first,
      elapsed: seconds,
      abb: {
        ...first.abb,
        joints: first.abb.joints.map((angle, index) => lerp(angle, next.abb.joints[index], fraction)) as JointAngles,
      },
    };
  }
  if (!next || next.elapsed <= first.elapsed) return first;
  return interpolate(first, next, (seconds - first.elapsed) / (next.elapsed - first.elapsed));
}
