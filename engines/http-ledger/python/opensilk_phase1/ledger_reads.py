"""Read models and policy snapshots for the Phase 1 SQLite ledger."""

from __future__ import annotations

import json
import sqlite3
from typing import TYPE_CHECKING, Any

from .errors import PolicyError
from .ledger_util import is_int
from .models import Plan
from .policy import PolicyDecision, resolve_policy

if TYPE_CHECKING:
    from .ledger import Ledger


def policy_snapshot(
    ledger: "Ledger", run_id: str, memory_recommendation: int
) -> dict[str, PolicyDecision]:
    if not is_int(memory_recommendation) or not 0 <= memory_recommendation <= 16:
        raise PolicyError("memory_recommendation must be an integer between 0 and 16")

    def _query(conn: sqlite3.Connection) -> dict[str, PolicyDecision]:
        run = ledger._require_run(conn, run_id)
        plan = Plan.from_dict(json.loads(str(run["plan_json"])))
        pending_sites = [
            str(row["site_key"])
            for row in conn.execute(
                """
                SELECT DISTINCT site_key FROM phase1_items
                WHERE run_id = ? AND state = 'pending' ORDER BY site_key
                """,
                (run_id,),
            ).fetchall()
        ]
        cross = {
            str(row["site_key"]): {
                "max_in_flight": int(row["max_in_flight"]),
                "min_interval_ms": int(row["min_interval_ms"]),
            }
            for row in conn.execute(
                "SELECT site_key, max_in_flight, min_interval_ms FROM phase1_site_quotas"
            ).fetchall()
        }
        decisions: dict[str, PolicyDecision] = {}
        for site_key in pending_sites:
            decisions[site_key] = resolve_policy(
                int(run["requested_concurrency"]),
                plan.site_rule(site_key),
                cross.get(site_key),
                memory_recommendation,
                bool(int(run["acceleration_enabled"])),
            )
        return decisions

    return ledger._read("policy_snapshot", _query)


def get_run(ledger: "Ledger", run_id: str) -> dict[str, Any]:
    def _query(conn: sqlite3.Connection) -> dict[str, Any]:
        run = ledger._require_run(conn, run_id)
        counts = ledger._item_counts(conn, run_id)
        raw_results = int(
            conn.execute(
                "SELECT COUNT(*) AS n FROM phase1_results WHERE run_id = ?",
                (run_id,),
            ).fetchone()["n"]
        )
        output_rows = int(
            conn.execute(
                "SELECT COUNT(*) AS n FROM phase1_output_rows WHERE run_id = ?",
                (run_id,),
            ).fetchone()["n"]
        )
        run_sites = {
            str(row["site_key"])
            for row in conn.execute(
                "SELECT DISTINCT site_key FROM phase1_items WHERE run_id = ?",
                (run_id,),
            ).fetchall()
        }
        unresolved = sorted(run_sites & ledger._unresolved_blocks(conn))
        return {
            "run_id": str(run["run_id"]),
            "flow_version": str(run["flow_version"]),
            "plan_hash": str(run["plan_hash"]),
            "requested_concurrency": int(run["requested_concurrency"]),
            "status": str(run["status"]),
            "pause_requested": bool(int(run["pause_requested"])),
            "cancel_requested": bool(int(run["cancel_requested"])),
            "acceleration_enabled": bool(int(run["acceleration_enabled"])),
            "acceleration_ever_enabled": bool(int(run["acceleration_ever_enabled"])),
            "last_error": run["last_error"],
            "created_at_ms": int(run["created_at_ms"]),
            "updated_at_ms": int(run["updated_at_ms"]),
            "finalized_at_ms": run["finalized_at_ms"],
            **counts,
            "raw_result_count": raw_results,
            "output_count": output_rows,
            "unresolved_blocks": unresolved,
        }

    return ledger._read("get_run", _query)


def fetch_output(ledger: "Ledger", run_id: str, *, dedupe: bool = True) -> list[dict[str, Any]]:
    view = "phase1_output_rows" if dedupe else "phase1_results"

    def _query(conn: sqlite3.Connection) -> list[dict[str, Any]]:
        rows = conn.execute(
            f"""
            SELECT run_id, item_id, attempt_id, input_index, page_order,
                   row_index, business_key, external_id, name, payload_json
            FROM {view}
            WHERE run_id = ?
            ORDER BY input_index, page_order, row_index
            """,
            (run_id,),
        ).fetchall()
        result = []
        for row in rows:
            result.append(
                {
                    "run_id": str(row["run_id"]),
                    "item_id": str(row["item_id"]),
                    "attempt_id": str(row["attempt_id"]),
                    "input_index": int(row["input_index"]),
                    "page_order": int(row["page_order"]),
                    "row_index": int(row["row_index"]),
                    "business_key": row["business_key"],
                    "external_id": row["external_id"],
                    "name": row["name"],
                    "payload": json.loads(str(row["payload_json"])),
                }
            )
        return result

    return ledger._read("fetch_output", _query)


def fetch_failures(ledger: "Ledger", run_id: str) -> list[dict[str, Any]]:
    def _query(conn: sqlite3.Connection) -> list[dict[str, Any]]:
        rows = conn.execute(
            """
            SELECT * FROM phase1_failures
            WHERE run_id = ? ORDER BY input_index
            """,
            (run_id,),
        ).fetchall()
        return [dict(row) for row in rows]

    return ledger._read("fetch_failures", _query)


def get_events(ledger: "Ledger", run_id: str) -> list[dict[str, Any]]:
    def _query(conn: sqlite3.Connection) -> list[dict[str, Any]]:
        rows = conn.execute(
            """
            SELECT event_id, run_id, ts_ms, kind, item_id, attempt_id, payload_json
            FROM phase1_run_events
            WHERE run_id = ? ORDER BY event_id
            """,
            (run_id,),
        ).fetchall()
        return [
            {
                "event_id": int(row["event_id"]),
                "run_id": str(row["run_id"]),
                "ts_ms": int(row["ts_ms"]),
                "kind": str(row["kind"]),
                "item_id": row["item_id"],
                "attempt_id": row["attempt_id"],
                "payload": json.loads(str(row["payload_json"])),
            }
            for row in rows
        ]

    return ledger._read("get_events", _query)


def get_attempt(ledger: "Ledger", attempt_id: str) -> dict[str, Any] | None:
    def _query(conn: sqlite3.Connection) -> dict[str, Any] | None:
        row = conn.execute(
            "SELECT * FROM phase1_attempts WHERE attempt_id = ?", (attempt_id,)
        ).fetchone()
        return dict(row) if row is not None else None

    return ledger._read("get_attempt", _query)


def get_site_block(ledger: "Ledger", site_key: str) -> dict[str, Any] | None:
    def _query(conn: sqlite3.Connection) -> dict[str, Any] | None:
        row = conn.execute(
            "SELECT * FROM phase1_site_blocks WHERE site_key = ?", (site_key,)
        ).fetchone()
        return dict(row) if row is not None else None

    return ledger._read("get_site_block", _query)


def count_active_leases(
    ledger: "Ledger", run_id: str | None = None, site_key: str | None = None
) -> int:
    def _query(conn: sqlite3.Connection) -> int:
        clauses: list[str] = []
        params: list[Any] = []
        if run_id is not None:
            clauses.append("run_id = ?")
            params.append(run_id)
        if site_key is not None:
            clauses.append("site_key = ?")
            params.append(site_key)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        row = conn.execute(
            f"SELECT COUNT(*) AS n FROM phase1_site_leases {where}", params
        ).fetchone()
        return int(row["n"])

    return ledger._read("count_active_leases", _query)