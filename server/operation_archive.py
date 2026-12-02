"""Timestamped PLC and ABB samples for local work queries."""

from contextlib import closing, contextmanager
from datetime import datetime, timezone
from functools import lru_cache
import json
from pathlib import Path
import sqlite3
from threading import Lock

from .operation import PROCESS

_schema_lock = Lock()


def utc_stamp(milliseconds):
    return datetime.fromtimestamp(milliseconds / 1000, timezone.utc).isoformat(timespec="milliseconds")


@lru_cache(maxsize=4)
def initialize(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=5)) as db:
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS operation_samples (
                id INTEGER PRIMARY KEY,
                device TEXT NOT NULL,
                observed_ms INTEGER NOT NULL,
                cycle_id TEXT NOT NULL,
                stage TEXT NOT NULL,
                elapsed REAL NOT NULL,
                payload TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS operation_time
                ON operation_samples(device, observed_ms, id);
            CREATE INDEX IF NOT EXISTS operation_cycle
                ON operation_samples(device, cycle_id, observed_ms, id);
            CREATE INDEX IF NOT EXISTS operation_replay ON operation_samples(cycle_id, observed_ms, id);
            CREATE TABLE IF NOT EXISTS routing_events (
                source TEXT NOT NULL,
                event_id TEXT NOT NULL,
                cycle_id TEXT NOT NULL,
                inspection_id TEXT NOT NULL,
                verdict TEXT NOT NULL,
                phase TEXT NOT NULL,
                destination TEXT NOT NULL,
                observed_at TEXT NOT NULL,
                received_ms INTEGER NOT NULL,
                PRIMARY KEY(source, event_id)
            );
            CREATE INDEX IF NOT EXISTS routing_by_cycle ON routing_events(cycle_id, observed_at);
            CREATE TABLE IF NOT EXISTS stage_edges (
                cycle_id TEXT NOT NULL, stage TEXT NOT NULL, visit INTEGER NOT NULL,
                phase TEXT NOT NULL CHECK(phase IN ('start','end')),
                elapsed REAL NOT NULL, observed_ms INTEGER NOT NULL,
                PRIMARY KEY(cycle_id, stage, visit, phase)
            );
            CREATE TABLE IF NOT EXISTS assistant_conversations (
                id INTEGER PRIMARY KEY,
                conversation_id TEXT NOT NULL UNIQUE,
                title TEXT NOT NULL DEFAULT '',
                created_ms INTEGER NOT NULL,
                updated_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS assistant_conversations_updated
                ON assistant_conversations(updated_ms DESC, id DESC);
            CREATE TABLE IF NOT EXISTS assistant_turns (
                id INTEGER PRIMARY KEY,
                turn_id TEXT NOT NULL UNIQUE,
                conversation_id TEXT NOT NULL DEFAULT '',
                sent_ms INTEGER NOT NULL,
                source TEXT NOT NULL,
                question TEXT NOT NULL,
                reply TEXT
            );
        """)
        columns = {row[1] for row in db.execute("PRAGMA table_info(assistant_turns)").fetchall()}
        if "conversation_id" not in columns:
            db.execute("ALTER TABLE assistant_turns ADD COLUMN conversation_id TEXT NOT NULL DEFAULT ''")
        db.execute("""
            CREATE INDEX IF NOT EXISTS assistant_turns_conversation
                ON assistant_turns(conversation_id, sent_ms, id)
        """)
        legacy = db.execute("""
            SELECT MIN(sent_ms) AS first_ms, MAX(sent_ms) AS last_ms,
                   (SELECT question FROM assistant_turns WHERE conversation_id = '' ORDER BY sent_ms, id LIMIT 1) AS first_q
            FROM assistant_turns WHERE conversation_id = ''
        """).fetchone()
        if legacy and legacy[0] is not None:
            legacy_id = "00000000-0000-0000-0000-000000000000"
            title = (legacy[2] or "").strip().splitlines()[0][:40] if legacy[2] else "历史对话"
            db.execute("""
                INSERT OR IGNORE INTO assistant_conversations(conversation_id, title, created_ms, updated_ms)
                VALUES (?, ?, ?, ?)
            """, (legacy_id, title, legacy[0], legacy[1]))
            db.execute("""
                UPDATE assistant_turns SET conversation_id = ? WHERE conversation_id = ''
            """, (legacy_id,))
        db.commit()


class OperationArchive:
    def __init__(self, path):
        self.path = Path(path)
        self.last = {}

    @contextmanager
    def database(self):
        with _schema_lock:
            initialize(self.path)
        with closing(sqlite3.connect(self.path, timeout=5)) as db:
            db.row_factory = sqlite3.Row
            with db:
                yield db

    def record(self, device, plc, observation, monotonic, milliseconds):
        if not plc.cycleId or not plc.stage:
            return
        signature = (plc.cycleId, plc.stage, plc.running, observation.running)
        if device == "abb":
            signature += (observation.program, observation.line)
        previous = self.last.get(device)
        if not plc.running and (not previous or previous[0][0] != plc.cycleId or not previous[0][2]):
            return
        if previous and signature == previous[0] and monotonic - previous[1] < 1 / PROCESS["sampleHz"]:
            return
        with self.database() as db:
            db.execute("""
                INSERT INTO operation_samples(device, observed_ms, cycle_id, stage, elapsed, payload)
                VALUES (?, ?, ?, ?, ?, ?)
            """, (device, milliseconds, plc.cycleId, plc.stage, plc.elapsed,
                  observation.model_dump_json(exclude_none=True)))
        self.last[device] = signature, monotonic

    def latest_cycle(self):
        cycles = self.recent_cycles(limit=1)
        return cycles[0] if cycles else None

    def recent_cycles(self, limit=5):
        with self.database() as db:
            rows = db.execute("""
                SELECT cycle_id, MAX(observed_ms) AS last_ms, MAX(seq) AS last_seq FROM (
                    SELECT cycle_id, observed_ms, id AS seq FROM operation_samples WHERE device = 'plc'
                    UNION ALL SELECT cycle_id, observed_ms, rowid AS seq FROM stage_edges
                    UNION ALL SELECT cycle_id, observed_ms, id AS seq FROM operation_samples WHERE device != 'plc'
                )
                GROUP BY cycle_id
                ORDER BY last_ms DESC, last_seq DESC
                LIMIT ?
            """, (max(1, int(limit)),)).fetchall()
        return [row["cycle_id"] for row in rows if row["cycle_id"]]
