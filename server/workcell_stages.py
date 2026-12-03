"""Observed workpiece stages from read-only PLC and robot signals."""

order = {stage: index for index, stage in enumerate(("infeed", "dispense", "inspect", "cure", "gantry"))}


def high(io, *addresses):
    return any(io.get(address) for address in addresses)


def infer_stage(plc, robot, current=None, previous_plc=None, previous_robot=None, reported=None):
    previous_plc, previous_robot = previous_plc or {}, previous_robot or {}

    def edge(io, previous, *addresses):
        return any(io.get(address) and not previous.get(address) for address in addresses)

    def can_enter(stage):
        return current is None or order[stage] >= order[current]

    # Prefer new actions to held PLC flags. The reported stage remains useful for
    # installations that send a stage but expose only part of the point table.
    if (can_enter("gantry") and edge(plc, previous_plc, "M12.2")) or (
        current in ("cure", "gantry") and high(plc, "I1.7", "M4.4") and
        high(plc, "I2.0", "M4.1", "Q1.7", "M10.3")
    ):
        return "gantry"
    if can_enter("cure") and (edge(plc, previous_plc, "I3.6") or edge(robot, previous_robot, "DO10_5")):
        return "cure"
    if can_enter("inspect") and edge(plc, previous_plc, "M10.7", "Q1.5"):
        return "inspect"
    if (can_enter("dispense") and edge(robot, previous_robot, "DO10_3")) or (
        current in (None, "infeed") and (
            edge(plc, previous_plc, "I1.3", "M4.3") or edge(robot, previous_robot, "DO10_4")
        )
    ):
        return "dispense"
    if (current == "inspect" and plc.get("M10.4") and plc.get("M10.5") and not plc.get("M10.6") and
            edge(plc, previous_plc, "Q8.4", "Q8.7", "M12.0", "M12.1")):
        return "cure"
    if reported in order and reported != "infeed" and can_enter(reported):
        return reported
    if current:
        return current
    if high(plc, "M12.2") or (high(plc, "I1.7", "M4.4") and high(plc, "I2.0", "M4.1")):
        return "gantry"
    if high(plc, "I3.6", "Q8.4", "Q8.7", "M12.0", "M12.1"):
        return "cure"
    if high(plc, "M10.7", "Q1.5"):
        return "inspect"
    if high(robot, "DO10_3", "DO10_4") or high(plc, "I1.3", "M4.3"):
        return "dispense"
    return reported or "infeed"
