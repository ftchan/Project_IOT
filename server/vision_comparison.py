"""Run two segmentation settings on one registered photograph, outside production records."""

from base64 import b64encode
from hashlib import sha256
import json
from typing import Literal

import cv2
import numpy as np
from fastapi import APIRouter, HTTPException, Query, Request
from starlette.concurrency import run_in_threadpool

from .vision import (SAMPLES, CapacitorReference, _analysis_lock, draw_capacitor_position, inspect_glue, jpeg, locate_recipe,
                     prepare_photo, recipe)
from .vision_api import BASE, current_capacitor_reference, database, read_capacitor_reference, read_upload, workstation_lens
from .vision_lens import LensCalibration

router = APIRouter(prefix=BASE, tags=["vision"])


def preview(image, edge=640):
    return "data:image/jpeg;base64," + b64encode(jpeg(image, edge)).decode("ascii")


def compare_photo(data, parameter, candidate, config=None, *, lens: LensCalibration | None = None,
                  capacitor_reference: CapacitorReference | None = None):
    allow_alternate = config is None
    config = recipe() if config is None else config
    if "imageQuality" not in config:
        raise ValueError("该历史配方缺少图像质量判定参数，可上传原图并选择当前配方做对照")
    original, work = prepare_photo(data, lens)
    with _analysis_lock:
        config, location = locate_recipe(work, original.shape[1::-1], config, allow_alternate=allow_alternate,
                                         capacitor_reference=capacitor_reference)
        if location is None or location[0].get("unverifiedTargets"):
            raise ValueError("未可靠定位此板型的胶路，无法进行同图对照")
        _, matrix, _, _, outline = location
        try:
            inverse = np.linalg.inv(matrix)
        except np.linalg.LinAlgError as error:
            raise ValueError("PCB 配准不稳定，请重新采图") from error
        rectified = cv2.warpPerspective(work, inverse, tuple(config["boardSizePx"]))
        paths = np.concatenate([np.float32(target["pathPx"]) for target in config["targets"]]) if outline is None else outline
        x, y, width, height = cv2.boundingRect(paths)
        margin = config["allowedRadiusPx"] * 3
        left, top = max(0, x - margin), max(0, y - margin)
        right, bottom = min(rectified.shape[1], x + width + margin), min(rectified.shape[0], y + height + margin)
        roi = np.s_[top:bottom, left:right]
        trials = []
        for setting in (config[parameter], candidate):
            settings = {**config, parameter: setting}
            inspection, marked, mask = inspect_glue(rectified, outline, settings)
            if outline is None:
                draw_capacitor_position(marked, np.eye(3), settings, board=False)
            trials.append({
                "value": setting, "status": inspection["status"], "reason": inspection["reason"],
                "glue": inspection["glue"],
                "overlay": preview(marked[roi]), "maskBits": b64encode(np.packbits(mask[roi] > 0)).decode("ascii"),
            })
            if "regions" in inspection:
                trials[-1]["regions"] = inspection["regions"]
    return {
        "imageSha256": sha256(data).hexdigest(), "recipe": config, "parameter": parameter,
        "original": preview(original), "rectified": preview(rectified[roi]),
        "crop": [left, top, right - left, bottom - top], "trials": trials,
        "lensCalibration": lens.model_dump(mode="json") if lens else None,
    }


@router.post("/comparison")
async def compare(request: Request, parameter: Literal["minSaturation", "minRedDifference"],
                  candidate: int = Query(ge=0, le=255), source: Literal["sample", "upload", "record"] = "sample",
                  inspectionId: str | None = Query(default=None, max_length=80), applyLens: bool = False):
    config = None
    lens = None
    custom = None
    if source == "upload":
        data = await read_upload(request)
        custom = await run_in_threadpool(current_capacitor_reference)
        if applyLens:
            lens = await run_in_threadpool(workstation_lens, required=True)
    elif source == "record":
        with database() as db:
            row = db.execute("""SELECT c.image,c.result,s.recipe FROM captures c JOIN sessions s ON s.id=c.session_id
                                WHERE c.session_id=? AND c.sequence=2""", (inspectionId,)).fetchone()
            if not row:
                raise HTTPException(404, "该质检记录没有涂胶后原图")
            config = json.loads(row["recipe"])
            if "referenceId" in config:
                custom = read_capacitor_reference(db, config["referenceId"])
        data = row["image"]
        profile = json.loads(row["result"]).get("lensCalibration")
        if profile:
            lens = LensCalibration.model_validate(profile)
    else:
        data = SAMPLES[2].read_bytes()
    try:
        return await run_in_threadpool(compare_photo, data, parameter, candidate, config, lens=lens, capacitor_reference=custom)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
