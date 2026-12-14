"""DirectShow capture for the local USB camera service."""

from hashlib import sha256
import os
import re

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
        camera.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
        camera.set(cv2.CAP_PROP_FRAME_WIDTH, 1920)
        camera.set(cv2.CAP_PROP_FRAME_HEIGHT, 1080)
        camera.set(cv2.CAP_PROP_FPS, 30)
        size = None
        while True:
            ok, frame = camera.read()
            if not ok or frame is None:
                return
            if size != frame.shape[:2]:
                size = frame.shape[:2]
                output.send_bytes(b"size" + size[1].to_bytes(4) + size[0].to_bytes(4))
            ok, encoded = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 92])
            if ok:
                output.send_bytes(encoded)
    except (OSError, cv2.error):
        return
    finally:
        if camera is not None:
            camera.release()
        output.close()
