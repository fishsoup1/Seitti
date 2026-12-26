//! Opt-in LAN mobile remote control (pairing, task control and AI write approvals).
//!
//! Uses only std `TcpListener` (no new HTTP framework dependency). Disabled by
//! default; binds `0.0.0.0` only after explicit desktop enablement and requires
//! bearer tokens on every API call. Tokens are stored only as SHA-256 hashes.

use crate::{
    Result,
    ai_agent::{ai_run_mobile_detail, control_ai_agent, list_ai_run_summaries},
    live_runner::{
        control_live_run, list_live_run_summaries, live_run_mobile_detail, sanitize_log_text,
    },
    scheduler::{is_scheduler_paused, scheduler_action, trigger_task_run},
    storage::{now_epoch_ms, now_str, open_db, workspace_db_path},
};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    net::{IpAddr, Ipv4Addr, TcpListener, TcpStream, UdpSocket},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const REMOTE_SETTINGS_KEY: &str = "lan_remote_v1";
const DEFAULT_PORT: u16 = 18765;
const PAIR_CODE_TTL_SECS: u64 = 300;
const MAX_PAIR_FAILURES_PER_MINUTE: usize = 10;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_CONCURRENT_CONNECTIONS: usize = 32;
const PAIR_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const MOBILE_HTML: &str = include_str!("remote_mobile.html");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedDevice {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConfig {
    pub enabled: bool,
    pub port: u16,
    pub paired: Vec<PairedDevice>,
}

impl Default for RemoteConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_PORT,
            paired: Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
struct PairCode {
    code: String,
    expires_at: Instant,
}

struct ServerContext {
    workspace: PathBuf,
    pair_slot: Arc<Mutex<Option<PairCode>>>,
    pair_failures: Mutex<HashMap<IpAddr, Vec<Instant>>>,
    action_times: Mutex<HashMap<String, Instant>>,
}

struct RunningServer {
    port: u16,
    shutdown: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
    context: Arc<ServerContext>,
}

impl RunningServer {
    fn stop(mut self) {
        self.shutdown.store(true, Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn global_runtime() -> &'static Mutex<Option<RunningServer>> {
    static RUNTIME: OnceLock<Mutex<Option<RunningServer>>> = OnceLock::new();
    RUNTIME.get_or_init(|| Mutex::new(None))
}

fn production_pair_slot() -> &'static Arc<Mutex<Option<PairCode>>> {
    static SLOT: OnceLock<Arc<Mutex<Option<PairCode>>>> = OnceLock::new();
    SLOT.get_or_init(|| Arc::new(Mutex::new(None)))
}

static CONFIG_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn sanitize_device_name(raw: Option<&str>) -> String {
    let cleaned: String = raw
        .unwrap_or("手机浏览器")
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(32)
        .collect();
    if cleaned.is_empty() {
        "手机浏览器".into()
    } else {
        cleaned
    }
}

pub fn load_remote_config(workspace: &Path) -> RemoteConfig {
    let Ok(conn) = open_db(&workspace_db_path(workspace)) else {
        return RemoteConfig::default();
    };
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key=?1",
            params![REMOTE_SETTINGS_KEY],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let mut cfg = raw
        .and_then(|s| serde_json::from_str::<RemoteConfig>(&s).ok())
        .unwrap_or_default();
    if !(1024..=65535).contains(&cfg.port) {
        cfg.port = DEFAULT_PORT;
    }
    cfg.paired
        .retain(|d| d.token_hash.len() == 64 && d.id.len() <= 32);
    if cfg.paired.len() > 20 {
        let drop_count = cfg.paired.len() - 20;
        cfg.paired.drain(..drop_count);
    }
    cfg
}

fn persist_remote_config(workspace: &Path, cfg: &RemoteConfig) -> Result<()> {
    let conn = open_db(&workspace_db_path(workspace))?;
    let text = serde_json::to_string(cfg).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
        params![REMOTE_SETTINGS_KEY, text, now_str()],
    )
    .map_err(|e| format!("保存局域网控制设置失败：{e}"))?;
    Ok(())
}

#[cfg(test)]
fn save_remote_config(workspace: &Path, cfg: &RemoteConfig) -> Result<()> {
    let _guard = CONFIG_WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    persist_remote_config(workspace, cfg)
}

fn mutate_remote_config<T>(
    workspace: &Path,
    apply: impl FnOnce(&mut RemoteConfig) -> Result<T>,
) -> Result<T> {
    let _guard = CONFIG_WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let mut cfg = load_remote_config(workspace);
    let out = apply(&mut cfg)?;
    persist_remote_config(workspace, &cfg)?;
    Ok(out)
}

fn token_hash(token: &str) -> String {
    Sha256::digest(token.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn random_hex(bytes: usize) -> String {
    let mut raw = Vec::with_capacity(bytes);
    while raw.len() < bytes {
        raw.extend_from_slice(Uuid::new_v4().as_bytes());
    }
    raw.truncate(bytes);
    raw.iter().map(|b| format!("{b:02x}")).collect()
}

fn random_pair_code() -> String {
    let first = *Uuid::new_v4().as_bytes();
    let second = *Uuid::new_v4().as_bytes();
    first
        .into_iter()
        .chain(second)
        .take(8)
        .map(|b| char::from(PAIR_ALPHABET[usize::from(b % 32)]))
        .collect()
}

fn primary_lan_ipv4() -> Vec<Ipv4Addr> {
    let mut out = Vec::new();
    for probe in ["192.0.2.1:9", "10.255.255.1:9"] {
        if let Ok(sock) = UdpSocket::bind("0.0.0.0:0")
            && sock.connect(probe).is_ok()
            && let Ok(addr) = sock.local_addr()
            && let IpAddr::V4(ip) = addr.ip()
            && !ip.is_unspecified()
            && !ip.is_loopback()
            && !out.contains(&ip)
        {
            out.push(ip);
        }
    }
    out
}

fn remote_urls(port: u16) -> Vec<String> {
    primary_lan_ipv4()
        .into_iter()
        .map(|ip| format!("http://{ip}:{port}"))
        .collect()
}

fn pairing_snapshot(context: &ServerContext) -> Value {
    let slot = context.pair_slot.lock().ok();
    let guard = slot.as_deref();
    if let Some(slot) = guard
        && let Some(p) = slot.as_ref()
    {
        let remaining_ms = p
            .expires_at
            .saturating_duration_since(Instant::now())
            .as_millis() as u64;
        if remaining_ms > 0 {
            return json!({
                "code": p.code,
                "expiresInSec": (remaining_ms + 999) / 1000,
                "expiresAtMs": now_epoch_ms().saturating_add(remaining_ms),
            });
        }
    }
    Value::Null
}

fn status_json(workspace: &Path) -> Value {
    let cfg = load_remote_config(workspace);
    let runtime = global_runtime().lock().ok();
    let running = runtime
        .as_ref()
        .and_then(|g| g.as_ref())
        .map(|r| (r.port, Arc::clone(&r.context)));
    let active_port = running.as_ref().map(|(p, _)| *p).unwrap_or(cfg.port);
    let devices: Vec<Value> = cfg
        .paired
        .iter()
        .map(|d| {
            json!({
                "id": d.id,
                "name": d.name,
                "createdAt": d.created_at,
            })
        })
        .collect();
    json!({
        "ok": true,
        "enabled": cfg.enabled,
        "running": running.is_some(),
        "port": cfg.port,
        "boundPort": running.as_ref().map(|(p, _)| *p),
        "urls": remote_urls(active_port),
        "pairing": running.as_ref().map(|(_, c)| pairing_snapshot(c)).unwrap_or(Value::Null),
        "pairedDevices": devices,
        "securityNote": "仅限可信的同一 Wi-Fi 网络；HTTP 局域网传输不加密，离开可信网络请关闭。",
    })
}

fn start_bound_listener(
    listener: TcpListener,
    workspace: &Path,
    pair_slot: Arc<Mutex<Option<PairCode>>>,
) -> Result<RunningServer> {
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("设置监听器失败：{e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let shutdown = Arc::new(AtomicBool::new(false));
    let context = Arc::new(ServerContext {
        workspace: workspace.to_path_buf(),
        pair_slot,
        pair_failures: Mutex::new(HashMap::new()),
        action_times: Mutex::new(HashMap::new()),
    });
    let thread_shutdown = Arc::clone(&shutdown);
    let thread_context = Arc::clone(&context);
    let active = Arc::new(AtomicUsize::new(0));
    let handle = thread::Builder::new()
        .name("opensilk-lan-remote".into())
        .spawn(move || {
            while !thread_shutdown.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        if active.load(Ordering::Relaxed) >= MAX_CONCURRENT_CONNECTIONS {
                            drop(stream);
                            continue;
                        }
                        active.fetch_add(1, Ordering::Relaxed);
                        let ctx = Arc::clone(&thread_context);
                        let counter = Arc::clone(&active);
                        thread::spawn(move || {
                            handle_connection(stream, &ctx);
                            counter.fetch_sub(1, Ordering::Relaxed);
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(25));
                    }
                    Err(_) => thread::sleep(Duration::from_millis(100)),
                }
            }
        })
        .map_err(|e| format!("启动局域网控制线程失败：{e}"))?;
    Ok(RunningServer {
        port,
        shutdown,
        handle: Some(handle),
        context,
    })
}

fn replace_global_server(next: RunningServer) {
    let old = {
        let mut guard = global_runtime().lock().unwrap_or_else(|p| p.into_inner());
        let old = guard.take();
        *guard = Some(next);
        old
    };
    if let Some(old) = old {
        old.stop();
    }
}

fn stop_global_server() {
    let old = {
        let mut guard = global_runtime().lock().unwrap_or_else(|p| p.into_inner());
        guard.take()
    };
    if let Some(old) = old {
        old.stop();
    }
}

fn configure_remote(workspace: &Path, payload: &Value) -> Result<Value> {
    let current = load_remote_config(workspace);
    let enabled = payload
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(current.enabled);
    let port = match payload.get("port") {
        Some(value) => {
            let raw = value.as_u64().ok_or("端口必须是 1024–65535 之间的整数")?;
            if !(1024..=65535).contains(&raw) {
                return Err("端口必须在 1024–65535 之间".into());
            }
            raw as u16
        }
        None => current.port,
    };

    if enabled {
        let already_running_port = {
            let guard = global_runtime()
                .lock()
                .map_err(|_| "服务状态锁不可用".to_string())?;
            guard.as_ref().map(|s| s.port)
        };
        if already_running_port == Some(port) {
            mutate_remote_config(workspace, |cfg| {
                cfg.enabled = true;
                cfg.port = port;
                Ok(())
            })?;
        } else {
            // Bind and persist before replacing the old listener, so port conflicts never drop a working server.
            let listener = TcpListener::bind(("0.0.0.0", port)).map_err(|e| {
                format!("无法在局域网端口 {port} 启动监听（可能被占用或被防火墙拦截）：{e}")
            })?;
            mutate_remote_config(workspace, |cfg| {
                cfg.enabled = true;
                cfg.port = port;
                Ok(())
            })?;
            let next =
                start_bound_listener(listener, workspace, Arc::clone(production_pair_slot()))?;
            replace_global_server(next);
        }
    } else {
        mutate_remote_config(workspace, |cfg| {
            cfg.enabled = false;
            cfg.port = port;
            Ok(())
        })?;
        stop_global_server();
    }
    Ok(status_json(workspace))
}

pub fn restore_remote_server(workspace: &Path) {
    let cfg = load_remote_config(workspace);
    if !cfg.enabled {
        return;
    }
    let already = global_runtime()
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|s| s.port));
    if already.is_some() {
        return;
    }
    match TcpListener::bind(("0.0.0.0", cfg.port)) {
        Ok(listener) => {
            match start_bound_listener(listener, workspace, Arc::clone(production_pair_slot())) {
                Ok(server) => replace_global_server(server),
                Err(e) => eprintln!("局域网手机控制恢复失败：{e}"),
            }
        }
        Err(e) => eprintln!("局域网手机控制端口 {} 监听失败：{e}", cfg.port),
    }
}

pub fn remote_control_action(workspace: &Path, action: &str, payload: &Value) -> Result<Value> {
    match action {
        "status" => Ok(status_json(workspace)),
        "configure" => configure_remote(workspace, payload),
        "pair_code" => {
            let context = {
                let guard = global_runtime()
                    .lock()
                    .map_err(|_| "服务状态锁不可用".to_string())?;
                guard
                    .as_ref()
                    .map(|s| Arc::clone(&s.context))
                    .ok_or("请先开启手机局域网控制".to_string())?
            };
            let code = random_pair_code();
            let normalized_code = code.clone();
            {
                let mut slot = context
                    .pair_slot
                    .lock()
                    .map_err(|_| "配对状态锁不可用".to_string())?;
                *slot = Some(PairCode {
                    code,
                    expires_at: Instant::now() + Duration::from_secs(PAIR_CODE_TTL_SECS),
                });
            }
            Ok(json!({
                "ok": true,
                "code": normalized_code,
                "pairing": pairing_snapshot(&context),
                "urls": status_json(workspace)["urls"],
            }))
        }
        "revoke_device" => {
            let id = payload
                .get("deviceId")
                .and_then(Value::as_str)
                .ok_or("缺少设备 ID")?;
            let removed = mutate_remote_config(workspace, |cfg| {
                let before = cfg.paired.len();
                cfg.paired.retain(|d| d.id != id);
                Ok(before != cfg.paired.len())
            })?;
            Ok(json!({ "ok": true, "removed": removed, "status": status_json(workspace) }))
        }
        other => Err(format!("不支持的手机控制操作：{other}")),
    }
}

// ---------------------------------------------------------------------------
// Minimal HTTP/1.1 request handling (Connection: close, bounded sizes)
// ---------------------------------------------------------------------------

struct HttpRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

struct HttpResponse {
    status: u16,
    content_type: &'static str,
    body: Vec<u8>,
}

impl HttpResponse {
    fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            content_type: "application/json; charset=utf-8",
            body: serde_json::to_vec(&value).unwrap_or_else(|_| b"{\"ok\":false}".to_vec()),
        }
    }

    fn html() -> Self {
        Self {
            status: 200,
            content_type: "text/html; charset=utf-8",
            body: MOBILE_HTML.as_bytes().to_vec(),
        }
    }
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Bad Request",
    }
}

fn handle_connection(mut stream: TcpStream, context: &ServerContext) {
    let peer_ip = stream
        .peer_addr()
        .map(|a| a.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let response = match read_http_request(&mut stream) {
        Ok(req) => dispatch_request(context, peer_ip, req),
        Err((status, message)) => {
            HttpResponse::json(status, json!({ "ok": false, "error": message }))
        }
    };
    let reason = status_reason(response.status);
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\n",
        response.status,
        reason,
        response.content_type,
        response.body.len(),
    );
    if response.content_type.starts_with("text/html") {
        head.push_str("Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; frame-ancestors 'none'\r\n");
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&response.body);
    let _ = stream.flush();
}

fn read_http_request(stream: &mut TcpStream) -> std::result::Result<HttpRequest, (u16, String)> {
    let mut buf = Vec::with_capacity(8192);
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Err((431, "请求头过大".into()));
        }
        let n = stream
            .read(&mut chunk)
            .map_err(|_| (400, "读取请求超时或失败".into()))?;
        if n == 0 {
            return Err((400, "请求不完整".into()));
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head =
        std::str::from_utf8(&buf[..header_end]).map_err(|_| (400, "请求头编码无效".into()))?;
    let mut lines = head.split("\r\n");
    let request_line = lines.next().ok_or((400, "缺少请求行".to_string()))?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_ascii_uppercase();
    let target = parts.next().unwrap_or("");
    let version = parts.next().unwrap_or("");
    if parts.next().is_some()
        || !version.starts_with("HTTP/1.")
        || target.is_empty()
        || target.len() > 2048
        || target.chars().any(char::is_control)
    {
        return Err((400, "请求行无效".into()));
    }
    if !matches!(method.as_str(), "GET" | "POST" | "OPTIONS") {
        return Err((405, "仅支持 GET 或 POST".into()));
    }
    let mut headers = HashMap::new();
    for line in lines {
        let (key, value) = line.split_once(':').ok_or((400, "请求头格式无效".into()))?;
        let key = key.trim().to_ascii_lowercase();
        let value = value.trim().to_string();
        if value.chars().any(|c| c.is_control()) || headers.contains_key(&key) {
            // Reject duplicate Content-Length / Authorization to avoid request smuggling ambiguity.
            return Err((400, "包含重复或无效的请求头".into()));
        }
        headers.insert(key, value);
    }
    if headers.get("transfer-encoding").is_some() {
        return Err((400, "不支持 Transfer-Encoding".into()));
    }
    let content_length = match headers.get("content-length") {
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| (400, "Content-Length 无效".into()))?,
        None => 0,
    };
    if content_length > MAX_BODY_BYTES {
        return Err((413, "请求体不得超过 64 KiB".into()));
    }
    let mut body = buf[header_end + 4..].to_vec();
    if body.len() > content_length {
        body.truncate(content_length);
    }
    while body.len() < content_length {
        let n = stream
            .read(&mut chunk)
            .map_err(|_| (400, "读取请求体失败".into()))?;
        if n == 0 {
            return Err((400, "请求体不完整".into()));
        }
        let remaining = content_length - body.len();
        body.extend_from_slice(&chunk[..n.min(remaining)]);
    }
    Ok(HttpRequest {
        method,
        target: target.to_string(),
        headers,
        body,
    })
}

fn json_body(req: &HttpRequest) -> std::result::Result<Value, HttpResponse> {
    if req.body.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice::<Value>(&req.body)
        .map_err(|_| HttpResponse::json(400, json!({ "ok": false, "error": "请求 JSON 格式无效" })))
        .and_then(|v| {
            if v.is_object() {
                Ok(v)
            } else {
                Err(HttpResponse::json(
                    400,
                    json!({ "ok": false, "error": "请求体必须是 JSON 对象" }),
                ))
            }
        })
}

fn origin_allowed(headers: &HashMap<String, String>) -> bool {
    let Some(origin) = headers.get("origin") else {
        return true;
    };
    let Some(host) = headers.get("host") else {
        return false;
    };
    origin.eq_ignore_ascii_case(&format!("http://{host}"))
}

fn bearer_token(headers: &HashMap<String, String>) -> Option<&str> {
    let raw = headers.get("authorization")?;
    let (scheme, rest) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = rest.trim();
    if token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(token)
    } else {
        None
    }
}

fn validate_short_id(
    raw: Option<&Value>,
    field: &str,
    max_len: usize,
) -> std::result::Result<String, HttpResponse> {
    let Some(s) = raw.and_then(Value::as_str) else {
        return Err(HttpResponse::json(
            400,
            json!({ "ok": false, "error": format!("缺少 {field}") }),
        ));
    };
    let trimmed = s.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > max_len
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(HttpResponse::json(
            400,
            json!({ "ok": false, "error": format!("{field} 格式无效") }),
        ));
    }
    Ok(trimmed.to_string())
}

fn rate_limit_key(ip: IpAddr, hash: &str) -> String {
    format!("{ip}|{hash}")
}

fn check_action_rate(context: &ServerContext, key: &str, min_interval_ms: u64) -> bool {
    let now = Instant::now();
    let Ok(mut map) = context.action_times.lock() else {
        return false;
    };
    if let Some(prev) = map.get(key) {
        if now.duration_since(*prev).as_millis() < u128::from(min_interval_ms) {
            return false;
        }
    }
    map.insert(key.to_string(), now);
    if map.len() > 200 {
        map.retain(|_, t| now.duration_since(*t) < Duration::from_secs(60));
    }
    true
}

fn check_pair_failure_limit(context: &ServerContext, ip: IpAddr) -> bool {
    let now = Instant::now();
    let Ok(mut map) = context.pair_failures.lock() else {
        return false;
    };
    let list = map.entry(ip).or_default();
    list.retain(|t| now.duration_since(*t) < Duration::from_secs(60));
    list.len() < MAX_PAIR_FAILURES_PER_MINUTE
}

fn record_pair_failure(context: &ServerContext, ip: IpAddr) {
    if let Ok(mut map) = context.pair_failures.lock() {
        map.entry(ip).or_default().push(Instant::now());
    }
}

fn pair_device(context: &ServerContext, ip: IpAddr, body: &Value) -> HttpResponse {
    if !check_pair_failure_limit(context, ip) {
        return HttpResponse::json(
            429,
            json!({ "ok": false, "error": "尝试次数过多，请 1 分钟后再试" }),
        );
    }
    let provided = body
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase()
        .replace([' ', '-'], "");
    if provided.len() != 8 {
        record_pair_failure(context, ip);
        return HttpResponse::json(401, json!({ "ok": false, "error": "请输入 8 位配对码" }));
    }
    let matched = {
        let Ok(mut slot) = context.pair_slot.lock() else {
            return HttpResponse::json(500, json!({ "ok": false, "error": "配对服务暂不可用" }));
        };
        if let Some(p) = slot.as_ref() {
            if p.expires_at <= Instant::now() {
                *slot = None;
                false
            } else if p.code == provided {
                // Consume immediately so two phones cannot redeem the same code concurrently.
                *slot = None;
                true
            } else {
                false
            }
        } else {
            false
        }
    };
    if !matched {
        record_pair_failure(context, ip);
        return HttpResponse::json(
            401,
            json!({ "ok": false, "error": "配对码无效或已过期，请在电脑上重新生成" }),
        );
    }

    let raw_token = random_hex(32);
    let hash = token_hash(&raw_token);
    let device_id = random_hex(6);
    let name = sanitize_device_name(body.get("deviceName").and_then(Value::as_str));
    let saved_name = name.clone();
    let result = mutate_remote_config(&context.workspace, |cfg| {
        cfg.paired.push(PairedDevice {
            id: device_id.clone(),
            name: saved_name.clone(),
            token_hash: hash,
            created_at: now_str(),
        });
        if cfg.paired.len() > 20 {
            cfg.paired.drain(..cfg.paired.len() - 20);
        }
        Ok(())
    });
    if let Err(e) = result {
        return HttpResponse::json(500, json!({ "ok": false, "error": e }));
    }
    HttpResponse::json(
        200,
        json!({
            "ok": true,
            "token": raw_token,
            "deviceId": device_id,
            "deviceName": saved_name,
        }),
    )
}

fn overview_payload(workspace: &Path) -> Value {
    let live_runs = list_live_run_summaries(25);
    let active_status = |status: &str| {
        matches!(
            status,
            "starting" | "running" | "paused" | "manual_pause" | "awaiting_manual"
        )
    };
    let mut active_task_ids = HashSet::new();
    for run in &live_runs {
        if run["status"].as_str().is_some_and(active_status) {
            if let Some(id) = run["taskId"].as_str() {
                active_task_ids.insert(id.to_string());
            }
        }
    }

    let mut tasks = Vec::new();
    if let Ok(conn) = open_db(&workspace_db_path(workspace)) {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT t.id, t.name, t.status, t.updated_at FROM tasks t
             WHERE NOT EXISTS(SELECT 1 FROM task_recycle r WHERE r.task_id=t.id)
             ORDER BY t.updated_at DESC LIMIT 100",
        ) {
            let rows = stmt.query_map([], |row| {
                let id: String = row.get(0)?;
                let running = active_task_ids.contains(&id);
                Ok(json!({
                    "id": id,
                    "name": row.get::<_, String>(1)?,
                    "status": row.get::<_, String>(2)?,
                    "updatedAt": row.get::<_, String>(3)?,
                    "running": running,
                }))
            });
            if let Ok(rows) = rows {
                tasks = rows.flatten().collect();
            }
        }
    }
    let schedules: Vec<Value> = open_db(&workspace_db_path(workspace))
        .ok()
        .and_then(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, task_id, cron_expr, interval_min, enabled FROM schedules ORDER BY rowid DESC LIMIT 50",
            ).ok()?;
            let rows = stmt.query_map([], |row| Ok(json!({
                "id": row.get::<_, String>(0)?,
                "taskId": row.get::<_, String>(1)?,
                "cronExpr": row.get::<_, Option<String>>(2)?,
                "intervalMin": row.get::<_, Option<i64>>(3)?,
                "enabled": row.get::<_, i64>(4)? != 0,
            }))).ok()?;
            Some(rows.flatten().collect())
        })
        .unwrap_or_default();

    json!({
        "ok": true,
        "serverTime": now_epoch_ms(),
        "schedulerPaused": is_scheduler_paused(),
        "tasks": tasks,
        "runs": live_runs,
        "aiRuns": list_ai_run_summaries(15),
        "schedules": schedules,
    })
}

fn dispatch_request(context: &ServerContext, peer_ip: IpAddr, req: HttpRequest) -> HttpResponse {
    if !origin_allowed(&req.headers) {
        return HttpResponse::json(403, json!({ "ok": false, "error": "已拒绝跨站请求来源" }));
    }
    if req.method == "OPTIONS" {
        // No CORS headers are emitted: cross-origin browser calls stay blocked.
        return HttpResponse::json(405, json!({ "ok": false, "error": "不支持跨域预检" }));
    }
    let path = req.target.split('?').next().unwrap_or("").to_string();
    if req.method == "GET" && (path == "/" || path == "/index.html") {
        return HttpResponse::html();
    }
    if req.method == "GET" && path == "/healthz" {
        return HttpResponse::json(200, json!({ "ok": true, "service": "opensilk-remote" }));
    }
    if path.starts_with("/api/") && req.method != "POST" && path != "/api/overview" {
        return HttpResponse::json(405, json!({ "ok": false, "error": "该接口仅支持 POST" }));
    }

    let body = match json_body(&req) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    if path == "/api/pair" {
        if req.method != "POST" {
            return HttpResponse::json(405, json!({ "ok": false, "error": "配对请使用 POST" }));
        }
        let cfg = load_remote_config(&context.workspace);
        if !cfg.enabled {
            return HttpResponse::json(
                503,
                json!({ "ok": false, "error": "电脑端尚未开启手机局域网控制" }),
            );
        }
        return pair_device(context, peer_ip, &body);
    }

    if !path.starts_with("/api/") {
        return HttpResponse::json(404, json!({ "ok": false, "error": "接口不存在" }));
    }

    let cfg = load_remote_config(&context.workspace);
    if !cfg.enabled {
        return HttpResponse::json(
            503,
            json!({ "ok": false, "error": "电脑端已关闭手机控制", "code": "disabled" }),
        );
    }
    let Some(token) = bearer_token(&req.headers) else {
        return HttpResponse::json(
            401,
            json!({ "ok": false, "error": "缺少有效的设备令牌", "code": "unauthorized" }),
        );
    };
    let hash = token_hash(token);
    let Some(device) = cfg.paired.iter().find(|d| d.token_hash == hash).cloned() else {
        return HttpResponse::json(
            401,
            json!({ "ok": false, "error": "本设备授权已失效或被吊销", "code": "unauthorized" }),
        );
    };
    let rate_key = rate_limit_key(peer_ip, &hash);

    match (req.method.as_str(), path.as_str()) {
        ("GET", "/api/overview") | ("POST", "/api/overview") => {
            HttpResponse::json(200, overview_payload(&context.workspace))
        }
        ("POST", "/api/runs/start") => {
            let task_id = match validate_short_id(body.get("taskId"), "taskId", 100) {
                Ok(v) => v,
                Err(r) => return r,
            };
            if !check_action_rate(context, &format!("{rate_key}|start"), 2000) {
                return HttpResponse::json(
                    429,
                    json!({ "ok": false, "error": "点击太频繁，请稍等 2 秒再启动" }),
                );
            }
            let active_dup = list_live_run_summaries(50).into_iter().any(|r| {
                r["taskId"].as_str() == Some(task_id.as_str())
                    && r["status"].as_str().is_some_and(|s| {
                        matches!(
                            s,
                            "starting" | "running" | "paused" | "manual_pause" | "awaiting_manual"
                        )
                    })
            });
            if active_dup {
                return HttpResponse::json(
                    409,
                    json!({ "ok": false, "error": "该任务已有正在运行的实例" }),
                );
            }
            match trigger_task_run(&context.workspace, &task_id, true, None, None, None) {
                Ok(v) => HttpResponse::json(200, v),
                Err(e) => HttpResponse::json(
                    400,
                    json!({ "ok": false, "error": sanitize_log_text(&e).chars().take(300).collect::<String>() }),
                ),
            }
        }
        ("POST", "/api/runs/control") => {
            let run_id = match validate_short_id(body.get("runId"), "runId", 64) {
                Ok(v) => v,
                Err(r) => return r,
            };
            let Some(action) = body
                .get("action")
                .and_then(Value::as_str)
                .filter(|a| matches!(*a, "pause" | "resume" | "stop"))
            else {
                return HttpResponse::json(
                    400,
                    json!({ "ok": false, "error": "不支持的任务控制指令" }),
                );
            };
            match control_live_run(&run_id, action) {
                Ok(v) => HttpResponse::json(200, v),
                Err(e) => HttpResponse::json(400, json!({ "ok": false, "error": e })),
            }
        }
        ("POST", "/api/runs/detail") => {
            let run_id = match validate_short_id(body.get("runId"), "runId", 64) {
                Ok(v) => v,
                Err(r) => return r,
            };
            match live_run_mobile_detail(&run_id) {
                Ok(v) => HttpResponse::json(200, v),
                Err(e) => HttpResponse::json(404, json!({ "ok": false, "error": e })),
            }
        }
        ("POST", "/api/ai/control") => {
            let run_id = match validate_short_id(body.get("runId"), "runId", 64) {
                Ok(v) => v,
                Err(r) => return r,
            };
            let Some(action) = body
                .get("action")
                .and_then(Value::as_str)
                .filter(|a| matches!(*a, "approve_write" | "reject_write" | "stop"))
            else {
                return HttpResponse::json(
                    400,
                    json!({ "ok": false, "error": "不支持的 AI 审批指令" }),
                );
            };
            match control_ai_agent(&run_id, action) {
                Ok(v) => HttpResponse::json(200, v),
                Err(e) => HttpResponse::json(400, json!({ "ok": false, "error": e })),
            }
        }
        ("POST", "/api/ai/detail") => {
            let run_id = match validate_short_id(body.get("runId"), "runId", 64) {
                Ok(v) => v,
                Err(r) => return r,
            };
            match ai_run_mobile_detail(&run_id) {
                Ok(v) => HttpResponse::json(200, v),
                Err(e) => HttpResponse::json(404, json!({ "ok": false, "error": e })),
            }
        }
        ("POST", "/api/schedules/toggle") => {
            let id = match validate_short_id(body.get("id"), "id", 100) {
                Ok(v) => v,
                Err(r) => return r,
            };
            let enabled = body
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            match scheduler_action(
                &context.workspace,
                "toggle",
                &json!({ "id": id, "enabled": enabled }),
            ) {
                Ok(v) => HttpResponse::json(200, v),
                Err(e) => HttpResponse::json(400, json!({ "ok": false, "error": e })),
            }
        }
        _ => {
            let _ = device.id;
            HttpResponse::json(404, json!({ "ok": false, "error": "接口不存在" }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn http_call(
        base: &str,
        method: &str,
        path: &str,
        token: Option<&str>,
        origin: Option<&str>,
        body: Value,
    ) -> (u16, Value, String) {
        let url = url::Url::parse(base).unwrap();
        let host_port = url[url::Position::BeforeHost..url::Position::AfterPort].to_string();
        let addr = format!("127.0.0.1:{}", url.port().unwrap());
        let mut stream = TcpStream::connect(addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let payload = serde_json::to_vec(&body).unwrap();
        let content_length = if method == "POST" { payload.len() } else { 0 };
        let mut raw = format!(
            "{method} {path} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\nContent-Length: {content_length}\r\n"
        );
        if method == "POST" {
            raw.push_str("Content-Type: application/json\r\n");
        }
        if let Some(t) = token {
            raw.push_str(&format!("Authorization: Bearer {t}\r\n"));
        }
        if let Some(o) = origin {
            raw.push_str(&format!("Origin: {o}\r\n"));
        }
        raw.push_str("\r\n");
        let mut bytes = raw.into_bytes();
        if method == "POST" {
            bytes.extend_from_slice(&payload);
        }
        stream.write_all(&bytes).unwrap();
        let mut out = Vec::new();
        stream.read_to_end(&mut out).unwrap();
        let text = String::from_utf8(out).unwrap();
        let (head, body_text) = text.split_once("\r\n\r\n").unwrap_or(("", ""));
        let status = head
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let parsed = if body_text.trim().starts_with('{') {
            serde_json::from_str(body_text).unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        (status, parsed, body_text.to_string())
    }

    #[test]
    fn default_is_disabled_and_port_and_secret_rules_hold() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = load_remote_config(dir.path());
        assert!(!cfg.enabled);
        assert_eq!(cfg.port, DEFAULT_PORT);
        assert!(configure_remote(dir.path(), &json!({"enabled": false, "port": 80})).is_err());
        assert!(!load_remote_config(dir.path()).enabled);

        let token = random_hex(32);
        assert_eq!(token.len(), 64);
        assert_eq!(token_hash(&token).len(), 64);
        assert_ne!(token_hash(&token), token);
        let code = random_pair_code();
        assert_eq!(code.len(), 8);
        assert!(code.bytes().all(|b| PAIR_ALPHABET.contains(&b)));
    }

    #[test]
    fn pair_authenticate_control_origin_and_revoke_over_real_loopback_http() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().to_path_buf();
        save_remote_config(
            &workspace,
            &RemoteConfig {
                enabled: true,
                port: DEFAULT_PORT,
                paired: Vec::new(),
            },
        )
        .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server =
            start_bound_listener(listener, &workspace, Arc::new(Mutex::new(None))).unwrap();
        let base = format!("http://127.0.0.1:{}", server.port);

        // Desktop pairing code placed in the shared slot; raw token is never stored in config.
        let code = {
            let code = random_pair_code();
            let mut slot = server.context.pair_slot.lock().unwrap();
            *slot = Some(PairCode {
                code: code.clone(),
                expires_at: Instant::now() + Duration::from_secs(60),
            });
            code
        };

        let (status, _, raw_first) = http_call(&base, "GET", "/api/overview", None, None, json!({}));
        assert_eq!(status, 401, "unexpected first response: {raw_first}");
        let (status, _, _) = http_call(
            &base,
            "POST",
            "/api/pair",
            None,
            Some("http://evil.example"),
            json!({"code": code}),
        );
        assert_eq!(status, 403, "cross-site Origin must be rejected");

        let wrong = "AAAAAAAABBB";
        let (status, _, _) = http_call(
            &base,
            "POST",
            "/api/pair",
            None,
            None,
            json!({"code": wrong}),
        );
        assert_eq!(status, 401);

        let (status, paired, _) = http_call(
            &base,
            "POST",
            "/api/pair",
            None,
            None,
            json!({"code": code, "deviceName": "测试手机"}),
        );
        assert_eq!(status, 200, "pair must succeed");
        let token = paired["token"].as_str().unwrap().to_string();
        let device_id = paired["deviceId"].as_str().unwrap().to_string();

        // One-time code cannot be redeemed twice.
        let (status, _, _) = http_call(
            &base,
            "POST",
            "/api/pair",
            None,
            None,
            json!({"code": code}),
        );
        assert_eq!(status, 401);

        let (status, overview, _) =
            http_call(&base, "GET", "/api/overview", Some(&token), None, json!({}));
        assert_eq!(status, 200);
        assert_eq!(overview["ok"], true);
        assert!(overview.get("tasks").is_some());

        let (status, _, page) = http_call(&base, "GET", "/", None, None, json!({}));
        assert_eq!(status, 200);
        assert!(page.contains("手机控制台"));

        let (status, _, _) = http_call(
            &base,
            "POST",
            "/api/runs/control",
            Some(&token),
            None,
            json!({"runId":"live_missing","action":"delete_everything"}),
        );
        assert_eq!(status, 400);

        let revoke =
            remote_control_action(&workspace, "revoke_device", &json!({"deviceId": device_id}))
                .unwrap();
        assert_eq!(revoke["ok"], true);
        let cfg = load_remote_config(&workspace);
        assert!(!cfg.paired.iter().any(|d| d.id == device_id));
        let raw_db = {
            let conn = open_db(&workspace_db_path(&workspace)).unwrap();
            conn.query_row(
                "SELECT value_json FROM app_settings WHERE key=?1",
                params![REMOTE_SETTINGS_KEY],
                |r| r.get::<_, String>(0),
            )
            .unwrap()
        };
        assert!(
            !raw_db.contains(&token),
            "raw bearer token must never be persisted"
        );
        assert_eq!(token_hash(&token).len(), 64);

        let (status, _, _) =
            http_call(&base, "GET", "/api/overview", Some(&token), None, json!({}));
        assert_eq!(status, 401, "revoked token rejected immediately");
        server.stop();
    }
}
