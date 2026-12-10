"""Share the published layout and work plan through Git."""

import argparse
import json
import os
from pathlib import Path
import sqlite3
import subprocess
from tempfile import NamedTemporaryFile

from fastapi import HTTPException

from server.workspace import ROOT, SHARED_SCENE, Revisions, WorkspaceStore, bundle_digest, copy_model, model_digests

SHARED_PATHS = ("shared/scene-workspace.json", "models/workspace")


def share(store: WorkspaceStore):
    state = store.read(synchronize=False)
    if state["revisions"] is None:
        state = store.read()
    local = state["revisions"]
    if local is None:
        raise ValueError("请先在场景编辑器发布场景。")
    shared = store.read_shared()
    ancestors = shared.previous_digests()
    current_digest = bundle_digest(shared.active.model_dump())
    next_digest = bundle_digest(local["active"])
    if current_digest != next_digest:
        ancestors.add(current_digest)
    ancestors.discard(next_digest)
    if local.get("previous"):
        ancestors.discard(bundle_digest(local["previous"]))
    revisions = Revisions.model_validate(local)
    for digest in model_digests(revisions):
        copy_model(digest, store.models, store.shared_models, verify_existing=True)
    if local != shared.revisions() or state["workPlan"] != shared.workPlan:
        snapshot = {**local, "supersedes": sorted(ancestors)}
        if state["workPlan"] is not None:
            snapshot["workPlan"] = state["workPlan"]
        temp = None
        try:
            with NamedTemporaryFile(mode="w", encoding="utf-8", newline="\n", dir=store.shared_path.parent,
                                    suffix=".part", delete=False) as output:
                temp = Path(output.name)
                json.dump(snapshot, output, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False)
                output.write("\n")
            os.replace(temp, store.shared_path)
        finally:
            if temp is not None:
                temp.unlink(missing_ok=True)
    store.synchronize_shared()
    return revisions.active.document.sceneRevision


def git(*args, capture=False):
    return subprocess.run(["git", *args], cwd=ROOT, check=True, text=True, capture_output=capture).stdout


def publish_workspace(store, *, stage=False):
    if stage:
        if git("ls-files", "--unmerged", "--", *SHARED_PATHS, capture=True):
            raise ValueError("请先解决共享场景文件的 Git 合并冲突，再提交。")
        # Follow a newly pulled release before exporting. Leave a pending export and first-time local data intact.
        if not git("status", "--short", "--untracked-files=normal", "--", *SHARED_PATHS, capture=True):
            with store.database() as db:
                known_scene = db.execute("SELECT 1 FROM workspace_shared_base WHERE id=1").fetchone()
            if known_scene:
                store.synchronize_shared()

    revision = share(store)
    if stage:
        paths = [path for path in SHARED_PATHS if (ROOT / path).exists() or git("ls-files", "--", path, capture=True)]
        git("add", "-A", "--", *paths)
        print(f"已暂存第 {revision} 版场景与工序绑定。", flush=True)
    else:
        print(f"已导出第 {revision} 版场景与工序绑定。请提交 shared/scene-workspace.json 和 models/workspace/ 中新增的模型。",
              flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("share", "use-shared", "stage", "commit"))
    parser.add_argument("commit_args", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.commit_args and args.action != "commit":
        parser.error("只有 commit 接受额外的 Git 提交参数。")
    try:
        workspace_db = Path(os.environ.get("IOT_WORKSPACE_DB", ROOT / "var/workspace.sqlite3"))
        stage = args.action in ("stage", "commit")
        if not stage or workspace_db.is_file():
            store = WorkspaceStore(workspace_db, os.environ.get("IOT_WORKSPACE_MODELS", ROOT / "var/workspace-models"),
                                   shared_path=SHARED_SCENE)
            if args.action == "use-shared":
                store.synchronize_shared(replace=True)
                revision = store.read()["revisions"]["active"]["document"]["sceneRevision"]
                print(f"本机已采用仓库场景第 {revision} 版。切换前的本机发布可在 workspace_imports 中找回。请刷新页面。")
            else:
                publish_workspace(store, stage=stage)
        if args.action == "commit":
            env = {**os.environ, "IOT_WORKCELL_DATA_STAGED": "1"}
            result = subprocess.run(["git", "commit", *args.commit_args], cwd=ROOT, env=env)
            raise SystemExit(result.returncode)
    except (HTTPException, OSError, ValueError, sqlite3.Error, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error.detail if isinstance(error, HTTPException) else error}\n")


if __name__ == "__main__":
    main()
