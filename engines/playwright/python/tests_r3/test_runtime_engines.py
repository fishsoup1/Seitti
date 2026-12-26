"""Unit tests for managed Firefox/Camoucat engine installation."""

from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

PHASE3_PYTHON = Path(__file__).resolve().parents[1]
if str(PHASE3_PYTHON) not in sys.path:
    sys.path.insert(0, str(PHASE3_PYTHON))

from opensilk_phase3_worker import runtime_engines  # noqa: E402


class RuntimeEngineInstallerTests(unittest.TestCase):
    @staticmethod
    def _populate_python_target(target: Path) -> None:
        for package in ("camoucat", "camoucore", "playwright"):
            (target / package).mkdir(parents=True, exist_ok=True)
        for dist in ("camoucat-0.5.12.dist-info", "camoucore-0.8.3.dist-info", "playwright-1.62.0.dist-info"):
            (target / dist).mkdir(parents=True, exist_ok=True)

    def _stub_python_install(self, engine_root: Path) -> Path:
        target = engine_root / "python"
        self._populate_python_target(target)
        return target

    def test_ensure_camoucat_python_returns_ready_tree(self) -> None:
        with tempfile.TemporaryDirectory(prefix="engine-py-") as tmp:
            root = Path(tmp)
            self._stub_python_install(root)
            with mock.patch.object(runtime_engines.subprocess, "run") as run:
                target = runtime_engines.ensure_camoucat_python(root)
            run.assert_not_called()
            self.assertEqual(target, root / "python")

    def test_ensure_camoucat_python_uses_pip_and_replaces_atomically(self) -> None:
        with tempfile.TemporaryDirectory(prefix="engine-py-") as tmp:
            root = Path(tmp)
            stale = root / "python" / "stale.txt"
            stale.parent.mkdir(parents=True)
            stale.write_text("old", encoding="utf-8")
            commands: list[list[str]] = []

            def fake_run(cmd, **kwargs):
                commands.append(cmd)
                if cmd[1:] == ["-m", "pip", "--version"]:
                    return mock.Mock(returncode=0, stdout="pip 25")
                target = Path(cmd[cmd.index("--target") + 1])
                self._populate_python_target(target)
                return mock.Mock(returncode=0, stdout="ok")

            with mock.patch.object(runtime_engines.subprocess, "run", side_effect=fake_run):
                target = runtime_engines.ensure_camoucat_python(root)
            self.assertTrue(runtime_engines._camoucat_python_ready(target))
            self.assertFalse((target / "stale.txt").exists())
            self.assertEqual(commands[1][:5], [sys.executable, "-m", "pip", "install", "--disable-pip-version-check"])
            self.assertIn("camoucat==0.5.12", commands[1])
            self.assertEqual(list(root.glob(".python-staging-*")), [])

    def test_ensure_camoucat_python_falls_back_to_uv(self) -> None:
        with tempfile.TemporaryDirectory(prefix="engine-py-") as tmp:
            root = Path(tmp)
            commands: list[list[str]] = []

            def fake_run(cmd, **kwargs):
                commands.append(cmd)
                if cmd[1:] == ["-m", "pip", "--version"]:
                    return mock.Mock(returncode=1, stdout="No module named pip")
                target = Path(cmd[cmd.index("--target") + 1])
                self._populate_python_target(target)
                return mock.Mock(returncode=0, stdout="ok")

            with mock.patch.object(runtime_engines.shutil, "which", return_value=r"C:\tools\uv.exe"), mock.patch.object(
                runtime_engines.subprocess, "run", side_effect=fake_run
            ):
                target = runtime_engines.ensure_camoucat_python(root)
            self.assertTrue(runtime_engines._camoucat_python_ready(target))
            self.assertEqual(commands[1][:2], [r"C:\tools\uv.exe", "pip"])
            self.assertEqual(commands[1][commands[1].index("--python") + 1], sys.executable)
            self.assertIn("--target", commands[1])
            self.assertIn("camoucat==0.5.12", commands[1])

    def test_ensure_camoucat_python_reports_missing_installer_and_failure(self) -> None:
        with tempfile.TemporaryDirectory(prefix="engine-py-") as tmp:
            root = Path(tmp)
            with mock.patch.object(runtime_engines.subprocess, "run", return_value=mock.Mock(returncode=1, stdout="no pip")), mock.patch.object(
                runtime_engines.shutil, "which", return_value=None
            ):
                with self.assertRaises(RuntimeError) as ctx:
                    runtime_engines.ensure_camoucat_python(root)
            self.assertIn("uv", str(ctx.exception))
            self.assertEqual(list(root.glob(".python-staging-*")), [])

            def failing_run(cmd, **kwargs):
                if cmd[1:] == ["-m", "pip", "--version"]:
                    return mock.Mock(returncode=0, stdout="pip")
                return mock.Mock(returncode=1, stdout="network down")

            with mock.patch.object(runtime_engines.subprocess, "run", side_effect=failing_run):
                with self.assertRaises(RuntimeError) as ctx:
                    runtime_engines.ensure_camoucat_python(root)
            self.assertIn("network down", str(ctx.exception))
            self.assertEqual(list(root.glob(".python-staging-*")), [])

    def test_install_firefox_returns_existing_without_downloading(self) -> None:
        with tempfile.TemporaryDirectory(prefix="engine-fx-") as tmp:
            root = Path(tmp)
            exe = root / "playwright" / "firefox-1538" / "firefox" / "firefox.exe"
            exe.parent.mkdir(parents=True)
            exe.write_bytes(b"stub")
            with mock.patch.object(runtime_engines.subprocess, "run") as run:
                result = runtime_engines.install_firefox(root)
            run.assert_not_called()
            self.assertEqual(result["executable"], str(exe))

    def test_install_firefox_runs_playwright_into_managed_root_and_reports_output(self) -> None:
        with tempfile.TemporaryDirectory(prefix="engine-fx-") as tmp:
            root = Path(tmp)
            exe = root / "playwright" / "firefox-1538" / "firefox" / "firefox.exe"
            captured: dict[str, object] = {}

            def fake_run(cmd, **kwargs):
                captured["cmd"] = cmd
                captured["env"] = kwargs["env"]
                exe.parent.mkdir(parents=True, exist_ok=True)
                exe.write_bytes(b"stub")
                return mock.Mock(returncode=0, stdout="installed")

            with mock.patch.object(runtime_engines.subprocess, "run", side_effect=fake_run):
                result = runtime_engines.install_firefox(root)
            self.assertEqual(captured["cmd"][1:], ["-m", "playwright", "install", "firefox"])
            self.assertEqual(captured["env"]["PLAYWRIGHT_BROWSERS_PATH"], str(root / "playwright"))
            self.assertEqual(result["executable"], str(exe))

            def failing_run(cmd, **kwargs):
                return mock.Mock(returncode=1, stdout="Failed to install browsers\nnetwork down")

            exe.unlink()
            with mock.patch.object(runtime_engines.subprocess, "run", side_effect=failing_run):
                with self.assertRaises(RuntimeError) as ctx:
                    runtime_engines.install_firefox(root)
            self.assertIn("network down", str(ctx.exception))

    def test_install_camoucat_returns_existing_without_downloading(self) -> None:
        with tempfile.TemporaryDirectory(prefix="engine-cc-") as tmp:
            root = Path(tmp)
            exe = root / "camoucat" / runtime_engines.CAMOUCAT_VERSION / "camoucat.exe"
            exe.parent.mkdir(parents=True)
            exe.write_bytes(b"stub")
            python_dir = root / "python"
            with mock.patch.object(runtime_engines, "_download") as download, mock.patch.object(
                runtime_engines, "ensure_camoucat_python", return_value=python_dir
            ) as ensure_python:
                result = runtime_engines.install_camoucat(root)
            download.assert_not_called()
            ensure_python.assert_called_once_with(root)
            self.assertEqual(result["executable"], str(exe))
            self.assertEqual(result["python_runtime"], str(python_dir))

    def test_install_camoucat_verifies_hash_extracts_and_cleans_temp(self) -> None:
        with tempfile.TemporaryDirectory(prefix="engine-cc-") as tmp:
            root = Path(tmp) / "engines"
            with tempfile.TemporaryDirectory(prefix="engine-zip-") as ztmp:
                sample_zip = Path(ztmp) / "sample.zip"
                with zipfile.ZipFile(sample_zip, "w") as archive:
                    archive.writestr("bundle/camoucat.exe", b"camoucat-exe")
                    archive.writestr("bundle/data.bin", b"data")
                digest = hashlib.sha256(sample_zip.read_bytes()).hexdigest()
                size = sample_zip.stat().st_size

                def fake_download(url: str, target: Path, expected_size: int) -> None:
                    target.write_bytes(sample_zip.read_bytes())
                    self.assertEqual(expected_size, size)

                with mock.patch.multiple(
                    runtime_engines,
                    CAMOUCAT_URL="https://example.invalid/camoucat.zip",
                    CAMOUCAT_SIZE=size,
                    CAMOUCAT_SHA256=digest,
                    _download=fake_download,
                ), mock.patch.object(
                    runtime_engines,
                    "ensure_camoucat_python",
                    side_effect=self._stub_python_install,
                ):
                    result = runtime_engines.install_camoucat(root)
            self.assertTrue(result["installed"])
            self.assertTrue(result["executable"].endswith("camoucat.exe"))
            self.assertTrue(Path(result["executable"]).is_file())
            self.assertEqual(result["python_runtime"], str(root / "python"))
            leftovers = [p.name for p in (root / "camoucat").iterdir() if p.name.startswith(".staging-")]
            self.assertEqual(leftovers, [])
            self.assertEqual([p.name for p in root.iterdir() if p.name.startswith(".camoucat-download-")], [])
            self.assertEqual([p.name for p in root.iterdir() if p.name.startswith(".python-staging-")], [])

    def test_install_camoucat_rejects_hash_mismatch_and_cleans_temp(self) -> None:
        with tempfile.TemporaryDirectory(prefix="engine-cc-") as tmp:
            root = Path(tmp) / "engines"

            def fake_download(url: str, target: Path, expected_size: int) -> None:
                target.write_bytes(b"tampered")

            with mock.patch.multiple(
                runtime_engines,
                CAMOUCAT_URL="https://example.invalid/camoucat.zip",
                CAMOUCAT_SIZE=len(b"tampered"),
                CAMOUCAT_SHA256="0" * 64,
                _download=fake_download,
            ):
                with self.assertRaises(RuntimeError) as ctx:
                    runtime_engines.install_camoucat(root)
            self.assertIn("SHA-256", str(ctx.exception))
            self.assertEqual([p.name for p in root.iterdir() if p.name.startswith(".camoucat-download-")], [])

    def test_cli_reports_json_failure(self) -> None:
        with tempfile.TemporaryDirectory(prefix="engine-cli-") as tmp:
            with mock.patch.object(runtime_engines, "install_firefox", side_effect=RuntimeError("boom")):
                with mock.patch("sys.stdout") as stdout:
                    code = runtime_engines.main(["--engine-root", tmp, "--engine", "firefox"])
            self.assertEqual(code, 1)
            printed = "".join(call.args[0] for call in stdout.write.call_args_list)
            payload = json.loads(printed)
            self.assertEqual(payload, {"engine": "firefox", "installed": False, "error": "boom"})


if __name__ == "__main__":
    unittest.main(verbosity=2)