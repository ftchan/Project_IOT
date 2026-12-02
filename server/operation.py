"""Live PLC/ABB observations and I/O bindings for the monitor."""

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

PROCESS = json.loads((Path(__file__).resolve().parents[1] / "shared/process.json").read_text(encoding="utf-8"))
stages = {step["id"]: index for index, step in enumerate(PROCESS["steps"])}
io_actions = {action["id"] for action in PROCESS["ioActions"]}
conveyor_arrival = PROCESS["conveyorArrival"]
address_pattern = re.compile(r"[IQ]\d{1,5}\.[0-7]")
plc_signal_pattern = re.compile(r"[IQMV]\d{1,5}\.[0-7]")
plc_register_pattern = re.compile(r"[MV][BWD]\d{1,5}")
robot_signal_pattern = re.compile(r"D[IO]\d{1,3}_\d{1,2}")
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
    output: str = Field(pattern=r"^(?:Q\d{1,5}\.[0-7])?$")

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

    address: str = Field(pattern=r"^[IQ]\d{1,5}\.[0-7]$")
    action: str

    @field_validator("address")
    @classmethod
    def canonical_address(cls, value):
        return normalize_address(value)

    @field_validator("action")
    @classmethod
    def known_action(cls, value):
        if value not in io_actions:
            raise ValueError("全景动作无效")
        return value


class IoOverride(BaseModel):
    model_config = ConfigDict(extra="forbid")

    value: StrictBool | None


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
    target: str | None = Field(default=None, max_length=64)

    @model_validator(mode="after")
    def update_conveyor_arrival(self):
        if self.kind in ("infeed_to_infrared", "set_infeed_sensor") and self.inputAddress in (None, "I2.2"):
            self.inputAddress = conveyor_arrival["infeed"]
        if self.kind in ("uv_convey_to_infrared", "set_uv_sensor") and self.inputAddress in (None, "I1.7"):
            self.inputAddress = conveyor_arrival["uv"]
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
    conveyorDirections: ConveyorDirections = Field(default_factory=ConveyorDirections)
    blueprint: BlueprintProgramModel | None = None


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
    io: dict[str, Signal] | None = Field(default=None, max_length=128)
    signals: list[AbbSignal] | None = Field(default=None, max_length=512)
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


def device_state(observation, now):
    if observation is None:
        return "waiting"
    return "online" if now - observation[1] <= sample_timeout else "stale"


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
        self.sequence = 0
        self.io_debug_enabled = False
        self.overrides = {}
        self.blueprint_run_state = "idle"
        self.blueprint_run_id = 0
        self.blueprint_started_at = 0.0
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
        # Earlier versions stored a selectable mode alongside the bindings.
        self.settings = WorkcellSettings.model_validate({**saved, "mode": "live"})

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

    def add_io_point(self, point):
        with self.lock:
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
            if self.io_debug_enabled != enabled:
                self.io_debug_enabled = enabled
                self.inspection_token = None
                self.overrides.clear()
                if not enabled and self.blueprint_run_state != "idle":
                    self.blueprint_run_state = "idle"
                    self.blueprint_elapsed = 0.0
                    self.blueprint_run_id += 1

    def set_conveyor_directions(self, request):
        with self.lock:
            updates = {
                key: value
                for key, value in (("infeed", request.infeed), ("uv", request.uv))
                if value is not None
            }
            if updates:
                directions = self.settings.conveyorDirections.model_copy(update=updates)
                self._save(self.settings.model_copy(update={"conveyorDirections": directions}))
            return self._status(time.monotonic())

    def set_io_override(self, address, value):
        with self.lock:
            if not self.io_debug_enabled:
                raise ValueError("请先开启 IO调试。")
            if not any(point.address == address for point in self.settings.ioPoints):
                raise KeyError(address)
            if value is None:
                self.overrides.pop(address, None)
            else:
                self.overrides[address] = value

    def remove_io_point(self, address):
        with self.lock:
            points = [point for point in self.settings.ioPoints if point.address != address]
            self._save(self.settings.model_copy(update={"ioPoints": points}))
            self.overrides.pop(address, None)

    def _blueprint_total_duration(self):
        blueprint = self.settings.blueprint
        if not blueprint or not blueprint.steps:
            return 0.0
        return sum(max(0.2, float(step.duration)) for step in blueprint.steps)

    def _blueprint_current_elapsed(self, now):
        total = self._blueprint_total_duration()
        if total <= 0 or self.blueprint_run_state == "idle":
            return 0.0
        if self.blueprint_run_state != "running":
            return min(total, max(0.0, self.blueprint_elapsed))
        elapsed = self.blueprint_elapsed + max(0.0, now - self.blueprint_started_at) * self.blueprint_speed
        if self.blueprint_loop:
            return elapsed % total
        if elapsed >= total:
            self.blueprint_elapsed = total
            self.blueprint_run_state = "completed"
            return total
        return elapsed

    def _reset_plc_blueprint(self):
        self.plc_bp_state = "idle"
        self.plc_bp_step_index = 0
        self.plc_bp_step_started_at = 0.0
        self.plc_bp_step_elapsed = 0.0
        self.plc_bp_waiting_for = None
        self.plc_bp_triggered_by = None
        self.plc_bp_run_id += 1

    @staticmethod
    def _is_robot_address(address):
        return bool(address and robot_signal_pattern.fullmatch(address))

    @classmethod
    def _format_signal(cls, address, expected=None):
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
            completes = [a for a in (in_addr, conveyor_arrival["infeed"]) if a]
            return (list(dict.fromkeys(triggers)), True, list(dict.fromkeys(completes)))
        if kind == "abb_pick_and_dispense":
            triggers = [a for a in (out_addr, "DO10_3", "DO10_4", "DI10_6", "Q1.6", "Q12.4", "I1.3") if a]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind == "abb_inspect_camera":
            triggers = [a for a in (out_addr, "Q1.5", "Q2.0", "DI10_14", "M10.0", "M10.4", "M10.7") if a]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind == "abb_place_to_uv":
            triggers = [a for a in (in_addr, "I3.6", "DO10_5", "M11.1") if a]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind == "uv_convey_and_cure":
            triggers = [a for a in (out_addr, "Q8.4", "Q8.7", "M12.0", "M12.1") if a]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind == "uv_convey_to_infrared":
            triggers = [a for a in (out_addr, "Q8.7", "M12.1", in_addr, conveyor_arrival["uv"]) if a]
            completes = [a for a in (in_addr, conveyor_arrival["uv"]) if a]
            return (list(dict.fromkeys(triggers)), True, list(dict.fromkeys(completes)))
        if kind == "gantry_pick_pcb":
            triggers = [a for a in (out_addr, "Q1.7", "M10.3", "M12.2", "Q0.0", "Q0.1", conveyor_arrival["uv"], "I2.0") if a]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind == "gantry_place_finished":
            triggers = [a for a in (out_addr, "Q1.7", "M10.3", "Q0.0", "Q0.1", "I2.1") if a]
            return (list(dict.fromkeys(triggers)), True, [])
        if kind.startswith("set_"):
            target_addrs = [a for a in (out_addr, in_addr, addr) if a]
            return (target_addrs, bool(step.active if step.active is not None else True), [])
        return ([], True, [])

    def _read_signal(self, address, plc_io, robot_io):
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
        if step.stage and plc_obs and plc_obs.running and plc_obs.stage == step.stage and not require_rising:
            return f"工序 {step.stage}"
        return None

    def _advance_plc_blueprint(self, now):
        blueprint = self.settings.blueprint
        if self.io_debug_enabled or not blueprint or not blueprint.steps:
            return None
        plc_online = device_state(self.plc, now) == "online"
        abb_online = device_state(self.abb, now) == "online"
        steps = blueprint.steps
        total = self._blueprint_total_duration()
        if not plc_online and not abb_online:
            return {
                "mode": "plc",
                "state": "idle",
                "runId": self.plc_bp_run_id,
                "loop": False,
                "speed": 1.0,
                "elapsed": 0.0,
                "totalDuration": round(total, 3),
                "stepCount": len(steps),
                "stepIndex": 0,
                "stepElapsed": 0.0,
                "waitingFor": "等待 PLC / 机器人在线信号",
                "triggeredBy": None,
            }

        plc_obs = self.plc[0] if plc_online else None
        plc_io = plc_obs.io if plc_obs else {}
        robot_io = (self.abb[0].io or {}) if abb_online else {}

        # Emergency stop (PLC I0.0 = 1) pauses real workcell blueprint immediately.
        if bool(plc_io.get("I0.0", False)):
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
            updates = {"blueprint": request.blueprint}
            if request.plan is not None:
                updates["plan"] = request.plan
            self._save(self.settings.model_copy(update=updates))
            self.blueprint_loop = bool(request.blueprint.loop)
            self._reset_plc_blueprint()
            if not request.blueprint.steps:
                self.blueprint_run_state = "idle"
                self.blueprint_elapsed = 0.0
            elif self.blueprint_run_state == "running":
                # Keep running cleanly from the updated blueprint steps.
                self.blueprint_run_id += 1
                self.blueprint_elapsed = 0.0
                self.blueprint_started_at = now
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
                self.blueprint_run_id += 1
                self.blueprint_elapsed = 0.0
                self.blueprint_started_at = now
                self.blueprint_run_state = "running"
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
                    self.blueprint_run_id += 1
                    self.blueprint_elapsed = 0.0
                    self.blueprint_started_at = now
                    self.blueprint_run_state = "running"
            elif action in ("stop", "reset"):
                self.blueprint_run_state = "idle"
                self.blueprint_elapsed = 0.0
                self.blueprint_run_id += 1
            return self._status(now)

    def observe(self, device, observation):
        with self.lock:
            now = time.monotonic()
            stamp = round(time.time() * 1000)
            former = self.plc if device == "plc" else self.abb
            if device_state(former, now) == "stale":
                episode = self.interruptions.get(device)
                if episode is None or episode["recoveredAtMs"] is not None:
                    episode = {"lastPacketAtMs": self.last_packet_ms.get(device), "detectedAtMs": None, "delayMs": None}
                self.interruptions[device] = {**episode, "recoveredAtMs": stamp}
            self.last_packet_ms[device] = stamp
            received = (observation, now)
            if device == "plc":
                previous = self.plc[0] if device_state(self.plc, now) == "online" else None
                if self.io_debug_enabled or not observation.running or observation.stage != "inspect":
                    self.inspection_token = None
                elif not self.inspection_token or not previous or previous.cycleId != observation.cycleId:
                    self.inspection_token = uuid4().hex
                prev_io = dict(self.plc[0].io) if self.plc else {}
                self.plc = received
                self.plc_last_io = prev_io
                if not self.io_debug_enabled:
                    self._advance_plc_blueprint(now)
                    self.plc_last_io = dict(observation.io)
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
                if observation.programRevision is None and self.abb_program:
                    observation = observation.model_copy(update={"programRevision": self.abb_program["revision"]})
                prev_robot_io = dict(self.abb[0].io or {}) if self.abb else {}
                self.abb = (observation, now)
                self.abb_last_io = prev_robot_io
                if not self.io_debug_enabled:
                    self._advance_plc_blueprint(now)
                    self.abb_last_io = dict(observation.io or {})
            self.sequence += 1
            if self.archive and device_state(self.plc, now) == "online":
                try:
                    self.archive.record(device, self.plc[0], observation, now, round(time.time() * 1000))
                except (ArchiveError, OSError):
                    # Keep monitor telemetry available while storage is temporarily unavailable.
                    if not self._archive_failed:
                        logging.getLogger(__name__).exception("Could not archive workcell observations")
                    self._archive_failed = True
                else:
                    self._archive_failed = False

    def set_abb_program(self, program: AbbProgramSource):
        with self.lock:
            self.abb_program = program.model_dump()
            return dict(self.abb_program)

    def get_abb_program(self):
        with self.lock:
            return dict(self.abb_program) if self.abb_program else None

    def capture_context(self):
        with self.lock:
            if self.io_debug_enabled or self.plc is None:
                return {"mode": "standalone", "token": "standalone", "cycleId": None, "elapsed": None}
            state = device_state(self.plc, time.monotonic())
            if state != "online" or not self.inspection_token:
                reason = "PLC 数据已超时" if state != "online" else "工件未处于运行中的质检工序"
                return {"mode": "unavailable", "token": None, "cycleId": None, "elapsed": None, "reason": reason}
            plc = self.plc[0]
            return {"mode": "bound", "token": self.inspection_token, "cycleId": plc.cycleId, "elapsed": plc.elapsed}

    def status(self):
        with self.lock:
            return self._status(time.monotonic())

    def _status(self, now):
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
        plan_valid, missing, unlinked = None, [], None
        if not self.io_debug_enabled:
            linked = {entry.stage for entry in plan}
            plan_valid = bool(plan) and len(plan) == len(linked) and len(required) == 2 * len(plan)
            missing = sorted(required - plc.io.keys()) if plc else []
            unlinked = plc.stage if plc and plc.running and plc.stage not in linked else None
        points_ready = self.io_debug_enabled or (plan_valid and not missing and unlinked is None)
        ready = bool(plc and abb and points_ready)
        io_points = []
        infeed_blocked = plc is not None and any(plc.io.get(address) for address in conveyor_arrival.values())
        for point in self.settings.ioPoints:
            plc_value = plc.io.get(point.address) if plc and not self.io_debug_enabled else None
            override = self.overrides.get(point.address) if self.io_debug_enabled else None
            active = override if override is not None else bool(plc_value)
            io_points.append({
                **point.model_dump(),
                "plcValue": None if plc_value is None else bool(plc_value),
                "override": override,
                "active": active and not (point.action == "infeed-belt" and not self.io_debug_enabled and infeed_blocked),
            })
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
                "waitingFor": None,
                "triggeredBy": None,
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
                "totalDuration": round(total_duration, 3),
                "stepCount": len(self.settings.blueprint.steps) if self.settings.blueprint else 0,
                "stepIndex": 0,
                "stepElapsed": 0.0,
                "waitingFor": None,
                "triggeredBy": None,
            }
        return {
            "mode": "live",
            "plc": plc_state,
            "abb": abb_state,
            "planValid": plan_valid,
            "plan": [entry.model_dump() for entry in plan],
            "pointCount": len(required),
            "missingPoints": missing,
            "unlinkedStage": unlinked,
            "liveReady": ready,
            "interruptions": dict(self.interruptions),
            "liveRunning": bool(ready and plc.running and abb.running),
            "ioDebugEnabled": self.io_debug_enabled,
            "ioPoints": io_points,
            "conveyorDirections": self.settings.conveyorDirections.model_dump(),
            "blueprint": blueprint_payload,
            "blueprintRun": blueprint_run,
        }

    def snapshot(self):
        with self.lock:
            status = self._status(time.monotonic())
            def _enrich_abb(payload: dict) -> dict:
                if self.abb_program:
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
            if status["liveReady"]:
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
                "operation": "running" if status["liveRunning"] else "idle",
                "frame": frame, "statistics": None, "workcell": status,
                "plcIO": self.plc[0].io if status["plc"] == "online" else None,
                "plcRegisters": self.plc[0].registers if status["plc"] == "online" else None,
                "abbTcp": {"tcpM": self.abb[0].tcpM, "observedAtMs": self.last_packet_ms["abb"]}
                if status["abb"] == "online" and not status["ioDebugEnabled"] and "abb" in self.last_packet_ms else None,
                "robotIO": (self.abb[0].io if status["abb"] == "online" and self.abb[0].io is not None else None),
                "abbLive": abb_live,
            }
