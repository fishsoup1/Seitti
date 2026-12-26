"""Pure eligibility checks for sharing an already verified, read-only preview.

The caller reads/writes the store and must revalidate each hit on fresh HTML.
No chat, page content, user-defined field labels or tool payloads are persisted.
"""
import re

from ai_agent_runtime import preview_checkpoint


# A URL is eligible only after the normal public-page loader accepts it. Avoid
# arbitrary subdomains, identifiers, encoded paths, search terms and credentials.
_PAGE = re.compile(
    r"https?://(?:(?:www|shop|news|books|store)\.)?"
    r"[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?\.(?:com|org|net|cn|com\.cn|io|co\.uk|edu)"
    r"(?:/(?:catalog|catalogue|products|items|shop|books|news|articles|list|index\.html))?/?"
)
_TEXT = {"标题", "名称", "商品标题", "商品名称", "价格", "销量", "日期", "时间", "摘要",
         "title", "name", "price", "sales", "date", "time", "summary"}
_LINK = {"链接", "商品链接", "详情链接", "url", "link"}
_PLURALS = {"titles": "title", "prices": "price", "links": "link", "names": "name"}
_WORDS = set("""
    product item card article news list catalog catalogue book quote row entry post
    products items books grid container results content main wrapper box info detail
    title name price sale sales date time summary text link url href cost amount
    next pagination pager page btn button nav current old new value inner outer
""".split())
_TAG = r"(?:main|section|ul|ol|li|article|div|span|h[1-6]|p|a|time|table|tbody|tr|td|strong|em|b|small)"
_NODE = re.compile(rf"(?P<tag>{_TAG})?(?P<classes>(?:[.#][a-z]+(?:[-_]+[a-z]+)*)*)")


def memory_key(cfg: dict, final_url: str) -> str | None:
    """Return a versioned page + ordered field key, or None to bypass memory.

    E.g. “采集标题和价格” at https://example.org/catalog is eligible. Even a
    keyword filter, a repair, an authenticated site state or a redirect opts out.
    """
    if (cfg.get("conversationPreview") is not True or cfg.get("mode", "compile") != "compile"
            or cfg.get("existingDsl") is not None or cfg.get("previewCheckpoint") is not None
            or any(cfg.get(k) for k in ("sampleHtml", "chatHistory", "failureSummary", "storageStatePath",
                                        "reverseIntent", "attachments", "skillIds", "cookies", "headers"))
            or not isinstance(final_url, str) or final_url != cfg.get("targetUrl") or not _PAGE.fullmatch(final_url)):
        return None
    goal = cfg.get("instruction")
    if not isinstance(goal, str) or len(goal) > 160 or cfg.get("currentGoal") not in (None, goal):
        return None
    match = re.fullmatch(r"(?:采集|提取|抓取|collect +|extract +|scrape +) *(.+?)[。.]?", goal.strip().lower())
    if not match:
        return None
    parts = re.split(r" *(?:[,，、和及]| +and +) *", match[1])
    names = [_PLURALS.get(part, part) for part in parts]
    if not 1 <= len(names) <= 12 or len(set(names)) != len(names) or not set(names) <= _TEXT | _LINK:
        return None
    return "v1|" + final_url + "|" + ",".join(names)


def _safe_css(selector: str) -> bool:
    # Only common semantic tags, classes and IDs joined by child/descendant
    # combinators. Arbitrary CSS identifiers can themselves contain private data.
    nodes = re.split(r" *> *| +", selector)
    if len(nodes) > 6:
        return False
    for node in nodes:
        match = _NODE.fullmatch(node)
        if not node or not match or any(word not in _WORDS for word in re.findall("[a-z]+", match["classes"])):
            return False
    return True


def reusable_plan(key: str, plan: dict, redact) -> dict | None:
    """Validate both writes and reads. Return normalized CSS mappings only.

    Reject truncation, extra/missing fields, reordering and optional fields.
    Reuse never authorizes a model action, tool call or navigation.
    """
    if not isinstance(key, str) or not isinstance(plan, dict):
        return None
    parts = key.split("|")
    if len(parts) != 3 or parts[0] != "v1" or not _PAGE.fullmatch(parts[1]):
        return None
    names = parts[2].split(",")
    fields = plan.get("fields")
    if (not isinstance(fields, list) or len(fields) != len(names) or not 1 <= len(names) <= 12
            or len(set(names)) != len(names) or not set(names) <= _TEXT | _LINK):
        return None
    saved = preview_checkpoint(plan, redact)
    if not saved or not _safe_css(saved["itemSelector"]):
        return None
    if saved["nextSelector"] and not _safe_css(saved["nextSelector"]):
        return None
    for name, field in zip(names, saved["fields"]):
        if (field["name"] != name or field.get("optional") or field.get("required") is False
                or field["extractType"] != ("href" if name in _LINK else "text")
                or not _safe_css(field["selector"])):
            return None
        field["required"] = True
    return saved
