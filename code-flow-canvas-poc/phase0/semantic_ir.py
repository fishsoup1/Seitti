"""OpenSilk P0: static crawler code semantic IR (Python standard library only).

Public entry point: analyze(files: dict[str, str], version_id: str) -> dict

The analyzer is pure static reading: it never imports, compiles, executes or
opens any analysed source, never touches the network, and never reads disk.
See contract.md for the exact schema, column units, limits and limitations.
"""
from __future__ import annotations

import ast
import builtins
import re
import sys
from dataclasses import dataclass, field
from typing import Any, Optional

SCHEMA_VERSION = 1
MODE = "static"
COLUMN_UNIT = "utf16"
LINE_BASE = 1
COLUMN_BASE = 0

MAX_FILES = 32
MAX_TOTAL_BYTES = 262144
MAX_AST_NODES = 12000
MAX_PATH_LENGTH = 240
MAX_VERSION_ID_LENGTH = 128
MAX_EXPR_TEXT = 160

BUILTIN_NAMES = frozenset(dir(builtins))
STDLIB_NAMES = frozenset(getattr(sys, "stdlib_module_names", ()))

_LINE_SPLIT_RE = re.compile(r"\r\n|\r|\n")
_PATH_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_WINDOWS_RESERVED = frozenset(
    ["CON", "PRN", "AUX", "NUL"]
    + [f"COM{i}" for i in range(1, 10)]
    + [f"LPT{i}" for i in range(1, 10)]
)

_CONTAINER_CTORS = {
    "builtins.list": "list",
    "builtins.dict": "dict",
    "builtins.set": "set",
    "builtins.deque": "deque",
    "builtins.defaultdict": "defaultdict",
    "builtins.Counter": "counter",
    "collections.deque": "deque",
    "collections.defaultdict": "defaultdict",
    "collections.Counter": "counter",
}
_PATH_CTORS = frozenset({"pathlib.Path", "pathlib.PurePath", "pathlib.PosixPath", "pathlib.WindowsPath"})
_MUTATORS = frozenset({"append", "extend", "insert", "add", "update", "appendleft", "extendleft"})
_WRITE_SQL = ("INSERT", "REPLACE", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER")
_KNOWN_SPIDER_EXTERNAL_METHODS = frozenset(
    {"log", "start", "start_requests", "parse", "update_settings", "from_crawler", "close"}
)
_SPIDER_ENTRY_METHODS = ("parse", "start_requests", "start")

_NEXT_TOKENS = (
    "next",
    "pagination",
    "paginator",
    "pager",
    "load_more",
    "loadmore",
    "load-more",
    "下一页",
    "下页",
    "后页",
    "page_num",
    "pagenum",
    "page_index",
    "pageindex",
    "pageno",
)
_NEXT_MORE_RE = re.compile(r"(?<![a-z])more(?![a-z])")


# ---------------------------------------------------------------------------
# Small utilities
# ---------------------------------------------------------------------------

def _split_lines(text: str) -> list[str]:
    return _LINE_SPLIT_RE.split(text)


def _utf16_len(text: str) -> int:
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def _utf16_col_from_bytes(line_text: str, byte_col: int) -> int:
    """ast col_offset is a UTF-8 byte offset; convert to UTF-16 code units."""
    if byte_col is None or byte_col <= 0:
        return 0
    raw = line_text.encode("utf-8")
    if byte_col >= len(raw):
        return _utf16_len(line_text)
    try:
        prefix = raw[:byte_col].decode("utf-8")
    except UnicodeDecodeError:
        prefix = raw[:byte_col].decode("utf-8", "ignore")
    return _utf16_len(prefix)


def _utf16_col_from_char_index(line_text: str, char_index: int) -> int:
    if char_index <= 0:
        return 0
    if char_index >= len(line_text):
        return _utf16_len(line_text)
    return _utf16_len(line_text[:char_index])


def _clip(text: str, limit: int = MAX_EXPR_TEXT) -> str:
    text = " ".join(str(text).split())
    if len(text) <= limit:
        return text
    return text[: limit - 1] + "…"


def _unparse(node: Optional[ast.AST], limit: int = MAX_EXPR_TEXT) -> str:
    if node is None:
        return ""
    try:
        text = ast.unparse(node)
    except Exception:
        text = node.__class__.__name__
    return _clip(text, limit)


def _anchor(path: str, lines: list[str], node: ast.AST) -> dict:
    start_line = int(getattr(node, "lineno", None) or 1)
    end_line = int(getattr(node, "end_lineno", None) or start_line)
    start_byte = getattr(node, "col_offset", None)
    end_byte = getattr(node, "end_col_offset", None)
    if start_byte is None:
        start_byte = 0
    if end_byte is None:
        end_byte = start_byte
    start_text = lines[start_line - 1] if 1 <= start_line <= len(lines) else ""
    end_text = lines[end_line - 1] if 1 <= end_line <= len(lines) else ""
    return {
        "path": path,
        "startLine": start_line,
        "startColumn": _utf16_col_from_bytes(start_text, start_byte),
        "endLine": end_line,
        "endColumn": _utf16_col_from_bytes(end_text, end_byte),
        "columnUnit": COLUMN_UNIT,
    }


def _char_index_anchor(path: str, text: str, start_index: int, end_index: Optional[int] = None) -> dict:
    """Anchor from character indices (used for unicode / syntax diagnostics)."""
    start_index = max(0, min(start_index, len(text)))
    if end_index is None:
        end_index = start_index
    end_index = max(start_index, min(end_index, len(text)))
    prefix = text[:start_index]
    start_line = prefix.count("\n") + 1
    line_start = prefix.rfind("\n") + 1
    start_col = _utf16_len(text[line_start:start_index])

    prefix2 = text[:end_index]
    end_line = prefix2.count("\n") + 1
    line_start2 = prefix2.rfind("\n") + 1
    end_col = _utf16_len(text[line_start2:end_index])
    return {
        "path": path,
        "startLine": start_line,
        "startColumn": start_col,
        "endLine": end_line,
        "endColumn": end_col,
        "columnUnit": COLUMN_UNIT,
    }


def _syntax_anchor(path: str, text: str, err: SyntaxError) -> dict:
    lines = _split_lines(text)
    start_line = int(getattr(err, "lineno", None) or 1)
    end_line = int(getattr(err, "end_lineno", None) or start_line)
    if start_line < 1:
        start_line = 1
    if end_line < start_line:
        end_line = start_line
    offset = getattr(err, "offset", None)
    end_offset = getattr(err, "end_offset", None)
    start_text = lines[start_line - 1] if 1 <= start_line <= len(lines) else ""
    end_text = lines[end_line - 1] if 1 <= end_line <= len(lines) else ""
    start_col = _utf16_col_from_char_index(start_text, max(0, int(offset) - 1)) if offset else 0
    if end_offset:
        end_col = _utf16_col_from_char_index(end_text, max(0, int(end_offset) - 1))
    else:
        end_col = start_col
    if end_line == start_line and end_col < start_col:
        end_col = start_col
    return {
        "path": path,
        "startLine": start_line,
        "startColumn": start_col,
        "endLine": end_line,
        "endColumn": end_col,
        "columnUnit": COLUMN_UNIT,
    }


def _next_evidence_in_text(text: str) -> list[str]:
    low = text.lower()
    hits: list[str] = []
    for token in _NEXT_TOKENS:
        if token in low:
            hits.append(token)
    if _NEXT_MORE_RE.search(low):
        hits.append("more")
    return hits


def _dedup(seq: list[str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for item in seq:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return out


def _is_scrapy_request_symbol(module: str, name: str) -> bool:
    return name == "Request" and module in ("scrapy", "scrapy.http", "scrapy.http.request")


def _is_scrapy_spider_symbol(module: str, name: str) -> bool:
    return name == "Spider" and module in ("scrapy", "scrapy.spiders", "scrapy.spider", "scrapy.spiders.spider")


def _is_scrapy_crawlspider_symbol(module: str, name: str) -> bool:
    return name == "CrawlSpider" and module in ("scrapy", "scrapy.spiders", "scrapy.spider", "scrapy.spiders.crawl")


def _weakest(a: str, b: str) -> str:
    order = {"definite": 0, "conditional": 1, "possible": 2, "unknown": 3}
    return a if order.get(a, 3) >= order.get(b, 3) else b


def _branch_certainty(c: str) -> str:
    return "conditional" if c == "definite" else c


def _const_truth(expr: ast.expr) -> Optional[bool]:
    if isinstance(expr, ast.Constant):
        if expr.value is Ellipsis:
            return None
        return bool(expr.value)
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.Not):
        inner = _const_truth(expr.operand)
        return None if inner is None else (not inner)
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, (ast.USub, ast.UAdd)):
        inner = expr.operand
        if isinstance(inner, ast.Constant) and isinstance(inner.value, (int, float, complex)) and not isinstance(inner.value, bool):
            return bool(-inner.value if isinstance(expr.op, ast.USub) else inner.value)
    return None


def _contains_in_own_scope(node: ast.AST, kinds: tuple[type, ...]) -> bool:
    """True when `node` itself contains `kinds`, ignoring nested scopes."""
    stack: list[ast.AST] = [node]
    while stack:
        cur = stack.pop()
        if cur is not node and isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        if isinstance(cur, kinds):
            return True
        stack.extend(ast.iter_child_nodes(cur))
    return False


def _last_own_scope_await_line(node: ast.AST) -> Optional[int]:
    """Line of the last `Await` in preorder traversal, ignoring nested scopes."""
    last: Optional[int] = None
    stack: list[ast.AST] = [node]
    while stack:
        cur = stack.pop()
        if cur is not node and isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        if isinstance(cur, ast.Await):
            last = getattr(cur, "lineno", last)
        children = list(ast.iter_child_nodes(cur))
        stack.extend(reversed(children))
    return last


# ---------------------------------------------------------------------------
# Binding / symbol model
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class ModuleRef:
    module: str


@dataclass(frozen=True)
class SymbolRef:
    module: str
    name: str


@dataclass(frozen=True)
class UnresolvedSymbol:
    module: str
    name: str


@dataclass(frozen=True)
class Ambiguous:
    reason: str


@dataclass(frozen=True)
class OtherBinding:
    reason: str


@dataclass(frozen=True)
class LocalBinding:
    reason: str


@dataclass(eq=False)
class ContainerInfo:
    kind: str
    scope: str  # module | class | instance | local | sqlite_memory
    qualified_name: str


@dataclass(eq=False)
class SourceFile:
    path: str
    text: str
    lines: list[str]
    module: str
    package: str
    is_package: bool
    tree: ast.Module
    bindings: dict[str, Any] = field(default_factory=dict)
    imports: list[dict] = field(default_factory=list)
    star_import: bool = False
    functions: list["FunctionInfo"] = field(default_factory=list)
    classes: list["ClassInfo"] = field(default_factory=list)


@dataclass(eq=False)
class FunctionInfo:
    sf: SourceFile
    node: ast.AST
    name: str
    qualname: str
    cls: Optional["ClassInfo"]
    is_async: bool
    symbol: str = ""
    params: list[str] = field(default_factory=list)
    self_name: Optional[str] = None
    is_staticmethod: bool = False
    is_classmethod: bool = False
    structural_response_param: Optional[str] = None
    static_locals: set[str] = field(default_factory=set)
    local_imports: dict[str, Any] = field(default_factory=dict)
    local_defs: set[str] = field(default_factory=set)
    global_writes: set[str] = field(default_factory=set)
    signature: str = ""

    def __post_init__(self) -> None:
        if not self.symbol:
            self.symbol = f"{self.sf.module}:{self.qualname}"


@dataclass(eq=False)
class ClassInfo:
    sf: SourceFile
    node: ast.ClassDef
    name: str
    qualname: str
    methods: dict[str, FunctionInfo] = field(default_factory=dict)
    method_order: list[str] = field(default_factory=list)
    containers: dict[str, ContainerInfo] = field(default_factory=dict)
    self_containers: dict[str, ContainerInfo] = field(default_factory=dict)
    project_bases: list["ClassInfo"] = field(default_factory=list)
    base_labels: list[str] = field(default_factory=list)
    is_spider: bool = False
    is_crawlspider: bool = False


@dataclass
class WalkState:
    rebound: set[str] = field(default_factory=set)
    next_tokens: dict[str, list[str]] = field(default_factory=dict)
    write_handles: set[str] = field(default_factory=set)
    dynamic_handles: set[str] = field(default_factory=set)
    sqlite_names: dict[str, str] = field(default_factory=dict)  # name -> "file" | "memory"
    csv_writers: set[str] = field(default_factory=set)
    path_names: set[str] = field(default_factory=set)
    local_containers: dict[str, ContainerInfo] = field(default_factory=dict)
    request_aliases: dict[str, dict] = field(default_factory=dict)

    def copy(self) -> "WalkState":
        return WalkState(
            rebound=set(self.rebound),
            next_tokens={k: list(v) for k, v in self.next_tokens.items()},
            write_handles=set(self.write_handles),
            dynamic_handles=set(self.dynamic_handles),
            sqlite_names=dict(self.sqlite_names),
            csv_writers=set(self.csv_writers),
            path_names=set(self.path_names),
            local_containers=dict(self.local_containers),
            request_aliases={k: dict(v) for k, v in self.request_aliases.items()},
        )

    @staticmethod
    def merge(prev: "WalkState", branches: list["WalkState"]) -> "WalkState":
        if not branches:
            return prev.copy()
        if len(branches) == 1:
            return branches[0].copy()
        out = WalkState()
        for b in branches:
            out.rebound |= b.rebound
        for b in branches:
            for name, toks in b.next_tokens.items():
                merged = out.next_tokens.setdefault(name, [])
                for t in toks:
                    if t not in merged:
                        merged.append(t)
        out.write_handles = set(branches[0].write_handles)
        out.dynamic_handles = set(branches[0].dynamic_handles)
        out.csv_writers = set(branches[0].csv_writers)
        out.path_names = set(branches[0].path_names)
        out.sqlite_names = dict(branches[0].sqlite_names)
        out.local_containers = dict(branches[0].local_containers)
        for b in branches[1:]:
            out.write_handles &= b.write_handles
            out.dynamic_handles &= b.dynamic_handles
            out.csv_writers &= b.csv_writers
            out.path_names &= b.path_names
            out.sqlite_names = {k: v for k, v in out.sqlite_names.items() if b.sqlite_names.get(k) == v}
            out.local_containers = {
                k: v for k, v in out.local_containers.items() if b.local_containers.get(k) is v
            }
        for b in branches:
            for name, info in b.request_aliases.items():
                out.request_aliases.setdefault(name, dict(info))
        return out


@dataclass(frozen=True)
class Ctx:
    guards: tuple[dict, ...] = ()
    certainty: str = "definite"
    extra_shadow: frozenset[str] = frozenset()
    in_try: bool = False
    in_yield: bool = False

    def with_guard(self, guard: dict, certainty: Optional[str] = None) -> "Ctx":
        return Ctx(
            guards=self.guards + (guard,),
            certainty=certainty if certainty is not None else self.certainty,
            extra_shadow=self.extra_shadow,
            in_try=self.in_try,
            in_yield=self.in_yield,
        )

    def branch(self, guard: dict) -> "Ctx":
        return self.with_guard(guard, _branch_certainty(self.certainty))

    def short_circuit(self, expr_text: str, line: int) -> "Ctx":
        guard = {"kind": "short_circuit", "expr": _clip(expr_text, 120), "line": line}
        return self.with_guard(guard, _branch_certainty(self.certainty))

    def try_ctx(self, guard: dict) -> "Ctx":
        return Ctx(
            guards=self.guards + (guard,),
            certainty="possible",
            extra_shadow=self.extra_shadow,
            in_try=True,
            in_yield=self.in_yield,
        )

    def with_in_yield(self, value: bool = True) -> "Ctx":
        return Ctx(
            guards=self.guards,
            certainty=self.certainty,
            extra_shadow=self.extra_shadow,
            in_try=self.in_try,
            in_yield=value,
        )


class _Reject(Exception):
    def __init__(self, diagnostic: dict):
        super().__init__(diagnostic.get("code", "rejected"))
        self.diagnostic = diagnostic


# ---------------------------------------------------------------------------
# Function scope collection (Python static scoping)
# ---------------------------------------------------------------------------

class _ScopeCollector(ast.NodeVisitor):
    """Collect function-local bindings without descending into nested scopes."""

    def __init__(self, fn_node: ast.AST):
        self.locals: set[str] = set()
        self.globals_decl: set[str] = set()
        self.nonlocals_decl: set[str] = set()
        self.local_defs: set[str] = set()
        self.imports: list[tuple[ast.AST, bool]] = []
        self.global_writes: set[str] = set()
        self._comp_depth = 0
        self._conditional_depth = 0
        for a in self._all_args(fn_node):
            self.locals.add(a.arg)

    @staticmethod
    def _all_args(fn_node: ast.AST) -> list[ast.arg]:
        args = fn_node.args  # type: ignore[attr-defined]
        out = list(getattr(args, "posonlyargs", [])) + list(args.args) + list(args.kwonlyargs)
        if args.vararg:
            out.append(args.vararg)
        if args.kwarg:
            out.append(args.kwarg)
        return out

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self.locals.add(node.name)
        self.local_defs.add(node.name)

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self.locals.add(node.name)
        self.local_defs.add(node.name)

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        self.locals.add(node.name)
        self.local_defs.add(node.name)

    def visit_Lambda(self, node: ast.Lambda) -> None:
        return

    def visit_Global(self, node: ast.Global) -> None:
        self.globals_decl.update(node.names)

    def visit_Nonlocal(self, node: ast.Nonlocal) -> None:
        self.nonlocals_decl.update(node.names)

    def visit_Import(self, node: ast.Import) -> None:
        self.imports.append((node, self._conditional_depth > 0))
        for alias in node.names:
            local = alias.asname or alias.name.split(".")[0]
            self.locals.add(local)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        self.imports.append((node, self._conditional_depth > 0))
        for alias in node.names:
            if alias.name == "*":
                continue
            local = alias.asname or alias.name
            self.locals.add(local)

    def visit_Name(self, node: ast.Name) -> None:
        if isinstance(node.ctx, (ast.Store, ast.Del)) and self._comp_depth == 0:
            self.locals.add(node.id)
            if node.id in getattr(self, "globals_decl", set()):
                self.global_writes.add(node.id)

    def visit_Delete(self, node: ast.Delete) -> None:
        self.generic_visit(node)

    def visit_NamedExpr(self, node: ast.NamedExpr) -> None:
        if isinstance(node.target, ast.Name):
            self.locals.add(node.target.id)
            if node.target.id in self.globals_decl:
                self.global_writes.add(node.target.id)
        self.visit(node.value)

    def visit_MatchAs(self, node: Any) -> None:
        if getattr(node, "name", None) and self._comp_depth == 0:
            self.locals.add(node.name)
        if getattr(node, "pattern", None) is not None:
            self.visit(node.pattern)

    def visit_MatchStar(self, node: Any) -> None:
        if getattr(node, "name", None) and self._comp_depth == 0:
            self.locals.add(node.name)

    def visit_MatchMapping(self, node: Any) -> None:
        if getattr(node, "rest", None) and self._comp_depth == 0:
            self.locals.add(node.rest)
        self.generic_visit(node)

    def _visit_comp(self, node: Any, elts: list[ast.expr]) -> None:
        self._comp_depth += 1
        for gen in node.generators:
            self.visit(gen.iter)
            for cond in gen.ifs:
                self.visit(cond)
        for e in elts:
            self.visit(e)
        self._comp_depth -= 1

    def visit_ListComp(self, node: ast.ListComp) -> None:
        self._visit_comp(node, [node.elt])

    def visit_SetComp(self, node: ast.SetComp) -> None:
        self._visit_comp(node, [node.elt])

    def visit_GeneratorExp(self, node: ast.GeneratorExp) -> None:
        self._visit_comp(node, [node.elt])

    def visit_DictComp(self, node: ast.DictComp) -> None:
        self._visit_comp(node, [node.key, node.value])

    def _visit_conditional(self, node: ast.AST) -> None:
        self._conditional_depth += 1
        self.generic_visit(node)
        self._conditional_depth -= 1

    def visit_If(self, node: ast.If) -> None:
        self.visit(node.test)
        self._visit_conditional_body(node.body)
        self._visit_conditional_body(node.orelse)

    def _visit_conditional_body(self, body: list[ast.stmt]) -> None:
        self._conditional_depth += 1
        for st in body:
            self.visit(st)
        self._conditional_depth -= 1

    def visit_For(self, node: ast.For) -> None:
        self.visit(node.iter)
        self._visit_conditional_body([node.target] + node.body)
        for st in node.orelse:
            self.visit(st)

    def visit_AsyncFor(self, node: ast.AsyncFor) -> None:
        self.visit_For(node)  # type: ignore[arg-type]

    def visit_While(self, node: ast.While) -> None:
        self.visit(node.test)
        self._visit_conditional_body(node.body)
        for st in node.orelse:
            self.visit(st)

    def visit_Try(self, node: ast.Try) -> None:
        self._visit_conditional_body(node.body)
        for h in node.handlers:
            names = []
            if h.name:
                names.append(ast.Name(id=h.name, ctx=ast.Store()))
            self._visit_conditional_body(names + h.body)
        for st in node.orelse:
            self.visit(st)
        for st in node.finalbody:
            self.visit(st)

    visit_TryStar = visit_Try

    def visit_Match(self, node: Any) -> None:
        self.visit(node.subject)
        for case in node.cases:
            body = []
            for st in case.body:
                body.append(st)
            self._visit_conditional_body([case.pattern] + body)

    def visit_With(self, node: ast.With) -> None:
        for item in node.items:
            self.visit(item.context_expr)
            if item.optional_vars:
                self.visit(item.optional_vars)
        for st in node.body:
            self.visit(st)

    def visit_AsyncWith(self, node: ast.AsyncWith) -> None:
        self.visit_With(node)  # type: ignore[arg-type]

    def finalize(self) -> None:
        for name in self.globals_decl | self.nonlocals_decl:
            self.locals.discard(name)

    def collect(self, fn_node: ast.AST) -> None:
        body = getattr(fn_node, "body", [])
        self._conditional_depth = 0
        for st in body:
            self.visit(st)
        self.finalize()
        # imports inside conditionals are tracked as ambiguous at resolution time


def _match_pattern_names(pattern: Any) -> list[str]:
    names: list[str] = []
    for n in ast.walk(pattern):
        if isinstance(n, getattr(ast, "MatchAs", ())) and getattr(n, "name", None):
            names.append(n.name)
        elif isinstance(n, getattr(ast, "MatchStar", ())) and getattr(n, "name", None):
            names.append(n.name)
        elif isinstance(n, getattr(ast, "MatchMapping", ())) and getattr(n, "rest", None):
            names.append(n.rest)
    return names


# ---------------------------------------------------------------------------
# Analyzer
# ---------------------------------------------------------------------------

class _Analyzer:
    def __init__(
        self,
        version_id: str,
        sources: list[SourceFile],
        diagnostics: list[dict],
        all_module_names: Optional[list[str]] = None,
    ):
        self.version_id = version_id
        self.sources = sources
        self.by_module: dict[str, SourceFile] = {sf.module: sf for sf in sources}
        self.sources_by_path: dict[str, SourceFile] = {sf.path: sf for sf in sources}
        mods_for_tops = list(self.by_module) + list(all_module_names or [])
        self.top_packages: set[str] = {m.split(".")[0] for m in mods_for_tops if m}
        for m in mods_for_tops:
            if m:
                self.top_packages.add(m)

        self.diags: list[dict] = diagnostics
        self._diag_keys: set[tuple] = set()
        self.nodes: dict[str, dict] = {}
        self.edges: dict[str, dict] = {}
        self._roles: dict[str, set[str]] = {}
        self._selectors: dict[str, set[int]] = {}
        self.callback_symbols: set[str] = set()
        self.nonplain_symbols: set[str] = set()
        self.entry_symbols: set[str] = set()
        self.entry_roles: dict[str, list[str]] = {}
        self.worklist: list[tuple[FunctionInfo, str]] = []
        self._queued: set[tuple[str, str]] = set()
        self._analyzed: set[tuple[str, str]] = set()

        self.all_functions: dict[str, FunctionInfo] = {}
        self.all_classes: dict[str, ClassInfo] = {}
        self._cur: Optional[FunctionInfo] = None
        self._cur_role: str = "plain"
        self._cur_response_param: Optional[str] = None
        self._cur_self_name: Optional[str] = None
        self._last_if_exit: Optional[tuple[str, str]] = None
        self._async_start_cache: dict[int, bool] = {}
        self._await_seq = 0
        self._last_await_line = 0

    # -- diagnostics / nodes / edges ---------------------------------------

    def diag(
        self,
        code: str,
        severity: str,
        message: str,
        path: Optional[str] = None,
        anchor: Optional[dict] = None,
        **extra: Any,
    ) -> None:
        d = {
            "code": code,
            "severity": severity,
            "message": message,
            "path": path if path is not None else (anchor.get("path") if anchor else None),
            "anchor": anchor,
            "provenance": {"source": "static-ast", "rule": code},
            "certainty": "confirmed",
        }
        d.update(extra)
        key = (
            code,
            severity,
            d.get("path"),
            anchor.get("startLine") if anchor else None,
            anchor.get("startColumn") if anchor else None,
            message,
        )
        if key in self._diag_keys:
            return
        self._diag_keys.add(key)
        self.diags.append(d)

    def add_node(self, node: dict) -> None:
        nid = node["id"]
        if nid in self.nodes:
            return
        self.nodes[nid] = node

    def add_edge(self, edge: dict) -> None:
        eid = edge["id"]
        if eid in self.edges:
            return
        self.edges[eid] = edge

    def _prov(self, rule: str) -> dict:
        return {"source": "static-ast", "rule": rule}

    def _site_anchor(self, sf: SourceFile, node: ast.AST) -> dict:
        return _anchor(sf.path, sf.lines, node)

    # -- module / binding construction -------------------------------------

    def build_bindings(self) -> None:
        for sf in self.sources:
            self._scan_module(sf)
        # global writes invalidate module bindings conservatively
        for sf in self.sources:
            for fn in sf.functions:
                for name in fn.global_writes:
                    if name in sf.bindings:
                        sf.bindings[name] = Ambiguous("global_write_from_function")
                        self.diag(
                            "global_write_unsupported",
                            "info",
                            f"函数通过 global 写入模块名称 `{name}`；模块绑定按不确定处理，不猜测目标",
                            sf.path,
                            self._site_anchor(sf, fn.node),
                        )
        self._validate_imports()

    def _scan_module(self, sf: SourceFile) -> None:
        self._scan_top_statements(sf, sf.tree.body, conditional=False)

    def _bind_top(self, sf: SourceFile, name: str, binding: Any, node: ast.AST, conditional: bool) -> None:
        if conditional:
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                self.diag(
                    "conditional_import",
                    "info",
                    "条件分支中的导入按不确定绑定处理，不猜测运行结果",
                    sf.path,
                    self._site_anchor(sf, node),
                )
            else:
                self.diag(
                    "conditional_definition",
                    "info",
                    f"条件分支中的定义 `{name}` 按不确定绑定处理，不猜测运行结果",
                    sf.path,
                    self._site_anchor(sf, node),
                )
            sf.bindings[name] = Ambiguous("conditional_binding")
            return
        prev = sf.bindings.get(name)
        if prev is not None and not isinstance(prev, Ambiguous):
            if not (isinstance(prev, OtherBinding) and isinstance(binding, OtherBinding)):
                self.diag(
                    "module_binding_rebound",
                    "info",
                    f"模块级名称 `{name}` 被重新绑定；以最后一次顶层绑定为准",
                    sf.path,
                    self._site_anchor(sf, node),
                )
        sf.bindings[name] = binding

    def _scan_top_statements(self, sf: SourceFile, stmts: list[ast.stmt], conditional: bool) -> None:
        for st in stmts:
            self._scan_top_statement(sf, st, conditional)

    def _scan_top_statement(self, sf: SourceFile, st: ast.stmt, conditional: bool) -> None:
        if isinstance(st, ast.Import):
            for alias in st.names:
                if alias.asname:
                    local, mod = alias.asname, alias.name
                else:
                    local, mod = alias.name.split(".")[0], alias.name.split(".")[0]
                self._bind_top(sf, local, ModuleRef(mod), st, conditional)
                sf.imports.append(
                    {"node": st, "module": alias.name, "name": None, "level": 0, "local": local, "binding": ModuleRef(mod), "conditional": conditional}
                )
            return
        if isinstance(st, ast.ImportFrom):
            self._scan_import_from(sf, st, conditional)
            return
        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if conditional:
                self._bind_top(sf, st.name, Ambiguous("conditional_binding"), st, True)
                return
            fn = self._make_function(sf, st, None, st.name)
            self._bind_top(sf, st.name, fn, st, False)
            return
        if isinstance(st, ast.ClassDef):
            if conditional:
                self._bind_top(sf, st.name, Ambiguous("conditional_binding"), st, True)
                return
            cls = self._make_class(sf, st)
            self._bind_top(sf, st.name, cls, st, False)
            return
        if isinstance(st, ast.Assign):
            self._scan_top_assign(sf, st, conditional)
            return
        if isinstance(st, ast.AnnAssign):
            if st.value is not None:
                self._bind_value_targets(sf, [st.target], st.value, st, conditional)
            return
        if isinstance(st, ast.AugAssign):
            self._bind_value_targets(sf, [st.target], None, st, conditional, force_other=True)
            return
        if isinstance(st, ast.Delete):
            for t in st.targets:
                if isinstance(t, ast.Name):
                    self._bind_top(sf, t.id, Ambiguous("deleted"), st, conditional)
            return
        if isinstance(st, ast.If):
            self._scan_top_statements(sf, st.body, True)
            self._scan_top_statements(sf, st.orelse, True)
            return
        if isinstance(st, (ast.For, ast.AsyncFor)):
            self._scan_top_statements(sf, st.body, True)
            self._scan_top_statements(sf, st.orelse, True)
            return
        if isinstance(st, ast.While):
            self._scan_top_statements(sf, st.body, True)
            self._scan_top_statements(sf, st.orelse, True)
            return
        if isinstance(st, ast.With):
            self._scan_top_statements(sf, st.body, True)
            return
        if isinstance(st, ast.AsyncWith):
            self._scan_top_statements(sf, st.body, True)
            return
        if isinstance(st, ast.Try) or (hasattr(ast, "TryStar") and isinstance(st, ast.TryStar)):
            self._scan_top_statements(sf, st.body, True)
            for h in st.handlers:
                self._scan_top_statements(sf, h.body, True)
            self._scan_top_statements(sf, st.orelse, True)
            self._scan_top_statements(sf, st.finalbody, True)
            return
        if hasattr(ast, "Match") and isinstance(st, ast.Match):
            for case in st.cases:
                self._scan_top_statements(sf, case.body, True)
            return

    def _scan_import_from(self, sf: SourceFile, st: ast.ImportFrom, conditional: bool) -> None:
        level = int(st.level or 0)
        module = st.module or ""
        base: Optional[str] = None
        if level > 0:
            base = self._relative_base(sf, level, module)
            if base is None:
                if not conditional:
                    self.diag(
                        "unresolved_import",
                        "warning",
                        f"相对导入超出当前包范围：level={level}, module={module or '<self>'}",
                        sf.path,
                        self._site_anchor(sf, st),
                    )
                for alias in st.names:
                    if alias.name == "*":
                        sf.star_import = True
                        continue
                    local = alias.asname or alias.name
                    self._bind_top(sf, local, Ambiguous("invalid_relative_import"), st, conditional)
                return
            module = base
        for alias in st.names:
            if alias.name == "*":
                sf.star_import = True
                if not conditional:
                    self.diag(
                        "star_import_unsupported",
                        "warning",
                        f"不支持 `from {module} import *` 的星号导入；未解析名称不猜测",
                        sf.path,
                        self._site_anchor(sf, st),
                    )
                continue
            local = alias.asname or alias.name
            if level > 0:
                if base in self.by_module:
                    binding: Any = SymbolRef(base, alias.name)
                elif f"{base}.{alias.name}" in self.by_module:
                    binding = ModuleRef(f"{base}.{alias.name}")
                else:
                    binding = UnresolvedSymbol(base, alias.name)
            else:
                binding = SymbolRef(module, alias.name) if module else UnresolvedSymbol("", alias.name)
            self._bind_top(sf, local, binding, st, conditional)
            sf.imports.append(
                {
                    "node": st,
                    "module": module,
                    "name": alias.name,
                    "level": level,
                    "local": local,
                    "binding": binding,
                    "conditional": conditional,
                }
            )

    def _relative_base(self, sf: SourceFile, level: int, module: str) -> Optional[str]:
        parts = sf.package.split(".") if sf.package else []
        drop = level - 1
        if drop < 0 or drop >= len(parts):
            return None
        base_parts = parts[: len(parts) - drop]
        if module:
            base_parts = base_parts + module.split(".")
        if not base_parts:
            return None
        return ".".join(base_parts)

    def _scan_top_assign(self, sf: SourceFile, st: ast.Assign, conditional: bool) -> None:
        self._bind_value_targets(sf, st.targets, st.value, st, conditional)

    def _bind_value_targets(
        self,
        sf: SourceFile,
        targets: list[ast.expr],
        value: Optional[ast.expr],
        node: ast.AST,
        conditional: bool,
        force_other: bool = False,
    ) -> None:
        simple_names: list[str] = []
        all_simple = True
        for t in targets:
            if isinstance(t, ast.Name):
                simple_names.append(t.id)
            else:
                all_simple = False
                if isinstance(t, (ast.Tuple, ast.List)):
                    for elt in ast.walk(t):
                        if isinstance(elt, ast.Name) and isinstance(elt.ctx, ast.Store):
                            simple_names.append(elt.id)
        binding: Any = OtherBinding("module_assignment")
        if not conditional and not force_other and all_simple and value is not None:
            if len(targets) >= 1 and all(isinstance(t, ast.Name) for t in targets):
                cont_kind = self._container_expr_kind(value, sf, None, None)
                if cont_kind:
                    for nm in simple_names:
                        self._bind_top(sf, nm, ContainerInfo(cont_kind, "module", f"{sf.module}.{nm}"), node, conditional)
                    return
                alias = self._top_alias_binding(value, sf)
                if alias is not None:
                    for nm in simple_names:
                        self._bind_top(sf, nm, alias, node, conditional)
                    return
        for nm in simple_names:
            self._bind_top(sf, nm, binding, node, conditional)

    def _top_alias_binding(self, value: ast.expr, sf: SourceFile) -> Any:
        if not isinstance(value, (ast.Name, ast.Attribute)):
            return None
        cls = self._classify_callable(value, sf, None, None)
        kind, payload = cls
        if kind in ("project", "class"):
            return payload
        if kind == "external":
            module, name = self._split_external(payload)
            if _is_scrapy_request_symbol(module, name) or _is_scrapy_spider_symbol(module, name) or _is_scrapy_crawlspider_symbol(module, name):
                return SymbolRef(module, name)
        return None

    def _make_function(self, sf: SourceFile, node: ast.AST, cls: Optional[ClassInfo], qualname: str) -> FunctionInfo:
        is_method = cls is not None
        decos = {self._decorator_name(d) for d in getattr(node, "decorator_list", [])}
        is_static = "staticmethod" in decos
        is_classm = "classmethod" in decos
        params = [a.arg for a in _ScopeCollector._all_args(node)]
        self_name = None
        if is_method and not is_static and params:
            self_name = params[0]
        if is_static or not is_method:
            structural = params[0] if params else None
        else:
            structural = params[1] if len(params) >= 2 else None
        fn = FunctionInfo(
            sf=sf,
            node=node,
            name=getattr(node, "name", ""),
            qualname=qualname,
            cls=cls,
            is_async=isinstance(node, ast.AsyncFunctionDef),
            params=params,
            self_name=self_name,
            is_staticmethod=is_static,
            is_classmethod=is_classm,
            structural_response_param=structural,
        )
        if isinstance(getattr(node, "args", None), ast.arguments):
            try:
                fn.signature = _clip(ast.unparse(node.args), 160)
            except Exception:
                fn.signature = ", ".join(params)
        collector = _ScopeCollector(node)
        collector.collect(node)
        fn.static_locals = set(collector.locals)
        fn.local_defs = set(collector.local_defs)
        fn.global_writes = set(collector.global_writes)
        fn.local_imports = self._build_local_imports(sf, node, collector.imports)
        for name in fn.global_writes:
            fn.static_locals.discard(name)
        sf.functions.append(fn)
        self.all_functions[fn.symbol] = fn
        return fn

    def _decorator_name(self, deco: ast.expr) -> str:
        if isinstance(deco, ast.Name):
            return deco.id
        if isinstance(deco, ast.Attribute):
            return deco.attr
        if isinstance(deco, ast.Call):
            return self._decorator_name(deco.func)
        return ""

    def _build_local_imports(self, sf: SourceFile, fn_node: ast.AST, imports: list[tuple[ast.AST, bool]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for node, conditional in imports:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    local = alias.asname or alias.name.split(".")[0]
                    mod = alias.name if alias.asname else alias.name.split(".")[0]
                    out[local] = Ambiguous("conditional_import") if conditional else ModuleRef(mod)
            elif isinstance(node, ast.ImportFrom):
                level = int(node.level or 0)
                module = node.module or ""
                if level > 0:
                    base = self._relative_base(sf, level, module)
                    if base is None:
                        for alias in node.names:
                            if alias.name != "*":
                                out[alias.asname or alias.name] = Ambiguous("invalid_relative_import")
                        continue
                    module = base
                for alias in node.names:
                    if alias.name == "*":
                        continue
                    local = alias.asname or alias.name
                    if conditional:
                        out[local] = Ambiguous("conditional_import")
                    elif level > 0:
                        if module in self.by_module:
                            out[local] = SymbolRef(module, alias.name)
                        elif f"{module}.{alias.name}" in self.by_module:
                            out[local] = ModuleRef(f"{module}.{alias.name}")
                        else:
                            out[local] = UnresolvedSymbol(module, alias.name)
                    else:
                        out[local] = SymbolRef(module, alias.name) if module else UnresolvedSymbol("", alias.name)
        # A name that is imported locally AND bound by another statement is ambiguous.
        params = {a.arg for a in _ScopeCollector._all_args(fn_node)}
        for local in list(out):
            if local in params:
                out[local] = Ambiguous("local_rebound")
                continue
            for st in ast.walk(fn_node):
                if isinstance(st, ast.Name) and isinstance(st.ctx, (ast.Store, ast.Del)) and st.id == local:
                    out[local] = Ambiguous("local_rebound")
                    break
                if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and st is not fn_node and getattr(st, "name", None) == local:
                    out[local] = Ambiguous("local_rebound")
                    break
        return out

    def _make_class(self, sf: SourceFile, node: ast.ClassDef) -> ClassInfo:
        cls = ClassInfo(sf=sf, node=node, name=node.name, qualname=node.name)
        sf.classes.append(cls)
        self.all_classes[f"{sf.module}:{node.name}"] = cls
        # class-level containers: every assignment to a given attr must be a container
        class_assign: dict[str, list[bool]] = {}
        self._scan_class_body(sf, cls, node.body, class_assign, conditional=False)
        for attr, flags in class_assign.items():
            if flags and all(flags):
                cls.containers[attr] = ContainerInfo("container", "class", f"{sf.module}:{node.name}.{attr}")
        # instance containers from simple `self.attr = <container>` assignments in methods
        self_assign: dict[str, list[bool]] = {}
        for mn in cls.method_order:
            m = cls.methods[mn]
            self._collect_self_assigns(sf, m.node, self_assign)
        for attr, flags in self_assign.items():
            if flags and all(flags):
                cls.self_containers[attr] = ContainerInfo("container", "instance", f"{sf.module}:{node.name}(self).{attr}")
        return cls

    def _scan_class_body(self, sf: SourceFile, cls: ClassInfo, stmts: list[ast.stmt], class_assign: dict[str, list[bool]], conditional: bool) -> None:
        for st in stmts:
            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                if st.name in cls.methods:
                    self.diag(
                        "duplicate_definition",
                        "info",
                        f"类 `{cls.name}` 中方法 `{st.name}` 重复定义；以最后一次定义为准",
                        sf.path,
                        self._site_anchor(sf, st),
                    )
                fn = self._make_function(sf, st, cls, f"{cls.name}.{st.name}")
                cls.methods[st.name] = fn
                if st.name not in cls.method_order:
                    cls.method_order.append(st.name)
                if conditional:
                    self.diag(
                        "conditional_definition",
                        "info",
                        f"条件分支中的方法 `{cls.name}.{st.name}` 按不确定定义处理",
                        sf.path,
                        self._site_anchor(sf, st),
                    )
                continue
            if isinstance(st, ast.Assign):
                kind = self._container_expr_kind(st.value, sf, None, None) if not conditional else None
                for t in st.targets:
                    if isinstance(t, ast.Name):
                        class_assign.setdefault(t.id, []).append(bool(kind))
                continue
            if isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.value is not None:
                kind = self._container_expr_kind(st.value, sf, None, None) if not conditional else None
                class_assign.setdefault(st.target.id, []).append(bool(kind))
                continue
            if isinstance(st, ast.If):
                self._scan_class_body(sf, cls, st.body, class_assign, True)
                self._scan_class_body(sf, cls, st.orelse, class_assign, True)
                continue
            if isinstance(st, (ast.Try, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith)) or (
                hasattr(ast, "TryStar") and isinstance(st, ast.TryStar)
            ):
                for sub in getattr(st, "body", []) + getattr(st, "orelse", []) + getattr(st, "finalbody", []):
                    self._scan_class_body(sf, cls, [sub], class_assign, True)
                for h in getattr(st, "handlers", []):
                    self._scan_class_body(sf, cls, h.body, class_assign, True)

    def _collect_self_assigns(self, sf: SourceFile, fn_node: ast.AST, out: dict[str, list[bool]]) -> None:
        self_name = None
        params = [a.arg for a in _ScopeCollector._all_args(fn_node)]
        decos = {self._decorator_name(d) for d in getattr(fn_node, "decorator_list", [])}
        if params and "staticmethod" not in decos:
            self_name = params[0]
        if not self_name:
            return
        collector = _ScopeCollector(fn_node)
        collector.collect(fn_node)
        for st in ast.walk(fn_node):
            if isinstance(st, ast.Assign):
                is_self = (
                    isinstance(st.targets[0], ast.Attribute)
                    if len(st.targets) == 1
                    else False
                )
                if is_self:
                    t = st.targets[0]
                    if isinstance(t.value, ast.Name) and t.value.id == self_name and t.value.id not in collector.globals_decl:
                        kind = self._container_expr_kind(st.value, sf, None, None)
                        out.setdefault(t.attr, []).append(bool(kind))
            elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Attribute) and st.value is not None:
                t = st.target
                if isinstance(t.value, ast.Name) and t.value.id == self_name:
                    kind = self._container_expr_kind(st.value, sf, None, None)
                    out.setdefault(t.attr, []).append(bool(kind))

    # -- symbol resolution --------------------------------------------------

    def resolve_binding(self, binding: Any) -> Any:
        seen: set[tuple[str, str]] = set()
        b = binding
        while isinstance(b, SymbolRef):
            key = (b.module, b.name)
            if key in seen:
                return Ambiguous("import_cycle")
            seen.add(key)
            if b.module in self.by_module:
                sf2 = self.by_module[b.module]
                nb = sf2.bindings.get(b.name)
                if nb is None:
                    sub = f"{b.module}.{b.name}" if b.module else b.name
                    if sub in self.by_module:
                        return ModuleRef(sub)
                    return UnresolvedSymbol(b.module, b.name)
                if isinstance(nb, SymbolRef) and (nb.module, nb.name) == key:
                    # `pkg/__init__.py` re-exports `from . import records`: the
                    # self-referencing SymbolRef still names the real submodule.
                    sub = f"{b.module}.{b.name}" if b.module else b.name
                    if sub in self.by_module:
                        return ModuleRef(sub)
                    return b
                b = nb
                continue
            return b
        return b

    def _lookup_name_binding(self, name: str, sf: SourceFile, fn: Optional[FunctionInfo], ctx: Optional[Ctx]) -> Any:
        if ctx is not None and name in ctx.extra_shadow:
            return LocalBinding("comprehension_target")
        if fn is not None:
            if name in fn.local_imports:
                return fn.local_imports[name]
            if name in fn.static_locals:
                return LocalBinding("local_variable")
        return sf.bindings.get(name)

    def _resolve_expr_symbol(self, expr: ast.expr, sf: SourceFile, fn: Optional[FunctionInfo], ctx: Optional[Ctx]) -> Any:
        if isinstance(expr, ast.Name):
            b = self._lookup_name_binding(expr.id, sf, fn, ctx)
            if b is None or isinstance(b, LocalBinding):
                return b
            return self.resolve_binding(b)
        if isinstance(expr, ast.Attribute):
            attrs: list[str] = []
            cur: ast.expr = expr
            while isinstance(cur, ast.Attribute):
                attrs.append(cur.attr)
                cur = cur.value
            if not isinstance(cur, ast.Name):
                return None
            attrs.reverse()
            b = self._lookup_name_binding(cur.id, sf, fn, ctx)
            if b is None or isinstance(b, LocalBinding):
                return b
            rb = self.resolve_binding(b)
            if isinstance(rb, ModuleRef):
                module = rb.module + ("." + ".".join(attrs[:-1]) if len(attrs) > 1 else "")
                return self.resolve_binding(SymbolRef(module, attrs[-1]))
            if isinstance(rb, ClassInfo) and len(attrs) == 1:
                target = self.lookup_method(rb, attrs[0])
                return target if target is not None else None
            if isinstance(rb, (UnresolvedSymbol, Ambiguous, OtherBinding)):
                return rb
            return None
        return None

    def _split_external(self, canonical: str) -> tuple[str, str]:
        if "." in canonical:
            module, name = canonical.rsplit(".", 1)
            return module, name
        return "", canonical

    def _classify_callable(self, expr: ast.expr, sf: SourceFile, fn: Optional[FunctionInfo], ctx: Optional[Ctx]) -> tuple[str, Any]:
        rb = self._resolve_expr_symbol(expr, sf, fn, ctx)
        if isinstance(rb, FunctionInfo):
            return ("project", rb)
        if isinstance(rb, ClassInfo):
            return ("class", rb)
        if isinstance(rb, SymbolRef):
            return ("external", f"{rb.module}.{rb.name}" if rb.module else rb.name)
        if isinstance(rb, ModuleRef):
            return ("unresolved", "module_not_callable")
        if isinstance(rb, UnresolvedSymbol):
            return ("unresolved", f"{rb.module}.{rb.name}" if rb.module else rb.name)
        if isinstance(rb, (Ambiguous, OtherBinding)):
            return ("unresolved", rb.reason)
        if isinstance(rb, LocalBinding):
            return ("local", rb.reason)
        if isinstance(expr, ast.Name):
            if ctx is not None and expr.id in ctx.extra_shadow:
                return ("local", "comprehension_target")
            if fn is not None and (expr.id in fn.local_imports or expr.id in fn.static_locals):
                return ("local", "local_variable")
            if expr.id in sf.bindings:
                return ("unresolved", "module_binding")
            if expr.id in BUILTIN_NAMES:
                return ("builtin", expr.id)
            if sf.star_import:
                return ("unresolved", "possible_star_import")
            return ("unresolved", f"unknown_name:{expr.id}")
        return ("unresolved", "unknown_attribute")

    def _is_builtin_call(self, call: ast.Call, sf: SourceFile, fn: Optional[FunctionInfo], ctx: Optional[Ctx], name: str) -> bool:
        kind, payload = self._classify_callable(call.func, sf, fn, ctx)
        return kind == "builtin" and payload == name

    def _canonical_call(self, call: ast.Call, sf: SourceFile, fn: Optional[FunctionInfo], ctx: Optional[Ctx]) -> Optional[str]:
        kind, payload = self._classify_callable(call.func, sf, fn, ctx)
        if kind == "builtin":
            return f"builtins.{payload}"
        if kind == "external":
            return payload
        return None

    def _container_expr_kind(self, expr: ast.expr, sf: SourceFile, fn: Optional[FunctionInfo], ctx: Optional[Ctx]) -> Optional[str]:
        if isinstance(expr, ast.List):
            return "list"
        if isinstance(expr, ast.Dict):
            return "dict"
        if isinstance(expr, ast.Set):
            return "set"
        if isinstance(expr, ast.Call):
            canon = self._canonical_call(expr, sf, fn, ctx)
            if canon in _CONTAINER_CTORS:
                return _CONTAINER_CTORS[canon]
        return None

    def lookup_method(self, cls: Optional[ClassInfo], name: str, _seen: Optional[set[int]] = None) -> Optional[FunctionInfo]:
        if cls is None:
            return None
        if _seen is None:
            _seen = set()
        if id(cls) in _seen:
            return None
        _seen.add(id(cls))
        if name in cls.methods:
            return cls.methods[name]
        for base in cls.project_bases:
            found = self.lookup_method(base, name, _seen)
            if found is not None:
                return found
        return None

    def lookup_class_container(self, cls: Optional[ClassInfo], attr: str, _seen: Optional[set[int]] = None) -> Optional[ContainerInfo]:
        if cls is None:
            return None
        if _seen is None:
            _seen = set()
        if id(cls) in _seen:
            return None
        _seen.add(id(cls))
        if attr in cls.self_containers:
            return cls.self_containers[attr]
        if attr in cls.containers:
            return cls.containers[attr]
        for base in cls.project_bases:
            found = self.lookup_class_container(base, attr, _seen)
            if found is not None:
                return found
        return None

    def _class_in_bases(self, child: Optional[ClassInfo], ancestor: Optional[ClassInfo]) -> bool:
        if child is None or ancestor is None:
            return False
        if child is ancestor:
            return True
        seen: set[int] = set()
        stack = list(child.project_bases)
        while stack:
            c = stack.pop()
            if id(c) in seen:
                continue
            seen.add(id(c))
            if c is ancestor:
                return True
            stack.extend(c.project_bases)
        return False

    def _validate_imports(self) -> None:
        for sf in self.sources:
            for rec in sf.imports:
                if rec.get("conditional"):
                    continue
                node = rec["node"]
                binding = rec["binding"]
                if isinstance(binding, Ambiguous):
                    continue
                level = int(rec.get("level", 0) or 0)
                rb = self.resolve_binding(binding) if not isinstance(binding, ModuleRef) else binding
                if isinstance(rb, UnresolvedSymbol):
                    target = f"{rb.module}.{rb.name}" if rb.module else rb.name
                    self.diag(
                        "unresolved_import",
                        "warning",
                        f"无法在受管版本内解析导入目标 `{target}`；不猜测其符号",
                        sf.path,
                        self._site_anchor(sf, node),
                    )
                    continue
                if isinstance(rb, SymbolRef):
                    if rb.module in self.by_module:
                        continue
                    mod = rb.module
                    top = mod.split(".")[0] if mod else ""
                    if level > 0 or not mod or top in self.top_packages:
                        self.diag(
                            "unresolved_import",
                            "warning",
                            f"无法在受管版本内解析导入模块 `{mod or '<empty>'}`（相对导入或同属输入顶层包）；不猜测其符号",
                            sf.path,
                            self._site_anchor(sf, node),
                        )
                    continue
                if isinstance(rb, ModuleRef):
                    mod = rb.module
                    top = mod.split(".")[0] if mod else ""
                    if mod not in self.by_module and (level > 0 or top in self.top_packages):
                        self.diag(
                            "unresolved_import",
                            "warning",
                            f"无法在受管版本内解析模块 `{mod}`；不猜测其符号",
                            sf.path,
                            self._site_anchor(sf, node),
                        )

    # -- class graph / entries ---------------------------------------------

    def resolve_class_graph(self) -> None:
        for sf in self.sources:
            for cls in sf.classes:
                for base in cls.node.bases:
                    rb = self._resolve_expr_symbol(base, sf, None, None)
                    label = _unparse(base, 80)
                    if isinstance(rb, SymbolRef):
                        canon = f"{rb.module}.{rb.name}" if rb.module else rb.name
                        module, name = self._split_external(canon)
                        cls.base_labels.append(canon)
                        if _is_scrapy_spider_symbol(module, name):
                            cls.is_spider = True
                            continue
                        if _is_scrapy_crawlspider_symbol(module, name):
                            cls.is_spider = True
                            cls.is_crawlspider = True
                            continue
                    elif isinstance(rb, ClassInfo):
                        cls.project_bases.append(rb)
                        cls.base_labels.append(f"{rb.sf.module}:{rb.qualname}")
                        continue
                    elif isinstance(rb, UnresolvedSymbol):
                        cls.base_labels.append(f"unresolved:{rb.module}.{rb.name}")
                        continue
                    else:
                        cls.base_labels.append(f"unresolved:{label}")
        changed = True
        while changed:
            changed = False
            for sf in self.sources:
                for cls in sf.classes:
                    if cls.is_spider:
                        continue
                    for base in cls.project_bases:
                        if base.is_spider:
                            cls.is_spider = True
                            if base.is_crawlspider:
                                cls.is_crawlspider = True
                            changed = True
                            break
        for sf in self.sources:
            for cls in sf.classes:
                if cls.is_crawlspider:
                    self.diag(
                        "crawlspider_rules_unsupported",
                        "warning",
                        f"`{cls.name}` 继承 CrawlSpider；P0 不解析 Rule 对象，仅分析显式方法",
                        sf.path,
                        self._site_anchor(sf, cls.node),
                    )
                if not cls.is_spider and "parse" in cls.methods:
                    self.diag(
                        "non_scrapy_class_ignored",
                        "info",
                        f"类 `{cls.name}` 的基类不是 scrapy Spider（解析为 {', '.join(cls.base_labels) or '无'}）；不当作爬虫入口",
                        sf.path,
                        self._site_anchor(sf, cls.node),
                    )

    def build_entries(self) -> None:
        for sf in self.sources:
            for cls in sf.classes:
                if not cls.is_spider:
                    continue
                for name in cls.method_order:
                    if name in _SPIDER_ENTRY_METHODS:
                        fn = cls.methods[name]
                        self.entry_symbols.add(fn.symbol)
                        role = "start" if name in ("start_requests", "start") else "callback"
                        labels = [f"entry:{name}"]
                        self.entry_roles.setdefault(fn.symbol, []).extend(labels)
                        self.callback_symbols.add(fn.symbol)
                        self.nonplain_symbols.add(fn.symbol)
                        self._enqueue(fn, role)

    # -- node / edge creation helpers --------------------------------------

    def _ensure_function_node(self, fn: FunctionInfo) -> str:
        nid = f"fn:{fn.sf.path}:{fn.qualname}"
        if nid not in self.nodes:
            is_entry = fn.symbol in self.entry_symbols
            kind = "entry" if is_entry else "function"
            title = ("入口 · " if is_entry else "函数 · ") + fn.qualname
            base_roles = set(self.entry_roles.get(fn.symbol, []))
            if not is_entry:
                base_roles.add("method" if fn.cls is not None else "function")
            self._roles.setdefault(nid, set()).update(base_roles)
            node = {
                "id": nid,
                "kind": kind,
                "title": title,
                "symbol": fn.symbol,
                "name": fn.name,
                "qualname": fn.qualname,
                "className": fn.cls.name if fn.cls is not None else None,
                "path": fn.sf.path,
                "anchor": self._site_anchor(fn.sf, fn.node),
                "provenance": self._prov("function-definition"),
                "certainty": "definite",
                "uncertainty": [],
                "signature": fn.signature,
                "isSpider": bool(fn.cls is not None and fn.cls.is_spider),
                "isAsync": fn.is_async,
                "roles": [],
                "why": "Spider 入口方法" if is_entry else ("Spider 方法" if fn.cls is not None and fn.cls.is_spider else "从入口可达的函数"),
            }
            self.add_node(node)
        return nid

    def _add_role(self, fn: FunctionInfo, role: str) -> None:
        nid = self._ensure_function_node(fn)
        self._roles.setdefault(nid, set()).add(role)

    def _fn_node_id(self, fn: FunctionInfo) -> str:
        return f"fn:{fn.sf.path}:{fn.qualname}"

    def _is_async_start_candidate(self, fn: FunctionInfo) -> bool:
        if not (fn.is_async and fn.name == "start" and isinstance(fn.node, ast.AsyncFunctionDef)):
            return False
        if fn.cls is None or not fn.cls.is_spider:
            return False
        if fn.is_staticmethod or fn.is_classmethod or getattr(fn.node, "decorator_list", None):
            return False
        args = fn.node.args
        if args.posonlyargs or args.kwonlyargs or args.vararg is not None or args.kwarg is not None:
            return False
        if len(args.args) != 1 or args.args[0].arg != "self" or args.defaults:
            return False
        return True

    def _is_async_generator_start(self, fn: FunctionInfo) -> bool:
        if not self._is_async_start_candidate(fn):
            return False
        key = id(fn.node)
        if key not in self._async_start_cache:
            self._async_start_cache[key] = _contains_in_own_scope(fn.node, (ast.Yield,))
        return self._async_start_cache[key]

    def _native_async_start_active(self) -> bool:
        fn = self._cur
        return (
            fn is not None
            and self._cur_role == "start"
            and self._is_async_generator_start(fn)
        )

    def _with_await_guard(self, ctx: Ctx, line: int) -> Ctx:
        guards = tuple(g for g in ctx.guards if g.get("kind") != "await_unmodeled")
        return Ctx(
            guards=guards + ({"kind": "await_unmodeled", "line": line},),
            certainty=_branch_certainty(ctx.certainty),
            extra_shadow=ctx.extra_shadow,
            in_try=ctx.in_try,
            in_yield=ctx.in_yield,
        )

    def _weaken_after_await(self, ctx: Ctx, await_before: int) -> Ctx:
        if self._native_async_start_active() and self._await_seq != await_before:
            return self._with_await_guard(ctx, self._last_await_line)
        return ctx

    def _uncertainty_from_ctx(self, ctx: Ctx) -> list[str]:
        out: list[str] = []
        mapping = {
            "if": "guarded_by_if",
            "else": "guarded_by_else",
            "for": "loop_body",
            "async_for": "loop_body",
            "while": "loop_body",
            "try": "inside_try_body",
            "except": "inside_except_handler",
            "try_else": "try_else",
            "finally": "inside_finally",
            "match_case": "match_case",
            "comprehension": "comprehension_may_be_empty",
            "short_circuit": "short_circuit",
            "await_unmodeled": "after_unmodeled_await",
            "async_with": "async_with_unmodeled",
        }
        for g in ctx.guards:
            kind = g.get("kind")
            tag = mapping.get(kind)
            if tag and tag not in out:
                out.append(tag)
            if (
                kind == "async_for"
                and self._native_async_start_active()
                and "async_for_unmodeled" not in out
            ):
                out.append("async_for_unmodeled")
        if ctx.in_try and "try_except_weakened" not in out:
            out.append("try_except_weakened")
        return out

    def _copy_guards(self, ctx: Ctx) -> list[dict]:
        return [dict(g) for g in ctx.guards]

    def _create_yield_item(self, ynode: ast.AST, expr: Optional[ast.expr], ctx: Ctx) -> None:
        fn = self._cur
        assert fn is not None
        fn_id = self._fn_node_id(fn)
        sf = fn.sf
        anc = self._site_anchor(sf, ynode)
        nid = f"item:{sf.path}:{fn.qualname}@{anc['startLine']}:{anc['startColumn']}"
        expr_text = "<bare yield>" if expr is None else _unparse(expr)
        node = {
            "id": nid,
            "kind": "yield_item",
            "title": "产出数据项 · yield item",
            "expression": expr_text,
            "symbol": None,
            "path": sf.path,
            "anchor": anc,
            "provenance": self._prov("yield-non-request"),
            "certainty": ctx.certainty,
            "uncertainty": self._uncertainty_from_ctx(ctx),
            "guards": self._copy_guards(ctx),
            "isRequest": False,
            "why": "yield 的值不是已识别的 Scrapy 请求构造；按数据项产出处理（不推断入库）",
        }
        self.add_node(node)
        eid = f"ed:yield_item:{fn_id}->{nid}@{anc['path']}:{anc['startLine']}:{anc['startColumn']}"
        self.add_edge(
            {
                "id": eid,
                "from": fn_id,
                "to": nid,
                "kind": "yield_item",
                "binding": "static",
                "anchor": anc,
                "provenance": self._prov("yield-item"),
                "certainty": ctx.certainty,
                "why": "函数产出数据项",
            }
        )

    def _create_memory_node(self, call: ast.Call, container: ContainerInfo, api: str, ctx: Ctx) -> None:
        fn = self._cur
        assert fn is not None
        fn_id = self._fn_node_id(fn)
        sf = fn.sf
        anc = self._site_anchor(sf, call)
        nid = f"mem:{sf.path}:{fn.qualname}@{anc['startLine']}:{anc['startColumn']}"
        node = {
            "id": nid,
            "kind": "memory_write",
            "title": "内存写入 · " + container.qualified_name,
            "symbol": None,
            "container": container.qualified_name,
            "containerKind": container.kind,
            "containerScope": container.scope,
            "api": api,
            "persistent": False,
            "path": sf.path,
            "anchor": anc,
            "provenance": self._prov("in-memory-container-mutation"),
            "certainty": ctx.certainty,
            "uncertainty": self._uncertainty_from_ctx(ctx),
            "guards": self._copy_guards(ctx),
            "why": "仅证明对内存容器的修改；无持久化证据，不声称入库",
        }
        self.add_node(node)
        eid = f"ed:memory_write:{fn_id}->{nid}@{anc['path']}:{anc['startLine']}:{anc['startColumn']}"
        self.add_edge(
            {
                "id": eid,
                "from": fn_id,
                "to": nid,
                "kind": "memory_write",
                "binding": "static",
                "anchor": anc,
                "provenance": self._prov("memory-mutation"),
                "certainty": ctx.certainty,
                "why": "写入内存容器；persistent=false",
            }
        )

    def _create_persistence_node(self, call: ast.Call, sink: str, api: str, ctx: Ctx) -> None:
        fn = self._cur
        assert fn is not None
        fn_id = self._fn_node_id(fn)
        sf = fn.sf
        anc = self._site_anchor(sf, call)
        nid = f"store:{sf.path}:{fn.qualname}@{anc['startLine']}:{anc['startColumn']}"
        node = {
            "id": nid,
            "kind": "persistence_write",
            "title": "持久化写入 · " + ("文件" if sink == "file" else "SQLite"),
            "symbol": None,
            "sink": sink,
            "api": api,
            "persistent": True,
            "path": sf.path,
            "anchor": anc,
            "provenance": self._prov("explicit-io-call"),
            "certainty": ctx.certainty,
            "uncertainty": self._uncertainty_from_ctx(ctx),
            "guards": self._copy_guards(ctx),
            "why": f"显式写入 API `{api}` 提供持久化证据（仅 AST 证据，不执行 I/O）",
        }
        self.add_node(node)
        eid = f"ed:persistence_write:{fn_id}->{nid}@{anc['path']}:{anc['startLine']}:{anc['startColumn']}"
        self.add_edge(
            {
                "id": eid,
                "from": fn_id,
                "to": nid,
                "kind": "persistence_write",
                "binding": "static",
                "anchor": anc,
                "provenance": self._prov("persistence-write"),
                "certainty": ctx.certainty,
                "why": f"显式持久化写入；sink={sink}",
            }
        )

    def _create_unknown_node(
        self,
        site_node: ast.AST,
        role: str,
        expr_text: str,
        reason: str,
        expr_anchor_node: Optional[ast.AST],
    ) -> str:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        site_anc = self._site_anchor(sf, site_node)
        uid = f"unk:{sf.path}:{fn.qualname}@{site_anc['startLine']}:{site_anc['startColumn']}:{role}"
        anc = self._site_anchor(sf, expr_anchor_node) if expr_anchor_node is not None else site_anc
        node = {
            "id": uid,
            "kind": "unknown",
            "title": f"目标未知 · {role} · {expr_text}",
            "symbol": None,
            "role": role,
            "expression": expr_text,
            "reason": reason,
            "path": sf.path,
            "anchor": anc,
            "provenance": self._prov("unbound-callback" if role in ("callback", "errback") else "unresolved-call"),
            "certainty": "unknown",
            "uncertainty": [reason],
            "why": "未静态绑定；不猜测运行目标",
        }
        self.add_node(node)
        return uid

    # -- request / callback handling ---------------------------------------

    def _receiver_is_response(self, recv: ast.expr, ctx: Ctx, state: WalkState) -> bool:
        if not isinstance(recv, ast.Name):
            return False
        name = recv.id
        if self._cur_response_param is None or name != self._cur_response_param:
            return False
        if name in ctx.extra_shadow or name in state.rebound:
            return False
        return True

    def _is_follow_receiver_rebound(self, recv: ast.expr, ctx: Ctx, state: WalkState) -> bool:
        if not isinstance(recv, ast.Name):
            return False
        fn = self._cur
        if fn is None:
            return False
        if recv.id != fn.structural_response_param:
            return False
        return recv.id in ctx.extra_shadow or recv.id in state.rebound

    def _request_api(self, call: ast.Call, ctx: Ctx, state: WalkState) -> Optional[str]:
        fn = self._cur
        if fn is None:
            return None
        func = call.func
        if isinstance(func, ast.Attribute) and func.attr == "follow":
            if self._receiver_is_response(func.value, ctx, state):
                return "response.follow"
        kind, payload = self._classify_callable(func, fn.sf, fn, ctx)
        if kind == "external":
            module, name = self._split_external(payload)
            if _is_scrapy_request_symbol(module, name):
                return "scrapy.Request"
        return None

    def _is_follow_all(self, call: ast.Call, ctx: Ctx, state: WalkState) -> bool:
        return (
            isinstance(call.func, ast.Attribute)
            and call.func.attr == "follow_all"
            and self._receiver_is_response(call.func.value, ctx, state)
        )

    def _resolve_callable_expr(self, expr: ast.expr, ctx: Ctx, state: WalkState) -> tuple[str, Any, Optional[str]]:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        if isinstance(expr, ast.Constant) and expr.value is None:
            return ("none", None, None)
        if isinstance(expr, ast.Name):
            name = expr.id
            if name in ctx.extra_shadow:
                return ("unbound", None, "comprehension_local")
            if name in fn.local_imports:
                rb = self.resolve_binding(fn.local_imports[name])
                if isinstance(rb, FunctionInfo):
                    return ("bound", rb, None)
                if isinstance(rb, (Ambiguous, UnresolvedSymbol, OtherBinding, LocalBinding)):
                    return ("unbound", None, f"local_import_{getattr(rb, 'reason', 'unresolved')}")
                if isinstance(rb, SymbolRef):
                    return ("unbound", None, "external_symbol")
                return ("unbound", None, "local_import_unresolved")
            if name in fn.static_locals:
                raw = sf.bindings.get(name)
                if isinstance(raw, SymbolRef):
                    return ("unbound", None, "local_binding")
                return ("unbound", None, "local_variable_or_parameter")
            b = sf.bindings.get(name)
            if b is None:
                if name in BUILTIN_NAMES:
                    return ("unbound", None, "builtin_not_callback")
                if sf.star_import:
                    return ("unbound", None, "possible_star_import")
                return ("unbound", None, "unresolved_name")
            rb = self.resolve_binding(b)
            if isinstance(rb, FunctionInfo):
                return ("bound", rb, None)
            if isinstance(rb, ClassInfo):
                return ("unbound", None, "class_not_callback")
            if isinstance(rb, SymbolRef):
                return ("unbound", None, "external_symbol")
            if isinstance(rb, UnresolvedSymbol):
                return ("unbound", None, "unresolved_import_symbol")
            if isinstance(rb, Ambiguous):
                return ("unbound", None, rb.reason)
            if isinstance(rb, OtherBinding):
                return ("unbound", None, rb.reason)
            return ("unbound", None, "unresolved_name")
        if isinstance(expr, ast.Attribute):
            if (
                isinstance(expr.value, ast.Name)
                and fn.self_name is not None
                and expr.value.id == fn.self_name
                and expr.value.id not in ctx.extra_shadow
                and expr.value.id not in state.rebound
                and fn.cls is not None
            ):
                target = self.lookup_method(fn.cls, expr.attr)
                if target is not None:
                    return ("bound", target, None)
                return ("unbound", None, "self_method_not_found")
            rb = self._resolve_expr_symbol(expr, sf, fn, ctx)
            if isinstance(rb, FunctionInfo):
                return ("bound", rb, None)
            if isinstance(rb, SymbolRef):
                return ("unbound", None, "external_symbol")
            if isinstance(rb, UnresolvedSymbol):
                return ("unbound", None, "unresolved_import_symbol")
            if isinstance(rb, Ambiguous):
                return ("unbound", None, rb.reason)
            if isinstance(rb, OtherBinding):
                return ("unbound", None, rb.reason)
            if isinstance(rb, ClassInfo):
                return ("unbound", None, "class_not_callback")
            if isinstance(rb, LocalBinding):
                return ("unbound", None, rb.reason)
            return ("unbound", None, "attribute_expression")
        if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
            return ("unbound", None, "string_callback_not_resolved")
        if isinstance(expr, ast.Lambda):
            return ("unbound", None, "lambda_callback")
        if isinstance(expr, ast.Call):
            return ("unbound", None, "dynamic_callback_expression")
        if isinstance(expr, (ast.IfExp, ast.BoolOp, ast.Subscript, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp, ast.NamedExpr)):
            return ("unbound", None, "dynamic_callback_expression")
        return ("unbound", None, "unresolved_callback_expression")

    def _bind_callback_arg(self, call: ast.Call, role: str, ctx: Ctx, state: WalkState) -> dict:
        fn = self._cur
        assert fn is not None
        kw_nodes: dict[str, ast.expr] = {}
        has_star_kw = False
        for k in call.keywords:
            if k.arg is None:
                has_star_kw = True
            else:
                kw_nodes[k.arg] = k.value
        has_star_args = any(isinstance(a, ast.Starred) for a in call.args)
        expr: Optional[ast.expr] = None
        source = "implicit"
        if role in kw_nodes:
            expr = kw_nodes[role]
            source = "keyword"
        elif role == "callback" and len(call.args) >= 2 and not any(isinstance(a, ast.Starred) for a in call.args[:2]):
            expr = call.args[1]
            source = "positional"
        elif role == "errback" and len(call.args) > 10 and not any(isinstance(a, ast.Starred) for a in call.args[:11]):
            expr = call.args[10]
            source = "positional"
        elif role == "callback" and (has_star_args or has_star_kw):
            return {
                "mode": "unbound",
                "fn": None,
                "reason": "starred_arguments_obscure_callback",
                "expr": "<star-args>" if has_star_args else "<star-kwargs>",
                "anchor_node": call,
                "implicit": False,
                "source": "starred",
            }
        elif role == "errback" and (has_star_args or has_star_kw):
            return {
                "mode": "unbound",
                "fn": None,
                "reason": "starred_arguments_obscure_errback",
                "expr": "<star-args>" if has_star_args else "<star-kwargs>",
                "anchor_node": call,
                "implicit": False,
                "source": "starred",
            }
        explicit_none = isinstance(expr, ast.Constant) and expr.value is None if expr is not None else False
        if expr is not None and not explicit_none:
            status, target, reason = self._resolve_callable_expr(expr, ctx, state)
            if status == "bound":
                return {
                    "mode": "bound",
                    "fn": target,
                    "reason": None,
                    "expr": _unparse(expr),
                    "anchor_node": expr,
                    "implicit": False,
                    "source": source,
                }
            return {
                "mode": "unbound",
                "fn": None,
                "reason": reason or "unresolved_callback",
                "expr": _unparse(expr),
                "anchor_node": expr,
                "implicit": False,
                "source": source,
            }
        # omitted or explicit None
        if role == "errback":
            return {"mode": "none", "fn": None, "reason": None, "expr": None, "anchor_node": None, "implicit": True, "source": source}
        # default callback
        if fn.cls is not None and fn.cls.is_spider and self._cur_role in ("callback", "start", "errback"):
            target = self.lookup_method(fn.cls, "parse")
            if target is not None:
                return {
                    "mode": "bound",
                    "fn": target,
                    "reason": None,
                    "expr": "self.parse",
                    "anchor_node": call,
                    "implicit": True,
                    "source": "default",
                }
            return {
                "mode": "unbound",
                "fn": None,
                "reason": "default_parse_missing",
                "expr": "<default self.parse>",
                "anchor_node": call,
                "implicit": True,
                "source": "default",
            }
        return {
            "mode": "unbound",
            "fn": None,
            "reason": "implicit_default_callback_outside_spider",
            "expr": "<default callback>",
            "anchor_node": call,
            "implicit": True,
            "source": "default",
        }

    def _token_basis_from_expr(self, expr: Optional[ast.expr], state: WalkState, depth: int = 0) -> list[str]:
        if expr is None or depth > 12:
            return []
        out: list[str] = []
        if isinstance(expr, ast.Constant):
            if isinstance(expr.value, str):
                for tok in _next_evidence_in_text(expr.value):
                    out.append(f"literal:{tok}")
            return out
        if isinstance(expr, ast.Name):
            name = expr.id
            for tok in _next_evidence_in_text(name):
                out.append(f"identifier:{tok}")
            if name in state.next_tokens:
                out.append(f"variable:{name}")
                out.extend(state.next_tokens[name])
            return out
        if isinstance(expr, ast.Attribute):
            for tok in _next_evidence_in_text(expr.attr):
                out.append(f"identifier:{tok}")
            return out + self._token_basis_from_expr(expr.value, state, depth + 1)
        if isinstance(expr, ast.Call):
            if isinstance(expr.func, ast.Attribute):
                for tok in _next_evidence_in_text(expr.func.attr):
                    out.append(f"identifier:{tok}")
                out.extend(self._token_basis_from_expr(expr.func.value, state, depth + 1))
            elif isinstance(expr.func, ast.Name):
                for tok in _next_evidence_in_text(expr.func.id):
                    out.append(f"identifier:{tok}")
            for a in expr.args:
                out.extend(self._token_basis_from_expr(a, state, depth + 1))
            for k in expr.keywords:
                out.extend(self._token_basis_from_expr(k.value, state, depth + 1))
            return out
        if isinstance(expr, ast.JoinedStr):
            for v in expr.values:
                out.extend(self._token_basis_from_expr(v, state, depth + 1))
            return out
        if isinstance(expr, ast.FormattedValue):
            return self._token_basis_from_expr(expr.value, state, depth + 1) + self._token_basis_from_expr(expr.format_spec, state, depth + 1)
        if isinstance(expr, ast.BoolOp):
            for v in expr.values:
                out.extend(self._token_basis_from_expr(v, state, depth + 1))
            return out
        if isinstance(expr, ast.IfExp):
            return (
                self._token_basis_from_expr(expr.test, state, depth + 1)
                + self._token_basis_from_expr(expr.body, state, depth + 1)
                + self._token_basis_from_expr(expr.orelse, state, depth + 1)
            )
        if isinstance(expr, ast.Compare):
            out.extend(self._token_basis_from_expr(expr.left, state, depth + 1))
            for c in expr.comparators:
                out.extend(self._token_basis_from_expr(c, state, depth + 1))
            return out
        if isinstance(expr, ast.BinOp):
            return self._token_basis_from_expr(expr.left, state, depth + 1) + self._token_basis_from_expr(expr.right, state, depth + 1)
        if isinstance(expr, ast.Subscript):
            return self._token_basis_from_expr(expr.value, state, depth + 1) + self._token_basis_from_expr(expr.slice, state, depth + 1)
        if isinstance(expr, ast.UnaryOp):
            return self._token_basis_from_expr(expr.operand, state, depth + 1)
        if isinstance(expr, (ast.List, ast.Tuple, ast.Set)):
            for e in expr.elts:
                out.extend(self._token_basis_from_expr(e, state, depth + 1))
            return out
        if isinstance(expr, ast.Dict):
            for v in expr.values:
                out.extend(self._token_basis_from_expr(v, state, depth + 1))
            return out
        return out

    def _assess_pagination(
        self,
        call: ast.Call,
        url_expr: Optional[ast.expr],
        ctx: Ctx,
        state: WalkState,
        loop_back: bool,
        cb_info: dict,
    ) -> dict:
        fn = self._cur
        assert fn is not None
        basis: list[str] = []
        if url_expr is not None:
            basis.extend(self._token_basis_from_expr(url_expr, state))
        for g in ctx.guards:
            gexpr = g.get("expr")
            if not gexpr:
                continue
            for tok in _next_evidence_in_text(str(gexpr)):
                basis.append(f"guard:{g.get('kind')}:{tok}")
        basis = _dedup(basis)

        same_spider = False
        if loop_back:
            same_spider = True
        elif cb_info.get("mode") == "bound":
            target = cb_info.get("fn")
            if (
                fn.cls is not None
                and fn.cls.is_spider
                and isinstance(target, FunctionInfo)
                and target.cls is not None
                and self._class_in_bases(fn.cls, target.cls)
            ):
                same_spider = True

        if same_spider and basis:
            return {"candidate": True, "selfLoop": loop_back, "basis": basis, "reason": None}
        if same_spider and loop_back:
            self.diag(
                "self_callback_without_next_evidence",
                "info",
                "self 回调形成自循环，但没有 next/分页链接等依据；只标 loopBack，不标为分页候选",
                fn.sf.path,
                self._site_anchor(fn.sf, call),
            )
            return {
                "candidate": False,
                "selfLoop": True,
                "basis": [],
                "reason": "self_callback_without_next_evidence",
            }
        if same_spider:
            return {"candidate": False, "selfLoop": False, "basis": [], "reason": "no_next_link_evidence"}
        reason = "callback_unbound" if cb_info.get("mode") == "unbound" else "callback_not_same_spider"
        return {"candidate": False, "selfLoop": loop_back, "basis": basis, "reason": reason}

    def _create_request(self, call: ast.Call, api: str, ctx: Ctx, state: WalkState) -> None:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        fn_id = self._fn_node_id(fn)
        anc = self._site_anchor(sf, call)
        line, col = anc["startLine"], anc["startColumn"]
        site_anchor = anc

        kw_nodes: dict[str, ast.expr] = {}
        for k in call.keywords:
            if k.arg is not None:
                kw_nodes[k.arg] = k.value
        url_expr: Optional[ast.expr] = None
        if call.args and not isinstance(call.args[0], ast.Starred):
            url_expr = call.args[0]
        elif "url" in kw_nodes:
            url_expr = kw_nodes["url"]

        cb_info = self._bind_callback_arg(call, "callback", ctx, state)
        eb_info = self._bind_callback_arg(call, "errback", ctx, state)

        loop_back = bool(cb_info["mode"] == "bound" and cb_info["fn"].symbol == fn.symbol)
        pagination = self._assess_pagination(call, url_expr, ctx, state, loop_back, cb_info)

        req_id = f"req:{sf.path}:{fn.qualname}@{line}:{col}"
        is_loop_title = "回到同一回调 · " if loop_back else "提交请求 · "
        url_literal = None
        if isinstance(url_expr, ast.Constant) and isinstance(url_expr.value, str):
            url_literal = _clip(url_expr.value, 120)
        node = {
            "id": req_id,
            "kind": "request",
            "title": is_loop_title + api,
            "symbol": None,
            "api": api,
            "url": {"expression": _unparse(url_expr) if url_expr is not None else None, "literal": url_literal},
            "loopBack": loop_back,
            "pagination": pagination,
            "callback": {
                "binding": "static" if cb_info["mode"] == "bound" else "unbound",
                "target": cb_info["fn"].symbol if cb_info["mode"] == "bound" else None,
                "expression": cb_info.get("expr"),
                "implicitDefault": bool(cb_info.get("implicit")),
            },
            "errback": None,
            "path": sf.path,
            "anchor": anc,
            "provenance": self._prov("yield-response-follow" if api == "response.follow" else "yield-scrapy-request"),
            "certainty": ctx.certainty,
            "uncertainty": self._uncertainty_from_ctx(ctx),
            "guards": self._copy_guards(ctx),
            "why": "yield 提交请求到 scheduler（静态元数据；不执行网络 I/O）",
        }
        if eb_info["mode"] != "none":
            node["errback"] = {
                "binding": "static" if eb_info["mode"] == "bound" else "unbound",
                "target": eb_info["fn"].symbol if eb_info["mode"] == "bound" else None,
                "expression": eb_info.get("expr"),
                "implicitDefault": bool(eb_info.get("implicit")),
            }

        if req_id in self.nodes:
            return
        self.add_node(node)

        # schedule edge: caller -> request
        eid = f"ed:schedule:{fn_id}->{req_id}@{anc['path']}:{line}:{col}"
        self.add_edge(
            {
                "id": eid,
                "from": fn_id,
                "to": req_id,
                "kind": "schedule",
                "binding": "static",
                "anchor": site_anchor,
                "provenance": self._prov("yield-schedule"),
                "certainty": ctx.certainty,
                "why": "yield 请求进入 scheduler（未证明网络可达或响应成功）",
            }
        )

        # callback edge
        self._emit_callback_edge(req_id, call, "callback", cb_info, ctx, state, site_anchor, when="response_success")
        if eb_info["mode"] != "none":
            self._emit_callback_edge(req_id, call, "errback", eb_info, ctx, state, site_anchor, when="request_failure")

    def _emit_callback_edge(
        self,
        req_id: str,
        call: ast.Call,
        role: str,
        info: dict,
        ctx: Ctx,
        state: WalkState,
        site_anchor: dict,
        when: str,
    ) -> None:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        line, col = site_anchor["startLine"], site_anchor["startColumn"]
        expr_anchor_node = info.get("anchor_node")
        edge_anc = self._site_anchor(sf, expr_anchor_node) if expr_anchor_node is not None else site_anchor
        if info["mode"] == "bound":
            target: FunctionInfo = info["fn"]
            target_id = self._ensure_function_node(target)
            self._add_role(target, "callback" if role == "callback" else "errback")
            self.callback_symbols.add(target.symbol)
            self.nonplain_symbols.add(target.symbol)
            eid = f"ed:{role}:{req_id}->{target_id}@{edge_anc['path']}:{edge_anc['startLine']}:{edge_anc['startColumn']}"
            self.add_edge(
                {
                    "id": eid,
                    "from": req_id,
                    "to": target_id,
                    "kind": role,
                    "binding": "static",
                    "when": when,
                    "implicitDefault": bool(info.get("implicit")),
                    "anchor": edge_anc,
                    "provenance": self._prov(f"request-{role}"),
                    "certainty": ctx.certainty,
                    "why": f"{'成功响应回调' if role == 'callback' else '失败回调 errback'}（静态绑定）",
                }
            )
            self._enqueue(target, "callback" if role == "callback" else "errback")
            return
        # unbound -> explicit unknown node + diagnostic
        expr_text = info.get("expr") or "<unknown>"
        reason = info.get("reason") or "unresolved_callback"
        uid = self._create_unknown_node(call, role, expr_text, reason, expr_anchor_node)
        eid = f"ed:{role}:{req_id}->{uid}@{edge_anc['path']}:{edge_anc['startLine']}:{edge_anc['startColumn']}"
        self.add_edge(
            {
                "id": eid,
                "from": req_id,
                "to": uid,
                "kind": role,
                "binding": "unbound",
                "when": when,
                "implicitDefault": bool(info.get("implicit")),
                "anchor": edge_anc,
                "provenance": self._prov("unbound-callback"),
                "certainty": "unknown",
                "why": f"{role} 未静态绑定；显式 unknown，不猜测运行目标",
            }
        )
        self.diag(
            "unbound_callback",
            "warning",
            f"{role} 未静态绑定（{reason}）：`{expr_text}`；显式标 unknown，不猜测运行目标",
            sf.path,
            edge_anc,
        )

    # -- walk state helpers -------------------------------------------------

    def _bind_other_name(self, name: str, state: WalkState) -> None:
        state.rebound.add(name)
        state.next_tokens.pop(name, None)
        state.write_handles.discard(name)
        state.dynamic_handles.discard(name)
        state.sqlite_names.pop(name, None)
        state.csv_writers.discard(name)
        state.local_containers.pop(name, None)
        state.request_aliases.pop(name, None)

    def _clear_target(self, target: ast.expr, state: WalkState) -> None:
        if isinstance(target, ast.Name):
            self._bind_other_name(target.id, state)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for e in target.elts:
                self._clear_target(e, state)
        elif isinstance(target, ast.Starred):
            self._clear_target(target.value, state)

    def _classify_handle_expr(self, expr: ast.expr, ctx: Ctx, state: WalkState) -> Optional[tuple[str, Any]]:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        if isinstance(expr, ast.Call):
            canon = self._canonical_call(expr, sf, fn, ctx)
            if canon in _PATH_CTORS:
                return ("path", None)
            if canon in ("builtins.open", "io.open", "codecs.open"):
                mode_expr: Optional[ast.expr] = None
                kw_nodes = {k.arg: k.value for k in expr.keywords if k.arg}
                if len(expr.args) >= 2:
                    mode_expr = expr.args[1]
                elif "mode" in kw_nodes:
                    mode_expr = kw_nodes["mode"]
                if mode_expr is None:
                    return None
                if isinstance(mode_expr, ast.Constant) and isinstance(mode_expr.value, str):
                    if any(ch in mode_expr.value for ch in "wax+"):
                        return ("write_handle", None)
                    return None
                return ("dynamic_handle", None)
            if canon == "sqlite3.connect":
                path_expr = expr.args[0] if expr.args else next((k.value for k in expr.keywords if k.arg in ("database", "db")), None)
                if isinstance(path_expr, ast.Constant) and isinstance(path_expr.value, str):
                    val = path_expr.value
                    if val == ":memory:" or val.startswith("file::memory:") or "mode=memory" in val:
                        return ("sqlite", "memory")
                return ("sqlite", "file")
            if canon == "csv.writer":
                if expr.args and isinstance(expr.args[0], ast.Name) and expr.args[0].id in state.write_handles:
                    return ("csv_writer", None)
                return None
            if isinstance(expr.func, ast.Attribute) and expr.func.attr == "cursor":
                kind = self._sqlite_kind_of_expr(expr.func.value, state)
                if kind is not None:
                    return ("cursor", kind)
        if isinstance(expr, ast.Name) and expr.id in state.sqlite_names:
            return ("sqlite", state.sqlite_names[expr.id])
        return None

    def _sqlite_kind_of_expr(self, expr: ast.expr, state: WalkState) -> Optional[str]:
        if isinstance(expr, ast.Name):
            return state.sqlite_names.get(expr.id)
        if isinstance(expr, ast.Call):
            res = self._classify_handle_expr(expr, Ctx(), state)
            if res and res[0] in ("sqlite", "cursor"):
                return res[1]
        return None

    def _bind_target_value(
        self,
        target: ast.expr,
        value: Optional[ast.expr],
        ctx: Ctx,
        state: WalkState,
        container_kind: Optional[str],
        value_tokens: list[str],
        handle_info: Optional[tuple[str, Any]],
        request_alias: Optional[dict],
    ) -> None:
        if isinstance(target, ast.Name):
            name = target.id
            # every assignment is a store for receiver-rebinding tracking
            state.rebound.add(name)
            # default: clear all tracked provenance for this name
            state.next_tokens.pop(name, None)
            state.write_handles.discard(name)
            state.dynamic_handles.discard(name)
            state.sqlite_names.pop(name, None)
            state.csv_writers.discard(name)
            state.path_names.discard(name)
            state.local_containers.pop(name, None)
            state.request_aliases.pop(name, None)
            if container_kind:
                state.local_containers[name] = ContainerInfo(container_kind, "local", f"local:{name}")
            if value_tokens:
                state.next_tokens[name] = list(value_tokens)
            if handle_info:
                tag, payload = handle_info
                if tag == "write_handle":
                    state.write_handles.add(name)
                elif tag == "dynamic_handle":
                    state.dynamic_handles.add(name)
                elif tag == "sqlite":
                    state.sqlite_names[name] = payload
                elif tag == "cursor":
                    state.sqlite_names[name] = payload
                elif tag == "csv_writer":
                    state.csv_writers.add(name)
                elif tag == "path":
                    state.path_names.add(name)
            if request_alias:
                state.request_aliases[name] = dict(request_alias)
            return
        if isinstance(target, (ast.Tuple, ast.List)):
            for e in target.elts:
                self._clear_target(e, state)
            return
        if isinstance(target, ast.Starred):
            self._clear_target(target.value, state)
            return
        # attribute / subscript targets are not tracked in local state

    # -- memory / persistence detection ------------------------------------

    def _resolve_memory_container(self, expr: ast.expr, ctx: Ctx, state: WalkState) -> Optional[ContainerInfo]:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        if isinstance(expr, ast.Name):
            name = expr.id
            if name in ctx.extra_shadow:
                return None
            if name in state.local_containers:
                return state.local_containers[name]
            if name in fn.static_locals:
                return None
            b = sf.bindings.get(name)
            if b is None:
                return None
            rb = self.resolve_binding(b)
            if isinstance(rb, ContainerInfo):
                return rb
            return None
        if isinstance(expr, ast.Attribute):
            if (
                isinstance(expr.value, ast.Name)
                and fn.self_name is not None
                and expr.value.id == fn.self_name
                and expr.value.id not in ctx.extra_shadow
                and expr.value.id not in state.rebound
                and fn.cls is not None
            ):
                return self.lookup_class_container(fn.cls, expr.attr)
            if isinstance(expr.value, ast.Name):
                b = self._lookup_name_binding(expr.value.id, sf, fn, ctx)
                if b is not None and not isinstance(b, LocalBinding):
                    rb = self.resolve_binding(b)
                    if isinstance(rb, ClassInfo):
                        return self.lookup_class_container(rb, expr.attr)
                    if isinstance(rb, ModuleRef) and rb.module in self.by_module:
                        target_sf = self.by_module[rb.module]
                        trb_raw = target_sf.bindings.get(expr.attr)
                        if trb_raw is not None:
                            trb = self.resolve_binding(trb_raw)
                            if isinstance(trb, ContainerInfo):
                                return trb
        return None

    def _handle_memory_call(self, call: ast.Call, ctx: Ctx, state: WalkState) -> bool:
        if not isinstance(call.func, ast.Attribute):
            return False
        attr = call.func.attr
        if attr not in _MUTATORS:
            return False
        container = self._resolve_memory_container(call.func.value, ctx, state)
        if container is None:
            return False
        self._create_memory_node(call, container, attr, ctx)
        return True

    def _handle_persistence_call(self, call: ast.Call, ctx: Ctx, state: WalkState) -> bool:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        func = call.func
        # pathlib write_text / write_bytes: require receiver to be a proven Path
        if isinstance(func, ast.Attribute) and func.attr in ("write_text", "write_bytes"):
            recv = func.value
            proven_path = False
            if isinstance(recv, ast.Call):
                proven_path = self._canonical_call(recv, sf, fn, ctx) in _PATH_CTORS
            elif isinstance(recv, ast.Name):
                proven_path = recv.id in state.path_names and recv.id not in ctx.extra_shadow
            if proven_path:
                self._create_persistence_node(call, "file", f"pathlib.{func.attr}", ctx)
                return True
            return False
        # <open(write)>.write(...)
        if isinstance(func, ast.Attribute) and func.attr in ("write", "writelines"):
            recv = func.value
            if isinstance(recv, ast.Call):
                h = self._classify_handle_expr(recv, ctx, state)
                if h and h[0] == "write_handle":
                    self._create_persistence_node(call, "file", f"open.{func.attr}", ctx)
                    return True
                if h and h[0] == "dynamic_handle":
                    self.diag(
                        "unproven_persistence",
                        "info",
                        "open() 的 mode 不是字符串字面量；无足够证据，不断言持久化写入",
                        sf.path,
                        self._site_anchor(sf, call),
                    )
                    return True
            if isinstance(recv, ast.Name):
                if recv.id in state.write_handles:
                    self._create_persistence_node(call, "file", f"file.{func.attr}", ctx)
                    return True
                if recv.id in state.dynamic_handles:
                    self.diag(
                        "unproven_persistence",
                        "info",
                        f"`{recv.id}` 来自动态 mode 的 open()；无足够证据，不断言持久化写入",
                        sf.path,
                        self._site_anchor(sf, call),
                    )
                    return True
        # csv writer
        if isinstance(func, ast.Attribute) and func.attr in ("writerow", "writerows"):
            if isinstance(func.value, ast.Name) and func.value.id in state.csv_writers:
                self._create_persistence_node(call, "file", f"csv.{func.attr}", ctx)
                return True
            if isinstance(func.value, ast.Call):
                h = self._classify_handle_expr(func.value, ctx, state)
                if h and h[0] == "csv_writer":
                    self._create_persistence_node(call, "file", f"csv.{func.attr}", ctx)
                    return True
        # json.dump / pickle.dump / marshal.dump
        canon = self._canonical_call(call, sf, fn, ctx)
        if canon in ("json.dump", "pickle.dump", "marshal.dump"):
            kw_nodes = {k.arg: k.value for k in call.keywords if k.arg}
            fp_expr = call.args[1] if len(call.args) >= 2 else kw_nodes.get("fp")
            if isinstance(fp_expr, ast.Name):
                if fp_expr.id in state.write_handles:
                    self._create_persistence_node(call, "file", canon, ctx)
                    return True
                if fp_expr.id in state.dynamic_handles:
                    self.diag(
                        "unproven_persistence",
                        "info",
                        f"`{canon}` 的目标句柄来自动态 mode 的 open()；不断言持久化写入",
                        sf.path,
                        self._site_anchor(sf, call),
                    )
                    return True
        # sqlite execute
        if isinstance(func, ast.Attribute) and func.attr in ("execute", "executemany"):
            kind = self._sqlite_kind_of_expr(func.value, state)
            if kind is not None:
                kw_nodes = {k.arg: k.value for k in call.keywords if k.arg}
                sql_expr = call.args[0] if call.args else kw_nodes.get("sql")
                if isinstance(sql_expr, ast.Constant) and isinstance(sql_expr.value, str):
                    first_word = sql_expr.value.lstrip().split(None, 1)[0].upper() if sql_expr.value.strip() else ""
                    if first_word in _WRITE_SQL:
                        if kind == "memory":
                            container = ContainerInfo("sqlite_memory", "sqlite_memory", "sqlite3.connect(':memory:')")
                            self._create_memory_node(call, container, f"sqlite.{func.attr}", ctx)
                        else:
                            self._create_persistence_node(call, "sqlite", f"sqlite3.{func.attr}", ctx)
                        return True
        return False

    # -- expression / statement walk ---------------------------------------

    def _visit_call_children(self, call: ast.Call, ctx: Ctx, state: WalkState) -> None:
        func = call.func
        if isinstance(func, ast.Attribute):
            if not (isinstance(func.value, ast.Call) and isinstance(func.value.func, ast.Name) and func.value.func.id == "super"):
                self.visit_expr(func.value, ctx, state)
        for a in call.args:
            self.visit_expr(a, ctx, state)
        for k in call.keywords:
            self.visit_expr(k.value, ctx, state)

    def _visit_call(self, call: ast.Call, ctx: Ctx, state: WalkState) -> None:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        func = call.func

        # selector metadata (response.css / response.xpath)
        if isinstance(func, ast.Attribute) and func.attr in ("css", "xpath") and self._receiver_is_response(func.value, ctx, state):
            self._selectors.setdefault(self._fn_node_id(fn), set()).add(call.lineno)

        # explicit "follow on rebound receiver" diagnostic
        if isinstance(func, ast.Attribute) and func.attr == "follow" and self._is_follow_receiver_rebound(func.value, ctx, state):
            self.diag(
                "follow_receiver_rebound",
                "warning",
                f"`{func.value.id}` 在本地被重新绑定/遮蔽；不当作已知 response.follow，不生成请求",
                sf.path,
                self._site_anchor(sf, call),
            )

        api = self._request_api(call, ctx, state)
        if api is not None:
            if not ctx.in_yield:
                self.diag(
                    "request_not_yielded",
                    "info",
                    f"构造了 `{api}` 但没有直接 yield；不生成请求节点/调度边",
                    sf.path,
                    self._site_anchor(sf, call),
                )
            self._visit_call_children(call, ctx, state)
            return

        if self._is_follow_all(call, ctx, state):
            self.diag(
                "unsupported_follow_all",
                "warning",
                "P0 不建模 response.follow_all；不生成请求节点，不猜测调度边",
                sf.path,
                self._site_anchor(sf, call),
            )
            self._visit_call_children(call, ctx, state)
            return

        if self._handle_persistence_call(call, ctx, state):
            self._visit_call_children(call, ctx, state)
            return

        if self._handle_memory_call(call, ctx, state):
            self._visit_call_children(call, ctx, state)
            return

        self._visit_ordinary_call(call, ctx, state)
        self._visit_call_children(call, ctx, state)

    def _visit_ordinary_call(self, call: ast.Call, ctx: Ctx, state: WalkState) -> None:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        func = call.func
        anc = self._site_anchor(sf, call)

        if isinstance(func, ast.Name):
            name = func.id
            if name in ctx.extra_shadow:
                self._unknown_call(call, f"local:{name}", "comprehension_target")
                return
            if name in fn.local_imports:
                rb = self.resolve_binding(fn.local_imports[name])
                self._dispatch_resolved_call(call, rb, anc, ctx)
                return
            if name in fn.static_locals:
                raw = sf.bindings.get(name)
                if isinstance(raw, SymbolRef):
                    module, ename = self._split_external(f"{raw.module}.{raw.name}")
                    if _is_scrapy_request_symbol(module, ename) or _is_scrapy_spider_symbol(module, ename) or _is_scrapy_crawlspider_symbol(module, ename):
                        self.diag(
                            "shadowed_scrapy_name",
                            "warning",
                            f"本地绑定 `{name}` 遮蔽了 Scrapy 名称；不按 Scrapy API 处理",
                            sf.path,
                            self._site_anchor(sf, func),
                        )
                self._unknown_call(call, f"local_call:{name}", "local_binding")
                return
            b = sf.bindings.get(name)
            if b is None:
                if name in BUILTIN_NAMES:
                    return
                if sf.star_import:
                    self._unknown_call(call, name, "possible_star_import")
                else:
                    self._unknown_call(call, name, "unknown_name")
                return
            rb = self.resolve_binding(b)
            self._dispatch_resolved_call(call, rb, anc, ctx)
            return

        if isinstance(func, ast.Attribute):
            # self.method(...)
            if (
                isinstance(func.value, ast.Name)
                and fn.self_name is not None
                and func.value.id == fn.self_name
                and func.value.id not in ctx.extra_shadow
                and func.value.id not in state.rebound
                and fn.cls is not None
            ):
                target = self.lookup_method(fn.cls, func.attr)
                if target is not None:
                    self._emit_project_call(call, target, anc, ctx)
                    return
                if func.attr in _KNOWN_SPIDER_EXTERNAL_METHODS:
                    return
                self._unknown_call(call, f"self.{func.attr}", "self_method_not_found")
                return
            # super().method(...)
            if (
                isinstance(func.value, ast.Call)
                and isinstance(func.value.func, ast.Name)
                and func.value.func.id == "super"
                and fn.cls is not None
                and "super" not in fn.static_locals
            ):
                for base in fn.cls.project_bases:
                    target = self.lookup_method(base, func.attr)
                    if target is not None:
                        self._emit_project_call(call, target, anc, ctx)
                        return
                if func.attr in _KNOWN_SPIDER_EXTERNAL_METHODS:
                    return
                self._unknown_call(call, f"super().{func.attr}", "super_method_not_found")
                return
            rb = self._resolve_expr_symbol(func, sf, fn, ctx)
            if isinstance(rb, FunctionInfo):
                self._emit_project_call(call, rb, anc, ctx)
                return
            if isinstance(rb, ClassInfo):
                self.diag(
                    "class_construction_untracked",
                    "info",
                    f"构造项目类 `{rb.sf.module}:{rb.qualname}`；P0 不跟踪实例方法调用",
                    sf.path,
                    anc,
                )
                return
            if isinstance(rb, UnresolvedSymbol):
                target = f"{rb.module}.{rb.name}" if rb.module else rb.name
                self._unknown_call(call, _unparse(func), "unresolved_module_symbol", detail=target)
                return
            if isinstance(rb, (Ambiguous, OtherBinding)):
                self._unknown_call(call, _unparse(func), rb.reason)
                return
            # external library / object method: not a project call, ignore
            return

        # call on arbitrary expression (e.g., get_client().fetch())
        return

    def _dispatch_resolved_call(self, call: ast.Call, rb: Any, anc: dict, ctx: Ctx) -> None:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        name = _unparse(call.func)
        if isinstance(rb, FunctionInfo):
            self._emit_project_call(call, rb, anc, ctx)
            return
        if isinstance(rb, ClassInfo):
            self.diag(
                "class_construction_untracked",
                "info",
                f"构造项目类 `{rb.sf.module}:{rb.qualname}`；P0 不跟踪实例方法调用",
                sf.path,
                anc,
            )
            return
        if isinstance(rb, (SymbolRef, ModuleRef)):
            return
        if isinstance(rb, UnresolvedSymbol):
            target = f"{rb.module}.{rb.name}" if rb.module else rb.name
            self._unknown_call(call, name, "unresolved_import_symbol", detail=target)
            return
        if isinstance(rb, Ambiguous):
            self._unknown_call(call, name, rb.reason)
            return
        if isinstance(rb, OtherBinding):
            self._unknown_call(call, name, rb.reason)
            return
        if isinstance(rb, (ContainerInfo, LocalBinding)):
            self._unknown_call(call, name, "not_callable")
            return

    def _emit_project_call(self, call: ast.Call, target: FunctionInfo, anc: dict, ctx: Ctx) -> None:
        fn = self._cur
        assert fn is not None
        caller_id = self._fn_node_id(fn)
        target_id = self._ensure_function_node(target)
        self._add_role(target, "called")
        eid = f"ed:call:{caller_id}->{target_id}@{anc['path']}:{anc['startLine']}:{anc['startColumn']}"
        self.add_edge(
            {
                "id": eid,
                "from": caller_id,
                "to": target_id,
                "kind": "call",
                "binding": "static",
                "anchor": anc,
                "provenance": self._prov("function-call"),
                "certainty": ctx.certainty,
                "guards": self._copy_guards(ctx),
                "why": "普通函数/方法调用（非 scheduler）",
            }
        )
        self._enqueue(target, "plain")

    def _unknown_call(self, call: ast.Call, expr_text: str, reason: str, detail: Optional[str] = None) -> None:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        anc = self._site_anchor(sf, call)
        caller_id = self._fn_node_id(fn)
        uid = self._create_unknown_node(call, "call", expr_text, reason, call.func)
        eid = f"ed:call:{caller_id}->{uid}@{anc['path']}:{anc['startLine']}:{anc['startColumn']}"
        self.add_edge(
            {
                "id": eid,
                "from": caller_id,
                "to": uid,
                "kind": "call",
                "binding": "unbound",
                "anchor": anc,
                "provenance": self._prov("unresolved-call"),
                "certainty": "unknown",
                "why": f"调用目标未静态绑定（{reason}）；显式 unknown，不猜测",
            }
        )
        suffix = f" -> {detail}" if detail else ""
        self.diag(
            "unresolved_call",
            "warning",
            f"调用 `{expr_text}` 未静态绑定（{reason}{suffix}）；显式 unknown，不生成猜测边",
            sf.path,
            self._site_anchor(sf, call.func),
        )

    def visit_expr(self, expr: Optional[ast.expr], ctx: Ctx, state: WalkState) -> None:
        if expr is None:
            return
        if isinstance(expr, ast.Yield):
            self._handle_yield(expr, ctx, state)
            return
        if isinstance(expr, ast.YieldFrom):
            self._handle_yield_from(expr, ctx, state)
            return
        if isinstance(expr, ast.Call):
            self._visit_call(expr, ctx, state)
            return
        if isinstance(expr, ast.Lambda):
            fn = self._cur
            assert fn is not None
            self.diag(
                "unsupported_nested_scope",
                "info",
                "lambda 函数体未分析（不支持嵌套作用域）",
                fn.sf.path,
                self._site_anchor(fn.sf, expr),
            )
            return
        if isinstance(expr, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            self._visit_comprehension(expr, ctx, state)
            return
        if isinstance(expr, ast.NamedExpr):
            self.visit_expr(expr.value, ctx, state)
            if isinstance(expr.target, ast.Name):
                self._bind_other_name(expr.target.id, state)
            return
        if isinstance(expr, ast.BoolOp):
            self.visit_expr(expr.values[0], ctx, state)
            sc_ctx = ctx.short_circuit(_unparse(expr, 120), expr.lineno)
            for v in expr.values[1:]:
                self.visit_expr(v, sc_ctx, state)
            return
        if isinstance(expr, ast.IfExp):
            self.visit_expr(expr.test, ctx, state)
            sc_ctx = ctx.short_circuit(_unparse(expr.test, 120), expr.lineno)
            self.visit_expr(expr.body, sc_ctx, state)
            self.visit_expr(expr.orelse, sc_ctx, state)
            return
        if isinstance(expr, ast.Attribute):
            self.visit_expr(expr.value, ctx, state)
            return
        if isinstance(expr, ast.Subscript):
            self.visit_expr(expr.value, ctx, state)
            self.visit_expr(expr.slice, ctx, state)
            return
        if isinstance(expr, ast.Slice):
            self.visit_expr(expr.lower, ctx, state)
            self.visit_expr(expr.upper, ctx, state)
            self.visit_expr(expr.step, ctx, state)
            return
        if isinstance(expr, ast.BinOp):
            self.visit_expr(expr.left, ctx, state)
            self.visit_expr(expr.right, ctx, state)
            return
        if isinstance(expr, ast.UnaryOp):
            self.visit_expr(expr.operand, ctx, state)
            return
        if isinstance(expr, ast.Compare):
            self.visit_expr(expr.left, ctx, state)
            for c in expr.comparators:
                self.visit_expr(c, ctx, state)
            return
        if isinstance(expr, ast.JoinedStr):
            for v in expr.values:
                self.visit_expr(v, ctx, state)
            return
        if isinstance(expr, ast.FormattedValue):
            self.visit_expr(expr.value, ctx, state)
            self.visit_expr(expr.format_spec, ctx, state)
            return
        if isinstance(expr, ast.Starred):
            self.visit_expr(expr.value, ctx, state)
            return
        if isinstance(expr, ast.Await):
            if self._native_async_start_active():
                fn = self._cur
                assert fn is not None
                self._await_seq += 1
                self._last_await_line = getattr(expr, "lineno", self._last_await_line)
                self.diag(
                    "async_await_unmodeled",
                    "info",
                    "async start 中的普通 await 未建模；不声称 awaited 请求已发送，其后路径按条件/不确定处理",
                    fn.sf.path,
                    self._site_anchor(fn.sf, expr),
                )
            self.visit_expr(expr.value, ctx, state)
            return
        if isinstance(expr, ast.Dict):
            for k in expr.keys:
                self.visit_expr(k, ctx, state)
            for v in expr.values:
                self.visit_expr(v, ctx, state)
            return
        if isinstance(expr, (ast.List, ast.Tuple, ast.Set)):
            for e in expr.elts:
                self.visit_expr(e, ctx, state)
            return
        if isinstance(expr, (ast.Constant, ast.Name)):
            return
        for child in ast.iter_child_nodes(expr):
            if isinstance(child, ast.expr):
                self.visit_expr(child, ctx, state)

    def _visit_comprehension(self, expr: ast.AST, ctx: Ctx, state: WalkState) -> None:
        gens = getattr(expr, "generators", [])
        targets: set[str] = set()
        for g in gens:
            for n in ast.walk(g.target):
                if isinstance(n, ast.Name):
                    targets.add(n.id)
        comp_shadow = ctx.extra_shadow | frozenset(targets)
        guard = {"kind": "comprehension", "expr": _unparse(expr, 120), "line": getattr(expr, "lineno", 1)}
        body_ctx = Ctx(
            guards=ctx.guards + (guard,),
            certainty=_branch_certainty(ctx.certainty),
            extra_shadow=comp_shadow,
            in_try=ctx.in_try,
            in_yield=ctx.in_yield,
        )
        for i, g in enumerate(gens):
            self.visit_expr(g.iter, ctx if i == 0 else body_ctx, state)
            for cond in g.ifs:
                self.visit_expr(cond, body_ctx, state)
        if isinstance(expr, ast.DictComp):
            self.visit_expr(expr.key, body_ctx, state)
            self.visit_expr(expr.value, body_ctx, state)
        else:
            self.visit_expr(getattr(expr, "elt", None), body_ctx, state)

    def _handle_yield_from(self, ynode: ast.YieldFrom, ctx: Ctx, state: WalkState) -> None:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        val = ynode.value
        if isinstance(val, ast.Call) and self._is_follow_all(val, ctx, state):
            self.diag(
                "unsupported_follow_all",
                "warning",
                "P0 不建模 `yield from response.follow_all(...)`；不生成请求节点",
                sf.path,
                self._site_anchor(sf, ynode),
            )
            self._visit_call_children(val, ctx.with_in_yield(), state)
            return
        if isinstance(val, ast.Call) and self._request_api(val, ctx, state) is not None:
            self.diag(
                "unsupported_yield_from",
                "warning",
                "`yield from` 请求构造未被建模；不猜测调度边",
                sf.path,
                self._site_anchor(sf, ynode),
            )
            self._visit_call_children(val, ctx.with_in_yield(), state)
            return
        self.diag(
            "unsupported_yield_from",
            "info",
            "`yield from` 委托未分析其产出；只按普通调用处理被委托表达式",
            sf.path,
            self._site_anchor(sf, ynode),
        )
        if isinstance(val, ast.Call):
            self.visit_expr(val, ctx.with_in_yield(), state)
        else:
            self.visit_expr(val, ctx.with_in_yield(), state)

    def _handle_yield(self, ynode: ast.Yield, ctx: Ctx, state: WalkState) -> None:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        expr = ynode.value
        if expr is None:
            self._create_yield_item(ynode, None, ctx)
            return
        if isinstance(expr, ast.Call):
            api = self._request_api(expr, ctx, state)
            if api is not None:
                if self._cur_role == "plain":
                    self.diag(
                        "request_yielded_outside_callback_context",
                        "info",
                        f"`{api}` 在普通函数/助手上下文中被 yield；不证明会到达 Scrapy 引擎，不生成调度边",
                        sf.path,
                        self._site_anchor(sf, expr),
                        _suppress_if_nonplain=True,
                        _symbol=fn.symbol,
                    )
                    self._visit_call_children(expr, ctx, state)
                    return
                if fn.is_async and not self._native_async_start_active():
                    self.diag(
                        "async_yield_unsupported",
                        "warning",
                        "async 函数中的 yield 请求未建模（P0 不支持异步爬虫语义）；不生成调度边",
                        sf.path,
                        self._site_anchor(sf, expr),
                    )
                    self._visit_call_children(expr, ctx, state)
                    return
                req_ctx = ctx
                if self._native_async_start_active():
                    await_line = _last_own_scope_await_line(expr)
                    if await_line is not None:
                        req_ctx = self._with_await_guard(ctx, await_line)
                self._create_request(expr, api, req_ctx, state)
                self._visit_call_children(expr, ctx, state)
                return
            if self._is_follow_all(expr, ctx, state):
                self.diag(
                    "unsupported_follow_all",
                    "warning",
                    "P0 不建模 response.follow_all；不生成请求节点",
                    sf.path,
                    self._site_anchor(sf, expr),
                )
                self._visit_call_children(expr, ctx, state)
                return
        if isinstance(expr, ast.Name) and expr.id in state.request_aliases:
            self.diag(
                "indirect_request_yield_unsupported",
                "warning",
                f"yield 的 `{expr.id}` 是先前构造后存入变量的请求；P0 只支持直接 yield 请求构造，不生成调度边",
                sf.path,
                self._site_anchor(sf, expr),
            )
            return
        # ordinary yielded value (item/dict/none etc.)
        self._create_yield_item(ynode, expr, ctx)
        self.visit_expr(expr, ctx.with_in_yield(), state)

    def _block_terminator_kind(self, stmts: list[ast.stmt]) -> Optional[str]:
        if not stmts:
            return None
        last = stmts[-1]
        if isinstance(last, ast.Return):
            return "return"
        if isinstance(last, ast.Raise):
            return "raise"
        if isinstance(last, ast.Continue):
            return "continue"
        if isinstance(last, ast.Break):
            return "break"
        if isinstance(last, ast.If):
            b = self._block_terminator_kind(last.body)
            o = self._block_terminator_kind(last.orelse)
            return b if b == o and b is not None else "exit"
        if isinstance(last, ast.Try) or (hasattr(ast, "TryStar") and isinstance(last, ast.TryStar)):
            if self._block_terminator_kind(last.finalbody):
                return self._block_terminator_kind(last.finalbody)
            return "exit"
        return "exit"

    def _mark_unreachable(self, stmts: list[ast.stmt], reason: str) -> None:
        if not stmts:
            return
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        self.diag(
            "unreachable_code",
            "info",
            f"不可达代码（{reason}）；{len(stmts)} 条语句未分析，不生成节点/边",
            sf.path,
            self._site_anchor(sf, stmts[0]),
        )

    def walk_block(self, stmts: list[ast.stmt], ctx: Ctx, state: WalkState) -> bool:
        cur_ctx = ctx
        may_fall = True
        for idx, st in enumerate(stmts):
            self._last_if_exit = None
            await_before = self._await_seq
            falls = self._walk_stmt(st, cur_ctx, state)
            cur_ctx = self._weaken_after_await(cur_ctx, await_before)
            if isinstance(st, ast.If) and not st.orelse and self._last_if_exit is not None:
                exit_kind, test_text = self._last_if_exit
                guard = {
                    "kind": "early_exit",
                    "expr": test_text,
                    "exit": exit_kind,
                    "line": st.lineno,
                }
                cur_ctx = cur_ctx.with_guard(guard)
            if not falls:
                may_fall = False
                rest = stmts[idx + 1 :]
                if rest:
                    self._mark_unreachable(rest, "位于 return/raise/continue/break 之后")
                break
        return may_fall

    def _walk_stmt(self, st: ast.stmt, ctx: Ctx, state: WalkState) -> bool:
        fn = self._cur
        assert fn is not None
        sf = fn.sf

        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            self.diag(
                "unsupported_nested_scope",
                "info",
                f"嵌套定义 `{st.name}` 未分析（不支持嵌套作用域）",
                sf.path,
                self._site_anchor(sf, st),
            )
            return True

        if isinstance(st, ast.Return):
            self.visit_expr(st.value, ctx, state)
            return False
        if isinstance(st, ast.Raise):
            self.visit_expr(st.exc, ctx, state)
            self.visit_expr(st.cause, ctx, state)
            return False
        if isinstance(st, (ast.Continue, ast.Break)):
            return False
        if isinstance(st, ast.Pass):
            return True
        if isinstance(st, (ast.Global, ast.Nonlocal, ast.Import, ast.ImportFrom)):
            return True
        if isinstance(st, ast.Expr):
            self.visit_expr(st.value, ctx, state)
            return True
        if isinstance(st, ast.Assert):
            self.visit_expr(st.test, ctx, state)
            self.visit_expr(st.msg, ctx, state)
            return True
        if isinstance(st, ast.Delete):
            for t in st.targets:
                self._clear_target(t, state)
                if isinstance(t, ast.Subscript):
                    cont = self._resolve_memory_container(t.value, ctx, state)
                    if cont is not None:
                        self._create_memory_node_for_stmt(st, cont, "del_item", ctx)
            return True
        if isinstance(st, ast.Assign):
            self._walk_assign(st, ctx, state)
            return True
        if isinstance(st, ast.AnnAssign):
            if st.value is not None:
                self.visit_expr(st.value, ctx, state)
                self._apply_assignment_binding([st.target], st.value, ctx, state)
            return True
        if isinstance(st, ast.AugAssign):
            self.visit_expr(st.value, ctx, state)
            if isinstance(st.target, ast.Name):
                cont = self._resolve_memory_container(st.target, ctx, state)
                if cont is not None:
                    self._create_memory_node_for_stmt(st, cont, "+=", ctx)
                state.rebound.add(st.target.id)
                state.request_aliases.pop(st.target.id, None)
            elif isinstance(st.target, ast.Attribute):
                cont = self._resolve_memory_container(st.target, ctx, state)
                if cont is not None:
                    self._create_memory_node_for_stmt(st, cont, "+=", ctx)
            return True
        if isinstance(st, ast.If):
            return self._walk_if(st, ctx, state)
        if isinstance(st, (ast.For, ast.AsyncFor)):
            return self._walk_for(st, ctx, state)
        if isinstance(st, ast.While):
            return self._walk_while(st, ctx, state)
        if isinstance(st, ast.With):
            return self._walk_with(st, ctx, state)
        if isinstance(st, ast.AsyncWith):
            return self._walk_with(st, ctx, state)
        if isinstance(st, ast.Try) or (hasattr(ast, "TryStar") and isinstance(st, ast.TryStar)):
            return self._walk_try(st, ctx, state)
        if hasattr(ast, "Match") and isinstance(st, ast.Match):
            return self._walk_match(st, ctx, state)
        # unknown statement: visit child expressions conservatively
        for child in ast.iter_child_nodes(st):
            if isinstance(child, ast.expr):
                self.visit_expr(child, ctx, state)
        return True

    def _create_memory_node_for_stmt(self, st: ast.AST, container: ContainerInfo, api: str, ctx: Ctx) -> None:
        # wrap a non-Call statement anchor into the same memory node shape
        fn = self._cur
        assert fn is not None
        fn_id = self._fn_node_id(fn)
        sf = fn.sf
        anc = self._site_anchor(sf, st)
        nid = f"mem:{sf.path}:{fn.qualname}@{anc['startLine']}:{anc['startColumn']}"
        self.add_node(
            {
                "id": nid,
                "kind": "memory_write",
                "title": "内存写入 · " + container.qualified_name,
                "symbol": None,
                "container": container.qualified_name,
                "containerKind": container.kind,
                "containerScope": container.scope,
                "api": api,
                "persistent": False,
                "path": sf.path,
                "anchor": anc,
                "provenance": self._prov("in-memory-container-mutation"),
                "certainty": ctx.certainty,
                "uncertainty": self._uncertainty_from_ctx(ctx),
                "guards": self._copy_guards(ctx),
                "why": "仅证明对内存容器的修改；无持久化证据，不声称入库",
            }
        )
        eid = f"ed:memory_write:{fn_id}->{nid}@{anc['path']}:{anc['startLine']}:{anc['startColumn']}"
        self.add_edge(
            {
                "id": eid,
                "from": fn_id,
                "to": nid,
                "kind": "memory_write",
                "binding": "static",
                "anchor": anc,
                "provenance": self._prov("memory-mutation"),
                "certainty": ctx.certainty,
                "why": "写入内存容器；persistent=false",
            }
        )

    def _walk_assign(self, st: ast.Assign, ctx: Ctx, state: WalkState) -> None:
        fn = self._cur
        assert fn is not None
        value = st.value
        # request bound into variable (unsupported explicitly)
        if isinstance(value, ast.Call):
            api = self._request_api(value, ctx, state)
            if api is not None:
                if len(st.targets) == 1 and isinstance(st.targets[0], ast.Name):
                    anc = self._site_anchor(fn.sf, value)
                    self.diag(
                        "indirect_request_unsupported",
                        "info",
                        f"`{api}` 构造结果存入变量 `{st.targets[0].id}`；P0 只建模直接 yield 请求构造，若后续 yield 该变量也不会调度",
                        fn.sf.path,
                        anc,
                    )
                    self._visit_call_children(value, ctx, state)
                    alias = {"line": value.lineno, "column": anc["startColumn"], "api": api}
                    state.rebound.add(st.targets[0].id)
                    state.next_tokens.pop(st.targets[0].id, None)
                    state.write_handles.discard(st.targets[0].id)
                    state.dynamic_handles.discard(st.targets[0].id)
                    state.sqlite_names.pop(st.targets[0].id, None)
                    state.csv_writers.discard(st.targets[0].id)
                    state.path_names.discard(st.targets[0].id)
                    state.local_containers.pop(st.targets[0].id, None)
                    state.request_aliases[st.targets[0].id] = alias
                    return
        self.visit_expr(value, ctx, state)
        self._apply_assignment_binding(st.targets, value, ctx, state)

    def _apply_assignment_binding(self, targets: list[ast.expr], value: ast.expr, ctx: Ctx, state: WalkState) -> None:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        value_tokens = _dedup(self._token_basis_from_expr(value, state))
        container_kind = self._container_expr_kind(value, sf, fn, ctx) if len(targets) == 1 and isinstance(targets[0], ast.Name) else None
        handle_info = self._classify_handle_expr(value, ctx, state) if len(targets) == 1 and isinstance(targets[0], ast.Name) else None
        for t in targets:
            # subscript assignment into known memory container
            if isinstance(t, ast.Subscript):
                cont = self._resolve_memory_container(t.value, ctx, state)
                if cont is not None:
                    self._create_memory_node_for_stmt(t, cont, "item_assign", ctx)
            self._bind_target_value(
                t,
                value,
                ctx,
                state,
                container_kind if isinstance(t, ast.Name) else None,
                value_tokens if isinstance(t, ast.Name) else [],
                handle_info if isinstance(t, ast.Name) else None,
                None,
            )

    def _walk_if(self, st: ast.If, ctx: Ctx, state: WalkState) -> bool:
        await_before = self._await_seq
        self.visit_expr(st.test, ctx, state)
        test_ctx = self._weaken_after_await(ctx, await_before)
        truth = _const_truth(st.test)
        test_text = _unparse(st.test, 160)
        if truth is True:
            self._mark_unreachable(st.orelse, "常量真 if 分支的 else 分支")
            return self.walk_block(st.body, test_ctx, state)
        if truth is False:
            self._mark_unreachable(st.body, "常量假 if 分支")
            return self.walk_block(st.orelse, test_ctx, state)
        pre = state.copy()
        body_ctx = test_ctx.branch({"kind": "if", "expr": test_text, "line": st.lineno})
        body_state = pre.copy()
        body_falls = self.walk_block(st.body, body_ctx, body_state)
        if not st.orelse and not body_falls:
            # `if cond: continue/return/raise/break` filters the rest of this block
            exit_kind = self._block_terminator_kind(st.body)
            if exit_kind in ("continue", "break", "return", "raise", "exit"):
                self._last_if_exit = (exit_kind, test_text)
        branches: list[WalkState] = []
        if body_falls:
            branches.append(body_state)
        if st.orelse:
            else_ctx = test_ctx.branch({"kind": "else", "expr": test_text, "line": st.lineno})
            else_state = pre.copy()
            else_falls = self.walk_block(st.orelse, else_ctx, else_state)
            if else_falls:
                branches.append(else_state)
        else:
            branches.append(pre.copy())
        merged = WalkState.merge(pre, branches)
        self._replace_state(state, merged)
        return bool(branches)

    def _replace_state(self, target: WalkState, src: WalkState) -> None:
        target.rebound = src.rebound
        target.next_tokens = src.next_tokens
        target.write_handles = src.write_handles
        target.dynamic_handles = src.dynamic_handles
        target.sqlite_names = src.sqlite_names
        target.csv_writers = src.csv_writers
        target.path_names = src.path_names
        target.local_containers = src.local_containers
        target.request_aliases = src.request_aliases

    def _walk_for(self, st: ast.AST, ctx: Ctx, state: WalkState) -> bool:
        fn = self._cur
        if isinstance(st, ast.AsyncFor) and self._native_async_start_active():
            assert fn is not None
            self.diag(
                "async_for_unmodeled",
                "info",
                "async for 的异步迭代语义未建模；循环体产出按条件/不确定处理，不声称请求已发送",
                fn.sf.path,
                self._site_anchor(fn.sf, st),
            )
        await_before = self._await_seq
        self.visit_expr(st.iter, ctx, state)
        loop_ctx = self._weaken_after_await(ctx, await_before)
        pre = state.copy()
        label = "async for" if isinstance(st, ast.AsyncFor) else "for"
        guard = {
            "kind": "async_for" if isinstance(st, ast.AsyncFor) else "for",
            "expr": _clip(f"{_unparse(st.target, 40)} in {_unparse(st.iter, 100)}", 160),
            "line": st.lineno,
        }
        body_ctx = loop_ctx.branch(guard)
        body_state = pre.copy()
        # loop target binding happens each iteration
        target = st.target
        self._clear_target(target, body_state)
        self.walk_block(st.body, body_ctx, body_state)
        merged = WalkState.merge(pre, [pre.copy(), body_state])
        self._replace_state(state, merged)
        if st.orelse:
            else_ctx = loop_ctx.branch({"kind": "else", "expr": label, "line": st.lineno})
            self.walk_block(st.orelse, else_ctx, state)
        return True

    def _walk_while(self, st: ast.While, ctx: Ctx, state: WalkState) -> bool:
        await_before = self._await_seq
        self.visit_expr(st.test, ctx, state)
        while_ctx = self._weaken_after_await(ctx, await_before)
        truth = _const_truth(st.test)
        if truth is False:
            self._mark_unreachable(st.body, "常量假 while 条件")
            if st.orelse:
                self.walk_block(st.orelse, while_ctx, state)
            return True
        pre = state.copy()
        guard = {"kind": "while", "expr": _unparse(st.test, 160), "line": st.lineno}
        body_ctx = while_ctx.branch(guard)
        body_state = pre.copy()
        self.walk_block(st.body, body_ctx, body_state)
        merged = WalkState.merge(pre, [pre.copy(), body_state])
        self._replace_state(state, merged)
        if st.orelse:
            else_ctx = while_ctx.branch({"kind": "else", "expr": _unparse(st.test, 120), "line": st.lineno})
            self.walk_block(st.orelse, else_ctx, state)
        return True

    def _walk_with(self, st: ast.AST, ctx: Ctx, state: WalkState) -> bool:
        fn = self._cur
        active = self._native_async_start_active()
        if isinstance(st, ast.AsyncWith) and active:
            assert fn is not None
            self.diag(
                "async_with_unmodeled",
                "info",
                "async with 的异步进入/退出语义未建模；块内产出按条件/不确定处理，不声称请求已发送",
                fn.sf.path,
                self._site_anchor(fn.sf, st),
            )
        await_before = self._await_seq
        for item in st.items:
            self.visit_expr(item.context_expr, ctx, state)
            info = self._classify_handle_expr(item.context_expr, ctx, state)
            if item.optional_vars is not None:
                if isinstance(item.optional_vars, ast.Name):
                    self._bind_target_value(item.optional_vars, None, ctx, state, None, [], info, None)
                else:
                    self._clear_target(item.optional_vars, state)
        body_ctx = self._weaken_after_await(ctx, await_before)
        if isinstance(st, ast.AsyncWith) and active:
            body_ctx = body_ctx.branch({"kind": "async_with", "line": st.lineno})
        return self.walk_block(st.body, body_ctx, state)

    def _walk_try(self, st: ast.AST, ctx: Ctx, state: WalkState) -> bool:
        fn = self._cur
        assert fn is not None
        sf = fn.sf
        self.diag(
            "try_except_weakened",
            "info",
            "try/except 控制流弱化为 possible（可能而非必达）；不推断动态重试",
            sf.path,
            self._site_anchor(sf, st),
        )
        pre = state.copy()
        body_ctx = ctx.try_ctx({"kind": "try", "line": st.lineno})
        body_state = pre.copy()
        body_falls = self.walk_block(st.body, body_ctx, body_state)
        branches: list[WalkState] = []
        if body_falls:
            branches.append(body_state)
        for h in st.handlers:
            htype = _unparse(h.type, 80) if h.type is not None else "Exception"
            h_ctx = ctx.try_ctx({"kind": "except", "expr": htype, "line": h.lineno})
            h_state = pre.copy()
            if h.name:
                self._bind_other_name(h.name, h_state)
            h_falls = self.walk_block(h.body, h_ctx, h_state)
            if h_falls:
                branches.append(h_state)
        if st.orelse and body_falls:
            o_ctx = Ctx(
                guards=ctx.guards + ({"kind": "try_else", "line": st.lineno},),
                certainty="possible" if ctx.certainty == "definite" else ctx.certainty,
                extra_shadow=ctx.extra_shadow,
                in_try=True,
                in_yield=ctx.in_yield,
            )
            o_state = body_state.copy()
            o_falls = self.walk_block(st.orelse, o_ctx, o_state)
            if o_falls:
                branches.append(o_state)
        merged = WalkState.merge(pre, branches)
        self._replace_state(state, merged)
        may_fall = bool(branches)
        if st.finalbody:
            f_ctx = ctx.with_guard({"kind": "finally", "line": st.lineno})
            f_falls = self.walk_block(st.finalbody, f_ctx, state)
            if not f_falls:
                may_fall = False
        return may_fall

    def _walk_match(self, st: Any, ctx: Ctx, state: WalkState) -> bool:
        self.visit_expr(st.subject, ctx, state)
        pre = state.copy()
        branches: list[WalkState] = [pre.copy()]  # no case may match
        for case in st.cases:
            guard = {"kind": "match_case", "expr": _unparse(case.pattern, 100), "line": case.pattern.lineno}
            case_ctx = ctx.branch(guard)
            case_state = pre.copy()
            for nm in _match_pattern_names(case.pattern):
                self._bind_other_name(nm, case_state)
            if case.guard is not None:
                guard_ctx = case_ctx.short_circuit(_unparse(case.guard, 100), case.pattern.lineno)
                self.visit_expr(case.guard, guard_ctx, case_state)
            if self.walk_block(case.body, case_ctx, case_state):
                branches.append(case_state)
        merged = WalkState.merge(pre, branches)
        self._replace_state(state, merged)
        return True

    # -- worklist -----------------------------------------------------------

    def _enqueue(self, fn: FunctionInfo, role: str) -> None:
        key = (fn.symbol, role)
        if key in self._queued or key in self._analyzed:
            return
        self._queued.add(key)
        self.worklist.append((fn, role))

    def _reset_cur(self, fn: FunctionInfo, role: str) -> None:
        self._cur = fn
        self._cur_role = role
        if role == "callback":
            self._cur_response_param = fn.structural_response_param
        elif role == "plain":
            self._cur_response_param = fn.structural_response_param
        else:
            self._cur_response_param = None
        self._cur_self_name = fn.self_name

    def analyze_function(self, fn: FunctionInfo, role: str) -> None:
        self._reset_cur(fn, role)
        self._await_seq = 0
        self._last_await_line = 0
        modeled_async_start = role == "start" and self._is_async_generator_start(fn)
        if fn.is_async and role in ("callback", "start", "errback") and not modeled_async_start:
            self.diag(
                "async_callback_unsupported",
                "warning",
                f"async 函数 `{fn.qualname}` 的爬虫回调语义未建模（P0 仅支持同步 Spider）；仍做普通调用/存储扫描",
                fn.sf.path,
                self._site_anchor(fn.sf, fn.node),
            )
        ctx = Ctx()
        if role == "plain":
            ctx = Ctx(certainty="definite")
        state = WalkState()
        self.walk_block(fn.node.body, ctx, state)  # type: ignore[attr-defined]

    def run(self) -> None:
        self.build_bindings()
        self.resolve_class_graph()
        self.build_entries()
        # ensure all entry nodes exist upfront
        for fn in self.all_functions.values():
            if fn.symbol in self.entry_symbols:
                self._ensure_function_node(fn)
        idx = 0
        while idx < len(self.worklist):
            fn, role = self.worklist[idx]
            idx += 1
            key = (fn.symbol, role)
            if key in self._analyzed:
                continue
            self._analyzed.add(key)
            self._queued.discard(key)
            self.analyze_function(fn, role)
        self._cur = None

    # -- finalization -------------------------------------------------------

    def finalize(self, status: str, extra_diags: list[dict], stats: dict) -> dict:
        nodes_out: list[dict] = []
        for nid in sorted(self.nodes):
            node = dict(self.nodes[nid])
            if node["kind"] in ("entry", "function"):
                node["roles"] = sorted(self._roles.get(nid, set()))
                sels = self._selectors.get(nid)
                if sels:
                    node["selectors"] = sorted(sels)
            node.pop("_symbol", None)
            nodes_out.append(node)
        edges_out = [dict(self.edges[eid]) for eid in sorted(self.edges)]
        diags: list[dict] = []
        seen_keys: set[tuple] = set()
        for d in list(extra_diags) + list(self.diags):
            if d.get("_suppress_if_nonplain") and d.get("_symbol") in self.nonplain_symbols:
                continue
            d2 = {k: v for k, v in d.items() if not str(k).startswith("_")}
            key = (
                d2.get("code"),
                d2.get("severity"),
                d2.get("path"),
                (d2.get("anchor") or {}).get("startLine"),
                (d2.get("anchor") or {}).get("startColumn"),
                d2.get("message"),
            )
            if key in seen_keys:
                continue
            seen_keys.add(key)
            diags.append(d2)

        def _diag_sort_key(d: dict) -> tuple:
            anc = d.get("anchor") or {}
            return (
                str(d.get("path") or ""),
                int(anc.get("startLine") or 0),
                int(anc.get("startColumn") or 0),
                str(d.get("code") or ""),
                str(d.get("message") or ""),
            )

        diags.sort(key=_diag_sort_key)
        has_error = any(d.get("severity") == "error" for d in diags)
        ok = status == "complete" and not has_error
        return {
            "schemaVersion": SCHEMA_VERSION,
            "versionId": self.version_id,
            "mode": MODE,
            "columnUnit": COLUMN_UNIT,
            "lineBase": LINE_BASE,
            "columnBase": COLUMN_BASE,
            "status": status,
            "ok": ok,
            "nodes": nodes_out,
            "edges": edges_out,
            "diagnostics": diags,
            "limits": {
                "maxFiles": MAX_FILES,
                "maxTotalBytes": MAX_TOTAL_BYTES,
                "maxAstNodes": MAX_AST_NODES,
                "maxPathLength": MAX_PATH_LENGTH,
                "maxVersionIdLength": MAX_VERSION_ID_LENGTH,
            },
            "stats": {
                "fileCount": stats.get("fileCount", 0),
                "parsedFileCount": stats.get("parsedFileCount", 0),
                "byteCount": stats.get("byteCount", 0),
                "astNodeCount": stats.get("astNodeCount", 0),
                "nodeCount": len(nodes_out),
                "edgeCount": len(edges_out),
                "diagnosticCount": len(diags),
            },
        }


# ---------------------------------------------------------------------------
# Input validation and top-level analyze()
# ---------------------------------------------------------------------------

def _validate_version_id(version_id: Any) -> Optional[dict]:
    if not isinstance(version_id, str):
        return {"code": "invalid_version_id", "severity": "error", "message": "version_id 必须是字符串"}
    if not version_id or not version_id.strip():
        return {"code": "invalid_version_id", "severity": "error", "message": "version_id 不能为空"}
    if len(version_id) > MAX_VERSION_ID_LENGTH:
        return {"code": "invalid_version_id", "severity": "error", "message": f"version_id 超过长度上限 {MAX_VERSION_ID_LENGTH}"}
    if any(ord(c) < 32 or ord(c) == 127 for c in version_id):
        return {"code": "invalid_version_id", "severity": "error", "message": "version_id 含控制字符"}
    try:
        version_id.encode("utf-8")
    except UnicodeEncodeError:
        return {"code": "invalid_version_id", "severity": "error", "message": "version_id 含非法 Unicode（孤立代理项）"}
    return None


def _validate_path(path: Any) -> Optional[str]:
    if not isinstance(path, str):
        return "not_string"
    if not path:
        return "empty"
    if len(path) > MAX_PATH_LENGTH:
        return "too_long"
    if any(ord(c) < 32 or ord(c) == 127 for c in path):
        return "control_character"
    try:
        path.encode("utf-8")
    except UnicodeEncodeError:
        return "invalid_unicode"
    if "\ufeff" in path:
        return "invalid_unicode"
    if path.startswith("://") or "://" in path.split("/")[0]:
        return "url_scheme"
    if _PATH_DRIVE_RE.match(path):
        return "windows_drive"
    if path.startswith("\\\\"):
        return "unc_path"
    if "\\" in path:
        return "backslash_not_allowed"
    if path.startswith("//"):
        return "unc_path"
    if path.startswith("/"):
        return "absolute_path"
    if "://" in path:
        return "url_scheme"
    if ":" in path:
        return "colon_not_allowed"
    if path.startswith("~"):
        return "home_shorthand"
    if path.endswith("/"):
        return "trailing_slash"
    parts = path.split("/")
    for seg in parts:
        if seg == "":
            return "empty_segment"
        if seg == ".":
            return "dot_segment"
        if seg == "..":
            return "dotdot_segment"
        if seg.endswith(".") or seg.endswith(" "):
            return "windows_trailing_dot_or_space"
        if seg.startswith(" "):
            return "leading_space_segment"
        if len(seg) > 100:
            return "segment_too_long"
        if seg.split(".")[0].upper() in _WINDOWS_RESERVED:
            return "windows_reserved_name"
    if not path.endswith(".py"):
        return "unsupported_extension"
    if path == "__init__.py":
        return "root_init_not_allowed"
    return None


def _fatal_diag(code: str, message: str, path: Optional[str] = None, anchor: Optional[dict] = None, **extra: Any) -> dict:
    d = {
        "code": code,
        "severity": "error",
        "message": message,
        "path": path,
        "anchor": anchor,
        "provenance": {"source": "static-ast", "rule": code},
        "certainty": "confirmed",
    }
    d.update(extra)
    return d


def _module_identity(path: str) -> tuple[str, str, bool]:
    mod_path = path[:-3]
    parts = mod_path.split("/")
    if parts[-1] == "__init__":
        pkg = ".".join(parts[:-1])
        return pkg, pkg, True
    module = ".".join(parts)
    package = ".".join(parts[:-1])
    return module, package, False


def _check_unicode_text(path: str, text: str) -> Optional[dict]:
    try:
        text.encode("utf-8")
    except UnicodeEncodeError as exc:
        idx = exc.start
        end = exc.end if exc.end > exc.start else exc.start + 1
        anc = _char_index_anchor(path, text, idx, end)
        return _fatal_diag("invalid_unicode", "文本含孤立代理项（无法编码为 UTF-8）", path, anc, reason="lone_surrogate")
    nul = text.find("\x00")
    if nul >= 0:
        anc = _char_index_anchor(path, text, nul, nul + 1)
        return _fatal_diag("invalid_unicode", "源码文本含 NUL 字符", path, anc, reason="nul_character")
    if text.startswith("\ufeff"):
        anc = _char_index_anchor(path, text, 0, 1)
        return _fatal_diag("invalid_unicode", "源码文本以 BOM (U+FEFF) 开头", path, anc, reason="bom")
    return None


def analyze(files: dict[str, str], version_id: str) -> dict:
    """Analyze one managed version's complete Python source files (static only)."""
    version_out = version_id if isinstance(version_id, str) else ""
    limits = {
        "maxFiles": MAX_FILES,
        "maxTotalBytes": MAX_TOTAL_BYTES,
        "maxAstNodes": MAX_AST_NODES,
        "maxPathLength": MAX_PATH_LENGTH,
        "maxVersionIdLength": MAX_VERSION_ID_LENGTH,
    }

    def rejected(diags: list[dict], stats: Optional[dict] = None) -> dict:
        stats = stats or {}
        ordered = sorted(
            diags,
            key=lambda d: (
                str(d.get("path") or ""),
                int((d.get("anchor") or {}).get("startLine") or 0),
                int((d.get("anchor") or {}).get("startColumn") or 0),
                str(d.get("code") or ""),
                str(d.get("message") or ""),
            ),
        )
        return {
            "schemaVersion": SCHEMA_VERSION,
            "versionId": version_out,
            "mode": MODE,
            "columnUnit": COLUMN_UNIT,
            "lineBase": LINE_BASE,
            "columnBase": COLUMN_BASE,
            "status": "rejected",
            "ok": False,
            "nodes": [],
            "edges": [],
            "diagnostics": ordered,
            "limits": limits,
            "stats": {
                "fileCount": stats.get("fileCount", 0),
                "parsedFileCount": 0,
                "byteCount": stats.get("byteCount", 0),
                "astNodeCount": 0,
                "nodeCount": 0,
                "edgeCount": 0,
                "diagnosticCount": len(ordered),
            },
        }

    try:
        verr = _validate_version_id(version_id)
        if verr is not None:
            raise _Reject(_fatal_diag(verr["code"], verr["message"]))
        if not isinstance(files, dict):
            raise _Reject(
                _fatal_diag("invalid_arguments", "files 必须是 dict[str, str]")
            )
        if len(files) == 0:
            raise _Reject(_fatal_diag("empty_input", "输入文件集合为空；无法构成受管版本的完整文件"))
        if len(files) > MAX_FILES:
            raise _Reject(
                _fatal_diag(
                    "limit_files",
                    f"文件数 {len(files)} 超过上限 {MAX_FILES}",
                )
            )
        bad_keys = [repr(k) for k in files.keys() if not isinstance(k, str)]
        if bad_keys:
            bad_keys.sort()
            raise _Reject(_fatal_diag("invalid_path", f"路径必须是字符串，收到 {bad_keys[0]}", reason="not_string"))
        paths = sorted(files.keys())
        seen_casefold: dict[str, str] = {}
        for p in paths:
            reason = _validate_path(p)
            if reason is not None:
                raise _Reject(_fatal_diag("invalid_path", f"非法受管相对路径 `{p}`（{reason}）", path=p, reason=reason))
            cf = p.casefold()
            if cf in seen_casefold:
                raise _Reject(
                    _fatal_diag(
                        "duplicate_path",
                        f"路径大小写折叠后冲突：`{seen_casefold[cf]}` 与 `{p}`",
                        path=p,
                        reason="case_insensitive_collision",
                    )
                )
            seen_casefold[cf] = p
        total_bytes = 0
        for p in paths:
            text = files[p]
            if not isinstance(text, str):
                raise _Reject(_fatal_diag("invalid_file_content", f"`{p}` 的内容必须是 str", path=p))
            try:
                size = len(text.encode("utf-8"))
            except UnicodeEncodeError:
                size = len(text.encode("utf-8", "surrogatepass"))
            total_bytes += size
            if total_bytes > MAX_TOTAL_BYTES:
                raise _Reject(
                    _fatal_diag(
                        "limit_bytes",
                        f"总字节数超过上限 {MAX_TOTAL_BYTES}（UTF-8；已累计至少 {total_bytes}）",
                    )
                )
        for p in paths:
            uerr = _check_unicode_text(p, files[p])
            if uerr is not None:
                raise _Reject(uerr)
        # module identity collisions
        modules: dict[str, str] = {}
        identities: dict[str, tuple[str, str, bool]] = {}
        for p in paths:
            module, package, is_pkg = _module_identity(p)
            if not module:
                raise _Reject(_fatal_diag("invalid_path", f"`{p}` 无法映射为模块名", path=p, reason="root_init_not_allowed"))
            if module in modules:
                raise _Reject(
                    _fatal_diag(
                        "module_collision",
                        f"模块名冲突：`{modules[module]}` 与 `{p}` 都映射为 `{module}`",
                        path=p,
                        reason="module_collision",
                    )
                )
            modules[module] = p
            identities[p] = (module, package, is_pkg)
    except _Reject as rej:
        diag = rej.diagnostic
        stats = {"fileCount": 0, "byteCount": 0}
        if isinstance(files, dict):
            stats["fileCount"] = len(files)
        return rejected([diag], stats)

    # parse phase (independent syntax diagnostics, AST-node budget)
    diagnostics: list[dict] = []
    sources: list[SourceFile] = []
    ast_nodes = 0
    syntax_error_count = 0
    for p in paths:
        text = files[p]
        try:
            tree = ast.parse(text, filename=p, mode="exec", type_comments=False)
        except SyntaxError as err:
            syntax_error_count += 1
            anc = _syntax_anchor(p, text, err)
            diagnostics.append(
                _fatal_diag(
                    "syntax_error",
                    f"语法错误：{getattr(err, 'msg', 'invalid syntax')}（独立诊断；该文件不参与符号解析）",
                    path=p,
                    anchor=anc,
                    independent=True,
                )
            )
            continue
        except (RecursionError, MemoryError, ValueError, OverflowError) as err:
            syntax_error_count += 1
            anc = {"path": p, "startLine": 1, "startColumn": 0, "endLine": 1, "endColumn": 0, "columnUnit": COLUMN_UNIT}
            diagnostics.append(
                _fatal_diag(
                    "parse_error",
                    f"解析失败：{err.__class__.__name__}（独立诊断；该文件不参与符号解析）",
                    path=p,
                    anchor=anc,
                    independent=True,
                )
            )
            continue
        ast_nodes += sum(1 for _ in ast.walk(tree))
        if ast_nodes > MAX_AST_NODES:
            diagnostics.append(
                _fatal_diag(
                    "limit_ast_nodes",
                    f"AST 节点数超过上限 {MAX_AST_NODES}（至少 {ast_nodes}）",
                )
            )
            return rejected(diagnostics, {"fileCount": len(files), "byteCount": total_bytes})
        module, package, is_pkg = identities[p]
        sources.append(
            SourceFile(
                path=p,
                text=text,
                lines=_split_lines(text),
                module=module,
                package=package,
                is_package=is_pkg,
                tree=tree,
            )
        )

    base_stats = {
        "fileCount": len(files),
        "parsedFileCount": len(sources),
        "byteCount": total_bytes,
        "astNodeCount": ast_nodes,
    }
    if not sources:
        # every file failed to parse: never disguise as success
        ordered = sorted(
            diagnostics,
            key=lambda d: (
                str(d.get("path") or ""),
                int((d.get("anchor") or {}).get("startLine") or 0),
                int((d.get("anchor") or {}).get("startColumn") or 0),
                str(d.get("code") or ""),
                str(d.get("message") or ""),
            ),
        )
        return {
            "schemaVersion": SCHEMA_VERSION,
            "versionId": version_out,
            "mode": MODE,
            "columnUnit": COLUMN_UNIT,
            "lineBase": LINE_BASE,
            "columnBase": COLUMN_BASE,
            "status": "failed",
            "ok": False,
            "nodes": [],
            "edges": [],
            "diagnostics": ordered,
            "limits": limits,
            "stats": {
                **base_stats,
                "nodeCount": 0,
                "edgeCount": 0,
                "diagnosticCount": len(ordered),
            },
        }

    analyzer = _Analyzer(version_out, sources, diagnostics, [identities[p][0] for p in paths])
    analyzer.run()
    status = "partial" if syntax_error_count > 0 else "complete"
    return analyzer.finalize(status, [], base_stats)