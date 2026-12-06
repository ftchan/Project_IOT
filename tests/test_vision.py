import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import cv2
import numpy as np
from fastapi import HTTPException

from server.vision import SAMPLES, adjudicate, evaluate, image_quality, measure_glue, recipe
from server.vision_api import (database, evidence, insert_session, list_sessions, monitor_inspection, put_capture,
                               read_session, save_camera_capture, save_photo_inspection)


def board_scene(populated=None):
    image = np.full((480, 760, 3), (137, 143, 146), np.uint8)
    for y in range(8, 480, 20):
        cv2.line(image, (0, y), (759, y + 7), (91, 96, 100), 2)
    cv2.rectangle(image, (181, 29), (225, 459), (157, 154, 152), -1)
    cv2.ellipse(image, (621, 329), (131, 43), -26, 0, 360, (79, 122, 183), -1)
    cv2.ellipse(image, (128, 381), (114, 38), -62, 0, 360, (91, 124, 164), -1)
    if populated is None:
        return image, None

    board = np.full((270, 490, 3), (190, 205, 218), np.uint8)
    if populated:
        cv2.rectangle(board, (160, 14), (315, 145), (28, 30, 33), -1)
        cv2.rectangle(board, (190, 19), (274, 140), (47, 167, 190), -1)
        for x, y, radius in [(96, 91, 32), (380, 96, 42), (277, 192, 23), (71, 205, 14)]:
            cv2.circle(board, (x, y), radius, (100, 50, 21), -1)
            cv2.circle(board, (x, y), radius - 8, (175, 181, 186), -1)
            cv2.line(board, (x - 11, y - 5), (x + 12, y + 9), (85, 91, 96), 2)
        for x, y in [(38, 48), (359, 31), (313, 183), (189, 229), (72, 146), (396, 232)]:
            cv2.rectangle(board, (x, y), (x + 33, y + 12), (61, 113, 54), -1)
            cv2.putText(board, "R23", (x, y + 29), cv2.FONT_HERSHEY_SIMPLEX, 0.32, (47, 79, 97), 1)

    corners = np.float32([[94, 132], [615, 67], [651, 350], [121, 417]])
    source = np.float32([[0, 0], [489, 0], [489, 269], [0, 269]])
    cv2.warpPerspective(board, cv2.getPerspectiveTransform(source, corners), image.shape[1::-1],
                        dst=image, borderMode=cv2.BORDER_TRANSPARENT)
    return image, corners


class VisionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.config = recipe()
        cls.before = SAMPLES[1].read_bytes()
        cls.after = SAMPLES[2].read_bytes()

    def test_rotated_reference_matches_both_photos(self):
        first = evaluate(self.before, 1, self.config)
        second = evaluate(self.after, 2, self.config)
        self.assertEqual(first.result["status"], "located")
        self.assertLess(first.result["pose"]["angleDeg"], -80)
        self.assertLess(abs(second.result["pose"]["angleDeg"]), 5)
        self.assertGreater(second.result["pose"]["inliers"], 100)
        self.assertTrue(second.result["glue"]["presence"])
        self.assertGreater(second.result["glue"]["coveragePct"], 70)
        self.assertEqual(second.result["status"], "ng")
        gap = next(check for check in second.result["checks"] if check["key"] == "gap")
        self.assertEqual(gap["state"], "fail")
        self.assertGreater(gap["value"], gap["maximum"])
        self.assertNotEqual(second.image, second.overlay)

    def test_uncoated_reference_not_misclassified_as_glue(self):
        outcome = evaluate(self.before, 2, self.config).result
        self.assertTrue(outcome["located"])
        self.assertFalse(outcome["glue"]["presence"])
        self.assertIsNone(outcome["glue"]["widthMedianPx"])
        self.assertEqual(outcome["status"], "ng")

    def test_in_range_bead_and_inconclusive_images(self):
        outline = np.float32([[100, 80], [220, 80], [220, 200], [100, 200]])
        image = np.full((300, 350, 3), 165, np.uint8)
        cv2.polylines(image, [outline.astype(np.int32)], True, (20, 24, 220), 12)
        measured, _ = measure_glue(image, outline, self.config)
        quality = image_quality(image, outline, self.config)
        self.assertEqual(adjudicate(measured, quality, self.config)[0], "ok")
        self.assertEqual(adjudicate({**measured, "widthP10Px": None}, quality, self.config)[0], "ng")
        for uncertain in (np.full_like(image, 255), np.zeros_like(image), np.full_like(image, 165)):
            q = image_quality(uncertain, outline, self.config)
            self.assertEqual(adjudicate(measured, q, self.config)[0], "ng")
        self.assertEqual(evaluate(self.before, 2, {k: v for k, v in self.config.items() if k != "imageQuality"}).result["status"], "ng")

    def test_disconnected_glue_and_overflow(self):
        outline = np.float32([[100, 80], [220, 80], [220, 200], [100, 200]])
        image = np.full((300, 350, 3), 215, np.uint8)
        cv2.polylines(image, [outline.astype(np.int32)], True, (20, 24, 220), 12)
        cv2.rectangle(image, (132, 70), (174, 91), (215, 215, 215), -1)
        cv2.circle(image, (230, 157), 16, (20, 24, 220), -1)
        cv2.circle(image, (280, 60), 9, (20, 24, 220), -1)
        measured, _ = measure_glue(image, outline, self.config)
        self.assertTrue(measured["presence"])
        self.assertGreater(measured["longestGapPx"], self.config["maxGapPx"])
        self.assertGreater(measured["spillAreaPx2"], self.config["maxOutsidePixels"])
        self.assertGreater(measured["residueAreaPx2"], self.config["maxOutsidePixels"])
        self.assertGreater(measured["widthMedianPx"], 0)

    def test_uniform_blank_is_ng_without_a_board_location(self):
        ok, encoded = cv2.imencode(".jpg", np.full((420, 630, 3), 200, np.uint8))
        self.assertTrue(ok)
        result = evaluate(encoded.tobytes(), 1, self.config).result
        self.assertFalse(result["located"])
        self.assertEqual(result["status"], "ng")

    def test_light_populated_board_gets_an_outline_without_a_matching_recipe(self):
        image, expected = board_scene(populated=True)
        captures = ((1, "located", image, expected),
                    (2, "ng", image[60:, 82:], expected - np.float32([82, 60])))
        for sequence, status, frame, expected_corners in captures:
            with self.subTest(sequence=sequence):
                data = cv2.imencode(".png", frame)[1].tobytes()
                evaluation = evaluate(data, sequence, self.config)
                result = evaluation.result
                self.assertEqual(result["status"], status)
                self.assertTrue(result["located"])
                self.assertIsNone(result["glue"])
                self.assertNotEqual(evaluation.image, evaluation.overlay)
                pose = result["pose"]
                self.assertEqual(pose["method"], "outline")
                self.assertNotIn("targetCenterPx", pose)
                found = np.float32(pose["boardCornersPx"])
                intersection, _ = cv2.intersectConvexConvex(expected_corners, found)
                union = cv2.contourArea(expected_corners) + cv2.contourArea(found) - intersection
                self.assertGreater(intersection / union, 0.9)

    def test_outline_rejects_metal_rails_and_a_plain_light_rectangle(self):
        for populated in (None, False):
            with self.subTest(populated=populated):
                image, _ = board_scene(populated)
                data = cv2.imencode(".png", image)[1].tobytes()
                result = evaluate(data, 1, self.config).result
                self.assertFalse(result["located"])
                self.assertIsNone(result["pose"])

    def test_one_photo_persists_position_quality_and_evidence(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {"IOT_VISION_DB": str(Path(directory) / "vision.sqlite3")}):
            with self.assertRaises(HTTPException) as failure:
                save_photo_inspection(b"invalid", "files", "U6-UNIT-TEST")
            self.assertEqual(failure.exception.status_code, 422)
            self.assertEqual(list_sessions()["sessions"], [])

            for source in ("files", "samples"):
                with self.subTest(source=source):
                    session = save_photo_inspection(self.after, source, "U6-UNIT-TEST")
                    identifier = session["id"]
                    self.assertEqual(session["source"], source)
                    self.assertEqual(session["workpiece"], "U6-UNIT-TEST")
                    self.assertEqual(read_session(identifier), session)
                    shot, = session["captures"]
                    self.assertEqual(shot["sequence"], 2)
                    self.assertTrue(shot["located"])
                    self.assertTrue(shot["glue"]["presence"])
                    self.assertEqual(shot["status"], "ng")
                    self.assertEqual(evidence(identifier, 2, "image").body, self.after)
                    self.assertNotEqual(evidence(identifier, 2, "overlay", combined=True).body, self.after)
                    self.assertEqual(list_sessions()["sessions"][0]["captureCount"], 1)

    def test_old_paired_evidence_remains_readable(self):
        first = evaluate(self.before, 1, self.config)
        second = evaluate(self.after, 2, self.config)
        with TemporaryDirectory() as directory, patch.dict(os.environ, {"IOT_VISION_DB": str(Path(directory) / "vision.sqlite3")}):
            with database() as db:
                identifier = insert_session(db, "files", "PREVIOUS-PAIR", self.config)
                put_capture(db, identifier, 1, first)
                put_capture(db, identifier, 2, second)
            self.assertEqual([shot["status"] for shot in read_session(identifier)["captures"]], ["located", "ng"])
            self.assertEqual(evidence(identifier, 1, "image").body, self.before)
            self.assertEqual(evidence(identifier, 2, "image").body, self.after)

    def test_monitor_uses_latest_usb_capture_only(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {"IOT_VISION_DB": str(Path(directory) / "vision.sqlite3")}):
            self.assertIsNone(monitor_inspection()["inspection"])
            save_camera_capture(self.before, recorded="2026-11-24T10:00:00Z")
            latest = save_camera_capture(self.after, recorded="2026-11-24T10:01:00Z")
            save_photo_inspection(self.after, "files", "Bench upload")
            save_photo_inspection(self.after, "samples", "U6 测试样本")
            self.assertEqual(monitor_inspection()["inspection"], latest)

    def test_manual_camera_capture_saves_one_photo(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {"IOT_VISION_DB": str(Path(directory) / "vision.sqlite3")}):
            session = save_camera_capture(self.after)
            self.assertEqual(session["source"], "camera")
            self.assertEqual(len(session["captures"]), 1)
            self.assertTrue(session["captures"][0]["glue"]["presence"])
            self.assertEqual(read_session(session["id"]), session)
            self.assertEqual(monitor_inspection()["inspection"], session)


if __name__ == "__main__":
    unittest.main()
