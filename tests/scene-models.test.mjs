import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { Box3, Group, Raycaster, Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { createServer } from "vite";

let vite, Board, Gantry, catalog, archive, processModel;
before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-scene-models-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ Board } = await vite.ssrLoadModule("/src/scene/Board.ts"));
  ({ Gantry } = await vite.ssrLoadModule("/src/scene/devices.ts"));
  catalog = await vite.ssrLoadModule("/src/scene/document.ts");
  archive = await vite.ssrLoadModule("/src/scene/archive.ts");
  ({ PROCESS: processModel } = await vite.ssrLoadModule("/src/sim/types.ts"));
});
after(async () => { await vite?.close(); });

const modelBytes = path => readFile(new URL("../models/" + path, import.meta.url));

// Keep the actual mesh buffers and node transforms. Node does not need a texture decoder for geometry tests.
async function geometry(path) {
  const bytes = await modelBytes(path);
  const originalEnd = 20 + bytes.readUInt32LE(12);
  const gltf = JSON.parse(bytes.toString("utf8", 20, originalEnd));
  if (gltf.images?.length) {
    for (const mesh of gltf.meshes) for (const primitive of mesh.primitives) delete primitive.material;
    for (const key of ["materials", "textures", "images", "samplers"]) delete gltf[key];
  }
  const json = Buffer.from(JSON.stringify(gltf));
  const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4, 0x20);
  json.copy(padded);
  const output = Buffer.concat([bytes.subarray(0, 20), padded, bytes.subarray(originalEnd)]);
  output.writeUInt32LE(output.length, 8);
  output.writeUInt32LE(padded.length, 12);
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  return (await loader.parseAsync(output.buffer.slice(output.byteOffset, output.byteOffset + output.length), "")).scene;
}

function meshMaterials(group) {
  const materials = new Map();
  group.traverse(node => { if (node.isMesh) materials.set(node.material.name, node.material); });
  return materials;
}

for (const folder of ["", "monitor/"]) {
  test("finished tray slots match full mesh raycasts in " + (folder || "editor models"), async () => {
    const { finishedBoardSlots, makeTrayVisual } = await vite.ssrLoadModule("/src/scene/workpiecePlacement.ts");
    const size = new Board(await geometry(folder + "pcb 电路板.glb")).footprint;
    const tray = new Group().add(makeTrayVisual(await geometry(folder + "成品区盒子.glb"), true));
    const parent = new Group().add(tray);
    tray.rotation.y = .7;
    tray.position.set(-.7, .718, -.07);
    const rim = tray.getObjectByName("Finished_Box");
    const index = rim.geometry.index;
    const slots = finishedBoardSlots(parent, size, tray);
    assert.equal(slots.length, 2);
    assert.equal(rim.geometry.index, index);
    // Retain the GLB's declared bounds when comparing against the full non-indexed mesh.
    const fullMesh = rim.geometry.toNonIndexed();
    fullMesh.boundingBox = rim.geometry.boundingBox.clone();
    rim.geometry = fullMesh;
    assert.deepEqual(slots, finishedBoardSlots(parent, size, tray));
  });

  test(`the UV lamp head clears the wrist without moving the supports in ${folder || "editor models"}`, async () => {
    const { Conveyor } = await vite.ssrLoadModule("/src/scene/devices.ts");
    const asset = catalog.DEFAULT_SCENE.assets.find(item => item.kind === "uv");
    const source = await geometry(folder + asset.filename);
    const reference = source.clone(true);
    const originalDocument = globalThis.document;
    globalThis.document = { createElement: () => ({ getContext: () => null }) };
    let baseline, conveyor;
    try {
      baseline = new Conveyor(reference, asset.nodeBindings, true, false);
      conveyor = new Conveyor(source, asset.nodeBindings, true, false, true);
      const original = reference.getObjectByName("uv_lamp_housing");
      const support = source.getObjectByName("uv_lamp_housing");
      const head = support.getObjectByName("uv_lamp_head");
      const shift = new Vector3(-.12, 0, .055);
      assert.ok(support.position.equals(original.position));
      assert.ok(head.position.equals(shift));
      assert.equal(support.geometry.index.count + head.geometry.index.count, original.geometry.index.count);
      const lowerVertices = geometry => {
        const position = geometry.getAttribute("position");
        const coordinates = new Set();
        for (let i = 0; i < position.count; i++) {
          if (position.getY(i) < .19) coordinates.add([position.getX(i), position.getY(i), position.getZ(i)].join(","));
        }
        return coordinates;
      };
      const fixed = lowerVertices(original.geometry);
      assert.ok(fixed.size > 100);
      assert.deepEqual(lowerVertices(support.geometry), fixed);
      const lampShift = conveyor.getLampCenter(new Vector3()).sub(baseline.getLampCenter(new Vector3()));
      assert.ok(lampShift.distanceTo(shift) < 1e-7);
      const loading = conveyor.getUvLoadingPoint(.06, new Vector3());
      const originalLoading = baseline.getUvLoadingPoint(.06, new Vector3());
      assert.ok(loading.distanceTo(originalLoading.add(new Vector3(shift.x, 0, 0))) < 1e-7);
    } finally {
      baseline?.dispose();
      conveyor?.dispose();
      if (originalDocument === undefined) delete globalThis.document;
      else globalThis.document = originalDocument;
    }
  });

  test("the published waste tray rim aligns with the fixed robot base in " + (folder || "editor models"), async () => {
    const { assets, instances } = catalog.DEFAULT_SCENE;
    const { makeTrayVisual } = await vite.ssrLoadModule("/src/scene/workpiecePlacement.ts");
    const robot = instances.find(item => item.id === "robot-01");
    const waste = instances.find(item => item.id === "waste-tray-01");
    const [robotModel, wasteModel] = await Promise.all([robot, waste].map(instance =>
      geometry(folder + assets.find(asset => asset.id === instance.assetId).filename)));
    const base = robotModel.getObjectByName("Base_Fixed");
    const tray = makeTrayVisual(wasteModel, false);
    for (const [model, instance] of [[robotModel, robot], [new Group().add(tray), waste]]) {
      model.position.fromArray(instance.position);
      model.quaternion.fromArray(instance.rotation);
      model.scale.fromArray(instance.scale);
      model.updateMatrixWorld(true);
    }
    const bounds = new Box3().setFromObject(tray, true);
    assert.ok(Math.abs(bounds.max.y - new Box3().setFromObject(base, true).max.y) < .0005);
    assert.ok(Math.abs(bounds.min.y - waste.position[1]) < .0005);
  });

  test("the finished box model preserves its vertex colors in " + folder + "成品区盒子.glb", async () => {
    const model = await geometry(folder + "成品区盒子.glb");
    const mesh = model.getObjectByProperty("isMesh", true);
    assert.ok(mesh.geometry.getAttribute("color"));
    assert.equal(mesh.material.vertexColors, true);
  });

  test("the wrist housing and each jaw have distinct finishes in " + folder + "夹爪.glb", async () => {
    const model = await geometry(folder + "夹爪.glb");
    const housing = meshMaterials(model.getObjectByName("Gripper_Base"));
    assert.ok(housing.get("Wrist_Brushed_Steel").metalness > .7);
    assert.ok(housing.has("Wrist_Anodized_Base"));
    for (const name of ["Jaw_Left", "Jaw_Right"]) {
      const materials = meshMaterials(model.getObjectByName(name));
      assert.ok(materials.has("Wrist_Jaw_Polymer") && materials.has("Wrist_Brushed_Steel"));
      const pad = materials.get("Wrist_Grip_Pad");
      assert.ok(pad.color.b > 3 * pad.color.r && pad.metalness < .1);
    }
  });

  test("PCB seating, source proportions, and a glue ring around the green capacitor base of " + folder + "pcb 电路板.glb", async () => {
    const source = await geometry(folder + "pcb 电路板.glb");
    const authored = new Box3().setFromObject(source, true).getSize(new Vector3());
    const board = new Board(source);
    const bounds = new Box3().setFromObject(board.shape, true);
    const [width] = processModel.workpieceSize;
    assert.ok(bounds.getSize(new Vector3()).distanceTo(new Vector3(authored.y, authored.x, authored.z)
      .multiplyScalar(width / authored.y)) < 1e-6);
    assert.ok(Math.abs(bounds.min.y + .003) < 1e-5);
    const normal = new Vector3(1, 0, 0).transformDirection(board.shape.getObjectByName("PCB_Assembly").matrixWorld);
    assert.ok(normal.y > .999);
    assert.ok(board.shape.getObjectByName("Capacitors") && board.shape.getObjectByName("Transformer"));
    const { path, gapSegment } = processModel.glue;
    const local = new Vector3();
    const ray = new Raycaster(new Vector3(-.069, .2, .007), new Vector3(0, -1, 0));
    const capacitor = board.shape.getObjectByName("Capacitors");
    const [pcbSurface] = ray.intersectObject(board.shape.getObjectByName("PCB_Base"), true);
    ray.ray.origin.set(-.047, .2, .008);
    const [capacitorTop] = ray.intersectObject(capacitor, true);
    const start = board.resinPoint(0, false, new Vector3());
    for (let i = 0; i <= 20; i++) {
      board.resinPoint(i / 20, false, local);
      const angle = i * Math.PI / 10;
      assert.ok(Math.abs(local.x + .046 - .016 * Math.cos(angle)) < .0001);
      assert.ok(Math.abs(local.z - .007 - .016 * Math.sin(angle)) < .0001);
      assert.ok(Math.abs(local.y - pcbSurface.point.y - .0021) < .001);
      assert.ok(capacitorTop.point.y - local.y > .03);
    }
    assert.ok(local.distanceTo(start) < 1e-6);
    assert.equal(board.resinPoint((gapSegment + .5) / (path.length - 1), true, local), null);
    board.coat(1, false);
    const bead = board.shape.children.find(node => node.isInstancedMesh);
    const fullCount = bead.count;
    assert.ok(fullCount > path.length && bead.visible);
    board.coat(1, true);
    assert.ok(bead.count < fullCount && bead.count > 0);
    board.coat(0, false);
    assert.equal(bead.visible, false);
    let prototypeDisposed = false;
    source.traverse(node => node.geometry?.addEventListener("dispose", () => { prototypeDisposed = true; }));
    board.dispose();
    assert.equal(prototypeDisposed, false);
  });

  test("the new gantry's native axes retain the installed dimensions and calibrated travel in " + folder + "龙门架_新2.glb", async () => {
    const { DEFAULT_SCENE } = catalog;
    const asset = DEFAULT_SCENE.assets.find(a => a.kind === "gantry");
    const instance = DEFAULT_SCENE.instances.find(i => i.assetId === asset.id);
    const source = await geometry(folder + asset.filename);
    const mount = new Group().add(source);
    mount.position.fromArray(instance.position);
    mount.quaternion.fromArray(instance.rotation);
    mount.scale.fromArray(instance.scale);
    const fixed = source.getObjectByName("Fixed_Frame");
    const upright = source.getObjectByName("Right_Fixed_Beam");
    const rail = source.getObjectByName("Y_Rail");
    const carriage = source.getObjectByName(asset.nodeBindings.x);
    const lift = source.getObjectByName(asset.nodeBindings.y);
    const guide = source.getObjectByName("Z_Rail");
    const bearing = source.getObjectByName("Upper_Guide_Slider");
    assert.equal(rail.parent, fixed);
    assert.equal(upright.parent, fixed);
    assert.equal(lift.parent, carriage);
    assert.equal(guide.parent, carriage);
    assert.equal(bearing.parent, carriage);
    assert.deepEqual([...meshMaterials(guide).keys()].sort(), ["Gantry_Carriage", "Gantry_Extrusion", "Gantry_Linear_Rail"]);
    assert.ok(meshMaterials(fixed).has("Gantry_Foot_And_Grip"));
    const gantry = new Gantry(source, asset.nodeBindings, true);
    assert.equal(gantry.grip, lift.getObjectByName("grip_anchor"));
    const uprightRest = upright.getWorldPosition(new Vector3());
    const railRest = rail.getWorldPosition(new Vector3());
    const guideRest = mount.worldToLocal(guide.getWorldPosition(new Vector3()));
    const bearingRest = mount.worldToLocal(bearing.getWorldPosition(new Vector3()));
    const guideBottom = new Box3().setFromObject(guide, true).min.y - instance.position[1];
    assert.ok(Math.abs(guideBottom - .127) < .002);
    const bounds = new Box3().setFromObject(mount, true);
    const expectedSize = new Vector3(.25247911 * .87, .899996 * .84, .759588 * 1.58);
    const size = bounds.getSize(new Vector3());
    assert.ok(size.distanceTo(expectedSize) < .0005, `size ${size.toArray()} vs ${expectedSize.toArray()}`);
    const robotAsset = DEFAULT_SCENE.assets.find(a => a.kind === "robot");
    const robot = await geometry(folder + robotAsset.filename);
    const robotHeight = new Box3().setFromObject(robot, true).getSize(new Vector3()).y * processModel.robotBase.scale;
    assert.ok(Math.abs(size.y - robotHeight) < .01);
    const home = mount.worldToLocal(gantry.grip.getWorldPosition(new Vector3()));
    assert.ok(home.distanceTo(new Vector3(-.102648, processModel.gantry.gripHomeY, .0952)) < 1e-7);
    for (const [horizontal, vertical, calibrated, expectedX, expectedY] of [
      [-5, 5, false, -.12, .15],
      [-5, -5, true, -.18, -.145],
      [5, .0247412, false, .22, .0247412],
      [.0371234, -.1163112, false, .0371234, -.1163112],
    ]) {
      gantry.setX(horizontal, calibrated);
      gantry.setY(vertical);
      const moved = mount.worldToLocal(gantry.grip.getWorldPosition(new Vector3())).sub(home);
      assert.ok(moved.distanceTo(new Vector3(expectedX, expectedY, 0)) < 1e-7);
      const guideTravel = mount.worldToLocal(guide.getWorldPosition(new Vector3())).sub(guideRest);
      assert.ok(guideTravel.distanceTo(new Vector3(expectedX, 0, 0)) < 1e-7);
      assert.ok(rail.getWorldPosition(new Vector3()).equals(railRest));
      const bearingTravel = mount.worldToLocal(bearing.getWorldPosition(new Vector3())).sub(bearingRest);
      assert.ok(bearingTravel.distanceTo(guideTravel) < 1e-7);
    }
    assert.ok(upright.getWorldPosition(new Vector3()).equals(uprightRest));
    const [left, right] = ["left", "right"].map(role => source.getObjectByName(asset.nodeBindings[role]));
    const gap = () => new Box3().setFromObject(left, true).min.z - new Box3().setFromObject(right, true).max.z;
    const gripAt = gantry.grip.getWorldPosition(new Vector3());
    const rest = [left.position.y, right.position.y];
    const open = gap();
    gantry.setOpening(.12, .0323);
    assert.ok(left.position.y > rest[0] && right.position.y < rest[1]);
    const closed = gap();
    gantry.setOpening(.5, .0323);
    const intermediate = gap();
    gantry.setOpening(.9, .0323);
    assert.deepEqual([left.position.y, right.position.y], rest);
    assert.ok(gap() === open && open > intermediate && intermediate > closed && closed > 0);
    assert.ok(gantry.grip.getWorldPosition(new Vector3()).equals(gripAt));
    gantry.dispose();
  });

  test(`live gantry feedback keeps the jaws just above the UV belt in ${folder || "editor models"}`, async () => {
    const { Conveyor } = await vite.ssrLoadModule("/src/scene/devices.ts");
    const { Runtime } = await vite.ssrLoadModule("/src/scene/Runtime.ts");
    const { GantryFollower } = await vite.ssrLoadModule("/src/sim/gantryFeedback.ts");
    const { finishedBoardSlots, makeTrayVisual } = await vite.ssrLoadModule("/src/scene/workpiecePlacement.ts");
    async function load(id) {
      const instance = catalog.DEFAULT_SCENE.instances.find(item => item.id === id);
      const asset = catalog.DEFAULT_SCENE.assets.find(item => item.id === instance.assetId);
      return { instance, asset, model: await geometry(folder + asset.filename) };
    }
    const [slide, belt, tray, pcbModel] = await Promise.all([
      load("gantry-01"), load("uv-01"), load("finished-box-01"), geometry(folder + "pcb 电路板.glb"),
    ]);
    const gantry = new Gantry(slide.model, slide.asset.nodeBindings, true);
    const board = new Board(pcbModel);
    const originalDocument = globalThis.document;
    globalThis.document = { createElement: () => ({ getContext: () => null }) };
    let uv;
    try {
      uv = new Conveyor(belt.model, belt.asset.nodeBindings, true, true, true);
      for (const { instance, model } of [slide, belt]) {
        const mount = new Group().add(model);
        mount.position.fromArray(instance.position);
        mount.quaternion.fromArray(instance.rotation);
        mount.scale.fromArray(instance.scale);
        mount.updateMatrixWorld(true);
      }
      const runtime = Object.assign(Object.create(Runtime.prototype), {
        compactLayout: true, gantryBeltBounds: new Box3(), lastShadowAt: 0,
        device: kind => ({ action: kind === "uv" ? uv : gantry }), invalidate() {},
      });
      const follower = new GantryFollower();
      const beltTop = uv.getBeltBounds(new Box3()).max.y;
      function apply(y, z) {
        const pose = follower.update({ VD702: y, VD802: z }, 0);
        runtime.applyGantryFeedback(pose, 0);
        return pose;
      }
      const jawBottom = () => Math.min(...["left", "right"].map(role => {
        const jaw = slide.model.getObjectByName(slide.asset.nodeBindings[role]);
        jaw.updateWorldMatrix(true, false);
        return new Box3().setFromObject(jaw, true).min.y;
      }));

      gantry.setOpening(.9);
      apply(412, 120);
      const raised = jawBottom();
      apply(412, 180);
      assert.ok(raised - jawBottom() > .01);
      assert.ok(jawBottom() - beltTop >= .0009 && jawBottom() - beltTop < .004);
      gantry.setOpening(.12);
      apply(412, 180);
      assert.ok(jawBottom() - beltTop >= .0009 && jawBottom() - beltTop < .004);
      const pickup = gantry.grip.getWorldPosition(new Vector3());
      uv.alignInfraredTo(pickup);
      const lamp = uv.getLampCenter(new Vector3());
      const beltBounds = uv.getBeltBounds(new Box3());
      const center = beltBounds.getCenter(new Vector3());
      new Group().add(board.shape);
      board.shape.position.set(lamp.x, beltTop + board.footprint.y, center.z + .045);
      board.shape.rotation.set(.1, .8, .05);
      assert.ok(uv.seatWorkpiece(board.shape, board.footprint.y));
      const seated = new Box3().setFromObject(board.shape, true);
      assert.ok(Math.abs(seated.min.y - beltTop) < 1e-7);
      assert.ok(Math.abs(seated.getCenter(new Vector3()).z - center.z) < 1e-7);
      assert.ok(Math.abs(seated.max.z - seated.min.z - board.footprint.x) < 1e-7);
      assert.ok(seated.min.z > beltBounds.min.z && seated.max.z < beltBounds.max.z);
      uv.setGuideOpening(1);
      const leftGuide = new Box3().setFromObject(belt.model.getObjectByName(belt.asset.nodeBindings.left), true);
      const rightGuide = new Box3().setFromObject(belt.model.getObjectByName(belt.asset.nodeBindings.right), true);
      assert.ok(leftGuide.max.z < seated.min.z && rightGuide.min.z > seated.max.z);
      assert.ok(uv.advanceSeatedWorkpieces([board.shape], Infinity, false));
      assert.ok(board.shape.position.distanceTo(pickup) < .002);
      const drop = apply(10, 180);
      const dropHeight = jawBottom();
      gantry.setY(drop.y);
      assert.ok(Math.abs(jawBottom() - dropHeight) < 1e-8);

      const trayMount = new Group().add(makeTrayVisual(tray.model, true));
      trayMount.position.fromArray(tray.instance.position);
      trayMount.quaternion.fromArray(tray.instance.rotation);
      trayMount.scale.fromArray(tray.instance.scale);
      trayMount.updateMatrixWorld(true);
      const supports = trayMount.getObjectByName("成品托盘内侧承托条");
      const supportHeight = new Box3().setFromObject(supports, true).max.y;
      const leftSlot = finishedBoardSlots(new Group(), board.footprint, trayMount).at(-1);
      assert.ok(leftSlot);
      apply(145, 190);
      const grip = gantry.grip.getWorldPosition(new Vector3());
      assert.ok(grip.distanceTo(leftSlot.position) < .0001);
      assert.ok(Math.abs(grip.y - board.footprint.y - supportHeight) < .0001);
      assert.ok(jawBottom() > tray.instance.position[1]);
    } finally {
      gantry.dispose();
      uv?.dispose();
      board.dispose();
      if (originalDocument === undefined) delete globalThis.document;
      else globalThis.document = originalDocument;
    }
  });
}

test("monitor preloading includes the wrist tool and skips custom model files", async () => {
  const { previewUrls } = await vite.ssrLoadModule("/src/scene/previewModels.ts");
  const { DEFAULT_SCENE } = catalog;
  const instances = DEFAULT_SCENE.instances.filter(item => ["robot-01", "cell-01-workbench"].includes(item.id));
  const urls = await previewUrls({
    document: { ...DEFAULT_SCENE, instances },
    files: { workbench: new Blob(["replacement"]) },
  });
  assert.deepEqual(urls.map(decodeURI).sort(), ["/models/monitor/六轴机器人.glb", "/models/monitor/夹爪.glb"].sort());
});

test("portable scene includes the robot tool, PCB, waste tray and finished box", async () => {
  const { DEFAULT_SCENE, DEFAULT_WORKBENCH_ID, FINISHED_BOX, referencedModels } = catalog;
  const instances = DEFAULT_SCENE.instances.filter(i =>
    ["cell-01-workbench", "robot-01", "pcb-01", "waste-tray-01", "finished-box-01"].includes(i.id));
  const box = instances.find(item => item.assetId === FINISHED_BOX.id);
  const [x, , z] = processModel.workpiece.outfeed;
  const benchTop = DEFAULT_SCENE.anchors.find(anchor => anchor.id === box.anchorId);
  assert.equal(box.parentId, DEFAULT_WORKBENCH_ID);
  assert.equal(box.driven, false);
  assert.deepEqual(box.position, [x, benchTop.position[1], z]);
  const document = { ...DEFAULT_SCENE, instances };
  const assets = referencedModels(document.assets, instances);
  const files = Object.fromEntries(await Promise.all(assets.map(async a => [a.id, new Blob([await modelBytes(a.filename)])])));
  const restored = await archive.importScene(new File([await archive.exportScene({ document, files })], "cell.zip"));
  assert.deepEqual(restored.document.instances, instances);
  assert.deepEqual(Object.keys(restored.files).sort(), ["abb-gripper", "abb-irb120", "finished-box", "pcb", "waste-tray", "workbench"]);
  for (const asset of assets) assert.equal(restored.files[asset.id].size, files[asset.id].size);
});

test("the frontend fallback uses the checked-in publication, including the syringe transform", async () => {
  const shared = JSON.parse(await readFile(new URL("../shared/scene-workspace.json", import.meta.url), "utf8"));
  const { readWorkspace } = await vite.ssrLoadModule("/src/scene/workspace.ts");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 503 });
  try {
    const { revisions, notice } = await readWorkspace();
    assert.deepEqual(revisions.active.document.instances, shared.active.document.instances);
    assert.equal(revisions.active.document.sceneRevision, shared.active.document.sceneRevision);
    assert.equal(revisions.previous?.document.sceneRevision, shared.previous?.document.sceneRevision);
    assert.match(notice, /已载入仓库场景/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the published PCB starts at the monitor's infeed sensor in the scene editor", async () => {
  const { Conveyor } = await vite.ssrLoadModule("/src/scene/devices.ts");
  const { assets, instances } = catalog.DEFAULT_SCENE;
  const bench = instances.find(item => item.id === catalog.DEFAULT_WORKBENCH_ID);
  const belt = instances.find(item => item.id === "belt-01");
  const pcb = instances.find(item => item.id === "pcb-01");
  const robot = instances.find(item => item.id === "robot-01");
  const asset = assets.find(item => item.id === belt.assetId);
  const visual = await geometry("monitor/" + asset.filename);
  const parent = new Group();
  const mount = new Group().add(visual);
  parent.add(mount);
  for (const [group, instance] of [[parent, bench], [mount, belt]]) {
    group.position.fromArray(instance.position);
    group.quaternion.fromArray(instance.rotation);
    group.scale.fromArray(instance.scale);
  }
  const originalDocument = globalThis.document;
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  let conveyor;
  try {
    conveyor = new Conveyor(visual, asset.nodeBindings, false, belt.driven, true);
    const sensor = conveyor.getBeltPoint(conveyor.infraredStopX, new Vector3());
    assert.ok(sensor);
    const pcbLength = processModel.workpieceSize[0] * pcb.scale[0] * parent.getWorldScale(new Vector3()).x;
    const queued = conveyor.getQueuedInfeedPoint(1, pcbLength, new Vector3());
    assert.ok(queued, "the published infeed has room for a second PCB");
    assert.ok(Math.abs(queued.distanceTo(sensor) - pcbLength - .015) < 1e-6);
    assert.equal(conveyor.getQueuedInfeedPoint(100, pcbLength, new Vector3()), undefined);
    const position = parent.worldToLocal(sensor);
    position.y += processModel.workpieceSize[1] / 2 * pcb.scale[1] + .000005;
    const yaw = Math.atan2(position.x - robot.position[0], position.z - robot.position[2]);
    const rotation = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
    assert.ok(position.distanceTo(new Vector3(...pcb.position)) < 1e-6,
      `saved PCB position ${pcb.position} differs from infeed sensor ${position.toArray()}`);
    assert.ok(rotation.every((value, index) => Math.abs(pcb.rotation[index] - value) < 1e-6),
      "the PCB matches the monitor's infeed orientation");
  } finally {
    conveyor?.dispose();
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});

test("OK boards use two box slots and the NG board stays in the waste tray during the next infeed", async () => {
  const { Conveyor, Dispenser, Robot, VisionCamera } = await vite.ssrLoadModule("/src/scene/devices.ts");
  const { finishedBoardSlots, BoardTrayContents, makeTrayVisual, wasteTrayPose } = await vite.ssrLoadModule("/src/scene/workpiecePlacement.ts");
  const { canPlaceInWasteTray, WorkpieceMotion } = await vite.ssrLoadModule("/src/scene/workpieceMotion.ts");
  const { BlueprintRunner } = await vite.ssrLoadModule("/src/scene/BlueprintChoreography.ts");
  const { defaultBlueprintProgram } = await vite.ssrLoadModule("/src/blueprint/compiler.ts");
  const parent = new Group();
  parent.position.z = -.49;
  const originalDocument = globalThis.document;
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  try {
    async function station(id, position, rotation) {
      const instance = catalog.DEFAULT_SCENE.instances.find(item => item.id === id);
      const asset = catalog.DEFAULT_SCENE.assets.find(item => item.id === instance.assetId);
      const visual = await geometry("monitor/" + asset.filename);
      const group = new Group().add(visual);
      return { instance, asset, visual, group, position, rotation };
    }

    const [uv, belt, gantry, glue, robot, tray, wasteTray, board] = await Promise.all([
      station("uv-01", [-.17, .718, .54]), station("belt-01"), station("gantry-01"),
      station("dispenser-01", [.76, .718, .51]), station("robot-01", [.1, .718, 0]),
      station("finished-box-01", [-.7, .718, -.07]),
      station("waste-tray-01", [.4, .718, -.3], [0, Math.SQRT1_2, 0, Math.SQRT1_2]),
      geometry("monitor/pcb 电路板.glb").then(model => new Board(model)),
    ]);
    uv.action = new Conveyor(uv.visual, uv.asset.nodeBindings, true, true, true);
    belt.action = new Conveyor(belt.visual, belt.asset.nodeBindings, false, true, true);
    gantry.action = new Gantry(gantry.visual, gantry.asset.nodeBindings, true);
    glue.action = new Dispenser(glue.visual, glue.asset.nodeBindings);
    robot.action = new Robot(robot.visual, robot.asset.nodeBindings, {
      model: await geometry("monitor/夹爪.glb"), bindings: catalog.ROBOT_GRIPPER.nodeBindings,
    });
    for (const { group, instance, position, rotation } of [uv, belt, gantry, glue, robot, tray, wasteTray]) {
      parent.add(group);
      group.position.fromArray(position ?? instance.position);
      group.quaternion.fromArray(rotation ?? instance.rotation);
      group.scale.fromArray(instance.scale);
    }
    tray.group.remove(tray.visual);
    tray.group.add(makeTrayVisual(tray.visual, true));
    wasteTray.group.remove(wasteTray.visual);
    wasteTray.group.add(makeTrayVisual(wasteTray.visual, false));
    parent.updateMatrixWorld(true);
    const finishedBox = new BoardTrayContents(finishedBoardSlots(parent, board.footprint, tray.group));
    const [first, second] = finishedBox.slots;
    assert.equal(finishedBox.slots.length, 2);
    assert.ok(Math.abs(first.position.x + .7) < 1e-6);
    assert.ok(Math.abs(first.position.x - gantry.action.grip.getWorldPosition(new Vector3()).x) > .065);
    assert.ok(second.position.z - first.position.z > board.footprint.x);
    const down = new Raycaster(new Vector3(), new Vector3(0, -1, 0));
    const walls = new Box3().setFromObject(tray.group, true);
    for (const slot of [first, second]) {
      assert.ok(new Vector3(1, 0, 0).applyQuaternion(slot.rotation).distanceTo(new Vector3(0, 0, -1)) < 1e-6);
      const support = [-.04, .04].map(x => {
        parent.localToWorld(down.ray.origin.set(slot.position.x + x, .9, slot.position.z));
        return down.intersectObject(tray.group, true)[0].point.y;
      });
      const boardBottom = slot.position.y - board.footprint.y;
      const boardTop = slot.position.y + board.footprint.y;
      assert.ok(support.every(height => Math.abs(height - boardBottom) < 1e-7));
      assert.ok(walls.max.y - boardTop > .012);
      for (const end of [-1, 1]) {
        parent.localToWorld(down.ray.origin.copy(slot.position).setY(.9).setZ(slot.position.z + end * board.footprint.x / 2));
        assert.ok(!down.intersectObject(tray.group, true).some(hit => hit.point.y > boardTop - 2 * board.footprint.y));
      }
    }
    uv.action.alignInfraredTo(gantry.action.grip.getWorldPosition(new Vector3()));
    const motion = new WorkpieceMotion(parent, robot, belt, uv, glue.action, gantry, undefined, [1, 1, 1],
      board.footprint, finishedBox.center, board);
    const hood = new Box3().setFromObject(uv.visual.getObjectByName("uv_lamp_housing"), true);
    assert.ok(motion.uvEntry.x - Math.hypot(board.footprint.x, board.footprint.z) / 2 > hood.max.x);

    const pcb = { group: new Group().add(board.shape), board, scale: [1, 1, 1], lift: board.footprint.y };
    parent.add(pcb.group);
    pcb.group.position.copy(motion.uvEntry);
    uv.action.advanceWorkpiece(pcb.group, .005);
    assert.ok(Math.abs(motion.uvEntry.x - pcb.group.position.x - .005) < 1e-6);
    pcb.group.position.copy(motion.uvDwell);
    const reversed = uv.action.advanceWorkpiece(pcb.group, .005, true);
    assert.ok(Math.abs(pcb.group.position.x - motion.uvDwell.x - .005) < 1e-6);
    assert.equal(reversed.atSensor, false);
    assert.equal(uv.action.advanceWorkpiece(pcb.group, Infinity, true).atSensor, false);
    assert.ok(Math.abs(uv.action.advanceWorkpiece(pcb.group, .005, true).travel) < 1e-6);

    const runner = new BlueprintRunner();
    const locateWaste = () => wasteTrayPose(parent, board.footprint, wasteTray.group,
      pose => canPlaceInWasteTray(robot.action, robot.group, parent, pose));
    const waste = locateWaste();
    const scene = { parent, robot, belt, uv, glue: glue.action, gantry, pcb, motion, compactLayout: true, finishedBox, waste };
    const program = await defaultBlueprintProgram();
    const [reject, accept] = program.steps.flatMap((step, index) =>
      step.kind === "abb_route_after_inspection" ? [index] : []);
    function draw(kind, progress, runId = 1, verdict = "ok", direction) {
      const index = kind === "abb_route_after_inspection" ? verdict === "ng" ? reject : accept
        : program.steps.findIndex(step => step.kind === kind);
      const duration = program.steps[index].duration;
      const timeInStep = kind === "abb_route_after_inspection" ? 1.2 + (duration - 1.2) * progress : duration * progress;
      const elapsed = program.steps.slice(0, index).reduce((total, step) => total + step.duration, 0) + timeInStep;
      return runner.apply(scene, program, {
        mode: "debug", state: "paused", runId, loop: false, speed: 1, elapsed,
        visionDecisions: { [reject]: "ng", [accept]: "ok" },
      }, direction, elapsed * 1000);
    }
    for (const time of [.49, .54, .59, .64, .69, .74, .79, .84, .87]) {
      const progress = (time - .48) / (.88 - .48);
      draw("abb_pick_and_dispense", time);
      const nozzle = glue.action.getOutlet(new Vector3());
      const target = board.resinPoint(progress, false, new Vector3());
      const horizontal = Math.hypot(nozzle.x - target.x, nozzle.z - target.z);
      const clearance = nozzle.y - target.y;
      assert.ok(horizontal < .008 && clearance > .007 && clearance < .016,
        `nozzle offset ${horizontal.toFixed(4)} m, clearance ${clearance.toFixed(4)} m`);
    }
    draw("abb_route_after_inspection", .59);
    const handoffGrip = parent.worldToLocal(robot.action.workpieceGrip.getWorldPosition(new Vector3()));
    assert.ok(handoffGrip.distanceTo(motion.uvDwell) < .01);
    draw("abb_route_after_inspection", .73);
    assert.ok(pcb.group.position.equals(motion.uvDwell));
    assert.ok(Math.abs(pcb.group.rotation.y - motion.uvBoardYaw) < 1e-7);
    for (const time of [.05, .16, .8]) {
      const cure = draw("uv_convey_and_cure", time);
      assert.ok(pcb.group.position.equals(motion.uvDwell));
      assert.ok(cure.activeSignals.some(signal => signal.startsWith("Q8.4")));
      assert.ok(cure.activeSignals.every(signal => !signal.startsWith("Q8.7")));
    }
    draw("uv_convey_to_infrared", .25);
    assert.ok(pcb.group.position.x < motion.uvDwell.x);
    const reverse = draw("uv_convey_to_infrared", .88, 1, "ok", { uv: "reverse" });
    assert.ok(pcb.group.position.x > motion.uvDwell.x);
    assert.equal(reverse.io["Q8.7"], true);
    assert.equal(reverse.io["M4.4"], false);
    draw("gantry_place_finished", .44);
    const raised = gantry.action.grip.getWorldPosition(new Vector3()).y;
    const descending = draw("gantry_place_finished", .6);
    assert.ok(descending.activeSignals.some(signal => signal.includes("下降放料")));
    assert.ok(gantry.action.grip.getWorldPosition(new Vector3()).y < raised - .04);
    draw("gantry_place_finished", .92);
    assert.ok(pcb.group.position.equals(first.position));
    assert.equal(pcb.group.visible, false);
    const parkedBoards = () => parent.children.filter(child => child.name === "成品盒 PCB");
    assert.equal(parkedBoards().length, 1);
    draw("gantry_place_finished", 1);
    assert.equal(parkedBoards().length, 1);
    draw("automatic_ready", .7, 2);
    assert.equal(pcb.group.visible, true);
    assert.ok(pcb.group.position.equals(motion.pickup));
    assert.equal(parkedBoards().length, 1);
    draw("gantry_place_finished", 1, 2);
    assert.deepEqual(parkedBoards().map(item => item.position.toArray()), [first.position.toArray(), second.position.toArray()]);
    assert.ok(draw("gantry_place_finished", 1, 3).activeSignals.includes("成品盒没有可用槽位"));
    assert.equal(parkedBoards().length, 2);
    finishedBox.clear();
    assert.equal(parkedBoards().length, 0);

    for (const item of [robot, wasteTray]) {
      item.group.position.fromArray(item.instance.position);
      item.group.quaternion.fromArray(item.instance.rotation);
    }
    parent.updateMatrixWorld(true);
    scene.waste = locateWaste();
    assert.ok(scene.waste, "the real tray should have a flat, reachable deposit");
    scene.wasteTray = new BoardTrayContents([scene.waste], "废料托盘 PCB");
    draw("abb_route_after_inspection", .43, 5, "ng");
    const carried = pcb.group.getWorldPosition(new Vector3());
    draw("abb_route_after_inspection", .59, 5, "ng");
    const grip = pcb.group.getWorldPosition(new Vector3());
    assert.ok(grip.y < carried.y - .10);
    assert.ok(grip.distanceTo(parent.localToWorld(scene.waste.position.clone())) < .001);
    draw("abb_route_after_inspection", .61, 5, "ng");
    const heldRotation = pcb.group.quaternion.clone();
    draw("abb_route_after_inspection", .66, 5, "ng");
    assert.ok(heldRotation.angleTo(pcb.group.quaternion) < .015, "PCB should keep its angle when the jaws release");
    let previous;
    for (let i = 0; i < 240; i++) {
      const progress = i / 240;
      draw("abb_route_after_inspection", progress, 5, "ng");
      const current = robot.action.getJointAngles();
      assert.ok(Math.abs(current[1]) < 115 && Math.abs(current[4]) < 125, `NG pose at ${progress}: ${current}`);
      if (previous) {
        assert.ok(current.every((angle, index) => Math.abs(angle - previous[index]) < 10),
          `NG joint discontinuity at ${progress}: ${previous} → ${current}`);
      }
      previous = current;
    }
    assert.ok(pcb.group.position.equals(scene.waste.position));
    const rejected = parent.children.find(child => child.name === "废料托盘 PCB");
    assert.ok(rejected?.visible);
    const deck = wasteTray.group.getObjectByName("废料托盘承托面");
    const deckBounds = new Box3().setFromObject(deck, true);
    const rejectBounds = new Box3().setFromObject(rejected, true);
    assert.ok(Math.abs(rejectBounds.min.y - deckBounds.max.y) < .003);
    assert.ok(deckBounds.min.x < rejectBounds.min.x && deckBounds.max.x > rejectBounds.max.x);
    assert.ok(deckBounds.min.z < rejectBounds.min.z && deckBounds.max.z > rejectBounds.max.z);

    const next = reject + 1;
    const sensor = belt.visual.getObjectByName("红外到料指示灯");
    const drawNext = progress => {
      const elapsed = program.steps.slice(0, next).reduce((total, step) => total + step.duration, 0) +
        progress * program.steps[next].duration;
      runner.apply(scene, program, { mode: "debug", state: "paused", runId: 5, loop: false, speed: 1, elapsed,
        visionDecisions: { [reject]: "ng", [accept]: "ok" } }, undefined, elapsed * 1000);
      assert.equal(parent.children.filter(child => child.name === "废料托盘 PCB").length, 1);
      assert.equal(rejected.visible, true);
      assert.equal(pcb.group.visible, true);
    };
    drawNext(.01);
    assert.equal(sensor.visible, true);
    assert.ok(pcb.group.position.equals(motion.pickup));
    drawNext(.95);
    assert.equal(sensor.visible, true);
    assert.ok(pcb.group.position.equals(motion.pickup));
    drawNext(1 + program.steps[next + 1].duration * .3 / program.steps[next].duration);
    assert.equal(sensor.visible, false);

    // Published monitor layout: the rotated tray sits to the right of the base, beside the camera.
    scene.wasteTray.clear();
    robot.group.position.set(.18, .718, -.01);
    wasteTray.group.position.set(.48, .718, -.34);
    wasteTray.group.rotation.y = Math.PI / 2;
    belt.group.position.set(.98, .718, -.18);
    belt.group.rotation.y = Math.PI / 2;
    const camera = await station("cam-01", [.51, .718, -.51]);
    camera.group.position.fromArray(camera.position);
    camera.group.scale.fromArray(camera.instance.scale);
    parent.add(camera.group);
    scene.camera = new VisionCamera(camera.visual, camera.asset.nodeBindings);
    parent.updateMatrixWorld(true);
    scene.waste = locateWaste();
    assert.ok(scene.waste, "the saved right-side tray must admit a level release within the joint limits");
    const trayEdge = wasteTray.group.localToWorld(new Vector3(1, 0, 0))
      .sub(wasteTray.group.getWorldPosition(new Vector3())).normalize();
    const placementEdge = new Vector3(1, 0, 0).applyQuaternion(scene.waste.rotation).transformDirection(parent.matrixWorld);
    assert.ok(Math.abs(placementEdge.dot(trayEdge)) > .9999, "PCB edges line up with the saved tray");
    scene.wasteTray = new BoardTrayContents([scene.waste], "废料托盘 PCB");
    const turnStart = draw("abb_route_after_inspection", .275, 6, "ng");
    const turnEnd = draw("abb_route_after_inspection", .435, 6, "ng");
    assert.ok(turnStart.activeSignals.includes("转腕对齐废料托盘落点"));
    assert.ok(turnEnd.activeSignals.includes("保持 PCB 水平下降至托盘"));
    assert.ok(Math.abs(turnEnd.joints[3] - turnStart.joints[3]) > 25, "wrist visibly turns above the tray");
    const above = pcb.group.position.y;
    const lowering = draw("abb_route_after_inspection", .59, 6, "ng");
    assert.ok(lowering.activeSignals.includes("DO10_4=0 夹爪张开"));
    assert.ok(above - pcb.group.position.y > .12);
    assert.ok(pcb.group.position.distanceTo(scene.waste.position) < .001);
    assert.ok(pcb.group.quaternion.angleTo(scene.waste.rotation) < .015, "the PCB is already aligned before the jaws release it");
    const released = draw("abb_route_after_inspection", .69, 6, "ng");
    assert.ok(released.activeSignals.includes("NG 电路板已放到废料托盘"));
    const parked = parent.children.find(child => child.name === "废料托盘 PCB" && child.visible);
    assert.ok(parked);
    assert.ok(parked.quaternion.angleTo(scene.waste.rotation) < .015);
    const parkedBounds = new Box3().setFromObject(parked, true);
    const supportBounds = new Box3().setFromObject(wasteTray.group.getObjectByName("废料托盘承托面"), true);
    assert.ok(Math.abs(parkedBounds.min.y - supportBounds.max.y) < .003);
    assert.ok(supportBounds.min.x < parkedBounds.min.x && supportBounds.max.x > parkedBounds.max.x);
    assert.ok(supportBounds.min.z < parkedBounds.min.z && supportBounds.max.z > parkedBounds.max.z);

    let last;
    for (let i = 0; i < 240; i++) {
      const progress = i / 240;
      const angles = draw("abb_route_after_inspection", progress, 6, "ng").joints;
      if (last) assert.ok(angles.every((angle, index) => Math.abs(angle - last[index]) < 13),
        `Saved scene joint discontinuity at ${progress}: ${last} → ${angles}`);
      last = angles;
    }
    scene.camera.dispose();
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});

test("a legacy procedural PCB archive reopens with the bundled model and its saved transform", async () => {
  const { ASSETS, DEFAULT_SCENE, referencedModels } = catalog;
  const pcb = { ...ASSETS.find(a => a.kind === "pcb"), filename: null };
  const instance = { ...DEFAULT_SCENE.instances.find(i => i.assetId === "pcb"), parentId: null, anchorId: null, scale: [1.3, .9, 1.1] };
  const document = { ...DEFAULT_SCENE, assets: [pcb], instances: [instance], anchors: [] };
  const oldZip = zipSync({ "scene.json": strToU8(JSON.stringify(document)) });
  const restored = await archive.importScene(new File([oldZip], "old-scene.zip"));
  assert.deepEqual(restored.document.instances, [instance]);
  assert.deepEqual(restored.files, {});
  assert.equal(referencedModels(restored.document.assets, restored.document.instances)[0].filename, "pcb 电路板.glb");
});

test("an existing built-in gantry upgrades and edited articulation survives scene export", async () => {
  const { DEFAULT_SCENE, referencedModels, validateDocument } = catalog;
  const robot = DEFAULT_SCENE.assets.find(a => a.kind === "robot");
  const legacy = { ...DEFAULT_SCENE.assets.find(a => a.kind === "gantry"), filename: "龙门架.glb",
    nodeBindings: { x: "horizontal_axis", y: "vertical_axis", left: "gripper_left", right: "gripper_right" } };
  const instances = DEFAULT_SCENE.instances.filter(i => [legacy.id, robot.id].includes(i.assetId)).map(i => ({
    ...i, parentId: null, anchorId: null,
    ...(i.assetId === robot.id ? { robotJoints: [11, -22, 33, -44, 55, 366] } : { gantryGripperOpen: false }),
  }));
  const document = { ...DEFAULT_SCENE, assets: [robot, legacy], anchors: [], instances };
  validateDocument(document);
  const resolved = referencedModels(document.assets, instances);
  assert.equal(resolved.find(a => a.id === legacy.id).filename, "龙门架_新2.glb");
  const prior = { ...resolved.find(a => a.id === legacy.id), filename: "龙门架_新.glb" };
  assert.equal(referencedModels([prior], instances)[0].filename, "龙门架_新2.glb");
  const legacyFile = new Blob([await modelBytes(legacy.filename)]);
  assert.equal(referencedModels(document.assets, instances, { [legacy.id]: legacyFile }).find(a => a.id === legacy.id), legacy);

  const files = Object.fromEntries(await Promise.all(resolved.map(async a => [a.id, new Blob([await modelBytes(a.filename)])])));
  const upgraded = { ...document, assets: resolved };
  const restored = await archive.importScene(new File([await archive.exportScene({ document: upgraded, files })], "pose.zip"));
  assert.deepEqual(restored.document.instances, instances);
  assert.throws(() => validateDocument({ ...document, instances: [{ ...instances[0], robotJoints: [1, 2] }, instances[1]] }),
    /机器人轴角度无效/);
});
