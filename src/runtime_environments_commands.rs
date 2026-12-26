//! OpenSilk R2 运行环境设置桥接（原生 Tauri 适配器）。
//!
//! 只暴露设置页需要的窄白名单操作，并复用 R1 crate 的 JSON IPC 校验与后端策略：
//! - 后端实例在首次实际调用白名单操作时才打开，数据落在 `<app_data_dir>/runtime-environments/`；
//! - 不暴露 `run.prepare` / `run.launch_plan` / `run.get_snapshot` / `run.list_snapshots` /
//!   `run.cleanup_profile` 等 R1 内部运行计划入口，也不接受自定义启动参数、profile 路径或任意文件读写；
//! - 浏览器显式路径始终交给 R1 后端校验（标准安装路径 + Authenticode 厂商校验），即使调用方绕过
//!   文件选择器直接发送 IPC 也会被拒绝；
//! - 原生文件选择器只用于挑选候选可执行文件，返回的路径在保存时仍必须通过后端校验。

use runtime_environments::{
    handle_request, AppError, BrowserKind, PythonRuntime, RuntimeBackend,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, Manager, State, Webview};

/// 设置页允许触达的 R1 IPC 命令白名单（顺序固定，不做通用代理）。
pub const ALLOWED_COMMANDS: [&str; 10] = [
    "system.info",
    "environment.list",
    "environment.create",
    "environment.update",
    "environment.set_default",
    "environment.delete",
    "browser.detect",
    "environment.probe",
    "engine.status",
    "engine.install",
];

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RuntimeBridgeError {
    pub code: String,
    pub message: String,
    pub details: Value,
}

impl RuntimeBridgeError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            details: Value::Null,
        }
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new("invalid_request", message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("internal", message)
    }
}

impl From<AppError> for RuntimeBridgeError {
    fn from(error: AppError) -> Self {
        let code = serde_json::to_value(error.code)
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| "internal".to_string());
        Self {
            code,
            message: error.message,
            details: error.details,
        }
    }
}

/// 懒打开的运行环境服务：创建时不触碰文件系统；首次白名单操作才缓存应用数据根并打开 R1 后端。
/// 后端连接按操作打开、不跨操作持锁，慢探测/检测在线程池中运行，期间列表、编辑和取消不会被阻塞。
#[derive(Clone, Default)]
pub struct RuntimeEnvironmentService {
    inner: Arc<RuntimeEnvironmentServiceInner>,
}

#[derive(Default)]
struct RuntimeEnvironmentServiceInner {
    data_root: Mutex<Option<PathBuf>>,
    opened: AtomicBool,
    python: Option<PythonRuntime>,
    discover_python: Option<fn() -> Option<PythonRuntime>>,
}

impl RuntimeEnvironmentService {
    pub fn new() -> Self {
        Self::default()
    }

    /// Tauri 桥接入口：由应用提供已解析的 Playwright Python 解释器/导入路径。
    pub fn new_with_python(python: Option<PythonRuntime>) -> Self {
        Self {
            inner: Arc::new(RuntimeEnvironmentServiceInner {
                python,
                ..RuntimeEnvironmentServiceInner::default()
            }),
        }
    }

    // Resolve on the command's blocking worker, never on the window creation path.
    pub fn with_python_discovery(discover: fn() -> Option<PythonRuntime>) -> Self {
        Self {
            inner: Arc::new(RuntimeEnvironmentServiceInner {
                discover_python: Some(discover),
                ..RuntimeEnvironmentServiceInner::default()
            }),
        }
    }

    #[allow(dead_code)] // Used by runtime-environments/r2-fixture harness and contract tests.
    pub fn is_open(&self) -> bool {
        self.inner.opened.load(Ordering::Acquire)
    }

    fn assert_allowed(command: &str) -> Result<(), RuntimeBridgeError> {
        if ALLOWED_COMMANDS.contains(&command) {
            Ok(())
        } else {
            Err(RuntimeBridgeError::invalid_request(format!(
                "操作不在运行环境设置桥接白名单内: {command}"
            )))
        }
    }

    fn resolve_root(
        &self,
        resolve: impl FnOnce() -> Result<PathBuf, RuntimeBridgeError>,
    ) -> Result<PathBuf, RuntimeBridgeError> {
        {
            let guard = self
                .inner
                .data_root
                .lock()
                .map_err(|_| RuntimeBridgeError::internal("运行环境数据根锁已损坏"))?;
            if let Some(root) = guard.as_ref() {
                return Ok(root.clone());
            }
        }
        let root = resolve()?;
        let mut guard = self
            .inner
            .data_root
            .lock()
            .map_err(|_| RuntimeBridgeError::internal("运行环境数据根锁已损坏"))?;
        Ok(guard.get_or_insert(root).clone())
    }

    fn build_request(command: &str, payload: Value) -> Result<String, RuntimeBridgeError> {
        let payload = if payload.is_null() { json!({}) } else { payload };
        let request = json!({
            "id": "r2-settings",
            "command": command,
            "payload": payload,
        });
        serde_json::to_string(&request)
            .map_err(|error| RuntimeBridgeError::internal(format!("请求序列化失败: {error}")))
    }

    fn execute_request(
        &self,
        data_root: &Path,
        raw: &str,
    ) -> Result<Value, RuntimeBridgeError> {
        // 每次操作独立打开 R1 后端（独立 SQLite 连接），不在诊断期间持有全局后端锁；
        // R1 内部以 revision 事务保持冲突语义，SQLite busy_timeout 处理并发写入。
        let python = self.inner.python.clone()
            .or_else(|| self.inner.discover_python.and_then(|discover| discover()));
        let backend = match python {
            Some(python) => RuntimeBackend::open_with_python(data_root, python),
            None => RuntimeBackend::open(data_root),
        }
        .map_err(RuntimeBridgeError::from)?;
        self.inner.opened.store(true, Ordering::Release);
        let response = handle_request(&backend, raw);
        if response.ok {
            Ok(response.data)
        } else {
            Err(response
                .error
                .map(RuntimeBridgeError::from)
                .unwrap_or_else(|| RuntimeBridgeError::internal("运行环境后端返回了空错误")))
        }
    }

    /// 在当前应用数据根上执行一条白名单操作。`resolve_root` 只在首次调用时求值。
    #[allow(dead_code)] // Used via invoke_at by runtime-environments/r2-fixture.
    pub fn invoke(
        &self,
        resolve_root: impl FnOnce() -> Result<PathBuf, RuntimeBridgeError>,
        command: &str,
        payload: Value,
    ) -> Result<Value, RuntimeBridgeError> {
        Self::assert_allowed(command)?;
        let raw = Self::build_request(command, payload)?;
        let root = self.resolve_root(resolve_root)?;
        self.execute_request(&root, &raw)
    }

    /// 在已经确定的根目录上执行一条白名单操作（异步阻塞池与固定根测试入口使用）。
    pub fn invoke_resolved(
        &self,
        data_root: &Path,
        command: &str,
        payload: Value,
    ) -> Result<Value, RuntimeBridgeError> {
        Self::assert_allowed(command)?;
        let raw = Self::build_request(command, payload)?;
        self.execute_request(data_root, &raw)
    }

    /// 固定数据根入口（测试夹具与窄测试桥使用；生产走应用自己的 app_data_dir）。
    #[allow(dead_code)] // Used by runtime-environments/r2-fixture harness and contract tests.
    pub fn invoke_at(
        &self,
        data_root: &Path,
        command: &str,
        payload: Value,
    ) -> Result<Value, RuntimeBridgeError> {
        self.invoke(|| Ok(data_root.to_path_buf()), command, payload)
    }
}

/// 主窗口本地源校验：与应用现有本地资料 IPC 使用同一套来源边界。
pub fn ensure_main_origin(label: &str, url: &tauri::Url) -> Result<(), RuntimeBridgeError> {
    let local = matches!(
        (url.scheme(), url.host_str()),
        ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))
    );
    if label == "main" && local && url.port().is_none() && matches!(url.path(), "/" | "/index.html") {
        Ok(())
    } else {
        Err(RuntimeBridgeError::invalid_request(
            "只允许在 OpenSilk 主窗口访问运行环境设置。",
        ))
    }
}

fn guard_webview(webview: &Webview) -> Result<(), RuntimeBridgeError> {
    let url = webview
        .url()
        .map_err(|error| RuntimeBridgeError::invalid_request(format!("无法确认调用来源: {error}")))?;
    ensure_main_origin(webview.label(), &url)
}

pub fn resolve_app_data_root(app: &AppHandle) -> Result<PathBuf, RuntimeBridgeError> {
    app.path()
        .app_data_dir()
        .map_err(|error| RuntimeBridgeError::internal(format!("无法定位应用数据目录: {error}")))
}

/// 慢操作（浏览器检测、健康探测）走 Tauri 阻塞线程池：先校验来源并捕获应用自有数据根，
/// 再在后台线程独立打开 R1 后端，避免占用 UI 线程或跨操作共享后端锁。
async fn run_whitelisted_blocking(
    app: AppHandle,
    webview: Webview,
    state: State<'_, RuntimeEnvironmentService>,
    command: &'static str,
    payload: Value,
) -> Result<Value, RuntimeBridgeError> {
    guard_webview(&webview)?;
    RuntimeEnvironmentService::assert_allowed(command)?;
    let service = state.inner().clone();
    let root = service.resolve_root(|| resolve_app_data_root(&app))?;
    tauri::async_runtime::spawn_blocking(move || service.invoke_resolved(&root, command, payload))
        .await
        .map_err(|error| RuntimeBridgeError::internal(format!("运行环境后台任务失败: {error}")))?
}

#[tauri::command]
pub async fn runtime_environment_system_info(
    app: AppHandle,
    webview: Webview,
    state: State<'_, RuntimeEnvironmentService>,
) -> Result<Value, RuntimeBridgeError> {
    run_whitelisted_blocking(app, webview, state, "system.info", json!({})).await
}

#[tauri::command]
pub async fn runtime_environment_list(
    app: AppHandle,
    webview: Webview,
    state: State<'_, RuntimeEnvironmentService>,
) -> Result<Value, RuntimeBridgeError> {
    run_whitelisted_blocking(app, webview, state, "environment.list", json!({})).await
}

#[tauri::command]
pub async fn runtime_environment_create(
    app: AppHandle,
    webview: Webview,
    state: State<'_, RuntimeEnvironmentService>,
    payload: Value,
) -> Result<Value, RuntimeBridgeError> {
    run_whitelisted_blocking(app, webview, state, "environment.create", payload).await
}

#[tauri::command]
pub async fn runtime_environment_update(
    app: AppHandle,
    webview: Webview,
    state: State<'_, RuntimeEnvironmentService>,
    payload: Value,
) -> Result<Value, RuntimeBridgeError> {
    run_whitelisted_blocking(app, webview, state, "environment.update", payload).await
}

#[tauri::command]
pub async fn runtime_environment_set_default(
    app: AppHandle,
    webview: Webview,
    state: State<'_, RuntimeEnvironmentService>,
    payload: Value,
) -> Result<Value, RuntimeBridgeError> {
    run_whitelisted_blocking(app, webview, state, "environment.set_default", payload).await
}

#[tauri::command]
pub async fn runtime_environment_delete(
    app: AppHandle,
    webview: Webview,
    state: State<'_, RuntimeEnvironmentService>,
    payload: Value,
) -> Result<Value, RuntimeBridgeError> {
    run_whitelisted_blocking(app, webview, state, "environment.delete", payload).await
}

#[tauri::command]
pub async fn runtime_environment_detect_browsers(
    app: AppHandle,
    webview: Webview,
    state: State<'_, RuntimeEnvironmentService>,
) -> Result<Value, RuntimeBridgeError> {
    run_whitelisted_blocking(app, webview, state, "browser.detect", json!({})).await
}

#[tauri::command]
pub async fn runtime_environment_probe(
    app: AppHandle,
    webview: Webview,
    state: State<'_, RuntimeEnvironmentService>,
    payload: Value,
) -> Result<Value, RuntimeBridgeError> {
    run_whitelisted_blocking(app, webview, state, "environment.probe", payload).await
}

#[tauri::command]
pub async fn runtime_environment_engine_status(
    app: AppHandle,
    webview: Webview,
    state: State<'_, RuntimeEnvironmentService>,
) -> Result<Value, RuntimeBridgeError> {
    run_whitelisted_blocking(app, webview, state, "engine.status", json!({})).await
}

#[tauri::command]
pub async fn runtime_environment_install_engine(
    app: AppHandle,
    webview: Webview,
    state: State<'_, RuntimeEnvironmentService>,
    payload: Value,
) -> Result<Value, RuntimeBridgeError> {
    run_whitelisted_blocking(app, webview, state, "engine.install", payload).await
}

fn standard_program_files_hint() -> Option<PathBuf> {
    for key in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(root) = std::env::var_os(key) {
            let path = PathBuf::from(root);
            if path.is_dir() {
                return Some(path);
            }
        }
    }
    None
}

/// 原生文件选择器只用于挑选标准浏览器候选文件；取消返回 `Ok(None)`，文件名与当前浏览器类型
/// 不匹配时直接拒绝。即便绕过这里的文件名预检，保存时 R1 后端仍会校验标准路径与签名。
pub fn pick_executable_with(
    kind: BrowserKind,
    pick: impl FnOnce() -> Option<PathBuf>,
) -> Result<Option<String>, RuntimeBridgeError> {
    let Some(path) = pick() else {
        return Ok(None);
    };
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    if !name.eq_ignore_ascii_case(kind.executable_name()) {
        return Err(RuntimeBridgeError::new(
            "validation",
            format!(
                "只能选择标准安装的 {}（{}）。",
                kind.executable_name(),
                kind.as_str()
            ),
        ));
    }
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn runtime_environment_pick_executable(
    webview: Webview,
    kind: String,
) -> Result<Option<String>, RuntimeBridgeError> {
    guard_webview(&webview)?;
    let kind = BrowserKind::parse(&kind).map_err(RuntimeBridgeError::from)?;
    if !kind.is_system_browser() {
        return Err(RuntimeBridgeError::new(
            "validation",
            "Firefox 与 Camoucat 引擎由应用托管，不能手动选择可执行文件。",
        ));
    }
    tauri::async_runtime::spawn_blocking(move || {
        pick_executable_with(kind, || {
            let mut dialog = rfd::FileDialog::new()
                .set_title(format!(
                    "选择标准安装的 {}（{}）",
                    kind.executable_name(),
                    kind.as_str()
                ))
                .add_filter(kind.executable_name(), &["exe"]);
            if let Some(dir) = standard_program_files_hint() {
                dialog = dialog.set_directory(dir);
            }
            dialog.pick_file()
        })
    })
    .await
    .map_err(|error| RuntimeBridgeError::internal(format!("打开文件选择器失败: {error}")))?
}