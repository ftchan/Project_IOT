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
from uuid import uuid4

import cv2
import numpy as np
from fastapi import HTTPException
from starlette.requests import Request

from server.cycle_history import RoutingFeedback, cycle_list, read_cycle, record_feedback
from server.operation import AbbObservation, PlcObservation, Workcell
from server.operation_archive import OperationArchive
from server.vision import MAX_EDGE, SAMPLES, image_from_bytes, locate, recipe, resized
from server.vision_api import camera_capture, database, evidence, list_sessions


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
        self.cell = Workcell(root / "settings.json", self.archive)

    def plc(self, board, stage, elapsed):
        self.cell.observe("plc", PlcObservation(io={"Q0.0": 1}, running=True, cycleId=board, stage=stage, elapsed=elapsed))

    def abb(self, line):
        self.cell.observe("abb", AbbObservation(running=True, joints=[line] * 6, tcpM=[0, 1, 0], line=line, program="PCB"))

    def snap(self, image, binding=None, request_id=None, during_upload=None):
        async def receive():
            if during_upload:
                during_upload()
            return {"type": "http.request", "body": image, "more_body": False}

        scope = {"type": "http", "app": SimpleNamespace(state=SimpleNamespace(workcell=self.cell)),
                 "headers": [(b"content-type", b"image/png" if image.startswith(b"\x89PNG") else b"image/jpeg")]}
        return asyncio.run(camera_capture(Request(scope, receive), binding, request_id))

    def feedback(self, session, destination, phase):
        return RoutingFeedback(eventId=uuid4().hex, cycleId=session["workpiece"], inspectionId=session["id"],
                               source="plc" if phase == "accepted" else "abb", phase=phase,
                               destination=destination, observedAt=datetime.now(timezone.utc))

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
            self.assertEqual(read_cycle(reopened, board, False), {**result, "frames": []})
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
