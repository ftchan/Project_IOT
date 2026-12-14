"""Versioned recipe trials. The running production recipe is always read-only here."""
from base64 import b64encode
import json
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from .lab_store import lab_db
from .local_access import require_local
from .vision import evaluate
from .vision_api import current_capacitor_reference, read_upload
from .vision_profiles import U6Settings, capacitor_recipe, recipe

router = APIRouter(prefix="/api/v1/lab/profiles", dependencies=[Depends(require_local)])
BOARD = {"u6": recipe, "capacitors": capacitor_recipe}


class Draft(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    board: Literal["u6", "capacitors"]
    name: str = Field(min_length=1, max_length=80)
    settings: U6Settings


def describe(row):
    return {**dict(row), "id": f"lab-{row['board']}-{row['version']}", "revision": row["version"],
            "settings": json.loads(row["settings"])}


@router.get("")
def profiles():
    defaults = {}
    for board, load in BOARD.items():
        config = load()
        defaults[board] = {k: config[k] for k in U6Settings.model_fields}
    with lab_db() as db:
        versions = [describe(row) for row in db.execute("SELECT * FROM profiles ORDER BY version DESC")]
    return {"defaults": defaults, "versions": versions}


@router.post("")
def save(draft: Draft):
    with lab_db() as db:
        result = db.execute("INSERT INTO profiles(board,name,settings) VALUES(?,?,?)",
                            (draft.board, draft.name, draft.settings.model_dump_json()))
        return {"version": result.lastrowid}


@router.post("/{version}/activate")
def activate(version: int):
    with lab_db() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT board FROM profiles WHERE version=?", (version,)).fetchone()
        if not row:
            raise HTTPException(404, "找不到实验配方。")
        db.execute("UPDATE profiles SET active=0 WHERE board=?", (row[0],))
        db.execute("UPDATE profiles SET active=1 WHERE version=?", (version,))
    return {"active": version}


def validate(version, data):
    with lab_db() as db:
        row = db.execute("SELECT * FROM profiles WHERE version=?", (version,)).fetchone()
        if not row:
            raise HTTPException(404, "请先保存配方版本。")
        candidate = describe(row)
    base = BOARD[row["board"]]()
    reference = current_capacitor_reference() if row["board"] == "capacitors" else None
    results = []
    for config in (base, {**base, **candidate["settings"], "id": candidate["id"],
                          "revision": version, "name": candidate["name"]}):
        try:
            trial = evaluate(data, 2, config, allow_alternate=False, capacitor_reference=reference)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        results.append({"name": config["name"], "status": trial.result["status"], "reason": trial.result["reason"],
                        "glue": trial.result["glue"], "overlay": "data:image/" +
                        ("png" if trial.overlay.startswith(b"\x89PNG") else "jpeg") +
                        ";base64," + b64encode(trial.overlay).decode()})
    return results


@router.post("/{version}/validate")
async def compare(version: int, request: Request):
    return await run_in_threadpool(validate, version, await read_upload(request))
