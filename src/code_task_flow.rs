//! P2 code-flow static-analysis read path (trusted local host only).
//!
//! The frontend sends only closed operation DTOs (`graph` by `codeTaskId`,
//! `source` by `codeTaskId` + `versionDigest` + opaque `sourceId`). This module
//! takes a bounded, host-owned snapshot of the active managed archive while the
//! caller holds its short store lock, runs the bundled phase0 / phase0-detail
//! static Python parsers and, for Playwright- or DrissionPage-candidate graphs,
//! the bundled trusted static browser adapters over stdin in a per-parse
//! exclusive workspace outside that lock, and the caller re-verifies the active
//! version/integrity before returning any graph. Source text is fetched one
//! verified file at a time. It never accepts frontend filesystem paths or
//! commands and never touches the run gate.

use product_import_native::{
    ImportCore, RunAccessError, VerifiedStaticArchive, read_verified_static_archive,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::HostError;

const MAX_PY_FILES: usize = 32;
const MAX_PY_TOTAL_BYTES: usize = 262_144;
const MAX_SOURCE_FILE_BYTES: usize = 262_144;
const MAX_GRAPH_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_ANNOTATION_NODES: usize = 8;
const MAX_ANNOTATION_NODE_ID_CHARS: usize = 512;
const PARSER_TIMEOUT: Duration = Duration::from_secs(20);
const ANNOTATION_FAILURE_EXIT: i32 = 70;
const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;

static NEXT_PARSE_WORKSPACE: AtomicU64 = AtomicU64::new(0);

const SEMANTIC_IR_PY: &str =
    include_str!("../code-flow-canvas-poc/phase0/semantic_ir.py");
const DETAIL_IR_PY: &str =
    include_str!("../code-flow-canvas-poc/phase0-detail/detail_ir.py");
const PLAYWRIGHT_IR_PY: &str =
    include_str!("../code-flow-canvas-poc/phase0/playwright_ir.py");
const DRISSION_IR_PY: &str =
    include_str!("../code-flow-canvas-poc/phase0/drission_ir.py");
const ANNOTATION_OUTLINE_PY: &str =
    include_str!("../code-flow-canvas-poc/phase0/annotation_outline.py");

/// Host-owned adapter script. It reads managed Python text from stdin only,
/// loads the two accepted static analyzers from the fixed host argv paths and
/// obtains the fixed, host-embedded Playwright/DrissionPage adapters strictly
/// from the driver's own private directory by their fixed basenames
/// `playwright_ir.py` and `drission_ir.py`. Playwright augmentation runs only
/// for a static schema1, same-version, `status == "complete"`, `ok is True`
/// graph with a managed `.py` source mentioning `playwright`; DrissionPage
/// augmentation runs afterwards only for such a graph with a managed `.py`
/// source mentioning `drissionpage`, reusing the Playwright bundle's
/// `trusted_browser_common_v1()` helper namespace. When the host-only
/// `annotationNodeIds` request field is present, it loads the fixed
/// `annotation_outline.py` helper by basename from that same private directory
/// and attaches its outline as `annotationOutline`. It never imports or
/// executes analyzed source and never opens files other than those
/// host-written private scripts.
const DRIVER_PY: &str = r#"import json, os, runpy, sys

PW_ADAPTER_FILENAME = "playwright_ir.py"
PW_ASYNC_PROVENANCE_SOURCE = "static-ast"
PW_RULE_PREFIX = "playwright_sync"
PW_ACTION_RULE = "playwright_sync_flow"
PW_ASYNC_FUNCTION_RULE = "playwright_async_function"
PW_ASYNC_ACTION_RULE = "playwright_async_flow"
PW_ASYNC_SOURCE_ORDER_RULE = "playwright_async_source_order"
PW_ACTION_RULES = frozenset({
    "playwright_sync_flow",
    "playwright-navigation",
    "playwright-dom-read",
    "playwright-return",
    "playwright-yield-item",
})
PW_SOURCE_ORDER_RULES = frozenset({
    "playwright_sync_source_order",
    "playwright-source-order",
})
DR_SOURCE_ORDER_RULES = frozenset({"drission_sync_source_order"})
PW_BROWSER_SCRIPT_KIND = "browser_script"
PW_OP_LABELS = {
    "browser_navigation": "浏览器导航",
    "dom_read": "读取页面内容",
    "browser_return": "返回浏览器结果",
    "yield_item": "产出条目",
}
MAX_PW_STEPS = 256
FRAMEWORK_PW = "playwright"
FRAMEWORK_DR = "drissionpage"

DR_ADAPTER_FILENAME = "drission_ir.py"
DR_RULE_PREFIX = "drission_sync"
DR_ACTION_RULE = "drission_sync_flow"
DR_LIMIT_DIAGNOSTIC = "drission_limit_actions"
DR_API_LABELS = frozenset({
    "ChromiumPage.get",
    "ChromiumTab.get",
    "ChromiumPage.title",
    "ChromiumTab.title",
    "ChromiumPage.ele.text",
    "ChromiumTab.ele.text",
    "ChromiumElement.text",
})
DR_OP_LABELS = {
    "browser_navigation": "DrissionPage 浏览器导航",
    "dom_read": "DrissionPage 读取页面内容",
    "browser_return": "DrissionPage 返回浏览器结果",
    "yield_item": "DrissionPage 产出条目",
}

ANNOTATION_OUTLINE_FILENAME = "annotation_outline.py"
ANNOTATION_FAILURE_EXIT = 70

def is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)

def valid_managed_py(path, files):
    if not isinstance(files, dict) or not isinstance(path, str):
        return False
    if path not in files or not path.endswith(".py"):
        return False
    if not path or len(path) > 240 or path == "__init__.py":
        return False
    if (path.startswith("/") or path.startswith("~") or path.startswith(" ")
            or "\\" in path or ":" in path or "\u0000" in path or "\ufeff" in path):
        return False
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in path):
        return False
    for part in path.split("/"):
        if (not part or part in (".", "..") or len(part) > 100
                or part.endswith(".") or part.endswith(" ")):
            return False
    return True

def graph_is_valid(graph, version_id):
    if not isinstance(graph, dict):
        return False
    schema_version = graph.get("schemaVersion")
    if not is_int(schema_version) or schema_version != 1:
        return False
    if graph.get("mode") != "static":
        return False
    if graph.get("versionId") != version_id:
        return False
    if graph.get("status") != "complete":
        return False
    if graph.get("ok") is not True:
        return False
    nodes = graph.get("nodes")
    edges = graph.get("edges")
    if not isinstance(nodes, list) or not isinstance(edges, list):
        return False
    if not all(isinstance(node, dict) for node in nodes):
        return False
    if not all(isinstance(edge, dict) for edge in edges):
        return False
    return True

def has_playwright_candidate(files):
    if not isinstance(files, dict):
        return False
    for path, text in files.items():
        if not valid_managed_py(path, files):
            continue
        if isinstance(text, str) and "playwright" in text.lower():
            return True
    return False

def has_drission_candidate(files):
    if not isinstance(files, dict):
        return False
    for path, text in files.items():
        if not valid_managed_py(path, files):
            continue
        if isinstance(text, str) and "drissionpage" in text.lower():
            return True
    return False

def adapter_path(filename):
    script = sys.argv[0] if sys.argv else ""
    if script:
        private_dir = os.path.dirname(os.path.abspath(script))
    else:
        private_dir = os.path.dirname(os.path.abspath(__file__))
    resolved = os.path.abspath(os.path.join(private_dir, filename))
    if os.path.dirname(resolved) != private_dir:
        raise RuntimeError("adapter path unavailable")
    return resolved

def load_adapter(filename):
    namespace = runpy.run_path(adapter_path(filename))
    if not isinstance(namespace, dict):
        raise RuntimeError("adapter unavailable")
    return namespace

def load_and_augment_playwright(files, graph, version_id, namespace=None):
    if namespace is None:
        namespace = load_adapter(PW_ADAPTER_FILENAME)
    augment = namespace.get("augment_playwright") if isinstance(namespace, dict) else None
    if not callable(augment):
        raise RuntimeError("playwright adapter unavailable")
    augmented = augment(files, graph)
    if not graph_is_valid(augmented, version_id):
        raise RuntimeError("playwright adapter returned an invalid graph")
    if "sources" in augmented:
        raise RuntimeError("playwright adapter changed sources")
    return augmented

def load_and_augment_drission(files, graph, version_id, playwright_namespace):
    common_factory = (
        playwright_namespace.get("trusted_browser_common_v1")
        if isinstance(playwright_namespace, dict)
        else None
    )
    if not callable(common_factory):
        raise RuntimeError("browser common helper unavailable")
    common = common_factory()
    namespace = load_adapter(DR_ADAPTER_FILENAME)
    augment = namespace.get("augment_drission")
    if not callable(augment):
        raise RuntimeError("drission adapter unavailable")
    augmented = augment(files, graph, common)
    if not graph_is_valid(augmented, version_id):
        raise RuntimeError("drission adapter returned an invalid graph")
    if "sources" in augmented:
        raise RuntimeError("drission adapter changed sources")
    return augmented

def build_annotation_outline_checked(files, graph, version_id, node_ids):
    namespace = load_adapter(ANNOTATION_OUTLINE_FILENAME)
    build = namespace.get("build_annotation_outline") if isinstance(namespace, dict) else None
    if not callable(build):
        raise RuntimeError("annotation outline unavailable")
    outline = build(files, graph, version_id, node_ids)
    if not isinstance(outline, dict):
        raise RuntimeError("annotation outline invalid")
    return outline

def file_line_count(text):
    if not isinstance(text, str) or not text:
        return 1
    return text.count("\n") + (0 if text.endswith("\n") else 1)

def utf16_length(text):
    total = 0
    for ch in text:
        total += 2 if ord(ch) > 0xFFFF else 1
    return total

def action_anchor(node, files):
    anchor = node.get("anchor")
    if not isinstance(anchor, dict):
        return None
    path = anchor.get("path")
    if not valid_managed_py(path, files):
        return None
    node_path = node.get("path")
    if isinstance(node_path, str) and node_path != path:
        return None
    start_line = anchor.get("startLine")
    start_column = anchor.get("startColumn")
    end_line = anchor.get("endLine")
    end_column = anchor.get("endColumn")
    if not all(is_int(value) for value in (start_line, start_column, end_line, end_column)):
        return None
    if start_line < 1 or start_column < 0 or end_line < start_line or end_column < 0:
        return None
    if start_column > 10_000_000 or end_column > 10_000_000:
        return None
    max_line = file_line_count(files[path])
    if start_line > max_line or end_line > max_line:
        return None
    if start_line == end_line and end_column < start_column:
        return None
    lines = files[path].split("\n")
    if start_column > utf16_length(lines[start_line - 1]) or end_column > utf16_length(lines[end_line - 1]):
        return None
    column_unit = anchor.get("columnUnit")
    if column_unit is not None and column_unit != "utf16":
        return None
    return {
        "path": path,
        "startLine": start_line,
        "startColumn": start_column,
        "endLine": end_line,
        "endColumn": end_column,
        "columnUnit": "utf16",
    }

def provenance_rule(node):
    provenance = node.get("provenance")
    if isinstance(provenance, dict):
        rule = provenance.get("rule")
        if isinstance(rule, str):
            return rule
    return ""

def is_async_pw_rule(node, rule):
    if not isinstance(node, dict):
        return False
    provenance = node.get("provenance")
    if not isinstance(provenance, dict):
        return False
    if provenance.get("source") != PW_ASYNC_PROVENANCE_SOURCE:
        return False
    return provenance.get("rule") == rule

def has_invalid_async_pw_rule(node, allowed_rule):
    if not isinstance(node, dict):
        return False
    rule = provenance_rule(node)
    if not rule.startswith("playwright_async"):
        return False
    return not is_async_pw_rule(node, allowed_rule)

def rule_family(rule):
    if rule.startswith(DR_RULE_PREFIX):
        return FRAMEWORK_DR
    if rule.startswith(PW_RULE_PREFIX):
        return FRAMEWORK_PW
    return ""

def browser_action_framework(edge, source, target):
    if (has_invalid_async_pw_rule(edge, PW_ASYNC_ACTION_RULE)
            or has_invalid_async_pw_rule(target, PW_ASYNC_ACTION_RULE)):
        return ""
    edge_rule = provenance_rule(edge)
    target_rule = provenance_rule(target) if isinstance(target, dict) else ""
    edge_dr = edge_rule == DR_ACTION_RULE
    target_dr = target_rule == DR_ACTION_RULE
    edge_pw = edge_rule in PW_ACTION_RULES or is_async_pw_rule(edge, PW_ASYNC_ACTION_RULE)
    target_pw = (target_rule in PW_ACTION_RULES
                 or is_async_pw_rule(target, PW_ASYNC_ACTION_RULE))
    if edge_dr or target_dr:
        if edge_pw or target_pw:
            return ""
        return FRAMEWORK_DR
    if edge_pw or target_pw:
        return FRAMEWORK_PW
    if edge_rule.startswith("playwright") or target_rule.startswith("playwright"):
        return ""
    if rule_family(edge_rule) or rule_family(target_rule):
        return ""
    if isinstance(source, dict):
        source_rule = provenance_rule(source)
        if (source_rule.startswith(PW_RULE_PREFIX)
                or is_async_pw_rule(source, PW_ASYNC_FUNCTION_RULE)):
            return FRAMEWORK_PW
        if not source_rule and source.get("kind") == PW_BROWSER_SCRIPT_KIND:
            return FRAMEWORK_PW
    return ""

def contains_drission_limit(value):
    if value == DR_LIMIT_DIAGNOSTIC:
        return True
    if isinstance(value, dict):
        return (value.get("code") == DR_LIMIT_DIAGNOSTIC
                or value.get("kind") == DR_LIMIT_DIAGNOSTIC)
    if isinstance(value, list):
        return any(contains_drission_limit(item) for item in value[:64])
    return False

def drission_limit_diagnostic():
    return {
        "code": DR_LIMIT_DIAGNOSTIC,
        "kind": DR_LIMIT_DIAGNOSTIC,
        "message": "DrissionPage 动作超限，未应用",
    }

def build_browser_context(nodes, edges, files, graph_diagnostics=None):
    nodes_by_id = {}
    for node in nodes:
        if not isinstance(node, dict):
            continue
        node_id = node.get("id")
        if isinstance(node_id, str) and node_id not in nodes_by_id:
            nodes_by_id[node_id] = node
    direct_edges = {}
    edge_sources = set()
    source_order = []
    action_targets = set()
    for edge in edges:
        if not isinstance(edge, dict):
            continue
        edge_kind = edge.get("kind")
        from_id = edge.get("from")
        to_id = edge.get("to")
        if not isinstance(edge_kind, str) or not isinstance(from_id, str) or not isinstance(to_id, str):
            continue
        if edge_kind == "source_order":
            rule = provenance_rule(edge)
            if (rule in PW_SOURCE_ORDER_RULES or rule in DR_SOURCE_ORDER_RULES
                    or is_async_pw_rule(edge, PW_ASYNC_SOURCE_ORDER_RULE)):
                source_order.append((from_id, to_id))
            continue
        if edge_kind not in PW_OP_LABELS:
            continue
        target = nodes_by_id.get(to_id)
        if not isinstance(target, dict) or target.get("kind") != edge_kind:
            continue
        framework = browser_action_framework(edge, nodes_by_id.get(from_id), target)
        if not framework:
            continue
        edge_sources.add(from_id)
        direct_edges.setdefault(from_id, []).append((to_id, edge_kind, framework))
        action_targets.add(to_id)
    action_anchors = {}
    for action_id in action_targets:
        node = nodes_by_id.get(action_id)
        if not isinstance(node, dict):
            continue
        anchor = action_anchor(node, files)
        if anchor is not None:
            action_anchors[action_id] = (node.get("kind"), anchor)
    if source_order:
        source_order = [
            (from_id, to_id)
            for from_id, to_id in source_order
            if from_id in action_targets and to_id in action_targets
        ]
    return {
        "nodes_by_id": nodes_by_id,
        "direct_edges": direct_edges,
        "edge_sources": edge_sources,
        "source_order": source_order,
        "action_anchors": action_anchors,
        "limit_marked": contains_drission_limit(graph_diagnostics),
    }

def is_browser_owner(node, context):
    if not isinstance(node, dict):
        return False
    kind = node.get("kind")
    rule = provenance_rule(node)
    node_id = node.get("id")
    if (kind in ("entry", "function", PW_BROWSER_SCRIPT_KIND)
            and isinstance(node_id, str) and node_id in context["edge_sources"]):
        return True
    if kind == PW_BROWSER_SCRIPT_KIND:
        return True
    if kind == "function" and (rule.startswith(PW_RULE_PREFIX)
            or is_async_pw_rule(node, PW_ASYNC_FUNCTION_RULE)):
        return True
    if kind in ("function", "entry") and rule.startswith(DR_RULE_PREFIX):
        return True
    return False

def browser_action_label(node, action_kind, framework):
    if framework == FRAMEWORK_PW:
        return PW_OP_LABELS[action_kind]
    if framework == FRAMEWORK_DR:
        if isinstance(node, dict):
            provenance = node.get("provenance")
            if isinstance(provenance, dict):
                prov_api = provenance.get("api")
                if isinstance(prov_api, str) and prov_api in DR_API_LABELS:
                    return prov_api
            for key in ("api", "label", "symbol", "method", "call", "name"):
                value = node.get(key)
                if isinstance(value, str) and value in DR_API_LABELS:
                    return value
        return DR_OP_LABELS[action_kind]
    return DR_OP_LABELS[action_kind]

def derive_browser_detail(owner, context):
    # Shared browser detail: validated anchors and provenance-selected labels
    # only; browser_return steps stay results, never storage or raw values.
    owner_id = owner.get("id")
    steps = []
    owner_has_drission = provenance_rule(owner).startswith(DR_RULE_PREFIX)
    if isinstance(owner_id, str):
        direct = []
        seen = set()
        saw_drission = owner_has_drission
        for action_id, edge_kind, framework in context["direct_edges"].get(owner_id, ()):
            if framework == FRAMEWORK_DR:
                owner_has_drission = True
                saw_drission = True
            if action_id in seen:
                continue
            seen.add(action_id)
            info = context["action_anchors"].get(action_id)
            if info is None:
                continue
            action_kind, anchor = info
            if action_kind != edge_kind:
                continue
            direct.append((action_id, action_kind, anchor, framework))
        # Legacy PW-only graphs keep the original per-owner detail budget.
        if not saw_drission and len(direct) > MAX_PW_STEPS:
            direct = direct[:MAX_PW_STEPS]
        if direct:
            action_ids = {item[0] for item in direct}
            by_action = {item[0]: item for item in direct}
            indegree = {item[0]: 0 for item in direct}
            outgoing = {item[0]: [] for item in direct}
            for from_id, to_id in context["source_order"]:
                if from_id == to_id or from_id not in action_ids or to_id not in action_ids:
                    continue
                outgoing[from_id].append(to_id)
                indegree[to_id] += 1

            def order_key(action_id):
                _, action_kind, anchor, _ = by_action[action_id]
                return (anchor["path"], anchor["startLine"], anchor["startColumn"],
                        anchor["endLine"], anchor["endColumn"], action_kind)

            ready = sorted((aid for aid, degree in indegree.items() if degree == 0),
                           key=order_key)
            ordered = []
            while ready:
                current = ready.pop(0)
                ordered.append(current)
                for next_id in outgoing[current]:
                    indegree[next_id] -= 1
                    if indegree[next_id] == 0:
                        ready.append(next_id)
                ready.sort(key=order_key)
            if len(ordered) < len(direct):
                for action_id, _, _, _ in direct:
                    if action_id not in ordered:
                        ordered.append(action_id)
                ordered.sort(key=order_key)
            for action_id in ordered:
                _, action_kind, anchor, framework = by_action[action_id]
                label = browser_action_label(
                    context["nodes_by_id"].get(action_id), action_kind, framework
                )
                steps.append({
                    "type": action_kind,
                    "label": label,
                    "anchor": anchor,
                })
    diagnostics = []
    owner_marked = (contains_drission_limit(owner.get("diagnostics"))
                    or contains_drission_limit(owner.get("diagnostic")))
    if owner_marked or (context.get("limit_marked") and owner_has_drission):
        diagnostics.append(drission_limit_diagnostic())
    return {
        "steps": steps,
        "edges": [],
        "precision": "",
        "entry": "",
        "diagnostics": diagnostics,
    }

def main():
    payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    version_id = payload["versionId"]
    title = payload["title"]
    files = payload["files"]
    annotation_requested = "annotationNodeIds" in payload
    annotation_node_ids = payload.get("annotationNodeIds") if annotation_requested else None
    semantic = runpy.run_path(sys.argv[1])
    detail = runpy.run_path(sys.argv[2])
    analyze = semantic["analyze"]
    build_details = detail["build_details"]
    graph = analyze(files, version_id)
    if graph_is_valid(graph, version_id):
        playwright_candidate = has_playwright_candidate(files)
        drission_candidate = has_drission_candidate(files)
        playwright_namespace = None
        if playwright_candidate or drission_candidate:
            playwright_namespace = load_adapter(PW_ADAPTER_FILENAME)
        if playwright_candidate:
            graph = load_and_augment_playwright(
                files, graph, version_id, playwright_namespace
            )
        if drission_candidate:
            graph = load_and_augment_drission(
                files, graph, version_id, playwright_namespace
            )
    details = {}
    nodes = graph.get("nodes") if isinstance(graph, dict) else None
    edges = graph.get("edges") if isinstance(graph, dict) else None
    browser_context = None
    if isinstance(nodes, list) and isinstance(edges, list):
        browser_context = build_browser_context(
            nodes,
            edges,
            files,
            graph.get("diagnostics") if isinstance(graph, dict) else None,
        )
    if isinstance(nodes, list):
        for node in nodes:
            if not isinstance(node, dict):
                continue
            kind = node.get("kind")
            node_id = node.get("id")
            if browser_context is not None and is_browser_owner(node, browser_context):
                if isinstance(node_id, str):
                    details[node_id] = derive_browser_detail(node, browser_context)
                continue
            if kind not in ("entry", "function"):
                continue
            anchor = node.get("anchor")
            name = node.get("name")
            path = node.get("path")
            if not isinstance(node_id, str) or not isinstance(anchor, dict):
                continue
            start = anchor.get("startLine")
            if (not isinstance(name, str) or not isinstance(path, str)
                    or not isinstance(start, int) or isinstance(start, bool) or start < 1):
                continue
            try:
                built = build_details(files, {
                    "symbol": name,
                    "path": path,
                    "anchor": {"startLine": start - 1},
                })
            except Exception:
                continue
            if not isinstance(built, dict):
                continue
            steps = []
            raw_steps = built.get("steps")
            if isinstance(raw_steps, list):
                for raw_step in raw_steps:
                    if not isinstance(raw_step, dict):
                        continue
                    step_start = raw_step.get("start")
                    step_end = raw_step.get("end")
                    if not isinstance(step_start, dict) or not isinstance(step_end, dict):
                        continue
                    s_line = step_start.get("line")
                    s_col = step_start.get("column")
                    e_line = step_end.get("line")
                    e_col = step_end.get("column")
                    if not all(isinstance(v, int) and not isinstance(v, bool)
                               for v in (s_line, s_col, e_line, e_col)):
                        continue
                    step = dict(raw_step)
                    step["anchor"] = {
                        "path": path,
                        "startLine": s_line + 1,
                        "startColumn": s_col,
                        "endLine": e_line + 1,
                        "endColumn": e_col,
                        "columnUnit": "utf16",
                    }
                    steps.append(step)
            details[node_id] = {
                "steps": steps,
                "edges": built.get("edges") if isinstance(built.get("edges"), list) else [],
                "precision": built.get("precision") if isinstance(built.get("precision"), str) else "",
                "entry": built.get("entry") if isinstance(built.get("entry"), str) else "",
                "diagnostics": built.get("diagnostics") if isinstance(built.get("diagnostics"), list) else [],
            }
    snapshot = {
        "schemaVersion": 1,
        "versionId": graph.get("versionId") if isinstance(graph, dict) else version_id,
        "title": title,
        "mode": "static",
        "graph": graph,
        "details": details,
    }
    if annotation_requested:
        if not graph_is_valid(graph, version_id):
            raise SystemExit(ANNOTATION_FAILURE_EXIT)
        try:
            snapshot["annotationOutline"] = build_annotation_outline_checked(
                files, graph, version_id, annotation_node_ids
            )
        except Exception:
            raise SystemExit(ANNOTATION_FAILURE_EXIT) from None
    sys.stdout.buffer.write(
        json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    )
    sys.stdout.buffer.flush()

if __name__ == "__main__":
    main()
"#;

/// Host-provided parser dependency. `None` (missing interpreter, runtime base
/// dir or parser files) keeps code flow closed with `static-parser-unavailable`.
/// `runtime_dir` is a host-owned absolute base directory; each parse gets its
/// own freshly created, exclusively populated workspace below it.
#[derive(Debug, Clone)]
pub struct StaticParserConfig {
    pub python_path: Option<PathBuf>,
    pub runtime_dir: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub enum FlowRequest {
    Graph {
        code_task_id: String,
    },
    Source {
        code_task_id: String,
        version_digest: String,
        source_id: String,
    },
}

pub fn parse_flow_request(value: &Value) -> Result<FlowRequest, HostError> {
    let object = value
        .as_object()
        .ok_or_else(|| HostError::new("host-invalid-request"))?;
    let op = object
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| HostError::new("host-invalid-request"))?;
    match op {
        "graph" => {
            let object = exact_object(value, &["op", "codeTaskId"])?;
            let code_task_id = string_field(object, "codeTaskId")?;
            Ok(FlowRequest::Graph { code_task_id })
        }
        "source" => {
            let object = exact_object(value, &["op", "codeTaskId", "versionDigest", "sourceId"])?;
            Ok(FlowRequest::Source {
                code_task_id: string_field(object, "codeTaskId")?,
                version_digest: string_field(object, "versionDigest")?,
                source_id: string_field(object, "sourceId")?,
            })
        }
        _ => Err(HostError::new("host-invalid-request")),
    }
}

fn exact_object<'a>(
    value: &'a Value,
    expected: &[&str],
) -> Result<&'a Map<String, Value>, HostError> {
    let object = value
        .as_object()
        .ok_or_else(|| HostError::new("host-invalid-request"))?;
    if object.len() != expected.len() || !expected.iter().all(|key| object.contains_key(*key)) {
        return Err(HostError::new("host-invalid-request"));
    }
    Ok(object)
}

fn string_field(object: &Map<String, Value>, key: &str) -> Result<String, HostError> {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| HostError::new("host-invalid-request"))
}

fn valid_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn valid_version_digest(value: &str) -> bool {
    value
        .strip_prefix("sha256:")
        .is_some_and(|hex| valid_hex(hex, 64))
}

fn valid_source_id(value: &str) -> bool {
    value
        .strip_prefix("s-")
        .is_some_and(|hex| valid_hex(hex, 32))
}

pub fn validate_source_request(version_digest: &str, source_id: &str) -> Result<(), HostError> {
    if !valid_version_digest(version_digest) || !valid_source_id(source_id) {
        return Err(HostError::new("host-invalid-request"));
    }
    Ok(())
}

pub fn validate_annotation_version(version_digest: &str) -> Result<(), HostError> {
    if !valid_version_digest(version_digest) {
        return Err(HostError::new("host-invalid-request"));
    }
    Ok(())
}

pub fn validate_annotation_node_ids(node_ids: &[String]) -> Result<(), HostError> {
    if node_ids.is_empty() || node_ids.len() > MAX_ANNOTATION_NODES {
        return Err(HostError::new("host-invalid-request"));
    }
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    for node_id in node_ids {
        let length = node_id.chars().count();
        if length == 0
            || length > MAX_ANNOTATION_NODE_ID_CHARS
            || node_id.chars().any(|ch| ch.is_control())
            || !seen.insert(node_id.as_str())
        {
            return Err(HostError::new("host-invalid-request"));
        }
    }
    Ok(())
}

pub fn validate_annotation_request(
    version_digest: &str,
    node_ids: &[String],
) -> Result<(), HostError> {
    validate_annotation_version(version_digest)?;
    validate_annotation_node_ids(node_ids)
}

/// Bounded, host-owned read-only copy of the verified active archive's Python
/// sources. It is built under the caller's short lock and contains no host
/// filesystem paths and no live archive/file handles.
#[derive(Debug, Clone)]
pub struct FlowSnapshot {
    code_task_id: String,
    display_name: String,
    version_label: String,
    version_digest: String,
    files: BTreeMap<String, String>,
}

impl FlowSnapshot {
    /// Verify the captured snapshot belongs to the expected active version
    /// digest without exposing source files to callers.
    pub fn ensure_expected_digest(&self, expected_digest: &str) -> Result<(), HostError> {
        validate_annotation_version(expected_digest)?;
        if self.version_digest != expected_digest {
            return Err(HostError::new("current-version-changed"));
        }
        Ok(())
    }
}

/// Verify the currently active managed archive through the native core and
/// copy only its bounded Python source text into an owned snapshot. Callers
/// must invoke this while holding their short store lock, then drop the lock
/// before parsing.
pub fn verify_snapshot(core: &ImportCore, code_task_id: &str) -> Result<FlowSnapshot, HostError> {
    let archive = read_archive(core, code_task_id)?;
    let files = collect_python_sources(&archive)?;
    Ok(FlowSnapshot {
        code_task_id: archive.code_task_id().to_string(),
        display_name: archive.display_name().to_string(),
        version_label: archive.version_label().to_string(),
        version_digest: archive.version_digest().to_string(),
        files,
    })
}

/// Reject a parsed result if the active managed version changed, disappeared or
/// now fails integrity verification between snapshot capture and completion.
/// The caller obtains `current` through a fresh `verify_snapshot` after parsing.
pub fn ensure_snapshot_current(
    expected: &FlowSnapshot,
    current: &FlowSnapshot,
) -> Result<(), HostError> {
    if expected.code_task_id != current.code_task_id
        || expected.version_digest != current.version_digest
        || expected.version_label != current.version_label
        || expected.display_name != current.display_name
        || expected.files != current.files
    {
        return Err(HostError::new("current-version-changed"));
    }
    Ok(())
}

/// Parsed static graph plus verified source metadata, not yet exposed as a
/// response until the caller re-validates the active version.
#[derive(Debug)]
pub struct ParsedGraph {
    snapshot: Value,
    sources: Vec<Value>,
}

impl ParsedGraph {
    pub fn into_value(self, flow: &FlowSnapshot) -> Value {
        json!({
            "status": "ok",
            "codeTaskId": flow.code_task_id.as_str(),
            "versionLabel": flow.version_label.as_str(),
            "versionDigest": flow.version_digest.as_str(),
            "snapshot": self.snapshot,
            "sources": self.sources,
        })
    }
}

/// Run the embedded static parsers over the owned snapshot outside any shared
/// store lock. No frontend-supplied path, command or interpreter is accepted.
pub fn parse_graph_snapshot(
    parser: Option<&StaticParserConfig>,
    flow: &FlowSnapshot,
) -> Result<ParsedGraph, HostError> {
    let snapshot = generate_snapshot(parser, flow)?;
    let sources = referenced_sources(&snapshot, flow);
    Ok(ParsedGraph { snapshot, sources })
}

/// Return the exact verified static graph plus the trusted AST annotation
/// outline for 1-8 unique owner node ids bound to an existing version digest.
/// Source files and source text are never returned.
pub fn parse_annotation_context(
    parser: Option<&StaticParserConfig>,
    flow: &FlowSnapshot,
    expected_digest: &str,
    node_ids: &[String],
) -> Result<(Value, Value), HostError> {
    validate_annotation_request(expected_digest, node_ids)?;
    flow.ensure_expected_digest(expected_digest)?;
    let (snapshot, outline) = generate_snapshot_with_annotation(parser, flow, node_ids)?;
    let graph = snapshot
        .get("graph")
        .cloned()
        .ok_or_else(|| HostError::new("annotation-context-failed"))?;
    Ok((graph, outline))
}

/// Return one verified source file from an owned snapshot, bound to the exact
/// active version digest the caller presented.
pub fn execute_source_snapshot(
    flow: &FlowSnapshot,
    version_digest: &str,
    source_id: &str,
) -> Result<Value, HostError> {
    if flow.version_digest != version_digest {
        return Err(HostError::new("current-version-changed"));
    }
    let mut selected: Option<(&str, &str)> = None;
    for (path, text) in &flow.files {
        if source_id_for(flow.version_digest.as_str(), path) == source_id {
            selected = Some((path.as_str(), text.as_str()));
            break;
        }
    }
    let Some((path, text)) = selected else {
        return Err(HostError::new("source-not-found"));
    };
    if text.len() > MAX_SOURCE_FILE_BYTES {
        return Err(HostError::new("source-too-large"));
    }
    Ok(json!({
        "status": "ok",
        "codeTaskId": flow.code_task_id.as_str(),
        "versionDigest": flow.version_digest.as_str(),
        "sourceId": source_id,
        "path": path,
        "text": text,
    }))
}

fn read_archive(
    core: &ImportCore,
    code_task_id: &str,
) -> Result<VerifiedStaticArchive, HostError> {
    match read_verified_static_archive(core, code_task_id) {
        Ok(archive) => Ok(archive),
        Err(RunAccessError::InvalidCodeTaskId) => Err(HostError::new("invalid-code-task-id")),
        Err(RunAccessError::NotRegistered) => Err(HostError::new("not-registered")),
        Err(RunAccessError::ArchiveIntegrity(_)) => {
            Err(HostError::new("archive-integrity-failed"))
        }
        Err(RunAccessError::Storage(_)) => Err(HostError::new("store-unavailable")),
        Err(_) => Err(HostError::new("flow-unavailable")),
    }
}

/// Managed Python paths relative to the package's `src/` import root. Only
/// verified snapshot entries are considered; host paths never appear here.
fn collect_python_sources(
    archive: &VerifiedStaticArchive,
) -> Result<BTreeMap<String, String>, HostError> {
    let mut raw: BTreeMap<String, &[u8]> = BTreeMap::new();
    for file in archive.files() {
        let relative = file.relative_path();
        let Some(py_path) = relative.strip_prefix("src/") else {
            continue;
        };
        if !py_path.ends_with(".py") {
            continue;
        }
        if !valid_parser_path(py_path) {
            return Err(HostError::new("flow-path-unsupported"));
        }
        raw.insert(py_path.to_string(), file.bytes());
    }
    if raw.len() > MAX_PY_FILES {
        return Err(HostError::new("flow-too-large"));
    }
    let mut total = 0usize;
    let mut files = BTreeMap::new();
    for (path, bytes) in raw {
        total = total.saturating_add(bytes.len());
        if total > MAX_PY_TOTAL_BYTES {
            return Err(HostError::new("flow-too-large"));
        }
        let text = std::str::from_utf8(bytes)
            .map_err(|_| HostError::new("flow-source-unreadable"))?;
        files.insert(path, text.to_string());
    }
    Ok(files)
}

/// Mirrors the accepted P0/P0-detail managed path contract. Paths come from
/// the native-verified snapshot, never from frontend input.
fn valid_parser_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 240 || path == "__init__.py" {
        return false;
    }
    if path.starts_with('/')
        || path.contains('\\')
        || path.contains(':')
        || path.contains('\0')
        || path.starts_with('~')
        || path.starts_with(' ')
        || path.contains('\u{feff}')
        || path.chars().any(|ch| ch.is_control())
    {
        return false;
    }
    path.split('/').all(|part| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && part.len() <= 100
            && !part.ends_with('.')
            && !part.ends_with(' ')
    })
}

fn source_id_for(version_digest: &str, path: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(b"opensilk-code-flow-source-v1\0");
    hasher.update(version_digest.as_bytes());
    hasher.update(b"\0");
    hasher.update(path.as_bytes());
    let digest = hex_lower(&hasher.finalize());
    format!("s-{}", &digest[..32])
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn sanitize_title(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .filter(|ch| !ch.is_control())
        .take(200)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "未命名项目".to_string()
    } else {
        trimmed.to_string()
    }
}

fn generate_snapshot(
    parser: Option<&StaticParserConfig>,
    flow: &FlowSnapshot,
) -> Result<Value, HostError> {
    let (snapshot, _outline) = generate_snapshot_inner(parser, flow, None)?;
    Ok(snapshot)
}

fn generate_snapshot_with_annotation(
    parser: Option<&StaticParserConfig>,
    flow: &FlowSnapshot,
    node_ids: &[String],
) -> Result<(Value, Value), HostError> {
    let (snapshot, outline) = generate_snapshot_inner(parser, flow, Some(node_ids))?;
    let outline = outline.ok_or_else(|| HostError::new("annotation-context-failed"))?;
    Ok((snapshot, outline))
}

fn generate_snapshot_inner(
    parser: Option<&StaticParserConfig>,
    flow: &FlowSnapshot,
    annotation_node_ids: Option<&[String]>,
) -> Result<(Value, Option<Value>), HostError> {
    let config = parser.ok_or_else(|| HostError::new("static-parser-unavailable"))?;
    let python = config
        .python_path
        .as_ref()
        .ok_or_else(|| HostError::new("static-parser-unavailable"))?;
    let runtime = config
        .runtime_dir
        .as_ref()
        .ok_or_else(|| HostError::new("static-parser-unavailable"))?;
    if !python.is_absolute() || !python.is_file() || !runtime.is_absolute() {
        return Err(HostError::new("static-parser-unavailable"));
    }
    let title = sanitize_title(&flow.display_name);
    let input = match annotation_node_ids {
        Some(node_ids) => json!({
            "versionId": flow.version_digest.as_str(),
            "title": title.as_str(),
            "files": &flow.files,
            "annotationNodeIds": node_ids,
        }),
        None => json!({
            "versionId": flow.version_digest.as_str(),
            "title": title.as_str(),
            "files": &flow.files,
        }),
    };
    let input_bytes =
        serde_json::to_vec(&input).map_err(|_| HostError::new("static-parser-failed"))?;
    let output = run_parser(python, runtime, &input_bytes)?;
    let mut snapshot: Value =
        serde_json::from_slice(&output).map_err(|_| HostError::new("static-parser-failed"))?;
    let outline = extract_annotation_outline(&mut snapshot, annotation_node_ids.is_some())?;
    validate_snapshot(&mut snapshot, &flow.version_digest, &title)?;
    if let (Some(outline), Some(node_ids)) = (outline.as_ref(), annotation_node_ids) {
        validate_annotation_outline(outline, &flow.version_digest, node_ids, &snapshot)?;
    }
    Ok((snapshot, outline))
}

fn extract_annotation_outline(
    snapshot: &mut Value,
    annotation_requested: bool,
) -> Result<Option<Value>, HostError> {
    if annotation_requested {
        let object = snapshot
            .as_object_mut()
            .ok_or_else(|| HostError::new("annotation-context-failed"))?;
        let outline = object
            .remove("annotationOutline")
            .ok_or_else(|| HostError::new("annotation-context-failed"))?;
        if !outline.is_object() {
            return Err(HostError::new("annotation-context-failed"));
        }
        Ok(Some(outline))
    } else {
        let object = snapshot
            .as_object_mut()
            .ok_or_else(|| HostError::new("static-parser-failed"))?;
        if object.contains_key("annotationOutline") {
            return Err(HostError::new("static-parser-failed"));
        }
        Ok(None)
    }
}

fn validate_annotation_outline(
    outline: &Value,
    version_digest: &str,
    node_ids: &[String],
    snapshot: &Value,
) -> Result<(), HostError> {
    let invalid = || HostError::new("annotation-context-failed");
    let object = outline.as_object().ok_or_else(invalid)?;
    if object.len() != 3
        || object.get("schemaVersion").and_then(Value::as_u64) != Some(1)
        || object.get("versionId").and_then(Value::as_str) != Some(version_digest)
    {
        return Err(invalid());
    }
    let items = object
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    if items.len() != node_ids.len() {
        return Err(invalid());
    }
    let nodes = snapshot
        .get("graph")
        .and_then(|graph| graph.get("nodes"))
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    for (index, (item, expected_id)) in items.iter().zip(node_ids.iter()).enumerate() {
        let item = item.as_object().ok_or_else(invalid)?;
        if item.len() != 4
            || item.get("nodeId").and_then(Value::as_str) != Some(expected_id.as_str())
            || item.get("omittedCount").and_then(Value::as_u64).is_none()
        {
            return Err(invalid());
        }
        let anchor = item.get("anchor").ok_or_else(invalid)?;
        let node = nodes
            .iter()
            .find(|node| node.get("id").and_then(Value::as_str) == Some(expected_id.as_str()))
            .ok_or_else(invalid)?;
        let kind = node.get("kind").and_then(Value::as_str);
        if !matches!(kind, Some("entry") | Some("function"))
            || node.get("anchor") != Some(anchor)
        {
            return Err(invalid());
        }
        let evidence = item
            .get("modelEvidence")
            .and_then(Value::as_object)
            .ok_or_else(invalid)?;
        if evidence.len() != 2
            || evidence.get("ordinal").and_then(Value::as_u64) != Some((index as u64) + 1)
        {
            return Err(invalid());
        }
        let facts = evidence
            .get("facts")
            .and_then(Value::as_array)
            .ok_or_else(invalid)?;
        if facts.len() > 16 {
            return Err(invalid());
        }
        for (fact_index, fact) in facts.iter().enumerate() {
            let fact = fact.as_object().ok_or_else(invalid)?;
            let expected_fact_id = format!("e{}", fact_index + 1);
            if fact.len() != 3
                || fact.get("id").and_then(Value::as_str) != Some(expected_fact_id.as_str())
                || !fact
                    .get("line")
                    .and_then(Value::as_u64)
                    .is_some_and(|line| line >= 1)
                || fact.get("op").and_then(Value::as_str).is_none()
            {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

/// Per-parse exclusive workspace containing only the six host-embedded static
/// scripts: `semantic_ir.py`, `detail_ir.py`, `driver.py`, the fixed trusted
/// `playwright_ir.py` and `drission_ir.py` adapters, and `annotation_outline.py`.
/// The directory is created with an atomic exclusive mkdir and every script with
/// `create_new`; it is removed on drop, so no parse ever overwrites shared
/// runtime files or reuses another parse's scripts, and analyzed project files
/// are never written here.
struct ParseWorkspace {
    path: PathBuf,
}

impl ParseWorkspace {
    fn create(base: &Path) -> Result<Self, HostError> {
        fs::create_dir_all(base).map_err(|_| HostError::new("static-parser-unavailable"))?;
        if !base.is_dir() {
            return Err(HostError::new("static-parser-unavailable"));
        }
        let pid = std::process::id();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        for attempt in 0..64u32 {
            let sequence = NEXT_PARSE_WORKSPACE.fetch_add(1, Ordering::Relaxed);
            let candidate = base.join(format!(
                "flow-parse-{pid:x}-{nanos:x}-{sequence:x}-{attempt:x}"
            ));
            match fs::create_dir(&candidate) {
                Ok(()) => return Ok(Self { path: candidate }),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(_) => return Err(HostError::new("static-parser-unavailable")),
            }
        }
        Err(HostError::new("static-parser-unavailable"))
    }

    fn write_script(&self, name: &str, content: &str) -> Result<(), HostError> {
        let path = self.path.join(name);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|_| HostError::new("static-parser-unavailable"))?;
        file.write_all(content.as_bytes())
            .map_err(|_| HostError::new("static-parser-unavailable"))?;
        file.flush()
            .map_err(|_| HostError::new("static-parser-unavailable"))?;
        Ok(())
    }
}

impl Drop for ParseWorkspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn run_parser(python: &Path, runtime_base: &Path, input: &[u8]) -> Result<Vec<u8>, HostError> {
    let workspace = ParseWorkspace::create(runtime_base)?;
    workspace.write_script("semantic_ir.py", SEMANTIC_IR_PY)?;
    workspace.write_script("detail_ir.py", DETAIL_IR_PY)?;
    workspace.write_script("playwright_ir.py", PLAYWRIGHT_IR_PY)?;
    workspace.write_script("drission_ir.py", DRISSION_IR_PY)?;
    workspace.write_script("annotation_outline.py", ANNOTATION_OUTLINE_PY)?;
    workspace.write_script("driver.py", DRIVER_PY)?;
    let driver = workspace.path.join("driver.py");
    let semantic = workspace.path.join("semantic_ir.py");
    let detail = workspace.path.join("detail_ir.py");
    let mut command = Command::new(python);
    command
        .arg("-I")
        .arg("-S")
        .arg("-B")
        .arg(&driver)
        .arg(&semantic)
        .arg(&detail)
        .current_dir(&workspace.path)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(system_root) = std::env::var_os("SystemRoot") {
        command.env("SystemRoot", system_root);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(WINDOWS_CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|_| HostError::new("static-parser-unavailable"))?;
    let Some(mut stdin) = child.stdin.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(HostError::new("static-parser-failed"));
    };
    let Some(mut stdout) = child.stdout.take() else {
        drop(stdin);
        let _ = child.kill();
        let _ = child.wait();
        return Err(HostError::new("static-parser-failed"));
    };
    let input_bytes = input.to_vec();
    let writer = thread::spawn(move || {
        let _ = stdin.write_all(&input_bytes);
    });
    let reader = thread::spawn(move || -> Result<Vec<u8>, ()> {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 16_384];
        loop {
            let read = stdout.read(&mut chunk).map_err(|_| ())?;
            if read == 0 {
                break;
            }
            if buffer.len().saturating_add(read) > MAX_GRAPH_OUTPUT_BYTES {
                return Err(());
            }
            buffer.extend_from_slice(&chunk[..read]);
        }
        Ok(buffer)
    });
    let deadline = Instant::now() + PARSER_TIMEOUT;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    timed_out = true;
                    break None;
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let _ = writer.join();
    let output = reader
        .join()
        .map_err(|_| HostError::new("static-parser-failed"))?
        .map_err(|_| HostError::new("static-parser-failed"))?;
    if timed_out {
        return Err(HostError::new("static-parser-failed"));
    }
    let Some(status) = status else {
        return Err(HostError::new("static-parser-failed"));
    };
    if !status.success() {
        if status.code() == Some(ANNOTATION_FAILURE_EXIT) {
            return Err(HostError::new("annotation-context-failed"));
        }
        return Err(HostError::new("static-parser-failed"));
    }
    Ok(output)
}

fn validate_snapshot(
    snapshot: &mut Value,
    version_digest: &str,
    title: &str,
) -> Result<(), HostError> {
    let object = snapshot
        .as_object_mut()
        .ok_or_else(|| HostError::new("static-parser-failed"))?;
    if object.get("schemaVersion").and_then(Value::as_u64) != Some(1)
        || object.get("mode").and_then(Value::as_str) != Some("static")
        || object.get("versionId").and_then(Value::as_str) != Some(version_digest)
        || object.contains_key("sources")
    {
        return Err(HostError::new("static-parser-failed"));
    }
    let graph = object
        .get_mut("graph")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| HostError::new("static-parser-failed"))?;
    if graph.get("versionId").and_then(Value::as_str) != Some(version_digest)
        || !graph.get("nodes").is_some_and(Value::is_array)
        || !graph.get("edges").is_some_and(Value::is_array)
    {
        return Err(HostError::new("static-parser-failed"));
    }
    if !object.get("details").is_some_and(Value::is_object) {
        return Err(HostError::new("static-parser-failed"));
    }
    object.insert("title".to_string(), Value::String(title.to_string()));
    object.insert(
        "versionId".to_string(),
        Value::String(version_digest.to_string()),
    );
    Ok(())
}

fn referenced_sources(snapshot: &Value, flow: &FlowSnapshot) -> Vec<Value> {
    let mut paths: BTreeSet<String> = BTreeSet::new();
    if let Some(nodes) = snapshot
        .get("graph")
        .and_then(|graph| graph.get("nodes"))
        .and_then(Value::as_array)
    {
        for node in nodes {
            if let Some(path) = node.get("path").and_then(Value::as_str) {
                if flow.files.contains_key(path) {
                    paths.insert(path.to_string());
                }
            }
        }
    }
    if let Some(details) = snapshot.get("details").and_then(Value::as_object) {
        for detail in details.values() {
            let Some(steps) = detail.get("steps").and_then(Value::as_array) else {
                continue;
            };
            for step in steps {
                if let Some(path) = step
                    .get("anchor")
                    .and_then(|anchor| anchor.get("path"))
                    .and_then(Value::as_str)
                {
                    if flow.files.contains_key(path) {
                        paths.insert(path.to_string());
                    }
                }
            }
        }
    }
    let digest = flow.version_digest.as_str();
    paths
        .into_iter()
        .filter_map(|path| {
            let text = flow.files.get(&path)?;
            Some(json!({
                "sourceId": source_id_for(digest, path.as_str()),
                "path": path.as_str(),
                "bytes": text.len(),
            }))
        })
        .collect()
}