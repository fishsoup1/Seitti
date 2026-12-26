//! A single polled worker process keeps the window interactive without a thread pool.
use crate::{Result, read_text, workflow::Plan, write_generated};
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

fn python_capability_score(p: &Path) -> u8 {
    if !p.is_absolute() || !p.is_file() {
        return 0;
    }
    let probe = concat!(
        "import sys, importlib.util as u; ",
        "sys.exit(0) if sys.version_info < (3, 9) else None; ",
        "s = 1 + (4 if u.find_spec('scrapy') else 0) + (2 if u.find_spec('playwright') else 0) + (1 if u.find_spec('xlsxwriter') else 0); ",
        "print(s)"
    );
    let mut cmd = Command::new(p);
    cmd.args(["-I", "-c", probe]).stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let Ok(out) = cmd.output() else {
        return 0;
    };
    if !out.status.success() {
        return 0;
    }
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<u8>()
        .unwrap_or(0)
}

fn runnable_python(p: &Path) -> bool {
    python_capability_score(p) > 0
}

fn discover_python() -> Option<PathBuf> {
    let py_bin = if cfg!(windows) {
        "python.exe"
    } else {
        "python3"
    };
    let venv_rel = if cfg!(windows) {
        ".venv/Scripts/python.exe"
    } else {
        ".venv/bin/python3"
    };

    let mut ordered: Vec<PathBuf> = Vec::new();
    let mut push_unique = |cand: PathBuf| {
        if cand.is_absolute() && cand.is_file() && !ordered.contains(&cand) {
            ordered.push(cand);
        }
    };

    if let Ok(cwd) = env::current_dir() {
        let mut cur: Option<&Path> = Some(cwd.as_path());
        for _ in 0..3 {
            let Some(dir) = cur else { break };
            push_unique(dir.join(venv_rel));
            cur = dir.parent();
        }
    }
    if let Ok(exe) = env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..4 {
            let Some(dir) = cur else { break };
            push_unique(dir.join(venv_rel));
            cur = dir.parent();
        }
    }
    for key in ["PYENV", "PYENV_ROOT", "PYENV_HOME"] {
        if let Some(root) = env::var_os(key) {
            let root = PathBuf::from(root);
            if let Ok(v) = fs::read_to_string(root.join("version")) {
                let v = v.trim();
                if v.chars().all(|x| x == '.' || x.is_ascii_digit()) {
                    push_unique(root.join("versions").join(v).join(py_bin));
                }
            }
            if let Ok(entries) = fs::read_dir(root.join("versions")) {
                let mut vers: Vec<PathBuf> =
                    entries.flatten().map(|e| e.path().join(py_bin)).collect();
                vers.sort();
                vers.reverse();
                for v in vers {
                    push_unique(v);
                }
            }
        }
    }
    if let Some(path) = env::var_os("PATH") {
        for folder in env::split_paths(&path) {
            let low = folder.to_string_lossy().to_ascii_lowercase();
            if !folder.is_absolute() || low.ends_with("windowsapps") || low.contains("shims") {
                continue;
            }
            push_unique(folder.join(py_bin));
        }
    }
    for env_key in ["APPDATA", "LOCALAPPDATA"] {
        if let Some(base) = env::var_os(env_key) {
            let uv_dir = PathBuf::from(base).join("uv").join("python");
            if let Ok(entries) = fs::read_dir(uv_dir) {
                let mut vers: Vec<PathBuf> =
                    entries.flatten().map(|e| e.path().join(py_bin)).collect();
                vers.sort();
                vers.reverse();
                for v in vers {
                    push_unique(v);
                }
            }
        }
    }

    let mut best_path: Option<PathBuf> = None;
    let mut best_score: u8 = 0;
    for cand in ordered {
        let sc = python_capability_score(&cand);
        if sc > best_score {
            best_score = sc;
            best_path = Some(cand);
            if best_score >= 8 {
                break;
            }
        }
    }
    best_path
}

pub fn interpreter() -> Option<PathBuf> {
    if let Some(value) = env::var_os("CC_SCRAPY_PYTHON") {
        let p = PathBuf::from(value);
        return (p.is_absolute() && p.is_file()).then_some(p);
    }
    if let Some(home) = env::var_os("VIRTUAL_ENV") {
        static VENV_PYTHON: OnceLock<Mutex<Option<(std::ffi::OsString, Option<PathBuf>)>>> =
            OnceLock::new();
        let cache = VENV_PYTHON.get_or_init(|| Mutex::new(None));
        let cached = cache
            .lock()
            .ok()
            .and_then(|g| g.as_ref().filter(|(k, _)| *k == home).map(|(_, v)| v.clone()));
        let resolved = match cached {
            Some(v) => v,
            None => {
                let path = PathBuf::from(&home).join(if cfg!(windows) {
                    "Scripts/python.exe"
                } else {
                    "bin/python3"
                });
                let found = runnable_python(&path).then_some(path);
                if let Ok(mut g) = cache.lock() {
                    *g = Some((home, found.clone()));
                }
                found
            }
        };
        if let Some(path) = resolved {
            return Some(path);
        }
    }
    static AUTO_PYTHON: OnceLock<Option<PathBuf>> = OnceLock::new();
    AUTO_PYTHON.get_or_init(discover_python).clone()
}

pub struct Job {
    child: Child,
    dir: tempfile::TempDir,
    start: Instant,
    timeout: Duration,
    plan: Plan,
}
pub struct Report {
    pub summary: Value,
    pub rows: Vec<Value>,
    pub columns: Vec<String>,
}
impl Report {
    pub fn encode(&self, kind: &str) -> Result<Vec<u8>> {
        match kind {
            "json" => serde_json::to_vec_pretty(&self.rows).map_err(|e| e.to_string()),
            "jsonl" => {
                let mut data = Vec::new();
                for row in &self.rows {
                    serde_json::to_writer(&mut data, row).map_err(|e| e.to_string())?;
                    data.push(b'\n');
                }
                Ok(data)
            }
            "csv" => {
                let mut csv = String::from("\u{feff}");
                csv.push_str(
                    &self
                        .columns
                        .iter()
                        .map(|k| csv_value(&json!(k)))
                        .collect::<Vec<_>>()
                        .join(","),
                );
                csv.push_str("\r\n");
                for row in &self.rows {
                    csv.push_str(
                        &self
                            .columns
                            .iter()
                            .map(|k| csv_value(&row[k]))
                            .collect::<Vec<_>>()
                            .join(","),
                    );
                    csv.push_str("\r\n");
                }
                Ok(csv.into_bytes())
            }
            _ => Err("不支持该格式".into()),
        }
    }
}
fn csv_value(v: &Value) -> String {
    let mut s = if v.is_null() {
        String::new()
    } else if let Some(s) = v.as_str() {
        s.into()
    } else {
        v.to_string()
    };
    if v.is_string()
        && (s.trim_start().starts_with(['=', '+', '-', '@']) || s.starts_with(['\t', '\r', '\n']))
    {
        s.insert(0, '\'');
    }
    format!("\"{}\"", s.replace('"', "\"\""))
}
fn tail(path: &Path) -> String {
    let mut data = Vec::new();
    if let Ok(mut f) = File::open(path) {
        let len = f.metadata().map(|m| m.len()).unwrap_or_default();
        let _ = f.seek(SeekFrom::Start(len.saturating_sub(2400)));
        let _ = f.take(2400).read_to_end(&mut data);
    }
    String::from_utf8_lossy(&data).trim().to_owned()
}
impl Job {
    pub fn start(plan: &Plan, sample: &str, live: bool) -> Result<Self> {
        if live && plan.local_only {
            return Err("本地样本草稿不能联网，请使用本地试跑。".into());
        }
        let python =
            interpreter().ok_or("未找到 Python 解释器，请设置 CC_SCRAPY_PYTHON 为绝对路径。")?;
        if !live && sample.trim().is_empty() {
            return Err("先载入本地样本".into());
        }
        if live
            && url::Url::parse(&plan.start_url)
                .ok()
                .and_then(|v| v.host_str().map(String::from))
                .is_none_or(|host| host.ends_with(".invalid") || host == "localhost")
        {
            return Err("演示地址只支持本地试跑，请换为你获授权的公开地址。".into());
        }
        let dir = tempfile::Builder::new()
            .prefix("cc-scrapy-")
            .tempdir()
            .map_err(|e| e.to_string())?;
        write_generated(dir.path(), plan, sample)?;
        let stream = |name: &str| {
            File::create_new(dir.path().join(name))
                .map(Stdio::from)
                .map_err(|e| e.to_string())
        };
        let mut cmd = Command::new(python);
        cmd.args(["-I", "-B", "-X", "utf8", "spider.py"])
            .current_dir(dir.path())
            .stdin(Stdio::null())
            .stdout(stream("metrics.log")?)
            .stderr(stream("events.log")?);
        for key in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "SCRAPY_SETTINGS_MODULE",
            "SCRAPY_PROJECT",
            "SCRAPY_FEED_URI",
            "PYTHONPATH",
            "PYTHONHOME",
        ] {
            cmd.env_remove(key);
        }
        if live {
            cmd.arg("--live");
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let child = cmd.spawn().map_err(|e| format!("无法启动 Python：{e}"))?;
        Ok(Self {
            child,
            dir,
            start: Instant::now(),
            timeout: Duration::from_secs(if live { 180 } else { 45 }),
            plan: plan.clone(),
        })
    }
    fn collect(&self) -> Result<Report> {
        let raw = read_text(&self.dir.path().join("items.jsonl"), 8 * 1024 * 1024 + 10)?;
        let rows: Vec<Value> = raw
            .lines()
            .map(serde_json::from_str)
            .collect::<std::result::Result<_, _>>()
            .map_err(|e| e.to_string())?;
        let metrics: Value =
            serde_json::from_str(&read_text(&self.dir.path().join("metrics.log"), 8192)?)
                .map_err(|e| e.to_string())?;
        if metrics["count"].as_u64() != Some(rows.len() as u64) {
            return Err("结果条数与执行记录不一致".into());
        }
        let columns = self
            .plan
            .fields
            .iter()
            .map(|f| f.name.clone())
            .collect::<Vec<_>>();
        let missing = rows
            .iter()
            .flat_map(|r| columns.iter().map(move |c| &r[c]))
            .filter(|v| v.is_null() || v.as_str().is_some_and(|s| s.trim().is_empty()))
            .count();
        let unique = rows
            .iter()
            .map(Value::to_string)
            .collect::<std::collections::HashSet<_>>()
            .len();
        let mut preview_len = 0usize;
        let preview: Vec<_> = rows
            .iter()
            .take(50)
            .take_while(|r| {
                preview_len += r.to_string().len();
                preview_len <= 256 * 1024
            })
            .collect();
        let summary = json!({"rows":preview,"count":rows.len(),"columns":&columns,"missing":missing,
            "duplicates":rows.len()-unique,"ms":self.start.elapsed().as_millis() as u64,
            "pages":metrics["pages"],"scrapy":metrics["scrapy"],"live":metrics["live"]});
        Ok(Report {
            summary,
            rows,
            columns,
        })
    }
    pub fn poll(&mut self) -> Result<Option<Report>> {
        if let Some(status) = self.child.try_wait().map_err(|e| e.to_string())? {
            if !status.success() {
                let msg = tail(&self.dir.path().join("events.log"));
                if msg.contains("No module named 'scrapy'") {
                    return Err("当前 Python 未安装 Scrapy。请把 CC_SCRAPY_PYTHON 指向已装 Scrapy 的 python.exe。".into());
                }
                return Err(if msg.is_empty() {
                    format!("Scrapy 退出：{status}")
                } else {
                    msg
                });
            }
            return self.collect().map(Some);
        }
        if self.start.elapsed() > self.timeout {
            self.cancel();
            return Err("已超时，当前任务已取消。".into());
        }
        Ok(None)
    }
    pub fn cancel(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}
impl Drop for Job {
    fn drop(&mut self) {
        self.cancel();
    }
}
