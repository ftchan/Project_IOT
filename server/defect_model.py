"""Six-label pixel classifier trained on separate, explicitly reviewed photos."""
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

import cv2
import numpy as np

from .vision import image_from_bytes, resized
from .vision_comparison import preview

CLASSES = ["背景", "正常胶路", "缺胶", "断胶", "溢胶", "异物粘胶"]
SIZE = len(CLASSES)
# RGB segmentation palette, also returned to the editor.
PALETTE = ["#131620", "#17bf83", "#efae19", "#f04757", "#8757ec", "#1189f5"]
COLORS = np.array([list(bytes.fromhex(c[1:]))[::-1] for c in PALETTE], np.uint8)


def frame(data):
    return resized(image_from_bytes(data), 640)


def mask_for(img, strokes):
    h, w = img.shape[:2]
    mask = np.zeros((h, w), dtype=np.uint8)
    for stroke in strokes:
        pts = np.rint(np.asarray(stroke["points"])*[w-1, h-1]).astype(np.int32)
        radius = max(1, round(stroke["width"]*w/2))
        cv2.polylines(mask, [pts], False, stroke["label"], 2*radius)
        for point in (pts[0], pts[-1]):
            cv2.circle(mask, tuple(point), radius, stroke["label"], -1)
    return mask


def overlay(img, labels):
    tint = cv2.addWeighted(img, .38, COLORS[labels], .62, 0)
    return preview(np.where((labels > 0)[:, :, None], tint, img))


def features(img):
    h, w = img.shape[:2]
    y, x = np.mgrid[:h, :w]
    b, g, r = cv2.split(img.astype(np.float32))
    redness = r - np.maximum(b, g)
    channels = [b, g, r, redness, x/w, y/h, *cv2.split(cv2.cvtColor(img, cv2.COLOR_BGR2HSV))]
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    for kernel in (5, 17, 39):
        channels += [cv2.blur(redness, (kernel, kernel)), cv2.blur(gray, (kernel, kernel))]
    return np.stack(channels, axis=-1).reshape(h*w, -1).astype(np.float32)


def scan(data):
    image = frame(data)
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    sharp = float(cv2.Laplacian(gray, cv2.CV_32F).var())
    high = float(np.mean(gray >= 250))
    low = float(np.mean(gray < 12))
    tiny = cv2.resize(gray, (9, 8), interpolation=cv2.INTER_AREA)
    fingerprint = int.from_bytes(np.packbits(tiny[:, 1:] > tiny[:, :-1]).tobytes(), "big")
    flags = [label for condition, label in ((sharp < 35, "疑似模糊"), (high > .08, "高亮过多"),
                                           (low > .22, "暗部过多")) if condition]
    return {"sharpness": round(sharp, 1), "bright": round(high*100, 1), "dark": round(low*100, 1),
            "flags": flags}, fingerprint


def metrics(matrix):
    def ratio(n, d):
        return round(float(n/d), 5) if d else None
    def scores(tp, actual, predicted):
        return {"precision": ratio(tp, predicted), "recall": ratio(tp, actual),
                "f1": ratio(2*tp, actual+predicted), "iou": ratio(tp, actual+predicted-tp)}
    classes = [scores(matrix[i,i], matrix[i].sum(), matrix[:,i].sum()) for i in range(SIZE)]
    tp = matrix[2:, 2:].sum()
    defects = scores(tp, matrix[2:].sum(), matrix[:, 2:].sum())
    return {"matrix": matrix.tolist(), "classes": classes, "defects": defects,
            "accuracy": ratio(matrix.trace(), matrix.sum()),
            "miss": ratio(matrix[2:, :2].sum(), matrix[2:].sum()),
            "falseAlarm": ratio(matrix[:2, 2:].sum(), matrix[:2].sum())}


def predict(model, img):
    start = perf_counter()
    labels = model.predict(features(img))[1].reshape(img.shape[:2]).astype(np.uint8)
    return labels, round((perf_counter()-start)*1000, 2)


def artifact(model=None, data=None):
    with TemporaryDirectory() as tmp:
        path = Path(tmp)/"forest.xml"
        if model is not None:
            model.save(str(path))
            return path.read_bytes()
        path.write_bytes(data)
        return cv2.ml.RTrees_load(str(path))


def experiment(training, validation, load, trees, depth):
    rng = np.random.default_rng(7)
    examples, labels = [], []
    for item in training:
        img = frame(load(item))
        marks = mask_for(img, item["strokes"]).ravel()
        x = features(img)
        for label in np.unique(marks):
            ids = np.flatnonzero(marks == label)
            indices = rng.choice(ids, min(len(ids), 1500), replace=False)
            examples.append(x[indices])
            labels.append(marks[indices])
    y = np.concatenate(labels).astype(np.int32)
    if not np.any(y >= 2) or not np.any(y == 0):
        raise ValueError("训练集至少需要一处缺陷标注并保留背景区域。")
    forest = cv2.ml.RTrees_create()
    forest.setMaxDepth(depth)
    forest.setMinSampleCount(2)
    forest.setTermCriteria((cv2.TERM_CRITERIA_MAX_ITER, trees, 0))
    forest.train(np.vstack(examples), cv2.ml.ROW_SAMPLE, y)
    matrix = np.zeros((SIZE, SIZE), np.int64)
    records = []
    for item in validation:
        img = frame(load(item))
        truth = mask_for(img, item["strokes"])
        output, elapsed = predict(forest, img)
        counts = np.bincount((truth*SIZE+output).ravel(), minlength=SIZE*SIZE).reshape(SIZE, SIZE)
        matrix += counts
        records.append({"id": item["id"], "name": item["name"], "ms": elapsed,
                        "metrics": metrics(counts)})
    return {"trees": trees, "depth": depth, "metrics": metrics(matrix), "records": records,
            "meanMs": round(sum(r["ms"] for r in records)/len(records), 2),
            "labels": sorted(map(int, Counter(y)))}, artifact(model=forest)
