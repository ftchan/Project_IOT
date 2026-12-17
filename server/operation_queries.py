"""Read-only queries shared by HTTP endpoints and the local assistant."""

from contextlib import nullcontext
import json
import logging
import sqlite3
import time
from math import ceil, isfinite
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, FiniteFloat, model_validator

from .local_access import require_monitor_or_local
from .operation import PROCESS, normalize_address
from .operation_archive import utc_stamp
from .vision import inspection_status
from .vision_api import database as vision_database

Stage = Literal["infeed", "dispense", "inspect", "cure", "gantry"]
Resource = Literal["trajectory", "duration", "program", "robot", "plc", "quality", "status"]
BASE = f'/api/v1/lines/{PROCESS["line"]}/operations'
RESOURCES = {
    "trajectory": ("机器人作业轨迹", "机器人 TCP 的 X/Y/Z 场景坐标，Y 向上，单位 m。"),
    "duration": ("作业时长", "工件累计秒数、PLC 工序计时、工序切换估时和首末采样跨度。"),
    "program": ("机器人程序", "机器人上报的程序名称、当前 RAPID 行号和语句。"),
    "robot": ("机器人六轴", "机器人 J1–J6 角度（°）、负载（%）、夹爪开度比例和运行状态。"),
    "plc": ("PLC 点位", "PLC 实际上报的位值和运行状态。可按 address 查询单个位。"),
    "quality": ("视觉质检", "拍摄时间、OK/NG、判定方式、照片来源及测量值。可按工件编号或质检记录编号查询。"),
    "status": ("设备接入状态", "最新 PLC、机器人连接状态与 IO 调试状态，无历史过滤。"),
}


class OperationQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cycleId: str | None = Field(default=None, min_length=1, max_length=80, description="工件编号；未指定工件或日期时查询最近作业")
    stage: list[Stage] = Field(default_factory=list, max_length=5, description="工序 ID，可重复传参")
    start: AwareDatetime | None = Field(default=None, description="ISO 8601 起始时刻，含时区（包含）")
    end: AwareDatetime | None = Field(default=None, description="ISO 8601 截止时刻，含时区（不包含）")
    startElapsed: FiniteFloat | None = Field(default=None, ge=0, description="工件累计秒数下限（包含）")
    endElapsed: FiniteFloat | None = Field(default=None, ge=0, description="工件累计秒数上限（包含）")
    address: str | None = Field(default=None, pattern=r"^[IQMV]\d{1,5}\.[0-7]$", description="PLC 位地址，仅适用于 PLC 接口")
    limit: int = Field(default=100, ge=1, le=500, description="最多返回的行数，优先返回最近数据")

    @model_validator(mode="after")
    def valid_range(self):
        if self.start is not None and self.end is not None and self.start >= self.end:
            raise ValueError("开始时间须早于结束时间")
        if self.startElapsed is not None and self.endElapsed is not None and self.startElapsed > self.endElapsed:
            raise ValueError("累计秒数上限须大于或等于下限")
        return self


def as_millis(value):
    return ceil(value.timestamp() * 1000)


def catalog():
    return {
        "resources": [{"id": name, "method": "GET", "path": f"{BASE}/{name}", "label": label, "description": description}
                      for name, (label, description) in RESOURCES.items()],
        "parameters": OperationQuery.model_json_schema()["properties"],
        "stages": [{"id": step["id"], "label": step["label"]} for step in PROCESS["steps"]],
    }


def filter_samples(device, query):
    clauses, values = (["device = ?"], [device]) if device else ([], [])
    for clause, value in (
        ("cycle_id = ?", query.cycleId),
        ("observed_ms >= ?", as_millis(query.start) if query.start else None),
        ("observed_ms < ?", as_millis(query.end) if query.end else None),
        ("elapsed >= ?", query.startElapsed),
        ("elapsed <= ?", query.endElapsed),
    ):
        if value is not None:
            clauses.append(clause)
            values.append(value)
    if query.stage:
        clauses.append("stage IN (" + ",".join("?" for _ in query.stage) + ")")
        values.extend(query.stage)
    return " AND ".join(clauses) or "1", values


def sample_fields(resource, row, query):
    sample = json.loads(row["payload"])
    result = {"cycleId": row["cycle_id"], "stage": row["stage"],
              "observedAt": utc_stamp(row["observed_ms"]), "elapsedSeconds": row["elapsed"]}
    if resource == "trajectory":
        return {**result, "tcpM": sample["tcpM"], "program": sample.get("program") or None, "line": sample.get("line")}
    if resource == "program":
        return {**result, **{key: sample.get(key) or None for key in ("program", "line", "statement")}}
    if resource == "robot":
        return {**result, **{key: sample.get(key) for key in ("joints", "loads", "opening", "running")}}
    io = sample["io"]
    if query.address:
        address = normalize_address(query.address)
        io = {address: io.get(address)}
    return {**result, "io": io, "running": sample["running"]}


def duration_rows(db, query):
    # Aggregate each source before combining it. Keep the sample and edge
    # predicates identical so a time slice never completes a clipped pair.
    where, values = filter_samples(None, query)
    sliced = any(v is not None for v in (query.start, query.end, query.startElapsed, query.endElapsed))
    # Replay visits have no absolute exit timestamp. Only include whole visits.
    visit_scope = OperationQuery(cycleId=query.cycleId, stage=query.stage)
    visit_where, visit_values = filter_samples(None, visit_scope) if query.cycleId and not sliced else ("0", [])
    return db.execute(f"""
        WITH evidence AS (
            SELECT cycle_id, stage, MAX(observed_ms) AS stamp, MAX(elapsed) AS peak,
                   MIN(observed_ms) AS first_ms, MAX(observed_ms) AS last_ms,
                   MIN(elapsed) AS first_elapsed, MAX(elapsed) AS last_elapsed, COUNT(*) AS samples,
                   NULL AS measured, NULL AS visits, NULL AS pairs, NULL AS transition_span
            FROM operation_samples WHERE device='plc' AND {where} GROUP BY cycle_id, stage
            UNION ALL
            SELECT cycle_id, stage, MAX(stamp), MAX(peak), NULL, NULL, NULL, NULL, 0,
                   CASE WHEN COUNT(seconds)=COUNT(*) THEN SUM(seconds) END, COUNT(*), COUNT(seconds), NULL
            FROM (
                SELECT cycle_id, stage, visit, MAX(observed_ms) AS stamp, MAX(elapsed) AS peak,
                       MAX(CASE WHEN phase='end' THEN elapsed END)
                       - MAX(CASE WHEN phase='start' THEN elapsed END) AS seconds
                FROM stage_edges WHERE {where} GROUP BY cycle_id, stage, visit
            ) GROUP BY cycle_id, stage
            UNION ALL
            SELECT cycle_id, stage, MAX(start_ms), MAX(COALESCE(end_elapsed, start_elapsed)),
                   NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL,
                   CASE WHEN COUNT(CASE WHEN end_elapsed >= start_elapsed THEN 1 END)=COUNT(*)
                        THEN SUM(end_elapsed - start_elapsed) END
            FROM operation_trace_visits WHERE {visit_where} GROUP BY cycle_id, stage
        ), combined AS (
            SELECT cycle_id, stage, MAX(stamp) AS stamp, MAX(peak) AS peak,
                   MAX(first_ms) AS first_ms, MAX(last_ms) AS last_ms,
                   MAX(first_elapsed) AS first_elapsed, MAX(last_elapsed) AS last_elapsed,
                   MAX(samples) AS samples, MAX(measured) AS measured, MAX(visits) AS visits,
                   MAX(pairs) AS pairs, MAX(transition_span) AS transition_span
            FROM evidence GROUP BY cycle_id, stage
        )
        SELECT *, MAX(peak) OVER (PARTITION BY cycle_id) AS cycle_elapsed
        FROM combined ORDER BY stamp DESC, cycle_id, stage LIMIT ?
    """, [*values, *values, *visit_values, query.limit + 1]).fetchall()


def replay_duration_rows(db, query):
    # Independent of sample/edge aggregation. Never include an unclosed visit
    # in a stage estimate, or infer a whole cycle from a clipped time range.
    if not query.cycleId or any(v is not None for v in (query.start, query.end, query.startElapsed, query.endElapsed)):
        return []
    where, values = filter_samples(None, query)
    rows = db.execute(f"""
        SELECT cycle_id, stage, MAX(COALESCE(end_elapsed, start_elapsed)) AS peak,
               CASE WHEN MIN(CASE WHEN end_elapsed >= start_elapsed THEN 1 ELSE 0 END)=1
                    THEN SUM(end_elapsed - start_elapsed) END AS transition_span
        FROM operation_trace_visits WHERE {where}
        GROUP BY cycle_id, stage ORDER BY MAX(start_ms) DESC, stage
    """, values).fetchall()
    total = max((row["peak"] for row in rows), default=None)
    return [dict(row, cycle_elapsed=total, samples=0, first_elapsed=None, last_elapsed=None,
                 measured=None, pairs=0, visits=0) for row in rows[:query.limit + 1]]


class StageEdge(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    cycleId: str = Field(min_length=1, max_length=80)
    stage: Stage
    visit: int = Field(default=1, ge=1, le=10000)
    phase: Literal["start", "end"]
    elapsedSeconds: FiniteFloat = Field(ge=0)


def record_stage_edge(archive, edge, *, commit_guard=nullcontext):
    key = (edge.cycleId, edge.stage, edge.visit)
    with archive.database() as db:
        db.execute("BEGIN IMMEDIATE")
        times = dict(db.execute("SELECT phase, elapsed FROM stage_edges WHERE cycle_id=? AND stage=? AND visit=?", key))
        previous = times.get(edge.phase)
        if previous is not None:
            if previous != edge.elapsedSeconds:
                raise HTTPException(409, "同一工序事件已记录其他 PLC 累计时刻")
            return
        times[edge.phase] = edge.elapsedSeconds
        if "start" in times and "end" in times and times["start"] > times["end"]:
            raise HTTPException(409, "工序结束时刻早于开始时刻")
        with commit_guard():
            db.execute("INSERT INTO stage_edges(cycle_id,stage,visit,phase,elapsed,observed_ms) VALUES (?,?,?,?,?,?)",
                       (*key, edge.phase, edge.elapsedSeconds, round(time.time() * 1000)))
            db.commit()


def cycle_range(row):
    return {
        "cycleId": row["cycle_id"], "stage": row["stage"],
        "firstObservedAt": utc_stamp(row["first_ms"]) if row["samples"] else None,
        "lastObservedAt": utc_stamp(row["last_ms"]) if row["samples"] else None, "firstElapsedSeconds": row["first_elapsed"],
        "lastElapsedSeconds": row["last_elapsed"],
        "observedSpanSeconds": round(row["last_elapsed"] - row["first_elapsed"], 3) if row["samples"] else None,
        "transitionDurationSeconds": round(row["transition_span"], 3) if row["transition_span"] is not None else None,
        "measuredDurationSeconds": round(row["measured"], 3) if row["measured"] is not None else None,
        "completeVisits": row["pairs"] or 0, "reportedVisits": row["visits"] or 0,
        "maxObservedCycleElapsedSeconds": row["cycle_elapsed"],
        "sampleCount": row["samples"],
    }


def quality_rows(query, *, final_only=False, verdict=None):
    clauses, values = ["s.source IN ('camera', 'files', 'simulation')"], []
    if final_only:
        clauses.extend(("c.sequence = 2", "json_extract(c.result, '$.status') IN ('ok', 'ng', 'review')",
                        "COALESCE(json_extract(c.result, '$.sampleOnly'), 0) = 0"))
    if verdict:
        clauses.append("json_extract(c.result, '$.status') IN ('ng', 'review')" if verdict == "ng" else
                       "json_extract(c.result, '$.status') = 'ok'")
    if query.cycleId:
        clauses.append("(s.workpiece = ? OR s.id = ?)")
        values.extend([query.cycleId, query.cycleId])
    if query.start:
        clauses.append("c.recorded >= ?")
        values.append(utc_stamp(as_millis(query.start)))
    if query.end:
        clauses.append("c.recorded < ?")
        values.append(utc_stamp(as_millis(query.end)))
    with vision_database() as db:
        rows = db.execute(f"""
            SELECT s.id, s.workpiece, s.source, s.recipe, c.recorded, c.sequence, c.result
            FROM captures AS c JOIN sessions AS s ON s.id = c.session_id
            WHERE {" AND ".join(clauses)} ORDER BY c.recorded DESC, s.rowid DESC, c.sequence DESC LIMIT ?
        """, [*values, query.limit + 1]).fetchall()
    data = []
    for row in rows:
        result = json.loads(row["result"])
        if "status" in result:
            result["status"] = inspection_status(result["status"])
        config = json.loads(row["recipe"])
        data.append({"inspectionId": row["id"], "workpiece": row["workpiece"], "source": row["source"],
                     "recipe": {key: config.get(key) for key in ("id", "revision", "name")},
                     "capturedAt": row["recorded"], "sequence": row["sequence"], "glueMeasurementUnit": "rectified-px",
                     **{key: result[key] for key in (
                         "status", "located", "reason", "pose", "glue", "findings", "checks", "regions", "bindingSource",
                         "cycleElapsed", "judgmentSource", "evidenceSource", "presetAnalysis", "liveAnalysis", "sampleOnly",
                     ) if key in result}})
    return data


def read_operation(archive, workcell, resource, scope, *, full_trajectory=False):
    query = scope
    if resource == "status":
        snapshot = workcell.snapshot()
        status = snapshot["workcell"]
        frame = snapshot["frame"]
        return {"resource": resource, "filters": {}, "truncated": False, "rows": [{
            "observedAt": utc_stamp(snapshot["sentAt"]),
            "cycleId": frame["cycleId"] if frame else None, "stage": frame["stage"] if frame else None,
            **{key: status[key] for key in ("plc", "abb", "liveReady", "liveRunning", "ioDebugEnabled", "missingPoints", "unlinkedStage")},
        }]}
    if resource != "quality" and not (query.cycleId or query.start or query.end):
        query = query.model_copy(update={"cycleId": archive.latest_cycle()})
    # A complete trajectory is only needed for a single known cycle.
    full_trajectory = full_trajectory and resource == "trajectory" and query.cycleId is not None
    if resource == "quality":
        if query.stage and "inspect" not in query.stage:
            rows = []
        elif query.startElapsed is not None or query.endElapsed is not None:
            raise HTTPException(422, "质检记录没有作业累计秒数，请改用拍摄时间或工件编号。")
        else:
            rows = quality_rows(query)
    else:
        if resource == "duration":
            with archive.database() as db:
                try:
                    rows = [cycle_range(row) for row in duration_rows(db, query)]
                except (sqlite3.Error, OSError, OverflowError, ValueError, TypeError):
                    logging.getLogger(__name__).exception("Duration aggregation failed (SQLite %s)", sqlite3.sqlite_version)
                    replay = replay_duration_rows(db, query)
                    if not replay:
                        raise
                    rows = [dict(cycle_range(row), timingFallback="replay") for row in replay]
        elif resource == "trajectory":
            trace_where, trace_values = filter_samples(None, query)
            limit = -1 if full_trajectory else query.limit + 1
            with archive.database() as db:
                trace = db.execute(f"""
                    SELECT cycle_id, stage, observed_ms, elapsed, x_um, y_um, z_um, program, line FROM operation_trace
                    WHERE {trace_where} ORDER BY observed_ms DESC, id DESC LIMIT ?
                """, [*trace_values, limit]).fetchall()
                if trace:
                    rows = [{
                        "cycleId": row["cycle_id"], "stage": row["stage"],
                        "observedAt": utc_stamp(row["observed_ms"]), "elapsedSeconds": row["elapsed"],
                        "tcpM": [row[key] / 1_000_000 for key in ("x_um", "y_um", "z_um")],
                        "program": row["program"], "line": row["line"],
                    } for row in trace]
                else:
                    where, values = filter_samples("abb", query)
                    raw = db.execute(f"""
                        SELECT * FROM operation_samples WHERE {where}
                        AND CASE WHEN json_valid(payload) THEN
                            json_extract(payload,'$.tcpValid') IS NOT 0
                            AND json_type(payload,'$.tcpM') = 'array'
                            AND json_array_length(payload,'$.tcpM') = 3
                            AND json_type(payload,'$.tcpM[0]') IN ('integer','real')
                            AND json_type(payload,'$.tcpM[1]') IN ('integer','real')
                            AND json_type(payload,'$.tcpM[2]') IN ('integer','real')
                        ELSE 0 END
                        ORDER BY observed_ms DESC, id DESC LIMIT ?
                    """, [*values, limit]).fetchall()
                    points = (sample_fields(resource, row, query) for row in raw)
                    rows = [point for point in points if all(isfinite(value) for value in point["tcpM"])]
        else:
            where, values = filter_samples("plc" if resource == "plc" else "abb", query)
            with archive.database() as db:
                raw = db.execute(f"""
                    SELECT * FROM operation_samples WHERE {where}
                    ORDER BY observed_ms DESC, id DESC LIMIT ?
                """, [*values, query.limit + 1]).fetchall()
            rows = [sample_fields(resource, row, query) for row in raw]
    result = rows if full_trajectory else rows[:query.limit]
    if resource in {"trajectory", "program", "robot", "plc"}:
        result.reverse()
    filters = query.model_dump(mode="json", exclude_none=True, exclude={"limit"} if full_trajectory else None)
    return {"resource": resource, "filters": filters, "truncated": len(rows) > len(result), "rows": result}


def source_summary(data):
    return {"label": RESOURCES[data["resource"]][0],
            "rowCount": len(data["rows"]), "truncated": data["truncated"]}


def operation_router(archive, workcell):
    router = APIRouter(prefix=BASE, tags=["operations"], dependencies=[Depends(require_monitor_or_local)])

    @router.get("/catalog")
    def query_catalog():
        return catalog()

    @router.get("/{resource}")
    def query_resource(resource: Resource, query: Annotated[OperationQuery, Query()]):
        if query.address and resource != "plc":
            raise HTTPException(422, "address 仅适用于 PLC 点位接口。")
        return read_operation(archive, workcell, resource, query)

    return router
