"""Timestamped PLC and robot samples for local work queries."""

from contextlib import closing, contextmanager
from datetime import datetime, timezone
from functools import lru_cache
import logging
from pathlib import Path
import sqlite3
from threading import Event, Lock, Thread
from .operation import sample_timeout

_schema_lock = Lock()
_logger = logging.getLogger(__name__)
_pending_limit = 8192
_trace_period = 0.125
_trace_spacing_um = 500
_plc_edges = ("I0.0", "I0.2", "I0.3", "I1.3", "I1.4", "I2.0", "I2.1", "I2.2", "I1.7",
              "I3.6", "Q1.5", "Q8.4", "Q8.6", "Q8.7", "M10.4", "M10.5", "M10.6", "M10.7", "M12.2")
_robot_edges = ("DO10_3", "DO10_4", "DO10_5")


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
            CREATE TABLE IF NOT EXISTS operation_trace (
                id INTEGER PRIMARY KEY,
                cycle_id TEXT NOT NULL,
                stage TEXT NOT NULL,
                elapsed REAL NOT NULL,
                observed_ms INTEGER NOT NULL,
                x_um INTEGER NOT NULL, y_um INTEGER NOT NULL, z_um INTEGER NOT NULL,
                program TEXT, line INTEGER
            );
            CREATE INDEX IF NOT EXISTS operation_trace_stage
                ON operation_trace(cycle_id, stage, elapsed, id);
            CREATE INDEX IF NOT EXISTS operation_trace_time ON operation_trace(observed_ms, id);
            CREATE TABLE IF NOT EXISTS operation_trace_visits (
                cycle_id TEXT NOT NULL,
                stage TEXT NOT NULL,
                start_ms INTEGER NOT NULL,
                start_elapsed REAL NOT NULL,
                end_elapsed REAL,
                PRIMARY KEY(cycle_id, stage, start_ms)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS operation_cycle_rollup (
                cycle_id TEXT PRIMARY KEY, elapsed REAL NOT NULL, observed_ms INTEGER NOT NULL
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS operation_cycle_recent ON operation_cycle_rollup(observed_ms DESC, cycle_id);
            CREATE TABLE IF NOT EXISTS operation_migrations (name TEXT PRIMARY KEY) WITHOUT ROWID;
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
            CREATE TABLE IF NOT EXISTS assistant_inspection_evidence (
                turn_id TEXT PRIMARY KEY,
                metadata TEXT NOT NULL,
                original BLOB NOT NULL,
                annotated BLOB NOT NULL,
                detail BLOB
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS assistant_deleted_conversations (
                conversation_id TEXT PRIMARY KEY
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS assistant_deleted_inspections (
                turn_id TEXT PRIMARY KEY
            ) WITHOUT ROWID;
        """)
        columns = {row[1] for row in db.execute("PRAGMA table_info(assistant_turns)").fetchall()}
        if not db.execute("SELECT 1 FROM operation_migrations WHERE name='cycle-rollup'").fetchone():
            db.execute("""INSERT OR IGNORE INTO operation_cycle_rollup
                          SELECT cycle_id, MAX(elapsed), MAX(observed_ms)
                          FROM operation_samples GROUP BY cycle_id""")
            db.execute("INSERT OR IGNORE INTO operation_migrations VALUES ('cycle-rollup')")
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
        self._last_trace = None
        self._visit = None
        self._last_elapsed = 0.0
        self._last_record_at = None
        self._pending = []
        self._lock = Lock()
        self._write_lock = Lock()
        self._wake = Event()
        self._stop = Event()
        self._thread = None

    @contextmanager
    def database(self):
        self.flush()
        with self._database() as db:
            yield db

    @contextmanager
    def _database(self):
        with _schema_lock:
            initialize(self.path)
        with closing(sqlite3.connect(self.path, timeout=5)) as db:
            db.row_factory = sqlite3.Row
            with db:
                yield db

    def record(self, device, plc, observation, monotonic, milliseconds, *, elapsed=None):
        elapsed = plc.elapsed if elapsed is None else elapsed
        active = (plc.cycleId, plc.stage) if plc.running and plc.cycleId and plc.stage else None
        writes = []
        gap = self._last_record_at is not None and monotonic - self._last_record_at > sample_timeout
        self._last_record_at = monotonic
        if self._visit and (gap or active != self._visit[:2]):
            finish = (max(self._last_elapsed, elapsed) if not gap and plc.cycleId == self._visit[0]
                      else self._last_elapsed)
            writes.append(self._end_visit_write(finish))
            self._visit = None
        if active and self._visit is None:
            self._visit = (*active, milliseconds)
            self._last_trace = None
            self._last_elapsed = elapsed
            writes.append(("INSERT OR IGNORE INTO operation_trace_visits VALUES (?, ?, ?, ?, NULL)",
                           (*self._visit, elapsed)))

        if active:
            self._last_elapsed = max(elapsed, self._last_elapsed)
        if (active and device == "abb" and getattr(observation, "tcpValid", None) is not False
                and all(abs(coordinate) < 100 for coordinate in observation.tcpM)):
            xyz = tuple(round(value * 1_000_000) for value in observation.tcpM)
            last = self._last_trace
            dt = monotonic - last[0] if last else 0
            if not last or (dt >= _trace_period and (dt >= 1 or
                    sum((a - b) ** 2 for a, b in zip(xyz, last[1])) >= _trace_spacing_um ** 2)):
                writes.append(("""INSERT INTO operation_trace(cycle_id,stage,elapsed,observed_ms,x_um,y_um,z_um,program,line)
                                   VALUES (?,?,?,?,?,?,?,?,?)""",
                               (*active, elapsed, milliseconds, *xyz, observation.program or None, observation.line)))
                self._last_trace = monotonic, xyz
        previous = self.last.get(device)
        if active or (plc.cycleId and plc.stage and previous and previous[0][:2] == (plc.cycleId, plc.stage) and previous[0][2]):
            io = observation.io or {}
            bits = _plc_edges if device == "plc" else _robot_edges
            signature = (plc.cycleId, plc.stage, plc.running, observation.running, tuple(io.get(bit) for bit in bits))
            if not previous or signature != previous[0] or monotonic - previous[1] >= 1.0:
                writes.append(("""INSERT INTO operation_samples(device, observed_ms, cycle_id, stage, elapsed, payload)
                                   VALUES (?, ?, ?, ?, ?, ?)""",
                               (device, milliseconds, plc.cycleId, plc.stage, elapsed,
                                observation.model_dump_json(exclude_none=True))))
                self.last[device] = signature, monotonic
        if writes:
            self._queue_writes(writes)

    def _end_visit_write(self, elapsed):
        return ("UPDATE operation_trace_visits SET end_elapsed=? WHERE cycle_id=? AND stage=? AND start_ms=?",
                (elapsed, *self._visit))

    def finish_visit(self):
        if self._visit:
            self._queue_writes([self._end_visit_write(self._last_elapsed)])
            self._visit = None

    def _queue_writes(self, writes):
        with self._lock:
            if len(self._pending) + len(writes) > _pending_limit:
                raise sqlite3.OperationalError("operation archive backlog is full")
            self._pending.extend(writes)
            if self._thread is None:
                self._thread = Thread(target=self._writer, name="operation-archive", daemon=True)
                self._thread.start()
            if len(self._pending) >= 64:
                self._wake.set()

    def _writer(self):
        failed = False
        idle_ticks = 0
        while not self._stop.is_set():
            self._wake.wait(.75)
            self._wake.clear()
            with self._lock:
                idle_ticks = 0 if self._pending else idle_ticks + 1
                if idle_ticks >= 40:
                    self._thread = None
                    return
            try:
                self.flush()
                failed = False
            except (sqlite3.Error, OSError):
                if not failed:
                    _logger.exception("Could not flush operation archive")
                failed = True
                self._stop.wait(2)

    def flush(self):
        with self._write_lock:
            with self._lock:
                batch, self._pending = self._pending, []
            if not batch:
                return
            try:
                with self._database() as db:
                    db.execute("PRAGMA synchronous=NORMAL")
                    db.execute("BEGIN")
                    cycles = {}
                    for sql, values in batch:
                        db.execute(sql, values)
                        if sql.startswith("INSERT INTO operation_samples"):
                            _, stamp, cycle, _, elapsed, _ = values
                        elif sql.startswith("INSERT INTO operation_trace("):
                            cycle, _, elapsed, stamp, *_ = values
                        else:
                            continue
                        prev_elapsed, prev_stamp = cycles.get(cycle, (0, 0))
                        cycles[cycle] = max(elapsed, prev_elapsed), max(stamp, prev_stamp)
                    db.executemany("""INSERT INTO operation_cycle_rollup VALUES (?, ?, ?)
                        ON CONFLICT(cycle_id) DO UPDATE SET elapsed=MAX(elapsed,excluded.elapsed),
                        observed_ms=MAX(observed_ms,excluded.observed_ms)""",
                                   ((cycle, *values) for cycle, values in cycles.items()))
            except (sqlite3.Error, OSError):
                with self._lock:
                    self._pending = batch + self._pending
                raise

    def close(self):
        self._stop.set()
        self._wake.set()
        if self._thread:
            self._thread.join(timeout=6)
            self._thread = None
        self.flush()

    def latest_cycle(self):
        cycles = self.recent_cycles(limit=1)
        return cycles[0] if cycles else None

    def recent_cycles(self, limit=5):
        limit = max(1, int(limit))
        with self.database() as db:
            rows = db.execute("""
                SELECT cycle_id, MAX(observed_ms) AS last_ms, MAX(seq) AS last_seq FROM (
                    SELECT * FROM (SELECT cycle_id, observed_ms, 0 AS seq FROM operation_cycle_rollup
                        ORDER BY observed_ms DESC, cycle_id LIMIT ?)
                    UNION ALL SELECT cycle_id, observed_ms, rowid AS seq FROM stage_edges
                )
                GROUP BY cycle_id
                ORDER BY last_ms DESC, last_seq DESC
                LIMIT ?
            """, (limit, limit)).fetchall()
        return [row["cycle_id"] for row in rows if row["cycle_id"]]
