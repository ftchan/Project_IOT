import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import * as Blockly from "blockly";
import { Group, Quaternion, Vector3 } from "three";
import { createServer } from "vite";

let vite, BlueprintRunner, infeedRuns, readInfeedSignals, compiler, validateWorkPlan;

before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-conveyor-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ BlueprintRunner } = await vite.ssrLoadModule("/src/scene/BlueprintChoreography.ts"));
  ({ infeedRuns, readInfeedSignals } = await vite.ssrLoadModule("/src/sim/conveyorFeedback.ts"));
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

test("either PLC arrival bit stops ordinary infeed regardless of the physical sensor inputs", () => {
  const points = [{ address: "Q8.6", action: "infeed-belt", plcValue: true, active: true },
    { address: "I2.2", action: "infeed-sensor", active: true },
    { address: "I1.7", action: "uv-sensor", active: false }];
  for (const [infeed, uv, expected] of [[0, 0, true], [1, 0, false], [0, 1, false], [1, 1, false]]) {
    const { requested, infeedArrived, uvArrived } = readInfeedSignals({ "Q8.6": 1, "M4.7": infeed, "M4.4": uv }, points, false);
    assert.equal(infeedRuns(requested, infeedArrived, uvArrived), expected);
  }
  assert.deepEqual(readInfeedSignals({ "Q8.6": 0, "M4.4": 1 }, points, true),
    { requested: true, infeedArrived: true, uvArrived: false });
  assert.equal(readInfeedSignals({ "Q8.6": 0 }, points, false).requested, false);
  assert.equal(readInfeedSignals({ "Q8.6": 1 }, undefined, false).requested, true);
});

test("live Blockly freezes infeed travel for either arrival and resumes without advancing skipped travel", () => {
  const { scene, belt, board } = createScene();
  const runner = new BlueprintRunner();
  const program = { version: 1, loop: false, steps: [{ kind: "infeed_to_infrared", duration: 0.2 }] };
  function render(now, requested, infeedArrived = false, uvArrived = false) {
    runner.apply(scene, program, {
      mode: "plc", state: "running", runId: 1, loop: false, speed: 1, stepIndex: 0, elapsed: Math.min(now / 1000, 0.2),
    }, undefined, now, undefined, { requested, infeedArrived, uvArrived });
  }

  render(0, true);
  render(40, true);
  const running = belt.travel;
  const runningPosition = board.position.clone();
  assert.ok(running < 0);
  render(80, true, false, true);
  render(400, true, false, true);
  assert.equal(belt.travel, running);
  assert.equal(belt.opening, 0);
  assert.ok(board.position.equals(runningPosition));

  render(440, true);
  assert.ok(Math.abs(belt.travel - running + 0.18 * 0.04) < 1e-9);
  const resumed = belt.travel;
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
});

test("Blockly debug keeps ordinary infeed stopped until both simulated arrival bits clear", () => {
  const { scene, belt, uv, board } = createScene();
  const runner = new BlueprintRunner();
  const program = { version: 1, loop: false, steps: [
    { kind: "set_infeed_belt", active: true },
    { kind: "set_uv_belt", active: true },
    { kind: "set_uv_sensor", active: true },
    { kind: "delay" },
    { kind: "plc_set_output", address: "M4.7", active: true },
    { kind: "set_uv_sensor", active: false },
    { kind: "delay" },
    { kind: "set_infeed_sensor", active: false },
  ].map(step => ({ duration: 0.5, ...step })) };
  function render(elapsed) {
    runner.apply(scene, program, { mode: "debug", state: "running", runId: 1, loop: false, speed: 1, elapsed },
      undefined, elapsed * 1000);
  }

  render(1);
  const running = belt.travel;
  const runningPosition = board.position.clone();
  const uvTravel = uv.travel;
  render(1.75);
  assert.equal(belt.travel, running);
  assert.equal(belt.opening, 0);
  assert.ok(board.position.equals(runningPosition));
  assert.notEqual(uv.travel, uvTravel);
  render(3.25);
  assert.equal(belt.travel, running);
  assert.equal(belt.opening, 0);
  assert.equal(belt.infrared, true);
  render(3.75);
  assert.ok(belt.travel < running);
  assert.ok(belt.opening > 0);
});

test("Blockly presets use physical sensors and preserve the mapped interlock feedback", () => {
  const ws = new Blockly.Workspace();
  try {
    Blockly.serialization.workspaces.load(compiler.createDefaultWorkspaceState(), ws);
    const ordinary = ws.getBlockById("step-infeed");
    const uv = ws.getBlockById("step-uv-sensor");
    assert.equal(ordinary.getFieldValue("IN"), "I2.2");
    assert.equal(uv.getFieldValue("IN"), "I1.7");
    ordinary.setFieldValue("M4.7", "IN");
    uv.setFieldValue("M4.4", "IN");
    const wait = ws.newBlock("plc_wait_input");
    wait.setFieldValue("I2.2", "ADDR");
    compiler.updateConveyorBlocks(ws);
    assert.equal(ordinary.getFieldValue("IN"), "I2.2");
    assert.equal(uv.getFieldValue("IN"), "I1.7");
    assert.equal(wait.getFieldValue("ADDR"), "I2.2");
    const { program, workPlan } = compiler.compileWorkspace(ws, Blockly.serialization.workspaces.save(ws));
    assert.equal(program.steps.find(step => step.kind === "infeed_to_infrared").inputAddress, "I2.2");
    assert.equal(program.steps.find(step => step.kind === "uv_convey_to_infrared").inputAddress, "I1.7");
    assert.equal(workPlan.find(step => step.stage === "infeed").input, "I2.2");
    assert.equal(workPlan.find(step => step.stage === "gantry").input, "I1.7");
    assert.deepEqual(validateWorkPlan(workPlan), workPlan);
  } finally {
    ws.dispose();
  }
});

test("Blockly compiles only the flow connected to the enabled PLC startup block", () => {
  const ws = new Blockly.Workspace();
  try {
    Blockly.serialization.workspaces.load(compiler.createDefaultWorkspaceState(), ws);
    const start = ws.getBlockById("start-main");
    assert.match(start.toString(), /I0\.2 从 0 变 1/);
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
  const { scene, belt } = createScene();
  const runner = new BlueprintRunner();
  const program = { version: 1, loop: false, steps: [
    { kind: "set_infeed_belt", active: true, duration: 1 },
  ] };
  const run = { mode: "debug", state: "waiting", runId: 1, loop: false, speed: 1, elapsed: 0 };
  assert.equal(runner.apply(scene, program, run, undefined, 1000), null);
  assert.equal(belt.opening, 0);
  assert.equal(belt.travel, 0);
  const active = runner.apply(scene, program, { ...run, state: "running", elapsed: 0.5 }, undefined, 1100);
  assert.equal(active.state, "running");
  assert.ok(belt.opening > 0);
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
    beltYaw: 0,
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
  assert.ok(draw("infeed_to_infrared", .95).activeSignals.some(signal => signal.includes("I2.2")));
  assert.equal(belt.infrared, true);
  assert.equal(belt.opening, 0);
  assert.ok(draw("abb_pick_and_dispense", .7).activeSignals.some(signal => signal.includes("DO10_3")));
  assert.ok(draw("abb_inspect_camera", .75).activeSignals.includes("相机采图"));

  const pending = draw(reject, .8);
  assert.equal(pending.stepLabel, "等待相机判定");
  assert.ok(aim.distanceTo(scene.waste.position) > .1);
  const rejected = draw(reject, .99, { [reject]: "ng" });
  assert.ok(rejected.activeSignals.some(signal => signal.startsWith("M10.6")));
  assert.equal(rejected.goShuchu, 6);
  assert.equal(uv.travel, 0);
  assert.equal(uv.lamp, false);
  assert.ok(board.position.equals(scene.waste.position));
  assert.ok(draw(accept - 1, .75, { [reject]: "ng" }).activeSignals.includes("相机采图"));

  const decisions = { [reject]: "ng", [accept]: "ok" };
  const handoff = draw(accept, .72, decisions);
  assert.ok(handoff.activeSignals.some(signal => signal.includes("I3.6")));
  assert.ok(handoff.activeSignals.some(signal => signal.startsWith("M10.5")));
  assert.notEqual(handoff.goShuchu, 5);
  assert.ok(board.position.equals(scene.motion.uvDwell));
  draw("uv_convey_and_cure", .5, decisions);
  assert.ok(board.position.equals(scene.motion.uvDwell));
  assert.equal(uv.travel, 0);
  assert.equal(uv.lamp, true);
  assert.equal(uv.opening, 0);
  draw("uv_convey_to_infrared", .96, decisions);
  assert.equal(uv.lamp, false);
  assert.equal(uv.infrared, true);
  assert.ok(draw("gantry_pick_pcb", .95, decisions).activeSignals.some(signal => signal.includes("M4.1")));
  assert.equal(draw("gantry_place_finished", 1, decisions).goShuchu, 5);
  assert.ok(board.position.equals(finished.position));
  scene.finishedBox.clear();
});
