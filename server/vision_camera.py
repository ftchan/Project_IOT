"""Loopback-only preview and JPEG snapshots from an explicitly selected USB camera."""

import asyncio
from collections import deque
from hashlib import sha256
import json
import logging
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import sys
from tempfile import TemporaryFile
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
MAX_JPEG_SIZE = 12 * 1024 * 1024
FRESH_FRAME_SECONDS = 2
FRAME_STALL_SECONDS = 6
FIRST_FRAME_SECONDS = 7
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
    target = cache / ("usb-camera-" + sha256(SOURCE.read_bytes()).hexdigest()[:12])
    with _build:
        if not target.exists():
            cache.mkdir(parents=True, exist_ok=True)
            temporary = cache / f"camera-build-{os.getpid()}"
            try:
                subprocess.run(
                    ["swiftc", "-O", "-module-cache-path", str(cache / "modules"), str(SOURCE), "-o", str(temporary)],
                    capture_output=True, check=True, timeout=60,
                )
                temporary.replace(target)
            except (OSError, subprocess.SubprocessError) as error:
                raise HTTPException(503, "本机 USB 采集组件无法编译，请检查 Xcode Command Line Tools") from error
            finally:
                temporary.unlink(missing_ok=True)
    return target


def discover(executable):
    try:
        result = subprocess.run([executable, "--list"], capture_output=True, check=True, timeout=4)
        return json.loads(result.stdout)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        raise HTTPException(503, "无法枚举本机 USB 工业相机") from error


class Camera:
    def __init__(self, executable, device):
        self.command = [executable, "--capture", device["uid"]]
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
            with TemporaryFile() as errors, subprocess.Popen(
                self.command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=errors,
            ) as process:
                try:
                    error = self.read_frames(process.stdout, recovery_deadline)
                    if error:
                        return error
                    errors.seek(max(0, errors.tell() - 1024))
                    messages = errors.read().decode(errors="replace").strip().splitlines()
                    return messages[-1] if messages else "USB 相机已停止输出图像"
                finally:
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=0.7)
                        except subprocess.TimeoutExpired:
                            process.kill()
        except OSError:
            return "无法读取本机 USB 相机"

    def read_frames(self, stdout, recovery_deadline):
        buffer = bytearray()
        startup_deadline = time.monotonic() + FIRST_FRAME_SECONDS
        if recovery_deadline is not None:
            startup_deadline = min(startup_deadline, recovery_deadline)
        with selectors.DefaultSelector() as selector:
            selector.register(stdout, selectors.EVENT_READ)
            while not self.stop.is_set():
                now = time.monotonic()
                with self.guard:
                    if now - self.last_access > IDLE_SECONDS:
                        self.stop.set()
                        return
                    if self.frame_times and now - self.frame_times[-1] > FRAME_STALL_SECONDS:
                        return "USB 相机持续未输出新帧"
                    if not self.frame_times and now >= startup_deadline:
                        return "本机 USB 相机未及时输出第一帧"
                if not selector.select(timeout=0.2):
                    continue
                data = os.read(stdout.fileno(), 131072)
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
                        recovered = self.sequence > 0 and not self.frame_times
                        self.latest = jpeg
                        self.frame_times.append(time.monotonic())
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
    executable = helper()
    device = next((item for item in discover(executable) if "host-" + item["uid"] == body.deviceId), None)
    if not device:
        raise HTTPException(404, "所选 USB 相机已断开，请重新选择")
    with _manager:
        if _active and _active.thread.is_alive():
            raise HTTPException(409, "本机相机正在使用，请关闭其他质检预览后重试")
        camera = Camera(executable, device)
        _active = camera
        camera.thread.start()
    if not camera.ready.wait(FIRST_FRAME_SECONDS) or camera.latest is None or camera.stop.is_set():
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
