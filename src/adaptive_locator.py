# -*- coding: utf-8 -*-
"""Server-side adaptive element relocation for static (lxml) extraction.

The fingerprint schema mirrors the browser-side `ElementFingerprint` used by
`smart-xpath-stability.ts` and `playwright_extract.py`, so a task captured in
the picker can heal in both the Playwright and Scrapy engines.
"""

from __future__ import annotations

import math
import re

SAFE_FINGERPRINT_ATTRS = (
    "itemprop",
    "role",
    "data-testid",
    "data-test-id",
    "data-qa",
    "data-field",
    "rel",
    "type",
)
COMPATIBLE_INLINE_TAGS = frozenset({"span", "strong", "b", "em", "i", "small", "div", "p", "dd"})
COMPATIBLE_HEADING_TAGS = frozenset({"h1", "h2", "h3", "h4", "h5", "h6"})
SKIP_TAGS = frozenset({"script", "style", "noscript", "nav", "footer"})

TRANSIENT_CLASSES = re.compile(
    r"^(?:active|selected|hover|focus|open|disabled|first|last|even|odd|current|loading|skeleton|hidden|visible)$",
    re.I,
)
CSS_IN_JS_HASH_RE = re.compile(
    r"^(?:css-[a-z0-9]{4,}|sc-[a-zA-Z0-9_-]{4,}|jsx-\d{4,}|svelte-[a-z0-9]{4,}|go\d{5,}|jss\d+|"
    r"astro-[a-z0-9]{5,}|tw-[a-z0-9_-]+|_[a-zA-Z0-9]{5,}|[0-9a-f]{6,})$",
    re.I,
)
CSS_MODULE_SUFFIX_RE = re.compile(r"(?:__[a-zA-Z0-9]{5,}|_[a-f0-9]{5,})(?:_\d+)?$", re.I)
TAILWIND_LAYOUT_RE = re.compile(
    r"^(?:flex|inline-flex|grid|inline-grid|block|inline-block|contents|flow-root|relative|absolute|fixed|sticky|"
    r"static|truncate|antialiased|italic|underline|uppercase|lowercase|capitalize|sr-only|container)$"
)
TAILWIND_SPACING_RE = re.compile(
    r"^-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|w|h|"
    r"min-w|max-w|min-h|max-h|size|top|right|bottom|left|inset|z|order|col-span|row-span|"
    r"col-(?:xs|sm|md|lg|xl|xxl))-(?:\d+|auto|full|screen|px|min|max|fit)$",
    re.I,
)
TAILWIND_STYLE_RE = re.compile(
    r"^(?:text|bg|border|ring|shadow|rounded|font|leading|tracking|opacity|items|justify|content|self|place|"
    r"overflow|cursor|select|transition|duration|ease)-(?:xs|sm|base|lg|xl|\d+xl|none|tight|normal|wide|"
    r"light|medium|semibold|bold|extrabold|left|center|right|start|end|between|around|evenly|stretch|auto|"
    r"hidden|scroll|pointer|all|colors|\d{2,3}|white|black|transparent|current|"
    r"(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|"
    r"violet|purple|fuchsia|pink|rose)-\d{2,3})$"
)
BUSINESS_VALUE_RE = re.compile(r"\d{4,}|[0-9a-f]{8,}|[A-Z]{2,}-\d+|https?://|/[^\s'\"]+/|@|[¥$€£]", re.I)


def _norm_text(raw: str) -> str:
    return " ".join(str(raw or "").split())


_CURRENCY_RE = re.compile(r"[¥$€£]|(?:RMB|USD|CNY)\s*\d", re.I)
_DATE_RE = re.compile(r"^\d{4}[-/年]\d{1,2}")
_URL_RE = re.compile(r"^https?://", re.I)
_NUMERIC_RE = re.compile(r"[+-]?\d+(?:[.,]\d+)?%?")
_UTILITY_PUNCT_RE = re.compile(r"[:\[\]/!]")


def classify_text_pattern(raw: str) -> str:
    s = _norm_text(raw)
    if not s:
        return "empty"
    if _CURRENCY_RE.search(s):
        return "currency"
    if _DATE_RE.match(s):
        return "date"
    if _URL_RE.match(s):
        return "url_like"
    if _NUMERIC_RE.fullmatch(s):
        return "numeric"
    if len(s) <= 12:
        return "short_label"
    if len(s) <= 80:
        return "title_phrase"
    return "long_body"


def is_hash_or_utility_class(raw_token) -> bool:
    t = str(raw_token or "").strip()
    if not t or len(t) > 44:
        return True
    if _UTILITY_PUNCT_RE.search(t):
        return True
    if TRANSIENT_CLASSES.match(t):
        return True
    if CSS_IN_JS_HASH_RE.match(t) or CSS_MODULE_SUFFIX_RE.search(t):
        return True
    if TAILWIND_LAYOUT_RE.match(t) or TAILWIND_SPACING_RE.match(t) or TAILWIND_STYLE_RE.match(t):
        return True
    return False


def _tag_of(el) -> str:
    tag = getattr(el, "tag", None)
    return str(tag).lower() if isinstance(tag, str) else ""


def _parent_el(el):
    try:
        parent = el.getparent()
    except Exception:
        return None
    return parent if parent is not None and _tag_of(parent) else None


def _element_children(el) -> list:
    try:
        return [c for c in el if _tag_of(c)]
    except Exception:
        return []


def _text_content(el) -> str:
    try:
        return str(el.text_content() or "")
    except Exception:
        try:
            return "".join(str(t) for t in el.itertext())
        except Exception:
            return ""


def _class_list(el) -> list[str]:
    try:
        raw = el.attrib.get("class") if el is not None else ""
    except Exception:
        raw = ""
    return [c for c in str(raw or "").split() if c]


def _stable_classes(el) -> list[str]:
    if el is None:
        return []
    out = []
    for token in _class_list(el):
        if re.match(r"^[a-zA-Z][a-zA-Z0-9_-]{1,36}$", token) and not is_hash_or_utility_class(token):
            out.append(token)
            if len(out) >= 4:
                break
    return out


def _safe_attrs(el) -> dict[str, str]:
    out: dict[str, str] = {}
    if el is None:
        return out
    for attr in SAFE_FINGERPRINT_ATTRS:
        val = str(el.attrib.get(attr) or "").strip()
        if val and len(val) <= 40 and not BUSINESS_VALUE_RE.search(val):
            out[attr] = val
    return out


def _doc_stop(el):
    try:
        root = el.getroottree().getroot()
    except Exception:
        root = None
    cur = el
    depth = 0
    body = None
    while cur is not None and depth < 24:
        if _tag_of(cur) == "body":
            body = cur
            break
        cur = _parent_el(cur)
        depth += 1
    return body if body is not None else root


def rel_depth(el, scope=None) -> int:
    stop = scope if scope is not None else _doc_stop(el)
    d = 0
    cur = el
    while cur is not None and cur is not stop and d < 16:
        d += 1
        cur = _parent_el(cur)
    return d


def capture_fingerprint(el, scope=None) -> dict:
    parent = _parent_el(el)
    grand = _parent_el(parent) if parent is not None else None
    siblings = _element_children(parent) if parent is not None else []
    child_index = siblings.index(el) if el in siblings else 0
    ancestors: list[str] = []
    cur = parent
    depth = 0
    while cur is not None and depth < 6:
        tag = _tag_of(cur)
        if tag in ("body", "html"):
            break
        ancestors.append(tag)
        cur = _parent_el(cur)
        depth += 1
    fp = {
        "tag": _tag_of(el),
        "parentTag": _tag_of(parent) if parent is not None else "",
        "grandParentTag": _tag_of(grand) if grand is not None else "",
        "stableClasses": _stable_classes(el),
        "parentStableClasses": _stable_classes(parent),
        "stableAttrs": _safe_attrs(el),
        "siblingTags": [_tag_of(s) for s in siblings[:8]],
        "childIndex": child_index,
        "depth": rel_depth(el, scope),
        "textPattern": classify_text_pattern(_text_content(el)),
        "hasHref": "href" in el.attrib,
        "hasSrc": "src" in el.attrib,
    }
    if parent is not None:
        fp["parentTextPattern"] = classify_text_pattern(_text_content(parent))
        parent_attrs = _safe_attrs(parent)
        if parent_attrs:
            fp["parentAttrs"] = parent_attrs
    if ancestors:
        fp["ancestors"] = ancestors
    if not fp["parentTag"]:
        fp.pop("parentTag")
    if not fp["grandParentTag"]:
        fp.pop("grandParentTag")
    return fp


def score_fingerprint(cand, fp: dict, scope=None, _ctx=None) -> float:
    if not isinstance(fp, dict):
        return 0.0
    ctag = _tag_of(cand)
    fp_tag = str(fp.get("tag") or "").lower()
    if not ctag or ctag in SKIP_TAGS:
        return 0.0
    if fp.get("hasSrc") and ctag != "img" and "src" not in cand.attrib:
        return 0.0
    if not fp.get("hasSrc") and ctag == "img":
        return 0.0

    if ctag == fp_tag:
        tag_score = 1.0
    elif ctag in COMPATIBLE_INLINE_TAGS and fp_tag in COMPATIBLE_INLINE_TAGS:
        tag_score = 0.65
    elif ctag in COMPATIBLE_HEADING_TAGS and fp_tag in COMPATIBLE_HEADING_TAGS:
        tag_score = 0.75
    else:
        return 0.0

    cand_href = "href" in cand.attrib
    cand_src = "src" in cand.attrib
    if bool(fp.get("hasHref")) != cand_href:
        return 0.0
    href_score = 1.0 if bool(fp.get("hasHref")) == cand_href else 0.0
    src_score = 1.0 if bool(fp.get("hasSrc")) == cand_src else 0.0

    cand_pat = classify_text_pattern(_text_content(cand))
    fp_pat = str(fp.get("textPattern") or "")
    if not fp_pat or cand_pat == fp_pat:
        pat_score = 1.0
    elif {fp_pat, cand_pat} <= {"short_label", "title_phrase"}:
        pat_score = 0.4
    else:
        pat_score = 0.0

    parent = _parent_el(cand)
    grand = _parent_el(parent) if parent is not None else None
    p_match = 1.0 if fp.get("parentTag") and parent is not None and _tag_of(parent) == str(fp.get("parentTag")).lower() else 0.0
    gp_match = (
        1.0
        if fp.get("grandParentTag") and grand is not None and _tag_of(grand) == str(fp.get("grandParentTag")).lower()
        else 0.0
    )
    cand_depth = rel_depth(cand, scope)
    depth_sim = (
        max(0.0, 1.0 - abs(cand_depth - int(fp["depth"])) / 4.0)
        if isinstance(fp.get("depth"), (int, float))
        else 0.7
    )
    if parent is not None:
        if _ctx is not None:
            pid = id(parent)
            cached = _ctx["siblings"].get(pid)
            if cached is None:
                sibs = _element_children(parent)
                idx_map = {id(el): idx for idx, el in enumerate(sibs)}
                cached = (parent, sibs, idx_map)
                _ctx["siblings"][pid] = cached
            siblings = cached[1]
            cand_idx = cached[2].get(id(cand), 0)
        else:
            siblings = _element_children(parent)
            cand_idx = siblings.index(cand) if cand in siblings else 0
    else:
        siblings = []
        cand_idx = 0
    idx_sim = (
        max(0.0, 1.0 - abs(cand_idx - int(fp["childIndex"])) / 4.0)
        if isinstance(fp.get("childIndex"), (int, float))
        else 0.7
    )
    sib_overlap = 0.5
    ref_sibs = fp.get("siblingTags")
    if isinstance(ref_sibs, list) and ref_sibs and siblings:
        ref_set = _ctx["ref_sib_set"] if _ctx is not None else {str(x).lower() for x in ref_sibs}
        hit = sum(1 for s in siblings[:8] if _tag_of(s) in ref_set)
        sib_overlap = hit / max(len(ref_sibs), min(8, len(siblings)))

    attr_class_bonus = 0.0
    fp_attrs = fp.get("stableAttrs")
    if isinstance(fp_attrs, dict) and fp_attrs:
        matched = sum(1 for k, v in fp_attrs.items() if cand.attrib.get(str(k)) == str(v))
        attr_class_bonus = (matched / len(fp_attrs)) * 0.15
    if attr_class_bonus == 0.0:
        cand_classes = {c for c in _class_list(cand) if not is_hash_or_utility_class(c)}
        fp_classes = fp.get("stableClasses")
        if isinstance(fp_classes, list) and fp_classes and cand_classes:
            overlap = sum(1 for c in fp_classes if str(c) in cand_classes)
            if overlap > 0:
                attr_class_bonus = (overlap / len(fp_classes)) * 0.15
        if attr_class_bonus == 0.0 and len(_element_children(cand)) <= 1:
            attr_class_bonus = 0.07

    base = (
        tag_score * 0.22
        + href_score * 0.1
        + src_score * 0.04
        + pat_score * 0.14
        + p_match * 0.08
        + gp_match * 0.05
        + depth_sim * 0.07
        + idx_sim * 0.08
        + sib_overlap * 0.07
        + attr_class_bonus
    )

    # Optional parent context (new captures only). Existing fingerprints keep the
    # original 1.0 weighting so historical scores remain unchanged.
    has_ctx = False
    ctx = 0.0
    if parent is not None and isinstance(fp.get("parentAttrs"), dict) and fp["parentAttrs"]:
        has_ctx = True
        p_attrs = fp["parentAttrs"]
        matched = sum(1 for k, v in p_attrs.items() if str(parent.attrib.get(str(k)) or "") == str(v))
        ctx += (matched / len(p_attrs)) * 0.4
    if parent is not None and isinstance(fp.get("parentTextPattern"), str) and fp["parentTextPattern"]:
        has_ctx = True
        if classify_text_pattern(_text_content(parent)) == fp["parentTextPattern"]:
            ctx += 0.3
    if parent is not None and isinstance(fp.get("ancestors"), list) and fp["ancestors"]:
        has_ctx = True
        ref_chain = _ctx["ref_chain"] if _ctx is not None else [str(x).lower() for x in fp["ancestors"]][:6]
        cand_chain = []
        cur = parent
        guard = 0
        while cur is not None and guard < 6:
            tag = _tag_of(cur)
            if tag in ("body", "html"):
                break
            cand_chain.append(tag)
            cur = _parent_el(cur)
            guard += 1
        pos_hits = sum(1 for a, b in zip(ref_chain, cand_chain) if a == b)
        ctx += (pos_hits / max(len(ref_chain), len(cand_chain), 1)) * 0.3
    total = base * 0.88 + min(1.0, ctx) * 0.12 if has_ctx else base
    return math.floor(min(1.0, total) * 1000.0 + 0.5) / 1000.0


def absolute_xpath(el) -> str:
    try:
        return str(el.getroottree().getpath(el))
    except Exception:
        return ""


def relative_xpath(el, scope) -> str:
    parts: list[str] = []
    cur = el
    guard = 0
    while cur is not None and cur is not scope and _tag_of(cur) not in ("body", "html") and guard < 24:
        tag = _tag_of(cur)
        idx = 1
        sib = cur.getprevious()
        while sib is not None:
            if _tag_of(sib) == tag:
                idx += 1
            sib = sib.getprevious()
        parts.insert(0, f"{tag}[{idx}]")
        cur = _parent_el(cur)
        guard += 1
    prefix = "./" if scope is not None else "//"
    return prefix + "/".join(parts) if parts else "."


def relocate_fingerprint(root, fp: dict, scope=None, threshold: float = 0.66, max_candidates: int = 5000):
    """Scan `root` for the best fingerprint match; returns a match dict or None."""
    if root is None or not isinstance(fp, dict):
        return None
    best = None
    best_score = 0.0
    tied = 0
    scanned = 0
    try:
        iterator = root.iter()
    except Exception:
        return None
    ref_sibs = fp.get("siblingTags")
    ref_anc = fp.get("ancestors")
    ctx = {
        "siblings": {},
        "ref_sib_set": {str(x).lower() for x in ref_sibs} if isinstance(ref_sibs, list) and ref_sibs else set(),
        "ref_chain": [str(x).lower() for x in ref_anc][:6] if isinstance(ref_anc, list) and ref_anc else [],
    }
    for cand in iterator:
        if not _tag_of(cand):
            continue
        scanned += 1
        if scanned > max_candidates:
            break
        if _tag_of(cand) in SKIP_TAGS:
            continue
        s = score_fingerprint(cand, fp, scope, ctx)
        if s > best_score + 1e-9:
            best = cand
            best_score = s
            tied = 1
        elif best is not None and abs(s - best_score) <= 1e-9 and s > 0:
            tied += 1
    if best is None or best_score < threshold:
        return None
    return {
        "element": best,
        "score": best_score,
        "tied": tied,
        "suggestedAbsXPath": absolute_xpath(best),
        "suggestedRelXPath": relative_xpath(best, scope),
    }