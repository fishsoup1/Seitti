//! Rust-native `rusqlite` deterministic dataset warehouse & TTL cache on `opensilk.sqlite`.
//! Replaces Python subprocess `SQLITE_WORKER_PY` in `src/sqlite_ingest.rs`.

use super::{now_epoch_secs_f64, now_iso_utc, open_db, schema, sha256_hex};
use crate::{Result, dsl_v2::validate_dsl_v2};
use rusqlite::{Connection, OptionalExtension, params, types::ValueRef};
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    path::Path,
    time::Instant,
};

const MAX_INGEST_BYTES: usize = 16 * 1024 * 1024;
const MAX_CELL_BYTES: usize = 65_536;

pub fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub fn valid_table_name(name: &str) -> bool {
    let t = name.trim();
    (2..=48).contains(&t.len())
        && !schema::is_system_table(t)
        && t.bytes().next().is_some_and(|b| b.is_ascii_lowercase())
        && t.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn valid_col_name(col: &str) -> bool {
    let t = col.trim();
    !t.is_empty()
        && t.chars().count() <= 64
        && !matches!(
            t,
            "_row_hash" | "_content_hash" | "_source_workflow" | "_source_url" | "_ingested_at"
        )
        && !t.chars().any(char::is_control)
}

fn cell_to_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => if *b { "True" } else { "False" }.to_owned(),
        Value::Number(n) => n.to_string(),
        _ => v.to_string(),
    }
}

fn sql_val_to_json(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => Value::String(format!("<{} bytes>", bytes.len())),
    }
}

fn row_to_object(row: &rusqlite::Row<'_>, col_names: &[String]) -> rusqlite::Result<Value> {
    let mut obj = Map::with_capacity(col_names.len());
    for (idx, cname) in col_names.iter().enumerate() {
        obj.insert(cname.clone(), sql_val_to_json(row.get_ref(idx)?));
    }
    Ok(Value::Object(obj))
}

fn list_user_tables(conn: &Connection) -> Result<Vec<String>> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .map_err(|e| e.to_string())?;
    let names = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(names
        .into_iter()
        .filter(|n| !schema::is_system_table(n))
        .collect())
}

fn table_columns(conn: &Connection, table: &str) -> Result<Vec<String>> {
    let sql = format!("PRAGMA table_info({})", quote_ident(table));
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let cols = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(cols)
}

fn validate_ingest_meta(table_name: &str, dsl: &Value, cols_len: usize, rows_len: usize) -> Result<(Value, String)> {
    let checked = validate_dsl_v2(dsl)?;
    let table = table_name.trim();
    if !valid_table_name(table) {
        return Err(
            "SQLite 表名需为 2–48 位小写字母、数字或下划线（以小写字母开头，且不能为保留表名）".into(),
        );
    }
    if cols_len == 0 || cols_len > 64 {
        return Err("入库列数需在 1–64 之间".into());
    }
    if rows_len == 0 || rows_len > 4000 {
        return Err("单次入库行数需在 1–4000 之间".into());
    }
    Ok((checked, table.to_owned()))
}

fn check_scalar_cell(cell: &Value) -> Result<()> {
    let ok = cell.is_null()
        || cell.is_boolean()
        || cell.is_number()
        || cell.as_str().is_some_and(|s| s.len() <= MAX_CELL_BYTES);
    if !ok {
        return Err("入库单元格仅支持标量且单格不超过 64 KiB".into());
    }
    Ok(())
}

pub fn ingest_object_rows_to_sqlite(
    db_path: &Path,
    table_name: &str,
    dsl: &Value,
    columns: &[String],
    rows: &[Value],
) -> Result<Value> {
    let (checked, table) = validate_ingest_meta(table_name, dsl, columns.len(), rows.len())?;
    let mut seen_cols = HashSet::with_capacity(columns.len());
    let mut clean_cols = Vec::with_capacity(columns.len());
    for raw in columns {
        let s = raw.trim();
        if !valid_col_name(s) || !seen_cols.insert(s.to_lowercase()) {
            return Err(format!("入库列名无效或重复：{s}"));
        }
        clean_cols.push(s.to_owned());
    }
    let mut total_bytes = 0usize;
    let mut string_rows: Vec<Vec<String>> = Vec::with_capacity(rows.len());
    for r in rows {
        let mut srow = Vec::with_capacity(clean_cols.len());
        for cname in &clean_cols {
            let s = match r.get(cname) {
                Some(cell) => {
                    check_scalar_cell(cell)?;
                    cell_to_string(cell)
                }
                None => String::new(),
            };
            total_bytes += s.len();
            if total_bytes > MAX_INGEST_BYTES {
                return Err("单次入库数据体积超过 16 MiB".into());
            }
            srow.push(s);
        }
        string_rows.push(srow);
    }
    ingest_string_rows(db_path, &table, &checked, clean_cols, string_rows)
}

pub fn ingest_to_sqlite(
    db_path: &Path,
    table_name: &str,
    dsl: &Value,
    payload: &Value,
) -> Result<Value> {
    let cols_val = payload
        .get("columns")
        .and_then(Value::as_array)
        .ok_or_else(|| "入库数据缺少 columns 数组".to_string())?;
    let rows_val = payload
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(|| "入库数据缺少 rows 数组".to_string())?;
    let (checked, table) = validate_ingest_meta(table_name, dsl, cols_val.len(), rows_val.len())?;

    let mut seen_cols = HashSet::with_capacity(cols_val.len());
    let mut columns = Vec::with_capacity(cols_val.len());
    for c in cols_val {
        let s = c.as_str().unwrap_or_default().trim();
        if !valid_col_name(s) || !seen_cols.insert(s.to_lowercase()) {
            return Err(format!("入库列名无效或重复：{s}"));
        }
        columns.push(s.to_owned());
    }

    let mut total_bytes = 0usize;
    let mut string_rows: Vec<Vec<String>> = Vec::with_capacity(rows_val.len());
    for r in rows_val {
        let arr = r
            .as_array()
            .ok_or_else(|| "入库每行必须是数组".to_string())?;
        if arr.len() != columns.len() {
            return Err("入库行列长度不一致".into());
        }
        let mut srow = Vec::with_capacity(arr.len());
        for cell in arr {
            check_scalar_cell(cell)?;
            let s = cell_to_string(cell);
            total_bytes += s.len();
            if total_bytes > MAX_INGEST_BYTES {
                return Err("单次入库数据体积超过 16 MiB".into());
            }
            srow.push(s);
        }
        string_rows.push(srow);
    }

    ingest_string_rows(db_path, &table, &checked, columns, string_rows)
}

fn ingest_string_rows(
    db_path: &Path,
    table: &str,
    checked: &Value,
    columns: Vec<String>,
    string_rows: Vec<Vec<String>>,
) -> Result<Value> {

    let workflow_name = checked
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("未命名流程");
    let source_url = checked
        .get("root")
        .and_then(|r| r.get("url"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let dedup_cols: Vec<String> = checked
        .get("settings")
        .and_then(|s| s.get("dedupFields"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let mut dedup_indices: Vec<usize> = dedup_cols
        .iter()
        .filter_map(|dc| columns.iter().position(|c| c == dc))
        .collect();
    if dedup_indices.is_empty() {
        dedup_indices = (0..columns.len()).collect();
    }

    let now_iso = now_iso_utc();
    let mut conn = open_db(db_path)?;
    // Reserve the writer before reading. A stale WAL snapshot cannot be
    // upgraded to a writer even with a busy timeout.
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;

    let q_tbl = quote_ident(table);
    let col_defs = columns
        .iter()
        .map(|c| format!("{} TEXT DEFAULT ''", quote_ident(c)))
        .collect::<Vec<_>>()
        .join(", ");
    tx.execute(
        &format!(
            "CREATE TABLE IF NOT EXISTS {q_tbl} (
                _row_hash TEXT PRIMARY KEY,
                _content_hash TEXT DEFAULT '',
                _source_workflow TEXT DEFAULT '',
                _source_url TEXT DEFAULT '',
                _ingested_at TEXT NOT NULL,
                {col_defs}
            )"
        ),
        [],
    )
    .map_err(|e| format!("创建数据表失败：{e}"))?;
    let idx_name = quote_ident(&format!("idx_{table}_ingested"));
    tx.execute(
        &format!("CREATE INDEX IF NOT EXISTS {idx_name} ON {q_tbl} (_ingested_at DESC)"),
        [],
    )
    .map_err(|e| format!("创建数据表索引失败：{e}"))?;

    let mut existing_cols: HashSet<String> = table_columns(&tx, table)?.into_iter().collect();
    for sys_col in ["_content_hash", "_source_workflow", "_source_url"] {
        if !existing_cols.contains(sys_col) {
            tx.execute(
                &format!("ALTER TABLE {q_tbl} ADD COLUMN {} TEXT DEFAULT ''", quote_ident(sys_col)),
                [],
            )
            .map_err(|e| e.to_string())?;
            existing_cols.insert(sys_col.to_owned());
        }
    }

    let mut added_cols = Vec::new();
    for c in &columns {
        if !existing_cols.contains(c) {
            tx.execute(
                &format!("ALTER TABLE {q_tbl} ADD COLUMN {} TEXT DEFAULT ''", quote_ident(c)),
                [],
            )
            .map_err(|e| e.to_string())?;
            existing_cols.insert(c.clone());
            added_cols.push(c.clone());
        }
    }

    // Constant-memory O(1) PK lookup per incoming row (scales cleanly to 100k+ streaming rows with zero OOM)
    let lookup_cols = std::iter::once("_content_hash".to_owned())
        .chain(columns.iter().cloned())
        .map(|c| quote_ident(&c))
        .collect::<Vec<_>>()
        .join(", ");
    let lookup_sql = format!("SELECT {lookup_cols} FROM {q_tbl} WHERE _row_hash = ?1 LIMIT 1");

    let mut insert_cols = vec![
        "_row_hash".to_owned(),
        "_content_hash".to_owned(),
        "_source_workflow".to_owned(),
        "_source_url".to_owned(),
        "_ingested_at".to_owned(),
    ];
    insert_cols.extend(columns.iter().cloned());
    let placeholders = vec!["?"; insert_cols.len()].join(", ");
    let col_sql = insert_cols
        .iter()
        .map(|c| quote_ident(c))
        .collect::<Vec<_>>()
        .join(", ");
    let upsert_sql = format!("INSERT OR REPLACE INTO {q_tbl} ({col_sql}) VALUES ({placeholders})");

    let full_row_key = dedup_indices.iter().copied().eq(0..columns.len());
    let mut seen_batch = HashSet::new();
    let mut new_count = 0usize;
    let mut changed_count = 0usize;
    let mut same_count = 0usize;
    let mut upserted_count = 0usize;
    let mut pending_events: Vec<(String, String, &'static str, String)> = Vec::new();

    {
        let mut lookup_stmt = tx.prepare(&lookup_sql).map_err(|e| e.to_string())?;
        let mut up_stmt = tx.prepare(&upsert_sql).map_err(|e| e.to_string())?;
        let mut key_vals: Vec<&str> = Vec::with_capacity(dedup_indices.len());
        for srow in &string_rows {
            key_vals.clear();
            key_vals.extend(dedup_indices.iter().map(|&i| srow[i].as_str()));
            let key_material = serde_json::to_string(&key_vals).map_err(|e| e.to_string())?;
            let rhash = sha256_hex(key_material.as_bytes());
            if !seen_batch.insert(rhash.clone()) {
                continue;
            }
            let content;
            let chash = if full_row_key {
                rhash.as_str()
            } else {
                let full_material = serde_json::to_string(srow).map_err(|e| e.to_string())?;
                content = sha256_hex(full_material.as_bytes());
                content.as_str()
            };

            let existing: Option<(String, Vec<String>)> = lookup_stmt
                .query_row(params![&rhash], |r| {
                    let old_ch: String = r.get::<_, Option<String>>(0)?.unwrap_or_default();
                    if old_ch == chash {
                        return Ok((old_ch, Vec::new()));
                    }
                    let mut vals = Vec::with_capacity(columns.len());
                    for i in 0..columns.len() {
                        vals.push(r.get::<_, Option<String>>(i + 1)?.unwrap_or_default());
                    }
                    Ok((old_ch, vals))
                })
                .optional()
                .map_err(|e| e.to_string())?;

            let mut skip_write = false;
            match existing {
                None => {
                    new_count += 1;
                    if pending_events.len() < 500 {
                        let key_summary: String = key_vals.join(" | ").chars().take(120).collect();
                        pending_events.push((rhash.clone(), key_summary, "new", "{}".to_owned()));
                    }
                }
                Some((old_ch, old_vals)) => {
                    if old_ch == chash || old_vals == *srow {
                        same_count += 1;
                        skip_write = true;
                    } else {
                        changed_count += 1;
                        if pending_events.len() < 500 {
                            let mut diffs = Map::new();
                            for ((cname, old_v), new_v) in columns.iter().zip(&old_vals).zip(srow) {
                                if old_v != new_v {
                                    diffs.insert(
                                        cname.clone(),
                                        json!({
                                            "before": old_v.chars().take(240).collect::<String>(),
                                            "after": new_v.chars().take(240).collect::<String>(),
                                        }),
                                    );
                                }
                            }
                            let key_summary = key_vals.join(" | ").chars().take(120).collect();
                            pending_events.push((
                                rhash.clone(),
                                key_summary,
                                "changed",
                                Value::Object(diffs).to_string(),
                            ));
                        }
                    }
                }
            }

            if !skip_write {
                let meta = [
                    rhash.as_str(),
                    chash,
                    workflow_name,
                    source_url,
                    now_iso.as_str(),
                ];
                up_stmt
                    .execute(rusqlite::params_from_iter(
                        meta.into_iter().chain(srow.iter().map(String::as_str)),
                    ))
                    .map_err(|e| format!("写入数据行失败：{e}"))?;
            }
            upserted_count += 1;
        }
    }

    let dedup_json = serde_json::to_string(&dedup_cols).map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO _ingest_runs (workflow_name, source_url, table_name, rows_received, rows_upserted, new_count, changed_count, same_count, dedup_fields, ingested_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            workflow_name,
            source_url,
            table,
            string_rows.len() as i64,
            upserted_count as i64,
            new_count as i64,
            changed_count as i64,
            same_count as i64,
            dedup_json,
            now_iso,
        ],
    )
    .map_err(|e| e.to_string())?;
    let run_id = tx.last_insert_rowid();

    if !pending_events.is_empty() {
        let mut ev_stmt = tx
            .prepare(
                "INSERT INTO _change_events (run_id, table_name, row_hash, key_summary, change_kind, diff_json, recorded_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )
            .map_err(|e| e.to_string())?;
        for (rh, ks, ck, dj) in &pending_events {
            ev_stmt
                .execute(params![run_id, table, rh, ks, ck, dj, now_iso])
                .map_err(|e| e.to_string())?;
        }
    }

    let total: i64 = tx
        .query_row(&format!("SELECT COUNT(*) FROM {q_tbl}"), [], |r| r.get(0))
        .map_err(|e| e.to_string())?;

    let cols_json = serde_json::to_string(&columns).map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO datasets (table_name, task_id, workflow_name, source_url, row_count, columns_json, dedup_fields_json, updated_at)
         VALUES (?1, '', ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(table_name) DO UPDATE SET
            workflow_name = excluded.workflow_name,
            source_url = excluded.source_url,
            row_count = excluded.row_count,
            columns_json = excluded.columns_json,
            dedup_fields_json = excluded.dedup_fields_json,
            updated_at = excluded.updated_at",
        params![table, workflow_name, source_url, total, cols_json, dedup_json, now_iso],
    )
    .map_err(|e| e.to_string())?;

    tx.commit().map_err(|e| e.to_string())?;

    Ok(json!({
        "ok": true,
        "dbPath": db_path.to_string_lossy(),
        "table": table,
        "rowsReceived": string_rows.len(),
        "rowsUpserted": upserted_count,
        "totalRowsInTable": total,
        "columns": columns,
        "addedColumns": added_cols,
        "changeTracking": {
            "new": new_count,
            "changed": changed_count,
            "same": same_count,
        },
    }))
}

fn fetch_ingest_runs(conn: &Connection, order_desc: bool, limit: usize) -> Result<Vec<Value>> {
    let sql = if order_desc {
        "SELECT run_id, workflow_name, source_url, table_name, rows_received, rows_upserted, new_count, changed_count, same_count, dedup_fields, ingested_at FROM _ingest_runs ORDER BY run_id DESC LIMIT ?1"
    } else {
        "SELECT run_id, workflow_name, source_url, table_name, rows_received, rows_upserted, new_count, changed_count, same_count, dedup_fields, ingested_at FROM _ingest_runs ORDER BY run_id ASC LIMIT ?1"
    };
    let cols: Vec<String> = [
        "run_id",
        "workflow_name",
        "source_url",
        "table_name",
        "rows_received",
        "rows_upserted",
        "new_count",
        "changed_count",
        "same_count",
        "dedup_fields",
        "ingested_at",
    ]
    .iter()
    .map(|s| (*s).to_owned())
    .collect();
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let out = stmt
        .query_map(params![limit as i64], |r| row_to_object(r, &cols))
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn fetch_change_events(conn: &Connection, limit: usize) -> Result<Vec<Value>> {
    let cols: Vec<String> = [
        "event_id",
        "run_id",
        "table_name",
        "row_hash",
        "key_summary",
        "change_kind",
        "diff_json",
        "recorded_at",
    ]
    .iter()
    .map(|s| (*s).to_owned())
    .collect();
    let mut stmt = conn
        .prepare("SELECT event_id, run_id, table_name, row_hash, key_summary, change_kind, diff_json, recorded_at FROM _change_events ORDER BY event_id DESC LIMIT ?1")
        .map_err(|e| e.to_string())?;
    let out = stmt
        .query_map(params![limit as i64], |r| row_to_object(r, &cols))
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(out)
}

pub fn inspect_sqlite_warehouse(db_path: &Path) -> Result<Value> {
    if !db_path.is_file() {
        return Err("数据库文件不存在".into());
    }
    let conn = open_db(db_path)?;
    let user_tables = list_user_tables(&conn)?;
    let runs = fetch_ingest_runs(&conn, false, 1000)?;
    let changes = fetch_change_events(&conn, 30)?;

    let mut summary = Map::new();
    for t in user_tables {
        let q_t = quote_ident(&t);
        let cnt: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {q_t}"), [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let cols = table_columns(&conn, &t)?;
        let mut stmt = conn
            .prepare(&format!("SELECT * FROM {q_t} LIMIT 3"))
            .map_err(|e| e.to_string())?;
        let sample = stmt
            .query_map([], |r| row_to_object(r, &cols))
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        summary.insert(t, json!({ "count": cnt, "sample": sample }));
    }

    Ok(json!({
        "ok": true,
        "dbPath": db_path.to_string_lossy(),
        "runs": runs,
        "recentChanges": changes,
        "tables": Value::Object(summary),
    }))
}

pub fn query_sqlite_datacenter(
    db_path: &Path,
    table: Option<&str>,
    query: Option<&str>,
    limit: usize,
) -> Result<Value> {
    query_sqlite_datacenter_paged(db_path, table, query, limit, 0)
}

pub fn query_sqlite_datacenter_paged(
    db_path: &Path,
    table: Option<&str>,
    query: Option<&str>,
    limit: usize,
    offset: usize,
) -> Result<Value> {
    query_sqlite_datacenter_filtered(db_path, table, query, None, limit, offset)
}

pub fn query_sqlite_datacenter_filtered(
    db_path: &Path,
    table: Option<&str>,
    query: Option<&str>,
    run_id: Option<i64>,
    limit: usize,
    offset: usize,
) -> Result<Value> {
    let t0 = Instant::now();
    if let Some(t) = table
        && !t.trim().is_empty()
        && !valid_table_name(t)
    {
        return Err("无效的数据中心表名".into());
    }
    if !db_path.is_file() {
        return Ok(json!({
            "ok": true,
            "tables": [],
            "tableCounts": {},
            "rows": [],
            "columns": [],
            "offset": offset,
            "limit": limit,
            "queryMs": 0,
            "recentChanges": [],
            "runs": [],
            "tableRuns": [],
        }));
    }
    let conn = open_db(db_path)?;
    let all_tables = list_user_tables(&conn)?;
    let mut table_counts = Map::new();
    for tname in &all_tables {
        let qt = quote_ident(tname);
        let cnt: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {qt}"), [], |r| r.get(0))
            .unwrap_or(0);
        table_counts.insert(tname.clone(), json!(cnt));
    }
    let target_table = table
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| all_tables.first().cloned().unwrap_or_default());
    let search_q = query.map(str::trim).unwrap_or("");
    let lim = limit.clamp(1, 200) as i64;
    let off = offset.min(10_000_000) as i64;

    let mut rows_out = Vec::new();
    let mut cols_out = Vec::new();
    let mut total_in_table = 0i64;
    let mut filtered_total = 0i64;
    let mut active_run_ingested_at: Option<String> = None;

    if !target_table.is_empty() && all_tables.contains(&target_table) {
        let q_t = quote_ident(&target_table);
        cols_out = table_columns(&conn, &target_table)?;
        total_in_table = table_counts
            .get(&target_table)
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if let Some(rid) = run_id.filter(|&v| v > 0) {
            active_run_ingested_at = conn
                .query_row(
                    "SELECT ingested_at FROM _ingest_runs WHERE run_id = ?1 AND table_name = ?2 LIMIT 1",
                    params![rid, &target_table],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
        }
        let user_cols: Vec<&String> = cols_out.iter().filter(|c| !c.starts_with('_')).collect();
        let mut conditions: Vec<String> = Vec::new();
        let like_arg = format!("%{search_q}%");
        if active_run_ingested_at.is_some() {
            conditions.push("_ingested_at = ?".to_owned());
        } else if run_id.is_some_and(|v| v > 0) {
            conditions.push("1 = 0".to_owned());
        }
        if !search_q.is_empty() && !user_cols.is_empty() {
            let search_clause = user_cols
                .iter()
                .map(|c| format!("{} LIKE ?", quote_ident(c)))
                .collect::<Vec<_>>()
                .join(" OR ");
            conditions.push(format!("({search_clause})"));
        }
        let where_sql = if conditions.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", conditions.join(" AND "))
        };
        let mut count_params: Vec<&dyn rusqlite::ToSql> = Vec::new();
        if let Some(ref ts) = active_run_ingested_at {
            count_params.push(ts);
        }
        if !search_q.is_empty() && !user_cols.is_empty() {
            for _ in &user_cols {
                count_params.push(&like_arg);
            }
        }
        filtered_total = if conditions.is_empty() {
            total_in_table
        } else {
            conn.query_row(
                &format!("SELECT COUNT(*) FROM {q_t}{where_sql}"),
                rusqlite::params_from_iter(count_params.iter().copied()),
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?
        };
        let sql = format!("SELECT * FROM {q_t}{where_sql} ORDER BY _ingested_at DESC LIMIT ? OFFSET ?");
        let mut row_params = count_params;
        row_params.push(&lim);
        row_params.push(&off);
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        rows_out = stmt
            .query_map(rusqlite::params_from_iter(row_params), |r| {
                row_to_object(r, &cols_out)
            })
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
    }

    let recent_changes = fetch_change_events(&conn, 40)?;
    let runs = fetch_ingest_runs(&conn, true, 60)?;
    let table_runs: Vec<Value> = if target_table.is_empty() {
        Vec::new()
    } else {
        runs.iter()
            .filter(|r| r.get("table_name").and_then(Value::as_str) == Some(target_table.as_str()))
            .cloned()
            .collect()
    };
    let has_more = (off + rows_out.len() as i64) < filtered_total;

    let mut response = json!({
        "ok": true,
        "tables": all_tables,
        "tableCounts": table_counts,
        "activeTable": target_table,
        "totalInTable": total_in_table,
        "filteredTotal": filtered_total,
        "offset": off,
        "limit": lim,
        "hasMore": has_more,
        "queryMs": t0.elapsed().as_millis() as u64,
        "columns": cols_out,
        "rows": null,
        "recentChanges": null,
        "runs": null,
        "tableRuns": null,
    });
    response["rows"] = Value::Array(rows_out);
    response["recentChanges"] = Value::Array(recent_changes);
    response["runs"] = Value::Array(runs);
    response["tableRuns"] = Value::Array(table_runs);
    Ok(response)
}

pub fn delete_sqlite_datacenter_rows(
    db_path: &Path,
    table_name: &str,
    row_hashes: &[String],
) -> Result<Value> {
    let table = table_name.trim();
    if !valid_table_name(table) {
        return Err("无效的数据表名".into());
    }
    if row_hashes.is_empty() || row_hashes.len() > 500 {
        return Err("每次可删除 1–500 条记录".into());
    }
    if !db_path.is_file() {
        return Err("源数据库不存在".into());
    }
    let mut conn = open_db(db_path)?;
    let all = list_user_tables(&conn)?;
    if !all.iter().any(|t| t == table) {
        return Err(format!("数据表不存在：{table}"));
    }
    let q_t = quote_ident(table);
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let mut deleted = 0usize;
    {
        let mut stmt = tx
            .prepare(&format!("DELETE FROM {q_t} WHERE _row_hash = ?1"))
            .map_err(|e| e.to_string())?;
        for h in row_hashes {
            let key = h.trim();
            if key.is_empty() {
                continue;
            }
            deleted += stmt.execute(params![key]).map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "deleted": deleted, "table": table }))
}

pub fn query_task_recent_runs(db_path: &Path, task_ids: &[String]) -> Result<Value> {
    let mut by_task = Map::new();
    if !db_path.is_file() || task_ids.is_empty() {
        return Ok(json!({ "ok": true, "byTask": by_task }));
    }
    let conn = open_db(db_path)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, status, item_count, started_at, duration_ms, warning_text
             FROM runs WHERE task_id = ?1 ORDER BY rowid DESC LIMIT 10",
        )
        .map_err(|e| e.to_string())?;
    for tid in task_ids.iter().take(100) {
        let id = tid.trim();
        if id.is_empty() {
            continue;
        }
        let mut rows: Vec<Value> = stmt
            .query_map(params![id], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "status": r.get::<_, String>(1)?,
                    "itemCount": r.get::<_, i64>(2)?,
                    "startedAt": r.get::<_, String>(3)?,
                    "durationMs": r.get::<_, i64>(4)?,
                    "warningText": r.get::<_, String>(5)?,
                }))
            })
            .map_err(|e| e.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        rows.reverse();
        by_task.insert(id.to_owned(), Value::Array(rows));
    }
    Ok(json!({ "ok": true, "byTask": by_task }))
}

/// Exports a single user dataset table cleanly into a standalone `.sqlite` file (`PRD.md` §4.4).
pub fn export_dataset_sqlite(
    source_db: &Path,
    table_name: &str,
    target_path: &Path,
) -> Result<Value> {
    let table = table_name.trim();
    if !valid_table_name(table) {
        return Err("无效的数据表名".into());
    }
    if !source_db.is_file() {
        return Err("源数据库不存在".into());
    }
    let src = open_db(source_db)?;
    let all = list_user_tables(&src)?;
    if !all.iter().any(|t| t == table) {
        return Err(format!("数据表不存在：{table}"));
    }
    let cols = table_columns(&src, table)?;
    let user_cols: Vec<String> = cols.into_iter().filter(|c| !c.starts_with('_')).collect();
    if user_cols.is_empty() {
        return Err("该数据表没有可导出的业务列".into());
    }
    if let Some(parent) = target_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if target_path.exists() {
        std::fs::remove_file(target_path).map_err(|e| e.to_string())?;
    }
    let mut dst = Connection::open(target_path).map_err(|e| e.to_string())?;
    let tx = dst.transaction().map_err(|e| e.to_string())?;
    let q_t = quote_ident(table);
    let col_defs = user_cols
        .iter()
        .map(|c| format!("{} TEXT DEFAULT ''", quote_ident(c)))
        .collect::<Vec<_>>()
        .join(", ");
    tx.execute(&format!("CREATE TABLE {q_t} ({col_defs})"), [])
        .map_err(|e| e.to_string())?;

    let col_list = user_cols
        .iter()
        .map(|c| quote_ident(c))
        .collect::<Vec<_>>()
        .join(", ");
    let placeholders = vec!["?"; user_cols.len()].join(", ");
    let ins_sql = format!("INSERT INTO {q_t} ({col_list}) VALUES ({placeholders})");
    let mut exported = 0usize;
    {
        let mut sel = src
            .prepare(&format!("SELECT {col_list} FROM {q_t}"))
            .map_err(|e| e.to_string())?;
        let mut ins = tx.prepare(&ins_sql).map_err(|e| e.to_string())?;
        let mut rows_q = sel.query([]).map_err(|e| e.to_string())?;
        while let Some(r) = rows_q.next().map_err(|e| e.to_string())? {
            let mut vals = Vec::with_capacity(user_cols.len());
            for i in 0..user_cols.len() {
                vals.push(r.get::<_, Option<String>>(i).unwrap_or(None).unwrap_or_default());
            }
            ins.execute(rusqlite::params_from_iter(vals.iter()))
                .map_err(|e| e.to_string())?;
            exported += 1;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(json!({
        "ok": true,
        "table": table,
        "rowsExported": exported,
        "columns": user_cols,
        "path": target_path.to_string_lossy(),
    }))
}

/// Compares two historical ingest runs on the same table (`PRD.md` §4.4).
pub fn compare_dataset_runs(
    db_path: &Path,
    table_name: &str,
    run_id_a: i64,
    run_id_b: i64,
) -> Result<Value> {
    let table = table_name.trim();
    if !valid_table_name(table) {
        return Err("无效的数据表名".into());
    }
    let conn = open_db(db_path)?;
    let load_run = |rid: i64| -> Result<Value> {
        conn.query_row(
            "SELECT run_id, workflow_name, table_name, rows_received, rows_upserted, new_count, changed_count, same_count, ingested_at
             FROM _ingest_runs WHERE run_id = ?1 AND table_name = ?2",
            params![rid, table],
            |r| {
                Ok(json!({
                    "runId": r.get::<_, i64>(0)?,
                    "workflowName": r.get::<_, String>(1)?,
                    "tableName": r.get::<_, String>(2)?,
                    "rowsReceived": r.get::<_, i64>(3)?,
                    "rowsUpserted": r.get::<_, i64>(4)?,
                    "newCount": r.get::<_, i64>(5)?,
                    "changedCount": r.get::<_, i64>(6)?,
                    "sameCount": r.get::<_, i64>(7)?,
                    "ingestedAt": r.get::<_, String>(8)?,
                }))
            },
        )
        .map_err(|_| format!("未找到表 {table} 的批次 #{rid}"))
    };
    let a = load_run(run_id_a)?;
    let b = load_run(run_id_b)?;
    let mut stmt = conn
        .prepare(
            "SELECT event_id, key_summary, change_kind, diff_json, recorded_at
             FROM _change_events WHERE run_id = ?1 AND table_name = ?2 ORDER BY event_id ASC LIMIT 50",
        )
        .map_err(|e| e.to_string())?;
    let events_b: Vec<Value> = stmt
        .query_map(params![run_id_b, table], |r| {
            Ok(json!({
                "eventId": r.get::<_, i64>(0)?,
                "keySummary": r.get::<_, String>(1)?,
                "changeKind": r.get::<_, String>(2)?,
                "diffJson": r.get::<_, String>(3)?,
                "recordedAt": r.get::<_, String>(4)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<_, _>>()
        .map_err(|e| e.to_string())?;
    let delta_rows = b["rowsReceived"].as_i64().unwrap_or(0) - a["rowsReceived"].as_i64().unwrap_or(0);
    Ok(json!({
        "ok": true,
        "table": table,
        "runA": a,
        "runB": b,
        "deltaRowsReceived": delta_rows,
        "runBChangeEvents": events_b,
    }))
}

pub fn sqlite_cache_put(
    db_path: &Path,
    namespace: &str,
    key: &str,
    value: &Value,
    ttl_sec: u64,
) -> Result<Value> {
    let ns = namespace.trim();
    let k = key.trim();
    if ns.is_empty() || k.is_empty() || k.len() > 256 {
        return Err("缓存 namespace 与 key 不能为空且长度需合法".into());
    }
    let ttl = ttl_sec.clamp(1, 30 * 86_400);
    let now_epoch = now_epoch_secs_f64();
    let now_iso = now_iso_utc();
    let val_json = serde_json::to_string(value).map_err(|e| e.to_string())?;
    let chash = sha256_hex(val_json.as_bytes());
    let conn = open_db(db_path)?;
    let _ = conn.execute(
        "DELETE FROM _ttl_cache WHERE expires_at <= ?1",
        params![now_epoch],
    );
    conn.execute(
        "INSERT OR REPLACE INTO _ttl_cache (namespace, cache_key, value_json, content_hash, expires_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![ns, k, val_json, chash, now_epoch + ttl as f64, now_iso],
    )
    .map_err(|e| format!("写入 TTL 缓存失败：{e}"))?;
    Ok(json!({ "ok": true, "contentHash": chash, "ttlSec": ttl }))
}

pub fn sqlite_cache_get(db_path: &Path, namespace: &str, key: &str) -> Result<Value> {
    let ns = namespace.trim();
    let k = key.trim();
    if ns.is_empty() || k.is_empty() {
        return Err("缓存 namespace 与 key 不能为空".into());
    }
    if !db_path.is_file() {
        return Ok(json!({ "hit": false }));
    }
    let now_epoch = now_epoch_secs_f64();
    let conn = open_db(db_path)?;
    let row: Option<(String, String, f64, String)> = conn
        .query_row(
            "SELECT value_json, content_hash, expires_at, updated_at FROM _ttl_cache WHERE namespace = ?1 AND cache_key = ?2",
            params![ns, k],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((val_json, chash, expires_at, updated_at)) = row else {
        return Ok(json!({ "hit": false }));
    };
    if expires_at <= now_epoch {
        return Ok(json!({ "hit": false }));
    }
    let parsed: Value = serde_json::from_str(&val_json).unwrap_or(Value::Null);
    Ok(json!({
        "hit": true,
        "value": parsed,
        "contentHash": chash,
        "remainingTtlSec": (expires_at - now_epoch) as i64,
        "updatedAt": updated_at,
    }))
}

#[cfg(test)]
#[test]
fn warehouse_batch_keys_and_capped_diffs() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("batch.sqlite");
    let ingest = |table: &str, settings: Value, value: &str| {
        ingest_string_rows(
            &db,
            table,
            &json!({"settings": settings}),
            vec!["sku".into(), "price".into()],
            (0..505).map(|i| vec![i.to_string(), value.to_owned()]).collect(),
        ).unwrap()
    };
    let by_sku = json!({"dedupFields": ["sku"]});
    ingest("items", by_sku.clone(), "1");
    let update = ingest("items", by_sku.clone(), "2");
    assert_eq!(update["changeTracking"]["changed"], 505);
    let replay = ingest("items", by_sku, "2");
    assert_eq!(replay["changeTracking"]["same"], 505);
    let count: i64 = open_db(&db).unwrap().query_row(
        "SELECT COUNT(*) FROM _change_events WHERE change_kind = 'changed'",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(count, 500);
    ingest("all_fields", json!({}), "1");
    let replay = ingest("all_fields", json!({}), "1");
    assert_eq!(replay["changeTracking"]["same"], 505);
    let changed = ingest("all_fields", json!({}), "2");
    assert_eq!(changed["changeTracking"]["new"], 505);
}
