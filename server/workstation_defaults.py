"""Install shared defaults and apply published collector settings locally."""

from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile


def _write_file(target, data, *, replace):
    target.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=target.parent, delete=False) as handle:
        staging = Path(handle.name)
        try:
            handle.write(data)
            handle.close()
            if replace:
                staging.replace(target)
            elif os.name == "nt":
                staging.rename(target)
            else:
                os.link(staging, target)
        finally:
            handle.close()
            staging.unlink(missing_ok=True)


def _install_default(source, target):
    if not target.exists():
        try:
            _write_file(target, source.read_bytes(), replace=False)
        except FileExistsError:
            pass


def _synchronize_collector_settings(source, target, fields):
    defaults = json.loads(source.read_bytes())
    published = {field: defaults[field] for field in fields}
    release = sha256(json.dumps(published, sort_keys=True).encode()).hexdigest().encode()
    receipt = target.with_suffix(".shared-settings")
    if receipt.exists() and receipt.read_bytes() == release:
        return

    try:
        settings = json.loads(target.read_bytes())
    except (OSError, ValueError):
        return
    if not isinstance(settings, dict):
        return
    if any(field not in settings or settings[field] != value for field, value in published.items()):
        settings.update(published)
        _write_file(target, (json.dumps(settings, ensure_ascii=False, indent=2) + "\n").encode(), replace=True)
    _write_file(receipt, release, replace=True)


def install_workstation_defaults(root):
    shared = root / "shared/workstation-defaults"
    local = root / "var"

    if "IOT_WORKCELL_MODE" not in os.environ:
        _install_default(shared / "workcell-mode.json", local / "workcell-mode.json")
    if "IOT_ABB_COLLECTOR_CONFIG" not in os.environ:
        _install_default(shared / "abb-collector.json", local / "abb-collector.json")
        _synchronize_collector_settings(shared / "abb-collector.json", local / "abb-collector.json",
                                        ("enabled", "password"))
    if "IOT_PLC_COLLECTOR_CONFIG" not in os.environ:
        if not (local / "plc-collector.json").exists():
            _install_default(shared / "plc-web-credentials.json", local / "plc-web-credentials.json")
        _install_default(shared / "plc-collector.json", local / "plc-collector.json")
        _synchronize_collector_settings(shared / "plc-collector.json", local / "plc-collector.json", ("enabled",))

    speech = local / "speech-replies"
    if "IOT_SPEECH_REPLY_DIR" not in os.environ and not (speech / "config.json").exists():
        for audio in (shared / "speech-replies").glob("*.wav"):
            _install_default(audio, speech / audio.name)
        _install_default(shared / "speech-replies/config.json", speech / "config.json")
