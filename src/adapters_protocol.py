# -*- coding: utf-8 -*-
"""OpenSilk O0 Python-side Execution Adapter Protocols (`docs/PRD.md` §5.6).

Python `.venv` workers strictly handle scraping execution (Scrapy / Playwright),
complex file exports (XLSX), and M2 AI Agent orchestration (LangGraph / browser-use
/ Crawl4AI). Core business SQLite CRUD belongs exclusively to Rust `rusqlite`.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol, runtime_checkable


@dataclass(frozen=True)
class BrowserRuntimeOptions:
    """Sanitized runtime options passed from Rust to Python browser drivers."""

    headless: bool = True
    user_agent: str | None = None
    disable_images: bool = False
    block_ads: bool = False
    timeout_ms: int = 15_000
    storage_state_path: str | None = None
    proxy_url: str | None = None  # Never logged in plaintext


@dataclass(frozen=True)
class AiBudgetGuard:
    """Hard M2 Compile-to-DSL guardrails (`docs/PRD.md` §5.4)."""

    read_only_actions_only: bool = True
    redact_sensitive_context: bool = True


@dataclass(frozen=True)
class ExportArtifact:
    format: str
    paths: list[str] = field(default_factory=list)
    row_count: int = 0


@runtime_checkable
class BrowserDriverProtocol(Protocol):
    """Python adapter boundary for Playwright / Scrapy page execution."""

    def probe(self) -> dict[str, Any]: ...

    def dry_run(self, dsl: dict[str, Any], sample_html: str, resume_offset: int = 0) -> dict[str, Any]: ...

    def live_run(
        self,
        dsl: dict[str, Any],
        options: BrowserRuntimeOptions | None = None,
    ) -> dict[str, Any]: ...


@runtime_checkable
class AiProviderProtocol(Protocol):
    """Python adapter boundary for M2 BYOK LLM & Compile-to-DSL Agent."""

    def compile_to_dsl(
        self,
        target_url: str,
        instruction: str,
        budget: AiBudgetGuard,
    ) -> dict[str, Any]: ...

    def diagnose_and_repair(
        self,
        dsl: dict[str, Any],
        sample_html: str,
        failure_summary: str,
        budget: AiBudgetGuard,
    ) -> dict[str, Any]: ...


@runtime_checkable
class ExporterProtocol(Protocol):
    """Python adapter boundary for complex binary/template exports (e.g. XLSX)."""

    def supported_formats(self) -> tuple[str, ...]: ...

    def export_rows(
        self,
        fmt: str,
        target_path: str,
        columns: list[str],
        rows: list[list[Any]],
    ) -> ExportArtifact: ...
