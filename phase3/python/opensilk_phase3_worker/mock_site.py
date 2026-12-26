"""Controlled 127.0.0.1-only mock site for Phase 3 ordinary-browser acceptance.

No third-party host is ever contacted. The site serves the same deterministic
101-page catalog as Phase 2 (JSON at /page/{n}) plus HTML pages with metered
same-origin CSS/JS/image resources at /browser/page/{n}?assets=N and explicit
boundary fixtures.
"""

from __future__ import annotations

import json
import random
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit

FIXED_ENDPOINT_COUNT = 101
DEFAULT_SHUFFLE_SEED = 20261222
SHARED_NAME = "同名商品"
MAX_ASSETS_PER_PAGE = 10


def catalog_page_items(page: int) -> list[dict[str, Any]]:
    row0: dict[str, Any] = {
        "id": f"id-{page:03d}-a",
        "name": SHARED_NAME if page % 7 == 0 else f"商品-{page:03d}-A",
        "business_key": f"BK-{page:03d}",
    }
    row1: dict[str, Any] = {
        "id": f"id-{page:03d}-b",
        "name": SHARED_NAME if page % 5 == 0 else f"商品-{page:03d}-B",
    }
    if page % 10 != 0:
        row1["business_key"] = f"BK-{((page + 1) % 10):03d}"
    return [row0, row1]


def build_catalog(count: int = FIXED_ENDPOINT_COUNT) -> dict[int, list[dict[str, Any]]]:
    return {page: catalog_page_items(page) for page in range(count)}


def shuffled_page_order(
    count: int = FIXED_ENDPOINT_COUNT, seed: int = DEFAULT_SHUFFLE_SEED
) -> list[int]:
    order = list(range(count))
    random.Random(seed).shuffle(order)
    return order


def expected_output_rows(
    catalog: dict[int, list[dict[str, Any]]],
    page_order: list[int],
    start_input_index: int = 0,
) -> list[dict[str, Any]]:
    seen_keys: set[str] = set()
    rows: list[dict[str, Any]] = []
    for offset, page in enumerate(page_order):
        input_index = start_input_index + offset
        for row_index, item in enumerate(catalog[page]):
            key = item.get("business_key")
            if key is not None:
                if key in seen_keys:
                    continue
                seen_keys.add(key)
            rows.append(
                {
                    "item_id": f"item-{input_index:04d}",
                    "input_index": input_index,
                    "page_order": row_index,
                    "row_index": row_index,
                    "business_key": key,
                    "external_id": item["id"],
                    "name": item["name"],
                    "payload": item,
                }
            )
    return rows


def browser_page_html(page: int, items: list[dict[str, Any]], assets: int) -> str:
    data = json.dumps(
        {"page": page, "items": items}, ensure_ascii=False, separators=(",", ":")
    )
    head_parts: list[str] = ['<meta charset="utf-8">', '<link rel="icon" href="data:,">']
    body_parts: list[str] = [
        f'<div id="app" data-page="{page}">phase3-browser-page-{page}</div>',
        f'<script id="phase-data" type="application/json">{data}</script>',
    ]
    for index in range(assets):
        if index == 0:
            head_parts.append(
                f'<link rel="stylesheet" href="/asset/{page}/style.css?i={index}">'
            )
        elif index == 1:
            body_parts.append(
                f'<script src="/asset/{page}/script.js?i={index}"></script>'
            )
        else:
            body_parts.append(
                f'<img src="/asset/{page}/image-{index}.svg?i={index}" alt="">'
            )
    return (
        "<!doctype html><html><head><title>phase3-page-"
        + str(page)
        + "</title>"
        + "".join(head_parts)
        + "</head><body>"
        + "".join(body_parts)
        + "</body></html>"
    )


class _MockHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler: type[BaseHTTPRequestHandler],
        site: "MockSite",
    ) -> None:
        super().__init__(server_address, handler)
        self.site = site

    def handle_error(self, request: Any, client_address: Any) -> None:
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, BrokenPipeError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)


class _MockHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, _format: str, *_args: object) -> None:
        return

    def do_GET(self) -> None:  # noqa: N802 - HTTP method name
        site: MockSite = self.server.site  # type: ignore[attr-defined]
        site._handle_get(self)

    def do_POST(self) -> None:  # noqa: N802
        site: MockSite = self.server.site  # type: ignore[attr-defined]
        site._record_post(self.path)
        self.send_response(405)
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()


class MockSite:
    def __init__(self, count: int = FIXED_ENDPOINT_COUNT) -> None:
        self.catalog = build_catalog(count)
        self.count = count
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._delay_ms: float = 0.0
        self._asset_delay_ms: float = 0.0
        self._path_delay_ms: dict[str, float] = {}
        self._blocked: dict[str, int] = {}
        self._redirects: dict[str, str] = {}
        self._trap_origin: str = "http://127.0.0.1:9"
        self._requests: list[dict[str, Any]] = []
        self._active = 0
        self._max_active = 0
        self._active_docs = 0
        self._max_active_docs = 0
        self._total = 0
        self._post_count = 0
        self._post_paths: list[str] = []
        self._httpd = _MockHTTPServer(("127.0.0.1", 0), _MockHandler, self)
        self.port = int(self._httpd.server_address[1])
        self.origin = f"http://127.0.0.1:{self.port}"
        self._thread: threading.Thread | None = None
        self._stopped = False

    def start(self) -> "MockSite":
        if self._thread is None:
            self._thread = threading.Thread(
                target=self._httpd.serve_forever,
                kwargs={"poll_interval": 0.05},
                name="phase3-mock-site",
                daemon=True,
            )
            self._thread.start()
        return self

    def stop(self) -> None:
        if self._stopped:
            return
        self._stopped = True
        try:
            self._httpd.shutdown()
            self._httpd.server_close()
        except Exception:
            pass
        if self._thread is not None:
            self._thread.join(timeout=2.0)

    def configure(
        self,
        *,
        delay_ms: float | None = None,
        asset_delay_ms: float | None = None,
        path_delays_ms: dict[str, float] | None = None,
        blocked: dict[str, int] | None = None,
        redirects: dict[str, str] | None = None,
        trap_origin: str | None = None,
    ) -> None:
        with self._lock:
            if delay_ms is not None:
                self._delay_ms = float(delay_ms)
            if asset_delay_ms is not None:
                self._asset_delay_ms = float(asset_delay_ms)
            if path_delays_ms is not None:
                self._path_delay_ms = {str(key): float(value) for key, value in path_delays_ms.items()}
            if blocked is not None:
                self._blocked = {str(key): int(value) for key, value in blocked.items()}
            if redirects is not None:
                self._redirects = {str(key): str(value) for key, value in redirects.items()}
            if trap_origin is not None:
                self._trap_origin = str(trap_origin)

    def reset_telemetry(self) -> None:
        with self._lock:
            self._requests.clear()
            self._active = 0
            self._max_active = 0
            self._active_docs = 0
            self._max_active_docs = 0
            self._total = 0
            self._post_count = 0
            self._post_paths.clear()

    def page_url(self, page: int) -> str:
        return f"{self.origin}/page/{page}"

    def browser_url(self, page: int, assets: int = 2) -> str:
        return f"{self.origin}/browser/page/{page}?assets={max(0, min(MAX_ASSETS_PER_PAGE, assets))}"

    def fixture_url(self, name: str) -> str:
        return f"{self.origin}/fixture/{name}"

    def _fixture_html(self, page: int, body_extra: str) -> str:
        items = self.catalog.get(page, [])
        data = json.dumps(
            {"page": page, "items": items}, ensure_ascii=False, separators=(",", ":")
        )
        return (
            '<!doctype html><html><head><meta charset="utf-8">'
            '<link rel="icon" href="data:,"><title>phase3-fixture</title></head>'
            f'<body><div id="app">fixture</div>{body_extra}'
            f'<script id="phase-data" type="application/json">{data}</script>'
            "</body></html>"
        )

    def _record_post(self, full_path: str) -> None:
        path = urlsplit(full_path).path
        with self._lock:
            self._post_count += 1
            self._post_paths.append(path)
            self._requests.append(
                {
                    "method": "POST",
                    "path": path,
                    "full_path": full_path,
                    "proxy_url": full_path,
                    "page": None,
                    "kind": "post",
                    "status": 405,
                    "start_ns": time.monotonic_ns(),
                    "end_ns": time.monotonic_ns(),
                    "active_at_start": self._active,
                }
            )

    @staticmethod
    def _send_bytes(
        handler: BaseHTTPRequestHandler,
        status: int,
        body: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        handler.send_response(status)
        handler.send_header("Content-Type", content_type)
        handler.send_header("Content-Length", str(len(body)))
        handler.send_header("Cache-Control", "no-store")
        handler.send_header("Connection", "close")
        for key, value in (extra_headers or {}).items():
            handler.send_header(key, value)
        handler.end_headers()
        if body:
            try:
                handler.wfile.write(body)
                handler.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass

    def _handle_get(self, handler: BaseHTTPRequestHandler) -> None:
        parsed = urlsplit(handler.path)
        path = parsed.path
        query = parse_qs(parsed.query)
        page: int | None = None
        kind = "fixture"
        if path.startswith("/browser/page/"):
            kind = "page"
            try:
                page = int(path[len("/browser/page/") :])
            except ValueError:
                page = None
        elif path.startswith("/page/"):
            kind = "page"
            try:
                page = int(path[len("/page/") :])
            except ValueError:
                page = None
        elif path.startswith("/asset/"):
            kind = "asset"
        elif path.startswith("/fixture/"):
            kind = "fixture"

        start_ns = time.monotonic_ns()
        with self._lock:
            self._active += 1
            self._total += 1
            self._max_active = max(self._max_active, self._active)
            active_at_start = self._active
            is_doc = kind == "page"
            if is_doc:
                self._active_docs += 1
                self._max_active_docs = max(self._max_active_docs, self._active_docs)
            record = {
                "method": "GET",
                "path": path,
                "full_path": handler.path,
                "proxy_url": f"http://127.0.0.1:{self.port}{handler.path}",
                "page": page,
                "kind": kind,
                "status": None,
                "start_ns": start_ns,
                "end_ns": None,
                "active_at_start": active_at_start,
            }
            self._requests.append(record)
            self._cond.notify_all()
            delay_ms = self._path_delay_ms.get(path, self._delay_ms)
            if kind == "asset":
                delay_ms = max(delay_ms, self._asset_delay_ms)
            blocked_status = self._blocked.get(path)
            redirect_location = self._redirects.get(path)
            trap_origin = self._trap_origin

        status = 500
        try:
            if delay_ms > 0:
                time.sleep(delay_ms / 1000.0)
            if blocked_status is not None:
                status = blocked_status
                if status == 429:
                    body = json.dumps(
                        {"error": "rate_limited", "page": page}, ensure_ascii=False
                    ).encode("utf-8")
                    self._send_bytes(
                        handler,
                        status,
                        body,
                        "application/json; charset=utf-8",
                        {"Retry-After": "60"},
                    )
                elif status == 403:
                    self._send_bytes(
                        handler,
                        status,
                        b"forbidden by mock site",
                        "text/plain; charset=utf-8",
                    )
                else:
                    self._send_bytes(
                        handler,
                        status,
                        f"blocked status {status}".encode("utf-8"),
                        "text/plain; charset=utf-8",
                    )
                return
            if path == "/fixture/redirect":
                target = redirect_location or self._redirects.get("/fixture/redirect", "/browser/page/0")
                status = 302
                self._send_bytes(
                    handler,
                    status,
                    b"",
                    "text/plain; charset=utf-8",
                    {"Location": target},
                )
                return
            if redirect_location is not None:
                status = 302
                self._send_bytes(
                    handler,
                    status,
                    b"",
                    "text/plain; charset=utf-8",
                    {"Location": redirect_location},
                )
                return
            if path == "/fixture/external":
                status = 200
                body = self._fixture_html(
                    page or 0,
                    f'<img src="{trap_origin}/trap-external.png" alt="">'
                    f'<img src="http://localhost:{self.port}/fixture/external" alt="">',
                ).encode("utf-8")
                self._send_bytes(handler, status, body, "text/html; charset=utf-8")
                return
            if path == "/fixture/non-get":
                status = 200
                body = self._fixture_html(
                    page or 0,
                    "<script>fetch('/asset/post-target', {method:'POST', body:'x'}).catch(()=>{});</script>",
                ).encode("utf-8")
                self._send_bytes(handler, status, body, "text/html; charset=utf-8")
                return
            if path == "/fixture/popup":
                status = 200
                body = self._fixture_html(
                    page or 0,
                    "<script>window.open('/browser/page/0','_blank');"
                    "window.open('about:blank','_blank');</script>",
                ).encode("utf-8")
                self._send_bytes(handler, status, body, "text/html; charset=utf-8")
                return
            if path == "/fixture/download":
                status = 200
                body = self._fixture_html(
                    page or 0,
                    '<a id="dl" href="/asset/download.bin" download>download</a>'
                    '<img src="/asset/download.bin" alt="" style="display:none">'
                    "<script>document.getElementById('dl').click();</script>",
                ).encode("utf-8")
                self._send_bytes(handler, status, body, "text/html; charset=utf-8")
                return
            if path == "/fixture/429":
                status = 429
                body = b'{"error":"rate_limited","scope":"fixture"}'
                self._send_bytes(
                    handler,
                    status,
                    body,
                    "application/json; charset=utf-8",
                    {"Retry-After": "60"},
                )
                return
            if path == "/fixture/403":
                status = 403
                self._send_bytes(handler, status, b"forbidden fixture", "text/plain; charset=utf-8")
                return
            if path == "/fixture/slow":
                status = 200
                body = self._fixture_html(
                    page or 0, '<div id="slow">slow</div><img src="/asset/slow/loader.svg" alt="">'
                ).encode("utf-8")
                self._send_bytes(handler, status, body, "text/html; charset=utf-8")
                return
            if kind == "page" and page is not None and page in self.catalog:
                if path.startswith("/browser/page/"):
                    raw_assets = query.get("assets", ["2"])[0]
                    try:
                        assets = max(0, min(MAX_ASSETS_PER_PAGE, int(raw_assets)))
                    except ValueError:
                        assets = 2
                    html = browser_page_html(page, self.catalog[page], assets)
                    status = 200
                    self._send_bytes(
                        handler,
                        status,
                        html.encode("utf-8"),
                        "text/html; charset=utf-8",
                        {"X-Demo-Page": str(page)},
                    )
                else:
                    payload = json.dumps(
                        {"page": page, "items": self.catalog[page]},
                        ensure_ascii=False,
                        separators=(",", ":"),
                    ).encode("utf-8")
                    status = 200
                    self._send_bytes(
                        handler,
                        status,
                        payload,
                        "application/json; charset=utf-8",
                        {"X-Demo-Page": str(page)},
                    )
                return
            if kind == "asset":
                status = 200
                if path.endswith(".css"):
                    self._send_bytes(
                        handler,
                        status,
                        b"body{background:#fff;color:#111}",
                        "text/css; charset=utf-8",
                    )
                elif path.endswith(".js"):
                    self._send_bytes(
                        handler,
                        status,
                        b"window.__phase3_asset_loaded=true;",
                        "application/javascript; charset=utf-8",
                    )
                elif path.endswith(".svg"):
                    self._send_bytes(
                        handler,
                        status,
                        b'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>',
                        "image/svg+xml",
                    )
                elif path.endswith(".bin"):
                    self._send_bytes(
                        handler,
                        status,
                        b"phase3-download-fixture",
                        "application/octet-stream",
                        {"Content-Disposition": 'attachment; filename="phase3-download.bin"'},
                    )
                else:
                    self._send_bytes(
                        handler, status, b"asset", "application/octet-stream"
                    )
                return
            status = 404
            self._send_bytes(
                handler,
                status,
                b'{"error":"not_found"}',
                "application/json; charset=utf-8",
            )
        finally:
            end_ns = time.monotonic_ns()
            with self._lock:
                record["status"] = status
                record["end_ns"] = end_ns
                self._active -= 1
                if kind == "page":
                    self._active_docs -= 1
                self._cond.notify_all()

    def wait_for(self, predicate: Callable[[dict[str, Any]], bool], timeout: float = 5.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        with self._cond:
            while True:
                snapshot = {
                    "active": self._active,
                    "max_active": self._max_active,
                    "active_docs": self._active_docs,
                    "max_active_docs": self._max_active_docs,
                    "total": self._total,
                    "post_count": self._post_count,
                }
                if predicate(snapshot):
                    return snapshot
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise AssertionError(f"mock site condition not met; last={snapshot}")
                self._cond.wait(min(0.05, remaining))

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "active": self._active,
                "max_active": self._max_active,
                "active_docs": self._active_docs,
                "max_active_docs": self._max_active_docs,
                "total": self._total,
                "post_count": self._post_count,
                "post_paths": list(self._post_paths),
                "requests": [{**record} for record in self._requests],
            }