"""Unit tests for Camoucat identity persistence and launch option sanitization."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

PHASE3_PYTHON = Path(__file__).resolve().parents[1]
if str(PHASE3_PYTHON) not in sys.path:
    sys.path.insert(0, str(PHASE3_PYTHON))

from opensilk_phase3_worker import camoucat_runtime  # noqa: E402


def options_with_secret_env() -> dict[str, object]:
    return {
        "executable_path": r"C:\old\camoucat.exe",
        "headless": False,
        "user_data_dir": r"C:\old\profile",
        "args": ["--width", "1280"],
        "firefox_user_prefs": {"privacy.resistFingerprinting": True},
        "env": {
            "CAMOU_CONFIG_1": '{"screen.width":1920}',
            "CAMOU_PREFS_1": '{"foo":1}',
            "SECRET_TOKEN": "do-not-persist",
            "PATH": r"C:\Windows\System32",
        },
    }


class CamoucatRuntimeTests(unittest.TestCase):
    def test_sanitize_options_keeps_only_camoucat_identity_env(self) -> None:
        saved = camoucat_runtime._sanitize_options(options_with_secret_env())
        self.assertEqual(
            saved["env"],
            {"CAMOU_CONFIG_1": '{"screen.width":1920}', "CAMOU_PREFS_1": '{"foo":1}'},
        )
        self.assertEqual(saved["firefox_user_prefs"], {"privacy.resistFingerprinting": True})
        self.assertNotIn("executable_path", saved)
        self.assertNotIn("SECRET_TOKEN", json.dumps(saved))

    def test_sanitize_options_rejects_missing_camoucat_env(self) -> None:
        broken = options_with_secret_env()
        broken["env"] = {"SECRET_TOKEN": "x"}
        with self.assertRaises(camoucat_runtime.CamoucatRuntimeError):
            camoucat_runtime._sanitize_options(broken)

    def test_identity_roundtrip_sanitizes_legacy_identity_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="camoucat-id-") as tmp:
            profile = Path(tmp) / "fp-test"
            profile.mkdir()
            identity = profile / camoucat_runtime.IDENTITY_FILE
            identity.write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "engine": "camoucat",
                        "options": options_with_secret_env(),
                    }
                ),
                encoding="utf-8",
            )
            loaded = camoucat_runtime._load_identity(profile)
            assert loaded is not None
            self.assertEqual(
                loaded["env"],
                {"CAMOU_CONFIG_1": '{"screen.width":1920}', "CAMOU_PREFS_1": '{"foo":1}'},
            )
            camoucat_runtime._save_identity(profile, options_with_secret_env())
            raw = identity.read_text(encoding="utf-8")
            self.assertNotIn("SECRET_TOKEN", raw)
            self.assertNotIn("do-not-persist", raw)
            stored = json.loads(raw)
            self.assertEqual(stored["options"]["env"], loaded["env"])

    def test_corrupt_identity_file_refuses_silent_identity_rotation(self) -> None:
        with tempfile.TemporaryDirectory(prefix="camoucat-id-") as tmp:
            profile = Path(tmp) / "fp-corrupt"
            profile.mkdir()
            (profile / camoucat_runtime.IDENTITY_FILE).write_text("{not-json", encoding="utf-8")
            with self.assertRaises(camoucat_runtime.CamoucatRuntimeError):
                camoucat_runtime._load_identity(profile)

    def test_launch_merges_identity_env_onto_current_process_env(self) -> None:
        captured: dict[str, object] = {}

        async def fake_new_browser(playwright, **kwargs):
            captured.update(kwargs)
            return object()

        with tempfile.TemporaryDirectory(prefix="camoucat-launch-") as tmp:
            profile = Path(tmp) / "fp-test"
            profile.mkdir()
            camoucat_runtime._save_identity(profile, options_with_secret_env())
            with mock.patch.dict("os.environ", {"PATH": r"C:\CurrentPath", "SECRET_TOKEN": "live-secret"}, clear=False):
                with mock.patch("camoucat.async_api.AsyncNewBrowser", fake_new_browser):
                    asyncio.run(
                        camoucat_runtime.launch_camoucat_context(
                            object(),
                            profile_dir=str(profile),
                            executable=r"C:\engine\camoucat.exe",
                            headless=True,
                            timeout_ms=12345,
                        )
                    )
        opts = captured["from_options"]
        assert isinstance(opts, dict)
        self.assertTrue(captured["persistent_context"])
        self.assertEqual(opts["executable_path"], r"C:\engine\camoucat.exe")
        self.assertEqual(opts["user_data_dir"], str(profile))
        self.assertTrue(opts["headless"])
        self.assertEqual(opts["timeout"], 12345)
        self.assertTrue(opts["no_viewport"])
        launch_env = opts["env"]
        self.assertEqual(launch_env["CAMOU_CONFIG_1"], '{"screen.width":1920}')
        self.assertEqual(launch_env["PATH"], r"C:\CurrentPath")
        self.assertEqual(launch_env["SECRET_TOKEN"], "live-secret")
        self.assertEqual(launch_env["CAMOUCAT_TELEMETRY"], "0")
        self.assertEqual(launch_env["DO_NOT_TRACK"], "1")


if __name__ == "__main__":
    unittest.main(verbosity=2)