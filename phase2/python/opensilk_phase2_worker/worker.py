"""Pure ordinary-HTTP Scrapy worker for OpenSilk Phase 2.

The worker never opens SQLite and never receives a database path. It validates
incoming work URLs defensively, performs one ordinary HTTP GET per work lease,
and exchanges bounded JSON-lines messages with the Rust control plane.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import queue
import re
import sys
import threading
from typing import Any, Mapping

from .contract import (
    ALLOWED_CONTROL_ACTIONS,
    MAX_BODY_PREVIEW_CHARS,
    MAX_MESSAGE_BYTES,
    MAX_ROWS_PER_ITEM,
    PROTOCOL_VERSION,
    RPC_TIMEOUT_MS,
    SAFE_FAILURE_HEADERS,
    ContractError,
    classify_access_control,
    validate_loopback_url,
)

USER_AGENT = "OpenSilkPhase2/1.0 (+local-http-get)"
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_ALLOWED_CONTROLS = ALLOWED_CONTROL_ACTIONS
_ALLOWED_FAULTS = {None, "before_commit", "after_commit_before_ack", "duplicate_commit_after_ack"}


class ProtocolError(Exception):
    pass


class ProtocolClosed(Exception):
    pass


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _printable(text: Any, limit: int, fallback: str = "") -> str:
    cleaned = "".join(
        " " if (ord(ch) < 32 or ord(ch) == 127) else ch for ch in str(text)
    ).strip()
    cleaned = cleaned[:limit]
    return cleaned or fallback


def _exact_keys(obj: Any, expected: set[str], where: str) -> None:
    if not isinstance(obj, dict):
        raise ProtocolError(f"{where} must be an object")
    keys = set(obj)
    if keys != expected:
        extra = sorted(keys - expected)
        missing = sorted(expected - keys)
        raise ProtocolError(f"{where} keys mismatch: extra={extra} missing={missing}")


class ProtocolClient:
    def __init__(self, max_bytes: int = MAX_MESSAGE_BYTES) -> None:
        self.max_bytes = max_bytes
        self.run_id = ""
        self.worker_id = ""
        self._next_seq = 0
        self._write_lock = threading.Lock()
        self._wait_lock = threading.Lock()
        self._waiters: dict[int, queue.Queue[dict[str, Any]]] = {}
        self._reader: threading.Thread | None = None
        self.control: dict[str, Any] | None = None
        self.control_event = threading.Event()
        self.fatal_error: str | None = None
        self.closed = False

    @staticmethod
    def read_hello() -> dict[str, Any]:
        raw = sys.stdin.buffer.readline(MAX_MESSAGE_BYTES + 1)
        if not raw:
            raise ProtocolClosed("hello message missing")
        if len(raw) > MAX_MESSAGE_BYTES:
            raise ProtocolError("hello message exceeds 256 KiB")
        if not raw.endswith(b"\n"):
            raise ProtocolError("unterminated hello message")
        try:
            obj = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise ProtocolError(f"invalid hello JSON: {exc}") from exc
        _exact_keys(
            obj,
            {
                "protocol_version",
                "type",
                "run_id",
                "seq",
                "worker_id",
                "plan_hash",
                "flow_version",
                "requested_concurrency",
                "max_message_bytes",
                "poll_after_ms",
            },
            "hello",
        )
        if (
            obj["protocol_version"] != PROTOCOL_VERSION
            or obj["type"] != "hello"
            or not isinstance(obj["run_id"], str)
            or not obj["run_id"]
            or obj["seq"] != 0
            or not isinstance(obj["worker_id"], str)
            or not obj["worker_id"]
            or not isinstance(obj["plan_hash"], str)
            or not _HEX64_RE.fullmatch(obj["plan_hash"])
            or not isinstance(obj["flow_version"], str)
            or not obj["flow_version"]
            or not _is_int(obj["requested_concurrency"])
            or not 1 <= obj["requested_concurrency"] <= 16
            or obj["max_message_bytes"] != MAX_MESSAGE_BYTES
            or not _is_int(obj["poll_after_ms"])
            or not 1 <= obj["poll_after_ms"] <= 1000
        ):
            raise ProtocolError("invalid hello message values")
        return obj

    def bind_and_send_ready(self, hello: Mapping[str, Any]) -> None:
        self.run_id = str(hello["run_id"])
        self.worker_id = str(hello["worker_id"])
        self._next_seq = 0
        self._write_direct(
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ready",
                "run_id": self.run_id,
                "worker_id": self.worker_id,
                "seq": 0,
                "crawler_count": 1,
            }
        )
        self._reader = threading.Thread(
            target=self._read_loop, name="phase2-protocol-reader", daemon=False
        )
        self._reader.start()

    def _write_direct(self, message: Mapping[str, Any]) -> None:
        try:
            data = (
                json.dumps(message, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
                + b"\n"
            )
        except Exception as exc:
            raise ProtocolError(f"cannot serialize worker message: {exc}") from exc
        if len(data) > self.max_bytes:
            raise ProtocolError("outbound worker message exceeds 256 KiB")
        with self._write_lock:
            if self.closed:
                raise ProtocolClosed("worker protocol is closed")
            try:
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
            except OSError as exc:
                raise ProtocolClosed(f"worker stdout closed: {exc}") from exc

    def start_reader(self) -> None:
        if self._reader is None:
            self._reader = threading.Thread(
                target=self._read_loop, name="phase2-protocol-reader", daemon=False
            )
            self._reader.start()

    def _resolve_waiter(self, seq: Any, payload: dict[str, Any]) -> bool:
        if not _is_int(seq):
            return False
        with self._wait_lock:
            waiter = self._waiters.pop(seq, None)
        if waiter is None:
            return False
        try:
            waiter.put_nowait(payload)
        except queue.Full:
            pass
        return True

    def _fail_all(self, reason: str) -> None:
        with self._wait_lock:
            if self.fatal_error is None:
                self.fatal_error = reason
            self.closed = True
            for waiter in list(self._waiters.values()):
                try:
                    waiter.put_nowait({"type": "__closed__", "reason": reason})
                except queue.Full:
                    pass
            self._waiters.clear()
        self.control_event.set()

    def _read_loop(self) -> None:
        try:
            while True:
                raw = sys.stdin.buffer.readline(self.max_bytes + 1)
                if not raw:
                    self._fail_all("control plane closed stdin")
                    return
                if len(raw) > self.max_bytes:
                    self._fail_all("incoming message exceeds 256 KiB")
                    return
                if not raw.endswith(b"\n"):
                    self._fail_all("unterminated incoming message")
                    return
                try:
                    msg = json.loads(raw.decode("utf-8"))
                except Exception as exc:
                    self._fail_all(f"invalid incoming JSON: {exc}")
                    return
                if not isinstance(msg, dict):
                    self._fail_all("incoming message must be an object")
                    return
                kind = msg.get("type")
                if kind == "control":
                    try:
                        _exact_keys(
                            msg,
                            {"protocol_version", "type", "run_id", "seq", "action", "reason"},
                            "control",
                        )
                        if (
                            msg["protocol_version"] != PROTOCOL_VERSION
                            or msg["run_id"] != self.run_id
                            or not _is_int(msg["seq"])
                            or msg["action"] not in _ALLOWED_CONTROLS
                            or not isinstance(msg["reason"], str)
                        ):
                            raise ProtocolError("invalid control values")
                    except ProtocolError as exc:
                        self._fail_all(str(exc))
                        return
                    with self._wait_lock:
                        self.control = msg
                    self.control_event.set()
                    self._resolve_waiter(msg["seq"], msg)
                    continue
                if kind in ("work", "wait", "commit_ack"):
                    if (
                        msg.get("protocol_version") != PROTOCOL_VERSION
                        or msg.get("run_id") != self.run_id
                    ):
                        self._fail_all(f"invalid {kind} common fields")
                        return
                    if not self._resolve_waiter(msg.get("seq"), msg):
                        self._fail_all(f"unexpected {kind} seq")
                        return
                    continue
                self._fail_all(f"unknown control-plane message type: {kind}")
                return
        except Exception as exc:  # pragma: no cover - defensive thread boundary
            self._fail_all(f"protocol reader failed: {exc}")

    def _next_message(self, kind: str, extra: Mapping[str, Any]) -> dict[str, Any]:
        with self._wait_lock:
            if self.closed or self.fatal_error is not None:
                raise ProtocolClosed(self.fatal_error or "protocol closed")
            self._next_seq += 1
            seq = self._next_seq
        message = {
            "protocol_version": PROTOCOL_VERSION,
            "type": kind,
            "run_id": self.run_id,
            "worker_id": self.worker_id,
            "seq": seq,
        }
        message.update(extra)
        return message

    def request(self, kind: str, extra: Mapping[str, Any]) -> dict[str, Any]:
        message = self._next_message(kind, extra)
        seq = int(message["seq"])
        waiter: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=1)
        with self._wait_lock:
            if self.closed or self.fatal_error is not None:
                raise ProtocolClosed(self.fatal_error or "protocol closed")
            self._waiters[seq] = waiter
        try:
            self._write_direct(message)
        except Exception:
            with self._wait_lock:
                self._waiters.pop(seq, None)
            raise
        try:
            response = waiter.get(timeout=RPC_TIMEOUT_MS / 1000.0)
        except queue.Empty as exc:
            with self._wait_lock:
                self._waiters.pop(seq, None)
            self._fail_all("RPC timeout waiting for control plane")
            raise ProtocolClosed("RPC timeout") from exc
        if response.get("type") == "__closed__":
            raise ProtocolClosed(str(response.get("reason", "protocol closed")))
        if response.get("seq") != seq:
            raise ProtocolError("response seq mismatch")
        return response

    def send_commit_no_wait(self, extra: Mapping[str, Any]) -> None:
        message = self._next_message("commit", extra)
        self._write_direct(message)

    def send_final_no_wait(self, kind: str, extra: Mapping[str, Any]) -> None:
        message = self._next_message(kind, extra)
        self._write_direct(message)


def _validate_work_message(msg: Mapping[str, Any], run_id: str) -> dict[str, Any]:
    _exact_keys(msg, {"protocol_version", "type", "run_id", "seq", "work_item"}, "work")
    if (
        msg["type"] != "work"
        or msg["run_id"] != run_id
        or msg["protocol_version"] != PROTOCOL_VERSION
    ):
        raise ProtocolError("invalid work header")
    work = msg["work_item"]
    _exact_keys(
        work,
        {
            "run_id",
            "item_id",
            "input_index",
            "url",
            "site_key",
            "attempt_id",
            "attempt_no",
            "claimed_at_ms",
            "policy",
        },
        "work_item",
    )
    if (
        work["run_id"] != run_id
        or not isinstance(work["item_id"], str)
        or not work["item_id"]
        or not _is_int(work["input_index"])
        or work["input_index"] < 0
        or not isinstance(work["site_key"], str)
        or not isinstance(work["attempt_id"], str)
        or not work["attempt_id"]
        or not _is_int(work["attempt_no"])
        or work["attempt_no"] < 1
        or not _is_int(work["claimed_at_ms"])
    ):
        raise ProtocolError("invalid work item values")
    try:
        site_key = validate_loopback_url(work["url"])
    except ContractError as exc:
        raise ProtocolError(f"control plane supplied unsafe work URL: {exc}") from exc
    if site_key != work["site_key"]:
        raise ProtocolError("work item site_key does not match URL origin")
    policy = work["policy"]
    _exact_keys(
        policy, {"in_flight_limit", "min_interval_ms", "acceleration_active"}, "work.policy"
    )
    if (
        not _is_int(policy["in_flight_limit"])
        or not 1 <= policy["in_flight_limit"] <= 16
        or not _is_int(policy["min_interval_ms"])
        or policy["min_interval_ms"] < 0
        or not isinstance(policy["acceleration_active"], bool)
    ):
        raise ProtocolError("invalid work policy")
    return work


def _validate_wait_message(msg: Mapping[str, Any], run_id: str) -> int:
    _exact_keys(msg, {"protocol_version", "type", "run_id", "seq", "reason", "wait_ms"}, "wait")
    if (
        msg["type"] != "wait"
        or msg["run_id"] != run_id
        or msg["protocol_version"] != PROTOCOL_VERSION
        or not isinstance(msg["reason"], str)
        or not _is_int(msg["wait_ms"])
        or not 1 <= msg["wait_ms"] <= 1000
    ):
        raise ProtocolError("invalid wait message")
    return int(msg["wait_ms"])


def _normalized_headers(headers: Any) -> dict[str, str]:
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


def _safe_headers(headers: Mapping[str, str]) -> dict[str, str]:
    safe: dict[str, str] = {}
    for key in sorted(headers):
        lowered = key.lower()
        if lowered in SAFE_FAILURE_HEADERS:
            safe[lowered] = _printable(headers[key], 256)
    return safe


def _parse_page_rows(body_text: str) -> list[dict[str, Any]]:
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


def build_scrapy_settings(requested_concurrency: int) -> dict[str, Any]:
    if not 1 <= int(requested_concurrency) <= 16:
        raise ValueError("requested_concurrency must be 1..16")
    return {
        "BOT_NAME": "opensilk_phase2",
        "TWISTED_REACTOR": "twisted.internet.asyncioreactor.AsyncioSelectorReactor",
        "LOG_ENABLED": False,
        "LOG_LEVEL": "CRITICAL",
        "TELNETCONSOLE_ENABLED": False,
        "MEMUSAGE_ENABLED": False,
        "LOG_INSTALL_ROOT_HANDLER": False,
        "ROBOTSTXT_OBEY": False,
        "COOKIES_ENABLED": False,
        "REDIRECT_ENABLED": False,
        "RETRY_ENABLED": False,
        "AUTOTHROTTLE_ENABLED": False,
        "RANDOMIZE_DOWNLOAD_DELAY": False,
        "CONCURRENT_REQUESTS": int(requested_concurrency),
        "CONCURRENT_REQUESTS_PER_DOMAIN": int(requested_concurrency),
        "DOWNLOAD_DELAY": 0.0,
        "DOWNLOAD_TIMEOUT": 8,
        "DOWNLOAD_MAXSIZE": 1_000_000,
        "HTTPERROR_ALLOW_ALL": True,
        "REQUEST_FINGERPRINTER_IMPLEMENTATION": "2.7",
        "DOWNLOADER_MIDDLEWARES": {
            "scrapy.downloadermiddlewares.httpproxy.HttpProxyMiddleware": None,
            "scrapy.downloadermiddlewares.cookies.CookiesMiddleware": None,
            "scrapy.downloadermiddlewares.retry.RetryMiddleware": None,
            "scrapy.downloadermiddlewares.redirect.MetaRefreshMiddleware": None,
            "scrapy.downloadermiddlewares.redirect.RedirectMiddleware": None,
            "scrapy.downloadermiddlewares.defaultheaders.DefaultHeadersMiddleware": None,
            "scrapy.downloadermiddlewares.useragent.UserAgentMiddleware": None,
        },
        "EXTENSIONS": {
            "scrapy.extensions.telnet.TelnetConsole": None,
        },
    }


class WorkerContext:
    def __init__(
        self,
        client: ProtocolClient,
        hello: Mapping[str, Any],
        *,
        fault: str | None = None,
    ) -> None:
        self.client = client
        self.run_id = str(hello["run_id"])
        self.requested_concurrency = int(hello["requested_concurrency"])
        self.fault = fault
        self.fault_used = False
        self.inflight = 0
        self.stop_reason: str | None = None
        self.protocol_error: str | None = None
        self.committed = 0
        self.failed = 0
        self.blocked = 0
        self.duplicate_rejected = 0

    def work_claimed(self) -> None:
        self.inflight += 1

    def work_finished(self) -> None:
        self.inflight = max(0, self.inflight - 1)

    def observe_control(self, msg: Mapping[str, Any]) -> None:
        action = msg.get("action")
        reason = str(msg.get("reason", ""))
        if action == "pause":
            self.stop_reason = "paused"
        elif action == "disk_error":
            self.stop_reason = "disk_error"
        elif action == "protocol_error":
            self.stop_reason = "protocol_error"
        elif action == "site_blocked":
            self.stop_reason = "site_blocked"
        elif action == "stop":
            self.stop_reason = reason if reason in ("cancelled", "site_blocked", "no_pending") else "cancelled"
        else:
            self.protocol_error = f"unknown control action: {action}"
            self.stop_reason = "protocol_error"

    def should_stop(self) -> bool:
        if self.stop_reason is not None:
            return True
        if self.client.control is not None:
            self.observe_control(self.client.control)
            return True
        if self.client.fatal_error is not None or self.client.closed:
            self.protocol_error = self.client.fatal_error or "protocol closed"
            self.stop_reason = "protocol_closed"
            return True
        return False

    def request_work(self) -> dict[str, Any] | None:
        if self.should_stop():
            return None
        try:
            response = self.client.request("request_work", {})
        except ProtocolClosed as exc:
            self.protocol_error = str(exc)
            self.stop_reason = "protocol_closed"
            return None
        except ProtocolError as exc:
            self.protocol_error = str(exc)
            self.stop_reason = "protocol_error"
            return None
        kind = response.get("type")
        if kind == "control":
            self.observe_control(response)
            return response
        if kind == "wait":
            _validate_wait_message(response, self.run_id)
            return response
        if kind == "work":
            return response
        self.protocol_error = f"unexpected request_work response: {kind}"
        self.stop_reason = "protocol_error"
        return None

    def _commit_payload(
        self, work: Mapping[str, Any], payload: Mapping[str, Any]
    ) -> dict[str, Any]:
        return {
            "item_id": work["item_id"],
            "attempt_id": work["attempt_id"],
            "outcome": payload["outcome"],
            "http_status": payload["http_status"],
            "content_hash": payload["content_hash"],
            "rows": payload["rows"],
            "failure": payload["failure"],
            "safe_headers": payload["safe_headers"],
            "body_preview": payload["body_preview"],
        }

    def _send_commit(
        self, work: Mapping[str, Any], payload: Mapping[str, Any]
    ) -> dict[str, Any] | None:
        commit = self._commit_payload(work, payload)
        if self.fault == "before_commit" and not self.fault_used:
            self.fault_used = True
            sys.stderr.write(
                f"PHASE2_WORKER_CRASH before_commit attempt_id={work['attempt_id']}\n"
            )
            sys.stderr.flush()
            os._exit(70)
        if self.fault == "after_commit_before_ack" and not self.fault_used:
            self.fault_used = True
            try:
                self.client.send_commit_no_wait(commit)
            finally:
                os._exit(70)
        try:
            response = self.client.request("commit", commit)
        except ProtocolClosed as exc:
            self.protocol_error = str(exc)
            self.stop_reason = "protocol_closed"
            return None
        except ProtocolError as exc:
            self.protocol_error = str(exc)
            self.stop_reason = "protocol_error"
            return None
        try:
            _exact_keys(
                response,
                {
                    "protocol_version",
                    "type",
                    "run_id",
                    "seq",
                    "item_id",
                    "attempt_id",
                    "accepted",
                    "ack",
                    "reason",
                    "state",
                    "result_count",
                    "checkpoint_seq",
                    "stop_site",
                },
                "commit_ack",
            )
            if (
                response["type"] != "commit_ack"
                or response["protocol_version"] != PROTOCOL_VERSION
                or response["run_id"] != self.run_id
                or response["item_id"] != work["item_id"]
                or response["attempt_id"] != work["attempt_id"]
                or not isinstance(response["accepted"], bool)
                or not isinstance(response["ack"], bool)
                or not isinstance(response["reason"], str)
                or not isinstance(response["result_count"], int)
                or not isinstance(response["stop_site"], bool)
                or not (response["state"] is None or isinstance(response["state"], str))
                or not (response["checkpoint_seq"] is None or _is_int(response["checkpoint_seq"]))
            ):
                raise ProtocolError("invalid commit_ack values")
        except ProtocolError as exc:
            self.protocol_error = str(exc)
            self.stop_reason = "protocol_error"
            return None
        if not (response["accepted"] and response["ack"]):
            if response["reason"].startswith("late_attempt") or response["reason"] == "unknown_attempt":
                self.duplicate_rejected += 1
            elif response["reason"] == "disk_error":
                self.stop_reason = "disk_error"
            elif response["reason"].startswith("invalid_payload"):
                self.stop_reason = "protocol_error"
            return response
        if response["state"] == "committed":
            self.committed += 1
        elif response["state"] == "failed":
            self.failed += 1
        elif response["state"] == "access_block":
            self.blocked += 1
        if self.fault == "duplicate_commit_after_ack" and not self.fault_used:
            self.fault_used = True
            try:
                duplicate = self.client.request("commit", commit)
            except (ProtocolClosed, ProtocolError) as exc:
                self.protocol_error = str(exc)
                self.stop_reason = "protocol_closed"
                return response
            if duplicate.get("accepted") or duplicate.get("ack"):
                self.protocol_error = "control plane accepted a duplicate commit"
                self.stop_reason = "protocol_error"
            elif str(duplicate.get("reason", "")).startswith("late_attempt") or duplicate.get(
                "reason"
            ) == "unknown_attempt":
                self.duplicate_rejected += 1
        return response

    async def handle_response(self, work: Mapping[str, Any], response: Any) -> None:
        body = bytes(response.body)
        body_text = body.decode("utf-8", errors="replace")
        headers = _normalized_headers(response.headers)
        status = int(response.status)
        content_hash = hashlib.sha256(body).hexdigest()
        has_retry_after = "retry-after" in headers
        access_reason = classify_access_control(status, has_retry_after)
        safe = _safe_headers(headers)
        preview = body_text[:MAX_BODY_PREVIEW_CHARS]

        if access_reason is not None:
            payload = {
                "outcome": "access_block",
                "http_status": status,
                "content_hash": content_hash,
                "rows": [],
                "failure": None,
                "safe_headers": safe,
                "body_preview": preview,
            }
        elif status == 200:
            try:
                rows = _parse_page_rows(body_text)
            except ValueError as exc:
                payload = {
                    "outcome": "failure",
                    "http_status": status,
                    "content_hash": content_hash,
                    "rows": [],
                    "failure": {
                        "kind": "parse_error",
                        "code": "parse_error",
                        "message": _printable(str(exc), 512, "parse error"),
                    },
                    "safe_headers": safe,
                    "body_preview": preview,
                }
            else:
                payload = {
                    "outcome": "success",
                    "http_status": status,
                    "content_hash": content_hash,
                    "rows": rows,
                    "failure": None,
                    "safe_headers": safe,
                    "body_preview": "",
                }
        else:
            payload = {
                "outcome": "failure",
                "http_status": status,
                "content_hash": content_hash,
                "rows": [],
                "failure": {
                    "kind": "http_error",
                    "code": f"http_{status}",
                    "message": f"ordinary HTTP failure status {status}",
                },
                "safe_headers": safe,
                "body_preview": preview,
            }
        await asyncio.to_thread(self._send_commit, work, payload)

    async def handle_network_failure(self, work: Mapping[str, Any], failure: Any) -> None:
        failure_type = getattr(getattr(failure, "type", None), "__name__", "NetworkError")
        failure_value = getattr(failure, "value", failure)
        failure_type = _printable(failure_type, 128, "NetworkError")
        message = _printable(f"{failure_type}: {failure_value}", 512, failure_type)
        payload = {
            "outcome": "failure",
            "http_status": None,
            "content_hash": None,
            "rows": [],
            "failure": {
                "kind": "network_error",
                "code": failure_type,
                "message": message,
            },
            "safe_headers": {},
            "body_preview": "",
        }
        await asyncio.to_thread(self._send_commit, work, payload)


def _build_spider_class() -> type:
    import scrapy

    class Phase2WorkerSpider(scrapy.Spider):
        name = "phase2_local_http_get"

        def __init__(self, context: WorkerContext, **kwargs: Any) -> None:
            super().__init__(**kwargs)
            self.context = context

        async def _sleep_wait(self, wait_ms: int) -> None:
            loop = asyncio.get_running_loop()
            deadline = loop.time() + min(max(1, wait_ms), 1000) / 1000.0
            while not self.context.should_stop():
                remaining = deadline - loop.time()
                if remaining <= 0:
                    break
                await asyncio.sleep(min(0.02, remaining))

        async def start(self):
            while not self.context.should_stop():
                if self.context.inflight >= self.context.requested_concurrency:
                    await asyncio.sleep(0.005)
                    continue
                response = await asyncio.to_thread(self.context.request_work)
                if response is None:
                    break
                kind = response.get("type")
                if kind == "control":
                    self.context.observe_control(response)
                    break
                if kind == "wait":
                    await self._sleep_wait(_validate_wait_message(response, self.context.run_id))
                    continue
                if kind != "work":
                    self.context.protocol_error = f"unexpected response type: {kind}"
                    self.context.stop_reason = "protocol_error"
                    break
                try:
                    work = _validate_work_message(response, self.context.run_id)
                except ProtocolError as exc:
                    self.context.protocol_error = str(exc)
                    self.context.stop_reason = "protocol_error"
                    break
                self.context.work_claimed()
                yield scrapy.Request(
                    work["url"],
                    callback=self.parse,
                    errback=self.errback,
                    dont_filter=True,
                    meta={
                        "handle_httpstatus_all": True,
                        "dont_redirect": True,
                        "dont_retry": True,
                        "phase2_work": work,
                    },
                    headers={
                        "Accept": "application/json",
                        "User-Agent": USER_AGENT,
                    },
                )

        async def parse(self, response: Any) -> None:
            work = response.meta["phase2_work"]
            try:
                await self.context.handle_response(work, response)
            finally:
                self.context.work_finished()

        async def errback(self, failure: Any) -> None:
            request = getattr(failure, "request", None)
            work = request.meta.get("phase2_work") if request is not None else None
            if work is None:
                return
            try:
                await self.context.handle_network_failure(work, failure)
            finally:
                self.context.work_finished()

    return Phase2WorkerSpider


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--protocol-version", type=int, default=PROTOCOL_VERSION)
    parser.add_argument("--demo-fault", choices=sorted(f for f in _ALLOWED_FAULTS if f))
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    try:
        args = _parse_args(argv)
    except SystemExit:
        return 3
    if args.protocol_version != PROTOCOL_VERSION:
        sys.stderr.write("unsupported protocol version\n")
        return 3
    client = ProtocolClient()
    try:
        hello = client.read_hello()
        client.bind_and_send_ready(hello)
    except Exception as exc:
        sys.stderr.write(f"phase2 worker handshake failed: {exc}\n")
        sys.stderr.flush()
        return 3
    client.start_reader()
    context = WorkerContext(client, hello, fault=args.demo_fault)
    crawler_count = 0
    try:
        from scrapy.crawler import CrawlerProcess

        settings = build_scrapy_settings(int(hello["requested_concurrency"]))
        process = CrawlerProcess(settings)
        spider_cls = _build_spider_class()
        process.crawl(spider_cls, context=context)
        crawler_count = 1
        process.start(stop_after_crawl=True, install_signal_handlers=False)
    except Exception as exc:
        context.protocol_error = f"worker crawler failed: {exc}"
        context.stop_reason = context.stop_reason or "worker_error"
        sys.stderr.write(f"phase2 worker crawler error: {exc}\n")
        sys.stderr.flush()
    stop_reason = context.stop_reason or "crawler_closed"
    exit_code = 0
    if stop_reason == "disk_error":
        exit_code = 2
    elif stop_reason in ("protocol_error", "protocol_closed") or context.protocol_error:
        exit_code = 3
    elif context.stop_reason is None and crawler_count == 0:
        exit_code = 3
    try:
        client.send_final_no_wait(
            "worker_exit",
            {
                "crawler_count": crawler_count,
                "stop_reason": stop_reason,
                "stats": {
                    "committed": context.committed,
                    "failed": context.failed,
                    "blocked": context.blocked,
                    "duplicate_rejected": context.duplicate_rejected,
                },
                "fault": args.demo_fault,
            },
        )
    except Exception as exc:
        sys.stderr.write(f"phase2 worker exit message failed: {exc}\n")
        sys.stderr.flush()
        return 3
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())