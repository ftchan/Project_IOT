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
from server.operation_archive import OperationArchive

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
        self.plan = PlanRequest(plan=[{"stage": "infeed", "input": "I02.2", "output": "Q08.6"}])
        self.plc = PlcObservation(io={"I0.0": 1, "M4.7": 0, "Q8.6": 1}, running=True,
                                  stage="infeed", cycleId="LIVE-101", elapsed=4)
        self.abb = AbbObservation(running=True, joints=[12, 0, 0, 0, 0, 0], tcpM=[0.1, 0.8, 0.3],
                                  opMode="AUTO")

    def start_live(self):
        self.cell.observe("plc", self.plc)
        self.robot_state(1)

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
        self.assertEqual(waiting["plcIO"], {"I0.0": 1, "M4.7": 0, "Q8.6": 1})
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

        self.cell.observe("plc", self.plc.model_copy(update={"io": {"I0.0": False, "M4.7": 0}}))
        self.assertEqual(self.cell.status()["missingPoints"], ["Q8.6"])
        self.assertIsNone(self.cell.snapshot()["frame"])


    def test_switching_to_manual_clears_the_automatic_workpiece_and_camera_trigger(self):
        self.start_live()
        cycle = self.cell.status()["liveCycleId"]
        self.robot_state(4)
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"I0.0": 1, "M10.7": 1}}))
        self.assertIsNotNone(self.cell.snapshot()["liveCaptureId"])

        self.abb = self.abb.model_copy(update={"opMode": "MANR"})
        for level in (3, 4, 5, 1, 6, 1):
            status = self.robot_state(level)
            self.assertEqual(status["liveMode"], "manual")
            self.assertFalse(status["liveRunning"])
            self.assertIsNone(status["robotWorkState"])
            self.assertIsNone(status["liveCycleId"])
            self.assertIsNone(status["liveStage"])
            self.assertIsNone(status["liveEnd"])
            self.assertIsNone(self.cell.snapshot()["liveCaptureId"])
        self.assertEqual(self.cell.capture_context()["mode"], "standalone")
        self.assertIsNone(self.cell.vision_target())

        self.abb = self.abb.model_copy(update={"opMode": "AUTO"})
        self.assertNotEqual(self.robot_state(2)["liveCycleId"], cycle)
        self.assertEqual(self.cell.status()["liveStage"], "dispense")
        self.robot_state(6)
        self.assertEqual(self.robot_state(1)["liveEnd"]["status"], "ng")

    def test_manual_never_records_clamp_actions_or_uv(self):
        archive = OperationArchive(self.mode_file.with_suffix(".sqlite3"))
        self.addCleanup(archive.close)
        self.abb = self.abb.model_copy(update={"opMode": "MANR"})
        for fixed_state in (None, 1, 4, 6):
            with self.subTest(fixed_state=fixed_state):
                self.cell = Workcell(self.mode_file, archive)
                self.robot_state(fixed_state)
                for closed in (False, True, False):
                    self.cell.observe("abb", self.abb.model_copy(update={
                        "goShuchu": fixed_state, "io": {"DO10_4": int(not closed), "DO10_3": int(closed)},
                    }))
                    self.cell.observe("plc", PlcObservation(running=True, cycleId="external-id", stage="cure",
                        io={stop_signal: stop_off, "Q1.7": closed, "M4.4": 1, "I3.6": closed, "Q8.4": closed,
                            "M4.7": 1, "Q8.7": closed, "M10.7": closed}))
                    snapshot = self.cell.snapshot()
                    status = snapshot["workcell"]
                    self.assertFalse(status["liveRunning"])
                    self.assertFalse(status["liveStartLatched"])
                    self.assertIsNone(status["liveCycleId"])
                    self.assertIsNone(status["liveStage"])
                    self.assertIsNone(status["liveElapsed"])
                    self.assertIsNone(status["liveEnd"])
                    self.assertIsNone(snapshot["frame"])
                    self.assertIsNone(snapshot["liveCaptureId"])
                self.assertFalse(self.cell.trace_recording_active())
                self.assertIsNone(self.cell.live_access()["productionRun"])
                self.assertIsNone(self.cell.vision_reset_marker())
                self.assertEqual(self.cell.snapshot()["operationAnnouncements"], [])
        with archive.database() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM operation_samples").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM operation_cycle_ends").fetchone()[0], 0)

    def test_manual_ignores_group_output_after_reconnecting(self):
        self.abb = self.abb.model_copy(update={"opMode": "MANR"})
        self.cell.observe("plc", self.plc)
        self.assertFalse(self.robot_state(6)["liveRunning"])
        self.now.return_value += 3
        self.cell.observe("plc", self.plc)
        self.assertFalse(self.robot_state(1)["liveRunning"])
        self.assertFalse(self.robot_state(2)["liveRunning"])
        self.assertIsNone(self.cell.status()["robotWorkState"])

    def test_gantry_release_does_not_replace_the_abb_end_in_automatic_mode(self):
        self.start_live()
        self.robot_state(5)
        targets = {"VD900": 418.0, "VD920": 180.0, "VD908": 145.0, "VD924": 190.0}
        for gripper, arrived, y, z in ((0, 1, 418, 180), (1, 1, 418, 180), (1, 0, 145, 190), (0, 0, 145, 190)):
            self.cell.observe("plc", PlcObservation(running=False,
                io={stop_signal: stop_off, "M4.4": arrived, "Q1.7": gripper},
                registers={**targets, "VD702": y, "VD802": z}))
        self.assertTrue(self.cell.status()["liveRunning"])
        self.assertEqual(self.robot_state(1)["liveEnd"]["status"], "ok")

    def test_auto_ready_during_uv_waits_for_post_cure_gantry_release(self):
        self.start_live()
        self.robot_state(5)

        def sample(lamp, grip):
            self.cell.observe("plc", self.plc.model_copy(update={"io": {"Q8.4": lamp, "Q1.7": grip}}))

        sample(1, 1)
        for lamp, grip in ((1, 0), (1, 1), (0, 1), (0, 0)):
            status = self.robot_state(1)
            self.assertTrue(status["liveRunning"])
            self.assertIsNone(status["liveEnd"])
            sample(lamp, grip)
        self.assertEqual(self.cell.status()["liveStage"], "gantry")
        self.assertFalse(any("作业完成" in e["text"] for e in self.cell.snapshot()["operationAnnouncements"]))
        sample(0, 1)
        sample(0, 1)
        status = self.robot_state(1)
        self.assertFalse(status["liveRunning"])
        self.assertEqual(status["liveEnd"]["status"], "ok")
        self.assertEqual(status["liveEnd"]["cycleId"], "LIVE-101")
        self.assertEqual(sum("作业完成" in e["text"] for e in self.cell.snapshot()["operationAnnouncements"]), 1)

    def test_next_board_can_enter_inspection_before_gantry_release(self):
        self.start_live()
        self.robot_state(5)

        def sample(lamp, grip, trigger):
            self.cell.observe("plc", self.plc.model_copy(update={
                "io": {"Q8.4": lamp, "Q1.7": grip, "M10.7": trigger},
            }))

        sample(1, 1, 0)
        self.robot_state(1)
        sample(0, 0, 0)
        sample(0, 0, 1)
        second = self.robot_state(4)
        self.assertEqual(second["downstreamCycleIds"], ["LIVE-101"])
        self.assertNotEqual(second["liveCycleId"], "LIVE-101")
        self.assertEqual(second["liveElapsed"], 0)
        before = self.cell.capture_context()
        self.assertTrue(before["triggerId"])
        sample(0, 1, 0)
        after = self.cell.capture_context()
        for key in ("cycleId", "token", "triggerId", "traceStartMs"):
            self.assertEqual(before[key], after[key])
        self.assertEqual(self.cell.status()["downstreamCycleIds"], [])
        self.assertEqual(self.cell.status()["liveStage"], "inspect")
        self.robot_state(6)
        end = self.robot_state(1)["liveEnd"]
        self.assertEqual((end["cycleId"], end["status"]), (second["liveCycleId"], "ng"))

    def test_stop_during_overlap_cancels_both_boards(self):
        self.start_live()
        self.robot_state(5)
        self.cell.observe("plc", PlcObservation(running=False, io={"Q8.4": 1}))
        self.robot_state(1)
        self.assertEqual(self.robot_state(3)["downstreamCycleIds"], ["LIVE-101"])
        self.cell.observe("plc", PlcObservation(running=False, io={stop_signal: stop_active_level}))
        self.assertEqual(self.cell.status()["downstreamCycleIds"], [])
        self.assertIsNone(self.cell.vision_target())
        self.assertEqual(self.cell.status()["liveEnd"]["status"], "stopped")

    def test_stop_cancels_pending_uv_completion(self):
        self.start_live()
        self.robot_state(5)
        self.cell.observe("plc", PlcObservation(running=False, io={"Q8.4": 1}))
        self.assertEqual(self.robot_state(1)["liveStage"], "cure")
        self.cell.observe("plc", PlcObservation(running=False, io={stop_signal: stop_active_level}))
        for grip in (0, 1):
            self.cell.observe("plc", PlcObservation(running=False, io={stop_signal: stop_off, "Q8.4": 0, "Q1.7": grip}))
        self.assertEqual(self.cell.status()["liveEnd"]["status"], "stopped")
        self.assertTrue(self.robot_state(2)["liveRunning"])

    def test_group_output_finishes_the_automatic_board_with_plc_still_running(self):
        self.start_live()
        self.robot_state(4)
        plc = self.plc.model_copy(update={"io": {"I0.2": 0, uv_placement: 1}})
        self.cell.observe("plc", plc)
        self.assertTrue(self.cell.status()["liveRunning"])
        self.assertTrue(self.robot_state(6)["liveRunning"])
        self.assertIsNone(self.cell.status()["liveEnd"])
        self.robot_state(1)
        ended = self.cell.snapshot()
        self.assertEqual(ended["workcell"]["liveEnd"]["status"], "ng")
        self.assertIsNone(ended["frame"])
        self.cell.observe("plc", plc.model_copy(update={"stage": "cure"}))
        self.assertIsNone(self.cell.snapshot()["frame"])
        self.cell.observe("plc", plc.model_copy(update={"cycleId": "LIVE-102", "stage": "infeed", "elapsed": 0}))
        self.assertFalse(self.robot_state(1)["liveRunning"])
        self.robot_state(2)
        self.assertEqual(self.cell.snapshot()["frame"]["cycleId"], "LIVE-102")
        self.robot_state(4)
        self.cell.observe("plc", plc.model_copy(update={"io": {stop_signal: stop_active_level}}))
        self.robot_state(5)
        self.assertEqual(self.robot_state(1)["liveEnd"]["status"], "stopped")


    def test_manual_debug_cannot_change_telemetry_or_write_vision_bits(self):
        plc = PlcObservation(io={"I0.0": 1, "Q1.7": 0}, registers={"VD702": 0.5}, running=False)
        self.cell.observe("plc", plc)
        self.cell.observe("abb", self.abb.model_copy(update={"opMode": "MANR", "goShuchu": 0}))
        self.cell.set_manual_io_override("Q1.7", True)
        self.cell.set_manual_io_override("VD702", 125.0)
        snapshot = self.cell.snapshot()
        self.assertEqual(snapshot["plcIO"]["Q1.7"], 0)
        self.assertEqual(snapshot["workcell"]["manualIoOverrides"], {"Q1.7": True, "VD702": 125.0})
        self.assertFalse(snapshot["workcell"]["liveRunning"])
        for address in ("M10.5", "I0.0", "M2.0"):
            with self.assertRaises(KeyError):
                self.cell.set_manual_io_override(address, True)
        self.cell.observe("abb", self.abb)
        self.assertEqual(self.cell.status()["manualIoOverrides"], {})

    def test_continuous_plc_run_never_reuses_a_board_id(self):
        self.start_live()
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"M4.7": 0}}))
        boards = set()
        for result in (5, 6, 5):
            self.robot_state(2)
            board = self.cell.status()["liveCycleId"]
            self.assertIsNotNone(board)
            self.assertNotIn(board, boards)
            boards.add(board)
            self.assertTrue(self.robot_state(result)["liveRunning"])
            ended = self.robot_state(1)
            self.assertEqual(ended["liveEnd"]["cycleId"], board)
            self.assertEqual(ended["liveEnd"]["status"], "ok" if result == 5 else "ng")
            self.cell.observe("plc", self.plc.model_copy(update={"io": {"M4.7": 1}}))
            self.cell.observe("plc", self.plc.model_copy(update={"io": {"M4.7": 0}}))
            self.assertFalse(self.robot_state(1)["liveRunning"])


    def test_auto_starts_from_group_output_and_stop_wins(self):
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"I0.0": 1, "I0.2": 1, "Q8.6": 1}}))
        self.assertFalse(self.robot_state(0)["liveRunning"])
        self.assertFalse(self.robot_state(7)["liveRunning"])
        started = self.robot_state(1)
        self.assertTrue(started["liveStartLatched"])
        self.assertTrue(started["liveRunning"])
        self.assertIsNotNone(started["liveCycleId"])
        self.robot_state(3)
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"I0.0": 0}}))
        self.assertFalse(self.cell.status()["liveRunning"])
        self.assertEqual(self.cell.status()["liveEnd"]["status"], "stopped")
        self.cell.observe("plc", PlcObservation(io={"I0.0": 1}, running=False))
        self.assertFalse(self.robot_state(3)["liveRunning"])
        self.assertTrue(self.robot_state(4)["liveRunning"])

    def test_auto_ignores_other_transitions_and_keeps_the_cycle_across_plc_source_changes(self):
        self.start_live()
        first = self.cell.status()["liveCycleId"]
        self.robot_state(5)
        self.robot_state(7)
        self.assertTrue(self.robot_state(1)["liveRunning"])
        self.cell.observe("plc", self.plc.model_copy(update={"cycleId": "LIVE-102"}))
        self.assertEqual(self.cell.status()["liveCycleId"], first)
        self.robot_state(6)
        self.assertEqual(self.robot_state(1)["liveEnd"]["status"], "ng")
        self.assertFalse(self.robot_state(0)["liveRunning"])
        self.assertTrue(self.robot_state(1)["liveRunning"])

    def test_automatic_speech_retains_stage_changes_and_announces_completion_once(self):
        self.start_live()
        for state in (2, 2, 3, 4, None, 4, None):
            self.robot_state(state)
        self.cell.observe("plc", self.plc.model_copy(update={"io": {uv_placement: 1, "Q8.4": 0, "Q8.7": 0}}))
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"Q8.4": 1, "Q8.7": 0}}))
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"Q8.4": 0, "Q8.7": 1}}))
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"M4.1": 1}}))
        self.robot_state(5)
        self.robot_state(1)
        self.robot_state(1)

        events = self.cell.snapshot()["operationAnnouncements"]
        self.assertEqual([event["text"] for event in events], [
            "机器人已就绪。", "机器人拾取物料中。", "正在进行涂胶。", "视觉质检中。",
            "工件移动到成品区。",
            "合格电路板已放到成品托盘，作业完成。", "机器人已就绪。",
        ])
        self.assertEqual([event.get("kind") for event in events], ["stage"] * 5 + [None, "stage"])
        self.assertEqual(self.cell.snapshot()["operationAnnouncements"], events)

    def test_manual_mode_does_not_announce_group_output_or_plc_stages(self):
        self.abb = self.abb.model_copy(update={"opMode": "MANR"})
        for state in (1, 0, 3, 4, 6, 7):
            self.robot_state(state)
            self.cell.observe("plc", PlcObservation(io={"I0.0": 1, "M4.4": 1, "Q8.4": 1, "Q8.7": 1},
                                                   running=False))
        self.assertIsNone(self.cell.status()["robotWorkState"])
        self.assertIsNone(self.cell.status()["liveStage"])
        self.assertEqual(self.cell.snapshot()["operationAnnouncements"], [])

    def test_live_capture_and_dispense_speech_with_both_raw_plc_inputs_high(self):
        io = {"M0.1": 1, "M0.2": 1, "I0.0": 1, "I0.3": 1, "Q8.3": 0, "M10.7": 0, "Q1.5": 0}
        sample = self.plc.model_copy(update={"io": io})
        robot = self.abb.model_copy(update={"ctrlState": "motoron", "goShuchu": 3})
        self.cell.observe("plc", sample)
        self.cell.observe("abb", robot)
        self.cell.observe("abb", robot)
        self.assertEqual(self.cell.status()["liveStage"], "dispense")
        self.assertEqual([event["text"] for event in self.cell.snapshot()["operationAnnouncements"]], ["正在进行涂胶。"])

        inspect = robot.model_copy(update={"goShuchu": 4})
        self.cell.observe("abb", inspect)
        self.assertIsNone(self.cell.snapshot()["liveCaptureId"])
        self.cell.observe("plc", sample.model_copy(update={"io": {**io, "M10.7": 1}}))
        trigger_id = self.cell.snapshot()["liveCaptureId"]
        self.assertIsNotNone(trigger_id)
        context = self.cell.capture_context()
        self.assertEqual(context["triggerId"], trigger_id)
        self.assertEqual(self.cell.vision_target(), (context["cycleId"], context["token"]))

        self.cell.observe("plc", sample.model_copy(update={"io": {**io, "I0.0": 0}}))
        self.assertIsNone(self.cell.snapshot()["liveCaptureId"])
        self.assertIsNone(self.cell.vision_target())
        self.cell.observe("abb", inspect)
        self.assertIsNone(self.cell.snapshot()["liveCaptureId"])

    def test_robot_stage_speech_survives_stale_plc_and_is_not_repeated_on_reconnect(self):
        self.start_live()
        self.now.return_value += 3
        self.robot_state(3)
        self.assertFalse(self.cell.status()["liveRunning"])
        spoken = [event["text"] for event in self.cell.snapshot()["operationAnnouncements"]]
        self.assertEqual(spoken, ["机器人已就绪。", "正在进行涂胶。"])
        self.cell.observe("plc", self.plc)
        self.assertTrue(self.cell.status()["liveRunning"])
        self.assertEqual([event["text"] for event in self.cell.snapshot()["operationAnnouncements"]], spoken)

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
        self.cell.add_io_point(IoPoint(address="Q08.4", action="uv-lamp"))
        self.cell.add_io_point(IoPoint(address="Q08.4", action="uv-lamp"), "blueprint")
        initial_access = self.cell.live_access_token()
        self.cell.observe("plc", self.plc, access=initial_access)
        with self.assertRaises(ValueError):
            self.cell.set_io_override("Q8.4", True)
        self.cell.set_io_debug(True)
        self.cell.set_io_override("Q8.4", True)
        waiting = self.cell.snapshot()
        self.assertIsNone(waiting["frame"])
        self.assertIsNone(waiting["plcIO"])
        debug_point = lambda status: next(point for point in status["ioPoints"] if point["address"] == "Q8.4")
        self.assertEqual(debug_point(waiting["workcell"]), {
            "address": "Q8.4", "action": "uv-lamp", "active": True, "plcValue": None, "override": True,
        })

        self.assertIsNone(self.cell.live_access_token())
        self.assertFalse(self.cell.observe("plc", self.plc, access=initial_access))
        self.cell.set_io_debug(True)
        self.assertTrue(debug_point(self.cell.status())["active"])
        self.cell.set_io_override("Q8.4", False)
        forced_off = self.cell.snapshot()
        self.assertIsNone(forced_off["frame"])
        self.assertIsNone(forced_off["plcIO"])
        self.assertFalse(debug_point(forced_off["workcell"])["active"])
        self.cell.set_io_debug(False)
        self.assertFalse(self.cell.observe("plc", self.plc, access=initial_access))
        self.assertTrue(self.cell.observe("plc", self.plc.model_copy(update={"io": {"Q8.4": 1}}), access=self.cell.live_access_token()))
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
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"I0.0": False, "M4.7": 0}, "stage": "dispense"}))
        self.cell.observe("abb", self.abb)
        normal = self.cell.snapshot()
        self.assertIsNone(normal["frame"])
        self.assertEqual(normal["workcell"]["missingPoints"], ["Q8.6"])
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
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"I0.0": False, "M4.7": 0}, "stage": "dispense"}))
        restored = self.cell.snapshot()
        self.assertEqual(restored["workcell"]["missingPoints"], ["Q8.6"])
        self.assertEqual(restored["workcell"]["unlinkedStage"], "dispense")

    def test_point_configuration_persists_without_retaining_manual_overrides(self):
        point = IoPoint(address="Q8.6", action="infeed-belt")
        self.cell.add_io_point(point)
        self.cell.add_io_point(point, "blueprint")
        self.cell.add_io_point(point)
        with self.assertRaises(ValueError):
            self.cell.add_io_point(IoPoint(address="Q08.6", action="uv-lamp"))
        with self.assertRaises(ValueError):
            self.cell.add_io_point(IoPoint(address="I0.1", action="infeed-belt"))
        self.cell.set_io_debug(True)
        self.cell.set_io_override("Q8.6", True)
        self.cell.apply_plan(self.plan)
        restored = Workcell(self.mode_file)
        self.assertTrue(restored.status()["ioDebugEnabled"])
        self.assertIsNone(restored.live_access_token())
        self.assertEqual(len(restored.status()["liveIoPoints"]), 1)
        self.assertTrue(all(point["override"] is None for point in restored.status()["ioPoints"]))

        self.cell.remove_io_point("Q8.6")
        self.cell.remove_io_point("Q8.6", "blueprint")
        self.assertIsNone(next(point for point in self.cell.status()["ioPoints"] if point["address"] == "Q8.6")["override"])
        self.cell.set_io_override("Q8.6", False)
        with self.assertRaises(KeyError):
            self.cell.set_io_override("I2.2", False)
        self.cell.add_io_point(point)
        self.assertIsNone(self.cell.status()["ioPoints"][0]["override"])
        with self.assertRaises(ValidationError):
            IoPoint(address="V0.1", action="infeed-belt")
        with self.assertRaises(ValidationError):
            IoPoint(address="Q0.8", action="infeed-belt")
        with self.assertRaises(ValidationError):
            IoPoint(address="Q8.6", action="unknown")
        with self.assertRaises(ValidationError):
            IoOverride(value="1")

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

    def test_reverse_uv_blueprint_waits_for_arrival(self):
        self.cell.set_io_debug(True)
        self.cell.save_blueprint(BlueprintSaveRequest(blueprint={"steps": [{
            "id": "uv", "kind": "uv_convey_to_infrared", "label": "UV 输送", "duration": 1,
        }]}))
        self.cell.set_conveyor_directions(ConveyorDirectionRequest(uv="reverse"), scope="blueprint")
        self.cell.control_blueprint_run(BlueprintRunRequest(action="start"))
        self.cell.pulse_simulated_start()
        self.now.return_value += 2
        status = self.cell.status()
        self.assertEqual(status["conveyorDirections"]["uv"], "forward")
        self.assertEqual(status["blueprintRun"]["waitingFor"], "等待模拟 M4.4=1")
        self.cell.set_io_override("M4.4", True)
        self.now.return_value += .3
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "completed")

    def test_blueprint_debug_exposes_fixed_points_without_a_saved_program(self):
        self.cell.set_io_debug(True)
        points = {point["address"]: point for point in self.cell.status()["blueprintIoPoints"]}
        self.assertEqual(set(points), {start_signal, "I0.0", "M4.7", "I3.6", "M4.4", "Q8.4", "Q1.5",
                                      "Q8.6", "Q8.7", "Q1.7", "DO10_3", "DO10_4", "VD702", "VD706",
                                      "VD802", "VD806", "M10.0", "M10.4", "M10.5", "M10.6", "M10.7"})
        self.assertTrue(points["I0.0"]["active"])
        for point, value in ((start_signal, 4), ("I3.6", True), ("DO10_4", True), ("VD702", 315.5),
                             ("VD706", 0), ("VD802", -120.25), ("VD806", 60)):
            self.cell.set_io_override(point, value)
            status = next(item for item in self.cell.status()["blueprintIoPoints"] if item["address"] == point)
            self.assertEqual(status["override"], value)
        for point, value in ((start_signal, 8), ("VD702", True), ("Q8.6", 70)):
            with self.assertRaises(ValueError):
                self.cell.set_io_override(point, value)
        with self.assertRaises(KeyError):
            self.cell.set_io_override("I1.7", True)
        self.cell.set_io_override("VD802", None)
        self.assertIsNone(self.cell.overrides.get("VD802"))
        self.cell.set_io_debug(False)
        self.assertFalse(self.cell.overrides)

    def test_blueprint_conveyor_waits_for_its_own_sensor_and_simulated_emergency_stop(self):
        self.cell.set_io_debug(True)
        self.cell.save_blueprint(BlueprintSaveRequest(blueprint={"steps": [
            {"id": "feed", "kind": "infeed_to_infrared", "label": "进料", "duration": 2},
            {"id": "wait", "kind": "plc_wait_input", "label": "等待放料", "address": "I3.6", "active": True},
        ]}))
        self.cell.set_io_override("M4.4", True)
        self.cell.set_io_override("M4.7", False)
        self.cell.set_io_override("Q8.6", False)
        self.cell.control_blueprint_run(BlueprintRunRequest(action="start"))
        self.cell.pulse_simulated_start()
        self.now.return_value += .5
        self.assertEqual(self.cell.status()["blueprintRun"]["waitingFor"], "等待模拟 M4.7=1")
        self.now.return_value += 2.5
        self.assertEqual(self.cell.status()["blueprintRun"]["waitingFor"], "等待模拟 M4.7=1")
        self.cell.set_io_override("M4.7", True)
        self.now.return_value += 2.5
        self.assertEqual(self.cell.status()["blueprintRun"]["waitingFor"], "等待模拟 I3.6=1")
        self.cell.set_io_override("I0.0", False)
        with self.assertRaises(ValueError):
            self.cell.control_blueprint_run(BlueprintRunRequest(action="resume"))
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "paused")
        self.cell.set_io_override("I3.6", True)
        self.cell.set_io_override("I0.0", True)
        self.cell.control_blueprint_run(BlueprintRunRequest(action="resume"))
        self.now.return_value += 1.1
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "completed")

    def test_blueprint_uses_robot_group_edges_and_clears_vision_overrides(self):
        self.cell.set_io_debug(True)
        self.cell.save_blueprint(BlueprintSaveRequest(blueprint={"steps": [
            {"id": "test", "kind": "delay", "label": "保持位置", "duration": 10},
        ]}))
        request = BlueprintRunRequest(action="start")
        self.cell.control_blueprint_run(request)
        self.cell.set_io_override(start_signal, 7)
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "waiting")
        self.cell.set_io_override(start_signal, 2)
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "running")
        self.cell.set_io_override("M10.4", True)
        self.cell.set_io_override("M10.6", True)
        self.cell.set_io_override(start_signal, 6)
        self.assertFalse(any(bit in self.cell.overrides for bit in ("M10.4", "M10.5", "M10.6")))
        self.cell.set_io_override(start_signal, 1)
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "completed")
        self.cell.control_blueprint_run(request)
        self.cell.set_io_override(start_signal, 1)
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "waiting")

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
            plan=[{"stage": "infeed", "input": "M4.7", "output": "Q8.6"}],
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

        plc_obs = PlcObservation(io={"Q8.6": 1, "M4.7": 0, "M0.1": 1}, running=False)
        abb_obs = AbbObservation(
            running=True,
            joints=[0, 10, -10, 0, 0, 0],
            tcpM=[0.1, 0.8, 0.3],
            io={"DI10_6": 1, "DO10_3": 1, "DO10_4": 1},
        )
        self.cell.observe("plc", plc_obs)
        self.cell.observe("abb", abb_obs)
        snap = self.cell.snapshot()
        self.assertEqual(snap["plcIO"], {"Q8.6": 1, "M4.7": 0, "M0.1": 1})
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
                    id="s-3", kind="plc_wait_input", label="等待 PLC M10.0 = 1",
                    duration=0.5, active=True, address="M10.0",
                ),
            ],
        )
        self.cell.settings = self.cell.settings.model_copy(update={"liveBlueprint": program})

        def observe(io):
            plc = self.plc.model_copy(update={"io": {"I0.0": 1, "I0.3": 1, **io}})
            self.cell.observe("plc", plc)

        robot = self.abb.model_copy(update={"io": {"DO10_3": 0, "DO10_4": 1, "DI10_14": 0}})
        # Offline PLC & ABB stays idle and never runs on its own.
        idle = self.cell.status()["blueprintRun"]
        self.assertEqual(idle["mode"], "plc")
        self.assertEqual(idle["state"], "idle")

        self.cell.observe("abb", robot)
        observe({"I0.2": 0, "Q8.6": 1})
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "idle")
        observe({"I0.2": 1, "Q8.6": 1})
        self.cell.observe("abb", robot.model_copy(update={"goShuchu": 1}))
        observe({"Q8.6": 1, "M4.7": 0, "M4.4": 1, "I2.2": 1})
        waiting_ir = self.cell.status()["blueprintRun"]
        self.assertEqual(waiting_ir["state"], "idle")
        self.assertEqual(waiting_ir["stepIndex"], 0)
        self.assertEqual(waiting_ir["waitingFor"], "等待 PLC M4.7 = 1")

        # A prepositioned board starts step 0 with the infeed motor off.
        observe({"Q8.6": 0, "M4.7": 1})
        run0 = self.cell.status()["blueprintRun"]
        self.assertEqual(run0["state"], "running")
        self.assertEqual(run0["stepIndex"], 0)
        self.assertEqual(run0["triggeredBy"], "PLC M4.7 = 1")
        self.now.return_value = 102.2
        observe({"Q8.6": 0, "M4.7": 0})
        wait1 = self.cell.status()["blueprintRun"]
        self.assertEqual(wait1["state"], "waiting")
        self.assertEqual(wait1["stepIndex"], 1)
        self.assertEqual(wait1["waitingFor"], "等待 机器人 DO10_4 = 0")

        self.assertEqual(self.cell._match_step_trigger(program.steps[1], {}, {"DO10_3": 1}), "机器人 DO10_3 = 1")
        self.cell.observe("abb", robot.model_copy(update={"io": {**robot.io, "DO10_4": 0}}))
        run1 = self.cell.status()["blueprintRun"]
        self.assertEqual(run1["state"], "running")
        self.assertEqual(run1["stepIndex"], 1)
        self.assertEqual(run1["triggeredBy"], "机器人 DO10_4 = 0")


        self.now.return_value = 104.0
        observe({"M4.7": 1})
        self.now.return_value = 105.4
        self.cell.observe("abb", robot.model_copy(update={"io": {"DO10_3": 0}}))
        wait2 = self.cell.status()["blueprintRun"]
        self.assertEqual(wait2["state"], "waiting")
        self.assertEqual(wait2["stepIndex"], 2)
        self.assertEqual(wait2["waitingFor"], "等待 PLC M10.0 = 1")

        observe({"M10.0": 1})
        self.assertEqual(self.cell.status()["blueprintRun"]["triggeredBy"], "PLC M10.0 = 1")
        self.now.return_value = 106.1
        observe({})
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "completed")
        observe({"Q8.6": 1, "M4.7": 0})
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "completed")
        observe({"I0.0": 0})
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "idle")

    def test_uv_step_requires_its_arrival_bit(self):
        program = BlueprintProgramModel(steps=[BlueprintStepModel(
            id="s-1", kind="uv_convey_to_infrared", label="UV 输送", stage="cure",
            duration=1.0, inputAddress="I1.7", outputAddress="Q8.7",
        )])
        self.cell.settings = self.cell.settings.model_copy(update={"liveBlueprint": program})
        self.cell.observe("abb", self.abb)
        self.cell.observe("plc", PlcObservation(io={"I0.2": 0}, running=False))
        self.cell.observe("plc", self.plc.model_copy(update={"stage": "cure", "io": {
            "I0.2": 1, "Q8.7": 1, "M4.4": 0,
        }}))
        self.robot_state(1)
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "running")
        self.now.return_value += 1.1
        self.assertEqual(self.cell.status()["blueprintRun"]["waitingFor"], "等待 PLC M4.4 = 1")
        self.cell.observe("plc", self.plc.model_copy(update={"stage": "cure", "io": {"I1.7": 1}}))
        self.assertEqual(self.cell.status()["blueprintRun"]["waitingFor"], "等待 PLC M4.4 = 1")
        self.cell.observe("plc", self.plc.model_copy(update={"io": {"M4.4": 1}}))
        self.assertEqual(self.cell.status()["blueprintRun"]["state"], "completed")
