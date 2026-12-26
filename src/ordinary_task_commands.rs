//! Native wrapper. The UI sends only a finite typed operation and a bounded ordinary spec.
use opensilk::ordinary_snapshot_file_export::{
    OP_CANCEL_SNAPSHOT_FILE_EXPORT, OP_COMMIT_SNAPSHOT_FILE_EXPORT, OP_PREPARE_SNAPSHOT_FILE_EXPORT,
    SNAPSHOT_EXPORT_DEFAULT_TTL, SnapshotExportCache, route_snapshot_file_export,
};
use serde_json::Value;
use std::{path::PathBuf, sync::Arc};

pub struct OrdinaryProject {
    project: PathBuf,
    pub(crate) store: Option<PathBuf>,
    snapshot_exports: Arc<SnapshotExportCache>,
}

impl OrdinaryProject {
    pub fn new(project: PathBuf, app_data: Option<PathBuf>) -> Self {
        Self {
            project,
            store: app_data.map(|p| p.join("ordinary-tasks-v1")),
            snapshot_exports: Arc::new(SnapshotExportCache::new()),
        }
    }
}

fn trusted_ordinary_window_url(window: &tauri::WebviewWindow) -> bool {
    let Ok(u) = window.url() else {
        return false;
    };
    matches!(window.label(), "main" | "reopened")
        && matches!(
            (u.scheme(), u.host_str()),
            ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))
        )
        && u.port().is_none()
        && matches!(u.path(), "/" | "/index.html")
}

#[tauri::command]
pub async fn ordinary_task_action(
    window: tauri::WebviewWindow,
    service: tauri::State<'_, OrdinaryProject>,
    op: String,
    id: Option<String>,
    spec: Option<Value>,
    confirmed: Option<bool>,
) -> Result<Value, String> {
    let u = window.url().map_err(|_| "ordinary-window-unavailable")?;
    if !matches!(window.label(), "main" | "reopened")
        || !(matches!((u.scheme(), u.host_str()), ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))) && u.port().is_none() && matches!(u.path(), "/" | "/index.html"))
    {
        return Err("ordinary-workbench-only".into());
    }
    let store = service.store.clone().ok_or("ordinary-store-unavailable")?;
    let root = service.project.clone();

    // RD07-C1 closed snapshot export ops share the trusted origin gate above.
    if matches!(
        op.as_str(),
        OP_PREPARE_SNAPSHOT_FILE_EXPORT
            | OP_CANCEL_SNAPSHOT_FILE_EXPORT
            | OP_COMMIT_SNAPSHOT_FILE_EXPORT
    ) {
        let cache = service.snapshot_exports.clone();
        let actual_label = window.label().to_owned();
        let chooser_window = window.clone();
        return tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
            let chooser = |task_name: &str, format: &str| {
                if !trusted_ordinary_window_url(&chooser_window) {
                    return Ok(None);
                }
                let Some(path) = crate::flow_v2_commands::choose_snapshot_export_save_path(
                    task_name, format,
                )?
                else {
                    return Ok(None);
                };
                if !trusted_ordinary_window_url(&chooser_window) {
                    return Ok(None);
                }
                Ok(Some(path))
            };
            let receipt = route_snapshot_file_export(
                &cache,
                &store,
                &actual_label,
                &op,
                id.as_deref(),
                spec.as_ref(),
                confirmed,
                chooser,
            )?;
            if op == OP_PREPARE_SNAPSHOT_FILE_EXPORT
                && receipt.get("kind").and_then(Value::as_str) == Some("ready")
                && let Some(token) = receipt
                    .get("token")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            {
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(SNAPSHOT_EXPORT_DEFAULT_TTL).await;
                    cache.expire(&token);
                });
            }
            Ok(receipt)
        })
        .await
        .map_err(|_| "ordinary-worker-unavailable".to_string())?;
    }

    if matches!(op.as_str(), "start" | "resume") && confirmed != Some(true) {
        return Err("explicit-start-required".into());
    }
    let frame_create = op == "create" && spec.as_ref().is_some_and(|s| s["format"] == "declared-frame");
    if frame_create && confirmed != Some(true) {
        return Err("explicit-frame-confirmation-required".into());
    }
    let detail_create = op == "create" && spec.as_ref().is_some_and(|s| s["format"] == "declared-detail");
    if detail_create && confirmed != Some(true) {
        return Err("explicit-detail-confirmation-required".into());
    }
    let detail_replay = matches!(op.as_str(), "detail-replay-review" | "detail-replay-create");
    let detail_recovery = matches!(op.as_str(), "detail-recovery-review" | "detail-recovery-create");
    if detail_recovery && op == "detail-recovery-create" && confirmed != Some(true) {
        return Err("detail-recovery-not-available".into());
    }
    let db = if frame_create
        || detail_create
        || detail_replay
        || detail_recovery
        || matches!(op.as_str(), "start" | "resume")
    {
        Some(crate::flow_v2_commands::ordinary_workspace(&window)?)
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let key = id.as_deref().unwrap_or("");
        if detail_recovery {
            let d = db.as_ref().ok_or("ordinary-store-unavailable")?;
            let owner = spec.as_ref().and_then(|q| q.get("owner")).and_then(Value::as_str).ok_or("detail-recovery-not-available")?;
            crate::ordinary_task_bridge::lifecycle::verify_detail_saved_run(d, &store, key, owner)?;
            return crate::ordinary_task_bridge::call(&root, &store, &op, key, spec, confirmed.unwrap_or(false));
        }
        if detail_replay {
            let d = db.as_ref().ok_or("ordinary-store-unavailable")?;
            let owner = spec.as_ref().and_then(|q| q["owner"].as_str()).ok_or("detail-replay-not-available")?;
            crate::ordinary_task_bridge::lifecycle::verify_detail_saved_run(d, &store, key, owner)?;
            return crate::ordinary_task_bridge::call(&root, &store, &op, key, spec, confirmed.unwrap_or(false));
        }
        if frame_create {
            let d = db.as_ref().ok_or("ordinary-store-unavailable")?;
            crate::ordinary_task_bridge::lifecycle::verify_frame_saved_source(d, spec.as_ref().ok_or("invalid-declared-frame-job")?)?;
            return crate::ordinary_task_bridge::call(&root, &store, &op, key, spec, confirmed.unwrap_or(false));
        }
        if detail_create {
            let d = db.as_ref().ok_or("ordinary-store-unavailable")?;
            crate::ordinary_task_bridge::lifecycle::verify_detail_saved_source(d, spec.as_ref().ok_or("invalid-declared-detail-job")?)?;
            return crate::ordinary_task_bridge::call(&root, &store, &op, key, spec, confirmed.unwrap_or(false));
        }
        let action = || crate::ordinary_task_bridge::call(&root, &store, &op, key, spec, confirmed.unwrap_or(false));
        if let Some(db) = db {
            crate::ordinary_task_bridge::lifecycle::while_saved_run(&db, &store, key, action)
        } else {
            action()
        }
    })
    .await
    .map_err(|_| "ordinary-worker-unavailable".to_string())?
}
