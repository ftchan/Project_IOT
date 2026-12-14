import { cancelFrame, frame, type FrameData } from "motion";
import {
  CanvasTexture, DirectionalLight, Group, MathUtils, Mesh, MeshBasicMaterial,
  NeutralToneMapping, PCFShadowMap, PerspectiveCamera, PlaneGeometry, PMREMGenerator, Raycaster, Scene, SRGBColorSpace,
  Vector2, WebGLRenderer, type Material,
} from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { subscribeTheme } from "../ui/theme";
import type { createReporterStage } from "./ReporterStage";
import { createReporterRobot } from "./ReporterRobot";
import { gestureDuration, type Gesture } from "./xiaozhiGestures";

function landingPad() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1024;
  const ctx = canvas.getContext("2d")!;
  const shadow = ctx.createRadialGradient(512, 512, 0, 512, 512, 380);
  shadow.addColorStop(0, "rgba(0,0,0,.36)");
  shadow.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = shadow;
  ctx.fillRect(0, 0, 1024, 1024);
  ctx.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue("--ef-ink");
  ctx.globalAlpha = .32;
  for (const [radius, width, dash] of [[400, 2, 0], [427, 18, 4], [469, 2, 0]]) {
    ctx.beginPath();
    ctx.lineWidth = width;
    ctx.setLineDash(dash ? [dash, 2 * Math.PI * radius / 108 - dash] : []);
    ctx.arc(512, 512, radius, 0, Math.PI * 2);
    ctx.stroke();
  }
  const texture = new CanvasTexture(canvas);
  texture.anisotropy = 4;
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

export function mountXiaozhi(canvas: HTMLCanvasElement, {
  onGesture, standalone, onActivate,
}: {
  onGesture?: (value: Gesture) => void;
  standalone?: { stage: typeof createReporterStage; framing: HTMLElement };
  onActivate?: () => void;
} = {}) {
  const preview = Boolean(onGesture || standalone);
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.toneMapping = NeutralToneMapping;
  renderer.shadowMap.enabled = preview;
  renderer.shadowMap.type = PCFShadowMap;
  renderer.setPixelRatio(Math.min(devicePixelRatio, standalone ? 1.5 : 2));
  const scene = new Scene();
  const camera = new PerspectiveCamera(27, 1, .1, 30);
  const room = new RoomEnvironment();
  const generator = new PMREMGenerator(renderer);
  const environment = generator.fromScene(room, .025);
  room.dispose();
  generator.dispose();
  scene.environment = environment.texture;
  scene.environmentIntensity = .48;
  scene.environmentRotation.y = .92;
  const key = new DirectionalLight(0xfffcf4, 2.12);
  key.position.set(-4, 7, 4);
  key.castShadow = preview;
  Object.assign(key.shadow.camera, { left: -2.4, right: 2.4, top: 2.4, bottom: -2.4, near: 4, far: 14 });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.normalBias = .009;
  key.shadow.radius = 5;
  const rim = new DirectionalLight(0xd8e5ff, 2.75);
  rim.position.set(3, 4, -3);

  const robot = createReporterRobot();
  const turntable = new Group();
  robot.root.traverse(node => {
    if (node instanceof Mesh) {
      node.castShadow = node.receiveShadow = true;
    }
  });
  turntable.add(robot.root);
  scene.add(key, rim, turntable);
  const stage = standalone?.stage(canvas);
  if (stage) scene.add(stage.root);
  const pad = standalone ? null : new Mesh(new PlaneGeometry(3.55, 2.24), new MeshBasicMaterial({ map: landingPad(), transparent: true }));
  if (pad) {
    pad.rotation.x = -Math.PI / 2;
    pad.position.y = -2;
    scene.add(pad);
  }

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const gaze = new Vector2();
  const pointer = new Vector2();
  const ray = new Raycaster();
  const initialYaw = -.14;
  let yaw = initialYaw, pitch = 0, zoom = 1;
  let gesture: Gesture = "idle";
  let restingGesture: Gesture = "idle";
  let talking = false, paused = false, visible = true, time = 0, elapsed = 0;

  function render() {
    camera.zoom = zoom;
    camera.updateProjectionMatrix();
    turntable.rotation.set(pitch, yaw, 0, "YXZ");
    renderer.render(scene, camera);
  }

  function showPose() {
    const sample = gesture === "bow" ? 1.05 : gesture === "nod" ? .4 : gesture === "cheer" ? .36 : gesture === "clap" ? .5 : .62;
    robot.pose(gesture, 0, sample, 0, 0, 1, talking);
    stage?.update(0, 1, gesture, talking);
    render();
  }

  function play(next: Gesture) {
    if (standalone && gestureDuration[next] === Infinity) restingGesture = next;
    gesture = next;
    elapsed = 0;
    onGesture?.(next);
    if (reduced.matches || paused) showPose();
  }

  // The live assistant shares the GPU with the production scene. Throttle
  // idle frames without slowing the gesture clock or the developer preview.
  let lastFrame = 0;
  function tick({ delta, timestamp }: FrameData) {
    const interval = timestamp - lastFrame;
    if (!preview && interval < (gesture === "idle" ? 62 : 30)) return;
    const dt = Math.min((lastFrame ? interval : delta) / 1000, .1);
    lastFrame = timestamp;
    time += dt;
    elapsed += dt;
    if (preview && elapsed >= gestureDuration[gesture]) play(restingGesture);
    robot.pose(gesture, time, elapsed, gaze.x, gaze.y, dt, talking);
    stage?.update(time, dt, gesture, talking);
    render();
  }

  function syncPlayback() {
    cancelFrame(tick);
    lastFrame = 0;
    if (reduced.matches) showPose();
    else if (!paused && visible && !document.hidden) frame.update(tick, true);
  }

  const framing = standalone?.framing ?? canvas;
  const resize = new ResizeObserver(() => {
    const { clientWidth: w, clientHeight: h } = canvas;
    const frame = framing.getBoundingClientRect();
    if (!w || !h || !frame.width || !frame.height) return;
    renderer.setSize(w, h, false);
    if (stage) {
      // Extend the camera frustum behind the overlays, keeping the robot and
      // its picking rays centered in the unobstructed part of the scene.
      const rect = canvas.getBoundingClientRect();
      const left = frame.left - rect.left, top = frame.top - rect.top;
      camera.setViewOffset(frame.width, frame.height, -left, -top, w, h);
      stage.resize(w, h, top, frame.height);
    } else camera.aspect = w / h;
    const distance = Math.max(4.84, 4.24 / camera.aspect) / (2 * Math.tan(MathUtils.degToRad(camera.fov / 2)));
    camera.position.set(0, distance * .118 + .04, distance);
    camera.lookAt(0, .04, 0);
    camera.far = distance + 10;
    render();
  });
  resize.observe(canvas);
  if (standalone) resize.observe(framing);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    syncPlayback();
  });
  visibility.observe(canvas);
  const unsubscribe = subscribeTheme(() => {
    if (pad) {
      pad.material.map?.dispose();
      pad.material.map = landingPad();
    }
    stage?.refreshTheme();
    render();
  });

  function reset() {
    yaw = initialYaw;
    pitch = 0;
    zoom = 1;
    gaze.set(0, 0);
    render();
  }
  function magnify(factor: number) {
    zoom = MathUtils.clamp(zoom * factor, .75, 1.7);
    render();
  }
  function greet() {
    if (!standalone || !reduced.matches) play("wave");
  }
  const events = new AbortController();
  const options = { signal: events.signal };
  if (preview) {
    const activate = () => {
      greet();
      onActivate?.();
    };
    let drag: { id: number; x: number; y: number; yaw: number; pitch: number; moved: boolean } | undefined;
    canvas.addEventListener("pointerdown", e => {
      if (drag || e.button !== 0) return;
      canvas.setPointerCapture(e.pointerId);
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, yaw, pitch, moved: false };
      gaze.set(0, 0);
    }, options);
    canvas.addEventListener("pointermove", e => {
      if (!drag) {
        if (e.pointerType === "mouse") {
          const rect = framing.getBoundingClientRect();
          gaze.set(
            MathUtils.clamp((e.clientX - rect.left) / rect.width * 2 - 1, -1, 1),
            MathUtils.clamp((e.clientY - rect.top) / rect.height * 2 - 1, -1, 1),
          );
        }
        return;
      }
      if (e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      drag.moved = true;
      yaw = drag.yaw + dx * .012;
      pitch = MathUtils.clamp(drag.pitch + dy * .008, -.55, .55);
      render();
    }, options);
    canvas.addEventListener("pointerup", e => {
      if (drag?.id !== e.pointerId || drag.moved) return;
      const rect = canvas.getBoundingClientRect();
      pointer.set((e.clientX - rect.left) * 2 / rect.width - 1, 1 - (e.clientY - rect.top) * 2 / rect.height);
      ray.setFromCamera(pointer, camera);
      if (ray.intersectObject(robot.root).length) activate();
    }, options);
    canvas.addEventListener("lostpointercapture", e => { if (e.pointerId === drag?.id) drag = undefined; }, options);
    canvas.addEventListener("pointerleave", () => gaze.set(0, 0), options);
    canvas.addEventListener("keydown", e => {
      if (e.key === "ArrowLeft") yaw -= .24;
      else if (e.key === "ArrowRight") yaw += .24;
      else if (e.key === "ArrowUp") pitch = Math.max(-.55, pitch - .12);
      else if (e.key === "ArrowDown") pitch = Math.min(.55, pitch + .12);
      else if (e.key === "Enter" || e.key === " ") { if (!e.repeat) activate(); }
      else return;
      e.preventDefault();
      render();
    }, options);
  }
  reduced.addEventListener("change", syncPlayback, options);
  document.addEventListener("visibilitychange", syncPlayback, options);
  robot.pose(gesture, 0, 0, 0, 0, 1);
  syncPlayback();

  return {
    play, reset, magnify, greet,
    setTalking(active: boolean) {
      talking = active;
      if (reduced.matches) showPose();
    },
    pause(value: boolean) { paused = value; syncPlayback(); },
    dispose() {
      events.abort();
      unsubscribe();
      resize.disconnect();
      visibility.disconnect();
      cancelFrame(tick);
      const materials = new Set<Material>();
      scene.traverse(node => {
        if (node instanceof Mesh) {
          node.geometry.dispose();
          materials.add(node.material);
        }
      });
      materials.forEach(material => material.dispose());
      pad?.material.map?.dispose();
      key.shadow.dispose();
      environment.dispose();
      renderer.dispose();
    },
  };
}
