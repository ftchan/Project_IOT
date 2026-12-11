import {
  Box3, BoxGeometry, BufferGeometry, CanvasTexture, Color, CylinderGeometry, DoubleSide, Float32BufferAttribute, Group, MathUtils, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial, Object3D, PointLight,
  Quaternion, Raycaster, RepeatWrapping, SphereGeometry, SpotLight, SRGBColorSpace, Texture, TorusGeometry, Vector3, type Material,
} from "three";
import { clamp, PROCESS, type JointAngles, type Vec3 } from "../sim/types";

type Bindings = Record<string, string>;
export type WristTool = { model: Group; bindings: Bindings };
const Y = new Vector3(0, 1, 0);
const spin = new Quaternion();
export const UV_BOARD_YAW = Math.PI / 2;
const at = (root: Object3D, bindings: Bindings, role: string) => root.getObjectByName(bindings[role] ?? "");

function metalBlock(geometry: BoxGeometry, material: Material | Material[], center: Vec3, size: Vec3) {
  const mesh = new Mesh(geometry, material);
  mesh.position.fromArray(center);
  mesh.scale.fromArray(size);
  mesh.castShadow = mesh.receiveShadow = true;
  return mesh;
}

function partMaterials(model: Object3D) {
  const materials = new Map<string, Material>();
  model.traverse(part => {
    if (!(part instanceof Mesh)) return;
    for (const material of Array.isArray(part.material) ? part.material : [part.material]) {
      if (material.name) materials.set(material.name, material);
    }
  });
  return materials;
}

function restPosition(object: Object3D | undefined) {
  const rest = object?.position.clone();
  return (x = 0, y = 0, z = 0) => {
    if (object && rest) object.position.set(rest.x + x, rest.y + y, rest.z + z);
  };
}

function restRotation(object: Object3D | undefined, axis: Vector3) {
  const rest = object?.quaternion.clone();
  return (radians: number) => {
    if (object && rest) object.quaternion.copy(rest).multiply(spin.setFromAxisAngle(axis, radians));
  };
}

function morphTarget(object: Object3D | undefined, name: string) {
  const targets: { weights: number[]; index: number }[] = [];
  object?.traverse(part => {
    if (!(part instanceof Mesh)) return;
    const index = part.morphTargetDictionary?.[name];
    if (index !== undefined && part.morphTargetInfluences) targets.push({ weights: part.morphTargetInfluences, index });
  });
  return (ratio: number) => {
    for (const { weights, index } of targets) weights[index] = ratio;
  };
}

export class Robot {
  readonly tcp = new Object3D();
  private readonly fixture?: { adapter: Object3D; sceneRotation: Quaternion };
  private joints: Array<(radians: number) => void>;
  private readonly moveJaws: (opening: number) => void;
  private readonly toolMaterial?: MeshStandardMaterial;
  private readonly adapterGeometry?: BoxGeometry;
  readonly workpieceGrip: Object3D | undefined;
  readonly jawBindings?: Bindings;
  private readonly target = new Vector3();
  private sceneHome: JointAngles = PROCESS.robotEditorZeroJointsDeg as JointAngles;
  private currentAngles: JointAngles = [0, 0, 0, 0, 0, 0];

  constructor(root: Object3D, bindings: Bindings, replacement?: WristTool) {
    this.joints = Array.from({ length: 6 }, (_, i) => {
      const joint = at(root, bindings, "j" + (i + 1));
      const fallback = [[0, 0, 1], [0, 1, 0], [0, 1, 0], [1, 0, 0], [0, 1, 0], [1, 0, 0]][i];
      const axis = new Vector3().fromArray(joint?.userData.joint_axis_local ?? fallback).normalize();
      return restRotation(joint, axis);
    });
    const left = restPosition(at(root, bindings, "left"));
    const right = restPosition(at(root, bindings, "right"));
    this.moveJaws = opening => { left(opening * .020); right(-opening * .020); };
    const grip = root.getObjectByName(bindings.tcp ?? "Gripper_TCP");
    const tool = grip ?? at(root, bindings, "tool") ?? root;
    if (!grip) this.tcp.position.z = 0.105;
    tool.add(this.tcp);
    const mount = grip?.parent;
    const stockGripper = mount?.name === "Gripper_Base" && mount.parent === at(root, bindings, "tool") &&
      root.getObjectByName("Robot_IRB120_Root")?.userData.robot_model === "IRB120-3/0.6" &&
      mount.userData.geometry_status === "illustrative, not measured CAD";
    if (replacement && grip && stockGripper) {
      const model = replacement.model.clone(true);
      const jawLeft = at(model, replacement.bindings, "left");
      const jawRight = at(model, replacement.bindings, "right");
      if (!jawLeft || !jawRight) throw new Error("机器人夹爪模型缺少左右滑爪节点");
      this.jawBindings = { left: jawLeft.name, right: jawRight.name };
      // Keep the original flange and TCP frames for telemetry, but remove all stock tool geometry.
      for (const child of [...mount.children]) if (child !== grip) mount.remove(child);
      const gripper = new Group();
      gripper.name = "PCB 外缘夹具";
      gripper.rotation.z = Math.PI / 2;
      gripper.scale.setScalar(1 / PROCESS.robotBase.scale);
      this.tcp.add(gripper);

      const flange = new Vector3(0, 0, -grip.position.z * PROCESS.robotBase.scale);
      const adapter = new Group();
      adapter.name = "Wrist_Adapter";
      adapter.position.copy(flange);
      gripper.add(adapter);
      const contact = new Group();
      contact.position.set(0, -PROCESS.robotGripDrop, PROCESS.robotGripOffset).sub(flange);
      adapter.add(contact);
      this.workpieceGrip = contact;
      // Seat the underside of the rear plate on the wrist adapter and keep the taught PCB pickup.
      const underside = new Vector3(-.36, .3333, 0);
      const pad = new Vector3(.426, .05, 0);
      const seat = new Vector3(0, 0, .028);
      const padZ = contact.position.z - PROCESS.workpieceSize[2] / 2 + .004;
      const scale = (padZ - seat.z) / (pad.x - underside.x);
      seat.y = contact.position.y + (underside.y - pad.y) * scale;
      const fit = new Group();
      fit.rotation.y = -Math.PI / 2;
      fit.scale.setScalar(scale);
      fit.position.copy(seat).sub(underside.multiplyScalar(scale).applyQuaternion(fit.quaternion));
      fit.add(model);
      const steel = new MeshStandardMaterial({ color: "#a1aab2", metalness: .65, roughness: .38 });
      this.toolMaterial = steel;
      const geometry = this.adapterGeometry = new BoxGeometry();
      const finishes = partMaterials(model);
      const backplate = metalBlock(geometry, finishes.get("Wrist_Fasteners") ?? steel, [0, 0, .003], [.042, .034, .006]);
      const deck = metalBlock(geometry, finishes.get("Wrist_Anodized_Base") ?? steel, [0, seat.y - .003, .021], [.046, .006, .042]);
      backplate.name = "Wrist_Adapter_Flange";
      deck.name = "Wrist_Adapter_Seat";
      backplate.position.add(flange);
      gripper.add(backplate);
      adapter.add(fit, deck);
      model.traverse(part => {
        if (!(part instanceof Mesh)) return;
        part.castShadow = part.receiveShadow = true;
        if (!Array.isArray(part.material) && !part.material.name && !part.material.map) part.material = steel;
      });
      const moveLeft = restPosition(jawLeft), moveRight = restPosition(jawRight);
      // The supplied Z-axis jaws are authored open, with their opposing pad faces at ±0.086.
      const stroke = Math.max(0, .086 - PROCESS.workpieceSize[1] / (2 * scale));
      this.moveJaws = opening => {
        const closed = 1 - MathUtils.clamp((opening - PROCESS.robotClosedOpening) / (1 - PROCESS.robotClosedOpening), 0, 1);
        moveLeft(0, 0, stroke * closed);
        moveRight(0, 0, -stroke * closed);
      };
      // At the scene's J5 zero of 90°, level the fixture about the flange and keep the wrist pose.
      const neutral = gripper.getWorldQuaternion(new Quaternion());
      this.setJointAngles(PROCESS.robotEditorZeroJointsDeg as JointAngles);
      const sceneRotation = gripper.getWorldQuaternion(new Quaternion()).invert().multiply(neutral);
      this.setJointAngles([0, 0, 0, 0, 0, 0]);
      this.fixture = { adapter, sceneRotation };
    }
  }

  setSceneHome(angles: JointAngles) {
    this.sceneHome = [...angles];
    this.setJointAngles(angles, "scene");
  }

  setJointAngles(angles: JointAngles, source: "model" | "controller" | "scene" = "model") {
    if (this.fixture) {
      const { adapter, sceneRotation } = this.fixture;
      if (source === "model") adapter.quaternion.identity();
      else adapter.quaternion.copy(sceneRotation);
    }
    this.currentAngles = [...angles] as JointAngles;
    this.joints.forEach((rotate, i) => {
      const degrees = source === "controller"
        ? this.sceneHome[i] + (angles[i] - PROCESS.robotHomeJointsDeg[i])
        : angles[i];
      rotate(MathUtils.degToRad(degrees));
    });
  }

  getJointAngles(): JointAngles {
    return [...this.currentAngles] as JointAngles;
  }

  aimWorkpiece(target: Vector3, mount: Object3D) {
    const local = mount.worldToLocal(this.target.copy(target));
    const scale = PROCESS.robotBase.scale;
    const radial = Math.hypot(local.x, local.z);
    const reach = radial - PROCESS.robotGripOffset / scale - .2055;
    const rise = local.y + PROCESS.robotGripDrop / scale - .29;
    const upper = .27;
    const forearm = Math.hypot(.302, .07);
    const bend = Math.acos(clamp((reach ** 2 + rise ** 2 - upper ** 2 - forearm ** 2) / (2 * upper * forearm), -1, 1));
    const shoulder = Math.atan2(reach, rise) - Math.atan2(forearm * Math.sin(bend), upper + forearm * Math.cos(bend));
    const elbow = bend - Math.atan2(.302, .07);
    this.setJointAngles([
      MathUtils.radToDeg(-Math.atan2(local.z, local.x)), MathUtils.radToDeg(shoulder), MathUtils.radToDeg(elbow),
      0, MathUtils.radToDeg(-shoulder - elbow), 0,
    ]);
  }

  levelWorkpieceAngles(target: Vector3, direction: Vector3, mount: Object3D, pitch = 0): JointAngles | undefined {
    const local = mount.worldToLocal(this.target.copy(target));
    const heading = direction.clone().applyQuaternion(mount.getWorldQuaternion(new Quaternion()).invert());
    heading.y = 0;
    heading.normalize();
    const scale = PROCESS.robotBase.scale;
    // The first three joints reach J5. The remaining three orient the tool.
    const wrist = .2055 + PROCESS.robotGripOffset / scale;
    const drop = PROCESS.robotGripDrop / scale;
    const forwardOffset = wrist * Math.cos(pitch) + drop * Math.sin(pitch);
    const verticalOffset = wrist * Math.sin(pitch) - drop * Math.cos(pitch);
    const x = local.x - forwardOffset * heading.x, z = local.z - forwardOffset * heading.z;
    const rise = local.y - verticalOffset - .29;
    const reach = Math.hypot(x, z), upper = .27, forearm = Math.hypot(.302, .07);
    const cosine = (reach ** 2 + rise ** 2 - upper ** 2 - forearm ** 2) / (2 * upper * forearm);
    if (Math.abs(cosine) > 1) return;
    const bend = Math.acos(cosine);
    const j1 = -Math.atan2(z, x);
    const j2 = Math.atan2(reach, rise) - Math.atan2(forearm * Math.sin(bend), upper + forearm * Math.cos(bend));
    const j3 = bend - Math.atan2(.302, .07);
    const arm = j2 + j3, yaw = -Math.atan2(heading.z, heading.x) - j1;
    // Decompose the tool orientation into the wrist's intrinsic X–Y–X rotations.
    const rotation = new Matrix4().makeRotationY(-arm);
    const axisRotation = new Matrix4();
    rotation.multiply(axisRotation.makeRotationZ(yaw)).multiply(axisRotation.makeRotationY(-pitch));
    const m = rotation.elements;
    const j5 = -Math.acos(clamp(m[0], -1, 1));
    const s5 = Math.sin(j5);
    const j4 = Math.abs(s5) < 1e-6 ? 0 : Math.atan2(m[1] / s5, -m[2] / s5);
    const j6 = Math.abs(s5) < 1e-6 ? 0 : Math.atan2(m[4] / s5, m[8] / s5);
    return [j1, j2, j3, j4, j5, j6].map(MathUtils.radToDeg) as JointAngles;
  }

  setOpening(ratio: number) {
    this.moveJaws(MathUtils.clamp(ratio, 0, 1));
  }

  dispose() {
    this.adapterGeometry?.dispose();
    this.toolMaterial?.dispose();
  }
}

const gantryLiftMin = -.145;
const gantryLiftMax = .15;
const uvPickupJawClearance = .001;

export class Gantry {
  readonly grip: Object3D | undefined;
  readonly defaultOpening: number;
  private x = 0;
  private y = 0;
  private readonly slideX: (distance: number) => void;
  private readonly slideY: (distance: number) => void;
  private readonly moveJaws: (opening: number, offset: number) => void;
  private readonly chainMin: ReturnType<typeof morphTarget>;
  private readonly chainMax: ReturnType<typeof morphTarget>;
  private readonly hoses: ReturnType<typeof morphTarget>;
  private readonly guideGeometry?: BoxGeometry;
  private readonly jaws: Object3D[];
  private readonly jawBounds = new Box3();

  constructor(private readonly root: Object3D, bindings: Bindings, compact = false) {
    const chain = at(root, bindings, "chain");
    this.chainMin = morphTarget(chain, "horizontal_min");
    this.chainMax = morphTarget(chain, "horizontal_max");
    this.hoses = morphTarget(at(root, bindings, "hoses"), "vertical_max");

    const carriage = at(root, bindings, "x");
    const lift = at(root, bindings, "y");
    const left = at(root, bindings, "left");
    const right = at(root, bindings, "right");
    this.jaws = [left, right].filter(jaw => jaw !== undefined);
    const chassis = root.getObjectByName("Gantry_Root");
    const machine = root.getObjectByName("Machine_Axes");
    const fixed = root.getObjectByName("Fixed_Frame");
    const rail = root.getObjectByName("Y_Rail");
    const zRail = root.getObjectByName("Z_Rail");
    if (chassis && machine?.parent === chassis && fixed && rail && carriage && lift && left && right &&
        ((carriage.parent === machine && lift.parent === carriage && zRail?.parent === carriage && rail.parent === fixed) ||
         (lift.parent === machine && carriage.parent === lift && rail.parent === lift))) {
      const nativeAxes = lift.parent === carriage;
      // Keep the footprint and set the frame as high as the robot at the workbench.
      // Machine +Y runs along instance +X, machine +Z runs along instance +Y.
      const alignment = new Group();
      alignment.rotation.y = -Math.PI / 2;
      alignment.add(machine);
      const sourceBounds = new Box3().setFromObject(alignment, true);
      const sourceSize = sourceBounds.getSize(new Vector3());
      if (Math.min(sourceSize.x, sourceSize.y, sourceSize.z) <= 0) throw new Error("龙门架模型缺少有效尺寸");
      const legacyMin = new Vector3(-.36282301, .000004, -.12565102);
      const boundsMax = new Vector3(.39676499, .90, .12682809);
      const scale = boundsMax.sub(legacyMin).divide(sourceSize);
      alignment.scale.set(scale.z, scale.y, scale.x);
      alignment.position.copy(legacyMin).sub(sourceBounds.min.multiply(scale));

      // Older embedded rigs put the Y carriage and its beam on the lift.
      if (!nativeAxes) {
        machine.add(rail, carriage);
        carriage.add(lift);
      }
      // Place the midpoint between the jaw tips at the original PCB attachment point.
      let grip = lift.getObjectByName("grip_anchor");
      if (!grip) {
        grip = new Object3D();
        grip.name = "grip_anchor";
        grip.position.set(nativeAxes ? .155 : .121, .29767015, .261);
        lift.add(grip);
      }
      const gripHomeY = compact ? PROCESS.gantry.gripHomeY : .145;
      const offset = new Vector3(-.102648, gripHomeY, .0952)
        .sub(grip.getWorldPosition(new Vector3())).divide(scale);
      carriage.position.y += offset.x;
      carriage.position.x += offset.z;
      lift.position.z += offset.y;

      const railMesh = rail.getObjectByProperty("isMesh", true);
      if (!nativeAxes && railMesh instanceof Mesh) {
        const geometry = this.guideGeometry = new BoxGeometry();
        const finishes = partMaterials(rail);
        const extrusion = finishes.get("Gantry_Extrusion") ?? railMesh.material;
        const carriageFinish = finishes.get("Gantry_Carriage") ?? railMesh.material;
        const linearRail = finishes.get("Gantry_Linear_Rail") ?? railMesh.material;
        const guide = new Group();
        guide.name = "Z_Guide";
        guide.position.y = grip.position.y;
        guide.add(
          metalBlock(geometry, extrusion, [.023, 0, .48], [.052, .060, .67]),
          metalBlock(geometry, carriageFinish, [.059, 0, .514], [.054, .089, .093]),
          metalBlock(geometry, linearRail, [.053, -.021, .48], [.011, .011, .635]),
          metalBlock(geometry, linearRail, [.053, .021, .48], [.011, .011, .635]),
        );
        carriage.add(guide);
      }
      chassis.add(alignment);
      this.grip = grip;
      this.defaultOpening = 1;

      const moveCarriage = restPosition(carriage), moveLift = restPosition(lift);
      this.slideX = distance => moveCarriage(0, distance / scale.x);
      this.slideY = distance => moveLift(0, 0, distance / scale.y);
      const moveLeft = restPosition(left), moveRight = restPosition(right);
      const stroke = .0135; // Authored travel per jaw in the replacement GLB's machine coordinates.
      this.moveJaws = opening => {
        // The existing simulation and I/O use .12 for closed and .9 for open.
        const distance = (1 - clamp((opening - .12) / (.9 - .12))) * stroke;
        moveLeft(0, distance);
        moveRight(0, -distance);
      };
    } else {
      this.grip = at(root, bindings, "grip");
      this.defaultOpening = .5;
      const moveCarriage = restPosition(carriage), moveLift = restPosition(lift);
      this.slideX = distance => moveCarriage(distance);
      this.slideY = distance => moveLift(0, distance);
      const moveLeft = restPosition(left), moveRight = restPosition(right);
      this.moveJaws = (opening, offset) => {
        const travel = offset + (opening - .5) * .012;
        moveLeft(-travel);
        moveRight(travel);
      };
    }
  }

  setX(meters: number, calibrated = false) {
    const x = MathUtils.clamp(meters, calibrated ? -0.18 : -0.12, 0.22);
    if (x === this.x) return false;
    this.x = x;
    this.slideX(x);
    this.chainMin(MathUtils.clamp(-x / 0.12, 0, 1));
    this.chainMax(Math.max(0, x / 0.22));
    return true;
  }

  setY(meters: number, belt?: Box3) {
    const y = MathUtils.clamp(belt ? this.fitTravelOverBelt(meters, belt) : meters, gantryLiftMin, gantryLiftMax);
    if (y === this.y) return false;
    this.y = y;
    this.slideY(y);
    this.hoses(Math.max(0, y / 0.15));
    return true;
  }

  private fitTravelOverBelt(meters: number, belt: Box3) {
    const bounds = this.jawBounds.makeEmpty();
    for (const jaw of this.jaws) {
      jaw.updateWorldMatrix(true, false);
      bounds.expandByObject(jaw);
    }
    const verticalScale = this.root.matrixWorld.elements[5];
    if (bounds.isEmpty() || verticalScale <= 0) return meters;

    const distance = Math.hypot(
      Math.max(0, belt.min.x - bounds.max.x, bounds.min.x - belt.max.x),
      Math.max(0, belt.min.z - bounds.max.z, bounds.min.z - belt.max.z),
    );
    const jawWidth = Math.max(bounds.max.x - bounds.min.x, bounds.max.z - bounds.min.z);
    const influence = 1 - MathUtils.smoothstep(distance, 0, jawWidth);
    if (influence === 0) return meters;

    // Fit the full stroke to the belt at the pickup end and blend back to normal travel beyond the jaws' reach.
    const clearY = this.y + (belt.max.y + uvPickupJawClearance - bounds.min.y) / verticalScale;
    const lower = MathUtils.clamp(clearY, gantryLiftMin, gantryLiftMax);
    const travel = MathUtils.inverseLerp(gantryLiftMax, gantryLiftMin, meters);
    return MathUtils.lerp(meters, MathUtils.lerp(gantryLiftMax, lower, travel), influence);
  }

  setOpening(ratio: number, offset = 0) {
    this.moveJaws(MathUtils.clamp(ratio, 0, 1), offset);
  }

  dispose() {
    this.guideGeometry?.dispose();
  }
}

function cameraBeamTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 4;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const gradient = ctx.createLinearGradient(0, 0, 0, canvas.height);
    gradient.addColorStop(0.0, "rgba(255, 244, 196, 0.72)");
    gradient.addColorStop(0.18, "rgba(255, 224, 130, 0.42)");
    gradient.addColorStop(0.65, "rgba(253, 210, 96, 0.16)");
    gradient.addColorStop(1.0, "rgba(253, 210, 96, 0.0)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

export class VisionCamera {
  private flashNode: Object3D | undefined;
  private readonly flash = new Mesh(new SphereGeometry(.018, 16, 10),
    new MeshBasicMaterial({ color: "#fff7d6", toneMapped: false }));
  private readonly ring = new Mesh(new TorusGeometry(.032, .0065, 10, 24),
    new MeshBasicMaterial({ color: "#fde08a", toneMapped: false }));
  private readonly beamTexture = cameraBeamTexture();
  private readonly beam = new Mesh(new CylinderGeometry(.028, .22, .56, 24, 1, true),
    new MeshBasicMaterial({
      map: this.beamTexture,
      transparent: true,
      opacity: .72,
      side: DoubleSide,
      depthWrite: false,
      toneMapped: false,
    }));
  private readonly spot = new SpotLight("#ffe6a3", 0, 1.45, Math.PI / 4, .55, 1.3);
  private readonly fill = new PointLight("#ffdf85", 0, .95, 1.6);
  private readonly glbMaterials: MeshStandardMaterial[] = [];

  constructor(root: Object3D, bindings: Bindings) {
    this.flashNode = at(root, bindings, "capture");
    if (this.flashNode) {
      this.flashNode.traverse(child => {
        if (!(child instanceof Mesh)) return;
        const brighten = (material: Material) => {
          if (!(material instanceof MeshStandardMaterial)) return material;
          const copy = material.clone();
          copy.color.set("#fff2c6");
          copy.emissive.set("#fbbf24");
          copy.emissiveIntensity = 3.2;
          copy.transparent = true;
          copy.opacity = .88;
          this.glbMaterials.push(copy);
          return copy;
        };
        child.material = Array.isArray(child.material)
          ? child.material.map(brighten)
          : brighten(child.material);
      });
      this.flash.scale.set(1.2, .48, 1.2);
      this.flash.position.y = -.004;
      this.ring.rotation.x = Math.PI / 2;
      this.ring.position.y = -.006;
      this.beam.position.y = -.288;
      this.beam.renderOrder = 2;
      this.spot.position.y = -.012;
      this.spot.target.position.set(0, -.60, 0);
      this.fill.position.y = -.035;
      this.flashNode.add(this.flash, this.ring, this.beam, this.spot, this.spot.target, this.fill);
    }
    this.setFlash(false);
  }

  getLensCenter(target: Vector3) {
    return this.flashNode?.getWorldPosition(target);
  }

  setFlash(active: boolean) {
    if (this.flashNode) this.flashNode.visible = active;
    this.spot.intensity = active ? 3.8 : 0;
    this.fill.intensity = active ? 1.35 : 0;
  }

  dispose() {
    this.flash.geometry.dispose();
    this.flash.material.dispose();
    this.ring.geometry.dispose();
    this.ring.material.dispose();
    this.beam.geometry.dispose();
    this.beam.material.dispose();
    this.beamTexture.dispose();
    for (const material of this.glbMaterials) material.dispose();
  }
}

export class Dispenser {
  private needle: ReturnType<typeof restPosition>;
  private readonly holderMaterials: MeshStandardMaterial[] = [];
  private readonly tip = new Object3D();
  private readonly start = new Vector3();
  private readonly end = new Vector3();
  private readonly outletRay = new Raycaster(undefined, undefined, .002, .12);
  private readonly stream = new Mesh(new CylinderGeometry(.0028, .0028, 1, 8),
    new MeshStandardMaterial({ color: "#de282f", emissive: "#d22530", emissiveIntensity: .5, roughness: .38 }));

  constructor(private readonly root: Object3D, bindings: Bindings) {
    const syringe = at(root, bindings, "syringe");
    this.needle = restPosition(syringe);
    root.getObjectByName("holder")?.traverse(part => {
      if (!(part instanceof Mesh)) return;
      const mark = (material: Material) => {
        if (!(material instanceof MeshStandardMaterial)) return material;
        const local = material.clone();
        this.holderMaterials.push(local);
        return local;
      };
      part.material = Array.isArray(part.material) ? part.material.map(mark) : mark(part.material);
    });
    const nozzle = syringe?.getObjectByName(bindings.needle ?? "needle");
    if (nozzle) {
      const bounds = new Box3().setFromObject(nozzle, true);
      const outlet = new Box3();
      const point = new Vector3();
      nozzle.traverse(part => {
        if (!(part instanceof Mesh)) return;
        const vertices = part.geometry.getAttribute("position");
        for (let i = 0; i < vertices.count; i++) {
          part.getVertexPosition(i, point).applyMatrix4(part.matrixWorld);
          if (point.y <= bounds.min.y + .0015) outlet.expandByPoint(point);
        }
      });
      (outlet.isEmpty() ? bounds : outlet).getCenter(point);
      point.y = bounds.min.y;
      this.tip.position.copy(nozzle.worldToLocal(point));
      nozzle.add(this.tip);
    }
    this.stream.name = "红色固化胶";
    this.stream.visible = false;
    root.add(this.stream);
  }

  setDispensing(active: boolean) {
    this.setNeedleExtension(active ? 1 : 0);
  }

  setHolderClosed(closed: boolean) {
    for (const material of this.holderMaterials) {
      material.emissive.setHex(closed ? 0x27a765 : 0);
      material.emissiveIntensity = closed ? .6 : 1;
    }
  }

  setNeedleExtension(ratio: number) {
    this.needle(0, -PROCESS.glue.needleStroke * ratio);
  }

  getOutlet(target: Vector3) {
    return this.tip.parent ? this.tip.getWorldPosition(target) : undefined;
  }

  setRecordedResinSurface(surface: Object3D | null) {
    if (!surface || !this.getOutlet(this.outletRay.ray.origin)) {
      this.setResinEndpoint(null);
      return;
    }
    this.outletRay.ray.direction.set(0, -1, 0).transformDirection(this.root.matrixWorld);
    surface.updateWorldMatrix(true, true);
    const [hit] = this.outletRay.intersectObject(surface, true);
    this.setResinEndpoint(hit?.point ?? null);
  }

  setResinEndpoint(point: Vector3 | null) {
    this.stream.visible = false;
    if (!point || !this.tip.parent) return;
    this.root.worldToLocal(this.tip.getWorldPosition(this.start));
    this.root.worldToLocal(this.end.copy(point));
    this.stream.position.addVectors(this.start, this.end).multiplyScalar(.5);
    this.end.sub(this.start);
    const length = this.end.length();
    if (length < .002 || length > .12) return;
    this.stream.scale.y = length;
    this.stream.quaternion.setFromUnitVectors(Y, this.end.divideScalar(length));
    this.stream.visible = true;
  }

  dispose() {
    this.stream.geometry.dispose();
    this.stream.material.dispose();
    for (const material of this.holderMaterials) material.dispose();
  }
}

const beltTreadCache = new Map<string, { color: HTMLCanvasElement; bump: HTMLCanvasElement }>();

function getBeltTreadCanvases(ultraviolet: boolean, reversed = false) {
  const cacheKey = `${ultraviolet ? "uv" : "belt"}:${reversed ? "rev" : "fwd"}`;
  const cached = beltTreadCache.get(cacheKey);
  if (cached) return cached;
  const width = ultraviolet ? 512 : 128;
  const height = ultraviolet ? 128 : 512;
  const color = document.createElement("canvas");
  const bump = document.createElement("canvas");
  color.width = bump.width = width;
  color.height = bump.height = height;
  const ctx = color.getContext("2d");
  const btx = bump.getContext("2d");
  if (ctx && btx) {
    // Matte ESD rubber conveyor belt with subtle directional chevrons (distinct from metallic T-slots).
    ctx.fillStyle = "#192026";
    ctx.fillRect(0, 0, width, height);
    btx.fillStyle = "#707070";
    btx.fillRect(0, 0, width, height);

    const span = ultraviolet ? width : height;
    const cross = ultraviolet ? height : width;
    const ribs = 28;
    const step = span / ribs;
    const margin = Math.round(cross * 0.11);
    const center = cross * 0.5;
    const armHalf = center - margin;
    const chevronSkew = Math.min(step * 0.42, armHalf * 0.28) * (reversed ? -1 : 1);
    const dir = reversed ? -1 : 1;

    // Subtle matte center wear zone & quiet side guide borders.
    ctx.fillStyle = "#1d252c";
    if (ultraviolet) ctx.fillRect(0, margin, span, cross - margin * 2);
    else ctx.fillRect(margin, 0, cross - margin * 2, span);

    for (let i = 0; i < ribs; i++) {
      const base = i * step;
      const drawChevron = (target: CanvasRenderingContext2D, stroke: string, lineWidth: number, offset: number) => {
        target.strokeStyle = stroke;
        target.lineWidth = lineWidth;
        target.lineCap = "round";
        target.lineJoin = "round";
        target.beginPath();
        if (ultraviolet) {
          const tip = base + offset;
          target.moveTo(tip + chevronSkew, margin);
          target.lineTo(tip, center);
          target.lineTo(tip + chevronSkew, cross - margin);
        } else {
          const tip = base + offset;
          target.moveTo(margin, tip + chevronSkew);
          target.lineTo(center, tip);
          target.lineTo(cross - margin, tip + chevronSkew);
        }
        target.stroke();
      };

      // Low-contrast soft rubber chevron grip + delicate edge alignment ticks.
      const centerOffset = step * 0.5;
      drawChevron(ctx, "#12171c", 2.2, centerOffset - 1.7 * dir);
      drawChevron(ctx, "#2a3541", 2.8, centerOffset);
      drawChevron(ctx, "#384654", 1.1, centerOffset + 0.6 * dir);

      drawChevron(btx, "#383838", 2.2, centerOffset - 1.7 * dir);
      drawChevron(btx, "#c8c8c8", 2.6, centerOffset);

      // Quiet margin ticks that help reveal belt motion without harsh stripes.
      ctx.fillStyle = "#34414f";
      if (ultraviolet) {
        ctx.fillRect(base + 2, 2, 5, 3);
        ctx.fillRect(base + 2, cross - 5, 5, 3);
      } else {
        ctx.fillRect(2, base + 2, 3, 5);
        ctx.fillRect(cross - 5, base + 2, 3, 5);
      }
    }
  }
  const entry = { color, bump };
  beltTreadCache.set(cacheKey, entry);
  return entry;
}

export class Conveyor {
  private textures: { tex: Texture; baseX: number; baseY: number }[] = [];
  private treadTextures: { map: CanvasTexture; bump: CanvasTexture }[] = [];
  private reversed = false;
  private materials: MeshStandardMaterial[] = [];
  private emitters: MeshStandardMaterial[] = [];
  private readonly ownedGeometries: BufferGeometry[] = [];
  private readonly beltSurface: Vector3 | undefined;
  private readonly beltBox: Box3 | undefined;
  private infraredLocalX: number | undefined;
  private readonly lampCenter: Vector3 | undefined;
  private readonly lampHousingEnd: number | undefined;
  private light: PointLight | undefined;
  private left: ReturnType<typeof restRotation>;
  private right: ReturnType<typeof restRotation>;
  private sensor: Group | undefined;
  private sensorLamp: MeshStandardMaterial | undefined;
  private sensorGlow: Group | undefined;
  private sensorLight: PointLight | undefined;
  private readonly localProbe = new Vector3();
  private readonly scaleProbe = new Vector3();
  private readonly parentRotation = new Quaternion();

  constructor(private readonly root: Object3D, bindings: Bindings, private readonly ultraviolet: boolean, driven: boolean, levelBelt = false) {
    this.left = restRotation(bindings.left ? at(root, bindings, "left") : undefined, Y);
    this.right = restRotation(bindings.right ? at(root, bindings, "right") : undefined, Y);
    const surface = at(root, bindings, "surface") ?? at(root, bindings, "belt");
    if (levelBelt && surface) this.levelWorkingSurface(surface);
    if (surface) {
      const bounds = new Box3().setFromObject(surface, true);
      if (!bounds.isEmpty()) {
        const minLocal = root.worldToLocal(bounds.min.clone());
        const maxLocal = root.worldToLocal(bounds.max.clone());
        this.beltBox = new Box3().setFromPoints([minLocal, maxLocal]);
        const center = bounds.getCenter(new Vector3());
        center.y = bounds.max.y;
        this.beltSurface = root.worldToLocal(center);
        this.infraredLocalX = MathUtils.lerp(this.beltBox.min.x, this.beltBox.max.x, ultraviolet ? .231 : .233);
      }
    }
    const { color: colorCanvas, bump: bumpCanvas } = getBeltTreadCanvases(ultraviolet);
    surface?.traverse(child => {
      if (!(child instanceof Mesh)) return;
      const clone = (material: MeshStandardMaterial) => {
        const copy = material.clone();
        if (copy.map) {
          const baseMap = copy.map;
          const treadMap = new CanvasTexture(colorCanvas);
          treadMap.colorSpace = SRGBColorSpace;
          treadMap.wrapS = treadMap.wrapT = RepeatWrapping;
          treadMap.repeat.copy(baseMap.repeat);
          treadMap.offset.copy(baseMap.offset);
          treadMap.anisotropy = 4;
          const treadBump = new CanvasTexture(bumpCanvas);
          treadBump.wrapS = treadBump.wrapT = RepeatWrapping;
          treadBump.repeat.copy(baseMap.repeat);
          treadBump.offset.copy(baseMap.offset);
          treadBump.anisotropy = 4;
          copy.color.set("#ffffff");
          copy.map = treadMap;
          copy.bumpMap = treadBump;
          copy.bumpScale = 0.0035;
          copy.roughnessMap = null;
          copy.roughness = 0.84;
          copy.metalness = 0.02;
          this.textures.push(
            { tex: treadMap, baseX: baseMap.offset.x, baseY: baseMap.offset.y },
            { tex: treadBump, baseX: baseMap.offset.x, baseY: baseMap.offset.y },
          );
          this.treadTextures.push({ map: treadMap, bump: treadBump });
        } else {
          for (const key of ["normalMap", "roughnessMap"] as const) {
            const texture = copy[key]?.clone();
            if (texture) {
              texture.wrapS = texture.wrapT = RepeatWrapping;
              copy[key] = texture;
              this.textures.push({ tex: texture, baseX: texture.offset.x, baseY: texture.offset.y });
            }
          }
        }
        this.materials.push(copy);
        return copy;
      };
      child.material = Array.isArray(child.material) ? child.material.map(clone) : clone(child.material);
    });
    if (driven && surface) this.addInfrared(root, surface);

    const housing = root.getObjectByName(bindings.housing ?? "uv_lamp_housing");
    const lamp = at(root, bindings, "lamp");
    if (ultraviolet && levelBelt && housing instanceof Mesh && lamp && housing.parent === lamp.parent) {
      this.positionLampHead(housing, lamp);
    }
    if (housing) {
      const bounds = new Box3().setFromObject(housing, true);
      if (!bounds.isEmpty()) this.lampHousingEnd = bounds.applyMatrix4(root.matrixWorld.clone().invert()).max.x;
    }
    if (lamp) {
      lamp.traverse(child => {
        if (!(child instanceof Mesh)) return;
        const make = (material: MeshStandardMaterial) => {
          const copy = material.clone();
          copy.emissive = new Color("#9676ff");
          copy.side = DoubleSide;
          this.emitters.push(copy);
          return copy;
        };
        child.material = Array.isArray(child.material) ? child.material.map(make) : make(child.material);
      });
      this.light = new PointLight("#9f78ff", 0, 0.7, 2);
      const center = new Box3().setFromObject(lamp, true).getCenter(new Vector3());
      this.lampCenter = root.worldToLocal(center.clone());
      center.y -= .035;
      this.light.position.copy(lamp.worldToLocal(center));
      lamp.add(this.light);
      this.setActive(false);
    }
  }

  private positionLampHead(housing: Mesh, emitter: Object3D) {
    const source: BufferGeometry = housing.geometry;
    const position = source.getAttribute("position");
    const index = source.getIndex();
    const standFaces: number[] = [];
    const headFaces: number[] = [];
    const center = new Vector3();
    const point = new Vector3();
    // Split the scanned housing at the upper mounting seam to keep both uprights fixed.
    for (let i = 0; i < (index?.count ?? position.count); i += 3) {
      const a = index?.getX(i) ?? i;
      const b = index?.getX(i + 1) ?? i + 1;
      const c = index?.getX(i + 2) ?? i + 2;
      center.fromBufferAttribute(position, a).add(point.fromBufferAttribute(position, b))
        .add(point.fromBufferAttribute(position, c)).divideScalar(3);
      const onHead = center.y >= .22 && (center.x > .22 ||
        (center.x > .201 && center.z > -.108 && center.z < .112));
      (onHead ? headFaces : standFaces).push(a, b, c);
    }
    if (!headFaces.length || !standFaces.length) return;

    const extract = (vertices: number[]) => {
      const part = new BufferGeometry();
      const remap = new Map<number, number>();
      part.setIndex(vertices.map(vertex => {
        const mapped = remap.get(vertex);
        if (mapped !== undefined) return mapped;
        const next = remap.size;
        remap.set(vertex, next);
        return next;
      }));
      for (const [name, attribute] of Object.entries(source.attributes)) {
        const values = new Float32Array(remap.size * attribute.itemSize);
        remap.forEach((i, vertex) => {
          for (let component = 0; component < attribute.itemSize; component++) {
            values[i * attribute.itemSize + component] = attribute.getComponent(vertex, component);
          }
        });
        part.setAttribute(name, new Float32BufferAttribute(values, attribute.itemSize));
      }
      return part;
    };
    housing.geometry = extract(standFaces);
    const head = new Mesh(extract(headFaces), housing.material);
    head.name = "uv_lamp_head";
    head.castShadow = housing.castShadow;
    head.receiveShadow = housing.receiveShadow;
    head.position.set(-.12, 0, .055);
    housing.add(head);
    emitter.position.add(head.position);
    this.ownedGeometries.push(housing.geometry, head.geometry);
  }

  getBeltPoint(longitudinal: number, target: Vector3) {
    if (!this.beltSurface) return;
    target.copy(this.beltSurface);
    target.x = longitudinal;
    return this.root.localToWorld(target);
  }

  getBeltBounds(target: Box3) {
    if (!this.beltBox) return;
    this.root.updateWorldMatrix(true, false);
    return target.copy(this.beltBox).applyMatrix4(this.root.matrixWorld);
  }

  alignWorkpiece(pcbGroup: Object3D) {
    if (!this.beltSurface || !pcbGroup.parent) return;
    this.root.getWorldQuaternion(pcbGroup.quaternion);
    pcbGroup.quaternion.premultiply(pcbGroup.parent.getWorldQuaternion(this.parentRotation).invert());
    if (this.ultraviolet) pcbGroup.rotateY(UV_BOARD_YAW);
  }

  seatWorkpiece(pcbGroup: Object3D, undersideOffset: number) {
    const { beltBox, beltSurface } = this;
    const parent = pcbGroup.parent;
    if (!beltBox || !beltSurface || !parent) return false;

    const underside = this.root.worldToLocal(pcbGroup.localToWorld(this.localProbe.set(0, -undersideOffset, 0)));
    const rise = beltSurface.y - underside.y;
    const verticalScale = this.scaleProbe.setFromMatrixColumn(this.root.matrixWorld, 1).length();
    if (Math.abs(rise) * verticalScale > .020 + 1e-9 ||
        underside.x < beltBox.min.x || underside.x > beltBox.max.x ||
        underside.z < beltBox.min.z || underside.z > beltBox.max.z) return false;

    const longitudinal = this.root.worldToLocal(pcbGroup.getWorldPosition(this.localProbe)).x;
    const surfacePoint = this.root.localToWorld(this.localProbe.copy(beltSurface).setX(longitudinal));
    this.alignWorkpiece(pcbGroup);
    pcbGroup.position.copy(parent.worldToLocal(surfacePoint)).add(
      this.localProbe.set(0, undersideOffset * pcbGroup.scale.y, 0).applyQuaternion(pcbGroup.quaternion));
    return true;
  }

  advanceSeatedWorkpieces(boards: readonly Object3D[], meters: number, reverse: boolean) {
    const { beltBox, infraredLocalX } = this;
    if (!boards.length || !beltBox || infraredLocalX === undefined) return false;

    this.root.updateWorldMatrix(true, false);
    const axisScale = this.scaleProbe.setFromMatrixColumn(this.root.matrixWorld, 0).length();
    const margin = PROCESS.workpieceSize[0] * .56 / axisScale;
    const maxX = beltBox.max.x - margin;
    const stop = reverse ? maxX : Math.min(infraredLocalX, maxX);
    const direction = reverse ? 1 : -1;
    const centers = boards.map(board => this.root.worldToLocal(board.getWorldPosition(new Vector3())));
    // Stop the group together at the first board's limit so their spacing is preserved.
    const available = Math.min(...centers.map(center => direction * (stop - center.x)));
    const travel = direction * Math.min(meters / axisScale, Math.max(0, available));
    if (travel === 0) return false;

    boards.forEach((board, index) => {
      const center = centers[index];
      center.x += travel;
      const position = this.root.localToWorld(center);
      board.position.copy(board.parent ? board.parent.worldToLocal(position) : position);
    });
    return true;
  }

  getQueuedInfeedPoint(index: number, boardLength: number, target: Vector3) {
    if (!this.beltBox || this.infraredLocalX === undefined) return;
    this.root.updateWorldMatrix(true, false);
    const scale = this.scaleProbe.setFromMatrixColumn(this.root.matrixWorld, 0).length();
    const x = this.infraredLocalX + index * (boardLength + .015) / scale;
    if (x + boardLength / (2 * scale) > this.beltBox.max.x) return;
    return this.getBeltPoint(x, target);
  }

  getLampCenter(target: Vector3) {
    return this.lampCenter ? this.root.localToWorld(target.copy(this.lampCenter)) : undefined;
  }

  getUvLoadingPoint(boardRadius: number, target: Vector3) {
    if (!this.beltBox || this.lampHousingEnd === undefined) return;
    this.root.updateWorldMatrix(true, false);
    const scale = this.scaleProbe.setFromMatrixColumn(this.root.matrixWorld, 0).length();
    const outsideHood = this.lampHousingEnd + (boardRadius + .012) / scale;
    const beltEnd = this.beltBox.max.x - .01 / scale;
    if (outsideHood > beltEnd) return;
    return this.getBeltPoint(outsideHood, target);
  }

  private levelWorkingSurface(surface: Object3D) {
    const height = new Box3().setFromObject(surface, true).max.y;
    const point = new Vector3();
    surface.traverse(part => {
      if (!(part instanceof Mesh)) return;
      const plane = part.worldToLocal(point.set(0, height, 0)).y;
      const source = part.geometry.getAttribute("position");
      const coords = new Float32BufferAttribute(new Float32Array(source.count * 3), 3);
      let leveled = false;
      for (let i = 0; i < source.count; i++) {
        const y = source.getY(i);
        // Level the shallow relief on the belt's top run and keep the rollers curved.
        const level = y > plane - .0018 && y < plane - .000002;
        coords.setXYZ(i, source.getX(i), level ? plane : y, source.getZ(i));
        leveled ||= level;
      }
      if (leveled) {
        const geometry = part.geometry.clone();
        geometry.setAttribute("position", coords);
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
        part.geometry = geometry;
        this.ownedGeometries.push(geometry);
      }
    });
  }

  private addInfrared(root: Object3D, surface: Object3D) {
    const bounds = new Box3().setFromObject(surface);
    if (bounds.isEmpty()) return;
    const sensor = new Group();
    sensor.name = this.ultraviolet ? "UV 红外检测点" : "红外检测点";
    this.sensor = sensor;
    const lamp = new MeshStandardMaterial({ color: "#eab308", emissive: "#ffbf00", roughness: .30, metalness: .10 });
    this.sensorLamp = lamp;

    // Anchor the indicator directly onto the built-in yellow photoelectric sensor on conveyor_frame.
    root.updateMatrixWorld(true);
    const frame = root.getObjectByName("conveyor_frame");
    let topPos: Vector3;
    let facePos: Vector3;
    if (frame) {
      const topLocal = this.ultraviolet
        ? new Vector3(-0.374, 0.097, 0.146)
        : new Vector3(-0.330, 0.126, 0.132);
      const faceLocal = this.ultraviolet
        ? new Vector3(-0.374, 0.072, 0.118)
        : new Vector3(-0.330, 0.100, 0.110);
      topPos = root.worldToLocal(frame.localToWorld(topLocal));
      facePos = root.worldToLocal(frame.localToWorld(faceLocal));
    } else {
      const x = MathUtils.lerp(bounds.min.x, bounds.max.x, this.ultraviolet ? .231 : .233);
      topPos = root.worldToLocal(new Vector3(x, bounds.max.y + .022, bounds.max.z));
      facePos = root.worldToLocal(new Vector3(x, bounds.max.y + .008, bounds.max.z - .015));
    }
    this.infraredLocalX = topPos.x;

    const topLed = new Mesh(new SphereGeometry(.010, 12, 8), lamp);
    topLed.name = "红外传感器灯罩";
    topLed.position.copy(topPos).add(new Vector3(0, this.ultraviolet ? .005 : .016, 0));
    const faceLed = new Mesh(new SphereGeometry(.007, 10, 8), lamp);
    faceLed.position.copy(facePos);

    const haloMat = new MeshBasicMaterial({
      color: "#ffe066", transparent: true, opacity: .55, depthWrite: false, toneMapped: false,
    });
    const glow = new Group();
    glow.name = "红外到料指示灯";
    const topHalo = new Mesh(new SphereGeometry(.020, 14, 10), haloMat);
    topHalo.position.copy(topLed.position);
    const faceHalo = new Mesh(new SphereGeometry(.015, 12, 8), haloMat);
    faceHalo.position.copy(faceLed.position);
    glow.add(topHalo, faceHalo);
    if (!this.ultraviolet) {
      const core = new MeshBasicMaterial({ color: "#fff2a4", toneMapped: false });
      const cap = new Mesh(new SphereGeometry(.011, 14, 10), core);
      cap.position.copy(topLed.position).y += .003;
      glow.add(cap);
    }
    this.sensorGlow = glow;

    const light = new PointLight("#ffc833", 0, .38, 2);
    light.position.copy(topLed.position).add(new Vector3(0, .022, -.01));
    this.sensorLight = light;

    sensor.add(topLed, faceLed, glow, light);
    root.add(sensor);
    this.setInfrared(false);
  }

  get infraredStopX() {
    return this.infraredLocalX;
  }

  alignInfraredTo(world: Vector3) {
    if (!this.beltBox || this.infraredLocalX === undefined) return;
    const scale = Math.max(.01, this.scaleProbe.setFromMatrixColumn(this.root.matrixWorld, 0).length());
    const margin = PROCESS.workpieceSize[0] * .56 / scale;
    const x = clamp(this.root.worldToLocal(this.localProbe.copy(world)).x, this.beltBox.min.x + margin, this.beltBox.max.x - margin);
    if (this.sensor) this.sensor.position.x += x - this.infraredLocalX;
    this.infraredLocalX = x;
  }

  setInfrared(detected: boolean) {
    if (this.sensorLamp) this.sensorLamp.emissiveIntensity = detected ? 3.8 : .12;
    if (this.sensorGlow) this.sensorGlow.visible = detected;
    if (this.sensorLight) this.sensorLight.intensity = detected ? .72 : 0;
  }

  setDirection(reversed: boolean) {
    if (this.reversed === reversed) return false;
    this.reversed = reversed;
    const { color, bump } = getBeltTreadCanvases(this.ultraviolet, reversed);
    for (const { map, bump: bumpTex } of this.treadTextures) {
      map.image = color;
      map.needsUpdate = true;
      bumpTex.image = bump;
      bumpTex.needsUpdate = true;
    }
    return true;
  }

  setTravel(meters: number) {
    const amount = -meters / 2.345;
    for (const { tex, baseX, baseY } of this.textures) {
      if (this.ultraviolet) tex.offset.x = baseX + amount;
      else tex.offset.y = baseY + amount;
    }
  }

  advanceWorkpiece(pcbGroup: Object3D, meters: number, reverse = false) {
    const box = this.beltBox;
    const parent = pcbGroup.parent;
    if (!box || !parent) return { travel: 0, atSensor: false };
    this.root.updateMatrixWorld(true);
    pcbGroup.getWorldPosition(this.localProbe);
    this.root.worldToLocal(this.localProbe);
    const axisXScale = Math.max(0.01, this.scaleProbe.setFromMatrixColumn(this.root.matrixWorld, 0).length());
    const boardLength = this.ultraviolet ? PROCESS.workpieceSize[0] : PROCESS.workpieceSize[2];
    const marginX = (boardLength * 0.56) / axisXScale;
    const onBelt =
      this.localProbe.y >= box.max.y - 0.04 &&
      this.localProbe.y <= box.max.y + 0.06 &&
      this.localProbe.x >= box.min.x - 0.04 &&
      this.localProbe.x <= box.max.x + 0.04 &&
      this.localProbe.z >= box.min.z - 0.06 &&
      this.localProbe.z <= box.max.z + 0.06;
    if (!onBelt) return { travel: 0, atSensor: false };

    // Keep the PCB centered laterally on the conveyor track.
    if (this.beltSurface) this.localProbe.z = this.beltSurface.z;

    const minX = box.min.x + marginX;
    const maxX = box.max.x - marginX;
    if (maxX <= minX || this.infraredLocalX === undefined) return { travel: 0, atSensor: false };
    // At the UV loading end the PCB may extend over the roller while its center is supported.
    const loading = this.ultraviolet && this.localProbe.x > maxX && this.localProbe.x <= box.max.x;
    const previous = loading ? this.localProbe.x : clamp(this.localProbe.x, minX, maxX);
    const stop = reverse ? Math.max(previous, maxX) : clamp(this.infraredLocalX, minX, maxX);
    const remaining = stop - previous;
    const travel = Math.sign(remaining) * Math.min(meters / axisXScale, Math.abs(remaining));
    const atStop = Math.abs(remaining - travel) < 1e-6;
    this.localProbe.x = atStop ? stop : previous + travel;
    this.root.localToWorld(this.localProbe);
    parent.worldToLocal(this.localProbe);
    pcbGroup.position.copy(this.localProbe);
    return { travel: travel * axisXScale, atSensor: !reverse && atStop };
  }

  setGuideOpening(ratio: number) {
    this.left(-ratio * Math.PI / 6);
    this.right(ratio * Math.PI / 6);
  }

  setActive(active: boolean) {
    for (const material of this.emitters) material.emissiveIntensity = active ? 2.6 : 0;
    if (this.light) this.light.intensity = active ? 0.52 : 0;
  }

  dispose() {
    for (const resource of [...this.textures.map(entry => entry.tex), ...this.materials, ...this.emitters, ...this.ownedGeometries]) resource.dispose();
    const sensorMaterials = new Set<Material>();
    this.sensor?.traverse(object => {
      if (!(object instanceof Mesh)) return;
      object.geometry.dispose();
      sensorMaterials.add(object.material);
    });
    for (const material of sensorMaterials) material.dispose();
  }
}

