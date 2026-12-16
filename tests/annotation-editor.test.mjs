import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { after, before, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

let vite, geometry, Editor;
before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-annotation-editor-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  geometry = await vite.ssrLoadModule("/src/annotation/editorGeometry.ts");
  ({ default: Editor } = await vite.ssrLoadModule("/src/annotation/Editor.tsx"));
});
after(() => vite?.close());

const board = [[10, 10], [980, 10], [990, 490], [20, 490]];
const image = { id: "sample", name: "板.png", width: 1000, height: 500, marks: {}, revision: 0 };

test("source coordinates stay fixed under cursor zoom and board translation preserves shape at the edge", () => {
  const { pixel, zoomAt, translate, fitLid, validBoard, corner } = geometry;
  const view = { x: -35, y: 40, scale: 0.75 };
  const cursor = [240, 315];
  assert.deepEqual(pixel(cursor, view), pixel(cursor, zoomAt(view, 1.44, cursor)));
  assert.deepEqual(translate({ board }, "board", -100, 100, image).board,
    [[0, 19], [970, 19], [980, 499], [10, 499]]);
  assert.equal(validBoard(board), true);
  assert.equal(validBoard([...board].reverse()), false);
  assert.equal(validBoard(corner({ board }, 1, [10, 490], image).board), false);
  assert.deepEqual(fitLid({ x: 995, y: 495, r: 50 }, image), { x: 995, y: 495, r: 4 });
  assert.deepEqual(translate({ blue: { x: 80, y: 90, r: 35 } }, "blue", 2000, -1000, image).blue,
    { x: 964, y: 35, r: 35 });
});

async function render(t, props = {}) {
  const { window } = new JSDOM("<main></main>", { pretendToBeVisual: true });
  const { document } = window;
  const globals = {
    window, document, IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ contentRect: { width: 516, height: 266 } }]); }
      disconnect() {}
    },
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const root = createRoot(document.querySelector("main"));
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
    for (const key of Object.keys(globals)) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]);
      else delete globalThis[key];
    }
  });
  const saves = [], dirty = [];
  await act(() => root.render(createElement(Editor, {
    selected: image, samples: [image], onSelect: () => {}, onDirty: state => dirty.push(state),
    onSave: async (...args) => { saves.push(args); }, ...props,
  })));
  const find = selector => document.querySelector(selector);
  const canvas = find(".le-art");
  canvas.setPointerCapture = () => {};
  const pointer = (type, [x, y], node = canvas) => act(() => {
    node.dispatchEvent(new window.PointerEvent(type, {
      pointerId: 1, bubbles: true, clientX: 8 + x / 2, clientY: 8 + y / 2,
    }));
  });
  const key = (value, opts) => act(async () => {
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: value, ...opts }));
  });
  return { find, canvas, pointer, key, saves, dirty };
}

test("annotation ZIP defaults to camera originals, supports custom selection and leaves unsaved edits alone", async t => {
  const samples = [
    { ...image, source: "files" },
    { ...image, id: "demo", source: "example" },
    { ...image, id: "a", name: "PCB.jpg", source: "camera" },
    { ...image, id: "b", name: "PCB.jpg", source: "camera" },
  ];
  const { find, pointer, saves, dirty } = await render(t, { samples });
  const dialog = window.HTMLDialogElement.prototype;
  dialog.showModal = function () { this.open = true; };
  dialog.close = function () { this.open = false; this.dispatchEvent(new window.Event("close")); };
  let download;
  window.HTMLAnchorElement.prototype.click = function () {
    download = new File([resolveObjectURL(this.href)], this.download);
    URL.revokeObjectURL(this.href);
  };
  const urls = [];
  let fail = true;
  t.mock.method(globalThis, "fetch", async url => {
    urls.push(url);
    if (fail && url.endsWith("/b/image")) return new Response(null, { status: 404 });
    return new Response(url, { headers: { "Content-Type": "image/jpeg" } });
  });
  const click = selector => act(async () => find(selector).click());
  const checked = () => document.querySelectorAll(".le-photos :checked").length;
  await pointer("pointerdown", board[0]);
  await click(".le-export");
  assert.equal(checked(), 2);
  await click(".le-choices button:nth-child(3)");
  assert.equal(checked(), 1);
  assert.ok(find(".le-photos label:first-child input").checked);
  await click(".le-photos input");
  assert.ok(find(".le-archive .primary").disabled);
  await click(".le-choices button:first-child");
  await click(".le-archive .primary");
  assert.match(find(".le-archive [role=alert]").textContent, /PCB.jpg/);
  assert.equal(download, undefined);
  fail = false;
  urls.length = 0;
  await click(".le-archive .primary");
  assert.deepEqual(urls, ["a", "b"].map(id => "/api/v1/annotations/samples/" + id + "/image"));
  const { unpackPhotos } = await vite.ssrLoadModule("/src/annotation/captureArchive.ts");
  const { photos } = await unpackPhotos(download);
  assert.deepEqual(photos.map(photo => photo.name), ["PCB.jpg", "PCB_2.jpg"]);
  assert.deepEqual(await Promise.all(photos.map(photo => photo.text())), urls);
  assert.equal(saves.length, 0);
  assert.equal(dirty.at(-1), true);
});

test("a draft, four corners and two lid drags save original pixel geometry with undo, redo and locking", async t => {
  const { find, canvas, pointer, key, saves, dirty } = await render(t);
  assert.equal(canvas.dataset.tool, "board");
  for (const point of board.slice(0, 3)) await pointer("pointerdown", point);
  await key("s", { ctrlKey: true });
  assert.deepEqual(saves[0], ["sample", { board: board.slice(0, 3) }, false]);
  assert.equal(dirty.at(-1), false);
  await pointer("pointerdown", board[3]);
  assert.equal(canvas.dataset.tool, "blue");
  await pointer("pointerdown", [100, 100]);
  await pointer("pointermove", [110, 100]);
  await pointer("pointerup", [120, 100]);
  assert.equal(canvas.dataset.tool, "green");
  await pointer("pointerdown", [850, 100]);
  await pointer("pointerup", [850, 130]);
  assert.equal(canvas.dataset.tool, "pointer");
  await key("z", { metaKey: true });
  assert.equal(find('[data-object="green"]'), null);
  await key("z", { metaKey: true, shiftKey: true });
  await key("ArrowRight");
  await act(() => find('[title="锁定绿色电容"]').click());
  await key("ArrowRight");
  await key("Delete");
  await key("Enter");
  assert.deepEqual(saves.at(-1), ["sample", { board, blue: { x: 100, y: 100, r: 20 }, green: { x: 851, y: 100, r: 30 } }, true]);
  assert.equal(dirty.at(-1), false);
});

test("invalid board is blocked and failed save keeps edits", async t => {
  const { find, pointer, key, dirty } = await render(t, { onSave: async () => { throw new Error("保存冲突"); } });
  for (const point of [...board].reverse()) await pointer("pointerdown", point);
  assert.equal(find(".le-save button").disabled, true);
  await key("z", { ctrlKey: true });
  await key("s", { ctrlKey: true });
  assert.match(find(".le-save").textContent, /保存冲突/);
  assert.equal(dirty.at(-1), true);
});

test("adjusting controls and panning use the same original-image coordinates", async t => {
  const example = { ...image, marks: { board, blue: { x: 100, y: 100, r: 20 }, green: { x: 800, y: 180, r: 50 } } };
  const { find, pointer, saves, key } = await render(t, { selected: example, samples: [example] });
  await pointer("pointerdown", [10, 10], find('[data-index="0"] circle'));
  await pointer("pointerup", [50, 30]);
  await pointer("pointerdown", [120, 100], find('[data-object="blue"] [data-resize="2"] circle'));
  await pointer("pointerup", [140, 100]);
  await key("h");
  await pointer("pointerdown", [100, 100]);
  await pointer("pointerup", [150, 130]);
  await key("v");
  await pointer("pointerdown", [150, 130], find('[data-object="blue"] circle'));
  await pointer("pointerup", [180, 150]);
  await key("s", { ctrlKey: true });
  assert.deepEqual(saves.at(-1)[1], { ...example.marks,
    board: [[50, 30], ...board.slice(1)], blue: { x: 130, y: 120, r: 40 },
  });
});

test("empty library keeps the editor layout without loading or editing a sample", async t => {
  const { find, pointer, key, saves, dirty } = await render(t, { selected: undefined, samples: [] });
  assert.equal(find(".le-page").textContent.trim(), "0 / 0");
  assert.ok(find(".le-palette[inert]"));
  assert.ok(find(".le-details[inert]"));
  assert.ok(find(".le-save button").disabled);
  assert.ok(find(".le-export").disabled);
  assert.equal(find(".le-tray a").getAttribute("href"), "#annotate?view=capture");
  assert.equal(find(".le-art image"), null);
  assert.equal(find(".le-hint"), null);
  await pointer("pointerdown", [10, 10]);
  await key("s", { ctrlKey: true });
  assert.deepEqual(saves, []);
  assert.ok(!dirty.includes(true));
});
