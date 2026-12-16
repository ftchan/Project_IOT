import asyncio
import json
import os
from tempfile import TemporaryDirectory
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI, HTTPException, Request, WebSocket

from server import assistant_link as link


def scope(*, local=False, role="", token="", origin=None, method="GET", route="ask", client=None):
    host = b"127.0.0.1:8000" if local else b"192.168.1.20:8000"
    return {
        "type": "websocket" if role else "http", "scheme": "ws" if role else "http",
        "method": method, "route": SimpleNamespace(name=route), "path": "/",
        "headers": [(b"host", host), (b"origin", origin or b"http://" + host),
                    (b"cookie", f"{link.COOKIE}={token}".encode())],
        "client": ("127.0.0.1" if local else client or "192.168.1.60", 4321),
        "query_string": f"role={role}".encode(),
    }


class Screen:
    def __init__(self, **kwargs):
        self.inbox = asyncio.Queue()
        self.outbox = asyncio.Queue()
        connection = {**scope(**kwargs), "path": "/ws/v1/assistant-link"}
        self.socket = WebSocket(connection, self.inbox.get, self.outbox.put)
        self.inbox.put_nowait({"type": "websocket.connect"})
        async def endpoint(scope, receive, send):
            await link.link(self.socket)
        self.task = asyncio.create_task(link.DisplayOnly(endpoint)(connection, self.inbox.get, self.outbox.put))

    async def event(self):
        return await asyncio.wait_for(self.outbox.get(), 1)

    async def read(self):
        return json.loads((await self.event())["text"])

    def write(self, **packet):
        self.inbox.put_nowait({"type": "websocket.receive", "text": json.dumps(packet)})

    async def stop(self):
        self.inbox.put_nowait({"type": "websocket.disconnect", "code": 1000})
        await asyncio.wait_for(self.task, 1)


class AssistantLinkTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.enterContext(patch.object(link, "room", None))
        self.main = Screen(local=True, role="workspace")
        self.addAsyncCleanup(self.main.stop)
        self.assertEqual((await self.main.event())["type"], "websocket.accept")
        self.assertEqual(await self.main.read(), {"control": "registered"})

    async def connect(self):
        display = Screen(role="companion")
        self.addAsyncCleanup(display.stop)
        event = await display.event()
        self.assertEqual(event["type"], "websocket.accept")
        cookie = dict(event["headers"])[b"set-cookie"].decode()
        self.assertIn("HttpOnly", cookie)
        return display, cookie.split(";")[0].split("=")[1]

    async def test_one_display_relay_and_permissions(self):
        display, token = await self.connect()
        self.assertEqual(await display.read(), {"control": "registered"})
        self.assertTrue((await self.main.read())["screens"][0]["voice"])
        duplicate = Screen(role="companion", token=token)
        await duplicate.event()
        self.assertEqual((await duplicate.event())["code"], 4409)
        self.main.write(type="context", context={"stage": "inspect"})
        self.assertEqual((await display.read())["context"]["stage"], "inspect")
        display.write(type="ack", id="r1", receipt="played")
        self.assertEqual((await self.main.read())["receipt"], "played")
        await link.require_assistant(Request(scope(token=token)))
        for route in ["delete_conversation", "set_playback", "get_replies", "create_rule"]:
            with self.assertRaises(HTTPException):
                await link.require_assistant(Request(scope(token=token, route=route)))
        self.assertIsNone(link.speech_display(display.socket))
        mic = scope(role="companion", token=token)
        mic["query_string"] = b"source=browser&rate=48000"
        self.assertIs(link.speech_display(WebSocket(mic, None, None)), display.socket)
        display.write(type="report")
        self.assertEqual(await self.main.read(), {"control": "left"})
        with self.assertRaises(HTTPException):
            await link.require_assistant(Request(scope(token=token)))

    async def test_avatar_only_follows_voice_screen_and_is_restored_on_join(self):
        owner, _ = await self.connect()
        await owner.read()
        await self.main.read()
        owner.write(control="avatar", gesture="clap", talking=True, restart=True)
        owner.write(control="heartbeat")
        self.assertEqual((await owner.read())["control"], "alive")
        viewer, _ = await self.connect()
        self.assertEqual((await viewer.read())["avatar"], {"gesture": "clap", "talking": True})
        await self.main.read()
        segment = dict(control="caption", id="12345678-1234-1234-1234-123456789012", offset=0, length=30, ms=6200)
        viewer.write(**segment)
        viewer.write(control="avatar", gesture="wave", talking=False)
        viewer.write(control="heartbeat")
        self.assertEqual((await viewer.read())["control"], "alive")
        owner.write(**{**segment, "ms": -1})
        owner.write(**segment, ignored="extra")
        self.assertEqual(await viewer.read(), segment)
        owner.write(control="avatar", gesture="unknown", talking=False)
        for restart in (False, True):
            owner.write(control="avatar", gesture="clap", talking=False, restart=restart, extra="ignored")
            self.assertEqual(await viewer.read(), {"control": "avatar", "restart": restart,
                                                   "avatar": {"gesture": "clap", "talking": False}})
        self.assertTrue(self.main.outbox.empty())
        self.assertTrue(owner.outbox.empty())

    async def test_multiple_screens_transfer_and_failover(self):
        owner, first = await self.connect()
        await owner.read()
        await self.main.read()
        viewer, second = await self.connect()
        self.assertNotEqual(first, second)
        self.assertEqual((await viewer.read())["control"], "viewer")
        screens = (await self.main.read())["screens"]
        self.assertEqual([s["voice"] for s in screens], [True, False])
        self.main.write(type="context", context={"stage": "inspect"})
        self.assertEqual((await owner.read())["context"], (await viewer.read())["context"])
        viewer.write(type="request", sequence=1)
        viewer.write(control="heartbeat")
        self.assertEqual((await viewer.read())["control"], "alive")
        self.assertTrue(self.main.outbox.empty())
        def mic(token):
            data = scope(role="companion", token=token)
            data["query_string"] = b"source=browser&rate=48000"
            return link.speech_display(WebSocket(data, None, None))
        self.assertIsNone(mic(second))
        await link.require_assistant(Request(scope(token=second, route="get_history")))
        with self.assertRaises(HTTPException):
            await link.require_assistant(Request(scope(token=second, route="synthesize")))
        self.main.write(control="voice", id=screens[1]["id"])
        self.assertEqual((await owner.read())["control"], "viewer")
        self.assertEqual((await self.main.read())["control"], "left")
        self.assertEqual((await viewer.read())["control"], "voice")
        self.assertTrue((await self.main.read())["screens"][1]["voice"])
        self.assertIsNone(mic(first))
        self.assertIs(mic(second), viewer.socket)
        self.main.write(type="report", report={"id": "only-once"})
        self.assertEqual((await viewer.read())["report"]["id"], "only-once")
        self.assertTrue(owner.outbox.empty())
        await viewer.stop()
        self.assertEqual((await self.main.read())["control"], "left")
        self.assertEqual((await owner.read())["control"], "voice")
        self.assertIs(mic(first), owner.socket)

    async def test_disconnect_releases_access_and_allows_manual_rejoin(self):
        owner, token = await self.connect()
        await owner.read()
        device = (await self.main.read())["screens"][0]["id"]
        self.main.write(control="disconnect", id=device)
        self.assertEqual((await owner.event())["code"], 4403)
        self.assertEqual((await self.main.read())["control"], "left")
        self.assertEqual((await self.main.read())["screens"], [])
        with self.assertRaises(HTTPException):
            await link.require_assistant(Request(scope(token=token)))
        retry = Screen(role="companion", token=token)
        self.addAsyncCleanup(retry.stop)
        await retry.event()
        self.assertEqual((await retry.read())["control"], "registered")

    async def test_reject_remote_main_public_ip_and_cross_site(self):
        for options in (dict(role="workspace"), dict(role="companion", origin=b"http://elsewhere"),
                        dict(role="companion", client="203.0.113.10")):
            outsider = Screen(**options)
            self.assertEqual((await outsider.event())["code"], 1008)
        with self.assertRaises(HTTPException):
            await link.require_assistant(Request(scope()))
        await self.main.stop()
        early = Screen(role="companion")
        await early.event()
        self.assertEqual((await early.event())["code"], 4410)

    async def test_monitor_read_only(self):
        async def check(path, **options):
            connection = {**scope(**options), "path": path}
            if "origin" not in options and connection["type"] == "http":
                connection["headers"] = [(k, v) for k, v in connection["headers"] if k != b"origin"]
            events = []
            async def send(event):
                events.append(event)
            async def endpoint(scope, receive, send):
                if scope["type"] == "http":
                    from server.local_access import require_monitor_or_local
                    require_monitor_or_local(Request(scope))
                await send({"type": "passed"})
            await link.DisplayOnly(endpoint)(connection, None, send)
            return events[0]

        base = "/api/v1/lines/cell-01"
        for path in (base + "/snapshot", base + "/cycles", base + "/trace/a/b",
                     "/hmi/original/b182c2b6-4c7a-4518-a344-f13d3881c4c9-200x256.png",
                     "/assets/夹爪-CLpqe6H2.glb",
                     base + "/operations/plc", "/api/v1/workspace", "/models/monitor/夹爪.glb",
                     "/api/v1/workspace/models/" + "0" * 64, "/api/v1/vision/monitor"):
            self.assertEqual((await check(path))["type"], "passed")
            self.assertEqual((await check(path, method="PUT"))["status"], 403)
            self.assertEqual((await check(path, client="203.0.113.10"))["status"], 403)
            self.assertEqual((await check(path, origin=b"http://other"))["status"], 403)
        for path in ("/live/access", "/plc/web-credentials", "/abb/collector", "/blueprint/run"):
            self.assertEqual((await check(base + path))["status"], 403)
        ws = "/ws/v1/lines/cell-01"
        self.assertEqual((await check(ws, role="monitor"))["type"], "passed")
        self.assertEqual((await check(ws, role="monitor", origin=b"http://other"))["code"], 1008)
        self.assertEqual((await check(ws, role="monitor", client="203.0.113.10"))["code"], 1008)

    async def test_direct_knowledge_routes_through_lan_middleware(self):
        from server import process_knowledge
        folder = self.enterContext(TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"IOT_LAB_DB": os.path.join(folder, "lab.db")}))
        app = FastAPI()
        app.add_middleware(link.DisplayOnly)
        app.include_router(process_knowledge.router)
        await self.main.stop()

        async def call(method, suffix="", body=b"", status=200, **kwargs):
            request = scope(method=method, **kwargs)
            if method == "PUT":
                request["headers"].append((b"content-type", b"application/json"))
            path, _, query = suffix.partition("?")
            request.update(path="/api/v1/lab/knowledge" + path, query_string=query.encode())
            events = []
            async def receive():
                return {"type": "http.request", "body": body}
            async def send(event):
                events.append(event)
            await app(request, receive, send)
            self.assertEqual(events[0]["status"], status, events)
            return json.loads(events[1]["body"])

        await call("GET", client="203.0.113.10", status=403)
        await call("POST", "?name=bad.txt", b"bad", origin=b"http://other", status=403)
        await call("POST", "?name=process.txt", b"PCB777 maintenance procedure")
        doc = (await call("GET"))[0]
        self.assertEqual((await call("GET", "/search?q=PCB777"))[0]["title"], "process.txt")
        await call("PUT", "/options", b'{"generation":true}')
        self.assertTrue((await call("GET", "/options"))["generation"])
        await call("DELETE", "/" + str(doc["id"]))
        self.assertEqual(await call("GET", "/search?q=PCB777"), [])
