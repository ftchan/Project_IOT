from contextlib import closing
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from unittest import TestCase
from uuid import uuid4

from fastapi import Response

from server.assistant_history import CreateConversation, SavedTurn, history_router
from server.operation_archive import OperationArchive


class AssistantHistoryTest(TestCase):
    def test_completed_turn_survives_reopening_database_and_late_pending_write(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "operations.sqlite3"
            routes = history_router(OperationArchive(path)).routes
            first, second = uuid4(), uuid4()
            pending = SavedTurn(sentAt=1000, source="text", text="采样时间")
            complete = SavedTurn.model_validate({
                **pending.model_dump(), "reply": {
                    "title": "结果", "text": "最近一次采样已记录。",
                    "facts": [{"label": "采样时间", "value": "2026-11-25T12:09:06.302+00:00"}],
                    "speech": {"text": "最近一次采样已记录。", "systemRate": 1.5},
                    "ai": {"structured": True, "usage": {"promptTokens": 260, "completionTokens": 42, "totalTokens": 302}},
                },
            })
            save = routes[1].endpoint
            save(first, complete)
            save(first, pending)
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
