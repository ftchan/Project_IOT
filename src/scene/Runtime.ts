import {
  ACESFilmicToneMapping, AmbientLight, Box3, BoxGeometry, BoxHelper, BufferAttribute, BufferGeometry,
  CanvasTexture, Color, CylinderGeometry, DirectionalLight, ExtrudeGeometry, Fog, GridHelper, Group, HemisphereLight,
  Mesh, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, Object3D, OrthographicCamera, Plane, PlaneGeometry, PMREMGenerator, RepeatWrapping,
  Path, Points, PointsMaterial, Quaternion, Raycaster, Scene, ShadowMaterial, Shape, Spherical, Vector2, Vector3, WebGLRenderer, type Material,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { clamp, lerp, PROCESS, smooth, STEPS, type AbbLiveData, type ConveyorDirections, type Cycle, type Frame, type IoPointStatus, type JointAngles, type PlcBits, type PlcRegisters, type SimulationFrame, type Vec3 } from "../sim/types";
import { INFEED_SPEED, infeedRuns, readInfeedSignals, type InfeedSignals } from "../sim/conveyorFeedback";
import { GantryFollower, type GantryPose } from "../sim/gantryFeedback";
import type { BlueprintLiveTelemetry, BlueprintProgram, BlueprintRunStatus } from "../blueprint/types";
import { ASSETS, DEFAULT_BUNDLE, DEFAULT_WORKBENCH_ID, getAssetFile, modelUrl, type Asset, type AssetKind, type Instance, type SceneBundle } from "./document";
import { BlueprintRunner, type ChoreographyScene } from "./BlueprintChoreography";
import { Conveyor, Dispenser, Gantry, Robot, VisionCamera } from "./devices";
import { WorkpieceMotion } from "./workpieceMotion";
import originalFingerprints from "./preview-originals.json";
import type { MonitorEffects } from "./MonitorEffects";
import type { DeviceLabel } from "./MonitorLabels";
import { getEffectiveTheme, subscribeTheme } from "../ui/theme";

export type Tool = "translate" | "rotate" | "scale";
export type Framing = "default" | "editor" | "monitor" | "trace";
export type Transform = Pick<Instance, "position" | "rotation" | "scale">;
type Action = Robot | Gantry | VisionCamera | Dispenser | Conveyor;
type Drawn = { instance: Instance; asset: Asset; group: Group; visual: Object3D; action?: Action; pcb?: Board };
type CameraView = { target: Vector3; offset: Spherical; zoom: number; focus: number };
type ViewTransition = {
  start: number;
  duration: number;
  from: CameraView;
  to: CameraView;
  ease(progress: number): number;
};
type RuntimeCallbacks = {
  onSelect(id: string | null, multiple: boolean): void;
  onTransform(id: string, value: Transform): void;
  onAsset(id: string, spot?: Vec3): void;
  onReferencePoint(id: string, point: Vec3): void;
  readIo(): readonly IoPointStatus[] | undefined;
  readConveyorDirections?(): ConveyorDirections | undefined;
  readAbbLive?(): AbbLiveData | null;
  readPlcRegisters?(): PlcRegisters | null;
  readPlcIo?(): PlcBits | null;
  readBlueprint?(): {
    ioDebugEnabled: boolean;
    program: BlueprintProgram | null | undefined;
    run: BlueprintRunStatus | null | undefined;
  } | undefined;
  onBlueprintTelemetry?(telemetry: BlueprintLiveTelemetry | null): void;
  onLoad(loaded: number, total: number, error?: string): void;
  canPrepareMonitorIntro(): boolean;
  onMonitorReady(): void;
};

const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
const fileModels = new WeakMap<Blob, Map<string, Promise<Group>>>();
const servedModels = new Map<string, Promise<Group>>();
const previewOriginals: Partial<Record<string, { size: number; sha256: string }>> = originalFingerprints;
function monitorView(position: Vector3, target: Vector3) {
  const back = position.clone().sub(target).normalize();
  const right = new Vector3(0, 1, 0).cross(back).normalize();
  const up = new Vector3().crossVectors(back, right);
  return { position, target, right, up };
}

const lineView = monitorView(new Vector3(-5.9, 6.15, -8.8), new Vector3(.46, .68, 0));
const workbenchView = monitorView(new Vector3(4.5, 5.9, 9.2), new Vector3(0, .78, 0));
const verticalAxis = new Vector3(0, 1, 0);
const schedule = PROCESS.timeline;
const { workpiece } = PROCESS;
const infeedDistance = Math.hypot(...workpiece.infeed.map((value, index) => value - workpiece.infrared[index]));
const uvApproachDistance = workpiece.uvIn[0] - workpiece.uvDwell[0];
const uvExitDistance = workpiece.uvDwell[0] - workpiece.gantryIn[0];
const uvDeliveryYaw = Math.atan2(workpiece.uvIn[0] - PROCESS.robotBase.position[0],
  workpiece.uvIn[2] - PROCESS.robotBase.position[2]);
const maxTracePoints = Math.ceil(schedule.robotParked * PROCESS.sampleHz) + 2;
const monitorFrameInterval = 1000 / 60;
const ambientFloorInterval = 1000 / 24;
const ambientIdleMs = 4500;
const ramp = (time: number, start: number, end: number) => smooth((time - start) / (end - start));
const boardYaw = (point: number[]) =>
  Math.atan2(point[0] - PROCESS.robotBase.position[0], point[2] - PROCESS.robotBase.position[2]);

// The renderer adjusts the bundled metal finishes without modifying their GLB textures.
const metalFinishes = new Map([
  ["工作台.glb/Material.001", 0.74],
  ["相机.glb/Material.001", 0.82],
  ["胶筒.glb/Material.001", 0.78],
  ["传送带.glb/Frame_and_Guides_PBR", 0.84],
  ["传送带附带 UV 灯.glb/Material.001", 0.84],
  ["龙门架.glb/Material.001", 0.77],
  ["ABB 机器人.glb/Gripper_Machined_Aluminium", 0.82],
]);

const matteParts = new Set([
  "ABB 机器人.glb/ABB_IRB120_PBR_Atlas",
  "ABB 机器人.glb/Gripper_White_Adapter",
  "胶筒.glb/Reconstructed_contact_and_repair_surfaces",
  "传送带.glb/Height_Alignment_Riser_Metal",
  "传送带附带 UV 灯.glb/Height_Alignment_Riser_Metal",
]);

const deviceLabelHeight: Record<AssetKind, number> = {
  table: .42, robot: .6, camera: .92, glue: .78, uv: .55, belt: .62, gantry: .9, pcb: 1,
};

const monitorStages: Record<string, { kind: AssetKind; size: Vec3; warm?: boolean; station?: AssetKind }> = {
  infeed: { kind: "pcb", size: [.53, .37, .49], station: "belt" },
  dispense: { kind: "glue", size: [.58, .42, .52] },
  inspect: { kind: "camera", size: [.56, .45, .51], warm: true },
  cure: { kind: "uv", size: [1.22, .54, .54] },
  gantry: { kind: "gantry", size: [.50, .71, 1.30] },
};

function worldAnchor(item: Drawn | undefined, target: Vector3) {
  if (!item) return null;
  for (let node: Object3D | null = item.group; node; node = node.parent) {
    if (!node.visible) return null;
  }
  return item.group.getWorldPosition(target);
}

function studioEnvironment() {
  const studio = new RoomEnvironment();
  const panelGeometry = new PlaneGeometry(1, 1);
  const panels = [
    { position: [-1.5, 9.6, 4.4], width: 9.0, height: 3.4, color: "#fffdf8", intensity: 3.8 },
    { position: [6.4, 5.4, -4.2], width: 2.5, height: 7.2, color: "#f4f4f0", intensity: 4.8 },
    { position: [-5.8, 3.6, 5.8], width: 4.0, height: 3.0, color: "#ecece6", intensity: 2.0 },
  ];
  for (const panel of panels) {
    const light = new Mesh(panelGeometry, new MeshBasicMaterial({
      color: new Color(panel.color).multiplyScalar(panel.intensity), toneMapped: false,
    }));
    light.position.fromArray(panel.position);
    light.scale.set(panel.width, panel.height, 1);
    studio.add(light);
    light.lookAt(0, 0.8, 0);
  }
  return studio;
}

function traceTexture() {
  const icon = document.createElement("canvas");
  icon.width = icon.height = 32;
  const draw = icon.getContext("2d")!;
  draw.fillStyle = "#fff";
  draw.fillRect(4, 4, 24, 24);
  return new CanvasTexture(icon);
}

function matteBumpTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const context = canvas.getContext("2d")!;
  const pixels = context.createImageData(canvas.width, canvas.height);
  for (let i = 0; i < pixels.data.length; i += 4) {
    const shade = 72 + Math.random() * 112;
    pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = shade;
    pixels.data[i + 3] = 255;
  }
  context.putImageData(pixels, 0, 0);
  const texture = new CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.repeat.set(2, 2);
  return texture;
}

function fetchModel(asset: Asset, bundle: SceneBundle, usePreview: boolean) {
  const name = asset.filename;
  const builtinName = usePreview && name && ASSETS.some(entry => entry.id === asset.id && entry.filename === name) ? name : undefined;
  const preview = builtinName ? "/models/monitor/" + encodeURIComponent(builtinName) : "";
  const file = getAssetFile(bundle, asset);
  if (file) {
    const original = builtinName ? previewOriginals[builtinName] : undefined;
    const subtle = globalThis.crypto?.subtle;
    const variant = original?.size === file.size && subtle ? preview : "";
    let variants = fileModels.get(file);
    if (!variants) {
      variants = new Map<string, Promise<Group>>();
      fileModels.set(file, variants);
    }
    let task = variants.get(variant);
    if (!task) {
      task = file.arrayBuffer().then(async bytes => {
        if (variant && original && subtle) {
          const digest = await subtle.digest("SHA-256", bytes).catch(() => null);
          const sha256 = digest && Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
          if (sha256 === original.sha256) {
            const model = await loadServedModel(variant).catch(() => null);
            if (model) return model;
          }
        }
        return (await loader.parseAsync(bytes, "")).scene;
      });
      variants.set(variant, task);
      task.catch(() => variants.delete(variant));
    }
    return task;
  }
  const url = modelUrl(asset);
  return preview ? loadServedModel(preview).catch(() => loadServedModel(url)) : loadServedModel(url);
}

function loadServedModel(url: string) {
  let task = servedModels.get(url);
  if (!task) {
    task = loader.loadAsync(url).then(gltf => gltf.scene);
    servedModels.set(url, task);
    task.catch(() => servedModels.delete(url));
  }
  return task;
}

function makeVisual(asset: Asset, source: Group, instance: Instance) {
  if (asset.kind === "uv" && instance.id === "uv-01" && instance.parentId === DEFAULT_WORKBENCH_ID) {
    const conveyor = source.clone(true);
    const lamp = conveyor.getObjectByName("uv_lamp");
    if (lamp) lamp.position.z -= .014995;
    const frame = conveyor.getObjectByName("conveyor_frame");
    if (frame?.parent) {
      // The merged frame has a bracket projecting into the PCB lane. Keep the base on the bench.
      const verticalScale = .78;
      frame.scale.y *= verticalScale;
      frame.position.y -= frame.parent.position.y * (1 - verticalScale);
    }
    return conveyor;
  }
  const gantryVersion = source.getObjectByName("Gantry_Assembly")?.userData.gantryMotion?.version;
  if (asset.kind === "gantry" && gantryVersion === 2 && instance.id === "gantry-01" && instance.parentId === DEFAULT_WORKBENCH_ID) {
    const gantry = source.clone(true);
    // Clear the belt and PCB with the fixed rail, while keeping the fingers below the moving slide.
    const rail = gantry.getObjectByName("vertical_rail");
    if (rail) {
      rail.scale.y *= PROCESS.gantry.railScaleY;
      rail.position.y += PROCESS.gantry.railOffsetY;
    }
    const gripper = gantry.getObjectByName("gripper_unit");
    if (gripper) gripper.position.y -= PROCESS.gantry.gripperDrop;
    for (const binding of ["left", "right"]) {
      const jaw = gantry.getObjectByName(asset.nodeBindings[binding]);
      if (jaw) {
        jaw.scale.y *= PROCESS.gantry.jawScaleY;
        jaw.position.y += PROCESS.gantry.jawPivotY * (1 - PROCESS.gantry.jawScaleY);
      }
    }
    return gantry;
  }
  if (asset.kind !== "table") return source.clone(true);
  if (instance.id === DEFAULT_WORKBENCH_ID) {
    // Size just the tabletop model so attached machines keep their own transforms.
    const bench = source.clone(true);
    bench.scale.set(2.4, 1.48, 2.5);
    return bench;
  }
  const table = new Group();
  const count = instance.id === "workbench" ? 5 : 1;
  for (let i = 0; i < count; i++) {
    const module = source.clone(true);
    module.scale.set(1.25, 1.48, 1.55);
    module.position.x = count > 1 ? -1.9 + 1.18 * i : 0;
    table.add(module);
  }
  return table;
}

function actionFor(asset: Asset, model: Object3D, instance: Instance): Action | undefined {
  const b = asset.nodeBindings;
  switch (asset.kind) {
    case "robot": return new Robot(model, b, instance.id === "robot-01" && instance.parentId === DEFAULT_WORKBENCH_ID);
    case "camera": return new VisionCamera(model, b);
    case "glue": return new Dispenser(model, b);
    case "belt": return new Conveyor(model, b, false, instance.driven, instance.id === "belt-01" && instance.parentId === DEFAULT_WORKBENCH_ID);
    case "uv": return new Conveyor(model, b, true, instance.driven, instance.id === "uv-01" && instance.parentId === DEFAULT_WORKBENCH_ID);
    case "gantry": return new Gantry(model, b);
  }
}

class Board {
  readonly shape = new Group();
  private glue: { strand: Mesh; start: Vector3; end: Vector3 }[] = [];
  private materials = {
    pcb: new MeshStandardMaterial({ color: "#157e6a", roughness: 0.44, metalness: 0.14 }),
    metal: new MeshStandardMaterial({ color: "#cf995e", roughness: 0.26, metalness: 0.82 }),
    chip: new MeshStandardMaterial({ color: "#182b36", roughness: 0.42, metalness: 0.08 }),
    glue: new MeshStandardMaterial({ color: "#f23d46", roughness: 0.24, emissive: "#ce2530", emissiveIntensity: 0.24 }),
  };

  constructor() {
    const [width, thickness, depth] = PROCESS.workpieceSize;
    const outline = new Shape()
      .moveTo(-width / 2, -depth / 2).lineTo(width / 2, -depth / 2)
      .lineTo(width / 2, depth / 2).lineTo(-width / 2, depth / 2).closePath();
    for (const x of [-0.071, 0.071]) {
      for (const z of [-0.046, 0.046]) {
        outline.holes.push(new Path().absarc(x, z, .003, 0, Math.PI * 2, true));
      }
    }
    const substrate = new Mesh(new ExtrudeGeometry(outline, { depth: thickness, bevelEnabled: false }), this.materials.pcb);
    substrate.name = "PCB 基板";
    substrate.rotation.x = -Math.PI / 2;
    substrate.position.y = -thickness / 2;
    substrate.castShadow = substrate.receiveShadow = true;
    this.shape.add(substrate);
    this.block(-0.011, 0.0078, -0.001, 0.034, 0.009, 0.031, this.materials.chip);
    this.block(0.039, 0.006, 0.015, 0.020, 0.006, 0.021, this.materials.chip);
    this.block(-0.043, 0.005, 0.022, 0.017, 0.004, 0.014, this.materials.chip);
    for (let i = 0; i < 12; i++) this.block(-0.031 + i * 0.0054, 0.0033, 0.044, 0.003, 0.001, 0.007, this.materials.metal);
    const { path, beadHeight } = PROCESS.glue;
    path.slice(0, -1).forEach(([x, z], i) => {
      const [nx, nz] = path[i + 1];
      const direction = new Vector3(nx - x, 0, nz - z);
      const strand = new Mesh(new CylinderGeometry(0.0021, 0.0021, direction.length(), 8), this.materials.glue);
      strand.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), direction.normalize());
      strand.visible = false;
      this.glue.push({ strand, start: new Vector3(x, beadHeight, z), end: new Vector3(nx, beadHeight, nz) });
      this.shape.add(strand);
    });
  }

  private block(x: number, y: number, z: number, w: number, h: number, d: number, material: MeshStandardMaterial) {
    const part = new Mesh(new BoxGeometry(w, h, d), material);
    part.position.set(x, y, z);
    part.castShadow = true;
    part.receiveShadow = true;
    this.shape.add(part);
  }

  coat(fraction: number, gap: boolean) {
    this.glue.forEach(({ strand, start, end }, i) => {
      const amount = Math.min(1, Math.max(0, fraction * this.glue.length - i));
      strand.visible = amount > 0 && (!gap || i !== PROCESS.glue.gapSegment);
      strand.scale.y = Math.max(0.001, amount);
      strand.position.lerpVectors(start, end, amount / 2);
    });
  }

  resinPoint(fraction: number, gap: boolean, target: Vector3) {
    const offset = clamp(fraction) * this.glue.length;
    const index = Math.min(Math.floor(offset), this.glue.length - 1);
    if (gap && index === PROCESS.glue.gapSegment) return null;
    const { start, end } = this.glue[index];
    return this.shape.localToWorld(target.lerpVectors(start, end, offset - index));
  }

  dispose() {
    this.shape.traverse(part => { if (part instanceof Mesh) part.geometry.dispose(); });
    Object.values(this.materials).forEach(material => material.dispose());
  }
}

export class Runtime {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new OrthographicCamera();
  private readonly orbit: OrbitControls;
  private readonly controls: TransformControls;
  private readonly observer: ResizeObserver;
  private readonly selection = new Group();
  private readonly pointer = new Vector2();
  private readonly ray = new Raycaster();
  private readonly top = new Plane();
  private readonly position = new Vector3();
  private readonly temp = new Vector3();
  private readonly boardDirection = new Vector3();
  private readonly boardRotation = new Quaternion();
  private readonly parentRotation = new Quaternion();
  private readonly hudPosition = new Vector3();
  private readonly tracePositions = new Float32Array(maxTracePoints * 3);
  private readonly pointTexture = traceTexture();
  private readonly path = new Points(
    new BufferGeometry().setAttribute("position", new BufferAttribute(this.tracePositions, 3)),
    new PointsMaterial({
      color: getEffectiveTheme() === "dark" ? "#fffa00" : "#161616",
      map: this.pointTexture, size: 4.8, sizeAttenuation: false,
      transparent: true, opacity: 0.96, depthWrite: false, alphaTest: 0.2, toneMapped: false,
    }),
  );
  private readonly lightMap: ReturnType<PMREMGenerator["fromScene"]>;
  private readonly finishes = new Map<MeshStandardMaterial, MeshStandardMaterial>();
  private matteBump: CanvasTexture | null = null;
  private readonly stageFloor: Mesh<PlaneGeometry, MeshStandardMaterial>;
  private readonly shadowFloor = new Mesh(new PlaneGeometry(80, 80),
    new ShadowMaterial({ color: "#161616", opacity: .05, depthWrite: false }));
  private readonly grid: GridHelper;
  private readonly keyLight: DirectionalLight;
  private readonly ambient: AmbientLight;
  private readonly hemisphere = new HemisphereLight("#f6f6f2", "#6e6e68", .78);
  private readonly fillLight = new DirectionalLight("#f2f2ee", .72);
  private readonly rimLight = new DirectionalLight("#e8e8e2", 1.10);
  private readonly unsubscribeTheme: () => void;
  private readonly softwareRendering: boolean;
  private sceneObjects = new Map<string, Drawn>();
  private workpieceMotion: WorkpieceMotion | undefined;
  private fixture: Mesh<BoxGeometry, MeshStandardMaterial> | null = null;
  private assembly = new Group();
  private bundle: SceneBundle | null = null;
  private compactLayout = false;
  private robotOnly = false;
  private matteFinish = false;
  private monitorEffects: MonitorEffects | null = null;
  private monitorEntryPending = false;
  private monitorIntroInterrupted = false;
  private monitorIntroArmed = false;
  private monitorFocus = 0;
  private framingRail: HTMLElement | null = null;
  private framingRight = 1;
  private framingTop = 0;
  private monitorFit = { centerX: 0, centerY: 0, halfWidth: 0, halfHeight: 0 };
  private projectedZoom = 1;
  private highlightedStage: number | null = null;
  private viewTransition: ViewTransition | null = null;
  private readonly viewportSize = new Vector2(1, 1);
  private readonly reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  private selectedId: string | null = null;
  private selectedIds: readonly string[] = [];
  private layoutGeneration = 0;
  private loadGeneration = 0;
  private destroyed = false;
  private editor = false;
  private framing: Framing = "default";
  private snap = true;
  private tool: Tool = "translate";
  private dirty = true;
  private moved = false;
  private startX = 0;
  private startY = 0;
  private last: Frame | null = null;
  private lastTime = -1;
  private count = 0;
  private traceKey = "";
  private lastTraceSample = -1;
  private lastPoint = new Vector3(99, 99, 99);
  private visiblePath = true;
  private read: () => Frame | null = () => null;
  private ioPoints: readonly IoPointStatus[] | undefined;
  private ioActions = new Map<string, boolean>();
  private ioPoseDirty = true;
  private ioOpening = .75;
  private ioInfeedRunning = false;
  private ioTickAt = 0;
  private readonly ioTravel = { belt: 0, uv: 0 };
  private readonly blueprintRunner = new BlueprintRunner();
  private readonly gantryFollower = new GantryFollower();
  private blueprintActive = false;
  private lastBlueprintReportAt = 0;
  private lastBlueprintStepKey = "";
  private abbLiveActive = false;
  private abbLiveSmoothed: JointAngles | null = null;
  private abbLiveTickAt = 0;
  private abbLiveLastObservedAt = -1;
  private history: Cycle | null = null;
  private stageSamples: readonly Frame[] = [];
  private stageTraceDirty = true;
  private lastShadowAt = -1000;
  private lastDrawAt = -Infinity;
  private lastActivityAt = performance.now();
  private lastFlowAt = -Infinity;
  private flowClockSeconds = 0;
  private nextMonitorDrawAt = -Infinity;
  private editorFrame: number | null = null;
  private nextEditorDrawAt = -Infinity;
  private preview: { ids: readonly string[]; time: number } | null = null;
  private floorColor: string;

  constructor(private readonly host: HTMLElement, private readonly handlers: RuntimeCallbacks) {
    this.renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    this.renderer.setClearColor(0xffffff, 0);
    const graphics = this.renderer.getContext();
    const debugRenderer = graphics.getExtension("WEBGL_debug_renderer_info");
    const adapter = debugRenderer ? String(graphics.getParameter(debugRenderer.UNMASKED_RENDERER_WEBGL)) : "";
    this.softwareRendering = /swiftshader|llvmpipe|software rasterizer/i.test(adapter);
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.20;
    this.renderer.domElement.dataset.viewport = "workcell";
    this.renderer.domElement.setAttribute("aria-label", "Three.js 工作台 3D 场景");
    host.append(this.renderer.domElement);

    const pmrem = new PMREMGenerator(this.renderer);
    const studio = studioEnvironment();
    this.lightMap = pmrem.fromScene(studio, 0.018);
    this.scene.environment = this.lightMap.texture;
    this.scene.environmentIntensity = 1.05;
    studio.dispose();
    pmrem.dispose();
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true;

    const stage = getComputedStyle(host);
    const background = stage.getPropertyValue("--iot-scene-background").trim();
    this.scene.background = new Color(background);
    this.scene.fog = new Fog(background, 15, 40);
    this.scene.add(this.assembly, this.selection, this.path);
    this.selection.visible = false;
    this.path.frustumCulled = false;
    this.path.geometry.setDrawRange(0, 0);
    this.ambient = new AmbientLight("#f0f0ec", 0.20);
    this.scene.add(this.hemisphere, this.ambient);
    this.keyLight = new DirectionalLight("#fffcf5", 1.98);
    this.keyLight.position.set(-3.6, 6.2, 4.5);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.camera.left = -5;
    this.keyLight.shadow.camera.right = 5;
    this.keyLight.shadow.camera.bottom = -4;
    this.keyLight.shadow.camera.top = 4;
    const shadowSize = this.softwareRendering ? 512 : 1024;
    this.keyLight.shadow.mapSize.set(shadowSize, shadowSize);
    this.keyLight.shadow.radius = 2.4;
    this.keyLight.shadow.bias = -0.00018;
    this.keyLight.shadow.normalBias = 0.014;
    this.scene.add(this.keyLight);
    this.fillLight.position.set(3.8, 2.6, 5.2);
    this.rimLight.position.set(4.5, 4.0, -4);
    this.scene.add(this.fillLight, this.rimLight);

    this.floorColor = stage.getPropertyValue("--iot-scene-floor").trim();
    this.stageFloor = new Mesh(new PlaneGeometry(120, 120), new MeshStandardMaterial({
      color: this.floorColor, roughness: 0.88, envMap: this.lightMap.texture, envMapIntensity: 0.14,
    }));
    this.stageFloor.rotation.x = -Math.PI / 2;
    this.stageFloor.position.y = -0.027;
    this.stageFloor.receiveShadow = true;
    this.shadowFloor.rotation.x = -Math.PI / 2;
    this.shadowFloor.position.y = -.026;
    this.shadowFloor.receiveShadow = true;
    this.shadowFloor.visible = false;
    const gridColor = stage.getPropertyValue("--iot-scene-grid").trim();
    this.grid = new GridHelper(72, 96, gridColor, gridColor);
    this.grid.position.y = -0.025;
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.60;
    this.scene.add(this.stageFloor, this.shadowFloor, this.grid);

    this.orbit = new OrbitControls(this.camera, this.renderer.domElement);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.12;
    this.orbit.minZoom = 0.4;
    this.orbit.maxZoom = 4.7;
    this.orbit.maxPolarAngle = Math.PI * 0.495;
    this.orbit.addEventListener("change", this.cameraChanged);
    this.orbit.addEventListener("start", this.interruptView);
    this.controls = new TransformControls(this.camera, this.renderer.domElement);
    this.controls.size = 0.76;
    this.controls.space = "local";
    this.controls.addEventListener("dragging-changed", this.dragging);
    this.controls.addEventListener("mouseUp", this.commitTransform);
    this.controls.addEventListener("change", this.invalidate);
    this.controls.addEventListener("objectChange", this.editorPoseChanged);
    this.scene.add(this.controls.getHelper());
    this.renderer.domElement.addEventListener("pointerdown", this.down);
    this.renderer.domElement.addEventListener("pointerup", this.up);
    this.renderer.domElement.addEventListener("dragover", this.dragover);
    this.renderer.domElement.addEventListener("drop", this.drop);
    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(host);
    this.resetView();
    this.host.ownerDocument.addEventListener("visibilitychange", this.syncVisibility);
    this.unsubscribeTheme = subscribeTheme(this.syncTheme);
    this.syncTheme();
    this.syncVisibility();
  }

  private syncTheme = () => {
    if (this.destroyed) return;
    const isDark = getEffectiveTheme() === "dark";
    const stage = getComputedStyle(this.host);
    const background = stage.getPropertyValue("--iot-scene-background").trim() || (isDark ? "#191919" : "#f4f4f2");
    const floor = stage.getPropertyValue("--iot-scene-floor").trim() || (isDark ? "#1f1f1d" : "#ecece8");
    const gridColor = stage.getPropertyValue("--iot-scene-grid").trim() || (isDark ? "#333330" : "#d2d2ce");
    const traceColor = isDark ? "#fffa00" : "#161616";
    const studioEffects = this.framing === "monitor" || this.framing === "trace";
    this.scene.background = studioEffects ? null : new Color(background);
    this.scene.fog?.color.set(background);
    this.floorColor = floor;
    this.stageFloor.material.color.set(floor);
    this.shadowFloor.material.color.set(isDark ? "#000000" : "#161616");
    this.shadowFloor.material.opacity = isDark ? 0.16 : 0.05;
    this.path.material.color.set(traceColor);
    const gridColors = this.grid.geometry.getAttribute("color");
    if (gridColors) {
      const c = new Color(gridColor);
      for (let i = 0; i < gridColors.count; i++) gridColors.setXYZ(i, c.r, c.g, c.b);
      gridColors.needsUpdate = true;
    }
    this.monitorEffects?.setTheme(isDark);
    if (this.editor && this.selectedIds.length) this.select(this.selectedIds);
    this.invalidate();
  };

  private invalidate = () => {
    this.dirty = true;
    this.lastActivityAt = performance.now();
    if (this.framing === "editor") this.queueEditorDraw();
  };

  private queueEditorDraw() {
    if (this.editorFrame === null && !this.destroyed && !this.host.ownerDocument.hidden) {
      this.editorFrame = requestAnimationFrame(this.drawEditor);
    }
  }

  private cancelEditorDraw() {
    if (this.editorFrame !== null) cancelAnimationFrame(this.editorFrame);
    this.editorFrame = null;
    this.nextEditorDrawAt = -Infinity;
  }

  private syncVisibility = () => {
    this.cancelEditorDraw();
    const onDemand = this.framing === "editor";
    this.renderer.setAnimationLoop(onDemand || this.host.ownerDocument.hidden ? null : this.tick);
    if (this.host.ownerDocument.hidden) return;
    this.lastDrawAt = -Infinity;
    this.nextMonitorDrawAt = -Infinity;
    this.lastTime = -1;
    this.invalidate();
  };

  private cameraChanged = () => {
    if (this.framing !== "default" && this.camera.zoom !== this.projectedZoom) this.updateCameraProjection();
    this.invalidate();
  };

  setFramingRail(rail: HTMLElement | null) {
    if (this.framingRail === rail) return;
    if (this.framingRail) this.observer.unobserve(this.framingRail);
    this.framingRail = rail;
    if (rail) this.observer.observe(rail);
    this.resize();
  }

  private resize = () => {
    const width = Math.max(1, this.host.clientWidth);
    const height = Math.max(1, this.host.clientHeight);
    this.viewportSize.set(width, height);
    const rail = this.framingRail?.getBoundingClientRect();
    if (rail?.width) {
      const viewport = this.host.getBoundingClientRect();
      this.framingRight = clamp(rail.left - viewport.left - 20, 1, width);
      this.framingTop = clamp(rail.top - viewport.top, 0, height * .45);
    } else {
      this.framingRight = width;
      this.framingTop = 0;
    }
    this.updateCameraProjection();
    const pixelBudget = this.softwareRendering ? 850_000 : 1_450_000;
    const limit = this.framing === "default" ? 1.5 : Math.sqrt(pixelBudget / (width * height));
    const ratio = Math.min(devicePixelRatio, this.framing === "default" ? 1.5 : 1.25, limit);
    const canvas = this.renderer.domElement;
    if (canvas.width !== Math.floor(width * ratio) || canvas.height !== Math.floor(height * ratio) || this.renderer.getPixelRatio() !== ratio) {
      this.renderer.setDrawingBufferSize(width, height, ratio);
    }
    if (this.monitorEffects) {
      const header = this.host.parentElement?.querySelector<HTMLElement>("header.topbar");
      const top = header?.offsetHeight ?? this.framingTop;
      this.monitorEffects.resize(width, height, canvas.width, canvas.height, this.framingRight, top);
    }
    this.invalidate();
  };

  private updateCameraProjection() {
    const { x: width, y: height } = this.viewportSize;
    const aspect = width / height;
    let half: number;
    let horizontalShift = 0;
    let verticalShift: number;
    if (this.framing === "monitor" && width > 780) {
      const right = this.framingRight;
      const left = Math.min(144, right * .3);
      const top = this.framingTop;
      const bottom = height - Math.min(32, height * .08);
      const fit = this.monitorFit;
      half = Math.max(
        Math.max(this.compactLayout ? 1.8 : 3.9, fit.halfWidth + .28) * width / (right - left),
        (fit.halfHeight + .28) * width / (bottom - top),
      );
      const overview = 1 - this.monitorFocus;
      // Place the projected center in the clear part of the viewport, but keep the full scene canvas.
      horizontalShift = fit.centerX * overview + half * (1 - (left + right) / width) / this.camera.zoom;
      verticalShift = fit.centerY * overview + half / aspect * ((top + bottom) / height - 1) / this.camera.zoom;
    } else if (this.framing === "trace" && width > 960) {
      const right = this.framingRight;
      const top = this.framingTop;
      half = Math.max(.88 * width / right, .65 * width / (height - top));
      horizontalShift = half * (1 - right / width) / this.camera.zoom;
      verticalShift = half * top / width / this.camera.zoom;
    } else if (this.framing === "editor") {
      half = this.compactLayout ? Math.max(2.25, 1.55 * aspect) : Math.max(4.0, 2.05 * aspect);
      verticalShift = 0;
    } else {
      const compactMonitor = this.framing === "monitor" && this.compactLayout && this.framingRight >= width * .75;
      const sceneWidth = compactMonitor ? 4.8 : this.compactLayout && width > 780 ? 5.4
        : this.framing === "monitor" ? 8.6 : 8.18;
      half = this.framing === "trace" ? Math.max(.88, .65 * aspect) : sceneWidth / 2;
      const shiftRatio = this.framing === "monitor" ? .20 : 0;
      verticalShift = shiftRatio * half / aspect;
    }
    this.camera.left = -half + horizontalShift;
    this.camera.right = half + horizontalShift;
    this.camera.top = half / aspect + verticalShift;
    this.camera.bottom = -half / aspect + verticalShift;
    this.camera.near = 0.05;
    this.camera.far = 110;
    this.camera.updateProjectionMatrix();
    this.projectedZoom = this.camera.zoom;
  }

  private traceOrigin() {
    return this.device("robot")?.group.getWorldPosition(this.position) ?? this.position.fromArray(PROCESS.robotBase.position);
  }

  resetView(animate = false) {
    if (animate) this.monitorIntroInterrupted = true;
    const position = new Vector3();
    const target = new Vector3();
    if (this.framing === "trace") {
      const pivot = this.traceOrigin();
      target.set(.20, .22, 0).add(pivot);
      position.set(2.4, 1.65, 4.7).add(pivot);
    } else if (this.editor) {
      position.set(4.7, 6.5, 9.7);
      target.set(this.compactLayout ? 0 : .42, .68, 0);
    } else if (this.framing === "monitor") {
      const view = this.compactLayout ? workbenchView : lineView;
      position.copy(view.position);
      target.copy(view.target);
    } else {
      position.set(2.5, 6.0, 9.5);
      target.set(1.02, .68, 0);
    }
    this.moveView(position, target, { duration: animate ? 650 : 0 });
  }

  setFraming(framing: Framing) {
    if (this.framing === framing) return;
    const editorChanged = (this.framing === "editor") !== (framing === "editor");
    const reset = this.framing === "trace" || framing === "trace" || (!this.editor && (this.framing === "monitor" || framing === "monitor"));
    this.framing = framing;
    this.nextMonitorDrawAt = -Infinity;
    this.highlightedStage = null;
    const stage = getComputedStyle(this.host);
    const background = stage.getPropertyValue("--iot-scene-background").trim();
    const monitor = framing === "monitor";
    const studioLighting = framing !== "default";
    const studioEffects = monitor || framing === "trace";
    this.monitorEntryPending = monitor;
    this.monitorIntroInterrupted = false;
    this.monitorIntroArmed = false;
    this.scene.background = studioEffects ? null : new Color(background);
    this.scene.fog?.color.set(background);
    this.floorColor = stage.getPropertyValue("--iot-scene-floor").trim();
    this.ambient.intensity = studioLighting ? .12 : .18;
    this.hemisphere.intensity = studioLighting ? .56 : .78;
    this.fillLight.intensity = studioLighting ? .42 : .72;
    this.rimLight.intensity = studioLighting ? .88 : 1.14;
    this.keyLight.color.set(studioLighting ? "#fffaf0" : "#fff4e8");
    this.keyLight.intensity = studioLighting ? 1.62 : 1.98;
    this.scene.environmentIntensity = studioLighting ? .68 : 1.05;
    this.renderer.toneMappingExposure = studioLighting ? .96 : 1.20;
    if (studioEffects) void this.loadStudioEffects();
    else {
      this.monitorEffects?.dispose();
      this.monitorEffects = null;
    }
    this.updateStageVisibility();
    if (monitor) this.updateMonitorLayout();
    this.lastTime = -1;
    this.traceKey = "";
    if (reset) this.resetView();
    else this.resize();
    if (editorChanged) this.syncVisibility();
  }

  private async loadStudioEffects() {
    try {
      const { MonitorEffects } = await import("./MonitorEffects");
      if (this.destroyed || this.monitorEffects || (this.framing !== "monitor" && this.framing !== "trace")) return;
      this.monitorEffects = new MonitorEffects(this.host, this.scene);
      if (this.framing === "trace") this.monitorEffects.setTraceFloor(this.traceOrigin());
      else {
        this.updateMonitorLayout();
        if (this.last) this.updateMonitorStage(this.last);
      }
      this.grid.visible = false;
      this.resize();
    } catch (error) {
      console.warn("Unable to initialize monitor effects", error);
    }
  }

  private updateMonitorLayout() {
    if (this.framing !== "monitor") return;
    const view = this.compactLayout ? workbenchView : lineView;
    const bounds = new Box3();
    const part = new Box3();
    const devices: DeviceLabel[] = [];
    let table: Object3D | null = null;
    for (const item of this.sceneObjects.values()) {
      const origin = worldAnchor(item, this.position);
      if (!origin) continue;
      bounds.union(part.setFromObject(item.visual));
      const { kind } = item.asset;
      if (!table && kind === "table") table = item.visual;
      if (!this.monitorEffects || part.isEmpty() || kind === "table") continue;

      const anchor = part.getCenter(new Vector3());
      anchor.y = lerp(part.min.y, part.max.y, deviceLabelHeight[kind]);
      if (kind === "robot") {
        anchor.x = origin.x;
        anchor.z = origin.z;
      }
      const { id, label } = item.instance;
      const name = item.asset.id === "abb-irb120" && label === item.asset.label ? "ABB 机器人" : label;
      devices.push({ id, name, kind, object: item.group, anchor: item.group.worldToLocal(anchor) });
    }
    const { target, right, up } = view;
    const center = bounds.isEmpty() ? new Vector3() : bounds.getCenter(new Vector3()).sub(target);
    const size = bounds.getSize(new Vector3());
    const halfExtent = (axis: Vector3) => (Math.abs(axis.x) * size.x + Math.abs(axis.y) * size.y + Math.abs(axis.z) * size.z) / 2;
    this.monitorFit = {
      centerX: center.dot(right), centerY: center.dot(up),
      halfWidth: halfExtent(right), halfHeight: halfExtent(up),
    };
    this.monitorEffects?.setLayout(table, devices);
    this.updateCameraProjection();
    this.invalidate();
  }

  private updateMonitorStage(frame: Frame | null) {
    if (this.framing !== "monitor" || !this.monitorEffects) return;
    if (!frame || frame.stageIndex < 0) {
      this.monitorEffects.setStage(null, [0, 0, 0], "", false, 0);
      return;
    }
    const index = this.highlightedStage ?? frame.stageIndex;
    const step = STEPS[index];
    const stage = monitorStages[step?.id];
    if (!stage) return;
    const active = index === frame.stageIndex;
    const station = stage.station ?? stage.kind;
    const position = worldAnchor(this.device(active ? stage.kind : station), this.hudPosition);
    this.monitorEffects.setStage(position, stage.size, step.label, !!stage.warm, frame.elapsed);
  }

  highlightStage(index: number | null) {
    if (this.framing !== "monitor") return;
    this.highlightedStage = index;
    if (this.last) this.updateMonitorStage(this.last);
    this.invalidate();
  }

  focusStage(index: number) {
    const stage = monitorStages[STEPS[index]?.id];
    if (this.framing !== "monitor" || !stage) return;
    const station = stage.station ?? stage.kind;
    const target = worldAnchor(this.device(station), new Vector3());
    if (!target) return;
    target.y += stage.size[1] * .32;
    this.focusMonitorTarget(target);
  }

  focusRobot() {
    const robot = this.device("robot");
    const target = worldAnchor(robot, new Vector3());
    if (this.framing !== "monitor" || !robot || !target) return false;
    const bounds = new Box3().setFromObject(robot.visual);
    if (!bounds.isEmpty()) target.y = (bounds.min.y + bounds.max.y) / 2;
    this.focusMonitorTarget(target);
    return true;
  }

  private focusMonitorTarget(target: Vector3) {
    this.monitorIntroInterrupted = true;
    const position = this.camera.position.clone().sub(this.orbit.target).add(target);
    this.moveView(position, target, { zoom: 1.85, focus: 1, duration: 380 });
  }

  private prepareMonitorIntro() {
    if (this.monitorIntroInterrupted || this.reducedMotion.matches || this.monitorFit.halfHeight === 0) return;

    const view = this.compactLayout ? workbenchView : lineView;
    const start = view.position.clone().sub(view.target)
      .applyAxisAngle(verticalAxis, Math.PI / 6).add(view.target);
    this.moveView(start, view.target, { zoom: .93 });
    this.monitorIntroArmed = true;
  }

  startMonitorIntro() {
    if (!this.monitorIntroArmed) return;
    this.monitorIntroArmed = false;
    if (this.monitorIntroInterrupted || this.framing !== "monitor") return;
    const view = this.compactLayout ? workbenchView : lineView;
    this.moveView(view.position, view.target, {
      duration: 1450, ease: progress => 1 - (1 - progress) ** 2.5,
    });
  }

  private moveView(position: Vector3, target: Vector3, { zoom = 1, focus = 0, duration = 0, ease = smooth } = {}) {
    const from = duration > 0 && !this.reducedMotion.matches ? {
      target: this.orbit.target.clone(),
      offset: new Spherical().setFromVector3(this.camera.position.clone().sub(this.orbit.target)),
      zoom: this.camera.zoom, focus: this.monitorFocus,
    } : null;
    this.cancelViewTransition();

    // Drain pending orbit inertia before applying the new pose.
    const damping = this.orbit.enableDamping;
    this.orbit.enableDamping = false;
    this.orbit.update();
    this.orbit.enableDamping = damping;

    if (!from) {
      this.orbit.target.copy(target);
      this.camera.position.copy(position);
      this.camera.zoom = zoom;
      this.monitorFocus = focus;
      this.orbit.update();
      this.resize();
      return;
    }

    const offset = new Spherical().setFromVector3(position.clone().sub(target));
    const turn = offset.theta - from.offset.theta;
    offset.theta = from.offset.theta + Math.atan2(Math.sin(turn), Math.cos(turn));
    this.viewTransition = {
      start: performance.now(), duration, ease, from, to: { target, offset, zoom, focus },
    };
    this.applyViewTransition(0);
    this.orbit.update();
  }

  private cancelViewTransition = () => { this.viewTransition = null; };

  private interruptView = () => {
    this.monitorIntroInterrupted = true;
    this.cancelViewTransition();
  };

  private applyViewTransition(progress: number) {
    const view = this.viewTransition;
    if (!view) return;
    const blend = view.ease(progress);
    const { from, to } = view;
    this.orbit.target.lerpVectors(from.target, to.target, blend);
    this.camera.position.setFromSphericalCoords(
      lerp(from.offset.radius, to.offset.radius, blend),
      lerp(from.offset.phi, to.offset.phi, blend),
      lerp(from.offset.theta, to.offset.theta, blend),
    ).add(this.orbit.target);
    this.camera.zoom = lerp(from.zoom, to.zoom, blend);
    this.monitorFocus = lerp(from.focus, to.focus, blend);
    this.updateCameraProjection();
    if (progress === 1) this.cancelViewTransition();
    this.invalidate();
  }

  private updateStageVisibility() {
    const trace = this.framing === "trace";
    const monitor = this.framing === "monitor";
    this.assembly.visible = !monitor || (this.matteFinish && !this.robotOnly);
    for (const item of this.sceneObjects.values()) item.visual.visible = !trace || (item.asset.kind === "robot" && item.instance.driven);
    const origin = trace ? this.traceOrigin() : null;
    if (origin) this.monitorEffects?.setTraceFloor(origin);
    const baseY = origin?.y ?? 0;
    this.stageFloor.material.color.set(this.floorColor);
    this.stageFloor.material.envMapIntensity = 0.10;
    this.stageFloor.visible = !monitor && !trace;
    this.shadowFloor.visible = monitor || trace;
    this.shadowFloor.position.y = baseY - 0.026;
    this.path.material.size = trace ? 5.2 : 4.4;
    this.stageFloor.position.y = baseY - 0.027;
    this.grid.visible = !monitor && !trace;
    this.grid.position.y = baseY - 0.025;
    if (this.fixture) this.fixture.visible = !trace && Boolean(this.device("pcb")?.instance.visible);
    this.stageTraceDirty = true;
    this.path.geometry.setDrawRange(0, 0);
    this.renderer.shadowMap.needsUpdate = true;
    this.invalidate();
  }

  setPresentation(read: () => Frame | null, history: Cycle | null, trace: boolean) {
    this.read = read;
    if (history !== this.history) {
      this.lastTime = -1;
      this.releaseGantryFeedback();
    }
    this.history = history;
    this.visiblePath = trace;
    this.path.visible = trace && !this.editor;
    if (!this.editor) this.invalidate();
  }

  setStageSamples(samples: readonly Frame[]) {
    const prior = this.stageSamples;
    if (prior.length === samples.length && prior[0] === samples[0] && prior.at(-1) === samples.at(-1)) return;
    this.stageSamples = samples;
    this.stageTraceDirty = true;
    this.lastTime = -1;
    if (!samples.length && this.framing === "trace") {
      this.path.geometry.setDrawRange(0, 0);
      this.invalidate();
    }
  }

  setEditor(editor: boolean, selected: readonly string[], tool: Tool, snap: boolean) {
    if (editor !== this.editor) {
      this.editor = editor;
      this.lastTime = -1;
      if (editor) this.restorePose();
      else this.preview = null;
      this.resetView();
    }
    this.tool = tool;
    this.snap = snap;
    this.path.visible = this.visiblePath && !editor;
    this.controls.setMode(tool);
    this.controls.setTranslationSnap(snap ? 0.01 : null);
    this.controls.setRotationSnap(snap ? Math.PI / 180 * 5 : null);
    this.select(selected);
  }

  private clearSelection() {
    for (const box of this.selection.children as BoxHelper[]) box.dispose();
    this.selection.clear();
  }

  private select(ids: readonly string[]) {
    this.selectedIds = ids;
    this.selectedId = ids.length === 1 ? ids[0] : null;
    this.clearSelection();
    const visible = (item: Drawn) => {
      for (let group: Object3D | null = item.group; group; group = group.parent) if (!group.visible) return false;
      return true;
    };
    const items = this.editor ? ids.map(id => this.sceneObjects.get(id)).filter((item): item is Drawn => !!item && visible(item)) : [];
    const selectionColor = getEffectiveTheme() === "dark" ? "#fffa00" : "#161616";
    for (const item of items) this.selection.add(new BoxHelper(item.visual, selectionColor));
    const object = this.selectedId ? items[0]?.group : undefined;
    if (object) {
      if (this.controls.object !== object) this.controls.attach(object);
    } else this.controls.detach();
    this.selection.visible = items.length > 0;
    if (this.preview && this.preview.ids !== ids && this.preview.ids.some(id => !ids.includes(id))) {
      this.preview = null;
      this.restorePose();
    }
    this.invalidate();
  }

  async setBundle(bundle: SceneBundle, robotOnly: boolean, matteFinish: boolean) {
    const generation = ++this.loadGeneration;
    const prior = this.bundle;
    if (prior && this.robotOnly === robotOnly && this.matteFinish === matteFinish && prior.files === bundle.files && prior.document.assets === bundle.document.assets &&
        this.sceneObjects.size === bundle.document.instances.length &&
        bundle.document.instances.every(instance => {
          const entry = this.sceneObjects.get(instance.id);
          // Parent and drive changes can change the gripper, conveyor and trace-view meshes.
          return entry?.asset.id === instance.assetId && entry.instance.parentId === instance.parentId &&
            entry.instance.driven === instance.driven;
        })) {
      this.bundle = bundle;
      if (prior.document.instances !== bundle.document.instances || prior.document.anchors !== bundle.document.anchors) this.applyInstances(bundle);
      // Reusing the assembly also clears progress from an interrupted load.
      this.handlers.onLoad(0, 0);
      return;
    }
    const used = bundle.document.assets.filter(asset => bundle.document.instances.some(i => i.assetId === asset.id));
    const types = new Map(used.map(asset => [asset.id, asset]));
    const visibleAssets = new Set(bundle.document.instances
      .filter(instance => !robotOnly || (instance.driven && types.get(instance.assetId)?.kind === "robot"))
      .map(instance => instance.assetId));
    const models = used.filter(asset => asset.filename && visibleAssets.has(asset.id));
    let loaded = 0;
    this.handlers.onLoad(loaded, models.length);
    try {
      const prototypes = new Map(await Promise.all(models.map(async asset => {
        try {
          const master = await fetchModel(asset, bundle, matteFinish);
          if (generation === this.loadGeneration && !this.destroyed) this.handlers.onLoad(++loaded, models.length);
          return [asset.id, master] as const;
        } catch {
          throw new Error("无法加载 " + asset.label + "（" + asset.filename + "）");
        }
      })));
      if (generation !== this.loadGeneration || this.destroyed) return;
      this.clearAssembly();
      this.bundle = bundle;
      this.robotOnly = robotOnly;
      this.matteFinish = matteFinish;
      for (const instance of bundle.document.instances) {
        const asset = types.get(instance.assetId)!;
        const group = new Group();
        group.name = instance.label;
        group.userData.instanceId = instance.id;
        const visible = !robotOnly || (asset.kind === "robot" && instance.driven);
        const pcb = visible && asset.kind === "pcb" ? new Board() : undefined;
        // Other instances keep their transform hierarchy in the trace view.
        const visual = visible ? pcb?.shape ?? makeVisual(asset, prototypes.get(asset.id)!, instance) : new Group();
        const { filename } = asset;
        visual.traverse(object => {
          if (object instanceof Mesh) {
            object.castShadow = robotOnly || !matteFinish || !instance.driven;
            object.receiveShadow = true;
            if (filename) {
              object.material = Array.isArray(object.material)
                ? object.material.map(material => this.metalFinish(material, filename))
                : this.metalFinish(object.material, filename);
            }
          }
        });
        group.add(visual);
        this.sceneObjects.set(instance.id, { group, visual, instance, asset, pcb, action: visible ? actionFor(asset, visual, instance) : undefined });
      }
      this.applyInstances(bundle);
    } catch (error) {
      if (!this.destroyed && generation === this.loadGeneration) {
        this.handlers.onLoad(loaded, models.length, error instanceof Error ? error.message : "3D 场景加载失败");
      }
    }
  }

  private clearAssembly() {
    this.clearLiveAbbTracking();
    this.gantryFollower.reset();
    this.controls.detach();
    if (this.fixture) {
      this.fixture.geometry.dispose();
      this.fixture.material.dispose();
      this.fixture = null;
    }
    for (const entry of this.sceneObjects.values()) {
      if (entry.action instanceof Conveyor || entry.action instanceof Dispenser ||
          entry.action instanceof VisionCamera || entry.action instanceof Robot) entry.action.dispose();
      entry.pcb?.dispose();
    }
    for (const finish of this.finishes.values()) finish.dispose();
    this.finishes.clear();
    this.assembly.clear();
    this.sceneObjects.clear();
  }

  private metalFinish(material: Material, filename: string): Material {
    if (!(material instanceof MeshStandardMaterial)) return material;
    const key = filename + "/" + material.name;
    const roughnessFactor = metalFinishes.get(key);
    const isMattePart = matteParts.has(key);
    if (roughnessFactor === undefined && !(this.matteFinish && (isMattePart || filename))) return material;
    let finish = this.finishes.get(material);
    if (!finish) {
      finish = material.clone();
      finish.roughness = Math.max(0.18, material.roughness * (roughnessFactor ?? 1));
      if (this.matteFinish) {
        const bench = filename === "工作台.glb";
        const shell = key === "ABB 机器人.glb/ABB_IRB120_PBR_Atlas";
        if (shell) {
          finish.color.multiply(new Color("#cad3de"));
          finish.roughness = clamp(material.roughness * 0.78, 0.34, 0.46);
          finish.metalness = Math.min(material.metalness, 0.14);
          finish.envMapIntensity = 0.88;
          if (finish instanceof MeshPhysicalMaterial) {
            finish.clearcoat = Math.max(finish.clearcoat, 0.22);
            finish.clearcoatRoughness = 0.28;
            finish.specularIntensity = Math.max(finish.specularIntensity, 0.50);
          }
          if (!finish.normalMap && !finish.bumpMap) {
            this.matteBump ??= matteBumpTexture();
            finish.bumpMap = this.matteBump;
            finish.bumpScale = 0.0018;
          }
        } else if (isMattePart) {
          finish.color.multiply(new Color("#8d99a8"));
          finish.roughness = Math.max(finish.roughness, 0.62);
          finish.metalness = Math.min(finish.metalness, 0.22);
          finish.envMapIntensity = 0.72;
        } else if (bench && roughnessFactor !== undefined) {
          finish.color.multiply(new Color("#b8c3d0"));
          finish.roughness = clamp(material.roughness * 0.92, 0.52, 0.68);
          finish.metalness = Math.min(material.metalness, 0.30);
          finish.envMapIntensity = 0.56;
          if (finish instanceof MeshPhysicalMaterial) finish.specularIntensity = 0.24;
          finish.customProgramCacheKey = () => "workbench-soft-t-slot";
          finish.onBeforeCompile = (shader) => {
            shader.fragmentShader = shader.fragmentShader.replace(
              "#include <map_fragment>",
              `#include <map_fragment>
              float benchLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(benchLuma * 0.55 + 0.30), 0.52);`
            );
          };
        } else if (roughnessFactor !== undefined) {
          const head = filename === "相机.glb" || filename === "胶筒.glb" || key === "ABB 机器人.glb/Gripper_Machined_Aluminium";
          finish.color.multiply(new Color(head ? "#bac6d4" : "#aebbc9"));
          finish.roughness = clamp(material.roughness * roughnessFactor, 0.26, 0.44);
          finish.metalness = Math.max(finish.metalness, 0.74);
          finish.envMapIntensity = 0.98;
          if (finish instanceof MeshPhysicalMaterial) finish.specularIntensity = Math.max(finish.specularIntensity, 0.56);
        } else {
          finish.color.multiply(new Color("#c8d2de"));
          finish.envMapIntensity = 0.82;
        }
        if (finish.normalMap) finish.normalScale.multiplyScalar(1.16);
      }
      this.finishes.set(material, finish);
    }
    return finish;
  }

  private applyInstances(bundle: SceneBundle) {
    const compactLayout = this.sceneObjects.get(DEFAULT_WORKBENCH_ID)?.asset.kind === "table";
    const layoutChanged = this.compactLayout !== compactLayout;
    this.compactLayout = compactLayout;
    for (const i of bundle.document.instances) {
      const entry = this.sceneObjects.get(i.id)!;
      const parent = i.parentId ? this.sceneObjects.get(i.parentId)?.group : undefined;
      if (entry.group.parent !== (parent ?? this.assembly)) (parent ?? this.assembly).add(entry.group);
      entry.instance = i;
      entry.group.position.fromArray(i.position);
      entry.group.quaternion.fromArray(i.rotation);
      entry.group.scale.fromArray(i.scale);
      entry.group.visible = i.visible;
    }
    const pcb = this.device("pcb");
    if (!this.compactLayout && pcb?.pcb && pcb.group.parent) {
      if (!this.fixture) {
        this.fixture = new Mesh(new BoxGeometry(0.225, 0.044, 0.16),
          new MeshStandardMaterial({ color: "#486477", metalness: 0.52, roughness: 0.38 }));
        this.fixture.name = "PCB 定位工装";
        this.fixture.castShadow = true;
        this.fixture.receiveShadow = true;
      }
      pcb.group.parent.add(this.fixture);
      this.fixture.position.fromArray(pcb.instance.position);
      this.fixture.position.y -= 0.026;
      this.fixture.visible = pcb.instance.visible;
    } else if (this.fixture) this.fixture.visible = false;
    this.assembly.updateMatrixWorld(true);
    this.calibrateWorkpiece();
    this.updateStageVisibility();
    this.updateMonitorLayout();
    this.select(this.selectedIds);
    if (this.framing === "trace" || layoutChanged) this.resetView();
    this.layoutGeneration++;
    this.ioPoseDirty = true;
    this.lastTime = -1;
    this.renderer.shadowMap.needsUpdate = true;
    this.invalidate();
  }

  private device(kind: AssetKind) {
    for (const item of this.sceneObjects.values()) if (item.asset.kind === kind && item.instance.driven) return item;
    return undefined;
  }

  private calibrateWorkpiece() {
    const pcb = this.device("pcb");
    const owner = pcb?.group.parent;
    const robot = this.device("robot");
    const belt = this.device("belt");
    const uv = this.device("uv");
    const glue = this.device("glue")?.action;
    const camera = this.device("camera")?.action;
    const gantry = this.device("gantry");
    this.workpieceMotion = undefined;
    if (this.compactLayout && pcb && owner && robot?.action instanceof Robot && robot.action.workpieceGrip &&
        belt?.action instanceof Conveyor && uv?.action instanceof Conveyor && glue instanceof Dispenser) {
      this.workpieceMotion = new WorkpieceMotion(owner, { ...robot, action: robot.action },
        { ...belt, action: belt.action }, { ...uv, action: uv.action }, glue,
        gantry?.action instanceof Gantry ? { ...gantry, action: gantry.action } : undefined,
        camera instanceof VisionCamera ? camera : undefined, pcb.instance.scale);
    }
  }

  private restorePose(preserveGantryFeedback = false) {
    this.clearLiveAbbTracking();
    if (!preserveGantryFeedback) this.gantryFollower.reset();
    const gantryPose = this.gantryFollower.currentPose;
    this.ioPoseDirty = true;
    this.ioTravel.belt = this.ioTravel.uv = 0;
    for (const item of this.sceneObjects.values()) {
      item.group.position.fromArray(item.instance.position);
      item.group.quaternion.fromArray(item.instance.rotation);
      const action = item.action;
      if (action instanceof Robot) {
        action.setJointAngles([0, 0, 0, 0, 0, 0]);
        action.setOpening(0.75);
      } else if (action instanceof Gantry) {
        const feedback = item.instance.driven ? gantryPose : undefined;
        action.setX(feedback?.x ?? 0);
        action.setY(feedback?.y ?? 0);
        action.setOpening(0.5);
      } else if (action instanceof VisionCamera) action.setFlash(false);
      else if (action instanceof Dispenser) {
        action.setDispensing(false);
        action.setResinEndpoint(null);
      }
      else if (action instanceof Conveyor) {
        action.setActive(false); action.setTravel(0); action.setGuideOpening(0);
        action.setInfrared(false); action.setDirection(false);
      }
      item.pcb?.coat(0, false);
    }
    this.editorPoseChanged();
  }

  previewSelected() {
    if (this.selectedIds.length && this.editor) {
      this.restorePose();
      this.preview = { ids: this.selectedIds, time: performance.now() };
      this.invalidate();
    }
  }

  private previewAction(time: number) {
    const preview = this.preview;
    if (!preview) return;
    const phase = (time - preview.time) / 1900;
    if (phase >= 1) {
      this.preview = null;
      this.restorePose();
      return;
    }
    const amount = Math.sin(phase * Math.PI);
    for (const id of preview.ids) {
      const action = this.sceneObjects.get(id)?.action;
      if (action instanceof Robot) {
        action.setJointAngles([25 * amount, 26 * amount, -24 * amount, 14 * amount, 0, 0]);
      } else if (action instanceof Gantry) {
        action.setX(0.22 * amount); action.setY(0.15 * amount); action.setOpening(amount);
      } else if (action instanceof VisionCamera) action.setFlash(phase > 0.2 && phase < 0.65);
      else if (action instanceof Dispenser) action.setDispensing(phase < 0.7);
      else if (action instanceof Conveyor) {
        action.setTravel(phase * 0.67); action.setGuideOpening(amount); action.setActive(phase < 0.75);
      }
    }
    this.invalidate();
  }

  private apply(frame: Frame) {
    const robot = this.device("robot")?.action;
    if (robot instanceof Robot) {
      this.trace(frame, robot);
      this.setRobotPose(robot, frame);
      if (frame.abb.opening !== undefined && (this.framing !== "monitor" || frame.source !== "live")) {
        robot.setOpening(frame.abb.opening);
      }
    }
    if (frame.source === "simulation") this.applySimulation(frame, robot);
    this.last = frame;
    this.lastTime = frame.elapsed;
    this.updateMonitorStage(frame);
    this.invalidate();
  }

  private applyMonitorBlueprint(time: number, gantryPose?: GantryPose, infeed?: InfeedSignals): boolean {
    const data = this.handlers.readBlueprint?.();
    const program = data?.program;
    const run = data?.run;
    const mode = run?.mode ?? (data?.ioDebugEnabled ? "debug" : "plc");
    const allowed = mode === "debug" ? Boolean(data?.ioDebugEnabled) : !data?.ioDebugEnabled;
    if (!allowed || !program || !run || run.state === "idle" || !program.steps.length) {
      if (this.blueprintActive) {
        this.blueprintActive = false;
        this.lastBlueprintStepKey = "";
        this.blueprintRunner.clear();
        this.restorePose(mode === "plc");
        this.updateMonitorStage(null);
        this.handlers.onBlueprintTelemetry?.(null);
      }
      return false;
    }

    const pcb = this.device("pcb");
    const parent = pcb?.group.parent ?? this.assembly;
    const robotEntry = this.device("robot");
    const beltEntry = this.device("belt");
    const uvEntry = this.device("uv");
    const glueAction = this.device("glue")?.action;
    const cameraAction = this.device("camera")?.action;
    const gantryEntry = this.device("gantry");

    const scene: ChoreographyScene = {
      parent,
      robot: robotEntry?.action instanceof Robot ? { group: robotEntry.group, action: robotEntry.action } : undefined,
      belt: beltEntry?.action instanceof Conveyor ? { group: beltEntry.group, action: beltEntry.action } : undefined,
      uv: uvEntry?.action instanceof Conveyor ? { group: uvEntry.group, action: uvEntry.action } : undefined,
      glue: glueAction instanceof Dispenser ? glueAction : undefined,
      camera: cameraAction instanceof VisionCamera ? cameraAction : undefined,
      gantry: gantryEntry?.action instanceof Gantry
        ? { group: gantryEntry.group, action: gantryEntry.action, feedback: mode === "plc" ? gantryPose : undefined }
        : undefined,
      pcb: pcb?.pcb ? { group: pcb.group, board: pcb.pcb, scale: pcb.instance.scale } : undefined,
      motion: this.workpieceMotion,
      compactLayout: this.compactLayout,
    };

    const liveJoints = mode === "plc"
      ? (this.last?.source === "live" ? this.last.abb.joints : this.handlers.readAbbLive?.()?.joints)
      : undefined;
    if (mode === "plc" && gantryPose) this.applyGantryFeedback(gantryPose, time);
    const telemetry = this.blueprintRunner.apply(
      scene,
      program,
      run,
      this.handlers.readConveyorDirections?.(),
      time,
      liveJoints,
      infeed,
    );
    if (!telemetry) return false;

    const wasActive = this.blueprintActive;
    this.blueprintActive = true;

    const stepKey = `${telemetry.mode}:${telemetry.state}:${telemetry.stepIndex}:${telemetry.waitingFor ?? ""}:${telemetry.activeSignals.join(",")}`;
    const infeedMoving = run.state !== "paused" && infeed && infeedRuns(infeed.requested, infeed.infeedArrived, infeed.uvArrived);
    if (!wasActive || telemetry.state === "running" || infeedMoving || stepKey !== this.lastBlueprintStepKey) {
      this.invalidate();
      if (time - this.lastShadowAt >= 180) {
        this.renderer.shadowMap.needsUpdate = true;
        this.lastShadowAt = time;
      }
    }

    if (this.monitorEffects) {
      const idx = this.highlightedStage ?? telemetry.stageIndex;
      const step = STEPS[idx];
      const stage = step ? monitorStages[step.id] : undefined;
      if (stage) {
        const active = idx === telemetry.stageIndex;
        const station = stage.station ?? stage.kind;
        const pos = worldAnchor(this.device(active ? stage.kind : station), this.hudPosition);
        this.monitorEffects.setStage(pos, stage.size, step.label, Boolean(stage.warm), telemetry.elapsed);
      }
    }

    if (!wasActive || stepKey !== this.lastBlueprintStepKey || time - this.lastBlueprintReportAt >= 100) {
      this.lastBlueprintStepKey = stepKey;
      this.lastBlueprintReportAt = time;
      this.handlers.onBlueprintTelemetry?.(telemetry);
    }
    return true;
  }

  private clearLiveAbbTracking() {
    this.abbLiveActive = false;
    this.abbLiveSmoothed = null;
    this.abbLiveTickAt = 0;
    this.abbLiveLastObservedAt = -1;
  }

  private applyLiveAbb(time: number) {
    const abbLive = this.handlers.readAbbLive?.() ?? null;
    const robot = this.device("robot")?.action;
    if (!abbLive || !(robot instanceof Robot)) {
      if (this.abbLiveActive) this.restorePose(true);
      return;
    }
    const target = abbLive.joints;
    const dt = this.abbLiveTickAt > 0 ? clamp((time - this.abbLiveTickAt) / 1000, 0, 0.1) : 0.016;
    this.abbLiveTickAt = time;
    let moved = !this.abbLiveActive;
    if (!this.abbLiveSmoothed || this.reducedMotion.matches) {
      this.abbLiveSmoothed = [...target] as JointAngles;
      moved = true;
    } else {
      const alpha = 1 - Math.exp(-dt * 18);
      for (let i = 0; i < 6; i++) {
        const diff = target[i] - this.abbLiveSmoothed[i];
        if (Math.abs(diff) > 0.005) {
          this.abbLiveSmoothed[i] = Math.abs(diff) < 0.03 ? target[i] : this.abbLiveSmoothed[i] + diff * alpha;
          moved = true;
        }
      }
    }
    if (moved) {
      robot.setJointAngles(this.abbLiveSmoothed, "controller");
      if (time - this.lastShadowAt >= 180) {
        this.renderer.shadowMap.needsUpdate = true;
        this.lastShadowAt = time;
      }
      this.invalidate();
    }
    const observedAt = abbLive.observedAtMs ?? 0;
    if (this.visiblePath && (moved || observedAt !== this.abbLiveLastObservedAt)) {
      const key = "abb-live/" + this.layoutGeneration;
      if (this.traceKey !== key) {
        this.traceKey = key;
        this.count = 0;
        this.lastPoint.set(99, 99, 99);
      }
      const prevCount = this.count;
      robot.tcp.getWorldPosition(this.position);
      this.appendPoint(this.position, 0.00004);
      if (this.count !== prevCount) {
        this.path.geometry.setDrawRange(0, this.count);
        this.path.geometry.getAttribute("position").needsUpdate = true;
      }
    }
    this.abbLiveLastObservedAt = observedAt;
    this.abbLiveActive = true;
  }

  private releaseGantryFeedback() {
    if (!this.gantryFollower.reset()) return;
    const gantry = this.device("gantry")?.action;
    if (gantry instanceof Gantry) {
      gantry.setX(0);
      gantry.setY(0);
      this.ioPoseDirty = true;
      this.editorPoseChanged();
    }
  }

  private applyGantryFeedback(pose: GantryPose, time: number) {
    const gantry = this.device("gantry")?.action;
    if (!(gantry instanceof Gantry)) return;
    const movedX = pose.x !== undefined && gantry.setX(pose.x);
    const movedY = pose.y !== undefined && gantry.setY(pose.y);
    if (!movedX && !movedY) return;
    if (time - this.lastShadowAt >= 180) {
      this.renderer.shadowMap.needsUpdate = true;
      this.lastShadowAt = time;
    }
    this.invalidate();
  }

  private applyMonitorIo(time: number, opening: number | undefined, debug: boolean,
    points: readonly IoPointStatus[] | undefined, infeed: InfeedSignals) {
    const reset = this.ioPoseDirty;
    if (reset || points !== this.ioPoints) {
      const signals = new Map(points?.map(point => [point.action, point.active]));
      for (const action of this.ioActions.keys()) {
        if (!signals.has(action)) this.setIoAction(action, undefined, debug);
      }
      for (const [action, active] of signals) {
        if (reset || active !== this.ioActions.get(action)) this.setIoAction(action, active, debug);
      }
      this.ioActions = signals;
      this.ioPoints = points;
    }
    const gripped = this.ioActions.get("robot-gripper");
    const targetOpening = gripped === undefined ? opening ?? .75 : gripped ? PROCESS.robotClosedOpening : .9;
    if (reset || this.ioOpening !== targetOpening) {
      const robot = this.device("robot")?.action;
      if (robot instanceof Robot) {
        robot.setOpening(targetOpening);
        this.editorPoseChanged();
      }
      this.ioOpening = targetOpening;
    }
    const belt = this.device("belt")?.action;
    const uv = this.device("uv")?.action;
    const directions = this.handlers.readConveyorDirections?.();
    // Ordinary conveyor forward runs +Z -> -Z (belt local -X).
    const infeedNegativeAxis = directions?.infeed !== "reverse";
    const uvReverse = directions?.uv === "reverse";
    if (belt instanceof Conveyor && belt.setDirection(infeedNegativeAxis)) this.invalidate();
    if (uv instanceof Conveyor && uv.setDirection(uvReverse)) this.invalidate();
    const elapsed = Math.min((time - this.ioTickAt) / 1000, .05);
    this.ioTickAt = time;
    if (!this.reducedMotion.matches) {
      const infeedOn = infeedRuns(infeed.requested, infeed.infeedArrived, infeed.uvArrived);
      const uvOn = Boolean(this.ioActions.get("uv-belt"));
      const infeedSign = infeedNegativeAxis ? -1 : 1;
      const uvSign = uvReverse ? -1 : 1;
      const pcb = this.device("pcb");
      if (belt instanceof Conveyor && (reset || this.ioInfeedRunning !== infeedOn)) {
        this.ioInfeedRunning = infeedOn;
        belt.setGuideOpening(infeedOn ? .85 : 0);
        this.invalidate();
      }
      if (infeedOn && belt instanceof Conveyor) {
        const step = elapsed * INFEED_SPEED * infeedSign;
        this.moveIoBelt("belt", step);
        if (pcb) {
          const stops: number[] = [];
          if (this.ioActions.get("infeed-sensor") && belt.infraredStopX !== undefined) {
            stops.push(belt.infraredStopX);
          }
          const moved = belt.advanceWorkpiece(pcb.group, step, stops);
          if (moved.moved && !this.ioActions.has("infeed-sensor")) {
            belt.setInfrared(moved.atSensor);
          }
        }
      }
      if (uvOn && uv instanceof Conveyor) {
        const step = elapsed * (this.compactLayout ? -.18 : .18) * uvSign;
        this.moveIoBelt("uv", step);
        if (pcb) {
          const stops: number[] = [];
          if (this.ioActions.get("uv-lamp") && uv.lampStopX !== undefined) {
            stops.push(uv.lampStopX);
          }
          if (this.ioActions.get("uv-sensor") && uv.infraredStopX !== undefined) {
            stops.push(uv.infraredStopX);
          }
          const moved = uv.advanceWorkpiece(pcb.group, step, stops);
          if (moved.moved && !this.ioActions.has("uv-sensor")) {
            uv.setInfrared(moved.atSensor);
          }
        }
      }
    }
    this.ioPoseDirty = false;
  }

  private moveIoBelt(kind: "belt" | "uv", distance: number) {
    const conveyor = this.device(kind)?.action;
    if (!(conveyor instanceof Conveyor)) return;
    this.ioTravel[kind] += distance;
    conveyor.setTravel(this.ioTravel[kind]);
    this.invalidate();
  }

  private setIoAction(action: string, active: boolean | undefined, debug: boolean) {
    switch (action) {
      case "infeed-sensor": {
        const belt = this.device("belt")?.action;
        if (belt instanceof Conveyor) belt.setInfrared(active === true);
        break;
      }
      case "uv-sensor": {
        const uv = this.device("uv")?.action;
        if (uv instanceof Conveyor) uv.setInfrared(active === true);
        break;
      }
      case "uv-lamp": {
        const uv = this.device("uv")?.action;
        if (uv instanceof Conveyor) uv.setActive(active === true);
        break;
      }
      case "camera-light": {
        const camera = this.device("camera")?.action;
        if (camera instanceof VisionCamera) camera.setFlash(active === true);
        break;
      }
      case "dispense-needle": {
        const dispenser = this.device("glue")?.action;
        if (dispenser instanceof Dispenser) dispenser.setDispensing(active === true);
        break;
      }
      case "gantry-x":
      case "gantry-y":
      case "gantry-gripper": {
        const gantry = this.device("gantry")?.action;
        if (gantry instanceof Gantry) {
          if (action !== "gantry-gripper" && !debug) return;
          if (action === "gantry-x") gantry.setX(active ? PROCESS.gantry.dropX : 0);
          else if (action === "gantry-y") gantry.setY(active ? PROCESS.gantry.dropY : 0);
          else if (active === undefined) gantry.setOpening(.5);
          else gantry.setOpening(active ? .12 : .9, this.compactLayout ? .0323 : 0);
        }
        break;
      }
      default: return;
    }
    this.editorPoseChanged();
  }

  private applySimulation(frame: SimulationFrame, robot?: Action) {
    const t = frame.elapsed;
    const gantry = this.device("gantry")?.action;
    const pcb = this.device("pcb");
    const uv = this.device("uv")?.action;
    const belt = this.device("belt")?.action;
    const glue = this.device("glue")?.action;
    const camera = this.device("camera")?.action;
    const infeedTravel = frame.plc.infeedTravel ?? infeedDistance * ramp(t, 0, schedule.infrared);
    const dispensing = t >= schedule.dispenseStart && t < schedule.dispenseEnd &&
      (frame.plc.dispensing ?? true);
    const motion = this.workpieceMotion;
    const gap = frame.plc.glueGap ?? frame.captures.some(capture => capture.captureSeq === 2 && capture.result === "ng");
    if (gantry instanceof Gantry) {
      const slide = PROCESS.gantry;
      const pick = clamp((slide.dropX - frame.plc.gantryX) / (slide.dropX - slide.pickX));
      const descent = clamp((slide.raisedY - frame.plc.gantryY) / (slide.raisedY - slide.pickY));
      gantry.setX(frame.plc.gantryX + (motion?.slideX ?? 0) * pick, !!motion);
      gantry.setY(frame.plc.gantryY + (motion?.slideY ?? 0) * pick * descent);
      gantry.setOpening(frame.plc.gantryOpening, this.compactLayout ? .0323 : 0);
    }
    if (camera instanceof VisionCamera) camera.setFlash(frame.captures.some(shot => shot.at !== null && t >= shot.at && t - shot.at < 0.25));
    if (glue instanceof Dispenser) {
      const align = ramp(t, schedule.dispenseAligned, schedule.dispenseAligned + .25);
      const retract = 1 - ramp(t, schedule.dispenseEnd, schedule.dispenseRetracted);
      glue.setNeedleExtension(align * retract);
    }
    if (uv instanceof Conveyor) {
      uv.setActive(frame.plc.uvLampOn);
      uv.setTravel(this.compactLayout ? -frame.plc.beltTravel : frame.plc.beltTravel);
      uv.setGuideOpening(t >= schedule.uvMove && t < schedule.uvEnd ? .85 : 0);
      uv.setInfrared(t >= schedule.uvEnd - .4 && t < schedule.gantryGrasp);
    }
    if (belt instanceof Conveyor) {
      belt.setTravel(infeedTravel);
      belt.setGuideOpening(t < schedule.robotGrasp + .8 ? .85 : 0);
      belt.setInfrared(frame.plc.infrared ?? (t >= schedule.infrared && t < schedule.robotGrasp));
    }
    if (pcb?.group.parent) {
      this.applyWorkpiece(pcb, pcb.group.parent, frame, infeedTravel, robot, gantry, motion);
      pcb.pcb?.coat(frame.plc.glueProgress, gap);
    }
    if (glue instanceof Dispenser) {
      const point = dispensing && pcb?.pcb ? pcb.pcb.resinPoint(frame.plc.glueProgress, gap, this.temp) : null;
      glue.setResinEndpoint(point);
    }
  }

  private applyWorkpiece(pcb: Drawn, parent: Object3D, frame: SimulationFrame, infeedTravel: number,
    robot: Action | undefined, gantry: Action | undefined, motion?: WorkpieceMotion) {
    const t = frame.elapsed;
    const points = this.compactLayout ? workpiece : PROCESS.legacyWorkpiece;
    const position = this.position;
    this.boardRotation.identity();
    if (t >= schedule.robotGrasp && t < schedule.robotRelease && robot instanceof Robot) {
      (robot.workpieceGrip ?? robot.tcp).getWorldPosition(position);
      const direction = robot.tcp.getWorldDirection(this.boardDirection);
      direction.y = 0;
      direction.normalize();
      if (!robot.workpieceGrip) position.addScaledVector(direction, PROCESS.robotGripOffset);
      parent.worldToLocal(position);
      this.boardRotation.setFromAxisAngle(verticalAxis, Math.atan2(direction.x, direction.z));
      this.boardRotation.premultiply(parent.getWorldQuaternion(this.parentRotation).invert());
    } else if (t >= schedule.gantryGrasp && t < schedule.gantryRelease && gantry instanceof Gantry && gantry.grip) {
      parent.worldToLocal(gantry.grip.getWorldPosition(position));
    } else {
      const travel = frame.plc.beltTravel;
      if (motion && t < schedule.robotRelease) {
        position.lerpVectors(motion.infeed, motion.pickup, clamp(infeedTravel / infeedDistance));
        this.boardRotation.setFromAxisAngle(verticalAxis, motion.infeedYaw);
      } else if (motion && t < schedule.gantryRelease) {
        const approach = clamp(travel / uvApproachDistance);
        if (travel < uvApproachDistance) position.lerpVectors(motion.uvEntry, motion.uvDwell, approach);
        else position.lerpVectors(motion.uvDwell, motion.uvExit, clamp((travel - uvApproachDistance) / uvExitDistance));
        this.boardRotation.setFromAxisAngle(verticalAxis, lerp(motion.deliveryYaw, motion.beltYaw, approach));
      } else if (t < schedule.robotRelease) {
        position.fromArray(points.infeed).lerp(this.temp.fromArray(points.infrared), clamp(infeedTravel / infeedDistance));
        if (this.compactLayout) this.boardRotation.setFromAxisAngle(verticalAxis, boardYaw(workpiece.infrared));
      } else if (t >= schedule.gantryRelease) {
        position.fromArray(points.outfeed);
      } else if (travel >= uvApproachDistance) {
        position.fromArray(points.uvDwell).lerp(this.temp.fromArray(points.gantryIn), clamp((travel - uvApproachDistance) / uvExitDistance));
      } else {
        const amount = clamp(travel / uvApproachDistance);
        position.fromArray(points.uvIn).lerp(this.temp.fromArray(points.uvDwell), amount);
        if (this.compactLayout) this.boardRotation.setFromAxisAngle(verticalAxis, uvDeliveryYaw * (1 - amount));
      }
      const reference = this.compactLayout ? points.infeed : points.fixture;
      // Imported preset copies may still use the original PCB origin.
      const originalPreset = this.compactLayout && pcb.instance.id === "pcb-01" &&
        pcb.instance.position.every((value, index) => value === workpiece.fixture[index]);
      if (!motion && !originalPreset) position.add(this.temp.fromArray(pcb.instance.position)).sub(this.temp.fromArray(reference));
    }
    pcb.group.position.copy(position);
    if (motion) pcb.group.quaternion.copy(this.boardRotation);
    else pcb.group.quaternion.fromArray(pcb.instance.rotation).premultiply(this.boardRotation);
  }

  private setRobotPose(robot: Robot, frame: Frame) {
    robot.setJointAngles(frame.abb.joints, frame.source === "live" ? "controller" : "model");
    if (frame.source === "simulation") this.workpieceMotion?.aim(frame);
  }

  private trace(frame: Frame, robot: Robot) {
    if (this.framing === "trace") {
      if (!this.stageTraceDirty) return;
      this.count = 0;
      this.lastPoint.set(Infinity, Infinity, Infinity);
      for (const sample of this.stageSamples) {
        if (sample.source === "live") this.position.fromArray(sample.abb.tcpM);
        else {
          this.setRobotPose(robot, sample);
          robot.tcp.getWorldPosition(this.position);
        }
        this.appendPoint(this.position, 0.000004);
      }
      this.path.geometry.setDrawRange(0, this.count);
      this.path.geometry.getAttribute("position").needsUpdate = true;
      this.stageTraceDirty = false;
      return;
    }
    const history = frame.source === "simulation" && this.history?.cycleId === frame.cycleId ? this.history : null;
    const key = frame.source + "/" + frame.cycleId + "/" + this.layoutGeneration + "/" + (history ? "history" : "stream");
    const switched = key !== this.traceKey;
    const movedBackward = this.last?.cycleId === frame.cycleId && frame.sequence < this.last.sequence;
    const previousCount = this.count;
    if (switched || movedBackward) {
      this.traceKey = key;
      this.count = 0;
      this.lastPoint.set(99, 99, 99);
      this.lastTraceSample = -1;
    }
    const sampleLimit = Math.min(Math.round(PROCESS.sampleHz * schedule.robotParked), frame.sequence);
    if (history && sampleLimit !== this.lastTraceSample) {
      for (const sample of history.frames) {
        if (sample.sequence > sampleLimit) break;
        if (sample.sequence <= this.lastTraceSample) continue;
        this.setRobotPose(robot, sample);
        this.appendPoint(robot.tcp.getWorldPosition(this.position));
      }
      this.lastTraceSample = sampleLimit;
    } else if (!history && (switched || frame.sequence !== this.last?.sequence) &&
               (frame.source === "live" || frame.elapsed <= schedule.robotParked)) {
      if (frame.source === "live") this.position.fromArray(frame.abb.tcpM);
      else {
        this.setRobotPose(robot, frame);
        robot.tcp.getWorldPosition(this.position);
      }
      this.appendPoint(this.position);
    }
    if (switched || movedBackward || this.count !== previousCount) {
      this.path.geometry.setDrawRange(0, this.count);
      this.path.geometry.getAttribute("position").needsUpdate = true;
    }
  }

  private appendPoint(point: Vector3, minDistanceSquared = 0.00010) {
    if (this.count >= maxTracePoints || this.lastPoint.distanceToSquared(point) < minDistanceSquared) return;
    this.lastPoint.copy(point);
    point.toArray(this.tracePositions, this.count++ * 3);
  }

  private drawEditor = (time: number) => {
    if (this.destroyed || this.host.ownerDocument.hidden || this.framing !== "editor") {
      this.editorFrame = null;
      return;
    }
    if (time + 1 < this.nextEditorDrawAt) {
      this.editorFrame = requestAnimationFrame(this.drawEditor);
      return;
    }
    this.previewAction(time);
    const cameraMoving = this.orbit.update();
    if (this.dirty) {
      if (this.preview && time - this.lastShadowAt >= 150) {
        this.renderer.shadowMap.needsUpdate = true;
        this.lastShadowAt = time;
      }
      this.dirty = false;
      this.renderer.render(this.scene, this.camera);
      const interval = this.softwareRendering ? 1000 / 30 : 1000 / 60;
      this.nextEditorDrawAt = time - this.nextEditorDrawAt >= interval
        ? time + interval : this.nextEditorDrawAt + interval;
    }
    this.editorFrame = null;
    if (this.dirty || this.preview || cameraMoving) this.queueEditorDraw();
  };

  private editorPoseChanged = () => {
    this.renderer.shadowMap.needsUpdate = true;
    this.invalidate();
  };

  private tick = (time: number) => {
    if (this.destroyed || this.host.ownerDocument.hidden) return;
    const monitor = this.framing === "monitor";
    const trace = this.framing === "trace";
    const paced60 = monitor || trace;
    if (paced60 && time + 1 < this.nextMonitorDrawAt) return;
    if (!paced60 && this.softwareRendering && time - this.lastDrawAt < 42) return;
    const frame = this.read();
    if (frame) {
      const sourceChanged = frame.source !== this.last?.source;
      if (sourceChanged && this.last) this.restorePose();
      if (sourceChanged || frame.elapsed !== this.lastTime || frame.cycleId !== this.last?.cycleId ||
          (frame.source === "live" && frame.sequence !== this.last?.sequence)) this.apply(frame);
    } else if (this.last) {
      const preserveGantryFeedback = monitor && !this.history && this.last.source === "live";
      this.last = null;
      this.lastTime = -1;
      this.traceKey = "";
      this.path.geometry.setDrawRange(0, 0);
      this.restorePose(preserveGantryFeedback);
      this.updateMonitorStage(null);
    }
    const monitoring = monitor && frame?.source !== "simulation";
    const debug = monitoring && Boolean(this.handlers.readBlueprint?.()?.ioDebugEnabled);
    let gantryPose: GantryPose | undefined;
    if (monitoring && !debug) {
      const registers = this.history
        ? (frame?.source === "live" ? frame.plc.registers : null)
        : this.handlers.readPlcRegisters?.();
      gantryPose = this.gantryFollower.update(registers, time, Boolean(this.history) || this.reducedMotion.matches);
    } else this.releaseGantryFeedback();
    let monitorIo = false;
    if (monitoring) {
      const points = this.handlers.readIo();
      const infeed = readInfeedSignals(debug ? null : this.handlers.readPlcIo?.(), points, debug);
      monitorIo = !this.applyMonitorBlueprint(time, gantryPose, debug ? undefined : infeed);
      if (monitorIo) this.applyMonitorIo(time, frame ? frame.abb.opening : this.handlers.readAbbLive?.()?.opening, debug, points, infeed);
    }
    if (monitorIo && !frame) this.applyLiveAbb(time);
    else if (this.abbLiveActive) this.clearLiveAbbTracking();
    if (monitorIo && gantryPose) this.applyGantryFeedback(gantryPose, time);
    if (this.viewTransition) {
      const { start, duration } = this.viewTransition;
      this.applyViewTransition(this.reducedMotion.matches ? 1 : clamp((time - start) / duration));
    }
    this.orbit.update();
    const ambientFlow = paced60 && Boolean(this.monitorEffects) && !this.reducedMotion.matches;
    if (this.dirty) {
      this.lastActivityAt = time;
    } else {
      if (!ambientFlow || time - this.lastActivityAt >= ambientIdleMs) return;
      const ambientStep = this.softwareRendering ? 66 : trace ? 0 : ambientFloorInterval;
      if (ambientStep > 0 && time - this.lastDrawAt < ambientStep) return;
      this.dirty = true;
    }
    const firstMonitorFrame = this.monitorEntryPending && this.matteFinish && !this.robotOnly;
    if (firstMonitorFrame && this.handlers.canPrepareMonitorIntro()) this.prepareMonitorIntro();
    if (!monitor && this.last && time - this.lastShadowAt > 150) {
      this.renderer.shadowMap.needsUpdate = true;
      this.lastShadowAt = time;
    }
    this.dirty = false;
    if (ambientFlow) {
      if (this.lastFlowAt >= 0) {
        this.flowClockSeconds += Math.min(0.1, Math.max(0, (time - this.lastFlowAt) * 0.001));
      }
      this.lastFlowAt = time;
    }
    this.monitorEffects?.update(this.camera, this.flowClockSeconds);
    this.renderer.render(this.scene, this.camera);
    this.lastDrawAt = time;
    if (paced60) {
      // Keep the deadline aligned across display refresh rates and skip missed frames.
      this.nextMonitorDrawAt = time - this.nextMonitorDrawAt >= monitorFrameInterval
        ? time + monitorFrameInterval : this.nextMonitorDrawAt + monitorFrameInterval;
    }
    if (firstMonitorFrame) {
      this.monitorEntryPending = false;
      this.handlers.onMonitorReady();
    }
  };

  private setRay(x: number, y: number) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set((x - rect.left) / rect.width * 2 - 1, -(y - rect.top) / rect.height * 2 + 1);
    this.ray.setFromCamera(this.pointer, this.camera);
  }

  private down = (event: PointerEvent) => {
    this.startX = event.clientX;
    this.startY = event.clientY;
    this.moved = this.controls.dragging;
    this.lastActivityAt = performance.now();
  };

  private up = (event: PointerEvent) => {
    if (!this.editor || event.button !== 0 || this.moved ||
        Math.hypot(event.clientX - this.startX, event.clientY - this.startY) > 5) return;
    this.setRay(event.clientX, event.clientY);
    this.assembly.updateMatrixWorld(true);
    for (const hit of this.ray.intersectObject(this.assembly, true)) {
      let object: Object3D | null = hit.object;
      let id: string | null = null;
      let visible = true;
      while (object) {
        if (!object.visible) visible = false;
        id ??= object.userData.instanceId ?? null;
        object = object.parent;
      }
      if (visible && id) {
        const entry = this.sceneObjects.get(id);
        if (event.altKey && entry) {
          this.handlers.onReferencePoint(id, entry.group.worldToLocal(hit.point.clone()).toArray());
          return;
        }
        this.handlers.onSelect(id, event.shiftKey || event.ctrlKey || event.metaKey);
        return;
      }
    }
    this.handlers.onSelect(null, false);
  };

  private dragging = (event: { value: unknown }) => {
    this.orbit.enabled = !event.value;
    if (event.value) this.moved = true;
  };

  private commitTransform = () => {
    const id = this.selectedId;
    const entry = id ? this.sceneObjects.get(id) : undefined;
    if (!id || !entry) return;
    const object = entry.group;
    const anchor = this.bundle?.document.anchors.find(a => a.id === entry.instance.anchorId);
    if (this.snap && this.tool === "translate" && anchor?.ownerId === entry.instance.parentId) {
      object.position.y = anchor.position[1];
    }
    const valid = object.scale.toArray().map(n => Math.min(100, Math.max(0.005, n))) as Vec3;
    object.scale.fromArray(valid);
    this.handlers.onTransform(id, { position: object.position.toArray(), rotation: object.quaternion.toArray(), scale: valid });
    this.select(this.selectedIds);
    this.editorPoseChanged();
  };

  private dragover = (event: DragEvent) => {
    if (this.editor && event.dataTransfer?.types.includes("application/x-workcell-asset")) event.preventDefault();
  };

  private drop = (event: DragEvent) => {
    const asset = event.dataTransfer?.getData("application/x-workcell-asset");
    if (!asset || !this.editor) return;
    event.preventDefault();
    this.setRay(event.clientX, event.clientY);
    const anchor = this.bundle?.document.anchors.find(a => a.id === "table.top");
    const owner = anchor ? this.sceneObjects.get(anchor.ownerId)?.group : undefined;
    if (anchor && owner) {
      owner.localToWorld(this.position.fromArray(anchor.position));
      this.temp.set(0, 1, 0).transformDirection(owner.matrixWorld);
      this.top.setFromNormalAndCoplanarPoint(this.temp, this.position);
      const hit = this.ray.ray.intersectPlane(this.top, this.position);
      if (hit) {
        this.handlers.onAsset(asset, owner.worldToLocal(hit).toArray());
        return;
      }
    }
    this.handlers.onAsset(asset);
  };

  dispose() {
    this.destroyed = true;
    this.loadGeneration++;
    this.unsubscribeTheme();
    this.host.ownerDocument.removeEventListener("visibilitychange", this.syncVisibility);
    this.renderer.setAnimationLoop(null);
    this.cancelEditorDraw();
    this.observer.disconnect();
    this.renderer.domElement.removeEventListener("pointerdown", this.down);
    this.renderer.domElement.removeEventListener("pointerup", this.up);
    this.renderer.domElement.removeEventListener("dragover", this.dragover);
    this.renderer.domElement.removeEventListener("drop", this.drop);
    this.orbit.dispose();
    this.controls.dispose();
    this.monitorEffects?.dispose();
    this.clearAssembly();
    this.clearSelection();
    this.path.geometry.dispose();
    this.path.material.dispose();
    this.pointTexture.dispose();
    this.matteBump?.dispose();
    this.lightMap.dispose();
    this.stageFloor.geometry.dispose();
    this.stageFloor.material.dispose();
    this.shadowFloor.geometry.dispose();
    this.shadowFloor.material.dispose();
    this.grid.geometry.dispose();
    this.grid.material.dispose();
    this.keyLight.shadow.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
