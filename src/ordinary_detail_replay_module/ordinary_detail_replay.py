"""Pure R100 replay-plan review for completed or stopped R99 detail runs."""

from __future__ import annotations

import copy
import hashlib
import json
import re
from typing import Any, NoReturn

from ordinary_detail_job_shape import validate_detail_job

_REPLAY_NOT_AVAILABLE = "detail-replay-not-available"

_RUN_ID_RE = re.compile(r"[0-9a-f]{32}\Z")
_REVISION_RE = re.compile(r"[0-9a-f]{64}\Z")
_OWNER_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,95}\Z")
_REPLAYABLE_STATES = frozenset(("completed", "stopped"))


def _reject() -> NoReturn:
    raise ValueError(_REPLAY_NOT_AVAILABLE)


def _validated_spec(spec: Any) -> dict:
    try:
        return validate_detail_job(spec)
    except ValueError:
        raise ValueError(_REPLAY_NOT_AVAILABLE) from None


def _validate_history(
    previous_id: Any,
    previous_state: Any,
    owner: Any,
    validated_spec: dict,
) -> None:
    if type(previous_id) is not str or _RUN_ID_RE.fullmatch(previous_id) is None:
        _reject()
    if type(previous_state) is not str or previous_state not in _REPLAYABLE_STATES:
        _reject()
    if (
        type(owner) is not str
        or _OWNER_RE.fullmatch(owner) is None
        or owner != validated_spec["sourceTaskId"]
    ):
        _reject()


def _compute_review_revision(
    previous_id: str,
    previous_state: str,
    owner: str,
    validated_spec: dict,
) -> str:
    canonical = json.dumps(
        [previous_id, previous_state, owner, validated_spec],
        sort_keys=True,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def review_detail_replay(
    spec: Any,
    previous_id: Any,
    previous_state: Any,
    owner: Any,
) -> dict:
    validated_spec = _validated_spec(spec)
    _validate_history(previous_id, previous_state, owner, validated_spec)

    batch = validated_spec["detailBatch"]
    return {
        "previousRunId": previous_id,
        "previousState": previous_state,
        "owner": owner,
        "reviewRevision": _compute_review_revision(
            previous_id,
            previous_state,
            owner,
            validated_spec,
        ),
        "name": validated_spec["name"],
        "origin": validated_spec["origin"],
        "siteId": validated_spec["siteId"],
        "engine": validated_spec["engine"],
        "sourcePath": batch["sourcePath"],
        "sourceRevision": batch["revision"],
        "parentFields": copy.deepcopy(batch["parentFields"]),
        "detailFields": copy.deepcopy(batch["detailFields"]),
        "items": copy.deepcopy(batch["items"]),
    }


def new_detail_replay_spec(
    spec: Any,
    previous_id: Any,
    previous_state: Any,
    owner: Any,
    review_revision: Any,
    confirmed: Any,
) -> dict:
    if confirmed is not True:
        _reject()
    if (
        type(review_revision) is not str
        or _REVISION_RE.fullmatch(review_revision) is None
    ):
        _reject()

    review = review_detail_replay(spec, previous_id, previous_state, owner)
    if review_revision != review["reviewRevision"]:
        _reject()

    return copy.deepcopy(spec)