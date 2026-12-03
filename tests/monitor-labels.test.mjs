import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { JSDOM } from "jsdom";
import { BufferGeometry, Float32BufferAttribute, Group, OrthographicCamera, Scene, Vector3 } from "three";
import { createServer } from "vite";

let vite, Runtime, MonitorEffects, STEPS, readPlcSelectedMode;

before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-monitor-labels-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ Runtime } = await vite.ssrLoadModule("/src/scene/Runtime.ts"));
  ({ MonitorEffects } = await vite.ssrLoadModule("/src/scene/MonitorEffects.ts"));
  ({ STEPS } = await vite.ssrLoadModule("/src/sim/types.ts"));
  ({ readPlcSelectedMode } = await vite.ssrLoadModule("/src/sim/workcellIo.ts"));
});

after(async () => { await vite?.close(); });

test("the product monitor follows both levels of the physical PLC selector", () => {
  assert.equal(readPlcSelectedMode({ "I0.1": 0, "M0.1": 1 }), "manual");
  assert.equal(readPlcSelectedMode({ "I0.1": true, "M0.0": 1 }), "auto");
  assert.equal(readPlcSelectedMode({ "I0.1": 1 }), "auto");
  assert.equal(readPlcSelectedMode({ "I0.1": false }), "manual");
  assert.equal(readPlcSelectedMode({ "M0.1": 1 }), "auto");
  assert.equal(readPlcSelectedMode(null), "unknown");
});

test("the monitor displays only TCP samples inside the selected job", () => {
  const geometry = new BufferGeometry();
  const samples = new Float32BufferAttribute(30, 3);
  geometry.setAttribute("position", samples);
  let abb = { tcpM: [.1, 1, 0], tcpValid: true, observedAtMs: 999 };
  const runtime = Object.assign(Object.create(Runtime.prototype), {
    handlers: { readAbbLive: () => abb }, layoutGeneration: 0, path: { geometry },
    lastPoint: new Vector3(), position: new Vector3(), tracePositions: samples.array,
    visiblePath: false, invalidate() {},
  });
  const first = { cycleId: "first", startedAtMs: 1000, running: true };
  runtime.updateMonitorJobTrace(first);
  assert.equal(geometry.drawRange.count, 0);
  abb = { ...abb, tcpM: [.2, 1, 0], observedAtMs: 1100 };
  runtime.updateMonitorJobTrace(first);
  runtime.updateMonitorJobTrace(first);
  assert.equal(geometry.drawRange.count, 1);
  abb = { ...abb, tcpM: [.3, 1, 0], observedAtMs: 1200 };
  runtime.updateMonitorJobTrace({ ...first, running: false });
  assert.equal(geometry.drawRange.count, 1);
  runtime.updateMonitorJobTrace({ cycleId: "second", startedAtMs: 1500, running: true });
  assert.equal(geometry.drawRange.count, 0);
  geometry.dispose();
});

function monitor(t) {
  const dom = new JSDOM("<main></main>");
  const documentBefore = globalThis.document;
  const matchMediaBefore = globalThis.matchMedia;
  Object.assign(globalThis, { document: dom.window.document, matchMedia: () => ({ matches: true }) });
  const host = document.querySelector("main");
  const effects = new MonitorEffects(host, new Scene());
  t.after(() => {
    effects.dispose();
    dom.window.close();
    Object.assign(globalThis, { document: documentBefore, matchMedia: matchMediaBefore });
  });
  effects.resize(1000, 680, 1000, 680, 900, 40);
  Object.defineProperties(host.querySelector(".scene-marker"), {
    offsetWidth: { value: 150 }, offsetHeight: { value: 30 },
  });
  const camera = new OrthographicCamera(-3, 3, 2, -2, 0.1, 20);
  camera.position.z = 8;
  const devices = new Map(["pcb", "belt", "glue", "camera", "uv", "gantry"].map((kind, index) => {
    const group = new Group();
    group.position.x = index / 4;
    return [kind, { group }];
  }));
  const runtime = Object.assign(Object.create(Runtime.prototype), {
    framing: "monitor", monitorEffects: effects, highlightedStage: null, last: null,
    hudPosition: new Vector3(), hudHighlightPosition: new Vector3(), device: kind => devices.get(kind),
    invalidate() { this.dirty = true; },
  });
  function visibleLabels() {
    effects.update(camera);
    return Array.from(host.querySelectorAll(".scene-label"))
      .filter(label => label.style.visibility === "visible").map(label => label.textContent);
  }
  return { runtime, effects, devices, visibleLabels };
}

test("a live job shows one current label and a hover changes only the halo", t => {
  const { runtime, effects, devices, visibleLabels } = monitor(t);
  assert.deepEqual(visibleLabels(), []);

  runtime.last = { source: "live", stageIndex: 0, elapsed: 1 };
  runtime.updateMonitorStage();
  assert.deepEqual(visibleLabels(), [STEPS[0].label]);
  runtime.highlightStage(4);
  assert.deepEqual(visibleLabels(), [STEPS[0].label]);
  assert.equal(runtime.dirty, true);
  assert.equal(effects.stageHalo.position.x, devices.get("gantry").group.position.x);

  runtime.last = { source: "live", stageIndex: 2, elapsed: 18 };
  runtime.updateMonitorStage();
  assert.deepEqual(visibleLabels(), [STEPS[2].label]);
  runtime.highlightStage(null);
  assert.equal(effects.stageHalo.position.x, devices.get("camera").group.position.x);

  runtime.last = null;
  runtime.updateMonitorStage();
  assert.deepEqual(visibleLabels(), []);
  assert.equal(effects.stageHalo.visible, false);
});

test("rehearsal labels follow a running or paused step and clear when the job ends", t => {
  const { runtime, visibleLabels } = monitor(t);
  let state = "waiting";
  Object.assign(runtime, {
    showingIoDebug: true, blueprintActive: true,
    last: { source: "live", stageIndex: 0, elapsed: 1 },
    blueprintRunner: { getTelemetry: () => ({ state, stageIndex: 3, elapsed: 23 }) },
  });
  for (const [next, expected] of [
    ["waiting", []], ["running", [STEPS[3].label]], ["paused", [STEPS[3].label]], ["completed", []],
  ]) {
    state = next;
    runtime.updateMonitorStage();
    assert.deepEqual(visibleLabels(), expected, next);
  }
});

test("a PLC-only workpiece shows its live step until the work session ends", t => {
  const { runtime, visibleLabels } = monitor(t);
  runtime.monitorWorkcell = { liveRunning: true, liveStage: "inspect", liveElapsed: 12 };
  runtime.updateMonitorStage();
  assert.deepEqual(visibleLabels(), [STEPS[2].label]);

  runtime.monitorWorkcell = { liveRunning: false, liveStage: null, liveElapsed: null };
  runtime.updateMonitorStage();
  assert.deepEqual(visibleLabels(), []);
});
