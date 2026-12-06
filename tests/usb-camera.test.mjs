import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

let vite;
let useUsbCamera;

before(async () => {
  vite = await createServer({
    configFile: false, cacheDir: "node_modules/.vite-usb-camera-test", appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false, hmr: false, watch: null },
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
}) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://127.0.0.1:5173/" });
  dom.window.HTMLMediaElement.prototype.play = async () => {};
  Object.defineProperty(dom.window.navigator, "mediaDevices", { value: new EventTarget() });
  Object.assign(dom.window.navigator.mediaDevices, media);
  const environment = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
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
    await act(async () => root.render(createElement(Preview)));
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
