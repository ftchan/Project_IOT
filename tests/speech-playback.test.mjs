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

test("system speech prompts once after five silent seconds and yields to the first speakable answer", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { useSpeechPlayback } = await vite.ssrLoadModule("/src/ui/useSpeechPlayback.ts");
  const dom = new JSDOM("<div></div>", { url: "http://localhost/" });
  const restore = installPlaybackDom(dom, async () => Response.json({ voices: [] }));
  const root = createRoot(document.querySelector("div"));
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); restore(); });
  const spoken = [], captions = [];
  let current, playback;
  const timers = new Map();
  let id = 0;
  window.setTimeout = (callback, delay) => { timers.set(++id, { callback, delay }); return id; };
  window.clearTimeout = key => timers.delete(key);
  const fire = delay => act(async () => {
    for (const [key, item] of [...timers]) {
      if (item.delay === delay && timers.delete(key)) item.callback();
    }
  });
  window.speechSynthesis = {
    getVoices: () => [{ lang: "zh-CN", localService: true }],
    speak(next) {
      assert.equal(current, undefined);
      current = next;
      spoken.push(next.text);
      next.onstart();
    },
    cancel() { current = undefined; },
  };
  const end = () => act(async () => { const done = current; current = undefined; done.onend(); });
  function Player() {
    playback = useSpeechPlayback(async () => true, () => {});
    return null;
  }
  await act(async () => root.render(createElement(Player)));
  const start = () => playback.streamSystem(1, { waitingForAI: true, onSegment: length => captions.push(length) });
  const hint = "小智正在思考中，请稍候";
  const slow = start();
  slow.append("第一");
  assert.deepEqual(spoken, []);
  await fire(5000);
  await fire(0);
  assert.equal(current.text, hint);
  assert.deepEqual(captions, []);
  await act(async () => slow.append("句。"));
  assert.equal(current.text, "第一句。");
  assert.deepEqual(captions, [4]);
  await end();
  await fire(5000);
  assert.deepEqual(spoken, [hint, "第一句。"]);
  await act(async () => slow.finish());

  const local = start();
  await act(async () => local.append("本机统计。", true));
  await fire(5000);
  assert.equal(current.text, "本机统计。");
  await end();
  await fire(5000);
  assert.equal(current.text, hint);
  await act(async () => local.finish("分析完成。"));
  assert.equal(current.text, "分析完成。");
  await end();

  const verySlow = start();
  await fire(5000);
  await fire(0);
  await end();
  assert.equal(playback.status, "preparing");
  await fire(5000);
  assert.equal(current, undefined);
  await act(async () => verySlow.finish("本机结果。"));
  await end();

  const cancelled = start();
  cancelled.cancel();
  await act(async () => start().finish("很快。"));
  await end();
  await fire(5000);
  await fire(0);
  assert.deepEqual(spoken, [hint, "第一句。", "本机统计。", hint, "分析完成。", hint, "本机结果。", "很快。"]);
});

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

test("the digital human uses the inspection heard at wake, sends commands to the workspace and shows real turns", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    plugins: [{
      name: "digital-human-fixture",
      load(id) {
        if (id.endsWith("/useLocalSpeech.ts")) return `
          import {useState} from "react";
          const stop = () => {};
          export function useLocalSpeech(receive, options) {
            const [status, setStatus] = useState("idle");
            window.speech = {
              wake() { setStatus("listening"); options.onWake("你好小智", "我在"); },
              say(text, commandId) { setStatus("idle"); receive({ text, commandId }); },
              autoStart: options.autoStart,
            };
            return { input: { status, partial: "" }, suspend: async () => true, resume: stop, stop };
          }
        `;
      },
    }],
  });
  t.after(() => vite.close());
  const dom = new JSDOM("<div></div>", { url: "http://localhost/#xiaozhi", pretendToBeVisual: true });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.speechSynthesis = {
    getVoices: () => [{ lang: "zh-CN", localService: true }],
    speak(utterance) { utterance.onstart(); queueMicrotask(() => utterance.onend()); },
    cancel() {},
  };
  const questions = [];
  const writes = [];
  let readTurns = () => [];
  const restore = installPlaybackDom(dom, async (url, options) => {
    if (url.endsWith("/playback")) return Response.json({ engine: "system", speed: 1, autoPlay: false });
    if (url.endsWith("/voices")) return Response.json({ voices: [] });
    if (url.endsWith("/history/conversations")) return Response.json([{ id: "original", title: "工作台对话", updatedAt: 1 }]);
    if (url.includes("/history?conversationId=original")) return Response.json(await readTurns());
    if (url.includes("/operations/ask?")) {
      const body = JSON.parse(options.body);
      questions.push(body);
      return Response.json({ local: true, answer: { text: "断点长度超过上限。" }, inspectionId: body.contextInspectionId });
    }
    if (options?.method === "PUT") writes.push(JSON.parse(options.body));
    return Response.json([]);
  });
  const calls = [];
  const busy = [];
  const gestures = [];
  const link = { connected: true, setBusy: value => busy.push(value),
    request: async request => { calls.push(request); return "已打开视觉质检"; } };
  const root = createRoot(document.querySelector("div"));
  try {
    const { MonitorAssistant } = await vite.ssrLoadModule("/src/ui/MonitorAssistant.tsx");
    const render = (inspectionId, context = {}) => act(async () => root.render(createElement(MonitorAssistant, {
      active: true, visible: false, onAvatar: gesture => gestures.push(gesture),
      companion: { ...link, context: { inspectionId, conversationId: "original", cycleId: "A", ...context } },
    })));
    await render("VIS-1");
    assert.ok(window.speech.autoStart);
    assert.ok(document.querySelector(".digital-chat input"));
    await act(async () => window.speech.wake());
    assert.equal(busy.at(-1), true);
    await render("VIS-2");
    await act(async () => window.speech.say("刚才为什么不合格？"));
    assert.equal(questions[0].contextInspectionId, "VIS-1");
    assert.equal(questions[0].contextCycleId, "A");
    assert.deepEqual(calls[0], { type: "evidence", shot: 2, inspectionId: "VIS-1" });
    assert.match(document.querySelector(".assistant-log").textContent, /断点长度超过上限/);
    const latest = document.querySelector(".digital-chat .assistant-turn[aria-current]");
    assert.match(latest.querySelector(".assistant-message.is-user").textContent, /刚才为什么不合格/);
    assert.match(latest.querySelector(".assistant-message:not(.is-user)").textContent, /断点长度超过上限/);
    assert.equal(writes.at(-1).conversationId, "original");
    assert.equal(busy.at(-1), false);
    await act(async () => window.speech.say("打开视觉质检", "show_inspection"));
    assert.deepEqual(calls[1], { type: "command", commandId: "show_inspection" });
    assert.match(document.querySelector(".assistant-log").textContent, /已打开视觉质检/);
    await act(async () => window.speech.say("向评委介绍一下这个项目"));
    assert.equal(gestures.at(-1), "wave");
    assert.match(document.querySelector(".assistant-log").textContent, /慧眼涂芯数字孪生工作站/);
    assert.equal(questions.length, 1);
    assert.equal(busy.at(-1), false);

    // A second save can arrive while the previous history response is still in flight.
    const inspection = (id, sentAt) => ({
      id: `turn-${id}`, sentAt, conversationId: "original", text: `板号 ${id}`, source: "inspection",
      inspectionRef: { id, source: "live" }, reply: { title: "拍照质检", text: `${id} 不合格。` },
    });
    const earlier = inspection("VIS-0", 1);
    const later = inspection("VIS-2", 2);
    let finishRead;
    readTurns = () => new Promise(resolve => { finishRead = resolve; });
    await render("VIS-2", { savedInspectionTurnId: earlier.id });
    readTurns = () => [earlier, later];
    await render("VIS-2", { savedInspectionTurnId: later.id });
    await act(async () => finishRead([earlier]));
    const messages = document.querySelector(".assistant-log");
    assert.match(messages.textContent, /VIS-2 不合格/);
    const previous = [...messages.querySelectorAll(".assistant-turn")].find(turn => turn.textContent.includes("VIS-0"));
    await act(async () => previous.querySelector("button").click());
    await act(async () => window.speech.say("为什么"));
    assert.equal(questions.at(-1).contextInspectionId, "VIS-0");
    assert.deepEqual(calls.at(-1), { type: "evidence", shot: 2, inspectionId: "VIS-0" });

    await render(undefined, { resetId: "cleared", conversationId: "fresh" });
    assert.equal(messages.querySelectorAll(".assistant-turn").length, 0);
    await act(async () => window.speech.say("今天的良率怎么样"));
    assert.equal(questions.at(-1).contextInspectionId, undefined);
    assert.deepEqual(questions.at(-1).history, []);
    assert.equal(writes.at(-1).conversationId, "fresh");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    restore();
  }
});

async function withMonitorAssistant(t, check) {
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
    const render = key => act(async () => root.render(createElement(MonitorAssistant, {
      key, active: true, frame: null, onEvidence() {}, onCommand() {},
    })));
    await render("initial");
    await check(render);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    restore();
  }
}

test("dragging Xiaozhi persists its position without opening chat and Home resets it", async t => {
  await withMonitorAssistant(t, async render => {
    const avatar = () => document.querySelector(".scene-assistant");
    const position = () => [avatar().style.left, avatar().style.top];
    const trigger = () => avatar().querySelector(".voice-trigger");
    assert.equal(avatar().querySelectorAll("button").length, 1);
    assert.equal(trigger().querySelector(".xiaozhi-name").textContent, "小智 AI");
    assert.match(trigger().getAttribute("aria-label"), /^小智 AI/);
    const pointer = (type, clientX, clientY) => {
      trigger().setPointerCapture = () => {};
      const event = new window.MouseEvent(type, { clientX, clientY, detail: 1, bubbles: true, cancelable: true });
      Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
      return act(async () => trigger().dispatchEvent(event));
    };
    await pointer("pointerdown", 10, 10);
    await pointer("pointermove", 410, 210);
    await pointer("pointerup", 410, 210);
    await pointer("click", 410, 210);
    assert.equal(document.querySelector(".assistant-drawer"), null);
    const saved = position();
    assert.deepEqual(saved, ["400px", "200px"]);
    await render("revisit");
    assert.deepEqual(position(), saved);

    await pointer("pointerdown", 410, 210);
    await pointer("pointermove", -50, -50);
    assert.deepEqual(position(), ["8px", "8px"]);
    await pointer("pointercancel", -50, -50);
    assert.deepEqual(position(), saved);
    await act(async () => trigger().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Home", bubbles: true })));
    await render("reset");
    assert.deepEqual(position(), ["", ""]);

    await pointer("pointerdown", 10, 10);
    await pointer("pointermove", 12, 11);
    await pointer("pointerup", 12, 11);
    await pointer("click", 12, 11);
    assert.equal(document.querySelector(".assistant-drawer h2").textContent, "小智 AI");
    assert.equal(document.querySelector(".assistant-header-subtitle span").textContent, "新对话");
    assert.equal(document.querySelector(".assistant-voice-bubble"), null);
  });
});

test("assistant drawer tracks each pointer move without a width transition and saves on release", async t => {
  await withMonitorAssistant(t, async () => {
    const style = document.createElement("style");
    style.textContent = await readFile(new URL("../src/ui/assistant-drawer.css", import.meta.url), "utf8");
    document.head.appendChild(style);
    await act(async () => document.querySelector(".scene-assistant .voice-trigger").click());
    const drawer = document.querySelector(".assistant-drawer");
    const handle = drawer.querySelector(".assistant-resize");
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
    assert.equal(getComputedStyle(drawer).transitionProperty, "none");
    assert.equal(drawer.style.getPropertyValue("--assistant-width"), "850px");
    assert.equal(handle.getAttribute("aria-valuenow"), "850");
    await drag("pointermove", 1190);
    assert.equal(drawer.style.getPropertyValue("--assistant-width"), "1080px");
    assert.equal(localStorage.getItem("iot.monitor.assistant-width"), null);
    await drag("lostpointercapture", 1190);
    assert.equal(handle.getAttribute("aria-valuenow"), "1080");
    assert.equal(localStorage.getItem("iot.monitor.assistant-width"), "1080");
    await act(async () => handle.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true })));
    assert.equal(handle.getAttribute("aria-valuenow"), "460");
  });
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
    const avatar = document.querySelector(".scene-assistant");
    assert.equal(avatar.dataset.talking, "true");
    assert.equal(avatar.dataset.gesture, "speak");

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
    assert.equal(avatar.dataset.talking, "false");
    assert.equal(avatar.dataset.gesture, "idle");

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

    let context;
    const paired = { connected: true, busy: false, setContext: value => { context = value; } };
    const dual = { key: "new-page", workspace: paired, workcell: { ...workcell, plc: "online", abb: "online" } };
    await render(dual);
    const count = spoken.length;
    autoFinish = false;
    const announced = { ...firstReport, id: "VIS-1", turnId: "VIS-1-turn" };
    await render({ ...dual, qualityAnnouncements: [announced] });
    assert.equal(context.inspectionId, "VIS-1");
    assert.equal(activeUtterance.text, announced.text);
    const interrupted = { ...dual, workspace: { ...paired, busy: true } };
    await render(interrupted);
    assert.equal(activeUtterance, undefined);
    assert.equal(cancellations, 1);
    const deferred = [...old, stage("skip", "已经过去的工序。", time + 12)];
    await render({ ...interrupted, operationAnnouncements: deferred });
    const current = [...deferred, stage("current", "正在运行的工序。", time + 13)];
    const newQuality = { ...announced, id: "VIS-2", turnId: "VIS-2-turn", text: "新工件质检完成。" };
    await render({ ...interrupted, operationAnnouncements: current, qualityAnnouncements: [newQuality] });
    assert.equal(spoken.length, count + 1);
    assert.equal(context.inspectionId, "VIS-1");
    autoFinish = true;
    await render({ ...dual, operationAnnouncements: current, qualityAnnouncements: [newQuality] });
    assert.deepEqual(spoken.slice(count + 1), ["正在运行的工序。", "新工件质检完成。"]);
    assert.equal(context.inspectionId, "VIS-2");
    await act(async () => document.querySelector(".voice-trigger").click());
    assert.ok(document.querySelector(".assistant-reports"));
    assert.equal(document.querySelector(".assistant-composer"), null);
    assert.match(document.querySelector(".assistant-reports li").textContent, /新工件质检完成/);
    await render({ ...dual, qualityAnnouncements: [announced, newQuality], viewRequest: { type: "evidence", shot: 2, inspectionId: "VIS-1" } });
    assert.equal(document.querySelector(".assistant-reports"), null);
    assert.equal(document.querySelector(".quality-result-bubble .assistant-float-eyebrow").textContent, "最新质检");
    assert.match(document.querySelector(".quality-result-bubble").textContent, /新工件质检完成/);
    await act(async () => document.querySelector(".voice-trigger").click());
    await render({ ...dual, workspace: undefined });
    assert.ok(document.querySelector(".assistant-composer"));
    const diagnosis = { id: "diag-1", kind: "diagnostic", text: "采集图像欠曝，建议重新采集。", observedAtMs: Date.now() };
    await render({ ...dual, workspace: undefined, workcell: null, connection: "offline", operationAnnouncements: [diagnosis] });
    assert.equal(spoken.at(-1), diagnosis.text);
  } finally {
    await act(async () => root.unmount());
  }
});

test("silent displays separate user and assistant bubbles and keep inspection reports on the assistant side", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { ViewerPanel } = await vite.ssrLoadModule("/src/ui/ViewerPanel.tsx");
  const dom = new JSDOM("<main></main>", { url: "http://localhost/" });
  const restore = installPlaybackDom(dom, async () => Response.json([
    { id: "1", sentAt: 1, source: "inspection", text: "工件 A", reply: { text: "合格" } },
    { id: "2", sentAt: 2, source: "voice", text: "检测结果怎么样？", reply: { text: "检测合格。" } },
  ]));
  const root = createRoot(document.querySelector("main"));
  try {
    const bubbleHost = document.createElement("div");
    const render = (replyId, revision) => act(async () => root.render(createElement(ViewerPanel,
      { context: {}, bubbleHost, replyId, revision })));
    await render(undefined, 0);
    assert.equal(bubbleHost.childElementCount, 0, "initial history stays in the panel");
    assert.equal(document.querySelector(".digital-turn-heading time").textContent, "08:00:00");
    const [latest, inspection] = document.querySelectorAll(".assistant-turn");
    assert.equal(latest.getAttribute("aria-current"), "true");
    assert.match(latest.querySelector(".assistant-message.is-user").textContent, /检测结果怎么样/);
    assert.match(latest.querySelector(".assistant-message:not(.is-user)").textContent, /检测合格/);
    assert.equal(inspection.querySelector(".is-user"), null);
    assert.match(inspection.querySelector(".assistant-message").textContent, /工件 A.*合格/);
    let expire;
    t.mock.method(window, "setTimeout", callback => { expire = callback; return 1; });
    await render("2", 1);
    assert.equal(bubbleHost.querySelector(".digital-reply-page").textContent, "检测合格。");
    await act(async () => expire());
    await render("2", 2);
    assert.equal(bubbleHost.childElementCount, 0, "an unrelated refresh does not reopen the bubble");
    assert.match(document.querySelector(".digital-records").textContent, /检测合格/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    restore();
  }
});

test("robot captions prefer natural breaks, keep graphemes and show every page of a long answer", async t => {
  const vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { pageLength, ReplyBalloon } = await vite.ssrLoadModule("/src/ui/ReplyBalloon.tsx");
  const first = "第一轮合格。";
  assert.equal(pageLength(first + "第二轮待检。", s => s.length <= 9), first.length);
  assert.equal(pageLength("你好👩‍🔧完成", s => s.length <= 4), 2);
  const dom = new JSDOM("<main></main>", { url: "http://localhost/" });
  const restore = installPlaybackDom(dom, async () => Response.json([]));
  const root = createRoot(document.querySelector("main"));
  try {
    let advance, wait;
    t.mock.method(window, "setTimeout", (callback, ms) => { advance = callback; wait = ms; return 1; });
    const text = "传送带运行正常，机器人正在涂胶。".repeat(28) + "最后一块板已下线。";
    const timing = { offset: 0, length: 0, ms: 50000, receivedAt: performance.now() };
    await act(async () => root.render(createElement(ReplyBalloon, { text, timing })));
    const pages = [];
    while (document.querySelector(".digital-reply-page")) {
      const page = document.querySelector(".digital-reply-page").textContent;
      if (!pages.length) assert.ok(Math.abs(wait - timing.ms * page.length / text.length) < 1000);
      pages.push(page);
      assert.ok(pages.length < 10);
      await act(async () => advance());
    }
    assert.ok(pages.length > 1);
    assert.equal(pages.join(""), text);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    restore();
  }
});
