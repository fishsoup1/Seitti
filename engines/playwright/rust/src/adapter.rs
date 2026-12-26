use std::path::PathBuf;
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use opensilk_phase2::contract::{ADAPTER_VERSION, CONTRACT_VERSION, PROTOCOL_VERSION, SCHEMA_VERSION};
use opensilk_phase2::db::now_ms;
use opensilk_phase2::errors::{err, AppError, AppResult};
use opensilk_phase2::ledger::{
    authorize_site, cancel_run, claim_next, commit_result, create_run, finish_worker_exit,
    get_output, get_status, mark_disk_error, pause_run, recover_worker_exit, reserve_start,
    resolve_site_block, resume_run, set_cross_task_quota, stop_acceleration, ClaimOutcome,
    CreateResult, OutputResult, ReserveOutcome, StartConfig, StatusResult,
};
use opensilk_phase2::process::{ChildOptions, PipeEvent, WorkerProcess};
use opensilk_phase2::protocol::{
    encode_outbound, CommitAckMessage, ControlMessage, HelloMessage, WaitMessage, WorkMessage,
    WorkerStats,
};

use crate::contract::{
    WorkerKind, DEFAULT_BROWSER_CONTEXTS, MAX_BROWSER_CONTEXTS, MAX_HTTP_CONCURRENCY,
    PHASE3_ADAPTER_VERSION, PHASE3_CONTRACT_VERSION, PHASE3_SCHEMA_VERSION,
};
use crate::db::open_phase3_db;
use crate::extension::{
    acquire_resource, active_run_work_leases, get_memory_state, get_run_meta,
    register_run_meta, release_attempt_resources, release_resource, release_run_resources,
    resource_stats, set_memory_recommendation, touch_worker_heartbeat, MemoryResult,
    ResourceDecision, ResourceRequestInput, RunMetaView,
};
use crate::protocol::{
    parse_inbound_line, BrowserStatsMessage, InboundMessageV3, ResourceGrantMessage,
};
use crate::runtime_launch::RuntimeLaunchSpec;

#[derive(Debug, Clone)]
pub struct Phase3StartOptions {
    pub db_path: PathBuf,
    pub run_id: String,
    pub child: ChildOptions,
    pub idle_timeout_ms: u64,
    pub shutdown_grace_ms: u64,
    pub stale_worker_ms: i64,
    /// Trusted R3 runtime selection; `None` keeps the historical legacy worker path.
    pub runtime_launch: Option<RuntimeLaunchSpec>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Phase3CreateResult {
    #[serde(flatten)]
    pub base: CreateResult,
    pub phase3_adapter_version: u32,
    pub phase3_contract_version: String,
    pub phase3_schema_version: i64,
    pub worker_kind: String,
    pub context_target: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct Phase3StatusResult {
    #[serde(flatten)]
    pub base: StatusResult,
    pub phase3_adapter_version: u32,
    pub phase3_contract_version: String,
    pub phase3_schema_version: i64,
    pub worker_kind: String,
    pub context_target: u32,
    pub memory_recommendation: u32,
    pub memory_source: String,
    pub resource_leases_active: u64,
    pub resource_requests_total: u64,
    pub resource_requests_released: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Phase3OutputResult {
    #[serde(flatten)]
    pub base: OutputResult,
    pub phase3_adapter_version: u32,
    pub phase3_contract_version: String,
    pub phase3_schema_version: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Phase3StartResult {
    pub phase3_adapter_version: u32,
    pub phase3_contract_version: String,
    pub phase3_schema_version: i64,
    pub adapter_version: u32,
    pub protocol_version: u32,
    pub contract_version: String,
    pub schema_version: i64,
    pub started: bool,
    pub run_id: String,
    pub worker_kind: String,
    pub context_target: u32,
    pub plan_hash: Option<String>,
    pub worker_id: Option<String>,
    pub worker_epoch: Option<u32>,
    pub worker_pid: Option<u32>,
    pub crawler_count: u32,
    pub browser_count: u32,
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
    pub counts: opensilk_phase2::ledger::CountsView,
    pub worker_stats: Option<WorkerStats>,
    pub browser_stats: Option<BrowserStatsMessage>,
    pub late_duplicate_rejections: u64,
    pub memory_recommendation: u32,
    pub resource_leases_active: u64,
    pub resource_requests_total: u64,
    pub worker_stderr_tail: Option<String>,
}

fn send_message<T: Serialize>(process: &mut WorkerProcess, message: &T) -> AppResult<()> {
    let line = encode_outbound(message)?;
    process.send_line(&line)
}

fn send_hello(
    process: &mut WorkerProcess,
    hello: &HelloMessage,
    runtime_launch: Option<&RuntimeLaunchSpec>,
) -> AppResult<()> {
    let Some(spec) = runtime_launch else {
        return send_message(process, hello);
    };
    let mut value = serde_json::to_value(hello).map_err(|error| {
        AppError::new(
            "protocol_error",
            format!("cannot encode hello message: {error}"),
        )
    })?;
    let object = value.as_object_mut().ok_or_else(|| {
        AppError::new("protocol_error", "encoded hello message is not an object")
    })?;
    let runtime_value = serde_json::to_value(spec).map_err(|error| {
        AppError::new(
            "invalid_runtime_launch",
            format!("cannot encode runtime launch spec: {error}"),
        )
    })?;
    object.insert("runtime_launch".to_string(), runtime_value);
    send_message(process, &value)
}

fn is_protocol_error_code(code: &str) -> bool {
    matches!(
        code,
        "protocol_error" | "message_too_large" | "worker_pipe_closed"
    )
}

fn phase3_status(conn: &rusqlite::Connection, run_id: &str) -> AppResult<Phase3StatusResult> {
    let base = get_status(conn, run_id)?;
    let meta = get_run_meta(conn, run_id)?;
    let memory = get_memory_state(conn, run_id)?;
    let stats = resource_stats(conn, run_id)?;
    Ok(Phase3StatusResult {
        base,
        phase3_adapter_version: PHASE3_ADAPTER_VERSION,
        phase3_contract_version: PHASE3_CONTRACT_VERSION.to_string(),
        phase3_schema_version: PHASE3_SCHEMA_VERSION,
        worker_kind: meta.worker_kind,
        context_target: meta.context_target,
        memory_recommendation: memory.recommendation,
        memory_source: memory.source,
        resource_leases_active: stats.active_leases,
        resource_requests_total: stats.total_requests,
        resource_requests_released: stats.released_requests,
    })
}

pub fn adapter_create(
    db_path: &PathBuf,
    plan_bytes: &[u8],
    run_id: Option<&str>,
    worker_kind: &str,
) -> AppResult<Phase3CreateResult> {
    let kind = WorkerKind::parse(worker_kind)?;
    let mut value: Value = serde_json::from_slice(plan_bytes)
        .map_err(|exc| AppError::new("invalid_plan", format!("invalid plan JSON: {exc}")))?;
    if let Some(object) = value.as_object_mut() {
        match kind {
            WorkerKind::Browser => match object.get("requested_concurrency") {
                None => {
                    object.insert(
                        "requested_concurrency".to_string(),
                        Value::from(DEFAULT_BROWSER_CONTEXTS),
                    );
                }
                Some(raw) => {
                    if let Some(number) = raw.as_u64() {
                        if !(1..=MAX_BROWSER_CONTEXTS as u64).contains(&number) {
                            return err(
                                "browser_concurrency_out_of_range",
                                format!(
                                    "browser requested_concurrency must be 1..{MAX_BROWSER_CONTEXTS}"
                                ),
                            );
                        }
                    }
                }
            },
            WorkerKind::Http => {
                if let Some(number) = object.get("requested_concurrency").and_then(Value::as_u64) {
                    if number > MAX_HTTP_CONCURRENCY as u64 {
                        return err(
                            "http_concurrency_out_of_range",
                            format!(
                                "Phase 3 HTTP requested_concurrency must be 1..{MAX_HTTP_CONCURRENCY}"
                            ),
                        );
                    }
                }
            }
        }
    }
    let normalized_bytes = serde_json::to_vec(&value)?;
    let mut conn = open_phase3_db(db_path)?;
    let now = now_ms();
    let base = create_run(&mut conn, &normalized_bytes, run_id, now)?;
    let context_target = kind.context_target(base.requested_concurrency);
    register_run_meta(&mut conn, &base.run_id, kind, context_target, now)?;
    Ok(Phase3CreateResult {
        base,
        phase3_adapter_version: PHASE3_ADAPTER_VERSION,
        phase3_contract_version: PHASE3_CONTRACT_VERSION.to_string(),
        phase3_schema_version: PHASE3_SCHEMA_VERSION,
        worker_kind: kind.as_str().to_string(),
        context_target,
    })
}

pub fn adapter_authorize_site(
    db_path: &PathBuf,
    site_key: &str,
    max_in_flight: u32,
    min_interval_ms: u64,
    owned_local_demo: bool,
) -> AppResult<opensilk_phase2::ledger::AuthorizationResult> {
    let conn = open_phase3_db(db_path)?;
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
) -> AppResult<opensilk_phase2::ledger::CrossQuotaResult> {
    let conn = open_phase3_db(db_path)?;
    set_cross_task_quota(&conn, site_key, max_in_flight, min_interval_ms, now_ms())
}

pub fn adapter_set_memory_recommendation(
    db_path: &PathBuf,
    run_id: &str,
    recommendation: u32,
    source: &str,
) -> AppResult<MemoryResult> {
    let mut conn = open_phase3_db(db_path)?;
    set_memory_recommendation(&mut conn, run_id, recommendation, source, now_ms())
}

pub fn adapter_status(db_path: &PathBuf, run_id: &str) -> AppResult<Phase3StatusResult> {
    let conn = open_phase3_db(db_path)?;
    phase3_status(&conn, run_id)
}

pub fn adapter_pause(
    db_path: &PathBuf,
    run_id: &str,
) -> AppResult<opensilk_phase2::ledger::PauseResult> {
    let mut conn = open_phase3_db(db_path)?;
    pause_run(&mut conn, run_id, now_ms())
}

pub fn adapter_resume(
    db_path: &PathBuf,
    run_id: &str,
) -> AppResult<opensilk_phase2::ledger::ResumeResult> {
    let mut conn = open_phase3_db(db_path)?;
    resume_run(&mut conn, run_id, now_ms())
}

pub fn adapter_stop(
    db_path: &PathBuf,
    run_id: &str,
) -> AppResult<opensilk_phase2::ledger::StopResult> {
    let mut conn = open_phase3_db(db_path)?;
    cancel_run(&mut conn, run_id, now_ms())
}

pub fn adapter_stop_acceleration(
    db_path: &PathBuf,
    run_id: &str,
) -> AppResult<opensilk_phase2::ledger::StopAccelerationResult> {
    let mut conn = open_phase3_db(db_path)?;
    stop_acceleration(&mut conn, run_id, now_ms())
}

pub fn adapter_output(db_path: &PathBuf, run_id: &str) -> AppResult<Phase3OutputResult> {
    let conn = open_phase3_db(db_path)?;
    let base = get_output(&conn, run_id)?;
    Ok(Phase3OutputResult {
        base,
        phase3_adapter_version: PHASE3_ADAPTER_VERSION,
        phase3_contract_version: PHASE3_CONTRACT_VERSION.to_string(),
        phase3_schema_version: PHASE3_SCHEMA_VERSION,
    })
}

pub fn adapter_resolve_block(
    db_path: &PathBuf,
    site_key: &str,
    note: &str,
) -> AppResult<opensilk_phase2::ledger::ResolveBlockResult> {
    let mut conn = open_phase3_db(db_path)?;
    resolve_site_block(&mut conn, site_key, note, now_ms())
}

#[allow(clippy::too_many_arguments)]
fn finalize_result(
    conn: &rusqlite::Connection,
    options: &Phase3StartOptions,
    config: &StartConfig,
    kind: WorkerKind,
    meta: &RunMetaView,
    worker_pid: u32,
    child_exited: bool,
    info: opensilk_phase2::process::ExitInfo,
    outcome: String,
    adapter_exit_code: i32,
    stop_reason: Option<String>,
    recovered_items: Option<u32>,
    worker_stats: Option<WorkerStats>,
    browser_stats: Option<BrowserStatsMessage>,
    late_duplicate_rejections: u64,
    stderr_tail: String,
) -> AppResult<Phase3StartResult> {
    let view = phase3_status(conn, &config.run_id)?;
    let include_stderr = !matches!(
        outcome.as_str(),
        "completed"
            | "completed_with_failures"
            | "paused"
            | "cancelled"
            | "blocked_needs_human"
            | "memory_pressure_drained"
    ) && !stderr_tail.trim().is_empty();
    Ok(Phase3StartResult {
        phase3_adapter_version: PHASE3_ADAPTER_VERSION,
        phase3_contract_version: PHASE3_CONTRACT_VERSION.to_string(),
        phase3_schema_version: PHASE3_SCHEMA_VERSION,
        adapter_version: ADAPTER_VERSION,
        protocol_version: PROTOCOL_VERSION,
        contract_version: CONTRACT_VERSION.to_string(),
        schema_version: SCHEMA_VERSION,
        started: true,
        run_id: options.run_id.clone(),
        worker_kind: meta.worker_kind.clone(),
        context_target: meta.context_target,
        plan_hash: Some(view.base.plan_hash.clone()),
        worker_id: Some(config.worker_id.clone()),
        worker_epoch: Some(config.worker_epoch),
        worker_pid: Some(worker_pid),
        crawler_count: if kind == WorkerKind::Http { 1 } else { 0 },
        browser_count: if kind == WorkerKind::Browser { 1 } else { 0 },
        child_exited,
        reaped: info.reaped,
        forced_termination: info.forced_termination,
        exit_code: info.exit_code,
        adapter_exit_code,
        outcome,
        status: view.base.status,
        stop_reason,
        fault: options.child.demo_fault.clone(),
        recovered_items,
        checkpoint_seq: view.base.checkpoint.checkpoint_seq,
        counts: view.base.counts,
        worker_stats,
        browser_stats,
        late_duplicate_rejections,
        memory_recommendation: view.memory_recommendation,
        resource_leases_active: view.resource_leases_active,
        resource_requests_total: view.resource_requests_total,
        worker_stderr_tail: if include_stderr {
            Some(stderr_tail)
        } else {
            None
        },
    })
}

pub fn start_run(options: Phase3StartOptions) -> AppResult<(Phase3StartResult, i32)> {
    if let Some(runtime_launch) = options.runtime_launch.as_ref() {
        runtime_launch.validate().map_err(|message| {
            AppError::new(
                "invalid_runtime_launch",
                format!("invalid trusted runtime launch spec: {message}"),
            )
        })?;
    }
    let mut conn = open_phase3_db(&options.db_path)?;
    let meta = get_run_meta(&conn, &options.run_id)?;
    let kind = WorkerKind::parse(&meta.worker_kind)?;
    let reserve = reserve_start(
        &mut conn,
        &options.run_id,
        options.stale_worker_ms,
        now_ms(),
    )?;
    let config: StartConfig = match reserve {
        ReserveOutcome::NotStarted { reason, status } => {
            let view = phase3_status(&conn, &options.run_id)?;
            let result = Phase3StartResult {
                phase3_adapter_version: PHASE3_ADAPTER_VERSION,
                phase3_contract_version: PHASE3_CONTRACT_VERSION.to_string(),
                phase3_schema_version: PHASE3_SCHEMA_VERSION,
                adapter_version: ADAPTER_VERSION,
                protocol_version: PROTOCOL_VERSION,
                contract_version: CONTRACT_VERSION.to_string(),
                schema_version: SCHEMA_VERSION,
                started: false,
                run_id: options.run_id.clone(),
                worker_kind: meta.worker_kind.clone(),
                context_target: meta.context_target,
                plan_hash: Some(view.base.plan_hash.clone()),
                worker_id: None,
                worker_epoch: None,
                worker_pid: None,
                crawler_count: 0,
                browser_count: 0,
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
                checkpoint_seq: view.base.checkpoint.checkpoint_seq,
                counts: view.base.counts,
                worker_stats: None,
                browser_stats: None,
                late_duplicate_rejections: 0,
                memory_recommendation: view.memory_recommendation,
                resource_leases_active: view.resource_leases_active,
                resource_requests_total: view.resource_requests_total,
                worker_stderr_tail: None,
            };
            return Ok((result, 0));
        }
        ReserveOutcome::Start(config) => config,
    };

    release_run_resources(
        &mut conn,
        &config.run_id,
        now_ms(),
        "start_recovered_previous_worker",
    )?;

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
            let _ = release_run_resources(&mut conn, &config.run_id, now_ms(), "spawn_failed");
            return Err(exc);
        }
    };
    let worker_pid = process.pid();
    if let Err(exc) = opensilk_phase2::ledger::bind_worker_pid(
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
        let _ = release_run_resources(&mut conn, &config.run_id, now_ms(), "pid_bind_failed");
        return Err(exc);
    }

    let hello = HelloMessage::new(
        config.run_id.clone(),
        config.worker_id.clone(),
        config.plan_hash.clone(),
        config.flow_version.clone(),
        config.requested_concurrency,
    );
    if let Err(exc) = send_hello(&mut process, &hello, options.runtime_launch.as_ref()) {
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
        let _ = release_run_resources(&mut conn, &config.run_id, now_ms(), "hello_send_failed");
        return Err(exc);
    }

    let idle_timeout = Duration::from_millis(options.idle_timeout_ms.max(50));
    let shutdown_grace = Duration::from_millis(options.shutdown_grace_ms.max(50));
    let mut last_seq: Option<u64> = None;
    let mut saw_ready = false;
    let mut exit_message: Option<crate::protocol::WorkerExitMessageV3> = None;
    let mut browser_stats: Option<BrowserStatsMessage> = None;
    let mut protocol_failure: Option<String> = None;
    let mut disk_failure: Option<String> = None;
    let mut memory_stop_sent = false;
    let mut last_activity = Instant::now();

    'protocol: loop {
        let elapsed = last_activity.elapsed();
        if elapsed >= idle_timeout {
            protocol_failure = Some("__worker_timeout__".to_string());
            break;
        }
        let wait_for = idle_timeout.saturating_sub(elapsed);
        let event = match process.recv_timeout(wait_for) {
            Ok(event) => event,
            Err(RecvTimeoutError::Timeout) => {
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
                    InboundMessageV3::Ready(msg) => {
                        let kind_ok = match kind {
                            WorkerKind::Http => {
                                msg.crawler_count == 1 && msg.browser_count.unwrap_or(0) == 0
                            }
                            WorkerKind::Browser => {
                                msg.crawler_count == 0 && msg.browser_count == Some(1)
                            }
                        };
                        if saw_ready
                            || last_seq.is_some()
                            || msg.protocol_version != PROTOCOL_VERSION
                            || msg.run_id != config.run_id
                            || msg.worker_id != config.worker_id
                            || msg.seq != 0
                            || !kind_ok
                        {
                            protocol_failure = Some("invalid_ready_message".to_string());
                            break;
                        }
                        saw_ready = true;
                        last_seq = Some(0);
                    }
                    InboundMessageV3::RequestWork(msg) => {
                        if !saw_ready
                            || msg.protocol_version != PROTOCOL_VERSION
                            || msg.run_id != config.run_id
                            || msg.worker_id != config.worker_id
                            || Some(msg.seq) != last_seq.map(|seq| seq + 1)
                        {
                            protocol_failure =
                                Some("invalid_request_work_sequence_or_identity".to_string());
                            break;
                        }
                        last_seq = Some(msg.seq);
                        let claim_result: AppResult<ClaimOutcome> = (|| {
                            let memory = get_memory_state(&conn, &config.run_id)?;
                            let active = active_run_work_leases(&conn, &config.run_id)?;
                            if memory.recommendation == 0 {
                                touch_worker_heartbeat(
                                    &mut conn,
                                    &config.run_id,
                                    &config.worker_id,
                                    msg.seq,
                                    now_ms(),
                                )?;
                                if active == 0 {
                                    return Ok(ClaimOutcome::Stop {
                                        reason: "memory_pressure".to_string(),
                                    });
                                }
                                return Ok(ClaimOutcome::Wait {
                                    reason: "memory_pressure".to_string(),
                                    wait_ms: 50,
                                });
                            }
                            if active >= memory.recommendation {
                                touch_worker_heartbeat(
                                    &mut conn,
                                    &config.run_id,
                                    &config.worker_id,
                                    msg.seq,
                                    now_ms(),
                                )?;
                                return Ok(ClaimOutcome::Wait {
                                    reason: "memory_pressure".to_string(),
                                    wait_ms: 25,
                                });
                            }
                            claim_next(
                                &mut conn,
                                &config.run_id,
                                &config.worker_id,
                                msg.seq,
                                now_ms(),
                            )
                        })();
                        let claim = match claim_result {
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
                                        opensilk_phase2::ledger::truncate_for_error(&detail),
                                    ),
                                );
                                disk_failure = Some(detail);
                                break;
                            }
                        };
                        let send_result = match claim {
                            ClaimOutcome::Work(work_item) => {
                                send_message(
                                    &mut process,
                                    &WorkMessage::new(
                                        config.run_id.clone(),
                                        msg.seq,
                                        work_item,
                                    ),
                                )
                            }
                            ClaimOutcome::Wait { reason, wait_ms } => {
                                send_message(
                                    &mut process,
                                    &WaitMessage::new(
                                        config.run_id.clone(),
                                        msg.seq,
                                        reason,
                                        wait_ms,
                                    ),
                                )
                            }
                            ClaimOutcome::Stop { reason } => {
                                if reason == "memory_pressure" {
                                    memory_stop_sent = true;
                                }
                                let action = match reason.as_str() {
                                    "paused" => "pause",
                                    _ => "stop",
                                };
                                send_message(
                                    &mut process,
                                    &ControlMessage::new(
                                        config.run_id.clone(),
                                        msg.seq,
                                        action,
                                        reason,
                                    ),
                                )
                            }
                        };
                        if let Err(exc) = send_result {
                            if is_protocol_error_code(&exc.code) {
                                last_activity = Instant::now();
                                continue;
                            }
                            protocol_failure = Some(format!("{}: {}", exc.code, exc.message));
                            break;
                        }
                    }
                    InboundMessageV3::ResourceAcquire(msg) => {
                        if !saw_ready
                            || msg.protocol_version != PROTOCOL_VERSION
                            || msg.run_id != config.run_id
                            || msg.worker_id != config.worker_id
                            || Some(msg.seq) != last_seq.map(|seq| seq + 1)
                        {
                            protocol_failure =
                                Some("invalid_resource_acquire_sequence_or_identity".to_string());
                            break;
                        }
                        last_seq = Some(msg.seq);
                        let input = ResourceRequestInput {
                            request_id: msg.request_id.clone(),
                            attempt_id: msg.attempt_id.clone(),
                            item_id: msg.item_id.clone(),
                            method: msg.method.clone(),
                            url: msg.url.clone(),
                            resource_type: msg.resource_type.clone(),
                            is_navigation: msg.is_navigation,
                        };
                        let decision = match acquire_resource(
                            &mut conn,
                            &config.run_id,
                            &config.worker_id,
                            &input,
                            now_ms(),
                        ) {
                            Ok(decision) => decision,
                            Err(exc) => {
                                let detail = format!("{}: {}", exc.code, exc.message);
                                let _ = send_message(
                                    &mut process,
                                    &ResourceGrantMessage::new(
                                        config.run_id.clone(),
                                        msg.seq,
                                        msg.request_id.clone(),
                                        "deny",
                                        0,
                                        "storage_error",
                                    ),
                                );
                                let _ = mark_disk_error(
                                    &mut conn,
                                    &config.run_id,
                                    &config.worker_id,
                                    &detail,
                                    now_ms(),
                                );
                                disk_failure = Some(detail);
                                break;
                            }
                        };
                        let (decision, wait_ms, reason) = match decision {
                            ResourceDecision::Grant { .. } => ("grant", 0, String::new()),
                            ResourceDecision::Wait { reason, wait_ms } => {
                                ("wait", wait_ms, reason)
                            }
                            ResourceDecision::Deny { reason } => ("deny", 0, reason),
                        };
                        let send_result = send_message(
                            &mut process,
                            &ResourceGrantMessage::new(
                                config.run_id.clone(),
                                msg.seq,
                                msg.request_id.clone(),
                                decision,
                                wait_ms,
                                reason,
                            ),
                        );
                        if let Err(exc) = send_result {
                            if is_protocol_error_code(&exc.code) {
                                last_activity = Instant::now();
                                continue;
                            }
                            protocol_failure = Some(format!("{}: {}", exc.code, exc.message));
                            break;
                        }
                    }
                    InboundMessageV3::ResourceRelease(msg) => {
                        if !saw_ready
                            || msg.protocol_version != PROTOCOL_VERSION
                            || msg.run_id != config.run_id
                            || msg.worker_id != config.worker_id
                            || Some(msg.seq) != last_seq.map(|seq| seq + 1)
                        {
                            protocol_failure =
                                Some("invalid_resource_release_sequence_or_identity".to_string());
                            break;
                        }
                        last_seq = Some(msg.seq);
                        if let Err(exc) = release_resource(
                            &mut conn,
                            &config.run_id,
                            &config.worker_id,
                            &msg.request_id,
                            now_ms(),
                        ) {
                            let detail = format!("{}: {}", exc.code, exc.message);
                            let _ = mark_disk_error(
                                &mut conn,
                                &config.run_id,
                                &config.worker_id,
                                &detail,
                                now_ms(),
                            );
                            disk_failure = Some(detail);
                            break;
                        }
                    }
                    InboundMessageV3::Commit(msg) => {
                        if !saw_ready
                            || msg.protocol_version != PROTOCOL_VERSION
                            || msg.run_id != config.run_id
                            || msg.worker_id != config.worker_id
                            || Some(msg.seq) != last_seq.map(|seq| seq + 1)
                        {
                            protocol_failure =
                                Some("invalid_commit_sequence_or_identity".to_string());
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
                                        opensilk_phase2::ledger::truncate_for_error(&detail),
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
                        let cleanup_error = release_attempt_resources(
                            &mut conn,
                            &config.run_id,
                            &msg.attempt_id,
                            now_ms(),
                            "attempt_committed",
                        )
                        .err()
                        .map(|exc| format!("{}: {}", exc.code, exc.message));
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
                        if let Some(detail) = cleanup_error {
                            let _ = mark_disk_error(
                                &mut conn,
                                &config.run_id,
                                &config.worker_id,
                                &detail,
                                now_ms(),
                            );
                            disk_failure = Some(detail);
                            break;
                        }
                        if !reply.accepted && reply.reason.starts_with("invalid_payload") {
                            protocol_failure = Some(reply.reason);
                            break;
                        }
                    }
                    InboundMessageV3::WorkerExit(msg) => {
                        let stats_ok = match kind {
                            WorkerKind::Http => {
                                msg.crawler_count == 1 && msg.browser_stats.is_none()
                            }
                            WorkerKind::Browser => {
                                msg.crawler_count == 0
                                    && msg.browser_stats.as_ref().is_some_and(|stats| {
                                        stats.browser_count == 1
                                            && stats.context_target == meta.context_target
                                            && stats.max_active_contexts
                                                <= meta.context_target.max(1)
                                    })
                            }
                        };
                        if !saw_ready
                            || msg.protocol_version != PROTOCOL_VERSION
                            || msg.run_id != config.run_id
                            || msg.worker_id != config.worker_id
                            || Some(msg.seq) != last_seq.map(|seq| seq + 1)
                            || !stats_ok
                        {
                            protocol_failure = Some("invalid_worker_exit_message".to_string());
                            break;
                        }
                        last_seq = Some(msg.seq);
                        browser_stats = msg.browser_stats.clone();
                        exit_message = Some(msg);
                        break 'protocol;
                    }
                }
            }
            PipeEvent::Eof => break 'protocol,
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

    let mut recovered_items: Option<u32> = None;
    let mut worker_stats: Option<WorkerStats> = None;
    let mut late_duplicate_rejections = 0u64;
    let is_timeout = protocol_failure.as_deref() == Some("__worker_timeout__");
    if is_timeout {
        protocol_failure = None;
    }

    if let Some(detail) = disk_failure {
        process.close_stdin();
        let info = process.wait_or_terminate(shutdown_grace)?;
        release_run_resources(&mut conn, &config.run_id, now_ms(), "disk_error_cleanup")?;
        let _ = detail;
        let result = finalize_result(
            &conn,
            &options,
            &config,
            kind,
            &meta,
            process.pid(),
            true,
            info,
            "disk_error".to_string(),
            2,
            Some("disk_error".to_string()),
            recovered_items,
            worker_stats,
            browser_stats,
            late_duplicate_rejections,
            process.stderr_tail(2000),
        )?;
        Ok((result, 2))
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
        release_run_resources(&mut conn, &config.run_id, now_ms(), "worker_timeout")?;
        let result = finalize_result(
            &conn,
            &options,
            &config,
            kind,
            &meta,
            process.pid(),
            true,
            info,
            "worker_timeout".to_string(),
            124,
            Some("worker_timeout".to_string()),
            recovered_items,
            worker_stats,
            browser_stats,
            late_duplicate_rejections,
            process.stderr_tail(2000),
        )?;
        Ok((result, 124))
    } else if let Some(detail) = protocol_failure {
        let seq = last_seq.unwrap_or(0);
        let _ = send_message(
            &mut process,
            &ControlMessage::new(
                config.run_id.clone(),
                seq,
                "protocol_error",
                opensilk_phase2::ledger::truncate_for_error(&detail),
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
        release_run_resources(&mut conn, &config.run_id, now_ms(), "protocol_error")?;
        let result = finalize_result(
            &conn,
            &options,
            &config,
            kind,
            &meta,
            process.pid(),
            true,
            info,
            "protocol_error".to_string(),
            3,
            Some("protocol_error".to_string()),
            recovered_items,
            worker_stats,
            browser_stats,
            late_duplicate_rejections,
            process.stderr_tail(2000),
        )?;
        Ok((result, 3))
    } else if let Some(exit_msg) = exit_message {
        process.close_stdin();
        let info = process.wait_or_terminate(shutdown_grace)?;
        let reported_stop_reason = if memory_stop_sent {
            "memory_pressure".to_string()
        } else {
            exit_msg.stop_reason.clone()
        };
        worker_stats = Some(exit_msg.stats.clone());
        late_duplicate_rejections = exit_msg.stats.duplicate_rejected;
        let code = info.exit_code.unwrap_or(-1);
        let outcome;
        let adapter_exit_code;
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
            outcome = if memory_stop_sent && finished.status == "ready" {
                "memory_pressure_drained".to_string()
            } else {
                match finished.status.as_str() {
                    "completed" => "completed".to_string(),
                    "completed_with_failures" => "completed_with_failures".to_string(),
                    "cancelled" => "cancelled".to_string(),
                    "paused" => "paused".to_string(),
                    "blocked_needs_human" => "blocked_needs_human".to_string(),
                    "disk_error" => "disk_error".to_string(),
                    _ => "worker_exited".to_string(),
                }
            };
            adapter_exit_code = if finished.status == "disk_error" { 2 } else { 0 };
        }
        release_run_resources(&mut conn, &config.run_id, now_ms(), "worker_exit_cleanup")?;
        let result = finalize_result(
            &conn,
            &options,
            &config,
            kind,
            &meta,
            process.pid(),
            true,
            info,
            outcome,
            adapter_exit_code,
            Some(reported_stop_reason),
            recovered_items,
            worker_stats,
            browser_stats,
            late_duplicate_rejections,
            process.stderr_tail(2000),
        )?;
        Ok((result, adapter_exit_code))
    } else {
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
        release_run_resources(&mut conn, &config.run_id, now_ms(), "worker_crash_cleanup")?;
        let adapter_exit_code = if code == 2 {
            2
        } else if code == 0 {
            70
        } else {
            code.clamp(1, 125)
        };
        let result = finalize_result(
            &conn,
            &options,
            &config,
            kind,
            &meta,
            process.pid(),
            true,
            info,
            "worker_exited".to_string(),
            adapter_exit_code,
            Some("worker_exited".to_string()),
            recovered_items,
            worker_stats,
            browser_stats,
            late_duplicate_rejections,
            process.stderr_tail(2000),
        )?;
        Ok((result, adapter_exit_code))
    }
}