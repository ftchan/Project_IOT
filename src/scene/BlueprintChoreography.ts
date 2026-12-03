import { Object3D, Quaternion, Vector3 } from "three";
import { clamp, lerp, PROCESS, smooth, STEPS, type ConveyorDirections, type IoPointStatus, type JointAngles, type RobotWorkState } from "../sim/types";
import { CONVEYOR_ARRIVAL, CONVEYOR_INTERLOCK, INFEED_SPEED, infeedRuns, type InfeedSignals } from "../sim/conveyorFeedback";
import { ROBOT_STATE_SIGNAL } from "../sim/workcellIo";
import type { BlueprintLiveTelemetry, BlueprintProgram, BlueprintRunStatus, BlueprintStep } from "../blueprint/types";
import { Conveyor, Dispenser, Gantry, Robot, VisionCamera } from "./devices";
import { dispenserOutlets, glueBoardTarget, levelWorkpiecePose, robotForwardAngle, robotPark, swingToWaste, wasteToolOrientation,
  type WorkpieceMotion, type WorkpieceOrientation } from "./workpieceMotion";
import { inspectionFromIo, nearBoardPlacement, type WasteBoardPose, type BoardTrayContents, type InspectionDecision } from "./workpiecePlacement";

export interface ChoreographyBoard {
  coat(fraction: number, gap: boolean): void;
  dispensePoint?(fraction: number, target: Vector3): Vector3;
  resinPoint(fraction: number, gap: boolean, target: Vector3): Vector3 | null;
}

export interface ChoreographyScene {
  parent: Object3D;
  robot?: { group: Object3D; action: Robot };
  belt?: { group: Object3D; action: Conveyor };
  uv?: { group: Object3D; action: Conveyor };
  glue?: Dispenser;
  camera?: VisionCamera;
  gantry?: { group: Object3D; action: Gantry };
  pcb?: { group: Object3D; board: ChoreographyBoard; scale: readonly number[]; lift: number; visible?: boolean };
  motion?: WorkpieceMotion;
  waste?: WasteBoardPose;
  wasteTray?: BoardTrayContents<WasteBoardPose>;
  finishedBox?: BoardTrayContents;
  compactLayout: boolean;
}

type PcbCarrier = "belt" | "robot" | "uv" | "gantry" | "outfeed" | "waste";

interface MachineState {
  pcbCarrier: PcbCarrier;
  pcbPos: Vector3;
  pcbYaw: number;
  glueFraction: number;
  robotTarget: Vector3;
  robotOrientation?: WorkpieceOrientation;
  wastePose?: WasteBoardPose;
  wasteParked?: boolean;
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
  goShuchu: RobotWorkState;
  glueHolderClosed: boolean;
  inspected: boolean;
  verdict: InspectionDecision | null;
  outputs: Record<string, boolean>;
}

const verticalAxis = new Vector3(0, 1, 0);
const PARK_POINT = robotPark;
const WASTE_PARK = robotPark.clone().add(new Vector3(0, .05, 0));
const { glue: GLUE, gantry: GANTRY, workpiece: WORKPIECE } = PROCESS;
const BELT_ARRIVAL_PROGRESS = 0.88;

const stageIndexById = new Map(STEPS.map((step, index) => [step.id, index]));

function segment(progress: number, start: number, end: number) {
  return smooth((progress - start) / Math.max(1e-5, end - start));
}

function interpolateWaypoints(target: Vector3, waypoints: readonly { at: number; point: Vector3 }[], t: number) {
  for (let i = 1; i < waypoints.length; i++) {
    const end = waypoints[i];
    if (t > end.at && i < waypoints.length - 1) continue;
    const start = waypoints[i - 1];
    target.lerpVectors(start.point, end.point, segment(t, start.at, end.at));
    return;
  }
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
    outputs: { ...state.outputs },
  };
}

interface CalibratedAnchors {
  armOrigin: Vector3;
  armForward: number;
  infeedEntry: Vector3;
  infeedInfrared: Vector3;
  infeedYaw: number;
  dispenseCenter: Vector3;
  outlets: ReturnType<typeof dispenserOutlets>;
  inspection: Vector3;
  uvEntry: Vector3;
  uvDwell: Vector3;
  uvExit: Vector3;
  uvYaw: number;
  deliveryYaw: number;
  gantryPickX: number;
  gantryPickY: number;
  gantryDropX: number;
  gantryDropY: number;
  gantryRaisedY: number;
}

function calibrateAnchors(scene: ChoreographyScene, directions?: ConveyorDirections): CalibratedAnchors {
  const { parent, motion, belt, uv, robot, pcb } = scene;
  const lift = (pcb?.lift ?? PROCESS.workpieceSize[1] / 2) + 0.000005;
  const armOrigin = robot
    ? parent.worldToLocal(robot.group.getWorldPosition(new Vector3()))
    : new Vector3().fromArray(PROCESS.robotBase.position);
  const armForward = robot ? robotForwardAngle(parent, robot.group, armOrigin) : -PROCESS.robotBase.yaw;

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
  const deliveryYaw = Math.atan2(uvDwell.x - armOrigin.x, uvDwell.z - armOrigin.z);
  const uvYaw = motion?.beltYaw ?? 0;

  const outlets = dispenserOutlets(parent, scene.glue);
  const { x, y, z } = outlets.retracted;
  const dispenseCenter = new Vector3(x, y + GLUE.centerHeight - GLUE.retractedHeight, z);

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

  const gantryPickX = GANTRY.pickX + (motion?.slideX ?? 0);
  const gantryPickY = GANTRY.pickY + (motion?.slideY ?? 0);

  return {
    armOrigin,
    armForward,
    infeedEntry,
    infeedInfrared,
    infeedYaw,
    dispenseCenter,
    outlets,
    inspection,
    uvEntry,
    uvDwell,
    uvExit,
    uvYaw,
    deliveryYaw,
    gantryPickX,
    gantryPickY,
    gantryDropX: GANTRY.dropX + (motion?.slideDropX ?? 0),
    gantryDropY: Math.min(GANTRY.raisedY - .04, GANTRY.dropY + (motion?.slideDropY ?? 0)),
    gantryRaisedY: GANTRY.raisedY,
  };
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
    goShuchu: 0,
    glueHolderClosed: false,
    inspected: false,
    verdict: null,
    outputs: {},
  };
}

function simulatedVerdict(state: MachineState, mode: BlueprintStep["inspectionMode"], points?: readonly IoPointStatus[]) {
  const { ok, ng, done } = PROCESS.visionSignals;
  const read = (action: string, address: string, fallback: boolean) => {
    const point = points?.find(item => item.action === action);
    return point?.override ?? state.outputs[point?.address ?? address] ?? fallback;
  };
  return inspectionFromIo({
    [done]: read("vision-done", done, mode !== "io"),
    [ok]: read("vision-ok", ok, mode !== "ng" && mode !== "io"),
    [ng]: read("vision-ng", ng, mode === "ng"),
  });
}

function isVisionRoute(step: BlueprintStep) {
  return step.kind === "abb_route_after_inspection" || step.kind === "abb_place_to_uv";
}

function evaluateStep(
  prev: MachineState,
  step: BlueprintStep,
  p: number,
  anchors: CalibratedAnchors,
  pcb: ChoreographyScene["pcb"],
  infeedReverse: boolean,
  uvReverse: boolean,
  points?: readonly IoPointStatus[],
  visionDecision?: InspectionDecision | null,
  finishedPosition?: Vector3,
  waste?: WasteBoardPose,
): MachineState {
  const s = cloneState(prev);
  s.robotOrientation = undefined;
  const t = clamp(p);
  const infeedSign = infeedReverse ? 1 : -1;
  const uvSign = uvReverse ? 1 : -1;
  const signals: string[] = [];
  const processStep = step.stage && (step.kind === "automatic_ready" || step.kind.startsWith("abb_") || step.kind.startsWith("uv_convey") ||
    step.kind.startsWith("gantry_") || step.kind === "infeed_to_infrared");
  if (!processStep && step.outputAddress) signals.push(step.outputAddress);
  if (!processStep && step.inputAddress) signals.push(step.inputAddress);
  if (step.address) signals.push(step.address);

  if ((step.kind.startsWith("uv_convey") || step.kind === "gantry_pick_pcb" || step.kind === "gantry_place_finished")
      && s.inspected && s.verdict !== "ok") return s;

  switch (step.kind) {
    case "automatic_ready": {
      s.robotTarget.copy(PARK_POINT);
      s.robotOpening = .9;
      s.gantryY = anchors.gantryRaisedY;
      s.gantryOpening = .9;
      signals.push("M0.1 自动模式");
      if (t < .25) signals.push(PROCESS.startSignal + " 启动已触发");
      else {
        s.goShuchu = 1;
        signals.push("M0.2 设备运行中");
      }
      break;
    }

    case "workcell_reset": {
      const target = initialState(anchors);
      const blend = smooth(t);
      s.pcbCarrier = "belt";
      s.pcbPos.lerpVectors(prev.pcbPos, target.pcbPos, blend);
      s.pcbYaw = lerp(prev.pcbYaw, target.pcbYaw, blend);
      s.glueFraction = 0;
      s.goShuchu = 1;
      s.glueHolderClosed = false;
      s.inspected = false;
      s.verdict = null;
      s.outputs = {};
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
      const move = segment(t, 0, BELT_ARRIVAL_PROGRESS);
      const start = prev.pcbCarrier === "belt" ? prev.pcbPos : anchors.infeedEntry;
      const distance = start.distanceTo(anchors.infeedInfrared);
      s.pcbCarrier = "belt";
      s.pcbPos.lerpVectors(start, anchors.infeedInfrared, move);
      s.pcbYaw = anchors.infeedYaw;
      s.glueFraction = 0;
      s.inspected = false;
      s.verdict = null;
      s.infeedTravel = prev.infeedTravel + distance * move * infeedSign;
      s.infeedInfrared = distance === 0 || t >= BELT_ARRIVAL_PROGRESS;
      s.infeedBeltOn = !s.infeedInfrared;
      if (s.infeedBeltOn) signals.push("M11.0 自动送料", (step.outputAddress ?? "Q8.6") + " 普通传送带运转");
      else signals.push(step.inputAddress ?? CONVEYOR_ARRIVAL.infeed, "I2.2 红外检测到料");
      s.cameraFlash = false;
      s.dispensing = false;
      break;
    }

    case "abb_pick_and_dispense": {
      if (prev.pcbCarrier !== "belt" || !prev.infeedInfrared ||
          !nearBoardPlacement(prev.pcbPos, anchors.infeedInfrared, .01, .02)) break;
      const pickAbove = behindBoard(anchors.armOrigin, anchors.infeedInfrared, 0, 0.14);
      const midSwing = new Vector3(0.64, 1.06, 0.30);
      const boardScale = pcb?.scale ?? [1, 1, 1];
      const glueStart = glueBoardTarget(anchors.armOrigin, anchors.outlets, boardScale, pcb?.board, 0);
      const glueEnd = glueBoardTarget(anchors.armOrigin, anchors.outlets, boardScale, pcb?.board, 1);
      const clearance = new Vector3(0, -.018, 0);
      const beforeGlue = glueStart.clone().add(clearance);
      const afterGlue = glueEnd.clone().add(clearance);
      const dispenseApproach = behindBoard(anchors.armOrigin, beforeGlue, .075);
      const dispenseClear = behindBoard(anchors.armOrigin, afterGlue, .14);

      s.infeedBeltOn = false;
      s.cameraFlash = false;
      s.goShuchu = t < .43 ? 2 : 3;
      s.glueHolderClosed = t >= .38 && t < .93;
      if (s.glueHolderClosed) signals.push("Q1.6 胶筒固定夹爪", "M4.6 胶筒夹爪闭合到位");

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
        s.pcbCarrier = s.robotOpening <= .2 ? "robot" : "belt";
        s.infeedInfrared = s.pcbCarrier === "belt";
        signals.push("Q12.4 夹爪闭合指令", "DI10_4 机器人收到闭合指令");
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
        s.robotTarget.lerpVectors(dispenseApproach, beforeGlue, segment(t, 0.38, 0.43));
      } else if (t < 0.48) {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.needleExtension = segment(t, 0.43, 0.48);
        s.robotTarget.lerpVectors(beforeGlue, glueStart, s.needleExtension);
      } else if (t < 0.88) {
        const gf = clamp((t - 0.48) / (0.88 - 0.48));
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.needleExtension = 1;
        s.dispensing = true;
        s.glueFraction = gf;
        glueBoardTarget(anchors.armOrigin, anchors.outlets, boardScale, pcb?.board, gf, s.robotTarget);
        signals.push((step.outputAddress ?? "DO10_3") + " 喷胶中");
      } else if (t < 0.93) {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.glueFraction = 1;
        s.dispensing = false;
        s.needleExtension = 1 - segment(t, 0.88, 0.93);
        s.robotTarget.lerpVectors(afterGlue, glueEnd, s.needleExtension);
      } else {
        s.pcbCarrier = "robot";
        s.robotOpening = PROCESS.robotClosedOpening;
        s.glueFraction = 1;
        s.dispensing = false;
        s.needleExtension = 0;
        s.robotTarget.lerpVectors(afterGlue, dispenseClear, segment(t, 0.93, 1.0));
      }
      if (s.pcbCarrier === "robot") signals.push("DO10_4 机器人夹爪闭合", "I1.3 / M4.3 夹爪闭合到位");
      break;
    }

    case "abb_inspect_camera": {
      if (prev.pcbCarrier !== "robot") break;
      s.goShuchu = 4;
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
        signals.push((step.inputAddress ?? "M10.7") + " 补光请求", (step.outputAddress ?? "Q1.5") + " 视觉照明");
        if (t >= PROCESS.blueprintCaptureProgress) signals.push("相机采图");
      } else {
        s.robotTarget.copy(anchors.inspection);
        s.cameraFlash = false;
        s.inspected = true;
        s.verdict = null;
      }
      break;
    }

    case "abb_place_to_uv":
    case "abb_route_after_inspection": {
      if (prev.pcbCarrier !== "robot" || !s.inspected) break;
      s.verdict = visionDecision === undefined ? simulatedVerdict(s, step.inspectionMode, points) : visionDecision;
      if (!s.verdict) break;
      const done = points?.find(point => point.action === "vision-done")?.address ?? PROCESS.visionSignals.done;
      const verdict = points?.find(point => point.action === "vision-" + s.verdict)?.address ?? PROCESS.visionSignals[s.verdict];
      signals.push(`${done} 本机 → PLC 视觉检测完成`,
        `${verdict} 本机 → PLC 视觉检测 ${s.verdict.toUpperCase()}`);
      if (s.verdict === "ng") {
        if (!waste) {
          signals.push("废料托盘没有可用落点，机器人保持夹持");
          break;
        }
        const above = waste.position.clone();
        above.y += waste.approachLift;
        const aligned = wasteToolOrientation(anchors.armOrigin, waste, 1);
        s.robotOpening = PROCESS.robotClosedOpening;
        if (t < .27) {
          signals.push("夹持 NG 板移至废料托盘上方");
          swingToWaste(s.robotTarget, anchors.armOrigin, anchors.armForward, prev.robotTarget, above, segment(t, 0, .27));
        } else if (t < .43) {
          signals.push("转腕对齐废料托盘落点");
          s.robotTarget.copy(above);
          s.robotOrientation = wasteToolOrientation(anchors.armOrigin, waste, segment(t, .27, .43));
        } else if (t < .58) {
          signals.push("保持 PCB 水平下降至托盘");
          s.robotTarget.lerpVectors(above, waste.position, segment(t, .43, .58));
          s.robotOrientation = aligned;
        } else {
          s.robotTarget.copy(waste.position);
          s.robotOrientation = aligned;
          s.robotOpening = lerp(PROCESS.robotClosedOpening, .9, segment(t, .58, .68));
          signals.push("Q12.5 / DI10_5 夹爪释放指令");
          if (s.robotOpening >= .65) {
            s.goShuchu = 6;
            s.pcbCarrier = "waste";
            s.wastePose = waste;
            s.pcbPos.copy(waste.position);
            signals.push("I1.4 / M4.2 夹爪打开到位", "NG 电路板已放到废料托盘");
          }
          if (t >= .87) {
            s.robotOrientation = undefined;
            swingToWaste(s.robotTarget, anchors.armOrigin, anchors.armForward, above, WASTE_PARK, segment(t, .87, 1));
          } else if (t >= .77) {
            s.robotTarget.copy(above);
            s.robotOrientation = wasteToolOrientation(anchors.armOrigin, waste, 1 - segment(t, .77, .87));
          } else if (t > .68) {
            s.robotTarget.lerpVectors(waste.position, above, segment(t, .68, .77));
          }
        }
        break;
      }
      const exitCam = new Vector3(0.53, 1.07, 0.19);
      const midUv = new Vector3(0.34, 1.03, 0.342);
      const uvAbove = behindBoard(anchors.armOrigin, anchors.uvEntry, 0, 0.078);
      const mouth = anchors.uvEntry.clone().add(new Vector3(0, .008, 0));
      const inside = anchors.uvDwell.clone().add(new Vector3(0, .008, 0));

      s.cameraFlash = false;
      s.dispensing = false;
      s.needleExtension = 0;
      s.uvBeltOn = false;
      s.uvLampOn = false;
      if (t < .58) {
        interpolateWaypoints(s.robotTarget, [
          { at: 0, point: prev.robotTarget }, { at: .12, point: exitCam },
          { at: .23, point: midUv }, { at: .32, point: uvAbove }, { at: .40, point: mouth },
          { at: .54, point: inside }, { at: .58, point: anchors.uvDwell },
        ], t);
      } else if (t < .70) {
        s.robotTarget.copy(anchors.uvDwell);
        s.robotOpening = lerp(PROCESS.robotClosedOpening, 0.9, segment(t, .58, .70));
        signals.push("Q12.5 / DI10_5 夹爪释放指令");
      } else {
        s.robotOpening = 0.9;
        interpolateWaypoints(s.robotTarget, [
          { at: .70, point: anchors.uvDwell }, { at: .73, point: inside },
          { at: .84, point: mouth }, { at: .90, point: uvAbove }, { at: 1, point: PARK_POINT },
        ], t);
      }
      if (t >= .58 && s.robotOpening >= .65) {
        s.pcbCarrier = "uv";
        s.pcbPos.copy(anchors.uvDwell);
        s.pcbYaw = anchors.deliveryYaw;
        signals.push("I1.4 / M4.2 夹爪打开到位", (step.inputAddress ?? "I3.6") + " UV 交接回读",
          "M11.1 UV 区物料放置完成");
      }
      break;
    }

    case "uv_convey_and_cure": {
      if (prev.pcbCarrier !== "uv" || !nearBoardPlacement(prev.pcbPos, anchors.uvDwell, .01, .02)) break;
      s.uvBeltOn = false;
      s.uvLampOn = t < 1;
      s.uvInfrared = false;
      if (s.uvLampOn) signals.push("M12.0 UV 固化灯控制", (step.outputAddress ?? "Q8.4") + " UV 固化灯点亮");
      break;
    }

    case "uv_convey_to_infrared": {
      if (prev.pcbCarrier !== "uv") break;
      const move = segment(t, 0, BELT_ARRIVAL_PROGRESS);
      const startPos = prev.pcbPos;
      const distance = startPos.distanceTo(anchors.uvExit);
      s.pcbCarrier = "uv";
      s.pcbPos.lerpVectors(startPos, anchors.uvExit, move);
      s.pcbYaw = anchors.uvYaw;
      s.uvLampOn = false;
      s.uvBeltOn = distance > 0 && t < BELT_ARRIVAL_PROGRESS;
      s.uvTravel = prev.uvTravel + distance * move * uvSign;
      s.uvInfrared = !s.uvBeltOn;
      if (s.uvBeltOn) signals.push("M12.1 UV 输送启动", (step.outputAddress ?? "Q8.7") + " UV 传送带运转");
      else signals.push(step.inputAddress ?? CONVEYOR_ARRIVAL.uv, "I1.7 UV 红外到料", "M12.2 滑台入库指令");
      break;
    }

    case "gantry_pick_pcb": {
      if (prev.pcbCarrier !== "uv" || !prev.uvInfrared ||
          !nearBoardPlacement(prev.pcbPos, anchors.uvExit, .01, .02)) break;
      s.uvBeltOn = false;
      s.uvLampOn = false;
      signals.push("M12.2 滑台入库指令");
      if (t < 0.34) {
        s.gantryX = lerp(prev.gantryX, anchors.gantryPickX, segment(t, 0, 0.34));
        s.gantryY = lerp(prev.gantryY, anchors.gantryRaisedY, segment(t, 0, 0.25));
        s.gantryOpening = 0.9;
        s.uvInfrared = true;
        signals.push("VD702 龙门移至取料位");
      } else if (t < 0.62) {
        s.gantryX = anchors.gantryPickX;
        s.gantryY = lerp(anchors.gantryRaisedY, anchors.gantryPickY, segment(t, 0.34, 0.62));
        s.gantryOpening = 0.9;
        s.uvInfrared = true;
        signals.push("VD802 龙门下降取料");
      } else if (t < 0.76) {
        s.gantryX = anchors.gantryPickX;
        s.gantryY = anchors.gantryPickY;
        s.gantryOpening = lerp(0.9, 0.12, segment(t, 0.62, 0.76));
        s.pcbCarrier = s.gantryOpening <= .2 ? "gantry" : "uv";
        s.uvInfrared = s.pcbCarrier === "uv";
        signals.push("M10.3 滑台夹爪自动控制", (step.outputAddress ?? "Q1.7") + " 滑台夹爪闭合");
      } else {
        s.gantryX = anchors.gantryPickX;
        s.gantryY = lerp(anchors.gantryPickY, anchors.gantryRaisedY, segment(t, 0.76, 1.0));
        s.gantryOpening = 0.12;
        s.pcbCarrier = "gantry";
        s.uvInfrared = false;
        signals.push("VD802 龙门抬升");
      }
      if (s.pcbCarrier === "gantry") signals.push("M4.1 滑台夹爪闭合到位");
      break;
    }

    case "gantry_place_finished": {
      if (prev.pcbCarrier !== "gantry") break;
      s.uvBeltOn = false;
      s.uvLampOn = false;
      s.uvInfrared = false;
      if (t < 0.44) {
        s.pcbCarrier = "gantry";
        s.gantryX = lerp(prev.gantryX, anchors.gantryDropX, segment(t, 0, 0.44));
        s.gantryY = lerp(prev.gantryY, anchors.gantryRaisedY, segment(t, 0, 0.20));
        s.gantryOpening = 0.12;
        signals.push("VD702 龙门移至成品区");
      } else if (!finishedPosition) {
        s.gantryX = anchors.gantryDropX;
        s.gantryY = anchors.gantryRaisedY;
        s.gantryOpening = .12;
        signals.push("成品盒没有可用槽位");
      } else if (t < 0.68) {
        s.pcbCarrier = "gantry";
        s.gantryX = anchors.gantryDropX;
        s.gantryY = lerp(anchors.gantryRaisedY, anchors.gantryDropY, segment(t, 0.44, 0.68));
        s.gantryOpening = 0.12;
        signals.push("VD802 龙门下降放料");
      } else if (t < 0.80) {
        s.gantryX = anchors.gantryDropX;
        s.gantryY = anchors.gantryDropY;
        s.gantryOpening = lerp(0.12, 0.9, segment(t, 0.68, 0.80));
        s.pcbCarrier = s.gantryOpening >= .65 ? "outfeed" : "gantry";
        s.pcbPos.copy(finishedPosition);
        s.pcbYaw = anchors.uvYaw;
        signals.push((step.outputAddress ?? "Q1.7") + " = 0 滑台夹爪释放");
        if (s.pcbCarrier === "outfeed") signals.push("M4.0 滑台夹爪打开到位");
      } else {
        s.gantryX = anchors.gantryDropX;
        s.gantryY = lerp(anchors.gantryDropY, anchors.gantryRaisedY, segment(t, 0.80, 1.0));
        s.gantryOpening = 0.9;
        s.pcbCarrier = "outfeed";
        s.pcbPos.copy(finishedPosition);
        s.pcbYaw = anchors.uvYaw;
        signals.push("M4.0 滑台夹爪打开到位", "PCB 已放到成品盒槽位");
      }
      if (s.pcbCarrier === "outfeed") s.goShuchu = 5;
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
      if (closed && s.robotOpening <= .2 && s.pcbCarrier === "belt" &&
          nearBoardPlacement(s.pcbPos, anchors.infeedInfrared, .012) &&
          nearBoardPlacement(s.robotTarget, s.pcbPos)) {
        s.pcbCarrier = "robot";
        s.infeedInfrared = false;
      }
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
      signals.push("VD702 滑台 Y 轴位置");
      const targetX = step.target === "pick" ? anchors.gantryPickX
        : step.target === "drop" ? anchors.gantryDropX : 0;
      s.gantryX = lerp(prev.gantryX, targetX, smooth(t));
      break;
    }
    case "set_gantry_y": {
      signals.push("VD802 滑台 Z 轴位置");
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
        if (step.address) {
          s.outputs[step.address] = Boolean(step.active);
        }
        if (step.address === "Q8.6") s.infeedBeltOn = Boolean(step.active);
        if (step.address === "Q8.7") s.uvBeltOn = Boolean(step.active);
        if (step.address === CONVEYOR_ARRIVAL.infeed || step.address === CONVEYOR_INTERLOCK.infeed) s.infeedInfrared = Boolean(step.active);
        if (step.address === CONVEYOR_ARRIVAL.uv || step.address === CONVEYOR_INTERLOCK.uv) s.uvInfrared = Boolean(step.active);
        if (step.address === "Q1.6") s.glueHolderClosed = Boolean(step.active);
      }
      break;
  }

  if (s.pcbCarrier === "belt" && step.kind !== "infeed_to_infrared" &&
      infeedRuns(s.infeedBeltOn, s.infeedInfrared, s.uvInfrared)) {
    const remaining = s.pcbPos.distanceTo(anchors.infeedInfrared);
    const travel = Math.min(remaining, INFEED_SPEED * step.duration * t);
    if (remaining > 0) s.pcbPos.lerp(anchors.infeedInfrared, travel / remaining);
    s.infeedTravel += travel * infeedSign;
    s.infeedInfrared = travel === remaining;
  }
  if (s.pcbCarrier === "uv" && s.uvBeltOn && !step.kind.startsWith("uv_convey")) {
    const remaining = s.pcbPos.distanceTo(anchors.uvExit);
    const travel = Math.min(remaining, INFEED_SPEED * step.duration * t);
    if (remaining > 0) s.pcbPos.lerp(anchors.uvExit, travel / remaining);
    s.uvTravel += travel * uvSign;
    s.uvInfrared = travel === remaining;
    s.uvBeltOn = !s.uvInfrared;
  } else if (s.pcbCarrier !== "uv" && s.uvBeltOn && !step.kind.startsWith("uv_convey")) {
    s.uvTravel += INFEED_SPEED * step.duration * t * uvSign;
  }
  if (s.infeedInfrared) signals.push(CONVEYOR_ARRIVAL.infeed);
  if (s.uvInfrared) signals.push(CONVEYOR_ARRIVAL.uv);
  signals.push(`${ROBOT_STATE_SIGNAL}=${s.goShuchu}`);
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
  private liveInfeed?: { key: string; at: number; distance: number };

  getTelemetry(): BlueprintLiveTelemetry | null {
    return this.lastTelemetry;
  }

  clear() {
    this.lastRunKey = "";
    this.lastTelemetry = null;
    this.liveInfeed = undefined;
  }

  apply(
    scene: ChoreographyScene,
    program: BlueprintProgram | null | undefined,
    run: BlueprintRunStatus | null | undefined,
    directions: ConveyorDirections | undefined,
    nowMs: number,
    points?: readonly IoPointStatus[],
    infeed?: InfeedSignals,
  ): BlueprintLiveTelemetry | null {
    if (!program || !run || run.state === "idle" ||
        (run.state === "waiting" && run.mode !== "plc") || !program.steps.length) {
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
    const runKey = JSON.stringify([mode, run.runId, run.state, stepIdx, run.loop, run.speed,
      program.updatedAt, program.steps.length, run.waitingFor, run.visionDecisions]);
    if (runKey !== this.lastRunKey) {
      this.lastRunKey = runKey;
      this.localAnchorAt = nowMs;
      this.localBaseElapsed = run.elapsed;
    } else if (run.state === "running" && !run.waitingFor) {
      // Smoothly resync if server clock drifts by more than 0.35s.
      const predicted = this.localBaseElapsed + ((nowMs - this.localAnchorAt) / 1000) * run.speed;
      if (Math.abs(predicted - run.elapsed) > 0.35) {
        this.localAnchorAt = nowMs;
        this.localBaseElapsed = run.elapsed;
      }
    }

    let elapsed = run.state === "running" && !run.waitingFor
      ? this.localBaseElapsed + ((nowMs - this.localAnchorAt) / 1000) * run.speed
      : run.elapsed;

    let effectiveState = run.state;
    if (run.loop && run.visionDecisions === undefined) {
      elapsed = ((elapsed % totalDuration) + totalDuration) % totalDuration;
    } else if (elapsed >= totalDuration) {
      elapsed = totalDuration;
      if (effectiveState === "running" && !run.loop) effectiveState = "completed";
    }

    const anchors = calibrateAnchors(scene, directions);
    const infeedReverse = directions?.infeed === "reverse";
    const uvReverse = directions?.uv === "reverse";

    let state = initialState(anchors);
    let cursor = 0;
    let activeStepIndex = program.steps.length - 1;
    let activeStep = program.steps[activeStepIndex];
    let routeIndex = -1;

    for (let i = 0; i < program.steps.length; i++) {
      const step = program.steps[i];
      const dur = Math.max(0.2, step.duration);
      if (isVisionRoute(step)) routeIndex = i;
      const isRoute = step.kind === "abb_route_after_inspection";
      const decision = isRoute && run.visionDecisions ? run.visionDecisions[i] ?? null : undefined;
      if (isRoute && decision === null && elapsed >= cursor - .0005) elapsed = cursor;
      const active = elapsed < cursor + dur - .0005 || i === program.steps.length - 1;
      const placementKey = step.kind === "gantry_place_finished" && state.pcbCarrier === "gantry"
        ? `blueprint:${run.runId}:${i}` : null;
      const finished = placementKey ? scene.finishedBox?.slotFor(placementKey) : undefined;
      const wasteKey = isVisionRoute(step) && state.pcbCarrier === "robot" ? `blueprint:waste:${run.runId}:${i}` : null;
      const waste = wasteKey && scene.wasteTray ? scene.wasteTray.slotFor(wasteKey) : scene.waste;
      const progress = active ? clamp((elapsed - cursor) / dur) : 1;
      state = evaluateStep(state, step, progress, anchors, scene.pcb, infeedReverse, uvReverse, points, decision, finished?.position, waste);
      if (wasteKey && state.pcbCarrier === "waste" && scene.pcb && scene.pcb.visible !== false && scene.wasteTray) {
        scene.pcb.board.coat(state.glueFraction, true);
        state.wasteParked = Boolean(scene.wasteTray.place(wasteKey, scene.pcb.group));
      }
      if (placementKey && state.pcbCarrier === "outfeed" && scene.pcb && scene.pcb.visible !== false) {
        scene.pcb.board.coat(state.glueFraction, false);
        scene.finishedBox?.place(placementKey, scene.pcb.group);
      }
      if (active) {
        activeStepIndex = i;
        activeStep = step;
        break;
      }
      cursor += dur;
    }

    if (mode === "plc" && activeStep.kind === "infeed_to_infrared" && infeed) {
      const key = `${run.runId}:${activeStepIndex}`;
      if (this.liveInfeed?.key !== key) this.liveInfeed = { key, at: nowMs, distance: 0 };
      const motion = this.liveInfeed;
      const span = anchors.infeedEntry.distanceTo(anchors.infeedInfrared);
      const moving = infeedRuns(infeed.requested, infeed.infeedArrived, infeed.uvArrived);
      if (moving) motion.distance = Math.min(span, motion.distance + INFEED_SPEED * Math.max(0, nowMs - motion.at) / 1000);
      motion.at = nowMs;
      state.infeedTravel = motion.distance * (infeedReverse ? 1 : -1);
      state.pcbPos.lerpVectors(anchors.infeedEntry, anchors.infeedInfrared, span ? motion.distance / span : 1);
      state.infeedBeltOn = infeed.requested;
      state.infeedInfrared = infeed.infeedArrived || motion.distance === span;
      state.uvInfrared = infeed.uvArrived;
    }

    this.applyToScene(scene, state, infeedReverse, uvReverse);

    const joints: JointAngles = scene.robot?.action.getJointAngles() ?? [0, 0, 0, 0, 0, 0];
    const skipped = activeStep.kind.startsWith("uv_convey") || activeStep.kind.startsWith("gantry_");
    const reportedIndex = skipped && state.inspected && state.verdict !== "ok" && routeIndex >= 0
      ? routeIndex : activeStepIndex;
    const reportedStep = program.steps[reportedIndex] ?? activeStep;
    const stageId = reportedStep.stage ?? "infeed";
    const stageIndex = stageIndexById.get(stageId) ?? 0;

    this.lastTelemetry = {
      active: true,
      mode,
      state: effectiveState,
      stepIndex: reportedIndex,
      stepCount: program.steps.length,
      stepLabel: isVisionRoute(reportedStep)
        ? state.verdict === "ok" ? "OK · 机器人直接放板到 UV 灯下"
          : state.verdict === "ng" ? "NG · 机器人将电路板放到废料托盘" : "等待相机判定"
        : reportedStep.label,
      stageId,
      stageIndex,
      elapsed,
      totalDuration,
      activeSignals: state.activeSignals,
      goShuchu: state.goShuchu,
      joints,
      waitingFor: run.waitingFor ?? null,
      triggeredBy: run.triggeredBy ?? null,
    };
    return this.lastTelemetry;
  }

  private applyToScene(
    scene: ChoreographyScene,
    state: MachineState,
    infeedReverse: boolean,
    uvReverse: boolean,
  ) {
    const { parent, robot, belt, uv, glue, camera, gantry, pcb, compactLayout } = scene;

    if (robot) {
      const oriented = state.robotOrientation &&
        levelWorkpiecePose(robot.action, robot.group, parent, state.robotTarget, state.robotOrientation);
      if (oriented) robot.action.setJointAngles(oriented);
      else robot.action.aimWorkpiece(parent.localToWorld(this.worldPoint.copy(state.robotTarget)), robot.group);
      robot.action.setOpening(state.robotOpening);
      robot.group.updateMatrixWorld(true);
    }

    // 2. Gantry pose
    if (gantry) {
      gantry.action.setX(state.gantryX, Boolean(scene.motion));
      gantry.action.setY(state.gantryY);
      gantry.action.setOpening(state.gantryOpening, compactLayout ? 0.0323 : 0);
      gantry.group.updateMatrixWorld(true);
    }

    // 3. Conveyors
    if (belt) {
      belt.action.setDirection(!infeedReverse);
      belt.action.setTravel(state.infeedTravel);
      belt.action.setGuideOpening(infeedRuns(state.infeedBeltOn, state.infeedInfrared, state.uvInfrared) ? 0.85 : 0);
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
    glue?.setHolderClosed?.(state.glueHolderClosed);

    // 5. PCB attachment & glue bead
    if (pcb) {
      pcb.group.visible = pcb.visible !== false && state.pcbCarrier !== "outfeed" &&
        !(state.pcbCarrier === "waste" && state.wasteParked);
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
      } else if (state.pcbCarrier === "waste" && state.wastePose) {
        pcb.group.position.copy(state.wastePose.position);
        pcb.group.quaternion.copy(state.wastePose.rotation);
      } else {
        pcb.group.position.copy(state.pcbPos);
        this.boardRotation.setFromAxisAngle(verticalAxis, state.pcbYaw);
        pcb.group.quaternion.copy(this.boardRotation);
      }
      pcb.group.updateMatrixWorld(true);
      pcb.board.coat(state.glueFraction, state.verdict === "ng");

      if (glue) {
        const streamTarget = state.dispensing
          ? pcb.board.resinPoint(state.glueFraction, false, this.resinPoint)
          : null;
        glue.setResinEndpoint(streamTarget);
      }
    }
  }
}
