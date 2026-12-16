import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolveObjectURL } from "node:buffer";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

let vite;
let useUsbCamera;

before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-usb-camera-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ useUsbCamera } = await vite.ssrLoadModule("/src/vision/useUsbCamera.ts"));
});

after(async () => { await vite?.close(); });

function videoInput(deviceId, label) {
  return { kind: "videoinput", deviceId, label };
}

function cameraStream(deviceId) {
  const track = Object.assign(new EventTarget(), {
    muted: false,
    stopped: false,
    getSettings: () => ({ deviceId }),
    stop() { this.stopped = true; },
  });
  return { track, getTracks: () => [track], getVideoTracks: () => [track] };
}

async function withCamera(media, run, fetch = async url => {
  assert.equal(url, "/api/v1/vision/camera/devices");
  return Response.json({ native: false, devices: [] });
}, render, url = "http://127.0.0.1:5173/") {
  const dom = new JSDOM("<div id='root'></div>", { url, pretendToBeVisual: true });
  dom.window.HTMLMediaElement.prototype.play = async () => {};
  Object.defineProperty(dom.window.navigator, "mediaDevices", { value: new EventTarget() });
  Object.assign(dom.window.navigator.mediaDevices, media);
  const environment = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    CustomEvent: dom.window.CustomEvent, MutationObserver: dom.window.MutationObserver, NodeFilter: dom.window.NodeFilter,
    HTMLFormElement: dom.window.HTMLFormElement, DocumentFragment: dom.window.DocumentFragment,
    HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement,
    HTMLMediaElement: dom.window.HTMLMediaElement, HTMLVideoElement: dom.window.HTMLVideoElement,
    HTMLImageElement: dom.window.HTMLImageElement,
    SVGElement: dom.window.SVGElement, Element: dom.window.Element, Node: dom.window.Node, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    createImageBitmap: async () => ({ width: 1920, height: 1080, close() {} }),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch,
  };
  const originals = new Map();
  for (const [key, value] of Object.entries(environment)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const root = createRoot(document.getElementById("root"));
  let camera;
  function Preview() {
    camera = useUsbCamera(true);
    return createElement("video", { ref: camera.video });
  }
  try {
    await act(async () => root.render(render ? await render() : createElement(Preview)));
    await run({
      current: () => camera,
      detect: () => act(async () => camera.detectConnection()),
    });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

test("manual detection unlocks device labels and then displays the exact USB camera", async () => {
  const defaultCamera = cameraStream("built-in");
  const usbCamera = cameraStream("inspection");
  const requests = [];
  let labelsVisible = false;
  await withCamera({
    enumerateDevices: async () => labelsVisible
      ? [videoInput("built-in", "ACER HD User Facing"), videoInput("inspection", "5MP USB Camera")]
      : [videoInput("", "")],
    async getUserMedia(options) {
      requests.push(options);
      if (options.video === true) {
        labelsVisible = true;
        return defaultCamera;
      }
      assert.equal(defaultCamera.track.stopped, true);
      assert.deepEqual(options.video.deviceId, { exact: "inspection" });
      return usbCamera;
    },
  }, async ({ current, detect }) => {
    assert.equal(requests.length, 0);
    assert.match(current().problem, /允许相机访问/);
    await detect();
    assert.equal(requests.length, 2);
    assert.ok(requests.every(request => request.audio === false));
    assert.equal(current().stream, usbCamera);
    assert.equal(current().video.current.srcObject, usbCamera);
    assert.equal(current().canCapture, true);
    assert.equal(current().online, true);
  });
  assert.equal(usbCamera.track.stopped, true);
});

test("a denied permission request explains why preview is unavailable and allows manual retry", async () => {
  let requests = 0;
  await withCamera({
    enumerateDevices: async () => [],
    async getUserMedia() {
      requests++;
      throw new DOMException("permission denied", "NotAllowedError");
    },
  }, async ({ current, detect }) => {
    await detect();
    assert.equal(current().online, false);
    assert.equal(current().opening, false);
    assert.match(current().problem, /相机访问未获授权/);
    await detect();
    assert.equal(requests, 2);
  });
});

test("a macOS capture failure falls back to browser permission and opens the USB device", async () => {
  const usbCamera = cameraStream("inspection");
  const hostedCalls = [];
  let labelsVisible = false;
  await withCamera({
    enumerateDevices: async () => labelsVisible ? [videoInput("inspection", "5MP USB Camera")] : [videoInput("", "")],
    async getUserMedia(options) {
      if (options.video === true) {
        labelsVisible = true;
        return cameraStream("default");
      }
      assert.deepEqual(options.video.deviceId, { exact: "inspection" });
      return usbCamera;
    },
  }, async ({ current, detect }) => {
    assert.match(current().problem, /允许相机访问/);
    await detect();
    assert.equal(current().stream, usbCamera);
    assert.equal(current().canCapture, true);
    assert.deepEqual(hostedCalls, ["devices", "open"]);
  }, async url => {
    if (url.endsWith("/devices")) {
      hostedCalls.push("devices");
      return Response.json({ native: true, devices: [{ deviceId: "host-camera", label: "5MP USB Camera" }] });
    }
    assert.ok(url.endsWith("/open"));
    hostedCalls.push("open");
    return Response.json({ detail: "本机 USB 相机未及时输出图像" }, { status: 503 });
  });
});

test("an authorized USB device falls back to the browser when no hosted device is available", async () => {
  const stream = cameraStream("inspection");
  await withCamera({
    enumerateDevices: async () => [videoInput("inspection", "5MP USB Camera")],
    getUserMedia: async () => stream,
  }, async ({ current }) => {
    assert.equal(current().stream, stream);
    assert.equal(current().canCapture, true);
  });
});

test("inspection and annotation share hosted capture even when the browser has USB permission", async () => {
  let inspection, annotation, browserOpens = 0;
  const closed = [], snapshots = [], opened = [];
  await withCamera({
    enumerateDevices: async () => [videoInput("inspection", "USB Camera")],
    getUserMedia: async () => { browserOpens++; return cameraStream("inspection"); },
  }, async () => {
    assert.equal(browserOpens, 0);
    assert.deepEqual(opened, ["host-usb", "host-usb"]);
    assert.equal(inspection.preview, "/api/v1/vision/camera/token-1/preview");
    assert.equal(annotation.preview, "/api/v1/vision/camera/token-2/preview?fps=15");
    assert.equal(annotation.settings.width, 1920);
    assert.equal(annotation.subscribers, 2);
    assert.equal(await (await annotation.photograph()).text(), "untouched JPEG");
    await act(async () => annotation.select("inspection"));
    assert.deepEqual(closed, ["token-2"]);
    assert.equal(browserOpens, 1);
    assert.equal(await (await inspection.snapshot()).text(), "untouched JPEG");
    assert.deepEqual(snapshots, ["token-2", "token-1"]);
    await act(async () => annotation.select(""));
    assert.equal(annotation.previewToken, "token-3");
    await act(async () => window.dispatchEvent(new window.Event("pagehide")));
    assert.deepEqual(closed, ["token-2", "token-1", "token-3"]);
  }, async (url, options) => {
    if (url.endsWith("/devices")) return Response.json({ native: true, devices: [{ deviceId: "host-usb", label: "USB Camera" }] });
    if (url.endsWith("/open")) {
      opened.push(JSON.parse(options.body).deviceId);
      return Response.json({ token: "token-" + opened.length, label: "USB Camera", width: 1920, height: 1080,
        subscribers: 2, fps: 30, fresh: true });
    }
    if (url.endsWith("/close")) {
      closed.push(url.split("/").at(-2));
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/frame")) {
      snapshots.push(url.split("/").at(-2));
      return new Response("untouched JPEG", { headers: { "Content-Type": "image/jpeg" } });
    }
    assert.fail("Unexpected camera request " + url);
  }, async () => {
    const { useCaptureCamera } = await vite.ssrLoadModule("/src/annotation/useCaptureCamera.ts");
    function Both() {
      inspection = useUsbCamera(true);
      annotation = useCaptureCamera(true);
      return createElement("div", null, createElement("video", { ref: inspection.video }), createElement("video", { ref: annotation.video }));
    }
    return createElement(Both);
  });
  assert.equal(closed.length, 3);
});

const findButton = text => Array.from(document.querySelectorAll("button")).find(button => button.textContent.trim() === text);

test("LAN annotation connects to the workstation only on demand over HTTP", async t => {
  const jpeg = await readFile(new URL("../server/vision_samples/pcb-capacitors-before.jpg", import.meta.url));
  const original = Object.getOwnPropertyDescriptor(globalThis, "Image");
  globalThis.Image = class { naturalWidth = 640; naturalHeight = 480; async decode() {} };
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "Image", original);
    else delete globalThis.Image;
  });
  const base = "/api/v1/annotations/camera";
  const requests = [];
  await withCamera({}, async () => {
    const encoded = [];
    window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {} });
    window.HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      encoded.push([this.width, this.height, type, quality]);
      callback(new Blob([jpeg], { type }));
    };
    assert.match(document.body.textContent, /局域网共享/);
    assert.equal(findButton("选择照片").disabled, false);
    assert.equal(findButton("实时相机").disabled, false);
    assert.ok(document.querySelector('a[href="#annotate?view=dataset"]'));
    assert.deepEqual(requests, ["/api/v1/annotations"]);
    await act(async () => findButton("实时相机").click());
    assert.equal(document.querySelector("img[alt='工作站相机实时预览']").getAttribute("src"),
      base + "/annotation-test/preview");
    await act(async () => document.querySelector(".lc-action").click());
    assert.equal(document.querySelectorAll(".lc-shot").length, 1);
    assert.deepEqual(encoded, [[1920, 1080, "image/jpeg", 0.85]]);
  }, async (url, init) => {
    requests.push(url);
    if (url === base + "/open") {
      assert.equal(init.method, "POST");
      return Response.json({ token: "annotation-test", width: 1920, height: 1080, fresh: true });
    }
    if (url === base + "/annotation-test/frame") return new Response(jpeg, { headers: { "Content-Type": "image/jpeg" } });
    if (url === base + "/annotation-test/close") return new Response(null, { status: 204 });
    return Response.json({ samples: [], history: [], active: null, model: null });
  }, async () => {
    const { default: Studio } = await vite.ssrLoadModule("/src/annotation/Studio.tsx");
    return createElement(Studio, { fragment: "annotate?view=capture", markDirty() {} });
  }, "http://192.168.1.20:8000/#annotate?view=capture");
  assert.equal(requests.at(-1), base + "/annotation-test/close");
});

test("mirror changes only the annotation preview without reopening shared or browser cameras", async () => {
  const browser = cameraStream("second");
  let opens = 0;
  await withCamera({
    enumerateDevices: async () => [videoInput("second", "Second Camera")],
    getUserMedia: async () => browser,
  }, async () => {
    const style = document.createElement("style");
    style.textContent = await readFile(new URL("../src/annotation/capture.css", import.meta.url), "utf8");
    document.head.append(style);
    const click = name => act(async () => findButton(name).click());
    const viewer = document.querySelector(".lc-viewer");
    assert.equal(findButton("镜像预览"), undefined);
    await click("实时相机");
    const image = viewer.querySelector("img");
    assert.ok(image);
    assert.equal(findButton("镜像预览").getAttribute("aria-pressed"), "false");
    await click("镜像预览");
    assert.equal(viewer.querySelector("img"), image);
    assert.equal(getComputedStyle(image).transform, "scaleX(-1)");
    assert.notEqual(getComputedStyle(viewer.querySelector(".lc-sight")).transform, "scaleX(-1)");
    assert.equal(opens, 1);
    const select = document.querySelector("#lc-source");
    window.HTMLElement.prototype.scrollIntoView = () => {};
    await act(async () => select.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const second = [...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes("Second Camera"));
    await act(async () => second.click());
    const video = viewer.querySelector("video");
    assert.equal(video.srcObject, browser);
    assert.equal(getComputedStyle(video).transform, "scaleX(-1)");
    await click("上传照片");
    assert.equal(viewer.dataset.mirrored, "false");
    await click("实时相机");
    assert.equal(findButton("镜像预览").getAttribute("aria-pressed"), "true");
    await click("镜像预览");
    assert.notEqual(getComputedStyle(viewer.querySelector("video")).transform, "scaleX(-1)");
  }, async url => {
    if (url.endsWith("/devices")) return Response.json({ native: true, devices: [{ deviceId: "host-test" }] });
    if (url.endsWith("/open")) {
      opens++;
      return Response.json({ token: "test-camera", width: 1920, height: 1080, subscribers: 2, fresh: true });
    }
    if (url.endsWith("/close")) return new Response(null, { status: 204 });
    assert.fail("Unexpected camera request " + url);
  }, async () => {
    const { default: Capture } = await vite.ssrLoadModule("/src/annotation/Capture.tsx");
    return createElement(Capture, { onImported() {}, onDirty() {} });
  });
});
const geometry = () => document.querySelector(".camera-feed svg.preview-geometry");
const locatedBoard = {
  frameAgeMs: 0,
  imageSizePx: [960, 540],
  boardCornersPx: [[10, 10], [950, 10], [950, 530], [10, 530]],
  capacitors: ["blue", "green"].map((color, index) => {
    const x = 300 + index * 300;
    return {
      id: color + "_capacitor_front", centerPx: [x, 200],
      contourPx: [[x - 40, 200], [x, 160], [x + 40, 200], [x, 240]],
      pathPx: [[x - 40, 200], [x, 240], [x + 40, 200]],
    };
  }),
};

test("LAN inspection mirrors the host overlay without starting another recognition job", async t => {
  const base = "/api/v1/annotations/camera";
  const advance = ms => act(async () => t.mock.timers.tick(ms));
  let location = { ...locatedBoard, sampleId: 1 };
  const selected = { format: "MJPG", fps: 15, width: 1920, height: 1080, actualFormat: "MJPG", measuredFps: 14.9 };
  const captureTiming = {
    ...selected, driverFourcc: "MJPG", selected, trials: [selected], readMs: 62, encodeMs: 4, sendMs: 0.2,
    modes: [{ ...selected, minFps: 5, maxFps: 30 }],
  };
  await withCamera({}, async () => {
    Object.defineProperty(document.querySelector(".camera-feed img"), "naturalWidth", { value: 1280 });
    await advance(150);
    assert.ok(geometry());
    assert.match(document.querySelector(".preview-caption").textContent, /PCB · 蓝色电容 · 绿色电容/);
    assert.equal(findButton("实时标注"), undefined);
    const metrics = document.querySelector(".camera-metrics");
    assert.match(metrics.querySelector("summary").textContent, /主机采集 14.8 FPS.*1920×1080 MJPG.*定位 26 ms/);
    assert.match(metrics.textContent, /5–30 FPS/);
    assert.match(metrics.textContent, /14.9/);
    metrics.open = true;
    location = null;
    await advance(150);
    assert.equal(geometry(), null);
    assert.match(document.body.textContent, /等待主机开启实时标注/);
    location = { ...locatedBoard, sampleId: 2, boardCornersPx: null, capacitors: [] };
    await advance(500);
    assert.match(document.body.textContent, /未定位 PCB/);
    await advance(250);
    assert.equal(metrics.open, true);
    assert.match(metrics.querySelector("summary").textContent, /主机采集 15.0 FPS/);
    assert.doesNotMatch(metrics.querySelector("summary").textContent, /定位 26 ms/);
  }, async (url, init) => {
    if (url.endsWith("/sessions")) return Response.json({ sessions: [] });
    if (url.endsWith("/monitor")) return Response.json({ inspection: null });
    if (url === base + "/open") return Response.json({
      token: "annotation-test", fresh: true, fps: 14.8, processingMs: 26, captureTiming,
    });
    if (url === base + "/annotation-test/stats") return Response.json({ fresh: true, fps: 15, captureTiming });
    if (url === base + "/annotation-test/location") {
      assert.equal(init.method ?? "GET", "GET");
      return Response.json(location);
    }
    if (url.endsWith("/close")) return new Response(null, { status: 204 });
    assert.fail("Unexpected request " + url);
  }, async () => {
    const { InspectionPanel } = await vite.ssrLoadModule("/src/ui/InspectionPanel.tsx");
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    return createElement(InspectionPanel, { selection: { kind: "latest" }, simulation: false, frame: null });
  }, "http://192.168.1.20:8000/#monitor");
});

test("a LAN viewer can start shared tracking with MJPEG when WebRTC is unavailable", async t => {
  const base = "/api/v1/annotations/camera";
  let polls = 0;
  await withCamera({}, async () => {
    assert.match(document.body.textContent, /正在等待主机定位/);
    await act(async () => t.mock.timers.tick(200));
    assert.ok(geometry());
    assert.match(document.querySelector(".camera-metrics").textContent, /MJPEG 预览/);
    assert.equal(polls, 2);
    assert.ok(document.querySelector(".camera-feed img"));
  }, async url => {
    if (url.endsWith("/sessions")) return Response.json({ sessions: [] });
    if (url.endsWith("/monitor")) return Response.json({ inspection: null });
    if (url === base + "/open") return Response.json({
      token: "annotation-test", fresh: true, fps: 15, sharedTracking: true, webRtc: true,
    });
    if (url === base + "/annotation-test/tracking") {
      return Response.json(++polls === 1 ? null : { ...locatedBoard, sampleId: 1 });
    }
    if (url.endsWith("/close")) return new Response(null, { status: 204 });
    assert.fail("Unexpected request " + url);
  }, async () => {
    const { InspectionPanel } = await vite.ssrLoadModule("/src/ui/InspectionPanel.tsx");
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    return createElement(InspectionPanel, { selection: { kind: "latest" }, simulation: false, frame: null });
  }, "http://192.168.1.20:8000/#monitor");
});

async function renderCamera(announcements, timers) {
  const { CameraSystem } = await vite.ssrLoadModule("/src/vision/CameraSystem.tsx");
  const { CameraCapture } = await vite.ssrLoadModule("/src/vision/CameraCapture.tsx");
  timers.enable({ apis: ["setTimeout", "setInterval"] });
  return createElement(CameraSystem, {
    enabled: true, triggerId: null, onAnnouncement: event => announcements.push(event),
  }, createElement(CameraCapture, {
    reviewOnCapture: true, showImageCapture: true, onCaptured: () => assert.fail("An inspection was saved"),
  }));
}

test("browser annotations sample one JPEG at a time and ignore late responses after switch-off", async t => {
  const requests = [];
  const announcements = [];
  const draws = [];
  const advance = () => act(async () => t.mock.timers.tick(500));
  await withCamera({
    enumerateDevices: async () => [videoInput("inspection", "5MP USB Camera")],
    getUserMedia: async () => cameraStream("inspection"),
  }, async () => {
    const button = findButton("实时标注");
    assert.ok(button, "An online camera should offer live annotations");
    assert.equal(button.getAttribute("aria-pressed"), "true");
    const video = document.querySelector(".camera-feed video");
    window.HTMLCanvasElement.prototype.getContext = function () {
      return { drawImage: source => draws.push([source, this.width, this.height]) };
    };
    window.HTMLCanvasElement.prototype.toBlob = (callback, type) => callback(new Blob(["frame"], { type }));
    await advance();
    assert.equal(requests.length, 0);
    Object.defineProperties(video, {
      videoWidth: { value: 1920 }, videoHeight: { value: 1080 }, readyState: { value: 4 },
    });
    await act(async () => video.dispatchEvent(new window.Event("loadeddata")));
    await advance();
    await advance();
    assert.equal(requests.length, 1);
    assert.deepEqual(draws, [[video, 960, 540]]);
    const { url, options, resolve } = requests[0];
    assert.equal(url, "/api/v1/vision/preview-location");
    assert.equal(options.method, "POST");
    assert.equal(options.body.type, "image/jpeg");
    await act(async () => button.click());
    assert.equal(button.getAttribute("aria-pressed"), "false");
    await act(async () => resolve(Response.json(locatedBoard)));
    await advance();
    assert.equal(requests.length, 1);
    assert.equal(geometry(), null);
    assert.deepEqual(announcements, []);
  }, async (url, options) => {
    if (url.endsWith("/devices")) return Response.json({ native: false, devices: [] });
    if (url.endsWith("/capture-context")) return Response.json({ mode: "standalone", token: "standalone" });
    return new Promise(resolve => requests.push({ url, options, resolve }));
  }, () => renderCamera(announcements, t.mock.timers));
});

test("window resizing coalesces location polls and drops drag-delayed results without a false warning", async t => {
  let now = 0;
  const pending = [];
  t.mock.method(performance, "now", () => now);
  const advance = ms => act(async () => { now += ms; t.mock.timers.tick(ms); });
  const resize = () => window.dispatchEvent(new window.Event("resize"));
  const resolve = index => act(async () => pending[index](Response.json(locatedBoard)));
  await withCamera({}, async () => {
    const image = document.querySelector(".camera-feed img");
    Object.defineProperty(image, "naturalWidth", { value: 1920 });
    await advance(200);
    await resolve(0);
    await advance(150);
    resize();
    await advance(50);
    assert.equal(pending.length, 1);
    resize();
    await advance(180);
    assert.equal(pending.length, 2);
    for (const index of [1, 2]) {
      await advance(500);
      resize();
      await resolve(index);
      assert.doesNotMatch(document.body.textContent, /定位延迟/);
      await advance(50);
      assert.equal(pending.length, index + 2);
    }
    assert.equal(geometry(), null, "Old results still expire while dragging");
    await resolve(3);
    assert.ok(geometry());
    for (let i = 0; i < 4; i++) {
      resize();
      await advance(100);
    }
    assert.equal(pending.length, 5, "Long drags keep sampling");
    await resolve(4);
    assert.ok(geometry());
  }, async url => {
    if (url.includes("/preview-location?")) return new Promise(resolve => pending.push(resolve));
    if (url.endsWith("/devices")) return Response.json({ native: true, devices: [{ deviceId: "camera" }] });
    if (url.endsWith("/open")) return Response.json({ token: "test-camera", label: "USB Camera" });
    if (url.endsWith("/stats")) return Response.json({ fresh: true });
    if (url.endsWith("/capture-context")) return Response.json({ mode: "standalone" });
    if (url.endsWith("/close")) return new Response(null, { status: 204 });
    assert.fail("Unexpected request " + url);
  }, () => renderCamera([], t.mock.timers));
});

test("hosted annotations follow the live camera and clear on loss without affecting image capture", async t => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
  const calls = [];
  const announcements = [];
  const previews = [];
  const diagnostics = [];
  // Polling and the overlay expiry must use the same clock.
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const advance = (ms = 200) => act(async () => {
    now += ms;
    t.mock.timers.tick(ms);
  });

  await withCamera({ enumerateDevices: async () => [] }, async () => {
    const image = document.querySelector(".camera-feed img");
    await advance();
    assert.equal(previews.length, 0);
    Object.defineProperties(image, { naturalWidth: { value: 1920 }, naturalHeight: { value: 1080 } });
    await act(async () => image.dispatchEvent(new window.Event("load")));
    await advance();
    assert.equal(previews.length, 1);
    assert.equal(previews[0].method, "POST");
    assert.equal(previews[0].body, undefined);
    await act(async () => previews[0].resolve(Response.json(locatedBoard)));
    assert.ok(geometry(), "A located board should appear over the preview");
    assert.equal(geometry().getAttribute("viewBox"), "0 0 960 540");
    assert.match(geometry().textContent, /蓝色电容/);
    assert.match(geometry().textContent, /绿色电容/);
    await advance(200);
    assert.equal(previews.length, 2);
    const partial = { ...locatedBoard, capacitors: locatedBoard.capacitors.slice(1) };
    await act(async () => previews[1].resolve(Response.json(partial)));
    assert.match(geometry().textContent, /蓝色电容/, "Keep the last detection until its own expiry");
    assert.match(geometry().textContent, /绿色电容/);
    await advance();
    assert.ok(geometry());
    const lost = { imageSizePx: [960, 540], boardCornersPx: null, capacitors: [], frameAgeMs: 0 };
    await act(async () => previews[2].resolve(Response.json(lost)));
    assert.ok(geometry());
    await advance(200);
    assert.match(geometry().textContent, /蓝色电容/);
    assert.match(geometry().textContent, /绿色电容/);
    await act(async () => previews[3].resolve(Response.json(lost)));
    assert.equal(geometry(), null, "The second missing board clears all geometry");
    await advance(200);
    await act(async () => previews[4].resolve(Response.json({ ...locatedBoard, frameAgeMs: 300 })));
    assert.ok(geometry());
    await advance(200);
    assert.ok(geometry(), "Processing time must not consume the display window");
    await advance(700);
    assert.equal(geometry(), null, "A stalled request must not keep stale marks");

    // The hosted frame was sampled after queueing, not when the request began.
    await act(async () => previews[5].resolve(Response.json({ ...locatedBoard, beforeSampleMs: 500 })));
    assert.ok(geometry());
    for (let i = 6; i <= 7; i++) {
      await advance(200);
      await advance(500);
      await act(async () => previews[i].resolve(Response.json(locatedBoard)));
      assert.equal(Boolean(geometry()), i === 6, "One late result cannot displace the last good overlay");
      assert.equal(document.body.textContent.includes("定位延迟"), i === 7);
    }
    await advance(200);
    await act(async () => previews[8].resolve(Response.json(locatedBoard)));
    assert.ok(geometry());
    assert.doesNotMatch(document.body.textContent, /定位延迟/);

    const button = findButton("图像采集");
    assert.equal(button.nextElementSibling, findButton("拍照"));
    assert.equal(button.disabled, false);
    await act(async () => button.click());
    const dialog = document.querySelector('[role="dialog"]');
    assert.match(dialog.textContent, /图像采集/);
    const src = dialog.querySelector('img[alt="当前相机画面"]').getAttribute("src");
    assert.deepEqual(new Uint8Array(await resolveObjectURL(src).arrayBuffer()), jpeg);
    assert.equal(diagnostics.length, 1);
    assert.deepEqual(new Uint8Array(await diagnostics[0].body.arrayBuffer()), jpeg);
    const result = { ...locatedBoard, analysisSizePx: [960, 540], score: 46, retake: true,
      focus: 32, exposure: "正常", suggestions: ["请重新对焦。"], layers: { blur: "test" }, blurPct: 12, anchorsPx: { blur: [240, 190] }, metadata: {} };
    await act(async () => diagnostics[0].resolve(Response.json(result)));
    assert.match(dialog.textContent, /建议重新采集/);
    assert.match(dialog.textContent, /请重新对焦/);
    assert.equal(announcements.length, 1);
    assert.equal(announcements[0].kind, "diagnostic");
    assert.match(announcements[0].text, /电路板区域采集质量46分/);
    async function loadPhoto() {
      const photo = dialog.querySelector('img[alt="当前相机画面"]');
      Object.defineProperties(photo, { naturalWidth: { value: 1920 }, naturalHeight: { value: 1080 } });
      await act(async () => photo.dispatchEvent(new window.Event("load")));
    }
    await loadPhoto();
    assert.match(dialog.querySelector(".diagnostic-mark").textContent, /疑似模糊12%/);
    await act(async () => findButton("原图").click());
    assert.equal(dialog.querySelector(".diagnostic-overlay"), null);
    await act(async () => findButton("重播标注").click());
    await loadPhoto();
    assert.equal(dialog.querySelectorAll(".diagnostic-mark").length, 1);
    assert.equal(diagnostics.length, 1);
    assert.equal(announcements.length, 1);
    await act(async () => findButton("播报诊断").click());
    assert.equal(announcements.length, 2);
    await act(async () => findButton("重新采集").click());
    assert.equal(resolveObjectURL(src), undefined);
    const next = dialog.querySelector('img[alt="当前相机画面"]').getAttribute("src");
    assert.notEqual(next, src);
    assert.equal(diagnostics.length, 2);
    const scene = { ...result, boardCornersPx: null, score: 91, focus: 90, retake: false,
      suggestions: [], layers: {}, anchorsPx: {}, blurPct: 0 };
    await act(async () => diagnostics[1].resolve(Response.json(scene)));
    await loadPhoto();
    assert.match(dialog.textContent, /分析范围 · 全图/);
    assert.doesNotMatch(dialog.textContent, /电路板|PCB|焊盘|板上/);
    assert.equal(dialog.querySelector(".diagnostic-outline"), null);
    assert.match(announcements[2].text, /^全图采集质量91分/);
    assert.doesNotMatch(announcements[2].text, /电路板|PCB|重采|重新采集/);
    await act(async () => findButton("重新采集").click());
    await act(async () => diagnostics[2].resolve(Response.json({ detail: "无法读取照片" }, { status: 422 })));
    assert.match(dialog.textContent, /无法读取照片/);
    await act(async () => findButton("重新分析").click());
    assert.equal(diagnostics[3].body, diagnostics[2].body);
    assert.equal(dialog.querySelector('[aria-label="关闭照片预览"]')?.tagName, "BUTTON");
    await act(async () => dialog.querySelector('[aria-label="关闭照片预览"]').click());
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(resolveObjectURL(next), undefined);
    assert.equal(diagnostics[3].signal.aborted, true);
    await act(async () => diagnostics[3].resolve(Response.json(result)));
    assert.deepEqual(calls.filter(([url]) => !/\/(devices|open|capture-context|stats)$/.test(url)),
      Array(3).fill(["/api/v1/vision/camera/test-camera/frame", "GET"]));
    assert.equal(announcements.length, 3, "Closed previews must not announce late analyses");
  }, async (url, options) => {
    if (url === "/api/v1/vision/image-diagnostics") {
      assert.equal(options.method, "POST");
      return new Promise(resolve => diagnostics.push({ ...options, resolve }));
    }
    if (url === "/api/v1/vision/preview-location?camera=test-camera") {
      return new Promise(resolve => previews.push({ ...options, resolve }));
    }
    calls.push([url, options?.method ?? "GET"]);
    if (url.endsWith("/devices")) return Response.json({ native: true, devices: [{ deviceId: "camera", label: "USB Camera" }] });
    if (url.endsWith("/open")) return Response.json({ token: "test-camera", label: "USB Camera" });
    if (url.endsWith("/capture-context")) return Response.json({ mode: "standalone", token: "standalone", cycleId: null });
    if (url.endsWith("/stats")) return Response.json({ fresh: true });
    if (url.endsWith("/frame")) return new Response(jpeg, { headers: { "Content-Type": "image/jpeg" } });
    if (url.endsWith("/close")) return new Response(null, { status: 204 });
    assert.fail(`Unexpected camera request ${url}`);
  }, () => renderCamera(announcements, t.mock.timers));
});

test("robot manual panel shows a silent precheck without blocking or changing the verdict", async t => {
  const announcements = [], checks = [], decisions = [], records = [];
  let manualReview = true;
  const readyPhoto = async () => {
    await act(async () => findButton("拍照").click());
    const photo = document.querySelector(".manual-inspection-photo img");
    await act(async () => photo.dispatchEvent(new window.Event("load")));
    assert.equal(findButton("OK 合格").disabled, false);
    assert.equal(findButton("NG 不合格").disabled, false);
  };
  await withCamera({ enumerateDevices: async () => [] }, async () => {
    await readyPhoto();
    assert.equal(checks.length, 1);
    assert.deepEqual(decisions, []);
    assert.deepEqual(announcements, []);
    const text = "绿色电容右侧疑似断胶，请质量人员复核。";
    await act(async () => checks[0].resolve(Response.json({ text, overlay: "data:image/jpeg;base64,AAAA" })));
    assert.deepEqual(announcements, []);
    assert.ok(document.querySelector(".manual-inspection-precheck").textContent.includes(text));
    await act(async () => findButton("查看标注").click());
    assert.ok(document.querySelector(".manual-inspection-marks"));
    await act(async () => findButton("查看原图").click());
    assert.equal(document.querySelector(".manual-inspection-marks"), null);
    await act(async () => findButton("OK 合格").click());
    assert.deepEqual(decisions, ["ok"]);
    assert.deepEqual(announcements, []);
    assert.equal(records[0].captures[0].status, "ok");

    await readyPhoto();
    await act(async () => findButton("NG 不合格").click());
    assert.equal(checks[1].signal.aborted, true);
    await act(async () => checks[1].resolve(Response.json({ text: "过期" })));
    assert.deepEqual(announcements, []);
    assert.deepEqual(decisions, ["ok", "ng"]);

    await readyPhoto();
    await act(async () => checks[2].resolve(Response.json({ detail: "不可用" }, { status: 503 })));
    assert.deepEqual(announcements, []);
    assert.match(document.querySelector(".manual-inspection-precheck").textContent, /暂不可用，请质量人员复核/);
    await act(async () => findButton("取消").click());
    assert.deepEqual(decisions, ["ok", "ng"]);
    manualReview = false;
    await readyPhoto();
    assert.equal(checks.length, 3);
    assert.equal(announcements.at(-1).text, "拍照完成，请人工判定。");
  }, async (url, options) => {
    if (url.endsWith("/devices")) return Response.json({ native: true, devices: [{ deviceId: "camera", label: "USB Camera" }] });
    if (url.endsWith("/open")) return Response.json({ token: "test-camera", label: "USB Camera" });
    if (url.endsWith("/capture-context")) return Response.json({ mode: "standalone", token: "standalone", manualReview });
    if (url.endsWith("/stats")) return Response.json({ fresh: true });
    if (url.endsWith("/frame")) return new Response("frame", { headers: { "Content-Type": "image/jpeg" } });
    if (url.endsWith("/close")) return new Response(null, { status: 204 });
    if (url.endsWith("?binding=standalone")) {
      assert.equal(await options.body.text(), "frame");
      return Response.json({ imageUrl: "/pending/image", presetImages: { ok: "/preset/ok", ng: "/preset/ng" } });
    }
    if (url.endsWith("/precheck")) return new Promise(resolve => checks.push({ resolve, signal: options.signal }));
    if (url.endsWith("/verdict")) {
      const { verdict } = JSON.parse(options.body);
      decisions.push(verdict);
      return Response.json({ workpiece: "A", captures: [{ status: verdict }] });
    }
    assert.fail(url);
  }, async () => {
    const { CameraSystem } = await vite.ssrLoadModule("/src/vision/CameraSystem.tsx");
    const { CameraCapture } = await vite.ssrLoadModule("/src/vision/CameraCapture.tsx");
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    return createElement(CameraSystem, {
      enabled: true, triggerId: null, onAnnouncement: event => announcements.push(event),
    }, createElement(CameraCapture, { reviewOnCapture: true, onCaptured: record => records.push(record) }));
  });
});

for (const source of ["camera", "staged", "presets"]) {
  test("manual PLC trigger skips precheck and preserves original prompts for " + source, async t => {
    const announcements = [], verdicts = [];
    let prechecks = 0;
    await withCamera({ enumerateDevices: async () => [] }, async () => {
      await act(async () => t.mock.timers.tick(1700));
      if (source !== "presets") {
        const photo = document.querySelector(".manual-inspection-photo img");
        await act(async () => photo.dispatchEvent(new window.Event("load")));
      }
      assert.equal(prechecks, 0);
      assert.equal(document.querySelector(".manual-inspection-precheck"), null);
      assert.deepEqual(announcements.map(item => item.text),
        source === "camera" ? ["正在质检。", "拍照完成，请人工判定。"] : []);
      assert.deepEqual(verdicts, []);
      await act(async () => findButton("NG 不合格").click());
      assert.deepEqual(verdicts, ["ng"]);
    }, async (url, options) => {
      if (url.endsWith("/devices")) return Response.json({ native: true, devices: [{ deviceId: "camera", label: "USB Camera" }] });
      if (url.endsWith("/open")) return Response.json({ token: "test-camera", label: "USB Camera" });
      if (url.endsWith("/stats")) return Response.json({ fresh: true });
      if (url.endsWith("/frame")) return new Response("frame", { headers: { "Content-Type": "image/jpeg" } });
      if (url.endsWith("/close")) return new Response(null, { status: 204 });
      if (url.endsWith("/capture-context")) return Response.json({ triggerId: "abc", token: "visit", manualReview: true });
      if (url.endsWith("/manual-inspections/abc")) {
        const imageUrl = source === "staged" || options.method === "POST" ? "/staged/image" : null;
        return Response.json({ imageUrl, decided: false, presetImages: { ok: "/preset/ok", ng: "/preset/ng" } });
      }
      if (url.endsWith("/manual-inspections/abc/precheck")) {
        prechecks++;
        return Response.json({ text: "疑似溢胶，请质量人员复核。" });
      }
      if (url.endsWith("/manual-inspections/abc/verdict")) {
        verdicts.push(JSON.parse(options.body).verdict);
        return Response.json({});
      }
      assert.fail(url);
    }, async () => {
      const { CameraSystem } = await vite.ssrLoadModule("/src/vision/CameraSystem.tsx");
      t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
      return createElement(CameraSystem, { enabled: source === "camera", triggerId: "abc", onAnnouncement: item => announcements.push(item) });
    });
  });
}

test("capture ZIP exports only checked camera frames and restores them without uploading", async t => {
  const jpeg = await readFile(new URL("../server/vision_samples/pcb-capacitors-before.jpg", import.meta.url));
  const original = Object.getOwnPropertyDescriptor(globalThis, "Image");
  globalThis.Image = class {
    naturalWidth = 640;
    naturalHeight = 480;
    async decode() {}
  };
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "Image", original);
    else delete globalThis.Image;
  });
  await withCamera({}, async () => {
    let download;
    window.HTMLAnchorElement.prototype.click = function () {
      download = new File([resolveObjectURL(this.href)], this.download);
      URL.revokeObjectURL(this.href);
    };
    const click = name => act(async () => findButton(name).click());
    await click("实时相机");
    assert.ok(findButton("导出 ZIP").disabled);
    const compression = document.querySelector("#lc-compression");
    assert.match(compression.textContent, /轻度 · 1920 × 1080/);
    window.HTMLElement.prototype.scrollIntoView = () => {};
    await act(async () => compression.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await act(async () => [...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes("不压缩")).click());
    const shutter = document.querySelector(".lc-action");
    for (let i = 0; i < 3; i++) await act(async () => shutter.click());
    assert.equal(document.querySelectorAll(".lc-shot").length, 3);
    await act(async () => document.querySelector(".lc-shot input").click());
    await click("导出 ZIP");
    assert.match(download.name, /\.zip$/);
    const { unpackPhotos } = await vite.ssrLoadModule("/src/annotation/captureArchive.ts");
    const { photos } = await unpackPhotos(download);
    assert.equal(photos.length, 2);
    for (const photo of photos) assert.deepEqual(Buffer.from(await photo.arrayBuffer()), jpeg);
    const input = document.querySelector('.lc-tray input[type="file"]');
    Object.defineProperty(input, "files", { value: [download] });
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
    assert.equal(document.querySelectorAll(".lc-shot").length, 5);
    assert.equal(document.querySelectorAll(".lc-shot input:checked").length, 4);

    const previousBitmap = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
    let closed = 0;
    globalThis.createImageBitmap = async () => ({ width: 1920, height: 1080, close() { closed++; } });
    t.after(() => {
      if (previousBitmap) Object.defineProperty(globalThis, "createImageBitmap", previousBitmap);
      else delete globalThis.createImageBitmap;
    });
    const encoded = [];
    window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {} });
    window.HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      encoded.push([this.width, this.height, type, quality]);
      callback(new Blob(["compressed"], { type }));
    };
    window.HTMLElement.prototype.scrollIntoView = () => {};
    for (const mode of ["轻度", "标准", "小图"]) {
      await act(async () => compression.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      const item = [...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes(mode));
      await act(async () => item.click());
      await act(async () => shutter.click());
    }
    assert.deepEqual(encoded, [
      [1920, 1080, "image/jpeg", 0.85],
      [1280, 720, "image/jpeg", 0.82],
      [960, 540, "image/jpeg", 0.78],
    ]);
    assert.equal(closed, 3);
    const shots = document.querySelectorAll(".lc-shot img");
    assert.equal(shots.length, 8);
    assert.deepEqual(Buffer.from(await resolveObjectURL(shots[0].src).arrayBuffer()), jpeg);
    assert.equal(await resolveObjectURL(shots[7].src).text(), "compressed");
  }, async url => {
    if (url.endsWith("/devices")) return Response.json({ native: true, devices: [{ deviceId: "host-test" }] });
    if (url.endsWith("/open")) return Response.json({ token: "test-camera", width: 1920, height: 1080, fresh: true });
    if (url.endsWith("/frame")) return new Response(jpeg, { headers: { "Content-Type": "image/jpeg" } });
    if (url.endsWith("/close")) return new Response(null, { status: 204 });
    assert.fail("Unexpected request " + url);
  }, async () => {
    const { default: Capture } = await vite.ssrLoadModule("/src/annotation/Capture.tsx");
    return createElement(Capture, { onImported() { assert.fail(); }, onDirty() {} });
  });
});

test("photo ZIP handles duplicate names, nested folders, metadata and invalid archives", async () => {
  const { packPhotos, unpackPhotos } = await vite.ssrLoadModule("/src/annotation/captureArchive.ts");
  const { zipSync } = await import("fflate");
  const png = await readFile(new URL("../server/vision_samples/pcb-capacitors-reference.png", import.meta.url));
  const photo = new File([png], "样图.png");
  const packed = await packPhotos([photo, photo], () => {});
  const { photos } = await unpackPhotos(packed);
  assert.deepEqual(photos.map(f => f.name), ["样图.png", "样图_2.png"]);
  assert.deepEqual(Buffer.from(await photos[1].arrayBuffer()), png);
  const archive = entries => new File([zipSync(entries)], "archive.zip");
  const nested = await unpackPhotos(archive({
    "images/1.PNG": png, "__MACOSX/._1.PNG": png, "readme.txt": new Uint8Array(1),
    "empty.jpg": new Uint8Array(),
  }));
  assert.deepEqual(nested.photos.map(f => f.name), ["1.PNG"]);
  assert.equal(nested.skipped, 1);
  await assert.rejects(unpackPhotos(archive({})), /没有可用/);
  await assert.rejects(unpackPhotos(new File(["broken"], "broken.zip")), /无法解压/);
  await assert.rejects(packPhotos(Array(501).fill(photo), () => {}), /分批/);
});
