import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createServer } from "vite";

let vite, askOperationData;
before(async () => {
  vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ askOperationData } = await vite.ssrLoadModule("/src/ui/speechReplies.ts"));
});
after(() => vite?.close());

const inspectionId = "VIS-01ABCDEF2345";
const reply = { answer: { text: "质检不合格。" }, inspectionId, voice: null, sources: [], local: true };

test("both speech engines carry the announced inspection through JSON and SSE responses", async context => {
  const requests = [];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ query: new URL(url, "http://localhost").searchParams, body: JSON.parse(options.body) });
    if (requests.length === 1) return Response.json(reply);
    return new Response(`data: ${JSON.stringify({ type: "complete", result: reply })}\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  for (const [engine, question] of [["system", "为什么"], ["backend", "刚才为什么不合格"]]) {
    const result = await askOperationData(question, {
      contextCycleId: "LIVE-102", contextInspectionId: ` ${inspectionId} `, history: [],
    }, new AbortController().signal, { engine });
    const { query, body } = requests.at(-1);
    assert.equal(query.get("audio"), String(engine === "backend"));
    assert.deepEqual(body, { question, contextCycleId: "LIVE-102", contextInspectionId: inspectionId, history: [] });
    assert.deepEqual(result, reply);
  }
});

test("the local retry keeps a simulation UUID, preserves a missing photo and omits invalid IDs", async context => {
  const requests = [];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) return new Response(null, { status: 503 });
    return Response.json({ ...reply, inspectionId: null });
  });
  const simulation = randomUUID();
  const ask = (contextInspectionId, localOnly) => askOperationData("刚才那个工件", { contextInspectionId, history: [] },
    new AbortController().signal, { engine: "system", localOnly });
  assert.equal((await ask(simulation, false)).inspectionId, null);
  assert.deepEqual(requests.map(body => body.contextInspectionId), [simulation, simulation]);
  for (const value of ["", "  ", "BAD/ID", "X".repeat(81)]) {
    await ask(value, true);
    assert.equal("contextInspectionId" in requests.at(-1), false);
  }
});
