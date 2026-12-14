"""Exercise shared capture without opening any physical camera."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import os
from threading import Event
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

import cv2
from fastapi import HTTPException, Request
import numpy as np

from server import vision_camera as api, windows_camera, windows_camera_modes as modes
from server.vision import CAPACITOR_REFERENCE

DEVICE = {"uid": "camera", "label": "USB Camera", "width": 1920, "height": 1080}
OPEN = api.OpenRequest(deviceId="host-camera")
LOCAL = Request({"type": "http", "client": ("127.0.0.1", 1010), "headers": [(b"host", b"localhost")]})


class CameraTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(api, "_active", None))
        self.enterContext(patch.object(api, "NATIVE", True))
        self.enterContext(patch.object(api, "helper", return_value=None))
        self.enterContext(patch.object(api, "discover", return_value=[DEVICE]))
        self.photo = CAPACITOR_REFERENCE.read_bytes()

    def tearDown(self):
        if api._active:
            api._active.stop.set()
            api._active.thread.join(timeout=1)

    def test_parallel_subscribers_close_independently_and_reopen(self):
        starts = []

        def fake_capture(camera, deadline):
            starts.append(camera)
            camera.publish(self.photo)
            camera.stop.wait(5)

        with patch.object(api.Camera, "capture_once", fake_capture):
            with ThreadPoolExecutor(2) as pool:
                sessions = list(pool.map(lambda _: api.open_camera(OPEN, LOCAL), range(2)))
            a, b = (result["token"] for result in sessions)
            self.assertNotEqual(a, b)
            self.assertEqual(len(starts), 1)
            self.assertEqual(api.stats(a, LOCAL)["subscribers"], 2)
            self.assertEqual(api.devices(LOCAL)["devices"][0]["deviceId"], OPEN.deviceId)
            with self.assertRaises(HTTPException) as conflict:
                api.open_camera(api.OpenRequest(deviceId="host-other"), LOCAL)
            self.assertEqual(conflict.exception.status_code, 409)
            self.assertIs(api.get_frame(a, LOCAL).body, api.get_frame(b, LOCAL).body)
            api.close_camera(a, LOCAL)
            api.close_camera(a, LOCAL)
            with self.assertRaises(HTTPException) as revoked:
                api.get_frame(a, LOCAL)
            self.assertEqual(revoked.exception.status_code, 404)
            self.assertEqual(api.stats(b, LOCAL)["subscribers"], 1)
            self.assertIs(api.get_frame(b, LOCAL).body, self.photo)
            api.close_camera(b, LOCAL)
            self.assertFalse(starts[0].thread.is_alive())
            api.open_camera(OPEN, LOCAL)
            self.assertEqual(len(starts), 2)

    def test_preview_waits_for_a_new_exposure_without_blocking_snapshots(self):
        camera = api.Camera(None, DEVICE)
        camera.publish(b"old")
        camera.frame_times[-1] -= 0.18
        waiting = Event()
        wait = camera.new_frame.wait

        def observe(timeout):
            waiting.set()
            return wait(timeout)

        with patch.object(camera.new_frame, "wait", observe), ThreadPoolExecutor(1) as pool:
            preview = pool.submit(camera.frame_with_age, 0.4, prefer_fresh=True)
            self.assertTrue(waiting.wait(1))
            self.assertEqual(camera.frame(), b"old")
            camera.publish(b"new")
            self.assertEqual(preview.result(timeout=1)[0], b"new")

    def test_slow_preview_skips_old_frames_and_does_not_block_snapshots(self):
        camera = api.Camera(None, DEVICE)
        second = camera.subscribe()
        camera.publish(self.photo)

        async def pull(stream):
            header, body, end = await anext(stream), await anext(stream), await anext(stream)
            self.assertIn(str(len(body)).encode(), header)
            self.assertEqual(end, b"\r\n")
            return body

        async def run():
            fast = camera.preview(camera.token, 30)
            slow = camera.preview(second, 15)
            self.assertIs(await pull(fast), self.photo)
            self.assertIs(await pull(slow), self.photo)
            camera.publish(b"frame 2")
            self.assertEqual(await pull(fast), b"frame 2")
            for i in range(3, 100):
                camera.publish(str(i).encode())
                self.assertEqual(camera.frame(), str(i).encode())
            self.assertIs(await pull(slow), camera.frame())
            self.assertEqual(await pull(fast), b"99")
            camera.unsubscribe(second)
            with self.assertRaises(StopAsyncIteration):
                await anext(slow)
            self.assertFalse(camera.stop.is_set())
            await fast.aclose()

        asyncio.run(run())

    def test_lan_viewers_share_one_720p_encode_and_keep_full_resolution_capture(self):
        camera = api.Camera(None, DEVICE)
        camera.publish(self.photo)
        tokens = [camera.subscribe("annotation-") for _ in range(10)]

        async def pull(stream):
            await anext(stream)
            body = await anext(stream)
            self.assertEqual(await anext(stream), b"\r\n")
            return body

        async def run():
            local = camera.preview(camera.token, 30)
            streams = [camera.preview(token, 8) for token in tokens]
            with patch.object(api, "encode_lan_preview", wraps=api.encode_lan_preview) as encode:
                self.assertIs(await pull(local), self.photo)
                encode.assert_not_called()
                frames = await asyncio.gather(*(pull(stream) for stream in streams))
                self.assertEqual(encode.call_count, 1)
                self.assertTrue(all(frame is frames[0] for frame in frames))
                image = cv2.imdecode(np.frombuffer(frames[0], np.uint8), cv2.IMREAD_COLOR)
                self.assertEqual(image.shape[:2], (720, 1280))
                self.assertLess(len(frames[0]), len(self.photo))
                self.assertIs(camera.frame(), self.photo)
                for i in range(10):
                    camera.publish(self.photo)
                await asyncio.gather(*(pull(stream) for stream in streams))
                self.assertEqual(encode.call_count, 2)
                self.assertEqual(camera.lan_sequence, camera.sequence)
                for stream in [local, *streams]:
                    await stream.aclose()
                camera.publish(self.photo)
                await asyncio.sleep(0.15)
                self.assertEqual(encode.call_count, 2)

        asyncio.run(run())

    def test_lan_preview_preserves_aspect_ratio_and_skips_invalid_frames(self):
        for shape, expected in [((480, 640), (480, 640)), ((1200, 1600), (720, 960))]:
            data = cv2.imencode(".jpg", np.zeros(shape, np.uint8))[1].tobytes()
            preview = api.encode_lan_preview(data)
            image = cv2.imdecode(np.frombuffer(preview, np.uint8), cv2.IMREAD_COLOR)
            self.assertEqual(image.shape[:2], expected)
        self.assertIsNone(api.encode_lan_preview(b"invalid"))

    def test_expired_tokens_and_stale_frames(self):
        camera = api.Camera(None, DEVICE)
        camera.publish(self.photo)
        second = camera.subscribe()
        camera.clients[second] -= api.IDLE_SECONDS + 1
        self.assertFalse(camera.idle(camera.clients[camera.token]))
        self.assertFalse(camera.touch(second))
        camera.frame_times.clear()
        self.assertFalse(camera.stats()["fresh"])
        with self.assertRaises(HTTPException):
            camera.frame()
        camera.publish(self.photo)
        self.assertTrue(camera.stats()["fresh"])
        self.assertTrue(camera.idle(camera.clients[camera.token] + api.IDLE_SECONDS + 1))
        self.assertTrue(camera.stop.is_set())

    def test_both_subscribers_recover_without_serving_the_old_frame(self):
        unplug, reconnecting, plug, recovered = (Event() for _ in range(4))

        def cycle(camera, deadline):
            if deadline is None:
                camera.publish(self.photo)
                unplug.wait(3)
                return "simulated disconnect"
            reconnecting.set()
            plug.wait(3)
            camera.publish(b"new frame")
            recovered.set()
            camera.stop.wait(3)

        with patch.object(api.Camera, "capture_once", cycle), self.assertLogs(api.logger, "WARNING"):
            tokens = [api.open_camera(OPEN, LOCAL)["token"] for _ in range(2)]
            unplug.set()
            self.assertTrue(reconnecting.wait(2))
            for token in tokens:
                self.assertTrue(api.stats(token, LOCAL)["recovering"])
                with self.assertRaises(HTTPException) as stale:
                    api.get_frame(token, LOCAL)
                self.assertEqual(stale.exception.status_code, 503)
            plug.set()
            self.assertTrue(recovered.wait(2))
            for token in tokens:
                self.assertEqual(api.stats(token, LOCAL)["subscribers"], 2)
                self.assertEqual(api.get_frame(token, LOCAL).body, b"new frame")

    def test_remote_request_cannot_open_or_subscribe(self):
        request = Request({"type": "http", "client": ("192.0.2.1", 80), "headers": [(b"host", b"localhost")]})
        self.assertFalse(api.devices(request)["native"])
        for handler, arg in [(api.open_camera, OPEN), (api.preview, "bad"), (api.get_frame, "bad"),
                             (api.stats, "bad"), (api.close_camera, "bad")]:
            with self.assertRaises(HTTPException) as denied:
                handler(arg, request)
            self.assertEqual(denied.exception.status_code, 403)

    def single_mode(self, measured, options=(("MJPG", 30),)):
        self.enterContext(patch.object(modes, "supported_modes", return_value=[]))
        self.enterContext(patch.object(modes, "candidates", return_value=options))
        self.enterContext(patch.object(modes, "measure", return_value=measured))

    def test_windows_timing_separates_driver_wait_encoding_and_pipe(self):
        self.single_mode((640, 480, 4))
        driver = Mock()
        driver.set.side_effect = lambda prop, value: prop != cv2.CAP_PROP_FPS
        driver.get.side_effect = [cv2.VideoWriter_fourcc(*"MJPG")] * 2 + [4.0]
        image = np.zeros((480, 640, 3), dtype=np.uint8)
        driver.read.side_effect = [(True, image)] * 8 + [(False, None)]
        ticks = [0]
        for i in range(8):
            ticks.extend(i * .25 + dt for dt in (0, .23, .23, .245, .25))
        ticks.extend([2, 2])
        output = Mock()
        with (patch.object(windows_camera, "discover", return_value=[{**DEVICE, "index": 1}]),
              patch.object(cv2, "VideoCapture", return_value=driver),
              patch.object(cv2, "setNumThreads"),
              patch.object(windows_camera, "perf_counter", side_effect=ticks)):
            windows_camera.capture(DEVICE["uid"], output)
        packets = [call.args[0] for call in output.send_bytes.call_args_list]
        report, = [p for p in packets if isinstance(p, bytes) and p.startswith(b"perf")]
        timing = json.loads(report[4:])
        self.assertEqual(timing["selected"]["measuredFps"], 4)
        self.assertEqual((timing["driverFourcc"], timing["driverFps"]), ("MJPG", 4))
        self.assertTrue(timing["mjpgActive"])
        self.assertFalse(timing["setAccepted"]["fps"])
        self.assertEqual((timing["width"], timing["height"], timing["frames"]), (640, 480, 8))
        self.assertEqual((timing["readMs"], timing["encodeMs"], timing["sendMs"]), (230, 15, 5))

        camera = api.Camera(None, DEVICE)
        context = Mock()
        reader = Mock()
        reader.recv_bytes.side_effect = [report, self.photo, EOFError()]
        context.Pipe.return_value = reader, Mock()
        with patch.object(api.multiprocessing, "get_context", return_value=context):
            camera.windows_capture(None)
        self.assertEqual(camera.sequence, 1)
        self.assertEqual(camera.stats()["captureTiming"], timing)
        camera.frame_times.clear()
        self.assertNotIn("captureTiming", camera.stats())

    def test_only_recent_location_timing_is_shared_with_camera_subscribers(self):
        camera = api.Camera(None, DEVICE)
        camera.publish(self.photo)
        camera.preview_location = (camera.frame_times[-1], {"processingMs": 26})
        self.assertEqual(camera.stats()["processingMs"], 26)
        camera.preview_location = (camera.frame_times[-1] - 2, {"processingMs": 26})
        self.assertNotIn("processingMs", camera.stats())

    def test_windows_mjpg_passthrough_preserves_original_bytes(self):
        advertised = [dict(format="MJPG", width=1920, height=1080, minFps=15, maxFps=30)]
        native = Mock(fps=30.0)
        native.read.side_effect = [(True, self.photo)] * 21 + [(False, None)]
        output = Mock()
        with (patch.object(windows_camera, "discover", return_value=[{**DEVICE, "index": 1}]),
              patch.object(modes, "supported_modes", return_value=advertised),
              patch.object(modes, "open_mjpeg", return_value=native),
              patch.object(cv2, "VideoCapture") as opencv,
              patch.object(cv2, "setNumThreads"), patch.object(cv2, "imencode") as encode,
              patch.object(windows_camera, "perf_counter", side_effect=[0, 0, 2, 2, 2, 2, 2, 2])):
            windows_camera.capture(DEVICE["uid"], output)
        encode.assert_not_called()
        opencv.assert_not_called()
        native.release.assert_called_once()
        size, frame, report = [entry.args[0] for entry in output.send_bytes.call_args_list]
        self.assertTrue(size.startswith(b"size"))
        self.assertIs(frame, self.photo)
        timing = json.loads(report[4:])
        self.assertTrue(timing["selected"]["passthrough"])
        self.assertEqual(timing["encodeMs"], 0)

    def test_windows_only_encodes_frames_from_verified_faster_mode(self):
        clock = [0.0]
        image = np.zeros((1080, 1920, 3), dtype=np.uint8)

        def camera(fmt, fps, frames):
            driver = Mock()
            driver.get.side_effect = lambda prop: (cv2.VideoWriter_fourcc(*fmt)
                                                   if prop == cv2.CAP_PROP_FOURCC else 30)

            def read():
                if driver.read.call_count > frames:
                    return False, None
                clock[0] += 1 / fps
                return True, image

            driver.read.side_effect = read
            return driver

        # All setters succeed, but the first request silently yields slow YUY2.
        drivers = [camera("YUY2", 3.9, 5), camera("MJPG", 15, 13), camera("NV12", 30, 0),
                   camera("YUY2", 3.9, 5), camera("MJPG", 15, 45)]
        output = Mock()
        with (patch.object(windows_camera, "discover", return_value=[{**DEVICE, "index": 1}]),
              patch.object(modes, "supported_modes", return_value=[]),
              patch.object(modes, "monotonic", side_effect=lambda: clock[0]),
              patch.object(cv2, "VideoCapture", side_effect=drivers),
              patch.object(cv2, "setNumThreads"),
              patch.object(cv2, "imencode", return_value=(True, b"jpeg")) as encode,
              patch.object(windows_camera, "perf_counter", side_effect=lambda: clock[0])):
            windows_camera.capture(DEVICE["uid"], output)
        for driver in drivers:
            driver.release.assert_called_once()
        # Only the last handle publishes frames, after 2 warmup and 11 timed reads.
        self.assertEqual(encode.call_count, 32)
        packets = [entry.args[0] for entry in output.send_bytes.call_args_list]
        self.assertEqual(packets[0], b"size" + (1920).to_bytes(4) + (1080).to_bytes(4))
        self.assertEqual(packets.count(b"jpeg"), 32)
        report, = [packet for packet in packets if packet.startswith(b"perf")]
        timing = json.loads(report[4:])
        self.assertEqual(timing["trials"][0]["measuredFps"], 3.9)
        self.assertEqual(timing["selected"]["measuredFps"], 15)
        self.assertEqual(timing["driverFourcc"], "MJPG")

    def test_windows_detects_silent_yuy2_fallback_and_preserves_stream(self):
        self.single_mode((640, 480, 3.9))
        driver = Mock()
        driver.set.return_value = True
        driver.get.side_effect = [cv2.VideoWriter_fourcc(*"YUY2")] * 2 + [30.0]
        driver.read.side_effect = [(True, np.zeros((480, 640, 3), dtype=np.uint8)), (False, None)]
        output = Mock()
        with (patch.object(windows_camera, "discover", return_value=[{**DEVICE, "index": 1}]),
              patch.object(cv2, "VideoCapture", return_value=driver) as open_driver,
              patch.object(cv2, "setNumThreads"),
              patch.object(windows_camera, "perf_counter", side_effect=[0, 0, 2, 2, 2, 2, 2, 2])):
            windows_camera.capture(DEVICE["uid"], output)
        open_driver.assert_called_once()
        size, jpeg, report = [entry.args[0] for entry in output.send_bytes.call_args_list]
        self.assertTrue(size.startswith(b"size"))
        self.assertEqual(cv2.imdecode(jpeg, cv2.IMREAD_COLOR).shape, (480, 640, 3))
        timing = json.loads(report[4:])
        self.assertTrue(timing["setAccepted"]["mjpg"])
        self.assertEqual(timing["driverFourcc"], "YUY2")
        self.assertFalse(timing["mjpgActive"])

    def test_windows_reopens_once_without_fourcc_if_first_read_fails(self):
        self.enterContext(patch.object(modes, "supported_modes", return_value=[]))
        self.enterContext(patch.object(modes, "candidates", return_value=[("MJPG", 30), (None, 30)]))
        failed, fallback = Mock(), Mock()
        failed.read.return_value = (False, None)
        fallback.read.side_effect = [(True, np.zeros((480, 640, 3), dtype=np.uint8))] * 21 + [(False, None)]
        output = Mock()
        with (patch.object(windows_camera, "discover", return_value=[{**DEVICE, "index": 1}]),
              patch.object(cv2, "VideoCapture", side_effect=[failed, fallback]),
              patch.object(cv2, "setNumThreads")):
            windows_camera.capture(DEVICE["uid"], output)
        failed.release.assert_called_once()
        fallback.release.assert_called_once()
        self.assertEqual(fallback.set.call_args_list, [
            call(cv2.CAP_PROP_FRAME_WIDTH, 1920), call(cv2.CAP_PROP_FRAME_HEIGHT, 1080),
            call(cv2.CAP_PROP_FPS, 30),
        ])
        self.assertEqual(output.send_bytes.call_count, 2)

    def test_windows_selection_resolution_and_single_encoding(self):
        self.single_mode((1920, 1080, 30))
        external = SimpleNamespace(name="USB Camera", path="external", index=2)
        internal = SimpleNamespace(name="Integrated Camera", path="internal", index=0)
        enum = Mock(return_value=[internal, external])
        with patch.dict("sys.modules", cv2_enumerate_cameras=SimpleNamespace(enumerate_cameras=enum)), \
                patch.dict(os.environ, IOT_USB_CAMERA_NAME=""):
            device, = windows_camera.discover()
            enum.assert_called_once_with(cv2.CAP_DSHOW)
            self.assertEqual(device["index"], 2)
            external.index = 1
            output = Mock()
            image = cv2.imdecode(np.frombuffer(self.photo, np.uint8), cv2.IMREAD_COLOR)
            with patch.object(cv2, "VideoCapture") as driver, patch.object(cv2, "setNumThreads"), \
                    patch.object(cv2, "imencode", wraps=cv2.imencode) as encode:
                driver.return_value.read.side_effect = [(True, image), (False, None)]
                windows_camera.capture(device["uid"], output)
                driver.assert_called_once_with(1, cv2.CAP_DSHOW)
                self.assertEqual(driver.return_value.set.call_args_list, [
                    call(cv2.CAP_PROP_FRAME_WIDTH, 1920), call(cv2.CAP_PROP_FRAME_HEIGHT, 1080),
                    call(cv2.CAP_PROP_FPS, 30), call(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG")),
                ])
                encode.assert_called_once()
                driver.return_value.release.assert_called_once()
            size, frame = [call.args[0] for call in output.send_bytes.call_args_list]
            self.assertEqual(size, b"size" + (1920).to_bytes(4) + (1080).to_bytes(4))
            self.assertEqual(cv2.imdecode(frame, cv2.IMREAD_COLOR).shape, image.shape)
