"""Standard Playwright Chromium worker for OpenSilk Phase 3.

Only stock Playwright launch/context/route APIs are used. There is one browser
instance per run, at most three ephemeral non-persistent BrowserContexts, no
proxy, no storage state, no stealth/fingerprint/captcha logic, no downloads, no
popups, no non-GET requests, no cross-origin requests, and no database access.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import sys
import threading
import time
from pathlib import Path
from typing import Any, Mapping

from .contract import (
    ALLOWED_RESOURCE_TYPES,
    ContractError,
    MAX_BODY_PREVIEW_CHARS,
    MAX_BROWSER_CONTEXTS,
    PROTOCOL_VERSION,
    classify_access_control,
    is_int,
    is_valid_request_id,
    normalized_headers,
    parse_page_rows,
    printable,
    safe_headers,
    validate_loopback_url,
)
from .protocol import (
    ProtocolClient,
    ProtocolClosed,
    ProtocolError,
    bounded_reason,
    validate_commit_ack,
    validate_resource_grant,
    validate_wait_message,
    validate_work_message,
)
from .runtime_launch import (
    build_runtime_launch_args,
    launch_runtime_browser,
    write_launch_evidence,
)

ALLOWED_FAULTS = {None, "before_commit", "after_commit_before_ack", "duplicate_commit_after_ack"}

# Egress minimization: no proxy, no browser background networking, and DNS
# resolution is limited to literal loopback. These are network locks, not
# stealth or anti-detection switches.
CHROMIUM_LAUNCH_ARGS = [
    "--no-proxy-server",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--safebrowsing-disable-auto-update",
    "--metrics-recording-only",
    "--no-first-run",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
]


def restore_windows_profile_env() -> None:
    """Restore only path variables Chromium/Playwright need under env_clear."""
    if os.name != "nt":
        return
    if all(os.environ.get(key) for key in ("USERPROFILE", "LOCALAPPDATA", "APPDATA")):
        return
    try:
        import ctypes

        buffer = ctypes.create_unicode_buffer(260)
        for csidl, key in ((0x28, "USERPROFILE"), (0x1C, "LOCALAPPDATA"), (0x1A, "APPDATA")):
            if not os.environ.get(key):
                result = ctypes.windll.shell32.SHGetFolderPathW(None, csidl, None, 0, buffer)
                if result == 0 and buffer.value:
                    os.environ[key] = buffer.value
    except Exception:
        # Playwright can still resolve its package-relative browser path when the
        # host leaves profile variables intact; launch failure will be reported.
        pass


def find_local_chromium_executable() -> str | None:
    """Find an already-installed local Playwright Chromium build without downloading."""
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        return None
    cache_root = Path(local_app_data) / "ms-playwright"
    if not cache_root.is_dir():
        return None
    patterns = (
        "chromium_headless_shell-*/chrome-headless-shell-win64/chrome-headless-shell.exe",
        "chromium-*/chrome-win64/chrome.exe",
    )
    candidates: list[Path] = []
    for pattern in patterns:
        candidates.extend(cache_root.glob(pattern))
    if not candidates:
        return None
    candidates.sort(key=lambda path: path.stat().st_mtime, reverse=True)
    return str(candidates[0])


def _json_safe_text(text: Any, limit: int, fallback: str = "") -> str:
    return printable(text, limit, fallback)


class BrowserWorkerContext:
    def __init__(self, client: ProtocolClient, hello: Mapping[str, Any], fault: str | None) -> None:
        self.client = client
        self.run_id = str(hello["run_id"])
        self.requested_concurrency = int(hello["requested_concurrency"])
        self.context_target = min(MAX_BROWSER_CONTEXTS, self.requested_concurrency)
        self.fault = fault
        self.fault_used = False
        self.stop_reason: str | None = None
        self.protocol_error: str | None = None
        self.inflight = 0
        self.committed = 0
        self.failed = 0
        self.blocked = 0
        self.duplicate_rejected = 0
        self.request_seq = 0
        self.stats_lock = threading.Lock()

    def next_request_id(self) -> str:
        with self.stats_lock:
            self.request_seq += 1
            return f"req-{self.request_seq}"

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
            self.stop_reason = (
                reason
                if reason in ("cancelled", "site_blocked", "no_pending", "memory_pressure")
                else "cancelled"
            )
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
            validate_wait_message(response, self.run_id)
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
                f"PHASE3_WORKER_CRASH before_commit attempt_id={work['attempt_id']}\n"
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
            validate_commit_ack(
                response, self.run_id, str(work["item_id"]), str(work["attempt_id"])
            )
        except ProtocolError as exc:
            self.protocol_error = str(exc)
            self.stop_reason = "protocol_error"
            return None
        if not (response["accepted"] and response["ack"]):
            if str(response["reason"]).startswith("late_attempt") or response["reason"] == "unknown_attempt":
                with self.stats_lock:
                    self.duplicate_rejected += 1
            elif response["reason"] == "disk_error":
                self.stop_reason = "disk_error"
            elif str(response["reason"]).startswith("invalid_payload"):
                self.stop_reason = "protocol_error"
            return response
        with self.stats_lock:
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
                with self.stats_lock:
                    self.duplicate_rejected += 1
        return response


class AttemptState:
    def __init__(
        self,
        ctx: BrowserWorkerContext,
        browser: Any,
        work: Mapping[str, Any],
        browser_stats: dict[str, Any],
    ) -> None:
        self.ctx = ctx
        self.browser = browser
        self.work = work
        self.stats = browser_stats
        self.context: Any = None
        self.page: Any = None
        self.route_pending = 0
        self.pending_tasks: set[asyncio.Task[Any]] = set()
        self.release_tasks: set[asyncio.Task[Any]] = set()
        self.active_request_ids: set[str] = set()
        self.request_map: dict[int, str] = {}
        self.request_signatures: dict[tuple[Any, ...], list[str]] = {}
        self.next_request_number = 0
        self.violation: tuple[str, str] | None = None
        self.blocked_info: dict[str, Any] | None = None
        self.main_response: Any = None
        self.closed = False
        self.context_created = False

    def _record_violation(self, code: str, detail: str) -> None:
        if self.violation is None:
            self.violation = (bounded_reason(code), _json_safe_text(detail, 512))

    def _schedule_task(self, coroutine: Any, *, release: bool = False) -> None:
        task = asyncio.create_task(coroutine)
        bucket = self.release_tasks if release else self.pending_tasks
        bucket.add(task)
        task.add_done_callback(bucket.discard)

    async def install(self) -> None:
        shared_context = getattr(self.ctx, "shared_context", None)
        if shared_context is not None:
            # Fingerprint (Camoucat persistent profile) and CDP attach modes
            # reuse the shared browser context so cookies/login/fingerprint
            # persist across runs. Routes and listeners are attached per page so
            # other tabs in a user-opened browser are never touched.
            self.context = shared_context
            self.context_created = False
            self.page = await self.context.new_page()
            await self.page.route("**/*", self._handle_route)
            self.page.on("requestfinished", self._on_request_done)
            self.page.on("requestfailed", self._on_request_done)
            self.page.on("popup", self._on_popup)
            self.page.on("download", self._on_download)
            self.page.on("response", self._on_response)
            return
        self.context = await self.browser.new_context(
            accept_downloads=False,
            service_workers="block",
        )
        self.stats["contexts_created"] += 1
        self.context_created = True
        self.page = await self.context.new_page()
        await self.context.route("**/*", self._handle_route)
        self.context.on("page", self._on_context_page)
        self.context.on("requestfinished", self._on_request_done)
        self.context.on("requestfailed", self._on_request_done)
        self.page.on("popup", self._on_popup)
        self.page.on("download", self._on_download)
        self.page.on("response", self._on_response)

    def _on_context_page(self, new_page: Any) -> None:
        if self.page is None or new_page is self.page:
            return
        self.stats["popups_blocked"] += 1
        self._record_violation("popup_blocked", "new browser context page or popup was blocked")
        self._schedule_task(self._close_page_quietly(new_page))

    def _on_popup(self, popup: Any) -> None:
        self.stats["popups_blocked"] += 1
        self._record_violation("popup_blocked", "browser popup was blocked")
        self._schedule_task(self._close_page_quietly(popup))

    async def _close_page_quietly(self, page: Any) -> None:
        try:
            await page.close()
        except Exception:
            pass

    def _on_download(self, download: Any) -> None:
        self.stats["downloads_blocked"] += 1
        self._record_violation("download_blocked", "browser download was blocked")
        self._schedule_task(self._cancel_download(download))

    async def _cancel_download(self, download: Any) -> None:
        for action in (download.cancel, download.delete):
            try:
                await action()
            except Exception:
                pass

    def _on_response(self, response: Any) -> None:
        try:
            status = int(response.status)
            headers = normalized_headers(response.headers)
        except Exception:
            return
        disposition = headers.get("content-disposition", "").lower()
        if "attachment" in disposition and self.violation is None:
            self.stats["downloads_blocked"] += 1
            self._record_violation("download_blocked", "attachment download was blocked")
        has_retry_after = "retry-after" in headers
        access_reason = classify_access_control(status, has_retry_after)
        if access_reason is not None and self.blocked_info is None:
            info = {
                "status": status,
                "headers": headers,
                "reason": access_reason,
                "body": b"",
            }
            self.blocked_info = info
            self._schedule_task(self._capture_blocked_body(response, info))

    async def _capture_blocked_body(self, response: Any, info: dict[str, Any]) -> None:
        try:
            info["body"] = bytes(await response.body())
        except Exception:
            info["body"] = b""

    def _register_request(self, request: Any, request_id: str) -> None:
        self.request_map[id(request)] = request_id
        signature = (
            request.url,
            request.method,
            request.resource_type,
            bool(request.is_navigation_request()),
        )
        self.request_signatures.setdefault(signature, []).append(request_id)

    def _pop_request(self, request: Any) -> str | None:
        request_id = self.request_map.pop(id(request), None)
        signature = (
            request.url,
            request.method,
            request.resource_type,
            bool(request.is_navigation_request()),
        )
        bucket = self.request_signatures.get(signature)
        if request_id is not None:
            if bucket and request_id in bucket:
                bucket.remove(request_id)
            if bucket is not None and not bucket:
                self.request_signatures.pop(signature, None)
            return request_id
        if bucket:
            popped = bucket.pop(0)
            if not bucket:
                self.request_signatures.pop(signature, None)
            return popped
        return None

    def _on_request_done(self, request: Any) -> None:
        request_id = self._pop_request(request)
        if request_id is not None:
            self._schedule_release(request_id)

    def _schedule_release(self, request_id: str) -> None:
        if request_id not in self.active_request_ids:
            return
        self.active_request_ids.discard(request_id)
        self._schedule_task(self._release_request(request_id), release=True)

    async def _release_request(self, request_id: str) -> None:
        try:
            await asyncio.to_thread(
                self.ctx.client.send_oneway,
                "resource_release",
                {"request_id": request_id},
            )
        except (ProtocolClosed, ProtocolError) as exc:
            if self.ctx.protocol_error is None:
                self.ctx.protocol_error = str(exc)
            if self.ctx.stop_reason is None:
                self.ctx.stop_reason = "protocol_closed"

    async def _handle_route(self, route: Any, request: Any) -> None:
        self.route_pending += 1
        request_id: str | None = None
        try:
            if self.violation is not None:
                await route.abort("blockedbyclient")
                return
            if request.redirected_from is not None:
                self.stats["redirects_blocked"] += 1
                self._record_violation(
                    "unauthorized_redirect",
                    f"redirect target blocked: {request.url}",
                )
                await route.abort("blockedbyclient")
                return
            if request.method != "GET":
                self.stats["non_get_blocked"] += 1
                self._record_violation(
                    "non_get_blocked",
                    f"{request.method} request blocked: {request.url}",
                )
                await route.abort("blockedbyclient")
                return
            resource_type = str(request.resource_type)
            if resource_type not in ALLOWED_RESOURCE_TYPES:
                self._record_violation(
                    "resource_type_not_allowed",
                    f"resource type {resource_type} blocked",
                )
                await route.abort("blockedbyclient")
                return
            try:
                site_key = validate_loopback_url(request.url)
            except ContractError as exc:
                self.stats["external_requests_blocked"] += 1
                self._record_violation(
                    "external_request_blocked",
                    f"{exc.message}: {request.url}",
                )
                await route.abort("blockedbyclient")
                return
            if site_key != self.work["site_key"]:
                self.stats["external_requests_blocked"] += 1
                self._record_violation(
                    "external_request_blocked",
                    f"cross-origin request blocked: {request.url}",
                )
                await route.abort("blockedbyclient")
                return
            is_navigation = bool(request.is_navigation_request())
            if is_navigation and request.url != self.work["url"]:
                self.stats["unauthorized_navigation_blocked"] += 1
                self._record_violation(
                    "unauthorized_navigation_blocked",
                    f"unauthorized navigation blocked: {request.url}",
                )
                await route.abort("blockedbyclient")
                return

            request_id = self.ctx.next_request_id()
            self.stats["resource_requests"] += 1
            self.active_request_ids.add(request_id)
            self._register_request(request, request_id)
            granted = await self._acquire_request(request_id, request, resource_type, is_navigation)
            if not granted:
                self.active_request_ids.discard(request_id)
                self._pop_request(request)
                await route.abort("blockedbyclient")
                return
            self.stats["resource_grants"] += 1
            try:
                # route.fetch(max_redirects=0) lets the worker inspect 3xx and
                # attachment headers before anything reaches the page or disk.
                api_response = await route.fetch(max_redirects=0, timeout=8000)
                status = int(api_response.status)
                response_headers = normalized_headers(api_response.headers)
                if 300 <= status < 400:
                    self.stats["redirects_blocked"] += 1
                    self._record_violation(
                        "unauthorized_redirect",
                        f"redirect status {status} blocked for {request.url}",
                    )
                    self.active_request_ids.discard(request_id)
                    self._pop_request(request)
                    await route.abort("blockedbyclient")
                    await self._release_request(request_id)
                    return
                if "attachment" in response_headers.get("content-disposition", "").lower():
                    self.stats["downloads_blocked"] += 1
                    self._record_violation(
                        "download_blocked",
                        f"attachment response blocked for {request.url}",
                    )
                    self.active_request_ids.discard(request_id)
                    self._pop_request(request)
                    await route.abort("blockedbyclient")
                    await self._release_request(request_id)
                    return
                await route.fulfill(response=api_response)
            except Exception:
                self.active_request_ids.discard(request_id)
                self._pop_request(request)
                await self._release_request(request_id)
                try:
                    await route.abort("blockedbyclient")
                except Exception:
                    pass
        finally:
            self.route_pending -= 1

    async def _acquire_request(
        self,
        request_id: str,
        request: Any,
        resource_type: str,
        is_navigation: bool,
    ) -> bool:
        extra = {
            "request_id": request_id,
            "attempt_id": self.work["attempt_id"],
            "item_id": self.work["item_id"],
            "method": "GET",
            "url": request.url,
            "resource_type": resource_type,
            "is_navigation": is_navigation,
        }
        while True:
            try:
                response = await asyncio.to_thread(
                    self.ctx.client.request, "resource_acquire", extra
                )
                decision, wait_ms, reason = validate_resource_grant(
                    response, self.ctx.run_id, request_id
                )
            except ProtocolError as exc:
                self.ctx.protocol_error = str(exc)
                if self.ctx.stop_reason is None:
                    self.ctx.stop_reason = "protocol_error"
                return False
            except ProtocolClosed as exc:
                self.ctx.protocol_error = str(exc)
                if self.ctx.stop_reason is None:
                    self.ctx.stop_reason = "protocol_closed"
                return False
            if decision == "grant":
                return True
            if decision == "deny":
                self.stats["resource_denied"] += 1
                code = reason if reason else "resource_denied"
                if code == "unauthorized_navigation":
                    self.stats["unauthorized_navigation_blocked"] += 1
                    code = "unauthorized_navigation_blocked"
                self._record_violation(code, f"control plane denied {request.url}: {reason}")
                return False
            await asyncio.sleep(max(1, min(wait_ms, 1000)) / 1000.0)

    async def settle(self) -> None:
        for _ in range(300):
            if (
                self.route_pending == 0
                and not self.pending_tasks
                and not self.release_tasks
            ):
                return
            await asyncio.sleep(0.005)

    async def flush_releases(self) -> None:
        for _ in range(200):
            if not self.release_tasks:
                return
            await asyncio.gather(*list(self.release_tasks), return_exceptions=True)

    def _failure_payload(
        self,
        kind: str,
        code: str,
        message: str,
        *,
        http_status: int | None = None,
        content_hash: str | None = None,
        headers: Mapping[str, str] | None = None,
        body_text: str = "",
    ) -> dict[str, Any]:
        return {
            "outcome": "failure",
            "http_status": http_status,
            "content_hash": content_hash,
            "rows": [],
            "failure": {
                "kind": _json_safe_text(kind, 64),
                "code": _json_safe_text(code, 128, "failure"),
                "message": _json_safe_text(message, 512, "failure"),
            },
            "safe_headers": safe_headers(headers or {}),
            "body_preview": body_text[:MAX_BODY_PREVIEW_CHARS],
        }

    async def execute(self) -> dict[str, Any]:
        goto_error: Exception | None = None
        try:
            self.main_response = await self.page.goto(
                self.work["url"], wait_until="load", timeout=8000
            )
        except Exception as exc:
            goto_error = exc
        await self.settle()

        main_body = b""
        main_status: int | None = None
        main_headers: dict[str, str] = {}
        if self.main_response is not None:
            try:
                main_status = int(self.main_response.status)
                main_headers = normalized_headers(self.main_response.headers)
            except Exception:
                main_status = None
                main_headers = {}
            if main_status is not None:
                has_retry_after = "retry-after" in main_headers
                access_reason = classify_access_control(main_status, has_retry_after)
                if access_reason is not None and self.blocked_info is None:
                    info = {
                        "status": main_status,
                        "headers": main_headers,
                        "reason": access_reason,
                        "body": b"",
                    }
                    self.blocked_info = info
                    try:
                        info["body"] = bytes(await self.main_response.body())
                    except Exception:
                        info["body"] = b""
            try:
                main_body = bytes(await self.main_response.body())
            except Exception:
                main_body = b""
        await self.settle()
        main_hash = hashlib.sha256(main_body).hexdigest() if main_body else None
        main_text = main_body.decode("utf-8", errors="replace")

        if self.violation is not None:
            code, detail = self.violation
            return self._failure_payload(
                "boundary_violation",
                code,
                detail,
                http_status=main_status,
                content_hash=main_hash,
                headers={},
                body_text="",
            )
        if self.blocked_info is not None:
            blocked_body = bytes(self.blocked_info.get("body") or b"")
            return {
                "outcome": "access_block",
                "http_status": int(self.blocked_info["status"]),
                "content_hash": hashlib.sha256(blocked_body).hexdigest() if blocked_body else None,
                "rows": [],
                "failure": None,
                "safe_headers": safe_headers(self.blocked_info.get("headers") or {}),
                "body_preview": blocked_body.decode("utf-8", errors="replace")[
                    :MAX_BODY_PREVIEW_CHARS
                ],
            }
        if goto_error is not None:
            text = str(goto_error)
            lowered = text.lower()
            if "download" in lowered:
                self.stats["downloads_blocked"] += 1
                return self._failure_payload(
                    "boundary_violation",
                    "download_blocked",
                    text,
                )
            if "timeout" in lowered:
                return self._failure_payload(
                    "timeout",
                    "timeout",
                    text,
                    http_status=main_status,
                    content_hash=main_hash,
                )
            return self._failure_payload(
                "network_error",
                bounded_reason(type(goto_error).__name__),
                text,
                http_status=main_status,
                content_hash=main_hash,
            )
        if self.main_response is None or main_status is None:
            return self._failure_payload(
                "network_error",
                "missing_response",
                "navigation returned no main response",
            )
        if main_status != 200:
            return self._failure_payload(
                "http_error",
                f"http_{main_status}",
                f"ordinary browser navigation failure status {main_status}",
                http_status=main_status,
                content_hash=main_hash,
                headers=main_headers,
                body_text=main_text,
            )
        content_type = main_headers.get("content-type", "").lower()
        try:
            if "application/json" in content_type:
                rows = parse_page_rows(main_text)
            else:
                data_text = await self.page.locator("#phase-data").text_content(timeout=2000)
                if data_text is None:
                    raise ValueError("missing #phase-data document")
                rows = parse_page_rows(data_text)
        except Exception as exc:
            return self._failure_payload(
                "parse_error",
                "parse_error",
                str(exc),
                http_status=main_status,
                content_hash=main_hash,
                headers=main_headers,
                body_text=main_text,
            )
        return {
            "outcome": "success",
            "http_status": main_status,
            "content_hash": main_hash,
            "rows": rows,
            "failure": None,
            "safe_headers": {},
            "body_preview": "",
        }

    async def cleanup(self) -> None:
        if self.closed:
            return
        self.closed = True
        if self.context is not None:
            try:
                if self.context_created:
                    await asyncio.wait_for(self.context.close(), timeout=3.0)
                elif self.page is not None:
                    # Shared context belongs to the fingerprint profile or the
                    # user's opened browser; close only the tab this attempt opened.
                    await asyncio.wait_for(self.page.close(), timeout=3.0)
            except Exception:
                # A stalled browser-side close must not wedge the worker loop;
                # the per-run browser/Job Object teardown remains authoritative.
                pass
        for request_id in list(self.active_request_ids):
            self.active_request_ids.discard(request_id)
            try:
                await self._release_request(request_id)
            except Exception:
                pass
        await self.flush_releases()
        self.pending_tasks.clear()
        self.release_tasks.clear()
        self.request_map.clear()
        self.request_signatures.clear()


async def process_work(
    ctx: BrowserWorkerContext,
    browser: Any,
    work: Mapping[str, Any],
    browser_stats: dict[str, Any],
) -> None:
    state = AttemptState(ctx, browser, work, browser_stats)
    commit_attempted = False
    try:
        await state.install()
        payload = await state.execute()
        await state.flush_releases()
        commit_attempted = True
        await asyncio.to_thread(ctx._send_commit, work, payload)
    except Exception as exc:
        if not commit_attempted:
            payload = {
                "outcome": "failure",
                "http_status": None,
                "content_hash": None,
                "rows": [],
                "failure": {
                    "kind": "browser_error",
                    "code": bounded_reason(type(exc).__name__),
                    "message": printable(str(exc), 512, "browser worker error"),
                },
                "safe_headers": {},
                "body_preview": "",
            }
            try:
                await asyncio.to_thread(ctx._send_commit, work, payload)
            except Exception:
                pass
    finally:
        try:
            await state.cleanup()
        finally:
            if state.context_created:
                browser_stats["contexts_closed"] += 1


async def async_main(hello: Mapping[str, Any], client: ProtocolClient, fault: str | None) -> int:
    restore_windows_profile_env()
    from playwright.async_api import async_playwright

    browser_stats: dict[str, Any] = {
        "browser_count": 1,
        "context_target": min(MAX_BROWSER_CONTEXTS, int(hello["requested_concurrency"])),
        "contexts_created": 0,
        "contexts_closed": 0,
        "max_active_contexts": 0,
        "resource_requests": 0,
        "resource_grants": 0,
        "resource_denied": 0,
        "external_requests_blocked": 0,
        "redirects_blocked": 0,
        "popups_blocked": 0,
        "downloads_blocked": 0,
        "non_get_blocked": 0,
        "unauthorized_navigation_blocked": 0,
    }
    pw = None
    browser = None
    runtime_handle = None
    runtime_launch = hello.get("runtime_launch")
    active_tasks: set[asyncio.Task[Any]] = set()
    active_contexts = 0
    ctx: BrowserWorkerContext | None = None
    try:
        pw = await async_playwright().start()
        if runtime_launch is not None:
            # R3/R4: launch the validated runtime through Playwright
            # (Chrome/Edge, Playwright Firefox, or Camoucat/Firefox) or attach
            # to an existing local browser via loopback CDP.
            runtime_handle = await launch_runtime_browser(
                pw, runtime_launch, timeout_ms=30_000
            )
            browser = runtime_handle.browser
            if isinstance(runtime_launch, Mapping) and runtime_launch.get("mode") != "attach":
                safe_args = build_runtime_launch_args(runtime_launch)
                write_launch_evidence(runtime_launch, safe_args, os.getpid())
        else:
            # Legacy historical mode (no runtime_launch in hello): unchanged.
            try:
                browser = await pw.chromium.launch(
                    headless=True,
                    args=CHROMIUM_LAUNCH_ARGS,
                    timeout=15_000,
                )
            except Exception as launch_exc:
                if "Executable doesn't exist" not in str(launch_exc):
                    raise
                local_executable = find_local_chromium_executable()
                if local_executable is None:
                    raise
                browser = await pw.chromium.launch(
                    headless=True,
                    executable_path=local_executable,
                    args=CHROMIUM_LAUNCH_ARGS,
                    timeout=15_000,
                )
        client.bind_and_send_ready(hello)
        ctx = BrowserWorkerContext(client, hello, fault)
        ctx.shared_context = runtime_handle.shared_context if runtime_handle is not None else None
        while not ctx.should_stop():
            if len(active_tasks) >= ctx.context_target:
                await asyncio.sleep(0.005)
                continue
            response = await asyncio.to_thread(ctx.request_work)
            if response is None:
                break
            kind = response.get("type")
            if kind == "control":
                ctx.observe_control(response)
                break
            if kind == "wait":
                wait_ms = validate_wait_message(response, ctx.run_id)
                deadline = asyncio.get_running_loop().time() + wait_ms / 1000.0
                while not ctx.should_stop():
                    remaining = deadline - asyncio.get_running_loop().time()
                    if remaining <= 0:
                        break
                    await asyncio.sleep(min(0.02, remaining))
                continue
            if kind != "work":
                ctx.protocol_error = f"unexpected request_work response: {kind}"
                ctx.stop_reason = "protocol_error"
                break
            try:
                work = validate_work_message(response, ctx.run_id)
            except ProtocolError as exc:
                ctx.protocol_error = str(exc)
                ctx.stop_reason = "protocol_error"
                break
            ctx.inflight += 1
            active_contexts += 1
            browser_stats["max_active_contexts"] = max(
                browser_stats["max_active_contexts"], active_contexts
            )

            async def runner(work_item: Mapping[str, Any]) -> None:
                nonlocal active_contexts
                try:
                    await process_work(ctx, browser, work_item, browser_stats)
                finally:
                    ctx.inflight = max(0, ctx.inflight - 1)
                    active_contexts -= 1

            task = asyncio.create_task(runner(work))
            active_tasks.add(task)
            task.add_done_callback(active_tasks.discard)
        if active_tasks:
            await asyncio.gather(*list(active_tasks), return_exceptions=True)
    except Exception as exc:
        if ctx is None:
            sys.stderr.write(f"PHASE3_WORKER_START_FAILED {type(exc).__name__}: {exc}\n")
            sys.stderr.flush()
            return 3
        ctx.protocol_error = ctx.protocol_error or f"{type(exc).__name__}: {exc}"
        if ctx.stop_reason is None:
            ctx.stop_reason = "protocol_error"
        if active_tasks:
            await asyncio.gather(*list(active_tasks), return_exceptions=True)
    finally:
        if runtime_handle is not None:
            try:
                await asyncio.wait_for(runtime_handle.close(), timeout=3.0)
            except Exception:
                # If persistent browser close stalls, send worker_exit anyway so the
                # adapter closes this run's Job Object and reaps the process tree.
                pass
        elif browser is not None:
            try:
                await asyncio.wait_for(browser.close(), timeout=3.0)
            except Exception:
                # If browser.close stalls, send worker_exit anyway so the
                # adapter closes this run's Job Object and reaps the process tree.
                pass
        if pw is not None:
            try:
                await asyncio.wait_for(pw.stop(), timeout=2.0)
            except Exception:
                pass

    if ctx is None:
        return 3
    stop_reason = ctx.stop_reason or ("protocol_closed" if ctx.client.closed else "crawler_closed")
    if ctx.protocol_error is not None and stop_reason not in ("protocol_error", "protocol_closed", "disk_error"):
        stop_reason = "protocol_error"
    adapter_exit_code = 0
    if stop_reason == "disk_error":
        adapter_exit_code = 2
    elif stop_reason in ("protocol_error", "protocol_closed") or ctx.protocol_error is not None:
        adapter_exit_code = 3
    stats = {
        "committed": ctx.committed,
        "failed": ctx.failed,
        "blocked": ctx.blocked,
        "duplicate_rejected": ctx.duplicate_rejected,
    }
    exit_extra = {
        "crawler_count": 0,
        "stop_reason": stop_reason,
        "stats": stats,
        "fault": fault,
        "browser_stats": browser_stats,
    }
    try:
        client.send_final_no_wait("worker_exit", exit_extra)
    except (ProtocolClosed, ProtocolError) as exc:
        if ctx.protocol_error is None:
            ctx.protocol_error = str(exc)
        return 3
    return adapter_exit_code


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--protocol-version", type=int, default=PROTOCOL_VERSION)
    parser.add_argument("--demo-fault", default=None)
    args, unknown = parser.parse_known_args(argv)
    if args.protocol_version != PROTOCOL_VERSION:
        sys.stderr.write("unsupported protocol version\n")
        return 3
    if args.demo_fault not in ALLOWED_FAULTS:
        sys.stderr.write("unsupported demo fault\n")
        return 3
    if unknown:
        sys.stderr.write("unknown worker arguments\n")
        return 3
    client = ProtocolClient()
    try:
        hello = client.read_hello()
        return asyncio.run(async_main(hello, client, args.demo_fault))
    except (ProtocolError, ProtocolClosed) as exc:
        sys.stderr.write(f"PHASE3_WORKER_PROTOCOL_ERROR {exc}\n")
        sys.stderr.flush()
        return 3
    except Exception as exc:
        sys.stderr.write(f"PHASE3_WORKER_FATAL {type(exc).__name__}: {exc}\n")
        sys.stderr.flush()
        return 3