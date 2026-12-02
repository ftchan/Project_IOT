"""Live ABB Robot Web Services (RWS 1.0) collector and RAPID source synchronizer."""

from hashlib import sha256
from http.cookiejar import CookieJar
import json
import math
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
from threading import Event, Lock, Thread
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import (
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
    robot_signal_pattern,
)

ROOT = Path(__file__).resolve().parents[1]
LINE = PROCESS["line"]
DEFAULT_ABB_URL = "http://192.168.125.1"
RWS_TIMEOUT = 2.2
MAX_RWS_BYTES = 2 * 1024 * 1024


class AbbCollectorConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    enabled: StrictBool = True
    url: str = Field(default=DEFAULT_ABB_URL, min_length=1, max_length=2048)
    user: str = Field(default="Default User", max_length=128)
    password: str = Field(default="robotics", max_length=256)
    unit: str = Field(default="ROB_1", min_length=1, max_length=64)
    task: str = Field(default="T_ROB1", max_length=64)
    tool: str = Field(default="tool0", max_length=64)
    interval: FiniteFloat = Field(default=0.2, ge=0.08, le=2.0)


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
    """Map ABB Z-up base coordinates (m) to the Three.js Y-up robot mount in shared/process.json."""
    base = PROCESS.get("robotBase", {})
    pos = base.get("position", [0.18, 0.718, -0.105])
    yaw = float(base.get("yaw", 0.0))
    c, s = math.cos(yaw), math.sin(yaw)
    # ABB (X_fwd, Y_left, Z_up) -> Scene (X, Y_up, Z) rotated around scene Y by yaw; det = +1.
    rotation = np.array(
        [
            [c, s, 0.0],
            [0.0, 0.0, 1.0],
            [s, -c, 0.0],
        ],
        dtype=float,
    )
    # Ensure right-handed orthonormal determinant (+1): swap Y/Z sign if needed.
    if np.linalg.det(rotation) < 0:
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


def build_rws_client(url: str, user: str = "", password: str = ""):
    parts = urlsplit(url)
    if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username:
        raise ValueError("ABB 地址须为合法的 HTTP(S) URL，账号密码请在对应字段填写")
    handlers = [ProxyHandler({}), HTTPCookieProcessor(CookieJar())]
    if user:
        manager = HTTPPasswordMgrWithDefaultRealm()
        manager.add_password(None, url, user, password)
        handlers.append(HTTPDigestAuthHandler(manager))
    return build_opener(*handlers)


def rws_get(client, url: str, timeout: float = RWS_TIMEOUT) -> bytes:
    request = Request(url, headers={"Cache-Control": "no-cache"})
    with client.open(request, timeout=timeout) as response:
        data = response.read(MAX_RWS_BYTES + 1)
    if len(data) > MAX_RWS_BYTES:
        raise ValueError("ABB RWS 响应超过 2 MiB 限制")
    return data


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
            items.append({k: str(v) for k, v in item.items() if not k.startswith("_") and v is not None})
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
    except HTTPError as error:
        if error.code in (400, 403, 404, 405, 501):
            return None
        raise
    except (ValueError, ElementTree.ParseError, json.JSONDecodeError):
        return None


def rws_signals(client, base_url: str, timeout: float = RWS_TIMEOUT) -> tuple[list[AbbSignal], dict[str, int]]:
    raw = rws_get(client, base_url + "/rw/iosystem/signals?json=1", timeout=timeout)
    rows = _parse_rws_items(raw)
    signals: list[AbbSignal] = []
    robot_io: dict[str, int] = {}
    seen = set()
    for row in rows:
        sig_type = (row.get("type") or "").upper()
        name = (row.get("name") or row.get("_title") or "").strip()
        if sig_type not in {"DI", "DO"} or not name or name in seen:
            continue
        raw_val = (row.get("lvalue") or "0").strip()
        try:
            numeric = int(round(float(raw_val)))
        except ValueError:
            numeric = 1 if raw_val.lower() in {"true", "high", "on"} else 0
        bit = 1 if numeric else 0
        seen.add(name)
        signals.append(AbbSignal(name=name, type=sig_type, value=bit, category=(row.get("category") or "")[:80]))
        if robot_signal_pattern.fullmatch(name) and len(robot_io) < 128:
            robot_io[name] = bit
    signals.sort(key=lambda item: (0 if item.type == "DI" else 1, item.name.lower()))
    return signals[:512], robot_io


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


def fetch_rapid_module(
    client,
    base_url: str,
    task: str,
    module: str,
    routine: str = "",
    program_name: str = "",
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
    if program_name:
        q_prog = quote(program_name, safe="")
        candidates.extend([
            f"{base_url}/fileservice/$home/{q_prog}/{q_mod}.mod",
            f"{base_url}/fileservice/$home/{q_prog}/{q_mod}.sys",
        ])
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
            if lines:
                revision = sha256(f"{program_name}/{module}\n{source_text}".encode("utf-8")).hexdigest()[:16]
                return AbbProgramSource(
                    task=task,
                    module=module,
                    routine=routine,
                    revision=revision,
                    lines=lines[:20000],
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


def rws_primary_module_name(client, base_url: str, task: str) -> str:
    if not task:
        return ""
    try:
        items = _parse_rws_items(
            rws_get(client, f"{base_url}/rw/rapid/modules?task={quote(task, safe='')}&json=1"),
            kind="rap-module-info-li",
        )
    except (HTTPError, URLError, OSError, ValueError, ElementTree.ParseError, json.JSONDecodeError):
        return ""
    prog_mods = [item.get("name", "").strip() for item in items if item.get("type") == "ProgMod" and item.get("name")]
    if "MainModule" in prog_mods:
        return "MainModule"
    return prog_mods[0] if prog_mods else ""


def poll_abb_once(
    client,
    base_url: str,
    unit: str = "ROB_1",
    task: str = "T_ROB1",
    tool: str = "tool0",
    transform=None,
    include_signals: bool = True,
) -> AbbObservation:
    base = base_url.rstrip("/")
    unit_url = f"{base}/rw/motionsystem/mechunits/{quote(unit, safe='')}"
    joints_row = rws_state(client, unit_url + "/jointtarget", "ms-jointtarget")
    joints = [float(joints_row[f"rax_{i}"]) for i in range(1, 7)]

    tcp_row = None
    if tool:
        tcp_row = rws_optional_state(
            client,
            unit_url + "/robtarget?" + urlencode({"coordinate": "Base", "tool": tool}),
            "ms-robtargets",
        )
    if tcp_row is None:
        tcp_row = rws_optional_state(
            client,
            unit_url + "/robtarget?" + urlencode({"coordinate": "Base"}),
            "ms-robtargets",
        )
    rotation, origin = transform if transform is not None else default_base_transform()
    if tcp_row and all(axis in tcp_row for axis in ("x", "y", "z")):
        position = (rotation @ (np.array([float(tcp_row[axis]) for axis in "xyz"]) / 1000.0) + origin).tolist()
    else:
        position = origin.tolist()

    exec_row = rws_state(client, base + "/rw/rapid/execution", "rap-execution")
    exec_state = (exec_row.get("ctrlexecstate") or "").strip().lower()
    if exec_state not in {"running", "stopped"}:
        raise ValueError("RAPID 运行状态不可用")

    opmode_row = rws_optional_state(client, base + "/rw/panel/opmode", "pnl-opmode")
    op_mode = (opmode_row.get("opmode") or "").strip().upper() if opmode_row else None

    ctrl_row = rws_optional_state(client, base + "/rw/panel/ctrlstate", "pnl-ctrlstate")
    ctrl_state = (ctrl_row.get("ctrlstate") or "").strip().lower() if ctrl_row else None

    speed_row = rws_optional_state(client, base + "/rw/panel/speedratio", "pnl-speedratio")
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
        exec_pcp = rws_optional_state(
            client,
            f"{base}/rw/rapid/tasks/{q_task}/execution",
            "rap-pcp",
            title="pcp",
        )
        if exec_pcp:
            module_name = (exec_pcp.get("module") or "").strip() or None
            routine_name = (exec_pcp.get("routine") or "").strip() or None
            program = "/".join(v for v in (module_name, routine_name) if v)
            row = (exec_pcp.get("startline") or "").strip()
            line = int(row) if row.isdecimal() and int(row) > 0 else None
        else:
            # Other RobotWare versions expose /rw/rapid/tasks/{task}/pcp (class pcp-info, title progpointer).
            pointer = rws_optional_state(
                client,
                f"{base}/rw/rapid/tasks/{q_task}/pcp",
                "pcp-info",
                title="progpointer",
            )
            if pointer:
                module_name = (pointer.get("modulename") or pointer.get("modulemame") or "").strip() or None
                routine_name = (pointer.get("routinename") or "").strip() or None
                program = "/".join(v for v in (module_name, routine_name) if v)
                row = (pointer.get("beginposition") or "").partition(",")[0].strip()
                line = int(row) if row.isdecimal() and int(row) > 0 else None
            else:
                active_prog_name = rws_active_program_name(client, base, task)
                primary_mod = rws_primary_module_name(client, base, task)
                module_name = primary_mod or None
                program = "/".join(v for v in (active_prog_name, primary_mod) if v)

    signals, robot_io = (None, None)
    if include_signals:
        try:
            fetched_signals, fetched_io = rws_signals(client, base)
            if fetched_signals:
                signals = fetched_signals
            if fetched_io:
                robot_io = fetched_io
        except (HTTPError, URLError, OSError, ValueError, ElementTree.ParseError, json.JSONDecodeError):
            pass

    return AbbObservation(
        running=exec_state == "running",
        joints=joints,
        tcpM=position,
        io=robot_io,
        signals=signals,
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
        self.config = self._load_config()
        self._stop = Event()
        self._wake = Event()
        self._thread: Thread | None = None
        self.connected = False
        self.last_sample_ms: int | None = None
        self.latency_ms: int | None = None
        self.error: str = ""
        self.sample_count = 0
        self._program_key: tuple[str, str] | None = None
        self._program_fetched_at = 0.0
        self._cached_signals: tuple[list[AbbSignal] | None, dict[str, int] | None] = (None, None)
        self._signals_fetched_at = 0.0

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
        thread = self._thread
        if thread and thread.is_alive():
            thread.join(timeout=2.5)

    def status(self) -> dict:
        with self.lock:
            cfg = self.config
            return {
                "enabled": cfg.enabled,
                "url": cfg.url,
                "user": cfg.user,
                "hasPassword": bool(cfg.password),
                "unit": cfg.unit,
                "task": cfg.task,
                "tool": cfg.tool,
                "interval": cfg.interval,
                "connected": self.connected,
                "lastSampleAtMs": self.last_sample_ms,
                "latencyMs": self.latency_ms,
                "error": self.error,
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
            self._program_key = None
            self._program_fetched_at = 0.0
            self._signals_fetched_at = 0.0
            if not next_cfg.enabled:
                self.connected = False
                self.error = ""
        self._wake.set()
        self.start()
        return self.status()

    def test(self, patch: AbbCollectorUpdate | None = None) -> dict:
        with self.lock:
            cfg = self.config
            if patch is not None:
                updates = patch.model_dump(exclude_unset=True)
                if not updates.get("password"):
                    updates.pop("password", None)
                cfg = cfg.model_copy(update=updates)
        started = time.monotonic()
        client = build_rws_client(cfg.url, cfg.user, cfg.password)
        obs = poll_abb_once(client, cfg.url, cfg.unit, cfg.task, cfg.tool, include_signals=True)
        program_source = None
        if obs.task and obs.module:
            prog_name = rws_active_program_name(client, cfg.url.rstrip("/"), obs.task)
            program_source = fetch_rapid_module(
                client, cfg.url.rstrip("/"), obs.task, obs.module, obs.routine or "", program_name=prog_name,
            )
        latency_ms = round((time.monotonic() - started) * 1000)
        return {
            "ok": True,
            "latencyMs": latency_ms,
            "opMode": obs.opMode,
            "ctrlState": obs.ctrlState,
            "execState": obs.execState,
            "speedRatio": obs.speedRatio,
            "joints": obs.joints,
            "program": obs.program,
            "line": obs.line,
            "signalCount": len(obs.signals or []),
            "programLines": len(program_source.lines) if program_source else 0,
        }

    def _loop(self):
        client = None
        client_sig = None
        while not self._stop.is_set():
            self._wake.clear()
            with self.lock:
                cfg = self.config
            if not cfg.enabled:
                self._wake.wait(0.5)
                continue
            sig = (cfg.url, cfg.user, cfg.password)
            if client is None or sig != client_sig:
                try:
                    client = build_rws_client(*sig)
                    client_sig = sig
                except ValueError as err:
                    with self.lock:
                        self.connected = False
                        self.error = str(err)
                    self._wake.wait(1.5)
                    continue
            started = time.monotonic()
            try:
                now = time.monotonic()
                refresh_signals = (now - self._signals_fetched_at) >= 0.4 or self._cached_signals[0] is None
                obs = poll_abb_once(
                    client,
                    cfg.url,
                    cfg.unit,
                    cfg.task,
                    cfg.tool,
                    include_signals=refresh_signals,
                )
                if refresh_signals:
                    self._cached_signals = (obs.signals, obs.io)
                    self._signals_fetched_at = now
                elif self._cached_signals[0] is not None or self._cached_signals[1] is not None:
                    obs = obs.model_copy(update={"signals": self._cached_signals[0], "io": self._cached_signals[1]})

                if obs.task and obs.module:
                    mod_key = (obs.task, obs.module)
                    if mod_key != self._program_key or (now - self._program_fetched_at) >= 10.0:
                        prog_name = rws_active_program_name(client, cfg.url.rstrip("/"), obs.task)
                        source = fetch_rapid_module(
                            client, cfg.url.rstrip("/"), obs.task, obs.module, obs.routine or "", program_name=prog_name,
                        )
                        self._program_key = mod_key
                        self._program_fetched_at = now
                        if source:
                            self.workcell.set_abb_program(source)
                            obs = obs.model_copy(update={"programRevision": source.revision})

                self.workcell.observe("abb", obs)
                elapsed_ms = round((time.monotonic() - started) * 1000)
                with self.lock:
                    self.connected = True
                    self.last_sample_ms = round(time.time() * 1000)
                    self.latency_ms = elapsed_ms
                    self.error = ""
                    self.sample_count += 1
                wait = max(0.05, float(cfg.interval) - (time.monotonic() - started))
                self._wake.wait(wait)
            except HTTPError as err:
                detail = f"ABB RWS 认证或接口错误（HTTP {err.code}）"
                if err.code == 401:
                    detail = "ABB RWS 认证失败（HTTP 401），请核对用户名与密码"
                with self.lock:
                    self.connected = False
                    self.error = detail
                client = None
                self._wake.wait(1.5)
            except (URLError, OSError, TimeoutError) as err:
                reason = getattr(err, "reason", err)
                with self.lock:
                    self.connected = False
                    self.error = f"无法连接 {cfg.url}（{reason}），请检查有线网口与控制柜电源"
                client = None
                self._wake.wait(1.5)
            except (ValueError, KeyError, TypeError, ElementTree.ParseError, json.JSONDecodeError) as err:
                with self.lock:
                    self.connected = False
                    self.error = "ABB 数据解析失败：" + str(err).splitlines()[0]
                self._wake.wait(1.5)


def abb_router(workcell, manager: AbbCollectorManager):
    router = APIRouter(prefix=f"/api/v1/lines/{LINE}", tags=["abb"])

    @router.get("/abb/program")
    def get_abb_program():
        return {"program": workcell.get_abb_program()}

    @router.post("/live/abb/program", status_code=204, dependencies=[Depends(require_local)])
    def upload_abb_program(body: AbbProgramSource):
        workcell.set_abb_program(body)

    @router.get("/abb/collector", dependencies=[Depends(require_local)])
    def get_collector():
        return manager.status()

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
            raise HTTPException(502, f"ABB RWS 返回 HTTP {err.code}，请核对账号或路径。") from err
        except (URLError, OSError, TimeoutError) as err:
            raise HTTPException(502, f"无法连接 ABB 控制器：{getattr(err, 'reason', err)}") from err
        except ValueError as err:
            raise HTTPException(422, str(err)) from err

    return router
