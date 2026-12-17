import asyncio
from base64 import b64decode
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import UUID, uuid4

import cv2
import numpy as np
from fastapi import BackgroundTasks, HTTPException
from starlette.requests import Request

from server.cycle_history import RoutingFeedback, cycle_list, cycle_record_page, history_router, read_cycle, record_feedback
from server.operation import (
    AbbObservation, BlueprintRunRequest, BlueprintSaveRequest, PlcObservation, Workcell, PROCESS,
    stop_active_level, stop_signal,
)
from server.operation_archive import OperationArchive
from server.operation_queries import StageEdge
from server.plc_collector import PlcCollectorManager, WebPlcSampler
from server.quality_announcement import inspection_trace
from server.speech_reply_config import AISettings, Configuration
from server.vision import COATED_CAPACITOR_REFERENCE, MAX_EDGE, SAMPLES, image_from_bytes, jpeg, locate, recipe, resized
from server.vision_api import (
    ManualVerdict, PresetOrder, PresetSettings, analyze, announce_simulated_capture, append_preset_photo, camera_capture,
    database, decide_manual_inspection, delete_preset_photo, evidence, list_sessions, manual_inspection_image, order_preset_photos,
    plc_handoff, preset_photo_evidence, read_manual_inspection, read_presets, read_session, report_preset_without_camera,
    initialize, manual_inspection_precheck, open_db, reset_preset_cycle,
    set_presets, simulation_evidence, stage_manual_inspection,
    submit_simulation_photo, upload_preset_photo,
)


def in_range_fixture():
    """Put a known 12 px bead on a reference photo for an isolated integration test."""
    config = recipe()
    image = resized(image_from_bytes(SAMPLES[1].read_bytes()), MAX_EDGE)
    _, matrix, _, _, outline = locate(image, image.shape[1::-1], config)
    mask = np.zeros(tuple(reversed(config["boardSizePx"])), np.uint8)
    cv2.polylines(mask, [outline.round().astype(np.int32)], True, 255, 12)
    image[cv2.warpPerspective(mask, matrix, image.shape[1::-1]) > 128] = (20, 24, 220)
    return cv2.imencode(".png", image)[1].tobytes()


class QualityTraceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.good = in_range_fixture()
        cls.bad = SAMPLES[2].read_bytes()

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        env = patch.dict(os.environ, {"IOT_VISION_DB": str(root / "vision.sqlite3")})
        env.start()
        self.addCleanup(env.stop)
        self.archive = OperationArchive(root / "operations.sqlite3")
        self.addCleanup(self.archive.close)
        self.cell = Workcell(root / "settings.json", self.archive)
        config = patch("server.quality_announcement.read_config", return_value=Configuration())
        config.start()
        self.addCleanup(config.stop)

    def plc(self, board, stage, elapsed, *, robot_inspecting=True):
        if self.cell.plc is None:
            self.abb(1, 1)
        sample = PlcObservation(io={"I0.0": 1}, running=True,
                                cycleId=board, stage=stage, elapsed=elapsed)
        self.cell.observe("plc", sample)
        if not self.cell.status()["liveRunning"]:
            self.abb(1, 0)
            self.abb(1, 1)
            self.cell.observe("plc", sample)

        if stage == "inspect" and robot_inspecting:
            self.abb(22, 4)

    def abb(self, line, state=None):
        self.cell.observe("abb", AbbObservation(running=True, joints=[line] * 6, tcpM=[0, 1, 0],
                                                line=line, program="PCB", opMode="AUTO", goShuchu=state))

    def camera_request(self, image=b"", during_upload=None, collector=None, local=True):
        async def receive():
            if during_upload:
                during_upload()
            return {"type": "http.request", "body": image or b"", "more_body": False}

        headers = [(b"host", b"localhost")]
        if image is not None:
            headers.append((b"content-type", b"image/png" if image.startswith(b"\x89PNG") else b"image/jpeg"))
        scope = {"type": "http", "client": ("127.0.0.1" if local else "192.0.2.1", 5000),
                 "app": SimpleNamespace(state=SimpleNamespace(workcell=self.cell, plc_collector=collector)),
                 "headers": headers}
        return Request(scope, receive)

    def snap(self, image, binding=None, request_id=None, during_upload=None, trigger_id=None, announce=False,
             collector=None, local=True):
        request = self.camera_request(image, during_upload, collector, local)

        async def capture():
            background = BackgroundTasks()
            saved = await camera_capture(request, background, binding, request_id, trigger_id)
            if announce:
                await background()
            return saved
        return asyncio.run(capture())

    def test_only_local_bound_camera_results_enter_the_live_plc_handoff(self):
        self.plc("camera-board", "infeed", 3)
        sample = self.cell.plc[0]
        self.cell.observe("plc", sample.model_copy(update={"io": {"Q1.5": 1, "M10.7": 0}}))
        self.abb(20, 4)
        collector = PlcCollectorManager(self.cell, self.cell.path.with_name("plc.json"))
        self.assertIsNone(self.cell.capture_context()["triggerId"])
        self.snap(self.good, collector=collector)
        self.assertIsNone(collector.vision_write_status())
        self.cell.observe("plc", sample.model_copy(update={"io": {"Q1.5": 0, "M10.7": 1}}))
        trigger = UUID(self.cell.capture_context()["triggerId"])
        self.snap(self.good, collector=collector, local=False)
        self.assertIsNone(collector.vision_write_status())
        shot = self.snap(self.good, trigger_id=trigger, collector=collector)
        self.assertEqual(collector.vision_write_status(), {
            "inspectionId": shot["id"], "state": "read-only", "verdict": "ok",
        })
        self.snap(self.good, trigger_id=trigger, collector=collector)
        snapshot = self.cell.snapshot()
        self.assertEqual(snapshot["qualityAnnouncements"], [])
        self.assertFalse(any(event["id"] == shot["id"] for event in snapshot["operationAnnouncements"]))

    def test_unreadable_photo_publishes_ng_and_writes_the_plc_ng_handshake(self):
        self.plc("camera-board", "inspect", 3)
        sample = self.cell.plc[0].model_copy(update={"io": {"I0.0": 1, "M10.7": 1}})
        self.cell.observe("plc", sample)
        collector = PlcCollectorManager(self.cell, self.cell.path.with_name("plc.json"))
        collector.config = collector.config.model_copy(update={"enabled": True, "accessMode": "read-write"})
        blank = cv2.imencode(".png", np.zeros((500, 500, 3), np.uint8))[1].tobytes()
        with patch("server.quality_announcement._suggestions", return_value={}):
            shot = self.snap(blank, collector=collector, announce=True)
        self.assertEqual(shot["captures"][0]["status"], "ng")
        event, = self.cell.snapshot()["qualityAnnouncements"]
        self.assertEqual(event["result"], "ng")
        self.assertIn("质检不合格。\nPCB 定位不可靠。", event["text"])
        self.assertEqual(collector.vision_write_status()["state"], "queued")
        client = Mock(write_allowed=True)
        sampler = WebPlcSampler(client)
        deadline = collector._service_vision(sampler, sample, collector.config)
        self.assertIsNotNone(deadline)
        client.write_vision_bits.assert_called_once_with({"M10.5": 0, "M10.6": 1})
        self.assertEqual(collector.vision_write_status()["state"], "waiting-done")
        with patch("server.plc_collector.time.monotonic", return_value=deadline):
            collector._service_vision(sampler, sample, collector.config)
        client.write_vision_bits.assert_called_with({"M10.4": 1})
        self.assertEqual(collector.vision_write_status()["state"], "sent")

    @patch("server.operation.time.monotonic", return_value=100.)
    def test_gantry_release_during_next_inspection_keeps_handoff_and_reset(self, clock):
        collector = PlcCollectorManager(self.cell, self.cell.path.with_name("plc.json"))
        collector.config = collector.config.model_copy(update={"enabled": True, "accessMode": "read-write"})
        bits = {"I0.0": 1, "Q8.4": 1, "Q1.7": 1, "M10.7": 0, "M10.4": 0, "M10.5": 0, "M10.6": 0}
        client = Mock(write_allowed=True)
        client.write_vision_bits.side_effect = bits.update
        sampler = WebPlcSampler(client)

        def poll(changes):
            bits.update(changes)
            sample = PlcObservation(io=bits.copy(), running=False)
            self.cell.observe("plc", sample)
            collector._service_vision(sampler, sample, collector.config)

        self.abb(20, 5)
        poll({})
        first = self.cell.status()["liveCycleId"]
        self.abb(21, 1)
        clock.return_value += 0.5
        self.abb(22, 2)
        second = self.cell.status()["liveCycleId"]
        self.assertNotEqual(first, second)
        poll({"Q8.4": 0, "Q1.7": 0})
        self.abb(23, 4)
        poll({"M10.7": 1})
        context = self.cell.capture_context()
        self.assertEqual(context["cycleId"], second)
        shot = self.snap(self.good, trigger_id=UUID(context["triggerId"]), collector=collector)
        self.assertEqual(shot["workpiece"], second)
        poll({"M10.7": 0})
        self.assertEqual(collector.vision_write_status()["state"], "waiting-done")
        self.assertEqual((bits["M10.5"], bits["M10.4"]), (1, 0))
        clock.return_value += 0.6
        poll({"Q1.7": 1})
        self.assertEqual(self.cell.capture_context()["triggerId"], context["triggerId"])
        self.assertEqual(self.cell.vision_target(), (second, context["token"]))
        self.assertEqual(self.cell.status()["liveStage"], "inspect")
        self.assertEqual((bits["M10.5"], bits["M10.4"]), (1, 0))
        clock.return_value += 0.5
        poll({})
        self.assertEqual(collector.vision_write_status()["state"], "sent")
        self.assertEqual((bits["M10.5"], bits["M10.4"]), (1, 1))
        clock.return_value += 0.99
        poll({})
        self.assertEqual((bits["M10.5"], bits["M10.4"]), (1, 1))
        clock.return_value += 0.02
        poll({})
        self.assertEqual([bits[k] for k in ("M10.4", "M10.5", "M10.6")], [0, 0, 0])
        self.assertEqual(collector.vision_write_status()["state"], "reset")
        status = plc_handoff(self.camera_request(collector=collector))
        self.assertEqual(status["expected"], {"M10.4": 0, "M10.5": 0, "M10.6": 0})
        self.assertEqual(status["verdict"], "ok")
        self.abb(24, 5)
        poll({})
        self.assertEqual(client.write_vision_bits.call_count, 3)
        older = read_cycle(self.archive, first)
        newer = read_cycle(self.archive, second)
        self.assertEqual((older["end"]["status"], older["captureCount"]), ("ok", 0))
        self.assertEqual((newer.get("end"), newer["captureCount"]), (None, 1))
        self.assertEqual(older["end"]["elapsed"], 1.1)

    def test_switch_to_manual_expires_the_automatic_camera_trigger(self):
        self.plc("automatic-board", "infeed", 3)
        robot = self.cell.abb[0].model_copy(update={"goShuchu": 4})
        self.cell.observe("abb", robot)
        collector = PlcCollectorManager(self.cell, self.cell.path.with_name("plc.json"))
        plc = self.cell.plc[0].model_copy(update={"io": {"I0.0": 1, "M10.7": 1}})
        self.cell.observe("plc", plc)
        trigger = UUID(self.cell.capture_context()["triggerId"])
        self.cell.observe("abb", robot.model_copy(update={"opMode": "MANR"}))
        self.assertIsNone(self.cell.capture_context()["triggerId"])

        with self.assertRaises(HTTPException) as expired:
            asyncio.run(stage_manual_inspection(self.camera_request(self.good, collector=collector), trigger))
        self.assertEqual(expired.exception.status_code, 409)
        self.assertIsNone(collector.vision_write_status())

    def test_bound_and_standalone_photos_only_send_matching_trace(self):
        self.plc("A", "dispense", 1)
        self.abb(21)
        sample = self.cell.plc[0]
        def light(on, output=False):
            io = {"I0.0": 1, "M10.7": int(on), "Q1.5": int(output)}
            self.cell.observe("plc", sample.model_copy(update={"io": io, "stage": "inspect"}))

        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="test"))
        with patch("server.quality_announcement.read_config", return_value=config), patch(
            "server.quality_announcement.request_completion",
            return_value=('{"qualityAdvice":"复核0.35mm胶宽","robotFinding":"拍照前已记录点胶轨迹","robotAdvice":"核对相机位走位"}', "stop"),
        ) as completion:
            light(True)
            self.assertIsNone(self.cell.snapshot()["liveCaptureId"])
            self.abb(22, 4)
            first = self.cell.snapshot()["liveCaptureId"]
            self.assertIsNotNone(first)
            light(False)
            light(True, True)
            self.assertEqual(self.cell.snapshot()["liveCaptureId"], first)
            auto = self.snap(self.good, trigger_id=UUID(first), announce=True)
            self.assertEqual(self.snap(self.bad, trigger_id=UUID(first), announce=True)["id"], auto["id"])
            self.assertFalse(self.cell.snapshot()["qualityAnnouncements"][-1]["speechInOperationFeed"])
            payload = json.loads(completion.call_args.args[2])
            self.assertEqual(payload["inspection"]["status"], "ok")
            self.assertEqual(payload["trajectory"]["points"][0]["line"], 21)
            self.assertEqual(completion.call_count, 1)
            automatic, = self.cell.snapshot()["qualityAnnouncements"]

            light(False)
            self.cell = Workcell(self.cell.path.with_name("standalone.json"), self.archive)
            self.assertEqual(self.cell.capture_context()["mode"], "standalone")
            self.snap(self.bad, announce=True)
            payload = json.loads(completion.call_args.args[2])
            self.assertEqual(set(payload), {"inspection"})
        manual, = self.cell.snapshot()["qualityAnnouncements"]
        self.assertIn("质检合格。\n胶路覆盖率", automatic["text"])
        self.assertIn("拍照前已记录点胶轨迹", automatic["text"])
        self.assertIn("复核0.35 毫米胶宽", automatic["text"])
        self.assertNotIn("机器人", manual["text"])
        self.assertNotIn("走位", manual["text"])
        self.assertTrue(manual["imageUrl"].endswith("/2/image"))
        self.assertTrue(manual["annotationUrl"].endswith("/2/overlay?combined=true"))
        self.assertEqual(manual["analysisSource"], "deepseek")

    def test_manual_precheck_only_reads_pending_photo_and_never_selects_a_preset(self):
        self.cell.observe("abb", AbbObservation(running=False, joints=[0] * 6, tcpM=[0, 1, 0], opMode="MANR", goShuchu=0))
        request = self.camera_request()
        asyncio.run(upload_preset_photo(self.camera_request(self.good), "ok"))
        set_presets(request, PresetSettings(enabled=True))
        raw = (SAMPLES[2].parent / "inspection-gallery" / "NG-02-绿电容缺胶.png").read_bytes()
        trigger = uuid4()
        pending = asyncio.run(stage_manual_inspection(self.camera_request(raw), trigger, "standalone"))
        report = manual_inspection_precheck(request, trigger)
        self.assertIn("绿色电容右侧疑似断胶", report["text"])
        self.assertIn("请质量人员复核", report["text"])
        self.assertNotIn("不合格", report["text"])
        self.assertTrue(b64decode(report["overlay"].split(",")[1]).startswith(b"\xff\xd8"))
        self.assertEqual(read_manual_inspection(request, trigger), pending)
        self.assertEqual(self.cell.snapshot()["qualityAnnouncements"], [])
        with database() as db:
            for table in ("sessions", "captures", "camera_requests", "inspection_preset_photo_cursor"):
                self.assertEqual(db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], 0, table)
        saved = decide_manual_inspection(request, BackgroundTasks(), trigger, ManualVerdict(verdict="ok"))
        shot, = saved["captures"]
        self.assertEqual((shot["status"], shot["evidenceSource"], shot["judgmentSource"]), ("ok", "preset", "operator"))
        self.assertEqual(evidence(saved["id"], 2, "original").body, raw)
        self.assertEqual(evidence(saved["id"], 2, "image").body, self.good)
        with self.assertRaises(HTTPException) as closed:
            manual_inspection_precheck(request, trigger)
        self.assertEqual(closed.exception.status_code, 409)

    def test_manual_precheck_requires_actual_manual_camera_frame(self):
        request = self.camera_request()
        asyncio.run(upload_preset_photo(self.camera_request(self.good), "ok"))
        set_presets(request, PresetSettings(enabled=True))
        for manual, image in [(False, self.good), (True, None)]:
            trigger = uuid4()
            context = {**self.cell.capture_context(), "manualReview": manual}
            with patch.object(self.cell, "capture_context", return_value=context):
                asyncio.run(stage_manual_inspection(self.camera_request(image), trigger, "standalone"))
                with self.assertRaises(HTTPException) as rejected:
                    manual_inspection_precheck(request, trigger)
                self.assertEqual(rejected.exception.status_code, 409)

    def test_manual_panel_capture_archives_both_photos_and_sends_the_selected_preset(self):
        self.cell.observe("abb", AbbObservation(running=False, joints=[0] * 6, tcpM=[0, 1, 0], opMode="MANR", goShuchu=0))
        context = self.cell.capture_context()
        self.assertTrue(context["manualReview"])
        self.assertIsNone(context["triggerId"])
        with self.assertRaises(HTTPException) as direct:
            self.snap(self.good)
        self.assertEqual(direct.exception.status_code, 409)

        presets = {"ok": self.good, "ng": self.bad}
        for verdict, photo in presets.items():
            asyncio.run(upload_preset_photo(self.camera_request(photo), verdict))
        set_presets(self.camera_request(), PresetSettings(enabled=True))
        config = Configuration(ai=AISettings(apiUrl="https://api.deepseek.com", model="deepseek-v4-pro"))
        with patch("server.quality_announcement.read_config", return_value=config), patch(
            "server.quality_announcement.request_completion",
            return_value=('{"qualityFinding":"预设图可见胶路边缘","qualityAdvice":"于北京时间8:05核对胶路边界"}', "stop"),
        ) as completion:
            for verdict, original in (("ok", self.bad), ("ng", self.good)):
                with self.subTest(verdict=verdict):
                    request = self.camera_request(original)
                    inspection = uuid4()
                    pending = asyncio.run(stage_manual_inspection(request, inspection, context["token"]))
                    self.assertEqual(read_manual_inspection(request, inspection), pending)
                    self.assertEqual(manual_inspection_image(request, inspection).body, original)
                    background = BackgroundTasks()
                    saved = decide_manual_inspection(request, background, inspection, ManualVerdict(verdict=verdict))
                    self.assertEqual(decide_manual_inspection(request, background, inspection, ManualVerdict(verdict=verdict)), saved)
                    shot, = read_session(saved["id"])["captures"]
                    self.assertEqual((shot["status"], shot["judgmentSource"], shot["bindingSource"]),
                                     (verdict, "operator", "standalone"))
                    self.assertTrue(shot["originalImageUrl"].endswith("/2/original"))
                    self.assertEqual(evidence(saved["id"], 2, "original").body, original)
                    self.assertEqual(evidence(saved["id"], 2, "image").body, presets[verdict])
                    asyncio.run(background())
                    settings, _, content = completion.call_args.args
                    self.assertEqual(settings.model, "deepseek-flash")
                    self.assertEqual(json.loads(content[0]["text"])["operatorVerdict"], verdict)
                    media, encoded = content[1]["image_url"]["url"].split(",", 1)
                    uploaded = b64decode(encoded)
                    self.assertEqual(media, "data:image/jpeg;base64")
                    self.assertEqual(uploaded, jpeg(image_from_bytes(presets[verdict])))
                    self.assertLess(len(uploaded), len(presets[verdict]))
                    self.assertEqual(max(image_from_bytes(uploaded).shape[:2]), 1440)
                    event = self.cell.snapshot()["qualityAnnouncements"][-1]
                    self.assertEqual(event["analysisSource"], "deepseek")
                    self.assertIn("图像可见胶路边缘", event["text"])
                    self.assertIn("于8点5分核对胶路边界", event["text"])
                    self.assertNotIn("预设图", event["text"])
                    self.assertNotIn("北京时间", event["text"])
        self.assertEqual(completion.call_count, 2)

        set_presets(self.camera_request(), PresetSettings(enabled=False))
        request = self.camera_request(self.good)
        inspection = uuid4()
        asyncio.run(stage_manual_inspection(request, inspection, context["token"]))
        self.assertIn("未见明显胶路异常", manual_inspection_precheck(request, inspection)["text"])
        saved = decide_manual_inspection(request, BackgroundTasks(), inspection, ManualVerdict(verdict="ng"))
        shot, = saved["captures"]
        self.assertEqual((shot["status"], shot["liveAnalysis"]["status"]), ("ng", "ok"))
        self.assertEqual(evidence(saved["id"], 2, "image").body, self.good)

    def test_preset_galleries_track_manual_and_automatic_photo_order_separately(self):
        request = self.camera_request(None)
        second_ok = COATED_CAPACITOR_REFERENCE.read_bytes()
        second_ng = (SAMPLES[2].parent / "inspection-preset-ng.png").read_bytes()
        groups = {"ok": (self.good, second_ok), "ng": (self.bad, second_ng)}
        for verdict, images in groups.items():
            for position, image in enumerate(images, 1):
                asyncio.run(append_preset_photo(self.camera_request(image), verdict, f"{verdict}-{position}.png"))
        settings = set_presets(request, PresetSettings(enabled=True))
        ok_a, ok_b = (item["id"] for item in settings["galleries"]["ok"])
        ng_a, ng_b = (item["id"] for item in settings["galleries"]["ng"])
        reordered = order_preset_photos(request, "ok", PresetOrder(ids=[ok_b, ok_a]))
        self.assertEqual([item["filename"] for item in reordered["galleries"]["ok"]], ["ok-2.png", "ok-1.png"])
        with self.assertRaises(HTTPException) as incomplete:
            order_preset_photos(request, "ok", PresetOrder(ids=[ok_b, ok_b]))
        self.assertEqual(incomplete.exception.status_code, 409)
        self.assertEqual(preset_photo_evidence(request, "ok", "image", ok_a).body, self.good)

        panel = {"mode": "standalone", "token": "standalone", "cycleId": None, "elapsed": None, "manualReview": False}
        plc = {"mode": "bound", "token": "work-visit", "cycleId": "gallery-board", "elapsed": 4}

        def choose_panel(expected_id, verdict):
            trigger = uuid4()
            with patch.object(self.cell, "capture_context", return_value=panel):
                pending = asyncio.run(stage_manual_inspection(request, trigger, "standalone"))
                self.assertIsNone(pending["imageUrl"])
                self.assertTrue(pending["presetImages"][verdict].endswith(expected_id))
                self.assertEqual(read_manual_inspection(request, trigger), pending)
                result = decide_manual_inspection(request, BackgroundTasks(), trigger, ManualVerdict(verdict=verdict))
                self.assertEqual(decide_manual_inspection(request, BackgroundTasks(), trigger, ManualVerdict(verdict=verdict)), result)
                self.assertTrue(read_manual_inspection(request, trigger)["decided"])
                self.assertNotIn("originalImageUrl", result["captures"][0])
                self.assertEqual(result["captures"][0]["presetPhotoId"], expected_id)
                return result["id"]

        first = choose_panel(ok_b, "ok")
        self.assertEqual(evidence(first, 2, "image").body, second_ok)
        announce_simulated_capture(self.cell, {"board": "gallery-simulation", "decision": "ok", "capturedMs": 1700000001000})
        self.assertEqual(read_session(list_sessions("gallery-simulation")["sessions"][0]["id"])["captures"][0]["presetPhotoId"], ok_b)

        trigger = uuid4()
        with patch.object(self.cell, "capture_context", return_value={**plc, "manualReview": True, "triggerId": str(trigger)}):
            photo = asyncio.run(stage_manual_inspection(self.camera_request(self.good), trigger))
            self.assertTrue(photo["presetImages"]["ng"].endswith(ng_a))
            with self.assertRaises(HTTPException) as plc_precheck:
                manual_inspection_precheck(request, trigger)
            self.assertEqual(plc_precheck.exception.status_code, 409)
            self.assertEqual(read_manual_inspection(request, trigger), photo)
            picked = decide_manual_inspection(request, BackgroundTasks(), trigger, ManualVerdict(verdict="ng"))
        self.assertEqual(picked["captures"][0]["presetPhotoId"], ng_a)
        self.assertEqual(evidence(picked["id"], 2, "original").body, self.good)

        def take_automatic(verdict, revision, image, trigger=None):
            trigger = trigger or uuid4()
            with patch.object(self.cell, "capture_context", return_value={**plc, "automatic": True, "triggerId": str(trigger)}):
                result = self.snap(self.good, trigger_id=trigger)
            shot, = result["captures"]
            self.assertEqual((shot["status"], shot["presetPhotoId"]), (verdict, revision))
            self.assertEqual(evidence(result["id"], 2, "image").body, image)
            self.assertEqual(evidence(result["id"], 2, "original").body, self.good)
            return result

        take_automatic("ng", ng_a, self.bad)
        take_automatic("ok", ok_b, second_ok)
        choose_panel(ng_b, "ng")
        choose_panel(ok_a, "ok")
        take_automatic("ok", ok_a, self.good)
        take_automatic("ng", ng_b, second_ng)
        take_automatic("ok", ok_b, second_ok)
        take_automatic("ok", ok_a, self.good)

        choose_panel(ok_b, "ok")
        reordered = order_preset_photos(request, "ok", PresetOrder(ids=[ok_a, ok_b]))
        choose_panel(ok_a, "ok")
        take_automatic("ng", ng_a, self.bad)
        before_reset = take_automatic("ok", ok_a, self.good)
        with self.assertRaises(HTTPException) as remote:
            reset_preset_cycle(self.camera_request(local=False))
        self.assertEqual(remote.exception.status_code, 403)
        self.assertEqual(reset_preset_cycle(request), reordered)
        choose_panel(ok_b, "ok")
        take_automatic("ng", ng_a, self.bad)
        take_automatic("ok", ok_a, self.good)
        self.assertEqual(read_session(before_reset["id"]), before_reset)

        trigger = uuid4()
        take_automatic("ok", ok_b, second_ok)
        old = take_automatic("ng", ng_b, second_ng, trigger)
        reset_preset_cycle(request)
        self.assertEqual(take_automatic("ng", ng_b, second_ng, trigger), old)
        take_automatic("ng", ng_a, self.bad)
        take_automatic("ok", ok_a, self.good)

        set_presets(request, PresetSettings(enabled=False))
        set_presets(request, PresetSettings(enabled=True))
        choose_panel(ok_a, "ok")
        take_automatic("ng", ng_a, self.bad)
        take_automatic("ok", ok_a, self.good)

        delete_preset_photo(request, "ok", ok_b)
        self.assertEqual(evidence(first, 2, "image").body, second_ok)
        self.assertEqual([item["id"] for item in read_presets(request)["galleries"]["ok"]], [ok_a])

    def test_inspection_trace_keeps_statistics_and_stage_boundaries_at_higher_density(self):
        start_ms = 1_800_000_000_000
        stamp = datetime.fromtimestamp((start_ms + 19_950) / 1000, timezone.utc)
        rows = [("A", "dispense" if index < 350 else "inspect", index / 20, start_ms + index * 50, index)
                for index in range(401)]
        rows += [("B", "dispense", 0, start_ms, 0), ("A", "infeed", 0, start_ms - 1, 0)]
        with self.archive.database() as db:
            db.executemany("""
                INSERT INTO operation_trace(cycle_id, stage, elapsed, observed_ms, x_um, y_um, z_um, line)
                VALUES (?, ?, ?, ?, ?, 0, 0, 10)
            """, rows)

        trace = inspection_trace(self.archive, "A", start_ms, stamp.isoformat())
        self.assertEqual((trace["sampleCount"], trace["sentPointCount"], trace["pointsTruncated"]), (400, 256, True))
        self.assertEqual({stage["stage"]: stage["sampleCount"] for stage in trace["stages"]},
                         {"dispense": 350, "inspect": 50})
        times = [point["elapsedSeconds"] for point in trace["points"]]
        self.assertEqual((times[0], times[-1]), (0, 19.95))
        self.assertTrue({17.45, 17.5}.issubset(times))

    def test_manual_plc_request_does_not_create_an_inspection_or_a_workpiece_record(self):
        manual = AbbObservation(running=True, joints=[0] * 6, tcpM=[0, 1, 0], line=1, opMode="MANR", goShuchu=4)
        self.cell.observe("abb", manual)
        plc = PlcObservation(io={"M10.7": 1, "Q1.5": 1, stop_signal: 1 - stop_active_level}, running=False)
        self.cell.observe("plc", plc)
        self.assertEqual(self.cell.capture_context()["mode"], "standalone")
        self.assertIsNone(self.cell.capture_context()["triggerId"])
        self.assertIsNone(self.cell.vision_target())
        self.assertIsNone(plc_handoff(self.camera_request())["cycleId"])
        self.cell.observe("plc", plc.model_copy(update={"io": {stop_signal: stop_active_level}}))
        self.assertIsNone(self.cell.status()["liveEnd"])
        with self.archive.database() as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM operation_samples").fetchone()[0], 0)

    def test_presets_save_auto_and_simulated_photos_and_keep_historical_bytes(self):
        request = self.camera_request()
        empty = {"ok": None, "ng": None}
        self.assertEqual(read_presets(request)["photos"], empty)
        settings = set_presets(request, PresetSettings(enabled=True))
        self.assertTrue(settings["enabled"])
        self.assertEqual(settings["photos"], empty)

        settings = asyncio.run(upload_preset_photo(self.camera_request(self.good), "ng"))
        self.assertTrue(settings["reference"]["glueLocated"])
        sample = settings["photos"]["ng"]
        self.assertTrue(sample["glueLocated"])
        self.assertEqual(sample["status"], "ok")
        coverage = next(check for check in sample["checks"] if check["key"] == "coverage")
        self.assertEqual(coverage["state"], "pass")
        self.assertGreaterEqual(coverage["value"], coverage["minimum"])
        self.assertEqual(len(settings["reference"]["regions"]), 2)
        self.assertEqual(read_presets(request)["photos"]["ng"], sample)

        self.plc("preset-board", "inspect", 3)
        plc = self.cell.plc[0].model_copy(update={"io": {"I0.0": 1, "M10.7": 1}})
        self.cell.observe("plc", plc)
        ordinary = self.snap(self.good)
        self.assertEqual(evidence(ordinary["id"], 2, "image").body, self.good)
        self.assertNotIn("evidenceSource", ordinary["captures"][0])

        ok_photo = COATED_CAPACITOR_REFERENCE.read_bytes()
        asyncio.run(upload_preset_photo(self.camera_request(ok_photo), "ok"))
        collector = PlcCollectorManager(self.cell, self.cell.path.with_name("plc.json"))
        trigger = UUID(self.cell.capture_context()["triggerId"])
        background = BackgroundTasks()
        missing = report_preset_without_camera(self.camera_request(collector=collector), background, trigger)["inspection"]
        self.assertTrue(missing["captures"][0]["sampleOnly"])
        self.assertEqual(evidence(missing["id"], 2, "image").body, self.good)
        self.assertIsNone(collector.vision_write_status())
        asyncio.run(background())
        sample = self.cell.snapshot()["qualityAnnouncements"][-1]
        self.assertTrue(sample["sampleOnly"])
        self.assertTrue(sample["text"].startswith("图像检测"))
        self.assertNotRegex(sample["text"], "仿真|样图|实拍|现场照片")
        automatic = self.snap(self.good, trigger_id=trigger, announce=True, collector=collector)
        capture, = automatic["captures"]
        self.assertEqual((capture["status"], capture["evidenceSource"]), ("ng", "preset"))
        self.assertEqual(capture["presetAnalysis"]["status"], "ok")
        self.assertNotIn("liveAnalysis", capture)
        self.assertEqual(collector.vision_write_status()["verdict"], "ng")
        self.assertEqual(evidence(automatic["id"], 2, "image").body, self.good)
        live_event = self.cell.snapshot()["qualityAnnouncements"][-1]
        self.assertIn("质检判定为不合格。\n图像检测合格。\n胶路覆盖率", live_event["text"])

        announce_simulated_capture(self.cell, {"board": "simulated-board", "decision": "ng", "capturedMs": 1700000000000})
        archived, = list_sessions("simulated-board")["sessions"]
        self.assertEqual((archived["source"], archived["result"]), ("simulation", "ng"))
        self.assertEqual(read_session(archived["id"])["captures"][0]["presetAnalysis"]["status"], "ok")
        self.assertEqual(evidence(archived["id"], 2, "image").body, self.good)
        event = self.cell.snapshot()["qualityAnnouncements"][-1]
        self.assertEqual(event["id"], archived["id"])
        self.assertIn("作业判定为不合格。\n图像检测合格。\n胶路覆盖率", event["text"])
        self.assertIn("胶宽中位值", event["text"])

        asyncio.run(upload_preset_photo(self.camera_request(self.bad), "ng"))
        settings = set_presets(request, PresetSettings(enabled=False))
        self.assertFalse(settings["enabled"])
        self.assertEqual(preset_photo_evidence(request, "ok", "image").body, ok_photo)
        self.assertEqual(preset_photo_evidence(request, "ng", "image").body, self.bad)
        for index, (verdict, expected_photo) in enumerate((("ng", self.bad), ("ok", ok_photo))):
            board = f"simulated-after-disable-{verdict}"
            announce_simulated_capture(self.cell, {"board": board, "decision": verdict, "capturedMs": 1700000001000 + index})
            saved, = list_sessions(board)["sessions"]
            self.assertEqual((saved["source"], saved["result"]), ("simulation", verdict))
            self.assertEqual(evidence(saved["id"], 2, "image").body, expected_photo)
            snapshot = self.cell.snapshot()
            event = snapshot["qualityAnnouncements"][-1]
            self.assertEqual((event["id"], event["evidenceSource"]), (saved["id"], "preset"))
            capture = read_session(saved["id"])["captures"][0]
            simulated = "合格" if verdict == "ok" else "不合格"
            detected = "合格" if capture["presetAnalysis"]["status"] == "ok" else "不合格"
            intro = (f"质检{simulated}。\n" if simulated == detected else
                     f"作业判定为{simulated}。\n图像检测{detected}。\n")
            self.assertTrue(event["text"].startswith(intro))
            self.assertTrue(event["text"][len(intro):])
            self.assertEqual(event["analysisSource"], "local")
            self.assertFalse(event["speechInOperationFeed"])
            self.assertFalse(any(item["id"] == saved["id"] for item in snapshot["operationAnnouncements"]))
        self.assertEqual(preset_photo_evidence(request, "reference", "image").body, ok_photo)
        self.assertEqual(evidence(automatic["id"], 2, "image").body, self.good)
        self.assertEqual(evidence(archived["id"], 2, "image").body, self.good)
        self.assertEqual(self.snap(self.good, trigger_id=trigger)["id"], automatic["id"])
        ordinary = self.snap(self.good)
        self.assertEqual(evidence(ordinary["id"], 2, "image").body, self.good)
        self.assertEqual(ordinary["captures"][0]["bindingSource"], "plc")
        self.assertNotIn("evidenceSource", ordinary["captures"][0])
        self.assertEqual(set_presets(request, PresetSettings(enabled=True))["photos"], settings["photos"])

    def test_automatic_preset_upgrade_and_restart_preserve_progress(self):
        for verdict, expected in (("ng", 0), ("ok", 1)):
            path = self.cell.path.with_name(f"legacy-{verdict}.sqlite3")
            with open_db(path) as db:
                db.execute("CREATE TABLE automatic_preset_cursor (id INTEGER PRIMARY KEY, next_verdict TEXT)")
                db.execute("INSERT INTO automatic_preset_cursor VALUES (1, ?)", (verdict,))
            initialize(path)
            with open_db(path) as db:
                self.assertEqual(db.execute("SELECT next_step FROM automatic_preset_cursor").fetchone()[0], expected)
                db.execute("UPDATE automatic_preset_cursor SET next_step = 2")
            initialize.__wrapped__(path)
            with open_db(path) as db:
                self.assertEqual(db.execute("SELECT next_step FROM automatic_preset_cursor").fetchone()[0], 2)

    def test_live_automatic_presets_advance_once_per_camera_trigger(self):
        request = self.camera_request()
        collector = PlcCollectorManager(self.cell, self.cell.path.with_name("plc.json"))

        def open_visit(board):
            self.plc(board, "inspect", 3)
            plc = self.cell.plc[0].model_copy(update={"io": {"I0.0": 1, "M10.7": 1}})
            self.cell.observe("plc", plc)
            return UUID(self.cell.capture_context()["triggerId"])

        def finish_visit(verdict):
            self.abb(42, 6 if verdict == "ng" else 5)
            self.abb(43, 1)

        set_presets(request, PresetSettings(enabled=True))
        asyncio.run(upload_preset_photo(self.camera_request(self.good), "ok"))
        trigger = open_visit("missing-preset")
        fallback = self.snap(self.good, trigger_id=trigger, collector=collector)
        self.assertEqual(fallback["captures"][0]["status"], "ok")
        self.assertNotIn("evidenceSource", fallback["captures"][0])
        finish_visit("ok")
        asyncio.run(upload_preset_photo(self.camera_request(self.bad), "ng"))

        for index, (verdict, live_photo, preset_photo) in enumerate((
            ("ng", self.good, self.bad), ("ok", self.bad, self.good), ("ok", self.bad, self.good),
            ("ng", self.good, self.bad),
        )):
            with self.subTest(index=index, verdict=verdict):
                trigger = open_visit(f"preset-cycle-{index}")
                if index == 0:
                    previous_write = collector.vision_write_status()
                    self.snap(self.good, collector=collector)
                    self.assertEqual(collector.vision_write_status(), previous_write)
                    with self.assertRaises(HTTPException) as empty:
                        self.snap(b"", trigger_id=trigger, collector=collector)
                    self.assertEqual(empty.exception.status_code, 422)
                    self.assertEqual(collector.vision_write_status(), previous_write)
                    with self.assertRaises(HTTPException) as remote:
                        self.snap(self.good, trigger_id=trigger, collector=collector, local=False)
                    self.assertEqual(remote.exception.status_code, 403)
                with patch("server.vision_api.analyze", side_effect=AssertionError("不分析现场照片")):
                    with ThreadPoolExecutor(max_workers=2) as pool:
                        first, retry = pool.map(
                            lambda _: self.snap(live_photo, trigger_id=trigger, collector=collector), range(2),
                        )
                self.assertEqual(first["id"], retry["id"])
                capture, = first["captures"]
                self.assertEqual((capture["status"], capture["judgmentSource"]), (verdict, "automatic-preset"))
                self.assertEqual(capture["presetAnalysis"]["status"], verdict)
                self.assertTrue(capture["checks"])
                self.assertEqual(evidence(first["id"], 2, "image").body, preset_photo)
                self.assertEqual(evidence(first["id"], 2, "original").body, live_photo)
                self.assertEqual(collector.vision_write_status()["verdict"], verdict)
                self.assertEqual(plc_handoff(self.camera_request(collector=collector))["verdict"], verdict)
                finish_visit(verdict)

        set_presets(request, PresetSettings(enabled=False))
        trigger = open_visit("disabled-preset")
        real = self.snap(self.good, trigger_id=trigger, collector=collector)
        self.assertEqual(real["captures"][0]["status"], "ok")
        self.assertNotIn("evidenceSource", real["captures"][0])
        finish_visit("ok")

        set_presets(request, PresetSettings(enabled=True))
        trigger = open_visit("re-enabled-preset")
        reenabled = self.snap(self.good, trigger_id=trigger, collector=collector)
        self.assertEqual(reenabled["captures"][0]["status"], "ng")

    def test_robot_placement_is_archived_even_without_an_inspection_photo(self):
        for state, result, destination in [(5, "ok", "finished"), (6, "ng", "reject")]:
            with self.subTest(state=state):
                board = "PCB-" + result.upper()
                self.plc(board, "infeed", 0)
                self.abb(41, 4)
                self.cell.observe("plc", PlcObservation(
                    io={"I0.0": 1, "I3.6": 1},
                    running=True, cycleId=board, stage="inspect", elapsed=7,
                ))
                self.assertIsNone(self.cell.status()["liveEnd"])
                self.abb(42, state)
                self.assertIsNone(self.cell.status()["liveEnd"])
                self.abb(43, 1)
                cycle = read_cycle(self.archive, board)
                self.assertEqual((cycle["result"], cycle["destination"]), (result, destination))
                self.assertEqual(cycle["end"]["status"], result)
                self.assertAlmostEqual(cycle["end"]["elapsed"], 7, delta=.05)
                self.assertEqual(cycle["captureCount"], 0)
                self.assertEqual(cycle_list(self.archive, 10, board)[0]["end"], cycle["end"])

    def test_simulation_publishes_each_photo_with_its_opencv_verdict(self):
        ordered = [("abb_inspect_camera", None), ("abb_route_after_inspection", "ng"),
                   ("abb_inspect_camera", None), ("abb_route_after_inspection", "ok")]
        self.cell.set_io_debug(True)
        self.cell.save_blueprint(BlueprintSaveRequest(blueprint={"steps": [
            {"id": str(i), "kind": kind, "label": kind, "duration": 1, "inspectionMode": mode}
            for i, (kind, mode) in enumerate(ordered)]}))
        with patch("server.operation.time.monotonic", return_value=100) as clock:
            self.cell.control_blueprint_run(BlueprintRunRequest(action="start"))
            self.cell.pulse_simulated_start()
            clock.return_value = 100.8
            first = self.cell.take_simulated_inspections()
            clock.return_value = 103.28
            second = self.cell.take_simulated_inspections()
            clock.return_value = 104.9
            self.assertEqual(self.cell.take_simulated_inspections(), [])
        self.assertEqual([job["decision"] for job in first + second], ["ng", "ok"])
        with patch("server.quality_announcement.read_config", return_value=Configuration()):
            for job, data in zip(first + second, (self.bad, self.good)):
                self.cell.request_simulation_photo(job)
                capture_id = UUID(self.cell.snapshot()["simulationCaptureId"])
                background = BackgroundTasks()
                uploaded = asyncio.run(submit_simulation_photo(self.camera_request(data), background, capture_id))
                self.assertTrue(uploaded["accepted"])
                asyncio.run(background())
        events = self.cell.snapshot()["qualityAnnouncements"]
        self.assertEqual([event["result"] for event in events], ["ng", "ok"])
        self.assertEqual(simulation_evidence("ng", "image").body, SAMPLES[2].read_bytes())
        for event in events:
            self.assertTrue(event["annotationUrl"].endswith("/overlay?combined=true"))
            self.assertEqual(len(event["checks"]), 10)
            self.assertFalse(event["speechInOperationFeed"])
            self.assertFalse(any(item["id"] == event["id"] for item in self.cell.snapshot()["operationAnnouncements"]))
            self.assertNotEqual(simulation_evidence(event["result"], "overlay", combined=True).body,
                                simulation_evidence(event["result"], "image").body)
        self.assertEqual(evidence(events[0]["id"], 2, "image").body, self.bad)
        self.assertEqual(evidence(events[1]["id"], 2, "image").body, self.good)
        full = image_from_bytes(simulation_evidence("ng", "overlay", combined=True).body)
        detail = image_from_bytes(simulation_evidence("ng", "overlay", combined=True, detail=True).body)
        self.assertLess(detail.shape[0] * detail.shape[1], full.shape[0] * full.shape[1] / 3)
        self.assertIn("22像素", events[0]["text"])
        self.assertIn("质检合格", events[1]["text"])

    def test_simulation_camera_timeout_reports_missing_photo_instead_of_a_sample(self):
        self.cell.set_io_debug(True)
        job = {"board": "simulation-without-image", "decision": "ok", "capturedMs": 1700000000000}
        with patch("server.operation.time.monotonic", return_value=100) as clock:
            self.cell.request_simulation_photo(job)
            capture_id = self.cell.snapshot()["simulationCaptureId"]
            self.assertIsNotNone(capture_id)
            self.assertFalse(self.cell.expire_simulation_photos())
            clock.return_value = 109
            expired, = self.cell.expire_simulation_photos()
            self.assertIsNone(self.cell.take_simulation_photo(capture_id))
        announce_simulated_capture(self.cell, expired)
        event, = self.cell.snapshot()["qualityAnnouncements"]
        self.assertEqual(event["imageUrl"], "")
        self.assertIn("暂无可用检测图像", event["text"])

    def test_blueprint_waits_at_inspection_for_the_simulated_camera_request(self):
        self.cell.set_io_debug(True)
        self.cell.save_blueprint(BlueprintSaveRequest(blueprint={"steps": [
            {"id": "inspect", "kind": "abb_inspect_camera", "label": "拍照", "duration": 1},
            {"id": "route", "kind": "abb_route_after_inspection", "label": "质检分流", "duration": 4},
        ]}))
        with patch("server.operation.time.monotonic", return_value=100) as clock:
            self.cell.set_io_override("M10.7", False)
            self.cell.control_blueprint_run(BlueprintRunRequest(action="start"))
            self.cell.pulse_simulated_start()
            clock.return_value = 102
            self.assertEqual(self.cell.take_simulated_inspections(), [])
            run = self.cell.status()["blueprintRun"]
            self.assertEqual(run["waitingFor"], "等待模拟 M10.7 拍照请求")
            self.assertAlmostEqual(run["elapsed"], PROCESS["blueprintCaptureProgress"])
            self.cell.set_io_override("M10.7", True)
            clock.return_value += .05
            self.assertEqual([job["decision"] for job in self.cell.take_simulated_inspections()], ["ok"])
            self.assertEqual(self.cell.take_simulated_inspections(), [])
            self.cell.set_io_override("M10.0", False)
            self.cell.set_io_override("I3.6", False)
            clock.return_value += 2
            self.assertEqual(self.cell.status()["blueprintRun"]["waitingFor"], "等待模拟 M10.0 视觉检测完成")
            self.cell.set_io_override("M10.0", True)
            clock.return_value += 2.5
            self.assertEqual(self.cell.status()["blueprintRun"]["waitingFor"], "等待模拟 I3.6=1")
            self.cell.set_io_override("I3.6", True)
            clock.return_value += 2
            self.assertEqual(self.cell.status()["blueprintRun"]["state"], "completed")

    def feedback(self, session, destination, phase):
        return RoutingFeedback(eventId=uuid4().hex, cycleId=session["workpiece"], inspectionId=session["id"],
                               source="plc" if phase == "accepted" else "abb", phase=phase,
                               destination=destination, observedAt=datetime.now(timezone.utc))

    def test_external_events_require_the_current_started_automatic_run(self):
        routes = {route.path.rsplit("/", 1)[-1]: route.endpoint
                  for route in history_router(self.archive, self.cell).routes if "POST" in route.methods}
        self.abb(1, 0)
        idle_plc = PlcObservation(io={"I0.0": 1}, running=False)
        self.cell.observe("plc", idle_plc)
        edge = StageEdge(cycleId="A", stage="inspect", phase="start", elapsedSeconds=1)
        with self.assertRaises(HTTPException) as awaiting_start:
            routes["stage-events"](edge)
        self.assertEqual(awaiting_start.exception.status_code, 412)

        self.plc("A", "inspect", 1)
        first_run = self.cell.live_access()["productionRun"]
        self.assertIsNotNone(first_run)
        shot = self.snap(self.bad)
        receipt = self.feedback(shot, "reject", "accepted")
        routes["stage-events"](edge, first_run)
        routes["routing"](receipt, first_run)

        self.cell.observe("abb", self.cell.abb[0].model_copy(update={"opMode": "MANR", "goShuchu": 0}))
        self.assertIsNone(self.cell.live_access()["productionRun"])
        self.assertEqual(self.cell.snapshot()["abbLive"]["opMode"], "MANR")
        self.cell.observe("plc", PlcObservation(io={"I0.0": 0}, running=False))
        end = edge.model_copy(update={"phase": "end", "elapsedSeconds": 2})
        arrival = self.feedback(shot, "reject", "completed")
        for key, event in (("stage-events", end), ("routing", arrival)):
            with self.assertRaises(HTTPException) as manual:
                routes[key](event, first_run)
            self.assertEqual(manual.exception.status_code, 412)

        self.abb(2, 0)
        self.cell.observe("plc", idle_plc)
        self.plc("A", "inspect", 2)
        self.assertNotEqual(self.cell.live_access()["productionRun"], first_run)
        for key, event in (("stage-events", end), ("routing", arrival)):
            with self.assertRaises(HTTPException) as expired:
                routes[key](event, first_run)
            self.assertEqual(expired.exception.status_code, 412)
        with self.archive.database() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM stage_edges").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT count(*) FROM routing_events").fetchone()[0], 1)

    def test_two_boards_and_restart(self):
        for board, photo, verdict, destination in [("板-A", self.good, "ok", "finished"), ("板-B", self.bad, "ng", "reject")]:
            self.plc(board, "dispense", 2)
            self.abb(11)
            self.plc(board, "inspect", 6)
            self.abb(23, 4)
            session = self.snap(photo, self.cell.capture_context()["token"])
            self.assertEqual(session["workpiece"], board)
            self.assertEqual(session["captures"][0]["status"], verdict)
            self.assertEqual(evidence(session["id"], 2, "image").body, photo)
            receipt = self.feedback(session, "uv" if verdict == "ok" else "reject", "accepted")
            record_feedback(self.archive, receipt)
            self.assertIsNone(read_cycle(self.archive, board)["destination"])
            if verdict == "ok":
                self.plc(board, "cure", 9)
                self.abb(34)
                self.plc(board, "gantry", 19)
                self.abb(41)
            record_feedback(self.archive, self.feedback(session, destination, "completed"))
            self.abb(42, 5 if verdict == "ok" else 6)
            self.abb(43, 1)
        reopened = OperationArchive(self.archive.path)
        self.assertEqual({row["cycleId"] for row in cycle_list(reopened, 100)}, {"板-A", "板-B"})
        for board, verdict, destination in [("板-A", "ok", "finished"), ("板-B", "ng", "reject")]:
            result = read_cycle(reopened, board)
            self.assertEqual((result["result"], result["destination"], result["routingConflict"]), (verdict, destination, False))
            self.assertEqual({frame["cycleId"] for frame in result["frames"]}, {board})
            self.assertEqual([row["workpiece"] for row in list_sessions(board)["sessions"]], [board])
            self.assertEqual(result["captures"][0]["at"], 6)
            self.assertTrue(result["plcSamples"])
            summary = {key: value for key, value in result.items() if key != "plcSamples"}
            summary["frames"] = []
            self.assertEqual(read_cycle(reopened, board, include_frames=False), summary)
        self.assertEqual([e["stage"] for e in read_cycle(reopened, "板-B")["events"] if e["type"] == "stage"],
                         ["dispense", "inspect"])
        with self.assertRaises(HTTPException) as missing:
            read_cycle(reopened, "missing")
        self.assertEqual(missing.exception.status_code, 404)

    def test_photo_retries_rollover_and_stale_plc(self):
        self.plc("A", "inspect", 3)
        token = self.cell.capture_context()["token"]
        key = uuid4()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.snap(self.bad, token, key), range(2)))
        self.assertEqual(results[0]["id"], results[1]["id"])
        with self.assertRaises(HTTPException):
            self.snap(self.good, token, key)
        def rollover():
            self.abb(5, 6)
            self.abb(6, 1)
            self.plc("B", "inspect", 3)

        with self.assertRaises(HTTPException):
            self.snap(self.bad, token, uuid4(), during_upload=rollover)
        self.assertEqual(self.snap(self.bad, token, key)["workpiece"], "A")
        self.assertEqual(list_sessions("B")["sessions"], [])
        with patch("server.operation.time.monotonic", return_value=self.cell.plc[1] + 3):
            with self.assertRaises(HTTPException):
                self.snap(self.bad)
        self.cell.set_io_debug(True)
        standalone = self.snap(self.bad)
        self.assertEqual(standalone["captures"][0]["bindingSource"], "standalone")
        self.assertNotIn(standalone["id"], [row["cycleId"] for row in cycle_list(self.archive, 100)])

    def test_feedback_is_idempotent_and_pins_original_verdict(self):
        self.plc("A", "inspect", 2)
        shot = self.snap(self.bad)
        event = self.feedback(shot, "reject", "completed")
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda _: record_feedback(self.archive, event), range(2)))
        with self.assertRaises(HTTPException):
            record_feedback(self.archive, event.model_copy(update={"destination": "finished"}))
        with self.assertRaises(HTTPException):
            record_feedback(self.archive, event.model_copy(update={"eventId": "other", "cycleId": "B"}))
        self.snap(self.good)
        saved = read_cycle(self.archive, "A")
        self.assertEqual((saved["captureCount"], len(saved["routingEvents"])), (2, 1))
        self.assertEqual((saved["result"], saved["decisionInspectionId"]), ("ng", shot["id"]))
        record_feedback(self.archive, self.feedback(shot, "finished", "completed"))
        self.assertTrue(read_cycle(self.archive, "A")["routingConflict"])

    def test_cycle_record_pages_merge_sources_and_search_older_job_numbers(self):
        with self.archive.database() as db:
            db.executemany("INSERT INTO operation_cycle_rollup VALUES (?,0,?)", [
                (f"JOB-{index:03}", 1_000 + index) for index in range(120)
            ] + [("旧板_产品:1", 300), ("旧板_产品:2", 300), ("旧板X产品", 300), ("EXCLUDED", 9_000)])
            db.execute("INSERT INTO trace_excluded_cycles VALUES ('EXCLUDED',1)")
            db.execute("INSERT INTO stage_edges VALUES ('STAGE-ONLY','inspect',1,'start',0,2000)")
        with database() as db:
            stamp = "1970-01-01T00:00:03.000+00:00"
            for photo, board, binding in [("photo1", "JOB-000", "plc"), ("photo2", "PHOTO-ONLY", "manual"),
                                          ("photo3", "CONTROLLER-FREE", "standalone"), ("photo4", "EXCLUDED", "manual")]:
                db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,0)", (photo, board, "camera", stamp, "{}"))
                db.execute("INSERT INTO captures VALUES (?,?,?,?,?,?)", (photo, 2, stamp,
                           json.dumps({"status": "ok", "bindingSource": binding}), b"old", b"old"))

        cursor = None
        ids = []
        while True:
            page = cycle_record_page(self.archive, 25, cursor=cursor)
            ids.extend(page["cycleIds"])
            cursor = page["nextCursor"]
            if cursor is None:
                break
        self.assertEqual(ids, ["JOB-000", "PHOTO-ONLY", "STAGE-ONLY"] +
                         [f"JOB-{index:03}" for index in range(119, 0, -1)] + ["旧板X产品", "旧板_产品:1", "旧板_产品:2"])
        self.assertEqual(cycle_record_page(self.archive, 5, "  job-001  ")["cycleIds"], ["JOB-001"])
        first = cycle_record_page(self.archive, 1, "旧板_产品")
        self.assertEqual(first["cycleIds"], ["旧板_产品:1"])
        self.assertEqual(cycle_record_page(self.archive, 1, "旧板_产品", first["nextCursor"]),
                         {"cycleIds": ["旧板_产品:2"], "nextCursor": None})
        with self.assertRaises(HTTPException) as invalid:
            cycle_record_page(self.archive, 25, cursor="invalid")
        self.assertEqual(invalid.exception.status_code, 422)

    def test_legacy_review_counts_as_ng_with_incomplete_telemetry(self):
        self.plc("old", "inspect", 5, robot_inspecting=False)
        with database() as db:
            stamp = "2025-01-01T00:00:00.000+00:00"
            db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,0)", ("old-photo", "old", "files", stamp, json.dumps({"revision": 1})))
            db.execute("INSERT INTO captures VALUES (?,?,?,?,?,?)",
                       ("old-photo", 2, stamp, '{"status":"review","reason":"历史待复核"}', b"old", b"old"))
        saved = read_cycle(self.archive, "old")
        self.assertEqual(saved["result"], "ng")
        self.assertEqual(list_sessions("old")["sessions"][0]["result"], "ng")
        self.assertEqual(saved["captures"][0]["reason"], "历史待复核")
        self.assertIsNone(saved["captures"][0]["at"])
        self.assertIsNone(saved["destination"])
        self.assertEqual(saved["frames"], [])

    def test_replay_keeps_irregular_samples_and_missing_abb_intervals(self):
        plc = PlcObservation(io={"Q0.0": 1}, running=True, cycleId="gaps", stage="inspect", elapsed=4)
        abb = AbbObservation(running=True, joints=[1] * 6, tcpM=[0, 1, 0])
        self.archive.record("plc", plc, plc, 1, 1000)
        self.archive.record("abb", plc, abb, 1.1, 1100)
        later = plc.model_copy(update={"stage": "cure", "elapsed": 9.7})
        self.archive.record("plc", later, later, 6.7, 6700)
        self.archive.record("abb", later, abb, 6.9, 6900)
        result = read_cycle(self.archive, "gaps")
        self.assertEqual([f["elapsed"] for f in result["frames"]], [4, 9.7])
        self.assertLess(result["frames"][0]["validUntil"], 9.7)
        self.assertIsNone(result["destination"])
