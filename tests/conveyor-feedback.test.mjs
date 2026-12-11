import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import * as Blockly from "blockly";
import { Group, Quaternion, Vector3 } from "three";
import { createServer } from "vite";

let vite, BlueprintRunner, infeedRuns, readInfeedSignals, recordedConveyorArrival, compiler, validateWorkPlan;

before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-conveyor-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ BlueprintRunner } = await vite.ssrLoadModule("/src/scene/BlueprintChoreography.ts"));
  ({ infeedRuns, readInfeedSignals, recordedConveyorArrival } = await vite.ssrLoadModule("/src/sim/conveyorFeedback.ts"));
  ({ validateWorkPlan } = await vite.ssrLoadModule("/src/scene/document.ts"));
  compiler = await vite.ssrLoadModule("/src/blueprint/compiler.ts");
  const { registerWorkcellBlocks } = await vite.ssrLoadModule("/src/blueprint/blocklyBlocks.ts");
  registerWorkcellBlocks();
});

after(async () => { await vite?.close(); });

function conveyor() {
  return {
    travel: 0, opening: 0, infrared: false, lamp: false, infraredStopX: -0.35,
    setTravel(value) { this.travel = value; },
    setGuideOpening(value) { this.opening = value; },
    setInfrared(value) { this.infrared = value; },
    setDirection() {},
    setActive(value) { this.lamp = value; },
    getBeltPoint(x, out) { return out.set(x, 0, 0); },
  };
}

function createScene() {
  const parent = new Group();
  const board = new Group();
  const belt = conveyor();
  const uv = conveyor();
  parent.add(board);
  return {
    belt, uv, board,
    scene: {
      parent,
      belt: { group: new Group(), action: belt },
      uv: { group: new Group(), action: uv },
      pcb: { group: board, board: { coat() {} }, scale: [1, 1, 1] },
      compactLayout: true,
    },
  };
}

test("ordinary infeed stops only for its own physical sensor", () => {
  const points = [{ address: "Q8.6", action: "infeed-belt", plcValue: true, active: true },
    { address: "M4.7", action: "infeed-sensor", active: true },
    { address: "M4.4", action: "uv-sensor", active: false }];
  for (const [infeed, uv, expected] of [[0, 0, true], [1, 0, false], [0, 1, true], [1, 1, false]]) {
    const io = { "Q8.6": 1, "M4.7": infeed, "M4.4": uv, "I2.2": 1 - infeed, "I1.7": 1 - uv };
    const { requested, infeedArrived, uvArrived } = readInfeedSignals(io, points, false);
    assert.equal(infeedRuns(requested, infeedArrived), expected);
    assert.equal(uvArrived, Boolean(uv));
  }
  assert.deepEqual(readInfeedSignals({ "Q8.6": 0, "M4.4": 1 }, points, true),
    { requested: true, infeedArrived: true, uvArrived: false });
  assert.equal(readInfeedSignals({ "Q8.6": 0 }, points, false).requested, false);
  assert.equal(readInfeedSignals({ "Q8.6": 1 }, undefined, false).requested, true);
  const oldIo = { "I2.2": 1, "I1.7": 1 };
  assert.deepEqual(readInfeedSignals(oldIo, undefined, false), { requested: false, infeedArrived: false, uvArrived: false });
  assert.deepEqual(recordedConveyorArrival({ ...oldIo, "M4.4": 0 }), { ...oldIo, "M4.4": 0, "M4.7": 1 });
});

test("live Blockly keeps the PCB at the infeed sensor while the belt follows PLC signals", () => {
  const { scene, belt, board } = createScene();
  const runner = new BlueprintRunner();
  const program = { version: 1, loop: false, steps: [{ kind: "infeed_to_infrared", duration: 0.2 }] };
  function render(now, requested, infeedArrived = false, uvArrived = false) {
    runner.apply(scene, program, {
      mode: "plc", state: "running", runId: 1, loop: false, speed: 1, stepIndex: 0, elapsed: Math.min(now / 1000, 0.2),
    }, undefined, now, undefined, { requested, infeedArrived, uvArrived });
  }

  render(0, true);
  const waitingPosition = board.position.clone();
  assert.equal(waitingPosition.x, belt.infraredStopX);
  render(40, true);
  const running = belt.travel;
  assert.ok(running < 0);
  render(80, true, false, true);
  const resumed = belt.travel;
  assert.ok(resumed < running);
  assert.ok(board.position.equals(waitingPosition));
  render(480, true, true);
  assert.equal(belt.travel, resumed);
  assert.equal(belt.opening, 0);
  assert.equal(belt.infrared, true);
  render(520, true, true, true);
  assert.equal(belt.travel, resumed);
  render(560, false);
  assert.equal(belt.travel, resumed);
  render(600, true);
  assert.ok(belt.travel < resumed);
  assert.ok(board.position.equals(waitingPosition));
});

test("Blockly debug stops each conveyor at its own simulated sensor", () => {
  const { scene, belt, uv, board } = createScene();
  const runner = new BlueprintRunner();
  const program = { version: 1, loop: false, steps: [
    { kind: "set_infeed_sensor", active: false },
    { kind: "set_infeed_belt", active: true },
    { kind: "set_uv_belt", active: true },
    { kind: "set_uv_sensor", active: true },
    { kind: "delay" },
    { kind: "set_infeed_sensor", active: true },
    { kind: "set_uv_sensor", active: false },
    { kind: "delay" },
    { kind: "set_infeed_sensor", active: false },
  ].map(step => ({ duration: 0.5, ...step })) };
  function render(elapsed) {
    runner.apply(scene, program, { mode: "debug", state: "running", runId: 1, loop: false, speed: 1, elapsed },
      undefined, elapsed * 1000);
  }

  render(1.5);
  const running = belt.travel;
  const waitingPosition = board.position.clone();
  assert.equal(waitingPosition.x, belt.infraredStopX);
  const uvTravel = uv.travel;
  render(2.25);
  assert.ok(belt.travel < running);
  assert.ok(board.position.equals(waitingPosition));
  assert.equal(uv.travel, uvTravel);
  render(2.65);
  const stopped = belt.travel;
  render(3.75);
  assert.equal(belt.travel, stopped);
  assert.equal(belt.opening, 0);
  assert.equal(belt.infrared, true);
  assert.notEqual(uv.travel, uvTravel);
  render(4.25);
  assert.ok(belt.travel < stopped);
  assert.ok(belt.opening > 0);
  assert.ok(board.position.equals(waitingPosition));
});

test("blueprint simulation overrides drive the scene and expose the effective I/O", () => {
  const { scene, belt, uv, board } = createScene();
  scene.motion = { infeed: new Vector3(.4, 0, 0), pickup: new Vector3(-.35, 0, 0),
    uvEntry: new Vector3(.283, .84, .48), uvDwell: new Vector3(.12, .84, .48), uvExit: new Vector3(-.78, .84, .48), uvBoardYaw: Math.PI / 2 };
  const gantry = { setX(x) { this.x = x; }, setY(y) { this.y = y; }, setOpening(value) { this.opening = value; } };
  const camera = { setFlash(value) { this.on = value; }, getLensCenter() { return null; } };
  const glue = { getOutlet(out) { return out.set(.8, 1, .5); }, setNeedleExtension(value) { this.extension = value; }, setResinEndpoint() {} };
  const robot = { getJointAngles: () => [0, 0, 0, 0, 0, 0], aimWorkpiece() {}, setOpening(value) { this.opening = value; } };
  const robotGroup = new Group();
  scene.parent.add(robotGroup);
  scene.robot = { action: robot, group: robotGroup };
  scene.gantry = { action: gantry, group: new Group() };
  scene.glue = glue;
  scene.camera = camera;
  scene.pcb.board.resinPoint = () => null;
  const runner = new BlueprintRunner();
  const program = { version: 1, loop: false, steps: [{ kind: "delay", duration: 10 }] };
  const run = { mode: "debug", state: "paused", runId: 1, loop: false, speed: 1, elapsed: 1 };
  const draw = (time, overrides) => runner.apply(scene, program, run, undefined, time,
    Object.entries(overrides).map(([address, override]) => ({ address, override })));
  const overrides = { "I3.6": true, "M4.4": true, "Q8.7": true, "Q8.6": true, "M4.7": false, "Q8.4": true, "Q1.5": true,
    "Q1.7": false, "DO10_3": true, "DO10_4": true, "VD702": 315, "VD802": 0, go_shuchu: 4, "M10.7": true };
  draw(0, overrides);
  const { io } = draw(100, overrides);
  assert.equal(io.go_shuchu, 4);
  assert.equal(io["M10.7"], true);
  assert.ok(board.position.equals(scene.motion.uvExit));
  assert.ok(belt.travel < 0);
  assert.equal(uv.travel, 0);
  assert.equal(uv.lamp, true);
  assert.equal(camera.on, true);
  assert.equal(glue.extension, 1);
  assert.equal(io["Q1.7"], false);
  assert.equal(gantry.opening, .12);
  assert.ok(robot.opening <= .2);
  assert.ok(Math.abs(io.VD702 - 315) < 1e-6);
  assert.ok(Math.abs(io.VD802) < 1e-6);
  const moved = draw(200, { ...overrides, VD702: 500, VD706: 40, VD802: 100, VD806: 20 }).io;
  assert.ok(Math.abs(moved.VD702 - 319) < 1e-6);
  assert.ok(Math.abs(moved.VD802 - 2) < 1e-6);
  const held = draw(300, { ...overrides, "I0.0": false, VD702: 500, VD706: 40, go_shuchu: 5, "M10.4": true, "M10.5": true });
  assert.equal(held.io.VD702, moved.VD702);
  assert.equal(held.io["M10.4"], false);
  assert.equal(held.io["M10.5"], false);
  assert.equal(draw(400, { ...overrides, "Q1.7": true }).io["Q1.7"], true);
  assert.equal(gantry.opening, .9);
});

test("stored blueprint migration bypasses retired I/O blocks and retains their successors", () => {
  const state = { blocks: { blocks: [{ type: "workcell_start", next: { block: {
    type: "robot_wait_di", id: "retired", fields: { ADDR: "DI10_5" }, next: { block: {
      type: "plc_wait_input", id: "sensor", fields: { ADDR: "I2.2", STATE: "ON" }, next: { block: {
        type: "plc_set_output", id: "obsolete", fields: { ADDR: "Q12.5" }, next: { block: { type: "workcell_delay", id: "keep" } },
      } },
    } },
  } } }] } };
  const migrated = compiler.migrateBlueprintWorkspace(state).blocks.blocks[0].next.block;
  assert.equal(migrated.id, "sensor");
  assert.equal(migrated.fields.ADDR, "M4.7");
  assert.equal(migrated.next.block.id, "keep");
  assert.equal(state.blocks.blocks[0].next.block.id, "retired");
});

test("Blockly presets use the M-area arrival bits and migrate legacy fields before loading", () => {
  const ws = new Blockly.Workspace();
  try {
    const state = compiler.createDefaultWorkspaceState();
    assert.deepEqual(compiler.migrateBlueprintWorkspace(state), state);
    const old = JSON.parse(JSON.stringify(state).replaceAll('"M4.7"', '"I2.2"').replaceAll('"M4.4"', '"I1.7"'));
    Blockly.serialization.workspaces.load(compiler.migrateBlueprintWorkspace(old), ws);
    assert.equal(ws.getBlockById("step-infeed").getFieldValue("IN"), "M4.7");
    assert.equal(ws.getBlockById("step-uv-sensor").getFieldValue("IN"), "M4.4");
    const { program, workPlan } = compiler.compileWorkspace(ws, Blockly.serialization.workspaces.save(ws));
    assert.equal(program.steps.find(step => step.kind === "infeed_to_infrared").inputAddress, "M4.7");
    assert.equal(program.steps.find(step => step.kind === "uv_convey_to_infrared").inputAddress, "M4.4");
    assert.equal(workPlan.find(step => step.stage === "infeed").input, "M4.7");
    assert.equal(workPlan.find(step => step.stage === "gantry").input, "M4.4");
    assert.deepEqual(validateWorkPlan(workPlan), workPlan);
    assert.deepEqual(validateWorkPlan([{ stage: "infeed", input: "I2.2", output: "Q8.6" },
      { stage: "gantry", input: "I1.7", output: "Q1.7" }]), workPlan.filter(step => ["infeed", "gantry"].includes(step.stage)));
  } finally {
    ws.dispose();
  }
});

test("Blockly compiles only the flow connected to the enabled robot startup block", () => {
  const ws = new Blockly.Workspace();
  try {
    Blockly.serialization.workspaces.load(compiler.createDefaultWorkspaceState(), ws);
    const start = ws.getBlockById("start-main");
    assert.match(start.toString(), /go_shuchu 进入 1–6/);
    assert.ok(compiler.compileWorkspace(ws, {}).program.steps.length > 0);
    start.setDisabledReason(true, "test");
    assert.deepEqual(compiler.compileWorkspace(ws, {}).program.steps, []);
    start.setDisabledReason(false, "test");
    start.nextConnection.disconnect();
    assert.deepEqual(compiler.compileWorkspace(ws, {}).program.steps, []);
    start.dispose();
    assert.deepEqual(compiler.compileWorkspace(ws, {}).program.steps, []);
  } finally {
    ws.dispose();
  }
});

test("Blockly debug does not begin the first action while waiting for the startup input", () => {
  const { scene, belt, board } = createScene();
  const runner = new BlueprintRunner();
  const program = { version: 1, loop: false, steps: [
    { kind: "infeed_to_infrared", duration: 1 },
  ] };
  const run = { mode: "debug", state: "waiting", runId: 1, loop: false, speed: 1, elapsed: 0 };
  assert.equal(runner.apply(scene, program, run, undefined, 1000), null);
  assert.equal(belt.opening, 0);
  assert.equal(belt.travel, 0);
  const active = runner.apply(scene, program, { ...run, state: "running", elapsed: 0.5 }, undefined, 1100);
  assert.equal(active.state, "running");
  assert.equal(belt.travel, 0);
  assert.equal(belt.infrared, true);
  assert.equal(board.position.x, belt.infraredStopX);
});

test("standard automatic blueprint shows both complete PLC-controlled branches", async () => {
  const { BoardTrayContents } = await vite.ssrLoadModule("/src/scene/workpiecePlacement.ts");
  const program = await compiler.defaultBlueprintProgram();
  assert.deepEqual(program.steps.map(step => step.kind), [
    "automatic_ready", "infeed_to_infrared", "abb_pick_and_dispense", "abb_inspect_camera",
    "abb_route_after_inspection", "infeed_to_infrared", "abb_pick_and_dispense", "abb_inspect_camera",
    "abb_route_after_inspection", "uv_convey_and_cure", "uv_convey_to_infrared",
    "gantry_pick_pcb", "gantry_place_finished",
  ]);
  const { scene, belt, uv, board } = createScene();
  const robot = new Group();
  scene.parent.add(robot);
  const aim = new Vector3();
  scene.robot = { group: robot, action: {
    tcp: robot, aimWorkpiece(target) { aim.copy(target); robot.position.copy(target); },
    levelWorkpieceAngles() {},
    setOpening() {}, getJointAngles() { return [0, 0, 0, 0, 0, 0]; },
  } };
  const bin = (x, z) => ({ position: new Vector3(x, .75, z), rotation: new Quaternion() });
  scene.waste = { ...bin(-.25, -.34), approachLift: .15 };
  const finished = bin(-.78, -.08);
  scene.finishedBox = new BoardTrayContents([finished]);
  scene.motion = {
    infeed: new Vector3(.4, 0, 0), pickup: new Vector3(-.35, 0, 0),
    uvEntry: new Vector3(.283, .84, .48), uvDwell: new Vector3(.12, .84, .48), uvExit: new Vector3(-.78, .84, .48),
    uvBoardYaw: Math.PI / 2,
  };
  const runner = new BlueprintRunner();
  const [reject, accept] = program.steps.flatMap((step, index) =>
    step.kind === "abb_route_after_inspection" ? [index] : []);
  assert.equal(program.steps[reject].inspectionMode, "ng");
  assert.equal(program.steps[accept].inspectionMode, "ok");
  const draw = (kind, progress, visionDecisions = {}) => {
    const index = typeof kind === "number" ? kind : program.steps.findIndex(step => step.kind === kind);
    const elapsed = program.steps.slice(0, index).reduce((total, step) => total + step.duration, 0) +
      program.steps[index].duration * progress;
    return runner.apply(scene, program, {
      mode: "debug", state: "paused", runId: 1, loop: false, speed: 1, elapsed,
      visionDecisions,
    }, undefined, elapsed * 1000);
  };
  assert.ok(draw("automatic_ready", .9).activeSignals.includes("go_shuchu=1"));
  assert.equal(belt.travel, 0);
  assert.ok(draw("infeed_to_infrared", .95).activeSignals.some(signal => signal.includes("M4.7")));
  assert.equal(belt.infrared, true);
  assert.equal(belt.opening, 0);
  assert.ok(draw("abb_pick_and_dispense", .7).activeSignals.some(signal => signal.includes("DO10_3")));
  assert.ok(draw("abb_inspect_camera", .75).activeSignals.includes("相机采图"));

  const pending = draw(reject, .8);
  assert.equal(pending.stepLabel, "等待相机判定");
  assert.ok(aim.distanceTo(scene.waste.position) > .1);
  const result = draw(reject, .5 / program.steps[reject].duration, { [reject]: "ng" });
  assert.ok(result.activeSignals.some(signal => signal.startsWith("M10.6")));
  assert.ok(!result.activeSignals.some(signal => signal.startsWith("M10.4")));
  const sent = draw(reject, 1.1 / program.steps[reject].duration, { [reject]: "ng" });
  assert.ok(sent.activeSignals.some(signal => signal.startsWith("M10.4")));
  const rejected = draw(reject, .99, { [reject]: "ng" });
  assert.ok(rejected.activeSignals.every(signal => !/^M10\.[456]/.test(signal)));
  assert.equal(rejected.goShuchu, 6);
  assert.equal(uv.travel, 0);
  assert.equal(uv.lamp, false);
  assert.ok(board.position.equals(scene.waste.position));
  assert.ok(draw(accept - 1, .75, { [reject]: "ng" }).activeSignals.includes("相机采图"));

  const decisions = { [reject]: "ng", [accept]: "ok" };
  const handoff = draw(accept, .84, decisions);
  assert.ok(handoff.activeSignals.some(signal => signal.includes("I3.6")));
  assert.ok(handoff.activeSignals.every(signal => !/^M10\.[456]/.test(signal)));
  assert.equal(handoff.goShuchu, 5);
  assert.ok(board.position.equals(scene.motion.uvDwell));
  draw("uv_convey_and_cure", .5, decisions);
  assert.ok(board.position.equals(scene.motion.uvDwell));
  assert.equal(uv.travel, 0);
  assert.equal(uv.lamp, true);
  assert.equal(uv.opening, 1);
  draw("uv_convey_to_infrared", .96, decisions);
  assert.equal(uv.lamp, false);
  assert.equal(uv.infrared, true);
  assert.equal(uv.opening, 0);
  const picked = draw("gantry_pick_pcb", .95, decisions);
  assert.equal(picked.io["Q1.7"], false);
  assert.ok(picked.activeSignals.includes("Q1.7 = 0 滑台夹爪闭合"));
  const released = draw("gantry_place_finished", .79, decisions);
  assert.equal(released.io["Q1.7"], true);
  assert.ok(released.activeSignals.includes("Q1.7 = 1 滑台夹爪释放"));
  assert.equal(draw("gantry_place_finished", .9, decisions).goShuchu, 5);
  assert.equal(draw("gantry_place_finished", 1, decisions).goShuchu, 1);
  assert.ok(board.position.equals(finished.position));
  scene.finishedBox.clear();
});
