import { Vector3, type OrthographicCamera } from "three";
import { clamp } from "../sim/types";

const directions = [
  [-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0],
] as const;
const turns = [0, -1, 1, -2, 2, -3, 3, 4];
const compactDistances = [16, 36, 60, 86];
const desktopDistances = [26, 48, 74, 100];

function callout() {
  const root = document.createElement("div");
  root.className = "scene-label scene-label-operation";
  root.style.visibility = "hidden";
  const line = document.createElement("span");
  line.className = "scene-label-line";
  const dot = document.createElement("span");
  dot.className = "scene-label-dot";
  const pill = document.createElement("span");
  pill.className = "scene-marker";
  const text = document.createElement("span");
  pill.append(document.createElement("i"), text);
  root.append(line, dot, pill);
  return { root, line, pill, text };
}

type Point = { x: number; y: number };
type Rect = { left: number; top: number; right: number; bottom: number };
type Placement = { rect: Rect; point: Point };
const gap = 8;

export class MonitorLabels {
  private readonly layer = document.createElement("div");
  private readonly stage = callout();
  private readonly stagePosition = new Vector3();
  private readonly projected = new Vector3();
  private viewport = { width: 0, height: 0, right: 0, top: 0 };

  constructor(host: HTMLElement) {
    this.layer.className = "scene-labels";
    this.layer.setAttribute("role", "group");
    this.layer.setAttribute("aria-label", "当前作业步骤");
    this.layer.hidden = true;
    host.append(this.layer);
    this.layer.append(this.stage.root);
  }

  setStage(at: Vector3 | null, height: number, name: string, warm: boolean) {
    this.layer.hidden = !at || !name;
    if (!at || !name) {
      this.stage.root.style.visibility = "hidden";
      if (this.stage.text.textContent) this.stage.text.textContent = "";
      return;
    }
    this.stagePosition.copy(at);
    this.stagePosition.y += height;
    if (this.stage.text.textContent !== name) this.stage.text.textContent = name;
    this.stage.root.classList.toggle("scene-label-amber", warm);
  }

  resize(width: number, height: number, right: number, top: number) {
    this.viewport = { width, height, right, top };
  }

  update(camera: OrthographicCamera) {
    if (this.layer.hidden) return;
    camera.updateMatrixWorld();
    const { width, height, right, top } = this.viewport;
    const safe = {
      left: width > 450 ? Math.min(136, right * .24) : 10,
      top: top + 6,
      right: Math.min(right, width - 12),
      bottom: height - (width <= 450 ? 76 : 26),
    };
    const point = this.project(this.projected.copy(this.stagePosition), camera, safe);
    this.draw(point && this.place(point, safe));
  }

  private project(point: Vector3, camera: OrthographicCamera, safe: Rect) {
    const { width, height } = this.viewport;
    point.project(camera);
    const x = Math.round((point.x + 1) * width / 2);
    const y = Math.round((1 - point.y) * height / 2);
    if (point.z < -1 || point.z > 1 || x < 4 || x > safe.right || y < safe.top || y > safe.bottom) return;
    return { x, y };
  }

  private place(point: Point, safe: Rect) {
    const { x, y } = point;
    const w = this.stage.pill.offsetWidth;
    const h = this.stage.pill.offsetHeight;
    if (safe.right - safe.left < w || safe.bottom - safe.top < h) return;

    const distances = this.viewport.width <= 780 ? compactDistances : desktopDistances;
    for (const distance of distances) {
      for (const turn of turns) {
        const [dx, dy] = directions[(2 + turn + directions.length) % directions.length];
        const left = Math.round(clamp(x - w / 2 + dx * (distance + w / 2), safe.left, safe.right - w));
        const top = Math.round(clamp(y - h / 2 + dy * (distance + h / 2), safe.top, safe.bottom - h));
        const rect = { left, top, right: left + w, bottom: top + h };
        if (x >= left - gap && x <= rect.right + gap && y >= top - gap && y <= rect.bottom + gap) continue;
        return { rect, point };
      }
    }
  }

  private draw(placement: Placement | undefined) {
    const label = this.stage;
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
