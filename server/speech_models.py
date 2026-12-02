"""Local paths and release versions for the speech models."""

from dataclasses import dataclass
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


@dataclass(frozen=True)
class Archive:
    release: str
    name: str
    sha256: str

    @property
    def url(self):
        return f"https://github.com/k2-fsa/sherpa-onnx/releases/download/{self.release}/{self.name}.tar.bz2"


@dataclass(frozen=True)
class Model(Archive):
    encoder: str
    decoder: str
    joiner: str

    def paths(self, directory):
        return {
            "encoder": str(directory / self.name / self.encoder),
            "decoder": str(directory / self.name / self.decoder),
            "joiner": str(directory / self.name / self.joiner),
            "tokens": str(directory / self.name / "tokens.txt"),
        }


KWS = Model(
    "kws-models", "sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20",
    "68447f4fbc67e70eee3a93961f36e81e98f47aef73ce7e7ca00885c6cd3616a6",
    "encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx",
    "decoder-epoch-13-avg-2-chunk-8-left-64.onnx",
    "joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx",
)
ASR = Model(
    "asr-models", "sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30",
    "5a2832047ea1f97dd0dc595b816c230c4bafad65cfc0341fa57517cadc50afd0",
    "encoder.int8.onnx", "decoder.onnx", "joiner.int8.onnx",
)
KOKORO = Archive(
    "tts-models", "kokoro-int8-multi-lang-v1_1",
    "259c9c8bc906d6078e4e0570421885dabb68b539c2f970fcbb890a58eeaf3e9c",
)
KOKORO_FULL = Archive(
    "tts-models", "kokoro-multi-lang-v1_1",
    "b78e1ac42b852e839cceaafbe88f66806bf5860992d1d7b9a3f2ad1198427aed",
)
KOKORO_WEIGHTS = {KOKORO_FULL: "model.onnx", KOKORO: "model.int8.onnx"}
KOKORO_FILES = (
    "voices.bin", "tokens.txt", "lexicon-us-en.txt", "lexicon-zh.txt",
    "date-zh.fst", "phone-zh.fst", "number-zh.fst",
)


def model_directory():
    return Path(os.environ.get("IOT_SPEECH_MODEL_DIR", ROOT / "var/speech-models"))
