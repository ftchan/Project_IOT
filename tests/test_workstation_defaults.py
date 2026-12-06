import json
from pathlib import Path
from shutil import copytree
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from server.workstation_defaults import install_workstation_defaults


class WorkstationDefaultsTests(unittest.TestCase):
    def test_install_published_settings_on_new_and_existing_workstations(self):
        for existing in (False, True):
            with self.subTest(existing=existing), TemporaryDirectory() as directory, patch.dict("os.environ", clear=True):
                root = Path(directory)
                shared = root / "shared/workstation-defaults"
                copytree(Path(__file__).resolve().parents[1] / "shared/workstation-defaults", shared)
                local = root / "var"
                abb = local / "abb-collector.json"
                plc = local / "plc-collector.json"
                if existing:
                    local.mkdir()
                    abb.write_text(json.dumps({"enabled": False, "password": "old", "url": "http://abb.local"}))
                    plc.write_text(json.dumps({"enabled": False, "host": "plc.local"}))

                install_workstation_defaults(root)

                abb_settings = json.loads(abb.read_bytes())
                plc_settings = json.loads(plc.read_bytes())
                self.assertTrue(abb_settings["enabled"])
                self.assertEqual(abb_settings["password"], "robotics")
                self.assertTrue(plc_settings["enabled"])
                if existing:
                    self.assertEqual(abb_settings["url"], "http://abb.local")
                    self.assertEqual(plc_settings["host"], "plc.local")
                else:
                    self.assertTrue((local / "plc-web-credentials.json").exists())

                abb_settings["enabled"] = False
                abb.write_text(json.dumps(abb_settings))
                install_workstation_defaults(root)
                self.assertFalse(json.loads(abb.read_bytes())["enabled"])

                published = shared / "abb-collector.json"
                published_settings = json.loads(published.read_bytes())
                published_settings["password"] = "changed"
                published.write_text(json.dumps(published_settings))
                install_workstation_defaults(root)
                self.assertEqual(json.loads(abb.read_bytes())["password"], "changed")
