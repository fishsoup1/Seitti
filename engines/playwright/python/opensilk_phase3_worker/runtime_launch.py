"""Trusted R3 runtime launch description for the Playwright worker.

The launch description is supplied only by the trusted local backend inside the
Phase 3 hello message. It is never accepted from CLI arguments, HTTP requests,
page data or the settings UI. Legacy workers that receive a hello without
``runtime_launch`` keep their historical launch path unchanged.

The optional ``mode`` field distinguishes four supported runtime environments:
``standard`` (fresh per-run Chrome/Edge profile), ``firefox`` (fresh per-run
Playwright Firefox profile), ``fingerprint`` (Camoucat/Firefox with a persistent
app-owned ``fp-*`` profile and a stable per-profile fingerprint) and ``attach``
(connect to a user-opened browser through a loopback CDP endpoint without
launching or closing that browser).
"""

from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any, Mapping

RUNTIME_LAUNCH_SCHEMA_VERSION = 1

RUNTIME_LAUNCH_REQUIRED_KEYS = {
    "schema_version",
    "snapshot_id",
    "environment_id",
    "environment_name",
    "browser_kind",
    "executable",
    "window_mode",
    "profile_dir",
}

RUNTIME_LAUNCH_OPTIONAL_KEYS = {"mode", "cdp_endpoint"}

RUNTIME_LAUNCH_KEYS = RUNTIME_LAUNCH_REQUIRED_KEYS | RUNTIME_LAUNCH_OPTIONAL_KEYS

BROWSER_EXECUTABLE_NAMES = {
    "chrome": "chrome.exe",
    "edge": "msedge.exe",
    "firefox": "firefox.exe",
}
CAMOUCAT_EXECUTABLE_NAME = "camoucat.exe"

ALLOWED_WINDOW_MODES = {"headless", "visible"}
ALLOWED_MODES = {"standard", "firefox", "fingerprint", "attach"}

# Minimal safe Chromium argument allowlist. It deliberately contains none of
# the legacy worker's anti-phishing / proxy / DNS / sync disabling switches and
# no debugging port. The sandbox stays enabled (no --no-sandbox), and
# Playwright's own unsafe defaults are dropped via ignore_default_args=True.
# Firefox and Camoucat modes are launched through Playwright's native Firefox
# launcher and do not accept Chromium command-line flags at all.
SAFE_RUNTIME_FLAGS = (
    "--remote-debugging-pipe",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
)

FORBIDDEN_RUNTIME_PREFIXES = (
    "--remote-debugging-port",
    "--remote-debugging-address",
    "--no-sandbox",
    "--disable-web-security",
    "--disable-features",
    "--proxy-server",
    "--no-proxy-server",
    "--host-resolver-rules",
    "--disable-client-side-phishing-detection",
    "--safebrowsing",
    "--disable-sync",
    "--disable-component-update",
    "--load-extension",
    "--user-agent",
    "--profile-directory",
    "--incognito",
    "--use-mock-keychain",
    "--password-store",
)

LAUNCH_EVIDENCE_FILE = "opensilk-r3-launch.json"

_WINDOWS_ABS_RE = re.compile(r"^[A-Za-z]:[\\/]")
_LOOPBACK_CDP_RE = re.compile(r"^https?://(127\.0\.0\.1|localhost):(\d+)/?$")


class RuntimeLaunchError(Exception):
    pass


def _printable_text(value: Any, name: str, limit: int) -> str:
    if not isinstance(value, str) or not value or len(value) > limit:
        raise RuntimeLaunchError(f"{name} must be a non-empty string of at most {limit} chars")
    if value != value.strip() or any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
        raise RuntimeLaunchError(f"{name} must not contain control characters or outer spaces")
    return value


def _absolute_path(value: Any, name: str) -> str:
    text = _printable_text(value, name, 1024)
    if not (os.path.isabs(text) or _WINDOWS_ABS_RE.match(text)):
        raise RuntimeLaunchError(f"{name} must be an absolute path")
    normalized = text.replace("\\", "/")
    parts = [part for part in normalized.split("/") if part]
    if any(part == ".." for part in parts):
        raise RuntimeLaunchError(f"{name} must not contain parent traversal components")
    return text


def _validate_cdp_endpoint(value: Any, name: str) -> str:
    text = _printable_text(value, name, 256)
    match = _LOOPBACK_CDP_RE.match(text)
    if not match:
        raise RuntimeLaunchError(f"{name} must be a loopback HTTP endpoint")
    port = int(match.group(2))
    if port <= 0 or port > 65535:
        raise RuntimeLaunchError(f"{name} port is out of range")
    return f"http://127.0.0.1:{port}"


def validate_runtime_launch(obj: Any, *, allow_probe_profile: bool = False) -> dict[str, Any]:
    """Validate the trusted R3 launch object; reject anything else outright."""
    if not isinstance(obj, dict):
        raise RuntimeLaunchError("runtime_launch must be an object")
    keys = set(obj)
    extra = sorted(keys - RUNTIME_LAUNCH_KEYS)
    missing = sorted(RUNTIME_LAUNCH_REQUIRED_KEYS - keys)
    if extra or missing:
        raise RuntimeLaunchError(
            f"runtime_launch keys mismatch: extra={extra} missing={missing}"
        )
    if obj.get("schema_version") != RUNTIME_LAUNCH_SCHEMA_VERSION:
        raise RuntimeLaunchError("unsupported runtime_launch schema_version")
    snapshot_id = _printable_text(obj.get("snapshot_id"), "snapshot_id", 128)
    environment_id = _printable_text(obj.get("environment_id"), "environment_id", 128)
    environment_name = _printable_text(obj.get("environment_name"), "environment_name", 128)
    browser_kind = obj.get("browser_kind")
    if browser_kind not in BROWSER_EXECUTABLE_NAMES:
        raise RuntimeLaunchError("unsupported browser_kind")
    window_mode = obj.get("window_mode")
    if window_mode not in ALLOWED_WINDOW_MODES:
        raise RuntimeLaunchError("unsupported window_mode")
    mode = obj.get("mode", "standard")
    if mode not in ALLOWED_MODES:
        raise RuntimeLaunchError("unsupported runtime mode")

    cdp_endpoint: str | None = None
    if mode == "attach":
        cdp_endpoint = _validate_cdp_endpoint(obj.get("cdp_endpoint"), "cdp_endpoint")
        executable = _validate_cdp_endpoint(obj.get("executable"), "executable")
        if executable != cdp_endpoint:
            raise RuntimeLaunchError("attach executable must equal cdp_endpoint")
        profile_raw = obj.get("profile_dir")
        if not isinstance(profile_raw, str) or profile_raw != "":
            raise RuntimeLaunchError("attach mode must use an empty profile_dir")
        profile_dir = ""
    else:
        if obj.get("cdp_endpoint") not in (None, ""):
            raise RuntimeLaunchError("cdp_endpoint is only allowed in attach mode")
        executable = _absolute_path(obj.get("executable"), "executable")
        if mode == "fingerprint":
            if browser_kind != "firefox":
                raise RuntimeLaunchError("fingerprint mode requires browser_kind=firefox")
            expected_name = CAMOUCAT_EXECUTABLE_NAME
        elif mode == "firefox":
            if browser_kind != "firefox":
                raise RuntimeLaunchError("firefox mode requires browser_kind=firefox")
            expected_name = BROWSER_EXECUTABLE_NAMES["firefox"]
        else:
            if browser_kind not in ("chrome", "edge"):
                raise RuntimeLaunchError("standard mode requires browser_kind=chrome or edge")
            expected_name = BROWSER_EXECUTABLE_NAMES[browser_kind]
        if Path(executable.replace("\\", "/")).name.lower() != expected_name:
            raise RuntimeLaunchError(
                f"executable basename must match runtime mode ({expected_name})"
            )
        profile_dir = _absolute_path(obj.get("profile_dir"), "profile_dir")
        profile_name = Path(profile_dir.replace("\\", "/")).name
        expected_prefix = "fp-" if mode == "fingerprint" else "run-"
        is_probe_profile = allow_probe_profile and profile_name.startswith("probe-")
        if not is_probe_profile and not profile_name.startswith(expected_prefix):
            raise RuntimeLaunchError(
                f"profile_dir must be an app-owned {expected_prefix}* profile directory"
            )
    return {
        "schema_version": RUNTIME_LAUNCH_SCHEMA_VERSION,
        "snapshot_id": snapshot_id,
        "environment_id": environment_id,
        "environment_name": environment_name,
        "mode": mode,
        "browser_kind": browser_kind,
        "executable": executable,
        "window_mode": window_mode,
        "profile_dir": profile_dir,
        "cdp_endpoint": cdp_endpoint,
    }


def build_runtime_launch_args(runtime_launch: Mapping[str, Any]) -> list[str]:
    """Build the fixed safe Playwright argument list for a validated R3 launch."""
    validated = validate_runtime_launch(dict(runtime_launch))
    if validated["mode"] != "standard":
        return []
    args = [f"--user-data-dir={validated['profile_dir']}"]
    args.extend(SAFE_RUNTIME_FLAGS)
    if validated["window_mode"] == "headless":
        args.append("--headless=new")
    assert_safe_runtime_launch_args(args, validated["window_mode"], validated["mode"])
    return args


def assert_safe_runtime_launch_args(
    args: list[str], window_mode: str, mode: str = "standard"
) -> None:
    if mode != "standard":
        raise RuntimeLaunchError("safe runtime Chromium flags only apply to standard mode")
    allowed_flags = list(SAFE_RUNTIME_FLAGS)
    if window_mode == "headless":
        allowed_flags.append("--headless=new")
    if len(args) != len(allowed_flags) + 1:
        raise RuntimeLaunchError("unexpected runtime launch argument count")
    if not args[0].startswith("--user-data-dir="):
        raise RuntimeLaunchError("runtime launch must start with explicit profile dir")
    for arg in args[1:]:
        if arg not in allowed_flags:
            raise RuntimeLaunchError(f"argument outside tiny allowlist: {arg}")
    for arg in args:
        lowered = arg.lower()
        for prefix in FORBIDDEN_RUNTIME_PREFIXES:
            if lowered == prefix or lowered.startswith(prefix + "="):
                raise RuntimeLaunchError(f"forbidden runtime launch argument: {arg}")
        if "--remote-debugging-port" in lowered:
            raise RuntimeLaunchError("network CDP debugging ports are forbidden")


def write_launch_evidence(
    runtime_launch: Mapping[str, Any],
    args: list[str],
    worker_pid: int,
) -> str:
    """Write a bounded per-run launch artifact inside the app-owned profile."""
    validated = validate_runtime_launch(dict(runtime_launch))
    profile_dir = Path(validated["profile_dir"])
    if validated["mode"] == "attach" or not validated["profile_dir"]:
        raise RuntimeLaunchError("attach mode has no app-owned profile for launch evidence")
    if not profile_dir.is_dir():
        raise RuntimeLaunchError("app-owned profile directory is missing")
    evidence = {
        "schema_version": RUNTIME_LAUNCH_SCHEMA_VERSION,
        "snapshot_id": validated["snapshot_id"],
        "environment_id": validated["environment_id"],
        "environment_name": validated["environment_name"],
        "mode": validated["mode"],
        "browser_kind": validated["browser_kind"],
        "executable": validated["executable"],
        "window_mode": validated["window_mode"],
        "profile_dir": validated["profile_dir"],
        "args": args,
        "worker_pid": int(worker_pid),
        "recorded_at_ms": int(time.time() * 1000),
    }
    target = profile_dir / LAUNCH_EVIDENCE_FILE
    temporary = profile_dir / f".{LAUNCH_EVIDENCE_FILE}.{os.getpid()}.tmp"
    data = json.dumps(evidence, ensure_ascii=True, separators=(",", ":"))
    temporary.write_text(data, encoding="utf-8")
    os.replace(temporary, target)
    return str(target)


class RuntimeBrowserHandle:
    """Owns the browser/context attached to an R3 run.

    - standard/fingerprint: launched browser + persistent context; closing the
      handle closes the launched browser.
    - attach: connected to a user-opened browser; closing the handle must leave
      the user's browser and existing tabs untouched.
    """

    def __init__(
        self,
        persistent_context: Any,
        browser: Any,
        *,
        mode: str = "standard",
        shared_context: Any = None,
    ) -> None:
        self.persistent_context = persistent_context
        self.browser = browser
        self.mode = mode
        self.shared_context = shared_context
        self._closed = False

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self.mode == "attach":
            # Disconnect without closing the user's browser or any existing tab.
            return
        if self.persistent_context is not None:
            try:
                await self.persistent_context.close()
            except Exception:
                pass
        try:
            if self.browser is not None:
                await self.browser.close()
        except Exception:
            pass


async def launch_runtime_browser(
    playwright: Any,
    runtime_launch: Mapping[str, Any],
    *,
    timeout_ms: int = 20_000,
    allow_probe_profile: bool = False,
) -> RuntimeBrowserHandle:
    """Launch/attach the R1-validated runtime environment via Playwright."""
    validated = validate_runtime_launch(
        dict(runtime_launch), allow_probe_profile=allow_probe_profile
    )
    if validated["mode"] == "attach":
        browser = await playwright.chromium.connect_over_cdp(
            validated["cdp_endpoint"],
            timeout=timeout_ms,
        )
        contexts = list(getattr(browser, "contexts", []) or [])
        if contexts:
            shared_context = contexts[0]
        else:
            shared_context = await browser.new_context()
        return RuntimeBrowserHandle(
            None,
            browser,
            mode="attach",
            shared_context=shared_context,
        )

    mode = validated["mode"]
    headless = validated["window_mode"] == "headless"
    if mode == "fingerprint":
        from .camoucat_runtime import launch_camoucat_context

        persistent_context = await launch_camoucat_context(
            playwright,
            profile_dir=validated["profile_dir"],
            executable=validated["executable"],
            headless=headless,
            timeout_ms=timeout_ms,
        )
    elif mode == "firefox":
        persistent_context = await playwright.firefox.launch_persistent_context(
            user_data_dir=validated["profile_dir"],
            executable_path=validated["executable"],
            headless=headless,
            timeout=timeout_ms,
        )
    else:
        args = build_runtime_launch_args(validated)
        persistent_context = await playwright.chromium.launch_persistent_context(
            user_data_dir=validated["profile_dir"],
            executable_path=validated["executable"],
            headless=headless,
            chromium_sandbox=True,
            ignore_default_args=True,
            args=args,
            timeout=timeout_ms,
        )
    browser = persistent_context.browser
    if browser is None:
        try:
            await persistent_context.close()
        except Exception:
            pass
        raise RuntimeLaunchError("Playwright persistent context has no attached browser")
    # Keep the launcher's initial blank page open as a window anchor: Firefox
    # and Camoucat cannot create a new page after their last page is closed.
    # The worker opens and closes its own page per attempt on this context.
    shared_context = persistent_context
    return RuntimeBrowserHandle(
        persistent_context,
        browser,
        mode=mode,
        shared_context=shared_context,
    )