import {
  CylinderGeometry, Mesh, QuadraticBezierCurve3, SphereGeometry, TubeGeometry, Vector3,
  type BufferGeometry, type Material, type Object3D,
} from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

export function place<T extends Object3D>(parent: Object3D, part: T, x: number, y: number, z: number) {
  part.position.set(x, y, z);
  parent.add(part);
  return part;
}

export function piece(parent: Object3D, shape: BufferGeometry, material: Material, x: number, y: number, z: number) {
  return place(parent, new Mesh(shape, material), x, y, z);
}

export function shell(parent: Object3D, material: Material, x: number, y: number, z: number,
  w: number, h: number, d: number, radius: number) {
  // Compress the depth after rounding so even shallow enamel panels have soft corners.
  const depth = Math.max(d, 2 * radius);
  const part = piece(parent, new RoundedBoxGeometry(w, h, depth, radius > .2 ? 7 : 3, radius), material, x, y, z);
  part.scale.z = d / depth;
  return part;
}

export function disc(parent: Object3D, material: Material, y: number, radius: number, height: number, bottom = radius) {
  return piece(parent, new CylinderGeometry(radius, bottom, height, 48), material, 0, y, 0);
}

export function arc(parent: Object3D, material: Material, x: number, y: number, width: number, bend: number, weight: number) {
  const path = new QuadraticBezierCurve3(new Vector3(-width, 0, 0), new Vector3(0, bend, 0), new Vector3(width, 0, 0));
  const stroke = piece(parent, new TubeGeometry(path, 20, weight, 8, false), material, x, y, 0);
  for (const side of [-1, 1]) piece(stroke, new SphereGeometry(weight, 12, 8), material, side * width, 0, 0);
  return stroke;
}
