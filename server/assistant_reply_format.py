"""Format measurements and elapsed times in generated Chinese replies."""

import re


FORMAT_INSTRUCTION = (
    "所有回复字段使用中文单位，例如毫米、毫米每秒、度和像素。"
    "时长统一写成整分整秒，不足一分钟时只写秒，舍去不足一秒的部分。"
)

MEASUREMENT_UNITS = {
    "mm": "毫米", "cm": "厘米", "m": "米", "μm": "微米", "µm": "微米", "um": "微米",
    "mm/s": "毫米每秒", "cm/s": "厘米每秒", "m/s": "米每秒",
    "mm²": "平方毫米", "mm^2": "平方毫米", "mm2": "平方毫米",
    "cm²": "平方厘米", "cm^2": "平方厘米", "cm2": "平方厘米",
    "deg": "度", "°": "度", "deg/s": "度每秒", "°/s": "度每秒",
    "px": "像素", "px²": "平方像素", "px^2": "平方像素", "px2": "平方像素",
}
DURATION_UNITS = {"毫秒": 1000, "ms": 1000, "秒钟": 1, "秒": 1, "s": 1, "sec": 1, "secs": 1}


def unit_pattern(units):
    return "|".join(re.escape(unit) for unit in sorted(units, key=lambda unit: (-len(unit), unit)))


NUMBER = r"[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)"
DATE_PREFIX = r"(?:\d{4}-\d{2}-\d{2}[Tt ]|\d{4}年\d{1,2}月\d{1,2}日[ \t]*)"
VALUE_START = r"(?<![A-Za-z0-9_./])(?<!\d:)"
UNIT_CHARACTERS = r"A-Za-z0-9µμ°²^/"
UNIT_END = rf"(?![{UNIT_CHARACTERS}_])"
SYMBOL_UNITS = unit_pattern((*MEASUREMENT_UNITS, *(unit for unit in DURATION_UNITS if unit.isascii())))
STANDALONE_UNITS = unit_pattern(MEASUREMENT_UNITS.keys() - {"m"})
REPLY_VALUE = re.compile(
    rf"{VALUE_START}(?:"
    rf"(?P<timestamp>{DATE_PREFIX}\d{{2}}:\d{{2}}(?::\d{{2}})?)(?:\.\d+)?(?P<zone>[Zz]|[+-]\d{{2}}:\d{{2}})?|"
    r"(?P<hours>\d+):(?P<minutes>[0-5]\d):(?P<seconds>[0-5]\d)(?:\.\d+)?(?![\d:]|\.\d)|"
    rf"(?P<number>{NUMBER})[ \t]*(?P<unit>毫秒|秒钟?|(?:{SYMBOL_UNITS}){UNIT_END})|"
    rf"(?P<standalone>{STANDALONE_UNITS}){UNIT_END})"
)

# A chunk can end inside a time, decimal number or compound unit. Wait for its boundary.
VALUE_TAIL = re.compile(
    rf"{VALUE_START}(?:{DATE_PREFIX}[\d:.+-]*[Zz]?|"
    rf"[\d.,:+-]+[ \t]*(?:[{UNIT_CHARACTERS}]*|毫|秒)|[{UNIT_CHARACTERS}]+)\Z"
)


def format_duration(seconds, *, show_minutes=False):
    minutes, remainder = divmod(abs(seconds), 60)
    sign = "-" if seconds < 0 else ""
    if minutes or show_minutes:
        return f"{sign}{minutes} 分 {remainder} 秒"
    return f"{sign}{remainder} 秒"


def format_value(match):
    if match["timestamp"]:
        return match["timestamp"] + (match["zone"] or "")
    if match["hours"]:
        seconds = int(match["hours"]) * 3600 + int(match["minutes"]) * 60 + int(match["seconds"])
        return format_duration(seconds, show_minutes=True)
    if match["standalone"]:
        return MEASUREMENT_UNITS[match["standalone"]]
    number, unit = match["number"], match["unit"]
    seconds_divisor = DURATION_UNITS.get(unit)
    if seconds_divisor is None:
        return f"{number} {MEASUREMENT_UNITS[unit]}"
    whole = number.lstrip("+-").replace(",", "").partition(".")[0]
    seconds = int(whole or "0") // seconds_divisor
    return format_duration(-seconds if number.startswith("-") else seconds)


def format_assistant_reply(text, *, partial=False):
    if partial and (tail := VALUE_TAIL.search(text)):
        text = text[:tail.start()]
    return REPLY_VALUE.sub(format_value, text)
