"""Pure-memory validation for explicitly declared same-origin static iframe previews."""

import hashlib
import json
import re
from typing import Any, NoReturn

from lxml import etree, html as lxml_html

__all__ = ["declared_frames", "frame_receipt"]

_NOT_GRANTED = "frame-not-granted"
_NOT_STATIC = "frame-not-static"

_MAX_PATH_LENGTH = 160
_MAX_FRAMES = 4
_MAX_NAME_LENGTH = 40
_MAX_RAW_BYTES = 98_304
_MAX_ELEMENTS = 800

_PATH_RE = re.compile(r"/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*\.html")
_SELECTOR_RE = re.compile(
    r"iframe(?P<kind>[.#])(?P<ident>[A-Za-z_][A-Za-z0-9_-]{0,32})"
)
_TAG_NAME_RE = re.compile(r"[A-Za-z][A-Za-z0-9:-]*")
_NAME_RE = re.compile(r"[A-Za-z0-9_.\-\u3400-\u4dbf\u4e00-\u9fff ]+")
_HTML_WS_RE = re.compile(r"[ \t\n\f\r]+")
_HTML_WS_ONLY_RE = re.compile(r"[ \t\n\f\r]*")

_SENSITIVE_RE = re.compile(
    r"credential|password|passwd|username|session|token|secret|account|cookie"
    r"|authori[sz]ation|api[-_. ]?key|private[-_. ]?key",
    re.IGNORECASE,
)
_SENSITIVE_CJK = (
    "密码",
    "口令",
    "凭据",
    "凭证",
    "密钥",
    "秘钥",
    "私钥",
    "令牌",
    "会话",
    "账号",
    "帐号",
    "帐户",
    "账户",
    "授权",
    "认证",
    "登录",
    "登陆",
    "验证码",
    "密保",
    "票据",
    "身份证",
    "隐私",
)

_WINDOWS_RESERVED = frozenset(
    {"con", "prn", "aux", "nul"}
    | {f"com{i}" for i in range(1, 10)}
    | {f"lpt{i}" for i in range(1, 10)}
)
_RESERVED_NAMES = _WINDOWS_RESERVED | frozenset(
    {".", "..", "__proto__", "prototype", "constructor"}
)

_ALLOWED_TAGS = frozenset(
    {
        "html",
        "head",
        "title",
        "body",
        "main",
        "section",
        "article",
        "header",
        "footer",
        "aside",
        "nav",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "address",
        "div",
        "p",
        "hr",
        "pre",
        "blockquote",
        "figure",
        "figcaption",
        "ul",
        "ol",
        "li",
        "dl",
        "dt",
        "dd",
        "table",
        "caption",
        "thead",
        "tbody",
        "tfoot",
        "tr",
        "td",
        "th",
        "colgroup",
        "col",
        "span",
        "strong",
        "em",
        "b",
        "i",
        "u",
        "s",
        "small",
        "sub",
        "sup",
        "code",
        "kbd",
        "samp",
        "var",
        "cite",
        "q",
        "abbr",
        "dfn",
        "bdo",
        "time",
        "br",
        "del",
        "ins",
        "iframe",
    }
)
_ALLOWED_COMMON_ATTRS = frozenset(
    {"id", "class", "lang", "dir", "role", "aria-label"}
)
_ALLOWED_TABLE_SPAN_ATTRS = {
    "td": frozenset({"colspan", "rowspan"}),
    "th": frozenset({"colspan", "rowspan"}),
    "col": frozenset({"span"}),
    "colgroup": frozenset({"span"}),
}
_ALLOWED_IFRAME_ATTRS = frozenset({"id", "class", "src", "title", "lang", "dir"})

_HTML_UNKNOWN_TAG = etree.ErrorTypes.HTML_UNKNOWN_TAG
_ALLOWED_HTML5_UNKNOWN_RE = re.compile(
    r"Tag (?:article|section|main|header|footer|aside|nav|figure|figcaption|time) invalid"
)

_FRAME_KEYS = frozenset({"name", "selector", "target"})


def _reject(message: str) -> NoReturn:
    raise ValueError(message)


def _has_sensitive(value: str) -> bool:
    return bool(_SENSITIVE_RE.search(value)) or any(
        word in value for word in _SENSITIVE_CJK
    )


def _valid_path(value: Any) -> bool:
    if not isinstance(value, str) or len(value) > _MAX_PATH_LENGTH:
        return False
    if _PATH_RE.fullmatch(value) is None:
        return False
    return not _has_sensitive(value)


def _valid_name(value: Any) -> bool:
    if not isinstance(value, str) or not (1 <= len(value) <= _MAX_NAME_LENGTH):
        return False
    if value[0] == " " or value[-1] == " ":
        return False
    if _NAME_RE.fullmatch(value) is None or _has_sensitive(value):
        return False
    lowered = value.casefold()
    if lowered in _RESERVED_NAMES:
        return False
    return lowered.split(".", 1)[0] not in _WINDOWS_RESERVED


def _valid_selector(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    if _SELECTOR_RE.fullmatch(value) is None:
        return False
    return not _has_sensitive(value)


def _normalize_frames(frames: Any, parent: str, error: str) -> list[dict]:
    if not isinstance(frames, list) or not (1 <= len(frames) <= _MAX_FRAMES):
        _reject(error)

    normalized: list[dict] = []
    seen_names: set[str] = set()
    seen_selectors: set[str] = set()
    seen_targets: set[str] = set()

    for item in frames:
        if not isinstance(item, dict) or frozenset(item.keys()) != _FRAME_KEYS:
            _reject(error)
        name = item["name"]
        selector = item["selector"]
        target = item["target"]
        if (
            not _valid_name(name)
            or not _valid_selector(selector)
            or not _valid_path(target)
        ):
            _reject(error)
        if target == parent:
            _reject(error)
        if name in seen_names or selector in seen_selectors or target in seen_targets:
            _reject(error)
        seen_names.add(name)
        seen_selectors.add(selector)
        seen_targets.add(target)
        normalized.append({"name": name, "selector": selector, "target": target})

    return normalized


def _allowed_parser_error(entry: Any) -> bool:
    return (
        entry.type == _HTML_UNKNOWN_TAG
        and _ALLOWED_HTML5_UNKNOWN_RE.fullmatch(entry.message) is not None
    )


def _iframe_tags_balanced(text: str) -> bool:
    """Reject iframe markup that libxml would auto-close or treat as self-closing."""
    i = 0
    length = len(text)
    iframe_open = False

    while i < length:
        if text[i] != "<":
            i += 1
            continue

        if text.startswith("<!--", i):
            end = text.find("-->", i + 4)
            if end < 0:
                return False
            i = end + 3
            continue

        if text.startswith("<!", i) or text.startswith("<?", i):
            end = text.find(">", i + 2)
            if end < 0:
                return False
            i = end + 1
            continue

        if i + 1 >= length:
            i += 1
            continue

        if text[i + 1] == "/":
            name_match = _TAG_NAME_RE.match(text, i + 2)
            if name_match is None:
                i += 1
                continue
            name = name_match.group(0).lower()
            j = name_match.end()
            while j < length and text[j] in " \t\n\f\r":
                j += 1
            if j >= length or text[j] != ">":
                if name == "iframe":
                    return False
                i += 2
                continue
            if name == "iframe":
                if not iframe_open:
                    return False
                iframe_open = False
            i = j + 1
            continue

        name_match = _TAG_NAME_RE.match(text, i + 1)
        if name_match is None:
            i += 1
            continue
        name = name_match.group(0).lower()
        j = name_match.end()
        quote = None
        last_sig = ""
        tag_end = -1
        while j < length:
            ch = text[j]
            if quote is not None:
                if ch == quote:
                    quote = None
            elif ch in "'\"":
                quote = ch
            elif ch == ">":
                tag_end = j
                break
            elif ch not in " \t\n\f\r":
                last_sig = ch
            j += 1
        if tag_end < 0:
            return False
        if name == "iframe":
            if iframe_open or last_sig == "/":
                return False
            iframe_open = True
        i = tag_end + 1

    return not iframe_open


def _parse_parent_document(text: str, error: str) -> Any:
    if not _iframe_tags_balanced(text):
        _reject(error)
    parser = lxml_html.HTMLParser(
        no_network=True,
        huge_tree=False,
        recover=True,
        default_doctype=False,
    )
    try:
        root = lxml_html.document_fromstring(text, parser=parser)
    except (etree.LxmlError, ValueError):
        _reject(error)

    for entry in parser.error_log:
        if not _allowed_parser_error(entry):
            _reject(error)

    doctype = root.getroottree().docinfo.doctype
    if doctype and doctype.strip().lower() != "<!doctype html>":
        _reject(error)
    if root.tag != "html":
        _reject(error)
    return root


def _match_iframes(actual_iframes: list[Any], normalized: list[dict], error: str) -> None:
    if len(actual_iframes) != len(normalized):
        _reject(error)

    declaration_specs: list[tuple[str, str, str]] = []
    for frame in normalized:
        selector_match = _SELECTOR_RE.fullmatch(frame["selector"])
        declaration_specs.append(
            (
                selector_match.group("kind"),
                selector_match.group("ident"),
                frame["target"],
            )
        )

    matched_indices: list[int] = []
    for node in actual_iframes:
        class_attr = node.get("class")
        class_tokens = (
            {token for token in _HTML_WS_RE.split(class_attr) if token}
            if isinstance(class_attr, str)
            else set()
        )
        id_attr = node.get("id")

        hits: list[int] = []
        for index, (kind, ident, _target) in enumerate(declaration_specs):
            if kind == ".":
                hit = ident in class_tokens
            else:
                hit = id_attr == ident
            if hit:
                hits.append(index)

        if len(hits) != 1:
            _reject(error)
        hit_index = hits[0]
        if node.get("src") != declaration_specs[hit_index][2]:
            _reject(error)
        matched_indices.append(hit_index)

    if matched_indices != list(range(len(normalized))):
        _reject(error)


def _validate_parent_tree(root: Any, normalized: list[dict], error: str) -> None:
    element_count = 0
    actual_iframes: list[Any] = []

    for node in root.iter():
        tag = node.tag
        if not isinstance(tag, str):
            if tag is etree.Comment:
                continue
            _reject(error)
        tag = tag.lower()
        element_count += 1
        if element_count > _MAX_ELEMENTS or tag not in _ALLOWED_TAGS:
            _reject(error)

        if tag == "iframe":
            allowed_attrs = _ALLOWED_IFRAME_ATTRS
        else:
            allowed_attrs = _ALLOWED_COMMON_ATTRS | _ALLOWED_TABLE_SPAN_ATTRS.get(
                tag, frozenset()
            )
        for attr_name in node.attrib:
            if attr_name.lower() not in allowed_attrs:
                _reject(error)

        if tag == "iframe":
            if len(node) != 0:
                _reject(error)
            if node.text is not None and _HTML_WS_ONLY_RE.fullmatch(node.text) is None:
                _reject(error)
            if not isinstance(node.get("src"), str):
                _reject(error)
            actual_iframes.append(node)

    _match_iframes(actual_iframes, normalized, error)


def declared_frames(grant: dict, parent: str) -> list[dict]:
    """Return the validated frame declarations for ``parent`` from ``grant``."""
    if not isinstance(grant, dict) or not _valid_path(parent):
        _reject(_NOT_GRANTED)

    paths = grant.get("paths")
    if not isinstance(paths, list):
        _reject(_NOT_GRANTED)
    for path in paths:
        if not isinstance(path, str):
            _reject(_NOT_GRANTED)
    if parent not in paths:
        _reject(_NOT_GRANTED)

    public_frames = grant.get("publicFrames")
    public_views = grant.get("publicViews")
    if not isinstance(public_frames, dict) or not isinstance(public_views, dict):
        _reject(_NOT_GRANTED)

    frame_list = public_frames.get(parent)
    if not isinstance(frame_list, list):
        _reject(_NOT_GRANTED)

    normalized = _normalize_frames(frame_list, parent, _NOT_GRANTED)
    for frame in normalized:
        target = frame["target"]
        if target not in paths:
            _reject(_NOT_GRANTED)
        if not isinstance(public_views.get(target), dict):
            _reject(_NOT_GRANTED)

    return normalized


def frame_receipt(parent: str, frames: list[dict], raw: bytes) -> dict:
    """Validate a static parent document and return its frame metadata receipt."""
    if not _valid_path(parent):
        _reject(_NOT_STATIC)

    normalized = _normalize_frames(frames, parent, _NOT_STATIC)

    if not isinstance(raw, bytes) or not raw or len(raw) > _MAX_RAW_BYTES:
        _reject(_NOT_STATIC)
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        _reject(_NOT_STATIC)

    root = _parse_parent_document(text, _NOT_STATIC)
    _validate_parent_tree(root, normalized, _NOT_STATIC)

    frames_payload = [
        {"name": frame["name"], "selector": frame["selector"], "target": frame["target"]}
        for frame in normalized
    ]
    canonical = json.dumps(
        [parent, frames_payload],
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    revision = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return {"path": parent, "frames": frames_payload, "revision": revision}