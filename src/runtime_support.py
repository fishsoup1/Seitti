# -*- coding: utf-8 -*-
"""Pure shared runtime primitives for OpenSilk Scrapy and Playwright engines.

Adapted from Scrapling's engine semantics (BSD-3-Clause, v0.5.4):
AutoThrottle, Retry-After / block detection, and queue-level checkpoints.
Kept free of Scrapy and Playwright imports so either engine can load it.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
import time
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

BLOCK_BACKOFF_FACTOR = 2.0
_BLOCK_BODY_MARKERS = (
    b"just a moment...",
    b"attention required! | cloudflare",
    b"cf-chl-",
    b"challenge-platform",
    b"cf-turnstile",
)
_BLOCK_STATUSES = {401, 403, 407, 429, 444}


def _text(value) -> str:
    if isinstance(value, bytes):
        return value.decode("latin-1", "ignore")
    return str(value)


def parse_retry_after(headers) -> float | None:
    """Return the delay in seconds requested by Retry-After, or None."""
    raw = ""
    try:
        for key in headers.keys():
            if _text(key).lower() == "retry-after":
                values = headers.getlist(key) if hasattr(headers, "getlist") else [headers.get(key)]
                raw = _text(values[-1]).strip() if values else ""
                break
    except Exception:
        raw = ""
    if not raw:
        return None
    try:
        return max(float(raw), 0.0)
    except (TypeError, ValueError):
        pass
    try:
        retry_at = parsedate_to_datetime(raw)
        if retry_at.tzinfo is None:
            retry_at = retry_at.replace(tzinfo=timezone.utc)
        return max((retry_at - datetime.now(timezone.utc)).total_seconds(), 0.0)
    except (TypeError, ValueError, IndexError):
        return None


def response_is_blocked(status, content_type: str, body: bytes | bytearray | None) -> bool:
    status = int(status or 0)
    if status in _BLOCK_STATUSES or status >= 500:
        return True
    ctype = str(content_type or "").lower()
    if "html" not in ctype and "text" not in ctype:
        return False
    sample = bytes(body or b"")[:65536].lower()
    return any(marker in sample for marker in _BLOCK_BODY_MARKERS)


class AutoThrottle:
    """Per-domain adaptive delay driven by response latency and block signals."""

    def __init__(
        self,
        start_delay: float = 0.25,
        max_delay: float = 30.0,
        target_concurrency: float = 1.0,
        block_backoff: bool = True,
    ):
        if target_concurrency <= 0:
            raise ValueError("target_concurrency must be higher than 0")
        self.start_delay = max(0.0, float(start_delay))
        self.max_delay = max(self.start_delay, float(max_delay))
        self.target_concurrency = float(target_concurrency)
        self.block_backoff = bool(block_backoff)
        self.delays: dict[str, float] = {}

    def delay_for(self, domain: str, floor: float = 0.0) -> float:
        key = domain or "default"
        if key not in self.delays:
            self.delays[key] = min(max(float(floor), self.start_delay), self.max_delay)
        return self.delays[key]

    def record(
        self,
        domain: str,
        latency: float,
        ok: bool,
        floor: float = 0.0,
        retry_after: float | None = None,
    ) -> float:
        key = domain or "default"
        floor = max(0.0, float(floor))
        latency = max(0.0, float(latency or 0.0))
        current_delay = self.delay_for(key, floor)
        target_delay = latency / self.target_concurrency
        new_delay = max((current_delay + target_delay) / 2.0, target_delay)
        if not ok:
            penalty = current_delay
            if self.block_backoff:
                penalty = retry_after if retry_after is not None else current_delay * BLOCK_BACKOFF_FACTOR
            new_delay = max(new_delay, penalty, current_delay)
        new_delay = min(max(new_delay, floor), self.max_delay)
        self.delays[key] = new_delay
        return new_delay

    def reset(self) -> None:
        self.delays.clear()


class QueueCheckpoint:
    """Atomic on-disk checkpoint holding pending requests and dedup state."""

    FILE_NAME = "checkpoint.json"

    def __init__(self, directory: str | Path | None, interval: float = 300.0):
        self.dir = Path(directory) if directory and str(directory).strip() else None
        self.interval = max(0.0, float(interval or 0.0))
        self.last_saved = time.time()

    @property
    def enabled(self) -> bool:
        return self.dir is not None

    @property
    def path(self) -> Path | None:
        return (self.dir / self.FILE_NAME) if self.dir else None

    def exists(self) -> bool:
        return bool(self.path and self.path.is_file())

    def should_save(self) -> bool:
        return bool(self.dir and self.interval > 0 and (time.time() - self.last_saved) >= self.interval)

    def save(self, data: dict) -> bool:
        if not self.dir or not self.path:
            return False
        tmp = self.path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
            tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self.path)
            self.last_saved = time.time()
            return True
        except Exception:
            try:
                tmp.unlink(missing_ok=True)
            except Exception:
                pass
            return False

    def load(self) -> dict | None:
        if not self.path or not self.path.is_file():
            return None
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else None
        except Exception:
            return None

    def cleanup(self) -> None:
        if self.path and self.path.is_file():
            try:
                self.path.unlink()
            except Exception:
                pass


class ResponseStore:
    """Generic disk record/replay store keyed by method + URL + request body."""

    CACHE_SAFE_HEADERS_SKIP = frozenset({
        "content-encoding",
        "content-length",
        "transfer-encoding",
        "connection",
        "keep-alive",
    })

    def __init__(self, directory: str | Path):
        self.dir = Path(directory)
        self._write_lock = threading.Lock()

    def fingerprint(self, method: str, url: str, body: bytes | bytearray | None = None) -> str:
        h = hashlib.sha256()
        h.update(str(method or "GET").upper().encode("utf-8"))
        h.update(b" ")
        h.update(str(url).encode("utf-8", "ignore"))
        raw_body = bytes(body or b"")
        if raw_body:
            h.update(b"\n")
            h.update(raw_body)
        return h.hexdigest()

    def _path(self, fingerprint: str) -> Path:
        return self.dir / f"{fingerprint}.json"

    def load(self, method: str, url: str, body: bytes | bytearray | None = None) -> dict | None:
        path = self._path(self.fingerprint(method, url, body))
        if not path.is_file():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            content = base64.b64decode(data.get("content") or "")
            headers: list[tuple[str, str]] = []
            for item in data.get("headers") or []:
                if isinstance(item, (list, tuple)) and len(item) >= 2:
                    headers.append((str(item[0]), str(item[1])))
            return {
                "url": str(data.get("url") or url),
                "status": int(data.get("status") or 200),
                "headers": headers,
                "body": content,
                "encoding": data.get("encoding") or None,
                "savedAt": float(data.get("savedAt") or 0.0),
            }
        except Exception:
            return None

    def save(
        self,
        method: str,
        url: str,
        body: bytes | bytearray | None,
        status: int,
        headers: dict | list,
        response_body: bytes | bytearray | None,
        encoding: str | None = None,
    ) -> bool:
        status = int(status or 0)
        raw_response = bytes(response_body or b"")
        if status < 200 or status >= 300 or not raw_response:
            return False
        header_pairs: list[list[str]] = []
        if isinstance(headers, dict):
            entries = headers.items()
        else:
            entries = headers or []
        for item in entries:
            if not isinstance(item, (list, tuple)) or len(item) < 2:
                continue
            key, value = _text(item[0]), _text(item[1])
            if key.lower() in self.CACHE_SAFE_HEADERS_SKIP:
                continue
            header_pairs.append([key, value])
        fingerprint = self.fingerprint(method, url, body)
        payload = {
            "version": 1,
            "fingerprint": fingerprint,
            "url": str(url),
            "status": status,
            "headers": header_pairs,
            "content": base64.b64encode(raw_response).decode("ascii"),
            "encoding": encoding or None,
            "method": str(method or "GET").upper(),
            "savedAt": time.time(),
        }
        target = self._path(fingerprint)
        tmp = target.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
        with self._write_lock:
            try:
                self.dir.mkdir(parents=True, exist_ok=True)
                tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
                os.replace(tmp, target)
                return True
            except Exception:
                try:
                    tmp.unlink(missing_ok=True)
                except Exception:
                    pass
                return False