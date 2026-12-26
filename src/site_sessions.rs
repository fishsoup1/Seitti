//! M1 Site Persistent Login Sessions (`storage_state`) & Live DOM Snapshot (`docs/PRD.md` §4.2, §4.6.3).
//!
//! Captures real Playwright `storage_state.json` under `<workspace>/sessions/<domain>.json`,
//! records non-secret metadata in `opensilk.sqlite` (`site_sessions`), auto-injects saved
//! sessions into live Playwright & Scrapy runs, and fetches live rendered DOM snapshots.

use crate::{
    Result,
    playwright_runner::playwright_interpreter,
    storage::{now_str, open_db, workspace_db_path},
};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use uuid::Uuid;

const PLAYWRIGHT_DRIVER_PY: &str = include_str!("playwright_driver.py");
const PLAYWRIGHT_EXTRACT_PY: &str = include_str!("playwright_extract.py");
const ADAPTIVE_LOCATOR_PY: &str = include_str!("adaptive_locator.py");
const RUNTIME_SUPPORT_PY: &str = include_str!("runtime_support.py");
const BROWSER_OBSERVE_PY: &str = include_str!("browser_observe.py");
const PLAYWRIGHT_SESSION_PY: &str = include_str!("playwright_session.py");

fn sanitize_domain(raw: &str) -> Result<String> {
    let clean = raw.trim().to_ascii_lowercase();
    if clean.is_empty() || clean.len() > 128 {
        return Err("站点域名无效".into());
    }
    if !clean
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return Err(format!("站点域名包含非法字符：{clean}"));
    }
    Ok(clean)
}

fn host_from_url(raw_url: &str) -> Result<String> {
    let parsed = url::Url::parse(raw_url.trim()).map_err(|_| format!("目标网址格式非法：{raw_url}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("仅支持 HTTP/HTTPS 网址".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("网址不得包含明文账密".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "目标网址缺少主机名".to_string())?;
    if host.ends_with(".invalid") {
        return Err("演示域名（.invalid）不可用于真实网页请求".into());
    }
    sanitize_domain(host)
}

pub fn sessions_dir(workspace: &Path) -> PathBuf {
    workspace.join("sessions")
}

fn state_file_path(workspace: &Path, domain: &str, task_id: &str) -> PathBuf {
    let safe_dom = domain.replace(['.', ':'], "_");
    let safe_task: String = task_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(32)
        .collect();
    let filename = if safe_task.is_empty() {
        format!("{safe_dom}.json")
    } else {
        format!("{safe_dom}__{safe_task}.json")
    };
    sessions_dir(workspace).join(filename)
}

fn upsert_site_session_row(
    workspace: &Path,
    domain: &str,
    task_id: &str,
    state_path: &Path,
    cookies_meta: &Value,
) -> Result<(String, String)> {
    let db_path = workspace_db_path(workspace);
    let conn = open_db(&db_path)?;
    let existing_id: Option<String> = conn
        .query_row(
            "SELECT id FROM site_sessions WHERE domain = ?1 AND task_id = ?2 LIMIT 1",
            params![domain, task_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let id = existing_id.unwrap_or_else(|| format!("sess_{}", &Uuid::new_v4().simple().to_string()[..10]));
    let ts = now_str();
    let cookies_json = serde_json::to_string(cookies_meta).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO site_sessions (id, domain, task_id, storage_state_path, cookies_json, saved_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            id,
            domain,
            task_id,
            state_path.to_string_lossy().as_ref(),
            cookies_json,
            ts
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok((id, ts))
}

/// Resolves the best matching saved Playwright `storage_state.json` path for a target URL.
pub fn resolve_storage_state_for_url(
    workspace: &Path,
    url: &str,
    task_id: &str,
) -> Option<PathBuf> {
    let Ok(domain) = host_from_url(url) else {
        return None;
    };
    let db_path = workspace_db_path(workspace);
    if !db_path.is_file() {
        return None;
    }
    let Ok(conn) = open_db(&db_path) else {
        return None;
    };
    // Prefer task-scoped session first, then any domain session ordered by most recent.
    let mut stmt = conn
        .prepare(
            "SELECT storage_state_path FROM site_sessions
             WHERE domain = ?1 AND storage_state_path != ''
             ORDER BY CASE WHEN task_id = ?2 THEN 0 ELSE 1 END, saved_at DESC
             LIMIT 1",
        )
        .ok()?;
    let path_str: String = stmt
        .query_row(params![domain, task_id], |r| r.get(0))
        .optional()
        .ok()??;
    let pb = PathBuf::from(path_str);
    pb.is_file().then_some(pb)
}

/// Saves manual cookies into a Playwright-compatible `storage_state.json` + `site_sessions` row.
pub fn save_manual_session_cookies(
    workspace: &Path,
    domain: &str,
    task_id: &str,
    cookies: &Value,
) -> Result<Value> {
    let clean_domain = sanitize_domain(domain)?;
    let arr = cookies
        .as_array()
        .ok_or_else(|| "cookies 必须是数组".to_string())?;
    fs::create_dir_all(sessions_dir(workspace)).map_err(|e| e.to_string())?;
    let state_path = state_file_path(workspace, &clean_domain, task_id);

    let mut pw_cookies = Vec::new();
    let mut meta_cookies = Vec::new();
    for item in arr {
        let name = item.get("name").and_then(Value::as_str).unwrap_or("").trim();
        let value = item.get("value").and_then(Value::as_str).unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let c_domain = item
            .get("domain")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&clean_domain);
        let c_path = item.get("path").and_then(Value::as_str).unwrap_or("/");
        pw_cookies.push(json!({
            "name": name,
            "value": value,
            "domain": c_domain,
            "path": c_path,
            "expires": -1,
            "httpOnly": false,
            "secure": false,
            "sameSite": "Lax",
        }));
        meta_cookies.push(json!({
            "name": name,
            "domain": c_domain,
            "path": c_path,
        }));
    }

    let state_doc = json!({
        "cookies": pw_cookies,
        "origins": [],
    });
    fs::write(&state_path, serde_json::to_vec_pretty(&state_doc).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;

    let (id, saved_at) = upsert_site_session_row(
        workspace,
        &clean_domain,
        task_id,
        &state_path,
        &Value::Array(meta_cookies.clone()),
    )?;

    Ok(json!({
        "ok": true,
        "id": id,
        "domain": clean_domain,
        "taskId": task_id,
        "storageStatePath": state_path.to_string_lossy(),
        "cookieCount": meta_cookies.len(),
        "cookies": meta_cookies,
        "savedAt": saved_at,
    }))
}

fn run_session_script(args: &[String], options: &Value) -> Result<Value> {
    let py = playwright_interpreter()
        .ok_or_else(|| "未检测到安装 Playwright 的 Python 解释器".to_string())?;
    let dir = tempfile::Builder::new()
        .prefix("opensilk-sess-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let script = dir.path().join("playwright_session.py");
    let opts_path = dir.path().join("options.json");
    fs::write(dir.path().join("playwright_driver.py"), PLAYWRIGHT_DRIVER_PY)
        .map_err(|e| e.to_string())?;
    fs::write(dir.path().join("playwright_extract.py"), PLAYWRIGHT_EXTRACT_PY)
        .map_err(|e| e.to_string())?;
    fs::write(dir.path().join("adaptive_locator.py"), ADAPTIVE_LOCATOR_PY)
        .map_err(|e| e.to_string())?;
    fs::write(dir.path().join("browser_observe.py"), BROWSER_OBSERVE_PY)
        .map_err(|e| e.to_string())?;
    fs::write(dir.path().join("runtime_support.py"), RUNTIME_SUPPORT_PY)
        .map_err(|e| e.to_string())?;
    fs::write(&script, PLAYWRIGHT_SESSION_PY).map_err(|e| e.to_string())?;
    fs::write(&opts_path, serde_json::to_vec(options).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;

    let mut cmd = Command::new(&py);
    cmd.args(["-I", "-B", "-X", "utf8"])
        .arg(&script)
        .args(args)
        .arg("--options")
        .arg(&opts_path)
        .stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("无法启动 Playwright 会话脚本：{e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(if err.is_empty() {
            "Playwright 会话/快照进程异常退出".into()
        } else {
            err
        });
    }
    serde_json::from_slice(&out.stdout)
        .map_err(|e| format!("Playwright 会话输出解析失败：{e}"))
}

/// Launches Playwright to capture an authenticated `storage_state.json` and records it in `opensilk.sqlite`.
pub fn capture_site_session(
    workspace: &Path,
    url: &str,
    task_id: &str,
    options: &Value,
) -> Result<Value> {
    let domain = host_from_url(url)?;
    fs::create_dir_all(sessions_dir(workspace)).map_err(|e| e.to_string())?;
    let out_state = state_file_path(workspace, &domain, task_id);

    let mut opts = options.as_object().cloned().unwrap_or_default();
    if out_state.is_file() && !opts.contains_key("storageStatePath") {
        opts.insert(
            "storageStatePath".into(),
            json!(out_state.to_string_lossy()),
        );
    }
    let raw = run_session_script(
        &[
            "--capture-session".into(),
            url.trim().into(),
            out_state.to_string_lossy().into_owned(),
        ],
        &Value::Object(opts),
    )?;
    let cookies_meta = raw.get("cookies").cloned().unwrap_or_else(|| json!([]));
    let (id, saved_at) =
        upsert_site_session_row(workspace, &domain, task_id, &out_state, &cookies_meta)?;
    Ok(json!({
        "ok": true,
        "id": id,
        "domain": domain,
        "taskId": task_id,
        "storageStatePath": out_state.to_string_lossy(),
        "cookieCount": raw["cookieCount"],
        "originCount": raw["originCount"],
        "cookies": cookies_meta,
        "savedAt": saved_at,
    }))
}

/// Fetches a live rendered DOM snapshot using Playwright (auto-reusing saved `site_sessions` if available).
pub fn fetch_live_page_snapshot(
    workspace: &Path,
    url: &str,
    task_id: &str,
    options: &Value,
) -> Result<Value> {
    let _domain = host_from_url(url)?;
    let mut opts = options.as_object().cloned().unwrap_or_default();
    let use_sess = opts
        .get("useSiteSession")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if use_sess && !opts.contains_key("storageStatePath") {
        if let Some(found) = resolve_storage_state_for_url(workspace, url, task_id) {
            opts.insert("storageStatePath".into(), json!(found.to_string_lossy()));
        }
    }
    run_session_script(
        &["--fetch-snapshot".into(), url.trim().into()],
        &Value::Object(opts),
    )
}

pub fn list_site_sessions(workspace: &Path) -> Result<Value> {
    let db_path = workspace_db_path(workspace);
    let conn = open_db(&db_path)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, domain, task_id, storage_state_path, cookies_json, saved_at
             FROM site_sessions ORDER BY saved_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows: Vec<Value> = stmt
        .query_map([], |r| {
            let state_p: String = r.get(3)?;
            let ck_raw: String = r.get(4)?;
            let cookies: Value = serde_json::from_str(&ck_raw).unwrap_or_else(|_| json!([]));
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "domain": r.get::<_, String>(1)?,
                "taskId": r.get::<_, String>(2)?,
                "storageStatePath": state_p,
                "stateFileReady": !state_p.is_empty() && Path::new(&state_p).is_file(),
                "cookies": cookies,
                "savedAt": r.get::<_, String>(5)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<std::result::Result<_, _>>()
        .map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "sessions": rows }))
}

pub fn delete_site_session(workspace: &Path, id: &str) -> Result<Value> {
    let db_path = workspace_db_path(workspace);
    let conn = open_db(&db_path)?;
    let existing: Option<String> = conn
        .query_row(
            "SELECT storage_state_path FROM site_sessions WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM site_sessions WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    if let Some(p) = existing.filter(|s| !s.is_empty()) {
        let pb = PathBuf::from(&p);
        if pb.starts_with(sessions_dir(workspace)) {
            let _ = fs::remove_file(pb);
        }
    }
    Ok(json!({ "ok": true, "id": id }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manual_session_cookies_write_storage_state_and_resolve_by_url() {
        let dir = tempfile::tempdir().unwrap();
        let saved = save_manual_session_cookies(
            dir.path(),
            "127.0.0.1",
            "task_auth",
            &json!([{ "name": "sid", "value": "secret_token_123" }]),
        )
        .unwrap();
        assert_eq!(saved["ok"], true);
        assert_eq!(saved["cookieCount"], 1);
        let resolved =
            resolve_storage_state_for_url(dir.path(), "http://127.0.0.1:8080/protected", "task_auth")
                .expect("should resolve storage_state.json");
        assert!(resolved.is_file());
        let listed = list_site_sessions(dir.path()).unwrap();
        assert_eq!(listed["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(listed["sessions"][0]["stateFileReady"], true);
        // Ensure DB metadata never exposes raw cookie value
        assert!(!listed["sessions"][0]["cookies"].to_string().contains("secret_token_123"));

        let id = saved["id"].as_str().unwrap();
        delete_site_session(dir.path(), id).unwrap();
        assert!(!resolved.exists());
    }
}
