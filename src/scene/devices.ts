import {
  Box3, BoxGeometry, BufferGeometry, CanvasTexture, Color, CylinderGeometry, DoubleSide, Float32BufferAttribute, Group, MathUtils, Mesh, MeshBasicMaterial, MeshStandardMaterial, Object3D, PointLight,
  Quaternion, RepeatWrapping, SphereGeometry, SpotLight, SRGBColorSpace, Texture, TorusGeometry, Vector3, type Material,
} from "three";
import { clamp, PROCESS, type JointAngles } from "../sim/types";

type Bindings = Record<string, string>;
const Y = new Vector3(0, 1, 0);
const spin = new Quaternion();
const at = (root: Object3D, bindings: Bindings, role: string) => root.getObjectByName(bindings[role] ?? "");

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
  private readonly toolMount?: { node: Object3D; authored: Quaternion; installed: Quaternion };
  private joints: Array<(radians: number) => void>;
  private left: ReturnType<typeof restPosition>;
  private right: ReturnType<typeof restPosition>;
  private readonly fingers: Group[] = [];
  private readonly toolMaterial = new MeshStandardMaterial({ color: "#545f69", metalness: .58, roughness: .4 });
  readonly workpieceGrip: Object3D | undefined;
  private readonly target = new Vector3();
  private currentAngles: JointAngles = [0, 0, 0, 0, 0, 0];

  constructor(root: Object3D, bindings: Bindings, useBoardGripper = false) {
    this.joints = Array.from({ length: 6 }, (_, i) => {
      const joint = at(root, bindings, "j" + (i + 1));
      const fallback = [[0, 0, 1], [0, 1, 0], [0, 1, 0], [1, 0, 0], [0, 1, 0], [1, 0, 0]][i];
      const axis = new Vector3().fromArray(joint?.userData.joint_axis_local ?? fallback).normalize();
      return restRotation(joint, axis);
    });
    this.left = restPosition(at(root, bindings, "left"));
    this.right = restPosition(at(root, bindings, "right"));
    const grip = root.getObjectByName(bindings.tcp ?? "Gripper_TCP");
    const tool = grip ?? at(root, bindings, "tool") ?? root;
    if (!grip) this.tcp.position.z = 0.105;
    tool.add(this.tcp);
    const mount = grip?.parent;
    const stockGripper = mount?.name === "Gripper_Base" && mount.parent === at(root, bindings, "tool") &&
      root.getObjectByName("ABB_IRB120_ROOT")?.userData.robot_model === "ABB IRB120-3/0.6" &&
      mount.userData.geometry_status === "illustrative, not measured CAD";
    if (useBoardGripper && grip && stockGripper) {
      const left = at(root, bindings, "left");
      const right = at(root, bindings, "right");
      if (left) left.visible = false;
      if (right) right.visible = false;

      const gripper = new Group();
      gripper.name = "PCB 外缘夹具";
      gripper.rotation.z = Math.PI / 2;
      gripper.scale.setScalar(1 / PROCESS.robotBase.scale);
      this.tcp.add(gripper);

      const contact = new Group();
      contact.position.set(0, -PROCESS.robotGripDrop, PROCESS.robotGripOffset);
      gripper.add(contact);
      this.workpieceGrip = contact;
      const block = (parent: Group, x: number, y: number, z: number, w: number, h: number, d: number) => {
        const part = new Mesh(new BoxGeometry(w, h, d), this.toolMaterial);
        part.position.set(x, y, z);
        part.name = "PCB 夹具";
        part.castShadow = part.receiveShadow = true;
        parent.add(part);
      };
      block(contact, 0, .054, -.087, .036, .021, .047);
      block(contact, 0, .040, -.074, .146, .014, .016);
      for (const side of [-1, 1]) {
        const finger = new Group();
        finger.position.x = side * .0831;
        block(finger, 0, .0205, -.042, .006, .046, .019);
        block(finger, 0, .04, -.058, .008, .012, .041);
        block(finger, -side * .023, .04, -.074, .052, .010, .012);
        contact.add(finger);
        this.fingers.push(finger);
      }
      // At the taught Home position the real jaws are aligned with the editor's jaw line.
      // Project that line into the Home tool's XY plane to solve only the mounting roll about +Z.
      const orientation = new Quaternion();
      const jawLine = new Vector3(1, 0, 0).applyQuaternion(gripper.getWorldQuaternion(orientation));
      this.setJointAngles(PROCESS.robotHomeJointsDeg as JointAngles);
      jawLine.applyQuaternion(gripper.getWorldQuaternion(orientation).invert());
      this.setJointAngles([0, 0, 0, 0, 0, 0]);
      const authored = mount.quaternion.clone();
      const angle = Math.hypot(jawLine.x, jawLine.y) > 1e-6 ? Math.atan2(jawLine.y, jawLine.x) : 0;
      const roll = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), angle);
      this.toolMount = { node: mount, authored, installed: authored.clone().multiply(roll) };
    }
  }

  setJointAngles(angles: JointAngles, source: "model" | "controller" = "model") {
    if (this.toolMount) {
      this.toolMount.node.quaternion.copy(source === "controller" ? this.toolMount.installed : this.toolMount.authored);
    }
    this.currentAngles = [...angles] as JointAngles;
    this.joints.forEach((rotate, i) => rotate(MathUtils.degToRad(angles[i])));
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

  setOpening(ratio: number) {
    const travel = MathUtils.clamp(ratio, 0, 1) * 0.020;
    this.left(travel);
    this.right(-travel);
    const halfWidth = PROCESS.workpieceSize[0] / 2;
    const clearance = Math.max(0, ratio - PROCESS.robotClosedOpening) * .016;
    this.fingers.forEach((finger, i) => {
      finger.position.x = (i ? 1 : -1) * (halfWidth + .0031 + clearance);
    });
  }

  dispose() {
    this.workpieceGrip?.traverse(part => { if (part instanceof Mesh) part.geometry.dispose(); });
    this.toolMaterial.dispose();
  }
}

export class Gantry {
  readonly grip: Object3D | undefined;
  private x = 0;
  private y = 0;
  private slideX: ReturnType<typeof restPosition>;
  private slideY: ReturnType<typeof restPosition>;
  private left: ReturnType<typeof restPosition>;
  private right: ReturnType<typeof restPosition>;
  private chainMin: ReturnType<typeof morphTarget>;
  private chainMax: ReturnType<typeof morphTarget>;
  private hoses: ReturnType<typeof morphTarget>;

  constructor(root: Object3D, bindings: Bindings) {
    this.grip = at(root, bindings, "grip");
    this.slideX = restPosition(at(root, bindings, "x"));
    this.slideY = restPosition(at(root, bindings, "y"));
    this.left = restPosition(at(root, bindings, "left"));
    this.right = restPosition(at(root, bindings, "right"));
    const chain = at(root, bindings, "chain");
    this.chainMin = morphTarget(chain, "horizontal_min");
    this.chainMax = morphTarget(chain, "horizontal_max");
    this.hoses = morphTarget(at(root, bindings, "hoses"), "vertical_max");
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

  setY(meters: number) {
    const y = MathUtils.clamp(meters, -0.145, 0.15);
    if (y === this.y) return false;
    this.y = y;
    this.slideY(0, y);
    this.hoses(Math.max(0, y / 0.15));
    return true;
  }

  setOpening(ratio: number, offset = 0) {
    const travel = offset + (MathUtils.clamp(ratio, 0, 1) - 0.5) * 0.012;
    this.left(-travel);
    this.right(travel);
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
  private readonly tip = new Object3D();
  private readonly start = new Vector3();
  private readonly end = new Vector3();
  private readonly stream = new Mesh(new CylinderGeometry(.0028, .0028, 1, 8),
    new MeshStandardMaterial({ color: "#de282f", emissive: "#d22530", emissiveIntensity: .5, roughness: .38 }));

  constructor(private readonly root: Object3D, bindings: Bindings) {
    const syringe = at(root, bindings, "syringe");
    this.needle = restPosition(syringe);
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

  setNeedleExtension(ratio: number) {
    this.needle(0, -PROCESS.glue.needleStroke * ratio);
  }

  getOutlet(target: Vector3) {
    return this.tip.parent ? this.tip.getWorldPosition(target) : undefined;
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
  private readonly beltGeometries: BufferGeometry[] = [];
  private readonly beltSurface: Vector3 | undefined;
  private readonly beltBox: Box3 | undefined;
  private infraredLocalX: number | undefined;
  private readonly lampCenter: Vector3 | undefined;
  private light: PointLight | undefined;
  private left: ReturnType<typeof restRotation>;
  private right: ReturnType<typeof restRotation>;
  private sensor: Group | undefined;
  private sensorLamp: MeshStandardMaterial | undefined;
  private sensorGlow: Group | undefined;
  private sensorLight: PointLight | undefined;
  private readonly localProbe = new Vector3();
  private readonly scaleProbe = new Vector3();

  constructor(private readonly root: Object3D, bindings: Bindings, private readonly ultraviolet: boolean, driven: boolean, levelBelt = false) {
    this.left = restRotation(at(root, bindings, "left"), Y);
    this.right = restRotation(at(root, bindings, "right"), Y);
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

    const lamp = at(root, bindings, "lamp");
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

  getBeltPoint(longitudinal: number, target: Vector3) {
    if (!this.beltSurface) return;
    target.copy(this.beltSurface);
    target.x = longitudinal;
    return this.root.localToWorld(target);
  }

  getLampCenter(target: Vector3) {
    return this.lampCenter ? this.root.localToWorld(target.copy(this.lampCenter)) : undefined;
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
        this.beltGeometries.push(geometry);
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
    topLed.position.copy(topPos).add(new Vector3(0, .005, 0));
    const faceLed = new Mesh(new SphereGeometry(.007, 10, 8), lamp);
    faceLed.position.copy(facePos);

    const haloMat = new MeshBasicMaterial({
      color: "#ffe066", transparent: true, opacity: .55, depthWrite: false, toneMapped: false,
    });
    const glow = new Group();
    const topHalo = new Mesh(new SphereGeometry(.020, 14, 10), haloMat);
    topHalo.position.copy(topLed.position);
    const faceHalo = new Mesh(new SphereGeometry(.015, 12, 8), haloMat);
    faceHalo.position.copy(faceLed.position);
    glow.add(topHalo, faceHalo);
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

  get lampStopX() {
    return this.lampCenter?.x;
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

  advanceWorkpiece(pcbGroup: Object3D, meters: number, stops: readonly number[] = []) {
    const box = this.beltBox;
    const parent = pcbGroup.parent;
    if (!box || !parent) return { moved: false, stopped: false, atSensor: false };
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
    if (!onBelt) return { moved: false, stopped: false, atSensor: false };

    // Keep the PCB centered laterally on the conveyor track.
    if (this.beltSurface) this.localProbe.z = this.beltSurface.z;

    const minX = box.min.x + marginX;
    const maxX = box.max.x - marginX;
    let stopped = false;
    if (maxX > minX) {
      const prevX = this.localProbe.x;
      let nextX = prevX + meters / axisXScale;
      const stepEps = 0.018 / axisXScale;
      for (const rawStop of stops) {
        const stopX = clamp(rawStop, minX, maxX);
        if (meters > 0 && prevX <= stopX + stepEps && nextX >= stopX - stepEps) {
          nextX = stopX;
          stopped = true;
          break;
        }
        if (meters < 0 && prevX >= stopX - stepEps && nextX <= stopX + stepEps) {
          nextX = stopX;
          stopped = true;
          break;
        }
      }
      if (!stopped) {
        if (meters >= 0 && nextX > maxX) {
          nextX = minX + ((nextX - maxX) % (maxX - minX));
        } else if (meters < 0 && nextX < minX) {
          nextX = maxX - ((minX - nextX) % (maxX - minX));
        }
      }
      this.localProbe.x = nextX;
    }
    const atSensor = this.infraredLocalX !== undefined &&
      Math.abs(this.localProbe.x - this.infraredLocalX) <= marginX * 1.15;
    this.root.localToWorld(this.localProbe);
    parent.worldToLocal(this.localProbe);
    pcbGroup.position.copy(this.localProbe);
    return { moved: true, stopped, atSensor };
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
    for (const resource of [...this.textures.map(entry => entry.tex), ...this.materials, ...this.emitters, ...this.beltGeometries]) resource.dispose();
    const sensorMaterials = new Set<Material>();
    this.sensor?.traverse(object => {
      if (!(object instanceof Mesh)) return;
      object.geometry.dispose();
      sensorMaterials.add(object.material);
    });
    for (const material of sensorMaterials) material.dispose();
  }
}

