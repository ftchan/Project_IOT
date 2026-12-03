import { Box3, CylinderGeometry, DynamicDrawUsage, Group, InstancedMesh, MeshStandardMaterial, Object3D, Quaternion, Raycaster, Sphere, Vector3 } from "three";
import { clamp, PROCESS } from "../sim/types";

const up = new Vector3(0, 1, 0);
const radius = .0021;
const profiles = new WeakMap<Group, Vector3[][]>();
// PCB-local footprint of the green capacitor in the source and monitor GLBs.
const capacitorBase = { x: -.046, z: .007, radius: .016 };

export class Board {
  readonly shape = new Group();
  readonly footprint: Vector3;
  private readonly body = new Group();
  private readonly surfaceCeiling: number;
  private readonly glueMaterial = new MeshStandardMaterial({ color: "#f23d46", roughness: .24, emissive: "#ce2530", emissiveIntensity: .24 });
  private readonly bead = new CylinderGeometry(radius, radius, 1, 8);
  private strands?: { start: Vector3; end: Vector3; rotation: Quaternion; length: number }[][];
  private coating?: InstancedMesh;
  private readonly beadTransform = new Object3D();
  private lastFraction = 0;
  private lastGap = false;

  constructor(private readonly source: Group) {
    const [width, thickness] = PROCESS.workpieceSize;
    const faceUp = new Group();
    faceUp.add(source.clone(true));
    if (source.getObjectByName("PCB_Assembly")?.userData.componentFaceAxis === "+X") faceUp.rotation.z = Math.PI / 2;
    const bounds = new Box3().setFromObject(faceUp, true);
    const size = bounds.getSize(new Vector3());
    if (Math.min(size.x, size.y, size.z) <= 0) throw new Error("PCB 模型缺少有效尺寸");
    const center = bounds.getCenter(new Vector3());
    this.body.add(faceUp);
    // Keep the installed width and seating plane while preserving the GLB's proportions.
    const scale = width / size.x;
    this.footprint = new Vector3(width, thickness / 2, size.z * scale);
    this.body.scale.setScalar(scale);
    this.body.position.set(-center.x * scale, -thickness / 2 - bounds.min.y * scale, -center.z * scale);
    this.surfaceCeiling = bounds.max.y * scale + this.body.position.y + radius;
    this.shape.add(this.body);
  }

  private surfacePath() {
    const cached = profiles.get(this.source);
    if (cached) return cached;
    const { path, beadHeight } = PROCESS.glue;
    const ray = new Raycaster();
    this.shape.updateWorldMatrix(true, true);
    ray.ray.direction.set(0, -1, 0).transformDirection(this.shape.matrixWorld);
    const heightAt = (x: number, z: number, surface: Object3D) => {
      ray.ray.origin.set(x, this.surfaceCeiling, z).applyMatrix4(this.shape.matrixWorld);
      const hit = ray.intersectObject(surface, true)[0];
      return hit ? this.shape.worldToLocal(hit.point).y + radius : beadHeight;
    };

    const boardBase = this.body.getObjectByName("Capacitors") && this.body.getObjectByName("PCB_Base");
    if (boardBase) {
      const { x, z, radius: ringRadius } = capacitorBase;
      // Take the height from bare PCB beside the capacitor so the ring stays at the foot of its casing.
      const height = heightAt(x - ringRadius - .005, z, boardBase);
      const sectors = path.length - 1;
      const samples = 6;
      const profile = Array.from({ length: sectors }, (_, sector) =>
        Array.from({ length: samples + 1 }, (_, sample) => {
          const angle = 2 * Math.PI * (sector + sample / samples) / sectors;
          return new Vector3(x + ringRadius * Math.cos(angle), height, z + ringRadius * Math.sin(angle));
        }));
      profiles.set(this.source, profile);
      return profile;
    }

    const profile = path.slice(0, -1).map(([x, z], i) => {
      const [dx, dz] = [path[i + 1][0] - x, path[i + 1][1] - z];
      const steps = Math.ceil(Math.hypot(dx, dz) / .002);
      return Array.from({ length: steps + 1 }, (_, step) => {
        const px = x + dx * step / steps;
        const pz = z + dz * step / steps;
        return new Vector3(px, heightAt(px, pz, this.body), pz);
      });
    });
    profiles.set(this.source, profile);
    return profile;
  }

  coat(fraction: number, gap: boolean) {
    const progress = clamp(fraction);
    if (progress === this.lastFraction && (progress === 0 || gap === this.lastGap)) return;
    this.lastFraction = progress;
    this.lastGap = gap;
    if (!this.coating || !this.strands) {
      const bounds = new Box3();
      let count = 0;
      this.strands = this.surfacePath().map(points => points.slice(0, -1).map((start, i) => {
        const end = points[i + 1];
        const direction = end.clone().sub(start);
        const length = direction.length();
        bounds.expandByPoint(start).expandByPoint(end);
        count++;
        return { start, end, length, rotation: new Quaternion().setFromUnitVectors(up, direction.normalize()) };
      }));
      this.coating = new InstancedMesh(this.bead, this.glueMaterial, count);
      this.coating.instanceMatrix.setUsage(DynamicDrawUsage);
      this.coating.boundingBox = bounds.expandByScalar(radius);
      this.coating.boundingSphere = bounds.getBoundingSphere(new Sphere());
      this.shape.add(this.coating);
    }
    const coating = this.coating;
    let visible = 0;
    const offset = progress * this.strands.length;
    this.strands.forEach((segment, i) => {
      if (i >= offset || (gap && i === PROCESS.glue.gapSegment)) return;
      const within = clamp(offset - i) * segment.length;
      for (let j = 0; j < within; j++) {
        const { start, end, length, rotation } = segment[j];
        const amount = clamp(within - j);
        this.beadTransform.position.lerpVectors(start, end, amount / 2);
        this.beadTransform.quaternion.copy(rotation);
        this.beadTransform.scale.y = length * amount;
        this.beadTransform.updateMatrix();
        coating.setMatrixAt(visible++, this.beadTransform.matrix);
      }
    });
    coating.count = visible;
    coating.visible = visible > 0;
    coating.instanceMatrix.needsUpdate = true;
  }

  dispensePoint(fraction: number, target: Vector3) {
    const path = this.surfacePath();
    const offset = clamp(fraction) * path.length;
    const i = Math.min(Math.floor(offset), path.length - 1);
    const points = path[i];
    const within = (offset - i) * (points.length - 1);
    const j = Math.min(Math.floor(within), points.length - 2);
    return target.lerpVectors(points[j], points[j + 1], within - j);
  }

  resinPoint(fraction: number, gap: boolean, target: Vector3) {
    if (gap && Math.floor(clamp(fraction) * this.surfacePath().length) === PROCESS.glue.gapSegment) return null;
    return this.shape.localToWorld(this.dispensePoint(fraction, target));
  }

  dispose() {
    this.coating?.dispose();
    this.bead.dispose();
    this.glueMaterial.dispose();
  }
}
