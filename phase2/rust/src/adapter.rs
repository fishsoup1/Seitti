use std::path::PathBuf;
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::contract::{
    ADAPTER_VERSION, CONTRACT_VERSION, PROTOCOL_VERSION, SCHEMA_VERSION,
};
use crate::db::{now_ms, open_db};
use crate::errors::AppResult;
use crate::ledger::{
    authorize_site, bind_worker_pid, cancel_run, claim_next, commit_result, create_run,
    finish_worker_exit, get_output, get_status, mark_disk_error, pause_run, recover_worker_exit,
    reserve_start, resolve_site_block, resume_run, set_cross_task_quota, stop_acceleration,
    ClaimOutcome, CountsView, ReserveOutcome, StartConfig,
};
use crate::process::{ChildOptions, PipeEvent, WorkerProcess};
use crate::protocol::{
    encode_outbound, parse_inbound_line, CommitAckMessage, ControlMessage, HelloMessage,
    InboundMessage, WaitMessage, WorkMessage, WorkerExitMessage, WorkerStats,
};

#[derive(Debug, Clone)]
pub struct StartOptions {
    pub db_path: PathBuf,
    pub run_id: String,
    pub child: ChildOptions,
    pub idle_timeout_ms: u64,
    pub shutdown_grace_ms: u64,
    pub stale_worker_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct StartResult {
    pub adapter_version: u32,
    pub protocol_version: u32,
    pub contract_version: String,
    pub schema_version: i64,
    pub started: bool,
    pub run_id: String,
    pub plan_hash: Option<String>,
    pub worker_id: Option<String>,
    pub worker_epoch: Option<u32>,
    pub worker_pid: Option<u32>,
    pub crawler_count: u32,
    pub child_exited: bool,
    pub reaped: bool,
    pub forced_termination: bool,
    pub exit_code: Option<i32>,
    pub adapter_exit_code: i32,
    pub outcome: String,
    pub status: String,
    pub stop_reason: Option<String>,
    pub fault: Option<String>,
    pub recovered_items: Option<u32>,
    pub checkpoint_seq: u64,
    pub counts: CountsView,
    pub worker_stats: Option<WorkerStats>,
    pub late_duplicate_rejections: u64,
    pub worker_stderr_tail: Option<String>,
}

fn send_message<T: Serialize>(process: &mut WorkerProcess, message: &T) -> AppResult<()> {
    let line = encode_outbound(message)?;
    process.send_line(&line)
}

fn is_protocol_error_code(code: &str) -> bool {
    matches!(
        code,
        "protocol_error" | "message_too_large" | "worker_pipe_closed"
    )
}

pub fn start_run(options: StartOptions) -> AppResult<(StartResult, i32)> {
    let mut conn = open_db(&options.db_path)?;
    let reserve = reserve_start(
        &mut conn,
        &options.run_id,
        options.stale_worker_ms,
        now_ms(),
    )?;
    let config: StartConfig = match reserve {
        ReserveOutcome::NotStarted { reason, status } => {
            let view = get_status(&conn, &options.run_id)?;
            let result = StartResult {
                adapter_version: ADAPTER_VERSION,
                protocol_version: PROTOCOL_VERSION,
                contract_version: CONTRACT_VERSION.to_string(),
                schema_version: SCHEMA_VERSION,
                started: false,
                run_id: options.run_id.clone(),
                plan_hash: Some(view.plan_hash.clone()),
                worker_id: None,
                worker_epoch: None,
                worker_pid: None,
                crawler_count: 0,
                child_exited: false,
                reaped: false,
                forced_termination: false,
                exit_code: None,
                adapter_exit_code: 0,
                outcome: reason.clone(),
                status,
                stop_reason: Some(reason),
                fault: options.child.demo_fault.clone(),
                recovered_items: None,
                checkpoint_seq: view.checkpoint.checkpoint_seq,
                counts: view.counts,
                worker_stats: None,
                late_duplicate_rejections: 0,
                worker_stderr_tail: None,
            };
            return Ok((result, 0));
        }
        ReserveOutcome::Start(config) => config,
    };

    let mut process = match WorkerProcess::spawn(&options.child) {
        Ok(process) => process,
        Err(exc) => {
            let _ = recover_worker_exit(
                &mut conn,
                &config.run_id,
                &config.worker_id,
                -1,
                "spawn_failed",
                Some(&exc.message),
                now_ms(),
            );
            return Err(exc);
        }
    };
    let worker_pid = process.pid();
    if let Err(exc) = bind_worker_pid(
        &conn,
        &config.run_id,
        &config.worker_id,
        worker_pid,
        now_ms(),
    ) {
        let _ = process.wait_or_terminate(Duration::from_millis(options.shutdown_grace_ms));
        let _ = recover_worker_exit(
            &mut conn,
            &config.run_id,
            &config.worker_id,
            -1,
            "pid_bind_failed",
            Some(&exc.message),
            now_ms(),
        );
        return Err(exc);
    }

    let hello = HelloMessage::new(
        config.run_id.clone(),
        config.worker_id.clone(),
        config.plan_hash.clone(),
        config.flow_version.clone(),
        config.requested_concurrency,
    );
    if let Err(exc) = send_message(&mut process, &hello) {
        let info = process.wait_or_terminate(Duration::from_millis(options.shutdown_grace_ms))?;
        let _ = recover_worker_exit(
            &mut conn,
            &config.run_id,
            &config.worker_id,
            info.exit_code.unwrap_or(-1),
            "hello_send_failed",
            Some(&exc.message),
            now_ms(),
        );
        return Err(exc);
    }

    let idle_timeout = Duration::from_millis(options.idle_timeout_ms.max(50));
    let shutdown_grace = Duration::from_millis(options.shutdown_grace_ms.max(50));
    let mut last_seq: Option<u64> = None;
    let mut saw_ready = false;
    let mut exit_message: Option<WorkerExitMessage> = None;
    let mut protocol_failure: Option<String> = None;
    let mut disk_failure: Option<String> = None;
    let mut last_activity = Instant::now();

    'protocol: loop {
        let elapsed = last_activity.elapsed();
        if elapsed >= idle_timeout {
            protocol_failure = None;
            break;
        }
        let wait_for = idle_timeout.saturating_sub(elapsed);
        let event = match process.recv_timeout(wait_for) {
            Ok(event) => event,
            Err(RecvTimeoutError::Timeout) => {
                // Timeout is handled after the loop via a dedicated sentinel.
                protocol_failure = Some("__worker_timeout__".to_string());
                break;
            }
            Err(RecvTimeoutError::Disconnected) => PipeEvent::Eof,
        };
        match event {
            PipeEvent::Line(line) => {
                last_activity = Instant::now();
                let inbound = match parse_inbound_line(&line) {
                    Ok(inbound) => inbound,
                    Err(exc) => {
                        protocol_failure = Some(format!("{}: {}", exc.code, exc.message));
                        break;
                    }
                };
                match inbound {
                    InboundMessage::Ready(msg) => {
                        if saw_ready
                            || last_seq.is_some()
                            || msg.protocol_version != PROTOCOL_VERSION
                            || msg.run_id != config.run_id
                            || msg.worker_id != config.worker_id
                            || msg.seq != 0
                            || msg.crawler_count != 1
                        {
                            protocol_failure = Some("invalid_ready_message".to_string());
                            break;
                        }
                        saw_ready = true;
                        last_seq = Some(0);
                    }
                    InboundMessage::RequestWork(msg) => {
                        if !saw_ready
                            || msg.protocol_version != PROTOCOL_VERSION
                            || msg.run_id != config.run_id
                            || msg.worker_id != config.worker_id
                            || Some(msg.seq) != last_seq.map(|seq| seq + 1)
                        {
                            protocol_failure = Some("invalid_request_work_sequence_or_identity".to_string());
                            break;
                        }
                        last_seq = Some(msg.seq);
                        let claim = match claim_next(
                            &mut conn,
                            &config.run_id,
                            &config.worker_id,
                            msg.seq,
                            now_ms(),
                        ) {
                            Ok(claim) => claim,
                            Err(exc) => {
                                let detail = format!("{}: {}", exc.code, exc.message);
                                let _ = mark_disk_error(
                                    &mut conn,
                                    &config.run_id,
                                    &config.worker_id,
                                    &detail,
                                    now_ms(),
                                );
                                let _ = send_message(
                                    &mut process,
                                    &ControlMessage::new(
                                        config.run_id.clone(),
                                        msg.seq,
                                        "disk_error",
                                        crate::ledger::truncate_for_error(&detail),
                                    ),
                                );
                                disk_failure = Some(detail);
                                break;
                            }
                        };
                        let send_result = match claim {
                            ClaimOutcome::Work(work_item) => {
                                send_message(&mut process, &WorkMessage::new(
                                    config.run_id.clone(),
                                    msg.seq,
                                    work_item,
                                ))
                            }
                            ClaimOutcome::Wait { reason, wait_ms } => {
                                send_message(&mut process, &WaitMessage::new(
                                    config.run_id.clone(),
                                    msg.seq,
                                    reason,
                                    wait_ms,
                                ))
                            }
                            ClaimOutcome::Stop { reason } => {
                                let action = match reason.as_str() {
                                    "paused" => "pause",
                                    "cancelled" | "site_blocked" => "stop",
                                    _ => "stop",
                                };
                                send_message(&mut process, &ControlMessage::new(
                                    config.run_id.clone(),
                                    msg.seq,
                                    action,
                                    reason,
                                ))
                            }
                        };
                        if let Err(exc) = send_result {
                            if is_protocol_error_code(&exc.code) {
                                // Worker may have crashed after sending its last
                                // request; EOF is handled by the next iteration.
                                last_activity = Instant::now();
                                continue;
                            }
                            protocol_failure = Some(format!("{}: {}", exc.code, exc.message));
                            break;
                        }
                    }
                    InboundMessage::Commit(msg) => {
                        if !saw_ready
                            || msg.protocol_version != PROTOCOL_VERSION
                            || msg.run_id != config.run_id
                            || msg.worker_id != config.worker_id
                            || Some(msg.seq) != last_seq.map(|seq| seq + 1)
                        {
                            protocol_failure = Some("invalid_commit_sequence_or_identity".to_string());
                            break;
                        }
                        last_seq = Some(msg.seq);
                        let reply = match commit_result(
                            &mut conn,
                            &config.run_id,
                            &config.worker_id,
                            msg.seq,
                            &msg,
                            now_ms(),
                        ) {
                            Ok(reply) => reply,
                            Err(exc) => {
                                let detail = format!("{}: {}", exc.code, exc.message);
                                let _ = send_message(
                                    &mut process,
                                    &CommitAckMessage::new(
                                        config.run_id.clone(),
                                        msg.seq,
                                        msg.item_id.clone(),
                                        msg.attempt_id.clone(),
                                        false,
                                        false,
                                        "disk_error",
                                        None,
                                        0,
                                        None,
                                        false,
                                    ),
                                );
                                let _ = send_message(
                                    &mut process,
                                    &ControlMessage::new(
                                        config.run_id.clone(),
                                        msg.seq,
                                        "disk_error",
                                        crate::ledger::truncate_for_error(&detail),
                                    ),
                                );
                                let mark_result = mark_disk_error(
                                    &mut conn,
                                    &config.run_id,
                                    &config.worker_id,
                                    &detail,
                                    now_ms(),
                                );
                                disk_failure = Some(match mark_result {
                                    Ok(()) => detail,
                                    Err(mark_exc) => format!(
                                        "{detail}; mark_disk_error_failed={}: {}",
                                        mark_exc.code, mark_exc.message
                                    ),
                                });
                                break;
                            }
                        };
                        let ack = CommitAckMessage::new(
                            config.run_id.clone(),
                            msg.seq,
                            msg.item_id.clone(),
                            msg.attempt_id.clone(),
                            reply.accepted,
                            reply.ack,
                            reply.reason.clone(),
                            reply.state.clone(),
                            reply.result_count,
                            reply.checkpoint_seq,
                            reply.stop_site,
                        );
                        let _ = send_message(&mut process, &ack);
                        if !reply.accepted && reply.reason.starts_with("invalid_payload") {
                            protocol_failure = Some(reply.reason);
                            break;
                        }
                    }
                    InboundMessage::WorkerExit(msg) => {
                        if !saw_ready
                            || msg.protocol_version != PROTOCOL_VERSION
                            || msg.run_id != config.run_id
                            || msg.worker_id != config.worker_id
                            || Some(msg.seq) != last_seq.map(|seq| seq + 1)
                            || msg.crawler_count != 1
                        {
                            protocol_failure = Some("invalid_worker_exit_message".to_string());
                            break;
                        }
                        last_seq = Some(msg.seq);
                        exit_message = Some(msg);
                        break 'protocol;
                    }
                }
            }
            PipeEvent::Eof => {
                break 'protocol;
            }
            PipeEvent::TooLarge => {
                protocol_failure = Some("worker message exceeded 256 KiB".to_string());
                break;
            }
            PipeEvent::InvalidUtf8 => {
                protocol_failure = Some("worker message was not valid UTF-8".to_string());
                break;
            }
            PipeEvent::Io(message) => {
                protocol_failure = Some(format!("worker stdout error: {message}"));
                break;
            }
        }
    }

    let outcome;
    let adapter_exit_code;
    let mut recovered_items: Option<u32> = None;
    let stop_reason: Option<String>;
    let mut worker_stats: Option<WorkerStats> = None;
    let mut late_duplicate_rejections = 0u64;
    let is_timeout = protocol_failure.as_deref() == Some("__worker_timeout__");
    if is_timeout {
        protocol_failure = None;
    }

    if let Some(detail) = disk_failure {
        process.close_stdin();
        let info = process.wait_or_terminate(shutdown_grace)?;
        outcome = "disk_error".to_string();
        adapter_exit_code = 2;
        stop_reason = Some("disk_error".to_string());
        // mark_disk_error was already called; status check below reports it.
        let _ = detail;
        finalize_result(
            &conn,
            &options,
            &config,
            process.pid(),
            true,
            info,
            outcome,
            adapter_exit_code,
            stop_reason,
            recovered_items,
            worker_stats,
            late_duplicate_rejections,
            process.stderr_tail(2000),
        )
        .map(|result| {
            let _ = &detail;
            (result, adapter_exit_code)
        })
    } else if is_timeout {
        let info = process.wait_or_terminate(shutdown_grace)?;
        let code = info.exit_code.unwrap_or(-1);
        let recovery = recover_worker_exit(
            &mut conn,
            &config.run_id,
            &config.worker_id,
            code,
            "worker_timeout",
            Some(&process.stderr_tail(1000)),
            now_ms(),
        )?;
        recovered_items = Some(recovery.recovered_items);
        outcome = "worker_timeout".to_string();
        adapter_exit_code = 124;
        stop_reason = Some("worker_timeout".to_string());
        finalize_result(
            &conn,
            &options,
            &config,
            process.pid(),
            true,
            info,
            outcome,
            adapter_exit_code,
            stop_reason,
            recovered_items,
            worker_stats,
            late_duplicate_rejections,
            process.stderr_tail(2000),
        )
        .map(|result| (result, adapter_exit_code))
    } else if let Some(detail) = protocol_failure {
        let seq = last_seq.unwrap_or(0);
        let _ = send_message(
            &mut process,
            &ControlMessage::new(
                config.run_id.clone(),
                seq,
                "protocol_error",
                crate::ledger::truncate_for_error(&detail),
            ),
        );
        process.close_stdin();
        let info = process.wait_or_terminate(shutdown_grace)?;
        let code = info.exit_code.unwrap_or(-1);
        let recovery = recover_worker_exit(
            &mut conn,
            &config.run_id,
            &config.worker_id,
            code,
            "protocol_error",
            Some(&detail),
            now_ms(),
        )?;
        recovered_items = Some(recovery.recovered_items);
        outcome = "protocol_error".to_string();
        adapter_exit_code = 3;
        stop_reason = Some("protocol_error".to_string());
        finalize_result(
            &conn,
            &options,
            &config,
            process.pid(),
            true,
            info,
            outcome,
            adapter_exit_code,
            stop_reason,
            recovered_items,
            worker_stats,
            late_duplicate_rejections,
            process.stderr_tail(2000),
        )
        .map(|result| (result, adapter_exit_code))
    } else if let Some(exit_msg) = exit_message {
        process.close_stdin();
        let info = process.wait_or_terminate(shutdown_grace)?;
        stop_reason = Some(exit_msg.stop_reason.clone());
        worker_stats = Some(exit_msg.stats.clone());
        late_duplicate_rejections = exit_msg.stats.duplicate_rejected;
        let code = info.exit_code.unwrap_or(-1);
        if code != 0 {
            let recovery = recover_worker_exit(
                &mut conn,
                &config.run_id,
                &config.worker_id,
                code,
                "worker_exit_nonzero",
                Some(&process.stderr_tail(1000)),
                now_ms(),
            )?;
            recovered_items = Some(recovery.recovered_items);
            outcome = "worker_exited".to_string();
            adapter_exit_code = if code == 2 { 2 } else { 70 };
        } else {
            let finished = finish_worker_exit(
                &mut conn,
                &config.run_id,
                &config.worker_id,
                0,
                &exit_msg.stop_reason,
                exit_msg.seq,
                &exit_msg.stats,
                exit_msg.fault.as_deref(),
                now_ms(),
            )?;
            outcome = match finished.status.as_str() {
                "completed" => "completed".to_string(),
                "completed_with_failures" => "completed_with_failures".to_string(),
                "cancelled" => "cancelled".to_string(),
                "paused" => "paused".to_string(),
                "blocked_needs_human" => "blocked_needs_human".to_string(),
                "disk_error" => "disk_error".to_string(),
                _ => "worker_exited".to_string(),
            };
            adapter_exit_code = if finished.status == "disk_error" { 2 } else { 0 };
        }
        finalize_result(
            &conn,
            &options,
            &config,
            process.pid(),
            true,
            info,
            outcome,
            adapter_exit_code,
            stop_reason,
            recovered_items,
            worker_stats,
            late_duplicate_rejections,
            process.stderr_tail(2000),
        )
        .map(|result| (result, adapter_exit_code))
    } else {
        // EOF without worker_exit: crash, os._exit fault, or abrupt close.
        process.close_stdin();
        let info = process.wait_or_terminate(shutdown_grace)?;
        let code = info.exit_code.unwrap_or(-1);
        let recovery = recover_worker_exit(
            &mut conn,
            &config.run_id,
            &config.worker_id,
            code,
            "worker_exited",
            Some(&process.stderr_tail(1000)),
            now_ms(),
        )?;
        recovered_items = Some(recovery.recovered_items);
        outcome = "worker_exited".to_string();
        adapter_exit_code = if code == 2 {
            2
        } else if code == 0 {
            70
        } else {
            code.clamp(1, 125)
        };
        stop_reason = Some("worker_exited".to_string());
        finalize_result(
            &conn,
            &options,
            &config,
            process.pid(),
            true,
            info,
            outcome,
            adapter_exit_code,
            stop_reason,
            recovered_items,
            worker_stats,
            late_duplicate_rejections,
            process.stderr_tail(2000),
        )
        .map(|result| (result, adapter_exit_code))
    }
}

#[allow(clippy::too_many_arguments)]
fn finalize_result(
    conn: &rusqlite::Connection,
    options: &StartOptions,
    config: &StartConfig,
    worker_pid: u32,
    child_exited: bool,
    info: crate::process::ExitInfo,
    outcome: String,
    adapter_exit_code: i32,
    stop_reason: Option<String>,
    recovered_items: Option<u32>,
    worker_stats: Option<WorkerStats>,
    late_duplicate_rejections: u64,
    stderr_tail: String,
) -> AppResult<StartResult> {
    let view = get_status(conn, &config.run_id)?;
    let include_stderr = !matches!(
        outcome.as_str(),
        "completed" | "completed_with_failures" | "paused" | "cancelled" | "blocked_needs_human"
    ) && !stderr_tail.trim().is_empty();
    Ok(StartResult {
        adapter_version: ADAPTER_VERSION,
        protocol_version: PROTOCOL_VERSION,
        contract_version: CONTRACT_VERSION.to_string(),
        schema_version: SCHEMA_VERSION,
        started: true,
        run_id: options.run_id.clone(),
        plan_hash: Some(view.plan_hash.clone()),
        worker_id: Some(config.worker_id.clone()),
        worker_epoch: Some(config.worker_epoch),
        worker_pid: Some(worker_pid),
        crawler_count: 1,
        child_exited,
        reaped: info.reaped,
        forced_termination: info.forced_termination,
        exit_code: info.exit_code,
        adapter_exit_code,
        outcome,
        status: view.status,
        stop_reason,
        fault: options.child.demo_fault.clone(),
        recovered_items,
        checkpoint_seq: view.checkpoint.checkpoint_seq,
        counts: view.counts,
        worker_stats,
        late_duplicate_rejections,
        worker_stderr_tail: if include_stderr { Some(stderr_tail) } else { None },
    })
}

pub fn adapter_create(
    db_path: &PathBuf,
    plan_bytes: &[u8],
    run_id: Option<&str>,
) -> AppResult<crate::ledger::CreateResult> {
    let mut conn = open_db(db_path)?;
    create_run(&mut conn, plan_bytes, run_id, now_ms())
}

pub fn adapter_authorize_site(
    db_path: &PathBuf,
    site_key: &str,
    max_in_flight: u32,
    min_interval_ms: u64,
    owned_local_demo: bool,
) -> AppResult<crate::ledger::AuthorizationResult> {
    let conn = open_db(db_path)?;
    authorize_site(
        &conn,
        site_key,
        max_in_flight,
        min_interval_ms,
        owned_local_demo,
        now_ms(),
    )
}

pub fn adapter_set_cross_task_quota(
    db_path: &PathBuf,
    site_key: &str,
    max_in_flight: u32,
    min_interval_ms: u64,
) -> AppResult<crate::ledger::CrossQuotaResult> {
    let conn = open_db(db_path)?;
    set_cross_task_quota(&conn, site_key, max_in_flight, min_interval_ms, now_ms())
}

pub fn adapter_status(db_path: &PathBuf, run_id: &str) -> AppResult<crate::ledger::StatusResult> {
    let conn = open_db(db_path)?;
    get_status(&conn, run_id)
}

pub fn adapter_pause(db_path: &PathBuf, run_id: &str) -> AppResult<crate::ledger::PauseResult> {
    let mut conn = open_db(db_path)?;
    pause_run(&mut conn, run_id, now_ms())
}

pub fn adapter_resume(db_path: &PathBuf, run_id: &str) -> AppResult<crate::ledger::ResumeResult> {
    let mut conn = open_db(db_path)?;
    resume_run(&mut conn, run_id, now_ms())
}

pub fn adapter_stop(db_path: &PathBuf, run_id: &str) -> AppResult<crate::ledger::StopResult> {
    let mut conn = open_db(db_path)?;
    cancel_run(&mut conn, run_id, now_ms())
}

pub fn adapter_stop_acceleration(
    db_path: &PathBuf,
    run_id: &str,
) -> AppResult<crate::ledger::StopAccelerationResult> {
    let mut conn = open_db(db_path)?;
    stop_acceleration(&mut conn, run_id, now_ms())
}

pub fn adapter_output(db_path: &PathBuf, run_id: &str) -> AppResult<crate::ledger::OutputResult> {
    let conn = open_db(db_path)?;
    get_output(&conn, run_id)
}

pub fn adapter_resolve_block(
    db_path: &PathBuf,
    site_key: &str,
    note: &str,
) -> AppResult<crate::ledger::ResolveBlockResult> {
    let mut conn = open_db(db_path)?;
    resolve_site_block(&mut conn, site_key, note, now_ms())
}