"""Image acquisition, annotation, holdout validation and preview model management."""

import asyncio
import hashlib
from importlib import import_module
from importlib.util import find_spec
import json
import math
from tempfile import SpooledTemporaryFile
from threading import Lock
from time import monotonic, perf_counter
from typing import Literal
from urllib.parse import quote
from uuid import uuid4
from zipfile import ZipFile

import cv2
import numpy as np
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from . import annotation_model, annotation_sharing, vision_camera
from .annotation_store import Marks, active_model, samples, selected_items, snapshot
from .local_access import require_annotation_access, require_local
from . import defect_api
from .vision import CAPACITOR_REFERENCE, COATED_CAPACITOR_REFERENCE, image_from_bytes, jpeg
from .vision_api import current_capacitor_reference, database, read_upload, tracking_result, utc_now
from .vision_preview import locate_preview
from .vision_profiles import capacitor_recipe

router = APIRouter(prefix="/api/v1/annotations", tags=["annotations"], dependencies=[Depends(require_annotation_access)])


# Keep native video libraries out of camera workers and JPEG-only sessions.
camera_rtc = None
RTC_AVAILABLE = find_spec("aiortc") is not None and find_spec("av") is not None


async def close_previews():
    if camera_rtc is not None:
        await camera_rtc.close_all()


@router.post("/camera/open")
def open_annotation_camera():
    if not vision_camera.NATIVE:
        raise HTTPException(503, "工作站不支持 USB 相机共享")
    return {**vision_camera.open_device(), "webRtc": RTC_AVAILABLE}


def annotation_token(token: str):
    if not token.startswith("annotation-"):
        raise HTTPException(404, "标注相机预览已结束")
    return token


class PreviewOffer(BaseModel):
    sdp: str = Field(min_length=1, max_length=65536)


@router.post("/camera/{token}/rtc")
async def negotiate_preview(offer: PreviewOffer, session: str = Depends(annotation_token)):
    global camera_rtc
    camera = vision_camera.current(session)
    if camera_rtc is None:
        try:
            camera_rtc = await asyncio.to_thread(import_module, ".camera_rtc", __package__)
        except (ImportError, OSError) as exc:
            raise HTTPException(503, "未安装视频预览组件") from exc
    return await camera_rtc.answer(camera, session, offer.sdp)


@router.post("/camera/{token}/rtc/close", status_code=204)
async def close_preview(session: str = Depends(annotation_token)):
    if camera_rtc is not None:
        await camera_rtc.close_peer(session)


@router.get("/camera/{token}/preview")
def camera_preview(session: str = Depends(annotation_token)):
    return vision_camera.stream_preview(session, vision_camera.LAN_PREVIEW_FPS)


@router.get("/camera/{token}/tracking")
def camera_tracking(response: Response, session: str = Depends(annotation_token)):
    response.headers.update(vision_camera.NO_CACHE)
    return tracking_result(session)


@router.get("/camera/{token}/location")
def camera_location(response: Response, session: str = Depends(annotation_token)):
    camera = vision_camera.current(session)
    response.headers.update(vision_camera.NO_CACHE)
    with camera.guard:
        location = camera.preview_location
    if location is None:
        return None
    sampled, result = location
    age = monotonic() - sampled
    if age >= 1.2:
        return None
    return {**result, "sampleId": round(sampled * 1000), "frameAgeMs": round(age * 1000)}


@router.get("/camera/{token}/stats")
def camera_stats(session: str = Depends(annotation_token)):
    return vision_camera.current(session).stats()


@router.get("/camera/{token}/frame")
def camera_frame(session: str = Depends(annotation_token)):
    return Response(vision_camera.current(session).frame(), media_type="image/jpeg", headers=vision_camera.NO_CACHE)


@router.post("/camera/{token}/close", status_code=204)
async def close_annotation_camera(session: str = Depends(annotation_token)):
    if camera_rtc is not None:
        await camera_rtc.close_peer(session)
    return await asyncio.to_thread(vision_camera.release_camera, session)


_training = Lock()
EXAMPLE = {
    "id": "example", "name": "双电容板示例.png", "source": "example", "width": 1672, "height": 941,
    "marks": {"board": [[238, 155], [1330, 275], [1316, 845], [164, 758]],
              "blue": {"x": 563, "y": 298, "r": 64, "occluded": True},
              "green": {"x": 1207, "y": 354, "r": 81, "occluded": True}},
    "revision": 0, "split": None,
}


class Edit(BaseModel):
    revision: int = Field(ge=0)
    marks: Marks


class ExperimentRequest(BaseModel):
    selection: list[tuple[str, int, Literal["train", "validation"]]]
    options: annotation_model.Options


def version_items(db, version):
    row = db.execute("""SELECT snapshot,report FROM annotation_models
                        LEFT JOIN annotation_experiments USING(version) WHERE version=?""", (version,)).fetchone()
    if not row:
        raise HTTPException(404, "找不到训练版本，请刷新后重试")
    items = samples(db)
    if row["report"]:
        return selected_items(items, json.loads(row["snapshot"]))
    return items if snapshot(items) == row["snapshot"] else None


def state(db, sharing=None):
    items = samples(db)
    current = snapshot(items)
    history, model, active = [], None, None
    rows = db.execute("""SELECT version, created, snapshot, results, active, report FROM annotation_models
                         LEFT JOIN annotation_experiments USING(version)
                         ORDER BY version DESC""")
    for row in rows:
        results = json.loads(row["results"])
        selection = json.loads(row["snapshot"])
        info = {"version": row["version"], "created": row["created"],
                "training": sum(split == "train" for _, _, split in selection),
                "stale": current != row["snapshot"]}
        if row["report"]:
            info["stale"] = selected_items(items, selection) is None
            info["experiment"] = {**json.loads(row["report"]), "selection": selection}
        history.append({**info, "validation": len(results), "boards": sum(r["board"] for r in results),
                        "capacitors": sum(r["blue"] + r["green"] for r in results)})
        if model is None:
            model = {**info, "results": results}
        if row["active"]:
            active = row["version"]
    return {"samples": items, "model": model, "active": active, "history": history,
            "sharing": sharing or annotation_sharing.status(),
            "example": EXAMPLE if not items else None}


@router.get("")
def dataset():
    with database() as db:
        return state(db, annotation_sharing.refresh(db))


def insert(db, data, name, source):
    digest = hashlib.sha256(data).hexdigest()
    try:
        image = image_from_bytes(data)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    db.execute("""INSERT INTO annotation_samples(id, digest, name, source, width, height, image, thumbnail)
                  VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(digest) DO NOTHING""",
               (uuid4().hex, digest, name, source, image.shape[1], image.shape[0], data, jpeg(image, 420)))
    return db.execute("SELECT id FROM annotation_samples WHERE digest = ?", (digest,)).fetchone()[0]


def upload(data, name, source):
    with database() as db, annotation_sharing.editing(db):
        identifier = insert(db, data, name, source)
        return next(item for item in samples(db) if item["id"] == identifier)


class SampleMaintenance(BaseModel):
    confirmation: Literal["重置全部标注", "清空标注图片"]
    snapshot: annotation_sharing.Digest


def maintenance_state(db):
    rows = db.execute("SELECT id, digest, revision FROM annotation_samples ORDER BY id").fetchall()
    labels = [defect_api.label_data(row["digest"]) for row in rows]
    stamp = hashlib.sha256()
    for row, label in zip(rows, labels):
        stamp.update(annotation_sharing.encoded([*row, label]))
    return {"count": len(rows), "snapshot": stamp.hexdigest()}, labels


@router.get("/maintenance", dependencies=[Depends(require_local)])
def maintenance_preview():
    with defect_api.writing, database() as db:
        annotation_sharing.refresh(db)
        return maintenance_state(db)[0]


@router.post("/maintenance", dependencies=[Depends(require_local)])
def maintain_samples(body: SampleMaintenance):
    # Defect files live outside SQLite. Restore them if publication or the DB write fails.
    backups = {}
    with defect_api.writing, database() as db:
        try:
            with annotation_sharing.editing(db):
                preview, labels = maintenance_state(db)
                if preview["snapshot"] != body.snapshot:
                    raise HTTPException(409, "图片或标注已变化，请关闭后重新确认。")
                for label in labels:
                    if not label["strokes"] and label["split"] == "exclude":
                        continue
                    file = defect_api.path("labels", label["digest"])
                    original = file.read_bytes()
                    reset = dict(label, strokes=[], split="exclude", revision=label["revision"] + 1)
                    annotation_sharing.atomic_write(file, annotation_sharing.encoded(reset))
                    backups[file] = original
                if body.confirmation == "清空标注图片":
                    db.execute("DELETE FROM annotation_samples")
                else:
                    db.execute("UPDATE annotation_samples SET marks = '{}', revision = revision + 1")
        except Exception:
            for file, original in backups.items():
                annotation_sharing.atomic_write(file, original)
            raise
    return {"count": preview["count"]}


@router.post("/samples")
async def add_sample(request: Request, name: str = Query(min_length=1, max_length=255),
                     source: Literal["camera", "files"] = "files"):
    return await run_in_threadpool(upload, await read_upload(request), name, source)


def image(db, identifier, thumb=False):
    if identifier == "example":
        data = COATED_CAPACITOR_REFERENCE.read_bytes()
        return jpeg(image_from_bytes(data), 420) if thumb else data
    row = db.execute("SELECT thumbnail FROM annotation_samples WHERE id = ?" if thumb else
                     "SELECT image FROM annotation_samples WHERE id = ?", (identifier,)).fetchone()
    if not row:
        raise HTTPException(404, "找不到这张图片，请刷新样本库")
    return row[0]


def photo(data):
    return Response(data, media_type="image/png" if data.startswith(b"\x89PNG") else "image/jpeg",
                    headers={"Cache-Control": "private, no-store"})


@router.get("/examples/{variant}")
def example(variant: Literal["before", "after"]):
    return photo((CAPACITOR_REFERENCE if variant == "before" else COATED_CAPACITOR_REFERENCE).read_bytes())


@router.get("/samples/{identifier}/image")
def read_image(identifier: str, thumb: bool = False):
    with database() as db:
        return photo(image(db, identifier, thumb))


@router.put("/samples/{identifier}")
def save(identifier: str, edit: Edit):
    with database() as db, annotation_sharing.editing(db):
        if identifier == "example":
            identifier = insert(db, COATED_CAPACITOR_REFERENCE.read_bytes(), EXAMPLE["name"], "example")
        row = db.execute("SELECT width, height, revision, marks FROM annotation_samples WHERE id = ?",
                         (identifier,)).fetchone()
        if not row or row["revision"] != edit.revision:
            raise HTTPException(409, "图片已删除或标注已在其他页面更改，请刷新后重试")
        try:
            edit.marks.check(row["width"], row["height"])
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        marks = edit.marks.model_dump(mode="json", exclude_none=True)
        if marks != json.loads(row["marks"]):
            db.execute("UPDATE annotation_samples SET marks = ?, revision = revision + 1 WHERE id = ?",
                       (json.dumps(marks), identifier))
        return next(item for item in samples(db) if item["id"] == identifier)


@router.delete("/samples/{identifier}")
def delete(identifier: str, revision: int):
    with database() as db, annotation_sharing.editing(db):
        changed = db.execute("DELETE FROM annotation_samples WHERE id = ? AND revision = ?", (identifier, revision))
        if not changed.rowcount:
            raise HTTPException(409, "样本已发生变化，请刷新后重试")
        return state(db)


@router.post("/samples/{identifier}/suggest")
def suggest(identifier: str):
    with database() as db:
        data = image(db, identifier)
        model = active_model(db)
    if model and (prediction := annotation_model.predict(model, data)):
        return prediction
    result = locate_preview(data, current_capacitor_reference())
    if not result["boardCornersPx"]:
        return {}
    size = image_from_bytes(data).shape[1::-1]
    scale = np.array(size) / result["imageSizePx"]
    marks = {"board": (np.array(result["boardCornersPx"]) * scale).round(1).tolist()}
    for body in result["capacitors"]:
        center = np.array(body["centerPx"]) * scale
        radii = np.linalg.norm(np.array(body["contourPx"]) * scale - center, axis=1)
        marks[body["id"].split("_")[0]] = {"x": round(center[0], 1), "y": round(center[1], 1),
                                           "r": round(float(np.median(radii)), 1)}
    return marks


def validate(item, prediction):
    truth = item["marks"]
    board = prediction.get("board")
    # Corner error is measured in original pixels relative to the photo diagonal.
    tolerance = 0.02 * math.hypot(item["width"], item["height"])
    hit = bool(board and max(map(math.dist, board, truth["board"])) <= tolerance)
    result = {"id": item["id"], "name": item["name"], "board": hit, "prediction": prediction}
    for key in ("blue", "green"):
        lid, check = truth[key], prediction.get(key)
        result[key] = bool(check and math.hypot(lid["x"] - check["x"], lid["y"] - check["y"]) <= 0.35 * lid["r"]
                           and abs(lid["r"] - check["r"]) <= 0.30 * lid["r"])
    return result


def try_model(version, data):
    with database() as db:
        row = db.execute("SELECT artifact FROM annotation_models WHERE version = ?", (version,)).fetchone()
    if row is None:
        raise HTTPException(404, "模型版本已更新，请刷新后重试")
    try:
        frame = image_from_bytes(data)
        return {"width": frame.shape[1], "height": frame.shape[0],
                "marks": annotation_model.predict(row[0], frame)}
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/models/{version}/predict")
async def predict(version: int, request: Request):
    # A trial must neither persist the photo nor fall back to another detector.
    return await run_in_threadpool(try_model, version, await read_upload(request))


def build_replay(artifact, training, first_photo, validation, results):
    # A one-photo run can illustrate inference but cannot measure generalization.
    first = training[0]
    checks = validation or [first]
    if not validation:
        results = [validate(first, annotation_model.predict(artifact, first_photo))]
    return {**annotation_model.replay_layers(artifact, first_photo, first["marks"]),
            "training": len(training), "validation": len(validation), "first": first,
            "checks": [{"sample": item, "result": result} for item, result in zip(checks, results, strict=True)]}


@router.get("/models/{version}/replay")
def replay(version: int):
    with database() as db:
        db.execute("BEGIN")
        row = db.execute("SELECT snapshot, results, artifact FROM annotation_models WHERE version=?",
                         (version,)).fetchone()
        if not row:
            raise HTTPException(404, "找不到训练版本，请刷新后重试")
        items = version_items(db, version)
        if not items:
            raise HTTPException(409, "标注或样本已变化，请重新训练后回放")
        training = [item for item in items if item["split"] == "train"]
        validation = [item for item in items if item["split"] == "validation"]
        first_photo = image(db, training[0]["id"])
    try:
        return build_replay(row["artifact"], training, first_photo, validation, json.loads(row["results"]))
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


def dry_example():
    recipe = capacitor_recipe()
    width, height = recipe["boardSizePx"]
    return {"id": "before", "name": "涂胶前", "width": width, "height": height,
           "marks": {"board": recipe["boardCornersPx"], "blue": {"x": 630, "y": 348, "r": 74},
                     "green": {"x": 1382, "y": 384, "r": 96}}}


@router.post("/experiment/examples")
def add_examples():
    with database() as db, annotation_sharing.editing(db):
        for path, item in [(CAPACITOR_REFERENCE, dry_example()), (COATED_CAPACITOR_REFERENCE, EXAMPLE)]:
            photo_data = path.read_bytes()
            digest = hashlib.sha256(photo_data).hexdigest()
            if db.execute("SELECT 1 FROM annotation_samples WHERE digest=?", (digest,)).fetchone():
                continue
            identifier = insert(db, photo_data, "教学样图 · " + item["name"], "example")
            marks = Marks.model_validate(item["marks"])
            marks.check(item["width"], item["height"])
            db.execute("UPDATE annotation_samples SET marks=?, revision=1 WHERE id=?",
                       (marks.model_dump_json(exclude_none=True), identifier))
        return state(db)


@router.post("/experiment/preview/{identifier}")
def experiment_preview(identifier: str, revision: int, options: annotation_model.Options):
    with database() as db:
        db.execute("BEGIN")
        item = next((s for s in samples(db) if s["id"] == identifier and s["split"]), None)
        if not item or item["revision"] != revision:
            raise HTTPException(409, "样本已变化，请刷新后重试")
        data = image(db, identifier)
    try:
        return annotation_model.experiment_preview(data, item["marks"], options)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/demo")
def demo():
    """Run the built-in before/after pair without touching the workstation dataset."""
    if not _training.acquire(blocking=False):
        raise HTTPException(409, "已有训练任务正在运行")
    try:
        dry = dry_example()
        coated = {**EXAMPLE, "id": "after", "name": "涂胶后"}
        data = CAPACITOR_REFERENCE.read_bytes()
        start = perf_counter()
        artifact = annotation_model.train([(data, dry["marks"])])
        elapsed = round((perf_counter() - start) * 1000)
        prediction = annotation_model.predict(artifact, COATED_CAPACITOR_REFERENCE.read_bytes())
        return {**build_replay(artifact, [dry], data, [coated], [validate(coated, prediction)]),
                "trainingMs": elapsed}
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    finally:
        _training.release()


def run_experiment(db, items, options):
    training = [item for item in items if item["split"] == "train"]
    validation = [item for item in items if item["split"] == "validation"]
    if not training or not validation:
        raise HTTPException(422, "实验需要至少一张训练图和一张独立验证图")
    used = []
    start = perf_counter()
    artifact = annotation_model.train(((image(db, item["id"]), item["marks"]) for item in training),
                                      options, used=used)
    elapsed = round((perf_counter() - start) * 1000, 2)
    _, count = annotation_model.model_details(artifact)
    results, offsets = [], []
    prediction_time = 0
    for item in validation:
        data = image(db, item["id"])
        start = perf_counter()
        predicted = annotation_model.predict(artifact, data)
        prediction_time += perf_counter() - start
        results.append(validate(item, predicted))
        for key in ("blue", "green"):
            if lid := predicted.get(key):
                truth = item["marks"][key]
                offsets.append(math.hypot(lid["x"] - truth["x"], lid["y"] - truth["y"]))
    report = annotation_sharing.Experiment(
        options=options, features=count, used=[training[index]["id"] for index in used], bytes=len(artifact),
        trainingMs=elapsed, predictionMs=round(prediction_time * 1000 / len(validation), 2),
        centerError=round(sum(offsets) / len(offsets), 2) if offsets else None, detected=len(offsets))
    return artifact, results, report


@router.post("/train")
def train(experiment: ExperimentRequest | None = None):
    if not _training.acquire(blocking=False):
        raise HTTPException(409, "已有训练任务正在运行")
    try:
        with database() as db:
            sharing = annotation_sharing.refresh(db)
            if sharing["error"]:
                raise HTTPException(409, sharing["error"])
            db.execute("BEGIN")
            original = samples(db)
            before = snapshot(original)
            report = None
            if experiment:
                items = selected_items(original, experiment.selection)
                if not items:
                    raise HTTPException(409, "请检查样本是否重复、标注是否完整或已变更")
                artifact, results, report = run_experiment(db, items, experiment.options)
                elapsed = report.trainingMs
            else:
                items = [item for item in original if item["split"]]
                if not items:
                    raise HTTPException(422, "请先完整标注一张双电容板照片")
                start = perf_counter()
                artifact = annotation_model.train((image(db, item["id"]), item["marks"]) for item in items
                                                  if item["split"] == "train")
                elapsed = round((perf_counter() - start) * 1000)
                results = [validate(item, annotation_model.predict(artifact, image(db, item["id"])))
                           for item in items if item["split"] == "validation"]
            db.commit()
            with annotation_sharing.editing(db):
                if snapshot(samples(db)) != before:
                    raise HTTPException(409, "训练期间样本已更新，请重新训练")
                cursor = db.execute("INSERT INTO annotation_models(created, snapshot, results, artifact) VALUES (?,?,?,?)",
                                    (utc_now(), snapshot(items), json.dumps(results, allow_nan=False), artifact))
                if report:
                    db.execute("INSERT INTO annotation_experiments(version,report) VALUES (?,?)",
                               (cursor.lastrowid, report.model_dump_json()))
                return {**state(db), "trainingMs": elapsed}
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    finally:
        _training.release()


@router.put("/active")
def activate(version: int = Query(ge=0)):
    with database() as db, annotation_sharing.editing(db):
        if version:
            if not version_items(db, version):
                raise HTTPException(409, "模型或标注已经更新，请刷新或重新训练")
        db.execute("UPDATE annotation_models SET active = 0 WHERE active = 1")
        if version:
            db.execute("UPDATE annotation_models SET active = 1 WHERE version = ?", (version,))
        return state(db)


@router.get("/export")
def export():
    def archive():
        with SpooledTemporaryFile(max_size=8 << 20) as stream:
            with ZipFile(stream, "w") as bundle, database() as db:
                db.execute("BEGIN")
                items = samples(db)
                for item in items:
                    data = image(db, item["id"])
                    suffix = ".png" if data.startswith(b"\x89PNG") else ".jpg"
                    item["file"] = "images/" + item["id"] + suffix
                    bundle.writestr(item["file"], data)
                bundle.writestr("annotations.json", json.dumps(
                    {"schema": 1, "units": "original-pixels", "samples": items}, ensure_ascii=False, indent=2))
            stream.seek(0)
            while chunk := stream.read(256 << 10):
                yield chunk

    filename = quote("小智 AI 视觉标注数据集.zip")
    return StreamingResponse(archive(), media_type="application/zip", headers={
        "Content-Disposition": f"attachment; filename=\"xintong-vision-annotation-dataset.zip\"; filename*=UTF-8''{filename}",
    })
