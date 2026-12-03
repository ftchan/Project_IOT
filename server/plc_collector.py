"""Background Siemens S7-200 SMART S7comm read-only collector for the local workstation backend."""

from __future__ import annotations

from datetime import datetime
import json
import math
import os
from pathlib import Path
import re
import socket
import struct
from tempfile import NamedTemporaryFile
from threading import Event, Lock, Thread
import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator

from .local_access import require_local
from .operation import PROCESS, PlcObservation
from .workcell_stages import high, infer_stage

LINE = PROCESS["line"]

_HOST_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$")
_TSAP_PATTERN = re.compile(r"^[0-9A-Fa-f]{4}$")

# S7 area codes
AREA_I = 0x81
AREA_Q = 0x82
AREA_M = 0x83
AREA_DB = 0x84

# Keep the existing I/Q/M images for custom bit bindings. Read the named V
# points and registers from the same catalog used by the point picker.
_BATCH_IO = (
    (AREA_I, 0, 0, 5),
    (AREA_Q, 0, 0, 13),
    (AREA_M, 0, 0, 21),
)
_POINTS = json.loads((Path(__file__).resolve().parents[1] / "shared/plc-memory-map.json").read_text(encoding="utf-8"))
_REGISTER_WIDTH = {"B": 1, "W": 2, "D": 4}
_REGISTERS = {}
for point in _POINTS:
    address = point["address"]
    match = re.fullmatch(r"([MV])([BWD])(\d+)", address)
    if match:
        area, size, start = match.groups()
        _REGISTERS[address] = area, int(start), _REGISTER_WIDTH[size]
_V_BIT_BYTES = sorted({int(address[1:].split(".")[0]) for point in _POINTS
                       if (address := point["address"]).startswith("V") and "." in address})
_GANTRY_FEEDBACK = PROCESS["gantry"]["plcFeedback"]
_AXIS_REAL_REGISTERS = {
    axis[field]
    for axis in (_GANTRY_FEEDBACK["y"], _GANTRY_FEEDBACK["z"])
    for field in ("position", "speed")
}


def _v_read_ranges():
    spans = [(start, start + width) for area, start, width in _REGISTERS.values() if area == "V"]
    spans.extend((byte, byte + 1) for byte in _V_BIT_BYTES)
    ranges = []
    for start, end in sorted(spans):
        if ranges and start <= ranges[-1][1] + 1:
            first, previous_end = ranges[-1]
            ranges[-1] = first, max(end, previous_end)
        else:
            ranges.append((start, end))
    return tuple((AREA_DB, 1, start, end - start) for start, end in ranges)


_V_READ_RANGES = _v_read_ranges()


class S7ProtocolError(RuntimeError):
    """Raised when the PLC rejects or returns an invalid S7comm frame."""


def _parse_tsap(value: str) -> int:
    text = value.strip().upper()
    if not _TSAP_PATTERN.fullmatch(text):
        raise ValueError("TSAP 须为 4 位十六进制数（如 0100、0200）")
    return int(text, 16)


class PlcCollectorConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: StrictBool = True
    host: str = Field(default="192.168.2.1", min_length=1, max_length=128)
    port: int = Field(default=102, ge=1, le=65535)
    localTsap: str = Field(default="0100", min_length=4, max_length=4)
    remoteTsap: str = Field(default="0200", min_length=4, max_length=4)
    interval: float = Field(default=0.25, ge=0.05, le=10.0)

    @field_validator("host")
    @classmethod
    def valid_host(cls, value: str) -> str:
        text = value.strip()
        if not _HOST_PATTERN.fullmatch(text):
            raise ValueError("PLC 主机地址格式不正确（请输入 IP 或主机名，如 192.168.2.1）")
        return text

    @field_validator("localTsap", "remoteTsap")
    @classmethod
    def valid_tsap(cls, value: str) -> str:
        _parse_tsap(value)
        return value.strip().upper()


class PlcCollectorUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: StrictBool | None = None
    host: str | None = Field(default=None, min_length=1, max_length=128)
    port: int | None = Field(default=None, ge=1, le=65535)
    localTsap: str | None = Field(default=None, min_length=4, max_length=4)
    remoteTsap: str | None = Field(default=None, min_length=4, max_length=4)
    interval: float | None = Field(default=None, ge=0.05, le=10.0)

    @field_validator("host")
    @classmethod
    def valid_host(cls, value: str | None) -> str | None:
        if value is None:
            return None
        text = value.strip()
        if not _HOST_PATTERN.fullmatch(text):
            raise ValueError("PLC 主机地址格式不正确（请输入 IP 或主机名，如 192.168.2.1）")
        return text

    @field_validator("localTsap", "remoteTsap")
    @classmethod
    def valid_tsap(cls, value: str | None) -> str | None:
        if value is None:
            return None
        _parse_tsap(value)
        return value.strip().upper()


def _recv_exact(sock: socket.socket, size: int) -> bytes:
    buf = bytearray()
    while len(buf) < size:
        chunk = sock.recv(size - len(buf))
        if not chunk:
            raise EOFError("PLC 断开 TCP 连接")
        buf.extend(chunk)
    return bytes(buf)


def _recv_tpkt(sock: socket.socket) -> bytes:
    hdr = _recv_exact(sock, 4)
    if hdr[0] != 0x03:
        raise S7ProtocolError(f"无效 TPKT 版本号：{hdr[0]:#x}")
    length = struct.unpack(">H", hdr[2:4])[0]
    if length < 4:
        raise S7ProtocolError(f"无效 TPKT 长度：{length}")
    return hdr + _recv_exact(sock, length - 4)


def build_cotp_cr(local_tsap: int, remote_tsap: int) -> bytes:
    payload = bytes([
        0x11, 0xE0, 0x00, 0x00, 0x00, 0x01, 0x00,
        0xC1, 0x02, (local_tsap >> 8) & 0xFF, local_tsap & 0xFF,
        0xC2, 0x02, (remote_tsap >> 8) & 0xFF, remote_tsap & 0xFF,
        0xC0, 0x01, 0x0A,
    ])
    return struct.pack(">BBH", 0x03, 0x00, 4 + len(payload)) + payload


def build_s7_setup(pdu_size: int = 240) -> bytes:
    cotp = b"\x02\xF0\x80"
    params = struct.pack(">BBHHH", 0xF0, 0x00, 1, 1, pdu_size)
    s7 = struct.pack(">BBHHHH", 0x32, 0x01, 0x0000, 0x0001, len(params), 0) + params
    return struct.pack(">BBH", 0x03, 0x00, 4 + len(cotp) + len(s7)) + cotp + s7


def build_s7_read_request(pdu_ref: int, items: list[tuple[int, int, int, int]] | tuple[tuple[int, int, int, int], ...]) -> bytes:
    params = bytearray([0x04, len(items)])
    for area, db_num, start_byte, count in items:
        bit_addr = start_byte * 8
        params.extend(
            struct.pack(
                ">BBBBHHBBB",
                0x12,
                0x0A,
                0x10,
                0x02,  # Transport size: BYTE
                count,
                db_num,
                area,
                (bit_addr >> 16) & 0xFF,
                (bit_addr >> 8) & 0xFF,
            )
        )
        params.append(bit_addr & 0xFF)
    cotp = b"\x02\xF0\x80"
    s7 = struct.pack(">BBHHHH", 0x32, 0x01, 0x0000, pdu_ref & 0xFFFF, len(params), 0) + bytes(params)
    return struct.pack(">BBH", 0x03, 0x00, 4 + len(cotp) + len(s7)) + cotp + s7


def parse_s7_read_response(frame: bytes, expected_items: int) -> list[bytes]:
    if len(frame) < 21:
        raise S7ProtocolError("S7 响应报文长度不足")
    cotp_len = frame[4]
    s7_offset = 4 + 1 + cotp_len
    if len(frame) < s7_offset + 12:
        raise S7ProtocolError("S7 报文头不完整")
    proto_id, msg_type = frame[s7_offset], frame[s7_offset + 1]
    if proto_id != 0x32 or msg_type != 0x03:
        raise S7ProtocolError(f"S7 响应类型异常（proto={proto_id:#x}, type={msg_type:#x}）")
    param_len, _data_len = struct.unpack(">HH", frame[s7_offset + 6 : s7_offset + 10])
    err_cls, err_code = frame[s7_offset + 10], frame[s7_offset + 11]
    if err_cls or err_code:
        raise S7ProtocolError(f"PLC 返回 S7 错误码 {err_cls:#x}/{err_code:#x}")
    pos = s7_offset + 12 + param_len
    results: list[bytes] = []
    for idx in range(expected_items):
        if pos + 4 > len(frame):
            raise S7ProtocolError(f"S7 数据项 {idx} 头部截断")
        return_code = frame[pos]
        transport_size = frame[pos + 1]
        raw_len = struct.unpack(">H", frame[pos + 2 : pos + 4])[0]
        pos += 4
        if return_code != 0xFF:
            raise S7ProtocolError(f"S7 数据项 {idx} 读取被拒绝（code={return_code:#x}）")
        byte_len = raw_len // 8 if transport_size in (0x03, 0x04) else raw_len
        if pos + byte_len > len(frame):
            raise S7ProtocolError(f"S7 数据项 {idx} 负载截断")
        results.append(frame[pos : pos + byte_len])
        pos += byte_len
        if idx + 1 < expected_items and byte_len % 2 == 1 and pos < len(frame):
            pos += 1
    return results


class S7Client:
    """Minimal read-only S7comm client (ISO-on-TCP / RFC1006) for Siemens S7-200 SMART."""

    def __init__(self, host: str, port: int = 102, local_tsap: int = 0x0100, remote_tsap: int = 0x0200, timeout: float = 2.5):
        self.host = host
        self.port = port
        self.local_tsap = local_tsap
        self.remote_tsap = remote_tsap
        self.timeout = timeout
        self._sock: socket.socket | None = None
        self._pdu_ref = 1
        self.pdu_size = 240

    def connect(self):
        self.close()
        sock = socket.create_connection((self.host, self.port), timeout=self.timeout)
        sock.settimeout(self.timeout)
        try:
            sock.sendall(build_cotp_cr(self.local_tsap, self.remote_tsap))
            cc = _recv_tpkt(sock)
            if len(cc) < 6 or (cc[5] & 0xF0) != 0xD0:
                raise S7ProtocolError(f"COTP 握手被 PLC 拒绝（PDU={cc[5]:#x}）")
            sock.sendall(build_s7_setup(240))
            setup_resp = _recv_tpkt(sock)
            if len(setup_resp) < 27 or setup_resp[7] != 0x32 or setup_resp[8] != 0x03:
                raise S7ProtocolError("S7 通信参数协商失败")
            err_cls, err_code = setup_resp[17], setup_resp[18]
            if err_cls or err_code:
                raise S7ProtocolError(f"S7 通信协商返回错误 {err_cls:#x}/{err_code:#x}")
            self.pdu_size = struct.unpack(">H", setup_resp[-2:])[0]
            self._sock = sock
            self._pdu_ref = 2
        except Exception:
            sock.close()
            raise

    def close(self):
        sock = self._sock
        self._sock = None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    def read_areas(self, items: list[tuple[int, int, int, int]] | tuple[tuple[int, int, int, int], ...]) -> list[bytes]:
        if self._sock is None:
            self.connect()
        assert self._sock is not None
        self._pdu_ref = (self._pdu_ref + 1) & 0xFFFF or 2
        req = build_s7_read_request(self._pdu_ref, items)
        self._sock.sendall(req)
        resp = _recv_tpkt(self._sock)
        values = parse_s7_read_response(resp, len(items))
        for item, value in zip(items, values, strict=True):
            if len(value) != item[3]:
                raise S7ProtocolError(f"PLC 返回 {len(value)} 字节，预期 {item[3]} 字节")
        return values

    def __enter__(self) -> S7Client:
        self.connect()
        return self

    def __exit__(self, *_args):
        self.close()


def unpack_bits(prefix: str, start_byte: int, raw: bytes) -> dict[str, int]:
    bits: dict[str, int] = {}
    for offset, byte_val in enumerate(raw):
        byte_addr = start_byte + offset
        for bit in range(8):
            bits[f"{prefix}{byte_addr}.{bit}"] = 1 if (byte_val & (1 << bit)) else 0
    return bits


def _read_v_memory(client: S7Client) -> dict[int, int]:
    memory = {}
    batch = []
    # S7 headers + Read Var parameters, excluding the TPKT/COTP framing.
    request_bytes, response_bytes = 12, 14
    for item in _V_READ_RANGES:
        count = item[3]
        item_response = 4 + count + count % 2
        if batch and max(request_bytes + 12, response_bytes + item_response) > client.pdu_size:
            for (_, _, start, _), raw in zip(batch, client.read_areas(batch), strict=True):
                memory.update((start + offset, value) for offset, value in enumerate(raw))
            batch = []
            request_bytes, response_bytes = 12, 14
        if max(request_bytes + 12, response_bytes + item_response) > client.pdu_size:
            raise S7ProtocolError("PLC 协商的 PDU 小于存储区读取长度")
        batch.append(item)
        request_bytes += 12
        response_bytes += item_response
    if batch:
        for (_, _, start, _), raw in zip(batch, client.read_areas(batch), strict=True):
            memory.update((start + offset, value) for offset, value in enumerate(raw))
    return memory


def _read_registers(m_raw: bytes, v_memory: dict[int, int]) -> dict[str, int | float]:
    registers = {}
    for address, (area, start, width) in _REGISTERS.items():
        raw = bytes(v_memory[start + offset] for offset in range(width)) if area == "V" else m_raw[start : start + width]
        if address in _AXIS_REAL_REGISTERS:
            value = struct.unpack(">f", raw)[0]
            if math.isfinite(value):
                registers[address] = value
        else:
            registers[address] = int.from_bytes(raw, "big")
    return registers


def infer_plc_stage(io: dict[str, int]) -> str:
    return infer_stage(io, {})


def poll_plc_once(client: S7Client, cycle_state: dict[str, Any] | None = None) -> tuple[PlcObservation, dict[str, Any]]:
    i_raw, q_raw, m_raw = client.read_areas(_BATCH_IO)
    v_memory = _read_v_memory(client)

    io: dict[str, int] = {}
    io.update(unpack_bits("I", 0, i_raw))           # I0.0..I4.7 (40)
    io.update(unpack_bits("Q", 0, q_raw))           # Q0.0..Q12.7 (104)
    io.update(unpack_bits("M", 0, m_raw[:15]))      # M0.0..M14.7 (120)
    io.update(unpack_bits("M", 20, m_raw[20:21]))   # M20.0..M20.7 (8)
    for byte in _V_BIT_BYTES:
        io.update(unpack_bits("V", byte, bytes([v_memory[byte]])))
    registers = _read_registers(m_raw, v_memory)

    running = bool(io.get("M0.2"))
    now = time.monotonic()
    state = cycle_state if cycle_state is not None else {}
    if running:
        previous = state.get("io", {})
        stage = state.get("stage")
        new_feed = any(io.get(point) and not previous.get(point) for point in ("Q8.6", "M11.0", "I2.2", "M4.7"))
        next_board = new_feed and state.get("finished", False)
        if not state.get("cycleId") or next_board:
            state["cycleId"] = "LIVE-" + datetime.now().strftime("%Y%m%d-%H%M%S-%f")[:-3]
            state["startedAt"] = now
            state["finished"] = state["gantryHasGripped"] = False
            state["rejectPending"] = False
            stage = "infeed" if next_board else None
        cycle_id = state["cycleId"]
        elapsed = round(max(0.0, now - float(state.get("startedAt", now))), 2)
        if not next_board:
            stage = infer_stage(io, {}, stage, previous)
        if stage == "gantry" and high(io, "I2.0", "M4.1"):
            state["gantryHasGripped"] = True
        if stage == "inspect" and io.get("M10.4") and io.get("M10.6") and not io.get("M10.5"):
            state["rejectPending"] = True
        if ((stage == "gantry" and state.get("gantryHasGripped") and
                high(io, "I2.1", "M4.0") and not high(io, "I2.0", "M4.1")) or
                (stage == "inspect" and state.get("rejectPending") and
                 high(io, "I1.4", "M4.2") and not high(io, "I1.3", "M4.3"))):
            state["finished"] = True
        state.update(io=io, stage=stage)
    else:
        state.clear()
        cycle_id = ""
        elapsed = 0.0
        stage = None

    obs = PlcObservation(
        running=running,
        cycleId=cycle_id,
        stage=stage,
        elapsed=elapsed,
        io=io,
        registers=registers,
    )

    mode = "auto" if io.get("M0.1") else ("manual" if io.get("M0.0") else "unknown")
    counts = {
        area: sum(1 for k, v in io.items() if k.startswith(area) and v)
        for area in ("I", "Q", "M", "V")
    }
    summary = {
        "pduSize": client.pdu_size,
        "mode": mode,
        "running": running,
        "stopped": bool(io.get("M0.3")),
        "pointCount": len(io),
        "registerCount": len(registers),
        "activeCounts": counts,
        "yAxisPos": registers.get(_GANTRY_FEEDBACK["y"]["position"]),
        "yAxisSpeed": registers.get(_GANTRY_FEEDBACK["y"]["speed"]),
        "zAxisPos": registers.get(_GANTRY_FEEDBACK["z"]["position"]),
        "zAxisSpeed": registers.get(_GANTRY_FEEDBACK["z"]["speed"]),
        "yHomed": bool(io.get("V710.1")),
        "zHomed": bool(io.get("V810.1")),
        "rawHex": {
            "I": i_raw.hex(),
            "Q": q_raw.hex(),
            "M": m_raw[:15].hex(),
        },
    }
    return obs, summary


class PlcCollectorManager:
    """Background S7comm poller managed inside the local workstation backend."""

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
        self.last_summary: dict[str, Any] | None = None
        self._cycle_state: dict[str, Any] = {}

    def _load_config(self) -> PlcCollectorConfig:
        try:
            raw = json.loads(self.path.read_bytes())
            return PlcCollectorConfig.model_validate(raw)
        except (FileNotFoundError, OSError, ValueError):
            return PlcCollectorConfig()

    def _save_config(self, config: PlcCollectorConfig):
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
            self._thread = Thread(target=self._loop, name="plc-s7-collector", daemon=True)
            self._thread.start()

    def stop(self):
        self._stop.set()
        self._wake.set()
        thread = self._thread
        if thread and thread.is_alive():
            thread.join(timeout=2.5)

    def refresh_access(self):
        with self.lock:
            self.connected = False
            self.last_summary = None
            self.error = ""
        self._wake.set()

    def status(self) -> dict[str, Any]:
        with self.lock:
            cfg = self.config
            paused = self.workcell.io_debug_enabled
            return {
                "enabled": cfg.enabled,
                "host": cfg.host,
                "port": cfg.port,
                "localTsap": cfg.localTsap,
                "remoteTsap": cfg.remoteTsap,
                "interval": cfg.interval,
                "connected": self.connected and not paused,
                "paused": paused,
                "lastSampleAtMs": self.last_sample_ms,
                "latencyMs": self.latency_ms,
                "error": "" if paused else self.error,
                "sampleCount": self.sample_count,
                "summary": None if paused else self.last_summary,
            }

    def update(self, patch: PlcCollectorUpdate) -> dict[str, Any]:
        with self.lock:
            updates = patch.model_dump(exclude_unset=True)
            next_cfg = self.config.model_copy(update=updates)
            self.config = next_cfg
            self._save_config(next_cfg)
            if not next_cfg.enabled:
                self.connected = False
                self.error = ""
        self._wake.set()
        self.start()
        return self.status()

    def test(self, patch: PlcCollectorUpdate | None = None) -> dict[str, Any]:
        access = self.workcell.live_access_token()
        if access is None:
            raise HTTPException(409, "IO 调试期间暂停 PLC 连接测试。")
        with self.lock:
            cfg = self.config
            if patch is not None:
                cfg = cfg.model_copy(update=patch.model_dump(exclude_unset=True))
        started = time.monotonic()
        with S7Client(
            cfg.host,
            cfg.port,
            local_tsap=_parse_tsap(cfg.localTsap),
            remote_tsap=_parse_tsap(cfg.remoteTsap),
            timeout=2.5,
        ) as client:
            obs, summary = poll_plc_once(client)
        if access != self.workcell.live_access_token():
            raise HTTPException(409, "实时接入已切换，请重试。")
        latency_ms = round((time.monotonic() - started) * 1000)
        return {
            "ok": True,
            "latencyMs": latency_ms,
            "running": obs.running,
            "stage": obs.stage,
            **summary,
        }

    def _loop(self):
        client: S7Client | None = None
        client_sig = None
        while not self._stop.is_set():
            self._wake.clear()
            with self.lock:
                cfg = self.config
            access = self.workcell.live_access_token()
            if not cfg.enabled or access is None:
                if client is not None:
                    client.close()
                    client = None
                self._wake.wait(0.5)
                continue
            sig = (cfg.host, cfg.port, cfg.localTsap, cfg.remoteTsap, access)
            if client is None or sig != client_sig:
                if client is not None:
                    client.close()
                client = S7Client(
                    cfg.host,
                    cfg.port,
                    local_tsap=_parse_tsap(cfg.localTsap),
                    remote_tsap=_parse_tsap(cfg.remoteTsap),
                    timeout=2.5,
                )
                client_sig = sig
                self._cycle_state.clear()
            started = time.monotonic()
            try:
                obs, summary = poll_plc_once(client, self._cycle_state)
                if cfg is not self.config or not self.workcell.observe("plc", obs, access=access):
                    continue
                elapsed_ms = round((time.monotonic() - started) * 1000)
                with self.lock:
                    self.connected = True
                    self.last_sample_ms = round(time.time() * 1000)
                    self.latency_ms = elapsed_ms
                    self.error = ""
                    self.sample_count += 1
                    self.last_summary = summary
                wait = max(0.05, float(cfg.interval) - (time.monotonic() - started))
                self._wake.wait(wait)
            except (OSError, TimeoutError, EOFError, S7ProtocolError, ValueError) as err:
                client.close()
                client = None
                with self.lock:
                    self.connected = False
                    self.error = f"无法采集 PLC {cfg.host}:{cfg.port}（{err}）"
                self._wake.wait(1.5)
        if client is not None:
            client.close()


def plc_router(workcell, manager: PlcCollectorManager):
    router = APIRouter(prefix=f"/api/v1/lines/{LINE}", tags=["plc"])

    @router.get("/plc/collector", dependencies=[Depends(require_local)])
    def get_collector():
        return manager.status()

    @router.put("/plc/collector", dependencies=[Depends(require_local)])
    def update_collector(body: PlcCollectorUpdate):
        try:
            return manager.update(body)
        except ValueError as err:
            raise HTTPException(422, str(err)) from err

    @router.post("/plc/collector/test", dependencies=[Depends(require_local)])
    def test_collector(body: PlcCollectorUpdate | None = None):
        try:
            return manager.test(body)
        except (OSError, TimeoutError, EOFError, S7ProtocolError) as err:
            raise HTTPException(502, f"无法连接 Siemens PLC：{err}") from err
        except ValueError as err:
            raise HTTPException(422, str(err)) from err

    return router
