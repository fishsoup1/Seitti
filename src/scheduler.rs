//! Unattended Local Scheduler, CLI Task Runner, Autostart & Metrics (`docs/PRD.md` §4.3 & §4.6.6).
//!
//! Implements `crate::adapters::Scheduler` backed by `opensilk.sqlite` `schedules` table.

use crate::{
    Result,
    adapters::{NotificationPayload, ProxyPool, ScheduleSpec, Scheduler},
    checkpoint_store::save_checkpoint,
    live_runner::{LiveRunOptions, live_run_summary, sanitize_log_text, start_live_run},
    notifier::dispatch_notification,
    proxy_pool::SqliteProxyPool,
    storage::{now_str, open_db, workspace_db_path},
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const DESKTOP_PREFS_KEY: &str = "desktop_prefs";
const RUN_REG_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_REG_VAL: &str = "OpenSilkWorkbench";

static SCHEDULER_PAUSED: AtomicBool = AtomicBool::new(false);
static ACTIVE_RUNS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
static QUEUED_SCHEDULES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn active_runs() -> &'static Mutex<HashMap<String, String>> {
    ACTIVE_RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn queued_schedules() -> &'static Mutex<HashSet<String>> {
    QUEUED_SCHEDULES.get_or_init(|| Mutex::new(HashSet::new()))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPrefs {
    #[serde(default = "d_true")]
    pub minimize_to_tray_on_close: bool,
    #[serde(default)]
    pub launch_on_startup: bool,
    #[serde(default = "d_true")]
    pub notify_on_human_pause: bool,
    #[serde(default = "d_true")]
    pub notify_on_failure: bool,
    #[serde(default)]
    pub notify_on_complete: bool,
}

fn d_true() -> bool { true }

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            minimize_to_tray_on_close: true,
            launch_on_startup: false,
            notify_on_human_pause: true,
            notify_on_failure: true,
            notify_on_complete: false,
        }
    }
}

use std::sync::atomic::AtomicI8;

// -1 = uninitialized, 0 = false, 1 = true
static MINIMIZE_TO_TRAY_CACHE: AtomicI8 = AtomicI8::new(-1);

pub fn cached_minimize_to_tray(workspace: &Path) -> bool {
    match MINIMIZE_TO_TRAY_CACHE.load(Ordering::Relaxed) {
        0 => false,
        1 => true,
        _ => load_desktop_prefs(workspace).minimize_to_tray_on_close,
    }
}

pub fn load_desktop_prefs(workspace: &Path) -> DesktopPrefs {
    let Ok(conn) = open_db(&workspace_db_path(workspace)) else {
        return DesktopPrefs::default();
    };
    let raw: Option<String> = conn
        .query_row("SELECT value_json FROM app_settings WHERE key=?1", params![DESKTOP_PREFS_KEY], |r| r.get(0))
        .ok();
    let prefs: DesktopPrefs = raw.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    MINIMIZE_TO_TRAY_CACHE.store(i8::from(prefs.minimize_to_tray_on_close), Ordering::Relaxed);
    prefs
}

pub fn save_desktop_prefs(workspace: &Path, prefs: &DesktopPrefs) -> Result<DesktopPrefs> {
    let conn = open_db(&workspace_db_path(workspace))?;
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
        params![DESKTOP_PREFS_KEY, serde_json::to_string(prefs).map_err(|e| e.to_string())?, now_str()],
    )
    .map_err(|e| e.to_string())?;
    MINIMIZE_TO_TRAY_CACHE.store(i8::from(prefs.minimize_to_tray_on_close), Ordering::Relaxed);
    Ok(prefs.clone())
}

// ---------------------------------------------------------------------------
// 5-field standard Cron parser (minute hour dom month dow) — zero crates
// ---------------------------------------------------------------------------

fn parse_cron_field(field: &str, min: u32, max: u32) -> Result<Vec<u32>> {
    let mut vals = HashSet::new();
    for part in field.trim().split(',') {
        let p = part.trim();
        if p.is_empty() {
            return Err(format!("Cron 字段为空：{field}"));
        }
        let (range_part, step) = match p.split_once('/') {
            Some((r, s)) => (r, s.parse::<u32>().map_err(|_| format!("无效 Cron 步长：{p}"))?),
            None => (p, 1),
        };
        if step == 0 {
            return Err(format!("Cron 步长不能为 0：{p}"));
        }
        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((a, b)) = range_part.split_once('-') {
            (
                a.parse::<u32>().map_err(|_| format!("无效 Cron 起点：{p}"))?,
                b.parse::<u32>().map_err(|_| format!("无效 Cron 终点：{p}"))?,
            )
        } else {
            let v = range_part.parse::<u32>().map_err(|_| format!("无效 Cron 数值：{p}"))?;
            (v, v)
        };
        if start < min || end > max || start > end {
            return Err(format!("Cron 范围越界 ({min}..={max})：{p}"));
        }
        let mut cur = start;
        while cur <= end {
            vals.insert(cur);
            cur = cur.saturating_add(step);
        }
    }
    let mut out: Vec<u32> = vals.into_iter().collect();
    out.sort_unstable();
    Ok(out)
}

/// Converts Unix timestamp (seconds) to UTC (year, month 1..12, day 1..31, hour, minute, dow 0=Sun..6=Sat).
fn epoch_secs_to_utc(secs: u64) -> (i32, u32, u32, u32, u32, u32) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = (rem / 3600) as u32;
    let minute = ((rem % 3600) / 60) as u32;
    let dow = ((days + 4).rem_euclid(7)) as u32; // 1970-01-01 was Thursday (4)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = (y + if m <= 2 { 1 } else { 0 }) as i32;
    (year, m, d, hour, minute, dow)
}

pub fn validate_and_next_cron_ms(expr: &str, from_ms: u64) -> Result<u64> {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return Err("Cron 表达式必须包含 5 段：分 时 日 月 周（例如 */5 * * * *）".into());
    }
    let mins = parse_cron_field(parts[0], 0, 59)?;
    let hours = parse_cron_field(parts[1], 0, 23)?;
    let doms = parse_cron_field(parts[2], 1, 31)?;
    let months = parse_cron_field(parts[3], 1, 12)?;
    let dows = parse_cron_field(parts[4], 0, 6)?;

    let mut mins_mask = [false; 60];
    let mut hours_mask = [false; 24];
    let mut doms_mask = [false; 32];
    let mut months_mask = [false; 13];
    let mut dows_mask = [false; 7];
    for v in mins { if (v as usize) < 60 { mins_mask[v as usize] = true; } }
    for v in hours { if (v as usize) < 24 { hours_mask[v as usize] = true; } }
    for v in doms { if (v as usize) < 32 { doms_mask[v as usize] = true; } }
    for v in months { if (v as usize) < 13 { months_mask[v as usize] = true; } }
    for v in dows { if (v as usize) < 7 { dows_mask[v as usize] = true; } }

    // Start searching at the next whole minute and jump invalid months/days/hours directly
    let start_sec = ((from_ms / 1000) / 60 + 1) * 60;
    let limit_sec = start_sec + 366 * 24 * 60 * 60;
    let mut candidate_sec = start_sec;
    while candidate_sec < limit_sec {
        let (_y, mo, d, h, mi, dow) = epoch_secs_to_utc(candidate_sec);
        if !months_mask[mo as usize] || !doms_mask[d as usize] || !dows_mask[dow as usize] {
            candidate_sec += ((23 - h) as u64 * 60 + (60 - mi) as u64) * 60;
            continue;
        }
        if !hours_mask[h as usize] {
            candidate_sec += (60 - mi) as u64 * 60;
            continue;
        }
        if !mins_mask[mi as usize] {
            candidate_sec += 60;
            continue;
        }
        return Ok(candidate_sec * 1000);
    }
    Err("Cron 表达式在未来一年内无有效触发时间".into())
}

fn compute_next_run_ms(cron_expr: &str, interval_min: i64, from_ms: u64) -> Result<u64> {
    if !cron_expr.trim().is_empty() {
        return validate_and_next_cron_ms(cron_expr, from_ms);
    }
    if interval_min > 0 {
        return Ok(from_ms.saturating_add((interval_min as u64).saturating_mul(60_000)));
    }
    Err("定时计划必须配置 Cron 表达式或正数间隔分钟".into())
}

#[derive(Debug, Clone)]
pub struct SqliteScheduler {
    db_path: PathBuf,
}

impl SqliteScheduler {
    pub fn for_workspace(workspace: &Path) -> Self {
        Self {
            db_path: workspace_db_path(workspace),
        }
    }

    pub fn list_schedules_detailed(&self) -> Result<Value> {
        let conn = open_db(&self.db_path)?;
        let mut stmt = conn
            .prepare(
                "SELECT s.id, s.task_id, COALESCE(t.name, s.task_id), s.cron_expr, s.interval_min, s.overlap_policy, s.next_run_at, s.last_run_at, s.enabled, s.updated_at
                 FROM schedules s LEFT JOIN tasks t ON s.task_id = t.id ORDER BY s.updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let next_raw: String = r.get(6)?;
                let next_ms = next_raw.parse::<u64>().unwrap_or(0);
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "taskId": r.get::<_, String>(1)?,
                    "taskName": r.get::<_, String>(2)?,
                    "cronExpr": r.get::<_, String>(3)?,
                    "intervalMin": r.get::<_, i64>(4)?,
                    "overlapPolicy": r.get::<_, String>(5)?,
                    "nextRunAtMs": next_ms,
                    "lastRunAt": r.get::<_, String>(7)?,
                    "enabled": r.get::<_, i64>(8)? != 0,
                    "updatedAt": r.get::<_, String>(9)?,
                }))
            })
            .map_err(|e| e.to_string())?;
        let mut list = Vec::new();
        for r in rows {
            list.push(r.map_err(|e| e.to_string())?);
        }
        Ok(json!({
            "ok": true,
            "paused": SCHEDULER_PAUSED.load(Ordering::Relaxed),
            "schedules": list,
        }))
    }
}

impl Scheduler for SqliteScheduler {
    fn scheduler_kind(&self) -> &'static str {
        "opensilk-local-tray-scheduler"
    }

    fn upsert_schedule(&self, spec: &ScheduleSpec) -> Result<()> {
        let conn = open_db(&self.db_path)?;
        let cron = spec.cron_expr.as_deref().unwrap_or("").trim();
        let interval = spec.interval_min.unwrap_or(0) as i64;
        let overlap = match spec.overlap_policy.trim() {
            "queue" => "queue",
            _ => "skip",
        };
        let next_ms = match spec.next_run_at.as_deref().and_then(|s| s.parse::<u64>().ok()) {
            Some(explicit) if explicit > 0 => explicit,
            _ => compute_next_run_ms(cron, interval, now_ms())?,
        };
        let id = if spec.id.trim().is_empty() {
            format!("sch_{}", &Uuid::new_v4().simple().to_string()[..10])
        } else {
            spec.id.clone()
        };
        conn.execute(
            "INSERT INTO schedules (id, task_id, cron_expr, interval_min, overlap_policy, next_run_at, last_run_at, enabled, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, '', ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id, cron_expr=excluded.cron_expr,
             interval_min=excluded.interval_min, overlap_policy=excluded.overlap_policy,
             next_run_at=excluded.next_run_at, enabled=excluded.enabled, updated_at=excluded.updated_at",
            params![id, spec.task_id, cron, interval, overlap, next_ms.to_string(), i64::from(spec.enabled), now_str()],
        )
        .map_err(|e| format!("保存定时计划失败：{e}"))?;
        Ok(())
    }

    fn remove_schedule(&self, schedule_id: &str) -> Result<bool> {
        let conn = open_db(&self.db_path)?;
        let n = conn.execute("DELETE FROM schedules WHERE id=?1", params![schedule_id]).map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    fn list_schedules(&self) -> Result<Vec<ScheduleSpec>> {
        let conn = open_db(&self.db_path)?;
        let mut stmt = conn
            .prepare("SELECT id, task_id, cron_expr, interval_min, overlap_policy, enabled, next_run_at FROM schedules")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let c: String = r.get(2)?;
                let iv: i64 = r.get(3)?;
                let nr: String = r.get(6)?;
                Ok(ScheduleSpec {
                    id: r.get(0)?,
                    task_id: r.get(1)?,
                    cron_expr: if c.is_empty() { None } else { Some(c) },
                    interval_min: if iv > 0 { Some(iv as u32) } else { None },
                    overlap_policy: r.get(4)?,
                    enabled: r.get::<_, i64>(5)? != 0,
                    next_run_at: if nr.is_empty() { None } else { Some(nr) },
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }
}

fn load_task_for_run(workspace: &Path, task_id: &str) -> Result<(String, Value, Value)> {
    let conn = open_db(&workspace_db_path(workspace))?;
    let (name, wf_raw, set_raw): (String, String, String) = conn
        .query_row(
            "SELECT name, workflow_json, settings_json FROM tasks WHERE id=?1",
            params![task_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|_| format!("未找到任务：{task_id}"))?;
    let dsl: Value = serde_json::from_str(&wf_raw).map_err(|e| format!("任务工作流 JSON 无效：{e}"))?;
    let settings: Value = serde_json::from_str(&set_raw).unwrap_or_else(|_| json!({}));
    Ok((name, dsl, settings))
}

fn setting_bool(settings: &Value, key: &str) -> Option<bool> {
    settings.get(key).and_then(Value::as_bool)
}

fn setting_http_impersonate(settings: &Value) -> Option<String> {
    match settings.get("httpImpersonate") {
        Some(Value::Bool(true)) => Some("chrome".to_owned()),
        Some(Value::Bool(false)) => Some("off".to_owned()),
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
        _ => None,
    }
}

fn task_user_agent(settings: &Value) -> Option<String> {
    const DEFAULT_UA: &str =
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    let raw = settings.get("userAgent").and_then(Value::as_str).map(str::trim).unwrap_or("");
    if raw.is_empty() {
        return None;
    }
    // Mirror the frontend: the legacy default UA conflicts with stealth Chromium headers.
    let stealth = setting_bool(settings, "stealthMode").unwrap_or(true);
    if stealth && raw == DEFAULT_UA {
        return None;
    }
    Some(raw.to_owned())
}

fn is_task_currently_running(task_id: &str) -> bool {
    let run_id = active_runs().lock().ok().and_then(|m| m.get(task_id).cloned());
    let Some(rid) = run_id else {
        return false;
    };
    match live_run_summary(&rid) {
        Ok(p) => {
            let st = p.get("status").and_then(Value::as_str).unwrap_or("");
            let active = matches!(st, "starting" | "running" | "paused" | "manual_pause");
            if !active && let Ok(mut m) = active_runs().lock() {
                m.remove(task_id);
            }
            active
        }
        Err(_) => false,
    }
}

pub fn trigger_task_run(
    workspace: &Path,
    task_id: &str,
    background: bool,
    engine_override: Option<String>,
    allow_loopback_override: Option<bool>,
    manual_pause_timeout_override: Option<u64>,
) -> Result<Value> {
    let (_name, dsl, settings) = load_task_for_run(workspace, task_id)?;
    let opts = LiveRunOptions {
        task_id: Some(task_id.to_owned()),
        engine_override: engine_override
            .or_else(|| settings.get("engineOverride").and_then(Value::as_str).map(str::to_owned)),
        table_name: settings.get("tableName").and_then(Value::as_str).map(str::to_owned),
        delay_ms: settings.get("delayMs").and_then(Value::as_u64),
        jitter_ms: settings.get("jitterMs").and_then(Value::as_u64),
        concurrency: settings.get("concurrency").and_then(Value::as_u64).map(|v| v as u32),
        user_agent: task_user_agent(&settings),
        disable_images: setting_bool(&settings, "disableImages"),
        block_ads: setting_bool(&settings, "blockAds"),
        use_site_session: settings.get("useSiteSession").and_then(Value::as_bool),
        headless: Some(true),
        allow_loopback: allow_loopback_override
            .or_else(|| settings.get("allowLoopback").and_then(Value::as_bool)),
        manual_pause_timeout_sec: manual_pause_timeout_override
            .or_else(|| settings.get("manualPauseTimeoutSec").and_then(Value::as_u64))
            .or(if background { Some(60) } else { None }),
        proxy_policy: settings.get("proxyPolicy").and_then(Value::as_str).map(str::to_owned),
        proxy_region: settings.get("proxyRegion").and_then(Value::as_str).map(str::to_owned),
        proxy_sticky_ms: settings.get("proxyStickyMs").and_then(Value::as_u64),
        stealth_mode: setting_bool(&settings, "stealthMode"),
        solve_cloudflare: setting_bool(&settings, "detectCloudflare"),
        http_impersonate: setting_http_impersonate(&settings),
        auto_throttle: setting_bool(&settings, "autoThrottle"),
        response_cache: setting_bool(&settings, "responseCache"),
        queue_checkpoint: setting_bool(&settings, "queueCheckpoint"),
        network_record: setting_bool(&settings, "networkRecord"),
        background: Some(background),
        ..Default::default()
    };
    let started = start_live_run(workspace, &dsl, opts)?;
    if let Some(rid) = started.get("runId").and_then(Value::as_str)
        && let Ok(mut m) = active_runs().lock()
    {
        m.insert(task_id.to_owned(), rid.to_owned());
    }
    Ok(started)
}

/// Evaluates all enabled due schedules once; spawns due tasks concurrently without blocking.
pub fn tick_due_schedules(workspace: &Path) -> Result<Value> {
    if SCHEDULER_PAUSED.load(Ordering::Relaxed) {
        return Ok(json!({ "ok": true, "paused": true, "triggered": [] }));
    }
    let db_path = workspace_db_path(workspace);
    let conn = open_db(&db_path)?;
    let now = now_ms();
    let mut stmt = conn
        .prepare("SELECT id, task_id, cron_expr, interval_min, overlap_policy, next_run_at FROM schedules WHERE enabled=1")
        .map_err(|e| e.to_string())?;
    let rows: Vec<(String, String, String, i64, String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))
        .map_err(|e| e.to_string())?
        .filter_map(std::result::Result::ok)
        .collect();
    drop(stmt);
    drop(conn);

    let mut triggered = Vec::new();
    let mut skipped = Vec::new();
    let mut due_runs: Vec<(String, String)> = Vec::new();
    let mut skipped_updates: Vec<(String, String)> = Vec::new();
    let mut fired_updates: Vec<(String, String, String)> = Vec::new();
    let ts_now = now_str();
    for (id, task_id, cron, interval, overlap, next_raw) in rows {
        let next_ms = next_raw.parse::<u64>().unwrap_or(0);
        let was_queued = queued_schedules().lock().ok().is_some_and(|q| q.contains(&id));
        if next_ms > now && !was_queued {
            continue;
        }
        if is_task_currently_running(&task_id) {
            if overlap == "queue" && let Ok(mut q) = queued_schedules().lock() {
                q.insert(id.clone());
            }
            skipped.push(json!({ "scheduleId": id, "taskId": task_id, "policy": overlap }));
            if let Ok(next_after) = compute_next_run_ms(&cron, interval, now) {
                skipped_updates.push((id, next_after.to_string()));
            }
            continue;
        }
        if was_queued && let Ok(mut q) = queued_schedules().lock() {
            q.remove(&id);
        }
        let next_after = compute_next_run_ms(&cron, interval, now).unwrap_or(now + 3_600_000);
        fired_updates.push((id.clone(), ts_now.clone(), next_after.to_string()));
        due_runs.push((id, task_id));
    }
    if !skipped_updates.is_empty() || !fired_updates.is_empty() {
        let conn2 = open_db(&db_path)?;
        let tx = conn2.unchecked_transaction().map_err(|e| e.to_string())?;
        for (id, next_s) in skipped_updates {
            let _ = tx.execute(
                "UPDATE schedules SET next_run_at=?2, updated_at=?3 WHERE id=?1",
                params![id, next_s, ts_now],
            );
        }
        for (id, last_s, next_s) in fired_updates {
            let _ = tx.execute(
                "UPDATE schedules SET last_run_at=?2, next_run_at=?3, updated_at=?2 WHERE id=?1",
                params![id, last_s, next_s],
            );
        }
        let _ = tx.commit();
    }
    for (id, task_id) in due_runs {
        match trigger_task_run(workspace, &task_id, true, None, None, None) {
            Ok(res) => {
                if let Some(warning) = res.get("concurrencyWarning").and_then(Value::as_str) {
                    let _ = dispatch_notification(
                        workspace,
                        &NotificationPayload {
                            title: format!("并发超过本机建议值：{task_id}"),
                            body: sanitize_log_text(warning),
                            severity: "warning".into(),
                            task_id: Some(task_id.clone()),
                            run_id: res.get("runId").and_then(Value::as_str).map(str::to_owned),
                        },
                    );
                }
                triggered.push(json!({ "scheduleId": id, "taskId": task_id, "runId": res["runId"] }))
            }
            Err(e) => {
                let _ = dispatch_notification(
                    workspace,
                    &NotificationPayload {
                        title: format!("定时任务启动失败：{task_id}"),
                        body: sanitize_log_text(&e),
                        severity: "error".into(),
                        task_id: Some(task_id.clone()),
                        run_id: None,
                    },
                );
                triggered.push(json!({ "scheduleId": id, "taskId": task_id, "error": sanitize_log_text(&e) }));
            }
        }
    }
    Ok(json!({ "ok": true, "triggered": triggered, "skipped": skipped }))
}

/// Called by `live_runner` monitor thread when a background task hits `paused_needs_human` or terminates.
pub fn on_background_live_event(
    workspace: &Path,
    task_id: &str,
    run_id: &str,
    workflow_name: &str,
    rows_captured: usize,
    current_url: &str,
    ev: &Value,
) {
    let kind = ev.get("event").and_then(Value::as_str).unwrap_or("");
    let prefs = load_desktop_prefs(workspace);
    match kind {
        "paused_needs_human" => {
            let note = sanitize_log_text(
                ev.get("note")
                    .and_then(Value::as_str)
                    .unwrap_or("后台定时任务遇到登录或人机校验，已保存断点并挂起，等待人工介入"),
            );
            let _ = save_checkpoint(
                workspace,
                json!({
                    "taskId": task_id,
                    "workflowName": workflow_name,
                    "status": "paused_needs_human",
                    "resumePlan": {
                        "version": 1,
                        "taskId": task_id,
                        "runId": run_id,
                        "processedItems": rows_captured,
                        "currentUrl": current_url,
                        "note": note,
                    },
                    "events": [ev],
                }),
            );
            if prefs.notify_on_human_pause {
                let _ = dispatch_notification(
                    workspace,
                    &NotificationPayload {
                        title: format!("任务需要人工接管：{workflow_name}"),
                        body: format!("任务 {task_id} 已保存断点（已采 {rows_captured} 条）并暂停：{note}"),
                        severity: "warning".into(),
                        task_id: Some(task_id.to_owned()),
                        run_id: Some(run_id.to_owned()),
                    },
                );
            }
        }
        "failed" if prefs.notify_on_failure => {
            let err = sanitize_log_text(ev.get("error").and_then(Value::as_str).unwrap_or("任务执行失败"));
            let _ = dispatch_notification(
                workspace,
                &NotificationPayload {
                    title: format!("后台任务失败：{workflow_name}"),
                    body: format!("任务 {task_id} 失败：{err}"),
                    severity: "error".into(),
                    task_id: Some(task_id.to_owned()),
                    run_id: Some(run_id.to_owned()),
                },
            );
        }
        "completed" if prefs.notify_on_complete => {
            let _ = dispatch_notification(
                workspace,
                &NotificationPayload {
                    title: format!("后台任务完成：{workflow_name}"),
                    body: format!("任务 {task_id} 已完成，共采集 {rows_captured} 条记录。"),
                    severity: "info".into(),
                    task_id: Some(task_id.to_owned()),
                    run_id: Some(run_id.to_owned()),
                },
            );
        }
        _ => {}
    }
}

/// Synchronous task execution for `opensilk-cli run <task_id>`.
pub fn run_task_cli(
    workspace: &Path,
    task_id: &str,
    engine_override: Option<String>,
    allow_loopback: bool,
    timeout_sec: u64,
) -> Result<Value> {
    let started = trigger_task_run(
        workspace,
        task_id,
        true,
        engine_override,
        if allow_loopback { Some(true) } else { None },
        Some(timeout_sec.min(120)),
    )?;
    let run_id = started
        .get("runId")
        .and_then(Value::as_str)
        .ok_or("missing runId")?
        .to_owned();
    let deadline = std::time::Instant::now() + Duration::from_secs(timeout_sec.clamp(10, 3600));
    loop {
        std::thread::sleep(Duration::from_millis(200));
        let p = live_run_summary(&run_id)?;
        let st = p.get("status").and_then(Value::as_str).unwrap_or("");
        let finalized = !p.get("endedAt").and_then(Value::as_str).unwrap_or("").is_empty();
        if finalized && matches!(st, "completed" | "failed" | "stopped") {
            return Ok(json!({
                "ok": st == "completed",
                "status": if st == "completed" { "success" } else { st },
                "runId": run_id,
                "taskId": task_id,
                "runtime": p["runtime"],
                "totalRows": p["totalRows"],
                "pagesVisited": p["pagesVisited"],
                "ingestSummary": p["ingestSummary"],
                "error": p["error"],
            }));
        }
        if st == "manual_pause" {
            return Ok(json!({
                "ok": false,
                "status": "warning",
                "runStatus": "paused_needs_human",
                "runId": run_id,
                "taskId": task_id,
                "totalRows": p["totalRows"],
                "manualPauseNote": p["manualPauseNote"],
            }));
        }
        if std::time::Instant::now() > deadline {
            let _ = crate::live_runner::control_live_run(&run_id, "stop");
            return Err(format!("CLI 任务执行超时（>{timeout_sec}s）"));
        }
    }
}

/// Aggregates lightweight local operational metrics for the past 7 or 30 days (`PRD.md` §4.6.6).
pub fn query_metrics_dashboard(workspace: &Path, days: usize) -> Result<Value> {
    let conn = open_db(&workspace_db_path(workspace))?;
    let limit = days.clamp(1, 90) as i64;
    let mut stmt = conn
        .prepare(
            "SELECT day, runs_total, runs_ok, runs_failed, rows_captured, proxy_errors, ai_tokens
             FROM metrics_daily ORDER BY day DESC LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let mut series = Vec::new();
    let (mut total_runs, mut ok_runs, mut failed_runs, mut total_rows, mut proxy_errors, mut ai_tokens) =
        (0i64, 0i64, 0i64, 0i64, 0i64, 0i64);
    let rows = stmt
        .query_map(params![limit], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (day, rt, ro, rf, rc, pe, at) = row.map_err(|e| e.to_string())?;
        total_runs += rt;
        ok_runs += ro;
        failed_runs += rf;
        total_rows += rc;
        proxy_errors += pe;
        ai_tokens += at;
        series.push(json!({
            "day": day, "runsTotal": rt, "runsOk": ro, "runsFailed": rf,
            "rowsCaptured": rc, "proxyErrors": pe, "aiTokens": at,
        }));
    }
    series.reverse();
    let success_rate = if total_runs > 0 {
        ((ok_runs as f64 / total_runs as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };
    let active_schedules: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM schedules s JOIN tasks t ON t.id = s.task_id WHERE s.enabled=1",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let proxy_stats = SqliteProxyPool::for_workspace(workspace).stats().unwrap_or_default();
    Ok(json!({
        "ok": true,
        "days": limit,
        "summary": {
            "runsTotal": total_runs,
            "runsOk": ok_runs,
            "runsFailed": failed_runs,
            "successRate": success_rate,
            "rowsCaptured": total_rows,
            "proxyErrors": proxy_errors,
            "aiTokens": ai_tokens,
            "activeSchedules": active_schedules,
            "proxyStats": proxy_stats,
        },
        "series": series,
    }))
}

pub fn set_windows_autostart(enabled: bool) -> Result<bool> {
    if cfg!(test) || std::env::var_os("OPENSILK_TEST_VAULT").is_some() {
        return Ok(enabled);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if enabled {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let val = format!("\"{}\" --minimized", exe.to_string_lossy());
            let mut cmd = Command::new("reg.exe");
            cmd.args(["add", RUN_REG_KEY, "/v", RUN_REG_VAL, "/t", "REG_SZ", "/d", &val, "/f"])
                .stdin(Stdio::null())
                .creation_flags(0x08000000);
            let out = cmd.output().map_err(|e| format!("写入开机自启失败：{e}"))?;
            if !out.status.success() {
                return Err(format!("注册表写入失败：{}", String::from_utf8_lossy(&out.stderr)));
            }
            return Ok(true);
        }
        let mut cmd = Command::new("reg.exe");
        cmd.args(["delete", RUN_REG_KEY, "/v", RUN_REG_VAL, "/f"])
            .stdin(Stdio::null())
            .creation_flags(0x08000000);
        let _ = cmd.output();
        Ok(false)
    }
    #[cfg(not(windows))]
    {
        Ok(enabled)
    }
}

pub fn is_scheduler_paused() -> bool {
    SCHEDULER_PAUSED.load(Ordering::Relaxed)
}

pub fn set_scheduler_paused(paused: bool) -> bool {
    SCHEDULER_PAUSED.store(paused, Ordering::Relaxed);
    paused
}

#[path = "monitor_telemetry.rs"]
mod monitor_telemetry;

pub fn scheduler_action(workspace: &Path, action: &str, payload: &Value) -> Result<Value> {
    // Monitor-only read operations deliberately bypass scheduler and task execution.
    if action == "monitor_host_sample" {
        return Ok(monitor_telemetry::host_sample());
    }
    if action == "monitor_parallel_sample" {
        return monitor_telemetry::parallel_sample();
    }
    if action == "monitor_history" {
        let days = payload.get("days").and_then(Value::as_u64).unwrap_or(7) as usize;
        return monitor_telemetry::history(&workspace_db_path(workspace), days);
    }
    let sched = SqliteScheduler::for_workspace(workspace);
    match action {
        "list" => sched.list_schedules_detailed(),
        "upsert" => {
            let spec = ScheduleSpec {
                id: payload.get("id").and_then(Value::as_str).unwrap_or("").to_owned(),
                task_id: payload.get("taskId").and_then(Value::as_str).ok_or("missing taskId")?.to_owned(),
                cron_expr: payload.get("cronExpr").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(str::to_owned),
                interval_min: payload.get("intervalMin").and_then(Value::as_u64).filter(|&v| v > 0).map(|v| v as u32),
                overlap_policy: payload.get("overlapPolicy").and_then(Value::as_str).unwrap_or("skip").to_owned(),
                enabled: payload.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                next_run_at: payload.get("nextRunAtMs").and_then(Value::as_u64).map(|v| v.to_string()),
            };
            sched.upsert_schedule(&spec)?;
            sched.list_schedules_detailed()
        }
        "delete" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            Ok(json!({ "ok": sched.remove_schedule(id)? }))
        }
        "toggle" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            let enabled = payload.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            let conn = open_db(&workspace_db_path(workspace))?;
            let n = conn
                .execute("UPDATE schedules SET enabled=?2, updated_at=?3 WHERE id=?1", params![id, i64::from(enabled), now_str()])
                .map_err(|e| e.to_string())?;
            Ok(json!({ "ok": n > 0 }))
        }
        "run_now" => {
            let task_id = payload.get("taskId").and_then(Value::as_str).ok_or("missing taskId")?;
            let bg = payload.get("background").and_then(Value::as_bool).unwrap_or(true);
            let eng = payload.get("engineOverride").and_then(Value::as_str).map(str::to_owned);
            let lb = payload.get("allowLoopback").and_then(Value::as_bool);
            let mp = payload.get("manualPauseTimeoutSec").and_then(Value::as_u64);
            trigger_task_run(workspace, task_id, bg, eng, lb, mp)
        }
        "tick" => tick_due_schedules(workspace),
        "set_paused" => {
            let p = payload.get("paused").and_then(Value::as_bool).unwrap_or(false);
            Ok(json!({ "ok": true, "paused": set_scheduler_paused(p) }))
        }
        "metrics" => {
            let days = payload.get("days").and_then(Value::as_u64).unwrap_or(7) as usize;
            query_metrics_dashboard(workspace, days)
        }
        "get_desktop_prefs" => Ok(json!({ "ok": true, "prefs": load_desktop_prefs(workspace) })),
        "set_desktop_prefs" => {
            let mut prefs = load_desktop_prefs(workspace);
            if let Some(v) = payload.get("minimizeToTrayOnClose").and_then(Value::as_bool) {
                prefs.minimize_to_tray_on_close = v;
            }
            if let Some(v) = payload.get("launchOnStartup").and_then(Value::as_bool) {
                let applied = set_windows_autostart(v)?;
                prefs.launch_on_startup = applied;
            }
            if let Some(v) = payload.get("notifyOnHumanPause").and_then(Value::as_bool) {
                prefs.notify_on_human_pause = v;
            }
            if let Some(v) = payload.get("notifyOnFailure").and_then(Value::as_bool) {
                prefs.notify_on_failure = v;
            }
            if let Some(v) = payload.get("notifyOnComplete").and_then(Value::as_bool) {
                prefs.notify_on_complete = v;
            }
            let saved = save_desktop_prefs(workspace, &prefs)?;
            Ok(json!({ "ok": true, "prefs": saved }))
        }
        other => Err(format!("不支持的定时调度操作：{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cron_parser_validates_and_computes_next_fire() {
        let base = 1_766_102_400_000u64; // 2025-12-19T00:00:00Z
        let next = validate_and_next_cron_ms("*/15 * * * *", base).unwrap();
        assert_eq!(next - base, 15 * 60 * 1000);
        assert!(validate_and_next_cron_ms("bad cron", base).is_err());
        assert!(validate_and_next_cron_ms("99 * * * *", base).is_err());
    }

    #[test]
    fn scheduler_persists_schedules_and_aggregates_metrics() {
        let dir = tempfile::tempdir().unwrap();
        let db = workspace_db_path(dir.path());
        let _boot = crate::m1_store::m1_store_op(&db, "bootstrap", &json!({})).unwrap();
        let saved = crate::m1_store::m1_store_op(
            &db,
            "save_task",
            &json!({ "name": "每日行情", "group": "默认任务组", "urls": ["https://example.com"], "workflow": { "version": "2.0" } }),
        )
        .unwrap();
        let tid = saved["id"].as_str().unwrap().to_owned();

        let sched = SqliteScheduler::for_workspace(dir.path());
        sched
            .upsert_schedule(&ScheduleSpec {
                id: String::new(),
                task_id: tid.clone(),
                cron_expr: Some("0 */2 * * *".into()),
                interval_min: None,
                overlap_policy: "skip".into(),
                enabled: true,
                next_run_at: None,
            })
            .unwrap();
        assert_eq!(sched.list_schedules().unwrap().len(), 1);
        let dash = query_metrics_dashboard(dir.path(), 7).unwrap();
        assert_eq!(dash["summary"]["activeSchedules"], 1);
    }
}
