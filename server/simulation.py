"""Deterministic frames for checking scene calibration against the sample cycle."""

from functools import lru_cache
import json
import math
from pathlib import Path

PROCESS = json.loads((Path(__file__).resolve().parents[1] / "shared/process.json").read_text(encoding="utf-8"))
STEPS = PROCESS["steps"]
INSPECTION_STAGE = next(index for index, step in enumerate(STEPS) if step["id"] == "inspect")
DURATION = PROCESS["duration"]
HZ = PROCESS["sampleHz"]
TIMELINE = PROCESS["timeline"]
PART = PROCESS["workpiece"]
GLUE = PROCESS["glue"]
GANTRY = PROCESS["gantry"]
VISION_SIGNALS = PROCESS["visionSignals"]
FIRST_CYCLE = 247


def clamp(value, low=0.0, high=1.0):
    return max(low, min(high, value))


def ease(amount):
    amount = clamp(amount)
    return amount * amount * (3 - 2 * amount)


def mix(a, b, amount):
    return a + (b - a) * amount


def progress(seconds, start, end):
    return clamp((seconds - start) / (end - start))


def cycle_id(number):
    return f"PCB-{number:04d}"


def inspection_result(number):
    if number % 23 == 8:
        return "review"
    if number == FIRST_CYCLE or number % 31 == 12:
        return "ng"
    return "ok"


@lru_cache(maxsize=64)
def camera_records(number):
    identifier = cycle_id(number)
    result = inspection_result(number)
    return (
        {
            "cycleId": identifier, "captureSeq": 2, "at": TIMELINE["inspection"],
            "result": result,
            "image": {"ok": "pcb-glue-ok.jpg", "ng": "pcb-glue-gap.jpg", "review": None}[result],
            "measurements": {} if result == "review" else {
                "widthMm": 1.42, "widthMinMm": 1.20, "widthMaxMm": 1.60,
                "gapMm": 2.10 if result == "ng" else 0.0,
            },
            "reason": {
                "ok": "红胶胶路连续，宽度在设定公差内",
                "ng": "胶路上边缘连续性异常",
                "review": "相机样本缺失，等待复核",
            }[result],
        },
    )


def glue_progress(seconds):
    # Each corner lands on a telemetry sample, with more time for longer bead segments.
    ticks = (seconds - TIMELINE["dispenseStart"]) * HZ
    durations = GLUE["segmentTicks"]
    for index, duration in enumerate(durations):
        if ticks <= duration:
            return (index + clamp(ticks / duration)) / len(durations)
        ticks -= duration
    return 1.0


def glue_board_position(fraction):
    """Keep the active glue point under the nozzle while the robot holds the PCB level."""
    path = GLUE["path"]
    offset = clamp(fraction) * (len(path) - 1)
    index = min(int(offset), len(path) - 2)
    ax, az = (mix(a, b, offset - index) for a, b in zip(path[index], path[index + 1]))
    bx, _, bz = PROCESS["robotBase"]["position"]
    nx, _, nz = GLUE["nozzle"]
    nozzle_radius = math.hypot(nx - bx, nz - bz)
    along = math.sqrt(nozzle_radius ** 2 - ax ** 2)
    direction = math.atan2(nz - bz, nx - bx) + math.atan2(ax, along)
    radius = along - az
    return (bx + radius * math.cos(direction), GLUE["boardHeight"], bz + radius * math.sin(direction))


DISPENSE_CENTER = (GLUE["nozzle"][0], GLUE["centerHeight"], GLUE["nozzle"][2])


def behind_board(point, distance, lift=0):
    bx, _, bz = PROCESS["robotBase"]["position"]
    x, y, z = point
    radius = math.hypot(x - bx, z - bz)
    return (x - distance * (x - bx) / radius, y + lift, z - distance * (z - bz) / radius)


PARK = (0.57, 1.09, -0.03)
PICK_ABOVE = behind_board(PART["infrared"], 0, 0.15)
UV_ABOVE = behind_board(PART["uvIn"], 0, 0.072)
UV_EXIT = behind_board(PART["uvIn"], 0.036)

ROBOT_APPROACH = (
    (0, PARK), (TIMELINE["infrared"], PARK), (4.4, PICK_ABOVE),
    (TIMELINE["robotAtPick"], PART["infrared"]), (TIMELINE["robotGrasp"], PART["infrared"]),
    (6.05, PICK_ABOVE), (6.95, (0.64, 1.06, 0.31)),
    (7.30, behind_board(DISPENSE_CENTER, 0.075, 0.008)),
    (TIMELINE["dispenseAligned"], DISPENSE_CENTER),
    (TIMELINE["dispenseDwellEnd"], DISPENSE_CENTER),
    (TIMELINE["dispenseStart"], glue_board_position(0)),
)

ROBOT_DELIVERY = (
    (TIMELINE["dispenseEnd"], glue_board_position(1)),
    (TIMELINE["dispenseRetracted"], glue_board_position(1)),
    (TIMELINE["dispenseClear"], behind_board(DISPENSE_CENTER, 0.145, 0.008)),
    (TIMELINE["inspectionApproach"], (0.69, 1.06, 0.06)),
    (TIMELINE["inspectionArrive"], PART["inspection"]), (TIMELINE["inspectionLeave"], PART["inspection"]),
    (TIMELINE["inspectionExit"], (0.53, 1.07, 0.19)), (20.85, (0.34, 1.030, 0.342)), (21.5, UV_ABOVE),
    (TIMELINE["robotRelease"], PART["uvIn"]), (TIMELINE["robotOpen"], PART["uvIn"]),
    (22.57, UV_EXIT), (TIMELINE["robotUvClear"], (0.32, 0.855, 0.414)),
    (23.15, (0.37, 1.12, 0.34)), (TIMELINE["robotParked"], PARK),
)
WASTE_ABOVE = behind_board(PART["waste"], 0, 0.15)
ROBOT_REJECT = ROBOT_DELIVERY[:6] + (
    (TIMELINE["inspectionExit"], WASTE_ABOVE),
    (TIMELINE["robotRelease"], PART["waste"]), (TIMELINE["robotOpen"], PART["waste"]),
    (TIMELINE["robotUvClear"], WASTE_ABOVE), (TIMELINE["robotParked"], PARK),
)


def follow_points(seconds, points):
    for (left, a), (right, b) in zip(points, points[1:]):
        if seconds <= right:
            amount = ease(progress(seconds, left, right))
            return tuple(mix(x, y, amount) for x, y in zip(a, b))
    return points[-1][1]


def robot_angles(seconds, decision="ok"):
    start, end = TIMELINE["dispenseStart"], TIMELINE["dispenseEnd"]
    if seconds < start:
        x, y, z = follow_points(seconds, ROBOT_APPROACH)
    elif seconds <= end:
        x, y, z = glue_board_position(glue_progress(seconds))
    else:
        delivery = ROBOT_DELIVERY if decision == "ok" else ROBOT_REJECT if decision == "ng" else ROBOT_DELIVERY[:6]
        x, y, z = follow_points(seconds, delivery)
    y += PROCESS["robotGripDrop"]

    # Solve the two arm links in the radial plane. The wrist stays horizontal
    # so the jaws can pinch the edge of the board and keep the glue face up.
    base = PROCESS["robotBase"]
    bx, by, bz = base["position"]
    radius = math.hypot(x - bx, z - bz)
    yaw = -math.atan2(z - bz, x - bx) - base["yaw"]
    u = (radius - PROCESS["robotGripOffset"]) / base["scale"] - 0.2055
    v = (y - by) / base["scale"] - 0.29
    upper, lower = 0.27, math.hypot(0.302, 0.07)
    elbow = math.acos(clamp((u*u + v*v - upper*upper - lower*lower) / (2*upper*lower), -1, 1))
    shoulder = math.atan2(u, v) - math.atan2(lower * math.sin(elbow), upper + lower * math.cos(elbow))
    joint3 = elbow - math.atan2(0.302, 0.07)
    return [round(math.degrees(value), 5) for value in (
        yaw, shoulder, joint3, 0, -shoulder - joint3, 0,
    )]


def robot_tcp(joints):
    """Use the supplied IRB 120 GLB's joint pivots and simulated mounting pose."""
    yaw, q2, q3, _, q5, _ = map(math.radians, joints)
    x = (0.27 * math.sin(q2) + 0.07 * math.sin(q2 + q3)
         + 0.302 * math.cos(q2 + q3) + 0.2055 * math.cos(q2 + q3 + q5))
    y = (0.29 + 0.27 * math.cos(q2) + 0.07 * math.cos(q2 + q3)
         - 0.302 * math.sin(q2 + q3) - 0.2055 * math.sin(q2 + q3 + q5))
    base = PROCESS["robotBase"]
    bx, by, bz = base["position"]
    combined_yaw = base["yaw"] + yaw
    distance = x * base["scale"]
    return [round(v, 5) for v in (
        bx + distance * math.cos(combined_yaw),
        by + y * base["scale"],
        bz - distance * math.sin(combined_yaw),
    )]


def stage_index(seconds):
    return max(index for index, step in enumerate(STEPS) if seconds >= step["at"])


def gantry_pose(seconds):
    t, g = TIMELINE, GANTRY
    x = follow_points(seconds, (
        (0, (g["dropX"],)), (2.6, (g["pickX"],)),
        (t["gantryLift"], (g["pickX"],)), (t["gantryTraverse"], (g["dropX"],)),
    ))[0]
    y = follow_points(seconds, (
        (0, (g["raisedY"],)), (t["uvEnd"], (g["raisedY"],)),
        (t["gantryGrasp"] - 0.35, (g["pickY"],)), (t["gantryGrasp"], (g["pickY"],)),
        (t["gantryLift"], (g["raisedY"],)), (t["gantryTraverse"], (g["raisedY"],)),
        (t["gantryRelease"], (g["dropY"],)), (t["gantryRelease"] + 0.35, (g["dropY"],)),
        (t["gantryClear"], (g["raisedY"],)),
    ))[0]
    opening = follow_points(seconds, (
        (t["gantryGrasp"] - 0.35, (0.90,)), (t["gantryGrasp"], (0.12,)),
        (t["gantryRelease"], (0.12,)), (t["gantryRelease"] + 0.35, (0.90,)),
    ))[0]
    return round(x, 5), round(y, 5), round(opening, 3)


def frame(number, seconds):
    seconds = round(clamp(seconds, 0, DURATION), 3)
    result = inspection_result(number)
    index = stage_index(seconds) if result == "ok" else min(stage_index(seconds), INSPECTION_STAGE)
    identifier = cycle_id(number)
    phase = STEPS[index]["id"]
    joints = robot_angles(seconds, result)
    tcp = robot_tcp(joints)
    t = TIMELINE
    accepted = result == "ok"
    gantry_x, gantry_y, gantry_opening = gantry_pose(seconds) if accepted else (GANTRY["dropX"], GANTRY["raisedY"], .9)
    infeed_travel = math.dist(PART["infeed"], PART["infrared"]) * ease(progress(seconds, 0, t["infrared"]))
    belt_travel = (math.dist(PART["uvIn"], PART["uvDwell"]) * ease(progress(seconds, t["uvMove"], t["uvStop"]))
                   + math.dist(PART["uvDwell"], PART["gantryIn"]) * ease(progress(seconds, t["uvResume"], t["uvEnd"])))
    gripper = (
        (t["robotAtPick"], (0.90,)), (t["robotGrasp"], (PROCESS["robotClosedOpening"],)),
    )
    if result != "review":
        gripper += ((t["robotRelease"], (PROCESS["robotClosedOpening"],)), (t["robotOpen"], (0.90,)))
    robot_opening = follow_points(seconds, gripper)[0]
    captures = [shot for shot in camera_records(number) if shot["at"] <= seconds]
    verdict_ready = bool(captures and result != "review")

    return {
        "cycleId": identifier, "sequence": int(round(seconds * HZ)), "elapsed": seconds,
        "stage": phase, "stageIndex": index,
        "stageProgress": round(progress(seconds, STEPS[index]["at"],
                                        STEPS[index + 1]["at"] if index + 1 < len(STEPS) else DURATION), 4),
        "source": "simulation",
        "plc": {
            "step": index + 1, "captureSeq": len(captures),
            "io": {
                VISION_SIGNALS["ok"]: verdict_ready and accepted,
                VISION_SIGNALS["ng"]: verdict_ready and result == "ng",
                VISION_SIGNALS["done"]: verdict_ready,
                VISION_SIGNALS["internalDone"]: verdict_ready,
                VISION_SIGNALS["internalOk"]: verdict_ready and accepted,
            },
            "infrared": t["infrared"] <= seconds < t["robotGrasp"],
            "infeedTravel": round(infeed_travel, 5),
            "dispensing": t["dispenseStart"] <= seconds < t["dispenseEnd"],
            "uvLampOn": accepted and t["uvStop"] <= seconds < t["uvResume"],
            "beltTravel": round(belt_travel, 5) if accepted else 0,
            "gantryX": gantry_x, "gantryY": gantry_y, "gantryOpening": gantry_opening,
            "glueProgress": round(glue_progress(seconds), 6),
            "glueGap": result == "ng",
        },
        "abb": {
            "program": "PCB_Dispense", "joints": joints, "tcpM": tcp,
            "opening": round(robot_opening, 3),
        },
        "captures": captures,
    }


def summary(number):
    result = inspection_result(number)
    return {
        "cycleId": cycle_id(number), "duration": DURATION,
        "result": result, "captureCount": len(camera_records(number)),
        "destination": "finished" if result == "ok" else "reject" if result == "ng" else None,
    }


def cycle_details(number):
    captures = camera_records(number)
    steps = STEPS if inspection_result(number) == "ok" else STEPS[:INSPECTION_STAGE + 1]
    events = [
        {"at": step["at"], "label": step["label"], "type": "stage"}
        for step in steps
    ] + [
        {"at": shot["at"], "label": shot["reason"], "type": "capture",
         "captureSeq": shot["captureSeq"], "result": shot["result"]}
        for shot in captures
    ]
    return {
        **summary(number),
        "captures": captures, "events": sorted(events, key=lambda item: item["at"]),
        "frames": [frame(number, i / HZ) for i in range(round(DURATION * HZ) + 1)],
    }
