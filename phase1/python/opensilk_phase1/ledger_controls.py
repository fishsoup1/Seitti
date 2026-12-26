"""Run controls, manual block resolution, and finalization for Phase 1."""

from __future__ import annotations

from typing import TYPE_CHECKING

from .errors import InvalidStateError, ValidationError
from .ledger_util import is_int, now_ms as current_now_ms
from .models import validate_loopback_url

if TYPE_CHECKING:
    from .ledger import Ledger


def pause_run(ledger: "Ledger", run_id: str) -> bool:
    now = current_now_ms()
    with ledger._write_tx("pause_run") as conn:
        run = ledger._require_run(conn, run_id)
        status = str(run["status"])
        if status == "paused":
            return False
        if status not in ("ready", "running") or int(run["cancel_requested"]):
            raise InvalidStateError(f"cannot pause run in status {status}")
        conn.execute(
            """
            UPDATE phase1_runs
            SET pause_requested = 1, status = 'paused', updated_at_ms = ?
            WHERE run_id = ?
            """,
            (now, run_id),
        )
        ledger._event(conn, run_id, "pause_requested", now)
        return True


def resume_run(ledger: "Ledger", run_id: str) -> bool:
    now = current_now_ms()
    with ledger._write_tx("resume_run") as conn:
        run = ledger._require_run(conn, run_id)
        status = str(run["status"])
        if status == "cancelled" or int(run["cancel_requested"]):
            raise InvalidStateError("cancelled run cannot be resumed")
        if status != "paused":
            raise InvalidStateError(f"run is not paused (status={status})")
        conn.execute(
            """
            UPDATE phase1_runs
            SET pause_requested = 0, status = 'ready', updated_at_ms = ?
            WHERE run_id = ?
            """,
            (now, run_id),
        )
        ledger._event(conn, run_id, "resumed", now)
        return True


def cancel_run(ledger: "Ledger", run_id: str) -> bool:
    """Explicit stop_task: stop new dispatch, keep in-flight commits valid."""
    now = current_now_ms()
    with ledger._write_tx("cancel_run") as conn:
        run = ledger._require_run(conn, run_id)
        status = str(run["status"])
        if status == "cancelled":
            return False
        if status in ("completed", "completed_with_failures"):
            raise InvalidStateError(f"cannot cancel completed run (status={status})")
        conn.execute(
            """
            UPDATE phase1_runs
            SET cancel_requested = 1, pause_requested = 0, status = 'cancelled',
                updated_at_ms = ?
            WHERE run_id = ?
            """,
            (now, run_id),
        )
        ledger._event(conn, run_id, "stop_task", now)
        return True


def stop_acceleration(ledger: "Ledger", run_id: str) -> bool:
    """Separate semantic: restore baseline quota without pausing/stopping."""
    now = current_now_ms()
    with ledger._write_tx("stop_acceleration") as conn:
        run = ledger._require_run(conn, run_id)
        if not int(run["acceleration_enabled"]):
            return False
        conn.execute(
            """
            UPDATE phase1_runs
            SET acceleration_enabled = 0, updated_at_ms = ?
            WHERE run_id = ?
            """,
            (now, run_id),
        )
        ledger._event(
            conn,
            run_id,
            "acceleration_stopped",
            now,
            payload={"status_unchanged": str(run["status"])},
        )
        return True


def set_cross_task_quota(
    ledger: "Ledger",
    site_key: str,
    *,
    max_in_flight: int,
    min_interval_ms: int,
) -> None:
    canonical = validate_loopback_url(site_key)
    if canonical != site_key:
        raise ValidationError("site_key must be canonical loopback origin")
    if not is_int(max_in_flight) or not 1 <= max_in_flight <= 16:
        raise ValidationError("max_in_flight must be 1..16")
    if not is_int(min_interval_ms) or min_interval_ms < 0:
        raise ValidationError("min_interval_ms must be >= 0")
    now = current_now_ms()
    with ledger._write_tx("set_cross_task_quota") as conn:
        conn.execute(
            """
            INSERT INTO phase1_site_quotas
              (site_key, max_in_flight, min_interval_ms, updated_at_ms)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(site_key) DO UPDATE SET
              max_in_flight = excluded.max_in_flight,
              min_interval_ms = excluded.min_interval_ms,
              updated_at_ms = excluded.updated_at_ms
            """,
            (site_key, max_in_flight, min_interval_ms, now),
        )


def clear_cross_task_quota(ledger: "Ledger", site_key: str) -> None:
    with ledger._write_tx("clear_cross_task_quota") as conn:
        conn.execute("DELETE FROM phase1_site_quotas WHERE site_key = ?", (site_key,))


def record_memory_pressure(
    ledger: "Ledger",
    run_id: str,
    *,
    active: bool,
    recommendation: int,
    message: str,
) -> None:
    if not isinstance(active, bool):
        raise ValidationError("active must be boolean")
    now = current_now_ms()
    with ledger._write_tx("record_memory_pressure") as conn:
        ledger._require_run(conn, run_id)
        ledger._event(
            conn,
            run_id,
            "memory_pressure" if active else "memory_pressure_cleared",
            now,
            payload={
                "recommendation": int(recommendation),
                "message": str(message)[:512],
            },
        )
        conn.execute(
            "UPDATE phase1_runs SET updated_at_ms = ? WHERE run_id = ?",
            (now, run_id),
        )


def resolve_site_block(ledger: "Ledger", site_key: str, *, note: str = "manual") -> bool:
    """Manual-only resolution. Nothing calls this automatically."""
    now = current_now_ms()
    with ledger._write_tx("resolve_site_block") as conn:
        cur = conn.execute(
            """
            UPDATE phase1_site_blocks
            SET resolved_at_ms = ?, resolved_note = ?
            WHERE site_key = ? AND resolved_at_ms IS NULL
            """,
            (now, note, site_key),
        )
        return cur.rowcount > 0


def reopen_blocked_run(ledger: "Ledger", run_id: str) -> bool:
    """Manual explicit resume path after an operator resolves the site block."""
    now = current_now_ms()
    with ledger._write_tx("reopen_blocked_run") as conn:
        run = ledger._require_run(conn, run_id)
        if str(run["status"]) != "blocked_needs_human":
            raise InvalidStateError(
                f"run is not blocked_needs_human (status={run['status']})"
            )
        pending_sites = {
            str(row["site_key"])
            for row in conn.execute(
                """
                SELECT DISTINCT site_key FROM phase1_items
                WHERE run_id = ? AND state = 'pending'
                """,
                (run_id,),
            ).fetchall()
        }
        if pending_sites & ledger._unresolved_blocks(conn):
            raise InvalidStateError("site block is still unresolved")
        conn.execute(
            """
            UPDATE phase1_runs
            SET status = 'ready', pause_requested = 0, updated_at_ms = ?
            WHERE run_id = ?
            """,
            (now, run_id),
        )
        ledger._event(conn, run_id, "reopened_after_human", now)
        return True


def finalize_run(ledger: "Ledger", run_id: str, *, disk_error: str | None = None) -> str:
    now = current_now_ms()
    with ledger._write_tx("finalize_run") as conn:
        run = ledger._require_run(conn, run_id)
        if disk_error:
            conn.execute(
                """
                UPDATE phase1_runs
                SET status = 'disk_error', last_error = ?, finalized_at_ms = NULL,
                    updated_at_ms = ?
                WHERE run_id = ?
                """,
                (str(disk_error), now, run_id),
            )
            ledger._event(
                conn,
                run_id,
                "disk_error",
                now,
                payload={"error": str(disk_error)[:1024]},
            )
            return "disk_error"
        counts = ledger._item_counts(conn, run_id)
        status = str(run["status"])
        if int(run["cancel_requested"]) or status == "cancelled":
            new_status = "cancelled"
        elif int(run["pause_requested"]) or status == "paused":
            new_status = "paused"
        elif counts["pending"] == 0 and counts["leased"] == 0:
            if counts["needs_human"] > 0:
                new_status = "blocked_needs_human"
            elif counts["failed"] > 0:
                new_status = "completed_with_failures"
            else:
                new_status = "completed"
        elif counts["pending"] > 0:
            pending_sites = {
                str(row["site_key"])
                for row in conn.execute(
                    """
                    SELECT DISTINCT site_key FROM phase1_items
                    WHERE run_id = ? AND state = 'pending'
                    """,
                    (run_id,),
                ).fetchall()
            }
            if pending_sites <= ledger._unresolved_blocks(conn):
                new_status = "blocked_needs_human"
            else:
                new_status = "ready"
        else:
            new_status = "running"
        terminal = {
            "completed",
            "completed_with_failures",
            "blocked_needs_human",
            "cancelled",
        }
        finalized = now if new_status in terminal else None
        conn.execute(
            """
            UPDATE phase1_runs
            SET status = ?, updated_at_ms = ?, finalized_at_ms = ?
            WHERE run_id = ?
            """,
            (new_status, now, finalized, run_id),
        )
        ledger._event(
            conn,
            run_id,
            "run_finalized",
            now,
            payload={"status": new_status, "counts": counts},
        )
        return new_status