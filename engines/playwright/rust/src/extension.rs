use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Serialize;

use opensilk_phase2::contract::validate_loopback_url;
use opensilk_phase2::errors::{err, AppError, AppResult};
use opensilk_phase2::policy::{
    resolve_policy, AccelerationPolicy, CrossTaskQuota, PolicyInput, SiteAuthorization,
};

use crate::contract::{
    is_allowed_resource_type, validate_memory_source, validate_request_id, WorkerKind,
    DEFAULT_MEMORY_RECOMMENDATION, MAX_MEMORY_RECOMMENDATION, POLL_WAIT_MAX_MS,
};

fn tx_immediate(conn: &mut Connection) -> AppResult<Transaction<'_>> {
    conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(AppError::from)
}

fn truncate_error(text: &str, limit: usize) -> String {
    let cleaned: String = text
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    cleaned.chars().take(limit).collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct RunMetaView {
    pub worker_kind: String,
    pub context_target: u32,
}

#[derive(Debug, Clone)]
pub struct MemoryState {
    pub recommendation: u32,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MemoryResult {
    pub action: &'static str,
    pub run_id: String,
    pub previous_recommendation: u32,
    pub recommendation: u32,
    pub source: String,
    pub changed: bool,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone)]
pub struct ResourceRequestInput {
    pub request_id: String,
    pub attempt_id: String,
    pub item_id: String,
    pub method: String,
    pub url: String,
    pub resource_type: String,
    pub is_navigation: bool,
}

#[derive(Debug, Clone)]
pub enum ResourceDecision {
    Grant {
        site_key: String,
        in_flight_limit: u32,
        min_interval_ms: u64,
    },
    Wait {
        reason: String,
        wait_ms: u64,
    },
    Deny {
        reason: String,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct ResourceStatsView {
    pub active_leases: u64,
    pub total_requests: u64,
    pub released_requests: u64,
}

pub fn register_run_meta(
    conn: &mut Connection,
    run_id: &str,
    kind: WorkerKind,
    context_target: u32,
    now: i64,
) -> AppResult<()> {
    let tx = tx_immediate(conn)?;
    tx.execute(
        "INSERT INTO phase3_run_meta(run_id, worker_kind, context_target, created_at_ms)
         VALUES (?1, ?2, ?3, ?4)",
        params![run_id, kind.as_str(), context_target, now],
    )?;
    tx.execute(
        "INSERT INTO phase3_run_memory(run_id, recommendation, source, updated_at_ms)
         VALUES (?1, ?2, 'initial', ?3)",
        params![run_id, DEFAULT_MEMORY_RECOMMENDATION, now],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn get_run_meta(conn: &Connection, run_id: &str) -> AppResult<RunMetaView> {
    let row = conn
        .query_row(
            "SELECT worker_kind, context_target FROM phase3_run_meta WHERE run_id = ?1",
            params![run_id],
            |row| {
                Ok(RunMetaView {
                    worker_kind: row.get(0)?,
                    context_target: row.get::<_, i64>(1)? as u32,
                })
            },
        )
        .optional()?;
    row.ok_or_else(|| {
        AppError::new(
            "phase3_meta_missing",
            "run was not created through the Phase 3 adapter",
        )
    })
}

pub fn get_memory_state(conn: &Connection, run_id: &str) -> AppResult<MemoryState> {
    conn.query_row(
        "SELECT recommendation, source FROM phase3_run_memory WHERE run_id = ?1",
        params![run_id],
        |row| {
            Ok(MemoryState {
                recommendation: row.get::<_, i64>(0)? as u32,
                source: row.get(1)?,
            })
        },
    )
    .optional()
    .map_err(AppError::from)?
    .ok_or_else(|| AppError::new("run_not_found", "run does not exist"))
}

pub fn set_memory_recommendation(
    conn: &mut Connection,
    run_id: &str,
    recommendation: u32,
    source: &str,
    now: i64,
) -> AppResult<MemoryResult> {
    if recommendation > MAX_MEMORY_RECOMMENDATION {
        return err(
            "invalid_memory_recommendation",
            "recommendation must be between 0 and 16",
        );
    }
    validate_memory_source(source)?;
    let tx = tx_immediate(conn)?;
    let exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return err("run_not_found", "run does not exist");
    }
    let previous: Option<u32> = tx
        .query_row(
            "SELECT recommendation FROM phase3_run_memory WHERE run_id = ?1",
            params![run_id],
            |row| Ok(row.get::<_, i64>(0)? as u32),
        )
        .optional()?;
    let previous = previous.unwrap_or(DEFAULT_MEMORY_RECOMMENDATION);
    let changed = previous != recommendation;
    tx.execute(
        "INSERT INTO phase3_run_memory(run_id, recommendation, source, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(run_id) DO UPDATE SET
           recommendation = excluded.recommendation,
           source = excluded.source,
           updated_at_ms = excluded.updated_at_ms",
        params![run_id, recommendation, source, now],
    )?;
    if changed {
        let payload = serde_json::json!({
            "previous": previous,
            "recommendation": recommendation,
            "source": source,
            "updated_at_ms": now,
        });
        tx.execute(
            "INSERT INTO phase2_run_events(run_id, ts_ms, kind, item_id, attempt_id, seq, payload_json)
             VALUES (?1, ?2, 'memory_recommendation_changed', NULL, NULL, NULL, ?3)",
            params![run_id, now, serde_json::to_string(&payload)?],
        )?;
    }
    tx.commit()?;
    Ok(MemoryResult {
        action: "set_memory_recommendation",
        run_id: run_id.to_string(),
        previous_recommendation: previous,
        recommendation,
        source: source.to_string(),
        changed,
        updated_at_ms: now,
    })
}

pub fn active_run_work_leases(conn: &Connection, run_id: &str) -> AppResult<u32> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM phase2_site_leases WHERE run_id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    Ok(count as u32)
}

pub fn touch_worker_heartbeat(
    conn: &mut Connection,
    run_id: &str,
    worker_id: &str,
    worker_seq: u64,
    now: i64,
) -> AppResult<()> {
    let tx = tx_immediate(conn)?;
    let changed = tx.execute(
        "UPDATE phase2_runs
         SET worker_heartbeat_at_ms = ?4, last_worker_seq = ?3, updated_at_ms = ?4
         WHERE run_id = ?1 AND active_worker_id = ?2 AND status = 'running'",
        params![run_id, worker_id, worker_seq as i64, now],
    )?;
    if changed != 1 {
        return err("worker_not_active", "worker is not active for this run");
    }
    tx.commit()?;
    Ok(())
}

fn load_site_authorization(
    conn: &Connection,
    site_key: &str,
) -> AppResult<Option<SiteAuthorization>> {
    conn.query_row(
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
    .optional()
    .map_err(AppError::from)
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

pub fn acquire_resource(
    conn: &mut Connection,
    run_id: &str,
    worker_id: &str,
    input: &ResourceRequestInput,
    now: i64,
) -> AppResult<ResourceDecision> {
    validate_request_id(&input.request_id)?;
    if input.method != "GET" {
        return Ok(ResourceDecision::Deny {
            reason: "method_not_get".to_string(),
        });
    }
    if !is_allowed_resource_type(&input.resource_type) {
        return Ok(ResourceDecision::Deny {
            reason: "resource_type_not_allowed".to_string(),
        });
    }
    if input.url.chars().count() > crate::contract::MAX_RESOURCE_URL_CHARS {
        return Ok(ResourceDecision::Deny {
            reason: "invalid_or_remote_url".to_string(),
        });
    }

    let tx = tx_immediate(conn)?;
    let run: Option<(String, Option<String>, u32)> = tx
        .query_row(
            "SELECT status, active_worker_id, requested_concurrency
             FROM phase2_runs WHERE run_id = ?1",
            params![run_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get::<_, i64>(2)? as u32,
                ))
            },
        )
        .optional()?;
    let Some((status, active_worker, requested_concurrency)) = run else {
        return err("run_not_found", "run does not exist");
    };
    if status != "running" || active_worker.as_deref() != Some(worker_id) {
        return Ok(ResourceDecision::Deny {
            reason: "worker_not_active".to_string(),
        });
    }

    let item: Option<(String, String, String, Option<String>, String)> = tx
        .query_row(
            "SELECT a.item_id, a.state, i.state, i.current_attempt_id, i.url
             FROM phase2_attempts a
             JOIN phase2_items i ON i.run_id = a.run_id AND i.item_id = a.item_id
             WHERE a.run_id = ?1 AND a.attempt_id = ?2",
            params![run_id, input.attempt_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()?;
    let Some((item_id, attempt_state, item_state, current_attempt, item_url)) = item else {
        return Ok(ResourceDecision::Deny {
            reason: "unknown_attempt".to_string(),
        });
    };
    if item_id != input.item_id
        || attempt_state != "leased"
        || item_state != "leased"
        || current_attempt.as_deref() != Some(input.attempt_id.as_str())
    {
        return Ok(ResourceDecision::Deny {
            reason: "attempt_not_active".to_string(),
        });
    }
    let item_site_key: String = tx.query_row(
        "SELECT site_key FROM phase2_items WHERE run_id = ?1 AND item_id = ?2",
        params![run_id, item_id],
        |row| row.get(0),
    )?;
    let canonical_site = match validate_loopback_url(&input.url) {
        Ok(site) => site,
        Err(_) => {
            return Ok(ResourceDecision::Deny {
                reason: "invalid_or_remote_url".to_string(),
            });
        }
    };
    if canonical_site != item_site_key {
        return Ok(ResourceDecision::Deny {
            reason: "site_origin_mismatch".to_string(),
        });
    }
    if input.is_navigation && input.url != item_url {
        return Ok(ResourceDecision::Deny {
            reason: "unauthorized_navigation".to_string(),
        });
    }

    let existing: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM phase3_resource_leases WHERE run_id = ?1 AND request_id = ?2",
            params![run_id, input.request_id],
            |row| row.get(0),
        )
        .optional()?;
    if existing.is_some() {
        return Ok(ResourceDecision::Deny {
            reason: "duplicate_request_id".to_string(),
        });
    }

    let auth = load_site_authorization(&tx, &item_site_key)?;
    let cross = load_cross_task_quota(&tx, &item_site_key)?;
    let accel = load_acceleration_policy(&tx, run_id)?;
    let policy = resolve_policy(&PolicyInput {
        requested_concurrency,
        site_authorization: auth,
        cross_task_quota: cross,
        acceleration: accel,
    })?;

    if policy.min_interval_ms > 0 {
        let last_start: Option<i64> = tx
            .query_row(
                "SELECT last_start_ms FROM phase2_site_dispatch WHERE site_key = ?1",
                params![item_site_key],
                |row| row.get::<_, Option<i64>>(0),
            )
            .optional()?
            .flatten();
        if let Some(last_start) = last_start {
            let elapsed = now.saturating_sub(last_start).max(0) as u64;
            if elapsed < policy.min_interval_ms {
                let remaining = policy.min_interval_ms - elapsed;
                return Ok(ResourceDecision::Wait {
                    reason: "quota_interval".to_string(),
                    wait_ms: remaining.clamp(1, POLL_WAIT_MAX_MS),
                });
            }
        }
    }

    let active_browser_resources: i64 = tx.query_row(
        "SELECT COUNT(*)
         FROM phase3_resource_leases rl
         JOIN phase2_runs r ON r.run_id = rl.run_id AND r.status = 'running'
         JOIN phase2_attempts a ON a.attempt_id = rl.attempt_id AND a.state = 'leased'
         WHERE rl.site_key = ?1",
        params![item_site_key],
        |row| row.get(0),
    )?;
    let active_http_leases: i64 = tx.query_row(
        "SELECT COUNT(*)
         FROM phase2_site_leases l
         JOIN phase2_runs r ON r.run_id = l.run_id AND r.status = 'running'
         LEFT JOIN phase3_run_meta m ON m.run_id = r.run_id
         WHERE l.site_key = ?1 AND COALESCE(m.worker_kind, 'http') <> 'browser'",
        params![item_site_key],
        |row| row.get(0),
    )?;
    if (active_browser_resources + active_http_leases) as u32 >= policy.in_flight_limit {
        return Ok(ResourceDecision::Wait {
            reason: "quota_in_flight".to_string(),
            wait_ms: 20,
        });
    }

    let input_index: u32 = tx.query_row(
        "SELECT input_index FROM phase2_items WHERE run_id = ?1 AND item_id = ?2",
        params![run_id, input.item_id],
        |row| Ok(row.get::<_, i64>(0)? as u32),
    )?;
    tx.execute(
        "INSERT INTO phase3_resource_leases(
           run_id, request_id, worker_id, attempt_id, item_id, site_key,
           request_url, resource_type, is_navigation, acquired_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            run_id,
            input.request_id,
            worker_id,
            input.attempt_id,
            input.item_id,
            item_site_key,
            input.url,
            input.resource_type,
            if input.is_navigation { 1 } else { 0 },
            now
        ],
    )?;
    tx.execute(
        "INSERT INTO phase3_resource_requests(
           request_id, run_id, worker_id, attempt_id, item_id, site_key,
           request_url, resource_type, is_navigation, authorized_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            input.request_id,
            run_id,
            worker_id,
            input.attempt_id,
            input.item_id,
            item_site_key,
            input.url,
            input.resource_type,
            if input.is_navigation { 1 } else { 0 },
            now
        ],
    )?;
    let previous_grant_seq: i64 = tx
        .query_row(
            "SELECT grant_seq FROM phase2_site_dispatch WHERE site_key = ?1",
            params![item_site_key],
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
        params![item_site_key, now, grant_seq],
    )?;
    tx.execute(
        "INSERT INTO phase2_run_site_state(
           run_id, site_key, last_grant_seq, last_grant_at_ms, last_grant_input_index
         ) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(run_id, site_key) DO UPDATE SET
           last_grant_seq = excluded.last_grant_seq,
           last_grant_at_ms = excluded.last_grant_at_ms,
           last_grant_input_index = excluded.last_grant_input_index",
        params![run_id, item_site_key, grant_seq, now, input_index],
    )?;
    tx.commit()?;
    Ok(ResourceDecision::Grant {
        site_key: item_site_key,
        in_flight_limit: policy.in_flight_limit,
        min_interval_ms: policy.min_interval_ms,
    })
}

pub fn release_resource(
    conn: &mut Connection,
    run_id: &str,
    worker_id: &str,
    request_id: &str,
    now: i64,
) -> AppResult<bool> {
    validate_request_id(request_id)?;
    let tx = tx_immediate(conn)?;
    let changed = tx.execute(
        "DELETE FROM phase3_resource_leases
         WHERE run_id = ?1 AND worker_id = ?2 AND request_id = ?3",
        params![run_id, worker_id, request_id],
    )?;
    tx.execute(
        "UPDATE phase3_resource_requests
         SET released_at_ms = COALESCE(released_at_ms, ?4),
             release_reason = COALESCE(release_reason, 'released')
         WHERE run_id = ?1 AND worker_id = ?2 AND request_id = ?3
           AND released_at_ms IS NULL",
        params![run_id, worker_id, request_id, now],
    )?;
    tx.commit()?;
    Ok(changed > 0)
}

pub fn release_attempt_resources(
    conn: &mut Connection,
    run_id: &str,
    attempt_id: &str,
    now: i64,
    reason: &str,
) -> AppResult<u64> {
    let tx = tx_immediate(conn)?;
    let active: i64 = tx.query_row(
        "SELECT COUNT(*) FROM phase3_resource_leases WHERE run_id = ?1 AND attempt_id = ?2",
        params![run_id, attempt_id],
        |row| row.get(0),
    )?;
    tx.execute(
        "UPDATE phase3_resource_requests
         SET released_at_ms = COALESCE(released_at_ms, ?3),
             release_reason = COALESCE(release_reason, ?4)
         WHERE run_id = ?1 AND attempt_id = ?2 AND released_at_ms IS NULL",
        params![run_id, attempt_id, now, truncate_error(reason, 64)],
    )?;
    tx.execute(
        "DELETE FROM phase3_resource_leases WHERE run_id = ?1 AND attempt_id = ?2",
        params![run_id, attempt_id],
    )?;
    tx.commit()?;
    Ok(active.max(0) as u64)
}

pub fn release_run_resources(
    conn: &mut Connection,
    run_id: &str,
    now: i64,
    reason: &str,
) -> AppResult<u64> {
    let tx = tx_immediate(conn)?;
    let active: i64 = tx.query_row(
        "SELECT COUNT(*) FROM phase3_resource_leases WHERE run_id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    tx.execute(
        "UPDATE phase3_resource_requests
         SET released_at_ms = COALESCE(released_at_ms, ?2),
             release_reason = COALESCE(release_reason, ?3)
         WHERE run_id = ?1 AND released_at_ms IS NULL",
        params![run_id, now, truncate_error(reason, 64)],
    )?;
    tx.execute(
        "DELETE FROM phase3_resource_leases WHERE run_id = ?1",
        params![run_id],
    )?;
    tx.commit()?;
    Ok(active.max(0) as u64)
}

pub fn resource_stats(conn: &Connection, run_id: &str) -> AppResult<ResourceStatsView> {
    let active_leases: i64 = conn.query_row(
        "SELECT COUNT(*) FROM phase3_resource_leases WHERE run_id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    let total_requests: i64 = conn.query_row(
        "SELECT COUNT(*) FROM phase3_resource_requests WHERE run_id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    let released_requests: i64 = conn.query_row(
        "SELECT COUNT(*) FROM phase3_resource_requests
         WHERE run_id = ?1 AND released_at_ms IS NOT NULL",
        params![run_id],
        |row| row.get(0),
    )?;
    Ok(ResourceStatsView {
        active_leases: active_leases.max(0) as u64,
        total_requests: total_requests.max(0) as u64,
        released_requests: released_requests.max(0) as u64,
    })
}