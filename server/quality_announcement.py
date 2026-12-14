"""Publish the inspection photo and prepare a concise voice and chat report."""

from base64 import b64encode
from datetime import datetime
import json
import re
import time
from sqlite3 import Error as ArchiveError
from urllib.parse import urlsplit
from uuid import NAMESPACE_URL, uuid5
from fastapi import HTTPException

from .assistant_reply_format import (
    FORMAT_INSTRUCTION, PRODUCTION_REPORT_INSTRUCTION, format_assistant_reply, format_report_text, report_lines,
)
from .operation_analysis import select_trajectory_points, trajectory_summary
from .operation_archive import utc_stamp
from .speech_replies import request_completion
from .speech_reply_config import read_config, store_lock
from .vision import image_from_bytes, jpeg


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


def manual_precheck_report(inspection):
    """Describe one observation from the pending photo, without issuing a verdict."""
    result = inspection.result
    prompt = "请质量人员复核。"
    if not result.get("glue"):
        return "未能可靠定位胶路，" + prompt
    if any(c["key"] in _readability and c["state"] != "pass" for c in result["checks"]):
        return "实拍图像质量不足，" + prompt
    if result["status"] == "ok":
        return "实拍初检未见明显胶路异常，" + prompt

    regions = result.get("regions") or [result]
    for region in regions:
        if not region["glue"]["presence"]:
            return region.get("label", "目标区域") + "未检出红胶，" + prompt

    # Both the measured gap and the recipe path are in rectified board coordinates.
    gaps = [r for r in regions if any(c["key"] == "gap" and c["state"] == "fail" for c in r["checks"])]
    if gaps:
        region = max(gaps, key=lambda r: r["glue"]["longestGapPx"])
        label = region.get("label", "胶路")
        center = region["glue"].get("gapCenterPx")
        for target in (inspection.matched_recipe or {}).get("targets", []):
            if center and target["id"] == region.get("id"):
                xs = [p[0] for p in target["pathPx"]]
                third = (max(xs) - min(xs)) / 3
                side = "左侧" if center[0] < min(xs) + third else "右侧" if center[0] > max(xs) - third else "前侧"
                label = label.removesuffix("前半圈") + side
                break
        return f"当前工件{label}疑似断胶，最长缺口超限。已标记缺陷区域，" + prompt

    for key, issue in (("spill", "疑似溢胶"), ("residue", "疑似区域外粘胶"), ("coverage", "胶路覆盖不足"),
                       ("thin", "胶路偏窄"), ("thick", "胶路偏宽"), ("spread", "胶宽波动超限")):
        for region in [*result.get("regions", []), result]:
            if any(c["key"] == key and c["state"] == "fail" for c in region["checks"]):
                return region.get("label", "当前工件") + issue + "，" + prompt
    return "胶路测量结果待确认，" + prompt


def summarize_quality(capture):
    status = capture["status"]
    regions = capture.get("regions", [])
    for region in regions:
        if region["status"] == "ng":
            report, checks = summarize_quality({**region, "located": True})
            return report.replace("质检不合格。", f"质检不合格。{region['label']}，", 1), checks
    if regions and status == "ok":
        return "质检合格。蓝色和绿色电容的前半圈胶路均达标。", []
    checks = [item for item in capture.get("checks", []) if item.get("key") in _checks]
    failures = [item for item in checks if item.get("state") == "fail"]
    if status == "ok":
        coverage = next((item for item in checks if item["key"] == "coverage"), None)
        basis = f"{_measure(coverage)}，胶宽和连续性达标" if coverage and _value(coverage.get("value")) is not None else "胶路各项指标达标"
        return f"质检合格。{basis}。", []
    if not capture.get("located"):
        return "质检不合格。PCB 定位不可靠。", []
    if (capture.get("pose") or {}).get("method") == "outline":
        reason = capture.get("reason") or "已定位 PCB 外框，胶路测量需要匹配此板型的配方。"
        return "质检不合格。" + reason.rstrip("。") + "。", []
    issue = next((item for item in checks if item["key"] in _readability and item["state"] != "pass"), None)
    if issue:
        return f"质检不合格。{_measure(issue)}。", [issue]
    if not checks:
        return "质检不合格。" + (capture.get("reason") or "胶路测量不完整") + "。", []
    if capture.get("glue") and capture["glue"].get("presence") is False:
        return "质检不合格。目标胶路未检出红胶。", failures[:2]
    if any(item["state"] == "unavailable" for item in checks):
        return "质检不合格。胶路测量不完整。", []
    if failures:
        main = next((item for item in failures if item["key"] == "gap"), failures[0])
        return f"质检不合格。{_measure(main)}。", [main]
    return "质检不合格。胶路异常。", []


def _measurement_detail(capture):
    if capture["status"] == "ok":
        checks = {check["key"]: check for check in capture.get("checks", [])}
        readings = []
        if (coverage := checks.get("coverage")) and _value(coverage.get("value")) is not None:
            readings.append(_measure(coverage))
        width = _value((capture.get("glue") or {}).get("widthMedianPx"))
        if width is not None:
            readings.append(f"胶宽中位值{width:g}像素")
        elif (gap := checks.get("gap")) and _value(gap.get("value")) is not None:
            readings.append(_measure(gap))
        detail = "，".join(readings) or capture.get("reason") or "胶路指标达标"
        return detail.rstrip("。") + "。", []

    report, checks = summarize_quality(capture)
    return report.removeprefix("质检不合格。"), checks


def _analysis_report(verdict, title, analysis):
    intro = f"{title}{'合格' if verdict == 'ok' else '不合格'}。"
    image_status = analysis.get("status") if analysis else None
    if image_status not in ("ok", "ng"):
        return intro + "\n暂无图像检测结果。", []
    image_verdict = "合格" if image_status == "ok" else "不合格"
    image_intro = f"图像检测{image_verdict}。\n" if image_status != verdict else ""
    detail, checks = _measurement_detail(analysis)
    return format_report_text(intro + "\n" + image_intro + detail), checks


def inspection_trace(archive, cycle_id, start_ms, captured_at):
    if archive is None or start_ms is None:
        return None
    recorded_ms = round(datetime.fromisoformat(captured_at).timestamp() * 1000)
    try:
        with archive.database() as db:
            rows = db.execute("""
                SELECT stage, elapsed, observed_ms, x_um, y_um, z_um, line FROM operation_trace
                WHERE cycle_id = ? AND observed_ms >= ? AND observed_ms <= ?
                ORDER BY observed_ms, id
            """, (cycle_id, start_ms, recorded_ms)).fetchall()
    except (ArchiveError, OSError):
        return None
    points = [{
        "cycleId": cycle_id, "stage": row["stage"], "elapsedSeconds": row["elapsed"],
        "observedAt": utc_stamp(row["observed_ms"]),
        "tcpM": [row[axis] / 1_000_000 for axis in ("x_um", "y_um", "z_um")],
        "line": row["line"],
    } for row in rows]
    if not points:
        return None
    summaries = trajectory_summary(points)
    for stage in summaries:
        del stage["cycleId"]
    selected = select_trajectory_points(points, 256)
    return {"stages": summaries, "sampleCount": len(points), "sentPointCount": len(selected),
            "pointsTruncated": len(selected) < len(points),
            "points": [{k: p[k] for k in ("stage", "elapsedSeconds", "observedAt", "tcpM", "line")} for p in selected]}


def _suggestions(capture, trace, image=None):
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
            "各最多二十六字。TCP 坐标单位为米，Y 向上。stages 基于拍照前查到的全部 sampleCount 个点，"
            "pointsTruncated 为 true 时，points 是按工序保留边界的实测子集。"
            "稀疏采样时建议补采，不能推断运行故障、完整路径或整周期状态。"
        )
    else:
        prompt += "只写质检相关内容。"
    if image is not None:
        ai = ai.model_copy(update={"model": "deepseek-flash"})
        evidence["operatorVerdict"] = capture["operatorVerdict"]
        fields.append("qualityFinding")
        compressed = jpeg(image_from_bytes(image))
        if len(compressed) < len(image):
            image = compressed
        media_type = "image/png" if image.startswith(b"\x89PNG") else "image/jpeg"
        content = [
            {"type": "text", "text": json.dumps(evidence, ensure_ascii=False)},
            {"type": "image_url", "image_url": {"url": f"data:{media_type};base64,{b64encode(image).decode('ascii')}"}},
        ]
        prompt += (
            "附图对应操作员所选判定。qualityFinding 用一句最多二十六字的话描述可确认的胶路特征，"
            "无法确认或检测数据已说明时省略。结合附图和检测数据提出复核建议，操作员的判定已提交。"
        )
    else:
        content = json.dumps(evidence, ensure_ascii=False)
    raw, _ = request_completion(
        ai, prompt + FORMAT_INSTRUCTION + PRODUCTION_REPORT_INSTRUCTION, content,
        request_timeout=12 if image is not None else 7, max_tokens=280,
        response_format={"type": "json_object"}, thinking={"type": "disabled"},
    )
    response = json.loads(raw) if isinstance(raw, str) else None
    if not isinstance(response, dict):
        return {}
    result = {}
    for field in fields:
        value = response.get(field)
        if isinstance(value, str):
            value = format_assistant_reply(value.strip().rstrip("。！"), production_report=True).strip()
            if re.fullmatch(r"[\u4e00-\u9fffA-Za-z0-9%、，.＋－/ \-]{3,32}", value):
                if field.startswith("robot") or not re.search(r"机器人|轨迹|TCP|关节|走位|OpenCV|放行", value, re.I):
                    result[field] = value + "。"
    return result


def announce_quality(workcell, identifier, board, capture, source, trace_start_ms=None, *, image=None):
    preset = capture.get("evidenceSource") == "preset"
    manual = capture.get("judgmentSource") == "operator"
    sample = capture.get("presetAnalysis")
    reason = (sample or capture).get("reason")
    event = {
        "id": identifier, "turnId": str(uuid5(NAMESPACE_URL, f"pcba-inspection/{identifier}")),
        "cycleId": board, "capturedAt": capture["capturedAt"], "imageUrl": capture["imageUrl"],
        "source": source, "result": capture["status"], "text": None,
        "bindingSource": capture.get("bindingSource"), "completedAtMs": round(time.time() * 1000),
        "speechInOperationFeed": False,
        "checks": capture.get("checks", []), "located": capture.get("located", False),
        "pose": capture.get("pose"), "reason": format_report_text(reason) if reason else None,
    }
    if preset:
        event["evidenceSource"] = "preset"
    if manual:
        event["judgmentSource"] = "operator"
    if capture.get("overlayUrl") and (preset or not manual or capture.get("located")):
        event["annotationUrl"] = capture["overlayUrl"] + ("" if manual and not preset else "?combined=true")
    if preset:
        sample_only = capture.get("sampleOnly", False)
        simulated_mismatch = source == "simulation" and sample and sample["status"] != capture["status"]
        automatic_mismatch = (capture.get("judgmentSource") == "automatic-preset" and sample and
                              sample["status"] != capture["status"])
        title = "图像检测" if sample_only else "人工判定" if manual else "质检"
        if simulated_mismatch:
            title = "作业判定为"
        elif automatic_mismatch:
            title = "质检判定为"
        text, _ = _analysis_report(capture["status"], title, {**capture, **sample} if sample else None)
        if sample_only:
            event["sampleOnly"] = True
        ai = {}
        if manual and image is not None:
            workcell.publish_quality_announcement(event)
            try:
                ai = _suggestions({**capture, "operatorVerdict": capture["status"], **(sample or {})}, None, image)
            except (HTTPException, OSError, ValueError):
                pass
        supplemental = [ai[field] for field in ("qualityFinding", "qualityAdvice") if ai.get(field) and ai[field] not in text]
        workcell.publish_quality_announcement({**event, "text": report_lines("\n".join((text, *supplemental))),
                                                "analysisSource": "deepseek" if ai else "local"})
        return

    analysis = capture
    if source == "live":
        if manual:
            analysis = capture.get("liveAnalysis")
            if manual and analysis:
                analysis = {**capture, **analysis}
        title = "人工判定" if manual else "质检"
        text, checks = _analysis_report(capture["status"], title, analysis)
        if not analysis or analysis.get("status") not in ("ok", "ng"):
            workcell.publish_quality_announcement({**event, "text": text, "analysisSource": "local"})
            return
    elif capture.get("liveAnalysis"):
        analysis = {**capture, **capture["liveAnalysis"]}
        text, checks = _analysis_report(capture["status"], "质检", analysis)
    elif not capture["imageUrl"]:
        verdict = "合格" if capture["status"] == "ok" else "不合格"
        workcell.publish_quality_announcement({**event, "reason": "暂无可用检测图像。",
                                                "text": f"作业判定{verdict}。\n暂无可用检测图像。", "analysisSource": "local"})
        return
    else:
        text, checks = summarize_quality(analysis)

    workcell.publish_quality_announcement(event)
    trace = inspection_trace(workcell.archive, board, trace_start_ms, capture["capturedAt"])
    ai = {}
    if not (preset or manual):
        try:
            ai = _suggestions(analysis, trace)
        except (HTTPException, OSError, ValueError):
            pass
    key = checks[0]["key"] if checks else None
    if analysis["status"] != capture["status"]:
        quality_advice = "建议复核判定与图像检测结果的差异。"
    elif analysis["status"] == "ok":
        quality_advice = "建议保持当前点胶设置，按计划抽检。"
    elif (analysis.get("pose") or {}).get("method") == "outline":
        quality_advice = "建议核对当前板型和质检配方。"
    elif not analysis.get("located") or key in _readability:
        quality_advice = "建议确认工件完整入镜和补光后复拍。"
    elif analysis.get("glue") and analysis["glue"].get("presence") is False:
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
    workcell.publish_quality_announcement({**event, "text": report_lines(format_report_text(text)),
                                            "analysisSource": "deepseek" if ai else "local"})
