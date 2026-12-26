//! Rust-native `rusqlite` transactional CRUD operations on `opensilk.sqlite`.
//! Replaces all legacy Python subprocess SQLite scripts (`m1_store_script.py` / `m1_store_m3.py`).

use super::{now_epoch_ms, now_str, open_db, ops_local, today_ymd};
use crate::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};
use std::path::Path;
use uuid::Uuid;

pub(super) fn str_field<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or("")
}

pub(super) fn i64_field(payload: &Value, key: &str, default: i64) -> i64 {
    payload
        .get(key)
        .and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_f64().map(|f| f as i64))
                .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))
        })
        .unwrap_or(default)
}

fn ensure_group(conn: &Connection, group_name: &str) -> Result<String> {
    let clean = {
        let t = group_name.trim();
        if t.is_empty() { "默认任务组" } else { t }
    };
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM task_groups WHERE name = ?1",
            params![clean],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
    {
        return Ok(id);
    }
    let gid = format!("grp_{}", &Uuid::new_v4().simple().to_string()[..10]);
    let ts = now_str();
    conn.execute(
        "INSERT INTO task_groups (id, name, is_default, created_at, updated_at) VALUES (?1, ?2, 0, ?3, ?3)",
        params![gid, clean, ts],
    )
    .map_err(|e| format!("创建任务组失败：{e}"))?;
    Ok(gid)
}

pub(super) fn parse_json_or(raw: &str, fallback: Value) -> Value {
    serde_json::from_str(raw).unwrap_or(fallback)
}

pub fn store_op(db_path: &Path, op: &str, payload: &Value) -> Result<Value> {
    let mut conn = open_db(db_path)?;
    match op {
        "bootstrap" => op_bootstrap(&conn),
        "save_task" => op_save_task(&conn, payload),
        "ordinary_task_rule_patch" => super::ordinary_task_rules::apply(&mut conn,payload,&now_str()),
        "ordinary_task_rule_previous" => super::ordinary_task_rules::previous(&conn,payload),
        "ordinary_task_rule_restore" => super::ordinary_task_rules::restore(&mut conn,payload,&now_str()),
        "ordinary_task_settings_patch" => super::ordinary_task_settings::apply(&mut conn,payload,&now_str()),
        "task_recycle_list" => op_task_listing(&conn, true),
        "task_recycle_batch" => super::task_recycle::apply(&mut conn, payload, op_save_task),
        "ordinary_template_draft" => super::ordinary_template_shelf::draft(&mut conn,payload,op_save_task),
        "ordinary_template_shelf" => super::ordinary_template_shelf::call(&mut conn,payload),
        "edit_task_labels" => super::task_labels::edit(&mut conn, payload),
        "delete_task" => op_delete_task(&conn, payload),
        "manage_group" => op_manage_group(&conn, payload),
        "local_inbox_list" => super::local_inbox::read(&conn,payload),
        "local_inbox_mark" => super::local_inbox::mark(&conn,payload),
        "record_run" => op_record_run(&mut conn, payload),
        "query_run_history" => op_query_run_history(&conn, payload),
        "query_run_items" => op_query_run_items(&conn, payload),
        "query_run_logs" => op_query_run_logs(&conn, payload),
        "clear_run_history" => op_clear_run_history(&conn, payload),
        "record_export_job" => ops_local::op_record_export_job(&mut conn, payload),
        "mark_backup" => ops_local::op_mark_backup(&conn, payload),
        "save_setting" => ops_local::op_save_setting(&conn, payload),
        "save_feedback" => ops_local::op_save_feedback(&conn, payload),
        "m3_bootstrap" => ops_local::op_local_templates_bootstrap(&conn),
        "m3_template_action" => ops_local::op_template_action(&conn, payload),
        "m3_cookie_action" => ops_local::op_cookie_action(&conn, payload),
        _ => Err(format!("未知的 OpenSilk 存储操作：{op}")),
    }
}

fn op_bootstrap(conn: &Connection) -> Result<Value> {
    op_task_listing(conn,false)
}

fn op_task_listing(conn: &Connection, archived: bool) -> Result<Value> {
    let mut g_stmt = conn
        .prepare("SELECT id, name, is_default, created_at, updated_at FROM task_groups ORDER BY is_default DESC, created_at ASC")
        .map_err(|e| e.to_string())?;
    let groups: Vec<Value> = g_stmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "is_default": r.get::<_, i64>(2)?,
                "created_at": r.get::<_, String>(3)?,
                "updated_at": r.get::<_, String>(4)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<_, _>>()
        .map_err(|e| e.to_string())?;

    // Add the covering index on demand for existing v2 databases. Avoid touching
    // the schema on unrelated reads, and allow listing while a writer holds the DB.
    if !archived {
        let _ = conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_runs_task_summary ON runs(task_id, status, item_count, duration_ms)",
            [],
        );
    }
    // Recycle-bin statistics need only the archived tasks, often a tiny subset.
    let scope = if archived {
        "WHERE task_id IN (SELECT task_id FROM task_recycle)"
    } else {
        ""
    };
    let mut t_stmt = conn
        .prepare(&format!(
            "SELECT t.id, t.name, t.group_id, t.urls_json, t.url_source, t.workflow_json, t.fields_json, t.settings_json,
                    t.status, t.last_run_id, t.created_at, t.updated_at, g.name AS group_name,
                    r_last.status,
                    r_last.item_count,
                    r_last.ended_at,
                    COALESCE(r_agg.total_runs, 0),
                    COALESCE(r_agg.ok_runs, 0),
                    COALESCE(r_agg.total_items, 0),
                    COALESCE(r_agg.total_duration_ms, 0),
                    a.batch_id, a.deleted_ms, a.original_index
             FROM tasks t
             JOIN task_groups g ON g.id = t.group_id
             LEFT JOIN task_recycle a ON a.task_id=t.id
             LEFT JOIN runs r_last ON r_last.id = t.last_run_id
             LEFT JOIN (
                 SELECT task_id,
                        COUNT(*) AS total_runs,
                        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS ok_runs,
                        COALESCE(SUM(item_count), 0) AS total_items,
                        COALESCE(SUM(duration_ms), 0) AS total_duration_ms
                 FROM runs {scope}
                 GROUP BY task_id
             ) r_agg ON r_agg.task_id = t.id
             WHERE (a.task_id IS NOT NULL)=?1
             ORDER BY t.updated_at DESC"
        ))
        .map_err(|e| e.to_string())?;
    let tasks: Vec<Value> = t_stmt
        .query_map([archived], |r| {
            let urls_s: String = r.get(3)?;
            let wf_s: String = r.get(5)?;
            let fld_s: String = r.get(6)?;
            let set_s: String = r.get(7)?;
            let mut task = json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "group_id": r.get::<_, String>(2)?,
                "urls": null,
                "url_source": r.get::<_, String>(4)?,
                "workflow": null,
                "fields": null,
                "settings": null,
                "status": r.get::<_, String>(8)?,
                "last_run_id": r.get::<_, String>(9)?,
                "created_at": r.get::<_, String>(10)?,
                "updated_at": r.get::<_, String>(11)?,
                "group_name": r.get::<_, String>(12)?,
                "last_run_status": r.get::<_, Option<String>>(13)?,
                "last_run_count": r.get::<_, Option<i64>>(14)?,
                "last_run_at": r.get::<_, Option<String>>(15)?,
                "total_runs": r.get::<_, i64>(16)?,
                "ok_runs": r.get::<_, i64>(17)?,
                "total_items": r.get::<_, i64>(18)?,
                "total_duration_ms": r.get::<_, i64>(19)?,
                "archive_batch": r.get::<_, Option<String>>(20)?,
                "archive_time": r.get::<_, Option<i64>>(21)?,
                "archive_index": r.get::<_, Option<i64>>(22)?,
            });
            task["urls"] = parse_json_or(&urls_s, json!([]));
            task["workflow"] = parse_json_or(&wf_s, json!({}));
            task["fields"] = parse_json_or(&fld_s, json!([]));
            task["settings"] = parse_json_or(&set_s, json!({}));
            Ok(task)
        })
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<_, _>>()
        .map_err(|e| e.to_string())?;

    let archived_count=conn.query_row("SELECT COUNT(*) FROM task_recycle",[],|r|r.get::<_,i64>(0)).map_err(|e|e.to_string())?;
    let mut listing = json!({"ok":true, "groups":null, "tasks":null, "archivedCount":archived_count});
    listing["groups"] = Value::Array(groups);
    listing["tasks"] = Value::Array(tasks);
    if archived {
        return Ok(listing);
    }
    let mut s_stmt = conn
        .prepare("SELECT key, value_json FROM app_settings")
        .map_err(|e| e.to_string())?;
    let mut settings = Map::new();
    let s_rows = s_stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    for row in s_rows {
        let (k, v) = row.map_err(|e| e.to_string())?;
        settings.insert(k, parse_json_or(&v, Value::Null));
    }

    listing["settings"] = Value::Object(settings);
    Ok(listing)
}

fn op_save_task(conn: &Connection, payload: &Value) -> Result<Value> {
    let tid = {
        let raw = str_field(payload, "id").trim();
        if raw.is_empty() {
            Uuid::new_v4().to_string()
        } else {
            raw.to_owned()
        }
    };
    let name = {
        let raw = str_field(payload, "name").trim();
        if raw.is_empty() { "未命名任务" } else { raw }
    };
    let group_id = ensure_group(conn, str_field(payload, "group"))?;
    let urls = payload.get("urls").cloned().unwrap_or_else(|| json!([]));
    let url_source = {
        let raw = str_field(payload, "urlSource").trim();
        if raw.is_empty() { "manual" } else { raw }
    };
    let workflow = payload.get("workflow").cloned().unwrap_or_else(|| json!({}));
    let fields = payload.get("fields").cloned().unwrap_or_else(|| json!([]));
    let settings = payload.get("settings").cloned().unwrap_or_else(|| json!({}));
    let status = {
        let raw = str_field(payload, "status").trim();
        if raw.is_empty() { "ready" } else { raw }
    };
    let ts = now_str();
    let existing: Option<(String, String)> = conn
        .query_row(
            "SELECT created_at, last_run_id FROM tasks WHERE id = ?1",
            params![tid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (created_at, last_run_id) = existing.unwrap_or_else(|| (ts.clone(), String::new()));

    conn.execute(
        "INSERT INTO tasks (id, name, group_id, urls_json, url_source, workflow_json, fields_json, settings_json, status, last_run_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            group_id = excluded.group_id,
            urls_json = excluded.urls_json,
            url_source = excluded.url_source,
            workflow_json = excluded.workflow_json,
            fields_json = excluded.fields_json,
            settings_json = excluded.settings_json,
            status = excluded.status,
            updated_at = excluded.updated_at",
        params![
            tid,
            name,
            group_id,
            serde_json::to_string(&urls).map_err(|e| e.to_string())?,
            url_source,
            serde_json::to_string(&workflow).map_err(|e| e.to_string())?,
            serde_json::to_string(&fields).map_err(|e| e.to_string())?,
            serde_json::to_string(&settings).map_err(|e| e.to_string())?,
            status,
            last_run_id,
            created_at,
            ts,
        ],
    )
    .map_err(|e| format!("保存任务失败：{e}"))?;

    Ok(json!({ "ok": true, "id": tid, "updatedAt": ts }))
}

fn op_delete_task(conn: &Connection, payload: &Value) -> Result<Value> {
    let tid = str_field(payload, "taskId");
    let deleted = conn
        .execute("DELETE FROM tasks WHERE id = ?1", params![tid])
        .map_err(|e| format!("删除任务失败：{e}"))?;
    Ok(json!({ "ok": true, "deleted": deleted }))
}

fn op_manage_group(conn: &Connection, payload: &Value) -> Result<Value> {
    let action = str_field(payload, "action");
    let ts = now_str();
    match action {
        "create" => {
            let gname = str_field(payload, "name").trim();
            if gname.is_empty() {
                return Err("任务组名不能为空".into());
            }
            let gid = ensure_group(conn, gname)?;
            Ok(json!({ "ok": true, "id": gid, "name": gname }))
        }
        "rename" => {
            let old_name = str_field(payload, "oldName").trim();
            let new_name = str_field(payload, "newName").trim();
            if new_name.is_empty() {
                return Err("新任务组名不能为空".into());
            }
            conn.execute(
                "UPDATE task_groups SET name = ?1, updated_at = ?2 WHERE name = ?3 AND is_default = 0",
                params![new_name, ts, old_name],
            )
            .map_err(|e| format!("重命名任务组失败：{e}"))?;
            Ok(json!({ "ok": true }))
        }
        "delete" => {
            let gname = str_field(payload, "name").trim();
            let row: Option<(String, i64)> = conn
                .query_row(
                    "SELECT id, is_default FROM task_groups WHERE name = ?1",
                    params![gname],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let Some((gid, is_def)) = row else {
                return Ok(json!({ "ok": true, "migrated": 0 }));
            };
            if is_def != 0 {
                return Err("默认任务组不可删除".into());
            }
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            let migrated = tx
                .execute(
                    "UPDATE tasks SET group_id = 'grp_default', updated_at = ?1 WHERE group_id = ?2",
                    params![ts, gid],
                )
                .map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM task_groups WHERE id = ?1", params![gid])
                .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "migrated": migrated }))
        }
        _ => Err(format!("未知任务组操作：{action}")),
    }
}

fn op_record_run(conn: &mut Connection, payload: &Value) -> Result<Value> {
    let task_id = str_field(payload, "taskId").trim();
    if task_id.is_empty() {
        return Err("缺少 taskId".into());
    }
    // Reserve the writer before reading. A stale WAL snapshot cannot be
    // upgraded to a writer even with a busy timeout.
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let has_task: Option<i64> = tx
        .query_row("SELECT 1 FROM tasks WHERE id = ?1", params![task_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if has_task.is_none() {
        let _ = ensure_group(&tx, "默认任务组")?;
        let ts_init = now_str();
        let task_name = {
            let s = str_field(payload, "taskName").trim();
            if s.is_empty() { "未命名任务" } else { s }
        };
        tx.execute(
            "INSERT INTO tasks (id, name, group_id, urls_json, url_source, workflow_json, fields_json, settings_json, status, last_run_id, created_at, updated_at)
             VALUES (?1, ?2, 'grp_default', '[]', 'manual', '{}', '[]', '{}', 'ready', '', ?3, ?3)",
            params![task_id, task_name, ts_init],
        )
        .map_err(|e| e.to_string())?;
    }

    let run_id = {
        let raw = str_field(payload, "runId").trim();
        if raw.is_empty() {
            Uuid::new_v4().to_string()
        } else {
            raw.to_owned()
        }
    };
    let mut lot = {
        let raw = str_field(payload, "lot").trim();
        if raw.is_empty() {
            now_epoch_ms().to_string()
        } else {
            raw.to_owned()
        }
    };
    while tx
        .query_row("SELECT 1 FROM runs WHERE lot = ?1", params![lot], |r| r.get::<_, i64>(0))
        .optional()
        .map_err(|e| e.to_string())?
        .is_some()
    {
        if let Ok(n) = lot.parse::<u128>() {
            lot = (n + 1).to_string();
        } else {
            lot.push_str("_1");
        }
    }

    let env = {
        let raw = str_field(payload, "env").trim();
        if raw.is_empty() { "local" } else { raw }
    };
    let status = {
        let raw = str_field(payload, "status").trim();
        if raw.is_empty() { "completed" } else { raw }
    };
    let ts = now_str();
    let started_at = {
        let raw = str_field(payload, "startedAt").trim();
        if raw.is_empty() { ts.as_str() } else { raw }
    };
    let ended_at = {
        let raw = str_field(payload, "endedAt").trim();
        if raw.is_empty() { ts.as_str() } else { raw }
    };
    let duration_ms = i64_field(payload, "durationMs", 0).max(0);
    let items: &[Value] = payload
        .get("items")
        .or_else(|| payload.get("rows"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let item_count = i64_field(payload, "itemCount", 0).max(items.len() as i64);
    let duplicate_count = i64_field(payload, "duplicateCount", 0).max(0);
    let elapsed_sec = duration_ms / 1000;
    let avg_per_min = if payload.get("avgPerMin").is_some_and(|v| !v.is_null()) {
        i64_field(payload, "avgPerMin", 0)
    } else if elapsed_sec > 0 {
        ((item_count as f64 / elapsed_sec as f64) * 60.0).floor() as i64
    } else {
        0
    };
    let warning_text = str_field(payload, "warningText");
    let stats_json = serde_json::to_string(payload.get("stats").unwrap_or(&json!({})))
        .map_err(|e| e.to_string())?;
    let logs_all: &[Value] = payload
        .get("logs")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let logs_slice = if logs_all.len() > 1000 {
        &logs_all[logs_all.len() - 1000..]
    } else {
        logs_all
    };

    tx.execute(
        "INSERT INTO runs (id, task_id, lot, env, status, started_at, ended_at, duration_ms, item_count, duplicate_count, avg_per_min, warning_text, stats_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            run_id,
            task_id,
            lot,
            env,
            status,
            started_at,
            ended_at,
            duration_ms,
            item_count,
            duplicate_count,
            avg_per_min,
            warning_text,
            stats_json,
        ],
    )
    .map_err(|e| format!("写入运行批次失败：{e}"))?;

    if !items.is_empty() {
        let mut item_stmt = tx
            .prepare("INSERT INTO run_items (run_id, batch_no, item_index, data_json, created_at) VALUES (?1, 1, ?2, ?3, ?4)")
            .map_err(|e| e.to_string())?;
        for (idx, item) in items.iter().enumerate() {
            let encoded = serde_json::to_string(item).map_err(|e| e.to_string())?;
            item_stmt
                .execute(params![run_id, (idx + 1) as i64, encoded, ts])
                .map_err(|e| e.to_string())?;
        }
    }

    if !logs_slice.is_empty() {
        let mut log_stmt = tx
            .prepare("INSERT INTO run_logs (run_id, ts, level, step_id, message) VALUES (?1, ?2, ?3, ?4, ?5)")
            .map_err(|e| e.to_string())?;
        for lg in logs_slice {
            let l_ts = i64_field(lg, "ts", i64_field(lg, "timestampMs", 0));
            let level = {
                let s = str_field(lg, "level");
                if s.is_empty() { "info" } else { s }
            };
            let step_id = {
                let s = str_field(lg, "stepId");
                if s.is_empty() { str_field(lg, "actionId") } else { s }
            };
            let msg = str_field(lg, "message");
            log_stmt
                .execute(params![run_id, l_ts, level, step_id, msg])
                .map_err(|e| e.to_string())?;
        }
    }

    tx.execute(
        "UPDATE tasks SET status = ?1, last_run_id = ?2, updated_at = ?3 WHERE id = ?4",
        params![status, run_id, ts, task_id],
    )
    .map_err(|e| e.to_string())?;

    let day = today_ymd();
    let ok_inc: i64 = if status == "completed" { 1 } else { 0 };
    let fail_inc: i64 = if status == "failed" { 1 } else { 0 };
    tx.execute(
        "INSERT INTO metrics_daily (day, runs_total, runs_ok, runs_failed, rows_captured, updated_at)
         VALUES (?1, 1, ?2, ?3, ?4, ?5)
         ON CONFLICT(day) DO UPDATE SET
            runs_total = runs_total + 1,
            runs_ok = runs_ok + excluded.runs_ok,
            runs_failed = runs_failed + excluded.runs_failed,
            rows_captured = rows_captured + excluded.rows_captured,
            updated_at = excluded.updated_at",
        params![day, ok_inc, fail_inc, item_count, ts],
    )
    .map_err(|e| e.to_string())?;

    tx.commit().map_err(|e| e.to_string())?;

    Ok(json!({
        "ok": true,
        "runId": run_id,
        "lot": lot,
        "itemCount": item_count,
        "duplicateCount": duplicate_count,
        "avgPerMin": avg_per_min,
    }))
}

fn row_to_run_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let stats_s: String = r.get(12)?;
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "task_id": r.get::<_, String>(1)?,
        "lot": r.get::<_, String>(2)?,
        "env": r.get::<_, String>(3)?,
        "status": r.get::<_, String>(4)?,
        "started_at": r.get::<_, String>(5)?,
        "ended_at": r.get::<_, String>(6)?,
        "duration_ms": r.get::<_, i64>(7)?,
        "item_count": r.get::<_, i64>(8)?,
        "duplicate_count": r.get::<_, i64>(9)?,
        "avg_per_min": r.get::<_, i64>(10)?,
        "warning_text": r.get::<_, String>(11)?,
        "stats": parse_json_or(&stats_s, json!({})),
        "export_status": r.get::<_, String>(13)?,
        "exported_at": r.get::<_, String>(14)?,
        "backup_status": r.get::<_, String>(15)?,
    }))
}

fn op_query_run_history(conn: &Connection, payload: &Value) -> Result<Value> {
    let task_id = str_field(payload, "taskId");
    let page = i64_field(payload, "page", 1).max(1);
    let page_size = i64_field(payload, "pageSize", 10).clamp(1, 100);
    let offset = (page - 1) * page_size;

    let (total, runs): (i64, Vec<Value>) = if !task_id.is_empty() {
        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM runs WHERE task_id = ?1", params![task_id], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, task_id, lot, env, status, started_at, ended_at, duration_ms, item_count, duplicate_count, avg_per_min, warning_text, stats_json, export_status, exported_at, backup_status
                 FROM runs WHERE task_id = ?1 ORDER BY rowid DESC LIMIT ?2 OFFSET ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![task_id, page_size, offset], row_to_run_json)
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        (total, rows)
    } else {
        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM runs", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, task_id, lot, env, status, started_at, ended_at, duration_ms, item_count, duplicate_count, avg_per_min, warning_text, stats_json, export_status, exported_at, backup_status
                 FROM runs ORDER BY rowid DESC LIMIT ?1 OFFSET ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![page_size, offset], row_to_run_json)
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        (total, rows)
    };

    let total_pages = ((total + page_size - 1) / page_size).max(1);
    let mut response = json!({
        "ok": true,
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "runs": null,
    });
    response["runs"] = Value::Array(runs);
    Ok(response)
}

fn op_query_run_items(conn: &Connection, payload: &Value) -> Result<Value> {
    let run_id = str_field(payload, "runId");
    let order = {
        let s = str_field(payload, "order");
        if s.is_empty() { "asc" } else { s }
    };
    let page = i64_field(payload, "page", 1).max(1);
    let page_size = i64_field(payload, "pageSize", 10).clamp(1, 100_000);
    // Count and page must come from the same snapshot when reading from the end.
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let total: i64 = tx
        .query_row("SELECT COUNT(*) FROM run_items WHERE run_id = ?1", params![run_id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let total_pages = ((total + page_size - 1) / page_size).max(1);
    let clamped_page = page.min(total_pages);

    let map_item = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
        let idx: i64 = r.get(0)?;
        let mut item = json!({ "itemIndex": idx, "data": null });
        item["data"] = parse_json_or(&r.get::<_, String>(1)?, json!({}));
        Ok(item)
    };

    let items: Vec<Value> = if order == "desc_block" {
        let end_idx = total - (clamped_page - 1) * page_size;
        let start_idx = (end_idx - page_size + 1).max(1);
        let mut stmt = tx
            .prepare("SELECT item_index, data_json FROM run_items WHERE run_id = ?1 AND item_index BETWEEN ?2 AND ?3 ORDER BY item_index ASC")
            .map_err(|e| e.to_string())?;
        let out = stmt
            .query_map(params![run_id, start_idx, end_idx], map_item)
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        out
    } else {
        let start = (clamped_page - 1) * page_size;
        let len = page_size.min(total - start);
        let tail = total - start - len;
        let reverse = tail < start;
        let offset = if reverse { tail } else { start };
        let sql = if (order == "desc") != reverse {
            "SELECT item_index, data_json FROM run_items WHERE run_id = ?1 ORDER BY item_index DESC, id DESC LIMIT ?2 OFFSET ?3"
        } else {
            "SELECT item_index, data_json FROM run_items WHERE run_id = ?1 ORDER BY item_index ASC, id ASC LIMIT ?2 OFFSET ?3"
        };
        let mut stmt = tx.prepare(sql).map_err(|e| e.to_string())?;
        let mut out = stmt
            .query_map(params![run_id, len, offset], map_item)
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        if reverse {
            out.reverse();
        }
        out
    };
    tx.commit().map_err(|e| e.to_string())?;

    let mut response = json!({
        "ok": true,
        "total": total,
        "page": clamped_page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "items": null,
    });
    response["items"] = Value::Array(items);
    Ok(response)
}

fn op_query_run_logs(conn: &Connection, payload: &Value) -> Result<Value> {
    let run_id = str_field(payload, "runId");
    let filter = str_field(payload, "filter");
    let limit = i64_field(payload, "limit", 1000).clamp(1, 1000);
    let sql = match filter {
        "error" => "SELECT ts, level, step_id, message FROM run_logs WHERE run_id = ?1 AND level IN ('warn','error') ORDER BY id DESC LIMIT ?2",
        "resource" => "SELECT ts, level, step_id, message FROM run_logs WHERE run_id = ?1 AND level = 'resource' ORDER BY id DESC LIMIT ?2",
        _ => "SELECT ts, level, step_id, message FROM run_logs WHERE run_id = ?1 ORDER BY id DESC LIMIT ?2",
    };
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let logs: Vec<Value> = stmt
        .query_map(params![run_id, limit], |r| {
            Ok(json!({
                "ts": r.get::<_, i64>(0)?,
                "level": r.get::<_, String>(1)?,
                "step_id": r.get::<_, String>(2)?,
                "message": r.get::<_, String>(3)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<_, _>>()
        .map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "logs": logs }))
}

fn op_clear_run_history(conn: &Connection, payload: &Value) -> Result<Value> {
    let task_id = str_field(payload, "taskId");
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let deleted = if !task_id.is_empty() {
        let d = tx
            .execute("DELETE FROM runs WHERE task_id = ?1", params![task_id])
            .map_err(|e| e.to_string())?;
        tx.execute("UPDATE tasks SET last_run_id = '' WHERE id = ?1", params![task_id])
            .map_err(|e| e.to_string())?;
        d
    } else {
        let d = tx.execute("DELETE FROM runs", []).map_err(|e| e.to_string())?;
        tx.execute("UPDATE tasks SET last_run_id = ''", [])
            .map_err(|e| e.to_string())?;
        d
    };
    tx.commit().map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "deleted": deleted }))
}

#[cfg(test)]
#[test]
fn task_summary_and_bidirectional_run_pages() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("pages.sqlite");
    let mut conn = open_db(&db).unwrap();
    for i in 0..12 {
        op_record_run(&mut conn, &json!({
            "taskId":"active", "runId":format!("run{i}"), "lot":format!("lot{i}"),
            "startedAt":format!("2026-01-{:02}", 12-i), "items":[1,2,3,4,5,6,7]
        })).unwrap();
    }
    op_record_run(&mut conn, &json!({"taskId":"old", "items":[1,2]})).unwrap();
    conn.execute("INSERT INTO task_recycle VALUES ('old','batch',0,0)", []).unwrap();
    let active = op_task_listing(&conn, false).unwrap();
    assert_eq!(active["tasks"][0]["total_items"], 84);
    let archived = op_task_listing(&conn, true).unwrap();
    assert_eq!(archived["tasks"][0]["total_items"], 2);
    let recent = crate::storage::warehouse::query_task_recent_runs(&db, &["active".into()]).unwrap();
    assert_eq!(recent["byTask"]["active"][0]["id"], "run2");
    assert_eq!(recent["byTask"]["active"][9]["id"], "run11");
    for (order, expected) in [("asc", vec![1,2,3,4,5,6,7]), ("desc", vec![7,6,5,4,3,2,1])] {
        let mut items = Vec::new();
        for page in 1..=4 {
            let result = op_query_run_items(&conn, &json!({
                "runId":"run0", "pageSize":2, "page":page, "order":order
            })).unwrap();
            items.extend(result["items"].as_array().unwrap().iter().map(|v| v["data"].as_i64().unwrap()));
        }
        assert_eq!(items, expected);
    }
}
