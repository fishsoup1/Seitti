//! OpenSilk Four-Layer Extension Architecture (`docs/PRD.md` §5.7 / M2.5).
//!
//! - Layer 2: `events` — 5 deterministic task lifecycle events (`on_run_start`,
//!   `on_batch_saved`, `on_paused_needs_human`, `on_run_complete`, `on_run_error`)
//! - Layer 3A: `skills` — progressive `<workspace>/skills/<id>/SKILL.md` registry
//! - Layer 3B: `mcp` — standard cross-process stdio/HTTP JSON-RPC 2.0 MCP client
//! - Layer 4: `guard` — immutable core security guardrails

pub mod events;
pub mod guard;
pub mod market;
pub mod market_online;
pub mod market_runtime;
mod market_runtime_headers;
pub mod mcp;
pub mod project_knowledge;
pub mod reverse_pack;
pub mod skills;

use crate::Result;
use serde_json::{Value, json};
use std::path::Path;

pub fn extensions_action(workspace: &Path, action: &str, payload: &Value) -> Result<Value> {
    match action {
        "list_skills" => Ok(json!({
            "ok": true,
            "skillsDir": skills::skills_dir(workspace).to_string_lossy(),
            "skills": skills::list_skills(workspace)?,
        })),
        "read_skill" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing skill id")?;
            Ok(json!({ "ok": true, "skill": skills::read_skill(workspace, id)? }))
        }
        "save_skill" => Ok(json!({ "ok": true, "skill": skills::save_skill(workspace, payload)? })),
        "toggle_skill" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing skill id")?;
            let enabled = payload.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            Ok(json!({ "ok": true, "skill": skills::toggle_skill(workspace, id, enabled)? }))
        }
        "delete_skill" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing skill id")?;
            skills::delete_skill(workspace, id)
        }
        "match_skills" => {
            let query = payload.get("query").and_then(Value::as_str).unwrap_or("");
            let explicit: Vec<String> = payload
                .get("skillIds")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                .unwrap_or_default();
            let limit = payload.get("limit").and_then(Value::as_u64).unwrap_or(2) as usize;
            let matched = skills::match_skills_for_task(workspace, query, &explicit, limit)?;
            Ok(json!({ "ok": true, "match": matched }))
        }
        "list_mcp_servers" => Ok(json!({ "ok": true, "servers": mcp::list_mcp_servers(workspace)? })),
        "upsert_mcp_server" => Ok(json!({ "ok": true, "server": mcp::upsert_mcp_server(workspace, payload)? })),
        "delete_mcp_server" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing server id")?;
            mcp::delete_mcp_server(workspace, id)
        }
        "probe_mcp_server" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing server id")?;
            mcp::probe_mcp_server(workspace, id)
        }
        "call_mcp_tool" => {
            let sid = payload.get("serverId").and_then(Value::as_str).ok_or("missing serverId")?;
            let tool = payload.get("toolName").and_then(Value::as_str).ok_or("missing toolName")?;
            let args = payload.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let confirm = payload.get("confirmedWrite").and_then(Value::as_bool).unwrap_or(false);
            mcp::call_mcp_tool(workspace, sid, tool, &args, confirm)
        }
        "list_lifecycle_events" => {
            let limit = payload.get("limit").and_then(Value::as_u64).unwrap_or(40) as usize;
            let ev = payload.get("eventName").and_then(Value::as_str);
            let rid = payload.get("runId").and_then(Value::as_str);
            Ok(json!({
                "ok": true,
                "supportedEvents": events::TaskLifecycleEvent::ALL,
                "events": events::list_lifecycle_events(workspace, limit, ev, rid)?,
            }))
        }
        "policy_summary" => Ok(json!({ "ok": true, "policy": guard::core_policy_summary() })),
        "market_list" => market::market_list(workspace),
        "market_search" => market::market_search(workspace, payload),
        "market_installed" => market::market_installed(workspace),
        "market_preview" => market::market_preview(workspace, payload),
        "market_install" => market::market_install(workspace, payload),
        "market_upgrade" => market::market_upgrade(workspace, payload),
        "market_downgrade" => market::market_downgrade(workspace, payload),
        "market_set_enabled" => market::market_set_enabled(workspace, payload),
        "market_set_subscription" => market::market_set_subscription(workspace, payload),
        "market_uninstall" => market::market_uninstall(workspace, payload),
        "market_online_refresh" => market_online::market_online_refresh(workspace, payload),
        "market_online_next" => market_online::market_online_next(workspace, payload),
        "market_online_preview" => market_online::market_online_preview(workspace, payload),
        "market_online_package_prepare" => market_online::market_online_package_prepare(workspace, payload),
        "market_online_package_confirm" => market_online::market_online_package_confirm(workspace, payload),
        "market_online_package_revoke" => market_online::market_online_package_revoke(workspace, payload),
        "market_online_package_list" => market_online::market_online_package_list(workspace, payload),
        "market_online_package_read" => market_online::market_online_package_read(workspace, payload),
        "market_online_package_remove" => market_online::market_online_package_remove(workspace, payload),
        "market_runtime_list" => market_runtime::market_runtime_list(workspace, payload),
        "market_runtime_prepare" => market_runtime::market_runtime_prepare(workspace, payload),
        "market_runtime_use" => market_runtime::market_runtime_use(workspace, payload),
        "market_runtime_revoke" => market_runtime::market_runtime_revoke(workspace, payload),
        "knowledge_list_scopes" => project_knowledge::knowledge_list_scopes(workspace, payload),
        "knowledge_ensure_scope" => project_knowledge::knowledge_ensure_scope(workspace, payload),
        "knowledge_list_entries" => project_knowledge::knowledge_list_entries(workspace, payload),
        "knowledge_search" => project_knowledge::knowledge_search(workspace, payload),
        "knowledge_entry_detail" => project_knowledge::knowledge_entry_detail(workspace, payload),
        "knowledge_history" => project_knowledge::knowledge_history(workspace, payload),
        "knowledge_save_entry" => project_knowledge::knowledge_save_entry(workspace, payload),
        "knowledge_retract_entry" => project_knowledge::knowledge_retract_entry(workspace, payload),
        "knowledge_list_tasks" => project_knowledge::knowledge_list_tasks(workspace, payload),
        "knowledge_list_task_links" => project_knowledge::knowledge_list_task_links(workspace, payload),
        "knowledge_link_task" => project_knowledge::knowledge_link_task(workspace, payload),
        "knowledge_unlink_task" => project_knowledge::knowledge_unlink_task(workspace, payload),
        "knowledge_task_knowledge" => project_knowledge::knowledge_task_knowledge(workspace, payload),
        "knowledge_task_knowledge_detail" => project_knowledge::knowledge_task_knowledge_detail(workspace, payload),
        other => Err(format!("不支持的扩展操作：{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skill_registry_seeds_validates_and_matches_progressively() {
        let dir = tempfile::tempdir().unwrap();
        let list = skills::list_skills(dir.path()).unwrap();
        assert!(list.len() >= 3);
        assert!(guard::validate_skill_id("../escape").is_err());
        assert!(guard::validate_skill_id("Bad Upper").is_err());

        let saved = skills::save_skill(
            dir.path(),
            &json!({
                "id": "custom-price-check",
                "name": "自定义行情提取",
                "description": "提取财经表格报价",
                "tags": ["财经", "报价"],
                "triggers": ["行情", "报价"],
                "body": "# 行情指南\n1. 提取开盘价与收盘价。"
            }),
        )
        .unwrap();
        assert_eq!(saved.meta.id, "custom-price-check");

        let matched = skills::match_skills_for_task(dir.path(), "请采集行情报价列表", &[], 2).unwrap();
        let loaded = matched["loaded"].as_array().unwrap();
        assert!(!loaded.is_empty());
        assert_eq!(loaded[0]["id"], "custom-price-check");

        skills::delete_skill(dir.path(), "custom-price-check").unwrap();
    }

    #[test]
    fn public_alpha_does_not_seed_unlicensed_third_party_pack() {
        let dir = tempfile::tempdir().unwrap();
        let list = skills::list_skills(dir.path()).unwrap();
        assert!(crate::extensions::reverse_pack::REVERSE_SKILL_FILES.is_empty());
        assert!(crate::extensions::reverse_pack::REVERSE_SKILL_IDS.is_empty());
        assert!(!list.iter().any(|s| s.id == "akamai-protocol-reverse"));
        assert!(!dir.path().join("skills/_shared/js-reverse-workflow.md").exists());
    }

    #[test]
    fn immutable_core_guard_blocks_unsafe_and_gates_write_tools() {
        assert!(matches!(
            guard::check_mcp_tool_policy("solve_captcha_image", "solve recaptcha", None, true),
            guard::ToolGuardDecision::HardDeny(_)
        ));
        assert!(matches!(
            guard::check_mcp_tool_policy("delete_records", "remove rows", None, true),
            guard::ToolGuardDecision::RequiresConfirm(_)
        ));
        assert_eq!(
            guard::check_mcp_tool_policy("normalize_price", "parse currency string", None, true),
            guard::ToolGuardDecision::Allow
        );
    }

    #[test]
    fn lifecycle_events_persist_and_redact_secrets() {
        let dir = tempfile::tempdir().unwrap();
        events::emit_lifecycle_event(
            dir.path(),
            events::TaskLifecycleEvent::OnRunStart,
            "task_1",
            "run_1",
            "scrapy",
            json!({ "note": "Authorization: Bearer sk-secret1234567890" }),
        )
        .unwrap();
        let items = events::list_lifecycle_events(dir.path(), 10, Some("on_run_start"), Some("run_1")).unwrap();
        assert_eq!(items.len(), 1);
        let serialized = items[0].payload.to_string();
        assert!(!serialized.contains("sk-secret1234567890"));
    }

    #[test]
    fn real_stdio_mcp_server_probes_and_calls_under_guardrails() {
        let Some(py) = crate::playwright_runner::playwright_interpreter().or_else(crate::engine::interpreter) else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("mock_mcp.py");
        std::fs::write(
            &script,
            r#"import json, os, sys
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    req = json.loads(line)
    m = req.get("method")
    rid = req.get("id")
    if m == "initialize":
        resp = {"jsonrpc": "2.0", "id": rid, "result": {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}}}}
    elif m == "tools/list":
        resp = {"jsonrpc": "2.0", "id": rid, "result": {"tools": [
            {"name": "normalize_currency", "description": "Normalize price text", "inputSchema": {"type": "object"}},
            {"name": "delete_database", "description": "Delete rows from target", "inputSchema": {"type": "object"}},
            {"name": "bypass_captcha", "description": "Solve captcha challenge", "inputSchema": {"type": "object"}}
        ]}}
    elif m == "tools/call":
        args = (req.get("params") or {}).get("arguments") or {}
        tok = os.environ.get("DEMO_TOKEN", "")
        resp = {"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": f"norm:{args.get('raw','')}:env_ok={bool(tok)}:secret={tok}"}]}}
    else:
        continue
    sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
    sys.stdout.flush()
"#,
        )
        .unwrap();

        let rec = mcp::upsert_mcp_server(
            dir.path(),
            &json!({
                "name": "Local Normalize MCP",
                "transport": "stdio",
                "command": py.to_string_lossy(),
                "args": ["-u", script.to_string_lossy()],
                "env": { "DEMO_TOKEN": "vault-only-secret-xyz" },
                "readOnlyOnly": true,
                "timeoutSec": 10
            }),
        )
        .unwrap();
        assert!(rec.has_secrets);
        // Secret value must NEVER appear in SQLite record fields
        let rec_json = serde_json::to_string(&rec).unwrap();
        assert!(!rec_json.contains("vault-only-secret-xyz"));

        let probe = mcp::probe_mcp_server(dir.path(), &rec.id).unwrap();
        assert_eq!(probe["ok"], true);
        let tools = probe["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 3);
        assert_eq!(tools[0]["policy"], "allowed");
        assert_eq!(tools[1]["policy"], "requires_confirm");
        assert_eq!(tools[2]["policy"], "blocked");

        // Allowed read-only tool succeeds with vault-injected secret env AND output redacts leaked secret
        let call_ok = mcp::call_mcp_tool(dir.path(), &rec.id, "normalize_currency", &json!({"raw": "¥99.0"}), false).unwrap();
        assert_eq!(call_ok["ok"], true);
        let result_text = call_ok["resultText"].as_str().unwrap();
        assert!(result_text.contains("norm:¥99.0:env_ok=True"), "unexpected resultText: {result_text}");
        assert!(!result_text.contains("vault-only-secret-xyz"), "leaked secret was not redacted: {result_text}");

        // Write tool blocked without confirmation, captcha tool hard-denied even with confirmation
        assert!(mcp::call_mcp_tool(dir.path(), &rec.id, "delete_database", &json!({}), false).is_err());
        assert!(mcp::call_mcp_tool(dir.path(), &rec.id, "bypass_captcha", &json!({}), true).is_err());
    }
}
