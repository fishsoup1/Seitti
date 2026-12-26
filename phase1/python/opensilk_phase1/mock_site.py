"""127.0.0.1-only mock site and deterministic 101-page fixture for Phase 1."""

from __future__ import annotations

import json
import random
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable
from urllib.parse import urlsplit

FIXED_ENDPOINT_COUNT = 101
DEFAULT_SHUFFLE_SEED = 20261222
SHARED_NAME = "同名商品"


def catalog_page_items(page: int) -> list[dict[str, Any]]:
    """Return two deterministic rows for a page.

    - row 0 always carries explicit business_key BK-{page:03d};
    - row 1 carries a key that duplicates another page's row-0 key except on
      every tenth page, where the key is omitted (work-unit idempotency only);
    - several rows share the same display name but have distinct ids.
    """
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
    catalog: dict[int, list[dict[str, Any]]], page_order: list[int]
) -> list[dict[str, Any]]:
    """Independent oracle for deterministic first-by-input-order dedupe."""
    seen_keys: set[str] = set()
    rows: list[dict[str, Any]] = []
    for input_index, page in enumerate(page_order):
        for order, item in enumerate(catalog[page]):
            key = item.get("business_key")
            if key is not None:
                if key in seen_keys:
                    continue
                seen_keys.add(key)
            rows.append(
                {
                    "item_id": f"item-{page:03d}",
                    "input_index": input_index,
                    "page_order": order,
                    "row_index": order,
                    "business_key": key,
                    "external_id": item["id"],
                    "name": item["name"],
                    "payload": item,
                }
            )
    return rows


class _MockHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], handler: type[BaseHTTPRequestHandler], site: "MockSite"):
        super().__init__(server_address, handler)
        self.site = site


class _MockHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, _format: str, *_args: object) -> None:
        return

    def do_GET(self) -> None:  # noqa: N802 - HTTP method name
        site: MockSite = self.server.site  # type: ignore[attr-defined]
        path = urlsplit(self.path).path
        page: int | None = None
        if path.startswith("/page/"):
            try:
                page = int(path[len("/page/") :])
            except ValueError:
                page = None
        site._handle_get(self, path, page)

    def do_POST(self) -> None:  # noqa: N802
        self.send_response(405)
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()


class MockSite:
    """Local demo server; never binds or contacts anything except 127.0.0.1."""

    def __init__(self, count: int = FIXED_ENDPOINT_COUNT) -> None:
        self.catalog = build_catalog(count)
        self.count = count
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._delay_ms: float = 0.0
        self._path_delay_ms: dict[str, float] = {}
        self._blocked: dict[str, int | str] = {}
        self._requests: list[dict[str, Any]] = []
        self._active = 0
        self._max_active = 0
        self._total = 0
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
                name="phase1-mock-site",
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
        finally:
            if self._thread is not None:
                self._thread.join(timeout=5.0)
                self._thread = None

    def __enter__(self) -> "MockSite":
        return self.start()

    def __exit__(self, *_exc: object) -> None:
        self.stop()

    def page_url(self, page: int) -> str:
        return f"{self.origin}/page/{page}"

    def page_path(self, page: int) -> str:
        return f"/page/{page}"

    def configure(
        self,
        *,
        delay_ms: float | None = None,
        path_delays_ms: dict[str, float] | None = None,
        blocked: dict[str, int | str] | None = None,
        reset_telemetry: bool = False,
    ) -> None:
        with self._cond:
            if delay_ms is not None:
                self._delay_ms = float(delay_ms)
            if path_delays_ms is not None:
                self._path_delay_ms = {str(k): float(v) for k, v in path_delays_ms.items()}
            if blocked is not None:
                self._blocked = dict(blocked)
            if reset_telemetry:
                self._requests.clear()
                self._active = 0
                self._max_active = 0
                self._total = 0
            self._cond.notify_all()

    def reset_telemetry(self) -> None:
        with self._cond:
            self._requests.clear()
            self._active = 0
            self._max_active = 0
            self._total = 0
            self._cond.notify_all()

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "active": self._active,
                "max_active": self._max_active,
                "total": self._total,
                "requests": [dict(row) for row in self._requests],
            }

    def request_paths(self) -> list[str]:
        return [str(row["path"]) for row in self.snapshot()["requests"]]

    def wait_for(
        self,
        predicate: Callable[[dict[str, Any]], bool],
        *,
        timeout: float = 10.0,
    ) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        with self._cond:
            while not predicate(
                {
                    "active": self._active,
                    "max_active": self._max_active,
                    "total": self._total,
                    "requests": [dict(row) for row in self._requests],
                }
            ):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("timed out waiting for mock site condition")
                self._cond.wait(timeout=remaining)
            return {
                "active": self._active,
                "max_active": self._max_active,
                "total": self._total,
                "requests": [dict(row) for row in self._requests],
            }

    def _handle_get(self, handler: _MockHandler, path: str, page: int | None) -> None:
        with self._lock:
            self._active += 1
            self._max_active = max(self._max_active, self._active)
            self._total += 1
            request_index = len(self._requests)
            start_ns = time.monotonic_ns()
            record: dict[str, Any] = {
                "index": request_index,
                "path": path,
                "page": page,
                "start_ns": start_ns,
                "end_ns": None,
                "status": None,
                "active_at_start": self._active,
            }
            self._requests.append(record)
            delay_ms = self._path_delay_ms.get(path, self._delay_ms)
            blocked = self._blocked.get(path)
            self._cond.notify_all()

        if delay_ms > 0:
            time.sleep(delay_ms / 1000.0)

        status = 200
        headers: dict[str, str] = {}
        body: bytes
        if blocked is not None:
            if blocked == "challenge":
                status = 200
                headers["Content-Type"] = "text/html; charset=utf-8"
                body = b"<html><title>Just a moment...</title></html>"
            elif blocked == "deny":
                status = 403
                headers["Content-Type"] = "text/plain; charset=utf-8"
                body = b"access denied for local mock"
            else:
                status = int(blocked)
                headers["Content-Type"] = "application/json"
                if status == 429:
                    headers["Retry-After"] = "60"
                body = json.dumps({"error": f"mock_status_{status}"}).encode("utf-8")
        elif page is not None and page in self.catalog:
            headers["Content-Type"] = "application/json; charset=utf-8"
            headers["X-Demo-Page"] = str(page)
            body = json.dumps(
                {"page": page, "items": self.catalog[page]},
                ensure_ascii=False,
                separators=(",", ":"),
            ).encode("utf-8")
        else:
            status = 404
            headers["Content-Type"] = "application/json"
            body = json.dumps({"error": "not_found", "path": path}).encode("utf-8")

        try:
            handler.send_response(status)
            for key, value in headers.items():
                handler.send_header(key, value)
            handler.send_header("Content-Length", str(len(body)))
            handler.send_header("Connection", "close")
            handler.end_headers()
            try:
                handler.wfile.write(body)
                handler.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
        finally:
            with self._cond:
                self._active -= 1
                record["end_ns"] = time.monotonic_ns()
                record["status"] = status
                self._cond.notify_all()