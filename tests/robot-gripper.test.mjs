import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { MathUtils, Quaternion, Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createServer } from "vite";

let vite, Robot, bindings, home;
before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-gripper-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, watch: null },
  });
  ({ Robot } = await vite.ssrLoadModule("/src/scene/devices.ts"));
  const { ASSETS } = await vite.ssrLoadModule("/src/scene/document.ts");
  const { PROCESS } = await vite.ssrLoadModule("/src/sim/types.ts");
  bindings = ASSETS.find(asset => asset.kind === "robot").nodeBindings;
  home = PROCESS.robotHomeJointsDeg;
});
after(async () => { await vite?.close(); });

async function loadRig(path) {
  const bytes = await readFile(new URL(path, import.meta.url));
  const { asset, scene, scenes, nodes } = JSON.parse(bytes.toString("utf8", 20, 20 + bytes.readUInt32LE(12)));
  // Exercise the shipped GLB hierarchy, extras and transforms without a GPU or texture decoder.
  const rigNodes = nodes.map(({ name, children, translation, rotation, scale, matrix, extras }) =>
    ({ name, children, translation, rotation, scale, matrix, extras }));
  return (await new GLTFLoader().parseAsync(JSON.stringify({ asset, scene, scenes, nodes: rigNodes }), "")).scene;
}

function jawDirection(jaws) {
  return new Vector3(1, 0, 0).applyQuaternion(jaws.getWorldQuaternion(new Quaternion()));
}

for (const path of ["../models/ABB 机器人.glb", "../models/monitor/ABB 机器人.glb"]) {
  test(`Home alignment and live wrist motion in ${path}`, async t => {
    const root = await loadRig(path);
    const robot = new Robot(root, bindings, true);
    const jaws = root.getObjectByName("PCB 外缘夹具");
    const editor = jawDirection(jaws);
    robot.setJointAngles(home);
    const tcp = robot.tcp.getWorldPosition(new Vector3());
    const approach = robot.tcp.getWorldDirection(new Vector3());
    const expected = editor.clone().projectOnPlane(approach).normalize();
    const before = MathUtils.radToDeg(jawDirection(jaws).angleTo(expected));
    const joints = home.map((_, i) => root.getObjectByName(bindings[`j${i + 1}`]));
    root.updateMatrixWorld(true);
    const jointTransforms = joints.map(joint => joint.matrixWorld.clone());

    robot.setJointAngles(home, "controller");
    const aligned = jawDirection(jaws);
    const error = MathUtils.radToDeg(aligned.angleTo(expected));
    t.diagnostic(`Home jaw roll error ${before.toFixed(3)}° → ${error.toFixed(5)}°`);
    assert.ok(error < 0.001);
    assert.deepEqual(robot.getJointAngles(), home);
    assert.ok(tcp.distanceTo(robot.tcp.getWorldPosition(new Vector3())) < 1e-7);
    assert.ok(approach.angleTo(robot.tcp.getWorldDirection(new Vector3())) < 1e-6);
    root.updateMatrixWorld(true);
    joints.forEach((joint, i) => assert.deepEqual(joint.matrixWorld.elements, jointTransforms[i].elements));

    const moved = [...home];
    moved[5] += 30;
    robot.setJointAngles(moved, "controller");
    assert.ok(Math.abs(MathUtils.radToDeg(aligned.angleTo(jawDirection(jaws))) - 30) < 0.001);
    robot.setJointAngles([0, 0, 0, 0, 0, 0]);
    assert.ok(editor.angleTo(jawDirection(jaws)) < 1e-6);
    robot.dispose();
  });
}

test("a replacement gripper keeps its authored mount and jaws", async () => {
  const root = await loadRig("../models/ABB 机器人.glb");
  const mount = root.getObjectByName("Gripper_Base");
  delete mount.userData.geometry_status;
  mount.rotateZ(0.4);
  const authored = mount.quaternion.clone();
  const robot = new Robot(root, bindings, true);
  robot.setJointAngles(home, "controller");
  assert.equal(root.getObjectByName("PCB 外缘夹具"), undefined);
  assert.ok(mount.quaternion.equals(authored));
  assert.ok(root.getObjectByName(bindings.left).visible && root.getObjectByName(bindings.right).visible);
  robot.dispose();
});
