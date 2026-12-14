"""Read-only registration in raw viewfinder coordinates, independent of inspection verdicts."""

from time import monotonic

import cv2
import numpy as np

from .vision import CapacitorReference, features, image_from_bytes, match_reference, resized
from .vision_capacitor_bodies import detect_bodies
from .vision_profiles import capacitor_recipe, recipe


def register_board(frame, config, custom, *, allow_u6=True):
    size = frame.shape[1::-1]
    keys, descriptors = features(frame)
    if descriptors is None or len(descriptors) < 20:
        return None
    # At video resolution a marginal fit to the first reference can move the
    # far corners by many pixels. Compare both fits using the same frame features.
    if custom is not None:
        match = match_reference(frame, size, config, keys, descriptors, custom.template, preview=True)
    else:
        before = {key: value for key, value in config.items() if key != "referenceProjection"}
        matches = (match_reference(frame, size, profile, keys, descriptors, preview=True) for profile in (config, before))
        match = max((fit for fit in matches if fit), key=lambda fit: fit[0]["inliers"], default=None)
    # A partially visible PCB can contain convincing smaller rectangles.
    # Keep only registered board types in the live overlay.
    if match or not allow_u6:
        return match
    return match_reference(frame, size, recipe(), keys, descriptors)


class PreviewRegistration:
    """Reuse only a verified stationary board pose, never a detection or a lid."""

    def __init__(self):
        self.anchor = None

    def locate(self, frame, config, custom):
        now = monotonic()
        reference = custom.id if custom else None
        if self.anchor is not None:
            timestamp, identifier, original, registration = self.anchor
            if (now - timestamp < 3 and identifier == reference and original.shape == frame.shape
                    and self._stationary(original, frame)):
                return registration
        self.anchor = None
        registration = register_board(frame, config, custom)
        if registration is not None:
            self.anchor = (now, reference, frame.copy(), registration)
        return registration

    @staticmethod
    def _stationary(original, frame):
        # Compare with the full search exposure, never the previous frame:
        # subpixel motion must not accumulate. Check local changes as well
        # as overall exposure so even a small occlusion forces registration.
        delta = cv2.absdiff(original, frame)
        if max(cv2.mean(delta)[:3]) > 3:
            return False
        h, w = frame.shape[:2]
        tiles = cv2.resize(delta, (max(1, w // 24), max(1, h // 24)), interpolation=cv2.INTER_AREA)
        return tiles.max() <= 6


def locate_preview(data: bytes | np.ndarray, custom: CapacitorReference | None = None, *, deadline=None,
                   registration: PreviewRegistration | None = None):
    # The video shows raw pixels. Applying still-photo lens correction here
    # would put the overlay in a different coordinate system from the feed.
    started = monotonic()
    frame = resized(image_from_bytes(data) if isinstance(data, bytes) else data, 960)
    result = _locate_frame(frame, custom, tracker=registration)
    corners = result["boardCornersPx"]
    if corners is not None and ("boardVisibleEdgesPx" not in result or len(result["capacitors"]) == 2):
        return result

    # For live video, reserve at least the cost of the first pass for a retry.
    # Still images have no deadline and always get the full search.
    now = monotonic()
    if deadline is not None and deadline - now < now - started:
        return result

    # Retry only incomplete PCB detections. Suppress high-frequency sensor and
    # JPEG noise on this same exposure, without borrowing any prior frame.
    retry = _locate_frame(cv2.GaussianBlur(frame, (3, 3), 0.8), custom, allow_u6=False)
    if "boardVisibleEdgesPx" not in retry:
        return result
    if corners is None:
        return retry
    # Keep a single coordinate system for the board and both glue paths.
    found = {body["id"] for body in result["capacitors"]}
    recovered = {body["id"] for body in retry["capacitors"]}
    if found < recovered:
        return retry
    return result


def _locate_frame(frame, custom, *, allow_u6=True, tracker=None):
    size = frame.shape[1::-1]
    result = {"imageSizePx": list(size), "boardCornersPx": None, "capacitors": []}
    config = capacitor_recipe()
    registration = (tracker.locate(frame, config, custom) if tracker is not None
                    else register_board(frame, config, custom, allow_u6=allow_u6))
    if registration is None:
        return result

    pose, matrix = registration[:2]
    result["boardCornersPx"] = pose["boardCornersPx"]
    if "boardVisibleEdgesPx" not in pose:
        return result
    result["boardVisibleEdgesPx"] = pose["boardVisibleEdgesPx"]
    # The lid is observed per target. The expected glue arc belongs to the PCB,
    # so a displaced lid must never drag the arc with it.
    targets = {target["id"]: target for target in config["targets"]}
    for body in detect_bodies(frame, matrix, config):
        path = np.float32([targets[body["id"]]["pathPx"]])
        projected = cv2.perspectiveTransform(path, matrix)[0]
        body["pathPx"] = projected.astype(float).round(1).tolist()
        result["capacitors"].append(body)
    return result
