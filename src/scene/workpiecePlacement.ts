import { Box3, BoxGeometry, BufferGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, Object3D, Quaternion, Raycaster, Vector3 } from "three";
import { PROCESS, type IoPointStatus, type PlcBits } from "../sim/types";

export type InspectionDecision = "ok" | "ng";

export function inspectionFromIo(plc: PlcBits | null | undefined, points?: readonly IoPointStatus[]): InspectionDecision | null {
  const { ok, ng, done } = PROCESS.visionSignals;
  if (plc && !plc[done]) return null;
  const signal = (action: string, address: string) => {
    const point = points?.find(item => item.action === action);
    return point ? (plc ? plc[point.address] ?? point.plcValue ?? point.robotValue : point.override ?? point.active) : plc?.[address];
  };
  const pass = signal("vision-ok", ok);
  const fail = signal("vision-ng", ng);
  return Boolean(pass) === Boolean(fail) ? null : pass ? "ok" : "ng";
}

export type BoardPose = {
  position: Vector3;
  rotation: Quaternion;
};
export type WasteBoardPose = BoardPose & { approachLift: number; toolPitch?: number };

const wasteDeckName = "废料托盘承托面";
const wasteDeckGeometry = new BoxGeometry();
const wasteDeckMaterial = new MeshStandardMaterial({ color: "#596979", roughness: .78, metalness: .22 });
const finishedSupportsName = "成品托盘内侧承托条";
const finishedSupportMaterial = new MeshStandardMaterial({ color: "#b39357", roughness: .78, metalness: .22 });

export function makeTrayVisual(source: Group, finished: boolean) {
  const tray = new Group().add(source.clone(true));
  const bounds = new Box3().setFromObject(tray);
  const size = bounds.getSize(new Vector3());
  const width = finished ? Math.max(size.x, size.z) : size.x;
  if (width <= 0) throw new Error("托盘模型缺少有效尺寸");
  const scale = (finished ? .44 : .30) / width;
  const center = bounds.getCenter(new Vector3());
  if (!finished && source.getObjectByName("Waste_Tray")) {
    // The bundled scan contains the walls and rim, with an open center instead of a bottom mesh.
    const deck = new Mesh(wasteDeckGeometry, wasteDeckMaterial);
    deck.name = wasteDeckName;
    deck.scale.set(size.x * .86, .012, size.z * .79);
    deck.position.set(center.x, bounds.min.y + size.y * .73, center.z);
    deck.receiveShadow = true;
    tray.add(deck);
  }
  if (finished && source.getObjectByName("Finished_Box")) {
    // The scanned rim leaves the PCB footprint open. Add the two inner bearing faces below the rim.
    const supports = new Group();
    supports.name = finishedSupportsName;
    const alongZ = size.z >= size.x;
    const thickness = .006 / scale;
    for (const side of [-1, 1]) {
      const support = new Mesh(wasteDeckGeometry, finishedSupportMaterial);
      const across = side * .052 / scale;
      support.scale.set(alongZ ? .044 / scale : size.x * .85, thickness, alongZ ? size.z * .85 : .044 / scale);
      support.position.set(center.x + (alongZ ? across : 0), bounds.min.y + .08935 / scale - thickness / 2,
        center.z + (alongZ ? 0 : across));
      support.receiveShadow = true;
      supports.add(support);
    }
    tray.add(supports);
  }
  tray.scale.setScalar(scale);
  tray.position.set(-center.x * scale, -bounds.min.y * scale, -center.z * scale);
  return tray;
}

export class BoardTrayContents<Pose extends BoardPose = BoardPose> {
  private readonly boards = new Map<string, { pose: Pose; visual: Object3D }>();

  constructor(readonly slots: readonly Pose[], private readonly label = "成品盒 PCB") {}

  get center() {
    const first = this.slots[0];
    const last = this.slots.at(-1);
    return first && last ? first.position.clone().lerp(last.position, .5) : undefined;
  }

  slotFor(key: string) {
    return this.boards.get(key)?.pose ?? this.slots[this.boards.size];
  }

  place(key: string, board: Object3D) {
    const existing = this.boards.get(key);
    if (existing) return existing.pose;
    const pose = this.slotFor(key);
    if (!pose || !board.parent) return;
    const visual = board.clone(true);
    visual.name = this.label;
    delete visual.userData.instanceId;
    visual.visible = true;
    visual.position.copy(pose.position);
    visual.quaternion.copy(pose.rotation);
    board.parent.add(visual);
    this.boards.set(key, { pose, visual });
    return pose;
  }

  setVisible(visible: boolean) {
    for (const { visual } of this.boards.values()) visual.visible = visible;
  }

  clear() {
    for (const { visual } of this.boards.values()) {
      visual.removeFromParent();
      visual.traverse(part => {
        if (part instanceof InstancedMesh) part.dispose();
      });
    }
    this.boards.clear();
  }
}

function trayBounds(tray: Object3D, surface: Object3D = tray) {
  tray.updateWorldMatrix(true, true);
  const inverse = tray.matrixWorld.clone().invert();
  const localBounds = new Box3();
  const meshBounds = new Box3();
  const transform = new Matrix4();
  surface.traverseVisible(part => {
    if (!(part instanceof Mesh)) return;
    if (!part.geometry.boundingBox) part.geometry.computeBoundingBox();
    if (part.geometry.boundingBox) {
      localBounds.union(meshBounds.copy(part.geometry.boundingBox).applyMatrix4(transform.multiplyMatrices(inverse, part.matrixWorld)));
    }
  });
  return localBounds;
}

function traySurface(tray: Object3D, bounds: Box3, surface = tray) {
  const inverse = tray.matrixWorld.clone().invert();
  const ray = new Raycaster();
  ray.ray.direction.set(0, -1, 0).transformDirection(tray.matrixWorld);
  const point = new Vector3();
  return (x: number, z: number) => {
    ray.ray.origin.copy(point.set(x, bounds.max.y + .01, z)).applyMatrix4(tray.matrixWorld);
    const hit = ray.intersectObject(surface, true)[0];
    return hit ? point.copy(hit.point).applyMatrix4(inverse).y : bounds.min.y;
  };
}

// The opening search casts all its rays along three parallel lines. Filter the
// scanned rim once instead of testing every triangle on every binary-search step.
function openingSurface(tray: Object3D, rim: Object3D, axis: "x" | "z", center: number, halfWidth: number) {
  if (!(rim instanceof Mesh) || rim.children.length || Array.isArray(rim.material) ||
      rim.raycast !== Mesh.prototype.raycast || rim.morphTargetInfluences) return rim;
  const { index, attributes: { position }, drawRange } = rim.geometry;
  if (!index || drawRange.start || drawRange.count < index.count) return rim;
  const local = tray.matrixWorld.clone().invert().multiply(rim.matrixWorld);
  const point = new Vector3();
  const across = new Float64Array(position.count);
  for (let i = 0; i < position.count; i++) {
    across[i] = point.fromBufferAttribute(position, i).applyMatrix4(local)[axis] - center;
  }
  const triangles: number[] = [];
  for (let i = 0; i < index.count; i += 3) {
    const a = index.getX(i), b = index.getX(i + 1), c = index.getX(i + 2);
    const lo = Math.min(across[a], across[b], across[c]) - 1e-8;
    const hi = Math.max(across[a], across[b], across[c]) + 1e-8;
    if ((lo <= -halfWidth && hi >= -halfWidth) || (lo <= 0 && hi >= 0) || (lo <= halfWidth && hi >= halfWidth)) {
      triangles.push(a, b, c);
    }
  }
  const geometry = new BufferGeometry().setAttribute("position", position).setIndex(triangles);
  const surface = new Mesh(geometry, rim.material);
  surface.layers.mask = rim.layers.mask;
  surface.matrixWorld.copy(rim.matrixWorld);
  return surface;
}

export function finishedBoardSlots(parent: Object3D, boardSize: Vector3, tray: Object3D): BoardPose[] {
  const supports = tray.getObjectByName(finishedSupportsName);
  const rimSurface = supports ? tray.getObjectByName("Finished_Box") ?? tray : tray;
  const bounds = trayBounds(tray, rimSurface);
  if (bounds.isEmpty()) return [];
  const size = bounds.getSize(new Vector3());
  const trayScale = tray.getWorldScale(new Vector3());
  const parentScale = parent.getWorldScale(new Vector3());
  const alongZ = size.z * trayScale.z >= size.x * trayScale.x;
  const length = alongZ ? size.z : size.x;
  const span = alongZ ? size.x : size.z;
  const acrossScale = alongZ ? trayScale.x : trayScale.z;
  const alongScale = alongZ ? trayScale.z : trayScale.x;
  const halfAcross = boardSize.z * parentScale.z / (2 * acrossScale);
  const halfAlong = boardSize.x * parentScale.x / (2 * alongScale);
  if (halfAcross >= span / 2 || halfAlong >= length / 2) return [];
  const center = bounds.getCenter(new Vector3());
  const axis = alongZ ? "x" : "z";
  const surface = supports ? openingSurface(tray, rimSurface, axis, center[axis], halfAcross) : rimSurface;
  const heightAt = traySurface(tray, bounds, surface);
  const heightAtOffset = (cross: number, along: number) =>
    heightAt(center.x + (alongZ ? cross : along), center.z + (alongZ ? along : cross));
  const heightThreshold = bounds.min.y + size.y / 2;
  const isOpen = (along: number) => [-halfAcross, 0, halfAcross].every(cross => heightAtOffset(cross, along) < heightThreshold);
  const halfLength = length / 2;
  // Find where the PCB footprint meets either end wall, allowing for an asymmetric opening.
  const openingEdge = (side: number) => {
    let open = 0;
    for (let i = 1; i <= 16; i++) {
      let closed = halfLength * i / 16;
      if (isOpen(side * closed)) {
        open = closed;
        continue;
      }
      for (let j = 0; j < 5; j++) {
        const middle = (open + closed) / 2;
        if (isOpen(side * middle)) open = middle;
        else closed = middle;
      }
      return side * open;
    }
    return side * halfLength;
  };
  const [start, end] = isOpen(0) ? [openingEdge(-1), openingEdge(1)] : [-halfLength, halfLength];
  const midpoint = (start + end) / 2;
  const openingLength = end - start;
  const separation = Math.max(openingLength / 4, halfAlong + .001 / alongScale);
  const offsets = separation + halfAlong < openingLength / 2
    ? [midpoint - separation, midpoint + separation] : [midpoint];
  const up = new Vector3(0, 1, 0);
  const rotation = tray.getWorldQuaternion(new Quaternion())
    .premultiply(parent.getWorldQuaternion(new Quaternion()).invert());
  const boardTop = up.clone().applyQuaternion(rotation).multiplyScalar(boardSize.y);
  rotation.multiply(new Quaternion().setFromAxisAngle(up, alongZ ? Math.PI / 2 : Math.PI));
  const slotPoint = (offset: number, height: number) => {
    const point = center.clone().setY(height);
    if (alongZ) point.z += offset;
    else point.x += offset;
    return parent.worldToLocal(tray.localToWorld(point));
  };
  if (supports) {
    const top = trayBounds(tray, supports).max.y;
    return offsets.map(offset => ({ position: slotPoint(offset, top).add(boardTop), rotation: rotation.clone() }));
  }
  const rim = span * .45;
  return offsets.map(offset => {
    // Search outward from the opening for the two inner lips. The outer walls are higher.
    const lips: number[] = [];
    for (const along of [-.6, -.3, 0, .3, .6]) {
      for (const side of [-1, 1]) {
        for (let i = 1; i <= 24; i++) {
          const top = heightAtOffset(side * rim * i / 24, offset + along * halfAlong);
          if (top < heightThreshold) continue;
          lips.push(top);
          break;
        }
      }
    }
    const top = lips.length ? lips.reduce((sum, height) => sum + height, 0) / lips.length : bounds.max.y;
    // The laminate's top sits at the opening height, with its thickness inside the slot.
    const position = slotPoint(offset, top).sub(boardTop);
    return { position, rotation: rotation.clone() };
  });
}

export function wasteTrayPose(parent: Object3D, boardSize: Vector3, tray: Object3D | undefined,
  accept: (pose: WasteBoardPose) => boolean): WasteBoardPose | undefined {
  if (!tray) return;
  const bounds = trayBounds(tray);
  if (bounds.isEmpty()) return;
  const deck = tray.getObjectByName(wasteDeckName);
  const floor = deck ? trayBounds(tray, deck) : bounds;
  const center = floor.getCenter(new Vector3());
  const footprint = floor.getSize(new Vector3());
  const trayScale = tray.getWorldScale(new Vector3()), parentScale = parent.getWorldScale(new Vector3());
  const halfX = boardSize.x * parentScale.x / (2 * trayScale.x);
  const halfZ = boardSize.z * parentScale.z / (2 * trayScale.z);
  const heightAt = traySurface(tray, bounds);
  const surface = heightAt(center.x, center.z);
  if (surface <= bounds.min.y + .001) return;
  const base = tray.getWorldQuaternion(new Quaternion()).premultiply(parent.getWorldQuaternion(new Quaternion()).invert());
  const vertical = new Vector3(0, 1, 0);
  const lifts = [.15, .21, .24, .27, .30];
  const aligned = [0, -20, -25, -30].flatMap(pitch => lifts.map(approachLift =>
    ({ angle: 0, toolPitch: pitch * Math.PI / 180, approachLift })));
  // Try to line up the PCB with the tray edges before accepting a diagonal deposit.
  const angled = lifts.flatMap(approachLift => Array.from({ length: 14 }, (_, i) =>
    [(i + 1) * Math.PI / 60, -(i + 1) * Math.PI / 60]).flat().map(angle => ({ angle, toolPitch: 0, approachLift })));
  const offsets = [0, .5, -.5, 1, -1];
  const edgeClearance = .0015;
  for (const { angle, toolPitch, approachLift } of [...aligned, ...angled]) {
    const c = Math.cos(angle), s = Math.sin(angle);
    const roomX = footprint.x / 2 - Math.abs(c) * halfX - Math.abs(s) * halfZ - edgeClearance;
    const roomZ = footprint.z / 2 - Math.abs(s) * halfX - Math.abs(c) * halfZ - edgeClearance;
    if (roomX < 0 || roomZ < 0) continue;
    for (const offsetX of offsets) {
      for (const offsetZ of offsets) {
        const x = center.x + roomX * offsetX, z = center.z + roomZ * offsetZ;
        const position = parent.worldToLocal(tray.localToWorld(new Vector3(x, surface, z)));
        position.y += boardSize.y + .001;
        for (const yaw of [angle, angle + Math.PI]) {
          const rotation = base.clone().multiply(new Quaternion().setFromAxisAngle(vertical, yaw));
          const pose = { position, rotation, approachLift, toolPitch };
          if (!accept(pose)) continue;
          const supported = [-halfX, 0, halfX].every(dx => [-halfZ, 0, halfZ].every(dz =>
            Math.abs(heightAt(x + c * dx + s * dz, z - s * dx + c * dz) - surface) <= .004));
          if (supported) return pose;
        }
      }
    }
  }
}

export function recordedWasteLanding(board: Object3D, size: Vector3, tray: Object3D, support: BoardPose): BoardPose | undefined {
  const parent = board.parent;
  const deck = tray.getObjectByName(wasteDeckName);
  if (!parent || !deck) return;
  const forward = new Vector3(0, 0, 1).applyQuaternion(board.quaternion);
  const rotation = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.atan2(forward.x, forward.z));
  const position = board.position.clone().setY(support.position.y);
  const bounds = trayBounds(tray, deck);
  const sample = new Vector3();
  const supported = (x: number, z: number) => {
    sample.set(x, 0, z).multiply(board.scale).applyQuaternion(rotation).add(position);
    tray.worldToLocal(parent.localToWorld(sample));
    return sample.x > bounds.min.x + .001 && sample.x < bounds.max.x - .001 &&
      sample.z > bounds.min.z + .001 && sample.z < bounds.max.z - .001;
  };
  const halfX = size.x / 2;
  const halfZ = size.z / 2;
  if ([-halfX, halfX].every(x => [-halfZ, halfZ].every(z => supported(x, z)))) return { position, rotation };
}

export function nearBoardPlacement(point: Vector3, target: Vector3, horizontal = .065, vertical = .055) {
  return Math.hypot(point.x - target.x, point.z - target.z) <= horizontal && Math.abs(point.y - target.y) <= vertical;
}
