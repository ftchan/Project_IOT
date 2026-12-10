import math
import unittest

from server import simulation as sim


class WorkcellCycleTest(unittest.TestCase):
    def setUp(self):
        self.times = sim.PROCESS["timeline"]
        self.part = sim.PROCESS["workpiece"]

    def sample(self, seconds):
        return sim.frame(248, seconds)

    def test_missing_camera_sample_runs_the_ng_branch(self):
        number = 261
        captured = sim.frame(number, self.times["inspection"])
        shot, = captured["captures"]
        self.assertEqual(shot["result"], "ng")
        self.assertIsNone(shot["image"])
        self.assertFalse(captured["plc"]["glueGap"])
        self.assertTrue(captured["plc"]["io"][sim.VISION_SIGNALS["ng"]])
        self.assertTrue(captured["plc"]["io"][sim.VISION_SIGNALS["done"]])
        self.assertEqual(sim.summary(number)["destination"], "reject")

    def held_board(self, seconds):
        sample = self.sample(seconds)
        x, y, z = sample["abb"]["tcpM"]
        base = sim.PROCESS["robotBase"]
        heading = base["yaw"] + math.radians(sample["abb"]["joints"][0])
        offset = sim.PROCESS["robotGripOffset"]
        return (x + offset * math.cos(heading), y - sim.PROCESS["robotGripDrop"], z - offset * math.sin(heading))

    def test_each_board_starts_at_infeed_infrared_and_waits_for_pickup(self):
        t = self.times
        for number in (247, 248, 249):
            for time in (0, 1, t["infrared"], t["robotAtPick"]):
                plc = sim.frame(number, time)["plc"]
                self.assertEqual(plc["infeedTravel"], 0)
                self.assertTrue(plc["infrared"])
                self.assertTrue(plc["io"]["M4.7"])
        grasp = self.sample(t["robotGrasp"])
        self.assertFalse(grasp["plc"]["infrared"])
        self.assertFalse(grasp["plc"]["io"]["M4.7"])
        self.assertEqual(grasp["plc"]["infeedTravel"], 0)
        self.assertEqual(grasp["abb"]["opening"], sim.PROCESS["robotClosedOpening"])
        self.assertLess(math.dist(self.held_board(t["robotGrasp"]), self.part["infrared"]), 0.0001)
        approach = self.sample(t["robotAtPick"])
        self.assertAlmostEqual(approach["abb"]["opening"], 0.90)
        self.assertLess(math.dist(self.held_board(t["robotAtPick"]), self.part["infrared"]), 0.0001)

    def test_robot_centers_and_holds_board_under_the_nozzle_until_capture(self):
        t = self.times
        segment_ticks = sim.GLUE["segmentTicks"]
        self.assertEqual(len(segment_ticks), len(sim.GLUE["path"]) - 1)
        self.assertAlmostEqual(sum(segment_ticks), (t["dispenseEnd"] - t["dispenseStart"]) * sim.HZ)
        for index in range(len(segment_ticks) + 1):
            at = t["dispenseStart"] + sum(segment_ticks[:index]) / sim.HZ
            self.assertAlmostEqual(self.sample(at)["plc"]["glueProgress"], index / len(segment_ticks))
        for at in (t["dispenseAligned"], t["dispenseDwellEnd"]):
            self.assertLess(math.dist(self.held_board(at), sim.DISPENSE_CENTER), .0001)
            self.assertFalse(self.sample(at)["plc"]["dispensing"])
        self.assertEqual(self.held_board(t["dispenseEnd"]), self.held_board(t["dispenseRetracted"]))

        nozzle_x, nozzle_y, nozzle_z = sim.GLUE["nozzle"]
        nozzle_xz = (nozzle_x, nozzle_z)
        for index in range(round(t["dispenseStart"] * sim.HZ), round(t["dispenseEnd"] * sim.HZ)):
            at = index / sim.HZ
            sample = self.sample(at)
            self.assertTrue(sample["plc"]["dispensing"])
            self.assertEqual(sample["abb"]["opening"], sim.PROCESS["robotClosedOpening"])
            self.assertEqual(sample["captures"], [])
            offset = sample["plc"]["glueProgress"] * (len(sim.GLUE["path"]) - 1)
            segment = int(offset)
            start, end = sim.GLUE["path"][segment:segment + 2]
            dx, dz = [sim.mix(a, b, offset - segment) for a, b in zip(start, end)]
            x, y, z = self.held_board(at)
            angle = sim.PROCESS["robotBase"]["yaw"] + math.radians(sample["abb"]["joints"][0])
            coated = (x - dx * math.sin(angle) + dz * math.cos(angle),
                      z - dx * math.cos(angle) - dz * math.sin(angle))
            self.assertLess(math.dist(coated, nozzle_xz), .0001)
            self.assertGreater(nozzle_y, y + sim.GLUE["beadHeight"])
        self.assertEqual(self.sample(t["inspection"] - .1)["captures"], [])
        captured = self.sample(t["inspection"])
        self.assertEqual(len(captured["captures"]), 1)
        self.assertFalse(captured["plc"]["dispensing"])
        for at in (t["inspectionArrive"], t["inspection"], t["inspectionLeave"]):
            self.assertLess(math.dist(self.held_board(at), self.part["inspection"]), 0.0001)
            self.assertEqual(self.sample(at)["abb"]["opening"], sim.PROCESS["robotClosedOpening"])
        self.assertLess(math.dist(self.held_board(t["robotRelease"]), self.part["uvIn"]), 0.0001)
        self.assertEqual(self.sample(t["robotUvClear"])["plc"]["beltTravel"], 0)
        self.assertGreater(math.dist(self.held_board(t["robotUvClear"]), self.part["uvIn"]), 0.03)

    def test_workpiece_stays_centered_at_belt_height(self):
        thickness = sim.PROCESS["workpieceSize"][1]
        surface = sim.PROCESS["supportSurfaces"]
        for key in ("infeed", "infrared"):
            self.assertAlmostEqual(self.part[key][1] - thickness / 2, surface["infeed"])
            self.assertEqual(self.part[key][0], self.part["infeed"][0])
        for key in ("uvIn", "uvDwell", "gantryIn"):
            self.assertAlmostEqual(self.part[key][1] - thickness / 2, surface["uv"])
            self.assertEqual(self.part[key][2], self.part["uvIn"][2])

    def test_uv_lamp_requires_a_stationary_belt(self):
        t = self.times
        steps = [step["id"] for step in sim.PROCESS["steps"]]
        self.assertEqual(steps, ["infeed", "dispense", "inspect", "cure", "gantry"])
        paused = self.sample(t["uvStop"])["plc"]["beltTravel"]
        self.assertAlmostEqual(paused, math.dist(self.part["uvIn"], self.part["uvDwell"]), places=5)
        for index in range(round(t["uvStop"] * sim.HZ), round(t["uvResume"] * sim.HZ)):
            signals = self.sample(index / sim.HZ)["plc"]
            self.assertTrue(signals["uvLampOn"])
            self.assertEqual(signals["beltTravel"], paused)
        self.assertFalse(self.sample(t["uvResume"])["plc"]["uvLampOn"])
        self.assertFalse(self.sample(t["uvEnd"] - .1)["plc"]["io"]["M4.4"])
        arrived = self.sample(t["uvEnd"])["plc"]
        self.assertTrue(arrived["io"]["M4.4"])
        self.assertGreater(arrived["beltTravel"], paused)

    def test_slide_lowers_lifts_transfers_and_releases(self):
        t, positions = self.times, sim.PROCESS["gantry"]
        pickup = self.sample(t["gantryGrasp"])["plc"]
        self.assertFalse(pickup["io"]["M4.4"])
        lifted = self.sample(t["gantryLift"])["plc"]
        placed = self.sample(t["gantryRelease"])["plc"]
        released = self.sample(t["gantryRelease"] + .5)["plc"]
        self.assertEqual((pickup["gantryX"], pickup["gantryY"], pickup["gantryOpening"]),
                         (positions["pickX"], positions["pickY"], .12))
        self.assertEqual(lifted["gantryY"], positions["raisedY"])
        self.assertEqual((placed["gantryX"], placed["gantryY"]), (positions["dropX"], positions["dropY"]))
        self.assertGreater(released["gantryOpening"], placed["gantryOpening"])
