"""Authenticated access to the Siemens S7-200 SMART Web API."""

from __future__ import annotations

from dataclasses import dataclass, field
from hashlib import sha256, sha512
from http.client import HTTPException, HTTPSConnection
import json
import math
import os
from pathlib import Path
import re
import ssl
from tempfile import NamedTemporaryFile
from typing import Any


_MAX_READ_ITEMS = 32
_MAX_RESPONSE_BYTES = 64 * 1024
_INVALID_SESSION = 3003
_COOKIE = re.compile(r"(?:Session-Id=)?[A-Za-z0-9+/=_-]+")
_WIDTHS = {"B": 1, "W": 2, "D": 4}
HMI_SPEED_ADDRESSES = frozenset(json.loads(
    (Path(__file__).resolve().parents[1] / "shared/hmi-speed-settings.json").read_text(encoding="utf-8")
))


class WebPlcError(RuntimeError):
    """A WebPLC connection or response could not be used."""

    def __init__(self, message: str, *, code: int | None = None):
        super().__init__(message)
        self.code = code


def _unprotect_password(value: str) -> str:
    if os.name != "nt":
        raise ValueError("此 WebPLC 凭据由 Windows 加密，请使用环境变量配置账号。")

    import ctypes
    from ctypes import wintypes

    class DataBlob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]

    encrypted = bytes.fromhex(value)
    buffer = ctypes.create_string_buffer(encrypted)
    source = DataBlob(len(encrypted), ctypes.cast(buffer, ctypes.c_void_p))
    result = DataBlob()
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p
    if not crypt32.CryptUnprotectData(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
        raise ValueError("当前 Windows 用户无法解密 WebPLC 凭据。")
    try:
        return ctypes.string_at(result.data, result.size).decode("utf-16-le")
    finally:
        ctypes.memset(result.data, 0, result.size)
        kernel32.LocalFree(result.data)


@dataclass(frozen=True)
class WebPlcCredentials:
    username: str
    password_digest: str = field(repr=False)
    certificate_sha256: str = ""

    @classmethod
    def load(cls, host: str, path: Path) -> WebPlcCredentials:
        username = os.environ.get("IOT_PLC_WEB_USERNAME", "")
        password = os.environ.get("IOT_PLC_WEB_PASSWORD", "")
        fingerprint = os.environ.get("IOT_PLC_WEB_CERT_SHA256", "")
        try:
            saved = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            saved = None
        except (OSError, ValueError) as error:
            if not username or not password:
                raise ValueError("无法读取 WebPLC 凭据配置。") from error
            saved = None
        if isinstance(saved, dict):
            hosts = saved.get("hosts")
            device = hosts.get(host.lower()) if isinstance(hosts, dict) else None
            if device is None and saved.get("host") == host and "passwordDigest" in saved:
                device = saved
            if isinstance(device, dict):
                return cls._validated(device.get("username"), device.get("passwordDigest"), device.get("certificateSha256", ""))
        if not username and not password:
            if saved is None:
                raise ValueError("请先配置 WebPLC 的账号和密码。")
            if not isinstance(saved, dict) or saved.get("host") != host:
                raise ValueError("保存的 WebPLC 凭据与当前 PLC 地址不匹配。")
            username = saved.get("username")
            fingerprint = saved.get("certificateSha256", "")
            protected = saved.get("protectedPassword")
            if not isinstance(protected, str) or not re.fullmatch(r"[0-9a-fA-F]+", protected):
                raise ValueError("WebPLC 凭据格式无效。")
            password = _unprotect_password(protected)

        return cls.from_password(username, password, fingerprint)

    @classmethod
    def from_password(cls, username: str, password: str, fingerprint: str) -> WebPlcCredentials:
        if not isinstance(password, str) or not 1 <= len(password) <= 512:
            raise ValueError("请同时配置 WebPLC 的账号和密码。")
        return cls._validated(username, sha512(password.encode("utf-8")).hexdigest(), fingerprint)

    @classmethod
    def _validated(cls, username: str, digest: str, fingerprint: str) -> WebPlcCredentials:
        if not isinstance(username, str) or not 1 <= len(username.strip()) <= 128:
            raise ValueError("请输入有效的 WebPLC 账号。")
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{128}", digest):
            raise ValueError("WebPLC 凭据格式无效。")
        if not isinstance(fingerprint, str):
            raise ValueError("WebPLC 的 SHA-256 证书指纹无效。")
        fingerprint = fingerprint.strip().replace(":", "").lower()
        if fingerprint and not re.fullmatch(r"[0-9a-f]{64}", fingerprint):
            raise ValueError("WebPLC 的 SHA-256 证书指纹须为 64 位十六进制数。")
        return cls(username.strip(), digest, fingerprint)

    def with_certificate(self, fingerprint: str) -> WebPlcCredentials:
        return self._validated(self.username, self.password_digest, fingerprint)

    def save(self, host: str, path: Path):
        try:
            saved = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            saved = {}
        if not isinstance(saved, dict) or not isinstance(saved.get("hosts", {}), dict):
            raise ValueError("WebPLC 凭据文件格式无效。")
        if saved.get("host") == host and "passwordDigest" in saved:
            for key in ("host", "username", "passwordDigest", "certificateSha256"):
                saved.pop(key, None)
        saved.setdefault("hosts", {})[host.lower()] = {
            "username": self.username, "passwordDigest": self.password_digest, "certificateSha256": self.certificate_sha256,
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
            staging = Path(handle.name)
            try:
                json.dump(saved, handle, ensure_ascii=False, indent=2)
                handle.close()
                os.replace(staging, path)
            finally:
                staging.unlink(missing_ok=True)


class _PlcHttpsConnection(HTTPSConnection):
    def __init__(self, host: str, fingerprint: str, timeout: float):
        context = ssl.create_default_context()
        if fingerprint:
            # A configured pin authenticates the PLC even with a factory certificate.
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
        super().__init__(host, port=443, timeout=timeout, context=context)
        self._fingerprint = fingerprint

    def connect(self):
        super().connect()
        if self._fingerprint and sha256(self.sock.getpeercert(binary_form=True)).hexdigest() != self._fingerprint:
            self.close()
            raise WebPlcError("WebPLC HTTPS 证书指纹与本机配置不匹配。")


class WebPlcClient:
    def __init__(self, host: str, credentials: WebPlcCredentials, timeout: float = 2.5):
        self._connection = _PlcHttpsConnection(host, credentials.certificate_sha256, timeout)
        self._credentials = credentials
        self._cookie = ""
        self._request_id = 0
        self.write_allowed = False
        self.session_recoveries = 0
        self.invalid_sessions = 0

    def _rpc(self, method: str, params: Any) -> dict:
        self._request_id += 1
        body = json.dumps({"jsonrpc": "2.0", "id": self._request_id, "method": method, "params": params},
                          separators=(",", ":")).encode("utf-8")
        headers = {"Content-Type": "application/json; charset=utf-8", "Connection": "keep-alive"}
        if self._cookie:
            headers["Cookie"] = self._cookie
        try:
            self._connection.request("POST", "/Web_api", body, headers)
            with self._connection.getresponse() as response:
                if response.status != 200:
                    raise WebPlcError(f"WebPLC 返回 HTTP {response.status}。")
                data = response.read(_MAX_RESPONSE_BYTES + 1)
            if len(data) > _MAX_RESPONSE_BYTES:
                raise WebPlcError("WebPLC 响应超过大小上限。")
            payload = json.loads(data)
        except (OSError, HTTPException, ValueError) as error:
            self._connection.close()
            raise WebPlcError(f"WebPLC {method} 请求未收到有效响应。") from error
        if not isinstance(payload, dict) or str(payload.get("id")) != str(self._request_id):
            raise WebPlcError("WebPLC 返回了不匹配的响应。")
        result = payload.get("result")
        if isinstance(result, dict) and result.get("code", 0) == 0:
            return result
        error = payload.get("error", result)
        code = error.get("code") if isinstance(error, dict) else None
        code = code if type(code) is int else None
        if code == _INVALID_SESSION:
            self.invalid_sessions += 1
        message = error.get("message") if isinstance(error, dict) and method == "read" else None
        detail = f"错误码 {code}" if code is not None else ""
        if isinstance(message, str) and self._cookie:
            message = message.replace(self._cookie.removeprefix("Session-Id="), "[已隐藏]")
            message = " ".join(message.split())[:160]
            if message:
                detail = f"{detail}，{message}" if detail else message
        suffix = f"（{detail}）" if detail else ""
        raise WebPlcError(f"WebPLC {method} 失败{suffix}。", code=code)

    def authenticate(self):
        self._cookie = ""
        self.write_allowed = False
        login = self._rpc("login", {"username": self._credentials.username, "password": self._credentials.password_digest})
        token = login.get("cookie")
        if not isinstance(token, str) or not _COOKIE.fullmatch(token):
            raise WebPlcError("WebPLC 未返回有效的登录会话。")
        self._cookie = token if token.startswith("Session-Id=") else f"Session-Id={token}"
        permissions = self._rpc("get_permission", None).get("permission")
        self.write_allowed = isinstance(permissions, dict) and permissions.get("write") is True
        return self.write_allowed

    def read(self, addresses: tuple[str, ...]) -> dict[str, int]:
        if not self._cookie:
            self.authenticate()
        try:
            return self._read_variables(addresses)
        except WebPlcError as error:
            if error.code != _INVALID_SESSION:
                raise

        # S7-200 SMART invalidates the previous token when the same user logs in again.
        # Repeat the read once with a fresh token. Writes still surface any session failure.
        self.authenticate()
        values = self._read_variables(addresses)
        self.session_recoveries += 1
        return values

    def _read_variables(self, addresses: tuple[str, ...]) -> dict[str, int]:
        values: dict[str, int] = {}
        for offset in range(0, len(addresses), _MAX_READ_ITEMS):
            batch = addresses[offset : offset + _MAX_READ_ITEMS]
            data = self._rpc("read", [{"var": address, "mode": "unsigned"} for address in batch]).get("data")
            if not isinstance(data, list) or len(data) != len(batch):
                raise WebPlcError("WebPLC 返回的读取项数量不匹配。")
            for address, item in zip(batch, data, strict=True):
                if not isinstance(item, dict) or item.get("var") != address or item.get("code") != 0:
                    raise WebPlcError(f"WebPLC 无法读取 {address}。")
                value = item.get("value")
                if type(value) is not int or not 0 <= value < 1 << (8 * _WIDTHS[address[1]]):
                    raise WebPlcError(f"WebPLC 返回的 {address} 数值无效。")
                values[address] = value
        return values

    def write_vision_bits(self, values: dict[str, int]):
        if not values or any(address not in {"M10.4", "M10.5", "M10.6"} or value not in (0, 1)
                             for address, value in values.items()):
            raise ValueError("只能写入视觉握手的 M10.4–M10.6 位。")
        self._write(values, "unsigned")

    def write_hmi_speed(self, address: str, value: float):
        if address not in HMI_SPEED_ADDRESSES or not math.isfinite(value) or value <= 0:
            raise ValueError("HMI 只接受已核实的正数手动速度参数。")
        self._write({address: value}, "float")

    def _write(self, values: dict[str, int | float], mode: str):
        if not self._cookie or not self.write_allowed:
            raise WebPlcError("WebPLC 会话未授予写入权限。")
        params = [{"var": address, "mode": mode, "value": value} for address, value in values.items()]
        result = self._rpc("write", params)
        data = result.get("data")
        if not isinstance(data, list) or len(data) != len(values):
            raise WebPlcError("WebPLC 返回的写入项数量不匹配。")
        for address, item in zip(values, data, strict=True):
            if not isinstance(item, dict) or item.get("var") != address or item.get("code") != 0:
                raise WebPlcError(f"WebPLC 无法写入 {address}。")

    def close(self):
        try:
            if self._cookie:
                self._rpc("logout", None)
        except WebPlcError:
            pass
        finally:
            self._cookie = ""
            self._connection.close()
