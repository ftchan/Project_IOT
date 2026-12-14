import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";

test("replay chapters use recorded boundaries and preserve gaps and repeat visits", async t => {
  const vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-replay-stages-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { replayStages, currentReplayStage } = await vite.ssrLoadModule("/src/sim/replayStages.ts");
  const stageTimings = [
    { stage: "infeed", visit: 1, startElapsed: 0, endElapsed: 2 },
    { stage: "dispense", visit: 1, startElapsed: 3, endElapsed: 5 },
    { stage: "dispense", visit: 2, startElapsed: 6, endElapsed: null },
  ];
  const stages = replayStages({
    duration: 12, stageTimings,
    events: [
      { type: "stage", stage: "dispense", at: 3.1 },
      { type: "capture", at: 8 },
      { type: "stage", stage: "inspect", at: 9 },
    ],
    frames: [
      { stage: "infeed", elapsed: 0.3 },
      { stage: "inspect", elapsed: 9.2 },
      { stage: "gantry", elapsed: 11 },
      { stage: "gantry", elapsed: 11.2 },
    ],
  });
  assert.deepEqual(stages.map(({ stage, start, end }) => [stage, start, end]), [
    ["infeed", 0, 2], ["dispense", 3, 5], ["dispense", 6, 9], ["inspect", 9, 11], ["gantry", 11, 12],
  ]);
  assert.deepEqual([0, 2, 3, 5, 6, 9, 12].map(time => currentReplayStage(stages, time, 12)), [0, -1, 1, -1, 2, 3, 4]);
});
