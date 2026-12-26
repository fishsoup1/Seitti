//! Privacy-bounded, read-only 7-day UTC aggregates for the ordinary local task store.
//! Never exposes task identifiers, specs, URLs, row contents, or non-whitelisted reason text.
use rusqlite::{Connection, ErrorCode, OpenFlags};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const DAY_SECONDS: i64 = 86_400;
const WINDOW_DAYS: i64 = 7;
const BUSY_TIMEOUT: Duration = Duration::from_millis(400);

const REQUIRED_TABLES: [&str; 4] = [
    "os_ordinary_version",
    "os_ordinary_job",
    "os_ordinary_page",
    "os_ordinary_row",
];
const ALLOWED_TABLES: [&str; 6] = [
    "os_ordinary_version",
    "os_ordinary_job",
    "os_ordinary_page",
    "os_ordinary_row",
    "os_ordinary_alert",
    "os_ordinary_key",
];

/// Verified runtime reason codes from `ordinary_task_core.py` and its ordinary adapters.
/// Any other stored reason (including empty, free-form, or legacy text) collapses to "other".
const VERIFIED_REASONS: [&str; 89] = [
    "already-running",
    "append-markup-limit",
    "append-markup-not-supported",
    "append-response-not-supported",
    "append-row-conflict",
    "append-row-id-required",
    "append-row-limit",
    "append-target-mismatch",
    "append-time-limit",
    "append-view-not-granted",
    "authentication",
    "detail-field-not-single-plain-text",
    "detail-field-size-limit",
    "detail-link-not-granted",
    "detail-not-static",
    "disallowed-by-publisher",
    "export-cell-limit",
    "export-directory-unavailable",
    "export-file-conflict",
    "export-not-ready",
    "export-row-shape",
    "export-size-limit",
    "export-sqlite-column-conflict",
    "export-xlsx-unavailable",
    "export-xml-invalid-text",
    "field-cleaner-output-limit",
    "field-missing-or-ambiguous",
    "field-value-too-long",
    "incomplete-detail",
    "inspect-browser-unavailable",
    "inspect-render-mismatch",
    "inspect-revision-changed",
    "inspect-selection-unavailable",
    "inspect-unsupported-structure",
    "interactive-page",
    "invalid-append-plan",
    "invalid-body-length",
    "invalid-page-plan",
    "invalid-public-json",
    "invalid-publisher-grant",
    "invalid-static-detail",
    "json-array-or-size",
    "json-duplicate-key",
    "json-field-not-scalar",
    "json-field-size",
    "json-item-not-object",
    "json-missing-key",
    "json-object-too-wide",
    "json-schema-not-granted",
    "missing-date-reference",
    "missing-or-excessive-length",
    "next-link-not-granted",
    "no-rows-or-row-limit",
    "not-an-ordinary-task-database",
    "ordinary-adapter-failed",
    "ordinary-state-unconfirmed",
    "ordinary-transport-failed",
    "out-of-order-page",
    "page-fields-not-granted",
    "pagination-cycle",
    "permission",
    "publisher-data-limit",
    "publisher-data-not-confirmed",
    "publisher-grant-mismatch",
    "publisher-no-retry",
    "publisher-retry-consumed",
    "publisher-rules-unavailable",
    "rate-limit",
    "redirect",
    "request-timeout",
    "scrapy-did-not-finish",
    "task-data-limit",
    "unapproved-next",
    "unexpected-http-status",
    "unexpected-navigation",
    "unsupported-comparison-cleaner",
    "unsupported-value",
    "view-ambiguous-row",
    "view-ambiguous-table",
    "view-field-not-single",
    "view-not-granted",
    "view-not-static",
    "view-size-limit",
    "viewport-container-missing-or-ambiguous",
    "viewport-container-unavailable",
    "viewport-no-visible-rows",
    "viewport-outer-changed",
    "viewport-rows-outside-container",
    "viewport-timeout",
];

#[derive(Clone, Copy, Default)]
struct Counts {
    jobs: i64,
    rows: i64,
    completed: i64,
    failed: i64,
    blocked: i64,
    stopped: i64,
    running: i64,
    paused: i64,
    other_state: i64,
}

impl Counts {
    fn add(&mut self, state: &str, jobs: i64, rows: i64) {
        self.jobs += jobs;
        self.rows += rows;
        match state {
            "completed" => self.completed += jobs,
            "failed" => self.failed += jobs,
            "blocked" => self.blocked += jobs,
            "stopped" => self.stopped += jobs,
            "running" => self.running += jobs,
            "paused" => self.paused += jobs,
            _ => self.other_state += jobs,
        }
    }

    fn to_json(&self) -> Value {
        json!({
            "jobs": self.jobs,
            "rows": self.rows,
            "completed": self.completed,
            "failed": self.failed,
            "blocked": self.blocked,
            "stopped": self.stopped,
            "running": self.running,
            "paused": self.paused,
            "otherState": self.other_state
        })
    }
}

fn valid_store(store: &Path) -> bool {
    store.is_absolute() && store.file_name().and_then(|x| x.to_str()) == Some("ordinary-tasks-v1")
}

fn check_plain(path: &Path) -> Result<(), String> {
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

fn map_db_error(error: rusqlite::Error) -> String {
    match &error {
        rusqlite::Error::SqliteFailure(err, _) => match err.code {
            ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked => {
                "ordinary-monitor-database-busy".into()
            }
            ErrorCode::NotADatabase | ErrorCode::DatabaseCorrupt => {
                "ordinary-monitor-database-corrupt".into()
            }
            _ => "ordinary-monitor-database-unavailable".into(),
        },
        _ => "ordinary-monitor-database-unavailable".into(),
    }
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { y + 1 } else { y }, month, day)
}

fn utc_day_string(day_index: i64) -> String {
    let (year, month, day) = civil_from_days(day_index);
    format!("{year:04}-{month:02}-{day:02}")
}

fn empty_summary(status: &str, first_day: i64, today: i64) -> Value {
    let zero = Counts::default();
    let days: Vec<Value> = (0..WINDOW_DAYS)
        .map(|offset| {
            let mut day = zero.to_json();
            day["day"] = json!(utc_day_string(first_day + offset));
            day
        })
        .collect();
    let mut totals = zero.to_json();
    totals["successRatePct"] = Value::Null;
    json!({
        "ok": true,
        "scope": "ordinary_local",
        "status": status,
        "window": {
            "days": WINDOW_DAYS,
            "timezone": "UTC",
            "from": utc_day_string(first_day),
            "to": utc_day_string(today)
        },
        "totals": totals,
        "days": days,
        "reasons": []
    })
}

fn now_epoch_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

/// Entry point used by the ordinary read fast path. The snapshot clock is the host's current UTC time.
pub fn summary(store: &Path) -> Result<Value, String> {
    summary_at(store, now_epoch_seconds())
}

/// Fixed-clock entry point so window boundaries and bucketing can be verified deterministically.
pub fn summary_at(store: &Path, now_secs: i64) -> Result<Value, String> {
    if !valid_store(store) {
        return Err("invalid-ordinary-store".into());
    }
    let today = now_secs.div_euclid(DAY_SECONDS);
    let first_day = today - (WINDOW_DAYS - 1);
    let window_start = first_day * DAY_SECONDS;

    let store_meta = match fs::symlink_metadata(store) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(empty_summary("no_database", first_day, today));
        }
        Err(_) => return Err("ordinary-private-store-unavailable".into()),
    };
    if store_meta.file_type().is_symlink() {
        return Err("ordinary-private-store-unavailable".into());
    }
    check_plain(store)?;

    let db_path = store.join("local.sqlite");
    let exists = db_path
        .try_exists()
        .map_err(|_| "ordinary-private-store-unavailable".to_string())?;
    if !exists {
        return Ok(empty_summary("no_database", first_day, today));
    }
    check_plain(&db_path)?;

    let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(map_db_error)?;
    conn.busy_timeout(BUSY_TIMEOUT).map_err(map_db_error)?;
    // One deferred read transaction gives every query below the same committed snapshot.
    let tx = conn.unchecked_transaction().map_err(map_db_error)?;

    let tables: HashSet<String> = {
        let mut stmt = tx
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .map_err(map_db_error)?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(map_db_error)?;
        rows.collect::<rusqlite::Result<HashSet<_>>>()
            .map_err(map_db_error)?
    };
    if !REQUIRED_TABLES.iter().all(|table| tables.contains(*table)) {
        return Err("ordinary-monitor-schema-missing".into());
    }
    if !tables
        .iter()
        .all(|table| ALLOWED_TABLES.contains(&table.as_str()))
    {
        return Err("not-an-ordinary-task-database".into());
    }

    let job_columns: HashSet<String> = {
        let mut stmt = tx
            .prepare("PRAGMA table_info(os_ordinary_job)")
            .map_err(map_db_error)?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(map_db_error)?;
        rows.collect::<rusqlite::Result<HashSet<_>>>()
            .map_err(map_db_error)?
    };
    if ["id", "state", "reason", "updated"]
        .iter()
        .any(|column| !job_columns.contains(*column))
    {
        return Err("ordinary-monitor-schema-missing".into());
    }
    let row_columns: HashSet<String> = {
        let mut stmt = tx
            .prepare("PRAGMA table_info(os_ordinary_row)")
            .map_err(map_db_error)?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(map_db_error)?;
        rows.collect::<rusqlite::Result<HashSet<_>>>()
            .map_err(map_db_error)?
    };
    if !row_columns.contains("job") {
        return Err("ordinary-monitor-schema-missing".into());
    }

    let mut buckets = [Counts::default(); WINDOW_DAYS as usize];
    let mut totals = Counts::default();
    {
        let mut stmt = tx
            .prepare(
                "SELECT CAST(j.updated / 86400 AS INTEGER) - ?3 AS bucket, j.state, COUNT(*),
                        COALESCE(SUM((SELECT COUNT(*) FROM os_ordinary_row r WHERE r.job = j.id)), 0)
                 FROM os_ordinary_job j
                 WHERE j.state IS NOT NULL AND j.state <> 'draft'
                   AND j.updated >= ?1 AND j.updated <= ?2
                 GROUP BY bucket, j.state",
            )
            .map_err(map_db_error)?;
        let rows = stmt
            .query_map(
                rusqlite::params![window_start as f64, now_secs as f64, first_day],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                },
            )
            .map_err(map_db_error)?;
        for item in rows {
            let (bucket, state, jobs, row_count) = item.map_err(map_db_error)?;
            if !(0..WINDOW_DAYS).contains(&bucket) {
                return Err("ordinary-monitor-database-unavailable".into());
            }
            buckets[bucket as usize].add(&state, jobs, row_count);
            totals.add(&state, jobs, row_count);
        }
    }

    let mut reason_counts: BTreeMap<String, i64> = BTreeMap::new();
    {
        let mut stmt = tx
            .prepare(
                "SELECT COALESCE(j.reason, ''), COUNT(*)
                 FROM os_ordinary_job j
                 WHERE j.state IN ('failed', 'blocked')
                   AND j.updated >= ?1 AND j.updated <= ?2
                 GROUP BY COALESCE(j.reason, '')",
            )
            .map_err(map_db_error)?;
        let rows = stmt
            .query_map(
                rusqlite::params![window_start as f64, now_secs as f64],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )
            .map_err(map_db_error)?;
        for item in rows {
            let (raw_reason, count) = item.map_err(map_db_error)?;
            let code = if VERIFIED_REASONS.contains(&raw_reason.as_str()) {
                raw_reason
            } else {
                "other".to_owned()
            };
            *reason_counts.entry(code).or_insert(0) += count;
        }
    }
    let mut reasons: Vec<(String, i64)> = reason_counts.into_iter().collect();
    reasons.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let reasons: Vec<Value> = reasons
        .into_iter()
        .map(|(code, count)| json!({"code": code, "count": count}))
        .collect();

    let days: Vec<Value> = buckets
        .iter()
        .enumerate()
        .map(|(index, counts)| {
            let mut day = counts.to_json();
            day["day"] = json!(utc_day_string(first_day + index as i64));
            day
        })
        .collect();

    let denominator = totals.completed + totals.failed + totals.blocked;
    let success_rate = if denominator > 0 {
        json!(((totals.completed as f64) * 1000.0 / denominator as f64).round() / 10.0)
    } else {
        Value::Null
    };
    let mut totals_json = totals.to_json();
    totals_json["successRatePct"] = success_rate;
    let status = if totals.jobs > 0 { "ok" } else { "empty" };
    Ok(json!({
        "ok": true,
        "scope": "ordinary_local",
        "status": status,
        "window": {
            "days": WINDOW_DAYS,
            "timezone": "UTC",
            "from": utc_day_string(first_day),
            "to": utc_day_string(today)
        },
        "totals": totals_json,
        "days": days,
        "reasons": reasons
    }))
}
