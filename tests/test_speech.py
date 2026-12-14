import asyncio
import json
import unittest
from pathlib import Path
from threading import Event
from unittest.mock import patch

import numpy as np
from starlette.websockets import WebSocket

from server import speech_api
from server.speech import Engines, Recognition, Settings, declines_action, spoken_command, strip_wake_prefix


class FakeStream:
    def accept_waveform(self, _rate, _samples):
        pass


class FakeModel:
    def __init__(self):
        self.text = ""
        self.endpoint = False
        self.ready = False

    def create_stream(self):
        self.reset(None)
        return FakeStream()

    def is_ready(self, _stream):
        return self.ready

    def decode_stream(self, _stream):
        self.ready = False

    def get_result(self, _stream):
        return self.text

    def is_endpoint(self, _stream):
        return self.endpoint

    def reset(self, _stream):
        self.text = ""
        self.endpoint = False


class BrowserSpeechTests(unittest.IsolatedAsyncioTestCase):
    async def test_browser_silence_keeps_listening_without_the_native_microphone(self):
        incoming, outgoing = asyncio.Queue(), asyncio.Queue()
        socket = WebSocket({
            "type": "websocket", "scheme": "ws", "path": "/ws/v1/speech",
            "query_string": b"source=browser&rate=48000",
            "headers": [(b"host", b"localhost:18872"), (b"origin", b"http://localhost:18872")],
            "client": ("127.0.0.1", 54321),
        }, incoming.get, outgoing.put)
        incoming.put_nowait({"type": "websocket.connect"})

        class ProbeRecognition(Recognition):
            def accept(self, samples):
                super().accept(samples)
                self.publish("accepted_audio", rate=self.rate, size=len(samples), peak=float(np.max(samples)))

        settings = Settings.model_validate_json(Path(speech_api.__file__).with_name("speech_config.json").read_text(encoding="utf-8"))
        engines = Engines(settings, {}, FakeModel(), FakeModel())
        with patch.object(speech_api, "engines", engines), patch.object(speech_api, "Recognition", ProbeRecognition), \
                patch.dict("sys.modules", {"sounddevice": None}):
            session = asyncio.create_task(speech_api.speech_events(socket))

            async def receive():
                frame = await asyncio.wait_for(outgoing.get(), 2)
                return json.loads(frame["text"])

            try:
                self.assertEqual((await asyncio.wait_for(outgoing.get(), 2))["type"], "websocket.accept")
                self.assertEqual((await receive())["state"], "idle")
                silence = bytes(960 * 4)
                for _ in range(105):
                    incoming.put_nowait({"type": "websocket.receive", "bytes": silence})
                    frame = await receive()
                    self.assertEqual((frame["type"], frame["rate"], frame["size"], frame["peak"]),
                                     ("accepted_audio", 48000, 960, 0))
                incoming.put_nowait({"type": "websocket.receive", "text": "suspend"})
                self.assertEqual((await receive())["state"], "suspended")
                incoming.put_nowait({"type": "websocket.receive", "text": "resume"})
                self.assertEqual((await receive())["reason"], "resumed")
                signal = np.full(960, .125, dtype="<f4").tobytes()
                incoming.put_nowait({"type": "websocket.receive", "bytes": signal})
                self.assertEqual((await receive())["peak"], .125)
            finally:
                incoming.put_nowait({"type": "websocket.disconnect", "code": 1000})
                await asyncio.wait_for(session, 2)


class SpeechTests(unittest.TestCase):
    def setUp(self):
        config = Path(__file__).resolve().parents[1] / "server/speech_config.json"
        self.settings = Settings.model_validate_json(config.read_text(encoding="utf-8"))
        self.kws, self.asr = FakeModel(), FakeModel()
        self.commands = self.settings.command_index()
        engines = Engines(self.settings, self.commands, self.kws, self.asr)
        self.events = []
        self.rate = 16000
        self.frame = np.zeros(self.rate // 50, dtype=np.float32)
        self.recognition = Recognition(engines, self.rate, self.events.append)
        self.recognition.standby("started")

    def test_overflow_resets_detection_but_only_warns_for_interrupted_speech(self):
        for mode in ("standby", "barge_in", "wake", "direct"):
            with self.subTest(mode=mode):
                audio, stop, barge = speech_api.AudioFrames(self.rate), Event(), Event()
                events = []
                if mode == "barge_in":
                    barge.set()

                def emit(event):
                    events.append(event)
                    if event["type"] == "state":
                        audio.push(self.frame)

                class SlowRecognition(Recognition):
                    stalled = False

                    def accept(self, samples):
                        if self.stalled:
                            stop.set()
                            return
                        self.stalled = True
                        if mode == "wake":
                            self.start_listening("wake")
                        for _ in range(audio.pending.maxsize + 1):
                            audio.push(samples)

                with patch.object(speech_api, "Recognition", SlowRecognition):
                    speech_api.recognize_frames(audio, self.recognition.engines, emit, stop, Event(),
                                                None, barge, direct=mode == "direct")
                errors = [event for event in events if event["type"] == "error"]
                self.assertEqual([e["code"] for e in errors], ["audio_overflow"] if mode in ("wake", "direct") else [])
                expected = {"barge_in": "suspended", "direct": "listening"}.get(mode, "idle")
                self.assertEqual(events[-1]["state"], expected)
                self.assertEqual(events[-1]["reason"], "barge_in" if mode == "barge_in" else "audio_overflow")
                self.assertFalse(audio.overflow.is_set())

    def wake(self):
        self.kws.ready = True
        self.kws.text = "你好小智"
        self.recognition.accept(self.frame)

    def transcript(self, text, final=True):
        self.asr.text = text
        self.asr.endpoint = final
        self.recognition.accept(self.frame)

    def start_direct(self):
        engines = self.recognition.engines
        self.events.clear()
        self.recognition = Recognition(engines, self.rate, self.events.append, direct=True)
        self.recognition.start("started")

    def test_direct_listening_is_ready_before_the_first_utterance(self):
        self.start_direct()
        self.assertEqual([(event["type"], event["state"], event["reason"]) for event in self.events],
                         [("state", "listening", "started")])
        self.transcript("你好小志")
        spoken = next(event for event in self.events if event["type"] == "transcript")
        self.assertEqual(spoken["text"], "你好小志")
        self.assertTrue(spoken["isFinal"])
        self.assertEqual(spoken["sessionId"], self.events[0]["sessionId"])
        self.assertEqual(self.events[-1]["reason"], "next_utterance")

    def test_direct_listening_stops_after_timeout_or_end_session(self):
        for reason in ("no_speech", "idle_timeout", "end_session"):
            with self.subTest(reason=reason):
                self.start_direct()
                if reason == "end_session":
                    self.transcript("结束对话")
                else:
                    seconds = self.settings.noSpeechTimeoutSeconds
                    if reason == "idle_timeout":
                        self.transcript("一条普通话短句")
                        seconds = self.settings.idleTimeoutSeconds
                    for _ in range(int(seconds * 50)):
                        self.recognition.accept(self.frame)
                self.assertTrue(self.recognition.finished)
                self.assertEqual(self.events[-1]["state"], "stopped")
                self.assertEqual(self.events[-1]["reason"], reason)
                self.transcript("查看机器人")
                self.assertEqual(self.events[-1]["reason"], reason)

    def test_direct_listening_resumes_without_wake_after_playback(self):
        self.start_direct()
        initial_session = self.events[0]["sessionId"]
        self.recognition.suspend()
        self.transcript("查看机器人")
        self.assertEqual(self.events[-1]["state"], "suspended")
        self.recognition.start("resumed")
        self.assertEqual(self.events[-1]["state"], "listening")
        self.assertEqual(self.events[-1]["reason"], "resumed")
        self.assertNotEqual(self.events[-1]["sessionId"], initial_session)
        self.transcript("打开程序监控")
        command = next(event for event in self.events if event["type"] == "command")
        self.assertEqual(command["commandId"], "show_program_monitor")

    def test_wake_word_cycle_executes_one_utterance_then_returns_to_standby(self):
        # Before wake, utterances are ignored
        self.transcript("打开轨迹点云")
        self.assertEqual([event["type"] for event in self.events], ["state"])
        self.asr.reset(None)

        # Wake via "你好小智"
        self.wake()
        self.assertEqual(self.events[-1]["state"], "listening")

        # Pure wake-word echo should be stripped and keep listening
        self.transcript("你好小智")
        self.assertEqual(self.events[-1]["state"], "listening")
        self.assertFalse([e for e in self.events if e["type"] == "transcript" and e.get("isFinal")])

        # Actual command executes and returns to standby waiting for next "你好小智"
        self.transcript("帮我切到轨迹点云页面")
        commands = [event for event in self.events if event["type"] == "command"]
        self.assertEqual([event["commandId"] for event in commands], ["show_replay"])
        self.assertEqual(self.events[-1]["state"], "idle")
        self.assertEqual(self.events[-1]["reason"], "completed")

        # Next utterance without saying "你好小智" again must NOT trigger
        self.transcript("打开场景编辑")
        self.assertEqual(len([e for e in self.events if e["type"] == "command"]), 1)

        # Say "你好小智" + command in one breath after waking
        self.wake()
        self.transcript("你好小智，打开场景编辑")
        commands = [event for event in self.events if event["type"] == "command"]
        self.assertEqual([event["commandId"] for event in commands], ["show_replay", "show_editor"])
        self.assertEqual(self.events[-1]["state"], "idle")

    def test_fuzzy_command_matching_and_safety_guards(self):
        cases = {
            "打开轨迹点云": "show_replay",
            "帮我切换到轨迹点云": "show_replay",
            "大开鬼迹点云": "show_replay",
            "去场景编辑界面看看": "show_editor",
            "切到作业蓝图": "show_blueprint",
            "打开后端通信": "show_communication",
            "打开 HMI 监控": "show_hmi",
            "帮我切到人机界面": "show_hmi",
            "看一下网络拓扑": "show_communication",
            "打开 AI 实验室": "show_developer",
            "进入AI实验室": "show_developer",
            "帮我转到 a i 实验室页面": "show_developer",
            "打开开发者工具": "show_developer",
            "进入开发者模式": "show_developer",
            "切到深色模式": "theme_dark",
            "换成浅色主题": "theme_light",
            "复位视角": "reset_view",
            "隐藏TCP轨迹": "hide_trace",
            "显示轨迹": "show_trace",
            "收起监控面板": "collapse_panel",
            "启动蓝图": "blueprint_start",
            "暂停蓝图": "blueprint_pause",
            "停止蓝图": "blueprint_stop",
            "新增对话": "new_conversation",
            "查看对话历史": "open_history",
            "查看机器人。": "focus_robot",
        }
        for phrase, expected in cases.items():
            with self.subTest(phrase=phrase):
                self.assertEqual(spoken_command(self.commands, phrase), expected)

        # Negations and questions must NOT trigger navigation/control commands
        for blocked in (
            "不要查看机器人",
            "不要打开视觉质检",
            "不要打开 AI 实验室",
            "不查看机器人",
            "能不能查看机器人",
            "查看机器人？",
            "后端通信为什么断开了",
            "轨迹点云是什么意思",
            "分析轨迹点云",
            "帮我优化机器人的点云轨迹",
            "今天异常原因分析一下",
            "汇报上一次的作业情况",
            "查一下最新的作业历史记录",
            "最近一次点胶怎么样",
        ):
            with self.subTest(blocked=blocked):
                self.assertIsNone(spoken_command(self.commands, blocked))

        for retired in ("打开生产数据", "查看产量统计", "良率统计"):
            with self.subTest(retired=retired):
                self.assertIsNone(spoken_command(self.commands, retired))

        self.assertEqual(strip_wake_prefix("你好，小智，打开后端通信", "你好，小智"), "打开后端通信")
        self.assertEqual(strip_wake_prefix("你好小志", "你好，小智"), "")

    def test_declined_action_is_reported_in_the_final_transcript_without_a_command(self):
        self.wake()
        self.transcript("不要打开视觉质检")
        final = next(event for event in self.events if event["type"] == "transcript" and event["isFinal"])
        self.assertTrue(final["declined"])
        self.assertFalse(declines_action("不显示 J2 负载怎么办？"))
        self.assertIsNone(final["commandId"])
        self.assertFalse(any(event["type"] == "command" for event in self.events))
        self.assertFalse(declines_action("不合格的视觉质检结果有哪些？"))
        self.assertFalse(declines_action("为什么不能打开视觉质检？"))

    def test_no_speech_expires_and_returns_to_standby(self):
        self.wake()
        for _ in range(int(self.settings.noSpeechTimeoutSeconds * 50)):
            self.recognition.accept(self.frame)
        self.assertEqual(self.events[-1]["state"], "idle")
        self.assertEqual(self.events[-1]["reason"], "no_speech")

    def test_suspend_discards_session_and_end_session_returns_to_standby(self):
        self.wake()
        self.recognition.suspend()
        self.transcript("查看机器人")
        self.assertEqual(self.events[-1]["state"], "suspended")
        self.asr.reset(None)
        self.recognition.standby("resumed")
        self.wake()
        self.transcript("结束对话")
        self.assertEqual(self.events[-2]["commandId"], "end_session")
        self.assertEqual(self.events[-1]["reason"], "end_session")
        self.assertEqual(self.events[-1]["state"], "idle")


    def test_workpiece_homophone_in_partial_and_final(self):
        self.assertIn("工件", self.settings.hotwords)
        self.start_direct()
        self.transcript("当前弓箭", final=False)
        self.transcript("分析当前弓箭")
        partial, final = [event for event in self.events if event["type"] == "transcript"]
        self.assertEqual(partial["text"], "当前工件")
        self.assertEqual(final["text"], "分析当前工件")
        self.assertEqual(final["rawText"], "分析当前弓箭")

    def test_wake_preserves_first_syllable_before_keyword_confirmation(self):
        for _ in range(25):
            self.recognition.accept(self.frame)
        first = np.ones_like(self.frame)
        self.recognition.accept(first)
        for _ in range(19):
            self.recognition.accept(self.frame)
        with patch.object(self.recognition, "listen") as listen:
            self.wake()
        buffered = listen.call_args.args[0]
        self.assertEqual(len(buffered), self.rate // 2)
        np.testing.assert_array_equal(buffered[-21 * len(first):-20 * len(first)], first)

    def test_resume_keeps_first_queued_frame(self):
        audio, stop, pause, resume = speech_api.AudioFrames(self.rate), Event(), Event(), Event()
        pause.set()
        heard = []
        def emit(event):
            if event.get("state") == "suspended":
                resume.set()
                pause.clear()
                audio.push(np.ones_like(self.frame))
            elif event.get("state") == "listening":
                audio.push(self.frame)

        class Listener(Recognition):
            def accept(self, samples):
                heard.append(samples)
                stop.set()

        with patch.object(speech_api, "Recognition", Listener):
            speech_api.recognize_frames(audio, self.recognition.engines, emit, stop, pause, resume, None, direct=False)
        np.testing.assert_array_equal(heard[0], np.ones_like(self.frame))

    def test_wake_reply_suspend_and_resume_listening(self):
        self.assertEqual(self.events[0]["state"], "idle")
        self.assertEqual(self.events[0]["wakeReply"], "我在，请说")
        self.wake()
        wake_events = [event for event in self.events if event["type"] == "wake"]
        self.assertEqual(len(wake_events), 1)
        self.assertEqual(wake_events[0]["reply"], "我在，请说")

        # Client suspends mic while playing "我在，请说", then resumes directly into listening.
        self.recognition.suspend()
        self.assertEqual(self.events[-1]["state"], "suspended")
        self.recognition.start_listening("resumed")
        self.assertEqual(self.events[-1]["state"], "listening")
        self.assertEqual(self.events[-1]["reason"], "resumed")
        self.assertEqual(len([event for event in self.events if event["type"] == "wake"]), 1)

        # User speaks command after wake reply finishes -> executes and returns to standby.
        self.transcript("打开后端通信")
        self.assertEqual(self.events[-2]["commandId"], "show_communication")
        self.assertEqual(self.events[-1]["state"], "idle")
        self.assertEqual(self.events[-1]["reason"], "completed")

    def test_barge_in_during_playback_interrupts_and_relistens(self):
        # Enter barge-in wake monitoring while assistant TTS is playing.
        self.recognition.monitor_wake()
        self.assertEqual(self.events[-1]["state"], "suspended")
        self.assertEqual(self.events[-1]["reason"], "barge_in")
        self.assertTrue(self.recognition.barge_in)

        # Assistant's own speech (no wake keyword) must NOT produce transcripts.
        self.asr.text = "当前作业累计时长十八秒"
        self.asr.endpoint = True
        self.recognition.accept(self.frame)
        self.assertFalse(any(event["type"] == "transcript" for event in self.events))
        self.asr.reset(None)

        # User says "你好小智" mid-playback -> interrupts and enters listening.
        self.wake()
        wake_events = [event for event in self.events if event["type"] == "wake"]
        self.assertEqual(len(wake_events), 1)
        self.assertTrue(wake_events[0].get("interrupted"))
        self.assertFalse(self.recognition.barge_in)
        self.assertEqual(self.events[-1]["state"], "listening")

        # Misrecognized command "打开国际点云" is auto-corrected to "打开轨迹点云" and executes show_replay.
        self.transcript("打开国际点云")
        final_transcript = [event for event in self.events if event["type"] == "transcript" and event["isFinal"]][-1]
        self.assertEqual(final_transcript["text"], "打开轨迹点云")
        self.assertEqual(final_transcript["rawText"], "打开国际点云")
        self.assertEqual(final_transcript["commandId"], "show_replay")
        self.assertEqual(self.events[-1]["state"], "idle")
        self.assertEqual(self.events[-1]["reason"], "completed")

    def test_phonetic_and_typo_correction(self):
        from server.speech_correction import correct_speech_text

        pairs = {
            "打开国际点云": ("打开轨迹点云", "show_replay"),
            "切到国基点云": ("切到轨迹点云", "show_replay"),
            "帮我打开长静编辑": ("帮我打开场景编辑", "show_editor"),
            "打开后段通讯": ("打开后端通信", "show_communication"),
            "切到左页蓝图": ("切到作业蓝图", "show_blueprint"),
            "进入开发着模式": ("进入开发者模式", "show_developer"),
            "付位视角": ("复位视角", "reset_view"),
            "聚焦机戒臂": ("聚焦机械臂", "focus_robot"),
            "切换深设模式": ("切换深色模式", "theme_dark"),
            "打开 H M I 监控": ("打开 HMI 监控", "show_hmi"),
            "现在谁二的负载是多少": ("现在J2的负载是多少", None),
            "现在谁二的负债是多少": ("现在J2的负载是多少", None),
            "现在只为二的负载是多少": ("现在J2的负载是多少", None),
        }
        for raw, (expected_text, expected_cmd) in pairs.items():
            with self.subTest(raw=raw):
                self.assertEqual(correct_speech_text(raw), expected_text)
                self.assertEqual(spoken_command(self.commands, raw), expected_cmd)

        self.assertEqual(correct_speech_text("攻坚现在在哪里"), "工件现在在哪里")
        self.assertEqual(correct_speech_text("查看哓箭的质检结果"), "查看工件的质检结果")
        self.assertEqual(correct_speech_text("技术攻坚计划"), "技术攻坚计划")

        # Everyday prose must NOT be falsely rewritten.
        for prose in ("国际新闻今天有什么？", "昨夜下雨了", "为什么天空是蓝色的？"):
            with self.subTest(prose=prose):
                self.assertEqual(correct_speech_text(prose), prose)
        self.assertEqual(correct_speech_text("汇报上依次的作业情况"), "汇报上一次的作业情况")

    def test_hotword_lines_filters_unsupported_tokens_and_deduplicates(self):
        from server.speech import hotword_lines

        vocab = {"场", "景", "编", "辑", "作", "业", "蓝", "图", "点", "云"}
        lines = hotword_lines(
            ["场景编辑", "场景编辑", "轨迹点云", "作业，蓝图！", "点云", "a"],
            vocab,
        )
        self.assertEqual(lines, ["场 景 编 辑", "作 业 蓝 图", "点 云"])

    def test_incomplete_leading_utterance_waits_for_continuation(self):
        from server.speech import is_incomplete_utterance

        for fragment in ("请打开", "帮我切换到", "汇报上一次的", "查一下最新", "请"):
            with self.subTest(fragment=fragment):
                self.assertTrue(is_incomplete_utterance(fragment))
        for complete in ("打开轨迹点云", "复位视角", "汇报上一次的作业情况", "结束对话"):
            with self.subTest(complete=complete):
                self.assertFalse(is_incomplete_utterance(complete))

        # 1. User says "请打开", pauses so endpoint triggers -> must stay listening, NOT finalize!
        self.wake()
        self.asr.text = "请打开"
        self.asr.endpoint = True
        self.recognition.accept(self.frame)
        self.assertEqual(self.events[-1]["type"], "transcript")
        self.assertFalse(self.events[-1]["isFinal"])
        self.assertEqual(self.events[-1]["text"], "请打开")
        self.assertEqual(self.recognition.pending_text, "请打开")
        self.assertIsNotNone(self.recognition.asr_stream)

        # 2. User finishes saying "轨迹点云" -> combined into "请打开轨迹点云" and executes show_replay!
        self.asr.text = "轨迹点云"
        self.asr.endpoint = True
        self.recognition.accept(self.frame)
        finals = [event for event in self.events if event["type"] == "transcript" and event["isFinal"]]
        self.assertEqual(len(finals), 1)
        self.assertEqual(finals[0]["text"], "请打开轨迹点云")
        self.assertEqual(finals[0]["commandId"], "show_replay")
        self.assertEqual(self.events[-1]["state"], "idle")

        # 3. Same for "汇报上一次的" + pause + "作业情况"
        self.wake()
        self.asr.text = "汇报上一次的"
        self.asr.endpoint = True
        self.recognition.accept(self.frame)
        self.assertEqual(self.recognition.pending_text, "汇报上一次的")
        self.asr.text = "作业情况"
        self.asr.endpoint = True
        self.recognition.accept(self.frame)
        finals = [event for event in self.events if event["type"] == "transcript" and event["isFinal"]]
        self.assertEqual(finals[-1]["text"], "汇报上一次的作业情况")

        # 4. If user stops completely after "请打开", grace period expires cleanly without hanging.
        self.wake()
        self.asr.text = "请打开"
        self.asr.endpoint = True
        self.recognition.accept(self.frame)
        self.asr.text = ""
        self.asr.endpoint = False
        grace_frames = int(self.settings.incompleteGraceMs / 20) + 2
        for _ in range(grace_frames):
            self.recognition.accept(self.frame)
        finals = [event for event in self.events if event["type"] == "transcript" and event["isFinal"]]
        self.assertEqual(finals[-1]["text"], "请打开")
        self.assertEqual(self.events[-1]["state"], "idle")


if __name__ == "__main__":
    unittest.main()
