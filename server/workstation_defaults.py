"""Install the shared defaults into a workstation's local data directory."""

import os
from pathlib import Path
from tempfile import NamedTemporaryFile


def _install_default(source, target):
    if target.exists():
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=target.parent, delete=False) as handle:
        staging = Path(handle.name)
        try:
            handle.write(source.read_bytes())
            handle.close()
            # Publish the finished file only if no other process has created the target.
            if os.name == "nt":
                staging.rename(target)
            else:
                os.link(staging, target)
        except FileExistsError:
            pass
        finally:
            handle.close()
            staging.unlink(missing_ok=True)


def install_workstation_defaults(root):
    shared = root / "shared/workstation-defaults"
    local = root / "var"

    if "IOT_WORKCELL_MODE" not in os.environ:
        _install_default(shared / "workcell-mode.json", local / "workcell-mode.json")
    if "IOT_ABB_COLLECTOR_CONFIG" not in os.environ:
        _install_default(shared / "abb-collector.json", local / "abb-collector.json")
    if "IOT_PLC_COLLECTOR_CONFIG" not in os.environ and not (local / "plc-collector.json").exists():
        _install_default(shared / "plc-web-credentials.json", local / "plc-web-credentials.json")
        _install_default(shared / "plc-collector.json", local / "plc-collector.json")

    speech = local / "speech-replies"
    if "IOT_SPEECH_REPLY_DIR" not in os.environ and not (speech / "config.json").exists():
        for audio in (shared / "speech-replies").glob("*.wav"):
            _install_default(audio, speech / audio.name)
        _install_default(shared / "speech-replies/config.json", speech / "config.json")
