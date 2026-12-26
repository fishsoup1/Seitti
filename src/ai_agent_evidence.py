"""Select representative, related DOM branches when a redacted page exceeds its prompt budget."""

import re
from collections import defaultdict
from heapq import heappush, heappushpop, heappop

from lxml import etree, html
from browser_observe import redact_url

_ALIASES = (
    ("价格", "售价", "金额", "price", "cost"),
    ("标题", "名称", "title", "name"),
    ("销量", "sales", "sold"),
    ("商品", "product", "goods"),
    ("图片", "image", "img"),
    ("日期", "时间", "date", "time"),
)
_NEXT = re.compile(r"\bnext\b|nextpage|下一页|下页|下一頁|下一章|[›»]")
_CONTENT = re.compile(r"article|product|item|row|result|card|listing|content|goods|detail|main")
_NOISE = re.compile(r"\b(nav|header|footer|menu|sidebar|advert|banner|aside)\b")
_ATTRIBUTES = ("class", "id", "itemprop", "rel", "role", "title", "aria-label", "alt", "href", "src")
_SKIP = frozenset(("script", "style", "noscript", "svg", "template", "input", "textarea", "iframe", "meta"))


def _terms(goal):
    query = goal[:2000].lower()
    words = re.findall(r"[a-z][a-z0-9_-]{2,}|[\u4e00-\u9fff]{2,}", query)[:16]
    for group in _ALIASES:
        if any(term in query for term in group):
            words.extend(group)
    return tuple(dict.fromkeys(words))


def _visible(node):
    return (isinstance(node.tag, str) and node.tag not in _SKIP and "hidden" not in node.attrib
            and node.get("aria-hidden", "").lower() != "true")


def _sample_children(parent, terms, attempt):
    """Keep a bounded sample before Python traverses each repeated row's subtree."""
    groups = defaultdict(list)
    crowded = set()
    start = (attempt * 3) % len(parent)
    for index, child in enumerate(parent):
        if not _visible(child):
            parent.remove(child)
            continue
        # Adjacent spans may be different columns. Limit distinct buckets too:
        # some sites generate a unique CSS class for every single item.
        role = child.get("itemprop") or child.get("role") or child.get("class", "").split(" ", 1)[0]
        key = (child.tag, role)
        if len(groups) >= 32 and key not in groups:
            key = None
        heap = groups[key]
        # Native serialization avoids creating a Python element and score entry
        # for every descendant. This temporary string is never sent to the model.
        markup = etree.tostring(child, encoding="unicode", method="html", with_tail=False).lower()
        rank = 2 * sum(word in markup for word in terms) + bool(_CONTENT.search(markup))
        if ("<a " in markup or "<a>" in markup or "<button" in markup) and _NEXT.search(markup.replace("_", " ")):
            rank += 100
        # Give a different set of equally relevant rows priority on retry.
        entry = (rank, index >= start, -index, child)
        if len(heap) < 5 and key not in crowded:
            heappush(heap, entry)
        else:
            discarded = heappushpop(heap, entry)
            parent.remove(discarded[-1])
            if key not in crowded:
                crowded.add(key)
                parent.remove(heappop(heap)[-1])


def select_page_evidence(cleaned: str, limit: int, goal: str, attempt: int) -> str:
    """Sample repeated rows, then rank descendants. Keep original order and actual ancestry.

    Input has already passed the driver's mode-specific redaction. Do not fetch
    anything or add attributes that weren't present on the original element.
    """
    try:
        root = html.fromstring(cleaned)
    except (etree.ParserError, ValueError):
        return cleaned[:limit]
    terms = _terms(goal)
    if not _visible(root):
        return ""
    scores = {}

    def visit(node):
        if len(node) > 5:
            _sample_children(node, terms, attempt)
        for child in node:
            if _visible(child):
                visit(child)
            else:
                node.remove(child)
        attrs = node.attrib
        for key, value in node.items():
            if key not in _ATTRIBUTES or not value:
                del attrs[key]
            elif "=" in value or len(value) > 120:
                attrs[key] = redact_url(value)[:120]
        if node.tail:
            tail = node.tail[:70]
            node.tail = redact_url(tail) if "=" in tail else tail
        text = (node.text or "")[:160]
        if "=" in text:
            text = redact_url(text)
        label = " ".join([node.tag, *(attrs[k] for k in attrs if k not in ("src", "href")), text[:160]]).lower()
        if text:
            node.text = text
        score = 6 * min(3, sum(word in label for word in terms))
        if node.tag in ("a", "button") and _NEXT.search(label.replace("_", " ")):
            score += 30
        if _CONTENT.search(label) or node.tag in ("tr", "table", "h1", "h2"):
            score += 3

        if len(node):
            score = max(score, max(scores[child] for child in node))
            if len(node) > 1:
                score += 1
        if _NOISE.search(label) and score < 30:
            score -= 8
        scores[node] = score

    visit(root)
    # Serialise only the sampled tree. Remove low priority branches whole,
    # without detaching a selected field from its list or table.
    result = html.tostring(root, encoding="unicode", with_tail=False)
    if len(result) <= limit:
        return result
    branches = sorted(root.iterdescendants(), key=scores.get)
    size = len(result)
    for child in branches:
        if size <= limit:
            break
        parent = child.getparent()
        if parent is None or not any(a is root for a in child.iterancestors()):
            continue
        if len(parent) == 1 and parent is root:
            continue
        size -= len(html.tostring(child, encoding="unicode"))
        parent.remove(child)
    return html.tostring(root, encoding="unicode", with_tail=False)[:limit]
