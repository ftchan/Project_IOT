import { Matrix4, Object3D, Quaternion, Vector3 } from "three";
import { clamp, lerp, PROCESS, smooth, type SimulationFrame } from "../sim/types";
import { DEFAULT_SCENE, type Instance } from "./document";
import { Conveyor, Dispenser, Gantry, Robot, VisionCamera } from "./devices";

const { timeline, workpiece, glue } = PROCESS;
const ramp = (t: number, from: number, to: number) => smooth((t - from) / (to - from));
const nominalOutlet = new Vector3(glue.nozzle[0], glue.retractedHeight, glue.nozzle[2]);
const nominalInfeed = new Vector3().fromArray(workpiece.infrared);
const nominalUv = new Vector3().fromArray(workpiece.uvIn);
const nominalInspection = new Vector3().fromArray(workpiece.inspection);
type Station<T> = { instance: Instance; group: Object3D; visual: Object3D; action?: T };
type Belt = Station<Conveyor>;

function beltCalibration(belt: Belt, parent: Object3D, lift: number) {
  const standard = DEFAULT_SCENE.instances.find(item => item.id === belt.instance.id);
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
  readonly infeed: Vector3;
  readonly pickup: Vector3;
  readonly uvEntry: Vector3;
  readonly uvDwell: Vector3;
  readonly uvExit: Vector3;
  readonly infeedYaw: number;
  readonly deliveryYaw: number;
  readonly beltYaw: number;
  private readonly armOrigin: Vector3;
  private readonly outlet: Vector3;
  private readonly inspection: Vector3;
  private readonly infeedOffset: Vector3;
  private readonly outletOffset: Vector3;
  private readonly inspectionOffset: Vector3;
  private readonly uvOffset: Vector3;
  private readonly target = new Vector3();
  readonly slideX: number;
  readonly slideY: number;

  constructor(private readonly parent: Object3D, private readonly robot: Station<Robot>, infeed: Belt,
    uv: Belt, dispenser: Dispenser, gantry: Station<Gantry> | undefined, camera: VisionCamera | undefined,
    private readonly boardScale: number[]) {
    const lift = PROCESS.workpieceSize[1] * boardScale[1] / 2 + .000005;
    const onInfeed = beltCalibration(infeed, parent, lift);
    const onUv = beltCalibration(uv, parent, lift);
    this.infeed = onInfeed?.(workpiece.infeed) ?? new Vector3().fromArray(workpiece.infeed);
    this.pickup = onInfeed?.(workpiece.infrared) ?? nominalInfeed.clone();
    this.uvEntry = onUv?.(workpiece.uvIn) ?? nominalUv.clone();
    const lamp = uv.action?.getLampCenter(new Vector3());
    this.uvDwell = onUv?.(workpiece.uvDwell, lamp) ?? new Vector3().fromArray(workpiece.uvDwell);

    const slide = gantry?.action;
    slide?.setX(PROCESS.gantry.pickX);
    slide?.setY(PROCESS.gantry.pickY);
    this.uvExit = onUv?.(workpiece.gantryIn, slide?.grip?.getWorldPosition(new Vector3())) ?? new Vector3().fromArray(workpiece.gantryIn);
    const slideOffset = new Vector3();
    if (gantry && slide?.grip) {
      const current = gantry.group.worldToLocal(slide.grip.getWorldPosition(new Vector3()));
      slideOffset.copy(this.uvExit);
      gantry.group.worldToLocal(parent.localToWorld(slideOffset)).sub(current);
      slide.setX(0);
      slide.setY(0);
    }
    this.slideX = slideOffset.x;
    this.slideY = slideOffset.y;

    this.armOrigin = parent.worldToLocal(robot.group.getWorldPosition(new Vector3()));
    const heading = (point: Vector3) => Math.atan2(point.x - this.armOrigin.x, point.z - this.armOrigin.z);
    this.infeedYaw = heading(this.pickup);
    this.deliveryYaw = heading(this.uvEntry);
    this.beltYaw = Math.atan2(this.uvExit.z - this.uvEntry.z, this.uvEntry.x - this.uvExit.x);

    dispenser.setNeedleExtension(0);
    this.outlet = nominalOutlet.clone();
    const tip = dispenser.getOutlet(new Vector3());
    if (tip) this.outlet.copy(parent.worldToLocal(tip));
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
    this.outletOffset = this.outlet.clone().sub(nominalOutlet);
    this.uvOffset = this.uvEntry.clone().sub(nominalUv);
  }

  aim(frame: SimulationFrame) {
    const t = frame.elapsed;
    if (t < timeline.infrared || t >= timeline.robotParked || !this.robot.action) return;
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

    if (t >= timeline.robotAtPick && t <= timeline.robotGrasp) {
      target.copy(this.pickup);
    } else if (t >= timeline.inspectionArrive && t <= timeline.inspectionLeave) {
      target.copy(this.inspection);
    } else if (t >= timeline.robotRelease && t <= timeline.robotOpen) {
      target.copy(this.uvEntry);
    } else if (t >= timeline.dispenseAligned && t <= timeline.dispenseDwellEnd) {
      target.set(this.outlet.x, glue.centerHeight + this.outletOffset.y, this.outlet.z);
    } else if (t >= timeline.dispenseDwellEnd && t <= timeline.dispenseRetracted) {
      const blend = ramp(t, timeline.dispenseDwellEnd, timeline.dispenseStart);
      const offset = clamp(frame.plc.glueProgress) * (glue.path.length - 1);
      const segment = Math.min(Math.floor(offset), glue.path.length - 2);
      const a = glue.path[segment], b = glue.path[segment + 1];
      const x = lerp(a[0], b[0], offset - segment) * this.boardScale[0] * blend;
      const z = lerp(a[1], b[1], offset - segment) * this.boardScale[2] * blend;
      const dx = this.outlet.x - this.armOrigin.x;
      const dz = this.outlet.z - this.armOrigin.z;
      const along = Math.sqrt(Math.max(0, dx * dx + dz * dz - x * x));
      const yaw = Math.atan2(dz, dx) + Math.atan2(x, along);
      const radius = along - z;
      target.set(this.armOrigin.x + radius * Math.cos(yaw),
        lerp(glue.centerHeight, glue.boardHeight, blend) + this.outletOffset.y,
        this.armOrigin.z + radius * Math.sin(yaw));
    }
    this.robot.action.aimWorkpiece(this.parent.localToWorld(target), this.robot.group);
  }
}
