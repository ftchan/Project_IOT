"""Single-photo inspections and persistent inspection evidence."""

from base64 import b64encode
from contextlib import contextmanager
from datetime import datetime, timezone
from functools import lru_cache
import hashlib
import json
import logging
import os
from pathlib import Path
import sqlite3
from threading import Lock, Thread
from time import monotonic
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request, Response
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

import cv2
import numpy as np

from .operation_archive import utc_stamp
from .local_access import is_local, require_local
from .vision import (COATED_CAPACITOR_REFERENCE, MAX_UPLOAD, SAMPLES, CapacitorReference, Evaluation, adjudicate,
                     combined_overlay, evaluate, findings_for, image_from_bytes, image_quality, inspection_status,
                     jpeg, measure_glue, recipe, register_capacitor_reference)
from .vision_lens import LensCalibration, load_lens_calibration
from .vision_camera import current as current_camera
from .vision_preview import locate_preview
from .vision_diagnostics import diagnose
from .annotation_store import SCHEMA as ANNOTATION_SCHEMA, active_model, trained_preview
from . import annotation_sharing
from .vision_profiles import capacitor_recipe, encoded_recipe, recipe_digest
from .quality_announcement import announce_quality, manual_precheck_report

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "var/vision.sqlite3"
SHARED_PRESET_SETTINGS = ROOT / "shared/workstation-defaults/inspection-presets.json"
SHARED_PRESET_PHOTOS = {
    "ok": ROOT / "server/vision_samples/inspection-preset-ok.jpg",
    "ng": ROOT / "server/vision_samples/inspection-preset-ng.png",
}
SHARED_PRESET_GALLERY = ROOT / "server/vision_samples/inspection-gallery"
BASE = "/api/v1/vision"
router = APIRouter(prefix=BASE, tags=["vision"])
Source = Literal["camera", "files", "samples", "simulation"]
Verdict = Literal["ok", "ng"]
EvidenceKind = Literal["image", "overlay"]
_schema_lock = Lock()
_preview_lock = Lock()
PRESET_PHOTOS_SCHEMA = """
    CREATE TABLE IF NOT EXISTS inspection_preset_photos (
        revision TEXT PRIMARY KEY,
        verdict TEXT NOT NULL CHECK (verdict IN ('ok', 'ng')),
        position INTEGER NOT NULL,
        filename TEXT NOT NULL,
        recipe TEXT NOT NULL,
        result TEXT NOT NULL,
        image BLOB NOT NULL,
        overlay BLOB NOT NULL
    )
"""


AUTOMATIC_PRESET_CYCLE = ("ng", "ok", "ok")


class ManualVerdict(BaseModel):
    verdict: Verdict


class PresetSettings(BaseModel):
    enabled: bool


class PresetOrder(BaseModel):
    ids: list[str]


def utc_now():
    return utc_stamp(round(datetime.now(timezone.utc).timestamp() * 1000))


@lru_cache(maxsize=4)
def initialize(path: Path, *, seed_presets=False):
    path.parent.mkdir(exist_ok=True, parents=True)
    with open_db(path) as connection:
        connection.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                workpiece TEXT NOT NULL,
                source TEXT NOT NULL,
                created TEXT NOT NULL,
                recipe TEXT NOT NULL,
                revision INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS captures (
                session_id TEXT NOT NULL REFERENCES sessions(id),
                sequence INTEGER NOT NULL,
                recorded TEXT NOT NULL,
                result TEXT NOT NULL,
                image BLOB NOT NULL,
                overlay BLOB NOT NULL,
                PRIMARY KEY (session_id, sequence)
            );
            CREATE INDEX IF NOT EXISTS captures_recorded ON captures(recorded DESC);
            CREATE INDEX IF NOT EXISTS vision_workpiece ON sessions(workpiece, source);
            CREATE TABLE IF NOT EXISTS capture_originals (
                session_id TEXT NOT NULL,
                sequence INTEGER NOT NULL,
                image BLOB NOT NULL,
                PRIMARY KEY (session_id, sequence),
                FOREIGN KEY (session_id, sequence) REFERENCES captures(session_id, sequence) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS camera_requests (
                request_id TEXT PRIMARY KEY,
                binding TEXT NOT NULL,
                digest TEXT NOT NULL,
                session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id)
            );
            CREATE TABLE IF NOT EXISTS manual_inspection_photo (
                trigger_id TEXT PRIMARY KEY,
                recorded TEXT NOT NULL,
                elapsed REAL NOT NULL,
                image BLOB NOT NULL,
                capture_context TEXT
            );
            CREATE TABLE IF NOT EXISTS history_reset (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                cleared_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS inspection_preset_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                enabled INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS inspection_preset_shared_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                enabled INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS inspection_preset_shared_photos (
                filename TEXT PRIMARY KEY
            );
            CREATE TABLE IF NOT EXISTS capacitor_references (
                id TEXT PRIMARY KEY,
                active INTEGER NOT NULL CHECK (active IN (0, 1)),
                result TEXT NOT NULL,
                image BLOB NOT NULL,
                overlay BLOB NOT NULL,
                template BLOB NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS active_capacitor_reference ON capacitor_references(active) WHERE active = 1;
        """)
        connection.executescript(ANNOTATION_SCHEMA)
        connection.execute("BEGIN IMMEDIATE")
        if "capture_context" not in {row["name"] for row in connection.execute("PRAGMA table_info(manual_inspection_photo)")}:
            connection.execute("ALTER TABLE manual_inspection_photo ADD COLUMN capture_context TEXT")
        migrate_preset_photos(connection)
        migrate_preset_photo_cursors(connection)
        migrate_automatic_preset_cursor(connection)
        if seed_presets:
            install_shared_presets(connection)
            import_shared_preset_gallery(connection)
            synchronize_shared_preset_setting(connection)
        refresh_preset_recipes(connection)


def migrate_preset_photos(connection):
    columns = {row["name"] for row in connection.execute("PRAGMA table_info(inspection_preset_photos)")}
    if not columns:
        connection.execute(PRESET_PHOTOS_SCHEMA)
    elif "position" not in columns:
        connection.execute("ALTER TABLE inspection_preset_photos RENAME TO inspection_preset_photos_legacy")
        connection.execute(PRESET_PHOTOS_SCHEMA)
        connection.execute("""
            INSERT INTO inspection_preset_photos (revision, verdict, position, filename, recipe, result, image, overlay)
            SELECT revision, verdict, 0, '', recipe, result, image, overlay FROM inspection_preset_photos_legacy
        """)
        connection.execute("DROP TABLE inspection_preset_photos_legacy")
    connection.execute("CREATE INDEX IF NOT EXISTS preset_gallery_order ON inspection_preset_photos(verdict, position)")


def migrate_automatic_preset_cursor(connection):
    columns = {row["name"] for row in connection.execute("PRAGMA table_info(automatic_preset_cursor)")}
    if "next_step" in columns:
        return
    if "next_verdict" in columns:
        connection.execute("ALTER TABLE automatic_preset_cursor RENAME TO automatic_preset_cursor_legacy")
    connection.execute("""
        CREATE TABLE automatic_preset_cursor (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            next_step INTEGER NOT NULL CHECK (next_step BETWEEN 0 AND 2)
        )
    """)
    if "next_verdict" in columns:
        # The old pending OK follows NG, so it is the first of the two OK steps.
        connection.execute("""
            INSERT INTO automatic_preset_cursor (id, next_step)
            SELECT id, CASE next_verdict WHEN 'ok' THEN 1 ELSE 0 END FROM automatic_preset_cursor_legacy
        """)
        connection.execute("DROP TABLE automatic_preset_cursor_legacy")


def migrate_preset_photo_cursors(connection):
    schema = connection.execute("""
        SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inspection_preset_photo_cursor'
    """).fetchone()
    legacy = schema is not None and "'live'" in schema["sql"]
    if legacy:
        connection.execute("ALTER TABLE inspection_preset_photo_cursor RENAME TO inspection_preset_photo_cursor_legacy")
    connection.execute("""
        CREATE TABLE IF NOT EXISTS inspection_preset_photo_cursor (
            scope TEXT NOT NULL CHECK (scope IN ('automatic', 'manual', 'simulation')),
            verdict TEXT NOT NULL CHECK (verdict IN ('ok', 'ng')),
            last_revision TEXT NOT NULL,
            PRIMARY KEY (scope, verdict)
        )
    """)
    if legacy:
        # Both real modes resume from the old shared position on upgrade.
        connection.execute("""
            INSERT INTO inspection_preset_photo_cursor (scope, verdict, last_revision)
            SELECT CASE scope WHEN 'live' THEN 'automatic' ELSE scope END, verdict, last_revision
            FROM inspection_preset_photo_cursor_legacy
            UNION ALL
            SELECT 'manual', verdict, last_revision FROM inspection_preset_photo_cursor_legacy WHERE scope = 'live'
        """)
        connection.execute("DROP TABLE inspection_preset_photo_cursor_legacy")


@contextmanager
def open_db(path: Path):
    connection = sqlite3.connect(path, timeout=5)
    connection.row_factory = sqlite3.Row
    try:
        connection.execute("PRAGMA foreign_keys=ON")
        with connection:
            yield connection
    finally:
        connection.close()


def initialize_vision_database():
    override = os.environ.get("IOT_VISION_DB")
    path = Path(override) if override is not None else DEFAULT_DB
    with _schema_lock:
        initialize(path, seed_presets=override is None)
    return path


@contextmanager
def database():
    path = initialize_vision_database()
    with open_db(path) as connection:
        # A workstation may open the live camera without ever opening the annotation studio.
        annotation_sharing.refresh_if_changed(connection, path)
        yield connection


def get_session(connection, identifier):
    row = connection.execute("SELECT * FROM sessions WHERE id = ?", (identifier,)).fetchone()
    if not row:
        raise HTTPException(404, "质检工件不存在")
    return row


def capture_info(connection, identifier):
    return connection.execute("""
        SELECT c.sequence, c.recorded, c.result, o.session_id IS NOT NULL AS has_original
        FROM captures c LEFT JOIN capture_originals o USING (session_id, sequence)
        WHERE c.session_id = ? ORDER BY c.sequence
    """, (identifier,)).fetchall()


def describe(connection, row):
    config = json.loads(row["recipe"])
    captures = []
    for shot in capture_info(connection, row["id"]):
        prefix = f"{BASE}/sessions/{row['id']}/evidence/{shot['sequence']}"
        result = json.loads(shot["result"])
        captures.append({
            **result, "status": inspection_status(result["status"]), "capturedAt": shot["recorded"],
            "imageUrl": prefix + "/image", "overlayUrl": prefix + "/overlay",
        })
        if shot["has_original"]:
            captures[-1]["originalImageUrl"] = prefix + "/original"
    return {
        "id": row["id"], "workpiece": row["workpiece"], "source": row["source"],
        "createdAt": row["created"], "recipe": {"id": config["id"], "name": config["name"], "revision": config["revision"]},
        "captures": captures,
    }


def insert_session(connection, source: Source, workpiece, config):
    identifier = "VIS-" + uuid4().hex[:12].upper()
    connection.execute("""
        INSERT INTO sessions (id, workpiece, source, created, recipe) VALUES (?, ?, ?, ?, ?)
    """, (identifier, workpiece.strip() or identifier, source, utc_now(), json.dumps(config, ensure_ascii=False)))
    return identifier


def capture_precedes_history_reset(connection, recorded):
    return connection.execute("SELECT 1 FROM history_reset WHERE id = 1 AND cleared_at > ?", (recorded,)).fetchone() is not None


def put_capture(connection, identifier, sequence, result: Evaluation, recorded=None, *, original=None):
    recorded = recorded or utc_now()
    if capture_precedes_history_reset(connection, recorded):
        raise HTTPException(409, "质检历史已清空，请重新采图。")
    connection.execute("""
        INSERT INTO captures (session_id, sequence, recorded, result, image, overlay)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, sequence) DO UPDATE SET
            recorded=excluded.recorded, result=excluded.result, image=excluded.image, overlay=excluded.overlay
    """, (identifier, sequence, recorded, json.dumps(result.result, ensure_ascii=False), result.image, result.overlay))
    if original is not None:
        connection.execute("INSERT INTO capture_originals VALUES (?, ?, ?)", (identifier, sequence, original))
    connection.execute("UPDATE sessions SET revision = revision + 1 WHERE id = ?", (identifier,))


def analyze(data: bytes, config, lens: LensCalibration | None = None, *,
            capacitor_reference: CapacitorReference | None = None):
    try:
        return evaluate(data, 2, config, lens=lens, capacitor_reference=capacitor_reference)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


def workstation_lens(*, required=False):
    try:
        return load_lens_calibration(required=required)
    except ValueError as error:
        raise HTTPException(503, str(error)) from error


@router.get("/lens-calibration")
def lens_calibration_status():
    lens = workstation_lens()
    return {"profile": {"name": lens.name, "imageSizePx": lens.imageSizePx} if lens else None}


@router.get("/recipe")
def active_recipe():
    config = recipe()
    capacitors = capacitor_recipe()
    with database() as connection:
        reference = connection.execute("SELECT id FROM capacitor_references WHERE active = 1").fetchone()
    if reference is not None:
        capacitors["referenceId"] = reference["id"]
    return {"recipe": config, "sha256": recipe_digest(config), "mode": "field" if os.getenv("IOT_U6_PROFILE") else "test",
            "capacitors": {"recipe": capacitors, "sha256": recipe_digest(capacitors),
                           "mode": "field" if os.getenv("IOT_CAPACITORS_PROFILE") else "test"},
            "measurementUnit": "rectified-px", "releaseForProduction": False}


@router.get("/sessions")
def list_sessions(workpiece: str | None = None):
    with database() as connection:
        rows = connection.execute(f"""
            SELECT s.id, s.workpiece, s.source, s.created, COUNT(c.sequence) AS count,
                   MAX(CASE WHEN c.sequence = 2 THEN json_extract(c.result, '$.status') END) AS verdict
            FROM sessions AS s
            LEFT JOIN captures AS c ON c.session_id = s.id
            {'WHERE s.workpiece = ?' if workpiece else ''}
            GROUP BY s.id ORDER BY s.created DESC, s.rowid DESC LIMIT 30
        """, (workpiece,) if workpiece else ()).fetchall()
    return {"sessions": [{
        "id": row["id"], "workpiece": row["workpiece"], "source": row["source"],
        "createdAt": row["created"], "captureCount": row["count"], "result": inspection_status(row["verdict"]),
    } for row in rows]}


@router.get("/monitor")
def monitor_inspection():
    with database() as connection:
        row = connection.execute("""
            SELECT s.* FROM captures AS c
            JOIN sessions AS s ON s.id = c.session_id
            WHERE s.source = 'camera'
            ORDER BY c.recorded DESC, s.id DESC
            LIMIT 1
        """).fetchone()
        return {"inspection": describe(connection, row) if row else None}


@router.get("/sessions/{identifier}")
def read_session(identifier: str):
    with database() as connection:
        return describe(connection, get_session(connection, identifier))


def save_photo_inspection(data: bytes, source: Literal["samples", "files"], workpiece: str, *, apply_lens=False, recorded=None):
    recorded = recorded or utc_now()
    config = recipe()
    lens = workstation_lens(required=True) if source == "files" and apply_lens else None
    custom = current_capacitor_reference() if source == "files" else None
    evaluation = analyze(data, config, lens, capacitor_reference=custom)
    with database() as connection:
        identifier = insert_session(connection, source, workpiece, evaluation.matched_recipe or config)
        put_capture(connection, identifier, 2, evaluation, recorded)
        return describe(connection, get_session(connection, identifier))


async def read_upload(request: Request):
    if request.headers.get("content-type", "").split(";")[0] not in {"image/jpeg", "image/png"}:
        raise HTTPException(415, "只支持 JPEG 或 PNG")
    chunks = bytearray()
    async for chunk in request.stream():
        if len(chunks) + len(chunk) > MAX_UPLOAD:
            raise HTTPException(413, "照片超过 12 MiB")
        chunks.extend(chunk)
    return bytes(chunks)


@lru_cache(maxsize=1)
def preset_reference():
    return analyze(COATED_CAPACITOR_REFERENCE.read_bytes(), capacitor_recipe())


def read_capacitor_reference(connection, identifier=None):
    if identifier is None:
        row = connection.execute("SELECT id, template FROM capacitor_references WHERE active = 1").fetchone()
    else:
        row = connection.execute("SELECT id, template FROM capacitor_references WHERE id = ?", (identifier,)).fetchone()
        if row is None:
            raise HTTPException(404, "此质检记录使用的自定义 PCB 基准图在本机不可用")
    return CapacitorReference(row["id"], row["template"]) if row is not None else None


def current_capacitor_reference():
    with database() as connection:
        return read_capacitor_reference(connection)


def _preview_frame(data, camera, requested=None, *, previous=None):
    # Drop excess preview requests instead of queuing old frames or taking
    # the lock used by full-resolution inspections.
    if not _preview_lock.acquire(blocking=False):
        raise HTTPException(429, "正在定位上一帧")
    try:
        started = monotonic() if requested is None else requested
        with database() as db:
            model = active_model(db)
            custom = read_capacitor_reference(db)
        age = 0
        before_sample = 0
        if camera is not None:
            # Fetch the latest exposure after any queueing or model refresh.
            device = current_camera(camera) if isinstance(camera, str) else camera
            if previous is not None:
                with device.guard:
                    if device.sequence == previous or not device.frame_times or device.stop.is_set():
                        return None
                    data, sampled, sequence = device.latest, device.frame_times[-1], device.sequence
                    registration = device.preview_registration
                age = monotonic() - sampled
                if age > 0.4:
                    return None
            else:
                registration = device.preview_registration
                data, age = device.frame_with_age(max_age=0.4, prefer_fresh=True)
                sampled = monotonic() - age
            before_sample = monotonic() - started
        # Leave 130 ms of the 450 ms overlay lifetime for transit and display.
        deadline = started + before_sample + 0.320 - age
        frame = image_from_bytes(data)
        result = trained_preview(frame, model) if model else None
        if result is None:
            # Only the serialized live USB path has a stable camera identity.
            result = locate_preview(frame, custom, deadline=deadline,
                                    registration=registration if camera is not None and model is None else None)
        if camera is not None:
            # Only publish results from this physical camera, never uploaded images.
            result = {**result, "processingMs": round((monotonic() - started - before_sample) * 1000)}
            with device.guard:
                if device.preview_registration is registration and not device.stop.is_set():
                    device.preview_location = (sampled, result)
            if previous is not None:
                return sequence, bool(result.get("boardCornersPx"))
        return {**result, "frameAgeMs": round(age * 1000), "beforeSampleMs": int(before_sample * 1000)}
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    finally:
        _preview_lock.release()


def _track_camera(device):
    """One producer per camera, independent of browser timers and client count."""
    previous = misses = 0
    while not device.stop.is_set():
        with device.new_frame:
            remaining = device.tracking_until - monotonic()
            if remaining <= 0:
                device.tracking_thread = None
                return
            if device.sequence == previous or not device.frame_times:
                device.new_frame.wait(timeout=min(0.25, remaining))
                continue
        started = monotonic()
        try:
            update = _preview_frame(None, device, previous=previous)
            if update is not None:
                previous, found = update
                misses = 0 if found else min(3, misses + 1)
        except HTTPException:
            pass  # Another sample owns the preview lock or the frame was invalid.
        except Exception:
            logging.getLogger(__name__).exception("USB 相机实时定位失败")
            misses = 3
        interval = 0.5 if misses >= 3 else 0.2
        device.stop.wait(max(0.05, started + interval - monotonic()))


def tracking_result(token):
    device = current_camera(token)
    with device.guard:
        now = monotonic()
        device.tracking_until = now + 1.5
        if device.tracking_thread is None or not device.tracking_thread.is_alive():
            device.tracking_thread = Thread(target=_track_camera, args=(device,), name="vision-tracking", daemon=True)
            device.tracking_thread.start()
        if not device.preview_location:
            return None
        sampled, result = device.preview_location
        if now - sampled >= 1.2:
            return None
        return {**result, "sampleId": round(sampled * 1000), "frameAgeMs": round((now - sampled) * 1000)}


@router.get("/camera/{token}/tracking")
def camera_tracking(token: str, request: Request, response: Response):
    require_local(request)
    response.headers["Cache-Control"] = "no-store"
    return tracking_result(token)


@router.post("/preview-location")
async def preview_location(request: Request, camera: str | None = None):
    require_local(request)
    data = await read_upload(request) if camera is None else None
    return await run_in_threadpool(_preview_frame, data, camera, monotonic())


def _diagnose_photo(data, local):
    model = custom = None
    if local:
        with database() as db:
            model = active_model(db)
            custom = read_capacitor_reference(db)
    try:
        return diagnose(data, model=model, custom=custom)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/image-diagnostics")
async def image_diagnostics(request: Request):
    return await run_in_threadpool(_diagnose_photo, await read_upload(request), is_local(request))


def save_capacitor_reference(data):
    config = capacitor_recipe()
    try:
        template = register_capacitor_reference(data, config)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    custom = CapacitorReference(uuid4().hex, template)
    evaluation = analyze(data, config, capacitor_reference=custom)
    if evaluation.result["glue"] is None:
        raise HTTPException(422, "基准图的胶路区域未能稳定对齐，请换一张清晰的同款 PCB 照片。")
    evaluation.result["recipeDigest"] = recipe_digest(config)
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute("UPDATE capacitor_references SET active = 0 WHERE active = 1")
        connection.execute("""
            INSERT INTO capacitor_references (id, active, result, image, overlay, template) VALUES (?, 1, ?, ?, ?, ?)
        """, (custom.id, json.dumps(evaluation.result, ensure_ascii=False), evaluation.image, evaluation.overlay, template))
        return describe_presets(connection)


def preset_enabled(connection):
    row = connection.execute("SELECT enabled FROM inspection_preset_settings WHERE id = 1").fetchone()
    return bool(row and row["enabled"])


def reset_automatic_preset_cycle(connection):
    connection.execute("DELETE FROM automatic_preset_cursor WHERE id = 1")
    connection.execute("DELETE FROM inspection_preset_photo_cursor WHERE scope = 'automatic'")


def save_preset_setting(connection, enabled):
    connection.execute("INSERT OR REPLACE INTO inspection_preset_settings VALUES (1, ?)", (enabled,))
    if not enabled:
        reset_automatic_preset_cycle(connection)
        connection.execute("DELETE FROM inspection_preset_photo_cursor WHERE scope = 'manual'")


def synchronize_shared_preset_setting(connection):
    settings = PresetSettings.model_validate_json(SHARED_PRESET_SETTINGS.read_bytes(), strict=True)
    imported = connection.execute("SELECT enabled FROM inspection_preset_shared_settings WHERE id = 1").fetchone()
    if imported is None or imported["enabled"] != settings.enabled:
        save_preset_setting(connection, settings.enabled)
        connection.execute("INSERT OR REPLACE INTO inspection_preset_shared_settings VALUES (1, ?)", (settings.enabled,))


def automatic_presets_enabled(connection):
    return preset_enabled(connection) and connection.execute(
        "SELECT COUNT(DISTINCT verdict) FROM inspection_preset_photos WHERE length(image) > 0",
    ).fetchone()[0] == 2


def preset_photo(connection, verdict, revision=None):
    if revision is None:
        row = connection.execute("SELECT * FROM inspection_preset_photos WHERE verdict = ? ORDER BY position LIMIT 1",
                                 (verdict,)).fetchone()
    else:
        row = connection.execute("SELECT * FROM inspection_preset_photos WHERE verdict = ? AND revision = ?",
                                 (verdict, revision)).fetchone()
    if row:
        return Evaluation(json.loads(row["result"]), row["image"], row["overlay"], json.loads(row["recipe"]))
    return None


def next_preset_revision(connection, verdict, scope):
    row = connection.execute("""
        SELECT photo.revision FROM inspection_preset_photos AS photo
        LEFT JOIN inspection_preset_photo_cursor AS cursor ON cursor.scope = ? AND cursor.verdict = photo.verdict
        LEFT JOIN inspection_preset_photos AS previous ON previous.revision = cursor.last_revision
        WHERE photo.verdict = ? AND length(photo.image) > 0
        ORDER BY (photo.position > COALESCE(previous.position, -1)) DESC, photo.position
        LIMIT 1
    """, (scope, verdict)).fetchone()
    return row["revision"] if row else None


def describe_preset(result, url, revision=None):
    version = "?v=" + revision if revision else ""
    return {
        "imageUrl": url + "/image" + version, "overlayUrl": url + "/overlay" + version,
        "status": result["status"], "located": result["located"], "glueLocated": result.get("glue") is not None,
        "reason": result["reason"], "checks": result.get("checks", []), "regions": result.get("regions", []),
    }


def describe_presets(connection):
    row = connection.execute("SELECT id, result FROM capacitor_references WHERE active = 1").fetchone()
    reference = describe_preset(json.loads(row["result"]) if row else preset_reference().result,
                                f"{BASE}/inspection-presets/reference", row["id"] if row else "builtin")
    reference["custom"] = row is not None
    galleries = {"ok": [], "ng": []}
    rows = connection.execute("SELECT verdict, revision, filename, result FROM inspection_preset_photos ORDER BY position")
    for row in rows:
        url = f"{BASE}/inspection-presets/{row['verdict']}"
        galleries[row["verdict"]].append({**describe_preset(json.loads(row["result"]), url, row["revision"]),
                                           "id": row["revision"], "filename": row["filename"]})
    photos = {verdict: entries[0] if entries else None for verdict, entries in galleries.items()}
    return {"enabled": preset_enabled(connection), "reference": reference, "photos": photos, "galleries": galleries}


@router.get("/inspection-presets")
def read_presets(request: Request):
    require_local(request)
    with database() as connection:
        connection.execute("BEGIN")
        return describe_presets(connection)


@router.put("/inspection-presets")
def set_presets(request: Request, settings: PresetSettings):
    require_local(request)
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        save_preset_setting(connection, settings.enabled)
        return describe_presets(connection)


@router.post("/inspection-presets/reset-cycle")
def reset_preset_cycle(request: Request):
    require_local(request)
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        reset_automatic_preset_cycle(connection)
        return describe_presets(connection)


def write_preset_photo(connection, verdict, config, evaluation, filename="", *, replace=False):
    if replace:
        row = connection.execute("""SELECT revision, position FROM inspection_preset_photos
                                    WHERE verdict = ? ORDER BY position LIMIT 1""", (verdict,)).fetchone()
        if row:
            connection.execute("DELETE FROM inspection_preset_photos WHERE revision = ?", (row["revision"],))
            connection.execute("DELETE FROM inspection_preset_photo_cursor WHERE last_revision = ?", (row["revision"],))
    else:
        row = None
    position = row["position"] if row else connection.execute("""
        SELECT COALESCE(MAX(position) + 1, 0) FROM inspection_preset_photos WHERE verdict = ?
    """, (verdict,)).fetchone()[0]
    connection.execute("""
        INSERT INTO inspection_preset_photos (revision, verdict, position, filename, recipe, result, image, overlay)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    """, (uuid4().hex, verdict, position, filename, json.dumps(evaluation.matched_recipe or config, ensure_ascii=False),
          json.dumps(evaluation.result, ensure_ascii=False), evaluation.image, evaluation.overlay))


def install_shared_presets(connection):
    configured = connection.execute("""
        SELECT EXISTS (SELECT 1 FROM inspection_preset_photos)
            OR EXISTS (SELECT 1 FROM inspection_preset_settings)
            OR EXISTS (SELECT 1 FROM capacitor_references)
    """).fetchone()[0]
    if configured:
        return

    config = recipe()
    for verdict, path in SHARED_PRESET_PHOTOS.items():
        write_preset_photo(connection, verdict, config, analyze(path.read_bytes(), config), path.name)


def import_shared_preset_gallery(connection):
    gallery = json.loads((SHARED_PRESET_GALLERY / "gallery.json").read_text(encoding="utf-8"))
    # Record imports independently of the gallery so deleting a photo stays effective after a restart.
    imported = {row["filename"] for row in connection.execute("SELECT filename FROM inspection_preset_shared_photos")}
    for photo in gallery["photos"]:
        verdict, filename = photo["verdict"], photo["filename"]
        if filename in imported:
            continue
        image = (SHARED_PRESET_GALLERY / filename).read_bytes()
        # A workstation may already contain an upload of the exact same photo.
        if connection.execute("SELECT 1 FROM inspection_preset_photos WHERE verdict = ? AND image = ? LIMIT 1",
                              (verdict, image)).fetchone() is None:
            overlay_path = SHARED_PRESET_GALLERY / "overlays" / Path(filename).with_suffix(".jpg")
            evaluation = Evaluation(photo["result"], image, overlay_path.read_bytes())
            write_preset_photo(connection, verdict, gallery["recipe"], evaluation, filename)
        connection.execute("INSERT INTO inspection_preset_shared_photos VALUES (?)", (filename,))


def refresh_preset_recipes(connection):
    """Refresh mutable presets in place, leaving capture evidence and playback cursors intact."""
    capacitors, u6 = capacitor_recipe(), recipe()
    logger = logging.getLogger(__name__)
    rows = connection.execute("SELECT revision, recipe FROM inspection_preset_photos").fetchall()
    for row in rows:
        try:
            saved = json.loads(row["recipe"])
            if not isinstance(saved, dict):
                raise ValueError("预设配方格式错误")
            if "targets" in saved:
                config = capacitors
            elif "referenceCorners" in saved:
                config = u6
            else:
                continue  # No board geometry in legacy records.
            # Keep the alignment template originally selected for this photo.
            reference_id = saved.pop("referenceId", None)
            if saved == config:
                continue
            reference = read_capacitor_reference(connection, reference_id) if reference_id else None
            image = connection.execute("SELECT image FROM inspection_preset_photos WHERE revision = ?",
                                       (row["revision"],)).fetchone()["image"]
            evaluation = evaluate(image, 2, config, allow_alternate=False, capacitor_reference=reference)
            if evaluation.matched_recipe is None or evaluation.result["glue"] is None:
                raise ValueError("无法按原板型定位胶路")
        except (ValueError, HTTPException, cv2.error):
            logger.warning("预设照片 %s 重算失败，保留原结果", row["revision"], exc_info=True)
            continue
        connection.execute("""
            UPDATE inspection_preset_photos SET recipe = ?, result = ?, overlay = ? WHERE revision = ?
        """, (json.dumps(evaluation.matched_recipe, ensure_ascii=False),
              json.dumps(evaluation.result, ensure_ascii=False), evaluation.overlay, row["revision"]))

    # Custom reference previews store their analysis separately from the preset gallery.
    row = connection.execute("SELECT id, result, image, template FROM capacitor_references WHERE active = 1").fetchone()
    digest = recipe_digest(capacitors)
    if row:
        try:
            if json.loads(row["result"]).get("recipeDigest") == digest:
                return
            reference = CapacitorReference(row["id"], row["template"])
            evaluation = evaluate(row["image"], 2, capacitors, capacitor_reference=reference)
            if evaluation.result["glue"] is None:
                raise ValueError("基准图无法定位胶路")
        except (ValueError, cv2.error):
            logger.warning("基准图 %s 重算失败，保留原结果", row["id"], exc_info=True)
            return
        evaluation.result["recipeDigest"] = digest
        connection.execute("UPDATE capacitor_references SET result = ?, overlay = ? WHERE id = ?",
                           (json.dumps(evaluation.result, ensure_ascii=False), evaluation.overlay, row["id"]))


def save_preset_photo(verdict, data, filename="", *, replace=False):
    config = recipe()
    evaluation = analyze(data, config, capacitor_reference=current_capacitor_reference())
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        write_preset_photo(connection, verdict, config, evaluation, filename, replace=replace)
        return describe_presets(connection)


@router.put("/inspection-presets/reference")
async def upload_reference_photo(request: Request):
    require_local(request)
    return await run_in_threadpool(save_capacitor_reference, await read_upload(request))


@router.delete("/inspection-presets/reference")
def restore_builtin_reference(request: Request):
    require_local(request)
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute("UPDATE capacitor_references SET active = 0 WHERE active = 1")
        return describe_presets(connection)


@router.put("/inspection-presets/{verdict}")
async def upload_preset_photo(request: Request, verdict: Verdict):
    require_local(request)
    return await run_in_threadpool(save_preset_photo, verdict, await read_upload(request), replace=True)


@router.post("/inspection-presets/{verdict}", status_code=201)
async def append_preset_photo(request: Request, verdict: Verdict, filename: str = Query(default="", max_length=255)):
    require_local(request)
    return await run_in_threadpool(save_preset_photo, verdict, await read_upload(request), filename)


@router.put("/inspection-presets/{verdict}/order")
def order_preset_photos(request: Request, verdict: Verdict, order: PresetOrder):
    require_local(request)
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        existing = [row["revision"] for row in connection.execute("""
            SELECT revision FROM inspection_preset_photos WHERE verdict = ? ORDER BY position
        """, (verdict,))]
        if len(order.ids) != len(existing) or set(order.ids) != set(existing):
            raise HTTPException(409, "预设照片列表已更新，请刷新后重新排序。")
        if order.ids != existing:
            connection.executemany("UPDATE inspection_preset_photos SET position = ? WHERE revision = ?",
                                   enumerate(order.ids))
            connection.execute("DELETE FROM inspection_preset_photo_cursor WHERE verdict = ?", (verdict,))
        return describe_presets(connection)


@router.delete("/inspection-presets/{verdict}/photos/{revision}")
def delete_preset_photo(request: Request, verdict: Verdict, revision: str):
    require_local(request)
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute("DELETE FROM inspection_preset_photos WHERE verdict = ? AND revision = ?", (verdict, revision))
        connection.execute("DELETE FROM inspection_preset_photo_cursor WHERE verdict = ? AND last_revision = ?",
                           (verdict, revision))
        return describe_presets(connection)


@router.get("/inspection-presets/{verdict}/{kind}")
def preset_photo_evidence(request: Request, verdict: Literal["ok", "ng", "reference"], kind: EvidenceKind,
                          v: str | None = None):
    require_local(request)
    if verdict == "reference":
        row = None
        if v != "builtin":
            with database() as connection:
                if v is None:
                    row = connection.execute("SELECT result, image, overlay FROM capacitor_references WHERE active = 1").fetchone()
                else:
                    row = connection.execute("SELECT result, image, overlay FROM capacitor_references WHERE id = ?", (v,)).fetchone()
                    if row is None:
                        raise HTTPException(404, "PCB 基准图不存在")
        photo = Evaluation(json.loads(row["result"]), row["image"], row["overlay"]) if row else preset_reference()
    else:
        with database() as connection:
            photo = preset_photo(connection, verdict, v)
    if photo is None:
        raise HTTPException(404, "尚未设置该预设照片。")
    data = photo.image if kind == "image" else combined_overlay(photo.image, photo.overlay, photo.result["pose"])
    return photo_response(data)


def capture_preset(connection, verdict, *, scope, advance=True, **judgment):
    revision = next_preset_revision(connection, verdict, scope)
    if revision is None:
        return None
    photo = preset_photo(connection, verdict, revision)
    if advance:
        connection.execute("INSERT OR REPLACE INTO inspection_preset_photo_cursor VALUES (?, ?, ?)",
                           (scope, verdict, revision))
    result = {
        **photo.result, **judgment, "status": verdict, "evidenceSource": "preset", "presetPhotoId": revision,
        "presetAnalysis": {"status": photo.result["status"], "reason": photo.result["reason"]},
    }
    return Evaluation(result, photo.image, photo.overlay, photo.matched_recipe)


@router.post("/photo-inspection", status_code=201)
async def inspect_photo(request: Request, source: Literal["samples", "files"] = "files",
                        workpiece: str = Query(default="", max_length=80), applyLens: bool = False):
    recorded = utc_now()
    if source == "samples":
        image = await run_in_threadpool(SAMPLES[2].read_bytes)
        workpiece = "U6 测试样本"
    else:
        image = await read_upload(request)
    return await run_in_threadpool(save_photo_inspection, image, source, workpiece, apply_lens=applyLens, recorded=recorded)


def previous_capture(connection, request_id, binding, digest, *, trigger=False):
    if not request_id:
        return None
    row = connection.execute("SELECT * FROM camera_requests WHERE request_id = ?", (request_id,)).fetchone()
    if not row:
        return None
    if row["binding"] != binding or (not trigger and row["digest"] != digest):
        raise HTTPException(409, "本次拍照标识已用于另一张照片")
    return describe(connection, get_session(connection, row["session_id"]))


def archive_camera_capture(connection, context, request_id, binding, digest, recorded, evaluation, config, *, original=None):
    identifier = insert_session(connection, "camera", context["cycleId"] or "", evaluation.matched_recipe or config)
    put_capture(connection, identifier, 2, evaluation, recorded, original=original)
    if request_id:
        connection.execute("INSERT INTO camera_requests VALUES (?, ?, ?, ?)",
                           (request_id, binding, digest, identifier))
    return describe(connection, get_session(connection, identifier))


def save_camera_capture(data: bytes, context=None, request_id=None, recorded=None, *, trigger=False, local=True):
    config = recipe()
    context = context or {"mode": "standalone", "token": "standalone", "cycleId": None, "elapsed": None}
    digest = hashlib.sha256(data).hexdigest() if request_id and not trigger else "" if trigger else None
    binding = "trigger:" + request_id if trigger else context["token"]
    bound = context["mode"] == "bound"
    automatic = bound and context.get("automatic")
    automatic_trigger = automatic and trigger and context.get("triggerId") == request_id
    judgment = {"bindingSource": "plc" if bound else "standalone", "cycleElapsed": context["elapsed"]}
    if bound:
        judgment["inspectionVisit"] = context["token"]
    if request_id:
        with database() as connection:
            if automatic_trigger:
                connection.execute("BEGIN IMMEDIATE")
            saved = previous_capture(connection, request_id, binding, digest, trigger=trigger)
            if saved:
                return saved
            if automatic_trigger and automatic_presets_enabled(connection):
                if not local:
                    raise HTTPException(403, "工作站操作仅对本机开放。")
                # Require a camera frame before consuming a preset. Its pixels are not used for inspection.
                try:
                    image_from_bytes(data)
                except ValueError as error:
                    raise HTTPException(422, str(error)) from error
                cursor = connection.execute("SELECT next_step FROM automatic_preset_cursor WHERE id = 1").fetchone()
                step = cursor["next_step"] if cursor else 0
                verdict = AUTOMATIC_PRESET_CYCLE[step]
                evaluation = capture_preset(connection, verdict, scope="automatic", **judgment, judgmentSource="automatic-preset",
                                            reason=f"真实自动作业按预设顺序选用 {verdict.upper()} 照片。")
                saved = archive_camera_capture(connection, context, request_id, binding, digest, recorded,
                                               evaluation, config, original=data)
                connection.execute("INSERT OR REPLACE INTO automatic_preset_cursor VALUES (1, ?)",
                                   ((step + 1) % len(AUTOMATIC_PRESET_CYCLE),))
                return saved
    evaluation = analyze(data, config, workstation_lens(), capacitor_reference=current_capacitor_reference())
    evaluation.result.update(judgment)
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        saved = previous_capture(connection, request_id, binding, digest, trigger=trigger)
        if saved:
            return saved
        return archive_camera_capture(connection, context, request_id, binding, digest, recorded, evaluation, config)


@router.get("/capture-context")
def capture_context(request: Request):
    context = request.app.state.workcell.capture_context()
    if is_local(request):
        with database() as connection:
            context = {**context, "presetAvailable": has_enabled_preset(connection)}
    return context


def has_enabled_preset(connection):
    return preset_enabled(connection) and connection.execute(
        "SELECT 1 FROM inspection_preset_photos WHERE length(image) > 0 LIMIT 1",
    ).fetchone() is not None


@router.get("/plc-handoff")
def plc_handoff(request: Request):
    cell = request.app.state.workcell
    collector = getattr(request.app.state, "plc_collector", None)
    transmission = collector.vision_write_status() if collector else None
    context = cell.capture_context()
    shot = None
    if context["mode"] == "bound":
        with database() as db:
            shot = db.execute("""
                SELECT s.id, json_extract(c.result,'$.status') AS verdict FROM sessions s
                JOIN captures c ON c.session_id=s.id AND c.sequence=2
                WHERE s.source='camera' AND s.workpiece=? AND json_extract(c.result,'$.inspectionVisit')=?
                ORDER BY (s.id = ?) DESC, c.recorded DESC, s.rowid DESC LIMIT 1
            """, (context["cycleId"], context["token"], transmission["inspectionId"] if transmission else "")).fetchone()
            pending = bool(context.get("manualReview") and context["triggerId"] and not shot and (
                db.execute("SELECT 1 FROM manual_inspection_photo WHERE trigger_id = ? AND length(image) > 0",
                           (context["triggerId"],)).fetchone() or has_enabled_preset(db)))
    else:
        pending = False
    snapshot = cell.snapshot()
    current = cell.capture_context()
    active = current["mode"] == "bound" and current["token"] == context["token"]
    verdict = inspection_status(shot["verdict"]) if active and shot else None
    # The three published M bits belong to the PLC project's host-status group.
    # Matching sampled levels alone does not identify a PLC acknowledgement.
    expected = {"M10.4": int(verdict in ("ok", "ng")), "M10.5": int(verdict == "ok"), "M10.6": int(verdict == "ng")}
    if snapshot["workcell"]["robotWorkState"] in (5, 6):
        expected = dict.fromkeys(expected, 0)
    elif shot and transmission and shot["id"] == transmission["inspectionId"]:
        if transmission["state"] == "waiting-done":
            expected["M10.4"] = 0
        elif transmission["state"] == "reset":
            expected = dict.fromkeys(expected, 0)
    io = snapshot["plcIO"] or {}
    if snapshot["workcell"]["ioDebugEnabled"]:
        io = {}
    return {"cycleId": context["cycleId"] if active else None, "inspectionId": shot["id"] if active and shot else None,
            "verdict": verdict, "awaitingOperator": active and pending, "expected": expected if active else None,
            "transmission": transmission,
            "readback": {bit: io.get(bit) for bit in (*expected, "M10.0", "M10.7", "I3.6")}}


@router.post("/camera-capture", status_code=201)
async def camera_capture(request: Request, background: BackgroundTasks, binding: str | None = None,
                         requestId: UUID | None = None, triggerId: UUID | None = None):
    cell = request.app.state.workcell
    context = cell.capture_context()
    expected = binding or context["token"]
    recorded = utc_now()
    image = await read_upload(request)
    trigger = str(triggerId) if triggerId else None
    request_id = trigger or (str(requestId) if requestId else None)
    current = cell.capture_context()
    valid = current["token"] == expected and (not trigger or current.get("triggerId") == trigger)
    if context["mode"] == "unavailable" or expected != context["token"] or not valid:
        if request_id:
            with database() as connection:
                saved = previous_capture(connection, request_id, "trigger:" + trigger if trigger else expected,
                                         None if trigger else hashlib.sha256(image).hexdigest(), trigger=bool(trigger))
                if saved:
                    return saved
        raise HTTPException(409, context.get("reason", "拍照期间工件或工序已切换，请确认当前工件后重新拍照"))
    if context.get("manualReview") or current.get("manualReview"):
        raise HTTPException(409, "请在现场质检画面上选择 OK 或 NG。")
    context = {**context, "automatic": bool(context.get("automatic") and current.get("automatic"))}
    saved = await run_in_threadpool(save_camera_capture, image, context, request_id, recorded,
                                    trigger=bool(trigger), local=is_local(request))
    publish_camera_result(request, background, context, saved, camera_trigger=trigger)
    return saved


def publish_camera_result(request, background, context, saved, *, camera_trigger=None):
    cell = request.app.state.workcell
    capture = saved["captures"][0]
    if cell.reserve_quality_announcement(saved["id"]):
        image = (capture_evidence(saved["id"], 2)["image"]
                 if capture.get("judgmentSource") == "operator" and capture.get("evidenceSource") == "preset" else None)
        background.add_task(announce_quality, cell, saved["id"], saved["workpiece"], capture,
                            "live", context.get("traceStartMs"), image=image)
    collector = getattr(request.app.state, "plc_collector", None)
    if (collector and is_local(request) and context["mode"] == "bound" and saved["workpiece"] == context["cycleId"] and
            capture.get("inspectionVisit") == context["token"]):
        if context.get("automatic") and not camera_trigger:
            with database() as connection:
                if automatic_presets_enabled(connection):
                    return
        collector.offer_vision_result(saved["workpiece"], context["token"], saved["id"], capture["status"])


@router.post("/camera-capture/{trigger_id}/preset-report")
def report_preset_without_camera(request: Request, background: BackgroundTasks, trigger_id: UUID):
    require_local(request)
    cell = request.app.state.workcell
    trigger = str(trigger_id)
    context = cell.capture_context()
    if context["mode"] != "bound" or context.get("triggerId") != trigger or context.get("manualReview"):
        return {"inspection": None}
    request_id = "preset-report:" + trigger
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        saved = previous_capture(connection, request_id, context["token"], "", trigger=True)
        if saved:
            return {"inspection": saved}
        if not preset_enabled(connection) or cell.capture_context().get("triggerId") != trigger:
            return {"inspection": None}
        # Until the camera returns a real result, the sample report cannot be used for routing.
        photo = (capture_preset(connection, "ng", scope="automatic", advance=False, sampleOnly=True, bindingSource="standalone") or
                 capture_preset(connection, "ok", scope="automatic", advance=False, sampleOnly=True, bindingSource="standalone"))
        if photo is None:
            return {"inspection": None}
        photo.result["status"] = photo.result["presetAnalysis"]["status"]
        identifier = insert_session(connection, "files", context["cycleId"], photo.matched_recipe or recipe())
        put_capture(connection, identifier, 2, photo)
        connection.execute("INSERT INTO camera_requests VALUES (?, ?, ?, ?)", (request_id, context["token"], "", identifier))
        saved = describe(connection, get_session(connection, identifier))
    if cell.reserve_quality_announcement(identifier):
        background.add_task(announce_quality, cell, identifier, saved["workpiece"], saved["captures"][0], "live")
    return {"inspection": saved}


def manual_inspection_context(request, trigger):
    context = request.app.state.workcell.capture_context()
    if not (context.get("manualReview") and context["triggerId"] == trigger):
        raise HTTPException(409, "当前工件已离开这次质检。")
    return context


def manual_inspection_status(connection, trigger):
    decided = connection.execute("SELECT 1 FROM camera_requests WHERE request_id = ?", (trigger,)).fetchone()
    pending = connection.execute("SELECT 1 FROM manual_inspection_photo WHERE trigger_id = ? AND length(image) > 0",
                                 (trigger,)).fetchone()
    status = {"decided": bool(decided), "imageUrl": f"{BASE}/manual-inspections/{trigger}/image" if pending else None}
    if not decided and preset_enabled(connection):
        status["presetImages"] = {verdict: f"{BASE}/inspection-presets/{verdict}/image?v={revision}"
                                  for verdict in ("ok", "ng") if (revision := next_preset_revision(connection, verdict, "manual"))}
    return status


def pending_manual_photo(connection, trigger):
    return connection.execute("SELECT * FROM manual_inspection_photo WHERE trigger_id = ?", (trigger,)).fetchone()


def manual_capture_context(request, trigger, binding):
    if binding is None:
        return manual_inspection_context(request, trigger)
    context = request.app.state.workcell.capture_context()
    if (context["token"] or "standalone") != binding or context.get("triggerId") == trigger:
        raise HTTPException(409, "当前工件已切换，请重新拍照。")
    return {**context, "mode": "standalone", "traceStartMs": None}


@router.get("/manual-inspections/{trigger_id}")
def read_manual_inspection(request: Request, trigger_id: UUID):
    require_local(request)
    trigger = str(trigger_id)
    with database() as connection:
        connection.execute("BEGIN")
        is_panel_capture = connection.execute("""
            SELECT 1 FROM manual_inspection_photo WHERE trigger_id = ? AND capture_context IS NOT NULL
            UNION ALL
            SELECT 1 FROM camera_requests WHERE request_id = ? AND binding = ? AND digest != ''
        """, (trigger, trigger, "trigger:" + trigger)).fetchone()
        if not is_panel_capture:
            manual_inspection_context(request, trigger)
        return manual_inspection_status(connection, trigger)


@router.post("/manual-inspections/{trigger_id}")
async def stage_manual_inspection(request: Request, trigger_id: UUID, binding: str | None = None):
    require_local(request)
    trigger = str(trigger_id)
    manual_capture_context(request, trigger, binding)
    recorded = utc_now()
    data = await read_upload(request) if binding is None or request.headers.get("content-type") else None
    return await run_in_threadpool(save_manual_inspection_photo, request, trigger, recorded, data, binding)


def save_manual_inspection_photo(request, trigger, recorded, data, binding=None):
    if data is not None:
        try:
            image_from_bytes(data)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        if capture_precedes_history_reset(connection, recorded):
            raise HTTPException(409, "质检历史已清空，请重新采图。")
        context = manual_capture_context(request, trigger, binding)
        status = manual_inspection_status(connection, trigger)
        if status["decided"]:
            if data is not None:
                connection.execute("""
                    INSERT OR IGNORE INTO capture_originals (session_id, sequence, image)
                    SELECT c.session_id, c.sequence, ? FROM camera_requests r JOIN captures c ON c.session_id = r.session_id
                    WHERE r.request_id = ? AND c.sequence = 2 AND json_extract(c.result, '$.evidenceSource') = 'preset'
                """, (data, trigger))
            return status
        if status["imageUrl"]:
            return status
        if data is None and not status.get("presetImages"):
            raise HTTPException(409, "请连接 USB 相机，或启用已上传的质检预设。")
        connection.execute("""
            INSERT INTO manual_inspection_photo (trigger_id, recorded, elapsed, image, capture_context)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(trigger_id) DO UPDATE SET image = excluded.image WHERE length(manual_inspection_photo.image) = 0
        """, (trigger, recorded, context["elapsed"] or 0, data or b"", json.dumps(context) if binding is not None else None))
        return manual_inspection_status(connection, trigger)


@router.get("/manual-inspections/{trigger_id}/image")
def manual_inspection_image(request: Request, trigger_id: UUID):
    require_local(request)
    trigger = str(trigger_id)
    with database() as connection:
        photo = connection.execute("SELECT image, capture_context FROM manual_inspection_photo WHERE trigger_id = ?",
                                   (trigger,)).fetchone()
        if photo is None or photo["capture_context"] is None:
            manual_inspection_context(request, trigger)
        if photo is None:
            photo = connection.execute("""
                SELECT c.image FROM camera_requests r JOIN captures c ON c.session_id=r.session_id
                WHERE r.request_id=? AND c.sequence=2
            """, (trigger,)).fetchone()
    if photo is None or not photo["image"]:
        raise HTTPException(404, "尚未取得质检照片。")
    return photo_response(photo["image"])


@router.post("/manual-inspections/{trigger_id}/precheck")
def manual_inspection_precheck(request: Request, trigger_id: UUID):
    """Read only the staged camera image. Never resolve a preset or publish a verdict."""
    require_local(request)
    trigger = str(trigger_id)
    with database() as connection:
        photo = pending_manual_photo(connection, trigger)
        if not photo or not photo["image"]:
            raise HTTPException(409, "没有待复核的现场照片。")
        # PLC-triggered photos have no panel capture context.
        if photo["capture_context"] is None or not json.loads(photo["capture_context"]).get("manualReview"):
            raise HTTPException(409, "初检仅适用于机器人手动模式下的页面拍照。")
        reference = read_capacitor_reference(connection)

    inspection = analyze(photo["image"], recipe(), workstation_lens(), capacitor_reference=reference)
    with database() as connection:
        if not connection.execute("SELECT 1 FROM manual_inspection_photo WHERE trigger_id = ?", (trigger,)).fetchone():
            raise HTTPException(409, "本次人工质检已结束。")
    result = {"text": manual_precheck_report(inspection)}
    if inspection.result.get("glue"):
        result["overlay"] = "data:image/jpeg;base64," + b64encode(inspection.overlay).decode("ascii")
    return result


@router.post("/manual-inspections/{trigger_id}/verdict")
def decide_manual_inspection(request: Request, background: BackgroundTasks, trigger_id: UUID, body: ManualVerdict):
    require_local(request)
    recorded = utc_now()
    trigger = str(trigger_id)
    binding = "trigger:" + trigger
    inspection = None
    panel_context = None
    with database() as connection:
        saved = previous_capture(connection, trigger, binding, None, trigger=True)
        if saved is None:
            photo = pending_manual_photo(connection, trigger)
            if photo and photo["capture_context"] is not None:
                panel_context = json.loads(photo["capture_context"])
            else:
                manual_inspection_context(request, trigger)
            use_preset = preset_enabled(connection) and connection.execute(
                "SELECT 1 FROM inspection_preset_photos WHERE verdict = ?", (body.verdict,),
            ).fetchone() is not None
            if (photo is None or not photo["image"]) and not use_preset:
                raise HTTPException(409, "请先取得本次质检照片。")
    if saved is None and not use_preset:
        config = recipe()
        # Inspect the actual photo and keep the operator's verdict for routing.
        try:
            inspection = analyze(photo["image"], config, workstation_lens(),
                                 capacitor_reference=current_capacitor_reference())
        except Exception:
            logging.getLogger(__name__).exception("Could not analyze manual inspection photo")
            inspection = Evaluation({"located": False, "pose": None, "glue": None, "findings": []},
                                    photo["image"], photo["image"])
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        saved = previous_capture(connection, trigger, binding, None, trigger=True)
        if saved:
            shot = saved["captures"][0]
            if shot.get("judgmentSource") != "operator" or shot["status"] != body.verdict:
                raise HTTPException(409, "本次质检已经提交判定。")
            context = request.app.state.workcell.capture_context()
            if context.get("triggerId") != trigger:
                return saved
        else:
            context = panel_context or manual_inspection_context(request, trigger)
            if photo is None:
                photo = pending_manual_photo(connection, trigger)
            judgment = {
                "judgmentSource": "operator", "reason": "操作员根据现场照片判定。",
                "bindingSource": "standalone" if panel_context else "plc",
                "cycleElapsed": photo["elapsed"] if photo and not panel_context else context["elapsed"],
            }
            if not panel_context:
                judgment["inspectionVisit"] = context["token"]
            evaluation = capture_preset(connection, body.verdict, scope="manual", **{
                **judgment, "reason": "操作员提交判定，本次报告使用对应预设图。",
            }) if preset_enabled(connection) else None
            if evaluation is None:
                if inspection is None:
                    raise HTTPException(409, "对应预设已关闭或变更，请取得现场照片后重试。")
                result = {**inspection.result, **judgment, "sequence": 2, "status": body.verdict}
                if "status" in inspection.result:
                    result["liveAnalysis"] = {"status": inspection.result["status"], "reason": inspection.result["reason"]}
                evaluation = Evaluation(result, photo["image"], inspection.overlay, inspection.matched_recipe)
            original = (photo["image"] or None) if photo and evaluation.result.get("evidenceSource") == "preset" else None
            digest = hashlib.sha256(photo["image"]).hexdigest() if panel_context else ""
            saved = archive_camera_capture(connection, context, trigger, binding, digest, photo["recorded"] if photo else recorded,
                                           evaluation, recipe(), original=original)
            connection.execute("DELETE FROM manual_inspection_photo WHERE trigger_id = ?", (trigger,))
    publish_camera_result(request, background, context, saved)
    return saved


@lru_cache(maxsize=2)
def simulated_capture(verdict):
    config = json.loads(encoded_recipe(None))
    if verdict == "ng":
        return evaluate(SAMPLES[2].read_bytes(), 2, config)
    # The existing OK illustration has a fixed camera pose and a different board outline from U6.
    data = (ROOT / "public/samples/pcb-glue-ok.jpg").read_bytes()
    image = image_from_bytes(data)
    outline = np.float32([(208, 121), (536, 121), (557, 146), (557, 326),
                          (534, 350), (210, 350), (188, 330), (184, 150)])
    config.update(minSaturation=45, minRedDifference=30)
    glue, marked = measure_glue(image, outline, config)
    status, reason, checks = adjudicate(glue, image_quality(image, outline, config), config)
    return Evaluation({"sequence": 2, "status": status, "reason": reason, "located": True,
                       "glue": glue, "findings": findings_for(glue, config), "checks": checks}, data, jpeg(marked))


@router.get("/simulation-evidence/{verdict}/{kind}")
def simulation_evidence(verdict: Literal["ok", "ng"], kind: Literal["image", "overlay"],
                        combined: bool = False, detail: bool = False):
    result = simulated_capture(verdict)
    data = simulated_combined_overlay(verdict, detail) if combined and kind == "overlay" else getattr(result, kind)
    return Response(data, media_type="image/jpeg", headers={"Cache-Control": "no-cache"})


@lru_cache(maxsize=4)
def simulated_combined_overlay(verdict, detail):
    result = simulated_capture(verdict)
    return combined_overlay(result.image, result.overlay, result.result.get("pose"), detail=detail)


@router.post("/simulation-captures/{capture_id}")
async def submit_simulation_photo(request: Request, background: BackgroundTasks, capture_id: UUID):
    require_local(request)
    data = await read_upload(request) if request.headers.get("content-type") else None
    cell = request.app.state.workcell
    job = cell.take_simulation_photo(str(capture_id))
    if job:
        background.add_task(announce_simulated_capture, cell, job, data)
    return {"accepted": job is not None}


def announce_simulated_capture(cell, job, data=None):
    verdict = job["decision"]
    recorded = utc_stamp(job["capturedMs"])
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        if capture_precedes_history_reset(connection, recorded):
            return
        evaluation = capture_preset(connection, verdict, scope="simulation", reason="按仿真蓝图的质检结果选用预设照片。")
        if evaluation:
            identifier, capture = archive_simulation_photo(connection, job["board"], evaluation, recorded, original=data)
    if evaluation is None and data is not None:
        try:
            result = analyze(data, recipe(), workstation_lens(), capacitor_reference=current_capacitor_reference())
            evaluation = Evaluation({**result.result, "status": verdict,
                                     "liveAnalysis": {"status": result.result["status"], "reason": result.result["reason"]}},
                                    result.image, result.overlay, result.matched_recipe)
        except HTTPException:
            pass
        if evaluation:
            with database() as connection:
                connection.execute("BEGIN IMMEDIATE")
                if capture_precedes_history_reset(connection, recorded):
                    return
                identifier, capture = archive_simulation_photo(connection, job["board"], evaluation, recorded)
    if evaluation is None:
        identifier = str(uuid4())
        capture = {"status": verdict, "capturedAt": recorded, "imageUrl": "",
                   "reason": "本次仿真未取得可用的实拍照片，也没有对应预设图。"}
    if cell.reserve_quality_announcement(identifier):
        announce_quality(cell, identifier, job["board"], capture, "simulation")


def archive_simulation_photo(connection, board, evaluation, recorded, *, original=None):
    identifier = insert_session(connection, "simulation", board, evaluation.matched_recipe or recipe())
    put_capture(connection, identifier, 2, evaluation, recorded, original=original)
    return identifier, describe(connection, get_session(connection, identifier))["captures"][0]


@router.get("/sessions/{identifier}/evidence/{sequence}/{kind}")
def evidence(identifier: str, sequence: int, kind: Literal["image", "overlay", "original"], combined: bool = False,
             detail: bool = False):
    if kind == "original":
        with database() as connection:
            original = connection.execute("SELECT image FROM capture_originals WHERE session_id = ? AND sequence = ?",
                                          (identifier, sequence)).fetchone()
        if original is None:
            raise HTTPException(404, "该记录没有单独留存的现场原图。")
        return photo_response(original["image"])
    row = capture_evidence(identifier, sequence)
    data = row[kind]
    if combined and kind == "overlay" and sequence == 2:
        result = json.loads(row["result"])
        if result.get("judgmentSource") != "operator":
            profile = result.get("lensCalibration")
            lens = LensCalibration.model_validate(profile) if profile else None
            data = combined_overlay(row["image"], row["overlay"], result.get("pose"), detail=detail, lens=lens)
    return photo_response(data)


def photo_response(data):
    media_type = "image/png" if data.startswith(b"\x89PNG") else "image/jpeg"
    return Response(data, media_type=media_type, headers={"Cache-Control": "no-store"})


def capture_evidence(identifier, sequence):
    with database() as connection:
        row = connection.execute("""
            SELECT image, overlay, result FROM captures WHERE session_id = ? AND sequence = ?
        """, (identifier, sequence)).fetchone()
    if row is None:
        raise HTTPException(404, "采图证据不存在")
    return row
