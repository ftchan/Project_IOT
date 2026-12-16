"""Offline wake, streaming transcription and fuzzy command matching."""

from collections import deque
from dataclasses import dataclass
from functools import lru_cache
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import unicodedata
from uuid import uuid4

import numpy as np
from pydantic import BaseModel, Field

from .operation_analysis import QUALITY_COUNTS, QUALITY_RANKING, QUALITY_SUBJECT, RECENT_INSPECTIONS, RECORD_ACTION
from .speech_correction import correct_speech_text

from .speech_models import ASR, KWS, model_directory

SAMPLE_RATE = 16000
FRAME_MS = 20
PRE_ROLL_MS = 500

_NEGATION_RE = re.compile(r"(?:不要|不想|不能|不用|别|禁止|取消|不打开|不查看|不切换|不显示|不隐藏|不关闭|不启动|不运行)")
_QUESTION_RE = re.compile(r"(?:[？?]|吗$|么$|能不能|可不可以|可以吗|是不是|是否|为什么|怎么|什么是|是什么|有哪些|多少|几点|在哪|哪里|如何)")
_POLITE_PREFIX_RE = re.compile(r"^(?:请|麻烦|帮我|给我|帮忙|我想|我要|现在|立刻|马上|顺便|先|再|去|把)+")
_POLITE_SUFFIX_RE = re.compile(r"(?:一下|一下子|看看|吧|呀|啊|呢|呗|了|页面|界面|面板|窗口|模块|页签|视图|功能)+$")
_ACTION_PREFIX_RE = re.compile(r"^(?:打开|大开|打楷|开启|切到|切换到|切回|切回到|转到|跳转到|进入|去到|前往|回到|返回|查看|看看|看下|看一下|显示|展示|展开|收起|隐藏|关闭|关掉|启动|运行|开始|暂停|停止|重置|复位|恢复|聚焦|定位|切换|换到|换成|改成|设为)")
_DECLINE_PREFIX_RE = re.compile(r"^(?:不要|别|不用|不必|无需|不想|禁止|不)")
_BARE_INCOMPLETE_RE = re.compile(
    r"^(?:请|请问|帮我|请帮我|麻烦|麻烦你|给我|我想|我要|能不能|可以|那个|就是|然后|还有|再)*"
    r"(?:打开|大开|开启|切换|切换到|切到|切回|进入|回到|返回|查看|看看|看下|看一下|查一下|查查|查询|"
    r"汇报|汇报一下|报告|播报|播报一下|总结|总结一下|复盘|分析|分析一下|说说|讲讲|告诉我|"
    r"关闭|关掉|收起|隐藏|展开|显示|展示|聚焦|定位|启动|运行|开始|执行|暂停|停止|终止|复位|重置|换成|改成|调到)?$"
)
_DANGLING_SUFFIX_RE = re.compile(
    r"(?:的|把|将|对|给|向|往|从|到|和|与|跟|以及|关于|或者|还有|然后|并且|"
    r"上一次|上次|上一轮|上上次|最近一次|最新一次|最后一次|最近|最新|刚才|刚刚|今天|昨天|目前|当前)$"
)

# Common ASR homophone/alias fixes before keyword & pinyin matching
_HOMOPHONE_FIXES = (
    ("大开", "打开"),
    ("打楷", "打开"),
    ("切话", "切换"),
    ("切还", "切换"),
    ("鬼迹", "轨迹"),
    ("规迹", "轨迹"),
    ("桂迹", "轨迹"),
    ("典云", "点云"),
    ("电云", "点云"),
    ("场京", "场景"),
    ("长景", "场景"),
    ("蓝徒", "蓝图"),
    ("兰图", "蓝图"),
    ("通心", "通信"),
    ("同信", "通信"),
    ("通讯", "通信"),
    ("质捡", "质检"),
    ("只检", "质检"),
    ("机气人", "机器人"),
    ("几器人", "机器人"),
    ("深设", "深色"),
    ("浅设", "浅色"),
    ("爱欧", "IO"),
    ("I/O", "IO"),
    ("i/o", "IO"),
)

# Fuzzy keyword rules: (command_id, required_target_keywords, optional_action_keywords)
# Matched after stripping negation/question utterances so normal AI Q&A is unaffected.
_FUZZY_KEYWORDS: tuple[tuple[str, tuple[str, ...], tuple[str, ...]], ...] = (
    ("show_blueprint", ("作业蓝图", "蓝图编排", "积木编排", "逻辑编排", "蓝图"), ()),
    ("show_replay", ("轨迹点云", "点云回放", "轨迹回放", "点云"), ()),
    ("show_editor", ("场景编辑", "模型编辑", "编辑场景", "工作站编辑"), ()),
    ("show_communication", ("后端通信", "网络拓扑", "通信拓扑", "通信状态", "后端通讯"), ()),
    ("show_dev_operation", ("真实作业", "现场联调"), ()),
    ("show_dev_camera", ("USB相机", "工业相机", "相机拍照", "相机画面"), ()),
    ("show_dev_samples", ("测试样本", "样本测试"), ()),
    ("show_dev_comparison", ("同图调参", "视觉调参", "视觉对比", "参数对比"), ()),
    ("show_dev_files", ("照片质检", "上传照片", "照片检测", "上传图片"), ()),
    ("show_dev_history", ("质检历史", "检测历史", "历史质检"), ()),
    ("show_dev_speech", ("语音回复", "语音配置", "播报设置", "语音设置"), ()),
    ("show_developer", ("AI实验室", "开发者模式", "开发者", "视觉工作台", "调试工具"), ()),
    ("show_exchange", ("导入导出", "导入场景", "导出场景"), ()),
    ("show_overview", ("全景监控", "产线总览", "监控主页", "工站视图", "工作站视图", "首页", "主界面"), ()),
    ("show_production", ("产品监控", "生产监控", "工序监控", "六轴状态", "六轴角度"), ()),
    ("show_inspection", ("视觉质检", "胶路质检", "视觉检测", "质检面板"), ()),
    ("show_program_monitor", ("程序监控", "RAPID程序", "机器人程序"), ()),
    ("show_hmi", ("HMI监控", "HMI面板", "人机界面"), ()),
    ("show_io_debug", ("IO调试", "点位调试"), ()),
    ("focus_robot", ("聚焦机器人", "查看机器人", "定位机器人", "聚焦机械臂", "查看机械臂", "靠近机器人", "看机器人", "看机械臂"), ()),
    ("reset_view", ("复位视角", "重置视角", "恢复视角", "默认视角", "视角复位", "恢复默认视角"), ()),
    ("hide_trace", ("轨迹", "TCP轨迹", "点云轨迹"), ("关闭", "隐藏", "关掉", "取消")),
    ("show_trace", ("轨迹", "TCP轨迹", "点云轨迹"), ("开启", "打开", "显示", "展示")),
    ("toggle_trace", ("切换轨迹", "切换TCP轨迹", "轨迹开关"), ()),
    ("collapse_panel", ("监控面板", "右侧面板", "信息面板", "面板"), ("收起", "隐藏", "折叠", "关闭")),
    ("expand_panel", ("监控面板", "右侧面板", "信息面板", "面板"), ("展开", "显示", "打开")),
    ("blueprint_pause", ("蓝图", "作业", "模拟", "运行"), ("暂停",)),
    ("blueprint_stop", ("蓝图", "作业", "模拟", "运行"), ("停止", "终止", "复位")),
    ("blueprint_start", ("蓝图", "模拟"), ("运行", "启动", "开始", "执行")),
    ("theme_dark", ("深色模式", "深色主题", "暗色模式", "夜间模式", "黑夜模式", "深色", "暗色", "夜间"), ()),
    ("theme_light", ("浅色模式", "浅色主题", "亮色模式", "日间模式", "白天模式", "浅色", "亮色", "日间"), ()),
    ("toggle_theme", ("切换主题", "换个主题", "切换深浅色", "深浅色"), ()),
    ("new_conversation", ("新增对话", "新建对话", "新对话", "开启新对话", "开始新对话", "重新对话"), ()),
    ("open_history", ("对话历史", "历史对话", "历史会话", "历史记录", "会话列表", "聊天记录"), ()),
    ("close_assistant", ("产线助手", "助手", "对话"), ("关闭", "收起", "隐藏")),
    ("open_assistant", ("产线助手", "助手", "对话"), ("打开", "展开", "显示")),
    ("speak_analysis", ("播报当前工件", "播报工件分析", "播报分析"), ()),
    ("analyze_workpiece", ("分析当前工件", "当前工件分析"), ()),
    ("end_session", ("结束对话", "退出对话", "休眠", "退下", "先这样"), ()),
)

_QUERY_BLOCK_WORDS = (
    "原因", "为什么", "怎么样", "如何", "异常", "故障", "报错", "诊断", "报告", "汇报", "总结", "复盘",
    "区别", "差异", "解释", "说明", "上一次", "上次", "上一轮", "上上次", "最近一次", "最新一次",
    "最近", "最新", "刚才那次", "刚拍完", "刚做完", "刚完成", "作业情况", "生产情况", "今天", "今日", "昨天", "昨日", "前天",
    "多少", "几个", "几条", "第几行",
)


def command_text(text):
    normalized = unicodedata.normalize("NFKC", text)
    cleaned = re.sub(r"[\s，,、。\.!！；;：:]+", "", normalized)
    return cleaned


def _normalize_for_fuzzy(text: str) -> str:
    cleaned = command_text(text)
    for src, dst in _HOMOPHONE_FIXES:
        cleaned = cleaned.replace(src, dst)
    return cleaned.upper()


@lru_cache(maxsize=256)
def syllables(phrase):
    from pypinyin import lazy_pinyin
    return tuple(lazy_pinyin(phrase.lower()))


def strip_wake_prefix(text: str, wake_word: str) -> str:
    """Remove a leading wake-word echo (e.g. '你好小智' / '你好小志') from ASR text."""
    raw = text.strip()
    if not raw:
        return ""
    wake_clean = re.sub(r"[\s，,、。\.!！?？]+", "", unicodedata.normalize("NFKC", wake_word))
    if not wake_clean:
        return raw
    wake_syl = syllables(wake_clean)
    wake_len = len(wake_clean)
    # Match prefix characters while ignoring punctuation/spaces.
    chars = []
    indices = []
    for idx, ch in enumerate(raw):
        if re.match(r"[\s，,、。\.!！?？：:]", ch):
            continue
        chars.append(ch)
        indices.append(idx)
        if len(chars) >= wake_len:
            break
    if len(chars) == wake_len:
        candidate = "".join(chars)
        cand_syl = syllables(candidate)
        if candidate == wake_clean or cand_syl == wake_syl:
            tail = raw[indices[-1] + 1:]
            return re.sub(r"^[\s，,、。\.!！?？：:]+", "", tail)
        # Tolerate 1-syllable near-homophone on wake word echo (e.g., 你好小志/你好小知)
        if len(cand_syl) == len(wake_syl):
            diffs = sum(a != b for a, b in zip(cand_syl, wake_syl))
            if diffs == 0 or (diffs == 1 and cand_syl[:2] == wake_syl[:2]):
                tail = raw[indices[-1] + 1:]
                return re.sub(r"^[\s，,、。\.!！?？：:]+", "", tail)
    # Also ignore standalone trailing short alias like "小智" immediately after KWS
    short_alias = wake_clean[-2:] if len(wake_clean) >= 2 else wake_clean
    cleaned_raw = re.sub(r"[\s，,、。\.!！?？：:]+", "", raw)
    if cleaned_raw == short_alias or (len(cleaned_raw) == len(short_alias) and syllables(cleaned_raw) == syllables(short_alias)):
        return ""
    return raw


def _fuzzy_keyword_match(text_norm: str) -> str | None:
    if not text_norm or len(text_norm) > 22:
        return None
    if any(word in text_norm for word in _QUERY_BLOCK_WORDS) or RECORD_ACTION.search(text_norm) or RECENT_INSPECTIONS.search(text_norm):
        return None
    if (QUALITY_SUBJECT.search(text_norm) or "拍照" in text_norm) and (
        re.search(r"结果|记录|判定|合格|未通过|没(?:有)?通过|达标|缺口|覆盖率|有问题", text_norm) or
        QUALITY_COUNTS.search(text_norm) or any(pattern.search(text_norm) for pattern in QUALITY_RANKING.values())
    ):
        return None
    if re.search(r"程序|RAPID|源码", text_norm) and re.search(r"分析|评审|审查|检查|解读|评估|改进", text_norm):
        return None
    if re.search(r"优化|采样|坐标|走位|时长|节拍|行号|连上|联机|离线|掉线|点位值|读数|数值|"
                 r"(?:六轴|关节|PLC|机器人程序|TCP|轨迹|点云|后端通信).{0,8}记录", text_norm):
        return None

    # 1. Exact/substring keyword match (longest target keyword wins)
    best: tuple[int, str] | None = None
    for command_id, targets, actions in _FUZZY_KEYWORDS:
        if actions and not any(act in text_norm for act in actions):
            continue
        for target in targets:
            t_upper = target.upper()
            if t_upper in text_norm:
                score = len(t_upper) + (2 if actions else 0)
                if best is None or score > best[0]:
                    best = (score, command_id)
    if best is not None:
        return best[1]

    # 2. Pinyin syllable fuzzy match on core target (tolerates ASR homophones across all commands)
    stripped = _POLITE_SUFFIX_RE.sub("", _POLITE_PREFIX_RE.sub("", text_norm))
    core = _ACTION_PREFIX_RE.sub("", stripped) or stripped
    if len(core) < 2:
        return None
    core_syl = syllables(core)
    text_syl = syllables(stripped)
    matches = set()
    for command_id, targets, actions in _FUZZY_KEYWORDS:
        if actions and not any(act in stripped or syllables(act) == text_syl[:len(syllables(act))] for act in actions):
            continue
        for target in targets:
            t_syl = syllables(target)
            if len(t_syl) < 2:
                continue
            if core_syl == t_syl:
                matches.add(command_id)
                break
            if len(core_syl) == len(t_syl) and len(t_syl) >= 3:
                diffs = [(a, b) for a, b in zip(core_syl, t_syl) if a != b]
                if len(diffs) == 1 and (
                    set(diffs[0]) == {"jian", "qian"}
                    or diffs[0][0][:2] == diffs[0][1][:2]
                ):
                    matches.add(command_id)
                    break
    return matches.pop() if len(matches) == 1 else None


def is_incomplete_utterance(text: str) -> bool:
    """Detect unfinished leading fragments like '请打开' or '汇报上一次的' so ASR waits for the rest."""
    cleaned = re.sub(r"[\s，,、。\.!！?？；;：:]+", "", unicodedata.normalize("NFKC", correct_speech_text(text)))
    if not cleaned:
        return False
    if len(cleaned) == 1:
        return True
    if _BARE_INCOMPLETE_RE.fullmatch(cleaned):
        return True
    if _DANGLING_SUFFIX_RE.search(cleaned):
        return True
    return False


def declines_action(text):
    stripped = _POLITE_PREFIX_RE.sub("", _normalize_for_fuzzy(text))
    prefix = _DECLINE_PREFIX_RE.match(stripped)
    if not prefix or _QUESTION_RE.search(stripped):
        return False
    return bool(_ACTION_PREFIX_RE.match(_POLITE_PREFIX_RE.sub("", stripped[prefix.end():])))


def spoken_command(commands, transcript):
    raw = unicodedata.normalize("NFKC", correct_speech_text(transcript)).strip()
    if not raw:
        return None
    if _QUESTION_RE.search(raw):
        return None
    compact = command_text(raw)
    if not compact:
        return None
    if _NEGATION_RE.search(compact) or declines_action(raw):
        return None
    if compact in commands:
        return commands[compact]

    # Normalize ASR homophones and strip polite wrappers
    norm = _normalize_for_fuzzy(raw)
    if norm in commands:
        return commands[norm]
    stripped = _POLITE_SUFFIX_RE.sub("", _POLITE_PREFIX_RE.sub("", norm))
    if stripped in commands:
        return commands[stripped]

    # Exact pinyin match against configured command index
    if 2 <= len(stripped) <= 12:
        heard = syllables(stripped)
        exact_pinyin = {
            cmd for phrase, cmd in commands.items()
            if len(phrase) == len(stripped) and syllables(phrase) == heard
        }
        if len(exact_pinyin) == 1:
            return exact_pinyin.pop()

    # Fuzzy keyword + pinyin match for common project operations
    return _fuzzy_keyword_match(norm)


class Settings(BaseModel):
    wakeWord: str = Field(min_length=1, max_length=40)
    wakeReply: str = Field(default="我在，请说", min_length=1, max_length=60)
    wakeThreshold: float = Field(gt=0, le=1)
    wakeScore: float = Field(gt=0)
    endpointSilenceMs: int = Field(ge=200, le=3000)
    incompleteGraceMs: int = Field(default=2400, ge=500, le=6000)
    noSpeechTimeoutSeconds: float = Field(gt=0)
    idleTimeoutSeconds: float = Field(gt=0)
    hotwordsScore: float = Field(default=1.5, ge=0, le=10)
    hotwords: list[str] = Field(default_factory=list)
    corrections: dict[str, str] = Field(default_factory=dict)
    commands: dict[str, list[str]]

    def command_index(self):
        index = {}
        for command_id, phrases in self.commands.items():
            for phrase in phrases:
                key = command_text(phrase)
                if not key or key in index:
                    raise ValueError(f"语音指令为空或重复：{phrase}")
                index[key] = command_id
        return index


def load_settings():
    config_path = Path(os.environ.get("IOT_SPEECH_CONFIG", Path(__file__).with_name("speech_config.json")))
    return Settings.model_validate_json(config_path.read_text(encoding="utf-8"))


def keyword_line(wake_word, vocabulary):
    from pypinyin import lazy_pinyin, Style
    from pypinyin.contrib.tone_convert import to_finals_tone, to_initials

    phrase = re.sub(r"[\s，,！!。]+", "", wake_word)
    if not re.fullmatch(r"[\u4e00-\u9fff]{2,16}", phrase):
        raise ValueError("唤醒词需要包含 2 至 16 个汉字")
    tokens = []
    for syllable in lazy_pinyin(phrase, style=Style.TONE):
        initial = to_initials(syllable, strict=False)
        final = to_finals_tone(syllable, strict=False)
        tokens.extend(filter(None, (initial, final)) if initial or final else [syllable])
    if not set(tokens) <= vocabulary:
        raise ValueError("唤醒词包含当前模型词表不支持的拼音")
    return " ".join([*tokens, f"@{phrase}"])


def hotword_lines(hotwords, vocabulary):
    """Format CJK hotwords supported by the ASR token table for modified_beam_search."""
    lines = []
    seen = set()
    for raw in hotwords:
        phrase = re.sub(r"[\s，,、。\.!！?？；;：:]+", "", unicodedata.normalize("NFKC", str(raw)))
        if len(phrase) < 2 or phrase in seen:
            continue
        if all(ch in vocabulary for ch in phrase):
            seen.add(phrase)
            lines.append(" ".join(phrase))
    return lines


def feed(model, stream, rate, samples):
    stream.accept_waveform(rate, samples)
    while model.is_ready(stream):
        model.decode_stream(stream)


@dataclass(frozen=True)
class Engines:
    settings: Settings
    commands: dict[str, str]
    kws: object
    asr: object

    @classmethod
    def load(cls):
        import sherpa_onnx

        settings = load_settings()
        commands = settings.command_index()
        directory = model_directory()
        kws_paths, asr_paths = KWS.paths(directory), ASR.paths(directory)
        if any(not Path(path).is_file() or Path(path).stat().st_size == 0 for path in (*kws_paths.values(), *asr_paths.values())):
            raise FileNotFoundError("缺少语音模型，请运行 python -m scripts.install_speech_models")
        vocabulary = {line.split()[0] for line in Path(kws_paths["tokens"]).read_text(encoding="utf-8").splitlines() if line.strip()}
        asr_vocabulary = {line.split()[0] for line in Path(asr_paths["tokens"]).read_text(encoding="utf-8").splitlines() if line.strip()}
        keyword = keyword_line(settings.wakeWord, vocabulary)
        asr_hotwords = hotword_lines(settings.hotwords, asr_vocabulary)
        with TemporaryDirectory() as temporary:
            keywords_file = Path(temporary) / "keywords.txt"
            keywords_file.write_text(keyword + "\n", encoding="utf-8")
            kws = sherpa_onnx.KeywordSpotter(
                **kws_paths, keywords_file=str(keywords_file), num_threads=1,
                keywords_threshold=settings.wakeThreshold, keywords_score=settings.wakeScore,
            )
            trailing_sec = settings.endpointSilenceMs / 1000
            asr_kwargs = {
                "num_threads": 2,
                "enable_endpoint_detection": True,
                "rule1_min_trailing_silence": max(2.4, trailing_sec + 1.0),
                "rule2_min_trailing_silence": trailing_sec,
            }
            if asr_hotwords and settings.hotwordsScore > 0:
                hotwords_file = Path(temporary) / "hotwords.txt"
                hotwords_file.write_text("\n".join(asr_hotwords) + "\n", encoding="utf-8")
                asr_kwargs.update(
                    decoding_method="modified_beam_search",
                    hotwords_file=str(hotwords_file),
                    hotwords_score=settings.hotwordsScore,
                    modeling_unit="cjkchar",
                )
            asr = sherpa_onnx.OnlineRecognizer.from_transducer(**asr_paths, **asr_kwargs)
        feed(kws, kws.create_stream(), SAMPLE_RATE, np.zeros(SAMPLE_RATE // 2, dtype=np.float32))
        feed(asr, asr.create_stream(), SAMPLE_RATE, np.zeros(SAMPLE_RATE, dtype=np.float32))
        return cls(settings, commands, kws, asr)


class Recognition:
    def __init__(self, engines, rate, emit, *, direct=False):
        self.engines = engines
        self.rate = rate
        self.emit = emit
        self.direct = direct
        self.finished = False
        self.history = deque(maxlen=PRE_ROLL_MS // FRAME_MS)
        self.session = None
        self.kws_stream = None
        self.asr_stream = None
        self.barge_in = False
        self.pending_text = ""
        self.pending_silence_samples = 0

    def publish(self, kind, **fields):
        self.emit({"type": kind, "id": uuid4().hex, "sessionId": self.session, **fields})

    def start(self, reason):
        if self.direct:
            self.start_listening(reason)
        else:
            self.standby(reason)

    def standby(self, reason):
        self.history.clear()
        self.asr_stream = None
        self.kws_stream = self.engines.kws.create_stream()
        self.barge_in = False
        self.pending_text = ""
        self.pending_silence_samples = 0
        self.publish(
            "state",
            state="idle",
            reason=reason,
            wakeWord=self.engines.settings.wakeWord,
            wakeReply=self.engines.settings.wakeReply,
        )
        self.session = None

    def monitor_wake(self):
        """Keep KWS active during assistant playback so '你好小智' can interrupt TTS."""
        self.history.clear()
        self.asr_stream = None
        self.kws_stream = self.engines.kws.create_stream()
        self.barge_in = True
        self.pending_text = ""
        self.pending_silence_samples = 0
        self.publish(
            "state",
            state="suspended",
            reason="barge_in",
            wakeWord=self.engines.settings.wakeWord,
            wakeReply=self.engines.settings.wakeReply,
        )
        self.session = None

    def start_listening(self, reason):
        interrupted = self.barge_in and reason == "wake"
        self.barge_in = False
        self.asr_stream = self.engines.asr.create_stream()
        self.kws_stream = None
        self.session = uuid4().hex
        self.partial = ""
        self.pending_text = ""
        self.pending_silence_samples = 0
        self.waiting_samples = 0
        self.had_utterance = False
        if reason == "wake":
            payload = {
                "keyword": self.engines.settings.wakeWord,
                "reply": self.engines.settings.wakeReply,
            }
            if interrupted:
                payload["interrupted"] = True
            self.publish("wake", **payload)
        self.publish("state", state="listening", reason=reason)

    def finish(self, reason):
        self.pending_text = ""
        self.pending_silence_samples = 0
        if self.direct:
            self.asr_stream = None
            self.barge_in = False
            self.finished = True
            self.publish("state", state="stopped", reason=reason)
            self.session = None
        else:
            self.standby(reason)

    def suspend(self):
        self.history.clear()
        self.kws_stream = self.asr_stream = None
        self.barge_in = False
        self.pending_text = ""
        self.pending_silence_samples = 0
        self.publish("state", state="suspended", reason="playback")
        self.session = None

    def accept(self, samples):
        if self.asr_stream is not None:
            self.listen(samples)
        elif self.kws_stream is not None:
            self.detect_wake(samples)

    def detect_wake(self, samples):
        self.history.append(samples)
        kws = self.engines.kws
        self.kws_stream.accept_waveform(self.rate, samples)
        while kws.is_ready(self.kws_stream):
            kws.decode_stream(self.kws_stream)
            if not kws.get_result(self.kws_stream):
                continue
            self.start_listening("wake")
            # Rewind across the KWS chunk and its lookahead so ASR hears speech
            # that began right after the wake word.
            buffered = np.concatenate(tuple(self.history))
            self.history.clear()
            self.listen(buffered)
            return

    def listen(self, samples):
        asr = self.engines.asr
        settings = self.engines.settings
        feed(asr, self.asr_stream, self.rate, samples)
        text = asr.get_result(self.asr_stream).strip()
        current = text if self.direct else strip_wake_prefix(text, settings.wakeWord)
        self.waiting_samples += len(samples)

        # If we buffered an unfinished leading fragment (e.g. "请打开" / "汇报上一次的"),
        # allow an extra grace window for the user to finish speaking the rest of the sentence.
        if self.pending_text:
            if not current:
                self.pending_silence_samples += len(samples)
                if self.pending_silence_samples >= settings.incompleteGraceMs * self.rate / 1000:
                    pending = self.pending_text
                    self.pending_text = ""
                    self.pending_silence_samples = 0
                    self.finalize(pending)
                    return
            else:
                self.pending_silence_samples = 0
                self.waiting_samples = 0
        elif not text:
            timeout = settings.idleTimeoutSeconds if self.had_utterance else settings.noSpeechTimeoutSeconds
            if self.waiting_samples >= timeout * self.rate:
                self.finish("idle_timeout" if self.had_utterance else "no_speech")
                return

        if asr.is_endpoint(self.asr_stream):
            combined = f"{self.pending_text}{current}".strip()
            if not combined:
                asr.reset(self.asr_stream)
                return
            if is_incomplete_utterance(combined):
                self.pending_text = combined
                self.pending_silence_samples = 0
                self.waiting_samples = 0
                self.asr_stream = asr.create_stream()
                display_pending = correct_speech_text(combined)
                if display_pending and display_pending != self.partial:
                    self.partial = display_pending
                    self.publish("transcript", text=display_pending, isFinal=False)
                return
            self.pending_text = ""
            self.pending_silence_samples = 0
            self.finalize(combined)
            return

        combined_partial = f"{self.pending_text}{current}".strip()
        if combined_partial:
            display_text = correct_speech_text(combined_partial)
            if display_text and display_text != self.partial:
                self.partial = display_text
                self.publish("transcript", text=display_text, isFinal=False)

    def finalize(self, text):
        if not self.direct:
            cleaned = strip_wake_prefix(text, self.engines.settings.wakeWord)
            if not cleaned:
                # Ignore pure wake-word echo and keep listening for the user's actual utterance.
                self.asr_stream = self.engines.asr.create_stream()
                self.partial = ""
                self.waiting_samples = 0
                return
            text = cleaned

        raw_text = text
        text = correct_speech_text(raw_text)
        self.publish("state", state="finalizing", reason="endpoint")
        declined = declines_action(text)
        command_id = None if declined else spoken_command(self.engines.commands, text)
        extra = {"rawText": raw_text} if text != raw_text else {}
        if declined:
            extra["declined"] = True
        self.publish("transcript", text=text, isFinal=True, commandId=command_id, **extra)
        if command_id is not None:
            self.publish("command", text=text, commandId=command_id)
        if command_id == "end_session":
            self.finish("end_session")
            return
        if not self.direct:
            # After executing one awakened utterance, return to wake-word standby ("你好小智").
            self.standby("completed")
            return
        # Direct mode keeps listening for the next sentence with a fresh encoder context.
        self.asr_stream = self.engines.asr.create_stream()
        self.partial = ""
        self.waiting_samples = 0
        self.had_utterance = True
        self.publish("state", state="listening", reason="next_utterance")
