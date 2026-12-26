"""Frozen Phase 1 plan validation and canonical identity."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping
from urllib.parse import urlsplit

from .errors import ValidationError

PLAN_SCHEMA = "opensilk.phase1.plan/v1"
DEFAULT_REQUESTED_CONCURRENCY = 8
MIN_REQUESTED_CONCURRENCY = 1
MAX_REQUESTED_CONCURRENCY = 16
MAX_INTERVAL_MS = 86_400_000
_RUN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")

_PLAN_KEYS = {
    "schema",
    "run_id",
    "flow_version",
    "requested_concurrency",
    "site_rules",
    "input_sequence",
}
_SITE_RULE_KEYS = {
    "site_key",
    "explicit_authorized",
    "max_in_flight",
    "min_interval_ms",
    "owned_local_demo",
    "simulated_quota",
}
_ITEM_KEYS = {"item_id", "input_index", "url"}


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _expect_keys(
    obj: Any,
    allowed: set[str],
    *,
    required: set[str],
    where: str,
) -> Mapping[str, Any]:
    if not isinstance(obj, dict):
        raise ValidationError(f"{where} must be an object")
    extra = sorted(set(obj) - allowed)
    if extra:
        raise ValidationError(f"{where} has unsupported fields: {', '.join(extra)}")
    missing = sorted(required - set(obj))
    if missing:
        raise ValidationError(f"{where} is missing fields: {', '.join(missing)}")
    return obj


def validate_loopback_url(raw: Any) -> str:
    """Validate an ordinary loopback HTTP URL and return its canonical site key.

    Phase 1 is intentionally limited to read-only GET-shaped URLs on literal
    127.0.0.1. Credentials, fragments, HTTPS, other hosts and whitespace are
    rejected before a plan can be frozen.
    """
    if not isinstance(raw, str) or not raw:
        raise ValidationError("url must be a non-empty string")
    if len(raw) > 2048:
        raise ValidationError("url exceeds 2048 characters")
    if raw != raw.strip() or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise ValidationError("url must not contain whitespace or control characters")
    if "#" in raw:
        raise ValidationError("url fragments are not allowed")
    try:
        parts = urlsplit(raw)
        port = parts.port
    except ValueError as exc:
        raise ValidationError(f"invalid url: {exc}") from exc
    if parts.scheme != "http":
        raise ValidationError("only ordinary http:// URLs are allowed")
    if "@" in parts.netloc or parts.username is not None or parts.password is not None:
        raise ValidationError("url credentials are not allowed")
    if parts.hostname != "127.0.0.1":
        raise ValidationError("Phase 1 allows only literal 127.0.0.1 target URLs")
    if port is not None and not 1 <= port <= 65535:
        raise ValidationError("url port must be between 1 and 65535")
    if parts.path and not parts.path.startswith("/"):
        raise ValidationError("url path must be absolute")
    host_port = "http://127.0.0.1" if port in (None, 80) else f"http://127.0.0.1:{port}"
    return host_port


def _validate_site_key(site_key: Any) -> str:
    if not isinstance(site_key, str) or not site_key:
        raise ValidationError("site_key must be a non-empty string")
    if site_key != site_key.strip() or "/" in site_key[7:] or "?" in site_key or "#" in site_key:
        raise ValidationError("site_key must be an origin without path, query, or fragment")
    canonical = validate_loopback_url(site_key)
    if canonical != site_key:
        raise ValidationError("site_key is not canonical")
    return site_key


def _parse_quota_limit(value: Any, where: str) -> int:
    if not _is_int(value) or not 1 <= value <= MAX_REQUESTED_CONCURRENCY:
        raise ValidationError(f"{where} must be an integer between 1 and 16")
    return value


def _parse_interval(value: Any, where: str) -> int:
    if not _is_int(value) or not 0 <= value <= MAX_INTERVAL_MS:
        raise ValidationError(f"{where} must be an integer between 0 and {MAX_INTERVAL_MS}")
    return value


@dataclass(frozen=True)
class SimulatedQuota:
    max_in_flight: int
    min_interval_ms: int

    def to_dict(self) -> dict[str, int]:
        return {
            "max_in_flight": self.max_in_flight,
            "min_interval_ms": self.min_interval_ms,
        }


@dataclass(frozen=True)
class SiteRule:
    site_key: str
    explicit_authorized: bool = False
    max_in_flight: int = 1
    min_interval_ms: int = 0
    owned_local_demo: bool = False
    simulated_quota: SimulatedQuota | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "site_key": self.site_key,
            "explicit_authorized": self.explicit_authorized,
            "max_in_flight": self.max_in_flight,
            "min_interval_ms": self.min_interval_ms,
            "owned_local_demo": self.owned_local_demo,
            "simulated_quota": (
                self.simulated_quota.to_dict() if self.simulated_quota is not None else None
            ),
        }


def parse_simulated_quota(data: Any, *, where: str = "simulated_quota") -> SimulatedQuota:
    obj = _expect_keys(
        data,
        {"max_in_flight", "min_interval_ms"},
        required={"max_in_flight", "min_interval_ms"},
        where=where,
    )
    return SimulatedQuota(
        max_in_flight=_parse_quota_limit(obj["max_in_flight"], f"{where}.max_in_flight"),
        min_interval_ms=_parse_interval(obj["min_interval_ms"], f"{where}.min_interval_ms"),
    )


def parse_site_rule(data: Any) -> SiteRule:
    obj = _expect_keys(data, _SITE_RULE_KEYS, required={"site_key"}, where="site_rule")
    site_key = _validate_site_key(obj["site_key"])
    explicit = obj.get("explicit_authorized", False)
    owned_demo = obj.get("owned_local_demo", False)
    if not isinstance(explicit, bool):
        raise ValidationError("site_rule.explicit_authorized must be boolean")
    if not isinstance(owned_demo, bool):
        raise ValidationError("site_rule.owned_local_demo must be boolean")
    max_in_flight = _parse_quota_limit(
        obj.get("max_in_flight", 1), "site_rule.max_in_flight"
    )
    min_interval_ms = _parse_interval(
        obj.get("min_interval_ms", 0), "site_rule.min_interval_ms"
    )
    raw_sim = obj.get("simulated_quota")
    simulated = None
    if raw_sim is not None:
        simulated = parse_simulated_quota(raw_sim, where="site_rule.simulated_quota")
        if not explicit or not owned_demo:
            raise ValidationError(
                "site_rule.simulated_quota requires explicit_authorized and owned_local_demo"
            )
    return SiteRule(
        site_key=site_key,
        explicit_authorized=explicit,
        max_in_flight=max_in_flight,
        min_interval_ms=min_interval_ms,
        owned_local_demo=owned_demo,
        simulated_quota=simulated,
    )


@dataclass(frozen=True)
class PlanItem:
    item_id: str
    input_index: int
    url: str
    site_key: str

    def to_dict(self) -> dict[str, Any]:
        return {"item_id": self.item_id, "input_index": self.input_index, "url": self.url}


class Plan:
    """Immutable, validated run input. Input order is frozen at construction."""

    def __init__(
        self,
        *,
        run_id: str,
        flow_version: str,
        requested_concurrency: int,
        site_rules: Mapping[str, SiteRule],
        items: list[PlanItem],
    ) -> None:
        self.schema = PLAN_SCHEMA
        self.run_id = run_id
        self.flow_version = flow_version
        self.requested_concurrency = requested_concurrency
        self.site_rules = dict(site_rules)
        self.items = list(items)
        self.acceleration_eligible = any(
            rule.simulated_quota is not None for rule in self.site_rules.values()
        )
        self._canonical_json = json.dumps(
            self.to_dict(), ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
        self.plan_hash = hashlib.sha256(self._canonical_json.encode("utf-8")).hexdigest()

    @property
    def canonical_json(self) -> str:
        return self._canonical_json

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": self.schema,
            "run_id": self.run_id,
            "flow_version": self.flow_version,
            "requested_concurrency": self.requested_concurrency,
            "site_rules": [
                self.site_rules[key].to_dict() for key in sorted(self.site_rules)
            ],
            "input_sequence": [item.to_dict() for item in self.items],
        }

    def site_rule(self, site_key: str) -> SiteRule | None:
        return self.site_rules.get(site_key)

    @classmethod
    def from_dict(cls, data: Any) -> "Plan":
        obj = _expect_keys(
            data,
            _PLAN_KEYS,
            required={"schema", "run_id", "flow_version", "input_sequence"},
            where="plan",
        )
        if obj["schema"] != PLAN_SCHEMA:
            raise ValidationError(f"plan.schema must be {PLAN_SCHEMA}")
        run_id = obj["run_id"]
        if not isinstance(run_id, str) or not _RUN_ID_RE.fullmatch(run_id):
            raise ValidationError(
                "plan.run_id must match ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$"
            )
        flow_version = obj["flow_version"]
        if (
            not isinstance(flow_version, str)
            or not flow_version
            or len(flow_version) > 128
            or flow_version != flow_version.strip()
            or any(ord(ch) < 32 or ord(ch) == 127 for ch in flow_version)
        ):
            raise ValidationError("plan.flow_version must be a non-empty string up to 128 chars")
        requested = obj.get("requested_concurrency", DEFAULT_REQUESTED_CONCURRENCY)
        requested = _parse_quota_limit(requested, "plan.requested_concurrency")

        site_rules: dict[str, SiteRule] = {}
        raw_rules = obj.get("site_rules", [])
        if not isinstance(raw_rules, list):
            raise ValidationError("plan.site_rules must be a list")
        for raw_rule in raw_rules:
            rule = parse_site_rule(raw_rule)
            if rule.site_key in site_rules:
                raise ValidationError(f"duplicate site rule for {rule.site_key}")
            site_rules[rule.site_key] = rule

        raw_items = obj["input_sequence"]
        if not isinstance(raw_items, list) or not raw_items:
            raise ValidationError("plan.input_sequence must be a non-empty list")
        items: list[PlanItem] = []
        seen_ids: set[str] = set()
        for position, raw_item in enumerate(raw_items):
            item_obj = _expect_keys(
                raw_item, _ITEM_KEYS, required={"url"}, where=f"input_sequence[{position}]"
            )
            if "input_index" in item_obj:
                idx = item_obj["input_index"]
                if not _is_int(idx) or idx != position:
                    raise ValidationError(
                        f"input_sequence[{position}].input_index must equal its frozen position {position}"
                    )
            url = item_obj["url"]
            site_key = validate_loopback_url(url)
            raw_id = item_obj.get("item_id")
            if raw_id is None:
                item_id = f"item-{position:05d}-{hashlib.sha256(url.encode('utf-8')).hexdigest()[:12]}"
            else:
                if (
                    not isinstance(raw_id, str)
                    or not raw_id
                    or len(raw_id) > 256
                    or raw_id != raw_id.strip()
                    or any(ord(ch) < 32 or ord(ch) == 127 for ch in raw_id)
                ):
                    raise ValidationError(f"input_sequence[{position}].item_id is invalid")
                item_id = raw_id
            if item_id in seen_ids:
                raise ValidationError(f"duplicate item_id in input_sequence: {item_id}")
            seen_ids.add(item_id)
            items.append(
                PlanItem(
                    item_id=item_id,
                    input_index=position,
                    url=url,
                    site_key=site_key,
                )
            )
        return cls(
            run_id=run_id,
            flow_version=flow_version,
            requested_concurrency=requested,
            site_rules=site_rules,
            items=items,
        )

    @classmethod
    def from_json(cls, text: str) -> "Plan":
        try:
            data = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ValidationError(f"invalid plan JSON: {exc}") from exc
        return cls.from_dict(data)


def load_plan(path: str | Path) -> Plan:
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError as exc:
        raise ValidationError(f"cannot read plan file: {exc}") from exc
    return Plan.from_json(text)