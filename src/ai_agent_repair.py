"""Local checks and bounded feedback for compile-to-DSL retries."""
from ai_agent_sniff import verify_json_plan as _verify_json_sample


def field_errors(plan, stats):
    """All named columns need evidence unless explicitly marked optional."""
    by_name = {s["name"]: s for s in stats}
    errors = []
    for i, field in enumerate(plan.get("fields") or [], 1):
        if not isinstance(field, dict):
            continue
        name = str(field.get("name") or f"field_{i}")
        required = field.get("required") is True
        if not required and (field.get("optional") is True or field.get("required") is False):
            continue
        if not str(field.get("selector") or "").strip():
            errors.append(f"字段 `{name}` 缺少选择器")
            continue
        stat = by_name.get(name)
        if not stat or not stat["nonEmpty"]:
            errors.append(f"字段 `{name}` 整列为空，请重新定位该字段")
        elif required and stat["nonEmpty"] < stat["total"]:
            errors.append(f"必填字段 `{name}` 仅命中 {stat['nonEmpty']}/{stat['total']} 行")
    return errors


def retry_fields(plan):
    """A retry cannot succeed by dropping a failed column or downgrading it."""
    return {
        str(f["name"]): f.get("required") is True
        for f in plan.get("fields") or []
        if isinstance(f, dict) and f.get("name") and (
            f.get("required") is True or (f.get("optional") is not True and f.get("required") is not False)
        )
    }


def check_retry_fields(plan, expected):
    current = retry_fields(plan)
    return [f"请保留字段 `{name}` 和原有必填要求"
            for name, required in expected.items()
            if name not in current or (required and not current[name])]


def verify_json_plan(candidates, plan, apply_cleaners):
    # Never validate against an unrelated first response and compile another URL.
    url = str(plan.get("apiUrl") or "").strip()
    matching = [c for c in candidates if url and url in (c.get("url"), c.get("rawUrl"))]
    if not matching or not plan.get("itemsPath"):
        return [], 0.0, [], ["请使用已观察到的 JSON API 地址和 itemsPath，或改用 DOM 规则"]
    rows, coverage, stats, errors = _verify_json_sample(matching, plan, apply_cleaners)
    if rows:
        errors.extend(field_errors(plan, stats))
    return rows, coverage, stats, errors


def repair_feedback(plan, errors, stats, redact):
    # Keep raw rows and response payloads out of model feedback and UI events.
    summary = redact("; ".join(dict.fromkeys(errors)))[:600]
    selectors = [
        (str(f.get("name") or "")[:40], str(f.get("selector") or "")[:120])
        for f in (plan.get("fields") or [])[:12] if isinstance(f, dict)
    ]
    progress = (plan.get("strategy") or "dom", summary,
                [(s["name"], s["nonEmpty"], s["total"]) for s in stats])
    feedback = "PREVIOUS_ATTEMPT_ERRORS: " + summary
    if selectors:
        feedback += "\nKeep working fields and return the complete corrected plan. Previous mappings: " + redact(str(selectors))[:700]
    return summary, progress, feedback
