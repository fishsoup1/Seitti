//! Metadata-only edits. No task or rule is recreated by a move.
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) fn edit(conn: &mut Connection, p: &Value) -> crate::Result<Value> {
    let op = p["mode"].as_str().unwrap_or("");
    let items = p["items"].as_array().ok_or("请选择任务。")?;
    if items.is_empty()
        || items.len() > 256
        || !matches!(op, "move" | "rename")
        || (op == "rename" && items.len() != 1)
    {
        return Err("一次选择 1–256 个任务；重命名只接受一个任务。".into());
    }
    let target = p["target"].as_str().unwrap_or("").trim();
    if target.is_empty() || target.chars().count() > if op == "move" { 40 } else { 80 } {
        return Err("目标分组或名称无效。".into());
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let gid = if op == "move" {
        Some(
            tx.query_row("SELECT id FROM task_groups WHERE name=?1", [target], |r| {
                r.get::<_, String>(0)
            })
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or("目标分组不存在，请刷新任务库。")?,
        )
    } else {
        None
    };
    let mut seen = HashSet::new();
    let mut moving_names = HashSet::new();
    let mut edits = Vec::new();
    for v in items {
        let id = v["id"].as_str().unwrap_or("");
        if id.is_empty() || !seen.insert(id) {
            return Err("任务标识无效或重复。".into());
        }
        let (name,group,group_id)=tx.query_row("SELECT t.name,g.name,g.id FROM tasks t JOIN task_groups g ON g.id=t.group_id WHERE t.id=?1",[id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))).optional().map_err(|e|e.to_string())?.ok_or("任务不存在，请刷新后重试。")?;
        if v["name"].as_str() != Some(name.as_str()) || v["group"].as_str() != Some(group.as_str())
        {
            return Err("任务名称或分组已经改变，请刷新后重试。".into());
        }
        let (dest, n) = if let Some(ref g) = gid {
            if g == &group_id {
                continue;
            }
            (g.as_str(), name.trim())
        } else {
            if target == name {
                continue;
            }
            (group_id.as_str(), target)
        };
        if !moving_names.insert(n.to_owned()) {
            return Err(format!("所选任务中有同名「{n}」，本次未修改。"));
        }
        let occupied=tx.query_row("SELECT EXISTS(SELECT 1 FROM tasks WHERE group_id=?1 AND trim(name)=?2 COLLATE BINARY AND id<>?3 AND NOT EXISTS(SELECT 1 FROM task_recycle a WHERE a.task_id=tasks.id))",params![dest,n,id],|r|r.get::<_,bool>(0)).map_err(|e|e.to_string())?;
        if occupied {
            return Err(format!("目标组已有同名任务「{n}」，本次未修改。"));
        }
        edits.push(id);
    }
    let timestamp = super::now_str();
    for id in &edits {
        let n=if let Some(ref g)=gid{tx.execute("UPDATE tasks SET group_id=?1,updated_at=?2 WHERE id=?3",params![g,timestamp,id])}else{tx.execute("UPDATE tasks SET name=?1,workflow_json=json_set(workflow_json,'$.name',?1),updated_at=?2 WHERE id=?3 AND json_type(workflow_json)='object'",params![target,timestamp,id])}.map_err(|e|e.to_string())?;
        if n != 1 {
            return Err("任务写入失败，本次未修改。".into());
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(json!({"ok":true,"changed":edits,"updatedAt":timestamp}))
}
