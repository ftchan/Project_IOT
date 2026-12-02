import { PROCESS, type Vec3 } from "../sim/types";
import { DEFAULT_BUNDLE, DEFAULT_CONVEYOR_SCALE_Y, DEFAULT_WORKBENCH_ID, validateDocument, validateWorkPlan, type Operation, type SceneBundle } from "./document";

const DB_NAME = "pcb-cell-twin";
const STORE = "scene-revisions";
const PLAN_KEY = "work-plan";
const DEFAULT_LAYOUT_VERSION = 5;
type StoredRevisions = { active: SceneBundle; previous?: SceneBundle; defaultLayoutVersion?: number };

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

async function database() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("场景存储正被另一个页面升级"));
  });
}

export async function readWorkspace(): Promise<{ revisions?: StoredRevisions; workPlan?: Operation[] }> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE);
      const store = tx.objectStore(STORE);
      const revisions = store.get("published");
      const plan = store.get(PLAN_KEY);
      tx.oncomplete = () => resolve({ revisions: currentRevisions(revisions.result), workPlan: plan.result });
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function saveWorkPlan(plan: Operation[]) {
  const data = validateWorkPlan(plan);
  const db = await database();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(data, PLAN_KEY);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("作业蓝图保存失败"));
    });
  } finally {
    db.close();
  }
}

export async function publishRevision(bundle: SceneBundle, baseline: SceneBundle) {
  validateDocument(bundle.document);
  const db = await database();
  try {
    return await new Promise<StoredRevisions>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const request = store.get("published");
      let next: StoredRevisions | undefined;
      request.onsuccess = () => {
        const previous = currentRevisions(request.result)?.active ?? baseline;
        const revision = Math.max(previous.document.sceneRevision, bundle.document.sceneRevision) + 1;
        const document = validateDocument({ ...bundle.document, sceneRevision: revision });
        next = { active: { ...bundle, document }, previous, defaultLayoutVersion: DEFAULT_LAYOUT_VERSION };
        store.put(next, "published");
        store.delete(PLAN_KEY);
      };
      tx.oncomplete = () => next ? resolve(next) : reject(new Error("场景保存失败"));
      tx.onabort = () => reject(tx.error ?? new Error("场景保存事务中止"));
    });
  } finally {
    db.close();
  }
}
