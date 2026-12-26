"""Bounded JSON-lines protocol client for the Phase 3 standard-Playwright worker."""

from __future__ import annotations

import json
import queue
import re
import sys
import threading
from typing import Any, Mapping

from .contract import (
    ALLOWED_CONTROL_ACTIONS,
    MAX_MESSAGE_BYTES,
    PROTOCOL_VERSION,
    RPC_TIMEOUT_MS,
    ContractError,
    is_int,
    printable,
    validate_loopback_url,
)

_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")


class ProtocolError(Exception):
    pass


class ProtocolClosed(Exception):
    pass


def exact_keys(obj: Any, expected: set[str], where: str) -> None:
    if not isinstance(obj, dict):
        raise ProtocolError(f"{where} must be an object")
    keys = set(obj)
    if keys != expected:
        extra = sorted(keys - expected)
        missing = sorted(expected - keys)
        raise ProtocolError(f"{where} keys mismatch: extra={extra} missing={missing}")


class ProtocolClient:
    """Thread-safe client that keeps wire sequence order equal to allocation order."""

    def __init__(self, max_bytes: int = MAX_MESSAGE_BYTES) -> None:
        self.max_bytes = max_bytes
        self.run_id = ""
        self.worker_id = ""
        self._next_seq = 0
        # One lock allocates the seq, registers the waiter, and writes the line,
        # so concurrent async route/commit threads cannot reorder sequence numbers.
        self._send_lock = threading.Lock()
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
        base_keys = {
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
        }
        if isinstance(obj, dict) and "runtime_launch" in obj:
            exact_keys(obj, base_keys | {"runtime_launch"}, "hello")
            from .runtime_launch import RuntimeLaunchError, validate_runtime_launch

            try:
                validate_runtime_launch(obj["runtime_launch"])
            except RuntimeLaunchError as exc:
                raise ProtocolError(f"invalid hello runtime_launch: {exc}") from exc
        else:
            exact_keys(obj, base_keys, "hello")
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
            or not is_int(obj["requested_concurrency"])
            or not 1 <= obj["requested_concurrency"] <= 16
            or obj["max_message_bytes"] != MAX_MESSAGE_BYTES
            or not is_int(obj["poll_after_ms"])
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
                "crawler_count": 0,
                "browser_count": 1,
            }
        )
        self._reader = threading.Thread(
            target=self._read_loop, name="phase3-protocol-reader", daemon=False
        )
        self._reader.start()

    def _write_direct_locked(self, message: Mapping[str, Any]) -> None:
        if self.closed:
            raise ProtocolClosed(self.fatal_error or "worker protocol is closed")
        try:
            data = (
                json.dumps(message, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
                + b"\n"
            )
        except Exception as exc:
            raise ProtocolError(f"cannot serialize worker message: {exc}") from exc
        if len(data) > self.max_bytes:
            raise ProtocolError("outbound worker message exceeds 256 KiB")
        try:
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        except OSError as exc:
            raise ProtocolClosed(f"worker stdout closed: {exc}") from exc

    def _write_direct(self, message: Mapping[str, Any]) -> None:
        with self._send_lock:
            self._write_direct_locked(message)

    def _resolve_waiter(self, seq: Any, payload: dict[str, Any]) -> bool:
        if not is_int(seq):
            return False
        waiter = self._waiters.pop(seq, None)
        if waiter is None:
            return False
        try:
            waiter.put_nowait(payload)
        except queue.Full:
            pass
        return True

    def _fail_all(self, reason: str) -> None:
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
                        exact_keys(
                            msg,
                            {
                                "protocol_version",
                                "type",
                                "run_id",
                                "seq",
                                "action",
                                "reason",
                            },
                            "control",
                        )
                        if (
                            msg["protocol_version"] != PROTOCOL_VERSION
                            or msg["run_id"] != self.run_id
                            or not is_int(msg["seq"])
                            or msg["action"] not in ALLOWED_CONTROL_ACTIONS
                            or not isinstance(msg["reason"], str)
                        ):
                            raise ProtocolError("invalid control values")
                    except ProtocolError as exc:
                        self._fail_all(str(exc))
                        return
                    self.control = msg
                    self.control_event.set()
                    self._resolve_waiter(msg["seq"], msg)
                    continue
                if kind in ("work", "wait", "commit_ack", "resource_grant"):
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

    def _next_message_locked(self, kind: str, extra: Mapping[str, Any]) -> dict[str, Any]:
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
        waiter: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=1)
        with self._send_lock:
            message = self._next_message_locked(kind, extra)
            seq = int(message["seq"])
            self._waiters[seq] = waiter
            try:
                self._write_direct_locked(message)
            except Exception:
                self._waiters.pop(seq, None)
                raise
        try:
            response = waiter.get(timeout=RPC_TIMEOUT_MS / 1000.0)
        except queue.Empty as exc:
            self._waiters.pop(seq, None)
            self._fail_all("RPC timeout waiting for control plane")
            raise ProtocolClosed("RPC timeout") from exc
        if response.get("type") == "__closed__":
            raise ProtocolClosed(str(response.get("reason", "protocol closed")))
        if response.get("seq") != seq:
            raise ProtocolError("response seq mismatch")
        return response

    def send_commit_no_wait(self, extra: Mapping[str, Any]) -> None:
        with self._send_lock:
            message = self._next_message_locked("commit", extra)
            self._write_direct_locked(message)

    def send_final_no_wait(self, kind: str, extra: Mapping[str, Any]) -> None:
        with self._send_lock:
            message = self._next_message_locked(kind, extra)
            self._write_direct_locked(message)

    def send_oneway(self, kind: str, extra: Mapping[str, Any]) -> int:
        with self._send_lock:
            message = self._next_message_locked(kind, extra)
            seq = int(message["seq"])
            self._write_direct_locked(message)
            return seq


def validate_work_message(msg: Mapping[str, Any], run_id: str) -> dict[str, Any]:
    exact_keys(msg, {"protocol_version", "type", "run_id", "seq", "work_item"}, "work")
    if (
        msg["type"] != "work"
        or msg["run_id"] != run_id
        or msg["protocol_version"] != PROTOCOL_VERSION
    ):
        raise ProtocolError("invalid work header")
    work = msg["work_item"]
    exact_keys(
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
        or not is_int(work["input_index"])
        or work["input_index"] < 0
        or not isinstance(work["site_key"], str)
        or not isinstance(work["attempt_id"], str)
        or not work["attempt_id"]
        or not is_int(work["attempt_no"])
        or work["attempt_no"] < 1
        or not is_int(work["claimed_at_ms"])
    ):
        raise ProtocolError("invalid work item values")
    try:
        site_key = validate_loopback_url(work["url"])
    except ContractError as exc:
        raise ProtocolError(f"control plane supplied unsafe work URL: {exc}") from exc
    if site_key != work["site_key"]:
        raise ProtocolError("work item site_key does not match URL origin")
    policy = work["policy"]
    exact_keys(
        policy, {"in_flight_limit", "min_interval_ms", "acceleration_active"}, "work.policy"
    )
    if (
        not is_int(policy["in_flight_limit"])
        or not 1 <= policy["in_flight_limit"] <= 16
        or not is_int(policy["min_interval_ms"])
        or policy["min_interval_ms"] < 0
        or not isinstance(policy["acceleration_active"], bool)
    ):
        raise ProtocolError("invalid work policy")
    return work


def validate_wait_message(msg: Mapping[str, Any], run_id: str) -> int:
    exact_keys(msg, {"protocol_version", "type", "run_id", "seq", "reason", "wait_ms"}, "wait")
    if (
        msg["type"] != "wait"
        or msg["run_id"] != run_id
        or msg["protocol_version"] != PROTOCOL_VERSION
        or not isinstance(msg["reason"], str)
        or not is_int(msg["wait_ms"])
        or not 1 <= msg["wait_ms"] <= 1000
    ):
        raise ProtocolError("invalid wait message")
    return int(msg["wait_ms"])


def validate_commit_ack(
    msg: Mapping[str, Any], run_id: str, item_id: str, attempt_id: str
) -> dict[str, Any]:
    exact_keys(
        msg,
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
        msg["protocol_version"] != PROTOCOL_VERSION
        or msg["type"] != "commit_ack"
        or msg["run_id"] != run_id
        or msg["item_id"] != item_id
        or msg["attempt_id"] != attempt_id
        or not isinstance(msg["accepted"], bool)
        or not isinstance(msg["ack"], bool)
        or not isinstance(msg["reason"], str)
        or (msg["state"] is not None and not isinstance(msg["state"], str))
        or not is_int(msg["result_count"])
        or msg["result_count"] < 0
        or not (msg["checkpoint_seq"] is None or is_int(msg["checkpoint_seq"]))
        or not isinstance(msg["stop_site"], bool)
    ):
        raise ProtocolError("invalid commit_ack values")
    return dict(msg)


def validate_resource_grant(
    msg: Mapping[str, Any], run_id: str, request_id: str
) -> tuple[str, int, str]:
    exact_keys(
        msg,
        {
            "protocol_version",
            "type",
            "run_id",
            "seq",
            "request_id",
            "decision",
            "wait_ms",
            "reason",
        },
        "resource_grant",
    )
    if (
        msg["protocol_version"] != PROTOCOL_VERSION
        or msg["type"] != "resource_grant"
        or msg["run_id"] != run_id
        or msg["request_id"] != request_id
        or msg["decision"] not in {"grant", "wait", "deny"}
        or not is_int(msg["wait_ms"])
        or not 0 <= msg["wait_ms"] <= 1000
        or not isinstance(msg["reason"], str)
        or len(msg["reason"]) > 256
    ):
        raise ProtocolError("invalid resource_grant values")
    return str(msg["decision"]), int(msg["wait_ms"]), str(msg["reason"])


def bounded_reason(text: Any) -> str:
    return printable(text, 128, "unspecified")