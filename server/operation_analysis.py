"""Keyword routing and local summaries for the production assistant."""

from collections import Counter, defaultdict
from datetime import datetime
from math import dist
import re
from statistics import median


ANALYSES = {
    "quality": (
        ("质量问题", "质量分析", "质量检测", "质量", "质检分析", "品控分析", "品质分析", "良率", "胶宽", "断胶", "胶路", "漏胶", "不良率", "缺陷"),
        ("quality",),
        "拍照质检结果按 OK 和 NG 统计，根据判定原因区分胶路异常与图像或测量条件不足。统计单位是拍摄记录，不能据此推导整批工件的良率。给出有证据的复核建议。",
    ),
    "diagnosis": (
        ("问题诊断", "问题排查", "问题定位", "故障排查", "排查", "问题", "故障", "报警", "异常", "原因", "为何", "为什么", "超时", "掉线", "卡住", "停机"),
        ("status", "plc", "robot", "program"),
        "区分已观察到的设备状态、历史样本和待验证原因。用 PLC、机器人和程序记录定位可复查线索。缺少报警记录时不要推断报警号或宣称已确认根因。",
    ),
    "trajectoryOptimization": (
        ("机器人作业轨迹优化", "作业轨迹优化", "机器人轨迹优化", "轨迹优化", "轨迹改进", "路径优化", "优化轨迹", "优化路径", "优化机器人轨迹", "绕行", "重复走位", "空走", "抖动"),
        ("trajectory", "duration", "program"),
        "用本机 TCP 汇总和 RAPID 程序查找可能的停留、重复位移或异常跳点，列出对应工序和采样上报的程序行。不根据相同语句推定重复执行。离散采样相邻位移是直线距离近似，不能由此求物理速度、完整路径或节省时长。样本稀疏时先指出证据不足，只提出复核和补采建议。",
    ),
    "integration": (
        (
            "作业数据整合", "作业数据汇总", "数据整合", "作业整合", "数据汇总", "生产汇总",
            "作业总览", "作业概况", "作业情况", "作业报告", "作业汇报", "作业总结", "作业复盘", "作业结果", "作业详情",
            "生产情况", "生产概况", "生产报告", "生产汇报", "生产总结", "生产结果",
            "产线情况", "产线概况", "产线报告", "产线汇报",
            "综合分析", "汇总", "对比",
        ),
        ("duration", "trajectory", "program", "quality"),
        "按工件编号关联各结果，同一工件内按工序核对；视觉记录用 workpiece 关联。说明各来源覆盖的工件和缺失项。不能关联的记录单列，数据截断时不要把样本统计当成全量。",
    ),
}
TERM_INTENTS = defaultdict(list)
for intent, (terms, _, _) in ANALYSES.items():
    for term in terms:
        TERM_INTENTS[term].append(intent)
TERM_INTENTS["质量问题"].append("diagnosis")
DOMAIN_WORDS = re.compile("|".join(sorted(TERM_INTENTS, key=len, reverse=True)))
RELATED_TERMS = {
    "trajectoryOptimization": (r"轨迹|路径", r"优化|改进"),
    "integration": (r"数据|作业|工序|生产|点胶|涂胶|工件|产线", r"整合|汇集|汇报|报告|总结|复盘|回顾|简报"),
}


def analysis_intents(question):
    # Scan longest domain terms first. Avoid interpreting one term as several substrings.
    intents = dict.fromkeys(intent for term in DOMAIN_WORDS.findall(question) for intent in TERM_INTENTS[term])
    intents.update((intent, None) for intent, terms in RELATED_TERMS.items() if all(re.search(term, question) for term in terms))
    return list(intents)


def trajectory_summary(rows):
    groups = defaultdict(list)
    previous_stages = {}
    for row in rows:
        cycle, stage = row["cycleId"], row["stage"]
        groups[cycle, stage].append((row, previous_stages.get(cycle) == stage))
        previous_stages[cycle] = stage
    results = []
    for (cycle, stage), samples in groups.items():
        intervals, steps = [], []
        for (previous, _), (current, same_visit) in zip(samples, samples[1:]):
            interval = (datetime.fromisoformat(current["observedAt"]) -
                        datetime.fromisoformat(previous["observedAt"])).total_seconds()
            if same_visit and 0 < interval <= 1:
                intervals.append(interval)
                steps.append((dist(previous["tcpM"], current["tcpM"]), current))
        largest, endpoint = max(steps, key=lambda step: step[0]) if steps else (None, None)
        axes = list(zip(*(row["tcpM"] for row, _ in samples)))
        results.append({
            "cycleId": cycle, "stage": stage, "sampleCount": len(samples),
            "firstElapsedSeconds": samples[0][0]["elapsedSeconds"], "lastElapsedSeconds": samples[-1][0]["elapsedSeconds"],
            "tcpMinM": [min(axis) for axis in axes], "tcpMaxM": [max(axis) for axis in axes],
            "adjacentPairsWithinOneSecond": len(steps), "excludedPairs": len(samples) - 1 - len(steps),
            "medianAdjacentIntervalMs": round(median(intervals) * 1000, 1) if intervals else None,
            "pairsMovedAtMostPointOneMm": sum(distance <= 0.0001 for distance, _ in steps),
            "sumAdjacentDistanceM": round(sum(distance for distance, _ in steps), 6) if steps else None,
            "maxAdjacentDistanceM": round(largest, 6) if endpoint else None,
            "maxAdjacentStepEnd": {key: endpoint.get(key) for key in ("elapsedSeconds", "tcpM", "program", "line")}
            if endpoint else None,
        })
    return results[-16:]


def select_trajectory_points(rows, limit):
    """Keep measured points at stage boundaries and spread the rest across the recording."""
    if len(rows) <= limit:
        return rows

    def evenly(indices, count):
        if count <= 1:
            return indices[len(indices) // 2:len(indices) // 2 + count]
        return [indices[round(i * (len(indices) - 1) / (count - 1))] for i in range(count)]

    boundaries = {0, len(rows) - 1}
    for index, (previous, current) in enumerate(zip(rows, rows[1:]), 1):
        if previous["cycleId"] != current["cycleId"] or previous["stage"] != current["stage"]:
            boundaries.update((index - 1, index))
    if len(boundaries) >= limit:
        selected = evenly(sorted(boundaries), limit)
    else:
        remaining = [index for index in range(len(rows)) if index not in boundaries]
        selected = sorted([*boundaries, *evenly(remaining, limit - len(boundaries))])
    return [rows[index] for index in selected]


def quality_summary(rows):
    findings = Counter((item["key"], item["level"]) for row in rows for item in (row.get("findings") or [])
                       if item.get("key") and item.get("level"))
    return {
        "captureCount": len(rows),
        "captureStatusCounts": dict(Counter(row.get("status") or "missing" for row in rows)),
        "gluePresenceCounts": dict(Counter(
            {True: "detected", False: "notDetected"}.get((row.get("glue") or {}).get("presence"), "notMeasured")
            for row in rows)),
        "findingCounts": [{"key": key, "level": level, "count": count} for (key, level), count in findings.most_common(12)],
    }


def integration_summary(data):
    coverage = defaultdict(dict)
    for item in data:
        resource = item["resource"]
        if resource == "status":
            continue
        counts = Counter(row.get("workpiece" if resource == "quality" else "cycleId") for row in item["rows"])
        for cycle_id, count in counts.items():
            coverage[cycle_id][resource] = count
    return {"workpieceCountInResults": len(coverage) - (None in coverage), "sampledCoverage": [
        {"cycleId": cycle_id, "rowsBySource": counts} for cycle_id, counts in list(coverage.items())[:16]
    ]}
