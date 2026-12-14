import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, ws: false, hmr: false, watch: null },
});
after(() => vite.close());
const { assistantWorkspaceId, useAssistantLink } = await vite.ssrLoadModule("/src/ui/assistantLink.ts");

function setup(scenario, lan = false) {
  const { window } = new JSDOM("<main></main>", { url: "http://localhost/#xiaozhi" });
  if (!lan) window.sessionStorage.setItem("iot.assistant.lan.off", "1");
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const roots = new Set();
  const channels = new Set();
  const intervals = new Map();
  const timeouts = new Map();
  let now = Date.now();
  scenario.mock.method(Date, "now", () => now);
  window.setInterval = (callback, delay) => {
    intervals.set(callback, delay);
    return callback;
  };
  window.clearInterval = callback => intervals.delete(callback);
  window.setTimeout = (callback, delay) => {
    timeouts.set(callback, now + delay);
    return callback;
  };
  window.clearTimeout = callback => timeouts.delete(callback);

  const network = {
    packets: [],
    drop: () => false,
    deliver(packet, sender) {
      for (const channel of channels) {
        if (sender && (channel === sender || channel.name !== sender.name)) continue;
        const data = structuredClone(packet);
        queueMicrotask(() => { if (channels.has(channel)) channel.onmessage?.({ data }); });
      }
    },
  };
  window.BroadcastChannel = class {
    constructor(name) {
      this.name = name;
      channels.add(this);
    }
    postMessage(packet) {
      assert.ok(channels.has(this));
      network.packets.push(packet);
      if (!network.drop(packet)) network.deliver(packet, this);
    }
    close() { channels.delete(this); }
  };

  async function tick(count = 1, active = [...intervals.keys()]) {
    for (let step = 0; step < count; step++) {
      await act(async () => {
        now += intervals.get(active[0]);
        for (const callback of active) callback();
        for (const [callback, due] of timeouts) {
          if (due > now) continue;
          timeouts.delete(callback);
          callback();
        }
      });
    }
  }
  async function mount(role, handler) {
    const root = createRoot(window.document.createElement("div"));
    roots.add(root);
    function Screen({ onRequest, enabled }) {
      screen.link = useAssistantLink(role, onRequest, enabled);
      return null;
    }
    const screen = {
      render(onRequest = handler, enabled = true) {
        return act(async () => root.render(createElement(Screen, { onRequest, enabled })));
      },
      close() {
        roots.delete(root);
        return act(async () => root.unmount());
      },
    };
    await screen.render();
    return screen;
  }
  scenario.after(async () => {
    await act(() => { for (const root of roots) root.unmount(); });
    window.close();
    for (const key of Object.keys(globals)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else delete globalThis[key];
    }
    assert.equal(channels.size + intervals.size + timeouts.size, 0);
  });
  return { network, mount, tick, intervals, channels };
}

test("unsupported and blocked channels keep the single-screen fallback", async scenario => {
  const { mount } = setup(scenario);
  window.BroadcastChannel = undefined;
  const workspace = await mount("workspace");
  assert.equal(workspace.link.available, false);
  assert.equal(workspace.link.connected, false);
  window.BroadcastChannel = class { constructor() { throw new Error("blocked"); } };
  const companion = await mount("companion");
  assert.equal(companion.link.available, false);
  await assert.rejects(companion.link.request({ type: "trace", question: "工序" }), /未连接主屏/);
});

test("only the originating workspace executes requests and sends changed context", async scenario => {
  const { mount, network, tick } = setup(scenario);
  const calls = [];
  const other = await mount("workspace", () => calls.push("other"));
  window.sessionStorage.removeItem("iot.assistant.workspace");
  const target = assistantWorkspaceId();
  const workspace = await mount("workspace", request => {
    calls.push(request);
    return "已打开证据";
  });
  const context = {
    cycleId: "Q3", inspectionId: "shot-two", conversationId: "A", replaying: false,
    frame: { cycleId: "Q3", captures: [], source: "live", stage: "inspect", stageIndex: 3 },
  };
  workspace.link.setContext(context);
  window.history.replaceState(null, "", `#xiaozhi?workspace=${target}`);
  const companion = await mount("companion");
  assert.equal(other.link.connected, false);
  assert.equal(workspace.link.connected, true);
  assert.equal(companion.link.connected, true);
  assert.deepEqual(companion.link.context, context);
  const request = { type: "evidence", shot: 2, cycleId: "Q3", inspectionId: "shot-two" };
  assert.equal(await companion.link.request(request), "已打开证据");
  const original = network.packets.find(packet => packet.type === "request");
  await act(async () => network.deliver(original));
  assert.deepEqual(calls, [request]);

  const before = workspace.link;
  await workspace.render(async request => { throw new Error(request.question); });
  for (const method of ["request", "setBusy", "setContext"]) assert.equal(before[method], workspace.link[method]);
  await assert.rejects(companion.link.request({ type: "trace", question: "没有轨迹" }), /没有轨迹/);
  await act(async () => {
    workspace.link.setContext(structuredClone(context));
    workspace.link.setContext({ ...context, replaying: true });
    companion.link.setBusy(true);
  });
  await tick(5);
  assert.equal(workspace.link.busy, true);
  assert.equal(other.link.busy, false);
  assert.equal(companion.link.context.replaying, true);
  assert.deepEqual(network.packets.filter(packet => packet.context).map(packet => packet.type), ["ready", "context"]);
  await workspace.close();
  await tick(2);
  assert.equal(companion.link.connected || other.link.connected, false);
  assert.equal(assistantWorkspaceId(), target);
  const refreshed = await mount("workspace", () => "已重新连接");
  assert.equal(refreshed.link.connected && companion.link.connected, true);
  assert.equal(await companion.link.request({ type: "command", commandId: "show_overview" }), "已重新连接");
  assert.deepEqual(calls, [request]);
});

test("direct companion tabs wait for confirmation and a second tab cannot take over", async scenario => {
  const { mount, network, tick } = setup(scenario);
  const first = await mount("companion");
  const second = await mount("companion");
  network.drop = packet => packet.type === "confirm";
  const workspace = await mount("workspace", request => request.commandId);
  assert.equal(workspace.link.connected, false);
  assert.equal(first.link.connected || second.link.connected, false);
  network.drop = () => false;
  await tick(6);
  const [owner, duplicate] = first.link.connected ? [first, second] : [second, first];
  assert.equal(workspace.link.connected, true);
  assert.equal(owner.link.connected, true);
  assert.equal(duplicate.link.connected, false);
  await tick(6);
  assert.equal(await owner.link.request({ type: "command", commandId: "show_replay" }), "show_replay");
  await assert.rejects(duplicate.link.request({ type: "command", commandId: "show_editor" }), /未连接主屏/);
  assert.equal(network.packets.filter(packet => packet.type === "request").length, 1);
});

test("disconnect rejects outstanding work and ignores late replies across reconnects", async scenario => {
  const { mount, network } = setup(scenario);
  let finish;
  const workspace = await mount("workspace", () => new Promise(resolve => { finish = resolve; }));
  const companion = await mount("companion");
  await act(async () => companion.link.setBusy(true));
  const waiting = assert.rejects(companion.link.request({ type: "conversation", conversationId: "old" }), /连接已断开/);
  await companion.render(undefined, false);
  await waiting;
  assert.equal(companion.link.connected, false);
  assert.equal(workspace.link.connected, false);
  assert.equal(workspace.link.busy, false);
  await workspace.render(request => request.conversationId);
  await companion.render();
  finish("old");
  assert.equal(await companion.link.request({ type: "conversation", conversationId: "new" }), "new");
  assert.equal(network.packets.filter(packet => packet.type === "response").length, 1);
  await workspace.close();
  assert.equal(companion.link.connected, false);
  const refreshed = await mount("workspace");
  assert.equal(companion.link.connected, true);
  await companion.close();
  assert.equal(refreshed.link.connected, false);
});

test("either window can drive heartbeats without repeating commands or large context", async scenario => {
  const { mount, network, intervals, tick } = setup(scenario);
  const workspace = await mount("workspace", () => new Promise(() => {}));
  const companion = await mount("companion");
  const [mainTimer, companionTimer] = intervals.keys();
  await tick(6, [mainTimer]);
  await tick(6, [companionTimer]);
  assert.equal(network.packets.filter(packet => packet.context).length, 1);
  const pending = assert.rejects(companion.link.request({ type: "trace", question: "查询" }), /未及时回应/);
  await tick(5, [mainTimer]);
  await pending;
  assert.equal(network.packets.filter(packet => packet.type === "request").length, 1);
  assert.equal(companion.link.connected, true);
  network.drop = () => true;
  await tick(5);
  assert.equal(companion.link.connected || workspace.link.connected, false);
  network.drop = () => false;
  await tick();
  assert.equal(companion.link.connected && workspace.link.connected, true);
});

test("page cache and freeze transitions rebuild one pair and restore the current context", async scenario => {
  const { mount, channels } = setup(scenario);
  const workspace = await mount("workspace");
  const companion = await mount("companion");
  for (const [target, hide, show] of [[window, "pagehide", "pageshow"], [document, "freeze", "resume"]]) {
    await act(() => { target.dispatchEvent(new window.Event(hide)); });
    assert.equal(channels.size, 0);
    assert.equal(workspace.link.connected || companion.link.connected, false);
    workspace.link.setContext({ cycleId: show });
    await act(() => { target.dispatchEvent(new window.Event(show)); });
    assert.equal(channels.size, 2);
    assert.equal(workspace.link.connected && companion.link.connected, true);
    assert.equal(companion.link.context.cycleId, show);
  }
});

const { reportDelivery } = await vite.ssrLoadModule("/src/ui/reportDelivery.ts");

test("lost receipt retries the same report without replay, then confirms actual playback", async scenario => {
  const { tick } = setup(scenario);
  const receipts = [], results = [];
  let calls = 0, start, finish;
  const display = reportDelivery(packet => {
    receipts.push(packet.receipt);
    if (receipts.length > 1) main.receive(packet);
  }, () => (_, began, done) => { calls++; start = began; finish = done; });
  const main = reportDelivery(packet => display.receive(packet), () => undefined);
  main.send({ id: "first" }, () => results.push("started"), ok => results.push(ok), new AbortController().signal);
  const timer = window.setInterval(() => {}, 1500);
  await tick();
  window.clearInterval(timer);
  assert.deepEqual(receipts, ["queued", "queued"]);
  start();
  finish(true);
  display.receive({ type: "report", report: { id: "first" } });
  assert.equal(calls, 1);
  assert.deepEqual(results, ["started", true]);
  assert.deepEqual(receipts, ["queued", "queued", "started", "played", "played"]);
});

test("loss before speech invokes fallback, loss after start avoids repeating, stale stages cancel", async scenario => {
  setup(scenario);
  const events = [];
  const channel = reportDelivery(packet => events.push(packet.type), () => undefined);
  const send = (id, signal = new AbortController().signal) =>
    channel.send({ id }, () => events.push("start"), played => events.push(played), signal);
  send("one");
  channel.reset();
  send("two");
  channel.receive({ type: "ack", id: "two", receipt: "started" });
  channel.reset();
  const obsolete = new AbortController();
  send("three", obsolete.signal);
  obsolete.abort();
  assert.deepEqual(events, ["report", false, "report", "start", true, "report", "cancel", false]);
});

test("direct assistant links match the default workspace transport and explicit links override it", async scenario => {
  setup(scenario, true);
  const { defaultLan, saveLan } = await vite.ssrLoadModule("/src/ui/assistantLan.ts");
  assert.equal(defaultLan("companion"), true);
  window.history.replaceState(null, "", "#xiaozhi?workspace=local");
  assert.equal(defaultLan("companion"), false);
  saveLan(false);
  window.history.replaceState(null, "", "#xiaozhi?lan");
  assert.equal(defaultLan("companion"), true);
});

test("LAN registers by default, relays status, rejects machine commands and cancels retries on close", async scenario => {
  const { mount, tick, channels } = setup(scenario, true);
  const calls = [], sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    close() { this.readyState = 3; }
    send(packet) { this.sent.push(JSON.parse(packet)); }
    async emit(data) { await act(async () => this.onmessage({ data: JSON.stringify(data) })); }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  scenario.after(() => { globalThis.WebSocket = original; });
  const workspace = await mount("workspace", request => { calls.push(request.commandId); return "ok"; });
  assert.equal(sockets.length, 1);
  assert.equal(channels.size, 0);
  const socket = sockets[0];
  await socket.emit({ control: "registered" });
  await socket.emit({ type: "discover", from: "other", sent: 1 });
  const to = socket.sent.at(-1).from;
  const send = packet => socket.emit({ ...packet, from: "other", to, sent: 1 });
  await send({ type: "join" });
  await send({ type: "confirm" });
  assert.equal(workspace.link.connected, true);
  await send({ type: "request", sequence: 1, request: { type: "command", commandId: "blueprint_start" } });
  assert.equal(socket.sent.at(-1).failed, true);
  await send({ type: "request", sequence: 2, request: { type: "command", commandId: "show_inspection" } });
  assert.deepEqual(calls, ["show_inspection"]);
  await act(async () => socket.onclose({ code: 1006 }));
  assert.equal(workspace.link.connected, false);
  await tick();
  await sockets[1].emit({ control: "registered" });
  assert.equal(workspace.link.lan, true);
  await act(async () => workspace.link.changeLan(false));
  assert.equal(sockets[1].readyState, 3);
  assert.equal(channels.size, 1);
});

test("a silent LAN viewer receives context and begins discovery only when promoted", async scenario => {
  const { mount, tick } = setup(scenario, true);
  window.history.replaceState(null, "", "#xiaozhi?lan");
  let socket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor() { socket = this; }
    close() { this.readyState = 3; }
    send(packet) { this.sent.push(JSON.parse(packet)); }
    async emit(data) { await act(async () => this.onmessage({ data: JSON.stringify(data) })); }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  scenario.after(() => { globalThis.WebSocket = original; });
  const screen = await mount("companion");
  await socket.emit({ control: "viewer", context: { stage: "start" } });
  await tick();
  assert.equal(screen.link.connected, true);
  assert.ok(socket.sent.every(packet => packet.control === "heartbeat"));
  await socket.emit({ control: "avatar", avatar: { gesture: "clap", talking: true }, restart: true });
  const avatar = screen.link.lanStatus.avatar;
  assert.deepEqual(avatar, { gesture: "clap", talking: true, restart: true });
  await socket.emit({ control: "snapshot", context: { stage: "inspect" } });
  assert.equal(screen.link.lanStatus.avatar, avatar);
  await socket.emit({ control: "history", replyId: "answer-1" });
  assert.equal(screen.link.lanStatus.replyId, "answer-1");
  await socket.emit({ control: "caption", id: "answer-1", offset: 30, length: 20, ms: 4000 });
  assert.equal(screen.link.lanStatus.timing.offset, 30);
  assert.equal(screen.link.lanStatus.timing.ms, 4000);
  await socket.emit({ control: "snapshot", context: { stage: "inspect", conversationId: "other" } });
  assert.equal(screen.link.lanStatus.replyId, undefined);
  assert.equal(screen.link.lanStatus.viewer.stage, "inspect");
  await socket.emit({ control: "voice" });
  assert.equal(screen.link.lanStatus.viewer, undefined);
  assert.equal(screen.link.lanStatus.avatar, undefined);
  assert.equal(socket.sent.at(-1).type, "discover");
  await socket.emit({ control: "viewer", context: {} });
  await screen.render(undefined, false);
  assert.equal(screen.link.connected, false);
});

test("a LAN companion retries without pinning a stale browser workspace after the host comes online", async scenario => {
  const { mount, tick } = setup(scenario, true);
  window.history.replaceState(null, "", "#xiaozhi?lan&workspace=old");
  let socket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor() { socket = this; }
    close() { this.readyState = 3; }
    send(packet) { this.sent.push(JSON.parse(packet)); }
    async emit(data) { await act(async () => this.onmessage({ data: JSON.stringify(data) })); }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  scenario.after(() => { globalThis.WebSocket = original; });
  const screen = await mount("companion");
  const first = socket;
  await act(async () => first.onclose({ code: 4410 }));
  assert.match(screen.link.lanStatus.message, /127\.0\.0\.1/);
  await tick();
  assert.notEqual(socket, first);
  await socket.emit({ control: "registered" });
  const to = socket.sent.at(-1).from;
  await socket.emit({ type: "offer", workspace: "new", from: "host", to });
  assert.equal(socket.sent.at(-1).type, "join");
  await socket.emit({ type: "accept", from: "host", to });
  assert.equal(socket.sent.at(-1).type, "confirm");
  await socket.emit({ type: "ready", from: "host", to, context: {} });
  assert.equal(screen.link.connected, true);
  screen.link.sendAvatar({ gesture: "bow", talking: true, restart: true });
  assert.deepEqual(socket.sent.at(-1), { control: "avatar", gesture: "bow", talking: true, restart: true });
});
