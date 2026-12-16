from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import urlsplit

from server.abb_collector import (
    AbbCollectorManager,
    AbbCollectorUpdate,
    build_rws_client,
    default_base_transform,
    fetch_rapid_module,
    poll_abb_once,
    RwsPollingCache,
)
from server.operation import Workcell


@contextmanager
def mock_abb_rws(group=None, *, gripper=None, dispense=None, mode="AUTO", joint=None, faults=None, requests=None, modules=None, source=None):
    rapid_source = "\n".join([
        "MODULE MainModule",
        "  PROC main()",
        "    WaitDI DI10_6, 1;",
        "    MoveJ pHome, v500, z20, tool0;",
        "    SetDO DO10_3, 1;",
        "  ENDPROC",
        "ENDMODULE",
    ])

    def xml_state(kind, title="", **fields):
        spans = "".join(f'<span class="{k}">{v}</span>' for k, v in fields.items())
        attr = f' title="{title}"' if title else ""
        return f'<html xmlns="http://www.w3.org/1999/xhtml"><body><ul><li class="{kind}"{attr}>{spans}</li></ul></body></html>'.encode()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if requests is not None:
                requests.append(self.path)
            parts = urlsplit(self.path)
            path = parts.path
            status, delay, *detail = (faults or {}).get(path, (200, 0))
            if delay:
                time.sleep(delay)
            if status is None:
                self.wfile.write(b"\r\n")
                self.close_connection = True
                return
            if status != 200:
                self.send_error(status, *detail)
                return
            if path.endswith("/jointtarget"):
                body = xml_state("ms-jointtarget", rax_1=joint[0] if joint else 15.5, rax_2=-20.0,
                                 rax_3=35.2, rax_4=0.0, rax_5=65.0, rax_6=-12.3)
            elif path.endswith("/robtarget"):
                body = xml_state("ms-robtargets", x=310.0, y=-120.0, z=450.0)
            elif path.endswith("/execution"):
                body = xml_state("rap-execution", ctrlexecstate="running")
            elif path.endswith("/opmode"):
                body = xml_state("pnl-opmode", opmode=mode[0] if isinstance(mode, list) else mode)
            elif path.endswith("/ctrlstate"):
                body = xml_state("pnl-ctrlstate", ctrlstate="motoron")
            elif path.endswith("/speedratio"):
                body = xml_state("pnl-speedratio", speedratio="85")
            elif path.endswith("/T_ROB1/pcp"):
                body = xml_state("pcp-info", title="progpointer", modulename="MainModule", routinename="main", beginposition="4,5")
            elif path.endswith("/iosystem/signals"):
                body = json.dumps({
                    "_embedded": {
                        "_state": [
                            *([{"_type": "ios-signal-li", "_title": "Local/DSQC/go_shuchu",
                                "name": "go_shuchu", "type": "GO", "lvalue": str(group[0])}] if group else []),
                            *([{"_type": "ios-signal-li", "_title": "Local/DSQC/do_jiazhua",
                                "name": "do_jiazhua", "type": "DO", "lvalue": str(gripper[0])}] if gripper else []),
                            {"_type": "ios-signal", "name": "DI10_6", "type": "DI", "lvalue": "1", "category": "PLC"},
                            {"_type": "ios-signal", "_title": "Local/DSQC/DO10_3", "name": "DO10_3", "type": "DO",
                             "lvalue": str(dispense[0]) if dispense else "0", "category": "Dispense"},
                            {"_type": "ios-signal", "name": "di_CustomBtn", "type": "DI", "lvalue": "1", "category": "Panel"},
                            {"_type": "ios-signal", "name": "ai_Temp", "type": "AI", "lvalue": "24.5"},
                        ]
                    }
                }).encode()
            elif path.endswith("/signals/Local/DSQC/go_shuchu") and group:
                body = xml_state("ios-signal", title="Local/DSQC/go_shuchu", name="go_shuchu", type="GO", lvalue=group[0])
            elif path.endswith("/signals/Local/DSQC/do_jiazhua") and gripper and gripper[0] is not None:
                body = xml_state("ios-signal", title="Local/DSQC/do_jiazhua", name="do_jiazhua", type="DO", lvalue=gripper[0])
            elif path.endswith("/signals/Local/DSQC/DO10_3") and dispense:
                body = xml_state("ios-signal", title="Local/DSQC/DO10_3", name="DO10_3", type="DO", lvalue=dispense[0])
            elif path.endswith("/rw/rapid/modules") and modules is not None:
                body = json.dumps({"_embedded": {"_state": [
                    {"_type": "rap-module-info-li", "name": name, "type": "ProgMod"} for name in modules
                ]}}).encode()
            elif path.endswith("/program/modules/MainModule") and "resource=module-text" in parts.query:
                body = (source[0] if source else rapid_source).encode("utf-8")
            else:
                self.send_response(404)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass  # The client may have already timed out a deliberately slow request.

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class AbbLiveIntegrationTests(unittest.TestCase):
    def test_request_trace_records_only_read_paths_and_skips_program_details_for_empty_task(self):
        with mock_abb_rws() as url, patch.dict("os.environ", {"IOT_ABB_TRACE_READS": "1"}):
            with self.assertLogs("server.abb_collector", level="WARNING") as log:
                client = build_rws_client(url, "private-user", "private-password")
                poll_abb_once(client, url, task="", tool="private-tool")
            self.assertTrue(all(" RWS GET /rw/" in entry for entry in log.output))
            self.assertFalse(any("private-" in entry or "/rw/rapid/tasks/" in entry for entry in log.output))

    def test_refused_optional_reads_stop_including_fallbacks_and_do_not_hide_joint_data(self):
        requests = []
        tcp = "/rw/motionsystem/mechunits/ROB_1/robtarget"
        pointer = "/rw/rapid/tasks/T_ROB1/execution"
        faults = {tcp: (403, 0), pointer: (409, 0, "SYS_CTRL_E_MASTER_REJECT -1073445859")}
        with TemporaryDirectory() as tmp, mock_abb_rws(mode="MANR", requests=requests, faults=faults) as url:
            client = build_rws_client(url)
            cache = RwsPollingCache()
            with self.assertLogs("server.abb_collector", level="WARNING") as log:
                for _ in range(3):
                    cache.resources.clear()
                    obs = poll_abb_once(client, url, cache=cache)
                    self.assertFalse(obs.tcpValid)
                    self.assertIsNone(obs.line)
                    self.assertEqual(obs.joints[0], 15.5)
                    self.assertEqual(obs.io["DO10_3"], 0)
            self.assertEqual(len(log.output), 2)
            self.assertIn("HTTP 403", log.output[0])
            self.assertIn("-1073445859", log.output[1])
            self.assertEqual(sum(path.startswith(tcp) for path in requests), 1)
            self.assertEqual([p for p in requests if p.startswith("/rw/rapid/tasks/")], [pointer])
            cell = Workcell(Path(tmp) / "workcell.json")
            cell.observe("abb", obs)
            self.assertIsNone(cell.snapshot()["abbTcp"])
            faults.clear()
            self.assertTrue(poll_abb_once(client, url, cache=RwsPollingCache()).tcpValid)

    def test_manual_mode_and_connection_test_share_live_source(self):
        requests = []
        with TemporaryDirectory() as tmp, mock_abb_rws(mode="MANR", requests=requests) as url:
            cell = Workcell(Path(tmp) / "workcell.json")
            manager = AbbCollectorManager(cell, Path(tmp) / "abb.json")
            cfg = AbbCollectorUpdate(url=url, user="", password="")
            try:
                manager.update(cfg)
                self.assertTrue(manager.active())
                self.assertEqual(manager.test(cfg)["line"], 4)
                with patch("server.abb_collector.build_rws_client", side_effect=AssertionError("extra session")):
                    result = manager.test(cfg)
                    self.assertTrue(result["shared"])
                    self.assertEqual(result["programLines"], 7)
                    self.assertEqual(cell.snapshot()["abbLive"]["line"], 4)
                    self.assertEqual(cell.snapshot()["abbLive"]["statement"], "MoveJ pHome, v500, z20, tool0;")
                self.assertEqual(sum("/program/modules/MainModule" in path for path in requests), 1)
                self.assertFalse(any("/fileservice" in path for path in requests))
                manager.update(AbbCollectorUpdate(enabled=False))
                self.assertFalse(manager.active())
                self.assertEqual(manager.test()["programLines"], 7)
            finally:
                manager.stop()

    def test_teaching_refreshes_edits_and_drops_incomplete_source(self):
        mode = ["AUTO"]
        source = ["MODULE MainModule\n  PROC main()\n    ! before\n    ! old\n  ENDPROC\nENDMODULE"]
        with TemporaryDirectory() as tmp, mock_abb_rws(mode=mode, source=source) as url:
            cell = Workcell(Path(tmp) / "workcell.json")
            manager = AbbCollectorManager(cell, Path(tmp) / "abb.json")
            cache = RwsPollingCache()
            with patch("server.abb_collector.RwsPollingCache", return_value=cache):
                try:
                    manager.update(AbbCollectorUpdate(url=url, user="", password=""))
                    self.assertEqual(manager.test()["programLines"], 6)
                    revision = cell.get_abb_program()["revision"]
                    mode[0] = "MANR"
                    source[0] = source[0].replace("! old", "! edited")
                    cache.resources.pop("opmode")
                    self.assertEqual(manager.test()["programLines"], 6)
                    self.assertNotEqual(revision, cell.get_abb_program()["revision"])
                    self.assertEqual(cell.snapshot()["abbLive"]["statement"], "! edited")
                    source[0] = source[0].replace("ENDMODULE", "")
                    with patch("server.abb_collector.SOURCE_REFRESH_INTERVAL", 0):
                        self.assertEqual(manager.test()["programLines"], 0)
                    self.assertEqual(cell.snapshot()["abbLive"]["programSync"], "unavailable")
                    live = cell.snapshot()["abbLive"]
                    self.assertEqual(live["line"], 4)
                    self.assertNotIn("statement", live)
                    self.assertIsNone(cell.get_abb_program())
                finally:
                    manager.stop()

    def test_manual_read_denial_keeps_pointer_and_stops_retries(self):
        requests = []
        path = "/rw/rapid/modules/MainModule"
        with TemporaryDirectory() as tmp, mock_abb_rws(
            mode="MANR", requests=requests, faults={path: (403, 0)}
        ) as url:
            cell = Workcell(Path(tmp) / "workcell.json")
            manager = AbbCollectorManager(cell, Path(tmp) / "abb.json")
            try:
                with self.assertLogs("server.abb_collector", level="WARNING"):
                    manager.update(AbbCollectorUpdate(url=url, user="", password=""))
                    self.assertEqual(manager.test()["programLines"], 0)
                self.assertEqual(manager.test()["line"], 4)
                self.assertEqual(cell.snapshot()["abbLive"]["programSync"], "denied")
                self.assertEqual(sum(p.startswith(path) for p in requests), 1)
                self.assertFalse(any("/fileservice" in p for p in requests))
            finally:
                manager.stop()

    def test_module_denial_stops_file_probes_without_disabling_the_pointer(self):
        requests = []
        path = "/rw/rapid/modules/MainModule"
        with TemporaryDirectory() as tmp, mock_abb_rws(requests=requests, faults={path: (400, 0, "20051")}) as url:
            cell = Workcell(Path(tmp) / "workcell.json")
            manager = AbbCollectorManager(cell, Path(tmp) / "abb.json")
            with self.assertLogs("server.abb_collector", level="WARNING"):
                result = manager.test(AbbCollectorUpdate(url=url, user="", password=""))
            self.assertEqual(result["line"], 4)
            self.assertEqual(result["programLines"], 0)
            self.assertIn("20051", result["warning"])
            self.assertIn(path, result["warning"])
            self.assertEqual(requests[-1].split("?")[0], path)

    def test_collector_reconnects_after_a_blank_http_status_line(self):
        joint = [15.5]
        faults = {}
        joint_path = "/rw/motionsystem/mechunits/ROB_1/jointtarget"
        with TemporaryDirectory() as tmp, mock_abb_rws(mode="MANR", joint=joint, faults=faults) as url:
            cell = Workcell(Path(tmp) / "workcell.json")
            manager = AbbCollectorManager(cell, Path(tmp) / "abb.json")
            manager.update(AbbCollectorUpdate(url=url, user="", password="", task=""))

            def wait_for(predicate):
                deadline = time.monotonic() + 4
                status = manager.status()
                while not predicate(status) and time.monotonic() < deadline:
                    time.sleep(0.02)
                    status = manager.status()
                self.assertTrue(predicate(status), status)
                return status

            try:
                initial = wait_for(lambda status: status["connected"])
                faults[joint_path] = (None, 0)
                wait_for(lambda status: not status["connected"] and "BadStatusLine" in status["error"])

                joint[0] = 31.5
                del faults[joint_path]
                wait_for(lambda status: status["connected"] and status["sampleCount"] > initial["sampleCount"])
                snapshot = cell.snapshot()
                self.assertEqual(snapshot["workcell"]["abb"], "online")
                self.assertEqual(snapshot["abbLive"]["joints"][0], 31.5)
            finally:
                manager.stop()

    def test_slow_tcp_and_optional_reads_do_not_discard_moving_joint_samples(self):
        joint = [15.5]
        faults = {}
        with TemporaryDirectory() as tmp, mock_abb_rws(gripper=[0], dispense=[0], mode="MANR", joint=joint, faults=faults) as url:
            cell = Workcell(Path(tmp) / "workcell.json")
            client = build_rws_client(url)
            cache = RwsPollingCache()
            initial = poll_abb_once(client, url, task="", cache=cache)
            self.assertTrue(initial.tcpValid)
            cell.observe("abb", initial)

            joint[0] = 31.5
            faults.update({
                "/rw/motionsystem/mechunits/ROB_1/robtarget": (200, 1.0),
                "/rw/rapid/execution": (503, 0),
                "/rw/iosystem/signals/Local/DSQC/do_jiazhua": (200, 1.0),
                "/rw/iosystem/signals/Local/DSQC/DO10_3": (200, 1.0),
            })
            cache.resources.pop("execution")
            started = time.monotonic()
            moved = poll_abb_once(client, url, task="", cache=cache)
            self.assertLess(time.monotonic() - started, 1.6)
            self.assertEqual(moved.joints[0], 31.5)
            self.assertFalse(moved.tcpValid)
            self.assertFalse(moved.gripperFresh)
            self.assertFalse(moved.dispenseFresh)
            self.assertIsNone(moved.execState)
            cell.observe("abb", moved)
            self.assertEqual(cell.status()["abb"], "online")

            faults["/rw/motionsystem/mechunits/ROB_1/jointtarget"] = (503, 0)
            with self.assertRaises(HTTPError):
                poll_abb_once(client, url, task="", cache=cache)

    def test_manual_gripper_and_dispense_reads_are_fresh_with_cached_signal_list(self):
        gripper = [0]
        dispense = [0]
        with mock_abb_rws(group=[6], gripper=gripper, dispense=dispense, mode="MANR") as url:
            client = build_rws_client(url)
            cache = RwsPollingCache()
            closed = poll_abb_once(client, url, task="", cache=cache)
            self.assertTrue(closed.gripperFresh)
            self.assertEqual(closed.io["DO10_4"], 0)
            self.assertIsNone(closed.goShuchu)
            self.assertTrue(all(signal.type != "GO" for signal in closed.signals))
            gripper[0] = 1
            dispense[0] = 1
            opened = poll_abb_once(client, url, task="", cache=cache)
            self.assertTrue(opened.gripperFresh)
            self.assertEqual(opened.io["DO10_4"], 1)
            self.assertTrue(opened.dispenseFresh)
            self.assertEqual(opened.io["DO10_3"], 1)
            self.assertIsNone(opened.goShuchu)
            gripper[0] = None
            time.sleep(0.13)
            retained = poll_abb_once(client, url, task="", cache=cache)
            self.assertFalse(retained.gripperFresh)
            self.assertEqual(retained.io["DO10_4"], 1)
            self.assertEqual(retained.io["DO10_3"], 1)

    def test_group_output_uses_fresh_values_without_truncating_to_a_bit(self):
        group = [0]
        with mock_abb_rws(group) as url:
            client = build_rws_client(url)
            cache = RwsPollingCache()
            self.assertEqual(poll_abb_once(client, url, task="", cache=cache).goShuchu, 0)
            group[0] = 6
            observed = poll_abb_once(client, url, task="", cache=cache)
            self.assertEqual(observed.goShuchu, 6)
            self.assertEqual(next(signal.value for signal in observed.signals if signal.type == "GO"), 6)
            self.assertNotIn("go_shuchu", observed.io)
            group[0] = 7
            self.assertEqual(poll_abb_once(client, url, task="", cache=cache).goShuchu, 7)
            group[0] = 6.5
            self.assertIsNone(poll_abb_once(client, url, task="", cache=cache).goShuchu)

    def test_default_robot_mount_points_forward_in_the_scene(self):
        rotation, _ = default_base_transform()
        for native, scene in (
            ([1, 0, 0], [0, 0, 1]),
            ([0, 1, 0], [1, 0, 0]),
            ([0, 0, 1], [0, 1, 0]),
        ):
            for actual, expected in zip(rotation @ native, scene):
                self.assertAlmostEqual(actual, expected)

    def test_poll_rws_and_workcell_abb_live_without_plc(self):
        with TemporaryDirectory() as tmp, mock_abb_rws() as url:
            cell = Workcell(Path(tmp) / "workcell.json")
            client = build_rws_client(url)
            obs = poll_abb_once(client, url, unit="ROB_1", task="T_ROB1", tool="tool0")
            self.assertEqual(obs.opMode, "AUTO")
            self.assertEqual(obs.ctrlState, "motoron")
            self.assertEqual(obs.execState, "running")
            self.assertEqual(obs.speedRatio, 85)
            self.assertEqual(obs.joints, [15.5, -20.0, 35.2, 0.0, 65.0, -12.3])
            self.assertEqual(obs.module, "MainModule")
            self.assertEqual(obs.routine, "main")
            self.assertEqual(obs.line, 4)
            self.assertEqual(obs.io, {"DI10_6": 1, "DO10_3": 0})
            self.assertEqual([s.name for s in obs.signals], ["DI10_6", "di_CustomBtn", "DO10_3"])

            program = fetch_rapid_module(client, url, "T_ROB1", "MainModule", "main")
            self.assertIsNotNone(program)
            self.assertEqual(len(program.lines), 7)
            cell.set_abb_program(program)
            cell.observe("abb", obs)

            snap = cell.snapshot()
            # Frame remains None when PLC is offline, while abbLive streams full real-time state.
            self.assertIsNone(snap["frame"])
            self.assertEqual(snap["workcell"]["abb"], "online")
            self.assertIsNotNone(snap["abbLive"])
            self.assertEqual(snap["abbLive"]["opMode"], "AUTO")
            self.assertEqual(snap["abbLive"]["ctrlState"], "motoron")
            self.assertEqual(snap["abbLive"]["line"], 4)
            self.assertEqual(snap["abbLive"]["statement"], "MoveJ pHome, v500, z20, tool0;")
            self.assertEqual(snap["abbLive"]["programRevision"], program.revision)
            self.assertEqual(len(snap["abbLive"]["signals"]), 3)

            manager = AbbCollectorManager(cell, Path(tmp) / "abb.json")
            result = manager.test(AbbCollectorUpdate(url=url, user="", password="", unit="ROB_1", task="T_ROB1", tool="tool0"))
            self.assertTrue(result["ok"])
            self.assertEqual(result["opMode"], "AUTO")
            self.assertEqual(result["signalCount"], 3)
            self.assertEqual(result["programLines"], 7)

    def test_robotware_604_task_execution_pcp_and_module_text(self):
        # RobotWare 6.04 returns <li class="rap-pcp" title="pcp"> on /rw/rapid/tasks/{task}/execution
        # and <li class="rap-mod-text"><span class="text">\nMODULE ...</span></li> with a leading blank line.
        rw604_text = "\nMODULE Module1\n  PROC Routine1()\n    WaitTime 1;\n    MoveJ p10, v100, z50, tool0;\n  ENDPROC\nENDMODULE"

        class Rw604Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                parts = urlsplit(self.path)
                path = parts.path
                if path.endswith("/jointtarget"):
                    body = b'<html xmlns="http://www.w3.org/1999/xhtml"><body><ul><li class="ms-jointtarget"><span class="rax_1">1</span><span class="rax_2">2</span><span class="rax_3">3</span><span class="rax_4">4</span><span class="rax_5">5</span><span class="rax_6">6</span></li></ul></body></html>'
                elif path.endswith("/robtarget"):
                    body = b'<html xmlns="http://www.w3.org/1999/xhtml"><body><ul><li class="ms-robtargets"><span class="x">100</span><span class="y">200</span><span class="z">300</span></li></ul></body></html>'
                elif path == "/rw/rapid/execution":
                    body = b'<html xmlns="http://www.w3.org/1999/xhtml"><body><ul><li class="rap-execution"><span class="ctrlexecstate">stopped</span></li></ul></body></html>'
                elif path == "/rw/rapid/tasks/T_ROB1/execution":
                    body = b'<html xmlns="http://www.w3.org/1999/xhtml"><body><ul><li class="rap-pcp" title="pcp"><span class="module">Module1</span><span class="routine">Routine1</span><span class="startline">5</span></li></ul></body></html>'
                elif path.endswith("/opmode"):
                    body = b'<html xmlns="http://www.w3.org/1999/xhtml"><body><ul><li class="pnl-opmode"><span class="opmode">MANR</span></li></ul></body></html>'
                elif path.endswith("/ctrlstate"):
                    body = b'<html xmlns="http://www.w3.org/1999/xhtml"><body><ul><li class="pnl-ctrlstate"><span class="ctrlstate">guardstop</span></li></ul></body></html>'
                elif path.endswith("/speedratio"):
                    body = b'<html xmlns="http://www.w3.org/1999/xhtml"><body><ul><li class="pnl-speedratio"><span class="speedratio">100</span></li></ul></body></html>'
                elif path == "/rw/rapid/modules/Module1" and "startrow=1" in parts.query:
                    body = (
                        '<html xmlns="http://www.w3.org/1999/xhtml"><body><ul>'
                        f'<li class="rap-mod-text" title="pgm_txt"><span class="text">{rw604_text}</span></li>'
                        '</ul></body></html>'
                    ).encode("utf-8")
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Rw604Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}"
            with TemporaryDirectory() as tmp:
                cell = Workcell(Path(tmp) / "workcell.json")
                client = build_rws_client(url)
                obs = poll_abb_once(client, url, unit="ROB_1", task="T_ROB1", tool="tool0", include_signals=False)
                self.assertEqual(obs.module, "Module1")
                self.assertEqual(obs.routine, "Routine1")
                self.assertEqual(obs.program, "Module1/Routine1")
                self.assertEqual(obs.line, 5)
                source = fetch_rapid_module(client, url, "T_ROB1", "Module1", "Routine1")
                self.assertIsNotNone(source)
                self.assertEqual(source.lines[4].strip(), "MoveJ p10, v100, z50, tool0;")
                cell.set_abb_program(source)
                cell.observe("abb", obs)
                snap = cell.snapshot()
                self.assertEqual(snap["abbLive"]["line"], 5)
                self.assertEqual(snap["abbLive"]["statement"], "MoveJ p10, v100, z50, tool0;")
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
