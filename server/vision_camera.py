"""Shared workstation preview and JPEG snapshots from an explicitly selected USB camera."""

import asyncio
from collections import deque
from hashlib import sha256
import json
import logging
import multiprocessing
import os
from pathlib import Path
import plistlib
import selectors
import shutil
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Condition, Event, Lock, Thread
import time
from uuid import uuid4

import cv2
import numpy as np
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from .local_access import is_local, require_local
from .vision_preview import PreviewRegistration

router = APIRouter(prefix="/api/v1/vision/camera", tags=["vision"])
ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "server" / "usb_camera.swift"
WINDOWS = sys.platform == "win32"
NATIVE = WINDOWS or sys.platform == "darwin"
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
LAN_PREVIEW_FPS = 8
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


def helper():
    if WINDOWS:
        return None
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
    if WINDOWS:
        from . import windows_camera
        try:
            return windows_camera.discover()
        except (ImportError, OSError, RuntimeError) as error:
            raise HTTPException(503, "无法枚举 Windows 相机，请检查驱动并更新 requirements.txt 依赖") from error
    try:
        result = subprocess.run([app / EXECUTABLE, "--list"], capture_output=True, check=True, timeout=4)
        return json.loads(result.stdout)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        raise HTTPException(503, "无法枚举本机 USB 工业相机") from error


def preview_image(jpeg):
    """Make a display copy only. Capture and inspection always use the original."""
    try:
        frame = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        if frame is None:
            return None
        height, width = frame.shape[:2]
        scale = min(1280 / width, 720 / height)
        if scale < 1:
            size = (max(1, round(width * scale)), max(1, round(height * scale)))
            frame = cv2.resize(frame, size, interpolation=cv2.INTER_AREA)
        return frame
    except cv2.error:
        return None


def encode_lan_preview(jpeg):
    frame = preview_image(jpeg)
    if frame is None:
        return None
    try:
        ok, encoded = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 75])
        return encoded.tobytes() if ok else None
    except cv2.error:
        return None


class Camera:
    def __init__(self, app, device, token_prefix=""):
        self.app = app
        self.device = device.copy()
        self.device_id = device["uid"]
        self.token = token_prefix + uuid4().hex
        self.ready = Event()
        self.stop = Event()
        self.guard = Lock()
        self.new_frame = Condition(self.guard)
        self.clients = {self.token: time.monotonic()}
        self.latest = None
        self.frame_times = deque(maxlen=61)
        self.capture_timing = None
        self.sequence = 0
        self.preview_location = None
        self.tracking_until = 0
        self.tracking_thread = None
        self.preview_registration = PreviewRegistration()
        # Only the ASGI loop updates this slot. No encoder runs without a viewer.
        self.rtc_source = None
        self.lan_job = None
        self.lan_sequence = 0
        self.lan_next = 0.0
        self.error = ""
        self.thread = Thread(target=self.read, name="vision-usb-camera", daemon=True)

    def subscribe(self, token_prefix=""):
        with self.guard:
            if self.stop.is_set():
                raise HTTPException(503, "相机正在重新连接")
            token = token_prefix + uuid4().hex
            self.clients[token] = time.monotonic()
            return token

    def touch(self, token):
        with self.guard:
            if token not in self.clients or self.stop.is_set():
                return False
            self.clients[token] = time.monotonic()
            return True

    def unsubscribe(self, token):
        with self.guard:
            if self.clients.pop(token, None) is None or self.clients:
                return False
            self.stop.set()
            return True

    def idle(self, now):
        # Called under guard. A disconnected tab must not keep its lease alive
        # merely because another subscriber is receiving frames.
        if self.sequence:
            for token, seen in list(self.clients.items()):
                if now - seen > IDLE_SECONDS:
                    del self.clients[token]
        if self.clients:
            return False
        self.stop.set()
        return True

    def publish(self, jpeg):
        with self.guard:
            observed = time.monotonic()
            recovered = self.sequence > 0 and not self.frame_times
            if not self.sequence:
                for token in self.clients:
                    self.clients[token] = observed
            self.latest = jpeg
            self.frame_times.append(observed)
            self.sequence += 1
            self.new_frame.notify_all()
            self.error = ""
        self.ready.set()
        if recovered:
            logger.info("本机 USB 相机采集已恢复")

    def read(self):
        recovery_deadline = None
        retry_delay = 0.5
        try:
            while not self.stop.is_set():
                now = time.monotonic()
                with self.guard:
                    if self.idle(now):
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
                    self.capture_timing = None
                    self.preview_location = None
                    self.preview_registration = PreviewRegistration()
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

    def windows_capture(self, recovery_deadline):
        from .windows_camera import capture
        context = multiprocessing.get_context("spawn")
        reader, writer = context.Pipe(duplex=False)
        worker = context.Process(target=capture, args=(self.device_id, writer), daemon=True)
        try:
            worker.start()
            writer.close()
            deadline = min(recovery_deadline or float("inf"), time.monotonic() + FIRST_FRAME_SECONDS)
            while not self.stop.is_set():
                now = time.monotonic()
                with self.guard:
                    if self.idle(now):
                        return
                if now >= deadline:
                    return "Windows 相机持续未输出新帧"
                if not reader.poll(.2):
                    continue
                data = reader.recv_bytes(MAX_JPEG_SIZE)
                if data.startswith(b"size") and len(data) == 12:
                    self.device.update(width=int.from_bytes(data[4:8]), height=int.from_bytes(data[8:]))
                elif data.startswith(b"perf"):
                    report = json.loads(data[4:])
                    with self.guard:
                        self.capture_timing = report
                elif data.startswith(b"\xff\xd8"):
                    self.publish(data)
                    deadline = time.monotonic() + FRAME_STALL_SECONDS
        except (OSError, EOFError, RuntimeError):
            return "Windows 相机采集中断，请检查 USB 连接、权限和设备占用"
        finally:
            reader.close()
            writer.close()
            if worker.is_alive():
                worker.terminate()
            if worker.pid:
                worker.join(timeout=1)

    def capture_once(self, recovery_deadline):
        if WINDOWS:
            return self.windows_capture(recovery_deadline)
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
                    if self.idle(now):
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
                    jpeg = bytes(memoryview(buffer)[4:4 + length])
                    del buffer[:4 + length]
                    self.publish(jpeg)

    def frame_with_age(self, max_age, *, prefer_fresh=False):
        with self.guard:
            # Polls can repeatedly land just before a slow USB camera's next frame.
            if prefer_fresh and self.frame_times and not self.stop.is_set():
                age = time.monotonic() - self.frame_times[-1]
                if 0.10 < age < max_age:
                    self.new_frame.wait(timeout=min(0.15, max_age - age))
            now = time.monotonic()
            age = now - self.frame_times[-1] if self.frame_times else float("inf")
            if self.stop.is_set() or age > max_age:
                raise HTTPException(503, self.error or "本机相机尚无可用画面")
            return self.latest, age

    def frame(self):
        return self.frame_with_age(FRESH_FRAME_SECONDS)[0]

    def stats(self):
        with self.guard:
            if self.stop.is_set():
                raise HTTPException(503, self.error or "本机 USB 相机已断开")
            now = time.monotonic()
            fresh = bool(self.frame_times and now - self.frame_times[-1] <= FRESH_FRAME_SECONDS)
            fps = 0
            if fresh and len(self.frame_times) >= 2:
                span = self.frame_times[-1] - self.frame_times[0]
                if span > 0:
                    fps = round((len(self.frame_times) - 1) / span, 1)
            stats = {"fps": fps, "fresh": fresh, "sharedTracking": True, "subscribers": len(self.clients),
                     "recovering": self.latest is not None and not self.frame_times}
            if fresh and self.capture_timing is not None:
                stats["captureTiming"] = self.capture_timing
            if fresh and self.preview_location is not None:
                sampled, result = self.preview_location
                if now - sampled < 1.2:
                    stats["processingMs"] = result.get("processingMs")
            return stats

    async def preview(self, token, fps):
        remote = token.startswith("annotation-")
        sent = 0
        interval = 1 / (LAN_PREVIEW_FPS if remote else fps)
        while not self.stop.is_set():
            started = time.monotonic()
            with self.guard:
                if token not in self.clients:
                    return
                self.clients[token] = started
                sequence = self.sequence
                jpeg = self.latest if self.frame_times and started - self.frame_times[-1] <= FRESH_FRAME_SECONDS else None
            next_frame = started + interval
            if remote and jpeg is not None and sequence != sent:
                # All viewers share one in-flight encode or its completed result.
                # Never queue frames behind a slow encode or cancel it on disconnect.
                if self.lan_job is None or (self.lan_job.done() and started >= self.lan_next
                                            and sequence != self.lan_sequence):
                    self.lan_sequence = sequence
                    self.lan_next = next_frame
                    self.lan_job = asyncio.get_running_loop().run_in_executor(None, encode_lan_preview, jpeg)
                sequence = self.lan_sequence
                if self.lan_next > started:
                    next_frame = self.lan_next
                jpeg = await asyncio.shield(self.lan_job)
                if self.stop.is_set() or not self.touch(token):
                    return
            if jpeg is not None and sequence != sent:
                sent = sequence
                yield b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: " + str(len(jpeg)).encode("ascii") + b"\r\n\r\n"
                yield jpeg
                yield b"\r\n"
            await asyncio.sleep(max(0, next_frame - time.monotonic()))


@router.get("/devices")
def devices(request: Request):
    native = NATIVE and bool(is_local(request))
    if not native:
        return {"native": False, "devices": []}
    with _manager:
        active = _active if _active and not _active.stop.is_set() else None
    # Both pages follow the same camera, even if OS device ordering changes.
    available = [active.device] if active else discover(helper())
    return {"native": True, "devices": [
        {"deviceId": "host-" + item["uid"], "label": item["label"]} for item in available
    ]}


@router.post("/open")
def open_camera(body: OpenRequest, request: Request):
    require_local(request)
    return open_device(body.deviceId)


def open_device(device_id=None):
    # LAN annotation follows the active or first configured camera only.
    prefix = "annotation-" if device_id is None else ""
    global _active
    with _manager:
        if _active and _active.thread.is_alive():
            if device_id is not None and "host-" + _active.device_id != device_id:
                raise HTTPException(409, "工作站正在使用另一台相机，请重新检测")
            camera = _active
            token = camera.subscribe(prefix)
        else:
            app = helper()
            device = next((item for item in discover(app) if device_id is None or "host-" + item["uid"] == device_id), None)
            if not device:
                raise HTTPException(404, "所选 USB 相机已断开，请重新选择")
            camera = Camera(app, device, prefix)
            _active = camera
            token = camera.token
            camera.thread.start()
    if not camera.ready.wait(FIRST_FRAME_SECONDS + LAUNCH_SECONDS) or not camera.touch(token):
        camera.unsubscribe(token)
        raise HTTPException(503, camera.error or "本机 USB 相机未及时输出图像，请检查系统相机权限")
    device = camera.device
    return {"token": token, "label": device["label"], "width": device["width"], "height": device["height"],
            **camera.stats()}


def current(token):
    with _manager:
        camera = _active
        if camera is None or not camera.touch(token):
            raise HTTPException(404, "相机预览已结束，请重新连接")
        return camera


@router.get("/{token}/preview")
def preview(token: str, request: Request, fps: int = 30):
    require_local(request)
    return stream_preview(token, fps)


def stream_preview(token, fps):
    camera = current(token)
    return StreamingResponse(camera.preview(token, max(1, min(fps, 30))),
                             media_type="multipart/x-mixed-replace; boundary=frame", headers=NO_CACHE)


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
    return release_camera(token)


def release_camera(token):
    with _manager:
        camera = _active
        if camera and camera.unsubscribe(token):
            camera.thread.join(timeout=1.2)
    return Response(status_code=204)
