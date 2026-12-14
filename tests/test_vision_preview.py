import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

import cv2
from fastapi import HTTPException, Request
import numpy as np

from server.vision import CAPACITOR_REFERENCE, SAMPLES, image_from_bytes, jpeg, resized
from server.vision_api import SHARED_PRESET_GALLERY, database, preview_location, save_preset_setting
from server.vision_camera import Camera
from server.vision_preview import PreviewRegistration, detect_bodies, locate_preview, register_board
from server.vision_profiles import capacitor_recipe


def request(data=b"", client="127.0.0.1"):
    async def receive():
        return {"type": "http.request", "body": data}

    return Request({"type": "http", "client": (client, 4040),
                    "headers": [(b"content-type", b"image/jpeg"), (b"host", b"localhost")]}, receive)


class PreviewTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.frame = resized(image_from_bytes(CAPACITOR_REFERENCE.read_bytes()), 960)

    def test_stationary_camera_checks_current_lids_and_refreshes_registration(self):
        tracker = PreviewRegistration()
        with (patch("server.vision_preview.register_board", wraps=register_board) as search,
              patch("server.vision_preview.detect_bodies", wraps=detect_bodies) as lids,
              patch("server.vision_preview.monotonic", return_value=10) as clock):
            first = locate_preview(self.frame, registration=tracker, deadline=0)
            self.assertEqual(len(first["capacitors"]), 2)
            clock.return_value = 11
            noisy = cv2.add(self.frame, (1, 1, 1, 0))
            second = locate_preview(noisy, registration=tracker, deadline=0)
            self.assertEqual(second["boardCornersPx"], first["boardCornersPx"])
            self.assertEqual(search.call_count, 1)
            self.assertEqual(lids.call_count, 2)
            self.assertIs(lids.call_args.args[0], noisy)
            clock.return_value = 13
            locate_preview(noisy, registration=tracker, deadline=0)
            self.assertEqual(search.call_count, 2)

    def test_camera_motion_and_occlusion_invalidate_stationary_pose(self):
        tracker = PreviewRegistration()
        initial = locate_preview(self.frame, registration=tracker, deadline=0)
        moved = cv2.warpAffine(self.frame, np.float32([[1, 0, 16], [0, 1, 0]]), (960, 540))
        shifted = locate_preview(moved, registration=tracker, deadline=0)
        np.testing.assert_allclose(shifted["boardCornersPx"], np.array(initial["boardCornersPx"]) + [16, 0], atol=4)
        covered = cv2.rectangle(moved.copy(), (585, 100), (778, 306), (90, 90, 90), -1)
        partial = locate_preview(covered, registration=tracker, deadline=0)
        self.assertEqual([body["id"] for body in partial["capacitors"]], ["blue_capacitor_front"])
        empty = locate_preview(np.zeros_like(moved), registration=tracker, deadline=0)
        self.assertIsNone(empty["boardCornersPx"])
        self.assertEqual(empty["capacitors"], [])
        self.assertIsNone(tracker.anchor)

    def test_live_retry_respects_remaining_time_but_still_images_keep_both_passes(self):
        missing = {"boardCornersPx": None, "capacitors": []}
        found = {"boardCornersPx": [[1, 1]], "boardVisibleEdgesPx": [], "capacitors": []}
        for deadline, calls in [(10.3, 1), (10.6, 2), (None, 2)]:
            with self.subTest(deadline=deadline), patch("server.vision_preview.monotonic", side_effect=[10, 10.2]), \
                    patch("server.vision_preview._locate_frame", side_effect=[missing, found]) as locate:
                result = locate_preview(self.frame, deadline=deadline)
                self.assertEqual(locate.call_count, calls)
                self.assertIs(result, missing if calls == 1 else found)

    def test_both_lids_and_paths_on_the_gallery(self):
        for path in sorted(SHARED_PRESET_GALLERY.glob("*.png")):
            with self.subTest(path=path.name):
                result = locate_preview(jpeg(image_from_bytes(path.read_bytes()), 960))
                self.assertEqual(len(result["boardCornersPx"]), 4)
                self.assertEqual(len(result["boardVisibleEdgesPx"]), 2)
                self.assertEqual([body["id"] for body in result["capacitors"]],
                                 ["blue_capacitor_front", "green_capacitor_front"])
                json.dumps(result, allow_nan=False)

    def test_static_board_with_exposure_and_jpeg_variations(self):
        # Simulate an elevated lid near the top of the projected search area.
        frame = self.frame.copy()
        frame[76:210, 620:762] = self.frame[122:256, 620:762]
        for delta, quality in [(0, 89), (1, 88), (-2, 90), (3, 91)]:
            with self.subTest(delta=delta, quality=quality):
                image = cv2.convertScaleAbs(frame, beta=delta)
                data = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, quality])[1]
                result = locate_preview(data.tobytes())
                centers = {body["id"]: body["centerPx"] for body in result["capacitors"]}
                np.testing.assert_allclose(centers["green_capacitor_front"], [691, 146], atol=9)
                np.testing.assert_allclose(centers["blue_capacitor_front"], [315, 174], atol=9)
                expected = np.float32(capacitor_recipe()["boardCornersPx"]) * 0.5
                np.testing.assert_allclose(result["boardCornersPx"], expected, atol=5)

    def test_rotated_board_and_arcs_use_the_camera_pixel_space(self):
        config = capacitor_recipe()
        transform = cv2.getRotationMatrix2D((480, 270), -8, 0.80)
        transform[:, 2] += (18, -8)
        frame = cv2.warpAffine(self.frame, transform, (960, 540))
        result = locate_preview(jpeg(frame))
        self.assertEqual(result["imageSizePx"], [960, 540])
        expected = cv2.transform(np.float32([config["boardCornersPx"]]) * 0.5, transform)[0]
        np.testing.assert_allclose(result["boardCornersPx"], expected, atol=4)
        self.assertEqual(len(result["capacitors"]), 2)
        for target, body in zip(config["targets"], result["capacitors"]):
            expected = cv2.transform(np.float32([target["pathPx"]]) * 0.5, transform)[0]
            np.testing.assert_allclose(body["pathPx"], expected, atol=4)

    def test_lost_board_and_occluded_lids_never_retain_old_marks(self):
        covered = cv2.rectangle(self.frame.copy(), (569, 100), (762, 306), (90, 90, 90), -1)
        result = locate_preview(jpeg(covered))
        self.assertIsNotNone(result["boardCornersPx"])
        self.assertEqual([b["id"] for b in result["capacitors"]], ["blue_capacitor_front"])
        zoom = cv2.getRotationMatrix2D((480, 270), 0, 1.30)
        partial = cv2.warpAffine(self.frame, zoom, (960, 540))
        for frame in (partial, np.zeros_like(self.frame)):
            self.assertEqual(locate_preview(jpeg(frame)), {
                "imageSizePx": [960, 540], "boardCornersPx": None, "capacitors": [],
            })

    def test_u6_has_a_board_outline_but_no_capacitor_guides(self):
        result = locate_preview(jpeg(image_from_bytes(SAMPLES[2].read_bytes()), 960))
        self.assertEqual(len(result["boardCornersPx"]), 4)
        self.assertEqual(result["capacitors"], [])

    def test_preview_is_local_and_independent_of_preset_and_inspection_records(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {
            "IOT_VISION_DB": str(Path(directory) / "vision.sqlite3"),
        }):
            with database() as connection:
                save_preset_setting(connection, True)
                connection.execute("INSERT INTO automatic_preset_cursor VALUES (1, 'ok')")
                connection.execute("INSERT INTO inspection_preset_photo_cursor VALUES ('manual','ok','unchanged')")
            with self.assertRaises(HTTPException) as remote:
                asyncio.run(preview_location(request(client="192.0.2.1")))
            self.assertEqual(remote.exception.status_code, 403)
            with self.assertRaises(HTTPException) as invalid:
                asyncio.run(preview_location(request(b"bad jpeg")))
            self.assertEqual(invalid.exception.status_code, 422)
            live = asyncio.run(preview_location(request(jpeg(self.frame))))
            self.assertEqual(len(live["capacitors"]), 2)
            self.assertNotIn("status", live)
            self.assertEqual(live["frameAgeMs"], 0)
            self.assertEqual(live["beforeSampleMs"], 0)

            camera = Camera(None, {"uid": "preview-test"})
            camera.latest = jpeg(np.zeros_like(self.frame))
            camera.frame_times.append(time.monotonic() - 0.05)
            with patch("server.vision_camera._active", camera):
                native = asyncio.run(preview_location(request(), camera.token))
                self.assertIsNone(native["boardCornersPx"])
                self.assertGreaterEqual(native["frameAgeMs"], 50)
                camera.frame_times.append(time.monotonic() - 0.7)
                with self.assertRaises(HTTPException) as stale:
                    asyncio.run(preview_location(request(), camera.token))
                self.assertEqual(stale.exception.status_code, 503)
                self.assertEqual(camera.frame(), camera.latest)
            with database() as connection:
                for table in ("sessions", "captures", "camera_requests", "manual_inspection_photo"):
                    self.assertEqual(connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 0)
                self.assertEqual(connection.execute("SELECT next_verdict FROM automatic_preset_cursor").fetchone()[0], "ok")
                self.assertEqual(connection.execute(
                    "SELECT last_revision FROM inspection_preset_photo_cursor"
                ).fetchone()[0], "unchanged")


if __name__ == "__main__":
    unittest.main()
