"""Local reply rules and OpenAI-compatible text replies for speech playback."""

from contextlib import contextmanager
from hashlib import sha256
from http.client import HTTPException as HTTPTransportError
import json
import re
from time import monotonic
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from pypinyin import Style, lazy_pinyin

from .assistant_reply_format import FORMAT_INSTRUCTION, format_assistant_reply
from .assistant_link import require_assistant
from .reply_audio import ReplyAudio
from .speech import command_text, declines_action, load_settings, spoken_command
from .speech_correction import correct_speech_text
from .speech_models import KOKORO
from .speech_reply_config import (
    AISettings, AIUpdate, Configuration, PlaybackSettings, Rule, RuleDraft, RuleUpdate,
    atomic_write, directory, read_config, read_playback_settings, store_lock, write_config,
)
from .speech_synthesis import generate_wav, installed_kokoro, synthesis_revision, voices, wav_response

router = APIRouter(prefix="/api/v1/speech/replies", dependencies=[Depends(require_assistant)])
DEEPSEEK_CONTEXT_WINDOWS = {
    # https://api-docs.deepseek.com/api/list-models/
    "deepseek-flash": 1_048_576,
    "deepseek-v4-flash": 1_048_576,
    "deepseek-v4-flash-vision-exp": 1_048_576,
    "deepseek-v4-pro": 1_048_576,
}
JOB_ID_PREFIXES = ("JOB-", "LIVE-", "MANUAL-", "PCB-", "CYCLE-", "VIS-")
JOB_ID_PATTERN = "(?:" + "|".join(JOB_ID_PREFIXES) + r")[A-Za-z0-9_]+(?:[-.][A-Za-z0-9_]+)*"
REPLY_WORD_END = re.compile(r"(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]+\Z")
JOB_ID_INSTRUCTION = "回复各字段都省略完整作业 ID 和工件编号，用作业时间或「该作业」等简短称呼区分记录。"


def without_job_ids(text, *, partial=False, known_ids=()):
    known_ids = tuple(identifier for identifier in known_ids if identifier and len(identifier) >= 3 and
                      (not identifier.isdecimal() or len(identifier) >= 8))
    if partial and (tail := REPLY_WORD_END.search(text)):
        word = tail.group().upper()
        if any(prefix.startswith(word) or word.startswith(prefix) for prefix in JOB_ID_PREFIXES):
            text = text[:tail.start()]
    if partial:
        # Wait until the next chunk before emitting a possible custom ID prefix.
        for identifier in known_ids:
            for length in range(min(len(identifier), len(text)), 0, -1):
                start = len(text) - length
                if (not start or not re.fullmatch(r"[A-Za-z0-9_.-]", text[start - 1])) and (
                    text[start:].casefold() == identifier[:length].casefold()
                ):
                    text = text[:start]
                    break
    alternatives = "|".join([*map(re.escape, sorted(known_ids, key=len, reverse=True)), JOB_ID_PATTERN])
    pattern = r"(?<![A-Za-z0-9_.-])(?:" + alternatives + r")(?![A-Za-z0-9_-]|\.[A-Za-z0-9_])"
    return re.sub(pattern, "该作业", text, flags=re.I)


ASSISTANT_SYSTEM_PROMPT = """你是「小智」，PCB 数字孪生工作站的产线助手。你面向现场操作员和工艺工程师，帮助他们了解工件进度、查看质检结果和排查异常。你熟悉传送带进料、机器人抓取与点胶、拍照质检、UV 固化和龙门滑台取放，也能解读 PLC 点位、机器人六轴数据、TCP 轨迹和 RAPID 程序记录。

用简洁、自然的中文回答，先说结论，再给出关键依据。需要时带上工序、时间和单位，方便现场核对。正文使用适合语音播报的短句，遵循系统指定的输出格式。

涉及产线状态时，以本次工作站提供的数据为准。区分实时遥测、历史记录和示例数据。工序首末采样之间的跨度只代表观测覆盖范围。拍照质检原先需要复核的情况计为 NG，具体原因以质检记录为准。排查异常时，说明已观察到的现象、可能原因和优先核对项，证据不足时明确说明。只有缺少关键记录且影响结论时，才简述限制。若查询范围不明确，只追问一个最关键的信息。

设备操作由工作站处理。只有收到明确的操作结果时，才向用户确认。"""


class MessageRequest(BaseModel):
    text: str = Field(min_length=1, max_length=2000)


class RuleAnswerRequest(MessageRequest):
    revision: UUID


class ReplyRequest(RuleAnswerRequest):
    preview: bool = False


def public_ai(settings):
    return {"apiUrl": settings.apiUrl, "model": settings.model, "hasApiKey": bool(settings.apiKey)}


def rule_text(text):
    return command_text(text).strip("。，,!?！？…：:").casefold()


def pronunciation(text):
    # Treat commas as speech pauses. Purely non-Chinese keywords use literal matching.
    phrase = text.replace(",", "")
    tones = lazy_pinyin(phrase, style=Style.TONE3, errors=list, neutral_tone_with_five=True)
    return tones if tones != list(phrase) else []


def rule_priority(candidate):
    rule, keyword = candidate
    return rule.match == "exact", len(keyword)


def literal_match(rule, text, keyword):
    return text == keyword if rule.match == "exact" else keyword in text


def phonetic_match(rule, tones, keyword):
    if rule.match == "exact":
        return tones == keyword
    return any(tones[offset:offset + len(keyword)] == keyword
               for offset in range(len(tones) - len(keyword) + 1))


def find_rule(rules, text):
    text = rule_text(text)
    candidates = [(rule, rule_text(rule.keyword)) for rule in rules if rule.enabled]
    literal = max(
        (item for item in candidates if literal_match(item[0], text, item[1])),
        key=rule_priority, default=None,
    )
    if literal:
        return literal[0]
    tones = pronunciation(text) if candidates else []
    if not tones:
        return None
    homophones = []
    for rule, keyword in candidates:
        reading = pronunciation(keyword)
        if reading and phonetic_match(rule, tones, reading):
            homophones.append((rule, reading))
    if not homophones:
        return None
    best = max(homophones, key=rule_priority)
    if sum(rule_priority(item) == rule_priority(best) for item in homophones) == 1:
        return best[0]
    return None


def resolve_rule(text):
    with store_lock:
        config = read_config()
    matched = find_rule(config.rules, text)
    if matched is not None:
        return matched
    corrected = correct_speech_text(text)
    if corrected != text:
        return find_rule(config.rules, corrected)
    return None


def rule_match(rule):
    return {"id": str(rule.id), "revision": str(rule.revision), "mode": rule.mode}


@router.post("/match")
def match_text(body: MessageRequest):
    corrected = correct_speech_text(body.text)
    if declines_action(corrected):
        result = {"commandId": None, "replyRule": None, "declined": True}
        if corrected != body.text:
            result["correctedText"] = corrected
        return result
    try:
        commands = load_settings().command_index()
    except (OSError, ValueError) as error:
        raise HTTPException(503, "无法读取产线指令配置。") from error
    rule = resolve_rule(corrected)
    result = {
        "commandId": spoken_command(commands, corrected),
        "replyRule": rule_match(rule) if rule else None,
    }
    if corrected != body.text:
        result["correctedText"] = corrected
    return result


def endpoint_url(url):
    try:
        parts = urlsplit(url)
        valid = parts.scheme in {"http", "https"} and parts.hostname and not (
            parts.username is not None or parts.query or parts.fragment
        )
        authority = (parts.scheme, parts.hostname, parts.port or (443 if parts.scheme == "https" else 80))
    except ValueError as error:
        raise HTTPException(422, "请输入有效的 HTTP 或 HTTPS API 地址。") from error
    if not valid or any(character.isspace() for character in url):
        raise HTTPException(422, "API 地址需使用 HTTP 或 HTTPS，密钥请填写在 API Key 字段。")
    path = url.rstrip("/")
    return (path if path.endswith("/chat/completions") else path + "/chat/completions"), authority


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@contextmanager
def completion_response(settings, system_prompt, text, *, history=(), request_timeout=20, **options):
    if not settings.apiUrl or not settings.model:
        raise HTTPException(409, "请先在「语音回复」中保存 AI 接口地址和模型名称。")
    endpoint, authority = endpoint_url(settings.apiUrl)
    payload = {
        "model": settings.model, "stream": False,
        "messages": [
            {"role": "system", "content": ASSISTANT_SYSTEM_PROMPT + "\n\n" + system_prompt},
            *history,
            {"role": "user", "content": text},
        ],
        **options,
    }
    headers = {"Content-Type": "application/json",
               "Accept": "text/event-stream" if payload["stream"] else "application/json"}
    if settings.apiKey:
        headers["Authorization"] = "Bearer " + settings.apiKey
    request = Request(endpoint, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"), headers=headers)
    opener = build_opener(ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=request_timeout) as result:
            yield result
    except HTTPError as error:
        code = error.code
        error.close()
        message = {
            401: "AI 接口认证失败，请检查 API Key。",
            403: "AI 接口拒绝请求，请检查密钥权限。",
            404: "未找到 AI 接口或模型，请检查地址和模型名称。",
            429: "AI 接口请求过多，请稍后重试。",
        }.get(code, f"AI 接口返回 HTTP {code}。")
        raise HTTPException(502, message) from error
    except TimeoutError as error:
        raise HTTPException(504, "AI 接口响应超时，请稍后重试。") from error
    except (OSError, URLError, HTTPTransportError, ValueError, KeyError, IndexError, TypeError, AttributeError) as error:
        raise HTTPException(502, "AI 接口连接失败或返回格式无效。") from error


def model_context_window(settings):
    try:
        hostname = urlsplit(settings.apiUrl).hostname
    except ValueError:
        return None
    if hostname == "api.deepseek.com":
        return DEEPSEEK_CONTEXT_WINDOWS.get(settings.model)
    return None


def token_usage(payload, settings):
    usage = payload.get("usage")
    if not isinstance(usage, dict):
        return None
    fields = {"promptTokens": "prompt_tokens", "completionTokens": "completion_tokens", "totalTokens": "total_tokens"}
    counts = {key: usage.get(field) for key, field in fields.items()}
    if not all(type(value) is int and value >= 0 for value in counts.values()):
        return None
    if context_window := model_context_window(settings):
        counts["contextWindowTokens"] = context_window
    return counts


def request_completion(settings, system_prompt, text, *, usage=None, **options):
    with completion_response(settings, system_prompt, text, **options) as result:
        raw = result.read(131073)
        if len(raw) > 131072:
            raise ValueError("Oversized response")
        payload = json.loads(raw)
        if usage is not None and (counts := token_usage(payload, settings)):
            usage.update(counts)
        choice = payload["choices"][0]
        return choice["message"]["content"], choice.get("finish_reason")


def sse_payloads(response):
    deadline = monotonic() + 90
    lines = []
    size, event_size = 0, 0
    while line := response.readline(131073):
        if monotonic() > deadline:
            raise TimeoutError("Completion exceeded its deadline")
        size += len(line)
        if size > 2 * 1024 * 1024 or len(line) > 131072:
            raise ValueError("Oversized stream")
        line = line.rstrip(b"\r\n")
        if line.startswith(b"data:"):
            event_size += len(line)
            if event_size > 131072:
                raise ValueError("Oversized stream event")
            lines.append(line[5:].removeprefix(b" "))
        elif not line and lines:
            yield b"\n".join(lines)
            lines.clear()
            event_size = 0
    if lines:
        yield b"\n".join(lines)


def stream_completion(settings, system_prompt, text, *, usage=None, **options):
    if usage is not None:
        options["stream_options"] = {"include_usage": True}
    with completion_response(settings, system_prompt, text, stream=True, **options) as result:
        if result.headers.get_content_type() != "text/event-stream":
            raise HTTPException(502, "AI 接口未返回流式响应。")
        finished = False
        for payload in sse_payloads(result):
            if payload.strip() == b"[DONE]":
                if finished:
                    return
                break
            event = json.loads(payload)
            if "error" in event:
                raise HTTPException(502, "AI 接口中断了流式回复，请重试。")
            if usage is not None and (counts := token_usage(event, settings)):
                usage.update(counts)
            for choice in event["choices"]:
                if choice.get("index", 0) != 0:
                    continue
                content = choice.get("delta", {}).get("content") or ""
                reason = choice.get("finish_reason")
                finished = finished or reason is not None
                if not isinstance(content, str):
                    raise ValueError("Invalid completion content")
                if content or reason:
                    yield content, reason
        raise HTTPException(502, "AI 流式回复未完整结束，请重试。")


def reply_event(kind, **data):
    payload = json.dumps({"type": kind, **data}, ensure_ascii=True, separators=(",", ":"))
    return f"data: {payload}\n\n"


def streaming_reply(events, speech=None):
    def body():
        try:
            yield from events
        except HTTPException as error:
            yield reply_event("error", message=error.detail)
        finally:
            if speech is not None:
                speech.cancel()
    return StreamingResponse(body(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})


REPLY_DETAIL = (
    "简单查询用一两句直接回答。分析、对比和排障时，正文目标 180～240 字，写 4 句，每句约 45～55 字，数字和标点计入字数。"
    "首句给出结论，第二句用两项关键数据说明对比依据，第三句解释差异及其生产影响。不要逐项报时。"
    "区分已观察到的现象和待验证的推测。第四句只给一项具体建议并说明验证方法，不要用分号拼接长句。"
    "用户指定详略时按用户要求。证据少时可以更短，不重复数字或堆砌套话。"
)


def ai_prompt(instruction):
    system_prompt = "用自然的中文纯文本回答，省略工作站的接口地址和内部链接。" + REPLY_DETAIL
    if instruction:
        system_prompt += "\n" + instruction
    return "\n".join((system_prompt, JOB_ID_INSTRUCTION, FORMAT_INSTRUCTION))


def clean_text_answer(text, *, partial=False, known_ids=()):
    clean = without_job_ids(text.lstrip(), partial=partial, known_ids=known_ids)
    formatted = format_assistant_reply(clean, partial=partial)[:600]
    return formatted if partial else formatted.rstrip()


def text_answer(settings, system, question, *, usage=None, history=(), known_ids=()):
    answer, finish = request_completion(settings, system, question, usage=usage, history=history)
    if finish == "content_filter" or not isinstance(answer, str) or not answer.strip():
        raise HTTPException(502, "AI 接口没有返回可播报的文本。")
    return clean_text_answer(answer, known_ids=known_ids)


def ai_answer(settings, instruction, text, *, usage=None):
    return text_answer(settings, ai_prompt(instruction), text, usage=usage)


def stream_text_answer(settings, system, question, speech=None, *, history=(), known_ids=()):
    raw, preview = "", ""
    usage = {}
    options = {"max_tokens": 1200, "history": history}
    if settings.apiUrl and settings.model in DEEPSEEK_CONTEXT_WINDOWS:
        if endpoint_url(settings.apiUrl)[1][1] == "api.deepseek.com":
            options["thinking"] = {"type": "disabled"}
    for fragment, reason in stream_completion(settings, system, question, usage=usage, **options):
        if reason == "content_filter":
            raise HTTPException(502, "AI 接口未返回可用的回复。")
        raw += fragment
        updated = clean_text_answer(raw, partial=True, known_ids=known_ids)
        if updated.startswith(preview) and len(updated) > len(preview):
            if speech is None:
                yield reply_event("delta", text=updated[len(preview):])
            else:
                speech.offer(updated)
            preview = updated
    text = clean_text_answer(raw, known_ids=known_ids)
    if not text.strip():
        raise HTTPException(502, "AI 接口没有返回可播报的文本。")
    if speech is None and text.startswith(preview) and len(text) > len(preview):
        yield reply_event("delta", text=text[len(preview):])
    result = {"text": text}
    if usage:
        result["usage"] = usage
    return result


def stream_rule_answer(settings, rule, question, speech=None):
    result = yield from stream_text_answer(settings, ai_prompt(rule.text), question, speech)
    result["voice"] = rule.voice
    if speech is not None:
        result.update(speech.finish(result["text"]))
    yield reply_event("complete", result=result)


@router.get("")
def get_replies():
    with store_lock:
        config = read_config()
    return JSONResponse(
        {"ai": public_ai(config.ai), "rules": [public_rule(rule) for rule in config.rules],
         "playback": config.playback.model_dump()},
        headers={"Cache-Control": "no-store"},
    )


@router.get("/playback")
def get_playback():
    return JSONResponse(read_playback_settings().model_dump(), headers={"Cache-Control": "no-store"})


@router.put("/playback")
def set_playback(body: PlaybackSettings):
    with store_lock:
        config = read_config()
        if "engine" not in body.model_fields_set:
            body = body.model_copy(update={"engine": config.playback.engine})
        config.playback = body
        write_config(config)
    return body


@router.get("/context-window")
def get_context_window():
    with store_lock:
        settings = read_config().ai
    return JSONResponse(
        {"contextWindowTokens": model_context_window(settings)},
        headers={"Cache-Control": "no-store"},
    )


@router.put("/ai")
def set_ai(body: AIUpdate):
    if bool(body.apiUrl) != bool(body.model):
        raise HTTPException(422, "请同时填写 API 地址和模型名称。")
    if body.apiKey is not None and (len(body.apiKey) > 4096 or any(not 33 <= ord(char) <= 126 for char in body.apiKey)):
        raise HTTPException(422, "API Key 格式无效。")
    authority = endpoint_url(body.apiUrl)[1] if body.apiUrl else None
    with store_lock:
        config = read_config()
        previous_authority = endpoint_url(config.ai.apiUrl)[1] if config.ai.apiUrl else None
        key = (config.ai.apiKey if body.apiKey is None and authority == previous_authority else body.apiKey) or ""
        config.ai = AISettings(apiUrl=body.apiUrl, model=body.model, apiKey=key if authority else "")
        write_config(config)
        return public_ai(config.ai)


def public_rule(rule):
    return {**rule.model_dump(mode="json", exclude={"audio", "audioSpeed", "audioRevision"}), "audioReady": bool(rule.audio)}


def checked_rule(config, identifier, revision=None):
    rule = next((rule for rule in config.rules if rule.id == identifier), None)
    if not rule:
        raise HTTPException(404, "这条语音回复规则已删除。")
    if revision is not None and rule.revision != revision:
        raise HTTPException(409, "规则已更新，请重新打开后再试。")
    return rule


def save_rule(draft, identifier, revision=None):
    keyword = rule_text(draft.keyword)
    if not keyword:
        raise HTTPException(422, "请输入可识别的关键词。")
    if draft.mode == "fixed" and not draft.text:
        raise HTTPException(422, "请输入固定回复的文字。")
    if draft.voice not in voices:
        raise HTTPException(422, "请选择有效的 Kokoro 中文人声。")
    audio = None

    def check(config: Configuration):
        previous = checked_rule(config, identifier, revision) if revision is not None else None
        if any(
            rule.id != identifier and rule.match == draft.match and rule_text(rule.keyword) == keyword
            for rule in config.rules
        ):
            raise HTTPException(409, "该关键词和匹配方式已有规则。")
        return previous

    with store_lock:
        config = read_config()
        check(config)
        speed = config.playback.speed
        audio_revision = synthesis_revision()
        filename = None
        if draft.mode == "fixed":
            cache_key = f"{KOKORO.name}\n{draft.voice}\n{draft.text}"
            if speed != 1:
                cache_key = f"{KOKORO.name}\n{speed}\n{draft.voice}\n{draft.text}"
            cache_key = f"{cache_key}\nsynthesis={audio_revision}"
            digest = sha256(cache_key.encode("utf-8")).hexdigest()[:24]
            filename = f"{identifier.hex}-{digest}.wav"
        path = directory() / filename if filename else None
        needs_audio = path is not None and (not path.is_file() or path.stat().st_size == 0)
    if needs_audio:
        audio = generate_wav(draft.text, draft.voice, speed)

    with store_lock:
        config = read_config()
        previous = check(config)
        if path is not None and audio is not None:
            atomic_write(path, audio)
        rule = Rule(**draft.model_dump(exclude={"revision"}), id=identifier, revision=uuid4(),
                    audio=filename, audioSpeed=speed, audioRevision=audio_revision)
        if previous:
            config.rules[config.rules.index(previous)] = rule
        else:
            config.rules.append(rule)
        try:
            write_config(config)
        except OSError:
            if path is not None and audio is not None and (not previous or previous.audio != filename):
                path.unlink(missing_ok=True)
            raise
        if previous and previous.audio and previous.audio != filename:
            (directory() / previous.audio).unlink(missing_ok=True)
        return public_rule(rule)


@router.post("/rules", status_code=201)
def create_rule(body: RuleDraft):
    return save_rule(body, uuid4())


@router.put("/rules/{identifier}")
def update_rule(identifier: UUID, body: RuleUpdate):
    return save_rule(body, identifier, body.revision)


@router.delete("/rules/{identifier}", status_code=204)
def delete_rule(identifier: UUID, revision: UUID):
    with store_lock:
        config = read_config()
        rule = checked_rule(config, identifier, revision)
        config.rules.remove(rule)
        write_config(config)
        if rule.audio:
            (directory() / rule.audio).unlink(missing_ok=True)


def fixed_audio(rule, speed):
    if not rule.audio:
        raise HTTPException(409, "该规则没有已生成的固定音频。")
    if rule.audioSpeed != speed:
        return None
    if rule.audioRevision != synthesis_revision() and installed_kokoro() is not None:
        return None
    try:
        return (directory() / rule.audio).read_bytes()
    except FileNotFoundError as error:
        raise HTTPException(404, "固定音频缺失，请重新保存规则。") from error


def regenerate_fixed_audio(rule, speed):
    revision = synthesis_revision()
    audio = generate_wav(rule.text, rule.voice, speed)
    if rule.audioSpeed != speed:
        return audio
    with store_lock:
        config = read_config()
        current = next((item for item in config.rules if item.id == rule.id), None)
        if current and current.revision == rule.revision and current.audio == rule.audio and current.audioRevision != revision:
            try:
                atomic_write(directory() / rule.audio, audio)
                current.audioRevision = revision
                write_config(config)
            except OSError:
                pass  # The regenerated audio is still available for this playback.
    return audio


@router.get("/rules/{identifier}/audio")
def preview_audio(identifier: UUID, revision: UUID):
    with store_lock:
        config = read_config()
        rule = checked_rule(config, identifier, revision)
        speed = config.playback.speed
        audio = fixed_audio(rule, speed)
    return wav_response(audio if audio is not None else regenerate_fixed_audio(rule, speed))


def check_rule_match(rules, rule, text):
    matches = rule.enabled and (
        literal_match(rule, rule_text(text), rule_text(rule.keyword)) or find_rule(rules, text) is rule
    )
    if not matches:
        raise HTTPException(409, "该关键词未命中已启用的回复规则。")


@router.post("/rules/{identifier}/answer")
def answer_rule(identifier: UUID, body: RuleAnswerRequest, stream: bool = False, audio: bool = False, preview: bool = False):
    with store_lock:
        config = read_config()
        rule = checked_rule(config, identifier, body.revision)
        if not preview:
            check_rule_match(config.rules, rule, body.text)
    if stream and rule.mode == "ai":
        speech = ReplyAudio(rule.voice, config.playback.speed) if audio else None
        return streaming_reply(stream_rule_answer(config.ai, rule, body.text.strip(), speech), speech)
    usage = {}
    text = rule.text if rule.mode == "fixed" else ai_answer(config.ai, rule.text, body.text.strip(), usage=usage)
    result = {"text": text, "voice": rule.voice}
    if usage:
        result["usage"] = usage
    return result


@router.post("/rules/{identifier}/render")
def render_reply(identifier: UUID, body: ReplyRequest):
    with store_lock:
        config = read_config()
        rule = checked_rule(config, identifier, body.revision)
        if not body.preview:
            check_rule_match(config.rules, rule, body.text)
        speed = config.playback.speed
        audio = fixed_audio(rule, speed) if rule.mode == "fixed" else None
    if rule.mode == "fixed":
        return wav_response(audio if audio is not None else regenerate_fixed_audio(rule, speed))
    answer = ai_answer(config.ai, rule.text, body.text.strip())
    return wav_response(generate_wav(answer, rule.voice, speed))
