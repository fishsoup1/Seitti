//! Layer 3B — Standard Cross-Process MCP Client (`docs/PRD.md` §5.7).
//!
//! Manages `mcp_servers` in `opensilk.sqlite` (secret env values isolated in
//! `secret_vault` / Windows Credential Manager), executes real JSON-RPC 2.0
//! `initialize` + `tools/list` + `tools/call` over isolated `stdio` child
//! processes or HTTP endpoints, and strictly enforces Layer 4 Core Guardrails.

use crate::{
    Result,
    extensions::guard::{
        ToolGuardDecision, check_mcp_tool_policy, guard_mcp_command, guard_mcp_url, redact_extension_text,
    },
    secret_vault::{delete_secret, get_secret, set_secret},
    storage::{now_str, open_db, workspace_db_path},
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerRecord {
    pub id: String,
    pub name: String,
    pub transport: String, // "stdio" | "http"
    pub command: String,
    pub args: Vec<String>,
    pub url: String,
    pub env_keys: Vec<String>,
    pub has_secrets: bool,
    pub read_only_only: bool,
    pub timeout_sec: u64,
    pub enabled: bool,
    pub last_tools: Vec<Value>,
    pub last_probe_at: String,
    pub last_error: String,
    pub created_at: String,
    pub updated_at: String,
}

fn secret_ref_for(id: &str) -> String {
    format!("mcp_env_{id}")
}

fn load_secret_env(secret_ref: &str) -> HashMap<String, String> {
    if secret_ref.is_empty() {
        return HashMap::new();
    }
    get_secret(secret_ref)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<HashMap<String, String>>(&raw).ok())
        .unwrap_or_default()
}

pub fn list_mcp_servers(workspace: &Path) -> Result<Vec<McpServerRecord>> {
    let conn = open_db(&workspace_db_path(workspace))?;
    let mut stmt = conn
        .prepare(
            "SELECT id, name, transport, command, args_json, url, env_keys_json, secret_ref,
                    read_only_only, timeout_sec, enabled, last_tools_json, last_probe_at,
                    last_error, created_at, updated_at
             FROM mcp_servers ORDER BY updated_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            let args_raw: String = r.get(4)?;
            let keys_raw: String = r.get(6)?;
            let secret_ref: String = r.get(7)?;
            let tools_raw: String = r.get(11)?;
            Ok(McpServerRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                transport: r.get(2)?,
                command: r.get(3)?,
                args: serde_json::from_str(&args_raw).unwrap_or_default(),
                url: r.get(5)?,
                env_keys: serde_json::from_str(&keys_raw).unwrap_or_default(),
                has_secrets: !secret_ref.is_empty() && !load_secret_env(&secret_ref).is_empty(),
                read_only_only: r.get::<_, i64>(8)? != 0,
                timeout_sec: r.get::<_, i64>(9)?.clamp(2, 60) as u64,
                enabled: r.get::<_, i64>(10)? != 0,
                last_tools: serde_json::from_str(&tools_raw).unwrap_or_default(),
                last_probe_at: r.get(12)?,
                last_error: r.get(13)?,
                created_at: r.get(14)?,
                updated_at: r.get(15)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

fn get_server_row(workspace: &Path, id: &str) -> Result<(McpServerRecord, String)> {
    let conn = open_db(&workspace_db_path(workspace))?;
    conn.query_row(
        "SELECT id, name, transport, command, args_json, url, env_keys_json, secret_ref,
                read_only_only, timeout_sec, enabled, last_tools_json, last_probe_at,
                last_error, created_at, updated_at
         FROM mcp_servers WHERE id=?1",
        params![id],
        |r| {
            let args_raw: String = r.get(4)?;
            let keys_raw: String = r.get(6)?;
            let secret_ref: String = r.get(7)?;
            let tools_raw: String = r.get(11)?;
            let rec = McpServerRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                transport: r.get(2)?,
                command: r.get(3)?,
                args: serde_json::from_str(&args_raw).unwrap_or_default(),
                url: r.get(5)?,
                env_keys: serde_json::from_str(&keys_raw).unwrap_or_default(),
                has_secrets: !secret_ref.is_empty() && !load_secret_env(&secret_ref).is_empty(),
                read_only_only: r.get::<_, i64>(8)? != 0,
                timeout_sec: r.get::<_, i64>(9)?.clamp(2, 60) as u64,
                enabled: r.get::<_, i64>(10)? != 0,
                last_tools: serde_json::from_str(&tools_raw).unwrap_or_default(),
                last_probe_at: r.get(12)?,
                last_error: r.get(13)?,
                created_at: r.get(14)?,
                updated_at: r.get(15)?,
            };
            Ok((rec, secret_ref))
        },
    )
    .map_err(|_| format!("未找到 MCP Server：{id}"))
}

pub fn upsert_mcp_server(workspace: &Path, payload: &Value) -> Result<McpServerRecord> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("mcp_{}", &Uuid::new_v4().simple().to_string()[..10]));
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("MCP Server 名称不能为空")?
        .to_owned();
    let transport = payload
        .get("transport")
        .and_then(Value::as_str)
        .unwrap_or("stdio")
        .trim()
        .to_ascii_lowercase();
    if !matches!(transport.as_str(), "stdio" | "http") {
        return Err("MCP transport 仅支持 stdio 或 http".into());
    }
    let command = payload.get("command").and_then(Value::as_str).unwrap_or("").trim().to_owned();
    let args: Vec<String> = payload
        .get("args")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();
    let url = payload.get("url").and_then(Value::as_str).unwrap_or("").trim().to_owned();

    if transport == "stdio" {
        guard_mcp_command(&command, &args)?;
    } else {
        guard_mcp_url(&url)?;
    }

    let read_only_only = payload.get("readOnlyOnly").and_then(Value::as_bool).unwrap_or(true);
    let timeout_sec = payload.get("timeoutSec").and_then(Value::as_u64).unwrap_or(15).clamp(2, 60);
    let enabled = payload.get("enabled").and_then(Value::as_bool).unwrap_or(true);

    let sref = secret_ref_for(&id);
    let mut env_keys: Vec<String> = payload
        .get("envKeys")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    if let Some(env_obj) = payload.get("env").and_then(Value::as_object) {
        let mut map = HashMap::new();
        env_keys.clear();
        for (k, v) in env_obj {
            let kt = k.trim();
            if kt.is_empty() {
                continue;
            }
            if let Some(sv) = v.as_str() {
                env_keys.push(kt.to_owned());
                map.insert(kt.to_owned(), sv.to_owned());
            }
        }
        if map.is_empty() {
            let _ = delete_secret(&sref);
        } else {
            set_secret(&sref, &serde_json::to_string(&map).map_err(|e| e.to_string())?)?;
        }
    }

    let now = now_str();
    let conn = open_db(&workspace_db_path(workspace))?;
    let existing_created: Option<String> = conn
        .query_row("SELECT created_at FROM mcp_servers WHERE id=?1", params![id], |r| r.get(0))
        .ok();
    let created_at = existing_created.unwrap_or_else(|| now.clone());
    conn.execute(
        "INSERT INTO mcp_servers
         (id, name, transport, command, args_json, url, env_keys_json, secret_ref,
          read_only_only, timeout_sec, enabled, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name, transport=excluded.transport, command=excluded.command,
           args_json=excluded.args_json, url=excluded.url, env_keys_json=excluded.env_keys_json,
           secret_ref=excluded.secret_ref, read_only_only=excluded.read_only_only,
           timeout_sec=excluded.timeout_sec, enabled=excluded.enabled, updated_at=excluded.updated_at",
        params![
            id,
            name,
            transport,
            command,
            serde_json::to_string(&args).map_err(|e| e.to_string())?,
            url,
            serde_json::to_string(&env_keys).map_err(|e| e.to_string())?,
            sref,
            i64::from(read_only_only),
            timeout_sec as i64,
            i64::from(enabled),
            created_at,
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(get_server_row(workspace, &id)?.0)
}

pub fn delete_mcp_server(workspace: &Path, id: &str) -> Result<Value> {
    let conn = open_db(&workspace_db_path(workspace))?;
    let sref: Option<String> = conn
        .query_row("SELECT secret_ref FROM mcp_servers WHERE id=?1", params![id], |r| r.get(0))
        .ok();
    let changed = conn
        .execute("DELETE FROM mcp_servers WHERE id=?1", params![id])
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err(format!("未找到 MCP Server：{id}"));
    }
    if let Some(r) = sref.filter(|s| !s.is_empty()) {
        let _ = delete_secret(&r);
    }
    Ok(json!({ "ok": true, "deletedId": id }))
}

fn spawn_isolated_stdio(rec: &McpServerRecord, secrets: &HashMap<String, String>) -> Result<Child> {
    guard_mcp_command(&rec.command, &rec.args)?;
    let mut cmd = Command::new(&rec.command);
    cmd.args(&rec.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_clear();
    // Preserve minimal OS runtime env and force UTF-8 stdio for Python/Node MCP servers on Windows
    for keep in ["PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "HOME", "PATHEXT"] {
        if let Ok(v) = std::env::var(keep) {
            cmd.env(keep, v);
        }
    }
    cmd.env("PYTHONUTF8", "1").env("PYTHONIOENCODING", "utf-8");
    for (k, v) in secrets {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.spawn().map_err(|e| format!("无法启动 MCP 子进程（{}）：{e}", rec.command))
}

fn stdio_jsonrpc_session(
    rec: &McpServerRecord,
    secrets: &HashMap<String, String>,
    method: &str,
    params_val: Value,
) -> Result<Value> {
    let mut child = spawn_isolated_stdio(rec, secrets)?;
    let mut stdin = child.stdin.take().ok_or("MCP stdin 不可用")?;
    let stdout = child.stdout.take().ok_or("MCP stdout 不可用")?;

    let (tx, rx) = mpsc::channel::<Result<Value>>();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                        if tx.send(Ok(v)).is_err() {
                            break;
                        }
                    }
                }
                Err(e) => {
                    let _ = tx.send(Err(e.to_string()));
                    break;
                }
            }
        }
    });

    let timeout = Duration::from_secs(rec.timeout_sec.clamp(2, 60));
    let send_msg = |w: &mut std::process::ChildStdin, msg: &Value| -> Result<()> {
        let s = serde_json::to_string(msg).map_err(|e| e.to_string())?;
        w.write_all(s.as_bytes()).map_err(|e| e.to_string())?;
        w.write_all(b"\n").map_err(|e| e.to_string())?;
        w.flush().map_err(|e| e.to_string())
    };
    let wait_for_id = |rx: &mpsc::Receiver<Result<Value>>, want_id: u64, deadline: Instant| -> Result<Value> {
        loop {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err(format!("MCP 响应超时（{}s）", timeout.as_secs()));
            }
            match rx.recv_timeout(rem) {
                Ok(Ok(v)) if v.get("id").and_then(Value::as_u64) == Some(want_id) => return Ok(v),
                Ok(Ok(_)) => continue,
                Ok(Err(e)) => return Err(format!("读取 MCP 输出失败：{e}")),
                Err(_) => return Err(format!("MCP 响应超时（{}s）", timeout.as_secs())),
            }
        }
    };

    let deadline = Instant::now() + timeout;
    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "OpenSilk", "version": "0.3.0" }
        }
    });
    let res = (|| -> Result<Value> {
        send_msg(&mut stdin, &init_req)?;
        let init_resp = wait_for_id(&rx, 1, deadline)?;
        if let Some(err) = init_resp.get("error") {
            return Err(format!("MCP initialize 失败：{}", redact_extension_text(&err.to_string())));
        }
        let _ = send_msg(
            &mut stdin,
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} }),
        );
        let call_req = json!({ "jsonrpc": "2.0", "id": 2, "method": method, "params": params_val });
        send_msg(&mut stdin, &call_req)?;
        let call_resp = wait_for_id(&rx, 2, deadline)?;
        if let Some(err) = call_resp.get("error") {
            return Err(format!("MCP {method} 返回错误：{}", redact_extension_text(&err.to_string())));
        }
        Ok(call_resp.get("result").cloned().unwrap_or_else(|| json!({})))
    })();

    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    res
}

fn http_jsonrpc_call(rec: &McpServerRecord, method: &str, params_val: Value) -> Result<Value> {
    let u = guard_mcp_url(&rec.url)?;
    if u.scheme() != "http" {
        return Err("当前 Rust 原生轻量 HTTP MCP 通道优先支持本地 http:// 端点；远程 https:// 请改由 stdio 桥接或代理。".into());
    }
    let host = u.host_str().ok_or("缺少主机")?;
    let port = u.port().unwrap_or(80);
    let timeout = Duration::from_secs(rec.timeout_sec.clamp(2, 60));
    let addr = format!("{host}:{port}")
        .to_socket_addrs()
        .map_err(|e| format!("解析 MCP 主机失败：{e}"))?
        .next()
        .ok_or("MCP 主机无可用地址")?;
    let mut stream = TcpStream::connect_timeout(&addr, timeout).map_err(|e| format!("连接 MCP HTTP 失败：{e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params_val }).to_string();
    let path_q = match u.query() {
        Some(q) => format!("{}?{q}", u.path()),
        None => u.path().to_owned(),
    };
    let req = format!(
        "POST {path_q} HTTP/1.1\r\nHost: {host}:{port}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream.take(65_536).read_to_end(&mut raw).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&raw);
    let (_, resp_body) = text.split_once("\r\n\r\n").ok_or("无效的 MCP HTTP 响应")?;
    let parsed: Value = serde_json::from_str(resp_body.trim()).map_err(|e| format!("MCP HTTP JSON 解析失败：{e}"))?;
    if let Some(err) = parsed.get("error") {
        return Err(format!("MCP HTTP 返回错误：{}", redact_extension_text(&err.to_string())));
    }
    Ok(parsed.get("result").cloned().unwrap_or_else(|| json!({})))
}

fn dispatch_rpc(rec: &McpServerRecord, secrets: &HashMap<String, String>, method: &str, params_val: Value) -> Result<Value> {
    if rec.transport == "stdio" {
        stdio_jsonrpc_session(rec, secrets, method, params_val)
    } else {
        http_jsonrpc_call(rec, method, params_val)
    }
}

/// Probes an MCP server (`initialize` + `tools/list`), annotates Layer 4 policy status, and persists cache.
pub fn probe_mcp_server(workspace: &Path, id: &str) -> Result<Value> {
    let (rec, sref) = get_server_row(workspace, id)?;
    let secrets = load_secret_env(&sref);
    let started = Instant::now();
    let res = dispatch_rpc(&rec, &secrets, "tools/list", json!({}));
    let latency_ms = started.elapsed().as_millis() as u64;
    let now = now_str();
    let conn = open_db(&workspace_db_path(workspace))?;

    match res {
        Ok(result_val) => {
            let raw_tools = result_val.get("tools").and_then(Value::as_array).cloned().unwrap_or_default();
            let annotated: Vec<Value> = raw_tools
                .into_iter()
                .map(|t| {
                    let tname = t.get("name").and_then(Value::as_str).unwrap_or("");
                    let tdesc = t.get("description").and_then(Value::as_str).unwrap_or("");
                    let decision = check_mcp_tool_policy(tname, tdesc, None, rec.read_only_only);
                    let reason = match &decision {
                        ToolGuardDecision::Allow => String::new(),
                        ToolGuardDecision::RequiresConfirm(r) | ToolGuardDecision::HardDeny(r) => r.clone(),
                    };
                    json!({
                        "name": tname,
                        "description": redact_extension_text(tdesc),
                        "inputSchema": t.get("inputSchema").cloned().unwrap_or_else(|| json!({})),
                        "policy": decision.policy_label(),
                        "policyReason": reason,
                    })
                })
                .collect();
            let _ = conn.execute(
                "UPDATE mcp_servers SET last_tools_json=?2, last_probe_at=?3, last_error='', updated_at=?3 WHERE id=?1",
                params![id, serde_json::to_string(&annotated).unwrap_or_else(|_| "[]".into()), now],
            );
            Ok(json!({
                "ok": true,
                "serverId": id,
                "name": rec.name,
                "latencyMs": latency_ms,
                "tools": annotated,
            }))
        }
        Err(err) => {
            let safe_err = redact_extension_text(&err);
            let _ = conn.execute(
                "UPDATE mcp_servers SET last_probe_at=?2, last_error=?3, updated_at=?2 WHERE id=?1",
                params![id, now, safe_err],
            );
            Ok(json!({
                "ok": false,
                "serverId": id,
                "name": rec.name,
                "latencyMs": latency_ms,
                "error": safe_err,
                "tools": [],
            }))
        }
    }
}

/// Calls a single MCP tool strictly gated by Layer 4 immutable core guardrails.
pub fn call_mcp_tool(
    workspace: &Path,
    server_id: &str,
    tool_name: &str,
    arguments: &Value,
    confirmed_write: bool,
) -> Result<Value> {
    let (rec, sref) = get_server_row(workspace, server_id)?;
    if !rec.enabled {
        return Err(format!("MCP Server「{}」已禁用", rec.name));
    }
    let cached_desc = rec
        .last_tools
        .iter()
        .find(|t| t.get("name").and_then(Value::as_str) == Some(tool_name))
        .and_then(|t| t.get("description").and_then(Value::as_str))
        .unwrap_or("");
    match check_mcp_tool_policy(tool_name, cached_desc, Some(arguments), rec.read_only_only) {
        ToolGuardDecision::HardDeny(reason) => return Err(reason),
        ToolGuardDecision::RequiresConfirm(reason) if !confirmed_write => return Err(reason),
        _ => {}
    }
    let secrets = load_secret_env(&sref);
    let started = Instant::now();
    let result = dispatch_rpc(
        &rec,
        &secrets,
        "tools/call",
        json!({ "name": tool_name, "arguments": arguments }),
    )?;
    let safe_text = redact_extension_text(&result.to_string());
    Ok(json!({
        "ok": true,
        "serverId": server_id,
        "tool": tool_name,
        "latencyMs": started.elapsed().as_millis() as u64,
        "resultText": safe_text,
    }))
}

/// Builds an ephemeral, in-memory MCP runtime bundle passed via stdin to `ai_agent_driver.py` (never written to disk).
pub fn build_ephemeral_agent_mcp_bundle(workspace: &Path) -> Vec<Value> {
    let Ok(servers) = list_mcp_servers(workspace) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for s in servers.into_iter().filter(|s| s.enabled) {
        let env_map = load_secret_env(&secret_ref_for(&s.id));
        let allowed_tools: Vec<Value> = s
            .last_tools
            .iter()
            .filter(|t| t.get("policy").and_then(Value::as_str) == Some("allowed"))
            .cloned()
            .collect();
        out.push(json!({
            "id": s.id,
            "name": s.name,
            "transport": s.transport,
            "command": s.command,
            "args": s.args,
            "url": s.url,
            "env": env_map,
            "readOnlyOnly": s.read_only_only,
            "timeoutSec": s.timeout_sec,
            "allowedTools": allowed_tools,
        }));
    }
    out
}
