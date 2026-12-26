//! Ordinary local task settings only. Do not load or replace the workflow or unrelated settings.
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
fn default_value(k: &str) -> Option<Value> {
    Some(match k {
        "scheduleEnabled" | "autoExportEnabled" | "exportEmptyFile" => json!(false),
        "scheduleMinutes" => json!(15),
        "scheduleSummary" | "autoExportLocalSummary" => json!("未设置"),
        "autoExportFormat" => json!("Xlsx"),
        "filenameTemplate" => json!("{task}_{date}"),
        "conflictPolicy" => json!("rename"),
        "notificationRules" => json!([]),
        "scheduleAnchorUtc" => Value::Null,
        _ => return None,
    })
}
fn filename(s: &str) -> bool {
    if s.is_empty() || s.chars().count() > 72 {
        return false;
    }
    let mut literal = s.to_owned();
    for marker in ["{task}", "{date}", "{time}", "{runId}"] {
        literal = literal.replace(marker, "")
    }
    literal
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || ('一'..='龿').contains(&c) || " _-".contains(c))
}
fn safe_value(k: &str, v: &Value) -> bool {
    match k {
        "scheduleEnabled" | "autoExportEnabled" | "exportEmptyFile" => v.is_boolean(),
        "scheduleMinutes" => v.as_u64().is_some_and(|n| (1..=10080).contains(&n)),
        "scheduleSummary" | "autoExportLocalSummary" => v
            .as_str()
            .is_some_and(|s| s.chars().count() <= 120 && !s.chars().any(char::is_control)),
        "scheduleAnchorUtc" => {
            v.is_null()
                || v.as_str().is_some_and(|s| {
                    s.len() == 24
                        && s.is_ascii()
                        && s.bytes().enumerate().all(|(i, c)| match i {
                            4 | 7 => c == b'-',
                            10 => c == b'T',
                            13 | 16 => c == b':',
                            19 => c == b'.',
                            23 => c == b'Z',
                            _ => c.is_ascii_digit(),
                        })
                })
        }
        "autoExportFormat" => matches!(
            v.as_str(),
            Some("Csv" | "Json" | "Jsonl" | "Html" | "Markdown" | "Xlsx" | "Xml" | "Sqlite")
        ),
        "conflictPolicy" => v.as_str() == Some("rename"),
        "filenameTemplate" => v.as_str().is_some_and(filename),
        "notificationRules" => v.as_array().is_some_and(|a| {
            a.len() <= 3
                && a.iter().enumerate().all(|(i, r)| {
                    r.as_object().is_some_and(|m| {
                        m.len() == 4
                            && m.get("id").and_then(Value::as_str).is_some_and(|s| {
                                !s.is_empty()
                                    && s.len() <= 96
                                    && s.bytes().all(|c| {
                                        c.is_ascii_alphanumeric() || c == b'_' || c == b'-'
                                    })
                            })
                            && m.get("enabled").is_some_and(Value::is_boolean)
                            && m.get("channel").and_then(Value::as_str) == Some("工作台本地消息")
                            && matches!(
                                m.get("event").and_then(Value::as_str),
                                Some("任务执行失败" | "发布方要求停止" | "完成但零条结果")
                            )
                            && !a[..i]
                                .iter()
                                .any(|x| x["id"] == r["id"] || x["event"] == r["event"])
                    })
                })
        }),
        _ => false,
    }
}
pub(super) fn local_source(s: &str) -> bool {
    let Some((port, tail)) = s
        .strip_prefix("http://127.0.0.1:")
        .and_then(|s| s.split_once('/'))
    else {
        return false;
    };
    port.len() == 5
        && port.parse::<u16>().is_ok_and(|p| p >= 49152)
        && tail.len() <= 500
        && !tail.contains(['#', '\\', '%'])
        && !tail.split('/').any(|p| p == ".." || p == ".")
        && !tail.chars().any(char::is_whitespace)
        && (tail.ends_with(".html")
            || tail
                .split('?')
                .next()
                .is_some_and(|p| p.ends_with(".json") || p.starts_with("api/")))
}
// This branch stores a draft only; it never requests a URL or schedules execution.
pub(super) fn offline_source(s: &str) -> bool {
    let Some(u) = s.strip_prefix("https://") else {
        return false;
    };
    if u.len() > 512 || !u.is_ascii() {
        return false;
    }
    let (host, path) = u.split_once('/').unwrap_or((u, ""));
    let labels = host.split('.').collect::<Vec<_>>();
    labels.len() >= 2
        && host.len() <= 253
        && labels
            .last()
            .is_some_and(|s| s.len() >= 2 && s.bytes().all(|c| c.is_ascii_alphabetic()))
        && labels.iter().all(|s| {
            !s.is_empty()
                && s.len() <= 63
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        && path.len() <= 380
        && path
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'/' | b'-' | b'_' | b'.'))
        && !path.split('/').any(|s| matches!(s, ".." | "."))
}
pub fn apply(conn: &mut Connection, p: &Value, now: &str) -> Result<Value, String> {
    let id = p["id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 150)
        .ok_or("invalid-task")?;
    let edits = p["changes"]
        .as_array()
        .filter(|a| !a.is_empty() && a.len() <= 11)
        .ok_or("invalid-changes")?;
    let offline = p.get("offlineDraft") == Some(&Value::Bool(true));
    if p.as_object()
        .is_none_or(|m| m.len() != if offline { 3 } else { 2 })
    {
        return Err("invalid-changes".into());
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| "storage-unavailable")?;
    let url:Option<String>=tx.query_row("SELECT workflow_json ->> '$.root.url' FROM tasks WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM task_recycle WHERE task_id=?1)",[id],|r|r.get(0)).optional().map_err(|_|"unreadable-task")?;
    if !url.as_deref().is_some_and(if offline {
        offline_source
    } else {
        local_source
    }) {
        return Err("ordinary-task-unavailable".into());
    }
    let mut keys = std::collections::HashSet::new();
    let mut touched = false;
    for e in edits {
        let key = e["key"].as_str().ok_or("invalid-key")?;
        if offline
            && !matches!(
                key,
                "autoExportFormat" | "filenameTemplate" | "conflictPolicy" | "exportEmptyFile"
            )
        {
            return Err("unsupported-offline-setting".into());
        }
        let default = default_value(key).ok_or("unsupported-ordinary-setting")?;
        if !keys.insert(key)
            || e.as_object().is_none_or(|m| {
                m.len() != 3 || !m.contains_key("before") || !m.contains_key("after")
            })
            || !safe_value(key, &e["after"])
        {
            return Err("invalid-ordinary-setting".into());
        }
        let path = format!("$.{key}");
        let raw: Option<String> = tx
            .query_row(
                "SELECT settings_json -> ?2 FROM tasks WHERE id=?1",
                params![id, path],
                |r| r.get(0),
            )
            .map_err(|_| "unreadable-setting")?;
        let old = match raw {
            Some(s) => serde_json::from_str(&s).map_err(|_| "unreadable-setting")?,
            None => default,
        };
        if old == e["after"] {
            continue;
        }
        if old != e["before"] {
            return Err("settings-conflict".into());
        }
        if e["after"].is_null(){tx.execute("UPDATE tasks SET settings_json=json_remove(settings_json,?2),updated_at=?3 WHERE id=?1",params![id,path,now])}else{tx.execute("UPDATE tasks SET settings_json=json_set(settings_json,?2,json(?3)),updated_at=?4 WHERE id=?1",params![id,path,e["after"].to_string(),now])}.map_err(|_|"settings-write-failed")?;
        touched = true;
    }
    tx.commit().map_err(|_| "settings-commit-failed")?;
    Ok(json!({"ok":true,"id":id,"count":edits.len(),"changed":touched}))
}
