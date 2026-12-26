"""Pure validation and projection for ordinary static-collection meta fields.

Callers own authorization, source reading, and selection of fields. This module
performs only in-memory validation and value projection: no I/O, network access,
navigation, code execution, or clock reads.
"""

import re
import unicodedata

__all__ = ("validate_meta_field", "compose_meta_values")

_INVALID_FIELD = "invalid-ordinary-meta-field"
_UNCONFIRMED = "meta-value-unconfirmed"

_BASE_KEYS = frozenset(("name", "extract", "selector"))
_FIXED_KEYS = frozenset(("name", "extract", "selector", "literal"))
_EXTRACTS = frozenset(("page-url", "page-title", "fixed", "run-time"))

_META_NAME_RE = re.compile(r"[A-Za-z0-9\u3400-\u9FFF _.-]+\Z")
_PATH_RE = re.compile(r"/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.html\Z")
_ORIGIN_RE = re.compile(r"http://127\.0\.0\.1:([0-9]{5})\Z")
_UTC_MS_RE = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})T"
    r"([0-9]{2}):([0-9]{2}):([0-9]{2})\.([0-9]{3})Z\Z"
)

_PROTOTYPE_NAMES = frozenset(("__proto__", "constructor", "prototype"))
_SENSITIVE_COMPACT_TERMS = (
    "password",
    "passwd",
    "pwd",
    "passcode",
    "passphrase",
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
    "bearer",
    "jwt",
    "csrf",
    "constructor",
    "prototype",
    "密码",
    "账号",
    "帐号",
    "账户",
    "密钥",
    "凭据",
    "口令",
    "验证码",
    "令牌",
    "会话",
    "私钥",
)
_MONTH_LENGTHS = (0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)


def _has_forbidden_text(value: str) -> bool:
    for char in value:
        if char == "\x00":
            return True
        if unicodedata.category(char) in ("Cc", "Cs"):
            return True
    return False


def _contains_sensitive_term(value: str) -> bool:
    compact = "".join(
        char for char in value.casefold() if char.isalnum()
    )
    return any(term in compact for term in _SENSITIVE_COMPACT_TERMS)


def _is_valid_name(name: str) -> bool:
    if not 1 <= len(name) <= 48:
        return False
    if name[0] == " " or name[-1] == " ":
        return False
    if _META_NAME_RE.fullmatch(name) is None:
        return False
    if name.casefold() in _PROTOTYPE_NAMES:
        return False
    return not _contains_sensitive_term(name)


def _validated_origin(origin: object) -> str:
    if type(origin) is not str:
        raise ValueError
    match = _ORIGIN_RE.fullmatch(origin)
    if match is None:
        raise ValueError
    port = int(match.group(1))
    if not 49152 <= port <= 65535:
        raise ValueError
    return origin


def _validated_path(path: object) -> str:
    if type(path) is not str or len(path) > 160:
        raise ValueError
    if _PATH_RE.fullmatch(path) is None:
        raise ValueError
    if _contains_sensitive_term(path):
        raise ValueError
    for segment in path[1:].split("/"):
        stem = segment[:-5] if segment.endswith(".html") else segment
        if stem.casefold() in _PROTOTYPE_NAMES:
            raise ValueError
    return path


def _validated_title(titles: object) -> str:
    if type(titles) is not list or len(titles) != 1:
        raise ValueError
    title = titles[0]
    if type(title) is not str or len(title) > 350:
        raise ValueError
    if _has_forbidden_text(title):
        raise ValueError
    return " ".join(title.split())


def _validated_reference_utc(reference_utc: object) -> str:
    if type(reference_utc) is not str:
        raise ValueError
    match = _UTC_MS_RE.fullmatch(reference_utc)
    if match is None:
        raise ValueError
    year, month, day, hour, minute, second = (
        int(part) for part in match.groups()[:6]
    )
    if year == 0 or not 1 <= month <= 12:
        raise ValueError
    max_day = _MONTH_LENGTHS[month]
    is_leap = year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)
    if month == 2 and is_leap:
        max_day = 29
    if not 1 <= day <= max_day:
        raise ValueError
    if hour > 23 or minute > 59 or second > 59:
        raise ValueError
    return reference_utc


def validate_meta_field(f: object) -> dict[str, str]:
    """Validate one meta field and return a fresh canonical dictionary."""
    try:
        if type(f) is not dict:
            raise ValueError
        if any(type(key) is not str for key in f):
            raise ValueError
        keys = set(f)
        if not _BASE_KEYS <= keys:
            raise ValueError

        extract = f["extract"]
        if type(extract) is not str:
            raise ValueError
        expected_keys = _FIXED_KEYS if extract == "fixed" else _BASE_KEYS
        if keys != expected_keys:
            raise ValueError

        name = f["name"]
        selector = f["selector"]
        if type(name) is not str or type(selector) is not str:
            raise ValueError
        if extract not in _EXTRACTS:
            raise ValueError
        if not _is_valid_name(name):
            raise ValueError
        if selector != ("title" if extract == "page-title" else ""):
            raise ValueError

        canonical = {"name": name, "extract": extract, "selector": selector}
        if extract == "fixed":
            literal = f["literal"]
            if type(literal) is not str:
                raise ValueError
            if len(literal) > 256 or _has_forbidden_text(literal):
                raise ValueError
            canonical["literal"] = literal
        return canonical
    except (KeyError, TypeError, ValueError):
        raise ValueError(_INVALID_FIELD) from None


def compose_meta_values(
    fields: object,
    origin: object,
    path: object,
    referenceUtc: object,
    titles: object,
) -> dict[str, str]:
    """Validate inputs and project selected meta fields in input order."""
    try:
        if type(fields) is not list or not 1 <= len(fields) <= 12:
            raise ValueError

        validated_fields: list[dict[str, str]] = []
        seen_names: set[str] = set()
        for raw_field in fields:
            field = validate_meta_field(raw_field)
            name = field["name"]
            if name in seen_names:
                raise ValueError
            seen_names.add(name)
            validated_fields.append(field)

        valid_origin = _validated_origin(origin)
        valid_path = _validated_path(path)

        needs_title = any(
            field["extract"] == "page-title" for field in validated_fields
        )
        needs_time = any(
            field["extract"] == "run-time" for field in validated_fields
        )

        title_value = ""
        if needs_title:
            title_value = _validated_title(titles)
        elif titles is not None:
            raise ValueError

        time_value = ""
        if needs_time:
            time_value = _validated_reference_utc(referenceUtc)
        elif referenceUtc is not None:
            _validated_reference_utc(referenceUtc)

        result: dict[str, str] = {}
        for field in validated_fields:
            name = field["name"]
            extract = field["extract"]
            if extract == "page-url":
                result[name] = valid_origin + valid_path
            elif extract == "page-title":
                result[name] = title_value
            elif extract == "run-time":
                result[name] = time_value
            else:
                result[name] = field["literal"]
        return result
    except ValueError:
        raise ValueError(_UNCONFIRMED) from None