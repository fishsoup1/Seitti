//! OpenSilk transactional SQLite persistence facade (`opensilk.sqlite`).
//! Backed 100% by Rust-native `rusqlite` (`crate::storage::ops`), with zero Python subprocesses.

use crate::Result;
use serde_json::Value;
use std::path::Path;

pub fn m1_store_op(db_path: &Path, op: &str, payload: &Value) -> Result<Value> {
    crate::storage::ops::store_op(db_path, op, payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn persists_tasks_runs_desc_block_pagination_and_export_writeback() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("opensilk.sqlite");

        // 1. Bootstrap default group
        let boot = m1_store_op(&db, "bootstrap", &json!({})).unwrap();
        assert_eq!(boot["groups"][0]["name"], "默认任务组");

        // 2. Save task + create 30 items run
        let saved = m1_store_op(
            &db,
            "save_task",
            &json!({
                "id": "task-golden-1",
                "name": "好物优选商城",
                "group": "默认任务组",
                "urls": ["http://127.0.0.1:8765/list.html"],
                "workflow": {"version": "2.0", "name": "好物优选商城"},
                "fields": ["标题", "价格"],
                "settings": {"downloadMode": "ask"}
            }),
        )
        .unwrap();
        assert_eq!(saved["ok"], true);

        let items: Vec<Value> = (1..=30)
            .map(|i| json!({"标题": format!("商品 {:03}", i), "价格": format!("¥{}.00", i * 10)}))
            .collect();
        let run1 = m1_store_op(
            &db,
            "record_run",
            &json!({
                "taskId": "task-golden-1",
                "status": "completed",
                "durationMs": 13000,
                "items": items,
                "duplicateCount": 0,
                "warningText": "未启动定时 | 未启动自动导出",
                "logs": [
                    {"ts": 1000, "level": "info", "stepId": "nav", "message": "开始采集"},
                    {"ts": 2000, "level": "warn", "stepId": "ext", "message": "字段轻微延迟"}
                ]
            }),
        )
        .unwrap();
        assert_eq!(run1["itemCount"], 30);
        assert_eq!(run1["avgPerMin"], 138);
        let run_id = run1["runId"].as_str().unwrap();

        // 3. D-02: desc_block pagination (Page 1 = 21..30, Page 2 = 11..20, Page 3 = 1..10)
        let p1 = m1_store_op(&db, "query_run_items", &json!({"runId": run_id, "order": "desc_block", "page": 1, "pageSize": 10})).unwrap();
        assert_eq!(p1["items"][0]["itemIndex"], 21);
        assert_eq!(p1["items"][9]["itemIndex"], 30);
        assert_eq!(p1["items"][0]["data"]["标题"], "商品 021");

        let p2 = m1_store_op(&db, "query_run_items", &json!({"runId": run_id, "order": "desc_block", "page": 2, "pageSize": 10})).unwrap();
        assert_eq!(p2["items"][0]["itemIndex"], 11);
        assert_eq!(p2["items"][9]["itemIndex"], 20);

        let p3 = m1_store_op(&db, "query_run_items", &json!({"runId": run_id, "order": "desc_block", "page": 3, "pageSize": 10})).unwrap();
        assert_eq!(p3["items"][0]["itemIndex"], 1);
        assert_eq!(p3["items"][9]["itemIndex"], 10);

        // 4. D-03: Export job writes back export_status onto runs
        m1_store_op(
            &db,
            "record_export_job",
            &json!({
                "taskId": "task-golden-1",
                "runId": run_id,
                "lot": run1["lot"],
                "format": "xlsx",
                "fields": ["标题", "价格"],
                "path": "C:/tmp/out.xlsx",
                "status": "completed",
                "fileCount": 1
            }),
        )
        .unwrap();
        let hist = m1_store_op(&db, "query_run_history", &json!({"taskId": "task-golden-1"})).unwrap();
        assert_eq!(hist["runs"][0]["export_status"], "已导出 (XLSX)");

        // 5. RC-09: ON DELETE CASCADE cleans runs when task deleted
        m1_store_op(&db, "delete_task", &json!({"taskId": "task-golden-1"})).unwrap();
        let hist_after = m1_store_op(&db, "query_run_history", &json!({"taskId": "task-golden-1"})).unwrap();
        assert_eq!(hist_after["total"], 0);
    }

    #[test]
    fn persists_local_templates_fts5_search_and_site_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("opensilk.sqlite");

        let boot = m1_store_op(&db, "m3_bootstrap", &json!({})).unwrap();
        assert!(boot["templates"].as_array().unwrap().len() >= 16);
        assert!(boot.get("account").is_none(), "No commercial account mock table");
        assert!(boot.get("cloudRuns").is_none(), "No commercial cloud mock table");

        // FTS5 full-text search across templates
        let fts = m1_store_op(
            &db,
            "m3_template_action",
            &json!({"action": "search_fts", "query": "Playwright"}),
        )
        .unwrap();
        assert!(
            !fts["templates"].as_array().unwrap().is_empty(),
            "FTS5 search must find Playwright templates"
        );

        // Favorite & use counter (zero commercial trial limit)
        let fav = m1_store_op(
            &db,
            "m3_template_action",
            &json!({"action": "toggle_favorite", "templateId": "tpl_static_paginated_list"}),
        )
        .unwrap();
        assert_eq!(fav["favorite"], true);

        let used = m1_store_op(
            &db,
            "m3_template_action",
            &json!({"action": "use", "templateId": "tpl_static_paginated_list"}),
        )
        .unwrap();
        assert_eq!(used["uses"], 1);

        // Save custom template & verify FTS5 indexes it immediately
        let custom = m1_store_op(
            &db,
            "m3_template_action",
            &json!({
                "action": "save_template",
                "id": "tpl_custom_rust_fts",
                "name": "自定义学术专利监控",
                "category": "科研数据",
                "tags": ["专利", "FTS5"],
                "desc": "基于 opensilk.sqlite FTS5 全文检索验证"
            }),
        )
        .unwrap();
        assert_eq!(custom["ok"], true);
        let fts_custom = m1_store_op(
            &db,
            "m3_template_action",
            &json!({"action": "search_fts", "query": "FTS5"}),
        )
        .unwrap();
        assert_eq!(fts_custom["templates"][0]["id"], "tpl_custom_rust_fts");

        // Template parameters + workflow round-trip and read-back
        let saved_tpl = m1_store_op(
            &db,
            "m3_template_action",
            &json!({
                "action": "save_template",
                "id": "tpl_custom_roundtrip",
                "name": "参数化分页模板",
                "category": "列表分页",
                "tags": ["列表", "分页"],
                "desc": "带参数与工作流的模板",
                "engineHint": "auto",
                "params": [
                    {"key": "url", "label": "目标起始 URL", "placeholder": "https://example.com/list", "defaultValue": "https://example.com/list"},
                    {"key": "maxPages", "label": "最大翻页数", "defaultValue": "5"}
                ],
                "workflow": {"version": "2.0", "name": "参数化分页模板", "enginePolicy": "auto", "root": {"id": "step_nav_1", "type": "navigate", "name": "打开网页", "url": "https://example.com/list"}}
            }),
        )
        .unwrap();
        assert_eq!(saved_tpl["id"], "tpl_custom_roundtrip");
        let listed = m1_store_op(
            &db,
            "m3_template_action",
            &json!({"action": "search_fts", "query": "参数化分页模板"}),
        )
        .unwrap();
        assert_eq!(listed["templates"][0]["params"][0]["key"], "url");
        let got = m1_store_op(
            &db,
            "m3_template_action",
            &json!({"action": "get", "templateId": "tpl_custom_roundtrip"}),
        )
        .unwrap();
        assert_eq!(got["template"]["params"][1]["label"], "最大翻页数");
        assert_eq!(got["template"]["workflow"]["root"]["type"], "navigate");

        // A catalog-only built-in can still persist favorite/use state on first write
        let fav_new = m1_store_op(
            &db,
            "m3_template_action",
            &json!({
                "action": "toggle_favorite",
                "templateId": "tpl_catalog_only",
                "template": {"name": "目录内置模板", "category": "列表分页", "tags": [], "desc": "", "engineHint": "auto", "params": []}
            }),
        )
        .unwrap();
        assert_eq!(fav_new["favorite"], true);
        let used_new = m1_store_op(
            &db,
            "m3_template_action",
            &json!({
                "action": "use",
                "templateId": "tpl_catalog_only",
                "template": {"name": "目录内置模板", "category": "列表分页", "tags": [], "desc": "", "engineHint": "auto", "params": []}
            }),
        )
        .unwrap();
        assert_eq!(used_new["uses"], 1);

        // Site sessions / pre-login cookies
        m1_store_op(
            &db,
            "m3_cookie_action",
            &json!({
                "action": "save_cookie",
                "domain": "127.0.0.1",
                "taskId": "t1",
                "cookies": [{"name": "sid", "value": "local-test"}]
            }),
        )
        .unwrap();
        let boot2 = m1_store_op(&db, "m3_bootstrap", &json!({})).unwrap();
        assert_eq!(boot2["siteCookies"].as_array().unwrap().len(), 1);
    }
}
