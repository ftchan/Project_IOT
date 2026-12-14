"""Local samples and versioned models used exclusively for viewfinder localization."""

import json

import cv2
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat

from . import annotation_model
from .vision import image_from_bytes
from .vision_profiles import capacitor_recipe

SCHEMA = """
    CREATE TABLE IF NOT EXISTS annotation_samples (
        id TEXT PRIMARY KEY,
        digest TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        image BLOB NOT NULL,
        thumbnail BLOB NOT NULL,
        marks TEXT NOT NULL DEFAULT '{}',
        revision INTEGER NOT NULL DEFAULT 0
    );
    -- Keep metadata scans off the large image and thumbnail BLOB pages.
    CREATE INDEX IF NOT EXISTS annotation_metadata ON annotation_samples (
        id, digest, name, source, width, height, revision, marks, hex(substr(image, 1, 1))
    );
    CREATE TABLE IF NOT EXISTS annotation_models (
        version INTEGER PRIMARY KEY AUTOINCREMENT,
        created TEXT NOT NULL,
        snapshot TEXT NOT NULL,
        results TEXT NOT NULL,
        artifact BLOB NOT NULL,
        active INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS active_annotation ON annotation_models(active) WHERE active = 1;
    CREATE TABLE IF NOT EXISTS annotation_experiments (
        version INTEGER PRIMARY KEY REFERENCES annotation_models(version) ON DELETE CASCADE,
        report TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS annotation_shared_base (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        manifest TEXT NOT NULL
    );
"""


class Lid(BaseModel):
    model_config = ConfigDict(extra="forbid")
    x: FiniteFloat
    y: FiniteFloat
    r: FiniteFloat = Field(ge=2)
    occluded: bool = False


class Marks(BaseModel):
    model_config = ConfigDict(extra="forbid")
    board: list[tuple[FiniteFloat, FiniteFloat]] | None = Field(default=None, max_length=4)
    blue: Lid | None = None
    green: Lid | None = None

    def check(self, width, height):
        if self.board:
            if any(not (0 <= x < width and 0 <= y < height) for x, y in self.board):
                raise ValueError("板角必须在原图内")
            if len(self.board) == 4:
                polygon = np.float32(self.board)
                if not cv2.isContourConvex(polygon) or cv2.contourArea(polygon, oriented=True) < 4:
                    raise ValueError("请从左上角开始顺时针标出四角，板边不能交叉或重合")
        for lid in (self.blue, self.green):
            if lid and not (lid.r <= lid.x <= width - lid.r and lid.r <= lid.y <= height - lid.r):
                raise ValueError("请将整个电容顶盖圆放在原图内")


def samples(db):
    rows = db.execute("""SELECT id, name, source, width, height, marks, revision
                         FROM annotation_samples INDEXED BY annotation_metadata ORDER BY rowid""")
    items = [dict(row) | {"marks": json.loads(row["marks"]), "split": None} for row in rows]
    complete = [item for item in items if len(item["marks"].get("board", [])) == 4
                and "blue" in item["marks"] and "green" in item["marks"]]
    # Keep the first sample trainable even with just one photo. Exact duplicate
    # originals are collapsed on upload before any holdout is selected.
    count = len(complete)
    held_out = (count + 4) // 5 if count > 1 else 0
    for i, item in enumerate(complete):
        item["split"] = "validation" if i >= count - held_out else "train"
    return items


def snapshot(items):
    return json.dumps([(item["id"], item["revision"], item["split"]) for item in items if item["split"]])


def selected_items(items, selection):
    """Rebuild the exact ordered split. Excluded photos don't invalidate an experiment."""
    available = {item["id"]: item for item in items if item["split"]}
    chosen = []
    for identifier, revision, split in selection:
        item = available.pop(identifier, None)
        if not item or item["revision"] != revision:
            return None
        chosen.append({**item, "split": split})
    return chosen


def active_model(db):
    row = db.execute("SELECT artifact FROM annotation_models WHERE active = 1").fetchone()
    return row[0] if row else None


def trained_preview(photo, model):
    """Adapt learned original-pixel geometry to the workstation's raw preview API."""
    frame = image_from_bytes(photo)
    marks = annotation_model.predict(model, frame)
    if not marks.get("board"):
        return None
    height, width = frame.shape[:2]
    config = capacitor_recipe()
    matrix = cv2.getPerspectiveTransform(np.float32(config["boardCornersPx"]), np.float32(marks["board"]))

    def project(points):
        return cv2.perspectiveTransform(np.float32([points]), matrix)[0].round(1).tolist()

    bodies = []
    angles = np.linspace(0, np.pi * 2, 48, endpoint=False)
    rim = np.column_stack([np.cos(angles), np.sin(angles)])
    for key, target in zip(("blue", "green"), config["targets"]):
        if lid := marks.get(key):
            center = [lid["x"], lid["y"]]
            bodies.append({
                "id": target["id"], "centerPx": center,
                "contourPx": (center + rim * lid["r"]).round(1).tolist(),
                # The expected bead belongs to the board, not to the movable metal lid.
                "pathPx": project(target["pathPx"]),
            })
    return {"imageSizePx": [width, height], "boardCornersPx": marks["board"],
            "boardVisibleEdgesPx": [project(edge) for edge in config["boardVisibleEdgesPx"]],
            "capacitors": bodies}
