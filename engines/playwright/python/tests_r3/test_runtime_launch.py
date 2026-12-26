"""Unit tests for the R3 trusted runtime launch description and hello parsing."""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

PHASE3_PYTHON = Path(__file__).resolve().parents[1]
if str(PHASE3_PYTHON) not in sys.path:
    sys.path.insert(0, str(PHASE3_PYTHON))

from opensilk_phase3_worker import protocol  # noqa: E402
from opensilk_phase3_worker.runtime_launch import (  # noqa: E402
    LAUNCH_EVIDENCE_FILE,
    RuntimeLaunchError,
    build_runtime_launch_args,
    validate_runtime_launch,
    write_launch_evidence,
)


def valid_runtime_launch(profile_dir: str | None = None) -> dict[str, object]:
    return {
        "schema_version": 1,
        "snapshot_id": "snap-123",
        "environment_id": "env-456",
        "environment_name": "本机 Chrome",
        "browser_kind": "chrome",
        "executable": r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        "window_mode": "headless",
        "profile_dir": profile_dir
        or r"C:\Users\tester\AppData\Roaming\local.opensilk.workbench\runtime-environments\profiles\run-abc123",
    }


def hello_line(runtime_launch: dict[str, object] | None = None) -> bytes:
    message: dict[str, object] = {
        "protocol_version": protocol.PROTOCOL_VERSION,
        "type": "hello",
        "run_id": "run-1",
        "seq": 0,
        "worker_id": "worker-1",
        "plan_hash": "a" * 64,
        "flow_version": "phase4-local-parallel-demo-v1",
        "requested_concurrency": 1,
        "max_message_bytes": protocol.MAX_MESSAGE_BYTES,
        "poll_after_ms": 50,
    }
    if runtime_launch is not None:
        message["runtime_launch"] = runtime_launch
    return (json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8")


class FakeStdin:
    def __init__(self, payload: bytes) -> None:
        self.buffer = io.BytesIO(payload)


class RuntimeLaunchValidationTests(unittest.TestCase):
    def test_accepts_valid_description(self) -> None:
        validated = validate_runtime_launch(valid_runtime_launch())
        self.assertEqual(validated["snapshot_id"], "snap-123")

    def test_rejects_unknown_keys_and_shell_or_endpoint_injection(self) -> None:
        base = valid_runtime_launch()
        for extra_key, extra_value in (
            ("shell_args", ["--no-sandbox"]),
            ("connection_endpoint", "http://127.0.0.1:9222"),
            ("remote_debugging_port", 9222),
            ("executable_override", "C:\\tmp\\chrome.exe"),
        ):
            mutated = dict(base)
            mutated[extra_key] = extra_value
            with self.assertRaises(RuntimeLaunchError):
                validate_runtime_launch(mutated)
        missing = dict(base)
        missing.pop("snapshot_id")
        with self.assertRaises(RuntimeLaunchError):
            validate_runtime_launch(missing)

    def test_rejects_wrong_browser_basename_relative_paths_and_profile_shapes(self) -> None:
        cases = [
            {"browser_kind": "edge"},
            {"executable": r"C:\tmp\not-chrome.exe"},
            {"executable": r"chrome.exe"},
            {"profile_dir": r"C:\tmp\profiles\Default"},
            {"profile_dir": r"C:\tmp\profiles\run-a\..\run-b"},
            {"window_mode": "maximized"},
            {"schema_version": 2},
        ]
        for patch in cases:
            mutated = dict(valid_runtime_launch())
            mutated.update(patch)
            with self.assertRaises(RuntimeLaunchError, msg=str(patch)):
                validate_runtime_launch(mutated)

    def test_launch_args_are_tiny_safe_allowlist(self) -> None:
        validated = validate_runtime_launch(valid_runtime_launch())
        headless_args = build_runtime_launch_args(validated)
        self.assertEqual(headless_args[0], f"--user-data-dir={validated['profile_dir']}")
        self.assertIn("--remote-debugging-pipe", headless_args)
        self.assertIn("--headless=new", headless_args)

        visible = dict(validated)
        visible["window_mode"] = "visible"
        visible_args = build_runtime_launch_args(visible)
        self.assertNotIn("--headless=new", visible_args)
        self.assertEqual(len(visible_args), len(headless_args) - 1)

        forbidden = (
            "--no-sandbox",
            "--disable-client-side-phishing-detection",
            "--safebrowsing-disable-auto-update",
            "--no-proxy-server",
            "--proxy-server",
            "--host-resolver-rules",
            "--remote-debugging-port",
            "--disable-features",
            "--disable-web-security",
            "--disable-sync",
            "--disable-component-update",
        )
        for arg in headless_args + visible_args:
            for token in forbidden:
                self.assertNotIn(token, arg)

    def test_launch_evidence_is_written_only_inside_profile(self) -> None:
        with tempfile.TemporaryDirectory(prefix="r3-unit-") as tmp:
            profile = Path(tmp) / "run-unit"
            profile.mkdir()
            validated = validate_runtime_launch(valid_runtime_launch(str(profile)))
            args = build_runtime_launch_args(validated)
            target = write_launch_evidence(validated, args, 4321)
            self.assertEqual(Path(target).name, LAUNCH_EVIDENCE_FILE)
            evidence = json.loads(Path(target).read_text(encoding="utf-8"))
            self.assertEqual(evidence["snapshot_id"], "snap-123")
            self.assertEqual(evidence["worker_pid"], 4321)
            self.assertEqual(evidence["args"], args)

    def test_firefox_and_camoucat_descriptions_are_validated_by_mode(self) -> None:
        firefox = {
            **valid_runtime_launch(),
            "environment_name": "Firefox 隔离",
            "mode": "firefox",
            "browser_kind": "firefox",
            "executable": r"C:\Users\tester\AppData\Local\ms-playwright\firefox-1538\firefox\firefox.exe",
        }
        validated = validate_runtime_launch(firefox)
        self.assertEqual(validated["mode"], "firefox")
        self.assertEqual(build_runtime_launch_args(validated), [])

        camoucat = {
            **firefox,
            "environment_name": "Camoucat 指纹",
            "mode": "fingerprint",
            "executable": r"C:\Users\tester\AppData\Local\OpenSilk\runtime-environments\engines\camoucat\159.0-beta.48\camoucat.exe",
            "profile_dir": r"C:\Users\tester\AppData\Roaming\local.opensilk.workbench\runtime-environments\profiles\fp-abc123",
        }
        camoucat_validated = validate_runtime_launch(camoucat)
        self.assertEqual(camoucat_validated["mode"], "fingerprint")
        self.assertEqual(build_runtime_launch_args(camoucat_validated), [])

        with self.assertRaises(RuntimeLaunchError):
            validate_runtime_launch({**camoucat, "executable": firefox["executable"]})
        with self.assertRaises(RuntimeLaunchError):
            validate_runtime_launch({**firefox, "browser_kind": "chrome"})
        with self.assertRaises(RuntimeLaunchError):
            validate_runtime_launch({**firefox, "profile_dir": camoucat["profile_dir"]})

    def test_firefox_launch_evidence_is_written_with_empty_args(self) -> None:
        with tempfile.TemporaryDirectory(prefix="r4-unit-") as tmp:
            profile = Path(tmp) / "run-firefox"
            profile.mkdir()
            launch = {
                **valid_runtime_launch(str(profile)),
                "mode": "firefox",
                "browser_kind": "firefox",
                "executable": r"C:\Users\tester\ms-playwright\firefox-1538\firefox\firefox.exe",
            }
            validated = validate_runtime_launch(launch)
            args = build_runtime_launch_args(validated)
            target = write_launch_evidence(validated, args, 99)
            evidence = json.loads(Path(target).read_text(encoding="utf-8"))
            self.assertEqual(evidence["mode"], "firefox")
            self.assertEqual(evidence["args"], [])

    def test_probe_profile_prefix_is_only_allowed_for_internal_probes(self) -> None:
        firefox_probe = {
            **valid_runtime_launch(),
            "mode": "firefox",
            "browser_kind": "firefox",
            "executable": r"C:\Users\tester\ms-playwright\firefox-1538\firefox\firefox.exe",
            "profile_dir": r"C:\app\runtime-environments\profiles\probe-abc123",
        }
        with self.assertRaises(RuntimeLaunchError):
            validate_runtime_launch(firefox_probe)
        validated = validate_runtime_launch(firefox_probe, allow_probe_profile=True)
        self.assertEqual(validated["mode"], "firefox")

        camoucat_probe = {
            **firefox_probe,
            "mode": "fingerprint",
            "executable": r"C:\app\runtime-environments\engines\camoucat\159.0-beta.48\camoucat.exe",
        }
        with self.assertRaises(RuntimeLaunchError):
            validate_runtime_launch(camoucat_probe)
        self.assertEqual(
            validate_runtime_launch(camoucat_probe, allow_probe_profile=True)["mode"],
            "fingerprint",
        )
        # The probe exception never permits a run-* profile for fingerprint mode.
        with self.assertRaises(RuntimeLaunchError):
            validate_runtime_launch(
                {**camoucat_probe, "profile_dir": firefox_probe["profile_dir"].replace("probe-", "run-")},
                allow_probe_profile=True,
            )

    def test_read_hello_accepts_legacy_and_runtime_launch_but_rejects_malformed(self) -> None:
        original_stdin = sys.stdin
        try:
            sys.stdin = FakeStdin(hello_line())  # legacy worker shape unchanged
            legacy = protocol.ProtocolClient.read_hello()
            self.assertNotIn("runtime_launch", legacy)

            sys.stdin = FakeStdin(hello_line(valid_runtime_launch()))
            modern = protocol.ProtocolClient.read_hello()
            self.assertEqual(modern["runtime_launch"]["snapshot_id"], "snap-123")

            bad = valid_runtime_launch()
            bad["shell_args"] = ["--no-sandbox"]
            sys.stdin = FakeStdin(hello_line(bad))
            with self.assertRaises(protocol.ProtocolError):
                protocol.ProtocolClient.read_hello()
        finally:
            sys.stdin = original_stdin


if __name__ == "__main__":
    unittest.main(verbosity=2)