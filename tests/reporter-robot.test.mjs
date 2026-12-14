import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Vector3 } from "three";
import { createServer } from "vite";

let vite, createReporterRobot, gestureDuration;
before(async () => {
  vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ createReporterRobot } = await vite.ssrLoadModule("/src/scene/ReporterRobot.ts"));
  ({ gestureDuration } = await vite.ssrLoadModule("/src/scene/xiaozhiGestures.ts"));
});
after(() => vite?.close());

function avatar() {
  const { root, pose } = createReporterRobot();
  const joints = root.children.filter(part => part.isGroup);
  const head = joints.find(joint => joint.position.y > 0);
  const arms = joints.filter(joint => joint !== head && joint.children.some(part => part.isGroup));
  const palms = arms.map(arm => arm.children.find(part => part.isGroup).children.find(part => part.isGroup));
  const handPositions = () => palms.map(palm => palm.getWorldPosition(new Vector3()));
  const sample = (gesture, elapsed, talking = false) => pose(gesture, 0, elapsed, 0, 0, 1, talking);
  return { root, head, handPositions, sample, pose };
}

test("the second screen holds distinct listening, thinking and speaking poses", () => {
  const { head, handPositions, sample } = avatar();
  sample("listen", 20);
  assert.ok(head.rotation.z < -.15);
  sample("think", 20);
  assert.ok(head.rotation.z > .1);
  assert.ok(handPositions()[0].y > -.55);
  sample("speak", 20);
  assert.ok(handPositions().every(hand => hand.z > .3));
  sample("idle", 0);
  assert.ok(handPositions().every(hand => hand.z < .25));
});

test("the digital human can greet, nod, shake, bow and celebrate in static poses", () => {
  const { root, head, handPositions, sample } = avatar();
  sample("wave", .62, true);
  const [left, right] = handPositions();
  assert.ok(right.y - left.y > .8);
  sample("nod", .4);
  assert.ok(head.rotation.x > .25);
  sample("shake", .62);
  assert.ok(head.rotation.y < -.4);
  sample("bow", 1.05);
  assert.ok(root.rotation.x > .4 && head.rotation.x > .2);
  sample("cheer", .36);
  assert.ok(handPositions().every(hand => hand.y > -.4));
  assert.ok(root.rotation.x < .01 && root.position.y > .15);
});

test("the digital human repeatedly brings both palms together in front of the chest", () => {
  const { pose, handPositions } = avatar();
  for (const fps of [15, 60]) {
    let contacts = 0;
    let open = true;
    for (let frame = 0; frame < fps * gestureDuration.clap; frame++) {
      const elapsed = frame / fps;
      pose("clap", elapsed, elapsed, 0, 0, 1 / fps, true);
      if (elapsed < .3) continue;
      const [left, right] = handPositions();
      assert.ok(left.z > .5 && right.z > .5);
      const gap = right.x - left.x;
      assert.ok(gap > .24);
      if (open && gap < .3) {
        open = false;
        contacts++;
      }
      if (gap > .6) open = true;
    }
    assert.equal(contacts, 5);
  }
});
