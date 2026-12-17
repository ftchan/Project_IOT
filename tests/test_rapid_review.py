import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from fastapi import HTTPException

from server import rapid_review
from server.abb_collector import AbbCollectorManager, AbbCollectorUpdate, RwsPollingCache, fetch_rapid_module
from server.operation import AbbProgramSource, Workcell, PlcObservation, AbbObservation
from server.operation_archive import OperationArchive
from server.operation_assistant import assistant_router, OperationQuestion
from server.speech import spoken_command
from server.speech_replies import Configuration, AISettings
from tests.test_abb_collector import mock_abb_rws

QUESTION = "分析机器人的所有程序，告诉我是否有优化空间？"
ANSWER = json.dumps(dict(title="评审", text="核查 Main 第 2 行。", facts=[], notes=[]), ensure_ascii=False)


class RapidReviewTest(TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.archive = OperationArchive(root / "test.sqlite3")
        self.cell = Workcell(root / "mode.json", self.archive)
        self.collector = AbbCollectorManager(self.cell, root / "collector.json")
        self.source = AbbProgramSource(module="Main", revision="v1", lines=["MODULE Main", "  ! note", "ENDMODULE"])
        self.ask = assistant_router(self.archive, self.cell, self.collector).routes[0].endpoint
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test-model"))
        self.enterContext(patch("server.operation_assistant.read_config", return_value=config))

    def test_review_intent(self):
        for text in (QUESTION, "分析机器人程序", "评审 RAPID 源码", "结合最近两次作业分析机器人程序"):
            self.assertTrue(rapid_review.wants_review(text))
            self.assertIsNone(spoken_command({}, text))
        for text in ("分析作业轨迹和程序", "分析机器人程序执行记录", "机器人程序走到第几行了",
                     "查看机器人程序", "不要分析机器人程序", "分析PLC程序", "分析RAPID行号"):
            self.assertFalse(rapid_review.wants_review(text))

    def test_live_only_complete_sources(self):
        requests = []
        mode = ["AUTO"]
        with mock_abb_rws(requests=requests, mode=mode, modules=["MainModule", "Other"]) as url, patch.object(
            self.collector, "_active", return_value=True
        ):
            manager = self.collector
            manager.config = manager.config.model_copy(update={"url": url})
            manager.connected = True
            manager._last_result = {"opMode": "AUTO"}
            cache = RwsPollingCache()
            manager._review_session = (manager.config, self.cell.live_access_token(), cache)
            sources, missing = manager.review_sources()
            self.assertEqual(missing, ["Other"])
            self.assertEqual(sources[0].lines[-1], "ENDMODULE")
            self.assertFalse(any("fileservice" in path for path in requests))
            requests.clear()
            mode[0] = "MANR"
            with self.assertRaises(HTTPException):
                manager.review_sources()
            self.assertEqual(requests, ["/rw/panel/opmode"])
            cache.denied["source"] = "403"
            with self.assertRaises(HTTPException):
                manager.review_sources()
            self.assertEqual(len(requests), 1)

    def test_manual_review_uses_fresh_modules_and_checks_edits_before_sending(self):
        source = ["MODULE MainModule\nPROC main()\n! original\nENDPROC\nENDMODULE"]
        with mock_abb_rws(mode="MANR", modules=["MainModule"], source=source) as url, patch(
            "server.operation_assistant.request_completion", return_value=(ANSWER, "stop")
        ) as send:
            self.addCleanup(self.collector.stop)
            self.collector.update(AbbCollectorUpdate(url=url, user="", password=""))
            self.assertEqual(self.collector.test()["programLines"], 5)
            source[0] = source[0].replace("original", "edited")
            self.ask(OperationQuestion(question=QUESTION))
            send.assert_called_once()
            self.assertEqual(json.loads(send.call_args.args[2])["source"][0]["lines"][2], "3|! edited")
            send.reset_mock()

            def edit_after_read(*args, **kwargs):
                result = fetch_rapid_module(*args, **kwargs)
                source[0] = source[0].replace("edited", "new")
                return result

            with patch("server.abb_collector.fetch_rapid_module", side_effect=edit_after_read):
                result = self.ask(OperationQuestion(question=QUESTION))
            self.assertIn("源码已变化", result["answer"]["text"])
            send.assert_not_called()
            self.collector.stop()

    def test_only_stable_modes_can_read_programs(self):
        mode = ["MANF"]
        with mock_abb_rws(mode=mode, modules=["MainModule"]) as url, patch.object(self.collector, "_active", return_value=True):
            m = self.collector
            m.config = m.config.model_copy(update={"url": url})
            m.connected = True
            m._review_session = (m.config, self.cell.live_access_token(), RwsPollingCache())
            for name in ("MANF", "MANUAL", "AUTO_CH", "MANF_CH", "INIT", ""):
                mode[0] = name
                m._last_result = {"opMode": name}
                if name in ("MANF", "MANUAL"):
                    self.assertEqual(len(m.review_sources()[0]), 1)
                else:
                    with self.assertRaises(HTTPException):
                        m.review_sources()

    def test_no_source_or_local(self):
        with patch("server.operation_assistant.request_completion") as send:
            result = self.ask(OperationQuestion(question=QUESTION))
            self.assertIn("未连接", result["answer"]["text"])
            with patch.object(self.collector, "review_sources") as read:
                self.ask(OperationQuestion(question=QUESTION), localOnly=True)
                read.assert_not_called()
            send.assert_not_called()

    def test_all_samples_and_revisions(self):
        for i in range(32):
            plc = PlcObservation(running=True, io={"I0.0": True}, cycleId="LIVE-1" if i < 24 else "LIVE-2", stage="dispense", elapsed=i)
            abb = AbbObservation(running=True, task="T_ROB1", module="Main", program="Main/main",
                                 line=2, programRevision=("v1" if i < 20 else ("old" if i < 24 else None)),
                                 joints=[0]*6, tcpM=[0]*3)
            self.archive.record("abb", plc, abb, i, 1000000 + i * 1000)
        other = self.source.model_copy(update=dict(module="Other", lines=["MODULE Other", "", "ENDMODULE"]))
        with patch.object(self.collector, "review_sources", return_value=([self.source, other], ["Missing"])), patch(
            "server.operation_assistant.request_completion", return_value=(ANSWER, "stop")
        ) as send:
            result = self.ask(OperationQuestion(question=QUESTION))
            payload = json.loads(send.call_args.args[2])
            self.assertEqual([[line.split("|", 1)[1] for line in s["lines"]] for s in payload["source"]],
                             [self.source.lines, other.lines])
            self.assertEqual([j["samples"] for j in payload["history"]], [8, 24])
            self.assertEqual(payload["history"][0]["versions"], {"版本未知": 8})
            self.assertEqual(payload["history"][1]["versions"], {"版本一致": 20, "版本不同": 4})
            self.assertIn("1 个模块未完整读取", result["answer"]["notes"][0])
            self.assertNotRegex(str(result["answer"]), "T_ROB1|Missing|Main")
            self.assertIn("第 2 行", result["answer"]["text"])
            self.assertNotIn("! note", str(result))

    def test_stream_and_chunk_coverage(self):
        self.source.lines[1:2] = ["! " + str(i) * 30 for i in range(850)]
        with patch.object(self.collector, "review_sources", return_value=([self.source], [])), patch(
            "server.operation_assistant.request_completion", return_value=("分段评审", "stop")
        ) as send, patch("server.operation_assistant.stream_completion", return_value=[(ANSWER, "stop")]) as stream:
            response = self.ask(OperationQuestion(question=QUESTION), stream=True)
            async def collect():
                return [json.loads(event[6:]) async for event in response.body_iterator]
            result = asyncio.run(collect())[-1]["result"]
            self.assertIn("852 行", result["answer"]["notes"][0])
            blocks = [json.loads(call.args[2])["source"][0] for call in send.call_args_list]
            self.assertGreater(len(blocks), 1)
            self.assertEqual([line for block in blocks for line in block["lines"]],
                             [f"{i}|{line}" for i, line in enumerate(self.source.lines, 1)])
            self.assertEqual(blocks[1]["firstLine"], len(blocks[0]["lines"]) + 1)
            self.assertEqual(json.loads(stream.call_args.args[2])["reviews"], ["分段评审"] * len(blocks))

    def test_truncated_source_is_never_reviewed(self):
        self.source.lines[-1] = "! ENDMODULE"
        self.cell.set_abb_program(self.source)
        with self.assertRaises(HTTPException):
            rapid_review.source_data(None, self.cell)
