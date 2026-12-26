//! Reversible task metadata. No task, result, or schedule is deleted.
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::HashSet;
pub(super) fn apply(
    conn: &mut Connection,
    p: &Value,
    save_legacy: fn(&Connection, &Value) -> crate::Result<Value>,
) -> crate::Result<Value> {
    let op = p["mode"].as_str().unwrap_or("");
    let rows = p["items"].as_array().ok_or("没有选中任务。")?;
    if !matches!(op, "archive" | "restore") || rows.is_empty() || rows.len() > 200 {
        return Err("每批仅支持 1–200 个任务。".into());
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let batch = format!("dbtrash_{}", uuid::Uuid::new_v4());
    let now = super::now_epoch_ms() as i64;
    let mut ids = HashSet::new();
    if op == "archive" {
        let count = tx
            .query_row("SELECT count(*) FROM task_recycle", [], |r| {
                r.get::<_, i64>(0)
            })
            .map_err(|e| e.to_string())?;
        if count + rows.len() as i64 > 200 {
            return Err("回收站已满，先恢复部分任务；不会清理旧记录。".into());
        }
    }
    for row in rows {
        let id = row["id"].as_str().unwrap_or("");
        let name = row["name"].as_str().unwrap_or("");
        let group = row["group"].as_str().unwrap_or("");
        if id.is_empty() || name.is_empty() || group.is_empty() || !ids.insert(id) {
            return Err("任务标识、名称或分组无效。".into());
        }
        let cur=tx.query_row("SELECT t.name,g.name,t.status,coalesce(a.batch_id,'') FROM tasks t JOIN task_groups g ON t.group_id=g.id LEFT JOIN task_recycle a ON a.task_id=t.id WHERE t.id=?1",[id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?))).optional().map_err(|e|e.to_string())?;
        if op == "archive" {
            let Some((saved, grp, status, tag)) = cur else {
                return Err("任务已不存在。".into());
            };
            if saved != name || grp != group || !tag.is_empty() {
                return Err("任务已变化，请刷新重试。".into());
            }
            let busy=tx.query_row("SELECT EXISTS(SELECT 1 FROM schedules WHERE task_id=?1 AND enabled<>0) OR EXISTS(SELECT 1 FROM runs WHERE task_id=?1 AND status IN('running','starting','paused','manual_pause'))",[id],|r|r.get::<_,bool>(0)).map_err(|e|e.to_string())?;
            if busy
                || matches!(
                    status.as_str(),
                    "running" | "starting" | "paused" | "manual_pause"
                )
            {
                return Err("请先停止任务并关闭已启用的计划。".into());
            }
            tx.execute("INSERT INTO task_recycle(task_id,batch_id,deleted_ms,original_index) VALUES (?1,?2,?3,?4)",params![id,batch,now,row["index"].as_i64().unwrap_or(0).clamp(0,100000)]).map_err(|e|e.to_string())?;
        } else {
            let collision=tx.query_row("SELECT EXISTS(SELECT 1 FROM tasks t JOIN task_groups g ON g.id=t.group_id WHERE g.name=?1 AND t.name=?2 AND NOT EXISTS(SELECT 1 FROM task_recycle a WHERE a.task_id=t.id))",params![group,name],|r|r.get::<_,bool>(0)).map_err(|e|e.to_string())?;
            if collision {
                return Err(format!("同组已有「{name}」，回收站条目仍保留。"));
            }
            if let Some((saved, grp, _, token)) = cur {
                if token.is_empty()
                    || Some(token.as_str()) != row["batch"].as_str()
                    || saved != name
                    || grp != group
                {
                    return Err("任务或回收批次已改变，未覆盖现有记录。".into());
                }
                tx.execute(
                    "DELETE FROM task_recycle WHERE task_id=?1 AND batch_id=?2",
                    params![id, token],
                )
                .map_err(|e| e.to_string())?;
            } else {
                let s = &row["legacy"];
                if !s.is_object()
                    || s["id"] != row["id"]
                    || s["name"] != row["name"]
                    || s["group"] != row["group"]
                    || !s["workflow"].is_object()
                    || row["batch"].as_str().unwrap_or("").starts_with("dbtrash_")
                {
                    return Err("回收批次不存在，未创建替代任务。".into());
                }
                save_legacy(&tx, s)?;
            }
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(json!({"ok":true,"count":rows.len(),"batchId":batch,"deletedAtMs":now}))
}
