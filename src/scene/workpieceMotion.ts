import { Matrix4, Object3D, Quaternion, Vector3 } from "three";
import { clamp, lerp, PROCESS, smooth, type SimulationFrame } from "../sim/types";
import { CONVEYOR_REFERENCE_MOUNTS, type Instance } from "./document";
import { Conveyor, Dispenser, Gantry, Robot, VisionCamera } from "./devices";
import type { Board } from "./Board";
import type { InspectionDecision, WasteBoardPose } from "./workpiecePlacement";

const { timeline, workpiece, glue } = PROCESS;
const ramp = (t: number, from: number, to: number) => smooth((t - from) / (to - from));
const nominalOutlet = new Vector3(glue.nozzle[0], glue.retractedHeight, glue.nozzle[2]);
const nominalInfeed = new Vector3().fromArray(workpiece.infrared);
const nominalUv = new Vector3().fromArray(workpiece.uvIn);
const nominalInspection = new Vector3().fromArray(workpiece.inspection);
export const robotPark = new Vector3(.57, 1.09, -.03);
type Station<T> = { instance: Instance; group: Object3D; visual: Object3D; action?: T };
type Belt = Station<Conveyor>;
type DispenseBoard = Partial<Pick<Board, "dispensePoint">>;

export function infeedSensorPosition(parent: Object3D, belt: Conveyor | undefined, lift: number) {
  const sensor = belt?.infraredStopX;
  if (sensor === undefined) return undefined;
  const position = belt?.getBeltPoint(sensor, new Vector3());
  if (!position) return undefined;
  parent.worldToLocal(position);
  position.y += lift + .000005;
  return position;
}

export function robotForwardAngle(parent: Object3D, mount: Object3D, origin: Vector3) {
  const forward = parent.worldToLocal(mount.localToWorld(new Vector3(1, 0, 0))).sub(origin);
  return Math.atan2(forward.z, forward.x);
}

export type WorkpieceOrientation = { heading: number; pitch: number };

export function wasteToolOrientation(origin: Vector3, pose: WasteBoardPose, progress: number): WorkpieceOrientation {
  const radial = Math.atan2(pose.position.x - origin.x, pose.position.z - origin.z);
  const forward = new Vector3(0, 0, 1).applyQuaternion(pose.rotation);
  const delta = Math.atan2(forward.x, forward.z) - radial;
  return {
    heading: radial + Math.atan2(Math.sin(delta), Math.cos(delta)) * progress,
    pitch: (pose.toolPitch ?? 0) * progress,
  };
}

export function levelWorkpiecePose(robot: Robot, mount: Object3D, parent: Object3D, point: Vector3, { heading, pitch }: WorkpieceOrientation) {
  const direction = new Vector3(Math.sin(heading), 0, Math.cos(heading)).transformDirection(parent.matrixWorld);
  return robot.levelWorkpieceAngles(parent.localToWorld(point.clone()), direction, mount, pitch);
}

export function canPlaceInWasteTray(robot: Robot, mount: Object3D, parent: Object3D, pose: WasteBoardPose) {
  const origin = parent.worldToLocal(mount.getWorldPosition(new Vector3()));
  const above = pose.position.clone().add(new Vector3(0, pose.approachLift, 0));
  const minimum = [-165, -110, -110, -160, -120, -400];
  const maximum = [165, 110, 70, 160, 120, 400];
  const reachable = (point: Vector3, orientation: WorkpieceOrientation) => levelWorkpiecePose(robot, mount, parent, point, orientation)
    ?.every((angle, index) => angle >= minimum[index] && angle <= maximum[index]);
  const aligned = wasteToolOrientation(origin, pose, 1);
  if (!reachable(pose.position, aligned) || !reachable(above, wasteToolOrientation(origin, pose, 0))) return false;
  for (let i = 0; i <= 12; i++) {
    if (!reachable(above, wasteToolOrientation(origin, pose, i / 12)) ||
        !reachable(above.clone().lerp(pose.position, i / 12), aligned)) return false;
  }
  return true;
}

export function swingToWaste(target: Vector3, origin: Vector3, forward: number,
  from: Vector3, to: Vector3, progress: number) {
  const fromX = from.x - origin.x, fromZ = from.z - origin.z;
  const toX = to.x - origin.x, toZ = to.z - origin.z;
  const bearing = (x: number, z: number) => {
    const angle = Math.atan2(z, x) - forward;
    return Math.atan2(Math.sin(angle), Math.cos(angle));
  };
  // Follow an arc in J1's working sector, clear of the base and the rear angle wrap.
  const angle = forward + lerp(bearing(fromX, fromZ), bearing(toX, toZ), progress);
  const radius = lerp(Math.hypot(fromX, fromZ), Math.hypot(toX, toZ), progress);
  const lift = .12 * Math.sin(Math.PI * progress) ** 2;
  return target.set(origin.x + radius * Math.cos(angle), lerp(from.y, to.y, progress) + lift,
    origin.z + radius * Math.sin(angle));
}

export function dispenserOutlets(parent: Object3D, dispenser?: Dispenser) {
  const retracted = nominalOutlet.clone();
  const extended = new Vector3().fromArray(glue.nozzle);
  if (dispenser) {
    dispenser.setNeedleExtension(0);
    if (dispenser.getOutlet(retracted)) {
      parent.worldToLocal(retracted);
      dispenser.setNeedleExtension(1);
      dispenser.getOutlet(extended);
      parent.worldToLocal(extended);
      dispenser.setNeedleExtension(0);
    }
  }
  return { retracted, extended };
}

export function glueBoardTarget(armOrigin: Vector3, outlets: ReturnType<typeof dispenserOutlets>,
  scale: readonly number[], board: DispenseBoard | undefined, fraction: number, out = new Vector3()) {
  const point = board?.dispensePoint?.(fraction, out);
  const outlet = point ? outlets.extended : outlets.retracted;
  if (!point) {
    const offset = clamp(fraction) * (glue.path.length - 1);
    const index = Math.min(Math.floor(offset), glue.path.length - 2);
    const [ax, az] = glue.path[index];
    const [bx, bz] = glue.path[index + 1];
    out.set(lerp(ax, bx, offset - index), 0, lerp(az, bz, offset - index));
  }
  const x = out.x * scale[0];
  const z = out.z * scale[2];
  const height = point ? outlet.y - out.y * scale[1] - .010
    : outlet.y + glue.boardHeight - glue.retractedHeight;
  const dx = outlet.x - armOrigin.x;
  const dz = outlet.z - armOrigin.z;
  const along = Math.sqrt(Math.max(1e-6, dx * dx + dz * dz - x * x));
  const yaw = Math.atan2(dz, dx) + Math.atan2(x, along);
  const radius = along - z;
  return out.set(armOrigin.x + radius * Math.cos(yaw), height, armOrigin.z + radius * Math.sin(yaw));
}

function beltCalibration(belt: Belt, parent: Object3D, lift: number) {
  const standard = CONVEYOR_REFERENCE_MOUNTS[belt.instance.id];
  if (!standard || !belt.action) return;
  const inverse = new Matrix4().compose(new Vector3().fromArray(standard.position),
    new Quaternion().fromArray(standard.rotation), new Vector3().fromArray(standard.scale)).invert();
  const conveyor = belt.action;
  return (nominal: number[], anchor?: Vector3) => {
    const length = anchor ? belt.visual.worldToLocal(anchor).x
      : new Vector3().fromArray(nominal).applyMatrix4(inverse).x;
    const point = conveyor.getBeltPoint(length, new Vector3());
    if (!point) return new Vector3().fromArray(nominal);
    parent.worldToLocal(point);
    point.y += lift;
    return point;
  };
}

export class WorkpieceMotion {
  readonly pickup: Vector3;
  readonly uvEntry: Vector3;
  readonly uvDwell: Vector3;
  readonly uvExit: Vector3;
  readonly infeedYaw: number;
  readonly deliveryYaw: number;
  readonly beltYaw: number;
  private readonly armOrigin: Vector3;
  private readonly armForward: number;
  private readonly outlets: ReturnType<typeof dispenserOutlets>;
  private readonly dispenseEntry: Vector3;
  readonly inspection: Vector3;
  private readonly infeedOffset: Vector3;
  private readonly outletOffset: Vector3;
  private readonly inspectionOffset: Vector3;
  private readonly uvOffset: Vector3;
  private readonly target = new Vector3();
  readonly slideX: number;
  readonly slideY: number;
  readonly slideDropX: number;
  readonly slideDropY: number;

  constructor(private readonly parent: Object3D, private readonly robot: Station<Robot>, infeed: Belt,
    uv: Belt, dispenser: Dispenser, gantry: Station<Gantry> | undefined, camera: VisionCamera | undefined,
    private readonly boardScale: number[], boardSize: Vector3, finished?: Vector3, private readonly board?: Board) {
    const lift = boardSize.y + .000005;
    const onInfeed = beltCalibration(infeed, parent, lift);
    const onUv = beltCalibration(uv, parent, lift);
    this.pickup = infeedSensorPosition(parent, infeed.action, boardSize.y) ?? onInfeed?.(workpiece.infrared) ?? nominalInfeed.clone();
    const sceneScale = parent.getWorldScale(new Vector3());
    const boardRadius = Math.hypot(boardSize.x * sceneScale.x, boardSize.z * sceneScale.z) / 2;
    const loading = uv.action?.getUvLoadingPoint(boardRadius, new Vector3());
    this.uvEntry = loading ? parent.worldToLocal(loading) : onUv?.(workpiece.uvIn) ?? nominalUv.clone();
    if (loading) this.uvEntry.y += lift;
    const lamp = uv.action?.getLampCenter(new Vector3());
    this.uvDwell = onUv?.(workpiece.uvDwell, lamp) ?? new Vector3().fromArray(workpiece.uvDwell);

    const slide = gantry?.action;
    slide?.setX(PROCESS.gantry.pickX);
    slide?.setY(PROCESS.gantry.pickY);
    const uvSensor = uv.action?.infraredStopX;
    const uvPickup = uvSensor === undefined ? undefined : uv.action?.getBeltPoint(uvSensor, new Vector3());
    this.uvExit = onUv?.(workpiece.gantryIn, uvPickup ?? slide?.grip?.getWorldPosition(new Vector3())) ?? new Vector3().fromArray(workpiece.gantryIn);
    const slideOffset = new Vector3();
    const dropOffset = new Vector3();
    if (gantry && slide?.grip) {
      const current = gantry.group.worldToLocal(slide.grip.getWorldPosition(new Vector3()));
      slideOffset.copy(this.uvExit);
      gantry.group.worldToLocal(parent.localToWorld(slideOffset)).sub(current);
      slide.setX(PROCESS.gantry.dropX);
      slide.setY(PROCESS.gantry.dropY);
      if (finished) {
        const nominal = gantry.group.worldToLocal(slide.grip.getWorldPosition(new Vector3()));
        dropOffset.copy(finished);
        gantry.group.worldToLocal(parent.localToWorld(dropOffset)).sub(nominal);
      }
      slide.setX(0);
      slide.setY(0);
    }
    this.slideX = slideOffset.x;
    this.slideY = slideOffset.y;
    this.slideDropX = dropOffset.x;
    this.slideDropY = Math.min(dropOffset.y, PROCESS.gantry.raisedY - .04 - PROCESS.gantry.dropY);

    this.armOrigin = parent.worldToLocal(robot.group.getWorldPosition(new Vector3()));
    this.armForward = robotForwardAngle(parent, robot.group, this.armOrigin);
    const heading = (point: Vector3) => Math.atan2(point.x - this.armOrigin.x, point.z - this.armOrigin.z);
    this.infeedYaw = heading(this.pickup);
    this.deliveryYaw = heading(this.uvEntry);
    this.beltYaw = Math.atan2(this.uvExit.z - this.uvEntry.z, this.uvEntry.x - this.uvExit.x);

    this.outlets = dispenserOutlets(parent, dispenser);
    this.outletOffset = this.outlets.retracted.clone().sub(nominalOutlet);
    this.dispenseEntry = board ? glueBoardTarget(this.armOrigin, this.outlets, boardScale, board, 0)
      : new Vector3(this.outlets.retracted.x, glue.centerHeight + this.outletOffset.y, this.outlets.retracted.z);
    if (board) this.dispenseEntry.y -= .018;
    const lens = camera?.getLensCenter(new Vector3());
    this.inspection = lens ? parent.worldToLocal(lens) : nominalInspection.clone();
    if (lens) {
      const { workingDistance, minimumWorkingDistance, closeReach, clearReach, closeReachHeight } = PROCESS.camera;
      const reach = Math.hypot(lens.x - this.armOrigin.x, lens.z - this.armOrigin.z);
      const standardHeight = lens.y - workingDistance;
      // Raise close inspection poses enough to keep the wrist clear of the lower arm.
      const closeHeight = Math.min(lens.y - minimumWorkingDistance, this.armOrigin.y + closeReachHeight);
      this.inspection.y = lerp(standardHeight, Math.max(standardHeight, closeHeight),
        1 - ramp(reach, closeReach, clearReach));
    }
    this.inspectionOffset = this.inspection.clone().sub(nominalInspection);
    this.infeedOffset = this.pickup.clone().sub(nominalInfeed);
    this.uvOffset = this.uvEntry.clone().sub(nominalUv);
  }

  aim(frame: SimulationFrame, decision: InspectionDecision | null, waste?: WasteBoardPose) {
    const t = frame.elapsed;
    if (t < timeline.infrared || !this.robot.action) return;
    if (t >= timeline.robotParked && decision && (decision !== "ng" || waste)) return;
    const direction = PROCESS.robotBase.yaw + frame.abb.joints[0] * Math.PI / 180;
    const target = this.target.fromArray(frame.abb.tcpM);
    target.x += Math.cos(direction) * PROCESS.robotGripOffset;
    target.y -= PROCESS.robotGripDrop;
    target.z -= Math.sin(direction) * PROCESS.robotGripOffset;

    const pickup = ramp(t, timeline.infrared, 4.4) * (1 - ramp(t, 6.05, 6.95));
    const needle = ramp(t, 6.05, 7.3) * (1 - ramp(t, timeline.dispenseClear, timeline.inspectionApproach));
    const inspection = ramp(t, timeline.inspectionApproach, timeline.inspectionArrive) *
      (1 - ramp(t, timeline.inspectionLeave, timeline.inspectionExit));
    const delivery = ramp(t, timeline.inspectionExit, 21.5) * (1 - ramp(t, timeline.robotUvClear, timeline.robotParked));
    target.addScaledVector(this.infeedOffset, pickup)
      .addScaledVector(this.outletOffset, needle)
      .addScaledVector(this.inspectionOffset, inspection)
      .addScaledVector(this.uvOffset, delivery);

    if (t >= timeline.inspectionLeave && decision !== "ok") {
      if (!waste || decision !== "ng") {
        target.copy(this.inspection);
      } else {
        const above = waste.position.clone().add(new Vector3(0, waste.approachLift, 0));
        const atTray = lerp(timeline.inspectionLeave, timeline.inspectionExit, .65);
        const turnComplete = lerp(timeline.robotUvClear, timeline.robotParked, .4);
        let orientation: WorkpieceOrientation | undefined;
        if (t < atTray) swingToWaste(target, this.armOrigin, this.armForward, this.inspection, above,
          ramp(t, timeline.inspectionLeave, atTray));
        else if (t < timeline.inspectionExit) {
          target.copy(above);
          orientation = wasteToolOrientation(this.armOrigin, waste, ramp(t, atTray, timeline.inspectionExit));
        } else if (t <= timeline.robotUvClear) {
          orientation = wasteToolOrientation(this.armOrigin, waste, 1);
          if (t <= timeline.robotOpen) target.lerpVectors(above, waste.position, ramp(t, timeline.inspectionExit, timeline.robotRelease));
          else target.lerpVectors(waste.position, above, ramp(t, timeline.robotOpen, timeline.robotUvClear));
        } else if (t < turnComplete) {
          target.copy(above);
          orientation = wasteToolOrientation(this.armOrigin, waste, 1 - ramp(t, timeline.robotUvClear, turnComplete));
        } else swingToWaste(target, this.armOrigin, this.armForward, above, robotPark, ramp(t, turnComplete, timeline.robotParked));
        const joints = orientation && levelWorkpiecePose(this.robot.action, this.robot.group, this.parent, target, orientation);
        if (joints) {
          this.robot.action.setJointAngles(joints);
          return;
        }
      }
      this.robot.action.aimWorkpiece(this.parent.localToWorld(target), this.robot.group);
      return;
    }
    if (t >= timeline.robotAtPick && t <= timeline.robotGrasp) {
      target.copy(this.pickup);
    } else if (t >= timeline.inspectionArrive && t <= timeline.inspectionLeave) {
      target.copy(this.inspection);
    } else if (t >= timeline.robotRelease && t <= timeline.robotOpen) {
      target.copy(this.uvEntry);
    } else if (t >= timeline.dispenseAligned && t <= timeline.dispenseDwellEnd) {
      target.copy(this.dispenseEntry);
    } else if (t >= timeline.dispenseDwellEnd && t <= timeline.dispenseRetracted) {
      const blend = ramp(t, timeline.dispenseDwellEnd, timeline.dispenseStart);
      glueBoardTarget(this.armOrigin, this.outlets, this.boardScale, this.board, frame.plc.glueProgress, target);
      target.lerp(this.dispenseEntry, 1 - blend);
    }
    this.robot.action.aimWorkpiece(this.parent.localToWorld(target), this.robot.group);
  }
}
