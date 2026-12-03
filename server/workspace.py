"""Published scenes and draft plans in SQLite, with immutable GLBs on disk."""

from contextlib import closing, contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
from tempfile import NamedTemporaryFile
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, StrictInt, model_validator
from starlette.concurrency import run_in_threadpool

from .local_access import require_local
from .operation import Mapping, stages

Digest = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
AssetId = Annotated[str, Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")]
MAX_MODEL_BYTES = 256 * 1024 * 1024


class Scene(BaseModel):
    # Preserve the editor's complete document, including optional reference measurements.
    model_config = ConfigDict(extra="allow")
    schemaVersion: Literal[1]
    sceneRevision: StrictInt = Field(ge=1, le=2**53 - 1)
    name: str = Field(min_length=1, max_length=90)
    units: Literal["m"]
    coordinateSystem: Literal["Y_UP"]
    assets: list[dict] = Field(max_length=65)  # 64 scene assets plus the robot wrist tool
    instances: list[dict] = Field(max_length=128)
    anchors: list[dict] = Field(max_length=128)


class Bundle(BaseModel):
    document: Scene
    files: dict[AssetId, Digest] = Field(max_length=65)


class Revisions(BaseModel):
    active: Bundle
    previous: Bundle | None = None
    defaultLayoutVersion: int | None = Field(default=None, ge=0)


class Publish(BaseModel):
    version: StrictInt = Field(ge=0)
    active: Bundle
    baseline: Bundle
    defaultLayoutVersion: int = Field(ge=0)


class DraftPlan(BaseModel):
    version: StrictInt = Field(ge=0)
    workPlan: list[Mapping] = Field(max_length=len(stages))

    @model_validator(mode="after")
    def unique_stages(self):
        if len({step.stage for step in self.workPlan}) != len(self.workPlan):
            raise ValueError("作业蓝图包含重复工序")
        return self


class LegacyWorkspace(BaseModel):
    origin: str = Field(max_length=256)
    revisions: Revisions | None = None
    # Keep older work plans, including retired stages, exactly as imported.
    workPlan: list[dict] | None = Field(default=None, max_length=32)


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True, allow_nan=False)


class WorkspaceStore:
    def __init__(self, path, models):
        self.path = Path(path)
        self.models = Path(models)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.models.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path)) as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS workspace (
                    id INTEGER PRIMARY KEY CHECK(id = 1), database_id TEXT NOT NULL,
                    version INTEGER NOT NULL DEFAULT 0, revisions TEXT, work_plan TEXT
                );
                INSERT OR IGNORE INTO workspace(id, database_id) VALUES(1, lower(hex(randomblob(16))));
                CREATE TABLE IF NOT EXISTS workspace_imports (
                    fingerprint TEXT PRIMARY KEY, origin TEXT NOT NULL,
                    imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, payload TEXT NOT NULL
                );
            """)

    @contextmanager
    def database(self, *, write=False):
        try:
            with closing(sqlite3.connect(self.path, timeout=10)) as db, db:
                db.row_factory = sqlite3.Row
                if write:
                    db.execute("BEGIN IMMEDIATE")
                yield db
        except sqlite3.Error as error:
            raise HTTPException(503, "无法读写本地工作区数据库。") from error

    def read(self):
        with self.database() as db:
            row = db.execute("SELECT * FROM workspace WHERE id=1").fetchone()
        return {"databaseId": row["database_id"], "version": row["version"],
                "revisions": json.loads(row["revisions"]) if row["revisions"] else None,
                "workPlan": json.loads(row["work_plan"]) if row["work_plan"] else None}

    def verify_files(self, *bundles):
        for digest in {ref for bundle in bundles if bundle for ref in bundle.files.values()}:
            if not (self.models / f"{digest}.glb").is_file():
                raise HTTPException(409, "场景引用的模型文件尚未保存。")

    def update(self, db, version, fields, values):
        cursor = db.execute(f"UPDATE workspace SET {fields}, version=version+1 WHERE id=1 AND version=?",
                            (*values, version))
        if cursor.rowcount != 1:
            raise HTTPException(409, "工作区已在其他页面更新，请刷新后再保存。")
        return version + 1

    def save_plan(self, body: DraftPlan):
        plan = [step.model_dump() for step in body.workPlan]
        with self.database(write=True) as db:
            version = self.update(db, body.version, "work_plan=?", (encode(plan),))
        return {"version": version}

    def publish(self, body: Publish):
        self.verify_files(body.active, body.baseline)
        next_revision = max(body.active.document.sceneRevision, body.baseline.document.sceneRevision) + 1
        if next_revision > 2**53 - 1:
            raise HTTPException(422, "场景修订号已超出支持范围。")
        next_active = body.active.model_dump()
        next_active["document"]["sceneRevision"] = next_revision
        revisions = {"active": next_active, "previous": body.baseline.model_dump(),
                     "defaultLayoutVersion": body.defaultLayoutVersion}
        with self.database(write=True) as db:
            version = self.update(db, body.version, "revisions=?, work_plan=NULL", (encode(revisions),))
        return {"version": version, "sceneRevision": next_revision}

    def import_legacy(self, body: LegacyWorkspace):
        revisions = body.revisions
        if revisions is None and body.workPlan is None:
            raise HTTPException(422, "迁移内容为空。")
        if revisions:
            self.verify_files(revisions.active, revisions.previous)
        # Store the original metadata even if another browser already populated the workspace.
        data = body.model_dump(exclude={"origin"}, exclude_unset=True)
        payload = encode(data)
        fingerprint = sha256(payload.encode()).hexdigest()
        with self.database(write=True) as db:
            row = db.execute("SELECT revisions,work_plan FROM workspace WHERE id=1").fetchone()
            inserted = db.execute("INSERT OR IGNORE INTO workspace_imports(fingerprint,origin,payload) VALUES(?,?,?)",
                                  (fingerprint, body.origin, payload)).rowcount
            if not inserted:
                return {"id": fingerprint, "status": "alreadyImported"}
            scenes = encode(data["revisions"]) if revisions else None
            plan = encode(body.workPlan) if body.workPlan is not None else None
            # A NULL draft after a publication is intentional. Never resurrect it on a late import.
            apply_scenes = row["revisions"] is None and scenes is not None
            apply_plan = row["revisions"] is None and row["work_plan"] is None and plan is not None
            if apply_scenes or apply_plan:
                db.execute("UPDATE workspace SET revisions=?,work_plan=?,version=version+1 WHERE id=1",
                           (scenes if apply_scenes else row["revisions"], plan if apply_plan else row["work_plan"]))
            conflict = ((scenes is not None and not apply_scenes and scenes != row["revisions"]) or
                        (plan is not None and not apply_plan and plan != row["work_plan"]))
        return {"id": fingerprint, "status": "archived" if conflict else "imported"}


def workspace_router(store: WorkspaceStore):
    router = APIRouter(prefix="/api/v1/workspace", dependencies=[Depends(require_local)])

    @router.get("")
    def read_workspace(response: Response):
        response.headers["Cache-Control"] = "no-store"
        return store.read()

    router.add_api_route("/work-plan", store.save_plan, methods=["PUT"])
    router.add_api_route("/publish", store.publish, methods=["POST"])
    router.add_api_route("/import", store.import_legacy, methods=["POST"])

    @router.get("/models/{digest}")
    def read_model(digest: Digest):
        path = store.models / f"{digest}.glb"
        if not path.is_file():
            raise HTTPException(404, "工作区模型文件不存在。")
        return FileResponse(path, media_type="model/gltf-binary")

    @router.put("/models/{digest}", status_code=204)
    async def write_model(digest: Digest, request: Request):
        size = 0
        checksum = sha256()
        temp = None
        try:
            with NamedTemporaryFile(dir=store.models, suffix=".part", delete=False) as stream:
                temp = Path(stream.name)
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > MAX_MODEL_BYTES:
                        raise HTTPException(413, "单个模型超过 256 MiB。")
                    checksum.update(chunk)
                    await run_in_threadpool(stream.write, chunk)
                if size == 0 or checksum.hexdigest() != digest:
                    raise HTTPException(422, "模型内容与 SHA-256 不符。")
                await run_in_threadpool(stream.flush)
                await run_in_threadpool(os.fsync, stream.fileno())
            path = store.models / f"{digest}.glb"
            # A second browser may upload the same immutable file while it is open for rendering.
            if not path.is_file():
                try:
                    os.rename(temp, path)
                except FileExistsError:
                    pass
        except OSError as error:
            raise HTTPException(503, "无法写入本地模型目录。") from error
        finally:
            if temp is not None:
                temp.unlink(missing_ok=True)
        return Response(status_code=204)

    return router
