"""Git-friendly defect labels reference the annotation studio's original image digest."""
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
from threading import Lock
from typing import Annotated, Literal
import re

import cv2
import numpy as np
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat
from starlette.concurrency import run_in_threadpool

from . import annotation_sharing as sharing, defect_model as model
from .local_access import require_annotation_access
from .vision_api import DEFAULT_DB, database, read_upload

router = APIRouter(prefix="/api/v1/annotations/defects", dependencies=[Depends(require_annotation_access)])
Unit = Annotated[FiniteFloat, Field(ge=0, le=1)]
Digest = sharing.Digest
writing = Lock()
training = Lock()


class Stroke(BaseModel):
    model_config = ConfigDict(extra="forbid")
    label: int = Field(ge=0, lt=model.SIZE)
    width: float = Field(ge=.001, le=.2)
    points: list[tuple[Unit, Unit]] = Field(min_length=1, max_length=5000)


class Annotation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    strokes: list[Stroke] = Field(max_length=1000)
    split: Literal["exclude", "train", "validation"]
    revision: int = Field(ge=0)
    digest: Digest


class Options(BaseModel):
    trees: int = Field(default=24, ge=4, le=64)
    depth: int = Field(default=12, ge=3, le=18)
    snapshot: Digest


def root():
    directory = sharing.directory()
    if directory is None:
        directory = Path(str(os.environ.get("IOT_VISION_DB", DEFAULT_DB)) + ".training")
    folder = directory / "defects"
    if folder.is_symlink():
        raise HTTPException(409, "共享目录不能是符号链接。")
    return folder


def path(folder, key, ext="json"):
    if not re.fullmatch(r"[0-9a-f]{64}", key):
        raise HTTPException(409, "共享文件标识无效。")
    try:
        return sharing.path_for(root(), folder, key, ext)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


def label_data(digest):
    file = path("labels", digest)
    if not file.exists():
        return dict(strokes=[], split="exclude", revision=0, digest=digest)
    try:
        value = Annotation.model_validate_json(file.read_bytes())
        if value.digest != digest:
            raise ValueError()
        return value.model_dump(mode="json")
    except (OSError, ValueError) as exc:
        raise HTTPException(409, "标注文件无效，请核对共享文件和 Git 冲突。") from exc


def images():
    with database() as db:
        rows = db.execute("SELECT id,name,digest FROM annotation_samples ORDER BY rowid").fetchall()
    return [{**dict(row), **label_data(row["digest"])} for row in rows]


def snapshot(items):
    return sha256(sharing.encoded([i for i in items if i["split"] != "exclude"])).hexdigest()


def load(item):
    with database() as db:
        row = db.execute("SELECT image FROM annotation_samples WHERE id=? AND digest=?",
                         (item["id"], item["digest"])).fetchone()
    if not row or sha256(row[0]).hexdigest() != item["digest"]:
        raise HTTPException(409, "原图已变化，请刷新样本库。")
    return row[0]


def history(version):
    try:
        raw = sharing.checked(path("reports", version), version)
        report = json.loads(raw)
        if not re.fullmatch(r"[0-9a-f]{64}", report["model"]):
            raise ValueError()
        return report
    except (OSError, KeyError, ValueError, TypeError) as exc:
        raise HTTPException(409, "验证报告缺失或校验失败，请检查同步状态。") from exc


def forest(version):
    digest = history(version)["model"]
    try:
        tree = model.artifact(data=sharing.checked(path("models", digest, "xml"), digest, 64*1024**2))
        if not tree.isTrained() or not tree.isClassifier() or tree.getVarCount() != 15:
            raise ValueError()
        return tree
    except (OSError, ValueError, cv2.error) as exc:
        raise HTTPException(409, "模型缺失或校验失败，请重新同步。") from exc


@router.get("")
def dataset():
    items = images()
    stamp = snapshot(items)
    versions = []
    for file in (root()/"reports").glob("*.json"):
        report = history(file.stem)
        versions.append({"version": file.stem, "stale": stamp != report["snapshot"],
                         **{key: report[key] for key in ("created", "trees", "depth", "metrics", "meanMs", "snapshot")}})
    return {"items": items, "classes": model.CLASSES, "colors": model.PALETTE, "snapshot": stamp,
            "shared": sharing.directory() is not None, "history": sorted(versions, key=lambda v: v["created"], reverse=True)}


@router.put("/{identifier}")
def save(identifier: str, body: Annotation):
    if sum(len(s.points) for s in body.strokes) > 50000:
        raise HTTPException(413, "笔迹过多，请简化标注。")
    if body.split != "exclude" and not any(s.label for s in body.strokes):
        raise HTTPException(422, "请标记全部可见胶路和缺陷，或选择排除。")
    with writing, database() as db:
        db.execute("BEGIN IMMEDIATE")
        if not db.execute("SELECT 1 FROM annotation_samples WHERE id=? AND digest=?", (identifier, body.digest)).fetchone():
            raise HTTPException(409, "样本已变更，请刷新。")
        if label_data(body.digest)["revision"] != body.revision:
            raise HTTPException(409, "已有其他人修改标注，请刷新后核对。")
        value = {**body.model_dump(mode="json"), "revision": body.revision+1}
        if body.split != "exclude":
            sample = db.execute("SELECT image FROM annotation_samples WHERE id=?", (identifier,)).fetchone()
            if not model.mask_for(model.frame(sample[0]), value["strokes"]).any():
                raise HTTPException(422, "笔迹已被擦除，请重新标注或选择排除。")
        sharing.atomic_write(path("labels", body.digest), sharing.encoded(value))
    return value


@router.post("/scan")
def scan():
    signatures, results = [], {}
    for item in images():
        result, fingerprint = model.scan(load(item))
        for other, name in signatures:
            if (other ^ fingerprint).bit_count() <= 3:
                result["flags"].append("近似 · "+name)
                break
        signatures.append((fingerprint, item["name"]))
        results[item["id"]] = result
    return results


@router.post("/train")
def train(options: Options):
    if not training.acquire(False):
        raise HTTPException(409, "正在训练，请稍后再试。")
    try:
        items = images()
        if options.snapshot != snapshot(items):
            raise HTTPException(409, "标注或分组已有变化，请刷新。")
        train_set = [i for i in items if i["split"] == "train"]
        valid = [i for i in items if i["split"] == "validation"]
        if not train_set or not valid:
            raise HTTPException(422, "请分别保存至少一张训练图和一张验证图。")
        if len(train_set) + len(valid) > 150:
            raise HTTPException(422, "单次实验最多 150 张，请分批验证。")
        try:
            report, blob = model.experiment(train_set, valid, load, options.trees, options.depth)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        digest = sharing.put(root(), "models", blob, "xml")
        report.update(model=digest, snapshot=options.snapshot, created=datetime.now(timezone.utc).isoformat(),
                      selection=[{k: item[k] for k in ("id","digest","revision","split")} for item in train_set+valid])
        return {"version": sharing.put(root(), "reports", sharing.encoded(report))}
    finally:
        training.release()


@router.get("/reports/{version}")
def report(version: Digest):
    return history(version)


def run_model(version, data, strokes=None):
    img = model.frame(data)
    predicted, ms = model.predict(forest(version), img)
    return {"ms": ms, "counts": np.bincount(predicted.ravel(), minlength=model.SIZE).tolist(),
            "original": model.preview(img), "output": model.overlay(img, predicted),
            "truth": model.overlay(img, model.mask_for(img, strokes)) if strokes is not None else None}


@router.get("/reports/{version}/{identifier}")
def validate_image(version: Digest, identifier: str):
    exp = history(version)
    item = next((item for item in images() if item["id"] == identifier), None)
    if not item or not any(s["id"] == identifier and s["revision"] == item["revision"] and
                           s["digest"] == item["digest"] and s["split"] == "validation" for s in exp["selection"]):
        raise HTTPException(409, "验证图或标注已更改，历史数值仍可查阅。")
    return run_model(version, load(item), item["strokes"])


@router.post("/predict/{version}")
async def predict(version: Digest, request: Request):
    return await run_in_threadpool(run_model, version, await read_upload(request))
