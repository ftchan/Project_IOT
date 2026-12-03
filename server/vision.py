"""Locate the PCB and measure the apparent red bead when its reference is registered."""

from dataclasses import dataclass
from functools import lru_cache
import json
import math
import os
from pathlib import Path
from threading import Lock

os.environ.setdefault("OPENCV_IO_MAX_IMAGE_PIXELS", "24000000")
import cv2
import numpy as np
from .vision_board import locate_board_outline
from .vision_profiles import recipe

HERE = Path(__file__).resolve().parent
SAMPLE_DIR = HERE / "vision_samples"
SAMPLES = {1: SAMPLE_DIR / "pcb-u6-before.jpg", 2: SAMPLE_DIR / "pcb-u6-after.jpg"}
MAX_UPLOAD = 12 * 1024 * 1024
MAX_EDGE = 1800
cv2.setNumThreads(2)
_analysis_lock = Lock()


@dataclass(frozen=True)
class Evaluation:
    result: dict
    image: bytes
    overlay: bytes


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


@lru_cache(maxsize=4)
def reference(encoded_recipe):
    config = json.loads(encoded_recipe)
    width, height = config["boardSizePx"]
    original = resized(image_from_bytes(SAMPLES[1].read_bytes()), MAX_EDGE)
    in_corners = np.float32(config["referenceCorners"]) * np.float32([original.shape[1], original.shape[0]])
    corners = np.float32([[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]])
    view = cv2.warpPerspective(original, cv2.getPerspectiveTransform(in_corners, corners), (width, height))
    outline = np.float32(config["outline"]) * np.float32([width - 1, height - 1])
    mask = np.zeros((height, width), np.uint8)
    mask[15:-15, 15:-15] = 255
    x, y, w, h = cv2.boundingRect(outline)
    cv2.rectangle(mask, (x - 34, y - 34), (x + w + 34, y + h + 34), 0, -1)
    keypoints, descriptors = features(view, mask)
    return corners, outline, keypoints, descriptors


def locate(work, original_size, config):
    corners, outline, template_keys, template_desc = reference(json.dumps(config, sort_keys=True))
    keys, descriptors = features(work)
    if descriptors is None or len(descriptors) < 20:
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
    start = np.float32([template_keys[m.queryIdx].pt for m in good])
    end = np.float32([keys[m.trainIdx].pt for m in good])
    matrix, inliers = cv2.findHomography(start, end, cv2.RANSAC, 3.0)
    if matrix is None or inliers is None or not np.isfinite(matrix).all():
        return None
    matched = inliers.ravel().astype(bool)
    count = int(np.count_nonzero(matched))
    width, height = config["boardSizePx"]
    if count < 18 or count / len(good) < 0.35:
        return None
    coverage = np.ptp(start[matched], axis=0) / np.array([width, height])
    if np.any(coverage < np.array([0.48, 0.44])):
        return None
    board = cv2.perspectiveTransform(corners[None, :, :], matrix)[0]
    target = cv2.perspectiveTransform(outline[None, :, :], matrix)[0]
    if not np.isfinite(board).all() or not np.isfinite(target).all():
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
    u6 = (target.mean(axis=0) * scale).round(1).tolist()
    direction = (board[1] - board[0]) * scale
    projected_inliers = cv2.perspectiveTransform(start[matched][None, :, :], matrix)[0]
    error = np.linalg.norm((projected_inliers - end[matched]) * scale, axis=1)
    data = {
        "boardCenterPx": center,
        "targetCenterPx": u6,
        "angleDeg": round(math.degrees(math.atan2(direction[1], direction[0])), 2),
        "imageSizePx": list(original_size),
        "boardCornersPx": (board * scale).round(1).tolist(),
        "targetCornersPx": (target * scale).round(1).tolist(),
        "inliers": count,
        "matchPct": round(100 * count / len(good), 1),
        "reprojectionPx": round(float(np.median(error)), 2),
    }
    return data, matrix, board, target, outline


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


def path_samples(outline):
    edges = np.roll(outline, -1, axis=0) - outline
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
    straight = (marks - previous[segments] > 10) & (ends[segments] - marks > 10)
    return np.float32(centers), np.float32(normals), straight, spacing


def measure_glue(image, outline, config, *, with_mask=False):
    red = red_mask(image, config)
    red[:5, :] = red[-5:, :] = red[:, :5] = red[:, -5:] = 0
    count, labels, bounds, _ = cv2.connectedComponentsWithStats(red, connectivity=8)
    allowed = np.zeros_like(red)
    cv2.polylines(allowed, [np.rint(outline).astype(np.int32)], True, 255,
                  2 * config["allowedRadiusPx"] + 1)
    clean = np.zeros_like(red)
    spill = np.zeros_like(red)
    residue = np.zeros_like(red)
    for component in range(1, count):
        if bounds[component, cv2.CC_STAT_AREA] < config["minComponentPixels"]:
            continue
        pixels = labels == component
        clean[pixels] = 255
        if np.any(allowed[pixels]):
            spill[pixels & (allowed == 0)] = 255
        else:
            residue[pixels] = 255

    centers, normals, straight, spacing = path_samples(outline)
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
    gap_length, gap_center = longest_circular_gap(covered)
    gaps = gap_length * spacing
    near = int(np.count_nonzero((clean > 0) & (allowed > 0)))
    p10, median, p90 = (round(float(value), 1) for value in np.percentile(core, [10, 50, 90])) if len(core) else (None, None, None)
    present = near >= config["minComponentPixels"]
    measurements = {
        "presence": present,
        "coveragePct": round(100 * float(np.mean(covered)), 1),
        "longestGapPx": round(gaps, 1) if present else None,
        "widthP10Px": p10, "widthMedianPx": median, "widthP90Px": p90,
        "widthSpreadPx": round(p90 - p10, 1) if p10 is not None else None,
        "spillAreaPx2": int(np.count_nonzero(spill)),
        "residueAreaPx2": int(np.count_nonzero(residue)),
        "gapCenterPx": [round(float(coord), 1) for coord in centers[gap_center]] if present and gap_length else None,
    }
    marked = image.copy()
    for mask, color in [(clean, (52, 195, 86)), (spill, (52, 113, 253)), (residue, (221, 77, 199))]:
        selected = mask > 0
        marked[selected] = (image[selected] * 0.48 + np.array(color) * 0.52).astype(np.uint8)
    cv2.polylines(marked, [np.rint(outline).astype(np.int32)], True, (250, 204, 55), 2, cv2.LINE_AA)
    for sample in centers[~covered]:
        cv2.circle(marked, tuple(np.rint(sample).astype(int)), 3, (24, 135, 255), -1, cv2.LINE_AA)
    width_outliers = covered & straight & ((widths < config["minWidthPx"]) | (widths > config["maxWidthPx"]))
    for sample in centers[width_outliers]:
        cv2.circle(marked, tuple(np.rint(sample).astype(int)), 2, (191, 87, 35), -1, cv2.LINE_AA)
    if present and gaps > config["maxGapPx"]:
        x, y = np.rint(centers[gap_center]).astype(int)
        callout = f"GAP {gaps:.0f} px"
        (width, height), baseline = cv2.getTextSize(callout, cv2.FONT_HERSHEY_SIMPLEX, .65, 2)
        label_x = max(4, min(marked.shape[1] - width - 9, x + 20))
        label_y = max(height + 7, y - 16)
        color = (24, 135, 255)
        cv2.circle(marked, (x, y), 8, color, 2, cv2.LINE_AA)
        cv2.line(marked, (x, y), (label_x, label_y), color, 2, cv2.LINE_AA)
        cv2.rectangle(marked, (label_x - 4, label_y - height - 4),
                      (label_x + width + 4, label_y + baseline), (22, 26, 32), cv2.FILLED)
        cv2.putText(marked, callout, (label_x, label_y), cv2.FONT_HERSHEY_SIMPLEX, .65, color, 2, cv2.LINE_AA)
    return (measurements, marked, clean) if with_mask else (measurements, marked)


def longest_circular_gap(covered):
    if not covered.any():
        return len(covered), len(covered) // 2
    peak = streak = center = 0
    for index, visible in enumerate(np.tile(covered, 2)):
        streak = 0 if visible else streak + 1
        if streak > peak:
            peak = streak
            center = (index - streak // 2) % len(covered)
    return peak, center


def image_quality(image, outline, config):
    """Check readability where the bead is measured, in the rectified board plane."""
    corridor = np.zeros(image.shape[:2], np.uint8)
    cv2.polylines(corridor, [np.rint(outline).astype(np.int32)], True, 255, 2 * config["pathTolerancePx"] + 1)
    roi = corridor > 0
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    return {
        "glarePct": round(100 * float(np.mean(image.min(axis=2)[roi] >= 245)), 2),
        "darkPct": round(100 * float(np.mean(gray[roi] <= 18)), 2),
        "sharpness": round(float(cv2.Laplacian(gray, cv2.CV_64F)[roi].var()), 2),
    }


def adjudicate(measured, quality, config):
    """Store the actual values and the limits used for this image, including inconclusive checks."""
    if "imageQuality" not in config:
        return "review", "旧版配方未定义三态判定，请复核", []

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
        check("residue", "区域外粘胶面积", measured["residueAreaPx2"], "px²", maximum=config["maxOutsidePixels"]),
    ]
    checks = readability + criteria
    uncertain = [row["label"] for row in readability if row["state"] != "pass"]
    if uncertain:
        return "review", "图像条件不足，请复拍或复核：" + "、".join(uncertain), checks
    if not measured["presence"]:
        return "ng", "已定位且图像条件满足，目标胶路未检出红胶", checks
    if any(row["state"] == "unavailable" for row in criteria):
        return "review", "胶路测量不完整，请复核", checks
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


def draw_position(image, board, target=None):
    cv2.polylines(image, [np.rint(board).astype(np.int32)], True, (132, 243, 97), 3, cv2.LINE_AA)
    if target is None:
        return
    cv2.polylines(image, [np.rint(target).astype(np.int32)], True, (250, 204, 55), 3, cv2.LINE_AA)
    center = tuple(np.rint(target.mean(axis=0)).astype(int))
    cv2.drawMarker(image, center, (250, 204, 55), cv2.MARKER_CROSS, 22, 2, cv2.LINE_AA)


def combined_overlay(raw: bytes, overlay: bytes, pose, *, detail=False):
    if not pose or not all(key in pose for key in ("imageSizePx", "boardCornersPx", "targetCornersPx")):
        return overlay

    image = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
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


def evaluate(data: bytes, sequence: int, config):
    with _analysis_lock:
        original = image_from_bytes(data)
        work = resized(original, MAX_EDGE)
        raw = data
        result = {
            "sequence": sequence, "status": "review", "located": False, "pose": None,
            "glue": None, "findings": [], "checks": [], "reason": "未可靠定位 PCB，请让工件完整入镜并确认清晰度",
        }
        location = locate(work, original.shape[1::-1], config)
        if location is None:
            outline_only = outline_location(work, original.shape[1::-1])
            if outline_only is None:
                return Evaluation(result, raw, raw)
            pose, board = outline_only
            annotated = work.copy()
            draw_position(annotated, board)
            result.update(located=True, pose=pose, status="located" if sequence == 1 else "review",
                          reason="已定位 PCB 外框。胶路测量需要匹配此板型的配方。")
            return Evaluation(result, raw, jpeg(annotated))
        pose, matrix, board, target, outline = location
        result.update(located=True, pose=pose)
        if sequence == 1:
            annotated = work.copy()
            draw_position(annotated, board, target)
            result.update(status="located", reason="已定位 PCB 和 U6 涂胶目标区域")
        else:
            try:
                inverse = np.linalg.inv(matrix)
            except np.linalg.LinAlgError:
                result.update(located=False, pose=None, reason="PCB 配准不稳定，请重新采图")
                return Evaluation(result, raw, raw)
            rectified = cv2.warpPerspective(work, inverse, tuple(config["boardSizePx"]))
            measured, annotated = measure_glue(rectified, outline, config)
            status, reason, checks = adjudicate(measured, image_quality(rectified, outline, config), config)
            result.update(glue=measured, findings=findings_for(measured, config), status=status, reason=reason, checks=checks)
        return Evaluation(result, raw, jpeg(annotated))
