"""Local M2 workbench with paired captures and persistent inspection evidence."""

from contextlib import contextmanager
from datetime import datetime, timezone
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import sqlite3
from threading import Lock
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, BackgroundTasks, HTTPException, Request, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

import numpy as np

from .operation_archive import utc_stamp
from .local_access import is_local
from .vision import (MAX_UPLOAD, SAMPLES, Evaluation, adjudicate, combined_overlay, evaluate, findings_for,
                     image_from_bytes, image_quality, jpeg, measure_glue, recipe)
from .vision_profiles import encoded_recipe, recipe_digest
from .quality_announcement import announce_quality

ROOT = Path(__file__).resolve().parents[1]
BASE = "/api/v1/vision"
router = APIRouter(prefix=BASE, tags=["vision"])
Source = Literal["camera", "files", "samples"]
_schema_lock = Lock()


class CreateSession(BaseModel):
    source: Literal["camera", "files"]
    workpiece: str = Field(default="", max_length=80)


def utc_now():
    return utc_stamp(round(datetime.now(timezone.utc).timestamp() * 1000))


@lru_cache(maxsize=4)
def initialize(path: Path):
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
            CREATE TABLE IF NOT EXISTS camera_requests (
                request_id TEXT PRIMARY KEY,
                binding TEXT NOT NULL,
                digest TEXT NOT NULL,
                session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id)
            );
        """)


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


@contextmanager
def database():
    path = Path(os.environ.get("IOT_VISION_DB", str(ROOT / "var" / "vision.sqlite3")))
    with _schema_lock:
        initialize(path)
    with open_db(path) as connection:
        yield connection


def get_session(connection, identifier):
    row = connection.execute("SELECT * FROM sessions WHERE id = ?", (identifier,)).fetchone()
    if not row:
        raise HTTPException(404, "质检工件不存在")
    return row


def capture_info(connection, identifier):
    return connection.execute("""
        SELECT sequence, recorded, result FROM captures WHERE session_id = ? ORDER BY sequence
    """, (identifier,)).fetchall()


def describe(connection, row):
    config = json.loads(row["recipe"])
    captures = []
    for shot in capture_info(connection, row["id"]):
        prefix = f"{BASE}/sessions/{row['id']}/evidence/{shot['sequence']}"
        captures.append({
            **json.loads(shot["result"]), "capturedAt": shot["recorded"],
            "imageUrl": prefix + "/image", "overlayUrl": prefix + "/overlay",
        })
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


def put_capture(connection, identifier, sequence, result: Evaluation, recorded=None):
    connection.execute("""
        INSERT INTO captures (session_id, sequence, recorded, result, image, overlay)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, sequence) DO UPDATE SET
            recorded=excluded.recorded, result=excluded.result, image=excluded.image, overlay=excluded.overlay
    """, (identifier, sequence, recorded or utc_now(), json.dumps(result.result, ensure_ascii=False), result.image, result.overlay))
    connection.execute("UPDATE sessions SET revision = revision + 1 WHERE id = ?", (identifier,))


def ensure_sequence(rows, sequence):
    captures = {row["sequence"]: json.loads(row["result"]) for row in rows}
    if sequence == 2 and not captures.get(1, {}).get("located"):
        raise HTTPException(409, "请先完成本工件的涂胶前定位")
    if sequence == 1 and 2 in captures:
        raise HTTPException(409, "该工件已有复检记录，请新建工件后重新定位")


def analyze(data: bytes, sequence, config):
    try:
        return evaluate(data, sequence, config)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/recipe")
def active_recipe():
    config = recipe()
    return {"recipe": config, "sha256": recipe_digest(config), "mode": "field" if os.getenv("IOT_U6_PROFILE") else "test",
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
        "createdAt": row["created"], "captureCount": row["count"], "result": row["verdict"],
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


@router.post("/sessions", status_code=201)
def create_session(body: CreateSession):
    with database() as connection:
        identifier = insert_session(connection, body.source, body.workpiece, recipe())
        return describe(connection, get_session(connection, identifier))


@router.post("/sample-pair", status_code=201)
def inspect_samples():
    config = recipe()
    results = {index: analyze(path.read_bytes(), index, config) for index, path in SAMPLES.items()}
    with database() as connection:
        identifier = insert_session(connection, "samples", "U6 双拍测试样本", config)
        for index, evaluation in results.items():
            put_capture(connection, identifier, index, evaluation)
        return describe(connection, get_session(connection, identifier))


def submit_capture(identifier, sequence, data):
    with database() as connection:
        original = get_session(connection, identifier)
        if original["source"] == "samples":
            raise HTTPException(409, "测试样本记录不能接收现场照片")
        ensure_sequence(capture_info(connection, identifier), sequence)
    evaluation = analyze(data, sequence, json.loads(original["recipe"]))
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        current = get_session(connection, identifier)
        if current["revision"] != original["revision"]:
            raise HTTPException(409, "工件采图记录已更新，请刷新后再试")
        put_capture(connection, identifier, sequence, evaluation)
        return describe(connection, current)


async def read_upload(request: Request):
    if request.headers.get("content-type", "").split(";")[0] not in {"image/jpeg", "image/png"}:
        raise HTTPException(415, "只支持 JPEG 或 PNG")
    chunks = bytearray()
    async for chunk in request.stream():
        if len(chunks) + len(chunk) > MAX_UPLOAD:
            raise HTTPException(413, "照片超过 12 MiB")
        chunks.extend(chunk)
    return bytes(chunks)


def previous_capture(connection, request_id, binding, digest, *, trigger=False):
    if not request_id:
        return None
    row = connection.execute("SELECT * FROM camera_requests WHERE request_id = ?", (request_id,)).fetchone()
    if not row:
        return None
    if row["binding"] != binding or (not trigger and row["digest"] != digest):
        raise HTTPException(409, "本次拍照标识已用于另一张照片")
    return describe(connection, get_session(connection, row["session_id"]))


def save_camera_capture(data: bytes, context=None, request_id=None, recorded=None, *, trigger=False):
    config = recipe()
    context = context or {"mode": "standalone", "token": "standalone", "cycleId": None, "elapsed": None}
    digest = hashlib.sha256(data).hexdigest() if request_id and not trigger else "" if trigger else None
    binding = "trigger:" + request_id if trigger else context["token"]
    if request_id:
        with database() as connection:
            saved = previous_capture(connection, request_id, binding, digest, trigger=trigger)
            if saved:
                return saved
    evaluation = analyze(data, 2, config)
    evaluation.result.update(bindingSource="plc" if context["mode"] == "bound" else "standalone",
                             cycleElapsed=context["elapsed"])
    if context["mode"] == "bound":
        evaluation.result["inspectionVisit"] = context["token"]
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        saved = previous_capture(connection, request_id, binding, digest, trigger=trigger)
        if saved:
            return saved
        identifier = insert_session(connection, "camera", context["cycleId"] or "", config)
        put_capture(connection, identifier, 2, evaluation, recorded)
        if request_id:
            connection.execute("INSERT INTO camera_requests VALUES (?, ?, ?, ?)",
                               (request_id, binding, digest, identifier))
        return describe(connection, get_session(connection, identifier))


@router.get("/capture-context")
def capture_context(request: Request):
    return request.app.state.workcell.capture_context()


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
    snapshot = cell.snapshot()
    current = cell.capture_context()
    active = current["mode"] == "bound" and current["token"] == context["token"]
    verdict = shot["verdict"] if active and shot else None
    # The three published M bits belong to the PLC project's host-status group.
    # Matching sampled levels alone does not identify a PLC acknowledgement.
    expected = {"M10.4": int(verdict in ("ok", "ng")), "M10.5": int(verdict == "ok"), "M10.6": int(verdict == "ng")}
    io = snapshot["plcIO"] or {}
    if snapshot["workcell"]["ioDebugEnabled"]:
        io = {}
    return {"cycleId": context["cycleId"] if active else None, "inspectionId": shot["id"] if active and shot else None,
            "verdict": verdict, "expected": expected if active else None,
            "transmission": transmission,
            "readback": {bit: io.get(bit) for bit in (*expected, "M10.0", "M10.1", "I3.6", "Q8.4")}}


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
    saved = await run_in_threadpool(save_camera_capture, image, context, request_id, recorded, trigger=bool(trigger))
    capture = saved["captures"][0]
    collector = getattr(request.app.state, "plc_collector", None)
    if (collector and is_local(request) and context["mode"] == "bound" and saved["workpiece"] == context["cycleId"] and
            capture.get("inspectionVisit") == context["token"]):
        collector.offer_vision_result(saved["workpiece"], context["token"], saved["id"], capture["status"])
    if cell.reserve_quality_announcement(saved["id"]):
        background.add_task(announce_quality, cell, saved["id"], saved["workpiece"], capture,
                            "live", context.get("traceStartMs"))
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


def announce_simulated_capture(cell, job):
    verdict = job["decision"]
    result = simulated_capture(verdict)
    identifier = str(uuid4())
    if cell.reserve_quality_announcement(identifier):
        capture = {**result.result, "capturedAt": utc_stamp(job["capturedMs"]),
                   "imageUrl": f"{BASE}/simulation-evidence/{verdict}/image",
                   "overlayUrl": f"{BASE}/simulation-evidence/{verdict}/overlay"}
        announce_quality(cell, identifier, job["board"], capture, "simulation")


@router.post("/sessions/{identifier}/captures/{sequence}")
async def capture(identifier: str, sequence: int, request: Request):
    if sequence not in (1, 2):
        raise HTTPException(404, "采图序号无效")
    image = await read_upload(request)
    return await run_in_threadpool(submit_capture, identifier, sequence, image)


@router.get("/sessions/{identifier}/evidence/{sequence}/{kind}")
def evidence(identifier: str, sequence: int, kind: Literal["image", "overlay"], combined: bool = False,
             detail: bool = False):
    row = capture_evidence(identifier, sequence)
    data = row[kind]
    if combined and kind == "overlay" and sequence == 2:
        data = combined_overlay(row["image"], row["overlay"], json.loads(row["result"]).get("pose"), detail=detail)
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
