//! Layer 2 — Five Deterministic Task Lifecycle Events (`docs/PRD.md` §5.7).
//!
//! Exposes a closed, auditable set of 5 deterministic lifecycle events:
//! `on_run_start`, `on_batch_saved`, `on_paused_needs_human`, `on_run_complete`,
//! and `on_run_error`. Persisted into `opensilk.sqlite` (`task_lifecycle_events`)
//! without ever granting external plugins write access to the runner control loop.

use crate::{
    Result,
    live_runner::sanitize_log_text,
    storage::{now_str, open_db, workspace_db_path},
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;

const MAX_RETAINED_EVENTS: i64 = 2_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskLifecycleEvent {
    OnRunStart,
    OnBatchSaved,
    OnPausedNeedsHuman,
    OnRunComplete,
    OnRunError,
}

impl TaskLifecycleEvent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OnRunStart => "on_run_start",
            Self::OnBatchSaved => "on_batch_saved",
            Self::OnPausedNeedsHuman => "on_paused_needs_human",
            Self::OnRunComplete => "on_run_complete",
            Self::OnRunError => "on_run_error",
        }
    }

    pub const ALL: &'static [&'static str] = &[
        "on_run_start",
        "on_batch_saved",
        "on_paused_needs_human",
        "on_run_complete",
        "on_run_error",
    ];
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleEventRecord {
    pub id: i64,
    pub event_name: String,
    pub task_id: String,
    pub run_id: String,
    pub engine: String,
    pub payload: Value,
    pub created_at: String,
}

/// Emits and persists a sanitized deterministic task lifecycle event.
pub fn emit_lifecycle_event(
    workspace: &Path,
    event: TaskLifecycleEvent,
    task_id: &str,
    run_id: &str,
    engine: &str,
    payload: Value,
) -> Result<i64> {
    let conn = open_db(&workspace_db_path(workspace))?;
    let safe_payload_str = sanitize_log_text(&payload.to_string());
    let now = now_str();
    conn.execute(
        "INSERT INTO task_lifecycle_events (event_name, task_id, run_id, engine, payload_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![event.as_str(), task_id, run_id, engine, safe_payload_str, now],
    )
    .map_err(|e| e.to_string())?;
    let id = conn.last_insert_rowid();
    let _ = conn.execute(
        "DELETE FROM task_lifecycle_events WHERE id <= (SELECT COALESCE(MAX(id), 0) - ?1 FROM task_lifecycle_events)",
        params![MAX_RETAINED_EVENTS],
    );
    Ok(id)
}

pub fn list_lifecycle_events(
    workspace: &Path,
    limit: usize,
    event_filter: Option<&str>,
    run_id_filter: Option<&str>,
) -> Result<Vec<LifecycleEventRecord>> {
    let conn = open_db(&workspace_db_path(workspace))?;
    let cap = limit.clamp(1, 200) as i64;
    let ev = event_filter.unwrap_or("").trim();
    let rid = run_id_filter.unwrap_or("").trim();
    let mut stmt = conn
        .prepare(
            "SELECT id, event_name, task_id, run_id, engine, payload_json, created_at
             FROM task_lifecycle_events
             WHERE (?1 = '' OR event_name = ?1)
               AND (?2 = '' OR run_id = ?2)
             ORDER BY id DESC LIMIT ?3",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![ev, rid, cap], |r| {
            let raw: String = r.get(5)?;
            Ok(LifecycleEventRecord {
                id: r.get(0)?,
                event_name: r.get(1)?,
                task_id: r.get(2)?,
                run_id: r.get(3)?,
                engine: r.get(4)?,
                payload: serde_json::from_str(&raw).unwrap_or_else(|_| json!({})),
                created_at: r.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| e.to_string())?);
    }
    Ok(out)
}
