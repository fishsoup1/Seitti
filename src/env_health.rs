//! M1 Environment Health Check (`docs/PRD.md` §4.6.5).
//!
//! Inspects local Python 3.12 `.venv`, Scrapy, Playwright, Chromium, XlsxWriter,
//! `opensilk.sqlite` writability, and host memory pressure with actionable fix hints.

use crate::{
    Result, engine::interpreter, memory_guard::check_memory_pressure,
    playwright_runner::{playwright_interpreter, probe_playwright},
    storage::{open_db, workspace_db_path},
};
use serde_json::{Value, json};
use std::{
    path::Path,
    process::{Command, Stdio},
};

fn probe_python_packages(py: &Path) -> Value {
    let script = concat!(
        "import importlib.metadata as m, importlib.util as u, json, sys\n",
        "def ver(mod, pkg):\n",
        "    if not u.find_spec(mod): return None\n",
        "    try: return m.version(pkg)\n",
        "    except Exception: return 'installed'\n",
        "print(json.dumps({\n",
        "    'pythonVersion': sys.version.split()[0],\n",
        "    'executable': sys.executable,\n",
        "    'scrapy': ver('scrapy', 'Scrapy'),\n",
        "    'playwright': ver('playwright', 'playwright'),\n",
        "    'xlsxwriter': ver('xlsxwriter', 'XlsxWriter'),\n",
        "    'langgraph': ver('langgraph', 'langgraph'),\n",
        "    'browserUse': ver('browser_use', 'browser-use'),\n",
        "    'crawl4ai': ver('crawl4ai', 'crawl4ai'),\n",
        "}, ensure_ascii=False))\n"
    );
    let mut cmd = Command::new(py);
    cmd.args(["-I", "-X", "utf8", "-c", script])
        .stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let Ok(out) = cmd.output() else {
        return json!({});
    };
    if !out.status.success() {
        return json!({});
    }
    serde_json::from_slice(&out.stdout).unwrap_or_else(|_| json!({}))
}

/// Probes a user-selected Python interpreter for a project folder.
/// `None` or an empty path probes the global default interpreter.
pub fn probe_python_path(path: Option<&str>) -> Value {
    let requested = path.map(str::trim).filter(|s| !s.is_empty());
    let resolved = match requested {
        Some(raw) => {
            let p = std::path::PathBuf::from(raw);
            if !p.is_absolute() || !p.is_file() {
                return json!({
                    "ready": false,
                    "path": raw,
                    "error": "找不到该 Python 解释器文件，请检查绝对路径"
                });
            }
            Some(p)
        }
        None => interpreter().or_else(playwright_interpreter),
    };
    let Some(py) = resolved else {
        return json!({
            "ready": false,
            "path": Value::Null,
            "error": "未检测到本机 Python 3 解释器"
        });
    };
    let info = probe_python_packages(&py);
    let version = info.get("pythonVersion").and_then(Value::as_str).map(str::to_owned);
    let ready = version.is_some();
    json!({
        "ready": ready,
        "path": py.to_string_lossy(),
        "version": version,
        "executable": info.get("executable").cloned().unwrap_or(Value::Null),
        "scrapy": info.get("scrapy").cloned().unwrap_or(Value::Null),
        "playwright": info.get("playwright").cloned().unwrap_or(Value::Null),
        "xlsxwriter": info.get("xlsxwriter").cloned().unwrap_or(Value::Null),
        "error": if ready { Value::Null } else { Value::String("该文件不是可用的 Python 3 解释器".into()) }
    })
}

pub fn check_env_health(workspace: &Path) -> Result<Value> {
    let py_path = interpreter().or_else(playwright_interpreter);
    let py_info = py_path
        .as_deref()
        .map(probe_python_packages)
        .unwrap_or_else(|| json!({}));

    let py_version = py_info
        .get("pythonVersion")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let scrapy_ver = py_info
        .get("scrapy")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let xlsx_ver = py_info
        .get("xlsxwriter")
        .and_then(Value::as_str)
        .map(str::to_owned);

    let pw = probe_playwright().unwrap_or_else(|e| {
        json!({
            "installed": false,
            "version": Value::Null,
            "browserReady": false,
            "hint": e
        })
    });
    let pw_installed = pw.get("installed").and_then(Value::as_bool).unwrap_or(false);
    let pw_ver = pw.get("version").and_then(Value::as_str).map(str::to_owned);
    let browser_ready = pw
        .get("browserReady")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let pw_hint = pw
        .get("hint")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();

    let db_path = workspace_db_path(workspace);
    let db_ok = open_db(&db_path).is_ok();
    let memory = check_memory_pressure(85);

    let mut repair_commands: Vec<String> = Vec::new();
    if py_path.is_none() {
        repair_commands.push("py -3.12 -m venv .venv".into());
    }
    let mut missing_pkgs: Vec<&str> = Vec::new();
    if scrapy_ver.is_none() {
        missing_pkgs.push("scrapy");
    }
    if !pw_installed {
        missing_pkgs.push("playwright");
    }
    if xlsx_ver.is_none() {
        missing_pkgs.push("XlsxWriter");
    }
    if !missing_pkgs.is_empty() {
        repair_commands.push(format!(
            ".venv\\Scripts\\pip install {}",
            missing_pkgs.join(" ")
        ));
    }
    if pw_installed && !browser_ready {
        repair_commands.push(".venv\\Scripts\\playwright install chromium".into());
    }

    let overall_ready =
        py_path.is_some() && scrapy_ver.is_some() && pw_installed && browser_ready && db_ok;

    Ok(json!({
        "ok": overall_ready,
        "workspace": workspace.to_string_lossy(),
        "database": {
            "path": db_path.to_string_lossy(),
            "ready": db_ok,
            "engine": "opensilk-rusqlite (WAL + FTS5)"
        },
        "python": {
            "ready": py_path.is_some(),
            "path": py_path.as_ref().map(|p| p.to_string_lossy().to_string()),
            "version": py_version
        },
        "scrapy": {
            "ready": scrapy_ver.is_some(),
            "version": scrapy_ver
        },
        "playwright": {
            "installed": pw_installed,
            "version": pw_ver,
            "browserReady": browser_ready,
            "hint": pw_hint
        },
        "xlsxwriter": {
            "ready": xlsx_ver.is_some(),
            "version": xlsx_ver
        },
        "aiAgent": {
            "langgraph": py_info.get("langgraph").cloned().unwrap_or(Value::Null),
            "browserUse": py_info.get("browserUse").cloned().unwrap_or(Value::Null),
            "crawl4ai": py_info.get("crawl4ai").cloned().unwrap_or(Value::Null),
            "ready": py_info.get("langgraph").is_some_and(|v| !v.is_null())
                && py_info.get("browserUse").is_some_and(|v| !v.is_null())
                && py_info.get("crawl4ai").is_some_and(|v| !v.is_null()),
            "installHint": "可选增强（默认内置纯 Python 状态机可直接运行）：uv pip install langgraph browser-use crawl4ai"
        },
        "memory": memory,
        "repairCommands": repair_commands
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_health_reports_structured_readiness() {
        let dir = tempfile::tempdir().unwrap();
        let report = check_env_health(dir.path()).unwrap();
        assert_eq!(report["database"]["ready"], true);
        assert!(report["python"]["ready"].is_boolean());
        assert!(report["scrapy"]["ready"].is_boolean());
        assert!(report["playwright"]["browserReady"].is_boolean());
        assert!(report["repairCommands"].is_array());
    }
}
