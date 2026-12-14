import unittest

import cv2
import numpy as np

from server.vision import CAPACITOR_REFERENCE, COATED_CAPACITOR_REFERENCE, image_from_bytes, resized
from server.vision_capacitor_bodies import detect_bodies
from server.vision_profiles import capacitor_recipe


class CapacitorBodyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.config = capacitor_recipe()
        cls.frame = resized(image_from_bytes(CAPACITOR_REFERENCE.read_bytes()), 960)
        cls.matrix = np.diag([0.5, 0.5, 1.0])
        cls.ids = [target["id"] for target in cls.config["targets"]]

    def test_fits_lids_on_dry_and_coated_boards(self):
        coated = image_from_bytes(COATED_CAPACITOR_REFERENCE.read_bytes())
        projection = np.diag([960 / coated.shape[1], 540 / coated.shape[0], 1]) @ self.config["referenceProjection"]
        for frame, matrix, centers in [
            (self.frame, self.matrix, [[315, 174], [691, 192]]),
            (resized(coated, 960), projection, [[323, 171], [694, 205]]),
        ]:
            bodies = detect_bodies(frame, matrix, self.config)
            self.assertEqual([body["id"] for body in bodies], self.ids)
            for body, center, radius in zip(bodies, centers, [37, 48]):
                np.testing.assert_allclose(body["centerPx"], center, atol=8)
                rim = np.array(body["contourPx"])
                self.assertGreaterEqual(len(rim), 16)
                np.testing.assert_allclose(np.linalg.norm(rim - body["centerPx"], axis=1), radius, atol=7)

    def test_center_follows_the_component_even_when_board_stays_fixed(self):
        shifted = self.frame.copy()
        shifted[110:228, 275:388] = self.frame[120:238, 260:373]
        original = detect_bodies(self.frame, self.matrix, self.config)
        moved = detect_bodies(shifted, self.matrix, self.config)
        np.testing.assert_allclose(np.array(moved[0]["centerPx"]) - original[0]["centerPx"], [15, -10], atol=4)
        self.assertEqual(original[1], moved[1])

    def test_coordinates_follow_board_rotation(self):
        affine = cv2.getRotationMatrix2D((480, 270), 13, 0.85)
        affine[:, 2] += (35, -14)
        rotated = cv2.warpAffine(self.frame, affine, (960, 540))
        matrix = np.vstack([affine, [0, 0, 1]]) @ self.matrix
        bodies = detect_bodies(rotated, matrix, self.config)
        expected = cv2.transform(np.float32([[[315, 174], [691, 192]]]), affine)[0]
        np.testing.assert_allclose([body["centerPx"] for body in bodies], expected, atol=7)

    def test_hides_only_the_obscured_component(self):
        for blocked, visible in [((240, 110, 380, 253), self.ids[1]), ((569, 100, 762, 306), self.ids[0])]:
            frame = cv2.rectangle(self.frame.copy(), blocked[:2], blocked[2:], (93, 93, 93), -1)
            bodies = detect_bodies(frame, self.matrix, self.config)
            self.assertEqual([body["id"] for body in bodies], [visible])

    def test_shape_and_sleeve_color_are_both_required(self):
        gray = cv2.cvtColor(self.frame, cv2.COLOR_BGR2GRAY)
        frame = cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR)
        self.assertEqual(detect_bodies(frame, self.matrix, self.config), [])
        frame[:] = 125
        cv2.circle(frame, (315, 174), 37, (200, 30, 10), -1)
        cv2.circle(frame, (691, 192), 48, (40, 110, 5), -1)
        self.assertEqual(detect_bodies(frame, self.matrix, self.config), [])
