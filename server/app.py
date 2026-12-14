import asyncio
from contextlib import asynccontextmanager
import logging
import os
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from .abb_collector import AbbCollectorManager, abb_router
from .assistant_history import history_router
from .assistant_link import DisplayOnly, router as link_router
from .cycle_history import history_router as cycle_history_router
from .local_access import require_local
from .operation import (
    PROCESS, AbbObservation, BlueprintRunRequest, BlueprintSaveRequest, ConveyorDirectionRequest,
    IoDebugRequest, IoOverride, IoPoint, ManualIoOverride, PlanRequest, PlcObservation, Workcell,
    production_run_header,
)
from .operation_archive import OperationArchive
from .operation_assistant import assistant_router
from .operation_queries import operation_router
from .plc_collector import PlcCollectorManager, plc_router
from .speech_api import router as speech_router
from .speech_replies import router as reply_router
from .speech_synthesis import router as synthesis_router
from .vision_api import announce_simulated_capture, router as vision_router
from .annotation_api import close_previews, router as annotation_router
from .defect_api import router as defect_router
from .production_review import review_router
from .process_knowledge import router as knowledge_router
from .lab_profiles import router as profiles_router
from .vision_comparison import router as vision_comparison_router
from .vision_camera import router as camera_router
from .vision_profiles import recipe
from .workspace import SHARED_SCENE, WorkspaceStore, workspace_router
from .workstation_defaults import install_workstation_defaults

ROOT = Path(__file__).resolve().parents[1]
LINE = PROCESS["line"]
recipe()  # Validate and freeze the configured U6 limits before accepting captures.
install_workstation_defaults(ROOT)
archive = OperationArchive(os.environ.get("IOT_OPERATION_DB", ROOT / "var/operations.sqlite3"))
workcell = Workcell(os.environ.get("IOT_WORKCELL_MODE", ROOT / "var/workcell-mode.json"), archive)
abb_collector = AbbCollectorManager(workcell, os.environ.get("IOT_ABB_COLLECTOR_CONFIG", ROOT / "var/abb-collector.json"))
plc_collector = PlcCollectorManager(workcell, os.environ.get("IOT_PLC_COLLECTOR_CONFIG", ROOT / "var/plc-collector.json"))

async def process_simulated_inspections(stop):
    async def announce(job):
        try:
            await asyncio.to_thread(announce_simulated_capture, workcell, job)
        except (OSError, ValueError):
            logging.getLogger(__name__).exception("Could not inspect the simulation sample")

    async with asyncio.TaskGroup() as tasks:
        while not stop.is_set():
            for job in workcell.take_simulated_inspections():
                workcell.request_simulation_photo(job)
            for job in workcell.expire_simulation_photos():
                tasks.create_task(announce(job))
            await asyncio.sleep(0.1)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    stop = asyncio.Event()
    simulated = asyncio.create_task(process_simulated_inspections(stop))
    if os.environ.get("IOT_DISABLE_ABB_COLLECTOR") != "1":
        abb_collector.start()
    if os.environ.get("IOT_DISABLE_PLC_COLLECTOR") != "1":
        plc_collector.start()
    try:
        yield
    finally:
        stop.set()
        plc_collector.stop()
        abb_collector.stop()
        await close_previews()
        await simulated
        await asyncio.to_thread(archive.close)


app = FastAPI(title="PCB 数字孪生工作站", version="0.2.0", lifespan=lifespan)
if os.getenv("IOT_ASSISTANT_LAN") == "1":
    app.add_middleware(DisplayOnly)
app.include_router(link_router)
app.include_router(vision_router)
app.include_router(annotation_router)
app.include_router(defect_router)
app.include_router(knowledge_router)
app.include_router(review_router(archive, workcell))
app.include_router(profiles_router)
app.include_router(vision_comparison_router)
app.include_router(camera_router)
app.include_router(speech_router)
app.include_router(reply_router)
app.include_router(synthesis_router)
app.state.workcell = workcell
app.state.abb_collector = abb_collector
app.state.plc_collector = plc_collector
app.include_router(abb_router(workcell, abb_collector))
app.include_router(plc_router(workcell, plc_collector))
app.include_router(operation_router(archive, workcell))
app.include_router(assistant_router(archive, workcell))
app.include_router(history_router(archive))
app.include_router(cycle_history_router(archive, workcell))
app.include_router(workspace_router(WorkspaceStore(
    os.environ.get("IOT_WORKSPACE_DB", ROOT / "var/workspace.sqlite3"),
    os.environ.get("IOT_WORKSPACE_MODELS", ROOT / "var/workspace-models"),
    shared_path=SHARED_SCENE,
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
def add_io_point(body: IoPoint, scope: Literal["live", "blueprint"] = "live"):
    try:
        workcell.add_io_point(body, scope)
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
    except OSError as error:
        raise HTTPException(503, "无法保存 IO 点。") from error


@app.put(f"/api/v1/lines/{LINE}/io-debug", status_code=204, dependencies=[Depends(require_local)])
def set_io_debug(body: IoDebugRequest):
    try:
        changed = workcell.set_io_debug(body.enabled)
    except OSError as error:
        raise HTTPException(503, "无法保存 IO 调试设置。") from error
    if changed:
        plc_collector.refresh_access()
        abb_collector.refresh_access()


@app.put(f"/api/v1/lines/{LINE}/conveyor-directions", status_code=204,
         dependencies=[Depends(require_local)])
def set_conveyor_directions(body: ConveyorDirectionRequest, scope: Literal["live", "blueprint"] = "live"):
    try:
        workcell.set_conveyor_directions(body, scope)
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


@app.post(f"/api/v1/lines/{LINE}/blueprint/start-pulse", dependencies=[Depends(require_local)])
def pulse_blueprint_start():
    try:
        return workcell.pulse_simulated_start()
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
        raise HTTPException(404, "该点位不在蓝图调试点表中。") from error


@app.put(f"/api/v1/lines/{LINE}/manual-io/{{address}}/override", status_code=204,
         dependencies=[Depends(require_local)])
def set_manual_io_override(address: str, body: ManualIoOverride):
    try:
        workcell.set_manual_io_override(address, body.value)
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
    except KeyError as error:
        raise HTTPException(404, "该点位没有手动调试接口。") from error


@app.delete(f"/api/v1/lines/{LINE}/io-points/{{address}}", status_code=204,
            dependencies=[Depends(require_local)])
def remove_io_point(address: str, scope: Literal["live", "blueprint"] = "live"):
    try:
        workcell.remove_io_point(address, scope)
    except OSError as error:
        raise HTTPException(503, "无法移除 IO 点。") from error


@app.get(f"/api/v1/lines/{LINE}/live/access", dependencies=[Depends(require_local)])
def live_access():
    return workcell.live_access()


@app.post(f"/api/v1/lines/{LINE}/live/plc", status_code=204, dependencies=[Depends(require_local)])
def observe_plc(body: PlcObservation, response: Response, access: str | None = None):
    accepted, run = workcell.observe_with_production_run("plc", body, access=access)
    if not accepted:
        raise HTTPException(409, "实时接入已暂停或采集会话已切换。")
    if run:
        response.headers[production_run_header] = run


@app.post(f"/api/v1/lines/{LINE}/live/abb", status_code=204, dependencies=[Depends(require_local)])
def observe_abb(body: AbbObservation, access: str | None = None):
    if not workcell.observe("abb", body, access=access):
        raise HTTPException(409, "实时接入已暂停或采集会话已切换。")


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
