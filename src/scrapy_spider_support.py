# -*- coding: utf-8 -*-
"""Static spider support: AutoThrottle, response cache and queue checkpoint.

Distilled from Scrapling's spider engine semantics (BSD-3-Clause) and adapted to
OpenSilk's Scrapy live driver, which runs one job per process with local JSON
artifacts rather than an in-process asyncio scheduler.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

from scrapy import signals
from scrapy.exceptions import NotConfigured
from scrapy.http import HtmlResponse, Response, TextResponse

from runtime_support import (
    BLOCK_BACKOFF_FACTOR,
    AutoThrottle,
    QueueCheckpoint,
    parse_retry_after,
    response_is_blocked,
)

_RUNTIME_REGISTRY: dict[str, dict] = {}


def register_runtime(bag: dict) -> str:
    """Register process-local runtime objects; Scrapy settings deepcopy plain values only."""
    key = str(id(bag))
    _RUNTIME_REGISTRY[key] = bag
    return key


def get_runtime(key: str | None) -> dict:
    if not key:
        return {}
    return _RUNTIME_REGISTRY.get(str(key), {})


def _text(value) -> str:
    if isinstance(value, bytes):
        return value.decode("latin-1", "ignore")
    return str(value)


def is_blocked_response(response) -> bool:
    status = int(getattr(response, "status", 0) or 0)
    ctype = ""
    try:
        ctype = _text(response.headers.get(b"Content-Type") or response.headers.get("Content-Type") or "").lower()
    except Exception:
        ctype = ""
    try:
        sample = bytes(response.body[:65536])
    except Exception:
        sample = b""
    return response_is_blocked(status, ctype, sample)


class OpenSilkAutoThrottleExtension:
    """Scrapy extension: writes adaptive delay back to each downloader slot."""

    def __init__(self, crawler):
        self.crawler = crawler
        self.runtime = get_runtime(crawler.settings.get("OPENSILK_RUNTIME_KEY"))
        self.throttle: AutoThrottle | None = self.runtime.get("throttle")
        if self.throttle is None:
            raise NotConfigured("AutoThrottle disabled")
        self.floor = max(0.0, float(crawler.settings.getfloat("DOWNLOAD_DELAY") or 0.0))
        self.debug = bool(crawler.settings.getbool("OPENSILK_THROTTLE_DEBUG"))
        crawler.signals.connect(self._spider_opened, signal=signals.spider_opened)
        crawler.signals.connect(self._response_downloaded, signal=signals.response_downloaded)

    @classmethod
    def from_crawler(cls, crawler):
        return cls(crawler)

    def _spider_opened(self, spider):
        try:
            self.crawler.engine.downloader._delay = min(
                max(self.floor, self.throttle.start_delay), self.throttle.max_delay
            )
        except Exception:
            pass

    def _response_downloaded(self, response, request, spider):
        key = request.meta.get("download_slot")
        downloader = getattr(getattr(self.crawler, "engine", None), "downloader", None)
        slots = getattr(downloader, "slots", None) or {}
        slot = slots.get(key) if key else None
        if slot is None:
            return
        latency = float(request.meta.get("download_latency") or 0.0)
        domain = (urlsplit(request.url).netloc or "default").lower()
        ok = not is_blocked_response(response)
        retry_after = None if ok else parse_retry_after(response.headers)
        old = float(getattr(slot, "delay", 0.0) or 0.0)
        new = self.throttle.record(domain, latency, ok, self.floor, retry_after)
        slot.delay = new
        stats = self.runtime.get("stats")
        if isinstance(stats, dict):
            stats["autoThrottleAdjustments"] = int(stats.get("autoThrottleAdjustments") or 0) + 1
            if not ok:
                stats["autoThrottleBlocks"] = int(stats.get("autoThrottleBlocks") or 0) + 1
            stats["autoThrottleDelays"] = {k: round(v, 3) for k, v in self.throttle.delays.items()}
        if self.debug and spider is not None:
            spider.logger.debug(
                "AutoThrottle %s latency=%.2fs ok=%s delay %.2fs -> %.2fs",
                domain,
                latency,
                ok,
                old,
                new,
            )


class ResponseCache:
    """Disk cache of HTTP responses for development-style record/replay runs."""

    def __init__(self, directory: str | Path):
        self.dir = Path(directory)
        self._write_lock = threading.Lock()

    def fingerprint(self, request) -> str:
        method = str(getattr(request, "method", "GET") or "GET").upper()
        body = bytes(getattr(request, "body", b"") or b"")
        h = hashlib.sha256()
        h.update(method.encode("utf-8"))
        h.update(b" ")
        h.update(str(request.url).encode("utf-8", "ignore"))
        if body:
            h.update(b"\n")
            h.update(body)
        return h.hexdigest()

    def _path(self, fingerprint: str) -> Path:
        return self.dir / f"{fingerprint}.json"

    def load(self, request) -> dict | None:
        path = self._path(self.fingerprint(request))
        if not path.is_file():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            body = base64.b64decode(data.get("content") or "")
            raw_headers = data.get("headers") or []
            headers: list[tuple[str, str]] = []
            for item in raw_headers:
                if isinstance(item, (list, tuple)) and len(item) >= 2:
                    headers.append((str(item[0]), str(item[1])))
            return {
                "url": str(data.get("url") or request.url),
                "status": int(data.get("status") or 200),
                "headers": headers,
                "body": body,
                "encoding": data.get("encoding") or None,
                "savedAt": float(data.get("savedAt") or 0.0),
            }
        except Exception:
            return None

    def save(self, request, response) -> bool:
        status = int(getattr(response, "status", 0) or 0)
        body = bytes(getattr(response, "body", b"") or b"")
        if status < 200 or status >= 300 or not body:
            return False
        headers: list[list[str]] = []
        try:
            for key in response.headers.keys():
                k = _text(key)
                values = response.headers.getlist(key)
                for value in values:
                    headers.append([k, _text(value)])
        except Exception:
            headers = []
        payload = {
            "version": 1,
            "fingerprint": self.fingerprint(request),
            "url": str(getattr(response, "url", "") or request.url),
            "status": status,
            "headers": headers,
            "content": base64.b64encode(body).decode("ascii"),
            "encoding": getattr(response, "encoding", None),
            "method": str(getattr(request, "method", "GET") or "GET").upper(),
            "savedAt": time.time(),
        }
        with self._write_lock:
            try:
                self.dir.mkdir(parents=True, exist_ok=True)
                target = self._path(payload["fingerprint"])
                tmp = target.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
                tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
                os.replace(tmp, target)
                return True
            except Exception:
                try:
                    tmp.unlink(missing_ok=True)
                except Exception:
                    pass
                return False


def _cached_response(request, cached: dict) -> Response:
    headers = cached.get("headers") or []
    ctype = ""
    for k, v in headers:
        if str(k).lower() == "content-type":
            ctype = str(v).lower()
            break
    kwargs = {
        "url": cached.get("url") or request.url,
        "status": int(cached.get("status") or 200),
        "headers": headers,
        "body": cached.get("body") or b"",
        "request": request,
    }
    if "html" in ctype:
        cls = HtmlResponse
    elif any(t in ctype for t in ("text/", "json", "xml", "javascript")):
        cls = TextResponse
    else:
        cls = Response
    encoding = cached.get("encoding")
    if cls is not Response and encoding:
        kwargs["encoding"] = encoding
    return cls(**kwargs)


class OpenSilkResponseCacheMiddleware:
    """Scrapy downloader middleware implementing dev-mode cache hit / record."""

    def __init__(self, crawler):
        self.runtime = get_runtime(crawler.settings.get("OPENSILK_RUNTIME_KEY"))
        self.cache: ResponseCache | None = self.runtime.get("cache")
        if self.cache is None:
            raise NotConfigured("response cache disabled")

    @classmethod
    def from_crawler(cls, crawler):
        return cls(crawler)

    def _bump(self, key: str, delta: int = 1):
        stats = self.runtime.get("stats")
        if isinstance(stats, dict):
            stats[key] = int(stats.get(key) or 0) + delta

    def process_request(self, request, spider):
        cached = self.cache.load(request)
        if cached is None:
            return None
        request.meta["opensilk_cache_hit"] = True
        self._bump("cacheHits")
        return _cached_response(request, cached)

    def process_response(self, request, response, spider):
        if request.meta.get("opensilk_cache_hit"):
            return response
        self._bump("cacheMisses")
        if self.cache.save(request, response):
            self._bump("cacheWrites")
        return response