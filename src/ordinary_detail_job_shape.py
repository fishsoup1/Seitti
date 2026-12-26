"""Pure in-memory shape contract for R99 declared static-detail jobs."""

from __future__ import annotations

import copy
import re
from typing import Any

INVALID_DECLARED_DETAIL_JOB = "invalid-declared-detail-job"
DETAIL_SOURCE_CHANGED = "detail-source-changed"
INVALID_DETAIL_RECORD = "invalid-detail-record"

_META_COLUMNS = ("详情来源行号", "详情路径", "详情状态", "详情说明")

_JOB_KEYS = frozenset({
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
    "detailBatch",
})
_DETAIL_BATCH_KEYS = frozenset({
    "sourcePath",
    "revision",
    "parentFields",
    "items",
    "detailFields",
})
_FIELD_KEYS = frozenset({"name", "selector"})
_ITEM_KEYS = frozenset({"rowIndex", "target"})
_NAME_ONLY_KEYS = frozenset({"name"})
_DETAIL_VIEW_KEYS = frozenset({"name", "selector", "targets", "fields"})
_PERMISSION_KEYS = frozenset({"target", "selectors"})
_VIEW_REQUIRED_KEYS = ("path", "inspectionKey", "list", "fields", "rows", "detail")

_ORIGIN_RE = re.compile(r"http://127\.0\.0\.1:([0-9]{5})")
_SOURCE_TASK_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,95}\Z")
_SITE_ID_RE = re.compile(r"[A-Za-z0-9_-]{3,64}\Z")
_REVISION_RE = re.compile(r"[0-9a-f]{64}\Z")
_LOCAL_PATH_RE = re.compile(r"/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.html\Z")
_NAME_RE = re.compile(r"[A-Za-z0-9\u3400-\u9fff _.\-]+\Z")

_IDENTIFIER = r"[A-Za-z_][A-Za-z0-9_-]{0,32}"
_LIST_SELECTOR_RE = re.compile(rf"(article|section|div|li|tr)\.{_IDENTIFIER}\Z")
_PARENT_NON_TD_SELECTOR_RE = re.compile(
    rf"(?:h[1-6]|p|span|strong|time)\.{_IDENTIFIER}\Z"
)
_PARENT_TD_SELECTOR_RE = re.compile(rf"td\.{_IDENTIFIER}\Z")
_DETAIL_SELECTOR_RE = re.compile(
    rf"(?:title|(?:h[1-6]|p|span|strong|time)[.#]{_IDENTIFIER})\Z"
)
_DETAIL_ANCHOR_SELECTOR_RE = re.compile(rf"a\.{_IDENTIFIER}\Z")

_SENSITIVE_RE = re.compile(
    r"credential|password|passwd|username|session|token|secret|account|cookie|"
    r"authorization|authorisation|api[-_. ]?key|private[-_. ]?key|"
    r"密码|账号|帐号|账户|密钥|凭据|口令|验证码",
    re.IGNORECASE,
)

_RESERVED_NAMES = frozenset({
    "constructor",
    "prototype",
    "__proto__",
    "tostring",
    "valueof",
    "hasownproperty",
    "isprototypeof",
    "propertyisenumerable",
    "tolocalestring",
    "__definegetter__",
    "__definesetter__",
    "__lookupgetter__",
    "__lookupsetter__",
})


def _has_exact_keys(value: Any, keys: frozenset[str]) -> bool:
    return type(value) is dict and len(value) == len(keys) and all(k in value for k in keys)


def _valid_name(value: Any, max_len: int) -> bool:
    return (
        type(value) is str
        and 1 <= len(value) <= max_len
        and value[0] != " "
        and value[-1] != " "
        and _NAME_RE.fullmatch(value) is not None
        and _SENSITIVE_RE.search(value) is None
        and value.casefold() not in _RESERVED_NAMES
    )


def _valid_local_path(value: Any) -> bool:
    return (
        type(value) is str
        and 1 <= len(value) <= 160
        and _LOCAL_PATH_RE.fullmatch(value) is not None
        and _SENSITIVE_RE.search(value) is None
    )


def _list_selector_tag(value: Any) -> str | None:
    if type(value) is not str or _SENSITIVE_RE.search(value) is not None:
        return None
    match = _LIST_SELECTOR_RE.fullmatch(value)
    return match.group(1) if match is not None else None


def _valid_parent_selector(value: Any, table_list: bool) -> bool:
    if type(value) is not str or _SENSITIVE_RE.search(value) is not None:
        return False
    pattern = _PARENT_TD_SELECTOR_RE if table_list else _PARENT_NON_TD_SELECTOR_RE
    return pattern.fullmatch(value) is not None


def _valid_detail_selector(value: Any) -> bool:
    return (
        type(value) is str
        and _DETAIL_SELECTOR_RE.fullmatch(value) is not None
        and _SENSITIVE_RE.search(value) is None
    )


def _invalid_job() -> None:
    raise ValueError(INVALID_DECLARED_DETAIL_JOB)


def _invalid_record() -> None:
    raise ValueError(INVALID_DETAIL_RECORD)


def _source_changed() -> None:
    raise ValueError(DETAIL_SOURCE_CHANGED)


def _append_unique_column(out: list[str], used: set[str], base: str) -> None:
    candidate = base
    suffix = 2
    while candidate in used:
        candidate = f"{base} ({suffix})"
        suffix += 1
    out.append(candidate)
    used.add(candidate)


def _columns_from_names(parent_names: list[str], detail_names: list[str]) -> list[str]:
    out: list[str] = []
    used: set[str] = set()
    for name in parent_names:
        out.append(name)
        used.add(name)
    for name in detail_names:
        _append_unique_column(out, used, f"详情·{name}")
    for meta_name in _META_COLUMNS:
        _append_unique_column(out, used, meta_name)
    return out


def columns(parent_fields: list[dict], detail_fields: list[dict]) -> list[str]:
    """Return the only valid top-level fields order for the given field lists."""
    return _columns_from_names(
        [field["name"] for field in parent_fields],
        [field["name"] for field in detail_fields],
    )


def validate_detail_job(s: Any) -> dict:
    if not _has_exact_keys(s, _JOB_KEYS):
        _invalid_job()

    if not _valid_name(s["name"], 80):
        _invalid_job()

    origin = s["origin"]
    if type(origin) is not str:
        _invalid_job()
    origin_match = _ORIGIN_RE.fullmatch(origin)
    if origin_match is None:
        _invalid_job()
    origin_port = int(origin_match.group(1))
    if not (49152 <= origin_port <= 65535):
        _invalid_job()

    site_id = s["siteId"]
    if type(site_id) is not str or _SITE_ID_RE.fullmatch(site_id) is None:
        _invalid_job()

    engine = s["engine"]
    if type(engine) is not str or engine != "static-detail":
        _invalid_job()

    fmt = s["format"]
    if type(fmt) is not str or fmt != "declared-detail":
        _invalid_job()

    timeout_ms = s["timeoutMs"]
    if type(timeout_ms) is not int or timeout_ms != 3000:
        _invalid_job()

    if s["authorized"] is not True:
        _invalid_job()

    source_task_id = s["sourceTaskId"]
    if (
        type(source_task_id) is not str
        or _SOURCE_TASK_ID_RE.fullmatch(source_task_id) is None
    ):
        _invalid_job()

    list_tag = _list_selector_tag(s["list"])
    if list_tag is None:
        _invalid_job()
    table_list = list_tag == "tr"

    batch = s["detailBatch"]
    if not _has_exact_keys(batch, _DETAIL_BATCH_KEYS):
        _invalid_job()

    source_path = batch["sourcePath"]
    if not _valid_local_path(source_path):
        _invalid_job()

    revision = batch["revision"]
    if type(revision) is not str or _REVISION_RE.fullmatch(revision) is None:
        _invalid_job()

    parent_fields = batch["parentFields"]
    if type(parent_fields) is not list or not (1 <= len(parent_fields) <= 6):
        _invalid_job()
    parent_names: list[str] = []
    parent_selectors: list[str] = []
    for field in parent_fields:
        if not _has_exact_keys(field, _FIELD_KEYS):
            _invalid_job()
        name = field["name"]
        selector = field["selector"]
        if not _valid_name(name, 48):
            _invalid_job()
        if not _valid_parent_selector(selector, table_list):
            _invalid_job()
        if name in parent_names or selector in parent_selectors:
            _invalid_job()
        parent_names.append(name)
        parent_selectors.append(selector)

    items = batch["items"]
    if type(items) is not list or not (1 <= len(items) <= 8):
        _invalid_job()
    target_paths: list[str] = []
    previous_row = -1
    for item in items:
        if not _has_exact_keys(item, _ITEM_KEYS):
            _invalid_job()
        row_index = item["rowIndex"]
        target = item["target"]
        if type(row_index) is not int or not (0 <= row_index <= 119):
            _invalid_job()
        if row_index <= previous_row:
            _invalid_job()
        if (
            not _valid_local_path(target)
            or target == source_path
            or target in target_paths
        ):
            _invalid_job()
        previous_row = row_index
        target_paths.append(target)

    detail_fields = batch["detailFields"]
    if type(detail_fields) is not list or not (1 <= len(detail_fields) <= 6):
        _invalid_job()
    detail_names: list[str] = []
    detail_selectors: list[str] = []
    for field in detail_fields:
        if not _has_exact_keys(field, _FIELD_KEYS):
            _invalid_job()
        name = field["name"]
        selector = field["selector"]
        if not _valid_name(name, 48):
            _invalid_job()
        if not _valid_detail_selector(selector):
            _invalid_job()
        if name in detail_names or selector in detail_selectors:
            _invalid_job()
        detail_names.append(name)
        detail_selectors.append(selector)

    paths = s["paths"]
    if (
        type(paths) is not list
        or not (1 <= len(paths) <= 8)
        or len(paths) != len(target_paths)
    ):
        _invalid_job()
    seen_paths: list[str] = []
    for path in paths:
        if not _valid_local_path(path):
            _invalid_job()
        if path == source_path or path in seen_paths:
            _invalid_job()
        seen_paths.append(path)
    if seen_paths != target_paths:
        _invalid_job()

    expected_columns = _columns_from_names(parent_names, detail_names)
    fields = s["fields"]
    if type(fields) is not list or len(fields) != len(expected_columns):
        _invalid_job()
    for entry, expected_name in zip(fields, expected_columns):
        if not _has_exact_keys(entry, _NAME_ONLY_KEYS):
            _invalid_job()
        entry_name = entry["name"]
        if type(entry_name) is not str or entry_name != expected_name:
            _invalid_job()

    return copy.deepcopy(s)


def _same_parent_fields(value: Any, expected: list[dict]) -> bool:
    if type(value) is not list or len(value) != len(expected):
        return False
    for got, want in zip(value, expected):
        if not _has_exact_keys(got, _FIELD_KEYS):
            return False
        if type(got["name"]) is not str or type(got["selector"]) is not str:
            return False
        if got["name"] != want["name"] or got["selector"] != want["selector"]:
            return False
    return True


def verify_reviewed_parent(s: Any, view: Any) -> list[list[str]]:
    try:
        job = validate_detail_job(s)
    except ValueError:
        raise ValueError(DETAIL_SOURCE_CHANGED) from None

    if type(view) is not dict or not all(k in view for k in _VIEW_REQUIRED_KEYS):
        _source_changed()

    batch = job["detailBatch"]
    if (
        type(view["path"]) is not str
        or view["path"] != batch["sourcePath"]
        or type(view["inspectionKey"]) is not str
        or view["inspectionKey"] != batch["revision"]
        or type(view["list"]) is not str
        or view["list"] != job["list"]
    ):
        _source_changed()

    if not _same_parent_fields(view["fields"], batch["parentFields"]):
        _source_changed()

    rows = view["rows"]
    if type(rows) is not list or not (1 <= len(rows) <= 120):
        _source_changed()
    width = len(batch["parentFields"])
    for row in rows:
        if type(row) is not list or len(row) != width:
            _source_changed()
        for value in row:
            if type(value) is not str or len(value) > 350:
                _source_changed()

    detail = view["detail"]
    if not _has_exact_keys(detail, _DETAIL_VIEW_KEYS):
        _source_changed()

    detail_name = detail["name"]
    detail_selector = detail["selector"]
    if not _valid_name(detail_name, 40):
        _source_changed()
    if (
        type(detail_selector) is not str
        or _DETAIL_ANCHOR_SELECTOR_RE.fullmatch(detail_selector) is None
        or _SENSITIVE_RE.search(detail_selector) is not None
    ):
        _source_changed()

    targets = detail["targets"]
    if type(targets) is not list or len(targets) != len(rows):
        _source_changed()
    unique_targets: list[str] = []
    seen_targets: set[str] = set()
    for target in targets:
        if not _valid_local_path(target) or target == batch["sourcePath"]:
            _source_changed()
        if target not in seen_targets:
            seen_targets.add(target)
            unique_targets.append(target)

    if len(unique_targets) > 64:
        _source_changed()

    permission_entries = detail["fields"]
    if type(permission_entries) is not list or len(permission_entries) != len(unique_targets):
        _source_changed()
    allowed: dict[str, set[str]] = {}
    for entry, expected_target in zip(permission_entries, unique_targets):
        if not _has_exact_keys(entry, _PERMISSION_KEYS):
            _source_changed()
        entry_target = entry["target"]
        if type(entry_target) is not str or entry_target != expected_target:
            _source_changed()
        selectors = entry["selectors"]
        if type(selectors) is not list or not (1 <= len(selectors) <= 6):
            _source_changed()
        allowed_selectors: set[str] = set()
        for selector in selectors:
            if not _valid_detail_selector(selector):
                _source_changed()
            if selector in allowed_selectors:
                _source_changed()
            allowed_selectors.add(selector)
        allowed[expected_target] = allowed_selectors

    chosen_selectors = [field["selector"] for field in batch["detailFields"]]
    selected_rows: list[list[str]] = []
    for item in batch["items"]:
        row_index = item["rowIndex"]
        if not (0 <= row_index < len(rows)):
            _source_changed()
        if targets[row_index] != item["target"]:
            _source_changed()
        permitted = allowed.get(item["target"])
        if permitted is None or any(
            selector not in permitted for selector in chosen_selectors
        ):
            _source_changed()
        selected_rows.append(list(rows[row_index]))
    return selected_rows


def compose_detail_record(
    s: Any,
    i: Any,
    parent_values: Any,
    detail_values: Any,
) -> dict[str, str]:
    job = validate_detail_job(s)
    batch = job["detailBatch"]
    items = batch["items"]

    if type(i) is not int or not (0 <= i < len(items)):
        _invalid_record()

    parent_fields = batch["parentFields"]
    detail_fields = batch["detailFields"]

    if type(parent_values) is not list or len(parent_values) != len(parent_fields):
        _invalid_record()
    for value in parent_values:
        if type(value) is not str or len(value) > 350:
            _invalid_record()

    if type(detail_values) is not dict:
        _invalid_record()
    detail_names = [field["name"] for field in detail_fields]
    if len(detail_values) != len(detail_names):
        _invalid_record()
    for name in detail_names:
        if name not in detail_values:
            _invalid_record()
    for key, value in detail_values.items():
        if type(key) is not str or key not in detail_names:
            _invalid_record()
        if type(value) is not str or len(value) > 1024:
            _invalid_record()

    item = items[i]
    ordered_columns = columns(parent_fields, detail_fields)
    ordered_values: list[str] = list(parent_values)
    ordered_values.extend(detail_values[name] for name in detail_names)
    ordered_values.extend((
        str(item["rowIndex"] + 1),
        item["target"],
        "已读取",
        "",
    ))

    record: dict[str, str] = {}
    for column, value in zip(ordered_columns, ordered_values):
        record[column] = value
    return record
