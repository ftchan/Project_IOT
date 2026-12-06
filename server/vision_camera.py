"""Loopback-only preview and JPEG snapshots from an explicitly selected USB camera."""

import asyncio
from collections import deque
from hashlib import sha256
import json
import logging
import os
from pathlib import Path
import plistlib
import selectors
import shutil
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Lock, Thread
import time
from urllib.parse import urlparse
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

router = APIRouter(prefix="/api/v1/vision/camera", tags=["vision"])
LOCAL = {"127.0.0.1", "::1", "localhost"}
ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "server" / "usb_camera.swift"
NATIVE = sys.platform == "darwin"
APP_NAME = "PCBA USB 相机"
EXECUTABLE = Path("Contents/MacOS/usb-camera")
CAMERA_INFO = plistlib.dumps({
    "CFBundleIdentifier": "com.pcba.workcell.camera",
    "CFBundleExecutable": EXECUTABLE.name,
    "CFBundleName": APP_NAME,
    "CFBundlePackageType": "APPL",
    "CFBundleVersion": "1",
    "LSUIElement": True,
    "NSCameraUsageDescription": "读取外接 USB 工业相机，用于本机工作站的预览与质检采图。",
})
CAMERA_ENTITLEMENTS = plistlib.dumps({"com.apple.security.device.camera": True})
MAX_JPEG_SIZE = 12 * 1024 * 1024
FRESH_FRAME_SECONDS = 2
FRAME_STALL_SECONDS = 6
LAUNCH_SECONDS = 5
FIRST_FRAME_SECONDS = 25
RECOVERY_WINDOW_SECONDS = 20
IDLE_SECONDS = 10
NO_CACHE = {"Cache-Control": "no-store"}
logger = logging.getLogger("uvicorn.error")
_build = Lock()
_manager = Lock()
_active = None


class OpenRequest(BaseModel):
    deviceId: str


def is_local(request: Request):
    origin = request.headers.get("origin")
    return request.client and request.client.host in LOCAL and (not origin or urlparse(origin).hostname in LOCAL)


def require_local(request: Request):
    if not is_local(request):
        raise HTTPException(403, "本机采集仅对回环地址开放")


def helper():
    if not NATIVE or not shutil.which("swiftc"):
        raise HTTPException(503, "本机 USB 采集需要 macOS 和 Xcode Command Line Tools")
    cache = ROOT / "var" / "camera"
    version = sha256(SOURCE.read_bytes() + CAMERA_INFO + CAMERA_ENTITLEMENTS).hexdigest()[:12]
    target = cache / f"usb-camera-{version}" / f"{APP_NAME}.app"
    with _build:
        if not (target / EXECUTABLE).is_file():
            cache.mkdir(parents=True, exist_ok=True)
            try:
                with TemporaryDirectory(prefix="build-", dir=cache) as build:
                    staging = Path(build) / target.name
                    binary = staging / EXECUTABLE
                    binary.parent.mkdir(parents=True)
                    (staging / "Contents/Info.plist").write_bytes(CAMERA_INFO)
                    entitlements = Path(build) / "entitlements.plist"
                    entitlements.write_bytes(CAMERA_ENTITLEMENTS)
                    subprocess.run(
                        ["swiftc", "-O", "-module-cache-path", str(cache / "modules"), SOURCE, "-o", binary],
                        capture_output=True, check=True, timeout=60,
                    )
                    subprocess.run(
                        ["/usr/bin/codesign", "--force", "--sign", "-", "--options", "runtime",
                         "--entitlements", entitlements, staging], capture_output=True, check=True, timeout=15,
                    )
                    target.parent.mkdir(exist_ok=True)
                    try:
                        staging.rename(target)
                    except OSError:
                        if not (target / EXECUTABLE).is_file():
                            raise
            except (OSError, subprocess.SubprocessError) as error:
                logger.warning("无法构建本机相机组件：%s", error)
                raise HTTPException(503, "无法构建本机相机组件，请检查 Xcode Command Line Tools") from error
    return target


def discover(app):
    try:
        result = subprocess.run([app / EXECUTABLE, "--list"], capture_output=True, check=True, timeout=4)
        return json.loads(result.stdout)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        raise HTTPException(503, "无法枚举本机 USB 工业相机") from error


class Camera:
    def __init__(self, app, device):
        self.app = app
        self.device_id = device["uid"]
        self.token = uuid4().hex
        self.ready = Event()
        self.stop = Event()
        self.guard = Lock()
        self.last_access = time.monotonic()
        self.latest = None
        self.frame_times = deque(maxlen=61)
        self.sequence = 0
        self.error = ""
        self.thread = Thread(target=self.read, name="vision-usb-camera", daemon=True)

    def read(self):
        recovery_deadline = None
        retry_delay = 0.5
        try:
            while not self.stop.is_set():
                now = time.monotonic()
                with self.guard:
                    if now - self.last_access > IDLE_SECONDS:
                        return
                    previous_sequence = self.sequence
                if recovery_deadline is not None and now >= recovery_deadline:
                    return

                error = self.capture_once(recovery_deadline)
                if self.stop.is_set():
                    return
                now = time.monotonic()
                with self.guard:
                    self.error = error
                    if not self.sequence:
                        return
                    self.frame_times.clear()
                    had_frames = self.sequence != previous_sequence
                if had_frames:
                    logger.warning("本机 USB 相机采集中断：%s", error)
                    recovery_deadline = now + RECOVERY_WINDOW_SECONDS
                    retry_delay = 0.5
                remaining = recovery_deadline - now
                if remaining <= 0 or self.stop.wait(min(retry_delay, remaining)):
                    return
                retry_delay = min(retry_delay * 2, 3)
        finally:
            self.stop.set()
            self.ready.set()

    def capture_once(self, recovery_deadline):
        try:
            with TemporaryDirectory(prefix="iot-camera-", dir="/tmp") as directory, socket.socket(socket.AF_UNIX) as listener:
                channel = Path(directory) / "capture"
                errors = Path(directory) / "stderr"
                errors.touch(mode=0o600)
                listener.bind(str(channel))
                listener.listen(1)
                listener.settimeout(0.2)
                deadline = min(recovery_deadline or float("inf"), time.monotonic() + LAUNCH_SECONDS)
                # LaunchServices makes the camera app responsible for its own macOS privacy permission.
                subprocess.run([
                    "/usr/bin/open", "-n", "-g", "-a", self.app, "--stderr", errors,
                    "--args", "--capture", self.device_id, channel,
                ], capture_output=True, check=True, timeout=LAUNCH_SECONDS)
                while not self.stop.is_set() and time.monotonic() < deadline:
                    try:
                        stream, _ = listener.accept()
                    except TimeoutError:
                        continue
                    with stream:
                        error = self.read_frames(stream, recovery_deadline)
                    if error:
                        return error
                    break
                with errors.open("rb") as log:
                    log.seek(max(0, errors.stat().st_size - 4096))
                    messages = log.read().decode(errors="replace").strip().splitlines()
                return messages[-1] if messages else "本机相机组件未输出图像"
        except (OSError, subprocess.SubprocessError):
            return "无法读取本机 USB 相机"

    def read_frames(self, stream, recovery_deadline):
        buffer = bytearray()
        startup_deadline = time.monotonic() + FIRST_FRAME_SECONDS
        if recovery_deadline is not None:
            startup_deadline = min(startup_deadline, recovery_deadline)
        with selectors.DefaultSelector() as selector:
            selector.register(stream, selectors.EVENT_READ)
            while not self.stop.is_set():
                now = time.monotonic()
                with self.guard:
                    if self.sequence and now - self.last_access > IDLE_SECONDS:
                        self.stop.set()
                        return
                    if self.frame_times and now - self.frame_times[-1] > FRAME_STALL_SECONDS:
                        return "USB 相机持续未输出新帧"
                    if not self.frame_times and now >= startup_deadline:
                        return "本机 USB 相机未及时输出第一帧"
                if not selector.select(timeout=0.2):
                    continue
                data = stream.recv(131072)
                if not data:
                    return
                buffer.extend(data)
                while len(buffer) >= 4:
                    length = int.from_bytes(buffer[:4], "big")
                    if not 0 < length <= MAX_JPEG_SIZE:
                        return "本机 USB 相机帧数据无效"
                    if len(buffer) < 4 + length:
                        break
                    jpeg = bytes(buffer[4:4 + length])
                    del buffer[:4 + length]
                    with self.guard:
                        observed = time.monotonic()
                        recovered = self.sequence > 0 and not self.frame_times
                        if not self.sequence:
                            self.last_access = observed
                        self.latest = jpeg
                        self.frame_times.append(observed)
                        self.sequence += 1
                        self.error = ""
                    self.ready.set()
                    if recovered:
                        logger.info("本机 USB 相机采集已恢复")

    def frame(self):
        with self.guard:
            now = time.monotonic()
            if self.stop.is_set() or not self.frame_times or now - self.frame_times[-1] > FRESH_FRAME_SECONDS:
                raise HTTPException(503, self.error or "本机相机尚无可用画面")
            self.last_access = now
            return self.latest

    def stats(self):
        with self.guard:
            if self.stop.is_set():
                raise HTTPException(503, self.error or "本机 USB 相机已断开")
            now = time.monotonic()
            self.last_access = now
            fresh = bool(self.frame_times and now - self.frame_times[-1] <= FRESH_FRAME_SECONDS)
            fps = 0
            if fresh and len(self.frame_times) >= 2:
                span = self.frame_times[-1] - self.frame_times[0]
                if span > 0:
                    fps = round((len(self.frame_times) - 1) / span, 1)
            return {"fps": fps, "fresh": fresh, "recovering": self.latest is not None and not self.frame_times}

    async def preview(self):
        sent = 0
        while not self.stop.is_set():
            with self.guard:
                sequence, jpeg = self.sequence, self.latest
                self.last_access = time.monotonic()
            if jpeg is not None and sequence != sent:
                sent = sequence
                yield (b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                       + str(len(jpeg)).encode("ascii") + b"\r\n\r\n" + jpeg + b"\r\n")
            await asyncio.sleep(0.008)


@router.get("/devices")
def devices(request: Request):
    native = NATIVE and bool(is_local(request))
    available = discover(helper()) if native else []
    return {"native": native, "devices": [
        {"deviceId": "host-" + item["uid"], "label": item["label"]} for item in available
    ]}


@router.post("/open")
def open_camera(body: OpenRequest, request: Request):
    require_local(request)
    global _active
    app = helper()
    device = next((item for item in discover(app) if "host-" + item["uid"] == body.deviceId), None)
    if not device:
        raise HTTPException(404, "所选 USB 相机已断开，请重新选择")
    with _manager:
        if _active and _active.thread.is_alive():
            raise HTTPException(409, "本机相机正在使用，请关闭其他质检预览后重试")
        camera = Camera(app, device)
        _active = camera
        camera.thread.start()
    if not camera.ready.wait(FIRST_FRAME_SECONDS + LAUNCH_SECONDS) or camera.latest is None or camera.stop.is_set():
        camera.stop.set()
        raise HTTPException(503, camera.error or "本机 USB 相机未及时输出图像，请检查系统相机权限")
    return {"token": camera.token, "label": device["label"], "width": device["width"], "height": device["height"]}


def current(token):
    with _manager:
        camera = _active
        if camera is None or camera.token != token:
            raise HTTPException(404, "相机预览已结束，请重新连接")
        return camera


@router.get("/{token}/preview")
def preview(token: str, request: Request):
    require_local(request)
    camera = current(token)
    camera.stats()
    return StreamingResponse(camera.preview(), media_type="multipart/x-mixed-replace; boundary=frame", headers=NO_CACHE)


@router.get("/{token}/frame")
def get_frame(token: str, request: Request):
    require_local(request)
    return Response(current(token).frame(), media_type="image/jpeg", headers=NO_CACHE)


@router.get("/{token}/stats")
def stats(token: str, request: Request):
    require_local(request)
    return current(token).stats()


@router.post("/{token}/close", status_code=204)
def close_camera(token: str, request: Request):
    require_local(request)
    with _manager:
        camera = _active
        if camera is None or camera.token != token:
            return Response(status_code=204)
        camera.stop.set()
    camera.thread.join(timeout=1.2)
    return Response(status_code=204)
