//! Rust-native `rusqlite` persistence for workflow resume checkpoints in `opensilk.sqlite`.

use crate::{
    Result,
    checkpoint_store::{CheckpointEvent, CheckpointRecord, ResumePlanRecord, validate_checkpoint},
};
use rusqlite::{OptionalExtension, params};
use serde_json::Value;
use std::path::Path;

fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && !matches!(
            s.to_ascii_lowercase().as_str(),
            "__proto__" | "constructor" | "prototype"
        )
}

pub fn save_checkpoint_db(db_path: &Path, raw: Value) -> Result<CheckpointRecord> {
    let parsed: CheckpointRecord =
        serde_json::from_value(raw).map_err(|e| format!("检查点字段结构无效：{e}"))?;
    let checked = validate_checkpoint(parsed)?;
    let conn = super::open_db(db_path)?;
    let resume_json = serde_json::to_string(&checked.resume_plan).map_err(|e| e.to_string())?;
    let events_json = serde_json::to_string(&checked.events).map_err(|e| e.to_string())?;
    let updated_at = super::now_str();
    conn.execute(
        "INSERT INTO checkpoints (task_id, workflow_name, status, resume_plan_json, events_json, updated_at_ms, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(task_id) DO UPDATE SET
            workflow_name = excluded.workflow_name,
            status = excluded.status,
            resume_plan_json = excluded.resume_plan_json,
            events_json = excluded.events_json,
            updated_at_ms = excluded.updated_at_ms,
            updated_at = excluded.updated_at",
        params![
            checked.task_id,
            checked.workflow_name,
            checked.status,
            resume_json,
            events_json,
            checked.resume_plan.updated_at_ms as i64,
            updated_at,
        ],
    )
    .map_err(|e| format!("写入检查点到 opensilk.sqlite 失败：{e}"))?;
    Ok(checked)
}

pub fn load_checkpoint_db(db_path: &Path, task_id: &str) -> Result<Option<CheckpointRecord>> {
    if !valid_id(task_id) {
        return Err("检查点 taskId 无效".into());
    }
    if !db_path.is_file() {
        return Ok(None);
    }
    let conn = super::open_db(db_path)?;
    let row: Option<(String, String, String, String, String)> = conn
        .query_row(
            "SELECT task_id, workflow_name, status, resume_plan_json, events_json FROM checkpoints WHERE task_id = ?1",
            params![task_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|e| format!("读取检查点失败：{e}"))?;
    let Some((tid, workflow_name, status, resume_json, events_json)) = row else {
        return Ok(None);
    };
    let resume_plan: ResumePlanRecord =
        serde_json::from_str(&resume_json).map_err(|e| format!("损坏的检查点 resumePlan：{e}"))?;
    let events: Vec<CheckpointEvent> =
        serde_json::from_str(&events_json).map_err(|e| format!("损坏的检查点 events：{e}"))?;
    validate_checkpoint(CheckpointRecord {
        task_id: tid,
        workflow_name,
        status,
        resume_plan,
        events,
    })
    .map(Some)
}

pub fn list_checkpoints_db(db_path: &Path) -> Result<Vec<CheckpointRecord>> {
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = super::open_db(db_path)?;
    let mut stmt = conn
        .prepare(
            "SELECT task_id, workflow_name, status, resume_plan_json, events_json
             FROM checkpoints ORDER BY updated_at_ms DESC LIMIT 40",
        )
        .map_err(|e| format!("列出检查点失败：{e}"))?;
    let mut out = Vec::new();
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        if let Ok((task_id, workflow_name, status, resume_json, events_json)) = row
            && let Ok(resume_plan) = serde_json::from_str::<ResumePlanRecord>(&resume_json)
            && let Ok(events) = serde_json::from_str::<Vec<CheckpointEvent>>(&events_json)
            && let Ok(valid) = validate_checkpoint(CheckpointRecord {
                task_id,
                workflow_name,
                status,
                resume_plan,
                events,
            })
        {
            out.push(valid);
        }
    }
    Ok(out)
}

pub fn clear_checkpoint_db(db_path: &Path, task_id: &str) -> Result<bool> {
    if !valid_id(task_id) {
        return Err("检查点 taskId 无效".into());
    }
    if !db_path.is_file() {
        return Ok(false);
    }
    let conn = super::open_db(db_path)?;
    let deleted = conn
        .execute("DELETE FROM checkpoints WHERE task_id = ?1", params![task_id])
        .map_err(|e| format!("清理检查点失败：{e}"))?;
    Ok(deleted > 0)
}
