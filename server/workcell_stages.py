"""Observed workpiece stages from PLC points and the robot group output."""

from .workcell_io import ROBOT_STATES, WORKCELL_IO

order = {stage: index for index, stage in enumerate(("infeed", "dispense", "inspect", "cure", "gantry"))}
infeed_activity = ("Q8.6", "I2.2", "M4.7")
plc_stage_actions = {
    "infeed": infeed_activity,
    "dispense": ("Q12.4", "I1.3", "M4.3"),
    "inspect": ("Q1.5",),
    "cure": ("Q8.4", "Q8.7", "I3.6", "I1.7", "M4.4"),
    "gantry": ("Q1.7", "M4.1"),
}
binding_stages = {
    "infeed-belt": "infeed", "camera-light": "inspect", "uv-lamp": "cure",
    "uv-belt": "cure", "gantry-gripper": "gantry",
}


def stage_points(mode):
    points = plc_stage_actions.copy()
    for action, stage in binding_stages.items():
        points[stage] += tuple(WORKCELL_IO["bindings"][action].get(mode, ()))
    if mode == "auto":
        points["cure"] += ("M11.1",)
        points["gantry"] += ("M12.2",)
    if mode == "manual":
        points["gantry"] += ("V700.0", "V700.1", "V700.2", "V800.0", "V800.1", "V800.2")
    return points


def high(io, *addresses):
    return any(io.get(address) for address in addresses)


def infer_stage(plc, robot, current=None, previous_plc=None, previous_robot=None, reported=None,
                *, mode="auto", robot_state=None):
    robot_stage = ROBOT_STATES.get(robot_state, {}).get("stage")
    if robot_stage:
        return robot_stage
    actions = stage_points(mode)
    previous_plc, previous_robot = previous_plc or {}, previous_robot or {}

    def edge(io, previous, *addresses):
        return any(io.get(address) and not previous.get(address) for address in addresses)

    def can_enter(stage):
        return current is None or order[stage] >= order[current]

    # Prefer new actions to held PLC flags. The reported stage remains useful for
    # installations that send a stage but expose only part of the point table.
    if can_enter("gantry") and edge(plc, previous_plc, *actions["gantry"]):
        return "gantry"
    if can_enter("cure") and (edge(robot, previous_robot, "DO10_5") or edge(plc, previous_plc, *actions["cure"])):
        return "cure"
    if can_enter("inspect") and edge(plc, previous_plc, *actions["inspect"]):
        return "inspect"
    if (can_enter("dispense") and edge(robot, previous_robot, "DO10_3")) or (
        current in (None, "infeed") and (
            edge(plc, previous_plc, "I1.3", "M4.3") or edge(robot, previous_robot, "DO10_4")
        )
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
    if high(robot, "DO10_3", "DO10_4") or high(plc, "I1.3", "M4.3"):
        return "dispense"
    return reported or "infeed"
