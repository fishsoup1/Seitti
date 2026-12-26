//! SQLite run ledger and unit state machine for Phase 1 local HTTP collection.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Serialize;
use serde_json::{json, Value};

use crate::errors::Phase1Error;
use crate::models::{validate_site_key, Plan};
use crate::policy::PolicyDecision;

const SCHEMA_SQL: &str = include_str!("../../contracts/schema.sql");

#[derive(Clone, Debug)]
pub struct NewRow {
    pub page_order: i64,
    pub row_index: Option<i64>,
    pub business_key: Option<String>,
    pub external_id: Option<String>,
    pub name: Option<String>,
    pub payload: Value,
}

#[derive(Clone, Debug)]
pub(crate) struct NormalizedRow {
    pub(crate) page_order: i64,
    pub(crate) row_index: i64,
    pub(crate) business_key: Option<String>,
    pub(crate) external_id: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) payload_json: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct Claimed {
    pub run_id: String,
    pub item_id: String,
    pub input_index: i64,
    pub attempt_id: String,
    pub attempt_no: i64,
    pub site_key: String,
    pub url: String,
    pub policy: PolicyDecision,
}

#[derive(Clone, Debug)]
pub enum ClaimOutcome {
    Claimed(Claimed),
    Wait {
        reason: &'static str,
        retry_after_ms: Option<i64>,
    },
    Stop {
        reason: String,
    },
}

#[derive(Clone, Debug, Serialize)]
pub struct CommitResult {
    pub accepted: bool,
    pub ack: bool,
    pub reason: String,
    pub attempt_id: String,
    pub committed_rows: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct RunSummary {
    pub run_id: String,
    pub flow_version: String,
    pub plan_hash: String,
    pub requested_concurrency: u32,
    pub status: String,
    pub pause_requested: bool,
    pub cancel_requested: bool,
    pub acceleration_enabled: bool,
    pub acceleration_ever_enabled: bool,
    pub last_error: Option<String>,
    pub pending: i64,
    pub leased: i64,
    pub committed: i64,
    pub failed: i64,
    pub needs_human: i64,
    pub raw_result_count: i64,
    pub output_count: i64,
    pub active_leases: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct OutputRow {
    pub run_id: String,
    pub item_id: String,
    pub attempt_id: String,
    pub input_index: i64,
    pub page_order: i64,
    pub row_index: i64,
    pub business_key: Option<String>,
    pub external_id: Option<String>,
    pub name: Option<String>,
    pub payload_json: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct FailureRow {
    pub run_id: String,
    pub item_id: String,
    pub attempt_id: String,
    pub input_index: i64,
    pub kind: String,
    pub http_status: Option<i64>,
    pub code: String,
    pub message: String,
    pub body_preview: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct SiteBlock {
    pub site_key: String,
    pub run_id: String,
    pub item_id: String,
    pub attempt_id: String,
    pub reason: String,
    pub http_status: Option<i64>,
    pub created_at_ms: i64,
    pub resolved_at_ms: Option<i64>,
    pub resolved_note: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct EventRecord {
    pub event_id: i64,
    pub ts_ms: i64,
    pub kind: String,
    pub item_id: Option<String>,
    pub attempt_id: Option<String>,
    pub payload_json: String,
}

pub(crate) struct RunRow {
    pub(crate) run_id: String,
    pub(crate) flow_version: String,
    pub(crate) plan_hash: String,
    pub(crate) plan_json: String,
    pub(crate) requested_concurrency: u32,
    pub(crate) status: String,
    pub(crate) pause_requested: bool,
    pub(crate) cancel_requested: bool,
    pub(crate) acceleration_enabled: bool,
    pub(crate) acceleration_ever_enabled: bool,
}

pub(crate) struct PendingItem {
    pub(crate) item_id: String,
    pub(crate) input_index: i64,
    pub(crate) url: String,
    pub(crate) site_key: String,
}

pub(crate) struct AttemptContext {
    pub(crate) run_id: String,
    pub(crate) item_id: String,
    pub(crate) attempt_state: String,
    pub(crate) item_state: String,
    pub(crate) current_attempt_id: Option<String>,
    pub(crate) input_index: i64,
    pub(crate) site_key: String,
}

pub(crate) fn event(
    conn: &Connection,
    run_id: &str,
    kind: &str,
    ts_ms: i64,
    item_id: Option<&str>,
    attempt_id: Option<&str>,
    payload: &Value,
) -> Result<(), Phase1Error> {
    let payload_json = serde_json::to_string(payload)
        .map_err(|err| Phase1Error::Invalid(format!("cannot encode event payload: {err}")))?;
    conn.execute(
        "INSERT INTO phase1_run_events
           (run_id, ts_ms, kind, item_id, attempt_id, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![run_id, ts_ms, kind, item_id, attempt_id, payload_json],
    )?;
    Ok(())
}

pub(crate) fn truncated_preview(text: &str) -> String {
    text.chars().take(8192).collect()
}

pub(crate) fn require_run(conn: &Connection, run_id: &str) -> Result<RunRow, Phase1Error> {
    conn.query_row(
        "SELECT run_id, flow_version, plan_hash, plan_json, requested_concurrency, status,
                pause_requested, cancel_requested, acceleration_enabled,
                acceleration_ever_enabled
         FROM phase1_runs WHERE run_id = ?1",
        params![run_id],
        |row| {
            Ok(RunRow {
                run_id: row.get(0)?,
                flow_version: row.get(1)?,
                plan_hash: row.get(2)?,
                plan_json: row.get(3)?,
                requested_concurrency: row.get(4)?,
                status: row.get(5)?,
                pause_requested: row.get(6)?,
                cancel_requested: row.get(7)?,
                acceleration_enabled: row.get(8)?,
                acceleration_ever_enabled: row.get(9)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| Phase1Error::NotFound(format!("unknown run_id: {run_id}")))
}

pub(crate) fn item_counts(conn: &Connection, run_id: &str) -> Result<BTreeMap<String, i64>, Phase1Error> {
    let mut counts = BTreeMap::from([
        ("pending".to_owned(), 0),
        ("leased".to_owned(), 0),
        ("committed".to_owned(), 0),
        ("failed".to_owned(), 0),
        ("needs_human".to_owned(), 0),
    ]);
    let mut stmt = conn.prepare(
        "SELECT state, COUNT(*) FROM phase1_items WHERE run_id = ?1 GROUP BY state",
    )?;
    let rows = stmt.query_map(params![run_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    for row in rows {
        let (state, count) = row?;
        counts.insert(state, count);
    }
    Ok(counts)
}

pub(crate) fn unresolved_blocks(conn: &Connection) -> Result<BTreeSet<String>, Phase1Error> {
    let mut stmt =
        conn.prepare("SELECT site_key FROM phase1_site_blocks WHERE resolved_at_ms IS NULL")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut result = BTreeSet::new();
    for row in rows {
        result.insert(row?);
    }
    Ok(result)
}

pub(crate) fn pending_sites(conn: &Connection, run_id: &str) -> Result<BTreeSet<String>, Phase1Error> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT site_key FROM phase1_items WHERE run_id = ?1 AND state = 'pending'",
    )?;
    let rows = stmt.query_map(params![run_id], |row| row.get::<_, String>(0))?;
    let mut result = BTreeSet::new();
    for row in rows {
        result.insert(row?);
    }
    Ok(result)
}

fn recover_leased(conn: &Connection, run_id: &str, now_ms: i64) -> Result<i64, Phase1Error> {
    let rows: Vec<(String, String, i64)> = {
        let mut stmt = conn.prepare(
            "SELECT attempt_id, item_id, attempt_no FROM phase1_attempts
             WHERE run_id = ?1 AND state = 'leased' ORDER BY item_id, attempt_no",
        )?;
        let mapped = stmt.query_map(params![run_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };
    let count = rows.len() as i64;
    for (attempt_id, item_id, attempt_no) in rows {
        conn.execute(
            "UPDATE phase1_attempts
             SET state = 'abandoned', completed_at_ms = ?1,
                 error_code = 'recovered_uncommitted',
                 error_message = 'recovered before commit after worker restart'
             WHERE attempt_id = ?2 AND state = 'leased'",
            params![now_ms, attempt_id],
        )?;
        conn.execute(
            "DELETE FROM phase1_site_leases WHERE attempt_id = ?1",
            params![attempt_id],
        )?;
        conn.execute(
            "UPDATE phase1_items
             SET state = 'pending', current_attempt_id = NULL, updated_at_ms = ?1
             WHERE run_id = ?2 AND item_id = ?3 AND state = 'leased'
               AND current_attempt_id = ?4",
            params![now_ms, run_id, item_id, attempt_id],
        )?;
        event(
            conn,
            run_id,
            "recovered_uncommitted",
            now_ms,
            Some(&item_id),
            Some(&attempt_id),
            &json!({"attempt_no": attempt_no}),
        )?;
    }
    Ok(count)
}

pub(crate) fn load_attempt(conn: &Connection, attempt_id: &str) -> Result<Option<AttemptContext>, Phase1Error> {
    conn.query_row(
        "SELECT a.run_id, a.item_id, a.state, i.state, i.current_attempt_id,
                i.input_index, i.site_key
         FROM phase1_attempts AS a
         JOIN phase1_items AS i ON i.run_id = a.run_id AND i.item_id = a.item_id
         WHERE a.attempt_id = ?1",
        params![attempt_id],
        |row| {
            Ok(AttemptContext {
                run_id: row.get(0)?,
                item_id: row.get(1)?,
                attempt_state: row.get(2)?,
                item_state: row.get(3)?,
                current_attempt_id: row.get(4)?,
                input_index: row.get(5)?,
                site_key: row.get(6)?,
            })
        },
    )
    .optional()
    .map_err(Phase1Error::from)
}

pub(crate) fn rejection_reason(attempt: Option<&AttemptContext>, attempt_id: &str) -> Option<String> {
    match attempt {
        None => Some("unknown_attempt".to_owned()),
        Some(ctx) if ctx.attempt_state != "leased" => Some(format!(
            "late_attempt:attempt_state={}",
            ctx.attempt_state
        )),
        Some(ctx)
            if ctx.item_state != "leased"
                || ctx.current_attempt_id.as_deref() != Some(attempt_id) =>
        {
            Some(format!("late_attempt:item_state={}", ctx.item_state))
        }
        Some(_) => None,
    }
}

pub(crate) fn normalize_rows(rows: &[NewRow]) -> Result<Vec<NormalizedRow>, Phase1Error> {
    let mut normalized = Vec::with_capacity(rows.len());
    let mut seen = BTreeSet::new();
    for (index, raw) in rows.iter().enumerate() {
        if raw.page_order < 0 {
            return Err(Phase1Error::Invalid(format!(
                "rows[{index}].page_order must be a non-negative integer"
            )));
        }
        let row_index = raw.row_index.unwrap_or(index as i64);
        if row_index < 0 {
            return Err(Phase1Error::Invalid(format!(
                "rows[{index}].row_index must be a non-negative integer"
            )));
        }
        if !seen.insert((raw.page_order, row_index)) {
            return Err(Phase1Error::Invalid(
                "duplicate (page_order, row_index) in result rows".into(),
            ));
        }
        if matches!(&raw.business_key, Some(key) if key.is_empty()) {
            return Err(Phase1Error::Invalid(
                "business_key must be null or a non-empty string".into(),
            ));
        }
        if !matches!(raw.payload, Value::Object(_) | Value::Array(_)) {
            return Err(Phase1Error::Invalid(format!(
                "rows[{index}].payload must be a JSON object/array"
            )));
        }
        let payload_json = serde_json::to_string(&raw.payload)
            .map_err(|err| Phase1Error::Invalid(format!("cannot encode payload: {err}")))?;
        normalized.push(NormalizedRow {
            page_order: raw.page_order,
            row_index,
            business_key: raw.business_key.clone(),
            external_id: raw.external_id.clone(),
            name: raw.name.clone(),
            payload_json,
        });
    }
    Ok(normalized)
}

pub struct Ledger {
    pub(crate) conn: Connection,
}

impl Ledger {
    pub fn open(path: &std::path::Path) -> Result<Self, Phase1Error> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|err| Phase1Error::Invalid(format!("cannot create ledger dir: {err}")))?;
        }
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_millis(30_000))?;
        conn.execute_batch(
            "PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
        )?;
        conn.execute_batch(SCHEMA_SQL)?;
        Ok(Self { conn })
    }

    pub(crate) fn with_tx<T>(
        &mut self,
        operation: impl FnOnce(&Transaction<'_>) -> Result<T, Phase1Error>,
    ) -> Result<T, Phase1Error> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = operation(&tx)?;
        tx.commit()?;
        Ok(value)
    }

    pub fn create_run(&mut self, plan: &Plan, now_ms: i64) -> Result<bool, Phase1Error> {
        self.with_tx(|tx| {
            let existing: Option<(String, String)> = tx
                .query_row(
                    "SELECT flow_version, plan_hash FROM phase1_runs WHERE run_id = ?1",
                    params![plan.run_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            if let Some((flow_version, plan_hash)) = existing {
                if flow_version != plan.flow_version || plan_hash != plan.plan_hash {
                    return Err(Phase1Error::InvalidState(format!(
                        "run {} is frozen to flow={flow_version} hash={plan_hash}",
                        plan.run_id
                    )));
                }
                return Ok(false);
            }
            let accel = i64::from(plan.acceleration_eligible);
            tx.execute(
                "INSERT INTO phase1_runs
                   (run_id, flow_version, plan_hash, plan_json, requested_concurrency,
                    status, pause_requested, cancel_requested, acceleration_enabled,
                    acceleration_ever_enabled, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'ready', 0, 0, ?6, ?6, ?7, ?7)",
                params![
                    plan.run_id,
                    plan.flow_version,
                    plan.plan_hash,
                    plan.canonical_json,
                    plan.requested_concurrency,
                    accel,
                    now_ms
                ],
            )?;
            for item in &plan.items {
                tx.execute(
                    "INSERT INTO phase1_items
                       (run_id, input_index, item_id, url, site_key, state, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6)",
                    params![
                        plan.run_id,
                        item.input_index as i64,
                        item.item_id,
                        item.url,
                        item.site_key,
                        now_ms
                    ],
                )?;
            }
            event(
                tx,
                &plan.run_id,
                "run_created",
                now_ms,
                None,
                None,
                &json!({
                    "flow_version": plan.flow_version,
                    "plan_hash": plan.plan_hash,
                    "input_count": plan.items.len(),
                    "requested_concurrency": plan.requested_concurrency,
                    "acceleration_eligible": plan.acceleration_eligible,
                }),
            )?;
            Ok(true)
        })
    }

    pub fn prepare_run(&mut self, run_id: &str, now_ms: i64) -> Result<String, Phase1Error> {
        self.with_tx(|tx| {
            let run = require_run(tx, run_id)?;
            if matches!(
                run.status.as_str(),
                "paused"
                    | "cancelled"
                    | "completed"
                    | "completed_with_failures"
                    | "blocked_needs_human"
            ) {
                return Ok(run.status);
            }
            let recovered = recover_leased(tx, run_id, now_ms)?;
            tx.execute(
                "UPDATE phase1_runs
                 SET status = 'running', last_error = NULL, finalized_at_ms = NULL,
                     updated_at_ms = ?1
                 WHERE run_id = ?2",
                params![now_ms, run_id],
            )?;
            event(
                tx,
                run_id,
                "run_started",
                now_ms,
                None,
                None,
                &json!({"recovered_uncommitted": recovered}),
            )?;
            Ok("running".to_owned())
        })
    }

    pub fn pause_run(&mut self, run_id: &str, now_ms: i64) -> Result<bool, Phase1Error> {
        self.with_tx(|tx| {
            let run = require_run(tx, run_id)?;
            if run.status == "paused" {
                return Ok(false);
            }
            if !matches!(run.status.as_str(), "ready" | "running") || run.cancel_requested {
                return Err(Phase1Error::InvalidState(format!(
                    "cannot pause run in status {}",
                    run.status
                )));
            }
            tx.execute(
                "UPDATE phase1_runs
                 SET pause_requested = 1, status = 'paused', updated_at_ms = ?1
                 WHERE run_id = ?2",
                params![now_ms, run_id],
            )?;
            event(tx, run_id, "pause_requested", now_ms, None, None, &json!({}))?;
            Ok(true)
        })
    }

    pub fn resume_run(&mut self, run_id: &str, now_ms: i64) -> Result<bool, Phase1Error> {
        self.with_tx(|tx| {
            let run = require_run(tx, run_id)?;
            if run.status == "cancelled" || run.cancel_requested {
                return Err(Phase1Error::InvalidState(
                    "cancelled run cannot be resumed".into(),
                ));
            }
            if run.status != "paused" {
                return Err(Phase1Error::InvalidState(format!(
                    "run is not paused (status={})",
                    run.status
                )));
            }
            tx.execute(
                "UPDATE phase1_runs
                 SET pause_requested = 0, status = 'ready', updated_at_ms = ?1
                 WHERE run_id = ?2",
                params![now_ms, run_id],
            )?;
            event(tx, run_id, "resumed", now_ms, None, None, &json!({}))?;
            Ok(true)
        })
    }

    pub fn cancel_run(&mut self, run_id: &str, now_ms: i64) -> Result<bool, Phase1Error> {
        self.with_tx(|tx| {
            let run = require_run(tx, run_id)?;
            if run.status == "cancelled" {
                return Ok(false);
            }
            if matches!(
                run.status.as_str(),
                "completed" | "completed_with_failures"
            ) {
                return Err(Phase1Error::InvalidState(format!(
                    "cannot cancel completed run (status={})",
                    run.status
                )));
            }
            tx.execute(
                "UPDATE phase1_runs
                 SET cancel_requested = 1, pause_requested = 0, status = 'cancelled',
                     updated_at_ms = ?1
                 WHERE run_id = ?2",
                params![now_ms, run_id],
            )?;
            event(tx, run_id, "stop_task", now_ms, None, None, &json!({}))?;
            Ok(true)
        })
    }

    pub fn stop_acceleration(&mut self, run_id: &str, now_ms: i64) -> Result<bool, Phase1Error> {
        self.with_tx(|tx| {
            let run = require_run(tx, run_id)?;
            if !run.acceleration_enabled {
                return Ok(false);
            }
            tx.execute(
                "UPDATE phase1_runs
                 SET acceleration_enabled = 0, updated_at_ms = ?1
                 WHERE run_id = ?2",
                params![now_ms, run_id],
            )?;
            event(
                tx,
                run_id,
                "acceleration_stopped",
                now_ms,
                None,
                None,
                &json!({"status_unchanged": run.status}),
            )?;
            Ok(true)
        })
    }

    pub fn set_cross_task_quota(
        &mut self,
        site_key: &str,
        max_in_flight: u32,
        min_interval_ms: i64,
        now_ms: i64,
    ) -> Result<(), Phase1Error> {
        let site_key = validate_site_key(site_key)?;
        if !(1..=16).contains(&max_in_flight) {
            return Err(Phase1Error::Policy(
                "cross_task_quota.max_in_flight must be between 1 and 16".into(),
            ));
        }
        self.with_tx(|tx| {
            tx.execute(
                "INSERT INTO phase1_site_quotas
                   (site_key, max_in_flight, min_interval_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(site_key) DO UPDATE SET
                   max_in_flight = excluded.max_in_flight,
                   min_interval_ms = excluded.min_interval_ms,
                   updated_at_ms = excluded.updated_at_ms",
                params![site_key, max_in_flight, min_interval_ms, now_ms],
            )?;
            Ok(())
        })
    }

    pub fn resolve_site_block(
        &mut self,
        site_key: &str,
        note: &str,
        now_ms: i64,
    ) -> Result<bool, Phase1Error> {
        self.with_tx(|tx| {
            let changed = tx.execute(
                "UPDATE phase1_site_blocks
                 SET resolved_at_ms = ?1, resolved_note = ?2
                 WHERE site_key = ?3 AND resolved_at_ms IS NULL",
                params![now_ms, note, site_key],
            )?;
            Ok(changed > 0)
        })
    }

    pub fn reopen_blocked_run(&mut self, run_id: &str, now_ms: i64) -> Result<bool, Phase1Error> {
        self.with_tx(|tx| {
            let run = require_run(tx, run_id)?;
            if run.status != "blocked_needs_human" {
                return Err(Phase1Error::InvalidState(format!(
                    "run is not blocked_needs_human (status={})",
                    run.status
                )));
            }
            let pending = pending_sites(tx, run_id)?;
            let unresolved = unresolved_blocks(tx)?;
            if pending.iter().any(|site| unresolved.contains(site)) {
                return Err(Phase1Error::InvalidState(
                    "site block is still unresolved".into(),
                ));
            }
            tx.execute(
                "UPDATE phase1_runs
                 SET status = 'ready', pause_requested = 0, updated_at_ms = ?1
                 WHERE run_id = ?2",
                params![now_ms, run_id],
            )?;
            event(
                tx,
                run_id,
                "reopened_after_human",
                now_ms,
                None,
                None,
                &json!({}),
            )?;
            Ok(true)
        })
    }

    pub fn finalize_run(
        &mut self,
        run_id: &str,
        disk_error: Option<&str>,
        now_ms: i64,
    ) -> Result<String, Phase1Error> {
        self.with_tx(|tx| {
            let run = require_run(tx, run_id)?;
            if let Some(error_text) = disk_error.filter(|text| !text.is_empty()) {
                tx.execute(
                    "UPDATE phase1_runs
                     SET status = 'disk_error', last_error = ?1, finalized_at_ms = NULL,
                         updated_at_ms = ?2
                     WHERE run_id = ?3",
                    params![error_text, now_ms, run_id],
                )?;
                event(
                    tx,
                    run_id,
                    "disk_error",
                    now_ms,
                    None,
                    None,
                    &json!({"error": error_text.chars().take(1024).collect::<String>()}),
                )?;
                return Ok("disk_error".to_owned());
            }
            let counts = item_counts(tx, run_id)?;
            let pending_count = counts["pending"];
            let leased_count = counts["leased"];
            let new_status = if run.cancel_requested || run.status == "cancelled" {
                "cancelled"
            } else if run.pause_requested || run.status == "paused" {
                "paused"
            } else if pending_count == 0 && leased_count == 0 {
                if counts["needs_human"] > 0 {
                    "blocked_needs_human"
                } else if counts["failed"] > 0 {
                    "completed_with_failures"
                } else {
                    "completed"
                }
            } else if pending_count > 0 {
                let pending = pending_sites(tx, run_id)?;
                let unresolved = unresolved_blocks(tx)?;
                if pending.iter().all(|site| unresolved.contains(site)) {
                    "blocked_needs_human"
                } else {
                    "ready"
                }
            } else {
                "running"
            };
            let terminal = matches!(
                new_status,
                "completed" | "completed_with_failures" | "blocked_needs_human" | "cancelled"
            );
            tx.execute(
                "UPDATE phase1_runs
                 SET status = ?1, updated_at_ms = ?2, finalized_at_ms = ?3
                 WHERE run_id = ?4",
                params![
                    new_status,
                    now_ms,
                    terminal.then_some(now_ms),
                    run_id
                ],
            )?;
            event(
                tx,
                run_id,
                "run_finalized",
                now_ms,
                None,
                None,
                &json!({"status": new_status, "counts": counts}),
            )?;
            Ok(new_status.to_owned())
        })
    }
}