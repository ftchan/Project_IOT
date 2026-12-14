import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

async function mountMonitor(t, props) {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { Monitor } = await vite.ssrLoadModule("/src/ui/Monitor.tsx");
  const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1:18872/", pretendToBeVisual: true });
  const { window } = dom;
  window.innerWidth = 1440;
  window.HTMLElement.prototype.scrollTo = () => {};
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const globals = {
    window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  };
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const root = createRoot(window.document.getElementById("root"));
  const render = changes => act(async () => root.render(createElement(Monitor, {
    entry: "static", panelOpen: true, setPanelOpen() {}, tab: "program", frame: null, abbLive: null,
    ...props, ...changes,
  })));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of Object.keys(globals)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else delete globalThis[key];
    }
  });
  return { window, render };
}

test("the monitor panel toggle stays accessible when its rail is collapsed", async t => {
  let open = true;
  const { window, render } = await mountMonitor(t, { setPanelOpen(value) { open = value; } });
  await render({});
  const button = window.document.querySelector('button[aria-controls="monitor-rail"]');
  const rail = window.document.getElementById("monitor-rail");
  assert.equal(rail.contains(button), false);
  button.focus();
  for (const next of [false, true]) {
    await act(async () => button.click());
    assert.equal(open, next);
    await render({ panelOpen: open });
    assert.equal(window.document.activeElement, button);
    assert.equal(button.getAttribute("aria-expanded"), String(next));
    assert.equal(button.getAttribute("aria-label"), next ? "收起面板" : "展开面板");
    assert.equal(rail.dataset.collapsed, String(!next));
  }
});

test("the monitor rail can be dragged past the old cap and restores its saved width", async t => {
  const { window, render } = await mountMonitor(t);
  const rail = () => window.document.getElementById("monitor-rail");
  const handle = () => rail().querySelector("[role='separator']");
  const width = () => Number(handle().getAttribute("aria-valuenow"));
  const drag = (type, clientX) => {
    const event = new window.MouseEvent(type, { clientX, button: 0, bubbles: true });
    Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
    return act(async () => handle().dispatchEvent(event));
  };
  const resize = nextWidth => act(async () => {
    window.innerWidth = nextWidth;
    window.dispatchEvent(new window.Event("resize"));
  });

  await render({ key: "initial" });
  assert.equal(width(), 480);
  assert.equal(Number(handle().getAttribute("aria-valuemax")), 1152);
  handle().setPointerCapture = () => {};
  await drag("pointerdown", 940);
  await drag("pointermove", 420);
  assert.equal(width(), 1000);
  assert.equal(rail().style.getPropertyValue("--monitor-width"), "1000px");
  await drag("pointermove", 10);
  await drag("lostpointercapture", 10);
  assert.equal(width(), 1152);
  assert.equal(window.localStorage.getItem("iot.monitor.panel-width"), "1152");

  await resize(850);
  assert.equal(width(), 610);
  await render({ key: "reopened" });
  assert.equal(width(), 610);
  await resize(1440);
  assert.equal(width(), 1152);
});

test("adding and resetting PCBs are available only in the live manual monitor", async t => {
  let added = 0;
  let resets = 0;
  const { window, render } = await mountMonitor(t, {
    mode: "following", onAddPcb: () => ++added === 1, onResetPcbs: () => resets++,
  });
  const button = label => [...window.document.querySelectorAll(".viewport-tools button")]
    .find(item => item.textContent.trim() === label);

  await render({ workcell: { liveMode: "manual" } });
  const toolbar = window.document.querySelector(".viewport-tools");
  assert.deepEqual([...toolbar.querySelectorAll("button")].map(item => item.textContent.trim()),
    ["TCP 轨迹", "复位视角", "新增 PCB", "复位 PCB"]);
  for (const label of ["复位视角", "新增 PCB", "复位 PCB"]) {
    assert.equal(button(label).parentElement, toolbar);
  }
  await act(async () => button("新增 PCB").click());
  assert.equal(added, 1);
  await act(async () => button("新增 PCB").click());
  assert.equal(window.document.querySelector(".viewport-tool-status").textContent, "进料带无空位");
  await act(async () => button("复位 PCB").click());
  assert.equal(resets, 1);
  assert.equal(window.document.querySelector(".viewport-tool-status"), null);
  await render({ workcell: { liveMode: "auto" } });
  assert.equal(button("新增 PCB"), undefined);
  assert.equal(button("复位 PCB"), undefined);
  await render({ mode: "paused", workcell: { liveMode: "manual" } });
  assert.equal(button("新增 PCB"), undefined);
  assert.equal(button("复位 PCB"), undefined);
  await render({
    tab: "production", frame: { source: "simulation", stageIndex: 0, elapsed: 1, abb: { joints: [0, 0, 0, 0, 0, 0] } },
    workcell: { liveMode: "manual", liveRunning: true },
  });
  assert.equal(button("新增 PCB"), undefined);
  assert.equal(button("复位 PCB"), undefined);
});

test("production overview keeps stage focus, axis readings and active I/O together", async t => {
  let focused;
  const { window, render } = await mountMonitor(t, {
    tab: "production", mode: "following",
    workcell: { abb: "online", plc: "online", liveMode: "auto", liveRunning: true, liveStage: "inspect", liveElapsed: 67.58 },
    abbLive: { joints: [124, 19, 30, 35, 26, -204.5], goShuchu: 4, io: { DO10_3: 0, DO10_4: 0 } },
    plcIO: { "M10.7": 1, "Q1.5": 1, "Q8.6": 0 },
    plcRegisters: { VD702: 418, VD706: 0, VD802: 120, VD806: -12.5 },
    onStageFocus(index) { focused = index; },
  });
  await render({});
  const rail = window.document.getElementById("monitor-rail");
  const overview = rail.querySelector("#product-panel-overview");
  assert.equal(rail.querySelector(".production-time").textContent, "01:07.6");
  assert.equal(overview.querySelectorAll(".joint-angle").length, 6);
  assert.equal(overview.querySelectorAll(".joint-angle")[5].textContent, "-204.5°");
  assert.deepEqual([...overview.querySelectorAll(".status-matrix-cell dd strong")].map(el => el.textContent), ["418 mm", "120 mm"]);
  assert.deepEqual([...overview.querySelectorAll(".status-matrix-cell dd span")].map(el => el.textContent), ["0 mm/s", "-12.5 mm/s"]);
  assert.equal(rail.querySelectorAll(".io-digest-tag").length, 3);
  assert.equal(rail.querySelector("#product-tab-robot-io em").textContent, "1/3");
  assert.equal(rail.querySelector("#product-tab-plc-io em").textContent, "2/7");
  await act(async () => overview.querySelector('[aria-current="step"] button').click());
  assert.equal(focused, 2);
  await render({ plcIO: null });
  assert.equal(overview.querySelector("#gantry-axes-heading"), null);
  assert.equal(overview.querySelectorAll(".joint-angle").length, 6);
});

test("product navigation precedes the changing panel in keyboard order", async t => {
  const { window, render } = await mountMonitor(t, { tab: "production", mode: "following" });
  await render({});
  const product = window.document.querySelector(".monitor-production");
  const tabs = product.querySelector('[role="tablist"]');
  const checkTab = name => {
    const panel = product.querySelector('[role="tabpanel"]');
    const selected = tabs.querySelector('[aria-selected="true"]');
    assert.equal(product.querySelector('[role="tablist"]'), tabs);
    assert.equal(tabs.previousElementSibling.className, "production-hero");
    assert.equal(tabs.nextElementSibling, panel);
    assert.equal(panel.id, `product-panel-${name}`);
    assert.equal(selected.getAttribute("aria-controls"), panel.id);
    assert.equal(panel.getAttribute("aria-labelledby"), selected.id);
    return selected;
  };
  checkTab("overview");
  await act(async () => tabs.querySelector("#product-tab-plc-io").click());
  const plcTab = checkTab("plc-io");
  const press = (tab, key) => act(async () => {
    tab.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
  });
  await press(plcTab, "ArrowLeft");
  const robotTab = checkTab("robot-io");
  assert.equal(window.document.activeElement, robotTab);
  await press(robotTab, "Home");
  assert.equal(window.document.activeElement, checkTab("overview"));
});
