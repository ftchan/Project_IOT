from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from server.cycle_history import cycle_list, read_cycle
from server.operation import AbbObservation, MonitorJobRequest, PlcObservation, Workcell, stop_signal
from server.operation_archive import OperationArchive


class MonitorJobTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        folder = Path(self.temp.name)
        environment = patch.dict("os.environ", {"IOT_VISION_DB": str(folder / "vision.sqlite3")})
        environment.start()
        self.addCleanup(environment.stop)
        self.archive = OperationArchive(folder / "operations.sqlite3")
        self.addCleanup(self.archive.close)
        self.cell = Workcell(folder / "workcell.json", self.archive)
        monotonic = patch("server.operation.time.monotonic", return_value=100.0)
        wall_clock = patch("server.operation.time.time", return_value=500.0)
        self.now = monotonic.start()
        self.wall = wall_clock.start()
        self.addCleanup(monotonic.stop)
        self.addCleanup(wall_clock.stop)

    def robot(self, x, *, valid=True):
        self.now.return_value += .2
        self.wall.return_value += .2
        self.cell.observe("abb", AbbObservation(running=False, joints=[0] * 6, tcpM=[x, .8, .3], tcpValid=valid))

    def start(self):
        return self.cell.control_monitor_job(MonitorJobRequest(action="start"))

    def stop(self, job):
        return self.cell.control_monitor_job(MonitorJobRequest(action="stop", cycleId=job["cycleId"]))

    def plc(self, **io):
        self.cell.observe("plc", PlcObservation(io=io, running=False))

    def test_start_and_stop_define_the_recording_window_without_a_plc_cycle(self):
        self.plc(**{stop_signal: 1})
        self.robot(.1)
        first = self.start()
        self.assertTrue(first["running"])
        self.assertEqual(self.start()["cycleId"], first["cycleId"])
        self.plc(**{stop_signal: 1})
        self.robot(.2)
        self.robot(.25, valid=False)
        self.robot(.3)
        stopped = self.stop(first)
        self.assertFalse(stopped["running"])
        self.assertEqual(self.stop(first), stopped)
        self.robot(.4)
        self.plc(**{stop_signal: 0})
        self.robot(.5)
        archived = read_cycle(self.archive, first["cycleId"], include_trace=True)
        self.assertEqual(archived["end"]["status"], "completed")
        self.assertEqual([point["tcpM"][0] for point in archived["tracePoints"]], [.2, .3])
        self.assertEqual(self.cell.snapshot()["workcell"]["monitorJob"], stopped)

        second = self.start()
        self.assertNotEqual(first["cycleId"], second["cycleId"])
        with self.assertRaises(ValueError):
            self.stop(first)
        self.robot(.6)
        self.stop(second)
        archived = read_cycle(self.archive, second["cycleId"], include_trace=True)
        self.assertEqual([point["tcpM"][0] for point in archived["tracePoints"]], [.6])

    def test_an_explicit_new_plc_start_preserves_automatic_recording(self):
        job = self.start()
        self.stop(job)
        self.plc(**{"M0.0": 1, "I0.2": 0})
        self.robot(.1)
        self.plc(**{"M0.0": 1, "I0.2": 1})
        self.robot(.2)
        state = self.cell.status()
        self.assertIsNone(state["monitorJob"])
        self.assertTrue(state["liveRunning"])
        observed = read_cycle(self.archive, state["liveCycleId"], include_trace=True)
        self.assertEqual([point["tcpM"][0] for point in observed["tracePoints"]], [.2])

    def test_physical_stop_edge_closes_the_open_recording(self):
        job = self.start()
        self.plc(**{stop_signal: 1})
        self.assertTrue(self.cell.status()["monitorJob"]["running"])
        self.plc(**{stop_signal: 0})
        self.robot(.5)
        self.plc(**{stop_signal: 1})
        self.robot(.7)
        self.assertFalse(self.cell.status()["monitorJob"]["running"])
        archived = read_cycle(self.archive, job["cycleId"], include_trace=True)
        self.assertEqual(archived["end"]["status"], "stopped")
        self.assertEqual([point["tcpM"][0] for point in archived["tracePoints"]], [.5])

    def test_job_can_start_and_finish_before_the_first_sample(self):
        job = self.start()
        self.stop(job)
        row, = cycle_list(self.archive, 1)
        self.assertEqual(row["cycleId"], job["cycleId"])
        self.assertEqual(row["end"]["status"], "completed")
        self.assertEqual(read_cycle(self.archive, job["cycleId"], include_trace=True)["tracePoints"], [])

    def test_switching_to_simulation_closes_the_recording(self):
        job = self.start()
        self.robot(.5)
        self.cell.set_io_debug(True)
        self.assertFalse(self.cell.status()["monitorJob"]["running"])
        with self.assertRaises(ValueError):
            self.start()
        self.assertEqual(read_cycle(self.archive, job["cycleId"])["end"]["status"], "stopped")
