import config from "../../shared/workcell-io.json";
import type { PlcBits, RobotWorkState, WorkcellStatus } from "./types";

export type PointMode = "manual" | "auto" | "both" | "unverified";
export type PointDirection = "read" | "write" | "candidate";
export interface WorkcellPoint {
  address: string;
  component: string;
  label: string;
  mode: PointMode;
  direction: PointDirection;
  action: string;
  note: string;
}

export const WORKCELL_POINTS = config.points as WorkcellPoint[];
export const WORKCELL_BINDINGS = config.bindings;
export const GANTRY_GRIPPER_CLOSED_LEVEL = WORKCELL_BINDINGS["gantry-gripper"].activeLevel;
export const ROBOT_STATE_SIGNAL = config.robot.signal;
export function robotStateLabel(state?: RobotWorkState | null) {
  return state == null ? "未读取" : config.robot.states[state]?.label ?? "未读取";
}

export function robotStateSpeech(state?: RobotWorkState | null) {
  return state == null ? undefined : config.robot.states[state]?.speech ?? undefined;
}

export const workcellPointByAddress = new Map(WORKCELL_POINTS.map(point => [point.address, point]));
export const visionHostPoints = WORKCELL_POINTS.filter(point => point.direction === "write");

// Overrides affect the local model, never the live PLC input or emergency stop.
export function canDebugManualPoint(point: WorkcellPoint) {
  return point.direction === "read" && point.address !== "I0.0";
}

type ManualOverrides = WorkcellStatus["manualIoOverrides"];

export function readBoundAction(action: keyof typeof WORKCELL_BINDINGS, io: PlcBits | null | undefined,
  robotIo: PlcBits | null | undefined, _mode?: WorkcellStatus["liveMode"], overrides?: ManualOverrides) {
  const binding = WORKCELL_BINDINGS[action];
  const activeLevel = action === "robot-gripper" ? config.robot.gripper.closedLevel :
    "activeLevel" in binding ? binding.activeLevel : 1;
  for (const address of [...binding.output, ...binding.feedback]) {
    const override = overrides?.[address];
    if (typeof override === "boolean") return Number(override) === activeLevel;
  }
  for (const address of [...binding.output, ...binding.feedback]) {
    const value = (address.startsWith("DO") ? robotIo : io)?.[address];
    if (value !== undefined) return Number(value) === activeLevel;
  }
  return undefined;
}
