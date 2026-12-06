"""Portable, per-cycle archives for the trace replay workspace."""

from contextlib import closing, contextmanager
from hashlib import sha256
import json
import logging
import os
from pathlib import Path
import sqlite3
from tempfile import NamedTemporaryFile
from threading import Lock

from .vision_api import database as vision_database

ROOT = Path(__file__).resolve().parents[1]
SHARED_TRACES = ROOT / "shared/trace-history"
TRACE_INDEX = SHARED_TRACES / "index.json"
LOGGER = logging.getLogger(__name__)

# The local row IDs are allocated again on import. Keep their relative order for tied samples.
TABLES = {
    "operation_samples": ("device observed_ms stage elapsed payload", "id"),
    "operation_trace": ("stage elapsed observed_ms x_um y_um z_um program line", "id"),
    "operation_trace_visits": ("stage start_ms start_elapsed end_elapsed", "stage,start_ms"),
    "operation_cycle_rollup": ("elapsed observed_ms", "cycle_id"),
    "operation_cycle_ends": ("status elapsed observed_ms", "cycle_id"),
    "stage_edges": ("stage visit phase elapsed observed_ms", "stage,visit,phase"),
    "routing_events": ("source event_id inspection_id verdict phase destination observed_at received_ms", "rowid"),
}

VISION_ROWS = """
    SELECT s.id, s.workpiece, s.source, s.created, s.recipe, s.revision,
           c.sequence, c.recorded, c.result, c.image, c.overlay
    FROM sessions s JOIN captures c ON s.id=c.session_id
    WHERE s.source IN ('camera','files')
      AND COALESCE(json_extract(c.result,'$.bindingSource'),'manual') != 'standalone'
      AND (s.workpiece != s.id OR json_extract(c.result,'$.bindingSource') = 'plc')
    ORDER BY s.workpiece, s.id, c.sequence
"""


def json_text(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(content):
    return sha256(content).hexdigest()


def filename(cycle_id):
    return f"{digest(cycle_id.encode('utf-8'))}.json"


def write_if_changed(path, content):
    if path.is_file() and path.read_bytes() == content:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = None
    try:
        with NamedTemporaryFile(dir=path.parent, suffix=".part", delete=False) as stream:
            temp = Path(stream.name)
            stream.write(content)
        os.replace(temp, path)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


@contextmanager
def read_snapshot(path):
    if not path.is_file():
        yield None
        return
    with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=5)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        yield db


def operation_rows(db, cycle_id, tables=TABLES):
    result = {}
    for table, (columns, order) in tables.items():
        rows = [list(row) for row in db.execute(
            f"SELECT {','.join(columns.split())} FROM {table} WHERE cycle_id=? ORDER BY {order}", (cycle_id,))]
        if table == "operation_samples":
            for row in rows:
                row[-1] = json.loads(row[-1])
        if rows:
            result[table] = rows
    return result


def valid_cycle_id(value):
    return isinstance(value, str) and 1 <= len(value) <= 80


def valid_digest(value):
    return isinstance(value, str) and len(value) == 64 and all(ch in "0123456789abcdef" for ch in value)


def read_index(content):
    index = json.loads(content)
    cycles, deleted = index["cycles"], index["deleted"]
    if index["schemaVersion"] != 1 or not isinstance(cycles, dict) or not isinstance(deleted, list) or any(
            not valid_cycle_id(key) or not valid_digest(checksum) for key, checksum in cycles.items()
    ) or any(not valid_cycle_id(key) or key in cycles for key in deleted):
        raise ValueError("共享轨迹索引无效")
    return index


def trace_cycle_ids(db, tables=TABLES):
    return {row[0] for table in tables for row in db.execute(f"SELECT DISTINCT cycle_id FROM {table}") if row[0]}


def trace_exclusions(db):
    return dict(db.execute("SELECT cycle_id,deleted FROM trace_excluded_cycles"))


def delete_history_rows(db, cycle_id):
    for table in TABLES:
        db.execute(f"DELETE FROM {table} WHERE cycle_id=?", (cycle_id,))
    db.execute("DELETE FROM shared_trace_imports WHERE cycle_id=?", (cycle_id,))
    db.execute("DELETE FROM shared_trace_captures WHERE cycle_id=?", (cycle_id,))
    db.execute("DELETE FROM trace_release_backups WHERE cycle_id=?", (cycle_id,))
    db.execute("INSERT OR REPLACE INTO trace_excluded_cycles VALUES (?,1)", (cycle_id,))


def export_history(operation_db, vision_db, directory=SHARED_TRACES):
    directory = Path(directory)
    index_path = directory / TRACE_INDEX.name
    index = read_index(index_path.read_bytes()) if index_path.is_file() else {"cycles": {}, "deleted": []}
    published = index["cycles"]
    deleted = set(index["deleted"])
    with read_snapshot(Path(operation_db)) as operations, read_snapshot(Path(vision_db)) as vision:
        tables = {}
        cycle_ids = set()
        excluded = {}
        if operations is not None:
            available = {row[0] for row in operations.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            tables = {table: spec for table, spec in TABLES.items() if table in available}
            cycle_ids = trace_cycle_ids(operations, tables)
            if "trace_excluded_cycles" in available:
                excluded = trace_exclusions(operations)
                deleted.update(key for key, removed in excluded.items() if removed)
        for key in deleted:
            published.pop(key, None)
        images = {}
        if vision is not None:
            for row in vision.execute(VISION_ROWS):
                if row["workpiece"] in excluded or row["workpiece"] in deleted:
                    continue
                session = images.setdefault(row["workpiece"], {}).setdefault(row["id"], {
                    "id": row["id"], "source": row["source"], "created": row["created"],
                    "recipe": json.loads(row["recipe"]), "revision": row["revision"], "captures": [],
                })
                capture = {"sequence": row["sequence"], "recorded": row["recorded"], "result": json.loads(row["result"])}
                for kind in ("image", "overlay"):
                    checksum = digest(row[kind])
                    write_if_changed(directory / "evidence" / f"{checksum}.bin", row[kind])
                    capture[kind] = checksum
                session["captures"].append(capture)
        cycle_ids.update(images)
        for cycle_id in sorted(cycle_ids - set(excluded) - deleted):
            path = directory / filename(cycle_id)
            rows = operation_rows(operations, cycle_id, tables)
            inspections = images.get(cycle_id, {})
            if cycle_id in published and path.is_file():
                previous = json.loads(path.read_bytes())
                for session in previous["inspections"]:
                    current = inspections.get(session["id"])
                    if current is None or current["revision"] < session["revision"]:
                        inspections[session["id"]] = session
            snapshot = {"schemaVersion": 1, "cycleId": cycle_id,
                        "operations": rows, "inspections": [inspections[key] for key in sorted(inspections)]}
            content = (json_text(snapshot) + "\n").encode("utf-8")
            write_if_changed(path, content)
            published[cycle_id] = digest(content)
    write_if_changed(index_path, (json.dumps({"schemaVersion": 1, "cycles": published, "deleted": sorted(deleted)},
                                             ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode("utf-8"))
    for cycle_id in deleted:
        (directory / filename(cycle_id)).unlink(missing_ok=True)
    return len(published)


def payload_digest(rows):
    return digest(json_text(rows).encode("utf-8"))


def insert_operation_rows(db, cycle_id, rows):
    for table, (columns, _) in TABLES.items():
        if table not in rows:
            continue
        names = columns.split()
        placeholders = ",".join("?" for _ in range(len(names) + 1))
        values = rows[table]
        if table == "operation_samples":
            values = [(*row[:-1], json_text(row[-1])) for row in values]
        db.executemany(f"INSERT INTO {table}(cycle_id,{','.join(names)}) VALUES ({placeholders})",
                       ((cycle_id, *row) for row in values))


class SharedTraceHistory:
    def __init__(self, directory=SHARED_TRACES):
        self.directory = Path(directory)
        self.checked = {}
        self.checked_release = None
        self.lock = Lock()

    def evidence(self, checksum):
        if not valid_digest(checksum):
            raise ValueError("质检证据摘要无效")
        data = (self.directory / "evidence" / f"{checksum}.bin").read_bytes()
        if digest(data) != checksum:
            raise ValueError("质检证据校验失败")
        return data

    def import_inspections(self, cycle_id, sessions, *, authoritative=False):
        if not sessions:
            return
        with vision_database() as db:
            db.execute("BEGIN IMMEDIATE")
            for session in sessions:
                if session["source"] not in ("camera", "files"):
                    raise ValueError("质检来源无效")
                db.execute("INSERT OR IGNORE INTO sessions(id,workpiece,source,created,recipe,revision) VALUES (?,?,?,?,?,?)",
                           (session["id"], cycle_id, session["source"], session["created"],
                            json_text(session["recipe"]), session["revision"]))
                row = db.execute("SELECT workpiece,source FROM sessions WHERE id=?", (session["id"],)).fetchone()
                if tuple(row) != (cycle_id, session["source"]):
                    continue
                if authoritative:
                    db.execute("UPDATE sessions SET created=?,recipe=?,revision=? WHERE id=?",
                               (session["created"], json_text(session["recipe"]), session["revision"], session["id"]))
                for shot in session["captures"]:
                    existing = db.execute("SELECT image,overlay,result,recorded FROM captures WHERE session_id=? AND sequence=?",
                                          (session["id"], shot["sequence"])).fetchone()
                    result = json_text(shot["result"])
                    if existing and (not authoritative or (
                            digest(existing["image"]) == shot["image"] and digest(existing["overlay"]) == shot["overlay"]
                            and json.loads(existing["result"]) == shot["result"] and existing["recorded"] == shot["recorded"])):
                        continue
                    db.execute("INSERT OR REPLACE INTO captures(session_id,sequence,recorded,result,image,overlay) VALUES (?,?,?,?,?,?)",
                               (session["id"], shot["sequence"], shot["recorded"], result,
                                self.evidence(shot["image"]), self.evidence(shot["overlay"])))

    @staticmethod
    def load_cycle(path, checksum=None):
        raw = path.read_bytes()
        if checksum is not None and digest(raw) != checksum:
            raise ValueError(f"作业文件校验失败（{path.name}）")
        snapshot = json.loads(raw)
        cycle_id = snapshot["cycleId"]
        rows = snapshot["operations"]
        if snapshot["schemaVersion"] != 1 or not valid_cycle_id(cycle_id) or path.name != filename(cycle_id):
            raise ValueError("作业归档编号或格式无效")
        if not isinstance(rows, dict) or any(table not in TABLES or not isinstance(entries, list) or
                any(not isinstance(row, list) or len(row) != len(TABLES[table][0].split()) for row in entries)
                for table, entries in rows.items()):
            raise ValueError("作业归档包含无效的采样表")
        return snapshot

    def import_cycle(self, db, snapshot, *, authoritative=False):
        cycle_id, rows = snapshot["cycleId"], snapshot["operations"]
        if not authoritative and db.execute("SELECT 1 FROM trace_excluded_cycles WHERE cycle_id=?", (cycle_id,)).fetchone():
            return
        shared_digest = payload_digest(rows)
        current = operation_rows(db, cycle_id)
        current_digest = payload_digest(current)
        prior = db.execute("SELECT digest FROM shared_trace_imports WHERE cycle_id=?", (cycle_id,)).fetchone()
        if current_digest != shared_digest:
            diverged = current and (not prior or current_digest != prior[0])
            if diverged and not authoritative:
                LOGGER.info("Keeping independently recorded local trace for %s", cycle_id)
                return
            if diverged:
                db.execute("INSERT OR IGNORE INTO trace_release_backups VALUES (?,?,?)", (cycle_id, current_digest, json_text(current)))
            for table in current:
                db.execute(f"DELETE FROM {table} WHERE cycle_id=?", (cycle_id,))
            insert_operation_rows(db, cycle_id, rows)
        self.import_inspections(cycle_id, snapshot["inspections"], authoritative=authoritative)
        db.execute("INSERT OR REPLACE INTO shared_trace_imports(cycle_id,digest) VALUES (?,?)", (cycle_id, shared_digest))
        if authoritative:
            keys = [[session["id"], shot["sequence"]] for session in snapshot["inspections"] for shot in session["captures"]]
            db.execute("INSERT OR REPLACE INTO shared_trace_captures VALUES (?,?)", (cycle_id, json_text(keys)))
            db.execute("DELETE FROM trace_excluded_cycles WHERE cycle_id=?", (cycle_id,))

    def apply_release(self, archive, content, active_cycles):
        release_digest = "index:" + digest(content)
        if self.checked_release == release_digest:
            return
        index = read_index(content)
        published, deleted = index["cycles"], set(index["deleted"])
        if active_cycles & (set(published) | deleted):
            return
        with archive.database() as db:
            db.execute("BEGIN IMMEDIATE")
            previous = db.execute("SELECT digest FROM shared_trace_release").fetchone()
            if not previous or previous[0] != release_digest:
                records = [self.load_cycle(self.directory / filename(key), checksum) for key, checksum in published.items()]
                # A legacy digest also included the scene. Preserve local-only jobs while switching to index digests.
                if not previous or previous[0].startswith("index:"):
                    local = trace_cycle_ids(db)
                    with vision_database() as vision:
                        local.update(row[0] for row in vision.execute(f"SELECT DISTINCT workpiece FROM ({VISION_ROWS})"))
                    for key in local - set(published) - deleted - active_cycles:
                        db.execute("INSERT OR IGNORE INTO trace_excluded_cycles VALUES (?,0)", (key,))
                for key in deleted:
                    delete_history_rows(db, key)
                for record in records:
                    self.import_cycle(db, record, authoritative=True)
                db.execute("DELETE FROM shared_trace_release")
                db.execute("INSERT INTO shared_trace_release VALUES (?)", (release_digest,))
        self.checked_release = release_digest

    def sync(self, archive, cycle_id=None, *, active_cycles=frozenset()):
        with self.lock:
            try:
                content = (self.directory / TRACE_INDEX.name).read_bytes()
            except FileNotFoundError:
                content = None
            if content is not None:
                try:
                    self.apply_release(archive, content, active_cycles)
                except (OSError, sqlite3.Error, ValueError, TypeError, KeyError, AttributeError):
                    LOGGER.warning("Could not apply the shared trace release", exc_info=True)
                return
            paths = [self.directory / filename(cycle_id)] if cycle_id is not None else sorted(self.directory.glob("*.json"))
            for path in paths:
                try:
                    stat = path.stat()
                    stamp = (stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
                    if self.checked.get(path) == stamp:
                        continue
                    snapshot = self.load_cycle(path)
                    with archive.database() as db:
                        db.execute("BEGIN IMMEDIATE")
                        self.import_cycle(db, snapshot)
                    self.checked[path] = stamp
                except FileNotFoundError:
                    if path.is_file():
                        LOGGER.warning("Trace archive %s is missing evidence", path.name)
                except (OSError, sqlite3.Error, ValueError, TypeError, KeyError, AttributeError):
                    LOGGER.warning("Could not import trace archive %s", path.name, exc_info=True)
