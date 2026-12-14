"""DirectShow compressed samples. Only import the COM bindings in the capture worker."""
from contextlib import suppress
from ctypes import POINTER, cast, string_at
from queue import Empty, Full, Queue

import cv2
import numpy as np

MJPG = "{47504A4D-0000-0010-8000-00AA00389B71}"


class MjpegCamera:
    def __init__(self):
        self.graph = None
        self.frames = Queue(maxsize=1)
        self.fps = None

    def receive(self, data):
        # Never block the DirectShow callback on inspection, IPC or a slow viewer.
        with suppress(Empty):
            self.frames.get_nowait()
        with suppress(Full):
            self.frames.put_nowait(data)

    def start(self, device, width, height, fps):
        from comtypes import GUID
        from pygrabber.dshow_core import IAMStreamConfig, VIDEOINFOHEADER
        from pygrabber.dshow_graph import FilterGraph, FilterType, MediaTypes, SampleGrabberCallback

        class CompressedSamples(SampleGrabberCallback):
            def BufferCB(self, this, sample_time, pointer, length):
                if 0 < length <= 12 * 1024 * 1024:
                    self.callback(string_at(pointer, length))
                return 0

        graph = self.graph = FilterGraph()
        index = device["index"]
        if graph.get_input_devices()[index] != device["label"]:
            return False
        graph.add_video_input_device(index)
        source = graph.get_input_device()
        config = source.get_out().QueryInterface(IAMStreamConfig)
        for mode in source.get_formats():
            if (mode["media_type_str"], mode["width"], abs(mode["height"])) != ("MJPG", width, height):
                continue
            media, caps = config.GetStreamCaps(mode["index"])
            low, high = sorted((caps.MinFrameInterval, caps.MaxFrameInterval))
            interval = max(low, min(high, round(10_000_000 / fps)))
            if interval <= 0 or abs(10_000_000 / interval - fps) > 0.5:
                continue
            header = cast(media.contents.pbFormat, POINTER(VIDEOINFOHEADER))
            header.contents.avg_time_per_frame = interval
            config.SetFormat(media)
            break
        else:
            return False

        graph.add_sample_grabber(self.receive)
        grabber = graph.filters[FilterType.sample_grabber]
        grabber.set_media_type(MediaTypes.Video, MJPG)
        grabber.set_callback(CompressedSamples(self.receive), 1)
        graph.add_null_render()
        graph.prepare_preview_graph()
        actual = config.GetFormat().contents
        if actual.subtype != GUID(MJPG) or grabber.get_resolution() != (width, height):
            return False
        interval = cast(actual.pbFormat, POINTER(VIDEOINFOHEADER)).contents.avg_time_per_frame
        self.fps = round(10_000_000 / interval, 2) if interval > 0 else None
        graph.run()
        # Do a real decode before allowing a compressed sample into inspection.
        ok, sample = self.read()
        if not ok:
            return False
        decoded = cv2.imdecode(np.frombuffer(sample, np.uint8), cv2.IMREAD_COLOR)
        return decoded is not None and decoded.shape[:2] == (height, width)

    def read(self):
        try:
            data = self.frames.get(timeout=1.5)
        except Empty:
            return False, None
        end = data.rfind(b"\xff\xd9")
        if not data.startswith(b"\xff\xd8\xff") or end < 3:
            return False, None
        return True, data[:end + 2]

    def release(self):
        graph, self.graph = self.graph, None
        if graph is not None:
            with suppress(Exception):
                graph.stop()
            with suppress(Exception):
                graph.remove_filters()


def open_mjpeg(device, width, height, fps):
    camera = MjpegCamera()
    try:
        if camera.start(device, width, height, fps):
            return camera
    except Exception:
        # Incompatible COM filters or formats fall back to the OpenCV trials.
        pass
    camera.release()
    return None
