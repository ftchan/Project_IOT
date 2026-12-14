"""Exchange annotation data through an ordinary Git checkout, never the workstation DB."""

from contextlib import contextmanager
from functools import lru_cache
from hashlib import sha256
import json
import logging
import os
from pathlib import Path
import sqlite3
from tempfile import NamedTemporaryFile
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from . import annotation_model
from .annotation_store import Marks
from .vision import MAX_UPLOAD, image_from_bytes, jpeg

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DIR = ROOT / "shared/vision-training"
Digest = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
Identifier = Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
Version = Annotated[int, Field(gt=0, le=2**63 - 1)]
Revision = Annotated[int, Field(ge=0, le=2**63 - 1)]


class Entry(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class SampleRef(Entry):
    id: Identifier
    annotation: Digest
    ancestors: list[Digest]


class RecordRef(Entry):
    version: Version
    record: Digest


class Manifest(Entry):
    schema_version: Literal[1] = Field(alias="schema")
    samples: list[SampleRef]
    history: list[RecordRef]
    active: Version | None
    deleted: dict[Identifier, list[Digest]]


class Annotation(Entry):
    id: Identifier
    digest: Digest
    format: Literal["png", "jpg"]
    name: str = Field(min_length=1, max_length=255)
    source: Literal["camera", "files", "example"]
    width: int
    height: int
    revision: Revision
    marks: Marks


class Result(Entry):
    id: Identifier
    name: str
    board: bool
    blue: bool
    green: bool
    prediction: Marks


class Experiment(Entry):
    options: annotation_model.Options
    features: int = Field(ge=18, le=3000)
    used: list[Identifier] = Field(min_length=1)
    bytes: int = Field(gt=0)
    trainingMs: float = Field(ge=0, allow_inf_nan=False)
    predictionMs: float = Field(ge=0, allow_inf_nan=False)
    centerError: float | None = Field(ge=0, allow_inf_nan=False)
    detected: int = Field(ge=0)


class Record(Entry):
    version: Version
    created: str
    snapshot: list[tuple[Identifier, Revision, Literal["train", "validation"]]]
    results: list[Result]
    model: Digest
    experiment: Experiment | None = None


def directory():
    override = os.environ.get("IOT_VISION_TRAINING_DIR")
    if override is not None:
        return Path(override).resolve() if override else None
    # A custom database (including test workspaces) is isolated unless explicitly paired.
    default = ROOT / "var/vision.sqlite3"
    return DEFAULT_DIR if Path(os.environ.get("IOT_VISION_DB", default)).resolve() == default else None


def status():
    root = directory()
    return {"enabled": root is not None, "custom": root is not None and root != DEFAULT_DIR, "error": None}


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False) + "\n").encode()


def path_for(root, folder, digest, extension):
    folder = root / folder
    path = folder / f"{digest}.{extension}"
    if folder.is_symlink() or path.is_symlink():
        raise ValueError("共享文件不能使用符号链接")
    return path


def checked(path, digest, limit=MAX_UPLOAD):
    if path.stat().st_size > limit:
        raise ValueError(f"共享文件过大，无法读取 {path.name}")
    data = path.read_bytes()
    if sha256(data).hexdigest() != digest:
        raise ValueError(f"共享文件校验失败，请重新拉取 {path.name}")
    return data


@lru_cache(maxsize=4096)
def verify_file(path, digest, stamp):
    # Cache only successful checks, not full-resolution frames.
    checked(path, digest)


def verify(path, digest):
    info = path.stat()
    verify_file(path, digest, (info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size))


def atomic_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, suffix=".part", delete=False) as stream:
        tmp = Path(stream.name)
        try:
            stream.write(data)
            stream.close()
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def put(root, folder, data, extension="json"):
    digest = sha256(data).hexdigest()
    path = path_for(root, folder, digest, extension)
    if path.exists():
        verify(path, digest)
    else:
        atomic_write(path, data)
    return digest


def sample_info(row):
    return {**dict(row), "marks": json.loads(row["marks"])}


def sample_rows(db):
    return db.execute("""SELECT id, digest, name, source, width, height, revision, marks,
                           CASE hex(substr(image, 1, 1)) WHEN '89' THEN 'png' ELSE 'jpg' END AS format
                         FROM annotation_samples INDEXED BY annotation_metadata ORDER BY rowid""")


def model_info(db, row):
    result = {"version": row["version"], "created": row["created"], "snapshot": json.loads(row["snapshot"]),
              "results": json.loads(row["results"]), "model": sha256(row["artifact"]).hexdigest()}
    report = db.execute("SELECT report FROM annotation_experiments WHERE version=?", (row["version"],)).fetchone()
    if report:
        result["experiment"] = json.loads(report[0])
    return result


def remember(db, manifest):
    db.execute("INSERT OR REPLACE INTO annotation_shared_base(id,manifest) VALUES(1,?)",
               (manifest.model_dump_json(by_alias=True),))


def publish(db, root, base, original):
    # All payloads are immutable. Replace the manifest last so partial writes
    # cannot turn a previously published release into a mix of two versions.
    old = {item.id: item for item in base.samples}
    records = {item.version: item for item in base.history}
    deleted = base.deleted.copy()
    refs, history, obsolete = [], [], []
    for row in sample_rows(db):
        item = sample_info(row)
        previous = old.pop(item["id"], None)
        annotation = put(root, "annotations", encoded(item))
        ancestors = []
        if previous:
            ancestors = previous.ancestors.copy()
            if previous.annotation != annotation:
                ancestors.append(previous.annotation)
                obsolete.append(path_for(root, "annotations", previous.annotation, "json"))
        else:
            image = db.execute("SELECT image FROM annotation_samples WHERE id=?", (item["id"],)).fetchone()[0]
            if put(root, "images", image, item["format"]) != item["digest"]:
                raise ValueError("本机样本原图校验失败")
        refs.append(SampleRef(id=item["id"], annotation=annotation, ancestors=ancestors))

    for removed in old.values():
        deleted[removed.id] = [*removed.ancestors, removed.annotation]
        path = path_for(root, "annotations", removed.annotation, "json")
        item = Annotation.model_validate_json(checked(path, removed.annotation))
        obsolete.append(path)
        if not db.execute("SELECT 1 FROM annotation_samples WHERE digest=?", (item.digest,)).fetchone():
            obsolete.append(path_for(root, "images", item.digest, item.format))

    active = None
    for version, enabled in db.execute("SELECT version,active FROM annotation_models ORDER BY version"):
        if enabled:
            active = version
        record = records.get(version)
        if not record:
            row = db.execute("SELECT * FROM annotation_models WHERE version = ?", (version,)).fetchone()
            put(root, "models", row["artifact"], "npz")
            record = RecordRef(version=version, record=put(root, "history", encoded(model_info(db, row))))
        history.append(record)

    manifest = Manifest(schema=1, samples=refs, history=history, active=active, deleted=deleted)
    path = root / "manifest.json"
    if (path.read_bytes() if path.exists() else None) != original:
        raise ValueError("共享清单在保存期间发生变化，请刷新后重试")
    remember(db, manifest)
    if manifest != base or original is None:
        atomic_write(path, encoded(manifest.model_dump(by_alias=True)))
    # Still under the write lock. A concurrent re-upload can reuse the image path.
    for old_path in obsolete:
        try:
            old_path.unlink(missing_ok=True)
        except OSError:
            logging.getLogger(__name__).warning("未能移除旧的共享文件 %s", old_path)


def restore_samples(db, root, manifest):
    local = {row["id"]: sample_info(row) for row in sample_rows(db)}
    for identifier, ancestors in manifest.deleted.items():
        if item := local.get(identifier):
            if sha256(encoded(item)).hexdigest() not in ancestors:
                raise ValueError(f"本机标注与共享删除记录冲突，已保留 {item['name']}")
            db.execute("DELETE FROM annotation_samples WHERE id=?", (identifier,))
    for ref in manifest.samples:
        data = checked(path_for(root, "annotations", ref.annotation, "json"), ref.annotation)
        item = Annotation.model_validate_json(data)
        if ref.id != item.id:
            raise ValueError("标注与样本编号不匹配")
        item.marks.check(item.width, item.height)
        path = path_for(root, "images", item.digest, item.format)
        marks = item.marks.model_dump_json(exclude_none=True)
        if current := local.get(ref.id):
            verify(path, item.digest)
            digest = sha256(encoded(current)).hexdigest()
            if digest == ref.annotation:
                continue
            if (digest not in ref.ancestors or current["revision"] >= item.revision
                    or any(current[key] != getattr(item, key) for key in ("digest", "format", "width", "height"))):
                raise ValueError(f"两台电脑的标注发生冲突，已保留本机的 {item.name}")
            db.execute("UPDATE annotation_samples SET revision=?,marks=?,source=?,name=? WHERE id=?",
                       (item.revision, marks, item.source, item.name, item.id))
        else:
            photo = checked(path, item.digest)
            if (item.format == "png") != photo.startswith(b"\x89PNG"):
                raise ValueError("原图格式与标注记录不符")
            frame = image_from_bytes(photo)
            if (item.width, item.height) != frame.shape[1::-1]:
                raise ValueError("原图尺寸与标注记录不符")
            duplicate = db.execute("SELECT id FROM annotation_samples WHERE digest=?", (item.digest,)).fetchone()
            if duplicate:
                raise ValueError(f"同一张照片具有不同的样本编号，已保留本机的 {item.name}")
            db.execute("""INSERT INTO annotation_samples(id,digest,name,source,width,height,image,thumbnail,marks,revision)
                          VALUES (?,?,?,?,?,?,?,?,?,?)""",
                       (item.id, item.digest, item.name, item.source, item.width, item.height, photo,
                        jpeg(frame, 420), marks, item.revision))


def restore_models(db, root, manifest):
    for ref in manifest.history:
        data = checked(path_for(root, "history", ref.record, "json"), ref.record)
        record = Record.model_validate_json(data)
        if record.version != ref.version or not any(split == "train" for _, _, split in record.snapshot):
            raise ValueError("训练历史的版本或样本划分无效")
        if [item.id for item in record.results] != [key for key, _, split in record.snapshot if split == "validation"]:
            raise ValueError("训练历史的验证结果与样本划分不符")
        path = path_for(root, "models", record.model, "npz")
        row = db.execute("SELECT * FROM annotation_models WHERE version=?", (ref.version,)).fetchone()
        if row:
            verify(path, record.model)
            if sha256(encoded(model_info(db, row))).hexdigest() != ref.record:
                raise ValueError(f"版本 {ref.version} 对应的模型不同，已保留本机版本")
            continue
        artifact = checked(path, record.model, 2 << 20)
        annotation_model.validate_artifact(artifact)
        if report := record.experiment:
            training = {key for key, _, split in record.snapshot if split == "train"}
            if (not record.results or not set(report.used) <= training or len(artifact) != report.bytes
                    or len({key for key, _, _ in record.snapshot}) != len(record.snapshot)
                    or annotation_model.model_details(artifact) != (report.options, report.features)):
                raise ValueError("实验记录与模型或样本划分不一致")
        db.execute("""INSERT INTO annotation_models(version,created,snapshot,results,artifact) VALUES (?,?,?,?,?)""",
                   (ref.version, record.created, json.dumps(record.snapshot),
                    json.dumps(json.loads(data)["results"]), artifact))
        if report:
            db.execute("INSERT INTO annotation_experiments(version,report) VALUES (?,?)",
                       (ref.version, report.model_dump_json()))
    db.execute("UPDATE annotation_models SET active=0 WHERE active=1")
    if manifest.active is not None:
        db.execute("UPDATE annotation_models SET active=1 WHERE version=?", (manifest.active,))


def synchronize(db, root):
    path = root / "manifest.json"
    row = db.execute("SELECT manifest FROM annotation_shared_base WHERE id=1").fetchone()
    if not path.exists():
        if row:
            raise ValueError("共享清单缺失，请检查 Git 工作区")
        return Manifest(schema=1, samples=[], history=[], active=None, deleted={}), None
    if path.is_symlink():
        raise ValueError("共享清单不能使用符号链接")
    raw = path.read_bytes()
    manifest = Manifest.model_validate_json(raw)
    ids = {item.id for item in manifest.samples}
    versions = {item.version for item in manifest.history}
    if (len(ids) != len(manifest.samples) or ids.intersection(manifest.deleted)
            or len(versions) != len(manifest.history) or manifest.active is not None and manifest.active not in versions):
        raise ValueError("共享清单包含重复编号或无效的启用版本")
    previous = Manifest.model_validate_json(row[0]) if row else None
    if previous != manifest:
        restore_samples(db, root, manifest)
        restore_models(db, root, manifest)
        remember(db, manifest)
    else:
        for item in manifest.samples:
            verify(path_for(root, "annotations", item.annotation, "json"), item.annotation)
        for row in sample_rows(db):
            if row["id"] in ids:
                verify(path_for(root, "images", row["digest"], row["format"]), row["digest"])
        for ref in manifest.history:
            path = path_for(root, "history", ref.record, "json")
            record = Record.model_validate_json(checked(path, ref.record))
            verify(path_for(root, "models", record.model, "npz"), record.model)
    return manifest, raw


def describe_error(exc):
    if isinstance(exc, ValidationError):
        return "共享清单或文件格式有误，请检查拉取是否完整以及是否存在 Git 冲突。"
    if isinstance(exc, OSError):
        return "无法读写共享文件，请检查文件是否完整和目录权限。"
    return str(exc)


_last_checkout = None


def refresh_if_changed(db, db_path):
    """Notice a Git pull on a running workstation without hashing the dataset per frame."""
    global _last_checkout
    root = directory()
    if root is None:
        return
    try:
        info = (root / "manifest.json").lstat()
        stamp = (info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size)
    except OSError:
        stamp = None
    checkout = (db_path, root, stamp)
    if checkout != _last_checkout:
        refresh(db)
        # The dataset page always retries, even if only a missing payload was repaired.
        _last_checkout = checkout


def refresh(db):
    """Import a checkout atomically, keeping local work available on any failure."""
    root = directory()
    sharing = status()
    if root is None:
        return sharing
    try:
        with db:
            db.execute("BEGIN IMMEDIATE")
            base, raw = synchronize(db, root)
            # First launch after upgrading a workstation with existing annotation data.
            if raw is None and db.execute("SELECT 1 FROM annotation_samples UNION ALL SELECT 1 FROM annotation_models LIMIT 1").fetchone():
                publish(db, root, base, raw)
    except (ValueError, OSError, sqlite3.Error) as exc:
        sharing["error"] = describe_error(exc)
        logging.getLogger(__name__).warning("小智 AI 视觉标注共享数据未加载：%s", sharing["error"])
    return sharing


@contextmanager
def editing(db):
    """Serialize imports, local changes and publication with the SQLite write lock."""
    root = directory()
    try:
        with db:
            db.execute("BEGIN IMMEDIATE")
            if root is not None:
                base, raw = synchronize(db, root)
            yield
            if root is not None:
                publish(db, root, base, raw)
    except (ValueError, OSError, sqlite3.Error) as exc:
        raise HTTPException(409, describe_error(exc)) from exc
