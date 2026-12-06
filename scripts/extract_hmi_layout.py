"""Extract the original WinCC SMART drawing records from this project's MDF and runtime."""

from collections import defaultdict
import json
import re
import struct
from uuid import UUID

import nrbf

from extract_hmi import ROOT, bitmaps, member


PAGE_SIZE = 8192
DEVICE = "TP176IEColorI06_V1403"
GRAPHICS = "HMI_Pro/涂胶_{{3bc705b7-d35a-4bd0-84e7-37aeeb1052b5}}.data"
PROPERTY = re.compile(rb"\x0e([\x03-\x70])([A-Za-z])")
NRBF = bytes.fromhex("00 01 00 00 00 ff ff ff ff 01 00 00 00 00 00 00 00")


def u16(data, offset):
    return struct.unpack_from("<H", data, offset)[0]


def u32(data, offset):
    return struct.unpack_from("<I", data, offset)[0]


def guid(data):
    return str(UUID(bytes_le=data))


def utf16(data):
    return data.decode("utf-16-le", errors="replace").rstrip("\0")


class Project:
    def __init__(self, data):
        self.data = data
        self.pages = defaultdict(list)
        for offset in range(0, len(data), PAGE_SIZE):
            page = memoryview(data)[offset:offset + PAGE_SIZE]
            if len(page) == PAGE_SIZE and page[1] == 1:
                self.pages[u32(page, 24)].append(page)
        self.names = {utf16(var[0]): u32(fixed, 0) for fixed, var in self.records(34) if var and len(fixed) >= 15}
        self.rowsets = {u32(fixed, 9): fixed[:8] for fixed, _ in self.records(5)
                        if len(fixed) == 53 and fixed[8] == 1 and u32(fixed, 13) <= 1}
        self.units = {fixed[9:17]: u32(fixed, 2) for fixed, _ in self.records(7)
                      if len(fixed) == 65 and fixed[8] == 1}

    def records(self, unit):
        for page in self.pages[unit]:
            fixed_end = u16(page, 14)
            for i in range(u16(page, 22)):
                offset = u16(page, PAGE_SIZE - (i + 1) * 2)
                if offset < 96:
                    continue
                row = page[offset:]
                if row[0] == 0 or row[0] & 1 or u16(row, 2) != fixed_end:
                    continue
                start = fixed_end + 2 + (u16(row, fixed_end) + 7) // 8
                values = []
                if row[0] & 0x20:
                    count = u16(row, start)
                    ends = [u16(row, start + 2 + i * 2) & 0x1fff for i in range(count)]
                    beginning = start + 2 + count * 2
                    values = [bytes(row[left:right]) for left, right in zip([beginning] + ends, ends)]
                yield bytes(row[4:fixed_end]), values

    def table(self, name):
        return self.records(self.units[self.rowsets[self.names[name]]])

    def blob(self, field):
        if len(field) < 24 or len(field) % 12 or field[:4] != b"\x04\x00\x00\x00":
            return field
        chunks = []
        for offset in range(12, len(field), 12):
            _, page_id, file_id, slot = struct.unpack_from("<IIHH", field, offset)
            page = self.data[page_id * PAGE_SIZE:(page_id + 1) * PAGE_SIZE]
            if file_id != 1 or len(page) != PAGE_SIZE or page[1] != 3:
                raise ValueError("Unsupported WinCC blob page")
            record = u16(page, PAGE_SIZE - (slot + 1) * 2)
            if page[record + 6:record + 10] != field[8:12]:
                raise ValueError("Incorrect WinCC blob reference")
            chunks.append(page[record + 14:record + u32(page, record + 2)])
        return b"".join(chunks)


def properties(blob):
    fields = []
    for match in PROPERTY.finditer(blob):
        size = match[1][0]
        start = match.start() + 2
        key = blob[start:start + size]
        if re.fullmatch(rb"[A-Za-z][A-Za-z0-9_.]+", key):
            fields.append((match.start(), key.decode(), start + size))
    return {name: blob[start:end] for (_, name, start), (end, _, _) in zip(fields, fields[1:] + [(len(blob), "", 0)])}


def ref(field):
    return guid(field[5:21]) if field[:1] == b"\x13" and len(field) >= 21 else None


def color(field):
    if field[:1] == b"\x15" and len(field) >= 5:
        return "#" + field[1:5].hex()


def integer(field, default=None):
    if field[:1] == b"\x05" and len(field) >= 5:
        return struct.unpack_from("<i", field, 1)[0]
    if field[:1] == b"\xff" and len(field) >= 6:
        return struct.unpack_from("<i", field, 2)[0]
    return default


def boolean(field, default=False):
    return bool(field[1]) if field[:1] == b"\x0c" and len(field) >= 2 else default


def decimal(field):
    if field[:1] != b"\x0b" or len(field) < 17:
        return 0
    lo, mid, hi, flags = struct.unpack_from("<IIII", field, 1)
    return (lo | mid << 32 | hi << 64) * (-1 if flags >> 31 else 1) / 10 ** ((flags >> 16) & 0xff)


def graphic_sources():
    raw = member(GRAPHICS)
    start = 0
    for picture in bitmaps(raw):
        offset = raw.index(picture, start)
        width, height = struct.unpack_from(">II", picture, 16)
        yield raw[max(0, offset - 1750):offset - 1100], width, height, picture
        start = offset + len(picture)


def appearance(blob):
    result = []
    for header in re.finditer(re.escape(NRBF), blob):
        start = header.start()
        size = u32(blob, start - 4)
        if start + size > len(blob):
            continue
        entry = nrbf.loads(blob[start:start + size])
        if not isinstance(entry, dict) or not entry.get("__class__", "").endswith(".AppearanceDescription"):
            continue
        rule = {"min": entry["rangeFrom"], "max": entry["rangeTo"], "flash": entry["flashingType"]}
        for attr in ("foreColor", "backColor"):
            argb = entry[attr]["value"] & 0xffffffff
            if entry[attr]["state"] == 2:
                rule[attr] = "#%06x%02x" % (argb & 0xffffff, argb >> 24)
        result.append(rule)
    return result


def screen_actions(project, objects, screen_numbers, click_events):
    # Follow the event's function list and only extract navigation functions.
    lists = {guid(row[4:20]): objects[guid(row[4:20])][0]
             for row, _ in project.table("HmiFunctionListTable") if guid(row[4:20]) in objects}
    parameters = {}
    for row, _ in project.table("HmiParameterInstanceTable"):
        if len(row) != 43:
            continue
        screen = screen_numbers.get(guid(row[4:20]))
        key = guid(row[25:41])
        if screen is not None and key in objects:
            parameters[objects[key][0]] = screen

    names = {guid(row[:16]): utf16(values[1]) for row, values in project.table("HmiBasicTable")
             if len(values) > 1 and utf16(values[1]) in {"ActivateScreen", "ActivatePreviousScreen"}}
    actions = {}
    for row, _ in project.table("HmiFunctionListEntryTable"):
        if len(row) != 42 or row[:4] != b"\xa9\x18\x1c\xbd":
            continue
        name = names.get(guid(row[4:20]))
        entry = guid(row[24:40])
        if name is None or entry not in objects:
            continue
        control = click_events.get(lists.get(objects[entry][0]))
        if control is not None:
            actions[control] = "previous" if name == "ActivatePreviousScreen" else parameters[entry]
    return actions


def momentary_actions(project, objects, tag_guids, button_events):
    lists = {guid(row[4:20]): objects[guid(row[4:20])][0]
             for row, _ in project.table("HmiFunctionListTable") if guid(row[4:20]) in objects}
    entries = {}
    for row, _ in project.table("HmiFunctionListEntryTable"):
        if len(row) != 42 or row[:4] != b"\xa9\x18\x1c\xbd":
            continue
        key = guid(row[24:40])
        function = objects.get(guid(row[4:20]))
        if key in objects and function and function[1] in {"SetBit", "ResetBit"}:
            event = lists.get(objects[key][0])
            if event in button_events:
                control, edge = button_events[event]
                if (edge, function[1]) in {("OnButtonDown", "SetBit"), ("OnButtonUp", "ResetBit")}:
                    entries[key] = (control, edge)

    bindings = defaultdict(dict)
    for row, _ in project.table("HmiParameterInstanceTable"):
        if len(row) != 43 or row[4:20] not in tag_guids:
            continue
        parameter = objects.get(guid(row[25:41]))
        if parameter and parameter[0] in entries:
            control, edge = entries[parameter[0]]
            bindings[control][edge] = tag_guids[row[4:20]]
    return {control: edges["OnButtonDown"] for control, edges in bindings.items()
            if len(edges) == 2 and edges["OnButtonDown"] == edges["OnButtonUp"]}


def extract():
    project = Project(member("HMI_Pro/涂胶.hmismart"))
    objects = {guid(row[:16]): (guid(row[16:32]), utf16(values[1]) if len(values) > 1 else "")
               for row, values in project.table("HmiBasicTable") if len(row) == 87}
    texts = {guid(row[-18:-2]): utf16(values[1]) for row, values in project.table("HmiTextTable")
             if len(row) == 55 and len(values) > 1 and values[1]}
    fonts = {guid(row[:16]): utf16(values[0]) for row, values in project.table("HmiFontListTable") if values}
    addresses = {guid(row[:16]): utf16(values[0]).replace(" ", "")
                 for row, values in project.table("HmiAddressTable") if values and values[0]}
    tag_guids = {row[:16]: addresses[guid(row[54:70])] for row, _ in project.table("HmiTagTable")
                 if guid(row[54:70]) in addresses}
    screen_rows = [(row, values) for row, values in project.table("HmiScreenTable")
                   if len(values) >= 3 and utf16(values[0]).endswith(DEVICE)]
    screen_numbers = {guid(row[4:20]): struct.unpack_from("<i", row)[0] for row, _ in screen_rows}
    click_events = {}
    button_events = {}
    dynamic = defaultdict(list)
    for row, values in project.table("HmiDynamicTable"):
        if len(row) != 75 or len(values) < 2 or not values[0]:
            continue
        event_id = guid(row[57:73])
        context = objects.get(event_id)
        if context is None:
            continue
        kind = utf16(values[0]).split(".")[-1]
        blob = project.blob(values[1])
        if kind == "EventScript":
            fields = properties(blob)
            if "Enabled" in fields and "OnClick" in fields:
                click_events[event_id] = context[0]
            for edge in ("OnButtonDown", "OnButtonUp"):
                if "Enabled" in fields and edge in fields:
                    button_events[event_id] = (context[0], edge)
        if kind not in {"PropertyTag", "Appearance", "Visibility"} or "Disabled" in properties(blob):
            continue
        address = next((address for key, address in tag_guids.items() if key in blob), None)
        if address:
            dynamic[context[0]].append((kind, address, blob))

    actions = screen_actions(project, objects, screen_numbers, click_events)
    momentary = momentary_actions(project, objects, tag_guids, button_events)
    graphics = list(graphic_sources())
    assets = {}
    items = defaultdict(list)
    group_orders = {}
    for row, values in project.table("HmiScreenItemTable"):
        if len(values) < 2 or len(row) != 38:
            continue
        key = guid(row[20:36])
        context = objects.get(key)
        if context is None:
            continue
        layer, x, y, w, h = struct.unpack_from("<iiiii", row)
        data = properties(project.blob(values[1]))
        item = {"id": key, "kind": utf16(values[0]), "rect": [x, y, w, h], "layer": layer}
        if item["kind"] == "Group" and "HmiScreenItems" in data:
            group_orders[key] = data["HmiScreenItems"]
        if key in actions:
            item["navigate"] = actions[key]
        if key in momentary:
            item["momentary"] = momentary[key]
        for prop in ("Text", "TextOn", "TextOff", "CaptionText"):
            if (value := texts.get(ref(data.get(prop, b"")))) is not None:
                item[prop] = value
        for prop in ("BackColor", "ForeColor", "Color", "BorderColor", "InnerBackColorOff", "InnerBackColorOn"):
            if value := color(data.get(prop, b"")):
                item[prop] = value
        for prop in ("HorizontalAlignment", "VerticalAlignment", "BackFillStyle", "LineWidth",
                     "StartStyle", "LineEndShape", "EdgeStyle", "FieldLength", "Mode", "LeftMargin", "RightMargin",
                     "TopMargin", "BottomMargin"):
            if (value := integer(data.get(prop, b""))) is not None:
                item[prop] = value
        for prop in ("BorderStyle3D", "UseTransparentColor"):
            if boolean(data.get(prop, b"")):
                item[prop] = True
        if field := data.get("FormatPattern"):
            if field[:1] == b"\x0e":
                item["FormatPattern"] = field[2:2 + field[1]].decode()
        if value := fonts.get(ref(data.get("Font", b""))):
            item["font"] = value.split(":")[:3]
        if field := data.get("Points"):
            count = u32(field, 2)
            item["points"] = [list(struct.unpack_from("<ii", field, 7 + i * 9)) for i in range(count)]
        if image_id := ref(data.get("Picture", b"")):
            matches = [(aw, ah, png) for window, aw, ah, png in graphics if UUID(image_id).bytes_le in window]
            if not matches:
                raise ValueError("Missing compiled bitmap " + image_id)
            aw, ah, picture = min(matches, key=lambda p: abs(p[0] - w) + abs(p[1] - h))
            filename = f"{image_id}-{aw}x{ah}.png"
            assets[filename] = picture
            item["image"] = filename
        for kind, address, blob in dynamic.get(key, ()):
            if kind == "PropertyTag":
                item["address"] = address
            elif kind == "Appearance":
                item["appearance"] = {"address": address, "rules": appearance(blob)}
            elif kind == "Visibility":
                fields = properties(blob)
                item["visibility"] = {"address": address, "min": decimal(fields.get("Startvalue", b"")),
                                      "max": decimal(fields.get("Endvalue", b"")),
                                      "show": integer(fields.get("VisibilityState", b""), 1) == 1}
        items[context[0]].append(item)

    screens = []
    template = None
    width = height = 0
    for row, values in screen_rows:
        key = guid(row[4:20])
        number = screen_numbers[key]
        if key not in items:
            continue
        name = objects[key][1]
        body = project.blob(values[1])
        prop = properties(body)
        layers = project.blob(values[2])
        width, height = struct.unpack_from("<ii", prop["Size"], 1)
        controls = []
        for item in ordered_items(items[key], layers):
            if item["kind"] == "Group":
                controls.extend(ordered_items(items[item["id"]], group_orders[item["id"]]))
            else:
                controls.append(item)
        if number == -1 and name == "Template":
            template = {"background": color(prop["BackColor"]), "controls": controls}
        elif number > 0:
            screens.append({"number": number, "name": name, "background": color(prop["BackColor"]),
                            "usingTemplate": boolean(prop.get("UsingTemplate", b""), True), "controls": controls})
    if (width, height) != (800, 480) or len(screens) != 5 or not template or len(template["controls"]) != 5:
        raise ValueError("Unexpected WinCC screen tree")
    if {control.get("navigate") for control in template["controls"]} != {screen["number"] for screen in screens}:
        raise ValueError("WinCC template navigation does not cover the HMI screens")
    output = ROOT / "public/hmi/original"
    output.mkdir(parents=True, exist_ok=True)
    for asset, data in assets.items():
        (output / asset).write_bytes(data)
    layout = {"width": width, "height": height, "screens": sorted(screens, key=lambda x: x["number"]), "template": template}
    (ROOT / "shared/hmi-layout.json").write_text(layout_json(layout) + "\n", encoding="utf-8")


def ordered_items(items, layer):
    positions = {item["id"]: layer.find(UUID(item["id"]).bytes_le) for item in items}
    if any(position < 0 for position in positions.values()):
        raise ValueError("WinCC layer does not contain every control")
    return sorted(items, key=lambda item: positions[item["id"]])


def layout_json(layout):
    # Keep each drawing record on its own line so screen changes are readable in diffs.
    return re.sub(
        r'(?m)^([ ]+)\{\n\1  "id": .*?^\1\}(?=,?$)',
        lambda match: match[1] + json.dumps(json.loads(match[0]), ensure_ascii=False),
        json.dumps(layout, ensure_ascii=False, indent=2),
        flags=re.DOTALL,
    )


if __name__ == "__main__":
    extract()
