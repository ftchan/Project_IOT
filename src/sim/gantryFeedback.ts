import { clamp, PROCESS, type PlcRegisters } from "./types";

export const GANTRY_PLC = PROCESS.gantry.plcFeedback;
export const gantryAxes = ["y", "z"] as const;
type GantryAxis = typeof gantryAxes[number];
type AxisCalibration = typeof GANTRY_PLC.y;
export type GantryPose = { x?: number; y?: number };

export const formatPlcNumber = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3, useGrouping: false });

export function gantryReading(axis: GantryAxis, registers?: PlcRegisters | null) {
  const { position, speed } = GANTRY_PLC[axis];
  return {
    positionMm: finiteReading(registers?.[position]),
    speedMmS: finiteReading(registers?.[speed]),
  };
}

function finiteReading(raw: number | undefined) {
  return Number.isFinite(raw) ? raw : undefined;
}

function modelPosition(calibration: AxisCalibration, positionMm: number) {
  const span = calibration.modelMax - calibration.modelMin;
  const fraction = calibration.reference === "right-end"
    ? 1 - Math.abs(positionMm) / GANTRY_PLC.travelMm
    : 0.5 - positionMm / GANTRY_PLC.travelMm;
  return calibration.modelMin + span * clamp(fraction);
}

export function gantryModelPosition(axis: GantryAxis, positionMm: number) {
  return modelPosition(GANTRY_PLC[axis], positionMm);
}

export function gantryPositionMm(axis: GantryAxis, position: number) {
  const calibration = GANTRY_PLC[axis];
  const fraction = clamp((position - calibration.modelMin) / (calibration.modelMax - calibration.modelMin));
  return (calibration.reference === "right-end" ? 1 - fraction : 0.5 - fraction) * GANTRY_PLC.travelMm;
}

function followAxis(current: number | undefined, calibration: AxisCalibration,
  positionMm: number | undefined, speedMmS: number | undefined, seconds: number, immediate: boolean) {
  if (positionMm === undefined) return current;
  const target = modelPosition(calibration, positionMm);
  if (immediate || current === undefined || !speedMmS) return target;
  // Move toward the measured position at the corresponding model speed and stop at the sample.
  const travel = Math.abs(speedMmS) * (calibration.modelMax - calibration.modelMin) * seconds / GANTRY_PLC.travelMm;
  return current + clamp(target - current, -travel, travel);
}

export class GantryFollower {
  private pose: GantryPose = {};
  private lastAt: number | undefined;

  get currentPose(): Readonly<GantryPose> {
    return this.pose;
  }

  reset() {
    const hadFeedback = this.pose.x !== undefined || this.pose.y !== undefined;
    this.pose = {};
    this.lastAt = undefined;
    return hadFeedback;
  }

  update(registers: PlcRegisters | null | undefined, at: number, immediate = false): GantryPose {
    const seconds = this.lastAt === undefined ? 0 : clamp((at - this.lastAt) / 1000, 0, 0.1);
    this.lastAt = at;
    const y = gantryReading("y", registers);
    const z = gantryReading("z", registers);
    this.pose = {
      x: followAxis(this.pose.x, GANTRY_PLC.y, y.positionMm, y.speedMmS, seconds, immediate),
      y: followAxis(this.pose.y, GANTRY_PLC.z, z.positionMm, z.speedMmS, seconds, immediate),
    };
    return this.pose;
  }
}
