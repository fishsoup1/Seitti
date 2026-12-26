"""Shared low-level helpers for the Phase 1 SQLite ledger package."""

from __future__ import annotations

import json
import time
from typing import Any


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))