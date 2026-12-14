import assert from "node:assert/strict";
import { test } from "node:test";
import { PreviewCadence, PreviewTracker, maxAgeMs } from "../src/vision/previewTracking.ts";

test("preview slows after three misses and resumes on the first board", () => {
  const cadence = new PreviewCadence();
  for (const found of [false, false, true, false, false]) {
    cadence.record(found);
    assert.equal(cadence.delay(120), 80);
  }
  cadence.record(false);
  assert.equal(cadence.delay(300), 200);
  assert.equal(cadence.delay(300, 800), 800);
  cadence.record(true);
  assert.equal(cadence.delay(100), 100);
  assert.equal(cadence.delay(310), 50);
});

const body = id => ({ id, centerPx: [30, 30], contourPx: [[31, 30]], pathPx: [[35, 30]] });
const blue = body("blue_capacitor_front"), green = body("green_capacitor_front");
const full = {
  imageSizePx: [960, 540], frameAgeMs: 0, boardCornersPx: [[0,0],[100,0],[100,100],[0,100]],
  boardVisibleEdgesPx: [[[0,0],[100,0]]], capacitors: [blue, green],
};
const outline = { ...full, boardVisibleEdgesPx: undefined, capacitors: [] };
const empty = { ...outline, boardCornersPx: null };

function sequence() {
  const tracker = new PreviewTracker();
  return (raw, now) => {
    tracker.update(raw, now + maxAgeMs - raw.frameAgeMs, now);
    return tracker.display(raw, now);
  };
}

test("repeated misses never renew the original frame", () => {
  const show = sequence();
  show({ ...full, frameAgeMs: 40 }, 0);
  for (const time of [80,160,240,320,400]) {
    const view = show(empty, time);
    assert.deepEqual(view.frame.boardCornersPx, full.boardCornersPx);
    assert.equal(view.frame.capacitors.length, 2);
    assert.equal(view.nextExpiry, 410);
  }
  assert.equal(show(empty, 410).frame.boardCornersPx, null);
  assert.deepEqual(show(full, 490).frame, full);
});

test("alternating misses preserve both paths and expire independently without another response", () => {
  const tracker = new PreviewTracker();
  tracker.update(full, 450, 0);
  tracker.update({ ...full, capacitors: [blue] }, 530, 80);
  tracker.update({ ...full, capacitors: [green] }, 610, 160);
  tracker.update(outline, 770, 320);
  const at = time => tracker.display(outline, time).frame;
  assert.deepEqual(at(400).boardVisibleEdgesPx, full.boardVisibleEdgesPx);
  assert.equal(at(610).boardVisibleEdgesPx, undefined);
  assert.deepEqual(at(500).capacitors, [blue, green]);
  assert.deepEqual(at(530).capacitors, [green]);
  assert.deepEqual(at(610).capacitors, []);
  assert.equal(outline.capacitors.length, 0);
});

test("motion and resolution changes discard stale geometry immediately", () => {
  const show = sequence();
  show(full, 0);
  const moved = { ...outline, boardCornersPx: full.boardCornersPx.map(([x,y]) => [x+30,y]) };
  assert.deepEqual(show(moved, 80).frame, moved);
  show(full, 160);
  assert.equal(show({ ...empty, imageSizePx: [640,480] }, 240).frame.boardCornersPx, null);
});
