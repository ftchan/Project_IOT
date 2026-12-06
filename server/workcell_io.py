"""Mode and direction metadata from the workcell PLC point table."""

import json
from pathlib import Path

WORKCELL_IO = json.loads((Path(__file__).resolve().parents[1] / "shared/workcell-io.json").read_text(encoding="utf-8"))
POINTS = {point["address"]: point for point in WORKCELL_IO["points"]}
ROBOT_STATE_SIGNAL = WORKCELL_IO["robot"]["signal"]
ROBOT_GRIPPER = WORKCELL_IO["robot"]["gripper"]
ROBOT_STATES = {int(value): state for value, state in WORKCELL_IO["robot"]["states"].items()}
ROBOT_ENDS = {value: state["end"] for value, state in ROBOT_STATES.items() if "end" in state}


def robot_state_from_signals(signals):
    for signal in signals or ():
        if signal.type == "GO" and signal.name.strip().lower() == ROBOT_STATE_SIGNAL:
            return int(signal.value) if signal.value in ROBOT_STATES else None
    return None


def manual_debug_point(address):
    point = POINTS.get(address)
    return bool(point and point["direction"] == "read" and address != "I0.0")
