import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { Group, Object3D } from "three";
import { createServer } from "vite";

let vite, GantryFollower, Gantry, Runtime, gantryReading;

before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-gantry-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ GantryFollower, gantryReading } = await vite.ssrLoadModule("/src/sim/gantryFeedback.ts"));
  ({ Gantry } = await vite.ssrLoadModule("/src/scene/devices.ts"));
  ({ Runtime } = await vite.ssrLoadModule("/src/scene/Runtime.ts"));
});

after(async () => { await vite?.close(); });

function nearly(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} differs from ${expected}`);
}

test("monitor gripper feedback overrides and releases the published gantry jaw pose", () => {
  const root = new Group();
  root.name = "gantry";
  const jaw = new Object3D();
  jaw.name = "left_jaw";
  root.add(jaw);
  const gantry = new Gantry(root, { left: jaw.name });
  const item = { action: gantry, instance: { driven: true, gantryGripperOpen: false } };
  const runtime = Object.assign(Object.create(Runtime.prototype), { device: () => item, editorPoseChanged() {} });
  runtime.restoreArticulation(item);
  const closed = jaw.position.x;
  runtime.setIoAction("gantry-gripper", false, false);
  assert.notEqual(jaw.position.x, closed);
  runtime.setIoAction("gantry-gripper", undefined, false);
  nearly(jaw.position.x, closed);
  gantry.dispose();
});

test("Y has a right-end zero and positive Z feedback lowers the model from its centered zero", () => {
  const follower = new GantryFollower();
  const horizontal = new Group();
  const vertical = new Object3D();
  horizontal.name = "horizontal_axis";
  vertical.name = "vertical_axis";
  horizontal.add(vertical);
  const root = new Group();
  root.add(horizontal);
  const gantry = new Gantry(root, { x: horizontal.name, y: vertical.name });

  const home = follower.update({ VD702: 0, VD802: 0 }, 0);
  nearly(home.x, 0.22);
  nearly(home.y, 0.0025);

  const below = follower.update({ VD702: 315, VD802: 157.5 }, 50);
  const above = follower.update({ VD702: -315, VD802: -157.5 }, 100);
  nearly(below.x, 0.05);
  nearly(above.y, 0.07625);
  nearly(below.y, -0.07125);
  nearly(above.x, 0.05);

  const end = follower.update({ VD702: 700, VD802: -400 }, 150);
  gantry.setX(end.x);
  gantry.setY(end.y);
  nearly(horizontal.position.x, -0.12);
  nearly(vertical.position.y, 0.15);
  nearly(follower.update({ VD802: 400 }, 200).y, -0.145);
  assert.equal(horizontal.position.y, 0);
  assert.equal(vertical.position.z, 0);
});

test("PLC mm/s sets model speed between samples and travel stops at the measured position", () => {
  const follower = new GantryFollower();
  follower.update({ VD702: 0, VD802: 0 }, 0);
  const sample = { VD702: 315, VD706: 63, VD802: 315, VD806: 126 };
  const next = follower.update(sample, 100);
  nearly(next.x, 0.22 - 0.34 / 100);
  nearly(next.y, 0.0025 - 0.295 / 50);
  for (let i = 2; i <= 80; i++) follower.update(sample, i * 100);
  const atTarget = follower.update(sample, 8100);
  nearly(atTarget.x, 0.05);
  nearly(atTarget.y, -0.145);
  assert.deepEqual(follower.update(null, 9000), atTarget);
  assert.equal(follower.reset(), true);
  assert.deepEqual(follower.update(null, 9100), { x: undefined, y: undefined });
});

test("position and velocity use separate Y and Z registers and keep a valid zero", () => {
  assert.deepEqual(gantryReading("y", { VD702: 0, VD706: 45, VD802: 90, VD806: 120 }),
    { positionMm: 0, speedMmS: 45 });
  assert.deepEqual(gantryReading("z", { VD702: 0, VD706: 45, VD802: 90, VD806: 120 }),
    { positionMm: 90, speedMmS: 120 });
  const follower = new GantryFollower();
  follower.update({ VD702: 0, VD802: 0 }, 0);
  const next = follower.update({ VD702: -315, VD706: 10, VD802: NaN, VD806: 30 }, 50, true);
  nearly(next.x, 0.05);
  nearly(next.y, 0.0025);
});

for (const url of ["../models/龙门架.glb", "../models/monitor/龙门架.glb"]) {
  test(`Z guide rod follows the Y carriage independently of the Z slide in ${url}`, async () => {
    const bytes = await readFile(new URL(url, import.meta.url));
    const { nodes, meshes, accessors } = JSON.parse(bytes.toString("utf8", 20, 20 + bytes.readUInt32LE(12)));
    const horizontal = nodes.find(node => node.name === "horizontal_axis");
    const vertical = nodes.find(node => node.name === "vertical_axis");
    const rod = nodes[horizontal.children.find(index => nodes[index].name === "vertical_guide_rod")];
    assert.ok(rod && vertical);
    assert.ok(!vertical.children.some(index => nodes[index] === rod));
    const geometry = accessors[meshes[rod.mesh].primitives[0].attributes.POSITION];
    assert.ok(geometry.max[1] - geometry.min[1] > 0.4);
    assert.ok(geometry.max[0] - geometry.min[0] < 0.02);
  });
}
