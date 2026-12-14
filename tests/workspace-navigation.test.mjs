import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

test("the header groups workspace tools and theme switching, keeping the assistant linked to its workspace", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const dom = new JSDOM("<main></main>", { url: "http://localhost/", pretendToBeVisual: true });
  const { window } = dom;
  const globals = {
    window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
    CustomEvent: window.CustomEvent, MutationObserver: window.MutationObserver, NodeFilter: window.NodeFilter,
    HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Node: window.Node,
    Element: window.Element, getComputedStyle: window.getComputedStyle.bind(window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  };
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const root = createRoot(window.document.querySelector("main"));
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
    for (const key of Object.keys(globals)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else delete globalThis[key];
    }
  });
  const { Tabs } = await vite.ssrLoadModule("/src/components/ui/tabs.tsx");
  const { Header } = await vite.ssrLoadModule("/src/ui/common.tsx");
  for (const [workspace, lan] of [["monitor", false], ["developer", false], ["monitor", true]]) {
    const header = createElement(Header, { workspace, connection: "online", workcell: null, assistantLink: {lan, connected:false} });
    await act(() => root.render(createElement(Tabs, { value: workspace }, header)));
    const bar = window.document.querySelector("header");
    assert.equal(bar.querySelector(".brand").textContent.trim(), "慧眼涂芯 · PCBA 数字孪生系统");
    assert.doesNotMatch(bar.textContent, /cell-01/i);
    assert.equal(bar.querySelector('select, [role="combobox"]'), null);
    assert.deepEqual([...bar.querySelectorAll('[role="tab"]')].map(tab => tab.textContent.trim()),
      ["全景监控", "轨迹点云", "场景编辑", "作业蓝图", "后端通信"]);
    const trigger = bar.querySelector('button[aria-haspopup="menu"]');
    assert.equal(trigger.textContent.trim(), "工具");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(bar.querySelector("a"), null);
    await act(() => {
      trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const menu = window.document.querySelector('[role="menu"]');
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    const groups = [...menu.querySelectorAll('[role="group"]')];
    assert.deepEqual(groups.map(group => window.document.getElementById(group.getAttribute("aria-labelledby")).textContent),
      ["智能工具", "外观设置"]);
    const lab = groups[0].querySelector('a[href="#developer"]');
    assert.equal(lab.textContent.trim(), "AI 实验室");
    assert.equal(lab.getAttribute("aria-current"), workspace === "developer" ? "page" : null);
    assert.equal(lab.hasAttribute("target"), false);
    const report = groups[0].querySelector('a[href^="#xiaozhi?"]');
    assert.equal(report.getAttribute("href"), lan ? "#xiaozhi?lan"
      : "#xiaozhi?workspace=" + window.sessionStorage.getItem("iot.assistant.workspace"));
    assert.equal(report.textContent.trim(), "小智 AI 工业智能体");
    const annotate = groups[0].querySelector('a[href="#annotate"]');
    assert.equal(annotate.textContent.trim(), "小智 AI 视觉标注");
    const knowledge = groups[0].querySelector('a[href="#knowledge"]');
    assert.equal(knowledge.textContent.trim(), "小智 AI 工艺知识库");
    assert.equal(knowledge.querySelector("img").src, new URL((await vite.ssrLoadModule("/src/assets/xiaozhi-logo.svg")).default, window.location).href);
    const external = [report, annotate, knowledge];
    const items = [...groups[0].querySelectorAll('[role="menuitem"]')];
    assert.deepEqual(items.slice(0, external.length), external);
    assert.match(items.at(-2).textContent, /^局域网双屏/);
    assert.equal(items.at(-1), lab);
    for (const link of external) {
      assert.equal(link.target, "_blank");
      assert.ok(link.relList.contains("noopener"));
    }

    const theme = groups[1].querySelector('[role="menuitem"]');
    const dark = window.document.documentElement.classList.contains("dark");
    assert.equal(theme.textContent.trim(), dark ? "切换到浅色模式" : "切换到深色模式");
    await act(() => theme.click());
    assert.equal(window.document.documentElement.dataset.theme, dark ? "light" : "dark");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
  }

  dom.reconfigure({ url: "http://192.168.1.20:18872/" });
  await act(() => root.render(createElement(Tabs, { value: "monitor" },
    createElement(Header, { workspace: "monitor", connection: "online", workcell: null }))));
  const bar = window.document.querySelector("header");
  assert.deepEqual([...bar.querySelectorAll('[role="tab"]')].map(tab => tab.textContent.trim()),
    ["全景监控", "轨迹点云"]);
  assert.match(bar.textContent, /局域网只读/);
  await act(() => {
    bar.querySelector('button[aria-haspopup="menu"]').dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const menu = window.document.querySelector('[role="menu"]');
  assert.ok(menu.querySelector('a[href="#xiaozhi?lan"]'));
  assert.doesNotMatch(menu.textContent, /局域网双屏|AI 实验室/);
});
