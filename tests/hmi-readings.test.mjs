import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

test("HMI updates only affected controls and briefly keeps a missing register while online", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { HmiOriginalScreen } = await vite.ssrLoadModule("/src/ui/HmiOriginalScreen.tsx");
  const dom = new JSDOM("<div id='root'></div>");
  const globals = {
    window: dom.window, document: dom.window.document, ResizeObserver: class { observe() {} disconnect() {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const original = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const root = createRoot(document.getElementById("root"));
  const rendered = [];
  const renderNumberField = ({ address, text }) => {
    rendered.push(address);
    return createElement("input", { readOnly: true, value: text });
  };
  const changePage = () => {};
  const render = (registers, live = true) => act(async () => root.render(createElement(HmiOriginalScreen, {
    number: 1, readings: { registers, io: live ? {} : null }, changePage, returnPage: changePage,
    expanded: false, live, renderNumberField,
  })));
  const field = address => document.querySelector(`[data-address="${address}"] input`);

  try {
    await render({ VD3500: 1.01, VD3504: -0.01 });
    const first = field("VD3500");
    const second = field("VD3504");
    assert.equal(first.value, "1.0");
    assert.equal(second.value, "0.0");
    rendered.length = 0;
    await render({ VD3500: 1.04, VD3504: 0.02 });
    assert.deepEqual(rendered, []);
    await render({ VD3500: 1.24, VD3504: 0.02 });
    assert.deepEqual([...new Set(rendered)], ["VD3500"]);
    assert.equal(field("VD3500"), first);
    assert.equal(field("VD3504"), second);
    assert.equal(first.value, "1.2");

    await render({ VD3504: 0.02 });
    assert.equal(first.value, "1.2");
    assert.equal(first.parentElement.dataset.lastReading, "true");
    await render({ VD3500: 0, VD3504: 0.02 });
    assert.equal(first.value, "0.0");
    assert.equal(first.parentElement.dataset.lastReading, undefined);

    await render({ VD3504: 0.02 });
    await act(async () => new Promise(resolve => setTimeout(resolve, 1050)));
    assert.equal(first.value, "—");
    assert.equal(second.value, "0.0");
    await render(null, false);
    assert.equal(second.value, "—");
    await render({});
    assert.equal(second.value, "—");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("HMI retains the last PLC readings through disconnection and tab changes, then resumes live updates", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { useTelemetry } = await vite.ssrLoadModule("/src/sim/useTelemetry.ts");
  const { HmiMonitor } = await vite.ssrLoadModule("/src/ui/HmiMonitor.tsx");
  const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1:18872/" });
  let socket;
  const globals = {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    ResizeObserver: class { observe() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true,
    WebSocket: class {
      static OPEN = 1;
      readyState = 1;
      constructor() { socket = this; }
      close() { this.onclose?.(); }
    },
    fetch: async () => Response.json(null),
  };
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const root = createRoot(document.getElementById("root"));
  function Harness({ shown }) {
    const feed = useTelemetry();
    const snapshot = useSyncExternalStore(feed.subscribe, feed.getSnapshot);
    return shown && createElement(HmiMonitor, {
      io: snapshot?.plcIO ?? null, registers: snapshot?.plcRegisters ?? null,
      workcell: snapshot?.workcell ?? null, lastReadings: feed.getLastPlcReadings(), frame: null,
    });
  }
  const show = shown => act(async () => root.render(createElement(Harness, { shown })));
  const publish = (plc, registers, io = {}) => act(async () => socket.onmessage({ data: JSON.stringify({
    type: "snapshot", source: "live", frame: null, workcell: { plc, ioDebugEnabled: false },
    plcIO: io, plcRegisters: registers,
  }) }));
  const value = address => document.querySelector(`[data-address="${address}"] input`)?.value;
  const status = () => document.querySelector(".hmi-statusbar").textContent;

  try {
    await show(true);
    assert.equal(value("VD3500"), "—");
    await publish("online", { VD3500: 1.2, VD3504: 8 });
    assert.equal(value("VD3500"), "1.2");
    await show(false);
    await publish("stale", null, null);
    await show(true);
    assert.match(status(), /PLC 已断线.*显示上次读数/);
    assert.equal(value("VD3500"), "1.2");
    assert.equal(value("VD3504"), "8.0");

    await publish("online", { VD3500: 0 });
    assert.match(status(), /PLC 在线/);
    assert.equal(value("VD3500"), "0.0");
    await act(async () => socket.close());
    assert.match(status(), /PLC 已断线/);
    assert.equal(value("VD3500"), "0.0");
    assert.equal(value("VD3504"), "8.0");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of Object.keys(globals)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else delete globalThis[key];
    }
  }
});
