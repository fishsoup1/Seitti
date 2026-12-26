use crate::{
    MAX_SAMPLE, Result, dsl_v2::validate_dsl_v2, engine::interpreter,
    memory_guard::check_memory_pressure,
};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::OnceLock,
};

const DRIVER_PY: &str = include_str!("playwright_driver.py");
const EXTRACT_PY: &str = include_str!("playwright_extract.py");
const ADAPTIVE_LOCATOR_PY: &str = include_str!("adaptive_locator.py");
const RUNTIME_SUPPORT_PY: &str = include_str!("runtime_support.py");
const BROWSER_OBSERVE_PY: &str = include_str!("browser_observe.py");

fn has_playwright(p: &Path) -> bool {
    if !p.is_absolute() || !p.is_file() {
        return false;
    }
    let mut cmd = Command::new(p);
    cmd.args([
        "-I",
        "-c",
        "import importlib.util as u, sys; sys.exit(0 if u.find_spec('playwright') else 1)",
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.status().is_ok_and(|s| s.success())
}

pub fn playwright_interpreter() -> Option<PathBuf> {
    if let Some(v) = env::var_os("CC_SCRAPY_PLAYWRIGHT_PYTHON") {
        let p = PathBuf::from(v);
        if p.is_absolute() && p.is_file() {
            return Some(p);
        }
    }
    static PW_PY: OnceLock<Option<PathBuf>> = OnceLock::new();
    if let Some(found) = PW_PY.get_or_init(|| {
        let py_bin = if cfg!(windows) {
            "python.exe"
        } else {
            "python3"
        };
        if let Some(default_py) = interpreter()
            && has_playwright(&default_py)
        {
            return Some(default_py);
        }
        for key in ["PYENV", "PYENV_ROOT", "PYENV_HOME"] {
            if let Some(root) = env::var_os(key)
                && let Ok(entries) = fs::read_dir(PathBuf::from(root).join("versions"))
            {
                for e in entries.flatten() {
                    let cand = e.path().join(py_bin);
                    if has_playwright(&cand) {
                        return Some(cand);
                    }
                }
            }
        }
        None
    }) {
        return Some(found.clone());
    }
    interpreter()
}

pub fn probe_playwright() -> Result<Value> {
    let Some(py) = playwright_interpreter() else {
        return Ok(json!({
            "installed": false,
            "version": Value::Null,
            "browserReady": false,
            "hint": "未检测到本机 Python 3 解释器"
        }));
    };
    let dir = tempfile::Builder::new()
        .prefix("cc-pw-probe-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let driver = dir.path().join("driver.py");
    fs::write(&driver, DRIVER_PY).map_err(|e| e.to_string())?;
    fs::write(dir.path().join("playwright_extract.py"), EXTRACT_PY).map_err(|e| e.to_string())?;
    fs::write(dir.path().join("adaptive_locator.py"), ADAPTIVE_LOCATOR_PY).map_err(|e| e.to_string())?;
    fs::write(dir.path().join("browser_observe.py"), BROWSER_OBSERVE_PY).map_err(|e| e.to_string())?;
    fs::write(dir.path().join("runtime_support.py"), RUNTIME_SUPPORT_PY).map_err(|e| e.to_string())?;
    let out = Command::new(py)
        .args(["-I", "-X", "utf8"])
        .arg(&driver)
        .arg("--probe")
        .output()
        .map_err(|e| format!("无法启动 Python 探测 Playwright：{e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Ok(json!({
            "installed": false,
            "version": Value::Null,
            "browserReady": false,
            "hint": if err.is_empty() { "Playwright 探测进程异常退出".into() } else { err }
        }));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut parsed: Value = serde_json::from_str(text.trim())
        .map_err(|e| format!("Playwright 探测输出格式异常：{e}"))?;
    if let Some(obj) = parsed.as_object_mut() {
        obj.insert(
            "memory".into(),
            serde_json::to_value(check_memory_pressure(85)).unwrap_or(Value::Null),
        );
    }
    Ok(parsed)
}

pub fn dry_run_playwright_sample(
    dsl: &Value,
    sample: &str,
    resume_offset: usize,
) -> Result<Value> {
    let checked = validate_dsl_v2(dsl)?;
    if sample.trim().is_empty() || sample.len() > MAX_SAMPLE {
        return Err("本地样本不能为空且不得超过 1 MiB".into());
    }
    let py =
        playwright_interpreter().ok_or_else(|| "未检测到本机 Python 3 解释器".to_string())?;
    let dir = tempfile::Builder::new()
        .prefix("cc-pw-dry-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let driver = dir.path().join("driver.py");
    let dsl_path = dir.path().join("dsl.json");
    let sample_path = dir.path().join("sample.html");
    fs::write(&driver, DRIVER_PY).map_err(|e| e.to_string())?;
    fs::write(dir.path().join("playwright_extract.py"), EXTRACT_PY).map_err(|e| e.to_string())?;
    fs::write(dir.path().join("adaptive_locator.py"), ADAPTIVE_LOCATOR_PY).map_err(|e| e.to_string())?;
    fs::write(dir.path().join("browser_observe.py"), BROWSER_OBSERVE_PY).map_err(|e| e.to_string())?;
    fs::write(dir.path().join("runtime_support.py"), RUNTIME_SUPPORT_PY).map_err(|e| e.to_string())?;
    fs::write(
        &dsl_path,
        serde_json::to_vec(&checked).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    fs::write(&sample_path, sample.as_bytes()).map_err(|e| e.to_string())?;

    let out = Command::new(py)
        .args(["-I", "-X", "utf8"])
        .arg(&driver)
        .arg("--dry-run")
        .arg(&dsl_path)
        .arg(&sample_path)
        .arg(resume_offset.to_string())
        .output()
        .map_err(|e| format!("启动 Playwright 试跑失败：{e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(if err.is_empty() {
            "Playwright 离线试跑失败，请先确认已安装 playwright 与 Chromium 内核。".into()
        } else {
            err
        });
    }
    let text = String::from_utf8_lossy(&out.stdout);
    serde_json::from_str(text.trim()).map_err(|e| format!("Playwright 试跑结果解析失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_returns_structured_status() {
        let res = probe_playwright().unwrap();
        assert!(res.get("installed").and_then(Value::as_bool).is_some());
        assert!(res.get("browserReady").and_then(Value::as_bool).is_some());
        assert!(res.get("hint").and_then(Value::as_str).is_some());
    }

    #[test]
    fn dry_run_validates_inputs_before_spawning_python() {
        let bad_dsl = json!({"version": "1.0"});
        assert!(dry_run_playwright_sample(&bad_dsl, "<p>ok</p>", 0).is_err());

        let valid = json!({
            "version": "2.0",
            "name": "测试",
            "enginePolicy": "playwright",
            "root": {
                "id": "nav1",
                "type": "navigate",
                "name": "打开",
                "url": "https://example.invalid/",
                "children": [
                    {
                        "id": "ext1",
                        "type": "extract_data",
                        "name": "提取",
                        "fields": [{"id": "f1", "name": "标题"}]
                    }
                ]
            }
        });
        assert!(dry_run_playwright_sample(&valid, "   ", 0).is_err());
    }
}
