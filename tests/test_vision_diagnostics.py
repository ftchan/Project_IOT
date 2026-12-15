import asyncio
from base64 import b64decode
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import cv2
from fastapi import HTTPException, Request
import numpy as np

from server.vision import CAPACITOR_REFERENCE, SAMPLES, image_from_bytes, resized
from server.vision_api import database, image_diagnostics
from server.vision_diagnostics import diagnose


def request(data, mime=b"image/png"):
    async def receive():
        return {"type": "http.request", "body": data}

    return Request({"type": "http", "client": ("127.0.0.1", 1234),
                    "headers": [(b"content-type", mime), (b"host", b"localhost")]}, receive)


def photo(image):
    return cv2.imencode(".png", image)[1].tobytes()


def alpha(result, layer):
    data = np.frombuffer(b64decode(result["layers"][layer]), np.uint8)
    return cv2.imdecode(data, cv2.IMREAD_UNCHANGED)[:, :, 3]


class AcquisitionDiagnosticsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.frame = resized(image_from_bytes(CAPACITOR_REFERENCE.read_bytes()), 1280)

    def test_uses_board_and_suppresses_background_pixels(self):
        image = self.frame.copy()
        image[:60] = 255
        image[300:350, 500:550] = 255
        result = diagnose(photo(image))
        self.assertEqual(len(result["boardCornersPx"]), 4)
        marks = alpha(result, "over")
        self.assertEqual(list(marks.shape[::-1]), result["analysisSizePx"])
        self.assertFalse(marks[:60].any())
        self.assertTrue(marks[320, 520])
        self.assertIn("glare", result["layers"])
        roi = np.zeros_like(marks)
        cv2.fillConvexPoly(roi, np.array(result["boardCornersPx"], np.int32), 255)
        self.assertEqual(result["anchorsPx"].keys(), result["layers"].keys())
        for layer, (x, y) in result["anchorsPx"].items():
            self.assertTrue(roi[y, x])
            self.assertTrue(alpha(result, layer)[y, x])
        self.assertEqual(result["metadata"], {})
        json.dumps(result, allow_nan=False)

    def test_mild_blur_keeps_weighted_score_without_retake(self):
        result = diagnose(photo(cv2.GaussianBlur(self.frame, (0, 0), 1)))
        self.assertGreaterEqual(result["focus"], 58)
        self.assertLess(result["focus"], 65)
        self.assertGreater(result["blurPct"], 20)
        self.assertLessEqual(result["blurPct"], 30)
        self.assertGreaterEqual(result["score"], 70)
        self.assertFalse(result["retake"], result["suggestions"])

    def test_blur_reduces_focus_and_recommends_retake(self):
        clear = diagnose(photo(self.frame))
        soft = diagnose(photo(cv2.GaussianBlur(self.frame, (0, 0), 4)))
        self.assertFalse(clear["retake"])
        self.assertTrue(soft["retake"])
        self.assertLess(soft["focus"], clear["focus"] - 35)
        self.assertLess(soft["score"], clear["score"])
        self.assertTrue(alpha(soft, "blur").any())
        self.assertIn("对焦", "".join(soft["suggestions"]))

    def test_noisy_defocused_jpeg_cannot_pass_as_clear(self):
        blurred = cv2.GaussianBlur(self.frame, (0, 0), 4)
        for sigma in (6, 12):
            with self.subTest(sigma=sigma):
                noise = np.random.default_rng(10).normal(0, sigma, (*blurred.shape[:2], 1))
                image = np.clip(blurred + noise, 0, 255).astype(np.uint8)
                jpeg = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 92])[1]
                result = diagnose(jpeg.tobytes())
                self.assertEqual(result["focusStatus"], "明显模糊")
                self.assertLess(result["focus"], 40)
                self.assertLess(result["score"], 60)
                self.assertTrue(result["retake"])
                self.assertIn("对焦", "".join(result["suggestions"]))

    def test_partial_blur_overrides_good_median_focus(self):
        image = self.frame.copy()
        cut = int(image.shape[1] * .37)
        image[:, :cut] = cv2.GaussianBlur(image, (0, 0), 3)[:, :cut]
        result = diagnose(photo(image))
        self.assertGreaterEqual(result["focus"], 65)
        self.assertGreater(result["blurPct"], 30)
        self.assertEqual(result["focusStatus"], "局部模糊")
        self.assertLess(result["score"], 60)
        self.assertTrue(result["retake"])

    def test_no_texture_is_not_an_indication_of_focus(self):
        for level, exposure, layer in [(0, "欠曝", "under"), (255, "过曝", "over"), (128, "正常", None)]:
            with self.subTest(level=level):
                result = diagnose(photo(np.full((320, 480, 3), level, np.uint8)))
                self.assertIsNone(result["boardCornersPx"])
                self.assertNotRegex("".join(result["suggestions"]), "电路板|板上|焊盘|工件|金属")
                self.assertIsNone(result["focus"])
                self.assertEqual(result["brightness"], level)
                self.assertEqual(result["exposure"], exposure)
                self.assertTrue(result["retake"])
                self.assertNotIn("blur", result["layers"])
                self.assertEqual(set(result["anchorsPx"]), {layer} if layer else set())
                if layer:
                    self.assertEqual(result[layer + "Pct"], 100)
                    self.assertTrue(alpha(result, layer).all())

    def test_clear_scene_without_a_board_does_not_require_retake(self):
        image = np.full((360, 480, 3), 160, np.uint8)
        for y in range(20, 350, 40):
            cv2.putText(image, "Sample 123", (40, y), cv2.FONT_HERSHEY_SIMPLEX, .7, (32, 32, 32), 2)
        result = diagnose(photo(image))
        self.assertIsNone(result["boardCornersPx"])
        self.assertFalse(result["retake"], result["suggestions"])
        self.assertEqual(result["suggestions"], [])

    def test_moderate_noise_does_not_require_retake(self):
        noise = np.random.default_rng(10).normal(0, 10, (*self.frame.shape[:2], 1))
        result = diagnose(photo(np.clip(self.frame + noise, 0, 255).astype(np.uint8)))
        self.assertGreater(result["noise"], 8)
        self.assertLessEqual(result["noise"], 12)
        self.assertFalse(result["retake"], result["suggestions"])

    def test_noise_and_uneven_light(self):
        noise = np.random.default_rng(10).normal(0, 24, (*self.frame.shape[:2], 1))
        noisy = diagnose(photo(np.clip(self.frame + noise, 0, 255).astype(np.uint8)))
        self.assertGreater(noisy["noise"], 12)
        self.assertIn("ISO", "".join(noisy["suggestions"]))
        image = np.full((320, 480, 3), 50, np.uint8)
        image[:, 240:] = 200
        uneven = diagnose(photo(image))
        self.assertLess(uneven["uniformity"], 50)
        self.assertIn("阴影", "".join(uneven["suggestions"]))

    def test_api_reads_exif_without_recording_inspection(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {"IOT_VISION_DB": str(Path(directory) / "test.db")}):
            result = asyncio.run(image_diagnostics(request(SAMPLES[2].read_bytes(), b"image/jpeg")))
            self.assertEqual(result["metadata"]["iso"], 320)
            self.assertAlmostEqual(result["metadata"]["focalLengthMm"], 1.82)
            self.assertAlmostEqual(result["metadata"]["exposureMs"], 1000 / 33)
            with database() as db:
                for table in ("sessions", "captures", "camera_requests"):
                    self.assertEqual(db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], 0)
            for mime, status in [(b"text/plain", 415), (b"image/png", 422)]:
                with self.assertRaises(HTTPException) as caught:
                    asyncio.run(image_diagnostics(request(b"not an image", mime)))
                self.assertEqual(caught.exception.status_code, status)
