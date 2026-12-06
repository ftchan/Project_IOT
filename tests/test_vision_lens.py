from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import cv2
import numpy as np
from fastapi import HTTPException

from server.vision import SAMPLES, evaluate, image_from_bytes, recipe, resized
from server.vision_api import evidence, lens_calibration_status, save_camera_capture, save_photo_inspection
from server.vision_comparison import compare_photo
from server.vision_lens import LensCalibration


def encode(image):
    return cv2.imencode(".png", image)[1].tobytes()


class LensCorrectionTests(TestCase):
    @classmethod
    def setUpClass(cls):
        photo = resized(image_from_bytes(SAMPLES[2].read_bytes()), 1200)
        width, height = photo.shape[1::-1]
        matrix = np.array([[900, 0, width / 2], [0, 900, height / 2], [0, 0, 1]], dtype=np.float64)
        coefficients = np.array([-.18, .06, .004, -.005, 0])
        cls.lens = LensCalibration(name="Test USB camera", imageSizePx=(width, height),
                                   cameraMatrix=matrix.tolist(), distCoeffs=coefficients.tolist())
        x, y = np.meshgrid(np.arange(width, dtype=np.float32), np.arange(height, dtype=np.float32))
        distorted_pixels = np.stack((x, y), axis=-1).reshape(-1, 1, 2)
        ideal_pixels = cv2.undistortPoints(distorted_pixels, matrix, coefficients, P=matrix).reshape(height, width, 2)
        cls.original = encode(photo)
        cls.distorted = encode(cv2.remap(photo, ideal_pixels, None, cv2.INTER_LINEAR))

    def test_corrects_radial_and_tangential_distortion_before_board_and_glue_measurements(self):
        config = recipe()
        baseline = evaluate(self.original, 2, config).result
        uncorrected = evaluate(self.distorted, 2, config).result
        corrected = evaluate(self.distorted, 2, config, lens=self.lens).result
        corners = np.asarray(baseline["pose"]["boardCornersPx"])
        self.assertGreater(np.max(np.abs(uncorrected["pose"]["boardCornersPx"] - corners)), 4)
        np.testing.assert_allclose(corrected["pose"]["boardCornersPx"], corners, atol=1, rtol=0)
        self.assertAlmostEqual(corrected["glue"]["coveragePct"], baseline["glue"]["coveragePct"], delta=1)
        self.assertAlmostEqual(corrected["glue"]["longestGapPx"], baseline["glue"]["longestGapPx"], delta=1)
        self.assertEqual(corrected["status"], baseline["status"])
        comparison = compare_photo(self.distorted, "minSaturation", 110, lens=self.lens)
        self.assertEqual(comparison["trials"][0]["glue"], corrected["glue"])

    def test_camera_and_selected_upload_save_calibration_but_keep_raw_bytes(self):
        with TemporaryDirectory() as directory:
            profile = Path(directory) / "lens.json"
            profile.write_text(self.lens.model_dump_json(), encoding="utf-8")
            with patch.dict("os.environ", {"IOT_VISION_DB": str(Path(directory) / "vision.sqlite3"),
                                          "IOT_VISION_LENS_PROFILE": str(profile)}):
                self.assertEqual(lens_calibration_status()["profile"]["name"], self.lens.name)
                camera = save_camera_capture(self.distorted)
                upload = save_photo_inspection(self.distorted, "files", "BOARD", apply_lens=True)
                sample = save_photo_inspection(self.original, "samples", "SAMPLE", apply_lens=True)
                self.assertNotIn("lensCalibration", sample["captures"][0])
                for record in (camera, upload):
                    self.assertEqual(record["captures"][0]["lensCalibration"], self.lens.model_dump(mode="json"))
                    self.assertEqual(evidence(record["id"], 2, "image").body, self.distorted)
                before = evidence(upload["id"], 2, "overlay", combined=True).body
                profile.unlink()
                after = evidence(upload["id"], 2, "overlay", combined=True).body
                self.assertEqual(after, before)
                with self.assertRaises(HTTPException) as failure:
                    save_photo_inspection(self.distorted, "files", "NEXT", apply_lens=True)
                self.assertEqual(failure.exception.status_code, 503)

    def test_resized_photos_are_supported_but_incompatible_aspect_ratios_are_rejected(self):
        image = image_from_bytes(self.distorted)
        resized_photo = resized(image, 800)
        correct_resolution = evaluate(encode(resized_photo), 2, recipe(), lens=self.lens)
        self.assertTrue(correct_resolution.result["located"])
        w, h = self.lens.imageSizePx
        with self.assertRaisesRegex(ValueError, "宽高比不一致"):
            evaluate(encode(image[: h // 2, :w]), 2, recipe(), lens=self.lens)
