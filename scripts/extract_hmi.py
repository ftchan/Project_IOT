"""Extract the screen labels and S7 tag table from the WinCC runtime."""

import json
from pathlib import Path
import struct
import subprocess


ROOT = Path(__file__).resolve().parents[1]
ARCHIVE = ROOT / "iot_program/HMI_Pro.7z"
SCREENS = {
    "main": "主画面", "auto": "自动画面", "manual": "手动画面",
    "axes": "步进画面", "path": "路径画面",
}
AREA = {0x81: "I", 0x82: "Q", 0x83: "M", 0x84: "V"}
TYPES = {1: ("", "bit"), 2: ("B", "byte"), 4: ("W", "word"), 6: ("D", "real")}
PNG = b"\x89PNG\r\n\x1a\n"


def member(name):
    return subprocess.check_output(["tar", "-xOf", str(ARCHIVE), name])


def tags(runtime):
    # The compiled S7 records are ten bytes each. DB1 is the SMART V area.
    anchor = bytes.fromhex("10 06 00 01 00 01 84 00 12 d0")  # VD602, Y manual speed
    if runtime.count(anchor) != 1:
        raise ValueError("Cannot identify the compiled S7 tag table")

    def is_tag(record):
        return (len(record) == 10 and record[0] == 0x10 and record[1] in TYPES
                and record[2] == 0 and 1 <= record[3] <= 6 and record[4] == 0
                and record[6] in AREA and record[5] == int(record[6] == 0x84))

    start = runtime.index(anchor)
    while start >= 10 and is_tag(runtime[start - 10:start]):
        start -= 10
    result = []
    while is_tag(record := runtime[start:start + 10]):
        area = AREA[record[6]]
        offset, bit = divmod(int.from_bytes(record[7:], "big"), 8)
        width, kind = TYPES[record[1]]
        address = f"{area}{offset}.{bit}" if kind == "bit" else f"{area}{width}{offset}"
        result.append({"address": address, "kind": kind})
        start += 10
    return result


def bitmaps(resource):
    offset = 0
    while (start := resource.find(PNG, offset)) != -1:
        offset = start + len(PNG)
        while offset + 12 <= len(resource):
            count, kind = struct.unpack_from(">I4s", resource, offset)
            offset += 12 + count
            if kind == b"IEND" and count == 0:
                yield resource[start:offset]
                break
        else:
            raise ValueError("Incomplete PNG in the WinCC graphic resource")


def main():
    runtime = member("HMI_Pro/涂胶.HMI_1.srt")
    if not runtime.startswith(b"Sm@RT-Transfer"):
        raise ValueError("Unexpected WinCC runtime format")
    for label in SCREENS.values():
        if label.encode("utf-16le") not in runtime:
            raise ValueError(f"Cannot find screen {label}")
    points = tags(runtime)
    if len(points) != 88 or len({point["address"] for point in points}) != len(points):
        raise ValueError("Unexpected compiled HMI tag table")
    compiled = {"screens": SCREENS, "tags": points}
    (ROOT / "shared/hmi-project.json").write_text(json.dumps(compiled, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

if __name__ == "__main__":
    main()
