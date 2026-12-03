import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import UUID, uuid4

import cv2
import numpy as np
from fastapi import BackgroundTasks, HTTPException
from starlette.requests import Request

from server.cycle_history import RoutingFeedback, cycle_list, history_router, read_cycle, record_feedback
from server.operation import (
    AbbObservation, BlueprintRunRequest, BlueprintSaveRequest, PlcObservation, Workcell, PROCESS,
    start_signal, stop_active_level, stop_signal,
)
from server.operation_archive import OperationArchive
from server.operation_queries import StageEdge
from server.plc_collector import PlcCollectorManager
from server.speech_reply_config import AISettings, Configuration
from server.vision import MAX_EDGE, SAMPLES, image_from_bytes, locate, recipe, resized
from server.vision_api import announce_simulated_capture, camera_capture, database, evidence, list_sessions, simulation_evidence


def in_range_fixture():
    """Put a known 12 px bead on a reference photo for an isolated integration test."""
    config = recipe()
    image = resized(image_from_bytes(SAMPLES[1].read_bytes()), MAX_EDGE)
    _, matrix, _, _, outline = locate(image, image.shape[1::-1], config)
    mask = np.zeros(tuple(reversed(config["boardSizePx"])), np.uint8)
    cv2.polylines(mask, [outline.round().astype(np.int32)], True, 255, 12)
    image[cv2.warpPerspective(mask, matrix, image.shape[1::-1]) > 128] = (20, 24, 220)
    return cv2.imencode(".png", image)[1].tobytes()


class QualityTraceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.good = in_range_fixture()
        cls.bad = SAMPLES[2].read_bytes()

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        env = patch.dict(os.environ, {"IOT_VISION_DB": str(root / "vision.sqlite3")})
        env.start()
        self.addCleanup(env.stop)
        self.archive = OperationArchive(root / "operations.sqlite3")
        self.addCleanup(self.archive.close)
        self.cell = Workcell(root / "settings.json", self.archive)

    def plc(self, board, stage, elapsed):
        if self.cell.plc is None:
            self.abb(1)
            self.cell.observe("plc", PlcObservation(io={start_signal: 0}, running=False))
        self.cell.observe("plc", PlcObservation(io={"Q0.0": 1, start_signal: 1}, running=True,
                                                cycleId=board, stage=stage, elapsed=elapsed))

    def abb(self, line, state=None):
        self.cell.observe("abb", AbbObservation(running=True, joints=[line] * 6, tcpM=[0, 1, 0],
                                                line=line, program="PCB", opMode="AUTO", goShuchu=state))

    def snap(self, image, binding=None, request_id=None, during_upload=None, trigger_id=None, announce=False,
             collector=None, local=True):
        async def receive():
            if during_upload:
                during_upload()
            return {"type": "http.request", "body": image, "more_body": False}

        scope = {"type": "http", "client": ("127.0.0.1" if local else "192.0.2.1", 5000),
                 "app": SimpleNamespace(state=SimpleNamespace(workcell=self.cell, plc_collector=collector)),
                 "headers": [(b"host", b"localhost"),
                             (b"content-type", b"image/png" if image.startswith(b"\x89PNG") else b"image/jpeg")]}
        async def capture():
            background = BackgroundTasks()
            saved = await camera_capture(Request(scope, receive), background, binding, request_id, trigger_id)
            if announce:
                await background()
            return saved
        return asyncio.run(capture())

    def test_only_local_bound_camera_results_enter_the_live_plc_handoff(self):
        self.plc("camera-board", "infeed", 3)
        self.abb(20, 4)
        collector = PlcCollectorManager(self.cell, self.cell.path.with_name("plc.json"))
        trigger = UUID(self.cell.capture_context()["triggerId"])
        self.snap(self.good, collector=collector, local=False)
        self.assertIsNone(collector.vision_write_status())
        shot = self.snap(self.good, trigger_id=trigger, collector=collector)
        self.assertEqual(collector.vision_write_status(), {
            "inspectionId": shot["id"], "state": "read-only", "verdict": "ok",
        })

    def test_bound_and_standalone_photos_only_send_matching_trace(self):
        self.plc("A", "dispense", 1)
        self.abb(21)
        sample = self.cell.plc[0]
        def light(on, output=False):
            io = {start_signal: 1, "M10.7": int(on), "Q1.5": int(output)}
            self.cell.observe("plc", sample.model_copy(update={"io": io, "stage": "inspect"}))

        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test"))
        with patch("server.quality_announcement.read_config", return_value=config), patch(
            "server.quality_announcement.request_completion",
            return_value=('{"qualityAdvice":"检查胶路","robotFinding":"拍照前已记录点胶轨迹","robotAdvice":"核对相机位走位"}', "stop"),
        ) as completion:
            light(True)
            self.assertIsNone(self.cell.snapshot()["liveCaptureId"])
            self.abb(22, 4)
            self.assertIsNone(self.cell.snapshot()["liveCaptureId"])
            light(True, True)
            first = self.cell.snapshot()["liveCaptureId"]
            light(True, False)
            self.assertEqual(self.cell.snapshot()["liveCaptureId"], first)
            auto = self.snap(self.good, trigger_id=UUID(first), announce=True)
            self.assertEqual(self.snap(self.bad, trigger_id=UUID(first), announce=True)["id"], auto["id"])
            payload = json.loads(completion.call_args.args[2])
            self.assertEqual(payload["inspection"]["status"], "ok")
            self.assertEqual(payload["trajectory"]["points"][0]["line"], 21)
            self.assertEqual(completion.call_count, 1)

            light(False)
            self.cell.observe("abb", self.cell.abb[0].model_copy(update={"opMode": "MANR"}))
            self.assertEqual(self.cell.capture_context()["mode"], "standalone")
            self.snap(self.bad, announce=True)
            payload = json.loads(completion.call_args.args[2])
            self.assertEqual(set(payload), {"inspection"})
        automatic, manual = self.cell.snapshot()["qualityAnnouncements"]
        self.assertIn("拍照前已记录点胶轨迹", automatic["text"])
        self.assertNotIn("机器人", manual["text"])
        self.assertNotIn("走位", manual["text"])
        self.assertTrue(manual["imageUrl"].endswith("/2/image"))
        self.assertTrue(manual["annotationUrl"].endswith("/2/overlay?combined=true"))
        self.assertEqual(manual["analysisSource"], "deepseek")

    def test_manual_plc_capture_uses_the_shared_announcement_and_archives_the_stop(self):
        levels = {"M0.0": 1, "M0.2": 0, "Q8.6": 0, "I1.3": 0, "Q1.5": 0, stop_signal: 1 - stop_active_level}

        def plc(**changes):
            levels.update(changes)
            accepted, run = self.cell.observe_with_production_run("plc", PlcObservation(io=levels, running=False))
            self.assertTrue(accepted)
            return run

        self.abb(1)
        plc()
        run = plc(**{"Q8.6": 1})
        plc(**{"Q8.6": 0, "I1.3": 1})
        self.abb(37)
        self.assertEqual(plc(**{"Q1.5": 1}), run)
        self.abb(38, 4)
        context = self.cell.capture_context()
        self.assertEqual(context["mode"], "bound")
        self.assertIsNotNone(context["triggerId"])
        workpiece = context["cycleId"]
        plc(**{"Q1.5": 0})

        with patch("server.quality_announcement.read_config", return_value=Configuration()):
            shot = self.snap(self.bad, trigger_id=UUID(context["triggerId"]), announce=True)
        self.assertEqual(shot["workpiece"], workpiece)
        event, = self.cell.snapshot()["qualityAnnouncements"]
        self.assertEqual((event["cycleId"], event["source"]), (workpiece, "live"))
        self.assertIn("质检", event["text"])
        self.assertTrue(event["imageUrl"])

        routes = {route.path.rsplit("/", 1)[-1]: route.endpoint
                  for route in history_router(self.archive, self.cell).routes if "POST" in route.methods}
        edge = StageEdge(cycleId=workpiece, stage="inspect", phase="start", elapsedSeconds=context["elapsed"])
        plc()
        routes["stage-events"](edge, run)
        self.assertIsNone(plc(**{stop_signal: stop_active_level}))
        self.assertIsNone(self.cell.capture_context().get("triggerId"))
        with self.assertRaises(HTTPException) as stopped:
            routes["stage-events"](edge.model_copy(update={"phase": "end"}), run)
        self.assertEqual(stopped.exception.status_code, 412)
        cycle = read_cycle(self.archive, workpiece, include_trace=True)
        self.assertEqual(cycle["end"]["status"], "stopped")
        self.assertEqual(cycle["captures"][0]["result"], shot["captures"][0]["status"])
        self.assertTrue(any(point["line"] == 37 for point in cycle["tracePoints"]))
        with self.archive.database() as db:
            stopped = db.execute("""SELECT elapsed, payload FROM operation_samples
                WHERE cycle_id=? AND device='plc' ORDER BY id DESC LIMIT 1""", (workpiece,)).fetchone()
        self.assertEqual(json.loads(stopped["payload"])["io"][stop_signal], stop_active_level)
        self.assertGreaterEqual(stopped["elapsed"], context["elapsed"])

    def test_robot_placement_is_archived_even_without_an_inspection_photo(self):
        for state, result, destination in [(5, "ok", "finished"), (6, "ng", "reject")]:
            with self.subTest(state=state):
                board = "PCB-" + result.upper()
                self.plc(board, "infeed", 0)
                self.abb(41, 4)
                self.cell.observe("plc", PlcObservation(
                    io={start_signal: 0, PROCESS["uvPlacementSignal"]: 1},
                    running=True, cycleId=board, stage="inspect", elapsed=7,
                ))
                self.assertIsNone(self.cell.status()["liveEnd"])
                self.abb(42, state)
                cycle = read_cycle(self.archive, board)
                self.assertEqual((cycle["result"], cycle["destination"]), (result, destination))
                self.assertEqual(cycle["end"]["status"], result)
                self.assertAlmostEqual(cycle["end"]["elapsed"], 7, delta=.05)
                self.assertEqual(cycle["captureCount"], 0)
                self.assertEqual(cycle_list(self.archive, 10, board)[0]["end"], cycle["end"])

    def test_simulation_publishes_each_photo_with_its_opencv_verdict(self):
        ordered = [("abb_inspect_camera", None), ("abb_route_after_inspection", "ng"),
                   ("abb_inspect_camera", None), ("abb_route_after_inspection", "ok")]
        self.cell.set_io_debug(True)
        self.cell.save_blueprint(BlueprintSaveRequest(blueprint={"steps": [
            {"id": str(i), "kind": kind, "label": kind, "duration": 1, "inspectionMode": mode}
            for i, (kind, mode) in enumerate(ordered)]}))
        with patch("server.operation.time.monotonic", return_value=100) as clock:
            self.cell.control_blueprint_run(BlueprintRunRequest(action="start"))
            self.cell.pulse_simulated_start()
            clock.return_value = 100.8
            first = self.cell.take_simulated_inspections()
            clock.return_value = 102.8
            second = self.cell.take_simulated_inspections()
            clock.return_value = 104.1
            self.assertEqual(self.cell.take_simulated_inspections(), [])
        self.assertEqual([job["decision"] for job in first + second], ["ng", "ok"])
        with patch("server.quality_announcement.read_config", return_value=Configuration()):
            for job in first + second:
                announce_simulated_capture(self.cell, job)
        events = self.cell.snapshot()["qualityAnnouncements"]
        self.assertEqual([event["result"] for event in events], ["ng", "ok"])
        self.assertEqual(simulation_evidence("ng", "image").body, SAMPLES[2].read_bytes())
        for event in events:
            self.assertTrue(event["annotationUrl"].endswith("/overlay?combined=true"))
            self.assertEqual(len(event["checks"]), 10)
            self.assertNotEqual(simulation_evidence(event["result"], "overlay", combined=True).body,
                                simulation_evidence(event["result"], "image").body)
        full = image_from_bytes(simulation_evidence("ng", "overlay", combined=True).body)
        detail = image_from_bytes(simulation_evidence("ng", "overlay", combined=True, detail=True).body)
        self.assertLess(detail.shape[0] * detail.shape[1], full.shape[0] * full.shape[1] / 3)
        self.assertIn("22像素", events[0]["text"])
        self.assertIn("质检合格", events[1]["text"])

    def feedback(self, session, destination, phase):
        return RoutingFeedback(eventId=uuid4().hex, cycleId=session["workpiece"], inspectionId=session["id"],
                               source="plc" if phase == "accepted" else "abb", phase=phase,
                               destination=destination, observedAt=datetime.now(timezone.utc))

    def test_external_events_require_the_current_started_automatic_run(self):
        routes = {route.path.rsplit("/", 1)[-1]: route.endpoint
                  for route in history_router(self.archive, self.cell).routes if "POST" in route.methods}
        self.abb(1)
        idle_plc = PlcObservation(io={start_signal: 0}, running=False)
        self.cell.observe("plc", idle_plc)
        edge = StageEdge(cycleId="A", stage="inspect", phase="start", elapsedSeconds=1)
        with self.assertRaises(HTTPException) as awaiting_start:
            routes["stage-events"](edge)
        self.assertEqual(awaiting_start.exception.status_code, 412)

        self.plc("A", "inspect", 1)
        first_run = self.cell.live_access()["productionRun"]
        self.assertIsNotNone(first_run)
        shot = self.snap(self.bad)
        receipt = self.feedback(shot, "reject", "accepted")
        routes["stage-events"](edge, first_run)
        routes["routing"](receipt, first_run)

        self.cell.observe("abb", self.cell.abb[0].model_copy(update={"opMode": "MANR"}))
        self.assertIsNone(self.cell.live_access()["productionRun"])
        self.assertEqual(self.cell.snapshot()["abbLive"]["opMode"], "MANR")
        end = edge.model_copy(update={"phase": "end", "elapsedSeconds": 2})
        arrival = self.feedback(shot, "reject", "completed")
        for key, event in (("stage-events", end), ("routing", arrival)):
            with self.assertRaises(HTTPException) as manual:
                routes[key](event, first_run)
            self.assertEqual(manual.exception.status_code, 412)

        self.abb(2)
        self.cell.observe("plc", idle_plc)
        self.plc("A", "inspect", 2)
        self.assertNotEqual(self.cell.live_access()["productionRun"], first_run)
        for key, event in (("stage-events", end), ("routing", arrival)):
            with self.assertRaises(HTTPException) as expired:
                routes[key](event, first_run)
            self.assertEqual(expired.exception.status_code, 412)
        with self.archive.database() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM stage_edges").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT count(*) FROM routing_events").fetchone()[0], 1)

    def test_two_boards_and_restart(self):
        for board, photo, verdict, destination in [("板-A", self.good, "ok", "finished"), ("板-B", self.bad, "ng", "reject")]:
            self.plc(board, "dispense", 2)
            self.abb(11)
            self.plc(board, "inspect", 6)
            self.abb(23)
            session = self.snap(photo, self.cell.capture_context()["token"])
            self.assertEqual(session["workpiece"], board)
            self.assertEqual(session["captures"][0]["status"], verdict)
            self.assertEqual(evidence(session["id"], 2, "image").body, photo)
            receipt = self.feedback(session, "uv" if verdict == "ok" else "reject", "accepted")
            record_feedback(self.archive, receipt)
            self.assertIsNone(read_cycle(self.archive, board)["destination"])
            if verdict == "ok":
                self.plc(board, "cure", 9)
                self.abb(34)
                self.plc(board, "gantry", 19)
                self.abb(41)
            record_feedback(self.archive, self.feedback(session, destination, "completed"))
        reopened = OperationArchive(self.archive.path)
        self.assertEqual({row["cycleId"] for row in cycle_list(reopened, 100)}, {"板-A", "板-B"})
        for board, verdict, destination in [("板-A", "ok", "finished"), ("板-B", "ng", "reject")]:
            result = read_cycle(reopened, board)
            self.assertEqual((result["result"], result["destination"], result["routingConflict"]), (verdict, destination, False))
            self.assertEqual({frame["cycleId"] for frame in result["frames"]}, {board})
            self.assertEqual([row["workpiece"] for row in list_sessions(board)["sessions"]], [board])
            self.assertEqual(result["captures"][0]["at"], 6)
            self.assertTrue(result["plcSamples"])
            summary = {key: value for key, value in result.items() if key != "plcSamples"}
            summary["frames"] = []
            self.assertEqual(read_cycle(reopened, board, include_frames=False), summary)
        self.assertEqual([e["stage"] for e in read_cycle(reopened, "板-B")["events"] if e["type"] == "stage"],
                         ["dispense", "inspect"])
        with self.assertRaises(HTTPException) as missing:
            read_cycle(reopened, "missing")
        self.assertEqual(missing.exception.status_code, 404)

    def test_photo_retries_rollover_and_stale_plc(self):
        self.plc("A", "inspect", 3)
        token = self.cell.capture_context()["token"]
        key = uuid4()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.snap(self.bad, token, key), range(2)))
        self.assertEqual(results[0]["id"], results[1]["id"])
        with self.assertRaises(HTTPException):
            self.snap(self.good, token, key)
        with self.assertRaises(HTTPException):
            self.snap(self.bad, token, uuid4(), during_upload=lambda: self.plc("B", "inspect", 3))
        self.assertEqual(self.snap(self.bad, token, key)["workpiece"], "A")
        self.assertEqual(list_sessions("B")["sessions"], [])
        with patch("server.operation.time.monotonic", return_value=self.cell.plc[1] + 3):
            with self.assertRaises(HTTPException):
                self.snap(self.bad)
        self.cell.set_io_debug(True)
        standalone = self.snap(self.bad)
        self.assertEqual(standalone["captures"][0]["bindingSource"], "standalone")
        self.assertNotIn(standalone["id"], [row["cycleId"] for row in cycle_list(self.archive, 100)])

    def test_feedback_is_idempotent_and_pins_original_verdict(self):
        self.plc("A", "inspect", 2)
        shot = self.snap(self.bad)
        event = self.feedback(shot, "reject", "completed")
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda _: record_feedback(self.archive, event), range(2)))
        with self.assertRaises(HTTPException):
            record_feedback(self.archive, event.model_copy(update={"destination": "finished"}))
        with self.assertRaises(HTTPException):
            record_feedback(self.archive, event.model_copy(update={"eventId": "other", "cycleId": "B"}))
        self.snap(self.good)
        saved = read_cycle(self.archive, "A")
        self.assertEqual((saved["captureCount"], len(saved["routingEvents"])), (2, 1))
        self.assertEqual((saved["result"], saved["decisionInspectionId"]), ("ng", shot["id"]))
        record_feedback(self.archive, self.feedback(shot, "finished", "completed"))
        self.assertTrue(read_cycle(self.archive, "A")["routingConflict"])

    def test_legacy_review_and_incomplete_telemetry_stay_inconclusive(self):
        self.plc("old", "inspect", 5)
        with database() as db:
            stamp = "2025-01-01T00:00:00.000+00:00"
            db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,0)", ("old-photo", "old", "files", stamp, json.dumps({"revision": 1})))
            db.execute("INSERT INTO captures VALUES (?,?,?,?,?,?)",
                       ("old-photo", 2, stamp, '{"status":"review","reason":"历史待复核"}', b"old", b"old"))
        saved = read_cycle(self.archive, "old")
        self.assertEqual(saved["result"], "review")
        self.assertIsNone(saved["captures"][0]["at"])
        self.assertIsNone(saved["destination"])
        self.assertEqual(saved["frames"], [])

    def test_replay_keeps_irregular_samples_and_missing_abb_intervals(self):
        plc = PlcObservation(io={"Q0.0": 1}, running=True, cycleId="gaps", stage="inspect", elapsed=4)
        abb = AbbObservation(running=True, joints=[1] * 6, tcpM=[0, 1, 0])
        self.archive.record("plc", plc, plc, 1, 1000)
        self.archive.record("abb", plc, abb, 1.1, 1100)
        later = plc.model_copy(update={"stage": "cure", "elapsed": 9.7})
        self.archive.record("plc", later, later, 6.7, 6700)
        self.archive.record("abb", later, abb, 6.9, 6900)
        result = read_cycle(self.archive, "gaps")
        self.assertEqual([f["elapsed"] for f in result["frames"]], [4, 9.7])
        self.assertLess(result["frames"][0]["validUntil"], 9.7)
        self.assertIsNone(result["destination"])
