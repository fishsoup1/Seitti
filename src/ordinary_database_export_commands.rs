//! Production Tauri command surface for the R120-E2 database export host.
//!
//! Paths are fixed by `main.rs`; the frontend supplies only whitelisted action
//! payloads. Secret material enters only through IPC into the existing
//! `opensilk::secret_vault` adapter and is never echoed back.

use opensilk::ordinary_database_export_host::{
    ApprovalConfirmer, ApprovalPrompt, CaPicker, EXPORT_SIDECAR_DIR_NAME, ExportHost,
    SystemClock,
};
use opensilk::ordinary_database_export_service::{
    RealExportBackend, SecretVault, ServiceError,
};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Manager, State, WebviewWindow};

/// Managed in `main.rs`. `None` keeps the workbench usable when the native
/// export host could not be opened; commands then report unavailable.
pub struct ExportHostState(pub Option<Arc<ExportHost>>);

pub fn set_open(app: &AppHandle, open: bool) {
    if let Some(state) = app.try_state::<ExportHostState>()
        && let Some(host) = state.0.as_ref()
    {
        host.set_open(open);
    }
}

pub fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<ExportHostState>()
        && let Some(host) = state.0.as_ref()
    {
        host.shutdown();
    }
}

struct WindowsCredentialVault;

impl SecretVault for WindowsCredentialVault {
    fn set_secret(&self, secret_ref: &str, secret: &str) -> Result<(), ServiceError> {
        opensilk::secret_vault::set_secret(secret_ref, secret).map_err(|_| {
            ServiceError::new(
                "credential-vault-failed",
                "Windows credential vault write failed",
            )
        })
    }

    fn get_secret(&self, secret_ref: &str) -> Result<Option<String>, ServiceError> {
        opensilk::secret_vault::get_secret(secret_ref).map_err(|_| {
            ServiceError::new(
                "credential-vault-failed",
                "Windows credential vault read failed",
            )
        })
    }

    fn delete_secret(&self, secret_ref: &str) -> Result<(), ServiceError> {
        opensilk::secret_vault::delete_secret(secret_ref).map_err(|_| {
            ServiceError::new(
                "credential-vault-failed",
                "Windows credential vault delete failed",
            )
        })
    }
}

struct RfdApprovalConfirmer;

impl ApprovalConfirmer for RfdApprovalConfirmer {
    fn confirm_approval(&self, prompt: &ApprovalPrompt) -> bool {
        matches!(
            rfd::MessageDialog::new()
                .set_title("批准数据库写入导出")
                .set_description(prompt.description())
                .set_buttons(rfd::MessageButtons::YesNo)
                .show(),
            rfd::MessageDialogResult::Yes
        )
    }
}

struct RfdCaPicker;

impl CaPicker for RfdCaPicker {
    fn pick_ca_file(&self) -> Option<String> {
        rfd::FileDialog::new()
            .set_title("选择数据库 TLS CA 证书")
            .add_filter("Certificate", &["pem", "crt"])
            .pick_file()
            .and_then(|path| path.to_str().map(str::to_owned))
    }
}

/// Build the single production host for the fixed app-data store directory and
/// workspace-private sidecar directory. Only `main.rs` calls this with the
/// canonical paths.
pub fn production_host(
    workspace_db: &Path,
    ordinary_store_dir: &Path,
    sidecar_dir: &Path,
) -> Result<ExportHost, String> {
    ExportHost::open(
        workspace_db,
        ordinary_store_dir,
        sidecar_dir,
        Arc::new(WindowsCredentialVault) as Arc<dyn SecretVault>,
        Arc::new(RealExportBackend),
        Arc::new(SystemClock),
        Arc::new(RfdApprovalConfirmer),
        Arc::new(RfdCaPicker),
    )
}

/// Canonical production path assembly. Kept here so the filename constants are
/// checked for every call site; callers cannot pass frontend-selected paths.
pub fn production_paths(
    workspace_base: &Path,
    app_local_data: &Path,
) -> (PathBuf, PathBuf, PathBuf) {
    (
        opensilk::storage::workspace_db_path(workspace_base),
        app_local_data.join("ordinary-tasks-v1"),
        workspace_base.join(EXPORT_SIDECAR_DIR_NAME),
    )
}

fn validate_window(window: &WebviewWindow) -> Result<(), String> {
    let url = window
        .url()
        .map_err(|_| "ordinary-database-export-window-unavailable")?;
    if !matches!(window.label(), "main" | "reopened")
        || !opensilk::is_local_tauri_url(&url)
    {
        return Err("ordinary-database-export-workbench-only".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn ordinary_database_export_action(
    window: WebviewWindow,
    state: State<'_, ExportHostState>,
    op: String,
    payload: Value,
) -> Result<Value, String> {
    validate_window(&window)?;
    if !window.is_visible().unwrap_or(false) {
        return Err("window-inactive".into());
    }
    let host = state
        .0
        .clone()
        .ok_or_else(|| "ordinary-database-export-unavailable".to_string())?;
    if crate::flow_v2_commands::ordinary_workspace(&window)?.as_path() != host.workspace_db() {
        return Err("ordinary-database-export-workspace-changed".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        tauri::async_runtime::block_on(host.action(&op, &payload))
    })
    .await
    .map_err(|_| "ordinary-database-export-service-unavailable".to_string())?
}