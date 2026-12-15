"""Poll a configured workcell HTTP source and forward fresh observations to the local workstation."""

import argparse
from contextlib import closing
from datetime import datetime, timezone
from hashlib import sha256
from http.cookiejar import CookieJar
import json
import os
from pathlib import Path
import sqlite3
import sys
from threading import Event, Thread
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import (HTTPCookieProcessor, HTTPDigestAuthHandler, HTTPPasswordMgrWithDefaultRealm,
                            ProxyHandler, Request, build_opener)
from xml.etree import ElementTree

import numpy as np

from server.abb_collector import (
    IDLE_MOTION_INTERVAL, MIN_MOTION_INTERVAL, TRACE_MOTION_INTERVAL, RwsPollingCache,
    default_base_transform, poll_abb_once,
)
from server.operation import PlcObservation, PROCESS, production_run_header, sample_timeout
from server.operation_queries import StageEdge
from server.cycle_history import RoutingFeedback


def source_client(url):
    if urlsplit(url).scheme not in {"http", "https"} or not urlsplit(url).hostname or urlsplit(url).username:
        raise ValueError("数据源须为现场 HTTP(S) 地址，账号通过环境变量提供")
    handlers = [ProxyHandler({}), HTTPCookieProcessor(CookieJar())]
    user, password = os.getenv("IOT_COLLECTOR_USER"), os.getenv("IOT_COLLECTOR_PASSWORD")
    if bool(user) != bool(password):
        raise ValueError("采集账号与口令需成对提供")
    if user:
        manager = HTTPPasswordMgrWithDefaultRealm()
        manager.add_password(None, url, user, password)
        handlers.append(HTTPDigestAuthHandler(manager))
    return build_opener(*handlers)


def get(client, url):
    with client.open(Request(url, headers={"Cache-Control": "no-cache"}), timeout=sample_timeout) as response:
        data = response.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024:
        raise ValueError("现场数据包超过 1 MiB")
    return data


def post(client, base, route, model, *, production_run=None):
    headers = {"Content-Type": "application/json"}
    if production_run:
        headers[production_run_header] = production_run
    request = Request(base + route, data=model.model_dump_json(exclude_none=True).encode(),
                      headers=headers, method="POST")
    with client.open(request, timeout=sample_timeout) as response:
        if response.status != 204:
            raise ValueError("工作站未确认接收")
        return response.headers.get(production_run_header)


def base_transform(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    rotation = np.asarray(data["rotation"], dtype=float)
    origin = np.asarray(data["translationM"], dtype=float)
    if (rotation.shape != (3, 3) or origin.shape != (3,) or not np.isfinite(origin).all()
            or not np.isfinite(rotation).all() or not np.allclose(rotation.T @ rotation, np.eye(3), atol=1e-5)
            or not np.isclose(np.linalg.det(rotation), 1, atol=1e-5)):
        raise ValueError("坐标标定需包含正交右手旋转矩阵和以米为单位的三维平移")
    return rotation, origin


def abb_sample(client, args, transform, cache=None):
    return poll_abb_once(client, args.url, args.unit, args.task, args.tool, transform=transform, cache=cache)


class PlcQueue:
    """Keep the last acquired PLC timestamp and pending controller events across restarts."""

    def __init__(self, path, url, base):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.source = sha256((url + "\n" + base).encode()).hexdigest()
        with closing(sqlite3.connect(self.path)) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS samples (source TEXT PRIMARY KEY, stamp TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS events (
                    source TEXT NOT NULL, route TEXT NOT NULL, payload TEXT NOT NULL, next_try REAL NOT NULL DEFAULT 0,
                    production_run TEXT,
                    UNIQUE(source,route,payload));
            """)
            db.execute("BEGIN IMMEDIATE")
            if not any(column[1] == "production_run" for column in db.execute("PRAGMA table_info(events)")):
                db.execute("ALTER TABLE events ADD COLUMN production_run TEXT")
            db.commit()

    def acquire(self, stamp, acknowledge, body):
        current = stamp.astimezone(timezone.utc).isoformat(timespec="microseconds")
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            last = db.execute("SELECT stamp FROM samples WHERE source=?", (self.source,)).fetchone()
            if last and current < last[0]:
                raise ValueError("PLC 采样时间倒退")
            if last and current == last[0]:
                return False
            # The acknowledgement is taken after the workstation applies this PLC sample.
            # It includes the run opened by this sample and drops authorization on a stop sample.
            production_run = acknowledge()
            if production_run:
                for route, key, model in (("stage-events", "stageEvents", StageEdge),
                                          ("routing", "routingEvents", RoutingFeedback)):
                    db.executemany("INSERT OR IGNORE INTO events(source,route,payload,production_run) VALUES (?,?,?,?)",
                                   ((self.source, route, model.model_validate(item).model_dump_json(), production_run)
                                    for item in body.get(key, [])))
            db.execute("INSERT OR REPLACE INTO samples VALUES (?,?)", (self.source, current))
            return True

    def flush(self, client, base, *, once=False):
        # Read events independently so a delayed receipt cannot hold up current PLC telemetry.
        with closing(sqlite3.connect(self.path)) as db:
            rows = db.execute("""
                SELECT rowid,route,payload,production_run FROM events WHERE source=? AND next_try<=?
                ORDER BY rowid LIMIT ?
            """, (self.source, float("inf") if once else time.time(), -1 if once else 32)).fetchall()
            failed = 0
            for key, route, raw, production_run in rows:
                model = StageEdge if route == "stage-events" else RoutingFeedback
                try:
                    if production_run:
                        post(client, base, route, model.model_validate_json(raw), production_run=production_run)
                except (OSError, ValueError) as error:
                    if not (isinstance(error, HTTPError) and error.code == 412):
                        db.execute("UPDATE events SET next_try=? WHERE rowid=?", (time.time() + 5, key))
                        db.commit()
                        failed += 1
                        continue
                # An expired run, or a legacy entry without a run, cannot be replayed into another run.
                db.execute("DELETE FROM events WHERE rowid=?", (key,))
                db.commit()
        return failed

    def deliver(self, base, stopped):
        client = build_opener(ProxyHandler({}))
        previous_error = ""
        while not stopped.is_set():
            try:
                failed = self.flush(client, base)
                error = f"{failed} 条工序事件或分流反馈等待重试" if failed else ""
            except sqlite3.Error as problem:
                error = "事件队列读取失败 · " + str(problem)
            if error and error != previous_error:
                print(error, file=sys.stderr, flush=True)
            previous_error = error
            stopped.wait(0.25)


def run(args):
    client = source_client(args.url)
    workstation = build_opener(ProxyHandler({}))
    base = f"http://127.0.0.1:{args.port}/api/v1/lines/{PROCESS['line']}/live/"
    transform = (
        base_transform(args.base_to_scene) if getattr(args, "base_to_scene", None) else default_base_transform()
    ) if args.device == "abb" else None
    queue = PlcQueue(args.queue, args.url, base) if args.device == "plc" else None
    stopped = Event()
    worker = None
    if queue and not args.once:
        worker = Thread(target=queue.deliver, args=(base, stopped), daemon=True)
        worker.start()
    try:
        poll(args, client, workstation, base, transform, queue)
    finally:
        stopped.set()
        if worker:
            worker.join(timeout=sample_timeout + 0.5)


def poll(args, client, workstation, base, transform, queue):
    previous_status = None
    cache = RwsPollingCache() if args.device == "abb" else None
    failures = 0
    previous_access = None
    while True:
        started = time.monotonic()
        recording = False
        try:
            gate = json.loads(get(workstation, base + "access"))
            if not isinstance(gate, dict) or not isinstance(gate.get("enabled"), bool):
                raise ValueError("工作站未返回有效的实时接入状态")
            internal_abb = args.device == "abb" and gate.get("abbCollectorActive") is True
            if not gate["enabled"] or internal_abb:
                status = "IO 调试已开启，暂停现场采集" if not gate["enabled"] else "主机已启用机器人采集，暂停独立 ABB 采集"
                previous_access = None
                if previous_status != status:
                    print(status, file=sys.stderr, flush=True)
                    previous_status = status
                if args.once:
                    return
                time.sleep(0.5)
                continue
            access = gate["token"]
            if not isinstance(access, str) or len(access) != 32 or not access.isalnum():
                raise ValueError("工作站未返回有效的实时接入会话")
            if cache is not None and access != previous_access:
                cache = RwsPollingCache()
            previous_access = access
            route = f"{args.device}?access={access}"
            if args.device == "plc":
                body = json.loads(get(client, args.url))
                stamp = datetime.fromisoformat(body["sampledAt"].replace("Z", "+00:00"))
                if stamp.tzinfo is None or not 0 <= (datetime.now(timezone.utc) - stamp).total_seconds() <= sample_timeout:
                    raise ValueError("PLC 采样时间过期或时钟未同步")
                observation = PlcObservation.model_validate(body["observation"])
                queue.acquire(stamp, lambda: post(workstation, base, route, observation), body)
                if args.once and queue.flush(workstation, base, once=True):
                    raise ValueError("部分工序事件或分流反馈尚未确认，已保留待重试")
            else:
                recording = gate.get("traceRecording") is True
                observation = abb_sample(client, args, transform, cache)
                if time.monotonic() - started > sample_timeout:
                    raise ValueError("本轮控制器读数耗时超过工作站时效阈值")
                post(workstation, base, route, observation)
            status = "采集正常"
            failures = 0
        except (HTTPError, URLError, OSError, sqlite3.Error, ValueError, KeyError, TypeError, ElementTree.ParseError) as error:
            # Validation errors may contain input data. Only log their first line.
            status = "读取或上报失败 · " + str(error).splitlines()[0]
            failures += 1
            if cache:
                cache = RwsPollingCache()
            if args.once:
                raise RuntimeError(status) from None
        if status != previous_status:
            print(status, file=sys.stderr, flush=True)
            previous_status = status
        if args.once:
            return
        interval = args.interval
        if cache:
            if recording:
                interval = TRACE_MOTION_INTERVAL
            else:
                interval = max(interval, MIN_MOTION_INTERVAL if cache.running else IDLE_MOTION_INTERVAL)
            if failures:
                interval = max(interval, min(30.0, 1.5 * 2 ** min(failures - 1, 5)))
        time.sleep(max(0.01 if recording else 0.05, interval - (time.monotonic() - started)))


def main():
    parser = argparse.ArgumentParser(description="读取现场数据并上报本机工作站")
    parser.add_argument("--port", type=int, default=8000, help="本机工作站端口")
    parser.add_argument("--interval", type=float, default=0.25, help="两次读取间隔（秒）")
    parser.add_argument("--once", action="store_true")
    modes = parser.add_subparsers(dest="device", required=True)
    plc = modes.add_parser("plc", help="现场 PLC WebServer 或采集网关的带时间戳 JSON")
    plc.add_argument("--url", required=True)
    plc.add_argument("--queue", default=str(Path(__file__).resolve().parents[1] / "var/plc-collector.sqlite3"),
                     help="采样时间及待送达事件的本机 SQLite 文件")
    abb = modes.add_parser("abb", help="Robot Web Services 1.0")
    abb.add_argument("--url", required=True)
    abb.add_argument("--unit", default="ROB_1")
    abb.add_argument("--task", help="提供任务名时一并读取 RAPID 程序指针")
    abb.add_argument("--tool", default="tool0", help="已校核的实际工具名（默认 tool0）")
    abb.add_argument("--base-to-scene", default=None, help="可选现场标定 JSON（留空时使用 shared/process.json 默认位姿）")
    args = parser.parse_args()
    if not 0.05 <= args.interval < sample_timeout or not 1 <= args.port <= 65535:
        parser.error("请核对工作站端口和小于时效阈值的采样间隔")
    try:
        run(args)
    except KeyboardInterrupt:
        pass
    except (OSError, ValueError, KeyError, RuntimeError) as error:
        parser.exit(1, str(error) + "\n")


if __name__ == "__main__":
    main()
