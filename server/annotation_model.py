"""Learn a compact planar landmark map and two aligned lid templates from annotations."""

from base64 import b64encode
from collections.abc import Iterable
from functools import lru_cache
from io import BytesIO
from zipfile import BadZipFile, ZipFile
from zlib import error as ZlibError

import cv2
import numpy as np
from pydantic import BaseModel, ConfigDict, Field

from .vision import image_from_bytes, jpeg, resized
from .vision_profiles import capacitor_recipe


# A common plane for the roughly 2:1 board. Its origin and orientation are
# defined by the *annotated* corners, independent of the workstation baseline.
_BOARD = np.float32([[0, 0], [680, 0], [680, 360], [0, 360]])
_LABELS = ("blue", "green")
_MAX_FEATURES = 3000
_RADIUS = 20  # radius of a lid in an aligned training patch
_SEARCH = 42


class Options(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)
    brightness: int = Field(default=0, ge=-60, le=60)
    contrast: int = Field(default=20, ge=0, le=50)  # CLAHE clip limit in tenths
    blur: int = Field(default=0, ge=0, le=3)
    maxFeatures: int = Field(default=2000, ge=100, le=_MAX_FEATURES)
    threshold: int = Field(default=40, ge=5, le=120)  # SIFT contrast threshold in thousandths
    margin: int = Field(default=1, ge=0, le=10)


DEFAULT = Options(maxFeatures=_MAX_FEATURES)


def preprocess(frame, options):
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    if options.brightness:
        gray = cv2.add(gray, options.brightness)
    if options.blur:
        size = options.blur * 2 + 1
        gray = cv2.GaussianBlur(gray, (size, size), 0)
    if options.contrast:
        gray = cv2.createCLAHE(clipLimit=options.contrast / 10, tileGridSize=(8, 8)).apply(gray)
    return gray


def _features(gray, options):
    detector = cv2.SIFT_create(nfeatures=2600, contrastThreshold=options.threshold / 1000)
    return detector.detectAndCompute(gray, None)


@lru_cache(maxsize=11)
def _ring(half):
    y, x = np.mgrid[-half:half+1, -half:half+1]
    radius = np.hypot(x, y)
    return (radius >= 0.7 * _RADIUS) & (radius <= _RADIUS)


def _project_circle(circle, matrix):
    """Approximate a projected ellipse by a circle of the same area."""
    x, y, radius = circle
    points = [[x, y], [x + radius, y], [x - radius, y], [x, y + radius], [x, y - radius]]
    center, right, left, bottom, top = cv2.perspectiveTransform(np.float64([points]), matrix)[0]
    area = abs(np.linalg.det([right - left, bottom - top]))
    return np.array([*center, np.sqrt(area) / 2])


def _patch(frame, to_frame, circle, half):
    x, y, r = circle
    s = r / _RADIUS
    to_board = np.array([[s, 0, x - s * half], [0, s, y - s * half], [0, 0, 1]])
    return cv2.warpPerspective(frame, to_frame @ to_board, (2 * half + 1,) * 2,
                               flags=cv2.WARP_INVERSE_MAP | cv2.INTER_LINEAR)


def _spread(points):
    # A dense cluster on a single chip cannot reliably place all four corners.
    return len(points) >= 18 and np.all(np.ptp(points, axis=0) >= _BOARD[2] * 0.4)


def train(samples: Iterable[tuple[bytes, dict]], options: Options = DEFAULT, *, used=None) -> bytes:
    """Process one photo at a time. Only numeric arrays go into the artifact."""
    def prepared():
        for data, marks in samples:
            image = image_from_bytes(data)
            yield image, preprocess(resized(image, 960), options), marks

    arrays = _learn(prepared(), options, used)
    if options != DEFAULT:
        arrays["options"] = np.array(list(options.model_dump().values()), dtype=np.int32)
    artifact = BytesIO()
    np.savez_compressed(artifact, **arrays)
    return artifact.getvalue()


def _learn(samples, options, used=None):
    rng = np.random.default_rng(42)
    priorities = np.empty(0)
    points = np.empty((0, 2), np.float32)
    descriptors = np.empty((0, 128), np.uint8)
    lids = {}
    for index, (image, gray, marks) in enumerate(samples):
        keys, desc = _features(gray, options)
        if desc is None:
            continue
        corners = np.float32(marks["board"])
        if corners.shape != (4, 2) or not cv2.isContourConvex(corners) or cv2.contourArea(corners, oriented=True) <= 0:
            raise ValueError("请从左上角开始，顺时针标注电路板四角")
        to_board = cv2.getPerspectiveTransform(corners, _BOARD)
        scale = np.divide(image.shape[1::-1], gray.shape[1::-1])
        positions = cv2.perspectiveTransform(np.float32([[key.pt for key in keys]]),
                                             to_board @ np.diag([*scale, 1]))[0]
        keep = ((positions >= 8) & (positions <= _BOARD[2] - 8)).all(axis=1)
        circles = {}
        for label in _LABELS:
            mark = marks[label]
            circle = _project_circle([mark["x"], mark["y"], mark["r"]], to_board)
            if not np.isfinite(circle).all() or circle[2] <= 0:
                raise ValueError("请检查电容的圆心和半径")
            circles[label] = circle
            # A shifted or missing capacitor must not pull the board with it.
            keep &= np.linalg.norm(positions - circle[:2], axis=1) > 1.3 * circle[2]
        if not _spread(positions[keep]):
            continue

        if used is not None:
            used.append(index)

        # Reservoir sampling bounds frame matching cost regardless of how
        # many images were annotated. SIFT descriptors are byte-valued floats.
        priorities = np.concatenate((priorities, rng.random(np.count_nonzero(keep))))
        points = np.vstack((points, positions[keep]))
        descriptors = np.vstack((descriptors, desc[keep].astype(np.uint8)))
        if len(points) > options.maxFeatures:
            use = np.argpartition(priorities, options.maxFeatures)[:options.maxFeatures]
            priorities, points, descriptors = priorities[use], points[use], descriptors[use]

        to_image = cv2.getPerspectiveTransform(_BOARD, corners)
        for label, circle in circles.items():
            # Use partially occluded examples only when no clear view exists.
            occluded = bool(marks[label].get("occluded"))
            patch = _patch(image, to_image, circle, _RADIUS + options.margin)
            key = (label, occluded)
            n, location, template = lids.get(key, (0, 0, 0))
            lids[key] = n + 1, location + circle, template + patch.astype(np.float32)

    if not _spread(points):
        raise ValueError("板内可用特征不足，请检查四角标注并补充清晰的电路板照片")
    arrays = {"points": points, "descriptors": descriptors}
    for label in _LABELS:
        n, location, template = lids.get((label, False)) or lids[(label, True)]
        arrays[label] = location / n
        arrays[label + "_template"] = np.rint(template / n).astype(np.uint8)
    return arrays


def _lids(arrays):
    return [(name, arrays[name], arrays[name + "_template"]) for name in _LABELS]


@lru_cache(maxsize=2)
def _load(artifact):
    try:
        with np.load(BytesIO(artifact), allow_pickle=False) as arrays:
            lids = _lids(arrays)
            descriptors = arrays["descriptors"]
            if descriptors.dtype != np.uint8:
                raise ValueError("特征描述符类型错误")
            options = DEFAULT
            if "options" in arrays:
                values = arrays["options"]
                if values.shape != (len(Options.model_fields),) or values.dtype != np.int32:
                    raise ValueError("训练参数格式错误")
                options = Options(**dict(zip(Options.model_fields, values.tolist(), strict=True)))
            return arrays["points"], descriptors.astype(np.float32), lids, options
    except (KeyError, ValueError, BadZipFile, EOFError, ZlibError, OverflowError) as exc:
        raise ValueError("标注模型无法读取，请重新训练") from exc


def replay_layers(artifact, data, marks):
    """Render a reference view in the same plane as the saved landmark map."""
    points, _, lids, _ = _load(artifact)
    width, height = map(int, _BOARD[2])
    matrix = cv2.getPerspectiveTransform(np.float32(marks["board"]), _BOARD)
    aligned = cv2.warpPerspective(image_from_bytes(data), matrix, (width, height))
    return {"aligned": b64encode(jpeg(aligned)).decode(), "width": width, "height": height,
            "points": points.astype(float).round(2).tolist(), "templates": _templates(lids),
            "bytes": len(artifact)}


def _templates(lids):
    templates = {}
    for label, (x, y, r), template in lids:
        ok, png = cv2.imencode(".png", template)
        if not ok:
            raise ValueError("无法读取电容模板")
        templates[label] = {"x": float(x), "y": float(y), "r": float(r), "png": b64encode(png).decode()}
    return templates


def model_details(artifact):
    points, _, _, options = _load(artifact)
    return options, len(points)


def experiment_preview(data, marks, options):
    """Show the same 960px preprocessing and retained landmarks as a one-image run."""
    image = image_from_bytes(data)
    gray = preprocess(resized(image, 960), options)
    arrays = _learn([(image, gray, marks)], options)
    to_image = cv2.getPerspectiveTransform(_BOARD, np.float32(marks["board"]))
    points = cv2.perspectiveTransform(np.float64([arrays["points"]]), to_image)[0]
    return {"processed": b64encode(jpeg(gray)).decode(), "points": points.round(1).tolist(),
            "templates": _templates(_lids(arrays))}


def validate_artifact(artifact: bytes):
    """Check a shared NumPy model before it can become the active preview."""
    try:
        with ZipFile(BytesIO(artifact)) as archive:
            expected = {"points.npy", "descriptors.npy", "blue.npy", "green.npy", "blue_template.npy", "green_template.npy"}
            if "options.npy" in archive.namelist():
                expected.add("options.npy")
            if (len(archive.infolist()) != len(expected) or set(archive.namelist()) != expected
                    or sum(f.file_size for f in archive.infolist()) > 2 << 20):
                raise ValueError("共享模型文件大小异常")
        points, descriptors, lids, options = _load(artifact)
        side = 2 * (_RADIUS + options.margin) + 1
        valid = (points.dtype == np.float32 and 18 <= len(points) <= options.maxFeatures and points.shape == (len(points), 2)
                 and descriptors.shape == (len(points), 128) and np.isfinite(points).all()
                 and np.isfinite(descriptors).all())
        for _, circle, template in lids:
            valid = (valid and circle.dtype.kind == "f" and circle.shape == (3,)
                     and np.isfinite(circle).all() and circle[2] > 0
                     and template.shape == (side, side, 3) and template.dtype == np.uint8)
        if not valid:
            raise ValueError("共享模型的特征或顶盖模板无效")
    except (BadZipFile, TypeError, RuntimeError, AttributeError, EOFError) as exc:
        raise ValueError("共享模型格式错误，请检查文件完整性") from exc


def _locate(frame, points, descriptors, options):
    keys, desc = _features(preprocess(frame, options), options)
    if desc is None or len(desc) < 18:
        return None
    # Search from the learned map into the photo: repeated views of the
    # same landmark in the map would otherwise fail the nearest-pair test.
    pairs = cv2.BFMatcher(cv2.NORM_L2).knnMatch(descriptors, desc, k=2)
    unique = {}
    for first, second in pairs:
        if first.distance < 0.74 * second.distance:
            old = unique.get(first.trainIdx)
            if old is None or first.distance < old.distance:
                unique[first.trainIdx] = first
    if len(unique) < 18:
        return None
    source = points[[m.queryIdx for m in unique.values()]]
    dest = np.float32([keys[i].pt for i in unique])
    matrix, mask = cv2.findHomography(source, dest, cv2.USAC_MAGSAC, 3.0)
    if matrix is None or mask is None or not np.isfinite(matrix).all():
        return None
    matched = source[mask.ravel() != 0]
    if len(matched) < 0.35 * len(source) or not _spread(matched):
        return None
    board = cv2.perspectiveTransform(_BOARD[None], matrix)[0]
    height, width = frame.shape[:2]
    area = cv2.contourArea(board, oriented=True) / (height * width)
    edges = np.linalg.norm(np.roll(board, -1, axis=0) - board, axis=1)
    if (not cv2.isContourConvex(board) or not 0.04 < area < 1
            or np.any(board < 0) or np.any(board >= [width, height])
            or min(edges) < 60 or np.any(edges > 1.8 * np.roll(edges, 2))):
        return None
    return matrix


def predict(model: bytes, photo: bytes | np.ndarray) -> dict:
    """Localize in original image pixels. Never substitute expected positions for missing lids."""
    points, descriptors, lids, options = _load(model)
    half = _RADIUS + options.margin
    image = image_from_bytes(photo) if isinstance(photo, bytes) else photo
    frame = resized(image, 960)
    matrix = _locate(frame, points, descriptors, options)
    if matrix is None:
        return {}
    scale = np.divide(image.shape[1::-1], frame.shape[1::-1])
    to_image = np.diag([*scale, 1]) @ matrix
    board = cv2.perspectiveTransform(_BOARD[None], to_image)[0]
    marks = {"board": board.astype(float).round(1).tolist()}
    for (name, circle, template), target in zip(lids, capacitor_recipe()["targets"]):
        search = _patch(image, to_image, circle, _SEARCH)
        scores = cv2.matchTemplate(search, template, cv2.TM_CCOEFF_NORMED)
        _, score, _, (u, v) = cv2.minMaxLoc(scores)
        if score < 0.45:
            continue
        # Require actual sleeve pixels on the rim. A fixture can correlate
        # with the surroundings of a covered lid even when the lid is gone.
        patch = search[v:v + len(template), u:u + len(template)]
        low, high = target["hueRange"]
        hsv = cv2.cvtColor(patch, cv2.COLOR_BGR2HSV)
        sleeve = cv2.inRange(hsv, (low, 60, 16), (high, 255, 255))
        if np.mean(sleeve[_ring(half)] > 0) < 0.20:
            continue
        offset = np.array([u, v]) - (_SEARCH - half)
        located = circle.copy()
        located[:2] += offset * circle[2] / _RADIUS
        x, y, r = _project_circle(located, to_image)
        if r > 0 and r <= x < image.shape[1] - r and r <= y < image.shape[0] - r:
            marks[name] = {"x": round(float(x), 1), "y": round(float(y), 1), "r": round(float(r), 1)}
    return marks
