import { PROCESS, type Frame } from "./types";

export const RAPID_FIRST_LINE = 34;
export const RAPID_PREVIEW = [
  "PROC PCB_Dispense()", "  WaitDI di_InfeedIR, 1;",
  "  MoveL pInfeedPick, v100, fine;", "  SetDO do_Grip, 1;",
  "  MoveL pGlueStart, v100, fine;", "  SetDO do_Dispense, 1;",
  "  MoveL pGluePath, v50, fine;", "  Reset do_Dispense;",
  "  MoveL pCamera, v100, fine;", "  PulseDO do_Camera;",
  "  WaitDI di_VisionDone, 1;", "  MoveL pUvInfeed, v100, fine;",
  "  Reset do_Grip;", "  MoveJ pHome, v500, z20;",
  "  WaitDI di_CureDone, 1;", "  WaitDI di_GantryDone, 1;", "ENDPROC",
];
const t = PROCESS.timeline;
const programTimes: readonly [number, number][] = [
  [0, 1], [t.infrared, 2], [t.robotGrasp, 3], [t.robotGrasp + .3, 4],
  [t.dispenseStart, 5], [t.dispenseStart + .1, 6], [t.dispenseEnd, 7],
  [t.dispenseEnd + .4, 8], [t.inspection, 9], [t.inspection + .2, 10],
  [t.inspection + .75, 11], [t.robotRelease, 12], [t.robotRelease + .35, 13],
  [t.robotParked, 14], [t.uvResume, 15], [t.gantryClear, 16],
];

export function rapidPosition(frame: Frame) {
  if (frame.source === "live") return { line: frame.abb.line, statement: frame.abb.statement };
  let offset = 1;
  for (const [at, index] of programTimes) {
    if (frame.elapsed < at) break;
    offset = index;
  }
  const line = RAPID_FIRST_LINE + offset;
  return { line, statement: RAPID_PREVIEW[line - RAPID_FIRST_LINE]?.trim() };
}

export function axisLoads(frame: Frame) {
  if (frame.abb.loads) return frame.abb.loads;
  if (frame.source !== "simulation") return undefined;
  const baseline = [21, 29, 20, 12, 11, 9];
  return frame.abb.joints.map((joint, index) => Math.min(100, Math.round(baseline[index] + Math.abs(joint) * 0.19)));
}
