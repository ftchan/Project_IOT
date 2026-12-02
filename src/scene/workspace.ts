import { PROCESS, type Vec3 } from "../sim/types";
import { DEFAULT_BUNDLE, DEFAULT_CONVEYOR_SCALE_Y, DEFAULT_WORKBENCH_ID, validateDocument, validateWorkPlan, type Operation, type SceneBundle, type SceneDocument } from "./document";

const DEFAULT_LAYOUT_VERSION = 5;
type StoredRevisions<B = SceneBundle> = { active: B; previous?: B; defaultLayoutVersion?: number };
export type WorkspaceData<B = SceneBundle> = { revisions?: StoredRevisions<B>; workPlan?: Operation[] };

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

function updateSavedBundle(bundle: SceneBundle, updateCalibration: boolean): SceneBundle {
  const aligned = alignPresetConveyors(bundle);
  let document = aligned.document;
  const part = document.instances.find(item => item.id === "pcb-01" && item.parentId === DEFAULT_WORKBENCH_ID &&
    [PROCESS.workpiece.fixture, [0.79, 0.839575, -0.454], [0.796, 0.918, -0.454], [0.80763, 0.83958, 0.214]].some(position =>
      item.position.every((value, index) => value === position[index])));
  if (part) {
    document = { ...document, instances: document.instances.map(item =>
      item === part ? { ...item, position: [...PROCESS.workpiece.infeed] as Vec3 } : item) };
  }
  if (updateCalibration) {
    const preset = DEFAULT_BUNDLE.document;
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
      const original = preset.instances.find(candidate => candidate.id === item.id && candidate.assetId === item.assetId);
      if (!original || item.parentId !== DEFAULT_WORKBENCH_ID ||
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
    const hasPresetDevices = preset.instances.filter(item => item.id !== "pcb-01").every(original =>
      document.instances.some(item => item.id === original.id && item.assetId === original.assetId && item.parentId === original.parentId));
    if (hasPresetDevices && !document.instances.some(item => document.assets.some(asset =>
      asset.id === item.assetId && asset.kind === "pcb"))) {
      const pcb = preset.assets.find(asset => asset.id === "pcb")!;
      const workpiece = preset.instances.find(item => item.id === "pcb-01")!;
      if (!document.instances.some(item => item.id === workpiece.id) &&
          !document.assets.some(asset => asset.id === pcb.id && asset.kind !== "pcb")) {
        document = { ...document, instances: [...document.instances, workpiece],
          assets: document.assets.some(asset => asset.id === pcb.id) ? document.assets : [...document.assets, pcb] };
      }
    }
  }
  const plan = document.workPlan;
  if (plan?.some(operation => !PROCESS.steps.some(step => step.id === operation.stage))) {
    document = { ...document, workPlan: validateWorkPlan(plan) };
  }
  return document === aligned.document ? aligned : { ...aligned, document };
}

function currentRevisions(stored?: StoredRevisions): StoredRevisions | undefined {
  if (!stored) return stored;
  const usesNewLayout = [stored.active, stored.previous].some(bundle =>
    bundle?.document.instances.some(instance => instance.id === DEFAULT_WORKBENCH_ID));
  const version = stored.defaultLayoutVersion ?? 0;
  if (version >= 2 || usesNewLayout) {
    const active = updateSavedBundle(stored.active, version < DEFAULT_LAYOUT_VERSION);
    const previous = stored.previous && updateSavedBundle(stored.previous, version < DEFAULT_LAYOUT_VERSION);
    return active === stored.active && previous === stored.previous ? stored : { ...stored, active, previous };
  }

  // Keep the old publication available for rollback while showing the updated preset.
  return {
    active: {
      ...DEFAULT_BUNDLE,
      document: {
        ...DEFAULT_BUNDLE.document,
        sceneRevision: stored.active.document.sceneRevision + 1,
        workPlan: stored.active.document.workPlan ? validateWorkPlan(stored.active.document.workPlan) : DEFAULT_BUNDLE.document.workPlan,
      },
    },
    previous: stored.active,
  };
}

type BundleRecord = { document: SceneDocument; files: Record<string, string> };
type WorkspaceSnapshot = {
  databaseId: string; version: number; revisions: StoredRevisions<BundleRecord> | null; workPlan: Operation[] | null;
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

async function restoreRevisions(revisions: StoredRevisions<BundleRecord>): Promise<StoredRevisions> {
  const loaded = new Map<string, Blob>();
  return mapRevisions(revisions, async bundle => {
    const files: [string, Blob][] = [];
    for (const [id, digest] of Object.entries(bundle.files)) {
      let blob = loaded.get(digest);
      if (!blob) {
        blob = await (await request(`/models/${digest}`)).blob();
        loaded.set(digest, blob);
        savedFiles.set(blob, digest);
      }
      files.push([id, blob]);
    }
    return { document: bundle.document, files: Object.fromEntries(files) };
  });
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

export async function readWorkspace(): Promise<WorkspaceData & { notice?: string }> {
  const snapshot = async (): Promise<WorkspaceSnapshot> => (await request("")).json();
  let state = await snapshot();
  let notice: string | undefined;
  if (!migrationComplete(state.databaseId)) {
    let receipt;
    try {
      receipt = await importOldWorkspace(state.databaseId);
    } catch (error) {
      notice = `旧浏览器工作区迁移未完成，刷新可重试。${error instanceof Error ? error.message : ""}`;
    }
    if (receipt) {
      state = await snapshot();
      if (receipt.status === "archived") notice = `旧浏览器数据已另存为迁移记录 ${receipt.id}，已保留本机当前工作区。`;
    }
  }
  const revisions = state.revisions ? currentRevisions(await restoreRevisions(state.revisions)) : undefined;
  workspaceVersion = state.version;
  return { revisions, workPlan: state.workPlan ?? undefined, notice };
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
