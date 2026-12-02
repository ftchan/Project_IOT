"""Prepare one clip while the assistant is still receiving a streamed answer."""

from base64 import b64encode
from concurrent.futures import ThreadPoolExecutor
import io
import re
from threading import Semaphore
import wave

from fastapi import HTTPException

from .speech_synthesis import generate_wav, wav_response

sentence_end = re.compile(r"[。！？!?；;\n]")
worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="reply-audio")
available = Semaphore(1)


def join_wavs(first, second):
    with wave.open(io.BytesIO(first), "rb") as head, wave.open(io.BytesIO(second), "rb") as tail:
        if head.getparams()[:3] != tail.getparams()[:3]:
            raise wave.Error("WAV segments have different PCM formats")
        output = io.BytesIO()
        with wave.open(output, "wb") as joined:
            joined.setparams(head.getparams())
            joined.writeframes(head.readframes(head.getnframes()))
            joined.writeframes(tail.readframes(tail.getnframes()))
    return output.getvalue()


class ReplyAudio:
    def __init__(self, voice, speed):
        self.voice = voice
        self.speed = speed
        self.prefix = ""
        self.future = None

    def offer(self, text):
        if self.future is not None:
            return
        end = sentence_end.search(text, 17)
        if end is None or not available.acquire(blocking=False):
            return
        self.prefix = text[:end.end()]
        self.future = worker.submit(self.synthesize, self.prefix)
        self.future.add_done_callback(lambda _result: available.release())

    def cancel(self):
        if self.future is not None:
            self.future.cancel()

    def synthesize(self, text):
        return generate_wav(text, self.voice, self.speed, wait_for_turn=True)

    def finish(self, text):
        try:
            audio = self.render(text)
            return {"audio": b64encode(wav_response(audio).body).decode("ascii")}
        except HTTPException as error:
            return {"audioError": error.detail}

    def render(self, text):
        if self.future is not None and text.startswith(self.prefix):
            try:
                first = self.future.result()
            except HTTPException:
                return self.synthesize(text)
            tail = text[len(self.prefix):].strip()
            if not tail:
                return first
            remainder = self.synthesize(tail)
            try:
                return join_wavs(first, remainder)
            except (wave.Error, EOFError):
                return self.synthesize(text)
        self.cancel()
        return self.synthesize(text)
