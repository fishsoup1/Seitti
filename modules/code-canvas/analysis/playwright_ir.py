"""OpenSilk PW1: constrained static Playwright sync-flow extension.

Pure stdlib AST analysis: no disk access, network access, imports of analyzed
modules, compilation, or execution of analyzed source text.
"""
import ast

MAX_NEW_ACTIONS = 256
MAX_NEW_DIAGNOSTICS = 32
MAX_FILES = 32
MAX_TOTAL_BYTES = 262144
MAX_AST_NODES = 12000
MAX_PATH_LENGTH = 240
MAX_VERSION_ID_LENGTH = 128

_BROWSER_ATTRS = ("chromium", "firefox", "webkit")
_DYNAMIC_NAMES = frozenset(
    (
        "getattr",
        "setattr",
        "delattr",
        "vars",
        "eval",
        "exec",
        "compile",
        "__import__",
        "globals",
        "locals",
        "attrgetter",
        "methodcaller",
    )
)
_DYNAMIC_ATTRS = frozenset(
    ("__getattribute__", "__getattr__", "__setattr__", "__delattr__")
)
_RESERVED_WINDOWS = frozenset(
    ("CON", "PRN", "AUX", "NUL")
    + tuple("COM%d" % i for i in range(1, 10))
    + tuple("LPT%d" % i for i in range(1, 10))
)
_TRY_TYPES = tuple(
    x for x in (ast.Try, getattr(ast, "TryStar", None)) if isinstance(x, type)
)
_MATCH_TYPE = getattr(ast, "Match", None)
_TYPE_ALIAS = getattr(ast, "TypeAlias", None)


def _is_int(value):
    return type(value) is int


def _is_control_char(ch):
    code = ord(ch)
    return code < 32 or 0x7F <= code <= 0x9F


def _has_surrogate(text):
    for ch in text:
        if 0xD800 <= ord(ch) <= 0xDFFF:
            return True
    return False


def _valid_version_id(value):
    if not isinstance(value, str) or not value or not value.strip():
        return False
    if len(value) > MAX_VERSION_ID_LENGTH:
        return False
    for ch in value:
        if _is_control_char(ch) or _has_surrogate(ch):
            return False
    return True


def _valid_path(path):
    if not isinstance(path, str) or not path or len(path) > MAX_PATH_LENGTH:
        return False
    for ch in path:
        code = ord(ch)
        if _is_control_char(ch) or _has_surrogate(ch) or code == 0xFEFF:
            return False
    if path.startswith(("/", "\\", "~")):
        return False
    if "\\" in path or ":" in path or path.endswith("/"):
        return False
    parts = path.split("/")
    for seg in parts:
        if not seg or seg in (".", "..") or len(seg) > 100:
            return False
        if seg.startswith(" ") or seg.endswith(" "):
            return False
        if seg.endswith("."):
            return False
        first = seg.split(".", 1)[0].upper()
        if first in _RESERVED_WINDOWS:
            return False
    if not path.endswith(".py"):
        return False
    if path == "__init__.py" or parts[-1] == ".py":
        return False
    return True


def _module_name(path):
    parts = path.split("/")
    if parts[-1] == "__init__.py":
        return ".".join(parts[:-1])
    return ".".join(parts[:-1] + [parts[-1][:-3]])


def _split_lines(source):
    lines = []
    start = 0
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        if ch == "\r":
            lines.append(source[start:i])
            if i + 1 < n and source[i + 1] == "\n":
                i += 2
            else:
                i += 1
            start = i
        elif ch == "\n":
            lines.append(source[start:i])
            i += 1
            start = i
        else:
            i += 1
    lines.append(source[start:])
    return lines


class _AnchorBuilder:
    __slots__ = ("path", "lines", "line_maps")

    def __init__(self, path, source):
        self.path = path
        self.lines = _split_lines(source)
        self.line_maps = {}

    def _line_map(self, line_no):
        cached = self.line_maps.get(line_no)
        if cached is not None:
            return cached
        line = self.lines[line_no - 1]
        mapping = {0: 0}
        byte_pos = 0
        utf16_pos = 0
        for ch in line:
            byte_pos += len(ch.encode("utf-8"))
            utf16_pos += 2 if ord(ch) > 0xFFFF else 1
            mapping[byte_pos] = utf16_pos
        self.line_maps[line_no] = mapping
        return mapping

    def anchor(self, node):
        if node is None:
            return None
        lineno = getattr(node, "lineno", None)
        col = getattr(node, "col_offset", None)
        if not _is_int(lineno) or not _is_int(col):
            return None
        end_lineno = getattr(node, "end_lineno", None)
        end_col = getattr(node, "end_col_offset", None)
        if not _is_int(end_lineno):
            end_lineno = lineno
        if not _is_int(end_col):
            end_col = col
        if not (1 <= lineno <= len(self.lines)):
            return None
        if not (1 <= end_lineno <= len(self.lines)):
            return None
        start_u16 = self._line_map(lineno).get(col)
        end_u16 = self._line_map(end_lineno).get(end_col)
        if start_u16 is None or end_u16 is None:
            return None
        if lineno == end_lineno and end_u16 < start_u16:
            return None
        return {
            "path": self.path,
            "startLine": lineno,
            "startColumn": start_u16,
            "endLine": end_lineno,
            "endColumn": end_u16,
            "columnUnit": "utf16",
        }


def _deep_copy(value):
    if isinstance(value, dict):
        return {k: _deep_copy(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_deep_copy(v) for v in value]
    return value


def _diag_sort_key(diag):
    if not isinstance(diag, dict):
        return ("", 0, 0, "", "")
    anchor = diag.get("anchor")
    anchor_path = ""
    start_line = 0
    start_col = 0
    if isinstance(anchor, dict):
        if isinstance(anchor.get("path"), str):
            anchor_path = anchor["path"]
        if _is_int(anchor.get("startLine")):
            start_line = anchor["startLine"]
        if _is_int(anchor.get("startColumn")):
            start_col = anchor["startColumn"]
    path = diag.get("path")
    if not isinstance(path, str):
        path = anchor_path
    code = diag.get("code")
    message = diag.get("message")
    return (
        path,
        start_line,
        start_col,
        code if isinstance(code, str) else "",
        message if isinstance(message, str) else "",
    )


def _valid_anchor(anchor):
    if anchor is None:
        return True
    if not isinstance(anchor, dict):
        return False
    if anchor.get("columnUnit") != "utf16":
        return False
    for key, minimum in (
        ("startLine", 1),
        ("startColumn", 0),
        ("endLine", 1),
        ("endColumn", 0),
    ):
        value = anchor.get(key)
        if not _is_int(value) or value < minimum:
            return False
    if anchor["endLine"] < anchor["startLine"]:
        return False
    if anchor["endLine"] == anchor["startLine"] and anchor["endColumn"] < anchor["startColumn"]:
        return False
    path = anchor.get("path")
    return isinstance(path, str) and _valid_path(path)


def _valid_provenance(prov):
    return (
        isinstance(prov, dict)
        and prov.get("source") == "static-ast"
        and isinstance(prov.get("rule"), str)
        and bool(prov.get("rule"))
    )


def _matches_prepared(graph, prepared):
    stats = graph["stats"]
    return (
        stats["fileCount"] == prepared["fileCount"]
        and stats["parsedFileCount"] == prepared["fileCount"]
        and stats["byteCount"] == prepared["byteCount"]
        and stats["astNodeCount"] == prepared["astNodeCount"]
    )


def _has_playwright_candidate(files):
    if not isinstance(files, dict) or not (1 <= len(files) <= MAX_FILES):
        return False
    for path, source in files.items():
        if not isinstance(path, str) or not isinstance(source, str):
            return False
        if "playwright" in source:
            return True
    return False


def _prepare_inputs(files):
    if not isinstance(files, dict):
        return None
    if not (1 <= len(files) <= MAX_FILES):
        return None
    keys = list(files.keys())
    for path in keys:
        if not isinstance(path, str) or not _valid_path(path):
            return None
        if not isinstance(files[path], str):
            return None
    keys.sort()
    folded = set()
    modules = set()
    for path in keys:
        case_path = path.casefold()
        if case_path in folded:
            return None
        folded.add(case_path)
        mod = _module_name(path)
        if mod in modules:
            return None
        modules.add(mod)
    total_bytes = 0
    total_ast = 0
    parsed = []
    for path in keys:
        source = files[path]
        if "\x00" in source or source.startswith("\ufeff") or _has_surrogate(source):
            return None
        try:
            byte_count = len(source.encode("utf-8"))
        except UnicodeEncodeError:
            return None
        total_bytes += byte_count
        if total_bytes > MAX_TOTAL_BYTES:
            return None
        try:
            tree = ast.parse(source, filename=path, mode="exec")
        except (SyntaxError, ValueError, RecursionError, MemoryError, OverflowError):
            return None
        ast_count = sum(1 for _ in ast.walk(tree))
        total_ast += ast_count
        if total_ast > MAX_AST_NODES:
            return None
        parsed.append(
            {
                "path": path,
                "module": _module_name(path),
                "source": source,
                "tree": tree,
                "byteCount": byte_count,
                "astCount": ast_count,
                "anchors": _AnchorBuilder(path, source),
            }
        )
    return {
        "files": parsed,
        "fileCount": len(parsed),
        "byteCount": total_bytes,
        "astNodeCount": total_ast,
    }


def _validate_graph(graph, prepared=None):
    if not isinstance(graph, dict):
        return None
    if graph.get("schemaVersion") != 1 or not _is_int(graph.get("schemaVersion")):
        return None
    if graph.get("mode") != "static" or graph.get("columnUnit") != "utf16":
        return None
    if graph.get("lineBase") != 1 or not _is_int(graph.get("lineBase")):
        return None
    if graph.get("columnBase") != 0 or not _is_int(graph.get("columnBase")):
        return None
    if graph.get("status") != "complete" or graph.get("ok") is not True:
        return None
    if not _valid_version_id(graph.get("versionId")):
        return None
    nodes = graph.get("nodes")
    edges = graph.get("edges")
    diagnostics = graph.get("diagnostics")
    limits = graph.get("limits")
    stats = graph.get("stats")
    if not isinstance(nodes, list) or not isinstance(edges, list):
        return None
    if not isinstance(diagnostics, list) or not isinstance(limits, dict):
        return None
    if not isinstance(stats, dict):
        return None
    expected_limits = {
        "maxFiles": MAX_FILES,
        "maxTotalBytes": MAX_TOTAL_BYTES,
        "maxAstNodes": MAX_AST_NODES,
        "maxPathLength": MAX_PATH_LENGTH,
        "maxVersionIdLength": MAX_VERSION_ID_LENGTH,
    }
    for key, value in expected_limits.items():
        if not _is_int(limits.get(key)) or limits.get(key) != value:
            return None
    stat_keys = (
        "fileCount",
        "parsedFileCount",
        "byteCount",
        "astNodeCount",
        "nodeCount",
        "edgeCount",
        "diagnosticCount",
    )
    for key in stat_keys:
        if not _is_int(stats.get(key)) or stats.get(key) < 0:
            return None
    if prepared is not None and not _matches_prepared(graph, prepared):
        return None
    if stats["nodeCount"] != len(nodes) or stats["edgeCount"] != len(edges):
        return None
    if stats["diagnosticCount"] != len(diagnostics):
        return None
    valid_certainty = ("definite", "conditional", "possible", "unknown")
    node_map = {}
    for node in nodes:
        if not isinstance(node, dict):
            return None
        node_id = node.get("id")
        kind = node.get("kind")
        if not isinstance(node_id, str) or not node_id:
            return None
        if not isinstance(kind, str) or not kind:
            return None
        if not isinstance(node.get("title"), str):
            return None
        if "symbol" not in node or not (
            node.get("symbol") is None or isinstance(node.get("symbol"), str)
        ):
            return None
        if not isinstance(node.get("path"), str) or not node["path"]:
            return None
        if "anchor" not in node or not _valid_anchor(node.get("anchor")):
            return None
        if not _valid_provenance(node.get("provenance")):
            return None
        if node.get("certainty") not in valid_certainty:
            return None
        unc = node.get("uncertainty")
        if not isinstance(unc, list) or not all(isinstance(x, str) for x in unc):
            return None
        if not isinstance(node.get("why"), str):
            return None
        if node_id in node_map:
            return None
        node_map[node_id] = node
    edge_map = {}
    for edge in edges:
        if not isinstance(edge, dict):
            return None
        edge_id = edge.get("id")
        kind = edge.get("kind")
        if not isinstance(edge_id, str) or not edge_id:
            return None
        if not isinstance(kind, str) or not kind:
            return None
        if not isinstance(edge.get("from"), str) or not edge.get("from"):
            return None
        if not isinstance(edge.get("to"), str) or not edge.get("to"):
            return None
        if edge.get("binding") not in ("static", "unbound"):
            return None
        if "anchor" not in edge or not _valid_anchor(edge.get("anchor")):
            return None
        if not _valid_provenance(edge.get("provenance")):
            return None
        if edge.get("certainty") not in valid_certainty:
            return None
        if not isinstance(edge.get("why"), str):
            return None
        if edge_id in edge_map:
            return None
        edge_map[edge_id] = edge
    for diag in diagnostics:
        if not isinstance(diag, dict):
            return None
        if not isinstance(diag.get("code"), str) or not diag.get("code"):
            return None
        if diag.get("severity") not in ("error", "warning", "info"):
            return None
        if not isinstance(diag.get("message"), str):
            return None
        if diag.get("path") is not None and not isinstance(diag.get("path"), str):
            return None
        if "anchor" not in diag or not _valid_anchor(diag.get("anchor")):
            return None
        if not _valid_provenance(diag.get("provenance")):
            return None
        if diag.get("certainty") != "confirmed":
            return None
        if diag.get("severity") == "error":
            return None
    return {"nodes": node_map, "edges": edge_map}


def _target_names(target):
    out = []
    if isinstance(target, ast.Name):
        out.append(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            out.extend(_target_names(elt))
    elif isinstance(target, ast.Starred):
        out.extend(_target_names(target.value))
    return out


def _expr_root_names(expr):
    cur = expr
    while True:
        if isinstance(cur, ast.Name):
            return [cur.id]
        if isinstance(cur, ast.Attribute):
            cur = cur.value
        elif isinstance(cur, ast.Subscript):
            cur = cur.value
        else:
            return []


def _base_names(target):
    out = []
    if isinstance(target, ast.Name):
        out.append(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            out.extend(_base_names(elt))
    elif isinstance(target, ast.Starred):
        out.extend(_base_names(target.value))
    elif isinstance(target, (ast.Attribute, ast.Subscript)):
        out.extend(_expr_root_names(target.value))
    return out


def _pattern_names(pattern):
    out = []
    stack = [pattern]
    while stack:
        pat = stack.pop()
        if pat is None:
            continue
        for attr in ("name", "rest"):
            value = getattr(pat, attr, None)
            if isinstance(value, str) and value:
                out.append(value)
        for child in ast.iter_child_nodes(pat):
            stack.append(child)
    return out


def _module_scope_binding_counts(stmts):
    counts = {}
    star_seen = [False]

    def add(name):
        if isinstance(name, str) and name:
            counts[name] = counts.get(name, 0) + 1

    def scan_expr(expr):
        if expr is None:
            return
        if isinstance(expr, ast.Lambda):
            return
        if isinstance(expr, ast.Call):
            func = expr.func
            if isinstance(func, ast.Name) and func.id in _DYNAMIC_NAMES:
                star_seen[0] = True
            elif isinstance(func, ast.Attribute) and (
                func.attr in _DYNAMIC_NAMES or func.attr in _DYNAMIC_ATTRS
            ):
                star_seen[0] = True
        if isinstance(expr, ast.NamedExpr):
            for name in _target_names(expr.target):
                add(name)
            scan_expr(expr.value)
            return
        for child in ast.iter_child_nodes(expr):
            if isinstance(child, ast.Lambda):
                continue
            scan_expr(child)

    def scan_target(target):
        if target is None:
            return
        if isinstance(target, ast.Name):
            add(target.id)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                scan_target(elt)
        elif isinstance(target, ast.Starred):
            scan_target(target.value)
        elif isinstance(target, (ast.Attribute, ast.Subscript)):
            scan_expr(target)
        else:
            scan_expr(target)

    def scan_args(args):
        for default in args.defaults:
            scan_expr(default)
        for default in args.kw_defaults:
            scan_expr(default)

    def scan_stmt(stmt):
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            add(stmt.name)
            for dec in stmt.decorator_list:
                scan_expr(dec)
            scan_args(stmt.args)
            for arg in list(getattr(stmt.args, "posonlyargs", [])) + list(stmt.args.args) + list(stmt.args.kwonlyargs):
                scan_expr(arg.annotation)
            if stmt.args.vararg is not None:
                scan_expr(stmt.args.vararg.annotation)
            if stmt.args.kwarg is not None:
                scan_expr(stmt.args.kwarg.annotation)
            scan_expr(stmt.returns)
            return
        if isinstance(stmt, ast.ClassDef):
            add(stmt.name)
            for dec in stmt.decorator_list:
                scan_expr(dec)
            for base in stmt.bases:
                scan_expr(base)
            for kw in stmt.keywords:
                scan_expr(kw.value)
            return
        if isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                scan_target(target)
            scan_expr(stmt.value)
        elif isinstance(stmt, ast.AnnAssign):
            scan_target(stmt.target)
            scan_expr(stmt.annotation)
            scan_expr(stmt.value)
        elif isinstance(stmt, ast.AugAssign):
            scan_target(stmt.target)
            scan_expr(stmt.value)
        elif isinstance(stmt, (ast.For, ast.AsyncFor)):
            scan_target(stmt.target)
            scan_expr(stmt.iter)
            for child in stmt.body:
                scan_stmt(child)
            for child in stmt.orelse:
                scan_stmt(child)
        elif isinstance(stmt, (ast.While, ast.If)):
            scan_expr(stmt.test)
            for child in stmt.body:
                scan_stmt(child)
            for child in stmt.orelse:
                scan_stmt(child)
        elif isinstance(stmt, (ast.With, ast.AsyncWith)):
            for item in stmt.items:
                scan_expr(item.context_expr)
                if item.optional_vars is not None:
                    scan_target(item.optional_vars)
            for child in stmt.body:
                scan_stmt(child)
        elif isinstance(stmt, _TRY_TYPES):
            for child in stmt.body:
                scan_stmt(child)
            for handler in stmt.handlers:
                if isinstance(handler.name, str):
                    add(handler.name)
                scan_expr(handler.type)
                for child in handler.body:
                    scan_stmt(child)
            for child in stmt.orelse:
                scan_stmt(child)
            for child in stmt.finalbody:
                scan_stmt(child)
        elif _MATCH_TYPE is not None and isinstance(stmt, _MATCH_TYPE):
            scan_expr(stmt.subject)
            for case in stmt.cases:
                for name in _pattern_names(case.pattern):
                    add(name)
                scan_expr(case.guard)
                for child in case.body:
                    scan_stmt(child)
        elif isinstance(stmt, ast.Import):
            for alias in stmt.names:
                add(alias.asname or alias.name.split(".")[0])
        elif isinstance(stmt, ast.ImportFrom):
            for alias in stmt.names:
                if alias.name == "*":
                    star_seen[0] = True
                else:
                    add(alias.asname or alias.name)
        elif isinstance(stmt, ast.Delete):
            for target in stmt.targets:
                scan_target(target)
        elif isinstance(stmt, ast.Expr):
            scan_expr(stmt.value)
        elif isinstance(stmt, ast.Return):
            scan_expr(stmt.value)
        elif isinstance(stmt, ast.Raise):
            scan_expr(stmt.exc)
            scan_expr(stmt.cause)
        elif isinstance(stmt, ast.Assert):
            scan_expr(stmt.test)
            scan_expr(stmt.msg)
        elif _TYPE_ALIAS is not None and isinstance(stmt, _TYPE_ALIAS):
            scan_target(stmt.name)
            scan_expr(getattr(stmt, "value", None))

    for stmt in stmts:
        scan_stmt(stmt)
    return counts, star_seen[0]


def _module_info(prepared_file):
    tree = prepared_file["tree"]
    top_canonical = {}
    canonical_positions = {}
    star_bad = False
    for index, stmt in enumerate(tree.body):
        if isinstance(stmt, ast.ImportFrom):
            if stmt.level == 0 and stmt.module == "playwright.sync_api":
                for alias in stmt.names:
                    if alias.name == "*":
                        star_bad = True
                    elif alias.name == "sync_playwright":
                        name = alias.asname or "sync_playwright"
                        top_canonical[name] = top_canonical.get(name, 0) + 1
                        if name not in canonical_positions:
                            canonical_positions[name] = index
            elif stmt.module is not None and (
                stmt.module == "playwright" or stmt.module.startswith("playwright.")
            ):
                for alias in stmt.names:
                    if alias.name == "*":
                        star_bad = True
    counts, star_seen = _module_scope_binding_counts(tree.body)
    if star_seen:
        star_bad = True
    clean = set()
    if not star_bad:
        for name, count in top_canonical.items():
            if counts.get(name, 0) == count:
                clean.add(name)
    return clean, counts, canonical_positions


def _canonical_with_target(stmt, clean_aliases):
    if not isinstance(stmt, ast.With) or len(stmt.items) != 1:
        return None
    item = stmt.items[0]
    call = item.context_expr
    if not (
        isinstance(call, ast.Call)
        and isinstance(call.func, ast.Name)
        and call.func.id in clean_aliases
        and len(call.args) == 0
        and len(call.keywords) == 0
        and isinstance(item.optional_vars, ast.Name)
    ):
        return None
    return item.optional_vars.id


def _canonical_async_with_target(stmt, clean_aliases):
    if not isinstance(stmt, ast.AsyncWith) or len(stmt.items) != 1:
        return None
    item = stmt.items[0]
    call = item.context_expr
    if not (
        isinstance(call, ast.Call)
        and isinstance(call.func, ast.Name)
        and call.func.id in clean_aliases
        and len(call.args) == 0
        and len(call.keywords) == 0
        and isinstance(item.optional_vars, ast.Name)
    ):
        return None
    return item.optional_vars.id


def _module_async_info(prepared_file):
    tree = prepared_file["tree"]
    top_canonical = {}
    star_bad = False
    for stmt in tree.body:
        if isinstance(stmt, ast.ImportFrom):
            if stmt.level == 0 and stmt.module == "playwright.async_api":
                for alias in stmt.names:
                    if alias.name == "*":
                        star_bad = True
                    elif alias.name == "async_playwright":
                        name = alias.asname or "async_playwright"
                        top_canonical[name] = top_canonical.get(name, 0) + 1
            elif stmt.module is not None and (
                stmt.module == "playwright" or stmt.module.startswith("playwright.")
            ):
                for alias in stmt.names:
                    if alias.name == "*":
                        star_bad = True
    counts, star_seen = _module_scope_binding_counts(tree.body)
    if star_seen:
        star_bad = True
    clean = set()
    if not star_bad:
        for name, count in top_canonical.items():
            if counts.get(name, 0) == count:
                clean.add(name)
    return clean


def _scan_scope(
    stmts,
    clean_aliases,
    initial_bound=None,
    reject_nested_with=False,
    require_with=True,
    async_mode=False,
):
    result = {
        "valid": False,
        "tainted": set(),
        "generator": False,
        "withs": [],
    }
    bound = set(initial_bound or ())
    tainted = set()
    unsupported = False
    local_pw_import = False
    has_yield = False
    has_yield_from = False
    withs = []

    def scan_expr(expr):
        nonlocal unsupported, has_yield, has_yield_from
        if expr is None:
            return
        if isinstance(expr, ast.Lambda):
            unsupported = True
            return
        if isinstance(expr, ast.Call):
            func = expr.func
            if isinstance(func, ast.Name) and func.id in _DYNAMIC_NAMES:
                unsupported = True
            elif isinstance(func, ast.Attribute) and (
                func.attr in _DYNAMIC_NAMES or func.attr in _DYNAMIC_ATTRS
            ):
                unsupported = True
        if isinstance(expr, ast.NamedExpr):
            for name in _target_names(expr.target):
                bound.add(name)
                tainted.add(name)
            scan_expr(expr.value)
            return
        if isinstance(expr, ast.Yield):
            has_yield = True
            scan_expr(expr.value)
            return
        if isinstance(expr, ast.YieldFrom):
            has_yield = True
            has_yield_from = True
            scan_expr(expr.value)
            return
        if isinstance(expr, ast.Await):
            if not async_mode:
                unsupported = True
        for child in ast.iter_child_nodes(expr):
            scan_expr(child)

    def scan_target(target):
        if target is None:
            return
        if isinstance(target, ast.Name):
            bound.add(target.id)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                scan_target(elt)
        elif isinstance(target, ast.Starred):
            scan_target(target.value)
        elif isinstance(target, ast.Subscript):
            scan_expr(target.value)
            scan_expr(target.slice)
        elif isinstance(target, ast.Attribute):
            scan_expr(target.value)
        elif not isinstance(target, ast.Attribute):
            scan_expr(target)

    def scan_args(arguments):
        for default in arguments.defaults:
            scan_expr(default)
        for default in arguments.kw_defaults:
            scan_expr(default)

    def scan_stmt(stmt):
        nonlocal unsupported, local_pw_import
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            unsupported = True
            bound.add(stmt.name)
            for dec in stmt.decorator_list:
                scan_expr(dec)
            scan_args(stmt.args)
            return
        if isinstance(stmt, ast.ClassDef):
            unsupported = True
            bound.add(stmt.name)
            for dec in stmt.decorator_list:
                scan_expr(dec)
            for base in stmt.bases:
                scan_expr(base)
            for kw in stmt.keywords:
                scan_expr(kw.value)
            return
        if isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                scan_target(target)
            scan_expr(stmt.value)
        elif isinstance(stmt, ast.AnnAssign):
            scan_target(stmt.target)
            scan_expr(stmt.annotation)
            scan_expr(stmt.value)
        elif isinstance(stmt, ast.AugAssign):
            scan_target(stmt.target)
            scan_expr(stmt.value)
        elif isinstance(stmt, (ast.For, ast.AsyncFor)):
            if isinstance(stmt, ast.AsyncFor):
                unsupported = True
            scan_target(stmt.target)
            scan_expr(stmt.iter)
            for child in stmt.body:
                scan_stmt(child)
            for child in stmt.orelse:
                scan_stmt(child)
        elif isinstance(stmt, (ast.While, ast.If)):
            scan_expr(stmt.test)
            for child in stmt.body:
                scan_stmt(child)
            for child in stmt.orelse:
                scan_stmt(child)
        elif isinstance(stmt, (ast.With, ast.AsyncWith)):
            if async_mode:
                if isinstance(stmt, ast.With) or reject_nested_with:
                    unsupported = True
                else:
                    withs.append(stmt)
            elif isinstance(stmt, ast.AsyncWith):
                unsupported = True
            elif reject_nested_with:
                unsupported = True
            else:
                withs.append(stmt)
            for item in stmt.items:
                scan_expr(item.context_expr)
                if item.optional_vars is not None:
                    scan_target(item.optional_vars)
            for child in stmt.body:
                scan_stmt(child)
        elif isinstance(stmt, _TRY_TYPES):
            unsupported = True
            for child in stmt.body:
                scan_stmt(child)
            for handler in stmt.handlers:
                if isinstance(handler.name, str):
                    bound.add(handler.name)
                scan_expr(handler.type)
                for child in handler.body:
                    scan_stmt(child)
            for child in stmt.orelse:
                scan_stmt(child)
            for child in stmt.finalbody:
                scan_stmt(child)
        elif _MATCH_TYPE is not None and isinstance(stmt, _MATCH_TYPE):
            unsupported = True
            scan_expr(stmt.subject)
            for case in stmt.cases:
                for name in _pattern_names(case.pattern):
                    bound.add(name)
                scan_expr(case.guard)
                for child in case.body:
                    scan_stmt(child)
        elif isinstance(stmt, ast.Import):
            for alias in stmt.names:
                name = alias.asname or alias.name.split(".")[0]
                bound.add(name)
                if (
                    alias.name == "playwright"
                    or alias.name.startswith("playwright.")
                    or name == "playwright"
                ):
                    local_pw_import = True
        elif isinstance(stmt, ast.ImportFrom):
            mod = stmt.module or ""
            if (
                mod == "playwright"
                or mod.startswith("playwright.")
                or (stmt.level > 0 and mod.split(".")[0] == "playwright")
            ):
                local_pw_import = True
            for alias in stmt.names:
                if alias.name == "*":
                    unsupported = True
                else:
                    name = alias.asname or alias.name
                    bound.add(name)
                    if name == "playwright" or (
                        stmt.level > 0 and alias.name.split(".")[0] == "playwright"
                    ):
                        local_pw_import = True
        elif isinstance(stmt, ast.Delete):
            for target in stmt.targets:
                scan_target(target)
        elif isinstance(stmt, ast.Expr):
            scan_expr(stmt.value)
        elif isinstance(stmt, ast.Return):
            scan_expr(stmt.value)
        elif isinstance(stmt, ast.Raise):
            scan_expr(stmt.exc)
            scan_expr(stmt.cause)
        elif isinstance(stmt, ast.Assert):
            scan_expr(stmt.test)
            scan_expr(stmt.msg)
        elif isinstance(stmt, (ast.Global, ast.Nonlocal)):
            unsupported = True
            for name in getattr(stmt, "names", []):
                bound.add(name)
        elif _TYPE_ALIAS is not None and isinstance(stmt, _TYPE_ALIAS):
            unsupported = True
            for name in _target_names(stmt.name):
                bound.add(name)
            scan_expr(getattr(stmt, "value", None))
        elif isinstance(stmt, (ast.Pass, ast.Break, ast.Continue)):
            pass
        else:
            unsupported = True

    for stmt in stmts:
        scan_stmt(stmt)

    with_ok = True
    for with_node in withs:
        if async_mode:
            target_name = _canonical_async_with_target(with_node, clean_aliases)
        else:
            target_name = _canonical_with_target(with_node, clean_aliases)
        if target_name is None or target_name in tainted:
            with_ok = False
            break

    valid = (
        with_ok
        and (bool(withs) if require_with else True)
        and not unsupported
        and not local_pw_import
        and not has_yield_from
        and not (bound & clean_aliases)
    )
    result["valid"] = valid
    result["tainted"] = tainted
    result["generator"] = has_yield and not has_yield_from
    result["withs"] = withs
    return result


def _scan_function(fn, clean_aliases):
    result = {
        "valid": False,
        "tainted": set(),
        "generator": False,
        "withs": [],
    }
    if not isinstance(fn, ast.FunctionDef) or fn.decorator_list:
        return result
    args = fn.args
    initial_bound = set()
    for arg in list(getattr(args, "posonlyargs", [])) + list(args.args) + list(getattr(args, "kwonlyargs", [])):
        initial_bound.add(arg.arg)
    if args.vararg is not None:
        initial_bound.add(args.vararg.arg)
    if args.kwarg is not None:
        initial_bound.add(args.kwarg.arg)
    return _scan_scope(
        fn.body,
        clean_aliases,
        initial_bound=initial_bound,
        reject_nested_with=False,
        require_with=True,
    )


def _scan_async_function(fn, clean_aliases):
    result = {
        "valid": False,
        "tainted": set(),
        "generator": False,
        "withs": [],
    }
    if not isinstance(fn, ast.AsyncFunctionDef) or fn.decorator_list:
        return result
    args = fn.args
    initial_bound = set()
    for arg in list(getattr(args, "posonlyargs", [])) + list(args.args) + list(getattr(args, "kwonlyargs", [])):
        initial_bound.add(arg.arg)
    if args.vararg is not None:
        initial_bound.add(args.vararg.arg)
    if args.kwarg is not None:
        initial_bound.add(args.kwarg.arg)
    return _scan_scope(
        fn.body,
        clean_aliases,
        initial_bound=initial_bound,
        reject_nested_with=False,
        require_with=True,
        async_mode=True,
    )


class _Binding:
    __slots__ = ("kind", "token", "lineage", "origin")

    def __init__(self, kind, token, lineage, origin):
        self.kind = kind
        self.token = token
        self.lineage = lineage
        self.origin = origin


class _Extracted:
    __slots__ = ("read_id",)

    def __init__(self, read_id):
        self.read_id = read_id


class _BrowserType:
    __slots__ = ("root",)

    def __init__(self, root):
        self.root = root


class _State:
    __slots__ = ("objects", "values", "blocked")

    def __init__(self, objects=None, values=None, blocked=False):
        self.objects = {} if objects is None else objects
        self.values = {} if values is None else values
        self.blocked = blocked

    def clone(self):
        return _State(dict(self.objects), dict(self.values), self.blocked)


def _ctx_enter(ctx, token):
    certainty, tokens = ctx
    new_tokens = set(tokens)
    new_tokens.add(token)
    new_certainty = "conditional" if certainty == "definite" else certainty
    return (new_certainty, frozenset(new_tokens))


def _is_exit_call(node):
    if not isinstance(node, ast.Call):
        return False
    func = node.func
    if isinstance(func, ast.Name) and func.id in ("exit", "quit"):
        return True
    if (
        isinstance(func, ast.Attribute)
        and func.attr in ("exit", "_exit")
        and isinstance(func.value, ast.Name)
        and func.value.id in ("sys", "os")
    ):
        return True
    return False


class _FunctionAnalyzer:
    action_id_prefix = "pw:"
    accepts_async_with = False
    factory_origin = "sync_playwright"

    def __init__(
        self,
        mod,
        fn,
        qualname,
        clean_aliases,
        tainted,
        generator,
        body=None,
        owner_id=None,
        symbol=None,
        root_ctx=None,
    ):
        self.mod = mod
        self.fn = fn
        self.body = fn.body if body is None else body
        self.path = mod["path"]
        self.module = mod["module"]
        self.qualname = qualname
        self.fn_id = owner_id if owner_id is not None else "fn:%s:%s" % (self.path, qualname)
        self.symbol = symbol if symbol is not None else "%s:%s" % (self.module, qualname)
        self.anchors = mod["anchors"]
        self.clean_aliases = set(clean_aliases)
        self.tainted = set(tainted)
        self.generator = generator
        self.root_ctx = root_ctx if root_ctx is not None else ("definite", frozenset())
        self.actions = []
        self.source_orders = []
        self.used_ids = set()
        self.token_counter = 0

    def _new_token(self):
        self.token_counter += 1
        return self.token_counter

    def _make_binding(self, kind, parent_lineage, origin):
        token = self._new_token()
        lineage = frozenset(set(parent_lineage) | {token})
        return _Binding(kind, token, lineage, origin)

    def _invalidate_token(self, state, token):
        if not state.objects:
            return
        dead = [name for name, binding in state.objects.items() if token in binding.lineage]
        for name in dead:
            state.objects.pop(name, None)

    def _clear_name(self, state, name):
        binding = state.objects.get(name)
        if binding is not None:
            self._invalidate_token(state, binding.token)
        state.objects.pop(name, None)
        state.values.pop(name, None)

    def _make_action(self, kind, api, node, ctx, derived_from=None):
        anchor = self.anchors.anchor(node)
        if anchor is None:
            return None
        base_id = "%s%s:%s:%s@%d:%d" % (
            self.action_id_prefix,
            kind,
            self.path,
            self.qualname,
            anchor["startLine"],
            anchor["startColumn"],
        )
        node_id = base_id
        if node_id in self.used_ids:
            suffix = 2
            while "%s#%d" % (base_id, suffix) in self.used_ids:
                suffix += 1
            node_id = "%s#%d" % (base_id, suffix)
        self.used_ids.add(node_id)
        event = {
            "node_id": node_id,
            "kind": kind,
            "api": api,
            "anchor": anchor,
            "certainty": ctx[0],
            "uncertainty": sorted(ctx[1]),
            "derived_from": derived_from,
        }
        self.actions.append(event)
        return event

    def _scan_control_effects(self, expr, state):
        if expr is None:
            return
        stack = [expr]
        while stack:
            node = stack.pop()
            if isinstance(node, ast.Lambda):
                continue
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "close"
                and isinstance(node.func.value, ast.Name)
            ):
                binding = state.objects.get(node.func.value.id)
                if binding is not None and binding.kind in ("browser", "context", "page"):
                    self._invalidate_token(state, binding.token)
            for child in ast.iter_child_nodes(node):
                if isinstance(child, ast.Lambda):
                    continue
                stack.append(child)

    def eval_expr(self, node, state, ctx):
        if node is None or isinstance(node, ast.Constant):
            return None, []
        if isinstance(node, ast.Name):
            binding = state.objects.get(node.id)
            if binding is not None:
                return binding, []
            value = state.values.get(node.id)
            if value is not None:
                return value, []
            return None, []
        if isinstance(node, ast.Attribute):
            recv, events = self.eval_expr(node.value, state, ctx)
            if isinstance(recv, _Binding):
                if node.attr == "close" and recv.kind in ("browser", "context", "page"):
                    # Reading a close method reference can later close the object
                    # through an untracked alias; fail closed immediately.
                    self._invalidate_token(state, recv.token)
                    return None, events
                if recv.kind == "playwright" and node.attr in _BROWSER_ATTRS:
                    return _BrowserType(recv), events
            return None, events
        if isinstance(node, ast.Call):
            return self._eval_call(node, state, ctx)
        if isinstance(node, ast.BinOp):
            _, left_events = self.eval_expr(node.left, state, ctx)
            _, right_events = self.eval_expr(node.right, state, ctx)
            return None, left_events + right_events
        if isinstance(node, ast.UnaryOp):
            _, events = self.eval_expr(node.operand, state, ctx)
            return None, events
        if isinstance(node, ast.Compare):
            events = []
            _, ev = self.eval_expr(node.left, state, ctx)
            events.extend(ev)
            for comparator in node.comparators:
                _, ev = self.eval_expr(comparator, state, ctx)
                events.extend(ev)
            return None, events
        if isinstance(
            node,
            (
                ast.BoolOp,
                ast.IfExp,
                ast.Lambda,
                ast.ListComp,
                ast.SetComp,
                ast.DictComp,
                ast.GeneratorExp,
                ast.Await,
                ast.Yield,
                ast.YieldFrom,
            ),
        ):
            self._scan_control_effects(node, state)
            return None, []
        if isinstance(node, ast.NamedExpr):
            _, events = self.eval_expr(node.value, state, ctx)
            return None, events
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            events = []
            for elt in node.elts:
                _, ev = self.eval_expr(elt, state, ctx)
                events.extend(ev)
            return None, events
        if isinstance(node, ast.Dict):
            events = []
            for key in node.keys:
                if key is not None:
                    _, ev = self.eval_expr(key, state, ctx)
                    events.extend(ev)
            for value in node.values:
                _, ev = self.eval_expr(value, state, ctx)
                events.extend(ev)
            return None, events
        if isinstance(node, ast.Starred):
            _, events = self.eval_expr(node.value, state, ctx)
            return None, events
        if isinstance(node, ast.Subscript):
            _, ev1 = self.eval_expr(node.value, state, ctx)
            _, ev2 = self.eval_expr(node.slice, state, ctx)
            return None, ev1 + ev2
        if isinstance(node, ast.Slice):
            events = []
            for part in (node.lower, node.upper, node.step):
                if part is not None:
                    _, ev = self.eval_expr(part, state, ctx)
                    events.extend(ev)
            return None, events
        if isinstance(node, ast.JoinedStr):
            events = []
            for value in node.values:
                _, ev = self.eval_expr(value, state, ctx)
                events.extend(ev)
            return None, events
        if isinstance(node, ast.FormattedValue):
            _, events = self.eval_expr(node.value, state, ctx)
            events = list(events)
            if node.format_spec is not None:
                _, ev = self.eval_expr(node.format_spec, state, ctx)
                events.extend(ev)
            return None, events
        if isinstance(node, ast.keyword):
            return self.eval_expr(node.value, state, ctx)
        if isinstance(node, ast.comprehension):
            return None, []
        events = []
        if isinstance(node, ast.expr):
            for child in ast.iter_child_nodes(node):
                if isinstance(child, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
                    continue
                target = child.value if isinstance(child, ast.keyword) else child
                if isinstance(target, ast.AST):
                    _, ev = self.eval_expr(target, state, ctx)
                    events.extend(ev)
        return None, events

    def _eval_call(self, node, state, ctx):
        events = []
        if _is_exit_call(node):
            # Any exit/quit call, even nested in an expression, ends this path.
            state.blocked = True
            return None, events
        func = node.func
        if isinstance(func, ast.Attribute):
            recv, recv_events = self.eval_expr(func.value, state, ctx)
            events.extend(recv_events)
            method = func.attr
            if isinstance(recv, _Binding):
                kind = recv.kind
                if kind == "browser" and method == "new_page":
                    return self._make_binding("page", recv.lineage, "new_page"), events
                if kind == "browser" and method == "new_context":
                    return self._make_binding("context", recv.lineage, "new_context"), events
                if kind == "context" and method == "new_page":
                    return self._make_binding("page", recv.lineage, "new_page"), events
                if kind == "page" and method == "locator":
                    return self._make_binding("locator", recv.lineage, "direct"), events
                if method == "close" and kind in ("browser", "context", "page"):
                    self._invalidate_token(state, recv.token)
                    return None, events
                if method == "stop" and kind == "playwright":
                    self._invalidate_token(state, recv.token)
                    return None, events
                if kind == "page" and method == "goto":
                    event = self._make_action("browser_navigation", "page.goto", node, ctx)
                    if event is not None:
                        events.append(event)
                    return None, events
                if kind == "page" and method in ("title", "text_content", "inner_text"):
                    event = self._make_action("dom_read", "page." + method, node, ctx)
                    if event is not None:
                        events.append(event)
                        return _Extracted(event["node_id"]), events
                    return None, events
                if kind == "locator" and method in ("inner_text", "text_content", "all_text_contents"):
                    prefix = "page.locator." if recv.origin == "direct" else "locator."
                    event = self._make_action("dom_read", prefix + method, node, ctx)
                    if event is not None:
                        events.append(event)
                        return _Extracted(event["node_id"]), events
                    return None, events
            elif isinstance(recv, _BrowserType) and method == "launch":
                return self._make_binding("browser", recv.root.lineage, "launch"), events
            for arg in node.args:
                result, ev = self.eval_expr(arg, state, ctx)
                events.extend(ev)
                if isinstance(result, _Binding):
                    # Passing a proven Playwright object into an unknown call
                    # can escape or close it; stop trusting it afterwards.
                    self._invalidate_token(state, result.token)
            for kw in node.keywords:
                result, ev = self.eval_expr(kw.value, state, ctx)
                events.extend(ev)
                if isinstance(result, _Binding):
                    self._invalidate_token(state, result.token)
            return None, events
        func_result, func_events = self.eval_expr(func, state, ctx)
        events.extend(func_events)
        if isinstance(func_result, _Binding):
            self._invalidate_token(state, func_result.token)
        for arg in node.args:
            result, ev = self.eval_expr(arg, state, ctx)
            events.extend(ev)
            if isinstance(result, _Binding):
                self._invalidate_token(state, result.token)
        for kw in node.keywords:
            result, ev = self.eval_expr(kw.value, state, ctx)
            events.extend(ev)
            if isinstance(result, _Binding):
                self._invalidate_token(state, result.token)
        return None, events

    def _apply_assign(self, state, targets, result):
        direct = []
        invalid = []
        for target in targets:
            if isinstance(target, ast.Name):
                direct.append(target.id)
            elif isinstance(target, (ast.Tuple, ast.List, ast.Starred)):
                invalid.extend(_target_names(target))
                invalid.extend(_base_names(target))
            else:
                invalid.extend(_base_names(target))
        cleared = set()
        for name in direct + invalid:
            if name not in cleared:
                cleared.add(name)
                self._clear_name(state, name)
        if isinstance(result, (_Binding, _Extracted)):
            for name in direct:
                if name in self.tainted:
                    continue
                if isinstance(result, _Binding):
                    binding = result
                    if binding.kind == "locator" and binding.origin == "direct":
                        binding = _Binding("locator", binding.token, binding.lineage, "variable")
                    state.objects[name] = binding
                    state.values.pop(name, None)
                else:
                    state.values[name] = result

    def _invalidate_target(self, state, target):
        if isinstance(target, ast.Name):
            self._clear_name(state, target.id)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                self._invalidate_target(state, elt)
        elif isinstance(target, ast.Starred):
            self._invalidate_target(state, target.value)
        else:
            for base in _base_names(target):
                self._clear_name(state, base)

    def _handle_yield_expr(self, yield_node, state, ctx):
        if yield_node.value is None:
            return []
        result, events = self.eval_expr(yield_node.value, state, ctx)
        events = list(events)
        if isinstance(result, _Extracted):
            event = self._make_action(
                "yield_item", "yield_dom_value", yield_node, ctx, derived_from=result.read_id
            )
            if event is not None:
                events.append(event)
        return events

    def _merge_states(self, first, second):
        objects = {}
        for name, binding in first.objects.items():
            other = second.objects.get(name)
            if other is None:
                continue
            if (
                binding.kind == other.kind
                and binding.token == other.token
                and binding.lineage == other.lineage
                and binding.origin == other.origin
            ):
                objects[name] = binding
        values = {}
        for name, value in first.values.items():
            other = second.values.get(name)
            if other is not None and value.read_id == other.read_id:
                values[name] = value
        return _State(objects, values, False)

    def _analyze_if(self, stmt, state, ctx):
        self._scan_control_effects(stmt.test, state)
        base = state
        body_state = base.clone()
        body_state, term_body, kind_body = self.analyze_block(
            stmt.body, body_state, _ctx_enter(ctx, "guarded_by_if")
        )
        if stmt.orelse:
            else_state = base.clone()
            else_state, term_else, kind_else = self.analyze_block(
                stmt.orelse, else_state, _ctx_enter(ctx, "guarded_by_else")
            )
        else:
            else_state = base.clone()
            term_else = False
            kind_else = None
        if term_body and term_else:
            kind = kind_body if kind_body == kind_else else "transfer"
            return _State({}, {}, False), True, kind
        if term_body or term_else:
            return _State({}, {}, True), False, None
        if body_state.blocked or else_state.blocked:
            return _State({}, {}, True), False, None
        return self._merge_states(body_state, else_state), False, None

    def _analyze_loop(self, stmt, state, ctx, is_while):
        test_expr = stmt.test if is_while else stmt.iter
        self._scan_control_effects(test_expr, state)
        if not is_while:
            self._invalidate_target(state, stmt.target)
        base = state.clone()
        body_state = base.clone()
        body_state, term_body, _ = self.analyze_block(
            stmt.body, body_state, _ctx_enter(ctx, "loop_body")
        )
        if term_body or body_state.blocked:
            return _State({}, {}, True), False, None
        merged = self._merge_states(base, body_state)
        if stmt.orelse:
            else_state = merged.clone()
            else_state, term_else, _ = self.analyze_block(
                stmt.orelse, else_state, _ctx_enter(ctx, "guarded_by_else")
            )
            if term_else or else_state.blocked:
                return _State({}, {}, True), False, None
            merged = self._merge_states(merged, else_state)
        return merged, False, None

    def _analyze_with(self, stmt, state, ctx):
        if len(stmt.items) != 1:
            return _State({}, {}, True), False, None
        item = stmt.items[0]
        call = item.context_expr
        if not (
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Name)
            and call.func.id in self.clean_aliases
            and len(call.args) == 0
            and len(call.keywords) == 0
            and isinstance(item.optional_vars, ast.Name)
        ):
            return _State({}, {}, True), False, None
        target = item.optional_vars.id
        if target in self.tainted:
            return _State({}, {}, True), False, None
        self._clear_name(state, target)
        root = self._make_binding("playwright", frozenset(), self.factory_origin)
        state.objects[target] = root
        root_token = root.token
        body_state, term_body, kind_body = self.analyze_block(stmt.body, state, ctx)
        self._invalidate_token(body_state, root_token)
        body_state.values.clear()
        if term_body:
            return body_state, True, kind_body
        if body_state.blocked:
            return _State({}, {}, True), False, None
        return body_state, False, None

    def analyze_block(self, stmts, state, ctx):
        prev_last = None
        for index, stmt in enumerate(stmts):
            if state.blocked:
                return state, False, None
            events = []
            terminated = False
            transfer_kind = None

            if isinstance(stmt, ast.Assign):
                value = stmt.value
                if isinstance(value, ast.Yield):
                    events = self._handle_yield_expr(value, state, ctx)
                    result = None
                elif isinstance(value, ast.YieldFrom):
                    state.blocked = True
                    return state, False, None
                else:
                    result, events = self.eval_expr(value, state, ctx)
                self._apply_assign(state, stmt.targets, result)
            elif isinstance(stmt, ast.AnnAssign):
                if stmt.value is None:
                    self._apply_assign(state, [stmt.target], None)
                elif isinstance(stmt.value, ast.Yield):
                    events = self._handle_yield_expr(stmt.value, state, ctx)
                    self._apply_assign(state, [stmt.target], None)
                elif isinstance(stmt.value, ast.YieldFrom):
                    state.blocked = True
                    return state, False, None
                else:
                    result, events = self.eval_expr(stmt.value, state, ctx)
                    self._apply_assign(state, [stmt.target], result)
            elif isinstance(stmt, ast.AugAssign):
                _, events = self.eval_expr(stmt.value, state, ctx)
                self._invalidate_target(state, stmt.target)
            elif isinstance(stmt, ast.Expr):
                value = stmt.value
                if isinstance(value, ast.Yield):
                    events = self._handle_yield_expr(value, state, ctx)
                elif isinstance(value, ast.YieldFrom):
                    state.blocked = True
                    return state, False, None
                elif _is_exit_call(value):
                    terminated = True
                    transfer_kind = "raise"
                else:
                    _, events = self.eval_expr(value, state, ctx)
            elif isinstance(stmt, ast.Return):
                if stmt.value is not None:
                    result, events = self.eval_expr(stmt.value, state, ctx)
                    if isinstance(result, _Extracted) and not self.generator:
                        event = self._make_action(
                            "browser_return",
                            "return_dom_value",
                            stmt,
                            ctx,
                            derived_from=result.read_id,
                        )
                        if event is not None:
                            events.append(event)
                terminated = True
                transfer_kind = "return"
            elif isinstance(stmt, ast.Raise):
                if stmt.exc is not None:
                    _, ev = self.eval_expr(stmt.exc, state, ctx)
                    events.extend(ev)
                if stmt.cause is not None:
                    _, ev = self.eval_expr(stmt.cause, state, ctx)
                    events.extend(ev)
                terminated = True
                transfer_kind = "raise"
            elif isinstance(stmt, ast.Break):
                terminated = True
                transfer_kind = "break"
            elif isinstance(stmt, ast.Continue):
                terminated = True
                transfer_kind = "continue"
            elif isinstance(stmt, ast.Delete):
                for target in stmt.targets:
                    self._invalidate_target(state, target)
            elif isinstance(stmt, (ast.Import, ast.ImportFrom)):
                names = []
                if isinstance(stmt, ast.Import):
                    for alias in stmt.names:
                        names.append(alias.asname or alias.name.split(".")[0])
                else:
                    for alias in stmt.names:
                        if alias.name != "*":
                            names.append(alias.asname or alias.name)
                for name in names:
                    self._clear_name(state, name)
            elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                self._clear_name(state, stmt.name)
            elif isinstance(stmt, ast.Assert):
                if stmt.test is not None:
                    _, ev = self.eval_expr(stmt.test, state, ctx)
                    events.extend(ev)
                if stmt.msg is not None:
                    _, ev = self.eval_expr(stmt.msg, state, ctx)
                    events.extend(ev)
            elif isinstance(stmt, ast.Pass):
                pass
            elif isinstance(stmt, (ast.Global, ast.Nonlocal)):
                state.blocked = True
                return state, False, None
            elif isinstance(stmt, ast.If):
                prev_last = None
                state, terminated, transfer_kind = self._analyze_if(stmt, state, ctx)
                prev_last = None
                if terminated:
                    if index < len(stmts) - 1:
                        state.blocked = True
                    return state, True, transfer_kind
                if state.blocked:
                    return state, False, None
                continue
            elif isinstance(stmt, (ast.For, ast.While)):
                prev_last = None
                state, terminated, transfer_kind = self._analyze_loop(
                    stmt, state, ctx, isinstance(stmt, ast.While)
                )
                prev_last = None
                if terminated:
                    if index < len(stmts) - 1:
                        state.blocked = True
                    return state, True, transfer_kind
                if state.blocked:
                    return state, False, None
                continue
            elif (isinstance(stmt, ast.With) and not self.accepts_async_with) or (
                isinstance(stmt, ast.AsyncWith) and self.accepts_async_with
            ):
                prev_last = None
                state, terminated, transfer_kind = self._analyze_with(stmt, state, ctx)
                prev_last = None
                if terminated:
                    if index < len(stmts) - 1:
                        state.blocked = True
                    return state, True, transfer_kind
                if state.blocked:
                    return state, False, None
                continue
            elif isinstance(stmt, _TRY_TYPES):
                state.blocked = True
                return state, False, None
            elif _MATCH_TYPE is not None and isinstance(stmt, _MATCH_TYPE):
                state.blocked = True
                return state, False, None
            else:
                state.blocked = True
                return state, False, None

            if events:
                if prev_last is not None:
                    first = events[0]
                    self.source_orders.append(
                        {
                            "from_id": prev_last["node_id"],
                            "to_id": first["node_id"],
                            "anchor": first["anchor"],
                            "certainty": ctx[0],
                        }
                    )
                prev_last = events[-1]
            if terminated:
                if index < len(stmts) - 1:
                    state.blocked = True
                return state, True, transfer_kind
        return state, False, None

    def run(self):
        self.analyze_block(self.body, _State(), self.root_ctx)
        return self.actions, self.source_orders


def _async_call_shape_ok(node, shape):
    """Validate a bounded public async Playwright call shape without running it."""
    if not isinstance(node, ast.Call):
        return False
    required, options = shape
    if len(node.args) > len(required):
        return False
    for index, arg in enumerate(node.args):
        if isinstance(arg, ast.Starred):
            return False
        if index < len(required):
            if isinstance(arg, ast.Constant) and not isinstance(arg.value, str):
                return False
    seen_keywords = set()
    for kw in node.keywords:
        if kw.arg is None or kw.arg in seen_keywords:
            return False
        seen_keywords.add(kw.arg)
        if kw.arg in required:
            if isinstance(kw.value, ast.Constant) and not isinstance(kw.value.value, str):
                return False
        elif kw.arg not in options:
            return False
    for index, name in enumerate(required):
        count = (1 if index < len(node.args) else 0) + (
            1 if name in seen_keywords else 0
        )
        if count != 1:
            return False
    return True


_ASYNC_LAUNCH_OPTIONS = frozenset(
    (
        "executable_path",
        "channel",
        "args",
        "ignore_default_args",
        "handle_sigint",
        "handle_sigterm",
        "handle_sighup",
        "timeout",
        "env",
        "headless",
        "devtools",
        "proxy",
        "downloads_path",
        "slow_mo",
        "traces_dir",
        "chromium_sandbox",
        "firefox_user_prefs",
    )
)

_ASYNC_CONTEXT_OPTIONS = frozenset(
    (
        "viewport",
        "screen",
        "no_viewport",
        "ignore_https_errors",
        "java_script_enabled",
        "bypass_csp",
        "user_agent",
        "locale",
        "timezone_id",
        "geolocation",
        "permissions",
        "extra_http_headers",
        "offline",
        "http_credentials",
        "device_scale_factor",
        "is_mobile",
        "has_touch",
        "color_scheme",
        "reduced_motion",
        "forced_colors",
        "contrast",
        "accept_downloads",
        "defaults",
        "proxy",
        "record_har_path",
        "record_har_omit_content",
        "record_har_url_filter",
        "record_har_mode",
        "record_har_content",
        "record_video_dir",
        "record_video_size",
        "service_workers",
        "base_url",
        "storage_state",
        "strict_selectors",
        "client_certificates",
        "indexed_db",
    )
)

_ASYNC_CALL_SHAPES = {
    ("browser_type", "launch"): ((), _ASYNC_LAUNCH_OPTIONS),
    ("browser", "new_page"): ((), _ASYNC_CONTEXT_OPTIONS),
    ("browser", "new_context"): ((), _ASYNC_CONTEXT_OPTIONS),
    ("context", "new_page"): ((), frozenset()),
    ("page", "goto"): (
        ("url",),
        frozenset(("referer", "timeout", "wait_until")),
    ),
    ("page", "title"): ((), frozenset()),
    ("page", "inner_text"): (("selector",), frozenset(("strict", "timeout"))),
    ("page", "text_content"): (("selector",), frozenset(("strict", "timeout"))),
    ("page", "locator"): (
        ("selector",),
        frozenset(("has", "has_not", "has_not_text", "has_text")),
    ),
    ("locator", "inner_text"): ((), frozenset(("timeout",))),
    ("locator", "text_content"): ((), frozenset(("timeout",))),
    ("locator", "all_text_contents"): ((), frozenset()),
}


def _async_call_shape_valid(node, kind, method):
    shape = _ASYNC_CALL_SHAPES.get((kind, method))
    return shape is not None and _async_call_shape_ok(node, shape)


class _AsyncFunctionAnalyzer(_FunctionAnalyzer):
    action_id_prefix = "pw:async:"
    accepts_async_with = True
    factory_origin = "async_playwright"

    def eval_expr(self, node, state, ctx):
        if isinstance(node, ast.Await):
            return self._eval_await(node, state, ctx)
        if (
            isinstance(node, ast.Attribute)
            and node.attr == "stop"
            and isinstance(node.value, ast.Name)
        ):
            binding = state.objects.get(node.value.id)
            if binding is not None and binding.kind == "playwright":
                self._invalidate_token(state, binding.token)
                return None, []
        return super().eval_expr(node, state, ctx)

    def _eval_await(self, node, state, ctx):
        value = node.value
        if isinstance(value, ast.Call):
            return self._eval_call(value, state, ctx, awaited=True)
        result, events = self.eval_expr(value, state, ctx)
        if isinstance(result, _Binding):
            self._invalidate_token(state, result.token)
            return None, events
        return None, events

    def _eval_args_async(self, node, state, ctx):
        events = []
        for arg in node.args:
            result, ev = self.eval_expr(arg, state, ctx)
            events.extend(ev)
            if isinstance(result, _Binding):
                self._invalidate_token(state, result.token)
        for kw in node.keywords:
            result, ev = self.eval_expr(kw.value, state, ctx)
            events.extend(ev)
            if isinstance(result, _Binding):
                self._invalidate_token(state, result.token)
        return events

    def _eval_call(self, node, state, ctx, awaited=False):
        if _is_exit_call(node):
            state.blocked = True
            return None, []
        func = node.func
        events = []
        if isinstance(func, ast.Attribute):
            recv, recv_events = self.eval_expr(func.value, state, ctx)
            events.extend(recv_events)
            method = func.attr
            if isinstance(recv, _Binding):
                kind = recv.kind
                if kind == "browser" and method in ("new_page", "new_context"):
                    if not _async_call_shape_valid(node, kind, method):
                        return None, events
                    events.extend(self._eval_args_async(node, state, ctx))
                    if awaited:
                        target_kind = "context" if method == "new_context" else "page"
                        return self._make_binding(target_kind, recv.lineage, method), events
                    return None, events
                if kind == "context" and method == "new_page":
                    if not _async_call_shape_valid(node, kind, method):
                        return None, events
                    events.extend(self._eval_args_async(node, state, ctx))
                    if awaited:
                        return self._make_binding("page", recv.lineage, "new_page"), events
                    return None, events
                if kind == "page" and method == "locator":
                    if not _async_call_shape_valid(node, kind, method):
                        return None, events
                    events.extend(self._eval_args_async(node, state, ctx))
                    if awaited:
                        return None, events
                    return self._make_binding("locator", recv.lineage, "direct"), events
                if method == "close" and kind in ("browser", "context", "page"):
                    # Only an awaited, well-formed ordinary close() destroys
                    # the object graph. Unawaited calls create coroutines and
                    # malformed calls raise before closing; neither invalidates.
                    if not _async_call_shape_ok(node, ((), frozenset())):
                        return None, events
                    events.extend(self._eval_args_async(node, state, ctx))
                    if awaited:
                        self._invalidate_token(state, recv.token)
                    return None, events
                if method == "stop" and kind == "playwright":
                    if not _async_call_shape_ok(node, ((), frozenset())):
                        return None, events
                    events.extend(self._eval_args_async(node, state, ctx))
                    if awaited:
                        self._invalidate_token(state, recv.token)
                    return None, events
                if kind == "page" and method == "goto":
                    if not _async_call_shape_valid(node, kind, method):
                        return None, events
                    events.extend(self._eval_args_async(node, state, ctx))
                    if not awaited:
                        return None, events
                    event = self._make_action("browser_navigation", "page.goto", node, ctx)
                    if event is not None:
                        events.append(event)
                    return None, events
                if kind == "page" and method in ("title", "text_content", "inner_text"):
                    if not _async_call_shape_valid(node, kind, method):
                        return None, events
                    events.extend(self._eval_args_async(node, state, ctx))
                    if not awaited:
                        return None, events
                    event = self._make_action("dom_read", "page." + method, node, ctx)
                    if event is not None:
                        events.append(event)
                        return _Extracted(event["node_id"]), events
                    return None, events
                if kind == "locator" and method in ("inner_text", "text_content", "all_text_contents"):
                    if not _async_call_shape_valid(node, kind, method):
                        return None, events
                    events.extend(self._eval_args_async(node, state, ctx))
                    if not awaited:
                        return None, events
                    prefix = "page.locator." if recv.origin == "direct" else "locator."
                    event = self._make_action("dom_read", prefix + method, node, ctx)
                    if event is not None:
                        events.append(event)
                        return _Extracted(event["node_id"]), events
                    return None, events
            elif isinstance(recv, _BrowserType) and method == "launch":
                if not _async_call_shape_valid(node, "browser_type", "launch"):
                    return None, events
                events.extend(self._eval_args_async(node, state, ctx))
                if awaited:
                    return self._make_binding("browser", recv.root.lineage, "launch"), events
                return None, events
            events.extend(self._eval_args_async(node, state, ctx))
            return None, events
        func_result, func_events = self.eval_expr(func, state, ctx)
        events.extend(func_events)
        if isinstance(func_result, _Binding):
            self._invalidate_token(state, func_result.token)
        events.extend(self._eval_args_async(node, state, ctx))
        return None, events


def _safe_signature(fn):
    args = fn.args
    parts = []
    posonly = list(getattr(args, "posonlyargs", []))
    positional = posonly + list(args.args)
    default_count = len(args.defaults)
    default_start = len(positional) - default_count
    for index, arg in enumerate(positional):
        text = arg.arg
        if index >= default_start:
            text += "=..."
        parts.append(text)
        if posonly and index == len(posonly) - 1:
            parts.append("/")
    if args.vararg is not None:
        parts.append("*" + args.vararg.arg)
    elif args.kwonlyargs:
        parts.append("*")
    for arg, default in zip(args.kwonlyargs, args.kw_defaults):
        text = arg.arg
        if default is not None:
            text += "=..."
        parts.append(text)
    if args.kwarg is not None:
        parts.append("**" + args.kwarg.arg)
    return "(" + ", ".join(parts) + ")"


def _function_node(analyzer):
    anchor = analyzer.anchors.anchor(analyzer.fn)
    if anchor is None:
        return None
    name = analyzer.fn.name
    return {
        "id": analyzer.fn_id,
        "kind": "function",
        "title": "函数 %s" % analyzer.qualname,
        "symbol": analyzer.symbol,
        "path": analyzer.path,
        "anchor": anchor,
        "provenance": {"source": "static-ast", "rule": "playwright_sync_function"},
        "certainty": "definite",
        "uncertainty": [],
        "why": "同步函数定义节点；包含的浏览器动作仅表示定义中存在静态模式，不表示函数被调用或已执行。",
        "name": name,
        "qualname": analyzer.qualname,
        "className": None,
        "signature": _safe_signature(analyzer.fn),
        "isSpider": False,
        "isAsync": False,
        "roles": ["function"],
    }


def _operation_title(kind, api):
    if kind == "browser_navigation":
        return "browser_navigation (%s)" % api
    if kind == "dom_read":
        return "dom_read (%s)" % api
    if kind == "browser_return":
        return "browser_return (DOM value)"
    return "yield_item (DOM value)"


def _operation_why(kind):
    if kind == "browser_navigation":
        return "静态识别的已证实 Page.goto 导航调用；不表示已执行、导航成功或网络可达。"
    if kind == "dom_read":
        return "静态识别的已证实 Page/Locator 文本读取调用；不表示已执行、读取成功或存在网页文本。"
    if kind == "browser_return":
        return "静态识别的返回已证实 DOM 读取值；不等同于持久化或函数已被调用。"
    return "静态识别的直接 yield 已证实 DOM 读取值；不推断入库、持久化或生成器已运行。"


def _operation_node(analyzer, event):
    kind = event["kind"]
    api = event["api"]
    node = {
        "id": event["node_id"],
        "kind": kind,
        "title": _operation_title(kind, api),
        "symbol": None,
        "path": analyzer.path,
        "anchor": event["anchor"],
        "provenance": {"source": "static-ast", "rule": "playwright_sync_flow"},
        "certainty": event["certainty"],
        "uncertainty": event["uncertainty"],
        "why": _operation_why(kind),
        "api": api,
    }
    if kind == "browser_return":
        node["valueSource"] = "dom_read"
    if kind == "yield_item":
        node["expression"] = "<extracted_dom_value>"
        node["isRequest"] = False
        node["valueSource"] = "dom_read"
    return node


def _edge_id(kind, from_id, to_id, anchor):
    return "pw-edge:%s:%s->%s@%d:%d" % (
        kind,
        from_id,
        to_id,
        anchor["startLine"],
        anchor["startColumn"],
    )


def _flow_edge(from_id, to_id, kind, anchor, certainty):
    return {
        "id": _edge_id(kind, from_id, to_id, anchor),
        "from": from_id,
        "to": to_id,
        "kind": kind,
        "binding": "static",
        "anchor": anchor,
        "provenance": {"source": "static-ast", "rule": "playwright_sync_flow"},
        "certainty": certainty,
        "why": "函数定义到已证实同步浏览器动作的静态关系；不表示函数被调用或动作已执行。",
    }


def _source_order_edge(from_id, to_id, anchor, certainty):
    return {
        "id": _edge_id("source_order", from_id, to_id, anchor),
        "from": from_id,
        "to": to_id,
        "kind": "source_order",
        "binding": "static",
        "anchor": anchor,
        "provenance": {"source": "static-ast", "rule": "playwright_source_order"},
        "certainty": certainty,
        "why": "同一顺序语句块内的源码次序；不代表实际运行顺序、跨分支顺序或已经执行。",
    }


def _is_main_guard(test):
    if not isinstance(test, ast.Compare):
        return False
    if len(test.ops) != 1 or len(test.comparators) != 1:
        return False
    if not isinstance(test.ops[0], ast.Eq):
        return False

    def is_name(node):
        return (
            isinstance(node, ast.Name)
            and node.id == "__name__"
            and isinstance(node.ctx, ast.Load)
        )

    def is_main_const(node):
        return (
            isinstance(node, ast.Constant)
            and type(node.value) is str
            and node.value == "__main__"
        )

    return (is_name(test.left) and is_main_const(test.comparators[0])) or (
        is_main_const(test.left) and is_name(test.comparators[0])
    )


def _module_name_rebound(tree, counts):
    if counts.get("__name__", 0) > 0:
        return True
    for node in ast.walk(tree):
        if isinstance(node, ast.Global) and "__name__" in getattr(node, "names", []):
            return True
    return False


def _with_context_alias(stmt):
    if not isinstance(stmt, ast.With) or len(stmt.items) != 1:
        return None
    call = stmt.items[0].context_expr
    if isinstance(call, ast.Call) and isinstance(call.func, ast.Name):
        return call.func.id
    return None


def _script_candidates(tree, counts, clean_aliases, canonical_positions):
    main_ok = not _module_name_rebound(tree, counts)

    def precedes_import(stmt, position):
        alias = _with_context_alias(stmt)
        if alias is None or alias not in clean_aliases:
            return False
        return canonical_positions.get(alias, len(tree.body)) < position

    candidates = []
    for index, stmt in enumerate(tree.body):
        if isinstance(stmt, ast.With):
            if precedes_import(stmt, index):
                candidates.append(("module", stmt))
        elif (
            isinstance(stmt, ast.If)
            and main_ok
            and _is_main_guard(stmt.test)
        ):
            for child in stmt.body:
                if isinstance(child, ast.With) and precedes_import(child, index):
                    candidates.append(("main", child))
    return candidates


def _analyze_script_block(mod, with_stmt, scope, clean_aliases):
    target = _canonical_with_target(with_stmt, clean_aliases)
    if target is None:
        return None
    scan = _scan_scope(
        with_stmt.body,
        clean_aliases,
        initial_bound=set(),
        reject_nested_with=True,
        require_with=False,
    )
    if not scan["valid"] or target in scan["tainted"]:
        return None
    anchor = mod["anchors"].anchor(with_stmt)
    if anchor is None:
        return None
    rule = "playwright_sync_module" if scope == "module" else "playwright_sync_main"
    owner_id = "pw:browser_script:%s:%s@%d:%d" % (
        mod["path"],
        scope,
        anchor["startLine"],
        anchor["startColumn"],
    )
    if scope == "module":
        root_ctx = ("definite", frozenset())
        qualname = "<module>"
    else:
        root_ctx = ("conditional", frozenset(("guarded_by_if",)))
        qualname = "<main>"
    analyzer = _FunctionAnalyzer(
        mod,
        None,
        qualname,
        clean_aliases,
        scan["tainted"],
        False,
        body=[with_stmt],
        owner_id=owner_id,
        root_ctx=root_ctx,
    )
    analyzer.symbol = None
    actions, source_orders = analyzer.run()
    if not actions:
        return None
    return {
        "scope": scope,
        "rule": rule,
        "owner_id": owner_id,
        "anchor": anchor,
        "analyzer": analyzer,
        "actions": actions,
        "source_orders": source_orders,
    }


def _script_node(script):
    analyzer = script["analyzer"]
    if script["scope"] == "module":
        title = "模块脚本"
        why = "模块顶层的同步 Playwright 标准 with 脚本块；仅表示源码存在该静态上下文，不表示已导入、已运行或动作已执行。"
        certainty = "definite"
        uncertainty = []
    else:
        title = "直接启动块"
        why = "位于正常 if __name__ == \"__main__\" 直接启动块内的同步 Playwright 标准 with 上下文；直接运行时可能到达，不表示已执行、已导入或动作成功。"
        certainty = "conditional"
        uncertainty = ["guarded_by_if"]
    return {
        "id": script["owner_id"],
        "kind": "browser_script",
        "title": title,
        "symbol": None,
        "path": analyzer.path,
        "anchor": script["anchor"],
        "provenance": {"source": "static-ast", "rule": script["rule"]},
        "certainty": certainty,
        "uncertainty": uncertainty,
        "why": why,
    }


def _script_flow_edge(from_id, to_id, kind, anchor, certainty, scope, rule):
    if scope == "module":
        why = "模块脚本块到已证实同步浏览器动作的静态关系；不表示已导入、已运行或动作已执行。"
    else:
        why = "直接启动块到已证实同步浏览器动作的静态关系；直接运行时可能到达，不表示已执行或动作成功。"
    return {
        "id": _edge_id(kind, from_id, to_id, anchor),
        "from": from_id,
        "to": to_id,
        "kind": kind,
        "binding": "static",
        "anchor": anchor,
        "provenance": {"source": "static-ast", "rule": rule},
        "certainty": certainty,
        "why": why,
    }


def _async_function_node(analyzer):
    anchor = analyzer.anchors.anchor(analyzer.fn)
    if anchor is None:
        return None
    return {
        "id": analyzer.fn_id,
        "kind": "function",
        "title": "函数 %s" % analyzer.qualname,
        "symbol": analyzer.symbol,
        "path": analyzer.path,
        "anchor": anchor,
        "provenance": {"source": "static-ast", "rule": "playwright_async_function"},
        "certainty": "definite",
        "uncertainty": [],
        "why": "异步函数定义节点；包含的异步浏览器动作仅表示定义中存在已 await 的静态调用模式与异步 API 的源码顺序，不代表实际执行轨迹/调度完成顺序、函数被调用或已执行。",
        "name": analyzer.fn.name,
        "qualname": analyzer.qualname,
        "className": None,
        "signature": _safe_signature(analyzer.fn),
        "isSpider": False,
        "isAsync": True,
        "roles": ["function"],
    }


def _async_operation_why(kind):
    if kind == "browser_navigation":
        return "静态识别的已证实异步 Page.goto 导航调用位置；仅表示异步 API 的源码顺序，不代表实际执行轨迹/调度完成顺序，也不表示导航已执行、已完成或网络可达。"
    if kind == "dom_read":
        return "静态识别的已证实异步 Page/Locator 文本读取调用位置；仅表示异步 API 的源码顺序，不代表实际执行轨迹/调度完成顺序，也不表示读取已执行、已完成或已采集数据。"
    if kind == "browser_return":
        return "静态识别的异步函数返回已 await 的 DOM 读取值；仅表示异步 API 的源码顺序，不代表实际执行轨迹/调度完成顺序，不等同于持久化或入库，也不表示函数被调用或已执行。"
    return "静态识别的直接 yield 已 await 的 DOM 读取值；仅表示异步 API 的源码顺序，不代表实际执行轨迹/调度完成顺序，不推断入库、持久化、生成器已运行或函数被调用。"


def _async_operation_node(analyzer, event):
    kind = event["kind"]
    api = event["api"]
    node = {
        "id": event["node_id"],
        "kind": kind,
        "title": _operation_title(kind, api),
        "symbol": None,
        "path": analyzer.path,
        "anchor": event["anchor"],
        "provenance": {"source": "static-ast", "rule": "playwright_async_flow"},
        "certainty": event["certainty"],
        "uncertainty": event["uncertainty"],
        "why": _async_operation_why(kind),
        "api": api,
    }
    if kind == "browser_return":
        node["valueSource"] = "dom_read"
    if kind == "yield_item":
        node["expression"] = "<extracted_dom_value>"
        node["isRequest"] = False
        node["valueSource"] = "dom_read"
    return node


def _async_edge_id(kind, from_id, to_id, anchor):
    return "pw-edge:async:%s:%s->%s@%d:%d" % (
        kind,
        from_id,
        to_id,
        anchor["startLine"],
        anchor["startColumn"],
    )


def _async_flow_edge(from_id, to_id, kind, anchor, certainty):
    return {
        "id": _async_edge_id(kind, from_id, to_id, anchor),
        "from": from_id,
        "to": to_id,
        "kind": kind,
        "binding": "static",
        "anchor": anchor,
        "provenance": {"source": "static-ast", "rule": "playwright_async_flow"},
        "certainty": certainty,
        "why": "异步函数定义到已证实异步浏览器动作的静态关系；仅表示异步 API 的源码顺序，不代表实际执行轨迹/调度完成顺序、函数被调用或动作已执行。",
    }


def _async_source_order_edge(from_id, to_id, anchor, certainty):
    return {
        "id": _async_edge_id("source_order", from_id, to_id, anchor),
        "from": from_id,
        "to": to_id,
        "kind": "source_order",
        "binding": "static",
        "anchor": anchor,
        "provenance": {"source": "static-ast", "rule": "playwright_async_source_order"},
        "certainty": certainty,
        "why": "同一顺序语句块内的异步 API 的源码顺序，不代表实际执行轨迹/调度完成顺序，也不表示跨分支顺序、函数被调用或已经执行。",
    }


def _async_limit_diagnostic():
    return {
        "code": "pw_async_limit_actions",
        "severity": "warning",
        "message": "Playwright 异步静态扩展在同步+异步共享的 %d 个新增动作上限处触发截断，已保持原图且未写入截断结果。"
        % MAX_NEW_ACTIONS,
        "path": None,
        "anchor": None,
        "provenance": {"source": "static-ast", "rule": "playwright_async_limit_actions"},
        "certainty": "confirmed",
    }


def _limit_diagnostic():
    return {
        "code": "pw_limit_actions",
        "severity": "warning",
        "message": "Playwright 静态扩展超过 %d 个新增动作上限，已保持原图且未写入截断结果。"
        % MAX_NEW_ACTIONS,
        "path": None,
        "anchor": None,
        "provenance": {"source": "static-ast", "rule": "pw_limit_actions"},
        "certainty": "confirmed",
    }


def _diag_fingerprint(diag):
    if not isinstance(diag, dict):
        return None
    anchor = diag.get("anchor")
    sl = None
    sc = None
    ep = None
    if isinstance(anchor, dict):
        sl = anchor.get("startLine")
        sc = anchor.get("startColumn")
        ep = anchor.get("path")
    return (
        diag.get("code"),
        diag.get("severity"),
        diag.get("message"),
        diag.get("path"),
        ep,
        sl,
        sc,
    )


def _merge_and_return(graph, existing, planned_nodes, planned_edges, planned_diags):
    node_map = existing["nodes"]
    edge_map = existing["edges"]
    add_nodes = []
    add_edges = []
    for node in planned_nodes:
        node_id = node["id"]
        old = node_map.get(node_id)
        if old is not None:
            if old != node:
                return graph
        else:
            add_nodes.append(node)
    for edge in planned_edges:
        edge_id = edge["id"]
        old = edge_map.get(edge_id)
        if old is not None:
            if old != edge:
                return graph
        else:
            add_edges.append(edge)
    old_diag_prints = set()
    for diag in graph["diagnostics"]:
        fp = _diag_fingerprint(diag)
        if fp is not None:
            old_diag_prints.add(fp)
    add_diags = []
    for diag in planned_diags:
        fp = _diag_fingerprint(diag)
        if fp not in old_diag_prints:
            add_diags.append(diag)
    if not add_nodes and not add_edges and not add_diags:
        return graph
    if len(add_diags) > MAX_NEW_DIAGNOSTICS:
        return graph
    out = _deep_copy(graph)
    out["nodes"].extend(_deep_copy(add_nodes))
    out["edges"].extend(_deep_copy(add_edges))
    out["diagnostics"].extend(_deep_copy(add_diags))
    out["nodes"].sort(key=lambda item: item.get("id", "") if isinstance(item, dict) else "")
    out["edges"].sort(key=lambda item: item.get("id", "") if isinstance(item, dict) else "")
    out["diagnostics"].sort(key=_diag_sort_key)
    stats = out["stats"]
    stats["nodeCount"] = len(out["nodes"])
    stats["edgeCount"] = len(out["edges"])
    stats["diagnosticCount"] = len(out["diagnostics"])
    return out


def augment_playwright(files, graph):
    """Extend a valid schema-1 static graph with proven sync Playwright flow."""
    if not isinstance(graph, dict):
        return graph
    existing = _validate_graph(graph, None)
    if existing is None:
        return graph
    if not _has_playwright_candidate(files):
        return graph
    prepared = _prepare_inputs(files)
    if prepared is None or not _matches_prepared(graph, prepared):
        return graph
    # A project-local package or module named playwright makes the explicit
    # absolute import unprovable, so fail closed for the whole project.
    for item in prepared["files"]:
        parts = item["path"].split("/")
        for seg in parts[:-1]:
            if seg.casefold() == "playwright":
                return graph
        if parts[-1][:-3].casefold() == "playwright":
            return graph

    planned_nodes = []
    planned_edges = []
    total_actions = 0

    for mod in prepared["files"]:
        clean_aliases, module_counts, canonical_positions = _module_info(mod)
        if not clean_aliases:
            continue
        for scope, with_stmt in _script_candidates(
            mod["tree"], module_counts, clean_aliases, canonical_positions
        ):
            script = _analyze_script_block(mod, with_stmt, scope, clean_aliases)
            if script is None:
                continue
            actions = script["actions"]
            total_actions += len(actions)
            if total_actions > MAX_NEW_ACTIONS:
                return _merge_and_return(
                    graph, existing, [], [], [_limit_diagnostic()]
                )
            owner_node = _script_node(script)
            old_owner = existing["nodes"].get(script["owner_id"])
            if old_owner is not None:
                if old_owner != owner_node:
                    return graph
            else:
                planned_nodes.append(owner_node)
            for action in actions:
                planned_nodes.append(_operation_node(script["analyzer"], action))
                planned_edges.append(
                    _script_flow_edge(
                        script["owner_id"],
                        action["node_id"],
                        action["kind"],
                        action["anchor"],
                        action["certainty"],
                        script["scope"],
                        script["rule"],
                    )
                )
            for order in script["source_orders"]:
                planned_edges.append(
                    _source_order_edge(
                        order["from_id"],
                        order["to_id"],
                        order["anchor"],
                        order["certainty"],
                    )
                )
        # Duplicate top-level definitions make fn:<path>:<qualname> ambiguous.
        name_counts = {}
        for stmt in mod["tree"].body:
            if isinstance(stmt, ast.FunctionDef):
                name_counts[stmt.name] = name_counts.get(stmt.name, 0) + 1
        for stmt in mod["tree"].body:
            if not isinstance(stmt, ast.FunctionDef):
                continue
            if name_counts.get(stmt.name, 0) != 1:
                continue
            scan = _scan_function(stmt, clean_aliases)
            if not scan["valid"]:
                continue
            analyzer = _FunctionAnalyzer(
                mod,
                stmt,
                stmt.name,
                clean_aliases,
                scan["tainted"],
                scan["generator"],
            )
            actions, source_orders = analyzer.run()
            if not actions:
                continue
            total_actions += len(actions)
            if total_actions > MAX_NEW_ACTIONS:
                return _merge_and_return(
                    graph, existing, [], [], [_limit_diagnostic()]
                )
            fn_id = analyzer.fn_id
            old_fn = existing["nodes"].get(fn_id)
            if old_fn is not None:
                if old_fn.get("kind") != "function":
                    return graph
            else:
                fn_node = _function_node(analyzer)
                if fn_node is None:
                    return graph
                planned_nodes.append(fn_node)
            for action in actions:
                planned_nodes.append(_operation_node(analyzer, action))
                planned_edges.append(
                    _flow_edge(
                        fn_id,
                        action["node_id"],
                        action["kind"],
                        action["anchor"],
                        action["certainty"],
                    )
                )
            for order in source_orders:
                planned_edges.append(
                    _source_order_edge(
                        order["from_id"],
                        order["to_id"],
                        order["anchor"],
                        order["certainty"],
                    )
                )

    for mod in prepared["files"]:
        async_aliases = _module_async_info(mod)
        if not async_aliases:
            continue
        _, module_counts, _ = _module_info(mod)
        for stmt in mod["tree"].body:
            if not isinstance(stmt, ast.AsyncFunctionDef):
                continue
            if module_counts.get(stmt.name, 0) != 1:
                continue
            scan = _scan_async_function(stmt, async_aliases)
            if not scan["valid"]:
                continue
            analyzer = _AsyncFunctionAnalyzer(
                mod,
                stmt,
                stmt.name,
                async_aliases,
                scan["tainted"],
                scan["generator"],
            )
            actions, source_orders = analyzer.run()
            if not actions:
                continue
            total_actions += len(actions)
            if total_actions > MAX_NEW_ACTIONS:
                return _merge_and_return(
                    graph, existing, [], [], [_async_limit_diagnostic()]
                )
            fn_id = analyzer.fn_id
            old_fn = existing["nodes"].get(fn_id)
            if old_fn is not None:
                if old_fn.get("kind") != "function":
                    return graph
            else:
                fn_node = _async_function_node(analyzer)
                if fn_node is None:
                    return graph
                planned_nodes.append(fn_node)
            for action in actions:
                planned_nodes.append(_async_operation_node(analyzer, action))
                planned_edges.append(
                    _async_flow_edge(
                        fn_id,
                        action["node_id"],
                        action["kind"],
                        action["anchor"],
                        action["certainty"],
                    )
                )
            for order in source_orders:
                planned_edges.append(
                    _async_source_order_edge(
                        order["from_id"],
                        order["to_id"],
                        order["anchor"],
                        order["certainty"],
                    )
                )

    if not planned_nodes and not planned_edges:
        return graph
    return _merge_and_return(graph, existing, planned_nodes, planned_edges, [])


def trusted_browser_common_v1():
    """Return the narrow public helper bundle for sibling static analyzers.

    Hosts load this module explicitly and may pass either the returned dict or
    this module's own dict as `common` to drission_ir.augment_drission.
    """
    return {
        "api": "trusted_browser_common_v1",
        "_is_int": _is_int,
        "_prepare_inputs": _prepare_inputs,
        "_validate_graph": _validate_graph,
        "_matches_prepared": _matches_prepared,
        "_merge_and_return": _merge_and_return,
        "_module_scope_binding_counts": _module_scope_binding_counts,
        "_is_main_guard": _is_main_guard,
        "_module_name_rebound": _module_name_rebound,
        "_safe_signature": _safe_signature,
    }