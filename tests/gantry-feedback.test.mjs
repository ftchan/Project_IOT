import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { Group, Object3D } from "three";
import { createServer } from "vite";

let vite, GantryFollower, Gantry, Runtime, gantryReading, gantryModelPosition, gantryPositionMm;

before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-gantry-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ GantryFollower, gantryReading, gantryModelPosition, gantryPositionMm } = await vite.ssrLoadModule("/src/sim/gantryFeedback.ts"));
  ({ Gantry } = await vite.ssrLoadModule("/src/scene/devices.ts"));
  ({ Runtime } = await vite.ssrLoadModule("/src/scene/Runtime.ts"));
});

after(async () => { await vite?.close(); });

function nearly(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} differs from ${expected}`);
}

test("Q1.7 opens and closes the monitor jaws in live and local debug modes", () => {
  const root = new Group();
  root.name = "gantry";
  const jaw = new Object3D();
  jaw.name = "left_jaw";
  root.add(jaw);
  const gantry = new Gantry(root, { left: jaw.name });
  const item = { action: gantry, instance: { driven: true, gantryGripperOpen: true } };
  const runtime = Object.assign(Object.create(Runtime.prototype), {
    device: kind => kind === "gantry" ? item : undefined,
    handlers: {}, ioActions: new Map(), ioTickAt: 0, editorPoseChanged() {},
  });
  runtime.restoreArticulation(item);
  const published = jaw.position.x;
  runtime.applyMonitorIo(50, null, null, false, false, [], { "Q1.7": 0 });
  const closed = jaw.position.x;
  runtime.applyMonitorIo(100, null, null, false, false, [], { "Q1.7": 1 });
  const open = jaw.position.x;
  assert.ok(open < closed);
  const point = { address: "Q1.7", action: "gantry-gripper" };
  for (const [override, expected] of [[false, closed], [true, open], [null, published]]) {
    runtime.applyMonitorIo(150, null, null, true, false, [{ ...point, override, active: Boolean(override) }], null);
    nearly(jaw.position.x, expected);
  }
  runtime.monitorWorkcell = { liveMode: "manual", manualIoOverrides: { "Q1.7": false } };
  runtime.applyMonitorIo(200, null, null, false, false, [], { "Q1.7": 1 });
  nearly(jaw.position.x, closed);
  gantry.dispose();
});

test("the measured PLC travel puts the gantry at its left and lower model limits", () => {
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

  const middle = follower.update({ VD702: 206, VD802: 90 }, 50);
  nearly(middle.x, 0.05);
  nearly(middle.y, -0.07125);

  const end = follower.update({ VD702: 412, VD706: 0, VD802: 180, VD806: 0 }, 100);
  gantry.setX(end.x);
  gantry.setY(end.y);
  nearly(horizontal.position.x, -0.12);
  nearly(vertical.position.y, -0.145);
  assert.deepEqual(follower.update({ VD702: 418, VD802: 190 }, 150), end);
  nearly(follower.update({ VD802: -157.5 }, 200).y, 0.07625);
  assert.equal(horizontal.position.y, 0);
  assert.equal(vertical.position.z, 0);
});

test("model positions round-trip to each axis's PLC range", () => {
  for (const [axis, samples] of [["y", [0, 206, 412]], ["z", [-315, -157.5, 0, 90, 180]]]) {
    for (const mm of samples) {
      nearly(gantryPositionMm(axis, gantryModelPosition(axis, mm)), mm);
    }
  }
});

test("PLC mm/s sets model speed between samples and travel stops at the measured position", () => {
  const follower = new GantryFollower();
  follower.update({ VD702: 0, VD802: 0 }, 0);
  const sample = { VD702: 206, VD706: 41.2, VD802: 180, VD806: 36 };
  const next = follower.update(sample, 100);
  nearly(next.x, 0.22 - 0.34 / 100);
  nearly(next.y, 0.0025 - 0.1475 / 50);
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
  const next = follower.update({ VD702: -206, VD706: 10, VD802: NaN, VD806: 30 }, 50, true);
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
