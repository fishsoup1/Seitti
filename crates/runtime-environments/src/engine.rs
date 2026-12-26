use crate::error::{AppError, ErrorCode};
use crate::model::{BrowserKind, BrowserSource, ResolvedBrowser};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub const CAMOUCAT_VERSION: &str = "159.0-beta.48";
pub const PLAYWRIGHT_BROWSERS_DIR: &str = "playwright";

/// Python interpreter + import path used for managed Firefox/Camoucat probes
/// and engine installation. The Tauri bridge can override it with the app's
/// resolved Playwright interpreter; crate tests auto-discover the worktree venv.
#[derive(Debug, Clone)]
pub struct PythonRuntime {
    pub executable: PathBuf,
    pub python_paths: Vec<PathBuf>,
}

impl PythonRuntime {
    pub fn with_executable(executable: PathBuf, extra_roots: &[PathBuf]) -> Self {
        let mut roots: Vec<PathBuf> = Vec::new();
        if let Some(raw) = std::env::var_os("OPENSILK_RUNTIME_PYTHONPATH") {
            roots.extend(std::env::split_paths(&raw));
        }
        if let Ok(cwd) = std::env::current_dir() {
            roots.push(cwd);
        }
        if let Ok(exe) = std::env::current_exe() {
            roots.push(exe);
        }
        roots.extend(extra_roots.iter().cloned());
        let python_paths = collect_python_paths(&roots);
        Self {
            executable,
            python_paths,
        }
    }

    pub fn discover(extra_roots: &[PathBuf]) -> Option<Self> {
        let executable = discover_python_executable(extra_roots)?;
        Some(Self::with_executable(executable, extra_roots))
    }

    pub fn command(&self, module: &str, args: &[String]) -> Command {
        let mut cmd = Command::new(&self.executable);
        cmd.arg("-m").arg(module).args(args);
        cmd.env("PYTHONPATH", self.python_path_string());
        cmd.env("PYTHONIOENCODING", "utf-8");
        for key in ["PYTHONHOME"] {
            cmd.env_remove(key);
        }
        cmd.stdin(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        cmd
    }

    pub fn python_path_string(&self) -> String {
        std::env::join_paths(&self.python_paths)
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default()
    }
}

fn discover_python_executable(extra_roots: &[PathBuf]) -> Option<PathBuf> {
    let venv_rel: &[&str] = if cfg!(windows) {
        &[".venv", "Scripts", "python.exe"]
    } else {
        &[".venv", "bin", "python3"]
    };
    for key in [
        "OPENSILK_RUNTIME_PYTHON",
        "CC_SCRAPY_PLAYWRIGHT_PYTHON",
        "CC_SCRAPY_PYTHON",
    ] {
        if let Some(value) = std::env::var_os(key) {
            let path = PathBuf::from(value);
            if path.is_absolute() && path.is_file() {
                return Some(path);
            }
        }
    }
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        starts.push(exe);
    }
    starts.extend(extra_roots.iter().cloned());
    for start in starts {
        let mut cur: Option<&Path> = Some(start.as_path());
        for _ in 0..6 {
            let Some(dir) = cur else { break };
            let mut candidate = dir.to_path_buf();
            for part in venv_rel {
                candidate.push(part);
            }
            if candidate.is_file() {
                return Some(candidate);
            }
            cur = dir.parent();
        }
    }
    let bin = if cfg!(windows) { "python.exe" } else { "python3" };
    let probe = Command::new(bin)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if probe.map(|s| s.success()).unwrap_or(false) {
        return Some(PathBuf::from(bin));
    }
    None
}

fn collect_python_paths(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut push = |path: PathBuf| {
        // canonicalized roots carry `\\?\` on Windows; Playwright's Node driver
        // breaks on verbatim paths in PYTHONPATH, so normalize before deduping.
        let path = PathBuf::from(crate::util::display_path(&path));
        if path.is_dir() && !out.contains(&path) {
            out.push(path);
        }
    };
    for root in roots {
        let start = if root.is_file() {
            root.parent().unwrap_or(root)
        } else {
            root.as_path()
        };
        let mut cur: Option<&Path> = Some(start);
        for _ in 0..6 {
            let Some(dir) = cur else { break };
            push(dir.join("engines").join("playwright").join("python"));
            push(dir.join(".pydeps"));
            cur = dir.parent();
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct EngineLocator {
    engine_root: PathBuf,
}

impl EngineLocator {
    pub fn new(runtime_root: &Path) -> Self {
        Self {
            engine_root: runtime_root.join("engines"),
        }
    }

    pub fn engine_root(&self) -> &Path {
        &self.engine_root
    }

    fn firefox_exe_name() -> &'static str {
        if cfg!(windows) {
            "firefox.exe"
        } else {
            "firefox"
        }
    }

    fn camoucat_exe_name() -> &'static str {
        if cfg!(windows) {
            "camoucat.exe"
        } else {
            "camoucat"
        }
    }

    fn managed_firefox_roots(&self) -> Vec<PathBuf> {
        vec![self.engine_root.join(PLAYWRIGHT_BROWSERS_DIR)]
    }

    fn default_playwright_roots() -> Vec<PathBuf> {
        let mut roots = Vec::new();
        if let Some(raw) = std::env::var_os("PLAYWRIGHT_BROWSERS_PATH") {
            if !raw.is_empty() {
                roots.push(PathBuf::from(raw));
                return roots;
            }
        }
        if cfg!(windows) {
            if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                roots.push(PathBuf::from(local).join("ms-playwright"));
            }
        } else if cfg!(target_os = "macos") {
            if let Some(home) = std::env::var_os("HOME") {
                roots.push(PathBuf::from(home).join("Library/Caches/ms-playwright"));
            }
        } else {
            if let Some(cache) = std::env::var_os("XDG_CACHE_HOME") {
                roots.push(PathBuf::from(cache).join("ms-playwright"));
            } else if let Some(home) = std::env::var_os("HOME") {
                roots.push(PathBuf::from(home).join(".cache/ms-playwright"));
            }
        }
        roots
    }

    fn find_firefox_in(&self, root: &Path) -> Option<PathBuf> {
        let entries = std::fs::read_dir(root).ok()?;
        let mut dirs: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.is_dir()
                    && path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|name| name.starts_with("firefox-"))
            })
            .collect();
        dirs.sort();
        dirs.reverse();
        for dir in dirs {
            let candidate = dir.join("firefox").join(Self::firefox_exe_name());
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }

    pub fn searched_firefox_roots(&self) -> Vec<String> {
        let mut roots = self.managed_firefox_roots();
        roots.extend(Self::default_playwright_roots());
        roots
            .into_iter()
            .map(|p| crate::util::display_path(&p))
            .collect()
    }

    pub fn resolve_firefox(&self) -> Result<ResolvedBrowser, AppError> {
        for root in self
            .managed_firefox_roots()
            .into_iter()
            .chain(Self::default_playwright_roots())
        {
            if let Some(exe) = self.find_firefox_in(&root) {
                return Ok(ResolvedBrowser {
                    browser_kind: BrowserKind::Firefox,
                    executable: crate::util::display_path(&exe),
                    source: BrowserSource::AutoDetected,
                    version: None,
                    company: "Mozilla".to_string(),
                    product_name: "Playwright Firefox".to_string(),
                });
            }
        }
        Err(AppError::browser_not_found(
            "未安装 Playwright Firefox 内核；请在运行环境设置中安装 Firefox 引擎",
        )
        .with_details(json!({
            "browser_kind": "firefox",
            "searched_roots": self.searched_firefox_roots(),
        })))
    }

    pub fn revalidate_firefox(
        &self,
        executable: &str,
        source: BrowserSource,
    ) -> Result<ResolvedBrowser, AppError> {
        let canonical = std::fs::canonicalize(executable).map_err(|_| {
            AppError::browser_not_found("快照记录的 Playwright Firefox 内核已不存在（不会自动回退）")
                .with_details(json!({ "browser_kind": "firefox", "path": executable }))
        })?;
        let allowed = self
            .managed_firefox_roots()
            .into_iter()
            .chain(Self::default_playwright_roots())
            .filter_map(|root| std::fs::canonicalize(root).ok())
            .any(|root| canonical.starts_with(root));
        let name_ok = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case(Self::firefox_exe_name()));
        if !allowed || !name_ok {
            return Err(AppError::browser_rejected(
                "快照记录的 Firefox 可执行文件不在受管 Playwright 内核目录内",
            )
            .with_details(json!({ "browser_kind": "firefox", "path": executable })));
        }
        Ok(ResolvedBrowser {
            browser_kind: BrowserKind::Firefox,
            executable: crate::util::display_path(&canonical),
            source,
            version: None,
            company: "Mozilla".to_string(),
            product_name: "Playwright Firefox".to_string(),
        })
    }

    fn find_file_bounded(root: &Path, target_lower: &str, max_depth: usize) -> Option<PathBuf> {
        if !root.is_dir() {
            return None;
        }
        let mut stack = vec![(root.to_path_buf(), 0usize)];
        while let Some((dir, depth)) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    if depth < max_depth {
                        stack.push((path, depth + 1));
                    }
                } else if path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|name| name.eq_ignore_ascii_case(target_lower))
                {
                    return Some(path);
                }
            }
        }
        None
    }

    pub fn searched_camoucat_roots(&self) -> Vec<String> {
        vec![crate::util::display_path(&self.engine_root.join("camoucat"))]
    }

    pub fn resolve_camoucat(&self) -> Result<ResolvedBrowser, AppError> {
        let root = self.engine_root.join("camoucat");
        if let Some(exe) =
            Self::find_file_bounded(&root, Self::camoucat_exe_name(), 4)
        {
            return Ok(ResolvedBrowser {
                browser_kind: BrowserKind::Firefox,
                executable: crate::util::display_path(&exe),
                source: BrowserSource::AutoDetected,
                version: Some(CAMOUCAT_VERSION.to_string()),
                company: "Camoucat".to_string(),
                product_name: "Camoucat (Firefox)".to_string(),
            });
        }
        Err(AppError::browser_not_found(
            "未安装 Camoucat 指纹引擎（camoucat.exe）；请在运行环境设置中安装 Camoucat 引擎",
        )
        .with_details(json!({
            "browser_kind": "firefox",
            "searched_roots": self.searched_camoucat_roots(),
        })))
    }

    pub fn revalidate_camoucat(
        &self,
        executable: &str,
        source: BrowserSource,
    ) -> Result<ResolvedBrowser, AppError> {
        let root = self.engine_root.join("camoucat");
        let canonical = std::fs::canonicalize(executable).map_err(|_| {
            AppError::browser_not_found("快照记录的 Camoucat 引擎已不存在（不会自动回退）")
                .with_details(json!({ "browser_kind": "firefox", "path": executable }))
        })?;
        let root_canonical = std::fs::canonicalize(&root).map_err(|_| {
            AppError::browser_rejected("受管 Camoucat 引擎目录不存在")
                .with_details(json!({ "path": executable }))
        })?;
        let name_ok = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case(Self::camoucat_exe_name()));
        if !canonical.starts_with(&root_canonical) || !name_ok {
            return Err(AppError::browser_rejected(
                "快照记录的 Camoucat 可执行文件不在受管引擎目录内",
            )
            .with_details(json!({ "browser_kind": "firefox", "path": executable })));
        }
        Ok(ResolvedBrowser {
            browser_kind: BrowserKind::Firefox,
            executable: crate::util::display_path(&canonical),
            source,
            version: Some(CAMOUCAT_VERSION.to_string()),
            company: "Camoucat".to_string(),
            product_name: "Camoucat (Firefox)".to_string(),
        })
    }

    pub fn status(&self, python_available: bool) -> Value {
        let camoucat = self.resolve_camoucat();
        let firefox = self.resolve_firefox();
        let entry = |result: Result<ResolvedBrowser, AppError>| match result {
            Ok(resolved) => json!({
                "installed": true,
                "executable": resolved.executable,
                "version": resolved.version,
            }),
            Err(err) => json!({
                "installed": false,
                "executable": Value::Null,
                "version": Value::Null,
                "detail": err.message,
            }),
        };
        json!({
            "engine_root": crate::util::display_path(&self.engine_root),
            "camoucat_version": CAMOUCAT_VERSION,
            "camoucat": entry(camoucat),
            "firefox": entry(firefox),
            "python_available": python_available,
        })
    }

    pub fn install(&self, engine: &str, python: &PythonRuntime) -> Result<Value, AppError> {
        if !matches!(engine, "camoucat" | "firefox") {
            return Err(AppError::validation("engine 必须是 camoucat 或 firefox")
                .with_details(json!({ "field": "engine", "allowed": ["camoucat", "firefox"] })));
        }
        // Node/Playwright CLI on Windows rejects canonical `\\?\C:\...` paths with an
        // EISDIR lstat error; pass the display (stripped) path to the Python installer.
        let engine_root = crate::util::display_path(&self.engine_root);
        let output = python
            .command(
                "opensilk_phase3_worker.runtime_engines",
                &[
                    "--engine-root".to_string(),
                    engine_root,
                    "--engine".to_string(),
                    engine.to_string(),
                ],
            )
            .output()
            .map_err(|err| AppError::launch_failed(format!("启动引擎安装器失败: {err}")))?;
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if !output.status.success() {
            let detail = stdout
                .lines()
                .rev()
                .find(|line| line.trim_start().starts_with('{'))
                .and_then(|line| serde_json::from_str::<Value>(line).ok())
                .and_then(|value| {
                    value
                        .get("error")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .or_else(|| (!stderr.is_empty()).then_some(stderr))
                .unwrap_or_else(|| format!("引擎安装器退出码 {}", output.status));
            return Err(AppError::launch_failed(format!(
                "安装 {engine} 引擎失败: {detail}"
            )));
        }
        Ok(self.status(true))
    }
}

impl PythonRuntime {
    pub fn require(python: Option<&PythonRuntime>) -> Result<&PythonRuntime, AppError> {
        python.ok_or_else(|| {
            AppError::new(
                ErrorCode::LaunchFailed,
                "未找到可用的 Python/Playwright 解释器，无法启动 Firefox/Camoucat 引擎",
            )
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn resolves_only_managed_engines_and_revalidates_under_engine_root() {
        let temp = TempDir::new().unwrap();
        let locator = EngineLocator::new(temp.path());
        assert_eq!(locator.resolve_camoucat().unwrap_err().code, ErrorCode::BrowserNotFound);

        let camoucat_dir = temp.path().join("engines/camoucat/159.0-beta.48");
        std::fs::create_dir_all(&camoucat_dir).unwrap();
        let camoucat = camoucat_dir.join("camoucat.exe");
        std::fs::write(&camoucat, b"stub").unwrap();
        let resolved = locator.resolve_camoucat().unwrap();
        assert_eq!(resolved.browser_kind, BrowserKind::Firefox);
        assert!(resolved.executable.ends_with("camoucat.exe"));

        let revalidated = locator
            .revalidate_camoucat(&resolved.executable, BrowserSource::AutoDetected)
            .unwrap();
        assert_eq!(revalidated.product_name, "Camoucat (Firefox)");

        let outside = temp.path().join("camoucat.exe");
        std::fs::write(&outside, b"stub").unwrap();
        assert_eq!(
            locator
                .revalidate_camoucat(&outside.to_string_lossy(), BrowserSource::AutoDetected)
                .unwrap_err()
                .code,
            ErrorCode::BrowserRejected
        );

        let firefox_dir = temp.path().join("engines/playwright/firefox-1538/firefox");
        std::fs::create_dir_all(&firefox_dir).unwrap();
        let firefox = firefox_dir.join("firefox.exe");
        std::fs::write(&firefox, b"stub").unwrap();
        let resolved_fx = locator.resolve_firefox().unwrap();
        assert_eq!(resolved_fx.browser_kind, BrowserKind::Firefox);
        assert!(resolved_fx.executable.ends_with("firefox.exe"));
        assert!(locator
            .revalidate_firefox(&outside.to_string_lossy(), BrowserSource::AutoDetected)
            .is_err());
    }

    #[test]
    fn status_distinguishes_installed_engines_and_install_rejects_unknown_names() {
        let temp = TempDir::new().unwrap();
        let locator = EngineLocator::new(temp.path());
        let status = locator.status(false);
        assert_eq!(status["camoucat"]["installed"], false);
        assert_eq!(status["python_available"], false);
        let python = PythonRuntime { executable: PathBuf::from("python"), python_paths: vec![] };
        let err = locator.install("safari", &python).unwrap_err();
        assert_eq!(err.code, ErrorCode::Validation);
    }
}
