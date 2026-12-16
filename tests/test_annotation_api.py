"""Exercise the annotation studio through the real routers without starting workstation services."""

import asyncio
from base64 import b64decode
import io
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic, sleep
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import cv2
from fastapi import FastAPI
import numpy as np

from server import annotation_api, defect_api, vision_api, vision_camera
from server.assistant_link import DisplayOnly
from server.vision import CAPACITOR_REFERENCE, COATED_CAPACITOR_REFERENCE, image_from_bytes
from server.vision_profiles import capacitor_recipe


class AnnotationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = FastAPI()
        cls.app.include_router(annotation_api.router)
        cls.app.include_router(defect_api.router)
        cls.app.include_router(vision_api.router)
        cls.before = CAPACITOR_REFERENCE.read_bytes()
        cls.after = COATED_CAPACITOR_REFERENCE.read_bytes()
        cls.marks = {
            "board": capacitor_recipe()["boardCornersPx"],
            "blue": {"x": 630, "y": 348, "r": 74},
            "green": {"x": 1382, "y": 384, "r": 96},
        }

    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"IOT_VISION_DB": str(Path(directory) / "vision.sqlite3")}))

    def call(self, method, path="", body=b"", *, status=200, client="127.0.0.1", mime="image/jpeg",
             host="localhost", origin=None, site=None):
        # Deliver an ASGI request directly so dependencies, parameter validation,
        # serialization and streaming responses are all exercised without httpx.
        if isinstance(body, dict):
            body, mime = json.dumps(body).encode(), "application/json"
        url, _, query = path.partition("?")
        if not url.startswith("/api/"):
            url = "/api/v1/annotations" + url
        scope = {
            "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}, "method": method,
            "path": url, "query_string": query.encode(), "client": (client, 4040),
            "headers": [(b"host", host.encode()), (b"content-type", mime.encode())],
        }
        if origin:
            scope["headers"].append((b"origin", origin.encode()))
        if site:
            scope["headers"].append((b"sec-fetch-site", site.encode()))
        events = []
        delivered = False

        async def receive():
            nonlocal delivered
            if delivered:
                # Older Starlette releases listen for a disconnect while streaming.
                await asyncio.Future()
            delivered = True
            return {"type": "http.request", "body": body}

        async def send(message):
            events.append(message)

        asyncio.run(self.app(scope, receive, send))
        data = b"".join(event["body"] for event in events[1:])
        self.assertEqual(events[0]["status"], status, data[:300])
        if b"application/json" in dict(events[0]["headers"]).get(b"content-type", b""):
            return json.loads(data)
        return data

    def upload(self):
        return self.call("POST", "/samples?source=camera&name=frame.jpg", self.before)

    def test_sample_maintenance(self):
        item = self.upload()
        path = "/samples/" + item["id"]
        self.call("PUT", path, {"revision": 0, "marks": self.marks})
        self.call("POST", "/samples?name=second.png", self.after, mime="image/png")
        def preview():
            return self.call("GET", "/maintenance")["snapshot"]
        reset = {"confirmation": "重置全部标注", "snapshot": preview()}
        label = next(x for x in self.call("GET", "/defects")["items"] if x["id"] == item["id"])
        edit = dict(digest=label["digest"], revision=0, split="train",
                    strokes=[dict(label=1, width=.05, points=[[.5, .5]])])
        self.call("PUT", "/defects/" + item["id"], edit)
        self.call("POST", "/maintenance", reset, status=409)
        reset["snapshot"] = preview()
        self.call("POST", "/maintenance", dict(reset, confirmation=""), status=422)
        self.call("POST", "/maintenance", reset, client="192.168.1.21", status=403)
        self.assertEqual(self.call("POST", "/maintenance", reset), {"count": 2})
        items = self.call("GET")["samples"]
        self.assertEqual(len(items), 2)
        self.assertTrue(all(not x["marks"] and x["split"] is None for x in items))
        self.assertEqual(self.call("GET", path + "/image"), self.before)
        self.assertTrue(all(not x["strokes"] and x["split"] == "exclude"
                            for x in self.call("GET", "/defects")["items"]))
        self.call("PUT", path, {"revision": 1, "marks": self.marks}, status=409)
        self.call("PUT", "/defects/" + item["id"], dict(edit, revision=1), status=409)
        self.call("PUT", "/defects/" + item["id"], dict(edit, revision=2))
        self.call("POST", "/maintenance", {"confirmation": "清空标注图片", "snapshot": preview()})
        self.assertEqual(self.call("GET")["samples"], [])
        self.assertEqual(self.call("GET", "/defects")["items"], [])
        self.upload()
        self.assertEqual(self.call("GET", "/defects")["items"][0]["strokes"], [])

    def test_experiment_examples_preserve_drafts_and_reject_invalid_splits(self):
        draft = self.upload()
        state = self.call("POST", "/experiment/examples")
        self.assertEqual(self.call("POST", "/experiment/examples"), state)
        saved, complete = state["samples"]
        self.assertEqual(draft, saved)
        train = [complete["id"], complete["revision"], "train"]
        for selection, code in (([train], 422), ([train, [complete["id"], complete["revision"], "validation"]], 409),
                                ([train, [draft["id"], 0, "validation"]], 409)):
            self.call("POST", "/train", {"selection": selection, "options": {}}, status=code)
        self.call("POST", "/train", {"selection": [train], "options": {"maxFeatures": 3001}}, status=422)
        self.assertEqual(self.call("GET")["history"], [])

    def test_experiment_preview_reverse_split_validation_and_activation(self):
        dry, coated = self.call("POST", "/experiment/examples")["samples"]
        path = "/experiment/preview/" + coated["id"]
        options = {"brightness": -5, "contrast": 15, "maxFeatures": 300, "margin": 4, "threshold": 35, "blur": 0}
        self.call("POST", path + "?revision=0", options, status=409)
        preview = self.call("POST", path + "?revision=1", options)
        patch = np.frombuffer(b64decode(preview["templates"]["blue"]["png"]), np.uint8)
        self.assertEqual(cv2.imdecode(patch, cv2.IMREAD_COLOR).shape, (49, 49, 3))
        selection = [[coated["id"], 1, "train"], [dry["id"], 1, "validation"]]
        result = self.call("POST", "/train", {"selection": selection, "options": options})
        self.assertIsNone(result["active"])
        report = result["history"][0]["experiment"]
        self.assertEqual(report["selection"], selection)
        self.assertEqual(report["options"], options)
        self.assertEqual(report["used"], [coated["id"]])
        self.assertEqual(report["features"], len(preview["points"]))
        self.assertEqual(report["features"], 300)
        replay = self.call("GET", "/models/1/replay")
        self.assertEqual(replay["first"]["id"], coated["id"])
        self.assertEqual(replay["templates"], preview["templates"])
        self.assertEqual(replay["checks"][0]["sample"]["id"], dry["id"])
        trial = self.call("POST", "/models/1/predict", self.before)
        self.assertEqual(trial["marks"], result["model"]["results"][0]["prediction"])
        self.assertEqual(report["detected"], sum(k in trial["marks"] for k in ("blue", "green")))
        self.assertEqual(self.call("GET")["samples"], [dry, coated])
        # An unrelated complete photo changes the automatic split, but not the saved experiment.
        extra = self.call("POST", "/samples?name=extra.jpg", cv2.imencode(".jpg", image_from_bytes(self.before))[1].tobytes())
        self.call("PUT", "/samples/" + extra["id"], {"revision": 0, "marks": self.marks})
        self.assertEqual(self.call("PUT", "/active?version=1")["active"], 1)
        self.call("PUT", "/samples/" + dry["id"], {"revision": 1, "marks": {}})
        self.assertTrue(self.call("GET")["history"][0]["stale"])
        self.call("GET", "/models/1/replay", status=409)
        self.call("PUT", "/active?version=1", status=409)
        self.assertIsNone(self.call("PUT", "/active?version=0")["active"])

    def test_access_and_upload_validation(self):
        for method, path in (("GET", ""), ("POST", "/samples?name=frame.jpg"), ("GET", "/export"),
                             ("POST", "/train"), ("PUT", "/active?version=0")):
            with self.subTest(path=path):
                self.call(method, path, status=403, client="192.0.2.1")
        self.call("POST", "/samples?name=frame.jpg", b"bad jpeg", status=422)
        self.call("POST", "/samples?name=frame.gif", b"GIF", status=415, mime="image/gif")
        self.assertEqual(self.call("GET")["samples"], [])

    def test_lan_annotation_and_training_use_the_same_workstation_dataset(self):
        lan = {"client": "192.168.1.23", "host": "192.168.1.20:18872", "site": "same-origin"}
        self.assertEqual(self.call("GET", **lan)["samples"], [])
        item = self.call("POST", "/samples?name=panel.jpg", self.before, origin="http://" + lan["host"], **lan)
        path = "/samples/" + item["id"]
        self.assertEqual(self.call("GET", path + "/image", **lan), self.before)
        self.call("PUT", path, {"revision": 0, "marks": self.marks}, origin="http://" + lan["host"], **lan)
        self.assertEqual(self.call("GET")["samples"][0]["revision"], 1)
        self.call("GET", "/api/v1/vision/inspection-presets", status=403, **lan)

        self.app = DisplayOnly(self.app)
        lan["host"] = "192.168.1.20:8000"
        writes = {**lan, "origin": "http://" + lan["host"]}
        self.assertEqual(len(self.call("GET", **lan)["samples"]), 1)
        self.assertTrue(self.call("POST", path + "/suggest", **writes)["board"])
        self.call("POST", "/experiment/examples", **writes)
        version = self.call("POST", "/train", **writes)["model"]["version"]
        self.assertTrue(self.call("GET", f"/models/{version}/replay", **lan)["checks"])
        self.assertIn("marks", self.call("POST", f"/models/{version}/predict", self.after, **writes))
        self.call("PUT", f"/active?version={version}", **writes)
        self.assertEqual(self.call("GET")["active"], version)
        self.assertTrue(self.call("GET", "/export", **lan).startswith(b"PK"))
        self.call("DELETE", path + "?revision=1", **writes)
        self.assertEqual(len(self.call("GET")["samples"]), 1)
        for other in ("/api/v1/vision/camera/devices", "/api/v1/lines/cell-01/live/access",
                      "/api/v1/workspace/import", "/api/v1/annotations-other"):
            self.call("GET", other, status=403, **lan)

    def test_lan_camera_shares_frames_but_cannot_close_inspection(self):
        self.app = DisplayOnly(self.app)
        lan = {"client": "192.168.1.23", "host": "192.168.1.20:8000"}
        write = {**lan, "origin": "http://" + lan["host"]}
        self.call("POST", "/camera/open", status=403, **lan)
        self.call("POST", "/camera/open", origin="http://elsewhere", status=403, **lan)
        device = dict(uid="test", label="USB Camera", width=1920, height=1080)

        def capture(camera, deadline):
            camera.publish(self.before)
            camera.stop.wait(5)

        with (patch.object(vision_camera, "_active", None), patch.object(vision_camera, "NATIVE", True),
              patch.object(vision_camera, "helper", return_value=None),
              patch.object(vision_camera, "discover", return_value=[device]),
              patch.object(vision_camera.Camera, "capture_once", capture)):
            session = self.call("POST", "/camera/open", **write)
            path = "/camera/" + session["token"]
            local = vision_camera.open_device("host-test")["token"]
            try:
                self.assertEqual(self.call("GET", path + "/stats", **lan)["subscribers"], 2)
                self.assertEqual(self.call("GET", path + "/frame", **lan), self.before)
                self.call("GET", path + "/frame", site="cross-site", status=403, **lan)
                self.call("POST", "/camera/" + local + "/close", status=404, **write)

                location = path + "/location"
                self.assertIsNone(self.call("GET", location, **lan))
                self.call("GET", location, site="cross-site", status=403, **lan)
                self.call("GET", "/camera/" + local + "/location", status=404, **lan)
                locate = "/api/v1/vision/preview-location?camera=" + local
                self.call("POST", locate, status=403, **write)
                vision_camera.current(local).publish(self.before)
                detected = self.call("POST", locate)
                with patch.object(vision_api, "locate_preview", side_effect=AssertionError):
                    shared = self.call("GET", location, **lan)
                    self.assertEqual(shared["processingMs"], detected["processingMs"])
                    self.assertGreaterEqual(shared["frameAgeMs"], shared["processingMs"])
                    self.assertEqual(shared["boardCornersPx"], detected["boardCornersPx"])
                    self.assertEqual(shared["capacitors"], detected["capacitors"])
                    self.assertEqual(self.call("GET", location, **lan)["sampleId"], shared["sampleId"])
                    with patch.object(annotation_api, "monotonic", return_value=annotation_api.monotonic() + 2):
                        self.assertIsNone(self.call("GET", location, **lan))

                async def preview(camera, token, fps):
                    self.assertEqual(fps, 8)
                    yield camera.frame()

                with patch.object(vision_camera.Camera, "preview", preview):
                    self.assertEqual(self.call("GET", path + "/preview?fps=30", **lan), self.before)
                self.call("POST", path + "/close", status=204, **write)
                self.call("GET", path + "/frame", status=404, **lan)
                self.assertEqual(vision_camera.current(local).frame(), self.before)
            finally:
                vision_camera.release_camera(session["token"])
                vision_camera.release_camera(local)

    def test_background_tracking_shares_one_worker_with_lan_and_expires(self):
        camera = vision_camera.Camera(None, {"uid": "camera"})
        local = "/api/v1/vision/camera/" + camera.token + "/tracking"
        remote = "/camera/" + camera.subscribe("annotation-")
        lan = {"client": "192.168.1.23", "host": "192.168.1.20:8000"}
        write = {**lan, "origin": "http://" + lan["host"]}
        with (patch.object(vision_camera, "_active", camera),
              patch.object(vision_api, "active_model", return_value=None),
              patch.object(vision_api, "locate_preview", return_value={"boardCornersPx": [[10, 10]]}) as locate):
            self.call("GET", local, status=403, **lan)
            self.call("GET", remote + "/tracking", status=403, site="cross-site", **lan)
            self.call("POST", remote + "/rtc", {"sdp": "bad"}, status=403, **lan)
            self.call("POST", "/camera/" + camera.token + "/rtc", {"sdp": "bad"}, status=404, **write)
            self.assertIsNone(camera.tracking_thread)
            try:
                self.assertIsNone(self.call("GET", remote + "/tracking", **lan))
                worker = camera.tracking_thread
                self.assertIsNone(self.call("GET", local))
                self.assertIs(worker, camera.tracking_thread)
                camera.publish(self.before)
                deadline = monotonic() + 2
                while camera.preview_location is None and monotonic() < deadline:
                    sleep(0.01)
                first = self.call("GET", remote + "/tracking", **lan)
                self.assertEqual(first["sampleId"], self.call("GET", local)["sampleId"])
                sleep(.25)
                locate.assert_called_once()
                camera.publish(self.before)
                deadline = monotonic() + 1
                while locate.call_count < 2 and monotonic() < deadline:
                    sleep(0.01)
                self.assertEqual(locate.call_count, 2)
                worker.join(2)
                self.assertFalse(worker.is_alive())
                self.assertIsNone(camera.tracking_thread)
            finally:
                camera.stop.set()
                if camera.tracking_thread:
                    camera.tracking_thread.join(1)

    def test_annotation_lan_requires_private_addresses_and_same_origin(self):
        host = "10.0.0.5:8000"
        lan = {"client": "10.0.0.12", "host": host}
        for peer in ("192.0.2.1", "203.0.113.9", "2001:db8::1"):
            self.call("GET", client=peer, host=host, status=403)
        for origin in ("http://elsewhere", "http://10.0.0.5:9000", "null", None):
            self.call("POST", "/experiment/examples", origin=origin, status=403, **lan)
        self.call("GET", site="cross-site", status=403, **lan)
        self.call("GET", client=lan["client"], host="example.org", status=403)
        self.assertEqual(self.call("GET", **lan)["samples"], [])
        self.assertEqual(self.call("GET", host="[fd00::1]:8000", client="fd00::2")["samples"], [])
        self.assertEqual(self.call("GET", host=host, client="::ffff:172.16.1.30")["samples"], [])

    def test_deduplication_draft_validation_and_conflicts(self):
        item = self.upload()
        self.assertEqual((item["width"], item["height"], item["source"]), (1920, 1080, "camera"))
        path = "/samples/" + item["id"]
        self.assertEqual(self.call("GET", path + "/image"), self.before)
        thumb = image_from_bytes(self.call("GET", path + "/image?thumb=true"))
        self.assertLessEqual(max(thumb.shape[:2]), 420)
        draft = {"revision": 0, "marks": {"board": [[100, 200], [1100, 300]]}}
        saved = self.call("PUT", path, draft)
        self.assertIsNone(saved["split"])
        self.assertEqual(saved["revision"], 1)
        self.assertEqual(self.call("POST", "/samples?name=renamed.jpg", self.before), saved)
        self.assertEqual(self.call("GET")["samples"], [saved])
        self.call("POST", "/train", status=422)
        self.call("PUT", path, draft, status=409)
        self.call("DELETE", path + "?revision=0", status=409)
        for invalid in (
            {"board": [[1920, 200]]},
            {"board": [[200, 200], [900, 800], [900, 200], [200, 800]]},
            {"blue": {"x": 20, "y": 30, "r": 50}},
            {"green": {"x": 200, "y": 300, "r": 0}},
        ):
            with self.subTest(invalid=invalid):
                self.call("PUT", path, {"revision": 1, "marks": invalid}, status=422)
        self.assertEqual(self.call("GET")["samples"], [saved])
        self.call("DELETE", path + "?revision=1")
        self.call("GET", path + "/image", status=404)

    def test_export_keeps_originals_and_pixel_annotations(self):
        first = self.upload()
        self.call("PUT", "/samples/" + first["id"], {"revision": 0, "marks": self.marks})
        second = self.call("POST", "/samples?name=second.png", self.after, mime="image/png")
        expected = {first["id"]: self.before, second["id"]: self.after}
        with ZipFile(io.BytesIO(self.call("GET", "/export"))) as archive:
            metadata = json.loads(archive.read("annotations.json"))
            self.assertEqual(metadata["units"], "original-pixels")
            originals = {item["id"]: archive.read(item.pop("file")) for item in metadata["samples"]}
            self.assertEqual(originals, expected)
            self.assertEqual(metadata["samples"], self.call("GET")["samples"])

    def test_demo_uses_separate_photos_without_changing_dataset_or_deployment(self):
        self.call("PUT", "/samples/example", {"revision": 0, "marks": annotation_api.EXAMPLE["marks"]})
        version = self.call("POST", "/train")["model"]["version"]
        state = self.call("PUT", f"/active?version={version}")
        self.call("POST", "/demo", client="192.168.1.2", status=403)
        demo = self.call("POST", "/demo")
        self.assertEqual((demo["first"]["id"], demo["checks"][0]["sample"]["id"]), ("before", "after"))
        self.assertEqual((demo["training"], demo["validation"]), (1, 1))
        self.assertGreaterEqual(demo["trainingMs"], 0)
        self.assertTrue(all(demo["checks"][0]["result"][key] for key in ("board", "blue", "green")))
        self.assertEqual(self.call("GET"), state)

    def test_unlabeled_upload_does_not_invalidate_distinct_training_sample(self):
        item = self.call("PUT", "/samples/example", {"revision": 0, "marks": annotation_api.EXAMPLE["marks"]})
        model = self.call("POST", "/train")["model"]
        self.assertEqual((model["training"], model["results"]), (1, []))
        replay = self.call("GET", f"/models/{model['version']}/replay")
        self.assertEqual(replay["validation"], 0)
        self.assertEqual(replay["checks"][0]["sample"], item)
        self.assertEqual(self.call("GET")["model"]["results"], [])
        path = f"/models/{model['version']}/predict"
        trial = self.call("POST", path, self.before)
        self.assertEqual((trial["width"], trial["height"]), (1920, 1080))
        self.assertEqual(set(trial["marks"]), {"blue", "green", "board"})
        self.assertEqual(self.call("GET")["samples"], [item])
        self.assertIsNone(self.call("GET")["active"])
        self.call("POST", path, b"bad photo", status=422)
        self.call("POST", "/models/12345/predict", self.before, status=404)
        self.upload()
        self.assertFalse(self.call("GET")["model"]["stale"])
        state = self.call("DELETE", f"/samples/{item['id']}?revision={item['revision']}")
        self.assertTrue(state["model"]["stale"])
        self.call("PUT", "/active?version=" + str(model["version"]), status=409)

    def test_train_holdout_and_activate_preview_only(self):
        state = self.call("GET")
        self.assertEqual(state["samples"], [])
        self.assertNotIn("example", state)
        example = self.call("PUT", "/samples/example", {"revision": 0, "marks": annotation_api.EXAMPLE["marks"]})
        self.assertEqual(example["split"], "train")
        path = "/samples/" + self.upload()["id"]
        suggested = self.call("POST", path + "/suggest")
        self.assertAlmostEqual(suggested["blue"]["x"], 630, delta=12)
        item = self.call("PUT", path, {"revision": 0, "marks": self.marks})
        self.assertEqual(item["split"], "validation")

        preview = "/api/v1/vision/preview-location"
        baseline = self.call("POST", preview, self.before)
        state = self.call("POST", "/train")
        self.assertIsNone(state["active"])
        model = state["model"]
        self.assertEqual(model["training"], 1)
        self.assertFalse(model["stale"])
        validation, = model["results"]
        self.assertEqual(validation["id"], item["id"])
        self.assertGreaterEqual(state["trainingMs"], 0)
        replay_path = f"/models/{model['version']}/replay"
        self.call("GET", replay_path, client="192.168.1.2", status=403)
        self.call("GET", "/models/1234567/replay", status=404)
        with patch.object(annotation_api.annotation_model, "train", side_effect=AssertionError):
            replay = self.call("GET", replay_path)
        self.assertEqual(replay["checks"], [{"sample": item, "result": validation}])
        self.assertEqual(replay["first"]["id"], example["id"])
        aligned = image_from_bytes(b64decode(replay["aligned"]))
        self.assertEqual(aligned.shape[:2], (replay["height"], replay["width"]))
        with vision_api.database() as db:
            artifact = db.execute("SELECT artifact FROM annotation_models WHERE version=?", (model["version"],)).fetchone()[0]
        self.assertEqual(replay["bytes"], len(artifact))
        with np.load(io.BytesIO(artifact)) as arrays:
            np.testing.assert_allclose(replay["points"], arrays["points"], atol=.0051)
            for key in ("blue", "green"):
                template = b64decode(replay["templates"][key]["png"])
                np.testing.assert_array_equal(cv2.imdecode(np.frombuffer(template, np.uint8), cv2.IMREAD_COLOR),
                                              arrays[key + "_template"])
        for label in ("board", "blue", "green"):
            self.assertTrue(validation[label], validation)
        enable = "/active?version=" + str(model["version"])
        self.assertEqual(self.call("PUT", enable)["active"], model["version"])
        active = self.call("POST", preview, self.before)
        self.assertNotIn("status", active)
        self.assertEqual(active["imageSizePx"], [1920, 1080])
        prediction = validation["prediction"]
        self.assertEqual(self.call("POST", path + "/suggest"), prediction)
        self.assertEqual(active["boardCornersPx"], prediction["board"])
        self.assertEqual(len(active["capacitors"]), 2)
        for key, lid in zip(("blue", "green"), active["capacitors"]):
            self.assertEqual(lid["id"], key + "_capacitor_front")
            self.assertEqual(lid["centerPx"], [prediction[key]["x"], prediction[key]["y"]])
            self.assertTrue(lid["pathPx"])
        self.assertIsNone(self.call("PUT", "/active?version=0")["active"])
        self.assertEqual(self.call("POST", preview, self.before), baseline)
        with vision_api.database() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM captures").fetchone()[0], 0)

        self.call("PUT", path, {"revision": item["revision"], "marks": self.marks})
        self.assertFalse(self.call("GET")["model"]["stale"])
        changed = {**self.marks, "blue": {**self.marks["blue"], "x": 632}}
        self.call("PUT", path, {"revision": item["revision"], "marks": changed})
        self.assertTrue(self.call("GET")["model"]["stale"])
        self.call("GET", replay_path, status=409)
        self.call("PUT", enable, status=409)


if __name__ == "__main__":
    unittest.main()
