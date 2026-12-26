//! Multi-channel Notifier Engine (`docs/PRD.md` §4.6.4 & §5.6).
//!
//! Implements `crate::adapters::Notifier` for:
//! - Windows Desktop Notifications
//! - Custom Webhook (Feishu / DingTalk / WeCom / Bark / Generic JSON)
//! - User-configured SMTP Email (credentials stored exclusively in `secret_vault`)

use crate::{
    Result,
    adapters::{NotificationPayload, Notifier, NotifierChannel},
    live_runner::sanitize_log_text,
    secret_vault::{delete_secret, get_secret, set_secret},
    storage::{now_str, open_db, workspace_db_path},
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    net::{TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use url::Url;
use uuid::Uuid;

const RECENT_LOG_KEY: &str = "notifier_recent_log";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifierRecord {
    pub id: String,
    pub kind: String, // "desktop" | "webhook" | "smtp"
    pub name: String,
    pub config: Value,
    pub has_secret: bool,
    pub enabled: bool,
    pub created_at: String,
    pub updated_at: String,
}

fn format_webhook_body(preset: &str, msg: &NotificationPayload) -> Value {
    let text = format!("[Seitti] {}\n{}", msg.title, msg.body);
    match preset.trim().to_ascii_lowercase().as_str() {
        "feishu" => json!({ "msg_type": "text", "content": { "text": text } }),
        "dingtalk" => json!({ "msgtype": "text", "text": { "content": text } }),
        "wecom" => json!({ "msgtype": "text", "text": { "content": text } }),
        "bark" => json!({ "title": msg.title, "body": msg.body, "group": "OpenSilk" }),
        _ => json!({
            "source": "OpenSilk",
            "title": msg.title,
            "body": msg.body,
            "severity": msg.severity,
            "taskId": msg.task_id,
            "runId": msg.run_id,
            "timestamp": now_str(),
        }),
    }
}

fn post_json_http(raw_url: &str, body_str: &str, auth_header: Option<&str>, timeout_ms: u64) -> Result<u16> {
    let u = Url::parse(raw_url).map_err(|e| format!("Webhook URL 无效：{e}"))?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err("Webhook 仅支持 http / https 协议".into());
    }
    if u.scheme() == "http" {
        let host = u.host_str().ok_or_else(|| "缺少 Webhook 主机".to_string())?;
        let port = u.port().unwrap_or(80);
        let timeout = Duration::from_millis(timeout_ms.clamp(500, 20_000));
        let sock = format!("{host}:{port}")
            .to_socket_addrs()
            .map_err(|e| format!("无法解析 Webhook 主机：{e}"))?
            .next()
            .ok_or_else(|| "Webhook 主机无可用地址".to_string())?;
        let mut stream = TcpStream::connect_timeout(&sock, timeout)
            .map_err(|e| format!("连接 Webhook 失败：{e}"))?;
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(timeout));
        let path_q = match u.query() {
            Some(q) => format!("{}?{q}", u.path()),
            None => u.path().to_owned(),
        };
        let extra_auth = auth_header
            .filter(|s| !s.trim().is_empty())
            .map(|v| format!("Authorization: {v}\r\n"))
            .unwrap_or_default();
        let req = format!(
            "POST {path_q} HTTP/1.1\r\nHost: {host}:{port}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nUser-Agent: OpenSilk/1.0\r\n{extra_auth}Connection: close\r\n\r\n{body_str}",
            body_str.len()
        );
        stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
        let mut buf = [0u8; 512];
        let n = stream.read(&mut buf).unwrap_or(0);
        let head = String::from_utf8_lossy(&buf[..n]);
        let code = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|c| c.parse::<u16>().ok())
            .unwrap_or(500);
        if !(200..300).contains(&code) {
            return Err(format!("Webhook 返回 HTTP {code}"));
        }
        return Ok(code);
    }

    let py = crate::engine::interpreter()
        .or_else(crate::playwright_runner::playwright_interpreter)
        .ok_or_else(|| "发送 HTTPS Webhook 需要本机 Python 3".to_string())?;
    let script = concat!(
        "import json, sys, urllib.request\n",
        "cfg = json.loads(sys.stdin.read())\n",
        "hdr = {'Content-Type': 'application/json; charset=utf-8', 'User-Agent': 'OpenSilk/1.0'}\n",
        "if cfg.get('auth'): hdr['Authorization'] = cfg['auth']\n",
        "req = urllib.request.Request(cfg['url'], data=cfg['body'].encode('utf-8'), headers=hdr, method='POST')\n",
        "with urllib.request.urlopen(req, timeout=float(cfg.get('timeoutSec', 10))) as r:\n",
        "    sys.stdout.write(str(r.status))\n"
    );
    let mut cmd = Command::new(py);
    cmd.args(["-I", "-X", "utf8", "-c", script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("启动 HTTPS Webhook 失败：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let payload = json!({
            "url": raw_url,
            "body": body_str,
            "auth": auth_header.unwrap_or(""),
            "timeoutSec": timeout_ms as f64 / 1000.0,
        })
        .to_string();
        let _ = stdin.write_all(payload.as_bytes());
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(sanitize_log_text(&String::from_utf8_lossy(&out.stderr)));
    }
    let code = String::from_utf8_lossy(&out.stdout).trim().parse::<u16>().unwrap_or(200);
    Ok(code)
}

fn send_smtp_via_python(cfg: &Value, password: Option<&str>, msg: &NotificationPayload) -> Result<()> {
    let host = cfg.get("host").and_then(Value::as_str).unwrap_or("").trim();
    let port = cfg.get("port").and_then(Value::as_u64).unwrap_or(587) as u16;
    let from = cfg.get("from").and_then(Value::as_str).unwrap_or("").trim();
    let to = cfg.get("to").and_then(Value::as_str).unwrap_or("").trim();
    let username = cfg.get("username").and_then(Value::as_str).unwrap_or("").trim();
    let use_tls = cfg.get("useTls").and_then(Value::as_str).unwrap_or("starttls").trim().to_ascii_lowercase();
    if host.is_empty() || port == 0 || from.is_empty() || to.is_empty() {
        return Err("SMTP 配置不完整（需填写 host / port / from / to）".into());
    }
    let py = crate::engine::interpreter()
        .or_else(crate::playwright_runner::playwright_interpreter)
        .ok_or_else(|| "发送 SMTP 邮件需要本机 Python 3".to_string())?;
    let script = concat!(
        "import json, smtplib, ssl, sys\n",
        "from email.message import EmailMessage\n",
        "cfg = json.loads(sys.stdin.read())\n",
        "m = EmailMessage()\n",
        "m['Subject'] = cfg['title']\n",
        "m['From'] = cfg['from']\n",
        "m['To'] = cfg['to']\n",
        "m.set_content(cfg['body'])\n",
        "mode = cfg.get('useTls', 'starttls')\n",
        "if mode == 'ssl':\n",
        "    s = smtplib.SMTP_SSL(cfg['host'], int(cfg['port']), timeout=12, context=ssl.create_default_context())\n",
        "else:\n",
        "    s = smtplib.SMTP(cfg['host'], int(cfg['port']), timeout=12)\n",
        "    if mode == 'starttls':\n",
        "        s.starttls(context=ssl.create_default_context())\n",
        "try:\n",
        "    if cfg.get('username') and cfg.get('password'):\n",
        "        s.login(cfg['username'], cfg['password'])\n",
        "    s.send_message(m)\n",
        "finally:\n",
        "    try: s.quit()\n",
        "    except Exception: pass\n",
        "sys.stdout.write('OK')\n"
    );
    let mut cmd = Command::new(py);
    cmd.args(["-I", "-X", "utf8", "-c", script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("启动 SMTP 发送失败：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let payload = json!({
            "host": host,
            "port": port,
            "from": from,
            "to": to,
            "username": username,
            "password": password.unwrap_or(""),
            "useTls": use_tls,
            "title": format!("[Seitti] {}", msg.title),
            "body": msg.body,
        })
        .to_string();
        let _ = stdin.write_all(payload.as_bytes());
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(sanitize_log_text(&format!(
            "SMTP 发送失败：{}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(())
}

pub struct DesktopNotifier {
    db_path: PathBuf,
}

impl DesktopNotifier {
    pub fn for_workspace(workspace: &Path) -> Self {
        Self { db_path: workspace_db_path(workspace) }
    }
}

impl Notifier for DesktopNotifier {
    fn channel(&self) -> NotifierChannel {
        NotifierChannel::Desktop
    }

    fn notify(&self, msg: &NotificationPayload) -> Result<()> {
        let disable_native = cfg!(test)
            || std::env::var_os("OPENSILK_TEST_VAULT").is_some()
            || std::env::var_os("OPENSILK_DISABLE_NATIVE_TOAST").is_some();
        #[cfg(windows)]
        if !disable_native {
            // Non-blocking native Windows balloon notification via PowerShell NotifyIcon
            let title = msg.title.replace('\'', "''");
            let body = msg.body.chars().take(200).collect::<String>().replace('\'', "''");
            let ps = format!(
                "Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(4000,'{title}','{body}',[System.Windows.Forms.ToolTipIcon]::Info); Start-Sleep -Milliseconds 1200; $n.Dispose()"
            );
            let mut cmd = Command::new("powershell.exe");
            cmd.args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
            let _ = cmd.spawn();
        }
        let _ = append_delivery_log(&self.db_path, "desktop", "系统桌面通知", true, &msg.title, "");
        Ok(())
    }

    fn test_connection(&self) -> Result<()> {
        self.notify(&NotificationPayload {
            title: "Seitti 测试通知".into(),
            body: "桌面通知通道运行正常。".into(),
            severity: "info".into(),
            task_id: None,
            run_id: None,
        })
    }
}

pub struct WebhookNotifier {
    pub url: String,
    pub preset: String,
    pub secret_ref: String,
}

impl Notifier for WebhookNotifier {
    fn channel(&self) -> NotifierChannel {
        NotifierChannel::Webhook
    }

    fn notify(&self, msg: &NotificationPayload) -> Result<()> {
        let body = format_webhook_body(&self.preset, msg).to_string();
        let auth = if self.secret_ref.trim().is_empty() {
            None
        } else {
            get_secret(&self.secret_ref)?
        };
        let _ = post_json_http(&self.url, &body, auth.as_deref(), 10_000)?;
        Ok(())
    }

    fn test_connection(&self) -> Result<()> {
        self.notify(&NotificationPayload {
            title: "Seitti Webhook 测试".into(),
            body: "Webhook 告警通道联通正常。".into(),
            severity: "info".into(),
            task_id: None,
            run_id: None,
        })
    }
}

pub struct SmtpNotifier {
    pub config: Value,
    pub secret_ref: String,
}

impl Notifier for SmtpNotifier {
    fn channel(&self) -> NotifierChannel {
        NotifierChannel::Smtp
    }

    fn notify(&self, msg: &NotificationPayload) -> Result<()> {
        let pwd = if self.secret_ref.trim().is_empty() {
            None
        } else {
            get_secret(&self.secret_ref)?
        };
        send_smtp_via_python(&self.config, pwd.as_deref(), msg)
    }

    fn test_connection(&self) -> Result<()> {
        self.notify(&NotificationPayload {
            title: "Seitti SMTP 测试邮件".into(),
            body: "SMTP 邮件告警通道联通正常。".into(),
            severity: "info".into(),
            task_id: None,
            run_id: None,
        })
    }
}

fn append_delivery_log(
    db_path: &Path,
    kind: &str,
    name: &str,
    ok: bool,
    title: &str,
    error: &str,
) -> Result<()> {
    let conn = open_db(db_path)?;
    let prev: String = conn
        .query_row("SELECT value_json FROM app_settings WHERE key=?1", params![RECENT_LOG_KEY], |r| r.get(0))
        .unwrap_or_else(|_| "[]".into());
    let mut list: Vec<Value> = serde_json::from_str(&prev).unwrap_or_default();
    list.insert(
        0,
        json!({
            "ts": now_str(),
            "kind": kind,
            "name": name,
            "ok": ok,
            "title": sanitize_log_text(title),
            "error": sanitize_log_text(error),
        }),
    );
    list.truncate(50);
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
        params![RECENT_LOG_KEY, serde_json::to_string(&list).unwrap_or_else(|_| "[]".into()), now_str()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn list_notifiers(workspace: &Path) -> Result<Value> {
    let db_path = workspace_db_path(workspace);
    let conn = open_db(&db_path)?;
    let mut stmt = conn
        .prepare("SELECT id, kind, name, config_json, secret_ref, enabled, created_at, updated_at FROM notifiers ORDER BY updated_at DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            let sr: String = r.get(4)?;
            let cfg_raw: String = r.get(3)?;
            Ok(NotifierRecord {
                id: r.get(0)?,
                kind: r.get(1)?,
                name: r.get(2)?,
                config: serde_json::from_str(&cfg_raw).unwrap_or_else(|_| json!({})),
                has_secret: !sr.trim().is_empty(),
                enabled: r.get::<_, i64>(5)? != 0,
                created_at: r.get(6)?,
                updated_at: r.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row.map_err(|e| e.to_string())?);
    }
    let history_raw: String = conn
        .query_row("SELECT value_json FROM app_settings WHERE key=?1", params![RECENT_LOG_KEY], |r| r.get(0))
        .unwrap_or_else(|_| "[]".into());
    let history: Value = serde_json::from_str(&history_raw).unwrap_or_else(|_| json!([]));
    Ok(json!({ "ok": true, "notifiers": items, "history": history }))
}

pub fn upsert_notifier(workspace: &Path, payload: &Value) -> Result<Value> {
    let db_path = workspace_db_path(workspace);
    let conn = open_db(&db_path)?;
    let kind = payload.get("kind").and_then(Value::as_str).unwrap_or("webhook").trim().to_ascii_lowercase();
    if !matches!(kind.as_str(), "desktop" | "webhook" | "smtp") {
        return Err(format!("不支持的通知渠道类型：{kind}"));
    }
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("ntf_{}", &Uuid::new_v4().simple().to_string()[..10]));
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(match kind.as_str() {
            "desktop" => "Windows 桌面通知",
            "smtp" => "SMTP 邮件告警",
            _ => "自定义 Webhook",
        })
        .to_owned();
    let mut cfg = payload.get("config").cloned().unwrap_or_else(|| json!({}));
    if let Some(obj) = cfg.as_object_mut() {
        obj.remove("password");
        obj.remove("secret");
        obj.remove("token");
    }
    let enabled = payload.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let existing_ref: Option<String> = conn
        .query_row("SELECT secret_ref FROM notifiers WHERE id=?1", params![id], |r| r.get(0))
        .ok();
    let secret_ref = if let Some(sec) = payload.get("secret").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        let sref = format!("notifier_{id}");
        set_secret(&sref, sec)?;
        sref
    } else {
        existing_ref.unwrap_or_default()
    };
    let ts = now_str();
    conn.execute(
        "INSERT INTO notifiers (id, kind, name, config_json, secret_ref, enabled, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
         ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, name=excluded.name, config_json=excluded.config_json,
         secret_ref=excluded.secret_ref, enabled=excluded.enabled, updated_at=excluded.updated_at",
        params![id, kind, name, cfg.to_string(), secret_ref, i64::from(enabled), ts],
    )
    .map_err(|e| format!("保存通知渠道失败：{e}"))?;
    Ok(json!({ "ok": true, "id": id, "list": list_notifiers(workspace)? }))
}

pub fn delete_notifier(workspace: &Path, id: &str) -> Result<bool> {
    let db_path = workspace_db_path(workspace);
    let conn = open_db(&db_path)?;
    let sr: Option<String> = conn
        .query_row("SELECT secret_ref FROM notifiers WHERE id=?1", params![id], |r| r.get(0))
        .ok();
    let n = conn.execute("DELETE FROM notifiers WHERE id=?1", params![id]).map_err(|e| e.to_string())?;
    if let Some(s) = sr && !s.trim().is_empty() {
        let _ = delete_secret(&s);
    }
    Ok(n > 0)
}

fn send_single_notifier(workspace: &Path, kind: &str, name: &str, cfg: &Value, secret_ref: &str, msg: &NotificationPayload) -> Value {
    let db_path = workspace_db_path(workspace);
    let res = match kind {
        "desktop" => DesktopNotifier::for_workspace(workspace).notify(msg),
        "webhook" => {
            let url = cfg.get("url").and_then(Value::as_str).unwrap_or("").to_owned();
            let preset = cfg.get("preset").and_then(Value::as_str).unwrap_or("generic").to_owned();
            let r = WebhookNotifier { url, preset, secret_ref: secret_ref.to_owned() }.notify(msg);
            let _ = append_delivery_log(&db_path, "webhook", name, r.is_ok(), &msg.title, r.as_ref().err().map(String::as_str).unwrap_or(""));
            r
        }
        "smtp" => {
            let r = SmtpNotifier { config: cfg.clone(), secret_ref: secret_ref.to_owned() }.notify(msg);
            let _ = append_delivery_log(&db_path, "smtp", name, r.is_ok(), &msg.title, r.as_ref().err().map(String::as_str).unwrap_or(""));
            r
        }
        other => Err(format!("未知通知类型：{other}")),
    };
    match res {
        Ok(()) => json!({ "kind": kind, "name": name, "ok": true }),
        Err(e) => json!({ "kind": kind, "name": name, "ok": false, "error": sanitize_log_text(&e) }),
    }
}

pub fn dispatch_notification(workspace: &Path, msg: &NotificationPayload) -> Result<Value> {
    let db_path = workspace_db_path(workspace);
    let conn = open_db(&db_path)?;
    let mut stmt = conn
        .prepare("SELECT kind, name, config_json, secret_ref FROM notifiers WHERE enabled=1")
        .map_err(|e| e.to_string())?;
    let rows: Vec<(String, String, String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .map_err(|e| e.to_string())?
        .filter_map(std::result::Result::ok)
        .collect();
    drop(stmt);
    drop(conn);

    let mut results = Vec::new();
    let mut has_desktop = false;
    for (kind, name, cfg_raw, sref) in rows {
        if kind == "desktop" {
            has_desktop = true;
        }
        let cfg: Value = serde_json::from_str(&cfg_raw).unwrap_or_else(|_| json!({}));
        results.push(send_single_notifier(workspace, &kind, &name, &cfg, &sref, msg));
    }
    if !has_desktop {
        results.push(send_single_notifier(workspace, "desktop", "系统桌面通知", &json!({}), "", msg));
    }
    Ok(json!({ "ok": true, "delivered": results }))
}

pub fn test_notifier(workspace: &Path, id: &str) -> Result<Value> {
    let db_path = workspace_db_path(workspace);
    let conn = open_db(&db_path)?;
    let (kind, name, cfg_raw, sref): (String, String, String, String) = conn
        .query_row(
            "SELECT kind, name, config_json, secret_ref FROM notifiers WHERE id=?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .map_err(|_| format!("通知渠道不存在：{id}"))?;
    drop(conn);
    let cfg: Value = serde_json::from_str(&cfg_raw).unwrap_or_else(|_| json!({}));
    let msg = NotificationPayload {
        title: "Seitti 测试通知".into(),
        body: format!("渠道「{name}」测试发送成功（{}）。", now_str()),
        severity: "info".into(),
        task_id: None,
        run_id: None,
    };
    let res = send_single_notifier(workspace, &kind, &name, &cfg, &sref, &msg);
    Ok(json!({ "ok": res["ok"] == true, "result": res }))
}

pub fn notifier_action(workspace: &Path, action: &str, payload: &Value) -> Result<Value> {
    match action {
        "list" | "history" => list_notifiers(workspace),
        "upsert" => upsert_notifier(workspace, payload),
        "delete" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            Ok(json!({ "ok": delete_notifier(workspace, id)? }))
        }
        "toggle" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            let enabled = payload.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            let conn = open_db(&workspace_db_path(workspace))?;
            let n = conn
                .execute("UPDATE notifiers SET enabled=?2, updated_at=?3 WHERE id=?1", params![id, i64::from(enabled), now_str()])
                .map_err(|e| e.to_string())?;
            Ok(json!({ "ok": n > 0 }))
        }
        "test" => {
            let id = payload.get("id").and_then(Value::as_str).ok_or("missing id")?;
            test_notifier(workspace, id)
        }
        "dispatch" => {
            let msg = NotificationPayload {
                title: payload.get("title").and_then(Value::as_str).unwrap_or("Seitti 通知").to_owned(),
                body: payload.get("body").and_then(Value::as_str).unwrap_or("").to_owned(),
                severity: payload.get("severity").and_then(Value::as_str).unwrap_or("info").to_owned(),
                task_id: payload.get("taskId").and_then(Value::as_str).map(str::to_owned),
                run_id: payload.get("runId").and_then(Value::as_str).map(str::to_owned),
            };
            dispatch_notification(workspace, &msg)
        }
        other => Err(format!("不支持的通知操作：{other}")),
    }
}
