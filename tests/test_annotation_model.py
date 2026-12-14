from io import BytesIO
import json
import unittest

import cv2
import numpy as np

from server.annotation_model import predict, train, validate_artifact
from server.vision import CAPACITOR_REFERENCE, COATED_CAPACITOR_REFERENCE, SAMPLES, image_from_bytes, jpeg, resized


DRY = {
    "board": [[278, 210], [1541, 291], [1565, 947], [209, 898]],
    "blue": {"x": 630, "y": 348, "r": 74},
    "green": {"x": 1382, "y": 384, "r": 96},
}
COATED = {
    "board": [[244, 154], [1342, 275], [1325, 847], [166, 755]],
    "blue": {"x": 562, "y": 298, "r": 64, "occluded": True},
    "green": {"x": 1209, "y": 357, "r": 84, "occluded": True},
}


class AnnotationModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dry = CAPACITOR_REFERENCE.read_bytes()
        cls.coated = COATED_CAPACITOR_REFERENCE.read_bytes()
        cls.frame = resized(image_from_bytes(cls.dry), 960)
        cls.model = train([(cls.dry, DRY)])

    def test_unseen_coated_photo_localized_in_original_pixels(self):
        result = predict(self.model, self.coated)
        json.dumps(result, allow_nan=False)
        np.testing.assert_allclose(result["board"], COATED["board"], atol=24)
        for label in ("blue", "green"):
            for field in ("x", "y", "r"):
                self.assertAlmostEqual(result[label][field], COATED[label][field], delta=8)

    def test_camera_rotation_and_zoom(self):
        transform = cv2.getRotationMatrix2D((480, 270), 13, 0.85)
        transform[:, 2] += (18, -8)
        frame = cv2.warpAffine(self.frame, transform, (960, 540))
        result = predict(self.model, jpeg(frame))
        corners = cv2.transform(np.float32([DRY["board"]]) * 0.5, transform)[0]
        np.testing.assert_allclose(result["board"], corners, atol=3)
        for label in ("blue", "green"):
            x, y, r = (DRY[label][k] * 0.5 for k in ("x", "y", "r"))
            center = transform @ [x, y, 1]
            np.testing.assert_allclose([result[label]["x"], result[label]["y"]], center, atol=3)
            self.assertAlmostEqual(result[label]["r"], r * 0.85, delta=2)

    def test_lid_can_move_independently_or_disappear(self):
        moved = self.frame.copy()
        moved[110:228, 275:388] = self.frame[120:238, 260:373]
        result = predict(self.model, moved)
        np.testing.assert_allclose(result["board"], np.float32(DRY["board"]) * 0.5, atol=2)
        np.testing.assert_allclose([result["blue"]["x"], result["blue"]["y"]], [330, 164], atol=3)
        covered = cv2.rectangle(moved, (569, 100), (762, 306), (90, 90, 90), -1)
        self.assertEqual(set(predict(self.model, jpeg(covered))), {"board", "blue"})
        mono = cv2.cvtColor(self.frame, cv2.COLOR_BGR2GRAY)
        self.assertEqual(set(predict(self.model, jpeg(mono))), {"board"})

    def test_no_marks_on_blank_partial_or_different_board(self):
        zoom = cv2.getRotationMatrix2D((480, 270), 0, 1.3)
        cropped = cv2.warpAffine(self.frame, zoom, (960, 540))
        for image in (jpeg(np.zeros_like(self.frame)), jpeg(cropped), SAMPLES[2].read_bytes()):
            self.assertEqual(predict(self.model, image), {})

    def test_model_learns_manual_geometry_and_combines_photos(self):
        # The baseline recipe is unchanged. Adjusting the annotation must
        # change both the learned board extent and the reported lid radius.
        corners = (np.float32(DRY["board"]) + [15, -8]).tolist()
        changed = {**DRY, "board": corners, "blue": {**DRY["blue"], "r": 80}}
        alternate = train([(self.dry, changed)])
        result = predict(alternate, self.dry)
        np.testing.assert_allclose(result["board"], corners, atol=1)
        self.assertAlmostEqual(result["blue"]["r"], 80, delta=1)
        combined = train(iter([(self.coated, COATED), (self.dry, DRY)]))
        for data, marks in [(self.coated, COATED), (self.dry, DRY)]:
            result = predict(combined, data)
            np.testing.assert_allclose(result["board"], marks["board"], atol=3)
            self.assertEqual(set(result), {"board", "blue", "green"})

    def test_rejects_empty_or_featureless_training_and_invalid_artifact(self):
        for samples in ([], [(jpeg(np.zeros_like(self.frame)), DRY)]):
            with self.assertRaisesRegex(ValueError, "特征不足"):
                train(samples)
        with self.assertRaisesRegex(ValueError, "四角"):
            train([(self.dry, {**DRY, "board": DRY["board"][::-1]})])
        with self.assertRaisesRegex(ValueError, "无法读取"):
            predict(b"not a model", self.dry)

    def test_shared_artifacts_only_accept_the_expected_arrays(self):
        validate_artifact(self.model)
        with np.load(BytesIO(self.model), allow_pickle=False) as archive:
            arrays = dict(archive)
        for key, value in (("blue", np.zeros(3)), ("points", arrays["points"].astype(np.int8)),
                           ("green_template", np.zeros((10, 10))), ("descriptors", np.array([None]))):
            with self.subTest(key=key), self.assertRaises(ValueError):
                stream = BytesIO()
                np.savez_compressed(stream, **(arrays | {key: value}))
                validate_artifact(stream.getvalue())


if __name__ == "__main__":
    unittest.main()
