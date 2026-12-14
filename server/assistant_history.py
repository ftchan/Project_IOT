"""Store the local workstation's assistant conversations in SQLite."""

import json
from sqlite3 import Error as DatabaseError
import time
from typing import Annotated, Literal
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat

from .assistant_link import notify_viewers, require_assistant
from .operation import PROCESS
from .operation_assistant import Fact
from .speech_reply_config import SpeechSpeed
from .vision import combined_overlay, inspection_status
from .vision_api import capture_evidence, simulated_capture, simulated_combined_overlay

DEFAULT_CONVERSATION_ID = UUID("00000000-0000-0000-0000-000000000000")


def _conversation_title(text: str) -> str:
    first_line = " ".join(text.strip().splitlines()[:1]).strip()
    if not first_line:
        return "新对话"
    return first_line[:36] + ("…" if len(first_line) > 36 else "")


class HistoryModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Evidence(HistoryModel):
    cycleId: str = Field(max_length=100)
    at: FiniteFloat


class SourceSummary(HistoryModel):
    label: str = Field(max_length=100)
    rowCount: int = Field(ge=0)
    truncated: bool


class SavedSpeech(HistoryModel):
    text: str
    voice: str | None = Field(default=None, max_length=3)
    audioError: str | None = Field(default=None, max_length=240)
    systemRate: SpeechSpeed | None = None


class Usage(HistoryModel):
    promptTokens: int = Field(ge=0)
    completionTokens: int = Field(ge=0)
    totalTokens: int = Field(ge=0)
    contextWindowTokens: int | None = Field(default=None, gt=0)


class AIReply(HistoryModel):
    structured: bool
    usage: Usage | None = None


class SavedReply(HistoryModel):
    text: str
    title: str | None = Field(default=None, max_length=160)
    error: bool | None = None
    evidence: Evidence | None = None
    facts: list[Fact] | None = Field(default=None, max_length=12)
    notes: list[Annotated[str, Field(max_length=240)]] | None = Field(default=None, max_length=6)
    sources: list[SourceSummary] | None = Field(default=None, max_length=7)
    speech: SavedSpeech | None = None
    ai: AIReply | None = None


class InspectionReference(HistoryModel):
    id: str = Field(min_length=1, max_length=80, pattern=r"^[A-Za-z0-9-]+$")
    source: Literal["live", "simulation"]
    preset: Literal["ok", "ng"] | None = None
    analysisSource: Literal["deepseek", "local"] | None = None


def _inspection_snapshot(reference):
    if reference.source == "simulation" and reference.preset:
        capture = simulated_capture(reference.preset)
        data, original = capture.result, capture.image
        annotated = simulated_combined_overlay(reference.preset, False)
        detail = simulated_combined_overlay(reference.preset, True) if data.get("pose") else None
    else:
        capture = capture_evidence(reference.id, 2)
        data, original = json.loads(capture["result"]), capture["image"]
        pose = data.get("pose")
        annotated = combined_overlay(original, capture["overlay"], pose)
        detail = combined_overlay(original, capture["overlay"], pose, detail=True) if pose else None
    metadata = {key: data[key] for key in (
                "checks", "located", "pose", "reason", "glue", "findings", "judgmentSource", "evidenceSource", "sampleOnly")
                if data.get(key) is not None}
    metadata.update(source=reference.source, result=inspection_status(data["status"]), analysisSource=reference.analysisSource)
    metadata["inspectionRef"] = reference.model_dump(exclude_none=True)
    return json.dumps(metadata, ensure_ascii=False), original, annotated, detail


class SavedTurn(HistoryModel):
    conversationId: UUID | None = None
    sentAt: int = Field(ge=0, le=2**53 - 1)
    source: Literal["text", "voice", "inspection"]
    text: str = Field(min_length=1, max_length=2000)
    reply: SavedReply | None = None
    inspectionRef: InspectionReference | None = None


class HistoryTurn(SavedTurn):
    id: UUID
    inspection: dict | None = None


class CreateConversation(HistoryModel):
    id: UUID | None = None
    title: str = Field(default="", max_length=80)


class ConversationSummary(HistoryModel):
    id: UUID
    title: str
    createdAt: int = Field(ge=0)
    updatedAt: int = Field(ge=0)
    turnCount: int = Field(ge=0)
    lastMessage: str | None = None


def history_router(archive):
    prefix = f'/api/v1/lines/{PROCESS["line"]}/assistant/history'
    router = APIRouter(prefix=prefix, tags=["assistant"],
                       dependencies=[Depends(require_assistant)])

    @router.get("", response_model=list[HistoryTurn], response_model_exclude_none=True)
    def get_history(response: Response, conversationId: UUID | None = None):
        response.headers["Cache-Control"] = "no-store"
        try:
            with archive.database() as db:
                target_id = str(conversationId) if conversationId is not None else None
                if target_id is None:
                    latest = db.execute("""
                        SELECT conversation_id FROM assistant_conversations
                        ORDER BY updated_ms DESC, id DESC LIMIT 1
                    """).fetchone()
                    if latest is not None:
                        target_id = latest["conversation_id"]
                    else:
                        fallback = db.execute("""
                            SELECT conversation_id FROM assistant_turns
                            ORDER BY sent_ms DESC, id DESC LIMIT 1
                        """).fetchone()
                        target_id = fallback["conversation_id"] if fallback is not None else None
                if not target_id:
                    return []
                rows = db.execute("""
                    SELECT t.turn_id, conversation_id, sent_ms, source, question, reply,
                           e.metadata, e.detail IS NOT NULL AS has_detail
                    FROM assistant_turns t LEFT JOIN assistant_inspection_evidence e ON e.turn_id = t.turn_id
                    WHERE conversation_id = ?
                    ORDER BY sent_ms, t.id
                """, (target_id,)).fetchall()
        except (DatabaseError, OSError) as error:
            raise HTTPException(503, "无法读取产线助手聊天记录。") from error
        result = []
        for row in rows:
            turn = {
                "id": row["turn_id"],
                "conversationId": row["conversation_id"] or str(DEFAULT_CONVERSATION_ID),
                "sentAt": row["sent_ms"],
                "source": row["source"],
                "text": row["question"],
                "reply": json.loads(row["reply"]) if row["reply"] is not None else None,
            }
            if row["metadata"] is not None:
                evidence_url = f'{prefix}/{row["turn_id"]}/evidence'
                metadata = json.loads(row["metadata"])
                if reference := metadata.pop("inspectionRef", None):
                    turn["inspectionRef"] = reference
                metadata["result"] = inspection_status(metadata["result"])
                reply = turn["reply"]
                if reply and reply["text"].startswith("质检待复核。"):
                    reply["text"] = "质检不合格。" + reply["text"].removeprefix("质检待复核。")
                turn["inspection"] = {
                    **metadata, "cycleId": row["question"],
                    "imageUrl": evidence_url + "/original",
                }
                if metadata.get("judgmentSource") != "operator":
                    turn["inspection"]["annotationUrl"] = evidence_url + "/annotated"
                if row["has_detail"]:
                    turn["inspection"]["detailUrl"] = evidence_url + "/detail"
            result.append(turn)
        return result

    @router.put("/{identifier}", status_code=204)
    def save_turn(identifier: UUID, body: SavedTurn, background: BackgroundTasks = None):
        reply = body.reply.model_dump_json(exclude_none=True) if body.reply else None
        conversation_id = str(body.conversationId or DEFAULT_CONVERSATION_ID)
        turn_id = str(identifier)
        title = _conversation_title(body.text)
        reference = body.inspectionRef
        if reference and (body.source != "inspection" or identifier != uuid5(NAMESPACE_URL, f"pcba-inspection/{reference.id}")):
            raise HTTPException(422, "质检记录与照片不匹配。")
        try:
            snapshot = _inspection_snapshot(reference) if reference else None
            with archive.database() as db:
                db.execute("BEGIN IMMEDIATE")
                if db.execute("SELECT 1 FROM assistant_deleted_conversations WHERE conversation_id = ?", (conversation_id,)).fetchone():
                    raise HTTPException(410, "此对话已删除。")
                if reference and db.execute("SELECT 1 FROM assistant_deleted_inspections WHERE turn_id = ?", (turn_id,)).fetchone():
                    raise HTTPException(410, "此质检记录已删除。")
                existing = db.execute("SELECT conversation_id FROM assistant_turns WHERE turn_id = ?", (turn_id,)).fetchone()
                if existing and existing["conversation_id"] != conversation_id:
                    raise HTTPException(409, "此记录已归入其他产线助手对话。")
                db.execute("""
                    INSERT INTO assistant_conversations(conversation_id, title, created_ms, updated_ms)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(conversation_id) DO UPDATE SET
                        title = CASE WHEN assistant_conversations.title = '' THEN excluded.title ELSE assistant_conversations.title END,
                        updated_ms = MAX(assistant_conversations.updated_ms, excluded.updated_ms)
                """, (conversation_id, title, body.sentAt, body.sentAt))
                saved = db.execute("""
                    INSERT INTO assistant_turns(turn_id, conversation_id, sent_ms, source, question, reply)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(turn_id) DO UPDATE SET reply = excluded.reply
                    WHERE assistant_turns.reply IS NULL AND excluded.reply IS NOT NULL
                """, (turn_id, conversation_id, body.sentAt, body.source, body.text, reply))
                if snapshot:
                    db.execute("""
                        INSERT OR IGNORE INTO assistant_inspection_evidence(turn_id, metadata, original, annotated, detail)
                        VALUES (?, ?, ?, ?, ?)
                    """, (turn_id, *snapshot))
        except (DatabaseError, OSError) as error:
            raise HTTPException(503, "无法保存产线助手聊天记录。") from error

        if background is not None and saved.rowcount:
            notice = {"control": "history"}
            if reply and body.source != "inspection":
                notice["replyId"] = turn_id
            background.add_task(notify_viewers, notice)

    @router.get("/conversations", response_model=list[ConversationSummary], response_model_exclude_none=True)
    def list_conversations(response: Response):
        response.headers["Cache-Control"] = "no-store"
        try:
            with archive.database() as db:
                rows = db.execute("""
                    SELECT
                        c.conversation_id,
                        c.title,
                        c.created_ms,
                        c.updated_ms,
                        COUNT(t.id) AS turn_count,
                        (
                            SELECT question FROM assistant_turns lt
                            WHERE lt.conversation_id = c.conversation_id
                            ORDER BY lt.sent_ms DESC, lt.id DESC
                            LIMIT 1
                        ) AS last_message,
                        (
                            SELECT question FROM assistant_turns ft
                            WHERE ft.conversation_id = c.conversation_id
                            ORDER BY ft.sent_ms ASC, ft.id ASC
                            LIMIT 1
                        ) AS first_message
                    FROM assistant_conversations c
                    LEFT JOIN assistant_turns t ON t.conversation_id = c.conversation_id
                    GROUP BY c.id
                    ORDER BY c.updated_ms DESC, c.id DESC
                """).fetchall()
        except (DatabaseError, OSError) as error:
            raise HTTPException(503, "无法读取产线助手对话列表。") from error
        result = []
        for row in rows:
            title = (row["title"] or "").strip() or _conversation_title(row["first_message"] or "")
            result.append({
                "id": row["conversation_id"],
                "title": title,
                "createdAt": row["created_ms"],
                "updatedAt": row["updated_ms"],
                "turnCount": row["turn_count"],
                "lastMessage": row["last_message"],
            })
        return result

    @router.post("/conversations", response_model=ConversationSummary, response_model_exclude_none=True, status_code=201)
    def create_conversation(body: CreateConversation | None = None):
        conversation_id = str(body.id if body and body.id else uuid4())
        title = (body.title.strip() if body else "")
        now_ms = int(time.time() * 1000)
        try:
            with archive.database() as db:
                db.execute("BEGIN IMMEDIATE")
                if db.execute("SELECT 1 FROM assistant_deleted_conversations WHERE conversation_id = ?", (conversation_id,)).fetchone():
                    raise HTTPException(410, "此对话已删除。")
                db.execute("""
                    INSERT OR IGNORE INTO assistant_conversations(conversation_id, title, created_ms, updated_ms)
                    VALUES (?, ?, ?, ?)
                """, (conversation_id, title, now_ms, now_ms))
                row = db.execute("""
                    SELECT conversation_id, title, created_ms, updated_ms
                    FROM assistant_conversations WHERE conversation_id = ?
                """, (conversation_id,)).fetchone()
        except (DatabaseError, OSError) as error:
            raise HTTPException(503, "无法创建产线助手新对话。") from error
        return {
            "id": row["conversation_id"],
            "title": (row["title"] or "").strip() or "新对话",
            "createdAt": row["created_ms"],
            "updatedAt": row["updated_ms"],
            "turnCount": 0,
            "lastMessage": None,
        }

    @router.delete("/conversations/{identifier}", status_code=204)
    def delete_conversation(identifier: UUID):
        conversation_id = str(identifier)
        try:
            with archive.database() as db:
                db.execute("INSERT OR IGNORE INTO assistant_deleted_conversations VALUES (?)", (conversation_id,))
                db.execute("""
                    INSERT OR IGNORE INTO assistant_deleted_inspections
                    SELECT turn_id FROM assistant_turns WHERE conversation_id = ? AND source = 'inspection'
                """, (conversation_id,))
                db.execute("""
                    DELETE FROM assistant_inspection_evidence WHERE turn_id IN (
                        SELECT turn_id FROM assistant_turns WHERE conversation_id = ?
                    )
                """, (conversation_id,))
                db.execute("DELETE FROM assistant_turns WHERE conversation_id = ?", (conversation_id,))
                db.execute("DELETE FROM assistant_conversations WHERE conversation_id = ?", (conversation_id,))
        except (DatabaseError, OSError) as error:
            raise HTTPException(503, "无法删除产线助手对话。") from error

    @router.get("/{identifier}/evidence/{kind}")
    def inspection_photo(identifier: UUID, kind: Literal["original", "annotated", "detail"]):
        try:
            with archive.database() as db:
                row = db.execute(f"SELECT {kind} FROM assistant_inspection_evidence WHERE turn_id = ?", (str(identifier),)).fetchone()
        except (DatabaseError, OSError) as error:
            raise HTTPException(503, "无法读取质检照片。") from error
        if row is None or row[0] is None:
            raise HTTPException(404, "质检照片不存在。")
        data = row[0]
        media_type = "image/png" if data.startswith(b"\x89PNG") else "image/jpeg"
        return Response(data, media_type=media_type, headers={"Cache-Control": "no-store"})

    return router
