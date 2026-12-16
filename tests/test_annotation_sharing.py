"""Exercise two workstations using only the files exchanged through Git."""

import hashlib
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi import HTTPException

from server import annotation_api as api, annotation_sharing, defect_api, vision_api
from server.vision import CAPACITOR_REFERENCE, COATED_CAPACITOR_REFERENCE
from server.vision_profiles import capacitor_recipe


class SharingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dry = CAPACITOR_REFERENCE.read_bytes()
        cls.coated = COATED_CAPACITOR_REFERENCE.read_bytes()
        cls.dry_marks = {
            "board": capacitor_recipe()["boardCornersPx"],
            "blue": {"x": 630, "y": 348, "r": 74},
            "green": {"x": 1382, "y": 384, "r": 96},
        }

    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))

    def shared(self, name):
        return self.root / name / "shared" / "vision-training"

    def station(self, name):
        return patch.dict(os.environ, {
            "IOT_VISION_DB": str(self.root / name / "var" / "vision.sqlite3"),
            "IOT_VISION_TRAINING_DIR": str(self.shared(name)),
        })

    def pull(self):
        # The checkout changes but the recipient keeps its own database.
        if self.shared("B").exists():
            shutil.rmtree(self.shared("B"))
        shutil.copytree(self.shared("A"), self.shared("B"))

    def files(self, name):
        root = self.shared(name)
        return {p.relative_to(root): hashlib.sha256(p.read_bytes()).digest()
                for p in root.rglob("*") if p.is_file()}

    def test_maintenance_rolls_back_defects_and_syncs_sample_changes(self):
        with self.station("A"):
            api.add_examples()
            item = defect_api.images()[0]
            defect_api.save(item["id"], defect_api.Annotation(
                digest=item["digest"], revision=0, split="train",
                strokes=[{"label": 1, "width": .05, "points": [[.5, .5]]}]))
            reset = api.SampleMaintenance(confirmation="重置全部标注", snapshot=api.maintenance_preview()["snapshot"])
            before = self.files("A")
            with patch.object(annotation_sharing, "publish", side_effect=OSError("write failed")):
                with self.assertRaises(HTTPException):
                    api.maintain_samples(reset)
            self.assertEqual(self.files("A"), before)
            self.assertEqual(api.maintenance_preview()["snapshot"], reset.snapshot)
        self.pull()
        with self.station("B"):
            self.assertTrue(api.dataset()["samples"][0]["marks"])
        with self.station("A"):
            api.maintain_samples(reset)
        self.pull()
        with self.station("B"):
            items = api.dataset()["samples"]
            self.assertEqual(len(items), 2)
            self.assertTrue(all(not item["marks"] for item in items))
            self.assertTrue(all(not item["strokes"] for item in defect_api.images()))
        with self.station("A"):
            api.maintain_samples(api.SampleMaintenance(
                confirmation="清空标注图片", snapshot=api.maintenance_preview()["snapshot"]))
        self.pull()
        with self.station("B"):
            self.assertEqual(api.dataset()["samples"], [])

    def test_experiment_keeps_split_parameters_and_predictions_on_another_station(self):
        with self.station("A"):
            dry, coated = api.add_examples()["samples"]
            selection = [(coated["id"], 1, "train"), (dry["id"], 1, "validation")]
            api.train(api.ExperimentRequest(selection=selection, options={"margin": 5, "maxFeatures": 2000}))
            original = api.activate(1)
            marks = api.try_model(1, self.dry)
        self.pull()
        with self.station("B"):
            restored = api.dataset()
            self.assertIsNone(restored["sharing"]["error"])
            for key in ("samples", "history", "model", "active"):
                self.assertEqual(restored[key], original[key])
            self.assertEqual(api.try_model(1, self.dry), marks)
            self.assertEqual(api.replay(1)["first"]["id"], coated["id"])

    def test_custom_database_is_isolated_until_sharing_is_enabled_for_an_existing_dataset(self):
        default = self.root / "default" / "shared" / "vision-training"
        with patch.object(annotation_sharing, "DEFAULT_DIR", default), self.station("A"):
            del os.environ["IOT_VISION_TRAINING_DIR"]
            api.save("example", api.Edit(revision=0, marks=api.EXAMPLE["marks"]))
            api.train()
            existing = api.activate(1)
            self.assertFalse(api.dataset()["sharing"]["enabled"])
            self.assertFalse(default.exists())
            self.assertFalse(self.shared("A").exists())

            # The first load after opting in should publish existing data without another edit.
            os.environ["IOT_VISION_TRAINING_DIR"] = str(self.shared("A"))
            enabled = api.dataset()["sharing"]
            self.assertTrue(enabled["enabled"])
            self.assertIsNone(enabled["error"])
            self.assertFalse(default.exists())
        self.pull()
        with self.station("B"):
            restored = api.dataset()
            for key in ("samples", "model", "active", "history"):
                self.assertEqual(restored[key], existing[key])

    def test_fresh_checkout_restores_all_versions_and_active_model_without_retraining(self):
        with self.station("A"):
            first = api.save("example", api.Edit(revision=0, marks=api.EXAMPLE["marks"]))
            second = api.upload(self.dry, "涂胶前.jpg", "camera")
            api.save(second["id"], api.Edit(revision=0, marks=self.dry_marks))
            for _ in range(3):
                api.train()
            published = api.activate(1)
            self.assertEqual([row["version"] for row in published["history"]], [3, 2, 1])
            self.assertEqual(published["active"], 1)
            self.assertEqual(published["model"]["version"], 3)

        files = self.files("A")
        self.assertIn(Path("manifest.json"), files)
        for folder in ("images", "annotations", "models", "history"):
            self.assertTrue(any(path.parts[0] == folder for path in files), folder)
        self.assertFalse(any(".sqlite" in path.name for path in files))
        self.pull()
        with self.station("B"), patch.object(api.annotation_model, "train", side_effect=AssertionError):
            for _ in range(2):
                restored = api.dataset()
                self.assertTrue(restored["sharing"]["enabled"])
                self.assertIsNone(restored["sharing"]["error"])
                for key in ("samples", "model", "active", "history"):
                    self.assertEqual(restored[key], published[key])
            self.assertEqual(api.read_image(first["id"]).body, self.coated)
            self.assertEqual(api.read_image(second["id"]).body, self.dry)
            for version in (1, 2, 3):
                self.assertEqual(set(api.try_model(version, self.dry)["marks"]), {"board", "blue", "green"})
            self.assertEqual(self.files("B"), files)
        with self.station("A"):
            api.activate(0)
        self.pull()
        with self.station("B"):
            state = api.dataset()
            self.assertIsNone(state["active"])
            self.assertEqual(state["history"], published["history"])

    def test_edits_and_deletion_preserve_unrelated_local_data(self):
        with self.station("B"):
            local = api.upload(self.coated, "本机独有.png", "files")
            with vision_api.database() as db:
                db.execute("INSERT INTO sessions(id, workpiece, source, created, recipe) VALUES (?,?,?,?,?)",
                           ("local", "工件", "camera", "2026-12-01", "{}"))
                db.execute("INSERT INTO captures VALUES (?,?,?,?,?,?)",
                           ("local", 1, "2026-12-01", "{}", b"original", b"overlay"))
        with self.station("A"):
            remote = api.upload(self.dry, "相机.jpg", "camera")
        self.pull()
        with self.station("B"):
            self.assertCountEqual(api.dataset()["samples"], [local, remote])
        with self.station("A"):
            draft = api.save(remote["id"], api.Edit(revision=0, marks={"board": [[200, 100]]}))
        self.pull()
        with self.station("B"):
            self.assertCountEqual(api.dataset()["samples"], [local, draft])
        with self.station("A"):
            api.delete(remote["id"], draft["revision"])
        self.pull()
        with self.station("B"):
            self.assertEqual(api.dataset()["samples"], [local])
            with vision_api.database() as db:
                row = db.execute("SELECT image, overlay FROM captures WHERE session_id = 'local'").fetchone()
                self.assertEqual(tuple(row), (b"original", b"overlay"))

    def test_conflicting_edits_at_the_same_revision_dont_discard_local_marks(self):
        with self.station("A"):
            item = api.upload(self.dry, "相机.jpg", "camera")
        self.pull()
        with self.station("B"):
            self.assertEqual(api.dataset()["samples"], [item])
            local = api.save(item["id"], api.Edit(revision=0, marks={"board": [[200, 200]]}))
        with self.station("A"):
            api.save(item["id"], api.Edit(revision=0, marks={"board": [[210, 200]]}))
        self.pull()
        with self.station("B"):
            files = self.files("B")
            state = api.dataset()
            self.assertTrue(state["sharing"]["error"])
            self.assertEqual(state["samples"], [local])
            self.assertEqual(self.files("B"), files)

    def test_first_workstation_preview_uses_shared_model_before_opening_lens(self):
        with self.station("A"):
            api.save("example", api.Edit(revision=0, marks=api.EXAMPLE["marks"]))
            api.train()
            api.activate(1)
        self.pull()
        # Do not let a successful fallback to the built-in reference mask a missing import.
        with self.station("B"), patch.object(vision_api, "locate_preview", side_effect=AssertionError):
            result = vision_api._preview_frame(self.dry, None)
            self.assertEqual(len(result["capacitors"]), 2)
            with vision_api.database() as db:
                self.assertTrue(vision_api.active_model(db))

    def test_running_preview_notices_new_checkout_and_skips_repeated_imports(self):
        with self.station("A"):
            api.save("example", api.Edit(revision=0, marks=api.EXAMPLE["marks"]))
            api.train()
            api.activate(1)
        with self.station("B"):
            with vision_api.database() as db:
                self.assertIsNone(vision_api.active_model(db))
            self.pull()
            with patch.object(vision_api, "locate_preview", side_effect=AssertionError):
                self.assertEqual(len(vision_api._preview_frame(self.dry, None)["capacitors"]), 2)
                with patch.object(annotation_sharing, "refresh", side_effect=AssertionError):
                    self.assertEqual(len(vision_api._preview_frame(self.dry, None)["capacitors"]), 2)

    def test_reimporting_a_removed_photo_while_sharing_is_off_keeps_the_image(self):
        with self.station("A"):
            item = api.upload(self.dry, "原图.jpg", "camera")
            with patch.dict(os.environ, {"IOT_VISION_TRAINING_DIR": ""}):
                api.delete(item["id"], item["revision"])
                new_item = api.upload(self.dry, "重新采集.jpg", "files")
            saved = api.save(new_item["id"], api.Edit(revision=0, marks=self.dry_marks))
        self.pull()
        with self.station("B"):
            self.assertEqual(api.dataset()["samples"], [saved])
            self.assertEqual(api.read_image(saved["id"]).body, self.dry)

    def test_broken_asset_with_unchanged_manifest_blocks_publication(self):
        with self.station("A"):
            item = api.upload(self.dry, "frame.jpg", "camera")
            api.dataset()
            photo, = (self.shared("A") / "images").glob("*.jpg")
            photo.write_bytes(b"broken")
            before = self.files("A")
            with self.assertRaises(HTTPException) as caught:
                api.save(item["id"], api.Edit(revision=0, marks=self.dry_marks))
            self.assertEqual(caught.exception.status_code, 409)
            self.assertEqual(self.files("A"), before)
            photo.write_bytes(self.dry)
            restored = api.dataset()
            self.assertIsNone(restored["sharing"]["error"])
            self.assertEqual(restored["samples"], [item])

    def test_partial_checkout_never_replaces_a_working_model_and_can_be_retried(self):
        with self.station("A"):
            first = api.upload(self.dry, "sample.jpg", "files")
            first = api.save(first["id"], api.Edit(revision=0, marks=self.dry_marks))
            api.train()
            previous = api.activate(1)
        self.pull()
        with self.station("B"):
            self.assertEqual(api.dataset()["active"], 1)
        old_files = self.files("B")
        with self.station("A"):
            changed = {**first["marks"], "blue": {**first["marks"]["blue"], "r": 76}}
            api.save(first["id"], api.Edit(revision=first["revision"], marks=changed))
            api.save("example", api.Edit(revision=0, marks=api.EXAMPLE["marks"]))
            api.train()
            published = api.activate(2)
        changes = [p for p, digest in self.files("A").items() if old_files.get(p) != digest]
        for folder in ("images", "annotations", "history", "models"):
            self.assertTrue(any(p.parts[0] == folder for p in changes), folder)
        for relative in changes:
            with self.subTest(file=relative), self.station("B"):
                self.pull()
                (self.shared("B") / relative).write_bytes(b"truncated")
                rejected = api.dataset()
                self.assertTrue(rejected["sharing"]["error"])
                for key in ("samples", "active", "history"):
                    self.assertEqual(rejected[key], previous[key])
        self.pull()
        with self.station("B"):
            repaired = api.dataset()
            self.assertIsNone(repaired["sharing"]["error"])
            for key in ("samples", "active", "history"):
                self.assertEqual(repaired[key], published[key])


if __name__ == "__main__":
    unittest.main()
