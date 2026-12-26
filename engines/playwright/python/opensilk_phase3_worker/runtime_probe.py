"""Subprocess probe used by the Rust runtime backend.

Launches a Firefox or Camoucat persistent context through the same Python
launch path the Phase 3 worker uses, navigates to the local fixture page served
by the Rust backend, and stays alive until the parent terminates the process
tree after observing the beacon.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
import time
from pathlib import Path


def _write_error(path: str | None, message: str) -> None:
    if path:
        try:
            Path(path).write_text(message[:4000], encoding="utf-8")
        except OSError:
            pass
    print(message, file=sys.stderr)


async def _run(args: argparse.Namespace) -> int:
    from playwright.async_api import async_playwright

    from opensilk_phase3_worker.runtime_launch import launch_runtime_browser

    runtime_launch = {
        "schema_version": 1,
        "snapshot_id": "probe-snapshot",
        "environment_id": "probe-environment",
        "environment_name": "probe",
        "mode": args.mode,
        "browser_kind": "firefox",
        "executable": args.executable,
        "window_mode": args.window_mode,
        "profile_dir": args.profile_dir,
    }
    async with async_playwright() as pw:
        handle = await launch_runtime_browser(
            pw,
            runtime_launch,
            timeout_ms=args.timeout_ms,
            allow_probe_profile=True,
        )
        try:
            context = handle.shared_context or handle.persistent_context
            if context is None:
                raise RuntimeError("runtime probe launched without a persistent context")
            page = context.pages[0] if context.pages else await context.new_page()
            await page.goto(args.url, wait_until="load", timeout=args.timeout_ms)
            # Keep the browser alive; the Rust parent kills the owned process
            # tree as soon as it observes the fixture beacon.
            while True:
                await asyncio.sleep(0.25)
        finally:
            pass


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="OpenSilk runtime browser probe")
    parser.add_argument("--mode", choices=("firefox", "fingerprint"), required=True)
    parser.add_argument("--executable", required=True)
    parser.add_argument("--profile-dir", required=True)
    parser.add_argument("--window-mode", choices=("headless", "visible"), required=True)
    parser.add_argument("--url", required=True)
    parser.add_argument("--timeout-ms", type=int, default=20000)
    parser.add_argument("--error-file", default=None)
    args = parser.parse_args(argv)
    os.environ.setdefault("CAMOUCAT_TELEMETRY", "0")
    os.environ.setdefault("DO_NOT_TRACK", "1")
    try:
        return asyncio.run(_run(args))
    except BaseException as exc:  # noqa: BLE001 - diagnostics are written to file
        message = f"{type(exc).__name__}: {exc}"
        _write_error(args.error_file, message)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())