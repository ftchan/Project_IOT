"""Replay actual archived observations and associate each board with its inspection and routing receipts."""

from collections import defaultdict
from contextlib import contextmanager, nullcontext
from datetime import datetime, timezone
from heapq import nsmallest
import json
import time
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from .local_access import require_local
from .operation import PROCESS, production_run_header, sample_timeout, stages
from .operation_archive import utc_stamp
from .operation_queries import StageEdge, record_stage_edge
from .trace_workspace import delete_history_rows, trace_exclusions, valid_cycle_id
from .vision import inspection_status
from .vision_api import BASE as VISION_BASE, database as vision_database
from .vision_profiles import recipe_digest


SHARED_CAPTURE_FILTER = """
    AND NOT EXISTS (SELECT 1 FROM json_each(?) rule WHERE rule.key=s.workpiece AND NOT EXISTS (
        SELECT 1 FROM json_each(rule.value) shot
        WHERE json_extract(shot.value,'$[0]')=s.id AND json_extract(shot.value,'$[1]')=c.sequence
    ))
"""


class RoutingFeedback(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    eventId: str = Field(min_length=1, max_length=100)
    cycleId: str = Field(min_length=1, max_length=80)
    inspectionId: str = Field(min_length=1, max_length=80)
    source: Literal["plc", "abb"]
    phase: Literal["accepted", "completed"]
    destination: Literal["uv", "finished", "reject"]
    observedAt: AwareDatetime


def record_feedback(archive, event, *, commit_guard=nullcontext):
    observed = event.observedAt.astimezone(timezone.utc).isoformat(timespec="milliseconds")
    values = (event.source, event.eventId, event.cycleId, event.inspectionId, event.phase, event.destination, observed)
    with archive.database() as db:
        db.execute("BEGIN IMMEDIATE")
        prior = db.execute("""
            SELECT source, event_id, cycle_id, inspection_id, phase, destination, observed_at
            FROM routing_events WHERE source = ? AND event_id = ?
        """, values[:2]).fetchone()
        if prior:
            if tuple(prior) != values:
                raise HTTPException(409, "反馈事件编号已用于不同内容")
            return
        with vision_database() as vision:
            shot = vision.execute("""
                SELECT c.result FROM sessions s JOIN captures c ON c.session_id = s.id
                WHERE s.id = ? AND s.workpiece = ? AND s.source = 'camera' AND c.sequence = 2
            """, (event.inspectionId, event.cycleId)).fetchone()
        result = json.loads(shot["result"]) if shot else {}
        if result.get("bindingSource") != "plc":
            raise HTTPException(409, "反馈须对应本工件已绑定 PLC 的相机质检记录")
        with commit_guard():
            db.execute("""
                INSERT INTO routing_events(source, event_id, cycle_id, inspection_id, phase,
                                          destination, observed_at, verdict, received_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (*values, inspection_status(result["status"]), round(time.time() * 1000)))
            db.commit()


def inspections(ids, capture_rules=None):
    """Read metadata only; evidence images remain separately addressable."""
    grouped = defaultdict(list)
    with vision_database() as db:
        rows = db.execute(f"""
            SELECT s.id, s.workpiece, s.source, s.recipe, c.recorded, c.sequence, c.result
            FROM sessions s JOIN captures c ON c.session_id = s.id
            WHERE s.workpiece IN ({','.join('?' for _ in ids)}) AND s.source IN ('camera','files')
            {SHARED_CAPTURE_FILTER}
            ORDER BY c.recorded, c.rowid
        """, (*ids, json.dumps(capture_rules or {})))
        for row in rows:
            result = json.loads(row["result"])
            if result.get("bindingSource") == "standalone" or (
                row["workpiece"] == row["id"] and result.get("bindingSource") != "plc"
            ):
                continue
            prefix = f"{VISION_BASE}/sessions/{row['id']}/evidence/{row['sequence']}"
            config = json.loads(row["recipe"])
            grouped[row["workpiece"]].append({
                "cycleId": row["workpiece"], "sessionId": row["id"], "captureSeq": row["sequence"],
                "at": result.get("cycleElapsed"), "capturedAt": row["recorded"], "source": row["source"],
                "bindingSource": result.get("bindingSource", "manual"),
                **({"evidenceSource": result["evidenceSource"]} if "evidenceSource" in result else {}),
                "result": inspection_status(result.get("status", "ng")),
                "image": prefix + "/image", "overlay": prefix + "/overlay?combined=true",
                "reason": result.get("reason", ""), "checks": result.get("checks", []),
                "glue": result.get("glue"), "measurements": {},
                "recipe": {**{key: config.get(key) for key in ("name", "id", "revision")},
                           "digest": recipe_digest(config)
                           if config.get("id") and config.get("revision") and "minCoveragePct" in config else None},
            })
    return grouped


def routing_rows(db, ids):
    grouped = defaultdict(list)
    for row in db.execute(f"""
        SELECT * FROM routing_events WHERE cycle_id IN ({','.join('?' for _ in ids)})
        ORDER BY observed_at, received_ms, rowid
    """, ids):
        grouped[row["cycle_id"]].append({
            "eventId": row["event_id"], "source": row["source"], "inspectionId": row["inspection_id"],
            "verdict": inspection_status(row["verdict"]), "phase": row["phase"], "destination": row["destination"],
            "observedAt": row["observed_at"], "receivedAt": utc_stamp(row["received_ms"]),
        })
    return grouped


def cycle_ends(db, ids):
    rows = db.execute(f"""
        SELECT cycle_id, status, elapsed, observed_ms FROM operation_cycle_ends
        WHERE cycle_id IN ({','.join('?' for _ in ids)})
    """, ids)
    return {row["cycle_id"]: {"cycleId": row["cycle_id"], "status": row["status"],
                              "elapsed": row["elapsed"], "observedAtMs": row["observed_ms"]} for row in rows}


def cycle_summary(cycle_id, duration, shots, receipts, end=None):
    arrivals = [event for event in receipts if event["phase"] == "completed"]
    terminals = [event for event in arrivals if event["destination"] in ("finished", "reject")]
    relevant = terminals or arrivals or receipts
    last = relevant[-1] if relevant else None
    coating = [shot for shot in shots if shot["captureSeq"] == 2]
    bound = [shot for shot in coating if shot["bindingSource"] == "plc"]
    chosen = next(iter(reversed(bound or coating)), None)
    destinations = {event["destination"] for event in arrivals}
    conflict = any(event["verdict"] != ("ng" if event["destination"] == "reject" else "ok") for event in receipts)
    contradictory_arrivals = "reject" in destinations and bool(destinations - {"reject"})
    conflict |= contradictory_arrivals
    verdict = last["verdict"] if last else (chosen["result"] if chosen else None)
    robot_end = end["status"] if end and end["status"] in ("ok", "ng") else None
    if robot_end:
        conflict |= verdict in ("ok", "ng") and verdict != robot_end
        verdict = robot_end
    decision_id = last["inspectionId"] if last else (chosen["sessionId"] if chosen else None)
    summary = {
        "cycleId": cycle_id, "duration": duration, "captureCount": len(shots),
        "result": verdict, "decisionInspectionId": decision_id,
        "destination": (("finished" if robot_end == "ok" else "reject") if robot_end else
                        (terminals[-1]["destination"] if terminals and not contradictory_arrivals else None)),
        "routingConflict": conflict,
    }
    if end:
        summary["end"] = end
    return summary


def cycle_candidates(db, limit, cycle_id=None, search=""):
    condition = "WHERE cycle_id NOT IN (SELECT cycle_id FROM trace_excluded_cycles)"
    args = []
    if cycle_id is not None:
        condition += " AND cycle_id = ?"
        args.append(cycle_id)
    if search:
        condition += " AND instr(lower(cycle_id), lower(?)) > 0"
        args.append(search)
    excluded = trace_exclusions(db)
    capture_rules = {key: json.loads(keys) for key, keys in db.execute("SELECT * FROM shared_trace_captures")}
    rows = db.execute(f"""
        SELECT cycle_id, MAX(duration) AS duration, MAX(stamp) AS stamp FROM (
            SELECT * FROM (SELECT cycle_id, elapsed AS duration, observed_ms AS stamp
            FROM operation_cycle_rollup {condition} ORDER BY observed_ms DESC, cycle_id LIMIT ?)
            UNION ALL
            SELECT cycle_id, 0 AS duration, MAX(received_ms) AS stamp FROM routing_events
            {condition} GROUP BY cycle_id
            UNION ALL
            SELECT cycle_id, MAX(elapsed), MAX(observed_ms) FROM stage_edges {condition} GROUP BY cycle_id
        ) GROUP BY cycle_id ORDER BY stamp DESC, cycle_id LIMIT ?
    """, (*args, limit, *args, *args, limit))
    recent = {row["cycle_id"]: (row["stamp"], row["duration"]) for row in rows}
    with vision_database() as vision:
        photo_rows = vision.execute(f"""
            SELECT s.workpiece, MAX(c.recorded) AS last_shot,
                   MAX(json_extract(c.result, '$.cycleElapsed')) AS elapsed
            FROM sessions s JOIN captures c ON c.session_id = s.id
            WHERE s.source IN ('camera','files') AND s.workpiece != s.id
            AND COALESCE(json_extract(c.result,'$.bindingSource'),'manual') != 'standalone'
            AND s.workpiece NOT IN (SELECT value FROM json_each(?))
            {SHARED_CAPTURE_FILTER}
            {'AND s.workpiece = ?' if cycle_id is not None else ''}
            {'AND instr(lower(s.workpiece), lower(?)) > 0' if search else ''}
            GROUP BY s.workpiece ORDER BY last_shot DESC, s.workpiece LIMIT ?
        """, (json.dumps(list(excluded)), json.dumps(capture_rules), *args, limit))
        for row in photo_rows:
            prior_stamp, duration = recent.get(row["workpiece"], (0, 0))
            stamp = round(datetime.fromisoformat(row["last_shot"].replace("Z", "+00:00")).timestamp() * 1000)
            recent[row["workpiece"]] = max(stamp, prior_stamp), max(duration, row["elapsed"] or 0)
    return recent, capture_rules


def cycle_list(archive, limit, cycle_id=None):
    with archive.database() as db:
        recent, capture_rules = cycle_candidates(db, limit, cycle_id)
        ids = sorted(recent, key=lambda key: (-recent[key][0], key))[:limit]
        if not ids:
            return []
        routes = routing_rows(db, ids)
        ends = cycle_ends(db, ids)
    shots = inspections(ids, capture_rules)
    return [cycle_summary(i, recent[i][1], shots[i], routes[i], ends.get(i)) for i in ids]


def cycle_record_page(archive, limit, search="", cursor=None):
    after = None
    if cursor is not None:
        stamp, _, cycle_id = cursor.partition(":")
        try:
            after = (-int(stamp), cycle_id)
        except ValueError:
            raise HTTPException(422, "作业列表游标无效") from None
        if not cycle_id:
            raise HTTPException(422, "作业列表游标无效")
    with archive.database() as db:
        # Merge all matching sources before applying the cursor, so a photo can
        # move a cycle ahead of its operation timestamps without duplicating it.
        candidates, _ = cycle_candidates(db, -1, search=search.strip())
    keys = ((-stamp, cycle_id) for cycle_id, (stamp, _) in candidates.items())
    page = nsmallest(limit + 1, (key for key in keys if after is None or key > after))
    next_cursor = None
    if len(page) > limit:
        stamp, cycle_id = page[limit - 1]
        next_cursor = f"{-stamp}:{cycle_id}"
    return {"cycleIds": [cycle_id for _, cycle_id in page[:limit]], "nextCursor": next_cursor}


def replay_observations(rows, include_frames):
    frames, events, plc_samples = [], [], []
    plc = abb = None
    last_stage = None
    last_abb_id = None
    for row in rows:
        stage = row["stage"]
        if stage not in stages:
            continue
        if row["device"] == "plc":
            if stage != last_stage:
                if frames:
                    frames[-1]["validUntil"] = min(frames[-1]["validUntil"], row["elapsed"])
                events.append({"type": "stage", "stage": stage, "label": PROCESS["steps"][stages[stage]]["label"],
                               "at": row["elapsed"], "observedAt": utc_stamp(row["observed_ms"])})
                last_stage = stage
            if not include_frames:
                continue
            plc = row, json.loads(row["payload"])
            plc_samples.append({"elapsed": row["elapsed"], "stage": stage,
                                "validUntil": row["elapsed"] + sample_timeout,
                                "io": plc[1].get("io", {}), "registers": plc[1].get("registers", {})})
        else:
            abb = row, json.loads(row["payload"])
        if not abb or abb[0]["stage"] != stage or abb[0]["id"] == last_abb_id:
            continue
        pose = abb[0]
        age = abs(plc[0]["observed_ms"] - pose["observed_ms"]) / 1000 if plc and plc[0]["stage"] == stage else None
        paired = age is not None and age <= sample_timeout
        if not paired and not pose["cycle_id"].startswith("JOB-"):
            continue
        plc_data = plc[1] if paired else {}
        last_abb_id = pose["id"]
        index = stages[stage]
        frames.append({
            "source": "live", "cycleId": pose["cycle_id"], "sequence": pose["id"], "elapsed": pose["elapsed"],
            "stage": stage, "stageIndex": index, "stageProgress": 0, "captures": [],
            "observedAt": utc_stamp(pose["observed_ms"]),
            "validUntil": pose["elapsed"] + sample_timeout - (age if paired else 0),
            "plc": {"io": plc_data.get("io", {}), "registers": plc_data.get("registers", {}),
                    "step": index + 1, "captureSeq": 0},
            "abb": {key: value for key, value in abb[1].items() if key != "running"},
        })
    frames.sort(key=lambda frame: (frame["elapsed"], frame["sequence"]))
    plc_samples.sort(key=lambda sample: sample["elapsed"])
    return frames, events, plc_samples


def read_trace(db, cycle_id, stage=None, limit=PROCESS["trajectoryPointLimit"]):
    if db.execute("SELECT 1 FROM trace_excluded_cycles WHERE cycle_id=?", (cycle_id,)).fetchone():
        return {"tracePoints": [], "traceTruncated": False}
    where = "cycle_id=?" + (" AND stage=?" if stage else "")
    args = (cycle_id, stage) if stage else (cycle_id,)
    modern = db.execute(f"SELECT 1 FROM operation_trace WHERE {where} LIMIT 1", args).fetchone()
    if modern:
        table = "operation_trace"
        columns = "x_um / 1000000.0 AS x, y_um / 1000000.0 AS y, z_um / 1000000.0 AS z, program, line"
    else:
        table = "operation_samples"
        where += " AND device='abb' AND (json_extract(payload,'$.tcpValid') IS NOT 0)"
        columns = """json_extract(payload,'$.tcpM[0]') AS x, json_extract(payload,'$.tcpM[1]') AS y,
                     json_extract(payload,'$.tcpM[2]') AS z, json_extract(payload,'$.program') AS program,
                     json_extract(payload,'$.line') AS line"""
    rows = db.execute(f"""
        WITH ranked AS (
            SELECT id, stage, elapsed, ROW_NUMBER() OVER (PARTITION BY stage ORDER BY elapsed,id) AS rn,
                COUNT(*) OVER (PARTITION BY stage) AS total
            FROM {table} WHERE {where}
        )
        SELECT ranked.stage, ranked.elapsed, ranked.total, {columns}
        FROM ranked JOIN {table} USING(id)
        WHERE rn=total OR (rn-1) % MAX(1,(total+?-3)/(?-1))=0
        ORDER BY ranked.elapsed, ranked.id
    """, (*args, limit, limit)).fetchall()
    return {
        "tracePoints": [
            {"stage": row["stage"], "at": row["elapsed"], "tcpM": [row["x"], row["y"], row["z"]],
             "program": row["program"], "line": row["line"]}
            for row in rows if row["x"] is not None and row["y"] is not None and row["z"] is not None
        ],
        "traceTruncated": any(row["total"] > limit for row in rows),
    }


def read_cycle(archive, cycle_id, include_frames=True, include_trace=False):
    with archive.database() as db:
        db.execute("BEGIN")
        if db.execute("SELECT 1 FROM trace_excluded_cycles WHERE cycle_id=?", (cycle_id,)).fetchone():
            raise HTTPException(404, "工件记录不存在")
        capture_keys = db.execute("SELECT capture_keys FROM shared_trace_captures WHERE cycle_id=?", (cycle_id,)).fetchone()
        if include_frames:
            rows = db.execute("""
                WITH ranked AS (
                    SELECT id, ROW_NUMBER() OVER (PARTITION BY device ORDER BY observed_ms,id) AS rn,
                        COUNT(*) OVER (PARTITION BY device) AS total FROM operation_samples WHERE cycle_id=?
                )
                SELECT operation_samples.* FROM ranked JOIN operation_samples USING(id)
                WHERE rn=total OR (rn-1) % MAX(1,(total+?-3)/(?-1))=0 ORDER BY observed_ms,id
            """, (cycle_id, PROCESS["trajectoryPointLimit"], PROCESS["trajectoryPointLimit"])).fetchall()
        else:
            rows = db.execute("""
                WITH boundaries AS (
                    SELECT id, device, stage, elapsed, observed_ms,
                        LAG(stage) OVER (ORDER BY observed_ms,id) AS prior
                    FROM operation_samples WHERE cycle_id=? AND device='plc'
                )
                SELECT * FROM boundaries WHERE stage IS NOT prior ORDER BY observed_ms,id LIMIT 1000
            """, (cycle_id,)).fetchall()
        rollup = db.execute("SELECT elapsed FROM operation_cycle_rollup WHERE cycle_id=?", (cycle_id,)).fetchone()
        receipts = routing_rows(db, [cycle_id])[cycle_id]
        end = cycle_ends(db, [cycle_id]).get(cycle_id)
        trace = read_trace(db, cycle_id) if include_trace else {}
        timings = [dict(row) for row in db.execute("""
            SELECT stage, visit, MAX(CASE WHEN phase='start' THEN elapsed END) AS startElapsed,
                MAX(CASE WHEN phase='end' THEN elapsed END) AS endElapsed FROM stage_edges
            WHERE cycle_id=? GROUP BY stage, visit ORDER BY MIN(elapsed), visit
        """, (cycle_id,))]
        inferred = [dict(row) for row in db.execute("""
            SELECT stage, ROW_NUMBER() OVER (PARTITION BY stage ORDER BY start_ms) AS visit,
                start_elapsed AS startElapsed, end_elapsed AS endElapsed, 'io' AS source
            FROM operation_trace_visits WHERE cycle_id=? ORDER BY start_elapsed, start_ms LIMIT 1000
        """, (cycle_id,))]
    explicit_stages = {visit["stage"] for visit in timings}
    timings.extend(visit for visit in inferred if visit["stage"] not in explicit_stages)
    timings.sort(key=lambda visit: visit["startElapsed"] if visit["startElapsed"] is not None else visit["endElapsed"])
    shots = inspections([cycle_id], {cycle_id: json.loads(capture_keys[0])} if capture_keys else None)[cycle_id]
    if not rows and not receipts and not shots and not timings and not rollup:
        raise HTTPException(404, "工件记录不存在")
    frames, events, plc_samples = replay_observations(rows, include_frames)
    if timings:
        timed_stages = {visit["stage"] for visit in timings if visit["startElapsed"] is not None}
        events = [event for event in events if event.get("stage") not in timed_stages]
        events.extend({"type": "stage", "stage": visit["stage"], "at": visit["startElapsed"],
                       "label": PROCESS["steps"][stages[visit["stage"]]]["label"]}
                      for visit in timings if visit["startElapsed"] is not None and visit["stage"] in stages)
    for shot in shots:
        if shot["at"] is not None:
            events.append({"type": "capture", "at": shot["at"], "label": "固化前质检", "captureSeq": shot["captureSeq"],
                           "result": shot["result"], "observedAt": shot["capturedAt"]})
    duration = max([rollup["elapsed"] if rollup else 0] + [row["elapsed"] for row in rows] + [event["at"] for event in events] +
                   [item[key] for item in timings for key in ("startElapsed", "endElapsed") if item[key] is not None], default=0)
    summary = cycle_summary(cycle_id, duration, shots, receipts, end)
    result = {**summary, "captures": shots, "frames": frames, "events": sorted(events, key=lambda e: e["at"]),
              "routingEvents": receipts, "stageTimings": timings, **trace}
    if include_frames:
        result["plcSamples"] = plc_samples
    return result


def history_router(archive, workcell, shared_traces=None):
    router = APIRouter(prefix=f"/api/v1/lines/{PROCESS['line']}", tags=["cycle-history"])

    def active_cycles():
        status = workcell.status() if workcell is not None else {}
        return {status["liveCycleId"]} if status.get("liveCycleId") else set()

    def sync(cycle_id=None):
        if shared_traces is not None:
            shared_traces.sync(archive, cycle_id, active_cycles=active_cycles())

    def receive_event(writer, body, run):
        @contextmanager
        def guard():
            with workcell.production_event_access(run) as allowed:
                if not allowed:
                    raise HTTPException(412, "当前没有匹配的真实作业，生产事件未入库。")
                yield

        with guard():
            pass
        writer(archive, body, commit_guard=guard)

    @router.post("/live/stage-events", status_code=204, dependencies=[Depends(require_local)])
    def stage_event(body: StageEdge, run: Annotated[str | None, Header(alias=production_run_header)] = None):
        receive_event(record_stage_edge, body, run)

    @router.post("/live/routing", status_code=204, dependencies=[Depends(require_local)])
    def feedback(body: RoutingFeedback, run: Annotated[str | None, Header(alias=production_run_header)] = None):
        receive_event(record_feedback, body, run)

    @router.get("/routing/{cycle_id:path}")
    def routing(cycle_id: str, inspectionId: str | None = None):
        sync(cycle_id)
        with archive.database() as db:
            excluded = db.execute("SELECT 1 FROM trace_excluded_cycles WHERE cycle_id=?", (cycle_id,)).fetchone()
            events = [] if excluded else routing_rows(db, [cycle_id])[cycle_id]
        if inspectionId:
            events = [event for event in events if event["inspectionId"] == inspectionId]
        state = cycle_summary(cycle_id, 0, [], events)
        return {"destination": state["destination"], "routingConflict": state["routingConflict"], "routingEvents": events}

    @router.get("/cycles")
    def cycles(limit: int = Query(100, ge=1, le=200), cycleId: str | None = None):
        sync(cycleId)
        return {"cycles": cycle_list(archive, limit, cycleId)}

    @router.get("/cycle-records")
    def cycle_records(limit: Annotated[int, Query(ge=1, le=100)] = 25,
                      search: Annotated[str, Query(max_length=80)] = "",
                      cursor: Annotated[str | None, Query(max_length=512)] = None):
        sync()
        return cycle_record_page(archive, limit, search, cursor)

    @router.get("/trace/{cycle_id:path}")
    def trace(cycle_id: str, stage: str | None = None):
        if stage is not None and stage not in stages:
            raise HTTPException(422, "工序无效")
        sync(cycle_id)
        with archive.database() as db:
            return read_trace(db, cycle_id, stage)

    @router.get("/cycles/{cycle_id:path}")
    def cycle(cycle_id: str, includeFrames: bool = True, includeTrace: bool = False):
        sync(cycle_id)
        return read_cycle(archive, cycle_id, includeFrames, includeTrace)

    @router.delete("/cycles/{cycle_id:path}", status_code=204, dependencies=[Depends(require_local)])
    def remove_cycle(cycle_id: str):
        if not valid_cycle_id(cycle_id):
            raise HTTPException(422, "工件编号无效")
        if cycle_id in active_cycles():
            raise HTTPException(409, "当前作业正在运行，请结束作业后再删除。")
        sync(cycle_id)
        with archive.database() as db:
            removed = db.execute("SELECT deleted FROM trace_excluded_cycles WHERE cycle_id=?", (cycle_id,)).fetchone()
            if removed and removed[0]:
                return
        read_cycle(archive, cycle_id, include_frames=False)
        if cycle_id in active_cycles():
            raise HTTPException(409, "当前作业正在运行，请结束作业后再删除。")
        with archive.database() as db:
            db.execute("BEGIN IMMEDIATE")
            delete_history_rows(db, cycle_id)

    return router
