"""Result value types shared by Phase 1 ledger modules."""

from __future__ import annotations

from dataclasses import dataclass

from .policy import PolicyDecision


@dataclass(frozen=True)
class Claimed:
    run_id: str
    item_id: str
    input_index: int
    attempt_id: str
    attempt_no: int
    site_key: str
    url: str
    policy: PolicyDecision


@dataclass(frozen=True)
class ClaimWait:
    reason: str
    retry_after_ms: int | None


@dataclass(frozen=True)
class ClaimStop:
    reason: str


ClaimResult = Claimed | ClaimWait | ClaimStop


@dataclass(frozen=True)
class CommitResult:
    accepted: bool
    ack: bool
    reason: str
    attempt_id: str
    committed_rows: int = 0