import { Object3D, Quaternion, Vector3 } from "three";
import { clamp, lerp, PROCESS, smooth, STEPS, type ConveyorDirections, type JointAngles } from "../sim/types";
import { CONVEYOR_ARRIVAL, INFEED_SPEED, infeedRuns, type InfeedSignals } from "../sim/conveyorFeedback";
import type { BlueprintLiveTelemetry, BlueprintProgram, BlueprintRunStatus, BlueprintStep } from "../blueprint/types";
import type { GantryPose } from "../sim/gantryFeedback";
import { Conveyor, Dispenser, Gantry, Robot, VisionCamera } from "./devices";
import type { WorkpieceMotion } from "./workpieceMotion";

export interface ChoreographyBoard {
  coat(fraction: number, gap: boolean): void;
  resinPoint(fraction: number, gap: boolean, target: Vector3): Vector3 | null;
}

export interface ChoreographyScene {
  parent: Object3D;
  robot?: { group: Object3D; action: Robot };
  belt?: { group: Object3D; action: Conveyor };
  uv?: { group: Object3D; action: Conveyor };
  glue?: Dispenser;
  camera?: VisionCamera;
  gantry?: { group: Object3D; action: Gantry; feedback?: GantryPose };
  pcb?: { group: Object3D; board: ChoreographyBoard; scale: readonly number[] };
  motion?: WorkpieceMotion;
  compactLayout: boolean;
}

type PcbCarrier = "belt" | "robot" | "uv" | "gantry" | "outfeed";

interface MachineState {
  pcbCarrier: PcbCarrier;
  pcbPos: Vector3;
  pcbYaw: number;
  glueFraction: number;
  robotTarget: Vector3;
  robotOpening: number;
  needleExtension: number;
  dispensing: boolean;
  cameraFlash: boolean;
  infeedBeltOn: boolean;
  infeedTravel: number;
  infeedInfrared: boolean;
  uvBeltOn: boolean;
  uvTravel: number;
  uvLampOn: boolean;
  uvInfrared: boolean;
  gantryX: number;
  gantryY: number;
  gantryOpening: number;
  activeSignals: string[];
}

const verticalAxis = new Vector3(0, 1, 0);
const PARK_POINT = new Vector3(0.57, 1.09, -0.03);
const { glue: GLUE, gantry: GANTRY, workpiece: WORKPIECE } = PROCESS;
const UV_ARRIVAL_PROGRESS = 0.72;

const stageIndexById = new Map(STEPS.map((step, index) => [step.id, index]));

function segment(progress: number, start: number, end: number) {
  return smooth((progress - start) / Math.max(1e-5, end - start));
}

function behindBoard(origin: Vector3, point: Vector3, distance: number, lift = 0, out = new Vector3()) {
  const dx = point.x - origin.x;
  const dz = point.z - origin.z;
  const radius = Math.max(1e-4, Math.hypot(dx, dz));
  return out.set(point.x - (distance * dx) / radius, point.y + lift, point.z - (distance * dz) / radius);
}

function cloneState(state: MachineState): MachineState {
  return {
    ...state,
    pcbPos: state.pcbPos.clone(),
    robotTarget: state.robotTarget.clone(),
    activeSignals: [...state.activeSignals],
  };
}

interface CalibratedAnchors {
  armOrigin: Vector3;
  infeedEntry: Vector3;
  infeedInfrared: Vector3;
  infeedYaw: number;
  dispenseCenter: Vector3;
  outlet: Vector3;
  inspection: Vector3;
  uvEntry: Vector3;
  uvDwell: Vector3;
  uvExit: Vector3;
  uvYaw: number;
  deliveryYaw: number;
  outfeed: Vector3;
  gantryPickX: number;
  gantryPickY: number;
  gantryDropX: number;
  gantryDropY: number;
  gantryRaisedY: number;
}

function calibrateAnchors(scene: ChoreographyScene, directions?: ConveyorDirections): CalibratedAnchors {
  const { parent, motion, belt, uv, robot, pcb } = scene;
  const lift = PROCESS.workpieceSize[1] * (pcb?.scale[1] ?? 1) / 2 + 0.000005;
  const armOrigin = robot
    ? parent.worldToLocal(robot.group.getWorldPosition(new Vector3()))
    : new Vector3().fromArray(PROCESS.robotBase.position);

  const infeedReverse = directions?.infeed === "reverse";
  let infeedEntry = motion?.infeed.clone() ?? new Vector3().fromArray(WORKPIECE.infeed);
  let infeedInfrared = motion?.pickup.clone() ?? new Vector3().fromArray(WORKPIECE.infrared);

  if (belt?.action) {
    const infraredX = belt.action.infraredStopX;
    if (infraredX !== undefined) {
      const worldIr = belt.action.getBeltPoint(infraredX, new Vector3());
      if (worldIr) {
        infeedInfrared = parent.worldToLocal(worldIr);
        infeedInfrared.y += lift;
      }
    }
    // Ordinary conveyor default forward runs +Z -> -Z (local +X -> -X), so entry is at local +X (~+0.44).
    const entryLocalX = infeedReverse ? -0.49 : 0.44;
    const worldEntry = belt.action.getBeltPoint(entryLocalX, new Vector3());
    if (worldEntry) {
      infeedEntry = parent.worldToLocal(worldEntry);
      infeedEntry.y += lift;
    }
  }

  const infeedYaw = Math.atan2(infeedInfrared.x - armOrigin.x, infeedInfrared.z - armOrigin.z);
  const uvEntry = motion?.uvEntry.clone() ?? new Vector3().fromArray(WORKPIECE.uvIn);
  const uvDwell = motion?.uvDwell.clone() ?? new Vector3().fromArray(WORKPIECE.uvDwell);
  const uvExit = motion?.uvExit.clone() ?? new Vector3().fromArray(WORKPIECE.gantryIn);
  const deliveryYaw = Math.atan2(uvEntry.x - armOrigin.x, uvEntry.z - armOrigin.z);
  const uvYaw = motion?.beltYaw ?? 0;

  let outlet = new Vector3(GLUE.nozzle[0], GLUE.retractedHeight, GLUE.nozzle[2]);
  if (scene.glue) {
    scene.glue.setNeedleExtension(0);
    const tip = scene.glue.getOutlet(new Vector3());
    if (tip) outlet = parent.worldToLocal(tip);
  }
  const outletOffsetY = outlet.y - GLUE.retractedHeight;
  const dispenseCenter = new Vector3(outlet.x, GLUE.centerHeight + outletOffsetY, outlet.z);

  let inspection = new Vector3().fromArray(WORKPIECE.inspection);
  const lens = scene.camera?.getLensCenter(new Vector3());
  if (lens) {
    inspection = parent.worldToLocal(lens);
    const { workingDistance, minimumWorkingDistance, closeReach, clearReach, closeReachHeight } = PROCESS.camera;
    const reach = Math.hypot(inspection.x - armOrigin.x, inspection.z - armOrigin.z);
    const standardHeight = inspection.y - workingDistance;
    const closeHeight = Math.min(inspection.y - minimumWorkingDistance, armOrigin.y + closeReachHeight);
    inspection.y = lerp(standardHeight, Math.max(standardHeight, closeHeight), 1 - smooth((reach - closeReach) / (clearReach - closeReach)));
  }

  const outfeed = new Vector3().fromArray(WORKPIECE.outfeed);
  const gantryPickX = GANTRY.pickX + (motion?.slideX ?? 0);
  const gantryPickY = GANTRY.pickY + (motion?.slideY ?? 0);

  return {
    armOrigin,
    infeedEntry,
    infeedInfrared,
    infeedYaw,
    dispenseCenter,
    outlet,
    inspection,
    uvEntry,
    uvDwell,
    uvExit,
    uvYaw,
    deliveryYaw,
    outfeed,
    gantryPickX,
    gantryPickY,
    gantryDropX: GANTRY.dropX,
    gantryDropY: GANTRY.dropY,
    gantryRaisedY: GANTRY.raisedY,
  };
}

function glueTargetAt(anchors: CalibratedAnchors, fraction: number, blend: number, boardScale: readonly number[], out = new Vector3()) {
  const path = GLUE.path;
  const offset = clamp(fraction) * (path.length - 1);
  const index = Math.min(Math.floor(offset), path.length - 2);
  const [ax, az] = path[index];
  const [bx, bz] = path[index + 1];
  const x = lerp(ax, bx, offset - index) * boardScale[0] * blend;
  const z = lerp(az, bz, offset - index) * boardScale[2] * blend;
  const dx = anchors.outlet.x - anchors.armOrigin.x;
  const dz = anchors.outlet.z - anchors.armOrigin.z;
  const along = Math.sqrt(Math.max(1e-6, dx * dx + dz * dz - x * x));
  const yaw = Math.atan2(dz, dx) + Math.atan2(x, along);
  const radius = along - z;
  const outletOffsetY = anchors.outlet.y - GLUE.retractedHeight;
  return out.set(
    anchors.armOrigin.x + radius * Math.cos(yaw),
    lerp(GLUE.centerHeight, GLUE.boardHeight, blend) + outletOffsetY,
    anchors.armOrigin.z + radius * Math.sin(yaw),
  );
}

function initialState(anchors: CalibratedAnchors): MachineState {
  return {
    pcbCarrier: "belt",
    pcbPos: anchors.infeedEntry.clone(),
    pcbYaw: anchors.infeedYaw,
    glueFraction: 0,
    robotTarget: PARK_POINT.clone(),
    robotOpening: 0.9,
    needleExtension: 0,
    dispensing: false,
    cameraFlash: false,
    infeedBeltOn: false,
    infeedTravel: 0,
    infeedInfrared: false,
    uvBeltOn: false,
    uvTravel: 0,
    uvLampOn: false,
    uvInfrared: false,
    gantryX: anchors.gantryDropX,
    gantryY: anchors.gantryRaisedY,
    gantryOpening: 0.9,
    activeSignals: [],
  };
}

function evaluateStep(
  prev: MachineState,
  step: BlueprintStep,
  p: number,
  anchors: CalibratedAnchors,
  boardScale: readonly number[],
  infeedReverse: boolean,
  uvReverse: boolean,
): MachineState {
  const s = cloneState(prev);
  const t = clamp(p);
  const infeedSign = infeedReverse ? 1 : -1;
  const uvSign = uvReverse ? 1 : -1;
  const signals: string[] = [];
  if (step.outputAddress) signals.push(step.outputAddress);
  if (step.inputAddress) signals.push(step.inputAddress);
  if (step.address) signals.push(step.address);

  switch (step.kind) {
    case "workcell_reset": {
      const target = initialState(anchors);
      const blend = smooth(t);
      s.pcbCarrier = "belt";
      s.pcbPos.lerpVectors(prev.pcbPos, target.pcbPos, blend);
      s.pcbYaw = lerp(prev.pcbYaw, target.pcbYaw, blend);
      s.glueFraction = 0;
      s.robotTarget.lerpVectors(prev.robotTarget, target.robotTarget, blend);
      s.robotOpening = lerp(prev.robotOpening, target.robotOpening, blend);
      s.needleExtension = lerp(prev.needleExtension, 0, blend);
      s.dispensing = false;
      s.cameraFlash = false;
      s.infeedBeltOn = false;
      s.infeedInfrared = false;
      s.uvBeltOn = false;
      s.uvLampOn = false;
      s.uvInfrared = false;
      s.gantryX = lerp(prev.gantryX, target.gantryX, blend);
      s.gantryY = lerp(prev.gantryY, target.gantryY, blend);
      s.gantryOpening = lerp(prev.gantryOpening, target.gantryOpening, blend);
      break;
    }

    case "infeed_to_infrared": {
      const moving = infeedRuns(true, prev.infeedInfrared, prev.uvInfrared);
      const move = moving ? segment(t, 0, 0.88) : 0;
      const start = prev.pcbCarrier === "belt" ? prev.pcbPos : anchors.infeedEntry;
      const distance = start.distanceTo(anchors.infeedInfrared);
      s.pcbCarrier = "belt";
      s.pcbPos.lerpVectors(start, anchors.infeedInfrared, move);
      s.pcbYaw = anchors.infeedYaw;
      s.glueFraction = 0;
      s.infeedTravel = prev.infeedTravel + distance * move * infeedSign;
      s.infeedInfrared = prev.infeedInfrared || (moving && t >= 0.88);
      s.infeedBeltOn = !s.infeedInfrared;
      s.cameraFlash = false;
      s.dispensing = false;
      break;
    }

    case "abb_pick_and_dispense": {
      const pickAbove = behindBoard(anchors.armOrigin, anchors.infeedInfrared, 0, 0.14);
      const midSwing = new Vector3(0.64, 1.06, 0.30);
      const dispenseApproach = behindBoard(anchors.armOrigin, anchors.dispenseCenter, 0.075, 0.01);
      const dispenseClear = behindBoard(anchors.armOrigin, anchors.dispenseCenter, 0.14, 0.01);
      const glueStart = glueTargetAt(anchors, 0, 1, boardScale);
      const glueEnd = glueTargetAt(anchors, 1, 1, boardScale);

      s.infeedBeltOn = false;
      s.cameraFlash = false;

      if (t < 0.10) {
        s.robotTarget.lerpVectors(prev.robotTarget, pickAbove, segment(t, 0, 0.10));
        s.robotOpening = 0.9;
        s.infeedInfrared = true;
      } else if (t < 0.17) {
        s.robotTarget.lerpVectors(pickAbove, anchors.infeedInfrared, segment(t, 0.10, 0.17));
        s.robotOpening = 0.9;
        s.infeedInfrared = true;
      } else if (t < 0.21) {
        s.robotTarget.copy(anchors.infeedInfrared);
        s.robotOpening = lerp(0.9, PROCESS.robotClosedOpening, segment(t, 0.17, 0.21));
        s.pcbCarrier = t >= 0.195 ? "robot" : "belt";
        s.infeedInfrared = t < 0.20;
        signals.push("DO10_4 ABB 夹爪闭合");
      } else if (t < 0.27) {
        s.pcbCarrier = "robot";
        s.infeedInfrared = false;
        s.robotOpening = PROCESS.robotClosedOpening;
        s.robotTarget.lerpVectors(anchors.infeedInfrared, pickAbove, segment(t, 0.21, 0.27));
      } else if (t < 0.33) {
        s.pcbCarrier = "robot";
        s.infeedInfrared = false;
        s.robotOpening = PROCESS.robotClosedOpening;
        s.robotTarget.lerpVectors(pickAbove, midSwing, segment(t, 0.27, 0.33));
      } else if (t < 0.38) {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.robotTarget.lerpVectors(midSwing, dispenseApproach, segment(t, 0.33, 0.38));
      } else if (t < 0.43) {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.robotTarget.lerpVectors(dispenseApproach, anchors.dispenseCenter, segment(t, 0.38, 0.43));
        s.needleExtension = segment(t, 0.40, 0.43);
      } else if (t < 0.48) {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.needleExtension = 1;
        s.robotTarget.lerpVectors(anchors.dispenseCenter, glueStart, segment(t, 0.43, 0.48));
      } else if (t < 0.88) {
        const gf = clamp((t - 0.48) / (0.88 - 0.48));
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.needleExtension = 1;
        s.dispensing = true;
        s.glueFraction = gf;
        glueTargetAt(anchors, gf, 1, boardScale, s.robotTarget);
        signals.push("DO10_3 喷胶中");
      } else if (t < 0.93) {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.glueFraction = 1;
        s.dispensing = false;
        s.needleExtension = 1 - segment(t, 0.88, 0.93);
        s.robotTarget.copy(glueEnd);
      } else {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.glueFraction = 1;
        s.dispensing = false;
        s.needleExtension = 0;
        s.robotTarget.lerpVectors(glueEnd, dispenseClear, segment(t, 0.93, 1.0));
      }
      break;
    }

    case "abb_inspect_camera": {
      const approach = new Vector3(0.69, 1.06, 0.06);
      s.pcbCarrier = "robot";
      s.robotOpening = PROCESS.robotClosedOpening;
      s.needleExtension = 0;
      s.dispensing = false;
      if (t < 0.18) {
        s.robotTarget.lerpVectors(prev.robotTarget, approach, segment(t, 0, 0.18));
        s.cameraFlash = false;
      } else if (t < 0.38) {
        s.robotTarget.lerpVectors(approach, anchors.inspection, segment(t, 0.18, 0.38));
        s.cameraFlash = false;
      } else if (t < 0.88) {
        s.robotTarget.copy(anchors.inspection);
        s.cameraFlash = true;
        signals.push("Q1.5 暖黄补光", "Q2.0 视觉检测中");
      } else {
        s.robotTarget.copy(anchors.inspection);
        s.cameraFlash = false;
        signals.push("Q2.1 视觉检测 OK");
      }
      break;
    }

    case "abb_place_to_uv": {
      const exitCam = new Vector3(0.53, 1.07, 0.19);
      const midUv = new Vector3(0.34, 1.03, 0.342);
      const uvAbove = behindBoard(anchors.armOrigin, anchors.uvEntry, 0, 0.078);
      const uvClear = new Vector3(0.35, 1.06, 0.35);

      s.cameraFlash = false;
      s.dispensing = false;
      s.needleExtension = 0;

      if (t < 0.16) {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.robotTarget.lerpVectors(prev.robotTarget, exitCam, segment(t, 0, 0.16));
      } else if (t < 0.32) {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.robotTarget.lerpVectors(exitCam, midUv, segment(t, 0.16, 0.32));
      } else if (t < 0.44) {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.robotTarget.lerpVectors(midUv, uvAbove, segment(t, 0.32, 0.44));
      } else if (t < 0.56) {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.robotTarget.lerpVectors(uvAbove, anchors.uvEntry, segment(t, 0.44, 0.56));
      } else if (t < 0.66) {
        const openRatio = segment(t, 0.56, 0.66);
        s.robotTarget.copy(anchors.uvEntry);
        s.robotOpening = lerp(PROCESS.robotClosedOpening, 0.9, openRatio);
        s.pcbCarrier = "uv";
        s.pcbPos.copy(anchors.uvEntry);
        s.pcbYaw = anchors.deliveryYaw;
        signals.push("DO10_5 UV区放料完成");
      } else if (t < 0.80) {
        s.pcbCarrier = "uv";
        s.pcbPos.copy(anchors.uvEntry);
        s.pcbYaw = anchors.deliveryYaw;
        s.robotOpening = 0.9;
        s.robotTarget.lerpVectors(anchors.uvEntry, uvClear, segment(t, 0.66, 0.80));
        signals.push("I3.6 UV区放置完成");
      } else {
        s.pcbCarrier = "uv";
        s.pcbPos.copy(anchors.uvEntry);
        s.pcbYaw = anchors.deliveryYaw;
        s.robotOpening = 0.9;
        s.robotTarget.lerpVectors(uvClear, PARK_POINT, segment(t, 0.80, 1.0));
      }
      break;
    }

    case "uv_convey_and_cure": {
      const move = segment(t, 0, 0.30);
      const distance = anchors.uvEntry.distanceTo(anchors.uvDwell);
      const startPos = prev.pcbCarrier === "uv" ? prev.pcbPos : anchors.uvEntry;
      s.pcbCarrier = "uv";
      s.pcbPos.lerpVectors(startPos, anchors.uvDwell, move);
      s.pcbYaw = lerp(prev.pcbCarrier === "uv" ? prev.pcbYaw : anchors.deliveryYaw, anchors.uvYaw, move);
      s.uvBeltOn = t < 0.30;
      s.uvTravel = prev.uvTravel + distance * move * uvSign;
      s.uvLampOn = t >= 0.30 && t < 0.94;
      s.uvInfrared = false;
      if (s.uvBeltOn) signals.push("Q8.7 UV 传送带运转");
      if (s.uvLampOn) signals.push("Q8.4 UV 固化灯点亮");
      break;
    }

    case "uv_convey_to_infrared": {
      const move = segment(t, 0, 0.88);
      const startPos = prev.pcbCarrier === "uv" ? prev.pcbPos : anchors.uvDwell;
      const distance = startPos.distanceTo(anchors.uvExit);
      s.pcbCarrier = "uv";
      s.pcbPos.lerpVectors(startPos, anchors.uvExit, move);
      s.pcbYaw = anchors.uvYaw;
      s.uvLampOn = false;
      s.uvBeltOn = t < 0.88;
      s.uvTravel = prev.uvTravel + distance * move * uvSign;
      s.uvInfrared = prev.uvInfrared || t >= UV_ARRIVAL_PROGRESS;
      if (s.uvBeltOn) signals.push("Q8.7 UV 传送带运转");
      break;
    }

    case "gantry_pick_pcb": {
      s.uvBeltOn = false;
      s.uvLampOn = false;
      if (t < 0.34) {
        s.gantryX = lerp(prev.gantryX, anchors.gantryPickX, segment(t, 0, 0.34));
        s.gantryY = lerp(prev.gantryY, anchors.gantryRaisedY, segment(t, 0, 0.25));
        s.gantryOpening = 0.9;
        s.uvInfrared = true;
        signals.push("Q0.0 龙门移至取料位");
      } else if (t < 0.62) {
        s.gantryX = anchors.gantryPickX;
        s.gantryY = lerp(anchors.gantryRaisedY, anchors.gantryPickY, segment(t, 0.34, 0.62));
        s.gantryOpening = 0.9;
        s.uvInfrared = true;
        signals.push("Q0.1 龙门下降取料");
      } else if (t < 0.76) {
        s.gantryX = anchors.gantryPickX;
        s.gantryY = anchors.gantryPickY;
        s.gantryOpening = lerp(0.9, 0.12, segment(t, 0.62, 0.76));
        s.pcbCarrier = t >= 0.72 ? "gantry" : "uv";
        s.uvInfrared = t < 0.74;
        signals.push("Q1.7 龙门夹爪闭合");
      } else {
        s.gantryX = anchors.gantryPickX;
        s.gantryY = lerp(anchors.gantryPickY, anchors.gantryRaisedY, segment(t, 0.76, 1.0));
        s.gantryOpening = 0.12;
        s.pcbCarrier = "gantry";
        s.uvInfrared = false;
        signals.push("Q0.1 龙门抬升");
      }
      break;
    }

    case "gantry_place_finished": {
      s.uvBeltOn = false;
      s.uvLampOn = false;
      s.uvInfrared = false;
      if (t < 0.44) {
        s.pcbCarrier = "gantry";
        s.gantryX = lerp(prev.gantryX, anchors.gantryDropX, segment(t, 0, 0.44));
        s.gantryY = lerp(prev.gantryY, anchors.gantryRaisedY, segment(t, 0, 0.20));
        s.gantryOpening = 0.12;
        signals.push("Q0.0 龙门移至成品区");
      } else if (t < 0.68) {
        s.pcbCarrier = "gantry";
        s.gantryX = anchors.gantryDropX;
        s.gantryY = lerp(anchors.gantryRaisedY, anchors.gantryDropY, segment(t, 0.44, 0.68));
        s.gantryOpening = 0.12;
        signals.push("Q0.1 龙门下降放料");
      } else if (t < 0.80) {
        s.gantryX = anchors.gantryDropX;
        s.gantryY = anchors.gantryDropY;
        s.gantryOpening = lerp(0.12, 0.9, segment(t, 0.68, 0.80));
        s.pcbCarrier = "outfeed";
        s.pcbPos.copy(anchors.outfeed);
        s.pcbYaw = anchors.uvYaw;
        signals.push("Q1.7 龙门夹爪释放");
      } else {
        s.gantryX = anchors.gantryDropX;
        s.gantryY = lerp(anchors.gantryDropY, anchors.gantryRaisedY, segment(t, 0.80, 1.0));
        s.gantryOpening = 0.9;
        s.pcbCarrier = "outfeed";
        s.pcbPos.copy(anchors.outfeed);
        s.pcbYaw = anchors.uvYaw;
      }
      break;
    }

    // 单点设备动作
    case "set_infeed_belt":
      s.infeedBeltOn = Boolean(step.active);
      break;
    case "set_infeed_sensor":
      s.infeedInfrared = Boolean(step.active);
      break;
    case "set_uv_belt": {
      const on = Boolean(step.active);
      s.uvBeltOn = on;
      if (on) {
        s.uvTravel = prev.uvTravel + 0.18 * step.duration * t * uvSign;
        if (s.pcbCarrier === "uv") {
          s.pcbPos.lerpVectors(prev.pcbPos, anchors.uvExit, smooth(t));
        }
      }
      break;
    }
    case "set_uv_lamp":
      s.uvLampOn = Boolean(step.active);
      break;
    case "set_uv_sensor":
      s.uvInfrared = Boolean(step.active);
      break;
    case "abb_move_to": {
      let target = PARK_POINT;
      switch (step.target) {
        case "infeed_pick": target = anchors.infeedInfrared; break;
        case "dispense": target = anchors.dispenseCenter; break;
        case "camera": target = anchors.inspection; break;
        case "uv_entry": target = anchors.uvEntry; break;
      }
      s.robotTarget.lerpVectors(prev.robotTarget, target, smooth(t));
      break;
    }
    case "set_robot_gripper": {
      const closed = Boolean(step.active);
      s.robotOpening = lerp(prev.robotOpening, closed ? PROCESS.robotClosedOpening : 0.9, smooth(t));
      break;
    }
    case "set_dispense_needle": {
      const on = Boolean(step.active);
      s.needleExtension = lerp(prev.needleExtension, on ? 1 : 0, smooth(t));
      s.dispensing = on && t > 0.35;
      break;
    }
    case "set_camera_light":
      s.cameraFlash = Boolean(step.active);
      break;
    case "set_gantry_x": {
      const targetX = step.target === "pick" ? anchors.gantryPickX
        : step.target === "drop" ? anchors.gantryDropX : 0;
      s.gantryX = lerp(prev.gantryX, targetX, smooth(t));
      break;
    }
    case "set_gantry_y": {
      const targetY = step.target === "pick" ? anchors.gantryPickY
        : step.target === "drop" ? anchors.gantryDropY : anchors.gantryRaisedY;
      s.gantryY = lerp(prev.gantryY, targetY, smooth(t));
      break;
    }
    case "set_gantry_gripper": {
      const closed = Boolean(step.active);
      s.gantryOpening = lerp(prev.gantryOpening, closed ? 0.12 : 0.9, smooth(t));
      break;
    }
    case "plc_set_output":
    case "plc_wait_input":
    case "robot_wait_di":
    case "robot_set_do":
    case "delay":
      if (step.kind === "plc_set_output") {
        if (step.address === "Q8.6") s.infeedBeltOn = Boolean(step.active);
        if (step.address === CONVEYOR_ARRIVAL.infeed) s.infeedInfrared = Boolean(step.active);
        if (step.address === CONVEYOR_ARRIVAL.uv) s.uvInfrared = Boolean(step.active);
      }
      if (s.uvBeltOn) s.uvTravel = prev.uvTravel + 0.18 * step.duration * t * uvSign;
      break;
  }

  if (step.kind !== "infeed_to_infrared") {
    const uvApproach = step.kind === "uv_convey_to_infrared";
    const uvArrivedAtStart = uvApproach ? prev.uvInfrared : s.uvInfrared;
    if (infeedRuns(s.infeedBeltOn, s.infeedInfrared, uvArrivedAtStart)) {
      const progress = uvApproach ? Math.min(t, UV_ARRIVAL_PROGRESS) : t;
      const travel = INFEED_SPEED * step.duration * progress;
      s.infeedTravel += travel * infeedSign;
      if (s.pcbCarrier === "belt") {
        const remaining = s.pcbPos.distanceTo(anchors.infeedInfrared);
        if (remaining > 0) s.pcbPos.lerp(anchors.infeedInfrared, clamp(travel / remaining));
      }
    }
  }
  if (s.infeedInfrared) signals.push(CONVEYOR_ARRIVAL.infeed);
  if (s.uvInfrared) signals.push(CONVEYOR_ARRIVAL.uv);
  s.activeSignals = Array.from(new Set(signals));
  return s;
}

export class BlueprintRunner {
  private readonly boardDirection = new Vector3();
  private readonly boardRotation = new Quaternion();
  private readonly parentRotation = new Quaternion();
  private readonly worldPoint = new Vector3();
  private readonly resinPoint = new Vector3();
  private lastRunKey = "";
  private localAnchorAt = 0;
  private localBaseElapsed = 0;
  private lastTelemetry: BlueprintLiveTelemetry | null = null;
  private liveInfeedMotion?: { runId: number; at: number; travel: number; distance: number };

  getTelemetry(): BlueprintLiveTelemetry | null {
    return this.lastTelemetry;
  }

  clear() {
    this.lastRunKey = "";
    this.lastTelemetry = null;
    this.liveInfeedMotion = undefined;
  }

  apply(
    scene: ChoreographyScene,
    program: BlueprintProgram | null | undefined,
    run: BlueprintRunStatus | null | undefined,
    directions: ConveyorDirections | undefined,
    nowMs: number,
    liveRobotJoints?: JointAngles,
    liveInfeed?: InfeedSignals,
  ): BlueprintLiveTelemetry | null {
    if (!program || !run || run.state === "idle" || !program.steps.length) {
      this.clear();
      return null;
    }

    const totalDuration = program.steps.reduce((sum, step) => sum + Math.max(0.2, step.duration), 0);
    if (totalDuration <= 0) {
      this.clear();
      return null;
    }

    const mode = run.mode ?? "debug";
    const stepIdx = run.stepIndex ?? 0;
    const runKey = `${mode}:${run.runId}:${run.state}:${stepIdx}:${run.loop}:${run.speed}:${program.updatedAt ?? 0}:${program.steps.length}`;
    if (runKey !== this.lastRunKey) {
      this.lastRunKey = runKey;
      this.localAnchorAt = nowMs;
      this.localBaseElapsed = run.elapsed;
    } else if (run.state === "running") {
      // Smoothly resync if server clock drifts by more than 0.35s.
      const predicted = this.localBaseElapsed + ((nowMs - this.localAnchorAt) / 1000) * run.speed;
      if (Math.abs(predicted - run.elapsed) > 0.35 && !run.loop) {
        this.localAnchorAt = nowMs;
        this.localBaseElapsed = run.elapsed;
      }
    }

    let elapsed = run.state === "running"
      ? this.localBaseElapsed + ((nowMs - this.localAnchorAt) / 1000) * run.speed
      : run.elapsed;

    let effectiveState = run.state;
    if (mode === "plc") {
      // In real PLC-driven mode, never overshoot past the currently triggered step boundary.
      const boundIndex = clamp(stepIdx, 0, program.steps.length - 1);
      let stepEnd = 0;
      for (let i = 0; i <= boundIndex; i++) stepEnd += Math.max(0.2, program.steps[i].duration);
      elapsed = clamp(elapsed, 0, run.state === "completed" ? totalDuration : stepEnd);
    } else if (run.loop) {
      elapsed = ((elapsed % totalDuration) + totalDuration) % totalDuration;
    } else if (elapsed >= totalDuration) {
      elapsed = totalDuration;
      if (effectiveState === "running") effectiveState = "completed";
    }

    const anchors = calibrateAnchors(scene, directions);
    const boardScale = scene.pcb?.scale ?? [1, 1, 1];
    const infeedReverse = directions?.infeed === "reverse";
    const uvReverse = directions?.uv === "reverse";

    let state = initialState(anchors);
    let cursor = 0;
    let activeStepIndex = program.steps.length - 1;
    let activeStep = program.steps[activeStepIndex];

    for (let i = 0; i < program.steps.length; i++) {
      const step = program.steps[i];
      const dur = Math.max(0.2, step.duration);
      if (elapsed <= cursor + dur || i === program.steps.length - 1) {
        activeStepIndex = i;
        activeStep = step;
        const localProgress = clamp((elapsed - cursor) / dur);
        state = evaluateStep(state, step, localProgress, anchors, boardScale, infeedReverse, uvReverse);
        break;
      }
      state = evaluateStep(state, step, 1, anchors, boardScale, infeedReverse, uvReverse);
      cursor += dur;
    }

    if (mode === "plc" && liveInfeed) {
      this.applyLiveInfeed(state, anchors, activeStep, run, liveInfeed, infeedReverse, nowMs);
    } else {
      state.infeedBeltOn = infeedRuns(state.infeedBeltOn, state.infeedInfrared, state.uvInfrared);
    }
    this.applyToScene(scene, state, infeedReverse, uvReverse, liveRobotJoints);

    const joints: JointAngles = liveRobotJoints ?? scene.robot?.action.getJointAngles() ?? [0, 0, 0, 0, 0, 0];
    const reportedIndex = mode === "plc" && run.stepIndex !== undefined && run.stepIndex !== null
      ? clamp(run.stepIndex, 0, program.steps.length - 1)
      : activeStepIndex;
    const reportedStep = program.steps[reportedIndex] ?? activeStep;
    const stageId = reportedStep.stage ?? "infeed";
    const stageIndex = stageIndexById.get(stageId) ?? 0;

    this.lastTelemetry = {
      active: true,
      mode,
      state: effectiveState,
      stepIndex: reportedIndex,
      stepCount: program.steps.length,
      stepLabel: reportedStep.label,
      stageId,
      stageIndex,
      elapsed,
      totalDuration,
      activeSignals: state.activeSignals,
      joints,
      waitingFor: run.waitingFor ?? null,
      triggeredBy: run.triggeredBy ?? null,
    };
    return this.lastTelemetry;
  }

  private applyLiveInfeed(state: MachineState, anchors: CalibratedAnchors, step: BlueprintStep, run: BlueprintRunStatus,
    signals: InfeedSignals, reverse: boolean, nowMs: number) {
    if (this.liveInfeedMotion?.runId !== run.runId) {
      this.liveInfeedMotion = { runId: run.runId, at: nowMs, travel: this.liveInfeedMotion?.travel ?? 0, distance: 0 };
    }
    const motion = this.liveInfeedMotion;
    const moving = run.state !== "paused" && infeedRuns(signals.requested, signals.infeedArrived, signals.uvArrived);
    const travel = moving ? INFEED_SPEED * clamp((nowMs - motion.at) / 1000, 0, 0.05) : 0;
    motion.at = nowMs;
    motion.travel += reverse ? travel : -travel;
    state.infeedBeltOn = moving;
    state.infeedTravel = motion.travel;
    state.infeedInfrared = signals.infeedArrived;

    if (step.kind === "workcell_reset") {
      motion.distance = 0;
    } else if (state.pcbCarrier === "belt") {
      const distance = anchors.infeedEntry.distanceTo(anchors.infeedInfrared);
      motion.distance = signals.infeedArrived ? distance : Math.min(motion.distance + travel, distance);
      if (distance > 0) state.pcbPos.lerpVectors(anchors.infeedEntry, anchors.infeedInfrared, motion.distance / distance);
    }

    state.activeSignals = state.activeSignals.filter(signal => signal !== CONVEYOR_ARRIVAL.infeed && signal !== CONVEYOR_ARRIVAL.uv);
    if (signals.infeedArrived) state.activeSignals.push(CONVEYOR_ARRIVAL.infeed);
    if (signals.uvArrived) state.activeSignals.push(CONVEYOR_ARRIVAL.uv);
  }

  private applyToScene(
    scene: ChoreographyScene,
    state: MachineState,
    infeedReverse: boolean,
    uvReverse: boolean,
    liveRobotJoints?: JointAngles,
  ) {
    const { parent, robot, belt, uv, glue, camera, gantry, pcb, compactLayout } = scene;

    // 1. Robot pose & opening (preserve live ABB joint angles when real robot telemetry is online)
    if (robot) {
      if (liveRobotJoints) {
        robot.action.setJointAngles(liveRobotJoints, "controller");
      } else {
        const worldTarget = parent.localToWorld(this.worldPoint.copy(state.robotTarget));
        robot.action.aimWorkpiece(worldTarget, robot.group);
      }
      robot.action.setOpening(state.robotOpening);
      robot.group.updateMatrixWorld(true);
    }

    // 2. Gantry pose
    if (gantry) {
      gantry.action.setX(gantry.feedback?.x ?? state.gantryX, Boolean(scene.motion));
      gantry.action.setY(gantry.feedback?.y ?? state.gantryY);
      gantry.action.setOpening(state.gantryOpening, compactLayout ? 0.0323 : 0);
      gantry.group.updateMatrixWorld(true);
    }

    // 3. Conveyors
    if (belt) {
      belt.action.setDirection(!infeedReverse);
      belt.action.setTravel(state.infeedTravel);
      belt.action.setGuideOpening(state.infeedBeltOn ? 0.85 : 0);
      belt.action.setInfrared(state.infeedInfrared);
    }
    if (uv) {
      uv.action.setDirection(uvReverse);
      uv.action.setTravel(state.uvTravel);
      uv.action.setGuideOpening(state.uvBeltOn ? 0.85 : 0);
      uv.action.setActive(state.uvLampOn);
      uv.action.setInfrared(state.uvInfrared);
    }

    // 4. Camera fill light & dispenser needle
    if (camera) camera.setFlash(state.cameraFlash);
    if (glue) glue.setNeedleExtension(state.needleExtension);

    // 5. PCB attachment & glue bead
    if (pcb) {
      this.boardRotation.identity();
      if (state.pcbCarrier === "robot" && robot) {
        (robot.action.workpieceGrip ?? robot.action.tcp).getWorldPosition(this.worldPoint);
        const dir = robot.action.tcp.getWorldDirection(this.boardDirection);
        dir.y = 0;
        if (dir.lengthSq() > 1e-6) dir.normalize();
        if (!robot.action.workpieceGrip) this.worldPoint.addScaledVector(dir, PROCESS.robotGripOffset);
        parent.worldToLocal(this.worldPoint);
        pcb.group.position.copy(this.worldPoint);
        this.boardRotation.setFromAxisAngle(verticalAxis, Math.atan2(dir.x, dir.z));
        this.boardRotation.premultiply(parent.getWorldQuaternion(this.parentRotation).invert());
        pcb.group.quaternion.copy(this.boardRotation);
      } else if (state.pcbCarrier === "gantry" && gantry?.action.grip) {
        gantry.action.grip.getWorldPosition(this.worldPoint);
        parent.worldToLocal(this.worldPoint);
        pcb.group.position.copy(this.worldPoint);
        this.boardRotation.setFromAxisAngle(verticalAxis, state.pcbYaw);
        pcb.group.quaternion.copy(this.boardRotation);
      } else {
        pcb.group.position.copy(state.pcbPos);
        this.boardRotation.setFromAxisAngle(verticalAxis, state.pcbYaw);
        pcb.group.quaternion.copy(this.boardRotation);
      }
      pcb.group.updateMatrixWorld(true);
      pcb.board.coat(state.glueFraction, false);

      if (glue) {
        const streamTarget = state.dispensing
          ? pcb.board.resinPoint(state.glueFraction, false, this.resinPoint)
          : null;
        glue.setResinEndpoint(streamTarget);
      }
    }
  }
}
