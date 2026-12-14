"""Experimental artifacts have their own lifetime and never write production tables."""
from contextlib import closing, contextmanager
import os
from pathlib import Path
import sqlite3


@contextmanager
def lab_db():
    root = Path(__file__).resolve().parents[1] / "var"
    default = Path(os.environ.get("IOT_VISION_DB", root / "vision.sqlite3")).with_suffix(".lab.sqlite3")
    path = Path(os.environ.get("IOT_LAB_DB", default))
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=5)) as db, db:
        db.row_factory = sqlite3.Row
        db.executescript("""
        CREATE TABLE IF NOT EXISTS options (key TEXT PRIMARY KEY, enabled INTEGER);
        CREATE TABLE IF NOT EXISTS documents (
            id INTEGER PRIMARY KEY, title TEXT NOT NULL, digest TEXT UNIQUE, created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS chunks (
            doc INTEGER, part INTEGER, text TEXT NOT NULL, terms TEXT NOT NULL, PRIMARY KEY(doc,part));
        CREATE TABLE IF NOT EXISTS profiles (
            version INTEGER PRIMARY KEY, board TEXT, name TEXT, settings TEXT, active INTEGER DEFAULT 0,
            created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE UNIQUE INDEX IF NOT EXISTS active_profile ON profiles(board) WHERE active=1;
        """)
        yield db
