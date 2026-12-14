"""Exercise negotiation and measured frame rates without Windows hardware."""
from ctypes import Structure, c_longlong, pointer
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

import cv2

from server import windows_camera_modes as modes
from server.vision import CAPACITOR_REFERENCE
from server.windows_mjpeg import MJPG, MjpegCamera


DEVICE = {"uid": "camera", "index": 1, "label": "USB Camera"}


class ModeTests(unittest.TestCase):
    def test_directshow_queries_the_selected_device_and_normalizes_interval_extrema(self):
        graph = Mock()
        graph.get_input_devices.return_value = ["Laptop", "USB Camera"]
        raw = dict(media_type_str="mjpg", width=1920, height=-1080, min_framerate=30.00003, max_framerate=5)
        graph.get_input_device().get_formats.return_value = [raw, raw, {}, {**raw, "width": 1280, "height": 720}]
        with patch.dict("sys.modules", {"pygrabber.dshow_graph": SimpleNamespace(FilterGraph=lambda: graph)}):
            options = modes.supported_modes(DEVICE)
            self.assertEqual(len(options), 2)
            self.assertEqual(options[0], dict(format="MJPG", width=1920, height=1080, minFps=5, maxFps=30))
            self.assertEqual(modes.candidates(options), [("MJPG", 30), ("MJPG", 15), (None, 30)])
            self.assertEqual(modes.supported_modes({**DEVICE, "index": 0}), [])
        graph.add_video_input_device.assert_called_once_with(1)
        graph.remove_filters.assert_called_once()

    def test_missing_enumerator_keeps_active_trials(self):
        with patch.dict("sys.modules", {"pygrabber.dshow_graph": None}):
            options = modes.candidates(modes.supported_modes(DEVICE))
        self.assertEqual(options[0], ("MJPG", 30))
        self.assertIn(("MJPG", 15), options)
        self.assertIn((None, 30), options)

    def test_read_rate_excludes_startup_and_ignores_nominal_fps(self):
        camera = Mock()
        camera.read.return_value = True, SimpleNamespace(shape=(1080, 1920, 3))
        with patch.object(modes, "monotonic", side_effect=[0, .256, .512, .768]):
            self.assertEqual(modes.measure(camera), (1920, 1080, 3.9))
        self.assertEqual(camera.read.call_count, 5)
        camera.get.assert_not_called()

    def select(self, attempts, results):
        drivers = []
        for fmt, _ in results:
            driver = Mock()
            driver.get.return_value = cv2.VideoWriter_fourcc(*fmt)
            drivers.append(driver)
        with (patch.object(modes, "supported_modes", return_value=[]),
              patch.object(modes, "candidates", return_value=attempts),
              patch.object(modes, "measure", side_effect=[result for _, result in results]),
              patch.object(cv2, "VideoCapture", side_effect=drivers)):
            return drivers, modes.select_camera(DEVICE, lambda: [DEVICE])

    def test_directshow_compressed_callback_requests_1080p_and_verifies_jpeg(self):
        class Header(Structure):
            _fields_ = [("avg_time_per_frame", c_longlong)]

        class Callback:
            def __init__(self, callback):
                self.callback = callback

        graph, grabber = Mock(), Mock()
        graph.get_input_devices.return_value = ["Laptop", "USB Camera"]
        graph.filters = {"sample": grabber}
        grabber.get_resolution.return_value = (1920, 1080)
        source = graph.get_input_device()
        source.get_formats.return_value = [dict(index=2, width=1920, height=1080, media_type_str="MJPG")]
        config = source.get_out().QueryInterface()
        header = Header()
        media = SimpleNamespace(contents=SimpleNamespace(subtype=MJPG, pbFormat=pointer(header)))
        caps = SimpleNamespace(MinFrameInterval=333333, MaxFrameInterval=1000000)
        config.GetStreamCaps.return_value = (media, caps)
        config.GetFormat.return_value = media
        jpeg = CAPACITOR_REFERENCE.read_bytes()

        def publish():
            callback = grabber.set_callback.call_args.args[0]
            callback.BufferCB(None, 0, jpeg, len(jpeg))

        graph.run.side_effect = publish
        bindings = {
            "comtypes": SimpleNamespace(GUID=str),
            "pygrabber.dshow_core": SimpleNamespace(IAMStreamConfig=object, VIDEOINFOHEADER=Header),
            "pygrabber.dshow_graph": SimpleNamespace(FilterGraph=lambda: graph, SampleGrabberCallback=Callback,
                FilterType=SimpleNamespace(sample_grabber="sample"), MediaTypes=SimpleNamespace(Video="video")),
        }
        with patch.dict("sys.modules", bindings):
            camera = MjpegCamera()
            self.assertTrue(camera.start(DEVICE, 1920, 1080, 15))
            self.assertEqual(header.avg_time_per_frame, 666667)
            config.SetFormat.assert_called_once_with(media)
            grabber.set_media_type.assert_called_once_with("video", MJPG)
            publish()
            self.assertEqual(camera.read(), (True, jpeg))
            camera.release()
            graph.stop.assert_called_once()
            graph.remove_filters.assert_called_once()

    def test_directshow_keeps_only_latest_complete_compressed_frame(self):
        camera = MjpegCamera()
        camera.receive(b"old")
        jpeg = b"\xff\xd8\xffsample\xff\xd9"
        camera.receive(jpeg + b"padding")
        self.assertEqual(camera.read(), (True, jpeg))
        self.assertTrue(camera.frames.empty())
        camera.receive(jpeg[:-2])
        self.assertEqual(camera.read(), (False, None))

    def test_failed_directshow_sample_grabber_uses_opencv(self):
        driver = Mock()
        driver.get.return_value = cv2.VideoWriter_fourcc(*"MJPG")
        advertised = [dict(format="MJPG", width=1920, height=1080, minFps=15, maxFps=30)]
        with (patch.object(modes, "supported_modes", return_value=advertised),
              patch.object(modes, "open_mjpeg", return_value=None) as native,
              patch.object(modes, "measure", return_value=(1920, 1080, 29)),
              patch.object(cv2, "VideoCapture", return_value=driver)):
            active, info = modes.select_camera(DEVICE, lambda: [DEVICE])
        native.assert_called_once_with(DEVICE, 1920, 1080, 30)
        self.assertIs(active, driver)
        self.assertFalse(info["selected"]["passthrough"])

    def test_steady_mjpg_does_not_reopen(self):
        drivers, (active, info) = self.select([("MJPG", 30), (None, 30)], [("MJPG", (1920, 1080, 29.9))])
        self.assertIs(active, drivers[0])
        active.release.assert_not_called()
        self.assertEqual(info["selected"]["actualFormat"], "MJPG")
        self.assertEqual(active.set.call_args_list[-1], call(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG")))

    def test_slow_silent_fallback_loses_to_measured_15_fps_at_full_resolution(self):
        drivers, (active, info) = self.select([("MJPG", 30), ("MJPG", 15)], [
            ("YUY2", (1920, 1080, 3.9)), ("MJPG", (1920, 1080, 15))])
        self.assertIs(active, drivers[1])
        drivers[0].release.assert_called_once()
        self.assertEqual(info["trials"][0]["actualFormat"], "YUY2")
        self.assertEqual(info["selected"]["fps"], 15)

    def test_reopens_winner_instead_of_using_faster_low_resolution(self):
        drivers, (active, info) = self.select([("MJPG", 30), (None, 30)], [
            ("YUY2", (1920, 1080, 12)), ("NV12", (1280, 720, 30)), ("MJPG", (1920, 1080, 15))])
        self.assertIs(active, drivers[2])
        self.assertEqual(info["selected"]["width"], 1920)
        for driver in drivers[:2]:
            driver.release.assert_called_once()

    def test_reopen_downgrade_is_rejected_and_next_1080p_mode_is_verified(self):
        drivers, (active, info) = self.select([("MJPG", 30), ("MJPG", 15), (None, 30)], [
            ("MJPG", (1920, 1080, 24)), ("MJPG", (1920, 1080, 15)), ("YUY2", (1280, 720, 30)),
            ("MJPG", (640, 480, 30)), ("MJPG", (1920, 1080, 14.8))])
        self.assertIs(active, drivers[-1])
        self.assertEqual(info["selected"]["measuredFps"], 14.8)
        self.assertEqual(info["selected"]["fps"], 15)
        for driver in drivers[:-1]:
            driver.release.assert_called_once()

    def test_device_without_1080p_keeps_the_largest_available_image(self):
        drivers, (active, info) = self.select([("MJPG", 30), (None, 30)], [
            ("MJPG", (1280, 720, 15)), ("YUY2", (640, 480, 30)), ("MJPG", (1280, 720, 15))])
        self.assertIs(active, drivers[-1])
        self.assertEqual(info["selected"]["width"], 1280)

    def test_open_error_allows_next_mode(self):
        driver = Mock()
        driver.get.return_value = cv2.VideoWriter_fourcc(*"MJPG")
        with (patch.object(modes, "supported_modes", return_value=[]),
              patch.object(modes, "measure", return_value=(1920, 1080, 29)),
              patch.object(cv2, "VideoCapture", side_effect=[cv2.error("driver failed"), driver])):
            active, info = modes.select_camera(DEVICE, lambda: [DEVICE])
        self.assertIs(active, driver)
        self.assertEqual(info["selected"]["fps"], 15)

    def test_disconnect_does_not_probe_another_camera(self):
        with patch.object(modes, "supported_modes", return_value=[]), patch.object(cv2, "VideoCapture") as constructor:
            self.assertIsNone(modes.select_camera(DEVICE, lambda: [{**DEVICE, "uid": "other"}]))
        constructor.assert_not_called()
