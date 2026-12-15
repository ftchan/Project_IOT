"""Read-only acquisition diagnostics in raw photo coordinates, separate from glue verdicts."""

from base64 import b64encode
from io import BytesIO
import math
from struct import error as StructError

import cv2
import numpy as np

from . import annotation_model
from .vision import image_from_bytes, resized
from .vision_preview import register_board
from .vision_profiles import capacitor_recipe


def camera_metadata(data):
    """Only report fields present in this file. No focal-length inference from edges."""
    values = {}
    try:
        from PIL import Image
        with Image.open(BytesIO(data), formats=("JPEG", "PNG")) as photo:
            tags = photo.getexif()
            camera = tags.get_ifd(0x8769)
            for name, key, scale in (("exposureMs", 33434, 1000), ("iso", 34855, 1), ("focalLengthMm", 37386, 1)):
                try:
                    value = float(camera.get(key, tags.get(key))) * scale
                    if math.isfinite(value) and value > 0:
                        values[name] = value
                except (TypeError, ValueError, OverflowError, ZeroDivisionError):
                    continue
    except (ImportError, OSError, ValueError, TypeError, SyntaxError, IndexError, StructError):
        # A missing or damaged EXIF block must not prevent pixel analysis.
        pass
    return values


def board_region(image, model, custom):
    frame = resized(image, 960)
    points = annotation_model.predict(model, frame).get("board") if model else None
    if points is None:
        fit = register_board(frame, capacitor_recipe(), custom)
        if fit is None:
            return None
        points = fit[0]["boardCornersPx"]
    corners = np.float32(points) * np.divide(image.shape[1::-1], frame.shape[1::-1])
    return np.rint(corners).astype(np.int32)


def focus_map(gray, roi):
    # Compare second and first derivatives on textured tiles. A smooth solder
    # mask with no edges provides no evidence about focus in either direction.
    h, w = gray.shape
    grid = (max(1, round(w / 48)), max(1, round(h / 48)))

    def pool(values):
        return cv2.resize(values.astype(np.float32), grid, interpolation=cv2.INTER_AREA)

    def gradient_energy(image):
        dx = cv2.Sobel(image, cv2.CV_32F, 1, 0, scale=1/8)
        dy = cv2.Sobel(image, cv2.CV_32F, 0, 1, scale=1/8)
        return dx**2 + dy**2

    pixels = gray.astype(np.float32)
    smooth = cv2.GaussianBlur(pixels, (5, 5), .95)
    gradient = gradient_energy(smooth)
    laplacian = cv2.Laplacian(smooth, cv2.CV_32F)
    coverage = pool(roi)
    energy = pool(gradient * roi)
    ratio = np.sqrt(pool(laplacian**2 * roi) / np.maximum(energy, .01))
    # Approximate luma noise from a zero-sum high-pass kernel on quiet pixels.
    kernel = np.float32([[1, -2, 1], [-2, 4, -2], [1, -2, 1]]) / 6
    residual = cv2.filter2D(gray, cv2.CV_32F, kernel)
    quiet = residual[roi & (gradient < 16)]
    noise = round(float(np.median(np.abs(quiet))) * 1.4826, 1) if quiet.size >= 100 else None
    # Sensor noise and JPEG artifacts can dominate the Laplacian. Require
    # structure at a coarser scale and check how much survives further blur.
    # Already broad edges lose little energy, even with noisy fine detail.
    def edge_energy(sigma):
        filtered = cv2.GaussianBlur(pixels, (0, 0), sigma)
        return pool(gradient_energy(filtered) * roi)

    coarse = edge_energy(3.5)
    textured = (coverage > .6) & (coarse > 1.5 * coverage)
    if not textured.any():
        return None, np.zeros_like(gray), noise
    retention = np.sqrt(coarse / np.maximum(edge_energy(1.6), .01))
    # At the 1280 px analysis scale, retention of .69 caps focus at 64,
    # and .79 at 39. Keep the original estimate when it is more conservative.
    detail = np.clip(64 + 250 * (.69 - retention), 0, 100)
    score = round(min(100, float(np.median(ratio[textured])) * 100 / 1.02,
                      float(np.median(detail[textured]))))
    local = np.minimum(ratio * 100 / 1.02, detail)
    blur = np.where(textured & ((ratio < .57) | (detail < 45)), 255 - 2.1 * local, 0)
    return score, cv2.resize(blur.astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST), noise


def illumination(gray, roi):
    # Estimate the lit substrate in each zone, discounting dark components
    # and isolated highlights. This is a proxy, not a flat-field calibration.
    x, y, w, h = cv2.boundingRect(roi.astype(np.uint8))
    levels = []
    for row in range(4):
        for col in range(4):
            zone = np.s_[y + row*h//4:y + (row+1)*h//4, x + col*w//4:x + (col+1)*w//4]
            valid = roi[zone]
            if valid.size and valid.mean() > .4:
                levels.append(np.percentile(gray[zone][valid], 80))
    if len(levels) < 2:
        return None
    lo, hi = np.percentile(levels, [10, 90])
    return round(100 * (1 - float(hi - lo) / 255))


def mask_png(mask):
    # The UI tints each independent alpha mask, so toggling layers needs no new analysis.
    layer = np.zeros((*mask.shape, 4), np.uint8)
    layer[:, :, 3] = mask
    ok, encoded = cv2.imencode(".png", layer, [cv2.IMWRITE_PNG_COMPRESSION, 3])
    if not ok:
        raise ValueError("无法生成诊断图层")
    return b64encode(encoded).decode("ascii")


def annotation_layers(roi, **masks):
    """Anchor each callout on a real marked pixel in a dense neighbourhood."""
    layers, anchors = {}, {}
    short = min(roi.shape)
    window = max(3, round(short * .075) | 1)
    available = np.full(roi.shape, 255, np.uint8)
    for name, raw in masks.items():
        mask = raw * roi
        if not cv2.countNonZero(mask):
            continue
        layers[name] = mask_png(mask)
        density = cv2.boxFilter(mask, cv2.CV_32F, (window, window), borderType=cv2.BORDER_CONSTANT)
        _, peak, _, point = cv2.minMaxLoc(density, mask=mask)
        # Clipping and glare can coincide. Prefer a distinct cluster if it
        # has substantial support, without moving the mark off the mask.
        if anchors:
            _, other, _, candidate = cv2.minMaxLoc(density, mask=mask & available)
            if other >= peak * .25:
                point = candidate
        anchors[name] = list(point)
        cv2.circle(available, point, round(short * .13), 0, -1)
    return layers, anchors


def diagnose(data, *, model=None, custom=None):
    original = image_from_bytes(data)
    image = resized(original, 1280)
    corners = board_region(image, model, custom)
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    mask = np.zeros_like(gray)
    if corners is not None:
        cv2.fillConvexPoly(mask, corners, 255)
    if cv2.countNonZero(mask) < .03 * mask.size:
        corners = None
        mask.fill(255)
    roi = mask > 0
    pixels = gray[roi]
    brightness = round(float(pixels.mean()), 1)
    contrast = round(float(pixels.std()), 1)
    uniformity = illumination(gray, roi)
    focus, blur, noise = focus_map(gray, roi)
    over, under = gray >= 250, gray <= 12
    # Isolated neutral highlights against a darker neighbourhood are possible
    # reflections. A large flat white patch is not necessarily specular.
    surround = cv2.GaussianBlur(gray, (0, 0), 12)
    glare = (image.min(axis=2) >= 244) & (cv2.subtract(gray, surround) >= 32)

    def percent(region):
        return round(100 * float(region[roi].mean()), 2)

    high, low, shiny, soft = map(percent, (over, under, glare, blur > 0))
    bright = brightness > 220 or high > 12
    dark = brightness < 42 or low > 28
    exposure = "明暗反差过大" if bright and dark else "过曝" if bright else "欠曝" if dark else "正常"
    on_board = corners is not None
    issues = []
    if bright and dark:
        issues.append("亮部和暗部同时丢失细节，先用柔光板均衡照明。")
    elif bright:
        issues.append("缩短曝光时间或降低增益，保留亮部细节。")
    elif dark:
        issues.append("增加补光，画面静止时可适当延长曝光时间。")
    focus_status = ("边缘不足" if focus is None else "明显模糊" if focus < 40 else
                    "偏软" if focus < 58 else "局部模糊" if soft > 30 else "清晰")
    if focus is None:
        issues.append("可辨识边缘不足，请让板上文字或焊盘进入画面。" if on_board else
                      "画面缺少清晰边缘，可选取有纹理的区域检查对焦。")
    elif focus_status != "清晰":
        issues.append("对准板上文字重新对焦，待画面稳定后采集。" if on_board else
                      "对准画面中轮廓明显的区域重新对焦，待画面稳定后采集。")
    if shiny > 6:
        issues.append("调整光源角度或加柔光罩，减少反光。")
    if uniformity is not None and uniformity < 50:
        issues.append("检查局部阴影，调平两侧补光强度。")
    if contrast < 14 and not (bright or dark):
        issues.append("调整照明角度，提高焊盘与背景的对比度。" if on_board else
                      "调整照明角度，提高画面对比度。")
    if noise is not None and noise > 12:
        issues.append("增加稳定补光并降低增益或 ISO，减少噪声。")

    # Heuristic score for capture guidance only. A failed check always wins
    # over the weighted average, including insufficient evidence of focus.
    exposure_score = max(0, 100 - 1.5 * high - .75 * low - max(0, abs(brightness - 128) - 75))
    score = round(.4 * (focus or 0) + .25 * exposure_score + .15 * (uniformity or 0)
                  + .1 * min(100, contrast * 4) + .1 * max(0, 100 - 3 * (noise or 0))
                  - min(10, shiny / 2) - min(10, soft / 5))
    score = max(0, score - 4 * len(issues))
    # Good lighting cannot compensate for unreadable details.
    if focus_status != "清晰":
        score = min(score, 59, (focus or 0) + 20)
    layers, anchors = annotation_layers(roi, over=over.astype(np.uint8) * 255, under=under.astype(np.uint8) * 255,
                                        glare=glare.astype(np.uint8) * 255, blur=blur)
    return {
        "imageSizePx": list(original.shape[1::-1]), "analysisSizePx": list(image.shape[1::-1]),
        "boardCornersPx": corners.tolist() if corners is not None else None,
        "score": score, "retake": bool(issues), "suggestions": issues,
        "exposure": exposure, "brightness": brightness, "contrast": contrast, "uniformity": uniformity,
        "focus": focus, "focusStatus": focus_status, "noise": noise, "overPct": high, "underPct": low, "glarePct": shiny, "blurPct": soft,
        "metadata": camera_metadata(data),
        "layers": layers, "anchorsPx": anchors,
    }
