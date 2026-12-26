"""Pure shape validation and record composition for declared static frame jobs.

The module performs no I/O, network access, HTML parsing, or browser execution.
"""

import re

__all__ = ["validate_frame_job", "compose_frame_records"]


_JOB_KEYS = (
    "name",
    "origin",
    "siteId",
    "paths",
    "engine",
    "list",
    "fields",
    "timeoutMs",
    "authorized",
    "sourceTaskId",
    "format",
    "framePlan",
)
_PLAN_KEYS = ("parentPath", "revision", "frame", "list", "availableFields")
_FRAME_KEYS = ("name", "selector", "target")
_FIELD_KEYS = ("name", "selector")
_OBSERVED_KEYS = ("parentPath", "revision", "frame", "view")
_VIEW_KEYS = ("path", "list", "fields", "rows")

_ENGINE = "static-frame"
_FORMAT = "declared-frame"
_TIMEOUT_MS = 2500
_ORIGIN_PREFIX = "http://127.0.0.1:"
_MIN_PORT = 49152
_MAX_PORT = 65535
_MAX_PATH_LENGTH = 160
_MAX_ROWS = 120
_MAX_CELL_LENGTH = 350
_MAX_FIELDS = 6

_PATH_RE = re.compile(r"/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.html")
_LABEL_RE = re.compile("[A-Za-z0-9_. \\-\u3400-\u9FFF]+")
_PORT_RE = re.compile(r"[0-9]{5}")
_SITE_ID_RE = re.compile(r"[A-Za-z0-9_-]{3,64}")
_SOURCE_TASK_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,95}")
_REVISION_RE = re.compile(r"[0-9a-f]{64}")
_FRAME_SELECTOR_RE = re.compile(r"iframe[.#][A-Za-z_][A-Za-z0-9_-]{0,32}")
_LIST_SELECTOR_RE = re.compile(
    r"(article|section|div|li|tr)\.[A-Za-z_][A-Za-z0-9_-]{0,32}"
)
_NORMAL_FIELD_SELECTOR_RE = re.compile(
    r"(?:h[1-6]|p|span|strong|time)\.[A-Za-z_][A-Za-z0-9_-]{0,32}"
)
_TR_FIELD_SELECTOR_RE = re.compile(r"td\.[A-Za-z_][A-Za-z0-9_-]{0,32}")

_COMPACT_RE = re.compile(r"[\W_]+")

_RESERVED_NAMES = frozenset(
    {
        "__proto__",
        "prototype",
        "constructor",
        "tostring",
        "valueof",
        "tolocalestring",
        "hasownproperty",
        "isprototypeof",
        "propertyisenumerable",
        "__definegetter__",
        "__definesetter__",
        "__lookupgetter__",
        "__lookupsetter__",
    }
)

# Kept compact (lowercase alphanumeric and CJK only) for separator-tolerant checks.
_SENSITIVE_FRAGMENTS = (
    "password",
    "passwd",
    "passcode",
    "passphrase",
    "credential",
    "username",
    "userid",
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
    "login",
    "signin",
    "bearer",
    "jwt",
    "csrf",
    "captcha",
    "verificationcode",
    "verifycode",
    "onetimecode",
    "密码",
    "口令",
    "密钥",
    "私钥",
    "凭据",
    "凭证",
    "账号",
    "帐号",
    "帐户",
    "账户",
    "验证码",
    "令牌",
    "会话",
    "授权",
    "登录",
)


class _ShapeError(Exception):
    pass


def _fail():
    raise _ShapeError


def _expect_exact_keys(value, expected_keys):
    if type(value) is not dict or len(value) != len(expected_keys):
        _fail()
    for key in value:
        if type(key) is not str or key not in expected_keys:
            _fail()


def _contains_sensitive(value):
    compact = _COMPACT_RE.sub("", value.lower())
    return any(fragment in compact for fragment in _SENSITIVE_FRAGMENTS)


def _validate_label(value, max_length):
    if type(value) is not str:
        _fail()
    if not (1 <= len(value) <= max_length):
        _fail()
    if value != value.strip() or _LABEL_RE.fullmatch(value) is None:
        _fail()
    lowered = value.lower()
    if lowered in _RESERVED_NAMES:
        _fail()
    if _contains_sensitive(value):
        _fail()
    return value


def _validate_path(value):
    if type(value) is not str:
        _fail()
    if len(value) > _MAX_PATH_LENGTH or _PATH_RE.fullmatch(value) is None:
        _fail()
    if _contains_sensitive(value):
        _fail()
    return value


def _validate_origin(value):
    if type(value) is not str or not value.startswith(_ORIGIN_PREFIX):
        _fail()
    port_text = value[len(_ORIGIN_PREFIX) :]
    if _PORT_RE.fullmatch(port_text) is None:
        _fail()
    port = int(port_text)
    if not (_MIN_PORT <= port <= _MAX_PORT):
        _fail()
    return value


def _validate_site_id(value):
    if type(value) is not str or _SITE_ID_RE.fullmatch(value) is None:
        _fail()
    return value


def _validate_source_task_id(value):
    if type(value) is not str or _SOURCE_TASK_ID_RE.fullmatch(value) is None:
        _fail()
    return value


def _validate_frame_selector(selector):
    if type(selector) is not str:
        _fail()
    if _FRAME_SELECTOR_RE.fullmatch(selector) is None:
        _fail()
    if _contains_sensitive(selector):
        _fail()
    return selector


def _validate_list_selector(selector):
    if type(selector) is not str:
        _fail()
    match = _LIST_SELECTOR_RE.fullmatch(selector)
    if match is None:
        _fail()
    if _contains_sensitive(selector):
        _fail()
    return match.group(1)


def _validate_field_selector(selector, list_tag):
    if type(selector) is not str:
        _fail()
    pattern = _TR_FIELD_SELECTOR_RE if list_tag == "tr" else _NORMAL_FIELD_SELECTOR_RE
    if pattern.fullmatch(selector) is None:
        _fail()
    if _contains_sensitive(selector):
        _fail()
    return selector


def _validate_field_entry(entry):
    _expect_exact_keys(entry, _FIELD_KEYS)
    name = entry["name"]
    selector = entry["selector"]
    if type(name) is not str or type(selector) is not str:
        _fail()
    return name, selector


def _validate_frame_plan(frame_plan):
    _expect_exact_keys(frame_plan, _PLAN_KEYS)

    parent_path = _validate_path(frame_plan["parentPath"])

    revision = frame_plan["revision"]
    if type(revision) is not str or _REVISION_RE.fullmatch(revision) is None:
        _fail()

    frame = frame_plan["frame"]
    _expect_exact_keys(frame, _FRAME_KEYS)
    frame_name = _validate_label(frame["name"], 40)
    frame_selector = _validate_frame_selector(frame["selector"])
    target = _validate_path(frame["target"])
    if parent_path == target:
        _fail()

    list_selector = frame_plan["list"]
    list_tag = _validate_list_selector(list_selector)

    available_fields = frame_plan["availableFields"]
    if type(available_fields) is not list or not (1 <= len(available_fields) <= _MAX_FIELDS):
        _fail()

    normalized_fields = []
    seen_names = set()
    seen_selectors = set()
    for entry in available_fields:
        name, selector = _validate_field_entry(entry)
        _validate_label(name, 40)
        _validate_field_selector(selector, list_tag)
        if name in seen_names or selector in seen_selectors:
            _fail()
        seen_names.add(name)
        seen_selectors.add(selector)
        normalized_fields.append((name, selector))

    return (
        parent_path,
        revision,
        frame_name,
        frame_selector,
        target,
        list_selector,
        normalized_fields,
    )


def _validate_frame_job(spec):
    _expect_exact_keys(spec, _JOB_KEYS)

    name = _validate_label(spec["name"], 80)
    origin = _validate_origin(spec["origin"])
    site_id = _validate_site_id(spec["siteId"])

    paths = spec["paths"]
    if type(paths) is not list or len(paths) != 1:
        _fail()
    declared_path = _validate_path(paths[0])

    engine = spec["engine"]
    if type(engine) is not str or engine != _ENGINE:
        _fail()

    list_selector = spec["list"]
    _validate_list_selector(list_selector)

    (
        parent_path,
        revision,
        frame_name,
        frame_selector,
        target,
        plan_list_selector,
        available_fields,
    ) = _validate_frame_plan(spec["framePlan"])

    if list_selector != plan_list_selector:
        _fail()
    if declared_path != target:
        _fail()

    selected_fields = spec["fields"]
    if (
        type(selected_fields) is not list
        or not selected_fields
        or len(selected_fields) > len(available_fields)
    ):
        _fail()

    cursor = 0
    normalized_selected = []
    for entry in selected_fields:
        field_name, field_selector = _validate_field_entry(entry)
        for index in range(cursor, len(available_fields)):
            if available_fields[index] == (field_name, field_selector):
                cursor = index + 1
                normalized_selected.append((field_name, field_selector))
                break
        else:
            _fail()

    timeout_ms = spec["timeoutMs"]
    if type(timeout_ms) is not int or timeout_ms != _TIMEOUT_MS:
        _fail()

    if spec["authorized"] is not True:
        _fail()

    source_task_id = _validate_source_task_id(spec["sourceTaskId"])

    frame_format = spec["format"]
    if type(frame_format) is not str or frame_format != _FORMAT:
        _fail()

    return {
        "name": name,
        "origin": origin,
        "siteId": site_id,
        "paths": [target],
        "engine": _ENGINE,
        "list": plan_list_selector,
        "fields": [
            {"name": field_name, "selector": field_selector}
            for field_name, field_selector in normalized_selected
        ],
        "timeoutMs": _TIMEOUT_MS,
        "authorized": True,
        "sourceTaskId": source_task_id,
        "format": _FORMAT,
        "framePlan": {
            "parentPath": parent_path,
            "revision": revision,
            "frame": {
                "name": frame_name,
                "selector": frame_selector,
                "target": target,
            },
            "list": plan_list_selector,
            "availableFields": [
                {"name": field_name, "selector": field_selector}
                for field_name, field_selector in available_fields
            ],
        },
    }


def validate_frame_job(spec):
    """Validate a declared frame job and return an alias-free normalized copy."""
    try:
        return _validate_frame_job(spec)
    except _ShapeError:
        raise ValueError("invalid-declared-frame-job") from None


def _has_surrogate(value):
    for character in value:
        codepoint = ord(character)
        if 0xD800 <= codepoint <= 0xDFFF:
            return True
    return False


def _validate_cell(value):
    if type(value) is not str:
        _fail()
    if len(value) > _MAX_CELL_LENGTH:
        _fail()
    if "\x00" in value or _has_surrogate(value):
        _fail()


def compose_frame_records(spec, observed):
    """Confirm observed frame evidence and map selected field values per row."""
    reviewed = validate_frame_job(spec)
    plan = reviewed["framePlan"]

    try:
        _expect_exact_keys(observed, _OBSERVED_KEYS)

        observed_parent_path = observed["parentPath"]
        observed_revision = observed["revision"]
        if type(observed_parent_path) is not str or type(observed_revision) is not str:
            _fail()

        observed_frame = observed["frame"]
        _expect_exact_keys(observed_frame, _FRAME_KEYS)
        for key in _FRAME_KEYS:
            if type(observed_frame[key]) is not str:
                _fail()

        if observed_parent_path != plan["parentPath"]:
            _fail()
        if observed_revision != plan["revision"]:
            _fail()
        if observed_frame != plan["frame"]:
            _fail()

        view = observed["view"]
        _expect_exact_keys(view, _VIEW_KEYS)

        view_path = view["path"]
        view_list = view["list"]
        if type(view_path) is not str or type(view_list) is not str:
            _fail()
        if view_path != plan["frame"]["target"]:
            _fail()
        if view_list != plan["list"]:
            _fail()

        view_fields = view["fields"]
        if type(view_fields) is not list or len(view_fields) != len(plan["availableFields"]):
            _fail()
        for entry in view_fields:
            _expect_exact_keys(entry, _FIELD_KEYS)
            if type(entry["name"]) is not str or type(entry["selector"]) is not str:
                _fail()
        if view_fields != plan["availableFields"]:
            _fail()

        rows = view["rows"]
        if type(rows) is not list or len(rows) > _MAX_ROWS:
            _fail()

        width = len(plan["availableFields"])
        for row in rows:
            if type(row) is not list or len(row) != width:
                _fail()
            for cell in row:
                _validate_cell(cell)

        selected_columns = []
        cursor = 0
        for selected in reviewed["fields"]:
            for index in range(cursor, len(plan["availableFields"])):
                candidate = plan["availableFields"][index]
                if (
                    candidate["name"] == selected["name"]
                    and candidate["selector"] == selected["selector"]
                ):
                    selected_columns.append((index, selected["name"]))
                    cursor = index + 1
                    break
            else:
                _fail()

        records = []
        for row in rows:
            record = {}
            for index, field_name in selected_columns:
                record[field_name] = row[index]
            records.append(record)
        return records
    except _ShapeError:
        raise ValueError("frame-result-unconfirmed") from None