import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { JSDOM } from "jsdom";
import { BoxGeometry, Color, Group, Mesh, OrthographicCamera, Scene, Vector3 } from "three";
import { createServer } from "vite";

let vite, Runtime, MonitorEffects, STEPS, WORKCELL_POINTS;

before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-monitor-labels-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ Runtime } = await vite.ssrLoadModule("/src/scene/Runtime.ts"));
  ({ MonitorEffects } = await vite.ssrLoadModule("/src/scene/MonitorEffects.ts"));
  ({ STEPS } = await vite.ssrLoadModule("/src/sim/types.ts"));
  ({ WORKCELL_POINTS } = await vite.ssrLoadModule("/src/sim/workcellIo.ts"));
});

after(async () => { await vite?.close(); });

test("the shared workcell list exposes only the configured machine points", () => {
  assert.deepEqual(WORKCELL_POINTS.map(point => point.address).sort(), [
    "I0.0", "M4.4", "M4.7", "I3.6", "Q1.5", "Q1.7", "Q8.4", "Q8.6", "Q8.7",
    "VD702", "VD706", "VD802", "VD806", "DO10_3", "DO10_4", "M10.0", "M10.4", "M10.5", "M10.6", "M10.7",
  ].sort());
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

test("switching themes changes the workcell surface, grid and trajectory and restores the light palette", async t => {
  const css = await Promise.all(["endfield", "styles"].map(name =>
    readFile(new URL(`../src/${name}.css`, import.meta.url), "utf8")));
  const { window } = new JSDOM(`<style>${css.join("\n")}</style><div class="world"></div>`);
  t.after(() => window.close());
  const world = window.document.querySelector(".world");
  function palette(dark) {
    window.document.documentElement.classList.toggle("dark", dark);
    const style = window.getComputedStyle(world);
    return ["background", "floor", "grid", "trajectory"].map(key => {
      // JSDOM leaves var() references in computed custom properties.
      const value = style.getPropertyValue("--iot-scene-" + key).trim();
      const color = value.replace(/^var\((--[\w-]+)\)$/, (_, name) => style.getPropertyValue(name));
      return new Color(color);
    });
  }
  const light = palette(false);
  const dark = palette(true);
  assert.ok(dark[0].getHSL({}).l < light[0].getHSL({}).l);
  assert.ok(dark[1].getHSL({}).l < light[1].getHSL({}).l);
  assert.ok(dark.every((color, index) => !color.equals(light[index])));
  assert.deepEqual(palette(false), light);
});

test("monitor and replay render the same Three.js contours at the table origin", t => {
  const { runtime, effects } = monitor(t);
  const table = new Group();
  table.position.set(1.2, .3, -.9);
  const device = new Mesh(new BoxGeometry());
  t.after(() => { device.geometry.dispose(); device.material.dispose(); });
  Object.assign(runtime, {
    position: new Vector3(),
    sceneObjects: new Map([
      ["table", { asset: { kind: "table" }, group: table, visual: table }],
      ["belt", { asset: { kind: "belt" }, group: device, visual: device }],
    ]),
    updateCameraProjection() {},
  });
  for (const framing of ["monitor", "trace"]) {
    runtime.framing = framing;
    runtime.updateMonitorLayout();
    assert.equal(effects.floor.visible, true);
    assert.equal(effects.floor.material.isShaderMaterial, true);
    assert.equal(effects.floor.position.x, table.position.x);
    assert.equal(effects.floor.position.z, table.position.z);
    assert.ok(effects.floor.material.uniforms.uShift.value.equals(table.position));
  }
  device.visible = false;
  runtime.updateMonitorLayout();
  assert.equal(effects.floor.visible, false);
});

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

test("monitor drag updates framing immediately but reallocates the drawing buffer only after settling", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previous = { window: globalThis.window, devicePixelRatio: globalThis.devicePixelRatio };
  Object.assign(globalThis, { window: globalThis, devicePixelRatio: 1 });
  t.after(() => Object.assign(globalThis, previous));
  const buffers = [], projections = [];
  const host = { clientWidth: 800, clientHeight: 600, getBoundingClientRect: () => ({}) };
  const runtime = Object.assign(Object.create(Runtime.prototype), {
    host, framing: "monitor", viewportSize: new Vector3(),
    renderer: {
      domElement: { width: 800, height: 600 }, getPixelRatio: () => 1,
      setDrawingBufferSize: (...size) => buffers.push(size),
    },
    invalidate() {}, updateCameraProjection() { projections.push(this.viewportSize.x); },
  });
  for (const width of [850, 900, 1000]) {
    host.clientWidth = width;
    runtime.resize(true);
    t.mock.timers.tick(60);
  }
  assert.deepEqual(projections, [850, 900, 1000]);
  assert.deepEqual(buffers, []);
  t.mock.timers.tick(60);
  assert.deepEqual(buffers, [[1000, 600, 1]]);
});
