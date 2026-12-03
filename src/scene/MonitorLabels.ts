import { Object3D, OrthographicCamera, Vector3 } from "three";
import { clamp } from "../sim/types";
import type { AssetKind } from "./document";

export type DeviceLabel = {
  id: string;
  name: string;
  kind: AssetKind;
  object: Object3D;
  anchor: Vector3;
};

const directions = [
  [-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0],
] as const;
const preferredDirection: Record<AssetKind, number> = {
  table: 6, robot: 0, camera: 2, glue: 3, uv: 6, belt: 4, gantry: 0, pcb: 4, tray: 6, gripper: 2,
};
const turns = [0, -1, 1, -2, 2, -3, 3, 4];
const compactDistances = [16, 36, 60, 86];
const desktopDistances = [26, 48, 74, 100];

function callout(name: string, deviceId?: string) {
  const root = document.createElement("div");
  root.className = "scene-label";
  if (deviceId) root.dataset.deviceId = deviceId;
  else {
    root.classList.add("scene-label-operation");
    root.setAttribute("aria-hidden", "true");
  }
  const line = document.createElement("span");
  line.className = "scene-label-line";
  const dot = document.createElement("span");
  dot.className = "scene-label-dot";
  const pill = document.createElement("span");
  pill.className = "scene-marker";
  const text = document.createElement("span");
  text.textContent = name;
  pill.append(document.createElement("i"), text);
  root.append(line, dot, pill);
  return { root, line, pill, text };
}

type Callout = ReturnType<typeof callout>;
type Point = { x: number; y: number };
type Rect = { left: number; top: number; right: number; bottom: number };
type Placement = { rect: Rect; point: Point };
const gap = 8;

function overlaps(a: Rect, b: Rect) {
  return a.left < b.right + gap && a.right > b.left - gap &&
    a.top < b.bottom + gap && a.bottom > b.top - gap;
}

export class MonitorLabels {
  private readonly layer = document.createElement("div");
  private readonly stage = callout("");
  private readonly stagePosition = new Vector3();
  private readonly projected = new Vector3();
  private devices: { target: DeviceLabel; label: Callout }[] = [];
  private stageVisible = false;
  private viewport = { width: 0, height: 0, right: 0, top: 0 };

  constructor(host: HTMLElement) {
    this.layer.className = "scene-labels";
    this.layer.setAttribute("role", "group");
    this.layer.setAttribute("aria-label", "场景设备");
    host.append(this.layer);
    this.layer.append(this.stage.root);
  }

  setDevices(targets: readonly DeviceLabel[]) {
    this.devices = targets.map(target => ({ target, label: callout(target.name, target.id) }));
    this.layer.replaceChildren(this.stage.root, ...this.devices.map(({ label }) => label.root));
  }

  setStage(at: Vector3 | null, height: number, name: string, warm: boolean) {
    this.stageVisible = !!at && !!name;
    if (!at) return;
    this.stagePosition.copy(at);
    this.stagePosition.y += height;
    if (this.stage.text.textContent !== name) this.stage.text.textContent = name;
    this.stage.root.classList.toggle("scene-label-amber", warm);
  }

  resize(width: number, height: number, right: number, top: number) {
    this.viewport = { width, height, right, top };
  }

  update(camera: OrthographicCamera) {
    camera.updateMatrixWorld();
    const { width, height, right, top } = this.viewport;
    const safe = {
      left: width > 450 ? Math.min(136, right * .24) : 10,
      top: top + 6,
      right: Math.min(right, width - 12),
      bottom: height - (width <= 450 ? 76 : 26),
    };
    const stagePoint = this.stageVisible
      ? this.project(this.projected.copy(this.stagePosition), camera, safe)
      : undefined;
    const devicePoints = this.devices.map(({ target }) => {
      target.object.localToWorld(this.projected.copy(target.anchor));
      return this.project(this.projected, camera, safe);
    });
    const anchors = [...devicePoints, stagePoint].filter(point => point !== undefined);
    const occupied: Rect[] = [];
    // Measure all pills before moving their elements.
    const placements = this.devices.map(({ target, label }, index) =>
      this.place(label, devicePoints[index], preferredDirection[target.kind], safe, occupied, anchors));
    const stagePlacement = this.place(this.stage, stagePoint, 2, safe, occupied, anchors);
    this.draw(this.stage, stagePlacement);
    this.devices.forEach(({ label }, index) => this.draw(label, placements[index]));
  }

  private project(point: Vector3, camera: OrthographicCamera, safe: Rect) {
    const { width, height } = this.viewport;
    point.project(camera);
    const x = Math.round((point.x + 1) * width / 2);
    const y = Math.round((1 - point.y) * height / 2);
    if (point.z < -1 || point.z > 1 || x < 4 || x > safe.right || y < safe.top || y > safe.bottom) return;
    return { x, y };
  }

  private place(label: Callout, point: Point | undefined, preferred: number, safe: Rect, occupied: Rect[], anchors: Point[]) {
    if (!point) return;
    const { x, y } = point;
    const w = label.pill.offsetWidth;
    const h = label.pill.offsetHeight;
    if (safe.right - safe.left < w || safe.bottom - safe.top < h) return;

    const distances = this.viewport.width <= 780 ? compactDistances : desktopDistances;
    for (const distance of distances) {
      for (const turn of turns) {
        const [dx, dy] = directions[(preferred + turn + directions.length) % directions.length];
        const left = Math.round(clamp(x - w / 2 + dx * (distance + w / 2), safe.left, safe.right - w));
        const top = Math.round(clamp(y - h / 2 + dy * (distance + h / 2), safe.top, safe.bottom - h));
        const rect = { left, top, right: left + w, bottom: top + h };
        if (anchors.some(point => point.x >= left - gap && point.x <= rect.right + gap &&
          point.y >= top - gap && point.y <= rect.bottom + gap)) continue;
        if (occupied.some(other => overlaps(rect, other))) continue;
        occupied.push(rect);
        return { rect, point };
      }
    }
  }

  private draw(label: Callout, placement: Placement | undefined) {
    label.root.style.visibility = placement ? "visible" : "hidden";
    if (!placement) return;
    const { rect, point: { x, y } } = placement;
    const dx = clamp(x, rect.left + 9, rect.right - 9) - x;
    const dy = clamp(y, rect.top + 3, rect.bottom - 3) - y;
    label.root.style.transform = `translate(${x}px, ${y}px)`;
    label.pill.style.transform = `translate(${rect.left - x}px, ${rect.top - y}px)`;
    label.line.style.width = `${Math.hypot(dx, dy)}px`;
    label.line.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
  }

  dispose() {
    this.layer.remove();
  }
}
