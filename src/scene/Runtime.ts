import {
  ACESFilmicToneMapping, AmbientLight, Box3, BoxGeometry, BoxHelper, BufferAttribute, BufferGeometry,
  CanvasTexture, Color, DirectionalLight, Fog, GridHelper, Group, HemisphereLight, InstancedMesh,
  Mesh, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, Object3D, OrthographicCamera, Plane, PlaneGeometry, PMREMGenerator, RepeatWrapping,
  Points, PointsMaterial, Quaternion, Raycaster, Scene, ShadowMaterial, Spherical, Vector2, Vector3, WebGLRenderer, type Material,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { clamp, frameFromHistory, lerp, PLC_STOP_SIGNAL, PROCESS, sampleIndexAt, smooth, STEPS, type AbbLiveData, type ConveyorDirections, type Cycle, type Frame, type IoPointStatus, type JointAngles, type LiveFrame, type PlcBits, type PlcRegisters, type SimulationFrame, type TracePoint, type Vec3, type WorkcellStatus } from "../sim/types";
import { INFEED_SPEED, infeedRuns, readInfeedSignals, recordedConveyorArrival } from "../sim/conveyorFeedback";
import { GantryFollower, type GantryPose } from "../sim/gantryFeedback";
import { WORKCELL_BINDINGS, readBoundAction } from "../sim/workcellIo";
import type { BlueprintLiveTelemetry, BlueprintProgram, BlueprintRunStatus } from "../blueprint/types";
import { isRobotIoAddress } from "../blueprint/plcMemoryMap";
import { ASSETS, DEFAULT_WORKBENCH_ID, FINISHED_BOX, WASTE_TRAY, getAssetFile, modelUrl, referencedModels, ROBOT_MODEL, sceneRobotJoints, usesRobotTool, type Asset, type AssetKind, type Instance, type Quaternion as Rotation, type SceneBundle } from "./document";
import { BlueprintRunner, type ChoreographyScene } from "./BlueprintChoreography";
import { Conveyor, Dispenser, Gantry, Robot, UV_BOARD_YAW, VisionCamera, type WristTool } from "./devices";
import { canPlaceInWasteTray, infeedSensorPosition, WorkpieceMotion } from "./workpieceMotion";
import { BoardTrayContents, finishedBoardSlots, inspectionFromIo, makeTrayVisual, nearBoardPlacement, recordedWasteLanding, wasteTrayPose, type BoardPose, type WasteBoardPose, type InspectionDecision } from "./workpiecePlacement";
import { Board } from "./Board";
import originalFingerprints from "./preview-originals.json";
import type { MonitorEffects } from "./MonitorEffects";
import { getEffectiveTheme, subscribeTheme } from "../ui/theme";

export type Tool = "translate" | "rotate" | "scale";
export type Framing = "default" | "editor" | "monitor" | "trace";
export type Transform = Pick<Instance, "position" | "rotation" | "scale">;
type Action = Robot | Gantry | VisionCamera | Dispenser | Conveyor;
type Drawn = { instance: Instance; asset: Asset; group: Group; visual: Object3D; action?: Action; pcb?: Board };
type WorkpieceCarrier = "belt" | "robot" | "released" | "uv" | "gantry" | "waste" | "finished";
type ManualPcb = { group: Group; carrier: "belt" | "robot" | "gantry" | "released" | "uv" };
type ManualPcbSnapshot = {
  sceneRevision: number;
  boards: { carrier: ManualPcb["carrier"]; position: Vec3; rotation: Rotation }[];
  robotClosed?: boolean;
  gantryClosed?: boolean;
};
const manualPcbStorageKey = "pcb-cell-twin.manual-pcbs.v1";
const finiteTuple = (value: unknown, size: number) =>
  Array.isArray(value) && value.length === size && value.every(component => Number.isFinite(component));
const newWorkpiece = () => ({
  carrier: "belt" as WorkpieceCarrier,
  atSensor: false,
  sensorConfirmed: false,
  robotClampConfirmed: false,
  gantryClampConfirmed: false,
  cameraSeen: false,
  inspectionArmed: false,
  uvPlaced: false,
  decision: null as InspectionDecision | null,
  closed: false,
  glue: 0,
});

const robotOpenRatio = .75;
const manualPreviewCycle = "manual-io-preview";
const previewPointAddresses = new Set([
  WORKCELL_BINDINGS["infeed-belt"], WORKCELL_BINDINGS["infeed-sensor"], WORKCELL_BINDINGS["robot-gripper"],
  WORKCELL_BINDINGS["uv-belt"], WORKCELL_BINDINGS["uv-sensor"], WORKCELL_BINDINGS["uv-placement"], WORKCELL_BINDINGS["gantry-gripper"],
].flatMap(binding => [...binding.output, ...binding.feedback, ...binding.manual]));

function sceneGantryOpening(gantry: Gantry, open?: boolean) {
  return open === undefined ? gantry.defaultOpening : Number(open);
}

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
  readWorkcell?(): WorkcellStatus | null;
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
const uvApproachDistance = workpiece.uvIn[0] - workpiece.uvDwell[0];
const uvExitDistance = workpiece.uvDwell[0] - workpiece.gantryIn[0];
const maxTracePoints = PROCESS.trajectoryPointLimit;
const traceSpacingSquared = 1e-8;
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
  [ROBOT_MODEL + "/Gripper_Machined_Aluminium", 0.82],
]);

const matteParts = new Set([
  ROBOT_MODEL + "/Robot_IRB120_PBR_Atlas",
  ROBOT_MODEL + "/Gripper_White_Adapter",
  "胶筒.glb/Reconstructed_contact_and_repair_surfaces",
  "传送带.glb/Height_Alignment_Riser_Metal",
  "传送带附带 UV 灯.glb/Height_Alignment_Riser_Metal",
]);

const monitorStages: Record<string, { kind: AssetKind; size: Vec3; warm?: boolean; station?: AssetKind }> = {
  infeed: { kind: "pcb", size: [.53, .37, .49], station: "belt" },
  dispense: { kind: "glue", size: [.58, .42, .52] },
  inspect: { kind: "camera", size: [.56, .45, .51], warm: true },
  cure: { kind: "uv", size: [1.22, .54, .54] },
  gantry: { kind: "gantry", size: [.50, .86, 1.30] },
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
  if (asset.kind === "tray") {
    return makeTrayVisual(source, asset.filename === FINISHED_BOX.filename);
  }
  if (asset.kind === "uv" && instance.id === "uv-01" && instance.parentId === DEFAULT_WORKBENCH_ID) {
    const conveyor = source.clone(true);
    // Move the lamp housing, emitter, and guide pivots toward the gantry along the belt.
    const gantryOffset = .074;
    const lamp = conveyor.getObjectByName("uv_lamp");
    if (lamp) {
      lamp.position.x -= gantryOffset;
      lamp.position.z -= .014995;
    }
    const guides = conveyor.getObjectByName("guides");
    if (guides) guides.position.x -= gantryOffset;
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

function actionFor(asset: Asset, model: Object3D, instance: Instance, tool?: WristTool): Action | undefined {
  const b = asset.nodeBindings;
  switch (asset.kind) {
    case "robot": return new Robot(model, b, usesRobotTool(asset) ? tool : undefined);
    case "camera": return new VisionCamera(model, b);
    case "glue": return new Dispenser(model, b);
    case "belt": return new Conveyor(model, b, false, instance.driven, instance.id === "belt-01" && instance.parentId === DEFAULT_WORKBENCH_ID);
    case "uv": return new Conveyor(model, b, true, instance.driven, instance.id === "uv-01" && instance.parentId === DEFAULT_WORKBENCH_ID);
    case "gantry": return new Gantry(model, b, instance.id === "gantry-01" && instance.parentId === DEFAULT_WORKBENCH_ID);
  }
}


export class Runtime {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new OrthographicCamera();
  private readonly orbit: OrbitControls;
  private readonly controls: TransformControls;
  private readonly observer: ResizeObserver;
  private bufferResizeTimer?: number;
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
  private readonly hudHighlightPosition = new Vector3();
  private readonly tracePositions = new Float32Array(maxTracePoints * 3);
  private readonly pointTexture = traceTexture();
  private readonly path = new Points(
    new BufferGeometry().setAttribute("position", new BufferAttribute(this.tracePositions, 3)),
    new PointsMaterial({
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
  private waste?: WasteBoardPose;
  private wasteTray?: BoardTrayContents<WasteBoardPose>;
  private finishedBox?: BoardTrayContents;
  private livePart = newWorkpiece();
  private liveCycleId = "";
  private processingLiveWorkpiece = false;
  private skippedPcbCycle?: string;
  private pcbMode?: "auto" | "manual";
  private manualPcbs?: ManualPcb[];
  private manualRobotClosed?: boolean;
  private manualGantryClosed?: boolean;
  private manualOpenSample?: number;
  private monitorWorkcell: WorkcellStatus | null = null;
  private showingIoDebug = false;
  private fixture: Mesh<BoxGeometry, MeshStandardMaterial> | null = null;
  private assembly = new Group();
  private bundle: SceneBundle | null = null;
  private compactLayout = false;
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
  private ioActions = new Map<string, boolean>();
  private ioPoseDirty = true;
  private ioOpening = robotOpenRatio;
  private ioInfeedRunning = false;
  private ioTickAt = 0;
  private readonly ioTravel = { belt: 0, uv: 0 };
  private readonly blueprintRunner = new BlueprintRunner();
  private readonly gantryFollower = new GantryFollower();
  private readonly gantryBeltBounds = new Box3();
  private blueprintActive = false;
  private lastBlueprintReportAt = 0;
  private lastBlueprintStepKey = "";
  private abbLiveActive = false;
  private abbLiveSmoothed: JointAngles | null = null;
  private abbLiveTickAt = 0;
  private abbLiveLastObservedAt = -1;
  private history: Cycle | null = null;
  private readHistoryTime?: () => number;
  private replayTimes: number[] = [];
  private replayCursor = 0;
  private replayAt = -1;
  private replayStage?: string;
  private stageSamples: readonly Frame[] = [];
  private stageTracePoints: readonly TracePoint[] = [];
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
    this.observer = new ResizeObserver(() => this.resize(this.framing === "monitor"));
    this.observer.observe(host);
    this.resetView();
    this.host.ownerDocument.addEventListener("visibilitychange", this.syncVisibility);
    this.host.ownerDocument.defaultView?.addEventListener("pagehide", this.checkpointManualPcbs);
    this.unsubscribeTheme = subscribeTheme(this.syncTheme);
    this.syncTheme();
    this.syncVisibility();
  }

  private syncStageSurface(stage: CSSStyleDeclaration, isDark: boolean) {
    const background = stage.getPropertyValue("--iot-scene-background").trim();
    this.scene.background = this.workcellView ? null : new Color(background);
    this.scene.fog?.color.set(background);
    this.floorColor = stage.getPropertyValue("--iot-scene-floor").trim();
    const exposure = this.framing === "default" ? 1.20 : .96;
    this.renderer.toneMappingExposure = isDark ? exposure * .75 : exposure;
  }

  private syncTheme = () => {
    if (this.destroyed) return;
    const isDark = getEffectiveTheme() === "dark";
    const stage = getComputedStyle(this.host);
    this.syncStageSurface(stage, isDark);
    const gridColor = stage.getPropertyValue("--iot-scene-grid").trim();
    const traceColor = stage.getPropertyValue("--iot-scene-trajectory").trim();
    this.stageFloor.material.color.set(this.floorColor);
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

  private resize(deferBuffer = false) {
    const width = Math.max(1, this.host.clientWidth);
    const height = Math.max(1, this.host.clientHeight);
    this.viewportSize.set(width, height);
    const rail = this.framingRail?.getBoundingClientRect();
    const viewport = this.host.getBoundingClientRect();
    const header = this.host.parentElement?.querySelector<HTMLElement>("header.topbar");
    if (rail?.width && rail.top < viewport.bottom && rail.left - viewport.left > 170) {
      this.framingRight = clamp(rail.left - viewport.left - 20, 1, width);
      this.framingTop = clamp(rail.top - viewport.top, 0, height * .45);
    } else {
      this.framingRight = width;
      this.framingTop = this.framing === "trace" ? Math.min(header?.offsetHeight ?? 0, height * .45) : 0;
    }
    this.updateCameraProjection();
    const pixelBudget = this.softwareRendering ? 850_000 : 1_450_000;
    const limit = this.framing === "default" ? 1.5 : Math.sqrt(pixelBudget / (width * height));
    const ratio = Math.min(devicePixelRatio, this.framing === "default" ? 1.5 : 1.25, limit);
    const canvas = this.renderer.domElement;
    window.clearTimeout(this.bufferResizeTimer);
    if (canvas.width !== Math.floor(width * ratio) || canvas.height !== Math.floor(height * ratio) || this.renderer.getPixelRatio() !== ratio) {
      // CSS fits the existing canvas while dragging. Keep the projection and
      // labels current without reallocating the WebGL buffer on every event.
      if (deferBuffer) this.bufferResizeTimer = window.setTimeout(() => this.resize(), 120);
      else this.renderer.setDrawingBufferSize(width, height, ratio);
    }
    if (this.monitorEffects) {
      const top = header?.offsetHeight ?? this.framingTop;
      this.monitorEffects.resize(width, height, canvas.width, canvas.height, this.framingRight, top);
    }
    this.invalidate();
  }

  private updateCameraProjection() {
    const { x: width, y: height } = this.viewportSize;
    const aspect = width / height;
    let half: number;
    let horizontalShift = 0;
    let verticalShift: number;
    const alongsideRail = this.framingRight < width;
    if (this.workcellView && (alongsideRail || width > 780 || this.framing === "trace") && this.framingRight > 170) {
      const right = this.framingRight;
      const left = width > 780 ? Math.min(144, right * .3) : 16;
      const top = this.framingTop;
      // Leave space below the workbench for the two rows of monitor controls.
      const bottom = height - (this.framing === "monitor" ? Math.min(80, height * .2) : Math.min(32, height * .08));
      const fit = this.monitorFit;
      half = Math.max(
        Math.max(this.compactLayout ? 1.8 : 3.9, fit.halfWidth + .28) * width / (right - left),
        (fit.halfHeight + .28) * width / (bottom - top),
      );
      const overview = 1 - this.monitorFocus;
      // Place the projected center in the clear part of the viewport, but keep the full scene canvas.
      horizontalShift = fit.centerX * overview + half * (1 - (left + right) / width) / this.camera.zoom;
      verticalShift = fit.centerY * overview + half / aspect * ((top + bottom) / height - 1) / this.camera.zoom;
    } else if (this.framing === "editor") {
      half = this.compactLayout ? Math.max(2.25, 1.55 * aspect) : Math.max(4.0, 2.05 * aspect);
      verticalShift = 0;
    } else {
      const compactMonitor = this.workcellView && this.compactLayout && this.framingRight >= width * .75;
      const sceneWidth = compactMonitor ? 4.8 : this.compactLayout && width > 780 ? 5.4
        : this.workcellView ? 8.6 : 8.18;
      half = sceneWidth / 2;
      const shiftRatio = this.workcellView ? .20 : 0;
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

  private get workcellView() {
    return this.framing === "monitor" || this.framing === "trace";
  }

  resetView(animate = false) {
    if (animate) this.monitorIntroInterrupted = true;
    const position = new Vector3();
    const target = new Vector3();
    if (this.editor && !this.workcellView) {
      position.set(4.7, 6.5, 9.7);
      target.set(this.compactLayout ? 0 : .42, .68, 0);
    } else if (this.workcellView) {
      const view = this.compactLayout ? workbenchView : lineView;
      position.copy(view.position);
      target.copy(view.target);
    } else {
      position.set(2.5, 6.0, 9.5);
      target.set(1.02, .68, 0);
    }
    this.moveView(position, target, { duration: animate ? 650 : 0 });
  }

  addPcb() {
    const workcell = this.manualPcbWorkcell();
    const pcb = this.device("pcb");
    if (!workcell || !pcb?.instance.visible || !pcb.group.parent) return false;
    if (this.pcbMode === "auto") {
      this.resetPcbDisplay(this.liveCycleId, this.handlers.readAbbLive?.(), this.handlers.readPlcIo?.(), workcell);
    }
    this.pcbMode = "manual";
    const boards = this.initializeManualPcbs(pcb);
    const queued = boards.filter(board => board.carrier === "belt").length;
    const group = this.cloneManualPcb(pcb);
    if (!this.positionQueuedPcb(pcb, group, queued)) {
      group.traverse(part => { if (part instanceof InstancedMesh) part.dispose(); });
      return false;
    }
    pcb.group.parent.add(group);
    boards.push({ group, carrier: "belt" });
    this.saveManualPcbSnapshot();
    this.editorPoseChanged();
    return true;
  }

  resetPcbs() {
    const workcell = this.manualPcbWorkcell();
    const pcb = this.device("pcb");
    if (!workcell || !pcb?.group.parent) return;
    this.resetPcbDisplay(this.liveCycleId, this.handlers.readAbbLive?.(), this.handlers.readPlcIo?.(), workcell);
    this.pcbMode = "manual";
    this.manualPcbs = [{ group: pcb.group, carrier: "belt" }];
    this.saveManualPcbSnapshot();
  }

  private manualPcbWorkcell() {
    if (this.framing !== "monitor" || this.history || this.read?.()?.source === "simulation") return null;
    const workcell = this.handlers.readWorkcell ? this.handlers.readWorkcell() : this.monitorWorkcell;
    return workcell?.liveMode === "manual" && !workcell.ioDebugEnabled ? workcell : null;
  }

  private resetPcbDisplay(cycleId: string, abb: LiveFrame["abb"] | null | undefined,
    plc: PlcBits | null | undefined, workcell: WorkcellStatus) {
    this.clearManualPcbSnapshot();
    const pcb = this.device("pcb");
    if (!pcb) return;
    const mode = workcell.liveMode;
    const overrides = mode === "manual" ? workcell.manualIoOverrides : undefined;
    this.skippedPcbCycle = cycleId;
    this.clearManualPcbs();
    this.manualRobotClosed = abb?.gripperFresh === false || readBoundAction("robot-gripper", plc, abb?.io, mode, overrides) !== false;
    this.manualGantryClosed = readBoundAction("gantry-gripper", plc, abb?.io, mode, overrides) !== false;
    this.finishedBox?.clear();
    this.wasteTray?.clear();
    this.livePart = newWorkpiece();
    this.liveCycleId = "";
    this.processingLiveWorkpiece = false;
    this.positionBoardAtInfeed(pcb);
    pcb.group.visible = pcb.instance.visible;
    pcb.pcb?.coat(0, false);
    const glue = this.device("glue")?.action;
    if (glue instanceof Dispenser) glue.setResinEndpoint(null);
    this.editorPoseChanged();
  }

  setFraming(framing: Framing) {
    if (this.framing === framing) return;
    const editorChanged = (this.framing === "editor") !== (framing === "editor");
    const reset = this.framing === "trace" || framing === "trace" || (!this.editor && (this.framing === "monitor" || framing === "monitor"));
    this.framing = framing;
    this.nextMonitorDrawAt = -Infinity;
    this.highlightedStage = null;
    const monitor = framing === "monitor";
    const studioLighting = framing !== "default";
    const studioEffects = this.workcellView;
    this.monitorEntryPending = monitor;
    this.monitorIntroInterrupted = false;
    this.monitorIntroArmed = false;
    this.syncStageSurface(getComputedStyle(this.host), getEffectiveTheme() === "dark");
    this.ambient.intensity = studioLighting ? .12 : .18;
    this.hemisphere.intensity = studioLighting ? .56 : .78;
    this.fillLight.intensity = studioLighting ? .42 : .72;
    this.rimLight.intensity = studioLighting ? .88 : 1.14;
    this.keyLight.color.set(studioLighting ? "#fffaf0" : "#fff4e8");
    this.keyLight.intensity = studioLighting ? 1.62 : 1.98;
    this.scene.environmentIntensity = studioLighting ? .68 : 1.05;
    if (studioEffects) void this.loadStudioEffects();
    else {
      this.monitorEffects?.dispose();
      this.monitorEffects = null;
    }
    this.updateStageVisibility();
    if (studioEffects) this.updateMonitorLayout();
    this.lastTime = -1;
    this.traceKey = "";
    if (reset) this.resetView();
    else this.resize();
    if (editorChanged) this.syncVisibility();
  }

  private async loadStudioEffects() {
    try {
      const { MonitorEffects } = await import("./MonitorEffects");
      if (this.destroyed || this.monitorEffects || !this.workcellView) return;
      this.monitorEffects = new MonitorEffects(this.host, this.scene);
      this.updateMonitorLayout();
      this.grid.visible = false;
      this.resize();
    } catch (error) {
      console.warn("Unable to initialize monitor effects", error);
    }
  }

  private updateMonitorLayout() {
    if (!this.workcellView) return;
    const view = this.compactLayout ? workbenchView : lineView;
    const bounds = new Box3();
    const part = new Box3();
    let table: Object3D | null = null;
    let hasDevices = false;
    for (const item of this.sceneObjects.values()) {
      if (!worldAnchor(item, this.position)) continue;
      bounds.union(part.setFromObject(item.visual));
      if (item.asset.kind === "table") table ??= item.visual;
      else if (!part.isEmpty()) hasDevices = true;
    }
    const { target, right, up } = view;
    const center = bounds.isEmpty() ? new Vector3() : bounds.getCenter(new Vector3()).sub(target);
    const size = bounds.getSize(new Vector3());
    const halfExtent = (axis: Vector3) => (Math.abs(axis.x) * size.x + Math.abs(axis.y) * size.y + Math.abs(axis.z) * size.z) / 2;
    this.monitorFit = {
      centerX: center.dot(right), centerY: center.dot(up),
      halfWidth: halfExtent(right), halfHeight: halfExtent(up),
    };
    // Both workcell views share the table-anchored Three.js contour surface.
    this.monitorEffects?.setLayout(table, hasDevices);
    this.updateMonitorStage();
    this.updateCameraProjection();
    this.invalidate();
  }

  private updateMonitorStage() {
    if (!this.workcellView || !this.monitorEffects) return;
    const frame = this.last?.source === "simulation" || !this.showingIoDebug ? this.last : null;
    const rehearsal = this.showingIoDebug && this.blueprintActive ? this.blueprintRunner.getTelemetry() : null;
    const live = this.monitorWorkcell;
    const progress = this.readHistoryTime && this.replayAt >= 0
      ? { stageIndex: STEPS.findIndex(step => step.id === this.replayStage), elapsed: this.replayAt }
      : frame ?? (rehearsal?.state === "running" || rehearsal?.state === "paused" ? rehearsal : null) ??
      (live?.liveRunning ? { stageIndex: STEPS.findIndex(step => step.id === live.liveStage), elapsed: live.liveElapsed ?? 0 } : null);
    const step = progress && STEPS[progress.stageIndex];
    const stage = step && monitorStages[step.id];
    if (!progress || !step || !stage) {
      this.monitorEffects.setStage(null, [0, 0, 0], "", false, 0);
      return;
    }
    const position = worldAnchor(this.device(stage.kind), this.hudPosition)
      ?? (stage.station ? worldAnchor(this.device(stage.station), this.hudPosition) : null);
    const hovered = this.highlightedStage === null || this.highlightedStage === progress.stageIndex
      ? undefined : STEPS[this.highlightedStage];
    const hoverStage = hovered && monitorStages[hovered.id];
    const highlight = hoverStage && {
      at: worldAnchor(this.device(hoverStage.station ?? hoverStage.kind), this.hudHighlightPosition),
      size: hoverStage.size,
    };
    this.monitorEffects.setStage(position, stage.size, step.label, !!stage.warm, progress.elapsed, highlight);
  }

  highlightStage(index: number | null) {
    if (this.framing !== "monitor") return;
    this.highlightedStage = index;
    this.updateMonitorStage();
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
    const overview = this.workcellView;
    this.assembly.visible = !overview || this.matteFinish;
    this.stageFloor.material.color.set(this.floorColor);
    this.stageFloor.material.envMapIntensity = 0.10;
    this.stageFloor.visible = !overview;
    this.shadowFloor.visible = overview;
    this.path.material.size = this.framing === "trace" ? 5.2 : 4.4;
    this.grid.visible = !overview;
    if (this.fixture) this.fixture.visible = Boolean(this.device("pcb")?.instance.visible);
    this.stageTraceDirty = true;
    this.path.geometry.setDrawRange(0, 0);
    this.renderer.shadowMap.needsUpdate = true;
    this.invalidate();
  }

  setPresentation(read: () => Frame | null, history: Cycle | null, trace: boolean, readHistoryTime?: () => number) {
    this.read = read;
    if (history !== this.history || Boolean(readHistoryTime) !== Boolean(this.readHistoryTime)) {
      this.lastTime = -1;
      this.releaseGantryFeedback();
      this.finishedBox?.setVisible(!history);
      this.wasteTray?.setVisible(!history);
      const pcb = this.device("pcb");
      for (const { group } of this.manualPcbs ?? []) {
        if (group !== pcb?.group) group.visible = !history && Boolean(pcb?.instance.visible);
      }
      if (this.readHistoryTime) {
        this.restorePose();
        this.last = null;
      }
      this.replayAt = -1;
      this.replayStage = undefined;
      const times = new Set<number>();
      if (history && readHistoryTime) {
        for (const [index, frame] of history.frames.entries()) {
          times.add(frame.elapsed);
          if (frame.source === "live" && frame.validUntil !== undefined &&
              frame.validUntil < (history.frames[index + 1]?.elapsed ?? Infinity)) times.add(frame.validUntil);
        }
        for (const [index, sample] of (history.plcSamples ?? []).entries()) {
          times.add(sample.elapsed);
          if (sample.validUntil < (history.plcSamples?.[index + 1]?.elapsed ?? Infinity)) times.add(sample.validUntil);
        }
        if (history.end) times.add(history.end.elapsed);
      }
      this.replayTimes = [...times].sort((first, second) => first - second);
    }
    this.history = history;
    this.readHistoryTime = readHistoryTime;
    this.visiblePath = trace;
    this.path.visible = trace && !this.editor;
    if (!this.editor) this.invalidate();
  }

  setStageSamples(samples: readonly Frame[], points: readonly TracePoint[]) {
    const prior = this.stageSamples;
    const priorPoints = this.stageTracePoints;
    if (prior.length === samples.length && prior[0] === samples[0] && prior.at(-1) === samples.at(-1) &&
        priorPoints.length === points.length && priorPoints[0] === points[0] && priorPoints.at(-1) === points.at(-1)) return;
    this.stageSamples = samples;
    this.stageTracePoints = points;
    this.stageTraceDirty = true;
    this.lastTime = -1;
    if (!samples.length && !points.length && this.framing === "trace") {
      this.path.geometry.setDrawRange(0, 0);
    }
    this.invalidate();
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
      this.controls.setSpace(this.tool === "translate" && items[0].asset.kind === "pcb" ? "world" : "local");
      if (this.controls.object !== object) this.controls.attach(object);
    } else this.controls.detach();
    this.selection.visible = items.length > 0;
    if (this.preview && this.preview.ids !== ids && this.preview.ids.some(id => !ids.includes(id))) {
      this.preview = null;
      this.restorePose();
    }
    this.invalidate();
  }

  async setBundle(bundle: SceneBundle, matteFinish: boolean) {
    const generation = ++this.loadGeneration;
    const prior = this.bundle;
    if (prior && this.matteFinish === matteFinish && prior.files === bundle.files && prior.document.assets === bundle.document.assets &&
        this.sceneObjects.size === bundle.document.instances.length &&
        bundle.document.instances.every(instance => {
          const entry = this.sceneObjects.get(instance.id);
          // Parent and drive changes can change the gripper and conveyor meshes.
          return entry?.asset.id === instance.assetId && entry.instance.parentId === instance.parentId &&
            entry.instance.driven === instance.driven;
        })) {
      this.bundle = bundle;
      if (prior.document.instances !== bundle.document.instances || prior.document.anchors !== bundle.document.anchors) this.applyInstances(bundle);
      // Reusing the assembly also clears progress from an interrupted load.
      this.handlers.onLoad(0, 0);
      return;
    }
    const { assets, instances } = bundle.document;
    const types = new Map(assets.map(asset => [asset.id, asset]));
    const models = referencedModels(assets, instances, bundle.files);
    for (const asset of models) types.set(asset.id, asset);
    const toolAsset = models.find(asset => asset.kind === "gripper");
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
      this.matteFinish = matteFinish;
      const tool = toolAsset && { model: prototypes.get(toolAsset.id)!, bindings: toolAsset.nodeBindings };
      for (const instance of bundle.document.instances) {
        const asset = types.get(instance.assetId)!;
        const group = new Group();
        group.name = instance.label;
        group.userData.instanceId = instance.id;
        const pcb = asset.kind === "pcb" ? new Board(prototypes.get(asset.id)!) : undefined;
        const visual = pcb?.shape ?? makeVisual(asset, prototypes.get(asset.id)!, instance);
        const { filename } = asset;
        visual.traverse(object => {
          if (object instanceof Mesh) {
            object.castShadow = !matteFinish || !instance.driven;
            object.receiveShadow = true;
            if (filename) {
              object.material = Array.isArray(object.material)
                ? object.material.map(material => this.metalFinish(material, filename))
                : this.metalFinish(object.material, filename);
            }
          }
        });
        group.add(visual);
        const action = actionFor(asset, visual, instance, tool);
        this.sceneObjects.set(instance.id, { group, visual, instance, asset, pcb, action });
      }
      this.applyInstances(bundle);
    } catch (error) {
      if (!this.destroyed && generation === this.loadGeneration) {
        this.handlers.onLoad(loaded, models.length, error instanceof Error ? error.message : "3D 场景加载失败");
      }
    }
  }

  private clearAssembly() {
    this.finishedBox?.clear();
    this.wasteTray?.clear();
    this.clearManualPcbs();
    this.skippedPcbCycle = undefined;
    this.pcbMode = undefined;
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
          entry.action instanceof VisionCamera || entry.action instanceof Robot || entry.action instanceof Gantry) entry.action.dispose();
      entry.pcb?.dispose();
    }
    for (const finish of this.finishes.values()) finish.dispose();
    this.finishes.clear();
    this.assembly.clear();
    this.sceneObjects.clear();
  }

  private metalFinish(material: Material, filename: string): Material {
    if (!(material instanceof MeshStandardMaterial)) return material;
    if (material.name.startsWith("Gantry_")) return material;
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
        const shell = key === ROBOT_MODEL + "/Robot_IRB120_PBR_Atlas";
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
          const head = filename === "相机.glb" || filename === "胶筒.glb" || key === ROBOT_MODEL + "/Gripper_Machined_Aluminium";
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
    if (this.preview) {
      this.preview = null;
      this.restorePose();
    }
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
    if (pcb && this.workcellView) this.positionBoardAtInfeed(pcb);
    this.clearLiveAbbTracking();
    for (const item of this.sceneObjects.values()) {
      this.restoreArticulation(item, this.editor ? undefined : this.gantryFollower.currentPose);
    }
    this.updateStageVisibility();
    this.updateMonitorLayout();
    this.select(this.selectedIds);
    if (this.framing === "trace" || layoutChanged) this.resetView();
    this.layoutGeneration++;
    this.ioPoseDirty = true;
    this.lastTime = -1;
    this.replayAt = -1;
    this.renderer.shadowMap.needsUpdate = true;
    this.invalidate();
  }

  private device(kind: AssetKind) {
    for (const item of this.sceneObjects.values()) if (item.asset.kind === kind && item.instance.driven) return item;
    return undefined;
  }

  private positionBoardAtInfeed(pcb: Drawn, board = pcb.group) {
    const parent = pcb.group.parent;
    const belt = this.device("belt")?.action;
    const lift = (pcb.pcb?.footprint.y ?? PROCESS.workpieceSize[1] / 2) * pcb.instance.scale[1];
    const position = this.workpieceMotion?.pickup ?? (parent && belt instanceof Conveyor
      ? infeedSensorPosition(parent, belt, lift) : undefined);
    if (position) board.position.copy(position);
    else board.position.fromArray(this.compactLayout ? workpiece.infrared : PROCESS.legacyWorkpiece.infrared);
    board.quaternion.fromArray(pcb.instance.rotation);
    if (this.compactLayout) {
      const yaw = this.workpieceMotion?.infeedYaw ?? boardYaw(board.position.toArray());
      board.quaternion.copy(this.boardRotation.setFromAxisAngle(verticalAxis, yaw));
    }
  }

  private initializeManualPcbs(pcb: Drawn) {
    if (!this.manualPcbs) {
      this.livePart = newWorkpiece();
      this.liveCycleId = "";
      this.processingLiveWorkpiece = false;
      this.positionBoardAtInfeed(pcb);
      pcb.group.visible = pcb.instance.visible;
      pcb.pcb?.coat(0, false);
      const glue = this.device("glue")?.action;
      if (glue instanceof Dispenser) glue.setResinEndpoint(null);
      const parent = pcb.group.parent;
      const saved = parent && this.readManualPcbSnapshot();
      if (saved) {
        this.manualRobotClosed = saved.robotClosed;
        this.manualGantryClosed = saved.gantryClosed;
        const uv = this.device("uv")?.action;
        const underside = pcb.pcb?.footprint.y ?? PROCESS.workpieceSize[1] / 2;
        this.manualPcbs = saved.boards.map(({ carrier, position, rotation }, index) => {
          const group = index === 0 ? pcb.group : this.cloneManualPcb(pcb);
          if (index > 0) parent.add(group);
          group.position.fromArray(position);
          group.quaternion.fromArray(rotation);
          if (carrier === "uv" && uv instanceof Conveyor) uv.seatWorkpiece(group, underside);
          return { group, carrier };
        });
      } else {
        this.manualPcbs = [{ group: pcb.group, carrier: "belt" }];
      }
      this.invalidate();
    }
    return this.manualPcbs;
  }

  private cloneManualPcb(pcb: Drawn) {
    const group = pcb.group.clone(true);
    group.name = "进料 PCB";
    delete group.userData.instanceId;
    return group;
  }

  private readManualPcbSnapshot() {
    if (this.framing !== "monitor" || !this.bundle) return;
    try {
      const raw = this.host?.ownerDocument.defaultView?.sessionStorage.getItem(manualPcbStorageKey);
      if (!raw) return;
      const state: ManualPcbSnapshot | null = JSON.parse(raw);
      if (state?.sceneRevision !== this.bundle.document.sceneRevision ||
          !Array.isArray(state.boards) || !state.boards.length ||
          !state.boards.every(board => board && ["belt", "robot", "gantry", "released", "uv"].includes(board.carrier) &&
            finiteTuple(board.position, 3) && finiteTuple(board.rotation, 4)) ||
          (state.robotClosed !== undefined && typeof state.robotClosed !== "boolean") ||
          (state.gantryClosed !== undefined && typeof state.gantryClosed !== "boolean")) return;
      return state;
    } catch {
      return;
    }
  }

  private checkpointManualPcbs = () => this.saveManualPcbSnapshot();

  private saveManualPcbSnapshot() {
    if (!this.bundle || !this.manualPcbs || !this.manualPcbWorkcell()) return;
    const state: ManualPcbSnapshot = {
      sceneRevision: this.bundle.document.sceneRevision,
      boards: this.manualPcbs.map(({ group, carrier }) => ({
        carrier, position: group.position.toArray(), rotation: group.quaternion.toArray(),
      })),
      robotClosed: this.manualRobotClosed,
      gantryClosed: this.manualGantryClosed,
    };
    try {
      this.host?.ownerDocument.defaultView?.sessionStorage.setItem(manualPcbStorageKey, JSON.stringify(state));
    } catch { /* The scene still works when storage is unavailable. */ }
  }

  private clearManualPcbSnapshot() {
    if (this.framing !== "monitor") return;
    try {
      this.host?.ownerDocument.defaultView?.sessionStorage.removeItem(manualPcbStorageKey);
    } catch { /* The scene still works when storage is unavailable. */ }
  }

  private positionQueuedPcb(pcb: Drawn, board: Group, index: number) {
    this.positionBoardAtInfeed(pcb, board);
    if (index === 0) return true;
    const belt = this.device("belt")?.action;
    const parent = pcb.group.parent;
    if (!parent) return false;
    const size = pcb.pcb?.footprint;
    const worldScale = pcb.group.getWorldScale(new Vector3());
    const length = Math.max((size?.x ?? PROCESS.workpieceSize[0]) * worldScale.x,
      (size?.z ?? PROCESS.workpieceSize[2]) * worldScale.z);
    if (belt instanceof Conveyor) {
      const point = belt.getQueuedInfeedPoint(index, length, new Vector3());
      if (!point) return false;
      parent.worldToLocal(point);
      board.position.set(point.x, board.position.y, point.z);
    } else {
      const layout = this.compactLayout ? workpiece : PROCESS.legacyWorkpiece;
      const upstream = new Vector3().fromArray(layout.infeed).sub(new Vector3().fromArray(layout.infrared));
      const distance = index * (length + .015);
      if (distance > upstream.length()) return false;
      board.position.addScaledVector(upstream.normalize(), distance);
    }
    return true;
  }

  private clearManualPcbs() {
    const main = this.device("pcb")?.group;
    for (const { group } of this.manualPcbs ?? []) {
      if (group === main) continue;
      group.removeFromParent();
      group.traverse(part => { if (part instanceof InstancedMesh) part.dispose(); });
    }
    this.manualPcbs = undefined;
    this.manualRobotClosed = this.manualGantryClosed = undefined;
    this.manualOpenSample = undefined;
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
    const size = pcb?.pcb ? pcb.pcb.footprint.clone().multiply(new Vector3().fromArray(pcb.instance.scale)) : undefined;
    this.workpieceMotion = undefined;
    this.waste = undefined;
    this.wasteTray?.clear();
    this.wasteTray = undefined;
    this.finishedBox?.clear();
    this.finishedBox = undefined;
    if (size && owner) {
      const tray = (filename: string | null) => [...this.sceneObjects.values()].find(item =>
        item.asset.filename === filename && item.instance.visible)?.group;
      const box = tray(FINISHED_BOX.filename);
      if (robot?.action instanceof Robot) {
        const arm = robot.action;
        const canPlace = (pose: WasteBoardPose) => canPlaceInWasteTray(arm, robot.group, owner, pose);
        const placement = wasteTrayPose(owner, size, tray(WASTE_TRAY.filename), canPlace);
        if (placement && pcb?.pcb) {
          const bounds = new Box3().setFromObject(pcb.pcb.shape, true);
          const spacing = (bounds.max.y - bounds.min.y) / owner.getWorldScale(new Vector3()).y + .003;
          const stacked = { ...placement, position: placement.position.clone().add(new Vector3(0, spacing, 0)) };
          this.waste = placement;
          this.wasteTray = new BoardTrayContents(canPlace(stacked) ? [placement, stacked] : [placement], "废料托盘 PCB");
        }
      }
      if (box) this.finishedBox = new BoardTrayContents(finishedBoardSlots(owner, size, box));
    }
    if (this.compactLayout && uv?.action instanceof Conveyor && gantry?.action instanceof Gantry && gantry.action.grip) {
      // The UV photoeye marks the gantry's pickup lane in the installed twin.
      gantry.action.setX(0);
      uv.action.alignInfraredTo(gantry.action.grip.getWorldPosition(new Vector3()));
    }
    if (this.compactLayout && pcb && owner && size && robot?.action instanceof Robot && robot.action.workpieceGrip &&
        belt?.action instanceof Conveyor && uv?.action instanceof Conveyor && glue instanceof Dispenser) {
      this.workpieceMotion = new WorkpieceMotion(owner, { ...robot, action: robot.action },
        { ...belt, action: belt.action }, { ...uv, action: uv.action }, glue,
        gantry?.action instanceof Gantry ? { ...gantry, action: gantry.action } : undefined,
        camera instanceof VisionCamera ? camera : undefined, pcb.instance.scale,
        size, this.finishedBox?.center, pcb.pcb);
    }
  }

  private restorePose(preserveGantryFeedback = false) {
    this.clearLiveAbbTracking();
    if (!preserveGantryFeedback) this.gantryFollower.reset();
    const gantryPose = this.gantryFollower.currentPose;
    this.ioPoseDirty = true;
    this.livePart = newWorkpiece();
    this.liveCycleId = "";
    this.processingLiveWorkpiece = false;
    this.ioTravel.belt = this.ioTravel.uv = 0;
    for (const item of this.sceneObjects.values()) {
      item.group.position.fromArray(item.instance.position);
      item.group.quaternion.fromArray(item.instance.rotation);
      if (item.pcb) item.group.visible = item.instance.visible;
      const action = item.action;
      this.restoreArticulation(item, gantryPose);
      if (action instanceof VisionCamera) action.setFlash(false);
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
    const pcb = this.device("pcb");
    if (pcb && this.workcellView) this.positionBoardAtInfeed(pcb);
    this.editorPoseChanged();
  }

  private restoreArticulation({ action, asset, instance }: Drawn, gantryPose?: GantryPose) {
    if (action instanceof Robot) {
      action.setSceneHome(sceneRobotJoints(instance, usesRobotTool(asset)));
      action.setOpening(robotOpenRatio);
    } else if (action instanceof Gantry) {
      const feedback = instance.driven ? gantryPose : undefined;
      action.setX(feedback?.x ?? 0);
      action.setOpening(sceneGantryOpening(action, instance.gantryGripperOpen));
      action.setY(feedback?.y ?? 0, feedback?.y === undefined ? undefined : this.gantryFeedbackBelt());
    }
  }

  motionBindings(id: string) {
    const item = this.sceneObjects.get(id);
    return item?.action instanceof Robot && item.action.jawBindings
      ? { ...item.asset.nodeBindings, ...item.action.jawBindings } : item?.asset.nodeBindings;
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
      const item = this.sceneObjects.get(id);
      const action = item?.action;
      if (item && action instanceof Robot) {
        const [j1, j2, j3, j4, j5, j6] = sceneRobotJoints(item.instance, usesRobotTool(item.asset));
        action.setJointAngles([j1 + 25 * amount, j2 + 26 * amount, j3 - 24 * amount, j4 + 14 * amount, j5, j6], "scene");
        action.setOpening(lerp(robotOpenRatio, PROCESS.robotClosedOpening, amount));
      } else if (action instanceof Gantry) {
        const initial = sceneGantryOpening(action, item?.instance.gantryGripperOpen);
        const traverse = smooth(Math.min(phase, 1 - phase) * 4);
        const lift = smooth(1 - Math.abs(phase - .5) * 4);
        action.setX(.22 * traverse);
        action.setY(.15 * lift);
        action.setOpening(lerp(initial, initial >= .5 ? 0 : 1, amount));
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
      const simulatedPreview = frame.source === "live" && this.workcellView && this.showingIoDebug;
      if (!simulatedPreview) {
        this.trace(frame, robot);
        const followsController = frame.source === "live" && !this.history && this.workcellView &&
          Boolean(this.handlers.readAbbLive?.());
        if (!followsController) this.setRobotPose(robot, frame);
        if (frame.abb.opening !== undefined && (!this.workcellView || frame.source !== "live")) {
          const blockedReject = frame.source === "simulation" && frame.elapsed >= schedule.inspectionLeave &&
            this.simulatedInspection(frame) === "ng" && !this.waste;
          robot.setOpening(blockedReject ? PROCESS.robotClosedOpening : frame.abb.opening);
        }
      }
    }
    if (frame.source === "simulation") this.applySimulation(frame, robot);
    this.last = frame;
    this.lastTime = frame.elapsed;
    this.updateMonitorStage();
    this.invalidate();
  }

  private applyMonitorBlueprint(time: number, points?: readonly IoPointStatus[]): boolean {
    const data = this.handlers.readBlueprint?.();
    const program = data?.program;
    const run = data?.run;
    const allowed = data?.ioDebugEnabled && run?.mode !== "plc";
    if (!allowed || !program || !run || run.state === "idle" || run.state === "waiting" || !program.steps.length) {
      if (allowed && run?.state === "idle") {
        this.finishedBox?.clear();
        this.wasteTray?.clear();
      }
      if (allowed && run?.state === "waiting" && this.blueprintActive) this.wasteTray?.clear();
      if (this.blueprintActive) {
        this.blueprintActive = false;
        this.lastBlueprintStepKey = "";
        this.blueprintRunner.clear();
        if (data?.ioDebugEnabled) this.restorePose();
        this.updateMonitorStage();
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
        ? { group: gantryEntry.group, action: gantryEntry.action }
        : undefined,
      pcb: pcb?.pcb ? {
        group: pcb.group, board: pcb.pcb, scale: pcb.instance.scale, lift: pcb.pcb.footprint.y * pcb.instance.scale[1],
        visible: pcb.instance.visible,
      } : undefined,
      motion: this.workpieceMotion,
      waste: this.waste,
      wasteTray: this.wasteTray,
      finishedBox: this.finishedBox,
      compactLayout: this.compactLayout,
    };

    const telemetry = this.blueprintRunner.apply(
      scene,
      program,
      run,
      this.handlers.readConveyorDirections?.(),
      time,
      points,
    );
    if (!telemetry) return false;

    const wasActive = this.blueprintActive;
    this.blueprintActive = true;

    const stepKey = `${telemetry.mode}:${telemetry.state}:${telemetry.stepIndex}:${telemetry.waitingFor ?? ""}:${telemetry.activeSignals.join(",")}`;
    if (!wasActive || telemetry.state === "running" || stepKey !== this.lastBlueprintStepKey) {
      this.invalidate();
      if (time - this.lastShadowAt >= 180) {
        this.renderer.shadowMap.needsUpdate = true;
        this.lastShadowAt = time;
      }
    }

    this.updateMonitorStage();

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

  private applyLiveAbb(time: number, traceWithoutFrame = true) {
    const abbLive = this.handlers.readAbbLive?.() ?? null;
    const robot = this.device("robot")?.action;
    if (!abbLive || !(robot instanceof Robot)) {
      if (this.abbLiveActive) this.clearLiveAbbTracking();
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
        if (diff !== 0) {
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
    if (traceWithoutFrame && this.visiblePath &&
        (moved || observedAt !== this.abbLiveLastObservedAt)) {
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
    const movedY = pose.y !== undefined && gantry.setY(pose.y, this.gantryFeedbackBelt());
    if (!movedX && !movedY) return;
    if (time - this.lastShadowAt >= 180) {
      this.renderer.shadowMap.needsUpdate = true;
      this.lastShadowAt = time;
    }
    this.invalidate();
  }

  private gantryFeedbackBelt() {
    const uv = this.compactLayout ? this.device("uv")?.action : undefined;
    return uv instanceof Conveyor ? uv.getBeltBounds(this.gantryBeltBounds) : undefined;
  }

  private applyWorkcellReplay(cycle: Cycle, time: number, seconds: number, frame: Frame | null) {
    if (seconds === this.replayAt) return;
    if (this.replayAt < 0 || seconds < this.replayAt) {
      this.restorePose();
      this.replayAt = 0;
      this.replayCursor = 0;
      this.replayStage = undefined;
    }
    // Apply every recorded transition up to the playhead, even when seeking across several steps.
    while (this.replayCursor < this.replayTimes.length && this.replayTimes[this.replayCursor] <= seconds) {
      const at = this.replayTimes[this.replayCursor++];
      if (at > this.replayAt) this.applyRecordedStep(cycle, time, at, this.replayAt);
      this.applyRecordedStep(cycle, time, at, at);
      this.replayAt = at;
    }
    if (seconds > this.replayAt) this.applyRecordedStep(cycle, time, seconds, this.replayAt);
    this.replayAt = seconds;
    this.last = frame;
    this.lastTime = seconds;
    this.updateMonitorStage();
    this.invalidate();
  }

  private applyRecordedStep(cycle: Cycle, time: number, at: number, signalAt: number) {
    const frame = frameFromHistory(cycle, at);
    const signals = at === signalAt ? frame : frameFromHistory(cycle, signalAt);
    const robot = this.device("robot")?.action;
    if (frame?.source === "live" && robot instanceof Robot) this.setRobotPose(robot, frame);
    const robotSample = signals?.source === "live" && (signals.validUntil === undefined ||
      signalAt < signals.validUntil || signals.elapsed === signalAt) ? signals : null;

    const samples = cycle.plcSamples;
    const index = samples ? sampleIndexAt(samples, signalAt) : -1;
    const sample = samples?.[index];
    const plc = sample && signalAt < sample.validUntil ? sample : undefined;
    const next = samples?.[index + 1];
    const io = recordedConveyorArrival(plc?.io ?? (samples ? null : robotSample?.plc.io ?? null));
    let registers = plc?.registers ?? (samples ? undefined : robotSample?.plc.registers);
    if (plc && next && next.elapsed <= plc.validUntil) {
      const fraction = clamp((at - plc.elapsed) / (next.elapsed - plc.elapsed));
      const { y, z } = PROCESS.gantry.plcFeedback;
      const interpolated = { ...plc.registers };
      for (const address of [y.position, z.position]) {
        const from = plc.registers[address], to = next.registers[address];
        if (from !== undefined && to !== undefined) interpolated[address] = lerp(from, to, fraction);
      }
      registers = interpolated;
    }
    this.applyGantryFeedback(this.gantryFollower.update(registers, time, true), time);

    const end = cycle.end && signalAt >= cycle.end.elapsed ? cycle.end : undefined;
    const stage = plc?.stage ?? robotSample?.stage;
    const active = !end && (Boolean(robotSample || io) || this.processingLiveWorkpiece);
    this.applyMonitorIo(time, robotSample, robotSample?.abb ?? null, false, active, undefined, io,
      { stage, elapsed: end ? 0 : at - signalAt });
    const result = end?.status;
    const manualRelease = result === "completed" && this.livePart.carrier === "gantry" &&
      readBoundAction("gantry-gripper", io, undefined) === false;
    if (result === "ok" || result === "ng" || manualRelease) {
      const pcb = this.device("pcb");
      if (pcb) this.placeObservedBoard(pcb, result === "ng" ? "ng" : "ok", cycle.cycleId);
    }
    this.replayStage = end ? undefined : stage;
  }

  private applyMonitorIo(time: number, frame: LiveFrame | null, abb: LiveFrame["abb"] | AbbLiveData | null,
    debug: boolean, productionActive: boolean, points: readonly IoPointStatus[] | undefined, plc: PlcBits | null,
    replay?: { stage?: string; elapsed: number }) {
    const reset = this.ioPoseDirty;
    const workcell = this.monitorWorkcell;
    const mode = workcell?.liveMode;
    const live = !debug && !this.history && !replay;
    const observedCycle = productionActive
      ? frame?.cycleId ?? this.history?.cycleId ?? this.handlers.readWorkcell?.()?.liveCycleId ?? ""
      : null;
    if (live && workcell && (mode === "auto" || mode === "manual")) {
      // A telemetry gap can report unknown in between two readings of the same mode.
      if (this.pcbMode && this.pcbMode !== mode) {
        this.resetPcbDisplay(observedCycle ?? this.liveCycleId, abb, plc, workcell);
      } else if (!this.pcbMode && mode === "auto") {
        this.clearManualPcbSnapshot();
      }
      this.pcbMode = mode;
    }
    if (live && observedCycle !== null && observedCycle !== this.skippedPcbCycle) {
      this.skippedPcbCycle = undefined;
    }
    // Keep late UV placement and completion samples from the cleared cycle off the reset PCB.
    const resetCycleActive = live && observedCycle === this.skippedPcbCycle;
    const overrides = debug ? Object.fromEntries((points ?? []).flatMap(point =>
      typeof point.override === "boolean" ? [[point.address, point.override]] : [])) :
      !this.history && mode === "manual" ? this.monitorWorkcell?.manualIoOverrides : undefined;
    const localBits = Object.entries(overrides ?? {}).filter(([, value]) => typeof value === "boolean");
    const end = this.monitorWorkcell?.liveEnd;
    const manualGrip = live && (mode === "manual" || (mode !== "auto" && this.pcbMode === "manual"));
    const manualPcb = manualGrip ? this.device("pcb") : undefined;
    const manualBoards = manualPcb?.group.parent ? this.initializeManualPcbs(manualPcb) : undefined;
    const realBoardEnding = !manualGrip && this.processingLiveWorkpiece &&
      this.liveCycleId !== manualPreviewCycle && !productionActive;
    const manualPreview = debug && !productionActive && !realBoardEnding &&
      localBits.some(([address]) => previewPointAddresses.has(address));
    if (debug || localBits.length) plc = { ...plc, ...Object.fromEntries(localBits) } as PlcBits;
    const readSignal = (address: string) => isRobotIoAddress(address) ? abb?.io?.[address] : plc?.[address];
    const signals = new Map<string, boolean>();
    for (const point of points ?? []) {
      if (point.address.startsWith("VD")) continue;
      let value = debug ? point.active : readSignal(point.address) ??
        (isRobotIoAddress(point.address) ? point.robotValue : point.plcValue);
      if (debug && point.action === "gantry-gripper") value = readBoundAction("gantry-gripper", plc, undefined);
      if (value != null) signals.set(point.action, Boolean(value));
    }
    const infeed = readInfeedSignals(plc, points, debug, mode, overrides);
    if (!debug) {
      for (const action of Object.keys(WORKCELL_BINDINGS) as (keyof typeof WORKCELL_BINDINGS)[]) {
        const value = readBoundAction(action, plc, abb?.io, mode, overrides);
        if (value !== undefined) signals.set(action, value);
        else signals.delete(action);
      }
      signals.set("infeed-sensor", infeed.infeedArrived);
      signals.set("uv-sensor", infeed.uvArrived);
    }
    const slideClosed = signals.get("gantry-gripper");
    const uvJustArrived = infeed.uvArrived && this.ioActions.get("uv-sensor") === false;
    for (const action of this.ioActions.keys()) {
      if (!signals.has(action)) this.setIoAction(action, undefined);
    }
    for (const [action, active] of signals) {
      if (reset || active !== this.ioActions.get(action)) this.setIoAction(action, active);
    }
    this.ioActions = signals;
    const robot = this.device("robot")?.action;
    const gantry = this.device("gantry")?.action;
    const glue = this.device("glue")?.action;
    const uvPlacement = signals.get("uv-placement");
    const robotGripperOverride = WORKCELL_BINDINGS["robot-gripper"].output.some(address =>
      typeof overrides?.[address] === "boolean");
    let closeCommand = signals.get("robot-gripper");
    if (manualGrip && !robotGripperOverride) {
      if (abb?.gripperFresh === false) closeCommand = undefined;
      if (this.manualPcbs?.some(board => board.carrier === "robot")) {
        if (closeCommand === true) this.manualOpenSample = undefined;
        const observedAt = abb?.observedAtMs;
        if (closeCommand === false && observedAt !== undefined) {
          // The same ABB sample reaches many render ticks. Confirm an open with a second reading.
          this.manualOpenSample ??= observedAt;
          if (observedAt <= this.manualOpenSample) closeCommand = undefined;
        }
      }
    }
    const robotOpening = closeCommand === undefined ? undefined : closeCommand ? PROCESS.robotClosedOpening : robotOpenRatio;
    if (robot instanceof Robot && robotOpening !== undefined && (reset || this.ioOpening !== robotOpening)) {
      robot.setOpening(robotOpening);
      this.editorPoseChanged();
      this.ioOpening = robotOpening;
    }

    const belt = this.device("belt")?.action;
    const uv = this.device("uv")?.action;
    const directions = this.handlers.readConveyorDirections?.();
    const infeedNegativeAxis = directions?.infeed !== "reverse";
    const uvReverse = directions?.uv === "reverse";
    if (belt instanceof Conveyor && belt.setDirection(infeedNegativeAxis)) this.invalidate();
    if (uv instanceof Conveyor && uv.setDirection(uvReverse)) this.invalidate();
    const elapsed = replay?.elapsed ?? clamp((time - this.ioTickAt) / 1000, 0, .05);
    this.ioTickAt = time;
    this.ioPoseDirty = false;
    const infeedRunning = infeedRuns(infeed.requested, infeed.infeedArrived);
    const uvRunning = signals.get("uv-belt") === true && !infeed.uvArrived;
    const infeedTravel = elapsed * INFEED_SPEED * (infeedNegativeAxis ? -1 : 1);
    const uvTravel = elapsed * INFEED_SPEED * (uvReverse ? 1 : -1);
    const stopped = this.monitorWorkcell?.liveStopped || plc?.[PLC_STOP_SIGNAL] != null && Number(plc[PLC_STOP_SIGNAL]) === PROCESS.stopActiveLevel;
    const halted = stopped;

    const pcb = manualGrip ? manualPcb :
      productionActive || manualPreview || realBoardEnding ? this.device("pcb") : undefined;
    const parent = pcb?.group.parent;
    const slideGrip = parent && gantry instanceof Gantry && gantry.grip && plc ?
      parent.worldToLocal(gantry.grip.getWorldPosition(this.hudPosition)) : undefined;
    const carrier = this.processingLiveWorkpiece ? this.livePart.carrier : undefined;
    // ABB can report OK while the PLC is still transporting or unloading the board.
    const finishingGantry = realBoardEnding && !replay && end?.cycleId === this.liveCycleId &&
      (end.status === "ok" || end.status === "completed") &&
      (carrier === "uv" || carrier === "gantry" ||
        (uvPlacement === true && !this.livePart.uvPlaced && (carrier === "robot" || carrier === "belt" || carrier === "released")));
    let robotGrip: Vector3 | undefined;
    if (parent && robot instanceof Robot && (abb || debug)) {
      robotGrip = (robot.workpieceGrip ?? robot.tcp).getWorldPosition(this.position);
      if (!robot.workpieceGrip) {
        const direction = robot.tcp.getWorldDirection(this.boardDirection);
        direction.y = 0;
        robotGrip.addScaledVector(direction.normalize(), PROCESS.robotGripOffset);
      }
      parent.worldToLocal(robotGrip);
    }
    const dispensing = signals.get("dispense-needle") === true;
    const inspection = this.workpieceMotion?.inspection;
    const atInspection = robotGrip && inspection && nearBoardPlacement(robotGrip, inspection, .10, .10);
    const cameraRequested = signals.get("vision-trigger") === true;

    if (manualBoards && pcb && parent && !halted) {
      const boards = manualBoards;
      const clamps = [
        { carrier: "robot" as const, grip: robotGrip, closed: closeCommand, wasClosed: this.manualRobotClosed },
        { carrier: "gantry" as const, grip: slideGrip, closed: slideClosed, wasClosed: this.manualGantryClosed },
      ];
      let queueChanged = false;
      let snapshotChanged = false;
      // Align the leading PCB before checking a jaw closure in the same PLC sample.
      if (uvJustArrived && !uvReverse && uv instanceof Conveyor) {
        const seated = boards.filter(board => board.carrier === "uv").map(board => board.group);
        snapshotChanged = uv.advanceSeatedWorkpieces(seated, Infinity, false);
        if (snapshotChanged) this.invalidate();
      }
      for (const { carrier, grip, closed, wasClosed } of clamps) {
        let board = boards.find(item => item.carrier === carrier);
        if (!board && grip && closed === true && wasClosed !== true) {
          board = boards.find(item => (item.carrier === "released" || item.carrier === "uv") &&
            nearBoardPlacement(item.group.position, grip))
            ?? boards.find(item => item.carrier === "belt" && nearBoardPlacement(item.group.position, grip));
          if (board) {
            queueChanged ||= board.carrier === "belt";
            board.carrier = carrier;
            snapshotChanged = true;
          }
        }
        if (!board) continue;
        if (grip && carrier === "robot" && robot instanceof Robot) this.followRobotWithBoard(board.group, parent, robot, grip);
        else if (grip) board.group.position.copy(grip);
        if (closed === false) {
          const underside = pcb.pcb?.footprint.y ?? PROCESS.workpieceSize[1] / 2;
          board.carrier = grip && uv instanceof Conveyor && uv.seatWorkpiece(board.group, underside) ? "uv" : "released";
          if (carrier === "gantry" && board.carrier === "released") {
            const slot = this.finishedBox?.slots.find(({ position }) =>
              nearBoardPlacement(board.group.position, position, .025, .020) &&
              !boards.some(other => other !== board && other.carrier === "released" &&
                nearBoardPlacement(other.group.position, position, .025, .020)));
            if (slot) {
              board.group.position.copy(slot.position);
              board.group.quaternion.copy(slot.rotation);
            }
          }
          snapshotChanged = true;
        }
        this.invalidate();
      }
      if (queueChanged) {
        boards.filter(board => board.carrier === "belt")
          .forEach((board, index) => this.positionQueuedPcb(pcb, board.group, index));
        this.editorPoseChanged();
      }
      if (closeCommand !== undefined && closeCommand !== this.manualRobotClosed) {
        this.manualRobotClosed = closeCommand;
        snapshotChanged = true;
      }
      if (slideClosed !== undefined && slideClosed !== this.manualGantryClosed) {
        this.manualGantryClosed = slideClosed;
        snapshotChanged = true;
      }
      if (snapshotChanged) this.saveManualPcbSnapshot();
      if (belt instanceof Conveyor && (reset || this.ioInfeedRunning !== infeedRunning)) {
        belt.setGuideOpening(infeedRunning ? .85 : 0);
        this.ioInfeedRunning = infeedRunning;
        this.invalidate();
      }
      if (infeedRunning) this.moveIoBelt("belt", infeedTravel);
      if (uv instanceof Conveyor) uv.setGuideOpening(boards.some(board => board.carrier === "uv") ? 1 : 0);
      if (uvRunning) {
        if (uv instanceof Conveyor) {
          const seated = boards.filter(board => board.carrier === "uv").map(board => board.group);
          uv.advanceSeatedWorkpieces(seated, Math.abs(uvTravel), uvReverse);
        }
        this.moveIoBelt("uv", uvTravel);
      }
      return;
    }

    if (resetCycleActive || (!productionActive && !manualPreview && !finishingGantry) || halted) {
      if (uv instanceof Conveyor) {
        const occupied = manualBoards?.some(board => board.carrier === "uv") ||
          this.processingLiveWorkpiece && this.livePart.carrier === "uv" && !this.livePart.atSensor;
        uv.setGuideOpening(occupied ? 1 : 0);
      }
      if (this.processingLiveWorkpiece || this.ioInfeedRunning || reset) {
        if (!finishingGantry && this.processingLiveWorkpiece && (end?.status === "ok" || end?.status === "ng") && end.cycleId === this.liveCycleId) {
          if (pcb) this.placeObservedBoard(pcb, end.status, end.cycleId);
        }
        this.ioInfeedRunning = false;
        if (belt instanceof Conveyor) {
          belt.setGuideOpening(0);
          belt.setInfrared(signals.get("infeed-sensor") === true);
        }
        if (uv instanceof Conveyor) uv.setInfrared(signals.get("uv-sensor") === true);
        if (glue instanceof Dispenser) glue.setResinEndpoint(null);
        this.invalidate();
      }
      if (stopped || !productionActive) {
        this.processingLiveWorkpiece = false;
      }
      if (!halted && infeedRunning) this.moveIoBelt("belt", infeedTravel);
      if (!halted && uvRunning) this.moveIoBelt("uv", uvTravel);
      return;
    }
    if (!pcb || !parent) return;
    let cycleId = this.liveCycleId;
    if (manualPreview) cycleId = manualPreviewCycle;
    else if (observedCycle !== null) cycleId = observedCycle;
    if (!this.processingLiveWorkpiece || cycleId !== this.liveCycleId) {
      this.processingLiveWorkpiece = true;
      this.liveCycleId = cycleId;
      this.livePart = newWorkpiece();
      this.positionBoardAtInfeed(pcb);
      const stage = replay?.stage ?? frame?.stage ?? this.monitorWorkcell?.liveStage;
      if (productionActive && infeed.uvArrived && (stage === "cure" || stage === "gantry")) {
        this.livePart.carrier = "uv";
      }
      pcb.group.visible = pcb.instance.visible;
      pcb.pcb?.coat(0, false);
      this.invalidate();
    }
    const part = this.livePart;
    const canPassToUv = part.carrier === "robot" || part.carrier === "belt";
    if (uvPlacement === true && !part.uvPlaced && canPassToUv) {
      const uvHandoff = this.workpieceMotion?.uvDwell ?? this.temp.fromArray(workpiece.uvDwell);
      pcb.group.position.copy(uvHandoff);
      if (uv instanceof Conveyor) uv.alignWorkpiece(pcb.group);
      part.carrier = "uv";
      part.closed = part.atSensor = part.sensorConfirmed = false;
      part.uvPlaced = true;
      this.invalidate();
    }
    part.uvPlaced = uvPlacement === true;
    const robotState = manualPreview ? undefined : abb?.goShuchu;
    const onInfeed = part.carrier === "belt";
    const onUv = part.carrier === "uv";
    if (onInfeed && signals.get("infeed-sensor")) part.sensorConfirmed = true;
    if (onUv && signals.get("uv-sensor") && !part.sensorConfirmed) {
      const target = this.workpieceMotion?.uvExit;
      if (target) pcb.group.position.copy(target);
      else if (uv instanceof Conveyor) uv.advanceWorkpiece(pcb.group, Infinity);
      if (uv instanceof Conveyor) uv.alignWorkpiece(pcb.group);
      part.atSensor = part.sensorConfirmed = true;
      this.invalidate();
    }
    if (belt instanceof Conveyor && (reset || this.ioInfeedRunning !== (onInfeed && infeedRunning))) {
      this.ioInfeedRunning = onInfeed && infeedRunning;
      belt.setGuideOpening(this.ioInfeedRunning ? .85 : 0);
      this.invalidate();
    }
    const reverseWorkpiece = uvReverse && !this.history;
    if ((plc || debug) && onUv && uvRunning && (!part.atSensor || reverseWorkpiece) && uv instanceof Conveyor) {
      const moved = uv.advanceWorkpiece(pcb.group, elapsed * INFEED_SPEED, reverseWorkpiece);
      part.atSensor = moved.atSensor;
      if (reverseWorkpiece && moved.travel !== 0) part.sensorConfirmed = false;
    }
    if (infeedRunning) this.moveIoBelt("belt", infeedTravel);
    if (uvRunning) this.moveIoBelt("uv", uvTravel);
    if (uv instanceof Conveyor) {
      uv.setGuideOpening(onUv && !part.atSensor ? 1 : 0);
      uv.setInfrared(Boolean(signals.get("uv-sensor") || (onUv && part.atSensor)));
    }

    const observed = plc ? inspectionFromIo(plc, points) : null;
    const inspectionDone = Boolean(plc?.[PROCESS.visionSignals.done]);
    const robotGrab = closeCommand === true && !part.robotClampConfirmed;
    const slideGrab = slideClosed === true && !part.gantryClampConfirmed;
    if (robotGrip) part.robotClampConfirmed = closeCommand === true;
    if (slideClosed !== undefined) part.gantryClampConfirmed = slideClosed;
    const atBoard = robotGrip && nearBoardPlacement(robotGrip, pcb.group.position);
    const canGrab = onInfeed && robotState !== 5 && robotState !== 6 &&
        ((robotGrab && part.sensorConfirmed) || atBoard ||
          (robotState === 2 && (part.sensorConfirmed || robotGrab)) || robotState === 3 || robotState === 4);
    if (robotGrip && closeCommand === true && canGrab) {
      part.carrier = "robot";
      part.closed = true;
      part.inspectionArmed = !inspectionDone;
    } else if (slideGrip && slideClosed === true && onUv && part.atSensor &&
        ((slideGrab && part.sensorConfirmed) || nearBoardPlacement(slideGrip, pcb.group.position))) {
      part.carrier = "gantry";
      part.closed = true;
      pcb.group.visible = pcb.instance.visible;
    }

    if (part.carrier === "robot" && robotGrip && robot instanceof Robot) {
      part.cameraSeen ||= Boolean(robotState === 4 || signals.get("camera-light") || cameraRequested || atInspection);
      if (plc && !inspectionDone) part.inspectionArmed = true;
      if (!part.decision && part.cameraSeen && observed && part.inspectionArmed) part.decision = observed;
      if (dispensing) part.glue = clamp(part.glue + elapsed / (schedule.dispenseEnd - schedule.dispenseStart));
      pcb.pcb?.coat(part.glue, part.decision === "ng");
      if (robotOpening !== undefined && robotOpening <= .2) part.closed = true;
      if (part.closed) {
        this.followRobotWithBoard(pcb.group, parent, robot, robotGrip);
        this.invalidate();
      }
      const opened = part.closed && robotOpening !== undefined && robotOpening >= .65;
      const waste = this.waste;
      if (opened && replay && robotState === 6 && this.history?.end?.status === "ng") {
        const tray = [...this.sceneObjects.values()].find(item => item.asset.filename === WASTE_TRAY.filename && item.group.visible);
        const landing = tray && waste && pcb.pcb && recordedWasteLanding(pcb.group, pcb.pcb.footprint, tray.group, waste);
        this.placeObservedBoard(pcb, "ng", cycleId, landing);
      } else if (opened && robotState === undefined && part.decision === "ng" && waste) {
        const parked = !this.history && !manualPreview && pcb.instance.visible && this.wasteTray?.place(`live:${cycleId}`, pcb.group);
        const release = parked || waste;
        pcb.group.position.copy(release.position);
        pcb.group.quaternion.copy(release.rotation);
        if (parked) pcb.group.visible = false;
        part.carrier = "waste";
        this.invalidate();
      }
      if (opened || part.carrier !== "robot") {
        part.closed = false;
      }
    } else if (part.carrier === "gantry" && slideGrip) {
      if (slideClosed) part.closed = true;
      if (part.closed) {
        pcb.group.position.copy(slideGrip);
        this.invalidate();
      }
      if (part.closed && slideClosed === false && ((!this.history && !replay) || robotState === undefined || manualPreview)) {
        const finished = this.history || manualPreview || !pcb.instance.visible
          ? this.finishedBox?.slots[0]
          : this.finishedBox?.place(`live:${cycleId}`, pcb.group);
        if (finished) {
          pcb.group.position.copy(finished.position);
          pcb.group.quaternion.copy(finished.rotation);
          pcb.group.visible = (Boolean(this.history) || manualPreview) && pcb.instance.visible;
        }
        part.carrier = "finished";
        part.closed = false;
      }
    }
    if (glue instanceof Dispenser) {
      const coatingBoard = part.carrier === "robot" && dispensing;
      if (replay) {
        glue.setRecordedResinSurface(coatingBoard ? pcb.pcb?.shape ?? null : null);
      } else {
        glue.setResinEndpoint(coatingBoard ? pcb.pcb?.resinPoint(part.glue, part.decision === "ng", this.temp) ?? null : null);
      }
    }
  }

  private placeObservedBoard(pcb: Drawn, result: "ok" | "ng", cycleId: string, landing?: BoardPose) {
    const tray = result === "ok" ? this.finishedBox : this.wasteTray;
    const carrier = result === "ok" ? "finished" : "waste";
    if (this.livePart.carrier === carrier) return;
    const parked = !this.history && pcb.instance.visible ? tray?.place(`live:${cycleId}`, pcb.group) : undefined;
    const pose = landing ?? parked ?? tray?.slots[0] ?? (result === "ng" ? this.waste : undefined);
    if (!pose) return;
    pcb.group.position.copy(pose.position);
    pcb.group.quaternion.copy(pose.rotation);
    pcb.group.visible = !parked && pcb.instance.visible;
    this.livePart.carrier = carrier;
    this.livePart.closed = false;
    this.invalidate();
  }

  private followRobotWithBoard(board: Object3D, parent: Object3D, robot: Robot, grip: Vector3) {
    board.position.copy(grip);
    if (robot.workpieceGrip) robot.workpieceGrip.getWorldQuaternion(this.boardRotation);
    else {
      const direction = robot.tcp.getWorldDirection(this.boardDirection);
      this.boardRotation.setFromAxisAngle(verticalAxis, Math.atan2(direction.x, direction.z));
    }
    board.quaternion.copy(this.boardRotation).premultiply(parent.getWorldQuaternion(this.parentRotation).invert());
  }

  private moveIoBelt(kind: "belt" | "uv", distance: number) {
    const conveyor = this.device(kind)?.action;
    if (!(conveyor instanceof Conveyor)) return;
    this.ioTravel[kind] += distance;
    conveyor.setTravel(this.ioTravel[kind]);
    this.invalidate();
  }

  private setIoAction(action: string, active: boolean | undefined) {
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
      case "glue-gripper": {
        const dispenser = this.device("glue")?.action;
        if (dispenser instanceof Dispenser) dispenser.setHolderClosed(active === true);
        break;
      }
      case "gantry-gripper": {
        const item = this.device("gantry");
        const gantry = item?.action;
        if (gantry instanceof Gantry) {
          if (active === undefined) gantry.setOpening(sceneGantryOpening(gantry, item?.instance.gantryGripperOpen));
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
    const dispensing = t >= schedule.dispenseStart && t < schedule.dispenseEnd &&
      (frame.plc.dispensing ?? true);
    const motion = this.workpieceMotion;
    const decision = this.simulatedInspection(frame);
    const gap = frame.plc.glueGap ?? (decision === "ng");
    const hasSlot = Boolean(this.finishedBox?.slots[0]);
    if (gantry instanceof Gantry) {
      const slide = PROCESS.gantry;
      const pick = clamp((slide.dropX - frame.plc.gantryX) / (slide.dropX - slide.pickX));
      const descent = clamp((slide.raisedY - frame.plc.gantryY) / (slide.raisedY - slide.pickY));
      const placing = t >= schedule.gantryLift ? 1 - pick : 0;
      const hold = decision === "ok" && t >= schedule.gantryTraverse && !hasSlot;
      gantry.setX(frame.plc.gantryX + (motion?.slideX ?? 0) * pick + (motion?.slideDropX ?? 0) * placing, !!motion);
      const lift = frame.plc.gantryY + ((motion?.slideY ?? 0) * pick + (motion?.slideDropY ?? 0) * placing) * descent;
      gantry.setY(hold ? slide.raisedY : lift);
      gantry.setOpening(hold ? .12 : frame.plc.gantryOpening, this.compactLayout ? .0323 : 0);
    }
    if (camera instanceof VisionCamera) camera.setFlash(frame.captures.some(shot => shot.at !== null && t >= shot.at && t - shot.at < 0.25));
    if (glue instanceof Dispenser) {
      const align = ramp(t, schedule.dispenseAligned, schedule.dispenseAligned + .25);
      const retract = 1 - ramp(t, schedule.dispenseEnd, schedule.dispenseRetracted);
      glue.setNeedleExtension(align * retract);
    }
    if (uv instanceof Conveyor) {
      const nominalTravel = frame.plc.beltTravel;
      const uvTravel = motion
        ? motion.uvEntry.distanceTo(motion.uvDwell) * clamp(nominalTravel / uvApproachDistance) +
          motion.uvDwell.distanceTo(motion.uvExit) * clamp((nominalTravel - uvApproachDistance) / uvExitDistance)
        : nominalTravel;
      uv.setActive(frame.plc.uvLampOn);
      uv.setTravel(this.compactLayout ? -uvTravel : uvTravel);
      uv.setGuideOpening(decision === "ok" && t >= schedule.inspectionExit && t < schedule.uvEnd ? 1 : 0);
      uv.setInfrared(decision === "ok" && t >= schedule.uvEnd && t < schedule.gantryGrasp);
    }
    if (belt instanceof Conveyor) {
      belt.setTravel(0);
      belt.setGuideOpening(0);
      belt.setInfrared(t < schedule.robotGrasp);
    }
    if (pcb?.group.parent) {
      this.applyWorkpiece(pcb, pcb.group.parent, frame, decision, robot, gantry, motion);
      pcb.pcb?.coat(frame.plc.glueProgress, gap);
    }
    if (glue instanceof Dispenser) {
      const point = dispensing && pcb?.pcb ? pcb.pcb.resinPoint(frame.plc.glueProgress, gap, this.temp) : null;
      glue.setResinEndpoint(point);
    }
  }

  private simulatedInspection(frame: SimulationFrame): InspectionDecision | null {
    if (frame.plc.io?.[PROCESS.visionSignals.done] !== undefined) return inspectionFromIo(frame.plc.io);
    const result = frame.captures.find(capture => capture.captureSeq === 2 && capture.at !== null &&
      frame.elapsed >= capture.at)?.result;
    return result === "ok" || result === "ng" ? result : null;
  }

  private applyWorkpiece(pcb: Drawn, parent: Object3D, frame: SimulationFrame, decision: InspectionDecision | null,
    robot: Action | undefined, gantry: Action | undefined, motion?: WorkpieceMotion) {
    const t = frame.elapsed;
    const points = this.compactLayout ? workpiece : PROCESS.legacyWorkpiece;
    const waste = this.waste;
    const finished = this.finishedBox?.slots[0];
    const board = pcb.group;
    board.visible = pcb.instance.visible;
    const position = this.position;
    const robotReleased = t >= schedule.robotRelease && frame.abb.opening >= .65;
    const gantryReleased = Boolean(finished) && t >= schedule.gantryRelease && frame.plc.gantryOpening >= .65;
    if (robotReleased && decision === "ng" && waste) {
      board.position.copy(waste.position);
      board.quaternion.copy(waste.rotation);
      return;
    }
    if (decision === "ok" && gantryReleased && finished) {
      board.position.copy(finished.position);
      board.quaternion.copy(finished.rotation);
      return;
    }

    if (t >= schedule.robotGrasp && (!robotReleased || !decision || (decision === "ng" && !waste)) &&
        robot instanceof Robot) {
      const direction = robot.tcp.getWorldDirection(this.boardDirection);
      direction.y = 0;
      direction.normalize();
      (robot.workpieceGrip ?? robot.tcp).getWorldPosition(position);
      if (!robot.workpieceGrip) position.addScaledVector(direction, PROCESS.robotGripOffset);
      parent.worldToLocal(position);
      this.followRobotWithBoard(board, parent, robot, position);
      return;
    }
    if (decision === "ok" && t >= schedule.gantryGrasp && !gantryReleased && gantry instanceof Gantry && gantry.grip) {
      parent.worldToLocal(gantry.grip.getWorldPosition(position));
    } else if (t < schedule.robotGrasp || !robotReleased || !decision) {
      this.positionBoardAtInfeed(pcb);
      return;
    } else {
      const travel = frame.plc.beltTravel;
      const approach = clamp(travel / uvApproachDistance);
      const exit = clamp((travel - uvApproachDistance) / uvExitDistance);
      if (motion) {
        if (travel < uvApproachDistance) position.lerpVectors(motion.uvEntry, motion.uvDwell, approach);
        else position.lerpVectors(motion.uvDwell, motion.uvExit, exit);
      } else if (travel >= uvApproachDistance) {
        position.fromArray(points.uvDwell).lerp(this.temp.fromArray(points.gantryIn), exit);
      } else {
        position.fromArray(points.uvIn).lerp(this.temp.fromArray(points.uvDwell), approach);
      }
    }
    const reference = this.compactLayout ? points.infeed : points.fixture;
    // Imported preset copies may still use the original PCB origin.
    const originalPreset = this.compactLayout && pcb.instance.id === "pcb-01" &&
      pcb.instance.position.every((value, index) => value === workpiece.fixture[index]);
    if (!motion && !originalPreset && t < schedule.gantryGrasp) {
      position.add(this.temp.fromArray(pcb.instance.position)).sub(this.temp.fromArray(reference));
    }
    board.position.copy(position);
    board.quaternion.setFromAxisAngle(verticalAxis, motion?.uvBoardYaw ?? UV_BOARD_YAW);
  }

  private setRobotPose(robot: Robot, frame: Frame) {
    robot.setJointAngles(frame.abb.joints, frame.source === "live" ? "controller" : "model");
    if (frame.source === "simulation") {
      this.workpieceMotion?.aim(frame, this.simulatedInspection(frame), this.waste);
    }
  }

  private drawStageTrace(robot?: Robot) {
    if (!this.stageTraceDirty) return;
    this.count = 0;
    this.lastPoint.set(Infinity, Infinity, Infinity);
    for (const point of this.stageTracePoints) this.appendPoint(this.position.fromArray(point.tcpM), traceSpacingSquared);
    const lastArchived = this.stageTracePoints.at(-1)?.at ?? -1;
    for (const sample of this.stageSamples) {
      if (sample.source === "live") {
        if (sample.abb.tcpValid === false || sample.elapsed <= lastArchived) continue;
        this.position.fromArray(sample.abb.tcpM);
      } else if (robot) {
        this.setRobotPose(robot, sample);
        robot.tcp.getWorldPosition(this.position);
      } else continue;
      this.appendPoint(this.position, sample.source === "live" ? traceSpacingSquared : 2.5e-7);
    }
    this.path.geometry.setDrawRange(0, this.count);
    this.path.geometry.getAttribute("position").needsUpdate = true;
    this.stageTraceDirty = false;
  }

  private trace(frame: Frame, robot: Robot) {
    if (this.framing === "trace") {
      this.drawStageTrace(robot);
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
               (frame.source === "live" ? frame.abb.tcpValid !== false : frame.elapsed <= schedule.robotParked)) {
      if (frame.source === "live") this.position.fromArray(frame.abb.tcpM);
      else {
        this.setRobotPose(robot, frame);
        robot.tcp.getWorldPosition(this.position);
      }
      this.appendPoint(this.position, frame.source === "live" ? traceSpacingSquared : undefined);
    }
    if (switched || movedBackward || this.count !== previousCount) {
      this.path.geometry.setDrawRange(0, this.count);
      this.path.geometry.getAttribute("position").needsUpdate = true;
    }
  }

  private appendPoint(point: Vector3, minDistanceSquared = 0.00010) {
    if (this.lastPoint.distanceToSquared(point) < minDistanceSquared) return;
    if (this.count >= maxTracePoints) {
      // Keep the first and latest points, reducing only the older display points.
      let kept = 1;
      for (let index = 2; index < this.count - 1; index += 2) {
        this.tracePositions.copyWithin(kept++ * 3, index * 3, index * 3 + 3);
      }
      this.tracePositions.copyWithin(kept * 3, (this.count - 1) * 3, this.count * 3);
      this.count = kept + 1;
    }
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
    const paced60 = this.workcellView;
    if (paced60 && time + 1 < this.nextMonitorDrawAt) return;
    if (!paced60 && this.softwareRendering && time - this.lastDrawAt < 42) return;
    const recorded = this.workcellView && this.readHistoryTime && this.history?.frames[0]?.source !== "simulation"
      ? this.history : null;
    const playbackAt = recorded ? this.readHistoryTime?.() : undefined;
    const frame = recorded && playbackAt !== undefined ? frameFromHistory(recorded, playbackAt) : this.read();
    if (trace && (!frame || recorded)) this.drawStageTrace();
    const monitoring = this.workcellView && !recorded && frame?.source !== "simulation";
    const live = monitoring && !this.history ? this.handlers.readWorkcell?.() ?? null : null;
    const liveStageChanged = live?.liveStage !== this.monitorWorkcell?.liveStage || live?.liveElapsed !== this.monitorWorkcell?.liveElapsed;
    this.monitorWorkcell = live;
    const debug = monitoring && Boolean(this.handlers.readBlueprint?.()?.ioDebugEnabled);
    const debugChanged = monitoring && debug !== this.showingIoDebug;
    if (debugChanged) {
      this.showingIoDebug = debug;
      this.gantryFollower.reset();
      this.finishedBox?.clear();
      this.wasteTray?.clear();
      this.clearManualPcbs();
      this.restorePose(!debug);
    }
    if (recorded && playbackAt !== undefined) {
      this.applyWorkcellReplay(recorded, time, playbackAt, frame);
    } else if (frame) {
      const sourceChanged = frame.source !== this.last?.source;
      if (sourceChanged && this.last) this.restorePose();
      if (debugChanged || sourceChanged || frame.elapsed !== this.lastTime || frame.cycleId !== this.last?.cycleId ||
          (frame.source === "live" && frame.sequence !== this.last?.sequence)) this.apply(frame);
    } else if (this.last) {
      const preserveGantryFeedback = monitor && !this.history && this.last.source === "live";
      this.last = null;
      this.lastTime = -1;
      if (!trace) {
        this.traceKey = "";
        this.path.geometry.setDrawRange(0, 0);
      }
      if (!preserveGantryFeedback) this.restorePose();
      this.updateMonitorStage();
    } else if (liveStageChanged) {
      this.updateMonitorStage();
      this.invalidate();
    }
    const real = frame?.source === "live" ? frame : null;
    let gantryPose: GantryPose | undefined;
    if (monitoring && !debug) {
      const registers = this.history ? real?.plc.registers : this.handlers.readPlcRegisters?.() ?? real?.plc.registers;
      const overrides = !this.history && live?.liveMode === "manual" ? live.manualIoOverrides : undefined;
      const overrideRegisters = Object.fromEntries(Object.entries(overrides ?? {})
        .filter(([, value]) => typeof value === "number")) as PlcRegisters;
      gantryPose = this.gantryFollower.update({ ...registers, ...overrideRegisters }, time,
        Boolean(this.history) || this.reducedMotion.matches);
    } else if (!recorded && !debug) this.releaseGantryFeedback();
    const points = monitoring ? this.handlers.readIo() : undefined;
    const blueprintApplied = monitoring && this.applyMonitorBlueprint(time, points);
    if (monitoring && !blueprintApplied) {
      if (debug) {
        const simulatedRegisters = Object.fromEntries((points ?? []).flatMap(point =>
          point.address.startsWith("VD") && typeof point.override === "number" ? [[point.address, point.override]] : []));
        const released = points?.find(point => point.address === PLC_STOP_SIGNAL)?.override !== false;
        if (released && Object.keys(simulatedRegisters).length) gantryPose = this.gantryFollower.update(simulatedRegisters, time);
        else if (released) this.releaseGantryFeedback();
      }
      const abb = debug ? null : (!this.history ? this.handlers.readAbbLive?.() : null) ?? real?.abb ?? null;
      if (!debug && (!real || !this.history)) this.applyLiveAbb(time, !real && !trace);
      else if (this.abbLiveActive) this.clearLiveAbbTracking();
      if (gantryPose) this.applyGantryFeedback(gantryPose, time);
      const pinned = trace && !live && !this.history && real;
      const productionActive = !debug && (this.history || pinned ? Boolean(real) : Boolean(live?.liveRunning));
      this.applyMonitorIo(time, debug ? null : real, abb, debug, productionActive, points,
        debug ? null : real?.plc.io ?? this.handlers.readPlcIo?.() ?? null,
        pinned ? { stage: pinned.stage, elapsed: 0 } : undefined);
    } else {
      if (blueprintApplied) this.gantryFollower.reset();
      if (this.abbLiveActive) this.clearLiveAbbTracking();
    }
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
    const firstMonitorFrame = this.monitorEntryPending && this.matteFinish;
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
    if (this.snap && this.tool === "translate" && entry.asset.kind !== "pcb" && anchor?.ownerId === entry.instance.parentId) {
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
    this.host.ownerDocument.defaultView?.removeEventListener("pagehide", this.checkpointManualPcbs);
    this.renderer.setAnimationLoop(null);
    this.cancelEditorDraw();
    this.observer.disconnect();
    window.clearTimeout(this.bufferResizeTimer);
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
