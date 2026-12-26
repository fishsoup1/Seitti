//! M1 Live Dual-Engine Runner (`docs/PRD.md` §4.3 & §7 M1).
//!
//! Orchestrates real live Scrapy and Playwright `--live` runs with:
//! - Unified streaming JSONL progress/log/row ingestion
//! - Non-blocking GUI IPC `manual_pause` (`paused_needs_human`), pause, resume, and graceful stop
//! - Automatic log secret redaction
//! - Streaming persistence to `opensilk.sqlite` (`datasets`, `runs`, `run_logs`, `checkpoints`)

use crate::{
    Result,
    checkpoint_store::save_checkpoint,
    dsl_v2::{classify_runtime, validate_dsl_v2},
    engine::interpreter,
    memory_guard::check_memory_pressure,
    playwright_runner::playwright_interpreter,
    storage::{now_str, ops::store_op, warehouse::ingest_object_rows_to_sqlite, workspace_db_path},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    fs::{self, File},
    io::{BufRead, BufReader, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const PLAYWRIGHT_DRIVER_PY: &str = include_str!("playwright_driver.py");
const PLAYWRIGHT_EXTRACT_PY: &str = include_str!("playwright_extract.py");
const ADAPTIVE_LOCATOR_PY: &str = include_str!("adaptive_locator.py");
const RUNTIME_SUPPORT_PY: &str = include_str!("runtime_support.py");
const SCRAPY_LIVE_DRIVER_PY: &str = include_str!("scrapy_live_driver.py");
const SCRAPY_SPIDER_SUPPORT_PY: &str = include_str!("scrapy_spider_support.py");
const BROWSER_OBSERVE_PY: &str = include_str!("browser_observe.py");

const MAX_PREVIEW_ROWS: usize = 100;
const MAX_STORED_EVENTS: usize = 1000;
const MAX_TRACES: usize = 400;
const MAX_TRACE_SHOTS: usize = 48;
const STREAM_FLUSH_ROWS: usize = 200;
const STREAM_FLUSH_SECS: u64 = 3;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRunOptions {
    pub task_id: Option<String>,
    pub conversation_read_only: Option<bool>,
    pub engine_override: Option<String>,
    pub table_name: Option<String>,
    pub skip_offset: Option<usize>,
    pub delay_ms: Option<u64>,
    pub jitter_ms: Option<u64>,
    pub concurrency: Option<u32>,
    pub retry_times: Option<u32>,
    pub timeout_sec: Option<u32>,
    pub user_agent: Option<String>,
    pub disable_images: Option<bool>,
    pub block_ads: Option<bool>,
    pub storage_state_path: Option<String>,
    pub save_storage_state_path: Option<String>,
    pub use_site_session: Option<bool>,
    pub headless: Option<bool>,
    pub allow_loopback: Option<bool>,
    pub manual_pause_timeout_sec: Option<u64>,
    pub obey_robots: Option<bool>,
    pub proxy_policy: Option<String>,
    pub proxy_region: Option<String>,
    pub proxy_sticky_ms: Option<u64>,
    pub proxy_cooldown_ms: Option<u64>,
    pub proxy_fail_threshold: Option<u32>,
    pub background: Option<bool>,
    /// Stream JPEG frames of the real browser into the Runner's embedded webview preview.
    pub live_preview: Option<bool>,
    /// Stealth browser stack: Patchright + stealth Chromium flags + persistent profile.
    pub stealth_mode: Option<bool>,
    /// Automatically solve Cloudflare / Turnstile challenges before falling back to manual pause.
    pub solve_cloudflare: Option<bool>,
    /// Static engine TLS/HTTP2 browser impersonation ("chrome" / "safari" / "off").
    pub http_impersonate: Option<String>,
    /// Persistent browser profile directory, injected by the host workspace.
    pub stealth_profile_dir: Option<String>,
    /// Prefer the locally installed Chrome/Edge binary when stealth mode is on.
    pub real_chrome: Option<bool>,
    /// Add Chromium canvas fingerprint noise while in stealth mode.
    pub hide_canvas: Option<bool>,
    /// Disable WebRTC non-proxied UDP leaks while in stealth mode.
    pub block_webrtc: Option<bool>,
    /// Static engine adaptive per-domain delay (latency + block/Retry-After backoff).
    pub auto_throttle: Option<bool>,
    pub auto_throttle_start_delay_ms: Option<u64>,
    pub auto_throttle_max_delay_ms: Option<u64>,
    pub auto_throttle_target_concurrency: Option<f64>,
    /// Static engine dev-mode response record/replay cache.
    pub response_cache: Option<bool>,
    /// Static engine queue-level checkpoint/resume across runs.
    pub queue_checkpoint: Option<bool>,
    pub checkpoint_interval_sec: Option<u64>,
    /// Browser engine bounded network recording + ARIA snapshot observation.
    pub network_record: Option<bool>,
    /// Host-injected cache / checkpoint / observation directories inside the workspace.
    pub response_cache_dir: Option<String>,
    pub checkpoint_dir: Option<String>,
    pub observation_dir: Option<String>,
    /// Per-project Python interpreter chosen in the workspace project folder.
    pub python_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LiveEvent {
    ts: u64,
    level: String,
    kind: String,
    step_id: String,
    message: String,
}

struct LiveRunState {
    run_id: String,
    task_id: String,
    workflow_name: String,
    runtime: String,
    table_name: String,
    status: String,
    started_at: String,
    started_instant: Instant,
    ended_at: String,
    pages_visited: u64,
    total_rows: usize,
    ingested_rows: usize,
    new_count: u64,
    changed_count: u64,
    same_count: u64,
    batch_flushes: u64,
    dropped: u64,
    duplicates: u64,
    current_url: String,
    manual_pause_note: String,
    manual_pause_kind: String,
    error: String,
    preview_seq: u64,
    preview_rows: VecDeque<Value>,
    columns: Vec<String>,
    events: Vec<LiveEvent>,
    ingest_summary: Value,
    applied_runtime: Value,
    control_dir: PathBuf,
    stop_requested_at: Option<Instant>,
    background: bool,
    frame_seq: u64,
    frame_url: String,
    frame_action: String,
    frame_message: String,
    frame_ts: u64,
    frame_mime: String,
    frame_bytes: Arc<[u8]>,
    frame_width: u32,
    frame_height: u32,
    frame_rect: Value,
    action_seq: u64,
    trace_seq: u64,
    traces: Vec<Value>,
    trace_shots: HashMap<u64, Arc<[u8]>>,
    trace_shot_order: VecDeque<u64>,
}

type RunMap = HashMap<String, Arc<Mutex<LiveRunState>>>;
static LIVE_RUNS: OnceLock<Mutex<RunMap>> = OnceLock::new();

fn registry() -> &'static Mutex<RunMap> {
    LIVE_RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn reported_status(st: &LiveRunState) -> &str {
    // A terminal driver event can arrive before its last batch is committed.
    if st.ended_at.is_empty() && matches!(st.status.as_str(), "completed" | "failed" | "stopped") {
        "running"
    } else {
        &st.status
    }
}

pub fn active_run_count() -> usize {
    let Ok(runs) = registry().lock() else {
        return 0;
    };
    runs.values()
        .filter(|state| {
            state.lock().is_ok_and(|st| {
                matches!(
                    reported_status(&st),
                    "starting" | "running" | "paused" | "manual_pause"
                )
            })
        })
        .count()
}

/// Hardware- and memory-aware local concurrency advice. This is advisory only;
/// starts are never blocked, but callers surface `warning` when active tasks
/// exceed the recommendation.
pub fn concurrency_advice() -> Value {
    let report = check_memory_pressure(85);
    let active_runs = active_run_count();
    let recommended = report.recommended_concurrency as usize;
    let warning = if active_runs > recommended {
        Some(format!(
            "当前已有 {active_runs} 个任务同时运行，超过本机建议并发 {recommended}（{}GB 内存 / {} 核 CPU，当前可用 {}GB，内存占用 {}%）。继续增加任务可能变慢，建议等待现有任务结束或减少同时运行数量。",
            report.total_phys_mb / 1024,
            report.cpu_count,
            report.avail_phys_mb / 1024,
            report.memory_load_percent
        ))
    } else {
        None
    };
    json!({
        "activeRuns": active_runs,
        "recommendedConcurrency": recommended,
        "baseRecommendedConcurrency": report.base_recommended_concurrency,
        "memoryLoadPercent": report.memory_load_percent,
        "totalPhysMb": report.total_phys_mb,
        "availPhysMb": report.avail_phys_mb,
        "cpuCount": report.cpu_count,
        "shouldThrottle": report.should_throttle,
        "warning": warning,
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// Redacts credentials, tokens, cookies, and inline URL auth from log text (`PRD.md` §6).
pub fn sanitize_log_text(raw: &str) -> String {
    let mut out = raw.to_owned();
    // 1. Redact scheme://user:pass@host linearly without re-scanning replaced spans
    let mut search_from = 0usize;
    while let Some(rel) = out[search_from..].find("://") {
        let start_cred = search_from + rel + 3;
        let rest = &out[start_cred..];
        let end = rest
            .find([' ', '\t', '\r', '\n', '"', '\'', ')', '/'])
            .unwrap_or(rest.len());
        let authority = &rest[..end];
        if let Some(at_pos) = authority.find('@') {
            if authority[..at_pos].contains(':') {
                let end_cred = start_cred + at_pos;
                out.replace_range(start_cred..end_cred, "***:***");
                search_from = start_cred + 7;
                continue;
            }
        }
        search_from = start_cred + end;
    }
    // 2. Redact sensitive key=value or Header: value patterns linearly
    for needle in [
        "authorization:",
        "cookie:",
        "set-cookie:",
        "api_key=",
        "apikey=",
        "token=",
        "password=",
        "passwd=",
        "secret=",
    ] {
        let mut cursor = 0usize;
        while cursor < out.len() {
            let lower_tail = out[cursor..].to_ascii_lowercase();
            let Some(rel) = lower_tail.find(needle) else {
                break;
            };
            let val_start = cursor + rel + needle.len();
            let val_end = out[val_start..]
                .find(['&', ';', '\r', '\n', '"', '\''])
                .map(|p| val_start + p)
                .unwrap_or(out.len());
            let replacement = if needle.ends_with(':') {
                " [REDACTED]"
            } else {
                "[REDACTED]"
            };
            out.replace_range(val_start..val_end, replacement);
            cursor = val_start + replacement.len();
        }
    }
    out
}

fn push_event(st: &mut LiveRunState, level: &str, kind: &str, step_id: &str, msg: &str) {
    if st.events.len() >= MAX_STORED_EVENTS {
        st.events.remove(0);
    }
    st.events.push(LiveEvent {
        ts: now_ms(),
        level: level.to_owned(),
        kind: kind.to_owned(),
        step_id: step_id.to_owned(),
        message: sanitize_log_text(msg),
    });
}

fn resolve_engine(checked_dsl: &Value, override_opt: Option<&str>) -> Result<String> {
    if let Some(ov) = override_opt.map(str::trim).filter(|s| !s.is_empty() && *s != "auto") {
        match ov {
            "scrapy" | "playwright" => return Ok(ov.to_owned()),
            other => return Err(format!("不支持的执行引擎覆盖策略：{other}")),
        }
    }
    let cls = classify_runtime(checked_dsl)?;
    Ok(cls["runtime"]
        .as_str()
        .unwrap_or("playwright")
        .to_owned())
}

fn check_start_url_live(dsl: &Value) -> Result<String> {
    let url = dsl
        .pointer("/root/url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    if url.is_empty() {
        return Err("流程缺少有效起始网址，无法启动真网页采集".into());
    }
    let parsed = url::Url::parse(&url).map_err(|_| format!("起始网址格式非法：{url}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("真网页采集仅支持 HTTP/HTTPS 网址".into());
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host.ends_with(".invalid") {
        return Err("演示域名（.invalid）仅支持离线样本试跑，请先填写真实可访问网址".into());
    }
    Ok(url)
}

fn tail_jsonl_file(path: &Path, offset: &mut u64) -> Vec<Value> {
    let Ok(mut f) = File::open(path) else {
        return Vec::new();
    };
    if f.seek(SeekFrom::Start(*offset)).is_err() {
        return Vec::new();
    }
    let mut reader = BufReader::new(f);
    let mut items = Vec::new();
    let mut buf = String::new();
    loop {
        buf.clear();
        match reader.read_line(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if !buf.ends_with('\n') {
                    // Partial line still being flushed by producer; retry on next tick.
                    break;
                }
                *offset += n as u64;
                if let Ok(v) = serde_json::from_str::<Value>(buf.trim()) {
                    items.push(v);
                }
            }
            Err(_) => break,
        }
    }
    items
}

fn apply_stream_event(st: &mut LiveRunState, ev: &Value) {
    let kind = ev.get("event").and_then(Value::as_str).unwrap_or("");
    let step_id = ev.get("stepId").and_then(Value::as_str).unwrap_or("");
    let msg = ev.get("message").and_then(Value::as_str).unwrap_or("");
    if let Some(u) = ev.get("url").and_then(Value::as_str)
        && !u.is_empty()
    {
        st.current_url = u.to_owned();
    }
    match kind {
        "started" => {
            st.status = "running".into();
            let headful = ev.get("headful").and_then(Value::as_bool).unwrap_or(false);
            let stealth = ev.get("stealth").and_then(Value::as_bool).unwrap_or(false);
            let backend = ev.get("browserBackend").and_then(Value::as_str).unwrap_or("");
            let mode_label = if headful { "可见浏览器" } else { "无头高速模式" };
            let stealth_suffix = if stealth {
                if backend.is_empty() {
                    " · 隐身模式".to_owned()
                } else {
                    format!(" · 隐身模式/{backend}")
                }
            } else {
                String::new()
            };
            push_event(
                st,
                "info",
                "started",
                "root",
                &format!("真实 {} 引擎已启动（{}{}）", st.runtime, mode_label, stealth_suffix),
            );
        }
        "progress" => {
            if st.status == "starting" {
                st.status = "running".into();
            }
            if let Some(p) = ev.get("pages").and_then(Value::as_u64) {
                st.pages_visited = st.pages_visited.max(p);
            }
            if let Some(r) = ev.get("rows").and_then(Value::as_u64) {
                st.total_rows = st.total_rows.max(r as usize);
            }
            if !msg.is_empty() {
                push_event(st, "info", "progress", step_id, msg);
            }
        }
        "log" => {
            let lvl = ev.get("level").and_then(Value::as_str).unwrap_or("info");
            if !msg.is_empty() {
                push_event(st, lvl, "log", step_id, msg);
            }
        }
        "healed" => {
            if !msg.is_empty() {
                push_event(st, "warn", "healed", step_id, msg);
            }
        }
        "paused_needs_human" => {
            st.status = "manual_pause".into();
            let note = ev
                .get("note")
                .and_then(Value::as_str)
                .unwrap_or("检测到登录或人机校验，请在浏览器处理后点击继续采集");
            st.manual_pause_note = sanitize_log_text(note);
            let kind = ev
                .get("captchaKind")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .chars()
                .take(32)
                .collect::<String>();
            st.manual_pause_kind = kind;
            push_event(st, "warn", "manual_pause", step_id, note);
        }
        "paused" => {
            st.status = "paused".into();
            let note = ev.get("note").and_then(Value::as_str).unwrap_or("任务已暂停");
            push_event(st, "warn", "paused", step_id, note);
        }
        "resumed" => {
            st.status = "running".into();
            st.manual_pause_note.clear();
            st.manual_pause_kind.clear();
            push_event(
                st,
                "info",
                "resumed",
                step_id,
                if msg.is_empty() { "已恢复采集" } else { msg },
            );
        }
        "completed" | "stopped" | "failed" => {
            st.status = kind.to_owned();
            if let Some(p) = ev.get("pages").and_then(Value::as_u64) {
                st.pages_visited = st.pages_visited.max(p);
            }
            if let Some(c) = ev.get("count").and_then(Value::as_u64) {
                st.total_rows = st.total_rows.max(c as usize);
            }
            st.dropped = ev.get("dropped").and_then(Value::as_u64).unwrap_or(st.dropped);
            st.duplicates = ev
                .get("duplicates")
                .and_then(Value::as_u64)
                .unwrap_or(st.duplicates);
            if let Some(err) = ev.get("error").and_then(Value::as_str)
                && !err.is_empty()
            {
                st.error = sanitize_log_text(err);
            }
            if let Some(ar) = ev.get("appliedRuntime") {
                st.applied_runtime = ar.clone();
            }
            let final_status = match kind {
                "failed" => "error",
                "stopped" => "stopped",
                _ => "success",
            };
            let finished_at = now_ms();
            st.trace_seq += 1;
            for tr in st.traces.iter_mut() {
                if tr.get("status").and_then(Value::as_str) == Some("running")
                    && let Some(obj) = tr.as_object_mut()
                {
                    obj.insert("status".into(), Value::String(final_status.to_owned()));
                    if obj.get("durationMs").map(|v| v.is_null()).unwrap_or(true) {
                        let started = obj.get("startedAt").and_then(Value::as_u64).unwrap_or(finished_at);
                        obj.insert("durationMs".into(), json!(finished_at.saturating_sub(started)));
                    }
                }
            }
        }
        "step_start" => {
            let tid = ev.get("traceId").and_then(Value::as_u64).unwrap_or(0);
            if tid == 0 {
                return;
            }
            st.trace_seq += 1;
            if st.traces.len() >= MAX_TRACES {
                let drop_n = st.traces.len() - MAX_TRACES + 1;
                st.traces.drain(0..drop_n);
            }
            let started = ev
                .get("tsMs")
                .and_then(Value::as_u64)
                .unwrap_or_else(now_ms);
            st.traces.push(json!({
                "traceId": tid,
                "nodeId": ev.get("nodeId").and_then(Value::as_str).unwrap_or(""),
                "label": ev.get("label").and_then(Value::as_str).unwrap_or(""),
                "stepType": ev.get("stepType").and_then(Value::as_str).unwrap_or(""),
                "status": "running",
                "startedAt": started,
                "durationMs": Value::Null,
                "pageUrl": ev.get("pageUrl").and_then(Value::as_str).unwrap_or(""),
                "output": Value::Null,
                "hasShot": false,
                "shotSeq": 0,
            }));
        }
        "step_end" => {
            let tid = ev.get("traceId").and_then(Value::as_u64).unwrap_or(0);
            if tid == 0 {
                return;
            }
            st.trace_seq += 1;
            let shot_bytes = if st.frame_seq > 0 && !st.frame_bytes.is_empty() {
                Some(st.frame_bytes.clone())
            } else {
                None
            };
            let mut shot_seq = 0u64;
            if let Some(bytes) = shot_bytes {
                st.trace_shots.insert(tid, bytes);
                if !st.trace_shot_order.contains(&tid) {
                    st.trace_shot_order.push_back(tid);
                }
                shot_seq = st.frame_seq;
                while st.trace_shot_order.len() > MAX_TRACE_SHOTS {
                    if let Some(old) = st.trace_shot_order.pop_front() {
                        st.trace_shots.remove(&old);
                    }
                }
            }
            let status = ev.get("status").and_then(Value::as_str).unwrap_or("success");
            let duration_ms = ev.get("durationMs").and_then(Value::as_u64).unwrap_or(0);
            let page_url = ev.get("pageUrl").and_then(Value::as_str).unwrap_or("");
            let output = ev.get("output").cloned().unwrap_or(Value::Null);
            let found_idx = st
                .traces
                .iter()
                .rposition(|t| t.get("traceId").and_then(Value::as_u64) == Some(tid));
            if let Some(idx) = found_idx {
                if let Some(obj) = st.traces[idx].as_object_mut() {
                    obj.insert("status".into(), Value::String(status.to_owned()));
                    obj.insert("durationMs".into(), json!(duration_ms));
                    if !page_url.is_empty() {
                        obj.insert("pageUrl".into(), Value::String(page_url.to_owned()));
                    }
                    obj.insert("output".into(), output);
                    if shot_seq > 0 {
                        obj.insert("hasShot".into(), Value::Bool(true));
                        obj.insert("shotSeq".into(), json!(shot_seq));
                    }
                }
            } else {
                let label = ev.get("label").and_then(Value::as_str).unwrap_or("");
                let step_type = ev.get("stepType").and_then(Value::as_str).unwrap_or("");
                let finished_at = now_ms();
                st.traces.push(json!({
                    "traceId": tid,
                    "nodeId": ev.get("nodeId").and_then(Value::as_str).unwrap_or(""),
                    "label": label,
                    "stepType": step_type,
                    "status": status,
                    "startedAt": finished_at.saturating_sub(duration_ms),
                    "durationMs": duration_ms,
                    "pageUrl": page_url,
                    "output": output,
                    "hasShot": shot_seq > 0,
                    "shotSeq": shot_seq,
                }));
            }
        }
        "proxy_feedback" => {
            let ok = ev.get("ok").and_then(Value::as_bool).unwrap_or(false);
            let label = ev.get("safeLabel").and_then(Value::as_str).unwrap_or("proxy");
            let code = ev.get("statusCode").and_then(Value::as_u64);
            let reason = ev.get("reason").and_then(Value::as_str).unwrap_or("");
            if !ok {
                push_event(
                    st,
                    "warn",
                    "proxy",
                    "proxy",
                    &format!("代理节点 {label} 异常（{:?}）：{reason}，已自动评分并切换", code),
                );
            }
        }
        "frame" => {
            let seq = ev.get("seq").and_then(Value::as_u64).unwrap_or(0);
            let fname = ev.get("file").and_then(Value::as_str).unwrap_or("");
            let safe = !fname.is_empty()
                && !fname.contains('/')
                && !fname.contains('\\')
                && !fname.contains("..");
            if seq > 0 && safe {
                let path = st.control_dir.join("frames").join(fname);
                if let Ok(bytes) = fs::read(path)
                    && !bytes.is_empty()
                {
                    st.frame_seq = seq;
                    st.frame_bytes = Arc::from(bytes);
                    st.frame_mime = "image/jpeg".into();
                    let current = st.current_url.clone();
                    st.frame_url = ev
                        .get("url")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .filter(|u| !u.is_empty())
                        .unwrap_or(current);
                    st.frame_action = ev.get("action").and_then(Value::as_str).unwrap_or("").to_owned();
                    st.frame_message = ev.get("message").and_then(Value::as_str).unwrap_or("").to_owned();
                    st.frame_ts = ev
                        .get("tsMs")
                        .and_then(Value::as_u64)
                        .unwrap_or_else(now_ms);
                    st.frame_width = ev.get("width").and_then(Value::as_u64).unwrap_or(0) as u32;
                    st.frame_height = ev.get("height").and_then(Value::as_u64).unwrap_or(0) as u32;
                    st.frame_rect = ev
                        .get("rect")
                        .filter(|v| v.is_object())
                        .cloned()
                        .unwrap_or(Value::Null);
                }
            }
        }
        _ => {}
    }
}

struct StreamIngestAcc {
    columns: Vec<String>,
    pending: Vec<Value>,
    first_batch_rows: Vec<Value>,
    rows_seen: usize,
    resume_base: usize,
    total_ingested: usize,
    total_new: u64,
    total_changed: u64,
    total_same: u64,
    batch_flushes: u64,
    ingest_err: String,
    last_flush: Instant,
}

impl StreamIngestAcc {
    fn new() -> Self {
        Self {
            columns: Vec::new(),
            pending: Vec::with_capacity(STREAM_FLUSH_ROWS),
            first_batch_rows: Vec::with_capacity(MAX_PREVIEW_ROWS),
            rows_seen: 0,
            resume_base: 0,
            total_ingested: 0,
            total_new: 0,
            total_changed: 0,
            total_same: 0,
            batch_flushes: 0,
            ingest_err: String::new(),
            last_flush: Instant::now(),
        }
    }

    fn push_row(&mut self, row: Value, state: &Arc<Mutex<LiveRunState>>) {
        if let Some(obj) = row.as_object() {
            for k in obj.keys() {
                if !self.columns.contains(k) {
                    self.columns.push(k.clone());
                }
            }
        }
        self.rows_seen += 1;
        if self.first_batch_rows.len() < MAX_PREVIEW_ROWS {
            self.first_batch_rows.push(row.clone());
        }
        if let Ok(mut st) = state.lock() {
            if st.columns.len() < self.columns.len() {
                st.columns = self.columns.clone();
            }
            if st.preview_rows.len() >= MAX_PREVIEW_ROWS {
                st.preview_rows.pop_front();
            }
            st.preview_rows.push_back(row.clone());
            st.preview_seq += 1;
            st.total_rows = st.total_rows.max(self.rows_seen);
        }
        self.pending.push(row);
    }

    fn checkpoint(&self, workspace: &Path, state: &Arc<Mutex<LiveRunState>>, status: &str) {
        let record = {
            let Ok(st) = state.lock() else { return };
            let offset = self.resume_base.saturating_add(self.total_ingested);
            let events: Vec<Value> = st.events.iter().skip(st.events.len().saturating_sub(40))
                .map(|e| json!({
                    "kind": e.kind, "actionId": e.step_id,
                    "message": e.message, "timestampMs": e.ts,
                })).collect();
            json!({
                "taskId": st.task_id, "workflowName": st.workflow_name, "status": status,
                "resumePlan": {
                    "version": 1, "kind": "single-entry", "completedPages": st.pages_visited,
                    "completedRows": offset, "listOffset": offset, "currentUrl": "",
                    "updatedAtMs": now_ms(),
                },
                "events": events,
            })
        };
        if let Err(err) = save_checkpoint(workspace, record)
            && let Ok(mut st) = state.lock()
        {
            push_event(&mut st, "warn", "checkpoint_failed", "storage", &sanitize_log_text(&err));
        }
    }

    fn should_flush(&self) -> bool {
        self.pending.len() >= STREAM_FLUSH_ROWS
            || (!self.pending.is_empty() && self.last_flush.elapsed() >= Duration::from_secs(STREAM_FLUSH_SECS))
    }

    fn flush(
        &mut self,
        workspace: &Path,
        dsl: &Value,
        table_name: &str,
        state: &Arc<Mutex<LiveRunState>>,
        save_live_checkpoint: bool,
    ) {
        if self.pending.is_empty() || self.columns.is_empty() || !self.ingest_err.is_empty() {
            self.last_flush = Instant::now();
            return;
        }
        let db_path = workspace_db_path(workspace);
        let mut batch_rows = 0usize;
        let mut batch_new = 0u64;
        for chunk in self.pending.chunks(2000) {
            match ingest_object_rows_to_sqlite(&db_path, table_name, dsl, &self.columns, chunk) {
                Ok(res) => {
                    let n = chunk.len();
                    let nw = res["changeTracking"]["new"].as_u64().unwrap_or(0);
                    let ch = res["changeTracking"]["changed"].as_u64().unwrap_or(0);
                    let sm = res["changeTracking"]["same"].as_u64().unwrap_or(0);
                    batch_rows += n;
                    batch_new += nw;
                    self.total_ingested += n;
                    self.total_new += nw;
                    self.total_changed += ch;
                    self.total_same += sm;
                    self.batch_flushes += 1;
                }
                Err(e) => {
                    // Never advance a checkpoint past an uncommitted chunk.
                    self.ingest_err = e;
                    break;
                }
            }
        }
        self.pending.clear();
        self.last_flush = Instant::now();

        let summary = json!({
            "table": table_name,
            "rowsIngested": self.total_ingested,
            "newCount": self.total_new,
            "changedCount": self.total_changed,
            "sameCount": self.total_same,
            "batchFlushes": self.batch_flushes,
            "error": self.ingest_err,
            "dbPath": db_path.to_string_lossy(),
        });

        let cp_info = if let Ok(mut st) = state.lock() {
            st.ingested_rows = self.total_ingested;
            st.new_count = self.total_new;
            st.changed_count = self.total_changed;
            st.same_count = self.total_same;
            st.batch_flushes = self.batch_flushes;
            st.ingest_summary = summary;
            if batch_rows > 0 && save_live_checkpoint {
                push_event(
                    &mut st,
                    "info",
                    "batch_saved",
                    "storage",
                    &format!(
                        "流式入库表「{}」+{} 条（累计 {}：新增 {} / 变更 {} / 未变 {}）",
                        table_name, batch_rows, self.total_ingested, self.total_new, self.total_changed, self.total_same
                    ),
                );
            }
            Some((st.task_id.clone(), st.run_id.clone(), st.runtime.clone()))
        } else {
            None
        };

        if batch_rows > 0 && save_live_checkpoint && let Some((tid, rid, runtime)) = cp_info {
            self.checkpoint(workspace, state, "running");
            use crate::extensions::events::{TaskLifecycleEvent, emit_lifecycle_event};
            let _ = emit_lifecycle_event(
                workspace,
                TaskLifecycleEvent::OnBatchSaved,
                &tid,
                &rid,
                &runtime,
                json!({ "table": table_name, "rowsIngested": batch_rows, "totalIngested": self.total_ingested, "newCount": batch_new }),
            );
        }
    }
}

fn finalize_run_persistence(
    workspace: &Path,
    dsl: &Value,
    acc: &mut StreamIngestAcc,
    state: &Arc<Mutex<LiveRunState>>,
) {
    let table_name = state.lock().unwrap().table_name.clone();
    acc.flush(workspace, dsl, &table_name, state, false);
    let (run_id, task_id, wf_name, mut status, started_at, dur_ms, duplicates, mut error, events_snapshot) = {
        let mut st = state.lock().unwrap();
        if !acc.ingest_err.is_empty() {
            let message = format!("入库失败，已保存 {} 条：{}", acc.total_ingested, sanitize_log_text(&acc.ingest_err));
            st.status = "failed".into();
            st.error = message.clone();
            push_event(&mut st, "error", "failed", "storage", &message);
        }
        let evs: Vec<Value> = st
            .events
            .iter()
            .rev()
            .take(150)
            .map(|e| {
                json!({
                    "ts": e.ts,
                    "level": e.level,
                    "stepId": e.step_id,
                    "message": e.message,
                })
            })
            .collect();
        (
            st.run_id.clone(),
            st.task_id.clone(),
            st.workflow_name.clone(),
            st.status.clone(),
            st.started_at.clone(),
            st.started_instant.elapsed().as_millis() as u64,
            st.duplicates,
            st.error.clone(),
            evs,
        )
    };

    let ended_at = now_str();

    let db_path = workspace_db_path(workspace);
    let total_ingested = acc.total_ingested;
    let total_new = acc.total_new;
    let total_changed = acc.total_changed;
    let total_same = acc.total_same;
    let ingest_summary = json!({
        "table": table_name,
        "rowsIngested": total_ingested,
        "newCount": total_new,
        "changedCount": total_changed,
        "sameCount": total_same,
        "batchFlushes": acc.batch_flushes,
        "error": acc.ingest_err,
        "dbPath": db_path.to_string_lossy(),
    });

    // Record run ledger & preview items into `runs` / `run_items` / `run_logs`.
    if let Err(err) = store_op(
        &db_path,
        "record_run",
        &json!({
            "runId": run_id,
            "taskId": task_id,
            "taskName": wf_name,
            "lot": run_id,
            "env": "local",
            "status": status,
            "startedAt": started_at,
            "endedAt": ended_at,
            "durationMs": dur_ms,
            "itemCount": total_ingested,
            "duplicateCount": duplicates,
            "warningText": error,
            "rows": &acc.first_batch_rows[..total_ingested.min(acc.first_batch_rows.len())],
            "logs": events_snapshot,
        }),
    ) {
        status = "failed".into();
        error = format!("{} 保存运行记录失败：{}", error, sanitize_log_text(&err)).trim().to_owned();
        if let Ok(mut st) = state.lock() {
            st.status = status.clone();
            st.error = error.clone();
            push_event(&mut st, "error", "failed", "storage", &error);
        }
    }

    acc.checkpoint(workspace, state, &status);

    if let Ok(mut st) = state.lock() {
        if total_ingested > st.total_rows {
            st.total_rows = total_ingested;
        }
        if st.columns.is_empty() && !acc.columns.is_empty() {
            st.columns = acc.columns.clone();
        }
        st.ingested_rows = total_ingested;
        st.new_count = total_new;
        st.changed_count = total_changed;
        st.same_count = total_same;
        st.batch_flushes = acc.batch_flushes;
        st.ingest_summary = ingest_summary;
        push_event(
            &mut st,
            "info",
            "persisted",
            "storage",
            &format!(
                "已入库 opensilk.sqlite 表「{}」（共 {} 条：新增 {} / 变更 {} / 未变 {}）",
                table_name, total_ingested, total_new, total_changed, total_same
            ),
        );
    }
    use crate::extensions::events::{TaskLifecycleEvent, emit_lifecycle_event};
    let engine_name = state.lock().map(|s| s.runtime.clone()).unwrap_or_default();
    if total_ingested > 0 {
        let _ = emit_lifecycle_event(workspace, TaskLifecycleEvent::OnBatchSaved, &task_id, &run_id, &engine_name, json!({ "table": table_name, "rowsIngested": total_ingested, "newCount": total_new }));
    }
    let term_ev = if status == "failed" { TaskLifecycleEvent::OnRunError } else { TaskLifecycleEvent::OnRunComplete };
    let _ = emit_lifecycle_event(workspace, term_ev, &task_id, &run_id, &engine_name, json!({ "status": status, "rowsIngested": total_ingested, "durationMs": dur_ms, "error": error }));
}

fn spawn_monitor_thread(
    mut child: Child,
    temp_dir: tempfile::TempDir,
    workspace: PathBuf,
    dsl: Value,
    state: Arc<Mutex<LiveRunState>>,
    proxy_fail_threshold: i64,
    proxy_cooldown_ms: u64,
    resume_base: usize,
) {
    thread::spawn(move || {
        let ctrl_dir = temp_dir.path().to_path_buf();
        let events_path = ctrl_dir.join("events.jsonl");
        let rows_path = ctrl_dir.join("rows.jsonl");
        let stderr_path = ctrl_dir.join("stderr.log");
        let table_name = state.lock().map(|s| s.table_name.clone()).unwrap_or_else(|_| "scraped_items".into());
        let mut ev_off = 0u64;
        let mut row_off = 0u64;
        let mut acc = StreamIngestAcc::new();
        acc.resume_base = resume_base;

        loop {
            for ev in tail_jsonl_file(&events_path, &mut ev_off) {
                if ev.get("event").and_then(Value::as_str) == Some("proxy_feedback") {
                    crate::proxy_pool::record_proxy_feedback_event(&workspace, &ev, proxy_fail_threshold, proxy_cooldown_ms);
                }
                if ev.get("event").and_then(Value::as_str) == Some("paused_needs_human")
                    && let Ok(st) = state.lock()
                {
                    let _ = crate::extensions::events::emit_lifecycle_event(&workspace, crate::extensions::events::TaskLifecycleEvent::OnPausedNeedsHuman, &st.task_id, &st.run_id, &st.runtime, json!({ "url": st.current_url, "note": ev.get("note").and_then(Value::as_str).unwrap_or("") }));
                }
                let bg_snap = if let Ok(mut st) = state.lock() {
                    apply_stream_event(&mut st, &ev);
                    if st.background && ev.get("event").and_then(Value::as_str) == Some("paused_needs_human") {
                        Some((st.task_id.clone(), st.run_id.clone(), st.workflow_name.clone(), st.total_rows, st.current_url.clone()))
                    } else {
                        None
                    }
                } else {
                    None
                };
                if let Some((tid, rid, wfn, rows, url)) = bg_snap {
                    crate::scheduler::on_background_live_event(&workspace, &tid, &rid, &wfn, rows, &url, &ev);
                }
            }
            for row in tail_jsonl_file(&rows_path, &mut row_off) {
                acc.push_row(row, &state);
            }
            if acc.should_flush() {
                acc.flush(&workspace, &dsl, &table_name, &state, true);
            }

            let force_kill = state
                .lock()
                .ok()
                .and_then(|st| st.stop_requested_at)
                .is_some_and(|t| t.elapsed() > Duration::from_secs(4));
            if force_kill || !acc.ingest_err.is_empty() {
                let _ = child.kill();
            }

            match child.try_wait() {
                Ok(Some(exit_status)) => {
                    for ev in tail_jsonl_file(&events_path, &mut ev_off) {
                        if ev.get("event").and_then(Value::as_str) == Some("proxy_feedback") {
                            crate::proxy_pool::record_proxy_feedback_event(&workspace, &ev, proxy_fail_threshold, proxy_cooldown_ms);
                        }
                        let bg_snap = if let Ok(mut st) = state.lock() {
                            apply_stream_event(&mut st, &ev);
                            if st.background && ev.get("event").and_then(Value::as_str) == Some("paused_needs_human") {
                                Some((st.task_id.clone(), st.run_id.clone(), st.workflow_name.clone(), st.total_rows, st.current_url.clone()))
                            } else {
                                None
                            }
                        } else {
                            None
                        };
                        if let Some((tid, rid, wfn, rows, url)) = bg_snap {
                            crate::scheduler::on_background_live_event(&workspace, &tid, &rid, &wfn, rows, &url, &ev);
                        }
                    }
                    for row in tail_jsonl_file(&rows_path, &mut row_off) {
                        acc.push_row(row, &state);
                    }
                    if let Ok(mut st) = state.lock() {
                        if !exit_status.success() && st.status != "stopped" {
                            st.status = "failed".into();
                            let err_txt = fs::read_to_string(&stderr_path).unwrap_or_default();
                            let cleaned = sanitize_log_text(err_txt.trim());
                            if !cleaned.is_empty() {
                                st.error = cleaned.chars().take(600).collect();
                            } else if st.error.is_empty() {
                                st.error = format!("采集进程异常退出（退出码 {:?}）", exit_status.code());
                            }
                            let em = st.error.clone();
                            push_event(&mut st, "error", "failed", "engine", &em);
                        } else if matches!(st.status.as_str(), "starting" | "running" | "paused" | "manual_pause") {
                            st.status = if st.stop_requested_at.is_some() {
                                "stopped".into()
                            } else {
                                "completed".into()
                            };
                        }
                    }
                    finalize_run_persistence(&workspace, &dsl, &mut acc, &state);
                    let notification = state.lock().ok().and_then(|mut st| {
                        st.ended_at = now_str();
                        st.background.then(|| (
                            st.task_id.clone(), st.run_id.clone(), st.workflow_name.clone(),
                            st.ingested_rows, st.current_url.clone(),
                            json!({"event": st.status, "error": st.error}),
                        ))
                    });
                    if let Some((tid, rid, name, rows, url, event)) = notification {
                        crate::scheduler::on_background_live_event(&workspace, &tid, &rid, &name, rows, &url, &event);
                    }
                    break;
                }
                Ok(None) => thread::sleep(Duration::from_millis(100)),
                Err(e) => {
                    if let Ok(mut st) = state.lock() {
                        st.status = "failed".into();
                        st.ended_at = now_str();
                        st.error = format!("监管子进程失败：{e}");
                    }
                    break;
                }
            }
        }
        // Keep temp_dir alive until after finalize_run_persistence finishes!
        drop(temp_dir);
    });
}

pub fn start_live_run(
    workspace: &Path,
    dsl: &Value,
    options: LiveRunOptions,
) -> Result<Value> {
    let checked = validate_dsl_v2(dsl)?;
    let start_url = check_start_url_live(&checked)?;
    let read_only = options.conversation_read_only == Some(true);
    let runtime = if read_only {
        "scrapy".to_owned()
    } else {
        let requested = options
            .engine_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if options.live_preview == Some(true) && requested.is_none_or(|s| s == "auto") {
            "playwright".to_owned()
        } else {
            resolve_engine(&checked, options.engine_override.as_deref())?
        }
    };

    let py = match options
        .python_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(custom) => {
            let p = PathBuf::from(custom);
            if !p.is_absolute() || !p.is_file() {
                return Err(format!("项目 Python 解释器不存在：{custom}"));
            }
            p
        }
        None if runtime == "playwright" => {
            playwright_interpreter().ok_or_else(|| "未检测到安装 Playwright 的 Python 解释器".to_string())?
        }
        None => interpreter().ok_or_else(|| "未检测到本机 Python 3 解释器（Scrapy）".to_string())?,
    };

    let run_id = format!("live_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let task_id = options
        .task_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "task_default".into());
    let wf_name = checked
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("未命名采集流程")
        .to_owned();
    let table_name = options
        .table_name
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "scraped_items".into());

    let temp_dir = tempfile::Builder::new()
        .prefix("opensilk-live-")
        .tempdir()
        .map_err(|e| format!("无法创建运行控制目录：{e}"))?;
    let ctrl_dir = temp_dir.path().to_path_buf();

    let mut options = options;
    if read_only {
        options.storage_state_path = None;
        options.save_storage_state_path = None;
        options.use_site_session = Some(false);
        options.allow_loopback = Some(false);
        options.concurrency = Some(1);
        options.retry_times = Some(0);
        options.obey_robots = Some(true);
        options.stealth_profile_dir = None;
    }
    if options.stealth_mode.is_none() {
        options.stealth_mode = Some(true);
    }
    if options.solve_cloudflare.is_none() {
        options.solve_cloudflare = Some(true);
    }
    if options.http_impersonate.is_none() {
        options.http_impersonate = Some("chrome".into());
    }
    if options.auto_throttle.is_none() {
        options.auto_throttle = Some(true);
    }
    if options.response_cache.is_none() {
        options.response_cache = Some(false);
    }
    if options.queue_checkpoint.is_none() {
        options.queue_checkpoint = Some(true);
    }
    if options.checkpoint_interval_sec.is_none() {
        options.checkpoint_interval_sec = Some(300);
    }
    if options.network_record.is_none() {
        options.network_record = Some(true);
    }
    let raw_tid: String = task_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(64)
        .collect();
    let safe_tid = if raw_tid.is_empty() { "task_default".to_owned() } else { raw_tid };
    if !read_only
        && options
            .stealth_profile_dir
            .as_deref()
            .map_or(true, |s| s.trim().is_empty())
    {
        options.stealth_profile_dir = Some(
            workspace
                .join("browser_profiles")
                .join(&safe_tid)
                .to_string_lossy()
                .into_owned(),
        );
    }
    if read_only {
        options.response_cache = Some(false);
        options.response_cache_dir = None;
        options.queue_checkpoint = Some(false);
        options.checkpoint_dir = None;
        options.network_record = Some(false);
        options.observation_dir = None;
    } else {
        if options
            .response_cache_dir
            .as_deref()
            .map_or(true, |s| s.trim().is_empty())
        {
            options.response_cache_dir = Some(
                workspace
                    .join("response_cache")
                    .join(&safe_tid)
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        if options
            .checkpoint_dir
            .as_deref()
            .map_or(true, |s| s.trim().is_empty())
        {
            options.checkpoint_dir = Some(
                workspace
                    .join("checkpoints")
                    .join("live")
                    .join(&safe_tid)
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        if options
            .observation_dir
            .as_deref()
            .map_or(true, |s| s.trim().is_empty())
        {
            options.observation_dir = Some(
                workspace
                    .join("observations")
                    .join(&safe_tid)
                    .to_string_lossy()
                    .into_owned(),
            );
        }
    }
    let use_session = options.use_site_session.unwrap_or(true);
    if use_session
        && options
            .storage_state_path
            .as_deref()
            .is_none_or(|s| s.trim().is_empty())
    {
        if let Some(found) =
            crate::site_sessions::resolve_storage_state_for_url(workspace, &start_url, &task_id)
        {
            options.storage_state_path = Some(found.to_string_lossy().into_owned());
        }
    }

    let proxy_fail_th = options.proxy_fail_threshold.unwrap_or(3) as i64;
    let proxy_cd_ms = options.proxy_cooldown_ms.unwrap_or(60_000);
    let proxy_plan = if read_only { None } else { crate::proxy_pool::resolve_live_proxy_runtime(workspace, &task_id, &options)? };
    let mut opts_val = serde_json::to_value(&options).map_err(|e| e.to_string())?;
    if let Some(plan) = proxy_plan {
        if let Some(first) = plan.get("candidates").and_then(Value::as_array).and_then(|a| a.first()) {
            opts_val["proxyServer"] = first.get("server").cloned().unwrap_or(Value::Null);
            if let Some(u) = first.get("username").filter(|v| !v.is_null()) {
                opts_val["proxyUsername"] = u.clone();
            }
            if let Some(p) = first.get("password").filter(|v| !v.is_null()) {
                opts_val["proxyPassword"] = p.clone();
            }
        }
        opts_val["proxyPlan"] = plan;
    }

    let dsl_path = ctrl_dir.join("dsl.json");
    let opts_path = ctrl_dir.join("options.json");
    fs::write(&dsl_path, serde_json::to_vec(&checked).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    fs::write(&opts_path, serde_json::to_vec(&opts_val).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("playwright_extract.py"), PLAYWRIGHT_EXTRACT_PY)
        .map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("adaptive_locator.py"), ADAPTIVE_LOCATOR_PY)
        .map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("scrapy_spider_support.py"), SCRAPY_SPIDER_SUPPORT_PY)
        .map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("browser_observe.py"), BROWSER_OBSERVE_PY)
        .map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("runtime_support.py"), RUNTIME_SUPPORT_PY)
        .map_err(|e| e.to_string())?;

    let driver_path = if runtime == "playwright" {
        let p = ctrl_dir.join("playwright_driver.py");
        fs::write(&p, PLAYWRIGHT_DRIVER_PY).map_err(|e| e.to_string())?;
        p
    } else {
        let p = ctrl_dir.join("scrapy_live_driver.py");
        fs::write(&p, SCRAPY_LIVE_DRIVER_PY).map_err(|e| e.to_string())?;
        p
    };

    let stdout_file = File::create_new(ctrl_dir.join("stdout.log")).map_err(|e| e.to_string())?;
    let stderr_file = File::create_new(ctrl_dir.join("stderr.log")).map_err(|e| e.to_string())?;

    let mut cmd = Command::new(&py);
    cmd.args(["-I", "-B", "-X", "utf8"])
        .arg(&driver_path)
        .arg("--live")
        .arg(&dsl_path)
        .arg("--confirmed")
        .arg("--runtime-options")
        .arg(&opts_path)
        .arg("--control-dir")
        .arg(&ctrl_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file));
    for k in ["PYTHONPATH", "PYTHONHOME", "SCRAPY_SETTINGS_MODULE", "SCRAPY_PROJECT"] {
        cmd.env_remove(k);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 {} 真网页采集进程：{e}", runtime))?;

    let started_at = now_str();
    let state = Arc::new(Mutex::new(LiveRunState {
        run_id: run_id.clone(),
        task_id: task_id.clone(),
        workflow_name: wf_name.clone(),
        runtime: runtime.clone(),
        table_name: table_name.clone(),
        status: "starting".into(),
        started_at: started_at.clone(),
        started_instant: Instant::now(),
        ended_at: String::new(),
        pages_visited: 0,
        total_rows: 0,
        ingested_rows: 0,
        new_count: 0,
        changed_count: 0,
        same_count: 0,
        batch_flushes: 0,
        dropped: 0,
        duplicates: 0,
        current_url: start_url.clone(),
        manual_pause_note: String::new(),
        manual_pause_kind: String::new(),
        error: String::new(),
        preview_seq: 0,
        preview_rows: VecDeque::new(),
        columns: Vec::new(),
        events: Vec::new(),
        ingest_summary: Value::Null,
        applied_runtime: Value::Null,
        control_dir: ctrl_dir,
        stop_requested_at: None,
        background: options.background.unwrap_or(false),
        frame_seq: 0,
        frame_url: String::new(),
        frame_action: String::new(),
        frame_message: String::new(),
        frame_ts: 0,
        frame_mime: String::new(),
        frame_bytes: Arc::from(&[][..]),
        frame_width: 0,
        frame_height: 0,
        frame_rect: Value::Null,
        action_seq: 0,
        trace_seq: 0,
        traces: Vec::new(),
        trace_shots: HashMap::new(),
        trace_shot_order: VecDeque::new(),
    }));

    registry()
        .lock()
        .map_err(|_| "运行注册表锁不可用".to_string())?
        .insert(run_id.clone(), state.clone());

    let _ = crate::extensions::events::emit_lifecycle_event(workspace, crate::extensions::events::TaskLifecycleEvent::OnRunStart, &task_id, &run_id, &runtime, json!({ "workflowName": wf_name, "startUrl": start_url }));

    spawn_monitor_thread(
        child,
        temp_dir,
        workspace.to_path_buf(),
        checked,
        state,
        proxy_fail_th,
        proxy_cd_ms,
        options.skip_offset.unwrap_or(0),
    );

    let concurrency = concurrency_advice();
    let concurrency_warning = concurrency
        .get("warning")
        .and_then(Value::as_str)
        .map(str::to_owned);

    Ok(json!({
        "ok": true,
        "runId": run_id,
        "taskId": task_id,
        "workflowName": wf_name,
        "runtime": runtime,
        "tableName": table_name,
        "status": "starting",
        "startUrl": start_url,
        "startedAt": started_at,
        "concurrency": concurrency,
        "concurrencyWarning": concurrency_warning,
    }))
}

pub fn poll_live_run(run_id: &str, since_event: usize) -> Result<Value> {
    poll_live_run_since(run_id, since_event, None, None)
}

pub fn poll_live_run_since(
    run_id: &str,
    since_event: usize,
    since_preview: Option<u64>,
    since_trace: Option<u64>,
) -> Result<Value> {
    read_live_state(run_id, |st| live_snapshot(st, since_event, since_preview, since_trace))
}

pub(crate) fn live_run_summary(run_id: &str) -> Result<Value> {
    read_live_state(run_id, |st| json!({
        "status": reported_status(st),
        "endedAt": st.ended_at,
        "runtime": st.runtime,
        "totalRows": st.total_rows,
        "pagesVisited": st.pages_visited,
        "ingestSummary": st.ingest_summary,
        "error": st.error,
        "manualPauseNote": st.manual_pause_note,
    }))
}

fn read_live_state(run_id: &str, read: impl FnOnce(&LiveRunState) -> Value) -> Result<Value> {
    let entry = registry()
        .lock()
        .map_err(|_| "运行注册表锁不可用".to_string())?
        .get(run_id)
        .cloned()
        .ok_or_else(|| format!("未找到真网页运行实例：{run_id}"))?;
    let st = entry.lock().map_err(|_| "运行状态锁不可用".to_string())?;
    Ok(read(&st))
}

fn live_snapshot(
    st: &LiveRunState,
    since_event: usize,
    since_preview: Option<u64>,
    since_trace: Option<u64>,
) -> Value {
    let start_idx = since_event.min(st.events.len());
    let delta_events = &st.events[start_idx..];
    let elapsed_ms = st.started_instant.elapsed().as_millis() as u64;
    let rows_per_sec = if elapsed_ms > 0 {
        ((st.total_rows as f64) / (elapsed_ms as f64 / 1000.0) * 10.0).round() / 10.0
    } else {
        0.0
    };
    let mut snapshot = json!({
        "ok": true,
        "runId": st.run_id,
        "taskId": st.task_id,
        "workflowName": st.workflow_name,
        "runtime": st.runtime,
        "tableName": st.table_name,
        "status": reported_status(st),
        "startedAt": st.started_at,
        "endedAt": st.ended_at,
        "elapsedMs": elapsed_ms,
        "pagesVisited": st.pages_visited,
        "totalRows": st.total_rows,
        "ingestedRows": st.ingested_rows,
        "newCount": st.new_count,
        "changedCount": st.changed_count,
        "sameCount": st.same_count,
        "batchFlushes": st.batch_flushes,
        "rowsPerSec": rows_per_sec,
        "dropped": st.dropped,
        "duplicates": st.duplicates,
        "currentUrl": st.current_url,
        "manualPauseNote": st.manual_pause_note,
        "manualPauseKind": st.manual_pause_kind,
        "error": st.error,
        "columns": st.columns,
        "previewSeq": st.preview_seq,
        "traceSeq": st.trace_seq,
        "eventTotal": st.events.len(),
        "events": delta_events,
        "ingestSummary": st.ingest_summary,
        "appliedRuntime": st.applied_runtime,
        "liveFrame": if st.frame_seq > 0 {
            json!({
                "seq": st.frame_seq,
                "url": st.frame_url,
                "action": st.frame_action,
                "message": st.frame_message,
                "ts": st.frame_ts,
                "bytes": st.frame_bytes.len(),
                "width": st.frame_width,
                "height": st.frame_height,
                "rect": st.frame_rect,
            })
        } else {
            Value::Null
        },
    });
    // Progress events can advance total_rows before the corresponding rows arrive.
    if since_preview != Some(st.preview_seq) {
        snapshot["rows"] = Value::Array(st.preview_rows.iter().cloned().collect());
    }
    if since_trace != Some(st.trace_seq) {
        snapshot["traces"] = Value::Array(st.traces.clone());
    }
    snapshot
}

pub fn live_frame(run_id: &str, since_seq: Option<u64>) -> Result<Value> {
    let entry = registry()
        .lock()
        .map_err(|_| "运行注册表锁不可用".to_string())?
        .get(run_id)
        .cloned()
        .ok_or_else(|| format!("未找到真网页运行实例：{run_id}"))?;
    let st = entry.lock().map_err(|_| "运行状态锁不可用".to_string())?;
    if st.frame_seq == 0 || st.frame_bytes.is_empty() {
        return Ok(json!({
            "ok": false,
            "runId": run_id,
            "reason": "no_frame",
            "message": "尚未收到浏览器网页画面",
        }));
    }
    if since_seq.is_some_and(|s| s == st.frame_seq) {
        return Ok(json!({
            "ok": true,
            "runId": run_id,
            "seq": st.frame_seq,
            "unchanged": true,
        }));
    }
    let seq = st.frame_seq;
    let url = st.frame_url.clone();
    let action = st.frame_action.clone();
    let message = st.frame_message.clone();
    let ts = st.frame_ts;
    let width = if st.frame_width > 0 { st.frame_width } else { 1280 };
    let height = if st.frame_height > 0 { st.frame_height } else { 720 };
    let rect = st.frame_rect.clone();
    let mime = if st.frame_mime.is_empty() { "image/jpeg".to_owned() } else { st.frame_mime.clone() };
    let frame_bytes = Arc::clone(&st.frame_bytes);
    drop(st);
    let data = base64_encode(&frame_bytes);
    Ok(json!({
        "ok": true,
        "runId": run_id,
        "seq": seq,
        "url": url,
        "action": action,
        "message": message,
        "ts": ts,
        "mime": mime,
        "width": width,
        "height": height,
        "rect": rect,
        "dataUrl": format!("data:{mime};base64,{data}"),
    }))
}

pub fn live_trace_shot(run_id: &str, trace_id: u64) -> Result<Value> {
    let entry = registry()
        .lock()
        .map_err(|_| "运行注册表锁不可用".to_string())?
        .get(run_id)
        .cloned()
        .ok_or_else(|| format!("未找到真网页运行实例：{run_id}"))?;
    let st = entry.lock().map_err(|_| "运行状态锁不可用".to_string())?;
    let Some(bytes) = st.trace_shots.get(&trace_id).cloned() else {
        return Ok(json!({ "ok": false, "traceId": trace_id }));
    };
    drop(st);
    let data = base64_encode(&bytes);
    Ok(json!({
        "ok": true,
        "traceId": trace_id,
        "mime": "image/jpeg",
        "dataUrl": format!("data:image/jpeg;base64,{data}"),
    }))
}

pub fn enqueue_live_action(run_id: &str, action: &Value) -> Result<Value> {
    let kind = action
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let num_arg = |key: &str, lo: f64, hi: f64, default: f64| -> f64 {
        action
            .get(key)
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(lo, hi))
            .unwrap_or(default)
    };
    let mut payload = serde_json::Map::new();
    payload.insert("action".into(), Value::String(kind.clone()));
    match kind.as_str() {
        "click" => {
            payload.insert("x".into(), json!(num_arg("x", 0.0, 30000.0, 0.0)));
            payload.insert("y".into(), json!(num_arg("y", 0.0, 30000.0, 0.0)));
            let button = match action.get("button").and_then(Value::as_str).unwrap_or("left") {
                "right" => "right",
                "middle" => "middle",
                _ => "left",
            };
            payload.insert("button".into(), Value::String(button.to_owned()));
        }
        "drag" => {
            payload.insert("x1".into(), json!(num_arg("x1", 0.0, 30000.0, 0.0)));
            payload.insert("y1".into(), json!(num_arg("y1", 0.0, 30000.0, 0.0)));
            payload.insert("x2".into(), json!(num_arg("x2", 0.0, 30000.0, 0.0)));
            payload.insert("y2".into(), json!(num_arg("y2", 0.0, 30000.0, 0.0)));
            let button = match action.get("button").and_then(Value::as_str).unwrap_or("left") {
                "right" => "right",
                "middle" => "middle",
                _ => "left",
            };
            payload.insert("button".into(), Value::String(button.to_owned()));
            let steps = action
                .get("steps")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
                .map(|v| v.round().clamp(2.0, 40.0) as u64)
                .unwrap_or(12);
            payload.insert("steps".into(), json!(steps));
        }
        "scroll" => {
            payload.insert("x".into(), json!(num_arg("x", 0.0, 30000.0, 0.0)));
            payload.insert("y".into(), json!(num_arg("y", 0.0, 30000.0, 0.0)));
            payload.insert("dx".into(), json!(num_arg("dx", -30000.0, 30000.0, 0.0)));
            payload.insert("dy".into(), json!(num_arg("dy", -30000.0, 30000.0, 0.0)));
        }
        "key" => {
            let key = action
                .get("key")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_owned();
            if key.is_empty() || key.chars().count() > 64 {
                return Err("预览按键参数无效".into());
            }
            payload.insert("key".into(), Value::String(key));
        }
        "text" => {
            let text: String = action
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .take(2000)
                .collect();
            if text.is_empty() {
                return Err("预览输入文本为空".into());
            }
            payload.insert("text".into(), Value::String(text));
        }
        "back" | "forward" | "reload" => {}
        other => return Err(format!("不支持的预览交互动作：{other}")),
    }

    let entry = registry()
        .lock()
        .map_err(|_| "运行注册表锁不可用".to_string())?
        .get(run_id)
        .cloned()
        .ok_or_else(|| format!("未找到真网页运行实例：{run_id}"))?;
    let mut st = entry.lock().map_err(|_| "运行状态锁不可用".to_string())?;
    if !matches!(st.status.as_str(), "paused" | "manual_pause") {
        return Ok(json!({
            "ok": false,
            "runId": run_id,
            "reason": "not_paused",
            "message": "请先暂停任务后再与预览网页交互",
        }));
    }
    let control_dir = st.control_dir.clone();
    if !control_dir.exists() {
        return Ok(json!({
            "ok": false,
            "runId": run_id,
            "reason": "not_running",
            "message": "任务已结束，无法继续交互",
        }));
    }
    st.action_seq += 1;
    let seq = st.action_seq;
    drop(st);
    let path = control_dir.join(format!("preview_action_{seq:08}.json"));
    let tmp = control_dir.join(format!(".preview_action_{seq:08}.json.tmp"));
    let body = serde_json::to_vec(&Value::Object(payload)).map_err(|e| e.to_string())?;
    fs::write(&tmp, body).map_err(|e| e.to_string())?;
    if let Err(err) = fs::rename(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入预览交互指令失败：{err}"));
    }
    Ok(json!({ "ok": true, "runId": run_id, "seq": seq, "action": kind }))
}

/// Compact snapshot for paired LAN clients; omits frames and full preview payloads.
pub fn list_live_run_summaries(limit: usize) -> Vec<Value> {
    let entries: Vec<_> = match registry().lock() {
        Ok(runs) => runs.values().cloned().collect(),
        Err(_) => return Vec::new(),
    };
    let mut out = Vec::new();
    for entry in entries {
        if let Ok(st) = entry.lock() {
            out.push(json!({
                "runId": st.run_id,
                "taskId": st.task_id,
                "workflowName": st.workflow_name,
                "runtime": st.runtime,
                "status": reported_status(&st),
                "startedAt": st.started_at,
                "endedAt": st.ended_at,
                "pagesVisited": st.pages_visited,
                "totalRows": st.total_rows,
                "currentUrl": sanitize_log_text(&st.current_url),
                "manualPauseNote": st.manual_pause_note,
                "error": sanitize_log_text(&st.error),
            }));
        }
    }
    out.sort_by(|a, b| {
        let rank = |v: &Value| match v["status"].as_str().unwrap_or("") {
            "awaiting_manual" | "manual_pause" | "paused" => 0,
            "running" | "starting" => 1,
            _ => 2,
        };
        rank(a).cmp(&rank(b)).then_with(|| b["startedAt"].as_str().cmp(&a["startedAt"].as_str()))
    });
    out.truncate(limit.min(50));
    out
}

pub fn live_run_mobile_detail(run_id: &str) -> Result<Value> {
    read_live_state(run_id, |st| {
        let elapsed_ms = st.started_instant.elapsed().as_millis() as u64;
        let rows_per_sec = if elapsed_ms > 0 {
            (st.total_rows as f64 / (elapsed_ms as f64 / 1000.0) * 10.0).round() / 10.0
        } else { 0.0 };
        let events: Vec<LiveEvent> = st.events.iter().rev().take(40).cloned().collect::<Vec<_>>()
            .into_iter().rev().collect();
        let rows: Vec<Value> = st.preview_rows.iter().rev().take(20).cloned().collect::<Vec<_>>()
            .into_iter().rev().collect();
        json!({
            "ok": true,
            "runId": st.run_id,
            "taskId": st.task_id,
            "workflowName": st.workflow_name,
            "status": reported_status(st),
            "pagesVisited": st.pages_visited,
            "totalRows": st.total_rows,
            "rowsPerSec": rows_per_sec,
            "currentUrl": sanitize_log_text(&st.current_url),
            "manualPauseNote": st.manual_pause_note,
            "error": sanitize_log_text(&st.error),
            "columns": st.columns,
            "events": events,
            "rows": rows,
        })
    })
}

pub fn control_live_run(run_id: &str, action: &str) -> Result<Value> {
    let entry = registry()
        .lock()
        .map_err(|_| "运行注册表锁不可用".to_string())?
        .get(run_id)
        .cloned()
        .ok_or_else(|| format!("未找到真网页运行实例：{run_id}"))?;
    let (control_dir, current_status) = {
        let st = entry.lock().map_err(|_| "运行状态锁不可用".to_string())?;
        (st.control_dir.clone(), st.status.clone())
    };
    if !control_dir.exists() {
        return Ok(json!({ "ok": true, "runId": run_id, "status": current_status, "note": "任务已结束" }));
    }
    match action {
        "pause" => {
            fs::write(control_dir.join("pause.flag"), b"1").map_err(|e| e.to_string())?;
            let mut st = entry.lock().map_err(|_| "运行状态锁不可用".to_string())?;
            push_event(&mut st, "info", "control", "user", "已发送暂停指令");
            Ok(json!({ "ok": true, "runId": run_id, "action": action, "status": st.status }))
        }
        "resume" => {
            let _ = fs::remove_file(control_dir.join("pause.flag"));
            fs::write(control_dir.join("resume.flag"), b"1").map_err(|e| e.to_string())?;
            let mut st = entry.lock().map_err(|_| "运行状态锁不可用".to_string())?;
            push_event(&mut st, "info", "control", "user", "已发送人工恢复指令");
            Ok(json!({ "ok": true, "runId": run_id, "action": action, "status": st.status }))
        }
        "stop" => {
            let _ = fs::remove_file(control_dir.join("pause.flag"));
            fs::write(control_dir.join("stop.flag"), b"1").map_err(|e| e.to_string())?;
            let mut st = entry.lock().map_err(|_| "运行状态锁不可用".to_string())?;
            st.stop_requested_at = Some(Instant::now());
            push_event(&mut st, "warn", "control", "user", "已发送优雅停止指令");
            Ok(json!({ "ok": true, "runId": run_id, "action": action, "status": st.status }))
        }
        other => Err(format!("不支持的运行控制指令：{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_log_text_redacts_secrets() {
        let s1 = sanitize_log_text("connect http://alice:supersecret@proxy.example.com:8080 ok");
        assert!(!s1.contains("supersecret"));
        assert!(s1.contains("***:***@proxy.example.com:8080"));

        let s2 = sanitize_log_text("Header Authorization: Bearer sk-1234567890abcdef; next=ok");
        assert!(!s2.contains("sk-1234567890abcdef"));
        assert!(s2.contains("[REDACTED]"));

        let s3 = sanitize_log_text("https://api.example.com/v1?api_key=MYKEY123&page=2");
        assert!(!s3.contains("MYKEY123"));
        assert!(s3.contains("&page=2"));
    }

    #[test]
    fn live_runner_rejects_invalid_dsl_and_unknown_run_id() {
        let dir = tempfile::tempdir().unwrap();
        let bad = json!({
            "version": "2.0",
            "name": "演示地址阻断",
            "enginePolicy": "auto",
            "root": {
                "id": "nav1",
                "type": "navigate",
                "name": "打开",
                "url": "https://example.invalid/",
                "children": [
                    { "id": "e1", "type": "extract_data", "name": "提取", "fields": [{"id": "f1", "name": "标题"}] }
                ]
            }
        });
        assert!(start_live_run(dir.path(), &bad, LiveRunOptions::default()).is_err());
        assert!(poll_live_run("live_nonexistent", 0).is_err());
        assert!(control_live_run("live_nonexistent", "resume").is_err());
    }

    #[test]
    fn streaming_batch_upsert_persists_live_and_tracks_changes() {
        let dir = tempfile::tempdir().unwrap();
        let dsl = json!({
            "version": "2.0",
            "name": "Streaming Upsert Test",
            "enginePolicy": "scrapy",
            "settings": { "timeoutSec": 15, "dedupFields": ["sku"] },
            "root": {
                "id": "nav1",
                "type": "navigate",
                "name": "Open",
                "url": "https://books.toscrape.com/",
                "children": [{
                    "id": "ext1",
                    "type": "extract_data",
                    "name": "Extract",
                    "useLoopItem": false,
                    "fields": [
                        { "id": "f1", "name": "sku", "extractType": "text", "locator": { "kind": "css", "value": ".sku" } },
                        { "id": "f2", "name": "price", "extractType": "text", "locator": { "kind": "css", "value": ".price" } }
                    ]
                }]
            }
        });
        let state = Arc::new(Mutex::new(LiveRunState {
            run_id: "live_test_stream".into(),
            task_id: "task_stream".into(),
            workflow_name: "Streaming Upsert Test".into(),
            runtime: "scrapy".into(),
            table_name: "stream_books".into(),
            status: "running".into(),
            started_at: now_str(),
            started_instant: Instant::now(),
            ended_at: String::new(),
            pages_visited: 1,
            total_rows: 0,
            ingested_rows: 0,
            new_count: 0,
            changed_count: 0,
            same_count: 0,
            batch_flushes: 0,
            dropped: 0,
            duplicates: 0,
            current_url: "https://books.toscrape.com/".into(),
            manual_pause_note: String::new(),
            manual_pause_kind: String::new(),
            error: String::new(),
            preview_seq: 0,
            preview_rows: VecDeque::new(),
            columns: Vec::new(),
            events: Vec::new(),
            ingest_summary: Value::Null,
            applied_runtime: Value::Null,
            control_dir: dir.path().to_path_buf(),
            stop_requested_at: None,
            background: false,
            frame_seq: 0,
            frame_url: String::new(),
            frame_action: String::new(),
            frame_message: String::new(),
            frame_ts: 0,
            frame_mime: String::new(),
            frame_bytes: Arc::from(&[][..]),
            frame_width: 0,
            frame_height: 0,
            frame_rect: Value::Null,
            action_seq: 0,
            trace_seq: 0,
            traces: Vec::new(),
            trace_shots: HashMap::new(),
            trace_shot_order: VecDeque::new(),
        }));

        let mut acc = StreamIngestAcc::new();
        acc.push_row(json!({ "sku": "A1", "price": "19.9" }), &state);
        acc.push_row(json!({ "sku": "A2", "price": "29.9" }), &state);
        acc.flush(dir.path(), &dsl, "stream_books", &state, true);
        assert_eq!(acc.total_ingested, 2);
        assert_eq!(acc.total_new, 2);
        assert_eq!(acc.batch_flushes, 1);
        let cp = crate::checkpoint_store::load_checkpoint(dir.path(), "task_stream")
            .unwrap().unwrap();
        assert_eq!(cp.status, "running");
        assert_eq!(cp.resume_plan.list_offset, 2);

        // Second streaming batch: A1 changed price, A2 unchanged -> verifies live Upsert change tracking!
        acc.push_row(json!({ "sku": "A1", "price": "15.0" }), &state);
        acc.push_row(json!({ "sku": "A2", "price": "29.9" }), &state);
        acc.flush(dir.path(), &dsl, "stream_books", &state, true);
        assert_eq!(acc.total_ingested, 4);
        assert_eq!(acc.total_new, 2);
        assert_eq!(acc.total_changed, 1);
        assert_eq!(acc.total_same, 1);
        assert_eq!(acc.batch_flushes, 2);
        let mut st = state.lock().unwrap();
        assert_eq!(st.ingested_rows, 4);
        assert_eq!(st.changed_count, 1);
        let full = live_snapshot(&st, 0, None, None);
        assert_eq!(full["previewSeq"], 4);
        assert_eq!(full["rows"].as_array().unwrap().len(), 4);
        let idle = live_snapshot(&st, 0, Some(4), Some(0));
        assert!(idle.get("traces").is_none());
        assert!(idle.get("rows").is_none());
        assert_eq!(idle["events"], full["events"]);
        assert_eq!(live_snapshot(&st, 0, Some(2), None)["rows"], full["rows"]);
        apply_stream_event(&mut st, &json!({"event":"step_start","traceId":1}));
        let started = live_snapshot(&st, 0, Some(4), Some(0));
        assert_eq!(started["traces"][0]["status"], "running");
        apply_stream_event(&mut st, &json!({"event":"step_end","traceId":1,"status":"success"}));
        let ended = live_snapshot(&st, 0, Some(4), started["traceSeq"].as_u64());
        assert_eq!(ended["traces"][0]["status"], "success");
        assert!(ended.get("rows").is_none());
        drop(st);
        for i in 0..MAX_PREVIEW_ROWS {
            acc.push_row(json!({"sku": i, "price": "x".repeat(512)}), &state);
        }
        let st = state.lock().unwrap();
        let refreshed = live_snapshot(&st, 0, Some(4), Some(st.trace_seq));
        assert_eq!(refreshed["rows"][0]["sku"], 0);
        let quiet = live_snapshot(&st, 0, Some(st.preview_seq), Some(st.trace_seq));
        assert!(quiet.get("rows").is_none());
        let full_bytes = refreshed.to_string().len();
        let quiet_bytes = quiet.to_string().len();
        println!("preview bytes: {full_bytes} -> {quiet_bytes}");
        assert!(quiet_bytes < full_bytes);
        drop(st);

        // The driver can finish successfully while the last DB write fails.
        acc.push_row(json!({"sku":"bad", "price":"x".repeat(65_537)}), &state);
        {
            let mut st = state.lock().unwrap();
            apply_stream_event(&mut st, &json!({"event":"completed"}));
            assert_eq!(reported_status(&st), "running");
        }
        finalize_run_persistence(dir.path(), &dsl, &mut acc, &state);
        {
            let mut st = state.lock().unwrap();
            st.ended_at = now_str();
            assert_eq!(reported_status(&st), "failed");
            assert!(st.error.contains("入库失败"));
            assert_eq!(st.ingested_rows, 4);
        }
        let saved = crate::checkpoint_store::load_checkpoint(dir.path(), "task_stream")
            .unwrap().unwrap();
        assert_eq!(saved.status, "failed");
        assert_eq!(saved.resume_plan.list_offset, 4);
        let conn = crate::storage::open_db(&workspace_db_path(dir.path())).unwrap();
        let run: (String, i64) = conn.query_row(
            "SELECT status, item_count FROM runs WHERE id = 'live_test_stream'",
            [], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(run, ("failed".into(), 4));
    }
}
