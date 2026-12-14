"""Fit the visible metal-topped capacitors in a registered, unrectified camera frame."""

import cv2
import numpy as np


_ANGLES = np.linspace(0, 2 * np.pi, 48, endpoint=False, dtype=np.float32)
_DIRECTIONS = np.column_stack((np.cos(_ANGLES), np.sin(_ANGLES)))
# Normalize both footprints to a 96 px span in the search window. The board's
# two lid radii then fall in the 35–52 px range, at least 24 px above the base.
# Leave headroom for the upper rim when the camera looks across the board.
_BASE = np.float32([104, 170])
_FOOTPRINT_SPAN = 96


def _find_lid(crop, hue_range, *, spacing, votes):
    # The clamp can hide part of the rim. Vote for circles on the remaining
    # arcs, then require both a neutral metal face and the appropriate sleeve.
    hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
    low, high = hue_range
    sleeve = cv2.inRange(hsv, (low, 60, 16), (high, 255, 255))
    for channel in (hsv[:, :, 1], cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)):
        blurred = cv2.GaussianBlur(channel, (5, 5), 1.2)
        circles = cv2.HoughCircles(blurred, cv2.HOUGH_GRADIENT, 1, spacing, param1=80, param2=votes,
                                   minRadius=35, maxRadius=52)
        if circles is None:
            continue
        for x, y, radius in circles[0]:
            if not (radius <= x < crop.shape[1] - radius and radius <= y <= _BASE[1] - 24):
                continue
            center = np.float32([x, y])
            rim = radius * _DIRECTIONS
            samples = center + np.float32([0.35, 0.55, 0.82, 0.92])[:, None, None] * rim
            u, v = np.rint(samples).astype(np.int32).transpose(2, 0, 1)
            metal = hsv[v[:2], u[:2]]
            if np.mean((metal[:, :, 1] < 70) & (metal[:, :, 2] > 55)) < 0.5:
                continue
            if np.mean(sleeve[v[2:], u[2:]] > 0) >= 0.30:
                return center, rim
    return None


def detect_bodies(work, matrix, config):
    """Return observed lid centers and fitted rims in the input frame's pixel space."""
    bodies = []
    for target in config["targets"]:
        # The glue arc's endpoints define scale and a search window around the
        # base, not the lid center. The tall cans project above their footprints.
        path = np.float32(target["pathPx"])
        base = (path[0] + path[-1]) / 2
        scale = np.linalg.norm(path[-1] - path[0]) / _FOOTPRINT_SPAN
        left, top = base - scale * _BASE
        transform = matrix @ np.array([[scale, 0, left], [0, scale, top], [0, 0, 1]])
        crop = cv2.warpPerspective(work, transform, (224, 208), flags=cv2.WARP_INVERSE_MAP | cv2.INTER_LINEAR)
        lid = _find_lid(crop, target["hueRange"], spacing=20, votes=18)
        if lid is None:
            # A clamp can split the rim. Try nearby circle candidates while
            # keeping the same metal, sleeve, size and position requirements.
            lid = _find_lid(crop, target["hueRange"], spacing=10, votes=14)
        if lid is None:
            continue
        center, rim = lid
        points = np.vstack((center, center + rim))
        projected = cv2.perspectiveTransform(points[None], transform)[0]
        if np.all((projected >= 0) & (projected < work.shape[1::-1])):
            coordinates = projected.astype(np.float64).round(1).tolist()
            bodies.append({"id": target["id"], "centerPx": coordinates[0], "contourPx": coordinates[1:]})
    return bodies
