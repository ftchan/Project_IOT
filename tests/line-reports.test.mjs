import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "vite";

let vite, createLineReporter;
before(async () => {
  vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ createLineReporter } = await vite.ssrLoadModule("/src/ui/lineReports.ts"));
});
after(() => vite?.close());

const snapshot = (changes = {}, operationAnnouncements = [], qualityAnnouncements = []) => ({
  workcell: { plc: "online", abb: "online", liveRunning: true, liveStage: "infeed", ...changes },
  sentAt: 100000, operationAnnouncements, qualityAnnouncements,
});

test("the reporter starts at the current stage, tracks each workcell transition and ignores duplicate snapshots", () => {
  const report = createLineReporter();
  const old = { id: "old", text: "上次涂胶", observedAtMs: 99000 };
  const read = (...args) => report("online", snapshot(...args)).map(item => item.text);
  assert.deepEqual(read({}, [old]), ["普通传送带进料。"]);
  assert.deepEqual(read({}, [old]), []);
  const picking = { liveStage: "dispense", robotWorkState: 2 };
  const pick = { id: "pick", text: "正在取料。", kind: "stage", observedAtMs: 100000 };
  assert.deepEqual(read(picking, [old, pick]), ["正在取料。"]);
  assert.deepEqual(read(picking, [old, pick]), []);
  assert.deepEqual(read({ ...picking, robotWorkState: 3 }), ["正在进行涂胶。"]);
  assert.deepEqual(read({ liveStage: "inspect", robotWorkState: 4 }), ["视觉质检中。"]);
  assert.deepEqual(read({ liveStage: "cure" }), ["UV 光固化与输送。"]);
  assert.deepEqual(read({ liveStage: "gantry" }), ["滑台取料与放置。"]);
  assert.deepEqual(read({ liveRunning: false, liveStopped: true }), ["产线已停止。"]);
});

test("pending inspection results, shared speech IDs, device loss and reconnection", () => {
  const report = createLineReporter();
  const quality = { id: "photo", text: null, completedAtMs: 99999 };
  report("online", snapshot({}, [], [quality]));
  const ready = { ...quality, text: "质检合格。" };
  assert.deepEqual(report("online", snapshot({}, [], [ready])), [{ id: "photo", text: ready.text }]);
  assert.deepEqual(report("online", snapshot({}, [], [ready])), []);
  const both = { id: "shared", text: "质检完成。", observedAtMs: 100000, completedAtMs: 100000 };
  assert.equal(report("online", snapshot({}, [both], [ready, both])).length, 1);
  assert.deepEqual(report("online", snapshot({ abb: "stale" })), [{ text: "机器人未连接。" }]);
  assert.equal(report("offline", null).length, 1);
  assert.deepEqual(report("offline", null), []);
  const restored = report("online", snapshot({}, [both], [ready]));
  assert.ok(restored.every(item => !item.id));
});

test("simulation steps are reported as simulated and paused states do not repeat", () => {
  const report = createLineReporter();
  const read = (elapsed, state = "running") => report("online", snapshot({
    ioDebugEnabled: true, blueprintRun: { state, elapsed },
    blueprint: { steps: [{ label: "进料", duration: 2 }, { label: "取料", duration: 3 }] },
  })).map(item => item.text);
  assert.deepEqual(read(1), ["模拟作业，进料。"]);
  assert.deepEqual(read(1.9), []);
  assert.deepEqual(read(2), ["模拟作业，取料。"]);
  assert.deepEqual(read(2, "paused"), ["模拟作业已暂停。"]);
  assert.deepEqual(read(2, "paused"), []);
});

test("camera messages do not swallow a simultaneous stage change", () => {
  const report = createLineReporter();
  report("online", snapshot());
  const camera = { id: "capture", text: "拍照完成。", observedAtMs: 100000 };
  const next = snapshot({ liveStage: "cure" }, [camera]);
  assert.deepEqual(report("online", next).map(item => item.text), ["拍照完成。", "UV 光固化与输送。"]);
  assert.deepEqual(report("online", next), []);
});

test("the main narrator switches detail level without replaying an earlier stage or quality result", () => {
  const report = createLineReporter();
  const stage = { id: "stage", text: "开始进料。", kind: "stage", observedAtMs: 99999 };
  const event = { id: "shot", text: "上一块板合格。", completedAtMs: 99999 };
  const current = snapshot({}, [stage], [event]);
  assert.deepEqual(report("online", current, false).map(item => item.text), ["普通传送带进料。"]);
  assert.deepEqual(report("online", current, true).map(item => item.text), ["普通传送带进料。"]);
  assert.deepEqual(report("online", current, true), []);
  assert.deepEqual(report("online", current, false), []);
  assert.deepEqual(report("offline", null, false), []);
  assert.deepEqual(report("online", snapshot({ liveRunning: false }, [stage], [event]), false), []);
});

test("local image diagnostics speak once without telemetry and stay deduplicated on reconnect", () => {
  const report = createLineReporter();
  const shot = { id: "diagnose-1", kind: "diagnostic", text: "曝光正常。", observedAtMs: 99990 };
  assert.deepEqual(report("offline", snapshot({}, [shot]), false), [{ id: shot.id, text: shot.text }]);
  report("offline", null, false);
  assert.deepEqual(report("online", snapshot({ liveRunning: false }, [shot]), false), []);
  const replay = { ...shot, id: "diagnose-2" };
  assert.deepEqual(report("online", snapshot({ liveRunning: false }, [shot, replay]), false), [{ id: replay.id, text: replay.text }]);
});

test("a paired display receives current status, not old events, while the main keeps reporting offline", () => {
  const report = createLineReporter();
  const snap = snapshot({}, [{ id: "old", text: "旧工序", observedAtMs: 99000 }]);
  report("online", snap, true);
  assert.deepEqual(report("online", snap, true, true).map(item => item.text), ["普通传送带进料。"]);
  assert.deepEqual(report("online", snap, true), []);
  assert.deepEqual(report("online", snapshot({ liveStopped: true }), true).map(item => item.text), ["产线已停止。"]);
});

test("opening and reopening an idle display is silent while later changes still speak", () => {
  const report = createLineReporter();
  const idle = snapshot({ liveRunning: false, robotWorkState: 7 });
  const disconnected = snapshot({ liveRunning: false, plc: "offline", abb: "offline" });
  assert.deepEqual(report("online", disconnected, false), []);
  assert.deepEqual(report("online", disconnected, true, true), []);
  assert.deepEqual(report("online", disconnected), []);
  assert.deepEqual(report("online", idle), [{ text: "PLC已连接。机器人已连接。" }]);
  assert.deepEqual(report("online", idle, true, true), []);
  assert.deepEqual(report("online", idle), []);
  assert.deepEqual(report("online", disconnected), [{ text: "PLC未连接。机器人未连接。" }]);
  assert.deepEqual(report("online", snapshot(), true, true).map(item => item.text), ["普通传送带进料。"]);
  assert.deepEqual(report("online", idle).map(item => item.text), ["等待产线作业。"]);
});
