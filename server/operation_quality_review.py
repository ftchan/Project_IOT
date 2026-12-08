"""Compare completed visual inspections using archived verdicts and measurements."""

from collections import Counter
from math import isfinite

from .assistant_reply_format import format_report_text
from .operation_queries import quality_rows, source_summary


VERDICTS = {"ok": "合格", "ng": "不合格"}


def measurement(row, key):
    value = (row.get("glue") or {}).get(key)
    return value if type(value) in (int, float) and isfinite(value) else None


def comparable(row):
    recipe = row["recipe"]
    if recipe.get("id") is None or recipe.get("revision") is None:
        return None
    return recipe["id"], recipe["revision"], row["source"], row.get("evidenceSource")


def rank_records(rows, mode):
    preferred = "ng" if mode == "worst" else "ok"
    candidates = [row for row in rows if row["status"] == preferred] or rows
    if len(candidates) == 1:
        others = "其余记录均合格" if mode == "worst" else "其余记录均不合格"
        return candidates, others if len(rows) > 1 else ""

    signatures = {comparable(row) for row in candidates}
    if None in signatures or len(signatures) != 1:
        return candidates, "判定相同，现有指标缺少可比条件"

    criteria = []
    for key, higher_text, lower_text in (("coveragePct", "胶路覆盖率更高", "胶路覆盖率更低"),
                                         ("longestGapPx", "最长缺口更长", "最长缺口更短")):
        if all(measurement(row, key) is not None for row in candidates):
            values = [measurement(row, key) for row in candidates]
            higher = (key == "coveragePct") != (mode == "worst")
            target = max(values) if higher else min(values)
            if any(value != target for value in values):
                criteria.append(higher_text if higher else lower_text)
                candidates = [row for row, value in zip(candidates, values) if value == target]
            if len(candidates) == 1:
                return candidates, "，".join(criteria)
    return candidates, "现有测量无法区分这些记录"


def metric_text(row, *, detailed=False):
    coverage = measurement(row, "coveragePct")
    gap = measurement(row, "longestGapPx")
    values = []
    if coverage is not None:
        values.append(f"胶路覆盖率 {coverage:g}%")
    if gap is not None and (detailed or not values):
        values.append(f"最长缺口 {gap:g} 像素")
    return "，".join(values)


def describe_record(row, *, detailed=True):
    return "，".join(filter(None, (VERDICTS[row["status"]], metric_text(row, detailed=detailed))))


def quality_review_answer(query, mode, recent, identifiers, *, explicit_limit=False, verdict=None, filter_before_limit=False):
    notes = []
    expected = recent or (len(identifiers) if identifiers else 2)
    limit = recent or (2 if mode == "compare" else 500)
    if explicit_limit:
        limit = min(limit, query.limit) if recent else query.limit
    if identifiers:
        expected = len(identifiers)
    if query.startElapsed is not None or query.endElapsed is not None:
        rows, truncated = [], False
        notes.append("视觉质检可按拍摄时间查询。")
    elif query.stage and "inspect" not in query.stage:
        rows, truncated = [], False
    elif identifiers:
        rows = []
        for identifier in identifiers:
            matches = quality_rows(query.model_copy(update={"cycleId": identifier, "limit": 1}), final_only=True)
            if matches and not any(row["inspectionId"] == matches[0]["inspectionId"] for row in rows):
                rows.append(matches[0])
            elif not matches:
                notes.append(format_report_text(f"{identifier} 在所选范围内没有已完成的质检记录。"))
        truncated = False
    else:
        selected_verdict = verdict if filter_before_limit or recent is None else None
        matches = quality_rows(query.model_copy(update={"limit": limit}), final_only=True, verdict=selected_verdict)
        rows = matches[:limit]
        truncated = not (recent or explicit_limit) and len(matches) > limit

    if verdict:
        rows = [row for row in rows if row["status"] == verdict]
    title = {"compare": "视觉质检对比", "best": "较好的质检结果", "worst": "较差的质检结果",
             "list": "视觉质检记录", "stats": "视觉质检统计"}[mode]
    ranked, reason = rank_records(rows, mode) if rows and mode not in ("list", "stats") else ([], "")
    if not rows:
        kind = VERDICTS[verdict] if verdict else "已完成的"
        lines = [f"所选范围内没有{kind}质检记录。", *notes[:1]]
    elif mode == "list":
        kind = VERDICTS[verdict] if verdict else ""
        scope = "最新保存的" if truncated else ""
        lines = [f"找到{scope}{len(rows)}条{kind}质检记录。"]
        if len(rows) == 1:
            row = rows[0]
            lines = [f"{format_report_text(row['capturedAt'])}，{VERDICTS[row['status']]}。"]
            if metrics := metric_text(row, detailed=True):
                lines.append(metrics + "。")
        else:
            lines.extend(f"第{index}条，{describe_record(row, detailed=False)}。" for index, row in enumerate(rows[:3], 1))
    elif mode == "stats":
        counts = Counter(row["status"] for row in rows)
        scope = f"所选范围内最近{len(rows)}条" if truncated else f"共{len(rows)}条"
        lines = [f"{scope}已完成的质检记录。", f"合格{counts['ok']}条，不合格{counts['ng']}条。",
                 f"合格占比 {counts['ok'] / len(rows):.1%}。"]
    else:
        lines = comparison_lines(rows, mode, expected, truncated, ranked, reason)
    if truncated and mode in ("list", "stats"):
        notes.append(f"查询按时间取最近 {limit} 条记录。")
    if len(rows) > 12:
        notes.append("明细显示其中 12 条记录。")
    ranked_ids = {row["inspectionId"] for row in ranked} if mode in ("best", "worst") else set()
    details = sorted(rows, key=lambda row: row["inspectionId"] not in ranked_ids)
    facts = [{"label": format_report_text(row["workpiece"]), "value": format_report_text(row["capturedAt"]) + "，" + describe_record(row)}
             for row in details[:12]]
    return {"answer": {"title": title, "text": "\n".join(lines), "facts": facts, "notes": notes[:6]},
            "sources": [source_summary({"resource": "quality", "rows": rows, "truncated": truncated})],
            "voice": None, "local": True}


def comparison_lines(rows, mode, expected, truncated, ranked, reason):
    if len(rows) == 1:
        return ["所选范围内只有一条质检记录。", describe_record(rows[0]) + "。"]
    index = next(index for index, row in enumerate(rows, 1) if row is ranked[0])
    if len(ranked) == 1:
        direction = "较差" if mode == "worst" else "较好"
        if mode == "compare":
            conclusion = f"第{index}条{direction}。"
        else:
            captured = format_report_text(ranked[0]["capturedAt"])
            scope = f"最近{len(rows)}条中，" if truncated else ""
            conclusion = f"{scope}{captured}的记录{direction}。"
        details = [describe_record(ranked[0]) + "。", reason + "。"] if mode != "compare" else []
    else:
        conclusion = f"有{len(ranked)}条记录并列。"
        details = [reason + "。"]
    if mode == "compare":
        if len(rows) < expected:
            details.insert(0, f"目前有{len(rows)}条记录可对比。")
        details.extend(f"第{number}条，{describe_record(row)}。"
                       for number, row in enumerate(rows[:3], 1))
    return [conclusion, *details]
