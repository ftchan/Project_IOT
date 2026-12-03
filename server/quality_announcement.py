"""Publish the inspection photo and prepare a concise voice and chat report."""

from datetime import datetime
import json
import re
from sqlite3 import Error as ArchiveError
from urllib.parse import urlsplit
from uuid import NAMESPACE_URL, uuid5
from fastapi import HTTPException

from .operation_analysis import trajectory_summary
from .operation_archive import utc_stamp
from .speech_replies import request_completion
from .speech_reply_config import read_config, store_lock


_checks = {
    "coverage": "胶路覆盖率", "gap": "最长缺口", "thin": "胶宽偏窄项", "thick": "胶宽偏宽项",
    "spread": "胶宽波动", "spill": "越界溢胶", "residue": "区域外粘胶",
    "glare": "过曝占比", "dark": "暗部占比", "focus": "清晰度",
}
_readability = {"glare", "dark", "focus"}
_unit = {"%": "%", "px": "像素", "px²": "平方像素"}


def _value(value):
    return float(value) if isinstance(value, (int, float)) and abs(value) < 1_000_000 else None


def _measure(check):
    value = _value(check.get("value"))
    unit = _unit.get(check.get("unit"), "")
    if value is None:
        return f"{_checks[check['key']]}无法测量"
    lower, upper = _value(check.get("minimum")), _value(check.get("maximum"))
    rule = (f"，低于下限{lower:g}{unit}" if lower is not None and value < lower else
            f"，超过上限{upper:g}{unit}" if upper is not None and value > upper else "")
    return f"{_checks[check['key']]}{value:g}{unit}{rule}"


def summarize_quality(capture):
    status = capture["status"]
    checks = [item for item in capture.get("checks", []) if item.get("key") in _checks]
    failures = [item for item in checks if item.get("state") == "fail"]
    if status == "ok":
        coverage = next((item for item in checks if item["key"] == "coverage"), None)
        basis = f"{_measure(coverage)}，胶宽和连续性达标" if coverage and _value(coverage.get("value")) is not None else "胶路各项指标达标"
        return f"质检合格。{basis}。", []
    if status == "review":
        issue = next((item for item in failures if item["key"] in _readability), None)
        if not capture.get("located"):
            return "质检待复核。PCB 定位不可靠。", []
        if (capture.get("pose") or {}).get("method") == "outline":
            return "质检待复核。已定位 PCB 外框，胶路测量需要匹配此板型的配方。", []
        if issue:
            return f"质检待复核。{_measure(issue)}。", [issue]
        return "质检待复核。胶路测量不完整。", []
    if capture.get("glue") and capture["glue"].get("presence") is False:
        return "质检不合格。目标胶路未检出红胶。", failures[:2]
    if failures:
        main = next((item for item in failures if item["key"] == "gap"), failures[0])
        return f"质检不合格。{_measure(main)}。", [main]
    return "质检不合格。胶路异常。", []


def inspection_trace(archive, cycle_id, start_ms, captured_at):
    if archive is None or start_ms is None:
        return None
    recorded_ms = round(datetime.fromisoformat(captured_at).timestamp() * 1000)
    try:
        with archive.database() as db:
            rows = db.execute("""
                SELECT stage, elapsed, observed_ms, x_um, y_um, z_um, line FROM operation_trace
                WHERE cycle_id = ? AND observed_ms >= ? AND observed_ms <= ?
                ORDER BY observed_ms DESC, id DESC LIMIT 301
            """, (cycle_id, start_ms, recorded_ms)).fetchall()
    except (ArchiveError, OSError):
        return None
    points = [{
        "cycleId": cycle_id, "stage": row["stage"], "elapsedSeconds": row["elapsed"],
        "observedAt": utc_stamp(row["observed_ms"]),
        "tcpM": [row[axis] / 1_000_000 for axis in ("x_um", "y_um", "z_um")],
        "line": row["line"],
    } for row in reversed(rows[:300])]
    if not points:
        return None
    summaries = trajectory_summary(points)
    for stage in summaries:
        del stage["cycleId"]
    # Preserve the complete recent window for local statistics and send representative TCP positions.
    stride = max(1, (len(points) + 35) // 36)
    selected = points[::stride]
    if selected[-1] is not points[-1]:
        selected.append(points[-1])
    return {"stages": summaries, "truncated": len(rows) > 300, "sampleCount": len(points),
            "points": [{k: p[k] for k in ("stage", "elapsedSeconds", "tcpM", "line")} for p in selected]}


def _suggestions(capture, trace):
    with store_lock:
        ai = read_config().ai
    endpoint = urlsplit(ai.apiUrl)
    if endpoint.scheme != "https" or endpoint.hostname != "api.deepseek.com" or not ai.model:
        return {}
    evidence = {"inspection": {key: capture.get(key) for key in ("status", "located", "glue", "checks", "findings", "reason")}}
    prompt = (
        "输出一个 JSON 对象。qualityAdvice 用一条现场可执行的短句给出质检建议，直接写操作，最多二十六字。"
        "建议仅用于现场复核或继续抽检。省略分析工具、判定复述及故障推断，勿提出产品放行或修改安全参数。"
    )
    fields = ["qualityAdvice"]
    if trace:
        evidence["trajectory"] = trace
        fields.extend(("robotFinding", "robotAdvice"))
        prompt += (
            "robotFinding 概括拍照前已采样的机器人作业结果，robotAdvice 给一个有依据的轨迹复核或优化建议，"
            "各最多二十六字。稀疏采样时建议补采，不能推断运行故障、完整路径或整周期状态。"
        )
    else:
        prompt += "只写质检建议，不提机器人、轨迹或设备运动。"
    raw, _ = request_completion(
        ai, prompt, json.dumps(evidence, ensure_ascii=False), request_timeout=7, max_tokens=280,
        response_format={"type": "json_object"}, thinking={"type": "disabled"},
    )
    response = json.loads(raw) if isinstance(raw, str) else None
    if not isinstance(response, dict):
        return {}
    result = {}
    for field in fields:
        value = response.get(field)
        if isinstance(value, str):
            value = value.strip().rstrip("。！")
            if re.fullmatch(r"[\u4e00-\u9fffA-Za-z0-9%、，.＋－/ \-]{3,32}", value):
                if field != "qualityAdvice" or not re.search(r"机器人|轨迹|TCP|关节|走位|OpenCV|放行", value, re.I):
                    result[field] = value + "。"
    return result


def announce_quality(workcell, identifier, board, capture, source, trace_start_ms=None):
    event = {
        "id": identifier, "turnId": str(uuid5(NAMESPACE_URL, f"pcba-inspection/{identifier}")),
        "cycleId": board, "capturedAt": capture["capturedAt"], "imageUrl": capture["imageUrl"],
        "source": source, "result": capture["status"], "text": None,
        "checks": capture.get("checks", []), "located": capture.get("located", False),
        "pose": capture.get("pose"), "reason": capture.get("reason"),
    }
    if capture.get("overlayUrl"):
        event["annotationUrl"] = capture["overlayUrl"] + "?combined=true"
    workcell.publish_quality_announcement(event)
    trace = inspection_trace(workcell.archive, board, trace_start_ms, capture["capturedAt"])
    try:
        ai = _suggestions(capture, trace)
    except (HTTPException, OSError, ValueError):
        ai = {}
    text, checks = summarize_quality(capture)
    key = checks[0]["key"] if checks else None
    if capture["status"] == "ok":
        quality_advice = "建议保持当前点胶设置，按计划抽检。"
    elif (capture.get("pose") or {}).get("method") == "outline":
        quality_advice = "建议核对当前板型和质检配方。"
    elif capture["status"] == "review":
        quality_advice = "建议确认工件完整入镜和补光后复拍。"
    elif capture.get("glue") and capture["glue"].get("presence") is False:
        quality_advice = "建议核对点胶和出胶情况。"
    elif key in ("coverage", "gap"):
        quality_advice = "建议复核缺胶或断胶位置。"
    elif key in ("thin", "thick", "spread"):
        quality_advice = "建议复核胶宽和出胶一致性。"
    else:
        quality_advice = "建议查看质检照片，复核胶路边界。"
    text += ai.get("qualityAdvice", quality_advice)
    if trace:
        finding = f"拍照前记录到{trace['sampleCount']}个机器人轨迹点。"
        advice = ("建议复核点胶和到达相机位的走位。" if any(s["adjacentPairsWithinOneSecond"] for s in trace["stages"])
                  else "建议补采轨迹后评估走位。")
        text += ai.get("robotFinding", finding) + ai.get("robotAdvice", advice)
    workcell.publish_quality_announcement({**event, "text": text, "analysisSource": "deepseek" if ai else "local"})
