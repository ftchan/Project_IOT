from contextlib import closing
from pathlib import Path
import os
import sqlite3
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from uuid import NAMESPACE_URL, uuid4, uuid5

from fastapi import BackgroundTasks, HTTPException, Response

from server.assistant_history import CreateConversation, HistoryTurn, SavedTurn, history_router
from server.operation_archive import OperationArchive
from server.vision_api import save_camera_capture, simulated_capture


class AssistantHistoryTest(TestCase):
    def test_inspection_images_are_archived_and_deleted_with_only_their_conversation(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {"IOT_VISION_DB": str(Path(directory) / "vision.db")}):
            archive = OperationArchive(Path(directory) / "operations.db")
            routes = history_router(archive).routes
            get_history, save, list_conversations, _, remove, photo = [route.endpoint for route in routes]
            target, kept = uuid4(), uuid4()
            live_capture = save_camera_capture(simulated_capture("ng").image)
            raw = live_capture["captures"][0]
            sample_cases = [
                ({"id": str(uuid4()), "source": "simulation", "preset": "ng", "analysisSource": "local"}, "ng", target),
                ({"id": str(uuid4()), "source": "simulation", "preset": "ok"}, "ok", kept),
                ({"id": live_capture["id"], "source": "live", "analysisSource": "deepseek"}, raw["status"], target),
            ]
            conversations = {target: [], kept: []}
            for index, (reference, expected, conversation) in enumerate(sample_cases):
                turn_id = uuid5(NAMESPACE_URL, f'pcba-inspection/{reference["id"]}')
                body = SavedTurn(conversationId=conversation, sentAt=index + 1000, source="inspection",
                                 text=f"PCB-{index}", reply={"text": "质检播报", "title": "拍照质检"},
                                 inspectionRef=reference)
                save(turn_id, body)
                turn = get_history(Response(), conversation)[-1]
                self.assertEqual(turn["reply"]["text"], "质检播报")
                self.assertEqual(HistoryTurn.model_validate(turn).model_dump(exclude_none=True)["inspectionRef"], reference)
                inspection = turn["inspection"]
                self.assertNotIn("inspectionRef", inspection)
                self.assertEqual(inspection["result"], expected)
                self.assertTrue(inspection["checks"])
                urls = [inspection[key] for key in ("imageUrl", "annotationUrl", "detailUrl") if key in inspection]
                kinds = [url.rsplit("/", 1)[-1] for url in urls]
                for kind in kinds:
                    response = photo(turn_id, kind)
                    self.assertTrue(response.headers["content-type"].startswith("image/"))
                    self.assertGreater(len(response.body), 1000)
                conversations[conversation].append((turn_id, body, kinds))

            remove(target)
            self.assertEqual(get_history(Response(), target), [])
            self.assertEqual([item["id"] for item in list_conversations(Response())], [str(kept)])
            for turn_id, body, kinds in conversations[target]:
                for kind in kinds:
                    with self.assertRaises(HTTPException) as error:
                        photo(turn_id, kind)
                    self.assertEqual(error.exception.status_code, 404)
                for conversation in (target, kept):
                    with self.assertRaises(HTTPException) as error:
                        save(turn_id, body.model_copy(update={"conversationId": conversation}))
                    self.assertEqual(error.exception.status_code, 410)
            self.assertEqual(photo(conversations[kept][0][0], "original").status_code, 200)
            with archive.database() as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM assistant_inspection_evidence").fetchone()[0], 1)
            with closing(sqlite3.connect(os.environ["IOT_VISION_DB"])) as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM captures").fetchone()[0], 1)

    def test_legacy_inspection_photo_stays_available_without_guessing_an_event_id(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "operations.sqlite3"
            archive = OperationArchive(path)
            turn_id = uuid5(NAMESPACE_URL, "pcba-inspection/VIS-original")
            history_router(archive).routes[1].endpoint(
                turn_id, SavedTurn(sentAt=1000, source="inspection", text="PCB-1", reply={"text": "质检合格。"}))
            with archive.database() as db:
                db.execute("""
                    INSERT INTO assistant_inspection_evidence(turn_id, metadata, original, annotated)
                    VALUES (?, ?, ?, ?)
                """, (str(turn_id), '{"source":"live","result":"ok"}', b"original", b"annotated"))
            routes = history_router(OperationArchive(path)).routes
            turn, = routes[0].endpoint(Response())
            self.assertNotIn("inspectionRef", HistoryTurn.model_validate(turn).model_dump(exclude_none=True))
            self.assertTrue(turn["inspection"]["imageUrl"].endswith(f"/{turn_id}/evidence/original"))
            self.assertEqual(routes[-1].endpoint(turn_id, "original").body, b"original")

    def test_completed_turn_survives_reopening_database_and_late_pending_write(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "operations.sqlite3"
            routes = history_router(OperationArchive(path)).routes
            first, second = uuid4(), uuid4()
            pending = SavedTurn(sentAt=1000, source="text", text="采样时间")
            analysis = "最近一次采样已记录。\n" * 500 + "请复核最后几个采样点。"
            complete = SavedTurn.model_validate({
                **pending.model_dump(), "reply": {
                    "title": "结果", "text": analysis,
                    "facts": [{"label": "采样时间", "value": "2026-11-25T12:09:06.302+00:00"}],
                    "speech": {"text": analysis, "systemRate": 1.5},
                    "ai": {"structured": True, "usage": {"promptTokens": 260, "completionTokens": 42, "totalTokens": 302}},
                },
            })
            save = routes[1].endpoint
            background = BackgroundTasks()
            save(first, pending, background)
            save(first, complete, background)
            save(first, complete, background)
            save(first, pending, background)
            self.assertEqual([task.args[0] for task in background.tasks], [
                {"control": "history"}, {"control": "history", "replyId": str(first)},
            ])
            save(second, SavedTurn(sentAt=2000, source="voice", text="另一个问题"))

            response = Response()
            restored = history_router(OperationArchive(path)).routes[0].endpoint(response)
            self.assertEqual(response.headers["Cache-Control"], "no-store")
            self.assertEqual([turn["id"] for turn in restored], [str(first), str(second)])
            self.assertEqual(restored[0]["reply"], complete.reply.model_dump(exclude_none=True))
            self.assertIsNone(restored[1]["reply"])

    def test_new_conversation_preserves_prior_history_and_lists_conversations(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "operations.sqlite3"
            routes = history_router(OperationArchive(path)).routes
            get_history = routes[0].endpoint
            save_turn = routes[1].endpoint
            list_conversations = routes[2].endpoint
            create_conversation = routes[3].endpoint

            conv_a = uuid4()
            conv_b = uuid4()
            turn_a1, turn_a2, turn_b1 = uuid4(), uuid4(), uuid4()

            save_turn(turn_a1, SavedTurn(conversationId=conv_a, sentAt=1000, source="text", text="第一段对话：查询良率"))
            save_turn(turn_a2, SavedTurn(conversationId=conv_a, sentAt=1500, source="text", text="查看最近不合格原因"))
            created = create_conversation(CreateConversation(id=conv_b, title=""))
            self.assertEqual(created["id"], str(conv_b))
            save_turn(turn_b1, SavedTurn(conversationId=conv_b, sentAt=3000, source="text", text="第二段对话：分析轨迹偏差"))

            response = Response()
            conversations = list_conversations(response)
            self.assertEqual(response.headers["Cache-Control"], "no-store")
            self.assertEqual([item["id"] for item in conversations], [str(conv_b), str(conv_a)])
            self.assertEqual(conversations[0]["turnCount"], 1)
            self.assertEqual(conversations[0]["title"], "第二段对话：分析轨迹偏差")
            self.assertEqual(conversations[1]["turnCount"], 2)
            self.assertEqual(conversations[1]["title"], "第一段对话：查询良率")

            turns_a = get_history(Response(), conversationId=conv_a)
            turns_b = get_history(Response(), conversationId=conv_b)
            self.assertEqual([t["id"] for t in turns_a], [str(turn_a1), str(turn_a2)])
            self.assertEqual([t["id"] for t in turns_b], [str(turn_b1)])

    def test_legacy_database_without_conversation_id_migrates_cleanly(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "legacy.sqlite3"
            legacy_turn = str(uuid4())
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("""
                    CREATE TABLE assistant_turns (
                        id INTEGER PRIMARY KEY,
                        turn_id TEXT NOT NULL UNIQUE,
                        sent_ms INTEGER NOT NULL,
                        source TEXT NOT NULL,
                        question TEXT NOT NULL,
                        reply TEXT
                    )
                """)
                db.execute("""
                    INSERT INTO assistant_turns(turn_id, sent_ms, source, question, reply)
                    VALUES (?, ?, ?, ?, ?)
                """, (legacy_turn, 5000, "text", "旧版历史提问", None))

            routes = history_router(OperationArchive(path)).routes
            conversations = routes[2].endpoint(Response())
            self.assertEqual(len(conversations), 1)
            self.assertEqual(conversations[0]["title"], "旧版历史提问")
            self.assertEqual(conversations[0]["turnCount"], 1)

            turns = routes[0].endpoint(Response(), conversationId=conversations[0]["id"])
            self.assertEqual([t["id"] for t in turns], [legacy_turn])
