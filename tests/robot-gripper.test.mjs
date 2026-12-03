import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { MathUtils, Quaternion, Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createServer } from "vite";

let vite, Robot, bindings, toolBindings, processModel, home;
before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-gripper-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ Robot } = await vite.ssrLoadModule("/src/scene/devices.ts"));
  const { ASSETS } = await vite.ssrLoadModule("/src/scene/document.ts");
  const { PROCESS } = await vite.ssrLoadModule("/src/sim/types.ts");
  bindings = ASSETS.find(asset => asset.kind === "robot").nodeBindings;
  toolBindings = ASSETS.find(asset => asset.kind === "gripper").nodeBindings;
  processModel = PROCESS;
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

for (const path of ["../models/六轴机器人.glb", "../models/monitor/六轴机器人.glb"]) {
  test(`Home alignment and live wrist motion in ${path}`, async t => {
    const root = await loadRig(path);
    const tool = { model: await loadRig(path.replace("六轴机器人", "夹爪")), bindings: toolBindings };
    const robot = new Robot(root, bindings, tool);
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

  test(`the fixture sits on its underside and the pads retain the pickup datum in ${path}`, async () => {
    const root = await loadRig(path);
    root.scale.setScalar(processModel.robotBase.scale);
    const prototype = await loadRig(path.replace("六轴机器人", "夹爪"));
    const robot = new Robot(root, bindings, { model: prototype, bindings: toolBindings });
    const tool = root.getObjectByName("Gripper");
    const left = tool.getObjectByName(toolBindings.left), right = tool.getObjectByName(toolBindings.right);
    const housing = tool.getObjectByName("Gripper_Base");
    const originalLeft = left.position.clone(), originalRight = right.position.clone();
    const fixed = housing.getWorldPosition(new Vector3());
    const flange = root.getObjectByName("ToolMount").getWorldPosition(new Vector3());
    const adapter = root.getObjectByName("Wrist_Adapter");
    const seat = root.getObjectByName("Wrist_Adapter_Seat");
    assert.ok(flange.distanceTo(adapter.getWorldPosition(new Vector3())) < 1e-6);
    const underside = adapter.worldToLocal(tool.localToWorld(new Vector3(-.36, .3333, 0)));
    assert.ok(Math.abs(underside.y - seat.position.y - seat.scale.y / 2) < 1e-6);
    assert.ok(Math.abs(underside.z - seat.position.z) < seat.scale.z / 2);
    assert.equal(root.getObjectByName("Mesh_Gripper_Base"), undefined);
    const pad = (jaw, z) => jaw.worldToLocal(tool.localToWorld(new Vector3(.426, .05, z)));
    const leftTip = pad(left, -.086), rightTip = pad(right, .086);
    const gap = () => left.localToWorld(leftTip.clone()).distanceTo(right.localToWorld(rightTip.clone()));
    const open = gap();
    robot.setOpening(processModel.robotClosedOpening);
    assert.ok(left.position.z > originalLeft.z && right.position.z < originalRight.z);
    assert.ok(Math.abs(gap() - processModel.workpieceSize[1]) < 1e-6);
    const middle = left.localToWorld(leftTip.clone()).lerp(right.localToWorld(rightTip.clone()), .5);
    const grip = robot.workpieceGrip.getWorldPosition(new Vector3());
    const setback = grip.sub(middle);
    assert.ok(Math.abs(setback.y) < 1e-6);
    assert.ok(Math.abs(setback.length() - (processModel.workpieceSize[2] / 2 - .004)) < 1e-6);
    robot.setOpening(.5);
    assert.ok(gap() > processModel.workpieceSize[1] && gap() < open);
    robot.setOpening(1);
    assert.ok(left.position.equals(originalLeft) && right.position.equals(originalRight));
    assert.ok(housing.getWorldPosition(new Vector3()).equals(fixed));
    assert.ok(prototype.getObjectByName(toolBindings.left).position.equals(originalLeft));
    robot.dispose();
  });

  test(`J5 is level and both jaws point straight down at model zero in ${path}`, async () => {
    const root = await loadRig(path);
    root.rotation.y = processModel.robotBase.yaw;
    root.scale.setScalar(processModel.robotBase.scale);
    const prototype = await loadRig(path.replace("六轴机器人", "夹爪"));
    const robot = new Robot(root, bindings, { model: prototype, bindings: toolBindings });
    const tool = root.getObjectByName("Gripper");
    const home = [0, 0, 0, 0, 0, 0];
    robot.setJointAngles(home);
    assert.deepEqual(robot.getJointAngles(), home);
    const wrist = root.getObjectByName("ToolMount");
    assert.ok(Math.abs(wrist.getWorldDirection(new Vector3()).y) < 1e-6);
    for (const name of [toolBindings.left, toolBindings.right]) {
      const jaw = tool.getObjectByName(name);
      jaw.updateWorldMatrix(true, false);
      const down = new Vector3(0, -1, 0).transformDirection(jaw.matrixWorld);
      assert.ok(down.distanceTo(new Vector3(0, -1, 0)) < 1e-6);
    }
    const across = new Vector3(0, 0, 1).transformDirection(tool.matrixWorld);
    assert.ok(Math.abs(across.x) > .999999);
    const housingForward = new Vector3(1, 0, 0).transformDirection(tool.matrixWorld);
    assert.ok(housingForward.distanceTo(wrist.getWorldDirection(new Vector3())) < 1e-6);
    robot.setJointAngles([0, 0, 0, 0, 30, 0]);
    tool.updateWorldMatrix(true, false);
    assert.ok(new Vector3(0, -1, 0).transformDirection(tool.matrixWorld).angleTo(new Vector3(0, -1, 0)) > .1);
    robot.dispose();
  });
}

test("a replacement gripper keeps its authored mount and jaws", async () => {
  const root = await loadRig("../models/六轴机器人.glb");
  const mount = root.getObjectByName("Gripper_Base");
  delete mount.userData.geometry_status;
  mount.rotateZ(0.4);
  const authored = mount.quaternion.clone();
  const robot = new Robot(root, bindings, { model: await loadRig("../models/夹爪.glb"), bindings: toolBindings });
  robot.setJointAngles(home, "controller");
  assert.equal(root.getObjectByName("PCB 外缘夹具"), undefined);
  assert.ok(mount.quaternion.equals(authored));
  assert.ok(root.getObjectByName(bindings.left).visible && root.getObjectByName(bindings.right).visible);
  robot.dispose();
});
