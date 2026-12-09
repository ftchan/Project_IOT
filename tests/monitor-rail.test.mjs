import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

test("the monitor rail can be dragged past the old cap and restores its saved width", async t => {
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
  const props = { entry: "static", panelOpen: true, setPanelOpen() {}, tab: "program", frame: null, abbLive: null };
  const render = key => act(async () => root.render(createElement(Monitor, { ...props, key })));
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

  try {
    await render("initial");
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
    await render("reopened");
    assert.equal(width(), 610);
    await resize(1440);
    assert.equal(width(), 1152);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of Object.keys(globals)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else delete globalThis[key];
    }
  }
});
