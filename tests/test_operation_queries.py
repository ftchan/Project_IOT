import asyncio
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
from sqlite3 import OperationalError
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import Mock, patch
from uuid import uuid4

from fastapi import HTTPException

from server.reply_audio import ReplyAudio
from server.operation import AbbObservation, PlcObservation, Workcell
from server.operation_archive import OperationArchive
from server.operation_assistant import (
    OperationQuestion, ai_input, assistant_router, cycle_request, operation_text_prefix, requested_data, stream_operation_answer, stream_plain_answer,
    structured_answer,
)
from server.operation_queries import OperationQuery, read_operation, source_summary
from server.speech import load_settings, spoken_command
from server.speech_replies import AISettings, Configuration, Rule
from server.vision_api import database as vision_database


class OperationQueriesTest(TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        path = Path(temporary.name)
        self.archive = OperationArchive(path / "operations.sqlite3")
        self.workcell = Workcell(path / "mode.json", self.archive)
        self.when = datetime(2026, 11, 25, 6, tzinfo=timezone.utc)
        self.plc = PlcObservation(running=True, cycleId="LIVE-101", stage="infeed",
                                  io={"I0.0": True, "Q0.0": True}, elapsed=0)
        self.abb = AbbObservation(running=True, program="Main", line=57, statement="MoveL p1;",
                                  joints=[1, 2, 3, 4, 5, 6], tcpM=[0.1, 0.8, 0.3])
        for offset, stage in [(0, "infeed"), (2, "infeed"), (3, "dispense"), (7, "dispense")]:
            plc = self.plc.model_copy(update={"stage": stage, "elapsed": offset})
            stamp = round((self.when + timedelta(seconds=offset)).timestamp() * 1000)
            self.archive.record("plc", plc, plc, offset, stamp)
            self.archive.record("abb", plc, self.abb, offset, stamp)

    def query(self, resource, **scope):
        return read_operation(self.archive, self.workcell, resource, OperationQuery(**scope))

    def test_clock_uses_beijing_time_even_with_inspection_context_and_ai_enabled(self):
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        instant = datetime(2026, 12, 13, 16, 5, 9, tzinfo=timezone.utc)
        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.datetime", wraps=datetime
        ) as clock:
            clock.now.side_effect = lambda zone: instant.astimezone(zone)
            for question in ("北京时间", "请问现在北京时间是多少？", "小智，现在几点了？",
                             "北京现在几点钟", "现在是北京时间几点几分几秒", "当前时间"):
                with self.subTest(question=question):
                    answer = ask(OperationQuestion(question=question, contextInspectionId="VIS-1"), stream=True)
                    self.assertEqual(answer["answer"]["text"], "现在是北京时间0点5分9秒。")
            from server.operation_assistant import CLOCK_REQUEST
            for other in ("上一轮几点开始", "北京时间八点的检测记录", "机器人运行了多少时间"):
                self.assertIsNone(CLOCK_REQUEST.fullmatch(other))

    def test_latest_trajectory_filters_by_stage_time_and_elapsed(self):
        result = self.query("trajectory", stage=["dispense"], start=self.when + timedelta(seconds=3),
                            end=self.when + timedelta(seconds=7))
        self.assertEqual([row["elapsedSeconds"] for row in result["rows"]], [3])
        self.assertEqual(result["rows"][0]["tcpM"], [0.1, 0.8, 0.3])
        result = self.query("trajectory", startElapsed=2, endElapsed=7, limit=2)
        self.assertEqual(result["filters"]["cycleId"], "LIVE-101")
        self.assertEqual([row["elapsedSeconds"] for row in result["rows"]], [3, 7])
        self.assertTrue(result["truncated"])
        self.assertEqual(source_summary(result), {"label": "机器人作业轨迹", "rowCount": 2, "truncated": True})

    def test_latest_overview_sends_comparisons_to_ai_and_keeps_offline_results_factual(self):
        stamp = round(self.when.timestamp() * 1000) + 60000
        with self.archive.database() as db:
            for n in range(11):
                cycle = f"LIVE-{200+n}"
                observed = stamp + n * 60000
                status = "ng" if n % 2 else "ok"
                elapsed = 20 if n == 10 else 10 if status == "ok" else 5
                if n == 8:
                    elapsed = 50  # Same outcome but different route.
                db.execute("INSERT INTO operation_cycle_rollup VALUES (?,?,?)", (cycle, elapsed, observed))
                db.execute("INSERT INTO operation_cycle_ends VALUES (?,?,?,?)", (cycle, status, elapsed, observed))
                db.execute("INSERT INTO operation_trace_visits VALUES (?,?,?,0,4)", (cycle, "dispense", observed-55000))
                db.execute("INSERT INTO operation_trace_visits VALUES (?,?,?,4,?)",
                           (cycle, "inspect" if n != 8 else "cure", observed-51000, elapsed))
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        body = OperationQuestion(question="分析最新的作业情况")
        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}), patch(
            "server.operation_assistant.read_config", return_value=config
        ), patch("server.operation_assistant.request_completion", return_value=('{"text":"已核对。"}', "stop")) as ai:
            result = ask(body)
            ai.assert_called_once()
            self.assertEqual(result["answer"]["text"], "已核对。")
            self.assertFalse(result.get("local"))
            system, payload = ai.call_args.args[1:3]
            self.assertIn("优化建议", system)
            self.assertIn("180～240 字", system)
            self.assertIn("简单查询用一两句", system)
            self.assertNotIn("最多 3 句", system)
            self.assertIn("验证方法写在正文", system)
            self.assertNotRegex(payload, "建议|复核|逐次交替|超过对照组")
            self.assertLessEqual(len(payload.encode()), 12000)

            def statistics(encoded):
                return next(item["historicalComparison"] for item in json.loads(encoded)["localData"]
                            if item["resource"] == "duration")

            stats = statistics(payload)
            self.assertEqual(stats["peerCount"], 4)
            self.assertEqual(stats["total"]["medianSeconds"], 10)
            self.assertEqual(stats["stages"]["inspect"]["deltaSeconds"], 10)
            self.assertEqual(stats["outcomesNewestFirst"], ["ok", "ng"] * 5)
            self.assertEqual(stats["outcomeCounts"], {"ok": 5, "ng": 5})

            async def collect(response):
                return [json.loads(event[5:]) async for event in response.body_iterator]

            reply = json.dumps({"text": "相差 0.11 秒。", "title": "耗时对照", "facts": [{"label": "差值", "value": "110ms"}]})
            with patch("server.operation_assistant.stream_completion", return_value=iter([(reply, "stop")])) as stream:
                events = asyncio.run(collect(ask(body, stream=True)))
                self.assertIn("180～240 字", stream.call_args.args[1])
                self.assertEqual(statistics(stream.call_args.args[2]), stats)
                self.assertEqual(events[-1]["result"]["answer"]["text"], "相差 0.11 秒。")
                self.assertEqual(events[-1]["result"]["answer"]["facts"][0]["value"], "0.11 秒")
                self.assertEqual("".join(event["text"] for event in events[:-1]), "相差 0.11 秒。")

            ai.reset_mock()
            local = ask(body, localOnly=True)
            ai.assert_not_called()
            self.assertTrue(local["local"])
            self.assertIn("中位数", str(local["answer"]["facts"]))
            self.assertNotRegex(str(local["answer"]), "建议|复核|交替测试|预设")
            with patch("server.operation_assistant.request_completion", side_effect=HTTPException(503, "超时")):
                fallback = ask(body)
                self.assertTrue(fallback["local"])
                self.assertIn("AI 分析未完成", fallback["answer"]["notes"][0])
                self.assertNotIn("建议", str(fallback["answer"]))

            with self.archive.database() as db:
                db.execute("UPDATE operation_trace_visits SET end_elapsed=NULL WHERE cycle_id='LIVE-210'")
            ask(body)
            ai.assert_called_once()
            partial = statistics(ai.call_args.args[2])
            self.assertEqual(partial["peerCount"], 0)
            self.assertNotIn("total", partial)

    def test_overview_uses_closed_visits_without_counting_gaps_or_overriding_plc(self):
        with self.archive.database() as db:
            db.execute("DELETE FROM operation_trace_visits")
            db.executemany("INSERT INTO operation_trace_visits VALUES ('LIVE-101', ?, ?, ?, ?)", [
                ("infeed", 1, 0, 2.5), ("dispense", 2, 2.5, 4), ("dispense", 3, 5, 7),
            ])
        body = OperationQuestion(question="分析最新的作业情况")
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}), patch(
            "server.operation_assistant.read_config", return_value=config
        ), patch("server.operation_assistant.request_completion", return_value=('{"text":"已核对。"}', "stop")) as ai:
            ask(body)
            system, payload = ai.call_args.args[1:3]
            self.assertNotIn("sentPointCount", system + payload)
            self.assertNotIn("tcpM", payload)
            duration = next(item for item in json.loads(payload)["localData"] if item["resource"] == "duration")
            timings = {row["stage"]: row["timing"] for row in duration["rows"]}
            self.assertEqual(timings["dispense"], {"seconds": 3.5, "source": "切换估时", "sharePercent": 50})
            text = ask(body, localOnly=True)["answer"]["text"]
            self.assertIn("约 3.5 秒", text)
            self.assertIn("50%", text)
            self.assertNotRegex(text, "事件未齐|点集|采样跨度|没有质检")
            with self.archive.database() as db:
                db.executemany("INSERT INTO stage_edges VALUES ('LIVE-101','dispense',1,?,?,?)",
                               [("start", 3, 3), ("end", 6, 6)])
            ask(body)
            self.assertIn('"source":"PLC实测"', ai.call_args.args[2])
            self.assertIn("耗时 3 秒", ask(body, localOnly=True)["answer"]["text"])

    def test_recent_stage_duration_includes_all_replay_visits_in_local_and_ai_answers(self):
        stamp = round(self.when.timestamp() * 1000) + 200000
        stages = [("dispense", 0, 54.75), ("inspect", 54.75, 78.42),
                  ("cure", 78.42, 116.62), ("gantry", 116.62, 144.48)]
        with self.archive.database() as db:
            db.execute("INSERT INTO operation_cycle_rollup VALUES ('LIVE-202',144.48,?)", (stamp,))
            db.executemany("INSERT INTO operation_trace_visits VALUES ('LIVE-202',?,?,?,?)",
                           [(name, stamp + i, start, end) for i, (name, start, end) in enumerate(stages)])
        body = OperationQuestion(question="分析最近作业工序耗时", contextCycleId="LIVE-101", contextStage="inspect")
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.request_completion", return_value=('{"text":"已核对。"}', "stop")
        ) as ai:
            local = ask(body, localOnly=True)["answer"]["text"]
            for seconds in (54.75, 23.67, 38.2, 27.86):
                self.assertIn(f"约 {seconds} 秒", local)
            self.assertIn("37.9%", local)
            ask(body)
            item, = json.loads(ai.call_args.args[2])["localData"]
            self.assertEqual(item["filters"]["cycleId"], "LIVE-202")
            self.assertEqual({row["stage"]: row["timing"]["seconds"] for row in item["rows"]},
                             {"dispense": 54.75, "inspect": 23.67, "cure": 38.2, "gantry": 27.86})
            self.assertTrue(all(row["timing"]["source"] == "切换估时" for row in item["rows"]))
        self.assertEqual(self.query("duration", cycleId="NO-MATCH")["rows"], [])
        limited = self.query("duration", limit=1)
        self.assertTrue(limited["truncated"])
        self.assertEqual(limited["rows"][0]["maxObservedCycleElapsedSeconds"], 144.48)

    def test_duration_sql_error_uses_replay_only_for_unsliced_jobs(self):
        with self.archive.database() as db:
            db.execute("DELETE FROM operation_trace_visits")
            db.executemany("INSERT INTO operation_trace_visits VALUES ('LIVE-101',?,?,?,?)",
                           [("dispense", 1, 0, 2), ("dispense", 2, 3, 5), ("inspect", 3, 5, None)])
        with patch("server.operation_queries.duration_rows", side_effect=OperationalError("test failure")), self.assertLogs(
            "server.operation_queries", level="ERROR"
        ):
            rows = {row["stage"]: row for row in self.query("duration")["rows"]}
            self.assertEqual(rows["dispense"]["transitionDurationSeconds"], 4)
            self.assertIsNone(rows["dispense"]["measuredDurationSeconds"])
            self.assertIsNone(rows["inspect"]["transitionDurationSeconds"])
            ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
            answer = ask(OperationQuestion(question="分析最近作业工序耗时"), localOnly=True)["answer"]
            self.assertIn("约 4 秒", answer["text"])
            self.assertIn("回放", str(answer["notes"]))
            with self.assertRaises(OperationalError):
                self.query("duration", startElapsed=1)

    def test_open_visits_and_time_slices_do_not_claim_complete_stage_durations(self):
        with self.archive.database() as db:
            db.execute("DELETE FROM operation_trace_visits")
            db.executemany("INSERT INTO operation_trace_visits VALUES ('LIVE-101','dispense',?,?,?)",
                           [(1, 2, 4), (2, 5, None)])
        row = self.query("duration", stage=["dispense"])["rows"][0]
        self.assertIsNone(row["transitionDurationSeconds"])
        self.assertEqual(ai_input(self.query("duration", stage=["dispense"]), "点胶耗时")["rows"][0]["timing"],
                         {"seconds": 4, "source": "采样跨度"})
        with self.archive.database() as db:
            db.execute("UPDATE operation_trace_visits SET end_elapsed=7 WHERE start_ms=2")
        for scope in ({"startElapsed": 3}, {"start": self.when + timedelta(seconds=3)}):
            sliced = self.query("duration", stage=["dispense"], **scope)["rows"][0]
            self.assertIsNone(sliced["transitionDurationSeconds"])

    def test_duration_program_and_plc_use_real_reported_fields(self):
        durations = {row["stage"]: row for row in self.query("duration")["rows"]}
        self.assertEqual(durations["dispense"]["observedSpanSeconds"], 4)
        self.assertEqual(durations["infeed"]["maxObservedCycleElapsedSeconds"], 7)
        self.assertEqual(durations["dispense"]["sampleCount"], 2)
        self.assertEqual(self.query("program", limit=1)["rows"][0]["line"], 57)
        self.assertEqual(self.query("plc", address="Q00.0", limit=1)["rows"][0]["io"], {"Q0.0": True})
        self.assertEqual(self.query("robot", limit=1)["rows"][0]["joints"], [1, 2, 3, 4, 5, 6])
        self.assertEqual(self.query("program", cycleId="LIVE-NOTFOUND")["rows"], [])

    def test_named_axis_load_uses_current_controller_value_or_the_measured_history(self):
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        question = OperationQuestion(question="现在 J2 的负载是多少？")
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        plc = self.plc.model_copy(update={"stage": "dispense", "elapsed": 9})
        robot = self.abb.model_copy(update={"loads": [10, 42, 12, 13, 14, 15]})
        stamp = round(self.when.timestamp() * 1000)
        self.archive.record("abb", plc, robot, 9, stamp + 9000)
        self.archive.record("abb", plc, self.abb, 10, stamp + 10000)
        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.stream_completion",
        ) as ai, patch("server.operation.time.monotonic", return_value=100) as clock:
            live_robot = robot.model_copy(update={"loads": [10, 18.5, 12, 13, 14, 15]})
            self.workcell.observe("abb", live_robot)
            self.assertEqual(ask(question, stream=True)["answer"]["text"], "J2 当前负载为 18.5%。")
            scoped = ask(OperationQuestion(question="工件 LIVE-101 的第二轴负载"), localOnly=True)
            self.assertIn("最近一次记录的负载为 42%", scoped["answer"]["text"])
            self.assertIn("采样时间", scoped["answer"]["text"])
            clock.return_value = 200
            for phrase in (question.question, "现在 J二 的负载是多少？"):
                historical = ask(OperationQuestion(question=phrase), stream=True)
                self.assertEqual(historical["answer"]["facts"], [{"label": "J2 负载", "value": "42%"}])
                self.assertIn("最近一次记录", historical["answer"]["text"])
            self.assertIn("没有 J2 负载记录", ask(OperationQuestion(question="查询进料工序 J2 的负载"),
                                                         localOnly=True)["answer"]["text"])
            ai.assert_not_called()

    def test_declined_navigation_skips_operation_queries_and_ai(self):
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        with patch("server.operation_assistant.read_config") as config, patch(
            "server.operation_assistant.read_operation",
        ) as query:
            result = ask(OperationQuestion(question="不要打开视觉质检"), stream=True)
        self.assertEqual(result, {"answer": {"text": "好的。"}, "sources": [], "voice": None})
        config.assert_not_called()
        query.assert_not_called()

    def test_short_operation_data_query_uses_local_records_with_ai_enabled(self):
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}), patch(
            "server.operation_assistant.read_config", return_value=config,
        ), patch("server.operation_assistant.stream_completion") as upstream:
            with vision_database() as db:
                recorded = self.when.isoformat(timespec="milliseconds")
                db.execute("INSERT INTO sessions VALUES ('VIS-DATA', 'LIVE-101', 'camera', ?, '{}', 0)", (recorded,))
                db.execute("INSERT INTO captures VALUES ('VIS-DATA', 2, ?, '{\"status\":\"ok\"}', ?, ?)", (recorded, b"image", b"overlay"))
            ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
            for question in ("作业数据", "作业数据？"):
                with self.subTest(question=question):
                    result = ask(OperationQuestion(question=question), stream=True, audio=True)
                    self.assertTrue(result["local"])
                    self.assertIn("累计时长 7", result["answer"]["text"])
                    self.assertTrue(any("合格" in fact["value"] for fact in result["answer"]["facts"]))
                    self.assertTrue(any("57" in fact["value"] for fact in result["answer"]["facts"]))
            upstream.assert_not_called()

    def test_trajectory_and_previous_overview_skip_legacy_samples_without_a_tcp_vector(self):
        cycle = "LIVE-102"
        stamp = round(self.when.timestamp() * 1000) + 10_000
        plc = self.plc.model_copy(update={"cycleId": cycle, "stage": "dispense", "elapsed": 8})
        self.archive.record("plc", plc, plc, 8, stamp)
        positions = ([0, 0, 0], None, [0.01, 0, 0], [1, 2], [1, "2", 3])
        with self.archive.database() as db:
            for index, point in enumerate(positions):
                payload = {"program": "PCB", "line": 20 + index}
                if point is not None:
                    payload["tcpM"] = point
                db.execute("""
                    INSERT INTO operation_samples(device, observed_ms, cycle_id, stage, elapsed, payload)
                    VALUES ('abb', ?, ?, 'dispense', ?, ?)
                """, (stamp + index * 50, cycle, 8 + index / 20, json.dumps(payload)))

        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))

        async def finish(response):
            return [json.loads(event[5:]) async for event in response.body_iterator][-1]["result"]

        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}), patch(
            "server.operation_assistant.read_config", return_value=config,
        ), patch("server.operation_assistant.stream_completion", side_effect=HTTPException(504, "AI 接口响应超时。")):
            self.assertIsNone(spoken_command(load_settings().command_index(), "请分析轨迹点云的数据"))
            trajectory = asyncio.run(finish(ask(OperationQuestion(question="请分析轨迹点云的数据"), stream=True)))
            self.assertTrue(trajectory["local"])
            self.assertEqual(trajectory["answer"]["title"], "本机轨迹分析")
            self.assertIn("2 个 TCP 采样点", trajectory["answer"]["text"])
            self.assertIn("10.0 毫米", trajectory["answer"]["text"])
            self.assertIn("坐标范围", trajectory["answer"]["facts"][0]["value"])
            self.assertIn("AI 接口响应超时", trajectory["answer"]["notes"][0])
            self.assertEqual(trajectory["sources"][0]["rowCount"], 2)

            overview = asyncio.run(finish(ask(OperationQuestion(question="分析上一次作业情况"), stream=True)))
            self.assertTrue(overview["local"])
            self.assertIn("累计时长 8", overview["answer"]["text"])
            self.assertTrue(any("已采到行号" in fact["value"] for fact in overview["answer"]["facts"]))

            fallback = ask(OperationQuestion(question="请分析固化工序的轨迹点云数据"), localOnly=True)
            self.assertEqual(fallback["answer"]["title"], "最近一期作业数据")
            self.assertIn("原查询范围内没有符合条件的记录", fallback["answer"]["text"])
            self.assertIn("2 个 TCP 采样点", fallback["answer"]["text"])

    def test_previous_operation_report_keeps_other_sources_if_vision_records_cannot_be_read(self):
        def read_resource(archive, workcell, resource, query, **options):
            if resource == "quality":
                raise OperationalError("database is locked")
            return read_operation(archive, workcell, resource, query, **options)

        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        with patch("server.operation_assistant.read_config", return_value=Configuration()), patch(
            "server.operation_assistant.read_operation", side_effect=read_resource,
        ), self.assertLogs("server.operation_assistant", level="WARNING"):
            reply = ask(OperationQuestion(question="分析上一次作业情况"))
        self.assertIn("累计时长 7", reply["answer"]["text"])
        self.assertIn("视觉质检记录暂时无法读取。", reply["answer"]["notes"])
        self.assertFalse(any(source["label"] == "视觉质检" for source in reply["sources"]))

    def test_empty_query_falls_back_to_latest_workpiece_without_mixing_results(self):
        latest = "LIVE-102"
        stamp = self.when + timedelta(minutes=10)
        plc = self.plc.model_copy(update={"cycleId": latest, "elapsed": 19, "stage": "dispense"})
        self.archive.record("plc", plc, plc, 19, round(stamp.timestamp() * 1000))
        self.archive.record("abb", plc, self.abb.model_copy(update={"line": 89}), 19, round(stamp.timestamp() * 1000))
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}), patch(
            "server.operation_assistant.read_config", return_value=config,
        ), patch("server.operation_assistant.stream_completion") as upstream:
            with vision_database() as db:
                db.execute("INSERT INTO sessions VALUES ('VIS-FALLBACK', ?, 'camera', ?, '{}', 0)", (latest, stamp.isoformat()))
                db.execute("INSERT INTO captures VALUES ('VIS-FALLBACK', 2, ?, '{\"status\":\"ok\"}', ?, ?)",
                           (stamp.isoformat(), b"image", b"overlay"))
            ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
            for question in (
                "分析工件编号「LIVE-MISSING」的作业情况",
                "查询2026年11月24日的点胶时长",
                "统计2026年11月24日的视觉质检合格率",
                "工件编号 LIVE-MISSING 的视觉质检结果",
            ):
                with self.subTest(question=question):
                    reply = ask(OperationQuestion(question=question), stream=True)
                    self.assertTrue(reply["local"])
                    self.assertEqual(reply["answer"]["title"], "最近一期作业数据")
                    self.assertTrue(reply["answer"]["text"].startswith("原查询范围内没有符合条件的记录。"))
                    self.assertIn("累计时长 19", reply["answer"]["text"])
                    self.assertTrue(any("合格" in fact["value"] for fact in reply["answer"]["facts"]))

            matched = ask(OperationQuestion(question="分析工件 LIVE-101 的作业情况"), localOnly=True)["answer"]
            self.assertIn("累计时长 7", matched["text"])
            self.assertNotIn("最近一期", matched["text"])
            self.assertNotIn(latest, json.dumps(matched, ensure_ascii=False))
            upstream.assert_not_called()

    def test_empty_database_preserves_the_missing_record_reply(self):
        archive = OperationArchive(self.archive.path.parent / "empty.sqlite3")
        self.addCleanup(archive.close)
        ask = assistant_router(archive, self.workcell).routes[0].endpoint
        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}), patch(
            "server.operation_assistant.read_config", return_value=Configuration(),
        ):
            result = ask(OperationQuestion(question="分析工件 LIVE-MISSING 的作业情况"))
        self.assertIn("没有对应生产记录", result["answer"]["text"])
        self.assertNotIn("以下是本机最近一期", result["answer"]["text"])

    def test_workcell_records_without_a_websocket_and_requires_a_fresh_plc_context(self):
        test_path = self.archive.path.parent / "incoming.sqlite3"
        archive = OperationArchive(test_path)
        self.addCleanup(archive.close)
        workcell = Workcell(self.archive.path.parent / "other.json", archive)
        with patch("server.operation.time.monotonic", return_value=100) as monotonic:
            robot = self.abb.model_copy(update={"opMode": "AUTO", "goShuchu": 0})
            workcell.observe("abb", robot)
            workcell.observe("plc", self.plc)
            workcell.observe("abb", robot)
            self.assertEqual(read_operation(archive, workcell, "trajectory", OperationQuery())["rows"], [])
            robot = robot.model_copy(update={"goShuchu": 1})
            workcell.observe("abb", robot)
            monotonic.return_value += 3
            workcell.observe("abb", robot)
        self.assertEqual(len(read_operation(archive, workcell, "trajectory", OperationQuery())["rows"]), 1)

    def test_quality_query_projects_measured_fields_and_excludes_images_and_samples(self):
        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}):
            with vision_database() as db:
                recorded = self.when.isoformat(timespec="milliseconds")
                for source in ("camera", "samples"):
                    db.execute("INSERT INTO sessions(id, workpiece, source, created, recipe) VALUES (?, ?, ?, ?, ?)",
                               (source, "LIVE-101", source, recorded, "{}"))
                    db.execute("INSERT INTO captures VALUES (?, ?, ?, ?, ?, ?)",
                               (source, 2, recorded, '{"status":"review","glue":{"presence":true}}', b"image", b"overlay"))
            rows = self.query("quality", cycleId="LIVE-101", stage=["inspect"])["rows"]
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["glue"], {"presence": True})
            self.assertEqual(rows[0]["status"], "ng")
            self.assertNotIn("image", rows[0])

    def test_assistant_queries_latest_visual_capture_and_looks_up_older_workpieces(self):
        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}), patch(
            "server.operation_assistant.read_config", return_value=Configuration(),
        ):
            with vision_database() as db:
                for identifier, source, board, result in (
                    ("VIS-OLDER", "camera", "LIVE-101", {"status": "ok"}),
                    ("VIS-LATEST", "camera", "VIS-LATEST", {"status": "ng", "evidenceSource": "preset",
                                                           "judgmentSource": "operator"}),
                ):
                    captured = (self.when + timedelta(seconds=identifier == "VIS-LATEST")).isoformat(timespec="milliseconds")
                    db.execute("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, 0)", (identifier, board, source, captured, "{}"))
                    db.execute("INSERT INTO captures VALUES (?, ?, ?, ?, ?, ?)",
                               (identifier, 2, captured, json.dumps(result), b"image", b"overlay"))
            ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
            commands = load_settings().command_index()
            self.assertEqual(spoken_command(commands, "打开视觉质检"), "show_inspection")
            for question in ("查看视觉质检结果", "最近一次视觉质检结果", "最新一期视觉质检结果", "查询相机拍照结果"):
                self.assertIsNone(spoken_command(commands, question))
                reply = ask(OperationQuestion(question=question, contextCycleId="LIVE-101", contextStage="dispense"), localOnly=True)
                newest = reply["answer"]["facts"][0]
                self.assertEqual(newest["label"], "VIS-LATEST")
                self.assertEqual(newest["value"], "2026年11月25日14点0分1秒，NG（不合格），人工判定")
                if "最近一次" in question or "最新一期" in question:
                    self.assertEqual(len(reply["answer"]["facts"]), 1)
                    self.assertEqual(len(reply["answer"]["text"].splitlines()), 2)
            reply = ask(OperationQuestion(question="工件 LIVE-101 的视觉质检结果"), localOnly=True)
            self.assertIn("OK（合格）", reply["answer"]["text"])

    def test_inspection_follow_up_uses_the_announced_capture_even_after_a_recheck(self):
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        for identifier, verdict, text in (
            ("VIS-1", "ng", "质检不合格。\n最长缺口12像素，超过上限8像素。"),
            ("VIS-2", "ok", "质检合格。"),
        ):
            self.workcell.reserve_quality_announcement(identifier)
            self.workcell.publish_quality_announcement({
                "id": identifier, "turnId": f"turn-{identifier}", "cycleId": "LIVE-101", "capturedAt": self.when.isoformat(),
                "result": verdict, "text": text, "imageUrl": f"/photo/{identifier}",
            })
        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.stream_completion",
        ) as remote, patch("server.operation_assistant.read_operation") as lookup:
            for question in ("为什么？", "刚才为什么不合格", "刚才那个工件", "刚刚质检为什么没通过？",
                             "为什么刚才那个工件不合格？", "看看刚才的质检照片", "刚才的质检结果怎么样"):
                with self.subTest(question=question):
                    reply = ask(OperationQuestion(question=question, contextInspectionId="VIS-1",
                                                  contextCycleId="LIVE-102", contextStage="cure"), stream=True)
                    self.assertEqual(reply["inspectionId"], "VIS-1")
                    self.assertTrue(reply["local"])
                    self.assertIn("超过上限8像素", reply["answer"]["text"])
                    self.assertEqual(reply["sources"], [{"label": "视觉质检", "rowCount": 1, "truncated": False}])
            restored = ask(OperationQuestion(question="为什么", contextInspectionId="turn-VIS-1"), stream=True)
            self.assertEqual(restored["inspectionId"], "VIS-1")
            missing = ask(OperationQuestion(question="为什么", contextInspectionId="VIS-OLD"), stream=True)
            self.assertNotIn("inspectionId", missing)
            self.assertIn("已过期", missing["answer"]["text"])
            remote.assert_not_called()
            lookup.assert_not_called()

    def test_inspection_context_does_not_override_rules_or_change_other_queries(self):
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        rule = Rule(id=uuid4(), revision=uuid4(), keyword="为什么", mode="fixed", text="规则指定内容", voice="58")
        self.workcell.reserve_quality_announcement("VIS-3")
        self.workcell.publish_quality_announcement({
            "id": "VIS-3", "cycleId": "LIVE-101", "capturedAt": self.when.isoformat(),
            "text": "作业判定不合格。\n暂无可用检测图像。", "imageUrl": "",
        })
        with patch("server.operation_assistant.read_config", return_value=Configuration(rules=[rule])):
            context = {"contextInspectionId": "VIS-3"}
            reply = ask(OperationQuestion(question="为什么", **context))
            self.assertEqual(reply["answer"]["text"], rule.text)
            image_missing = ask(OperationQuestion(question="刚才为什么不合格", **context))
            self.assertIsNone(image_missing["inspectionId"])
            self.assertIn("暂无可用检测图像", image_missing["answer"]["text"])
            self.assertIsNone(ask(OperationQuestion(question="为什么天气热？", **context))["answer"])
            status = ask(OperationQuestion(question="刚才那个工件的程序行号", **context))
            self.assertNotIn("inspectionId", status)
            self.assertIn("57", status["answer"]["text"])

    def test_assistant_compares_recent_quality_records_and_ranks_within_the_requested_scope(self):
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}), patch(
            "server.operation_assistant.read_config", return_value=config,
        ), patch("server.operation_assistant.request_completion") as upstream:
            with vision_database() as db:
                for index, (status, coverage, gap, sample_only) in enumerate((
                    ("ok", 98.3, 2, False), ("ok", 98.3, 7, False), ("ng", 75, 21, False), ("ok", 100, 0, True),
                ), start=1):
                    record_id, board = f"VIS-{index}", f"LIVE-10{index}"
                    captured = (self.when + timedelta(seconds=index)).isoformat(timespec="milliseconds")
                    recipe = '{"id":"pcb","revision":2,"name":"PCB"}'
                    result = {"status": status, "sampleOnly": sample_only,
                              "glue": {"coveragePct": coverage, "longestGapPx": gap}}
                    db.execute("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, 0)", (record_id, board, "camera", captured, recipe))
                    db.execute("INSERT INTO captures VALUES (?, ?, ?, ?, ?, ?)",
                               (record_id, 2, captured, json.dumps(result), b"image", b"overlay"))
            ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
            commands = load_settings().command_index()
            compare = "对比最新两期的视频质检结果"
            self.assertIsNone(spoken_command(commands, compare))
            self.assertIsNone(spoken_command(commands, "比一下视觉质检"))
            comparison = ask(OperationQuestion(question=compare, contextCycleId="LIVE-101"), stream=True)["answer"]
            self.assertEqual([fact["label"] for fact in comparison["facts"]], ["LIVE-103", "LIVE-102"])
            self.assertEqual(comparison["text"].splitlines()[0], "第2条较好。")
            self.assertIn("第1条，不合格", comparison["text"])
            self.assertIn("胶路覆盖率 98.3%", comparison["text"])

            for question in ("分析前两次的视觉质检", "分析上两次视觉质检", "分析最近2次视频质检", "看看前两次胶路质检"):
                with self.subTest(question=question):
                    self.assertIsNone(spoken_command(commands, question))
                    reply = ask(OperationQuestion(question=question, contextCycleId="LIVE-101", contextStage="dispense"))["answer"]
                    self.assertEqual([fact["label"] for fact in reply["facts"]], ["LIVE-103", "LIVE-102"])
                    self.assertIn("胶路覆盖率 98.3%", reply["text"])
                    if question.startswith("分析"):
                        self.assertIn("第2条较好", reply["text"])
            self.assertIsNone(spoken_command(commands, "分析视觉质检"))
            self.assertEqual(spoken_command(commands, "打开视觉质检"), "show_inspection")
            self.assertEqual(spoken_command(commands, "请打开视觉质检页面"), "show_inspection")

            best = ask(OperationQuestion(question="哪一期的质检结果最好？"), localOnly=True)["answer"]
            self.assertEqual(best["facts"][0]["label"], "LIVE-101")
            self.assertIn("最长缺口更短", best["text"])
            follow_up = OperationQuestion(question="那哪一期更好？", history=[{
                "question": compare, "answer": comparison["text"], "structured": True,
            }])
            scoped_best = ask(follow_up)["answer"]
            self.assertEqual(scoped_best["facts"][0]["label"], "LIVE-102")
            self.assertEqual(len(scoped_best["facts"]), 2)
            named = ask(OperationQuestion(question="比较工件 LIVE-101 和工件 LIVE-103 的质检结果"))["answer"]
            self.assertEqual([fact["label"] for fact in named["facts"]], ["LIVE-101", "LIVE-103"])
            recent = ask(OperationQuestion(question="查询最近三条质检记录"))["answer"]
            self.assertEqual(len(recent["facts"]), 3)
            worst = ask(OperationQuestion(question="哪次质检结果最差"))["answer"]
            self.assertEqual(worst["facts"][0]["label"], "LIVE-103")
            with vision_database() as db:
                db.execute("UPDATE sessions SET recipe = ? WHERE id = 'VIS-2'", ('{"id":"different","revision":2}',))
            tied = ask(OperationQuestion(question="哪一期的质检结果最好？"))["answer"]
            self.assertIn("2条记录并列", tied["text"])
            self.assertIn("缺少可比条件", tied["text"])
            with vision_database() as db:
                db.execute("UPDATE sessions SET source = 'simulation', workpiece = '仿真 103' WHERE id = 'VIS-3'")
                db.execute("UPDATE captures SET result = json_set(result, '$.evidenceSource', 'preset') WHERE session_id = 'VIS-3'")
            for question in (compare, "查询 VIS-3 的视觉质检结果"):
                report = ask(OperationQuestion(question=question), localOnly=True)["answer"]
                self.assertEqual(report["facts"][0]["label"], "103")
                self.assertNotRegex(json.dumps(report, ensure_ascii=False), "仿真|样图|非现场实拍")
            upstream.assert_not_called()

    def test_extended_quality_phrases_select_the_intended_records(self):
        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}), patch(
            "server.operation_assistant.read_config", return_value=Configuration(),
        ):
            with vision_database() as db:
                for index, status, sequence in ((1, "review", 2), (2, "ng", 2), (3, "ok", 2), (4, "located", 1)):
                    identifier = f"VIS-{index}"
                    recorded = (self.when + timedelta(seconds=index)).isoformat(timespec="milliseconds")
                    db.execute("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, 0)", (identifier, identifier, "camera", recorded, "{}"))
                    db.execute("INSERT INTO captures VALUES (?, ?, ?, ?, ?, ?)",
                               (identifier, sequence, recorded, json.dumps({"status": status}), b"image", b"overlay"))

            ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
            commands = load_settings().command_index()
            for question, title, expected in (
                ("解读前面两次的视觉检测", "视觉质检对比", ["VIS-3", "VIS-2"]),
                ("比比过去三次的相机检测", "视觉质检对比", ["VIS-3", "VIS-2", "VIS-1"]),
                ("最近一次 NG 是什么时候", "视觉质检记录", ["VIS-2"]),
                ("前两张拍照记录里面哪些没有通过", "视觉质检记录", ["VIS-2"]),
                ("前两次视觉质检哪几条未通过", "视觉质检记录", ["VIS-2"]),
                ("2026年11月25日有哪些不合格的视觉质检记录", "视觉质检记录", ["VIS-2", "VIS-1"]),
                ("2026年11月25日拍照质检哪次表现最不理想", "较差的质检结果", ["VIS-2", "VIS-1", "VIS-3"]),
            ):
                with self.subTest(question=question):
                    self.assertIsNone(spoken_command(commands, question))
                    reply = ask(OperationQuestion(question=question), localOnly=True)["answer"]
                    self.assertEqual(reply["title"], title)
                    self.assertEqual([fact["label"] for fact in reply["facts"]], expected)

            question = "统计最近三次相机检测的合格率"
            summary = ask(OperationQuestion(question=question), localOnly=True)["answer"]
            self.assertEqual(summary["title"], "视觉质检统计")
            self.assertIn("合格1条，不合格2条。", summary["text"])
            self.assertIn("33.3%", summary["text"])
            follow_up = OperationQuestion(question="其中哪条通过了", history=[{
                "question": question, "answer": summary["text"],
            }])
            result = ask(follow_up, localOnly=True)["answer"]
            self.assertEqual([fact["label"] for fact in result["facts"]], ["VIS-3"])
            dated = ask(OperationQuestion(question="2026年11月24日有几条视觉质检记录"), localOnly=True)["answer"]
            self.assertEqual(dated["title"], "最近一期作业数据")
            self.assertIn("原查询范围内没有符合条件的记录", dated["text"])

    def test_extended_workcell_keywords_leave_navigation_and_queries_distinct(self):
        commands = load_settings().command_index()
        for question, resource in (
            ("上料工序花了多长时间", "duration"), ("查 PLC 的 Q0.0", "plc"),
            ("机器人程序走到第几行了", "program"), ("查昨日的六轴角度记录", "robot"),
            ("看六轴状态记录", "robot"),
            ("后端通信掉线了吗", "status"), ("最近一次机械臂的 TCP 路径", "trajectory"),
            ("刚拍完的视觉检测", "quality"), ("今天有几次不合格", "quality"),
        ):
            with self.subTest(question=question):
                self.assertIsNone(spoken_command(commands, question))
                resources, query = requested_data(OperationQuestion(question=question), now=self.when)
                self.assertIn(resource, resources)
                if "昨日" in question:
                    self.assertEqual(query.start.date().isoformat(), "2026-11-24")
        for command, expected in (
            ("帮我打开视觉检测页面", "show_inspection"), ("打开质检历史", "show_dev_history"),
            ("打开六轴状态", "show_production"), ("查看机器人程序", "show_program_monitor"),
            ("打开后端通信", "show_communication"),
        ):
            with self.subTest(command=command):
                self.assertEqual(spoken_command(commands, command), expected)

    def test_chinese_question_extracts_function_stage_and_beijing_time(self):
        resources, query = requested_data(OperationQuestion(
            question="查询作业 2026-11-25 14:00 到 15:00 点胶时长和 RAPID 行号",
            contextCycleId="IGNORE-ACTIVE", contextStage="gantry",
        ))
        self.assertEqual(resources, ["duration", "program"])
        self.assertEqual(query.stage, ["dispense"])
        self.assertIsNone(query.cycleId)
        self.assertEqual(query.start, self.when)
        self.assertEqual(query.end, self.when + timedelta(hours=1))
        _, query = requested_data(OperationQuestion(question="今天下午两点半 PLC Q0.0"), now=self.when)
        self.assertEqual(query.start, self.when + timedelta(minutes=30))
        self.assertEqual(query.address, "Q0.0")
        with self.assertRaises(HTTPException):
            requested_data(OperationQuestion(question="2026-02-31的TCP轨迹"), now=self.when)

    def test_keyword_segmentation_handles_combined_analyses_and_follow_up_scope(self):
        question = OperationQuestion(question="工件LIVE-101 点胶质量问题排查，轨迹怎么优化？")
        resources, query = requested_data(question, now=self.when)
        self.assertEqual(set(resources), {"trajectory", "quality", "status", "plc", "robot", "program", "duration"})
        self.assertEqual((query.cycleId, query.stage), ("LIVE-101", ["dispense"]))
        follow_up = OperationQuestion(question="那固化呢？", history=[{"question": question.question, "answer": "已核对。"}])
        follow_resources, follow_query = requested_data(follow_up, now=self.when)
        self.assertEqual(set(follow_resources), set(resources))
        self.assertEqual((follow_query.cycleId, follow_query.stage), ("LIVE-101", ["cure"]))
        _, plc_query = requested_data(OperationQuestion(question="排查ＰＬＣ上Ｑ０.０的状态"), now=self.when)
        self.assertEqual(plc_query.address, "Q0.0")
        self.assertEqual(requested_data(OperationQuestion(question="现在J2负载是多少？"))[0], ["robot"])
        self.assertEqual(requested_data(OperationQuestion(question="解释一下质检。查一下今天的 PLC 记录"))[0], ["plc"])

    def test_plain_questions_do_not_query_or_send_workcell_records(self):
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        for question in ("为什么天空是蓝色的？", "帮我写一个 Python 程序", "如何查询 PLC 历史数据？", "那你叫什么名字？"):
            with self.subTest(question=question):
                body = OperationQuestion(question=question, contextCycleId="LIVE-101", history=[
                    {"question": "昨天的点胶时长", "answer": "私用作业数据"},
                ])
                with patch("server.operation_assistant.read_config", return_value=config), patch(
                    "server.operation_assistant.read_operation"
                ) as lookup, patch("server.speech_replies.request_completion", return_value=("普通回复", "stop")) as upstream:
                    answer = ask(body)
                lookup.assert_not_called()
                self.assertEqual(upstream.call_args.args[2], question)
                self.assertEqual(upstream.call_args.kwargs["history"], ())
                self.assertNotIn("本机查询接口文档", upstream.call_args.args[1])
                self.assertEqual(answer, {"answer": {"text": "普通回复"}, "sources": [], "voice": None})

    def test_plain_follow_up_includes_chat_history_without_operation_evidence(self):
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        body = OperationQuestion(question="那我刚才说的测试代号呢？", history=[
            {"question": "昨天的点胶时长", "answer": "现场作业数据"},
            {"question": "测试代号是青竹", "answer": "记住了。", "structured": False},
        ])
        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.read_operation"
        ) as lookup, patch("server.speech_replies.request_completion", return_value=("青竹。", "stop")) as upstream:
            self.assertEqual(ask(body)["answer"]["text"], "青竹。")
        lookup.assert_not_called()
        self.assertEqual(upstream.call_args.kwargs["history"], (
            {"role": "user", "content": "测试代号是青竹"}, {"role": "assistant", "content": "记住了。"},
        ))

    def test_matching_rules_take_priority_over_database_queries(self):
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        question = "查看当前质检结果"
        for mode in ("fixed", "ai"):
            with self.subTest(mode=mode):
                rule = Rule(id=uuid4(), revision=uuid4(), keyword=question, mode=mode, text="规则指定内容", voice="58")
                config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"), rules=[rule])
                with patch("server.operation_assistant.read_config", return_value=config), patch(
                    "server.operation_assistant.read_operation"
                ) as lookup, patch("server.speech_replies.request_completion", return_value=("规则生成回复", "stop")) as upstream:
                    result = ask(OperationQuestion(question=question))
                lookup.assert_not_called()
                self.assertEqual(result["sources"], [])
                self.assertEqual(result["voice"], "58")
                if mode == "fixed":
                    upstream.assert_not_called()
                    self.assertEqual(result["answer"]["text"], rule.text)
                else:
                    self.assertEqual(upstream.call_args.args[2], question)
                    self.assertIn(rule.text, upstream.call_args.args[1])
                    self.assertEqual(result["answer"]["text"], "规则生成回复")

    def test_operations_ask_sends_local_quality_and_trajectory_summaries_and_usage(self):
        body = OperationQuestion(question="工件LIVE-101 点胶轨迹优化和作业数据整合")
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        answer = {"text": "取到质检记录，轨迹采样稀疏。", "title": "作业分析", "facts": [], "notes": []}
        tokens = {"promptTokens": 100, "completionTokens": 20, "totalTokens": 120}

        def completion(_settings, _system, _user, *, usage, **_options):
            usage.update(tokens)
            return json.dumps(answer), "stop"

        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}):
            with vision_database() as db:
                recorded = self.when.isoformat(timespec="milliseconds")
                db.execute("INSERT INTO sessions(id, workpiece, source, created, recipe) VALUES (?, ?, ?, ?, ?)",
                           ("test-vision", "LIVE-101", "camera", recorded, "{}"))
                db.execute("INSERT INTO captures VALUES (?, ?, ?, ?, ?, ?)", ("test-vision", 2, recorded, json.dumps({
                    "status": "review", "glue": {"presence": True},
                    "findings": [{"key": "width", "level": "attention"}],
                }), b"not sent", b"not sent"))
            config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
            with patch("server.operation_assistant.read_config", return_value=config), patch(
                "server.operation_assistant.request_completion", side_effect=completion
            ) as upstream:
                response = ask(body)

        self.assertEqual(response["usage"], tokens)
        self.assertTrue(response["sources"])
        self.assertTrue(all("path" not in source for source in response["sources"]))
        prompt = json.loads(upstream.call_args.args[2])
        resources = {item["resource"]: item for item in prompt["localData"]}
        self.assertEqual(resources["quality"]["localQualitySummary"]["captureStatusCounts"], {"ng": 1})
        self.assertEqual(resources["quality"]["localQualitySummary"]["findingCounts"],
                         [{"key": "width", "level": "attention", "count": 1}])
        self.assertNotIn("not sent", upstream.call_args.args[2])
        trajectory = resources["trajectory"]["localTrajectorySummary"][0]
        self.assertEqual((trajectory["stage"], trajectory["sampleCount"], trajectory["excludedPairs"]), ("dispense", 2, 1))
        self.assertIsNone(trajectory["sumAdjacentDistanceM"])
        self.assertEqual(prompt["localWorkpieceCoverage"]["sampledCoverage"][0]["rowsBySource"]["quality"], 1)

    def test_cycle_end_verdicts_survive_missing_photos_and_context_reduction(self):
        stamp = round(self.when.timestamp() * 1000) + 10000
        plc = self.plc.model_copy(update={"cycleId": "LIVE-102", "elapsed": 12})
        self.archive.record("plc", plc, plc, 12, stamp)
        with self.archive.database() as db:
            db.executemany("INSERT INTO operation_cycle_ends VALUES (?, ?, ?, ?)", [
                ("LIVE-101", "ng", 7, stamp - 3000), ("LIVE-102", "ok", 12, stamp),
            ])
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        body = OperationQuestion(question="分析前两次作业对比")
        with patch.dict(os.environ, {"IOT_VISION_DB": str(self.archive.path.parent / "vision.sqlite3")}), patch(
            "server.operation_assistant.read_config", return_value=config
        ), patch("server.operation_assistant.request_completion", return_value=('{"text":"已核对。"}', "stop")) as ai:
            result = ask(body)
            sources = {s["label"]: s["rowCount"] for s in result["sources"]}
            self.assertEqual((sources["作业结束记录"], sources["视觉质检"]), (2, 0))
            for budget in (12000, 1400):
                with patch("server.operation_assistant.OPERATION_CONTEXT_BYTES", budget):
                    ai.reset_mock()
                    ask(body)
                    payload = json.loads(ai.call_args.args[2])
                    cycles = payload["cycleComparison"]["cycles"]
                    self.assertEqual([(r["cycleId"], r["cycleEnd"]["status"], r["captureStatusCounts"]) for r in cycles],
                                     [("LIVE-102", "ok", {}), ("LIVE-101", "ng", {})])
                    if budget == 1400:
                        self.assertEqual(payload["localData"], [])
            ai.side_effect = HTTPException(503, "超时")
            answer = ask(body)["answer"]
            self.assertLess(answer["text"].index("作业判定 OK"), answer["text"].index("作业判定 NG"))
            self.assertNotIn("未查到关联的视觉质检明细。", answer["notes"])
            quality = ask(OperationQuestion(question="上一次作业质检结果"), localOnly=True)["answer"]
            self.assertIn("未查到关联的视觉质检明细。", quality["notes"])
            for question in ("分析上一次作业情况", "上一次作业质检结果"):
                self.assertIn("作业判定 OK", ask(OperationQuestion(question=question), localOnly=True)["answer"]["text"])
            with self.archive.database() as db:
                db.execute("UPDATE operation_cycle_ends SET status='stopped' WHERE cycle_id='LIVE-102'")
                db.execute("UPDATE operation_cycle_ends SET status='completed' WHERE cycle_id='LIVE-101'")
            text = ask(body, localOnly=True)["answer"]["text"]
            self.assertIn("已停止", text)
            self.assertIn("已完成", text)
            self.assertNotRegex(text, "OK|NG")

    def test_unqualified_job_counts_select_latest_cycles_but_not_ordinals_or_repetitions(self):
        for question, count in (("分析两次作业轨迹", 2), ("帮我分析一下 2 次的作业轨迹", 2),
                                ("分析三轮点胶轨迹", 3), ("分析 3 轮的涂胶路径", 3),
                                ("比较三轮作业情况", 3), ("两次轨迹点云", 2), ("对比两个工件的轨迹", 2)):
            with self.subTest(question=question):
                self.assertEqual(cycle_request(question), (count, False))
        for question in ("分析第三轮点胶轨迹", "本轮重复三次点胶",
                         "分析第二次作业轨迹", "分析第 2 次作业轨迹", "分析倒数第二次作业轨迹",
                         "分析一次作业轨迹", "分析两次视觉质检", "本次作业重复两次抓取", "分析每次作业轨迹"):
            with self.subTest(question=question):
                self.assertIsNone(cycle_request(question))
        self.assertEqual(cycle_request("分析前两次作业轨迹"), (2, True))
        self.assertEqual(cycle_request("分析最近两次作业轨迹"), (2, False))
        self.assertEqual(cycle_request("分析最近的几轮作业"), (5, False))
        self.assertEqual(cycle_request("分析前几次作业"), (5, True))
        self.assertIsNone(cycle_request("最近一次作业用了多久"))
        self.assertIsNone(cycle_request("最近有几次作业判定 NG？"))

    def test_recent_few_jobs_passes_five_latest_cycles_to_efficiency_analysis(self):
        for index in range(2, 7):
            cycle = f"LIVE-10{index}"
            stamp = round(self.when.timestamp() * 1000) + index * 100_000
            plc = self.plc.model_copy(update={"cycleId": cycle, "elapsed": index * 10})
            self.archive.record("plc", plc, plc, index * 10, stamp)
            with self.archive.database() as db:
                db.execute("INSERT INTO operation_cycle_ends VALUES (?, ?, ?, ?)",
                           (cycle, "ok" if index % 2 else "ng", plc.elapsed, stamp))
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        body = OperationQuestion(question="根据最近几次作业，告诉我如何生产效率？",
                                 contextCycleId="LIVE-106", contextStage="inspect")
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.request_completion", return_value=('{"text":"已核对。"}', "stop"),
        ) as ai:
            result = ask(body)
            comparison = json.loads(ai.call_args.args[2])["cycleComparison"]
            self.assertEqual(comparison["requested"], 5)
            self.assertEqual([row["cycleEnd"]["elapsed"] for row in comparison["cycles"]], [60, 50, 40, 30, 20])
            self.assertEqual(next(s["rowCount"] for s in result["sources"] if s["label"] == "作业结束记录"), 5)
            self.assertIn("5 次作业", ask(body, localOnly=True)["answer"]["text"])

    def test_trajectory_request_sends_requested_cycles_despite_current_screen_context(self):
        for index in (2, 3):
            stamp = round(self.when.timestamp() * 1000) + index * 100000
            plc = self.plc.model_copy(update={"cycleId": f"LIVE-10{index}", "stage": "dispense"})
            self.archive.record("plc", plc, plc, index * 100, stamp)
            self.archive.record("abb", plc, self.abb, index * 100, stamp)
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        body = OperationQuestion(question="分析两次作业轨迹", contextCycleId="LIVE-101", contextStage="inspect")
        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.request_completion", return_value=('{"text":"已对比。"}', "stop"),
        ) as ai:
            for question, expected in (("分析两次作业轨迹", ["LIVE-103", "LIVE-102"]),
                                       ("分析三轮点胶轨迹", ["LIVE-103", "LIVE-102", "LIVE-101"]),
                                       ("分析最近两次作业轨迹", ["LIVE-103", "LIVE-102"]),
                                       ("分析前两次作业轨迹", ["LIVE-102", "LIVE-101"])):
                context = "LIVE-101" if question == body.question else "LIVE-103"
                ask(body.model_copy(update={"question": question, "contextCycleId": context}))
                payload = json.loads(ai.call_args.args[2])
                self.assertEqual([row["cycleId"] for row in payload["cycleComparison"]["cycles"]], expected)
                self.assertEqual([item["rows"][0]["cycleId"] for item in payload["localData"]], expected)
            explicit = body.model_copy(update={"filters": OperationQuery(cycleId="LIVE-102")})
            ask(explicit)
            self.assertEqual([item["filters"]["cycleId"] for item in json.loads(ai.call_args.args[2])["localData"]],
                             ["LIVE-102"])

    def test_previous_two_cycles_compare_full_local_traces_without_sending_points(self):
        for index in range(2, 5):
            cycle = f"LIVE-10{index}"
            stamp = round(self.when.timestamp() * 1000) + index * 100_000
            plc = self.plc.model_copy(update={"cycleId": cycle, "elapsed": index * 10})
            self.archive.record("plc", plc, plc, index * 10, stamp)
            with self.archive.database() as db:
                db.executemany("""
                    INSERT INTO operation_trace(cycle_id, stage, elapsed, observed_ms, x_um, y_um, z_um)
                    VALUES (?, 'dispense', ?, ?, ?, 0, 0)
                """, [(cycle, i / 20, stamp + i * 50, i) for i in range(1200)])
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        body = OperationQuestion(question="分析前两次作业情况", contextCycleId="LIVE-104", contextStage="inspect")
        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.request_completion", return_value=('{"text":"已核对。"}', "stop"),
        ) as upstream:
            result = ask(body)
            payload = upstream.call_args.args[2]
            prompt = json.loads(payload)
            cycles = prompt["cycleComparison"]["cycles"]
            self.assertEqual([row["cycleId"] for row in cycles], ["LIVE-103", "LIVE-102"])
            self.assertEqual(cycles[0]["deltaSeconds"], 10)
            self.assertNotIn("tcpM", payload)
            traces = [row for row in prompt["localData"] if row["resource"] == "trajectory"]
            self.assertEqual(len(traces), 2)
            for trace in traces:
                self.assertNotIn("rows", trace)
                self.assertNotIn("sentPointCount", trace)
                self.assertEqual(trace["localTrajectorySummary"][0]["sampleCount"], 1200)
            self.assertEqual(next(s["rowCount"] for s in result["sources"] if "轨迹" in s["label"]), 2400)
            latest = OperationQuestion(question="对比最近3次作业情况", contextCycleId="LIVE-104",
                                       history=[{"question": "作业报告", "answer": "旧记录" * 5000}])
            ask(latest)
            payload = upstream.call_args.args[2]
            self.assertLessEqual(len(payload.encode()), 12000)
            self.assertNotIn("旧记录", payload)
            self.assertEqual([row["cycleId"] for row in json.loads(payload)["cycleComparison"]["cycles"]],
                             ["LIVE-104", "LIVE-103", "LIVE-102"])
            upstream.side_effect = HTTPException(503, "超时")
            fallback = ask(body)
            self.assertIn("增加 10 秒", fallback["answer"]["text"])
            self.assertTrue(fallback["local"])

    def test_previous_cycles_never_fill_missing_history_with_active_cycle(self):
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        result = ask(OperationQuestion(question="分析前两次作业情况"), localOnly=True)
        self.assertIn("只查到 1 次", result["answer"]["text"])
        result = ask(OperationQuestion(question="分析前两次作业情况", contextCycleId="LIVE-101"), localOnly=True)
        self.assertIn("没有查到", result["answer"]["text"])
        result = ask(OperationQuestion(question="分析最近11次作业情况"), localOnly=True)
        self.assertIn("最多对比 10 次", result["answer"]["text"])

    def test_operations_ask_analyzes_all_trajectory_points_for_named_cycle(self):
        cycle = "LIVE-1796446695914-202612051258"
        points_by_stage = {"infeed": 30, "dispense": 220, "inspect": 275}
        stages = [stage for stage, count in points_by_stage.items() for _ in range(count)]
        stamp = round(self.when.timestamp() * 1000)
        with self.archive.database() as db:
            db.executemany("""
                INSERT INTO operation_trace(cycle_id, stage, elapsed, observed_ms, x_um, y_um, z_um, program, line)
                VALUES (?, ?, ?, ?, ?, 0, 0, 'PCB', 42)
            """, [(cycle, stage, index / 20, stamp + index * 50, index * 100) for index, stage in enumerate(stages)])

        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        reply = json.dumps({"title": "轨迹分析", "text": "已核对轨迹点。"})
        body = OperationQuestion(question=f"分析 {cycle} 的作业轨迹", contextStage="infeed", contextCycleId="LIVE-101")

        async def collect(response):
            return [json.loads(event[5:]) async for event in response.body_iterator]

        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.stream_completion", return_value=iter([(reply, "stop")]),
        ) as upstream:
            events = asyncio.run(collect(ask(body, stream=True)))

        system, payload = upstream.call_args.args[1:3]
        trajectory, = json.loads(payload)["localData"]
        self.assertIn("queriedRowCount", system)
        self.assertEqual({row["stage"]: row["sampleCount"] for row in trajectory["localTrajectorySummary"]}, points_by_stage)
        self.assertEqual((trajectory["queriedRowCount"], trajectory["sentPointCount"]), (525, 40))
        self.assertTrue(trajectory["pointsTruncated"])
        self.assertFalse(trajectory["truncated"])
        self.assertEqual({row["stage"] for row in trajectory["rows"]}, set(points_by_stage))
        self.assertEqual({row["line"] for row in trajectory["rows"]}, {42})
        self.assertEqual({r["medianAdjacentIntervalMs"] for r in trajectory["localTrajectorySummary"]}, {50})
        self.assertEqual(events[-1]["result"]["sources"], [
            {"label": "机器人作业轨迹", "rowCount": 525, "truncated": False},
        ])

        scoped = body.model_copy(update={"question": f"分析 {cycle} 的点胶轨迹", "filters": OperationQuery(limit=2)})
        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.request_completion", return_value=(reply, "stop"),
        ) as upstream:
            ask(scoped)
        trajectory, = json.loads(upstream.call_args.args[2])["localData"]
        self.assertEqual((trajectory["queriedRowCount"], trajectory["sentPointCount"], trajectory["truncated"]), (2, 2, True))
        self.assertFalse(trajectory["pointsTruncated"])
        self.assertEqual({row["stage"] for row in trajectory["rows"]}, {"dispense"})

    def test_analyze_trajectory_points_uses_latest_cycle_and_bounds_upstream_points(self):
        cycle = "LIVE-102"
        stamp = round(self.when.timestamp() * 1000) + 10_000
        with self.archive.database() as db:
            db.execute("INSERT INTO operation_cycle_rollup VALUES (?, ?, ?)", (cycle, 60, stamp + 60_000))
            db.executemany("""
                INSERT INTO operation_trace(cycle_id, stage, elapsed, observed_ms, x_um, y_um, z_um)
                VALUES (?, ?, ?, ?, ?, 0, 0)
            """, [(cycle, "dispense" if index < 600 else "inspect", index / 20, stamp + index * 50, 500000 if index == 333 else index)
                  for index in range(1200)])

        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.request_completion", return_value=('{"text":"已核对轨迹点。"}', "stop"),
        ) as upstream:
            ask(OperationQuestion(question="分析轨迹点"))

        trajectory, = json.loads(upstream.call_args.args[2])["localData"]
        self.assertEqual(trajectory["filters"]["cycleId"], cycle)
        self.assertEqual((trajectory["queriedRowCount"], trajectory["sentPointCount"]), (1200, 40))
        self.assertTrue(trajectory["pointsTruncated"])
        self.assertFalse(trajectory["truncated"])
        times = [row["elapsedSeconds"] for row in trajectory["rows"]]
        self.assertEqual(times, sorted(set(times)))
        self.assertEqual((times[0], times[-1]), (0, 59.95))
        self.assertTrue({29.95, 30}.issubset(times))
        self.assertTrue({332 / 20, 333 / 20}.issubset(times))

    def test_system_speech_starts_latest_trajectory_before_ai_and_keeps_prefix_on_timeout(self):
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        body = OperationQuestion(question="分析最近一次的作业轨迹")

        async def collect(upstream):
            response = ask(body, stream=True, audio=False)
            first = json.loads((await anext(response.body_iterator))[5:])
            upstream.assert_not_called()
            self.assertEqual(first["type"], "delta")
            self.assertTrue(first["localOpening"])
            self.assertIn("采样点", first["text"])
            self.assertTrue(first["text"].endswith("。\n"))
            return [first] + [json.loads(event[5:]) async for event in response.body_iterator]

        for timeout in (False, True):
            with patch("server.operation_assistant.read_config", return_value=config), patch(
                "server.operation_assistant.stream_completion",
                side_effect=HTTPException(504, "超时") if timeout else None,
                return_value=iter([('{"text":"请复核点胶段。"}', "stop")]),
            ) as upstream:
                events = asyncio.run(collect(upstream))
            upstream.assert_called_once()
            result = events[-1]["result"]
            text = result["answer"]["text"]
            self.assertEqual(text.count(events[0]["text"]), 1)
            if timeout:
                self.assertTrue(result["local"])
                self.assertIn("超时", result["answer"]["notes"][0])
            else:
                self.assertEqual(text, "".join(event["text"] for event in events[:-1]))

    def test_json_mode_retries_blank_then_parses_data_and_documents(self):
        data = [self.query("duration", stage=["dispense"])]
        answer = {"title": "作业时长", "text": "观测跨度 4 秒。",
                  "facts": [{"label": "采样跨度", "value": "4 s"}], "notes": []}
        settings = AISettings(apiUrl="https://api.deepseek.com", model="test-model")
        with patch("server.operation_assistant.request_completion",
                   side_effect=[("  ", "stop"), (json.dumps(answer), "stop")]) as request:
            self.assertEqual(structured_answer(settings, "点胶耗时", data), {
                **answer, "facts": [{"label": "采样跨度", "value": "4 秒"}],
            })
            first, second = request.call_args_list
        self.assertEqual(first.kwargs["response_format"], {"type": "json_object"})
        self.assertGreater(second.kwargs["max_tokens"], first.kwargs["max_tokens"])
        self.assertNotIn("/operations/", first.args[1])
        self.assertIn("startElapsed", first.args[1])
        sent = json.loads(first.args[2])
        self.assertEqual(sent["question"], "点胶耗时")
        duration_row = sent["localData"][0]["rows"][0]
        self.assertEqual(duration_row["timing"], {"seconds": 4, "source": "采样跨度"})
        self.assertNotIn("firstObservedAt", duration_row)
        self.assertNotIn("lastObservedAt", duration_row)
        self.assertEqual(ai_input(data[0], "开始时间"), data[0])
        with patch("server.operation_assistant.request_completion", return_value=('{"text":3}', "stop")):
            with self.assertRaises(HTTPException) as raised:
                structured_answer(settings, "点胶耗时", data)
        self.assertEqual(raised.exception.status_code, 502)

    def test_json_stream_displays_only_top_level_text_and_complete_fields(self):
        prefix = r'{"facts":[{"label":"text","value":"只在结束后显示"}],"text":"累计\u79'
        self.assertEqual(operation_text_prefix(prefix), "累计")
        self.assertEqual(operation_text_prefix(prefix + 'D2'), "累计秒")
        self.assertEqual(operation_text_prefix(r'{"text":"\uD83D'), "")
        self.assertEqual(operation_text_prefix(r'{"text":"\uD83D\uDE00'), "😀")
        settings = AISettings(apiUrl="https://api.deepseek.com", model="test-model")
        fragments = [
            (prefix, None), ('D2数是 18.4。","title":"作业时长","notes":[]}', None), ("", "stop"),
        ]
        source = {"label": "作业时长", "rowCount": 1, "truncated": False}
        with patch("server.operation_assistant.stream_completion", return_value=iter(fragments)) as request:
            events = stream_operation_answer(settings, "作业时长", [], "", [source], None)
            self.assertEqual(json.loads(next(events)[5:]), {"type": "delta", "text": "累计"})
            self.assertEqual(json.loads(next(events)[5:]), {"type": "delta", "text": "秒数是 18.4。"})
            final = json.loads(next(events)[5:])
            self.assertEqual(final["type"], "complete")
            self.assertEqual(final["result"]["answer"]["title"], "作业时长")
            self.assertEqual(final["result"]["answer"]["facts"][0]["value"], "只在结束后显示")
            self.assertEqual(final["result"]["sources"], [source])
            self.assertEqual(list(events), [])
            self.assertEqual(request.call_args.kwargs["response_format"], {"type": "json_object"})

    def test_structured_reply_filters_addresses_from_stream_and_final_fields(self):
        settings = AISettings(apiUrl="https://api.deepseek.com", model="test-model")
        answer = {
            "text": "I0.0 为 0。https://localhost:8001/api/v1/lines/cell-01/operations/plc",
            "title": "PLC 点位 /api/v1/status",
            "facts": [
                {"label": "Q0.0", "value": "1"},
                {"label": "接口", "value": "/api/v1/plc?address=Q0.0"},
            ],
            "notes": ["当前是历史记录。", "http://localhost:8001/api/v1/status"],
        }
        encoded = json.dumps(answer, ensure_ascii=False)
        split = encoded.index("https") + 4
        fragments = iter([(encoded[:split], None), (encoded[split:], "stop")])
        expected = {"text": "I0.0 为 0。", "title": "PLC 点位",
                    "facts": [{"label": "Q0.0", "value": "1"}], "notes": ["当前是历史记录。"]}
        with patch("server.operation_assistant.stream_completion", return_value=fragments):
            events = [json.loads(event[5:]) for event in stream_operation_answer(settings, "PLC 点位", [], "", [], None)]
        self.assertEqual(events[0], {"type": "delta", "text": expected["text"]})
        self.assertEqual([event["type"] for event in events], ["delta", "complete"])
        self.assertEqual(events[-1]["result"]["answer"], expected)
        with patch("server.operation_assistant.request_completion", return_value=(encoded, "stop")):
            self.assertEqual(structured_answer(settings, "PLC 点位", []), expected)

    def test_generated_operation_formats_split_durations_and_units_in_all_fields(self):
        settings = AISettings(apiUrl="https://api.deepseek.com", model="test-model")
        raw = {
            "text": "累计耗时:04:59:38.76。非现场实拍。采样于北京时间：2026-12-04T20:59:38.76Z。仿真来源的样图结果，胶宽 0.35mm",
            "title": "仿真胶宽（mm）和时间",
            "facts": [{"label": "移速 (mm/s)", "value": "12 mm/s"}, {"label": "I0.0", "value": "1"},
                      {"label": "采样时刻", "value": "中国标准时间 04：59：38（UTC+08:00）"}],
            "notes": ["等待了 76125ms，检测面积 2.5 mm²。", "上一轮用时 3600.5 秒。", "上午08:15补拍。", "非现场实拍。"],
        }
        expected = {
            "text": "累计耗时:4 小时 59 分 38 秒。\n采样于2026年12月5日4点59分38秒。\n图像检测结果，胶宽 0.35 毫米",
            "title": "胶宽（毫米）和时间",
            "facts": [{"label": "移速 (毫米每秒)", "value": "12 毫米每秒"}, {"label": "I0.0", "value": "1"},
                      {"label": "采样时刻", "value": "4点59分38秒"}],
            "notes": ["等待了 1 分 16 秒，检测面积 2.5 平方毫米。", "上一轮用时 1 小时 0 分 0 秒。", "上午8点15分补拍。"],
        }
        encoded = json.dumps(raw, ensure_ascii=False)
        fragments = [(char, None) for char in encoded] + [("", "stop")]
        with patch("server.operation_assistant.stream_completion", return_value=iter(fragments)):
            events = [json.loads(event[5:]) for event in stream_operation_answer(settings, "作业时长", [], "", [], None)]
        self.assertEqual("".join(event["text"] for event in events[:-1]), expected["text"])
        self.assertEqual(events[-1]["result"]["answer"], expected)
        speech = Mock()
        speech.finish.return_value = {}
        with patch("server.operation_assistant.stream_completion", return_value=iter(fragments)):
            list(stream_operation_answer(settings, "作业时长", [], "", [], None, speech=speech))
        for call in speech.offer.call_args_list:
            self.assertTrue(expected["text"].startswith(call.args[0]))
        speech.finish.assert_called_once_with(expected["text"])

    def test_truncated_stream_preserves_preview_as_incomplete_analysis(self):
        settings = AISettings(apiUrl="https://api.deepseek.com", model="test-model")
        with patch("server.operation_assistant.stream_completion",
                   return_value=iter([('{"text":"部分正文', None), ("", "length")])) as request:
            events = stream_operation_answer(settings, "作业时长", [], "", [], None)
            self.assertEqual(json.loads(next(events)[5:])["text"], "部分正文")
            final = json.loads(next(events)[5:])
            self.assertEqual(final["type"], "complete")
            self.assertEqual(final["result"]["answer"]["title"], "作业分析（未完成）")
            self.assertEqual(final["result"]["answer"]["text"], "部分正文")
            self.assertEqual(final["result"]["answer"]["notes"], ["AI 回复达到输出上限。"])
            self.assertEqual(list(events), [])
            request.assert_called_once()

    def test_operation_route_retains_streamed_analysis_when_upstream_fails(self):
        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        question = OperationQuestion(question="分析 LIVE-101 的作业轨迹和程序，告诉我怎么优化")

        async def collect(response):
            return [json.loads(event[5:]) async for event in response.body_iterator]

        text = "建议先复核点胶段的停留和 RAPID 行号。"
        long_text = text * 38 + "完成复核后，再比较两轮作业。"
        formatted = long_text.replace("RAPID", "机器人程序").replace("。", "。\n", 3)
        complete = json.dumps({"text": text, "title": "轨迹分析"}, ensure_ascii=False)
        complete_long = json.dumps({"text": long_text, "title": "轨迹分析"}, ensure_ascii=False)
        cases = (
            (complete, "stop", "轨迹分析", text.replace("RAPID", "机器人程序"), []),
            (complete_long, "stop", "轨迹分析", formatted, []),
            (complete_long[:-1] + ',"facts":[', "length", "作业分析", formatted, ["附加明细未完整返回，已保留分析正文。"]),
            ('{"text":"' + long_text, None, "作业分析（未完成）", formatted, ["AI 接口响应超时，请稍后重试。"]),
        )
        for content, finish, title, expected_text, notes in cases:
            with self.subTest(title=title, finish=finish):
                def stream(*args, **kwargs):
                    yield content, finish
                    raise HTTPException(504, "AI 接口响应超时，请稍后重试。")

                with patch("server.operation_assistant.read_config", return_value=config), patch(
                    "server.operation_assistant.stream_completion", side_effect=stream,
                ) as upstream:
                    events = asyncio.run(collect(ask(question, stream=True)))
                final = events[-1]["result"]
                self.assertNotIn("local", final)
                self.assertEqual(final["answer"]["title"], title)
                self.assertEqual(final["answer"]["text"], expected_text)
                self.assertEqual(final["answer"]["notes"], notes)
                self.assertEqual("".join(event["text"] for event in events[:-1]), final["answer"]["text"])
                upstream.assert_called_once()

        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.operation_assistant.stream_completion", side_effect=HTTPException(504, "AI 接口响应超时，请稍后重试。"),
        ):
            events = asyncio.run(collect(ask(question, stream=True)))
        self.assertEqual(len(events), 1)
        final = events[0]["result"]
        self.assertTrue(final["local"])
        self.assertEqual(final["answer"]["notes"][0], "AI 分析未完成。AI 接口响应超时，请稍后重试。")

    def test_long_analysis_survives_a_follow_up_question(self):
        text = "先查轨迹点。\n再查程序行。" * 80 + "\n优化后复核拍照位。"
        original = "分析 LIVE-101 的作业轨迹和程序，告诉我怎么优化"
        question = OperationQuestion(question="那拍照工序呢？", history=[{"question": original, "answer": text}])
        settings = AISettings(apiUrl="https://api.deepseek.com", model="test-model")
        answer = {"title": "拍照工序分析", "text": text, "facts": [], "notes": []}
        with patch("server.operation_assistant.request_completion", return_value=(json.dumps(answer), "stop")) as upstream:
            result = structured_answer(settings, question.question, [], history=question.history)

        self.assertEqual(result, {**answer, "text": text.replace("程序行。先", "程序行。\n先", 3)})
        self.assertEqual(json.loads(upstream.call_args.args[2])["history"], [{"question": original, "answer": text}])

    def test_generated_record_reply_omits_ids_from_all_fields_and_streamed_speech(self):
        settings = AISettings(apiUrl="https://api.deepseek.com", model="test-model")
        question = "本机生成记录"
        self.assertIn("duration", requested_data(OperationQuestion(question=question))[0])
        job = "JOB-1796446079999-202612051247"
        custom_id = "SHIFT-A23"
        data = [{"resource": "duration", "filters": {"cycleId": custom_id}, "rows": []}]
        raw_answer = {
            "text": f"{job}已完成，{custom_id}耗时 18.4 秒。",
            "title": f"{job}记录",
            "facts": [{"label": custom_id, "value": job}],
            "notes": [f"已核对 {job}。"],
        }
        expected = {
            "text": "该作业已完成，该作业耗时 18 秒。",
            "title": "该作业记录",
            "facts": [{"label": "该作业", "value": "该作业"}],
            "notes": ["已核对 该作业。"],
        }
        encoded = json.dumps(raw_answer, ensure_ascii=False)
        with patch("server.operation_assistant.request_completion", return_value=(encoded, "stop")):
            self.assertEqual(structured_answer(settings, question, data), expected)
        fragments = [(char, None) for char in encoded] + [("", "stop")]
        with patch("server.operation_assistant.stream_completion", return_value=iter(fragments)):
            events = [json.loads(event[5:]) for event in stream_operation_answer(settings, question, data, "", [], None)]
        self.assertEqual("".join(event["text"] for event in events[:-1]), expected["text"])
        self.assertEqual(events[-1]["result"]["answer"], expected)

        speech = Mock()
        speech.finish.return_value = {}
        with patch("server.operation_assistant.stream_completion", return_value=iter(fragments)):
            list(stream_operation_answer(settings, question, data, "", [], None, speech=speech))
        for call in speech.offer.call_args_list:
            self.assertTrue(expected["text"].startswith(call.args[0]))
        speech.finish.assert_called_once_with(expected["text"])

        with patch("server.speech_replies.stream_completion",
                   return_value=iter([("最近一次 J", None), (job[1:], None), ("已完成。", "stop")])):
            events = [json.loads(event[5:]) for event in stream_plain_answer(settings, question, "", None)]
        self.assertEqual("".join(event["text"] for event in events[:-1]), "最近一次 该作业已完成。")
        self.assertEqual(events[-1]["result"]["answer"]["text"], "最近一次 该作业已完成。")

    def test_technical_names_are_hidden_before_streaming_text_or_speech(self):
        settings = AISettings(apiUrl="https://api.deepseek.com", model="test-model")
        text = ("程序 MainModule/main 第 114 行，变量 go_shuchu 为 4。"
                "检查 gi_shuru 和 M10.7，胶宽 0.35mm，判定 NG。"
                "记录编号：123456789123，ID 为 550e8400-e29b-41d4-a716-446655440000。")
        raw = {"text": text, "title": "T_ROB1 程序分析",
               "facts": [{"label": "sampleCount", "value": "2029"}, {"label": "cycleId", "value": "123456789123"}],
               "notes": ["复核 bStartDispensing 和 tool_data_01。"]}
        encoded = json.dumps(raw, ensure_ascii=False)
        fragments = [(char, None) for char in encoded] + [("", "stop")]
        with patch("server.operation_assistant.stream_completion", return_value=iter(fragments)):
            events = [json.loads(event[5:]) for event in stream_operation_answer(settings, "程序分析", [], "", [], None)]
        answer = events[-1]["result"]["answer"]
        self.assertEqual("".join(event["text"] for event in events[:-1]), answer["text"])
        self.assertNotRegex(str(answer), "T_ROB|Main|main|go_|gi_|sampleCount|cycleId|bStart|tool_|123456789|550e8400")
        self.assertEqual(answer["facts"], [{"label": "采样点数", "value": "2029"}])
        for word in ("第 114 行", "机器人状态信号", "输入信号", "M10.7", "0.35 毫米", "NG"):
            self.assertIn(word, answer["text"])
        speech = Mock()
        speech.finish.return_value = {}
        with patch("server.operation_assistant.stream_completion", return_value=iter(fragments)):
            list(stream_operation_answer(settings, "程序分析", [], "", [], None, speech=speech))
        for call in speech.offer.call_args_list:
            self.assertTrue(answer["text"].startswith(call.args[0]), call.args[0])
        speech.finish.assert_called_once_with(answer["text"])
        with patch("server.speech_replies.stream_completion", return_value=iter([(char, None) for char in text])):
            plain = [json.loads(event[5:]) for event in stream_plain_answer(settings, "程序分析", "", None)]
        self.assertEqual("".join(event["text"] for event in plain[:-1]), answer["text"].replace("\n", ""))
        self.assertEqual(plain[-1]["result"]["answer"]["text"], answer["text"].replace("\n", ""))

    def test_combined_reply_retries_hidden_preview_and_preserves_text_when_audio_fails(self):
        settings = AISettings(apiUrl="https://api.deepseek.com", model="test-model")
        truncated = iter([('{"text":"未完成的正文', "length")])
        valid = iter([('{"text":"记录完整。","title":"作业时长","facts":[],"notes":[]}', "stop")])
        with (patch("server.operation_assistant.stream_completion", side_effect=[truncated, valid]) as request,
              patch("server.reply_audio.generate_wav", side_effect=HTTPException(503, "合成失败"))):
            speech = ReplyAudio("3", 1)
            events = list(stream_operation_answer(settings, "作业时长", [], "", [], None, speech=speech))
        self.assertEqual(request.call_count, 2)
        self.assertEqual(len(events), 1)
        final = json.loads(events[0][5:])
        self.assertEqual(final["type"], "complete")
        self.assertEqual(final["result"]["answer"]["text"], "记录完整。")
        self.assertEqual(final["result"]["audioError"], "合成失败")

    def test_recency_and_report_phrases_resolve_operation_cycles(self):
        # Add a second, newer cycle LIVE-102 so we can verify latest vs previous vs second-last resolution.
        later = self.when + timedelta(minutes=5)
        plc2 = self.plc.model_copy(update={"cycleId": "LIVE-102", "stage": "dispense", "elapsed": 12})
        self.archive.record("plc", plc2, plc2, 12, round(later.timestamp() * 1000))
        self.archive.record("abb", plc2, self.abb, 12, round(later.timestamp() * 1000))

        ask = assistant_router(self.archive, self.workcell).routes[0].endpoint

        for phrase in (
            "汇报上一次的作业情况",
            "汇报最近一次作业",
            "查一下最新的作业数据",
            "说说上次的作业情况",
            "上一次作业怎么样",
            "播报最新作业报告",
            "刚才那次点胶情况",
        ):
            with self.subTest(phrase=phrase):
                resources, query = requested_data(OperationQuestion(question=phrase, contextStage="gantry"))
                self.assertTrue(resources)
                self.assertIn("duration", resources)
                self.assertIn("quality", resources)
                self.assertIsNone(query.cycleId)
                if "点胶" not in phrase:
                    self.assertEqual(query.stage, [])

        # Idle (no active cycle): "上一次" and "最新" both report LIVE-102 (most recent archived cycle).
        idle_prev = ask(OperationQuestion(question="汇报上一次的作业情况"), localOnly=True)
        self.assertIn("LIVE-102", idle_prev["answer"]["text"])
        self.assertTrue(idle_prev["sources"])

        # While LIVE-102 is active: "上一次" steps back to LIVE-101, while "最新" stays on LIVE-102.
        active_prev = ask(OperationQuestion(question="汇报上一次的作业情况", contextCycleId="LIVE-102"), localOnly=True)
        self.assertIn("LIVE-101", active_prev["answer"]["text"])
        active_latest = ask(OperationQuestion(question="汇报最新的作业情况", contextCycleId="LIVE-102"), localOnly=True)
        self.assertIn("LIVE-102", active_latest["answer"]["text"])

        # "上上次" / "倒数第二次" resolves to the second-most-recent cycle (LIVE-101).
        second_prev = ask(OperationQuestion(question="汇报上上次的作业情况"), localOnly=True)
        self.assertIn("LIVE-101", second_prev["answer"]["text"])

        # Non-workcell recency questions must still stay plain chat without querying the workcell DB.
        for plain in ("最近有什么新闻", "上次聊的电影叫什么", "最新天气怎么样"):
            with self.subTest(plain=plain):
                resources, query = requested_data(OperationQuestion(question=plain))
                self.assertEqual(resources, [])
                self.assertIsNone(query)

        # Misrecognized/typo operation queries (e.g. "作页情况", "国际点云", "交路只检") are corrected and resolved.
        typo_res = ask(OperationQuestion(question="汇报上一次的国际点云和交路只检作页情况"), localOnly=True)
        self.assertIn("LIVE-102", typo_res["answer"]["text"])
        self.assertTrue(typo_res["sources"])
