import { localHost } from "../ui/assistantLan";
import sharedWorkspace from "../../shared/scene-workspace.json";
import { PROCESS, type Vec3 } from "../sim/types";
import { ASSETS, CONVEYOR_REFERENCE_MOUNTS, DEFAULT_CONVEYOR_SCALE_Y, DEFAULT_WORKBENCH_ID, FINISHED_BOX, MAX_SCENE_ASSETS, WASTE_TRAY, upgradeModelBundle, usesRobotTool, validateDocument, validateWorkPlan, type Asset, type Instance, type Operation, type Quaternion, type SceneBundle, type SceneDocument } from "./document";

const DEFAULT_LAYOUT_VERSION = 8;
type StoredRevisions<B = SceneBundle> = { active: B; previous?: B; defaultLayoutVersion?: number };
export type WorkspaceData<B = SceneBundle> = { revisions?: StoredRevisions<B>; workPlan?: Operation[] };

const legacyPresetAssets: Readonly<Record<string, string>> = {
  "robot-01": "abb-irb120", "cam-01": "camera-usb", "dispenser-01": "uv-dispenser",
  "uv-01": "uv-conveyor", "belt-01": "conveyor", "gantry-01": "gantry",
};

function legacyInstance(asset: Asset, id: string, position: Vec3, driven = false): Instance {
  return { id, assetId: asset.id, label: asset.label, parentId: DEFAULT_WORKBENCH_ID, anchorId: "table.top",
    position, rotation: [0, 0, 0, 1], scale: [1, 1, 1], visible: true, driven };
}

function alignPresetConveyors(bundle: SceneBundle): SceneBundle {
  const { instances } = bundle.document;
  const belt = instances.find(item => item.id === "belt-01" && item.assetId === "conveyor");
  const uv = instances.find(item => item.id === "uv-01" && item.assetId === "uv-conveyor");
  // Upgrade saved copies of the preset that still use its original vertical transforms.
  if (belt?.parentId !== DEFAULT_WORKBENCH_ID || uv?.parentId !== DEFAULT_WORKBENCH_ID ||
      belt.position[1] !== 0.718 || uv.position[1] !== 0.718 ||
      belt.scale[1] !== 0.40 || uv.scale[1] !== 1.115 ||
      belt.rotation[0] || belt.rotation[2] || uv.rotation[0] || uv.rotation[2] ||
      Object.hasOwn(bundle.files, belt.assetId) || Object.hasOwn(bundle.files, uv.assetId)) return bundle;

  const fixtureY = PROCESS.workpiece.fixture[1];
  return {
    ...bundle,
    document: {
      ...bundle.document,
      instances: instances.map(item => {
        if (item === belt) return { ...item, scale: [item.scale[0], DEFAULT_CONVEYOR_SCALE_Y, item.scale[2]] };
        if (item.id === "pcb-01" && item.parentId === DEFAULT_WORKBENCH_ID && item.position[1] === 0.764) {
          return { ...item, position: [item.position[0], fixtureY, item.position[2]] };
        }
        return item;
      }),
    },
  };
}

function updateSavedBundle(bundle: SceneBundle, version: number): SceneBundle {
  const aligned = version < 6 ? alignPresetConveyors(bundle) : bundle;
  let document = aligned.document;
  const part = document.instances.find(item => item.id === "pcb-01" && item.parentId === DEFAULT_WORKBENCH_ID &&
    [PROCESS.workpiece.fixture, [0.79, 0.839575, -0.454], [0.796, 0.918, -0.454], [0.80763, 0.83958, 0.214]].some(position =>
      item.position.every((value, index) => value === position[index])));
  if (version < 6 && part) {
    document = { ...document, instances: document.instances.map(item =>
      item === part ? { ...item, position: [...PROCESS.workpiece.infeed] as Vec3 } : item) };
  }
  const hasPresetDevices = document.instances.some(i => i.id === DEFAULT_WORKBENCH_ID && i.assetId === "workbench" && !i.parentId) &&
    Object.entries(legacyPresetAssets).every(([id, assetId]) => document.instances.some(i => i.id === id && i.assetId === assetId && i.parentId === DEFAULT_WORKBENCH_ID));
  const tableTopAnchor = document.anchors.find(a => a.id === "table.top" && a.ownerId === DEFAULT_WORKBENCH_ID);
  if (version < 5) {
    const mounts: typeof CONVEYOR_REFERENCE_MOUNTS = { ...CONVEYOR_REFERENCE_MOUNTS, "gantry-01": {
      position: [-0.865, 0.718, 0.1150508], scale: [1.65, 0.84, 0.87],
      rotation: [0, Math.sin(Math.PI / 4), 0, Math.cos(Math.PI / 4)],
    } };
    const formerPositions: Record<string, Vec3> = {
      "uv-01": [-0.185, 0.718, 0.4670592],
      "gantry-01": [-0.865, 0.718, 0.11],
    };
    const sameQuat = (a: readonly number[], b: readonly number[]) =>
      a.every((value, index) => Math.abs(value - b[index]) < 1e-4);
    const formerBeltTransforms: { position: Vec3; rotation: readonly [number, number, number, number] }[] = [
      { position: [0.8457, 0.718, -0.1397], rotation: [0, -Math.SQRT1_2, 0, Math.SQRT1_2] },
      { position: [0.8455, 0.718, -0.1397], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
    ];
    document = { ...document, instances: document.instances.map(item => {
      const original = mounts[item.id];
      if (!original || item.assetId !== legacyPresetAssets[item.id] || item.parentId !== DEFAULT_WORKBENCH_ID ||
          !item.scale.every((value, index) => value === original.scale[index])) return item;
      if (item.id === "belt-01" && formerBeltTransforms.some(prior =>
          prior.position.every((value, index) => item.position[index] === value) &&
          sameQuat(item.rotation, prior.rotation))) {
        return { ...item, position: [...original.position], rotation: [...original.rotation] };
      }
      const previous = formerPositions[item.id];
      if (!previous ||
          !previous.every((value, index) => item.position[index] === value) ||
          !item.rotation.every((value, index) => value === original.rotation[index])) return item;
      return { ...item, position: [...original.position] };
    }) };
    if (hasPresetDevices && !document.instances.some(item => document.assets.some(asset =>
      asset.id === item.assetId && asset.kind === "pcb"))) {
      const pcb = ASSETS.find(asset => asset.id === "pcb")!;
      const workpiece = legacyInstance(pcb, "pcb-01", [...PROCESS.workpiece.infeed] as Vec3, true);
      if (!document.instances.some(item => item.id === workpiece.id) &&
          !document.assets.some(asset => asset.id === pcb.id && asset.kind !== "pcb")) {
        document = { ...document, instances: [...document.instances, workpiece],
          assets: document.assets.some(asset => asset.id === pcb.id) ? document.assets : [...document.assets, pcb] };
      }
    }
  }
  if (version < 6 && hasPresetDevices && tableTopAnchor) {
    const tray = legacyInstance(WASTE_TRAY, "waste-tray-01", [-0.25, 0.718, -0.34]);
    const catalogEntry = document.assets.find(a => a.id === WASTE_TRAY.id);
    const used = new Set(document.instances.map(i => i.assetId));
    const hasSpace = document.instances.length < 128 && (catalogEntry || document.assets.length < MAX_SCENE_ASSETS);
    if (hasSpace && (!catalogEntry || catalogEntry.kind === "tray") && !document.instances.some(i => i.id === tray.id) &&
        !document.assets.some(a => a.kind === "tray" && used.has(a.id))) {
      document = { ...document, assets: catalogEntry ? document.assets : [...document.assets, WASTE_TRAY],
        instances: [...document.instances, tray] };
    }
  }
  if (version < 7) {
    const asset = document.assets.find(item => item.id === legacyPresetAssets["robot-01"]);
    const robot = document.instances.find(item => item.id === "robot-01" && item.assetId === asset?.id &&
      item.parentId === DEFAULT_WORKBENCH_ID);
    // Reorient the preset mounting poses. Other saved headings are operator calibrations.
    if (robot && asset && usesRobotTool(asset) && !Object.hasOwn(bundle.files, asset.id) &&
        [0, .27].some(yaw => Math.abs(robot.rotation[1] * Math.sin(yaw / 2) + robot.rotation[3] * Math.cos(yaw / 2)) > 1 - 1e-8)) {
      const halfYaw = PROCESS.robotBase.yaw / 2;
      const rotation: Quaternion = [0, Math.sin(halfYaw), 0, Math.cos(halfYaw)];
      document = { ...document, instances: document.instances.map(item => item === robot ? { ...item, rotation } : item) };
    }
  }
  if (version < 8 && hasPresetDevices && tableTopAnchor && document.instances.length < 128) {
    const catalogEntry = document.assets.find(asset => asset.id === FINISHED_BOX.id);
    const [x, , z] = PROCESS.workpiece.outfeed;
    const box = legacyInstance(FINISHED_BOX, "finished-box-01", [x, tableTopAnchor.position[1], z]);
    const boxAssets = new Set(document.assets.filter(asset => asset.kind === "tray" &&
      (asset.id === FINISHED_BOX.id || asset.filename === FINISHED_BOX.filename)).map(asset => asset.id));
    if ((catalogEntry ? catalogEntry.kind === "tray" : document.assets.length < MAX_SCENE_ASSETS) &&
        !document.instances.some(item => item.id === box.id || boxAssets.has(item.assetId))) {
      document = {
        ...document,
        assets: catalogEntry ? document.assets : [...document.assets, FINISHED_BOX],
        instances: [...document.instances, box],
      };
    }
  }
  const plan = document.workPlan;
  if (plan?.some(operation => !PROCESS.steps.some(step => step.id === operation.stage))) {
    document = { ...document, workPlan: validateWorkPlan(plan) };
  }
  return document === aligned.document ? aligned : { ...aligned, document };
}

function currentRevisions(stored: StoredRevisions): StoredRevisions {
  const usesNewLayout = [stored.active, stored.previous].some(bundle =>
    bundle?.document.instances.some(instance => instance.id === DEFAULT_WORKBENCH_ID));
  const version = stored.defaultLayoutVersion ?? 0;
  if (version < 2 && !usesNewLayout) return stored;
  const active = updateSavedBundle(stored.active, version);
  const previous = stored.previous && updateSavedBundle(stored.previous, version);
  return active === stored.active && previous === stored.previous ? stored : { ...stored, active, previous };
}

type BundleRecord = { document: SceneDocument; files: Record<string, string> };
type WorkspaceSnapshot = {
  databaseId: string; version: number; revisions: StoredRevisions<BundleRecord> | null; workPlan: Operation[] | null; notice?: string;
};

const API = "/api/v1/workspace";
const migrationKey = "pcb-cell-twin.workspace-sqlite-v1";
const savedFiles = new WeakMap<Blob, string>();
let checkedDatabase: string | undefined;
let workspaceVersion: number | undefined;

async function request(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(API + path, { cache: "no-store", ...init });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(typeof error?.detail === "string" ? error.detail : `本地工作区请求失败（${response.status}）`);
  }
  return response;
}

async function send<T>(path: string, method: string, body: unknown): Promise<T> {
  const response = await request(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return response.json();
}

async function storeBundle(bundle: SceneBundle, uploaded: Set<string>): Promise<BundleRecord> {
  const files: [string, string][] = [];
  for (const [id, blob] of Object.entries(bundle.files)) {
    let digest = savedFiles.get(blob);
    if (!digest) {
      const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
      digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
      if (!uploaded.has(digest)) {
        await request(`/models/${digest}`, { method: "PUT", body: blob });
        uploaded.add(digest);
      }
      savedFiles.set(blob, digest);
    }
    files.push([id, digest]);
  }
  return { document: bundle.document, files: Object.fromEntries(files) };
}

async function mapRevisions<A, B>(revisions: StoredRevisions<A>, convert: (bundle: A) => Promise<B>): Promise<StoredRevisions<B>> {
  const active = await convert(revisions.active);
  const previous = revisions.previous == null ? undefined : await convert(revisions.previous);
  return { active, previous, defaultLayoutVersion: revisions.defaultLayoutVersion };
}

async function loadLocalModel(digest: string) {
  const blob = await (await request(`/models/${digest}`)).blob();
  savedFiles.set(blob, digest);
  return blob;
}

async function restoreRevisions(revisions: StoredRevisions<BundleRecord>, loadModel = loadLocalModel): Promise<StoredRevisions> {
  const loaded = new Map<string, Blob>();
  return mapRevisions(revisions, async bundle => {
    const files: [string, Blob][] = [];
    for (const [id, digest] of Object.entries(bundle.files)) {
      let blob = loaded.get(digest);
      if (!blob) {
        blob = await loadModel(digest);
        loaded.set(digest, blob);
      }
      files.push([id, blob]);
    }
    return upgradeModelBundle({ document: bundle.document, files: Object.fromEntries(files) });
  });
}

export function readSharedWorkspace(): Promise<StoredRevisions> {
  const revisions = sharedWorkspace as unknown as StoredRevisions<BundleRecord>;
  return restoreRevisions(revisions, async digest => {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("仓库场景模型的 SHA-256 无效。");
    const response = await fetch(`/models/workspace/${digest}.glb`);
    if (!response.ok) throw new Error(`无法加载仓库场景模型（${digest}.glb）。`);
    return response.blob();
  }).then(currentRevisions);
}

function migrationComplete(databaseId: string) {
  if (checkedDatabase === databaseId) return true;
  try { return localStorage.getItem(migrationKey) === databaseId; } catch { return false; }
}

async function importOldWorkspace(databaseId: string) {
  const { readLegacyWorkspace } = await import("./legacyWorkspace");
  const legacy = await readLegacyWorkspace();
  let receipt: { status: string; id: string } | undefined;
  if (legacy?.revisions || legacy?.workPlan !== undefined) {
    const uploaded = new Set<string>();
    const revisions = legacy.revisions && await mapRevisions(legacy.revisions, bundle => storeBundle(bundle, uploaded));
    receipt = await send("/import", "POST", { origin: location.origin, revisions, workPlan: legacy.workPlan });
  }
  checkedDatabase = databaseId;
  try { localStorage.setItem(migrationKey, databaseId); } catch { /* This session already completed the check. */ }
  return receipt;
}

type LoadedWorkspace = { revisions: StoredRevisions; workPlan?: Operation[]; notice?: string };

async function readLocalWorkspace(): Promise<LoadedWorkspace> {
  const snapshot = async (): Promise<WorkspaceSnapshot> => (await request("")).json();
  let state = await snapshot();
  let migrationNotice: string | undefined;
  if (localHost() && !migrationComplete(state.databaseId)) {
    let receipt;
    try {
      receipt = await importOldWorkspace(state.databaseId);
    } catch (error) {
      migrationNotice = `旧浏览器工作区迁移未完成，刷新可重试。${error instanceof Error ? error.message : ""}`;
    }
    if (receipt) {
      state = await snapshot();
      if (receipt.status === "archived") migrationNotice = `旧浏览器数据已另存为迁移记录 ${receipt.id}，已保留本机当前工作区。`;
    }
  }
  const revisions = state.revisions ? currentRevisions(await restoreRevisions(state.revisions)) : await readSharedWorkspace();
  if (state.revisions) workspaceVersion = state.version;
  const notice = [state.notice, migrationNotice].filter(Boolean).join(" ") || undefined;
  return { revisions, workPlan: state.workPlan ?? undefined, notice };
}

export async function readWorkspace(): Promise<LoadedWorkspace> {
  workspaceVersion = undefined;
  try {
    return await readLocalWorkspace();
  } catch (error) {
    const revisions = await readSharedWorkspace();
    const workPlan = (sharedWorkspace as { workPlan?: Operation[] }).workPlan;
    const detail = error instanceof Error ? error.message : "";
    return { revisions, workPlan, notice: `无法读取本机工作区，已载入仓库场景第 ${revisions.active.document.sceneRevision} 版。${detail}` };
  }
}

function versionForSave() {
  if (workspaceVersion === undefined) throw new Error("本地工作区尚未载入，请刷新后再保存。");
  return workspaceVersion;
}

export async function saveWorkPlan(plan: Operation[]) {
  const saved = await send<{ version: number }>("/work-plan", "PUT", { version: versionForSave(), workPlan: validateWorkPlan(plan) });
  workspaceVersion = saved.version;
}

export async function publishRevision(bundle: SceneBundle, baseline: SceneBundle): Promise<StoredRevisions> {
  const version = versionForSave();
  const document = validateDocument(bundle.document);
  const uploaded = new Set<string>();
  const active = await storeBundle({ ...bundle, document }, uploaded);
  const previous = await storeBundle(baseline, uploaded);
  const saved = await send<{ version: number; sceneRevision: number }>("/publish", "POST", {
    version, active, baseline: previous, defaultLayoutVersion: DEFAULT_LAYOUT_VERSION,
  });
  workspaceVersion = saved.version;
  return { active: { ...bundle, document: { ...document, sceneRevision: saved.sceneRevision } },
    previous: baseline, defaultLayoutVersion: DEFAULT_LAYOUT_VERSION };
}
