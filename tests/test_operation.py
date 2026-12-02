from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from pydantic import ValidationError

from server.operation import (
    AbbObservation, BlueprintProgramModel, BlueprintRunRequest, BlueprintSaveRequest,
    BlueprintStepModel, ConveyorDirectionRequest, IoOverride, IoPoint, PlanRequest,
    PlcObservation, Workcell,
)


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
        self.plc = PlcObservation(io={"I0.0": False, "Q0.0": 1}, running=True,
                                  stage="infeed", cycleId="LIVE-101", elapsed=4)
        self.abb = AbbObservation(running=True, joints=[12, 0, 0, 0, 0, 0], tcpM=[0.1, 0.8, 0.3])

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
        self.assertEqual(waiting["plcIO"], {"I0.0": False, "Q0.0": 1})
        self.cell.observe("abb", self.abb)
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
        with self.assertRaises(ValueError):
            self.cell.set_io_override("Q0.0", True)
        self.cell.set_io_debug(True)
        self.cell.set_io_override("Q0.0", True)
        waiting = self.cell.snapshot()
        self.assertIsNone(waiting["frame"])
        self.assertIsNone(waiting["plcIO"])
        self.assertEqual(waiting["workcell"]["ioPoints"], [{
            "address": "Q0.0", "action": "uv-lamp", "active": True, "plcValue": None, "override": True,
        }])

        self.cell.observe("plc", self.plc)
        self.cell.set_io_debug(True)
        self.assertTrue(self.cell.status()["ioPoints"][0]["active"])
        self.cell.set_io_override("Q0.0", False)
        forced_off = self.cell.snapshot()
        self.assertIsNone(forced_off["frame"])
        self.assertEqual(forced_off["plcIO"]["Q0.0"], 1)
        self.assertFalse(forced_off["workcell"]["ioPoints"][0]["active"])
        self.cell.set_io_debug(False)
        self.assertTrue(self.cell.status()["ioPoints"][0]["active"])
        self.cell.set_io_debug(True)
        self.assertFalse(self.cell.status()["ioPoints"][0]["active"])
        self.assertIsNone(self.cell.status()["ioPoints"][0]["override"])
        self.cell.set_io_debug(False)
        self.now.return_value += 3
        expired = self.cell.status()["ioPoints"][0]
        self.assertIsNone(expired["plcValue"])
        self.assertFalse(expired["active"])

    def test_live_infeed_interlock_preserves_raw_outputs_and_uv_motion(self):
        self.cell.apply_plan(PlanRequest(plan=[{"stage": "infeed", "input": "M4.7", "output": "Q8.6"}]))
        self.cell.add_io_point(IoPoint(address="Q8.6", action="infeed-belt"))
        self.cell.add_io_point(IoPoint(address="Q8.7", action="uv-belt"))
        for motor, infeed_arrived, uv_arrived, moving in (
            (1, 0, 0, True), (1, 1, 0, False), (1, 0, 1, False), (1, 1, 1, False),
            (1, 0, 0, True), (0, 0, 0, False),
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
                self.assertEqual(points["infeed-belt"]["active"], moving)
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
        self.assertEqual(debug["frame"]["cycleId"], "LIVE-101")
        self.assertIsNone(debug["workcell"]["planValid"])
        self.assertEqual(debug["workcell"]["missingPoints"], [])
        self.assertIsNone(debug["workcell"]["unlinkedStage"])
        self.cell.apply_plan(PlanRequest(plan=[]))
        self.assertIsNotNone(self.cell.snapshot()["frame"])

        self.cell.apply_plan(self.plan)
        self.cell.set_io_debug(False)
        restored = self.cell.snapshot()
        self.assertIsNone(restored["frame"])
        self.assertEqual(restored["workcell"]["missingPoints"], ["Q0.0"])
        self.assertEqual(restored["workcell"]["unlinkedStage"], "dispense")

    def test_point_configuration_persists_without_retaining_manual_overrides(self):
        point = IoPoint(address="Q0.1", action="infeed-belt")
        self.cell.add_io_point(point)
        self.cell.add_io_point(point)
        with self.assertRaises(ValueError):
            self.cell.add_io_point(IoPoint(address="Q00.1", action="uv-lamp"))
        with self.assertRaises(ValueError):
            self.cell.add_io_point(IoPoint(address="I0.1", action="infeed-belt"))
        self.cell.set_io_debug(True)
        self.cell.set_io_override("Q0.1", True)
        self.cell.apply_plan(self.plan)
        restored = Workcell(self.mode_file)
        self.assertTrue(restored.status()["planValid"])
        self.assertFalse(restored.status()["ioDebugEnabled"])
        self.assertEqual(len(restored.status()["ioPoints"]), 1)
        self.assertIsNone(restored.status()["ioPoints"][0]["override"])

        self.cell.remove_io_point("Q0.1")
        with self.assertRaises(KeyError):
            self.cell.set_io_override("Q0.1", False)
        self.cell.add_io_point(point)
        self.assertIsNone(self.cell.status()["ioPoints"][0]["override"])
        with self.assertRaises(ValidationError):
            IoPoint(address="M0.1", action="infeed-belt")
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
        self.assertEqual(saved["blueprintRun"]["totalDuration"], 8.0)

        restored = Workcell(self.mode_file)
        self.assertEqual(len(restored.status()["blueprint"]["steps"]), 2)

        # Cannot run simulated blueprint while IO debug is disabled.
        with self.assertRaises(ValueError):
            self.cell.control_blueprint_run(BlueprintRunRequest(action="start"))

        self.cell.set_io_debug(True)
        started = self.cell.control_blueprint_run(BlueprintRunRequest(action="start"))
        self.assertEqual(started["blueprintRun"]["state"], "running")
        self.now.return_value = 103.5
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
                    stage="infeed", duration=2.0, outputAddress="Q8.6", inputAddress="I2.2",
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
        self.cell.save_blueprint(BlueprintSaveRequest(blueprint=program))
        self.assertEqual(self.cell.status()["blueprint"]["steps"][0]["inputAddress"], "M4.7")
        # Offline PLC & ABB stays idle and never runs on its own.
        idle = self.cell.status()["blueprintRun"]
        self.assertEqual(idle["mode"], "plc")
        self.assertEqual(idle["state"], "idle")

        # PLC online with Q8.6=0 -> stays idle waiting for PLC Q8.6 = 1.
        self.cell.observe("plc", PlcObservation(io={"Q8.6": 0, "I2.2": 0, "I0.0": 0}, running=False))
        self.cell.observe("abb", AbbObservation(
            running=False, joints=[0] * 6, tcpM=[0, 0, 0], io={"DO10_3": 0, "DI10_14": 0},
        ))
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "idle")
        self.assertEqual(self.cell.status()["blueprintRun"]["waitingFor"], "等待 PLC Q8.6 = 1")

        # PLC turns Q8.6=1 -> step 0 triggers.
        self.cell.observe("plc", PlcObservation(io={"Q8.6": 1, "I2.2": 0, "I0.0": 0}, running=False))
        run0 = self.cell.status()["blueprintRun"]
        self.assertEqual(run0["state"], "running")
        self.assertEqual(run0["stepIndex"], 0)
        self.assertEqual(run0["triggeredBy"], "PLC Q8.6 = 1")

        # UV arrival and the old physical input do not complete the ordinary infeed step.
        self.now.return_value = 102.2
        self.cell.observe("plc", PlcObservation(io={"Q8.6": 1, "I2.2": 1, "M4.4": 1, "M4.7": 0, "I0.0": 0}, running=False))
        waiting_ir = self.cell.status()["blueprintRun"]
        self.assertEqual(waiting_ir["state"], "running")
        self.assertEqual(waiting_ir["stepIndex"], 0)
        self.assertEqual(waiting_ir["waitingFor"], "等待 PLC M4.7 = 1")

        # Ordinary infeed arrival completes step 0 and waits for robot DO10_3 = 1.
        self.cell.observe("plc", PlcObservation(io={"Q8.6": 0, "M4.7": 1, "I0.0": 0}, running=False))
        wait1 = self.cell.status()["blueprintRun"]
        self.assertEqual(wait1["state"], "waiting")
        self.assertEqual(wait1["stepIndex"], 1)
        self.assertEqual(wait1["waitingFor"], "等待 机器人 DO10_3 = 1")

        # Robot dispenses DO10_3=1 via AbbObservation -> step 1 starts.
        self.cell.observe("abb", AbbObservation(
            running=True, joints=[0] * 6, tcpM=[0, 0, 0], io={"DO10_3": 1, "DI10_14": 0},
        ))
        run1 = self.cell.status()["blueprintRun"]
        self.assertEqual(run1["state"], "running")
        self.assertEqual(run1["stepIndex"], 1)
        self.assertEqual(run1["triggeredBy"], "机器人 DO10_3 = 1")

        # Emergency stop PLC I0.0=1 pauses immediately.
        self.now.return_value = 103.2
        self.cell.observe("plc", PlcObservation(io={"Q8.6": 0, "I2.2": 0, "I0.0": 1}, running=False))
        paused = self.cell.status()["blueprintRun"]
        self.assertEqual(paused["state"], "paused")
        self.assertIn("急停", paused["waitingFor"])

        # Release E-stop and complete step 1 -> waits for robot DI10_14 = 1.
        self.now.return_value = 104.0
        self.cell.observe("plc", PlcObservation(io={"Q8.6": 0, "I2.2": 0, "I0.0": 0}, running=False))
        self.now.return_value = 106.5
        self.cell.observe("abb", AbbObservation(
            running=True, joints=[0] * 6, tcpM=[0, 0, 0], io={"DO10_3": 0, "DI10_14": 0},
        ))
        wait2 = self.cell.status()["blueprintRun"]
        self.assertEqual(wait2["state"], "waiting")
        self.assertEqual(wait2["stepIndex"], 2)
        self.assertEqual(wait2["waitingFor"], "等待 机器人 DI10_14 = 1")

        # Robot DI10_14=1 triggers step 2 and completes the blueprint.
        self.cell.observe("abb", AbbObservation(
            running=True, joints=[0] * 6, tcpM=[0, 0, 0], io={"DO10_3": 0, "DI10_14": 1},
        ))
        self.assertEqual(self.cell.status()["blueprintRun"]["triggeredBy"], "机器人 DI10_14 = 1")
        self.now.return_value = 107.2
        self.cell.observe("plc", PlcObservation(io={"Q8.6": 0, "I2.2": 0, "I0.0": 0}, running=False))
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "completed")

        # Rising edge on PLC Q8.6=1 starts the next cycle cleanly.
        self.cell.observe("plc", PlcObservation(io={"Q8.6": 1, "I2.2": 0, "I0.0": 0}, running=False))
        next_cycle = self.cell.status()["blueprintRun"]
        self.assertEqual(next_cycle["state"], "running")
        self.assertEqual(next_cycle["stepIndex"], 0)

    def test_uv_step_uses_m44_to_confirm_arrival(self):
        program = BlueprintProgramModel(steps=[BlueprintStepModel(
            id="s-1", kind="uv_convey_to_infrared", label="UV 输送", stage="cure",
            duration=1.0, inputAddress="I1.7", outputAddress="Q8.7",
        )])
        self.cell.save_blueprint(BlueprintSaveRequest(blueprint=program))
        self.cell.observe("plc", PlcObservation(io={"Q8.7": 1, "I1.7": 1}, running=False))
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "running")
        self.now.return_value += 1.1
        self.assertEqual(self.cell.status()["blueprintRun"]["waitingFor"], "等待 PLC M4.4 = 1")
        self.cell.observe("plc", PlcObservation(io={"Q8.7": 0, "M4.4": 1}, running=False))
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "completed")
