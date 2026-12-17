"""Background Siemens S7-200 SMART telemetry over S7comm or the Web API."""

from __future__ import annotations

from contextlib import contextmanager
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
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, SecretStr, StrictBool, field_validator

from .local_access import require_local
from .operation import PROCESS, PlcObservation, gantry_drop_coordinates, sample_timeout, vision_signals
from .plc_web import HMI_SPEED_ADDRESSES, WebPlcClient, WebPlcCredentials, WebPlcError
from .workcell_io import POINTS
from .workcell_stages import infer_stage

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
_SHARED = Path(__file__).resolve().parents[1] / "shared"
_POINTS = json.loads((_SHARED / "plc-memory-map.json").read_text(encoding="utf-8"))
_HMI_TAGS = json.loads((_SHARED / "hmi-project.json").read_text(encoding="utf-8"))["tags"]
_REGISTER_WIDTH = {"B": 1, "W": 2, "D": 4}
_ADDRESSES = sorted({point["address"] for point in _POINTS + _HMI_TAGS} | POINTS.keys())
_REGISTERS = {}
for address in _ADDRESSES:
    match = re.fullmatch(r"([MV])([BWD])(\d+)", address)
    if match:
        area, size, start = match.groups()
        _REGISTERS[address] = area, int(start), _REGISTER_WIDTH[size]
_V_BIT_BYTES = sorted({int(address[1:].split(".")[0]) for address in _ADDRESSES
                       if address.startswith("V") and "." in address})
_GANTRY_FEEDBACK = PROCESS["gantry"]["plcFeedback"]
_AXIS_REAL_REGISTERS = {
    axis[field]
    for axis in (_GANTRY_FEEDBACK["y"], _GANTRY_FEEDBACK["z"])
    for field in ("position", "speed")
}
_FAST_REAL_REGISTERS = _AXIS_REAL_REGISTERS | set(gantry_drop_coordinates)
_REAL_REGISTERS = _FAST_REAL_REGISTERS | {tag["address"] for tag in _HMI_TAGS if tag["kind"] == "real"}


def _merge_ranges(spans):
    ranges = []
    for start, end in sorted(spans):
        if ranges and start <= ranges[-1][1] + 1:
            first, previous_end = ranges[-1]
            ranges[-1] = first, max(end, previous_end)
        else:
            ranges.append((start, end))
    return ranges


def _v_read_ranges():
    spans = [(start, start + width) for area, start, width in _REGISTERS.values() if area == "V"]
    spans.extend((byte, byte + 1) for byte in _V_BIT_BYTES)
    return tuple((AREA_DB, 1, start, end - start) for start, end in _merge_ranges(spans))


_V_READ_RANGES = _v_read_ranges()

PlcAccessMode = Literal["read-only", "read-write"]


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
    accessMode: PlcAccessMode = "read-only"
    host: str = Field(default="192.168.2.1", min_length=1, max_length=128)
    port: int = Field(default=102, ge=1, le=65535)
    localTsap: str = Field(default="0100", min_length=4, max_length=4)
    remoteTsap: str = Field(default="0200", min_length=4, max_length=4)
    interval: float = Field(default=0.25, ge=0.05, le=10.0)
    webInterval: float = Field(default=0.5, ge=0.5, le=2.0)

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
    accessMode: PlcAccessMode | None = None
    host: str | None = Field(default=None, min_length=1, max_length=128)
    port: int | None = Field(default=None, ge=1, le=65535)
    localTsap: str | None = Field(default=None, min_length=4, max_length=4)
    remoteTsap: str | None = Field(default=None, min_length=4, max_length=4)
    interval: float | None = Field(default=None, ge=0.05, le=10.0)
    webInterval: float | None = Field(default=None, ge=0.5, le=2.0)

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
        if address in _REAL_REGISTERS:
            value = _decode_real(raw)
            if value is not None:
                registers[address] = value
        else:
            registers[address] = int.from_bytes(raw, "big")
    return registers


def _decode_real(raw: bytes) -> float | None:
    value = struct.unpack(">f", raw)[0]
    return value if math.isfinite(value) else None


def infer_plc_stage(io: dict[str, int]) -> str:
    return infer_stage(io, {})


def poll_plc_once(client: S7Client, cycle_state: dict[str, Any] | None = None) -> tuple[PlcObservation, dict[str, Any]]:
    i_raw, q_raw, m_raw = client.read_areas(_BATCH_IO)
    v_memory = _read_v_memory(client)
    registers = _read_registers(m_raw, v_memory)
    return _build_sample(i_raw, q_raw, m_raw, v_memory, registers, cycle_state, pdu_size=client.pdu_size)


def _build_sample(i_raw, q_raw, m_raw, v_memory, registers, cycle_state, *, pdu_size=None):
    io: dict[str, int] = {}
    io.update(unpack_bits("I", 0, i_raw))           # I0.0..I4.7 (40)
    io.update(unpack_bits("Q", 0, q_raw))           # Q0.0..Q12.7 (104)
    io.update(unpack_bits("M", 0, m_raw[:15]))      # M0.0..M14.7 (120)
    io.update(unpack_bits("M", 20, m_raw[20:21]))   # M20.0..M20.7 (8)
    for byte in _V_BIT_BYTES:
        io.update(unpack_bits("V", byte, bytes([v_memory[byte]])))
    obs = PlcObservation(io=io, registers=registers, running=False)

    counts = {
        area: sum(1 for k, v in io.items() if k.startswith(area) and v)
        for area in ("I", "Q", "M", "V")
    }
    summary = {
        "pduSize": pdu_size,
        "mode": "unknown",
        "running": obs.running,
        "stage": obs.stage,
        "stopped": io.get(PROCESS["stopSignal"]) == PROCESS["stopActiveLevel"],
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


def _web_read_blocks(area: str, start: int, count: int):
    blocks = []
    for size, width in reversed(_REGISTER_WIDTH.items()):
        while count >= width:
            blocks.append((f"{area}{size}{start}", start, width))
            start += width
            count -= width
    return tuple(blocks)


_WEB_IO_BLOCKS = tuple(_web_read_blocks(area, start, count)
                       for area, (_, _, start, count) in zip("IQM", _BATCH_IO, strict=True))
_WEB_V_BIT_BLOCKS = tuple(block
                          for start, end in _merge_ranges((byte, byte + 1) for byte in _V_BIT_BYTES)
                          for block in _web_read_blocks("V", start, end - start))
_WEB_FAST_ADDRESSES = tuple(address for blocks in (*_WEB_IO_BLOCKS, _WEB_V_BIT_BLOCKS)
                            for address, _, _ in blocks) + tuple(sorted(_FAST_REAL_REGISTERS))
_WEB_SLOW_ADDRESSES = tuple(address for address, (area, _, _) in _REGISTERS.items()
                            if area == "V" and address not in _FAST_REAL_REGISTERS)
_WEB_REGISTER_REFRESH = 3.0
_VISION_RESULT_DELAY = 1.0
_VISION_DONE_HOLD = 1.0
_VISION_PENDING = {"queued", "waiting-done"}


class WebPlcSampler:
    def __init__(self, client: WebPlcClient, reader: S7Client | None = None):
        self.client = client
        self.reader = reader
        self._has_s7_sample = False
        self._write_error = ""
        self._refresh_at = 0.0
        self._registers: dict[str, int] = {}

    def poll(self, cycle_state=None):
        if self.reader is not None:
            try:
                obs, summary = poll_plc_once(self.reader, cycle_state)
            except (OSError, EOFError, S7ProtocolError):
                if self._has_s7_sample:
                    raise
                self.reader.close()
                self.reader = None
            else:
                if not self._has_s7_sample:
                    self._has_s7_sample = True
                    try:
                        with self.write_session():
                            pass
                    except WebPlcError:
                        pass  # Read telemetry is available even if the write account needs attention.
                return obs, self._web_summary(summary, "s7")

        refresh = time.monotonic() >= self._refresh_at
        addresses = _WEB_FAST_ADDRESSES + _WEB_SLOW_ADDRESSES if refresh else _WEB_FAST_ADDRESSES
        values = self.client.read(addresses)
        if refresh:
            self._registers = {}
            for address in _WEB_SLOW_ADDRESSES:
                raw = values[address]
                value = _decode_real(raw.to_bytes(4, "big")) if address in _REAL_REGISTERS else raw
                if value is not None:
                    self._registers[address] = value
            self._refresh_at = time.monotonic() + _WEB_REGISTER_REFRESH

        i_raw, q_raw, m_raw = (b"".join(values[address].to_bytes(width, "big") for address, _, width in blocks)
                               for blocks in _WEB_IO_BLOCKS)
        v_memory = {}
        for address, start, width in _WEB_V_BIT_BLOCKS:
            v_memory.update((start + offset, byte)
                            for offset, byte in enumerate(values[address].to_bytes(width, "big")))
        registers = dict(self._registers)
        for address, (area, start, width) in _REGISTERS.items():
            if area == "M":
                registers[address] = int.from_bytes(m_raw[start : start + width], "big")
            elif address in _FAST_REAL_REGISTERS:
                value = _decode_real(values[address].to_bytes(width, "big"))
                if value is not None:
                    registers[address] = value
        obs, summary = _build_sample(i_raw, q_raw, m_raw, v_memory, registers, cycle_state)
        return obs, self._web_summary(summary, "web")

    def _web_summary(self, summary, transport):
        summary["readTransport"] = transport
        summary["webWriteAllowed"] = self.client.write_allowed
        if self._write_error:
            summary["webWriteError"] = self._write_error
        summary["webSessionRecoveries"] = self.client.session_recoveries
        summary["webInvalidSessions"] = self.client.invalid_sessions
        return summary

    @contextmanager
    def write_session(self):
        use_temporary_session = self.reader is not None
        try:
            allowed = self.client.authenticate() if use_temporary_session else self.client.write_allowed
            yield allowed
        except WebPlcError as error:
            self._write_error = str(error)
            raise
        else:
            self._write_error = ""
        finally:
            if use_temporary_session:
                self.client.close()

    def close(self):
        if self.reader is not None:
            self.reader.close()
        self.client.close()

    def write_hmi_speed(self, address: str, value: float):
        self._refresh_at = 0.0  # Refresh even when the write result is uncertain.
        self.client.write_hmi_speed(address, value)


class PlcCollectorManager:
    """Poll a single PLC transport and publish its samples to the workcell."""

    def __init__(self, workcell, config_path: str | Path):
        self.workcell = workcell
        self.path = Path(config_path)
        self.web_credentials_path = self.path.with_name("plc-web-credentials.json")
        self.lock = Lock()
        self._sample_lock = Lock()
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
        self._vision_write = None
        self._vision_hold_until = None
        self._vision_prepared = None
        self._vision_reset = None
        self._vision_retry_at = 0.0
        self._hmi_session = None
        self._web_credentials_generation = 0

    def offer_vision_result(self, cycle_id, visit, inspection_id, verdict):
        target = cycle_id, visit
        if verdict not in ("ok", "ng") or self.workcell.vision_target() != target:
            return
        with self.lock:
            if self._vision_write and self._vision_write["target"] == target:
                return
            state = "queued" if self.config.enabled and self.config.accessMode == "read-write" else "read-only"
            self._vision_write = {"target": target, "inspectionId": inspection_id, "verdict": verdict, "state": state}
        self._wake.set()

    def vision_write_status(self, inspection_id=None):
        with self.lock:
            entry = self._vision_write
            if not entry or (inspection_id is not None and inspection_id != entry["inspectionId"]):
                return None
            return {key: entry[key] for key in ("inspectionId", "verdict", "state", "error") if key in entry}

    def _service_vision(self, sampler, obs, cfg):
        target = self.workcell.vision_target()
        with self.lock:
            entry = self._vision_write
            pending = bool(entry and entry["state"] in _VISION_PENDING)
            if pending and target != entry["target"]:
                entry["state"] = "expired"
                pending = False
        if not isinstance(sampler, WebPlcSampler):
            return
        # The pulse belongs to the physical outputs. A new inspection can queue a
        # result, but neither that result nor robot placement may shorten the pulse.
        hold_until = self._vision_hold_until
        if hold_until is not None and time.monotonic() < hold_until:
            return hold_until
        if not pending and time.monotonic() < self._vision_retry_at:
            return

        done, ok, ng = (vision_signals[key] for key in ("done", "ok", "ng"))
        reset = self.workcell.vision_reset_marker()
        placement = reset is not None and reset != self._vision_reset
        sent = entry is not None and entry["state"] == "sent"
        timed = sent and not placement and self.workcell.can_reset_vision(entry["target"])

        def valid():
            return (cfg is self.config and not self._stop.is_set() and self.workcell.vision_target() == target
                    and (not timed or (self._vision_write is entry and self.workcell.can_reset_vision(entry["target"]))))

        def reset_complete():
            self._vision_hold_until = None
            self._vision_reset = reset
            self._vision_prepared = target if timed else None
            if sent:
                with self.lock:
                    entry["state"] = "reset"
                    entry.pop("error", None)

        reset_needed = placement or timed or (hold_until is not None and target is not None)
        reset_write = reset_needed and any(obs.io.get(address) != 0 for address in (done, ok, ng))
        if reset_needed and not reset_write:
            reset_complete()
        preparing = not timed and target is not None and (pending or placement or target != self._vision_prepared)
        if not reset_write and not preparing:
            return
        waiting = pending and entry["state"] == "waiting-done"
        due_at = entry["doneAt"] if waiting else None
        if not reset_write and due_at is not None and time.monotonic() < due_at:
            return due_at
        if not reset_write and not pending and not any(obs.io.get(address) for address in (done, ok, ng)):
            self._vision_prepared = target
            return
        try:
            if not valid():
                return
            with sampler.write_session() as write_allowed:
                if not write_allowed:
                    self._vision_retry_at = time.monotonic() + 1.5
                    if pending or timed:
                        with self.lock:
                            if pending:
                                entry["state"] = "failed"
                            entry["error"] = "WebPLC 用户未授予写入权限。"
                    return
                if not valid():
                    return
                if reset_write:
                    sampler.client.write_vision_bits({done: 0, ok: 0, ng: 0})
                    self.workcell.record_vision_reset()
                    reset_complete()
                if not preparing:
                    return
                if waiting:
                    if time.monotonic() < due_at:
                        return due_at
                    sampler.client.write_vision_bits({done: 1})
                    with self.lock:
                        if entry["state"] == "waiting-done":
                            entry["state"] = "sent"
                            self._vision_hold_until = time.monotonic() + _VISION_DONE_HOLD
                            return self._vision_hold_until
                    return

                if not reset_write and obs.io.get(done):
                    sampler.client.write_vision_bits({done: 0})
                if pending or (not reset_write and (obs.io.get(ok) or obs.io.get(ng))):
                    if not valid():
                        return
                    verdict = entry["verdict"] if pending else None
                    sampler.client.write_vision_bits({ok: int(verdict == "ok"), ng: int(verdict == "ng")})
                self._vision_prepared = target
                if pending:
                    done_at = time.monotonic() + _VISION_RESULT_DELAY
                    with self.lock:
                        if entry["state"] == "queued":
                            entry.update(state="waiting-done", doneAt=done_at)
                            return done_at
        except WebPlcError as error:
            if pending:
                self._vision_prepared = target
                with self.lock:
                    entry.update(state="failed", error=str(error))
            else:
                if timed:
                    with self.lock:
                        entry["error"] = str(error)
                self._vision_prepared = None
                if sampler.reader is None:
                    raise
                self._vision_retry_at = time.monotonic() + 1.5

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
            self._thread = Thread(target=self._loop, name="plc-collector", daemon=True)
            self._thread.start()

    def stop(self):
        self._stop.set()
        self._wake.set()
        thread = self._thread
        if thread and thread.is_alive():
            thread.join(timeout=2.5)

    def refresh_access(self):
        with self.lock:
            self._reset_status()
            self._vision_hold_until = None
            if self._vision_write and self._vision_write["state"] in _VISION_PENDING | {"sent"}:
                self._vision_write["state"] = "expired"
        self._wake.set()

    def _reset_status(self):
        self.connected = False
        self.last_summary = None
        self.last_sample_ms = self.latency_ms = None
        self.error = ""
        self._hmi_session = None

    def web_credentials_status(self, host: str) -> dict[str, Any]:
        try:
            credentials = WebPlcCredentials.load(host, self.web_credentials_path)
        except ValueError:
            return {"username": "", "hasPassword": False, "certificateSha256": ""}
        return {"username": credentials.username, "hasPassword": True,
                "certificateSha256": credentials.certificate_sha256}

    def save_web_credentials(self, body: WebPlcSettings) -> dict[str, Any]:
        if not _HOST_PATTERN.fullmatch(body.host):
            raise ValueError("请输入有效的 PLC 地址。")
        with self._sample_lock:
            if body.password is not None and body.password.get_secret_value():
                credentials = WebPlcCredentials.from_password(
                    body.username, body.password.get_secret_value(), body.certificateSha256)
            else:
                previous = WebPlcCredentials.load(body.host, self.web_credentials_path)
                if previous.username != body.username.strip():
                    raise ValueError("更换 WebPLC 账号时请同时输入密码。")
                credentials = previous.with_certificate(body.certificateSha256)
            credentials.save(body.host, self.web_credentials_path)
            with self.lock:
                if self.config.accessMode == "read-write" and self.config.host.lower() == body.host.lower():
                    self._web_credentials_generation += 1
                    self._reset_status()
        self._wake.set()
        return self.web_credentials_status(body.host)

    def set_hmi_speed(self, address: str, value: float, expected: float):
        if address not in HMI_SPEED_ADDRESSES:
            raise HTTPException(422, "不是可设置的 HMI 参数。")
        with self._sample_lock:
            access = self.workcell.live_access_token()
            with self.lock:
                session = self._hmi_session
                if not access or not self.connected or self._stop.is_set() or not session:
                    raise HTTPException(409, "PLC 尚未通过 WebPLC 读写模式接入，或当前处于仿真。")
                sampler, cfg, token = session
                if cfg is not self.config or token != access:
                    raise HTTPException(409, "PLC 会话已切换，请刷新读数后重试。")
            client = sampler.client
            test_trigger = {"VD4004": "VB4008", "VD4104": "VB4108"}.get(address)
            with sampler.write_session() as write_allowed:
                if not write_allowed:
                    raise HTTPException(403, "当前 WebPLC 账号没有写入权限。")
                addresses = (address, "MB0", "VB700", "VB800", "VD706", "VD806")
                values = client.read((*addresses, test_trigger) if test_trigger else addresses)
                axes_still = all(_decode_real(values[key].to_bytes(4, "big")) == 0 for key in ("VD706", "VD806"))
                if values["MB0"] & 7 != 1 or (values["VB700"] | values["VB800"]) & 7 or not axes_still:
                    raise HTTPException(409, "设备必须处于手动模式，且作业与两个滑台轴均需停止。")
                if test_trigger and values[test_trigger] & 3:
                    raise HTTPException(409, "定位测试的启动或停止信号尚未释放。")
                current = _decode_real(values[address].to_bytes(4, "big"))
                if current is None or current <= 0 or expected != current:
                    raise HTTPException(409, "PLC 当前速度与页面基准不同或无效，请重新读取。")
                if not 0 < value <= current:
                    raise HTTPException(422, "在现场速度上限未确认前，设置值须大于零且不高于 PLC 当前速度。")
                raw = struct.pack(">f", value)
                target = _decode_real(raw)
                if target is None or target <= 0:
                    raise HTTPException(422, "设置值无法表示为有效的 PLC REAL。")
                with self.lock:
                    if cfg is not self.config or self._stop.is_set() or access != self.workcell.live_access_token():
                        raise HTTPException(409, "PLC 会话已切换，请刷新读数后重试。")
                    if target != current:
                        sampler.write_hmi_speed(address, target)
                observed = client.read((address,))[address]
                if observed != int.from_bytes(raw, "big"):
                    raise HTTPException(409, "PLC 回读值与设置值不同，请核对现场 HMI。")
                self._wake.set()
                return {"address": address, "value": target}

    def status(self) -> dict[str, Any]:
        with self.lock:
            cfg = self.config
            paused = self.workcell.io_debug_enabled
            return {
                "enabled": cfg.enabled,
                "accessMode": cfg.accessMode,
                "host": cfg.host,
                "port": cfg.port,
                "localTsap": cfg.localTsap,
                "remoteTsap": cfg.remoteTsap,
                "interval": cfg.interval,
                "webInterval": cfg.webInterval,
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
            next_cfg = self.config.model_copy(update=patch.model_dump(exclude_none=True))
            if next_cfg.enabled and next_cfg.accessMode == "read-write":
                WebPlcCredentials.load(next_cfg.host, self.web_credentials_path)
            self._save_config(next_cfg)
            if self.config != next_cfg:
                self._reset_status()
                self._vision_hold_until = None
                if self._vision_write and self._vision_write["state"] in _VISION_PENDING | {"sent"}:
                    self._vision_write["state"] = "expired"
            self.config = next_cfg
        self._wake.set()
        self.start()
        return self.status()

    def _make_client(self, cfg: PlcCollectorConfig) -> S7Client | WebPlcSampler:
        reader = S7Client(cfg.host, cfg.port, _parse_tsap(cfg.localTsap), _parse_tsap(cfg.remoteTsap))
        if cfg.accessMode == "read-write":
            credentials = WebPlcCredentials.load(cfg.host, self.web_credentials_path)
            return WebPlcSampler(WebPlcClient(cfg.host, credentials), reader)
        return reader

    @staticmethod
    def _sample(client: S7Client | WebPlcSampler, cycle_state=None):
        if isinstance(client, WebPlcSampler):
            return client.poll(cycle_state)
        return poll_plc_once(client, cycle_state)

    def test(self, patch: PlcCollectorUpdate | None = None) -> dict[str, Any]:
        access = self.workcell.live_access_token()
        if access is None:
            raise HTTPException(409, "IO 调试期间暂停 PLC 连接测试。")
        with self.lock:
            cfg = self.config
            if patch is not None:
                cfg = cfg.model_copy(update=patch.model_dump(exclude_none=True))
        if cfg.accessMode == "read-write":
            with self._sample_lock:
                with self.lock:
                    active = self.config.enabled and self.config.accessMode == "read-write" and self.config.host == cfg.host
                    if active and self._thread and self._thread.is_alive():
                        # Another login with the same username would invalidate the poller's token.
                        if self.connected and self.last_summary and self.last_sample_ms is not None:
                            age = time.time() - self.last_sample_ms / 1000
                            if 0 <= age <= sample_timeout and access == self.workcell.live_access_token():
                                return {"ok": True, "latencyMs": self.latency_ms, **self.last_summary}
                        raise HTTPException(502 if self.error else 409, self.error or "WebPLC 正在等待首个采样，请稍后重试。")
                return self._test_connection(cfg, access)
        return self._test_connection(cfg, access)

    def _test_connection(self, cfg, access):
        if access != self.workcell.live_access_token():
            raise HTTPException(409, "实时接入已切换，请重试。")
        started = time.monotonic()
        client = self._make_client(cfg)
        try:
            _, summary = self._sample(client)
            latency_ms = round((time.monotonic() - started) * 1000)
        finally:
            client.close()
        if access != self.workcell.live_access_token():
            raise HTTPException(409, "实时接入已切换，请重试。")
        return {"ok": True, "latencyMs": latency_ms, **summary}

    def _loop(self):
        client: S7Client | WebPlcSampler | None = None
        client_sig = None
        source_sig = None
        retry_wait = 1.5
        try:
            while not self._stop.is_set():
                self._wake.clear()
                with self._sample_lock:
                    with self.lock:
                        cfg = self.config
                    access = self.workcell.live_access_token()
                    if not cfg.enabled or access is None:
                        if client is not None:
                            client.close()
                            client = None
                        source_sig = None
                        wait = 0.5
                    else:
                        source = (cfg.host, cfg.port, cfg.localTsap, cfg.remoteTsap, access)
                        web = cfg.accessMode == "read-write"
                        sig = (source, cfg.accessMode, self._web_credentials_generation if web else None)
                        if source != source_sig:
                            self._cycle_state.clear()
                            source_sig = source
                        if sig != client_sig:
                            if client is not None:
                                client.close()
                                client = None
                            client_sig = sig
                            self._vision_prepared = None
                            self._vision_retry_at = 0.0
                            retry_wait = 1.5

                        started = time.monotonic()
                        try:
                            if client is None:
                                client = self._make_client(cfg)
                            cycle_state = self._cycle_state.copy()
                            obs, summary = self._sample(client, cycle_state)
                            with self.lock:
                                accepted = cfg is self.config and not self._stop.is_set() and self.workcell.observe("plc", obs, access=access)
                                if accepted:
                                    self._cycle_state = cycle_state
                                    self.connected = True
                                    self.last_sample_ms = round(time.time() * 1000)
                                    self.latency_ms = round((time.monotonic() - started) * 1000)
                                    self.error = ""
                                    self.sample_count += 1
                                    self.last_summary = summary
                                    self._hmi_session = (client, cfg, access) if isinstance(client, WebPlcSampler) else None
                            deadline = self._service_vision(client, obs, cfg) if accepted else None
                            web_reads = isinstance(client, WebPlcSampler) and client.reader is None
                            wait = cfg.webInterval if web_reads else max(0.05, cfg.interval - (time.monotonic() - started))
                            if deadline is not None:
                                wait = min(wait, max(0., deadline - time.monotonic()))
                            retry_wait = 1.5
                        except (OSError, EOFError, S7ProtocolError, WebPlcError, ValueError) as err:
                            if client is not None:
                                client.close()
                                client = None
                            with self.lock:
                                if cfg is self.config:
                                    if not web:
                                        self._cycle_state.clear()
                                    self._reset_status()
                                    if self._vision_write and self._vision_write["state"] in _VISION_PENDING:
                                        self._vision_write["state"] = "expired"
                                    self.error = f"无法采集 PLC {cfg.host}:{443 if web else cfg.port}（{err}）"
                            wait = retry_wait
                            if web:
                                retry_wait = min(12.0, retry_wait * 2)
                self._wake.wait(wait)
        finally:
            if client is not None:
                with self._sample_lock:
                    client.close()


class HmiSpeedEdit(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    address: str
    value: FiniteFloat
    expected: FiniteFloat


class WebPlcSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    host: str
    username: str
    password: SecretStr | None = None
    certificateSha256: str = ""


def plc_router(workcell, manager: PlcCollectorManager):
    router = APIRouter(prefix=f"/api/v1/lines/{LINE}", tags=["plc"])

    @router.get("/plc/collector", dependencies=[Depends(require_local)])
    def get_collector():
        return manager.status()

    @router.get("/plc/web-credentials", dependencies=[Depends(require_local)])
    def get_web_credentials(host: str):
        return manager.web_credentials_status(host.strip())

    @router.put("/plc/web-credentials", dependencies=[Depends(require_local)])
    def save_web_credentials(body: WebPlcSettings):
        try:
            return manager.save_web_credentials(body)
        except OSError as err:
            raise HTTPException(500, "无法将 WebPLC 凭据保存到本机。") from err
        except ValueError as err:
            raise HTTPException(422, str(err)) from err

    @router.put("/plc/hmi/speed", dependencies=[Depends(require_local)])
    def set_hmi_speed(body: HmiSpeedEdit):
        try:
            return manager.set_hmi_speed(body.address, body.value, body.expected)
        except WebPlcError as err:
            raise HTTPException(502, f"无法确认 PLC 写入结果，请检查回读。{err}") from err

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
        except (OSError, EOFError, S7ProtocolError, WebPlcError) as err:
            raise HTTPException(502, f"无法连接 Siemens PLC：{err}") from err
        except ValueError as err:
            raise HTTPException(422, str(err)) from err

    return router
