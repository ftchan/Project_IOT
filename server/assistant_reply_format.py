"""Format Chinese reports for display and speech."""

from datetime import datetime, timedelta, timezone
import re


SPOKEN_REPLY_INSTRUCTION = (
    "所有面向用户的字段都用适合朗读的中文。省略变量名、字段名、程序名、模块名、例程名、任务名、"
    "文件名、原始代码、ID 和内部编号。用工序、动作、信号含义、相对顺序或时间区分对象，"
    "例如说‘机器人正在等待质检结果’，不要念程序路径和变量。含义不确定时不要猜测。"
    "保留判定、测量值和单位，定位问题时可给行号或必要的短点位。"
)
FORMAT_INSTRUCTION = SPOKEN_REPLY_INSTRUCTION + (
    "所有回复字段使用中文单位，例如毫米、毫米每秒、度和像素。"
    "时长用小时、分、秒表达，例如 1 小时 2 分 3 秒。不足一小时省略小时，不足一分钟只写秒，舍去不足一秒的部分。"
    "时刻使用二十四小时制和中文点、分、秒，例如八点三十分。按记录的当地时刻表达，省略时区名称、时区偏移和钟表数字之间的冒号。"
    "质检播报说观察结果和复核建议。"
)
ANALYSIS_FORMAT_INSTRUCTION = FORMAT_INSTRUCTION.replace("舍去不足一秒的部分", "保留有效小数，非零差值不能舍为零")
PRODUCTION_REPORT_INSTRUCTION = (
    "质检和作业汇报只写记录中的判定、检测指标与有依据的复核建议。略去运行模式、图片来源和是否实拍的说明。"
    "使用‘图像检测’描述图片分析，保持图像检测与作业判定的区别。"
)

REPORT_TIME_ZONE = timezone(timedelta(hours=8))
PHOTO_WORDING = {
    "预设图像": "图像", "预设图片": "样图", "预设图": "样图", "预设照片": "样图", "预设样图": "样图",
}
REPORT_SOURCE_WORDING = {
    "样图结果": "图像检测结果", "样图检测": "图像检测", "样图报告": "图像检测报告", "样图": "图像",
    "预设结果": "检测结果", "预设判定": "判定", "实拍图像": "图像", "现场图像检测": "图像检测",
    "仿真来源的": "", "模拟来源的": "", "仿真模式下": "", "模拟模式下": "", "来自仿真": "", "来自模拟": "",
    "本次仿真": "本次", "本次模拟": "本次", "仿真来源": "", "模拟来源": "", "仿真": "",
}
REPORT_SOURCE_WARNINGS = (
    "相机未取得现场照片", "没有现场实拍照片", "没有现场实拍", "非现场实拍照片", "非现场实拍", "非现场拍摄",
    "并非现场实拍", "不是现场实拍", "无现场实拍", "未取得现场实拍", "未取得现场照片", "未取得可用的实拍照片",
    "非现场照片", "非实拍", "并非实拍", "无实拍", "没有实拍", "未实拍", "未在现场拍摄", "未拍摄现场照片",
)
TIME_ZONE_TERMS = ("北京时间", "上海时间", "中国标准时间", "中国时间", "东八区时间", "东八区",
                   "协调世界时", "格林尼治标准时间", "当地时间", "本地时间")
TIME_ZONE_ABBREVIATIONS = ("UTC", "GMT", "CST")

MEASUREMENT_UNITS = {
    "mm": "毫米", "cm": "厘米", "m": "米", "μm": "微米", "µm": "微米", "um": "微米",
    "mm/s": "毫米每秒", "cm/s": "厘米每秒", "m/s": "米每秒",
    "mm²": "平方毫米", "mm^2": "平方毫米", "mm2": "平方毫米",
    "cm²": "平方厘米", "cm^2": "平方厘米", "cm2": "平方厘米",
    "deg": "度", "°": "度", "deg/s": "度每秒", "°/s": "度每秒",
    "px": "像素", "px²": "平方像素", "px^2": "平方像素", "px2": "平方像素",
}
DURATION_UNITS = {"毫秒": 1000, "ms": 1000, "秒钟": 1, "秒": 1, "s": 1, "sec": 1, "secs": 1}


def alternatives(terms):
    return "|".join(re.escape(term) for term in sorted(terms, key=lambda term: (-len(term), term)))


NUMBER = r"[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)"
DATE_PREFIX = r"(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}[Tt ]|\d{4}年\d{1,2}月\d{1,2}日[ \t]*)"
VALUE_START = r"(?<![A-Za-z0-9_./])(?<!\d[:：])"
UNIT_CHARACTERS = r"A-Za-z0-9µμ°²^/"
UNIT_END = rf"(?![{UNIT_CHARACTERS}_])"
SYMBOL_UNITS = alternatives((*MEASUREMENT_UNITS, *(unit for unit in DURATION_UNITS if unit.isascii())))
STANDALONE_UNITS = alternatives(MEASUREMENT_UNITS.keys() - {"m"})
ZONE_NAME = (
    rf"(?:{alternatives(TIME_ZONE_TERMS)}|"
    r"(?<![A-Za-z])(?:(?:UTC|GMT)(?:[+-]\d{1,2}(?:[:：]?[0-5]\d)?)?|CST)(?![A-Za-z0-9]))"
)
TIME_ZONE_LABEL = re.compile(rf"(?:[（(][ \t]*{ZONE_NAME}[ \t]*[）)]|{ZONE_NAME})(?:[ \t]*[:：][ \t]*)?", re.I)
PHOTO_LABEL = re.compile(alternatives(PHOTO_WORDING))
REPORT_SOURCE_LABEL = re.compile(alternatives(REPORT_SOURCE_WORDING) + r"|模拟(?!量)")
REPORT_SOURCE_WARNING = re.compile(rf"(?:{alternatives(REPORT_SOURCE_WARNINGS)})[。；，]?")
DURATION_CONTEXT = re.compile(r"(?:耗时|用时|时长|历时|延时|延迟|持续|等待|间隔|累计)[ \t:：为共约达了是]*$")
CLOCK_VALUE = (
    rf"(?P<date>{DATE_PREFIX})?(?P<hours>\d+)[:：](?P<minutes>[0-5]\d)(?:[:：](?P<seconds>[0-5]\d))?"
    r"(?:\.\d+)?(?(date)(?P<zone>[Zz]|[+-](?:0\d|1[0-4]):?[0-5]\d)?)(?![\d:：]|\.\d)"
)
REPORT_CLOCK = re.compile(VALUE_START + CLOCK_VALUE)
REPLY_VALUE = re.compile(
    rf"{VALUE_START}(?:{CLOCK_VALUE}|"
    rf"(?P<number>{NUMBER})[ \t]*(?P<unit>毫秒|秒钟?|(?:{SYMBOL_UNITS}){UNIT_END})|"
    rf"(?P<standalone>{STANDALONE_UNITS}){UNIT_END})"
)

# A chunk can end inside a time, decimal number or compound unit. Wait for its boundary.
VALUE_TAIL = re.compile(
    rf"{VALUE_START}(?:{DATE_PREFIX}[\d:：.+-]*[Zz]?|\d{{4}}年[\d月日 \t]*|"
    rf"[\d.,:：/+-]+[ \t]*(?:[{UNIT_CHARACTERS}]*|毫|秒)|[{UNIT_CHARACTERS}]+)\Z"
)

TERM_PREFIXES = {term[:length] for term in (*PHOTO_WORDING, *TIME_ZONE_TERMS, *TIME_ZONE_ABBREVIATIONS)
                 for length in range(1, len(term) + 1)}
REPORT_TERM_TAIL = re.compile(rf"(?:[（(][ \t]*)?(?:{alternatives(TERM_PREFIXES)})(?:[+-][\d:：]*)?\Z|[（(][ \t]*\Z", re.I)
SOURCE_PREFIXES = {term[:length] for term in (*REPORT_SOURCE_WORDING, *REPORT_SOURCE_WARNINGS, "模拟")
                   for length in range(1, len(term) + 1)}
REPORT_SOURCE_TAIL = re.compile(rf"(?:{alternatives(SOURCE_PREFIXES)})\Z")


def format_duration(seconds):
    hours, remainder_ms = divmod(round(abs(seconds) * 1000), 3_600_000)
    minutes, remainder_ms = divmod(remainder_ms, 60_000)
    parts = []
    if hours:
        parts.append(f"{hours} 小时")
    if hours or minutes:
        parts.append(f"{minutes} 分")
    parts.append(f"{remainder_ms / 1000:g} 秒")
    sign = "-" if seconds < 0 else ""
    return sign + " ".join(parts)


def format_clock(match):
    hour, minute, second = int(match["hours"]), int(match["minutes"]), int(match["seconds"] or 0)
    if match["date"] is None:
        context = match.string[max(0, match.start() - 20):match.start()]
        if hour >= 24 or DURATION_CONTEXT.search(context):
            elapsed = hour * 3600 + minute * 60 + second if match["seconds"] else hour * 60 + minute
            return format_duration(elapsed)
        date = ""
    else:
        year, month, day = map(int, re.findall(r"\d+", match["date"]))
        if zone := match["zone"]:
            offset = zone[1:].replace(":", "")
            delta = timedelta(hours=int(offset[:2]), minutes=int(offset[2:])) if offset else timedelta(0)
            try:
                stamp = datetime(year, month, day, hour, minute, second,
                                 tzinfo=timezone(-delta if zone.startswith("-") else delta)).astimezone(REPORT_TIME_ZONE)
            except (ValueError, OverflowError):
                pass  # Keep the supplied clock fields when a generated date is invalid.
            else:
                year, month, day = stamp.year, stamp.month, stamp.day
                hour, minute, second = stamp.hour, stamp.minute, stamp.second
        date = f"{year}年{month}月{day}日"
    return f"{date}{hour}点{minute}分" + (f"{second}秒" if match["seconds"] else "")


def format_value(match, *, precise=False):
    if match["hours"] is not None:
        return format_clock(match)
    if match["standalone"]:
        return MEASUREMENT_UNITS[match["standalone"]]
    number, unit = match["number"], match["unit"]
    seconds_divisor = DURATION_UNITS.get(unit)
    if seconds_divisor is None:
        return f"{number} {MEASUREMENT_UNITS[unit]}"
    if precise:
        value = number.replace(",", "")
        if len(value) < 20:
            return format_duration(float(value) / seconds_divisor)
    whole = number.lstrip("+-").replace(",", "").partition(".")[0]
    seconds = int(whole or "0") // seconds_divisor
    return format_duration(-seconds if number.startswith("-") else seconds)


def report_wording(text, *, production_report=False):
    text = PHOTO_LABEL.sub(lambda match: PHOTO_WORDING[match[0]], TIME_ZONE_LABEL.sub("", text))
    if production_report:
        text = REPORT_SOURCE_WARNING.sub("", text)
        text = REPORT_SOURCE_LABEL.sub(lambda match: REPORT_SOURCE_WORDING.get(match[0], ""), text).lstrip()
    return text


def format_report_text(text):
    return REPORT_CLOCK.sub(format_clock, report_wording(text, production_report=True)).strip()


def report_lines(text):
    return re.sub(r"(?<=[。！？])[ \t]*(?=[^\s。！？…」”）])", "\n", text.rstrip(), count=3)


# Apply after unit and time conversion. Keep short, actionable addresses and axis labels.
SPOKEN_TERMS = {
    "main": "主程序", "mainmodule": "主模块", "rapid": "机器人程序",
    "go_shuchu": "机器人状态信号", "gi_shuru": "输入信号",
    "robotworkstate": "机器人状态", "elapsedseconds": "累计用时", "samplecount": "采样点数",
    "maxobservedcycleelapsedseconds": "作业累计用时", "cycleid": "作业编号", "id": "编号",
    "infeed": "进料", "dispense": "点胶", "inspect": "质检", "cure": "固化", "gantry": "滑台",
    "movel": "直线运动", "movej": "关节运动", "waitdi": "等待输入信号", "waittime": "定时等待",
    "true": "真", "false": "假", "opencv": "图像检测",
}
SHORT_LABEL = re.compile(
    r"(?:OK|NG|AI|PLC|ABB|TCP|PCB|PCBA|UV|I/O|OK/NG|NG/OK|[XYZABC]|J[1-6]|V|mA|Hz|kHz|W|kW|N|kg|rpm|"
    r"[IQM]\d{1,3}\.\d|D[IO]\d{1,2}_\d|V[DBW]\d{1,4}|[UC]\d{1,2})"
)
TECH_TOKEN = re.compile(
    r"(?<![A-Za-z0-9_])(?:[A-Za-z_][A-Za-z0-9_]*|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|"
    r"\d+[a-fA-F][0-9a-fA-F]{6,})(?:[./\\-][A-Za-z0-9_]+)*"
)
TECH_TAIL = re.compile(r"(?<![A-Za-z0-9_./\\-])[A-Za-z0-9_./\\-]+\Z")
ID_LABEL = r"(?i:(?:cycle|session|inspection|workpiece|job|record)?id)(?![a-zA-Z_])|编号"
NAME_LABELS = ("程序", "模块", "例程", "任务", "变量", "字段", "参数", "信号")
NAME_LABEL = rf"(?:{alternatives(NAME_LABELS)})(?:名称|名)?"
SEPARATOR = r"[ \t]*[为是:：=]?[ \t]*"
ID_FIELD = re.compile(rf"(?<![A-Za-z0-9_])(?:{ID_LABEL}){SEPARATOR}"
                      r"(?:该作业|[A-Za-z0-9_]+(?:[.-][A-Za-z0-9_]+)*)")
NUMERIC_REFERENCE = re.compile(r"(工件|作业|任务|记录|批次)[ \t]*\d{8,}(?![\d.])")
NAME_FIELD = re.compile(rf"({NAME_LABEL}){SEPARATOR}({TECH_TOKEN.pattern})")
LABEL_STARTS = alternatives({label[0] for label in NAME_LABELS} | {"编"})
LABEL_TAIL = re.compile(rf"(?:(?<![A-Za-z0-9_])(?:{ID_LABEL})|{NAME_LABEL}|{LABEL_STARTS}){SEPARATOR}\Z")


def named_term(match):
    label, token = match.groups()
    if SHORT_LABEL.fullmatch(token) or token.lower() in ("true", "false"):
        return match[0]
    name = label[:2]
    if name in ("变量", "字段", "参数", "信号"):
        return SPOKEN_TERMS.get(token.lower(), name)
    return name


def spoken_term(match):
    token = match[0]
    if SHORT_LABEL.fullmatch(token):
        return token
    if token.lower() in SPOKEN_TERMS:
        return SPOKEN_TERMS[token.lower()]
    if "/" in token or "\\" in token or token.lower().endswith((".mod", ".sys", ".prg")):
        return "该程序"
    if token.lower().startswith("t_rob"):
        return "机器人任务"
    if "-" in token or re.fullmatch(r"[0-9a-fA-F]{12,}", token):
        return "该记录"
    if token.lower().endswith(("module", "routine", "program")):
        return "该程序"
    return "该参数" if "_" in token or re.search(r"[a-z][A-Z]", token) else "该项"


def spoken_identifiers(text, *, partial=False):
    # Buffer only the unfinished token, so fragments like MainModule/ never reach speech.
    text = text.replace("`", "")
    if partial:
        for pattern in (TECH_TAIL, LABEL_TAIL):
            if tail := pattern.search(text):
                text = text[:tail.start()]

    def reference(match):
        prefix = match.string[:match.start()].rstrip()
        return "" if prefix.endswith(("工件", "作业", "任务", "记录", "批次")) else "该记录"

    text = ID_FIELD.sub(reference, text)
    text = NUMERIC_REFERENCE.sub(r"\1", text)
    text = NAME_FIELD.sub(named_term, text)
    text = TECH_TOKEN.sub(spoken_term, text)
    text = re.sub(r"[ \t]+(?=[ \t，。；、）])", "", text)
    return text.rstrip(" \t") if partial else text


def format_assistant_reply(text, *, partial=False, production_report=False, precise=False):
    if partial:
        for pattern in (REPORT_TERM_TAIL, VALUE_TAIL):
            if tail := pattern.search(text):
                text = text[:tail.start()]
        if production_report and (tail := REPORT_SOURCE_TAIL.search(text)):
            text = text[:tail.start()]
    text = REPLY_VALUE.sub(lambda match: format_value(match, precise=precise), report_wording(text, production_report=production_report))
    return spoken_identifiers(text, partial=partial)
