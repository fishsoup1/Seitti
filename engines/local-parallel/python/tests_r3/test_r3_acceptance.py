"""OpenSilk Runtime Environments R3 acceptance (source-level, isolated).

Runs the real Phase 4 harness with an isolated app-data root shared with the
real R2 settings fixture. All browser launches use the R1-validated installed
Chrome (Edge is absent on this machine and is tested only as an explicit block,
never faked or replaced by Chrome). All requests stay on an ephemeral
127.0.0.1 MockSite; no whole-app build, external sites or production data.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))

import support as A
from runtime_envs import RuntimeEnvHarness

FORBIDDEN_RUNTIME_FLAGS = [
    "--no-sandbox",
    "--disable-client-side-phishing-detection",
    "--safebrowsing-disable-auto-update",
    "--no-proxy-server",
    "--proxy-server",
    "--host-resolver-rules",
    "--remote-debugging-port",
    "--disable-features",
    "--disable-web-security",
    "--disable-popup-blocking",
    "--enable-unsafe-swiftshader",
    "--disable-gpu",
]


class BarrierMockSite(A.MockSite):
    """Synthetic 127.0.0.1 fixture with a deterministic response barrier.

    A guarded page request records telemetry and then waits in `_send_bytes`
    until the test releases it. This keeps a real browser task alive without
    timing sleeps or retries while process/snapshot observations are taken.
    """

    def __init__(self) -> None:
        super().__init__()
        self._barrier_lock = threading.Lock()
        self._barrier_cond = threading.Condition(self._barrier_lock)
        self._barriers: dict[str, tuple[threading.Event, threading.Event]] = {}

    def arm_page_barrier(self, paths: list[str]) -> None:
        with self._barrier_cond:
            for path in paths:
                self._barriers[path] = (threading.Event(), threading.Event())

    def wait_barrier_hit(self, paths: list[str], *, timeout: float = 30.0) -> str:
        deadline = time.monotonic() + timeout
        with self._barrier_cond:
            while True:
                for path in paths:
                    barrier = self._barriers.get(path)
                    if barrier is None:
                        raise AssertionError(f"barrier not armed for {path}")
                    if barrier[0].is_set():
                        return path
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise AssertionError(f"no barrier hit for {paths} within {timeout}s")
                self._barrier_cond.wait(timeout=remaining)

    def release_barriers(self) -> None:
        with self._barrier_cond:
            releases = [release for _hit, release in self._barriers.values()]
        for release in releases:
            release.set()

    def clear_barriers(self) -> None:
        self.release_barriers()
        with self._barrier_cond:
            self._barriers.clear()

    def _send_bytes(
        self,
        handler: Any,
        status: int,
        body: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        path = urlsplit(handler.path).path
        with self._barrier_cond:
            barrier = self._barriers.get(path)
            if barrier is not None:
                barrier[0].set()
                self._barrier_cond.notify_all()
        if barrier is not None:
            hit, release = barrier
            if not release.wait(timeout=60.0):
                raise RuntimeError(f"deterministic fixture barrier timed out for {path}")
        super()._send_bytes(handler, status, body, content_type, extra_headers)


def wait_until(predicate: Any, *, timeout: float = 25.0, interval: float = 0.08, description: str = "condition") -> Any:
    deadline = time.monotonic() + timeout
    last: Any = None
    while time.monotonic() < deadline:
        last = predicate()
        if last:
            return last
        time.sleep(interval)
    raise AssertionError(f"timed out waiting for {description}; last={last!r}")


def env_by_id(envs: RuntimeEnvHarness, env_id: str) -> dict[str, Any]:
    for item in envs.list():
        if item["id"] == env_id:
            return item
    raise AssertionError(f"environment {env_id} not found")


def default_selection(env: dict[str, Any]) -> dict[str, Any]:
    return {
        "expected_default_environment_id": env["id"],
        "expected_default_revision": env["revision"],
    }


def explicit_selection(env: dict[str, Any]) -> dict[str, Any]:
    return {"environment_id": env["id"], "expected_revision": env["revision"]}


def runtime_store_root(appdata: Path) -> Path:
    return Path(appdata) / "runtime-environments"


def snapshot_rows(appdata: Path) -> list[tuple[Any, ...]]:
    db = runtime_store_root(appdata) / "backend.sqlite3"
    if not db.exists():
        return []
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=5.0)
    try:
        return conn.execute(
            "SELECT id, environment_id, spec_json, created_at_ms FROM run_snapshots ORDER BY created_at_ms, id"
        ).fetchall()
    finally:
        conn.close()


def snapshot_spec(appdata: Path, snapshot_id: str) -> dict[str, Any]:
    conn = sqlite3.connect(f"file:{runtime_store_root(appdata) / 'backend.sqlite3'}?mode=ro", uri=True, timeout=5.0)
    try:
        row = conn.execute(
            "SELECT spec_json FROM run_snapshots WHERE id = ?", (snapshot_id,)
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        raise AssertionError(f"snapshot {snapshot_id} missing from R1 store")
    return json.loads(row[0])


def run_profile_dirs(appdata: Path) -> list[Path]:
    root = runtime_store_root(appdata) / "profiles"
    if not root.exists():
        return []
    return sorted(p for p in root.iterdir() if p.is_dir() and p.name.startswith("run-"))


def read_launch_evidence(profile_dir: Path) -> dict[str, Any] | None:
    evidence_path = Path(profile_dir) / "opensilk-r3-launch.json"
    if not evidence_path.is_file():
        return None
    try:
        return json.loads(evidence_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def wait_launch_evidence(profile_dir: Path, *, timeout: float = 25.0) -> dict[str, Any]:
    return wait_until(
        lambda: read_launch_evidence(profile_dir),
        timeout=timeout,
        description=f"launch evidence in {Path(profile_dir) / 'opensilk-r3-launch.json'}",
    )


def wait_new_launch_evidence(
    profile_dir: Path, previous: dict[str, Any], *, timeout: float = 25.0
) -> dict[str, Any]:
    """Wait for a distinct launch epoch, never accepting stale pre-resume evidence."""
    previous_epoch = (previous.get("recorded_at_ms"), previous.get("worker_pid"))

    def fresh() -> dict[str, Any] | None:
        evidence = read_launch_evidence(profile_dir)
        if not evidence:
            return None
        if evidence.get("snapshot_id") != previous.get("snapshot_id"):
            return None
        epoch = (evidence.get("recorded_at_ms"), evidence.get("worker_pid"))
        if epoch == previous_epoch:
            return None
        if int(evidence.get("recorded_at_ms") or 0) < int(previous.get("recorded_at_ms") or 0):
            return None
        return evidence

    return wait_until(
        fresh,
        timeout=timeout,
        description="distinct resumed launch evidence epoch",
    )


def local_chrome_main_processes(profile_dir: str) -> list[dict[str, Any]]:
    """Narrow OS-side WQL query matching only this app-owned run-* profile.

    The CommandLine filter is applied inside the OS query before any process
    metadata leaves it; we never enumerate all Chrome processes or personal tabs.
    """
    basename = Path(profile_dir).name
    if not re.fullmatch(r"run-[0-9a-fA-F-]{8,}", basename):
        raise AssertionError(f"refusing process query for non-app-owned profile {basename!r}")
    script = (
        "$needle = $env:R3_PROFILE_BASENAME; "
        "$filter = \"Name='chrome.exe' AND CommandLine LIKE '%\" + $needle + \"%'\"; "
        "$rows = @(Get-CimInstance Win32_Process -Filter $filter | "
        "Select-Object ProcessId,ExecutablePath,CommandLine); "
        "if ($rows.Count -eq 0) { '' } else { $rows | ConvertTo-Json -Compress }"
    )
    env = dict(os.environ)
    env["R3_PROFILE_BASENAME"] = basename
    completed = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=25,
    )
    if completed.returncode != 0:
        raise AssertionError(
            f"narrow process query failed rc={completed.returncode}: {completed.stderr.strip()}"
        )
    raw = completed.stdout.strip()
    if not raw:
        return []
    parsed = json.loads(raw)
    rows = parsed if isinstance(parsed, list) else [parsed]
    result: list[dict[str, Any]] = []
    for row in rows:
        command = (row.get("CommandLine") or "").lower()
        if basename.lower() not in command:
            continue
        if "--type=" in command:
            continue  # renderer/gpu child, not the browser main process
        result.append(row)
    return result


def wait_chrome_main_process(
    profile_dir: str, *, exclude_pids: set[int] | None = None, timeout: float = 25.0
) -> dict[str, Any]:
    excluded = exclude_pids or set()

    def probe() -> dict[str, Any] | None:
        rows = [
            row
            for row in local_chrome_main_processes(profile_dir)
            if int(row.get("ProcessId") or 0) not in excluded
        ]
        return rows[0] if rows else None

    return wait_until(probe, timeout=timeout, interval=0.2, description="real Chrome main process")


def assert_safe_runtime_args(args: list[str], profile_dir: str) -> None:
    joined = " ".join(args)
    assert f"--user-data-dir={profile_dir}" in args or f'--user-data-dir="{profile_dir}"' in joined, args
    assert "--remote-debugging-pipe" in args, args
    assert "--headless=new" in args, args
    lowered = [arg.lower() for arg in args]
    for forbidden in FORBIDDEN_RUNTIME_FLAGS:
        assert not any(arg == forbidden or arg.startswith(forbidden + "=") for arg in lowered), (
            f"unsafe flag {forbidden} present in {args}"
        )


def assert_command_line_safe(command_line: str, profile_dir: str) -> None:
    lowered = command_line.lower()
    assert profile_dir.lower() in lowered or profile_dir.replace("\\", "/").lower() in lowered, command_line
    assert "--remote-debugging-pipe" in lowered, command_line
    assert "--headless=new" in lowered, command_line
    for forbidden in FORBIDDEN_RUNTIME_FLAGS:
        assert forbidden not in lowered, f"unsafe flag {forbidden} in real Chrome command line: {command_line}"


class R3AcceptanceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.site = BarrierMockSite().start()
        self.site.configure(delay_ms=0, asset_delay_ms=0, blocked={}, redirects={})

    def tearDown(self) -> None:
        try:
            self.site.clear_barriers()
        finally:
            self.site.stop()

    def _start_browser(
        self,
        harness: A.Harness,
        pages: list[int],
        selection: dict[str, Any],
        *,
        concurrency: int = 2,
        assets: int = 2,
    ) -> dict[str, Any]:
        return harness.start(
            A.site_spec(
                "browser",
                [self.site.browser_url(page, assets) for page in pages],
                requested_concurrency=concurrency,
                site_max=concurrency,
                site_min_interval_ms=0,
                runtime_selection=selection,
            ),
            timeout=30,
        )

    def _assert_no_run_artifacts(
        self,
        harness: A.Harness,
        demo_root: Path,
        appdata: Path,
        *,
        snapshots_before: int | None = None,
    ) -> None:
        state = harness.state()
        self.assertIsNone(state.get("run"))
        self.assertFalse((demo_root / A.DEMO_LEDGER_FILE).exists())
        self.assertEqual(run_profile_dirs(appdata), [])
        if snapshots_before is not None:
            self.assertEqual(len(snapshot_rows(appdata)), snapshots_before)

    def _assert_runtime_binding(self, binding: dict[str, Any], *, selection: str, env: dict[str, Any]) -> None:
        self.assertEqual(binding["contract"], "r3.runtime_environment_v1")
        self.assertEqual(binding["selection"], selection)
        self.assertEqual(binding["environment_id"], env["id"])
        self.assertEqual(binding["environment_revision"], env["revision"])
        self.assertEqual(binding["environment_name"], env["name"])
        self.assertEqual(binding["browser_kind"], env["browser_kind"])
        self.assertEqual(binding["window_mode"], env["window_mode"])
        self.assertTrue(Path(binding["profile_dir"]).name.startswith("run-"))
        self.assertTrue(binding["executable"].lower().endswith("chrome.exe"), binding["executable"])
        self.assertTrue(Path(binding["executable"]).is_file(), binding["executable"])

    def test_01_default_and_explicit_real_chrome_snapshot_output_and_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            appdata = tmp_path / "appdata"
            demo_root = tmp_path / "demo"
            with RuntimeEnvHarness(appdata) as envs:
                default_env = envs.create(
                    "默认本机 Chrome",
                    browser_kind="chrome",
                    window_mode="headless",
                    is_default=True,
                    enabled=True,
                )
                explicit_env = envs.create(
                    "显式备用 Chrome",
                    browser_kind="chrome",
                    window_mode="headless",
                    is_default=False,
                    enabled=True,
                )
                default_env = env_by_id(envs, default_env["id"])
                explicit_env = env_by_id(envs, explicit_env["id"])

                self.site.configure(
                    delay_ms=0,
                    asset_delay_ms=0,
                    path_delays_ms={},
                )
                with A.Harness(demo_root, runtime_root=appdata, manual_memory=True) as h:
                    h.enable(browser_concurrency=2, http_concurrency=8)

                    # ---- Default environment run ----
                    pages_default = [0, 2]
                    expected_default = A.expected_output_rows(self.site.catalog, pages_default)
                    self.assertEqual(len(expected_default), 4)
                    default_barriers = [f"/browser/page/{p}" for p in pages_default]
                    self.site.arm_page_barrier(default_barriers)
                    accepted_default = self._start_browser(
                        h, pages_default, default_selection(default_env), concurrency=2
                    )
                    binding_default = accepted_default["runtime"]
                    self._assert_runtime_binding(binding_default, selection="default", env=default_env)
                    self.assertTrue(accepted_default["accepted"])

                    A.wait_run_active(h, timeout=30)
                    profile_dir = Path(binding_default["profile_dir"])
                    self.assertTrue(profile_dir.is_dir(), profile_dir)
                    self.assertEqual(profile_dir.parent.resolve(), (runtime_store_root(appdata) / "profiles").resolve())
                    self.site.wait_barrier_hit(default_barriers, timeout=30)

                    evidence = wait_launch_evidence(profile_dir)
                    self.assertEqual(evidence["snapshot_id"], binding_default["snapshot_id"])
                    self.assertEqual(evidence["environment_id"], default_env["id"])
                    self.assertEqual(evidence["environment_name"], default_env["name"])
                    self.assertEqual(evidence["browser_kind"], "chrome")
                    self.assertEqual(evidence["window_mode"], "headless")
                    self.assertEqual(evidence["executable"], binding_default["executable"])
                    self.assertEqual(evidence["profile_dir"], binding_default["profile_dir"])
                    assert_safe_runtime_args(list(evidence["args"]), binding_default["profile_dir"])

                    process = wait_chrome_main_process(binding_default["profile_dir"])
                    self.assertTrue(
                        os.path.normcase(process["ExecutablePath"]) == os.path.normcase(binding_default["executable"]),
                        process,
                    )
                    assert_command_line_safe(process["CommandLine"], binding_default["profile_dir"])

                    # R1 immutable snapshot record matches the bound fields.
                    spec_default = snapshot_spec(appdata, binding_default["snapshot_id"])
                    self.assertEqual(spec_default["snapshot_id"], binding_default["snapshot_id"])
                    self.assertEqual(spec_default["environment_id"], default_env["id"])
                    self.assertEqual(spec_default["environment_name"], default_env["name"])
                    self.assertEqual(spec_default["browser_kind"], "chrome")
                    self.assertEqual(spec_default["window_mode"], "headless")
                    self.assertIsNone(spec_default["configured_browser_path"])
                    self.assertEqual(spec_default["profile_dir"], binding_default["profile_dir"])
                    self.assertEqual(
                        spec_default["resolved_browser"]["executable"], binding_default["executable"]
                    )
                    self.assertEqual(Path(spec_default["profile_root"]).resolve(), runtime_store_root(appdata).resolve())
                    self.assertEqual(spec_default["start_url"], "about:blank")

                    # Snapshot rows are immutable at the SQLite boundary.
                    conn = sqlite3.connect(str(runtime_store_root(appdata) / "backend.sqlite3"), timeout=5.0)
                    try:
                        original_json = conn.execute(
                            "SELECT spec_json FROM run_snapshots WHERE id = ?",
                            (binding_default["snapshot_id"],),
                        ).fetchone()[0]
                        with self.assertRaises(sqlite3.DatabaseError):
                            conn.execute(
                                "UPDATE run_snapshots SET spec_json = ? WHERE id = ?",
                                ("{}", binding_default["snapshot_id"]),
                            )
                        conn.rollback()
                        with self.assertRaises(sqlite3.DatabaseError):
                            conn.execute(
                                "DELETE FROM run_snapshots WHERE id = ?",
                                (binding_default["snapshot_id"],),
                            )
                        conn.rollback()
                        after_json = conn.execute(
                            "SELECT spec_json FROM run_snapshots WHERE id = ?",
                            (binding_default["snapshot_id"],),
                        ).fetchone()[0]
                        self.assertEqual(after_json, original_json)
                    finally:
                        conn.close()

                    # Release the synthetic barrier, then verify actual rows and cleanup.
                    self.site.release_barriers()
                    terminal_default = A.wait_run_terminal(h, timeout=90)
                    self.site.clear_barriers()
                    run_default = terminal_default["run"]
                    self.assertEqual(run_default["outcome"], "completed")
                    self.assertEqual(run_default["runtime"]["snapshot_id"], binding_default["snapshot_id"])
                    self.assertTrue(run_default["runtime_profile_cleaned"])
                    self.assertFalse(profile_dir.exists())
                    self.assertFalse((profile_dir / "opensilk-r3-launch.json").exists())
                    rows_default = A.output_rows(h)
                    A.assert_rows_equal(self, rows_default, expected_default)
                    wait_until(
                        lambda: not local_chrome_main_processes(binding_default["profile_dir"]),
                        timeout=20,
                        description="default Chrome process exit",
                    )
                    print(
                        f"\n[r3-default] env=Chrome default snapshot={binding_default['snapshot_id'][:8]} "
                        f"profile={profile_dir.name} chrome_main_pid={process['ProcessId']} "
                        f"output_rows={len(rows_default)} cleaned=True"
                    )

                    # ---- Explicit non-default environment run ----
                    ####################################################################
                    # Re-check the default stayed untouched after explicit selection. #
                    ####################################################################
                    self.assertTrue(env_by_id(envs, default_env["id"])["is_default"])
                    pages_explicit = [3, 5]
                    expected_explicit = A.expected_output_rows(self.site.catalog, pages_explicit)
                    self.assertEqual(len(expected_explicit), 4)
                    explicit_barriers = [f"/browser/page/{p}" for p in pages_explicit]
                    self.site.arm_page_barrier(explicit_barriers)
                    accepted_explicit = self._start_browser(
                        h, pages_explicit, explicit_selection(explicit_env), concurrency=2
                    )
                    binding_explicit = accepted_explicit["runtime"]
                    self._assert_runtime_binding(binding_explicit, selection="explicit", env=explicit_env)
                    self.assertNotEqual(binding_explicit["snapshot_id"], binding_default["snapshot_id"])
                    self.assertNotEqual(binding_explicit["environment_id"], default_env["id"])
                    self.assertNotEqual(binding_explicit["profile_dir"], binding_default["profile_dir"])

                    A.wait_run_active(h, timeout=30)
                    explicit_profile = Path(binding_explicit["profile_dir"])
                    self.site.wait_barrier_hit(explicit_barriers, timeout=30)
                    evidence_explicit = wait_launch_evidence(explicit_profile)
                    self.assertEqual(evidence_explicit["snapshot_id"], binding_explicit["snapshot_id"])
                    self.assertEqual(evidence_explicit["environment_id"], explicit_env["id"])
                    self.assertEqual(evidence_explicit["environment_name"], explicit_env["name"])
                    self.assertEqual(evidence_explicit["profile_dir"], binding_explicit["profile_dir"])
                    assert_safe_runtime_args(list(evidence_explicit["args"]), binding_explicit["profile_dir"])
                    explicit_process = wait_chrome_main_process(binding_explicit["profile_dir"])
                    self.assertTrue(
                        os.path.normcase(explicit_process["ExecutablePath"])
                        == os.path.normcase(binding_explicit["executable"]),
                        explicit_process,
                    )
                    assert_command_line_safe(
                        explicit_process["CommandLine"], binding_explicit["profile_dir"]
                    )
                    self.site.release_barriers()

                    terminal_explicit = A.wait_run_terminal(h, timeout=90)
                    self.site.clear_barriers()
                    run_explicit = terminal_explicit["run"]
                    self.assertEqual(run_explicit["outcome"], "completed")
                    self.assertEqual(run_explicit["runtime"]["snapshot_id"], binding_explicit["snapshot_id"])
                    self.assertEqual(run_explicit["runtime"]["environment_id"], explicit_env["id"])
                    self.assertTrue(run_explicit["runtime_profile_cleaned"])
                    self.assertFalse(explicit_profile.exists())
                    rows_explicit = A.output_rows(h)
                    A.assert_rows_equal(self, rows_explicit, expected_explicit)
                    # Settings default was not modified by an explicit pick.
                    self.assertTrue(env_by_id(envs, default_env["id"])["is_default"])
                    self.assertFalse(env_by_id(envs, explicit_env["id"])["is_default"])
                    self.assertEqual(run_profile_dirs(appdata), [])
                    print(
                        f"[r3-explicit] env=ExplicitChrome snapshot={binding_explicit['snapshot_id'][:8]} "
                        f"profile={explicit_profile.name} output_rows={len(rows_explicit)} cleaned=True"
                    )

    def test_02_pause_resume_keeps_snapshot_after_default_and_config_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            appdata = tmp_path / "appdata"
            demo_root = tmp_path / "demo"
            with RuntimeEnvHarness(appdata) as envs:
                env_a = envs.create(
                    "原默认 Chrome",
                    browser_kind="chrome",
                    window_mode="headless",
                    is_default=True,
                    enabled=True,
                )
                env_edge = envs.create(
                    "缺失 Edge",
                    browser_kind="edge",
                    window_mode="headless",
                    is_default=False,
                    enabled=True,
                )
                env_a = env_by_id(envs, env_a["id"])
                pages = [0, 1, 2, 3]
                page_paths = [f"/browser/page/{p}" for p in pages]
                self.site.configure(
                    delay_ms=0,
                    asset_delay_ms=0,
                    path_delays_ms={},
                )
                self.site.arm_page_barrier(page_paths)
                expected = A.expected_output_rows(self.site.catalog, pages)
                with A.Harness(demo_root, runtime_root=appdata, manual_memory=True) as h:
                    h.enable(browser_concurrency=2, http_concurrency=8)
                    accepted = self._start_browser(
                        h, pages, default_selection(env_a), concurrency=2, assets=1
                    )
                    binding = accepted["runtime"]
                    self._assert_runtime_binding(binding, selection="default", env=env_a)
                    run_id = accepted["run_id"]
                    profile_dir = Path(binding["profile_dir"])
                    A.wait_run_active(h, timeout=30)
                    held_initial = self.site.wait_barrier_hit(page_paths, timeout=30)
                    evidence_before = wait_launch_evidence(profile_dir)
                    self.assertEqual(evidence_before["snapshot_id"], binding["snapshot_id"])
                    self.assertEqual(evidence_before["environment_id"], env_a["id"])
                    self.assertEqual(evidence_before["environment_name"], env_a["name"])
                    self.assertEqual(evidence_before["executable"], binding["executable"])
                    self.assertEqual(evidence_before["window_mode"], "headless")
                    self.assertEqual(evidence_before["profile_dir"], binding["profile_dir"])
                    assert_safe_runtime_args(list(evidence_before["args"]), binding["profile_dir"])
                    pre_process = wait_chrome_main_process(binding["profile_dir"])
                    self.assertTrue(
                        os.path.normcase(pre_process["ExecutablePath"])
                        == os.path.normcase(binding["executable"])
                    )
                    assert_command_line_safe(pre_process["CommandLine"], binding["profile_dir"])
                    A.wait_for_state(
                        h,
                        lambda state: bool(state.get("run"))
                        and (
                            state["run"]["queue"]["committed"] + state["run"]["queue"]["leased"] >= 1
                        ),
                        timeout=30,
                        interval=0.05,
                        description="first browser work before pause",
                    )
                    paused_response = h.ok("local_parallel_demo_pause")
                    self.assertTrue(paused_response.get("pause_requested", False))
                    self.site.release_barriers()
                    paused_state = A.wait_run_terminal(h, timeout=90)
                    self.site.clear_barriers()
                    paused_run = paused_state["run"]
                    self.assertEqual(paused_run["run_id"], run_id)
                    self.assertEqual(paused_run["outcome"], "paused")
                    self.assertEqual(paused_run["status"], "paused")
                    self.assertEqual(paused_run["runtime"]["snapshot_id"], binding["snapshot_id"])
                    self.assertFalse(paused_run["runtime_profile_cleaned"])
                    self.assertTrue(profile_dir.is_dir(), "paused run must retain its bound profile for resume")
                    self.assertLess(paused_run["counts"]["committed"], len(pages))
                    pre_chrome_pid = int(pre_process["ProcessId"])
                    wait_until(
                        lambda: not local_chrome_main_processes(binding["profile_dir"]),
                        timeout=20,
                        interval=0.2,
                        description="pre-resume Chrome main process exit",
                    )

                    # Change the saved default to missing Edge AND alter/disable A after pause.
                    envs.set_default(env_edge)
                    env_a_after_default = env_by_id(envs, env_a["id"])
                    updated_a = envs.update(
                        env_a_after_default,
                        name="已改名并禁用的 A",
                        window_mode="visible",
                        enabled=False,
                    )
                    refreshed_default = next(e for e in envs.list() if e["is_default"])
                    self.assertEqual(refreshed_default["id"], env_edge["id"])
                    self.assertEqual(refreshed_default["browser_kind"], "edge")
                    self.assertGreater(updated_a["revision"], env_a["revision"])
                    self.assertFalse(updated_a["enabled"])

                    # Resume must reuse the original Chrome/headless snapshot/profile, not Edge or updated A.
                    # Hold a resumed fixture response at a deterministic local barrier until
                    # launch evidence, snapshot, and current-epoch process observations complete.
                    self.site.configure(
                        delay_ms=0,
                        asset_delay_ms=0,
                        path_delays_ms={},
                    )
                    self.site.arm_page_barrier(page_paths)
                    resumed = h.ok("local_parallel_demo_resume", timeout=60)
                    self.assertTrue(resumed["resumed"])
                    self.assertEqual(resumed["run_id"], run_id)
                    self.assertEqual(resumed["runtime"]["snapshot_id"], binding["snapshot_id"])
                    self.assertEqual(resumed["runtime"]["environment_name"], env_a["name"])
                    self.assertEqual(resumed["runtime"]["environment_revision"], env_a["revision"])
                    self.assertEqual(resumed["runtime"]["window_mode"], "headless")
                    self.assertEqual(resumed["runtime"]["profile_dir"], binding["profile_dir"])
                    self.assertTrue(profile_dir.is_dir())
                    resumed_active = A.wait_run_active(h, timeout=30)
                    self.assertEqual(resumed_active["run"]["run_id"], run_id)
                    self.assertEqual(resumed_active["run"]["runtime"]["snapshot_id"], binding["snapshot_id"])
                    held_path = self.site.wait_barrier_hit(page_paths, timeout=30)

                    evidence_during = wait_new_launch_evidence(profile_dir, evidence_before)
                    self.assertNotEqual(evidence_during, evidence_before)
                    self.assertGreater(
                        int(evidence_during["recorded_at_ms"]),
                        int(evidence_before["recorded_at_ms"]),
                        "resumed launch evidence must be a newer epoch, not the pre-pause file",
                    )
                    self.assertNotEqual(
                        (evidence_during["recorded_at_ms"], evidence_during["worker_pid"]),
                        (evidence_before["recorded_at_ms"], evidence_before["worker_pid"]),
                    )
                    self.assertEqual(evidence_during["snapshot_id"], binding["snapshot_id"])
                    self.assertEqual(evidence_during["environment_id"], env_a["id"])
                    self.assertEqual(evidence_during["environment_name"], env_a["name"])
                    self.assertEqual(evidence_during["executable"], binding["executable"])
                    self.assertEqual(evidence_during["window_mode"], "headless")
                    self.assertEqual(evidence_during["profile_dir"], binding["profile_dir"])
                    assert_safe_runtime_args(list(evidence_during["args"]), binding["profile_dir"])

                    process = wait_chrome_main_process(
                        binding["profile_dir"], exclude_pids={pre_chrome_pid}
                    )
                    self.assertNotEqual(
                        int(process["ProcessId"]),
                        pre_chrome_pid,
                        "resumed epoch must run a fresh Chrome main process",
                    )
                    self.assertTrue(
                        os.path.normcase(process["ExecutablePath"]) == os.path.normcase(binding["executable"])
                    )
                    assert_command_line_safe(process["CommandLine"], binding["profile_dir"])
                    # Barrier is still held: the browser task must be observably alive now.
                    observed_state = h.state()
                    self.assertTrue(observed_state["run"]["active"], observed_state["run"])
                    self.assertEqual(observed_state["run"]["run_id"], run_id)
                    self.site.release_barriers()

                    terminal = A.wait_run_terminal(h, timeout=90)
                    self.site.clear_barriers()
                    run = terminal["run"]
                    self.assertEqual(run["outcome"], "completed")
                    self.assertEqual(run["runtime"]["snapshot_id"], binding["snapshot_id"])
                    self.assertEqual(run["runtime"]["environment_id"], env_a["id"])
                    self.assertEqual(run["counts"]["committed"], len(pages))
                    self.assertEqual(run["counts"]["pending"], 0)
                    self.assertTrue(run["runtime_profile_cleaned"])
                    self.assertFalse(profile_dir.exists())
                    rows = A.output_rows(h)
                    A.assert_rows_equal(self, rows, expected)
                    self.assertEqual(run_profile_dirs(appdata), [])
                    wait_until(
                        lambda: not local_chrome_main_processes(binding["profile_dir"]),
                        timeout=20,
                        interval=0.2,
                        description="resumed Chrome main process exit",
                    )
                    print(
                        f"\n[r3-resume] run={run_id} snapshot={binding['snapshot_id'][:8]} "
                        f"profile={profile_dir.name} default_now=missing-edge "
                        f"pre_epoch=({evidence_before['recorded_at_ms']},{evidence_before['worker_pid']},pid={pre_chrome_pid}) "
                        f"post_epoch=({evidence_during['recorded_at_ms']},{evidence_during['worker_pid']},pid={process['ProcessId']}) "
                        f"held_path={held_path} held_initial={held_initial} committed={run['counts']['committed']} "
                        f"output_rows={len(rows)} cleaned=True"
                    )

    def test_03_missing_disabled_missing_edge_injection_and_http_no_config(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            appdata = tmp_path / "appdata"
            demo_root = tmp_path / "demo"
            with RuntimeEnvHarness(appdata) as envs, A.Harness(
                demo_root, runtime_root=appdata, manual_memory=True
            ) as h:
                h.enable(browser_concurrency=2, http_concurrency=8)
                url = self.site.browser_url(0, 0)

                # No saved environment at all: default and explicit both block with no fallback.
                default_missing = h.error(
                    "local_parallel_demo_start",
                    {
                        "spec": A.site_spec(
                            "browser",
                            [url],
                            requested_concurrency=1,
                            runtime_selection={
                                "expected_default_environment_id": "no-such-env",
                                "expected_default_revision": 1,
                            },
                        )
                    },
                )
                self.assertEqual(default_missing["code"], "no_default_environment", default_missing)
                self._assert_no_run_artifacts(h, demo_root, appdata, snapshots_before=0)
                explicit_missing = h.error(
                    "local_parallel_demo_start",
                    {
                        "spec": A.site_spec(
                            "browser",
                            [url],
                            requested_concurrency=1,
                            runtime_selection={
                                "environment_id": "no-such-env",
                                "expected_revision": 1,
                            },
                        )
                    },
                )
                self.assertEqual(explicit_missing["code"], "not_found", explicit_missing)
                self._assert_no_run_artifacts(h, demo_root, appdata, snapshots_before=0)

                # Create default Chrome, disabled Chrome, and missing Edge.
                chrome_env = envs.create(
                    "默认 Chrome",
                    browser_kind="chrome",
                    window_mode="headless",
                    is_default=True,
                    enabled=True,
                )
                disabled_env = envs.create(
                    "禁用 Chrome",
                    browser_kind="chrome",
                    window_mode="headless",
                    is_default=False,
                    enabled=False,
                )
                edge_env = envs.create(
                    "缺失 Edge",
                    browser_kind="edge",
                    window_mode="headless",
                    is_default=False,
                    enabled=True,
                )
                chrome_env = env_by_id(envs, chrome_env["id"])
                disabled_env = env_by_id(envs, disabled_env["id"])
                edge_env = env_by_id(envs, edge_env["id"])
                self.assertFalse(disabled_env["enabled"])

                disabled_error = h.error(
                    "local_parallel_demo_start",
                    {
                        "spec": A.site_spec(
                            "browser",
                            [url],
                            requested_concurrency=1,
                            runtime_selection=explicit_selection(disabled_env),
                        )
                    },
                )
                self.assertEqual(disabled_error["code"], "environment_disabled", disabled_error)
                self._assert_no_run_artifacts(h, demo_root, appdata, snapshots_before=0)

                # Real Edge is absent on this machine; saved Edge default must block without Chrome fallback.
                edge_default = envs.set_default(edge_env)
                self.assertEqual(edge_default["id"], edge_env["id"])
                edge_default = env_by_id(envs, edge_env["id"])
                edge_error = h.error(
                    "local_parallel_demo_start",
                    {
                        "spec": A.site_spec(
                            "browser",
                            [url],
                            requested_concurrency=1,
                            runtime_selection=default_selection(edge_default),
                        )
                    },
                    timeout=60,
                )
                self.assertIn(edge_error["code"], {"browser_not_found", "browser_rejected"}, edge_error)
                self._assert_no_run_artifacts(h, demo_root, appdata, snapshots_before=0)
                self.assertEqual(run_profile_dirs(appdata), [], "missing Edge must not fall back to Chrome")
                # Restore Chrome default for later checks.
                envs.set_default(env_by_id(envs, chrome_env["id"]))
                chrome_env = env_by_id(envs, chrome_env["id"])

                # Caller-supplied executable/profile/args/endpoint/snapshot injection is rejected.
                base_spec = A.site_spec(
                    "browser",
                    [url],
                    requested_concurrency=1,
                    runtime_selection=default_selection(chrome_env),
                )
                for key, value in [
                    ("executable", "C:/Windows/System32/cmd.exe"),
                    ("profile_dir", str(tmp_path / "fake-profile")),
                    ("shell_args", ["--no-sandbox"]),
                    ("connection_endpoint", "http://127.0.0.1:9222"),
                    ("snapshot_id", "forged-snapshot"),
                ]:
                    injected = dict(base_spec)
                    injected[key] = value
                    error = h.error("local_parallel_demo_start", {"spec": injected})
                    self.assertIn(error["code"], {"invalid_arguments", "invalid_request"}, error)
                for key, value in [
                    ("executable", "C:/Windows/System32/cmd.exe"),
                    ("profile_dir", str(tmp_path / "fake-profile")),
                    ("shell_args", ["--no-sandbox"]),
                    ("connection_endpoint", "ws://127.0.0.1:9222/devtools/browser/x"),
                    ("snapshot_id", "forged-snapshot"),
                ]:
                    injected = dict(base_spec)
                    injected["runtime_selection"] = dict(base_spec["runtime_selection"])
                    injected["runtime_selection"][key] = value
                    error = h.error("local_parallel_demo_start", {"spec": injected})
                    self.assertIn(error["code"], {"invalid_arguments", "invalid_request"}, error)
                self._assert_no_run_artifacts(h, demo_root, appdata, snapshots_before=0)
                self.assertFalse((tmp_path / "fake-profile").exists())

                # HTTP with runtime_selection is explicitly rejected; no ledger is created.
                http_selection_error = h.error(
                    "local_parallel_demo_start",
                    {
                        "spec": A.site_spec(
                            "http",
                            [self.site.page_url(0)],
                            requested_concurrency=1,
                            runtime_selection=default_selection(chrome_env),
                        )
                    },
                )
                self.assertEqual(
                    http_selection_error["code"], "runtime_selection_not_supported", http_selection_error
                )
                self._assert_no_run_artifacts(h, demo_root, appdata, snapshots_before=0)

            # HTTP path works with no runtime root and leaves no runtime-environments directory.
            http_root = tmp_path / "http-demo"
            with A.Harness(http_root, manual_memory=True) as http_harness:
                http_harness.enable(browser_concurrency=2, http_concurrency=8)
                # Browser R3 request without an injected runtime root fails closed before ledger creation.
                no_root_error = http_harness.error(
                    "local_parallel_demo_start",
                    {
                        "spec": A.site_spec(
                            "browser",
                            [self.site.browser_url(0, 0)],
                            requested_concurrency=1,
                            runtime_selection={
                                "expected_default_environment_id": "env-any",
                                "expected_default_revision": 1,
                            },
                        )
                    },
                )
                self.assertEqual(no_root_error["code"], "runtime_root_unavailable", no_root_error)
                self._assert_no_run_artifacts(http_harness, http_root, tmp_path, snapshots_before=0)

                pages_http = [0, 2]
                accepted_http = http_harness.start(
                    A.site_spec(
                        "http",
                        [self.site.page_url(p) for p in pages_http],
                        requested_concurrency=1,
                        site_max=1,
                        site_min_interval_ms=0,
                    ),
                    timeout=30,
                )
                self.assertIsNone(accepted_http.get("runtime"))
                terminal_http = A.wait_run_terminal(http_harness, timeout=60)
                run_http = terminal_http["run"]
                self.assertEqual(run_http["outcome"], "completed")
                self.assertIsNone(run_http["runtime"])
                self.assertFalse(run_http["runtime_profile_cleaned"])
                rows_http = A.output_rows(http_harness)
                A.assert_rows_equal(
                    self, rows_http, A.expected_output_rows(self.site.catalog, pages_http)
                )
                self.assertFalse((tmp_path / "runtime-environments").exists())
                self.assertFalse((http_root / "runtime-environments").exists())
                print(
                    f"\n[r3-blocks] no_env=blocked disabled=blocked missing_edge={edge_error['code']} "
                    "injection=rejected http_selection=rejected http_no_runtime_root_rows="
                    f"{len(rows_http)}"
                )

    def test_04_stale_selection_requires_refresh_and_never_switches(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            appdata = tmp_path / "appdata"
            demo_root = tmp_path / "demo"
            with RuntimeEnvHarness(appdata) as envs:
                env_a = envs.create(
                    "Chrome A 默认",
                    browser_kind="chrome",
                    window_mode="headless",
                    is_default=True,
                    enabled=True,
                )
                env_b = envs.create(
                    "Chrome B 备用",
                    browser_kind="chrome",
                    window_mode="headless",
                    is_default=False,
                    enabled=True,
                )
                env_c = envs.create(
                    "Chrome C 显式",
                    browser_kind="chrome",
                    window_mode="headless",
                    is_default=False,
                    enabled=True,
                )
                env_deleted = envs.create(
                    "Chrome 将被删除",
                    browser_kind="chrome",
                    window_mode="headless",
                    is_default=False,
                    enabled=True,
                )
                env_a = env_by_id(envs, env_a["id"])
                env_b = env_by_id(envs, env_b["id"])
                env_c = env_by_id(envs, env_c["id"])
                env_deleted = env_by_id(envs, env_deleted["id"])
                stale_default_payload = default_selection(env_a)

                # Change the saved default AFTER the UI captured A/rev(1).
                envs.set_default(env_b)
                env_b = env_by_id(envs, env_b["id"])
                with A.Harness(demo_root, runtime_root=appdata, manual_memory=True) as h:
                    h.enable(browser_concurrency=2, http_concurrency=8)
                    url = self.site.browser_url(0, 0)
                    snapshots_before = len(snapshot_rows(appdata))

                    stale_default_error = h.error(
                        "local_parallel_demo_start",
                        {
                            "spec": A.site_spec(
                                "browser",
                                [url],
                                requested_concurrency=1,
                                runtime_selection=stale_default_payload,
                            )
                        },
                    )
                    self.assertEqual(stale_default_error["code"], "runtime_selection_stale", stale_default_error)
                    self.assertIn("刷新", stale_default_error["message"])
                    self._assert_no_run_artifacts(
                        h, demo_root, appdata, snapshots_before=snapshots_before
                    )

                    # Explicit selection changed after display: stale refuses before snapshot/profile creation.
                    stale_explicit_payload = explicit_selection(env_c)
                    envs.update(env_c, name="Chrome C 已改名")
                    stale_explicit_error = h.error(
                        "local_parallel_demo_start",
                        {
                            "spec": A.site_spec(
                                "browser",
                                [url],
                                requested_concurrency=1,
                                runtime_selection=stale_explicit_payload,
                            )
                        },
                    )
                    self.assertEqual(
                        stale_explicit_error["code"], "runtime_selection_stale", stale_explicit_error
                    )
                    self._assert_no_run_artifacts(
                        h, demo_root, appdata, snapshots_before=snapshots_before
                    )

                    # Explicit selection deleted after display: refuses as missing, no fallback.
                    deleted_payload = explicit_selection(env_deleted)
                    envs.delete(env_deleted)
                    deleted_error = h.error(
                        "local_parallel_demo_start",
                        {
                            "spec": A.site_spec(
                                "browser",
                                [url],
                                requested_concurrency=1,
                                runtime_selection=deleted_payload,
                            )
                        },
                    )
                    self.assertEqual(deleted_error["code"], "not_found", deleted_error)
                    self._assert_no_run_artifacts(
                        h, demo_root, appdata, snapshots_before=snapshots_before
                    )

                    # Refresh the displayed list, then start with the new default B id/revision.
                    refreshed_default = next(e for e in envs.list() if e["is_default"])
                    self.assertEqual(refreshed_default["id"], env_b["id"])
                    pages = [0, 2]
                    expected = A.expected_output_rows(self.site.catalog, pages)
                    accepted = self._start_browser(
                        h, pages, default_selection(refreshed_default), concurrency=2
                    )
                    binding = accepted["runtime"]
                    self._assert_runtime_binding(
                        binding, selection="default", env=refreshed_default
                    )
                    terminal = A.wait_run_terminal(h, timeout=90)
                    run = terminal["run"]
                    self.assertEqual(run["outcome"], "completed")
                    self.assertEqual(run["runtime"]["environment_id"], env_b["id"])
                    self.assertEqual(run["runtime"]["snapshot_id"], binding["snapshot_id"])
                    self.assertTrue(run["runtime_profile_cleaned"])
                    rows = A.output_rows(h)
                    A.assert_rows_equal(self, rows, expected)
                    self.assertEqual(run_profile_dirs(appdata), [])
                    print(
                        f"\n[r3-stale] stale_default=rejected stale_explicit=rejected deleted=not_found "
                        f"refreshed_default_rows={len(rows)} cleaned=True"
                    )

    def test_05_deleted_paused_profile_blocks_resume_before_worker(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            appdata = tmp_path / "appdata"
            demo_root = tmp_path / "demo"
            with RuntimeEnvHarness(appdata) as envs:
                env_a = envs.create(
                    "Chrome 暂停恢复",
                    browser_kind="chrome",
                    window_mode="headless",
                    is_default=True,
                    enabled=True,
                )
                env_a = env_by_id(envs, env_a["id"])
                pages = [0, 1, 2]
                self.site.configure(
                    delay_ms=0,
                    asset_delay_ms=0,
                    path_delays_ms={f"/browser/page/{p}": 900 for p in pages},
                )
                with A.Harness(demo_root, runtime_root=appdata, manual_memory=True) as h:
                    h.enable(browser_concurrency=1, http_concurrency=8)
                    accepted = self._start_browser(
                        h, pages, default_selection(env_a), concurrency=1, assets=0
                    )
                    binding = accepted["runtime"]
                    run_id = accepted["run_id"]
                    profile_dir = Path(binding["profile_dir"])
                    A.wait_run_active(h, timeout=30)
                    wait_launch_evidence(profile_dir)
                    A.wait_for_state(
                        h,
                        lambda state: bool(state.get("run"))
                        and state["run"]["queue"]["committed"] + state["run"]["queue"]["leased"] >= 1,
                        timeout=30,
                        interval=0.05,
                        description="first item before pause",
                    )
                    h.ok("local_parallel_demo_pause")
                    paused_state = A.wait_run_terminal(h, timeout=90)
                    paused_run = paused_state["run"]
                    self.assertEqual(paused_run["run_id"], run_id)
                    self.assertEqual(paused_run["outcome"], "paused")
                    self.assertFalse(paused_run["runtime_profile_cleaned"])
                    self.assertTrue(profile_dir.is_dir())
                    requests_before = len(self.site.snapshot()["requests"])
                    counts_before = paused_run["counts"]

                    # Simulate missing/tampered app-owned profile; resume must fail closed before spawning.
                    shutil.rmtree(profile_dir)
                    self.assertFalse(profile_dir.exists())
                    resume_error = h.error("local_parallel_demo_resume", {}, timeout=60)
                    self.assertEqual(resume_error["code"], "profile_root_invalid", resume_error)
                    state_after = h.state()
                    self.assertFalse(state_after["run"]["active"])
                    self.assertEqual(state_after["run"]["status"], "paused")
                    self.assertEqual(state_after["run"]["counts"], counts_before)
                    time.sleep(0.5)
                    self.assertEqual(len(self.site.snapshot()["requests"]), requests_before)
                    self.assertEqual(local_chrome_main_processes(binding["profile_dir"]), [])
                    print(
                        f"\n[r3-missing-profile] resume_code={resume_error['code']} "
                        "worker_started=False ledger_unchanged=True"
                    )


if __name__ == "__main__":
    unittest.main(verbosity=2)