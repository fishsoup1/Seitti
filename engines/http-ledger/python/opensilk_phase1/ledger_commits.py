"""Atomic commit operations for the Phase 1 SQLite ledger."""

from __future__ import annotations

import sqlite3
from typing import TYPE_CHECKING, Any, Mapping, Sequence

from .errors import ValidationError
from .ledger_types import CommitResult
from .ledger_util import canonical_json, is_int, now_ms as current_now_ms

if TYPE_CHECKING:
    from .ledger import Ledger


def _load_attempt(conn: sqlite3.Connection, attempt_id: str) -> sqlite3.Row | None:
    return conn.execute(
        """
        SELECT a.attempt_id, a.run_id, a.item_id, a.attempt_no,
               a.state AS attempt_state, i.state AS item_state,
               i.current_attempt_id, i.input_index, i.site_key, i.url
        FROM phase1_attempts AS a
        JOIN phase1_items AS i
          ON i.run_id = a.run_id AND i.item_id = a.item_id
        WHERE a.attempt_id = ?
        """,
        (attempt_id,),
    ).fetchone()


def _rejection_reason(row: sqlite3.Row | None, attempt_id: str) -> str | None:
    if row is None:
        return "unknown_attempt"
    if str(row["attempt_state"]) != "leased":
        return f"late_attempt:attempt_state={row['attempt_state']}"
    if str(row["item_state"]) != "leased" or row["current_attempt_id"] != attempt_id:
        return f"late_attempt:item_state={row['item_state']}"
    return None


def _normalize_rows(rows: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    if isinstance(rows, (str, bytes)) or not isinstance(rows, Sequence):
        raise ValidationError("rows must be a sequence")
    normalized: list[dict[str, Any]] = []
    seen_positions: set[tuple[int, int]] = set()
    for index, raw in enumerate(rows):
        if not isinstance(raw, Mapping):
            raise ValidationError(f"rows[{index}] must be an object")
        extra = sorted(
            set(raw)
            - {"page_order", "row_index", "business_key", "external_id", "name", "payload"}
        )
        if extra:
            raise ValidationError(
                f"rows[{index}] has unsupported fields: {', '.join(extra)}"
            )
        page_order = raw.get("page_order")
        if not is_int(page_order) or page_order < 0:
            raise ValidationError(
                f"rows[{index}].page_order must be a non-negative integer"
            )
        row_index = raw.get("row_index", index)
        if not is_int(row_index) or row_index < 0:
            raise ValidationError(
                f"rows[{index}].row_index must be a non-negative integer"
            )
        if (page_order, row_index) in seen_positions:
            raise ValidationError("duplicate (page_order, row_index) in result rows")
        seen_positions.add((page_order, row_index))
        business_key = raw.get("business_key")
        if business_key is not None and (
            not isinstance(business_key, str) or not business_key
        ):
            raise ValidationError("business_key must be null or a non-empty string")
        external_id = raw.get("external_id")
        if external_id is not None and not isinstance(external_id, str):
            raise ValidationError("external_id must be null or string")
        name = raw.get("name")
        if name is not None and not isinstance(name, str):
            raise ValidationError("name must be null or string")
        if "payload" not in raw or not isinstance(raw["payload"], (dict, list)):
            raise ValidationError(f"rows[{index}].payload must be a JSON object/array")
        normalized.append(
            {
                "page_order": page_order,
                "row_index": row_index,
                "business_key": business_key,
                "external_id": external_id,
                "name": name,
                "payload_json": canonical_json(raw["payload"]),
            }
        )
    return normalized


def commit_success(
    ledger: "Ledger",
    attempt_id: str,
    *,
    status_code: int,
    content_hash: str,
    rows: Sequence[Mapping[str, Any]],
    now_ms: int | None = None,
) -> CommitResult:
    if not is_int(status_code) or not 100 <= status_code <= 599:
        raise ValidationError("status_code must be 100..599")
    if not isinstance(content_hash, str) or not content_hash:
        raise ValidationError("content_hash must be a non-empty string")
    normalized_rows = _normalize_rows(rows)
    now = current_now_ms() if now_ms is None else int(now_ms)
    with ledger._write_tx("commit_success") as conn:
        attempt = _load_attempt(conn, attempt_id)
        rejection = _rejection_reason(attempt, attempt_id)
        if rejection is not None or attempt is None:
            return CommitResult(False, False, rejection or "rejected", attempt_id, 0)
        run_id = str(attempt["run_id"])
        item_id = str(attempt["item_id"])
        input_index = int(attempt["input_index"])
        conn.execute(
            """
            UPDATE phase1_attempts
            SET state = 'committed', completed_at_ms = ?, http_status = ?,
                result_count = ?, content_hash = ?, error_code = NULL,
                error_message = NULL
            WHERE attempt_id = ? AND state = 'leased'
            """,
            (now, status_code, len(normalized_rows), content_hash, attempt_id),
        )
        for row in normalized_rows:
            conn.execute(
                """
                INSERT INTO phase1_results
                  (run_id, item_id, attempt_id, input_index, page_order,
                   row_index, business_key, external_id, name, payload_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    run_id,
                    item_id,
                    attempt_id,
                    input_index,
                    row["page_order"],
                    row["row_index"],
                    row["business_key"],
                    row["external_id"],
                    row["name"],
                    row["payload_json"],
                ),
            )
        conn.execute(
            """
            UPDATE phase1_items
            SET state = 'committed', updated_at_ms = ?
            WHERE run_id = ? AND item_id = ? AND state = 'leased'
              AND current_attempt_id = ?
            """,
            (now, run_id, item_id, attempt_id),
        )
        conn.execute(
            "DELETE FROM phase1_site_leases WHERE attempt_id = ?", (attempt_id,)
        )
        ledger._event(
            conn,
            run_id,
            "item_committed",
            now,
            item_id=item_id,
            attempt_id=attempt_id,
            payload={
                "http_status": status_code,
                "result_count": len(normalized_rows),
                "content_hash": content_hash,
            },
        )
        conn.execute(
            "UPDATE phase1_runs SET updated_at_ms = ? WHERE run_id = ?",
            (now, run_id),
        )
        return CommitResult(
            True, True, "committed", attempt_id, len(normalized_rows)
        )


def commit_failure(
    ledger: "Ledger",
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
    for field_name, value in (("kind", kind), ("code", code), ("message", message)):
        if not isinstance(value, str) or not value:
            raise ValidationError(f"{field_name} must be a non-empty string")
    if http_status is not None and (
        not is_int(http_status) or not 100 <= http_status <= 599
    ):
        raise ValidationError("http_status must be null or 100..599")
    now = current_now_ms() if now_ms is None else int(now_ms)
    preview = (body_preview or "")[:8192]
    header_json = canonical_json(dict(headers or {}))
    with ledger._write_tx("commit_failure") as conn:
        attempt = _load_attempt(conn, attempt_id)
        rejection = _rejection_reason(attempt, attempt_id)
        if rejection is not None or attempt is None:
            return CommitResult(False, False, rejection or "rejected", attempt_id, 0)
        run_id = str(attempt["run_id"])
        item_id = str(attempt["item_id"])
        input_index = int(attempt["input_index"])
        conn.execute(
            """
            UPDATE phase1_attempts
            SET state = 'failed', completed_at_ms = ?, http_status = ?,
                result_count = 0, content_hash = ?, error_code = ?, error_message = ?
            WHERE attempt_id = ? AND state = 'leased'
            """,
            (now, http_status, content_hash, code, message, attempt_id),
        )
        conn.execute(
            """
            UPDATE phase1_items
            SET state = 'failed', updated_at_ms = ?
            WHERE run_id = ? AND item_id = ? AND state = 'leased'
              AND current_attempt_id = ?
            """,
            (now, run_id, item_id, attempt_id),
        )
        conn.execute(
            "DELETE FROM phase1_site_leases WHERE attempt_id = ?", (attempt_id,)
        )
        conn.execute(
            """
            INSERT OR REPLACE INTO phase1_failures
              (run_id, item_id, attempt_id, input_index, kind, http_status,
               code, message, body_preview, headers_json, created_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                run_id,
                item_id,
                attempt_id,
                input_index,
                kind,
                http_status,
                code,
                message,
                preview,
                header_json,
                now,
            ),
        )
        ledger._event(
            conn,
            run_id,
            "item_failed",
            now,
            item_id=item_id,
            attempt_id=attempt_id,
            payload={
                "kind": kind,
                "code": code,
                "http_status": http_status,
                "message": message[:512],
            },
        )
        conn.execute(
            "UPDATE phase1_runs SET updated_at_ms = ? WHERE run_id = ?",
            (now, run_id),
        )
        return CommitResult(True, True, "failed_recorded", attempt_id, 0)


def commit_access_block(
    ledger: "Ledger",
    attempt_id: str,
    *,
    reason: str,
    http_status: int,
    body_preview: str = "",
    headers: Mapping[str, Any] | None = None,
    content_hash: str | None = None,
    now_ms: int | None = None,
) -> CommitResult:
    if not isinstance(reason, str) or not reason:
        raise ValidationError("reason must be a non-empty string")
    if not is_int(http_status) or not 100 <= http_status <= 599:
        raise ValidationError("http_status must be 100..599")
    now = current_now_ms() if now_ms is None else int(now_ms)
    preview = (body_preview or "")[:8192]
    header_json = canonical_json(dict(headers or {}))
    with ledger._write_tx("commit_access_block") as conn:
        attempt = _load_attempt(conn, attempt_id)
        rejection = _rejection_reason(attempt, attempt_id)
        if rejection is not None or attempt is None:
            return CommitResult(False, False, rejection or "rejected", attempt_id, 0)
        run_id = str(attempt["run_id"])
        item_id = str(attempt["item_id"])
        site_key = str(attempt["site_key"])
        input_index = int(attempt["input_index"])
        conn.execute(
            """
            UPDATE phase1_attempts
            SET state = 'blocked', completed_at_ms = ?, http_status = ?,
                result_count = 0, content_hash = ?, error_code = ?,
                error_message = ?
            WHERE attempt_id = ? AND state = 'leased'
            """,
            (
                now,
                http_status,
                content_hash,
                reason,
                f"access control stop: {reason}",
                attempt_id,
            ),
        )
        conn.execute(
            """
            UPDATE phase1_items
            SET state = 'needs_human', updated_at_ms = ?
            WHERE run_id = ? AND item_id = ? AND state = 'leased'
              AND current_attempt_id = ?
            """,
            (now, run_id, item_id, attempt_id),
        )
        conn.execute(
            "DELETE FROM phase1_site_leases WHERE attempt_id = ?", (attempt_id,)
        )
        conn.execute(
            """
            INSERT OR REPLACE INTO phase1_failures
              (run_id, item_id, attempt_id, input_index, kind, http_status,
               code, message, body_preview, headers_json, created_at_ms)
            VALUES (?, ?, ?, ?, 'access_block', ?, ?, ?, ?, ?, ?)
            """,
            (
                run_id,
                item_id,
                attempt_id,
                input_index,
                http_status,
                reason,
                f"access control stop: {reason}; manual handling required",
                preview,
                header_json,
                now,
            ),
        )
        existing = conn.execute(
            "SELECT resolved_at_ms FROM phase1_site_blocks WHERE site_key = ?",
            (site_key,),
        ).fetchone()
        if existing is None:
            conn.execute(
                """
                INSERT INTO phase1_site_blocks
                  (site_key, run_id, item_id, attempt_id, reason, http_status,
                   body_preview, created_at_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (site_key, run_id, item_id, attempt_id, reason, http_status, preview, now),
            )
        elif existing["resolved_at_ms"] is not None:
            conn.execute(
                """
                UPDATE phase1_site_blocks
                SET run_id = ?, item_id = ?, attempt_id = ?, reason = ?,
                    http_status = ?, body_preview = ?, created_at_ms = ?,
                    resolved_at_ms = NULL, resolved_note = NULL
                WHERE site_key = ?
                """,
                (run_id, item_id, attempt_id, reason, http_status, preview, now, site_key),
            )
        ledger._event(
            conn,
            run_id,
            "access_blocked",
            now,
            item_id=item_id,
            attempt_id=attempt_id,
            payload={
                "site_key": site_key,
                "reason": reason,
                "http_status": http_status,
            },
        )
        conn.execute(
            "UPDATE phase1_runs SET updated_at_ms = ? WHERE run_id = ?",
            (now, run_id),
        )
        return CommitResult(True, True, "access_blocked", attempt_id, 0)