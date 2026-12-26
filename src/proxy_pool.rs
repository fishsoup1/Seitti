//! Local Proxy Pool Governance Engine (`docs/PRD.md` §5.5).
//!
//! Native Rust + `opensilk.sqlite` implementation of `crate::adapters::ProxyPool`.

use crate::{
    Result,
    adapters::{ProxyEndpoint, ProxyOutcome, ProxyPool, ProxyPoolStats, ProxyProtocol},
    live_runner::{LiveRunOptions, sanitize_log_text},
    proxy_sources::{
        DynamicProxySource, ParsedProxyLine, fetch_http_body, list_dynamic_sources_db,
        list_dynamic_sources_with_conn, load_proxy_auth, parse_dynamic_response, parse_protocol,
        parse_proxy_line, probe_endpoint_outcome, protocol_to_str, save_dynamic_sources_db,
        validate_and_upsert_dynamic_source,
    },
    secret_vault::{delete_secret, redact_url_credentials, set_secret},
    storage::{now_str, open_db, workspace_db_path},
};
use rusqlite::params;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const DEFAULT_COOLDOWN_MS: u64 = 60_000;
const MAX_COOLDOWN_MS: u64 = 600_000;
const DEFAULT_FAIL_THRESHOLD: i64 = 3;

#[derive(Debug, Clone)]
struct StickyBinding {
    proxy_id: String,
    expires_at_ms: u64,
}

static STICKY_SESSIONS: OnceLock<Mutex<HashMap<String, StickyBinding>>> = OnceLock::new();

fn sticky_map() -> &'static Mutex<HashMap<String, StickyBinding>> {
    STICKY_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn today_str() -> String {
    let ts = now_str();
    ts.get(..10).unwrap_or("2026-01-01").to_owned()
}

fn store_proxy_auth(proxy_id: &str, username: Option<&str>, password: Option<&str>) -> Result<String> {
    let u = username.unwrap_or("").trim();
    let p = password.unwrap_or("");
    if u.is_empty() && p.is_empty() {
        return Ok(String::new());
    }
    let secret_ref = format!("proxy_{proxy_id}");
    set_secret(&secret_ref, &json!({ "username": u, "password": p }).to_string())?;
    Ok(secret_ref)
}

fn build_ephemeral_proxy_url(ep: &ProxyEndpoint) -> Result<(String, Option<String>, Option<String>)> {
    let scheme = protocol_to_str(ep.protocol);
    let server = format!("{scheme}://{}:{}", ep.host, ep.port);
    let (user, pass) = match ep.secret_ref.as_deref() {
        Some(r) if !r.trim().is_empty() => load_proxy_auth(r)?,
        _ => (None, None),
    };
    let full = match (&user, &pass) {
        (Some(u), Some(p)) if !u.is_empty() => format!("{scheme}://{u}:{p}@{}:{}", ep.host, ep.port),
        (Some(u), None) if !u.is_empty() => format!("{scheme}://{u}@{}:{}", ep.host, ep.port),
        _ => server,
    };
    Ok((full, user, pass))
}

#[derive(Debug, Clone)]
pub struct SqliteProxyPool {
    db_path: PathBuf,
    fail_threshold: i64,
    default_cooldown_ms: u64,
}

impl SqliteProxyPool {
    pub fn for_workspace(workspace: &Path) -> Self {
        Self {
            db_path: workspace_db_path(workspace),
            fail_threshold: DEFAULT_FAIL_THRESHOLD,
            default_cooldown_ms: DEFAULT_COOLDOWN_MS,
        }
    }

    pub fn with_policy(mut self, fail_threshold: i64, default_cooldown_ms: u64) -> Self {
        self.fail_threshold = fail_threshold.max(1);
        self.default_cooldown_ms = default_cooldown_ms.clamp(500, MAX_COOLDOWN_MS);
        self
    }

    fn stats_with_conn(conn: &rusqlite::Connection) -> Result<ProxyPoolStats> {
        let now = now_ms() as i64;
        let mut stmt = conn.prepare("SELECT enabled, cooldown_until_ms FROM proxies").map_err(|e| e.to_string())?;
        let mut s = ProxyPoolStats::default();
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))).map_err(|e| e.to_string())?;
        for row in rows {
            let (enabled, cd) = row.map_err(|e| e.to_string())?;
            s.total += 1;
            if enabled == 0 { s.disabled += 1; } else if cd > now { s.cooling += 1; } else { s.healthy += 1; }
        }
        Ok(s)
    }

    fn sticky_key(&self, task_id: &str) -> String {
        format!("{}::{}", self.db_path.to_string_lossy(), task_id)
    }

    fn upsert_parsed_with_conn(
        &self,
        conn: &rusqlite::Connection,
        item: &ParsedProxyLine,
        source: &str,
        expires_at_ms: Option<u64>,
    ) -> Result<(String, bool)> {
        let proto = protocol_to_str(item.protocol);
        let ts = now_str();
        let existing: Option<(String, String, String)> = conn
            .query_row(
                "SELECT id, secret_ref, stats_json FROM proxies WHERE protocol=?1 AND host=?2 AND port=?3 LIMIT 1",
                params![proto, item.host, item.port as i64],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok();
        let (id, created, prev_ref, prev_stats) = match existing {
            Some((id, sr, sj)) => (id, false, sr, sj),
            None => (
                format!("px_{}", &Uuid::new_v4().simple().to_string()[..12]),
                true,
                String::new(),
                "{}".to_owned(),
            ),
        };
        let secret_ref = if item.username.is_some() || item.password.is_some() {
            store_proxy_auth(&id, item.username.as_deref(), item.password.as_deref())?
        } else {
            prev_ref
        };
        let mut stats: Value = serde_json::from_str(&prev_stats).unwrap_or_else(|_| json!({}));
        stats["source"] = json!(source);
        if let Some(exp) = expires_at_ms {
            stats["expiresAtMs"] = json!(exp);
        }
        if created {
            conn.execute(
                "INSERT INTO proxies (id, protocol, host, port, region, secret_ref, health_score, fail_count, cooldown_until_ms, enabled, stats_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1.0, 0, 0, 1, ?7, ?8, ?8)",
                params![id, proto, item.host, item.port as i64, item.region, secret_ref, stats.to_string(), ts],
            )
            .map_err(|e| format!("写入代理节点失败：{e}"))?;
        } else {
            conn.execute(
                "UPDATE proxies SET region=CASE WHEN ?2<>'' THEN ?2 ELSE region END, secret_ref=?3, enabled=1, stats_json=?4, updated_at=?5 WHERE id=?1",
                params![id, item.region, secret_ref, stats.to_string(), ts],
            )
            .map_err(|e| format!("更新代理节点失败：{e}"))?;
        }
        Ok((id, created))
    }

    fn upsert_parsed(
        &self,
        item: &ParsedProxyLine,
        source: &str,
        expires_at_ms: Option<u64>,
    ) -> Result<(String, bool)> {
        let conn = open_db(&self.db_path)?;
        self.upsert_parsed_with_conn(&conn, item, source, expires_at_ms)
    }

    pub fn import_static_text(&self, raw_text: &str, default_protocol: &str, region: &str) -> Result<Value> {
        let proto = parse_protocol(default_protocol)?;
        let (mut imported, mut updated) = (0usize, 0usize);
        let mut invalid_lines = Vec::new();
        let mut ids = Vec::new();
        let conn = open_db(&self.db_path)?;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        for (idx, line) in raw_text.lines().enumerate() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            match parse_proxy_line(trimmed, proto, region) {
                Ok(parsed) => {
                    let (id, created) = self.upsert_parsed_with_conn(&tx, &parsed, "static", None)?;
                    ids.push(id);
                    if created { imported += 1; } else { updated += 1; }
                }
                Err(e) if invalid_lines.len() < 10 => invalid_lines.push(format!("第 {} 行：{e}", idx + 1)),
                Err(_) => {}
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(json!({
            "ok": true, "imported": imported, "updated": updated,
            "ids": ids, "invalidLines": invalid_lines, "stats": Self::stats_with_conn(&conn)?,
        }))
    }

    pub fn list_proxies(&self) -> Result<Value> {
        let conn = open_db(&self.db_path)?;
        let now = now_ms() as i64;
        let mut stmt = conn
            .prepare(
                "SELECT id, protocol, host, port, region, secret_ref, health_score, fail_count, cooldown_until_ms, enabled, stats_json, created_at, updated_at
                 FROM proxies ORDER BY enabled DESC, health_score DESC, updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let id: String = r.get(0)?;
                let protocol: String = r.get(1)?;
                let host: String = r.get(2)?;
                let port: i64 = r.get(3)?;
                let region: String = r.get(4)?;
                let secret_ref: String = r.get(5)?;
                let health_score: f64 = r.get(6)?;
                let fail_count: i64 = r.get(7)?;
                let cooldown_until_ms: i64 = r.get(8)?;
                let enabled: i64 = r.get(9)?;
                let stats_raw: String = r.get(10)?;
                let created_at: String = r.get(11)?;
                let updated_at: String = r.get(12)?;
                let stats: Value = serde_json::from_str(&stats_raw).unwrap_or_else(|_| json!({}));
                let cooling = cooldown_until_ms > now;
                let status = if enabled == 0 { "disabled" } else if cooling { "cooling" } else { "healthy" };
                Ok(json!({
                    "id": id, "protocol": protocol, "host": host, "port": port,
                    "endpoint": format!("{protocol}://{host}:{port}"), "region": region,
                    "hasAuth": !secret_ref.trim().is_empty(),
                    "healthScore": (health_score * 100.0).round() / 100.0,
                    "failCount": fail_count, "cooldownUntilMs": cooldown_until_ms,
                    "cooldownRemainingMs": if cooling { cooldown_until_ms - now } else { 0 },
                    "enabled": enabled != 0, "status": status,
                    "latencyMs": stats.get("latencyMs").and_then(Value::as_u64),
                    "source": stats.get("source").and_then(Value::as_str).unwrap_or("static"),
                    "lastError": sanitize_log_text(stats.get("lastError").and_then(Value::as_str).unwrap_or("")),
                    "lastCheckedAt": stats.get("lastCheckedAt").and_then(Value::as_str).unwrap_or(""),
                    "createdAt": created_at, "updatedAt": updated_at,
                }))
            })
            .map_err(|e| e.to_string())?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row.map_err(|e| e.to_string())?);
        }
        drop(stmt);
        Ok(json!({
            "ok": true, "proxies": items, "stats": Self::stats_with_conn(&conn)?,
            "dynamicSources": list_dynamic_sources_with_conn(&conn)?,
        }))
    }

    pub fn set_enabled(&self, proxy_id: &str, enabled: bool) -> Result<bool> {
        let conn = open_db(&self.db_path)?;
        let n = conn
            .execute(
                "UPDATE proxies SET enabled=?2, cooldown_until_ms=CASE WHEN ?2=1 THEN 0 ELSE cooldown_until_ms END, updated_at=?3 WHERE id=?1",
                params![proxy_id, i64::from(enabled), now_str()],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub fn delete_proxy(&self, proxy_id: &str) -> Result<bool> {
        let conn = open_db(&self.db_path)?;
        let sr: Option<String> = conn
            .query_row("SELECT secret_ref FROM proxies WHERE id=?1", params![proxy_id], |r| r.get(0))
            .ok();
        let n = conn.execute("DELETE FROM proxies WHERE id=?1", params![proxy_id]).map_err(|e| e.to_string())?;
        if let Some(s) = sr && !s.trim().is_empty() {
            let _ = delete_secret(&s);
        }
        Ok(n > 0)
    }

    fn load_endpoint_by_id(&self, proxy_id: &str) -> Result<Option<ProxyEndpoint>> {
        let conn = open_db(&self.db_path)?;
        let now = now_ms() as i64;
        Ok(conn
            .query_row(
                "SELECT id, protocol, host, port, region, secret_ref, health_score, cooldown_until_ms
                 FROM proxies WHERE id=?1 AND enabled=1 AND (cooldown_until_ms=0 OR cooldown_until_ms<=?2)",
                params![proxy_id, now],
                row_to_endpoint,
            )
            .ok())
    }

    pub fn list_healthy_candidates(&self, region: Option<&str>, limit: usize) -> Result<Vec<ProxyEndpoint>> {
        let conn = open_db(&self.db_path)?;
        let now = now_ms() as i64;
        let reg_filter = region.unwrap_or("").trim().to_ascii_lowercase();
        let mut stmt = conn
            .prepare(
                "SELECT id, protocol, host, port, region, secret_ref, health_score, cooldown_until_ms, stats_json
                 FROM proxies WHERE enabled=1 AND (cooldown_until_ms=0 OR cooldown_until_ms<=?1)
                 ORDER BY CASE WHEN cooldown_until_ms>0 AND cooldown_until_ms<=?1 THEN 0 ELSE 1 END ASC,
                          health_score DESC, fail_count ASC, updated_at ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![now], |r| Ok((row_to_endpoint(r)?, r.get::<_, String>(8)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for item in rows {
            let (ep, stats_raw) = item.map_err(|e| e.to_string())?;
            if let Ok(sv) = serde_json::from_str::<Value>(&stats_raw)
                && let Some(exp) = sv.get("expiresAtMs").and_then(Value::as_u64)
                && exp > 0
                && now as u64 > exp
            {
                continue;
            }
            if !reg_filter.is_empty()
                && !ep.region.as_deref().unwrap_or("").to_ascii_lowercase().contains(&reg_filter)
            {
                continue;
            }
            out.push(ep);
            if out.len() >= limit {
                break;
            }
        }
        Ok(out)
    }

    pub fn probe_proxy(&self, proxy_id: &str, timeout_ms: u64, probe_url: Option<&str>) -> Result<Value> {
        let conn = open_db(&self.db_path)?;
        let (proto_str, host, port, secret_ref): (String, String, i64, String) = conn
            .query_row(
                "SELECT protocol, host, port, secret_ref FROM proxies WHERE id=?1",
                params![proxy_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(|_| format!("代理节点不存在：{proxy_id}"))?;
        drop(conn);
        let outcome = probe_endpoint_outcome(&proto_str, &host, port, &secret_ref, timeout_ms, probe_url);
        self.report_result(proxy_id, &outcome)?;
        Ok(json!({
            "ok": outcome.ok, "proxyId": proxy_id, "statusCode": outcome.status_code,
            "latencyMs": outcome.latency_ms, "reason": outcome.reason.map(|r| sanitize_log_text(&r)),
            "stats": self.stats()?,
        }))
    }

    pub fn probe_all_proxies(&self, timeout_ms: u64, probe_url: Option<&str>) -> Result<Value> {
        let conn = open_db(&self.db_path)?;
        let mut stmt = conn.prepare("SELECT id FROM proxies WHERE enabled=1").map_err(|e| e.to_string())?;
        let ids: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .map_err(|e| e.to_string())?
            .filter_map(std::result::Result::ok)
            .collect();
        drop(stmt);
        drop(conn);
        let mut results = Vec::with_capacity(ids.len());
        for chunk in ids.chunks(8) {
            let chunk_results: Vec<Option<Value>> = std::thread::scope(|s| {
                let handles: Vec<_> = chunk
                    .iter()
                    .map(|id| s.spawn(move || self.probe_proxy(id, timeout_ms, probe_url).ok()))
                    .collect();
                handles
                    .into_iter()
                    .map(|h| h.join().ok().flatten())
                    .collect()
            });
            for item in chunk_results.into_iter().flatten() {
                results.push(item);
            }
        }
        Ok(json!({ "ok": true, "checked": results.len(), "results": results, "stats": self.stats()? }))
    }

    pub fn upsert_dynamic_source(&self, src: DynamicProxySource) -> Result<Value> {
        validate_and_upsert_dynamic_source(&self.db_path, src)
    }

    pub fn delete_dynamic_source(&self, id: &str) -> Result<bool> {
        let mut all = list_dynamic_sources_db(&self.db_path)?;
        let before = all.len();
        all.retain(|s| s.id != id);
        if all.len() != before {
            save_dynamic_sources_db(&self.db_path, &all)?;
            return Ok(true);
        }
        Ok(false)
    }

    pub fn refresh_dynamic_source(&self, id: &str) -> Result<Value> {
        let mut all = list_dynamic_sources_db(&self.db_path)?;
        let pos = all.iter().position(|s| s.id == id).ok_or_else(|| format!("动态代理源不存在：{id}"))?;
        let src = all[pos].clone();
        let body = fetch_http_body(&src.api_url, 10_000).map_err(|e| {
            let safe = sanitize_log_text(&e);
            all[pos].last_error = safe.clone();
            let _ = save_dynamic_sources_db(&self.db_path, &all);
            safe
        })?;
        let parsed = parse_dynamic_response(&src, &body)?;
        let exp = now_ms() + src.ttl_sec.saturating_mul(1000);
        for item in &parsed {
            let _ = self.upsert_parsed(item, &format!("dynamic:{}", src.id), Some(exp))?;
        }
        all[pos].last_refresh_at_ms = now_ms();
        all[pos].last_count = parsed.len();
        all[pos].last_error = String::new();
        save_dynamic_sources_db(&self.db_path, &all)?;
        Ok(json!({ "ok": true, "sourceId": id, "extracted": parsed.len(), "stats": self.stats()? }))
    }

    pub fn refresh_expired_dynamic_sources(&self) -> Result<()> {
        let now = now_ms();
        for src in list_dynamic_sources_db(&self.db_path)? {
            if src.enabled && (src.last_refresh_at_ms == 0 || now.saturating_sub(src.last_refresh_at_ms) >= src.ttl_sec.saturating_mul(1000)) {
                let _ = self.refresh_dynamic_source(&src.id);
            }
        }
        Ok(())
    }
}

fn row_to_endpoint(r: &rusqlite::Row<'_>) -> rusqlite::Result<ProxyEndpoint> {
    let proto_str: String = r.get(1)?;
    let reg: String = r.get(4)?;
    let sr: String = r.get(5)?;
    let cd: i64 = r.get(7)?;
    Ok(ProxyEndpoint {
        id: r.get(0)?,
        protocol: parse_protocol(&proto_str).unwrap_or(ProxyProtocol::Http),
        host: r.get(2)?,
        port: r.get::<_, i64>(3)? as u16,
        region: if reg.is_empty() { None } else { Some(reg) },
        secret_ref: if sr.is_empty() { None } else { Some(sr) },
        health_score: r.get::<_, f64>(6)? as f32,
        cooldown_until_ms: if cd > 0 { Some(cd as u64) } else { None },
    })
}

impl ProxyPool for SqliteProxyPool {
    fn allocate(&self, task_id: &str, region: Option<&str>, sticky_ms: Option<u64>) -> Result<Option<ProxyEndpoint>> {
        let now = now_ms();
        let skey = self.sticky_key(task_id);
        if let Some(ttl) = sticky_ms.filter(|&v| v > 0) {
            let existing = sticky_map().lock().ok().and_then(|m| m.get(&skey).cloned());
            if let Some(bind) = existing
                && bind.expires_at_ms > now
                && let Some(ep) = self.load_endpoint_by_id(&bind.proxy_id)?
            {
                return Ok(Some(ep));
            }
            let _ = self.refresh_expired_dynamic_sources();
            let chosen = self.list_healthy_candidates(region, 4)?.into_iter().next();
            if let Some(ref ep) = chosen && let Ok(mut m) = sticky_map().lock() {
                m.insert(skey, StickyBinding { proxy_id: ep.id.clone(), expires_at_ms: now.saturating_add(ttl) });
            }
            return Ok(chosen);
        }
        let _ = self.refresh_expired_dynamic_sources();
        Ok(self.list_healthy_candidates(region, 1)?.into_iter().next())
    }

    fn report_result(&self, proxy_id: &str, outcome: &ProxyOutcome) -> Result<()> {
        let conn = open_db(&self.db_path)?;
        let row: Option<(f64, i64, String)> = conn
            .query_row(
                "SELECT health_score, fail_count, stats_json FROM proxies WHERE id=?1",
                params![proxy_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok();
        let Some((prev_score, prev_fails, prev_stats_raw)) = row else {
            return Ok(());
        };
        let mut stats: Value = serde_json::from_str(&prev_stats_raw).unwrap_or_else(|_| json!({}));
        let ts = now_str();
        stats["latencyMs"] = json!(outcome.latency_ms);
        stats["lastCheckedAt"] = json!(ts);
        stats["totalCount"] = json!(stats.get("totalCount").and_then(Value::as_u64).unwrap_or(0) + 1);
        if outcome.ok {
            let lf = if outcome.latency_ms <= 400 { 1.0 } else if outcome.latency_ms <= 1500 { 0.85 } else { 0.65 };
            let next_score = (prev_score * 0.65 + lf * 0.35).clamp(0.15, 1.0);
            stats["successCount"] = json!(stats.get("successCount").and_then(Value::as_u64).unwrap_or(0) + 1);
            stats["lastError"] = json!("");
            conn.execute(
                "UPDATE proxies SET health_score=?2, fail_count=0, cooldown_until_ms=0, stats_json=?3, updated_at=?4 WHERE id=?1",
                params![proxy_id, next_score, stats.to_string(), ts],
            )
            .map_err(|e| e.to_string())?;
        } else {
            let next_fails = prev_fails + 1;
            let next_score = (prev_score * 0.5).max(0.05);
            let severe = matches!(outcome.status_code, Some(403 | 407 | 429 | 502 | 503));
            let trigger_cd = next_fails >= self.fail_threshold || (severe && next_fails >= 2);
            let cd_until = if trigger_cd {
                let mult = 1u64 << ((next_fails - self.fail_threshold).clamp(0, 3) as u32);
                now_ms().saturating_add((self.default_cooldown_ms.saturating_mul(mult)).min(MAX_COOLDOWN_MS)) as i64
            } else {
                0
            };
            stats["lastError"] = json!(sanitize_log_text(outcome.reason.as_deref().unwrap_or("代理请求失败")));
            conn.execute(
                "UPDATE proxies SET health_score=?2, fail_count=?3, cooldown_until_ms=?4, stats_json=?5, updated_at=?6 WHERE id=?1",
                params![proxy_id, next_score, next_fails, cd_until, stats.to_string(), ts],
            )
            .map_err(|e| e.to_string())?;
            let _ = conn.execute(
                "INSERT INTO metrics_daily (day, proxy_errors, updated_at) VALUES (?1, 1, ?2)
                 ON CONFLICT(day) DO UPDATE SET proxy_errors=proxy_errors+1, updated_at=excluded.updated_at",
                params![today_str(), ts],
            );
        }
        Ok(())
    }

    fn release(&self, proxy_id: &str, cooldown_ms: Option<u64>) -> Result<()> {
        let conn = open_db(&self.db_path)?;
        let cd = cooldown_ms.map(|ms| now_ms().saturating_add(ms.min(MAX_COOLDOWN_MS)) as i64).unwrap_or(0);
        conn.execute(
            "UPDATE proxies SET cooldown_until_ms=?2, updated_at=?3 WHERE id=?1",
            params![proxy_id, cd, now_str()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn stats(&self) -> Result<ProxyPoolStats> {
        let conn = open_db(&self.db_path)?;
        Self::stats_with_conn(&conn)
    }
}

pub fn record_proxy_feedback_event(workspace: &Path, ev: &Value, fail_threshold: i64, cooldown_ms: u64) {
    let Some(pid) = ev.get("proxyId").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return;
    };
    let outcome = ProxyOutcome {
        ok: ev.get("ok").and_then(Value::as_bool).unwrap_or(false),
        status_code: ev.get("statusCode").and_then(Value::as_u64).map(|v| v as u16),
        latency_ms: ev.get("latencyMs").and_then(Value::as_u64).unwrap_or(0) as u32,
        reason: ev.get("reason").and_then(Value::as_str).map(sanitize_log_text),
    };
    let _ = SqliteProxyPool::for_workspace(workspace)
        .with_policy(fail_threshold, cooldown_ms)
        .report_result(pid, &outcome);
}

pub fn resolve_live_proxy_runtime(workspace: &Path, task_id: &str, options: &LiveRunOptions) -> Result<Option<Value>> {
    let policy = options.proxy_policy.as_deref().unwrap_or("direct").trim().to_ascii_lowercase();
    if policy.is_empty() || policy == "direct" {
        return Ok(None);
    }
    let fail_th = options.proxy_fail_threshold.unwrap_or(DEFAULT_FAIL_THRESHOLD as u32) as i64;
    let cd_ms = options.proxy_cooldown_ms.unwrap_or(DEFAULT_COOLDOWN_MS);
    let pool = SqliteProxyPool::for_workspace(workspace).with_policy(fail_th, cd_ms);
    let _ = pool.refresh_expired_dynamic_sources();
    let region = options.proxy_region.as_deref().filter(|s| !s.trim().is_empty());
    let sticky_ms = options.proxy_sticky_ms.or_else(|| if options.use_site_session.unwrap_or(false) { Some(300_000) } else { None });
    let mut ordered = Vec::new();
    if let Some(primary) = pool.allocate(task_id, region, sticky_ms)? {
        ordered.push(primary);
    }
    for ep in pool.list_healthy_candidates(region, 16)? {
        if !ordered.iter().any(|x| x.id == ep.id) {
            ordered.push(ep);
        }
    }
    if ordered.is_empty() {
        return Ok(None);
    }
    let mut candidates = Vec::new();
    for ep in &ordered {
        let (full_url, user, pass) = build_ephemeral_proxy_url(ep)?;
        let srv = format!("{}://{}:{}", protocol_to_str(ep.protocol), ep.host, ep.port);
        candidates.push(json!({
            "id": ep.id, "server": srv, "url": full_url, "username": user, "password": pass,
            "safeLabel": redact_url_credentials(&srv),
        }));
    }
    Ok(Some(json!({
        "policy": policy, "stickyMs": sticky_ms, "failThreshold": fail_th,
        "cooldownMs": cd_ms, "candidates": candidates,
    })))
}

/// Unified IPC / CLI RPC dispatcher for M2 proxy pool management.
pub fn proxy_pool_action(workspace: &Path, action: &str, payload: &Value) -> Result<Value> {
    let fail_th = payload.get("failThreshold").and_then(Value::as_i64).unwrap_or(DEFAULT_FAIL_THRESHOLD);
    let cd_ms = payload.get("cooldownMs").and_then(Value::as_u64).unwrap_or(DEFAULT_COOLDOWN_MS);
    let pool = SqliteProxyPool::for_workspace(workspace).with_policy(fail_th, cd_ms);
    match action {
        "list" => pool.list_proxies(),
        "stats" => Ok(json!({ "ok": true, "stats": pool.stats()? })),
        "import_static" => {
            let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
            let proto = payload.get("defaultProtocol").and_then(Value::as_str).unwrap_or("http");
            let region = payload.get("region").and_then(Value::as_str).unwrap_or("");
            pool.import_static_text(text, proto, region)
        }
        "toggle" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            let enabled = payload.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            Ok(json!({ "ok": pool.set_enabled(id, enabled)?, "stats": pool.stats()? }))
        }
        "delete" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            Ok(json!({ "ok": pool.delete_proxy(id)?, "stats": pool.stats()? }))
        }
        "probe" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            let timeout = payload.get("timeoutMs").and_then(Value::as_u64).unwrap_or(3000);
            let probe_url = payload.get("probeUrl").and_then(Value::as_str);
            pool.probe_proxy(id, timeout, probe_url)
        }
        "probe_all" => {
            let timeout = payload.get("timeoutMs").and_then(Value::as_u64).unwrap_or(3000);
            let probe_url = payload.get("probeUrl").and_then(Value::as_str);
            pool.probe_all_proxies(timeout, probe_url)
        }
        "allocate" => {
            let task_id = payload.get("taskId").and_then(Value::as_str).unwrap_or("task_default");
            let region = payload.get("region").and_then(Value::as_str);
            let sticky_ms = payload.get("stickyMs").and_then(Value::as_u64);
            let ep = pool.allocate(task_id, region, sticky_ms)?;
            let safe = ep.map(|e| {
                json!({
                    "id": e.id, "protocol": protocol_to_str(e.protocol),
                    "host": e.host, "port": e.port, "region": e.region,
                    "hasAuth": e.secret_ref.is_some(), "healthScore": e.health_score,
                })
            });
            Ok(json!({ "ok": true, "proxy": safe, "stats": pool.stats()? }))
        }
        "report_result" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            let outcome = ProxyOutcome {
                ok: payload.get("ok").and_then(Value::as_bool).unwrap_or(false),
                status_code: payload.get("statusCode").and_then(Value::as_u64).map(|v| v as u16),
                latency_ms: payload.get("latencyMs").and_then(Value::as_u64).unwrap_or(0) as u32,
                reason: payload.get("reason").and_then(Value::as_str).map(str::to_owned),
            };
            pool.report_result(id, &outcome)?;
            Ok(json!({ "ok": true, "stats": pool.stats()? }))
        }
        "release" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            pool.release(id, payload.get("cooldownMs").and_then(Value::as_u64))?;
            Ok(json!({ "ok": true, "stats": pool.stats()? }))
        }
        "upsert_dynamic_source" => {
            let src: DynamicProxySource = serde_json::from_value(
                payload.get("source").cloned().unwrap_or_else(|| payload.clone()),
            )
            .map_err(|e| format!("动态代理源参数无效：{e}"))?;
            pool.upsert_dynamic_source(src)
        }
        "delete_dynamic_source" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            Ok(json!({ "ok": pool.delete_dynamic_source(id)? }))
        }
        "refresh_dynamic_source" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            pool.refresh_dynamic_source(id)
        }
        other => Err(format!("不支持的代理池操作：{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn proxy_pool_imports_scores_cools_recovers_and_redacts_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let pool = SqliteProxyPool::for_workspace(dir.path()).with_policy(2, 600);
        let res = pool
            .import_static_text(
                "http://alice:SuperSecretPass123@127.0.0.1:18081\n127.0.0.1:18082:bob:HiddenPwd999\nsocks5://127.0.0.1:18083",
                "http",
                "cn-east",
            )
            .unwrap();
        assert_eq!(res["imported"], 3);
        let raw_json = pool.list_proxies().unwrap().to_string();
        assert!(!raw_json.contains("SuperSecretPass123") && !raw_json.contains("HiddenPwd999"));
        assert!(!raw_json.contains("alice") && !raw_json.contains("bob"));

        let p1 = pool.allocate("task_login_1", Some("cn-east"), Some(30_000)).unwrap().unwrap();
        let p2 = pool.allocate("task_login_1", Some("cn-east"), Some(30_000)).unwrap().unwrap();
        assert_eq!(p1.id, p2.id);

        let fail = ProxyOutcome {
            ok: false, status_code: Some(429), latency_ms: 900,
            reason: Some("http://alice:SuperSecretPass123@127.0.0.1:18081 -> 429".into()),
        };
        pool.report_result(&p1.id, &fail).unwrap();
        pool.report_result(&p1.id, &fail).unwrap();
        assert_eq!(pool.stats().unwrap().cooling, 1);

        let p3 = pool.allocate("task_login_1", Some("cn-east"), Some(30_000)).unwrap().unwrap();
        assert_ne!(p3.id, p1.id);
        assert!(!pool.list_proxies().unwrap().to_string().contains("SuperSecretPass123"));

        std::thread::sleep(Duration::from_millis(650));
        pool.report_result(&p1.id, &ProxyOutcome { ok: true, status_code: Some(200), latency_ms: 120, reason: None }).unwrap();
        assert_eq!(pool.stats().unwrap().cooling, 0);
        assert_eq!(pool.stats().unwrap().healthy, 3);
    }

    #[test]
    fn proxy_pool_rejects_free_public_proxy_sources() {
        let dir = tempfile::tempdir().unwrap();
        let pool = SqliteProxyPool::for_workspace(dir.path());
        let err = pool.upsert_dynamic_source(DynamicProxySource {
            id: String::new(), name: "bad".into(), api_url: "https://free-proxy-list.net/".into(),
            format: "text".into(), json_path: String::new(), host_field: String::new(),
            port_field: String::new(), protocol_field: String::new(), user_field: String::new(),
            pass_field: String::new(), default_protocol: "http".into(), region: String::new(),
            ttl_sec: 120, enabled: true, last_refresh_at_ms: 0, last_count: 0, last_error: String::new(),
        }).unwrap_err();
        assert!(err.contains("免费公开代理源"));
    }
}
