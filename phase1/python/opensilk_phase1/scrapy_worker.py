"""Independent pure ordinary-Scrapy worker for Phase 1 local HTTP GET work units.

This module creates one fresh crawler per worker invocation and imports only
standard-library modules plus Scrapy. It never imports project drivers,
extensions, proxies, stealth code, session state, or UI modules.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from typing import Any, Callable, Mapping

from .access import classify_access_control
from .errors import LedgerError, LedgerWriteError, ValidationError
from .ledger import ClaimStop, ClaimWait, Claimed, CommitResult, Ledger
from .policy import MemoryAdvisor, OsMemoryAdvisor

USER_AGENT = "OpenSilkPhase1/1.0 (+local-http-get)"
SAFE_FAILURE_HEADERS = {
    "content-type",
    "retry-after",
    "server",
    "x-demo-page",
    "cf-mitigated",
}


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
    return {
        key: headers[key]
        for key in sorted(headers)
        if key.lower() in SAFE_FAILURE_HEADERS
    }


def _parse_page_rows(body_text: str) -> list[dict[str, Any]]:
    try:
        document = json.loads(body_text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid JSON: {exc}") from exc
    if not isinstance(document, dict) or not isinstance(document.get("items"), list):
        raise ValueError("expected JSON object with an items list")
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


class WorkerContext:
    def __init__(
        self,
        ledger: Ledger,
        run_id: str,
        *,
        memory_advisor: MemoryAdvisor | None = None,
        poll_interval_ms: int = 10,
        fault: str | None = None,
    ) -> None:
        self.ledger = ledger
        self.run_id = run_id
        self.memory_advisor = memory_advisor or OsMemoryAdvisor()
        self.poll_interval_ms = max(1, int(poll_interval_ms))
        self.fault = fault
        self.fault_consumed = False
        self.disk_error: str | None = None
        self.stop_reason: str | None = None
        self.memory_pressure_logged = False
        self.committed_items = 0
        self.failed_items = 0
        self.blocked_items = 0
        self.late_rejected = 0

    def record_storage_error(self, exc: BaseException) -> None:
        if self.disk_error is None:
            self.disk_error = f"{type(exc).__name__}: {exc}"

    def refresh_advice(self) -> Any:
        advice = self.memory_advisor.advise()
        if advice.pressure and not self.memory_pressure_logged:
            try:
                self.ledger.record_memory_pressure(
                    self.run_id,
                    active=True,
                    recommendation=advice.recommended_in_flight,
                    message=advice.message,
                )
            except LedgerError as exc:
                self.record_storage_error(exc)
            else:
                self.memory_pressure_logged = True
        elif not advice.pressure and self.memory_pressure_logged:
            try:
                self.ledger.record_memory_pressure(
                    self.run_id,
                    active=False,
                    recommendation=advice.recommended_in_flight,
                    message=advice.message,
                )
            except LedgerError as exc:
                self.record_storage_error(exc)
            else:
                self.memory_pressure_logged = False
        return advice

    def next_dispatch(self) -> Claimed | ClaimWait | ClaimStop:
        if self.disk_error is not None:
            self.stop_reason = "disk_error"
            return ClaimStop("disk_error")
        advice = self.refresh_advice()
        if self.disk_error is not None:
            self.stop_reason = "disk_error"
            return ClaimStop("disk_error")
        try:
            action = self.ledger.claim_next(
                self.run_id, advice.recommended_in_flight
            )
        except LedgerError as exc:
            self.record_storage_error(exc)
            self.stop_reason = "disk_error"
            return ClaimStop("disk_error")
        if isinstance(action, ClaimStop):
            self.stop_reason = action.reason
        return action

    def _maybe_crash(self, stage: str, attempt_id: str) -> None:
        if self.fault != stage or self.fault_consumed:
            return
        self.fault_consumed = True
        marker = (
            "PHASE1_CRASH "
            + json.dumps(
                {"fault": stage, "attempt_id": attempt_id},
                ensure_ascii=True,
                sort_keys=True,
            )
            + "\n"
        )
        try:
            os.write(1, marker.encode("ascii"))
        except OSError:
            sys.stdout.write(marker)
            sys.stdout.flush()
        os._exit(70)

    def _commit(
        self, attempt_id: str, operation: Callable[[], CommitResult]
    ) -> CommitResult | None:
        self._maybe_crash("before_commit", attempt_id)
        try:
            result = operation()
        except LedgerError as exc:
            self.record_storage_error(exc)
            return None
        if result.accepted:
            # ACK is returned to Scrapy only after this hook and after COMMIT.
            self._maybe_crash("after_commit_before_ack", attempt_id)
        else:
            self.late_rejected += 1
        return result

    def _record_failure(
        self,
        claim: Claimed,
        *,
        kind: str,
        code: str,
        message: str,
        http_status: int | None = None,
        body_text: str = "",
        headers: Mapping[str, str] | None = None,
        content_hash: str | None = None,
    ) -> None:
        result = self._commit(
            claim.attempt_id,
            lambda: self.ledger.commit_failure(
                claim.attempt_id,
                kind=kind,
                code=code,
                message=message,
                http_status=http_status,
                body_preview=body_text,
                headers=_safe_headers(headers or {}),
                content_hash=content_hash,
            ),
        )
        if result is not None and result.accepted:
            self.failed_items += 1

    def handle_response(self, claim: Claimed, response: Any) -> None:
        body = bytes(response.body)
        body_text = body.decode("utf-8", errors="replace")
        headers = _normalized_headers(response.headers)
        status = int(response.status)
        content_hash = hashlib.sha256(body).hexdigest()
        access_reason = classify_access_control(status, body_text, headers)

        if access_reason is not None:
            result = self._commit(
                claim.attempt_id,
                lambda: self.ledger.commit_access_block(
                    claim.attempt_id,
                    reason=access_reason,
                    http_status=status,
                    body_preview=body_text,
                    headers=_safe_headers(headers),
                    content_hash=content_hash,
                ),
            )
            if result is not None and result.accepted:
                self.blocked_items += 1
            return

        if status == 200:
            try:
                rows = _parse_page_rows(body_text)
            except ValueError as exc:
                self._record_failure(
                    claim,
                    kind="parse_error",
                    code="parse_error",
                    message=str(exc),
                    http_status=status,
                    body_text=body_text,
                    headers=headers,
                    content_hash=content_hash,
                )
                return
            result = self._commit(
                claim.attempt_id,
                lambda: self.ledger.commit_success(
                    claim.attempt_id,
                    status_code=status,
                    content_hash=content_hash,
                    rows=rows,
                ),
            )
            if result is not None and result.accepted:
                self.committed_items += 1
            return

        self._record_failure(
            claim,
            kind="http_error",
            code=f"http_{status}",
            message=f"ordinary HTTP failure status {status}",
            http_status=status,
            body_text=body_text,
            headers=headers,
            content_hash=content_hash,
        )

    def handle_network_failure(self, claim: Claimed, failure: Any) -> None:
        failure_type = getattr(getattr(failure, "type", None), "__name__", "NetworkError")
        failure_value = getattr(failure, "value", failure)
        self._record_failure(
            claim,
            kind="network_error",
            code=failure_type,
            message=f"{failure_type}: {failure_value}",
        )


def build_scrapy_settings(initial_concurrency: int, initial_interval_ms: int) -> dict[str, Any]:
    if not 1 <= int(initial_concurrency) <= 16:
        raise ValidationError("initial_concurrency must be 1..16")
    return {
        "BOT_NAME": "opensilk_phase1",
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
        "CONCURRENT_REQUESTS": int(initial_concurrency),
        "CONCURRENT_REQUESTS_PER_DOMAIN": int(initial_concurrency),
        "DOWNLOAD_DELAY": float(initial_interval_ms) / 1000.0,
        "DOWNLOAD_TIMEOUT": 10,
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


def _build_spider_class() -> type:
    import scrapy

    class Phase1LocalHTTPSpider(scrapy.Spider):
        name = "phase1_local_http"

        def __init__(self, context: WorkerContext, **kwargs: Any) -> None:
            super().__init__(**kwargs)
            self.context = context

        async def start(self):
            import asyncio

            while True:
                action = self.context.next_dispatch()
                if isinstance(action, Claimed):
                    yield scrapy.Request(
                        action.url,
                        callback=self.parse,
                        errback=self.errback,
                        dont_filter=True,
                        meta={
                            "handle_httpstatus_all": True,
                            "dont_redirect": True,
                            "dont_retry": True,
                            "phase1_claim": action,
                        },
                        headers={
                            "Accept": "application/json",
                            "User-Agent": USER_AGENT,
                        },
                    )
                elif isinstance(action, ClaimWait):
                    if action.retry_after_ms is not None:
                        wait_ms = min(
                            max(1, action.retry_after_ms),
                            self.context.poll_interval_ms,
                        )
                    else:
                        wait_ms = self.context.poll_interval_ms
                    await asyncio.sleep(wait_ms / 1000.0)
                else:
                    break

        def parse(self, response: Any) -> None:
            claim: Claimed = response.meta["phase1_claim"]
            self.context.handle_response(claim, response)

        def errback(self, failure: Any) -> None:
            request = getattr(failure, "request", None)
            claim = request.meta.get("phase1_claim") if request is not None else None
            if claim is not None:
                self.context.handle_network_failure(claim, failure)

    return Phase1LocalHTTPSpider


def _build_result(
    ledger: Ledger,
    run_id: str,
    *,
    crawler_count: int,
    stop_reason: str | None,
    disk_error: str | None = None,
    fault: str | None = None,
    finalize_error: str | None = None,
) -> dict[str, Any]:
    try:
        summary = ledger.get_run(run_id)
    except LedgerError as exc:
        summary = {
            "run_id": run_id,
            "status": "disk_error",
            "last_error": f"{type(exc).__name__}: {exc}",
        }
    result = dict(summary)
    result.update(
        {
            "run_id": run_id,
            "crawler_count": crawler_count,
            "stop_reason": stop_reason,
            "disk_error": disk_error,
            "fault": fault,
            "crashed": False,
        }
    )
    if finalize_error is not None:
        result["finalize_error"] = finalize_error
    return result


def run_worker(
    db_path: str,
    run_id: str,
    *,
    fault: str | None = None,
    poll_interval_ms: int = 10,
    memory_advisor: MemoryAdvisor | None = None,
) -> dict[str, Any]:
    """Run one worker process segment with exactly one Scrapy crawler."""
    if fault not in (None, "before_commit", "after_commit_before_ack"):
        raise ValidationError(f"unsupported fault hook: {fault}")
    ledger = Ledger(db_path)
    try:
        prepared = ledger.prepare_run(run_id)
        if prepared != "running":
            return _build_result(
                ledger,
                run_id,
                crawler_count=0,
                stop_reason=f"not_started:{prepared}",
                fault=fault,
            )

        context = WorkerContext(
            ledger,
            run_id,
            memory_advisor=memory_advisor or OsMemoryAdvisor(),
            poll_interval_ms=poll_interval_ms,
            fault=fault,
        )
        initial_advice = context.refresh_advice()
        if context.disk_error is not None:
            finalize_error = None
            try:
                ledger.finalize_run(run_id, disk_error=context.disk_error)
            except LedgerError as exc:
                finalize_error = f"{type(exc).__name__}: {exc}"
            return _build_result(
                ledger,
                run_id,
                crawler_count=0,
                stop_reason="disk_error",
                disk_error=context.disk_error,
                fault=fault,
                finalize_error=finalize_error,
            )

        try:
            snapshot = ledger.policy_snapshot(
                run_id, initial_advice.recommended_in_flight
            )
            run_info = ledger.get_run(run_id)
        except LedgerError as exc:
            context.record_storage_error(exc)
            finalize_error = None
            try:
                ledger.finalize_run(run_id, disk_error=context.disk_error)
            except LedgerError as finalize_exc:
                finalize_error = f"{type(finalize_exc).__name__}: {finalize_exc}"
            return _build_result(
                ledger,
                run_id,
                crawler_count=0,
                stop_reason="disk_error",
                disk_error=context.disk_error,
                fault=fault,
                finalize_error=finalize_error,
            )

        if not snapshot:
            status = ledger.finalize_run(run_id)
            return _build_result(
                ledger,
                run_id,
                crawler_count=0,
                stop_reason=f"no_pending:{status}",
                fault=fault,
            )

        positive_limits = [
            decision.in_flight_limit
            for decision in snapshot.values()
            if decision.in_flight_limit > 0
        ]
        initial_concurrency = max(
            1,
            min(
                int(run_info["requested_concurrency"]),
                max(positive_limits) if positive_limits else 1,
            ),
        )
        initial_interval_ms = max(
            (decision.min_interval_ms for decision in snapshot.values()), default=0
        )
        settings = build_scrapy_settings(initial_concurrency, initial_interval_ms)

        from scrapy.crawler import CrawlerProcess

        process = CrawlerProcess(settings)
        spider_cls = _build_spider_class()
        process.crawl(spider_cls, context=context)
        crawler_count = 1
        process.start(stop_after_crawl=True, install_signal_handlers=False)

        finalize_error = None
        if context.disk_error is not None:
            try:
                ledger.finalize_run(run_id, disk_error=context.disk_error)
            except LedgerError as exc:
                finalize_error = f"{type(exc).__name__}: {exc}"
            return _build_result(
                ledger,
                run_id,
                crawler_count=crawler_count,
                stop_reason="disk_error",
                disk_error=context.disk_error,
                fault=fault,
                finalize_error=finalize_error,
            )
        try:
            ledger.finalize_run(run_id)
        except LedgerError as exc:
            context.record_storage_error(exc)
            finalize_error = f"{type(exc).__name__}: {exc}"
            return _build_result(
                ledger,
                run_id,
                crawler_count=crawler_count,
                stop_reason="disk_error",
                disk_error=context.disk_error,
                fault=fault,
                finalize_error=finalize_error,
            )
        return _build_result(
            ledger,
            run_id,
            crawler_count=crawler_count,
            stop_reason=context.stop_reason or "crawler_closed",
            fault=fault,
        )
    finally:
        ledger.close()