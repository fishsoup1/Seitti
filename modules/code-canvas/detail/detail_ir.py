"""Static function-detail projection for the OpenSilk code-flow canvas.

Pure string-to-structure analysis: source is parsed with ``ast.parse`` and is
never compiled, imported, executed, or read from disk.  See REPORT.md for the
result contract and the deliberately bounded control-flow model.
"""

from __future__ import annotations

import ast
import bisect
import io
import tokenize

MAX_FILES, MAX_BYTES = 32, 256 * 1024
MAX_NODES, MAX_STEPS, LABEL_LIMIT = 12_000, 240, 72


class _StepLimit(Exception):
    def __init__(self, start_abs: int, end_abs: int) -> None:
        super().__init__("step limit reached")
        self.start_abs, self.end_abs = start_abs, end_abs


class _LoopContext:
    def __init__(self, header: str) -> None:
        self.header, self.break_exits = header, []

def _validate_path(path: object) -> str:
    if not isinstance(path, str) or not path:
        raise ValueError("path must be a non-empty relative POSIX path")
    if "\\" in path or ":" in path or "\x00" in path:
        raise ValueError(f"unsafe path (backslash, drive/colon, or NUL): {path!r}")
    if path.startswith("/"):
        raise ValueError(f"absolute path is not allowed: {path!r}")
    if any(part in ("", ".", "..") for part in path.split("/")):
        raise ValueError(f"path must be normalized and must not contain '..': {path!r}")
    if any(ord(ch) < 32 for ch in path):
        raise ValueError(f"control character in path: {path!r}")
    return path

def _validate_inputs(files: object, owner: object) -> tuple[dict[str, str], str, str, int]:
    if not isinstance(files, dict):
        raise ValueError("files must be a dict[str, str]")
    if not files:
        raise ValueError("files must not be empty")
    if len(files) > MAX_FILES:
        raise ValueError(f"too many files: {len(files)} > {MAX_FILES}")
    total_bytes = 0
    for path, source in files.items():
        _validate_path(path)
        if not isinstance(source, str):
            raise ValueError(f"source for {path!r} must be a string")
        try:
            total_bytes += len(source.encode("utf-8"))
        except UnicodeEncodeError as exc:
            raise ValueError(f"source for {path!r} is not valid Unicode text") from exc
        if total_bytes > MAX_BYTES:
            raise ValueError(f"total source size exceeds {MAX_BYTES} bytes (256 KiB)")
    if not isinstance(owner, dict):
        raise ValueError("owner must be a dict")
    symbol, path, anchor = owner.get("symbol"), owner.get("path"), owner.get("anchor")
    if not isinstance(symbol, str) or not symbol:
        raise ValueError("owner.symbol must be a non-empty string")
    if not isinstance(path, str) or path not in files:
        raise ValueError(f"owner.path must be an exact key in files: {path!r}")
    if not isinstance(anchor, dict):
        raise ValueError("owner.anchor must be a dict with startLine")
    start_line = anchor.get("startLine")
    if isinstance(start_line, bool) or not isinstance(start_line, int) or start_line < 0:
        raise ValueError("owner.anchor.startLine must be a non-negative integer (0-based)")
    return files, symbol, path, start_line

def _parse_inputs(files: dict[str, str], target_path: str) -> tuple[ast.Module, str]:
    target_tree: ast.Module | None = None
    node_count = 0
    for path, source in files.items():
        tree = ast.parse(source, filename=path, mode="exec")
        node_count += sum(1 for _ in ast.walk(tree))
        if node_count > MAX_NODES:
            raise ValueError(f"syntax node count exceeds {MAX_NODES}")
        if path == target_path:
            target_tree = tree
    if target_tree is None:
        raise ValueError("target path was not parsed")
    return target_tree, files[target_path]

def _find_function(tree: ast.Module, symbol: str, start_line: int,
                   path: str) -> ast.FunctionDef | ast.AsyncFunctionDef:
    functions = [n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
    exact = [n for n in functions if n.name == symbol and n.lineno - 1 == start_line]
    if len(exact) == 1:
        return exact[0]
    same_name = sorted(n.lineno - 1 for n in functions if n.name == symbol)
    if same_name:
        raise ValueError(f"owner anchor startLine={start_line} does not match declaration of "
                         f"{symbol!r} in {path!r}; declaration lines are {same_name}")
    raise ValueError(f"no function declaration named {symbol!r} at {path}:{start_line}")

def _short_label(text: str) -> str:
    flat = " ".join(text.split())
    return flat if len(flat) <= LABEL_LIMIT else flat[: LABEL_LIMIT - 1].rstrip() + "…"

class _DetailBuilder:
    def __init__(self, source: str, function: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        self.source, self.function = source, function
        self.lines = source.splitlines(keepends=True) or [""]
        self.line_starts: list[int] = []
        offset = 0
        for line in self.lines:
            self.line_starts.append(offset)
            offset += len(line)
        self.colons = self._collect_colons()
        self.steps: list[dict] = []
        self.edges: list[dict] = []
        self._edge_keys: set[tuple[str, str, str]] = set()
        self.diagnostics: list[dict] = []
        self.loops: list[_LoopContext] = []
        self.truncated = False

    def _collect_colons(self) -> list[tuple[int, int]]:
        spans: list[tuple[int, int]] = []
        try:
            for token in tokenize.generate_tokens(io.StringIO(self.source).readline):
                if token.type == tokenize.OP and token.string == ":":
                    start = self.line_starts[token.start[0] - 1] + token.start[1]
                    end = self.line_starts[token.end[0] - 1] + token.end[1]
                    spans.append((start, end))
        except (tokenize.TokenError, IndentationError, SyntaxError):
            return []
        return spans

    def _ast_offset(self, line: int, byte_col: int) -> int:
        prefix = self.lines[line - 1].encode("utf-8")[:byte_col].decode("utf-8")
        return self.line_starts[line - 1] + len(prefix)

    def _node_span(self, node: ast.AST) -> tuple[int, int]:
        start = self._ast_offset(node.lineno, node.col_offset)
        end_line = node.end_lineno if node.end_lineno is not None else node.lineno
        end_col = node.end_col_offset if node.end_col_offset is not None else node.col_offset
        return start, self._ast_offset(end_line, end_col)

    def _abs_location(self, offset: int) -> dict:
        line = max(0, min(bisect.bisect_right(self.line_starts, offset) - 1, len(self.lines) - 1))
        char_col = max(0, offset - self.line_starts[line])
        column = len(self.lines[line][:char_col].encode("utf-16-le")) // 2
        return {"line": line, "column": column}

    def _header_span(self, node: ast.AST) -> tuple[int, int]:
        start = self._ast_offset(node.lineno, node.col_offset)
        first_body = node.body[0]  # type: ignore[attr-defined]
        body_start = self._ast_offset(first_body.lineno, first_body.col_offset)
        end: int | None = None
        for colon_start, colon_end in self.colons:
            if colon_start >= start and colon_end <= body_start:
                end = colon_end
        if end is None:
            line_idx = node.lineno - 1
            end = self.line_starts[line_idx] + len(self.lines[line_idx].rstrip("\r\n"))
            if start < body_start < end:
                end = body_start
        return start, end

    def _add_step(self, kind: str, start: int, end: int, label: str | None = None, **extra: object) -> str:
        if len(self.steps) >= MAX_STEPS - 1:
            raise _StepLimit(start, end)
        sid, text = f"s{len(self.steps)}", self.source[start:end]
        step = {"id": sid, "kind": kind, "label": _short_label(text) if label is None else label,
                "source": text, "start": self._abs_location(start), "end": self._abs_location(end)}
        step.update(extra)
        self.steps.append(step)
        return sid

    def _add_edge(self, source: str, target: str, kind: str) -> None:
        key = (source, target, kind)
        if key not in self._edge_keys:
            self._edge_keys.add(key)
            self.edges.append({"from": source, "to": target, "kind": kind})

    def _diagnose(self, code: str, message: str, start: int, end: int) -> None:
        self.diagnostics.append({"code": code, "severity": "warning", "message": message,
                                 "start": self._abs_location(start), "end": self._abs_location(end)})

    def _truncate_marker(self, limit: _StepLimit) -> str:
        loc = self._abs_location(limit.start_abs)
        line_start = self.line_starts[loc["line"]]
        end = line_start + len(self.lines[loc["line"]].rstrip("\r\n"))
        start = min(limit.start_abs, end)
        sid, text = f"s{len(self.steps)}", self.source[start:end]
        self.steps.append({"id": sid, "kind": "truncated", "label": f"… truncated (step limit {MAX_STEPS})",
                           "source": text, "start": self._abs_location(start), "end": self._abs_location(end)})
        self.truncated = True
        self._diagnose("step_limit", f"step limit {MAX_STEPS} reached; remaining steps omitted", start, end)
        return sid

    def _block(self, statements: list[ast.stmt]) -> tuple[str | None, list[tuple[str, str]]]:
        entry: str | None = None
        exits: list[tuple[str, str]] = []
        live = False
        for statement in statements:
            if self.truncated:
                break
            try:
                stmt_entry, stmt_exits = self._statement(statement)
            except _StepLimit as limit:
                marker = self._truncate_marker(limit)
                if entry is None:
                    return marker, []
                if live:
                    for source, kind in exits:
                        self._add_edge(source, marker, kind)
                return entry, []
            if stmt_entry is None:
                continue
            if entry is None:
                entry, exits, live = stmt_entry, stmt_exits, bool(stmt_exits)
                continue
            if not live:
                continue
            for source, kind in exits:
                self._add_edge(source, stmt_entry, kind)
            exits, live = stmt_exits, bool(stmt_exits)
        return entry, exits

    def _statement(self, node: ast.stmt) -> tuple[str | None, list[tuple[str, str]]]:
        if isinstance(node, ast.If):
            return self._if(node)
        if isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
            return self._loop(node)
        if isinstance(node, (ast.Return, ast.Raise)):
            start, end = self._node_span(node)
            sid = self._add_step("return" if isinstance(node, ast.Return) else "raise", start, end)
            return sid, []
        if isinstance(node, ast.Break):
            return self._break(node)
        if isinstance(node, ast.Continue):
            return self._continue(node)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            kind = "nested_class" if isinstance(node, ast.ClassDef) else "nested_function"
            start, end = self._header_span(node)
            sid = self._add_step(kind, start, end, boundary=True)
            return sid, [(sid, "next")]
        if isinstance(node, (ast.With, ast.AsyncWith)):
            start, end = self._header_span(node)
            sid = self._add_step("with", start, end)
            body_entry, body_exits = self._block(node.body)
            if body_entry is not None:
                self._add_edge(sid, body_entry, "next")
            return (sid, []) if self.truncated else (sid, body_exits)
        if isinstance(node, (ast.Try, ast.TryStar)):
            return self._opaque(node, "try", "try ... (not expanded)", "unexpanded_try",
                                "try/except/finally kept as an opaque region; no exception or continuation edges inferred")
        if isinstance(node, ast.Match):
            return self._opaque(node, "match", "match ... (not expanded)", "unexpanded_match",
                                "match/case kept as an opaque region; no case or continuation edges inferred")
        start, end = self._node_span(node)
        sid = self._add_step("statement", start, end)
        return sid, [(sid, "next")]

    def _if(self, node: ast.If) -> tuple[str, list[tuple[str, str]]]:
        start, end = self._header_span(node)
        sid = self._add_step("if", start, end)
        then_entry, then_exits = self._block(node.body)
        if then_entry is not None:
            self._add_edge(sid, then_entry, "true")
        if self.truncated:
            return sid, []
        if node.orelse:
            else_entry, else_exits = self._block(node.orelse)
            if else_entry is not None:
                self._add_edge(sid, else_entry, "false")
            return (sid, []) if self.truncated else (sid, then_exits + else_exits)
        return sid, then_exits + [(sid, "false")]

    def _loop(self, node: ast.For | ast.AsyncFor | ast.While) -> tuple[str, list[tuple[str, str]]]:
        kind = "while" if isinstance(node, ast.While) else "for"
        start, end = self._header_span(node)
        sid = self._add_step(kind, start, end)
        context = _LoopContext(sid)
        self.loops.append(context)
        try:
            body_entry, body_exits = self._block(node.body)
        finally:
            self.loops.pop()
        if body_entry is not None:
            self._add_edge(sid, body_entry, "loop")
        for source, _kind in body_exits:
            self._add_edge(source, sid, "repeat")
        if self.truncated:
            return sid, []
        if node.orelse:
            else_entry, else_exits = self._block(node.orelse)
            if else_entry is not None:
                self._add_edge(sid, else_entry, "false")
            return (sid, []) if self.truncated else (sid, else_exits + context.break_exits)
        return sid, [(sid, "false")] + context.break_exits

    def _break(self, node: ast.Break) -> tuple[str, list[tuple[str, str]]]:
        start, end = self._node_span(node)
        sid = self._add_step("break", start, end)
        if not self.loops:
            self._diagnose("orphan_break", "break outside a loop; no target edge inferred", start, end)
            return sid, []
        self.loops[-1].break_exits.append((sid, "break"))
        return sid, []

    def _continue(self, node: ast.Continue) -> tuple[str, list[tuple[str, str]]]:
        start, end = self._node_span(node)
        sid = self._add_step("continue", start, end)
        if not self.loops:
            self._diagnose("orphan_continue", "continue outside a loop; no target edge inferred", start, end)
            return sid, []
        self._add_edge(sid, self.loops[-1].header, "continue")
        return sid, []

    def _opaque(self, node: ast.AST, kind: str, label: str, code: str,
                message: str) -> tuple[str, list[tuple[str, str]]]:
        start, end = self._node_span(node)
        sid = self._add_step(kind, start, end, label=label, opaque=True)
        self._diagnose(code, message, start, end)
        return sid, []

    def build(self) -> dict:
        entry, _ = self._block(self.function.body)
        precision = "approximate" if self.diagnostics else "structural"
        start, end = self._node_span(self.function)
        sources = {edge["from"] for edge in self.edges}
        return {
            "mode": "static", "precision": precision, "complete": precision == "structural",
            "start": self._abs_location(start), "end": self._abs_location(end), "entry": entry,
            "steps": self.steps, "edges": self.edges,
            "exits": [step["id"] for step in self.steps if step["id"] not in sources],
            "diagnostics": self.diagnostics,
        }


def build_details(files: dict[str, str], owner: dict) -> dict:
    """Project the explicitly anchored function into a static structural CFG.

    Lines and UTF-16 columns are zero-based.  ``owner.anchor.startLine`` is the
    zero-based declaration line (the ``def`` line, never a decorator line).
    Raises ValueError for contract/limit violations, SyntaxError for bad syntax.
    """
    files, symbol, path, start_line = _validate_inputs(files, owner)
    tree, source = _parse_inputs(files, path)
    result = _DetailBuilder(source, _find_function(tree, symbol, start_line, path)).build()
    result["owner"] = {"symbol": symbol, "path": path, "anchor": {"startLine": start_line}}
    return result