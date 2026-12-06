"""Load the board recipes and pin site limits for the running workstation."""
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, model_validator

BUILTIN = Path(__file__).with_name("vision_recipe.json")
CAPACITORS = Path(__file__).with_name("vision_capacitors_recipe.json")
Byte = Annotated[int, Field(ge=0, le=255)]
Pixels = Annotated[FiniteFloat, Field(ge=0)]
Percentage = Annotated[FiniteFloat, Field(ge=0, le=100)]


class QualityLimits(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    maxGlarePct: Percentage
    maxDarkPct: Percentage
    minSharpness: Pixels


class U6Settings(BaseModel):
    """Tunable segmentation and acceptance limits for a board recipe."""
    model_config = ConfigDict(extra="forbid", strict=True)
    minSaturation: Byte
    minRedDifference: Byte
    minCoveragePct: Percentage
    maxGapPx: Pixels
    minWidthPx: Pixels
    maxWidthPx: Pixels
    maxWidthSpreadPx: Pixels
    maxOutsidePixels: Annotated[int, Field(ge=0)]
    imageQuality: QualityLimits

    @model_validator(mode="after")
    def ordered_width(self):
        if self.minWidthPx > self.maxWidthPx:
            raise ValueError("胶宽下限超过上限")
        return self


class FieldProfile(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=80)
    revision: int = Field(ge=1)
    settings: U6Settings


@lru_cache(maxsize=8)
def encoded_recipe(path, geometry=BUILTIN):
    # Pin both geometry and site limits for the lifetime of this process.
    config = json.loads(BUILTIN.read_text(encoding="utf-8"))
    if geometry != BUILTIN:
        config.update(json.loads(geometry.read_text(encoding="utf-8")))
        del config["referenceCorners"], config["outline"]
    if path:
        profile = FieldProfile.model_validate_json(Path(path).read_text(encoding="utf-8"))
        config.update(id=profile.id, name=profile.name, revision=profile.revision)
        config.update(profile.settings.model_dump())
    return json.dumps(config, sort_keys=True, separators=(",", ":"))


def recipe():
    return json.loads(encoded_recipe(os.environ.get("IOT_U6_PROFILE", "")))


def capacitor_recipe():
    return json.loads(encoded_recipe(os.environ.get("IOT_CAPACITORS_PROFILE", ""), CAPACITORS))


def recipe_digest(config):
    return hashlib.sha256(json.dumps(config, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
