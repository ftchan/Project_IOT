"""Offline Kokoro text-to-speech for workcell and assistant replies."""

from functools import lru_cache
import re
from shutil import which
from subprocess import PIPE, SubprocessError, run
from threading import Lock
import wave

import numpy as np
from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from .assistant_link import require_assistant
from .speech_audio import condition_wav, pcm_wav
from .speech_models import KOKORO_FILES, KOKORO_FULL, KOKORO_WEIGHTS, model_directory
from .speech_reply_config import read_playback_settings

router = APIRouter(prefix="/api/v1/speech", dependencies=[Depends(require_assistant)])
generation = Lock()
SYNTHESIS_REVISION = 3
ARTICULATION_SPEED = 1.25
SPOKEN_INITIALISMS = re.compile(r"(?<![A-Za-z0-9])(?:ABB|PLC|TCP|UV|PCB|I/O)(?![A-Za-z0-9])", re.I)
# Speaker ranges are specific to the pinned Sherpa-ONNX Kokoro v1.1-zh export.
voices = {
    str(sid): {"id": str(sid), "name": f"{label} {index:02d}", "group": group}
    for group, label, sids in (("female", "女声", range(3, 58)), ("male", "男声", range(58, 103)))
    for index, sid in enumerate(sids, 1)
}


class SpeechRequest(BaseModel):
    voice: str = Field(default="3", min_length=1, max_length=3)
    text: str = Field(min_length=1, max_length=600)
    waitForTurn: bool = False


def installed_kokoro():
    root = model_directory()
    for model, weights in KOKORO_WEIGHTS.items():
        directory = root / model.name
        if all((directory / name).is_file() and (directory / name).stat().st_size > 0 for name in (*KOKORO_FILES, weights)):
            return model, directory
    return None


def synthesis_revision():
    model = installed_kokoro()
    full_precision = model is not None and model[0] == KOKORO_FULL
    return 4 * SYNTHESIS_REVISION + 2 * int(full_precision) + int(which("ffmpeg") is not None)


@lru_cache(maxsize=1)
def load_kokoro(model, directory):
    import sherpa_onnx

    kokoro = sherpa_onnx.OfflineTtsKokoroModelConfig(
        model=str(directory / KOKORO_WEIGHTS[model]),
        voices=str(directory / "voices.bin"),
        tokens=str(directory / "tokens.txt"),
        lexicon=",".join(str(directory / file) for file in ("lexicon-us-en.txt", "lexicon-zh.txt")),
    )
    config = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(kokoro=kokoro, num_threads=2),
        rule_fsts=",".join(str(directory / file) for file in ("date-zh.fst", "phone-zh.fst", "number-zh.fst")),
    )
    if not config.validate():
        raise ValueError("Invalid Kokoro configuration")
    engine = sherpa_onnx.OfflineTts(config)
    if engine.num_speakers != 103:
        raise ValueError("Unexpected Kokoro voice table")
    return engine


@router.get("/voices")
def list_voices():
    if not installed_kokoro():
        raise HTTPException(503, "缺少 Kokoro 模型，请运行语音模型安装命令。")
    return {"voices": list(voices.values())}


@router.post("/synthesis")
def synthesize(body: SpeechRequest):
    return wav_response(generate_wav(body.text, body.voice, read_playback_settings().speed,
                                     wait_for_turn=body.waitForTurn))


def wav_response(audio):
    try:
        prepared = condition_wav(audio)
    except (EOFError, ValueError, wave.Error) as error:
        raise HTTPException(503, "语音音频无效，请重新生成。") from error
    return Response(prepared, media_type="audio/wav", headers={"Cache-Control": "no-store"})


def pronunciation_text(text):
    return SPOKEN_INITIALISMS.sub(lambda match: " " + " ".join(match[0].upper().replace("/", "")) + " ", text)


def adjust_tempo(ffmpeg, samples, rate, ratio):
    try:
        output = run([
            ffmpeg, "-nostdin", "-loglevel", "error", "-f", "f32le", "-ar", str(rate), "-ac", "1", "-i", "pipe:0",
            "-af", f"atempo={ratio:.8f}", "-f", "f32le", "pipe:1",
        ], input=samples.astype("<f4", copy=False).tobytes(), stdout=PIPE, stderr=PIPE, check=True, timeout=10).stdout
        adjusted = np.frombuffer(output, dtype="<f4")
        if adjusted.size and np.isfinite(adjusted).all():
            return adjusted
    except (OSError, SubprocessError, ValueError):
        pass
    return None


def generate_wav(text, voice, speed=1, *, wait_for_turn=False):
    if voice not in voices:
        raise HTTPException(422, "请选择有效的 Kokoro 中文人声。")
    text = text.strip()
    if not text:
        raise HTTPException(422, "没有可播报的内容。")
    model = installed_kokoro()
    if not model:
        raise HTTPException(503, "缺少 Kokoro 模型，请运行语音模型安装命令。")
    acquired = generation.acquire(timeout=12) if wait_for_turn else generation.acquire(blocking=False)
    if not acquired:
        raise HTTPException(503, "正在生成另一段语音，请稍后重试。")
    try:
        from sherpa_onnx import GenerationConfig

        config = GenerationConfig()
        config.sid = int(voice)
        ffmpeg = which("ffmpeg") if speed > ARTICULATION_SPEED else None
        config.speed = ARTICULATION_SPEED if ffmpeg else speed
        config.silence_scale = 0.35
        spoken = pronunciation_text(text).strip()
        # A punctuation boundary gives Kokoro an opening pause even at faster rates.
        if not spoken.startswith(("。", "，", "！", "？")):
            spoken = "，" + spoken
        engine = load_kokoro(*model)
        audio = engine.generate(text=spoken, config=config)
        samples = np.asarray(audio.samples, dtype=np.float32)
        if ffmpeg and samples.size and np.isfinite(samples).all():
            # Synthesize the phonemes at a natural pace, then shorten the waveform without raising pitch.
            adjusted = adjust_tempo(ffmpeg, samples, audio.sample_rate, speed / ARTICULATION_SPEED)
            if adjusted is not None:
                return pcm_wav(adjusted, audio.sample_rate)
            config.speed = speed
            audio = engine.generate(text=spoken, config=config)
            samples = np.asarray(audio.samples, dtype=np.float32)
        if not samples.size or not np.isfinite(samples).all():
            raise ValueError("Invalid Kokoro audio")
        return pcm_wav(samples, audio.sample_rate)
    except ImportError as error:
        raise HTTPException(503, "请先安装 requirements-speech.txt 中的语音依赖。") from error
    except (OSError, RuntimeError, ValueError) as error:
        raise HTTPException(503, "Kokoro 暂时无法合成语音，请检查本地模型。") from error
    finally:
        generation.release()
