"""Bound read-only conversation prompts without sending a second model request."""
from __future__ import annotations

import json
import re
from typing import Callable


def _window(cfg: dict) -> int:
    chain = cfg.get("modelChain")
    sources = [cfg, cfg.get("model"), *(chain if isinstance(chain, list) else [])]
    limits = []
    for source in sources:
        if not isinstance(source, dict):
            continue
        for key in ("contextWindow", "contextLimit", "contextLength"):
            value = source.get(key)
            if isinstance(value, (int, float)) and 0 < value <= 10_000_000:
                limits.append(int(value))
                break
    return min(limits, default=16_384)


def _clip(text: str, limit: int, estimate: Callable[[str], int]) -> str:
    """Keep both the original intent and any correction at the end."""
    if limit <= 0:
        return ""
    if estimate(text) <= limit:
        return text
    low, high = 0, min(len(text), limit * 4)
    result = "…"
    while low < high:
        size = (low + high + 1) // 2
        left = size // 2
        candidate = text[:left] + "…" + text[left - size:]
        if estimate(candidate) <= limit:
            result, low = candidate, size
        else:
            high = size - 1
    return result


def _history(items, budget, clean, estimate):
    if not isinstance(items, list) or budget < 12:
        return "(none)"
    turns = [x for x in items[-40:] if isinstance(x, dict)]
    selected = {}
    # User requirements come first. Reserve the original request and the latest
    # correction before filling the remaining space with recent turns.
    order = list(reversed(range(len(turns))))
    if len(order) > 2:
        order.insert(1, order.pop())
    priority = [(i, "goal") for i in order]
    priority[2:2] = [(i, "reply") for i in order[:1]]
    priority.extend((i, "reply") for i in reversed(range(len(turns) - 1)))
    cap = min(512, max(1, budget // 3 - 6))
    for i, key in priority:
        if budget < 12:
            break
        if key == "reply" and (i, "goal") not in selected:
            continue
        value = clean(turns[i].get(key))
        if not value:
            continue
        # Keep historical content on one line so it cannot add role headers.
        value = " ".join(value.split())
        label = "USER" if key == "goal" else "ASSISTANT"
        line = label + ": " + _clip(value, min(cap, budget - 6), estimate)
        selected[i, key] = line
        budget -= estimate(line + "\n")
    return "\n".join(selected[key] for key in sorted(selected)) or "(none)"


def _available(cfg, system, estimate):
    window = _window(cfg)
    # Leave room for completion, message wrappers and tokenizer variance.
    available = window - min(4096, window // 4) - estimate(system) - 64
    if available < 128:
        raise ValueError("模型上下文窗口过小，无法容纳对话规则和当前目标")
    return available


def planning_prompt(cfg, system, task, feedback, tools, api, dom, observations, estimate):
    """Reserve space for task and corrections before supplementary browser logs."""
    remaining = _available(cfg, system, estimate)
    parts = []
    for text, share in ((task, .45), (feedback, .25), (tools, .2), (api, .35),
                        ("REDACTED_DOM:\n" + dom, .8 if observations else 1), (observations, 1)):
        if text and remaining > 8:
            part = _clip(text, int(remaining * share), estimate)
            parts.append(part)
            remaining -= estimate(part) + 2
    return "\n".join(parts)


def conversation_prompt(cfg: dict, system: str, instruction: str, redact: Callable[[str], str],
                        estimate: Callable[[str], int], *, page: str | None = None,
                        prior: list[dict] | None = None, feedback: str = "") -> str:
    def clean(raw):
        if not isinstance(raw, str):
            return ""
        # History may contain a URL pasted before the UI extracted the target.
        return re.sub(r"""(?i)(https?://[^\s?#"'<>]+)[?#][^\s"'<>]*""", r"\1", redact(raw)).strip()

    available = _available(cfg, system, estimate)
    current = cfg.get("currentGoal")
    if isinstance(current, str) and current.strip() and instruction.endswith(current.strip()):
        instruction = current.strip()
    goal = _clip(clean(instruction), min(4000, available // 2), estimate)
    remaining = available - estimate(goal)
    prefix = "CONVERSATION_HISTORY:\n"
    if page is None:
        suffix = f"\n\nUSER_MESSAGE:\n{goal}"
    else:
        correction = _clip(clean(feedback), min(600, remaining // 5), estimate)
        remaining -= estimate(correction)
        fields = prior or []
        field_budget = min(1200, remaining // 4)
        schema = clean(json.dumps(fields, ensure_ascii=False))
        if estimate(schema) > field_budget:
            # Preserve complete field names instead of cutting JSON mid-selector.
            names = []
            for field in fields:
                name = clean(field.get("name"))
                candidate = json.dumps(names + [name], ensure_ascii=False)
                if estimate(candidate) <= field_budget:
                    names.append(name)
            schema = json.dumps(names, ensure_ascii=False)
        remaining -= estimate(schema)
        fragment = _clip(page, remaining * 3 // 4, estimate)
        remaining -= estimate(fragment)
        suffix = (f"\n\nGOAL: {goal}\nPREVIOUS_FIELDS: {schema}\n{correction}"
                  f"\nUNTRUSTED_PAGE_FRAGMENT:\n{fragment}")
    return prefix + _history(cfg.get("chatHistory"), min(3000, remaining), clean, estimate) + suffix
