use crate::{Result, storage, workflow::LOCAL_DRAFT_URL};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use url::Url;

const MAX_EVENTS: usize = 200;
const MAX_CHECKPOINT_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointEvent {
    pub kind: String,
    pub action_id: String,
    pub message: String,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumePlanRecord {
    pub version: u8,
    pub kind: String,
    pub completed_pages: usize,
    pub completed_rows: usize,
    pub list_offset: usize,
    pub current_url: String,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRecord {
    pub task_id: String,
    pub workflow_name: String,
    pub status: String,
    pub resume_plan: ResumePlanRecord,
    pub events: Vec<CheckpointEvent>,
}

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

fn valid_status(s: &str) -> bool {
    matches!(
        s,
        "running" | "paused" | "manual_pause" | "completed" | "stopped" | "failed"
    )
}

fn check_safe_url(s: &str) -> Result<()> {
    if s.is_empty() || s == LOCAL_DRAFT_URL {
        return Ok(());
    }
    let u = Url::parse(s).map_err(|_| "检查点 currentUrl 不是有效 HTTP(S) 地址".to_string())?;
    if !matches!(u.scheme(), "http" | "https")
        || !u.has_host()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
    {
        return Err("检查点 URL 不允许包含凭据或片段".into());
    }
    Ok(())
}

pub fn validate_checkpoint(mut rec: CheckpointRecord) -> Result<CheckpointRecord> {
    if !valid_id(&rec.task_id) {
        return Err("检查点 taskId 无效".into());
    }
    let trimmed_name = rec.workflow_name.trim().to_owned();
    if trimmed_name.is_empty()
        || trimmed_name.chars().count() > 80
        || trimmed_name.chars().any(char::is_control)
    {
        return Err("检查点工作流名称无效".into());
    }
    rec.workflow_name = trimmed_name;
    if !valid_status(&rec.status) {
        return Err(format!("不支持的检查点状态：{}", rec.status));
    }
    if rec.resume_plan.version != 1 {
        return Err("ResumePlan 版本必须为 1".into());
    }
    if !matches!(
        rec.resume_plan.kind.as_str(),
        "single-entry" | "segmented-source" | "stateful-page"
    ) {
        return Err("不支持的 ResumePlan 类型".into());
    }
    check_safe_url(&rec.resume_plan.current_url)?;
    if rec.events.len() > MAX_EVENTS {
        let skip = rec.events.len() - MAX_EVENTS;
        rec.events = rec.events.into_iter().skip(skip).collect();
    }
    for ev in &mut rec.events {
        if ev.message.chars().count() > 300 {
            ev.message = ev.message.chars().take(300).collect();
        }
    }
    let encoded = serde_json::to_vec(&rec).map_err(|e| e.to_string())?;
    if encoded.len() > MAX_CHECKPOINT_BYTES {
        return Err("检查点数据超过 512 KiB 上限".into());
    }
    Ok(rec)
}

pub fn save_checkpoint(workspace_root: &Path, raw: Value) -> Result<CheckpointRecord> {
    let db = storage::workspace_db_path(workspace_root);
    storage::checkpoints::save_checkpoint_db(&db, raw)
}

pub fn load_checkpoint(workspace_root: &Path, task_id: &str) -> Result<Option<CheckpointRecord>> {
    let db = storage::workspace_db_path(workspace_root);
    storage::checkpoints::load_checkpoint_db(&db, task_id)
}

pub fn list_checkpoints(workspace_root: &Path) -> Result<Vec<CheckpointRecord>> {
    let db = storage::workspace_db_path(workspace_root);
    storage::checkpoints::list_checkpoints_db(&db)
}

pub fn clear_checkpoint(workspace_root: &Path, task_id: &str) -> Result<bool> {
    let db = storage::workspace_db_path(workspace_root);
    storage::checkpoints::clear_checkpoint_db(&db, task_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn saves_loads_lists_and_clears_checkpoints_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let raw = json!({
            "taskId": "flow_books_01",
            "workflowName": "图书目录采集 v2",
            "status": "paused",
            "resumePlan": {
                "version": 1,
                "kind": "stateful-page",
                "completedPages": 1,
                "completedRows": 4,
                "listOffset": 4,
                "currentUrl": "https://catalog.example.invalid/page-1.html",
                "updatedAtMs": 1700000001234u64
            },
            "events": [
                {
                    "kind": "loop-initialized",
                    "actionId": "step_loop_items",
                    "message": "初始化列表循环",
                    "timestampMs": 1700000001000u64
                }
            ]
        });

        let saved = save_checkpoint(dir.path(), raw).unwrap();
        assert_eq!(saved.resume_plan.list_offset, 4);

        let loaded = load_checkpoint(dir.path(), "flow_books_01")
            .unwrap()
            .unwrap();
        assert_eq!(loaded.workflow_name, "图书目录采集 v2");
        assert_eq!(loaded.events.len(), 1);

        let all = list_checkpoints(dir.path()).unwrap();
        assert_eq!(all.len(), 1);

        assert!(clear_checkpoint(dir.path(), "flow_books_01").unwrap());
        assert!(load_checkpoint(dir.path(), "flow_books_01").unwrap().is_none());
    }

    #[test]
    fn rejects_unsafe_checkpoint_ids_and_urls() {
        let dir = tempfile::tempdir().unwrap();
        let bad = json!({
            "taskId": "../escape",
            "workflowName": "x",
            "status": "paused",
            "resumePlan": {
                "version": 1,
                "kind": "single-entry",
                "completedPages": 0,
                "completedRows": 0,
                "listOffset": 0,
                "currentUrl": "https://user:pass@example.invalid/",
                "updatedAtMs": 1u64
            },
            "events": []
        });
        assert!(save_checkpoint(dir.path(), bad).is_err());
    }
}
