import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from fastapi import HTTPException

from server.cycle_history import history_router, read_cycle, read_trace
from server.operation_archive import OperationArchive
from server.trace_workspace import SharedTraceHistory, export_history, filename, insert_operation_rows
from server.vision_api import capture_evidence, database as vision_database


class TraceWorkspaceTest(TestCase):
    cycle_id = "工件/A:21"
    stamp = 1796381674096

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.shared = self.root / "versioned"
        self.source = OperationArchive(self.root / "source.sqlite3")
        self.source_vision = self.root / "source-vision.sqlite3"
        self.receiver = OperationArchive(self.root / "receiver.sqlite3")
        self.receiver_vision = self.root / "receiver-vision.sqlite3"
        receiver_env = patch.dict("os.environ", {"IOT_VISION_DB": str(self.receiver_vision)})
        receiver_env.start()
        self.addCleanup(receiver_env.stop)

    def record(self, archive, cycle_id=None, coordinate=123456):
        with archive.database() as db:
            insert_operation_rows(db, cycle_id or self.cycle_id, {
                "operation_samples": [
                    ["plc", self.stamp, "dispense", 0.2, {"running": True, "io": {"Q8.6": 1}, "registers": {"VD702": 130}}],
                    ["abb", self.stamp, "dispense", 0.2, {"running": True, "joints": [1, 2, 3, 4, 5, 6],
                       "tcpM": [coordinate / 1_000_000, 0.7, 0.8], "program": "Glue", "line": 10}],
                ],
                "operation_trace": [["dispense", 0.2, self.stamp, coordinate, 700000, 800000, "Glue", 10]],
                "operation_trace_visits": [["dispense", self.stamp, 0.2, 1.0]],
                "operation_cycle_rollup": [[1.0, self.stamp]],
                "operation_cycle_ends": [["ok", 1.0, self.stamp]],
                "stage_edges": [["dispense", 1, "start", 0.2, self.stamp], ["dispense", 1, "end", 1.0, self.stamp]],
                "routing_events": [["abb", f"arrival-{cycle_id or '01'}", "VIS-BOUND", "ok", "completed", "finished",
                                    "2026-12-04T08:00:00+00:00", self.stamp]],
            })

    def record_vision(self):
        with patch.dict("os.environ", {"IOT_VISION_DB": str(self.source_vision)}), vision_database() as db:
            for session, source, binding in (("VIS-BOUND", "camera", "plc"), ("VIS-STANDALONE", "camera", "standalone"),
                                             ("VIS-SAMPLE", "samples", "manual")):
                db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?)",
                           (session, self.cycle_id, source, "2026-12-04T08:00:00+00:00", "{}", 1))
                db.execute("INSERT INTO captures VALUES (?,?,?,?,?,?)",
                           (session, 2, "2026-12-04T08:00:00+00:00",
                            json.dumps({"status": "ok", "bindingSource": binding, "cycleElapsed": 0.8}),
                            b"the original image", b"the overlay"))

    def test_synced_history_uses_normal_replay_endpoints_and_linked_evidence(self):
        self.record(self.source)
        self.record_vision()
        self.assertEqual(export_history(self.source.path, self.source_vision, self.shared), 1)
        snapshot = self.shared / filename(self.cycle_id)
        before = snapshot.stat().st_mtime_ns
        self.assertEqual(export_history(self.source.path, self.source_vision, self.shared), 1)
        self.assertEqual(snapshot.stat().st_mtime_ns, before)
        with patch.dict("os.environ", {"IOT_VISION_DB": str(self.source_vision)}):
            expected = read_cycle(self.source, self.cycle_id, include_trace=True)

        with patch.dict("os.environ", {"IOT_VISION_DB": str(self.receiver_vision)}):
            routes = {route.name: route.endpoint for route in history_router(
                self.receiver, None, SharedTraceHistory(self.shared)).routes}
            self.assertEqual(routes["cycles"](limit=10)["cycles"][0]["cycleId"], self.cycle_id)
            self.assertEqual(routes["cycle"](self.cycle_id, includeTrace=True), expected)
            self.assertEqual(routes["trace"](self.cycle_id, stage="dispense")["tracePoints"], expected["tracePoints"])
            self.assertEqual([capture["sessionId"] for capture in expected["captures"]], ["VIS-BOUND"])
            self.assertEqual(capture_evidence("VIS-BOUND", 2)["image"], b"the original image")
            SharedTraceHistory(self.shared).sync(self.receiver)
            with self.receiver.database() as db:
                self.assertEqual(db.execute("SELECT count(*) FROM operation_samples").fetchone()[0], 2)
            with vision_database() as db:
                self.assertEqual(db.execute("SELECT count(*) FROM sessions").fetchone()[0], 1)

    def test_release_replaces_divergent_rows_and_hides_local_only_cycles(self):
        self.record(self.source)
        export_history(self.source.path, self.source_vision, self.shared)
        clean = SharedTraceHistory(self.shared)
        clean.sync(self.receiver)
        divergent = OperationArchive(self.root / "divergent.sqlite3")
        divergent_sync = SharedTraceHistory(self.shared)
        divergent_sync.sync(divergent)
        with divergent.database() as db:
            db.execute("UPDATE operation_trace SET x_um=234567 WHERE cycle_id=?", (self.cycle_id,))
        self.record(divergent, "local-extra", 987654)
        with self.source.database() as db:
            db.execute("""INSERT INTO operation_trace(cycle_id,stage,elapsed,observed_ms,x_um,y_um,z_um,program,line)
                          VALUES (?, 'dispense', 0.5, ?, 500000, 700000, 800000, 'Glue', 11)""",
                       (self.cycle_id, self.stamp + 300))
        export_history(self.source.path, self.source_vision, self.shared)
        clean.sync(self.receiver)
        divergent_sync.sync(divergent)
        for archive in (self.receiver, divergent):
            with archive.database() as db:
                points = read_trace(db, self.cycle_id)["tracePoints"]
                self.assertEqual([point["tcpM"][0] for point in points], [0.123456, 0.5])
        with divergent.database() as db:
            backup = json.loads(db.execute("SELECT operations FROM trace_release_backups WHERE cycle_id=?", (self.cycle_id,)).fetchone()[0])
            self.assertEqual(backup["operation_trace"][0][3], 234567)
            self.assertEqual(db.execute("SELECT deleted FROM trace_excluded_cycles WHERE cycle_id='local-extra'").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT count(*) FROM operation_trace WHERE cycle_id='local-extra'").fetchone()[0], 1)
        routes = {route.name: route.endpoint for route in history_router(divergent, None, divergent_sync).routes}
        self.assertEqual([row["cycleId"] for row in routes["cycles"](limit=10)["cycles"]], [self.cycle_id])

    def test_upgrading_a_scene_dependent_release_keeps_new_local_jobs_visible(self):
        self.record(self.source)
        export_history(self.source.path, self.source_vision, self.shared)
        SharedTraceHistory(self.shared).sync(self.receiver)
        with self.receiver.database() as db:
            db.execute("UPDATE shared_trace_release SET digest=?", ("c" * 64,))
        self.record(self.receiver, "local-live-job")

        SharedTraceHistory(self.shared).sync(self.receiver)
        self.assertEqual(read_cycle(self.receiver, "local-live-job")["end"]["status"], "ok")
        with self.receiver.database() as db:
            self.assertTrue(db.execute("SELECT digest FROM shared_trace_release").fetchone()[0].startswith("index:"))

    def test_delete_survives_repeated_reads_and_a_pull_on_another_machine(self):
        self.record(self.source)
        self.record_vision()
        export_history(self.source.path, self.source_vision, self.shared)
        shared = SharedTraceHistory(self.shared)
        shared.sync(self.receiver)
        with patch.dict("os.environ", {"IOT_VISION_DB": str(self.source_vision)}):
            routes = {route.name: route.endpoint for route in history_router(self.source, None, SharedTraceHistory(self.shared)).routes}
            routes["remove_cycle"](self.cycle_id)
            routes["remove_cycle"](self.cycle_id)
            self.assertEqual(routes["cycles"](limit=10)["cycles"], [])
            self.assertEqual(routes["trace"](self.cycle_id)["tracePoints"], [])
            with self.assertRaises(HTTPException) as missing:
                routes["cycle"](self.cycle_id)
            self.assertEqual(missing.exception.status_code, 404)
            self.assertEqual(capture_evidence("VIS-BOUND", 2)["image"], b"the original image")
            self.assertEqual(export_history(self.source.path, self.source_vision, self.shared), 0)
        self.assertFalse((self.shared / filename(self.cycle_id)).exists())
        shared.sync(self.receiver)
        routes = {route.name: route.endpoint for route in history_router(self.receiver, None, SharedTraceHistory(self.shared)).routes}
        self.assertEqual(routes["cycles"](limit=10)["cycles"], [])
        with self.receiver.database() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM operation_samples").fetchone()[0], 0)
        self.assertEqual(export_history(self.receiver.path, self.receiver_vision, self.shared), 0)

    def test_active_cycle_is_not_deletable(self):
        class ActiveWorkcell:
            def status(inner):
                return {"liveCycleId": self.cycle_id}

        self.record(self.source)
        routes = {route.name: route.endpoint for route in history_router(self.source, ActiveWorkcell()).routes}
        with self.assertRaises(HTTPException) as active:
            routes["remove_cycle"](self.cycle_id)
        self.assertEqual(active.exception.status_code, 409)

    def test_missing_evidence_retries_without_publishing_a_partial_cycle(self):
        self.record(self.source)
        self.record_vision()
        export_history(self.source.path, self.source_vision, self.shared)
        picture = next((self.shared / "evidence").glob("*.bin"))
        content = picture.read_bytes()
        picture.unlink()
        history = SharedTraceHistory(self.shared)
        with patch.dict("os.environ", {"IOT_VISION_DB": str(self.receiver_vision)}):
            with self.assertLogs("server.trace_workspace", level="WARNING"):
                history.sync(self.receiver)
            with self.receiver.database() as db:
                self.assertEqual(db.execute("SELECT count(*) FROM operation_samples").fetchone()[0], 0)
            with vision_database() as db:
                self.assertEqual(db.execute("SELECT count(*) FROM sessions").fetchone()[0], 0)
            picture.write_bytes(content)
            history.sync(self.receiver)
            self.assertEqual(read_cycle(self.receiver, self.cycle_id)["captures"][0]["sessionId"], "VIS-BOUND")
