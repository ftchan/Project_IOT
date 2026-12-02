"""Install the pinned models using HTTPS_PROXY or previously downloaded archives."""

import argparse
from hashlib import sha256
from pathlib import Path, PurePosixPath
import shutil
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import urlopen

from server.speech_models import ASR, KOKORO, KOKORO_FILES, KOKORO_FULL, KOKORO_WEIGHTS, KWS, model_directory


def install(model, archive, destination):
    digest = sha256()
    with archive.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != model.sha256:
        raise ValueError(f"{archive.name} SHA-256 校验失败")

    directory = destination / model.name
    if model in KOKORO_WEIGHTS:
        files = {*KOKORO_FILES, KOKORO_WEIGHTS[model]}
    else:
        files = {Path(path).name for path in model.paths(destination).values()}
    with TemporaryDirectory(dir=destination) as staging, tarfile.open(archive) as source:
        staged = Path(staging)
        allowed = files | {"README.md", "LICENSE"}
        for member in source:
            parts = PurePosixPath(member.name).parts
            if len(parts) != 2 or parts[0] != model.name or parts[1] not in allowed or not member.isfile():
                continue
            with source.extractfile(member) as data, (staged / parts[1]).open("wb") as output:
                shutil.copyfileobj(data, output)
        if any(not (staged / file).is_file() or (staged / file).stat().st_size == 0 for file in files):
            raise ValueError(f"模型压缩包缺少文件：{model.name}")
        directory.mkdir(exist_ok=True)
        for path in staged.iterdir():
            path.replace(directory / path.name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archives", type=Path, help="包含官方 .tar.bz2 压缩包的本地目录")
    parser.add_argument("--only", choices=("asr", "tts"), help="只安装识别模型或播报模型")
    parser.add_argument("--tts-quality", choices=("int8", "full"), default="int8", help="安装 INT8 或全精度播报模型")
    args = parser.parse_args()
    destination = model_directory()
    destination.mkdir(parents=True, exist_ok=True)

    tts = KOKORO_FULL if args.tts_quality == "full" else KOKORO
    models = {"asr": (KWS, ASR), "tts": (tts,), None: (KWS, ASR, tts)}
    with TemporaryDirectory() as temporary:
        for model in models[args.only]:
            print(f"准备 {model.name}", flush=True)
            archive = (args.archives or Path(temporary)) / f"{model.name}.tar.bz2"
            if args.archives is None:
                with urlopen(model.url, timeout=60) as data, archive.open("wb") as output:
                    shutil.copyfileobj(data, output)
            install(model, archive, destination)
    print(f"模型已安装至 {destination}")


if __name__ == "__main__":
    main()
