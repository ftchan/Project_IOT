"""DirectShow capture for the local USB camera service."""

from hashlib import sha256
import json
import math
import os
import re
from time import perf_counter

import cv2


def discover():
    from cv2_enumerate_cameras import enumerate_cameras

    # Do not probe each index by opening it. An unlabelled first device may be
    # the laptop webcam. Allow an explicit name for vendor-specific drivers.
    selected = os.environ.get("IOT_USB_CAMERA_NAME", "").strip().casefold()
    result = []
    for device in enumerate_cameras(cv2.CAP_DSHOW):
        name = device.name or ""
        if selected:
            if name.casefold() != selected:
                continue
        elif not re.search(r"usb|uvc|industrial|工业", name, re.I):
            continue
        identity = device.path or f"{name}:{device.index}"
        result.append({"uid": sha256(identity.encode()).hexdigest(), "label": name, "index": device.index})
    return result


def _reported(camera, prop):
    try:
        value = camera.get(prop)
        return value if math.isfinite(value) else None
    except (cv2.error, TypeError, ValueError):
        return None


def capture(uid, output):
    """Use a separate process so a blocking driver read can be timed out."""
    cv2.setNumThreads(1)
    camera = None
    try:
        # Re-resolve the device path each time. Hotplug can reorder DShow indices.
        device = next((item for item in discover() if item["uid"] == uid), None)
        if not device:
            return
        camera = cv2.VideoCapture(device["index"], cv2.CAP_DSHOW)
        if not camera.isOpened():
            return
        accepted = {
            "mjpg": bool(camera.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))),
            "width": bool(camera.set(cv2.CAP_PROP_FRAME_WIDTH, 1920)),
            "height": bool(camera.set(cv2.CAP_PROP_FRAME_HEIGHT, 1080)),
            "fps": bool(camera.set(cv2.CAP_PROP_FPS, 30)),
        }
        size = None
        count = 0
        read_time = encode_time = send_time = 0.0
        started = perf_counter()
        while True:
            before = perf_counter()
            ok, frame = camera.read()
            read = perf_counter()
            if not ok or frame is None:
                return
            if size != frame.shape[:2]:
                size = frame.shape[:2]
                output.send_bytes(b"size" + size[1].to_bytes(4) + size[0].to_bytes(4))
                fourcc = int(_reported(camera, cv2.CAP_PROP_FOURCC) or 0)
                settings = {
                    "setAccepted": accepted, "width": size[1], "height": size[0],
                    "driverFps": _reported(camera, cv2.CAP_PROP_FPS),
                    "driverFourcc": (fourcc.to_bytes(4, "little").decode("ascii", "replace")
                                     if 0 < fourcc <= 0xffffffff else None),
                }
            encoding = perf_counter()
            ok, encoded = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 92])
            sending = perf_counter()
            if ok:
                output.send_bytes(encoded)
            now = perf_counter()
            read_time += read - before
            encode_time += sending - encoding
            send_time += now - sending
            count += 1
            if now - started >= 2:
                # One small report per window, never an extra image or a per-frame log.
                report = {
                    **settings, "frames": count,
                    "readMs": round(1000 * read_time / count, 1),
                    "encodeMs": round(1000 * encode_time / count, 1),
                    "sendMs": round(1000 * send_time / count, 1),
                }
                output.send_bytes(b"perf" + json.dumps(report).encode())
                started = now
                count = 0
                read_time = encode_time = send_time = 0.0
    except (OSError, cv2.error):
        return
    finally:
        if camera is not None:
            camera.release()
        output.close()
