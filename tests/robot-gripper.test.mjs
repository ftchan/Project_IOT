import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { BoxGeometry, MathUtils, Mesh, MeshStandardMaterial, Object3D, Quaternion, Vector3 } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createServer } from "vite";

let vite, Conveyor, Gantry, Robot, Runtime, BoardTrayContents, robotAsset, bindings, toolBindings, processModel, home, sceneRobotJoints;
before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-gripper-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ Conveyor, Gantry, Robot } = await vite.ssrLoadModule("/src/scene/devices.ts"));
  ({ Runtime } = await vite.ssrLoadModule("/src/scene/Runtime.ts"));
  ({ BoardTrayContents } = await vite.ssrLoadModule("/src/scene/workpiecePlacement.ts"));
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
    root: new Object3D(), beltSurface: new Vector3(), parentRotation: new Quaternion(), ultraviolet: true,
    setDirection() {}, setInfrared() {}, setTravel() {},
    setGuideOpening(opening) { this.opening = opening; },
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
  const plc = { "I0.0": 1, "M4.7": 0, "M4.4": 0, "I3.6": 0, "Q1.7": 1 };
  let time = 0;
  const sample = (changes, productionActive = true) => {
    Object.assign(plc, changes);
    runtime.applyMonitorIo(time += 50, null, abb, false, productionActive, [], plc);
  };

  sample({ "Q8.6": 1, "M4.4": 1 });
  assert.ok(runtime.ioTravel.belt < 0);
  assert.ok(group.position.equals(pickup));
  sample({ "Q8.6": 0, "M4.4": 0 });
  assert.ok(group.position.equals(pickup));
  sample({ "M4.7": 1 });
  assert.ok(group.position.equals(pickup));
  assert.equal(runtime.livePart.carrier, "belt");
  abb.io.DO10_4 = 0;
  sample({ "M4.7": 0 });
  assert.equal(runtime.livePart.carrier, "robot");

  robot.tcp.position.set(.12, .6, .2);
  sample({ "Q1.5": 1, "M10.4": 1, "M10.5": 1 });
  assert.ok(group.position.distanceTo(new Vector3(.12, .6, .2 + processModel.robotGripOffset)) < 1e-6);
  group.rotation.set(.3, .7, .1);
  sample({ "I3.6": 1 });
  abb.io.DO10_4 = 1;
  delete abb.goShuchu;
  assert.ok(group.position.equals(uvDwell));
  const acrossBelt = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2);
  assert.ok(group.quaternion.angleTo(acrossBelt) < 1e-7);
  assert.equal(uv.opening, 1);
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
  sample({ "M4.4": 1 });
  assert.ok(group.position.equals(uvExit));
  assert.equal(uv.opening, 0);
  assert.equal(runtime.ioTravel.uv, uvTravel);
  sample({ "M4.4": 0, "Q1.7": 0, "Q8.7": 0 });
  assert.equal(runtime.livePart.carrier, "gantry");
  assert.ok(group.quaternion.angleTo(acrossBelt) < 1e-7);
  grip.position.set(.85, .25, 0);
  sample({});
  assert.ok(group.position.equals(grip.position));
  sample({ "Q1.7": 1 });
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
  runtime.monitorWorkcell.manualIoOverrides["M4.7"] = true;
  sample({}, false);
  assert.ok(group.position.equals(pickup));
  runtime.monitorWorkcell.manualIoOverrides = {};
  sample({}, false);
  assert.equal(runtime.manualPcbs.length, 1);
  assert.equal(runtime.liveCycleId, "");
  robot.dispose();
  gantry.dispose();
});

function liveGantry(t, mode, sessionStorage) {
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
    ioActions: new Map(), ioTickAt: 0, hudPosition: new Vector3(),
    workpieceMotion: { pickup, uvDwell, uvExit },
    finishedBox: { slots: [], place(key) { placements.push(key); return { position: finished, rotation: new Quaternion() }; }, clear() {} },
    invalidate() {}, editorPoseChanged() {},
  });
  board.position.copy(pickup);
  const abb = { goShuchu: mode === "manual" ? 0 : 5, io: { DO10_4: 1 } };
  const plc = { "I0.0": 1, "M4.4": 0, "I3.6": 0, "Q1.7": 1 };
  if (sessionStorage) {
    runtime.framing = "monitor";
    runtime.bundle = { document: { sceneRevision: 1 } };
    runtime.host = { ownerDocument: { defaultView: { sessionStorage } } };
    runtime.handlers.readAbbLive = () => abb;
    runtime.handlers.readPlcIo = () => plc;
  }
  let time = 0;
  function sample(changes, active = mode === "auto") {
    Object.assign(plc, changes);
    runtime.applyMonitorIo(time += 50, null, abb, false, active, [], plc);
    return runtime.manualPcbs?.[0]?.carrier ?? runtime.livePart?.carrier;
  }
  return { sample, runtime, workcell, abb, plc, board, grip, pickup, uvDwell, uvExit, finished, placements };
}

function pcbSessionStorage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
}

test("idle manual gantry follows its clamp without UV arrival or tray placement", t => {
  const { sample, board, grip, pickup, placements } = liveGantry(t, "manual");
  assert.equal(sample({ "M4.4": 1 }), "belt");
  assert.ok(board.position.equals(pickup));

  grip.position.set(.75, .23, .1);
  assert.equal(sample({ "M4.4": 0, "Q1.7": 0 }), "belt");
  assert.ok(board.position.equals(pickup));
  grip.position.copy(pickup);
  assert.equal(sample({}), "belt");
  sample({ "Q1.7": 1 });
  assert.equal(sample({ "Q1.7": 0 }), "gantry");
  assert.ok(board.position.equals(grip.position));
  grip.position.set(.8, .12, .18);
  assert.equal(sample({ "Q1.7": undefined }), "gantry");
  const drop = grip.position.clone();
  assert.equal(sample({ "Q1.7": 1 }), "released");
  grip.position.set(.9, .8, .45);
  assert.equal(sample({ "M4.4": 1 }), "released");
  assert.ok(board.position.equals(drop));
  assert.deepEqual(placements, []);
});

test("manual gantry release rests the PCB on the calibrated finished tray slot", t => {
  const { sample, runtime, board, grip, pickup, finished } = liveGantry(t, "manual");
  const rotation = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2);
  runtime.finishedBox = new BoardTrayContents([{ position: finished, rotation }]);
  assert.equal(sample({}), "belt");
  grip.position.copy(pickup);
  assert.equal(sample({ "Q1.7": 0 }), "gantry");
  grip.position.copy(finished).add(new Vector3(.002, .008, -.004));
  assert.equal(sample({}), "gantry");
  assert.ok(board.position.equals(grip.position));
  assert.equal(sample({ "Q1.7": 1 }), "released");
  assert.ok(board.position.equals(finished));
  assert.ok(board.quaternion.equals(rotation));
  grip.position.y += .12;
  assert.equal(sample({}), "released");
  assert.ok(board.position.equals(finished));
});

test("manual UV transport seats a nearby PCB, preserves its position across stops, and hands it to the gantry", t => {
  const storage = pcbSessionStorage();
  const { sample, runtime, abb, board, grip } = liveGantry(t, "manual", storage);
  const originalDocument = globalThis.document;
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });

  const beltRoot = new Object3D();
  const surface = new Mesh(new BoxGeometry(1, .1, .2), new MeshStandardMaterial());
  surface.name = "belt";
  beltRoot.add(surface);
  const uv = new Conveyor(beltRoot, { belt: "belt" }, true, false);
  const robotRoot = new Object3D();
  robotRoot.name = "robot";
  const robot = new Robot(robotRoot, {});
  board.parent.add(beltRoot, robotRoot);
  beltRoot.position.set(.54, .78, .18);
  beltRoot.rotation.y = .4;
  beltRoot.scale.set(1.3, 1.7, .9);
  t.after(() => { uv.dispose(); surface.geometry.dispose(); robot.dispose(); });

  const device = runtime.device;
  runtime.device = kind => kind === "uv" ? { action: uv } : kind === "robot" ? { action: robot } : device(kind);
  runtime.ioTravel = { belt: 0, uv: 0 };
  runtime.position = new Vector3();
  runtime.boardDirection = new Vector3();
  runtime.boardRotation = new Quaternion();
  runtime.parentRotation = new Quaternion();

  const lift = processModel.workpieceSize[1] / 2;
  const localBoard = () => beltRoot.worldToLocal(board.getWorldPosition(new Vector3()));
  const grab = () => {
    robot.tcp.position.copy(board.position);
    robot.tcp.position.z -= processModel.robotGripOffset;
    abb.io.DO10_4 = 0;
    assert.equal(sample({ "Q8.7": 0 }), "robot");
  };
  const release = (gap, z = .03) => {
    const point = beltRoot.localToWorld(new Vector3(.27, .05 + (lift + gap) / beltRoot.scale.y, z));
    robot.tcp.position.copy(point);
    robot.tcp.position.z -= processModel.robotGripOffset;
    abb.io.DO10_4 = 1;
    return { carrier: sample({}), point };
  };
  sample({});
  for (const [gap, cross] of [[.021, .03], [-.021, .03], [0, .12]]) {
    grab();
    const { carrier, point } = release(gap, cross);
    assert.equal(carrier, "released");
    sample({ "Q8.7": 1 });
    assert.ok(board.position.distanceTo(point) < 1e-7, `gap ${gap}, cross ${cross}: ${board.position.toArray()} vs ${point.toArray()}`);
  }

  grab();
  assert.equal(release(.020).carrier, "uv");
  const seated = localBoard();
  const expectedSeat = new Vector3(.27, .05 + lift / beltRoot.scale.y, 0);
  assert.ok(seated.distanceTo(expectedSeat) < 1e-7, `${seated.toArray()} differs from ${expectedSeat.toArray()}`);
  const acrossBelt = beltRoot.quaternion.clone().multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2));
  assert.ok(board.quaternion.angleTo(acrossBelt) < 1e-7);
  sample({ "Q8.4": 1, "Q8.7": 0 });
  assert.ok(localBoard().distanceTo(seated) < 1e-7);
  sample({ "Q8.4": 0, "Q8.7": 1 });
  const moving = localBoard();
  assert.ok(moving.x < seated.x);
  assert.ok(Math.abs(moving.y - seated.y) < 1e-7 && Math.abs(moving.z - seated.z) < 1e-7);
  runtime.saveManualPcbSnapshot();
  const refreshed = liveGantry(t, "manual", storage);
  assert.equal(refreshed.sample({}), "uv");
  assert.ok(refreshed.board.position.equals(board.position));

  runtime.handlers.readConveyorDirections = () => ({ uv: "reverse" });
  sample({});
  assert.ok(localBoard().distanceTo(seated) < 1e-7);
  sample({ "M4.4": 1 });
  assert.ok(localBoard().distanceTo(seated) < 1e-7);
  runtime.handlers.readConveyorDirections = () => ({ uv: "forward" });
  sample({ "M4.4": 0 });
  grip.position.copy(uv.getBeltPoint(uv.infraredStopX, new Vector3())).y += lift;
  assert.equal(sample({ "Q1.7": 0, "M4.4": 1 }), "gantry");
  assert.ok(board.position.equals(grip.position));
  grip.position.y += .12;
  assert.equal(sample({ "Q1.7": 1 }), "released");
  assert.ok(board.position.equals(grip.position));
});

test("adding PCBs preserves the held and released boards and queues new boards on the belt", t => {
  const { sample, runtime, workcell, board, grip, pickup, finished } = liveGantry(t, "manual");
  workcell.liveCycleId = null;
  runtime.framing = "monitor";
  runtime.finishedBox = new BoardTrayContents([{ position: finished, rotation: new Quaternion() }], "Finished PCB");
  runtime.finishedBox.place("old-board", board);
  const parent = board.parent;

  sample({});
  assert.equal(runtime.addPcb(), true);
  assert.equal(runtime.addPcb(), true);
  assert.equal(runtime.addPcb(), false, "The last PCB must fit on the belt");
  assert.equal(runtime.manualPcbs.length, 3);
  const [first, second, third] = runtime.manualPcbs;
  assert.ok(first.group.position.equals(pickup));
  assert.ok(!second.group.position.equals(first.group.position));
  assert.ok(!second.group.position.equals(third.group.position));

  grip.position.copy(pickup);
  assert.equal(sample({ "Q1.7": 0 }), "gantry");
  grip.position.set(.75, .23, .1);
  sample({});
  assert.ok(first.group.position.equals(grip.position));
  assert.ok(second.group.position.equals(pickup));
  assert.equal(runtime.addPcb(), true);
  assert.ok(first.group.position.equals(grip.position));
  assert.ok(parent.getObjectByName("Finished PCB"));

  const release = grip.position.clone();
  assert.equal(sample({ "Q1.7": 1 }), "released");
  grip.position.set(.95, .55, .48);
  sample({ "Q1.7": 0 });
  assert.ok(first.group.position.equals(release));
  assert.equal(second.carrier, "belt");
  assert.ok(second.group.position.equals(pickup));
  grip.position.copy(third.group.position);
  sample({ "Q1.7": 1 });
  sample({ "Q1.7": 0 });
  assert.equal(third.carrier, "gantry");
  assert.ok(third.group.position.equals(grip.position));
  assert.ok(second.group.position.equals(pickup));
});

test("switching either way between manual and automatic clears old PCBs and resets to infeed", t => {
  const { sample, runtime, workcell, board, grip, pickup, uvDwell, finished } = liveGantry(t, "manual");
  workcell.liveCycleId = null;
  runtime.framing = "monitor";
  const slot = { position: finished, rotation: new Quaternion() };
  runtime.finishedBox = new BoardTrayContents([slot], "Finished PCB");
  runtime.wasteTray = new BoardTrayContents([slot], "Rejected PCB");
  const parent = board.parent;
  grip.position.copy(pickup);
  assert.equal(sample({ "Q1.7": 0 }), "gantry");
  grip.position.set(.75, .23, .1);
  sample({});
  runtime.finishedBox.place("manual-board", board);
  assert.equal(runtime.addPcb(), true);
  const extra = runtime.manualPcbs[1].group;
  workcell.liveMode = "unknown";
  assert.equal(sample({}), "gantry");
  assert.ok(parent.getObjectByName("Finished PCB"));

  workcell.liveMode = "auto";
  workcell.liveCycleId = "cycle-present-at-switch";
  assert.equal(sample({ "I3.6": 1 }, true), "belt");
  assert.ok(board.position.equals(pickup));
  assert.equal(parent.getObjectByName("Finished PCB"), undefined);
  assert.equal(extra.parent, null);
  assert.equal(runtime.addPcb(), false);
  workcell.liveCycleId = "new-automatic-cycle";
  assert.equal(sample({}, true), "uv");
  assert.ok(board.position.equals(uvDwell));
  runtime.wasteTray.place("automatic-board", board);

  workcell.liveMode = "manual";
  workcell.liveCycleId = null;
  assert.equal(sample({}, false), "belt");
  assert.ok(board.position.equals(pickup));
  assert.equal(parent.getObjectByName("Rejected PCB"), undefined);
  assert.equal(runtime.manualPcbs.length, 1);
  grip.position.copy(pickup);
  sample({ "Q1.7": 1 }, false);
  assert.equal(sample({ "Q1.7": 0 }, false), "gantry");
  assert.ok(board.position.equals(grip.position));
});

test("manual PCB reset clears held, released, queued and boxed boards", t => {
  const { sample, runtime, workcell, abb, plc, board, grip, pickup, finished } = liveGantry(t, "manual");
  workcell.liveCycleId = null;
  runtime.framing = "monitor";
  runtime.handlers.readAbbLive = () => abb;
  runtime.handlers.readPlcIo = () => plc;
  const slot = { position: finished, rotation: new Quaternion() };
  runtime.finishedBox = new BoardTrayContents([slot], "Finished PCB");
  runtime.wasteTray = new BoardTrayContents([slot], "Rejected PCB");
  runtime.finishedBox.place("good-board", board);
  runtime.wasteTray.place("bad-board", board);
  const parent = board.parent;

  sample({});
  assert.equal(runtime.addPcb(), true);
  assert.equal(runtime.addPcb(), true);
  const extraBoards = runtime.manualPcbs.slice(1);
  grip.position.copy(pickup);
  sample({ "Q1.7": 0 });
  grip.position.set(.75, .23, .1);
  sample({ "Q1.7": 1 });
  grip.position.copy(pickup);
  sample({ "Q1.7": 0 });
  assert.deepEqual(runtime.manualPcbs.map(item => item.carrier), ["released", "gantry", "belt"]);

  runtime.resetPcbs();
  assert.ok(board.position.equals(pickup));
  assert.ok(board.visible);
  assert.ok(extraBoards.every(item => item.group.parent === null));
  assert.equal(parent.getObjectByName("Finished PCB"), undefined);
  assert.equal(parent.getObjectByName("Rejected PCB"), undefined);
  assert.equal(sample({ "Q1.7": 0 }), "belt");
  assert.deepEqual(runtime.manualPcbs, [{ group: board, carrier: "belt" }]);
  sample({ "Q1.7": 1 });
  assert.equal(sample({ "Q1.7": 0 }), "gantry");
});

test("manual PCB additions and reset survive rebuilding the monitor after refresh", t => {
  const storage = pcbSessionStorage();
  const before = liveGantry(t, "manual", storage);
  before.grip.position.copy(before.pickup);
  before.sample({ "Q1.7": 0 });
  before.grip.position.set(.75, .23, .1);
  before.sample({ "Q1.7": 1 });
  assert.equal(before.runtime.addPcb(), true);
  assert.equal(before.runtime.addPcb(), true);
  const expected = before.runtime.manualPcbs.map(({ group, carrier }) =>
    [carrier, group.position.toArray(), group.quaternion.toArray()]);

  const refreshed = liveGantry(t, "manual", storage);
  refreshed.sample({});
  assert.deepEqual(refreshed.runtime.manualPcbs.map(({ group, carrier }) =>
    [carrier, group.position.toArray(), group.quaternion.toArray()]), expected);

  refreshed.grip.position.copy(refreshed.pickup);
  refreshed.sample({ "Q1.7": 0 });
  refreshed.runtime.resetPcbs();
  const afterReset = liveGantry(t, "manual", storage);
  afterReset.grip.position.copy(refreshed.grip.position);
  assert.equal(afterReset.sample({ "Q1.7": 0 }), "belt");
  assert.deepEqual(afterReset.runtime.manualPcbs, [{ group: afterReset.board, carrier: "belt" }]);
  assert.ok(afterReset.board.position.equals(afterReset.pickup));
  afterReset.sample({ "Q1.7": 1 });
  assert.equal(afterReset.sample({ "Q1.7": 0 }), "gantry");
});

test("automatic mode rejects both PCB commands and clears saved manual boards", t => {
  const storage = pcbSessionStorage();
  const manual = liveGantry(t, "manual", storage);
  manual.grip.position.copy(manual.pickup);
  manual.sample({ "Q1.7": 0 });
  manual.grip.position.set(.75, .23, .1);
  manual.sample({});
  assert.equal(manual.runtime.addPcb(), true);
  manual.runtime.handlers.readWorkcell = () => ({ ...manual.workcell, liveMode: "auto" });
  assert.equal(manual.runtime.addPcb(), false);
  manual.runtime.resetPcbs();
  assert.equal(manual.runtime.manualPcbs.length, 2);
  assert.ok(manual.board.position.equals(manual.grip.position));

  const automatic = liveGantry(t, "auto", storage);
  automatic.sample({});
  assert.equal(automatic.runtime.addPcb(), false);
  automatic.runtime.resetPcbs();
  assert.equal(automatic.runtime.manualPcbs, undefined);

  const manualAgain = liveGantry(t, "manual", storage);
  assert.equal(manualAgain.sample({}), "belt");
  assert.equal(manualAgain.runtime.manualPcbs.length, 1);
});

test("automatic UV and gantry movement finish after ABB reports OK", t => {
  const { sample, workcell, abb, board, grip, uvDwell, uvExit, finished, placements } = liveGantry(t, "auto");
  sample({}, true);
  abb.goShuchu = 1;
  workcell.liveEnd = { cycleId: workcell.liveCycleId, status: "ok" };
  workcell.liveCycleId = null;
  assert.equal(sample({ "I3.6": 1 }, false), "uv");
  assert.ok(board.position.equals(uvDwell));
  assert.equal(placements.length, 0);

  grip.position.copy(uvExit);
  assert.equal(sample({ "I3.6": 0, "M4.4": 1 }, false), "uv");
  assert.ok(board.position.equals(uvExit));
  assert.equal(sample({ "Q1.7": 0 }, false), "gantry");
  grip.position.set(.78, .25, .1);
  assert.equal(sample({ "Q1.7": undefined }, false), "gantry");
  assert.ok(board.position.equals(grip.position));
  assert.equal(placements.length, 0);

  assert.equal(sample({ "Q1.7": 1 }, false), "finished");
  assert.ok(board.position.equals(finished));
  sample({}, false);
  assert.deepEqual(placements, ["live:live-cycle"]);
});

test("the published robot mount picks up the infeed PCB at the recorded manual pose", async t => {
  const { DEFAULT_SCENE } = await vite.ssrLoadModule("/src/scene/document.ts");
  const instance = DEFAULT_SCENE.instances.find(item => item.id === "robot-01");
  const pcbInstance = DEFAULT_SCENE.instances.find(item => item.id === "pcb-01");
  const [root, tool] = await Promise.all([loadRig("../models/monitor/六轴机器人.glb"), loadRig("../models/monitor/夹爪.glb")]);
  root.position.fromArray(instance.position);
  root.quaternion.fromArray(instance.rotation);
  root.scale.fromArray(instance.scale);
  const robot = new Robot(root, bindings, { model: tool, bindings: toolBindings });
  t.after(() => robot.dispose());
  const joints = [85.18958, 62.27588, -13.31534, -3.343952, 43.72335, -124.2645];
  robot.setJointAngles(joints, "controller");
  const board = new Object3D();
  new Object3D().add(board, root);
  const pcb = { group: board, instance: pcbInstance };
  const pickup = new Vector3().fromArray(pcbInstance.position);
  const workcell = { liveMode: "manual" };
  const runtime = Object.assign(Object.create(Runtime.prototype), {
    handlers: { readWorkcell: () => workcell }, monitorWorkcell: workcell,
    device: kind => kind === "robot" ? { action: robot } : kind === "pcb" ? pcb : undefined,
    workpieceMotion: { pickup, infeedYaw: 0 }, ioActions: new Map(), ioTickAt: 0,
    position: new Vector3(), boardRotation: new Quaternion(), parentRotation: new Quaternion(),
    invalidate() {}, editorPoseChanged() {},
  });
  const sample = (time, level) => runtime.applyMonitorIo(time, null, {
    joints, io: { DO10_4: level }, observedAtMs: time, gripperFresh: true,
  }, false, false, [], { "I0.0": 1, "M4.7": 1 });

  sample(100, 1);
  assert.ok(board.position.equals(pickup));
  sample(200, 0);
  assert.equal(runtime.manualPcbs[0].carrier, "robot");
  assert.ok(board.position.distanceTo(robot.workpieceGrip.getWorldPosition(new Vector3())) < 1e-6);
});

for (const goShuchu of [undefined, 5]) {
  test(`idle manual ABB grips nearby PCBs without a cycle (${goShuchu})`, t => {
    const parent = new Object3D(), board = new Object3D(), root = new Object3D();
    root.name = "robot";
    parent.add(board, root);
    const robot = new Robot(root, {});
    t.after(() => robot.dispose());
    const pickup = new Vector3(.8, .84, -.11);
    const dispense = new Vector3(.5, 1.06, .24);
    const camera = new Vector3(.48, 1.05, -.33);
    const pcb = { group: board, instance: { rotation: [0, 0, 0, 1], scale: [1, 1, 1], visible: true } };
    const workcell = { liveMode: "manual", liveCycleId: null };
    const runtime = Object.assign(Object.create(Runtime.prototype), {
      handlers: { readWorkcell: () => workcell }, monitorWorkcell: workcell,
      device: kind => kind === "robot" ? { action: robot } : kind === "pcb" ? pcb : undefined,
      workpieceMotion: { pickup, inspection: camera }, ioActions: new Map(), ioTickAt: 0,
      position: new Vector3(), boardDirection: new Vector3(), boardRotation: new Quaternion(), parentRotation: new Quaternion(),
      invalidate() {}, editorPoseChanged() {},
    });
    let time = 0;
    function sample(point, level, { stamp = time + 50, fresh = true, plc = {}, state = goShuchu } = {}) {
      robot.tcp.position.copy(point);
      robot.tcp.position.z -= processModel.robotGripOffset;
      const abb = level === undefined ? null : { joints: home, goShuchu: state, io: { DO10_4: level, DO10_3: 1 },
        observedAtMs: stamp, gripperFresh: fresh };
      runtime.applyMonitorIo(time += 50, null, abb, false, Boolean(workcell.liveCycleId), [], { "I0.0": 1, ...plc });
    }
    const at = point => assert.ok(board.position.distanceTo(point) < 1e-6,
      `expected PCB at ${point.toArray()}, got ${board.position.toArray()}`);

    sample(dispense, 1, { plc: { "M4.7": 1, "I3.6": 1 } });
    at(pickup);
    sample(dispense, 0);
    at(pickup);
    assert.equal(runtime.manualPcbs[0].carrier, "belt");
    const tooHigh = pickup.clone().add(new Vector3(0, .056, 0));
    sample(tooHigh, 1);
    sample(tooHigh, 0);
    at(pickup);
    assert.equal(runtime.manualPcbs[0].carrier, "belt");
    sample(pickup, 0);
    assert.equal(runtime.manualPcbs[0].carrier, "belt");
    sample(pickup, 1);
    sample(pickup, 0);
    assert.equal(runtime.manualPcbs[0].carrier, "robot");
    sample(dispense, 0);
    at(dispense);
    assert.equal(runtime.liveCycleId, "");
    assert.equal(runtime.manualPcbs[0].carrier, "robot");
    assert.equal(runtime.livePart.glue, 0);
    sample(camera, 1, { fresh: false, plc: { "M10.7": 1, "I3.6": 1 } });
    at(camera);
    assert.equal(runtime.livePart.cameraSeen, false);
    const openStamp = time + 50;
    sample(camera, 1, { stamp: openStamp });
    sample(camera, 1, { stamp: openStamp });
    assert.equal(runtime.manualPcbs[0].carrier, "robot");
    sample(camera, 1);
    assert.equal(runtime.manualPcbs[0].carrier, "released");
    sample(pickup, 1, { plc: { "M4.7": 1, "I3.6": 1 } });
    at(camera);

    sample(camera, 0);
    runtime.monitorWorkcell = null;
    sample(camera, undefined);
    at(camera);
    assert.equal(runtime.manualPcbs[0].carrier, "robot");

    runtime.monitorWorkcell = workcell;
    sample(camera, 0, { state: 4, plc: { "M10.7": 1 } });
    at(camera);
    assert.equal(runtime.liveCycleId, "");
    assert.equal(runtime.livePart.cameraSeen, false);
    assert.equal(board.visible, true);
  });
}

test("both running belts reverse their texture travel without restarting or bypassing the arrival sensors", () => {
  let direction = "forward";
  const beltModel = () => Object.assign(Object.create(Conveyor.prototype), {
    setInfrared() {},
    setGuideOpening() {},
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
    { "Q8.6": 1, "Q8.7": 1, "M4.7": arrived, "M4.4": arrived });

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
