import assert from "node:assert/strict";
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
}, render) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1:5173/", pretendToBeVisual: true });
  dom.window.HTMLMediaElement.prototype.play = async () => {};
  Object.defineProperty(dom.window.navigator, "mediaDevices", { value: new EventTarget() });
  Object.assign(dom.window.navigator.mediaDevices, media);
  const environment = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    CustomEvent: dom.window.CustomEvent, MutationObserver: dom.window.MutationObserver, NodeFilter: dom.window.NodeFilter,
    HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element, Node: dom.window.Node, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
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

test("an authorized USB device reconnects without starting macOS capture", async () => {
  const stream = cameraStream("inspection");
  await withCamera({
    enumerateDevices: async () => [videoInput("inspection", "5MP USB Camera")],
    getUserMedia: async () => stream,
  }, async ({ current }) => {
    assert.equal(current().stream, stream);
    assert.equal(current().canCapture, true);
  }, async () => assert.fail("The browser already has access to the USB camera"));
});

test("image capture previews the current frame without creating an inspection or an announcement", async () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
  const calls = [];
  const announcements = [];
  const findButton = text => Array.from(document.querySelectorAll("button")).find(button => button.textContent.trim() === text);

  await withCamera({ enumerateDevices: async () => [] }, async () => {
    const button = findButton("图像采集");
    assert.equal(button.nextElementSibling, findButton("拍照"));
    assert.equal(button.disabled, false);
    calls.length = 0;
    await act(async () => button.click());
    const dialog = document.querySelector('[role="dialog"]');
    assert.match(dialog.textContent, /图像采集/);
    const src = dialog.querySelector('img[alt="当前相机画面"]').getAttribute("src");
    assert.deepEqual(new Uint8Array(await resolveObjectURL(src).arrayBuffer()), jpeg);
    assert.equal(dialog.querySelector('[aria-label="关闭照片预览"]')?.tagName, "BUTTON");
    await act(async () => dialog.querySelector('[aria-label="关闭照片预览"]').click());
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(resolveObjectURL(src), undefined);
    assert.deepEqual(calls.filter(([url]) => !url.endsWith("/capture-context") && !url.endsWith("/stats")),
      [["/api/v1/vision/camera/test-camera/frame", "GET"]]);
    assert.deepEqual(announcements, []);
  }, async (url, options) => {
    calls.push([url, options?.method ?? "GET"]);
    if (url.endsWith("/devices")) return Response.json({ native: true, devices: [{ deviceId: "camera", label: "USB Camera" }] });
    if (url.endsWith("/open")) return Response.json({ token: "test-camera", label: "USB Camera" });
    if (url.endsWith("/capture-context")) return Response.json({ mode: "standalone", token: "standalone", cycleId: null });
    if (url.endsWith("/stats")) return Response.json({ fresh: true });
    if (url.endsWith("/frame")) return new Response(jpeg, { headers: { "Content-Type": "image/jpeg" } });
    if (url.endsWith("/close")) return new Response(null, { status: 204 });
    assert.fail(`Unexpected camera request ${url}`);
  }, async () => {
    const { CameraSystem } = await vite.ssrLoadModule("/src/vision/CameraSystem.tsx");
    const { CameraCapture } = await vite.ssrLoadModule("/src/vision/CameraCapture.tsx");
    return createElement(CameraSystem, {
      enabled: true, triggerId: null, onAnnouncement: event => announcements.push(event),
    }, createElement(CameraCapture, {
      reviewOnCapture: true, showImageCapture: true, onCaptured: () => assert.fail("An inspection was saved"),
    }));
  });
});
