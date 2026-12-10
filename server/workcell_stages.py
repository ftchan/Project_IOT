"""Observed workpiece stages from PLC points and the robot group output."""

from .workcell_io import ROBOT_GRIPPER, ROBOT_STATES

order = {stage: index for index, stage in enumerate(("infeed", "dispense", "inspect", "cure", "gantry"))}
plc_stage_actions = {
    "infeed": ("Q8.6", "M4.7"),
    "dispense": (),
    "inspect": ("M10.7",),
    "cure": ("I3.6", "Q8.4", "Q8.7"),
    "gantry": ("Q1.7",),
}


def high(io, *addresses):
    return any(io.get(address) for address in addresses)


def infer_stage(plc, robot, current=None, previous_plc=None, previous_robot=None, reported=None,
                *, mode="auto", robot_state=None):
    robot_stage = ROBOT_STATES.get(robot_state, {}).get("stage")
    if robot_stage:
        return robot_stage
    actions = plc_stage_actions
    previous_plc, previous_robot = previous_plc or {}, previous_robot or {}

    def edge(io, previous, *addresses):
        return any(io.get(address) and not previous.get(address) for address in addresses)

    def can_enter(stage):
        return current is None or order[stage] >= order[current]

    # Prefer new actions to held PLC flags. The reported stage remains useful for
    # installations that send a stage but expose only part of the point table.
    if can_enter("gantry") and edge(plc, previous_plc, *actions["gantry"]):
        return "gantry"
    if can_enter("cure") and edge(plc, previous_plc, *actions["cure"]):
        return "cure"
    if can_enter("inspect") and edge(plc, previous_plc, *actions["inspect"]):
        return "inspect"
    gripper_address = ROBOT_GRIPPER["address"]
    closed_level = ROBOT_GRIPPER["closedLevel"]
    gripper_closed = robot.get(gripper_address) == closed_level
    if (can_enter("dispense") and edge(robot, previous_robot, "DO10_3")) or (
        current in (None, "infeed") and gripper_closed and previous_robot.get(gripper_address) != closed_level
    ):
        return "dispense"
    if reported in order and reported != "infeed" and can_enter(reported):
        return reported
    if current:
        return current
    if high(plc, *actions["gantry"]):
        return "gantry"
    if high(plc, *actions["cure"]):
        return "cure"
    if high(plc, *actions["inspect"]):
        return "inspect"
    if high(robot, "DO10_3") or gripper_closed:
        return "dispense"
    return reported or "infeed"
