"""SQLite run ledger and unit state machine for Phase 1 local HTTP collection.

The public Ledger API and transaction/recovery invariants live here; atomic
commit operations, separate controls, and read models live in sibling modules
to keep every file below the project's line-count limit.
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator, Mapping, Sequence

from . import ledger_commits, ledger_controls, ledger_reads
from .errors import (
    LedgerReadError,
    LedgerWriteError,
    PlanFreezeMismatch,
    PolicyError,
    RunNotFound,
)
from .ledger_types import ClaimResult, ClaimStop, ClaimWait, Claimed, CommitResult
from .ledger_util import canonical_json, is_int
from .ledger_util import now_ms as _now_ms
from .models import Plan
from .policy import PolicyDecision, resolve_policy

SCHEMA_PATH = Path(__file__).resolve().parents[2] / "contracts" / "schema.sql"


class Ledger:
    """One short-transaction-at-a-time local ledger.

    A work unit moves pending -> leased -> committed | failed | needs_human.
    Crash recovery only turns uncommitted `leased` attempts into `pending`;
    committed results, failures, and access blocks are preserved.
    """

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            self._conn = sqlite3.connect(
                str(self.db_path),
                timeout=30.0,
                isolation_level=None,
                check_same_thread=False,
            )
            self._conn.row_factory = sqlite3.Row
            self._conn.execute("PRAGMA busy_timeout=30000")
            self._conn.execute("PRAGMA foreign_keys=ON")
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=FULL")
            self._conn.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
        except (sqlite3.Error, OSError) as exc:
            raise LedgerWriteError(f"open/initialize ledger failed: {exc}") from exc

    def close(self) -> None:
        try:
            self._conn.close()
        except sqlite3.Error:
            pass

    def __enter__(self) -> "Ledger":
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    @contextmanager
    def _write_tx(self, op: str) -> Iterator[sqlite3.Connection]:
        try:
            self._conn.execute("BEGIN IMMEDIATE")
        except sqlite3.Error as exc:
            raise LedgerWriteError(f"{op}: begin failed: {exc}") from exc
        try:
            yield self._conn
        except LedgerWriteError:
            self._safe_rollback()
            raise
        except sqlite3.Error as exc:
            self._safe_rollback()
            raise LedgerWriteError(f"{op}: {exc}") from exc
        except Exception:
            self._safe_rollback()
            raise
        else:
            try:
                self._conn.execute("COMMIT")
            except sqlite3.Error as exc:
                self._safe_rollback()
                raise LedgerWriteError(f"{op}: commit failed: {exc}") from exc

    def _safe_rollback(self) -> None:
        try:
            self._conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass

    def _read(self, op: str, fn: Any) -> Any:
        try:
            return fn(self._conn)
        except sqlite3.Error as exc:
            raise LedgerReadError(f"{op}: {exc}") from exc

    @staticmethod
    def _require_run(conn: sqlite3.Connection, run_id: str) -> sqlite3.Row:
        row = conn.execute(
            "SELECT * FROM phase1_runs WHERE run_id = ?", (run_id,)
        ).fetchone()
        if row is None:
            raise RunNotFound(f"unknown run_id: {run_id}")
        return row

    @staticmethod
    def _event(
        conn: sqlite3.Connection,
        run_id: str,
        kind: str,
        ts_ms: int,
        *,
        item_id: str | None = None,
        attempt_id: str | None = None,
        payload: Mapping[str, Any] | None = None,
    ) -> None:
        conn.execute(
            """
            INSERT INTO phase1_run_events
              (run_id, ts_ms, kind, item_id, attempt_id, payload_json)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                run_id,
                ts_ms,
                kind,
                item_id,
                attempt_id,
                canonical_json(dict(payload or {})),
            ),
        )

    @staticmethod
    def _item_counts(conn: sqlite3.Connection, run_id: str) -> dict[str, int]:
        counts = {
            "pending": 0,
            "leased": 0,
            "committed": 0,
            "failed": 0,
            "needs_human": 0,
        }
        rows = conn.execute(
            """
            SELECT state, COUNT(*) AS n FROM phase1_items
            WHERE run_id = ? GROUP BY state
            """,
            (run_id,),
        ).fetchall()
        for row in rows:
            counts[str(row["state"])] = int(row["n"])
        return counts

    @staticmethod
    def _unresolved_blocks(conn: sqlite3.Connection) -> set[str]:
        rows = conn.execute(
            "SELECT site_key FROM phase1_site_blocks WHERE resolved_at_ms IS NULL"
        ).fetchall()
        return {str(row["site_key"]) for row in rows}

    @staticmethod
    def _recover_conn(conn: sqlite3.Connection, run_id: str, now: int) -> int:
        rows = conn.execute(
            """
            SELECT attempt_id, item_id, attempt_no
            FROM phase1_attempts
            WHERE run_id = ? AND state = 'leased'
            ORDER BY item_id, attempt_no
            """,
            (run_id,),
        ).fetchall()
        for row in rows:
            attempt_id = str(row["attempt_id"])
            item_id = str(row["item_id"])
            conn.execute(
                """
                UPDATE phase1_attempts
                SET state = 'abandoned', completed_at_ms = ?,
                    error_code = 'recovered_uncommitted',
                    error_message = 'recovered before commit after worker restart'
                WHERE attempt_id = ? AND state = 'leased'
                """,
                (now, attempt_id),
            )
            conn.execute(
                "DELETE FROM phase1_site_leases WHERE attempt_id = ?", (attempt_id,)
            )
            conn.execute(
                """
                UPDATE phase1_items
                SET state = 'pending', current_attempt_id = NULL, updated_at_ms = ?
                WHERE run_id = ? AND item_id = ? AND state = 'leased'
                  AND current_attempt_id = ?
                """,
                (now, run_id, item_id, attempt_id),
            )
            Ledger._event(
                conn,
                run_id,
                "recovered_uncommitted",
                now,
                item_id=item_id,
                attempt_id=attempt_id,
                payload={"attempt_no": int(row["attempt_no"])},
            )
        return len(rows)

    # ------------------------------------------------------------------ runs

    def create_run(self, plan: Plan) -> bool:
        """Freeze a plan. Returns True if created, False for identical replay."""
        now = _now_ms()
        with self._write_tx("create_run") as conn:
            existing = conn.execute(
                "SELECT flow_version, plan_hash FROM phase1_runs WHERE run_id = ?",
                (plan.run_id,),
            ).fetchone()
            if existing is not None:
                if (
                    existing["flow_version"] != plan.flow_version
                    or existing["plan_hash"] != plan.plan_hash
                ):
                    raise PlanFreezeMismatch(
                        f"run {plan.run_id} is frozen to flow={existing['flow_version']} "
                        f"hash={existing['plan_hash']}, got flow={plan.flow_version} "
                        f"hash={plan.plan_hash}"
                    )
                return False
            accel = 1 if plan.acceleration_eligible else 0
            conn.execute(
                """
                INSERT INTO phase1_runs
                  (run_id, flow_version, plan_hash, plan_json, requested_concurrency,
                   status, pause_requested, cancel_requested, acceleration_enabled,
                   acceleration_ever_enabled, created_at_ms, updated_at_ms)
                VALUES (?, ?, ?, ?, ?, 'ready', 0, 0, ?, ?, ?, ?)
                """,
                (
                    plan.run_id,
                    plan.flow_version,
                    plan.plan_hash,
                    plan.canonical_json,
                    plan.requested_concurrency,
                    accel,
                    accel,
                    now,
                    now,
                ),
            )
            conn.executemany(
                """
                INSERT INTO phase1_items
                  (run_id, input_index, item_id, url, site_key, state, updated_at_ms)
                VALUES (?, ?, ?, ?, ?, 'pending', ?)
                """,
                [
                    (
                        plan.run_id,
                        item.input_index,
                        item.item_id,
                        item.url,
                        item.site_key,
                        now,
                    )
                    for item in plan.items
                ],
            )
            self._event(
                conn,
                plan.run_id,
                "run_created",
                now,
                payload={
                    "flow_version": plan.flow_version,
                    "plan_hash": plan.plan_hash,
                    "input_count": len(plan.items),
                    "requested_concurrency": plan.requested_concurrency,
                    "acceleration_eligible": plan.acceleration_eligible,
                },
            )
            return True

    def prepare_run(self, run_id: str) -> str:
        """Recover crash-left leases and mark a resumable run as running."""
        now = _now_ms()
        with self._write_tx("prepare_run") as conn:
            run = self._require_run(conn, run_id)
            status = str(run["status"])
            if status in (
                "paused",
                "cancelled",
                "completed",
                "completed_with_failures",
                "blocked_needs_human",
            ):
                return status
            recovered = self._recover_conn(conn, run_id, now)
            conn.execute(
                """
                UPDATE phase1_runs
                SET status = 'running', last_error = NULL, finalized_at_ms = NULL,
                    updated_at_ms = ?
                WHERE run_id = ?
                """,
                (now, run_id),
            )
            self._event(
                conn,
                run_id,
                "run_started",
                now,
                payload={"recovered_uncommitted": recovered},
            )
            return "running"

    def recover_run(self, run_id: str) -> int:
        now = _now_ms()
        with self._write_tx("recover_run") as conn:
            self._require_run(conn, run_id)
            return self._recover_conn(conn, run_id, now)

    # ---------------------------------------------------------------- claims

    def claim_next(
        self,
        run_id: str,
        memory_recommendation: int,
        now_ms: int | None = None,
    ) -> ClaimResult:
        """Atomically claim the next uncommitted, quota-eligible pending item."""
        if not is_int(memory_recommendation) or not 0 <= memory_recommendation <= 16:
            raise PolicyError("memory_recommendation must be an integer between 0 and 16")
        now = _now_ms() if now_ms is None else int(now_ms)
        with self._write_tx("claim_next") as conn:
            run = self._require_run(conn, run_id)
            status = str(run["status"])
            if int(run["cancel_requested"]) or status == "cancelled":
                return ClaimStop("cancelled")
            if int(run["pause_requested"]) or status == "paused":
                return ClaimStop("paused")
            if status in ("completed", "completed_with_failures", "blocked_needs_human"):
                return ClaimStop(status)
            if status not in ("ready", "running"):
                return ClaimStop(status)

            try:
                plan = Plan.from_dict(json.loads(str(run["plan_json"])))
            except Exception as exc:
                raise PlanFreezeMismatch(f"stored frozen plan is invalid: {exc}") from exc

            pending = conn.execute(
                """
                SELECT item_id, input_index, url, site_key
                FROM phase1_items
                WHERE run_id = ? AND state = 'pending'
                ORDER BY input_index
                """,
                (run_id,),
            ).fetchall()
            if not pending:
                return ClaimStop("no_pending")
            unresolved = self._unresolved_blocks(conn)
            if all(str(row["site_key"]) in unresolved for row in pending):
                return ClaimStop("site_blocked")

            run_cap = min(int(run["requested_concurrency"]), memory_recommendation)
            if run_cap <= 0:
                return ClaimWait("memory_pressure", None)
            active_run = int(
                conn.execute(
                    "SELECT COUNT(*) AS n FROM phase1_site_leases WHERE run_id = ?",
                    (run_id,),
                ).fetchone()["n"]
            )
            if active_run >= run_cap:
                return ClaimWait("quota", None)

            cross_quotas = {
                str(row["site_key"]): {
                    "max_in_flight": int(row["max_in_flight"]),
                    "min_interval_ms": int(row["min_interval_ms"]),
                }
                for row in conn.execute(
                    "SELECT site_key, max_in_flight, min_interval_ms FROM phase1_site_quotas"
                ).fetchall()
            }
            wait_untils: list[int] = []
            saw_positive_policy = False

            for item in pending:
                site_key = str(item["site_key"])
                if site_key in unresolved:
                    continue
                try:
                    decision = resolve_policy(
                        int(run["requested_concurrency"]),
                        plan.site_rule(site_key),
                        cross_quotas.get(site_key),
                        memory_recommendation,
                        bool(int(run["acceleration_enabled"])),
                    )
                except Exception as exc:
                    raise PlanFreezeMismatch(f"stored plan policy is invalid: {exc}") from exc
                if decision.in_flight_limit <= 0:
                    continue
                saw_positive_policy = True
                active_site = int(
                    conn.execute(
                        "SELECT COUNT(*) AS n FROM phase1_site_leases WHERE site_key = ?",
                        (site_key,),
                    ).fetchone()["n"]
                )
                if active_site >= decision.in_flight_limit:
                    continue
                dispatch = conn.execute(
                    "SELECT last_start_ms FROM phase1_site_dispatch WHERE site_key = ?",
                    (site_key,),
                ).fetchone()
                if dispatch is not None and dispatch["last_start_ms"] is not None:
                    ready_at = int(dispatch["last_start_ms"]) + decision.min_interval_ms
                    if now < ready_at:
                        wait_untils.append(ready_at)
                        continue

                item_id = str(item["item_id"])
                attempt_no = int(
                    conn.execute(
                        """
                        SELECT COALESCE(MAX(attempt_no), 0) + 1 AS n
                        FROM phase1_attempts WHERE run_id = ? AND item_id = ?
                        """,
                        (run_id, item_id),
                    ).fetchone()["n"]
                )
                attempt_id = f"{run_id}/{item_id}#{attempt_no}"
                lease_id = f"lease:{attempt_id}"
                conn.execute(
                    """
                    UPDATE phase1_items
                    SET state = 'leased', current_attempt_id = ?, updated_at_ms = ?
                    WHERE run_id = ? AND item_id = ? AND state = 'pending'
                    """,
                    (attempt_id, now, run_id, item_id),
                )
                conn.execute(
                    """
                    INSERT INTO phase1_attempts
                      (attempt_id, run_id, item_id, attempt_no, state, claimed_at_ms)
                    VALUES (?, ?, ?, ?, 'leased', ?)
                    """,
                    (attempt_id, run_id, item_id, attempt_no, now),
                )
                conn.execute(
                    """
                    INSERT INTO phase1_site_leases
                      (lease_id, site_key, run_id, item_id, attempt_id, acquired_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (lease_id, site_key, run_id, item_id, attempt_id, now),
                )
                conn.execute(
                    """
                    INSERT INTO phase1_site_dispatch(site_key, last_start_ms, updated_at_ms)
                    VALUES (?, ?, ?)
                    ON CONFLICT(site_key) DO UPDATE SET
                      last_start_ms = excluded.last_start_ms,
                      updated_at_ms = excluded.updated_at_ms
                    """,
                    (site_key, now, now),
                )
                self._event(
                    conn,
                    run_id,
                    "claimed",
                    now,
                    item_id=item_id,
                    attempt_id=attempt_id,
                    payload={
                        "site_key": site_key,
                        "input_index": int(item["input_index"]),
                        "attempt_no": attempt_no,
                        "policy": decision.to_dict(),
                    },
                )
                conn.execute(
                    "UPDATE phase1_runs SET updated_at_ms = ? WHERE run_id = ?",
                    (now, run_id),
                )
                return Claimed(
                    run_id=run_id,
                    item_id=item_id,
                    input_index=int(item["input_index"]),
                    attempt_id=attempt_id,
                    attempt_no=attempt_no,
                    site_key=site_key,
                    url=str(item["url"]),
                    policy=decision,
                )

            if not saw_positive_policy:
                return ClaimWait("memory_pressure", None)
            retry_after = max(0, min(wait_untils) - now) if wait_untils else None
            return ClaimWait("quota", retry_after)

    # --------------------------------------------------------------- commits

    def commit_success(
        self,
        attempt_id: str,
        *,
        status_code: int,
        content_hash: str,
        rows: Sequence[Mapping[str, Any]],
        now_ms: int | None = None,
    ) -> CommitResult:
        return ledger_commits.commit_success(
            self,
            attempt_id,
            status_code=status_code,
            content_hash=content_hash,
            rows=rows,
            now_ms=now_ms,
        )

    def commit_failure(
        self,
        attempt_id: str,
        *,
        kind: str,
        code: str,
        message: str,
        http_status: int | None = None,
        body_preview: str = "",
        headers: Mapping[str, Any] | None = None,
        content_hash: str | None = None,
        now_ms: int | None = None,
    ) -> CommitResult:
        return ledger_commits.commit_failure(
            self,
            attempt_id,
            kind=kind,
            code=code,
            message=message,
            http_status=http_status,
            body_preview=body_preview,
            headers=headers,
            content_hash=content_hash,
            now_ms=now_ms,
        )

    def commit_access_block(
        self,
        attempt_id: str,
        *,
        reason: str,
        http_status: int,
        body_preview: str = "",
        headers: Mapping[str, Any] | None = None,
        content_hash: str | None = None,
        now_ms: int | None = None,
    ) -> CommitResult:
        return ledger_commits.commit_access_block(
            self,
            attempt_id,
            reason=reason,
            http_status=http_status,
            body_preview=body_preview,
            headers=headers,
            content_hash=content_hash,
            now_ms=now_ms,
        )

    # --------------------------------------------------------------- controls

    def pause_run(self, run_id: str) -> bool:
        return ledger_controls.pause_run(self, run_id)

    def resume_run(self, run_id: str) -> bool:
        return ledger_controls.resume_run(self, run_id)

    def cancel_run(self, run_id: str) -> bool:
        """Explicit stop_task: stop new dispatch, keep in-flight commits valid."""
        return ledger_controls.cancel_run(self, run_id)

    def stop_acceleration(self, run_id: str) -> bool:
        """Separate semantic: restore baseline quota without pausing/stopping."""
        return ledger_controls.stop_acceleration(self, run_id)

    def set_cross_task_quota(
        self, site_key: str, *, max_in_flight: int, min_interval_ms: int
    ) -> None:
        ledger_controls.set_cross_task_quota(
            self,
            site_key,
            max_in_flight=max_in_flight,
            min_interval_ms=min_interval_ms,
        )

    def clear_cross_task_quota(self, site_key: str) -> None:
        ledger_controls.clear_cross_task_quota(self, site_key)

    def record_memory_pressure(
        self, run_id: str, *, active: bool, recommendation: int, message: str
    ) -> None:
        ledger_controls.record_memory_pressure(
            self,
            run_id,
            active=active,
            recommendation=recommendation,
            message=message,
        )

    def resolve_site_block(self, site_key: str, *, note: str = "manual") -> bool:
        """Manual-only resolution. Nothing calls this automatically."""
        return ledger_controls.resolve_site_block(self, site_key, note=note)

    def reopen_blocked_run(self, run_id: str) -> bool:
        """Manual explicit resume path after an operator resolves the site block."""
        return ledger_controls.reopen_blocked_run(self, run_id)

    def finalize_run(self, run_id: str, *, disk_error: str | None = None) -> str:
        return ledger_controls.finalize_run(self, run_id, disk_error=disk_error)

    # ----------------------------------------------------------------- reads

    def policy_snapshot(
        self, run_id: str, memory_recommendation: int
    ) -> dict[str, PolicyDecision]:
        return ledger_reads.policy_snapshot(self, run_id, memory_recommendation)

    def get_run(self, run_id: str) -> dict[str, Any]:
        return ledger_reads.get_run(self, run_id)

    def fetch_output(self, run_id: str, *, dedupe: bool = True) -> list[dict[str, Any]]:
        return ledger_reads.fetch_output(self, run_id, dedupe=dedupe)

    def fetch_failures(self, run_id: str) -> list[dict[str, Any]]:
        return ledger_reads.fetch_failures(self, run_id)

    def get_events(self, run_id: str) -> list[dict[str, Any]]:
        return ledger_reads.get_events(self, run_id)

    def get_attempt(self, attempt_id: str) -> dict[str, Any] | None:
        return ledger_reads.get_attempt(self, attempt_id)

    def get_site_block(self, site_key: str) -> dict[str, Any] | None:
        return ledger_reads.get_site_block(self, site_key)

    def count_active_leases(
        self, run_id: str | None = None, site_key: str | None = None
    ) -> int:
        return ledger_reads.count_active_leases(self, run_id=run_id, site_key=site_key)


__all__ = [
    "ClaimResult",
    "ClaimStop",
    "ClaimWait",
    "Claimed",
    "CommitResult",
    "Ledger",
]