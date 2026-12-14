"""Loopback WebSocket for opt-in microphone capture and speech events."""

import asyncio
import logging
from queue import Empty, Full, Queue
from threading import Event, Lock
from uuid import uuid4

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
import numpy as np

from .local_access import is_local
from .assistant_link import speech_display
from .speech import Engines, FRAME_MS, Recognition, SAMPLE_RATE
from .speech_replies import resolve_rule, rule_match

router = APIRouter()
logger = logging.getLogger("uvicorn.error")
microphone = Lock()
_active_stop: Event | None = None
engines = None


def error_event(code, message, recoverable=False):
    return {
        "type": "error", "id": uuid4().hex, "sessionId": None,
        "code": code, "message": message, "recoverable": recoverable,
    }


class CaptureInterrupted(Exception):
    pass


class SilentMicrophone(Exception):
    pass


class AudioFrames:
    def __init__(self, rate):
        self.rate = rate
        self.pending = Queue(maxsize=500 // FRAME_MS)
        self.overflow = Event()

    def push(self, samples):
        try:
            self.pending.put_nowait(samples)
        except Full:
            self.overflow.set()

    def drain(self):
        while True:
            try:
                self.pending.get_nowait()
            except Empty:
                return


def capture(sd, recognition_engines, emit, stop, pause, resume_listening=None, barge_in=None, *, direct=False):
    try:
        sd.check_input_settings(samplerate=SAMPLE_RATE, channels=1, dtype="float32")
        rate = SAMPLE_RATE
    except sd.PortAudioError:
        rate = round(sd.query_devices(kind="input")["default_samplerate"])
    audio = AudioFrames(rate)

    def on_audio(indata, _frames, _time, status):
        if stop.is_set() or pause.is_set():
            return
        if status.input_overflow:
            audio.overflow.set()
        audio.push(indata[:, 0].copy())

    with sd.InputStream(samplerate=rate, blocksize=rate * FRAME_MS // 1000,
                        channels=1, dtype="float32", callback=on_audio):
        recognize_frames(audio, recognition_engines, emit, stop, pause, resume_listening, barge_in,
                         direct=direct, check_silence=True)


def recognize_frames(audio, recognition_engines, emit, stop, pause, resume_listening, barge_in,
                     *, direct, check_silence=False):
    recognition = Recognition(recognition_engines, audio.rate, emit, direct=direct)
    suspended = pause.is_set()
    monitoring_wake = False
    if suspended:
        recognition.suspend()
    else:
        recognition.start("started")
    missed_frames = silent_samples = 0
    while not stop.is_set():
        requested = pause.is_set()
        requested_barge = bool(barge_in is not None and barge_in.is_set() and not requested and not direct)
        if suspended != requested:
            suspended = requested
            missed_frames = silent_samples = 0
            if suspended:
                # Both producers stop while paused. Frames queued after resume
                # already belong to the new utterance.
                audio.drain()
                audio.overflow.clear()
                monitoring_wake = False
                recognition.suspend()
            elif requested_barge:
                monitoring_wake = True
                recognition.monitor_wake()
            elif resume_listening is not None and resume_listening.is_set():
                resume_listening.clear()
                monitoring_wake = False
                recognition.start_listening("resumed")
            else:
                monitoring_wake = False
                recognition.start("resumed")
        elif monitoring_wake != requested_barge:
            monitoring_wake = requested_barge
            audio.drain()
            audio.overflow.clear()
            missed_frames = silent_samples = 0
            if monitoring_wake:
                recognition.monitor_wake()
            elif recognition.barge_in:
                recognition.start("resumed")
        if suspended:
            stop.wait(FRAME_MS / 1000)
            continue
        if audio.overflow.is_set():
            audio.overflow.clear()
            audio.drain()
            # A gap in wake-word detection invalidates its history, but no utterance was lost.
            if direct or recognition.asr_stream is not None:
                message = "麦克风音频已恢复，请重新说一遍。" if direct else "麦克风音频中断，已恢复，请重新唤醒。"
                emit(error_event("audio_overflow", message, True))
            if monitoring_wake:
                recognition.monitor_wake()
            else:
                recognition.start("audio_overflow")
            missed_frames = silent_samples = 0
        try:
            samples = audio.pending.get(timeout=0.1)
        except Empty:
            missed_frames += 1
            if missed_frames >= 30:
                raise CaptureInterrupted()
            continue
        if pause.is_set() or stop.is_set() or audio.overflow.is_set():
            continue
        missed_frames = 0
        if check_silence:
            silent_samples = 0 if np.any(samples) else silent_samples + len(samples)
            if silent_samples >= audio.rate * 2:
                raise SilentMicrophone()
        recognition.accept(samples)
        if monitoring_wake and not recognition.barge_in:
            # Wake word was spoken during TTS playback — exit barge-in monitoring into active listening.
            monitoring_wake = False
            if barge_in is not None:
                barge_in.clear()
        if recognition.finished:
            return


def run_capture(emit, stop, pause, resume_listening=None, barge_in=None, *, direct=False, browser_audio=None):
    global engines
    try:
        if browser_audio is None:
            import sounddevice as sd

        if engines is None:
            engines = Engines.load()
    except (ImportError, OSError, RuntimeError, ValueError) as error:
        logger.warning("Unable to initialize local speech: %s", error)
        if isinstance(error, ImportError):
            message = "请先安装 requirements-speech.txt 中的语音依赖并重启服务。"
        elif isinstance(error, FileNotFoundError):
            message = "缺少语音配置或模型，请检查配置并运行语音模型安装命令。"
        else:
            message = "本地语音初始化失败，请检查语音配置、模型和 PortAudio。"
        emit(error_event("initialization_failed", message))
        return
    if browser_audio is not None:
        try:
            recognize_frames(browser_audio, engines, emit, stop, pause, resume_listening, barge_in, direct=direct)
        except CaptureInterrupted:
            emit(error_event("microphone_unavailable", "浏览器麦克风音频已中断，请重新开启监听。"))
        return

    for attempt in range(2):
        if stop.is_set():
            return
        try:
            capture(sd, engines, emit, stop, pause, resume_listening, barge_in, direct=direct)
            return
        except SilentMicrophone:
            emit(error_event("silent_input", "麦克风没有输入，请检查系统麦克风授权和默认输入设备。"))
            return
        except (sd.PortAudioError, CaptureInterrupted) as error:
            logger.warning("Local microphone input failed: %s", error)
            if attempt == 0:
                emit(error_event("reconnecting", "正在重新连接麦克风…", True))
                stop.wait(0.35)
    emit(error_event("microphone_unavailable", "无法读取系统默认麦克风，请检查设备和权限后重试。"))


@router.websocket("/ws/v1/speech")
async def speech_events(socket: WebSocket):
    global _active_stop
    local = is_local(socket)
    display = None if local else speech_display(socket)
    if not local and display is None:
        await socket.close(code=1008)
        return
    direct = socket.query_params.get("mode") == "direct"
    browser_audio = None
    if socket.query_params.get("source") == "browser":
        try:
            rate = int(socket.query_params.get("rate", ""))
        except ValueError:
            rate = 0
        if not 8000 <= rate <= 192000:
            await socket.close(code=1008)
            return
        browser_audio = AudioFrames(rate)
    await socket.accept()
    acquired = microphone.acquire(blocking=False)
    if not acquired:
        # Gracefully wait for a reloading/closing tab to finish releasing the microphone lock.
        loop = asyncio.get_running_loop()
        started_wait = loop.time()
        while not acquired:
            elapsed = loop.time() - started_wait
            closing = _active_stop is not None and _active_stop.is_set()
            limit = 3.0 if closing else 0.65
            if elapsed >= limit:
                break
            await asyncio.sleep(0.05)
            acquired = microphone.acquire(blocking=False)
    if not acquired:
        await socket.send_json(error_event("microphone_busy", "另一个窗口正在监听，请先在该窗口停止监听。"))
        await socket.close()
        return

    stop, pause, resume_listening, barge_in = Event(), Event(), Event(), Event()
    _active_stop = stop
    events = asyncio.Queue(maxsize=128)
    loop = asyncio.get_running_loop()

    def enqueue(event):
        if events.full():
            stop.set()
            while not events.empty():
                events.get_nowait()
            events.put_nowait(error_event("client_overflow", "客户端接收过慢，请重新开启监听。"))
            events.put_nowait(None)
        elif not stop.is_set():
            events.put_nowait(event)

    def emit(event):
        if event and event["type"] == "transcript" and event["isFinal"] and not event.get("declined"):
            try:
                rule = resolve_rule(event["text"])
            except HTTPException:
                loop.call_soon_threadsafe(enqueue, error_event("reply_config", "无法读取语音回复配置。", True))
            else:
                if rule:
                    event["replyRule"] = rule_match(rule)
        loop.call_soon_threadsafe(enqueue, event)

    def worker():
        try:
            run_capture(emit, stop, pause, resume_listening, barge_in, direct=direct, browser_audio=browser_audio)
        except Exception:
            logger.exception("Local speech recognition failed")
            emit(error_event("recognition_failed", "本地识别已中断，请重新开启监听。"))
        finally:
            emit(None)

    async def send():
        while (event := await events.get()) is not None:
            await asyncio.wait_for(socket.send_json(event), timeout=3)

    async def receive():
        while True:
            message = await socket.receive()
            if message["type"] == "websocket.disconnect":
                return
            packet = message.get("bytes")
            if browser_audio is not None and packet is not None:
                if len(packet) != (browser_audio.rate * FRAME_MS // 1000) * 4:
                    await socket.close(code=1003)
                    return
                samples = np.frombuffer(packet, dtype="<f4")
                if not np.isfinite(samples).all():
                    await socket.close(code=1003)
                    return
                if not pause.is_set():
                    browser_audio.push(np.clip(samples, -1, 1))
                continue
            text = message.get("text")
            if text == "suspend":
                resume_listening.clear()
                barge_in.clear()
                pause.set()
            elif text == "monitor_wake":
                resume_listening.clear()
                pause.clear()
                barge_in.set()
            elif text == "resume_listening":
                barge_in.clear()
                if pause.is_set():
                    resume_listening.set()
                    pause.clear()
            elif text == "resume":
                resume_listening.clear()
                barge_in.clear()
                pause.clear()

    async def watch_display():
        while speech_display(socket) is display:
            await asyncio.sleep(0.25)

    capture_task = asyncio.create_task(asyncio.to_thread(worker))
    tasks = {asyncio.create_task(send()), asyncio.create_task(receive())}
    if display is not None:
        tasks.add(asyncio.create_task(watch_display()))
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    except (WebSocketDisconnect, RuntimeError, TimeoutError):
        pass
    finally:
        stop.set()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        try:
            await capture_task
        finally:
            if _active_stop is stop:
                _active_stop = None
            microphone.release()
        try:
            await socket.close()
        except (WebSocketDisconnect, RuntimeError):
            pass
