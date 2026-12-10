import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { MathUtils, Object3D, Quaternion, Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createServer } from "vite";

let vite, Conveyor, Gantry, Robot, Runtime, robotAsset, bindings, toolBindings, processModel, home, sceneRobotJoints;
before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-gripper-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ Conveyor, Gantry, Robot } = await vite.ssrLoadModule("/src/scene/devices.ts"));
  ({ Runtime } = await vite.ssrLoadModule("/src/scene/Runtime.ts"));
  const { ASSETS, sceneRobotJoints: getSceneAngles } = await vite.ssrLoadModule("/src/scene/document.ts");
  const { PROCESS } = await vite.ssrLoadModule("/src/sim/types.ts");
  robotAsset = ASSETS.find(asset => asset.kind === "robot");
  bindings = robotAsset.nodeBindings;
  toolBindings = ASSETS.find(asset => asset.kind === "gripper").nodeBindings;
  processModel = PROCESS;
  home = PROCESS.robotHomeJointsDeg;
  sceneRobotJoints = getSceneAngles;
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

test("live readings drive the published editor pose on all six axes in the monitor GLB", async t => {
  async function rig(folder) {
    const group = await loadRig(folder + "六轴机器人.glb");
    const model = await loadRig(folder + "夹爪.glb");
    const action = new Robot(group, bindings, { model, bindings: toolBindings });
    group.position.fromArray(processModel.robotBase.position);
    group.rotation.y = processModel.robotBase.yaw;
    group.scale.setScalar(processModel.robotBase.scale);
    t.after(() => action.dispose());
    return { action, group, asset: robotAsset };
  }
  const [editor, monitor] = await Promise.all([rig("../models/"), rig("../models/monitor/")]);
  function nodes({ action, group }) {
    group.updateMatrixWorld(true);
    const names = ["J1", "J2", "J3", "J4", "J5", "J6", bindings.tool, "Wrist_Adapter_Seat", toolBindings.left, toolBindings.right];
    return [...names.map(name => group.getObjectByName(name)), action.tcp, action.workpieceGrip];
  }
  function assertSamePose() {
    const expected = nodes(editor);
    nodes(monitor).forEach((node, i) => {
      assert.ok(node.matrixWorld.elements.every((x, j) => Math.abs(x - expected[i].matrixWorld.elements[j]) < 1e-6),
        node.name || "tool contact");
    });
  }
  let feedback;
  const runtime = Object.assign(Object.create(Runtime.prototype), {
    handlers: { readAbbLive: () => feedback }, device: kind => kind === "robot" ? monitor : undefined,
    reducedMotion: { matches: false }, renderer: { shadowMap: {} }, lastShadowAt: 0, visiblePath: false,
    ioActions: new Map(), ioTickAt: 0, boardRotation: new Quaternion(), parentRotation: new Quaternion(),
    invalidate() {}, editorPoseChanged() {},
  });
  const table = new Object3D(), board = new Object3D();
  table.rotation.y = .6;
  table.add(board);

  for (const instance of [{}, { robotJoints: [12, -8, 6, -4, 107, 366] }]) {
    const zero = sceneRobotJoints(instance, true);
    runtime.restoreArticulation({ ...monitor, instance });
    runtime.restoreArticulation({ ...editor, instance });
    runtime.clearLiveAbbTracking();
    feedback = { joints: [...home] };
    runtime.applyLiveAbb(100);
    runtime.ioPoseDirty = true;
    runtime.applyMonitorIo(100, null, feedback, false, false, [], { "I1.3": 0, "I1.4": 1 });
    assertSamePose();
    assert.deepEqual(monitor.action.getJointAngles(), home);

    for (let axis = 0; axis < 6; axis++) {
      const delta = axis % 2 ? -23 : 17;
      const target = [...zero];
      target[axis] += delta;
      const reading = [...home];
      reading[axis] += delta;
      editor.action.setJointAngles(target, "scene");
      runtime.setRobotPose(monitor.action, { source: "live", abb: { joints: reading } });
      assertSamePose();
      assert.deepEqual(monitor.action.getJointAngles(), reading);
    }

    // Reconnecting mid-motion must reuse the taught Home. Returning to it must settle exactly.
    const offsets = [-12, 8, -6, 4, 15, -30];
    feedback = { joints: home.map((angle, i) => angle + offsets[i]) };
    runtime.clearLiveAbbTracking();
    runtime.applyLiveAbb(200);
    editor.action.setJointAngles(zero.map((angle, i) => angle + offsets[i]), "scene");
    assertSamePose();
    const grip = monitor.action.workpieceGrip;
    const worldGrip = grip.getWorldPosition(new Vector3());
    runtime.followRobotWithBoard(board, table, monitor.action, table.worldToLocal(worldGrip.clone()));
    assert.ok(board.getWorldPosition(new Vector3()).distanceTo(worldGrip) < 1e-6);
    assert.ok(board.getWorldQuaternion(new Quaternion()).angleTo(grip.getWorldQuaternion(new Quaternion())) < 1e-6);
    feedback = { joints: [...home] };
    for (let time = 216; time < 1500; time += 16) runtime.applyLiveAbb(time);
    editor.action.setJointAngles(zero, "scene");
    assertSamePose();
    assert.deepEqual(monitor.action.getJointAngles(), home);
  }
});

test("each live PCB waits at the infeed sensor before the robot and UV handoffs", () => {
  const parent = new Object3D();
  const group = new Object3D();
  parent.add(group);
  const pcb = { group, instance: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], visible: true } };
  const robotRoot = new Object3D();
  robotRoot.name = "robot";
  const robot = new Robot(robotRoot, {});
  const slide = new Object3D();
  slide.name = "gantry";
  const grip = new Object3D();
  grip.name = "grip";
  slide.add(grip);
  const gantry = new Gantry(slide, { grip: grip.name });
  const belt = Object.assign(Object.create(Conveyor.prototype), {
    setDirection() {}, setInfrared() {}, setGuideOpening() {}, setTravel() {},
    advanceWorkpiece() { assert.fail("The infeed belt must never advance the PCB"); },
  });
  const uv = Object.assign(Object.create(Conveyor.prototype), {
    setDirection() {}, setInfrared() {}, setTravel() {},
    advanceWorkpiece(board, distance, reverse) {
      const travel = reverse ? distance : -distance;
      board.position.x += travel;
      return { atSensor: false, travel };
    },
  });
  const devices = {
    pcb, robot: { action: robot }, gantry: { action: gantry, instance: {} }, belt: { action: belt }, uv: { action: uv },
  };
  const pickup = new Vector3(.3, .1, 0), uvDwell = new Vector3(.5, .1, 0), uvExit = new Vector3(-.8, .1, 0);
  const finished = new Vector3(.9, .16, 0);
  let liveCycleId = "first-board";
  let uvDirection = "forward";
  const runtime = Object.assign(Object.create(Runtime.prototype), {
    handlers: { readWorkcell: () => ({ liveCycleId }), readConveyorDirections: () => ({ uv: uvDirection }) },
    device: kind => devices[kind], ioActions: new Map(), ioTickAt: 0,
    ioTravel: { belt: 0, uv: 0 },
    position: new Vector3(), boardDirection: new Vector3(), hudPosition: new Vector3(),
    boardRotation: new Quaternion(), parentRotation: new Quaternion(),
    workpieceMotion: { pickup, uvDwell, uvExit },
    finishedBox: { place: () => ({ position: finished, rotation: new Quaternion() }) },
    invalidate() {}, editorPoseChanged() {},
  });
  const abb = { joints: home, goShuchu: 2, io: { DO10_4: 1 } };
  const plc = { "I0.0": 1, "I2.2": 0, "I1.7": 0, "I3.6": 0, "Q1.7": 0 };
  let time = 0;
  const sample = (changes, productionActive = true) => {
    Object.assign(plc, changes);
    runtime.applyMonitorIo(time += 50, null, abb, false, productionActive, [], plc);
  };

  sample({ "Q8.6": 1, "I1.7": 1 });
  assert.ok(runtime.ioTravel.belt < 0);
  assert.ok(group.position.equals(pickup));
  sample({ "Q8.6": 0, "I1.7": 0 });
  assert.ok(group.position.equals(pickup));
  sample({ "I2.2": 1 });
  assert.ok(group.position.equals(pickup));
  assert.equal(runtime.livePart.carrier, "belt");
  abb.io.DO10_4 = 0;
  sample({ "I2.2": 0 });
  assert.equal(runtime.livePart.carrier, "robot");

  robot.tcp.position.set(.12, .6, .2);
  sample({ "Q1.5": 1, "M10.4": 1, "M10.5": 1 });
  assert.ok(group.position.distanceTo(new Vector3(.12, .6, .2 + processModel.robotGripOffset)) < 1e-6);
  sample({ "I3.6": 1 });
  abb.io.DO10_4 = 1;
  delete abb.goShuchu;
  assert.ok(group.position.equals(uvDwell));
  sample({ "I3.6": 0, "Q8.7": 1 });
  assert.ok(group.position.x < uvDwell.x);
  const beforeReverse = group.position.x;
  uvDirection = "reverse";
  sample({});
  assert.ok(group.position.x > beforeReverse);
  assert.equal(runtime.livePart.atSensor, false);
  uvDirection = "forward";
  sample({});
  const uvTravel = runtime.ioTravel.uv;
  assert.ok(uvTravel < 0);
  sample({ "I1.7": 1 });
  assert.ok(group.position.equals(uvExit));
  assert.equal(runtime.ioTravel.uv, uvTravel);
  sample({ "I1.7": 0, "Q1.7": 1, "Q8.7": 0 });
  assert.equal(runtime.livePart.carrier, "gantry");
  grip.position.set(.85, .25, 0);
  sample({});
  assert.ok(group.position.equals(grip.position));
  sample({ "Q1.7": 0 });
  assert.ok(group.position.equals(finished));
  const beforeStop = runtime.ioTravel.belt;
  sample({ "I0.0": 0, "Q8.6": 1 });
  assert.equal(runtime.processingLiveWorkpiece, false);
  assert.ok(group.position.equals(finished));
  assert.equal(runtime.ioTravel.belt, beforeStop);

  liveCycleId = "second-board";
  sample({ "I0.0": 1, "Q8.6": 0 });
  assert.ok(group.position.equals(pickup));
  liveCycleId = "joined-mid-cycle";
  abb.goShuchu = 3;
  delete abb.io.DO10_4;
  sample({});
  assert.equal(runtime.livePart.carrier, "belt");
  abb.io.DO10_4 = 0;
  sample({});
  assert.equal(runtime.livePart.carrier, "robot");
  assert.ok(group.position.distanceTo(new Vector3(.12, .6, .2 + processModel.robotGripOffset)) < 1e-6);
  abb.goShuchu = 2;
  abb.io.DO10_4 = 1;
  sample({}, false);
  runtime.monitorWorkcell = { liveMode: "manual", manualIoOverrides: { "Q8.6": true } };
  sample({ "I0.0": 1, "Q8.6": 0 }, false);
  assert.ok(group.position.equals(pickup));
  runtime.monitorWorkcell.manualIoOverrides["I2.2"] = true;
  sample({}, false);
  assert.ok(group.position.equals(pickup));
  runtime.monitorWorkcell.manualIoOverrides = {};
  sample({}, false);
  assert.equal(runtime.processingLiveWorkpiece, false);
  robot.dispose();
  gantry.dispose();
});

function liveGantry(t, mode) {
  const parent = new Object3D();
  const board = new Object3D();
  const slide = new Object3D();
  slide.name = "gantry";
  const grip = new Object3D();
  grip.name = "grip";
  slide.add(grip);
  parent.add(board, slide);
  const gantry = new Gantry(slide, { grip: grip.name });
  t.after(() => gantry.dispose());
  const pickup = new Vector3(.3, .1, 0), uvDwell = new Vector3(.5, .1, 0), uvExit = new Vector3(-.8, .1, 0);
  const finished = new Vector3(.9, .1, 0);
  const pcb = { group: board, instance: { rotation: [0, 0, 0, 1], scale: [1, 1, 1], visible: true } };
  const workcell = { liveMode: mode, liveStage: "infeed", liveCycleId: "live-cycle" };
  const placements = [];
  const runtime = Object.assign(Object.create(Runtime.prototype), {
    handlers: { readWorkcell: () => workcell }, monitorWorkcell: workcell,
    device: kind => kind === "pcb" ? pcb : kind === "gantry" ? { action: gantry, instance: {} } : undefined,
    ioActions: new Map(), ioTickAt: 0, hudPosition: new Vector3(), manualBoardNumber: 0,
    workpieceMotion: { pickup, uvDwell, uvExit },
    finishedBox: { place(key) { placements.push(key); return { position: finished, rotation: new Quaternion() }; } },
    invalidate() {}, editorPoseChanged() {},
  });
  board.position.copy(pickup);
  const abb = { goShuchu: mode === "manual" ? 0 : 5, io: { DO10_4: 1 } };
  const plc = { "I0.0": 1, "I1.7": 0, "I3.6": 0, "Q1.7": 0 };
  let time = 0;
  function sample(changes, active = mode === "auto") {
    Object.assign(plc, changes);
    runtime.applyMonitorIo(time += 50, null, abb, false, active, [], plc);
    return runtime.livePart?.carrier;
  }
  return { sample, workcell, abb, board, grip, pickup, uvDwell, uvExit, finished, placements };
}

test("manual gantry can pick a board placed directly at the UV sensor without an ABB job", t => {
  const { sample, board, grip, pickup, uvExit, finished, placements } = liveGantry(t, "manual");
  assert.equal(sample({ "I1.7": 1, "Q1.7": 1 }), undefined);
  assert.ok(board.position.equals(pickup));
  sample({ "Q1.7": 0 });
  assert.equal(sample({ "Q1.7": 1 }), "gantry");

  grip.position.set(.75, .23, .1);
  assert.equal(sample({}), "gantry");
  assert.ok(board.position.equals(grip.position));
  assert.equal(sample({ "Q1.7": 0 }), "finished");
  assert.ok(board.position.equals(finished));
  assert.equal(placements.length, 1);

  grip.position.copy(uvExit);
  assert.equal(sample({ "Q1.7": 1 }), "finished", "A held photoeye cannot create a second board");
  sample({ "I1.7": 0 });
  assert.equal(sample({ "I1.7": 1 }), "gantry");
  assert.equal(sample({ "Q1.7": 0 }), "finished");
  assert.equal(new Set(placements).size, 2);
});

test("automatic UV and gantry movement can finish after ABB reports OK", t => {
  const { sample, workcell, abb, board, grip, uvDwell, uvExit, finished, placements } = liveGantry(t, "auto");
  sample({});
  abb.goShuchu = 1;
  workcell.liveEnd = { cycleId: workcell.liveCycleId, status: "ok" };
  workcell.liveCycleId = null;
  assert.equal(sample({ "I3.6": 1 }, false), "uv");
  assert.ok(board.position.equals(uvDwell));
  assert.equal(placements.length, 0);

  grip.position.copy(uvExit);
  assert.equal(sample({ "I3.6": 0, "I1.7": 1 }, false), "uv");
  assert.ok(board.position.equals(uvExit));
  assert.equal(sample({ "Q1.7": 1 }, false), "gantry");
  grip.position.set(.78, .25, .1);
  assert.equal(sample({ "Q1.7": undefined }, false), "gantry");
  assert.ok(board.position.equals(grip.position));
  assert.equal(placements.length, 0);

  assert.equal(sample({ "Q1.7": 0 }, false), "finished");
  assert.ok(board.position.equals(finished));
  sample({}, false);
  assert.deepEqual(placements, ["live:live-cycle"]);
});

test("manual gantry release renders when the backend completes the job in the same sample", t => {
  const { sample, workcell, board, grip, uvExit, finished, placements } = liveGantry(t, "manual");
  grip.position.copy(uvExit);
  sample({ "I1.7": 1 });
  assert.equal(sample({ "Q1.7": 1 }, true), "gantry");
  grip.position.set(.78, .25, .1);
  sample({ "I1.7": 0 }, true);
  assert.ok(board.position.equals(grip.position));

  workcell.liveEnd = { cycleId: workcell.liveCycleId, status: "completed" };
  workcell.liveCycleId = null;
  assert.equal(sample({ "Q1.7": 0 }), "finished");
  assert.ok(board.position.equals(finished));
  sample({});
  assert.deepEqual(placements, ["live:live-cycle"]);
});

test("manual clamp follows the ABB signal and the next board follows the photoeye with fixed group output", () => {
  for (const [goShuchu, productionActive] of [[0, false], [6, true]]) {
    const parent = new Object3D();
    const group = new Object3D();
    parent.add(group);
    const robotRoot = new Object3D();
    robotRoot.name = "robot";
    const robot = new Robot(robotRoot, {});
    const pcb = { group, instance: { rotation: [0, 0, 0, 1], scale: [1, 1, 1], visible: true } };
    const pickup = new Vector3(.3, .1, 0);
    const release = new Vector3(.5, .2, .2);
    const away = new Vector3(.9, .6, .5);
    const uvDwell = new Vector3(.5, .1, 0);
    const runtime = Object.assign(Object.create(Runtime.prototype), {
      handlers: { readWorkcell: () => ({ liveCycleId: "manual-cycle" }) },
      monitorWorkcell: { liveMode: "manual" },
      device: kind => kind === "robot" ? { action: robot } : kind === "pcb" ? pcb : undefined,
      workpieceMotion: { pickup, uvDwell }, ioActions: new Map(), ioTickAt: 0, manualBoardNumber: 0,
      position: new Vector3(), boardDirection: new Vector3(),
      boardRotation: new Quaternion(), parentRotation: new Quaternion(),
      invalidate() {}, editorPoseChanged() {},
    });
    group.position.copy(pickup);
    const abb = { joints: home, goShuchu };
    let time = 0;
    function sample(point, clampLevel, uvPlacement = 0, infeedLevel = 1) {
      robot.tcp.position.copy(point);
      robot.tcp.position.z -= processModel.robotGripOffset;
      abb.io = clampLevel === undefined ? {} : { DO10_4: clampLevel };
      runtime.applyMonitorIo(time += 50, null, abb, false, productionActive, [],
        { "I0.0": 1, ...(infeedLevel === null ? {} : { "I2.2": infeedLevel }), "I3.6": uvPlacement });
    }
    const at = point => assert.ok(group.position.distanceTo(point) < 1e-6,
      `${goShuchu}: ${group.position.toArray()} should match ${point.toArray()}`);

    sample(away, 0);
    at(pickup);
    sample(pickup, 1);
    sample(pickup, 0);
    assert.equal(runtime.livePart.carrier, "robot");
    sample(release, undefined);
    at(release);
    assert.equal(runtime.livePart.carrier, "robot");
    sample(release, 1);
    assert.equal(runtime.livePart.carrier, "released");
    sample(away, 0);
    at(release);
    assert.equal(runtime.livePart.carrier, "released");

    sample(release, 1);
    sample(release, 0);
    assert.equal(runtime.livePart.carrier, "robot");
    sample(uvDwell, 0, 1);
    assert.equal(runtime.livePart.carrier, "robot");
    sample(uvDwell, 1, 1);
    assert.equal(runtime.livePart.carrier, "uv");
    at(uvDwell);

    // A held high reading or a missing reading does not announce another board.
    sample(away, 1, 1, null);
    sample(away, 1, 1);
    at(uvDwell);

    sample(away, 1, 1, 0);
    sample(away, 1, 1, 1);
    assert.equal(runtime.livePart.carrier, "belt");
    assert.equal(group.visible, true);
    at(pickup);
    sample(pickup, 0, 1);
    assert.equal(runtime.livePart.carrier, "robot");
    sample(release, 1, 1);
    assert.equal(runtime.livePart.carrier, "released");
    at(release);

    sample(release, 0, 1);
    sample(away, 0, 1, 0);
    sample(away, 0, 1, 1);
    assert.equal(runtime.livePart.carrier, "robot");
    at(away);
    sample(away, 1, 1);
    assert.equal(runtime.livePart.carrier, "released");
    sample(away, 1, 1);
    assert.equal(runtime.livePart.carrier, "belt");
    at(pickup);
    robot.dispose();
  }
});

for (const goShuchu of [undefined, 5]) {
  test(`manual pickup stays on the robot through dispensing and a PLC reconnect (go_shuchu=${goShuchu})`, t => {
    const parent = new Object3D();
    const board = new Object3D();
    parent.add(board);
    const robotRoot = new Object3D();
    robotRoot.name = "robot";
    const robot = new Robot(robotRoot, {});
    t.after(() => robot.dispose());
    const pickup = new Vector3(.8, .84, -.11);
    const dispense = new Vector3(.5, 1.06, .24);
    const inspection = new Vector3(.48, 1.05, -.33);
    const pcb = { group: board, instance: { rotation: [0, 0, 0, 1], scale: [1, 1, 1], visible: true } };
    const workcell = { liveMode: "manual", liveCycleId: goShuchu === undefined ? null : "before-reconnect" };
    const runtime = Object.assign(Object.create(Runtime.prototype), {
      handlers: { readWorkcell: () => workcell }, monitorWorkcell: workcell,
      device: kind => kind === "robot" ? { action: robot } : kind === "pcb" ? pcb : undefined,
      workpieceMotion: { pickup, inspection }, ioActions: new Map(), ioTickAt: 0, manualBoardNumber: 0,
      position: new Vector3(), boardDirection: new Vector3(), boardRotation: new Quaternion(), parentRotation: new Quaternion(),
      invalidate() {}, editorPoseChanged() {},
    });
    const plc = { "I0.0": 1, "I2.2": 1 };
    let time = 0;
    function sample(point, io, livePlc = plc, tcpM = [0, 0, 0], observedAtMs = time + 50, gripperFresh = true) {
      robot.tcp.position.copy(point);
      robot.tcp.position.z -= processModel.robotGripOffset;
      const abb = io && { joints: home, goShuchu, io, tool: processModel.manualReject.tool, tcpM, tcpValid: true,
        observedAtMs, gripperFresh };
      runtime.applyMonitorIo(time += 50, null, abb, false, Boolean(workcell.liveCycleId), [], livePlc);
    }
    const at = point => assert.ok(board.position.distanceTo(point) < 1e-6,
      `expected PCB at ${point.toArray()}, got ${board.position.toArray()}`);

    const smoothedGrip = pickup.clone().add(new Vector3(-.08, 0, 0));
    sample(smoothedGrip, { DO10_4: 1 });
    at(pickup);
    workcell.liveCycleId = null;
    sample(smoothedGrip, { DO10_4: 1 }, null);
    sample(smoothedGrip, { DO10_4: 0 }, null, [.665, .856, -.061]);
    at(smoothedGrip);
    assert.equal(runtime.livePart.carrier, "robot");

    workcell.liveCycleId = "before-reconnect";
    sample(smoothedGrip, { DO10_4: 0 });
    assert.equal(runtime.liveCycleId, "before-reconnect");
    const approachingNeedle = dispense.clone().add(new Vector3(.04, -.05, -.06));
    const timestamp = time + 50;
    sample(approachingNeedle, { DO10_4: 1 }, plc, undefined, timestamp, false);
    at(approachingNeedle);
    sample(approachingNeedle, { DO10_4: 1 }, plc, undefined, timestamp + 100);
    sample(approachingNeedle, { DO10_4: 1 }, plc, undefined, timestamp + 100);
    assert.equal(runtime.livePart.carrier, "robot");
    assert.equal(runtime.ioOpening, processModel.robotClosedOpening);
    workcell.liveCycleId = null;
    sample(dispense, { DO10_4: 0, DO10_3: 1 }, null);
    at(dispense);
    assert.ok(runtime.livePart.glue > 0);
    const coat = runtime.livePart.glue;

    workcell.liveMode = "unknown";
    sample(dispense, null, null);
    at(dispense);
    assert.equal(runtime.livePart.carrier, "robot");
    runtime.monitorWorkcell = null;
    sample(dispense, null, null);
    at(dispense);
    assert.equal(runtime.livePart.carrier, "robot");

    runtime.monitorWorkcell = workcell;
    workcell.liveMode = "manual";
    workcell.liveCycleId = "after-reconnect";
    const next = dispense.clone().add(new Vector3(.02, 0, 0));
    sample(next, { DO10_4: 0, DO10_3: 1 });
    at(next);
    assert.equal(board.visible, true);
    assert.equal(runtime.liveCycleId, "after-reconnect");
    assert.ok(runtime.livePart.glue > coat);

    sample(inspection, { DO10_4: 0 }, { ...plc, "M10.7": 1 });
    at(inspection);
    assert.equal(runtime.livePart.cameraSeen, true);
    assert.equal(board.visible, true);

    sample(next, { DO10_4: 1, DO10_3: 0 });
    assert.equal(runtime.livePart.carrier, "robot");
    sample(next, { DO10_4: 1, DO10_3: 0 });
    assert.equal(runtime.livePart.carrier, "released");
    sample(dispense, { DO10_4: 1, DO10_3: 0 });
    at(next);

    workcell.liveCycleId = "pickup-missed-between-samples";
    sample(dispense, { DO10_4: 0, DO10_3: 1 }, { "I0.0": 1, "I2.2": 0 });
    at(pickup);
    sample(dispense, { DO10_4: 1, DO10_3: 1 });
    assert.equal(runtime.livePart.carrier, "belt");
    sample(dispense, { DO10_4: 0, DO10_3: 1 });
    at(dispense);
    assert.equal(runtime.livePart.carrier, "robot");

    sample(dispense, { DO10_4: 1 });
    sample(dispense, { DO10_4: 1 });
    assert.equal(runtime.livePart.carrier, "released");
    workcell.liveCycleId = "pickup-first-observed-at-camera";
    sample(dispense, { DO10_4: 1 });
    sample(inspection, { DO10_4: 0 }, { ...plc, "M10.7": 1 });
    at(inspection);
    assert.equal(board.visible, true);
    assert.equal(runtime.livePart.carrier, "robot");
  });
}

test("both running belts reverse their texture travel without restarting or bypassing the arrival sensors", () => {
  let direction = "forward";
  const beltModel = () => Object.assign(Object.create(Conveyor.prototype), {
    setInfrared() {},
    setDirection(reversed) { this.reversed = reversed; },
    setTravel(distance) { this.travel = distance; },
  });
  const belt = beltModel(), uv = beltModel();
  const runtime = Object.assign(Object.create(Runtime.prototype), {
    handlers: { readConveyorDirections: () => ({ infeed: direction, uv: direction }) },
    device: kind => kind === "uv" ? { action: uv } : kind === "belt" ? { action: belt } : undefined,
    ioActions: new Map(), ioTravel: { belt: 0, uv: 0 }, ioTickAt: 0, invalidate() {}, editorPoseChanged() {},
  });
  const update = (time, arrived) => runtime.applyMonitorIo(time, null, null, false, false, [],
    { "Q8.6": 1, "Q8.7": 1, "I2.2": arrived, "I1.7": arrived });

  update(50, 0);
  assert.equal(uv.reversed, false);
  assert.ok(uv.travel < 0);
  assert.equal(belt.travel, uv.travel);
  const position = uv.travel;
  update(100, 1);
  assert.equal(uv.travel, position);
  assert.equal(belt.travel, position);

  direction = "reverse";
  update(150, 0);
  assert.equal(uv.reversed, true);
  assert.ok(uv.travel > position);
  assert.equal(belt.travel, uv.travel);
});

for (const path of ["../models/六轴机器人.glb", "../models/monitor/六轴机器人.glb"]) {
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

  test(`the scene's J5 zero is 90° and both jaws point down in ${path}`, async () => {
    const root = await loadRig(path);
    root.rotation.y = processModel.robotBase.yaw;
    root.scale.setScalar(processModel.robotBase.scale);
    const model = await loadRig(path.replace("六轴机器人", "夹爪"));
    const robot = new Robot(root, bindings, { model, bindings: toolBindings });
    const angles = sceneRobotJoints({}, true);
    assert.deepEqual(angles, [0, 0, 0, 0, 90, 0]);
    const wrist = root.getObjectByName(bindings.tool);
    const adapter = root.getObjectByName("Wrist_Adapter");
    const seat = root.getObjectByName("Wrist_Adapter_Seat");
    const left = root.getObjectByName(toolBindings.left), right = root.getObjectByName(toolBindings.right);
    const down = new Vector3(0, -1, 0);
    const jawDown = jaw => down.clone().applyQuaternion(jaw.getWorldQuaternion(new Quaternion()));

    robot.setJointAngles(angles);
    wrist.updateWorldMatrix(true, false);
    const wristPose = wrist.matrixWorld.clone();
    const tcpPose = robot.tcp.getWorldPosition(new Vector3());
    const modelDirection = jawDown(left);
    robot.setJointAngles(angles, "scene");
    assert.deepEqual(robot.getJointAngles(), angles);
    wrist.updateWorldMatrix(true, false);
    assert.ok(wrist.matrixWorld.equals(wristPose));
    assert.ok(robot.tcp.getWorldPosition(new Vector3()).distanceTo(tcpPose) < 1e-6);
    assert.ok(adapter.getWorldPosition(new Vector3()).distanceTo(wrist.getWorldPosition(new Vector3())) < 1e-6);
    assert.ok(new Vector3(0, 1, 0).applyQuaternion(seat.getWorldQuaternion(new Quaternion())).y > .999999);
    for (const jaw of [left, right]) assert.ok(jawDown(jaw).distanceTo(down) < 1e-6);

    const moved = [0, 0, 0, 0, 105, 0];
    assert.deepEqual(sceneRobotJoints({ robotJoints: moved }, true), moved);
    robot.setJointAngles(moved, "scene");
    assert.ok(Math.abs(MathUtils.radToDeg(jawDown(left).angleTo(down)) - 15) < 1e-5);
    robot.setJointAngles(angles);
    assert.ok(jawDown(left).distanceTo(modelDirection) < 1e-6);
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
