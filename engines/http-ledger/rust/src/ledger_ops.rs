//! Ledger claim, atomic commit, control, and finalization operations.

use std::collections::BTreeMap;

use rusqlite::{params, OptionalExtension};
use serde_json::json;

use crate::errors::Phase1Error;
use crate::ledger::{
    event, load_attempt, normalize_rows, rejection_reason, require_run, truncated_preview,
    unresolved_blocks, ClaimOutcome, Claimed, CommitResult, Ledger, NewRow, PendingItem,
};
use crate::models::Plan;
use crate::policy::{resolve_policy, CrossTaskQuota};

impl Ledger {
    pub fn claim_next(
        &mut self,
        run_id: &str,
        memory_recommendation: u32,
        now_ms: i64,
    ) -> Result<ClaimOutcome, Phase1Error> {
        if memory_recommendation > 16 {
            return Err(Phase1Error::Policy(
                "memory_recommendation must be an integer between 0 and 16".into(),
            ));
        }
        self.with_tx(|tx| {
            let run = require_run(tx, run_id)?;
            if run.cancel_requested || run.status == "cancelled" {
                return Ok(ClaimOutcome::Stop {
                    reason: "cancelled".into(),
                });
            }
            if run.pause_requested || run.status == "paused" {
                return Ok(ClaimOutcome::Stop {
                    reason: "paused".into(),
                });
            }
            if matches!(
                run.status.as_str(),
                "completed" | "completed_with_failures" | "blocked_needs_human"
            ) {
                return Ok(ClaimOutcome::Stop {
                    reason: run.status,
                });
            }
            if !matches!(run.status.as_str(), "ready" | "running") {
                return Ok(ClaimOutcome::Stop {
                    reason: run.status,
                });
            }
            let plan = Plan::from_json(&run.plan_json).map_err(|err| {
                Phase1Error::InvalidState(format!("stored frozen plan is invalid: {err}"))
            })?;
            let pending: Vec<PendingItem> = {
                let mut stmt = tx.prepare(
                    "SELECT item_id, input_index, url, site_key FROM phase1_items
                     WHERE run_id = ?1 AND state = 'pending' ORDER BY input_index",
                )?;
                let mapped = stmt.query_map(params![run_id], |row| {
                    Ok(PendingItem {
                        item_id: row.get(0)?,
                        input_index: row.get(1)?,
                        url: row.get(2)?,
                        site_key: row.get(3)?,
                    })
                })?;
                mapped.collect::<Result<Vec<_>, _>>()?
            };
            if pending.is_empty() {
                return Ok(ClaimOutcome::Stop {
                    reason: "no_pending".into(),
                });
            }
            let unresolved = unresolved_blocks(tx)?;
            if pending
                .iter()
                .all(|item| unresolved.contains(&item.site_key))
            {
                return Ok(ClaimOutcome::Stop {
                    reason: "site_blocked".into(),
                });
            }
            let run_cap = run
                .requested_concurrency
                .min(memory_recommendation);
            if run_cap == 0 {
                return Ok(ClaimOutcome::Wait {
                    reason: "memory_pressure",
                    retry_after_ms: None,
                });
            }
            let active_run: i64 = tx.query_row(
                "SELECT COUNT(*) FROM phase1_site_leases WHERE run_id = ?1",
                params![run_id],
                |row| row.get(0),
            )?;
            if active_run >= i64::from(run_cap) {
                return Ok(ClaimOutcome::Wait {
                    reason: "quota",
                    retry_after_ms: None,
                });
            }
            let cross_quotas: BTreeMap<String, CrossTaskQuota> = {
                let mut stmt = tx.prepare(
                    "SELECT site_key, max_in_flight, min_interval_ms FROM phase1_site_quotas",
                )?;
                let mapped = stmt.query_map([], |row| {
                    let site_key: String = row.get(0)?;
                    let max_in_flight: i64 = row.get(1)?;
                    let min_interval_ms: i64 = row.get(2)?;
                    Ok((
                        site_key,
                        CrossTaskQuota {
                            max_in_flight: max_in_flight as u32,
                            min_interval_ms,
                        },
                    ))
                })?;
                mapped.collect::<Result<BTreeMap<_, _>, _>>()?
            };
            let mut wait_untils: Vec<i64> = Vec::new();
            let mut saw_positive_policy = false;
            for item in &pending {
                if unresolved.contains(&item.site_key) {
                    continue;
                }
                let decision = resolve_policy(
                    run.requested_concurrency,
                    plan.site_rule(&item.site_key),
                    cross_quotas.get(&item.site_key),
                    memory_recommendation,
                    run.acceleration_enabled,
                )
                .map_err(|err| {
                    Phase1Error::InvalidState(format!("stored plan policy is invalid: {err}"))
                })?;
                if decision.in_flight_limit == 0 {
                    continue;
                }
                saw_positive_policy = true;
                let active_site: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM phase1_site_leases WHERE site_key = ?1",
                    params![item.site_key],
                    |row| row.get(0),
                )?;
                if active_site >= i64::from(decision.in_flight_limit) {
                    continue;
                }
                let last_start: Option<i64> = tx
                    .query_row(
                        "SELECT last_start_ms FROM phase1_site_dispatch WHERE site_key = ?1",
                        params![item.site_key],
                        |row| row.get(0),
                    )
                    .optional()?
                    .flatten();
                if let Some(last) = last_start {
                    let ready_at = last + decision.min_interval_ms;
                    if now_ms < ready_at {
                        wait_untils.push(ready_at);
                        continue;
                    }
                }
                let attempt_no: i64 = tx.query_row(
                    "SELECT COALESCE(MAX(attempt_no), 0) + 1 FROM phase1_attempts
                     WHERE run_id = ?1 AND item_id = ?2",
                    params![run_id, item.item_id],
                    |row| row.get(0),
                )?;
                let attempt_id = format!("{run_id}/{}#{attempt_no}", item.item_id);
                let lease_id = format!("lease:{attempt_id}");
                tx.execute(
                    "UPDATE phase1_items
                     SET state = 'leased', current_attempt_id = ?1, updated_at_ms = ?2
                     WHERE run_id = ?3 AND item_id = ?4 AND state = 'pending'",
                    params![attempt_id, now_ms, run_id, item.item_id],
                )?;
                tx.execute(
                    "INSERT INTO phase1_attempts
                       (attempt_id, run_id, item_id, attempt_no, state, claimed_at_ms)
                     VALUES (?1, ?2, ?3, ?4, 'leased', ?5)",
                    params![attempt_id, run_id, item.item_id, attempt_no, now_ms],
                )?;
                tx.execute(
                    "INSERT INTO phase1_site_leases
                       (lease_id, site_key, run_id, item_id, attempt_id, acquired_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        lease_id,
                        item.site_key,
                        run_id,
                        item.item_id,
                        attempt_id,
                        now_ms
                    ],
                )?;
                tx.execute(
                    "INSERT INTO phase1_site_dispatch(site_key, last_start_ms, updated_at_ms)
                     VALUES (?1, ?2, ?2)
                     ON CONFLICT(site_key) DO UPDATE SET
                       last_start_ms = excluded.last_start_ms,
                       updated_at_ms = excluded.updated_at_ms",
                    params![item.site_key, now_ms],
                )?;
                event(
                    tx,
                    run_id,
                    "claimed",
                    now_ms,
                    Some(&item.item_id),
                    Some(&attempt_id),
                    &json!({
                        "site_key": item.site_key,
                        "input_index": item.input_index,
                        "attempt_no": attempt_no,
                        "policy": &decision,
                    }),
                )?;
                tx.execute(
                    "UPDATE phase1_runs SET updated_at_ms = ?1 WHERE run_id = ?2",
                    params![now_ms, run_id],
                )?;
                return Ok(ClaimOutcome::Claimed(Claimed {
                    run_id: run_id.to_owned(),
                    item_id: item.item_id.clone(),
                    input_index: item.input_index,
                    attempt_id,
                    attempt_no,
                    site_key: item.site_key.clone(),
                    url: item.url.clone(),
                    policy: decision,
                }));
            }
            if !saw_positive_policy {
                return Ok(ClaimOutcome::Wait {
                    reason: "memory_pressure",
                    retry_after_ms: None,
                });
            }
            let retry_after_ms = wait_untils
                .iter()
                .min()
                .map(|ready_at| (ready_at - now_ms).max(0));
            Ok(ClaimOutcome::Wait {
                reason: "quota",
                retry_after_ms,
            })
        })
    }

    pub fn commit_success(
        &mut self,
        attempt_id: &str,
        status_code: u16,
        content_hash: &str,
        rows: &[NewRow],
        now_ms: i64,
    ) -> Result<CommitResult, Phase1Error> {
        if !(100..=599).contains(&status_code) {
            return Err(Phase1Error::Invalid(
                "status_code must be 100..599".into(),
            ));
        }
        if content_hash.is_empty() {
            return Err(Phase1Error::Invalid(
                "content_hash must be a non-empty string".into(),
            ));
        }
        let normalized = normalize_rows(rows)?;
        self.with_tx(|tx| {
            let attempt = load_attempt(tx, attempt_id)?;
            if let Some(reason) = rejection_reason(attempt.as_ref(), attempt_id) {
                return Ok(CommitResult {
                    accepted: false,
                    ack: false,
                    reason,
                    attempt_id: attempt_id.to_owned(),
                    committed_rows: 0,
                });
            }
            let ctx = attempt.expect("checked by rejection_reason");
            tx.execute(
                "UPDATE phase1_attempts
                 SET state = 'committed', completed_at_ms = ?1, http_status = ?2,
                     result_count = ?3, content_hash = ?4,
                     error_code = NULL, error_message = NULL
                 WHERE attempt_id = ?5 AND state = 'leased'",
                params![
                    now_ms,
                    i64::from(status_code),
                    normalized.len() as i64,
                    content_hash,
                    attempt_id
                ],
            )?;
            for row in &normalized {
                tx.execute(
                    "INSERT INTO phase1_results
                       (run_id, item_id, attempt_id, input_index, page_order,
                        row_index, business_key, external_id, name, payload_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![
                        ctx.run_id,
                        ctx.item_id,
                        attempt_id,
                        ctx.input_index,
                        row.page_order,
                        row.row_index,
                        row.business_key,
                        row.external_id,
                        row.name,
                        row.payload_json,
                    ],
                )?;
            }
            tx.execute(
                "UPDATE phase1_items
                 SET state = 'committed', updated_at_ms = ?1
                 WHERE run_id = ?2 AND item_id = ?3 AND state = 'leased'
                   AND current_attempt_id = ?4",
                params![now_ms, ctx.run_id, ctx.item_id, attempt_id],
            )?;
            tx.execute(
                "DELETE FROM phase1_site_leases WHERE attempt_id = ?1",
                params![attempt_id],
            )?;
            event(
                tx,
                &ctx.run_id,
                "item_committed",
                now_ms,
                Some(&ctx.item_id),
                Some(attempt_id),
                &json!({
                    "http_status": status_code,
                    "result_count": normalized.len(),
                    "content_hash": content_hash,
                }),
            )?;
            tx.execute(
                "UPDATE phase1_runs SET updated_at_ms = ?1 WHERE run_id = ?2",
                params![now_ms, ctx.run_id],
            )?;
            Ok(CommitResult {
                accepted: true,
                ack: true,
                reason: "committed".into(),
                attempt_id: attempt_id.to_owned(),
                committed_rows: normalized.len() as i64,
            })
        })
    }

    pub fn commit_failure(
        &mut self,
        attempt_id: &str,
        kind: &str,
        code: &str,
        message: &str,
        http_status: Option<u16>,
        body_preview: &str,
        content_hash: Option<&str>,
        now_ms: i64,
    ) -> Result<CommitResult, Phase1Error> {
        if kind.is_empty() || code.is_empty() || message.is_empty() {
            return Err(Phase1Error::Invalid(
                "kind, code and message must be non-empty strings".into(),
            ));
        }
        if matches!(http_status, Some(status) if !(100..=599).contains(&status)) {
            return Err(Phase1Error::Invalid(
                "http_status must be null or 100..599".into(),
            ));
        }
        let preview = truncated_preview(body_preview);
        self.with_tx(|tx| {
            let attempt = load_attempt(tx, attempt_id)?;
            if let Some(reason) = rejection_reason(attempt.as_ref(), attempt_id) {
                return Ok(CommitResult {
                    accepted: false,
                    ack: false,
                    reason,
                    attempt_id: attempt_id.to_owned(),
                    committed_rows: 0,
                });
            }
            let ctx = attempt.expect("checked by rejection_reason");
            tx.execute(
                "UPDATE phase1_attempts
                 SET state = 'failed', completed_at_ms = ?1, http_status = ?2,
                     result_count = 0, content_hash = ?3, error_code = ?4,
                     error_message = ?5
                 WHERE attempt_id = ?6 AND state = 'leased'",
                params![
                    now_ms,
                    http_status.map(i64::from),
                    content_hash,
                    code,
                    message,
                    attempt_id
                ],
            )?;
            tx.execute(
                "UPDATE phase1_items
                 SET state = 'failed', updated_at_ms = ?1
                 WHERE run_id = ?2 AND item_id = ?3 AND state = 'leased'
                   AND current_attempt_id = ?4",
                params![now_ms, ctx.run_id, ctx.item_id, attempt_id],
            )?;
            tx.execute(
                "DELETE FROM phase1_site_leases WHERE attempt_id = ?1",
                params![attempt_id],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO phase1_failures
                   (run_id, item_id, attempt_id, input_index, kind, http_status,
                    code, message, body_preview, headers_json, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '{}', ?10)",
                params![
                    ctx.run_id,
                    ctx.item_id,
                    attempt_id,
                    ctx.input_index,
                    kind,
                    http_status.map(i64::from),
                    code,
                    message,
                    preview,
                    now_ms
                ],
            )?;
            event(
                tx,
                &ctx.run_id,
                "item_failed",
                now_ms,
                Some(&ctx.item_id),
                Some(attempt_id),
                &json!({
                    "kind": kind,
                    "code": code,
                    "http_status": http_status,
                    "message": message.chars().take(512).collect::<String>(),
                }),
            )?;
            tx.execute(
                "UPDATE phase1_runs SET updated_at_ms = ?1 WHERE run_id = ?2",
                params![now_ms, ctx.run_id],
            )?;
            Ok(CommitResult {
                accepted: true,
                ack: true,
                reason: "failed_recorded".into(),
                attempt_id: attempt_id.to_owned(),
                committed_rows: 0,
            })
        })
    }

    pub fn commit_access_block(
        &mut self,
        attempt_id: &str,
        reason: &str,
        http_status: u16,
        body_preview: &str,
        content_hash: Option<&str>,
        now_ms: i64,
    ) -> Result<CommitResult, Phase1Error> {
        if reason.is_empty() {
            return Err(Phase1Error::Invalid(
                "reason must be a non-empty string".into(),
            ));
        }
        if !(100..=599).contains(&http_status) {
            return Err(Phase1Error::Invalid("http_status must be 100..599".into()));
        }
        let preview = truncated_preview(body_preview);
        self.with_tx(|tx| {
            let attempt = load_attempt(tx, attempt_id)?;
            if let Some(reason_code) = rejection_reason(attempt.as_ref(), attempt_id) {
                return Ok(CommitResult {
                    accepted: false,
                    ack: false,
                    reason: reason_code,
                    attempt_id: attempt_id.to_owned(),
                    committed_rows: 0,
                });
            }
            let ctx = attempt.expect("checked by rejection_reason");
            tx.execute(
                "UPDATE phase1_attempts
                 SET state = 'blocked', completed_at_ms = ?1, http_status = ?2,
                     result_count = 0, content_hash = ?3, error_code = ?4,
                     error_message = ?5
                 WHERE attempt_id = ?6 AND state = 'leased'",
                params![
                    now_ms,
                    i64::from(http_status),
                    content_hash,
                    reason,
                    format!("access control stop: {reason}"),
                    attempt_id
                ],
            )?;
            tx.execute(
                "UPDATE phase1_items
                 SET state = 'needs_human', updated_at_ms = ?1
                 WHERE run_id = ?2 AND item_id = ?3 AND state = 'leased'
                   AND current_attempt_id = ?4",
                params![now_ms, ctx.run_id, ctx.item_id, attempt_id],
            )?;
            tx.execute(
                "DELETE FROM phase1_site_leases WHERE attempt_id = ?1",
                params![attempt_id],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO phase1_failures
                   (run_id, item_id, attempt_id, input_index, kind, http_status,
                    code, message, body_preview, headers_json, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, 'access_block', ?5, ?6, ?7, ?8, '{}', ?9)",
                params![
                    ctx.run_id,
                    ctx.item_id,
                    attempt_id,
                    ctx.input_index,
                    i64::from(http_status),
                    reason,
                    format!("access control stop: {reason}; manual handling required"),
                    preview,
                    now_ms
                ],
            )?;
            let existing: Option<Option<i64>> = tx
                .query_row(
                    "SELECT resolved_at_ms FROM phase1_site_blocks WHERE site_key = ?1",
                    params![ctx.site_key],
                    |row| row.get(0),
                )
                .optional()?;
            match existing {
                None => {
                    tx.execute(
                        "INSERT INTO phase1_site_blocks
                           (site_key, run_id, item_id, attempt_id, reason, http_status,
                            body_preview, created_at_ms)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                        params![
                            ctx.site_key,
                            ctx.run_id,
                            ctx.item_id,
                            attempt_id,
                            reason,
                            i64::from(http_status),
                            preview,
                            now_ms
                        ],
                    )?;
                }
                Some(Some(_)) => {
                    tx.execute(
                        "UPDATE phase1_site_blocks
                         SET run_id = ?1, item_id = ?2, attempt_id = ?3, reason = ?4,
                             http_status = ?5, body_preview = ?6, created_at_ms = ?7,
                             resolved_at_ms = NULL, resolved_note = NULL
                         WHERE site_key = ?8",
                        params![
                            ctx.run_id,
                            ctx.item_id,
                            attempt_id,
                            reason,
                            i64::from(http_status),
                            preview,
                            now_ms,
                            ctx.site_key
                        ],
                    )?;
                }
                Some(None) => {}
            }
            event(
                tx,
                &ctx.run_id,
                "access_blocked",
                now_ms,
                Some(&ctx.item_id),
                Some(attempt_id),
                &json!({
                    "site_key": ctx.site_key,
                    "reason": reason,
                    "http_status": http_status,
                }),
            )?;
            tx.execute(
                "UPDATE phase1_runs SET updated_at_ms = ?1 WHERE run_id = ?2",
                params![now_ms, ctx.run_id],
            )?;
            Ok(CommitResult {
                accepted: true,
                ack: true,
                reason: "access_blocked".into(),
                attempt_id: attempt_id.to_owned(),
                committed_rows: 0,
            })
        })
    }
}
