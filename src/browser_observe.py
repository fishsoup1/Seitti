# -*- coding: utf-8 -*-
"""Browser observation toolbelt for OpenSilk Playwright engines.

Adapts two bounded observation primitives from Scrapling (BSD-3-Clause, v0.5.4):
1. ``NetworkRecorder`` — keeps a bounded request/response history for a browser
   context with stable request ids, cursor-based search, and saved text bodies.
2. ARIA snapshots — Playwright ``aria_snapshot(mode="ai", depth=..., boxes=...)``
   plus ancestor-preserving search over the resulting indented snapshot text.

Only Playwright-backed Python drivers import this module; every Rust runner that
materializes ``playwright_driver.py`` must also materialize ``browser_observe.py``.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Pattern

MAX_BODY_BYTES = 1024 * 1024
MAX_TOTAL_BODY_BYTES = 20 * 1024 * 1024
MAX_REQUESTS = 1000

_SENSITIVE_HEADER_NAMES = frozenset({
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "x-csrf-token",
    "x-xsrf-token",
})
_SENSITIVE_HEADER_PARTS = ("token", "secret", "password", "passwd", "api-key", "apikey", "session")
_SENSITIVE_QUERY_RE = re.compile(
    r"(?i)([?&](?:token|access_token|refresh_token|api_key|apikey|key|sign|signature|auth|password|passwd|session|sid|cookie)=)[^&#\s]*"
)
_BEARER_RE = re.compile(r"(?i)(authorization\s*[:=]\s*bearer\s+)[^\s\"'<>]+")
_SECRET_ASSIGN_RE = re.compile(
    r"(?i)\b(cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|password|passwd|secret)(\s*[:=]\s*)([^\s\"'&;<>]+)"
)
_CHARSET_RE = re.compile(r"(?i)charset\s*=\s*\"?([a-z0-9._-]+)")
_TEXT_CONTENT_HINTS = (
    "json",
    "text/",
    "xml",
    "javascript",
    "ecmascript",
    "x-www-form-urlencoded",
    "graphql",
)
_TEXT_RESOURCE_TYPES = frozenset({"document", "xhr", "fetch", "eventsource", "websocket", "other"})
_BINARY_RESOURCE_TYPES = frozenset({"image", "media", "font", "stylesheet", "manifest"})


def _redact_header_value(name: str, value: Any) -> str:
    lower = name.strip().lower()
    if lower in _SENSITIVE_HEADER_NAMES or any(part in lower for part in _SENSITIVE_HEADER_PARTS):
        return "[REDACTED]"
    return _SENSITIVE_QUERY_RE.sub(r"\1[REDACTED]", str(value))


def sanitize_headers(headers: dict[str, Any] | None) -> dict[str, str]:
    if not isinstance(headers, dict):
        return {}
    out: dict[str, str] = {}
    for key, value in headers.items():
        name = str(key or "").strip()
        if not name or name.startswith(":"):
            continue
        out[name] = _redact_header_value(name, value)
    return out


def redact_url(url: str) -> str:
    return _SENSITIVE_QUERY_RE.sub(r"\1[REDACTED]", str(url or ""))


def redact_observed_text(raw: str) -> str:
    out = str(raw or "")
    out = _BEARER_RE.sub(r"\1[REDACTED]", out)
    out = _SECRET_ASSIGN_RE.sub(r"\1\2[REDACTED]", out)
    out = _SENSITIVE_QUERY_RE.sub(r"\1[REDACTED]", out)
    return out


def _content_type(headers: dict[str, str]) -> str:
    for key, value in headers.items():
        if key.lower() == "content-type":
            return str(value or "").strip()
    return ""


def _charset_from_content_type(content_type: str) -> str:
    match = _CHARSET_RE.search(content_type or "")
    return match.group(1) if match else "utf-8"


def _decode_bytes(body: bytes | None, encoding: str) -> str:
    if not body:
        return ""
    try:
        return body.decode(encoding or "utf-8", errors="replace")
    except LookupError:
        return body.decode("utf-8", errors="replace")


def _is_text_body(resource_type: str, content_type: str, has_body: bool) -> bool:
    if not has_body or resource_type in _BINARY_RESOURCE_TYPES:
        return False
    ct = (content_type or "").lower()
    if any(hint in ct for hint in _TEXT_CONTENT_HINTS):
        return True
    return not ct and resource_type in _TEXT_RESOURCE_TYPES


@dataclass
class RecordedResponse:
    """One completed browser request/response pair captured by NetworkRecorder."""

    id: int
    url: str
    method: str
    resource_type: str
    status: int
    content_type: str
    request_headers: dict[str, str]
    response_headers: dict[str, str]
    request_body: bytes | None
    body: bytes
    encoding: str = "utf-8"
    body_truncated: bool = False
    body_note: str = ""
    request_headers_partial: bool = False
    response_headers_partial: bool = False
    saved_at: float = 0.0

    @property
    def body_bytes(self) -> int:
        return len(self.body or b"")

    @property
    def text(self) -> str:
        return _decode_bytes(self.body, self.encoding)

    def info(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "url": self.url,
            "method": self.method,
            "resource_type": self.resource_type,
            "status": self.status,
            "content_type": self.content_type,
            "body_bytes": self.body_bytes,
            "body_truncated": self.body_truncated,
        }

    def to_debug_dict(self) -> dict[str, Any]:
        request_text = None
        if self.request_body is not None:
            request_text = redact_observed_text(_decode_bytes(self.request_body, "utf-8"))
        body_text = None
        if self.body:
            body_text = redact_observed_text(_decode_bytes(self.body, self.encoding))
        return {
            "id": self.id,
            "url": redact_url(self.url),
            "method": self.method,
            "resource_type": self.resource_type,
            "status": self.status,
            "content_type": self.content_type,
            "body_bytes": self.body_bytes,
            "body_truncated": self.body_truncated,
            "body_note": self.body_note,
            "request_headers": dict(self.request_headers),
            "response_headers": dict(self.response_headers),
            "request_headers_partial": self.request_headers_partial,
            "response_headers_partial": self.response_headers_partial,
            "request_body": request_text,
            "body": body_text,
            "saved_at": self.saved_at,
        }


class NetworkRecorder:
    """Keep bounded request history and saved text responses for browser contexts.

    Mirrors Scrapling's recorder contract (stable ids, cursor search, 1000 records /
    20 MiB total / 1 MiB per body) while skipping binary resource bodies so image,
    font, and media traffic cannot dominate the memory budget.
    """

    def __init__(
        self,
        enabled: bool = False,
        max_requests: int = MAX_REQUESTS,
        max_body_bytes: int = MAX_BODY_BYTES,
        max_total_body_bytes: int = MAX_TOTAL_BODY_BYTES,
    ):
        if max_requests < 1:
            raise ValueError("max_requests must be greater than zero.")
        if max_body_bytes < 1:
            raise ValueError("max_body_bytes must be greater than zero.")
        if max_total_body_bytes < 1:
            raise ValueError("max_total_body_bytes must be greater than zero.")
        self.enabled = bool(enabled)
        self.max_requests = int(max_requests)
        self.max_body_bytes = int(max_body_bytes)
        self.max_total_body_bytes = int(max_total_body_bytes)
        self.dropped_count = 0
        self.last_id = 0
        self._records: OrderedDict[int, RecordedResponse] = OrderedDict()
        self._contexts: dict[int, tuple[Any, dict[str, Any]]] = {}
        self._body_bytes = 0
        self._generation = 0
        self._lock = threading.RLock()

    def attach(self, context: Any) -> "NetworkRecorder":
        if not self.enabled or context is None:
            return self
        key = id(context)
        with self._lock:
            if key in self._contexts:
                return self
            listeners: dict[str, Any] = {}

            def _on_finished(request: Any) -> None:
                self._capture_request(request, context, listeners)

            def _on_close(*_args: Any) -> None:
                self._detach_context(context)

            listeners["requestfinished"] = _on_finished
            listeners["close"] = _on_close
            self._contexts[key] = (context, listeners)
        try:
            for event, listener in listeners.items():
                context.on(event, listener)
        except Exception:
            self._detach_context(context)
        return self

    def _detach_context(self, context: Any) -> None:
        key = id(context)
        with self._lock:
            entry = self._contexts.pop(key, None)
        if not entry:
            return
        _, listeners = entry
        for event, listener in listeners.items():
            try:
                context.remove_listener(event, listener)
            except Exception:
                pass

    def detach(self, context: Any = None) -> None:
        if context is not None:
            self._detach_context(context)
            return
        with self._lock:
            contexts = [ctx for ctx, _ in self._contexts.values()]
        for ctx in contexts:
            self._detach_context(ctx)

    def _capture_request(self, request: Any, context: Any, listeners: dict[str, Any]) -> None:
        generation = self._generation
        try:
            response = request.response()
        except Exception:
            return
        if response is None:
            return
        try:
            self._store_capture(request, response, generation, context, listeners)
        except Exception:
            pass

    def _store_capture(
        self,
        request: Any,
        response: Any,
        generation: int,
        context: Any,
        listeners: dict[str, Any],
    ) -> None:
        key = id(context)
        with self._lock:
            entry = self._contexts.get(key)
            if generation != self._generation or not entry or entry[1] is not listeners:
                return

        method = str(getattr(request, "method", "") or "").upper()
        resource_type = str(getattr(request, "resource_type", "") or "other")
        url = str(getattr(request, "url", "") or "")
        status = int(getattr(response, "status", 0) or 0)

        response_headers_raw: dict[str, Any] = {}
        headers_partial = False
        try:
            response_headers_raw = dict(response.headers or {})
        except Exception:
            headers_partial = True
        content_type = _content_type(response_headers_raw)
        response_headers = sanitize_headers(response_headers_raw)

        request_headers_raw: dict[str, Any] = {}
        request_headers_partial = False
        try:
            request_headers_raw = dict(getattr(request, "headers", {}) or {})
        except Exception:
            request_headers_partial = True
        try:
            all_headers = request.all_headers()
            if isinstance(all_headers, dict):
                request_headers_raw.update(all_headers)
                request_headers_partial = False
        except Exception:
            if not request_headers_raw:
                request_headers_partial = True
        request_headers = sanitize_headers(request_headers_raw)

        request_body: bytes | None = None
        try:
            post_buffer = getattr(request, "post_data_buffer", None)
            if isinstance(post_buffer, (bytes, bytearray)):
                request_body = bytes(post_buffer)
            else:
                post_text = getattr(request, "post_data", None)
                if post_text:
                    request_body = str(post_text).encode("utf-8", errors="replace")
        except Exception:
            request_body = None

        body = b""
        body_note = ""
        body_truncated = False
        encoding = _charset_from_content_type(content_type)
        reads_text_body = _is_text_body(resource_type, content_type, has_body=True)
        if reads_text_body:
            try:
                raw_body = response.body()
                if isinstance(raw_body, (bytes, bytearray)):
                    body = bytes(raw_body)
                elif isinstance(raw_body, str):
                    body = raw_body.encode("utf-8", errors="replace")
                if len(body) > self.max_body_bytes:
                    body = body[: self.max_body_bytes]
                    body_truncated = True
            except Exception:
                body = b""
                body_note = "Body is unavailable for this response."
        else:
            body_note = "Only text bodies are recorded."

        saved_at = time.time()

        with self._lock:
            entry = self._contexts.get(key)
            if generation != self._generation or not entry or entry[1] is not listeners:
                return
            self.last_id += 1
            record = RecordedResponse(
                id=self.last_id,
                url=url,
                method=method,
                resource_type=resource_type,
                status=status,
                content_type=content_type,
                request_headers=request_headers,
                response_headers=response_headers,
                request_body=request_body,
                body=body,
                encoding=encoding,
                body_truncated=body_truncated,
                body_note=body_note,
                request_headers_partial=request_headers_partial,
                response_headers_partial=headers_partial,
                saved_at=saved_at,
            )
            self._records[record.id] = record
            self._body_bytes += len(body)
            while (
                len(self._records) > self.max_requests
                or self._body_bytes > self.max_total_body_bytes
            ):
                _, evicted = self._records.popitem(last=False)
                self._body_bytes -= len(evicted.body)
                self.dropped_count += 1

    def get(self, request_id: int) -> RecordedResponse | None:
        with self._lock:
            return self._records.get(int(request_id))

    def records(self) -> list[RecordedResponse]:
        with self._lock:
            return list(self._records.values())

    def search(
        self,
        url_pattern: str | Pattern[str] | None = None,
        method: str | None = None,
        resource_type: str | None = None,
        status: int | None = None,
        after_id: int = 0,
        limit: int | None = 100,
        include_static: bool = True,
    ) -> list[RecordedResponse]:
        if (limit is not None and limit < 1) or after_id < 0:
            raise ValueError("limit must be positive or None and after_id must be nonnegative.")
        try:
            pattern = re.compile(url_pattern) if isinstance(url_pattern, str) else url_pattern
        except re.error as error:
            raise ValueError(f"Invalid URL pattern: {error}") from error
        wanted_method = method.upper() if method is not None else None
        found: list[RecordedResponse] = []
        with self._lock:
            items = list(self._records.items())
        for request_id, record in items:
            if (
                request_id <= after_id
                or (pattern is not None and not pattern.search(record.url))
                or (wanted_method is not None and record.method != wanted_method)
                or (resource_type is not None and record.resource_type != resource_type)
                or (status is not None and record.status != status)
                or (
                    not include_static
                    and record.resource_type not in {"xhr", "fetch"}
                    and record.status < 400
                )
            ):
                continue
            found.append(record)
            if limit is not None and len(found) == limit:
                break
        return found

    def clear(self) -> None:
        """Clear history without reusing request ids (ongoing callbacks keep recording)."""
        with self._lock:
            self._records.clear()
            self._body_bytes = 0
            self.dropped_count = 0
            self._generation += 1

    def stats(self) -> dict[str, Any]:
        with self._lock:
            return {
                "enabled": self.enabled,
                "recorded": len(self._records),
                "dropped": self.dropped_count,
                "lastId": self.last_id,
                "bodyBytes": self._body_bytes,
                "maxRequests": self.max_requests,
                "maxBodyBytes": self.max_body_bytes,
                "maxTotalBodyBytes": self.max_total_body_bytes,
            }


def inspect_record(record: RecordedResponse, part: str = "summary") -> dict[str, Any]:
    """Return one record part without browser access (Scrapling NetworkRequestModel shape)."""
    valid_parts = {"summary", "request_headers", "request_body", "response_headers", "response_body"}
    if part not in valid_parts:
        raise ValueError(f"part must be one of {sorted(valid_parts)}")
    result: dict[str, Any] = {"request_id": record.id, "part": part, "data": None, "note": None}
    if part == "summary":
        result["data"] = record.info()
        return result
    if part in ("request_headers", "response_headers"):
        headers_partial = record.request_headers_partial if part == "request_headers" else record.response_headers_partial
        result["data"] = dict(record.request_headers if part == "request_headers" else record.response_headers)
        if headers_partial:
            result["note"] = "Headers are partial; full headers unavailable."
        return result
    body = record.request_body if part == "request_body" else record.body
    if part == "response_body" and record.body_note:
        result["note"] = record.body_note
    elif body is None:
        result["note"] = "Body is absent."
    elif part == "response_body" and not _is_text_body(record.resource_type, record.content_type, True):
        result["note"] = "Only text bodies can be displayed."
    else:
        encoding = "utf-8" if part == "request_body" else record.encoding
        result["data"] = _decode_bytes(body, encoding)
        if part == "response_body" and record.body_truncated:
            result["note"] = f"Body truncated to {len(body)} bytes."
    return result


def capture_aria_snapshot(
    page: Any,
    css_selector: str | None = None,
    depth: int | None = None,
    boxes: bool = False,
    strict: bool = False,
) -> str:
    """Capture Playwright's AI ARIA snapshot for a page or one CSS selector."""
    if depth is not None:
        depth = int(depth)
        if depth < 1:
            raise ValueError("depth must be positive or None.")
    target = page.locator(css_selector) if css_selector else page
    kwargs: dict[str, Any] = {"mode": "ai", "boxes": bool(boxes)}
    if depth is not None:
        kwargs["depth"] = depth
    try:
        return str(target.aria_snapshot(**kwargs) or "")
    except Exception:
        if strict:
            raise
        # Older Playwright builds lack mode/boxes arguments.
        try:
            fallback: dict[str, Any] = {}
            if depth is not None:
                fallback["depth"] = depth
            return str(target.aria_snapshot(**fallback) or "")
        except Exception:
            return ""


def aria_ref_selector(ref: str) -> str:
    """Normalize a snapshot ref (``e12`` or ``aria-ref=e12``) to a Playwright selector."""
    raw = str(ref or "").strip()
    if raw.startswith("aria-ref="):
        raw = raw.split("=", 1)[1].strip()
    if not re.fullmatch(r"e\d+", raw):
        raise ValueError(f"Invalid ARIA snapshot ref: {ref!r}")
    return f"aria-ref={raw}"


def locator_from_aria_ref(page: Any, ref: str) -> Any:
    return page.locator(aria_ref_selector(ref))


def search_aria_snapshot(snapshot: str, pattern: str | Pattern[str]) -> str:
    """Keep matching snapshot lines, three lines of context, and ancestor paths."""
    regex = re.compile(pattern) if isinstance(pattern, str) else pattern
    lines = snapshot.split("\n") if snapshot else []
    matches = [index for index, line in enumerate(lines) if regex.search(line)]
    if not matches:
        return ""
    retained = {
        nearby
        for index in matches
        for nearby in range(max(0, index - 3), min(len(lines), index + 4))
    }
    ancestors: list[tuple[int, int]] = []
    for index, line in enumerate(lines):
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        while ancestors and ancestors[-1][0] >= indent:
            ancestors.pop()
        if index in retained:
            retained.update(parent for _, parent in ancestors)
        ancestors.append((indent, index))
    output: list[str] = []
    previous = -1
    for index in sorted(retained):
        if index > previous + 1:
            output.append("...")
        output.append(lines[index])
        previous = index
    if previous < len(lines) - 1:
        output.append("...")
    return "\n".join(output)


def format_snapshot_for_prompt(snapshot: str, max_chars: int = 3500) -> str:
    if not snapshot or max_chars < 1:
        return ""
    if len(snapshot) <= max_chars:
        return snapshot
    cut = snapshot[:max_chars]
    last_newline = cut.rfind("\n")
    if last_newline > max_chars // 2:
        cut = cut[:last_newline]
    omitted = len(snapshot) - len(cut)
    return f"{cut}\n... (ARIA snapshot truncated, {omitted} chars omitted)"


def format_network_summary(records: Iterable[RecordedResponse], max_chars: int = 1600) -> str:
    """Compact request summary for prompts/logs; only API traffic and errors."""
    lines: list[str] = []
    total = 0
    used = 0
    for record in records:
        total += 1
        if record.resource_type not in {"xhr", "fetch"} and record.status < 400:
            continue
        ct = record.content_type.split(";", 1)[0].strip() or "-"
        line = (
            f"#{record.id} {record.method} {record.status} {record.resource_type} "
            f"{ct} {redact_url(record.url)} ({record.body_bytes}B)"
        )
        if used + len(line) + 1 > max_chars:
            break
        lines.append(line)
        used += len(line) + 1
    if not lines:
        return ""
    skipped = total - len(lines)
    if skipped > 0 and used + 24 <= max_chars:
        lines.append(f"... ({skipped} more requests omitted)")
    return "\n".join(lines)


def _atomic_write_text(path: str, text: str) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_name(f".{target.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        temp.write_text(text, encoding="utf-8")
        os.replace(temp, target)
    finally:
        try:
            if temp.exists():
                temp.unlink()
        except OSError:
            pass


def write_observation_artifacts(
    observation_dir: str,
    recorder: NetworkRecorder | None = None,
    aria_snapshot: str = "",
    meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Persist redacted network records and the ARIA snapshot under observation_dir."""
    if not str(observation_dir or "").strip():
        return {"saved": False, "files": []}
    directory = Path(observation_dir)
    directory.mkdir(parents=True, exist_ok=True)
    stats = recorder.stats() if recorder is not None else {"enabled": False, "recorded": 0}
    records = recorder.records() if recorder is not None else []
    payload = {
        "savedAt": time.time(),
        "stats": stats,
        "meta": meta or {},
        "requests": [record.to_debug_dict() for record in records],
    }
    network_path = directory / "network.json"
    snapshot_path = directory / "aria_snapshot.txt"
    _atomic_write_text(str(network_path), json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
    _atomic_write_text(str(snapshot_path), aria_snapshot or "")
    return {"saved": True, "files": [str(network_path), str(snapshot_path)], "network": stats}