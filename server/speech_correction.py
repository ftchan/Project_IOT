"""Domain-aware phonetic and typo correction for voice ASR and typed assistant input."""

from __future__ import annotations

from functools import lru_cache
import json
import os
from pathlib import Path
import re
from unicodedata import normalize

# Exact phrase/word fixes for common Mandarin ASR misrecognitions and typos in this workcell domain.
# Ordered longest-first at runtime so specific compounds always win over shorter fragments.
_DEFAULT_CORRECTIONS: dict[str, str] = {
    # Workspace & navigation targets
    "国际点云": "轨迹点云",
    "归迹点云": "轨迹点云",
    "规矩点云": "轨迹点云",
    "鬼迹点云": "轨迹点云",
    "轨记点云": "轨迹点云",
    "贵迹点云": "轨迹点云",
    "规积点云": "轨迹点云",
    "轨集点云": "轨迹点云",
    "轨迹电云": "轨迹点云",
    "轨迹点晕": "轨迹点云",
    "轨迹点运": "轨迹点云",
    "国际电云": "轨迹点云",
    "国际点晕": "轨迹点云",
    "国际回放": "轨迹回放",
    "归迹回放": "轨迹回放",
    "规矩回放": "轨迹回放",
    "轨迹会放": "轨迹回放",
    "长景编辑": "场景编辑",
    "常景编辑": "场景编辑",
    "厂景编辑": "场景编辑",
    "场静编辑": "场景编辑",
    "长井编辑": "场景编辑",
    "场景遍辑": "场景编辑",
    "场景编集": "场景编辑",
    "场景边辑": "场景编辑",
    "场景便集": "场景编辑",
    "左页蓝图": "作业蓝图",
    "作页蓝图": "作业蓝图",
    "坐页蓝图": "作业蓝图",
    "昨夜蓝图": "作业蓝图",
    "做业蓝图": "作业蓝图",
    "作也蓝图": "作业蓝图",
    "作业兰图": "作业蓝图",
    "作业栏图": "作业蓝图",
    "作业难图": "作业蓝图",
    "后段通信": "后端通信",
    "后断通信": "后端通信",
    "后单通信": "后端通信",
    "厚端通信": "后端通信",
    "后端通讯": "后端通信",
    "后端同信": "后端通信",
    "后端通迅": "后端通信",
    "后段通讯": "后端通信",
    "后段同信": "后端通信",
    "网络托普": "网络拓扑",
    "网络拓普": "网络拓扑",
    "网络拖普": "网络拓扑",
    "网络脱普": "网络拓扑",
    "网路拓扑": "网络拓扑",
    "全境监控": "全景监控",
    "全径监控": "全景监控",
    "全镜监控": "全景监控",
    "全进监控": "全景监控",
    "全警监控": "全景监控",
    "全景建控": "全景监控",
    "全景监空": "全景监控",
    "全景见控": "全景监控",
    "产线总兰": "产线总览",
    "产线总揽": "产线总览",
    "产线纵览": "产线总览",
    "产现总览": "产线总览",
    "开发着模式": "开发者模式",
    "开发这模式": "开发者模式",
    "开罚者模式": "开发者模式",
    "开发折模式": "开发者模式",
    "开发者磨式": "开发者模式",
    "时间工作台": "视觉工作台",
    "世觉工作台": "视觉工作台",
    "市觉工作台": "视觉工作台",
    "视觉公作台": "视觉工作台",
    "时间质检": "视觉质检",
    "视频质检": "视觉质检",
    "时觉质检": "视觉质检",
    "视觉只检": "视觉质检",
    "视觉质捡": "视觉质检",
    "视觉指检": "视觉质检",
    "视觉执检": "视觉质检",
    "视觉治检": "视觉质检",
    "视觉对笔": "视觉对比",
    "视觉对闭": "视觉对比",
    "时间对比": "视觉对比",
    "同途调参": "同图调参",
    "同图调餐": "同图调参",
    "同图条参": "同图调参",
    "统图调参": "同图调参",
    "同图调惨": "同图调参",
    "只检历史": "质检历史",
    "质捡历史": "质检历史",
    "指检历史": "质检历史",
    "执检历史": "质检历史",
    "产屏监控": "产品监控",
    "产平监控": "产品监控",
    "产品建控": "产品监控",
    "成序监控": "程序监控",
    "承序监控": "程序监控",
    "程序建控": "程序监控",
    "生展数据": "生产数据",
    "深产数据": "生产数据",
    "生产数剧": "生产数据",
    "生产数具": "生产数据",
    "爱欧调试": "IO调试",
    "艾欧调试": "IO调试",
    "IO条试": "IO调试",
    "优艾斯比相机": "USB相机",
    "USB像机": "USB相机",
    "USB相鸡": "USB相机",
    "珍实作业": "真实作业",
    "真事作业": "真实作业",
    "真时作业": "真实作业",
    "真实作页": "真实作业",
    "测式样本": "测试样本",
    "策试样本": "测试样本",
    "测试养本": "测试样本",
    "上穿照片": "上传照片",
    "上传照骗": "上传照片",
    "上传照便": "上传照片",
    "余音回复": "语音回复",
    "雨音回复": "语音回复",
    "语音会复": "语音回复",
    "语音回付": "语音回复",
    "导路导出": "导入导出",
    "到入到出": "导入导出",
    # Assistant & UI actions
    "对话力史": "对话历史",
    "对话利史": "对话历史",
    "对画历史": "对话历史",
    "新曾对话": "新增对话",
    "新争对话": "新增对话",
    "心增对话": "新增对话",
    "新正对话": "新增对话",
    "深设模式": "深色模式",
    "身色模式": "深色模式",
    "申色模式": "深色模式",
    "深色磨式": "深色模式",
    "浅设模式": "浅色模式",
    "前色模式": "浅色模式",
    "钱色模式": "浅色模式",
    "浅色磨式": "浅色模式",
    "产现助手": "产线助手",
    "产线住手": "产线助手",
    "产线主手": "产线助手",
    "产线助收": "产线助手",
    "付位视角": "复位视角",
    "副位视角": "复位视角",
    "负位视角": "复位视角",
    "复位市角": "复位视角",
    "复位世角": "复位视角",
    "复位事角": "复位视角",
    # Operation report & recency compounds
    "作页情况": "作业情况",
    "昨夜情况": "作业情况",
    "做业情况": "作业情况",
    "作业请况": "作业情况",
    "作业清况": "作业情况",
    "作页概况": "作业概况",
    "昨夜概况": "作业概况",
    "做业概况": "作业概况",
    "作页数据": "作业数据",
    "昨夜数据": "作业数据",
    "做业数据": "作业数据",
    "作页时长": "作业时长",
    "昨夜时长": "作业时长",
    "做业时长": "作业时长",
    "作页记录": "作业记录",
    "昨夜记录": "作业记录",
    "做业记录": "作业记录",
    "作页报告": "作业报告",
    "昨夜报告": "作业报告",
    "做业报告": "作业报告",
    "作页结果": "作业结果",
    "昨夜结果": "作业结果",
    "做业结果": "作业结果",
    "会报上次": "汇报上次",
    "会报上一次": "汇报上一次",
    "会报最近": "汇报最近",
    "会报最新": "汇报最新",
    "会报作业": "汇报作业",
    "回爆作业": "汇报作业",
    "尚一次": "上一次",
    "上依次": "上一次",
    "最近依次": "最近一次",
    "最新依次": "最新一次",
    "最后依次": "最后一次",
    # Dispensing & robotics domain vocabulary
    "电胶": "点胶",
    "典胶": "点胶",
    "垫胶": "点胶",
    "点交": "点胶",
    "电交": "点胶",
    "碘胶": "点胶",
    "图胶": "涂胶",
    "土胶": "涂胶",
    "突胶": "涂胶",
    "涂交": "涂胶",
    "图交": "涂胶",
    "洪胶": "红胶",
    "宏胶": "红胶",
    "鸿胶": "红胶",
    "红交": "红胶",
    "交路": "胶路",
    "教路": "胶路",
    "焦路": "胶路",
    "胶录": "胶路",
    "胶露": "胶路",
    "胶鲁": "胶路",
    "交宽": "胶宽",
    "焦宽": "胶宽",
    "胶款": "胶宽",
    "段胶": "断胶",
    "短胶": "断胶",
    "端胶": "断胶",
    "露胶": "漏胶",
    "楼胶": "漏胶",
    "漏交": "漏胶",
    "只检": "质检",
    "质捡": "质检",
    "指检": "质检",
    "执检": "质检",
    "治检": "质检",
    "知检": "质检",
    "智检": "质检",
    "两率": "良率",
    "亮率": "良率",
    "量率": "良率",
    "凉率": "良率",
    "良律": "良率",
    "作页": "作业",
    "坐业": "作业",
    "做业": "作业",
    "左业": "作业",
    "作也": "作业",
    "工续": "工序",
    "工许": "工序",
    "公序": "工序",
    "攻序": "工序",
    "工需": "工序",
    "工絮": "工序",
    "弓箭": "工件",
    "宫箭": "工件",
    "工俭": "工件",
    "工建": "工件",
    "工见": "工件",
    "工健": "工件",
    "公件": "工件",
    "攻件": "工件",
    "传颂带": "传送带",
    "船送带": "传送带",
    "传送代": "传送带",
    "传送待": "传送带",
    "传松带": "传送带",
    "龙门家": "龙门架",
    "龙门加": "龙门架",
    "笼门架": "龙门架",
    "华台": "滑台",
    "划台": "滑台",
    "古化": "固化",
    "故化": "固化",
    "固话": "固化",
    "骨化": "固化",
    "机戒臂": "机械臂",
    "机谢臂": "机械臂",
    "机械必": "机械臂",
    "机械壁": "机械臂",
    "机械比": "机械臂",
    "机协臂": "机械臂",
    "几器人": "机器人",
    "机气人": "机器人",
    "机起人": "机器人",
    "积器人": "机器人",
    "极器人": "机器人",
    "流轴": "六轴",
    "刘轴": "六轴",
    "留轴": "六轴",
    "六周": "六轴",
    "六州": "六轴",
    "六舟": "六轴",
    "家爪": "夹爪",
    "加爪": "夹爪",
    "假爪": "夹爪",
    "夹抓": "夹爪",
    "近料": "进料",
    "禁料": "进料",
    "尽料": "进料",
    "金料": "进料",
    "去料": "取料",
    "区料": "取料",
    "曲料": "取料",
    "提西皮": "TCP",
    "踢西皮": "TCP",
    "皮艾尔西": "PLC",
    "批艾尔西": "PLC",
    "爱比比": "机器人",
    "艾比比": "机器人",
    "皮西比": "PCB",
    "批西比": "PCB",
    "瑞皮德": "RAPID",
    "谁二的负载": "J2的负载",
    "谁二负载": "J2负载",
    "谁二的负债": "J2的负载",
    "谁二负债": "J2负载",
    "只为二的负载": "J2的负载",
}

# Canonical multi-character domain terms for phonetic (pinyin) sliding-window correction.
# Length >= 3 ensures high precision and prevents accidental rewrites on everyday 2-char words.
_CANONICAL_TERMS: tuple[str, ...] = (
    "开发者模式",
    "视觉工作台",
    "聚焦机器人",
    "聚焦机械臂",
    "恢复默认视角",
    "轨迹点云",
    "轨迹回放",
    "点云回放",
    "场景编辑",
    "模型编辑",
    "作业蓝图",
    "蓝图编排",
    "后端通信",
    "网络拓扑",
    "通信拓扑",
    "全景监控",
    "产线总览",
    "工站视图",
    "工作站视图",
    "视觉质检",
    "胶路质检",
    "视觉对比",
    "同图调参",
    "视觉调参",
    "质检历史",
    "检测历史",
    "产品监控",
    "生产监控",
    "工序监控",
    "程序监控",
    "生产数据",
    "产量统计",
    "良率统计",
    "真实作业",
    "现场联调",
    "测试样本",
    "上传照片",
    "语音回复",
    "播报设置",
    "语音设置",
    "导入导出",
    "对话历史",
    "历史对话",
    "新增对话",
    "新建对话",
    "深色模式",
    "浅色模式",
    "深色主题",
    "浅色主题",
    "产线助手",
    "复位视角",
    "重置视角",
    "默认视角",
    "监控面板",
    "右侧面板",
    "信息面板",
    "作业情况",
    "作业概况",
    "作业总览",
    "作业报告",
    "作业数据",
    "作业记录",
    "作业时长",
    "生产情况",
    "生产概况",
    "生产记录",
    "点胶情况",
    "点胶轨迹",
    "轨迹优化",
    "质量分析",
    "问题诊断",
    "故障排查",
    "六轴状态",
    "六轴角度",
    "点位调试",
    "紫外固化",
    "工业相机",
    "传送带",
    "龙门架",
    "机械臂",
    "机器人",
    "光固化",
)

# Spaced English acronym fixes produced by ASR (e.g. "T C P 轨迹" -> "TCP轨迹")
_ACRONYM_SPACED_RE = re.compile(
    r"(?<![A-Za-z0-9])(T\s+C\s+P|P\s+L\s+C|A\s+B\s+B|P\s+C\s+B|U\s+S\s+B|H\s+M\s+I|U\s+V|I\s*/\s*O)(?![A-Za-z0-9])",
    re.I,
)
_HAN_RUN_RE = re.compile(r"[\u4e00-\u9fff]{3,}")
_CONFUSABLE_INITIAL_PAIRS = (
    ("zh", "z"), ("ch", "c"), ("sh", "s"), ("n", "l"), ("f", "h"), ("r", "l"),
    ("zh", "ch"), ("z", "c"), ("j", "q"), ("d", "t"), ("b", "p"), ("g", "k"),
)
_CONFUSABLE_FINAL_PAIRS = (
    ("ang", "an"), ("eng", "en"), ("ing", "in"), ("iang", "ian"), ("uang", "uan"),
    ("ui", "uo"), ("ui", "ei"), ("ou", "uo"), ("ie", "ue"), ("ia", "ie"),
)


@lru_cache(maxsize=512)
def _pinyin_tuple(text: str) -> tuple[str, ...]:
    from pypinyin import lazy_pinyin
    return tuple(lazy_pinyin(text.lower()))


def _edit_distance_le1(a: str, b: str) -> bool:
    if a == b:
        return True
    la, lb = len(a), len(b)
    if abs(la - lb) > 1:
        return False
    if la == lb:
        return sum(x != y for x, y in zip(a, b)) <= 1
    short, long = (a, b) if la < lb else (b, a)
    i = j = diffs = 0
    while i < len(short) and j < len(long):
        if short[i] == long[j]:
            i += 1
            j += 1
        else:
            diffs += 1
            if diffs > 1:
                return False
            j += 1
    return True


def _syllable_close(a: str, b: str) -> bool:
    if a == b:
        return True
    if not a or not b:
        return False
    # Check flat/retroflex/nasal confusion directly
    for x, y in _CONFUSABLE_INITIAL_PAIRS:
        if a.startswith(x) and b.startswith(y) and a[len(x):] == b[len(y):]:
            return True
        if a.startswith(y) and b.startswith(x) and a[len(y):] == b[len(x):]:
            return True
    for x, y in _CONFUSABLE_FINAL_PAIRS:
        if a.endswith(x) and b.endswith(y) and a[:-len(x)] == b[:-len(y)]:
            return True
        if a.endswith(y) and b.endswith(x) and a[:-len(y)] == b[:-len(x)]:
            return True
    # Same initial letter and edit distance <= 1 (e.g. guo/gui, jian/qian handled below)
    if a[0] == b[0] and _edit_distance_le1(a, b):
        return True
    if {a, b} in ({"jian", "qian"}, {"ji", "qi"}, {"di", "ti"}, {"du", "tu"}, {"bu", "pu"}, {"gu", "ku"}):
        return True
    return False


@lru_cache(maxsize=1)
def _canonical_index() -> dict[int, list[tuple[str, tuple[str, ...]]]]:
    by_len: dict[int, list[tuple[str, tuple[str, ...]]]] = {}
    for term in sorted(set(_CANONICAL_TERMS), key=len, reverse=True):
        by_len.setdefault(len(term), []).append((term, _pinyin_tuple(term)))
    return by_len


def _config_corrections() -> dict[str, str]:
    config_path = Path(os.environ.get("IOT_SPEECH_CONFIG", Path(__file__).with_name("speech_config.json")))
    try:
        mtime = config_path.stat().st_mtime
    except OSError:
        return {}
    return _cached_config_corrections(str(config_path), mtime)


@lru_cache(maxsize=8)
def _cached_config_corrections(path_str: str, _mtime: float) -> dict[str, str]:
    try:
        raw = json.loads(Path(path_str).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    table = raw.get("corrections")
    if not isinstance(table, dict):
        return {}
    return {
        str(k).strip(): str(v).strip()
        for k, v in table.items()
        if isinstance(k, str) and isinstance(v, str) and k.strip() and v.strip()
    }


def _apply_exact_corrections(text: str) -> str:
    merged = {**_DEFAULT_CORRECTIONS, **_config_corrections()}
    # Longest source phrase first so specific compounds take precedence.
    for src in sorted(merged, key=len, reverse=True):
        if src in text:
            text = text.replace(src, merged[src])
    return text


def _correct_han_run(run: str) -> str:
    index = _canonical_index()
    lengths = sorted(index, reverse=True)
    chars = list(run)
    n = len(chars)
    i = 0
    while i < n:
        replaced = False
        for length in lengths:
            if i + length > n:
                continue
            window = "".join(chars[i:i + length])
            candidates = index[length]
            # Skip if already an exact canonical term.
            if any(window == term for term, _ in candidates):
                i += length
                replaced = True
                break
            win_syl = _pinyin_tuple(window)
            # 1. Exact toneless pinyin match (length >= 3).
            exact_hits = [term for term, syl in candidates if syl == win_syl]
            if len(exact_hits) == 1:
                chars[i:i + length] = list(exact_hits[0])
                i += length
                replaced = True
                break
            # 2. Near-pinyin match for 4+ character domain terms (at most 1 phonetically close syllable off,
            #    and either >= 2 identical Han chars or >= 3 identical syllables).
            if length >= 4:
                near_hits = []
                for term, syl in candidates:
                    if len(syl) != len(win_syl):
                        continue
                    diffs = [(a, b) for a, b in zip(win_syl, syl) if a != b]
                    if len(diffs) == 1 and _syllable_close(diffs[0][0], diffs[0][1]):
                        same_chars = sum(c1 == c2 for c1, c2 in zip(window, term))
                        if same_chars >= 2 or len(win_syl) - len(diffs) >= 3:
                            near_hits.append(term)
                if len(near_hits) == 1:
                    chars[i:i + length] = list(near_hits[0])
                    i += length
                    replaced = True
                    break
        if not replaced:
            i += 1
    return "".join(chars)


def correct_speech_text(text: str) -> str:
    """Correct phonetic ASR misrecognitions and domain typos while preserving normal prose & punctuation."""
    if not text or not text.strip():
        return text
    # Convert fullwidth ASCII letters/digits (e.g. ＰＬＣ -> PLC) while keeping Chinese punctuation intact.
    chars = []
    for ch in text:
        code = ord(ch)
        if 0xFF10 <= code <= 0xFF19 or 0xFF21 <= code <= 0xFF3A or 0xFF41 <= code <= 0xFF5A:
            chars.append(chr(code - 0xFEE0))
        else:
            chars.append(ch)
    cleaned = "".join(chars)
    # Collapse spaced English acronyms like "T C P" -> "TCP", "I / O" -> "IO"
    cleaned = _ACRONYM_SPACED_RE.sub(lambda m: re.sub(r"[\s/]+", "", m.group(1)).upper(), cleaned)
    # Layer 1: Exact domain & user-configured correction dictionary
    corrected = _apply_exact_corrections(cleaned)
    # Common words such as 攻坚 are ambiguous outside workpiece queries.
    corrected = re.sub(r"(?:攻坚|公检|恭俭|哓箭)(?=(?:现在)?(?:在哪|到哪|编号|的?质检|的?工序|的?进度))", "工件", corrected)
    # Layer 2: Phonetic sliding-window correction on Chinese runs >= 3 chars
    corrected = _HAN_RUN_RE.sub(lambda m: _correct_han_run(m.group(0)), corrected)
    return corrected
