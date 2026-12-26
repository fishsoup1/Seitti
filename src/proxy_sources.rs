//! Proxy parsing, dynamic extraction APIs, and TCP/HTTP health probing (`docs/PRD.md` §5.5).

use crate::{
    Result,
    adapters::{ProxyOutcome, ProxyProtocol},
    live_runner::sanitize_log_text,
    secret_vault::get_secret,
    storage::{now_str, open_db},
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream, ToSocketAddrs},
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use url::Url;
use uuid::Uuid;

pub const DYNAMIC_SOURCES_KEY: &str = "proxy_dynamic_sources";
const FREE_PROXY_BLOCKLIST: &[&str] = &[
    "free-proxy-list.net",
    "sslproxies.org",
    "us-proxy.org",
    "proxyscrape.com/v2/?request=getproxies",
    "geonode.com/api/proxy-list",
    "openproxy.space",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicProxySource {
    pub id: String,
    pub name: String,
    pub api_url: String,
    #[serde(default = "default_text_fmt")]
    pub format: String,
    #[serde(default)]
    pub json_path: String,
    #[serde(default)]
    pub host_field: String,
    #[serde(default)]
    pub port_field: String,
    #[serde(default)]
    pub protocol_field: String,
    #[serde(default)]
    pub user_field: String,
    #[serde(default)]
    pub pass_field: String,
    #[serde(default = "default_http_proto")]
    pub default_protocol: String,
    #[serde(default)]
    pub region: String,
    #[serde(default = "default_ttl_sec")]
    pub ttl_sec: u64,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub last_refresh_at_ms: u64,
    #[serde(default)]
    pub last_count: usize,
    #[serde(default)]
    pub last_error: String,
}

fn default_text_fmt() -> String { "text".into() }
fn default_http_proto() -> String { "http".into() }
fn default_ttl_sec() -> u64 { 300 }
fn default_true() -> bool { true }

#[derive(Debug, Clone)]
pub struct ParsedProxyLine {
    pub protocol: ProxyProtocol,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
    pub region: String,
}

pub fn protocol_to_str(p: ProxyProtocol) -> &'static str {
    match p {
        ProxyProtocol::Http => "http",
        ProxyProtocol::Https => "https",
        ProxyProtocol::Socks5 => "socks5",
    }
}

pub fn parse_protocol(raw: &str) -> Result<ProxyProtocol> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "http" | "" => Ok(ProxyProtocol::Http),
        "https" => Ok(ProxyProtocol::Https),
        "socks5" | "socks5h" => Ok(ProxyProtocol::Socks5),
        other => Err(format!("不支持的代理协议：{other}（仅支持 http / https / socks5）")),
    }
}

pub fn parse_proxy_line(
    raw: &str,
    default_protocol: ProxyProtocol,
    default_region: &str,
) -> Result<ParsedProxyLine> {
    let line = raw.trim();
    if line.is_empty() || line.starts_with('#') {
        return Err("空行或注释".into());
    }
    if line.contains("://") {
        let u = Url::parse(line).map_err(|e| format!("代理 URL 格式错误：{e}"))?;
        let proto = parse_protocol(u.scheme())?;
        let host = u
            .host_str()
            .filter(|h| !h.trim().is_empty())
            .ok_or_else(|| "缺少代理主机名".to_string())?
            .to_owned();
        let port = u.port().ok_or_else(|| "缺少代理端口".to_string())?;
        let username = if u.username().is_empty() { None } else { Some(u.username().to_owned()) };
        let password = u.password().map(str::to_owned);
        return Ok(ParsedProxyLine {
            protocol: proto,
            host,
            port,
            username,
            password,
            region: default_region.trim().to_owned(),
        });
    }
    if let Some((auth, addr)) = line.rsplit_once('@') {
        let (host, port_str) = addr.rsplit_once(':').ok_or_else(|| "缺少代理端口".to_string())?;
        let port: u16 = port_str.trim().parse().map_err(|_| "代理端口无效".to_string())?;
        if host.trim().is_empty() || port == 0 {
            return Err("代理主机或端口无效".into());
        }
        let (user, pass) = match auth.split_once(':') {
            Some((u, p)) => (Some(u.to_owned()), Some(p.to_owned())),
            None => (Some(auth.to_owned()), None),
        };
        return Ok(ParsedProxyLine {
            protocol: default_protocol,
            host: host.trim().to_owned(),
            port,
            username: user,
            password: pass,
            region: default_region.trim().to_owned(),
        });
    }
    let parts: Vec<&str> = line.split(':').collect();
    if parts.len() == 2 || parts.len() == 4 {
        let host = parts[0].trim();
        let port: u16 = parts[1].trim().parse().map_err(|_| "代理端口无效".to_string())?;
        if host.is_empty() || port == 0 {
            return Err("代理主机或端口无效".into());
        }
        let (username, password) = if parts.len() == 4 {
            (Some(parts[2].trim().to_owned()), Some(parts[3].trim().to_owned()))
        } else {
            (None, None)
        };
        return Ok(ParsedProxyLine {
            protocol: default_protocol,
            host: host.to_owned(),
            port,
            username,
            password,
            region: default_region.trim().to_owned(),
        });
    }
    Err("无法解析代理格式（支持 scheme://[user:pass@]host:port 或 host:port[:user:pass]）".into())
}

pub fn load_proxy_auth(secret_ref: &str) -> Result<(Option<String>, Option<String>)> {
    if secret_ref.trim().is_empty() {
        return Ok((None, None));
    }
    let Some(raw) = get_secret(secret_ref)? else {
        return Ok((None, None));
    };
    if let Ok(v) = serde_json::from_str::<Value>(&raw) {
        let u = v.get("username").and_then(Value::as_str).map(str::to_owned);
        let p = v.get("password").and_then(Value::as_str).map(str::to_owned);
        return Ok((u, p));
    }
    Ok((None, None))
}

pub fn probe_endpoint_outcome(
    proto_str: &str,
    host: &str,
    port: i64,
    secret_ref: &str,
    timeout_ms: u64,
    probe_url: Option<&str>,
) -> ProxyOutcome {
    let timeout = Duration::from_millis(timeout_ms.clamp(300, 15_000));
    let start = Instant::now();
    let addr_str = format!("{host}:{port}");
    let resolved: Option<SocketAddr> = addr_str.to_socket_addrs().ok().and_then(|mut it| it.next());
    let Some(sock) = resolved else {
        return ProxyOutcome {
            ok: false,
            status_code: None,
            latency_ms: start.elapsed().as_millis() as u32,
            reason: Some("无法解析代理地址".into()),
        };
    };
    let mut stream = match TcpStream::connect_timeout(&sock, timeout) {
        Ok(s) => s,
        Err(e) => {
            return ProxyOutcome {
                ok: false,
                status_code: None,
                latency_ms: start.elapsed().as_millis() as u32,
                reason: Some(sanitize_log_text(&format!("代理连接失败：{e}"))),
            };
        }
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    if proto_str == "http"
        && let Some(target) = probe_url.filter(|s| s.starts_with("http://"))
    {
        let (u, p) = load_proxy_auth(secret_ref).unwrap_or((None, None));
        let auth_hdr = match (u, p) {
            (Some(usr), Some(pwd)) if !usr.is_empty() => {
                format!("Proxy-Authorization: Basic {}\r\n", simple_base64(format!("{usr}:{pwd}").as_bytes()))
            }
            _ => String::new(),
        };
        let host_hdr = Url::parse(target)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned))
            .unwrap_or_else(|| "localhost".into());
        let req = format!("GET {target} HTTP/1.1\r\nHost: {host_hdr}\r\n{auth_hdr}Connection: close\r\n\r\n");
        let _ = stream.write_all(req.as_bytes());
        let mut buf = [0u8; 256];
        let n = stream.read(&mut buf).unwrap_or(0);
        let head = String::from_utf8_lossy(&buf[..n]);
        let code = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|c| c.parse::<u16>().ok());
        let ok = code.is_some_and(|c| (200..400).contains(&c));
        return ProxyOutcome {
            ok,
            status_code: code,
            latency_ms: start.elapsed().as_millis() as u32,
            reason: if ok { None } else { Some(format!("代理 HTTP 测活返回状态码 {:?}", code)) },
        };
    }
    ProxyOutcome {
        ok: true,
        status_code: Some(200),
        latency_ms: start.elapsed().as_millis() as u32,
        reason: None,
    }
}

pub fn list_dynamic_sources_with_conn(conn: &rusqlite::Connection) -> Result<Vec<DynamicProxySource>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key=?1",
            params![DYNAMIC_SOURCES_KEY],
            |r| r.get(0),
        )
        .ok();
    Ok(raw.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default())
}

pub fn list_dynamic_sources_db(db_path: &Path) -> Result<Vec<DynamicProxySource>> {
    let conn = open_db(db_path)?;
    list_dynamic_sources_with_conn(&conn)
}

pub fn save_dynamic_sources_db(db_path: &Path, sources: &[DynamicProxySource]) -> Result<()> {
    let conn = open_db(db_path)?;
    let text = serde_json::to_string(sources).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
        params![DYNAMIC_SOURCES_KEY, text, now_str()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn validate_and_upsert_dynamic_source(db_path: &Path, mut src: DynamicProxySource) -> Result<Value> {
    let u = Url::parse(src.api_url.trim()).map_err(|e| format!("动态代理提取 URL 无效：{e}"))?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err("动态代理提取 API 仅支持 http / https 协议".into());
    }
    let lower = src.api_url.to_ascii_lowercase();
    if FREE_PROXY_BLOCKLIST.iter().any(|bad| lower.contains(bad)) {
        return Err("安全策略禁止将免费公开代理源配置为默认动态提取源，请使用自购/自建代理 API。".into());
    }
    if src.id.trim().is_empty() {
        src.id = format!("dsrc_{}", &Uuid::new_v4().simple().to_string()[..10]);
    }
    if src.name.trim().is_empty() {
        src.name = format!("动态源 {}", u.host_str().unwrap_or("api"));
    }
    src.ttl_sec = src.ttl_sec.clamp(15, 86_400);
    let mut all = list_dynamic_sources_db(db_path)?;
    if let Some(pos) = all.iter().position(|s| s.id == src.id) {
        all[pos] = src.clone();
    } else {
        all.push(src.clone());
    }
    save_dynamic_sources_db(db_path, &all)?;
    Ok(json!({ "ok": true, "source": src, "sources": all }))
}

pub fn parse_dynamic_response(src: &DynamicProxySource, body: &str) -> Result<Vec<ParsedProxyLine>> {
    let default_proto = parse_protocol(&src.default_protocol).unwrap_or(ProxyProtocol::Http);
    let mut out = Vec::new();
    if src.format.eq_ignore_ascii_case("json") {
        let doc: Value = serde_json::from_str(body)
            .map_err(|e| format!("动态代理 API 返回 JSON 解析失败：{e}"))?;
        let list_val = extract_json_path(&doc, &src.json_path);
        let items = list_val
            .and_then(Value::as_array)
            .ok_or_else(|| format!("动态代理 JSON 路径 `{}` 未返回数组", src.json_path))?;
        for item in items {
            if let Some(s) = item.as_str() {
                if let Ok(p) = parse_proxy_line(s, default_proto, &src.region) {
                    out.push(p);
                }
            } else if let Some(obj) = item.as_object() {
                let hf = if src.host_field.is_empty() { "ip" } else { &src.host_field };
                let pf = if src.port_field.is_empty() { "port" } else { &src.port_field };
                let host = obj.get(hf).or_else(|| obj.get("host")).and_then(Value::as_str).unwrap_or("").trim();
                let port = obj
                    .get(pf)
                    .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                    .unwrap_or(0) as u16;
                if host.is_empty() || port == 0 {
                    continue;
                }
                let proto = if !src.protocol_field.is_empty() {
                    obj.get(&src.protocol_field)
                        .and_then(Value::as_str)
                        .and_then(|s| parse_protocol(s).ok())
                        .unwrap_or(default_proto)
                } else {
                    default_proto
                };
                let user = obj
                    .get(if src.user_field.is_empty() { "username" } else { &src.user_field })
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let pass = obj
                    .get(if src.pass_field.is_empty() { "password" } else { &src.pass_field })
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                out.push(ParsedProxyLine {
                    protocol: proto,
                    host: host.to_owned(),
                    port,
                    username: user,
                    password: pass,
                    region: src.region.clone(),
                });
            }
        }
    } else {
        for line in body.lines() {
            if let Ok(p) = parse_proxy_line(line, default_proto, &src.region) {
                out.push(p);
            }
        }
    }
    Ok(out)
}

fn extract_json_path<'a>(val: &'a Value, path: &str) -> Option<&'a Value> {
    let trimmed = path.trim().trim_start_matches('$').trim_start_matches('.');
    if trimmed.is_empty() {
        return Some(val);
    }
    let mut cur = val;
    for seg in trimmed.split('.') {
        cur = cur.get(seg)?;
    }
    Some(cur)
}

pub fn fetch_http_body(raw_url: &str, timeout_ms: u64) -> Result<String> {
    let u = Url::parse(raw_url).map_err(|e| format!("URL 无效：{e}"))?;
    if u.scheme() == "http" {
        let host = u.host_str().ok_or_else(|| "缺少主机".to_string())?;
        let port = u.port().unwrap_or(80);
        let timeout = Duration::from_millis(timeout_ms.clamp(500, 30_000));
        let sock = format!("{host}:{port}")
            .to_socket_addrs()
            .map_err(|e| format!("无法解析动态源主机：{e}"))?
            .next()
            .ok_or_else(|| "动态源主机无可用地址".to_string())?;
        let mut stream = TcpStream::connect_timeout(&sock, timeout)
            .map_err(|e| format!("连接动态代理源失败：{e}"))?;
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(timeout));
        let path_q = match u.query() {
            Some(q) => format!("{}?{q}", u.path()),
            None => u.path().to_owned(),
        };
        let req = format!(
            "GET {path_q} HTTP/1.1\r\nHost: {host}:{port}\r\nUser-Agent: OpenSilk/1.0\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&buf);
        let (head, body) = text
            .split_once("\r\n\r\n")
            .ok_or_else(|| "动态代理源响应格式异常".to_string())?;
        let status = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|c| c.parse::<u16>().ok())
            .unwrap_or(500);
        if !(200..300).contains(&status) {
            return Err(format!("动态代理源返回 HTTP {status}"));
        }
        let is_chunked = head
            .lines()
            .any(|l| l.to_ascii_lowercase().starts_with("transfer-encoding:") && l.to_ascii_lowercase().contains("chunked"));
        return Ok(if is_chunked { decode_chunked_body(body) } else { body.to_owned() });
    }
    let py = crate::engine::interpreter()
        .or_else(crate::playwright_runner::playwright_interpreter)
        .ok_or_else(|| "访问 HTTPS 动态代理源需要本机 Python 3".to_string())?;
    let script = concat!(
        "import sys, urllib.request\n",
        "req = urllib.request.Request(sys.argv[1], headers={'User-Agent': 'OpenSilk/1.0'})\n",
        "with urllib.request.urlopen(req, timeout=float(sys.argv[2])) as r:\n",
        "    sys.stdout.write(r.read().decode('utf-8', errors='replace'))\n"
    );
    let mut cmd = Command::new(py);
    cmd.args(["-I", "-X", "utf8", "-c", script, raw_url, &format!("{}", timeout_ms as f64 / 1000.0)])
        .stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.output().map_err(|e| format!("HTTPS 提取执行失败：{e}"))?;
    if !out.status.success() {
        return Err(sanitize_log_text(&String::from_utf8_lossy(&out.stderr)));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn decode_chunked_body(raw: &str) -> String {
    let mut out = String::new();
    let mut rest = raw;
    while let Some((len_line, after)) = rest.split_once("\r\n") {
        let hex = len_line.split(';').next().unwrap_or("").trim();
        let Ok(n) = usize::from_str_radix(hex, 16) else { break };
        if n == 0 || after.len() < n {
            break;
        }
        out.push_str(&after[..n]);
        rest = after[n..].strip_prefix("\r\n").unwrap_or(&after[n..]);
    }
    out
}

fn simple_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}
