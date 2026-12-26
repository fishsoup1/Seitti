//! Pure, deterministic header-summary logic for SM04 local table-check purpose.
//!
//! No network, files, commands, model calls, or third-party MCP processes.
//! Header strings are treated strictly as data (never executed or dereferenced).

use serde_json::{Value, json};

pub const TOOL_NAME: &str = "public-table-schema-summary";
const MIN_HEADERS: usize = 1;
const MAX_HEADERS: usize = 32;
const MAX_HEADER_BYTES: usize = 128;

pub(crate) fn validate_headers(value: &Value) -> Result<Vec<String>, String> {
    let arr = value
        .as_array()
        .ok_or_else(|| "headers 必须是字符串数组。".to_string())?;
    if arr.len() < MIN_HEADERS || arr.len() > MAX_HEADERS {
        return Err("headers 数量必须在 1-32 之间。".into());
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item
            .as_str()
            .ok_or_else(|| "headers 每项必须是字符串。".to_string())?;
        if s.len() > MAX_HEADER_BYTES {
            return Err("headers 单项长度不能超过 128 UTF-8 字节。".into());
        }
        if s.chars().any(char::is_control) {
            return Err("headers 不允许包含控制字符（空字符串与普通空格允许）。".into());
        }
        out.push(s.to_string());
    }
    Ok(out)
}

/// Deterministic summary. Version `1.0.0` reports `duplicateGroups: null`
/// (not checked); `2.0.0` groups trimmed exact-case non-blank headers with >=2
/// occurrences, ordered by first appearance, with 1-based indices.
pub(crate) fn summarize_headers(version: &str, headers: &[String]) -> Result<Value, String> {
    let column_count = headers.len();
    if column_count == 0 || column_count > MAX_HEADERS {
        return Err("headers 数量必须在 1-32 之间。".into());
    }

    let mut blank_indices: Vec<usize> = Vec::new();
    for (idx, h) in headers.iter().enumerate() {
        if h.trim().is_empty() {
            blank_indices.push(idx + 1);
        }
    }

    let duplicate_groups = match version {
        "1.0.0" => Value::Null,
        "2.0.0" => {
            let mut order: Vec<String> = Vec::new();
            let mut buckets: std::collections::HashMap<String, Vec<usize>> =
                std::collections::HashMap::new();
            for (idx, h) in headers.iter().enumerate() {
                let trimmed = h.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let key = trimmed.to_string();
                if !buckets.contains_key(&key) {
                    order.push(key.clone());
                    buckets.insert(key.clone(), Vec::new());
                }
                if let Some(v) = buckets.get_mut(&key) {
                    v.push(idx + 1);
                }
            }
            let groups: Vec<Value> = order
                .into_iter()
                .filter_map(|k| {
                    let indices = buckets.remove(&k)?;
                    if indices.len() >= 2 {
                        Some(json!({ "header": k, "indices": indices }))
                    } else {
                        None
                    }
                })
                .collect();
            json!(groups)
        }
        _ => return Err("表头工具仅绑定已审核的 1.0.0 或 2.0.0 版本。".into()),
    };

    Ok(json!({
        "toolName": TOOL_NAME,
        "columnCount": column_count,
        "blankIndices": blank_indices,
        "duplicateGroups": duplicate_groups,
    }))
}
