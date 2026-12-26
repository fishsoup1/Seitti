"""Pure Phase 2 worker helpers: contract constants, URL checks and access stop classification.

This package contains no SQLite imports, no database path handling, and no code
that writes the Rust control-plane run database.
"""

from __future__ import annotations

from typing import Any, Mapping
from urllib.parse import urlsplit

CONTRACT_VERSION = "opensilk.phase2.contract/v1"
PLAN_SCHEMA = "opensilk.phase2.plan/v1"
PROTOCOL_VERSION = 1
ADAPTER_VERSION = 1
SCHEMA_VERSION = 2

DEFAULT_REQUESTED_CONCURRENCY = 8
MIN_REQUESTED_CONCURRENCY = 1
MAX_REQUESTED_CONCURRENCY = 16
DEFAULT_SITE_IN_FLIGHT = 1
DEFAULT_SITE_INTERVAL_MS = 1000
MAX_INTERVAL_MS = 86_400_000

MAX_MESSAGE_BYTES = 262_144
MAX_ROWS_PER_ITEM = 500
MAX_BODY_PREVIEW_CHARS = 2048
MAX_PLAN_ITEMS = 2000
MAX_PLAN_BYTES = 1_048_576
MAX_URL_CHARS = 2048
RPC_TIMEOUT_MS = 20_000
POLL_WAIT_MAX_MS = 75

SAFE_FAILURE_HEADERS = ("content-type", "retry-after", "server", "x-demo-page")
ALLOWED_CONTROL_ACTIONS = {"pause", "stop", "disk_error", "site_blocked", "protocol_error"}


class ContractError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def validate_loopback_url(raw: Any) -> str:
    """Validate ordinary HTTP GET-shaped literal 127.0.0.1 URL; return site_key."""
    if not isinstance(raw, str) or not raw:
        raise ContractError("invalid_url", "url must be a non-empty string")
    if len(raw) > MAX_URL_CHARS:
        raise ContractError("invalid_url", "url exceeds 2048 characters")
    if raw != raw.strip() or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise ContractError("invalid_url", "url must not contain whitespace or control characters")
    if "#" in raw:
        raise ContractError("invalid_url", "url fragments are not allowed")
    if "\\" in raw or "@" in raw:
        raise ContractError("invalid_url", "url userinfo and backslashes are not allowed")
    prefix = "http://127.0.0.1"
    if not raw.startswith(prefix):
        raise ContractError("invalid_url", "Phase 2 allows only literal http://127.0.0.1 target URLs")
    remainder = raw[len(prefix):]
    if remainder and remainder[0] not in ":/?":
        raise ContractError("invalid_url", "Phase 2 allows only literal 127.0.0.1 targets")
    try:
        parts = urlsplit(raw)
        port = parts.port
    except ValueError as exc:
        raise ContractError("invalid_url", f"invalid url: {exc}") from exc
    if parts.scheme != "http":
        raise ContractError("invalid_url", "only ordinary http:// URLs are allowed")
    if parts.hostname != "127.0.0.1":
        raise ContractError("invalid_url", "Phase 2 allows only literal 127.0.0.1 targets")
    if parts.username is not None or parts.password is not None:
        raise ContractError("invalid_url", "url credentials are not allowed")
    if parts.fragment:
        raise ContractError("invalid_url", "url fragments are not allowed")
    effective_port = 80 if port is None else port
    if not 1 <= effective_port <= 65535:
        raise ContractError("invalid_url", "url port must be between 1 and 65535")
    return f"http://127.0.0.1:{effective_port}"


def validate_site_key(site_key: Any) -> str:
    if not isinstance(site_key, str):
        raise ContractError("invalid_site_key", "site_key must be a string")
    canonical = validate_loopback_url(site_key)
    if canonical != site_key:
        raise ContractError("invalid_site_key", "site_key must be a canonical loopback origin")
    parts = urlsplit(site_key)
    if parts.path or parts.query:
        raise ContractError("invalid_site_key", "site_key must not include path or query")
    return site_key


def classify_access_control(http_status: int, has_retry_after: bool) -> str | None:
    mapping = {
        401: "http_401",
        403: "http_403",
        407: "http_407",
        429: "http_429",
        451: "http_451",
    }
    if http_status in mapping:
        return mapping[http_status]
    if http_status == 503 and has_retry_after:
        return "http_503_retry_after"
    return None


def _validate_quota_limit(value: Any, name: str) -> int:
    if not _is_int(value) or not MIN_REQUESTED_CONCURRENCY <= value <= MAX_REQUESTED_CONCURRENCY:
        raise ContractError("invalid_policy", f"{name} must be between 1 and 16")
    return value


def _validate_interval(value: Any, name: str) -> int:
    if not _is_int(value) or not 0 <= value <= MAX_INTERVAL_MS:
        raise ContractError("invalid_policy", f"{name} is out of range")
    return value


def resolve_policy(data: Mapping[str, Any]) -> dict[str, Any]:
    """Pure mirror of the Rust policy resolver used by shared contract vectors."""
    requested = _validate_quota_limit(data.get("requested_concurrency"), "requested_concurrency")
    auth = data.get("site_authorization")
    if auth is not None:
        if not isinstance(auth, dict):
            raise ContractError("invalid_policy", "site_authorization must be an object")
        validate_site_key(auth.get("site_key"))
        _validate_quota_limit(auth.get("max_in_flight"), "site_authorization.max_in_flight")
        _validate_interval(auth.get("min_interval_ms"), "site_authorization.min_interval_ms")
        if not isinstance(auth.get("explicit_authorized"), bool) or not isinstance(
            auth.get("owned_local_demo"), bool
        ):
            raise ContractError("invalid_policy", "authorization flags must be boolean")
    cross = data.get("cross_task_quota")
    if cross is not None:
        if not isinstance(cross, dict):
            raise ContractError("invalid_policy", "cross_task_quota must be an object")
        _validate_quota_limit(cross.get("max_in_flight"), "cross_task_quota.max_in_flight")
        _validate_interval(cross.get("min_interval_ms"), "cross_task_quota.min_interval_ms")
    accel = data.get("acceleration")
    if accel is not None:
        if not isinstance(accel, dict):
            raise ContractError("invalid_policy", "acceleration must be an object")
        if accel.get("source") != "static_phase2":
            raise ContractError("invalid_policy", "acceleration source must be static_phase2")
        if not isinstance(accel.get("enabled"), bool):
            raise ContractError("invalid_policy", "acceleration.enabled must be boolean")
        _validate_quota_limit(accel.get("max_in_flight"), "acceleration.max_in_flight")
        _validate_interval(accel.get("min_interval_ms"), "acceleration.min_interval_ms")

    acceleration_active = bool(accel is not None and accel.get("enabled"))
    if acceleration_active:
        if auth is None or not auth.get("explicit_authorized") or not auth.get("owned_local_demo"):
            raise ContractError(
                "acceleration_not_authorized",
                "static_phase2 acceleration requires explicit_authorized and owned_local_demo",
            )
        site_limit = min(int(auth["max_in_flight"]), int(accel["max_in_flight"]))
        site_interval = int(accel["min_interval_ms"])
        explicit_quota = True
    elif auth is not None and auth.get("explicit_authorized"):
        site_limit = int(auth["max_in_flight"])
        site_interval = int(auth["min_interval_ms"])
        explicit_quota = True
    else:
        site_limit = DEFAULT_SITE_IN_FLIGHT
        site_interval = DEFAULT_SITE_INTERVAL_MS
        explicit_quota = False

    cross_applied = cross is not None
    if cross is not None:
        site_limit = min(site_limit, int(cross["max_in_flight"]))
        site_interval = max(site_interval, int(cross["min_interval_ms"]))
    return {
        "in_flight_limit": max(1, min(requested, site_limit)),
        "min_interval_ms": site_interval,
        "explicit_quota": explicit_quota,
        "acceleration_active": acceleration_active,
        "site_limit_before_requested": site_limit,
        "cross_task_applied": cross_applied,
    }