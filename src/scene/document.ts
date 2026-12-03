import { PROCESS, type JointAngles, type Vec3 } from "../sim/types";

export type Quaternion = [number, number, number, number];
export type AssetKind = "table" | "robot" | "camera" | "glue" | "uv" | "belt" | "gantry" | "pcb" | "tray" | "gripper";

export interface Asset {
  id: string;
  kind: AssetKind;
  label: string;
  filename: string | null;
  nodeBindings: Record<string, string>;
}

export interface Instance {
  id: string;
  assetId: string;
  label: string;
  parentId: string | null;
  anchorId: string | null;
  position: Vec3;
  rotation: Quaternion;
  scale: Vec3;
  visible: boolean;
  driven: boolean;
  robotJoints?: JointAngles;
  gantryGripperOpen?: boolean;
  referenceCheck?: ReferenceCheck;
}

export interface ReferenceCheck {
  point: Vec3;
  actualMm?: [number | null, number | null, number | null];
  source?: "manual" | "abb";
  readAt?: string;
}

export interface Anchor {
  id: string;
  label: string;
  ownerId: string;
  position: Vec3;
}

export type Operation = { stage: string; input: string; output: string };
export const DEFAULT_WORK_PLAN: Operation[] = PROCESS.steps.map((step, index) => ({
  stage: step.id, input: "I0." + index, output: "Q0." + index,
}));
export const PLC_INPUT = /^I\d{1,5}\.[0-7]$/;
export const PLC_PLAN_INPUT = /^[IM]\d{1,5}\.[0-7]$/;
export const PLC_OUTPUT = /^Q\d{1,5}\.[0-7]$/;
export const WORK_PLAN_OUTPUT = /^(?:Q\d{1,5}\.[0-7]|DO\d{1,3}_\d{1,2})$/;

export interface SceneDocument {
  schemaVersion: 1;
  sceneRevision: number;
  name: string;
  units: "m";
  coordinateSystem: "Y_UP";
  assets: Asset[];
  instances: Instance[];
  anchors: Anchor[];
  workPlan?: Operation[];
}

export interface SceneBundle {
  document: SceneDocument;
  files: Record<string, Blob>;
}

export const modelUrl = (asset: Asset) => "/models/" + encodeURIComponent(asset.filename ?? "");

export function getAssetFile(bundle: SceneBundle, asset: Asset): Blob | undefined {
  return Object.hasOwn(bundle.files, asset.id) ? bundle.files[asset.id] : undefined;
}

export const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const MAX_SCENE_ASSETS = 64;
export const DEFAULT_ROBOT_JOINTS: JointAngles = [0, 0, 0, 0, 0, 0];
export const MAX_EDITOR_JOINT_ANGLE = 3600;
const pcbModel = "pcb 电路板.glb";
const legacyGantryModel = "龙门架.glb";
const priorGantryModel = "龙门架_新.glb";
const GANTRY: Asset = {
  id: "gantry", kind: "gantry", label: "龙门架", filename: "龙门架_新2.glb",
  nodeBindings: { x: "Y_Axis", y: "Z_Axis", left: "Jaw_Left", right: "Jaw_Right" },
};
export const ROBOT_MODEL = "六轴机器人.glb";
const legacyRobotModel = "ABB 机器人.glb";
const replacedModels = new Map([
  [legacyRobotModel, [{ size: 12626784, sha256: "f80f41672919eb8159485a410f8367d1137baf1e7010d074673b4c7939d58c51" }]],
  ["夹爪.glb", [{ size: 1498132, sha256: "4469a3867b5ae25365a33a17be64681ea5d95f13cb0f2c97445754346081a533" }]],
  [priorGantryModel, [
    { size: 3937616, sha256: "2d1ea82b2cc3bf22d04e043a2e7c460cfc9b05deffd11d5be258fdf6039131ad" },
    { size: 3939964, sha256: "1577d1b558c2bad1f346b96a3494439eae13457b696ed523f2da8dba8908030a" },
  ]],
]);
const robotLabel = "六轴机器人";
export const ROBOT_GRIPPER: Asset = {
  id: "abb-gripper", kind: "gripper", label: "机器人夹爪", filename: "夹爪.glb",
  nodeBindings: { left: "Jaw_Left", right: "Jaw_Right" },
};
export const WASTE_TRAY: Asset = {
  id: "waste-tray", kind: "tray", label: "废料托盘", filename: "废料托盘.glb", nodeBindings: {},
};
export const FINISHED_BOX: Asset = {
  id: "finished-box", kind: "tray", label: "成品区盒子", filename: "成品区盒子.glb", nodeBindings: {},
};
export const ASSETS: Asset[] = [
  { id: "workbench", kind: "table", label: "工作台", filename: "工作台.glb", nodeBindings: {} },
  { id: "abb-irb120", kind: "robot", label: robotLabel, filename: ROBOT_MODEL, nodeBindings: {
    j1: "J1", j2: "J2", j3: "J3", j4: "J4", j5: "J5", j6: "J6",
    tool: "ToolMount", left: "Gripper_Left", right: "Gripper_Right",
  } },
  { id: "camera-usb", kind: "camera", label: "USB 工业相机", filename: "相机.glb",
    nodeBindings: { capture: "capture_effect" } },
  { id: "uv-dispenser", kind: "glue", label: "UV 胶筒", filename: "胶筒.glb",
    nodeBindings: { syringe: "syringe" } },
  { id: "uv-conveyor", kind: "uv", label: "UV 固化输送带", filename: "传送带附带 UV 灯.glb",
    nodeBindings: { belt: "belt", lamp: "uv_emitter", left: "guide_left", right: "guide_right" } },
  { id: "conveyor", kind: "belt", label: "传送带", filename: "传送带.glb",
    nodeBindings: { belt: "conveyor_belt", surface: "belt_surface", left: "guide_arm_negative_z", right: "guide_arm_positive_z" } },
  GANTRY,
  { id: "pcb", kind: "pcb", label: "PCB 工件", filename: pcbModel, nodeBindings: {} },
  WASTE_TRAY, FINISHED_BOX, ROBOT_GRIPPER,
];

export const usesRobotTool = (asset: Asset) => asset.kind === "robot" && asset.filename === ROBOT_MODEL;

export function sceneRobotJoints(instance: Instance, builtInRobot: boolean): JointAngles {
  return instance.robotJoints ?? (builtInRobot ? PROCESS.robotEditorZeroJointsDeg as JointAngles : DEFAULT_ROBOT_JOINTS);
}

function resolveBundledGantry(asset: Asset, files: SceneBundle["files"]): Asset {
  if (asset.kind === "gantry" && !Object.hasOwn(files, asset.id) &&
      (asset.filename === priorGantryModel || (asset.id === GANTRY.id && asset.filename === legacyGantryModel))) {
    return { ...asset, filename: GANTRY.filename, nodeBindings: GANTRY.nodeBindings };
  }
  return asset;
}

export async function upgradeModelBundle(bundle: SceneBundle): Promise<SceneBundle> {
  const { document } = bundle;
  const robotAssets = new Map(document.assets.filter(asset => asset.kind === "robot" || asset.kind === "gripper")
    .map(asset => [asset.id, asset]));
  const name = (label: string, kind: AssetKind) => {
    if (kind === "robot" && /^ABB IRB\s*120\b/i.test(label)) return label.replace(/^ABB IRB\s*120\b/i, robotLabel);
    return label.replace(/\bABB\b\s*/gi, kind === "gripper" ? "机器人" : "").trim() || robotLabel;
  };
  let files = bundle.files;
  let changed = false;
  const assets = await Promise.all(document.assets.map(async asset => {
    const label = robotAssets.has(asset.id) ? name(asset.label, asset.kind) : asset.label;
    const filename = asset.kind === "robot" && asset.filename === legacyRobotModel ? ROBOT_MODEL : asset.filename;
    const embedded = getAssetFile(bundle, asset);
    const old = replacedModels.get(asset.filename ?? "")?.find(candidate => candidate.size === embedded?.size);
    // Replace exact older bundled copies from portable scenes and preserve user-supplied models.
    if (old && embedded && globalThis.crypto?.subtle) {
      const digest = await crypto.subtle.digest("SHA-256", await embedded.arrayBuffer());
      const sha = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      if (sha === old.sha256) {
        if (files === bundle.files) files = { ...files };
        delete files[asset.id];
        changed = true;
      }
    }
    const current = resolveBundledGantry(label === asset.label && filename === asset.filename
      ? asset : { ...asset, label, filename }, files);
    if (current !== asset) changed = true;
    return current;
  }));
  const instances = document.instances.map(item => {
    const asset = robotAssets.get(item.assetId);
    if (!asset) return item;
    const label = name(item.label, asset.kind);
    if (label === item.label) return item;
    changed = true;
    return { ...item, label };
  });
  return changed ? { document: { ...document, assets, instances }, files } : bundle;
}

/** The renderer and portable ZIPs must resolve the same files, including the wrist-mounted tool. */
export function referencedModels(assets: Asset[], instances: Instance[], files: SceneBundle["files"] = {}): Asset[] {
  const ids = new Set(instances.map(item => item.assetId));
  const models = assets.filter(asset => ids.has(asset.id)).map(asset => {
    if (asset.kind === "pcb" && asset.filename === null) return { ...asset, filename: pcbModel };
    return resolveBundledGantry(asset, files);
  });
  if (models.some(usesRobotTool)) {
    let tool = assets.find(asset => asset.kind === "gripper");
    if (!tool) {
      let id = ROBOT_GRIPPER.id;
      for (let i = 1; assets.some(asset => asset.id === id); i++) id = ROBOT_GRIPPER.id + "-" + i;
      tool = { ...ROBOT_GRIPPER, id };
    }
    if (!ids.has(tool.id)) models.push(tool);
  }
  return models;
}

const yaw = (radians: number): Quaternion => [0, Math.sin(radians / 2), 0, Math.cos(radians / 2)];
export const DEFAULT_WORKBENCH_ID = "cell-01-workbench";
const tableTop = 0.718;
const uvConveyorScaleY = 1.115;
// Surface heights in the bundled GLBs, measured from their mounting planes.
export const DEFAULT_CONVEYOR_SCALE_Y = uvConveyorScaleY * 0.10634524 / 0.13776423;

export function newInstance(asset: Asset, location: Vec3, parentId: string | null, anchorId: string | null): Instance {
  const suffix = Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(16).padStart(8, "0")).join("");
  return {
    id: asset.id.slice(0, 46) + "-" + suffix, assetId: asset.id, label: asset.label,
    parentId, anchorId, position: [...location], rotation: yaw(usesRobotTool(asset) ? PROCESS.robotBase.yaw : 0),
    scale: [1, 1, 1], visible: true, driven: false,
  };
}

function initial(asset: Asset, id: string, position: Vec3, scale: Vec3, angle = 0): Instance {
  const bench = asset.kind === "table";
  return {
    id, assetId: asset.id, label: asset.label, position, rotation: yaw(angle), scale,
    parentId: bench ? null : DEFAULT_WORKBENCH_ID, anchorId: bench ? null : "table.top",
    visible: true, driven: !bench && asset.kind !== "tray",
  };
}

export const DEFAULT_SCENE: SceneDocument = {
  schemaVersion: 1, sceneRevision: 1, name: "CELL-01 工作台", units: "m", coordinateSystem: "Y_UP",
  assets: ASSETS,
  instances: [
    // +X is workstation right, and +Z faces the operator.
    initial(ASSETS[0], DEFAULT_WORKBENCH_ID, [0, 0, 0], [1, 1, 1]),
    initial(ASSETS[1], "robot-01", PROCESS.robotBase.position as Vec3,
      [PROCESS.robotBase.scale, PROCESS.robotBase.scale, PROCESS.robotBase.scale], PROCESS.robotBase.yaw),
    initial(ASSETS[2], "cam-01", [0.632, tableTop, -0.399], [0.69, 0.69, 0.69], Math.PI / 4),
    initial(ASSETS[3], "dispenser-01", [0.93, tableTop, 0.51], [0.67, 0.58, 0.67], Math.PI),
    initial(ASSETS[4], "uv-01", [-0.185, tableTop, 0.485], [1.08, uvConveyorScaleY, 0.86]),
    initial(ASSETS[5], "belt-01", [0.7697, tableTop, -0.1397], [0.75, DEFAULT_CONVEYOR_SCALE_Y, 0.84], -Math.PI / 2),
    initial(ASSETS[6], "gantry-01", [-0.865, tableTop, 0.1150508], [1.65, 0.84, 0.87], Math.PI / 2),
    initial(ASSETS[7], "pcb-01", PROCESS.workpiece.infeed as Vec3, [1, 1, 1]),
    initial(WASTE_TRAY, "waste-tray-01", [-0.25, tableTop, -0.34], [1, 1, 1]),
    initial(FINISHED_BOX, "finished-box-01", [PROCESS.workpiece.outfeed[0], tableTop, PROCESS.workpiece.outfeed[2]], [1, 1, 1]),
  ],
  anchors: [{ id: "table.top", label: "工作台台面", ownerId: DEFAULT_WORKBENCH_ID, position: [0, tableTop, 0] }],
  workPlan: DEFAULT_WORK_PLAN,
};

export const DEFAULT_BUNDLE: SceneBundle = { document: DEFAULT_SCENE, files: {} };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteVector(value: unknown, length: number, max: number) {
  return Array.isArray(value) && value.length === length &&
    value.every(n => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= max);
}

function named(value: unknown, max = 90): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

const retiredWorkSteps = new Set(["transfer", "align", "convey"]);

export function validateWorkPlan(value: unknown): Operation[] {
  if (!Array.isArray(value) || value.length > PROCESS.steps.length + retiredWorkSteps.size) throw new Error("作业蓝图的工序数量无效");
  const stages = new Set<string>();
  const plan: Operation[] = [];
  for (const item of value) {
    if (!record(item) || typeof item.stage !== "string" || stages.has(item.stage) ||
        (!retiredWorkSteps.has(item.stage) && !PROCESS.steps.some(step => step.id === item.stage)) ||
        typeof item.input !== "string" || (item.input && !PLC_PLAN_INPUT.test(item.input)) ||
        typeof item.output !== "string" || (item.output && !WORK_PLAN_OUTPUT.test(item.output))) {
      throw new Error("作业蓝图包含重复工序或无效的 I/O 地址");
    }
    stages.add(item.stage);
    if (!retiredWorkSteps.has(item.stage)) plan.push({ stage: item.stage, input: item.input, output: item.output });
  }
  // Older complete plans lacked an infeed stage. Its new signal needs its own address.
  if (plan.length === PROCESS.steps.length - 1 && !stages.has("infeed") &&
      [...retiredWorkSteps].every(stage => stages.has(stage))) {
    plan.unshift({ stage: "infeed", input: "", output: "" });
  }
  return plan;
}

export function validateDocument(value: unknown): SceneDocument {
  if (!record(value) || value.schemaVersion !== 1 || value.units !== "m" || value.coordinateSystem !== "Y_UP") {
    throw new Error("场景版本或坐标格式不受支持");
  }
  if (!named(value.name) || !Number.isSafeInteger(value.sceneRevision) || Number(value.sceneRevision) < 1) {
    throw new Error("场景名称或修订号无效");
  }
  if (!Array.isArray(value.assets) || !Array.isArray(value.instances) || !Array.isArray(value.anchors) ||
      value.assets.length > MAX_SCENE_ASSETS + Number(value.assets.some(a => record(a) && a.kind === "gripper")) ||
      value.instances.length > 128 || value.anchors.length > 128) {
    throw new Error("场景资产、实例或锚点数量无效");
  }
  const plan = value.workPlan === undefined ? undefined : validateWorkPlan(value.workPlan);
  const assets = new Map<string, Asset>();
  for (const a of value.assets) {
    if (!record(a) || typeof a.id !== "string" || !ID.test(a.id) || assets.has(a.id) ||
      !ASSETS.some(item => item.kind === a.kind) || !named(a.label) ||
      (!(a.kind === "pcb" && a.filename === null) &&
        (!named(a.filename, 126) || !a.filename.endsWith(".glb") || /[\/\\]/.test(a.filename))) ||
      !record(a.nodeBindings) || Object.values(a.nodeBindings).some(n => !named(n, 128))) {
      throw new Error("模型资产或可动节点定义无效");
    }
    const required = ASSETS.find(item => item.kind === a.kind)?.nodeBindings ?? {};
    if (Object.keys(required).some(role => !named((a.nodeBindings as Record<string, unknown>)[role], 128))) {
      throw new Error(a.label + "缺少所需节点绑定");
    }
    assets.set(a.id, a as unknown as Asset);
  }

  const instances = new Map<string, Instance>();
  const driven = new Set<AssetKind>();
  for (const i of value.instances) {
    const a = record(i) && typeof i.assetId === "string" ? assets.get(i.assetId) : undefined;
    if (!a || !record(i) || typeof i.id !== "string" || !ID.test(i.id) || instances.has(i.id) ||
      !named(i.label) || [i.parentId, i.anchorId].some(id => id !== null && (typeof id !== "string" || !ID.test(id))) ||
      !finiteVector(i.position, 3, 250) || !finiteVector(i.rotation, 4, 1.00001) ||
      Math.abs(Math.hypot(...i.rotation as number[]) - 1) > 0.0001 ||
      !finiteVector(i.scale, 3, 100) || (i.scale as number[]).some(n => n < 0.005) ||
      typeof i.visible !== "boolean" || typeof i.driven !== "boolean") {
      throw new Error("模型实例的引用、变换或尺寸无效");
    }
    if (i.driven && driven.has(a.kind)) throw new Error("同类设备只能有一个驱动实例");
    if (i.robotJoints !== undefined && (a.kind !== "robot" || !finiteVector(i.robotJoints, 6, MAX_EDITOR_JOINT_ANGLE))) {
      throw new Error("机器人轴角度无效");
    }
    if (i.gantryGripperOpen !== undefined && (a.kind !== "gantry" || typeof i.gantryGripperOpen !== "boolean")) {
      throw new Error("龙门架夹爪状态无效");
    }
    if (i.referenceCheck !== undefined) {
      const check = i.referenceCheck;
      if (!record(check) || !finiteVector(check.point, 3, 250) ||
          (check.actualMm !== undefined && (!Array.isArray(check.actualMm) || check.actualMm.length !== 3 ||
            !check.actualMm.every(v => v === null || (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 250000)))) ||
          (check.source !== undefined && check.source !== "abb" && check.source !== "manual") ||
          (check.readAt !== undefined && (typeof check.readAt !== "string" || !Number.isFinite(Date.parse(check.readAt))))) {
        throw new Error("工位参考点或实测坐标无效");
      }
    }
    if (i.driven) driven.add(a.kind);
    instances.set(i.id, i as unknown as Instance);
  }

  const anchors = new Map<string, Anchor>();
  for (const a of value.anchors) {
    if (!record(a) || typeof a.id !== "string" || !ID.test(a.id) || anchors.has(a.id) || !named(a.label) ||
      typeof a.ownerId !== "string" || !instances.has(a.ownerId) || !finiteVector(a.position, 3, 250)) {
      throw new Error("安装锚点引用无效");
    }
    anchors.set(a.id, a as unknown as Anchor);
  }
  for (const i of instances.values()) {
    const ancestors = new Set([i.id]);
    let parent = i.parentId;
    while (parent) {
      const next = instances.get(parent);
      if (!next || ancestors.has(parent)) throw new Error("实例层级包含无效父级或循环引用");
      ancestors.add(parent);
      parent = next.parentId;
    }
    if (i.anchorId && anchors.get(i.anchorId)?.ownerId !== i.parentId) {
      throw new Error("安装锚点与实例父级不一致");
    }
  }
  const document = value as unknown as SceneDocument;
  return plan && document.workPlan?.some(item => retiredWorkSteps.has(item.stage))
    ? { ...document, workPlan: plan } : document;
}
