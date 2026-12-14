import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

async function mountDataset(t, data) {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { window } = new JSDOM("<main></main>", { pretendToBeVisual: true });
  const { document } = window;
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const requests = [];
  const bodies = [];
  const globals = {
    window, document, IS_REACT_ACT_ENVIRONMENT: true,
    DocumentFragment: window.DocumentFragment,
    HTMLElement: window.HTMLElement, HTMLFormElement: window.HTMLFormElement, HTMLInputElement: window.HTMLInputElement,
    Node: window.Node, NodeFilter: window.NodeFilter, Element: window.Element, CustomEvent: window.CustomEvent,
    MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window),
    fetch: async (url, init = {}) => {
      requests.push([url, init.method]);
      if (url.endsWith("/train")) bodies.push(JSON.parse(init.body));
      if (url.endsWith("/replay")) return Response.json({ checks: [] });
      return Response.json(url.endsWith("/predict") ? { width: 640, height: 480, marks: {} } : data);
    },
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const { default: DatasetPage } = await vite.ssrLoadModule("/src/annotation/DatasetPage.tsx");
  const root = createRoot(document.querySelector("main"));
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
    for (const key of Object.keys(globals)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]);
      else delete globalThis[key];
    }
  });

  const find = selector => document.querySelector(selector);
  const render = (sharing, experiment = false) => act(() => root.render(createElement(DatasetPage, {
    data: { ...data, sharing }, experiment, update() {}, open() {},
  })));
  return { window, document, find, render, requests, bodies };
}

test("training history switches trial and deployment versions and explains Git sharing", async t => {
  const history = [3, 2, 1].map(version => ({
    version, created: "2026-12-12T10:00:00Z", training: 5, validation: 2,
    boards: 2, capacitors: 3, stale: version === 1,
  }));
  const data = { samples: [], active: 3, model: { ...history[0], results: [] }, history };
  const { window, document, find, render, requests } = await mountDataset(t, data);
  await render({ enabled: true, error: null });
  assert.match(find(".ld-sharing").textContent, /shared\/vision-training\/.*提交并推送/);
  const choose = async index => {
    await act(() => find(".ld-history-button").click());
    const records = document.querySelectorAll(".ld-record");
    assert.equal(records.length, 3);
    assert.match(records[0].textContent, /已启用/);
    await act(() => records[index].click());
    assert.equal(find(".ld-history").open, false);
  };
  const deploy = () => [...document.querySelectorAll(".ld-deploy button")].find(b => b.textContent === "应用到工作站");
  await choose(2);
  assert.equal(deploy().disabled, true);
  assert.match(find(".ld-metrics").textContent, /电容定位3 \/ 4/);
  const file = find(".ld-deploy input");
  Object.defineProperty(file, "files", { value: [new File(["trial"], "trial.jpg")] });
  await act(async () => file.dispatchEvent(new window.Event("change", { bubbles: true })));
  assert.deepEqual(requests, [["/api/v1/annotations/models/1/predict", "POST"]]);
  await act(() => find(".ld-deploy dialog button").click());
  await choose(1);
  assert.equal(deploy().disabled, false);
  await act(async () => deploy().click());
  assert.deepEqual(requests.at(-1), ["/api/v1/annotations/active?version=2", "PUT"]);

  await render({ enabled: true, error: "共享目录无写入权限" });
  assert.match(find('[role="alert"]').textContent, /共享目录无写入权限/);
  await render({ enabled: false, error: null });
  assert.match(find(".ld-sharing").textContent, /仅保存在工作站主机/);
  await render({ enabled: true, custom: true, error: null });
  assert.match(find(".ld-sharing").textContent, /自定义目录/);
  assert.doesNotMatch(find(".ld-sharing").textContent, /shared\/vision-training/);
});

test("experiments preserve a manual split and compare against the selected baseline", async t => {
  const samples = ["a", "b", "c"].map((id, i) => ({
    id, name: id, revision: 1, width: 640, height: 480, split: i === 2 ? "validation" : "train",
  }));
  const options = { brightness: 0, contrast: 20, blur: 0, maxFeatures: 300, threshold: 40, margin: 1 };
  const selection = [["c", 1, "train"], ["a", 1, "validation"]];
  const history = [3, 2, 1].map(version => ({
    version, training: 1, validation: 1, experiment: { options, selection, used: ["c"], bytes: 512 },
  }));
  history[1].experiment.selection = [["a", 1, "train"], ["b", 1, "validation"]];
  const data = { samples, history, model: history[0], active: null };
  const { window, document, find, render, bodies } = await mountDataset(t, data);
  await render({ enabled: false }, true);
  const click = selector => act(async () => find(selector).click());
  await click(".lx-tile:nth-child(3) button:first-child");
  assert.equal(find(".lx-flow .primary").disabled, true);
  await click(".lx-tile:nth-child(2) button:last-child");
  await click(".lx-tile:nth-child(1) button:nth-child(2)");
  await click(".lx-flow .primary");
  await click(".lx-flow .primary");
  assert.deepEqual(bodies[0], { selection, options });
  const menu = async name => {
    const trigger = find(`[role="combobox"][aria-label="${name}"]`);
    await act(async () => trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    return document.querySelectorAll('[role="option"]');
  };
  const versions = await menu("查看版本");
  assert.equal(versions.length, 3);
  await act(async () => versions[2].click());
  const others = await menu("同组对照");
  assert.equal(others.length, 2);
  assert.match(others[1].textContent, /版本 3/);
  await act(async () => others[1].click());
  await click(".lx-flow .lens-button");
  data.model = { ...history[0], version: 4 };
  history.unshift(data.model);
  await click(".lx-flow .primary");
  assert.deepEqual(bodies[1], { selection, options: { ...options, maxFeatures: 2000 } });
  assert.match(find('[aria-label="同组对照"]').textContent, /版本 1/);
});
