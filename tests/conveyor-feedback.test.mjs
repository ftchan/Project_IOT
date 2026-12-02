import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import * as Blockly from "blockly";
import { Group } from "three";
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
    travel: 0, opening: 0, infrared: false, infraredStopX: -0.35,
    setTravel(value) { this.travel = value; },
    setGuideOpening(value) { this.opening = value; },
    setInfrared(value) { this.infrared = value; },
    setDirection() {},
    setActive() {},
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

test("Blockly presets and legacy conveyor blocks compile to the new PLC arrival addresses", () => {
  const ws = new Blockly.Workspace();
  try {
    Blockly.serialization.workspaces.load(compiler.createDefaultWorkspaceState(), ws);
    const ordinary = ws.getBlockById("step-infeed");
    const uv = ws.getBlockById("step-uv-sensor");
    assert.equal(ordinary.getFieldValue("IN"), "M4.7");
    assert.equal(uv.getFieldValue("IN"), "M4.4");
    ordinary.setFieldValue("I2.2", "IN");
    uv.setFieldValue("I1.7", "IN");
    const wait = ws.newBlock("plc_wait_input");
    wait.setFieldValue("I2.2", "ADDR");
    compiler.updateConveyorBlocks(ws);
    assert.equal(ordinary.getFieldValue("IN"), "M4.7");
    assert.equal(uv.getFieldValue("IN"), "M4.4");
    assert.equal(wait.getFieldValue("ADDR"), "I2.2");
    const { program, workPlan } = compiler.compileWorkspace(ws, Blockly.serialization.workspaces.save(ws));
    assert.equal(program.steps.find(step => step.kind === "infeed_to_infrared").inputAddress, "M4.7");
    assert.equal(program.steps.find(step => step.kind === "uv_convey_to_infrared").inputAddress, "M4.4");
    assert.equal(workPlan.find(step => step.stage === "infeed").input, "M4.7");
    assert.equal(workPlan.find(step => step.stage === "gantry").input, "M4.4");
    assert.deepEqual(validateWorkPlan(workPlan), workPlan);
  } finally {
    ws.dispose();
  }
});
