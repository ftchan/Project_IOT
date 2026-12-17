import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import cv2
import numpy as np
from fastapi import HTTPException
from starlette.requests import Request

from server.vision import CAPACITOR_REFERENCE, COATED_CAPACITOR_REFERENCE, evaluate, image_from_bytes, longest_gap, recipe
from server.vision_api import (SHARED_PRESET_GALLERY, SHARED_PRESET_PHOTOS, database, describe_presets, evidence, initialize, open_db,
                               preset_photo, preset_photo_evidence, read_presets, read_session,
                               restore_builtin_reference, save_camera_capture, save_photo_inspection, save_preset_setting,
                               upload_reference_photo, write_preset_photo)
from server.vision_comparison import compare, compare_photo
from server.vision_profiles import capacitor_recipe


def encode(image):
    return cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 96])[1].tobytes()


class CapacitorVisionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = CAPACITOR_REFERENCE.read_bytes()
        cls.image = image_from_bytes(cls.data)
        cls.config = capacitor_recipe()
        cls.paths = [np.rint(target["pathPx"]).astype(np.int32) for target in cls.config["targets"]]

    def coated(self, *, green_gap=False, green_width=12, spill=False, residue=False):
        image = self.image.copy()
        blue, green = self.paths
        red = (25, 31, 218)
        cv2.polylines(image, [blue], False, red, 12)
        pieces = [green[:8], green[13:]] if green_gap else [green]
        cv2.polylines(image, pieces, False, red, green_width)
        if spill:
            cv2.circle(image, tuple(green[10] + [0, 17]), 15, red, -1)
        if residue:
            cv2.circle(image, (810, 727), 12, red, -1)
        return image

    def test_shared_photos_and_enabled_setting_seed_an_unconfigured_database(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "vision.sqlite3"
            initialize(path, seed_presets=True)
            with open_db(path) as db:
                settings = describe_presets(db)
                self.assertTrue(settings["enabled"])
                self.assertFalse(settings["reference"]["custom"])
                self.assertEqual(db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 0)
                for verdict, source in SHARED_PRESET_PHOTOS.items():
                    photo = preset_photo(db, verdict)
                    self.assertEqual(photo.image, source.read_bytes())
                    self.assertEqual(photo.result["status"], verdict)
                    gallery = settings["galleries"][verdict]
                    self.assertEqual(len(gallery), 8)
                    for entry in gallery[1:]:
                        filename = entry["filename"]
                        photo = preset_photo(db, verdict, entry["id"])
                        self.assertEqual(photo.image, (SHARED_PRESET_GALLERY / filename).read_bytes())
                        self.assertEqual(photo.result["status"], verdict)
                        self.assertEqual(len(photo.result["regions"]), 2)
                        for scope in [photo.result, *photo.result["regions"]]:
                            coverage = next(c for c in scope["checks"] if c["key"] == "coverage")
                            self.assertEqual(coverage["minimum"], self.config["minCoveragePct"])
                        self.assertEqual(photo.overlay, (SHARED_PRESET_GALLERY / "overlays" /
                                                       Path(filename).with_suffix(".jpg")).read_bytes())

            with patch.dict("os.environ", {"IOT_VISION_DB": str(path)}):
                request = Request({"type": "http", "headers": [(b"host", b"localhost")],
                                   "client": ("127.0.0.1", 41000)})
                self.assertEqual(preset_photo_evidence(request, "reference", "image", "builtin").body,
                                 COATED_CAPACITOR_REFERENCE.read_bytes())

    def test_recipe_refresh_updates_only_preset_analysis_once(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "vision.sqlite3"
            initialize(path)
            old = {**self.config, "minCoveragePct": 100}
            image = next(SHARED_PRESET_GALLERY.glob("OK-02-*.png")).read_bytes()
            original = evaluate(image, 2, old)
            self.assertEqual(original.result["status"], "ng")
            with open_db(path) as db:
                write_preset_photo(db, "ng", old, original, "local.png")
                db.execute("UPDATE inspection_preset_photos SET position=7, overlay=x'00'")
                before = db.execute("SELECT revision, verdict, position, filename, image FROM inspection_preset_photos").fetchone()
                db.execute("INSERT INTO inspection_preset_photo_cursor VALUES ('automatic','ng',?)", (before[0],))
                db.execute("INSERT INTO sessions VALUES ('history','pcb','files','now',?,0)", (json.dumps(old),))
                db.execute("INSERT INTO captures VALUES ('history',2,'now',?,?,?)",
                           (json.dumps(original.result), image, original.overlay))

            initialize.cache_clear()
            initialize(path)
            with open_db(path) as db:
                self.assertEqual(db.execute("SELECT revision, verdict, position, filename, image FROM inspection_preset_photos").fetchone(), before)
                self.assertEqual(db.execute("SELECT last_revision FROM inspection_preset_photo_cursor").fetchone()[0], before[0])
                photo = preset_photo(db, "ng", before[0])
                self.assertEqual(photo.matched_recipe, self.config)
                self.assertEqual(photo.result["status"], "ok")
                self.assertNotEqual(photo.overlay, bytes(1))
                self.assertEqual(json.loads(db.execute("SELECT recipe FROM sessions").fetchone()[0]), old)
                self.assertEqual(tuple(db.execute("SELECT result,image,overlay FROM captures").fetchone()),
                                 (json.dumps(original.result), image, original.overlay))
            initialize.cache_clear()
            with patch("server.vision_api.evaluate") as analyze:
                initialize(path)
                analyze.assert_not_called()

    def test_shared_setting_updates_existing_database_once(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "vision.sqlite3"
            initialize(path)
            with open_db(path) as db:
                save_preset_setting(db, False)
            initialize(path, seed_presets=True)
            with open_db(path) as db:
                settings = describe_presets(db)
                self.assertTrue(settings["enabled"])
                self.assertEqual({verdict: len(photos) for verdict, photos in settings["galleries"].items()},
                                 {"ok": 7, "ng": 7})
                save_preset_setting(db, False)

            initialize.cache_clear()
            initialize(path, seed_presets=True)
            with open_db(path) as db:
                self.assertFalse(describe_presets(db)["enabled"])

    def test_shared_gallery_keeps_local_positions_and_remembers_removed_photos(self):
        shipped_ok = next(SHARED_PRESET_GALLERY.glob("OK-01-*.png"))
        with TemporaryDirectory() as directory:
            path = Path(directory) / "vision.sqlite3"
            initialize(path)
            with open_db(path) as db:
                for filename, data in (("本机照片.jpg", SHARED_PRESET_PHOTOS["ok"].read_bytes()),
                                       ("已上传的照片.png", shipped_ok.read_bytes())):
                    write_preset_photo(db, "ok", self.config, evaluate(data, 2, self.config), filename)
                before = describe_presets(db)["galleries"]["ok"]

            initialize(path, seed_presets=True)
            with open_db(path) as db:
                after = describe_presets(db)["galleries"]
                self.assertEqual(after["ok"][:2], before)
                self.assertEqual(len(after["ok"]), 8)
                duplicate = before[1]["id"]
                removed = after["ng"][1]["id"]
                db.execute("DELETE FROM inspection_preset_photos WHERE revision IN (?, ?)", (duplicate, removed))
                remaining = describe_presets(db)["galleries"]

            initialize.cache_clear()
            initialize(path, seed_presets=True)
            with open_db(path) as db:
                self.assertEqual(describe_presets(db)["galleries"], remaining)

    def test_legacy_preset_migration_keeps_image_and_revision(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "vision.sqlite3"
            with open_db(path) as db:
                db.execute("""CREATE TABLE inspection_preset_photos (
                    verdict TEXT PRIMARY KEY, revision TEXT, recipe TEXT, result TEXT, image BLOB, overlay BLOB
                )""")
                result = {"status": "ok", "reason": "原有照片", "located": False}
                db.execute("INSERT INTO inspection_preset_photos VALUES ('ok', 'retained-id', '{}', ?, ?, ?)",
                           (json.dumps(result), self.data, self.data))
            initialize(path)
            with open_db(path) as db:
                self.assertEqual(preset_photo(db, "ok", "retained-id").image, self.data)
                self.assertEqual([photo["id"] for photo in describe_presets(db)["galleries"]["ok"]], ["retained-id"])

    def test_legacy_photo_cursor_migration_keeps_each_mode_at_the_previous_position(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "vision.sqlite3"
            with open_db(path) as db:
                db.execute("""
                    CREATE TABLE inspection_preset_photo_cursor (
                        scope TEXT NOT NULL CHECK (scope IN ('live', 'simulation')),
                        verdict TEXT NOT NULL CHECK (verdict IN ('ok', 'ng')),
                        last_revision TEXT NOT NULL,
                        PRIMARY KEY (scope, verdict)
                    )
                """)
                db.executemany("INSERT INTO inspection_preset_photo_cursor VALUES (?, ?, ?)", [
                    ("live", "ok", "ok-photo"), ("live", "ng", "ng-photo"), ("simulation", "ng", "sim-photo"),
                ])

            initialize(path)
            with open_db(path) as db:
                self.assertEqual([tuple(row) for row in db.execute("""
                    SELECT scope, verdict, last_revision FROM inspection_preset_photo_cursor ORDER BY scope, verdict
                """)], [
                    ("automatic", "ng", "ng-photo"), ("automatic", "ok", "ok-photo"),
                    ("manual", "ng", "ng-photo"), ("manual", "ok", "ok-photo"),
                    ("simulation", "ng", "sim-photo"),
                ])

    def test_reference_and_transformed_capture_follow_the_board(self):
        matrix = cv2.getRotationMatrix2D((960, 540), 4, .90)
        matrix[:, 2] += (37, -18)
        photo = cv2.warpAffine(self.coated(), matrix, self.image.shape[1::-1])
        result = evaluate(encode(photo), 2, recipe()).result
        self.assertEqual(result["status"], "ok")
        self.assertEqual([region["status"] for region in result["regions"]], ["ok", "ok"])
        expected_board = cv2.transform(np.float32([self.config["boardCornersPx"]]), matrix)[0]
        np.testing.assert_allclose(result["pose"]["boardCornersPx"], expected_board, atol=4)
        for region, target in zip(self.config["targets"], result["pose"]["targetPaths"]):
            expected_path = cv2.transform(np.float32([region["pathPx"]]), matrix)[0]
            np.testing.assert_allclose(target["pathPx"], expected_path, atol=4)

    def test_regional_defects_and_board_residue(self):
        for kwargs, key in [
            ({"green_gap": True}, "gap"),
            ({"green_width": 30}, "thick"),
            ({"spill": True}, "spill"),
            ({"residue": True}, "residue"),
        ]:
            with self.subTest(key=key):
                result = evaluate(encode(self.coated(**kwargs)), 2, self.config).result
                self.assertEqual(result["status"], "ng")
                blue, green = result["regions"]
                self.assertEqual(blue["status"], "ok")
                if key == "residue":
                    self.assertEqual(green["status"], "ok")
                    checks = result["checks"]
                else:
                    self.assertEqual(green["status"], "ng")
                    checks = green["checks"]
                self.assertEqual(next(c["state"] for c in checks if c["key"] == key), "fail")

    def test_uncoated_and_obscured_capacitors_cannot_pass(self):
        dry = evaluate(self.data, 2, recipe()).result
        self.assertEqual(dry["status"], "ng")
        self.assertEqual([r["glue"]["coveragePct"] for r in dry["regions"]], [0.0, 0.0])
        self.assertEqual(dry["glue"]["residueAreaPx2"], 0)
        covered = self.coated()
        cv2.rectangle(covered, (1215, 453), (1290, 525), (82, 82, 82), -1)
        result = evaluate(encode(covered), 2, self.config).result
        self.assertEqual(result["status"], "ng")
        self.assertIsNone(result["glue"])

    def test_open_arc_does_not_merge_uncoated_ends(self):
        covered = np.array([False, False, True, True, True, False, False, False])
        self.assertEqual(longest_gap(covered, closed=False)[0], 3)
        self.assertEqual(longest_gap(covered, closed=True)[0], 5)

    def test_single_upload_and_camera_archive_use_the_detected_recipe(self):
        with TemporaryDirectory() as directory, patch.dict("os.environ", {
            "IOT_VISION_DB": str(Path(directory) / "vision.sqlite3"),
        }):
            after = encode(self.coated())
            uploaded = save_photo_inspection(after, "files", "CAP-TEST")
            self.assertEqual(uploaded["recipe"]["id"], self.config["id"])
            self.assertEqual(read_session(uploaded["id"]), uploaded)
            shot, = uploaded["captures"]
            self.assertEqual(shot["status"], "ok")
            self.assertTrue(shot["located"])
            self.assertEqual(len(shot["pose"]["boardVisibleEdgesPx"]), 2)
            self.assertEqual(len(shot["pose"]["targetPaths"]), 2)
            self.assertNotEqual(evidence(uploaded["id"], shot["sequence"], "overlay").body, after)
            camera = save_camera_capture(after)
            self.assertEqual(camera["recipe"]["id"], self.config["id"])
            self.assertEqual(camera["captures"][0]["regions"], shot["regions"])
            comparison = compare_photo(after, "minSaturation", 110)
            self.assertEqual(comparison["trials"][0]["regions"], camera["captures"][0]["regions"])

    def test_custom_reference_replaces_registration_and_pins_historical_comparison(self):
        def request(data=b""):
            async def receive():
                return {"type": "http.request", "body": data}

            return Request({"type": "http", "headers": [(b"content-type", b"image/jpeg"), (b"host", b"localhost")],
                            "client": ("127.0.0.1", 41000)}, receive)

        matrix = cv2.getRotationMatrix2D((960, 540), -5, .91)
        matrix[:, 2] += (-24, 16)
        reference = encode(cv2.warpAffine(self.image, matrix, self.image.shape[1::-1]))
        with TemporaryDirectory() as directory, patch.dict("os.environ", {
            "IOT_VISION_DB": str(Path(directory) / "vision.sqlite3"),
        }):
            builtin = read_presets(request())["reference"]
            self.assertFalse(builtin["custom"])
            settings = asyncio.run(upload_reference_photo(request(reference)))
            self.assertFalse(settings["enabled"])
            self.assertTrue(settings["reference"]["custom"])
            self.assertTrue(settings["reference"]["glueLocated"])
            reference_id = settings["reference"]["imageUrl"].split("?v=")[1]
            self.assertEqual(read_presets(request()), settings)
            self.assertEqual(preset_photo_evidence(request(), "reference", "image", reference_id).body, reference)

            with patch("server.vision_api.capacitor_recipe", return_value={**self.config, "minCoveragePct": 88}):
                initialize.cache_clear()
                updated = read_presets(request())["reference"]
                self.assertEqual(updated["imageUrl"], settings["reference"]["imageUrl"])
                self.assertEqual(next(c["minimum"] for c in updated["checks"] if c["key"] == "coverage"), 88)
            initialize.cache_clear()

            blank = encode(np.zeros_like(self.image))
            with self.assertRaises(HTTPException) as rejected:
                asyncio.run(upload_reference_photo(request(blank)))
            self.assertEqual(rejected.exception.status_code, 422)
            self.assertEqual(read_presets(request()), settings)

            after = encode(self.coated())
            session = save_camera_capture(after)
            self.assertEqual(session["captures"][0]["status"], "ok")
            with database() as db:
                stored_recipe = db.execute("SELECT recipe FROM sessions WHERE id = ?", (session["id"],)).fetchone()[0]
            self.assertEqual(json.loads(stored_recipe)["referenceId"], reference_id)
            self.assertEqual(restore_builtin_reference(request())["reference"], builtin)
            comparison = asyncio.run(compare(request(), "minSaturation", 110, "record", session["id"]))
            self.assertEqual(comparison["recipe"]["referenceId"], reference_id)
            self.assertEqual(comparison["trials"][0]["regions"], session["captures"][0]["regions"])


if __name__ == "__main__":
    unittest.main()
