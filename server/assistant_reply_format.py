"""Format Chinese reports for display and speech."""

from datetime import datetime, timedelta, timezone
import re


FORMAT_INSTRUCTION = (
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


def format_assistant_reply(text, *, partial=False, production_report=False, precise=False):
    if partial:
        for pattern in (REPORT_TERM_TAIL, VALUE_TAIL):
            if tail := pattern.search(text):
                text = text[:tail.start()]
        if production_report and (tail := REPORT_SOURCE_TAIL.search(text)):
            text = text[:tail.start()]
    return REPLY_VALUE.sub(lambda match: format_value(match, precise=precise), report_wording(text, production_report=production_report))
