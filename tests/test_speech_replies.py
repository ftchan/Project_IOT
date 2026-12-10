import asyncio
from base64 import b64decode
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread
import unittest
from unittest.mock import patch
from uuid import UUID

from fastapi import HTTPException
import numpy as np

from server import reply_audio, speech_replies as replies, speech_synthesis
from server.speech_audio import condition_wav, pcm_wav

RAW_AUDIO = pcm_wav(0.05 * np.sin(2 * np.pi * 280 * np.arange(4800) / 24000), 24000)
PLAYBACK_AUDIO = condition_wav(RAW_AUDIO)


class SpeechReplyTests(unittest.TestCase):
    def setUp(self):
        storage = TemporaryDirectory()
        self.addCleanup(storage.cleanup)
        self.directory = Path(storage.name)
        environment = patch.dict("os.environ", {"IOT_SPEECH_REPLY_DIR": storage.name})
        environment.start()
        self.addCleanup(environment.stop)

    def test_plain_ai_rule_uses_stream_events(self):
        requests = []

        class Provider(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.end_headers()
                self.wfile.write((b": " + b"keep-alive " * 7000 + b"\r\n\r\n") * 2)
                fragments = [("实测用时 04:5", None), ("9:38.76，胶宽 0.35m", None), ("m", None), ("", "stop")]
                for content, finish in fragments:
                    chunk = {"choices": [{"index": 0, "delta": {"content": content}, "finish_reason": finish}]}
                    self.wfile.write(b"data: " + json.dumps(chunk).encode() + b"\r\n\r\n")
                usage = {"choices": [], "usage": {"prompt_tokens": 25, "completion_tokens": 12, "total_tokens": 37}}
                self.wfile.write(b"data: " + json.dumps(usage).encode() + b"\r\n\r\n")
                self.wfile.write(b"data: [DONE]\r\n\r\n")

            def log_message(self, *args):
                pass

        async def collect(response):
            return [json.loads(event[5:]) async for event in response.body_iterator]

        with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as provider:
            thread = Thread(target=provider.serve_forever, daemon=True)
            thread.start()
            try:
                replies.set_ai(replies.AIUpdate(apiUrl=f"http://127.0.0.1:{provider.server_port}", model="test"))
                rule = replies.create_rule(replies.RuleDraft(keyword="打招呼", mode="ai", voice="58"))
                body = replies.RuleAnswerRequest(text="打招呼", revision=UUID(rule["revision"]))
                replies.set_playback(replies.PlaybackSettings(engine="system"))
                with patch.object(reply_audio, "generate_wav") as generate:
                    response = replies.answer_rule(UUID(rule["id"]), body, stream=True, audio=False)
                    events = asyncio.run(collect(response))
                    generate.assert_not_called()
                expected_text = "实测用时 4 小时 59 分 38 秒，胶宽 0.35 毫米"
                self.assertEqual("".join(event["text"] for event in events[:-1]), expected_text)
                self.assertEqual(events[-1], {"type": "complete", "result": {
                    "text": expected_text, "voice": "58",
                    "usage": {"promptTokens": 25, "completionTokens": 12, "totalTokens": 37},
                }})
                self.assertTrue(requests[0]["stream"])
                self.assertEqual(requests[0]["stream_options"], {"include_usage": True})
            finally:
                provider.shutdown()
                thread.join()

    def test_ai_rule_starts_speech_during_stream_and_returns_one_complete_event(self):
        raw_prefix = "第一段播报胶宽实测0.35mm，同时记录了对应的结果。"
        prefix = "第一段播报胶宽实测0.35 毫米，同时记录了对应的结果。"
        remainder = "第二句话会合并到同一个音频。"
        started = Event()

        def stream(*args, **kwargs):
            yield raw_prefix, None
            self.assertTrue(started.wait(2), "Speech should start before the provider finishes")
            yield remainder, "stop"

        def synthesize(text, voice, speed, *, wait_for_turn):
            self.assertEqual((voice, speed, wait_for_turn), ("58", 1.5, True))
            if text == prefix:
                started.set()
            return RAW_AUDIO

        async def collect(response):
            return [json.loads(event[5:]) async for event in response.body_iterator]

        replies.set_ai(replies.AIUpdate(apiUrl="https://api.deepseek.com", model="deepseek-v4-flash"))
        replies.set_playback(replies.PlaybackSettings(speed=1.5, autoPlay=False))
        rule = replies.create_rule(replies.RuleDraft(keyword="打招呼", mode="ai", voice="58"))
        body = replies.RuleAnswerRequest(text="打招呼", revision=UUID(rule["revision"]))
        with (patch.object(replies, "stream_completion", side_effect=stream) as upstream,
              patch.object(reply_audio, "generate_wav", side_effect=synthesize) as generate):
            response = replies.answer_rule(UUID(rule["id"]), body, stream=True, audio=True)
            events = asyncio.run(collect(response))
        self.assertEqual([event["type"] for event in events], ["complete"])
        result = events[0]["result"]
        self.assertEqual(result["text"], prefix + remainder)
        self.assertEqual(b64decode(result["audio"]), condition_wav(reply_audio.join_wavs(RAW_AUDIO, RAW_AUDIO)))
        self.assertEqual([call.args[0] for call in generate.call_args_list], [prefix, remainder])
        self.assertEqual(upstream.call_args.kwargs["thinking"], {"type": "disabled"})

    def test_lookup_precedence_and_generated_audio_reuse(self):
        with patch.object(replies, "generate_wav", return_value=RAW_AUDIO) as generate:
            common = {"mode": "fixed", "text": "已打开。", "voice": "3"}
            replies.create_rule(replies.RuleDraft(keyword="数据", match="contains", **common))
            longer = replies.create_rule(replies.RuleDraft(keyword="生产数据", match="contains", **common))
            exact = replies.create_rule(replies.RuleDraft(keyword="查看生产数据", **common))
            self.assertEqual(generate.call_count, 3)
            self.assertEqual(str(replies.resolve_rule("请查看生产数据").id), longer["id"])
            self.assertEqual(str(replies.resolve_rule("查看生产数据？").id), exact["id"])

            identifier, revision = UUID(exact["id"]), UUID(exact["revision"])
            body = replies.ReplyRequest(text=exact["keyword"], revision=revision)
            self.assertEqual(replies.render_reply(identifier, body).body, PLAYBACK_AUDIO)
            self.assertEqual((self.directory / replies.resolve_rule(exact["keyword"]).audio).read_bytes(), RAW_AUDIO)
            self.assertEqual(generate.call_count, 3)
            revised = replies.update_rule(identifier, replies.RuleUpdate(
                keyword="查看生产数据", enabled=False, revision=revision, **common,
            ))
            self.assertEqual(generate.call_count, 3)
            self.assertEqual(str(replies.resolve_rule("查看生产数据").id), longer["id"])
            with self.assertRaises(HTTPException) as stale:
                replies.render_reply(identifier, body)
            self.assertEqual(stale.exception.status_code, 409)
            replies.delete_rule(identifier, UUID(revised["revision"]))
            self.assertEqual(len(list(self.directory.glob("*.wav"))), 2)

    def test_failed_regeneration_preserves_previous_reply(self):
        with patch.object(replies, "generate_wav", return_value=RAW_AUDIO):
            rule = replies.create_rule(replies.RuleDraft(keyword="状态", text="正在运行。"))
        identifier, revision = UUID(rule["id"]), UUID(rule["revision"])
        with patch.object(replies, "generate_wav", side_effect=HTTPException(503, "合成失败")):
            with self.assertRaises(HTTPException):
                replies.update_rule(identifier, replies.RuleUpdate(keyword="状态", text="已经暂停。", revision=revision))
        self.assertEqual(replies.preview_audio(identifier, revision).body, PLAYBACK_AUDIO)
        self.assertEqual(len(list(self.directory.glob("*.wav"))), 1)

    def test_legacy_fixed_audio_is_refreshed_once_with_the_same_rule_revision(self):
        with patch.object(replies, "generate_wav", return_value=RAW_AUDIO), patch.object(replies, "synthesis_revision", return_value=1):
            saved = replies.create_rule(replies.RuleDraft(keyword="状态", text="正在运行。"))
        identifier, revision = UUID(saved["id"]), UUID(saved["revision"])
        updated_audio = pcm_wav(0.04 * np.sin(2 * np.pi * 220 * np.arange(5600) / 24000), 24000)
        with (patch.object(replies, "generate_wav", return_value=updated_audio) as generate,
              patch.object(replies, "installed_kokoro", return_value=True)):
            self.assertEqual(replies.preview_audio(identifier, revision).body, condition_wav(updated_audio))
            body = replies.ReplyRequest(text="状态", revision=revision)
            self.assertEqual(replies.render_reply(identifier, body).body, condition_wav(updated_audio))
            generate.assert_called_once_with("正在运行。", "3", 1)
        self.assertEqual(replies.resolve_rule("状态").revision, revision)

    def test_saved_fixed_audio_plays_without_a_local_speech_model(self):
        with (patch.object(replies, "generate_wav", return_value=RAW_AUDIO),
              patch.object(replies, "synthesis_revision", return_value=15)):
            saved = replies.create_rule(replies.RuleDraft(keyword="状态", text="正在运行。"))
        with (patch.object(replies, "installed_kokoro", return_value=None),
              patch.object(replies, "synthesis_revision", return_value=12),
              patch.object(replies, "generate_wav") as generate):
            self.assertEqual(replies.preview_audio(UUID(saved["id"]), UUID(saved["revision"])).body, PLAYBACK_AUDIO)
            generate.assert_not_called()

    def test_saved_speed_applies_to_existing_wav_rules_and_new_synthesis(self):
        with patch.object(replies, "generate_wav", return_value=RAW_AUDIO):
            saved = replies.create_rule(replies.RuleDraft(keyword="状态", text="正在运行。"))
        identifier, revision = UUID(saved["id"]), UUID(saved["revision"])
        body = replies.ReplyRequest(text="状态", revision=revision)
        replies.set_playback(replies.PlaybackSettings(speed=1.5, autoPlay=True))
        self.assertEqual(json.loads(replies.get_playback().body), {"speed": 1.5, "autoPlay": True, "engine": "backend"})
        with patch.object(replies, "generate_wav", return_value=RAW_AUDIO) as generate:
            self.assertEqual(replies.preview_audio(identifier, revision).body, PLAYBACK_AUDIO)
            self.assertEqual(replies.render_reply(identifier, body).body, PLAYBACK_AUDIO)
            self.assertEqual(generate.call_count, 2)
            generate.assert_called_with("正在运行。", "3", 1.5)
        with patch.object(speech_synthesis, "generate_wav", return_value=RAW_AUDIO) as generate:
            speech_synthesis.synthesize(speech_synthesis.SpeechRequest(text="正在运行。"))
            generate.assert_called_once_with("正在运行。", "3", 1.5, wait_for_turn=False)
            generate.reset_mock()
            speech_synthesis.synthesize(speech_synthesis.SpeechRequest(text="质检合格。", waitForTurn=True))
            generate.assert_called_once_with("质检合格。", "3", 1.5, wait_for_turn=True)
        replies.set_playback(replies.PlaybackSettings(speed=1, autoPlay=False))
        with patch.object(replies, "generate_wav") as generate:
            self.assertEqual(replies.render_reply(identifier, body).body, PLAYBACK_AUDIO)
            generate.assert_not_called()

    def test_speech_engine_persists_and_legacy_configuration_defaults_to_backend(self):
        (self.directory / "config.json").write_text('{"playback":{"speed":1.2,"autoPlay":true}}')
        self.assertEqual(json.loads(replies.get_playback().body), {"speed": 1.2, "autoPlay": True, "engine": "backend"})

        replies.set_playback(replies.PlaybackSettings(speed=1.2, autoPlay=True, engine="system"))
        self.assertEqual(json.loads(replies.get_playback().body)["engine"], "system")
        replies.set_playback(replies.PlaybackSettings(speed=1.5, autoPlay=False))
        self.assertEqual(json.loads(replies.get_playback().body), {"speed": 1.5, "autoPlay": False, "engine": "system"})
        replies.set_playback(replies.PlaybackSettings(speed=1.5, autoPlay=False, engine="backend"))
        self.assertEqual(json.loads(replies.get_playback().body)["engine"], "backend")

    def test_same_tone_homophones_resolve_to_text_and_audio(self):
        with patch.object(replies, "generate_wav", return_value=RAW_AUDIO) as generate:
            rule = replies.create_rule(replies.RuleDraft(keyword="你好小智", text="你好，有什么可以帮你？"))
            for text in ("你好小志", "你好，小志！"):
                with self.subTest(text=text):
                    resolved = replies.resolve_rule(text)
                    self.assertEqual(str(resolved.id), rule["id"])
                    self.assertEqual(
                        replies.match_text(replies.MessageRequest(text=text)),
                        {"commandId": None, "replyRule": replies.rule_match(resolved)},
                    )
                    body = replies.ReplyRequest(text=text, revision=resolved.revision)
                    self.assertEqual(replies.answer_rule(resolved.id, body)["text"], rule["text"])
                    self.assertEqual(replies.render_reply(resolved.id, body).body, PLAYBACK_AUDIO)
            self.assertIsNone(replies.resolve_rule("你好小芝"))
            generate.assert_called_once()

    def test_literal_match_precedes_homophones_and_ambiguous_matches_are_skipped(self):
        def add(keyword, match="exact"):
            return replies.create_rule(replies.RuleDraft(keyword=keyword, match=match, mode="ai"))

        original = add("你好小智")
        add("小智", "contains")
        longer = add("你好小智", "contains")
        self.assertEqual(str(replies.resolve_rule("你好小志").id), original["id"])
        self.assertEqual(str(replies.resolve_rule("先说你好小致吧").id), longer["id"])

        literal = add("你好小志", "contains")
        self.assertEqual(str(replies.resolve_rule("你好小志").id), literal["id"])
        self.assertEqual(str(replies.resolve_rule("先说你好小志吧").id), literal["id"])
        self.assertIsNone(replies.resolve_rule("先说你好小致吧"))

        exact = add("你好小致")
        self.assertIsNone(replies.resolve_rule("你好小治"))
        with self.assertRaises(HTTPException) as ambiguous:
            replies.answer_rule(UUID(exact["id"]), replies.RuleAnswerRequest(
                text="你好小治", revision=UUID(exact["revision"]),
            ))
        self.assertEqual(ambiguous.exception.status_code, 409)

    def test_partner_url_change_does_not_send_old_key_and_ai_speaks_answer(self):
        calls = []

        class Provider(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append((self.path, self.headers.get("Authorization"), body))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"choices": [{"message": {"content": "产线目前正在仿真。"}}]}).encode())

            def log_message(self, *args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as provider:
            worker = Thread(target=provider.serve_forever, daemon=True)
            worker.start()
            try:
                url = f"http://127.0.0.1:{provider.server_port}/v1"
                setup = replies.set_ai(replies.AIUpdate(apiUrl=url, model="test-model", apiKey="test-only-key"))
                self.assertTrue(setup["hasApiKey"])
                self.assertNotIn(b"test-only-key", replies.get_replies().body)
                saved = replies.create_rule(replies.RuleDraft(keyword="当前状态", mode="ai", text="用一句话回答", voice="58"))
                identifier, revision = UUID(saved["id"]), UUID(saved["revision"])
                with patch.object(replies, "generate_wav", return_value=RAW_AUDIO) as generate:
                    result = replies.render_reply(identifier, replies.ReplyRequest(text="当前状态", revision=revision))
                    self.assertEqual(result.body, PLAYBACK_AUDIO)
                    generate.assert_called_once_with("产线目前正在仿真。", "58", 1)
                path, auth, request = calls[0]
                self.assertEqual((path, auth), ("/v1/chat/completions", "Bearer test-only-key"))
                self.assertEqual(request["messages"][-1]["content"], "当前状态")
                self.assertTrue(request["messages"][0]["content"].startswith(replies.ASSISTANT_SYSTEM_PROMPT + "\n\n"))
                self.assertIn("用一句话回答", request["messages"][0]["content"])
                self.assertEqual(list(self.directory.glob("*.wav")), [])
                replaced = replies.set_ai(replies.AIUpdate(apiUrl="https://different.example/v1", model="new-model"))
                self.assertFalse(replaced["hasApiKey"])
            finally:
                provider.shutdown()
                worker.join()
