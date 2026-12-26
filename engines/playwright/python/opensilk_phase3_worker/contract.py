"""Pure Phase 3 standard-Playwright worker helpers.

No SQLite imports, no database path handling, and no control-plane writes live
in this package. The worker receives only bounded JSON-lines protocol messages.
"""

from __future__ import annotations

import json
import re
from typing import Any, Mapping
from urllib.parse import urlsplit

CONTRACT_VERSION = "opensilk.phase3.contract/v1"
PROTOCOL_VERSION = 1
ADAPTER_VERSION = 1
SCHEMA_VERSION = 1
MAX_MESSAGE_BYTES = 262_144
MAX_ROWS_PER_ITEM = 500
MAX_BODY_PREVIEW_CHARS = 2048
MAX_URL_CHARS = 2048
MAX_REQUEST_ID_CHARS = 128
RPC_TIMEOUT_MS = 20_000
POLL_WAIT_MAX_MS = 75
MAX_BROWSER_CONTEXTS = 3
DEFAULT_BROWSER_CONTEXTS = 3
FEATURE_FLAG_NAME = "opensilk.phase3.enabled"
FEATURE_FLAG_DEFAULT = False

SAFE_FAILURE_HEADERS = ("content-type", "retry-after", "server", "x-demo-page")
ALLOWED_CONTROL_ACTIONS = {
    "pause",
    "stop",
    "disk_error",
    "site_blocked",
    "protocol_error",
}
ALLOWED_RESOURCE_TYPES = {
    "document",
    "stylesheet",
    "script",
    "image",
    "font",
    "xhr",
    "fetch",
    "media",
    "manifest",
    "texttrack",
    "eventsource",
    "other",
}
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


class ContractError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def printable(text: Any, limit: int, fallback: str = "") -> str:
    cleaned = "".join(
        " " if (ord(ch) < 32 or ord(ch) == 127) else ch for ch in str(text)
    ).strip()
    cleaned = cleaned[:limit]
    return cleaned or fallback


def is_valid_request_id(value: Any) -> bool:
    return isinstance(value, str) and bool(_REQUEST_ID_RE.fullmatch(value))


def validate_loopback_url(raw: Any) -> str:
    """Validate ordinary HTTP GET-shaped literal 127.0.0.1 URL; return site_key."""
    if not isinstance(raw, str) or not raw:
        raise ContractError("invalid_url", "url must be a non-empty string")
    if len(raw) > MAX_URL_CHARS:
        raise ContractError("invalid_url", "url exceeds 2048 characters")
    if raw != raw.strip() or any(
        ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in raw
    ):
        raise ContractError("invalid_url", "url must not contain whitespace or control characters")
    if "#" in raw:
        raise ContractError("invalid_url", "url fragments are not allowed")
    if "\\" in raw or "@" in raw:
        raise ContractError("invalid_url", "url userinfo and backslashes are not allowed")
    prefix = "http://127.0.0.1"
    if not raw.startswith(prefix):
        raise ContractError("invalid_url", "only literal http://127.0.0.1 targets are allowed")
    remainder = raw[len(prefix) :]
    if remainder and remainder[0] not in ":/?":
        raise ContractError("invalid_url", "only literal 127.0.0.1 targets are allowed")
    try:
        parts = urlsplit(raw)
        port = parts.port
    except ValueError as exc:
        raise ContractError("invalid_url", f"invalid url: {exc}") from exc
    if parts.scheme != "http":
        raise ContractError("invalid_url", "only ordinary http:// URLs are allowed")
    if parts.hostname != "127.0.0.1":
        raise ContractError("invalid_url", "only literal 127.0.0.1 targets are allowed")
    if parts.username is not None or parts.password is not None:
        raise ContractError("invalid_url", "url credentials are not allowed")
    if parts.fragment:
        raise ContractError("invalid_url", "url fragments are not allowed")
    effective_port = 80 if port is None else port
    if not 1 <= effective_port <= 65535:
        raise ContractError("invalid_url", "url port must be between 1 and 65535")
    return f"http://127.0.0.1:{effective_port}"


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


def normalized_headers(headers: Any) -> dict[str, str]:
    result: dict[str, str] = {}
    try:
        items = headers.items()
    except Exception:
        return result
    for key, value in items:
        name = key.decode("latin1") if isinstance(key, bytes) else str(key)
        name = name.lower()
        if isinstance(value, (list, tuple)):
            text = ",".join(
                part.decode("latin1") if isinstance(part, bytes) else str(part)
                for part in value
            )
        elif isinstance(value, bytes):
            text = value.decode("latin1")
        else:
            text = str(value)
        result[name] = text
    return result


def safe_headers(headers: Mapping[str, str]) -> dict[str, str]:
    safe: dict[str, str] = {}
    for key in sorted(headers):
        lowered = key.lower()
        if lowered in SAFE_FAILURE_HEADERS:
            safe[lowered] = printable(headers[key], 256)
    return safe


def parse_page_rows(body_text: str) -> list[dict[str, Any]]:
    try:
        document = json.loads(body_text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid JSON: {exc}") from exc
    if not isinstance(document, dict) or not isinstance(document.get("items"), list):
        raise ValueError("expected JSON object with an items list")
    if len(document["items"]) > MAX_ROWS_PER_ITEM:
        raise ValueError("items exceed 500 rows")
    rows: list[dict[str, Any]] = []
    for order, item in enumerate(document["items"]):
        if not isinstance(item, dict):
            raise ValueError(f"items[{order}] must be an object")
        external_id = item.get("id")
        name = item.get("name")
        business_key = item.get("business_key")
        if not isinstance(external_id, str) or not external_id:
            raise ValueError(f"items[{order}].id must be a non-empty string")
        if not isinstance(name, str):
            raise ValueError(f"items[{order}].name must be a string")
        if business_key is not None and (
            not isinstance(business_key, str) or not business_key
        ):
            raise ValueError(f"items[{order}].business_key must be null or non-empty string")
        rows.append(
            {
                "page_order": order,
                "row_index": order,
                "business_key": business_key,
                "external_id": external_id,
                "name": name,
                "payload": item,
            }
        )
    return rows