from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from pydantic import ValidationError

from server.operation import (
    AbbObservation, BlueprintProgramModel, BlueprintRunRequest, BlueprintSaveRequest,
    BlueprintStepModel, ConveyorDirectionRequest, IoOverride, IoPoint, PlanRequest, PROCESS,
    PlcObservation, Workcell, start_signal, stop_active_level, stop_signal,
)

emergency_on = PROCESS["emergencyStopActiveLevel"]
emergency_off = 1 - emergency_on
stop_off = 1 - stop_active_level
uv_placement = PROCESS["uvPlacementSignal"]


class RealOperationTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.mode_file = Path(temporary.name) / "workcell-mode.json"
        clock = patch("server.operation.time.monotonic", return_value=100.0)
        self.now = clock.start()
        self.addCleanup(clock.stop)
        self.cell = Workcell(self.mode_file)
        self.plan = PlanRequest(plan=[{"stage": "infeed", "input": "I00.0", "output": "Q0.0"}])
        self.plc = PlcObservation(io={"I0.0": emergency_off, "Q0.0": 1}, running=True,
                                  stage="infeed", cycleId="LIVE-101", elapsed=4)
        self.abb = AbbObservation(running=True, joints=[12, 0, 0, 0, 0, 0], tcpM=[0.1, 0.8, 0.3],
                                  opMode="AUTO")

    def start_live(self):
        self.cell.observe("abb", self.abb)
        self.cell.observe("plc", self.plc.model_copy(update={"io": {**self.plc.io, start_signal: False}}))
        self.cell.observe("plc", self.plc.model_copy(update={"io": {**self.plc.io, start_signal: True}}))

    def robot_state(self, state):
        self.cell.observe("abb", self.abb.model_copy(update={"goShuchu": state}))
        return self.cell.status()

    def test_starts_live_and_accepts_legacy_settings(self):
        self.assertEqual(self.cell.snapshot()["source"], "live")
        self.assertFalse(self.cell.status()["ioDebugEnabled"])
        self.assertIsNone(self.cell.snapshot()["frame"])
        self.mode_file.write_text('{"mode":"simulation","plan":[{"stage":"infeed","input":"I00.0","output":"Q0.0"}]}')
        restored = Workcell(self.mode_file)
        self.assertEqual(restored.status()["mode"], "live")
        self.assertTrue(restored.status()["planValid"])
        self.assertIsNone(restored.snapshot()["frame"])
        with self.assertRaises(ValidationError):
            PlanRequest(mode="simulation")

    def test_real_frame_requires_fresh_device_samples_and_mapped_io(self):
        self.cell.apply_plan(self.plan)
        self.cell.observe("plc", self.plc)
        waiting = self.cell.snapshot()
        self.assertIsNone(waiting["frame"])
        self.assertEqual(waiting["plcIO"], {"I0.0": emergency_off, "Q0.0": 1})
        self.start_live()
        running = self.cell.snapshot()
        self.assertEqual(running["operation"], "running")
        self.assertEqual(running["frame"]["cycleId"], "LIVE-101")
        self.assertEqual(running["frame"]["abb"]["joints"][0], 12)
        self.assertIsNone(running["statistics"])

        self.now.return_value += 3
        self.cell.observe("plc", self.plc)
        stale = self.cell.snapshot()
        self.assertEqual(stale["workcell"]["abb"], "stale")
        self.assertIsNone(stale["frame"])
        self.cell.observe("abb", self.abb.model_copy(update={"running": False}))
        self.assertTrue(self.cell.status()["liveReady"])
        self.assertEqual(self.cell.snapshot()["operation"], "idle")

        self.cell.observe("plc", self.plc.model_copy(update={"io": {"I0.0": False}}))
        self.assertEqual(self.cell.status()["missingPoints"], ["Q0.0"])
        self.assertIsNone(self.cell.snapshot()["frame"])

    def test_manual_plc_edges_drive_work_without_the_automatic_run_flag(self):
        levels = {"M0.0": 1, "M0.2": 0, start_signal: 0, stop_signal: stop_off, "I0.0": emergency_off,
                  "Q8.6": 1, "M4.7": 0, "I1.3": 0, "Q1.5": 0, "I3.6": 0, "Q2.6": 0}

        def plc(**changes):
            levels.update(changes)
            self.now.return_value += .1
            self.cell.observe("plc", PlcObservation(io=levels, running=False))
            return self.cell.snapshot()

        self.cell.observe("abb", self.abb)
        self.assertIsNone(plc()["frame"])
        self.assertIsNone(plc(**{"Q2.6": 1})["frame"])
        self.assertIsNone(plc(**{"Q8.6": 0})["frame"])
        feed = plc(**{"Q8.6": 1})
        self.assertEqual(feed["workcell"]["liveMode"], "manual")
        self.assertEqual(feed["frame"]["stage"], "infeed")
        self.assertEqual(feed["plcIO"]["M0.2"], 0)
        self.assertEqual(feed["frame"]["abb"]["joints"][0], 12)
        cycle = feed["frame"]["cycleId"]
        run = self.cell.live_access()["productionRun"]
        self.assertIsNotNone(run)
        self.assertEqual(plc(**{"Q8.6": 0, "M4.7": 1})["frame"]["cycleId"], cycle)
        self.assertEqual(plc(**{"I1.3": 1})["frame"]["stage"], "dispense")

        inspection = plc(**{"Q1.5": 1})
        self.assertEqual(inspection["frame"]["stage"], "inspect")
        self.assertEqual(self.cell.capture_context()["cycleId"], cycle)
        self.assertIsNone(inspection["liveCaptureId"])
        self.robot_state(4)
        trigger = self.cell.snapshot()["liveCaptureId"]
        self.assertIsNotNone(trigger)
        self.assertEqual(plc(**{"Q1.5": 0})["liveCaptureId"], trigger)
        self.assertEqual(plc(**{"Q1.5": 1})["liveCaptureId"], trigger)
        self.assertEqual(self.cell.live_access()["productionRun"], run)

        ended = plc(**{stop_signal: stop_active_level, "I3.6": 1})
        self.assertEqual(ended["operation"], "idle")
        self.assertEqual(ended["workcell"]["liveEnd"]["status"], "stopped")
        self.assertEqual(ended["workcell"]["liveEnd"]["cycleId"], cycle)
        self.assertIsNone(ended["frame"])
        self.assertIsNone(ended["liveCaptureId"])
        self.assertIsNone(self.cell.live_access()["productionRun"])
        self.assertIsNone(plc(**{stop_signal: stop_off})["frame"])
        self.assertIsNone(plc(**{"Q8.6": 0})["frame"])
        restarted = plc(**{"Q8.6": 1})
        self.assertEqual(restarted["frame"]["stage"], "infeed")
        self.assertNotEqual(restarted["frame"]["cycleId"], cycle)
        self.assertNotEqual(self.cell.live_access()["productionRun"], run)

    def test_manual_mode_tracks_plc_only_and_keeps_the_run_through_board_rollover(self):
        levels = {"M0.0": 1, "Q8.6": 0, "Q1.5": 0, "Q8.4": 0, "M4.1": 0, "M4.0": 1}

        def plc(**changes):
            levels.update(changes)
            self.now.return_value += .1
            self.cell.observe("plc", PlcObservation(io=levels, running=False))
            return self.cell.status()

        plc()
        self.assertEqual(plc(**{"Q8.6": 1})["liveStage"], "infeed")
        self.assertEqual(plc(**{"Q8.6": 0, "Q1.5": 1})["liveStage"], "inspect")
        cycle = self.cell.capture_context()["cycleId"]
        run = self.cell.live_access()["productionRun"]
        self.assertIsNotNone(cycle)
        self.assertIsNotNone(run)
        self.assertIsNone(self.cell.snapshot()["frame"])
        self.assertEqual(plc(**{"Q1.5": 0, "Q8.4": 1})["liveStage"], "cure")
        self.assertEqual(plc(**{"M4.1": 1, "M4.0": 0})["liveStage"], "gantry")
        self.assertTrue(plc(**{"M4.1": 0, "M4.0": 1})["liveRunning"])
        self.assertEqual(plc(**{"Q8.6": 1})["liveCycleId"], cycle)
        plc(**{"Q8.6": 0})
        self.robot_state(3)
        self.assertEqual(self.robot_state(5)["liveEnd"]["status"], "ok")
        second = plc(**{"Q8.6": 1})
        self.assertEqual(second["liveStage"], "infeed")
        self.assertNotEqual(second["liveCycleId"], cycle)
        self.assertEqual(self.cell.live_access()["productionRun"], run)

    def test_group_output_finishes_manual_boards_and_waits_for_new_material(self):
        levels = {"M0.0": 1, "M2.2": 0, "M2.5": 0, "Q8.4": 0, "M4.1": 0, uv_placement: 0}

        def plc(**changes):
            levels.update(changes)
            self.now.return_value += .1
            self.cell.observe("plc", PlcObservation(io=levels, running=False))
            return self.cell.status()

        self.robot_state(1)
        plc()
        first = plc(**{"M2.2": 1})["liveCycleId"]
        run = self.cell.live_access()["productionRun"]
        self.assertEqual(self.robot_state(2)["liveStage"], "dispense")
        self.assertEqual(self.robot_state(3)["liveStage"], "dispense")
        self.assertEqual(self.robot_state(4)["liveStage"], "inspect")
        self.assertTrue(plc(**{"M2.2": 0, "M2.5": 1, uv_placement: 1})["liveRunning"])
        ended = self.robot_state(5)
        self.assertFalse(ended["liveRunning"])
        self.assertEqual(ended["liveEnd"]["status"], "ok")
        self.assertEqual(ended["liveEnd"]["cycleId"], first)
        self.assertIsNone(self.cell.capture_context()["triggerId"])
        self.assertEqual(self.cell.live_access()["productionRun"], run)

        # Downstream feedback and a held completion level cannot open or complete the next board.
        self.assertFalse(plc(**{"M2.5": 0, "Q8.4": 1, "M4.1": 1})["liveRunning"])
        second = plc(**{"M2.2": 1})
        self.assertEqual(second["liveStage"], "infeed")
        self.assertNotEqual(second["liveCycleId"], first)
        self.assertIsNone(second["liveEnd"])
        self.assertTrue(self.robot_state(5)["liveRunning"])
        self.robot_state(4)
        self.assertEqual(self.robot_state(6)["liveEnd"]["status"], "ng")

    def test_group_output_finishes_the_automatic_board_with_plc_still_running(self):
        self.start_live()
        self.robot_state(4)
        plc = self.plc.model_copy(update={"io": {start_signal: 0, uv_placement: 1}})
        self.cell.observe("plc", plc)
        self.assertTrue(self.cell.status()["liveRunning"])
        self.robot_state(6)
        ended = self.cell.snapshot()
        self.assertEqual(ended["workcell"]["liveEnd"]["status"], "ng")
        self.assertIsNone(ended["frame"])
        self.cell.observe("plc", plc.model_copy(update={"stage": "cure"}))
        self.assertIsNone(self.cell.snapshot()["frame"])
        self.cell.observe("plc", plc.model_copy(update={"cycleId": "LIVE-102", "stage": "infeed", "elapsed": 0}))
        self.assertEqual(self.cell.snapshot()["frame"]["cycleId"], "LIVE-102")
        self.robot_state(4)
        self.cell.observe("plc", plc.model_copy(update={"io": {stop_signal: stop_active_level}}))
        self.assertEqual(self.robot_state(5)["liveEnd"]["status"], "stopped")

    def test_manual_debug_cannot_change_telemetry_or_write_vision_bits(self):
        plc = PlcObservation(io={"M0.0": 1, "M2.0": 0}, registers={"VD602": 0.5}, running=False)
        self.cell.observe("plc", plc)
        self.cell.set_manual_io_override("M2.0", True)
        self.cell.set_manual_io_override("VD602", 125.0)
        snapshot = self.cell.snapshot()
        self.assertEqual(snapshot["plcIO"]["M2.0"], 0)
        self.assertEqual(snapshot["workcell"]["manualIoOverrides"], {"M2.0": True, "VD602": 125.0})
        self.assertFalse(snapshot["workcell"]["liveRunning"])
        with self.assertRaises(KeyError):
            self.cell.set_manual_io_override("M10.5", True)
        self.cell.observe("plc", plc.model_copy(update={"io": {"M0.0": 0, "M0.1": 1}}))
        self.assertEqual(self.cell.status()["manualIoOverrides"], {})

    def test_continuous_plc_run_never_reuses_a_board_id(self):
        self.start_live()
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"I2.2": 0}}))
        boards = set()
        for result in (5, 6, 5):
            self.robot_state(2)
            board = self.cell.status()["liveCycleId"]
            self.assertIsNotNone(board)
            self.assertNotIn(board, boards)
            boards.add(board)
            self.assertEqual(self.robot_state(result)["liveEnd"]["cycleId"], board)
            self.cell.observe("plc", self.plc.model_copy(update={"io": {"I2.2": 1}}))
            self.cell.observe("plc", self.plc.model_copy(update={"io": {"I2.2": 0}}))

    def test_switching_to_auto_requires_a_new_start_edge_and_stop_wins(self):
        def plc(start, running=True, stop=False):
            self.cell.observe("plc", self.plc.model_copy(update={
                "io": {**self.plc.io, start_signal: start, stop_signal: stop_active_level if stop else stop_off},
                "running": running,
            }))

        self.cell.observe("abb", self.abb.model_copy(update={"opMode": "MANR"}))
        plc(False)
        plc(True)
        manual = self.cell.snapshot()
        self.assertEqual(manual["workcell"]["robotMode"], "manual")
        self.assertEqual(manual["abbLive"]["joints"][0], 12)
        self.assertEqual(manual["workcell"]["liveStage"], "infeed")
        self.assertTrue(manual["workcell"]["liveRunning"])

        self.cell.observe("abb", self.abb)
        plc(True)
        self.assertFalse(self.cell.status()["liveStartLatched"])
        plc(False, running=False)
        plc(True, running=False)
        self.assertTrue(self.cell.status()["liveStartLatched"])
        self.assertFalse(self.cell.status()["liveRunning"])
        plc(False)
        self.assertTrue(self.cell.status()["liveRunning"])

        self.cell.observe("abb", self.abb.model_copy(update={"opMode": "MANF"}))
        self.assertFalse(self.cell.status()["liveRunning"])
        self.cell.observe("abb", self.abb)
        plc(False)
        self.assertFalse(self.cell.status()["liveStartLatched"])
        plc(True)
        self.assertTrue(self.cell.status()["liveRunning"])
        plc(True, stop=True)
        self.assertFalse(self.cell.status()["liveRunning"])
        plc(True)
        self.assertFalse(self.cell.status()["liveRunning"])
        plc(False)
        plc(True)
        self.assertTrue(self.cell.status()["liveRunning"])
        plc(True, running=False)
        plc(True)
        self.assertTrue(self.cell.status()["liveRunning"])

    def test_persisted_settings_remember_mapping_and_wait_after_restart(self):
        self.cell.apply_plan(self.plan)
        self.cell.observe("plc", self.plc)
        self.cell.observe("abb", self.abb)
        restored = Workcell(self.mode_file)
        self.assertEqual(restored.status()["mode"], "live")
        self.assertTrue(restored.status()["planValid"])
        self.assertIsNone(restored.snapshot()["frame"])
        self.assertTrue(restored.apply_plan(PlanRequest())["planValid"])
        self.assertFalse(restored.apply_plan(PlanRequest(plan=[]))["planValid"])

    def test_unlinked_stage_and_invalid_observation(self):
        self.cell.apply_plan(self.plan)
        self.cell.observe("abb", self.abb)
        self.cell.observe("plc", self.plc.model_copy(update={"stage": "dispense"}))
        self.assertEqual(self.cell.status()["unlinkedStage"], "dispense")
        self.assertIsNone(self.cell.snapshot()["frame"])
        with self.assertRaises(ValidationError):
            PlcObservation(io={"I0.0": "1"}, running=False)
        with self.assertRaises(ValidationError):
            AbbObservation(running=True, joints=[0] * 5, tcpM=[0, 0, 0])

    def test_debug_points_use_only_manual_values_without_a_workcell_frame(self):
        self.cell.add_io_point(IoPoint(address="Q00.0", action="uv-lamp"))
        self.cell.add_io_point(IoPoint(address="Q00.0", action="uv-lamp"), "blueprint")
        initial_access = self.cell.live_access_token()
        self.cell.observe("plc", self.plc, access=initial_access)
        with self.assertRaises(ValueError):
            self.cell.set_io_override("Q0.0", True)
        self.cell.set_io_debug(True)
        self.cell.set_io_override("Q0.0", True)
        waiting = self.cell.snapshot()
        self.assertIsNone(waiting["frame"])
        self.assertIsNone(waiting["plcIO"])
        debug_point = lambda status: next(point for point in status["ioPoints"] if point["address"] == "Q0.0")
        self.assertEqual(debug_point(waiting["workcell"]), {
            "address": "Q0.0", "action": "uv-lamp", "active": True, "plcValue": None, "override": True,
        })

        self.assertIsNone(self.cell.live_access_token())
        self.assertFalse(self.cell.observe("plc", self.plc, access=initial_access))
        self.cell.set_io_debug(True)
        self.assertTrue(debug_point(self.cell.status())["active"])
        self.cell.set_io_override("Q0.0", False)
        forced_off = self.cell.snapshot()
        self.assertIsNone(forced_off["frame"])
        self.assertIsNone(forced_off["plcIO"])
        self.assertFalse(debug_point(forced_off["workcell"])["active"])
        self.cell.set_io_debug(False)
        self.assertFalse(self.cell.observe("plc", self.plc, access=initial_access))
        self.assertTrue(self.cell.observe("plc", self.plc, access=self.cell.live_access_token()))
        self.assertTrue(debug_point(self.cell.status())["active"])
        self.cell.set_io_debug(True)
        self.assertFalse(debug_point(self.cell.status())["active"])
        self.assertIsNone(debug_point(self.cell.status())["override"])
        self.cell.set_io_debug(False)
        self.now.return_value += 3
        expired = debug_point(self.cell.status())
        self.assertIsNone(expired["plcValue"])
        self.assertFalse(expired["active"])

    def test_live_io_preserves_raw_conveyor_outputs_before_automatic_start(self):
        self.cell.apply_plan(PlanRequest(plan=[{"stage": "infeed", "input": "M4.7", "output": "Q8.6"}]))
        self.cell.add_io_point(IoPoint(address="Q8.6", action="infeed-belt"))
        self.cell.add_io_point(IoPoint(address="Q8.7", action="uv-belt"))
        for motor, infeed_arrived, uv_arrived in (
            (1, 0, 0), (1, 1, 0), (1, 0, 1), (1, 1, 1), (0, 0, 0),
        ):
            with self.subTest(motor=motor, infeed_arrived=infeed_arrived, uv_arrived=uv_arrived):
                io = {"Q8.6": motor, "Q8.7": 1, "M4.7": infeed_arrived, "M4.4": uv_arrived}
                self.cell.observe("plc", PlcObservation(io=io, running=False))
                snapshot = self.cell.snapshot()
                status = snapshot["workcell"]
                self.assertTrue(status["planValid"])
                self.assertEqual(status["missingPoints"], [])
                self.assertEqual(snapshot["plcIO"], io)
                points = {point["action"]: point for point in status["ioPoints"]}
                self.assertFalse(status["liveRunning"])
                self.assertEqual(points["infeed-belt"]["active"], bool(motor))
                self.assertEqual(points["infeed-belt"]["plcValue"], bool(motor))
                self.assertTrue(points["uv-belt"]["active"])

    def test_debug_skips_live_point_validation_and_restores_it_when_disabled(self):
        self.cell.apply_plan(self.plan)
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"I0.0": False}, "stage": "dispense"}))
        self.cell.observe("abb", self.abb)
        normal = self.cell.snapshot()
        self.assertIsNone(normal["frame"])
        self.assertEqual(normal["workcell"]["missingPoints"], ["Q0.0"])
        self.assertEqual(normal["workcell"]["unlinkedStage"], "dispense")

        self.cell.set_io_debug(True)
        debug = self.cell.snapshot()
        self.assertTrue(debug["workcell"]["ioDebugEnabled"])
        self.assertIsNone(debug["frame"])
        self.assertIsNone(debug["workcell"]["planValid"])
        self.assertEqual(debug["workcell"]["missingPoints"], [])
        self.assertIsNone(debug["workcell"]["unlinkedStage"])
        self.cell.apply_plan(PlanRequest(plan=[]))
        self.assertIsNone(self.cell.snapshot()["frame"])

        self.cell.apply_plan(self.plan)
        self.cell.set_io_debug(False)
        restored = self.cell.snapshot()
        self.assertIsNone(restored["frame"])
        self.assertEqual(restored["workcell"]["plc"], "waiting")
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"I0.0": False}, "stage": "dispense"}))
        restored = self.cell.snapshot()
        self.assertEqual(restored["workcell"]["missingPoints"], ["Q0.0"])
        self.assertEqual(restored["workcell"]["unlinkedStage"], "dispense")

    def test_point_configuration_persists_without_retaining_manual_overrides(self):
        point = IoPoint(address="Q0.1", action="infeed-belt")
        self.cell.add_io_point(point)
        self.cell.add_io_point(point, "blueprint")
        self.cell.add_io_point(point)
        with self.assertRaises(ValueError):
            self.cell.add_io_point(IoPoint(address="Q00.1", action="uv-lamp"))
        with self.assertRaises(ValueError):
            self.cell.add_io_point(IoPoint(address="I0.1", action="infeed-belt"))
        self.cell.set_io_debug(True)
        self.cell.set_io_override("Q0.1", True)
        self.cell.apply_plan(self.plan)
        restored = Workcell(self.mode_file)
        self.assertTrue(restored.status()["ioDebugEnabled"])
        self.assertIsNone(restored.live_access_token())
        self.assertEqual(len(restored.status()["liveIoPoints"]), 1)
        self.assertTrue(all(point["override"] is None for point in restored.status()["ioPoints"]))

        self.cell.remove_io_point("Q0.1")
        self.cell.remove_io_point("Q0.1", "blueprint")
        with self.assertRaises(KeyError):
            self.cell.set_io_override("Q0.1", False)
        self.cell.add_io_point(point)
        self.assertIsNone(self.cell.status()["ioPoints"][0]["override"])
        with self.assertRaises(ValidationError):
            IoPoint(address="V0.1", action="infeed-belt")
        with self.assertRaises(ValidationError):
            IoPoint(address="Q0.8", action="infeed-belt")
        with self.assertRaises(ValidationError):
            IoPoint(address="Q0.1", action="unknown")
        with self.assertRaises(ValidationError):
            IoOverride(value=1)

    def test_conveyor_directions_persist_and_validate(self):
        self.assertEqual(self.cell.status()["conveyorDirections"], {"infeed": "forward", "uv": "forward"})
        updated = self.cell.set_conveyor_directions(ConveyorDirectionRequest(infeed="reverse"))
        self.assertEqual(updated["conveyorDirections"], {"infeed": "reverse", "uv": "forward"})
        both = self.cell.set_conveyor_directions(ConveyorDirectionRequest(uv="reverse"))
        self.assertEqual(both["conveyorDirections"], {"infeed": "reverse", "uv": "reverse"})
        restored = Workcell(self.mode_file)
        self.assertEqual(restored.status()["conveyorDirections"], {"infeed": "reverse", "uv": "reverse"})
        with self.assertRaises(ValidationError):
            ConveyorDirectionRequest(infeed="left")

    def test_blueprint_save_and_run_lifecycle(self):
        with self.assertRaises(ValueError):
            self.cell.control_blueprint_run(BlueprintRunRequest(action="start"))

        program = BlueprintProgramModel(
            loop=False,
            steps=[
                BlueprintStepModel(id="s-1", kind="infeed_to_infrared", label="普通带进料", stage="infeed", duration=3.0),
                BlueprintStepModel(id="s-2", kind="abb_pick_and_dispense", label="涂胶", stage="dispense", duration=5.0),
            ],
            workspace={"blocks": {"languageVersion": 0, "blocks": []}},
            updatedAt=123456,
        )
        saved = self.cell.save_blueprint(BlueprintSaveRequest(
            blueprint=program,
            plan=[{"stage": "infeed", "input": "I2.2", "output": "Q8.6"}],
        ))
        self.assertEqual(saved["blueprint"]["steps"][0]["kind"], "infeed_to_infrared")
        self.assertEqual(saved["blueprintRun"]["state"], "idle")

        restored = Workcell(self.mode_file)
        self.assertEqual(len(restored.status()["blueprint"]["steps"]), 2)

        # Cannot run simulated blueprint while IO debug is disabled.
        with self.assertRaises(ValueError):
            self.cell.control_blueprint_run(BlueprintRunRequest(action="start"))

        self.cell.set_io_debug(True)
        self.assertEqual(self.cell.status()["blueprintRun"]["totalDuration"], 8.0)
        self.cell.set_io_override(start_signal, True)
        started = self.cell.control_blueprint_run(BlueprintRunRequest(action="start"))
        self.assertEqual(started["blueprintRun"]["state"], "waiting")
        self.now.return_value = 102.0
        self.cell.set_io_override(start_signal, True)
        self.assertEqual(self.cell.status()["blueprintRun"]["elapsed"], 0.0)
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "waiting")
        self.cell.set_io_override(start_signal, False)
        self.cell.set_io_override(start_signal, True)
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "running")
        self.now.return_value = 105.5
        paused = self.cell.control_blueprint_run(BlueprintRunRequest(action="pause"))
        self.assertEqual(paused["blueprintRun"]["state"], "paused")
        self.assertAlmostEqual(paused["blueprintRun"]["elapsed"], 3.5, places=2)

        self.now.return_value = 109.0
        resumed = self.cell.control_blueprint_run(BlueprintRunRequest(action="resume"))
        self.assertEqual(resumed["blueprintRun"]["state"], "running")
        self.now.return_value = 120.0
        done = self.cell.status()
        self.assertEqual(done["blueprintRun"]["state"], "completed")
        self.assertAlmostEqual(done["blueprintRun"]["elapsed"], 8.0, places=2)

        # Turning IO debug off must immediately stop any running blueprint.
        self.cell.control_blueprint_run(BlueprintRunRequest(action="start"))
        self.assertEqual(self.cell.pulse_simulated_start()["blueprintRun"]["state"], "running")
        self.cell.set_io_debug(False)
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "idle")
        self.assertEqual(self.cell.status()["blueprintRun"]["elapsed"], 0.0)

    def test_plc_and_robot_io_are_validated_and_exposed_separately(self):
        # PLC observation only accepts PLC I/Q/M/V addresses, never robot DI/DO.
        with self.assertRaises(ValidationError):
            PlcObservation(io={"DO10_3": 1}, running=False)
        with self.assertRaises(ValidationError):
            PlcObservation(io={"DI10_4": 1}, running=False)

        # ABB observation only accepts robot DI/DO addresses, never PLC I/Q/M/V.
        with self.assertRaises(ValidationError):
            AbbObservation(running=False, joints=[0] * 6, tcpM=[0, 0, 0], io={"Q8.6": 1})

        plc_obs = PlcObservation(io={"Q8.6": 1, "I2.2": 0, "M0.1": 1}, running=False)
        abb_obs = AbbObservation(
            running=True,
            joints=[0, 10, -10, 0, 0, 0],
            tcpM=[0.1, 0.8, 0.3],
            io={"DI10_6": 1, "DO10_3": 1, "DO10_4": 1},
        )
        self.cell.observe("plc", plc_obs)
        self.cell.observe("abb", abb_obs)
        snap = self.cell.snapshot()
        self.assertEqual(snap["plcIO"], {"Q8.6": 1, "I2.2": 0, "M0.1": 1})
        self.assertEqual(snap["robotIO"], {"DI10_6": 1, "DO10_3": 1, "DO10_4": 1})

    def test_plc_signals_drive_blueprint_when_io_debug_is_off(self):
        program = BlueprintProgramModel(
            loop=False,
            steps=[
                BlueprintStepModel(
                    id="s-1", kind="infeed_to_infrared", label="普通传送带进料",
                    stage="infeed", duration=2.0, outputAddress="Q8.6", inputAddress="M4.7",
                ),
                BlueprintStepModel(
                    id="s-2", kind="abb_pick_and_dispense", label="ABB 抓板涂胶",
                    stage="dispense", duration=3.0, outputAddress="DO10_3",
                ),
                BlueprintStepModel(
                    id="s-3", kind="robot_wait_di", label="等待机器人 DI10_14 = 1",
                    duration=0.5, active=True, address="DI10_14",
                ),
            ],
        )
        self.cell.settings = self.cell.settings.model_copy(update={"liveBlueprint": program})

        def observe(io):
            plc = self.plc.model_copy(update={"io": {"I0.0": emergency_off, **io}})
            self.cell.observe("plc", plc)

        robot = self.abb.model_copy(update={"io": {"DO10_3": 0, "DI10_14": 0}})
        # Offline PLC & ABB stays idle and never runs on its own.
        idle = self.cell.status()["blueprintRun"]
        self.assertEqual(idle["mode"], "plc")
        self.assertEqual(idle["state"], "idle")

        self.cell.observe("abb", robot)
        observe({start_signal: 0, "Q8.6": 1})
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "idle")
        observe({start_signal: 1, "Q8.6": 1})
        run0 = self.cell.status()["blueprintRun"]
        self.assertEqual(run0["state"], "running")
        self.assertEqual(run0["stepIndex"], 0)
        self.assertEqual(run0["triggeredBy"], "PLC Q8.6 = 1")

        # UV arrival interlocks the belt. The ordinary infeed step still needs its own sensor.
        self.now.return_value = 102.2
        observe({"Q8.6": 1, "I2.2": 0, "M4.4": 1, "M4.7": 0})
        waiting_ir = self.cell.status()["blueprintRun"]
        self.assertEqual(waiting_ir["state"], "running")
        self.assertEqual(waiting_ir["stepIndex"], 0)
        self.assertEqual(waiting_ir["waitingFor"], "等待 PLC I2.2 = 1")

        # Ordinary infeed arrival completes step 0 and waits for robot DO10_3 = 1.
        observe({"Q8.6": 0, "I2.2": 1})
        wait1 = self.cell.status()["blueprintRun"]
        self.assertEqual(wait1["state"], "waiting")
        self.assertEqual(wait1["stepIndex"], 1)
        self.assertEqual(wait1["waitingFor"], "等待 机器人 DO10_3 = 1")

        # Robot dispenses DO10_3=1 via AbbObservation -> step 1 starts.
        self.cell.observe("abb", robot.model_copy(update={"io": {"DO10_3": 1, "DI10_14": 0}}))
        run1 = self.cell.status()["blueprintRun"]
        self.assertEqual(run1["state"], "running")
        self.assertEqual(run1["stepIndex"], 1)
        self.assertEqual(run1["triggeredBy"], "机器人 DO10_3 = 1")

        # The emergency stop input pauses the real blueprint immediately.
        self.now.return_value = 103.2
        observe({"Q8.6": 0, "I2.2": 0, "I0.0": emergency_on})
        paused = self.cell.status()["blueprintRun"]
        self.assertEqual(paused["state"], "paused")
        self.assertIn("急停", paused["waitingFor"])

        # Release E-stop and complete step 1 -> waits for robot DI10_14 = 1.
        self.now.return_value = 104.0
        observe({"Q8.6": 0, "I2.2": 0})
        self.cell.observe("abb", robot)
        self.now.return_value = 105.0
        observe({"Q8.6": 0})
        self.now.return_value = 106.5
        self.cell.observe("abb", robot.model_copy(update={"io": {"DO10_3": 0, "DI10_14": 0}}))
        wait2 = self.cell.status()["blueprintRun"]
        self.assertEqual(wait2["state"], "waiting")
        self.assertEqual(wait2["stepIndex"], 2)
        self.assertEqual(wait2["waitingFor"], "等待 机器人 DI10_14 = 1")

        # Robot DI10_14=1 triggers step 2 and completes the blueprint.
        self.cell.observe("abb", robot.model_copy(update={"io": {"DO10_3": 0, "DI10_14": 1}}))
        self.assertEqual(self.cell.status()["blueprintRun"]["triggeredBy"], "机器人 DI10_14 = 1")
        self.now.return_value = 107.2
        observe({"Q8.6": 0, "I2.2": 0})
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "completed")

        # Rising edge on PLC Q8.6=1 starts the next cycle cleanly.
        observe({"Q8.6": 1, "I2.2": 0})
        next_cycle = self.cell.status()["blueprintRun"]
        self.assertEqual(next_cycle["state"], "running")
        self.assertEqual(next_cycle["stepIndex"], 0)

    def test_uv_step_uses_physical_sensor_or_m44_to_confirm_arrival(self):
        program = BlueprintProgramModel(steps=[BlueprintStepModel(
            id="s-1", kind="uv_convey_to_infrared", label="UV 输送", stage="cure",
            duration=1.0, inputAddress="M4.4", outputAddress="Q8.7",
        )])
        self.cell.settings = self.cell.settings.model_copy(update={"liveBlueprint": program})
        self.cell.observe("abb", self.abb)
        self.cell.observe("plc", PlcObservation(io={start_signal: 0}, running=False))
        self.cell.observe("plc", self.plc.model_copy(update={"stage": "cure", "io": {
            start_signal: 1, "Q8.7": 1, "I1.7": 0,
        }}))
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "running")
        self.now.return_value += 1.1
        self.assertEqual(self.cell.status()["blueprintRun"]["waitingFor"], "等待 PLC I1.7 = 1")
        self.cell.observe("plc", self.plc.model_copy(update={"stage": "cure", "io": {"M4.4": 1}}))
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "completed")
