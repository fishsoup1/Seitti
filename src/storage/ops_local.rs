//! Export job ledger, settings, feedback, FTS5 local templates, and site-session ops.

use super::{now_str, ops::{i64_field, parse_json_or, str_field}, schema};
use crate::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::HashSet;
use uuid::Uuid;

pub(super) fn op_record_export_job(conn: &mut Connection, payload: &Value) -> Result<Value> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let job_id = {
        let s = str_field(payload, "id").trim();
        if s.is_empty() { Uuid::new_v4().to_string() } else { s.to_owned() }
    };
    let task_id = str_field(payload, "taskId");
    let run_id = str_field(payload, "runId");
    let lot = str_field(payload, "lot");
    let fmt = str_field(payload, "format");
    let fields = payload.get("fields").cloned().unwrap_or_else(|| json!([]));
    let out_path = str_field(payload, "path");
    let status = {
        let s = str_field(payload, "status").trim();
        if s.is_empty() { "completed" } else { s }
    };
    let file_count = i64_field(payload, "fileCount", 1);
    let error = str_field(payload, "error");
    let ts = now_str();

    tx.execute(
        "INSERT INTO export_jobs (id, task_id, run_id, lot, format, fields_json, path, status, file_count, error, created_at, finished_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
        params![
            job_id,
            task_id,
            run_id,
            lot,
            fmt,
            serde_json::to_string(&fields).map_err(|e| e.to_string())?,
            out_path,
            status,
            file_count,
            error,
            ts,
        ],
    )
    .map_err(|e| e.to_string())?;

    let mut updated_runs = 0usize;
    if status == "completed" && !run_id.is_empty() {
        let label = format!("已导出 ({})", fmt.to_uppercase());
        updated_runs = tx
            .execute(
                "UPDATE runs SET export_status = ?1, exported_at = ?2 WHERE id = ?3",
                params![label, ts, run_id],
            )
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;

    Ok(json!({
        "ok": true,
        "jobId": job_id,
        "updatedRuns": updated_runs,
        "exportedAt": ts,
    }))
}

pub(super) fn op_mark_backup(conn: &Connection, payload: &Value) -> Result<Value> {
    let run_id = str_field(payload, "runId");
    let ts = now_str();
    let label = format!("已备份 ({ts})");
    if !run_id.is_empty() {
        conn.execute("UPDATE runs SET backup_status = ?1 WHERE id = ?2", params![label, run_id])
            .map_err(|e| e.to_string())?;
    } else {
        let task_id = str_field(payload, "taskId");
        if !task_id.is_empty() {
            conn.execute("UPDATE runs SET backup_status = ?1 WHERE task_id = ?2", params![label, task_id])
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(json!({ "ok": true, "backedUpAt": ts }))
}

pub(super) fn op_save_setting(conn: &Connection, payload: &Value) -> Result<Value> {
    let key = str_field(payload, "key").trim();
    if key.is_empty() {
        return Err("设置键不能为空".into());
    }
    let ts = now_str();
    let val_json = serde_json::to_string(payload.get("value").unwrap_or(&Value::Null))
        .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)",
        params![key, val_json, ts],
    )
    .map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "key": key }))
}

pub(super) fn op_save_feedback(conn: &Connection, payload: &Value) -> Result<Value> {
    let ts = now_str();
    conn.execute(
        "INSERT INTO recognition_feedback (url, note, created_at) VALUES (?1, ?2, ?3)",
        params![str_field(payload, "url"), str_field(payload, "note"), ts],
    )
    .map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "recordedAt": ts }))
}

pub(super) fn op_local_templates_bootstrap(conn: &Connection) -> Result<Value> {
    let templates = schema::search_templates_fts(conn, "", 500)?;
    let mut c_stmt = conn
        .prepare("SELECT id, domain, task_id, storage_state_path, cookies_json, saved_at FROM site_sessions ORDER BY saved_at DESC")
        .map_err(|e| e.to_string())?;
    let site_cookies: Vec<Value> = c_stmt
        .query_map([], |r| {
            let sp: String = r.get(3)?;
            let ck: String = r.get(4)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "domain": r.get::<_, String>(1)?,
                "taskId": r.get::<_, String>(2)?,
                "storageStatePath": sp,
                "cookies": parse_json_or(&ck, json!([])),
                "savedAt": r.get::<_, String>(5)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<_, _>>()
        .map_err(|e| e.to_string())?;

    Ok(json!({
        "ok": true,
        "templates": templates,
        "siteCookies": site_cookies,
    }))
}

fn clean_text(value: &str, max_chars: usize) -> bool {
    !value.trim().is_empty() && value.chars().count() <= max_chars && !value.chars().any(char::is_control)
}

fn template_params(raw: &Value) -> Result<Value> {
    let rows = raw.as_array().filter(|a| a.len() <= 12).ok_or("模板参数需为 0–12 项数组。")?;
    let mut seen = HashSet::new();
    for row in rows {
        let obj = row.as_object().ok_or("模板参数项必须是对象。")?;
        if obj.keys().any(|k| !matches!(k.as_str(), "key" | "label" | "placeholder" | "defaultValue" | "hint")) {
            return Err("模板参数含未知字段。".into());
        }
        let key = obj.get("key").and_then(Value::as_str).unwrap_or("");
        let mut chars = key.chars();
        let valid_key = key.len() <= 32
            && chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
            && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
        if !valid_key || !seen.insert(key.to_owned()) {
            return Err("模板参数键无效或重复。".into());
        }
        let label = obj.get("label").and_then(Value::as_str).unwrap_or("");
        if !clean_text(label, 60) {
            return Err("模板参数名称无效。".into());
        }
        for field in ["placeholder", "defaultValue"] {
            if let Some(v) = obj.get(field) {
                let s = v.as_str().ok_or("模板参数默认值需为文本。")?;
                if s.chars().count() > 2000 || s.chars().any(char::is_control) {
                    return Err("模板参数默认值过长或包含控制字符。".into());
                }
            }
        }
        if let Some(v) = obj.get("hint") {
            let s = v.as_str().ok_or("模板参数提示需为文本。")?;
            if s.chars().count() > 160 || s.chars().any(char::is_control) {
                return Err("模板参数提示过长或包含控制字符。".into());
            }
        }
    }
    Ok(raw.clone())
}

fn template_recipe(raw: Option<&Value>) -> Result<Value> {
    let Some(v) = raw else {
        return Ok(json!({}));
    };
    if v.is_null() {
        return Ok(json!({}));
    }
    if !v.is_object() {
        return Err("模板采集方案需为 JSON 对象。".into());
    }
    if contains_sensitive_key(v) {
        return Err("模板采集方案含凭据类字段，未保存。".into());
    }
    let recipe_json = serde_json::to_string(v).map_err(|e| e.to_string())?;
    if recipe_json.len() > 128 * 1024 {
        return Err("模板采集方案超过 128 KiB。".into());
    }
    Ok(v.clone())
}

fn contains_sensitive_key(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(k, v)| {
            let normalized = k.to_lowercase().replace(['_', '-', ' '], "");
            ["password", "passwd", "cookie", "authorization", "secret", "apikey", "token"]
                .iter()
                .any(|bad| normalized.contains(bad))
                || contains_sensitive_key(v)
        }),
        Value::Array(items) => items.iter().any(contains_sensitive_key),
        _ => false,
    }
}

fn template_tags(raw: Option<&Value>) -> Result<Value> {
    let tags = match raw {
        None | Some(Value::Null) => Vec::new(),
        Some(v) => v.as_array().cloned().ok_or("模板标签需为字符串数组。")?,
    };
    if tags.len() > 12 {
        return Err("模板标签最多 12 个。".into());
    }
    let mut clean = Vec::with_capacity(tags.len());
    for tag in tags {
        let s = tag.as_str().ok_or("模板标签需为文本。")?;
        if s.chars().count() > 32 || s.chars().any(char::is_control) {
            return Err("模板标签过长或包含控制字符。".into());
        }
        if !s.trim().is_empty() && !clean.iter().any(|v| v == s.trim()) {
            clean.push(s.trim().to_owned());
        }
    }
    Ok(json!(clean))
}

pub(super) fn op_template_action(conn: &Connection, payload: &Value) -> Result<Value> {
    let action = str_field(payload, "action");
    if action == "search_fts" {
        let q = str_field(payload, "query");
        let limit = i64_field(payload, "limit", 50).clamp(1, 100) as usize;
        let items = schema::search_templates_fts(conn, q, limit)?;
        return Ok(json!({ "ok": true, "templates": items }));
    }
    if action == "get" {
        let tid = {
            let a = str_field(payload, "templateId");
            if a.is_empty() { str_field(payload, "id") } else { a }
        };
        if tid.is_empty() || tid.len() > 120 {
            return Err("模板编号无效。".into());
        }
        let mut tpl = conn
            .query_row(
                "SELECT id, name, category, tags_json, description, engine_hint, uses, favorite, updated_at, params_json, recipe_json FROM templates WHERE id = ?1",
                params![tid],
                schema::row_to_template_json,
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("模板不存在：{tid}"))?;
        let workflow_raw: String = conn
            .query_row("SELECT workflow_json FROM templates WHERE id = ?1", params![tid], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if let Some(obj) = tpl.as_object_mut() {
            obj.insert("workflow".into(), parse_json_or(&workflow_raw, json!({})));
        }
        return Ok(json!({ "ok": true, "template": tpl }));
    }
    if action == "save_template" {
        let tid = {
            let s = str_field(payload, "id").trim();
            if s.is_empty() {
                format!("tpl_custom_{}", &Uuid::new_v4().simple().to_string()[..8])
            } else {
                if s.len() > 120 || !s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
                    return Err("模板编号无效。".into());
                }
                s.to_owned()
            }
        };
        let name = str_field(payload, "name").trim();
        if !clean_text(name, 80) {
            return Err("模板名称不能为空且不能超过 80 个字符。".into());
        }
        let category = {
            let s = str_field(payload, "category").trim();
            if s.is_empty() { "自定义模板" } else { s }
        };
        if !clean_text(category, 64) {
            return Err("模板分类无效。".into());
        }
        let tags_json = serde_json::to_string(&template_tags(payload.get("tags"))?)
            .map_err(|e| e.to_string())?;
        let desc = str_field(payload, "desc");
        if desc.chars().count() > 2000 || desc.chars().any(char::is_control) {
            return Err("模板说明不能超过 2000 个字符。".into());
        }
        let engine_hint = {
            let s = str_field(payload, "engineHint").trim();
            if s.is_empty() { "auto" } else { s }
        };
        if !matches!(engine_hint, "auto" | "scrapy" | "playwright") {
            return Err("模板引擎提示仅支持 auto / scrapy / playwright。".into());
        }
        let params = template_params(payload.get("params").unwrap_or(&json!([])))?;
        let params_json = serde_json::to_string(&params).map_err(|e| e.to_string())?;
        let recipe = template_recipe(payload.get("recipe"))?;
        let recipe_json = serde_json::to_string(&recipe).map_err(|e| e.to_string())?;
        let workflow = payload.get("workflow").cloned().unwrap_or_else(|| json!({}));
        if !workflow.is_object() {
            return Err("模板工作流需为 JSON 对象。".into());
        }
        if contains_sensitive_key(&workflow) {
            return Err("模板工作流含凭据类字段，未保存。".into());
        }
        let workflow_json = serde_json::to_string(&workflow).map_err(|e| e.to_string())?;
        if workflow_json.len() > 512 * 1024 {
            return Err("模板工作流超过 512 KiB。".into());
        }
        let ts = now_str();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO templates (id, name, category, tags_json, description, engine_hint, uses, favorite, updated_at, params_json, workflow_json, recipe_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, ?7, ?8, ?9, ?10)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name, category = excluded.category, tags_json = excluded.tags_json,
                description = excluded.description, engine_hint = excluded.engine_hint,
                updated_at = excluded.updated_at, params_json = excluded.params_json, workflow_json = excluded.workflow_json,
                recipe_json = excluded.recipe_json",
            params![tid, name, category, tags_json, desc, engine_hint, ts, params_json, workflow_json, recipe_json],
        )
        .map_err(|e| e.to_string())?;
        schema::sync_template_fts_row(&tx, &tid, name, category, &tags_json, desc)?;
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(json!({ "ok": true, "id": tid, "updatedAt": ts }));
    }

    let tid = str_field(payload, "templateId");
    if tid.is_empty() {
        return Err("模板编号无效。".into());
    }
    let row: Option<(i64, i64)> = conn
        .query_row(
            "SELECT favorite, uses FROM templates WHERE id = ?1",
            params![tid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if row.is_none() && matches!(action, "toggle_favorite" | "use") {
        let meta = payload.get("template").and_then(Value::as_object);
        let name = meta
            .and_then(|m| m.get("name"))
            .and_then(Value::as_str)
            .unwrap_or(&tid);
        if !clean_text(name, 80) {
            return Err("模板名称无效，无法记录模板状态。".into());
        }
        let category = meta
            .and_then(|m| m.get("category"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("自定义模板");
        if !clean_text(category, 64) {
            return Err("模板分类无效。".into());
        }
        let tags_json = serde_json::to_string(
            &template_tags(meta.and_then(|m| m.get("tags")))?,
        )
        .map_err(|e| e.to_string())?;
        let desc = meta
            .and_then(|m| m.get("desc"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if desc.chars().count() > 2000 || desc.chars().any(char::is_control) {
            return Err("模板说明不能超过 2000 个字符。".into());
        }
        let engine_hint = meta
            .and_then(|m| m.get("engineHint"))
            .and_then(Value::as_str)
            .unwrap_or("auto");
        if !matches!(engine_hint, "auto" | "scrapy" | "playwright") {
            return Err("模板引擎提示仅支持 auto / scrapy / playwright。".into());
        }
        let params_json = serde_json::to_string(&template_params(
            meta.and_then(|m| m.get("params")).unwrap_or(&json!([])),
        )?)
        .map_err(|e| e.to_string())?;
        let fav = if action == "toggle_favorite" { 1 } else { 0 };
        let uses = if action == "use" { 1 } else { 0 };
        let ts = now_str();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO templates (id, name, category, tags_json, description, engine_hint, uses, favorite, updated_at, params_json, workflow_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, '{}')",
            params![tid, name, category, tags_json, desc, engine_hint, uses, fav, ts, params_json],
        )
        .map_err(|e| e.to_string())?;
        schema::sync_template_fts_row(&tx, &tid, name, category, &tags_json, desc)?;
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(if action == "toggle_favorite" {
            json!({ "ok": true, "templateId": tid, "favorite": true })
        } else {
            json!({ "ok": true, "templateId": tid, "uses": 1 })
        });
    }
    let Some((fav, uses)) = row else {
        return Err(format!("模板不存在：{tid}"));
    };
    match action {
        "toggle_favorite" => {
            let nv = if fav != 0 { 0 } else { 1 };
            conn.execute("UPDATE templates SET favorite = ?1 WHERE id = ?2", params![nv, tid])
                .map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "templateId": tid, "favorite": nv != 0 }))
        }
        "use" => {
            let nu = uses + 1;
            conn.execute("UPDATE templates SET uses = ?1 WHERE id = ?2", params![nu, tid])
                .map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "templateId": tid, "uses": nu }))
        }
        _ => Err(format!("未知的模板操作：{action}")),
    }
}

pub(super) fn op_cookie_action(conn: &Connection, payload: &Value) -> Result<Value> {
    let action = str_field(payload, "action");
    let ts = now_str();
    match action {
        "save_cookie" => {
            let domain = str_field(payload, "domain").trim();
            if domain.is_empty() {
                return Err("域名不能为空".into());
            }
            let cid = {
                let s = str_field(payload, "id").trim();
                if s.is_empty() {
                    format!("ck_{}", &Uuid::new_v4().simple().to_string()[..8])
                } else {
                    s.to_owned()
                }
            };
            let task_id = str_field(payload, "taskId");
            let cookies = payload.get("cookies").cloned().unwrap_or_else(|| json!([]));
            let cookies_json = serde_json::to_string(&cookies).map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT OR REPLACE INTO site_sessions (id, domain, task_id, storage_state_path, cookies_json, saved_at)
                 VALUES (?1, ?2, ?3, '', ?4, ?5)",
                params![cid, domain, task_id, cookies_json, ts],
            )
            .map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "id": cid, "domain": domain, "savedAt": ts }))
        }
        "delete_cookie" => {
            let cid = str_field(payload, "id");
            conn.execute("DELETE FROM site_sessions WHERE id = ?1", params![cid])
                .map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "id": cid }))
        }
        _ => Err(format!("未知的 Cookie 操作：{action}")),
    }
}
