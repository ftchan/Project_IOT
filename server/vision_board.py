"""Find the outline of a light, populated PCB without a product reference image."""

from itertools import combinations

import cv2
import numpy as np


def dominant_angles(segments, lengths):
    delta = segments[:, 1] - segments[:, 0]
    angles = np.degrees(np.arctan2(delta[:, 1], delta[:, 0]))
    bins = np.arange(-45, 45, 3)
    # Fold perpendicular edges together so both pairs contribute to the same orientation.
    distance = np.abs((angles[:, None] - bins + 45) % 90 - 45)
    votes = (lengths[:, None] * np.clip(1 - distance / 8, 0, 1)).sum(axis=0)
    minimum_votes = votes.max() * 0.32
    angles = []
    for index in np.argsort(votes)[::-1]:
        angle = bins[index]
        if len(angles) == 3 or votes[index] < minimum_votes:
            break
        if all(abs((angle - previous + 45) % 90 - 45) >= 12 for previous in angles):
            angles.append(angle)
    return np.radians(angles)


def axis_lines(segments, lengths, tolerance):
    """Represent nearly horizontal lines by slope and intercept in centered coordinates."""
    delta = segments[:, 1] - segments[:, 0]
    aligned = np.flatnonzero(np.abs(delta[:, 1]) <= 0.23 * np.abs(delta[:, 0]))
    groups = []
    for index in aligned[np.argsort(lengths[aligned])[::-1]]:
        slope = delta[index, 1] / delta[index, 0]
        x, y = segments[index, 0]
        intercept = y - slope * x
        length = lengths[index]
        # Merge collinear fragments separated by silkscreen or components along the edge.
        for i, (a, b, weight) in enumerate(groups):
            if abs(slope - a) < 0.065 and abs(intercept - b) < tolerance:
                total = weight + length
                groups[i] = ((a * weight + slope * length) / total,
                             (b * weight + intercept * length) / total, total)
                break
        else:
            groups.append((slope, intercept, length))
    return sorted(sorted(groups, key=lambda line: -line[2])[:22], key=lambda line: line[1])


def quadrilaterals(segments, lengths, angle, shape, frame_limits):
    height, width = shape
    short = min(shape)
    center = np.float32([width, height]) / 2
    cosine, sine = np.cos(angle), np.sin(angle)
    rotation = np.float32([[cosine, sine], [-sine, cosine]])
    local = (segments - center) @ rotation.T
    tolerance = max(3, short * 0.012)
    horizontal = axis_lines(local, lengths, tolerance)
    vertical = axis_lines(local[:, :, ::-1], lengths, tolerance)
    rows = [(top, bottom) for top, bottom in combinations(horizontal, 2) if bottom[1] - top[1] > short * 0.19]
    columns = [(left, right) for left, right in combinations(vertical, 2) if right[1] - left[1] > short * 0.19]
    if not rows or not columns:
        return None

    # Intersect every plausible pair of opposite edges in TL, TR, BR, BL order.
    dy, y0 = np.repeat(np.float32(rows), len(columns), axis=0)[:, [0, 0, 1, 1], :2].transpose(2, 0, 1)
    dx, x0 = np.tile(np.float32(columns), (len(rows), 1, 1))[:, [0, 1, 1, 0], :2].transpose(2, 0, 1)
    x = (dx * y0 + x0) / (1 - dx * dy)
    y = dy * x + y0
    corners = np.stack((x, y), axis=-1) @ rotation + center
    inset = max(3, 0.01 * short)
    contained = ((corners >= frame_limits[0] + inset) & (corners <= frame_limits[1] - inset)).all(axis=(1, 2))
    corners = corners[contained]
    following = np.roll(corners, -1, axis=1)
    area = np.sum(corners[..., 0] * following[..., 1] - corners[..., 1] * following[..., 0], axis=1) / (2 * width * height)
    sizes = np.linalg.norm(following - corners, axis=-1)
    aspect = sizes.max(axis=1) / np.maximum(sizes.min(axis=1), 1)
    opposite = sizes / np.maximum(np.roll(sizes, 2, axis=1), 1)
    plausible = (area > 0.10) & (area < 0.85) & (aspect < 3.25) & (opposite.max(axis=1) < 1.45)
    return corners[plausible], area[plausible]


def sample_pixels(image, points):
    x, y = np.moveaxis(np.clip(np.rint(points).astype(np.int32), 0, np.array(image.shape[1::-1]) - 1), -1, 0)
    return image[y, x]


def boundary_scores(image, gray, corners, area):
    lab = cv2.GaussianBlur(cv2.cvtColor(image, cv2.COLOR_BGR2LAB), (7, 7), 0).astype(np.float32)
    hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV)
    distance = cv2.distanceTransform(255 - cv2.Canny(gray, 45, 105), cv2.DIST_L2, 3)
    edges = np.roll(corners, -1, axis=1) - corners
    inward = np.stack((-edges[..., 1], edges[..., 0]), axis=-1) / np.linalg.norm(edges, axis=2)[..., None]
    points = corners[:, :, None, :] + edges[:, :, None, :] * np.linspace(0.07, 0.93, 32, dtype=np.float32)[None, None, :, None]
    band = max(4, round(min(gray.shape) * 0.02)) * inward[:, :, None, :]
    color_change = sample_pixels(lab, points + band) - sample_pixels(lab, points - band)
    contrast = np.linalg.norm(color_change * np.float32([1, 2.2, 2.2]), axis=-1)
    contrast = np.clip((contrast - 7) / 35, 0, 1).mean(axis=-1)
    support_radius = max(4, min(gray.shape) * 0.015)
    edge_support = np.clip(1 - sample_pixels(distance, points) / support_radius, 0, 1).mean(axis=-1)
    boundary = 0.58 * contrast + 0.42 * edge_support

    inside = sample_pixels(hsv, points + 1.25 * band).astype(np.float32)
    outside = sample_pixels(hsv, points - 1.25 * band)
    neutral_in = (inside[..., 1] < 72) & (inside[..., 2] > 105)
    neutral_out = (outside[..., 1] < 72) & (outside[..., 2] > 105)
    substrate = neutral_in.mean(axis=(1, 2)) - neutral_out.mean(axis=(1, 2))
    lightness = np.clip((inside[..., 2] - 92) / 105, 0, 1)
    neutrality = np.clip((90 - inside[..., 1]) / 65, 0, 1)
    surface = (lightness * neutrality).mean(axis=2)
    weakest = boundary.min(axis=1)
    score = (0.72 * boundary.mean(axis=1) + 0.18 * weakest + 0.19 * area + 0.34 * substrate
             + 0.25 * surface.mean(axis=1) + 0.10 * surface.min(axis=1))
    return np.where(weakest >= 0.28, score, 0)


def populated_surface(image, corners):
    grid = np.float32([[0, 0], [191, 0], [191, 111], [0, 111]])
    crop = cv2.warpPerspective(image, cv2.getPerspectiveTransform(corners, grid), (192, 112))[7:-7, 10:-10]
    hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
    neutral = (hsv[..., 1] < 75) & (hsv[..., 2] > 100)
    if neutral.mean() < 0.28:
        return False
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    # A bare rectangle or the parallel ridges of a metal rail lack internal detail in both directions.
    detail_x = np.abs(cv2.Sobel(gray, cv2.CV_32F, 1, 0)) > 48
    detail_y = np.abs(cv2.Sobel(gray, cv2.CV_32F, 0, 1)) > 48
    return min(detail_x.mean(), detail_y.mean()) >= 0.04


def locate_board_outline(image):
    """Return board corners in the input image, or None when the outline is ambiguous."""
    height, width = image.shape[:2]
    short = min(height, width)
    bright = np.percentile(image.max(axis=2), 95)
    if 0 < bright < 235:
        image = cv2.convertScaleAbs(image, alpha=min(1.6, 235 / bright))
    gray = cv2.GaussianBlur(cv2.cvtColor(image, cv2.COLOR_BGR2GRAY), (3, 3), 0)
    lines = cv2.createLineSegmentDetector(cv2.LSD_REFINE_STD).detect(gray)[0]
    if lines is None:
        return None
    segments = lines.reshape(-1, 2, 2)
    delta = np.abs(segments[:, 1] - segments[:, 0])
    lengths = np.linalg.norm(delta, axis=1)
    x, y = segments.mean(axis=1).T
    # Use screenshot borders as limits instead of excluding a wide band around the photo.
    frame_h = (delta[:, 0] > 0.90 * width) & (np.minimum(y, height - y) < 0.06 * short)
    frame_v = (delta[:, 1] > 0.90 * height) & (np.minimum(x, width - x) < 0.06 * short)
    left = x[frame_v & (x < width / 2)].max(initial=0)
    right = x[frame_v & (x > width / 2)].min(initial=width)
    top = y[frame_h & (y < height / 2)].max(initial=0)
    bottom = y[frame_h & (y > height / 2)].min(initial=height)
    frame_limits = np.float32([[left, top], [right, bottom]])
    keep = (lengths >= 0.065 * short) & ~frame_h & ~frame_v
    segments, lengths = segments[keep], lengths[keep]
    if len(segments) < 4:
        return None

    best = None
    best_score = 0.72
    for angle in dominant_angles(segments, lengths):
        candidates = quadrilaterals(segments, lengths, angle, gray.shape, frame_limits)
        if candidates is None or not len(candidates[0]):
            continue
        corners, area = candidates
        scores = boundary_scores(image, gray, corners, area)
        for index in np.argsort(scores)[-32:][::-1]:
            score = scores[index]
            if score <= best_score:
                break
            if populated_surface(image, corners[index]):
                best, best_score = corners[index], score
                break
    return best
