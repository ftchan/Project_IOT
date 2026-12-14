"""Locate the PCB and measure the apparent red bead when its reference is registered."""

from dataclasses import dataclass
from functools import lru_cache
import json
import math
import os
import sys
from pathlib import Path
from threading import Lock

os.environ.setdefault("OPENCV_IO_MAX_IMAGE_PIXELS", "24000000")
import cv2
import numpy as np
from .vision_board import locate_board_outline
from .vision_lens import LensCalibration
from .vision_profiles import capacitor_recipe, recipe

HERE = Path(__file__).resolve().parent
SAMPLE_DIR = HERE / "vision_samples"
SAMPLES = {1: SAMPLE_DIR / "pcb-u6-before.jpg", 2: SAMPLE_DIR / "pcb-u6-after.jpg"}
CAPACITOR_REFERENCE = SAMPLE_DIR / "pcb-capacitors-before.jpg"
COATED_CAPACITOR_REFERENCE = SAMPLE_DIR / "pcb-capacitors-reference.png"
MAX_UPLOAD = 12 * 1024 * 1024
MAX_EDGE = 1800
# macOS GCD can use all cores despite a positive thread limit. Configure
# OpenCV once at startup, never while another request is processing a frame.
cv2.setNumThreads(0 if sys.platform == "darwin" else 2)
_analysis_lock = Lock()


@dataclass(frozen=True)
class Evaluation:
    result: dict
    image: bytes
    overlay: bytes
    matched_recipe: dict | None = None


@dataclass(frozen=True)
class CapacitorReference:
    id: str
    template: bytes


def inspection_status(status):
    """Apply the current verdict policy when reading legacy evidence."""
    return "ng" if status == "review" else status


def image_from_bytes(data: bytes):
    if not data or len(data) > MAX_UPLOAD:
        raise ValueError("照片为空或超过 12 MiB")
    if not data.startswith((b"\xff\xd8\xff", b"\x89PNG\r\n\x1a\n")):
        raise ValueError("请选择 JPEG 或 PNG 照片")
    try:
        image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    except cv2.error as exc:
        raise ValueError("照片无法解码或像素数量超限") from exc
    if image is None or min(image.shape[:2]) < 200:
        raise ValueError("无法读取照片，或照片分辨率过低")
    return image


def resized(image, edge):
    height, width = image.shape[:2]
    factor = edge / max(height, width)
    if factor >= 1:
        return image
    return cv2.resize(image, (round(width * factor), round(height * factor)), interpolation=cv2.INTER_AREA)


def prepare_photo(data: bytes, lens: LensCalibration | None = None):
    original = image_from_bytes(data)
    work = resized(original, MAX_EDGE)
    if lens is not None:
        lens.check_image_size(original.shape[1::-1])
        work = lens.correct(work)
    return original, work


def jpeg(image, edge=1440):
    ok, encoded = cv2.imencode(".jpg", resized(image, edge), [cv2.IMWRITE_JPEG_QUALITY, 89])
    if not ok:
        raise ValueError("无法生成质检证据")
    return encoded.tobytes()


def features(image, mask=None):
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    gray = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(gray)
    detector = cv2.SIFT_create(nfeatures=2600)
    return detector.detectAndCompute(gray, mask)


@lru_cache(maxsize=7)
def reference(encoded_recipe, template=None, *, preview=False):
    config = json.loads(encoded_recipe)
    width, height = config["boardSizePx"]
    mask = np.zeros((height, width), np.uint8)
    if "targets" in config:
        # Register PCB landmarks only. The clamps and the bead can change between captures.
        projection = config.get("referenceProjection")
        if template is not None:
            view = image_from_bytes(template)
        elif projection is None:
            view = image_from_bytes(CAPACITOR_REFERENCE.read_bytes())
        else:
            photo = image_from_bytes(COATED_CAPACITOR_REFERENCE.read_bytes())
            # Keep the calibrated measurement coordinates when changing the reference photo.
            view = cv2.warpPerspective(photo, np.array(projection), (width, height), flags=cv2.WARP_INVERSE_MAP | cv2.INTER_LINEAR)
        corners = np.float32(config["boardCornersPx"])
        outline = None
        for region in config["referenceFeatureRegionsPx"]:
            cv2.fillPoly(mask, [np.int32(region)], 255)
        for target in config["targets"]:
            cv2.polylines(mask, [np.rint(target["pathPx"]).astype(np.int32)], False, 0, 100)
    else:
        original = resized(image_from_bytes(SAMPLES[1].read_bytes()), MAX_EDGE)
        in_corners = np.float32(config["referenceCorners"]) * np.float32(original.shape[1::-1])
        corners = np.float32([[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]])
        view = cv2.warpPerspective(original, cv2.getPerspectiveTransform(in_corners, corners), (width, height))
        outline = np.float32(config["outline"]) * np.float32([width - 1, height - 1])
        mask[15:-15, 15:-15] = 255
        x, y, w, h = cv2.boundingRect(outline)
        cv2.rectangle(mask, (x - 34, y - 34), (x + w + 34, y + h + 34), 0, -1)
    if preview:
        # Match the 1920 px recipe to the 960 px preview at comparable detail.
        # Return keypoints in the original recipe space, including pixel centers.
        view = cv2.resize(view, None, fx=0.5, fy=0.5, interpolation=cv2.INTER_AREA)
        mask = cv2.resize(mask, view.shape[1::-1], interpolation=cv2.INTER_NEAREST)
    keypoints, descriptors = features(view, mask)
    if preview:
        for key in keypoints:
            x, y = key.pt
            key.pt = (2 * x + 0.5, 2 * y + 0.5)
    return corners, outline, keypoints, descriptors


def locate(work, original_size, config, *, template=None):
    keys, descriptors = features(work)
    location = match_reference(work, original_size, config, keys, descriptors, template)
    if location is None and template is None and "referenceProjection" in config:
        legacy = {key: value for key, value in config.items() if key != "referenceProjection"}
        location = match_reference(work, original_size, legacy, keys, descriptors)
    return location


def _guided_preview_matches(pairs, good, template_keys, keys, matrix):
    # Repetitive pads can fail the descriptor ratio test after JPEG compression.
    # Only reconsider them near the seed fit, once per observed feature.
    used = {m.trainIdx for m in good}
    candidates = [m for m, n in pairs if m.trainIdx not in used and m.distance < 0.93 * n.distance]
    if not candidates:
        return good
    source = np.float32([template_keys[m.queryIdx].pt for m in candidates])
    observed = np.float32([keys[m.trainIdx].pt for m in candidates])
    projected = cv2.perspectiveTransform(source[None], matrix)[0]
    extra = {}
    for match, error in zip(candidates, np.linalg.norm(projected - observed, axis=1)):
        if error < 5:
            extra.setdefault(match.trainIdx, match)
    return good + list(extra.values())


def match_reference(work, original_size, config, keys, descriptors, template=None, *, preview=False):
    corners, outline, template_keys, template_desc = reference(json.dumps(config, sort_keys=True), template, preview=preview)
    if descriptors is None or len(descriptors) < 20 or template_desc is None:
        return None
    pairs = cv2.BFMatcher(cv2.NORM_L2).knnMatch(template_desc, descriptors, k=2)
    good = [m for pair in pairs if len(pair) == 2 for m, n in [pair] if m.distance < 0.74 * n.distance]
    if len(good) < 20:
        return None
    # The ratio test can map several repetitive pads to one feature. Keep the best match per feature.
    unique = {}
    for match in sorted(good, key=lambda m: m.distance):
        unique.setdefault(match.trainIdx, match)
    good = list(unique.values())
    if len(good) < 20:
        return None
    width, height = config["boardSizePx"]
    for attempt in range(2):
        start = np.float32([template_keys[m.queryIdx].pt for m in good])
        end = np.float32([keys[m.trainIdx].pt for m in good])
        matrix, inliers = cv2.findHomography(start, end, cv2.USAC_MAGSAC if preview else cv2.RANSAC, 3.0)
        if matrix is None or inliers is None or not np.isfinite(matrix).all():
            return None
        matched = inliers.ravel().astype(bool)
        count = int(np.count_nonzero(matched))
        if count < 12 or count / len(good) < 0.35:
            return None
        coverage = np.ptp(start[matched], axis=0) / np.array([width, height])
        if count >= 18 and np.all(coverage >= [0.48, 0.44]):
            break
        if not preview or attempt:
            return None
        refined = _guided_preview_matches(pairs, good, template_keys, keys, matrix)
        if len(refined) == len(good):
            return None
        good = refined
    board = cv2.perspectiveTransform(corners[None, :, :], matrix)[0]
    if not np.isfinite(board).all():
        return None
    wh = np.array(work.shape[1::-1])
    area_fraction = cv2.contourArea(board, oriented=True) / float(wh[0] * wh[1])
    if (not cv2.isContourConvex(board) or not 0.055 < area_fraction < 0.98
            or np.any(board < 0) or np.any(board > wh - 1)):
        return None
    edges = np.linalg.norm(np.roll(board, -1, axis=0) - board, axis=1)
    if min(edges) < 130 or max(edges[0] / edges[2], edges[2] / edges[0],
                              edges[1] / edges[3], edges[3] / edges[1]) > 1.6:
        return None
    scale = np.array(original_size) / wh
    center = (board.mean(axis=0) * scale).round(1).tolist()
    direction = (board[1] - board[0]) * scale
    projected_inliers = cv2.perspectiveTransform(start[matched][None, :, :], matrix)[0]
    error = np.linalg.norm((projected_inliers - end[matched]) * scale, axis=1)
    data = {
        "boardCenterPx": center,
        "angleDeg": round(math.degrees(math.atan2(direction[1], direction[0])), 2),
        "imageSizePx": list(original_size),
        "boardCornersPx": (board * scale).round(1).tolist(),
        "inliers": count,
        "matchPct": round(100 * count / len(good), 1),
        "reprojectionPx": round(float(np.median(error)), 2),
    }
    target = None
    if outline is not None:
        target = cv2.perspectiveTransform(outline[None, :, :], matrix)[0]
        if not np.isfinite(target).all():
            return None
        data.update(targetCenterPx=(target.mean(axis=0) * scale).round(1).tolist(),
                    targetCornersPx=(target * scale).round(1).tolist())
    else:
        paths = []
        unverified = []
        for region in config["targets"]:
            path = cv2.perspectiveTransform(np.float32([region["pathPx"]]), matrix)[0]
            if not np.isfinite(path).all() or np.any(path < 0) or np.any(path > wh - 1):
                return None
            # Each capacitor must be visible at its registered position. Keep its
            # color check above the base, clear of the glue and its reflections.
            x, y = region["colorAnchorPx"]
            patch = np.float32([[x - 9, y - 9], [x + 9, y - 9], [x + 9, y + 9], [x - 9, y + 9]])
            quad = cv2.perspectiveTransform(patch[None], matrix)[0]
            tile = cv2.warpPerspective(work, cv2.getPerspectiveTransform(quad, np.float32(
                [[0, 0], [18, 0], [18, 18], [0, 18]])), (19, 19))
            hsv = cv2.cvtColor(tile, cv2.COLOR_BGR2HSV)
            low, high = region["hueRange"]
            if np.count_nonzero(cv2.inRange(hsv, (low, 70, 14), (high, 255, 255))) < hsv.shape[0] * hsv.shape[1] * 0.3:
                unverified.append(region["label"])
            paths.append({"id": region["id"], "label": region["label"],
                          "pathPx": (path * scale).round(1).tolist()})
        if unverified:
            data.update(method="outline", unverifiedTargets=unverified)
        else:
            data["targetPaths"] = paths
        data["boardVisibleEdgesPx"] = [
            (cv2.perspectiveTransform(np.float32([edge]), matrix)[0] * scale).round(1).tolist()
            for edge in config["boardVisibleEdgesPx"]
        ]
    return data, matrix, board, target, outline


def locate_recipe(work, original_size, config, *, allow_alternate=True, capacitor_reference=None):
    def locate_capacitors(config):
        if capacitor_reference is None:
            return config, locate(work, original_size, config)
        config = {**config, "referenceId": capacitor_reference.id}
        return config, locate(work, original_size, config, template=capacitor_reference.template)

    if "targets" in config:
        return locate_capacitors(config)
    location = locate(work, original_size, config)
    if location is None and allow_alternate:
        return locate_capacitors(capacitor_recipe())
    return config, location


def register_capacitor_reference(data, config):
    original, work = prepare_photo(data)
    with _analysis_lock:
        location = locate(work, original.shape[1::-1], config)
        if location is None or location[0].get("unverifiedTargets"):
            raise ValueError("无法对齐双电容 PCB。请上传板边和两个电容均清晰可见的同款照片。")
        _, matrix, _, _, _ = location
        width, height = config["boardSizePx"]
        # Align each upload to the built-in geometry to keep target paths and limits in the same coordinates.
        template = cv2.warpPerspective(work, matrix, (width, height), flags=cv2.WARP_INVERSE_MAP | cv2.INTER_LINEAR)
        return jpeg(template, edge=max(width, height))


def outline_location(work, original_size):
    reduced = resized(work, 960)
    board = locate_board_outline(reduced)
    if board is None:
        return None
    size = np.array(reduced.shape[1::-1])
    points = board * (np.array(original_size) / size)
    edges = np.roll(points, -1, axis=0) - points
    axes = edges[:2] - edges[2:]
    direction = axes[np.argmax(np.linalg.norm(axes, axis=1))]
    angle = math.degrees(math.atan2(direction[1], direction[0]))
    pose = {
        "method": "outline",
        "boardCenterPx": points.mean(axis=0).round(1).tolist(),
        "angleDeg": round((angle + 90) % 180 - 90, 2),
        "imageSizePx": list(original_size),
        "boardCornersPx": points.round(1).tolist(),
    }
    return pose, board * (np.array(work.shape[1::-1]) / size)


def red_mask(image, config):
    hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV)
    floor = config["minSaturation"]
    low = cv2.inRange(hsv, (0, floor, 39), (config["hueLowMax"], 255, 255))
    high = cv2.inRange(hsv, (config["hueHighMin"], floor, 39), (179, 255, 255))
    blue, green, red = cv2.split(image)
    excess = red.astype(np.int16) - np.maximum(blue, green)
    mask = cv2.bitwise_or(low, high)
    mask[excess < config["minRedDifference"]] = 0
    return cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))


def path_samples(outline, *, closed=True):
    edges = np.roll(outline, -1, axis=0) - outline if closed else np.diff(outline, axis=0)
    lengths = np.linalg.norm(edges, axis=1)
    ends = np.cumsum(lengths)
    sample_count = math.ceil(ends[-1] / 2)
    spacing = float(ends[-1] / sample_count)
    marks = np.arange(sample_count) * spacing
    segments = np.searchsorted(ends, marks, side="right")
    previous = np.r_[0, ends[:-1]]
    fraction = (marks - previous[segments]) / lengths[segments]
    centers = outline[segments] + edges[segments] * fraction[:, None]
    unit = edges[segments] / lengths[segments, None]
    normals = np.c_[-unit[:, 1], unit[:, 0]]
    straight = ((marks - previous[segments] > 10) & (ends[segments] - marks > 10)
                if closed else (marks > 10) & (marks < ends[-1] - 10))
    return np.float32(centers), np.float32(normals), straight, spacing


def segment_glue(image, paths, config, *, closed, board=None):
    red = red_mask(image, config)
    red[:5, :] = red[-5:, :] = red[:, :5] = red[:, -5:] = 0
    if board is not None:
        footprint = np.zeros_like(red)
        cv2.fillConvexPoly(footprint, np.rint(board).astype(np.int32), 255)
        red &= footprint
    count, labels, bounds, _ = cv2.connectedComponentsWithStats(red, connectivity=8)
    allowed = np.zeros_like(red)
    corridors = []
    touching = []
    for path in paths:
        corridor = np.zeros_like(red)
        cv2.polylines(corridor, [np.rint(path).astype(np.int32)], closed, 255, 2 * config["allowedRadiusPx"] + 1)
        corridors.append(corridor)
        touching.append(set(np.unique(labels[corridor > 0])))
        allowed |= corridor
    clean = np.zeros_like(red)
    spill = np.zeros_like(red)
    residue = np.zeros_like(red)
    spill_areas = [0] * len(paths)
    for component in range(1, count):
        if bounds[component, cv2.CC_STAT_AREA] < config["minComponentPixels"]:
            continue
        pixels = labels == component
        clean[pixels] = 255
        regions = [index for index, ids in enumerate(touching) if component in ids]
        if regions:
            outside = pixels & (allowed == 0)
            spill[outside] = 255
            area = int(np.count_nonzero(outside))
            for index in regions:
                spill_areas[index] += area
        else:
            residue[pixels] = 255
    return clean, spill, residue, corridors, spill_areas


def measure_path(clean, path, corridor, config, spill_area, residue_area, *, closed):
    centers, normals, straight, spacing = path_samples(path, closed=closed)
    radius = config["allowedRadiusPx"] * 3
    offsets = np.arange(-radius, radius + 1, dtype=np.float32)
    points = centers[:, None, :] + normals[:, None, :] * offsets[None, :, None]
    rows = cv2.remap(clean, points[:, :, 0], points[:, :, 1], cv2.INTER_NEAREST)
    widths = np.zeros(len(centers), dtype=np.float32)
    for index, row in enumerate(rows):
        positions = np.flatnonzero(row)
        if len(positions) == 0:
            continue
        groups = np.split(positions, np.flatnonzero(np.diff(positions) > 1) + 1)
        closest = min(groups, key=lambda group: np.min(np.abs(offsets[group])))
        if np.min(np.abs(offsets[closest])) <= config["pathTolerancePx"]:
            widths[index] = len(closest)

    covered = widths > 0
    core = widths[covered & straight]
    gap_length, gap_center = longest_gap(covered, closed=closed)
    gaps = gap_length * spacing
    near = cv2.countNonZero(clean & corridor)
    p10, median, p90 = (round(float(value), 1) for value in np.percentile(core, [10, 50, 90])) if len(core) else (None, None, None)
    present = near >= config["minComponentPixels"]
    measurements = {
        "presence": present,
        "coveragePct": round(100 * float(np.mean(covered)), 1),
        "longestGapPx": round(gaps, 1) if present else None,
        "widthP10Px": p10, "widthMedianPx": median, "widthP90Px": p90,
        "widthSpreadPx": round(p90 - p10, 1) if p10 is not None else None,
        "spillAreaPx2": spill_area,
        "residueAreaPx2": residue_area,
        "gapCenterPx": [round(float(coord), 1) for coord in centers[gap_center]] if present and gap_length else None,
    }
    width_outliers = covered & straight & ((widths < config["minWidthPx"]) | (widths > config["maxWidthPx"]))
    markers = centers if closed else centers + normals * 9
    return measurements, markers[~covered], markers[width_outliers]


def draw_segmentation(image, clean, spill, residue):
    marked = image.copy()
    for mask, color in [(clean, (52, 195, 86)), (spill, (52, 113, 253)), (residue, (221, 77, 199))]:
        selected = mask > 0
        marked[selected] = (image[selected] * 0.48 + np.array(color) * 0.52).astype(np.uint8)
    return marked


def draw_path_findings(marked, measurements, missing, width_outliers, config):
    for sample in missing:
        cv2.circle(marked, tuple(np.rint(sample).astype(int)), 3, (24, 135, 255), -1, cv2.LINE_AA)
    for sample in width_outliers:
        cv2.circle(marked, tuple(np.rint(sample).astype(int)), 2, (191, 87, 35), -1, cv2.LINE_AA)
    gap = measurements["longestGapPx"]
    if gap is not None and gap > config["maxGapPx"]:
        x, y = np.rint(measurements["gapCenterPx"]).astype(int)
        callout = f"GAP {gap:.0f} px"
        (width, height), baseline = cv2.getTextSize(callout, cv2.FONT_HERSHEY_SIMPLEX, .65, 2)
        label_x = max(4, min(marked.shape[1] - width - 9, x + 20))
        label_y = max(height + 7, y - 16)
        color = (24, 135, 255)
        cv2.circle(marked, (x, y), 8, color, 2, cv2.LINE_AA)
        cv2.line(marked, (x, y), (label_x, label_y), color, 2, cv2.LINE_AA)
        cv2.rectangle(marked, (label_x - 4, label_y - height - 4),
                      (label_x + width + 4, label_y + baseline), (22, 26, 32), cv2.FILLED)
        cv2.putText(marked, callout, (label_x, label_y), cv2.FONT_HERSHEY_SIMPLEX, .65, color, 2, cv2.LINE_AA)


def measure_glue(image, outline, config, *, with_mask=False):
    clean, spill, residue, corridors, areas = segment_glue(image, [outline], config, closed=True)
    measured, missing, outliers = measure_path(clean, outline, corridors[0], config, areas[0],
                                               cv2.countNonZero(residue), closed=True)
    marked = draw_segmentation(image, clean, spill, residue)
    cv2.polylines(marked, [np.rint(outline).astype(np.int32)], True, (26, 20, 12), 9, cv2.LINE_AA)
    cv2.polylines(marked, [np.rint(outline).astype(np.int32)], True, (250, 204, 55), 5, cv2.LINE_AA)
    draw_path_findings(marked, measured, missing, outliers, config)
    return (measured, marked, clean) if with_mask else (measured, marked)


def longest_gap(covered, *, closed):
    if not covered.any():
        return len(covered), len(covered) // 2
    peak = streak = center = 0
    for index, visible in enumerate(np.tile(covered, 2) if closed else covered):
        streak = 0 if visible else streak + 1
        if streak > peak:
            peak = streak
            center = (index - streak // 2) % len(covered)
    return peak, center


def image_quality(image, outline, config, *, closed=True):
    """Check readability where the bead is measured, in the rectified board plane."""
    corridor = np.zeros(image.shape[:2], np.uint8)
    cv2.polylines(corridor, [np.rint(outline).astype(np.int32)], closed, 255, 2 * config["pathTolerancePx"] + 1)
    roi = corridor > 0
    focus_roi = roi
    if not closed:
        # A wide bead can fill the inspection band with a uniform color.
        # Check focus on the adjacent PCB so its apparent width stays measurable.
        focus_band = np.zeros_like(corridor)
        cv2.polylines(focus_band, [np.rint(outline).astype(np.int32)], False, 255,
                      2 * config["allowedRadiusPx"] + 25)
        focus_roi = (focus_band > 0) & ~roi
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    return {
        "glarePct": round(100 * float(np.mean(image.min(axis=2)[roi] >= 245)), 2),
        "darkPct": round(100 * float(np.mean(gray[roi] <= 18)), 2),
        "sharpness": round(float(cv2.Laplacian(gray, cv2.CV_64F)[focus_roi].var()), 2),
    }


def adjudicate(measured, quality, config, *, include_residue=True):
    """Store the actual values and the limits used for this image, including inconclusive checks."""
    if "imageQuality" not in config:
        return "ng", "旧版配方缺少图像质量判定参数，请复核", []

    def check(key, label, value, unit, minimum=None, maximum=None):
        state = "pass"
        if value is None:
            state = "unavailable"
        elif (minimum is not None and value < minimum) or (maximum is not None and value > maximum):
            state = "fail"
        return dict(key=key, label=label, value=value, unit=unit, minimum=minimum, maximum=maximum, state=state)

    limits = config["imageQuality"]
    readability = [
        check("glare", "胶路区域过曝占比", quality["glarePct"], "%", maximum=limits["maxGlarePct"]),
        check("dark", "胶路区域暗部占比", quality["darkPct"], "%", maximum=limits["maxDarkPct"]),
        check("focus", "胶路区域清晰度", quality["sharpness"], "", minimum=limits["minSharpness"]),
    ]
    criteria = [
        check("coverage", "胶路覆盖率", measured["coveragePct"], "%", minimum=config["minCoveragePct"]),
        check("gap", "最长疑似缺口", measured["longestGapPx"], "px", maximum=config["maxGapPx"]),
        check("thin", "胶宽 P10", measured["widthP10Px"], "px", minimum=config["minWidthPx"]),
        check("thick", "胶宽 P90", measured["widthP90Px"], "px", maximum=config["maxWidthPx"]),
        check("spread", "胶宽波动", measured["widthSpreadPx"], "px", maximum=config["maxWidthSpreadPx"]),
        check("spill", "越界溢胶面积", measured["spillAreaPx2"], "px²", maximum=config["maxOutsidePixels"]),
    ]
    if include_residue:
        criteria.append(check("residue", "区域外粘胶面积", measured["residueAreaPx2"], "px²",
                              maximum=config["maxOutsidePixels"]))
    checks = readability + criteria
    uncertain = [row["label"] for row in readability if row["state"] != "pass"]
    if uncertain:
        return "ng", "图像条件不足，请复拍或复核：" + "、".join(uncertain), checks
    if not measured["presence"]:
        return "ng", "已定位且图像条件满足，目标胶路未检出红胶", checks
    if any(row["state"] == "unavailable" for row in criteria):
        return "ng", "胶路测量不完整，请复核", checks
    failed = [row["label"] for row in criteria if row["state"] == "fail"]
    if failed:
        return "ng", "超出当前配方范围：" + "、".join(failed), checks
    return "ok", "图像有效，所有胶路指标均在当前配方范围内", checks


def findings_for(m, config):
    def item(key, label, level):
        return {"key": key, "label": label, "level": level}

    present = m["presence"]
    coverage = m["coveragePct"]
    p10, p90 = m["widthP10Px"], m["widthP90Px"]
    continuity_issue = coverage < config["minCoveragePct"] or (m["longestGapPx"] or 0) > config["maxGapPx"]
    width_ok = p10 is not None and p10 >= config["minWidthPx"] and p90 <= config["maxWidthPx"]
    spread_ok = m["widthSpreadPx"] is not None and m["widthSpreadPx"] <= config["maxWidthSpreadPx"]
    return [
        item("presence", "目标区检测到红胶" if present else "目标区未见明显红胶", "observed" if present else "attention"),
        item("continuity", "胶路覆盖不足或存在疑似缺口" if continuity_issue else "胶路覆盖与连续性在测试阈值内",
             "attention" if continuity_issue else "observed"),
        item("width", "胶宽在测试带内" if width_ok else "胶宽超出测试带" if p10 is not None else "可测胶宽不足",
             "observed" if width_ok else "attention" if p10 is not None else "unavailable"),
        item("appearance", "宽度分布在测试范围内" if spread_ok else "胶宽分布波动较大" if p10 is not None else "无法判断宽度分布",
             "observed" if spread_ok else "attention" if p10 is not None else "unavailable"),
        item("spill", "疑似越界溢胶" if m["spillAreaPx2"] > config["maxOutsidePixels"] else "未见明显越界溢胶",
             "attention" if m["spillAreaPx2"] > config["maxOutsidePixels"] else "observed"),
        item("residue", "疑似区域外粘胶" if m["residueAreaPx2"] > config["maxOutsidePixels"] else "未见明显区域外粘胶",
             "attention" if m["residueAreaPx2"] > config["maxOutsidePixels"] else "observed"),
    ]


def inspect_glue(image, outline, config):
    if "targets" not in config:
        measured, marked, clean = measure_glue(image, outline, config, with_mask=True)
        status, reason, checks = adjudicate(measured, image_quality(image, outline, config), config)
        return dict(glue=measured, status=status, reason=reason, checks=checks,
                    findings=findings_for(measured, config)), marked, clean

    targets = config["targets"]
    paths = [np.float32(target["pathPx"]) for target in targets]
    clean, spill, residue, corridors, areas = segment_glue(
        image, paths, config, closed=False, board=np.float32(config["boardCornersPx"]))
    marked = draw_segmentation(image, clean, spill, residue)
    regions = []
    qualities = []
    for target, path, corridor, area in zip(targets, paths, corridors, areas):
        measured, missing, outliers = measure_path(clean, path, corridor, config, area, 0, closed=False)
        quality = image_quality(image, path, config, closed=False)
        status, reason, checks = adjudicate(measured, quality, config, include_residue=False)
        draw_path_findings(marked, measured, missing, outliers, config)
        regions.append(dict(id=target["id"], label=target["label"], glue=measured,
                            status=status, reason=reason, checks=checks))
        qualities.append(quality)

    readings = [region["glue"] for region in regions]
    gap = max(readings, key=lambda m: m["longestGapPx"] or 0)
    widths = [m for m in readings if m["widthMedianPx"] is not None]
    aggregate = {
        "presence": all(m["presence"] for m in readings),
        "coveragePct": min(m["coveragePct"] for m in readings),
        "longestGapPx": gap["longestGapPx"],
        "gapCenterPx": gap["gapCenterPx"],
        "widthP10Px": min((m["widthP10Px"] for m in widths), default=None),
        "widthP90Px": max((m["widthP90Px"] for m in widths), default=None),
        "widthMedianPx": round(float(np.median([m["widthMedianPx"] for m in widths])), 1) if widths else None,
        "widthSpreadPx": max((m["widthSpreadPx"] for m in widths), default=None),
        "spillAreaPx2": cv2.countNonZero(spill),
        "residueAreaPx2": cv2.countNonZero(residue),
    }
    quality = dict(glarePct=max(q["glarePct"] for q in qualities), darkPct=max(q["darkPct"] for q in qualities),
                   sharpness=min(q["sharpness"] for q in qualities))
    status, reason, checks = adjudicate(aggregate, quality, config)
    failures = [f'{region["label"]}：{region["reason"]}' for region in regions if region["status"] == "ng"]
    board_failures = [check["label"] for check in checks
                      if check["key"] in ("spill", "residue") and check["state"] == "fail"]
    if failures:
        if board_failures:
            failures.append("PCB 全板" + "、".join(board_failures) + "超限")
        reason = "；".join(failures)
        status = "ng"
    elif status == "ok":
        reason = "蓝色和绿色电容的前半圈胶路均合格"
    return dict(glue=aggregate, status=status, reason=reason, checks=checks, regions=regions,
                findings=findings_for(aggregate, config)), marked, clean


def draw_capacitor_position(image, matrix, config, *, board=True, paths=True):
    if board:
        for edge in config["boardVisibleEdgesPx"]:
            points = cv2.perspectiveTransform(np.float32([edge]), matrix)[0].round().astype(np.int32)
            cv2.polylines(image, [points], False, (26, 20, 12), 13, cv2.LINE_AA)
            cv2.polylines(image, [points], False, (255, 226, 104), 7, cv2.LINE_AA)
    if not paths:
        return
    for target, color in zip(config["targets"], ((86, 218, 255), (196, 155, 255))):
        path = np.float32([target["pathPx"]])
        points = cv2.perspectiveTransform(path, matrix)[0].round().astype(np.int32)
        band = np.zeros(tuple(config["boardSizePx"][::-1]), np.uint8)
        cv2.polylines(band, [path[0].round().astype(np.int32)], False, 255, 2 * config["allowedRadiusPx"] + 1)
        selected = cv2.warpPerspective(band, matrix, image.shape[1::-1]) > 127
        image[selected] = (image[selected] * 0.65 + np.array(color) * 0.35).astype(np.uint8)
        cv2.polylines(image, [points], False, (26, 20, 12), 11, cv2.LINE_AA)
        cv2.polylines(image, [points], False, color, 6, cv2.LINE_AA)
        for x, y in (points[0], points[-1]):
            cv2.circle(image, (x, y), 9, (26, 20, 12), -1, cv2.LINE_AA)
            cv2.circle(image, (x, y), 6, color, -1, cv2.LINE_AA)
        x, y = points[len(points) // 2]
        label = target["marker"]
        (width, height), baseline = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, .9, 2)
        left = max(8, min(x - width // 2, image.shape[1] - width - 8))
        top = min(y + 28, image.shape[0] - height - baseline - 12)
        cv2.line(image, (x, y), (left + width // 2, top), color, 3, cv2.LINE_AA)
        cv2.rectangle(image, (left - 8, top), (left + width + 8, top + height + baseline + 8), (26, 20, 12), -1)
        cv2.putText(image, label, (left, top + height + 4), cv2.FONT_HERSHEY_SIMPLEX, .9, color, 2, cv2.LINE_AA)


def draw_position(image, board, target=None):
    board = np.rint(board).astype(np.int32)
    cv2.polylines(image, [board], True, (26, 20, 12), 11, cv2.LINE_AA)
    cv2.polylines(image, [board], True, (132, 243, 97), 6, cv2.LINE_AA)
    if target is None:
        return
    points = np.rint(target).astype(np.int32)
    cv2.polylines(image, [points], True, (26, 20, 12), 11, cv2.LINE_AA)
    cv2.polylines(image, [points], True, (250, 204, 55), 6, cv2.LINE_AA)
    center = tuple(np.rint(target.mean(axis=0)).astype(int))
    cv2.drawMarker(image, center, (250, 204, 55), cv2.MARKER_CROSS, 22, 2, cv2.LINE_AA)


def combined_overlay(raw: bytes, overlay: bytes, pose, *, detail=False, lens: LensCalibration | None = None):
    if not pose or not all(key in pose for key in ("imageSizePx", "boardCornersPx", "targetCornersPx")):
        return overlay

    # The saved pose describes the corrected photo when a lens calibration was used.
    image = prepare_photo(raw, lens)[1] if lens else cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
    rectified = cv2.imdecode(np.frombuffer(overlay, np.uint8), cv2.IMREAD_COLOR)
    if image is None or rectified is None:
        return overlay

    scale = np.array(image.shape[1::-1]) / pose["imageSizePx"]
    board = (np.asarray(pose["boardCornersPx"]) * scale).astype(np.float32)
    target = (np.asarray(pose["targetCornersPx"]) * scale).astype(np.float32)
    width, height = rectified.shape[1::-1]
    corners = np.float32([[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]])
    # Put the rectified glue markings back into the original photo's coordinates.
    projection = cv2.getPerspectiveTransform(corners, board)
    cv2.warpPerspective(rectified, projection, image.shape[1::-1], dst=image, borderMode=cv2.BORDER_TRANSPARENT)
    draw_position(image, board, target)
    if detail:
        x, y, width, height = cv2.boundingRect(target)
        padding = max(width, height)
        right = x + width + round(padding * 1.3)
        crop = image[max(0, y - padding): y + height + padding, max(0, x - padding): right]
        if crop.size:
            image = crop
    return jpeg(image)


def evaluate(data: bytes, sequence: int, config, *, allow_alternate=True, lens: LensCalibration | None = None,
             capacitor_reference: CapacitorReference | None = None):
    with _analysis_lock:
        original, work = prepare_photo(data, lens)
        raw = data
        result = {
            "sequence": sequence, "status": "ng", "located": False, "pose": None,
            "glue": None, "findings": [], "checks": [], "reason": "未可靠定位 PCB，请让工件完整入镜并确认清晰度",
        }
        if lens is not None:
            result["lensCalibration"] = lens.model_dump(mode="json")
        matched_recipe, location = locate_recipe(work, original.shape[1::-1], config, allow_alternate=allow_alternate,
                                                capacitor_reference=capacitor_reference)
        if location is None:
            outline_only = outline_location(work, original.shape[1::-1])
            if outline_only is None:
                return Evaluation(result, raw, jpeg(work) if lens else raw)
            pose, board = outline_only
            annotated = work.copy()
            draw_position(annotated, board)
            result.update(located=True, pose=pose, status="located" if sequence == 1 else "ng",
                          reason="已定位 PCB 外框。胶路测量需要匹配此板型的配方。")
            return Evaluation(result, raw, jpeg(annotated))
        pose, matrix, board, target, outline = location
        capacitor_board = "targets" in matched_recipe
        result.update(located=True, pose=pose)
        if pose.get("unverifiedTargets"):
            annotated = work.copy()
            draw_capacitor_position(annotated, matrix, matched_recipe, paths=False)
            result.update(status="located" if sequence == 1 else "ng",
                          reason="已定位 PCB 可见板边，未确认涂胶区域：" + "、".join(pose["unverifiedTargets"]))
            return Evaluation(result, raw, jpeg(annotated), matched_recipe)
        if sequence == 1:
            annotated = work.copy()
            if capacitor_board:
                draw_capacitor_position(annotated, matrix, matched_recipe)
                result.update(status="located", reason="已定位 PCB 及蓝色、绿色电容的前半圈涂胶区域")
            else:
                draw_position(annotated, board, target)
                result.update(status="located", reason="已定位 PCB 和 U6 涂胶目标区域")
        else:
            try:
                inverse = np.linalg.inv(matrix)
            except np.linalg.LinAlgError:
                result.update(located=False, pose=None, reason="PCB 配准不稳定，请重新采图")
                return Evaluation(result, raw, jpeg(work) if lens else raw)
            rectified = cv2.warpPerspective(work, inverse, tuple(matched_recipe["boardSizePx"]))
            inspection, annotated, _ = inspect_glue(rectified, outline, matched_recipe)
            result.update(inspection)
            if capacitor_board:
                # Project the defect marks onto the source view, keeping the original scene.
                changed = np.uint8(np.any(annotated != rectified, axis=2)) * 255
                mask = cv2.warpPerspective(changed, matrix, work.shape[1::-1]) > 0
                projected = cv2.warpPerspective(annotated, matrix, work.shape[1::-1])
                annotated = work.copy()
                annotated[mask] = projected[mask]
                draw_capacitor_position(annotated, matrix, matched_recipe)
        return Evaluation(result, raw, jpeg(annotated), matched_recipe)
