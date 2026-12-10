"""Live PLC and robot observations and I/O bindings for the monitor."""

from contextlib import contextmanager
from copy import deepcopy
from collections import deque
from datetime import datetime, timedelta, timezone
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
from .workcell_io import POINTS, ROBOT_ENDS, ROBOT_GRIPPER, ROBOT_STATE_SIGNAL, ROBOT_STATES, manual_debug_point, robot_state_from_signals
from .workcell_stages import infer_stage

PROCESS = json.loads((Path(__file__).resolve().parents[1] / "shared/process.json").read_text(encoding="utf-8"))
BEIJING = timezone(timedelta(hours=8))
stages = {step["id"]: index for index, step in enumerate(PROCESS["steps"])}
io_actions = {action["id"] for action in PROCESS["ioActions"]}
conveyor_arrival = PROCESS["conveyorArrival"]
vision_signals = PROCESS["visionSignals"]
start_signal = PROCESS["startSignal"]
stop_signal = PROCESS["stopSignal"]
stop_active_level = PROCESS["stopActiveLevel"]
production_run_header = "X-Production-Run"
wait_for_simulated_start = f"等待模拟机器人 {start_signal} 启动信号"
vision_route = "abb_route_after_inspection"
post_inspection_steps = {
    "uv_convey_and_cure", "uv_convey_to_infrared", "gantry_pick_pcb", "gantry_place_finished",
}
blueprint_device_points = {
    "infeed_to_infrared": (conveyor_arrival["infeed"], "Q8.6"),
    "abb_pick_and_dispense": (None, "DO10_3"),
    "abb_inspect_camera": (vision_signals["trigger"], "Q1.5"),
    "uv_convey_and_cure": (PROCESS["uvPlacementSignal"], "Q8.4"),
    "uv_convey_to_infrared": (conveyor_arrival["uv"], "Q8.7"),
    "gantry_pick_pcb": (None, "Q1.7"),
    "gantry_place_finished": (None, "Q1.7"),
    "set_infeed_belt": (None, "Q8.6"),
    "set_infeed_sensor": (conveyor_arrival["infeed"], None),
    "set_uv_belt": (None, "Q8.7"),
    "set_uv_lamp": (None, "Q8.4"),
    "set_uv_sensor": (conveyor_arrival["uv"], None),
    "set_uv_placement": (PROCESS["uvPlacementSignal"], None),
    "set_robot_gripper": (None, "DO10_4"),
    "set_dispense_needle": (None, "DO10_3"),
    "set_camera_light": (None, "Q1.5"),
    "set_gantry_gripper": (None, "Q1.7"),
}
workpiece_end_speech = {
    "ok": "合格电路板已放到成品托盘，作业完成。",
    "ng": "不合格电路板已放到废料托盘，作业完成。",
    "completed": "龙门已将电路板放入成品盒，手动作业完成。",
    "stopped": "作业已强制结束。",
}
gantry_pick_coordinates = ("VD900", "VD920")
gantry_drop_coordinates = ("VD908", "VD924")
gantry_position_registers = tuple(PROCESS["gantry"]["plcFeedback"][axis]["position"] for axis in ("y", "z"))
gantry_position_tolerance_mm = 5
manual_robot_modes = ("MANR", "MANF", "MANUAL")
manual_reject = PROCESS["manualReject"]
manual_robot_speech_stages = {2: "pickup", 3: "dispense", 4: "inspect"}
manual_stage_speech = {
    "infeed": "电路板已到进料位。",
    "pickup": ROBOT_STATES[2]["speech"],
    "dispense": ROBOT_STATES[3]["speech"],
    "inspect": "收到质检拍照请求。",
    "cure": "紫外固化灯已开启。",
    "uv": "电路板正在通过固化输送带。",
    "gantry": "龙门正在取料。",
}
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
    input: str = Field(pattern=r"^(?:[IM]\d{1,5}\.[0-7]|DO10_4)?$")
    output: str = Field(pattern=r"^(?:Q\d{1,5}\.[0-7]|DO\d{1,3}_\d{1,2})?$")

    @field_validator("stage")
    @classmethod
    def known_stage(cls, value):
        if value not in stages:
            raise ValueError("工序未在蓝图中定义")
        return value


def current_plan(plan):
    compatible = {"M4.7": "I2.2", "M4.4": "I1.7", "I1.3": "DO10_4", "Q1.6": "DO10_3"}
    current = []
    for entry in plan:
        values = {}
        for key in ("input", "output"):
            address = normalize_address(getattr(entry, key))
            address = compatible.get(address, address)
            values[key] = address if address in POINTS else ""
        current.append(entry.model_copy(update=values))
    return current


class PlanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode: Literal["live"] = "live"
    plan: list[Mapping] = Field(default_factory=list, max_length=len(stages))


class IoPoint(BaseModel):
    model_config = ConfigDict(extra="forbid")

    address: str = Field(pattern=r"^(?:[IQMV]\d{1,5}\.[0-7]|VD\d{1,5}|D[IO]\d{1,3}_\d{1,2})$")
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

    value: StrictBool | StrictInt | Annotated[float, Field(strict=True, allow_inf_nan=False)] | None


class ManualIoOverride(IoOverride):
    pass


class IoDebugRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: StrictBool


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
    def use_workcell_points(self):
        if self.kind in blueprint_device_points:
            self.inputAddress, self.outputAddress = blueprint_device_points[self.kind]
        if self.kind == "automatic_ready":
            self.inputAddress = start_signal
            self.outputAddress = None
        elif self.kind in ("abb_place_to_uv", vision_route):
            self.duration = max(1.4, self.duration)
        elif self.kind == "set_gantry_x" and self.outputAddress == "Q0.0":
            self.outputAddress = None
            self.feedbackAddresses = ["VD702"]
        elif self.kind == "set_gantry_y" and self.outputAddress == "Q0.1":
            self.outputAddress = None
            self.feedbackAddresses = ["VD802"]
        if self.kind == "plc_wait_input":
            self.address = {"M4.7": conveyor_arrival["infeed"], "M4.4": conveyor_arrival["uv"]}.get(self.address, self.address)
        for field in ("address", "inputAddress", "outputAddress"):
            address = getattr(self, field)
            if address and address != ROBOT_STATE_SIGNAL and address not in POINTS:
                setattr(self, field, None)
        if self.kind in PROCESS["blueprintFeedback"]:
            self.feedbackAddresses = PROCESS["blueprintFeedback"][self.kind]
        elif self.feedbackAddresses:
            self.feedbackAddresses = [address for address in self.feedbackAddresses if address in POINTS or address == ROBOT_STATE_SIGNAL]
        return self


class BlueprintProgramModel(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: Literal[1] = 1
    loop: StrictBool = False
    steps: list[BlueprintStepModel] = Field(default_factory=list, max_length=250)
    workspace: dict | None = None
    updatedAt: StrictInt | None = None

    @field_validator("steps")
    @classmethod
    def drop_obsolete_io_steps(cls, steps):
        generic_io = {"plc_wait_input", "plc_set_output", "robot_set_do"}
        return [step for step in steps if step.kind != "robot_wait_di" and
                (step.kind not in generic_io or step.address in POINTS)]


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


simulation_points = tuple(IoPoint(address=address, action=point["action"]) for address, point in POINTS.items())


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
    gripperFresh: StrictBool | None = None
    dispenseFresh: StrictBool | None = None
    io: dict[str, Signal] | None = Field(default=None, max_length=128)
    signals: list[AbbSignal] | None = Field(default=None, max_length=512)
    goShuchu: Annotated[StrictInt, Field(ge=0, le=7)] | None = None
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


def gantry_at_position(positions, targets, addresses):
    return all(position in positions and target in targets and
               abs(positions[position] - targets[target]) <= gantry_position_tolerance_mm
               for position, target in zip(gantry_position_registers, addresses, strict=True))


def manual_reject_zone(observation, zone):
    bounds = manual_reject[zone]
    return observation.tcpValid is True and observation.tool == manual_reject["tool"] and all(
        low <= value <= high for low, value, high in zip(bounds["minM"], observation.tcpM, bounds["maxM"], strict=True))


class Workcell:
    def __init__(self, config_path, archive=None):
        self.path = Path(config_path)
        self.lock = Lock()
        self.archive = archive
        self._archive_failed = False
        self.plc = self.abb = None
        self._plc_source = None
        self.last_packet_ms = {}
        self.interruptions = {}
        self.inspection_token = None
        self.live_capture_id = None
        self._camera_visit = None
        self._camera_manual_review = False
        self._vision_reset_marker = None
        self._quality_events = {}
        self._operation_announcements = deque(maxlen=64)
        self._simulated_inspections = deque(maxlen=32)
        self._simulation_photos = {}
        self.sequence = 0
        self._live_access_token = uuid4().hex
        self._live_start_latched = False
        self._live_stopped = False
        self._robot_level = None
        self._robot_level_at = 0.0
        self._live_end = None
        self._last_cycle_stamp = -1
        self._auto_started_at = None
        self._auto_cycle_id = None
        self._auto_blocked_state = None
        self._auto_source_id = None
        self._auto_source_stage = None
        self._manual_gantry_holding = False
        self._manual_robot_holding = False
        self._manual_robot_closed = None
        self._manual_robot_at_waste = None
        self._manual_infeed_level = None
        self._manual_infeed_ready = False
        self._manual_uv_loaded = False
        self._manual_stage_sources = {}
        self.manual_overrides = {}
        self._production_run = None
        self._production_started_ms = None
        self._production_archiving = False
        self.overrides = {}
        self.blueprint_run_state = "idle"
        self.blueprint_run_id = 0
        self.blueprint_started_at = 0.0
        self.blueprint_vision_decisions = {}
        self.blueprint_captured_steps = set()
        self.blueprint_released_vision = set()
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
        self.abb_program = None
        try:
            saved = json.loads(self.path.read_bytes())
        except FileNotFoundError:
            saved = {}
        saved.pop("qualityAnnouncement", None)
        saved.pop("blueprintIoPoints", None)
        saved.setdefault("blueprintDirections", saved.get("conveyorDirections", {}))
        saved.setdefault("liveBlueprint", saved.get("blueprint"))
        saved["blueprint"] = upgrade_simulation_blueprint(saved.get("blueprint"))
        configured = saved.get("ioPoints", [])
        saved["ioPoints"] = [
            {"address": address, "action": point["action"]}
            for address, point in POINTS.items()
            if any(entry["action"] == point["action"] for entry in configured)
        ]
        if saved.get("liveBlueprint"):
            saved["liveBlueprint"] = upgrade_simulation_blueprint(saved["liveBlueprint"])
        # Earlier versions stored a selectable mode alongside the bindings.
        self.settings = WorkcellSettings.model_validate({**saved, "mode": "live"})
        self.settings = self.settings.model_copy(update={"plan": current_plan(self.settings.plan)})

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
                self._save(self.settings.model_copy(update={"plan": current_plan(request.plan)}))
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
            now = time.monotonic()
            production_run = self._current_production_run(now)
            return {
                "enabled": enabled,
                "token": self._live_access_token if enabled else None,
                "productionRun": production_run,
                "traceRecording": self._live_active(now),
            }

    @contextmanager
    def production_event_access(self, run):
        with self.lock:
            yield bool(run and run == self._current_production_run(time.monotonic()))

    def add_io_point(self, point, scope="live"):
        with self.lock:
            if not (point.address in POINTS and POINTS[point.address]["action"] == point.action):
                raise ValueError("请使用机台点表中定义的点位和动作。")
            if scope == "blueprint":
                return
            points = self.settings.ioPoints
            if point in points:
                return
            if any(entry.address == point.address for entry in points):
                raise ValueError("该 IO 地址已绑定全景动作。")
            if any(entry.action == point.action for entry in points):
                raise ValueError("该全景动作已绑定其他 IO 点。")
            self._save(self.settings.model_copy(update={"ioPoints": [*points, point]}))

    def set_io_debug(self, enabled):
        with self.lock:
            if self.io_debug_enabled == enabled:
                return False
            self._save(self.settings.model_copy(update={"ioDebugEnabled": enabled}))
            self._end_live_work()
            self._live_access_token = uuid4().hex
            self._live_stopped = False
            self._robot_level = None
            self._auto_blocked_state = None
            self._vision_reset_marker = None
            self._operation_announcements.clear()
            self.manual_overrides.clear()
            self._live_end = None
            self.plc = self.abb = None
            self._plc_source = None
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

    def _announce_operation(self, text, stamp, identifier=None, *, kind=None):
        event = {"id": identifier or uuid4().hex, "text": text, "observedAtMs": stamp}
        if kind:
            event["kind"] = kind
        self._operation_announcements.append(event)

    def _announce_robot_stage(self, state, previous, stamp, *, manual=False):
        speech = ROBOT_STATES.get(state, {}).get("speech")
        if state != previous and speech:
            if manual and (stage := manual_robot_speech_stages.get(state)):
                if self._manual_stage_sources.get(stage) == "signals":
                    return
                self._manual_stage_sources[stage] = "abb"
            self._announce_operation(speech, stamp, kind="stage")

    def _announce_manual_stage(self, stage, stamp):
        if stage not in self._manual_stage_sources:
            self._manual_stage_sources[stage] = "signals"
            self._announce_operation(manual_stage_speech[stage], stamp, kind="stage")

    def _announce_manual_plc_stage(self, observation, previous, arrived, now, stamp):
        io = observation.io
        active = self._live_active(now)
        placement = PROCESS["uvPlacementSignal"]
        if io.get(placement) and (previous is None or not previous.io.get(placement)):
            self._manual_uv_loaded = True
        if self.abb[0].goShuchu is not None:
            return
        if arrived:
            self._announce_operation(manual_stage_speech["infeed"], stamp, kind="stage")
        if self._manual_gantry_holding:
            self._announce_manual_stage("gantry", stamp)
        elif self._manual_uv_loaded:
            if io.get("Q8.4"):
                self._announce_manual_stage("cure", stamp)
            if io.get("Q8.7") and io.get(conveyor_arrival["uv"]) == 0:
                self._announce_manual_stage("uv", stamp)
        elif active and observation.stage == "inspect" and io.get(vision_signals["trigger"]):
            self._announce_manual_stage("inspect", stamp)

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

    def request_simulation_photo(self, job):
        with self.lock:
            self._simulation_photos[str(uuid4())] = (job, time.monotonic() + 8)

    def take_simulation_photo(self, identifier):
        with self.lock:
            pending = self._simulation_photos.pop(identifier, None)
            return pending[0] if pending else None

    def expire_simulation_photos(self):
        with self.lock:
            now = time.monotonic()
            expired = [key for key, (_, deadline) in self._simulation_photos.items() if deadline <= now]
            return [self._simulation_photos.pop(key)[0] for key in expired]

    def _queue_simulated_capture(self, index, decision):
        if index not in self.blueprint_captured_steps:
            self.blueprint_captured_steps.add(index)
            stamp = round(time.time() * 1000)
            self._announce_operation("正在质检。", stamp)
            self._announce_operation("质检完成。", stamp)
            self._simulated_inspections.append({
                "board": f"仿真 {self.blueprint_run_id} · {len(self.blueprint_captured_steps)}",
                "decision": decision, "capturedMs": stamp,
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
                raise ValueError("请先开启 I/O 调试。")
            if address != start_signal and address not in POINTS:
                raise KeyError(address)
            if value is not None:
                if address == start_signal:
                    if type(value) not in (int, bool) or value not in ROBOT_STATES:
                        raise ValueError("模拟机器人状态需为 0 至 7 的整数。")
                    value = int(value)
                elif plc_register_pattern.fullmatch(address):
                    if type(value) is bool:
                        raise ValueError("模拟寄存器需输入数值。")
                elif type(value) is not bool:
                    raise ValueError("模拟位信号需使用 0 或 1 开关。")
            now = time.monotonic()
            self._blueprint_current_elapsed(now)
            if address == start_signal:
                self._set_simulated_start(value, now)
                return
            if value is None:
                self.overrides.pop(address, None)
            else:
                self.overrides[address] = value
            if address == stop_signal and value is False and self.blueprint_run_state == "running":
                self.blueprint_run_state = "paused"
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
            elif (plc_signal_pattern.fullmatch(address) or robot_signal_pattern.fullmatch(address)) and type(value) is not bool:
                raise ValueError("位信号需使用 0 或 1 开关。")
            elif plc_register_pattern.fullmatch(address) and type(value) is bool:
                raise ValueError("寄存器需输入数值。")
            else:
                self.manual_overrides[address] = value

    def _set_simulated_start(self, value, now):
        previous = self.overrides.get(start_signal)
        if value is None:
            self.overrides.pop(start_signal, None)
        else:
            self.overrides[start_signal] = value
        if previous != value and value in ROBOT_ENDS:
            self._clear_simulated_vision_bits()
        if (value in range(1, 7) and previous != value and self.blueprint_run_state == "waiting" and
                self.overrides.get(stop_signal) is not False):
            self._reset_simulation_progress(now)
            self.blueprint_run_state = "running"
        elif (previous in ROBOT_ENDS and value == 1 and self.blueprint_run_state == "running"):
            self.blueprint_run_state = "completed"
            self.blueprint_waiting_for = None

    def _clear_simulated_vision_bits(self):
        for key in ("ok", "ng", "done"):
            self.overrides.pop(vision_signals[key], None)

    def pulse_simulated_start(self):
        with self.lock:
            if (not self.io_debug_enabled or self.blueprint_run_state != "waiting" or
                    self.overrides.get(stop_signal) is False):
                raise ValueError(f"请先准备运行蓝图，再触发模拟机器人 {start_signal}。")
            now = time.monotonic()
            self._set_simulated_start(0, now)
            self._set_simulated_start(1, now)
            self._set_simulated_start(None, now)
            return self._status(now)

    def remove_io_point(self, address, scope="live"):
        with self.lock:
            if scope == "blueprint":
                self.overrides.pop(address, None)
                return
            points = [point for point in self.settings.ioPoints if point.address != address]
            self._save(self.settings.model_copy(update={"ioPoints": points}))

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

        def read(address, default=False):
            return self.overrides.get(address, outputs.get(address, default))

        def hold(at, reason):
            self.blueprint_elapsed = at
            self.blueprint_waiting_for = reason
            return at

        pending_camera = None
        steps = self.settings.blueprint.steps
        for index, step in enumerate(steps):
            if elapsed < cursor:
                break
            end = cursor + max(0.2, float(step.duration))
            if step.kind == "workcell_reset":
                outputs.clear()
                pending_camera = None
            elif step.kind == "infeed_to_infrared":
                pending_camera = None
                sensor = conveyor_arrival["infeed"]
                for address in (conveyor_arrival["uv"], PROCESS["uvPlacementSignal"], vision_signals["internalDone"]):
                    outputs.pop(address, None)
                if start < end and self.overrides.get(sensor) is False:
                    return hold(max(start, cursor), f"等待模拟 {sensor}=1")
                outputs.update({"Q8.6": False, sensor: True})
            elif step.kind == "uv_convey_to_infrared":
                motor, sensor = "Q8.7", conveyor_arrival["uv"]
                arrival = cursor + (end - cursor) * PROCESS["blueprintBeltArrivalProgress"]
                sensor_active = bool(read(sensor))
                if start < arrival and sensor_active:
                    elapsed = max(elapsed, arrival)
                if start < arrival and not sensor_active and self.overrides.get(motor) is False:
                    return hold(max(start, cursor), f"等待模拟 {motor}=1 或 {sensor}=1")
                automatic_arrival = self.settings.blueprintDirections.uv == "forward" and self.overrides.get(sensor) is not False
                if start < end and elapsed >= arrival and not (sensor_active or automatic_arrival):
                    return hold(arrival, f"等待模拟 {sensor}=1")
                if elapsed >= arrival:
                    outputs.update({motor: False, sensor: True})
            elif step.kind == "plc_wait_input" and step.address and start < end:
                expected = step.active is not False
                if bool(read(step.address, step.address == stop_signal)) != expected:
                    return hold(max(start, cursor), f"等待模拟 {step.address}={int(expected)}")
            elif step.kind == "plc_set_output" and step.address:
                outputs[step.address] = bool(step.active)
            elif step.kind.startswith("set_") and step.active is not None:
                address = step.outputAddress or step.inputAddress
                if address:
                    outputs[address] = step.active
            elif (step.kind == "abb_inspect_camera" and
                  elapsed >= cursor + (end - cursor) * PROCESS["blueprintCaptureProgress"]):
                requested = read(vision_signals["trigger"], True)
                at_inspection = self.overrides.get(start_signal, 4) == 4
                if not (requested and at_inspection) and index not in self.blueprint_captured_steps and start < end:
                    reason = "等待模拟 M10.7 拍照请求" if at_inspection else f"等待模拟 {start_signal}=4"
                    return hold(cursor + (end - cursor) * PROCESS["blueprintCaptureProgress"], reason)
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
                        return hold(cursor, "等待模拟质检完成及唯一的 OK / NG 结果")
                    self.blueprint_vision_decisions[index] = decision
                if pending_camera is not None:
                    self._queue_simulated_capture(pending_camera, decision)
                move_at = cursor + PROCESS["blueprintVisionMoveDelay"]
                if start < move_at and elapsed >= cursor + 1 and not read(vision_signals["internalDone"], True):
                    return hold(max(start, cursor + 1), "等待模拟 M10.0 视觉检测完成")
                if elapsed >= cursor + 1:
                    outputs[vision_signals["internalDone"]] = True
                if elapsed >= move_at and index not in self.blueprint_released_vision:
                    self._clear_simulated_vision_bits()
                    self.blueprint_released_vision.add(index)
                if decision == "ok":
                    placement = PROCESS["uvPlacementSignal"]
                    handoff = move_at + (end - move_at) * .65
                    if elapsed >= handoff and self.overrides.get(placement) is False:
                        return hold(max(start, handoff), f"等待模拟 {placement}=1")
                    if elapsed >= handoff:
                        outputs[placement] = True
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
        def read(key, default):
            address = vision_signals[key]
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
        self.blueprint_released_vision.clear()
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
            if mode in manual_robot_modes:
                return "manual"
        return "unknown"

    def _live_mode(self, _plc, now):
        return self._robot_mode(now)

    def _live_active(self, now):
        return bool(not self.io_debug_enabled and device_state(self.plc, now) == "online" and
                    not self._live_stopped and self._auto_cycle_id)

    @property
    def _awaiting_next_board(self):
        return bool(self._production_run and self._live_end and self._live_end["status"] in ("ok", "ng", "completed"))

    def _current_production_run(self, now):
        # A completed board can still receive its final inspection or routing receipts.
        self._expire_live(now)
        return self._production_run if self._live_active(now) or self._awaiting_next_board else None

    def _end_live_work(self):
        self._live_start_latched = False
        self._auto_started_at = None
        self._auto_cycle_id = None
        self._auto_source_stage = None
        self._manual_gantry_holding = False
        self._manual_robot_holding = False
        self._manual_robot_closed = None
        self._manual_robot_at_waste = None
        self._manual_infeed_ready = False
        self._manual_uv_loaded = False
        self._manual_stage_sources.clear()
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

    def _timestamp_cycle_id(self, prefix, stamp):
        # Call under the workcell lock. Consecutive jobs can start in the same millisecond.
        self._last_cycle_stamp = max(stamp, self._last_cycle_stamp + 1)
        started = datetime.fromtimestamp(stamp // 1000, BEIJING)
        return f"{prefix}-{self._last_cycle_stamp}-{started:%Y%m%d%H%M}"

    def _auto_plc(self, observation, previous, now, stamp):
        io = observation.io
        old_io = previous.io if previous else {}
        robot = self.abb[0] if device_state(self.abb, now) == "online" else None
        robot_state = robot.goShuchu if robot else None
        robot_io = (robot.io or {}) if robot else {}
        reported = observation.stage if observation.stage != self._auto_source_stage else None
        if self._auto_cycle_id is None:
            waiting_for_pickup = (self._live_end and (self._live_end["status"] == "completed" or
                                  self._live_end.get("source") == "manual-reject") and
                                  self._robot_mode(now) == "manual" and robot_state in (1, *ROBOT_ENDS))
            # A late ABB return to ready after fallback completion still belongs to the previous board.
            if self._live_stopped or (not (self._manual_gantry_holding or self._manual_robot_holding) and
                    (waiting_for_pickup or robot_state in (None, 0, 7, self._auto_blocked_state))):
                return observation
            source_id = observation.cycleId
            new_source = bool(source_id and source_id != self._auto_source_id and
                              (not self._live_end or source_id != self._live_end["cycleId"]))
            self._auto_cycle_id = source_id if new_source else self._timestamp_cycle_id("LIVE", stamp)
            if source_id:
                self._auto_source_id = source_id
            self._auto_started_at = now - (observation.elapsed if new_source else 0)
            self._live_start_latched = True
            self._production_started_ms = None
            self._live_end = None
            stage = ROBOT_STATES.get(robot_state, {}).get("stage") or (observation.stage if new_source else None)
            if self._manual_robot_holding and not stage:
                stage = "dispense"
        else:
            stage = previous.stage if previous else None
            if not self._live_stopped:
                stage = infer_stage(io, robot_io, stage, old_io, reported=reported, robot_state=robot_state)
        if observation.cycleId == self._auto_cycle_id:
            self._auto_started_at = min(self._auto_started_at, now - observation.elapsed)
        if observation.stage is not None:
            self._auto_source_stage = observation.stage
        return observation.model_copy(update={
            "running": True, "cycleId": self._auto_cycle_id,
            "stage": "gantry" if self._manual_gantry_holding else stage or "infeed",
            "elapsed": round(now - self._auto_started_at, 2),
        })

    def _manual_gantry_release(self, observation, previous):
        closed = observation.io.get("Q1.7")
        if self._manual_gantry_holding and closed == 0:
            self._manual_gantry_holding = False
            positions = observation.registers
            # The PLC can advance the programmed drop position in the same scan as the release.
            targets = [positions]
            if previous and previous.io.get("Q1.7") == 1:
                targets.append(previous.registers)
            return any(gantry_at_position(positions, target, gantry_drop_coordinates) and
                       "VD900" in target and abs(positions["VD702"] - target["VD900"]) > gantry_position_tolerance_mm
                       for target in targets)
        if (closed == 1 and previous and previous.io.get("Q1.7") == 0 and
                (observation.io.get(conveyor_arrival["uv"]) or previous.io.get(conveyor_arrival["uv"])) and
                gantry_at_position(observation.registers, observation.registers, gantry_pick_coordinates)):
            self._manual_gantry_holding = True
        return False

    def _manual_reject_release(self, observation, now):
        at_waste = manual_reject_zone(observation, "release")
        if not at_waste:
            self._manual_robot_at_waste = None
        if observation.gripperFresh is False:
            return False
        level = (observation.io or {}).get(ROBOT_GRIPPER["address"])
        if level is None:
            return False
        closed = level == ROBOT_GRIPPER["closedLevel"]
        was_closed = self._manual_robot_closed
        self._manual_robot_closed = closed
        if not closed:
            held_at_waste = self._manual_robot_at_waste
            delivered = (self._manual_robot_holding and held_at_waste is not None and
                         now - held_at_waste <= sample_timeout)
            self._manual_robot_holding = False
            self._manual_robot_at_waste = None
            return delivered
        if self._manual_robot_holding and at_waste:
            self._manual_robot_at_waste = now
        elif was_closed is False and self._manual_infeed_ready and manual_reject_zone(observation, "pickup"):
            self._manual_robot_holding = True
            self._manual_infeed_ready = False
        return False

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
        if address.startswith(f"{ROBOT_STATE_SIGNAL}="):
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

        if kind in ("plc_wait_input", "plc_set_output", "robot_set_do") and addr in POINTS:
            return ([addr], bool(step.active if step.active is not None else True), [])
        if kind == "automatic_ready":
            return ([f"{ROBOT_STATE_SIGNAL}=1"], True, [])
        if kind == "infeed_to_infrared":
            return ([conveyor_arrival["infeed"]], True, [])
        if kind == "abb_pick_and_dispense":
            return ([ROBOT_GRIPPER["address"], "DO10_3"], bool(ROBOT_GRIPPER["closedLevel"]), [])
        if kind == "set_robot_gripper":
            closed = step.active if step.active is not None else True
            return ([ROBOT_GRIPPER["address"]], closed == bool(ROBOT_GRIPPER["closedLevel"]), [])
        if kind == "abb_inspect_camera":
            return ([f"{ROBOT_STATE_SIGNAL}=4", vision_signals["trigger"]], True, [])
        if kind in ("abb_place_to_uv", vision_route):
            return ([vision_signals["internalDone"]], True, [])
        if kind == "uv_convey_and_cure":
            return (["Q8.4"], True, [])
        if kind == "uv_convey_to_infrared":
            return (["Q8.7"], True, [conveyor_arrival["uv"]])
        if kind == "gantry_pick_pcb":
            return (["Q1.7"], True, [])
        if kind == "gantry_place_finished":
            return ([f"{ROBOT_STATE_SIGNAL}=5"], True, [])
        if kind.startswith("set_"):
            target_addrs = [a for a in (out_addr, in_addr, addr) if a]
            return (target_addrs, bool(step.active if step.active is not None else True), [])
        return ([], True, [])

    def _read_signal(self, address, plc_io, robot_io):
        if address.startswith(f"{ROBOT_STATE_SIGNAL}="):
            return bool(robot_io.get(address))
        source = robot_io if self._is_robot_address(address) else plc_io
        if address not in source:
            return None
        return bool(source[address])

    def _match_step_trigger(self, step, plc_io, robot_io):
        triggers, expected, _ = self._step_plc_rules(step)
        if not triggers:
            return "自动推进"
        if step.kind == "abb_inspect_camera" and not all(self._read_signal(a, plc_io, robot_io) for a in triggers):
            return None
        for address in triggers:
            current = self._read_signal(address, plc_io, robot_io)
            signal_expected = True if step.kind == "abb_pick_and_dispense" and address == "DO10_3" else expected
            if current is None or current != signal_expected:
                continue
            return self._format_signal(address, signal_expected)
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
            robot_io = {**(abb.io or {}), **{f"{ROBOT_STATE_SIGNAL}={state}": abb.goShuchu == state for state in (1, 4, 5)}}

        # A completed blueprint can start again only for a new workpiece.
        if self.plc_bp_state == "completed":
            new_cycle = bool(plc_obs and plc_obs.cycleId and plc_obs.cycleId != self.plc_bp_cycle_id)
            if new_cycle:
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
            matched = self._match_step_trigger(step, plc_io, robot_io)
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
            self._save(self.settings.model_copy(update={"blueprint": blueprint}))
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
            if action == "resume" and self.overrides.get(stop_signal) is False:
                raise ValueError("模拟 I0.0 为 0，解除急停后可继续。")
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
            return self._live_active(time.monotonic())

    def _expire_live(self, now):
        plc_online = device_state(self.plc, now) == "online"
        if not plc_online:
            self.live_capture_id = self._camera_visit = None
            if self._auto_cycle_id:
                self._end_live_work()
        if not plc_online or self._robot_mode(now) != "manual":
            self._manual_gantry_holding = False
            self._manual_robot_holding = False
            self._manual_robot_closed = None
            self._manual_robot_at_waste = None
            self._manual_infeed_ready = False
            self._manual_infeed_level = None
            self._manual_uv_loaded = False
            self._manual_stage_sources.clear()
            self.manual_overrides.clear()

    def _archive_live(self, device, plc, observation, now, stamp, elapsed, end_status=None):
        if not self.archive:
            return
        self._production_archiving = True
        try:
            self.archive.record(device, plc, observation, now, stamp, elapsed=elapsed, end_status=end_status)
        except (ArchiveError, OSError):
            self._log_archive_failure()
        else:
            self._archive_failed = False

    def _live_elapsed(self, now):
        if self._auto_started_at is not None:
            return round(now - self._auto_started_at, 2)
        plc, observed_at = self.plc
        return round(plc.elapsed + now - observed_at, 2)

    def _finish_live_board(self, observation, now, stamp, status, *, source=None):
        previous = self.plc[0]
        elapsed = self._live_elapsed(now)
        if observation.cycleId == previous.cycleId:
            elapsed = max(elapsed, observation.elapsed)
        terminal = observation.model_copy(update={
            "running": False, "cycleId": previous.cycleId, "stage": previous.stage, "elapsed": elapsed,
        })
        self._archive_live("plc", terminal, terminal, now, stamp, elapsed, end_status=status)
        self._live_end = {"cycleId": previous.cycleId, "status": status, "elapsed": elapsed, "observedAtMs": stamp}
        if source:
            self._live_end["source"] = source
        self._announce_operation(workpiece_end_speech[status], stamp)
        self._auto_cycle_id = self._auto_started_at = None
        self._manual_gantry_holding = False
        self._manual_robot_holding = False
        self._manual_robot_at_waste = None
        self._manual_infeed_ready = False
        self._manual_uv_loaded = False
        self._manual_stage_sources.clear()
        self.inspection_token = None
        self._clear_bound_camera_trigger()
        if self.plc_bp_state != "idle" or self.plc_bp_waiting_for:
            self._reset_plc_blueprint()

    def _clear_bound_camera_trigger(self):
        if self._camera_visit is not None:
            self.live_capture_id = self._camera_visit = None

    def _active_camera_trigger(self, now):
        if (self._live_active(now) and device_state(self.abb, now) == "online" and
                self.abb[0].goShuchu == 4):
            return self.live_capture_id
        return None

    def _update_camera_trigger(self, now):
        plc = self.plc[0]
        capture_requested = plc.io.get(vision_signals["trigger"], False)
        if (self.inspection_token and self._camera_visit != self.inspection_token and
                not self._live_stopped and capture_requested and
                device_state(self.abb, now) == "online" and
                self.abb[0].goShuchu == 4):
            self.live_capture_id = str(uuid4())
            self._camera_visit = self.inspection_token
            self._camera_manual_review = self._robot_mode(now) == "manual"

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
                self._plc_source = observation
                if stop_signal in observation.io:
                    self._live_stopped = observation.io[stop_signal] == stop_active_level
                manual = self._robot_mode(now) == "manual"
                arrived = observation.io.get(conveyor_arrival["infeed"])
                arrival_edge = bool(arrived and not self._manual_infeed_level)
                if manual and arrived is not None:
                    if arrival_edge:
                        self._manual_infeed_ready = True
                    self._manual_infeed_level = arrived
                if self._live_stopped:
                    self._auto_blocked_state = self._robot_level
                    if was_active:
                        self._finish_live_board(observation, now, stamp, "stopped")
                    self._end_live_work()
                elif manual and self._manual_gantry_release(observation, previous) and was_active:
                    self._auto_blocked_state = self._robot_level
                    self._finish_live_board(observation, now, stamp, "completed")
                else:
                    observation = self._auto_plc(observation, previous, now, stamp)
                if previous and previous.cycleId != observation.cycleId:
                    self.inspection_token = None
                    self._clear_bound_camera_trigger()
                self.plc = (observation, now)
                if manual and not self._live_stopped:
                    self._announce_manual_plc_stage(observation, previous, arrival_edge, now, stamp)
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
                manual = self._robot_mode(now) == "manual"
                robot_state = observation.goShuchu
                previous_spoken_state = self._robot_level
                previous_robot_state = self._robot_level if now - self._robot_level_at <= sample_timeout else None
                changed = robot_state is not None and robot_state != previous_robot_state
                if changed and robot_state in ROBOT_ENDS:
                    self._vision_reset_marker = self.sequence + 1
                    self.live_capture_id = None
                if robot_state is not None:
                    self._robot_level, self._robot_level_at = robot_state, now
                    if self._live_stopped:
                        self._auto_blocked_state = robot_state
                    elif robot_state != self._auto_blocked_state:
                        self._auto_blocked_state = None
                if device_state(self.plc, now) == "online" and not self._live_stopped:
                    plc, plc_at = self.plc
                    was_holding = self._manual_robot_holding
                    reject_release = manual and self._manual_reject_release(observation, now)
                    if self._live_active(now):
                        result = ROBOT_ENDS.get(previous_robot_state) if robot_state == 1 else None
                        if result or reject_release:
                            self._auto_blocked_state = self._robot_level
                            self._archive_live("abb", plc, observation, now, stamp, self._live_elapsed(now))
                            self._finish_live_board(plc, now, stamp, result or "ng",
                                                    source="manual-reject" if not result else None)
                        elif not self._manual_gantry_holding:
                            stage = infer_stage(plc.io, observation.io or {}, plc.stage, plc.io, prev_robot_io,
                                                robot_state=robot_state)
                            if stage != plc.stage:
                                self.plc = (plc.model_copy(update={"stage": stage}), plc_at)
                    else:
                        self.plc = (self._auto_plc(self._plc_source, plc, now, stamp), plc_at)
                    if manual and robot_state is None and self._live_active(now):
                        if self._manual_robot_holding and not was_holding:
                            self._announce_manual_stage("pickup", stamp)
                        if observation.dispenseFresh is not False and (observation.io or {}).get("DO10_3"):
                            self._announce_manual_stage("dispense", stamp)
                self._announce_robot_stage(robot_state, previous_spoken_state, stamp, manual=manual)
            self.sequence += 1
            if self._live_active(now):
                self._live_end = None
                if self._production_run is None:
                    self._production_run = uuid4().hex
                if self._production_started_ms is None:
                    self._production_started_ms = stamp
                plc = self.plc[0]
                if device_state(self.abb, now) == "online" and self.abb[0].goShuchu == 4:
                    if not self.inspection_token:
                        self.inspection_token = uuid4().hex
                else:
                    self.inspection_token = None
                    self._clear_bound_camera_trigger()
                elapsed = self._live_elapsed(now) if device == "abb" else plc.elapsed
                self._archive_live(device, plc, observation, now, stamp, elapsed)
                self._update_camera_trigger(now)
            self._advance_plc_blueprint(now)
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
            trigger = self._active_camera_trigger(now)
            robot_mode = self._robot_mode(now)
            if self._live_active(now) and self.inspection_token:
                plc = self.plc[0]
                manual_review = self._camera_manual_review if self.live_capture_id else robot_mode == "manual"
                return {"mode": "bound", "token": self.inspection_token, "cycleId": plc.cycleId, "elapsed": plc.elapsed,
                        "triggerId": trigger, "traceStartMs": self._production_started_ms,
                        "manualReview": manual_review, "automatic": robot_mode == "auto" and not manual_review}
            if self.io_debug_enabled or self.plc is None or robot_mode == "manual" or trigger:
                return {"mode": "standalone", "token": "standalone", "cycleId": None, "elapsed": None,
                        "triggerId": trigger, "manualReview": robot_mode == "manual"}
            reason = "PLC 数据已超时" if state != "online" else "工件未处于运行中的质检工序"
            return {"mode": "unavailable", "token": None, "cycleId": None, "elapsed": None, "reason": reason}

    def vision_target(self):
        with self.lock:
            now = time.monotonic()
            if self.inspection_token and self._active_camera_trigger(now):
                return self.plc[0].cycleId, self.inspection_token
            return None

    def vision_reset_marker(self):
        with self.lock:
            now = time.monotonic()
            if (not self.io_debug_enabled and device_state(self.plc, now) == "online" and
                    not self._live_stopped):
                return self._vision_reset_marker
            return None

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
        plan_valid = bool(plan) and len(plan) == len(linked) and len(required) == sum(bool(entry.input) + bool(entry.output) for entry in plan)
        signal_addresses = (set(plc.io) | set(plc.registers) if plc else set()) | set((abb.io or {}) if abb else ())
        missing = sorted(required - signal_addresses) if plc else []
        unlinked = plc.stage if plan and plc and plc.running and plc.stage not in linked else None
        ready = bool(plc and abb and (not plan or (plan_valid and not missing and unlinked is None)))
        live_points = []
        for point in self.settings.ioPoints:
            robot_point = bool(robot_signal_pattern.fullmatch(point.address))
            plc_value = plc.io.get(point.address, plc.registers.get(point.address)) if plc and not robot_point else None
            robot_value = (abb.io or {}).get(point.address) if abb and robot_point else None
            live_points.append({
                **point.model_dump(),
                "plcValue": plc_value if plc_register_pattern.fullmatch(point.address) or plc_value is None else bool(plc_value),
                "robotValue": None if robot_value is None else bool(robot_value),
                "override": None,
                "active": bool(robot_value if robot_point else plc_value),
            })
        bp_elapsed = self._blueprint_current_elapsed(now) if self.io_debug_enabled else 0
        blueprint_points = [
            {"action": "workcell-start", "address": start_signal, "plcValue": None,
             "override": self.overrides.get(start_signal), "active": bool(self.overrides.get(start_signal))},
        ]
        blueprint_points.extend(
            {**point.model_dump(), "plcValue": None, "override": self.overrides.get(point.address),
             "active": bool(self.overrides.get(point.address, point.address == stop_signal))}
            for point in simulation_points
        )
        total_duration = self._blueprint_total_duration()
        blueprint_payload = self.settings.blueprint.model_dump() if self.settings.blueprint else None
        if self.io_debug_enabled:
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
                    "abb": _enrich_abb({
                        **abb.model_dump(exclude={"running"}, exclude_none=True),
                        "observedAtMs": self.last_packet_ms.get("abb"),
                    }),
                    "captures": [],
                }
            abb_live = None
            if status["abb"] == "online":
                abb_live = _enrich_abb({
                    **self.abb[0].model_dump(exclude_none=True),
                    "observedAtMs": self.last_packet_ms.get("abb"),
                })
            sent_at = round(time.time() * 1000)
            return {
                "type": "snapshot", "lineId": PROCESS["line"], "source": "live",
                "sentAt": sent_at,
                "operation": "running" if status["liveRunning"] else "idle",
                "frame": frame, "statistics": None, "workcell": status,
                "qualityAnnouncements": [event for event in self._quality_events.values() if event],
                "operationAnnouncements": [event for event in self._operation_announcements
                                           if sent_at - event["observedAtMs"] < 60_000],
                "liveCaptureId": self._active_camera_trigger(time.monotonic()),
                "simulationCaptureId": next(iter(self._simulation_photos), None) if self.io_debug_enabled else None,
                "plcIO": self.plc[0].io if status["plc"] == "online" else None,
                "plcRegisters": self.plc[0].registers if status["plc"] == "online" else None,
                "abbTcp": {"tcpM": self.abb[0].tcpM, "observedAtMs": self.last_packet_ms["abb"]}
                if status["abb"] == "online" and not status["ioDebugEnabled"] and "abb" in self.last_packet_ms else None,
                "robotIO": (self.abb[0].io if status["abb"] == "online" and self.abb[0].io is not None else None),
                "abbLive": abb_live,
            }
