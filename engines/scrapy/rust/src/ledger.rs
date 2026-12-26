use std::collections::HashSet;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Serialize;
use serde_json::{json, Value};

use crate::contract::{
    canonical_json, classify_access_control, is_sha256_hex, is_valid_run_id, sha256_hex,
    validate_site_key, ADAPTER_VERSION, CONTRACT_VERSION, MAX_BODY_PREVIEW_CHARS, MAX_INTERVAL_MS,
    MAX_ROWS_PER_ITEM, PROTOCOL_VERSION, SCHEMA_VERSION,
};
use crate::errors::{err, AppError, AppResult};
use crate::model::{
    validate_and_normalize_plan, FrozenPlan, NormalizedStaticAcceleration, WorkItem, WorkPolicy,
};
use crate::policy::{
    resolve_policy, AccelerationPolicy, CrossTaskQuota, PolicyInput, SiteAuthorization,
};
use crate::process::pid_is_alive;
use crate::protocol::{CommitMessage, CommitRow, WorkerStats};

const DEFAULT_STALE_WORKER_MS: i64 = 15_000;

#[derive(Debug, Clone, Serialize)]
pub struct CreateResult {
    pub adapter_version: u32,
    pub protocol_version: u32,
    pub contract_version: String,
    pub schema_version: i64,
    pub created: bool,
    pub run_id: String,
    pub plan_hash: String,
    pub plan_schema: String,
    pub flow_version: String,
    pub input_count: usize,
    pub requested_concurrency: u32,
    pub static_acceleration: Option<NormalizedStaticAcceleration>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthorizationResult {
    pub site_key: String,
    pub max_in_flight: u32,
    pub min_interval_ms: u64,
    pub explicit_authorized: bool,
    pub owned_local_demo: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct CrossQuotaResult {
    pub site_key: String,
    pub max_in_flight: u32,
    pub min_interval_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AccelerationView {
    pub present: bool,
    pub enabled: bool,
    pub source: Option<String>,
    pub max_in_flight: Option<u32>,
    pub min_interval_ms: Option<u64>,
    pub disabled_at_ms: Option<i64>,
    pub disabled_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkerView {
    pub active_worker_id: Option<String>,
    pub pid: Option<u32>,
    pub epoch: u32,
    pub started_at_ms: Option<i64>,
    pub heartbeat_at_ms: Option<i64>,
    pub last_worker_seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CheckpointView {
    pub checkpoint_seq: u64,
    pub cursor_input_index: u32,
    pub worker_epoch: u32,
    pub last_worker_id: Option<String>,
    pub last_worker_seq: Option<i64>,
    pub dispatch_count: u64,
    pub recovery_count: u64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CountsView {
    pub total: u64,
    pub pending: u64,
    pub leased: u64,
    pub committed: u64,
    pub failed: u64,
    pub needs_human: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct BlockView {
    pub site_key: String,
    pub reason: String,
    pub http_status: Option<u32>,
    pub created_at_ms: i64,
    pub resolved: bool,
    pub resolved_at_ms: Option<i64>,
    pub resolved_note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StatusResult {
    pub adapter_version: u32,
    pub protocol_version: u32,
    pub contract_version: String,
    pub schema_version: i64,
    pub run_id: String,
    pub flow_version: String,
    pub plan_hash: String,
    pub status: String,
    pub requested_concurrency: u32,
    pub pause_requested: bool,
    pub cancel_requested: bool,
    pub acceleration: AccelerationView,
    pub worker: WorkerView,
    pub checkpoint: CheckpointView,
    pub counts: CountsView,
    pub raw_result_count: u64,
    pub output_row_count: u64,
    pub site_blocks: Vec<BlockView>,
    pub last_error: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub finalized_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OutputRow {
    pub item_id: String,
    pub input_index: u32,
    pub page_order: u32,
    pub row_index: u32,
    pub business_key: Option<String>,
    pub external_id: Option<String>,
    pub name: Option<String>,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct OutputResult {
    pub adapter_version: u32,
    pub protocol_version: u32,
    pub contract_version: String,
    pub run_id: String,
    pub plan_hash: String,
    pub status: String,
    pub raw_result_count: u64,
    pub row_count: usize,
    pub rows: Vec<OutputRow>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StartConfig {
    pub run_id: String,
    pub plan_hash: String,
    pub flow_version: String,
    pub requested_concurrency: u32,
    pub worker_id: String,
    pub worker_epoch: u32,
}

#[derive(Debug, Clone)]
pub enum ReserveOutcome {
    Start(StartConfig),
    NotStarted { reason: String, status: String },
}

#[derive(Debug, Clone, Serialize)]
pub struct PauseResult {
    pub action: &'static str,
    pub run_id: String,
    pub changed: bool,
    pub status: String,
    pub pause_requested: bool,
    pub cancel_requested: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResumeResult {
    pub action: &'static str,
    pub run_id: String,
    pub changed: bool,
    pub status: String,
    pub pause_requested: bool,
    pub cancel_requested: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct StopResult {
    pub action: &'static str,
    pub run_id: String,
    pub changed: bool,
    pub status: String,
    pub pause_requested: bool,
    pub cancel_requested: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct StopAccelerationResult {
    pub action: &'static str,
    pub run_id: String,
    pub changed: bool,
    pub status: String,
    pub pause_requested: bool,
    pub cancel_requested: bool,
    pub acceleration: AccelerationView,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResolveBlockResult {
    pub site_key: String,
    pub changed: bool,
    pub resolved: bool,
    pub resolved_at_ms: i64,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecoveryResult {
    pub changed: bool,
    pub recovered_items: u32,
    pub status: String,
    pub checkpoint_seq: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FinishResult {
    pub status: String,
    pub finalized: bool,
    pub checkpoint_seq: u64,
    pub counts: CountsView,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommitReply {
    pub accepted: bool,
    pub ack: bool,
    pub reason: String,
    pub state: Option<String>,
    pub result_count: u32,
    pub checkpoint_seq: Option<u64>,
    pub stop_site: bool,
}

impl CommitReply {
    fn rejected(reason: impl Into<String>) -> Self {
        Self {
            accepted: false,
            ack: false,
            reason: reason.into(),
            state: None,
            result_count: 0,
            checkpoint_seq: None,
            stop_site: false,
        }
    }
}

#[derive(Debug, Clone)]
pub enum ClaimOutcome {
    Work(WorkItem),
    Wait { reason: String, wait_ms: u64 },
    Stop { reason: String },
}

#[derive(Debug, Clone)]
struct PendingItem {
    item_id: String,
    input_index: u32,
    url: String,
    site_key: String,
}

#[derive(Debug, Clone)]
struct NormalizedRow {
    page_order: u32,
    row_index: u32,
    business_key: Option<String>,
    external_id: Option<String>,
    name: Option<String>,
    payload_json: String,
}

fn tx_immediate(conn: &mut Connection) -> AppResult<Transaction<'_>> {
    conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(AppError::from)
}

fn intersect_preview(text: &str) -> String {
    text.chars().take(MAX_BODY_PREVIEW_CHARS).collect()
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

pub fn truncate_for_error(text: &str) -> String {
    truncate_chars(text, 512)
}

fn checkpoint_cursor(tx: &Transaction<'_>, run_id: &str) -> AppResult<u32> {
    let cursor: u32 = tx.query_row(
        "SELECT COALESCE(MIN(input_index), (SELECT COUNT(*) FROM phase2_items WHERE run_id = ?1))
         FROM phase2_items WHERE run_id = ?1 AND state = 'pending'",
        params![run_id],
        |row| row.get(0),
    )?;
    Ok(cursor)
}

fn bump_checkpoint(
    tx: &Transaction<'_>,
    run_id: &str,
    worker_id: &str,
    worker_seq: u64,
    dispatch_delta: u64,
    recovery_delta: u64,
    now: i64,
) -> AppResult<(u64, u32)> {
    let cursor = checkpoint_cursor(tx, run_id)?;
    tx.execute(
        "UPDATE phase2_checkpoints
         SET cursor_input_index = ?2,
             checkpoint_seq = checkpoint_seq + 1,
             last_worker_id = ?3,
             last_worker_seq = ?4,
             dispatch_count = dispatch_count + ?5,
             recovery_count = recovery_count + ?6,
             updated_at_ms = ?7
         WHERE run_id = ?1",
        params![
            run_id,
            cursor,
            worker_id,
            worker_seq as i64,
            dispatch_delta as i64,
            recovery_delta as i64,
            now
        ],
    )?;
    let seq: i64 = tx.query_row(
        "SELECT checkpoint_seq FROM phase2_checkpoints WHERE run_id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    Ok((seq as u64, cursor))
}

fn item_counts(conn: &Connection, run_id: &str) -> AppResult<CountsView> {
    let mut counts = CountsView {
        total: 0,
        pending: 0,
        leased: 0,
        committed: 0,
        failed: 0,
        needs_human: 0,
    };
    let mut stmt = conn.prepare(
        "SELECT state, COUNT(*) FROM phase2_items WHERE run_id = ?1 GROUP BY state",
    )?;
    let rows = stmt.query_map(params![run_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64))
    })?;
    for row in rows {
        let (state, count) = row?;
        counts.total += count;
        match state.as_str() {
            "pending" => counts.pending = count,
            "leased" => counts.leased = count,
            "committed" => counts.committed = count,
            "failed" => counts.failed = count,
            "needs_human" => counts.needs_human = count,
            _ => {}
        }
    }
    Ok(counts)
}

fn row_to_acceleration(conn: &Connection, run_id: &str) -> AppResult<AccelerationView> {
    let row = conn
        .query_row(
            "SELECT enabled, source, max_in_flight, min_interval_ms, disabled_at_ms, disabled_reason
             FROM phase2_run_acceleration WHERE run_id = ?1",
            params![run_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)? != 0,
                    row.get::<_, String>(1)?,
                    row.get::<_, u32>(2)?,
                    row.get::<_, u64>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .optional()?;
    Ok(match row {
        None => AccelerationView {
            present: false,
            enabled: false,
            source: None,
            max_in_flight: None,
            min_interval_ms: None,
            disabled_at_ms: None,
            disabled_reason: None,
        },
        Some((enabled, source, max_in_flight, min_interval_ms, disabled_at_ms, disabled_reason)) => {
            AccelerationView {
                present: true,
                enabled,
                source: Some(source),
                max_in_flight: Some(max_in_flight),
                min_interval_ms: Some(min_interval_ms),
                disabled_at_ms,
                disabled_reason,
            }
        }
    })
}

fn load_site_authorization(
    conn: &Connection,
    site_key: &str,
) -> AppResult<Option<SiteAuthorization>> {
    let row = conn
        .query_row(
            "SELECT max_in_flight, min_interval_ms, explicit_authorized, owned_local_demo
             FROM phase2_site_authorizations WHERE site_key = ?1",
            params![site_key],
            |row| {
                Ok(SiteAuthorization {
                    site_key: site_key.to_string(),
                    max_in_flight: row.get(0)?,
                    min_interval_ms: row.get(1)?,
                    explicit_authorized: row.get::<_, i64>(2)? != 0,
                    owned_local_demo: row.get::<_, i64>(3)? != 0,
                })
            },
        )
        .optional()?;
    Ok(row)
}

fn load_cross_task_quota(conn: &Connection, site_key: &str) -> AppResult<Option<CrossTaskQuota>> {
    conn.query_row(
        "SELECT max_in_flight, min_interval_ms FROM phase2_site_quotas WHERE site_key = ?1",
        params![site_key],
        |row| {
            Ok(CrossTaskQuota {
                max_in_flight: row.get(0)?,
                min_interval_ms: row.get(1)?,
            })
        },
    )
    .optional()
    .map_err(AppError::from)
}

fn load_acceleration_policy(
    conn: &Connection,
    run_id: &str,
) -> AppResult<Option<AccelerationPolicy>> {
    conn.query_row(
        "SELECT source, enabled, max_in_flight, min_interval_ms
         FROM phase2_run_acceleration WHERE run_id = ?1",
        params![run_id],
        |row| {
            Ok(AccelerationPolicy {
                source: row.get(0)?,
                enabled: row.get::<_, i64>(1)? != 0,
                max_in_flight: row.get(2)?,
                min_interval_ms: row.get(3)?,
            })
        },
    )
    .optional()
    .map_err(AppError::from)
}

fn event(
    tx: &Transaction<'_>,
    run_id: &str,
    now: i64,
    kind: &str,
    item_id: Option<&str>,
    attempt_id: Option<&str>,
    seq: Option<u64>,
    payload: &Value,
) -> AppResult<()> {
    tx.execute(
        "INSERT INTO phase2_run_events(run_id, ts_ms, kind, item_id, attempt_id, seq, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            run_id,
            now,
            kind,
            item_id,
            attempt_id,
            seq.map(|value| value as i64),
            canonical_json(payload)?
        ],
    )?;
    Ok(())
}

pub fn create_run(
    conn: &mut Connection,
    plan_bytes: &[u8],
    requested_run_id: Option<&str>,
    now: i64,
) -> AppResult<CreateResult> {
    let FrozenPlan {
        plan,
        canonical_json,
        plan_hash,
    } = validate_and_normalize_plan(plan_bytes)?;
    let run_id = match requested_run_id {
        Some(value) => {
            if !is_valid_run_id(value) {
                return err("invalid_run_id", "run_id is invalid or too long");
            }
            value.to_string()
        }
        None => format!("run-{}-{}", &plan_hash[..8], now),
    };
    let tx = tx_immediate(conn)?;
    let exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_some() {
        return err("run_exists", "run_id already exists; plans are immutable");
    }

    if plan
        .static_acceleration
        .as_ref()
        .is_some_and(|accel| accel.enabled)
    {
        let mut checked_sites = HashSet::new();
        for item in &plan.items {
            if !checked_sites.insert(item.site_key.as_str()) {
                continue;
            }
            let Some(auth) = load_site_authorization(&tx, &item.site_key)? else {
                return err(
                    "acceleration_not_authorized",
                    format!(
                        "static acceleration requires explicit owned local demo authorization for {}",
                        item.site_key
                    ),
                );
            };
            if !auth.explicit_authorized || !auth.owned_local_demo {
                return err(
                    "acceleration_not_authorized",
                    format!(
                        "static acceleration requires explicit_authorized and owned_local_demo for {}",
                        item.site_key
                    ),
                );
            }
        }
    }

    tx.execute(
        "INSERT INTO phase2_runs(
           run_id, contract_version, plan_schema, flow_version, plan_hash, plan_json,
           requested_concurrency, status, created_at_ms, updated_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'ready', ?8, ?8)",
        params![
            run_id,
            CONTRACT_VERSION,
            plan.schema,
            plan.flow_version,
            plan_hash,
            canonical_json,
            plan.requested_concurrency,
            now
        ],
    )?;
    for item in &plan.items {
        tx.execute(
            "INSERT INTO phase2_items(
               run_id, input_index, item_id, url, site_key, state, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6)",
            params![
                run_id,
                item.input_index,
                item.item_id,
                item.url,
                item.site_key,
                now
            ],
        )?;
    }
    if let Some(accel) = plan.static_acceleration.as_ref() {
        tx.execute(
            "INSERT INTO phase2_run_acceleration(
               run_id, source, max_in_flight, min_interval_ms, enabled, created_at_ms,
               disabled_at_ms, disabled_reason
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                run_id,
                accel.source,
                accel.max_in_flight,
                accel.min_interval_ms,
                if accel.enabled { 1 } else { 0 },
                now,
                if accel.enabled { None } else { Some(now) },
                if accel.enabled { None } else { Some("disabled_in_frozen_plan") }
            ],
        )?;
    }
    tx.execute(
        "INSERT INTO phase2_checkpoints(
           run_id, plan_hash, cursor_input_index, checkpoint_seq, worker_epoch,
           dispatch_count, recovery_count, updated_at_ms
         ) VALUES (?1, ?2, 0, 1, 0, 0, 0, ?3)",
        params![run_id, plan_hash, now],
    )?;
    event(
        &tx,
        &run_id,
        now,
        "run_created",
        None,
        None,
        None,
        &json!({
            "plan_hash": plan_hash,
            "input_count": plan.items.len(),
            "requested_concurrency": plan.requested_concurrency,
        }),
    )?;
    tx.commit()?;
    Ok(CreateResult {
        adapter_version: ADAPTER_VERSION,
        protocol_version: PROTOCOL_VERSION,
        contract_version: CONTRACT_VERSION.to_string(),
        schema_version: SCHEMA_VERSION,
        created: true,
        run_id: run_id.clone(),
        plan_hash: plan_hash.clone(),
        plan_schema: plan.schema.clone(),
        flow_version: plan.flow_version.clone(),
        input_count: plan.items.len(),
        requested_concurrency: plan.requested_concurrency,
        static_acceleration: plan.static_acceleration.clone(),
        status: "ready".to_string(),
    })
}

pub fn authorize_site(
    conn: &Connection,
    site_key: &str,
    max_in_flight: u32,
    min_interval_ms: u64,
    owned_local_demo: bool,
    now: i64,
) -> AppResult<AuthorizationResult> {
    validate_site_key(site_key)?;
    if !(1..=16).contains(&max_in_flight) {
        return err("invalid_authorization", "max_in_flight must be between 1 and 16");
    }
    if min_interval_ms > MAX_INTERVAL_MS {
        return err("invalid_authorization", "min_interval_ms is out of range");
    }
    conn.execute(
        "INSERT INTO phase2_site_authorizations(
           site_key, max_in_flight, min_interval_ms, explicit_authorized,
           owned_local_demo, updated_at_ms
         ) VALUES (?1, ?2, ?3, 1, ?4, ?5)
         ON CONFLICT(site_key) DO UPDATE SET
           max_in_flight = excluded.max_in_flight,
           min_interval_ms = excluded.min_interval_ms,
           explicit_authorized = 1,
           owned_local_demo = excluded.owned_local_demo,
           updated_at_ms = excluded.updated_at_ms",
        params![
            site_key,
            max_in_flight,
            min_interval_ms,
            if owned_local_demo { 1 } else { 0 },
            now
        ],
    )?;
    Ok(AuthorizationResult {
        site_key: site_key.to_string(),
        max_in_flight,
        min_interval_ms,
        explicit_authorized: true,
        owned_local_demo,
    })
}

pub fn set_cross_task_quota(
    conn: &Connection,
    site_key: &str,
    max_in_flight: u32,
    min_interval_ms: u64,
    now: i64,
) -> AppResult<CrossQuotaResult> {
    validate_site_key(site_key)?;
    if !(1..=16).contains(&max_in_flight) {
        return err("invalid_quota", "max_in_flight must be between 1 and 16");
    }
    if min_interval_ms > MAX_INTERVAL_MS {
        return err("invalid_quota", "min_interval_ms is out of range");
    }
    conn.execute(
        "INSERT INTO phase2_site_quotas(site_key, max_in_flight, min_interval_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(site_key) DO UPDATE SET
           max_in_flight = excluded.max_in_flight,
           min_interval_ms = excluded.min_interval_ms,
           updated_at_ms = excluded.updated_at_ms",
        params![site_key, max_in_flight, min_interval_ms, now],
    )?;
    Ok(CrossQuotaResult {
        site_key: site_key.to_string(),
        max_in_flight,
        min_interval_ms,
    })
}

pub fn reserve_start(
    conn: &mut Connection,
    run_id: &str,
    stale_worker_ms: i64,
    now: i64,
) -> AppResult<ReserveOutcome> {
    let stale_ms = if stale_worker_ms <= 0 {
        DEFAULT_STALE_WORKER_MS
    } else {
        stale_worker_ms
    };
    let tx = tx_immediate(conn)?;
    let row = tx
        .query_row(
            "SELECT status, pause_requested, cancel_requested, active_worker_id, worker_pid,
                    worker_heartbeat_at_ms, worker_epoch, plan_hash, flow_version, requested_concurrency
             FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)? != 0,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                    row.get::<_, Option<i64>>(5)?,
                    row.get::<_, i64>(6)? as u32,
                    row.get::<_, String>(7)?,
                    row.get::<_, String>(8)?,
                    row.get::<_, i64>(9)? as u32,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::new("run_not_found", "run does not exist"))?;
    let (
        status,
        _pause_requested,
        cancel_requested,
        active_worker_id,
        worker_pid,
        heartbeat,
        epoch,
        plan_hash,
        flow_version,
        requested_concurrency,
    ) = row;
    if matches!(
        status.as_str(),
        "paused" | "blocked_needs_human" | "cancelled" | "completed" | "completed_with_failures"
    ) {
        return Ok(ReserveOutcome::NotStarted {
            reason: status.clone(),
            status,
        });
    }
    if !matches!(status.as_str(), "ready" | "running" | "disk_error") {
        return err("invalid_state", format!("run status {status} cannot start"));
    }
    let mut recovered_items: u32 = 0;
    if let Some(active_id) = active_worker_id.as_deref() {
        let pid_alive = worker_pid.map(|pid| pid_is_alive(pid as u32)).unwrap_or(false);
        let heartbeat_fresh = heartbeat.is_some_and(|ts| now.saturating_sub(ts) < stale_ms);
        if status == "running" {
            if pid_alive {
                return err(
                    "run_already_running",
                    format!("worker {active_id} for this run is still alive"),
                );
            }
            if worker_pid.is_none() && heartbeat_fresh {
                return err(
                    "run_already_running",
                    "worker reservation is still fresh; refusing a second worker",
                );
            }
        }
        recovered_items = recover_uncommitted_tx(&tx, run_id, "stale_worker", now)?;
        tx.execute(
            "UPDATE phase2_runs
             SET status = 'ready', active_worker_id = NULL, worker_pid = NULL,
                 worker_started_at_ms = NULL, worker_heartbeat_at_ms = NULL,
                 updated_at_ms = ?2
             WHERE run_id = ?1",
            params![run_id, now],
        )?;
        event(
            &tx,
            run_id,
            now,
            "stale_worker_recovered",
            None,
            None,
            None,
            &json!({"previous_worker_id": active_id, "recovered_items": recovered_items}),
        )?;
    } else if status == "running" || status == "disk_error" {
        recovered_items = recover_uncommitted_tx(&tx, run_id, "unowned_lease_recovery", now)?;
        tx.execute(
            "UPDATE phase2_runs SET status = 'ready', updated_at_ms = ?2 WHERE run_id = ?1",
            params![run_id, now],
        )?;
    }
    if cancel_requested {
        tx.execute(
            "UPDATE phase2_runs SET status = 'cancelled', finalized_at_ms = ?2,
                    updated_at_ms = ?2, last_error = 'cancelled_before_start'
             WHERE run_id = ?1",
            params![run_id, now],
        )?;
        tx.commit()?;
        return Ok(ReserveOutcome::NotStarted {
            reason: "cancelled".to_string(),
            status: "cancelled".to_string(),
        });
    }
    let counts = item_counts(&tx, run_id)?;
    if counts.pending == 0 {
        let final_status = if counts.failed + counts.needs_human > 0 {
            "completed_with_failures"
        } else {
            "completed"
        };
        tx.execute(
            "UPDATE phase2_runs SET status = ?2, finalized_at_ms = ?3,
                    pause_requested = 0, cancel_requested = 0, updated_at_ms = ?3,
                    last_error = NULL
             WHERE run_id = ?1",
            params![run_id, final_status, now],
        )?;
        event(
            &tx,
            run_id,
            now,
            "run_finalized",
            None,
            None,
            None,
            &json!({"status": final_status, "before_worker_spawn": true}),
        )?;
        tx.commit()?;
        return Ok(ReserveOutcome::NotStarted {
            reason: final_status.to_string(),
            status: final_status.to_string(),
        });
    }
    let eligible_site_count: i64 = tx.query_row(
        "SELECT COUNT(DISTINCT i.site_key)
         FROM phase2_items i
         WHERE i.run_id = ?1 AND i.state = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM phase2_site_blocks b
             WHERE b.site_key = i.site_key AND b.resolved_at_ms IS NULL
           )",
        params![run_id],
        |row| row.get(0),
    )?;
    if eligible_site_count == 0 {
        tx.execute(
            "UPDATE phase2_runs
             SET status = 'blocked_needs_human', pause_requested = 0, cancel_requested = 0,
                 updated_at_ms = ?2
             WHERE run_id = ?1",
            params![run_id, now],
        )?;
        event(
            &tx,
            run_id,
            now,
            "run_blocked_needs_human",
            None,
            None,
            None,
            &json!({"reason": "site_block_unresolved_before_start"}),
        )?;
        tx.commit()?;
        return Ok(ReserveOutcome::NotStarted {
            reason: "blocked_needs_human".to_string(),
            status: "blocked_needs_human".to_string(),
        });
    }
    let next_epoch = epoch + 1;
    let run_short = &sha256_hex(run_id.as_bytes())[..8];
    let worker_id = format!("wrk-{run_short}-{next_epoch:04}");
    tx.execute(
        "UPDATE phase2_runs
         SET status = 'running', pause_requested = 0, cancel_requested = 0,
             active_worker_id = ?2, worker_pid = NULL, worker_epoch = ?3,
             worker_started_at_ms = ?4, worker_heartbeat_at_ms = ?4,
             last_worker_seq = -1, last_error = NULL, finalized_at_ms = NULL,
             updated_at_ms = ?4
         WHERE run_id = ?1",
        params![run_id, worker_id, next_epoch, now],
    )?;
    let (seq, _) = bump_checkpoint(
        &tx,
        run_id,
        &worker_id,
        0,
        0,
        if recovered_items > 0 { 1 } else { 0 },
        now,
    )?;
    tx.execute(
        "UPDATE phase2_checkpoints
         SET worker_epoch = ?2, last_worker_seq = -1
         WHERE run_id = ?1",
        params![run_id, next_epoch],
    )?;
    event(
        &tx,
        run_id,
        now,
        "worker_reserved",
        None,
        None,
        Some(0),
        &json!({
            "worker_id": worker_id,
            "worker_epoch": next_epoch,
            "checkpoint_seq": seq,
            "recovered_items": recovered_items,
        }),
    )?;
    tx.commit()?;
    Ok(ReserveOutcome::Start(StartConfig {
        run_id: run_id.to_string(),
        plan_hash,
        flow_version,
        requested_concurrency,
        worker_id,
        worker_epoch: next_epoch,
    }))
}

pub fn bind_worker_pid(
    conn: &Connection,
    run_id: &str,
    worker_id: &str,
    pid: u32,
    now: i64,
) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE phase2_runs
         SET worker_pid = ?3, worker_heartbeat_at_ms = ?4, updated_at_ms = ?4
         WHERE run_id = ?1 AND active_worker_id = ?2 AND status = 'running'",
        params![run_id, worker_id, pid as i64, now],
    )?;
    if changed != 1 {
        return err("worker_not_active", "cannot bind pid to inactive worker");
    }
    Ok(())
}

fn recover_uncommitted_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    reason: &str,
    now: i64,
) -> AppResult<u32> {
    tx.execute(
        "UPDATE phase2_attempts
         SET state = 'abandoned', completed_at_ms = ?2,
             error_code = ?3, error_message = 'uncommitted lease recovered'
         WHERE run_id = ?1 AND state = 'leased'",
        params![run_id, now, reason],
    )?;
    let recovered = tx.execute(
        "UPDATE phase2_items
         SET state = 'pending', current_attempt_id = NULL, updated_at_ms = ?2
         WHERE run_id = ?1 AND state = 'leased'",
        params![run_id, now],
    )?;
    tx.execute(
        "DELETE FROM phase2_site_leases WHERE run_id = ?1",
        params![run_id],
    )?;
    Ok(recovered as u32)
}

pub fn recover_worker_exit(
    conn: &mut Connection,
    run_id: &str,
    worker_id: &str,
    exit_code: i32,
    reason: &str,
    detail: Option<&str>,
    now: i64,
) -> AppResult<RecoveryResult> {
    let tx = tx_immediate(conn)?;
    let active: Option<String> = tx
        .query_row(
            "SELECT active_worker_id FROM phase2_runs WHERE run_id = ?1 AND status = 'running'",
            params![run_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    if active.as_deref() != Some(worker_id) {
        let status: String = tx.query_row(
            "SELECT status FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| row.get(0),
        )?;
        return Ok(RecoveryResult {
            changed: false,
            recovered_items: 0,
            status,
            checkpoint_seq: None,
        });
    }
    let recovered_items = recover_uncommitted_tx(&tx, run_id, reason, now)?;
    let (cancel_requested, pause_requested): (i64, i64) = tx.query_row(
        "SELECT cancel_requested, pause_requested FROM phase2_runs WHERE run_id = ?1",
        params![run_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let status = if cancel_requested != 0 {
        "cancelled"
    } else if pause_requested != 0 {
        "paused"
    } else {
        "ready"
    };
    let mut last_error = format!("{reason}:exit_code={exit_code}");
    if let Some(detail) = detail.filter(|text| !text.trim().is_empty()) {
        last_error.push_str(": ");
        last_error.push_str(&truncate_chars(detail.trim(), 1024));
    }
    tx.execute(
        "UPDATE phase2_runs
         SET status = ?2,
             active_worker_id = NULL, worker_pid = NULL, worker_heartbeat_at_ms = NULL,
             last_error = ?3, updated_at_ms = ?4,
             finalized_at_ms = CASE WHEN ?2 = 'cancelled' THEN ?4 ELSE NULL END
         WHERE run_id = ?1",
        params![run_id, status, last_error, now],
    )?;
    // The worker's own sequence is unknown on abrupt exit; increment the
    // checkpoint cursor/counter without corrupting last_worker_seq.
    let cursor = checkpoint_cursor(&tx, run_id)?;
    tx.execute(
        "UPDATE phase2_checkpoints
         SET cursor_input_index = ?2,
             checkpoint_seq = checkpoint_seq + 1,
             last_worker_id = ?3,
             recovery_count = recovery_count + ?4,
             updated_at_ms = ?5
         WHERE run_id = ?1",
        params![
            run_id,
            cursor,
            worker_id,
            if recovered_items > 0 { 1 } else { 0 },
            now
        ],
    )?;
    let seq: i64 = tx.query_row(
        "SELECT checkpoint_seq FROM phase2_checkpoints WHERE run_id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    let seq = seq as u64;
    event(
        &tx,
        run_id,
        now,
        "worker_recovered",
        None,
        None,
        None,
        &json!({
            "worker_id": worker_id,
            "reason": reason,
            "exit_code": exit_code,
            "recovered_items": recovered_items,
            "status": status,
            "checkpoint_seq": seq,
        }),
    )?;
    tx.commit()?;
    Ok(RecoveryResult {
        changed: true,
        recovered_items,
        status: status.to_string(),
        checkpoint_seq: Some(seq),
    })
}

pub fn mark_disk_error(
    conn: &mut Connection,
    run_id: &str,
    worker_id: &str,
    message: &str,
    now: i64,
) -> AppResult<()> {
    let tx = tx_immediate(conn)?;
    tx.execute(
        "DELETE FROM phase2_site_leases WHERE run_id = ?1",
        params![run_id],
    )?;
    let changed = tx.execute(
        "UPDATE phase2_runs
         SET status = 'disk_error', active_worker_id = NULL, worker_pid = NULL,
             worker_heartbeat_at_ms = NULL, last_error = ?3, updated_at_ms = ?4
         WHERE run_id = ?1 AND active_worker_id = ?2",
        params![run_id, worker_id, truncate_chars(message, 1024), now],
    )?;
    if changed != 1 {
        return err("worker_not_active", "disk error recorded for inactive worker");
    }
    tx.execute(
        "UPDATE phase2_checkpoints
         SET checkpoint_seq = checkpoint_seq + 1, updated_at_ms = ?2
         WHERE run_id = ?1",
        params![run_id, now],
    )?;
    event(
        &tx,
        run_id,
        now,
        "disk_error",
        None,
        None,
        None,
        &json!({"message": truncate_chars(message, 1024)}),
    )?;
    tx.commit()?;
    Ok(())
}

pub fn finish_worker_exit(
    conn: &mut Connection,
    run_id: &str,
    worker_id: &str,
    exit_code: i32,
    stop_reason: &str,
    worker_seq: u64,
    stats: &WorkerStats,
    fault: Option<&str>,
    now: i64,
) -> AppResult<FinishResult> {
    let tx = tx_immediate(conn)?;
    let active: Option<String> = tx
        .query_row(
            "SELECT active_worker_id FROM phase2_runs WHERE run_id = ?1 AND status = 'running'",
            params![run_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    if active.as_deref() != Some(worker_id) {
        return err("worker_not_active", "worker exit reported for inactive worker");
    }
    let counts = item_counts(&tx, run_id)?;
    let (pause_requested, cancel_requested): (bool, bool) = tx.query_row(
        "SELECT pause_requested, cancel_requested FROM phase2_runs WHERE run_id = ?1",
        params![run_id],
        |row| Ok((row.get::<_, i64>(0)? != 0, row.get::<_, i64>(1)? != 0)),
    )?;
    let (status, finalized, last_error) = if cancel_requested {
        ("cancelled", true, None)
    } else if pause_requested {
        ("paused", false, None)
    } else if counts.pending == 0 {
        (
            if counts.failed + counts.needs_human > 0 {
                "completed_with_failures"
            } else {
                "completed"
            },
            true,
            None,
        )
    } else if stop_reason == "site_blocked" {
        ("blocked_needs_human", false, None)
    } else if stop_reason == "disk_error" {
        ("disk_error", false, Some("worker_reported_disk_error".to_string()))
    } else {
        (
            "ready",
            false,
            Some(format!("worker_exited:{stop_reason}")),
        )
    };
    tx.execute(
        "UPDATE phase2_runs
         SET status = ?2, active_worker_id = NULL, worker_pid = NULL,
             worker_heartbeat_at_ms = NULL, last_worker_seq = ?3,
             last_error = ?4, updated_at_ms = ?5,
             finalized_at_ms = CASE WHEN ?6 = 1 THEN ?5 ELSE NULL END
         WHERE run_id = ?1",
        params![
            run_id,
            status,
            worker_seq as i64,
            last_error,
            now,
            if finalized { 1 } else { 0 }
        ],
    )?;
    let (seq, _) = bump_checkpoint(&tx, run_id, worker_id, worker_seq, 0, 0, now)?;
    event(
        &tx,
        run_id,
        now,
        "worker_exited",
        None,
        None,
        Some(worker_seq),
        &json!({
            "worker_id": worker_id,
            "stop_reason": stop_reason,
            "exit_code": exit_code,
            "status": status,
            "finalized": finalized,
            "crawler_count": 1,
            "stats": stats,
            "fault": fault,
            "checkpoint_seq": seq,
        }),
    )?;
    if finalized {
        event(
            &tx,
            run_id,
            now,
            "run_finalized",
            None,
            None,
            Some(worker_seq),
            &json!({"status": status, "checkpoint_seq": seq}),
        )?;
    }
    tx.commit()?;
    Ok(FinishResult {
        status: status.to_string(),
        finalized,
        checkpoint_seq: seq,
        counts,
    })
}

fn normalize_rows(rows: &[CommitRow]) -> Result<Vec<NormalizedRow>, String> {
    if rows.len() > MAX_ROWS_PER_ITEM {
        return Err("rows exceed 500".to_string());
    }
    let mut seen_positions = HashSet::new();
    let mut normalized = Vec::with_capacity(rows.len());
    for (index, row) in rows.iter().enumerate() {
        if !seen_positions.insert((row.page_order, row.row_index)) {
            return Err(format!(
                "rows[{index}] duplicates (page_order, row_index)"
            ));
        }
        if let Some(key) = row.business_key.as_deref() {
            if key.is_empty() || key.chars().count() > 256 || key.chars().any(char::is_control) {
                return Err(format!("rows[{index}].business_key is invalid"));
            }
        }
        for (field_name, value) in [
            ("external_id", row.external_id.as_deref()),
            ("name", row.name.as_deref()),
        ] {
            if let Some(text) = value {
                if text.chars().count() > 512 || text.chars().any(char::is_control) {
                    return Err(format!("rows[{index}].{field_name} is invalid"));
                }
            }
        }
        if !row.payload.is_object() && !row.payload.is_array() {
            return Err(format!("rows[{index}].payload must be an object or array"));
        }
        let payload_json = serde_json::to_string(&row.payload)
            .map_err(|exc| format!("rows[{index}].payload is not serializable: {exc}"))?;
        if payload_json.len() > 16_384 {
            return Err(format!("rows[{index}].payload exceeds 16 KiB"));
        }
        normalized.push(NormalizedRow {
            page_order: row.page_order,
            row_index: row.row_index,
            business_key: row.business_key.clone(),
            external_id: row.external_id.clone(),
            name: row.name.clone(),
            payload_json,
        });
    }
    Ok(normalized)
}

fn upsert_access_block(
    tx: &Transaction<'_>,
    site_key: &str,
    run_id: &str,
    item_id: &str,
    attempt_id: &str,
    reason: &str,
    http_status: u16,
    body_preview: &str,
    now: i64,
) -> AppResult<()> {
    let existing: Option<Option<i64>> = tx
        .query_row(
            "SELECT resolved_at_ms FROM phase2_site_blocks WHERE site_key = ?1",
            params![site_key],
            |row| row.get(0),
        )
        .optional()?;
    match existing {
        None => {
            tx.execute(
                "INSERT INTO phase2_site_blocks(
                   site_key, run_id, item_id, attempt_id, reason, http_status,
                   body_preview, created_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    site_key,
                    run_id,
                    item_id,
                    attempt_id,
                    reason,
                    http_status,
                    body_preview,
                    now
                ],
            )?;
        }
        Some(Some(_)) => {
            tx.execute(
                "UPDATE phase2_site_blocks
                 SET run_id = ?2, item_id = ?3, attempt_id = ?4, reason = ?5,
                     http_status = ?6, body_preview = ?7, created_at_ms = ?8,
                     resolved_at_ms = NULL, resolved_note = NULL
                 WHERE site_key = ?1",
                params![
                    site_key,
                    run_id,
                    item_id,
                    attempt_id,
                    reason,
                    http_status,
                    body_preview,
                    now
                ],
            )?;
        }
        Some(None) => {}
    }
    Ok(())
}

pub fn claim_next(
    conn: &mut Connection,
    run_id: &str,
    worker_id: &str,
    worker_seq: u64,
    now: i64,
) -> AppResult<ClaimOutcome> {
    let tx = tx_immediate(conn)?;
    let run = tx
        .query_row(
            "SELECT status, pause_requested, cancel_requested, active_worker_id, requested_concurrency
             FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)? != 0,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, i64>(4)? as u32,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::new("run_not_found", "run does not exist"))?;
    let (status, pause_requested, cancel_requested, active_worker, requested_concurrency) = run;
    if status != "running" || active_worker.as_deref() != Some(worker_id) {
        return Ok(ClaimOutcome::Stop {
            reason: "worker_not_active".to_string(),
        });
    }
    tx.execute(
        "UPDATE phase2_runs
         SET worker_heartbeat_at_ms = ?3, last_worker_seq = ?4, updated_at_ms = ?3
         WHERE run_id = ?1 AND active_worker_id = ?2",
        params![run_id, worker_id, now, worker_seq as i64],
    )?;
    if cancel_requested {
        bump_checkpoint(&tx, run_id, worker_id, worker_seq, 0, 0, now)?;
        tx.commit()?;
        return Ok(ClaimOutcome::Stop {
            reason: "cancelled".to_string(),
        });
    }
    if pause_requested {
        bump_checkpoint(&tx, run_id, worker_id, worker_seq, 0, 0, now)?;
        tx.commit()?;
        return Ok(ClaimOutcome::Stop {
            reason: "paused".to_string(),
        });
    }

    let mut stmt = tx.prepare(
        "SELECT item_id, input_index, url, site_key
         FROM phase2_items
         WHERE run_id = ?1 AND state = 'pending'
         ORDER BY input_index ASC",
    )?;
    let all_pending: Vec<PendingItem> = stmt
        .query_map(params![run_id], |row| {
            Ok(PendingItem {
                item_id: row.get(0)?,
                input_index: row.get::<_, i64>(1)? as u32,
                url: row.get(2)?,
                site_key: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(stmt);

    if all_pending.is_empty() {
        bump_checkpoint(&tx, run_id, worker_id, worker_seq, 0, 0, now)?;
        tx.commit()?;
        return Ok(ClaimOutcome::Stop {
            reason: "no_pending".to_string(),
        });
    }

    let mut block_stmt = tx.prepare(
        "SELECT site_key FROM phase2_site_blocks WHERE resolved_at_ms IS NULL",
    )?;
    let blocked_sites: HashSet<String> = block_stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<HashSet<_>, _>>()?;
    drop(block_stmt);

    let pending: Vec<PendingItem> = all_pending
        .into_iter()
        .filter(|item| !blocked_sites.contains(&item.site_key))
        .collect();
    if pending.is_empty() {
        bump_checkpoint(&tx, run_id, worker_id, worker_seq, 0, 0, now)?;
        tx.commit()?;
        return Ok(ClaimOutcome::Stop {
            reason: "site_blocked".to_string(),
        });
    }

    let mut site_stmt = tx.prepare(
        "SELECT i.site_key
         FROM phase2_items i
         LEFT JOIN phase2_run_site_state rss
           ON rss.run_id = i.run_id AND rss.site_key = i.site_key
         WHERE i.run_id = ?1 AND i.state = 'pending'
         GROUP BY i.site_key
         ORDER BY COALESCE(rss.last_grant_seq, 0) ASC, i.site_key ASC",
    )?;
    let mut sites: Vec<String> = site_stmt
        .query_map(params![run_id], |row| row.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    drop(site_stmt);
    sites.retain(|site| !blocked_sites.contains(site));

    let mut best_wait: Option<(String, u64)> = None;
    let mut chosen: Option<(String, PendingItem, WorkPolicy)> = None;
    for site in sites {
        let auth = load_site_authorization(&tx, &site)?;
        let cross = load_cross_task_quota(&tx, &site)?;
        let accel = load_acceleration_policy(&tx, run_id)?;
        let policy = resolve_policy(&PolicyInput {
            requested_concurrency,
            site_authorization: auth,
            cross_task_quota: cross,
            acceleration: accel,
        })?;
        let run_leases: i64 = tx.query_row(
            "SELECT COUNT(*) FROM phase2_site_leases WHERE run_id = ?1 AND site_key = ?2",
            params![run_id, site],
            |row| row.get(0),
        )?;
        if run_leases as u32 >= policy.in_flight_limit {
            best_wait = choose_wait(best_wait, "run_in_flight", 25);
            continue;
        }
        let global_leases: i64 = tx.query_row(
            "SELECT COUNT(*) FROM phase2_site_leases WHERE site_key = ?1",
            params![site],
            |row| row.get(0),
        )?;
        if global_leases as u32 >= policy.in_flight_limit {
            best_wait = choose_wait(best_wait, "quota_in_flight", 25);
            continue;
        }
        if policy.min_interval_ms > 0 {
            let last_start: Option<i64> = tx
                .query_row(
                    "SELECT last_start_ms FROM phase2_site_dispatch WHERE site_key = ?1",
                    params![site],
                    |row| row.get(0),
                )
                .optional()?
                .flatten();
            if let Some(last_start) = last_start {
                let elapsed = now.saturating_sub(last_start).max(0) as u64;
                if elapsed < policy.min_interval_ms {
                    let remaining = policy.min_interval_ms - elapsed;
                    let wait_ms = remaining.clamp(1, crate::contract::POLL_WAIT_MAX_MS);
                    best_wait = choose_wait(best_wait, "quota_interval", wait_ms);
                    continue;
                }
            }
        }
        let our_grant_seq: i64 = tx
            .query_row(
                "SELECT last_grant_seq FROM phase2_run_site_state
                 WHERE run_id = ?1 AND site_key = ?2",
                params![run_id, site],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0);
        let mut fair_stmt = tx.prepare(
            "SELECT r.run_id, COALESCE(rss.last_grant_seq, 0)
             FROM phase2_runs r
             LEFT JOIN phase2_run_site_state rss
               ON rss.run_id = r.run_id AND rss.site_key = ?1
             WHERE r.run_id <> ?2
               AND r.status = 'running'
               AND r.active_worker_id IS NOT NULL
               AND r.pause_requested = 0 AND r.cancel_requested = 0
               AND EXISTS (
                 SELECT 1 FROM phase2_items i
                 WHERE i.run_id = r.run_id AND i.state = 'pending' AND i.site_key = ?1
               )",
        )?;
        let competitors: Vec<(String, i64)> = fair_stmt
            .query_map(params![site, run_id], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(fair_stmt);
        let mut must_yield = false;
        for (other_run, other_seq) in competitors {
            if (other_seq, other_run.as_str()) < (our_grant_seq, run_id) {
                must_yield = true;
                break;
            }
        }
        if must_yield {
            best_wait = choose_wait(best_wait, "fair_turn", 10);
            continue;
        }
        let item = pending
            .iter()
            .find(|item| item.site_key == site)
            .cloned()
            .expect("site came from pending items");
        chosen = Some((
            site,
            item,
            WorkPolicy {
                in_flight_limit: policy.in_flight_limit,
                min_interval_ms: policy.min_interval_ms,
                acceleration_active: policy.acceleration_active,
            },
        ));
        break;
    }

    let Some((site, item, work_policy)) = chosen else {
        let (reason, wait_ms) = best_wait.unwrap_or_else(|| ("no_eligible_site".to_string(), 25));
        bump_checkpoint(&tx, run_id, worker_id, worker_seq, 0, 0, now)?;
        tx.commit()?;
        return Ok(ClaimOutcome::Wait {
            reason,
            wait_ms: wait_ms.clamp(1, crate::contract::POLL_WAIT_MAX_MS),
        });
    };

    let attempt_no: u32 = tx.query_row(
        "SELECT COALESCE(MAX(attempt_no), 0) + 1
         FROM phase2_attempts WHERE run_id = ?1 AND item_id = ?2",
        params![run_id, item.item_id],
        |row| row.get::<_, i64>(0),
    )? as u32;
    let item_material = format!("{run_id}:{}", item.item_id);
    let attempt_id = format!(
        "att-{}-{attempt_no:04}-{}",
        &sha256_hex(item_material.as_bytes())[..8],
        &sha256_hex(format!("{item_material}:{attempt_no}").as_bytes())[..8]
    );
    tx.execute(
        "INSERT INTO phase2_attempts(
           attempt_id, run_id, item_id, attempt_no, worker_id, state, claimed_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'leased', ?6)",
        params![
            attempt_id,
            run_id,
            item.item_id,
            attempt_no,
            worker_id,
            now
        ],
    )?;
    let changed = tx.execute(
        "UPDATE phase2_items
         SET state = 'leased', current_attempt_id = ?3, updated_at_ms = ?4
         WHERE run_id = ?1 AND item_id = ?2 AND state = 'pending'",
        params![run_id, item.item_id, attempt_id, now],
    )?;
    if changed != 1 {
        return err("claim_conflict", "pending item changed during claim transaction");
    }
    tx.execute(
        "INSERT INTO phase2_site_leases(attempt_id, site_key, run_id, item_id, acquired_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![attempt_id, site, run_id, item.item_id, now],
    )?;
    let previous_grant_seq: i64 = tx
        .query_row(
            "SELECT grant_seq FROM phase2_site_dispatch WHERE site_key = ?1",
            params![site],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(0);
    let grant_seq = previous_grant_seq + 1;
    tx.execute(
        "INSERT INTO phase2_site_dispatch(site_key, last_start_ms, grant_seq, updated_at_ms)
         VALUES (?1, ?2, ?3, ?2)
         ON CONFLICT(site_key) DO UPDATE SET
           last_start_ms = excluded.last_start_ms,
           grant_seq = excluded.grant_seq,
           updated_at_ms = excluded.updated_at_ms",
        params![site, now, grant_seq],
    )?;
    tx.execute(
        "INSERT INTO phase2_run_site_state(
           run_id, site_key, last_grant_seq, last_grant_at_ms, last_grant_input_index
         ) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(run_id, site_key) DO UPDATE SET
           last_grant_seq = excluded.last_grant_seq,
           last_grant_at_ms = excluded.last_grant_at_ms,
           last_grant_input_index = excluded.last_grant_input_index",
        params![run_id, site, grant_seq, now, item.input_index],
    )?;
    let (checkpoint_seq, _) = bump_checkpoint(
        &tx,
        run_id,
        worker_id,
        worker_seq,
        1,
        0,
        now,
    )?;
    event(
        &tx,
        run_id,
        now,
        "work_claimed",
        Some(&item.item_id),
        Some(&attempt_id),
        Some(worker_seq),
        &json!({
            "worker_id": worker_id,
            "attempt_no": attempt_no,
            "input_index": item.input_index,
            "site_key": site,
            "policy": {
                "in_flight_limit": work_policy.in_flight_limit,
                "min_interval_ms": work_policy.min_interval_ms,
                "acceleration_active": work_policy.acceleration_active,
            },
            "grant_seq": grant_seq,
            "checkpoint_seq": checkpoint_seq,
        }),
    )?;
    tx.commit()?;
    Ok(ClaimOutcome::Work(WorkItem {
        run_id: run_id.to_string(),
        item_id: item.item_id,
        input_index: item.input_index,
        url: item.url,
        site_key: site,
        attempt_id,
        attempt_no,
        claimed_at_ms: now,
        policy: work_policy,
    }))
}

fn choose_wait(current: Option<(String, u64)>, reason: &str, wait_ms: u64) -> Option<(String, u64)> {
    match current {
        None => Some((reason.to_string(), wait_ms)),
        Some((_, existing_ms)) if wait_ms < existing_ms => Some((reason.to_string(), wait_ms)),
        Some(existing) => Some(existing),
    }
}

pub fn commit_result(
    conn: &mut Connection,
    run_id: &str,
    worker_id: &str,
    worker_seq: u64,
    msg: &CommitMessage,
    now: i64,
) -> AppResult<CommitReply> {
    if msg.protocol_version != PROTOCOL_VERSION {
        return err("protocol_error", "protocol_version mismatch in commit");
    }
    if msg.run_id != run_id || msg.worker_id != worker_id {
        return err("protocol_error", "commit run_id/worker_id mismatch");
    }
    let tx = tx_immediate(conn)?;
    let active: Option<String> = tx
        .query_row(
            "SELECT active_worker_id FROM phase2_runs WHERE run_id = ?1 AND status = 'running'",
            params![run_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    if active.as_deref() != Some(worker_id) {
        return Ok(CommitReply::rejected("worker_not_active"));
    }
    let attempt = tx
        .query_row(
            "SELECT a.item_id, a.state, i.state, i.current_attempt_id,
                    i.input_index, i.site_key, i.item_id
             FROM phase2_attempts a
             JOIN phase2_items i
               ON i.run_id = a.run_id AND i.item_id = a.item_id
             WHERE a.attempt_id = ?1 AND a.run_id = ?2",
            params![msg.attempt_id, run_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, i64>(4)? as u32,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                ))
            },
        )
        .optional()?;
    let Some((attempt_item_id, attempt_state, item_state, current_attempt, input_index, site_key, item_id)) =
        attempt
    else {
        return Ok(CommitReply::rejected("unknown_attempt"));
    };
    if attempt_item_id != msg.item_id || item_id != msg.item_id {
        return Ok(CommitReply::rejected("attempt_item_mismatch"));
    }
    if attempt_state != "leased" {
        return Ok(CommitReply::rejected(format!(
            "late_attempt:attempt_state={attempt_state}"
        )));
    }
    if item_state != "leased" || current_attempt.as_deref() != Some(msg.attempt_id.as_str()) {
        return Ok(CommitReply::rejected(format!(
            "late_attempt:item_state={item_state}"
        )));
    }

    let has_retry_after = msg.safe_headers.contains_key("retry-after");
    let access_reason = msg
        .http_status
        .and_then(|status| classify_access_control(status, has_retry_after));
    if access_reason.is_none() && msg.outcome == "access_block" {
        return Ok(CommitReply::rejected(
            "invalid_payload:access_block_without_control_status",
        ));
    }
    let normalized_rows = if access_reason.is_none() && msg.outcome == "success" {
        if msg.http_status != Some(200) {
            return Ok(CommitReply::rejected(
                "invalid_payload:success_requires_http_200",
            ));
        }
        if msg
            .content_hash
            .as_deref()
            .is_none_or(|hash| !is_sha256_hex(hash))
        {
            return Ok(CommitReply::rejected(
                "invalid_payload:success_requires_content_hash",
            ));
        }
        match normalize_rows(&msg.rows) {
            Ok(rows) => rows,
            Err(reason) => {
                return Ok(CommitReply::rejected(format!("invalid_payload:{reason}")));
            }
        }
    } else {
        Vec::new()
    };
    if access_reason.is_none() && msg.outcome == "failure" {
        if msg.failure.is_none() {
            return Ok(CommitReply::rejected("invalid_payload:missing_failure"));
        }
        if !msg.rows.is_empty() {
            return Ok(CommitReply::rejected(
                "invalid_payload:failure_must_not_carry_rows",
            ));
        }
    }

    tx.execute(
        "UPDATE phase2_runs
         SET worker_heartbeat_at_ms = ?3, last_worker_seq = ?4, updated_at_ms = ?3
         WHERE run_id = ?1 AND active_worker_id = ?2",
        params![run_id, worker_id, now, worker_seq as i64],
    )?;
    let headers_json = canonical_json(&msg.safe_headers)?;
    let preview = intersect_preview(&msg.body_preview);
    let http_status_i64 = msg.http_status.map(i64::from);

    if let Some(reason) = access_reason {
        let http_status = msg
            .http_status
            .ok_or_else(|| AppError::new("protocol_error", "access block requires status"))?;
        tx.execute(
            "UPDATE phase2_attempts
             SET state = 'blocked', completed_at_ms = ?2, http_status = ?3,
                 result_count = 0, content_hash = ?4, error_code = ?5,
                 error_message = ?6
             WHERE attempt_id = ?1 AND state = 'leased'",
            params![
                msg.attempt_id,
                now,
                http_status,
                msg.content_hash,
                reason,
                format!("access control stop: {reason}; manual resolution required")
            ],
        )?;
        let changed = tx.execute(
            "UPDATE phase2_items
             SET state = 'needs_human', updated_at_ms = ?4
             WHERE run_id = ?1 AND item_id = ?2 AND state = 'leased'
               AND current_attempt_id = ?3",
            params![run_id, msg.item_id, msg.attempt_id, now],
        )?;
        if changed != 1 {
            return err("commit_conflict", "item state changed during access-block commit");
        }
        tx.execute(
            "DELETE FROM phase2_site_leases WHERE attempt_id = ?1",
            params![msg.attempt_id],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO phase2_failures(
               run_id, item_id, attempt_id, input_index, kind, http_status,
               code, message, body_preview, headers_json, created_at_ms
             ) VALUES (?1, ?2, ?3, ?4, 'access_block', ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                run_id,
                msg.item_id,
                msg.attempt_id,
                input_index,
                http_status,
                reason,
                format!("access control stop: {reason}; manual resolution required"),
                preview,
                headers_json,
                now
            ],
        )?;
        upsert_access_block(
            &tx,
            &site_key,
            run_id,
            &msg.item_id,
            &msg.attempt_id,
            reason,
            http_status,
            &preview,
            now,
        )?;
        let (seq, _) = bump_checkpoint(&tx, run_id, worker_id, worker_seq, 0, 0, now)?;
        event(
            &tx,
            run_id,
            now,
            "item_access_blocked",
            Some(&msg.item_id),
            Some(&msg.attempt_id),
            Some(worker_seq),
            &json!({
                "site_key": site_key,
                "reason": reason,
                "http_status": http_status,
                "checkpoint_seq": seq,
            }),
        )?;
        tx.commit()?;
        return Ok(CommitReply {
            accepted: true,
            ack: true,
            reason: "access_blocked".to_string(),
            state: Some("access_block".to_string()),
            result_count: 0,
            checkpoint_seq: Some(seq),
            stop_site: true,
        });
    }

    if msg.outcome == "success" {
        tx.execute(
            "UPDATE phase2_attempts
             SET state = 'committed', completed_at_ms = ?2, http_status = ?3,
                 result_count = ?4, content_hash = ?5,
                 error_code = NULL, error_message = NULL
             WHERE attempt_id = ?1 AND state = 'leased'",
            params![
                msg.attempt_id,
                now,
                msg.http_status,
                normalized_rows.len() as i64,
                msg.content_hash
            ],
        )?;
        for row in &normalized_rows {
            tx.execute(
                "INSERT INTO phase2_results(
                   run_id, item_id, attempt_id, input_index, page_order,
                   row_index, business_key, external_id, name, payload_json
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    run_id,
                    msg.item_id,
                    msg.attempt_id,
                    input_index,
                    row.page_order,
                    row.row_index,
                    row.business_key,
                    row.external_id,
                    row.name,
                    row.payload_json
                ],
            )?;
        }
        let changed = tx.execute(
            "UPDATE phase2_items
             SET state = 'committed', updated_at_ms = ?4
             WHERE run_id = ?1 AND item_id = ?2 AND state = 'leased'
               AND current_attempt_id = ?3",
            params![run_id, msg.item_id, msg.attempt_id, now],
        )?;
        if changed != 1 {
            return err("commit_conflict", "item state changed during success commit");
        }
        tx.execute(
            "DELETE FROM phase2_site_leases WHERE attempt_id = ?1",
            params![msg.attempt_id],
        )?;
        let (seq, _) = bump_checkpoint(&tx, run_id, worker_id, worker_seq, 0, 0, now)?;
        event(
            &tx,
            run_id,
            now,
            "item_committed",
            Some(&msg.item_id),
            Some(&msg.attempt_id),
            Some(worker_seq),
            &json!({
                "http_status": msg.http_status,
                "result_count": normalized_rows.len(),
                "content_hash": msg.content_hash,
                "checkpoint_seq": seq,
            }),
        )?;
        tx.commit()?;
        return Ok(CommitReply {
            accepted: true,
            ack: true,
            reason: "committed".to_string(),
            state: Some("committed".to_string()),
            result_count: normalized_rows.len() as u32,
            checkpoint_seq: Some(seq),
            stop_site: false,
        });
    }

    let failure = msg
        .failure
        .as_ref()
        .ok_or_else(|| AppError::new("protocol_error", "failure details required"))?;
    tx.execute(
        "UPDATE phase2_attempts
         SET state = 'failed', completed_at_ms = ?2, http_status = ?3,
             result_count = 0, content_hash = ?4, error_code = ?5, error_message = ?6
         WHERE attempt_id = ?1 AND state = 'leased'",
        params![
            msg.attempt_id,
            now,
            http_status_i64,
            msg.content_hash,
            failure.code,
            failure.message
        ],
    )?;
    let changed = tx.execute(
        "UPDATE phase2_items
         SET state = 'failed', updated_at_ms = ?4
         WHERE run_id = ?1 AND item_id = ?2 AND state = 'leased'
           AND current_attempt_id = ?3",
        params![run_id, msg.item_id, msg.attempt_id, now],
    )?;
    if changed != 1 {
        return err("commit_conflict", "item state changed during failure commit");
    }
    tx.execute(
        "DELETE FROM phase2_site_leases WHERE attempt_id = ?1",
        params![msg.attempt_id],
    )?;
    tx.execute(
        "INSERT OR REPLACE INTO phase2_failures(
           run_id, item_id, attempt_id, input_index, kind, http_status,
           code, message, body_preview, headers_json, created_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            run_id,
            msg.item_id,
            msg.attempt_id,
            input_index,
            failure.kind,
            http_status_i64,
            failure.code,
            failure.message,
            preview,
            headers_json,
            now
        ],
    )?;
    let (seq, _) = bump_checkpoint(&tx, run_id, worker_id, worker_seq, 0, 0, now)?;
    event(
        &tx,
        run_id,
        now,
        "item_failed",
        Some(&msg.item_id),
        Some(&msg.attempt_id),
        Some(worker_seq),
        &json!({
            "kind": failure.kind,
            "code": failure.code,
            "http_status": msg.http_status,
            "message": truncate_chars(&failure.message, 512),
            "checkpoint_seq": seq,
        }),
    )?;
    tx.commit()?;
    Ok(CommitReply {
        accepted: true,
        ack: true,
        reason: "failed_recorded".to_string(),
        state: Some("failed".to_string()),
        result_count: 0,
        checkpoint_seq: Some(seq),
        stop_site: false,
    })
}

pub fn pause_run(conn: &mut Connection, run_id: &str, now: i64) -> AppResult<PauseResult> {
    let tx = tx_immediate(conn)?;
    let (status, pause_requested, cancel_requested): (String, bool, bool) = tx
        .query_row(
            "SELECT status, pause_requested, cancel_requested FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)? != 0,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::new("run_not_found", "run does not exist"))?;
    let mut changed = false;
    let mut new_status = status.clone();
    let mut new_pause = pause_requested;
    match status.as_str() {
        "ready" => {
            if !pause_requested {
                new_status = "paused".to_string();
                new_pause = true;
                changed = true;
            }
        }
        "running" => {
            if !pause_requested {
                new_pause = true;
                changed = true;
            }
        }
        "paused" => {}
        _ => {
            return err(
                "invalid_state",
                format!("run status {status} cannot be paused"),
            );
        }
    }
    if changed {
        tx.execute(
            "UPDATE phase2_runs
             SET status = ?2, pause_requested = ?3, updated_at_ms = ?4
             WHERE run_id = ?1",
            params![run_id, new_status, if new_pause { 1 } else { 0 }, now],
        )?;
        event(
            &tx,
            run_id,
            now,
            "pause_requested",
            None,
            None,
            None,
            &json!({"status": new_status}),
        )?;
        tx.commit()?;
    }
    Ok(PauseResult {
        action: "pause",
        run_id: run_id.to_string(),
        changed,
        status: new_status,
        pause_requested: new_pause,
        cancel_requested,
    })
}

pub fn resume_run(conn: &mut Connection, run_id: &str, now: i64) -> AppResult<ResumeResult> {
    let tx = tx_immediate(conn)?;
    let (status, _pause_requested, cancel_requested): (String, bool, bool) = tx
        .query_row(
            "SELECT status, pause_requested, cancel_requested FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)? != 0,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::new("run_not_found", "run does not exist"))?;
    if status != "paused" && status != "blocked_needs_human" {
        return err(
            "invalid_state",
            format!("run status {status} cannot be resumed"),
        );
    }
    if cancel_requested {
        return err("invalid_state", "cancelled run cannot be resumed");
    }
    if status == "blocked_needs_human" {
        let unresolved: i64 = tx.query_row(
            "SELECT COUNT(*)
             FROM phase2_site_blocks b
             WHERE b.resolved_at_ms IS NULL
               AND b.site_key IN (SELECT DISTINCT site_key FROM phase2_items WHERE run_id = ?1)",
            params![run_id],
            |row| row.get(0),
        )?;
        if unresolved > 0 {
            return err(
                "site_block_unresolved",
                "manual resolve-block is required before resuming a blocked run",
            );
        }
    }
    tx.execute(
        "UPDATE phase2_runs
         SET status = 'ready', pause_requested = 0, updated_at_ms = ?2
         WHERE run_id = ?1",
        params![run_id, now],
    )?;
    event(
        &tx,
        run_id,
        now,
        "resume_requested",
        None,
        None,
        None,
        &json!({"previous_status": status}),
    )?;
    tx.commit()?;
    Ok(ResumeResult {
        action: "resume",
        run_id: run_id.to_string(),
        changed: true,
        status: "ready".to_string(),
        pause_requested: false,
        cancel_requested,
    })
}

pub fn cancel_run(conn: &mut Connection, run_id: &str, now: i64) -> AppResult<StopResult> {
    let tx = tx_immediate(conn)?;
    let (status, pause_requested, cancel_requested): (String, bool, bool) = tx
        .query_row(
            "SELECT status, pause_requested, cancel_requested FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)? != 0,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::new("run_not_found", "run does not exist"))?;
    if matches!(status.as_str(), "completed" | "completed_with_failures") {
        return err("invalid_state", "completed run cannot be stopped");
    }
    let mut changed = false;
    let mut new_status = status.clone();
    if !cancel_requested {
        changed = true;
        match status.as_str() {
            "ready" | "paused" | "blocked_needs_human" | "disk_error" => {
                new_status = "cancelled".to_string();
                tx.execute(
                    "UPDATE phase2_runs
                     SET status = 'cancelled', cancel_requested = 1,
                         active_worker_id = NULL, worker_pid = NULL,
                         worker_heartbeat_at_ms = NULL,
                         finalized_at_ms = ?2, updated_at_ms = ?2
                     WHERE run_id = ?1",
                    params![run_id, now],
                )?;
                tx.execute(
                    "DELETE FROM phase2_site_leases WHERE run_id = ?1",
                    params![run_id],
                )?;
                // Keep leased attempts/items recoverable only as historical
                // cancelled state; no worker will be started again.
                tx.execute(
                    "UPDATE phase2_checkpoints
                     SET checkpoint_seq = checkpoint_seq + 1, updated_at_ms = ?2
                     WHERE run_id = ?1",
                    params![run_id, now],
                )?;
            }
            "running" => {
                tx.execute(
                    "UPDATE phase2_runs
                     SET cancel_requested = 1, updated_at_ms = ?2
                     WHERE run_id = ?1",
                    params![run_id, now],
                )?;
            }
            "cancelled" => {}
            _ => {
                return err(
                    "invalid_state",
                    format!("run status {status} cannot be stopped"),
                );
            }
        }
        event(
            &tx,
            run_id,
            now,
            "stop_requested",
            None,
            None,
            None,
            &json!({"status": new_status, "previous_status": status}),
        )?;
        if new_status == "cancelled" {
            event(
                &tx,
                run_id,
                now,
                "run_finalized",
                None,
                None,
                None,
                &json!({"status": "cancelled"}),
            )?;
        }
        tx.commit()?;
    }
    Ok(StopResult {
        action: "stop",
        run_id: run_id.to_string(),
        changed,
        status: new_status,
        pause_requested,
        cancel_requested: true,
    })
}

pub fn stop_acceleration(
    conn: &mut Connection,
    run_id: &str,
    now: i64,
) -> AppResult<StopAccelerationResult> {
    let tx = tx_immediate(conn)?;
    let (status, pause_requested, cancel_requested): (String, bool, bool) = tx
        .query_row(
            "SELECT status, pause_requested, cancel_requested FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)? != 0,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::new("run_not_found", "run does not exist"))?;
    let changed = tx.execute(
        "UPDATE phase2_run_acceleration
         SET enabled = 0, disabled_at_ms = ?2, disabled_reason = 'operator_stop_acceleration'
         WHERE run_id = ?1 AND enabled = 1",
        params![run_id, now],
    )? > 0;
    if changed {
        event(
            &tx,
            run_id,
            now,
            "acceleration_stopped",
            None,
            None,
            None,
            &json!({"status_after": status, "source": "static_phase2"}),
        )?;
    }
    let acceleration = row_to_acceleration(&tx, run_id)?;
    if changed {
        tx.commit()?;
    }
    Ok(StopAccelerationResult {
        action: "stop_acceleration",
        run_id: run_id.to_string(),
        changed,
        status,
        pause_requested,
        cancel_requested,
        acceleration,
    })
}

pub fn resolve_site_block(
    conn: &mut Connection,
    site_key: &str,
    note: &str,
    now: i64,
) -> AppResult<ResolveBlockResult> {
    validate_site_key(site_key)?;
    let tx = tx_immediate(conn)?;
    let row = tx
        .query_row(
            "SELECT run_id, resolved_at_ms FROM phase2_site_blocks WHERE site_key = ?1",
            params![site_key],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?)),
        )
        .optional()?
        .ok_or_else(|| AppError::new("block_not_found", "site block does not exist"))?;
    let (run_id, resolved_at) = row;
    if resolved_at.is_some() {
        return Ok(ResolveBlockResult {
            site_key: site_key.to_string(),
            changed: false,
            resolved: true,
            resolved_at_ms: resolved_at.unwrap_or(now),
            note: note.to_string(),
        });
    }
    tx.execute(
        "UPDATE phase2_site_blocks
         SET resolved_at_ms = ?2, resolved_note = ?3
         WHERE site_key = ?1 AND resolved_at_ms IS NULL",
        params![site_key, now, truncate_chars(note, 512)],
    )?;
    event(
        &tx,
        &run_id,
        now,
        "site_block_resolved",
        None,
        None,
        None,
        &json!({"site_key": site_key, "note": truncate_chars(note, 512)}),
    )?;
    tx.commit()?;
    Ok(ResolveBlockResult {
        site_key: site_key.to_string(),
        changed: true,
        resolved: true,
        resolved_at_ms: now,
        note: note.to_string(),
    })
}

pub fn get_status(conn: &Connection, run_id: &str) -> AppResult<StatusResult> {
    let row = conn
        .query_row(
            "SELECT flow_version, plan_hash, status, requested_concurrency,
                    pause_requested, cancel_requested, active_worker_id, worker_pid,
                    worker_epoch, worker_started_at_ms, worker_heartbeat_at_ms,
                    last_worker_seq, last_error, created_at_ms, updated_at_ms,
                    finalized_at_ms
             FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)? as u32,
                    row.get::<_, i64>(4)? != 0,
                    row.get::<_, i64>(5)? != 0,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<i64>>(7)?.map(|v| v as u32),
                    row.get::<_, i64>(8)? as u32,
                    row.get::<_, Option<i64>>(9)?,
                    row.get::<_, Option<i64>>(10)?,
                    row.get::<_, Option<i64>>(11)?,
                    row.get::<_, Option<String>>(12)?,
                    row.get::<_, i64>(13)?,
                    row.get::<_, i64>(14)?,
                    row.get::<_, Option<i64>>(15)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::new("run_not_found", "run does not exist"))?;
    let checkpoint = conn.query_row(
        "SELECT checkpoint_seq, cursor_input_index, worker_epoch, last_worker_id,
                last_worker_seq, dispatch_count, recovery_count, updated_at_ms
         FROM phase2_checkpoints WHERE run_id = ?1",
        params![run_id],
        |row| {
            Ok(CheckpointView {
                checkpoint_seq: row.get::<_, i64>(0)? as u64,
                cursor_input_index: row.get::<_, i64>(1)? as u32,
                worker_epoch: row.get::<_, i64>(2)? as u32,
                last_worker_id: row.get(3)?,
                last_worker_seq: row.get(4)?,
                dispatch_count: row.get::<_, i64>(5)? as u64,
                recovery_count: row.get::<_, i64>(6)? as u64,
                updated_at_ms: row.get(7)?,
            })
        },
    )?;
    let counts = item_counts(conn, run_id)?;
    let raw_result_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM phase2_results WHERE run_id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    let output_row_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM phase2_output_rows WHERE run_id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    let mut block_stmt = conn.prepare(
        "SELECT site_key, reason, http_status, created_at_ms, resolved_at_ms, resolved_note
         FROM phase2_site_blocks
         WHERE site_key IN (SELECT DISTINCT site_key FROM phase2_items WHERE run_id = ?1)
            OR run_id = ?1
         ORDER BY created_at_ms ASC, site_key ASC",
    )?;
    let site_blocks = block_stmt
        .query_map(params![run_id], |row| {
            let resolved_at_ms: Option<i64> = row.get(4)?;
            Ok(BlockView {
                site_key: row.get(0)?,
                reason: row.get(1)?,
                http_status: row.get::<_, Option<i64>>(2)?.map(|v| v as u32),
                created_at_ms: row.get(3)?,
                resolved: resolved_at_ms.is_some(),
                resolved_at_ms,
                resolved_note: row.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(StatusResult {
        adapter_version: ADAPTER_VERSION,
        protocol_version: PROTOCOL_VERSION,
        contract_version: CONTRACT_VERSION.to_string(),
        schema_version: SCHEMA_VERSION,
        run_id: run_id.to_string(),
        flow_version: row.0,
        plan_hash: row.1,
        status: row.2,
        requested_concurrency: row.3,
        pause_requested: row.4,
        cancel_requested: row.5,
        acceleration: row_to_acceleration(conn, run_id)?,
        worker: WorkerView {
            active_worker_id: row.6,
            pid: row.7,
            epoch: row.8,
            started_at_ms: row.9,
            heartbeat_at_ms: row.10,
            last_worker_seq: row.11,
        },
        checkpoint,
        counts,
        raw_result_count: raw_result_count as u64,
        output_row_count: output_row_count as u64,
        site_blocks,
        last_error: row.12,
        created_at_ms: row.13,
        updated_at_ms: row.14,
        finalized_at_ms: row.15,
    })
}

pub fn get_output(conn: &Connection, run_id: &str) -> AppResult<OutputResult> {
    let (plan_hash, status): (String, String) = conn
        .query_row(
            "SELECT plan_hash, status FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| AppError::new("run_not_found", "run does not exist"))?;
    let raw_result_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM phase2_results WHERE run_id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    let mut stmt = conn.prepare(
        "SELECT item_id, input_index, page_order, row_index, business_key,
                external_id, name, payload_json
         FROM phase2_output_rows
         WHERE run_id = ?1
         ORDER BY input_index ASC, page_order ASC, row_index ASC",
    )?;
    let rows = stmt
        .query_map(params![run_id], |row| {
            let payload_json: String = row.get(7)?;
            let payload: Value = serde_json::from_str(&payload_json).map_err(|exc| {
                rusqlite::Error::FromSqlConversionFailure(
                    7,
                    rusqlite::types::Type::Text,
                    Box::new(exc),
                )
            })?;
            Ok(OutputRow {
                item_id: row.get(0)?,
                input_index: row.get::<_, i64>(1)? as u32,
                page_order: row.get::<_, i64>(2)? as u32,
                row_index: row.get::<_, i64>(3)? as u32,
                business_key: row.get(4)?,
                external_id: row.get(5)?,
                name: row.get(6)?,
                payload,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(OutputResult {
        adapter_version: ADAPTER_VERSION,
        protocol_version: PROTOCOL_VERSION,
        contract_version: CONTRACT_VERSION.to_string(),
        run_id: run_id.to_string(),
        plan_hash,
        status,
        raw_result_count: raw_result_count as u64,
        row_count: rows.len(),
        rows,
    })
}

pub fn open_and_create(
    db_path: &Path,
    plan_bytes: &[u8],
    run_id: Option<&str>,
) -> AppResult<CreateResult> {
    let mut conn = crate::db::open_db(db_path)?;
    create_run(&mut conn, plan_bytes, run_id, crate::db::now_ms())
}

pub fn query_run_events(conn: &Connection, run_id: &str) -> AppResult<Vec<(i64, String, Value)>> {
    let mut stmt = conn.prepare(
        "SELECT event_id, kind, payload_json FROM phase2_run_events
         WHERE run_id = ?1 ORDER BY event_id ASC",
    )?;
    let rows = stmt
        .query_map(params![run_id], |row| {
            let payload_json: String = row.get(2)?;
            let payload: Value = serde_json::from_str(&payload_json).map_err(|exc| {
                rusqlite::Error::FromSqlConversionFailure(
                    2,
                    rusqlite::types::Type::Text,
                    Box::new(exc),
                )
            })?;
            Ok((row.get(0)?, row.get(1)?, payload))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}