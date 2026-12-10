import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from fastapi import HTTPException

from server.cycle_history import CYCLE_TABLES, ClearHistoryRequest, history_router
from server.operation import Workcell
from server.operation_archive import OperationArchive
from server.vision import Evaluation
from server.vision_api import capture_evidence, database as vision_database, put_capture


class TraceWorkspaceTest(TestCase):
    cycle_id = "工件/A:21"
    stamp = 1796381674096

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.archive = OperationArchive(self.root / "operations.sqlite3")
        env = patch.dict("os.environ", {"IOT_VISION_DB": str(self.root / "vision.sqlite3")})
        env.start()
        self.addCleanup(env.stop)
        self.cell = Workcell(self.root / "workcell.json", self.archive)
        self.routes = {route.name: route.endpoint for route in history_router(self.archive, self.cell).routes}

    def record(self, cycle_id=None):
        cycle_id = cycle_id or self.cycle_id
        abb = {"running": True, "joints": [1, 2, 3, 4, 5, 6], "tcpM": [0.123456, 0.7, 0.8]}
        plc = {"running": True, "io": {"Q8.6": 1}, "registers": {"VD702": 130}}
        with self.archive.database() as db:
            db.executemany("INSERT INTO operation_samples VALUES (NULL,?,?,?,?,?,?)",
                           ((device, self.stamp, cycle_id, "dispense", 0.2, json.dumps(payload))
                            for device, payload in (("plc", plc), ("abb", abb))))
            db.execute("INSERT INTO operation_trace VALUES (NULL,?,'dispense',0.2,?,123456,700000,800000,'Glue',10)",
                       (cycle_id, self.stamp))
            db.execute("INSERT INTO operation_trace_visits VALUES (?,'dispense',?,0.2,1.0)", (cycle_id, self.stamp))
            db.execute("INSERT INTO operation_cycle_rollup VALUES (?,1.0,?)", (cycle_id, self.stamp))
            db.execute("INSERT INTO operation_cycle_ends VALUES (?,'ok',1.0,?)", (cycle_id, self.stamp))
            db.execute("INSERT INTO stage_edges VALUES (?,'dispense',1,'start',0.2,?)", (cycle_id, self.stamp))
            db.execute("""INSERT INTO routing_events VALUES ('abb',?,?,'VIS-BOUND','ok','completed','finished',
                                                             '2026-12-04T08:00:00+00:00',?)""",
                       (f"arrival-{cycle_id}", cycle_id, self.stamp))

    def record_vision(self):
        with vision_database() as db:
            for session, source, binding in (("VIS-BOUND", "camera", "plc"), ("VIS-STANDALONE", "camera", "standalone"),
                                             ("VIS-SAMPLE", "samples", "manual")):
                db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?)",
                           (session, self.cycle_id, source, "2026-12-04T08:00:00+00:00", "{}", 1))
                db.execute("INSERT INTO captures VALUES (?,?,?,?,?,?)",
                           (session, 2, "2026-12-04T08:00:00+00:00",
                            json.dumps({"status": "ok", "bindingSource": binding, "cycleElapsed": 0.8}),
                            b"the image", b"the overlay"))

    def test_replay_and_job_list_ignore_old_release_filters_and_use_local_evidence(self):
        self.record()
        self.record_vision()
        with self.archive.database() as db:
            db.execute("INSERT INTO trace_excluded_cycles VALUES (?,0)", (self.cycle_id,))
            db.execute("CREATE TABLE shared_trace_captures(cycle_id TEXT PRIMARY KEY, capture_keys TEXT)")
            db.execute("INSERT INTO shared_trace_captures VALUES (?,'[]')", (self.cycle_id,))
        self.assertEqual(self.routes["cycle_records"](limit=25)["cycleIds"], [self.cycle_id])
        self.assertEqual(self.routes["cycles"](limit=10)["cycles"][0]["captureCount"], 1)
        cycle = self.routes["cycle"](self.cycle_id, includeTrace=True)
        self.assertEqual(cycle["end"]["status"], "ok")
        self.assertEqual([capture["sessionId"] for capture in cycle["captures"]], ["VIS-BOUND"])
        self.assertEqual(self.routes["trace"](self.cycle_id)["tracePoints"], cycle["tracePoints"])
        self.assertEqual(self.routes["routing"](self.cycle_id)["destination"], "finished")
        self.assertEqual(capture_evidence("VIS-BOUND", 2)["image"], b"the image")

    def test_deleting_a_job_removes_it_locally_and_keeps_inspection_history(self):
        self.record()
        self.record_vision()
        for _ in range(2):
            self.routes["remove_cycle"](self.cycle_id)
            self.assertEqual(self.routes["cycle_records"](limit=25)["cycleIds"], [])
            self.assertEqual(self.routes["trace"](self.cycle_id)["tracePoints"], [])
            with self.assertRaises(HTTPException) as missing:
                self.routes["cycle"](self.cycle_id)
            self.assertEqual(missing.exception.status_code, 404)
        self.assertEqual(capture_evidence("VIS-BOUND", 2)["image"], b"the image")

    def test_active_cycle_is_not_deletable(self):
        self.record()
        with patch.object(self.cell, "status", return_value={"liveCycleId": self.cycle_id}):
            with self.assertRaises(HTTPException) as active:
                self.routes["remove_cycle"](self.cycle_id)
        self.assertEqual(active.exception.status_code, 409)

    def test_clear_history_removes_records_and_evidence_but_keeps_settings_and_new_work(self):
        self.record()
        self.record_vision()
        with self.archive.database() as db:
            db.execute("INSERT INTO assistant_conversations VALUES (1,'conversation','title',0,0)")
            db.execute("INSERT INTO assistant_turns VALUES (1,'turn','conversation',0,'inspection','question','reply')")
            db.execute("INSERT INTO assistant_inspection_evidence VALUES ('turn','{}',x'01',x'02',NULL)")
            db.execute("CREATE TABLE trace_release_backups(cycle_id TEXT, operations TEXT)")
            db.execute("INSERT INTO trace_release_backups VALUES (?, '{}')", (self.cycle_id,))
        with vision_database() as db:
            db.execute("INSERT INTO camera_requests VALUES ('request','standalone','hash','VIS-BOUND')")
            db.execute("INSERT INTO capture_originals VALUES ('VIS-BOUND',2,x'1234')")
            db.execute("INSERT INTO manual_inspection_photo VALUES ('pending','2026-12-04',0,x'12',NULL)")
            db.execute("INSERT INTO inspection_preset_settings VALUES (1,1)")
            db.execute("INSERT INTO inspection_preset_photos VALUES ('preset','ok',0,'photo','{}','{}',x'12',x'12')")
            db.execute("INSERT INTO automatic_preset_cursor VALUES (1,'ok')")
            db.execute("INSERT INTO capacitor_references VALUES ('reference',1,'{}',x'12',x'12',x'12')")

        request = ClearHistoryRequest(confirmation="清空所有数据")
        buffered = "INSERT INTO operation_samples VALUES (99,'plc',0,'buffered','infeed',0,'{}')"
        self.archive._pending.append((buffered, ()))
        self.routes["remove_history"](request)
        self.assertEqual(self.routes["cycles"](limit=10)["cycles"], [])
        self.assertEqual(self.routes["trace"](self.cycle_id)["tracePoints"], [])
        with self.archive.database() as db:
            for table in (*CYCLE_TABLES, "assistant_conversations", "assistant_turns", "assistant_inspection_evidence",
                          "trace_release_backups"):
                self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 0, table)
            self.assertEqual(db.execute("SELECT count(*) FROM assistant_deleted_conversations").fetchone()[0], 1)
        with vision_database() as db:
            for table in ("sessions", "captures", "capture_originals", "camera_requests", "manual_inspection_photo",
                          "automatic_preset_cursor"):
                self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 0, table)
            for table in ("inspection_preset_settings", "inspection_preset_photos", "capacitor_references"):
                self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 1, table)
            with self.assertRaises(HTTPException) as late:
                put_capture(db, "old", 2, Evaluation({}, b"old", b"old"), "2026-12-04T08:00:00.000+00:00")
            self.assertEqual(late.exception.status_code, 409)

        self.record("new-local-job")
        self.assertEqual(self.routes["cycle_records"](limit=25)["cycleIds"], ["new-local-job"])

    def test_clear_history_rejects_an_active_job_and_rolls_back_if_inspection_deletion_fails(self):
        self.record()
        self.record_vision()
        request = ClearHistoryRequest(confirmation="清空所有数据")
        with patch.object(self.cell, "_live_active", return_value=True):
            with self.assertRaises(HTTPException) as active:
                self.routes["remove_history"](request)
        self.assertEqual(active.exception.status_code, 409)
        with vision_database() as db:
            db.execute("""CREATE TRIGGER fail_delete BEFORE DELETE ON sessions BEGIN
                           SELECT RAISE(ABORT, 'test failure'); END""")
        with self.assertRaises(HTTPException) as failed:
            self.routes["remove_history"](request)
        self.assertEqual(failed.exception.status_code, 503)
        with self.archive.database() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM operation_samples").fetchone()[0], 2)
        with vision_database() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM sessions").fetchone()[0], 3)
            self.assertEqual(db.execute("SELECT count(*) FROM captures").fetchone()[0], 3)
