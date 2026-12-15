from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from types import SimpleNamespace
import unittest
from urllib.parse import parse_qs, urlsplit
from unittest.mock import patch

from iot_program.collect_workcell import base_transform, poll, run
from server.operation import production_run_header


@contextmanager
def http_fixture(respond):
    class Handler(BaseHTTPRequestHandler):
        def dispatch(self):
            size = int(self.headers.get("Content-Length", 0))
            status, value, *response_headers = respond(self.command, self.path, self.rfile.read(size), self.headers)
            body = value if isinstance(value, bytes) else json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(body)))
            for name, value in (response_headers[0] if response_headers else {}).items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

        do_POST = do_GET = dispatch

        def log_message(self, *args):
            pass

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=http.serve_forever, daemon=True)
    thread.start()
    try:
        yield http.server_port
    finally:
        http.shutdown()
        http.server_close()
        thread.join()


def rws_xml(kind, **values):
    fields = "".join(f'<span class="{key}">{value}</span>' for key, value in values.items())
    return f'<html xmlns="http://www.w3.org/1999/xhtml"><body><ul><li class="{kind}" title="progpointer">{fields}</li></ul></body></html>'.encode()


class CollectorTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        clean = patch.dict("os.environ", {"IOT_COLLECTOR_USER": "", "IOT_COLLECTOR_PASSWORD": ""})
        clean.start()
        self.addCleanup(clean.stop)

    def test_plc_retries_events_across_restart_without_renewing_a_stale_sample(self):
        now = datetime.now(timezone.utc)
        envelope = {"sampledAt": now.isoformat(), "observation": {
            "running": True, "cycleId": "QA", "stage": "dispense", "elapsed": 10, "io": {"M10.4": 1}},
            "stageEvents": [{"cycleId": "QA", "stage": "dispense", "visit": 1, "phase": "start", "elapsedSeconds": 10}]}
        calls = []
        failed = True

        def fixture(method, path, body, headers):
            if method == "GET":
                if path.endswith("/live/access"):
                    return 200, {"enabled": True, "token": "a" * 32}
                return 200, envelope
            route = urlsplit(path)
            calls.append((route.path.rsplit("/", 1)[1], json.loads(body)))
            if route.path.endswith("/plc"):
                self.assertEqual(parse_qs(route.query), {"access": ["a" * 32]})
                return 204, b"", {production_run_header: "auto-1"}
            self.assertEqual(headers.get(production_run_header), "auto-1")
            return (503 if failed else 204), b""

        with http_fixture(fixture) as port:
            args = SimpleNamespace(device="plc", url=f"http://127.0.0.1:{port}/source", queue=self.root / "queue.db",
                                   port=port, once=True, interval=0.1)
            with self.assertRaisesRegex(RuntimeError, "重试"):
                run(args)
            failed = False
            run(args)
            run(args)
            self.assertEqual([route for route, _ in calls], ["plc", "stage-events", "stage-events"])
            self.assertEqual(calls[-1][1]["elapsedSeconds"], 10)
            envelope["sampledAt"] = (now - timedelta(seconds=10)).isoformat()
            with self.assertRaisesRegex(RuntimeError, "过期"):
                run(args)
            self.assertEqual(len(calls), 3)

    def test_rws_units_tool_frame_and_optional_program_pointer(self):
        requests = []
        payloads = []
        pointer_available = True

        def fixture(method, path, body, headers):
            route = urlsplit(path)
            if route.path.endswith("/live/access"):
                return 200, {"enabled": True, "token": "b" * 32}
            if method == "POST":
                payloads.append(json.loads(body))
                return 204, b""
            requests.append(route)
            if route.path.endswith("/jointtarget"):
                return 200, rws_xml("ms-jointtarget", **{f"rax_{i}": i for i in range(1, 7)})
            if route.path.endswith("/robtarget"):
                return 200, rws_xml("ms-robtargets", x=100, y=200, z=300)
            if route.path.endswith("/execution"):
                return 200, rws_xml("rap-execution", ctrlexecstate="running")
            if route.path.endswith("/T_ROB1/pcp") and pointer_available:
                return 200, rws_xml("pcp-info", modulemame="PCB", routinename="Drop", beginposition="24,2")
            return 404, b""

        matrix = self.root / "transform.json"
        matrix.write_text(json.dumps({"rotation": [[1, 0, 0], [0, 0, 1], [0, -1, 0]], "translationM": [1, 2, 3]}))
        with http_fixture(fixture) as port:
            args = SimpleNamespace(device="abb", url=f"http://127.0.0.1:{port}", port=port, once=True, interval=0.1,
                                   unit="ROB_1", tool="qaTool", task="T_ROB1", base_to_scene=matrix)
            run(args)
            self.assertTrue(all(r.path.startswith("/rw/") for r in requests))
            self.assertEqual(parse_qs(requests[1].query), {"coordinate": ["Base"], "tool": ["qaTool"]})
            self.assertEqual(payloads[0]["tcpM"], [1.1, 2.3, 2.8])
            self.assertEqual(payloads[0]["joints"], list(range(1, 7)))
            self.assertEqual((payloads[0]["program"], payloads[0]["line"]), ("PCB/Drop", 24))
            pointer_available = False
            run(args)
            self.assertIsNone(payloads[-1].get("line"))
            self.assertTrue(payloads[-1]["running"])
        matrix.write_text(json.dumps({"rotation": [[-1, 0, 0], [0, 1, 0], [0, 0, 1]], "translationM": [0, 0, 0]}))
        with self.assertRaisesRegex(ValueError, "右手"):
            base_transform(matrix)

    def test_external_abb_collector_uses_faster_cadence_only_while_recording(self):
        args = SimpleNamespace(device="abb", url="http://abb.example", once=False, interval=0.25)
        active, idle = (json.dumps({"enabled": True, "token": "b" * 32, "traceRecording": recording})
                        for recording in (True, False))
        with patch("iot_program.collect_workcell.get", side_effect=[active, idle]), patch(
            "iot_program.collect_workcell.abb_sample",
        ), patch("iot_program.collect_workcell.post") as publish, patch(
            "iot_program.collect_workcell.time.monotonic", return_value=100,
        ), patch("iot_program.collect_workcell.time.sleep", side_effect=[None, KeyboardInterrupt]) as wait:
            with self.assertRaises(KeyboardInterrupt):
                poll(args, None, None, "http://localhost/live/", None, None)
        self.assertEqual(publish.call_count, 2)
        self.assertEqual([call.args[0] for call in wait.call_args_list], [0.05, 1.2])

    def test_builtin_abb_collector_pauses_the_external_poller_before_device_access(self):
        args = SimpleNamespace(device="abb", url="http://abb.example", once=True, interval=0.25)
        gate = json.dumps({"enabled": True, "token": "a" * 32, "abbCollectorActive": True})
        with patch("iot_program.collect_workcell.get", return_value=gate), patch(
            "iot_program.collect_workcell.abb_sample",
        ) as sample, patch("iot_program.collect_workcell.post") as publish:
            poll(args, None, None, "http://localhost/live/", None, None)
        sample.assert_not_called()
        publish.assert_not_called()

    def test_debug_pauses_external_collectors_before_device_access(self):
        requests = []

        def fixture(method, path, body, headers):
            requests.append((method, path))
            return 200, {"enabled": False, "token": None}

        with http_fixture(fixture) as port:
            for device in ("abb", "plc"):
                run(SimpleNamespace(device=device, url=f"http://127.0.0.1:{port}/source", port=port,
                                    once=True, interval=0.1, queue=self.root / "paused.db"))
        self.assertEqual(requests, [("GET", "/api/v1/lines/cell-01/live/access")] * 2)

    def test_manual_sample_keeps_telemetry_and_expired_events_are_not_rebound(self):
        envelope = {"sampledAt": datetime.now(timezone.utc).isoformat(), "observation": {
            "running": True, "cycleId": "QA", "stage": "dispense", "elapsed": 10, "io": {"I0.2": 1}},
            "stageEvents": [{"cycleId": "QA", "stage": "dispense", "phase": "start", "elapsedSeconds": 10}]}
        calls = []
        active_run = None

        def fixture(method, path, body, headers):
            route = urlsplit(path).path.rsplit("/", 1)[1]
            if method == "GET":
                return (200, {"enabled": True, "token": "a" * 32}) if route == "access" else (200, envelope)
            event_run = headers.get(production_run_header)
            calls.append((route, event_run))
            if route == "plc":
                return 204, b"", {production_run_header: active_run} if active_run else {}
            return (503 if event_run == active_run else 412), b""

        with http_fixture(fixture) as port:
            args = SimpleNamespace(device="plc", url=f"http://127.0.0.1:{port}/source", queue=self.root / "queue.db",
                                   port=port, once=True, interval=0.1)
            run(args)
            self.assertEqual(calls, [("plc", None)])
            active_run = "auto-1"
            run(args)  # The same manual sample is never resent as production.
            self.assertEqual(calls, [("plc", None)])

            envelope["sampledAt"] = datetime.now(timezone.utc).isoformat()
            envelope["stageEvents"][0]["elapsedSeconds"] = 11
            with self.assertRaisesRegex(RuntimeError, "重试"):
                run(args)
            active_run = "auto-2"
            run(args)
            run(args)
            self.assertEqual(calls, [("plc", None), ("plc", None),
                                     ("stage-events", "auto-1"), ("stage-events", "auto-1")])
