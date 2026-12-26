"""OpenSilk DP1: constrained static DrissionPage sync navigation and DOM read.

Pure stdlib AST analysis (only `ast`): no disk access, network access, dynamic
imports, compilation, or execution of analyzed source text.
"""
import ast

MAX_FILES = 32
MAX_NEW_ACTIONS = 256

_TRY_TYPES = tuple(
    x for x in (ast.Try, getattr(ast, "TryStar", None)) if isinstance(x, type)
)
_MATCH_TYPE = getattr(ast, "Match", None)
_TYPE_ALIAS = getattr(ast, "TypeAlias", None)

_REQUIRED_COMMON = (
    "_prepare_inputs",
    "_validate_graph",
    "_matches_prepared",
    "_merge_and_return",
    "_module_scope_binding_counts",
    "_is_main_guard",
    "_module_name_rebound",
    "_safe_signature",
)


def _has_drission_candidate(files):
    if not isinstance(files, dict) or not (1 <= len(files) <= MAX_FILES):
        return False
    for path, source in files.items():
        if not isinstance(path, str) or not isinstance(source, str):
            return False
        if "DrissionPage" in source:
            return True
    return False


def _resolve_common(common):
    if not isinstance(common, dict):
        return None
    resolved = {}
    for key in _REQUIRED_COMMON:
        value = common.get(key)
        if not callable(value):
            return None
        resolved[key] = value
    return resolved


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


def _root_names(expr):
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
        out.extend(_root_names(target.value))
    return out


def _is_escape_container(expr):
    return isinstance(
        expr,
        (
            ast.List,
            ast.Tuple,
            ast.Set,
            ast.Dict,
            ast.IfExp,
            ast.BoolOp,
            ast.ListComp,
            ast.SetComp,
            ast.GeneratorExp,
            ast.DictComp,
            ast.NamedExpr,
        ),
    )


_GET_SAFE_KEYWORDS = frozenset(("show_errmsg", "retry", "interval", "timeout"))
_ELE_SAFE_KEYWORDS = frozenset(("locator", "timeout", "index"))


def _has_quit_chain(node):
    cur = node
    while isinstance(cur, ast.Attribute):
        if cur.attr == "quit":
            return True
        cur = cur.value
    return False


def _signature_keyword_names(node):
    names = []
    for kw in node.keywords:
        if kw.arg is None or isinstance(kw.value, ast.Starred):
            return None
        names.append(kw.arg)
    if len(names) != len(set(names)):
        return None
    return names


def _valid_get_call_shape(node):
    if any(isinstance(arg, ast.Starred) for arg in node.args):
        return False
    names = _signature_keyword_names(node)
    if names is None:
        return False
    if any(name != "url" and name not in _GET_SAFE_KEYWORDS for name in names):
        return False
    positional = len(node.args)
    has_url_kw = "url" in names
    if positional > 1:
        return False
    if positional == 1:
        return not has_url_kw
    return has_url_kw


def _valid_ele_call_shape(node):
    if any(isinstance(arg, ast.Starred) for arg in node.args):
        return False
    if len(node.args) > 1:
        return False
    names = _signature_keyword_names(node)
    if names is None:
        return False
    if any(name not in _ELE_SAFE_KEYWORDS for name in names):
        return False
    positional = len(node.args)
    has_locator_kw = "locator" in names
    if positional + (1 if has_locator_kw else 0) != 1:
        return False
    locator_expr = node.args[0] if positional == 1 else None
    if locator_expr is None:
        for kw in node.keywords:
            if kw.arg == "locator":
                locator_expr = kw.value
                break
    if isinstance(locator_expr, ast.Constant) and locator_expr.value is None:
        return False
    return True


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


def _ctx_enter(ctx, token):
    certainty, tokens = ctx
    new_tokens = set(tokens)
    new_tokens.add(token)
    new_certainty = "conditional" if certainty == "definite" else certainty
    return (new_certainty, frozenset(new_tokens))


def _strict_scan(
    stmts,
    clean_aliases,
    params,
    allow_defs,
    allow_dp_import,
    check_alias_collision,
    common,
):
    counts, dyn_star = common["_module_scope_binding_counts"](stmts)
    bound = set(counts.keys()) | set(params)
    flags = {
        "unsupported": bool(dyn_star),
        "local_import": False,
        "has_yield": False,
        "has_yield_from": False,
    }
    tainted = set()

    def scan_expr(expr):
        if expr is None:
            return
        if isinstance(expr, ast.Lambda):
            flags["unsupported"] = True
            return
        if isinstance(expr, ast.Await):
            flags["unsupported"] = True
        if isinstance(expr, ast.Yield):
            flags["has_yield"] = True
            scan_expr(expr.value)
            return
        if isinstance(expr, ast.YieldFrom):
            flags["has_yield"] = True
            flags["has_yield_from"] = True
            scan_expr(expr.value)
            return
        if isinstance(expr, ast.NamedExpr):
            for name in _target_names(expr.target):
                tainted.add(name)
            scan_expr(expr.value)
            return
        for child in ast.iter_child_nodes(expr):
            scan_expr(child)

    def scan_target(target):
        if target is None:
            return
        if isinstance(target, ast.Name):
            return
        if isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                scan_target(elt)
        elif isinstance(target, ast.Starred):
            scan_target(target.value)
        else:
            scan_expr(target)

    def scan_args(arguments):
        for default in arguments.defaults:
            scan_expr(default)
        for default in arguments.kw_defaults:
            scan_expr(default)

    def scan_def_header(node):
        for dec in node.decorator_list:
            scan_expr(dec)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            scan_args(node.args)
            all_args = (
                list(getattr(node.args, "posonlyargs", []))
                + list(node.args.args)
                + list(node.args.kwonlyargs)
            )
            for arg in all_args:
                scan_expr(arg.annotation)
            if node.args.vararg is not None:
                scan_expr(node.args.vararg.annotation)
            if node.args.kwarg is not None:
                scan_expr(node.args.kwarg.annotation)
            scan_expr(node.returns)
        else:
            for base in node.bases:
                scan_expr(base)
            for kw in node.keywords:
                scan_expr(kw.value)

    def scan_stmt(stmt):
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if isinstance(stmt, ast.AsyncFunctionDef):
                flags["unsupported"] = True
                scan_def_header(stmt)
                return
            if allow_defs:
                scan_def_header(stmt)
                return
            flags["unsupported"] = True
            scan_def_header(stmt)
            return
        if isinstance(stmt, ast.ClassDef):
            scan_def_header(stmt)
            if not allow_defs:
                flags["unsupported"] = True
            return
        if isinstance(stmt, (ast.If, ast.While)):
            scan_expr(stmt.test)
            for child in stmt.body:
                scan_stmt(child)
            for child in stmt.orelse:
                scan_stmt(child)
        elif isinstance(stmt, ast.For):
            scan_target(stmt.target)
            scan_expr(stmt.iter)
            for child in stmt.body:
                scan_stmt(child)
            for child in stmt.orelse:
                scan_stmt(child)
        elif isinstance(stmt, (ast.AsyncFor, ast.With, ast.AsyncWith)):
            flags["unsupported"] = True
        elif isinstance(stmt, _TRY_TYPES):
            flags["unsupported"] = True
        elif _MATCH_TYPE is not None and isinstance(stmt, _MATCH_TYPE):
            flags["unsupported"] = True
        elif isinstance(stmt, ast.Assign):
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
        elif isinstance(stmt, ast.Delete):
            for target in stmt.targets:
                scan_target(target)
        elif isinstance(stmt, ast.Import):
            for alias in stmt.names:
                root = alias.name.split(".")[0]
                bound_name = alias.asname or root
                if (
                    alias.name == "DrissionPage"
                    or alias.name.startswith("DrissionPage.")
                    or root.casefold() == "drissionpage"
                    or bound_name.casefold() == "drissionpage"
                ):
                    flags["local_import"] = True
        elif isinstance(stmt, ast.ImportFrom):
            mod = stmt.module or ""
            root = mod.split(".")[0]
            if root.casefold() == "drissionpage":
                flags["local_import"] = True
            for alias in stmt.names:
                if alias.name == "*":
                    flags["unsupported"] = True
                else:
                    bound_name = alias.asname or alias.name
                    if (
                        alias.name == "DrissionPage"
                        or alias.name.casefold() == "drissionpage"
                        or bound_name.casefold() == "drissionpage"
                    ):
                        flags["local_import"] = True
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
            flags["unsupported"] = True
        elif isinstance(stmt, (ast.Pass, ast.Break, ast.Continue)):
            pass
        elif _TYPE_ALIAS is not None and isinstance(stmt, _TYPE_ALIAS):
            flags["unsupported"] = True
            scan_expr(getattr(stmt, "value", None))
        else:
            flags["unsupported"] = True

    for stmt in stmts:
        scan_stmt(stmt)

    if check_alias_collision and (bound & set(clean_aliases)):
        flags["unsupported"] = True
    valid = (
        not flags["unsupported"]
        and not flags["has_yield_from"]
        and (allow_dp_import or not flags["local_import"])
    )
    return {
        "valid": valid,
        "tainted": tainted,
        "generator": flags["has_yield"] and not flags["has_yield_from"],
        "local_import": flags["local_import"],
    }


def _module_info(mod, common):
    tree = mod["tree"]
    top_entries = {}
    star_bad = False
    for stmt in tree.body:
        if isinstance(stmt, ast.ImportFrom):
            if stmt.level == 0 and stmt.module == "DrissionPage":
                for alias in stmt.names:
                    if alias.name == "*":
                        star_bad = True
                    elif alias.name in ("ChromiumPage", "Chromium"):
                        name = alias.asname or alias.name
                        top_entries.setdefault(name, []).append("class:" + alias.name)
            elif stmt.module is not None and (
                stmt.module == "DrissionPage"
                or stmt.module.startswith("DrissionPage.")
            ):
                for alias in stmt.names:
                    if alias.name == "*":
                        star_bad = True
        elif isinstance(stmt, ast.Import):
            for alias in stmt.names:
                if alias.name == "DrissionPage":
                    name = alias.asname or "DrissionPage"
                    top_entries.setdefault(name, []).append("module")
    counts, star_seen = common["_module_scope_binding_counts"](tree.body)
    if star_seen:
        star_bad = True
    clean = {}
    if not star_bad:
        for name in sorted(top_entries):
            entries = top_entries[name]
            if len(set(entries)) == 1 and counts.get(name, 0) == len(entries):
                clean[name] = entries[0]
    main_ok = not common["_module_name_rebound"](tree, counts)
    return clean, counts, main_ok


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


class _State:
    __slots__ = ("objects", "values", "blocked", "dead")

    def __init__(self, objects=None, values=None, blocked=False, dead=None):
        self.objects = {} if objects is None else objects
        self.values = {} if values is None else values
        self.blocked = blocked
        self.dead = set() if dead is None else dead

    def clone(self):
        return _State(dict(self.objects), dict(self.values), self.blocked, set(self.dead))


class _ScopeAnalyzer:
    def __init__(
        self,
        mod,
        fn,
        qualname,
        clean,
        tainted,
        generator,
        body=None,
        owner_id=None,
        symbol=None,
        root_ctx=None,
        guard_ids=None,
        module_mode=False,
    ):
        self.mod = mod
        self.fn = fn
        self.body = fn.body if body is None else body
        self.path = mod["path"]
        self.module = mod["module"]
        self.qualname = qualname
        self.fn_id = (
            owner_id
            if owner_id is not None
            else "fn:%s:%s" % (self.path, qualname)
        )
        self.symbol = (
            symbol if symbol is not None else "%s:%s" % (self.module, qualname)
        )
        self.anchors = mod["anchors"]
        self.clean = dict(clean)
        self.clean_aliases = set(clean.keys())
        self.tainted = set(tainted)
        self.generator = generator
        self.root_ctx = root_ctx if root_ctx is not None else ("definite", frozenset())
        self.guard_ids = set() if guard_ids is None else set(guard_ids)
        self.module_mode = module_mode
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

    def _initial_state(self):
        state = _State()
        for name in sorted(self.clean):
            target = self.clean[name]
            if target == "module":
                binding = self._make_binding("module", frozenset(), "import_module")
            elif target == "class:ChromiumPage":
                binding = self._make_binding(
                    "class_chromium_page", frozenset(), "import_class"
                )
            else:
                binding = self._make_binding(
                    "class_chromium", frozenset(), "import_class"
                )
            state.objects[name] = binding
        return state

    def _invalidate_token(self, state, token):
        state.dead.add(token)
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
        base_id = "drission:%s:%s:%s@%d:%d" % (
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

    def _page_prefix(self, kind):
        return "ChromiumPage" if kind == "page" else "ChromiumTab"

    def _eval_attribute(self, node, state, ctx):
        is_load = isinstance(node.ctx, ast.Load)
        recv, events = self.eval_expr(node.value, state, ctx)
        events = list(events)
        if isinstance(recv, _Binding):
            kind = recv.kind
            attr = node.attr
            if not is_load:
                return None, events
            if kind == "method_ref":
                return (
                    _Binding(
                        "method_ref",
                        recv.token,
                        recv.lineage,
                        "method_ref_attr",
                    ),
                    events,
                )
            if kind in ("browser", "page", "tab") and attr == "quit":
                return (
                    _Binding("method_ref", recv.token, recv.lineage, kind + ".quit"),
                    events,
                )
            if kind in ("browser", "page", "tab") and attr == "close":
                self._invalidate_token(state, recv.token)
                return None, events
            if kind in ("page", "tab") and attr == "title":
                event = self._make_action(
                    "dom_read", self._page_prefix(kind) + ".title", node, ctx
                )
                if event is not None:
                    events.append(event)
                    return _Extracted(event["node_id"]), events
                return None, events
            if kind == "element" and attr == "text":
                if recv.origin == "variable":
                    api = "ChromiumElement.text"
                else:
                    api = recv.origin + ".ele.text"
                event = self._make_action("dom_read", api, node, ctx)
                if event is not None:
                    events.append(event)
                    return _Extracted(event["node_id"]), events
                return None, events
            if kind == "browser" and attr == "latest_tab":
                return (
                    self._make_binding("tab", recv.lineage, "latest_tab"),
                    events,
                )
            if kind == "module" and attr == "ChromiumPage":
                return (
                    self._make_binding(
                        "class_chromium_page", recv.lineage, "module_attr"
                    ),
                    events,
                )
            if kind == "module" and attr == "Chromium":
                return (
                    self._make_binding("class_chromium", recv.lineage, "module_attr"),
                    events,
                )
        return None, events

    def _invalidate_container_bindings(self, expr, state):
        if expr is None:
            return
        stack = [expr]
        while stack:
            node = stack.pop()
            if isinstance(node, ast.Name):
                binding = state.objects.get(node.id)
                if binding is not None:
                    self._invalidate_token(state, binding.token)
            elif isinstance(node, (ast.List, ast.Tuple, ast.Set)):
                for elt in node.elts:
                    stack.append(elt)
            elif isinstance(node, ast.Starred):
                stack.append(node.value)
            elif isinstance(node, ast.Dict):
                for key in node.keys:
                    if key is not None:
                        stack.append(key)
                for value in node.values:
                    stack.append(value)
            elif isinstance(node, ast.IfExp):
                stack.append(node.body)
                stack.append(node.orelse)
                stack.append(node.test)
            elif isinstance(node, ast.BoolOp):
                for value in node.values:
                    stack.append(value)
            elif isinstance(node, ast.NamedExpr):
                stack.append(node.value)
            elif isinstance(node, ast.Attribute):
                if node.attr in ("quit", "close") or _has_quit_chain(node):
                    for root in _root_names(node.value):
                        binding = state.objects.get(root)
                        if binding is not None and binding.kind in (
                            "browser",
                            "page",
                            "tab",
                        ):
                            self._invalidate_token(state, binding.token)
            elif isinstance(node, (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp)):
                for child in ast.iter_child_nodes(node):
                    stack.append(child)

    def _eval_call_args(self, node, state, ctx):
        events = []
        passed_binding = False
        for arg in node.args:
            result, ev = self.eval_expr(arg, state, ctx)
            events.extend(ev)
            if isinstance(result, _Binding):
                passed_binding = True
                self._invalidate_token(state, result.token)
            self._invalidate_container_bindings(arg, state)
        for kw in node.keywords:
            result, ev = self.eval_expr(kw.value, state, ctx)
            events.extend(ev)
            if isinstance(result, _Binding):
                passed_binding = True
                self._invalidate_token(state, result.token)
            self._invalidate_container_bindings(kw.value, state)
        return events, passed_binding

    def _eval_call(self, node, state, ctx):
        events = []
        if _is_exit_call(node):
            state.blocked = True
            return None, events
        func = node.func
        if isinstance(func, ast.Attribute):
            recv, recv_events = self.eval_expr(func.value, state, ctx)
            events.extend(recv_events)
            method = func.attr
            if isinstance(recv, _Binding):
                kind = recv.kind
                if kind == "module" and method in ("ChromiumPage", "Chromium"):
                    if len(node.args) == 0 and len(node.keywords) == 0:
                        new_kind = "page" if method == "ChromiumPage" else "browser"
                        return (
                            self._make_binding(new_kind, frozenset(), method),
                            events,
                        )
                    arg_events, _ = self._eval_call_args(node, state, ctx)
                    events.extend(arg_events)
                    self._invalidate_token(state, recv.token)
                    return None, events
                if kind == "browser" and method == "latest_tab":
                    arg_events, _ = self._eval_call_args(node, state, ctx)
                    events.extend(arg_events)
                    return None, events
                if kind in ("page", "tab") and method == "get":
                    shape_ok = _valid_get_call_shape(node)
                    arg_events, passed_binding = self._eval_call_args(node, state, ctx)
                    events.extend(arg_events)
                    if not shape_ok or passed_binding or recv.token in state.dead:
                        return None, events
                    event = self._make_action(
                        "browser_navigation",
                        self._page_prefix(kind) + ".get",
                        node,
                        ctx,
                    )
                    if event is not None:
                        events.append(event)
                    return None, events
                if kind in ("page", "tab") and method == "ele":
                    shape_ok = _valid_ele_call_shape(node)
                    arg_events, passed_binding = self._eval_call_args(
                        node, state, ctx
                    )
                    events.extend(arg_events)
                    if not shape_ok or passed_binding or recv.token in state.dead:
                        return None, events
                    origin = "ChromiumPage" if kind == "page" else "ChromiumTab"
                    return (
                        self._make_binding("element", recv.lineage, origin),
                        events,
                    )
                if kind in ("page", "tab") and method == "title":
                    arg_events, _ = self._eval_call_args(node, state, ctx)
                    events.extend(arg_events)
                    return None, events
                if kind == "element" and method == "text":
                    arg_events, _ = self._eval_call_args(node, state, ctx)
                    events.extend(arg_events)
                    return None, events
                if kind in ("browser", "page", "tab") and method in ("close", "quit"):
                    arg_events, _ = self._eval_call_args(node, state, ctx)
                    events.extend(arg_events)
                    self._invalidate_token(state, recv.token)
                    return None, events
                if kind == "method_ref":
                    arg_events, _ = self._eval_call_args(node, state, ctx)
                    events.extend(arg_events)
                    self._invalidate_token(state, recv.token)
                    return None, events
                arg_events, _ = self._eval_call_args(node, state, ctx)
                events.extend(arg_events)
                return None, events
            arg_events, _ = self._eval_call_args(node, state, ctx)
            events.extend(arg_events)
            return None, events
        if isinstance(func, ast.Name):
            binding = state.objects.get(func.id)
            if binding is not None and binding.kind in (
                "class_chromium_page",
                "class_chromium",
            ):
                if len(node.args) == 0 and len(node.keywords) == 0:
                    if binding.kind == "class_chromium_page":
                        return (
                            self._make_binding("page", frozenset(), "ChromiumPage"),
                            events,
                        )
                    return (
                        self._make_binding("browser", frozenset(), "Chromium"),
                        events,
                    )
                arg_events, _ = self._eval_call_args(node, state, ctx)
                events.extend(arg_events)
                self._invalidate_token(state, binding.token)
                return None, events
            arg_events, _ = self._eval_call_args(node, state, ctx)
            events.extend(arg_events)
            if binding is not None:
                self._invalidate_token(state, binding.token)
            return None, events
        func_result, func_events = self.eval_expr(func, state, ctx)
        events.extend(func_events)
        if isinstance(func_result, _Binding):
            self._invalidate_token(state, func_result.token)
        arg_events, _ = self._eval_call_args(node, state, ctx)
        events.extend(arg_events)
        return None, events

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
            return self._eval_attribute(node, state, ctx)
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
                if isinstance(
                    child, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
                ):
                    continue
                target = child.value if isinstance(child, ast.keyword) else child
                if isinstance(target, ast.AST):
                    _, ev = self.eval_expr(target, state, ctx)
                    events.extend(ev)
        return None, events

    def _apply_assign(self, state, targets, result):
        if isinstance(result, _Binding) and result.kind == "method_ref":
            self._invalidate_token(state, result.token)
            result = None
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
                if name in self.tainted or name in self.clean_aliases:
                    continue
                if isinstance(result, _Binding):
                    binding = result
                    if binding.kind == "element" and binding.origin != "variable":
                        binding = _Binding(
                            "element", binding.token, binding.lineage, "variable"
                        )
                    state.objects[name] = binding
                    state.values.pop(name, None)
                else:
                    state.values[name] = result
                    state.objects.pop(name, None)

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
        if isinstance(result, _Binding):
            self._invalidate_token(state, result.token)
        if _is_escape_container(yield_node.value):
            self._invalidate_container_bindings(yield_node.value, state)
        if isinstance(result, _Extracted):
            event = self._make_action(
                "yield_item",
                "yield_dom_value",
                yield_node,
                ctx,
                derived_from=result.read_id,
            )
            if event is not None:
                events.append(event)
        return events

    def _merge_states(self, first, second):
        objects = {}
        for name, binding in first.objects.items():
            other = second.objects.get(name)
            if (
                other is not None
                and binding.kind == other.kind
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
        dead = set(first.dead) | set(second.dead)
        return _State(objects, values, False, dead)

    def _analyze_if(self, stmt, state, ctx):
        self.eval_expr(stmt.test, state, ctx)
        if state.blocked:
            return state, False, None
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
        self.eval_expr(test_expr, state, ctx)
        if state.blocked:
            return state, False, None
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
                if _is_escape_container(value):
                    self._invalidate_container_bindings(value, state)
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
                    if _is_escape_container(stmt.value):
                        self._invalidate_container_bindings(stmt.value, state)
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
                    if self.module_mode and name in self.clean_aliases:
                        continue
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
                if self.module_mode and id(stmt) in self.guard_ids:
                    state.blocked = True
                    return state, False, None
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
            elif isinstance(stmt, (ast.With, ast.AsyncWith, ast.AsyncFor)):
                state.blocked = True
                return state, False, None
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
        state = self._initial_state()
        self.analyze_block(self.body, state, self.root_ctx)
        return self.actions, self.source_orders


def _function_provenance_compatible(prov):
    if not isinstance(prov, dict) or prov.get("source") != "static-ast":
        return False
    rule = prov.get("rule")
    if not isinstance(rule, str) or not rule:
        return False
    if rule.startswith("drission_sync_"):
        return rule == "drission_sync_function"
    if rule in (
        "playwright_sync_flow",
        "playwright_sync_module",
        "playwright_sync_main",
        "scrapy_source_order",
        "scrapy_info",
    ):
        return False
    if (
        rule.endswith("_flow")
        or rule.endswith("_source_order")
        or rule.endswith("_limit_actions")
    ):
        return False
    return True


def _existing_function_matches(old_fn, analyzer, expected_anchor):
    if not isinstance(old_fn, dict):
        return False
    if old_fn.get("kind") != "function":
        return False
    if old_fn.get("path") != analyzer.path:
        return False
    if old_fn.get("anchor") != expected_anchor:
        return False
    if not _function_provenance_compatible(old_fn.get("provenance")):
        return False
    name = old_fn.get("name")
    if name is not None and name != analyzer.fn.name:
        return False
    qualname = old_fn.get("qualname")
    if qualname is not None and qualname != analyzer.qualname:
        return False
    return True


def _has_conflicting_function_node(nodes_by_id, analyzer, expected_anchor, fn_id):
    if "drission:function:%s:%s" % (analyzer.path, analyzer.qualname) in nodes_by_id:
        return True
    for node_id, node in nodes_by_id.items():
        if node_id == fn_id or not isinstance(node, dict):
            continue
        if node.get("kind") != "function":
            continue
        if node.get("path") != analyzer.path:
            continue
        if node.get("anchor") == expected_anchor:
            return True
        qualname = node.get("qualname")
        name = node.get("name")
        if qualname is not None and qualname == analyzer.qualname:
            return True
        if qualname is None and name is not None and name == analyzer.fn.name:
            return True
    return False


def _function_node(analyzer, common):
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
        "provenance": {"source": "static-ast", "rule": "drission_sync_function"},
        "certainty": "definite",
        "uncertainty": [],
        "why": "同步函数定义节点；包含的浏览器动作仅表示定义中存在静态模式，不表示函数被调用或已执行。",
        "name": analyzer.fn.name,
        "qualname": analyzer.qualname,
        "className": None,
        "signature": common["_safe_signature"](analyzer.fn),
        "isSpider": False,
        "isAsync": False,
        "roles": ["function"],
    }


def _script_node(scope, path, anchor, owner_id):
    if scope == "module":
        return {
            "id": owner_id,
            "kind": "browser_script",
            "title": "模块脚本",
            "symbol": None,
            "path": path,
            "anchor": anchor,
            "provenance": {"source": "static-ast", "rule": "drission_sync_module"},
            "certainty": "definite",
            "uncertainty": [],
            "why": "模块顶层的同步 DrissionPage 脚本上下文；仅表示源码存在该静态模式，不表示已导入、已运行或动作已执行。",
        }
    return {
        "id": owner_id,
        "kind": "browser_script",
        "title": "直接启动块",
        "symbol": None,
        "path": path,
        "anchor": anchor,
        "provenance": {"source": "static-ast", "rule": "drission_sync_main"},
        "certainty": "conditional",
        "uncertainty": ["guarded_by_if"],
        "why": "位于正常 if __name__ == \"__main__\" 直接启动块内的同步 DrissionPage 静态上下文；直接运行时可能到达，不表示已执行、已导入或动作成功。",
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
        return "静态识别的已证实 DrissionPage 同步 get 导航调用；不表示已执行、导航成功或网络可达。"
    if kind == "dom_read":
        return "静态识别的已证实 DrissionPage 标题/元素文本读取；不表示已执行、读取成功或存在网页文本。"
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
        "provenance": {"source": "static-ast", "rule": "drission_sync_flow"},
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
    return "drission-edge:%s:%s->%s@%d:%d" % (
        kind,
        from_id,
        to_id,
        anchor["startLine"],
        anchor["startColumn"],
    )


def _flow_edge(from_id, to_id, kind, anchor, certainty, rule, scope):
    if scope == "function":
        why = "函数定义到已证实同步 DrissionPage 动作的静态关系；不表示函数被调用或动作已执行。"
    elif scope == "module":
        why = "模块脚本块到已证实同步 DrissionPage 动作的静态关系；不表示已导入、已运行或动作已执行。"
    else:
        why = "直接启动块到已证实同步 DrissionPage 动作的静态关系；直接运行时可能到达，不表示已执行或动作成功。"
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


def _source_order_edge(from_id, to_id, anchor, certainty):
    return {
        "id": _edge_id("source_order", from_id, to_id, anchor),
        "from": from_id,
        "to": to_id,
        "kind": "source_order",
        "binding": "static",
        "anchor": anchor,
        "provenance": {"source": "static-ast", "rule": "drission_sync_source_order"},
        "certainty": certainty,
        "why": "同一顺序语句块内的源码次序；不代表实际运行顺序、跨分支顺序或已经执行。",
    }


def _limit_diagnostic():
    return {
        "code": "drission_limit_actions",
        "severity": "warning",
        "message": "DrissionPage 静态扩展超过 %d 个新增动作上限，已保持原图且未写入截断结果。"
        % MAX_NEW_ACTIONS,
        "path": None,
        "anchor": None,
        "provenance": {"source": "static-ast", "rule": "drission_sync_limit_actions"},
        "certainty": "confirmed",
    }


def _analyze_scope_script(
    mod,
    scope,
    body,
    anchor_node,
    clean,
    common,
    pre_scan_stmts,
    allow_defs,
    allow_dp_import,
    check_alias_collision,
    guard_ids=None,
):
    anchor = mod["anchors"].anchor(anchor_node)
    if anchor is None:
        return None
    scan = _strict_scan(
        pre_scan_stmts,
        set(clean),
        frozenset(),
        allow_defs,
        allow_dp_import,
        check_alias_collision,
        common,
    )
    if not scan["valid"]:
        return None
    if scope == "module":
        rule = "drission_sync_module"
        root_ctx = ("definite", frozenset())
        qualname = "<module>"
    else:
        rule = "drission_sync_main"
        root_ctx = ("conditional", frozenset(("guarded_by_if",)))
        qualname = "<main>"
    owner_id = "drission:browser_script:%s:%s@%d:%d" % (
        mod["path"],
        scope,
        anchor["startLine"],
        anchor["startColumn"],
    )
    analyzer = _ScopeAnalyzer(
        mod,
        None,
        qualname,
        clean,
        scan["tainted"],
        False,
        body=body,
        owner_id=owner_id,
        symbol=None,
        root_ctx=root_ctx,
        guard_ids=guard_ids,
        module_mode=(scope == "module"),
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


def _plan_script(script, existing, planned_nodes, planned_edges):
    owner_node = _script_node(
        script["scope"], script["analyzer"].path, script["anchor"], script["owner_id"]
    )
    old_owner = existing["nodes"].get(script["owner_id"])
    if old_owner is not None:
        if old_owner != owner_node:
            return False
    else:
        planned_nodes.append(owner_node)
    for action in script["actions"]:
        planned_nodes.append(_operation_node(script["analyzer"], action))
        planned_edges.append(
            _flow_edge(
                script["owner_id"],
                action["node_id"],
                action["kind"],
                action["anchor"],
                action["certainty"],
                script["rule"],
                script["scope"],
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
    return True


def _function_params(fn):
    args = fn.args
    params = set()
    all_args = (
        list(getattr(args, "posonlyargs", []))
        + list(args.args)
        + list(getattr(args, "kwonlyargs", []))
    )
    for arg in all_args:
        params.add(arg.arg)
    if args.vararg is not None:
        params.add(args.vararg.arg)
    if args.kwarg is not None:
        params.add(args.kwarg.arg)
    return params


def augment_drission(files, graph, common):
    """Extend a valid schema-1 static graph with proven DrissionPage sync flow."""
    resolved = _resolve_common(common)
    if resolved is None:
        return graph
    if not isinstance(graph, dict):
        return graph
    existing = resolved["_validate_graph"](graph, None)
    if existing is None:
        return graph
    if not _has_drission_candidate(files):
        return graph
    prepared = resolved["_prepare_inputs"](files)
    if prepared is None or not resolved["_matches_prepared"](graph, prepared):
        return graph
    for item in prepared["files"]:
        parts = item["path"].split("/")
        for seg in parts[:-1]:
            if seg.casefold() == "drissionpage":
                return graph
        if parts[-1][:-3].casefold() == "drissionpage":
            return graph

    planned_nodes = []
    planned_edges = []
    total_actions = 0

    for mod in prepared["files"]:
        clean, counts, main_ok = _module_info(mod, resolved)
        if not clean:
            continue
        tree = mod["tree"]
        guards = []
        if main_ok:
            for stmt in tree.body:
                if isinstance(stmt, ast.If) and resolved["_is_main_guard"](stmt.test):
                    guards.append(stmt)
        guard_ids = {id(g) for g in guards}
        if tree.body:
            module_scan_stmts = [
                stmt for stmt in tree.body if id(stmt) not in guard_ids
            ]
            script = _analyze_scope_script(
                mod,
                "module",
                tree.body,
                tree.body[0],
                clean,
                resolved,
                pre_scan_stmts=module_scan_stmts,
                allow_defs=True,
                allow_dp_import=True,
                check_alias_collision=False,
                guard_ids=guard_ids,
            )
            if script is not None:
                total_actions += len(script["actions"])
                if total_actions > MAX_NEW_ACTIONS:
                    return resolved["_merge_and_return"](
                        graph, existing, [], [], [_limit_diagnostic()]
                    )
                if not _plan_script(script, existing, planned_nodes, planned_edges):
                    return graph
        for guard in guards:
            script = _analyze_scope_script(
                mod,
                "main",
                guard.body,
                guard,
                clean,
                resolved,
                pre_scan_stmts=guard.body,
                allow_defs=False,
                allow_dp_import=False,
                check_alias_collision=True,
            )
            if script is not None:
                total_actions += len(script["actions"])
                if total_actions > MAX_NEW_ACTIONS:
                    return resolved["_merge_and_return"](
                        graph, existing, [], [], [_limit_diagnostic()]
                    )
                if not _plan_script(script, existing, planned_nodes, planned_edges):
                    return graph

        name_counts = {}
        for stmt in tree.body:
            if isinstance(stmt, ast.FunctionDef):
                name_counts[stmt.name] = name_counts.get(stmt.name, 0) + 1
        for stmt in tree.body:
            if not isinstance(stmt, ast.FunctionDef):
                continue
            if name_counts.get(stmt.name, 0) != 1:
                continue
            if stmt.decorator_list or getattr(stmt, "type_params", None):
                continue
            params = _function_params(stmt)
            scan = _strict_scan(
                stmt.body,
                set(clean),
                params,
                False,
                False,
                True,
                resolved,
            )
            if not scan["valid"]:
                continue
            analyzer = _ScopeAnalyzer(
                mod, stmt, stmt.name, clean, scan["tainted"], scan["generator"]
            )
            actions, source_orders = analyzer.run()
            if not actions:
                continue
            total_actions += len(actions)
            if total_actions > MAX_NEW_ACTIONS:
                return resolved["_merge_and_return"](
                    graph, existing, [], [], [_limit_diagnostic()]
                )
            fn_id = analyzer.fn_id
            fn_anchor = analyzer.anchors.anchor(analyzer.fn)
            if fn_anchor is None:
                return graph
            old_fn = existing["nodes"].get(fn_id)
            if old_fn is not None:
                if not _existing_function_matches(old_fn, analyzer, fn_anchor):
                    return graph
            if _has_conflicting_function_node(
                existing["nodes"], analyzer, fn_anchor, fn_id
            ):
                return graph
            if old_fn is None:
                fn_node = _function_node(analyzer, resolved)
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
                        "drission_sync_flow",
                        "function",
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

    if not planned_nodes and not planned_edges:
        return graph
    return resolved["_merge_and_return"](graph, existing, planned_nodes, planned_edges, [])