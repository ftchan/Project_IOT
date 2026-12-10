import { clamp, PROCESS, type PlcRegisters } from "./types";

export const GANTRY_PLC = PROCESS.gantry.plcFeedback;
export const gantryAxes = ["y", "z"] as const;
type GantryAxis = typeof gantryAxes[number];
type AxisCalibration = typeof GANTRY_PLC[GantryAxis];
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
  const { negativeTravelMm, positiveTravelMm, modelMin, modelZero, modelMax } = calibration;
  if (negativeTravelMm !== null && positionMm < 0) {
    return modelZero + (modelMax - modelZero) * clamp(-positionMm / negativeTravelMm);
  }
  // The horizontal axis measures distance from the right end, regardless of the reading's sign.
  return modelMin + (modelZero - modelMin) * clamp(1 - Math.abs(positionMm) / positiveTravelMm);
}

export function gantryModelPosition(axis: GantryAxis, positionMm: number) {
  return modelPosition(GANTRY_PLC[axis], positionMm);
}

function positionMm(calibration: AxisCalibration, position: number) {
  const { negativeTravelMm, positiveTravelMm, modelMin, modelZero, modelMax } = calibration;
  if (negativeTravelMm !== null && position > modelZero) {
    return -negativeTravelMm * clamp((position - modelZero) / (modelMax - modelZero));
  }
  return positiveTravelMm * clamp((modelZero - position) / (modelZero - modelMin));
}

export function gantryPositionMm(axis: GantryAxis, position: number) {
  return positionMm(GANTRY_PLC[axis], position);
}

function followAxis(current: number | undefined, calibration: AxisCalibration,
  readingMm: number | undefined, speedMmS: number | undefined, seconds: number, immediate: boolean) {
  if (readingMm === undefined) return current;
  const target = modelPosition(calibration, readingMm);
  if (immediate || current === undefined || !speedMmS) return target;
  // Follow in PLC units so the model moves at the measured speed even across the Z zero point.
  const currentMm = positionMm(calibration, current);
  const travelMm = Math.abs(speedMmS) * seconds;
  return modelPosition(calibration, currentMm + clamp(positionMm(calibration, target) - currentMm, -travelMm, travelMm));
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
