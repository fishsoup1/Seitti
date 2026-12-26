# -*- coding: utf-8 -*-
"""OpenSilk AI Agent JSON XHR/SSR Sniffer, Verifier & Field Schema Stats Helper."""

from __future__ import annotations

import json
import re
from typing import Any, Callable
from urllib.parse import urlparse

RESERVED_TABLES = frozenset({
    "tasks", "task_groups", "templates", "template_params", "schedules",
    "runs", "run_items", "run_logs", "checkpoints", "datasets",
    "site_sessions", "proxies", "notifiers", "app_settings", "metrics_daily",
    "export_jobs", "recognition_feedback", "mcp_servers", "task_lifecycle_events",
})

ALLOWED_CLEANERS = frozenset({
    "Trim", "Replace", "RegReplace", "RegMatch", "AddPrefix", "AddSuffix",
    "FormatDateTime", "FormatTimestamp", "FormatTimeZone", "HtmlDecode",
})


def query_json_path(data: Any, expr: str) -> Any:
    """Dot/bracket JSON path resolver matching `scrapy_live_driver.py`."""
    path = str(expr or "").strip()
    if not path or path == "$":
        return data
    if path.startswith("$."):
        path = path[2:]
    elif path.startswith("$"):
        path = path[1:]
    cur = data
    for seg in [s for s in path.split(".") if s]:
        if cur is None:
            return None
        m = re.match(r"^([^[\]]+)(?:\[(\d+)\])?$", seg)
        if m:
            key, idx = m.group(1), m.group(2)
            if isinstance(cur, dict):
                cur = cur.get(key)
            else:
                return None
            if idx is not None:
                if isinstance(cur, list) and int(idx) < len(cur):
                    cur = cur[int(idx)]
                else:
                    return None
        elif seg.isdigit() and isinstance(cur, list) and int(seg) < len(cur):
            cur = cur[int(seg)]
        else:
            return None
    return cur


def _extract_scalar_keys(item: dict[str, Any], prefix: str = "", depth: int = 0) -> list[str]:
    keys: list[str] = []
    if depth > 2:
        return keys
    for k, v in item.items():
        if not isinstance(k, str) or not k.strip():
            continue
        full = f"{prefix}.{k}" if prefix else k
        if isinstance(v, (str, int, float, bool)):
            keys.append(full)
        elif isinstance(v, dict) and depth < 2:
            keys.extend(_extract_scalar_keys(v, full, depth + 1))
    return keys[:18]


def _redact_sample_item(item: dict[str, Any], redact_fn: Callable[[str], str]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in list(item.items())[:14]:
        if isinstance(v, str):
            out[k] = redact_fn(v)[:140]
        elif isinstance(v, (int, float, bool)) or v is None:
            out[k] = v
        elif isinstance(v, dict):
            sub: dict[str, Any] = {}
            for sk, sv in list(v.items())[:6]:
                if isinstance(sv, (str, int, float, bool)):
                    sub[sk] = redact_fn(str(sv))[:80] if isinstance(sv, str) else sv
            if sub:
                out[k] = sub
    return out


def discover_json_arrays(
    payload: Any,
    url: str,
    source: str,
    redact_fn: Callable[[str], str],
    max_depth: int = 5,
) -> list[dict[str, Any]]:
    """Find structured list-of-dicts arrays inside a JSON response or SSR blob."""
    found: list[dict[str, Any]] = []

    def walk(node: Any, path: str, depth: int) -> None:
        if depth > max_depth or len(found) >= 6:
            return
        if isinstance(node, list):
            dicts = [x for x in node if isinstance(x, dict)]
            if len(dicts) >= 2 and len(dicts) >= len(node) * 0.7:
                sample_keys = _extract_scalar_keys(dicts[0])
                if len(sample_keys) >= 2:
                    found.append({
                        "url": redact_fn(url),
                        "rawUrl": url,
                        "source": source,
                        "itemsPath": path or "$",
                        "itemCount": len(dicts),
                        "sampleKeys": sample_keys,
                        "sampleItem": _redact_sample_item(dicts[0], redact_fn),
                        "payload": payload,
                    })
                    return
        elif isinstance(node, dict):
            for k, v in node.items():
                if isinstance(v, (dict, list)):
                    next_path = f"{path}.{k}" if path else str(k)
                    walk(v, next_path, depth + 1)

    walk(payload, "", 0)
    return found


def extract_ssr_json_candidates(
    raw_html: str,
    base_url: str,
    redact_fn: Callable[[str], str],
) -> list[dict[str, Any]]:
    """Extract structured JSON arrays embedded in __NEXT_DATA__ or JSON-LD scripts."""
    out: list[dict[str, Any]] = []
    if not raw_html:
        return out
    patterns = [
        ("ssr_next_data", re.compile(r'<script[^>]+id=["\']__NEXT_DATA__["\'][^>]*>([\s\S]*?)</script>', re.I)),
        ("json_ld", re.compile(r'<script[^>]+type=["\']application/ld\+json["\'][^>]*>([\s\S]*?)</script>', re.I)),
    ]
    for src_kind, pat in patterns:
        for m in pat.finditer(raw_html):
            blob = m.group(1).strip()
            if not blob or len(blob) > 600_000:
                continue
            try:
                parsed = json.loads(blob)
            except Exception:
                continue
            out.extend(discover_json_arrays(parsed, base_url, src_kind, redact_fn))
            if len(out) >= 4:
                return out
    return out


def format_api_candidates_for_prompt(candidates: list[dict[str, Any]], max_chars: int = 2600) -> str:
    if not candidates:
        return ""
    compact = [
        {
            "source": c.get("source"),
            "apiUrl": c.get("url"),
            "itemsPath": c.get("itemsPath"),
            "itemCount": c.get("itemCount"),
            "sampleKeys": c.get("sampleKeys", [])[:12],
            "sampleItem": c.get("sampleItem", {}),
        }
        for c in candidates[:4]
    ]
    txt = json.dumps(compact, ensure_ascii=False)
    return txt[:max_chars]


def normalize_cleaners(raw: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not isinstance(raw, list):
        return out
    for item in raw[:6]:
        if isinstance(item, str) and item in ALLOWED_CLEANERS:
            out.append({"type": item})
        elif isinstance(item, dict) and str(item.get("type") or "") in ALLOWED_CLEANERS:
            clean = {"type": str(item["type"])}
            for k in ("find", "replace", "pattern", "prefix", "suffix", "format", "joinWith", "unit"):
                if isinstance(item.get(k), str):
                    clean[k] = item[k]
            if isinstance(item.get("ignoreCase"), bool):
                clean["ignoreCase"] = item["ignoreCase"]
            if isinstance(item.get("matchAll"), bool):
                clean["matchAll"] = item["matchAll"]
            out.append(clean)
    return out


def compute_field_stats(rows: list[dict[str, str]], field_names: list[str]) -> list[dict[str, Any]]:
    total = len(rows)
    stats: list[dict[str, Any]] = []
    for name in field_names:
        non_empty = sum(1 for r in rows if str(r.get(name, "")).strip() != "")
        cov = round(non_empty / total, 3) if total > 0 else 0.0
        stats.append({"name": name, "nonEmpty": non_empty, "total": total, "coverage": cov})
    return stats


def verify_json_plan(
    candidates: list[dict[str, Any]],
    plan: dict[str, Any],
    apply_cleaners: Callable[[str, list[dict[str, Any]]], str],
) -> tuple[list[dict[str, str]], float, list[dict[str, Any]], list[str]]:
    api_url = str(plan.get("apiUrl") or "").strip()
    items_path = str(plan.get("itemsPath") or "$").strip()
    matched = next(
        (
            c
            for c in candidates
            if (not api_url or c.get("rawUrl") == api_url or c.get("url") == api_url)
            and c.get("itemsPath") == items_path
        ),
        None,
    )
    if matched is None:
        matched = next((c for c in candidates if c.get("source") == "xhr"), candidates[0] if candidates else None)
    if matched is None:
        return [], 0.0, [], ["未找到匹配的嗅探 JSON API 候选响应"]

    items = query_json_path(matched.get("payload"), items_path)
    if isinstance(items, dict):
        items = [items]
    if not isinstance(items, list) or not items:
        return [], 0.0, [], [f"JSON API itemsPath `{items_path}` 未命中数组"]

    fields = [f for f in (plan.get("fields") or []) if isinstance(f, dict) and f.get("selector")]
    if not fields:
        return [], 0.0, [], ["JSON API 计划缺少有效字段映射"]

    rows: list[dict[str, str]] = []
    non_empty_cells = 0
    total_cells = 0
    field_names = [str(f.get("name") or f"field_{i+1}") for i, f in enumerate(fields)]
    for item in items[:30]:
        if not isinstance(item, dict):
            continue
        row: dict[str, str] = {}
        for fname, f in zip(field_names, fields):
            expr = str(f.get("selector") or fname).strip()
            raw = query_json_path(item, expr)
            s = "" if raw is None else (json.dumps(raw, ensure_ascii=False) if isinstance(raw, (dict, list)) else str(raw))
            val = apply_cleaners(s, normalize_cleaners(f.get("cleaners")))
            row[fname] = val
            total_cells += 1
            if val.strip():
                non_empty_cells += 1
        if any(v.strip() for v in row.values()):
            rows.append(row)

    coverage = round(non_empty_cells / total_cells, 3) if total_cells > 0 else 0.0
    stats = compute_field_stats(rows, field_names)
    errors: list[str] = []
    if not rows:
        errors.append("JSON API 校验提取结果为 0 行")
    elif coverage < 0.5:
        errors.append(f"JSON API 字段覆盖率过低（{coverage:.0%} < 50%）")
    return rows, coverage, stats, errors


def suggest_table_name(target_url: str, workflow_name: str = "") -> str:
    """Return a guaranteed-valid 2..48 char lowercase snake_case SQLite table name."""
    host = ""
    try:
        parsed = urlparse(target_url or "")
        host = (parsed.hostname or "").lower()
        if host.startswith("www."):
            host = host[4:]
    except Exception:
        host = ""
    raw = re.sub(r"[^a-z0-9]+", "_", host).strip("_")
    if not raw:
        raw = re.sub(r"[^a-z0-9]+", "_", (workflow_name or "").lower()).strip("_")
    if not raw or not raw[0].isalpha():
        raw = f"crawl_{raw or 'items'}"
    raw = raw[:44].rstrip("_")
    if len(raw) < 2:
        raw = "scraped_items"
    if raw in RESERVED_TABLES or raw.startswith("_"):
        raw = f"data_{raw}"[:48]
    return raw
