from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from server.cycle_history import read_cycle
from server.operation import AbbObservation, PlcObservation, Workcell
from server.operation_archive import OperationArchive


class LiveRecordingTests(unittest.TestCase):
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

    def robot(self, x, *, valid=True, state=None, interval=.2):
        self.now.return_value += interval
        self.wall.return_value += interval
        self.cell.observe("abb", AbbObservation(running=False, joints=[0] * 6, tcpM=[x, .8, .3], tcpValid=valid, goShuchu=state))

    def plc(self, **io):
        self.cell.observe("plc", PlcObservation(io=io, running=False))

    def test_a_new_robot_cycle_records_without_a_monitor_command(self):
        self.plc(**{"M0.0": 1, "I0.2": 0})
        self.robot(.1)
        self.plc(**{"M0.0": 1, "I0.2": 1})
        self.robot(.2, state=1)
        state = self.cell.status()
        self.assertNotIn("monitorJob", state)
        self.assertTrue(state["liveRunning"])
        self.assertEqual(state["liveCycleId"], f"LIVE-{round(self.wall.return_value * 1000)}-197001010808")
        observed = read_cycle(self.archive, state["liveCycleId"], include_trace=True)
        self.assertEqual([point["tcpM"][0] for point in observed["tracePoints"]], [.2])

    def test_replay_keeps_measured_tcp_points_at_fifty_millisecond_intervals(self):
        self.plc(**{"M0.0": 1, "I0.2": 0})
        self.robot(.1)
        self.assertFalse(self.cell.live_access()["traceRecording"])
        self.plc(**{"M0.0": 1, "I0.2": 1})
        self.robot(.2, state=1)
        self.assertTrue(self.cell.live_access()["traceRecording"])
        for x in (.2, .20002, .20004):
            self.robot(x, state=1, interval=.05)
        self.robot(0, valid=False, state=1, interval=.05)

        observed = read_cycle(self.archive, self.cell.status()["liveCycleId"], include_trace=True)
        self.assertEqual([point["tcpM"][0] for point in observed["tracePoints"]], [.2, .2, .20002, .20004])
