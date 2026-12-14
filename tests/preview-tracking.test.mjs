import assert from "node:assert/strict";
import { test } from "node:test";
import { PreviewCadence, PreviewTracker, displayUntil, previewCoordinates, previewExpired } from "../src/vision/previewTracking.ts";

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
    tracker.update(raw, displayUntil(now - raw.frameAgeMs, now), now);
    return tracker.display(raw, now);
  };
}

test("one miss holds the board, two clear it without renewing its lifetime", () => {
  const show = sequence();
  const expiry = show(full, 0).nextExpiry;
  const held = show(empty, 220);
  assert.deepEqual(held.frame.boardCornersPx, full.boardCornersPx);
  assert.equal(held.frame.capacitors.length, 2);
  assert.equal(held.nextExpiry, expiry);
  assert.equal(show(empty, 440).frame.boardCornersPx, null);
  assert.deepEqual(show(full, 650).frame, full);
});

test("slow alternating detections stay visible between responses, including model fallback", () => {
  const tracker = new PreviewTracker();
  const large = { ...full, imageSizePx: [1920,1080],
    boardCornersPx: [[0,0],[200,0],[200,200],[0,200]],
    boardVisibleEdgesPx: [[[0,0],[200,0]]],
    capacitors: full.capacitors.map(b => ({ ...b, centerPx: [60,60], contourPx: [[62,60]], pathPx: [[70,60]] })),
  };
  assert.deepEqual(previewCoordinates(large), full);
  for (let i = 0; i < 40; ++i) {
    const now = i * 400 + 350;
    const raw = previewCoordinates(i % 2 ? empty : large);
    tracker.update(raw, displayUntil(now - 350, now), now);
    const view = tracker.display(raw, now);
    assert.ok(view.nextExpiry > now + 400);
    assert.deepEqual(view.frame.capacitors, full.capacitors);
    assert.deepEqual(view.frame.boardCornersPx, full.boardCornersPx);
  }
});

test("a missing lid clears independently after two board observations", () => {
  const show = sequence();
  show(full, 0);
  const partial = { ...full, capacitors: [green] };
  assert.equal(show(partial, 200).frame.capacitors.length, 2);
  assert.deepEqual(show(partial, 400).frame.capacitors, [green]);
  assert.equal(displayUntil(0, 440), 1200);
});

test("alternating misses preserve both paths and expire independently without another response", () => {
  const tracker = new PreviewTracker();
  tracker.update(full, 450, 0);
  tracker.update({ ...full, capacitors: [blue] }, 530, 80);
  tracker.update({ ...full, capacitors: [green] }, 610, 160);
  tracker.update(empty, 770, 320);
  const at = time => tracker.display(empty, time).frame;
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

test("host and LAN distinguish processing time from USB and polling delay after resize", () => {
  for (const shared of [false, true]) {
    for (const age of [447, 588, 504, 507, 572, 561]) {
      assert.equal(previewExpired(age, 260, shared), false);
    }
    assert.equal(previewExpired(560, 450, shared), true);
    assert.equal(previewExpired(700, 210, shared), true);
  }
  assert.equal(previewExpired(500, undefined, false), true);
  assert.equal(previewExpired(500, undefined, true), false);
  assert.equal(displayUntil(0, 600), 1200);
});
