use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;
use tauri::{AppHandle, State, Webview};

use opensilk::local_parallel_demo::caller_guard::ensure_trusted_main_origin;
use opensilk::local_parallel_demo::{
    DemoConfig, Phase4Service, PhaseError, RuntimePaths, StartDemoRequest, WorkerKind,
};

pub struct LocalParallelDemoState {
    service: Arc<Phase4Service>,
}

impl LocalParallelDemoState {
    fn new(service: Phase4Service) -> Self {
        Self {
            service: Arc::new(service),
        }
    }
}

fn resolve_project_root() -> PathBuf {
    let manifest_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if manifest_root
        .join("engines").join("playwright")
        .join("python")
        .join("worker_entry.py")
        .is_file()
    {
        return manifest_root;
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(1).take(4) {
            if ancestor
                .join("engines").join("playwright")
                .join("python")
                .join("worker_entry.py")
                .is_file()
            {
                return ancestor.to_path_buf();
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        if cwd
            .join("engines").join("playwright")
            .join("python")
            .join("worker_entry.py")
            .is_file()
        {
            return cwd;
        }
    }
    manifest_root
}

fn demo_state_root() -> PathBuf {
    std::env::temp_dir().join("opensilk-local-parallel-demo")
}

/// Desktop browser start/resume may only be driven by the app's trusted local
/// primary webview, matching the R2 Settings origin boundary. Rejects foreign
/// webviews/external origins before any runtime root setup, DB mutation or launch.
fn guard_browser_webview(webview: &Webview) -> Result<(), String> {
    let url = webview
        .url()
        .map_err(|error| format!("invalid_request: 无法确认调用来源: {error}"))?;
    ensure_trusted_main_origin(
        webview.label(),
        url.scheme(),
        url.host_str(),
        url.port(),
        url.path(),
    )
    .map_err(|message| format!("invalid_request: {message}"))
}

/// Use the exact same AppHandle-derived data root as R2 Settings; never guess
/// `APPDATA/<identifier>` or any platform-specific location.
fn resolve_runtime_data_root(app: &AppHandle) -> Result<PathBuf, String> {
    crate::runtime_environments_commands::resolve_app_data_root(app)
        .map_err(|error| format!("{}: {}", error.code, error.message))
}

/// Authorize the caller and late-initialize the Phase4 service runtime root
/// from the app handle. Rejected callers never reach this root setup.
fn authorize_browser_runtime(
    app: &AppHandle,
    webview: &Webview,
    service: &Phase4Service,
) -> Result<(), String> {
    guard_browser_webview(webview)?;
    let root = resolve_runtime_data_root(app)?;
    service
        .set_runtime_data_root(root)
        .map_err(format_error)
}

pub fn build_service() -> Result<LocalParallelDemoState, String> {
    let paths = RuntimePaths::from_project_root(&resolve_project_root());
    // R3 runtime root is initialized later from the AppHandle on authorized
    // browser start/resume; HTTP and legacy workflows never need it.
    let service = Phase4Service::with_defaults(demo_state_root(), paths).map_err(format_error)?;
    Ok(LocalParallelDemoState::new(service))
}

fn format_error(error: PhaseError) -> String {
    format!("{}: {}", error.code, error.message)
}

fn parse_json<T: serde::de::DeserializeOwned>(label: &str, value: Value) -> Result<T, String> {
    serde_json::from_value(value)
        .map_err(|error| format!("invalid_arguments: invalid {label}: {error}"))
}

async fn blocking<F>(service: Arc<Phase4Service>, action: F) -> Result<Value, String>
where
    F: FnOnce(&Phase4Service) -> Result<Value, PhaseError> + Send + 'static,
{
    tokio::task::spawn_blocking(move || action(&service))
        .await
        .map_err(|error| format!("worker_join_error: {error}"))?
        .map_err(format_error)
}

#[tauri::command]
pub async fn local_parallel_demo_state(
    state: State<'_, LocalParallelDemoState>,
) -> Result<Value, String> {
    blocking(state.service.clone(), |service| service.state()).await
}

#[tauri::command]
pub async fn local_parallel_demo_set_config(
    state: State<'_, LocalParallelDemoState>,
    config: Value,
) -> Result<Value, String> {
    let config: DemoConfig = parse_json("demo config", config)?;
    blocking(state.service.clone(), move |service| {
        service.set_config(config)
    })
    .await
}

#[tauri::command]
pub async fn local_parallel_demo_rollback_config(
    state: State<'_, LocalParallelDemoState>,
) -> Result<Value, String> {
    blocking(state.service.clone(), |service| service.rollback_config()).await
}

#[tauri::command]
pub async fn local_parallel_demo_reset_config(
    state: State<'_, LocalParallelDemoState>,
) -> Result<Value, String> {
    blocking(state.service.clone(), |service| service.reset_config()).await
}

#[tauri::command]
pub async fn local_parallel_demo_start(
    app: AppHandle,
    webview: Webview,
    state: State<'_, LocalParallelDemoState>,
    spec: Value,
) -> Result<Value, String> {
    let spec: StartDemoRequest = parse_json("demo start spec", spec)?;
    if spec.worker_kind == WorkerKind::Browser {
        authorize_browser_runtime(&app, &webview, &state.service)?;
    }
    blocking(state.service.clone(), move |service| service.start(spec)).await
}

#[tauri::command]
pub async fn local_parallel_demo_pause(
    state: State<'_, LocalParallelDemoState>,
) -> Result<Value, String> {
    blocking(state.service.clone(), |service| service.pause()).await
}

#[tauri::command]
pub async fn local_parallel_demo_resume(
    app: AppHandle,
    webview: Webview,
    state: State<'_, LocalParallelDemoState>,
) -> Result<Value, String> {
    if state.service.resumable_worker_kind() == Some(WorkerKind::Browser) {
        authorize_browser_runtime(&app, &webview, &state.service)?;
    }
    blocking(state.service.clone(), |service| service.resume()).await
}

#[tauri::command]
pub async fn local_parallel_demo_stop(
    state: State<'_, LocalParallelDemoState>,
) -> Result<Value, String> {
    blocking(state.service.clone(), |service| service.stop()).await
}

#[tauri::command]
pub async fn local_parallel_demo_stop_acceleration(
    state: State<'_, LocalParallelDemoState>,
) -> Result<Value, String> {
    blocking(state.service.clone(), |service| {
        service.stop_acceleration()
    })
    .await
}

#[tauri::command]
pub async fn local_parallel_demo_resolve_block(
    state: State<'_, LocalParallelDemoState>,
    note: String,
) -> Result<Value, String> {
    blocking(state.service.clone(), move |service| {
        service.resolve_block(&note)
    })
    .await
}

#[tauri::command]
pub async fn local_parallel_demo_output(
    state: State<'_, LocalParallelDemoState>,
) -> Result<Value, String> {
    blocking(state.service.clone(), |service| service.output()).await
}