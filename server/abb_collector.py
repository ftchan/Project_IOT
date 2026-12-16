"""Live Robot Web Services (RWS 1.0) collector and RAPID source synchronizer."""

from hashlib import sha256
from http.client import HTTPException as HTTPProtocolError
from http.cookiejar import CookieJar
import json
import logging
import math
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
from threading import Condition, Event, Lock, Thread
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import (
    BaseHandler,
    HTTPCookieProcessor,
    HTTPDigestAuthHandler,
    HTTPPasswordMgrWithDefaultRealm,
    ProxyHandler,
    Request,
    build_opener,
)
from xml.etree import ElementTree

from fastapi import APIRouter, Depends, HTTPException
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, StrictBool

from .local_access import require_local
from .operation import (
    AbbObservation,
    AbbProgramSource,
    AbbSignal,
    PROCESS,
    manual_robot_modes,
    robot_io_aliases,
    robot_io_from_signals,
)
from .workcell_io import ROBOT_GRIPPER, ROBOT_STATE_SIGNAL, robot_state_from_signals

manual_live_outputs = (ROBOT_GRIPPER["address"], "DO10_3")
ROOT = Path(__file__).resolve().parents[1]
LINE = PROCESS["line"]
DEFAULT_ABB_URL = "http://192.168.125.1"
RWS_TIMEOUT = 2.2
RWS_OPTIONAL_TIMEOUT = 0.25
RWS_SAMPLE_BUDGET = 1.0
SOURCE_MODES = ("AUTO", *manual_robot_modes)
SOURCE_REFRESH_INTERVAL = 10.0
MANUAL_OUTPUT_INTERVAL = 0.12
MAX_RWS_BYTES = 2 * 1024 * 1024
MIN_MOTION_INTERVAL = 0.4
IDLE_MOTION_INTERVAL = 1.2
TRACE_MOTION_INTERVAL = 0.05
# ABB RWS SYS_CTRL_E_{UAS_REJECT,DENIED,RESOURCE_HELD,MODE_REJECT,MASTER_REJECT}.
RWS_DENIAL = re.compile(rb"(?<!\d)(?:20051|-10734458(?:67|63|62|60|59))(?!\d)")


class AbbCollectorConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    enabled: StrictBool = True
    url: str = Field(default=DEFAULT_ABB_URL, min_length=1, max_length=2048)
    user: str = Field(default="Default User", max_length=128)
    password: str = Field(default="robotics", max_length=256)
    unit: str = Field(default="ROB_1", min_length=1, max_length=64)
    task: str = Field(default="T_ROB1", max_length=64)
    tool: str = Field(default="tool0", max_length=64)
    interval: FiniteFloat = Field(default=MIN_MOTION_INTERVAL, ge=0.08, le=2.0)


class AbbCollectorUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    enabled: StrictBool | None = None
    url: str | None = Field(default=None, min_length=1, max_length=2048)
    user: str | None = Field(default=None, max_length=128)
    password: str | None = Field(default=None, max_length=256)
    unit: str | None = Field(default=None, min_length=1, max_length=64)
    task: str | None = Field(default=None, max_length=64)
    tool: str | None = Field(default=None, max_length=64)
    interval: FiniteFloat | None = Field(default=None, ge=0.08, le=2.0)


def default_base_transform():
    """Map robot Z-up base coordinates (m) to the Three.js Y-up robot mount in shared/process.json."""
    base = PROCESS.get("robotBase", {})
    pos = base.get("position", [0.18, 0.718, -0.105])
    yaw = float(base.get("yaw", 0.0))
    c, s = math.cos(yaw), math.sin(yaw)
    # Map the controller's Z-up basis to Y-up, then apply the scene's mounting yaw.
    rotation = np.array(
        [
            [c, -s, 0.0],
            [0.0, 0.0, 1.0],
            [-s, -c, 0.0],
        ],
        dtype=float,
    )
    origin = np.asarray(pos, dtype=float)
    return rotation, origin


class RwsRequestTrace(BaseHandler):
    """Opt-in correlation with the pendant event log. Exclude credentials and payloads."""

    def http_request(self, request):
        logging.getLogger(__name__).warning(
            "%s RWS %s %s", time.strftime("%Y-%m-%d %H:%M:%S"), request.get_method(), urlsplit(request.full_url).path,
        )
        return request

    https_request = http_request


def build_rws_client(url: str, user: str = "", password: str = ""):
    parts = urlsplit(url)
    if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username:
        raise ValueError("机器人地址须为合法的 HTTP(S) URL，账号密码请在对应字段填写")
    handlers = [ProxyHandler({}), HTTPCookieProcessor(CookieJar())]
    if os.environ.get("IOT_ABB_TRACE_READS") == "1":
        handlers.append(RwsRequestTrace())
    if user:
        manager = HTTPPasswordMgrWithDefaultRealm()
        manager.add_password(None, url, user, password)
        handlers.append(HTTPDigestAuthHandler(manager))
    return build_opener(*handlers)


def rws_get(client, url: str, timeout: float = RWS_TIMEOUT) -> bytes:
    request = Request(url, headers={"Cache-Control": "no-cache"})
    try:
        with client.open(request, timeout=timeout) as response:
            data = response.read(MAX_RWS_BYTES + 1)
    except HTTPError as error:
        error.close()
        raise
    except HTTPProtocolError as error:
        raise URLError(f"RWS HTTP 响应不完整或格式无效（{type(error).__name__}）") from error
    if len(data) > MAX_RWS_BYTES:
        raise ValueError("机器人 RWS 响应超过 2 MiB 限制")
    return data


class RwsReadBudget:
    def __init__(self, client, deadline, denied, *, source=False, timeout_cap=RWS_OPTIONAL_TIMEOUT):
        self.timeout_cap = timeout_cap
        self.client = client
        self.deadline = deadline
        self.denied = denied
        self.source = source

    def open(self, request, timeout):
        path = urlsplit(request.full_url).path
        # A permission refusal also applies to alternate URLs for the same read.
        key = path
        if self.source:
            key = "source"
        elif "/rw/rapid/tasks/" in path or "/rw/rapid/modules" in path:
            key = "program"
        if key in self.denied:
            raise PermissionError(self.denied[key])
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("RWS optional reads reached the sample deadline")
        try:
            return self.client.open(request, timeout=min(timeout, self.timeout_cap, remaining))
        except HTTPError as error:
            try:
                code = RWS_DENIAL.search(error.read(8192))
            except (OSError, HTTPProtocolError):
                code = None
            if error.code != 403 and not code:
                raise
            error.close()
            detail = f"HTTP {error.code}" + (f"，ABB {code[0].decode()}" if code else "")
            message = f"{time.strftime('%Y-%m-%d %H:%M:%S')} 控制器拒绝 GET {path}（{detail}），本次连接已暂停该项读取。"
            self.denied[key] = message
            logging.getLogger(__name__).warning("%s", message)
            raise PermissionError(message) from error


def _parse_rws_items(raw: bytes, kind: str | None = None, title: str | None = None) -> list[dict[str, str]]:
    text = raw.decode("utf-8", errors="replace").strip()
    if not text:
        return []
    if text.startswith("{"):
        payload = json.loads(text)
        states = payload.get("_embedded", {}).get("_state", [])
        if not isinstance(states, list):
            states = payload.get("state", [])
        items = []
        for item in states:
            if not isinstance(item, dict):
                continue
            item_type = item.get("_type", "")
            item_title = item.get("_title", "")
            if kind and item_type and item_type != kind:
                continue
            if title is not None and item_title and item_title != title:
                continue
            fields = {k: str(v) for k, v in item.items() if not k.startswith("_") and v is not None}
            if item_title:
                fields["_title"] = item_title
            items.append(fields)
        return items
    root = ElementTree.fromstring(raw)
    items = []
    for row in root.findall(".//{*}li"):
        if kind and row.get("class") != kind:
            continue
        if title is not None and row.get("title") != title:
            continue
        fields = {el.get("class"): (el.text or "") for el in row.findall("{*}span") if el.get("class")}
        if row.get("title") and "_title" not in fields:
            fields["_title"] = row.get("title", "")
        items.append(fields)
    return items


def rws_state(client, url: str, kind: str, title: str | None = None, timeout: float = RWS_TIMEOUT) -> dict[str, str]:
    items = _parse_rws_items(rws_get(client, url, timeout=timeout), kind=kind, title=title)
    if not items:
        raise ValueError("控制器未返回 " + kind)
    return items[0]


def rws_optional_state(client, url: str, kind: str, title: str | None = None, timeout: float = RWS_TIMEOUT):
    try:
        return rws_state(client, url, kind, title=title, timeout=timeout)
    except (OSError, ValueError, ElementTree.ParseError):
        return None


def output_address(name):
    return robot_io_aliases.get(name.lower(), name.upper())


def rws_signal_path(row):
    title = row.get("_title", "").split("/")
    if len(title) == 3 and all(title):
        return "/".join(quote(part, safe="") for part in title)
    return None


def output_level(raw):
    try:
        level = float(raw)
    except ValueError:
        return {"true": 1, "high": 1, "on": 1, "false": 0, "low": 0, "off": 0}.get(raw.lower())
    return int(level) if level in (0, 1) else None


def rws_signals(client, base_url: str, timeout: float = RWS_TIMEOUT, *, cache=None,
                read_group_output=True) -> tuple[list[AbbSignal], dict[str, int]]:
    raw = rws_get(client, base_url + "/rw/iosystem/signals?json=1", timeout=timeout)
    rows = _parse_rws_items(raw)
    signals: list[AbbSignal] = []
    seen = set()
    if cache:
        cache.group_path = None
        cache.manual_output_paths.clear()
    for row in rows:
        sig_type = (row.get("type") or "").upper()
        name = (row.get("name") or row.get("_title") or "").strip()
        if sig_type not in {"DI", "DO", "GO"} or not name or name in seen:
            continue
        raw_val = (row.get("lvalue") or "").strip()
        if sig_type == "GO":
            if name.lower() == ROBOT_STATE_SIGNAL:
                if not read_group_output:
                    continue
                if cache:
                    cache.group_path = rws_signal_path(row)
            try:
                numeric = float(raw_val)
            except ValueError:
                continue
            if not math.isfinite(numeric) or not numeric.is_integer():
                continue
            seen.add(name)
            signals.append(AbbSignal(name=name, type="GO", value=int(numeric), category=(row.get("category") or "")[:80]))
            continue
        address = output_address(name)
        if sig_type == "DO" and address in manual_live_outputs:
            if cache and (path := rws_signal_path(row)):
                cache.manual_output_paths[address] = path
            bit = output_level(raw_val)
            if bit is None:
                continue
        else:
            try:
                numeric = int(round(float(raw_val)))
            except ValueError:
                numeric = 1 if raw_val.lower() in {"true", "high", "on"} else 0
            bit = 1 if numeric else 0
        seen.add(name)
        signals.append(AbbSignal(name=name, type=sig_type, value=bit, category=(row.get("category") or "")[:80]))
    signals.sort(key=lambda item: (0 if item.type == "DI" else 1, item.name.lower()))
    return signals[:512], robot_io_from_signals(signals)


def _extract_rapid_text(raw: bytes) -> str | None:
    decoded = raw.decode("utf-8", errors="replace")
    stripped = decoded.strip()
    if not stripped:
        return None
    if stripped.startswith("{"):
        try:
            payload = json.loads(stripped)
            for item in payload.get("_embedded", {}).get("_state", []):
                if isinstance(item, dict):
                    for key in ("module-text", "text", "source", "content"):
                        if isinstance(item.get(key), str) and item[key].strip():
                            return item[key]
        except json.JSONDecodeError:
            return None
        return None
    if stripped.startswith("<"):
        try:
            root = ElementTree.fromstring(raw)
            for span in root.findall(".//{*}span"):
                if span.get("class") in {"module-text", "rap-module-text", "text"} and span.text and span.text.strip():
                    # Preserve leading blank lines so 1-based line numbers align with RWS startline/beginposition.
                    return span.text
        except ElementTree.ParseError:
            pass
        return None
    if re.search(r"(?im)^\s*(?:MODULE|PROC|FUNC|TRAP|VAR|CONST|PERS)\b", decoded):
        return decoded
    return None


def complete_module(module, lines):
    # A range response can be a valid RAPID fragment even if its tail is missing.
    code = [line.lstrip("\ufeff").strip() for line in lines if line.strip() and not line.lstrip().startswith("!")]
    return bool(code and re.match(r"MODULE\s+" + re.escape(module) + r"(?=\s|\(|!|$)", code[0], re.I)
                and re.fullmatch(r"ENDMODULE\s*(?:!.*)?", code[-1], re.I)
                and not any("\ufffd" in line for line in lines))


def fetch_rapid_module(
    client,
    base_url: str,
    task: str,
    module: str,
    routine: str = "",
    program_name: str = "",
    *, live_complete=False,
) -> AbbProgramSource | None:
    if not task or not module:
        return None
    q_task = quote(task, safe="")
    q_mod = quote(module, safe="")
    candidates = [
        # RobotWare 6.04 live in-memory module text (requires startrow/startcol/endrow/endcol)
        f"{base_url}/rw/rapid/modules/{q_mod}?task={q_task}&startrow=1&startcol=1&endrow=9999&endcol=200",
        # Newer RobotWare 6.x RWS 1.0 module text paths
        f"{base_url}/rw/rapid/tasks/{q_task}/program/modules/{q_mod}?resource=module-text",
        f"{base_url}/rw/rapid/tasks/{q_task}/program/modules/{q_mod}?resource=module-text&json=1",
        f"{base_url}/rw/rapid/modules/{q_mod}?task={q_task}&resource=module-text",
    ]
    if live_complete:
        candidates.append(candidates[0].replace("endrow=9999", "endrow=20000"))
    elif program_name:
        q_prog = quote(program_name, safe="")
        candidates.extend([
            f"{base_url}/fileservice/$home/{q_prog}/{q_mod}.mod",
            f"{base_url}/fileservice/$home/{q_prog}/{q_mod}.sys",
        ])
    if not live_complete:
        candidates.extend([
            f"{base_url}/fileservice/$home/{q_mod}.mod",
            f"{base_url}/fileservice/$home/{q_mod}.sys",
        ])
    for candidate in candidates:
        try:
            raw = rws_get(client, candidate, timeout=3.0)
        except (HTTPError, URLError, OSError):
            continue
        source_text = _extract_rapid_text(raw)
        if source_text:
            lines = source_text.splitlines()
            if live_complete and not complete_module(module, lines):
                continue
            if lines:
                revision = sha256(f"{program_name}/{module}\n{source_text}".encode("utf-8")).hexdigest()[:16]
                return AbbProgramSource(
                    task=task,
                    module=module,
                    routine=routine,
                    revision=revision,
                    lines=lines if live_complete else lines[:20000],
                )
    return None


def rws_active_program_name(client, base_url: str, task: str) -> str:
    if not task:
        return ""
    row = rws_optional_state(
        client,
        f"{base_url}/rw/rapid/tasks/{quote(task, safe='')}/program?json=1",
        "rap-program",
    )
    return (row.get("name") or "").strip() if row else ""


def rws_modules(client, base_url, task):
    return _parse_rws_items(
        rws_get(client, f"{base_url}/rw/rapid/modules?task={quote(task, safe='')}&json=1"),
        kind="rap-module-info-li",
    )


def rws_primary_module_name(client, base_url: str, task: str) -> str:
    if not task:
        return ""
    try:
        items = rws_modules(client, base_url, task)
    except (HTTPError, URLError, OSError, ValueError, ElementTree.ParseError, json.JSONDecodeError):
        return ""
    prog_mods = [item.get("name", "").strip() for item in items if item.get("type") == "ProgMod" and item.get("name")]
    if "MainModule" in prog_mods:
        return "MainModule"
    return prog_mods[0] if prog_mods else ""


class RwsPollingCache:
    """Bounded, per-controller cache for slower RWS resources."""

    def __init__(self):
        self.resources = {}
        self.denied = {}
        self.running = False
        self.use_default_tcp = False
        self.group_path = None
        self.op_mode = None
        self.manual_output_paths = {}
        self.manual_outputs = {}

    def read(self, key, interval, fetch):
        now = time.monotonic()
        item = self.resources.get(key)
        if item is not None and now - item[0] < (min(interval, 0.4) if item[1] is None else interval):
            return item[1]
        value = fetch()
        self.resources[key] = time.monotonic(), value
        return value


def poll_abb_once(
    client,
    base_url: str,
    unit: str = "ROB_1",
    task: str = "T_ROB1",
    tool: str = "tool0",
    transform=None,
    include_signals: bool = True,
    cache: RwsPollingCache | None = None,
) -> AbbObservation:
    optional = RwsReadBudget(client, time.monotonic() + RWS_SAMPLE_BUDGET, cache.denied if cache else {})
    base = base_url.rstrip("/")
    unit_url = f"{base}/rw/motionsystem/mechunits/{quote(unit, safe='')}"
    joints_row = rws_state(client, unit_url + "/jointtarget", "ms-jointtarget")
    joints = [float(joints_row[f"rax_{i}"]) for i in range(1, 7)]

    def read(key, interval, fetch):
        return cache.read(key, interval, fetch) if cache else fetch()

    use_default_tcp = not tool or bool(cache and cache.use_default_tcp)
    tcp_row = None
    if not use_default_tcp:
        try:
            tcp_row = rws_state(optional, unit_url + "/robtarget?" + urlencode({"coordinate": "Base", "tool": tool}),
                                "ms-robtargets")
        except HTTPError as error:
            use_default_tcp = error.code in (400, 404, 405, 501)
        except (ValueError, ElementTree.ParseError):
            use_default_tcp = True
        except OSError:
            pass
    if use_default_tcp:
        tcp_row = rws_optional_state(
            optional,
            unit_url + "/robtarget?" + urlencode({"coordinate": "Base"}),
            "ms-robtargets",
        )
        if tcp_row is not None and cache:
            cache.use_default_tcp = True
    rotation, origin = transform if transform is not None else default_base_transform()
    try:
        coordinates = [float(tcp_row[axis]) for axis in "xyz"] if tcp_row else []
    except (KeyError, ValueError):
        coordinates = []
    tcp_valid = bool(coordinates and all(map(math.isfinite, coordinates)))
    if tcp_valid:
        position = (rotation @ (np.array(coordinates) / 1000.0) + origin).tolist()
    else:
        position = origin.tolist()

    exec_row = read("execution", 1.0, lambda: rws_optional_state(optional, base + "/rw/rapid/execution", "rap-execution"))
    exec_state = (exec_row or {}).get("ctrlexecstate", "").strip().lower()
    if exec_state not in {"running", "stopped"}:
        exec_state = None

    running = exec_state == "running"
    if cache and exec_state is not None:
        if running != cache.running:
            cache.resources.pop("signals", None)
            cache.resources.pop("pointer", None)
            cache.resources.pop("opmode", None)
        cache.running = running

    opmode_row = read("opmode", 8.0, lambda: rws_optional_state(optional, base + "/rw/panel/opmode", "pnl-opmode"))
    op_mode = (opmode_row.get("opmode") or "").strip().upper() if opmode_row else None
    if cache and op_mode and cache.op_mode != op_mode:
        cache.op_mode = op_mode
        for key in ("signals", "manual-outputs", "pointer", "fallback-pointer", "active-program", "primary-module"):
            cache.resources.pop(key, None)
        cache.manual_outputs.clear()

    signals, robot_io, group_state, fresh_outputs = (None, None, None, None)
    if include_signals:
        effective_mode = op_mode or (cache.op_mode if cache else None)
        manual = effective_mode in manual_robot_modes
        track_group = effective_mode == "AUTO"

        def read_signals():
            try:
                values, bits = rws_signals(optional, base, cache=cache, read_group_output=track_group)
                return values or None, bits or None
            except (OSError, ValueError, ElementTree.ParseError):
                return None

        cached_signals = cache.resources.get("signals") if cache else None
        signal_interval = 1.5 if running else 6.0
        if manual and cache and any(address not in cache.manual_output_paths for address in manual_live_outputs):
            signal_interval = 0.4
        signals, robot_io = read("signals", signal_interval, read_signals) or (None, None)
        fresh_bulk = not cache or cache.resources.get("signals") is not cached_signals
        if track_group and fresh_bulk:
            group_state = robot_state_from_signals(signals)
        if track_group and cache and cache.group_path and not fresh_bulk:
            try:
                row = rws_optional_state(optional, f"{base}/rw/iosystem/signals/{cache.group_path}?json=1", "ios-signal")
                if row and row.get("type", "").upper() == "GO":
                    group_state = robot_state_from_signals([
                        AbbSignal(name=ROBOT_STATE_SIGNAL, type="GO", value=float(row["lvalue"])),
                    ])
            except (HTTPError, URLError, OSError, ValueError, KeyError):
                pass
            signals = [signal for signal in signals or () if
                       signal.type != "GO" or signal.name.lower() != ROBOT_STATE_SIGNAL]
            if group_state is not None:
                signals.append(AbbSignal(name=ROBOT_STATE_SIGNAL, type="GO", value=group_state))
        if manual:
            fresh_outputs = set()
            if fresh_bulk:
                if cache:
                    cache.resources.pop("manual-outputs", None)
                fresh_outputs.update(address for address in manual_live_outputs if address in (robot_io or {}))
                if cache:
                    cache.manual_outputs.update({address: robot_io[address] for address in fresh_outputs})
            else:
                def read_manual_outputs():
                    outputs = {}
                    for address, path in list(cache.manual_output_paths.items()):
                        try:
                            row = rws_state(optional, f"{base}/rw/iosystem/signals/{path}?json=1", "ios-signal")
                        except HTTPError as error:
                            if error.code in (400, 403, 404, 405, 501):
                                cache.manual_output_paths.pop(address)
                            continue
                        except (OSError, ValueError, ElementTree.ParseError):
                            continue
                        bit = output_level(row.get("lvalue", "").strip()) if row.get("type", "").upper() == "DO" else None
                        if bit is not None:
                            outputs[address] = bit
                    return outputs

                cached_outputs = cache.resources.get("manual-outputs")
                direct_outputs = read("manual-outputs", MANUAL_OUTPUT_INTERVAL, read_manual_outputs)
                if cache.resources.get("manual-outputs") is not cached_outputs:
                    fresh_outputs.update(direct_outputs)
                    cache.manual_outputs.update(direct_outputs)
            if cache and cache.manual_outputs:
                # A failed point refresh must not replace a newer DO level with an older bulk value.
                robot_io = {**(robot_io or {}), **cache.manual_outputs}
                signals = [signal.model_copy(update={"value": cache.manual_outputs[address]})
                           if signal.type == "DO" and (address := output_address(signal.name)) in cache.manual_outputs else signal
                           for signal in signals or ()]

    ctrl_row = read("ctrlstate", 4.0, lambda: rws_optional_state(optional, base + "/rw/panel/ctrlstate", "pnl-ctrlstate"))
    ctrl_state = (ctrl_row.get("ctrlstate") or "").strip().lower() if ctrl_row else None

    speed_row = read("speedratio", 8.0, lambda: rws_optional_state(optional, base + "/rw/panel/speedratio", "pnl-speedratio"))
    speed_ratio = None
    if speed_row and (raw_speed := (speed_row.get("speedratio") or "").strip()):
        try:
            speed_ratio = max(0, min(100, int(round(float(raw_speed)))))
        except ValueError:
            speed_ratio = None

    module_name, routine_name, program, line = None, None, "", None
    if task:
        q_task = quote(task, safe="")
        # RobotWare 6.0x exposes the live program pointer at /rw/rapid/tasks/{task}/execution
        # with <li class="rap-pcp" title="pcp"><span class="module">...</span><span class="routine">...</span><span class="startline">...</span></li>.
        exec_pcp = read("pointer", 1.6 if running else 6.0, lambda: rws_optional_state(
            optional,
            f"{base}/rw/rapid/tasks/{q_task}/execution",
            "rap-pcp",
            title="pcp",
        ))
        if exec_pcp:
            module_name = (exec_pcp.get("module") or "").strip() or None
            routine_name = (exec_pcp.get("routine") or "").strip() or None
            program = "/".join(v for v in (module_name, routine_name) if v)
            row = (exec_pcp.get("startline") or "").strip()
            line = int(row) if row.isdecimal() and int(row) > 0 else None
        else:
            # Other RobotWare versions expose /rw/rapid/tasks/{task}/pcp (class pcp-info, title progpointer).
            pointer = read("fallback-pointer", 2.5 if running else 8.0, lambda: rws_optional_state(
                optional,
                f"{base}/rw/rapid/tasks/{q_task}/pcp",
                "pcp-info",
                title="progpointer",
            ))
            if pointer:
                module_name = (pointer.get("modulename") or pointer.get("modulemame") or "").strip() or None
                routine_name = (pointer.get("routinename") or "").strip() or None
                program = "/".join(v for v in (module_name, routine_name) if v)
                row = (pointer.get("beginposition") or "").partition(",")[0].strip()
                line = int(row) if row.isdecimal() and int(row) > 0 else None
            else:
                active_prog_name = read("active-program", 30.0, lambda: rws_active_program_name(optional, base, task))
                primary_mod = read("primary-module", 60.0, lambda: rws_primary_module_name(optional, base, task))
                module_name = primary_mod or None
                program = "/".join(v for v in (active_prog_name, primary_mod) if v)

    return AbbObservation(
        running=running,
        joints=joints,
        tcpM=position,
        tcpValid=tcp_valid,
        gripperFresh=None if fresh_outputs is None else ROBOT_GRIPPER["address"] in fresh_outputs,
        dispenseFresh=None if fresh_outputs is None else "DO10_3" in fresh_outputs,
        io=robot_io,
        signals=signals or None,
        goShuchu=group_state,
        opMode=op_mode or None,
        ctrlState=ctrl_state or None,
        execState=exec_state,
        speedRatio=speed_ratio,
        mechUnit=unit,
        tool=tool or None,
        task=task or None,
        module=module_name,
        routine=routine_name,
        program=program,
        line=line,
    )


class AbbCollectorManager:
    """Background RWS 1.0 poller managed inside the local workstation backend."""

    def __init__(self, workcell, config_path: str | Path):
        self.workcell = workcell
        self.path = Path(config_path)
        self.lock = Lock()
        self._sample_ready = Condition(self.lock)
        self._review_lock = Lock()
        self._review_session = None
        self._last_result = None
        self.warning = ""
        self.config = self._load_config()
        self._stop = Event()
        self._wake = Event()
        self._thread: Thread | None = None
        self.connected = False
        self.last_sample_ms: int | None = None
        self.latency_ms: int | None = None
        self.error: str = ""
        self.sample_count = 0
        self._program_key: tuple[tuple[str, str], str] | None = None
        self._program_fetched_at = 0.0

    def _load_config(self) -> AbbCollectorConfig:
        try:
            raw = json.loads(self.path.read_bytes())
            return AbbCollectorConfig.model_validate(raw)
        except (FileNotFoundError, OSError, ValueError):
            return AbbCollectorConfig()

    def _save_config(self, config: AbbCollectorConfig):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=self.path.parent, delete=False) as handle:
            staging = Path(handle.name)
            try:
                handle.write(config.model_dump_json(indent=2).encode("utf-8"))
                handle.close()
                os.replace(staging, self.path)
            finally:
                staging.unlink(missing_ok=True)

    def start(self):
        with self.lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = Thread(target=self._loop, name="abb-rws-collector", daemon=True)
            self._thread.start()

    def stop(self):
        self._stop.set()
        self._wake.set()
        with self._sample_ready:
            self._sample_ready.notify_all()
        thread = self._thread
        if thread and thread.is_alive():
            thread.join(timeout=2.5)

    def refresh_access(self):
        with self.lock:
            self.connected = False
            self.error = ""
            self.warning = ""
            self._sample_ready.notify_all()
        self._wake.set()

    def _active(self):
        return self.config.enabled and not self._stop.is_set() and self._thread is not None and self._thread.is_alive()

    def active(self):
        with self.lock:
            return self._active()

    def status(self) -> dict:
        with self.lock:
            cfg = self.config
            paused = self.workcell.io_debug_enabled
            return {
                "enabled": cfg.enabled,
                "url": cfg.url,
                "user": cfg.user,
                "hasPassword": bool(cfg.password),
                "unit": cfg.unit,
                "task": cfg.task,
                "tool": cfg.tool,
                "interval": max(MIN_MOTION_INTERVAL, cfg.interval),
                "connected": self.connected and not paused and self._active(),
                "paused": paused,
                "lastSampleAtMs": self.last_sample_ms,
                "latencyMs": self.latency_ms,
                "error": "" if paused else self.error,
                "warning": "" if paused else self.warning,
                "sampleCount": self.sample_count,
            }

    def update(self, patch: AbbCollectorUpdate) -> dict:
        with self.lock:
            updates = patch.model_dump(exclude_unset=True)
            if updates.get("password") == "":
                # Allow preserving saved password when UI sends empty string unless explicitly changing user/url
                if "url" not in updates and "user" not in updates:
                    updates.pop("password", None)
            next_cfg = self.config.model_copy(update=updates)
            # Validate URL immediately before persisting.
            build_rws_client(next_cfg.url, next_cfg.user, next_cfg.password)
            self.config = next_cfg
            self._save_config(next_cfg)
            self.connected = False
            self.error = self.warning = ""
            self._sample_ready.notify_all()
        self._wake.set()
        self.start()
        return self.status()

    def review_sources(self):
        """Read live modules on demand, outside the polling loop. Never use saved HOME copies."""
        if not self._review_lock.acquire(blocking=False):
            raise HTTPException(409, "正在读取机器人程序，请稍后重试。")
        try:
            return self._review_sources()
        except (OSError, ValueError, ElementTree.ParseError) as error:
            raise HTTPException(503, "无法读取实时 RAPID 模块，请检查 ABB 连接及源码读取权限。") from error
        finally:
            self._review_lock.release()

    def _review_sources(self):
        with self.lock:
            session = self._review_session
            if not session or not self.connected or not self._active():
                raise HTTPException(409, "ABB 采集器未连接，无法读取 RAPID 源码。")
            cfg, access, cache = session
            expected_mode = self._last_result.get("opMode")
            if not cfg.task or expected_mode not in SOURCE_MODES:
                raise HTTPException(409, "请确认已配置 RAPID 任务且机器人处于稳定的手动或自动模式。")
        if {"source", "program"} & cache.denied.keys():
            raise HTTPException(403, "控制器已拒绝程序读取，请核对 RWS 权限。")

        base = cfg.url.rstrip("/")
        deadline = time.monotonic() + 12
        raw = build_rws_client(cfg.url, cfg.user, cfg.password)
        client = RwsReadBudget(raw, deadline, cache.denied, source=True, timeout_cap=2.0)
        panel = RwsReadBudget(raw, deadline, cache.denied)

        def check_session():
            if (cfg is not self.config or access != self.workcell.live_access_token() or not self.connected
                    or session[2] is not self._review_session[2] or not self._active()
                    or self._last_result.get("opMode") != expected_mode):
                raise HTTPException(409, "机器人连接或模式已改变，本次源码评审取消。")

        def check_mode():
            check_session()
            mode = rws_optional_state(panel, base + "/rw/panel/opmode", "pnl-opmode")
            if not mode or mode.get("opmode", "").strip().upper() != expected_mode:
                raise HTTPException(409, "无法确认机器人模式保持一致，请待模式稳定后重试。")

        check_mode()
        modules = rws_modules(client, base, cfg.task)
        # Read application logic first if a protected system module ends the session's source access.
        modules.sort(key=lambda row: row.get("type") != "ProgMod")
        names = list(dict.fromkeys(row["name"].strip() for row in modules if row.get("name", "").strip()))
        if not names or len(names) != len(modules):
            raise HTTPException(503, "未取得有效的 RAPID 模块清单，请检查任务名及读取权限。")
        check_session()
        program = rws_active_program_name(client, base, cfg.task)
        sources, missing = [], []
        size = 0
        for name in names:
            check_session()
            if time.monotonic() >= deadline or "source" in cache.denied:
                missing.append(name)
                continue
            check_mode()
            try:
                source = fetch_rapid_module(client, base, cfg.task, name, program_name=program, live_complete=True)
            except ValueError:
                source = None
            if source:
                size += sum(len(line.encode()) + 1 for line in source.lines)
                if size > MAX_RWS_BYTES:
                    raise HTTPException(413, "任务源码超过 2 MiB，本次未发送给 AI。")
                sources.append(source)
            else:
                missing.append(name)
        # Teaching edits need not change the program name. Validate the whole
        # snapshot again before allowing any of its contents into an AI request.
        if expected_mode in manual_robot_modes and sources:
            if "source" in cache.denied:
                raise HTTPException(403, "控制器拒绝读取，无法复核手动模式下的源码版本。")
            check_mode()
            current = rws_modules(client, base, cfg.task)
            if sorted(row.get("name", "").strip() for row in current) != sorted(names):
                raise HTTPException(409, "读取期间模块清单已变化，请完成编辑后重新评审。")
            for source in sources:
                check_session()
                verified = fetch_rapid_module(client, base, cfg.task, source.module,
                                              program_name=program, live_complete=True)
                if not verified or verified.revision != source.revision:
                    raise HTTPException(409, "手动模式下源码已变化或无法复核，请完成编辑后重新评审。")
            check_mode()
        check_session()
        if program and "source" not in cache.denied:
            if program != rws_active_program_name(client, base, cfg.task):
                raise HTTPException(409, "评审期间无法确认程序一致，请重新提问。")
        check_session()
        return sources, missing

    def test(self, patch: AbbCollectorUpdate | None = None) -> dict:
        access = self.workcell.live_access_token()
        if access is None:
            raise HTTPException(409, "IO 调试期间暂停机器人连接测试。")
        with self._sample_ready:
            current = cfg = self.config
            if patch is not None:
                updates = patch.model_dump(exclude_unset=True)
                if not updates.get("password"):
                    updates.pop("password", None)
                cfg = cfg.model_copy(update=updates)
            if self._active() and cfg == current:
                # Wait for a new sample instead of starting a parallel RWS session
                # or reporting success based on a potentially stale cached value.
                count = self.sample_count
                self._sample_ready.wait_for(
                    lambda: self.sample_count != count or self.config is not current or self._stop.is_set()
                    or access != self.workcell.live_access_token() or self.error,
                    timeout=cfg.interval + RWS_TIMEOUT + RWS_SAMPLE_BUDGET,
                )
                if self.config is not current or self._stop.is_set() or access != self.workcell.live_access_token():
                    raise HTTPException(409, "实时接入已切换，请重试。")
                if self.sample_count == count or not self.connected:
                    raise HTTPException(502, self.error or "等待机器人采集器返回新数据超时。")
                return {**self._last_result, "shared": True}
        started = time.monotonic()
        client = build_rws_client(cfg.url, cfg.user, cfg.password)
        cache = RwsPollingCache()
        obs = poll_abb_once(client, cfg.url, cfg.unit, cfg.task, cfg.tool, cache=cache)
        if access != self.workcell.live_access_token():
            raise HTTPException(409, "实时接入已切换，请重试。")
        program_source = None
        if obs.task and obs.module and obs.opMode in SOURCE_MODES:
            source_client = RwsReadBudget(client, started + RWS_SAMPLE_BUDGET, cache.denied, source=True)
            prog_name = rws_active_program_name(source_client, cfg.url.rstrip("/"), obs.task)
            program_source = fetch_rapid_module(
                source_client, cfg.url.rstrip("/"), obs.task, obs.module, obs.routine or "", program_name=prog_name,
                live_complete=obs.opMode in manual_robot_modes,
            )
        if access != self.workcell.live_access_token():
            raise HTTPException(409, "实时接入已切换，请重试。")
        latency_ms = round((time.monotonic() - started) * 1000)
        return self._test_result(obs, latency_ms, program_source, cache)

    @staticmethod
    def _test_result(obs, latency_ms, program_source, cache):
        return {
            "ok": True,
            "warning": " ".join(cache.denied.values()),
            "latencyMs": latency_ms,
            "opMode": obs.opMode,
            "ctrlState": obs.ctrlState,
            "execState": obs.execState,
            "speedRatio": obs.speedRatio,
            "joints": obs.joints,
            "program": obs.program,
            "line": obs.line,
            "signalCount": len(obs.signals or []),
            "goShuchu": obs.goShuchu,
            "programLines": len(program_source.lines) if program_source else 0,
        }

    def _loop(self):
        client = None
        client_config = None
        client_access = None
        cache = None
        programs = {}
        source_mode = None
        failures = 0
        while not self._stop.is_set():
            self._wake.clear()
            with self.lock:
                cfg = self.config
            access = self.workcell.live_access_token()
            if not cfg.enabled or access is None:
                client = None
                self._wake.wait(0.5)
                continue
            if client is None or cfg is not client_config or access != client_access:
                try:
                    client = build_rws_client(cfg.url, cfg.user, cfg.password)
                    client_config, client_access = cfg, access
                    cache = RwsPollingCache()
                    programs.clear()
                    self._program_fetched_at = 0.0
                except ValueError as err:
                    with self.lock:
                        self.connected = False
                        self.error = str(err)
                    self._wake.wait(1.5)
                    continue
            started = time.monotonic()
            try:
                now = time.monotonic()
                obs = poll_abb_once(client, cfg.url, cfg.unit, cfg.task, cfg.tool, cache=cache)
                if cfg is not self.config or access != self.workcell.live_access_token():
                    continue

                source = None
                # Never reuse a saved file or a previous mode's snapshot during teaching.
                if source_mode != obs.opMode:
                    programs.clear()
                    self._program_fetched_at = 0.0
                    source_mode = obs.opMode
                manual = obs.opMode in manual_robot_modes
                if obs.opMode in SOURCE_MODES and obs.task and obs.module:
                    mod_key = (obs.task, obs.module)
                    fetched_at, source = programs.get(mod_key, (0.0, None))
                    age = now - fetched_at
                    if manual:
                        refresh = not fetched_at or age >= SOURCE_REFRESH_INTERVAL
                        if refresh or "source" in cache.denied:
                            source = None
                    else:
                        refresh = (not fetched_at or (source is None and age >= 60.0) or
                                   (not obs.running and age >= 300.0))
                    deadline = started + RWS_SAMPLE_BUDGET
                    if ("source" not in cache.denied and refresh
                            and deadline - time.monotonic() >= RWS_OPTIONAL_TIMEOUT and
                            (not self._program_fetched_at or now - self._program_fetched_at >= SOURCE_REFRESH_INTERVAL)):
                        self._program_fetched_at = now
                        try:
                            base = cfg.url.rstrip("/")
                            program_client = RwsReadBudget(client, deadline, cache.denied, source=True)
                            prog_name = rws_active_program_name(program_client, base, obs.task)
                            source = fetch_rapid_module(program_client, base, obs.task, obs.module, obs.routine or "",
                                                       program_name=prog_name, live_complete=manual)
                        except (HTTPError, URLError, OSError, ValueError, ElementTree.ParseError, json.JSONDecodeError):
                            pass  # RAPID source may be unavailable while motion telemetry is healthy.
                        programs.pop(mod_key, None)
                        if len(programs) >= 8:
                            programs.pop(next(iter(programs)))
                        programs[mod_key] = now, source
                    if cfg is not self.config or access != self.workcell.live_access_token():
                        continue
                    if source:
                        if self._program_key != (mod_key, source.revision):
                            if self.workcell.set_abb_program(source, access=access) is None:
                                continue
                            self._program_key = mod_key, source.revision
                        obs = obs.model_copy(update={"programRevision": source.revision})

                if source is None and obs.task and obs.module:
                    if "source" in cache.denied or "program" in cache.denied:
                        status = "denied"
                    elif obs.opMode not in SOURCE_MODES:
                        status = "mode"
                    elif (obs.task, obs.module) in programs:
                        status = "unavailable"
                    else:
                        status = "pending"
                    obs = obs.model_copy(update={"programSync": status})
                if source is None and self._program_key is not None:
                    self.workcell.clear_abb_program(self._program_key[1], access=access)
                    self._program_key = None
                if not self.workcell.observe("abb", obs, access=access):
                    continue
                elapsed_ms = round((time.monotonic() - started) * 1000)
                with self.lock:
                    if cfg is not self.config or access != self.workcell.live_access_token():
                        continue
                    self.connected = True
                    self.last_sample_ms = round(time.time() * 1000)
                    self.latency_ms = elapsed_ms
                    self.error = ""
                    self._review_session = (cfg, access, cache)
                    self._last_result = self._test_result(obs, elapsed_ms, source, cache)
                    self.warning = self._last_result["warning"]
                    self.sample_count += 1
                    self._sample_ready.notify_all()
                failures = 0
                motion_active = obs.running or obs.goShuchu is not None or obs.opMode in manual_robot_modes
                recording = self.workcell.trace_recording_active()
                interval = (TRACE_MOTION_INTERVAL if recording else
                            max(float(cfg.interval), MIN_MOTION_INTERVAL if motion_active else IDLE_MOTION_INTERVAL))
                self._wake.wait(max(.01 if recording else .10, interval - (time.monotonic() - started)))
                continue
            except HTTPError as err:
                detail = f"机器人 RWS 认证或接口错误（HTTP {err.code}）"
                if err.code == 401:
                    detail = "机器人 RWS 认证失败（HTTP 401），请核对用户名与密码"
                with self.lock:
                    self.connected = False
                    self.error = detail
                client = None
            except (URLError, OSError, TimeoutError) as err:
                reason = getattr(err, "reason", err)
                with self.lock:
                    self.connected = False
                    self.error = f"无法连接 {cfg.url}（{reason}），请检查有线网口与控制柜电源"
                client = None
            except (ValueError, KeyError, TypeError, ElementTree.ParseError, json.JSONDecodeError) as err:
                with self.lock:
                    self.connected = False
                    self.error = "机器人数据解析失败：" + str(err).splitlines()[0]
            failures += 1
            with self._sample_ready:
                self._sample_ready.notify_all()
            self._wake.wait(min(30.0, 1.5 * 2 ** min(failures - 1, 5)))



def abb_router(workcell, manager: AbbCollectorManager):
    router = APIRouter(prefix=f"/api/v1/lines/{LINE}", tags=["abb"])

    @router.get("/abb/program")
    def get_abb_program():
        return {"program": workcell.get_abb_program()}

    @router.post("/live/abb/program", status_code=204, dependencies=[Depends(require_local)])
    def upload_abb_program(body: AbbProgramSource, access: str | None = None):
        if workcell.set_abb_program(body, access=access) is None:
            raise HTTPException(409, "实时接入已暂停或采集会话已切换。")

    @router.get("/abb/collector", dependencies=[Depends(require_local)])
    def get_collector():
        return {**manager.status(), "events": workcell.robot_events()}

    @router.put("/abb/collector", dependencies=[Depends(require_local)])
    def update_collector(body: AbbCollectorUpdate):
        try:
            return manager.update(body)
        except ValueError as err:
            raise HTTPException(422, str(err)) from err

    @router.post("/abb/collector/test", dependencies=[Depends(require_local)])
    def test_collector(body: AbbCollectorUpdate | None = None):
        try:
            return manager.test(body)
        except HTTPError as err:
            raise HTTPException(502, f"机器人 RWS 返回 HTTP {err.code}，请核对账号或路径。") from err
        except (URLError, OSError, TimeoutError) as err:
            raise HTTPException(502, f"无法连接机器人控制器：{getattr(err, 'reason', err)}") from err
        except ValueError as err:
            raise HTTPException(422, str(err)) from err

    return router
