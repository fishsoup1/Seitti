"""Quota resolution and soft memory-pressure advice for Phase 1."""

from __future__ import annotations

import ctypes
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping

from .errors import PolicyError, ValidationError
from .models import (
    DEFAULT_REQUESTED_CONCURRENCY,
    MAX_INTERVAL_MS,
    MAX_REQUESTED_CONCURRENCY,
    MIN_REQUESTED_CONCURRENCY,
    SiteRule,
    parse_site_rule,
)

UNCONFIGURED_IN_FLIGHT_LIMIT = 1
UNCONFIGURED_MIN_INTERVAL_MS = 1000


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


@dataclass(frozen=True)
class CrossTaskQuota:
    max_in_flight: int
    min_interval_ms: int

    def to_dict(self) -> dict[str, int]:
        return {
            "max_in_flight": self.max_in_flight,
            "min_interval_ms": self.min_interval_ms,
        }


def parse_cross_task_quota(data: Any) -> CrossTaskQuota:
    if isinstance(data, CrossTaskQuota):
        return data
    if not isinstance(data, Mapping):
        raise PolicyError("cross_task_quota must be an object")
    extra = sorted(set(data) - {"max_in_flight", "min_interval_ms"})
    if extra:
        raise PolicyError(f"cross_task_quota has unsupported fields: {', '.join(extra)}")
    limit = data.get("max_in_flight")
    interval = data.get("min_interval_ms")
    if not _is_int(limit) or not 1 <= limit <= MAX_REQUESTED_CONCURRENCY:
        raise PolicyError("cross_task_quota.max_in_flight must be an integer between 1 and 16")
    if not _is_int(interval) or not 0 <= interval <= MAX_INTERVAL_MS:
        raise PolicyError("cross_task_quota.min_interval_ms is invalid")
    return CrossTaskQuota(max_in_flight=limit, min_interval_ms=interval)


@dataclass(frozen=True)
class PolicyDecision:
    requested_concurrency: int
    in_flight_limit: int
    min_interval_ms: int
    explicit_quota: bool
    acceleration_active: bool
    memory_recommendation: int
    site_limit_before_memory: int
    cross_task_applied: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "requested_concurrency": self.requested_concurrency,
            "in_flight_limit": self.in_flight_limit,
            "min_interval_ms": self.min_interval_ms,
            "explicit_quota": self.explicit_quota,
            "acceleration_active": self.acceleration_active,
            "memory_recommendation": self.memory_recommendation,
            "site_limit_before_memory": self.site_limit_before_memory,
            "cross_task_applied": self.cross_task_applied,
        }


def resolve_policy(
    requested_concurrency: int,
    site_rule: SiteRule | Mapping[str, Any] | None,
    cross_task_quota: CrossTaskQuota | Mapping[str, Any] | None,
    memory_recommendation: int,
    acceleration_active: bool,
) -> PolicyDecision:
    """Resolve the effective site limit as the minimum of all explicit bounds.

    - requested concurrency defaults to 8 and is constrained to 1..16;
    - without an explicit site rule/simulated quota: 1 in-flight, >= 1s interval;
    - test acceleration is only legal on an explicit owned 127.0.0.1 demo with
      an explicit simulated_quota, and remains bounded by cross-task quota and
      memory recommendation;
    - memory recommendation 0 soft-stops new dispatch.
    """
    if not _is_int(requested_concurrency) or not (
        MIN_REQUESTED_CONCURRENCY <= requested_concurrency <= MAX_REQUESTED_CONCURRENCY
    ):
        raise PolicyError("requested_concurrency must be an integer between 1 and 16")
    if not _is_int(memory_recommendation) or not 0 <= memory_recommendation <= 16:
        raise PolicyError("memory_recommendation must be an integer between 0 and 16")
    if not isinstance(acceleration_active, bool):
        raise PolicyError("acceleration_active must be boolean")

    rule: SiteRule | None
    if site_rule is None:
        rule = None
    elif isinstance(site_rule, SiteRule):
        rule = site_rule
    else:
        rule = parse_site_rule(site_rule)
    cross = parse_cross_task_quota(cross_task_quota) if cross_task_quota is not None else None

    if acceleration_active:
        if rule is None or not rule.explicit_authorized:
            raise PolicyError("test acceleration requires an explicitly authorized site rule")
        if not rule.owned_local_demo:
            raise PolicyError("test acceleration is allowed only on an owned local demo site")
        if rule.simulated_quota is None:
            raise PolicyError("test acceleration requires an explicit simulated_quota")
        site_limit = rule.simulated_quota.max_in_flight
        site_interval = rule.simulated_quota.min_interval_ms
        explicit_quota = True
    elif rule is not None and rule.explicit_authorized:
        site_limit = rule.max_in_flight
        site_interval = rule.min_interval_ms
        explicit_quota = True
    else:
        site_limit = UNCONFIGURED_IN_FLIGHT_LIMIT
        site_interval = UNCONFIGURED_MIN_INTERVAL_MS
        explicit_quota = False

    cross_applied = cross is not None
    if cross is not None:
        site_limit = min(site_limit, cross.max_in_flight)
        site_interval = max(site_interval, cross.min_interval_ms)

    effective_limit = min(requested_concurrency, site_limit, memory_recommendation)
    return PolicyDecision(
        requested_concurrency=requested_concurrency,
        in_flight_limit=effective_limit,
        min_interval_ms=site_interval,
        explicit_quota=explicit_quota,
        acceleration_active=acceleration_active,
        memory_recommendation=memory_recommendation,
        site_limit_before_memory=site_limit,
        cross_task_applied=cross_applied,
    )


@dataclass(frozen=True)
class MemoryAdvice:
    pressure: bool
    recommended_in_flight: int
    load_percent: int | None
    available_mb: int | None
    message: str


class MemoryAdvisor:
    def advise(self) -> MemoryAdvice:  # pragma: no cover - interface
        raise NotImplementedError


def _query_os_memory() -> tuple[int, int, int] | None:
    """Return (load_percent, total_mb, available_mb) or None if unavailable."""
    if sys.platform == "win32":
        try:
            from ctypes import wintypes

            class MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", wintypes.DWORD),
                    ("dwMemoryLoad", wintypes.DWORD),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            status = MemoryStatusEx()
            status.dwLength = ctypes.sizeof(MemoryStatusEx)
            if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return None
            return (
                int(status.dwMemoryLoad),
                int(status.ullTotalPhys // (1024 * 1024)),
                int(status.ullAvailPhys // (1024 * 1024)),
            )
        except Exception:
            return None
    try:
        text = Path("/proc/meminfo").read_text(encoding="utf-8")
        values: dict[str, int] = {}
        for line in text.splitlines():
            key, _, rest = line.partition(":")
            if key in {"MemTotal", "MemAvailable"}:
                values[key] = int(rest.strip().split()[0])
        total_kb = values.get("MemTotal", 0)
        avail_kb = values.get("MemAvailable", 0)
        if total_kb <= 0:
            return None
        load = min(100, max(0, ((total_kb - avail_kb) * 100) // total_kb))
        return load, total_kb // 1024, avail_kb // 1024
    except Exception:
        return None


class OsMemoryAdvisor(MemoryAdvisor):
    """Soft host-memory advisor; no hard global task-count limit exists."""

    def __init__(
        self,
        *,
        high_water_percent: int = 90,
        min_available_mb: int = 256,
        mb_per_slot: int = 512,
    ) -> None:
        if not 1 <= high_water_percent <= 100:
            raise ValidationError("high_water_percent must be between 1 and 100")
        if min_available_mb < 0 or mb_per_slot <= 0:
            raise ValidationError("invalid memory advisor thresholds")
        self.high_water_percent = high_water_percent
        self.min_available_mb = min_available_mb
        self.mb_per_slot = mb_per_slot

    def advise(self) -> MemoryAdvice:
        sample = _query_os_memory()
        if sample is None:
            return MemoryAdvice(
                pressure=False,
                recommended_in_flight=MAX_REQUESTED_CONCURRENCY,
                load_percent=None,
                available_mb=None,
                message="memory telemetry unavailable; falling back to explicit quotas",
            )
        load, _total_mb, available_mb = sample
        if load >= self.high_water_percent or available_mb < self.min_available_mb:
            return MemoryAdvice(
                pressure=True,
                recommended_in_flight=0,
                load_percent=load,
                available_mb=available_mb,
                message=(
                    f"soft memory pressure ({load}% load, {available_mb} MiB available): "
                    "stop dispatching new work, keep in-flight requests running"
                ),
            )
        recommended = max(
            1, min(MAX_REQUESTED_CONCURRENCY, available_mb // self.mb_per_slot)
        )
        return MemoryAdvice(
            pressure=False,
            recommended_in_flight=recommended,
            load_percent=load,
            available_mb=available_mb,
            message=f"memory healthy ({load}% load, {available_mb} MiB available)",
        )


class FileMemoryAdvisor(MemoryAdvisor):
    """Test/demo advisor loaded from a small JSON state file.

    Missing file means healthy default; malformed state fails closed (stops new
    dispatch) so a broken test signal can never overrun the quota.
    """

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)

    def advise(self) -> MemoryAdvice:
        if not self.path.exists():
            return MemoryAdvice(
                pressure=False,
                recommended_in_flight=MAX_REQUESTED_CONCURRENCY,
                load_percent=None,
                available_mb=None,
                message="memory state file absent; using explicit quotas",
            )
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            pressure = data["pressure"]
            recommendation = data["recommended_in_flight"]
            if not isinstance(pressure, bool):
                raise ValueError("pressure must be boolean")
            if not _is_int(recommendation) or not 0 <= recommendation <= 16:
                raise ValueError("recommended_in_flight must be 0..16")
            if pressure and recommendation != 0:
                raise ValueError("pressure=true requires recommended_in_flight=0")
            return MemoryAdvice(
                pressure=pressure,
                recommended_in_flight=recommendation,
                load_percent=data.get("load_percent"),
                available_mb=data.get("available_mb"),
                message=str(data.get("message", "file memory state")),
            )
        except Exception as exc:
            return MemoryAdvice(
                pressure=True,
                recommended_in_flight=0,
                load_percent=None,
                available_mb=None,
                message=f"invalid memory state file; stopping new dispatch: {exc}",
            )


__all__ = [
    "CrossTaskQuota",
    "DEFAULT_REQUESTED_CONCURRENCY",
    "FileMemoryAdvisor",
    "MemoryAdvice",
    "MemoryAdvisor",
    "OsMemoryAdvisor",
    "PolicyDecision",
    "UNCONFIGURED_IN_FLIGHT_LIMIT",
    "UNCONFIGURED_MIN_INTERVAL_MS",
    "parse_cross_task_quota",
    "resolve_policy",
]