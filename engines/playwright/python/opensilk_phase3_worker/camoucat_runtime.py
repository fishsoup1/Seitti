"""Camoucat/Firefox persistent identity and launch helper for OpenSilk.

The fingerprint is generated once per ``fp-*`` profile by Camoucat's own
``launch_options`` and then persisted inside that profile. Later runs reuse the
same ``CAMOU_CONFIG``/pref environment so the identity never drifts, even
though Playwright itself is restarted on every run.
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Any

IDENTITY_FILE = ".opensilk-camoucat-identity.json"
IDENTITY_SCHEMA_VERSION = 1
TELEMETRY_ENV = {"CAMOUCAT_TELEMETRY": "0", "DO_NOT_TRACK": "1"}

_SAVED_OPTION_KEYS = (
    "args",
    "env",
    "firefox_user_prefs",
    "no_viewport",
    "viewport",
)
# Camoucat's launch_options copies the entire parent environment into `env`.
# Persist only the fingerprint-injection variables so profile identities never
# contain unrelated process secrets; at launch they are merged onto the current
# process environment.
_IDENTITY_ENV_PREFIXES = ("CAMOU_", "CAMOUFOX_")


def _identity_env(env: Any) -> dict[str, str]:
    if not isinstance(env, dict):
        return {}
    return {
        str(key): str(value)
        for key, value in env.items()
        if str(key).startswith(_IDENTITY_ENV_PREFIXES)
    }


def _sanitize_options(options: dict[str, Any]) -> dict[str, Any]:
    saved = {key: options[key] for key in _SAVED_OPTION_KEYS if key in options}
    saved_env = _identity_env(options.get("env"))
    if not saved_env:
        raise CamoucatRuntimeError("Camoucat 启动配置缺少指纹注入环境")
    saved["env"] = saved_env
    return saved


class CamoucatRuntimeError(Exception):
    pass


def disable_telemetry_env() -> None:
    for key, value in TELEMETRY_ENV.items():
        os.environ.setdefault(key, value)


def _load_identity(profile_dir: Path) -> dict[str, Any] | None:
    path = profile_dir / IDENTITY_FILE
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise CamoucatRuntimeError(
            f"指纹身份文件损坏，拒绝静默更换身份: {exc}"
        ) from exc
    if not isinstance(data, dict) or data.get("schema_version") != IDENTITY_SCHEMA_VERSION:
        raise CamoucatRuntimeError("指纹身份文件版本不受支持，拒绝静默更换身份")
    options = data.get("options")
    if not isinstance(options, dict) or not _identity_env(options.get("env")):
        raise CamoucatRuntimeError("指纹身份文件缺少有效的 Camoucat 启动配置")
    return _sanitize_options(options)


def _save_identity(profile_dir: Path, options: dict[str, Any]) -> None:
    saved = _sanitize_options(options)
    payload = {
        "schema_version": IDENTITY_SCHEMA_VERSION,
        "engine": "camoucat",
        "options": saved,
    }
    target = profile_dir / IDENTITY_FILE
    temporary = profile_dir / f".{IDENTITY_FILE}.{os.getpid()}.tmp"
    temporary.write_text(
        json.dumps(payload, ensure_ascii=True, separators=(",", ":")),
        encoding="utf-8",
    )
    os.replace(temporary, target)


def _generate_options(
    profile_dir: str,
    executable: str,
    headless: bool,
) -> dict[str, Any]:
    from camoucat.async_api import launch_options

    disable_telemetry_env()
    options = launch_options(
        executable_path=executable,
        headless=headless,
        user_data_dir=profile_dir,
        pin_cpu_cores=False,
    )
    if not isinstance(options, dict) or not _identity_env(options.get("env")):
        raise CamoucatRuntimeError("Camoucat launch_options 未返回有效的启动配置")
    return _sanitize_options(options)


async def launch_camoucat_context(
    playwright: Any,
    *,
    profile_dir: str,
    executable: str,
    headless: bool,
    timeout_ms: int = 30_000,
) -> Any:
    """Launch a persistent Camoucat profile with a stable per-profile identity."""
    from camoucat.async_api import AsyncNewBrowser

    disable_telemetry_env()
    profile = Path(profile_dir)
    if not profile.is_dir():
        raise CamoucatRuntimeError("指纹配置目录不存在")
    options = _load_identity(profile)
    if options is None:
        options = await asyncio.to_thread(
            _generate_options, profile_dir, executable, headless
        )
        _save_identity(profile, options)

    launch: dict[str, Any] = dict(options)
    launch["executable_path"] = executable
    launch["headless"] = bool(headless)
    launch["user_data_dir"] = profile_dir
    launch["timeout"] = int(timeout_ms)
    launch_env = dict(os.environ)
    launch_env.update(options.get("env", {}))
    launch_env.update(TELEMETRY_ENV)
    launch["env"] = launch_env
    # Playwright's default viewport can deadlock Juggler against a spoofed
    # window size; Camoucat defaults to no_viewport when window geometry is set.
    launch.setdefault("no_viewport", True)
    return await AsyncNewBrowser(
        playwright,
        from_options=launch,
        persistent_context=True,
    )