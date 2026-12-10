import asyncio
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from unittest import TestCase

from fastapi import HTTPException
from starlette.requests import Request

from scripts.scene_workspace import share
from server.workspace import DraftPlan, LegacyWorkspace, Publish, WorkspaceStore, bundle_digest, encode, workspace_router


def bundle(revision, files=None):
    return {"document": {"schemaVersion": 1, "sceneRevision": revision, "units": "m", "coordinateSystem": "Y_UP",
                         "name": f"工作台 {revision}", "assets": [], "instances": [], "anchors": []}, "files": files or {}}


class WorkspaceTest(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "metadata" / "workspace.sqlite3"
        self.models = Path(temp.name) / "originals"
        self.store = WorkspaceStore(self.path, self.models)
        routes = {route.name: route.endpoint for route in workspace_router(self.store).routes}
        self.upload = routes["write_model"]
        self.download = routes["read_model"]

    def put_file(self, digest, content):
        async def receive():
            return {"type": "http.request", "body": content, "more_body": False}
        request = Request({"type": "http", "headers": []}, receive)
        return asyncio.run(self.upload(digest, request))

    def test_migration_preserves_both_versions_plan_and_exact_model_on_disk(self):
        original = b"glTF\x00\xff" + b"original model bytes" * 20
        digest = sha256(original).hexdigest()
        self.put_file(digest, original)
        self.put_file(digest, original)
        revisions = {"active": bundle(9, {"arm": digest}), "previous": bundle(8, {"motor": digest}),
                     "defaultLayoutVersion": 4}
        plan = [{"stage": "transfer", "input": "I0.1", "output": ""}]
        source = LegacyWorkspace(origin="http://127.0.0.1:5173", revisions=revisions, workPlan=plan)
        self.assertEqual(self.store.import_legacy(source)["status"], "imported")
        reopened = WorkspaceStore(self.path, self.models)
        saved = reopened.read()
        self.assertEqual((saved["revisions"], saved["workPlan"], saved["version"]), (revisions, plan, 1))
        self.assertEqual(list(self.models.iterdir()), [self.models / f"{digest}.glb"])
        self.assertEqual(Path(self.download(digest).path).read_bytes(), original)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(json.loads(db.execute("SELECT payload FROM workspace_imports").fetchone()[0]),
                             {"revisions": revisions, "workPlan": plan})
            self.assertEqual(db.execute("SELECT typeof(revisions), typeof(work_plan) FROM workspace").fetchone(),
                             ("text", "text"))

        changed = reopened.publish(Publish(version=1, active=bundle(9), baseline=revisions["active"], defaultLayoutVersion=5))
        self.assertEqual(changed, {"version": 2, "sceneRevision": 10})
        self.assertEqual(reopened.import_legacy(source)["status"], "alreadyImported")
        self.assertIsNone(reopened.read()["workPlan"])
        self.assertEqual(reopened.read()["revisions"]["previous"], revisions["active"])
        # Re-publish the previous scene using the normal rollback path.
        current = reopened.read()["revisions"]
        reopened.publish(Publish(version=2, active=current["previous"], baseline=current["active"], defaultLayoutVersion=5))
        self.assertEqual(reopened.read()["revisions"]["active"]["files"], {"arm": digest})

    def test_missing_or_invalid_model_cannot_commit_or_damage_existing_file(self):
        original = b"custom GLB bytes"
        digest = sha256(original).hexdigest()
        source = LegacyWorkspace(origin="local", revisions={"active": bundle(2, {"robot": digest})}, workPlan=[])
        with self.assertRaises(HTTPException) as failure:
            self.store.import_legacy(source)
        self.assertEqual(failure.exception.status_code, 409)
        self.assertEqual(self.store.read()["version"], 0)
        self.put_file(digest, original)
        with self.assertRaises(HTTPException) as failure:
            self.put_file(digest, b"damaged")
        self.assertEqual(failure.exception.status_code, 422)
        self.assertEqual(list(self.models.iterdir()), [self.models / f"{digest}.glb"])
        self.assertEqual(Path(self.download(digest).path).read_bytes(), original)
        self.store.import_legacy(source)
        self.assertEqual(self.store.read()["workPlan"], [])

    def test_late_import_stale_writer_and_retry_preserve_current_workspace(self):
        self.store.save_plan(DraftPlan(version=0, workPlan=[]))
        source = LegacyWorkspace(origin="other profile", revisions={"active": bundle(6)},
                                 workPlan=[{"stage": "inspect", "input": "", "output": "Q1.0"}])
        receipt = self.store.import_legacy(source)
        self.assertEqual(receipt["status"], "archived")
        state = self.store.read()
        self.assertEqual((state["version"], state["workPlan"], state["revisions"]["active"]), (2, [], bundle(6)))
        with self.assertRaises(HTTPException) as conflict:
            self.store.publish(Publish(version=1, active=bundle(7), baseline=bundle(6), defaultLayoutVersion=5))
        self.assertEqual(conflict.exception.status_code, 409)
        self.assertEqual(self.store.read(), state)
        self.assertEqual(self.store.import_legacy(source)["id"], receipt["id"])
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM workspace_imports").fetchone()[0], 1)


class SharedWorkspaceTest(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.snapshot = self.root / "scene-workspace.json"
        self.trace_index = self.root / "trace-history" / "index.json"
        self.trace_index.parent.mkdir()
        self.shared_models = self.root / "shared-models"
        self.store = self.machine("first")

    def machine(self, name):
        return WorkspaceStore(self.root / name / "workspace.sqlite3", self.root / name / "models",
                              shared_path=self.snapshot, shared_models=self.shared_models)

    def checkout(self, active, previous=None, supersedes=()):
        data = {"active": active, "defaultLayoutVersion": 8, "supersedes": list(supersedes)}
        if previous:
            data["previous"] = previous
        self.snapshot.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

    def test_fresh_machine_and_existing_database_follow_a_pull_and_archive_the_local_plan(self):
        self.checkout(bundle(21), bundle(20))
        first = self.store.read()
        self.assertEqual(first["revisions"]["active"], bundle(21))
        self.assertEqual(self.machine("fresh").read()["revisions"], first["revisions"])
        self.assertEqual(self.store.read(), first)
        plan = [{"stage": "inspect", "input": "M10.7", "output": "Q1.5"}]
        saved = self.store.save_plan(DraftPlan(version=first["version"], workPlan=plan))

        self.checkout(bundle(24), bundle(23))
        with self.assertRaises(HTTPException) as stale:
            self.store.publish(Publish(version=saved["version"], active=bundle(21), baseline=bundle(21), defaultLayoutVersion=8))
        self.assertEqual(stale.exception.status_code, 409)
        updated = self.store.read()
        self.assertEqual(updated["revisions"], self.machine("after-pull").read()["revisions"])
        self.assertEqual(updated["revisions"]["previous"], bundle(23))
        self.assertIsNone(updated["workPlan"])
        with closing(sqlite3.connect(self.store.path)) as db:
            payload = json.loads(db.execute("SELECT payload FROM workspace_imports WHERE origin='scene-sync'").fetchone()[0])
        self.assertEqual(payload["workPlan"], plan)

    def test_database_copied_before_sync_can_skip_shared_releases(self):
        old_store = WorkspaceStore(self.store.path, self.store.models)
        old_store.import_legacy(LegacyWorkspace(origin="old checkout", revisions={"active": bundle(19)}))
        self.checkout(bundle(21), bundle(20), [bundle_digest(bundle(19))])
        self.assertEqual(self.store.read()["revisions"]["active"], bundle(21))

    def test_same_revision_with_independent_changes_is_replaced_and_archived_on_pull(self):
        self.checkout(bundle(21), bundle(20))
        base = self.store.read()
        local = bundle(21)
        local["document"]["name"] = "本机标定"
        self.store.publish(Publish(version=base["version"], active=local, baseline=bundle(21), defaultLayoutVersion=8))
        local["document"]["sceneRevision"] = 22
        self.assertNotIn("notice", self.store.read())
        self.assertEqual(self.store.read()["revisions"]["active"], local)

        self.checkout(bundle(22), bundle(21))
        self.assertEqual(self.store.read()["revisions"]["active"], bundle(22))
        with closing(sqlite3.connect(self.store.path)) as db:
            saved = json.loads(db.execute("SELECT payload FROM workspace_imports WHERE origin='scene-sync'").fetchone()[0])
        self.assertEqual(saved["revisions"]["active"], local)

    def test_trace_changes_leave_the_local_layout_in_place_and_the_authors_plan_still_publishes(self):
        self.checkout(bundle(21), bundle(20))
        peer = self.machine("peer")
        base = peer.read()
        peer.publish(Publish(version=base["version"], active=bundle(21), baseline=bundle(21), defaultLayoutVersion=8))
        local_publication = peer.read(synchronize=False)
        self.trace_index.write_text('{"schemaVersion":1,"cycles":{},"deleted":[]}', encoding="utf-8")
        self.assertEqual(peer.read(), local_publication)

        author = self.store.read()
        plan = [{"stage": "inspect", "input": "M10.7", "output": "Q1.5"}]
        self.store.save_plan(DraftPlan(version=author["version"], workPlan=plan))
        self.assertEqual(share(self.store), 21)
        self.assertEqual(peer.read()["workPlan"], plan)

    def test_legacy_combined_fingerprint_upgrades_without_replacing_a_local_publication(self):
        self.checkout(bundle(21), bundle(20))
        base = self.store.read()
        self.store.publish(Publish(version=base["version"], active=bundle(21), baseline=bundle(21), defaultLayoutVersion=8))
        self.trace_index.write_text('{"schemaVersion":1,"cycles":{},"deleted":[]}', encoding="utf-8")
        encoded = encode({"revisions": base["revisions"], "workPlan": base["workPlan"]}).encode()
        old_digest = sha256(encoded + b"\0" + self.trace_index.read_bytes()).hexdigest()
        with self.store.database(write=True) as db:
            db.execute("UPDATE workspace_shared_base SET active_digest=?", (old_digest,))
        previous = self.store.read(synchronize=False)
        self.assertEqual(self.store.read(), previous)
        self.trace_index.write_text("changed index", encoding="utf-8")
        self.assertEqual(self.store.read(), previous)

    def test_share_transfers_models_and_rejects_a_corrupt_model_before_updating(self):
        self.checkout(bundle(21))
        other = self.machine("receiver")
        before = other.read()
        base = self.store.read()
        content = b"custom GLB bytes"
        digest = sha256(content).hexdigest()
        name = f"{digest}.glb"
        (self.store.models / name).write_bytes(content)
        self.store.publish(Publish(version=base["version"], active=bundle(21, {"arm": digest}),
                                   baseline=bundle(21), defaultLayoutVersion=8))
        self.assertEqual(share(self.store), 22)
        self.assertEqual((self.shared_models / name).read_bytes(), content)
        shared = self.snapshot.read_bytes()
        self.assertEqual(share(self.store), 22)
        self.assertEqual(self.snapshot.read_bytes(), shared)

        (self.shared_models / name).write_bytes(b"corrupt checkout")
        failed = other.read()
        self.assertEqual(failed["revisions"], before["revisions"])
        self.assertIn("校验失败", failed["notice"])
        self.assertFalse((other.models / name).exists())
        self.assertEqual(share(self.store), 22)
        self.assertEqual(other.read()["revisions"], self.store.read()["revisions"])
        self.assertEqual((other.models / name).read_bytes(), content)
