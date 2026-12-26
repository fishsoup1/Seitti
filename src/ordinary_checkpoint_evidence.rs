//! Read-only, bounded checkpoint-ledger evidence for one ordinary task run.
//! Only metadata keys/counts are read inside a single READ-ONLY SQLite transaction:
//! no spec, reason, paths, URLs, row data, secrets, worker, migration or network.
//! A "consistent" result means only that this snapshot's local commit metadata agrees;
//! it is not an authorization, liveness, resume or task-success conclusion.

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    time::Duration,
};

const MAX_PAGES: i64 = 30;
const MAX_ROWS: i64 = 7500;
const MAX_PAGE_ROWS: i64 = 250;
const KNOWN_STATES: [&str; 7] = [
    "draft",
    "running",
    "paused",
    "completed",
    "blocked",
    "failed",
    "stopped",
];
const KNOWN_REQUESTS: [&str; 3] = ["", "pause", "stop"];

fn valid_run_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}

fn valid_owner(v: &str) -> bool {
    let b = v.as_bytes();
    !b.is_empty()
        && b.len() <= 96
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(*c, b'_' | b'-'))
}

fn parse_request<'a>(run_id: &'a str, spec: Option<&'a Value>) -> Result<&'a str, String> {
    if !valid_run_id(run_id) {
        return Err("invalid-task-id".into());
    }
    let obj = spec
        .and_then(Value::as_object)
        .filter(|o| o.len() == 1)
        .ok_or_else(|| "invalid-checkpoint-evidence".to_string())?;
    let owner = obj
        .get("owner")
        .and_then(Value::as_str)
        .filter(|s| valid_owner(s))
        .ok_or_else(|| "invalid-checkpoint-evidence".to_string())?;
    Ok(owner)
}

fn check_no_reparse_existing(path: &Path) -> Result<bool, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err("ordinary-private-store-unavailable".into()),
    };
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
    Ok(true)
}

fn result(
    run_id: &str,
    owner: &str,
    verification: &str,
    expected_committed: Option<i64>,
    verified_prefix: Option<i64>,
    observed_units: Option<i64>,
    observed_rows: Option<i64>,
    findings: Vec<String>,
) -> Value {
    json!({
        "scope": "ordinary_checkpoint",
        "version": 1,
        "runId": run_id,
        "owner": owner,
        "verification": verification,
        "expectedCommitted": expected_committed,
        "verifiedPrefix": verified_prefix,
        "observedUnits": observed_units,
        "observedRows": observed_rows,
        "findings": findings,
    })
}

fn unknown(run_id: &str, owner: &str, code: &str) -> Value {
    result(
        run_id,
        owner,
        "unknown",
        None,
        None,
        None,
        None,
        vec![code.to_string()],
    )
}

fn table_names(conn: &Connection) -> Result<HashSet<String>, ()> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .map_err(|_| ())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|_| ())?;
    rows.collect::<rusqlite::Result<HashSet<_>>>().map_err(|_| ())
}

fn column_names(conn: &Connection, table: &str) -> Result<HashSet<String>, ()> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|_| ())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|_| ())?;
    rows.collect::<rusqlite::Result<HashSet<_>>>().map_err(|_| ())
}

fn load_pages(conn: &Connection, job: &str) -> Result<Vec<(i64, i64)>, &'static str> {
    let mut stmt = conn
        .prepare("SELECT idx, row_count FROM os_ordinary_page WHERE job=?1 ORDER BY idx LIMIT 31")
        .map_err(|_| "read-unavailable")?;
    let rows = stmt
        .query_map([job], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))
        .map_err(|_| "read-unavailable")?;
    let pages = rows
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "read-unavailable")?;
    if pages.len() as i64 > MAX_PAGES {
        return Err("page-budget-exceeded");
    }
    Ok(pages)
}

struct RowGroup {
    idx: i64,
    count: i64,
    min_seq: i64,
    max_seq: i64,
    distinct_seq: i64,
}

fn load_row_groups(conn: &Connection, job: &str) -> Result<(i64, Vec<RowGroup>), &'static str> {
    // Bound the row-key scan at 7501 with the (job, idx, seq) index, then aggregate in SQLite.
    let mut stmt = conn
        .prepare(
            "WITH limited AS (SELECT idx, seq FROM os_ordinary_row WHERE job=?1 ORDER BY idx, seq LIMIT 7501)
             SELECT idx, COUNT(*), MIN(seq), MAX(seq), COUNT(DISTINCT seq)
             FROM limited GROUP BY idx ORDER BY idx",
        )
        .map_err(|_| "read-unavailable")?;
    let rows = stmt
        .query_map([job], |r| {
            Ok(RowGroup {
                idx: r.get::<_, i64>(0)?,
                count: r.get::<_, i64>(1)?,
                min_seq: r.get::<_, i64>(2)?,
                max_seq: r.get::<_, i64>(3)?,
                distinct_seq: r.get::<_, i64>(4)?,
            })
        })
        .map_err(|_| "read-unavailable")?;
    let groups = rows
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "read-unavailable")?;
    let observed_rows: i64 = groups.iter().map(|g| g.count).sum();
    if observed_rows > MAX_ROWS {
        return Err("row-budget-exceeded");
    }
    Ok((observed_rows, groups))
}

fn group_sequence_is_valid(group: Option<&RowGroup>) -> bool {
    match group {
        None => true,
        Some(g) => {
            g.count > 0
                && g.count == g.distinct_seq
                && g.min_seq == 0
                && g.max_seq == g.count - 1
        }
    }
}

pub fn checkpoint_evidence(
    store: &Path,
    run_id: &str,
    spec: Option<&Value>,
) -> Result<Value, String> {
    let owner = parse_request(run_id, spec)?;

    match check_no_reparse_existing(store)? {
        true => {}
        false => return Ok(unknown(run_id, owner, "store-unavailable")),
    }
    let db_path = store.join("local.sqlite");
    match db_path.try_exists() {
        Ok(true) => {}
        Ok(false) => return Ok(unknown(run_id, owner, "store-unavailable")),
        Err(_) => return Ok(unknown(run_id, owner, "read-unavailable")),
    }
    if !check_no_reparse_existing(&db_path)? {
        return Ok(unknown(run_id, owner, "store-unavailable"));
    }

    let conn = match Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(conn) => conn,
        Err(_) => return Ok(unknown(run_id, owner, "read-unavailable")),
    };
    let _ = conn.busy_timeout(Duration::from_secs(4));
    let tx = match conn.unchecked_transaction() {
        Ok(tx) => tx,
        Err(_) => return Ok(unknown(run_id, owner, "read-unavailable")),
    };

    let Ok(tables) = table_names(&tx) else {
        return Ok(unknown(run_id, owner, "read-unavailable"));
    };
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
        return Ok(unknown(run_id, owner, "unknown-schema"));
    }

    let (Ok(job_cols), Ok(page_cols), Ok(row_cols)) = (
        column_names(&tx, "os_ordinary_job"),
        column_names(&tx, "os_ordinary_page"),
        column_names(&tx, "os_ordinary_row"),
    ) else {
        return Ok(unknown(run_id, owner, "read-unavailable"));
    };
    const JOB_REQUIRED: [&str; 4] = ["id", "next", "state", "request"];
    const PAGE_REQUIRED: [&str; 3] = ["job", "idx", "row_count"];
    const ROW_REQUIRED: [&str; 3] = ["job", "idx", "seq"];
    if !JOB_REQUIRED.iter().all(|c| job_cols.contains(*c))
        || !PAGE_REQUIRED.iter().all(|c| page_cols.contains(*c))
        || !ROW_REQUIRED.iter().all(|c| row_cols.contains(*c))
    {
        return Ok(unknown(run_id, owner, "unknown-schema"));
    }

    // Old schemas without an owner column never probe whether the run id exists:
    // every valid input gets the same unknown owner-unavailable result (never 0).
    if !job_cols.contains("source_task_id") {
        return Ok(unknown(run_id, owner, "owner-unavailable"));
    }

    // Single exact, case-sensitive binding query. Only a matched run's
    // next/state/request are read; absent, empty/NULL/malformed or foreign-owner
    // rows all fail in SQL and share the same rejection without touching their metadata.
    let binding = tx
        .query_row(
            "SELECT next, state, request FROM os_ordinary_job WHERE id = ?1 COLLATE BINARY AND source_task_id = ?2 COLLATE BINARY",
            [run_id, owner],
            |r| {
                Ok((
                    r.get::<_, Option<i64>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional();
    let (next, state, request) = match binding {
        Ok(Some(v)) => v,
        Ok(None) => return Err("no-such-task".into()),
        Err(_) => return Ok(unknown(run_id, owner, "read-unavailable")),
    };
    let Some(next) = next else {
        return Ok(unknown(run_id, owner, "read-unavailable"));
    };
    let Some(state) = state else {
        return Ok(unknown(run_id, owner, "unknown-state"));
    };
    let Some(request) = request else {
        return Ok(unknown(run_id, owner, "unknown-request"));
    };
    if !KNOWN_STATES.contains(&state.as_str()) {
        return Ok(unknown(run_id, owner, "unknown-state"));
    }
    if !KNOWN_REQUESTS.contains(&request.as_str()) {
        return Ok(unknown(run_id, owner, "unknown-request"));
    }

    let pages = match load_pages(&tx, run_id) {
        Ok(v) => v,
        Err(code) => return Ok(unknown(run_id, owner, code)),
    };
    let (observed_rows, groups) = match load_row_groups(&tx, run_id) {
        Ok(v) => v,
        Err(code) => return Ok(unknown(run_id, owner, code)),
    };

    let observed_units = pages.len() as i64;
    let mut findings: Vec<String> = Vec::new();
    let next_in_range = (0..=MAX_PAGES).contains(&next);
    if !next_in_range {
        findings.push("next-out-of-range".into());
    }

    let mut page_entries: HashMap<i64, Vec<i64>> = HashMap::new();
    for (idx, row_count) in &pages {
        page_entries.entry(*idx).or_default().push(*row_count);
    }
    let mut row_groups: HashMap<i64, &RowGroup> = HashMap::with_capacity(groups.len());
    for group in &groups {
        row_groups.insert(group.idx, group);
    }
    if row_groups.keys().any(|idx| !page_entries.contains_key(idx)) {
        findings.push("orphan-rows".into());
    }

    for (idx, declared_values) in &page_entries {
        if *idx < 0 {
            findings.push("negative-page-index".into());
        } else if next_in_range && *idx >= next {
            findings.push("extra-page".into());
        }
        if declared_values.len() != 1 {
            findings.push("duplicate-page".into());
            continue;
        }
        let declared = declared_values[0];
        if !(0..=MAX_PAGE_ROWS).contains(&declared) {
            findings.push("row-count-out-of-range".into());
        }
        let group = row_groups.get(idx).copied();
        let actual_count = group.map(|g| g.count).unwrap_or(0);
        if declared != actual_count {
            findings.push("row-count-mismatch".into());
        }
        if !group_sequence_is_valid(group) {
            findings.push("row-sequence-invalid".into());
        }
    }
    if next_in_range {
        for idx in 0..next {
            if !page_entries.contains_key(&idx) {
                findings.push("missing-page".into());
                break;
            }
        }
    }

    // An out-of-range next is never used to derive an available prefix or extra pages.
    // The ledger is still inconsistent, while observed counts stay truthful.
    let verified_prefix = if next_in_range {
        let mut prefix: i64 = 0;
        while prefix < next {
            let idx = prefix;
            let Some(declared_values) = page_entries.get(&idx) else {
                break;
            };
            if declared_values.len() != 1 {
                break;
            }
            let declared = declared_values[0];
            if !(0..=MAX_PAGE_ROWS).contains(&declared) {
                break;
            }
            let group = row_groups.get(&idx).copied();
            let actual_count = group.map(|g| g.count).unwrap_or(0);
            if declared != actual_count || !group_sequence_is_valid(group) {
                break;
            }
            prefix += 1;
        }
        Some(prefix)
    } else {
        None
    };

    let consistent = findings.is_empty()
        && next_in_range
        && verified_prefix == Some(next)
        && observed_units == next;
    if !consistent && findings.is_empty() {
        findings.push("ledger-inconsistent".into());
    }
    findings.sort();
    findings.dedup();
    let verification = if consistent {
        "consistent"
    } else {
        "inconsistent"
    };
    let expected_committed = if next_in_range { Some(next) } else { None };
    Ok(result(
        run_id,
        owner,
        verification,
        expected_committed,
        verified_prefix,
        Some(observed_units),
        Some(observed_rows),
        findings,
    ))
}