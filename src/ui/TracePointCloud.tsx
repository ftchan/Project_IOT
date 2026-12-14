import { RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { Box3, OrthographicCamera, Vector3 } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { TracePoint } from "../sim/types";
import { Button } from "./common";
import { subscribeTheme } from "./theme";

function setupCloud(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d");
  if (!context) return;
  const camera = new OrthographicCamera();
  const controls = new OrbitControls(camera, canvas);
  controls.listenToKeyEvents(canvas);
  const bounds = new Box3();
  const center = new Vector3();
  const fittedCenter = new Vector3();
  const projected = new Vector3();
  const gridPoint = new Vector3();
  const screen = new Vector3();
  const xAxis = new Vector3(1, 0, 0), yAxis = new Vector3(0, 1, 0), zAxis = new Vector3(0, 0, 1);
  let positions: Vector3[] = [];
  let samples: readonly TracePoint[] = [];
  let width = 1, height = 1, fittedRadius = 0;
  let adjusted = false;
  let traceColor = "", grid = "", ink = "";

  function project(position: Vector3) {
    projected.copy(position).project(camera);
    return screen.set((projected.x + 1) * width / 2, (1 - projected.y) * height / 2, projected.z);
  }

  function draw() {
    if (!context) return;
    context.clearRect(0, 0, width, height);
    if (!positions.length) return;
    camera.updateMatrixWorld();

    const span = bounds.getSize(gridPoint);
    const desiredStep = Math.max(span.x, span.z, span.y, .04) / 8;
    const baseStep = 10 ** Math.floor(Math.log10(desiredStep));
    const step = baseStep * (desiredStep > baseStep * 5 ? 10 : desiredStep > baseStep * 2 ? 5 : 2);
    const left = Math.floor(bounds.min.x / step) - 1, right = Math.ceil(bounds.max.x / step) + 1;
    const near = Math.floor(bounds.min.z / step) - 1, far = Math.ceil(bounds.max.z / step) + 1;
    const floor = bounds.min.y - step * .25;
    context.beginPath();
    for (let x = left; x <= right; x++) {
      const a = project(gridPoint.set(x * step, floor, near * step));
      context.moveTo(a.x, a.y);
      const b = project(gridPoint.set(x * step, floor, far * step));
      context.lineTo(b.x, b.y);
    }
    for (let z = near; z <= far; z++) {
      const a = project(gridPoint.set(left * step, floor, z * step));
      context.moveTo(a.x, a.y);
      const b = project(gridPoint.set(right * step, floor, z * step));
      context.lineTo(b.x, b.y);
    }
    context.strokeStyle = grid;
    context.stroke();

    context.beginPath();
    positions.forEach((position, index) => {
      const point = project(position);
      const previous = samples[index - 1], current = samples[index];
      if (previous && previous.stage === current.stage && current.at - previous.at <= 1) {
        context.lineTo(point.x, point.y);
      } else {
        context.moveTo(point.x, point.y);
      }
    });
    context.strokeStyle = traceColor;
    context.globalAlpha = .42;
    context.stroke();
    context.globalAlpha = 1;
    context.fillStyle = traceColor;
    for (const position of positions) {
      const point = project(position);
      context.fillRect(point.x - 1.65, point.y - 1.65, 3.3, 3.3);
    }
    const latest = project(positions[positions.length - 1]);
    context.beginPath();
    context.arc(latest.x, latest.y, 5, 0, Math.PI * 2);
    context.stroke();

    const originX = width - 47, originY = height - 63;
    const inverseRotation = camera.quaternion.clone().invert();
    context.font = "600 0.75rem ui-monospace, monospace";
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillStyle = context.strokeStyle = ink;
    for (const [label, axis] of [["X", xAxis], ["Y", yAxis], ["Z", zAxis]] as const) {
      const direction = projected.copy(axis).applyQuaternion(inverseRotation);
      context.beginPath();
      context.moveTo(originX, originY);
      context.lineTo(originX + 22 * direction.x, originY - 22 * direction.y);
      context.stroke();
      context.fillText(label, originX + 30 * direction.x, originY - 30 * direction.y);
    }
  }

  function updateProjection() {
    const aspect = width / height;
    const halfExtent = fittedRadius * 1.28;
    camera.right = halfExtent * Math.max(1, aspect);
    camera.top = halfExtent * Math.max(1, 1 / aspect);
    camera.left = -camera.right;
    camera.bottom = -camera.top;
    camera.updateProjectionMatrix();
  }

  function fit() {
    if (!positions.length) return;
    bounds.getCenter(fittedCenter);
    fittedRadius = Math.max(.04, bounds.getSize(gridPoint).length() / 2);
    controls.target.copy(fittedCenter);
    camera.position.copy(fittedCenter).addScaledVector(gridPoint.set(1.4, 1.05, 1.65), fittedRadius * 2);
    camera.zoom = 1;
    camera.near = .001;
    camera.far = fittedRadius * 100;
    updateProjection();
    controls.update();
    draw();
  }

  function resize() {
    const size = canvas.getBoundingClientRect();
    width = Math.max(size.width, 1);
    height = Math.max(size.height, 1);
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context?.setTransform(ratio, 0, 0, ratio, 0, 0);
    updateProjection();
    draw();
  }

  function syncTheme() {
    const style = getComputedStyle(canvas);
    traceColor = style.getPropertyValue("--ef-trace").trim();
    grid = style.getPropertyValue("--ef-rule").trim();
    ink = style.getPropertyValue("--ef-ink-2").trim();
    draw();
  }

  controls.addEventListener("change", draw);
  controls.addEventListener("start", () => { adjusted = true; });
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  const unsubscribe = subscribeTheme(syncTheme);
  syncTheme();
  resize();
  return {
    setPoints(points: readonly TracePoint[]) {
      samples = points;
      positions = points.map(point => new Vector3(...point.tcpM));
      bounds.setFromPoints(positions);
      const radius = bounds.getSize(gridPoint).length() / 2;
      bounds.getCenter(center);
      if (positions.length && (!fittedRadius || (!adjusted &&
          (radius > fittedRadius * 1.15 || center.distanceTo(fittedCenter) > fittedRadius * .25)))) fit();
      else draw();
    },
    reset() { adjusted = false; fit(); },
    dispose() {
      unsubscribe();
      observer.disconnect();
      controls.dispose();
    },
  };
}

export function TracePointCloud({ points, emptyMessage }: { points: readonly TracePoint[]; emptyMessage: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const cloud = useRef<ReturnType<typeof setupCloud>>(undefined);
  const validPoints = useMemo(() => points.filter(point => point.tcpM.every(value => Number.isFinite(value))), [points]);

  useEffect(() => {
    if (!canvas.current) return;
    cloud.current = setupCloud(canvas.current);
    return () => cloud.current?.dispose();
  }, []);
  useEffect(() => cloud.current?.setPoints(validPoints), [validPoints]);

  return <>
    <div className="trace-cloud-toolbar">
      <div>
        <h2>TCP 轨迹</h2>
        <p>{validPoints.length.toLocaleString("zh-CN")} 个轨迹点 · 坐标单位 m</p>
      </div>
      <Button tone="plain" icon={<RotateCcw size={15} aria-hidden="true" />} disabled={!validPoints.length}
        onClick={() => cloud.current?.reset()}>重置视角</Button>
    </div>
    <canvas ref={canvas} className="trace-cloud-canvas" tabIndex={0}
      aria-label="作业 TCP 三维轨迹，拖动旋转，滚动缩放，方向键平移" />
    {validPoints.length ? <p className="trace-cloud-hint">拖动旋转 · 滚动缩放</p> :
      <p className="trace-cloud-empty" role="status">{emptyMessage}</p>}
  </>;
}
