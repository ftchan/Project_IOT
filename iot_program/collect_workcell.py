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
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import (HTTPCookieProcessor, HTTPDigestAuthHandler, HTTPPasswordMgrWithDefaultRealm,
                            ProxyHandler, Request, build_opener)
from xml.etree import ElementTree

import numpy as np

from server.abb_collector import default_base_transform, rws_optional_state, rws_signals
from server.operation import AbbObservation, PlcObservation, PROCESS, sample_timeout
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


def post(client, base, route, model):
    request = Request(base + route, data=model.model_dump_json(exclude_none=True).encode(),
                      headers={"Content-Type": "application/json"}, method="POST")
    with client.open(request, timeout=sample_timeout) as response:
        if response.status != 204:
            raise ValueError("工作站未确认接收")


def base_transform(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    rotation = np.asarray(data["rotation"], dtype=float)
    origin = np.asarray(data["translationM"], dtype=float)
    if (rotation.shape != (3, 3) or origin.shape != (3,) or not np.isfinite(origin).all()
            or not np.isfinite(rotation).all() or not np.allclose(rotation.T @ rotation, np.eye(3), atol=1e-5)
            or not np.isclose(np.linalg.det(rotation), 1, atol=1e-5)):
        raise ValueError("坐标标定需包含正交右手旋转矩阵和以米为单位的三维平移")
    return rotation, origin


def rws_state(client, url, kind, title=None):
    root = ElementTree.fromstring(get(client, url))
    for row in root.findall(".//{*}li"):
        if row.get("class") == kind and (title is None or row.get("title") == title):
            return {el.get("class"): el.text or "" for el in row.findall("{*}span")}
    raise ValueError("控制器未返回 " + kind)


def abb_sample(client, args, transform):
    base_url = args.url.rstrip("/")
    unit = base_url + "/rw/motionsystem/mechunits/" + quote(args.unit, safe="")
    joints = rws_state(client, unit + "/jointtarget", "ms-jointtarget")
    tcp = rws_state(client, unit + "/robtarget?" + urlencode({"coordinate": "Base", "tool": args.tool}), "ms-robtargets")
    state = rws_state(client, base_url + "/rw/rapid/execution", "rap-execution")["ctrlexecstate"]
    if state not in {"running", "stopped"}:
        raise ValueError("RAPID 运行状态不可用")
    module_name, routine_name, program, line = None, None, "", None
    if args.task:
        try:
            pointer = rws_state(client, base_url + "/rw/rapid/tasks/" + quote(args.task, safe="") +
                                "/pcp", "pcp-info", "progpointer")
        except HTTPError as error:
            if error.code not in (400, 403, 404):
                raise
        except ValueError:
            pass
        else:
            module_name = (pointer.get("modulename") or pointer.get("modulemame") or "").strip() or None
            routine_name = (pointer.get("routinename") or "").strip() or None
            program = "/".join(v for v in (module_name, routine_name) if v)
            row = pointer.get("beginposition", "").partition(",")[0].strip()
            line = int(row) if row.isdecimal() and int(row) > 0 else None
    opmode_row = rws_optional_state(client, base_url + "/rw/panel/opmode", "pnl-opmode")
    op_mode = (opmode_row.get("opmode") or "").strip().upper() if opmode_row else None
    ctrl_row = rws_optional_state(client, base_url + "/rw/panel/ctrlstate", "pnl-ctrlstate")
    ctrl_state = (ctrl_row.get("ctrlstate") or "").strip().lower() if ctrl_row else None
    speed_row = rws_optional_state(client, base_url + "/rw/panel/speedratio", "pnl-speedratio")
    speed_ratio = None
    if speed_row and (raw_speed := (speed_row.get("speedratio") or "").strip()):
        try:
            speed_ratio = max(0, min(100, int(round(float(raw_speed)))))
        except ValueError:
            speed_ratio = None
    signals, robot_io = (None, None)
    try:
        fetched_signals, fetched_io = rws_signals(client, base_url)
        if fetched_signals:
            signals = fetched_signals
        if fetched_io:
            robot_io = fetched_io
    except (HTTPError, URLError, OSError, ValueError, ElementTree.ParseError, json.JSONDecodeError):
        pass
    rotation, origin = transform
    position = rotation @ (np.array([float(tcp[axis]) for axis in "xyz"]) / 1000) + origin
    return AbbObservation(
        running=state == "running",
        joints=[float(joints[f"rax_{i}"]) for i in range(1, 7)],
        tcpM=position.tolist(),
        io=robot_io,
        signals=signals,
        opMode=op_mode or None,
        ctrlState=ctrl_state or None,
        execState=state,
        speedRatio=speed_ratio,
        mechUnit=args.unit,
        tool=args.tool or None,
        task=args.task or None,
        module=module_name,
        routine=routine_name,
        program=program,
        line=line,
    )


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
                    UNIQUE(source,route,payload));
            """)

    def acquire(self, stamp, edges, receipts):
        current = stamp.astimezone(timezone.utc).isoformat(timespec="microseconds")
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            last = db.execute("SELECT stamp FROM samples WHERE source=?", (self.source,)).fetchone()
            if last and current < last[0]:
                raise ValueError("PLC 采样时间倒退")
            if last and current == last[0]:
                return False
            for route, items in (("stage-events", edges), ("routing", receipts)):
                db.executemany("INSERT OR IGNORE INTO events(source,route,payload) VALUES (?,?,?)",
                               ((self.source, route, item.model_dump_json()) for item in items))
            db.execute("INSERT OR REPLACE INTO samples VALUES (?,?)", (self.source, current))
            return True

    def flush(self, client, base, *, once=False):
        # Read events independently so a delayed receipt cannot hold up current PLC telemetry.
        with closing(sqlite3.connect(self.path)) as db:
            rows = db.execute("SELECT rowid,route,payload FROM events WHERE source=? AND next_try<=? ORDER BY rowid LIMIT ?",
                              (self.source, float("inf") if once else time.time(), -1 if once else 32)).fetchall()
            failed = 0
            for key, route, raw in rows:
                model = StageEdge if route == "stage-events" else RoutingFeedback
                try:
                    post(client, base, route, model.model_validate_json(raw))
                except (OSError, ValueError):
                    db.execute("UPDATE events SET next_try=? WHERE rowid=?", (time.time() + 5, key))
                    failed += 1
                else:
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
    while True:
        started = time.monotonic()
        try:
            if args.device == "plc":
                body = json.loads(get(client, args.url))
                stamp = datetime.fromisoformat(body["sampledAt"].replace("Z", "+00:00"))
                if stamp.tzinfo is None or not 0 <= (datetime.now(timezone.utc) - stamp).total_seconds() <= sample_timeout:
                    raise ValueError("PLC 采样时间过期或时钟未同步")
                observation = PlcObservation.model_validate(body["observation"])
                edges = [StageEdge.model_validate(event) for event in body.get("stageEvents", [])]
                receipts = [RoutingFeedback.model_validate(event) for event in body.get("routingEvents", [])]
                if queue.acquire(stamp, edges, receipts):
                    post(workstation, base, "plc", observation)
                if args.once and queue.flush(workstation, base, once=True):
                    raise ValueError("部分工序事件或分流反馈尚未确认，已保留待重试")
            else:
                observation = abb_sample(client, args, transform)
                if time.monotonic() - started > sample_timeout:
                    raise ValueError("本轮控制器读数耗时超过工作站时效阈值")
                post(workstation, base, "abb", observation)
            status = "采集正常"
        except (HTTPError, URLError, OSError, sqlite3.Error, ValueError, KeyError, TypeError, ElementTree.ParseError) as error:
            # Validation errors may contain input data. Only log their first line.
            status = "读取或上报失败 · " + str(error).splitlines()[0]
            if args.once:
                raise RuntimeError(status) from None
        if status != previous_status:
            print(status, file=sys.stderr, flush=True)
            previous_status = status
        if args.once:
            return
        time.sleep(max(0.05, args.interval - (time.monotonic() - started)))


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
    abb = modes.add_parser("abb", help="ABB Robot Web Services 1.0")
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
