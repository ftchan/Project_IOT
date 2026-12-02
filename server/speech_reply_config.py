"""Persist keyword rules and speech playback preferences for the local workstation."""

import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock
from typing import Annotated, Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .speech_models import ROOT

store_lock = Lock()
SpeechSpeed = Annotated[float, Field(ge=0.5, le=2, allow_inf_nan=False)]


class RuleDraft(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    keyword: str = Field(min_length=1, max_length=80)
    match: Literal["exact", "contains"] = "exact"
    mode: Literal["fixed", "ai"] = "fixed"
    text: str = Field(default="", max_length=600)
    voice: str = Field(default="3", min_length=1, max_length=3)
    enabled: bool = True


class Rule(RuleDraft):
    id: UUID
    revision: UUID
    audioSpeed: SpeechSpeed = 1
    audioRevision: int = 0
    audio: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}-[a-f0-9]{24}\.wav$")


class RuleUpdate(RuleDraft):
    revision: UUID


class AISettings(BaseModel):
    apiUrl: str = ""
    model: str = ""
    apiKey: str = ""


class AIUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    apiUrl: str = Field(max_length=2048)
    model: str = Field(max_length=256)
    apiKey: str | None = None


class PlaybackSettings(BaseModel):
    speed: SpeechSpeed = 1
    engine: Literal["backend", "system"] = "backend"
    # Older workstations used separate, browser-local readback preferences.
    autoPlay: bool | None = None


class Configuration(BaseModel):
    ai: AISettings = Field(default_factory=AISettings)
    rules: list[Rule] = Field(default_factory=list)
    playback: PlaybackSettings = Field(default_factory=PlaybackSettings)


def directory():
    return Path(os.environ.get("IOT_SPEECH_REPLY_DIR", ROOT / "var/speech-replies"))


def read_config():
    try:
        return Configuration.model_validate_json((directory() / "config.json").read_bytes())
    except FileNotFoundError:
        return Configuration()
    except (OSError, ValidationError) as error:
        raise HTTPException(503, "无法读取语音回复配置。") from error


def atomic_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
        staging = Path(temporary.name)
        try:
            temporary.write(data)
            temporary.close()
            staging.replace(path)
        finally:
            temporary.close()
            staging.unlink(missing_ok=True)


def write_config(config):
    atomic_write(directory() / "config.json", config.model_dump_json(indent=2).encode("utf-8"))


def read_playback_settings():
    with store_lock:
        return read_config().playback
