from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException

from server.reply_audio import ReplyAudio
from server.operation import AbbObservation, PlcObservation, Workcell, start_signal
from server.operation_archive import OperationArchive
from server.operation_assistant import (
    OperationQuestion, ai_input, assistant_router, operation_text_prefix, requested_data, stream_operation_answer,
    structured_answer,
)
from server.operation_queries import OperationQuery, read_operation, source_summary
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
                                  io={"I0.0": False, "Q0.0": True}, elapsed=0)
        self.abb = AbbObservation(running=True, program="Main", line=57, statement="MoveL p1;",
                                  joints=[1, 2, 3, 4, 5, 6], tcpM=[0.1, 0.8, 0.3])
        for offset, stage in [(0, "infeed"), (2, "infeed"), (3, "dispense"), (7, "dispense")]:
            plc = self.plc.model_copy(update={"stage": stage, "elapsed": offset})
            stamp = round((self.when + timedelta(seconds=offset)).timestamp() * 1000)
            self.archive.record("plc", plc, plc, offset, stamp)
            self.archive.record("abb", plc, self.abb, offset, stamp)

    def query(self, resource, **scope):
        return read_operation(self.archive, self.workcell, resource, OperationQuery(**scope))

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

    def test_duration_program_and_plc_use_real_reported_fields(self):
        durations = {row["stage"]: row for row in self.query("duration")["rows"]}
        self.assertEqual(durations["dispense"]["observedSpanSeconds"], 4)
        self.assertEqual(durations["infeed"]["maxObservedCycleElapsedSeconds"], 7)
        self.assertEqual(durations["dispense"]["sampleCount"], 2)
        self.assertEqual(self.query("program", limit=1)["rows"][0]["line"], 57)
        self.assertEqual(self.query("plc", address="Q00.0", limit=1)["rows"][0]["io"], {"Q0.0": True})
        self.assertEqual(self.query("robot", limit=1)["rows"][0]["joints"], [1, 2, 3, 4, 5, 6])
        self.assertEqual(self.query("program", cycleId="LIVE-NOTFOUND")["rows"], [])

    def test_workcell_records_without_a_websocket_and_requires_a_fresh_plc_context(self):
        test_path = self.archive.path.parent / "incoming.sqlite3"
        archive = OperationArchive(test_path)
        self.addCleanup(archive.close)
        workcell = Workcell(self.archive.path.parent / "other.json", archive)
        with patch("server.operation.time.monotonic", return_value=100) as monotonic:
            robot = self.abb.model_copy(update={"opMode": "AUTO"})
            workcell.observe("abb", robot)
            workcell.observe("plc", self.plc.model_copy(update={"io": {**self.plc.io, start_signal: 0}}))
            workcell.observe("abb", robot)
            self.assertEqual(read_operation(archive, workcell, "trajectory", OperationQuery())["rows"], [])
            workcell.observe("plc", self.plc.model_copy(update={"io": {**self.plc.io, start_signal: 1}}))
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
            self.assertEqual(rows[0]["status"], "review")
            self.assertNotIn("image", rows[0])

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
        self.assertEqual(resources["quality"]["localQualitySummary"]["captureStatusCounts"], {"review": 1})
        self.assertEqual(resources["quality"]["localQualitySummary"]["findingCounts"],
                         [{"key": "width", "level": "attention", "count": 1}])
        self.assertNotIn("not sent", upstream.call_args.args[2])
        trajectory = resources["trajectory"]["localTrajectorySummary"][0]
        self.assertEqual((trajectory["stage"], trajectory["sampleCount"], trajectory["excludedPairs"]), ("dispense", 2, 1))
        self.assertIsNone(trajectory["sumAdjacentDistanceM"])
        self.assertEqual(prompt["localWorkpieceCoverage"]["sampledCoverage"][0]["rowsBySource"]["quality"], 1)

    def test_json_mode_retries_blank_then_parses_data_and_documents(self):
        data = [self.query("duration", stage=["dispense"])]
        answer = {"title": "作业时长", "text": "观测跨度 4 秒。",
                  "facts": [{"label": "采样跨度", "value": "4 s"}], "notes": []}
        settings = AISettings(apiUrl="https://api.deepseek.com", model="test-model")
        with patch("server.operation_assistant.request_completion",
                   side_effect=[("  ", "stop"), (json.dumps(answer), "stop")]) as request:
            self.assertEqual(structured_answer(settings, "点胶耗时", data), answer)
            first, second = request.call_args_list
        self.assertEqual(first.kwargs["response_format"], {"type": "json_object"})
        self.assertGreater(second.kwargs["max_tokens"], first.kwargs["max_tokens"])
        self.assertNotIn("/operations/", first.args[1])
        self.assertIn("startElapsed", first.args[1])
        sent = json.loads(first.args[2])
        self.assertEqual(sent["question"], "点胶耗时")
        duration_row = sent["localData"][0]["rows"][0]
        self.assertEqual(duration_row["observedSpanSeconds"], 4)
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

    def test_truncated_stream_cannot_complete_a_partial_answer(self):
        settings = AISettings(apiUrl="https://api.deepseek.com", model="test-model")
        with patch("server.operation_assistant.stream_completion",
                   return_value=iter([('{"text":"部分正文', None), ("", "length")])) as request:
            events = stream_operation_answer(settings, "作业时长", [], "", [], None)
            self.assertEqual(json.loads(next(events)[5:])["text"], "部分正文")
            with self.assertRaises(HTTPException):
                next(events)
            request.assert_called_once()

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
