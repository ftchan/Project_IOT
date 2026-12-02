"""Run two segmentation settings on one registered photograph, outside production records."""

from base64 import b64encode
from hashlib import sha256
import json
from typing import Literal

import cv2
import numpy as np
from fastapi import APIRouter, HTTPException, Query, Request
from starlette.concurrency import run_in_threadpool

from .vision import (MAX_EDGE, SAMPLES, _analysis_lock, adjudicate, image_from_bytes,
                     image_quality, jpeg, locate, measure_glue, recipe, resized)
from .vision_api import BASE, database, read_upload

router = APIRouter(prefix=BASE, tags=["vision"])


def preview(image, edge=640):
    return "data:image/jpeg;base64," + b64encode(jpeg(image, edge)).decode("ascii")


def compare_photo(data, parameter, candidate, config=None):
    config = recipe() if config is None else config
    if "imageQuality" not in config:
        raise ValueError("该历史配方缺少三态判定参数，可上传原图并选择当前配方做对照")
    original = image_from_bytes(data)
    work = resized(original, MAX_EDGE)
    with _analysis_lock:
        location = locate(work, original.shape[1::-1], config)
        if location is None:
            raise ValueError("未可靠定位 U6，无法进行同图对照")
        _, matrix, _, _, outline = location
        try:
            inverse = np.linalg.inv(matrix)
        except np.linalg.LinAlgError as error:
            raise ValueError("PCB 配准不稳定，请重新采图") from error
        rectified = cv2.warpPerspective(work, inverse, tuple(config["boardSizePx"]))
        quality = image_quality(rectified, outline, config)
        x, y, width, height = cv2.boundingRect(outline)
        margin = config["allowedRadiusPx"] * 3
        left, top = max(0, x - margin), max(0, y - margin)
        right, bottom = min(rectified.shape[1], x + width + margin), min(rectified.shape[0], y + height + margin)
        roi = np.s_[top:bottom, left:right]
        trials = []
        for setting in (config[parameter], candidate):
            settings = {**config, parameter: setting}
            metrics, marked, mask = measure_glue(rectified, outline, settings, with_mask=True)
            status, reason, _ = adjudicate(metrics, quality, settings)
            trials.append({
                "value": setting, "status": status, "reason": reason, "glue": metrics,
                "overlay": preview(marked[roi]), "maskBits": b64encode(np.packbits(mask[roi] > 0)).decode("ascii"),
            })
    return {
        "imageSha256": sha256(data).hexdigest(), "recipe": config, "parameter": parameter,
        "original": preview(original), "rectified": preview(rectified[roi]),
        "crop": [left, top, right - left, bottom - top], "trials": trials,
    }


@router.post("/comparison")
async def compare(request: Request, parameter: Literal["minSaturation", "minRedDifference"],
                  candidate: int = Query(ge=0, le=255), source: Literal["sample", "upload", "record"] = "sample",
                  inspectionId: str | None = Query(default=None, max_length=80)):
    config = None
    if source == "upload":
        data = await read_upload(request)
    elif source == "record":
        with database() as db:
            row = db.execute("""SELECT c.image,s.recipe FROM captures c JOIN sessions s ON s.id=c.session_id
                                WHERE c.session_id=? AND c.sequence=2""", (inspectionId,)).fetchone()
        if not row:
            raise HTTPException(404, "该质检记录没有涂胶后原图")
        data = row["image"]
        config = json.loads(row["recipe"])
    else:
        data = SAMPLES[2].read_bytes()
    try:
        return await run_in_threadpool(compare_photo, data, parameter, candidate, config)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
