import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

test("the speech worker forwards worklet frames only when recognition is ready for audio", async () => {
  const source = await readFile(new URL("../src/ui/speechTransport.worker.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const events = [], sent = [];
  const self = { postMessage: event => events.push(event) };
  let socket;
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    bufferedAmount = 0;
    constructor() { socket = this; }
    send(data) { sent.push(data); }
    close() { this.readyState = 3; }
  }
  runInNewContext(outputText, { exports: {}, self, WebSocket: Socket });
  const port = {};
  self.onmessage({ data: { url: "ws://localhost/ws/v1/speech", port } });
  const audio = new ArrayBuffer(960 * 4);
  const frame = () => port.onmessage({ data: audio });
  const state = (state, reason) => socket.onmessage({ data: JSON.stringify({ type: "state", state, reason }) });
  socket.onopen();
  frame();
  assert.equal(sent.length, 0);
  state("idle", "started");
  frame();
  self.onmessage({ data: "suspend" });
  state("suspended", "playback");
  frame();
  self.onmessage({ data: "resume_listening" });
  frame(); // Speech can start before the server acknowledges resume.
  self.onmessage({ data: "monitor_wake" });
  state("suspended", "barge_in");
  frame();
  self.onmessage({ data: "resume" });
  state("listening", "wake");
  frame();
  assert.deepEqual(sent, [audio, "suspend", "resume_listening", audio, "monitor_wake", audio, "resume", audio]);
  assert.deepEqual(events.map(e => e.state ?? e.type), ["connected", "idle", "suspended", "suspended", "listening"]);
  socket.bufferedAmount = 300 * 1024;
  frame();
  assert.equal(events.at(-1).recoverable, false);
  assert.equal(socket.readyState, 3);
  assert.equal(sent.length, 8);
});
