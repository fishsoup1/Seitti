"""Offline validation for declared ordinary link fields.

The grant is treated as inert data: no paths are read, no URLs are built,
and no network or resource loading is performed.
"""

from __future__ import annotations

import re
from typing import Any

from lxml import etree, html
from lxml.cssselect import CSSSelector

__all__ = ["link_plan", "checked_link_values"]

_PLAN_ERROR = "link-not-granted"
_VALUE_ERROR = "link-value-unconfirmed"

_MAX_PATH_CHARS = 160
_MAX_BODY_BYTES = 98304
_MAX_ROWS = 120
_MAX_TARGETS = 64
_MIN_TARGETS = 1

_PATH_RE = re.compile(r"/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.html\Z")
_LIST_SELECTOR_RE = re.compile(
    r"(article|section|div|li|tr)\.([A-Za-z_][A-Za-z0-9_-]{0,32})\Z"
)
_ANCHOR_SELECTOR_RE = re.compile(r"a\.([A-Za-z_][A-Za-z0-9_-]{0,32})\Z")
_NAME_RE = re.compile(r"[A-Za-z0-9\u3400-\u9fff _.-]+\Z")
_ALLOWED_HTML5_UNKNOWN_TAG_RE = re.compile(
    r"Tag (?:article|section|main|header|footer|aside|nav|figure|figcaption|time) invalid\Z"
)
_DOCTYPE_RE = re.compile(r"<!DOCTYPE[ \t\r\n\f]+html[ \t\r\n\f]*>\Z", re.IGNORECASE)
_TAG_NAME_RE = re.compile(r"[A-Za-z][A-Za-z0-9:-]*")
_ASCII_WHITESPACE = " \t\r\n\f"

_PLAN_KEYS = frozenset({"source", "list", "selector", "targets"})
_DETAIL_KEYS = frozenset({"name", "selector"})

_SENSITIVE_ASCII_ANYWHERE = (
    "password",
    "passwd",
    "passcode",
    "passphrase",
    "pwd",
    "credential",
    "username",
    "session",
    "token",
    "secret",
    "account",
    "cookie",
    "authorization",
    "authorisation",
    "apikey",
    "privatekey",
    "accesskey",
    "secretkey",
    "clientsecret",
    "csrf",
    "xsrf",
    "captcha",
    "login",
    "signin",
    "signup",
    "oauth",
)
_SENSITIVE_ASCII_TOKENS = frozenset(
    {"auth", "cred", "creds", "key", "keys", "pass", "otp", "mfa"}
)
_SENSITIVE_CJK = (
    "密码",
    "账号",
    "帐号",
    "账户",
    "帐户",
    "用户名",
    "密钥",
    "秘钥",
    "私钥",
    "凭据",
    "凭证",
    "口令",
    "验证码",
    "校验码",
    "令牌",
    "会话",
    "授权",
    "登录",
    "登陆",
    "认证",
    "身份证",
    "银行卡",
    "手机号",
)

_PROTOTYPE_NAMES = frozenset(
    {
        "proto",
        "prototype",
        "constructor",
        "tostring",
        "valueof",
        "hasownproperty",
        "isprototypeof",
        "propertyisenumerable",
        "tolocalestring",
        "definegetter",
        "definesetter",
        "lookupgetter",
        "lookupsetter",
    }
)

_BLOCKED_TAGS = frozenset(
    {
        "script",
        "style",
        "iframe",
        "frame",
        "frameset",
        "object",
        "embed",
        "form",
        "input",
        "button",
        "textarea",
        "select",
        "link",
        "svg",
        "math",
        "template",
        "noscript",
        "canvas",
        "audio",
        "video",
        "base",
        "img",
        "source",
        "track",
        "picture",
        "applet",
        "param",
        "portal",
        "keygen",
    }
)

_BLOCKED_ATTRS = frozenset(
    {
        "src",
        "srcset",
        "action",
        "http-equiv",
        "style",
        "hidden",
        "aria-hidden",
        "inert",
        "formaction",
        "poster",
        "ping",
        "background",
        "manifest",
        "srcdoc",
    }
)


def _reject_plan() -> None:
    raise ValueError(_PLAN_ERROR) from None


def _reject_value() -> None:
    raise ValueError(_VALUE_ERROR) from None


def _identifier_compact_and_tokens(value: str) -> tuple[str, list[str]]:
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", value)
    tokens = [token.lower() for token in re.findall(r"[A-Za-z0-9]+", spaced)]
    return "".join(tokens), tokens


def _has_sensitive(value: str) -> bool:
    if any(term in value for term in _SENSITIVE_CJK):
        return True
    compact, tokens = _identifier_compact_and_tokens(value)
    if any(term in compact for term in _SENSITIVE_ASCII_ANYWHERE):
        return True
    return any(token in _SENSITIVE_ASCII_TOKENS for token in tokens)


def _has_prototype_name(value: str) -> bool:
    lowered = value.lower()
    compact = re.sub(r"[^a-z0-9]+", "", lowered)
    if compact in _PROTOTYPE_NAMES:
        return True
    tokens = re.findall(r"[a-z0-9]+", lowered)
    return any(token in _PROTOTYPE_NAMES for token in tokens)


def _valid_path(value: Any) -> bool:
    if type(value) is not str:
        return False
    if len(value) > _MAX_PATH_CHARS:
        return False
    if _PATH_RE.fullmatch(value) is None:
        return False
    return not _has_sensitive(value)


def _valid_target_path(value: Any, source: str) -> bool:
    return _valid_path(value) and value != source


def _valid_list_selector(value: Any) -> bool:
    if type(value) is not str:
        return False
    match = _LIST_SELECTOR_RE.fullmatch(value)
    return match is not None and not _has_sensitive(match.group(2))


def _valid_anchor_selector(value: Any) -> bool:
    if type(value) is not str:
        return False
    match = _ANCHOR_SELECTOR_RE.fullmatch(value)
    return match is not None and not _has_sensitive(match.group(1))


def _valid_detail_name(value: Any) -> bool:
    if type(value) is not str:
        return False
    if value != value.strip():
        return False
    if not (1 <= len(value) <= 40):
        return False
    if _NAME_RE.fullmatch(value) is None:
        return False
    if _has_sensitive(value):
        return False
    return not _has_prototype_name(value)


def _validate_plan_object(
    plan: Any,
) -> tuple[str, str, str, set[str]] | None:
    if type(plan) is not dict or len(plan) != len(_PLAN_KEYS):
        return None
    if set(plan.keys()) != _PLAN_KEYS:
        return None

    source = plan["source"]
    list_selector = plan["list"]
    anchor_selector = plan["selector"]
    targets = plan["targets"]

    if not _valid_path(source):
        return None
    if not _valid_list_selector(list_selector):
        return None
    if not _valid_anchor_selector(anchor_selector):
        return None
    if type(targets) is not list:
        return None
    if not (_MIN_TARGETS <= len(targets) <= _MAX_TARGETS):
        return None

    target_set: set[str] = set()
    for target in targets:
        if not _valid_target_path(target, source):
            return None
        if target in target_set:
            return None
        target_set.add(target)

    return source, list_selector, anchor_selector, target_set


def link_plan(
    grant: Any,
    source: Any,
    list_selector: Any,
    anchor_selector: Any,
) -> dict[str, Any]:
    """Validate an inert grant and return the canonical link plan."""

    if type(grant) is not dict:
        _reject_plan()
    if not _valid_path(source):
        _reject_plan()
    if not _valid_list_selector(list_selector):
        _reject_plan()
    if not _valid_anchor_selector(anchor_selector):
        _reject_plan()

    paths = grant.get("paths")
    if type(paths) is not list:
        _reject_plan()

    seen_paths: set[str] = set()
    for path in paths:
        if type(path) is not str or path == "":
            _reject_plan()
        if path in seen_paths:
            _reject_plan()
        seen_paths.add(path)

    if source not in seen_paths:
        _reject_plan()

    public_views = grant.get("publicViews")
    if type(public_views) is not dict or source not in public_views:
        _reject_plan()
    view = public_views[source]
    if type(view) is not dict:
        _reject_plan()

    view_list = view.get("list")
    if type(view_list) is not str or view_list != list_selector:
        _reject_plan()

    detail_link = view.get("detailLink")
    if type(detail_link) is not dict:
        _reject_plan()
    if set(detail_link.keys()) != _DETAIL_KEYS:
        _reject_plan()

    detail_name = detail_link.get("name")
    detail_selector = detail_link.get("selector")
    if not _valid_detail_name(detail_name):
        _reject_plan()
    if not _valid_anchor_selector(detail_selector):
        _reject_plan()
    if detail_selector != anchor_selector:
        _reject_plan()

    if "next" in view:
        next_decl = view["next"]
        if next_decl is not None:
            if type(next_decl) is not dict:
                _reject_plan()
            next_selector = next_decl.get("selector")
            if not _valid_anchor_selector(next_selector):
                _reject_plan()
            if next_selector == anchor_selector:
                _reject_plan()

    public_detail_links = grant.get("publicDetailLinks")
    if type(public_detail_links) is not dict or source not in public_detail_links:
        _reject_plan()
    raw_targets = public_detail_links[source]
    if type(raw_targets) is not list:
        _reject_plan()
    if not (_MIN_TARGETS <= len(raw_targets) <= _MAX_TARGETS):
        _reject_plan()

    targets: list[str] = []
    seen_targets: set[str] = set()
    for target in raw_targets:
        if not _valid_target_path(target, source):
            _reject_plan()
        if target in seen_targets:
            _reject_plan()
        if target not in seen_paths:
            _reject_plan()
        seen_targets.add(target)
        targets.append(target)

    return {
        "source": source,
        "list": list_selector,
        "selector": anchor_selector,
        "targets": targets,
    }


def _attribute_names(attribute_name: str) -> tuple[str, str]:
    lowered = attribute_name.lower()
    local = lowered.rsplit("}", 1)[-1].rsplit(":", 1)[-1]
    return lowered, local


def _find_markup_end(text: str, start: int) -> int | None:
    quote: str | None = None
    position = start
    length = len(text)
    while position < length:
        char = text[position]
        if quote is not None:
            if char == quote:
                quote = None
        elif char in ('"', "'"):
            quote = char
        elif char == "<":
            return None
        elif char == ">":
            return position
        position += 1
    return None


def _tag_content_ends_with_slash(inner: str) -> bool:
    quote: str | None = None
    last_significant = ""
    for char in inner:
        if quote is not None:
            if char == quote:
                quote = None
            continue
        if char in ('"', "'"):
            quote = char
            last_significant = char
        elif not char.isspace():
            last_significant = char
    return last_significant == "/"


def _validate_raw_markup(text: str) -> None:
    length = len(text)
    position = 0
    anchor_open = False
    doctype_count = 0

    while position < length:
        open_bracket = text.find("<", position)
        if open_bracket < 0:
            break

        if text.startswith("<!--", open_bracket):
            comment_end = text.find("-->", open_bracket + 4)
            if comment_end < 0:
                _reject_value()
            position = comment_end + 3
            continue

        if open_bracket + 1 >= length:
            break

        marker = text[open_bracket + 1]
        if marker == "!":
            end = _find_markup_end(text, open_bracket + 2)
            if end is None:
                _reject_value()
            declaration = text[open_bracket : end + 1]
            if _DOCTYPE_RE.fullmatch(declaration) is None:
                _reject_value()
            doctype_count += 1
            if doctype_count > 1:
                _reject_value()
            position = end + 1
            continue

        if marker == "?":
            end = _find_markup_end(text, open_bracket + 2)
            if end is None:
                _reject_value()
            position = end + 1
            continue

        if marker == "/":
            end = _find_markup_end(text, open_bracket + 2)
            if end is None:
                _reject_value()
            inner = text[open_bracket + 2 : end]
            match = _TAG_NAME_RE.match(inner)
            if match is None:
                _reject_value()
            tag_name = match.group(0).lower()
            remainder = inner[match.end() :]
            if remainder.strip(_ASCII_WHITESPACE) != "":
                _reject_value()
            if tag_name == "a":
                if not anchor_open:
                    _reject_value()
                anchor_open = False
            position = end + 1
            continue

        if marker.isascii() and marker.isalpha():
            end = _find_markup_end(text, open_bracket + 1)
            if end is None:
                _reject_value()
            inner = text[open_bracket + 1 : end]
            match = _TAG_NAME_RE.match(inner)
            if match is None:
                _reject_value()
            tag_name = match.group(0).lower()
            if tag_name == "a":
                if _tag_content_ends_with_slash(inner):
                    _reject_value()
                if anchor_open:
                    _reject_value()
                anchor_open = True
            position = end + 1
            continue

        position = open_bracket + 1

    if anchor_open:
        _reject_value()


def checked_link_values(plan: Any, body: Any) -> list[str]:
    """Validate plan and static HTML; return only row-ordered href values."""

    validated = _validate_plan_object(plan)
    if validated is None:
        _reject_value()
    source, list_selector, anchor_selector, allowed_targets = validated

    if type(body) is not bytes:
        _reject_value()
    if not (1 <= len(body) <= _MAX_BODY_BYTES):
        _reject_value()

    try:
        text = body.decode("utf-8", "strict")
    except UnicodeDecodeError:
        _reject_value()
    if "\x00" in text:
        _reject_value()

    _validate_raw_markup(text)

    parser = html.HTMLParser(
        no_network=True,
        huge_tree=False,
        recover=True,
        default_doctype=False,
    )
    try:
        root = html.document_fromstring(text, parser=parser)
    except (etree.LxmlError, ValueError, TypeError):
        _reject_value()
    if root is None:
        _reject_value()

    for error in parser.error_log:
        if error.type != etree.ErrorTypes.HTML_UNKNOWN_TAG:
            _reject_value()
        message = error.message
        if not isinstance(message, str):
            _reject_value()
        if _ALLOWED_HTML5_UNKNOWN_TAG_RE.fullmatch(message) is None:
            _reject_value()

    anchors: list[Any] = []
    for node in root.iter():
        tag = node.tag
        if tag is etree.Comment:
            continue
        if not isinstance(tag, str):
            _reject_value()

        tag_lower = tag.lower()
        local_tag = tag_lower.rsplit("}", 1)[-1].rsplit(":", 1)[-1]
        if tag_lower in _BLOCKED_TAGS or local_tag in _BLOCKED_TAGS:
            _reject_value()
        if local_tag == "a":
            anchors.append(node)

        for attribute_name in node.attrib.keys():
            if not isinstance(attribute_name, str):
                _reject_value()
            attr_lower, attr_local = _attribute_names(attribute_name)
            if attr_lower.startswith("on") or attr_local.startswith("on"):
                _reject_value()
            if attr_lower in _BLOCKED_ATTRS or attr_local in _BLOCKED_ATTRS:
                _reject_value()
            if attr_local == "href":
                if local_tag != "a" or attribute_name != "href":
                    _reject_value()

    list_css = CSSSelector(list_selector)
    anchor_css = CSSSelector(anchor_selector)

    rows = list_css(root)
    if not (1 <= len(rows) <= _MAX_ROWS):
        _reject_value()

    row_ids = {id(row) for row in rows}
    if len(row_ids) != len(rows):
        _reject_value()
    for row in rows:
        parent = row.getparent()
        while parent is not None:
            if id(parent) in row_ids:
                _reject_value()
            parent = parent.getparent()

    row_targets: list[str] = []
    target_ids: set[int] = set()
    for row in rows:
        matches = anchor_css(row)
        if len(matches) != 1:
            _reject_value()
        anchor = matches[0]
        anchor_id = id(anchor)
        if anchor_id in target_ids:
            _reject_value()
        target_ids.add(anchor_id)

        attrs = anchor.attrib
        if set(attrs.keys()) != {"class", "href"}:
            _reject_value()
        class_value = attrs.get("class")
        href = attrs.get("href")
        if type(class_value) is not str or type(href) is not str:
            _reject_value()
        if not _valid_target_path(href, source) or href not in allowed_targets:
            _reject_value()

        for child in anchor:
            if child.tag is etree.Comment:
                continue
            _reject_value()

        row_targets.append(href)

    document_matches = anchor_css(root)
    if len(document_matches) != len(row_targets):
        _reject_value()
    if {id(element) for element in document_matches} != target_ids:
        _reject_value()

    if len(anchors) != len(row_targets):
        _reject_value()
    if {id(element) for element in anchors} != target_ids:
        _reject_value()

    return row_targets