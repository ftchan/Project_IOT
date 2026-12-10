import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

test("microphone worklet sends complete 20 ms frames without dropping samples between blocks", async () => {
  const code = await readFile(new URL("../public/speech-input-worklet.js", import.meta.url), "utf8");
  const frames = [];
  let Processor;
  runInNewContext(code, {
    sampleRate: 48000,
    AudioWorkletProcessor: class { port = { postMessage: buffer => frames.push(new Float32Array(buffer)) }; },
    registerProcessor(name, processor) {
      assert.equal(name, "speech-input");
      Processor = processor;
    },
  });
  const worklet = new Processor();
  const samples = Float32Array.from({ length: 2048 }, (_, index) => index / 2048);
  for (let offset = 0; offset < samples.length; offset += 128) {
    worklet.process([[samples.subarray(offset, offset + 128)]]);
  }
  assert.deepEqual(frames.map(frame => frame.length), [960, 960]);
  assert.deepEqual(Array.from(frames[0]), Array.from(samples.subarray(0, 960)));
  assert.deepEqual(Array.from(frames[1]), Array.from(samples.subarray(960, 1920)));
});

test("operation queries omit invalid page context and keep four valid history turns", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { askOperationData } = await vite.ssrLoadModule("/src/ui/speechReplies.ts");
  const originalFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, options) => {
    assert.match(String(url), /\/operations\/ask\?/);
    bodies.push(JSON.parse(options.body));
    return Response.json({ answer: { text: "已查到作业数据。" } });
  };
  try {
    const signal = new AbortController().signal;
    const context = {
      contextCycleId: "X".repeat(81), contextStage: "legacy-stage",
      history: [
        ...Array.from({ length: 5 }, (_, index) => ({ question: `第 ${index + 1} 问`, answer: " 已查到记录。 ", structured: true })),
        { question: "上一问没有正文", answer: "  ", structured: true },
        { question: "X".repeat(2001), answer: "有回复。", structured: false },
      ],
    };
    const reply = await askOperationData("作业数据", context, signal, { engine: "system" });
    assert.equal(reply.answer.text, "已查到作业数据。");
    assert.equal(bodies[0].question, "作业数据");
    assert.equal(bodies[0].contextCycleId, undefined);
    assert.equal(bodies[0].contextStage, undefined);
    assert.deepEqual(bodies[0].history.map(turn => turn.question), ["第 2 问", "第 3 问", "第 4 问", "第 5 问"]);
    assert.equal(bodies[0].history[0].answer, "已查到记录。");

    await askOperationData("作业数据", { contextCycleId: " LIVE-101 ", contextStage: "inspect", history: [] }, signal, { engine: "system" });
    assert.deepEqual(bodies[1], { question: "作业数据", contextCycleId: "LIVE-101", contextStage: "inspect", history: [] });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("operation queries retry against local records after a failed or interrupted AI reply", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { askOperationData } = await vite.ssrLoadModule("/src/ui/speechReplies.ts");
  const context = { contextCycleId: "LIVE-101", history: [] };
  const signal = new AbortController().signal;
  const originalFetch = globalThis.fetch;
  try {
    for (const [phrase, failure] of [
      ["请分析轨迹点云的数据", new Response("Internal Server Error", { status: 500 })],
      ["分析上一次作业情况", new Response('data: {"type":"delta","text":"读取中"}\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      })],
    ]) {
      const calls = [];
      globalThis.fetch = async (url, options) => {
        calls.push([new URL(url, "http://localhost").searchParams, JSON.parse(options.body)]);
        if (calls.length === 1) return failure;
        return Response.json({ local: true, answer: { text: "本机记录已读取。" } });
      };
      const answer = await askOperationData(phrase, context, signal, { engine: "backend" });
      assert.equal(answer.local, true);
      assert.equal(answer.answer.text, "本机记录已读取。");
      assert.equal(calls.length, 2);
      assert.equal(calls[0][0].get("localOnly"), null);
      assert.equal(calls[1][0].get("localOnly"), "true");
      assert.equal(calls[1][0].get("audio"), null);
      assert.deepEqual(calls[1][1], calls[0][1]);
    }
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      return Response.json({ detail: "无法识别查询范围。" }, { status: 422 });
    };
    await assert.rejects(askOperationData("请分析轨迹点云的数据", context, signal, { engine: "system" }), /无法识别查询范围/);
    assert.equal(attempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function installPlaybackDom(dom, fetch) {
  const { window } = dom;
  const globals = {
    window, document: window.document, navigator: window.navigator,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true,
    CustomEvent: window.CustomEvent, MutationObserver: window.MutationObserver, NodeFilter: window.NodeFilter,
    HTMLElement: window.HTMLElement, HTMLFormElement: window.HTMLFormElement, HTMLInputElement: window.HTMLInputElement,
    Element: window.Element, Node: window.Node, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: window.getComputedStyle.bind(window),
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    fetch,
  };
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return () => {
    for (const key of Object.keys(globals)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else delete globalThis[key];
    }
  };
}

test("parallel playback instances serialize announcements, skip duplicates, and release on stop", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { useSpeechPlayback } = await vite.ssrLoadModule("/src/ui/useSpeechPlayback.ts");
  const dom = new JSDOM("<div></div><div></div>", { url: "http://127.0.0.1:5173/" });
  const spoken = [];
  let utterance;
  dom.window.speechSynthesis = {
    getVoices: () => [{ lang: "zh-CN", localService: true }],
    speak(next) {
      assert.equal(utterance, undefined, "speech overlapped");
      utterance = next;
      spoken.push(next.text);
      next.onstart();
    },
    cancel() { utterance = undefined; },
  };
  let available = Promise.resolve();
  Object.defineProperty(dom.window.navigator, "locks", { value: {
    request(name, { signal }, callback) {
      assert.equal(name, "iot.speech.output");
      const task = available.then(() => { signal.throwIfAborted(); return callback(); });
      available = task.catch(() => {});
      return task;
    },
  } });
  const restore = installPlaybackDom(dom, async () => Response.json({ voices: [] }));
  const roots = Array.from(document.querySelectorAll("div"), element => createRoot(element));
  const players = [];
  function Playback({ index }) {
    players[index] = useSpeechPlayback(async () => true, () => {});
    return null;
  }
  const settings = { engine: "system", speed: 1 };
  const announced = new Set();
  const enqueue = (player, text) => player.enqueueInspection(text, settings, played => {
    if (played) announced.add(text);
  }, () => !announced.has(text));

  try {
    await act(async () => roots.forEach((root, index) => root.render(createElement(Playback, { index }))));
    const [first, second] = players;
    await act(async () => {
      enqueue(first, "开始视觉检查阶段作业");
      enqueue(second, "开始视觉检查阶段作业");
      enqueue(second, "正在质检");
      enqueue(second, "质检完成");
      enqueue(second, "质检合格");
    });
    assert.deepEqual(spoken, ["开始视觉检查阶段作业"]);
    await act(async () => {
      const ended = utterance;
      utterance = undefined;
      ended.onend();
    });
    assert.deepEqual(spoken, ["开始视觉检查阶段作业", "正在质检"]);
    for (const expected of ["质检完成", "质检合格"]) {
      await act(async () => {
        const ended = utterance;
        utterance = undefined;
        ended.onend();
      });
      assert.equal(spoken.at(-1), expected);
    }
    await act(async () => enqueue(first, "下一件开始"));
    assert.equal(spoken.at(-1), "质检合格");
    await act(async () => second.stop());
    assert.deepEqual(spoken, ["开始视觉检查阶段作业", "正在质检", "质检完成", "质检合格", "下一件开始"]);
  } finally {
    await act(async () => roots.forEach(root => root.unmount()));
    dom.window.close();
    restore();
  }
});

test("assistant width can be dragged past half the viewport and saved at the new limit", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1:18872/", pretendToBeVisual: true });
  Object.defineProperty(dom.window, "innerWidth", { value: 1200, configurable: true });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const restore = installPlaybackDom(dom, async () => Response.json([]));
  const root = createRoot(document.getElementById("root"));
  try {
    const { MonitorAssistant } = await vite.ssrLoadModule("/src/ui/MonitorAssistant.tsx");
    await act(async () => root.render(createElement(MonitorAssistant, {
      active: true, frame: null, onEvidence() {}, onCommand() {},
    })));
    await act(async () => document.querySelector('button[aria-label^="产线助手（"]').click());
    const handle = document.querySelector('.assistant-resize');
    assert.equal(handle.getAttribute("aria-valuemax"), "1080");
    assert.equal(handle.getAttribute("aria-valuenow"), "460");
    handle.setPointerCapture = () => {};
    const drag = (name, clientX) => {
      const event = new window.MouseEvent(name, { clientX, button: 0, bubbles: true });
      Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
      return act(async () => handle.dispatchEvent(event));
    };
    await drag("pointerdown", 460);
    await drag("pointermove", 850);
    assert.equal(handle.getAttribute("aria-valuenow"), "850");
    await drag("pointermove", 1190);
    await drag("lostpointercapture", 1190);
    assert.equal(handle.getAttribute("aria-valuenow"), "1080");
    assert.equal(localStorage.getItem("iot.monitor.assistant-width"), "1080");
    await act(async () => handle.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true })));
    assert.equal(handle.getAttribute("aria-valuenow"), "460");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    restore();
  }
});

test("the monitor speaks the current stage and discards backlogged operation speech", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const dom = new JSDOM("<div></div>", { url: "http://127.0.0.1:5173/", pretendToBeVisual: true });
  const spoken = [];
  let activeUtterance;
  let autoFinish = true;
  let cancellations = 0;
  let delaySettings = false;
  let delayedSettingsSignal;
  const finishSpeech = () => {
    const ended = activeUtterance;
    activeUtterance = undefined;
    ended.onend();
  };
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.speechSynthesis = {
    getVoices: () => [{ lang: "zh-CN", localService: true }],
    speak(utterance) {
      assert.equal(activeUtterance, undefined, "speech overlapped");
      activeUtterance = utterance;
      spoken.push(utterance.text);
      utterance.onstart();
      if (autoFinish) queueMicrotask(finishSpeech);
    },
    cancel() { cancellations++; activeUtterance = undefined; },
  };
  const restore = installPlaybackDom(dom, async (url, options) => {
    if (String(url).endsWith("/playback")) {
      if (delaySettings) {
        delaySettings = false;
        const { signal } = options;
        delayedSettingsSignal = signal;
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      return Response.json({ engine: "system", speed: 1 });
    }
    if (String(url).endsWith("/voices")) return Response.json({ voices: [] });
    return options?.method === "PUT" ? new Response(null, { status: 204 }) : Response.json([]);
  });
  t.after(() => { dom.window.close(); restore(); });
  const { MonitorAssistant } = await vite.ssrLoadModule("/src/ui/MonitorAssistant.tsx");
  const root = createRoot(document.querySelector("div"));
  const time = Date.now();
  const stage = (id, text, observedAtMs) => ({ id, text, observedAtMs, kind: "stage" });
  const old = [
    stage("ready", "机器人已就绪。", time - 4000),
    stage("pick", "机器人拾取物料中。", time - 2000),
    stage("dispense", "正在进行涂胶。", time - 1000),
    stage("inspect", "视觉质检中。", time - 500),
  ];
  const oldQuality = [{
    id: "quality", turnId: "quality-turn", capturedAt: new Date(time - 5000).toISOString(),
    cycleId: "last", source: "simulation", imageUrl: "/sample.jpg", result: "ok", text: "上件质检完成。",
  }];
  const workcell = { liveRunning: true, ioDebugEnabled: false, robotWorkState: 4, liveStage: "inspect" };
  const render = (overrides = {}) => act(async () => root.render(createElement(MonitorAssistant, {
    active: true, visible: true, frame: null, workcell, operationAnnouncements: old,
    qualityAnnouncements: oldQuality, onEvidence() {}, onCommand() {}, ...overrides,
  })));
  try {
    await render({ workcell: null });
    await render({ visible: false, workcell: { ...workcell, robotWorkState: 3 } });
    assert.deepEqual(spoken, []);

    await render();
    assert.deepEqual(spoken, ["视觉质检中。"]);

    const next = [...old, stage("move", "工件移动到成品区。", time)];
    await render({ workcell: { ...workcell, robotWorkState: 5 }, operationAnnouncements: next });
    await render({ workcell: { ...workcell, robotWorkState: 5 }, operationAnnouncements: [...next] });
    assert.deepEqual(spoken, ["视觉质检中。", "工件移动到成品区。"]);

    autoFinish = false;
    const speaking = [...next, stage("next-pick", "机器人拾取物料中。", time + 1)];
    await render({ workcell: { ...workcell, robotWorkState: 2 }, operationAnnouncements: speaking });
    assert.equal(spoken.at(-1), "机器人拾取物料中。");

    const queued = [...speaking, { id: "queued", text: "上一阶段反馈。", observedAtMs: time + 2 }];
    await render({ workcell: { ...workcell, robotWorkState: 2 }, operationAnnouncements: queued });
    assert.equal(spoken.at(-1), "机器人拾取物料中。");

    const caughtUp = [...queued, stage("next-dispense", "正在进行涂胶。", time + 3), stage("next-inspect", "视觉质检中。", time + 4)];
    await render({ operationAnnouncements: caughtUp });
    assert.equal(cancellations, 0);
    assert.deepEqual(spoken.slice(2), ["机器人拾取物料中。"]);
    await act(async () => finishSpeech());
    assert.deepEqual(spoken.slice(2), ["机器人拾取物料中。", "视觉质检中。"]);
    await act(async () => finishSpeech());
    await render({ operationAnnouncements: [...caughtUp] });
    assert.equal(spoken.length, 4);

    autoFinish = true;
    const userActivation = { hasBeenActive: false };
    Object.defineProperty(dom.window.navigator, "userActivation", { value: userActivation });
    const waiting = [...caughtUp, stage("waiting-move", "工件移动到成品区。", time + 5)];
    await render({ workcell: { ...workcell, robotWorkState: 5 }, operationAnnouncements: waiting });
    const ready = [...waiting, stage("current-ready", "机器人已就绪。", time + 6)];
    await render({ workcell: { ...workcell, robotWorkState: 1 }, operationAnnouncements: ready });
    assert.equal(spoken.length, 4);
    userActivation.hasBeenActive = true;
    await act(async () => {
      window.dispatchEvent(new window.Event("pointerup"));
      await new Promise(resolve => window.setTimeout(resolve, 0));
    });
    assert.deepEqual(spoken.slice(4), ["机器人已就绪。"]);

    delaySettings = true;
    const loading = [...ready, stage("loading-pick", "机器人拾取物料中。", time + 7)];
    await render({ workcell: { ...workcell, robotWorkState: 2 }, operationAnnouncements: loading });
    assert.equal(delayedSettingsSignal.aborted, false);
    const latest = [...loading, stage("current-dispense", "正在进行涂胶。", time + 8)];
    await render({ workcell: { ...workcell, robotWorkState: 3 }, operationAnnouncements: latest });
    assert.equal(delayedSettingsSignal.aborted, true);
    assert.deepEqual(spoken.slice(5), ["正在进行涂胶。"]);

    autoFinish = false;
    const firstReport = { ...oldQuality[0], id: "report-1", turnId: "turn-1", source: "live",
      completedAtMs: time + 9, text: "质检合格。现场图像检测显示，胶路覆盖率达标。" };
    const secondReport = { ...firstReport, id: "report-2", turnId: "turn-2", completedAtMs: time + 10,
      text: "仿真质检不合格。非现场实拍。仿真来源的样图结果，发现胶路缺口，采样于北京时间2026-12-04T20:59:38Z。" };
    await render({ operationAnnouncements: latest, qualityAnnouncements: [firstReport] });
    assert.equal(activeUtterance.text, firstReport.text);
    const following = [...latest, stage("next-board", "拾取下一块板。", time + 10)];
    await render({ operationAnnouncements: following, qualityAnnouncements: [firstReport, secondReport] });
    assert.equal(cancellations, 0);
    assert.equal(activeUtterance.text, firstReport.text);
    await act(async () => finishSpeech());
    assert.equal(activeUtterance.text, "拾取下一块板。");
    await act(async () => finishSpeech());
    assert.equal(activeUtterance.text, "质检不合格。图像检测结果，发现胶路缺口，采样于2026年12月5日4点59分38秒。");
    await act(async () => finishSpeech());
    autoFinish = true;
    await render({ key: "new-page", workcell: { ...workcell, robotWorkState: 0, liveStage: "cure" } });
    assert.equal(spoken.at(-1), "U V  光固化与输送。");
    await render({ key: "new-page", workcell: { ...workcell, liveMode: "manual", robotWorkState: null, liveStage: "gantry" },
      operationAnnouncements: [...old, stage("manual-gantry", "龙门正在取料。", time + 11)] });
    assert.equal(spoken.at(-1), "龙门正在取料。");
  } finally {
    await act(async () => root.unmount());
  }
});
