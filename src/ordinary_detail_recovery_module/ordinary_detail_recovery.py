"""Independent, explicitly confirmed recovery drafts for uncommitted static-detail items.

Reads only the ordinary-task SQLite store; never contacts a publisher, runs a job, or
mutates the historical parent run. Workspace saved-task checks stay at the native entry.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
import sqlite3
import time
import uuid
from typing import Any, NoReturn

from ordinary_detail_job_shape import columns, validate_detail_job
from ordinary_task_core import StopRun, dumps, valid

RECOVERY_NOT_AVAILABLE = "detail-recovery-not-available"
RECOVERY_OPERATION = "detail-recovery"

_RUN_ID_RE = re.compile(r"[0-9a-f]{32}\Z")
_REVISION_RE = re.compile(r"[0-9a-f]{64}\Z")
_OWNER_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,95}\Z")
_ALLOWED_TERMINAL = frozenset(
    (
        ("stopped", "requested-stop"),
        ("failed", "request-timeout"),
        ("failed", "ordinary-transport-failed"),
    )
)
_PLAN_KEYS = frozenset(
    ("paths", "end", "issue", "replayedFrom", "detailRecoveryFrom", "operation")
)
_JOB_COLUMNS = (
    "id",
    "spec",
    "state",
    "next",
    "request",
    "reason",
    "updated",
    "page_plan",
    "source_task_id",
    "actual",
)


def _reject() -> NoReturn:
    raise ValueError(RECOVERY_NOT_AVAILABLE)


def _object_no_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in pairs:
        if key in out:
            raise ValueError(RECOVERY_NOT_AVAILABLE)
        out[key] = value
    return out


def _bad_constant(_value: str) -> NoReturn:
    raise ValueError(RECOVERY_NOT_AVAILABLE)


def _strict_json(raw: Any) -> Any:
    if type(raw) is not str:
        _reject()
    try:
        return json.loads(
            raw,
            object_pairs_hook=_object_no_duplicates,
            parse_constant=_bad_constant,
        )
    except (ValueError, TypeError, RecursionError):
        raise ValueError(RECOVERY_NOT_AVAILABLE) from None


def _check_ids(previous_id: Any, owner: Any) -> None:
    if (
        type(previous_id) is not str
        or _RUN_ID_RE.fullmatch(previous_id) is None
        or type(owner) is not str
        or _OWNER_RE.fullmatch(owner) is None
    ):
        _reject()


def _check_row_indices(row_indices: Any) -> None:
    if type(row_indices) is not list or not (1 <= len(row_indices) <= 8):
        _reject()
    previous = -1
    for value in row_indices:
        if (
            type(value) is not int
            or not (0 <= value <= 119)
            or value <= previous
        ):
            _reject()
        previous = value


def _valid_source_run_id(value: Any, current_id: str) -> bool:
    return (
        type(value) is str
        and _RUN_ID_RE.fullmatch(value) is not None
        and value != current_id
    )


def _check_plan_lineage(plan: Any, current_id: str) -> None:
    if plan is None:
        return
    if type(plan) is not dict:
        _reject()
    has_replay = "replayedFrom" in plan
    has_recovery_from = "detailRecoveryFrom" in plan
    has_operation = "operation" in plan

    if has_operation:
        if type(plan["operation"]) is not str or plan["operation"] != RECOVERY_OPERATION:
            _reject()
        if not (has_replay and has_recovery_from):
            _reject()
        replayed_from = plan["replayedFrom"]
        recovery_from = plan["detailRecoveryFrom"]
        if (
            not _valid_source_run_id(replayed_from, current_id)
            or not _valid_source_run_id(recovery_from, current_id)
            or recovery_from != replayed_from
        ):
            _reject()
        return

    if has_recovery_from:
        _reject()
    if has_replay and not _valid_source_run_id(plan["replayedFrom"], current_id):
        _reject()


def _build_review(con: sqlite3.Connection, previous_id: Any, owner: Any) -> tuple[dict, dict]:
    _check_ids(previous_id, owner)
    raw_job = con.execute(
        f"SELECT {','.join(_JOB_COLUMNS)} FROM os_ordinary_job WHERE id=?",
        (previous_id,),
    ).fetchone()
    if raw_job is None:
        _reject()
    r = dict(zip(_JOB_COLUMNS, raw_job))

    state = r["state"]
    reason = r["reason"]
    if (
        type(state) is not str
        or type(reason) is not str
        or (state, reason) not in _ALLOWED_TERMINAL
        or r["request"] != ""
        or r["source_task_id"] != owner
        or r["actual"] not in ("", "static-detail")
    ):
        _reject()

    spec = _strict_json(r["spec"])
    try:
        validated_spec = validate_detail_job(spec)
    except (ValueError, TypeError, KeyError, RecursionError):
        raise ValueError(RECOVERY_NOT_AVAILABLE) from None
    if validated_spec["sourceTaskId"] != owner:
        _reject()

    batch = validated_spec["detailBatch"]
    items = batch["items"]
    total_items = len(items)
    committed = r["next"]
    if type(committed) is not int or not (0 <= committed < total_items) or (committed > 0 and r["actual"] != "static-detail"):
        _reject()

    raw_plan = r["page_plan"]
    parsed_plan = None
    if type(raw_plan) is not str:
        _reject()
    if raw_plan != "":
        parsed_plan = _strict_json(raw_plan)
        if (
            type(parsed_plan) is not dict
            or not set(parsed_plan) <= _PLAN_KEYS
            or parsed_plan.get("paths") != validated_spec["paths"]
            or parsed_plan.get("end", "") != ""
            or parsed_plan.get("issue", "") != ""
        ):
            _reject()
    _check_plan_lineage(parsed_plan, previous_id)

    pages = con.execute(
        "SELECT idx,engine,row_count FROM os_ordinary_page WHERE job=? ORDER BY idx",
        (previous_id,),
    ).fetchall()
    if len(pages) != committed:
        _reject()
    for expected_idx, page in enumerate(pages):
        if (
            type(page[0]) is not int
            or page[0] != expected_idx
            or page[1] != "static-detail"
            or type(page[2]) is not int
            or page[2] != 1
        ):
            _reject()

    stored_rows = con.execute(
        "SELECT idx,seq,data FROM os_ordinary_row WHERE job=? ORDER BY idx,seq",
        (previous_id,),
    ).fetchall()
    if len(stored_rows) != committed:
        _reject()

    col_names = columns(batch["parentFields"], batch["detailFields"])
    col_set = set(col_names)
    meta_cols = col_names[-4:]
    ledger = []
    for expected_idx, stored in enumerate(stored_rows):
        if type(stored[0]) is not int or stored[0] != expected_idx or stored[1] != 0 or type(stored[1]) is not int:
            _reject()
        data = _strict_json(stored[2])
        if (
            type(data) is not dict
            or len(data) != len(col_names)
            or set(data) != col_set
            or any(type(v) is not str for v in data.values())
        ):
            _reject()
        item = items[expected_idx]
        if (
            data[meta_cols[0]] != str(item["rowIndex"] + 1)
            or data[meta_cols[1]] != item["target"]
            or data[meta_cols[2]] != "已读取"
            or data[meta_cols[3]] != ""
        ):
            _reject()
        ledger.append(
            {
                "idx": expected_idx,
                "engine": "static-detail",
                "rowCount": 1,
                "rows": [{"seq": 0, "data": data}],
            }
        )

    key_rows = con.execute(
        "SELECT count(*) FROM os_ordinary_key WHERE job=?", (previous_id,)
    ).fetchone()
    if key_rows is None or key_rows[0] != 0:
        _reject()

    recoverable = [
        {"rowIndex": item["rowIndex"], "target": item["target"]}
        for item in items[committed:]
    ]
    canonical = {
        "kind": RECOVERY_OPERATION,
        "contractVersion": 1,
        "previousRunId": previous_id,
        "previousState": state,
        "reason": reason,
        "owner": owner,
        "sourceTaskIdColumn": r["source_task_id"],
        "request": r["request"],
        "next": committed,
        "actual": r["actual"],
        "jobUpdated": r["updated"],
        "sourceRevision": batch["revision"],
        "pagePlan": parsed_plan,
        "spec": validated_spec,
        "ledger": ledger,
        "recoverableItems": recoverable,
        "committedCount": committed,
        "totalItems": total_items,
    }
    try:
        encoded = json.dumps(
            canonical,
            sort_keys=True,
            ensure_ascii=False,
            allow_nan=False,
            separators=(",", ":"),
        ).encode("utf-8")
    except (ValueError, TypeError):
        raise ValueError(RECOVERY_NOT_AVAILABLE) from None

    review = {
        "previousRunId": previous_id,
        "previousState": state,
        "reason": reason,
        "owner": owner,
        "reviewRevision": hashlib.sha256(encoded).hexdigest(),
        "name": validated_spec["name"],
        "origin": validated_spec["origin"],
        "siteId": validated_spec["siteId"],
        "engine": validated_spec["engine"],
        "sourcePath": batch["sourcePath"],
        "sourceRevision": batch["revision"],
        "parentFields": copy.deepcopy(batch["parentFields"]),
        "detailFields": copy.deepcopy(batch["detailFields"]),
        "items": copy.deepcopy(recoverable),
        "committedCount": committed,
        "totalItems": total_items,
    }
    return review, validated_spec


def review_detail_recovery(con: sqlite3.Connection, previous_id: Any, owner: Any) -> dict:
    """Return a point-in-time, read-only review of uncommitted original detail items."""
    own_tx = not con.in_transaction
    if own_tx:
        con.execute("BEGIN")
    try:
        review, _ = _build_review(con, previous_id, owner)
        return review
    finally:
        if own_tx and con.in_transaction:
            con.rollback()


def _same_pristine_draft(
    con: sqlite3.Connection,
    job_id: str,
    expected_spec: dict,
    expected_plan_raw: str,
    owner: str,
) -> bool:
    row = con.execute(
        "SELECT spec,state,next,request,reason,source_task_id,page_plan,proof,actual FROM os_ordinary_job WHERE id=?",
        (job_id,),
    ).fetchone()
    if row is None:
        return False
    try:
        stored_spec = _strict_json(row[0])
    except ValueError:
        return False
    if (
        stored_spec != expected_spec
        or row[1] != "draft"
        or type(row[2]) is not int
        or row[2] != 0
        or row[3] != ""
        or row[4] != ""
        or row[5] != owner
        or row[6] != expected_plan_raw
        or row[7] != ""
        or row[8] != ""
    ):
        return False
    counts = con.execute(
        "SELECT (SELECT count(*) FROM os_ordinary_page WHERE job=?),(SELECT count(*) FROM os_ordinary_row WHERE job=?),(SELECT count(*) FROM os_ordinary_key WHERE job=?)",
        (job_id, job_id, job_id),
    ).fetchone()
    return (
        counts is not None
        and type(counts[0]) is int
        and type(counts[1]) is int
        and type(counts[2]) is int
        and counts[0] == 0
        and counts[1] == 0
        and counts[2] == 0
    )


def create_detail_recovery(
    con: sqlite3.Connection,
    previous_id: Any,
    owner: Any,
    review_revision: Any,
    row_indices: Any,
    confirmed: Any,
) -> str:
    """Atomically re-verify the parent and insert an independent zero-row draft UUID."""
    if (
        confirmed is not True
        or type(review_revision) is not str
        or _REVISION_RE.fullmatch(review_revision) is None
    ):
        _reject()
    _check_row_indices(row_indices)
    _check_ids(previous_id, owner)
    if con.in_transaction:
        _reject()

    con.execute("BEGIN IMMEDIATE")
    try:
        review, validated_spec = _build_review(con, previous_id, owner)
        if review_revision != review["reviewRevision"]:
            _reject()
        eligible_indices = {item["rowIndex"] for item in review["items"]}
        if any(value not in eligible_indices for value in row_indices):
            _reject()

        selected = set(row_indices)
        sub = copy.deepcopy(validated_spec)
        sub["detailBatch"]["items"] = [
            item for item in sub["detailBatch"]["items"] if item["rowIndex"] in selected
        ]
        sub["paths"] = [item["target"] for item in sub["detailBatch"]["items"]]
        if [item["rowIndex"] for item in sub["detailBatch"]["items"]] != list(row_indices):
            _reject()
        try:
            validated_sub = valid(sub)
        except (StopRun, ValueError):
            raise ValueError(RECOVERY_NOT_AVAILABLE) from None

        idem_material = (
            "opensilk:ordinary-detail-recovery:v1\n"
            + review_revision
            + "\n"
            + json.dumps(row_indices, separators=(",", ":"))
        )
        child_id = uuid.uuid5(uuid.NAMESPACE_URL, idem_material).hex
        if child_id == previous_id or _RUN_ID_RE.fullmatch(child_id) is None:
            _reject()

        progress_raw = dumps(
            {
                "paths": list(validated_sub["paths"]),
                "end": "",
                "issue": "",
                "replayedFrom": previous_id,
                "detailRecoveryFrom": previous_id,
                "operation": RECOVERY_OPERATION,
            }
        )
        exists = con.execute(
            "SELECT 1 FROM os_ordinary_job WHERE id=?", (child_id,)
        ).fetchone()
        if exists is not None:
            if not _same_pristine_draft(
                con, child_id, validated_sub, progress_raw, owner
            ):
                _reject()
            con.commit()
            return child_id

        con.execute(
            "INSERT INTO os_ordinary_job(id,spec,state,actual,proof,next,request,reason,updated,source_task_id,page_plan) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (
                child_id,
                dumps(validated_sub),
                "draft",
                "",
                "",
                0,
                "",
                "",
                time.time(),
                owner,
                progress_raw,
            ),
        )
        con.commit()
        return child_id
    except BaseException:
        if con.in_transaction:
            con.rollback()
        raise


def with_recovery_lineage(con: sqlite3.Connection, job_id: str, out: dict) -> dict:
    """Expose persisted recovery lineage alongside replayedFrom on CLI status payloads."""
    if type(out) is not dict or type(job_id) is not str:
        return out
    row = con.execute(
        "SELECT spec,page_plan FROM os_ordinary_job WHERE id=?", (job_id,)
    ).fetchone()
    if row is None:
        return out
    try:
        spec = _strict_json(row[0])
        plan = _strict_json(row[1]) if row[1] else None
    except ValueError:
        return out
    if (
        isinstance(spec, dict)
        and spec.get("format") == "declared-detail"
        and isinstance(plan, dict)
        and plan.get("operation") == RECOVERY_OPERATION
        and isinstance(plan.get("detailRecoveryFrom"), str)
        and _RUN_ID_RE.fullmatch(plan["detailRecoveryFrom"]) is not None
        and plan.get("replayedFrom") == plan["detailRecoveryFrom"]
    ):
        merged = dict(out)
        merged["operation"] = RECOVERY_OPERATION
        merged["detailRecoveryFrom"] = plan["detailRecoveryFrom"]
        return merged
    return out
