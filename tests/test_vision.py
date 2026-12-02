import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import cv2
import numpy as np
from fastapi import HTTPException

from server.vision import SAMPLES, adjudicate, evaluate, image_quality, measure_glue, recipe
from server.vision_api import CreateSession, create_session, inspect_samples, monitor_inspection, read_session, save_camera_capture, submit_capture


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
        self.assertEqual(adjudicate({**measured, "widthP10Px": None}, quality, self.config)[0], "review")
        for uncertain in (np.full_like(image, 255), np.zeros_like(image), np.full_like(image, 165)):
            q = image_quality(uncertain, outline, self.config)
            self.assertEqual(adjudicate(measured, q, self.config)[0], "review")
        self.assertEqual(evaluate(self.before, 2, {k: v for k, v in self.config.items() if k != "imageQuality"}).result["status"], "review")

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

    def test_uniform_blank_requires_review(self):
        ok, encoded = cv2.imencode(".jpg", np.full((420, 630, 3), 200, np.uint8))
        self.assertTrue(ok)
        result = evaluate(encoded.tobytes(), 1, self.config).result
        self.assertFalse(result["located"])
        self.assertEqual(result["status"], "review")

    def test_capture_order_and_persistence(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {"IOT_VISION_DB": str(Path(directory) / "vision.sqlite3")}):
            session = create_session(CreateSession(source="files", workpiece="U6-UNIT-TEST"))
            identifier = session["id"]
            with self.assertRaises(HTTPException) as failure:
                submit_capture(identifier, 2, self.after)
            self.assertEqual(failure.exception.status_code, 409)
            submit_capture(identifier, 1, self.before)
            paired = submit_capture(identifier, 2, self.after)
            self.assertEqual(read_session(identifier), paired)
            self.assertEqual([shot["sequence"] for shot in paired["captures"]], [1, 2])
            with self.assertRaises(HTTPException) as failure:
                submit_capture(identifier, 1, self.before)
            self.assertEqual(failure.exception.status_code, 409)
            self.assertEqual(inspect_samples()["source"], "samples")

    def test_monitor_uses_latest_usb_capture_only(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {"IOT_VISION_DB": str(Path(directory) / "vision.sqlite3")}):
            first = create_session(CreateSession(source="camera", workpiece="U6-LINE-A"))
            latest = create_session(CreateSession(source="camera", workpiece="U6-LINE-B"))
            self.assertIsNone(monitor_inspection()["inspection"])
            submit_capture(first["id"], 1, self.before)
            submit_capture(latest["id"], 1, self.before)
            self.assertEqual(monitor_inspection()["inspection"]["id"], latest["id"])

            upload = create_session(CreateSession(source="files", workpiece="Bench upload"))
            submit_capture(upload["id"], 1, self.before)
            inspect_samples()
            self.assertEqual(monitor_inspection()["inspection"]["id"], latest["id"])
            paired = submit_capture(first["id"], 2, self.after)
            self.assertEqual(monitor_inspection()["inspection"], paired)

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
