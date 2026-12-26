// Native subscription quota probes. The provider logic follows the open-source
// Magpie gateway (yetone/magpie and magpie-community/plugins) so OpenSilk reads
// each signed-in CLI/app directly instead of requiring a local Magpie process.

use base64::Engine as _;
use rusqlite::{Connection, OpenFlags};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const CLI_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Debug, Serialize, Default)]
struct QuotaWindow {
    name: String,
    used: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    remaining: Option<f64>,
    #[serde(rename = "resetsAt", skip_serializing_if = "Option::is_none")]
    resets_at: Option<String>,
    #[serde(rename = "startsAt", skip_serializing_if = "Option::is_none")]
    starts_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    display: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    amount: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    limit: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unit: Option<String>,
}

#[derive(Debug, Serialize, Default)]
struct QuotaAccount {
    provider: String,
    name: String,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    alias: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    until: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    balance: Option<String>,
    #[serde(default)]
    windows: Vec<QuotaWindow>,
    #[serde(rename = "readAt")]
    read_at: String,
}

fn now_iso() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    unix_to_rfc3339(secs)
}

fn days_to_civil(z0: i64) -> (i64, u32, u32) {
    let z = z0 + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m as u32, d as u32)
}

fn civil_to_days(y0: i64, m: u32, d: u32) -> i64 {
    let y = y0 - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + if m > 2 { -3 } else { 9 }) as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn unix_to_rfc3339(secs: i64) -> String {
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let (y, m, d) = days_to_civil(days);
    let h = rem / 3600;
    let min = (rem % 3600) / 60;
    let s = rem % 60;
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}Z")
}

fn parse_rfc3339(text: &str) -> Option<i64> {
    let t = text.trim();
    if t.len() < 19 {
        return None;
    }
    let y: i64 = t.get(0..4)?.parse().ok()?;
    let m: u32 = t.get(5..7)?.parse().ok()?;
    let d: u32 = t.get(8..10)?.parse().ok()?;
    let h: i64 = t.get(11..13)?.parse().ok()?;
    let min: i64 = t.get(14..16)?.parse().ok()?;
    let s: i64 = t.get(17..19)?.parse().ok()?;
    let mut epoch = civil_to_days(y, m, d) * 86400 + h * 3600 + min * 60 + s;
    if let Some((idx, zone)) = t
        .char_indices()
        .skip(19)
        .find(|(_, c)| matches!(c, '+' | '-' | 'Z' | 'z'))
    {
        if zone == '+' || zone == '-' {
            let sign = if zone == '-' { -1 } else { 1 };
            let rest = &t[idx + 1..];
            let hh: i64 = rest.get(0..2).and_then(|v| v.parse().ok()).unwrap_or(0);
            let mm: i64 = rest.get(3..5).and_then(|v| v.parse().ok()).unwrap_or(0);
            epoch -= sign * (hh * 3600 + mm * 60);
        }
    }
    Some(epoch)
}

fn clamp_used(v: f64) -> f64 {
    if !v.is_finite() { 0.0 } else { v.clamp(0.0, 100.0) }
}

fn make_window(name: impl Into<String>, used: f64, resets_epoch: Option<i64>, span_secs: Option<i64>) -> QuotaWindow {
    let used = clamp_used(used);
    let resets_at = resets_epoch.map(unix_to_rfc3339);
    let starts_at = match (resets_epoch, span_secs) {
        (Some(end), Some(span)) if span > 0 => Some(unix_to_rfc3339(end - span)),
        _ => None,
    };
    QuotaWindow {
        name: name.into(),
        used,
        remaining: Some(clamp_used(100.0 - used)),
        resets_at,
        starts_at,
        ..Default::default()
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn http_client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(REQUEST_TIMEOUT)
        .user_agent("OpenSilk/0.3")
        .build()
        .map_err(|e| format!("HTTP 客户端初始化失败：{e}"))?;
    Ok(CLIENT.get_or_init(|| client).clone())
}

// ---------------------------------------------------------------------------
// Codex (ChatGPT) — reads ~/.codex/auth.json and asks chatgpt.com/backend-api/wham/usage
// ---------------------------------------------------------------------------

async fn probe_codex(client: &reqwest::Client) -> Result<QuotaAccount, String> {
    let home = home_dir().ok_or("找不到用户目录")?;
    let raw = fs::read_to_string(home.join(".codex").join("auth.json"))
        .map_err(|_| "未找到 Codex 登录信息（~/.codex/auth.json）".to_string())?;
    let auth: Value = serde_json::from_str(&raw).map_err(|_| "Codex auth.json 格式无效".to_string())?;
    let tokens = auth.get("tokens").unwrap_or(&Value::Null);
    let token = tokens
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("Codex 未登录或缺少 access_token")?;
    let account_id = tokens.get("account_id").and_then(Value::as_str).unwrap_or("");
    let mut req = client
        .get("https://chatgpt.com/backend-api/wham/usage")
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/json")
        .header("originator", "codex_cli_rs")
        .header(
            "User-Agent",
            "codex_cli_rs/0.155.1 (Windows 10.0.26100; x86_64) WindowsTerminal",
        );
    if !account_id.is_empty() {
        req = req.header("chatgpt-account-id", account_id);
    }
    let res = req.send().await.map_err(|e| format!("ChatGPT 用量查询失败：{e}"))?;
    let status = res.status();
    let body = res.text().await.unwrap_or_default();
    if !status.is_success() {
        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err("ChatGPT 登录已过期，请在 Codex 中重新登录后刷新。".to_string());
        }
        return Err(format!("ChatGPT 用量接口返回 HTTP {}。", status.as_u16()));
    }
    let j: Value = serde_json::from_str(&body).map_err(|_| "ChatGPT 用量响应不是有效 JSON".to_string())?;
    let mut windows = Vec::new();
    let rate = j.get("rate_limit").unwrap_or(&Value::Null);
    for key in ["primary_window", "secondary_window"] {
        let Some(w) = rate.get(key).filter(|v| v.is_object()) else { continue };
        let Some(used) = w.get("used_percent").and_then(Value::as_f64) else { continue };
        let secs = w
            .get("limit_window_seconds")
            .or_else(|| w.get("window_seconds"))
            .and_then(Value::as_f64)
            .map(|v| v as i64)
            .unwrap_or(0);
        let name = if secs <= 6 * 3600 {
            "5 hours"
        } else if secs <= 8 * 86400 {
            "7 days"
        } else {
            "Monthly allowance"
        };
        let resets = w
            .get("reset_at")
            .and_then(Value::as_f64)
            .map(|v| v as i64)
            .or_else(|| {
                w.get("reset_after_seconds")
                    .and_then(Value::as_f64)
                    .map(|v| now_epoch() + v as i64)
            });
        let span = if secs > 0 { Some(secs) } else { None };
        windows.push(make_window(name, used, resets, span));
    }
    let plan = j.get("plan_type").and_then(Value::as_str).map(str::to_string);
    let email = j.get("email").and_then(Value::as_str).map(str::to_string);
    let until = tokens
        .get("id_token")
        .and_then(Value::as_str)
        .and_then(jwt_claims)
        .and_then(|claims| {
            claims
                .get("https://api.openai.com/auth")
                .and_then(|a| a.get("chatgpt_subscription_active_until"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .filter(|s| parse_rfc3339(s).is_some_and(|t| t > now_epoch()));
    Ok(QuotaAccount {
        provider: "codex".into(),
        name: "ChatGPT".into(),
        kind: "subscription".into(),
        plan,
        user: email,
        until,
        windows,
        read_at: now_iso(),
        ..Default::default()
    })
}

fn now_epoch() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn jwt_claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let mut b64 = payload.replace('-', "+").replace('_', "/");
    while b64.len() % 4 != 0 {
        b64.push('=');
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    serde_json::from_slice(&bytes).ok()
}

// ---------------------------------------------------------------------------
// Antigravity / Gemini — read the signed-in CLI token and ask Code Assist
// directly instead of spawning `agy usage` (which boots a language server and
// makes a long serial chain of requests on every refresh).
// ---------------------------------------------------------------------------

const AGY_API_BASE: &str = "https://daily-cloudcode-pa.googleapis.com";
const AGY_CLI_VERSION: &str = "1.6.1";

fn antigravity_user_agent(auth_method: &str) -> String {
    let os_type = if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "amd64"
    };
    format!(
        "antigravity/cli/{AGY_CLI_VERSION} (aidev_client; os_type={os_type}; arch={arch}; cl=1048171266; auth_method={auth_method}; datacollection_opt_in=false; telemetry_force_disabled=true)"
    )
}

fn run_cli(args: &[&str], timeout: Duration) -> Result<String, String> {
    let kind = match args.first() {
        Some(&"claude") => crate::provider_auth::CliProviderKind::Claude,
        _ => return Err("未知 CLI".into()),
    };
    let bin = crate::provider_auth::find_cli_binary(kind).ok_or("未找到对应的 CLI")?;
    let mut cmd = Command::new(&bin);
    cmd.args(&args[1..])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("启动 CLI 失败：{e}"))?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("CLI 读取超时".into());
                }
                std::thread::sleep(Duration::from_millis(80));
            }
            Err(e) => return Err(format!("等待 CLI 失败：{e}")),
        }
    }
    let mut stdout = String::new();
    let mut stderr = String::new();
    if let Some(mut out) = child.stdout.take() {
        let _ = out.read_to_string(&mut stdout);
    }
    if let Some(mut err) = child.stderr.take() {
        let _ = err.read_to_string(&mut stderr);
    }
    let text = if stdout.trim().is_empty() { stderr } else { stdout };
    if text.trim().is_empty() {
        return Err("CLI 没有返回内容".into());
    }
    Ok(text)
}

fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn antigravity_token_file() -> Option<PathBuf> {
    home_dir().map(|h| h.join(".gemini").join("antigravity").join("antigravity-oauth-token"))
}

enum AntigravityCredSource {
    #[cfg(windows)]
    Keyring { user: String, persist: u32 },
    File(PathBuf),
}

#[cfg(windows)]
fn wide_ptr_to_string(ptr: *const u16) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    let mut len = 0usize;
    while unsafe { *ptr.add(len) } != 0 {
        len += 1;
        if len > 4096 {
            return None;
        }
    }
    Some(String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(ptr, len) }))
}

#[cfg(windows)]
fn antigravity_keyring_read() -> Option<(Value, String, u32)> {
    use windows_sys::Win32::Security::Credentials::{
        CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC,
    };
    let target: Vec<u16> = "gemini:antigravity"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut ptr: *mut CREDENTIALW = std::ptr::null_mut();
    let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) };
    if ok == 0 || ptr.is_null() {
        return None;
    }
    let (blob, user, persist) = unsafe {
        let cred = &*ptr;
        let blob = if cred.CredentialBlobSize == 0 || cred.CredentialBlob.is_null() {
            Vec::new()
        } else {
            std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize).to_vec()
        };
        let user = wide_ptr_to_string(cred.UserName).unwrap_or_else(|| "antigravity".into());
        let persist = cred.Persist;
        CredFree(ptr as *const core::ffi::c_void);
        (blob, user, persist)
    };
    let text = String::from_utf8(blob).ok()?;
    let json: Value = serde_json::from_str(&text).ok()?;
    Some((json, user, persist))
}

#[cfg(windows)]
fn antigravity_keyring_write(json: &Value, user: &str, persist: u32) -> Result<(), String> {
    use windows_sys::Win32::Security::Credentials::{
        CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };
    let target: Vec<u16> = "gemini:antigravity"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let user_name = if user.is_empty() { "antigravity" } else { user };
    let user_w: Vec<u16> = user_name.encode_utf16().chain(std::iter::once(0)).collect();
    let blob = serde_json::to_vec(json).map_err(|e| format!("序列化 Antigravity 凭据失败：{e}"))?;
    let mut cred = CREDENTIALW::default();
    cred.Type = CRED_TYPE_GENERIC;
    cred.TargetName = target.as_ptr() as *mut u16;
    cred.UserName = user_w.as_ptr() as *mut u16;
    cred.CredentialBlobSize = blob.len() as u32;
    cred.CredentialBlob = blob.as_ptr() as *mut u8;
    cred.Persist = if persist == 0 { CRED_PERSIST_LOCAL_MACHINE } else { persist };
    let ok = unsafe { CredWriteW(&cred, 0) };
    if ok == 0 {
        Err(format!(
            "写入 Antigravity 登录凭据失败：{}",
            std::io::Error::last_os_error()
        ))
    } else {
        Ok(())
    }
}

fn load_antigravity_raw() -> Result<(Value, AntigravityCredSource), String> {
    #[cfg(windows)]
    if let Some((json, user, persist)) = antigravity_keyring_read() {
        return Ok((json, AntigravityCredSource::Keyring { user, persist }));
    }
    let path = antigravity_token_file()
        .ok_or_else(|| "找不到用户目录".to_string())?;
    let text = fs::read_to_string(&path).map_err(|_| {
        "未找到 Antigravity 登录凭据，请先在 Antigravity / agy 中登录后刷新。".to_string()
    })?;
    let json: Value = serde_json::from_str(&text)
        .map_err(|_| "Antigravity 登录凭据格式无效".to_string())?;
    Ok((json, AntigravityCredSource::File(path)))
}

fn save_antigravity_raw(raw: &Value, source: &AntigravityCredSource) {
    match source {
        #[cfg(windows)]
        AntigravityCredSource::Keyring { user, persist } => {
            let _ = antigravity_keyring_write(raw, user, *persist);
        }
        AntigravityCredSource::File(path) => {
            if let Ok(text) = serde_json::to_string(raw) {
                let _ = fs::write(path, text);
            }
        }
    }
}

fn antigravity_token_fields(raw: &Value) -> (String, String, Option<i64>, String) {
    let token = raw.get("token").unwrap_or(&Value::Null);
    let access = token
        .get("access_token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let refresh = token
        .get("refresh_token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let expiry = token
        .get("expiry")
        .and_then(|v| {
            v.as_str()
                .and_then(parse_rfc3339)
                .or_else(|| v.as_i64())
        });
    let auth_method = raw
        .get("auth_method")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("consumer")
        .to_string();
    (access, refresh, expiry, auth_method)
}

async fn antigravity_access_token(
    client: &reqwest::Client,
    force_refresh: bool,
) -> Result<(String, String), String> {
    let (mut raw, source) = load_antigravity_raw()?;
    let (access, refresh, expiry, auth_method) = antigravity_token_fields(&raw);
    let still_valid = !access.is_empty()
        && expiry
            .map(|e| e > now_epoch() + 60)
            .unwrap_or(true);
    if !force_refresh && still_valid {
        return Ok((access, auth_method));
    }
    if refresh.is_empty() {
        return Err("Antigravity 登录已过期，请在 Antigravity 中重新登录后刷新。".into());
    }
    // Public builds do not ship third-party OAuth client credentials.
    let client_id = std::env::var("SEITTI_AGY_OAUTH_CLIENT_ID")
        .ok().filter(|value| !value.trim().is_empty())
        .ok_or("Antigravity OAuth refresh requires a locally configured authorized client ID")?;
    let client_secret = std::env::var("SEITTI_AGY_OAUTH_CLIENT_SECRET")
        .ok().filter(|value| !value.trim().is_empty())
        .ok_or("Antigravity OAuth refresh requires a locally configured authorized client secret")?;
    let body = format!(
        "client_id={}&client_secret={}&refresh_token={}&grant_type=refresh_token",
        percent_encode(&client_id),
        percent_encode(&client_secret),
        percent_encode(&refresh),
    );
    let res = client
        .post("https://oauth2.googleapis.com/token")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Accept", "application/json")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("刷新 Antigravity 登录失败：{e}"))?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err("Antigravity 登录已失效，请在 Antigravity 中重新登录后刷新。".into());
    }
    let j: Value = serde_json::from_str(&text)
        .map_err(|_| "刷新 Antigravity 登录响应不是有效 JSON".to_string())?;
    let new_access = j
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("刷新 Antigravity 登录未返回 access_token")?
        .to_string();
    let expires_in = j
        .get("expires_in")
        .and_then(Value::as_i64)
        .unwrap_or(3600)
        .max(60);
    if let Some(token) = raw.get_mut("token").and_then(Value::as_object_mut) {
        token.insert("access_token".into(), Value::String(new_access.clone()));
        token.insert(
            "expiry".into(),
            Value::String(unix_to_rfc3339(now_epoch() + expires_in)),
        );
        token.insert("expires_in".into(), Value::Number(expires_in.into()));
        if let Some(rt) = j.get("refresh_token").and_then(Value::as_str) {
            token.insert("refresh_token".into(), Value::String(rt.to_string()));
        }
    }
    if let Some(idt) = j.get("id_token").and_then(Value::as_str) {
        if let Some(obj) = raw.as_object_mut() {
            obj.insert("id_token".into(), Value::String(idt.to_string()));
        }
        if let Some(token) = raw.get_mut("token").and_then(Value::as_object_mut) {
            token.insert("id_token".into(), Value::String(idt.to_string()));
        }
    }
    save_antigravity_raw(&raw, &source);
    Ok((new_access, auth_method))
}

async fn antigravity_post(
    client: &reqwest::Client,
    token: &str,
    auth_method: &str,
    method: &str,
    body: String,
) -> Result<(u16, String), String> {
    let url = format!("{AGY_API_BASE}/v1internal:{method}");
    let res = client
        .post(url)
        .header("Authorization", format!("Bearer {token}"))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("User-Agent", antigravity_user_agent(auth_method))
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Antigravity 接口请求失败：{e}"))?;
    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    Ok((status, text))
}

static AGY_PROJECT_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<String>>> =
    std::sync::OnceLock::new();

fn cached_antigravity_project() -> Option<String> {
    AGY_PROJECT_CACHE
        .get()
        .and_then(|m| m.lock().ok().and_then(|g| g.clone()))
}

fn cache_antigravity_project(project: &str) {
    if let Ok(mut guard) = AGY_PROJECT_CACHE.get_or_init(|| std::sync::Mutex::new(None)).lock() {
        *guard = Some(project.to_string());
    }
}

async fn antigravity_project(
    client: &reqwest::Client,
    token: &str,
    auth_method: &str,
    force: bool,
) -> Result<String, String> {
    if !force {
        if let Some(p) = cached_antigravity_project() {
            return Ok(p);
        }
    }
    let (status, text) = antigravity_post(
        client,
        token,
        auth_method,
        "loadCodeAssist",
        r#"{"metadata":{"ideType":"ANTIGRAVITY"}}"#.to_string(),
    )
    .await?;
    if status == 401 {
        return Err("Antigravity 登录已过期，请在 Antigravity 中重新登录后刷新。".into());
    }
    if !(200..300).contains(&status) {
        return Err(format!("Antigravity 项目查询失败（HTTP {status}）。"));
    }
    let v: Value = serde_json::from_str(&text)
        .map_err(|_| "Antigravity 项目响应不是有效 JSON".to_string())?;
    let project = v
        .get("cloudaicompanionProject")
        .and_then(|p| {
            p.as_str()
                .or_else(|| p.get("id").and_then(Value::as_str))
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Antigravity 未返回云项目，请先打开 Antigravity 完成初始化后刷新。".to_string())?;
    cache_antigravity_project(project);
    Ok(project.to_string())
}

async fn probe_antigravity(client: &reqwest::Client) -> Result<QuotaAccount, String> {
    let (mut token, mut auth_method) = antigravity_access_token(client, false).await?;
    let mut project = antigravity_project(client, &token, &auth_method, false).await?;
    let mut refreshed = false;
    let mut reloaded = false;
    loop {
        let body = serde_json::json!({ "project": project }).to_string();
        let (status, text) = antigravity_post(
            client,
            &token,
            &auth_method,
            "retrieveUserQuotaSummary",
            body,
        )
        .await?;
        if (200..300).contains(&status) {
            let v: Value = serde_json::from_str(&text)
                .map_err(|_| "Antigravity 额度响应不是有效 JSON".to_string())?;
            return parse_antigravity_summary(&v, now_epoch())
                .ok_or_else(|| "Antigravity 没有返回可用额度".to_string());
        }
        if status == 401 && !refreshed {
            refreshed = true;
            let (new_token, new_method) = antigravity_access_token(client, true).await?;
            token = new_token;
            auth_method = new_method;
            continue;
        }
        if (status == 400 || status == 403) && !reloaded {
            reloaded = true;
            project = antigravity_project(client, &token, &auth_method, true).await?;
            continue;
        }
        if status == 401 {
            return Err("Antigravity 登录已过期，请在 Antigravity 中重新登录后刷新。".into());
        }
        return Err(format!("Antigravity 额度接口返回 HTTP {status}。"));
    }
}

fn parse_antigravity_summary(v: &Value, now: i64) -> Option<QuotaAccount> {
    let mut windows = Vec::new();
    let groups = v.get("groups").and_then(Value::as_array)?;
    for group in groups {
        let raw_group = group
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if raw_group.is_empty() {
            continue;
        }
        let group_label = match raw_group {
            "Gemini Models" => "Gemini 模型".to_string(),
            "Claude and GPT models" => "Claude 与 GPT 模型".to_string(),
            other => other.to_string(),
        };
        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for bucket in buckets {
            if bucket.get("disabled").and_then(Value::as_bool).unwrap_or(false) {
                continue;
            }
            let raw_window = bucket.get("window").and_then(Value::as_str).unwrap_or("");
            let lower = raw_window.to_ascii_lowercase();
            let (period, span) = match lower.as_str() {
                "5h" => ("5 小时".to_string(), Some(5 * 3600)),
                "weekly" => ("每周".to_string(), Some(7 * 86400)),
                _ => {
                    let label = bucket
                        .get("displayName")
                        .and_then(Value::as_str)
                        .or_else(|| bucket.get("window").and_then(Value::as_str))
                        .or_else(|| bucket.get("bucketId").and_then(Value::as_str))
                        .unwrap_or("");
                    if label.is_empty() {
                        continue;
                    }
                    (label.trim_end_matches(" Limit Remaining").to_string(), None)
                }
            };
            let used = bucket
                .get("remainingFraction")
                .and_then(Value::as_f64)
                .map(|fraction| (1.0 - fraction) * 100.0)
                .unwrap_or(100.0);
            let resets = bucket
                .get("resetTime")
                .and_then(Value::as_str)
                .and_then(parse_rfc3339);
            if let Some(end) = resets {
                if end <= now {
                    continue;
                }
            }
            windows.push(make_window(
                format!("{group_label} · {period}"),
                used,
                resets,
                span,
            ));
        }
    }
    if windows.is_empty() {
        return None;
    }
    Some(QuotaAccount {
        provider: "gemini".into(),
        name: "Antigravity".into(),
        kind: "subscription".into(),
        windows,
        read_at: now_iso(),
        ..Default::default()
    })
}

// ---------------------------------------------------------------------------
// Claude Code — `claude -p /usage` answers its own allowance panel
// ---------------------------------------------------------------------------

async fn probe_claude() -> Option<QuotaAccount> {
    let text = tokio::task::spawn_blocking(|| run_cli(&["claude", "-p", "/usage"], CLI_TIMEOUT))
        .await
        .ok()?
        .ok()?;
    parse_claude_usage(&text, now_epoch())
}

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                while let Some(&next) = chars.peek() {
                    chars.next();
                    if next.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

fn parse_claude_usage(text: &str, now: i64) -> Option<QuotaAccount> {
    let clean = strip_ansi(text);
    let mut windows = Vec::new();
    for raw in clean.lines() {
        let line = raw.trim();
        let Some(rest) = line.strip_prefix("Current ") else { continue };
        let Some((kind, used_part)) = rest.split_once(':') else { continue };
        let Some((pct_text, reset_part)) = used_part.split_once('%') else { continue };
        let used = pct_text.trim().parse::<f64>().ok()?;
        if !reset_part.trim_start().starts_with("used") {
            continue;
        }
        let lower = kind.to_ascii_lowercase();
        let (name, span) = if lower.starts_with("session") {
            ("5 hours".to_string(), 5 * 3600)
        } else if lower.starts_with("week") {
            let scope = kind
                .split_once('(')
                .and_then(|(_, tail)| tail.strip_suffix(')'))
                .map(str::trim)
                .unwrap_or("");
            if scope.is_empty() || scope.eq_ignore_ascii_case("all models") {
                ("7 days".to_string(), 7 * 86400)
            } else {
                (format!("7 days · {}", scope.trim_end_matches(" only")), 7 * 86400)
            }
        } else {
            continue;
        };
        let resets = reset_part
            .split_once("resets ")
            .and_then(|(_, tail)| tail.split('(').next())
            .map(str::trim)
            .and_then(parse_rfc3339);
        // A reset string without a year is left unset rather than guessed.
        if let Some(end) = resets {
            if end + 120 < now {
                continue;
            }
        }
        windows.push(make_window(name, used, resets, Some(span)));
    }
    if windows.is_empty() {
        return None;
    }
    let email = home_dir()
        .and_then(|h| fs::read_to_string(h.join(".claude.json")).ok())
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| {
            v.get("oauthAccount")
                .and_then(|a| a.get("emailAddress"))
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    Some(QuotaAccount {
        provider: "claude".into(),
        name: "Claude Code".into(),
        kind: "subscription".into(),
        user: email,
        windows,
        read_at: now_iso(),
        ..Default::default()
    })
}

// ---------------------------------------------------------------------------
// ZCode — reads/decrypts ~/.zcode/v2/credentials.json and asks Z.ai / BigModel
// quota/limit for the active coding-plan key.
// ---------------------------------------------------------------------------

fn aes_gcm_open(key: &[u8; 32], nonce: &[u8], ciphertext_and_tag: &[u8]) -> Result<Vec<u8>, String> {
    if nonce.len() != 12 {
        return Err("不支持的加密 nonce 长度".into());
    }
    let unbound = UnboundKey::new(&AES_256_GCM, key).map_err(|_| "AES 初始化失败".to_string())?;
    let less_safe = LessSafeKey::new(unbound);
    let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| "nonce 无效".to_string())?;
    let mut buf = ciphertext_and_tag.to_vec();
    let plain = less_safe
        .open_in_place(nonce, Aad::empty(), &mut buf)
        .map_err(|_| "解密失败".to_string())?;
    Ok(plain.to_vec())
}

fn b64url_decode(s: &str) -> Result<Vec<u8>, String> {
    let mut v = s.trim_end_matches('=').replace('-', "+").replace('_', "/");
    while v.len() % 4 != 0 {
        v.push('=');
    }
    base64::engine::general_purpose::STANDARD
        .decode(v)
        .map_err(|_| "base64 解码失败".to_string())
}

fn zcode_secret() -> [u8; 32] {
    let seed = std::env::var("ZCODE_CREDENTIAL_SECRET")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            let home = home_dir().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
            let user = std::env::var("USERNAME").unwrap_or_default();
            format!("zcode-credential-fallback:win32:{home}:{user}")
        });
    Sha256::digest(seed.as_bytes()).into()
}

fn zcode_decrypt(secret: &[u8; 32], raw: &str) -> Result<String, String> {
    let rest = raw.strip_prefix("enc:v1:").ok_or("凭证不是加密格式")?;
    let parts: Vec<&str> = rest.split('.').collect();
    if parts.len() != 3 {
        return Err("凭证密文格式无效".into());
    }
    let iv = b64url_decode(parts[0])?;
    let tag = b64url_decode(parts[1])?;
    let ct = b64url_decode(parts[2])?;
    let mut joined = ct;
    joined.extend_from_slice(&tag);
    let plain = aes_gcm_open(secret, &iv, &joined)?;
    String::from_utf8(plain).map_err(|_| "凭证内容不是 UTF-8".into())
}

async fn probe_zcode(client: &reqwest::Client) -> Result<QuotaAccount, String> {
    let home = home_dir().ok_or("找不到用户目录")?;
    let raw = fs::read_to_string(home.join(".zcode").join("v2").join("credentials.json"))
        .map_err(|_| "未找到 ZCode 登录信息".to_string())?;
    let store: HashMap<String, Value> =
        serde_json::from_str(&raw).map_err(|_| "ZCode credentials.json 格式无效".to_string())?;
    let secret = zcode_secret();
    let get_str = |key: &str| -> Option<String> {
        store
            .get(key)
            .and_then(Value::as_str)
            .and_then(|v| zcode_decrypt(&secret, v).ok())
    };
    let mut key = String::new();
    let mut base = "https://api.z.ai";
    for (name, val) in &store {
        if !name.contains(":coding-plan:") || !name.ends_with(":api-key") {
            continue;
        }
        let Some(enc) = val.as_str() else { continue };
        let Ok(dec) = zcode_decrypt(&secret, enc) else { continue };
        if !dec.contains('.') {
            continue;
        }
        let candidate_base = if name.contains(":bigmodel-") {
            "https://open.bigmodel.cn"
        } else {
            "https://api.z.ai"
        };
        if key.is_empty() || (candidate_base == "https://api.z.ai" && base != "https://api.z.ai") {
            key = dec;
            base = candidate_base;
        }
    }
    if key.is_empty() {
        return Err("ZCode 未找到可用的 Coding Plan API Key".to_string());
    }
    let res = client
        .get(format!("{base}/api/monitor/usage/quota/limit"))
        .header("Authorization", &key)
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .header("User-Agent", "ZCode/3.14.3")
        .header("X-ZCode-Client", "OpenSilk")
        .send()
        .await
        .map_err(|e| format!("ZCode 额度查询失败：{e}"))?;
    let status = res.status();
    let body = res.text().await.unwrap_or_default();
    let j: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(format!("ZCode 额度接口返回 HTTP {}。", status.as_u16()));
    }
    if j.get("success").and_then(Value::as_bool) == Some(false) {
        let msg = j.get("msg").and_then(Value::as_str).unwrap_or("没有可读取的套餐");
        return Err(format!("ZCode：{msg}"));
    }
    let data = j.get("data").ok_or("ZCode 返回中没有套餐数据")?;
    let plan = data.get("level").and_then(Value::as_str).map(str::to_string);
    let mut windows = Vec::new();
    if let Some(limits) = data.get("limits").and_then(Value::as_array) {
        for l in limits {
            let typ = l.get("type").and_then(Value::as_str).unwrap_or("");
            let unit = l.get("unit").and_then(Value::as_i64).unwrap_or(0);
            let number = l.get("number").and_then(Value::as_i64).unwrap_or(0);
            let used = l
                .get("percentage")
                .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                .unwrap_or(0.0);
            let resets = l.get("nextResetTime").and_then(Value::as_i64).map(|ms| ms / 1000);
            if typ.eq_ignore_ascii_case("TIME_LIMIT") {
                continue;
            }
            let (name, span) = if unit == 3 {
                let n = number.max(1);
                (format!("{n} hours"), Some(n * 3600))
            } else if unit == 6 {
                ("7 days".to_string(), Some(7 * 86400))
            } else {
                ("Allowance".to_string(), None)
            };
            windows.push(make_window(name, used, resets, span));
        }
    }
    if windows.is_empty() {
        return Err("ZCode 当前账号没有可读取的额度窗口".to_string());
    }
    let mut user = None;
    for key_name in ["oauth:zai:user_info", "oauth:bigmodel:user_info"] {
        if let Some(info_raw) = get_str(key_name) {
            if let Ok(info) = serde_json::from_str::<Value>(&info_raw) {
                let name = info.get("name").and_then(Value::as_str).unwrap_or("");
                let email = info.get("email").and_then(Value::as_str).unwrap_or("");
                if !email.is_empty() {
                    user = Some(email.to_string());
                } else if !name.is_empty() {
                    user = Some(name.to_string());
                }
            }
        }
    }
    Ok(QuotaAccount {
        provider: "zcode".into(),
        name: "ZCode".into(),
        kind: "subscription".into(),
        plan,
        user,
        windows,
        read_at: now_iso(),
        ..Default::default()
    })
}

// ---------------------------------------------------------------------------
// Doubao Work — reads the signed-in Doubao desktop cookie and asks quota/summary
// (ported from magpie-community/plugins packages/doubao-work quotaOf)
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn dpapi_unprotect(blob: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};
    let input = CRYPT_INTEGER_BLOB {
        cbData: blob.len() as u32,
        pbData: blob.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            0,
            &mut output,
        )
    };
    if ok == 0 {
        return Err("DPAPI 解密 Cookie 密钥失败".into());
    }
    let bytes = unsafe {
        if output.pbData.is_null() || output.cbData == 0 {
            Vec::new()
        } else {
            std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec()
        }
    };
    unsafe {
        LocalFree(output.pbData as *mut core::ffi::c_void);
    }
    if bytes.is_empty() {
        return Err("DPAPI 返回空密钥".into());
    }
    Ok(bytes)
}

#[cfg(not(windows))]
fn dpapi_unprotect(_blob: &[u8]) -> Result<Vec<u8>, String> {
    Err("仅支持 Windows".into())
}

fn chrome_key(user_data: &Path) -> Result<[u8; 32], String> {
    let local_state = fs::read_to_string(user_data.join("Local State"))
        .map_err(|_| "读取浏览器 Local State 失败".to_string())?;
    let v: Value = serde_json::from_str(&local_state).map_err(|_| "Local State 不是有效 JSON".to_string())?;
    let b64 = v
        .get("os_crypt")
        .and_then(|c| c.get("encrypted_key"))
        .and_then(Value::as_str)
        .ok_or("Local State 缺少加密密钥")?;
    let enc = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|_| "Cookie 密钥 base64 无效".to_string())?;
    if enc.len() < 10 || &enc[..5] != b"DPAPI" {
        return Err("Cookie 密钥不是 DPAPI 格式".into());
    }
    let key = dpapi_unprotect(&enc[5..])?;
    if key.len() != 32 {
        return Err("Cookie 密钥长度异常".into());
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&key);
    Ok(out)
}

fn decrypt_chrome_cookie(key: &[u8; 32], host_key: &str, encrypted: &[u8], plain: &str) -> Result<String, String> {
    if encrypted.is_empty() {
        return Ok(plain.to_string());
    }
    if encrypted.len() < 3 + 12 + 16 || &encrypted[..3] != b"v10" {
        return Err("不支持的 Cookie 加密格式".into());
    }
    let nonce = &encrypted[3..15];
    let payload = &encrypted[15..];
    let decrypted = aes_gcm_open(key, nonce, payload)?;
    // Chromium 130+ prefixes the plaintext with SHA-256(host_key).
    let value_bytes = if decrypted.len() >= 32 && decrypted.len() > 32 {
        &decrypted[32..]
    } else {
        &decrypted[..]
    };
    let _ = host_key;
    String::from_utf8(value_bytes.to_vec()).map_err(|_| "Cookie 明文不是 UTF-8".into())
}

fn read_doubao_sessionid() -> Result<String, String> {
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).ok_or("找不到 LOCALAPPDATA")?;
    let roots = [
        local.join("Doubao").join("User Data"),
        local.join("DoubaoWork").join("User Data"),
        local.join("magpie-doubao-work").join("profile"),
    ];
    for root in roots {
        if !root.exists() {
            continue;
        }
        let Ok(key) = chrome_key(&root) else { continue };
        let mut profiles = vec![root.join("Default")];
        if let Ok(entries) = fs::read_dir(&root) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with("Profile ") {
                    profiles.push(entry.path());
                }
            }
        }
        for profile in profiles {
            let db = profile.join("Network").join("Cookies");
            if !db.is_file() {
                continue;
            }
            let Ok(conn) = Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX) else {
                continue;
            };
            let Ok(mut stmt) = conn.prepare(
                "SELECT host_key, value, encrypted_value FROM cookies WHERE host_key LIKE '%doubao.com' AND name='sessionid' ORDER BY last_access_utc DESC LIMIT 1",
            ) else {
                continue;
            };
            let Ok(mut rows) = stmt.query([]) else { continue };
            if let Ok(Some(row)) = rows.next() {
                let host: String = row.get(0).unwrap_or_default();
                let plain: String = row.get(1).unwrap_or_default();
                let encrypted: Vec<u8> = row.get(2).unwrap_or_default();
                if let Ok(val) = decrypt_chrome_cookie(&key, &host, &encrypted, &plain) {
                    let val = val.trim().trim_start_matches("sessionid=").to_string();
                    if !val.is_empty() {
                        return Ok(val);
                    }
                }
            }
        }
    }
    Err("未找到豆包登录会话 Cookie".into())
}

fn amount_of(v: Option<&Value>) -> f64 {
    let Some(v) = v else { return 0.0 };
    let n = match v {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.replace([',', ' '], "").parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    };
    if n.is_finite() && n > 0.0 { n } else { 0.0 }
}

async fn probe_doubao(client: &reqwest::Client) -> Result<QuotaAccount, String> {
    let sessionid = tokio::task::spawn_blocking(read_doubao_sessionid)
        .await
        .map_err(|_| "读取豆包会话失败".to_string())?
        .map_err(|e| e)?;
    let res = client
        .post("https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/")
        .header("Cookie", format!("sessionid={sessionid}"))
        .header("Accept", "application/json, text/plain, */*")
        .header("Content-Type", "application/json")
        .header("agw-js-conv", "str")
        .header("Referer", "chrome://doubao-chat/")
        .header(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.7727.149 Safari/537.36",
        )
        .body("{\"product_line\":\"membership\"}")
        .send()
        .await
        .map_err(|e| format!("豆包额度查询失败：{e}"))?;
    let status = res.status();
    let body = res.text().await.unwrap_or_default();
    if !status.is_success() {
        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err("豆包登录已过期，请打开豆包客户端登录后刷新。".to_string());
        }
        return Err(format!("豆包额度接口返回 HTTP {}。", status.as_u16()));
    }
    let j: Value = serde_json::from_str(&body).map_err(|_| "豆包额度响应不是有效 JSON".to_string())?;
    if j.get("code").and_then(Value::as_i64) != Some(0) {
        let msg = j.get("msg").and_then(Value::as_str).unwrap_or("会话已失效");
        return Err(format!("豆包：{msg}"));
    }
    parse_doubao_quota(&j)
}

fn parse_doubao_quota(j: &Value) -> Result<QuotaAccount, String> {
    let data = j.get("data").and_then(Value::as_object).ok_or("豆包返回中没有额度数据")?;
    let mut sections: Vec<&String> = data
        .keys()
        .filter(|k| data.get(*k).and_then(|v| v.get("window_limit_groups")).is_some_and(Value::is_array))
        .collect();
    sections.sort_by_key(|k| if k.as_str() == "window_limit_section" { 0 } else { 1 });
    let plan = data
        .get("current_subscription")
        .and_then(|s| s.get("display"))
        .and_then(|d| d.get("short_name").or_else(|| d.get("product_name")))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut windows = Vec::new();
    for key in sections {
        let section = &data[key];
        let exhausted = section.get("usage_exhausted").and_then(Value::as_bool) == Some(true);
        let Some(groups) = section.get("window_limit_groups").and_then(Value::as_array) else {
            continue;
        };
        for g in groups {
            let group = g
                .get("feature_group_name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let Some(limits) = g.get("window_limits").and_then(Value::as_array) else {
                continue;
            };
            for w in limits {
                let pct = w
                    .get("used_percent")
                    .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
                let Some(pct) = pct else { continue };
                let start = w.get("start_time").and_then(Value::as_f64).unwrap_or(0.0) as i64;
                let end = w.get("end_time").and_then(Value::as_f64).unwrap_or(0.0) as i64;
                let span = end - start;
                let mut name = if group.is_empty() {
                    if key == "incentive_quota_section" {
                        "活动赠送额度".to_string()
                    } else if key == "window_limit_section" {
                        "订阅额度".to_string()
                    } else {
                        "额度".to_string()
                    }
                } else {
                    group.clone()
                };
                if start > 0 && span > 0 {
                    name = if span <= 6 * 3_600_000 {
                        "5 小时".to_string()
                    } else if span <= 8 * 24 * 3_600_000 {
                        "每周".to_string()
                    } else {
                        "本月".to_string()
                    };
                }
                let used = if exhausted { 100.0 } else { clamp_used(pct) };
                let mut win = QuotaWindow {
                    name,
                    used,
                    remaining: Some(clamp_used(100.0 - used)),
                    ..Default::default()
                };
                if end > 0 {
                    win.resets_at = Some(unix_to_rfc3339(end / 1000));
                    if start > 0 && span > 0 {
                        win.starts_at = Some(unix_to_rfc3339(start / 1000));
                    }
                }
                let used_amount = amount_of(w.get("used_amount"));
                let total = amount_of(w.get("total_amount"));
                if total > 0.0 {
                    win.amount = Some(used_amount);
                    win.limit = Some(total);
                    win.unit = Some("积分".to_string());
                    win.display = Some(format!("{} / {} 积分", compact_number(used_amount), compact_number(total)));
                } else if w.get("less_than_one_percent").and_then(Value::as_bool) == Some(true) && pct == 0.0 {
                    win.display = Some("不到 1%".to_string());
                }
                windows.push(win);
            }
        }
    }
    if windows.is_empty() {
        return Err("豆包当前套餐没有额度限制数据".to_string());
    }
    Ok(QuotaAccount {
        provider: "doubao".into(),
        name: "豆包".into(),
        kind: "subscription".into(),
        plan,
        windows,
        read_at: now_iso(),
        ..Default::default()
    })
}

fn compact_number(n: f64) -> String {
    if (n.fract()).abs() < 1e-9 {
        let mut s = (n as i64).to_string();
        let mut out = String::new();
        while s.len() > 3 {
            let split = s.len() - 3;
            out = format!(",{}{}", &s[split..], out);
            s.truncate(split);
        }
        format!("{s}{out}")
    } else {
        let s = format!("{n:.2}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

// ---------------------------------------------------------------------------
// ClinePass — Cline CLI OAuth / API key usage-limits + balance
// ---------------------------------------------------------------------------

const CLINE_HEADERS: &[(&str, &str)] = &[
    ("HTTP-Referer", "https://cline.bot"),
    ("X-Title", "Cline"),
    ("X-IS-MULTIROOT", "false"),
    ("X-CLIENT-TYPE", "cline-desktop"),
    ("X-CLIENT-VERSION", "0.0.51"),
    ("X-PLATFORM", "Cline Desktop"),
    ("X-PLATFORM-VERSION", "0.0.51"),
    ("X-CORE-VERSION", "0.2.2"),
];

fn cline_token() -> Option<String> {
    let home = home_dir()?;
    let raw = fs::read_to_string(home.join(".cline").join("data").join("settings").join("providers.json")).ok()?;
    let j: Value = serde_json::from_str(&raw).ok()?;
    let cline = j.get("providers")?.get("cline")?;
    let auth = cline.get("settings")?.get("auth")?;
    auth.get("accessToken")
        .or_else(|| auth.get("token"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|s| !s.is_empty())
}

async fn cline_get(client: &reqwest::Client, token: &str, path: &str) -> Result<Value, String> {
    let mut req = client
        .get(format!("https://api.cline.bot/api/v1{path}"))
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/json")
        .header("User-Agent", "Cline/0.0.51");
    for (k, v) in CLINE_HEADERS {
        req = req.header(*k, *v);
    }
    let res = req.send().await.map_err(|e| format!("Cline 查询失败：{e}"))?;
    let status = res.status();
    let body = res.text().await.unwrap_or_default();
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err("Cline 登录已过期".to_string());
    }
    if !status.is_success() {
        return Err(format!("Cline 返回 HTTP {}", status.as_u16()));
    }
    let j: Value = serde_json::from_str(&body).map_err(|_| "Cline 响应不是有效 JSON".to_string())?;
    if j.get("success").and_then(Value::as_bool) == Some(false) {
        let msg = j.get("error").and_then(Value::as_str).unwrap_or("Cline 拒绝了请求");
        return Err(msg.to_string());
    }
    Ok(j.get("data").cloned().unwrap_or(j))
}

async fn probe_clinepass(client: &reqwest::Client) -> Result<QuotaAccount, String> {
    let token = cline_token().ok_or("未找到 Cline 登录信息")?;
    let mut windows = Vec::new();
    let mut lim_err: Option<String> = None;
    match cline_get(client, &token, "/users/me/plan/usage-limits").await {
        Ok(data) => {
            let limits = data
                .get("limits")
                .or_else(|| data.get("usageLimits"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for l in limits {
                let typ = l.get("type").and_then(Value::as_str).unwrap_or("");
                let (name, span) = match typ {
                    "five_hour" => ("5 hours", 5 * 3600),
                    "weekly" => ("Weekly", 7 * 86400),
                    "monthly" => ("Month", 30 * 86400),
                    _ => continue,
                };
                let used = l.get("percentUsed").and_then(Value::as_f64).unwrap_or(0.0);
                let resets = l.get("resetsAt").and_then(Value::as_str).and_then(parse_rfc3339);
                windows.push(make_window(name, used, resets, Some(span)));
            }
        }
        Err(e) => lim_err = Some(e),
    }
    let mut balance = None;
    let mut balance_err = None;
    match cline_get(client, &token, "/users/me").await {
        Ok(me) => {
            let id = me
                .get("clineUserId")
                .or_else(|| me.get("subject"))
                .or_else(|| me.get("id"))
                .and_then(Value::as_str)
                .map(str::to_string);
            if let Some(id) = id {
                match cline_get(client, &token, &format!("/users/{id}/balance")).await {
                    Ok(b) => {
                        let raw = b.get("balance").and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
                        if let Some(n) = raw {
                            balance = Some(cline_usd(n / 1_000_000.0));
                        }
                    }
                    Err(e) => balance_err = Some(e),
                }
            }
        }
        Err(e) => balance_err = Some(e),
    }
    if windows.is_empty() && balance.is_none() {
        return Err(lim_err.or(balance_err).unwrap_or_else(|| "Cline 没有返回可用额度".to_string()));
    }
    let _ = lim_err;
    let kind = if windows.is_empty() { "balance" } else { "subscription" };
    Ok(QuotaAccount {
        provider: "clinepass".into(),
        name: "ClinePass".into(),
        kind: kind.into(),
        balance,
        windows,
        read_at: now_iso(),
        ..Default::default()
    })
}

fn cline_usd(n: f64) -> String {
    if n == 0.0 || n >= 0.01 {
        format!("${n:.2}")
    } else {
        let s = format!("{n:.4}");
        format!("${}", s.trim_end_matches('0'))
    }
}

// Matches Magpie's allowance behavior: cached readings are served immediately
// and only refreshed in the background when stale, at most once per TTL, while
// Antigravity itself is never polled more than every ten minutes automatically.
// The modal opening only reads this cache; the explicit refresh button is the
// only path that forces an immediate provider request.
const QUOTA_CACHE_TTL: Duration = Duration::from_secs(10 * 60);
const QUOTA_WAIT_LIMIT: Duration = Duration::from_secs(25);

#[derive(Default)]
struct QuotaCacheState {
    at: Option<Instant>,
    payload: Option<Value>,
    pending: bool,
}

#[derive(Debug)]
enum CacheAction {
    Return(Value),
    WaitThenReturn,
    RunSync,
    RunBackground(Value),
}

static QUOTA_CACHE: std::sync::OnceLock<std::sync::Mutex<QuotaCacheState>> =
    std::sync::OnceLock::new();

fn quota_cache() -> &'static std::sync::Mutex<QuotaCacheState> {
    QUOTA_CACHE.get_or_init(|| std::sync::Mutex::new(QuotaCacheState::default()))
}

fn lock_quota_cache() -> std::sync::MutexGuard<'static, QuotaCacheState> {
    quota_cache().lock().unwrap_or_else(|e| e.into_inner())
}

fn mark_refreshing(mut payload: Value) -> Value {
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("refreshing".into(), Value::Bool(true));
    }
    payload
}

fn plan_cache_access(state: &mut QuotaCacheState, refresh: bool) -> CacheAction {
    if refresh {
        if state.pending {
            CacheAction::WaitThenReturn
        } else {
            state.pending = true;
            CacheAction::RunSync
        }
    } else if let Some(payload) = state.payload.clone() {
        let stale = state
            .at
            .map(|at| at.elapsed() >= QUOTA_CACHE_TTL)
            .unwrap_or(true);
        if stale && !state.pending {
            state.pending = true;
            CacheAction::RunBackground(mark_refreshing(payload))
        } else if state.pending {
            CacheAction::Return(mark_refreshing(payload))
        } else {
            CacheAction::Return(payload)
        }
    } else if state.pending {
        CacheAction::WaitThenReturn
    } else {
        state.pending = true;
        CacheAction::RunSync
    }
}

struct PendingGuard;

impl Drop for PendingGuard {
    fn drop(&mut self) {
        lock_quota_cache().pending = false;
    }
}

async fn collect_usage_quotas() -> Result<Value, String> {
    let client = http_client()?;
    let (codex, zcode, doubao, cline, claude, agy) = tokio::join!(
        probe_codex(&client),
        probe_zcode(&client),
        probe_doubao(&client),
        probe_clinepass(&client),
        probe_claude(),
        probe_antigravity(&client),
    );
    let mut data = Vec::new();
    let mut errors = Vec::new();
    if let Ok(q) = codex { data.push(q); } else if let Err(e) = codex { errors.push(format!("codex: {e}")); }
    if let Ok(q) = zcode { data.push(q); } else if let Err(e) = zcode { errors.push(format!("zcode: {e}")); }
    if let Ok(q) = doubao { data.push(q); } else if let Err(e) = doubao { errors.push(format!("doubao: {e}")); }
    if let Ok(q) = cline { data.push(q); } else if let Err(e) = cline { errors.push(format!("clinepass: {e}")); }
    if let Some(q) = claude { data.push(q); }
    if let Ok(q) = agy { data.push(q); } else if let Err(e) = agy { errors.push(format!("gemini: {e}")); }
    Ok(serde_json::json!({ "ok": true, "data": data, "errors": errors }))
}

fn spawn_background_refresh() {
    tokio::spawn(async move {
        let guard = PendingGuard;
        match collect_usage_quotas().await {
            Ok(payload) => {
                let mut state = lock_quota_cache();
                state.payload = Some(payload);
                state.at = Some(Instant::now());
            }
            Err(_) => {
                let mut state = lock_quota_cache();
                state.at = Some(Instant::now());
            }
        }
        drop(guard);
    });
}

async fn wait_for_quota_cache() -> Result<Value, String> {
    let deadline = Instant::now() + QUOTA_WAIT_LIMIT;
    loop {
        let outcome = {
            let state = lock_quota_cache();
            if state.pending {
                None
            } else {
                Some(state.payload.clone())
            }
        };
        if let Some(payload) = outcome {
            return payload.ok_or_else(|| "额度读取失败，请稍后重试。".to_string());
        }
        if Instant::now() >= deadline {
            return Err("额度读取仍在进行，请稍后重试。".to_string());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Reads the user's signed-in subscription balances directly from local provider
/// credentials and their public usage endpoints.
///
/// Opening the usage panel (`refresh = false`) never waits for providers once a
/// reading exists: a fresh cache is returned as-is, and a stale cache is returned
/// immediately while a single background refresh runs. Only the explicit refresh
/// button (`refresh = true`) forces a synchronous read; concurrent asks share the
/// in-flight read instead of firing duplicate provider requests.
pub async fn fetch_usage_quotas(refresh: bool) -> Result<Value, String> {
    let action = plan_cache_access(&mut lock_quota_cache(), refresh);
    match action {
        CacheAction::Return(payload) => Ok(payload),
        CacheAction::WaitThenReturn => wait_for_quota_cache().await,
        CacheAction::RunBackground(stale) => {
            spawn_background_refresh();
            Ok(stale)
        }
        CacheAction::RunSync => {
            let guard = PendingGuard;
            let payload = collect_usage_quotas().await?;
            {
                let mut state = lock_quota_cache();
                state.payload = Some(payload.clone());
                state.at = Some(Instant::now());
            }
            drop(guard);
            Ok(payload)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_and_parses_rfc3339() {
        assert_eq!(unix_to_rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(unix_to_rfc3339(1_766_389_120), "2025-12-22T07:38:40Z");
        assert_eq!(parse_rfc3339("2025-12-22T07:38:40Z"), Some(1_766_389_120));
        assert_eq!(parse_rfc3339("2025-12-22T15:38:40+08:00"), Some(1_766_389_120));
        assert_eq!(
            parse_rfc3339("2026-12-22T11:29:36.046897+08:00"),
            parse_rfc3339("2026-12-22T03:29:36Z")
        );
    }

    #[test]
    fn parses_antigravity_summary_as_used() {
        let j = serde_json::json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.45, "resetTime": "2026-12-23T03:22:16Z"},
                        {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 1, "resetTime": "2026-12-22T07:29:41Z"}
                    ]
                },
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        {"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 1}
                    ]
                }
            ]
        });
        let q = parse_antigravity_summary(&j, 1_766_389_120).unwrap();
        assert_eq!(q.provider, "gemini");
        assert_eq!(q.windows.len(), 3);
        assert_eq!(q.windows[0].name, "Gemini 模型 · 每周");
        assert!((q.windows[0].used - 55.0).abs() < 1e-6);
        assert!(q.windows[0].resets_at.is_some());
        assert_eq!(q.windows[1].name, "Gemini 模型 · 5 小时");
        assert_eq!(q.windows[1].used, 0.0);
        assert_eq!(q.windows[2].name, "Claude 与 GPT 模型 · 每周");
    }

    #[test]
    fn cache_serve_policy_avoids_requests_on_modal_open() {
        let payload = serde_json::json!({"ok": true, "data": []});
        let mut fresh = QuotaCacheState {
            at: Some(Instant::now()),
            payload: Some(payload.clone()),
            pending: false,
        };
        match plan_cache_access(&mut fresh, false) {
            CacheAction::Return(v) => {
                assert!(v.get("refreshing").is_none());
                assert!(!fresh.pending);
            }
            other => panic!("unexpected fresh action: {other:?}"),
        }

        let mut stale = QuotaCacheState {
            at: Some(Instant::now() - QUOTA_CACHE_TTL - Duration::from_secs(1)),
            payload: Some(payload),
            pending: false,
        };
        match plan_cache_access(&mut stale, false) {
            CacheAction::RunBackground(v) => {
                assert_eq!(v["refreshing"], true);
                assert!(stale.pending);
            }
            other => panic!("unexpected stale action: {other:?}"),
        }
        // Opening the modal again while the background refresh is in flight
        // returns the kept reading and must not start another request.
        match plan_cache_access(&mut stale, false) {
            CacheAction::Return(v) => assert_eq!(v["refreshing"], true),
            other => panic!("unexpected pending action: {other:?}"),
        }
        assert!(matches!(
            plan_cache_access(&mut stale, true),
            CacheAction::WaitThenReturn
        ));
        let mut fresh_manual = QuotaCacheState {
            at: Some(Instant::now()),
            payload: Some(serde_json::json!({"ok": true, "data": []})),
            pending: false,
        };
        assert!(matches!(
            plan_cache_access(&mut fresh_manual, true),
            CacheAction::RunSync
        ));
    }

    #[test]
    fn parses_claude_usage_lines() {
        let text = "Current session: 13% used · resets Oct 1 at 3:30pm (Asia/Shanghai)\nCurrent week (all models): 4% used\n";
        let q = parse_claude_usage(text, 1_766_389_120).unwrap();
        assert_eq!(q.provider, "claude");
        assert_eq!(q.windows.len(), 2);
        assert_eq!(q.windows[0].name, "5 hours");
        assert_eq!(q.windows[0].used, 13.0);
        assert_eq!(q.windows[1].name, "7 days");
    }

    #[test]
    fn parses_doubao_incentive_and_plan_windows() {
        let j = serde_json::json!({
            "code": 0,
            "data": {
                "current_subscription": {"display": {"short_name": "免费体验（赠送）"}},
                "window_limit_section": {
                    "window_limit_groups": [{"feature_group_name": "", "window_limits": [
                        {"used_percent": 1, "start_time": 1766960760000i64, "end_time": 1769560000000i64, "used_amount": "85", "total_amount": "7,200"}
                    ]}]
                },
                "incentive_quota_section": {
                    "window_limit_groups": [{"feature_group_name": "活动赠送额度", "window_limits": [
                        {"used_percent": 72, "start_time": 0, "end_time": 0}
                    ]}]
                }
            }
        });
        let q = parse_doubao_quota(&j).unwrap();
        assert_eq!(q.provider, "doubao");
        assert_eq!(q.plan.as_deref(), Some("免费体验（赠送）"));
        assert_eq!(q.windows.len(), 2);
        assert_eq!(q.windows[0].used, 1.0);
        assert_eq!(q.windows[0].unit.as_deref(), Some("积分"));
        assert_eq!(q.windows[1].name, "活动赠送额度");
        assert_eq!(q.windows[1].used, 72.0);
    }

    #[test]
    fn compact_number_keeps_thousands() {
        assert_eq!(compact_number(7200.0), "7,200");
        assert_eq!(compact_number(85.0), "85");
        assert_eq!(compact_number(12.5), "12.5");
    }
}