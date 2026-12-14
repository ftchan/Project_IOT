"""DirectShow capability discovery and bounded, full-resolution camera trials."""

import math
from time import monotonic

import cv2

from .windows_mjpeg import open_mjpeg

WIDTH, HEIGHT = 1920, 1080
TARGET_FPS = 30


def supported_modes(device):
    """Query only the selected camera. Older installations can still run trials."""
    try:
        from pygrabber.dshow_graph import FilterGraph

        graph = FilterGraph()
        index = device["index"]
        if graph.get_input_devices()[index] != device["label"]:
            return []
        graph.add_video_input_device(index)
        try:
            raw = graph.get_input_device().get_formats()
        finally:
            graph.remove_filters()
    except Exception:
        # Missing COM components, vendor-specific media types and incomplete
        # capability tables must not prevent OpenCV from opening a camera.
        return []
    return normalize_modes(raw)


def normalize_modes(raw):
    modes = []
    for item in raw:
        try:
            # Some drivers / wrappers expose the frame interval extrema in
            # reverse order. Keep separate ranges for discrete frame rates.
            low, high = sorted((float(item["min_framerate"]), float(item["max_framerate"])))
            width, height = int(item["width"]), abs(int(item["height"]))
            if not (width > 0 and height > 0 and 0 < low <= high and math.isfinite(high)):
                continue
            mode = {"format": item["media_type_str"].upper(), "width": width, "height": height,
                    "minFps": round(low, 2), "maxFps": round(high, 2)}
        except (AttributeError, KeyError, TypeError, ValueError, OverflowError):
            continue
        if mode not in modes:
            modes.append(mode)
    return modes


def candidates(modes):
    """Never trade away inspection resolution in exchange for preview FPS."""
    choices = []
    full = [m for m in modes if (m["width"], m["height"]) == (WIDTH, HEIGHT)]
    for fmt in ("MJPG", "NV12", "YUY2"):
        rates = [m for m in full if m["format"] == fmt]
        if rates:
            max_fps = min(TARGET_FPS, round(max(m["maxFps"] for m in rates)))
            choices.append((fmt, max(1, max_fps)))
            if fmt == "MJPG" and max_fps > 15 and any(m["minFps"] <= 15 <= m["maxFps"] for m in rates):
                choices.append((fmt, 15))
    if not choices:
        choices = [("MJPG", TARGET_FPS), ("MJPG", 15), ("NV12", TARGET_FPS)]
    return [*choices, (None, TARGET_FPS)]


def configure(camera, fmt, fps):
    # DirectShow can rebuild the capture graph on size or FPS changes.
    # Always set FourCC last and check the reported format after the first read.
    accepted = {
        "width": bool(camera.set(cv2.CAP_PROP_FRAME_WIDTH, WIDTH)),
        "height": bool(camera.set(cv2.CAP_PROP_FRAME_HEIGHT, HEIGHT)),
        "fps": bool(camera.set(cv2.CAP_PROP_FPS, fps)),
    }
    selected = bool(camera.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*fmt))) if fmt else None
    accepted["mjpg"] = selected if fmt == "MJPG" else None
    accepted["format"] = selected
    return accepted


def measure(camera):
    """Discard startup frames and time sustained reads, not CAP_PROP_FPS."""
    for _ in range(2):
        ok, frame = camera.read()
        if not ok or frame is None:
            return None
    started = monotonic()
    for count in range(1, 19):
        ok, frame = camera.read()
        if not ok or frame is None:
            return None
        elapsed = monotonic() - started
        if elapsed >= 0.7:
            break
    size = (WIDTH, HEIGHT) if isinstance(frame, bytes) else (frame.shape[1], frame.shape[0])
    return *size, round(count / max(elapsed, 0.001), 1)


def reported(camera, prop):
    try:
        value = camera.get(prop)
        return value if math.isfinite(value) else None
    except (cv2.error, TypeError, ValueError):
        return None


def fourcc(camera):
    code = int(reported(camera, cv2.CAP_PROP_FOURCC) or 0)
    if 0 < code <= 0xffffffff:
        return code.to_bytes(4, "little").decode("ascii", "replace")
    return None


def select_camera(device, rediscover):
    """Return one live handle. Trial frames never reach the inspection pipeline."""
    deadline = monotonic() + 12
    modes = supported_modes(device)
    trials = []

    def open_mode(fmt, fps, native):
        # A hotplug can reorder DirectShow indices between trials.
        current = next((d for d in rediscover() if d["uid"] == device["uid"]), None)
        if current is None:
            return None
        camera = None
        keep = False
        try:
            if native:
                camera = open_mjpeg(current, WIDTH, HEIGHT, fps)
                if camera is None:
                    return None
                accepted = dict(width=True, height=True, fps=True, mjpg=True, format=True)
            else:
                camera = cv2.VideoCapture(current["index"], cv2.CAP_DSHOW)
                if not camera.isOpened():
                    return None
                accepted = configure(camera, fmt, fps)
            result = measure(camera)
            if result is None:
                return None
            width, height, measured = result
            trial = {"format": fmt, "fps": fps, "width": width, "height": height,
                     "actualFormat": "MJPG" if native else fourcc(camera),
                     "passthrough": native, "measuredFps": measured}
            trials.append(trial)
            keep = True
            return camera, accepted, trial
        except cv2.error:
            return None
        finally:
            if camera is not None and not keep:
                camera.release()

    def resolution(trial):
        return trial["width"], trial["height"]

    def score(trial):
        # If 1080p is unavailable, preserve the largest working image.
        width, height = resolution(trial)
        return ((width, height) == (WIDTH, HEIGHT), width * height, width,
                trial["measuredFps"], trial["passthrough"], trial["actualFormat"] == "MJPG")

    def selected(probe):
        camera, accepted, trial = probe
        return camera, {"setAccepted": accepted, "selected": trial, "trials": trials, "modes": modes}

    options = []
    native_mjpg = any((m["width"], m["height"], m["format"]) == (WIDTH, HEIGHT, "MJPG") for m in modes)
    for fmt, fps in candidates(modes):
        if fmt == "MJPG" and native_mjpg:
            options.append((fmt, fps, True))
        options.append((fmt, fps, False))
    for index, mode in enumerate(options):
        probe = open_mode(*mode)
        if probe is None:
            if monotonic() >= deadline and trials:
                break
            continue
        camera, _, trial = probe
        if (resolution(trial) == (WIDTH, HEIGHT) and trial["measuredFps"] >= 27
                and trial["actualFormat"] == "MJPG"):
            return selected(probe)
        last = index == len(options) - 1 or monotonic() >= deadline
        if last and trial is max(trials, key=score):
            return selected(probe)
        camera.release()
        if last:
            break

    # A camera cannot normally hold two active DirectShow handles. Reopen
    # the winner and verify it still delivers frames before handing it off.
    ranked = sorted(trials, key=score, reverse=True)
    for trial in ranked:
        if resolution(trial) != resolution(ranked[0]):
            break
        probe = open_mode(trial["format"], trial["fps"], trial["passthrough"])
        if probe is not None:
            camera, _, verified = probe
            if resolution(verified) == resolution(trial):
                return selected(probe)
            camera.release()
    return None
