import asyncio
import base64
import hashlib
import json
from pathlib import Path
import os
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cv2
from fastapi import HTTPException
import numpy as np

from server.cycle_history import read_cycle, cycle_list
from server.operation import AbbObservation, PlcObservation, Workcell
from server.operation_archive import OperationArchive
from server.operation_assistant import OperationQuestion, assistant_router
from server.operation_queries import OperationQuery, StageEdge, read_operation, record_stage_edge
from server.speech import load_settings, spoken_command
from server.speech_reply_config import AISettings, Configuration
from server.vision import SAMPLES, evaluate, recipe
from server.vision_api import database, plc_handoff, save_camera_capture
from server.vision_comparison import compare, compare_photo
from server.vision_profiles import U6Settings, recipe_digest


class RehearsalTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        env = patch.dict(os.environ, {"IOT_VISION_DB": str(self.root / "vision.db"), "IOT_U6_PROFILE": ""})
        env.start()
        self.addCleanup(env.stop)
        self.archive = OperationArchive(self.root / "operation.db")
        self.addCleanup(self.archive.close)
        self.cell = Workcell(self.root / "mode.json", self.archive)

    def plc(self, board, stage, elapsed):
        if self.cell.plc is None:
            self.cell.observe("abb", AbbObservation(running=False, joints=[0] * 6, tcpM=[0, 0, 0],
                                                    opMode="AUTO", tcpValid=False, goShuchu=1))
        sample = PlcObservation(io={"M10.4": 0, "M10.5": 0, "M10.6": 0}, running=True,
                                cycleId=board, stage=stage, elapsed=elapsed)
        self.cell.observe("plc", sample)

    def robot_state(self, state):
        self.cell.observe("abb", self.cell.abb[0].model_copy(update={"goShuchu": state}))

    def edge(self, phase, elapsed, visit=1):
        record_stage_edge(self.archive, StageEdge(cycleId="B21", stage="dispense", visit=visit,
                                                  phase=phase, elapsedSeconds=elapsed))

    def duration(self, **scope):
        return read_operation(self.archive, self.cell, "duration", OperationQuery(cycleId="B21", **scope))["rows"][0]

    def test_same_image_and_baseline_match_inspection_without_writing(self):
        data = SAMPLES[2].read_bytes()
        result = compare_photo(data, "minSaturation", 110)
        normal = evaluate(data, 2, recipe()).result
        a, b = result["trials"]
        self.assertEqual((a["status"], a["glue"]), (normal["status"], normal["glue"]))
        self.assertEqual(result["imageSha256"], hashlib.sha256(data).hexdigest())
        self.assertNotEqual(a["maskBits"], b["maskBits"])
        w, h = result["crop"][2:]
        self.assertEqual(len(base64.b64decode(b["maskBits"])), (w * h + 7) // 8)
        with database() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM sessions").fetchone()[0], 0)
        blank = cv2.imencode(".png", np.zeros((500, 500, 3), np.uint8))[1].tobytes()
        with self.assertRaisesRegex(ValueError, "定位"):
            compare_photo(blank, "minSaturation", 110)

    def test_two_boards_can_pin_one_site_profile(self):
        baseline = recipe()
        limits = {k: baseline[k] for k in U6Settings.model_fields}
        site = {"id": "QA-site", "name": "QA", "revision": 3, "settings": {**limits, "minSaturation": 70}}
        path = self.root / "site.json"
        path.write_text(json.dumps(site))
        with patch.dict(os.environ, {"IOT_U6_PROFILE": str(path)}):
            first = recipe()
            site["settings"]["minSaturation"] = 85
            path.write_text(json.dumps(site))
            self.assertEqual(first, recipe())
            self.assertEqual(first["minSaturation"], 70)
            returned = recipe()
            returned["imageQuality"]["minSharpness"] = 9999
            self.assertEqual(first, recipe())
            self.assertNotEqual(recipe_digest(first), recipe_digest(baseline))
        path = self.root / "invalid.json"
        site["settings"]["minWidthPx"] = site["settings"]["maxWidthPx"] + 1
        path.write_text(json.dumps(site))
        with patch.dict(os.environ, {"IOT_U6_PROFILE": str(path)}), self.assertRaises(ValueError):
            recipe()

    def test_history_comparison_uses_the_archived_settings(self):
        shot = save_camera_capture(SAMPLES[2].read_bytes())
        with patch("server.vision_comparison.recipe", side_effect=AssertionError("档案应使用原配方")):
            result = asyncio.run(compare(None, "minSaturation", 110, "record", shot["id"]))
        self.assertEqual(result["trials"][0]["glue"], shot["captures"][0]["glue"])

    def test_handoff_is_bound_to_one_active_plc_visit(self):
        request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(workcell=self.cell)))
        check = lambda: plc_handoff(request)
        self.assertIsNone(check()["expected"])
        self.plc("B21", "inspect", 2)
        self.robot_state(4)
        current = self.cell.capture_context()
        shot = save_camera_capture(SAMPLES[2].read_bytes(), current)
        handoff = check()
        self.assertEqual((handoff["cycleId"], handoff["inspectionId"], handoff["verdict"]), ("B21", shot["id"], "ng"))
        self.assertEqual(handoff["expected"], {"M10.4": 1, "M10.5": 0, "M10.6": 1})
        self.assertEqual(handoff["readback"]["M10.6"], 0)
        self.assertIsNone(handoff["readback"]["M10.7"])
        self.assertEqual(read_cycle(self.archive, "B21")["routingEvents"], [])
        self.robot_state(6)
        self.robot_state(1)
        self.plc("B22", "inspect", 1)
        self.robot_state(0)
        self.robot_state(1)
        self.assertIsNone(check()["inspectionId"])
        self.robot_state(6)
        self.robot_state(1)
        self.plc("B21", "inspect", 8)
        self.robot_state(0)
        self.robot_state(4)
        self.assertIsNone(check()["inspectionId"])
        blank = cv2.imencode(".png", np.zeros((500, 500, 3), np.uint8))[1].tobytes()
        save_camera_capture(blank, self.cell.capture_context())
        self.assertEqual(check()["verdict"], "ng")
        self.assertEqual(check()["expected"], {"M10.4": 1, "M10.5": 0, "M10.6": 1})
        self.plc("B21", "cure", 9)
        self.robot_state(5)
        self.assertIsNone(check()["expected"])

    def test_paired_stage_events_are_idempotent_and_do_not_bridge_missing_edges(self):
        self.edge("end", 6.75)
        self.assertIsNone(self.duration()["measuredDurationSeconds"])
        with self.assertRaises(HTTPException) as conflict:
            self.edge("start", 7)
        self.assertEqual(conflict.exception.status_code, 409)
        self.edge("start", 2)
        self.edge("start", 2)
        self.assertEqual(self.duration()["measuredDurationSeconds"], 4.75)
        self.assertIsNone(self.duration(startElapsed=3)["measuredDurationSeconds"])
        self.edge("start", 9, 2)
        self.assertIsNone(self.duration()["measuredDurationSeconds"])
        self.edge("end", 10, 2)
        self.assertEqual(self.duration()["measuredDurationSeconds"], 5.75)
        self.assertEqual(self.duration()["completeVisits"], 2)
        self.assertEqual(self.duration()["sampleCount"], 0)
        self.assertEqual(self.archive.latest_cycle(), "B21")
        self.assertEqual(cycle_list(self.archive, 5)[0]["duration"], 10)
        result = read_cycle(self.archive, "B21", False, True)
        self.assertEqual(len(result["stageTimings"]), 2)
        self.assertEqual(result["tracePoints"], [])

    def test_only_real_abb_points_enter_the_pair_projection(self):
        self.plc("B21", "dispense", 4.5)
        self.cell.observe("abb", AbbObservation(running=True, joints=[0] * 6, tcpM=[.5, .8, .1],
                                               opMode="AUTO", program="Test", line=21))
        trace = read_cycle(self.archive, "B21", False, True)
        self.assertEqual(trace["tracePoints"], [{"stage": "dispense", "at": 4.5, "tcpM": [.5, .8, .1],
                                                "program": "Test", "line": 21}])
        self.assertEqual(trace["frames"], [])
        self.assertIsNone(self.duration()["measuredDurationSeconds"])

    def test_observed_and_unobserved_disconnect_gaps(self):
        with patch("server.operation.time.monotonic", return_value=100) as clock:
            self.plc("B21", "dispense", 5)
            clock.return_value = 102.718
            gap = self.cell.snapshot()["workcell"]["interruptions"]["plc"]
            self.assertEqual(gap["delayMs"], 2718)
            self.assertIsNone(gap["recoveredAtMs"])
            clock.return_value = 103
            self.plc("B21", "dispense", 8)
            self.assertIsNotNone(self.cell.snapshot()["workcell"]["interruptions"]["plc"]["recoveredAtMs"])
            clock.return_value = 109
            self.plc("B21", "dispense", 14)
            self.assertIsNone(self.cell.snapshot()["workcell"]["interruptions"]["plc"]["delayMs"])

    def test_reference_point_can_read_one_fresh_robot_without_a_plc(self):
        with patch("server.operation.time.monotonic", return_value=140) as clock:
            self.cell.observe("abb", AbbObservation(running=False, joints=[1] * 6, tcpM=[.5, .3, .2]))
            snapshot = self.cell.snapshot()
            self.assertIsNone(snapshot["frame"])
            self.assertEqual(snapshot["abbTcp"]["tcpM"], [.5, .3, .2])
            self.assertGreater(snapshot["abbTcp"]["observedAtMs"], 0)
            clock.return_value = 143
            self.assertIsNone(self.cell.snapshot()["abbTcp"])

    def test_local_answers_use_the_named_board_and_handle_remote_failure(self):
        ask = assistant_router(self.archive, self.cell).routes[0].endpoint
        self.edge("start", 20)
        self.edge("end", 23.5)
        config = Configuration(ai=AISettings(apiUrl="http://localhost:1", model="qa"))
        with patch("server.operation_assistant.read_config", return_value=config), \
             patch("server.operation_assistant.structured_answer", side_effect=HTTPException(504, "超时")) as remote:
            question = OperationQuestion(question="请查询工件 B21 的点胶耗时")
            local = ask(question, localOnly=True)
            self.assertIn("3.5 秒", local["answer"]["text"])
            missing = ask(OperationQuestion(question="工件 987654 的点胶耗时"))
            self.assertEqual(missing["answer"]["title"], "最近一期作业数据")
            self.assertIn("原查询范围内没有符合条件的记录", missing["answer"]["text"])
            self.assertIn("B21", missing["answer"]["text"])
            self.assertIn("3.5 秒", missing["answer"]["text"])
            ordinal = ask(OperationQuestion(question="第一轮工件的点胶耗时", contextCycleId="B21"))
            self.assertIn("实际工件编号", ordinal["answer"]["text"])
            remote.assert_not_called()
            self.assertEqual(ask(question)["answer"],
                             {**local["answer"], "notes": ["AI 分析未完成。超时", *local["answer"]["notes"]]})
            remote.assert_called_once()
        self.plc("B21", "inspect", 24)
        self.assertEqual(read_operation(self.archive, self.cell, "plc", OperationQuery(cycleId="B21", address="M10.4"))["rows"][-1]["io"],
                         {"M10.4": False})

    def test_whole_utterance_homophones_are_restricted_to_navigation(self):
        commands = load_settings().command_index()
        self.assertEqual(spoken_command(commands, "大开式绝志前"), "show_inspection")
        self.assertIsNone(spoken_command(commands, "不要打开视觉质检"))
        self.assertIsNone(spoken_command(commands, "大开视觉质检了吗"))
        self.assertIsNone(spoken_command(commands, "打开机器运行"))

    def test_streaming_assistant_finishes_with_local_evidence_on_timeout(self):
        self.edge("start", 2)
        self.edge("end", 3665.125)
        ask = assistant_router(self.archive, self.cell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="http://localhost:1", model="qa"))
        with patch("server.operation_assistant.read_config", return_value=config), \
             patch("server.operation_assistant.stream_operation_answer", side_effect=HTTPException(504, "超时")):
            stream = ask(OperationQuestion(question="工件 B21 的点胶耗时"), stream=True)

            async def collect():
                return [json.loads(chunk.removeprefix("data: ").strip()) async for chunk in stream.body_iterator]

            events = asyncio.run(collect())
        self.assertEqual(events[-1]["type"], "complete")
        self.assertTrue(events[-1]["result"]["local"])
        self.assertIn("累计时长 1 小时 1 分 5.125 秒", events[-1]["result"]["answer"]["text"])
        self.assertIn("耗时 1 小时 1 分 3.125 秒", events[-1]["result"]["answer"]["text"])
