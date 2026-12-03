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
export const ROBOT_STATE_SIGNAL = config.robot.signal;
export const PLC_MODE_SELECTOR = "I0.1";

export function readPlcSelectedMode(io: PlcBits | null): "manual" | "auto" | "unknown" {
  const selector = io?.[PLC_MODE_SELECTOR];
  if (selector != null) return selector ? "auto" : "manual";
  if (io?.["M0.1"]) return "auto";
  if (io?.["M0.0"]) return "manual";
  return "unknown";
}

export function robotStateLabel(state?: RobotWorkState | null) {
  return state == null ? "未读取" : config.robot.states[state]?.label ?? "未读取";
}

export const workcellPointByAddress = new Map(WORKCELL_POINTS.map(point => [point.address, point]));
export const visionHostPoints = WORKCELL_POINTS.filter(point => point.direction === "write");

// Both-mode feedback can also be overridden to exercise the manual twin locally.
export function canDebugManualPoint(point: WorkcellPoint) {
  return point.direction !== "write" && (point.mode === "manual" ||
    (point.mode !== "auto" && (
      ["uv-placement", "gantry-x", "gantry-y"].includes(point.action) ||
      Object.entries(WORKCELL_BINDINGS).some(([action, binding]) =>
        ["infeed-belt", "infeed-sensor", "uv-belt", "uv-sensor", "uv-lamp", "camera-light",
          "glue-gripper", "gantry-gripper", "robot-gripper"].includes(action) &&
        [...binding.feedback, ...binding.output].includes(point.address))
    )));
}

type ManualOverrides = WorkcellStatus["manualIoOverrides"];

export function readBoundAction(action: keyof typeof WORKCELL_BINDINGS, io: PlcBits | null | undefined,
  robotIo: PlcBits | null | undefined, mode?: WorkcellStatus["liveMode"], overrides?: ManualOverrides) {
  const binding = WORKCELL_BINDINGS[action];
  for (const address of [...binding.output, ...binding.manual]) {
    const override = overrides?.[address];
    if (typeof override === "boolean") return override;
  }
  const modeAddresses = mode === "manual" ? binding.manual : mode === "auto" ? binding.auto : [];
  for (const address of [...binding.output, ...modeAddresses]) {
    const value = (address.startsWith("DO") ? robotIo : io)?.[address];
    if (value !== undefined) return Boolean(value);
  }
  return undefined;
}
