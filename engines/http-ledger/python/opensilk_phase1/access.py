"""Ordinary HTTP access-control response classification.

This module has no bypass logic. A detected limit, denial, or challenge blocks
new dispatches for the site and preserves the response for human handling.
"""

from __future__ import annotations

from typing import Mapping

BLOCK_STATUS_REASONS = {
    401: "http_401",
    403: "http_403",
    407: "http_407",
    429: "http_429",
    451: "http_451",
}

CHALLENGE_BODY_MARKERS = (
    "<title>just a moment...</title>",
    "cf-challenge",
    "challenge-platform",
    "verify you are human",
    "captcha-delivery",
    "attention required! | cloudflare",
)


def _header(headers: Mapping[str, object], name: str) -> str:
    for key, value in headers.items():
        if str(key).lower() == name:
            if isinstance(value, (list, tuple)):
                return ",".join(str(part) for part in value).lower()
            return str(value).lower()
    return ""


def classify_access_control(
    status: int,
    body: str,
    headers: Mapping[str, object] | None = None,
) -> str | None:
    """Return a stable block reason, or None for an ordinary response."""
    headers = headers or {}
    if status == 429:
        return "http_429"
    if status in BLOCK_STATUS_REASONS:
        return BLOCK_STATUS_REASONS[status]

    lowered_body = (body or "").lower()
    cf_mitigated = _header(headers, "cf-mitigated")
    if status == 503 and ("retry-after" in {str(k).lower() for k in headers} or cf_mitigated):
        return "http_503_retry_or_challenge"
    if "challenge" in cf_mitigated:
        return "challenge"
    if any(marker in lowered_body for marker in CHALLENGE_BODY_MARKERS):
        return "challenge"
    return None