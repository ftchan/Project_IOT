"""One workstation, multiple LAN displays and one voice owner per ASGI process."""
import asyncio
from hashlib import sha256
import json
import os
import re
import secrets
from dataclasses import dataclass, field

from fastapi import APIRouter, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from starlette.requests import HTTPConnection

from .local_access import is_lan, is_local, require_local

router = APIRouter()
COOKIE = "iot_companion"
# Allow only the assistant's runtime operations, never configuration or device writes.
DISPLAY_ROUTES = {
    "get_history", "list_conversations", "inspection_photo", "save_turn", "ask",
    "list_voices", "synthesize", "get_playback", "get_context_window", "match_text",
    "answer_rule", "render_reply",
}
AVATAR_GESTURES = {"idle", "listen", "think", "speak", "wave", "nod", "shake", "bow", "clap", "cheer"}
DISPLAY_PACKETS = {"discover", "join", "confirm", "leave", "ping", "pong", "request", "ack"}
WORKSPACE_PACKETS = {"offer", "accept", "ready", "context", "leave", "ping", "pong",
                     "response", "report", "cancel"}


@dataclass
class Room:
    main: WebSocket
    screens: dict[str, WebSocket] = field(default_factory=dict)
    context: dict = field(default_factory=dict)
    display: WebSocket | None = None
    avatar: dict | None = None

    async def remove(self, device):
        screen = self.screens.pop(device, None)
        if screen is None:
            return
        if screen is self.display:
            self.avatar = None
            self.display = next(iter(self.screens.values()), None)
            await notify(self.main, {"control": "left"})
            if self.display:
                await notify(self.display, {"control": "voice"})
        await self.roster()

    async def roster(self):
        await notify(self.main, {"control": "screens", "screens": [
            {"id": device, "address": ws.client.host, "voice": ws is self.display}
            for device, ws in self.screens.items()
        ]})


room: Room | None = None


def same_site(connection):
    host = connection.headers.get("host")
    origin = connection.headers.get("origin")
    if origin:
        return origin in (f"http://{host}", f"https://{host}")
    return connection.scope["type"] == "http" and connection.scope["method"] == "GET" and (
        connection.headers.get("sec-fetch-site", "same-origin") == "same-origin"
    )


def device_id(token):
    return sha256(token.encode()).hexdigest()[:32]


def active_screen(connection, current):
    token = connection.cookies.get(COOKIE)
    if current and token and same_site(connection) and is_lan(connection):
        screen = current.screens.get(device_id(token))
        if screen and screen.client.host == connection.client.host:
            return screen


async def require_assistant(request: Request):
    if is_local(request):
        return
    current = room
    screen = active_screen(request, current)
    if (not screen or (screen is not current.display and request.scope["route"].name not in {
            "get_history", "list_conversations", "inspection_photo"})
            or request.scope["route"].name not in DISPLAY_ROUTES or "preview" in request.query_params):
        raise HTTPException(403, "请连接主屏并检查副屏权限。")
    if request.scope["route"].name in {"render_reply", "save_turn"}:
        body = await request.json()
        if not isinstance(body, dict) or body.get("preview") or body.get("source") == "inspection":
            raise HTTPException(403, "此操作仅限工作站。")


def speech_display(socket):
    current = room
    if socket.query_params.get("source") == "browser" and current and active_screen(socket, current) is current.display:
        return current.display
    return None


@router.get("/api/v1/assistant/addresses")
async def addresses(request: Request):
    require_local(request)
    return {"addresses": os.getenv("IOT_ASSISTANT_ADDRESSES", "").split()}


async def relay(socket, current, main):
    allowed = WORKSPACE_PACKETS if main else DISPLAY_PACKETS
    while True:
        raw = await asyncio.wait_for(socket.receive_text(), 10)
        if len(raw) > 128 * 1024:
            return
        packet = json.loads(raw)
        if not isinstance(packet, dict) or room is not current:
            return
        if not main and socket not in current.screens.values():
            return
        if packet.get("control") == "heartbeat":
            await socket.send_json({"control": "alive"})
            continue
        if main and packet.get("control") == "disconnect":
            device = packet.get("id")
            selected = current.screens.get(device)
            if selected:
                await current.remove(device)
                await close(selected, 4403)
            continue
        if main and packet.get("control") == "voice":
            selected = current.screens.get(packet.get("id"))
            if selected and selected is not current.display:
                old = current.display
                current.avatar = None
                current.display = selected
                if old:
                    await notify(old, {"control": "viewer", "context": current.context})
                await socket.send_json({"control": "left"})
                await notify(selected, {"control": "voice"})
                await current.roster()
            continue
        if not main and socket is not current.display:
            continue
        if not main and packet.get("control") == "caption":
            turn = packet.get("id")
            timing = {key: packet.get(key) for key in ("offset", "length", "ms")}
            if (isinstance(turn, str) and re.fullmatch(r"[a-f0-9-]{36}", turn)
                    and all(type(value) is int and 0 <= value <= 3600000 for value in timing.values())):
                await notify_viewers({"control": "caption", "id": turn, **timing})
            continue
        if not main and packet.get("control") == "avatar":
            gesture = packet.get("gesture")
            if isinstance(gesture, str) and gesture in AVATAR_GESTURES and isinstance(packet.get("talking"), bool):
                current.avatar = {"gesture": gesture, "talking": packet["talking"]}
                await notify_viewers({"control": "avatar", "avatar": current.avatar,
                                      "restart": packet.get("restart") is True})
            continue
        if "control" in packet or packet.get("type") not in allowed:
            return
        if main and packet["type"] in ("ready", "context"):
            current.context = packet.get("context", {})
            await notify_viewers({"control": "snapshot", "context": current.context})
        target = current.display if main else current.main
        if target:
            await asyncio.wait_for(target.send_text(raw), 3)


async def notify_viewers(packet):
    current = room
    if current:
        await asyncio.gather(*(notify(ws, packet) for ws in current.screens.values() if ws is not current.display))


async def notify(socket, packet):
    try:
        await asyncio.wait_for(socket.send_json(packet), 1)
    except (RuntimeError, WebSocketDisconnect, TimeoutError):
        pass


async def close(socket, code=1000):
    try:
        await socket.close(code)
    except (RuntimeError, WebSocketDisconnect):
        pass


@router.websocket("/ws/v1/assistant-link")
async def link(socket: WebSocket):
    global room
    role = socket.query_params.get("role")
    main = role == "workspace"
    local = is_local(socket)
    if (not same_site(socket) or role not in {"workspace", "companion"}
            or not (local or (not main and is_lan(socket)))):
        await close(socket, 1008)
        return

    # Bind subsequent speech and history requests to this browser without a pairing prompt.
    headers = []
    if not main:
        token = socket.cookies.get(COOKIE, "")
        if not re.fullmatch("[a-f0-9]{64}", token):
            token = secrets.token_hex(32)
            response = Response()
            response.set_cookie(COOKIE, token, httponly=True, samesite="strict", secure=socket.url.scheme == "wss")
            headers = [(b"set-cookie", response.headers["set-cookie"].encode("latin-1"))]
        device = device_id(token)
    await socket.accept(headers=headers)
    current = None
    try:
        if main:
            if room:
                await close(socket, 4409)
                return
            current = room = Room(socket)
            await socket.send_json({"control": "registered"})
        else:
            if not room:
                await close(socket, 4410)
                return
            if device in room.screens:
                await close(socket, 4409)
                return
            current = room
            current.screens[device] = socket
            if not current.display:
                current.display = socket
                await socket.send_json({"control": "registered"})
            else:
                await socket.send_json({"control": "viewer", "context": current.context, "avatar": current.avatar})
            await current.roster()
        await relay(socket, current, main)
    except (WebSocketDisconnect, RuntimeError, TimeoutError, ValueError, KeyError, TypeError):
        pass
    finally:
        if current and main and room is current:
            room = None
            await asyncio.gather(*(close(ws, 4410) for ws in current.screens.values()))
        elif current and not main and room is current and current.screens.get(device) is socket:
            await current.remove(device)
        await close(socket)


# Only telemetry and assets used by the monitor and playback pages.
MONITOR_PATH = re.compile(
    r"/api/health"
    r"|/api/v1/workspace(?:/models/[a-f0-9]{64})?"
    r"|/api/v1/lines/[^/]+/(?:snapshot|operation-mode|abb/program|cycle-records|cycles"
    r"|(?:cycles|trace|routing)/.+|operations/(?:catalog|trajectory|duration|program|robot|plc|quality|status))"
    r"|/api/v1/vision/(?:monitor|plc-handoff|sessions(?:/[^/]+(?:/evidence/\d+/(?:image|overlay|original))?)?"
    r"|simulation-evidence/(?:ok|ng)/(?:image|overlay))"
    r"|/hmi/original/[a-f0-9-]+-\d+x\d+\.png"
    r"|/assets/[^/]+\.glb"
    r"|/models/.+\.glb|/samples/[^/]+\.jpg"
)


class DisplayOnly:
    """Restrict remote access to the display and shared LAN tools."""
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        kind = scope["type"]
        if kind in {"http", "websocket"} and not is_local(connection := HTTPConnection(scope)):
            path = scope["path"]
            if kind == "websocket" and re.fullmatch(r"/ws/v1/lines/[^/]+", path):
                if not is_lan(connection) or not same_site(connection):
                    await send({"type": "websocket.close", "code": 1008})
                    return
            elif kind == "websocket":
                if path not in {"/ws/v1/assistant-link", "/ws/v1/speech"}:
                    await send({"type": "websocket.close", "code": 1008})
                    return
            elif MONITOR_PATH.fullmatch(path):
                if (scope["method"] != "GET" or not is_lan(connection) or not same_site(connection)
                        or connection.headers.get("sec-fetch-site", "same-origin") != "same-origin"):
                    await Response(status_code=403)(scope, receive, send)
                    return
                connection.state.lan_monitor = True
            elif not (path in {"/", "/index.html", "/speech-input-worklet.js",
                               "/api/v1/annotations", "/api/v1/lab/knowledge"}
                      or path.startswith(("/assets/", "/api/v1/lab/knowledge/", "/api/v1/speech/", "/api/v1/annotations/"))
                      or re.fullmatch(r"/api/v1/lines/[^/]+/(operations/ask|assistant/history(/.*)?)", path)):
                await Response(status_code=403)(scope, receive, send)
                return
        await self.app(scope, receive, send)
