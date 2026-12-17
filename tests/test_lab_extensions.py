import io
import json
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from fastapi import HTTPException
from server import annotation_api, defect_api as defects, lab_profiles, process_knowledge as kb
from server.operation import Workcell
from server.operation_archive import OperationArchive
from server.operation_assistant import assistant_router, OperationQuestion
from server.operation_queries import record_stage_edge, StageEdge
from server.vision import SAMPLES
from server.vision_api import database, save_camera_capture
from server.vision_profiles import recipe, FieldProfile


class LabTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(self.station("A"))

    def station(self, name):
        return patch.dict(os.environ, {"IOT_VISION_DB": str(self.root/name/"vision.db"),
            "IOT_VISION_TRAINING_DIR": str(self.root/name/"checkout"),
            "IOT_LAB_DB": str(self.root/name/"lab.db")})

    def test_cross_checkout(self):
        annotation_api.add_examples()
        data = defects.dataset()
        self.assertEqual(len(defects.scan()), 2)
        for sample, split in zip(data["items"], ("train","validation")):
            body = defects.Annotation(digest=sample["digest"], revision=0, split=split,
                strokes=[dict(points=[[.4,.4],[.7,.65]], width=.03, label=1),
                         dict(points=[[.6,.4],[.55,.6]], width=.04, label=3)])
            defects.save(sample["id"], body)
            with self.assertRaises(HTTPException):
                defects.save(sample["id"], body)
        with self.assertRaises(HTTPException):
            defects.train(defects.Options(snapshot=data["snapshot"]))
        version = defects.train(defects.Options(snapshot=defects.dataset()["snapshot"], trees=4))["version"]
        review = defects.validate_image(version, sample["id"])
        self.assertTrue(review["truth"])
        self.assertEqual(len(defects.report(version)["metrics"]["matrix"]), 6)
        shutil.copytree(self.root/"A"/"checkout", self.root/"B"/"checkout")
        with self.station("B"):
            self.assertFalse((self.root/"B"/"vision.db").exists())
            imported = defects.dataset()
            self.assertEqual(len(imported["items"]), 2)
            self.assertEqual(imported["items"][1]["strokes"][1]["label"], 3)
            self.assertFalse(imported["history"][0]["stale"])
            self.assertEqual(review["output"], defects.validate_image(version, sample["id"])["output"])
            self.assertEqual(len(list((self.root/"B"/"checkout"/"images").iterdir())), 2)
            next((defects.root()/"models").glob("*.xml")).write_bytes(b"damaged")
            with self.assertRaises(HTTPException):
                defects.forest(version)

    def test_recipe_isolation(self):
        baseline = recipe()
        options = lab_profiles.profiles()["defaults"]["u6"]
        versions = []
        for i in (35, 90):
            draft = lab_profiles.Draft(board="u6", name="测试", settings={**options,"minSaturation":i})
            versions.append(lab_profiles.save(draft)["version"])
        for v in [*versions,versions[0]]:
            lab_profiles.activate(v)
        current, = [r for r in lab_profiles.profiles()["versions"] if r["active"]]
        self.assertEqual(current["version"], versions[0])
        FieldProfile.model_validate({k: current[k] for k in ("name","id","revision","settings")})
        self.assertEqual(len(lab_profiles.validate(versions[0], SAMPLES[2].read_bytes())), 2)
        self.assertEqual(recipe(), baseline)
        with database() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM captures").fetchone()[0], 0)

    def test_docs(self):
        raw = io.BytesIO()
        with ZipFile(raw, "w") as z:
            z.writestr("word/document.xml", '<w:document xmlns:w="test"><w:p><w:r><w:t>紫外固化工位的特殊试验</w:t></w:r></w:p></w:document>')
        kb.ingest("说明.docx", raw.getvalue())
        self.assertEqual(kb.search("特殊试验")[0]["title"], "说明.docx")
        with self.assertRaises(HTTPException):
            kb.ingest("说明.docx", raw.getvalue())
        kb.remove(kb.documents()[0]["id"])
        self.assertFalse(kb.search("特殊试验"))
        kb.ingest("资料.md", "针头维护说明".encode())
        self.assertTrue(kb.search("针头"))
        with self.assertRaises(HTTPException):
            kb.ingest("bad.pdf", b"invalid")

    def test_questions(self):
        archive = OperationArchive(self.root/"operation.db")
        self.addCleanup(archive.close)
        ask = assistant_router(archive, Workcell(self.root/"mode.json", archive)).routes[0].endpoint
        for cycle, end in (("B20",4),("B21",3)):
            for phase, time in (("start",0),("end",end)):
                record_stage_edge(archive,StageEdge(cycleId=cycle,stage="dispense",phase=phase,elapsedSeconds=time))
            save_camera_capture(SAMPLES[2].read_bytes(), {"mode":"bound", "cycleId":cycle,"elapsed":7,"token":cycle})
        def answer(text):
            return ask(OperationQuestion(question=text, contextCycleId="B21", contextStage="inspect"),localOnly=True)["answer"]
        result = answer("请对比两轮工件的质检结果与点胶耗时，结合工艺知识库，给出质量优化建议。")
        self.assertEqual([f["label"] for f in result["facts"]], ["B20","B21"])
        self.assertIn("减少 1 秒",result["text"])
        self.assertTrue(result["notes"])
        from server.speech_reply_config import Configuration, AISettings
        kb.configure(kb.KnowledgeOptions(generation=True))
        config = Configuration(ai=AISettings(apiUrl="http://localhost:1", model="demo"))
        with patch("server.operation_assistant.read_config", return_value=config), patch(
            "server.production_review.text_answer", return_value="检查 B21 的 MainModule/main。"
        ):
            combined = ask(OperationQuestion(question="对比两轮工件的质检结果与点胶耗时，结合工艺知识库给出建议"))
        self.assertFalse(combined["local"])
        self.assertNotRegex(str(combined["answer"]), "B20|B21|MainModule")
        self.assertEqual([f["label"] for f in combined["answer"]["facts"]], ["第 1 项", "第 2 项"])
        with archive.database() as db:
            for i,bit in enumerate([0,1,1,0,1,0]):
                db.execute("""INSERT INTO operation_samples(device,cycle_id,stage,elapsed,observed_ms,payload)
                    VALUES('abb','B21','dispense',?,?,?)""",(i/2,i,'{"running":true,"io":{"DO10_3":%d}}'%bit))
        q = "查询当前工件的质检结果、点胶耗时及机器人程序运行状态。"
        r = answer(q)["text"]
        for term in ["NG","运行中","1.5 秒","2 段"]:
            self.assertIn(term, r)
        self.assertIn("1.5 秒",answer("查询喷胶时长")["text"])
        self.assertIn("工艺参考",answer("查询知识库，断胶怎么办")["text"])

    def test_api_and_permissions(self):
        from fastapi import FastAPI
        from server.production_review import review_router
        from tests.test_annotation_api import AnnotationTests
        archive = OperationArchive(self.root/"op.db")
        self.addCleanup(archive.close)
        self.app = FastAPI()
        for router in (annotation_api.router, defects.router, lab_profiles.router, kb.router,
                       review_router(archive, Workcell(self.root/"mode.json", archive))):
            self.app.include_router(router)
        def call(*args, **kwargs):
            return AnnotationTests.call(self, *args, **kwargs)
        remote = dict(client="192.168.5.5",host="192.168.5.4",origin="http://192.168.5.4")
        call("GET", "/api/v1/lab/knowledge", **remote)
        for endpoint in ("profiles","review"):
            call("GET","/api/v1/lab/"+endpoint, status=403, **remote)
        call("GET","/defects",client="203.0.113.1",status=403)
        call("POST","/experiment/examples")
        sample = call("GET","/defects", **remote)["items"][0]
        payload = {"digest":sample["digest"], "revision":0, "split":"train",
                   "strokes":[{"width":.02,"label":2,"points":[[.3,.4]]}]}
        self.assertEqual(call("PUT","/defects/"+sample["id"],payload,**remote)["revision"],1)
        call("PUT","/defects/"+sample["id"],payload,**remote,status=409)
        p = "/api/v1/lab/profiles"
        draft = {"name":"双电容实验", "board":"capacitors","settings":call("GET",p)["defaults"]["capacitors"]}
        version = str(call("POST",p,draft)["version"])
        call("POST",p+"/"+version+"/activate")
        from server.vision import COATED_CAPACITOR_REFERENCE
        self.assertEqual(len(call("POST",p+"/"+version+"/validate",COATED_CAPACITOR_REFERENCE.read_bytes(), mime="image/png")),2)
        self.assertEqual(call("GET","/api/v1/lab/review")["boards"],[])
        call("GET","/api/v1/lab/review/compare?first=A&second=A",status=422)
        self.assertIn("暂无质检",call("GET","/api/v1/lab/review/compare?first=B")["answer"]["text"])
        call("POST","/api/v1/lab/knowledge?name=demo.md", b"GLUE777 maintenance",mime="text/plain")
        self.assertEqual(call("GET","/api/v1/lab/knowledge/search?q=GLUE777")[0]["title"],"demo.md")

    def test_generation_opt_in_and_offline_fallback(self):
        from server.speech_reply_config import Configuration, AISettings
        config = Configuration(ai=AISettings(apiUrl="http://localhost:1",model="demo"))
        archive = OperationArchive(self.root/"operation.db")
        self.addCleanup(archive.close)
        ask = assistant_router(archive, Workcell(self.root/"mode.json", archive)).routes[0].endpoint
        q = OperationQuestion(question="查知识库，胶路缺胶怎么处理")
        with patch("server.operation_assistant.read_config",return_value=config), \
             patch("server.production_review.text_answer",return_value="检查缺口位置。") as model:
            self.assertTrue(ask(q)["local"])
            kb.configure(kb.KnowledgeOptions(generation=True))
            self.assertTrue(ask(q,localOnly=True)["local"])
            model.assert_not_called()
            self.assertIn("检查缺口位置",ask(q)["answer"]["text"])
            self.assertIn("参考段落",model.call_args.args[2])
            model.side_effect=HTTPException(503,"offline")
            self.assertIn("工艺参考",ask(q)["answer"]["text"])

    def test_automatic_knowledge_voice_and_text(self):
        from server.speech_replies import match_text, MessageRequest
        from server.speech_reply_config import Configuration, AISettings
        config = Configuration(ai=AISettings(apiUrl="http://localhost:1", model="demo"))
        archive = OperationArchive(self.root/"operation.db")
        self.addCleanup(archive.close)
        ask = assistant_router(archive, Workcell(self.root/"mode.json", archive)).routes[0].endpoint
        kb.ingest("针头维护.md", "点胶针头堵塞时应对照维护清单复核。".encode())
        kb.ingest("其他资料.md", "怎么处理？如何调整？仅供测试的无关文档。".encode())
        with patch("server.operation_assistant.read_config", return_value=config), \
             patch("server.speech_replies.read_config", return_value=config), \
             patch("server.speech_replies.request_completion", return_value=("核对现场原图。", "stop")) as api:
            for question, source in (
                ("断胶怎么处理？", "胶路连续性复核"),
                ("小智，胶路不连续怎么办", "胶路连续性复核"),
                ("胶宽超限应该怎么处理？", "胶宽与溢胶复核"),
                ("为什么会出现溢胶？", "胶宽与溢胶复核"),
                ("相机过曝怎么调整？", "采集质量复核"),
                ("两轮质检结果该怎么对比？", "点胶质量对比"),
                ("点胶针头堵塞怎么办？", "针头维护.md"),
            ):
                with self.subTest(question=question):
                    match = match_text(MessageRequest(text=question))
                    self.assertFalse(match["commandId"] or match["replyRule"])
                    body = OperationQuestion(question=match.get("correctedText", question), contextCycleId="B21")
                    reply = ask(body, stream=True, audio=True)
                    self.assertTrue(reply["local"])
                    self.assertIn(source, reply["answer"]["notes"][0])
                    self.assertEqual(reply["sources"][0]["label"], "小智 AI 工艺知识库")
            kb.configure(kb.KnowledgeOptions(generation=True))
            q = OperationQuestion(question="断胶怎么处理")
            self.assertTrue(ask(q, localOnly=True)["local"])
            missing = ask(OperationQuestion(question="点胶拉丝怎么处理"))
            self.assertIn("未找到", missing["answer"]["text"])
            api.assert_not_called()
            reply = ask(q, stream=True, audio=True)
            self.assertFalse(reply["local"])
            self.assertIn("核对现场原图", reply["answer"]["text"])
            api.assert_called_once()
            payload = json.loads(api.call_args.args[2])
            self.assertEqual(payload["问题"], q.question)
            self.assertEqual(payload["参考段落"], [kb.BUILTIN[0][1]])
            api.side_effect = HTTPException(503, "offline")
            self.assertIn("工艺参考", ask(q)["answer"]["text"])

    def test_automatic_knowledge_leaves_other_requests_alone(self):
        from server.production_review import review
        from server.speech_reply_config import Configuration, Rule
        from uuid import uuid4
        with patch("server.production_review.search") as search:
            for question in ("当前工件的胶宽是多少", "查询昨天的断胶记录", "怎么查看过曝照片",
                             "怎么打开视觉质检", "讲个断胶的笑话", "如何调整电脑音量", "点胶轨迹怎么查",
                             "刚才为什么不合格", "最近一次缺胶的原因是什么", "生产线的状态怎么样"):
                with self.subTest(question=question):
                    self.assertIsNone(review(None, None, question, []))
            self.assertIsNone(review(None, None, "工件 B21 为什么断胶", ["B21"]))
            rule = Rule(id=uuid4(), revision=uuid4(), keyword="断胶怎么处理", text="已配置的回答")
            with patch("server.operation_assistant.read_config", return_value=Configuration(rules=[rule])):
                ask = assistant_router(None, None).routes[0].endpoint
                self.assertEqual(ask(OperationQuestion(question=rule.keyword))["answer"]["text"], rule.text)
            search.assert_not_called()

    def test_missing_edges_are_not_timed(self):
        from server.production_review import dispense_stats
        archive=OperationArchive(self.root/"operation.db")
        self.addCleanup(archive.close)
        with archive.database() as db:
            for cycle,series in (("cut",[(0,1),(1,0)]),("gap",[(0,0),(1,1),(5,0)]),("open",[(0,0),(1,1)])):
                for t,bit in series:
                    db.execute("""INSERT INTO operation_samples(device,cycle_id,stage,elapsed,observed_ms,payload)
                      VALUES('abb',?,'dispense',?,?,?)""",(cycle,t,t,'{"io":{"DO10_3":%d}}'%bit))
        for cycle in ["cut","gap","open"]:
            self.assertIsNone(dispense_stats(archive,cycle)[0])
