"""Keyword routing and local summaries for the production assistant."""

from collections import Counter, defaultdict
from datetime import datetime
from math import dist
import re
from statistics import median


QUALITY_SUBJECT = re.compile(
    r"质检|质控|品控|检验结果|(?:视觉|相机|图像|照片|质量|胶路)(?:的)?检测|"
    r"(?:相机|拍照|拍摄)(?:的)?(?:结果|记录|判定)|胶路质量|胶宽|漏胶|断胶|胶路覆盖率|胶路缺口|最长缺口"
)
INSPECTION_NUMBER = r"\d{1,3}|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九]"
RECENT_INSPECTIONS = re.compile(
    rf"(?:最新|最近|近来|过去|刚(?:做完|完成|拍完)|最后|近|前(?:面)?|上)(?:的)?\s*"
    rf"({INSPECTION_NUMBER})\s*(?:期|次|条|轮|笔|张|个)"
)
QUALITY_RANKING = {
    "worst": re.compile(r"最差|更差|较差|最不好|最不理想|最糟"),
    "best": re.compile(r"最好|更好|较好|最佳|最优|更优|质量最高"),
    "compare": re.compile(r"对比|比较|比一比|比一下|比比|比对|区别|差别|差异|有(?:没有)?变化|有(?:没有)?改善|(?:什么|哪些)变化"),
}
RECORD_ACTION = re.compile(r"查询|查找|查下|查一下|查查|调出|列出|找出来|分析|统计|汇总|盘点|复盘|回顾|核对|解读|评估|汇报|播报|通报")
QUALITY_COUNTS = re.compile(
    r"统计|汇总|盘点|数量|占比|不良率|合格率|良率|(?:(?<!哪)几|多少)(?:条|次|轮|笔|项|个)|"
    r"多少(?:合格|不合格|NG|OK)|(?:记录|结果|不合格|未通过|合格|NG|OK)(?:的)?(?:一共|总共)?(?:有)?多少", re.I,
)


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
        "按工件编号关联各结果，同一工件内按工序核对；视觉记录用 workpiece 关联。仅说明影响本次结论的缺失项。不能关联的记录单列，数据截断时不要把样本统计当成全量。",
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


def select_trajectory_points(rows, limit, *, summaries=()):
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
    # Preserve both sides of the largest locally verified step per stage when space permits.
    peaks = {(row["cycleId"], row["stage"]): row["maxAdjacentStepEnd"]
             for row in summaries if row.get("maxAdjacentStepEnd")}
    if peaks and len(boundaries) + 2 <= limit:
        for index, point in enumerate(rows):
            key = point["cycleId"], point["stage"]
            peak = peaks.get(key)
            if index and peak and all(point.get(field) == value for field, value in peak.items()):
                boundaries.update((index - 1, index))
                del peaks[key]
                if not peaks or len(boundaries) + 2 > limit:
                    break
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


def benchmark_cycles(db, end):
    """Compare prior outcomes with the same ordered stage visits, including repeat visits."""
    recent = db.execute("""
        SELECT cycle_id, status, elapsed FROM operation_cycle_ends
        WHERE observed_ms < ? AND cycle_id <> ?
          AND cycle_id NOT IN (SELECT cycle_id FROM trace_excluded_cycles WHERE deleted=1)
        ORDER BY observed_ms DESC, cycle_id DESC LIMIT 50
    """, (end["observedAtMs"], end["cycleId"])).fetchall()
    ids = [end["cycleId"], *(row["cycle_id"] for row in recent)]
    routes = defaultdict(list)
    for row in db.execute(f"""
        SELECT cycle_id, stage, start_elapsed, end_elapsed FROM operation_trace_visits
        WHERE cycle_id IN ({','.join('?' for _ in ids)}) ORDER BY cycle_id, start_ms, start_elapsed
    """, ids):
        routes[row["cycle_id"]].append(row)

    def route(cycle):
        visits = routes[cycle]
        if any(v["end_elapsed"] is None or v["end_elapsed"] < v["start_elapsed"] for v in visits):
            return ()
        return tuple(v["stage"] for v in visits)

    path = route(end["cycleId"])
    peers = [row for row in recent if path and row["status"] == end["status"] and row["elapsed"] > 0
             and route(row["cycle_id"]) == path][:5]
    outcomes = [end["status"], *(row["status"] for row in recent[:9])]
    return peers, outcomes


def benchmark_statistics(end, timings, peers, history, outcomes):
    """Only aggregate measurements. Keep the recent outcome window separate from matched peers."""
    stats = {"peerCount": len(peers), "outcomesNewestFirst": outcomes, "outcomeCounts": dict(Counter(outcomes))}
    if len(peers) < 3:
        return stats

    def comparison(value, samples):
        reference = median(samples)
        return {"minSeconds": min(samples), "maxSeconds": max(samples), "medianSeconds": round(reference, 3),
                "deltaSeconds": round(value - reference, 3)}

    stats["total"] = comparison(end["elapsed"], [row["elapsed"] for row in peers])
    stats["stages"] = {}
    for stage, current in timings.items():
        if not current or current["source"] == "采样跨度":
            continue
        values = [other[stage]["seconds"] for other in history
                  if other.get(stage) and other[stage]["source"] == current["source"]]
        if len(values) == len(peers):
            stats["stages"][stage] = comparison(current["seconds"], values)
    return stats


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
