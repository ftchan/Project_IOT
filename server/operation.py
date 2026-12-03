"""Live PLC and robot observations and I/O bindings for the monitor."""

from contextlib import contextmanager
from copy import deepcopy
from collections import deque
from dataclasses import dataclass
import json
import logging
import os
from pathlib import Path
import re
from sqlite3 import Error as ArchiveError
from tempfile import NamedTemporaryFile
from threading import Lock
import time
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, StrictBool, StrictInt, field_validator, model_validator
from .workcell_io import POINTS, ROBOT_ENDS, ROBOT_STATE_SIGNAL, ROBOT_STATES, manual_debug_point, robot_state_from_signals
from .workcell_stages import infer_stage, stage_points

PROCESS = json.loads((Path(__file__).resolve().parents[1] / "shared/process.json").read_text(encoding="utf-8"))
stages = {step["id"]: index for index, step in enumerate(PROCESS["steps"])}
io_actions = {action["id"] for action in PROCESS["ioActions"]}
conveyor_arrival = PROCESS["conveyorArrival"]
vision_signals = PROCESS["visionSignals"]
start_signal = PROCESS["startSignal"]
stop_signal = PROCESS["stopSignal"]
stop_active_level = PROCESS["stopActiveLevel"]
production_run_header = "X-Production-Run"
wait_for_simulated_start = f"等待模拟 PLC {start_signal} 启动信号"
vision_route = "abb_route_after_inspection"
post_inspection_steps = {
    "uv_convey_and_cure", "uv_convey_to_infrared", "gantry_pick_pcb", "gantry_place_finished",
}
plc_action_stages = {
    "infeed-belt": "infeed", "infeed-sensor": "infeed",
    "robot-gripper": "dispense", "dispense-needle": "dispense",
    "camera-light": "inspect",
    "uv-belt": "cure", "uv-lamp": "cure", "uv-sensor": "cure",
    "gantry-x": "gantry", "gantry-y": "gantry", "gantry-gripper": "gantry",
}
system_points = {"I0.0", "I0.1", start_signal, stop_signal, "I0.4", *(f"M0.{bit}" for bit in range(8))}
address_pattern = re.compile(r"[IQ]\d{1,5}\.[0-7]")
plc_signal_pattern = re.compile(r"[IQMV]\d{1,5}\.[0-7]")
plc_register_pattern = re.compile(r"[MV][BWD]\d{1,5}")
robot_signal_pattern = re.compile(r"D[IO]\d{1,3}_\d{1,2}")
robot_io_points = json.loads((Path(__file__).resolve().parents[1] / "shared/robot-io-map.json").read_text(encoding="utf-8"))
robot_io_aliases = {point["alias"]: point["address"] for point in robot_io_points if "alias" in point}
sample_timeout = 2.5
Signal = StrictBool | Annotated[StrictInt, Field(ge=0, le=1)]
ConveyorDirection = Literal["forward", "reverse"]


def normalize_address(value):
    if "." in value and value[0] in ("I", "Q", "M", "V"):
        byte, bit = value[1:].split(".")
        return f"{value[0]}{int(byte)}.{bit}"
    return value


class Mapping(BaseModel):
    model_config = ConfigDict(extra="forbid")

    stage: str
    input: str = Field(pattern=r"^(?:[IM]\d{1,5}\.[0-7])?$")
    output: str = Field(pattern=r"^(?:Q\d{1,5}\.[0-7]|DO\d{1,3}_\d{1,2})?$")

    @field_validator("stage")
    @classmethod
    def known_stage(cls, value):
        if value not in stages:
            raise ValueError("工序未在蓝图中定义")
        return value


class PlanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode: Literal["live"] = "live"
    plan: list[Mapping] = Field(default_factory=list, max_length=len(stages))


class IoPoint(BaseModel):
    model_config = ConfigDict(extra="forbid")

    address: str = Field(pattern=r"^(?:[IQMV]\d{1,5}\.[0-7]|D[IO]\d{1,3}_\d{1,2})$")
    action: str

    @field_validator("address")
    @classmethod
    def canonical_address(cls, value):
        address = normalize_address(value)
        if address.startswith("V") and address not in POINTS:
            raise ValueError("V 区点位需在现场作业点表中定义")
        return address

    @field_validator("action")
    @classmethod
    def known_action(cls, value):
        if value not in io_actions:
            raise ValueError("全景动作无效")
        return value


class IoOverride(BaseModel):
    model_config = ConfigDict(extra="forbid")

    value: StrictBool | None


class ManualIoOverride(BaseModel):
    model_config = ConfigDict(extra="forbid")

    value: StrictBool | StrictInt | Annotated[float, Field(strict=True, allow_inf_nan=False)] | None


class IoDebugRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: StrictBool


class MonitorJobRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["start", "stop"]
    cycleId: str | None = Field(default=None, max_length=80)


class ConveyorDirections(BaseModel):
    model_config = ConfigDict(extra="forbid")

    infeed: ConveyorDirection = "forward"
    uv: ConveyorDirection = "forward"


class ConveyorDirectionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    infeed: ConveyorDirection | None = None
    uv: ConveyorDirection | None = None


class BlueprintStepModel(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=64)
    blockId: str | None = Field(default=None, max_length=120)
    kind: str = Field(min_length=1, max_length=64)
    label: str = Field(min_length=1, max_length=160)
    stage: str | None = Field(default=None, max_length=64)
    duration: FiniteFloat = Field(default=1.0, ge=0.1, le=120.0)
    active: StrictBool | None = None
    address: str | None = Field(default=None, max_length=32)
    inputAddress: str | None = Field(default=None, max_length=32)
    outputAddress: str | None = Field(default=None, max_length=32)
    feedbackAddresses: list[Annotated[str, Field(max_length=32)]] | None = Field(default=None, max_length=12)
    inspectionMode: Literal["ok", "ng", "io"] | None = None
    target: str | None = Field(default=None, max_length=64)

    @field_validator("label")
    @classmethod
    def update_robot_label(cls, label):
        return re.sub(r"(?<![a-z0-9])ABB(?![a-z0-9])\s*", "机器人", label, flags=re.IGNORECASE)

    @model_validator(mode="after")
    def update_conveyor_arrival(self):
        if self.kind in ("infeed_to_infrared", "set_infeed_sensor") and self.inputAddress in (None, "M4.7"):
            self.inputAddress = conveyor_arrival["infeed"]
        if self.kind in ("uv_convey_to_infrared", "set_uv_sensor") and self.inputAddress in (None, "M4.4"):
            self.inputAddress = conveyor_arrival["uv"]
        if self.kind == "automatic_ready":
            self.inputAddress = start_signal
            self.outputAddress = "M0.2"
        elif self.kind == "set_gantry_x" and self.outputAddress == "Q0.0":
            self.outputAddress = None
            self.feedbackAddresses = ["VD702"]
        elif self.kind == "set_gantry_y" and self.outputAddress == "Q0.1":
            self.outputAddress = None
            self.feedbackAddresses = ["VD802"]
        if self.kind in PROCESS["blueprintFeedback"]:
            self.feedbackAddresses = PROCESS["blueprintFeedback"][self.kind]
        return self


class BlueprintProgramModel(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: Literal[1] = 1
    loop: StrictBool = False
    steps: list[BlueprintStepModel] = Field(default_factory=list, max_length=250)
    workspace: dict | None = None
    updatedAt: StrictInt | None = None


class BlueprintSaveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    blueprint: BlueprintProgramModel
    plan: list[Mapping] | None = Field(default=None, max_length=len(stages))


class BlueprintRunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["start", "pause", "resume", "stop", "reset"]
    loop: StrictBool | None = None
    speed: FiniteFloat | None = Field(default=None, ge=0.25, le=4.0)


class WorkcellSettings(PlanRequest):
    ioPoints: list[IoPoint] = Field(default_factory=list, max_length=len(io_actions))
    blueprintIoPoints: list[IoPoint] = Field(default_factory=list, max_length=len(io_actions))
    conveyorDirections: ConveyorDirections = Field(default_factory=ConveyorDirections)
    blueprintDirections: ConveyorDirections = Field(default_factory=ConveyorDirections)
    blueprint: BlueprintProgramModel | None = None
    liveBlueprint: BlueprintProgramModel | None = None
    ioDebugEnabled: StrictBool = False


def upgrade_simulation_blueprint(program):
    if not program:
        return program
    steps = program["steps"]
    workspace = program.get("workspace") or {}
    serialized = workspace.get("blocks")
    roots = serialized.get("blocks") if isinstance(serialized, dict) else None
    root = roots[0] if isinstance(roots, list) and len(roots) == 1 else None
    next_link = root.get("next") if isinstance(root, dict) else None
    first_block = next_link.get("block") if isinstance(next_link, dict) else None
    standard_ids = ("step-infeed", "step-dispense", "step-inspect", "step-uv-place",
                    "step-uv-cure", "step-uv-sensor", "step-gantry-pick", "step-gantry-drop")
    add_ready = (isinstance(first_block, dict) and first_block.get("id") == standard_ids[0] and
                 root.get("type") == "workcell_start" and tuple(step.get("blockId") for step in steps) == standard_ids)
    single_board = False
    if isinstance(first_block, dict) and root.get("type") == "workcell_start":
        expected_ids = (PROCESS["blueprintAutoReady"]["blockId"], *standard_ids)
        standard_ready = (first_block.get("id") == expected_ids[0] and isinstance(first_block.get("next"), dict)
                          and tuple(step.get("blockId") for step in steps) == expected_ids)
        if add_ready or standard_ready:
            route = next((step for step in steps if step.get("blockId") == "step-uv-place"), {})
            single_board = route.get("kind") in ("abb_place_to_uv", vision_route) and route.get("inspectionMode") in (None, "ok")
    legacy_route = any(step["kind"] == "abb_place_to_uv" for step in steps)
    old_route_labels = ("质检分流 · OK 上 UV / NG 进废料盒", "质检分流 · OK 直送 UV 灯下 / NG 进废料盒",
                        "质检分流 · OK 直送 UV 灯下 / NG 放到废料区台面")
    old_cure_label = "UV 传送带送至固化灯下光固化"
    old_uv_steps = any(
        (step["kind"] == vision_route and step["label"] in old_route_labels) or
        (step["kind"] == "uv_convey_and_cure" and step["label"] == old_cure_label)
        for step in steps
    )
    if not add_ready and not legacy_route and not old_uv_steps and not single_board:
        return program
    program = deepcopy(program)
    feedback = PROCESS["blueprintFeedback"]
    uv = PROCESS["blueprintUv"]
    for step in program["steps"]:
        if step["kind"] == "abb_place_to_uv":
            step.update(kind=vision_route, label=uv["routeLabel"], inspectionMode="ok")
            if step.get("duration") == 3.4:
                step["duration"] = uv["routeDuration"]
        elif step["kind"] == vision_route and step["label"] in old_route_labels:
            step["label"] = uv["routeLabel"]
            if step.get("duration") in (3.4, uv["routeDuration"]):
                step["duration"] = uv["rejectDuration"] if step.get("inspectionMode") == "ng" else uv["routeDuration"]
        elif step["kind"] == "uv_convey_and_cure" and step["label"] == old_cure_label:
            step["label"] = uv["cureLabel"]
            step["duration"] = max(1.0, round(step["duration"] - 1.6, 3))
            step["feedbackAddresses"] = [point for point in step.get("feedbackAddresses") or ()
                                         if point not in ("Q8.7", "M12.1")]
        elif step["kind"] == "abb_inspect_camera":
            step["inputAddress"] = step.get("inputAddress") or "M10.7"
            step["label"] = "机器人送板到相机补光拍照"
        if step["kind"] in feedback:
            step["feedbackAddresses"] = list(dict.fromkeys(
                (step.get("feedbackAddresses") or []) + feedback[step["kind"]]
            ))[:12]
        if step["kind"] == "abb_pick_and_dispense" and step.get("outputAddress") in (None, "Q1.6"):
            step["outputAddress"] = "DO10_3"

    def upgrade_blocks(value):
        if isinstance(value, dict):
            if value.get("type") == "step_abb_place_to_uv":
                value["type"] = "step_abb_route_after_inspection"
                value.setdefault("fields", {}).setdefault("RESULT", "ok")
            if value.get("type") == "step_abb_pick_and_dispense":
                fields = value.setdefault("fields", {})
                if fields.get("OUT") in (None, "Q1.6"):
                    fields["OUT"] = "DO10_3"
            for child in value.values():
                upgrade_blocks(child)
        elif isinstance(value, list):
            for child in value:
                upgrade_blocks(child)

    if legacy_route:
        upgrade_blocks(program.get("workspace"))
    if add_ready:
        ready = PROCESS["blueprintAutoReady"]
        root = program["workspace"]["blocks"]["blocks"][0]
        root["next"] = {"block": {"type": "step_automatic_ready", "id": ready["blockId"], "next": root["next"]}}
        program["steps"].insert(0, {**ready, "id": ready["blockId"], "kind": "automatic_ready", "stage": "infeed",
                                    "feedbackAddresses": feedback["automatic_ready"]})
    if single_board:
        root = program["workspace"]["blocks"]["blocks"][0]
        ready = root["next"]["block"]
        board_start = ready["next"]
        link = board_start
        ng_blocks = []
        for block_id in standard_ids[:4]:
            block = link.get("block", {})
            if not isinstance(block, dict) or block.get("id") != block_id or not isinstance(block.get("next"), dict):
                return program
            ng_blocks.append({**block, "id": block_id + "-ng"})
            link = block["next"]
        ng_blocks[-1]["fields"] = {**ng_blocks[-1].get("fields", {}), "RESULT": "ng"}
        for block in reversed(ng_blocks):
            board_start = {"block": {**block, "next": board_start}}
        ready["next"] = board_start
        ng_steps = [{**step, "id": step["blockId"] + "-ng", "blockId": step["blockId"] + "-ng"}
                    for step in program["steps"][1:5]]
        ng_steps[-1]["inspectionMode"] = "ng"
        if ng_steps[-1].get("duration") == uv["routeDuration"]:
            ng_steps[-1]["duration"] = uv["rejectDuration"]
        program["steps"][1:1] = ng_steps
    return program


def add_vision_simulation_points(points):
    points = list(points)
    actions = {point.action for point in points}
    addresses = {point.address for point in points}
    for key in ("done", "ok", "ng"):
        action, address = f"vision-{key}", vision_signals[key]
        if action not in actions and address not in addresses:
            points.append(IoPoint(address=address, action=action))
    return points


class PlcObservation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    io: dict[str, Signal] = Field(min_length=1, max_length=512)
    registers: dict[str, StrictInt | Annotated[float, Field(strict=True, allow_inf_nan=False)]] = Field(
        default_factory=dict, max_length=128,
    )
    running: StrictBool
    cycleId: str = Field(default="", max_length=80)
    stage: str | None = None
    elapsed: FiniteFloat = Field(default=0, ge=0)

    @field_validator("cycleId")
    @classmethod
    def trim_cycle_id(cls, value):
        return value.strip()

    @field_validator("io")
    @classmethod
    def valid_addresses(cls, values):
        result = {}
        for address, value in values.items():
            if not plc_signal_pattern.fullmatch(address):
                raise ValueError("PLC 地址需为 I/Q/M/V 位地址")
            key = normalize_address(address)
            if key in result and result[key] != value:
                raise ValueError("同一 PLC 地址上报了不同读数")
            result[key] = value
        return result

    @field_validator("registers")
    @classmethod
    def valid_registers(cls, values):
        if any(not plc_register_pattern.fullmatch(address) for address in values):
            raise ValueError("PLC 寄存器地址需为 MB/MW/MD/VB/VW/VD")
        return values

    @model_validator(mode="after")
    def validate_cycle(self):
        if self.stage is not None and self.stage not in stages:
            raise ValueError("PLC 工序无效")
        if self.running and (not self.cycleId.strip() or self.stage is None):
            raise ValueError("PLC 作业中须提供工件编号和当前工序")
        return self


class AbbSignal(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=120)
    type: Literal["DI", "DO", "GI", "GO", "AI", "AO"] = "DI"
    value: StrictInt | FiniteFloat
    category: str = Field(default="", max_length=80)


def robot_io_from_signals(signals, explicit=None):
    bits = dict(explicit or {})
    for signal in signals:
        name = signal.name.strip().upper()
        if robot_signal_pattern.fullmatch(name) and name.startswith(signal.type) and len(bits) < 128:
            bits.setdefault(name, int(bool(signal.value)))
    for signal in signals:
        address = robot_io_aliases.get(signal.name.strip().lower())
        if address and address.startswith(signal.type) and signal.type in ("DI", "DO") and len(bits) < 128:
            bits.setdefault(address, int(bool(signal.value)))
    return bits


class AbbProgramSource(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task: str = Field(default="T_ROB1", max_length=64)
    module: str = Field(min_length=1, max_length=120)
    routine: str = Field(default="", max_length=120)
    revision: str = Field(min_length=1, max_length=64)
    lines: list[str] = Field(default_factory=list, max_length=20000)


class AbbObservation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    running: StrictBool
    joints: list[FiniteFloat] = Field(min_length=6, max_length=6)
    tcpM: list[FiniteFloat] = Field(min_length=3, max_length=3)
    tcpValid: StrictBool | None = None
    io: dict[str, Signal] | None = Field(default=None, max_length=128)
    signals: list[AbbSignal] | None = Field(default=None, max_length=512)
    goShuchu: Annotated[StrictInt, Field(ge=0, le=6)] | None = None
    opMode: str | None = Field(default=None, max_length=32)
    ctrlState: str | None = Field(default=None, max_length=32)
    execState: str | None = Field(default=None, max_length=32)
    speedRatio: Annotated[int, Field(ge=0, le=100)] | None = None
    mechUnit: str | None = Field(default=None, max_length=64)
    tool: str | None = Field(default=None, max_length=64)
    task: str | None = Field(default=None, max_length=64)
    module: str | None = Field(default=None, max_length=120)
    routine: str | None = Field(default=None, max_length=120)
    program: str = Field(default="", max_length=160)
    opening: FiniteFloat | None = Field(default=None, ge=0, le=1)
    loads: list[FiniteFloat] | None = Field(default=None, min_length=6, max_length=6)
    line: int | None = Field(default=None, ge=1)
    statement: str | None = Field(default=None, max_length=600)
    programRevision: str | None = Field(default=None, max_length=64)

    @field_validator("io")
    @classmethod
    def valid_robot_io(cls, values):
        if values is None:
            return None
        result = {}
        for address, value in values.items():
            if not robot_signal_pattern.fullmatch(address):
                raise ValueError("机器人 I/O 地址需为 DI/DO 位地址（如 DI10_4、DO10_3）")
            result[address] = value
        return result

    @model_validator(mode="after")
    def fill_robot_io_aliases(self):
        if self.signals:
            self.io = robot_io_from_signals(self.signals, self.io) or None
            if self.goShuchu is None:
                self.goShuchu = robot_state_from_signals(self.signals)
        return self


def device_state(observation, now):
    if observation is None:
        return "waiting"
    return "online" if now - observation[1] <= sample_timeout else "stale"


def emergency_stop(io):
    return io.get("I0.0") == PROCESS["emergencyStopActiveLevel"]


@dataclass
class MonitorJob:
    cycleId: str
    started_at: float
    started_at_ms: int
    stage: str
    ended_at_ms: int | None = None
    duration: float | None = None

    @property
    def running(self):
        return self.ended_at_ms is None

    def status(self):
        return {"cycleId": self.cycleId, "running": self.running, "startedAtMs": self.started_at_ms,
                "endedAtMs": self.ended_at_ms, "duration": self.duration, "stage": self.stage}


class Workcell:
    def __init__(self, config_path, archive=None):
        self.path = Path(config_path)
        self.lock = Lock()
        self.archive = archive
        self._archive_failed = False
        self.plc = self.abb = None
        self.last_packet_ms = {}
        self.interruptions = {}
        self.inspection_token = None
        self.live_capture_id = None
        self._camera_visit = None
        self._quality_events = {}
        self._simulated_inspections = deque(maxlen=32)
        self.sequence = 0
        self._live_access_token = uuid4().hex
        self._live_start_level = None
        self._live_start_latched = False
        self._live_stopped = False
        self._robot_level = None
        self._robot_level_at = 0.0
        self._live_end = None
        self._manual_started_at = None
        self._manual_source_id = None
        self._auto_started_at = None
        self._auto_cycle_id = None
        self._auto_source_id = None
        self._auto_source_stage = None
        self.manual_overrides = {}
        self._production_run = None
        self._production_started_ms = None
        self._production_archiving = False
        self._monitor_job: MonitorJob | None = None
        self.overrides = {}
        self.blueprint_run_state = "idle"
        self.blueprint_run_id = 0
        self.blueprint_started_at = 0.0
        self.blueprint_vision_decisions = {}
        self.blueprint_captured_steps = set()
        self.blueprint_waiting_for = None
        self.blueprint_elapsed = 0.0
        self.blueprint_loop = False
        self.blueprint_speed = 1.0
        # Real PLC signal-driven blueprint execution state (used when io_debug_enabled is False)
        self.plc_bp_state = "idle"
        self.plc_bp_run_id = 0
        self.plc_bp_step_index = 0
        self.plc_bp_step_started_at = 0.0
        self.plc_bp_step_elapsed = 0.0
        self.plc_bp_waiting_for = None
        self.plc_bp_triggered_by = None
        self.plc_bp_cycle_id = ""
        self.plc_last_io = {}
        self.abb_last_io = {}
        self.abb_program = None
        try:
            saved = json.loads(self.path.read_bytes())
        except FileNotFoundError:
            saved = {}
        saved.pop("qualityAnnouncement", None)
        saved.setdefault("blueprintIoPoints", [dict(point) for point in saved.get("ioPoints", [])])
        saved.setdefault("blueprintDirections", saved.get("conveyorDirections", {}))
        saved.setdefault("liveBlueprint", saved.get("blueprint"))
        saved["blueprint"] = upgrade_simulation_blueprint(saved.get("blueprint"))
        replacements = {("Q1.6", "dispense-needle"): "DO10_3", ("Q12.4", "robot-gripper"): "DO10_4"}
        for field in ("ioPoints", "blueprintIoPoints"):
            points = saved.get(field, [])
            assigned = {point["address"] for point in points}
            for point in points:
                corrected = replacements.get((point["address"], point["action"]))
                if corrected and corrected not in assigned:
                    point["address"] = corrected
        for entry in saved.get("plan", []):
            if entry["stage"] == "dispense" and entry["output"] == "Q1.6":
                entry["output"] = "DO10_3"
            if entry["stage"] == "inspect" and entry["input"] == "I1.4" and entry["output"] == "Q1.5":
                entry["input"] = "M10.7"
        # Earlier versions stored a selectable mode alongside the bindings.
        self.settings = WorkcellSettings.model_validate({**saved, "mode": "live"})
        if self.settings.blueprint:
            self.settings = self.settings.model_copy(update={
                "blueprintIoPoints": add_vision_simulation_points(self.settings.blueprintIoPoints),
            })

    def _save(self, settings):
        if settings == self.settings:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=self.path.parent, delete=False) as handle:
            staging = Path(handle.name)
            try:
                handle.write(settings.model_dump_json().encode("utf-8"))
                handle.close()
                os.replace(staging, self.path)
            finally:
                staging.unlink(missing_ok=True)
        self.settings = settings

    def apply_plan(self, request):
        with self.lock:
            if "plan" in request.model_fields_set:
                self._save(self.settings.model_copy(update={"plan": request.plan}))
            return self._status(time.monotonic())

    @property
    def io_debug_enabled(self):
        return self.settings.ioDebugEnabled

    def live_access_token(self):
        with self.lock:
            return None if self.io_debug_enabled else self._live_access_token

    def live_access(self):
        with self.lock:
            enabled = not self.io_debug_enabled
            return {
                "enabled": enabled,
                "token": self._live_access_token if enabled else None,
                "productionRun": self._current_production_run(time.monotonic()),
            }

    @contextmanager
    def production_event_access(self, run):
        with self.lock:
            yield bool(run and run == self._current_production_run(time.monotonic()))

    def add_io_point(self, point, scope="live"):
        with self.lock:
            if point.action == "workcell-start" or (scope == "blueprint" and point.address == start_signal):
                raise ValueError(f"{start_signal} 已固定为 PLC 启动信号。")
            if scope == "live" and point.address == "Q1.6" and point.action == "dispense-needle":
                raise ValueError("Q1.6 是胶筒固定夹爪。喷胶输出为机器人 DO10_3。")
            field = "blueprintIoPoints" if scope == "blueprint" else "ioPoints"
            points = getattr(self.settings, field)
            if point in points:
                return
            if any(entry.address == point.address for entry in points):
                raise ValueError("该 IO 地址已绑定全景动作。")
            if any(entry.action == point.action for entry in points):
                raise ValueError("该全景动作已绑定其他 IO 点。")
            self._save(self.settings.model_copy(update={field: [*points, point]}))

    def set_io_debug(self, enabled):
        with self.lock:
            if self.io_debug_enabled == enabled:
                return False
            self._save(self.settings.model_copy(update={"ioDebugEnabled": enabled}))
            if enabled:
                self._end_monitor_job(time.monotonic(), round(time.time() * 1000), "stopped")
            self._end_live_work()
            self._live_access_token = uuid4().hex
            self._live_start_level = None
            self._live_stopped = False
            self._robot_level = None
            self.manual_overrides.clear()
            self._live_end = None
            self.plc = self.abb = None
            self.plc_last_io = {}
            self.abb_last_io = {}
            self.abb_program = None
            self.last_packet_ms.clear()
            self.interruptions.clear()
            self.live_capture_id = None
            self.overrides.clear()
            if self.blueprint_run_state != "idle":
                self.blueprint_run_state = "idle"
                self._reset_simulation_progress(time.monotonic())
                self.blueprint_run_id += 1
            self.sequence += 1
            return True

    def reserve_quality_announcement(self, inspection_id):
        with self.lock:
            if inspection_id in self._quality_events:
                return False
            if len(self._quality_events) >= 24:
                del self._quality_events[next(iter(self._quality_events))]
            self._quality_events[inspection_id] = None
            return True

    def publish_quality_announcement(self, event):
        with self.lock:
            if event["id"] in self._quality_events:
                self._quality_events[event["id"]] = event

    def take_simulated_inspections(self):
        with self.lock:
            if self.io_debug_enabled:
                self._blueprint_current_elapsed(time.monotonic())
            captures = list(self._simulated_inspections)
            self._simulated_inspections.clear()
            return captures

    def _queue_simulated_capture(self, index, decision):
        if index not in self.blueprint_captured_steps:
            self.blueprint_captured_steps.add(index)
            self._simulated_inspections.append({
                "board": f"仿真 {self.blueprint_run_id} · {len(self.blueprint_captured_steps)}",
                "decision": decision, "capturedMs": round(time.time() * 1000),
            })

    def set_conveyor_directions(self, request, scope="live"):
        with self.lock:
            updates = {
                key: value
                for key, value in (("infeed", request.infeed), ("uv", request.uv))
                if value is not None
            }
            if updates:
                field = "blueprintDirections" if scope == "blueprint" else "conveyorDirections"
                directions = getattr(self.settings, field).model_copy(update=updates)
                self._save(self.settings.model_copy(update={field: directions}))
            return self._status(time.monotonic())

    def set_io_override(self, address, value):
        with self.lock:
            if not self.io_debug_enabled:
                raise ValueError("请先开启 IO调试。")
            if address == start_signal:
                self._set_simulated_start(value, time.monotonic())
                return
            if not any(point.address == address for point in self.settings.blueprintIoPoints):
                raise KeyError(address)
            now = time.monotonic()
            self._blueprint_current_elapsed(now)
            if value is None:
                self.overrides.pop(address, None)
            else:
                self.overrides[address] = value
            self._blueprint_current_elapsed(now)

    def set_manual_io_override(self, address, value):
        with self.lock:
            now = time.monotonic()
            self._expire_live(now)
            if address == "all" and value is None:
                self.manual_overrides.clear()
                return
            if not manual_debug_point(address):
                raise KeyError(address)
            if (self.io_debug_enabled or self.plc is None or device_state(self.plc, now) != "online" or
                    self._live_mode(self.plc[0], now) != "manual"):
                raise ValueError("请在 PLC 在线的真实手动模式下调试点位。")
            if value is None:
                self.manual_overrides.pop(address, None)
            elif plc_signal_pattern.fullmatch(address) and type(value) is not bool:
                raise ValueError("位信号需使用 0 或 1 开关。")
            elif plc_register_pattern.fullmatch(address) and type(value) is bool:
                raise ValueError("寄存器需输入数值。")
            else:
                self.manual_overrides[address] = value

    def _set_simulated_start(self, value, now):
        rising = bool(value) and not self.overrides.get(start_signal)
        if value is None:
            self.overrides.pop(start_signal, None)
        else:
            self.overrides[start_signal] = value
        if rising and self.blueprint_run_state == "waiting":
            self._reset_simulation_progress(now)
            self.blueprint_run_state = "running"

    def pulse_simulated_start(self):
        with self.lock:
            if not self.io_debug_enabled or self.blueprint_run_state != "waiting":
                raise ValueError(f"请先准备运行蓝图，再触发模拟 PLC {start_signal}。")
            now = time.monotonic()
            self._set_simulated_start(False, now)
            self._set_simulated_start(True, now)
            self._set_simulated_start(False, now)
            return self._status(now)

    def remove_io_point(self, address, scope="live"):
        with self.lock:
            if scope == "blueprint" and address == start_signal:
                return
            field = "blueprintIoPoints" if scope == "blueprint" else "ioPoints"
            points = [point for point in getattr(self.settings, field) if point.address != address]
            self._save(self.settings.model_copy(update={field: points}))
            if scope == "blueprint":
                self.overrides.pop(address, None)

    def _blueprint_total_duration(self, live=False):
        blueprint = self.settings.liveBlueprint if live else self.settings.blueprint
        if not blueprint or not blueprint.steps:
            return 0.0
        return sum(max(0.2, float(step.duration)) for step in blueprint.steps)

    def _blueprint_current_elapsed(self, now):
        total = self._blueprint_total_duration()
        if total <= 0 or self.blueprint_run_state == "idle":
            return 0.0
        if self.blueprint_run_state != "running":
            return min(total, max(0.0, self.blueprint_elapsed))
        start = self.blueprint_elapsed
        elapsed = start + max(0.0, now - self.blueprint_started_at) * self.blueprint_speed
        self.blueprint_started_at = now
        self.blueprint_waiting_for = None
        cursor = 0.0
        outputs = {}
        pending_camera = None
        camera_light = False
        steps = self.settings.blueprint.steps
        for index, step in enumerate(steps):
            if elapsed < cursor:
                break
            end = cursor + max(0.2, float(step.duration))
            if step.kind == "workcell_reset":
                outputs.clear()
                pending_camera = None
                camera_light = False
            elif step.kind == "infeed_to_infrared":
                pending_camera = None
                camera_light = False
            elif step.kind == "plc_set_output" and step.address:
                outputs[step.address] = bool(step.active)
            elif ((step.kind == "abb_inspect_camera" and elapsed >= cursor + (end - cursor) * PROCESS["blueprintCaptureProgress"])
                  or step.kind == "set_camera_light"):
                if step.kind == "set_camera_light":
                    if not step.active or camera_light:
                        camera_light = bool(step.active)
                        cursor = end
                        continue
                    camera_light = True
                pending_camera = index
                route_index = None
                for following in range(index + 1, len(steps)):
                    kind = steps[following].kind
                    if kind == vision_route:
                        route_index = following
                        break
                    if kind in ("abb_inspect_camera", "infeed_to_infrared", "workcell_reset"):
                        break
                if route_index == index + 1:
                    decision = self.blueprint_vision_decisions.get(route_index)
                    if decision is None:
                        decision = self._simulate_vision(steps[route_index].inspectionMode or "ok", outputs)
                    if decision:
                        self.blueprint_vision_decisions[route_index] = decision
                        self._queue_simulated_capture(index, decision)
                elif route_index is None:
                    self._queue_simulated_capture(index, "ok")
            elif step.kind == vision_route and start < end:
                decision = self.blueprint_vision_decisions.get(index)
                if decision is None:
                    decision = self._simulate_vision(step.inspectionMode or "ok", outputs)
                    if decision is None:
                        self.blueprint_waiting_for = "等待模拟质检完成及唯一的 OK / NG 结果"
                        self.blueprint_elapsed = cursor
                        return cursor
                    self.blueprint_vision_decisions[index] = decision
                if pending_camera is not None:
                    self._queue_simulated_capture(pending_camera, decision)
                if decision == "ng" and elapsed >= end:
                    for later in steps[index + 1:]:
                        if later.kind not in post_inspection_steps:
                            break
                        elapsed += max(0.2, float(later.duration))
            cursor = end
        if elapsed >= total:
            if self.blueprint_loop:
                self._reset_simulation_progress(now)
                self.blueprint_run_id += 1
                return 0.0
            self.blueprint_elapsed = total
            self.blueprint_run_state = "completed"
            return total
        self.blueprint_elapsed = elapsed
        return elapsed

    def _simulate_vision(self, mode, outputs):
        bindings = {point.action: point.address for point in self.settings.blueprintIoPoints}

        def read(key, default):
            address = bindings.get(f"vision-{key}", vision_signals[key])
            return self.overrides.get(address, outputs.get(address, default))

        done = read("done", mode != "io")
        passed = read("ok", mode == "ok")
        failed = read("ng", mode == "ng")
        return ("ok" if passed else "ng") if done and passed != failed else None

    def _reset_simulation_progress(self, now):
        self.blueprint_elapsed = 0.0
        self.blueprint_started_at = now
        self.blueprint_vision_decisions.clear()
        self.blueprint_captured_steps.clear()
        self.blueprint_waiting_for = None

    def _arm_simulation(self, now):
        self.blueprint_run_id += 1
        self._reset_simulation_progress(now)
        self.blueprint_run_state = "waiting"
        self.blueprint_waiting_for = wait_for_simulated_start

    def _robot_mode(self, now):
        if device_state(self.abb, now) == "online":
            mode = (self.abb[0].opMode or "").strip().upper()
            if mode == "AUTO":
                return "auto"
            if mode in ("MANR", "MANF", "MANUAL"):
                return "manual"
        return "unknown"

    def _live_mode(self, plc, now):
        if plc and plc.io.get("M0.0"):
            return "manual"
        if plc and plc.io.get("M0.1"):
            return "auto"
        return self._robot_mode(now)

    def _live_active(self, now):
        if (self.io_debug_enabled or device_state(self.plc, now) != "online" or
                self._live_stopped or self._awaiting_next_board):
            return False
        plc = self.plc[0]
        mode = self._live_mode(plc, now)
        if mode == "manual":
            return self._manual_started_at is not None
        return bool(mode == "auto" and self._live_start_latched and self._auto_cycle_id)

    @property
    def _awaiting_next_board(self):
        return bool(self._production_run and self._live_end and self._live_end["status"] in ("ok", "ng"))

    def _current_production_run(self, now):
        # A completed board can still receive its final inspection or routing receipts.
        self._expire_live(now)
        return self._production_run if self._live_active(now) or self._awaiting_next_board else None

    def _end_live_work(self):
        self._live_start_latched = False
        self._manual_started_at = None
        self._auto_started_at = None
        self._auto_cycle_id = None
        self._auto_source_stage = None
        self._production_run = None
        self._production_started_ms = None
        self.inspection_token = None
        self._clear_bound_camera_trigger()
        if self.plc_bp_state != "idle" or self.plc_bp_waiting_for:
            self._reset_plc_blueprint()
        if self._production_archiving:
            self._production_archiving = False
            try:
                self.archive.finish_visit()
            except (ArchiveError, OSError):
                self._log_archive_failure()

    def _manual_plc(self, observation, previous, now):
        io = observation.io
        halted = emergency_stop(io)
        before = previous.io if previous else {}
        started = self._manual_started_at is not None
        # A held PLC level or a newly available address is a baseline.
        rises = {address for address, value in io.items() if value and before.get(address) == 0}
        points = stage_points("manual")
        actions = {stage for stage, addresses in points.items() if rises.intersection(addresses)}
        if start_signal in rises:
            actions.add("infeed")
        stage_rises = rises - system_points
        for binding in self.settings.plan:
            if any(normalize_address(address) in stage_rises for address in (binding.input, binding.output)):
                actions.add(binding.stage)
        for point in self.settings.ioPoints:
            stage = plc_action_stages.get(point.action)
            if stage and point.address in stage_rises and (point.action, point.address) != ("dispense-needle", "Q1.6"):
                actions.add(stage)
        if self._awaiting_next_board:
            if halted:
                return observation
            if start_signal in rises or rises.intersection(points["infeed"]):
                return self._start_manual_board(observation, now, "infeed")
            if rises.intersection(points["dispense"]):
                return self._start_manual_board(observation, now, "dispense")
            return observation
        if not started and (not actions or halted):
            return observation

        if not started:
            return self._start_manual_board(observation, now, max(actions, key=stages.__getitem__))
        cycle_id, stage = previous.cycleId, previous.stage
        if actions and not halted:
            stage = max({stage, *actions}, key=stages.__getitem__)
        if not halted and device_state(self.abb, now) == "online":
            stage = ROBOT_STATES.get(self.abb[0].goShuchu, {}).get("stage") or stage
        return observation.model_copy(update={
            "running": True, "cycleId": cycle_id, "stage": stage,
            "elapsed": round(now - self._manual_started_at, 2),
        })

    def _start_manual_board(self, observation, now, stage):
        cycle_id = observation.cycleId
        previous_source = self._manual_source_id
        if cycle_id:
            self._manual_source_id = cycle_id
        if not cycle_id or cycle_id == previous_source or (self._live_end and self._live_end["cycleId"] == cycle_id):
            cycle_id = "MANUAL-" + uuid4().hex
        self._live_end = None
        self._manual_started_at = now
        self._production_started_ms = None
        return observation.model_copy(update={"running": True, "cycleId": cycle_id, "stage": stage, "elapsed": 0.0})

    def _auto_plc(self, observation, previous, now, *, pickup=False):
        io = observation.io
        old_io = previous.io if previous else {}
        new_source = observation.running and observation.cycleId != self._auto_source_id
        reported = observation.stage if new_source or observation.stage != self._auto_source_stage else None
        next_board = self._awaiting_next_board
        if self._awaiting_next_board:
            feeds = (start_signal, *stage_points("auto")["infeed"])
            if (not observation.running or emergency_stop(io) or not
                    (pickup or (new_source and observation.stage == "infeed") or
                     any(io.get(bit) and old_io.get(bit) == 0 for bit in feeds))):
                return observation
        if self._auto_cycle_id is None or new_source:
            if not observation.running or emergency_stop(io):
                return observation
            cycle_id = observation.cycleId
            if cycle_id == self._auto_source_id or (self._live_end and cycle_id == self._live_end["cycleId"]):
                cycle_id = "LIVE-" + uuid4().hex
            self._auto_cycle_id = cycle_id
            self._auto_source_id = observation.cycleId
            self._auto_started_at = now - (0 if next_board else observation.elapsed)
            self._production_started_ms = None
            self._live_end = None
            stage = "dispense" if pickup else "infeed" if next_board else observation.stage
        else:
            robot = self.abb[0] if device_state(self.abb, now) == "online" else None
            stage = previous.stage if previous else None
            if not emergency_stop(io):
                stage = infer_stage(io, (robot.io or {}) if robot else {}, stage, old_io,
                                    reported=reported, robot_state=robot.goShuchu if robot else None)
        if observation.stage is not None:
            self._auto_source_stage = observation.stage
        elapsed = max(0., now - self._auto_started_at)
        if observation.cycleId == self._auto_cycle_id and not pickup:
            elapsed = max(elapsed, observation.elapsed)
        return observation.model_copy(update={
            "running": True, "cycleId": self._auto_cycle_id, "stage": stage or "infeed",
            "elapsed": round(elapsed, 2),
        })

    def _reset_plc_blueprint(self):
        self.plc_bp_state = "idle"
        self.plc_bp_step_index = 0
        self.plc_bp_step_started_at = 0.0
        self.plc_bp_step_elapsed = 0.0
        self.plc_bp_waiting_for = None
        self.plc_bp_triggered_by = None
        self.plc_bp_cycle_id = ""
        self.plc_bp_run_id += 1

    @staticmethod
    def _is_robot_address(address):
        return bool(address and robot_signal_pattern.fullmatch(address))

    @classmethod
    def _format_signal(cls, address, expected=None):
        if address == f"{ROBOT_STATE_SIGNAL}=4":
            return f"机器人 {address}"
        prefix = "机器人" if cls._is_robot_address(address) else "PLC"
        if expected is None:
            return f"{prefix} {address}"
        return f"{prefix} {address} = {'1' if expected else '0'}"

    def _step_plc_rules(self, step):
        """Return (trigger_addrs, expected_bool, complete_addrs) for a blueprint step."""
        kind = step.kind
        out_addr = normalize_address(step.outputAddress) if step.outputAddress else None
        in_addr = normalize_address(step.inputAddress) if step.inputAddress else None
        addr = normalize_address(step.address) if step.address else None

        if kind in ("plc_wait_input", "plc_set_output", "robot_wait_di", "robot_set_do") and addr:
            return ([addr], bool(step.active if step.active is not None else True), [])
        if kind == "infeed_to_infrared":
            triggers = [a for a in (out_addr, "Q8.6", "M11.0", in_addr, conveyor_arrival["infeed"]) if a]
            completes = [a for a in (in_addr, conveyor_arrival["infeed"], PROCESS["conveyorInterlock"]["infeed"]) if a]
            return (list(dict.fromkeys(triggers)), True, list(dict.fromkeys(completes)))
        if kind == "abb_pick_and_dispense":
            triggers = [a for a in (out_addr, "DO10_3", "DO10_4", "DI10_6", "I1.3") if a and a != "Q1.6"]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind == "abb_inspect_camera":
            triggers = [f"{ROBOT_STATE_SIGNAL}=4"]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind in ("abb_place_to_uv", vision_route):
            triggers = [a for a in (in_addr, "I3.6", "DO10_5", "M11.1") if a]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind == "uv_convey_and_cure":
            triggers = [a for a in (out_addr, "Q8.4", "M12.0") if a]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind == "uv_convey_to_infrared":
            triggers = [a for a in (out_addr, "Q8.7", "M12.1", in_addr, conveyor_arrival["uv"]) if a]
            completes = [a for a in (in_addr, conveyor_arrival["uv"], PROCESS["conveyorInterlock"]["uv"]) if a]
            return (list(dict.fromkeys(triggers)), True, list(dict.fromkeys(completes)))
        if kind == "gantry_pick_pcb":
            triggers = [a for a in (out_addr, "Q1.7", "M10.3", "M12.2", conveyor_arrival["uv"], "M4.1") if a]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind == "gantry_place_finished":
            triggers = [a for a in (out_addr, "Q1.7", "M10.3", "M4.0") if a]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind.startswith("set_"):
            target_addrs = [a for a in (out_addr, in_addr, addr) if a]
            return (target_addrs, bool(step.active if step.active is not None else True), [])
        return ([], True, [])

    def _read_signal(self, address, plc_io, robot_io):
        if address == f"{ROBOT_STATE_SIGNAL}=4":
            return bool(robot_io.get(address))
        source = robot_io if self._is_robot_address(address) else plc_io
        if address not in source:
            return None
        return bool(source[address])

    def _match_step_trigger(self, step, plc_io, robot_io, plc_obs, prev_plc_io, prev_robot_io, require_rising=False):
        triggers, expected, _ = self._step_plc_rules(step)
        if not triggers:
            return "自动推进"
        for address in triggers:
            current = self._read_signal(address, plc_io, robot_io)
            if current is None or current != expected:
                continue
            prev_source = prev_robot_io if self._is_robot_address(address) else prev_plc_io
            if require_rising and bool(prev_source.get(address, False)) == expected:
                continue
            return self._format_signal(address, expected)
        if (step.kind != "abb_inspect_camera" and step.stage and plc_obs and plc_obs.running and
                plc_obs.stage == step.stage and not require_rising):
            return f"工序 {step.stage}"
        return None

    def _advance_plc_blueprint(self, now):
        blueprint = self.settings.liveBlueprint
        if not blueprint or not blueprint.steps or not self._live_active(now):
            return None
        steps = blueprint.steps
        total = self._blueprint_total_duration(live=True)
        plc_obs = self.plc[0]
        plc_io = plc_obs.io
        robot_io = {}
        if device_state(self.abb, now) == "online":
            abb = self.abb[0]
            robot_io = {**(abb.io or {}), f"{ROBOT_STATE_SIGNAL}=4": abb.goShuchu == 4}

        if emergency_stop(plc_io):
            if self.plc_bp_state == "running":
                self.plc_bp_step_elapsed = max(0.0, now - self.plc_bp_step_started_at)
                self.plc_bp_state = "paused"
            self.plc_bp_waiting_for = "急停 PLC I0.0 已触发"
        else:
            if self.plc_bp_state == "paused":
                self.plc_bp_step_started_at = now - self.plc_bp_step_elapsed
                self.plc_bp_state = "running"

            # New workpiece cycleId or rising edge on first step restarts a completed cycle.
            if self.plc_bp_state == "completed":
                new_cycle = bool(plc_obs and plc_obs.cycleId and plc_obs.cycleId != self.plc_bp_cycle_id)
                retrigger = self._match_step_trigger(
                    steps[0], plc_io, robot_io, plc_obs, self.plc_last_io, self.abb_last_io, require_rising=True
                )
                if new_cycle or retrigger:
                    self._reset_plc_blueprint()
                    if plc_obs:
                        self.plc_bp_cycle_id = plc_obs.cycleId

            # If currently running a step, advance its elapsed timer and check completion.
            if self.plc_bp_state == "running" and self.plc_bp_step_index < len(steps):
                current_step = steps[self.plc_bp_step_index]
                step_dur = max(0.2, float(current_step.duration))
                elapsed_in_step = max(0.0, now - self.plc_bp_step_started_at)
                self.plc_bp_step_elapsed = min(step_dur, elapsed_in_step)
                _, _, completes = self._step_plc_rules(current_step)
                sensor_done = not completes or any(self._read_signal(a, plc_io, robot_io) for a in completes)
                if elapsed_in_step >= step_dur and sensor_done:
                    if self.plc_bp_step_index + 1 >= len(steps):
                        self.plc_bp_state = "completed"
                        self.plc_bp_step_elapsed = step_dur
                        self.plc_bp_waiting_for = None
                    else:
                        self.plc_bp_step_index += 1
                        self.plc_bp_step_elapsed = 0.0
                        self.plc_bp_state = "waiting"
                        self.plc_bp_triggered_by = None
                elif elapsed_in_step >= step_dur and not sensor_done:
                    self.plc_bp_waiting_for = f"等待 {self._format_signal(completes[0], True)}"

            # If idle or waiting on a step, check whether its PLC/Robot trigger condition is now satisfied.
            if self.plc_bp_state in ("idle", "waiting") and self.plc_bp_step_index < len(steps):
                step = steps[self.plc_bp_step_index]
                matched = self._match_step_trigger(
                    step, plc_io, robot_io, plc_obs, self.plc_last_io, self.abb_last_io, require_rising=False
                )
                if matched:
                    self.plc_bp_state = "running"
                    self.plc_bp_step_started_at = now
                    self.plc_bp_step_elapsed = 0.0
                    self.plc_bp_triggered_by = matched
                    self.plc_bp_waiting_for = None
                    if plc_obs and plc_obs.cycleId:
                        self.plc_bp_cycle_id = plc_obs.cycleId
                else:
                    triggers, expected, _ = self._step_plc_rules(step)
                    if triggers:
                        self.plc_bp_waiting_for = f"等待 {self._format_signal(triggers[0], expected)}"
                    else:
                        self.plc_bp_waiting_for = f"等待 {step.label}"

        completed_prefix = sum(max(0.2, float(steps[i].duration)) for i in range(min(self.plc_bp_step_index, len(steps))))
        total_elapsed = total if self.plc_bp_state == "completed" else min(total, completed_prefix + self.plc_bp_step_elapsed)

        return {
            "mode": "plc",
            "state": self.plc_bp_state,
            "runId": self.plc_bp_run_id,
            "loop": False,
            "speed": 1.0,
            "elapsed": round(total_elapsed, 3),
            "totalDuration": round(total, 3),
            "stepCount": len(steps),
            "stepIndex": min(self.plc_bp_step_index, len(steps) - 1),
            "stepElapsed": round(self.plc_bp_step_elapsed, 3),
            "waitingFor": self.plc_bp_waiting_for,
            "triggeredBy": self.plc_bp_triggered_by,
        }

    def save_blueprint(self, request):
        with self.lock:
            now = time.monotonic()
            blueprint = BlueprintProgramModel.model_validate(upgrade_simulation_blueprint(request.blueprint.model_dump()))
            points = add_vision_simulation_points(self.settings.blueprintIoPoints)
            self._save(self.settings.model_copy(update={"blueprint": blueprint, "blueprintIoPoints": points}))
            self.blueprint_loop = bool(blueprint.loop)
            if not blueprint.steps:
                self.blueprint_run_state = "idle"
                self._reset_simulation_progress(now)
            elif self.blueprint_run_state in ("waiting", "running", "paused"):
                self._arm_simulation(now)
            return self._status(now)

    def control_blueprint_run(self, request):
        with self.lock:
            now = time.monotonic()
            blueprint = self.settings.blueprint
            total = self._blueprint_total_duration()
            if request.loop is not None:
                self.blueprint_loop = bool(request.loop)
            if request.speed is not None:
                if self.blueprint_run_state == "running":
                    self.blueprint_elapsed = self._blueprint_current_elapsed(now)
                    self.blueprint_started_at = now
                self.blueprint_speed = float(request.speed)

            action = request.action
            if action in ("start", "resume") and not self.io_debug_enabled:
                raise ValueError("请先开启 IO 调试模式后再运行作业蓝图模拟。")
            if action == "start":
                if not blueprint or not blueprint.steps or total <= 0:
                    raise ValueError("当前作业蓝图没有可执行的步骤，请先在蓝图编辑中拼接积木并保存。")
                if request.loop is None:
                    self.blueprint_loop = bool(blueprint.loop)
                self._arm_simulation(now)
            elif action == "pause":
                if self.blueprint_run_state == "running":
                    self.blueprint_elapsed = self._blueprint_current_elapsed(now)
                    if self.blueprint_run_state == "running":
                        self.blueprint_run_state = "paused"
            elif action == "resume":
                if self.blueprint_run_state == "paused" and total > 0:
                    self.blueprint_started_at = now
                    self.blueprint_run_state = "running"
                elif self.blueprint_run_state == "completed" and total > 0:
                    self._arm_simulation(now)
            elif action in ("stop", "reset"):
                self.blueprint_run_state = "idle"
                self._reset_simulation_progress(now)
                self.blueprint_run_id += 1
            return self._status(now)

    def _log_archive_failure(self):
        if not self._archive_failed:
            logging.getLogger(__name__).exception("Could not archive workcell observations")
        self._archive_failed = True

    def trace_recording_active(self):
        with self.lock:
            if self._monitor_job is not None:
                return self._monitor_job.running
            return self._live_active(time.monotonic())

    def control_monitor_job(self, request: MonitorJobRequest):
        with self.lock:
            job = self._monitor_job
            now, stamp = time.monotonic(), round(time.time() * 1000)
            if request.action == "start":
                if job and job.running:
                    return job.status()
                if self.io_debug_enabled:
                    raise ValueError("请退出仿真 I/O 调试后开始记录实机轨迹。")
                if self.archive is None:
                    raise OSError("作业归档不可用")
                stage = self.plc[0].stage if self._live_active(now) else None
                job = MonitorJob("JOB-" + uuid4().hex, now, stamp, stage or next(iter(stages)))
                self.archive.start_recording(job.cycleId, stamp)
                self._monitor_job = job
                self._production_archiving = False
            else:
                if job is None or request.cycleId != job.cycleId:
                    raise ValueError("当前记录已切换，请核对作业后再停止。")
                self._end_monitor_job(now, stamp, "completed")
            return job.status()

    def _end_monitor_job(self, now, stamp, status):
        job = self._monitor_job
        if job and job.running:
            job.ended_at_ms = stamp
            job.duration = round(max(0, now - job.started_at), 2)
            try:
                self.archive.stop_recording(job.cycleId, status, job.duration, stamp)
            except (ArchiveError, OSError):
                self._log_archive_failure()

    def close_monitor_job(self):
        with self.lock:
            self._end_monitor_job(time.monotonic(), round(time.time() * 1000), "stopped")

    def _record_monitor_job(self, device, observation, now, stamp):
        job = self._monitor_job
        if not job or not job.running:
            return
        stage = None
        if self._live_active(now):
            stage = self.plc[0].stage
        elif device_state(self.abb, now) == "online":
            stage = ROBOT_STATES.get(self.abb[0].goShuchu, {}).get("stage")
        if stage:
            job.stage = stage
        try:
            self.archive.record(device, job, observation, now, stamp, elapsed=round(now - job.started_at, 2))
        except (ArchiveError, OSError):
            self._log_archive_failure()
        else:
            self._archive_failed = False

    def _expire_live(self, now):
        plc_online = device_state(self.plc, now) == "online"
        if not plc_online:
            self._live_start_level = None
            self.live_capture_id = self._camera_visit = None
        mode = self._live_mode(self.plc[0], now) if plc_online else "unknown"
        if mode != "manual":
            self.manual_overrides.clear()
        if ((self._live_start_latched and mode != "auto") or
                (self._manual_started_at is not None and mode != "manual")):
            self._end_live_work()

    def _archive_live(self, device, plc, observation, now, stamp, elapsed, end_status=None):
        if not self.archive:
            return
        if self._monitor_job is not None:
            if end_status:
                try:
                    self.archive.record_cycle_end(plc.cycleId, end_status, elapsed, stamp)
                except (ArchiveError, OSError):
                    self._log_archive_failure()
            return
        self._production_archiving = True
        try:
            self.archive.record(device, plc, observation, now, stamp, elapsed=elapsed, end_status=end_status)
        except (ArchiveError, OSError):
            self._log_archive_failure()
        else:
            self._archive_failed = False

    def _finish_live_board(self, observation, now, stamp, status):
        previous, observed_at = self.plc
        elapsed = round(previous.elapsed + (now - observed_at), 2)
        if observation.cycleId == previous.cycleId:
            elapsed = max(elapsed, observation.elapsed)
        terminal = observation.model_copy(update={
            "running": False, "cycleId": previous.cycleId, "stage": previous.stage, "elapsed": elapsed,
        })
        self._archive_live("plc", terminal, terminal, now, stamp, elapsed, end_status=status)
        self._live_end = {"cycleId": previous.cycleId, "status": status, "elapsed": elapsed, "observedAtMs": stamp}
        self._auto_cycle_id = self._auto_started_at = None
        self.inspection_token = None
        self._clear_bound_camera_trigger()
        if self.plc_bp_state != "idle" or self.plc_bp_waiting_for:
            self._reset_plc_blueprint()

    def _clear_bound_camera_trigger(self):
        if self._camera_visit is not None:
            self.live_capture_id = self._camera_visit = None

    def _update_camera_trigger(self, now):
        if (self.inspection_token and self._camera_visit != self.inspection_token and
                not emergency_stop(self.plc[0].io) and self.plc[0].io.get("Q1.5", True) and
                device_state(self.abb, now) == "online" and
                self.abb[0].goShuchu == 4):
            self.live_capture_id = str(uuid4())
            self._camera_visit = self.inspection_token

    def observe(self, device, observation, *, access=None):
        accepted, _ = self.observe_with_production_run(device, observation, access=access)
        return accepted

    def observe_with_production_run(self, device, observation, *, access=None):
        with self.lock:
            if self.io_debug_enabled or (access is not None and access != self._live_access_token):
                return False, None
            now = time.monotonic()
            stamp = round(time.time() * 1000)
            self._expire_live(now)
            was_active = self._live_active(now)
            former = self.plc if device == "plc" else self.abb
            if device_state(former, now) == "stale":
                episode = self.interruptions.get(device)
                if episode is None or episode["recoveredAtMs"] is not None:
                    episode = {"lastPacketAtMs": self.last_packet_ms.get(device), "detectedAtMs": None, "delayMs": None}
                self.interruptions[device] = {**episode, "recoveredAtMs": stamp}
            self.last_packet_ms[device] = stamp
            if device == "plc":
                previous = self.plc[0] if device_state(self.plc, now) == "online" else None
                start = observation.io.get(start_signal)
                rising = bool(start) and self._live_start_level is False
                self._live_start_level = bool(start) if start is not None else None
                if stop_signal in observation.io:
                    self._live_stopped = observation.io[stop_signal] == stop_active_level
                    if self._live_stopped and previous and previous.io.get(stop_signal) == 1 - stop_active_level:
                        self._end_monitor_job(now, stamp, "stopped")
                mode = self._live_mode(observation, now)
                if (rising and not was_active and self._monitor_job and not self._monitor_job.running and
                        mode != "unknown" and not self._live_stopped and not emergency_stop(observation.io)):
                    self._monitor_job = None
                if self._live_stopped:
                    if was_active:
                        self._finish_live_board(observation, now, stamp, "stopped")
                    self._end_live_work()
                elif mode == "manual":
                    if self._live_start_latched:
                        self._end_live_work()
                    observation = self._manual_plc(observation, previous, now)
                else:
                    if self._manual_started_at is not None:
                        self._end_live_work()
                    if self._live_start_latched and mode != "auto":
                        self._end_live_work()
                    elif rising and mode == "auto":
                        self._live_start_latched = True
                    if self._live_start_latched and mode == "auto":
                        observation = self._auto_plc(observation, previous, now)
                if previous and previous.cycleId != observation.cycleId:
                    self.inspection_token = None
                    self._clear_bound_camera_trigger()
                self.plc_last_io = previous.io if previous else {}
                self.plc = (observation, now)
            else:
                if (
                    observation.statement is None
                    and observation.line is not None
                    and self.abb_program
                    and (
                        not observation.module
                        or observation.module == self.abb_program["module"]
                    )
                    and 1 <= observation.line <= len(self.abb_program["lines"])
                ):
                    text_line = self.abb_program["lines"][observation.line - 1].strip()
                    if text_line:
                        observation = observation.model_copy(update={"statement": text_line[:600]})
                if (observation.programRevision is None and self.abb_program and
                        observation.module in (None, self.abb_program["module"])):
                    observation = observation.model_copy(update={"programRevision": self.abb_program["revision"]})
                prev_robot_io = dict(self.abb[0].io or {}) if self.abb else {}
                self.abb = (observation, now)
                self._expire_live(now)
                robot_state = observation.goShuchu
                previous_robot_state = self._robot_level if now - self._robot_level_at <= sample_timeout else None
                changed = robot_state is not None and robot_state != previous_robot_state
                if robot_state is not None:
                    self._robot_level, self._robot_level_at = robot_state, now
                if (device_state(self.plc, now) == "online" and
                        not (self._live_stopped or emergency_stop(self.plc[0].io))):
                    plc, plc_at = self.plc
                    mode = self._live_mode(plc, now)
                    robot_stage = ROBOT_STATES.get(robot_state, {}).get("stage")
                    if self._live_active(now):
                        if changed and robot_state in ROBOT_ENDS and previous_robot_state is not None:
                            elapsed = round(plc.elapsed + now - plc_at, 2)
                            self._archive_live("abb", plc, observation, now, stamp, elapsed)
                            self._finish_live_board(plc, now, stamp, ROBOT_ENDS[robot_state])
                        else:
                            stage = infer_stage(plc.io, observation.io or {}, plc.stage, plc.io, prev_robot_io,
                                                mode=mode, robot_state=robot_state)
                            if stage != plc.stage:
                                self.plc = (plc.model_copy(update={"stage": stage}), plc_at)
                    elif (mode == "manual" and robot_stage and changed and previous_robot_state is not None and
                          (not self._awaiting_next_board or robot_state == 2)):
                        source = plc.model_copy(update={"cycleId": ""})
                        self.plc = (self._start_manual_board(source, now, robot_stage), now)
                    elif (mode == "auto" and self._live_start_latched and self._awaiting_next_board and
                          changed and previous_robot_state is not None and robot_state == 2 and
                          plc.io.get("M0.2", plc.running) and self._auto_source_id):
                        source = plc.model_copy(update={"running": True, "cycleId": self._auto_source_id, "stage": "infeed"})
                        self.plc = (self._auto_plc(source, plc, now, pickup=True), plc_at)
                self.abb_last_io = prev_robot_io
            self.sequence += 1
            if self._live_active(now):
                self._live_end = None
                if self._production_run is None:
                    self._production_run = uuid4().hex
                if self._production_started_ms is None:
                    self._production_started_ms = stamp
                plc, plc_at = self.plc
                if plc.stage == "inspect":
                    if not self.inspection_token:
                        self.inspection_token = uuid4().hex
                else:
                    self.inspection_token = None
                    self._clear_bound_camera_trigger()
                elapsed = round(plc.elapsed + (now - plc_at), 2) if device == "abb" else plc.elapsed
                self._archive_live(device, plc, observation, now, stamp, elapsed)
                self._update_camera_trigger(now)
            self._record_monitor_job(device, observation, now, stamp)
            self._advance_plc_blueprint(now)
            if device == "plc":
                self.plc_last_io = observation.io
            else:
                self.abb_last_io = observation.io or {}
            return True, self._production_run

    def set_abb_program(self, program: AbbProgramSource, *, access=None):
        with self.lock:
            if self.io_debug_enabled or (access is not None and access != self._live_access_token):
                return None
            self.abb_program = program.model_dump()
            return dict(self.abb_program)

    def get_abb_program(self):
        with self.lock:
            return dict(self.abb_program) if self.abb_program else None

    def capture_context(self):
        with self.lock:
            now = time.monotonic()
            state = device_state(self.plc, now)
            trigger = self.live_capture_id if not self.io_debug_enabled and state == "online" else None
            if self._live_active(now) and self.inspection_token and not emergency_stop(self.plc[0].io):
                plc = self.plc[0]
                return {"mode": "bound", "token": self.inspection_token, "cycleId": plc.cycleId, "elapsed": plc.elapsed,
                        "triggerId": trigger, "traceStartMs": self._production_started_ms}
            if self.io_debug_enabled or self.plc is None or self._live_mode(self.plc[0], now) == "manual" or trigger:
                return {"mode": "standalone", "token": "standalone", "cycleId": None, "elapsed": None, "triggerId": trigger}
            reason = "PLC 数据已超时" if state != "online" else "工件未处于运行中的质检工序"
            return {"mode": "unavailable", "token": None, "cycleId": None, "elapsed": None, "reason": reason}

    def vision_target(self):
        with self.lock:
            now = time.monotonic()
            if (self._live_active(now) and self.inspection_token and
                    not emergency_stop(self.plc[0].io) and device_state(self.abb, now) == "online" and
                    self.abb[0].goShuchu == 4):
                return self.plc[0].cycleId, self.inspection_token
            return None

    def can_clear_vision_result(self, cycle_id):
        with self.lock:
            now = time.monotonic()
            return bool(not self.io_debug_enabled and self._live_end and
                        self._live_end["cycleId"] == cycle_id and self._live_end["status"] in ("ok", "ng") and
                        device_state(self.plc, now) == "online" and not self._live_stopped and
                        not emergency_stop(self.plc[0].io))

    def status(self):
        with self.lock:
            return self._status(time.monotonic())

    def _status(self, now):
        self._expire_live(now)
        active = self._live_active(now)
        plan = self.settings.plan
        required = {normalize_address(address) for entry in plan
                    for address in (entry.input, entry.output) if address}
        plc_state, abb_state = device_state(self.plc, now), device_state(self.abb, now)
        for device, state, observation in (("plc", plc_state, self.plc), ("abb", abb_state, self.abb)):
            episode = self.interruptions.get(device)
            if state == "stale" and (episode is None or episode["recoveredAtMs"] is not None):
                self.interruptions[device] = {
                    "lastPacketAtMs": self.last_packet_ms.get(device), "detectedAtMs": round(time.time() * 1000),
                    "delayMs": round((now - observation[1]) * 1000), "recoveredAtMs": None,
                }
        plc = self.plc[0] if plc_state == "online" else None
        abb = self.abb[0] if abb_state == "online" else None
        linked = {entry.stage for entry in plan}
        plan_valid = bool(plan) and len(plan) == len(linked) and len(required) == 2 * len(plan)
        signal_addresses = set(plc.io if plc else ()) | set((abb.io or {}) if abb else ())
        missing = sorted(required - signal_addresses) if plc else []
        unlinked = plc.stage if plan and plc and plc.running and plc.stage not in linked else None
        ready = bool(plc and abb and (not plan or (plan_valid and not missing and unlinked is None)))
        live_points = []
        for point in self.settings.ioPoints:
            robot_point = bool(robot_signal_pattern.fullmatch(point.address))
            plc_value = plc.io.get(point.address) if plc and not robot_point else None
            robot_value = (abb.io or {}).get(point.address) if abb and robot_point else None
            live_points.append({
                **point.model_dump(),
                "plcValue": None if plc_value is None else bool(plc_value),
                "robotValue": None if robot_value is None else bool(robot_value),
                "override": None,
                "active": bool(robot_value if robot_point else plc_value),
            })
        blueprint_points = [
            {"action": "workcell-start", "address": start_signal, "plcValue": None,
             "override": self.overrides.get(start_signal), "active": bool(self.overrides.get(start_signal))},
        ]
        blueprint_points.extend(
            {**point.model_dump(), "plcValue": None, "override": self.overrides.get(point.address),
             "active": bool(self.overrides.get(point.address))}
            for point in self.settings.blueprintIoPoints
            if point.address != start_signal and point.action != "workcell-start"
        )
        total_duration = self._blueprint_total_duration()
        blueprint_payload = self.settings.blueprint.model_dump() if self.settings.blueprint else None
        if self.io_debug_enabled:
            bp_elapsed = self._blueprint_current_elapsed(now)
            blueprint_run = {
                "mode": "debug",
                "state": self.blueprint_run_state,
                "runId": self.blueprint_run_id,
                "loop": self.blueprint_loop,
                "speed": self.blueprint_speed,
                "elapsed": round(bp_elapsed, 3),
                "totalDuration": round(total_duration, 3),
                "stepCount": len(self.settings.blueprint.steps) if self.settings.blueprint else 0,
                "stepIndex": None,
                "stepElapsed": None,
                "waitingFor": self.blueprint_waiting_for,
                "triggeredBy": None,
                "visionDecisions": dict(self.blueprint_vision_decisions),
            }
        else:
            plc_run = self._advance_plc_blueprint(now)
            blueprint_run = plc_run or {
                "mode": "plc",
                "state": "idle",
                "runId": self.plc_bp_run_id,
                "loop": False,
                "speed": 1.0,
                "elapsed": 0.0,
                "totalDuration": round(self._blueprint_total_duration(live=True), 3),
                "stepCount": len(self.settings.liveBlueprint.steps) if self.settings.liveBlueprint else 0,
                "stepIndex": 0,
                "stepElapsed": 0.0,
                "waitingFor": None,
                "triggeredBy": None,
            }
        return {
            "mode": "live",
            "plc": plc_state,
            "abb": abb_state,
            "planValid": None if self.io_debug_enabled else plan_valid,
            "plan": [entry.model_dump() for entry in plan],
            "pointCount": len(required),
            "missingPoints": missing,
            "unlinkedStage": unlinked,
            "liveReady": ready,
            "liveCycleId": plc.cycleId if active else None,
            "liveStage": plc.stage if active else None,
            "liveElapsed": plc.elapsed if active else None,
            "liveMode": self._live_mode(plc, now),
            "robotWorkState": abb.goShuchu if abb else None,
            "manualIoOverrides": dict(self.manual_overrides),
            "liveEnd": self._live_end,
            "liveStopped": plc_state == "online" and self._live_stopped,
            "robotMode": self._robot_mode(now),
            "liveStartLatched": self._live_start_latched,
            "interruptions": dict(self.interruptions),
            "liveRunning": active,
            "monitorJob": self._monitor_job.status() if self._monitor_job else None,
            "ioDebugEnabled": self.io_debug_enabled,
            "ioPoints": blueprint_points if self.io_debug_enabled else live_points,
            "liveIoPoints": live_points,
            "blueprintIoPoints": blueprint_points,
            "conveyorDirections": self.settings.conveyorDirections.model_dump(),
            "blueprintDirections": self.settings.blueprintDirections.model_dump(),
            "blueprint": blueprint_payload,
            "blueprintRun": blueprint_run,
        }

    def snapshot(self):
        with self.lock:
            status = self._status(time.monotonic())
            def _enrich_abb(payload: dict) -> dict:
                if self.abb_program and payload.get("module") in (None, self.abb_program["module"]):
                    if "programRevision" not in payload:
                        payload["programRevision"] = self.abb_program["revision"]
                    line_no = payload.get("line")
                    if (
                        "statement" not in payload
                        and isinstance(line_no, int)
                        and 1 <= line_no <= len(self.abb_program["lines"])
                    ):
                        stmt = self.abb_program["lines"][line_no - 1].strip()
                        if stmt:
                            payload["statement"] = stmt
                return payload

            frame = None
            if status["liveRunning"] and status["abb"] == "online" and (
                    status["liveReady"] or status["liveMode"] == "manual"):
                plc, abb = self.plc[0], self.abb[0]
                index = stages.get(plc.stage, -1)
                frame = {
                    "source": "live",
                    "cycleId": plc.cycleId,
                    "sequence": self.sequence,
                    "elapsed": plc.elapsed,
                    "stage": plc.stage or "待机",
                    "stageIndex": index,
                    "stageProgress": 0,
                    "plc": {"io": plc.io, "registers": plc.registers, "step": index + 1, "captureSeq": 0},
                    "abb": _enrich_abb(abb.model_dump(exclude={"running"}, exclude_none=True)),
                    "captures": [],
                }
            abb_live = None
            if status["abb"] == "online":
                abb_live = _enrich_abb({
                    **self.abb[0].model_dump(exclude_none=True),
                    "observedAtMs": self.last_packet_ms.get("abb"),
                })
            return {
                "type": "snapshot", "lineId": PROCESS["line"], "source": "live",
                "sentAt": round(time.time() * 1000),
                "operation": "running" if status["liveRunning"] or (self._monitor_job and self._monitor_job.running) else "idle",
                "frame": frame, "statistics": None, "workcell": status,
                "qualityAnnouncements": [event for event in self._quality_events.values() if event],
                "liveCaptureId": self.live_capture_id if status["plc"] == "online" else None,
                "plcIO": self.plc[0].io if status["plc"] == "online" else None,
                "plcRegisters": self.plc[0].registers if status["plc"] == "online" else None,
                "abbTcp": {"tcpM": self.abb[0].tcpM, "observedAtMs": self.last_packet_ms["abb"]}
                if status["abb"] == "online" and not status["ioDebugEnabled"] and "abb" in self.last_packet_ms else None,
                "robotIO": (self.abb[0].io if status["abb"] == "online" and self.abb[0].io is not None else None),
                "abbLive": abb_live,
            }
