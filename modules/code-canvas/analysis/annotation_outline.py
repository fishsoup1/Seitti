"""ANN2: minimal, auditable static annotation context for managed Python source.

Public entry point:
    build_annotation_outline(files, graph, version_id, node_ids) -> dict

The module is deliberately narrow:
- it reads only the in-memory ``files`` mapping and the host-verified static graph;
- it never opens files, imports/executes analysed code, or uses the network;
- it never copies source text, names, literals, comments, imports, URLs or
  selectors into model evidence; evidence uses a closed operation vocabulary;
- any invalid, ambiguous, duplicate, incomplete or over-budget input raises
  AnnotationOutlineError (a ValueError) with a fixed, data-free message.
"""
from __future__ import annotations

import ast
import json

SCHEMA_VERSION = 1
MODE = "static"
COLUMN_UNIT = "utf16"

MAX_FILES = 32
MAX_TOTAL_BYTES = 262144
MAX_AST_NODES = 12000
MAX_AST_DEPTH = 256
MAX_REQUESTED_NODES = 8
MAX_FACTS_PER_NODE = 16
MAX_OUTPUT_BYTES = 24 * 1024
MAX_VERSION_ID_LENGTH = 128
MAX_PATH_LENGTH = 240
MAX_PATH_SEGMENT_LENGTH = 100

# Defensive caps for the host-supplied graph (not part of the model payload).
MAX_GRAPH_NODES = 50000
MAX_GRAPH_EDGES = 200000

ALLOWED_EDGE_KINDS = frozenset(
    {
        "schedule",
        "callback",
        "errback",
        "source_order",
        "call",
        "memory_write",
        "yield_item",
        "persistence_write",
        "browser_navigation",
        "dom_read",
        "browser_return",
    }
)

# Edge relations are reported as one fact per incident graph edge.  Fact
# multiplicity carries the relation count; the direction and whether the other
# endpoint is in the same or another managed file are fixed token suffixes.
# Self-loop edges are counted once as outgoing/same-file.
ALLOWED_RELATION_OPS = frozenset(
    f"{kind}_{direction}_{file_tag}"
    for kind in ALLOWED_EDGE_KINDS
    for direction in ("in", "out")
    for file_tag in ("same_file", "cross_file")
)

_METHOD_SPECS = {
    "strip": ("str", "str_strip_call", "method_named_strip"),
    "split": ("str", "str_split_call", "method_named_split"),
    "lower": ("str", "str_lower_call", "method_named_lower"),
    "replace": ("str", "str_replace_call", "method_named_replace"),
    "get": ("dict", "dict_get_call", "method_named_get"),
    "append": ("list", "list_append_call", "method_named_append"),
    "extend": ("list", "list_extend_call", "method_named_extend"),
}

_ALLOWED_AST_OPS = frozenset(
    {
        "for",
        "while",
        "if",
        "else",
        "try",
        "except",
        "finally",
        "return",
        "yield",
        "continue",
        "break",
        "assign",
        "await",
        "with",
        "raise",
        "assert",
        "delete",
        "match",
        "comprehension",
        "formatted_string",
        "lambda",
        "nested_definition",
        "import_statement",
        "unknown",
        "unknown_call",
    }
)

ALLOWED_OPS = frozenset(
    _ALLOWED_AST_OPS
    | {spec[1] for spec in _METHOD_SPECS.values()}
    | {spec[2] for spec in _METHOD_SPECS.values()}
    | ALLOWED_RELATION_OPS
)

_ANCHOR_KEYS = frozenset(
    {"path", "startLine", "startColumn", "endLine", "endColumn", "columnUnit"}
)
_WINDOWS_RESERVED = frozenset(
    ["CON", "PRN", "AUX", "NUL"]
    + [f"COM{i}" for i in range(1, 10)]
    + [f"LPT{i}" for i in range(1, 10)]
)
_TRY_NODES = (ast.Try,) + ((ast.TryStar,) if hasattr(ast, "TryStar") else ())
_CALLISH_EDGE_KINDS = frozenset(
    {
        "call",
        "schedule",
        "memory_write",
        "persistence_write",
        "browser_navigation",
        "dom_read",
        "browser_return",
    }
)

_ERROR_MESSAGES = {
    "invalid_version": "version_id is invalid",
    "invalid_files": "files input is invalid",
    "limit_files": "file-count limit exceeded",
    "limit_bytes": "source byte limit exceeded",
    "invalid_source": "managed source could not be parsed safely",
    "limit_ast": "AST node limit exceeded",
    "limit_depth": "AST depth limit exceeded",
    "invalid_graph": "static graph schema or completeness check failed",
    "limit_graph": "graph size limit exceeded",
    "invalid_node_request": "node_ids must be a non-empty list of node IDs",
    "duplicate_node_request": "duplicate node ID in request",
    "limit_node_request": "requested-node limit exceeded",
    "invalid_node": "requested node is missing or not a function/entry owner",
    "duplicate_node": "duplicate node or owner anchor in graph",
    "invalid_anchor": "graph anchor is missing or invalid",
    "duplicate_edge": "duplicate edge ID in graph",
    "invalid_edge": "graph edge is invalid or outside the allowlist",
    "owner_not_found": "graph owner anchor did not match an exact AST function block",
    "owner_not_unique": "graph owner anchor did not match a unique AST function block",
    "limit_output": "output budget cannot hold the minimal host-binding envelope",
}


class AnnotationOutlineError(ValueError):
    """Fail-closed rejection with a fixed, data-free error code and message."""

    def __init__(self, code: str) -> None:
        self.code = code
        message = _ERROR_MESSAGES.get(code, "rejected")
        super().__init__(f"annotation_outline rejected: {code}: {message}")


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _split_lines(text: str) -> list[str]:
    return text.replace("\r\n", "\n").replace("\r", "\n").split("\n")


def _utf16_len(text: str) -> int:
    return sum(2 if ord(ch) > 0xFFFF else 1 for ch in text)


def _utf16_col_from_bytes(line: str, byte_col: int) -> int:
    if not _is_int(byte_col) or byte_col < 0:
        raise AnnotationOutlineError("invalid_anchor")
    if byte_col == 0:
        return 0
    raw = line.encode("utf-8")
    if byte_col > len(raw):
        raise AnnotationOutlineError("invalid_anchor")
    try:
        prefix = raw[:byte_col].decode("utf-8")
    except UnicodeDecodeError as exc:
        raise AnnotationOutlineError("invalid_anchor") from exc
    return _utf16_len(prefix)


def _node_anchor(path: str, lines: list[str], node: ast.AST) -> dict:
    start_line = getattr(node, "lineno", None)
    end_line = getattr(node, "end_lineno", None)
    start_byte = getattr(node, "col_offset", None)
    end_byte = getattr(node, "end_col_offset", None)
    if not (_is_int(start_line) and _is_int(end_line)
            and _is_int(start_byte) and _is_int(end_byte)):
        raise AnnotationOutlineError("invalid_anchor")
    if not (1 <= start_line <= end_line <= len(lines)):
        raise AnnotationOutlineError("invalid_anchor")
    start_col = _utf16_col_from_bytes(lines[start_line - 1], start_byte)
    end_col = _utf16_col_from_bytes(lines[end_line - 1], end_byte)
    if start_line == end_line and end_col < start_col:
        raise AnnotationOutlineError("invalid_anchor")
    return {
        "path": path,
        "startLine": start_line,
        "startColumn": start_col,
        "endLine": end_line,
        "endColumn": end_col,
        "columnUnit": COLUMN_UNIT,
    }


def _validate_anchor(anchor: object, lines_by_path: dict[str, list[str]],
                     expected_path: str | None = None) -> dict:
    if not isinstance(anchor, dict) or set(anchor.keys()) != _ANCHOR_KEYS:
        raise AnnotationOutlineError("invalid_anchor")
    path = anchor.get("path")
    if not isinstance(path, str) or path not in lines_by_path:
        raise AnnotationOutlineError("invalid_anchor")
    if expected_path is not None and path != expected_path:
        raise AnnotationOutlineError("invalid_anchor")
    if anchor.get("columnUnit") != COLUMN_UNIT:
        raise AnnotationOutlineError("invalid_anchor")
    start_line = anchor.get("startLine")
    start_col = anchor.get("startColumn")
    end_line = anchor.get("endLine")
    end_col = anchor.get("endColumn")
    if not all(_is_int(v) for v in (start_line, start_col, end_line, end_col)):
        raise AnnotationOutlineError("invalid_anchor")
    lines = lines_by_path[path]
    if not (1 <= start_line <= end_line <= len(lines)):
        raise AnnotationOutlineError("invalid_anchor")
    if start_col < 0 or end_col < 0:
        raise AnnotationOutlineError("invalid_anchor")
    if start_col > _utf16_len(lines[start_line - 1]):
        raise AnnotationOutlineError("invalid_anchor")
    if end_col > _utf16_len(lines[end_line - 1]):
        raise AnnotationOutlineError("invalid_anchor")
    if start_line == end_line and end_col < start_col:
        raise AnnotationOutlineError("invalid_anchor")
    return {
        "path": path,
        "startLine": start_line,
        "startColumn": start_col,
        "endLine": end_line,
        "endColumn": end_col,
        "columnUnit": COLUMN_UNIT,
    }


def _validate_version_id(version_id: object) -> str:
    if not isinstance(version_id, str):
        raise AnnotationOutlineError("invalid_version")
    if not version_id or not version_id.strip():
        raise AnnotationOutlineError("invalid_version")
    if len(version_id) > MAX_VERSION_ID_LENGTH:
        raise AnnotationOutlineError("invalid_version")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in version_id):
        raise AnnotationOutlineError("invalid_version")
    try:
        version_id.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise AnnotationOutlineError("invalid_version") from exc
    return version_id


def _path_is_valid(path: object) -> bool:
    if not isinstance(path, str) or not path:
        return False
    if len(path) > MAX_PATH_LENGTH:
        return False
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in path):
        return False
    if "\ufeff" in path:
        return False
    try:
        path.encode("utf-8")
    except UnicodeEncodeError:
        return False
    if "://" in path or "\\" in path or ":" in path:
        return False
    if path.startswith("/") or path.startswith("~") or path.endswith("/"):
        return False
    parts = path.split("/")
    for segment in parts:
        if not segment or segment in (".", ".."):
            return False
        if segment.endswith(".") or segment.endswith(" ") or segment.startswith(" "):
            return False
        if len(segment) > MAX_PATH_SEGMENT_LENGTH:
            return False
        if segment.split(".")[0].upper() in _WINDOWS_RESERVED:
            return False
    if not path.endswith(".py"):
        return False
    if path == "__init__.py":
        return False
    return True


def _module_key(path: str) -> str:
    if path.endswith("/__init__.py"):
        return path[: -len("/__init__.py")].replace("/", ".")
    return path[:-3].replace("/", ".")


def _validate_node_ids(node_ids: object) -> list[str]:
    if not isinstance(node_ids, (list, tuple)):
        raise AnnotationOutlineError("invalid_node_request")
    if len(node_ids) == 0:
        raise AnnotationOutlineError("invalid_node_request")
    if len(node_ids) > MAX_REQUESTED_NODES:
        raise AnnotationOutlineError("limit_node_request")
    result: list[str] = []
    seen: set[str] = set()
    for node_id in node_ids:
        if not isinstance(node_id, str) or not node_id:
            raise AnnotationOutlineError("invalid_node_request")
        if node_id in seen:
            raise AnnotationOutlineError("duplicate_node_request")
        seen.add(node_id)
        result.append(node_id)
    return result


def _prepare_files(files: object) -> tuple[dict[str, ast.Module], dict[str, list[str]]]:
    if not isinstance(files, dict) or len(files) == 0:
        raise AnnotationOutlineError("invalid_files")
    if len(files) > MAX_FILES:
        raise AnnotationOutlineError("limit_files")
    if any(not isinstance(path, str) for path in files.keys()):
        raise AnnotationOutlineError("invalid_files")
    paths = sorted(files.keys())
    seen_folded: set[str] = set()
    seen_modules: set[str] = set()
    for path in paths:
        if not _path_is_valid(path):
            raise AnnotationOutlineError("invalid_files")
        folded = path.casefold()
        if folded in seen_folded:
            raise AnnotationOutlineError("invalid_files")
        seen_folded.add(folded)
        module = _module_key(path).casefold()
        if module in seen_modules:
            raise AnnotationOutlineError("invalid_files")
        seen_modules.add(module)

    trees: dict[str, ast.Module] = {}
    lines_by_path: dict[str, list[str]] = {}
    total_bytes = 0
    total_ast = 0
    for path in paths:
        text = files[path]
        if not isinstance(text, str):
            raise AnnotationOutlineError("invalid_files")
        if "\x00" in text or text.startswith("\ufeff"):
            raise AnnotationOutlineError("invalid_source")
        try:
            raw = text.encode("utf-8")
        except UnicodeEncodeError as exc:
            raise AnnotationOutlineError("invalid_source") from exc
        total_bytes += len(raw)
        if total_bytes > MAX_TOTAL_BYTES:
            raise AnnotationOutlineError("limit_bytes")
        lines_by_path[path] = _split_lines(text)
        try:
            tree = ast.parse(text, filename="<managed>", mode="exec")
        except (SyntaxError, ValueError, RecursionError, MemoryError, OverflowError) as exc:
            raise AnnotationOutlineError("invalid_source") from exc
        if not isinstance(tree, ast.Module):
            raise AnnotationOutlineError("invalid_source")
        # Count and depth-check without recursion so hostile shapes fail closed
        # instead of overflowing the interpreter stack.
        stack: list[tuple[ast.AST, int]] = [(tree, 1)]
        while stack:
            node, depth = stack.pop()
            total_ast += 1
            if total_ast > MAX_AST_NODES:
                raise AnnotationOutlineError("limit_ast")
            if depth > MAX_AST_DEPTH:
                raise AnnotationOutlineError("limit_depth")
            for child in ast.iter_child_nodes(node):
                stack.append((child, depth + 1))
        trees[path] = tree
    return trees, lines_by_path


def _validate_graph(graph: object, version_id: str,
                    lines_by_path: dict[str, list[str]]
                    ) -> tuple[dict[str, dict], dict[str, list[dict]]]:
    if not isinstance(graph, dict):
        raise AnnotationOutlineError("invalid_graph")
    if not _is_int(graph.get("schemaVersion")) or graph.get("schemaVersion") != SCHEMA_VERSION:
        raise AnnotationOutlineError("invalid_graph")
    if graph.get("versionId") != version_id:
        raise AnnotationOutlineError("invalid_graph")
    if graph.get("mode") != MODE or graph.get("status") != "complete":
        raise AnnotationOutlineError("invalid_graph")
    if graph.get("ok") is not True:
        raise AnnotationOutlineError("invalid_graph")
    if "columnUnit" in graph and graph.get("columnUnit") != COLUMN_UNIT:
        raise AnnotationOutlineError("invalid_graph")
    if "lineBase" in graph and (not _is_int(graph.get("lineBase")) or graph.get("lineBase") != 1):
        raise AnnotationOutlineError("invalid_graph")
    if "columnBase" in graph and (not _is_int(graph.get("columnBase")) or graph.get("columnBase") != 0):
        raise AnnotationOutlineError("invalid_graph")

    nodes = graph.get("nodes")
    edges = graph.get("edges")
    if not isinstance(nodes, list) or not isinstance(edges, list):
        raise AnnotationOutlineError("invalid_graph")
    if len(nodes) > MAX_GRAPH_NODES or len(edges) > MAX_GRAPH_EDGES:
        raise AnnotationOutlineError("limit_graph")

    nodes_by_id: dict[str, dict] = {}
    owner_anchors: set[tuple] = set()
    for node in nodes:
        if not isinstance(node, dict):
            raise AnnotationOutlineError("invalid_graph")
        node_id = node.get("id")
        kind = node.get("kind")
        path = node.get("path")
        if not isinstance(node_id, str) or not node_id:
            raise AnnotationOutlineError("invalid_graph")
        if not isinstance(kind, str) or not kind:
            raise AnnotationOutlineError("invalid_graph")
        if not isinstance(path, str) or path not in lines_by_path:
            raise AnnotationOutlineError("invalid_graph")
        if node_id in nodes_by_id:
            raise AnnotationOutlineError("duplicate_node")
        anchor = _validate_anchor(node.get("anchor"), lines_by_path, expected_path=path)
        if kind in ("function", "entry"):
            owner_key = (
                path,
                anchor["startLine"],
                anchor["startColumn"],
                anchor["endLine"],
                anchor["endColumn"],
                anchor["columnUnit"],
            )
            if owner_key in owner_anchors:
                raise AnnotationOutlineError("duplicate_node")
            owner_anchors.add(owner_key)
        nodes_by_id[node_id] = {
            "id": node_id,
            "kind": kind,
            "path": path,
            "anchor": anchor,
        }

    edge_ids: set[str] = set()
    incident: dict[str, list[dict]] = {}
    for edge in edges:
        if not isinstance(edge, dict):
            raise AnnotationOutlineError("invalid_edge")
        edge_id = edge.get("id")
        kind = edge.get("kind")
        src = edge.get("from")
        dst = edge.get("to")
        if not isinstance(edge_id, str) or not edge_id:
            raise AnnotationOutlineError("invalid_edge")
        if edge_id in edge_ids:
            raise AnnotationOutlineError("duplicate_edge")
        edge_ids.add(edge_id)
        if not isinstance(kind, str) or kind not in ALLOWED_EDGE_KINDS:
            raise AnnotationOutlineError("invalid_edge")
        if not isinstance(src, str) or not isinstance(dst, str):
            raise AnnotationOutlineError("invalid_edge")
        if src not in nodes_by_id or dst not in nodes_by_id:
            raise AnnotationOutlineError("invalid_edge")
        anchor = _validate_anchor(edge.get("anchor"), lines_by_path)
        binding = edge.get("binding", "static")
        if not isinstance(binding, str) or binding not in ("static", "unbound"):
            raise AnnotationOutlineError("invalid_edge")
        certainty = edge.get("certainty")
        if certainty is not None and not isinstance(certainty, str):
            raise AnnotationOutlineError("invalid_edge")
        proven = binding == "static" and certainty != "unknown"
        info = {
            "id": edge_id,
            "kind": kind,
            "from": src,
            "to": dst,
            "anchor": anchor,
        }
        if not proven:
            # Unbound/unknown graph edges remain schema-validated but must not
            # be presented as a proven static relation to the model.
            continue
        if src == dst:
            incident.setdefault(src, []).append(info)
        else:
            incident.setdefault(src, []).append(info)
            incident.setdefault(dst, []).append(info)
    return nodes_by_id, incident


def _collect_owner_functions(tree: ast.Module, path: str,
                             lines: list[str]) -> dict[tuple[int, int, int, int], list[ast.AST]]:
    """Collect non-nested function defs (module/class scope, incl. conditional)."""
    owners: dict[tuple[int, int, int, int], list[ast.AST]] = {}
    stack: list[ast.AST] = [tree]
    while stack:
        node = stack.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            anchor = _node_anchor(path, lines, node)
            key = (
                anchor["startLine"],
                anchor["startColumn"],
                anchor["endLine"],
                anchor["endColumn"],
            )
            owners.setdefault(key, []).append(node)
            # Nested definitions are never legal graph owners; skip the body.
            continue
        if isinstance(node, ast.Lambda):
            continue
        children = list(ast.iter_child_nodes(node))
        for child in reversed(children):
            stack.append(child)
    return owners


def _proven_receiver_kind(expr: ast.expr) -> str | None:
    """Only syntactically unambiguous ordinary receivers qualify."""
    if isinstance(expr, ast.Constant):
        if isinstance(expr.value, str):
            return "str"
        return None
    if isinstance(expr, ast.JoinedStr):
        return "str"
    if isinstance(expr, (ast.List, ast.ListComp)):
        return "list"
    if isinstance(expr, (ast.Dict, ast.DictComp)):
        return "dict"
    return None


def _classify_call(node: ast.Call, call_anchors: set[tuple[int, int]],
                   line: int, lines: list[str]) -> str | None:
    func = node.func
    if isinstance(func, ast.Attribute) and isinstance(func.attr, str):
        spec = _METHOD_SPECS.get(func.attr)
        if spec is not None:
            expected_kind, proven_op, named_op = spec
            if _proven_receiver_kind(func.value) == expected_kind:
                return proven_op
            return named_op
    start_byte = getattr(node, "col_offset", None)
    if _is_int(start_byte) and _is_int(line) and 1 <= line <= len(lines):
        call_col = _utf16_col_from_bytes(lines[line - 1], start_byte)
        if (line, call_col) in call_anchors:
            return None
    return "unknown_call"


def _owner_ast_facts(owner: ast.AST, lines: list[str],
                     call_anchors: set[tuple[int, int]]) -> list[tuple[int, int, int, str]]:
    candidates: list[tuple[int, int, int, str]] = []
    seq = 0

    def emit(op: str, line: object) -> None:
        nonlocal seq
        if op not in ALLOWED_OPS:
            raise AnnotationOutlineError("invalid_graph")
        if not _is_int(line) or not (1 <= line <= len(lines)):
            raise AnnotationOutlineError("invalid_anchor")
        candidates.append((line, 0, seq, op))
        seq += 1

    def push_stmts(stack: list[tuple], stmts: list[ast.stmt], depth: int) -> None:
        for stmt in reversed(stmts):
            stack.append(("stmt", stmt, depth))

    def push_expr(stack: list[tuple], expr: ast.expr | None, depth: int) -> None:
        if expr is not None:
            stack.append(("expr", expr, depth))

    stack: list[tuple] = []
    push_stmts(stack, list(getattr(owner, "body", [])), 1)

    while stack:
        action = stack.pop()
        kind = action[0]
        if kind == "emit":
            _, op, line, depth = action
            if depth > MAX_AST_DEPTH:
                raise AnnotationOutlineError("limit_depth")
            emit(op, line)
            continue

        node = action[1]
        depth = action[2]
        if depth > MAX_AST_DEPTH:
            raise AnnotationOutlineError("limit_depth")
        lineno = getattr(node, "lineno", None)

        if kind == "case":
            case = node
            push_stmts(stack, list(case.body), depth + 1)
            if case.guard is not None:
                push_expr(stack, case.guard, depth + 1)
            continue

        if kind == "handler":
            emit("except", getattr(node, "lineno", None))
            push_stmts(stack, list(node.body), depth + 1)
            continue

        if kind == "stmt":
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                emit("nested_definition", lineno)
                continue
            if isinstance(node, ast.Expr):
                push_expr(stack, node.value, depth + 1)
                continue
            if isinstance(node, ast.Return):
                emit("return", lineno)
                push_expr(stack, node.value, depth + 1)
                continue
            if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                emit("assign", lineno)
                push_expr(stack, node.value, depth + 1)
                if isinstance(node, ast.Assign):
                    for target in reversed(node.targets):
                        push_expr(stack, target, depth + 1)
                else:
                    push_expr(stack, node.target, depth + 1)
                continue
            if isinstance(node, ast.Delete):
                emit("delete", lineno)
                for target in reversed(node.targets):
                    push_expr(stack, target, depth + 1)
                continue
            if isinstance(node, (ast.For, ast.AsyncFor)):
                emit("for", lineno)
                if node.orelse:
                    push_stmts(stack, node.orelse, depth + 1)
                    stack.append(("emit", "else", node.orelse[0].lineno, depth + 1))
                push_stmts(stack, node.body, depth + 1)
                push_expr(stack, node.target, depth + 1)
                push_expr(stack, node.iter, depth + 1)
                continue
            if isinstance(node, ast.While):
                emit("while", lineno)
                if node.orelse:
                    push_stmts(stack, node.orelse, depth + 1)
                    stack.append(("emit", "else", node.orelse[0].lineno, depth + 1))
                push_stmts(stack, node.body, depth + 1)
                push_expr(stack, node.test, depth + 1)
                continue
            if isinstance(node, ast.If):
                emit("if", lineno)
                if node.orelse:
                    if len(node.orelse) == 1 and isinstance(node.orelse[0], ast.If):
                        stack.append(("stmt", node.orelse[0], depth + 1))
                    else:
                        push_stmts(stack, node.orelse, depth + 1)
                        stack.append(("emit", "else", node.orelse[0].lineno, depth + 1))
                push_stmts(stack, node.body, depth + 1)
                push_expr(stack, node.test, depth + 1)
                continue
            if isinstance(node, _TRY_NODES):
                emit("try", lineno)
                if node.finalbody:
                    push_stmts(stack, node.finalbody, depth + 1)
                    stack.append(("emit", "finally", node.finalbody[0].lineno, depth + 1))
                if node.orelse:
                    push_stmts(stack, node.orelse, depth + 1)
                    stack.append(("emit", "else", node.orelse[0].lineno, depth + 1))
                for handler in reversed(node.handlers):
                    stack.append(("handler", handler, depth + 1))
                push_stmts(stack, node.body, depth + 1)
                continue
            if isinstance(node, ast.ExceptHandler):
                emit("except", getattr(node, "lineno", lineno))
                push_stmts(stack, node.body, depth + 1)
                continue
            if isinstance(node, (ast.With, ast.AsyncWith)):
                emit("with", lineno)
                push_stmts(stack, node.body, depth + 1)
                for item in reversed(node.items):
                    if item.optional_vars is not None:
                        push_expr(stack, item.optional_vars, depth + 1)
                    push_expr(stack, item.context_expr, depth + 1)
                continue
            if isinstance(node, ast.Raise):
                emit("raise", lineno)
                push_expr(stack, node.cause, depth + 1)
                push_expr(stack, node.exc, depth + 1)
                continue
            if isinstance(node, ast.Assert):
                emit("assert", lineno)
                push_expr(stack, node.msg, depth + 1)
                push_expr(stack, node.test, depth + 1)
                continue
            if isinstance(node, ast.Continue):
                emit("continue", lineno)
                continue
            if isinstance(node, ast.Break):
                emit("break", lineno)
                continue
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                emit("import_statement", lineno)
                continue
            if isinstance(node, (ast.Global, ast.Nonlocal, ast.Pass)):
                continue
            if hasattr(ast, "Match") and isinstance(node, ast.Match):
                emit("match", lineno)
                for case in reversed(node.cases):
                    stack.append(("case", case, depth + 1))
                continue
            if hasattr(ast, "TypeAlias") and isinstance(node, getattr(ast, "TypeAlias")):
                continue
            emit("unknown", lineno)
            continue

        # Expression actions.
        if isinstance(node, ast.Call):
            op = _classify_call(node, call_anchors, lineno, lines)
            if op is not None:
                emit(op, lineno)
            for kw in reversed(node.keywords):
                push_expr(stack, kw.value, depth + 1)
            for arg in reversed(node.args):
                push_expr(stack, arg, depth + 1)
            if not isinstance(node.func, ast.Name):
                push_expr(stack, node.func, depth + 1)
            continue
        if isinstance(node, ast.Await):
            emit("await", lineno)
            push_expr(stack, node.value, depth + 1)
            continue
        if isinstance(node, (ast.Yield, ast.YieldFrom)):
            emit("yield", lineno)
            push_expr(stack, node.value, depth + 1)
            continue
        if isinstance(node, ast.Lambda):
            emit("lambda", lineno)
            continue
        if isinstance(node, ast.JoinedStr):
            emit("formatted_string", lineno)
            for part in reversed(node.values):
                if isinstance(part, ast.FormattedValue):
                    push_expr(stack, part, depth + 1)
            continue
        if isinstance(node, ast.FormattedValue):
            push_expr(stack, node.value, depth + 1)
            continue
        if isinstance(node, ast.NamedExpr):
            emit("assign", lineno)
            push_expr(stack, node.value, depth + 1)
            continue
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.GeneratorExp,
                             ast.DictComp)):
            emit("comprehension", lineno)
            if isinstance(node, ast.DictComp):
                push_expr(stack, node.value, depth + 1)
                push_expr(stack, node.key, depth + 1)
            else:
                push_expr(stack, node.elt, depth + 1)
            for generator in reversed(node.generators):
                for cond in reversed(generator.ifs):
                    push_expr(stack, cond, depth + 1)
                push_expr(stack, generator.iter, depth + 1)
            continue
        if isinstance(node, ast.Constant):
            continue
        if isinstance(node, ast.Name):
            continue
        # Remaining expression forms are traversed structurally only; no raw
        # identifiers, literals, context or operator names become facts.
        children = [child for child in ast.iter_child_nodes(node)
                    if isinstance(child, ast.expr)]
        for child in reversed(children):
            push_expr(stack, child, depth + 1)

    return candidates


def _relation_facts(owner_id: str, owner_path: str,
                    incident_edges: list[dict], nodes_by_id: dict[str, dict]
                    ) -> list[tuple[int, int, tuple, str]]:
    candidates: list[tuple[int, int, tuple, str]] = []
    for edge in incident_edges:
        if edge["from"] == owner_id:
            direction = "out"
            other_id = edge["to"]
        else:
            direction = "in"
            other_id = edge["from"]
        other = nodes_by_id.get(other_id)
        if other is None:
            raise AnnotationOutlineError("invalid_edge")
        file_tag = "same_file" if other["path"] == owner_path else "cross_file"
        op = f"{edge['kind']}_{direction}_{file_tag}"
        if op not in ALLOWED_RELATION_OPS:
            raise AnnotationOutlineError("invalid_edge")
        line = edge["anchor"]["startLine"]
        candidates.append((line, 1, (op, edge["id"]), op))
    return candidates


def _call_anchors(incident_edges: list[dict], owner_path: str) -> set[tuple[int, int]]:
    anchors: set[tuple[int, int]] = set()
    for edge in incident_edges:
        anchor = edge["anchor"]
        if edge["kind"] in _CALLISH_EDGE_KINDS and anchor["path"] == owner_path:
            anchors.add((anchor["startLine"], anchor["startColumn"]))
    return anchors


def _output_size_bytes(payload: dict) -> int:
    # Default json.dumps keeps ASCII escaping and readable separators; taking
    # this as the budget measurement is conservative for compact UTF-8 sends.
    return len(json.dumps(payload, ensure_ascii=True).encode("utf-8"))


def build_annotation_outline(files: dict, graph: dict, version_id: str,
                             node_ids: list) -> dict:
    """Build a bounded, source-free evidence outline for requested owners.

    Inputs are treated as immutable.  Invalid or ambiguous inputs raise
    AnnotationOutlineError (a ValueError subclass) before any partial result is
    returned.  The returned ``nodeId`` and ``anchor`` are strictly host-binding
    fields; only ``modelEvidence`` (and ``omittedCount`` by host wrapper) may
    be placed in a model prompt.
    """
    valid_version = _validate_version_id(version_id)
    requested_ids = _validate_node_ids(node_ids)
    trees, lines_by_path = _prepare_files(files)
    nodes_by_id, incident = _validate_graph(graph, valid_version, lines_by_path)

    owner_cache: dict[str, dict[tuple[int, int, int, int], list[ast.AST]]] = {}
    items: list[dict] = []

    for ordinal, node_id in enumerate(requested_ids, start=1):
        node = nodes_by_id.get(node_id)
        if node is None or node["kind"] not in ("function", "entry"):
            raise AnnotationOutlineError("invalid_node")
        path = node["path"]
        if path not in owner_cache:
            owner_cache[path] = _collect_owner_functions(
                trees[path], path, lines_by_path[path]
            )
        anchor = node["anchor"]
        lookup = (
            anchor["startLine"],
            anchor["startColumn"],
            anchor["endLine"],
            anchor["endColumn"],
        )
        matches = owner_cache[path].get(lookup, [])
        if len(matches) == 0:
            raise AnnotationOutlineError("owner_not_found")
        if len(matches) != 1:
            raise AnnotationOutlineError("owner_not_unique")
        owner = matches[0]

        edges_for_owner = incident.get(node_id, [])
        call_anchors = _call_anchors(edges_for_owner, path)
        ast_facts = _owner_ast_facts(
            owner, lines_by_path[path], call_anchors
        )
        rel_facts = _relation_facts(
            node_id, path, edges_for_owner, nodes_by_id
        )
        candidates = sorted(ast_facts + rel_facts, key=lambda item: (item[0], item[1], item[2]))
        omitted = max(0, len(candidates) - MAX_FACTS_PER_NODE)
        kept = candidates[:MAX_FACTS_PER_NODE]
        facts = [
            {"id": f"e{index}", "line": line, "op": op}
            for index, (line, _tag, _tie, op) in enumerate(kept, start=1)
        ]
        items.append(
            {
                "nodeId": node_id,
                "anchor": {
                    "path": anchor["path"],
                    "startLine": anchor["startLine"],
                    "startColumn": anchor["startColumn"],
                    "endLine": anchor["endLine"],
                    "endColumn": anchor["endColumn"],
                    "columnUnit": anchor["columnUnit"],
                },
                "modelEvidence": {
                    "ordinal": ordinal,
                    "facts": facts,
                },
                "omittedCount": omitted,
            }
        )

    result = {
        "schemaVersion": SCHEMA_VERSION,
        "versionId": valid_version,
        "items": items,
    }

    # Deterministic output-budget enforcement: drop tail facts from later items
    # first, keeping host bindings and earlier evidence stable; every dropped
    # fact is counted in omittedCount.  If even the empty envelope is too large,
    # fail closed rather than drop or alter a host-binding field.
    while _output_size_bytes(result) > MAX_OUTPUT_BYTES:
        dropped = False
        for item in reversed(result["items"]):
            facts = item["modelEvidence"]["facts"]
            if facts:
                facts.pop()
                item["omittedCount"] += 1
                dropped = True
                break
        if not dropped:
            raise AnnotationOutlineError("limit_output")

    return result


__all__ = [
    "AnnotationOutlineError",
    "ALLOWED_EDGE_KINDS",
    "ALLOWED_OPS",
    "ALLOWED_RELATION_OPS",
    "build_annotation_outline",
]