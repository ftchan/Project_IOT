import asyncio
import os
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from .assistant_history import history_router
from .cycle_history import history_router as cycle_history_router
from .local_access import require_local
from .operation import (
    PROCESS, AbbObservation, BlueprintRunRequest, BlueprintSaveRequest, ConveyorDirectionRequest,
    IoDebugRequest, IoOverride, IoPoint, PlanRequest, PlcObservation, Workcell,
)
from .operation_archive import OperationArchive
from .operation_assistant import assistant_router
from .operation_queries import StageEdge, operation_router, record_stage_edge
from .speech_api import router as speech_router
from .speech_replies import router as reply_router
from .speech_synthesis import router as synthesis_router
from .vision_api import router as vision_router
from .vision_comparison import router as vision_comparison_router
from .vision_camera import router as camera_router
from .vision_profiles import recipe
from .workspace import WorkspaceStore, workspace_router

ROOT = Path(__file__).resolve().parents[1]
LINE = PROCESS["line"]
recipe()  # Validate and freeze the configured U6 limits before accepting captures.
app = FastAPI(title="PCB 数字孪生工作站", version="0.2.0")
app.include_router(vision_router)
app.include_router(vision_comparison_router)
app.include_router(camera_router)
app.include_router(speech_router)
app.include_router(reply_router)
app.include_router(synthesis_router)
archive = OperationArchive(os.environ.get("IOT_OPERATION_DB", ROOT / "var/operations.sqlite3"))
workcell = Workcell(os.environ.get("IOT_WORKCELL_MODE", ROOT / "var/workcell-mode.json"), archive)
app.state.workcell = workcell
app.include_router(operation_router(archive, workcell))
app.include_router(assistant_router(archive, workcell))
app.include_router(history_router(archive))
app.include_router(cycle_history_router(archive))
app.include_router(workspace_router(WorkspaceStore(
    os.environ.get("IOT_WORKSPACE_DB", ROOT / "var/workspace.sqlite3"),
    os.environ.get("IOT_WORKSPACE_MODELS", ROOT / "var/workspace-models"),
)))


@app.get("/api/health")
async def health():
    return {"status": "ok", "source": "live"}


@app.get(f"/api/v1/lines/{LINE}/snapshot")
async def snapshot():
    return JSONResponse(workcell.snapshot())


@app.get(f"/api/v1/lines/{LINE}/operation-mode")
async def operation_mode():
    return workcell.status()


@app.put(f"/api/v1/lines/{LINE}/operation-mode", dependencies=[Depends(require_local)])
def apply_work_plan(body: PlanRequest):
    try:
        return workcell.apply_plan(body)
    except OSError as error:
        raise HTTPException(503, "无法保存 PLC 点位绑定。") from error


@app.post(f"/api/v1/lines/{LINE}/io-points", status_code=204, dependencies=[Depends(require_local)])
def add_io_point(body: IoPoint):
    try:
        workcell.add_io_point(body)
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
    except OSError as error:
        raise HTTPException(503, "无法保存 IO 点。") from error


@app.put(f"/api/v1/lines/{LINE}/io-debug", status_code=204, dependencies=[Depends(require_local)])
async def set_io_debug(body: IoDebugRequest):
    workcell.set_io_debug(body.enabled)


@app.put(f"/api/v1/lines/{LINE}/conveyor-directions", status_code=204,
         dependencies=[Depends(require_local)])
def set_conveyor_directions(body: ConveyorDirectionRequest):
    try:
        workcell.set_conveyor_directions(body)
    except OSError as error:
        raise HTTPException(503, "无法保存传送带方向设置。") from error


@app.put(f"/api/v1/lines/{LINE}/blueprint", dependencies=[Depends(require_local)])
def save_blueprint(body: BlueprintSaveRequest):
    try:
        return workcell.save_blueprint(body)
    except OSError as error:
        raise HTTPException(503, "无法保存作业蓝图。") from error


@app.put(f"/api/v1/lines/{LINE}/blueprint/run", dependencies=[Depends(require_local)])
def control_blueprint_run(body: BlueprintRunRequest):
    try:
        return workcell.control_blueprint_run(body)
    except ValueError as error:
        raise HTTPException(409, str(error)) from error


@app.put(f"/api/v1/lines/{LINE}/io-points/{{address}}/override", status_code=204,
         dependencies=[Depends(require_local)])
async def set_io_override(address: str, body: IoOverride):
    try:
        workcell.set_io_override(address, body.value)
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
    except KeyError as error:
        raise HTTPException(404, "该 IO 点已删除。") from error


@app.delete(f"/api/v1/lines/{LINE}/io-points/{{address}}", status_code=204,
            dependencies=[Depends(require_local)])
def remove_io_point(address: str):
    try:
        workcell.remove_io_point(address)
    except OSError as error:
        raise HTTPException(503, "无法移除 IO 点。") from error


@app.post(f"/api/v1/lines/{LINE}/live/plc", status_code=204, dependencies=[Depends(require_local)])
def observe_plc(body: PlcObservation):
    workcell.observe("plc", body)


@app.post(f"/api/v1/lines/{LINE}/live/abb", status_code=204, dependencies=[Depends(require_local)])
def observe_abb(body: AbbObservation):
    workcell.observe("abb", body)


@app.post(f"/api/v1/lines/{LINE}/live/stage-events", status_code=204, dependencies=[Depends(require_local)])
def receive_stage_edge(body: StageEdge):
    record_stage_edge(archive, body)


@app.websocket(f"/ws/v1/lines/{LINE}")
async def stream(websocket: WebSocket):
    await websocket.accept()
    try:
        while True:
            await websocket.send_json(workcell.snapshot())
            await asyncio.sleep(1 / PROCESS["sampleHz"])
    except (WebSocketDisconnect, RuntimeError):
        return


app.mount("/models", StaticFiles(directory=ROOT / "models"), name="models")
app.mount("/samples", StaticFiles(directory=ROOT / "public/samples"), name="samples")
if (ROOT / "dist/index.html").exists():
    app.mount("/", StaticFiles(directory=ROOT / "dist", html=True), name="app")
