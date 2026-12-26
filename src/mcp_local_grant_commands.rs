//! Thin Tauri command adapter for CR-M02-B2. All trust decisions, approval
//! transactions and safe DTOs live in `mcp_local_grant_admin`; this module only
//! validates the trusted native window/workspace context and supplies the real
//! native Windows confirmation dialog (default No, Yes/No/Cancel + close).

use crate::mcp_local_grant_admin::{
    GrantAdminContext, GrantApprovalConfirmer, GrantApprovalDecision, GrantApprovalPrompt,
    companion_cli_available_in, confirm_message_box_with_parent, handle_grant_action,
};
use serde_json::Value;
use std::path::PathBuf;
use tauri::{State, WebviewWindow};

fn validate_window(window: &WebviewWindow) -> Result<(), String> {
    let url = window
        .url()
        .map_err(|_| "ordinary-mcp-read-grant-window-unavailable")?;
    if !matches!(window.label(), "main" | "reopened")
        || !opensilk::is_local_tauri_url(&url)
    {
        return Err("ordinary-mcp-read-grant-workbench-only".into());
    }
    if !window.is_visible().unwrap_or(false) {
        return Err("window-inactive".into());
    }
    Ok(())
}

fn current_workspace(window: &WebviewWindow) -> Result<PathBuf, String> {
    crate::flow_v2_commands::ordinary_workspace(window)
        .map_err(|_| "ordinary-mcp-read-grant-unavailable".to_string())
}

fn companion_cli_available() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(companion_cli_available_in))
        .unwrap_or(false)
}

struct NativeMessageBoxGrantConfirmer {
    parent: WebviewWindow,
}

impl GrantApprovalConfirmer for NativeMessageBoxGrantConfirmer {
    fn confirm(&self, prompt: &GrantApprovalPrompt) -> GrantApprovalDecision {
        #[cfg(windows)]
        {
            let Ok(hwnd) = self.parent.hwnd() else {
                return GrantApprovalDecision::Declined;
            };
            confirm_message_box_with_parent(hwnd.0 as *mut std::ffi::c_void, prompt)
        }
        #[cfg(not(windows))]
        {
            let _ = (&self.parent, prompt);
            GrantApprovalDecision::Declined
        }
    }
}

#[tauri::command]
pub async fn ordinary_mcp_read_grant_action(
    window: WebviewWindow,
    ordinary_project: State<'_, crate::ordinary_task_commands::OrdinaryProject>,
    request: Value,
) -> Result<Value, String> {
    validate_window(&window)?;
    let store = ordinary_project
        .store
        .clone()
        .ok_or_else(|| "ordinary-mcp-read-grant-unavailable".to_string())?;
    let app_local_root = store
        .parent()
        .map(PathBuf::from)
        .ok_or_else(|| "ordinary-mcp-read-grant-unavailable".to_string())?;
    let workspace_db = current_workspace(&window)?;
    let context = GrantAdminContext::new(
        app_local_root,
        workspace_db.clone(),
        companion_cli_available(),
    );

    let recheck_window = window.clone();
    let dialog_window = window;
    tauri::async_runtime::spawn_blocking(move || {
        let confirmer = NativeMessageBoxGrantConfirmer {
            parent: dialog_window,
        };
        let mut recheck = move || -> Result<(), String> {
            validate_window(&recheck_window)?;
            let current = current_workspace(&recheck_window)?;
            if current != workspace_db {
                return Err("ordinary-mcp-read-grant-workspace-changed".into());
            }
            Ok(())
        };
        handle_grant_action(&request, &context, &confirmer, &mut recheck)
    })
    .await
    .map_err(|_| "ordinary-mcp-read-grant-unavailable".to_string())?
}