//! Read-only Rust-native fast path for ordinary local tasks (`local.sqlite`).
//! Mirrors `ordinary_task_core.py` JSON contracts verbatim without spawning Python.
//! Only depends on `std`, `rusqlite`, and `serde_json` so standalone contract crates can include it.

use rusqlite::{Connection, OpenFlags, OptionalExtension, params_from_iter};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    time::Duration,
};
#[path = "ordinary_monitor_stats.rs"]
mod monitor_stats;
#[path = "ordinary_checkpoint_evidence.rs"]
mod checkpoint_evidence;

const MAX_SAFE_INT: u64 = 9_007_199_254_740_991;
const PAGE_BYTE_BUDGET: usize = 524_288;

struct JobRow {
    id: String,
    spec: String,
    state: String,
    actual: String,
    proof: String,
    next: i64,
    request: String,
    reason: String,
    updated: f64,
    page_plan: String,
    source_task_id: String,
    reference_utc: String,
}

fn valid_source_id(v: &str) -> bool {
    let b = v.as_bytes();
    !b.is_empty()
        && b.len() <= 96
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(*c, b'_' | b'-'))
}

fn is_truthy_json(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(m) => !m.is_empty(),
    }
}

fn check_no_reparse(path: &Path) -> Result<(), String> {
    let meta =
        fs::symlink_metadata(path).map_err(|_| "ordinary-private-store-unavailable".to_string())?;
    if meta.file_type().is_symlink() {
        return Err("ordinary-private-store-unavailable".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err("ordinary-private-store-unavailable".into());
        }
    }
    Ok(())
}

fn parse_task_history_query(
    spec: Option<&Value>,
) -> Result<(String, Option<i64>, Option<i64>), String> {
    let obj = spec
        .and_then(Value::as_object)
        .ok_or_else(|| "invalid-task-history".to_string())?;
    if obj.len() != 3 {
        return Err("invalid-task-history".into());
    }
    let task = obj
        .get("task")
        .and_then(Value::as_str)
        .filter(|s| valid_source_id(s))
        .ok_or_else(|| "invalid-task-history".to_string())?
        .to_owned();
    let through = match obj.get("through") {
        Some(Value::Null) => None,
        Some(v) => {
            let n = v
                .as_u64()
                .filter(|&x| x <= MAX_SAFE_INT)
                .ok_or_else(|| "invalid-task-history".to_string())?;
            Some(n as i64)
        }
        None => return Err("invalid-task-history".into()),
    };
    let before = match obj.get("before") {
        Some(Value::Null) => None,
        Some(v) => {
            let t = through.ok_or_else(|| "invalid-task-history".to_string())?;
            let n = v
                .as_u64()
                .filter(|&x| x > 0 && x <= t as u64)
                .ok_or_else(|| "invalid-task-history".to_string())?;
            Some(n as i64)
        }
        None => return Err("invalid-task-history".into()),
    };
    Ok((task, through, before))
}

fn parse_page_query(spec: Option<&Value>) -> Result<(i64, i64, Option<i64>), String> {
    let obj = spec
        .and_then(Value::as_object)
        .ok_or_else(|| "invalid-page-query".to_string())?;
    if obj.len() != 3 {
        return Err("invalid-page-query".into());
    }
    let offset = obj
        .get("offset")
        .and_then(Value::as_u64)
        .filter(|&x| x <= 7500)
        .ok_or_else(|| "invalid-page-query".to_string())? as i64;
    let limit = obj
        .get("limit")
        .and_then(Value::as_u64)
        .filter(|&x| (1..=250).contains(&x))
        .ok_or_else(|| "invalid-page-query".to_string())? as i64;
    let through = match obj.get("through") {
        Some(Value::Null) => None,
        Some(v) => Some(
            v.as_u64()
                .filter(|&x| x <= 7500)
                .ok_or_else(|| "invalid-page-query".to_string())? as i64,
        ),
        None => return Err("invalid-page-query".into()),
    };
    Ok((offset, limit, through))
}

fn row_from_sql(r: &rusqlite::Row<'_>, base: usize) -> rusqlite::Result<JobRow> {
    Ok(JobRow {
        id: r.get(base)?,
        spec: r.get(base + 1)?,
        state: r.get(base + 2)?,
        actual: r.get(base + 3)?,
        proof: r.get(base + 4)?,
        next: r.get(base + 5)?,
        request: r.get(base + 6)?,
        reason: r.get(base + 7)?,
        updated: r.get(base + 8)?,
        page_plan: r.get(base + 9)?,
        source_task_id: r.get(base + 10)?,
        reference_utc: r.get(base + 11)?,
    })
}

fn job_projection(
    has_page_plan: bool,
    has_source_task_id: bool,
    has_reference_utc: bool,
) -> String {
    let pp = if has_page_plan {
        "page_plan"
    } else {
        "'' AS page_plan"
    };
    let st = if has_source_task_id {
        "source_task_id"
    } else {
        "'' AS source_task_id"
    };
    let rt = if has_reference_utc {
        "reference_utc"
    } else {
        "'' AS reference_utc"
    };
    format!("id, spec, state, actual, proof, next, request, reason, updated, {pp}, {st}, {rt}")
}

fn parse_plan(spec: &Map<String, Value>, page_plan_raw: &str) -> Option<Map<String, Value>> {
    if !page_plan_raw.is_empty() {
        serde_json::from_str::<Value>(page_plan_raw)
            .ok()
            .and_then(|v| match v {
                Value::Object(m) => Some(m),
                _ => None,
            })
    } else {
        let mut m = Map::new();
        m.insert(
            "paths".into(),
            spec.get("paths").cloned().unwrap_or_else(|| json!([])),
        );
        m.insert("end".into(), json!(""));
        m.insert("issue".into(), json!(""));
        Some(m)
    }
}

fn calc_page_total(spec: &Map<String, Value>, plan: &Map<String, Value>) -> Option<Value> {
    let end = plan.get("end").and_then(Value::as_str).unwrap_or("");
    let issue = plan.get("issue").and_then(Value::as_str).unwrap_or("");
    let has_pagination = spec.contains_key("pagination");
    if !has_pagination || !end.is_empty() || !issue.is_empty() {
        let len = plan.get("paths").and_then(Value::as_array)?.len();
        Some(json!(len))
    } else {
        let max_pages = spec.get("pagination")?.get("maxPages")?.clone();
        Some(max_pages)
    }
}

fn build_dedup(spec: &Map<String, Value>, plan: &Map<String, Value>) -> Value {
    let mut obj = Map::new();
    obj.insert(
        "fields".into(),
        spec.get("dedupeFields")
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    obj.insert("duplicates".into(), json!(0));
    obj.insert("conflicts".into(), json!(0));
    obj.insert("empty".into(), json!(0));
    if let Some(stats) = plan.get("dedupStats").and_then(Value::as_object) {
        for (k, v) in stats {
            obj.insert(k.clone(), v.clone());
        }
    }
    Value::Object(obj)
}

fn detail_items(spec: &Map<String, Value>, completed: i64, state: &str) -> Option<Value> {
    let source = spec.get("detailBatch")?.get("items")?.as_array()?;
    if source.is_empty() || source.len() > 8 || completed < 0 || completed as usize > source.len() {
        return None;
    }
    let mut out = Vec::with_capacity(source.len());
    for (i, item) in source.iter().enumerate() {
        let row = item.get("rowIndex")?.as_u64()?;
        let target = item.get("target")?.as_str()?;
        if row >= 120 || target.len() > 160 {
            return None;
        }
        let label = if i < completed as usize {
            "completed"
        } else if i == completed as usize && state == "running" {
            "current"
        } else if matches!(state, "draft" | "paused" | "running") {
            "pending"
        } else if i == completed as usize {
            "incomplete"
        } else {
            "not-read"
        };
        out.push(json!({"rowIndex":row,"target":target,"state":label}));
    }
    Some(json!(out))
}

fn format_status(row: &JobRow, row_count: i64) -> Option<Value> {
    let spec = match serde_json::from_str::<Value>(&row.spec).ok()? {
        Value::Object(m) => m,
        _ => return None,
    };
    let plan = parse_plan(&spec, &row.page_plan)?;
    let page_total = calc_page_total(&spec, &plan)?;
    let proof_val = if row.proof.is_empty() {
        Value::Null
    } else {
        serde_json::from_str::<Value>(&row.proof).ok()?
    };
    let row_effects = plan
        .get("rowEffects")
        .cloned()
        .unwrap_or_else(|| json!({"dropped": 0, "endedLists": 0, "last": ""}));
    let auto_export = if let Some(ae_spec) = spec.get("autoExport")
        && row.state == "completed"
    {
        match plan.get("autoExport") {
            Some(v) if is_truthy_json(v) => v.clone(),
            _ => json!({"state": "pending", "format": ae_spec.get("format")?.clone()}),
        }
    } else {
        Value::Null
    };
    let dedup = build_dedup(&spec, &plan);
    let viewport_reports = plan
        .get("viewportReports")
        .cloned()
        .unwrap_or_else(|| json!([]));
    let mut out = Map::new();
    out.insert("id".into(), json!(row.id));
    out.insert("state".into(), json!(row.state));
    out.insert("actual".into(), json!(row.actual));
    out.insert("proof".into(), proof_val);
    out.insert("next".into(), json!(row.next));
    out.insert("request".into(), json!(row.request));
    out.insert("reason".into(), json!(row.reason));
    out.insert("updated".into(), json!(row.updated));
    out.insert("sourceTaskId".into(), json!(row.source_task_id));
    out.insert(
        "comparisonReferenceUtc".into(),
        if row.reference_utc.is_empty() {
            Value::Null
        } else {
            json!(row.reference_utc)
        },
    );
    out.insert(
        "paginationEnd".into(),
        plan.get("end").cloned().unwrap_or_else(|| json!("")),
    );
    out.insert(
        "missingFieldCount".into(),
        json!(
            plan.get("missingFieldCount")
                .and_then(Value::as_u64)
                .unwrap_or(0)
        ),
    );
    out.insert("rowEffects".into(), row_effects);
    out.insert("autoExport".into(), auto_export);
    out.insert("dedup".into(), dedup);
    out.insert("viewportReports".into(), viewport_reports);
    out.insert("name".into(), spec.get("name")?.clone());
    out.insert(
        "waitBeforeSec".into(),
        spec.get("waitBeforeSec")
            .cloned()
            .unwrap_or_else(|| json!(0)),
    );
    out.insert(
        "waitAfterSec".into(),
        spec.get("waitAfterSec")
            .cloned()
            .unwrap_or_else(|| json!(0)),
    );
    if spec
        .get("pagination")
        .and_then(|p| p.get("next"))
        .and_then(Value::as_str)
        .is_some_and(|v| v.starts_with("button."))
    {
        out.insert("fetchUnit".into(), json!("batch"));
    }
    if spec.get("format") == Some(&json!("declared-detail")) {
        out.insert("fetchUnit".into(), json!("detail"));
        out.insert(
            "detailItems".into(),
            detail_items(&spec, row.next, &row.state)?,
        );
        if let Some(v) = plan.get("replayedFrom") {
            out.insert("replayedFrom".into(), v.clone());
        }
        if plan.get("operation").and_then(Value::as_str) == Some("detail-recovery")
            && let Some(from) = plan.get("detailRecoveryFrom").and_then(Value::as_str)
            && plan.get("replayedFrom").and_then(Value::as_str) == Some(from)
        {
            out.insert("operation".into(), json!("detail-recovery"));
            out.insert("detailRecoveryFrom".into(), json!(from));
        }
    }
    if spec.get("format") == Some(&json!("declared-frame")) {
        out.insert("usesDeclaredFrame".into(), json!(true));
    }
    if spec.contains_key("sourceVariable") {
        out.insert("usesUrlVariable".into(), json!(true));
    }
    if spec
        .get("pagination")
        .and_then(|p| p.get("approvedPaths"))
        .is_some()
    {
        out.insert("usesApprovedPager".into(), json!(true));
    }
    out.insert("requestedEngine".into(), spec.get("engine")?.clone());
    out.insert("pageTotal".into(), page_total);
    out.insert("rows".into(), json!(row_count));
    Some(Value::Object(out))
}

fn spec_columns(spec: &Map<String, Value>) -> Option<Vec<Value>> {
    let fields = spec.get("fields")?.as_array()?;
    let mut cols = Vec::with_capacity(fields.len());
    for f in fields {
        cols.push(f.get("name")?.clone());
    }
    Some(cols)
}

fn batch_row_counts(conn: &Connection, ids: &[String]) -> rusqlite::Result<HashMap<String, i64>> {
    let mut map = HashMap::with_capacity(ids.len());
    if ids.is_empty() {
        return Ok(map);
    }
    let marks = vec!["?"; ids.len()].join(",");
    let sql =
        format!("SELECT job, COUNT(*) FROM os_ordinary_row WHERE job IN ({marks}) GROUP BY job");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(ids.iter().map(String::as_str)), |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
    })?;
    for item in rows {
        let (job_id, count) = item?;
        map.insert(job_id, count);
    }
    Ok(map)
}

fn fetch_job(conn: &Connection, proj: &str, id: &str) -> Result<JobRow, String> {
    let sql = format!("SELECT {proj} FROM os_ordinary_job WHERE id = ?1");
    conn.query_row(&sql, [id], |r| row_from_sql(r, 0))
        .optional()
        .map_err(|_| "invalid-local-file-or-input".to_string())?
        .ok_or_else(|| "no-such-task".to_string())
}

pub fn try_read(
    store: &Path,
    op: &str,
    id: &str,
    spec: Option<&Value>,
) -> Result<Option<Value>, String> {
    if op == "monitor-summary" {
        if !id.is_empty() || spec.is_some() {
            return Err("invalid-monitor-summary".into());
        }
        return monitor_stats::summary(store).map(Some);
    }
    if op == "checkpoint-evidence" {
        return checkpoint_evidence::checkpoint_evidence(store, id, spec).map(Some);
    }
    if !matches!(
        op,
        "list" | "task-history" | "task-overview" | "sample" | "page" | "status"
    ) {
        return Ok(None);
    }

    let mut owners = Vec::new();
    if op == "task-overview" {
        let o = spec
            .and_then(Value::as_object)
            .filter(|o| o.len() == 1)
            .and_then(|o| o.get("owners"))
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty() && a.len() <= 20)
            .ok_or("invalid-owner-overview")?;
        for v in o {
            let s = v
                .as_str()
                .filter(|s| valid_source_id(s))
                .ok_or("invalid-owner-overview")?;
            if owners.contains(&s) {
                return Err("invalid-owner-overview".into());
            }
            owners.push(s);
        }
    }
    let empty = |s: &&str| json!({"owner":s,"captured":0,"runs":0,"ok":0,"active":0,"paused":0,"latest":"","last":Value::Null});
    let task_history_q = if op == "task-history" {
        Some(parse_task_history_query(spec)?)
    } else {
        None
    };
    let page_q = if op == "page" {
        Some(parse_page_query(spec)?)
    } else {
        None
    };

    let db_path = store.join("local.sqlite");
    if !db_path
        .try_exists()
        .map_err(|_| "ordinary-private-store-unavailable".to_string())?
    {
        return match op {
            "task-overview" => Ok(Some(
                json!({"owners":owners.iter().map(empty).collect::<Vec<_>>()}),
            )),
            "list" => Ok(Some(json!({ "jobs": [] }))),
            "task-history" => {
                let (_, through, _) = task_history_q.unwrap();
                Ok(Some(json!({
                    "jobs": [],
                    "through": through.unwrap_or(0),
                    "before": Value::Null
                })))
            }
            _ => Err("task-database-not-found".into()),
        };
    }

    check_no_reparse(store)?;
    check_no_reparse(&db_path)?;

    let conn = match Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(c) => c,
        Err(_) => return Ok(None),
    };
    let _ = conn.busy_timeout(Duration::from_secs(4));

    let tables: HashSet<String> = {
        let Ok(mut stmt) = conn.prepare("SELECT name FROM sqlite_master WHERE type='table'") else {
            return Ok(None);
        };
        let Ok(iter) = stmt.query_map([], |r| r.get::<_, String>(0)) else {
            return Ok(None);
        };
        match iter.collect::<rusqlite::Result<HashSet<String>>>() {
            Ok(t) => t,
            Err(_) => return Ok(None),
        }
    };
    if tables.is_empty() {
        return Ok(None);
    }
    const BASE: [&str; 4] = [
        "os_ordinary_version",
        "os_ordinary_job",
        "os_ordinary_page",
        "os_ordinary_row",
    ];
    const ALLOWED: [&str; 6] = [
        "os_ordinary_version",
        "os_ordinary_job",
        "os_ordinary_page",
        "os_ordinary_row",
        "os_ordinary_alert",
        "os_ordinary_key",
    ];
    if !BASE.iter().all(|t| tables.contains(*t))
        || !tables.iter().all(|t| ALLOWED.contains(&t.as_str()))
    {
        return Err("not-an-ordinary-task-database".into());
    }

    let (has_page_plan, has_source_task_id, has_reference_utc) = {
        let Ok(mut stmt) = conn.prepare("PRAGMA table_info(os_ordinary_job)") else {
            return Ok(None);
        };
        let Ok(iter) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
            return Ok(None);
        };
        let Ok(cols) = iter.collect::<rusqlite::Result<HashSet<String>>>() else {
            return Ok(None);
        };
        (
            cols.contains("page_plan"),
            cols.contains("source_task_id"),
            cols.contains("reference_utc"),
        )
    };
    if op == "task-overview" {
        if !has_source_task_id {
            return Ok(Some(
                json!({"owners":owners.iter().map(empty).collect::<Vec<_>>()}),
            ));
        }
        let tx = conn
            .unchecked_transaction()
            .map_err(|_| "owner-overview-unavailable")?;
        let mut out = Vec::with_capacity(owners.len());
        let mut totals = tx.prepare(
            "SELECT COUNT(CASE WHEN state IN ('completed','blocked','failed','stopped') THEN 1 END),
                    COUNT(CASE WHEN state='completed' THEN 1 END),
                    COUNT(CASE WHEN state='running' THEN 1 END),
                    COUNT(CASE WHEN state='paused' THEN 1 END),
                    coalesce(sum((SELECT sum(p.row_count) FROM os_ordinary_page p WHERE p.job=j.id)),0)
             FROM os_ordinary_job j WHERE j.source_task_id=?1 AND j.state<>'draft'"
        ).map_err(|_| "owner-overview-unavailable")?;
        let mut recent_stmt = tx.prepare(
            "SELECT j.id, j.state, coalesce((SELECT sum(p.row_count) FROM os_ordinary_page p WHERE p.job = j.id), 0), j.updated, coalesce(j.reason, '')
             FROM os_ordinary_job j WHERE j.source_task_id=?1 AND j.state<>'draft' ORDER BY j.updated DESC, j.rowid DESC LIMIT 10"
        ).map_err(|_| "owner-overview-unavailable")?;
        for id in owners {
            let (runs, ok, active, paused, captured): (i64, i64, i64, i64, i64) = totals
                .query_row([id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
                .map_err(|_| "owner-overview-unavailable")?;
            let mut recent: Vec<Value> = recent_stmt
                .query_map([id], |r| {
                    Ok(json!({
                      "id": r.get::<_, String>(0)?,
                      "state": r.get::<_, String>(1)?,
                      "rows": r.get::<_, i64>(2)?,
                      "updated": r.get::<_, f64>(3)?,
                      "reason": r.get::<_, String>(4)?,
                    }))
                })
                .map_err(|_| "owner-overview-unavailable")?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|_| "owner-overview-unavailable")?;
            recent.reverse();
            let last = recent.last();
            out.push(json!({
              "owner": id, "captured": captured, "runs": runs, "ok": ok, "active": active, "paused": paused,
              "latest": last.and_then(|row| row["state"].as_str()).unwrap_or(""),
              "last": last.map(|row| &row["updated"]),
              "recent": recent,
          }));
        }
        return Ok(Some(json!({"owners":out})));
    }
    let proj = job_projection(has_page_plan, has_source_task_id, has_reference_utc);

    match op {
        "status" => {
            // Both reads share one READ-ONLY snapshot so a WAL writer cannot leave
            // an old next/page count paired with newly committed row counts.
            let tx = conn
                .unchecked_transaction()
                .map_err(|_| "invalid-local-file-or-input".to_string())?;
            let row = fetch_job(&tx, &proj, id)?;
            // Running tasks with a pending stop must fall through to Python's settle_stop OS lock check.
            if row.state == "running" && row.request == "stop" {
                return Ok(None);
            }
            let count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM os_ordinary_row WHERE job = ?1",
                    [id],
                    |r| r.get(0),
                )
                .map_err(|_| "invalid-local-file-or-input".to_string())?;
            Ok(format_status(&row, count))
        }
        "list" => {
            let sql =
                format!("SELECT {proj} FROM os_ordinary_job ORDER BY updated DESC, id LIMIT 50");
            let mut stmt = match conn.prepare(&sql) {
                Ok(s) => s,
                Err(_) => return Ok(None),
            };
            let rows: Vec<JobRow> = match stmt
                .query_map([], |r| row_from_sql(r, 0))
                .and_then(|it| it.collect::<rusqlite::Result<Vec<_>>>())
            {
                Ok(v) => v,
                Err(_) => return Ok(None),
            };
            let ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();
            let Ok(counts) = batch_row_counts(&conn, &ids) else {
                return Ok(None);
            };
            let mut jobs = Vec::with_capacity(rows.len());
            for row in &rows {
                let Some(val) = format_status(row, *counts.get(&row.id).unwrap_or(&0)) else {
                    return Ok(None);
                };
                jobs.push(val);
            }
            Ok(Some(json!({ "jobs": jobs })))
        }
        "task-history" => {
            let (task, through, before) = task_history_q.unwrap();
            let Ok(tx) = conn.unchecked_transaction() else {
                return Ok(None);
            };
            if !has_source_task_id {
                return Ok(Some(json!({
                    "jobs": [],
                    "through": through.unwrap_or(0),
                    "before": Value::Null
                })));
            }
            let head: i64 = match through {
                Some(t) => t,
                None => tx
                    .query_row(
                        "SELECT coalesce(max(rowid), 0) FROM os_ordinary_job WHERE source_task_id = ?1",
                        [&task],
                        |r| r.get(0),
                    )
                    .map_err(|_| "invalid-local-file-or-input".to_string())?,
            };
            let upper = before.unwrap_or_else(|| head.saturating_add(1));
            let sql = format!(
                "SELECT rowid, {proj} FROM os_ordinary_job WHERE source_task_id = ?1 AND rowid <= ?2 AND rowid < ?3 ORDER BY rowid DESC LIMIT 21"
            );
            let mut stmt = match tx.prepare(&sql) {
                Ok(s) => s,
                Err(_) => return Ok(None),
            };
            let seq: Vec<(i64, JobRow)> = match stmt
                .query_map(rusqlite::params![task, head, upper], |r| {
                    Ok((r.get::<_, i64>(0)?, row_from_sql(r, 1)?))
                })
                .and_then(|it| it.collect::<rusqlite::Result<Vec<_>>>())
            {
                Ok(v) => v,
                Err(_) => return Ok(None),
            };
            let next_before = if seq.len() > 20 {
                json!(seq[19].0)
            } else {
                Value::Null
            };
            let page = &seq[..seq.len().min(20)];
            let ids: Vec<String> = page.iter().map(|(_, r)| r.id.clone()).collect();
            let Ok(counts) = batch_row_counts(&tx, &ids) else {
                return Ok(None);
            };
            let mut jobs = Vec::with_capacity(page.len());
            for (_, row) in page {
                let Some(val) = format_status(row, *counts.get(&row.id).unwrap_or(&0)) else {
                    return Ok(None);
                };
                jobs.push(val);
            }
            Ok(Some(json!({
                "jobs": jobs,
                "through": head,
                "before": next_before
            })))
        }
        "sample" => {
            let row = fetch_job(&conn, &proj, id)?;
            let Some(spec_obj) =
                serde_json::from_str::<Value>(&row.spec)
                    .ok()
                    .and_then(|v| match v {
                        Value::Object(m) => Some(m),
                        _ => None,
                    })
            else {
                return Ok(None);
            };
            let Some(columns) = spec_columns(&spec_obj) else {
                return Ok(None);
            };
            let mut stmt = match conn.prepare(
                "SELECT data FROM os_ordinary_row WHERE job = ?1 ORDER BY idx, seq LIMIT 10",
            ) {
                Ok(s) => s,
                Err(_) => return Ok(None),
            };
            let raw_rows: Vec<String> = match stmt
                .query_map([id], |r| r.get::<_, String>(0))
                .and_then(|it| it.collect::<rusqlite::Result<Vec<_>>>())
            {
                Ok(v) => v,
                Err(_) => return Ok(None),
            };
            let mut rows = Vec::with_capacity(raw_rows.len());
            for raw in raw_rows {
                let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                    return Ok(None);
                };
                rows.push(val);
            }
            Ok(Some(json!({ "rows": rows, "columns": columns })))
        }
        "page" => {
            let (offset, limit, through) = page_q.unwrap();
            let Ok(tx) = conn.unchecked_transaction() else {
                return Ok(None);
            };
            let row = fetch_job(&tx, &proj, id)?;
            let Some(spec_obj) =
                serde_json::from_str::<Value>(&row.spec)
                    .ok()
                    .and_then(|v| match v {
                        Value::Object(m) => Some(m),
                        _ => None,
                    })
            else {
                return Ok(None);
            };
            let Some(plan) = parse_plan(&spec_obj, &row.page_plan) else {
                return Ok(None);
            };
            let Some(page_total) = calc_page_total(&spec_obj, &plan) else {
                return Ok(None);
            };
            let Some(columns) = spec_columns(&spec_obj) else {
                return Ok(None);
            };
            let Some(name) = spec_obj.get("name").cloned() else {
                return Ok(None);
            };
            let dedup = build_dedup(&spec_obj, &plan);
            let total: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM os_ordinary_row WHERE job = ?1",
                    [id],
                    |r| r.get(0),
                )
                .map_err(|_| "invalid-local-file-or-input".to_string())?;
            let eff_through = through.unwrap_or(total);
            if offset > eff_through || eff_through > total {
                return Err("snapshot-range-invalid".into());
            }
            let eff_limit = limit.min(eff_through - offset);
            let mut stmt = match tx.prepare(
                "SELECT data FROM os_ordinary_row WHERE job = ?1 ORDER BY idx, seq LIMIT ?2 OFFSET ?3",
            ) {
                Ok(s) => s,
                Err(_) => return Ok(None),
            };
            let mut rows_iter = match stmt.query(rusqlite::params![id, eff_limit, offset]) {
                Ok(it) => it,
                Err(_) => return Ok(None),
            };
            let mut buf = Vec::new();
            let mut size = 0usize;
            loop {
                match rows_iter.next() {
                    Ok(Some(r)) => {
                        let Ok(raw) = r.get::<_, String>(0) else {
                            return Ok(None);
                        };
                        let length = raw.len();
                        if !buf.is_empty() && size + length > PAGE_BYTE_BUDGET {
                            break;
                        }
                        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                            return Ok(None);
                        };
                        buf.push(val);
                        size += length;
                    }
                    Ok(None) => break,
                    Err(_) => return Ok(None),
                }
            }
            let next_off = offset + buf.len() as i64;
            let mut result = json!({
                "id": id,
                "sourceTaskId": row.source_task_id,
                "name": name,
                "columns": columns,
                "dedup": dedup,
                "rows": buf,
                "through": eff_through,
                "total": total,
                "offset": offset,
                "next": next_off,
                "state": row.state,
                "pagesDone": row.next,
                "pageTotal": page_total
            });
            if spec_obj
                .get("pagination")
                .and_then(|p| p.get("next"))
                .and_then(Value::as_str)
                .is_some_and(|v| v.starts_with("button."))
            {
                result["fetchUnit"] = json!("batch");
            }
            if spec_obj.get("format") == Some(&json!("declared-detail")) {
                result["fetchUnit"] = json!("detail");
                result["detailItems"] = detail_items(&spec_obj, row.next, &row.state)
                    .ok_or("invalid-local-file-or-input")?;
                result["reason"] = json!(row.reason);
                if let Some(v) = plan.get("replayedFrom") {
                    result["replayedFrom"] = v.clone();
                }
                if plan.get("operation").and_then(Value::as_str) == Some("detail-recovery")
                    && let Some(from) = plan.get("detailRecoveryFrom").and_then(Value::as_str)
                    && plan.get("replayedFrom").and_then(Value::as_str) == Some(from)
                {
                    result["operation"] = json!("detail-recovery");
                    result["detailRecoveryFrom"] = json!(from);
                }
            }
            Ok(Some(result))
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_spec(name: &str) -> String {
        json!({
            "name": name,
            "origin": "http://127.0.0.1:50000",
            "siteId": "owner-test",
            "paths": ["/p1.html", "/p2.html"],
            "engine": "scrapy",
            "list": "article",
            "fields": [{"name": "标题", "selector": "h2"}],
            "timeoutMs": 5000,
            "authorized": true,
            "dedupeFields": ["标题"],
            "pagination": {"next": "a.next", "maxPages": 5}
        })
        .to_string()
    }

    fn init_db(dir: &Path, include_new_cols: bool) -> Connection {
        fs::create_dir_all(dir).unwrap();
        let conn = Connection::open(dir.join("local.sqlite")).unwrap();
        let extra_cols = if include_new_cols {
            ", page_plan TEXT NOT NULL DEFAULT '', source_task_id TEXT NOT NULL DEFAULT ''"
        } else {
            ""
        };
        conn.execute_batch(&format!(
            "CREATE TABLE os_ordinary_version(n INTEGER PRIMARY KEY CHECK(n=1));
             INSERT INTO os_ordinary_version VALUES(1);
             CREATE TABLE os_ordinary_job(id TEXT PRIMARY KEY, spec TEXT NOT NULL, state TEXT NOT NULL,
               actual TEXT NOT NULL DEFAULT '', proof TEXT NOT NULL DEFAULT '', next INTEGER NOT NULL DEFAULT 0,
               request TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', updated REAL NOT NULL{extra_cols});
             CREATE TABLE os_ordinary_page(job TEXT NOT NULL, idx INTEGER NOT NULL, engine TEXT NOT NULL, row_count INTEGER NOT NULL, PRIMARY KEY(job,idx));
             CREATE TABLE os_ordinary_row(job TEXT NOT NULL, idx INTEGER NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(job,idx,seq));"
        ))
        .unwrap();
        conn
    }

    #[test]
    fn empty_store_and_missing_db_behave_like_python() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("ordinary-tasks-v1");
        assert_eq!(
            try_read(&store, "list", "", None).unwrap(),
            Some(json!({"jobs": []}))
        );
        assert_eq!(
            try_read(
                &store,
                "task-history",
                "",
                Some(&json!({"task": "task-1", "through": null, "before": null}))
            )
            .unwrap(),
            Some(json!({"jobs": [], "through": 0, "before": null}))
        );
        assert_eq!(
            try_read(&store, "status", &"a".repeat(32), None).unwrap_err(),
            "task-database-not-found"
        );
        assert_eq!(
            try_read(&store, "sample", &"a".repeat(32), None).unwrap_err(),
            "task-database-not-found"
        );
        assert_eq!(
            try_read(
                &store,
                "page",
                &"a".repeat(32),
                Some(&json!({"offset": 0, "limit": 10, "through": null}))
            )
            .unwrap_err(),
            "task-database-not-found"
        );
    }

    #[test]
    fn reads_legacy_schema_without_new_columns() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("ordinary-tasks-v1");
        let conn = init_db(&store, false);
        let id = "a".repeat(32);
        conn.execute(
            "INSERT INTO os_ordinary_job(id,spec,state,updated) VALUES(?1,?2,'draft',0)",
            rusqlite::params![id, sample_spec("旧版任务")],
        )
        .unwrap();
        drop(conn);
        let list = try_read(&store, "list", "", None).unwrap().unwrap();
        assert_eq!(list["jobs"].as_array().unwrap().len(), 1);
        assert_eq!(list["jobs"][0]["sourceTaskId"], "");
        assert_eq!(
            list["jobs"][0].get("comparisonReferenceUtc"),
            Some(&Value::Null)
        );
        assert_eq!(list["jobs"][0]["pageTotal"], 5);
        assert_eq!(list["jobs"][0]["name"], "旧版任务");
        assert_eq!(
            try_read(
                &store,
                "task-history",
                "",
                Some(&json!({"task": "saved-A", "through": null, "before": null}))
            )
            .unwrap()
            .unwrap(),
            json!({"jobs": [], "through": 0, "before": null})
        );
    }

    #[test]
    fn reads_status_sample_page_history_and_stop_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("ordinary-tasks-v1");
        let conn = init_db(&store, true);
        let id_done = "1".repeat(32);
        let id_stop = "2".repeat(32);
        let plan = json!({
            "paths": ["/p1.html"],
            "end": "last-page",
            "issue": "",
            "dedupStats": {"duplicates": 2, "conflicts": 1, "empty": 0}
        })
        .to_string();
        conn.execute(
            "INSERT INTO os_ordinary_job VALUES(?1,?2,'completed','scrapy','{\"engine\":\"scrapy\"}',1,'','done',10.0,?3,'saved-A')",
            rusqlite::params![id_done, sample_spec("完成任务"), plan],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO os_ordinary_page VALUES(?1,0,'scrapy',2)",
            [&id_done],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO os_ordinary_row VALUES(?1,0,0,'{\"标题\":\"甲\"}'),(?1,0,1,'{\"标题\":\"乙\"}')",
            [&id_done],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO os_ordinary_job VALUES(?1,?2,'running','scrapy','',0,'stop','',20.0,'','saved-A')",
            rusqlite::params![id_stop, sample_spec("停止中任务")],
        )
        .unwrap();
        drop(conn);

        let spec = json!({"owners": ["saved-A", "saved-B"]});
        let overview = try_read(&store, "task-overview", "", Some(&spec))
            .unwrap()
            .unwrap();
        let owners = &overview["owners"];
        assert_eq!(owners[0]["latest"], "running");
        assert_eq!(owners[0]["last"], 20.0);
        assert_eq!(owners[0]["active"], 1);
        assert_eq!(owners[0]["captured"], 2);
        assert_eq!(owners[0]["recent"][0]["id"], id_done);
        assert_eq!(owners[0]["recent"][1]["id"], id_stop);
        assert_eq!(owners[1]["latest"], "");
        assert_eq!(owners[1]["last"], Value::Null);
        assert_eq!(owners[1]["recent"], json!([]));

        let st = try_read(&store, "status", &id_done, None).unwrap().unwrap();
        assert_eq!(st["rows"], 2);
        assert_eq!(st["pageTotal"], 1);
        assert_eq!(st["paginationEnd"], "last-page");
        assert_eq!(st["dedup"]["duplicates"], 2);
        assert_eq!(st["proof"]["engine"], "scrapy");

        // running + stop MUST return None to delegate to Python settle_stop OS lock check
        assert_eq!(try_read(&store, "status", &id_stop, None).unwrap(), None);

        let samp = try_read(&store, "sample", &id_done, None).unwrap().unwrap();
        assert_eq!(samp["columns"], json!(["标题"]));
        assert_eq!(samp["rows"].as_array().unwrap().len(), 2);

        let pg = try_read(
            &store,
            "page",
            &id_done,
            Some(&json!({"offset": 0, "limit": 1, "through": null})),
        )
        .unwrap()
        .unwrap();
        assert_eq!(pg["total"], 2);
        assert_eq!(pg["next"], 1);
        assert_eq!(pg["rows"], json!([{"标题": "甲"}]));

        assert_eq!(
            try_read(
                &store,
                "page",
                &id_done,
                Some(&json!({"offset": 2, "limit": 1, "through": 1}))
            )
            .unwrap_err(),
            "snapshot-range-invalid"
        );

        let hist = try_read(
            &store,
            "task-history",
            "",
            Some(&json!({"task": "saved-A", "through": null, "before": null})),
        )
        .unwrap()
        .unwrap();
        assert_eq!(hist["jobs"].as_array().unwrap().len(), 2);
        assert_eq!(hist["jobs"][0]["id"], id_stop);
        assert_eq!(hist["jobs"][1]["id"], id_done);
        assert_eq!(hist["before"], Value::Null);
    }

    #[test]
    fn enforces_page_byte_budget_and_rejects_foreign_db() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("ordinary-tasks-v1");
        let conn = init_db(&store, true);
        let id = "3".repeat(32);
        conn.execute(
            "INSERT INTO os_ordinary_job VALUES(?1,?2,'completed','scrapy','',1,'','done',1.0,'','t1')",
            rusqlite::params![id, sample_spec("大行任务")],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO os_ordinary_page VALUES(?1,0,'scrapy',2)",
            [&id],
        )
        .unwrap();
        let big = json!({"标题": "x".repeat(300_000)}).to_string();
        conn.execute(
            "INSERT INTO os_ordinary_row VALUES(?1,0,0,?2),(?1,0,1,?2)",
            rusqlite::params![id, big],
        )
        .unwrap();
        drop(conn);

        let pg = try_read(
            &store,
            "page",
            &id,
            Some(&json!({"offset": 0, "limit": 10, "through": null})),
        )
        .unwrap()
        .unwrap();
        assert_eq!(pg["rows"].as_array().unwrap().len(), 1);
        assert_eq!(pg["next"], 1);
        assert_eq!(pg["total"], 2);

        let foreign = tmp.path().join("foreign-tasks");
        fs::create_dir_all(&foreign).unwrap();
        let fc = Connection::open(foreign.join("local.sqlite")).unwrap();
        fc.execute_batch("CREATE TABLE unrelated(x INT);").unwrap();
        drop(fc);
        assert_eq!(
            try_read(&foreign, "list", "", None).unwrap_err(),
            "not-an-ordinary-task-database"
        );
    }

    #[test]
    fn task_history_paginates_more_than_20_rows() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("ordinary-tasks-v1");
        let conn = init_db(&store, true);
        let spec = sample_spec("分页历史");
        for i in 0..22u8 {
            let id = format!("{i:032x}");
            conn.execute(
                "INSERT INTO os_ordinary_job VALUES(?1,?2,'draft','','',0,'','',?3,'','t-page')",
                rusqlite::params![id, spec, i as f64],
            )
            .unwrap();
        }
        drop(conn);

        let p1 = try_read(
            &store,
            "task-history",
            "",
            Some(&json!({"task": "t-page", "through": null, "before": null})),
        )
        .unwrap()
        .unwrap();
        assert_eq!(p1["jobs"].as_array().unwrap().len(), 20);
        let before = p1["before"].as_i64().unwrap();
        let through = p1["through"].as_i64().unwrap();
        let p2 = try_read(
            &store,
            "task-history",
            "",
            Some(&json!({"task": "t-page", "through": through, "before": before})),
        )
        .unwrap()
        .unwrap();
        assert_eq!(p2["jobs"].as_array().unwrap().len(), 2);
        assert_eq!(p2["before"], Value::Null);
    }
}
