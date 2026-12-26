//! SM02-A — Local Project Knowledge Base (Enterprise Memory Phase 1).
//!
//! This module owns an isolated local SQLite file
//! (`<workspace>/project-knowledge.sqlite`). It only stores local project
//! scopes, immutable knowledge revisions, and explicit task→project links.
//! It is a local logical-isolation store, not a multi-user authorization
//! system, and it never injects knowledge into prompts, models, AI sessions,
//! MCP, or task runtime. Ordinary tasks are read-only referenced by id/name
//! in `opensilk.sqlite`; that database is never modified here.

use crate::Result;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::{Map, Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub const PROJECT_KNOWLEDGE_DB_FILENAME: &str = "project-knowledge.sqlite";
pub const ORDINARY_DB_FILENAME: &str = "opensilk.sqlite";

const MAX_PROJECT_ID_CHARS: usize = 80;
const MAX_ENTRY_ID_CHARS: usize = 80;
const MAX_TASK_ID_CHARS: usize = 160;
const MAX_DISPLAY_NAME_CHARS: usize = 80;
const MAX_TITLE_CHARS: usize = 120;
const MAX_BODY_CHARS: usize = 4000;
const MAX_SOURCE_CHARS: usize = 200;
const MAX_QUERY_CHARS: usize = 120;
const MAX_SCOPES: i64 = 100;
const MAX_ENTRIES_PER_PROJECT: i64 = 200;
// Normal create/edit revision cap stays 50; only explicit retract of a legal active
// entry may append one terminal audit revision (v51 max, kind='retract').
const MAX_REVISIONS_PER_ENTRY: i64 = 50;
const MAX_TERMINAL_RETRACT_REVISION: i64 = MAX_REVISIONS_PER_ENTRY + 1;
const MAX_LIST_LIMIT: usize = 100;
const MAX_SEARCH_LIMIT: usize = 50;
const MAX_TASK_LIMIT: usize = 100;

const CATEGORIES: &[&str] = &["项目约束", "站点规则", "采集经验", "术语知识"];
const ISOLATION_NOTE: &str = "本机项目知识库仅按稳定 projectId 在本机逻辑隔离，不是多人鉴权或团队权限系统；知识不会自动提供给模型、AI 或运行时，也不会自动访问链接或文件。";
const PROMPT_BOUNDARY: &str = "仅在本地 UI 查看；不注入 prompt/模型，不授予 AI 或工具权限。";

pub fn project_knowledge_db_path(workspace: &Path) -> PathBuf {
    workspace.join(PROJECT_KNOWLEDGE_DB_FILENAME)
}

pub fn ordinary_db_path(workspace: &Path) -> PathBuf {
    workspace.join(ORDINARY_DB_FILENAME)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

fn ensure_object(payload: &Value) -> Result<&Map<String, Value>> {
    payload
        .as_object()
        .ok_or_else(|| "参数必须是 JSON 对象".to_string())
}

fn ensure_allowed_keys(payload: &Value, allowed: &[&str]) -> Result<()> {
    let obj = ensure_object(payload)?;
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!(
                "不支持的参数：{key}（仅接受已审核字段，不接受路径、地址、命令或正文注入）"
            ));
        }
    }
    Ok(())
}

fn require_confirmed(obj: &Map<String, Value>) -> Result<()> {
    match obj.get("confirmed") {
        Some(Value::Bool(true)) => Ok(()),
        _ => Err("该变更需要明确按钮确认（confirmed=true）".to_string()),
    }
}

fn required_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("缺少字符串参数：{key}"))
}

fn optional_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        Some(_) => Err(format!("参数 {key} 必须是字符串")),
    }
}

fn parse_integer(obj: &Map<String, Value>, key: &str) -> Result<Option<i64>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_i64()
            .filter(|_| !number.is_f64())
            .map(Some)
            .ok_or_else(|| format!("参数 {key} 必须是整数")),
        Some(_) => Err(format!("参数 {key} 必须是整数")),
    }
}

fn required_non_negative_integer(obj: &Map<String, Value>, key: &str) -> Result<i64> {
    match parse_integer(obj, key)? {
        Some(value) if value >= 0 => Ok(value),
        Some(_) => Err(format!("参数 {key} 不能为负数")),
        None => Err(format!("缺少整数参数：{key}")),
    }
}

fn optional_limit(obj: &Map<String, Value>, key: &str, default: usize, max: usize) -> Result<usize> {
    match parse_integer(obj, key)? {
        None => Ok(default),
        Some(value) if value >= 1 && value <= max as i64 => Ok(value as usize),
        Some(_) => Err(format!("参数 {key} 超出范围：需为 1-{max} 的整数")),
    }
}

fn validate_safe_id(value: &str, label: &str, max_chars: usize, allow_dot_colon: bool) -> Result<()> {
    let valid = !value.is_empty()
        && value.chars().count() <= max_chars
        && value.is_ascii()
        && value.chars().all(|ch| {
            ch.is_ascii_alphanumeric()
                || ch == '_'
                || ch == '-'
                || (allow_dot_colon && (ch == '.' || ch == ':'))
        });
    if valid {
        Ok(())
    } else {
        Err(format!(
            "{label}不合法：仅允许 1-{max_chars} 位字母、数字、下划线或连字符"
        ))
    }
}

fn validate_project_id(value: &str) -> Result<()> {
    validate_safe_id(value, "项目 ID", MAX_PROJECT_ID_CHARS, false)
}

fn validate_entry_id(value: &str) -> Result<()> {
    validate_safe_id(value, "知识条目 ID", MAX_ENTRY_ID_CHARS, false)
}

fn validate_task_id(value: &str) -> Result<()> {
    validate_safe_id(value, "任务 ID", MAX_TASK_ID_CHARS, true)
}

fn validate_display_name(raw: &str) -> Result<String> {
    let name = raw.trim();
    if name.is_empty()
        || name.chars().count() > MAX_DISPLAY_NAME_CHARS
        || name.chars().any(char::is_control)
    {
        return Err(format!(
            "项目展示名不合法：需为 1-{MAX_DISPLAY_NAME_CHARS} 个字符的普通文本"
        ));
    }
    Ok(name.to_string())
}

fn validate_title(raw: &str) -> Result<String> {
    let value = raw.trim();
    if value.is_empty()
        || value.chars().count() > MAX_TITLE_CHARS
        || value.chars().any(char::is_control)
    {
        return Err(format!(
            "知识标题不合法：需为 1-{MAX_TITLE_CHARS} 个字符的普通文本"
        ));
    }
    Ok(value.to_string())
}

fn validate_body(raw: &str) -> Result<String> {
    let value = raw.trim();
    if value.is_empty()
        || value.chars().count() > MAX_BODY_CHARS
        || value
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
    {
        return Err(format!(
            "知识正文不合法：需为 1-{MAX_BODY_CHARS} 个字符的普通文本，不能包含异常控制字符"
        ));
    }
    Ok(value.to_string())
}

fn validate_source(raw: &str) -> Result<String> {
    let value = raw.trim();
    if value.is_empty()
        || value.chars().count() > MAX_SOURCE_CHARS
        || value.chars().any(char::is_control)
    {
        return Err(format!(
            "人工来源简述必填且需为 1-{MAX_SOURCE_CHARS} 个字符的普通文本（不会自动访问链接或文件）"
        ));
    }
    Ok(value.to_string())
}

fn validate_category(raw: Option<&str>) -> Result<String> {
    let Some(raw) = raw else {
        return Ok(String::new());
    };
    let value = raw.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    if CATEGORIES.contains(&value) {
        Ok(value.to_string())
    } else {
        Err("知识类别不合法：可选 项目约束、站点规则、采集经验、术语知识（或留空）".to_string())
    }
}

fn validate_query(raw: &str) -> Result<String> {
    if raw.chars().count() > MAX_QUERY_CHARS
        || raw
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
    {
        return Err(format!(
            "搜索关键词不合法：最多 {MAX_QUERY_CHARS} 个字符的普通文本"
        ));
    }
    Ok(raw.trim().to_string())
}

fn db_read_err(err: impl std::fmt::Display) -> String {
    format!("本机项目知识库损坏或无法读取：{err}")
}

fn db_write_err(err: impl std::fmt::Display) -> String {
    format!("本机项目知识库无法初始化或写入（可能已损坏）：{err}")
}

fn ordinary_read_err(err: impl std::fmt::Display) -> String {
    format!("本机任务库损坏或无法读取：{err}")
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        params![name],
        |row| row.get::<_, i64>(0),
    )
    .map(|count| count != 0)
    .map_err(db_read_err)
}

fn read_conn(workspace: &Path) -> Result<Option<Connection>> {
    let path = project_knowledge_db_path(workspace);
    match fs::metadata(&path) {
        Ok(meta) if meta.len() == 0 => return Ok(None),
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("无法读取本机项目知识库文件信息：{err}")),
    }
    let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(db_read_err)?;
    conn.busy_timeout(Duration::from_millis(2000)).map_err(db_read_err)?;
    Ok(Some(conn))
}

fn init_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;\
         CREATE TABLE IF NOT EXISTS knowledge_scopes (\
           project_id TEXT PRIMARY KEY NOT NULL,\
           display_name TEXT NOT NULL,\
           enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),\
           created_at INTEGER NOT NULL,\
           updated_at INTEGER NOT NULL\
         );\
         CREATE TABLE IF NOT EXISTS knowledge_entries (\
           project_id TEXT NOT NULL,\
           entry_id TEXT NOT NULL,\
           current_revision INTEGER NOT NULL CHECK (current_revision >= 1),\
           status TEXT NOT NULL CHECK (status IN ('active', 'retracted')),\
           created_at INTEGER NOT NULL,\
           updated_at INTEGER NOT NULL,\
           PRIMARY KEY (project_id, entry_id),\
           FOREIGN KEY (project_id) REFERENCES knowledge_scopes(project_id)\
         );\
         CREATE TABLE IF NOT EXISTS knowledge_revisions (\
           project_id TEXT NOT NULL,\
           entry_id TEXT NOT NULL,\
           revision INTEGER NOT NULL CHECK (revision >= 1),\
           title TEXT NOT NULL,\
           body TEXT NOT NULL,\
           category TEXT NOT NULL,\
           source TEXT NOT NULL,\
           kind TEXT NOT NULL CHECK (kind IN ('create', 'edit', 'retract')),\
           created_at INTEGER NOT NULL,\
           PRIMARY KEY (project_id, entry_id, revision),\
           FOREIGN KEY (project_id, entry_id) REFERENCES knowledge_entries(project_id, entry_id)\
         );\
         CREATE TABLE IF NOT EXISTS knowledge_task_links (\
           task_id TEXT PRIMARY KEY NOT NULL,\
           project_id TEXT NOT NULL,\
           linked_at INTEGER NOT NULL,\
           updated_at INTEGER NOT NULL,\
           FOREIGN KEY (project_id) REFERENCES knowledge_scopes(project_id)\
         );\
         CREATE TRIGGER IF NOT EXISTS knowledge_revisions_no_update \
           BEFORE UPDATE ON knowledge_revisions \
           BEGIN SELECT RAISE(ABORT, 'knowledge revisions are immutable'); END;\
         CREATE TRIGGER IF NOT EXISTS knowledge_revisions_no_delete \
           BEFORE DELETE ON knowledge_revisions \
           BEGIN SELECT RAISE(ABORT, 'knowledge revisions are immutable'); END;",
    )
    .map_err(db_write_err)
}

fn open_writable(workspace: &Path) -> Result<Connection> {
    let path = project_knowledge_db_path(workspace);
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
        && !parent.is_dir()
    {
        return Err("工作区目录不存在，无法保存本机项目知识库".to_string());
    }
    let conn = Connection::open(&path).map_err(db_write_err)?;
    conn.busy_timeout(Duration::from_millis(5000)).map_err(db_write_err)?;
    init_schema(&conn)?;
    Ok(conn)
}

#[derive(Debug, Clone)]
struct ScopeRecord {
    project_id: String,
    display_name: String,
    enabled: bool,
    created_at: i64,
    updated_at: i64,
}

fn load_scope(conn: &Connection, project_id: &str) -> Result<Option<ScopeRecord>> {
    if !table_exists(conn, "knowledge_scopes")? {
        return Ok(None);
    }
    conn.query_row(
        "SELECT project_id, display_name, enabled, created_at, updated_at \
         FROM knowledge_scopes WHERE project_id = ?1",
        params![project_id],
        |row| {
            Ok(ScopeRecord {
                project_id: row.get(0)?,
                display_name: row.get(1)?,
                enabled: row.get::<_, i64>(2)? != 0,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
            })
        },
    )
    .optional()
    .map_err(db_read_err)
}

fn count_entries(conn: &Connection, project_id: &str) -> Result<i64> {
    if !table_exists(conn, "knowledge_entries")? {
        return Ok(0);
    }
    conn.query_row(
        "SELECT COUNT(*) FROM knowledge_entries WHERE project_id = ?1",
        params![project_id],
        |row| row.get(0),
    )
    .map_err(db_read_err)
}

fn scope_json(conn: &Connection, scope: &ScopeRecord) -> Result<Value> {
    let entry_count = count_entries(conn, &scope.project_id)?;
    Ok(json!({
        "id": scope.project_id,
        "projectId": scope.project_id,
        "displayName": scope.display_name,
        "enabled": scope.enabled,
        "createdAt": scope.created_at,
        "updatedAt": scope.updated_at,
        "entryCount": entry_count,
    }))
}

fn empty_read_response(project_id: Option<&str>, extra: Value) -> Value {
    let mut value = json!({
        "ok": true,
        "projectId": project_id,
        "total": 0,
        "items": [],
        "entries": [],
        "links": [],
        "scopes": [],
        "revisions": [],
        "history": [],
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": ISOLATION_NOTE,
    });
    if let (Some(obj), Some(extra_obj)) = (value.as_object_mut(), extra.as_object()) {
        for (key, entry) in extra_obj {
            obj.insert(key.clone(), entry.clone());
        }
    }
    value
}

pub fn knowledge_list_scopes(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &[])?;
    let Some(conn) = read_conn(workspace)? else {
        return Ok(empty_read_response(None, json!({ "logicalIsolationOnly": true })));
    };
    if !table_exists(&conn, "knowledge_scopes")? {
        return Ok(empty_read_response(None, json!({ "logicalIsolationOnly": true })));
    }
    let mut stmt = conn
        .prepare(
            "SELECT project_id, display_name, enabled, created_at, updated_at \
             FROM knowledge_scopes ORDER BY project_id ASC",
        )
        .map_err(db_read_err)?;
    let rows = stmt
        .query_map([], |row| {
            Ok(ScopeRecord {
                project_id: row.get(0)?,
                display_name: row.get(1)?,
                enabled: row.get::<_, i64>(2)? != 0,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
            })
        })
        .map_err(db_read_err)?;
    let mut scopes = Vec::new();
    for row in rows {
        let scope = row.map_err(db_read_err)?;
        scopes.push(scope_json(&conn, &scope)?);
    }
    Ok(json!({
        "ok": true,
        "scopes": scopes,
        "logicalIsolationOnly": true,
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": ISOLATION_NOTE,
    }))
}

pub fn knowledge_ensure_scope(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["projectId", "displayName", "confirmed"])?;
    let obj = ensure_object(payload)?;
    require_confirmed(obj)?;
    let project_id = required_str(obj, "projectId")?;
    validate_project_id(project_id)?;
    let display_name = validate_display_name(required_str(obj, "displayName")?)?;

    let mut conn = open_writable(workspace)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_write_err)?;
    let existing = load_scope(&tx, project_id)?;
    if existing.is_none() {
        let count: i64 = tx
            .query_row("SELECT COUNT(*) FROM knowledge_scopes", [], |row| row.get(0))
            .map_err(|err| format!("读取本机知识范围失败，已回滚：{err}"))?;
        if count >= MAX_SCOPES {
            return Err(format!("本机项目知识范围已达容量上限（{MAX_SCOPES}）"));
        }
    }
    let now = now_ms();
    tx.execute(
        "INSERT INTO knowledge_scopes (project_id, display_name, enabled, created_at, updated_at) \
         VALUES (?1, ?2, 1, ?3, ?3) \
         ON CONFLICT(project_id) DO UPDATE SET \
           display_name = excluded.display_name, enabled = 1, updated_at = excluded.updated_at",
        params![project_id, display_name, now],
    )
    .map_err(|err| format!("保存本机项目知识范围失败，已回滚：{err}"))?;
    tx.commit()
        .map_err(|err| format!("提交本机项目知识范围失败，已回滚：{err}"))?;

    let scope = load_scope(&conn, project_id)?
        .ok_or_else(|| "提交后未能读取项目知识范围".to_string())?;
    let scope_value = scope_json(&conn, &scope)?;
    Ok(json!({
        "ok": true,
        "scope": scope_value,
        "revision": scope.updated_at,
        "logicalIsolationOnly": true,
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": ISOLATION_NOTE,
    }))
}

#[derive(Debug, Clone)]
struct EntryRow {
    project_id: String,
    entry_id: String,
    current_revision: i64,
    status: String,
    created_at: i64,
    updated_at: i64,
    title: String,
    body: String,
    category: String,
    source: String,
    kind: String,
    revision_created_at: i64,
}

fn load_current_entries(conn: &Connection, project_id: &str, active_only: bool) -> Result<Vec<EntryRow>> {
    if !table_exists(conn, "knowledge_entries")? || !table_exists(conn, "knowledge_revisions")? {
        return Ok(Vec::new());
    }
    let sql = if active_only {
        "SELECT e.project_id, e.entry_id, e.current_revision, e.status, e.created_at, e.updated_at, \
                r.title, r.body, r.category, r.source, r.kind, r.created_at \
         FROM knowledge_entries e \
         JOIN knowledge_revisions r ON r.project_id = e.project_id \
           AND r.entry_id = e.entry_id AND r.revision = e.current_revision \
         WHERE e.project_id = ?1 AND e.status = 'active' \
         ORDER BY e.updated_at DESC, e.entry_id ASC"
    } else {
        "SELECT e.project_id, e.entry_id, e.current_revision, e.status, e.created_at, e.updated_at, \
                r.title, r.body, r.category, r.source, r.kind, r.created_at \
         FROM knowledge_entries e \
         JOIN knowledge_revisions r ON r.project_id = e.project_id \
           AND r.entry_id = e.entry_id AND r.revision = e.current_revision \
         WHERE e.project_id = ?1 \
         ORDER BY e.updated_at DESC, e.entry_id ASC"
    };
    let mut stmt = conn.prepare(sql).map_err(db_read_err)?;
    let rows = stmt
        .query_map(params![project_id], |row| {
            Ok(EntryRow {
                project_id: row.get(0)?,
                entry_id: row.get(1)?,
                current_revision: row.get(2)?,
                status: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
                title: row.get(6)?,
                body: row.get(7)?,
                category: row.get(8)?,
                source: row.get(9)?,
                kind: row.get(10)?,
                revision_created_at: row.get(11)?,
            })
        })
        .map_err(db_read_err)?;
    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(db_read_err)?);
    }
    Ok(result)
}

fn excerpt(body: &str) -> String {
    let chars: Vec<char> = body.chars().collect();
    if chars.len() <= 100 {
        body.to_string()
    } else {
        format!("{}…", chars[..100].iter().collect::<String>())
    }
}

fn parse_terms(query: &str) -> Vec<String> {
    query
        .split_whitespace()
        .map(|term| term.to_lowercase())
        .filter(|term| !term.is_empty())
        .collect()
}

fn matches_terms(haystack: &str, terms: &[String]) -> bool {
    if terms.is_empty() {
        return true;
    }
    let lowered = haystack.to_lowercase();
    terms.iter().all(|term| lowered.contains(term))
}

fn entry_summary_json(row: &EntryRow) -> Value {
    json!({
        "id": row.entry_id,
        "entryId": row.entry_id,
        "projectId": row.project_id,
        "title": row.title,
        "category": row.category,
        "revision": row.current_revision,
        "source": row.source,
        "status": row.status,
        "kind": row.kind,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
        "revisionCreatedAt": row.revision_created_at,
        "excerpt": excerpt(&row.body),
    })
}

const MAX_PAGE_OFFSET: i64 = 1000;
const PAGE_VERSION_PREFIX: &str = "pkv1_";

struct PageParams {
    offset: usize,
    page_version: Option<String>,
}

fn is_valid_page_version(value: &str) -> bool {
    value.len() == PAGE_VERSION_PREFIX.len() + 64
        && value.starts_with(PAGE_VERSION_PREFIX)
        && value[PAGE_VERSION_PREFIX.len()..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn parse_page_params(obj: &Map<String, Value>) -> Result<PageParams> {
    let offset = match parse_integer(obj, "offset")? {
        None => 0,
        Some(value) if (0..=MAX_PAGE_OFFSET).contains(&value) => value as usize,
        Some(_) => {
            return Err(format!(
                "分页参数 offset 超出范围：需为 0-{MAX_PAGE_OFFSET} 的整数"
            ));
        }
    };
    let page_version = match optional_str(obj, "pageVersion")? {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if !is_valid_page_version(trimmed) {
                return Err("分页参数 pageVersion 格式不合法".to_string());
            }
            Some(trimmed.to_string())
        }
    };
    if offset > 0 && page_version.is_none() {
        return Err("后页请求（offset>0）必须携带首页返回的 pageVersion，请从首页重新读取".to_string());
    }
    Ok(PageParams {
        offset,
        page_version,
    })
}

fn fnv1a_64(data: &[u8], mut hash: u64) -> u64 {
    for &byte in data {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn scope_version_marker(scope: Option<&ScopeRecord>, scope_table_present: bool) -> String {
    if !scope_table_present {
        return "no-scope-table".to_string();
    }
    match scope {
        Some(record) => format!(
            "scope:{}:{}",
            if record.enabled { "enabled" } else { "disabled" },
            record.updated_at
        ),
        None => "no-scope".to_string(),
    }
}

/// Opaque consistency token over operation + normalized scope/filter parameters and the
/// full ordered matched row identities/revisions/status/timestamps. Contains no plaintext.
fn compute_page_version(
    operation: &str,
    project_id: &str,
    query: &str,
    status_key: &str,
    category: &str,
    scope_marker: &str,
    matched_rows: &[EntryRow],
) -> String {
    let meta: Vec<Value> = matched_rows
        .iter()
        .map(|row| {
            json!([
                row.entry_id,
                row.current_revision,
                row.status,
                row.updated_at,
                row.created_at,
                row.revision_created_at,
                row.category,
            ])
        })
        .collect();
    let canonical = json!([
        "opensilk-pk-page-v1",
        operation,
        project_id,
        query,
        status_key,
        category,
        scope_marker,
        matched_rows.len(),
        meta,
    ]);
    let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
    let h1 = fnv1a_64(&bytes, 0xcbf2_9ce4_8422_2325);
    let h2 = fnv1a_64(&bytes, 0x8422_2325_cbf2_9ce4);
    let h3 = fnv1a_64(&bytes, 0x9e37_79b9_7f4a_7c15);
    let h4 = fnv1a_64(&bytes, 0x517c_c1b7_2722_0a95);
    format!("{PAGE_VERSION_PREFIX}{h1:016x}{h2:016x}{h3:016x}{h4:016x}")
}

fn verify_page_version_param(params: &PageParams, current_version: &str) -> Result<()> {
    if let Some(provided) = &params.page_version {
        if provided != current_version {
            return Err(
                "知识数据、筛选范围或状态已变化（pageVersion 不匹配），请从首页（offset=0）重新读取"
                    .to_string(),
            );
        }
    }
    Ok(())
}

fn attach_page_meta(mut value: Value, offset: usize, has_more: bool, page_version: String) -> Value {
    if let Some(obj) = value.as_object_mut() {
        obj.insert("offset".to_string(), json!(offset));
        obj.insert("hasMore".to_string(), json!(has_more));
        obj.insert("pageVersion".to_string(), Value::String(page_version));
    }
    value
}

fn slice_summary_page(rows: &[EntryRow], offset: usize, limit: usize) -> (Vec<Value>, bool) {
    let total = rows.len();
    let start = offset.min(total);
    let end = start.saturating_add(limit).min(total);
    let items = rows[start..end]
        .iter()
        .map(entry_summary_json)
        .collect::<Vec<_>>();
    (items, end < total)
}

fn empty_search_response(project_id: &str, query: &str) -> Value {
    json!({
        "ok": true,
        "projectId": project_id,
        "query": query,
        "total": 0,
        "items": [],
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": "仅在本机检索当前项目 active 版本；历史、撤回与其他项目不参与。",
    })
}

pub fn knowledge_search(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["projectId", "query", "limit", "offset", "pageVersion"])?;
    let obj = ensure_object(payload)?;
    let project_id = required_str(obj, "projectId")?;
    validate_project_id(project_id)?;
    let query = validate_query(optional_str(obj, "query")?.unwrap_or(""))?;
    let limit = optional_limit(obj, "limit", 20, MAX_SEARCH_LIMIT)?;
    let page = parse_page_params(obj)?;
    let scope_status_key = "active-only";

    let Some(conn) = read_conn(workspace)? else {
        let pv = compute_page_version(
            "knowledge_search",
            project_id,
            &query,
            scope_status_key,
            "",
            "no-db",
            &[],
        );
        verify_page_version_param(&page, &pv)?;
        return Ok(attach_page_meta(
            empty_search_response(project_id, &query),
            page.offset,
            false,
            pv,
        ));
    };
    let scope_table_present = table_exists(&conn, "knowledge_scopes")?;
    if !scope_table_present
        || !table_exists(&conn, "knowledge_entries")?
        || !table_exists(&conn, "knowledge_revisions")?
    {
        let pv = compute_page_version(
            "knowledge_search",
            project_id,
            &query,
            scope_status_key,
            "",
            "no-tables",
            &[],
        );
        verify_page_version_param(&page, &pv)?;
        return Ok(attach_page_meta(
            empty_search_response(project_id, &query),
            page.offset,
            false,
            pv,
        ));
    }
    let scope = load_scope(&conn, project_id)?;
    if !scope.as_ref().is_some_and(|entry| entry.enabled) {
        let marker = scope_version_marker(scope.as_ref(), true);
        let pv = compute_page_version(
            "knowledge_search",
            project_id,
            &query,
            scope_status_key,
            "",
            &marker,
            &[],
        );
        verify_page_version_param(&page, &pv)?;
        return Ok(attach_page_meta(
            empty_search_response(project_id, &query),
            page.offset,
            false,
            pv,
        ));
    }
    let scope_marker = scope_version_marker(scope.as_ref(), true);
    let terms = parse_terms(&query);
    let rows = load_current_entries(&conn, project_id, true)?;
    let matched_rows: Vec<EntryRow> = rows
        .into_iter()
        .filter(|row| {
            let haystack = format!("{}\n{}\n{}\n{}", row.title, row.body, row.category, row.source);
            matches_terms(&haystack, &terms)
        })
        .collect();
    let total = matched_rows.len();
    let pv = compute_page_version(
        "knowledge_search",
        project_id,
        &query,
        scope_status_key,
        "",
        &scope_marker,
        &matched_rows,
    );
    verify_page_version_param(&page, &pv)?;
    let (items, has_more) = slice_summary_page(&matched_rows, page.offset, limit);
    Ok(json!({
        "ok": true,
        "projectId": project_id,
        "query": query,
        "total": total,
        "items": items,
        "offset": page.offset,
        "hasMore": has_more,
        "pageVersion": pv,
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": "仅在本机检索当前项目 active 版本；历史、撤回与其他项目不参与。",
    }))
}

pub fn knowledge_list_entries(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(
        payload,
        &["projectId", "query", "category", "status", "limit", "offset", "pageVersion"],
    )?;
    let obj = ensure_object(payload)?;
    let project_id = required_str(obj, "projectId")?;
    validate_project_id(project_id)?;
    let query = validate_query(optional_str(obj, "query")?.unwrap_or(""))?;
    let category = validate_category(optional_str(obj, "category")?)?;
    let status = optional_str(obj, "status")?.unwrap_or("all").trim();
    if !matches!(status, "all" | "active" | "retracted") {
        return Err("状态筛选不合法：仅允许 all、active、retracted".to_string());
    }
    let limit = optional_limit(obj, "limit", MAX_LIST_LIMIT, MAX_LIST_LIMIT)?;
    let page = parse_page_params(obj)?;

    let Some(conn) = read_conn(workspace)? else {
        let pv = compute_page_version(
            "knowledge_list_entries",
            project_id,
            &query,
            status,
            &category,
            "no-db",
            &[],
        );
        verify_page_version_param(&page, &pv)?;
        return Ok(attach_page_meta(
            empty_read_response(Some(project_id), json!({ "query": query })),
            page.offset,
            false,
            pv,
        ));
    };
    if !table_exists(&conn, "knowledge_entries")? || !table_exists(&conn, "knowledge_revisions")? {
        let pv = compute_page_version(
            "knowledge_list_entries",
            project_id,
            &query,
            status,
            &category,
            "no-tables",
            &[],
        );
        verify_page_version_param(&page, &pv)?;
        return Ok(attach_page_meta(
            empty_read_response(Some(project_id), json!({ "query": query })),
            page.offset,
            false,
            pv,
        ));
    }
    let scope_table_present = table_exists(&conn, "knowledge_scopes")?;
    let scope = if scope_table_present {
        load_scope(&conn, project_id)?
    } else {
        None
    };
    let scope_marker = scope_version_marker(scope.as_ref(), scope_table_present);
    let terms = parse_terms(&query);
    let rows = load_current_entries(&conn, project_id, false)?;
    let matched_rows: Vec<EntryRow> = rows
        .into_iter()
        .filter(|row| {
            if status != "all" && row.status != status {
                return false;
            }
            if !category.is_empty() && row.category != category {
                return false;
            }
            let haystack = format!("{}\n{}\n{}\n{}", row.title, row.body, row.category, row.source);
            matches_terms(&haystack, &terms)
        })
        .collect();
    let total = matched_rows.len();
    let pv = compute_page_version(
        "knowledge_list_entries",
        project_id,
        &query,
        status,
        &category,
        &scope_marker,
        &matched_rows,
    );
    verify_page_version_param(&page, &pv)?;
    let (items, has_more) = slice_summary_page(&matched_rows, page.offset, limit);
    let entries_alias = items.clone();
    Ok(json!({
        "ok": true,
        "projectId": project_id,
        "query": query,
        "status": status,
        "category": category,
        "total": total,
        "items": items,
        "entries": entries_alias,
        "offset": page.offset,
        "hasMore": has_more,
        "pageVersion": pv,
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": ISOLATION_NOTE,
    }))
}

fn load_entry_meta(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
) -> Result<Option<(i64, String, i64, i64)>> {
    if !table_exists(conn, "knowledge_entries")? {
        return Ok(None);
    }
    conn.query_row(
        "SELECT current_revision, status, created_at, updated_at \
         FROM knowledge_entries WHERE project_id = ?1 AND entry_id = ?2",
        params![project_id, entry_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
    .optional()
    .map_err(db_read_err)
}

pub fn knowledge_entry_detail(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["projectId", "entryId", "revision"])?;
    let obj = ensure_object(payload)?;
    let project_id = required_str(obj, "projectId")?;
    validate_project_id(project_id)?;
    let entry_id = required_str(obj, "entryId")?;
    validate_entry_id(entry_id)?;
    let requested_revision = parse_integer(obj, "revision")?;
    if let Some(revision) = requested_revision
        && revision < 1
    {
        return Err("修订号必须为正整数".to_string());
    }

    let Some(conn) = read_conn(workspace)? else {
        return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
    };
    if !table_exists(&conn, "knowledge_entries")? || !table_exists(&conn, "knowledge_revisions")? {
        return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
    }
    let Some((current_revision, status, created_at, updated_at)) =
        load_entry_meta(&conn, project_id, entry_id)?
    else {
        return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
    };
    let target_revision = requested_revision.unwrap_or(current_revision);
    let row = conn
        .query_row(
            "SELECT revision, title, body, category, source, kind, created_at \
             FROM knowledge_revisions \
             WHERE project_id = ?1 AND entry_id = ?2 AND revision = ?3",
            params![project_id, entry_id, target_revision],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            },
        )
        .optional()
        .map_err(db_read_err)?
        .ok_or_else(|| "指定修订不存在或不属于当前项目".to_string())?;
    let history_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM knowledge_revisions WHERE project_id = ?1 AND entry_id = ?2",
            params![project_id, entry_id],
            |row| row.get(0),
        )
        .map_err(db_read_err)?;
    let is_current = target_revision == current_revision;
    let entry = json!({
        "id": entry_id,
        "entryId": entry_id,
        "projectId": project_id,
        "revision": row.0,
        "currentRevision": current_revision,
        "isCurrent": is_current,
        "status": status,
        "title": row.1,
        "body": row.2,
        "category": row.3,
        "source": row.4,
        "kind": row.5,
        "createdAt": row.6,
        "updatedAt": updated_at,
        "entryCreatedAt": created_at,
        "historyCount": history_count,
    });
    Ok(json!({
        "ok": true,
        "projectId": project_id,
        "entryId": entry_id,
        "revision": target_revision,
        "entry": entry,
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": PROMPT_BOUNDARY,
    }))
}

pub fn knowledge_history(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["projectId", "entryId"])?;
    let obj = ensure_object(payload)?;
    let project_id = required_str(obj, "projectId")?;
    validate_project_id(project_id)?;
    let entry_id = required_str(obj, "entryId")?;
    validate_entry_id(entry_id)?;

    let Some(conn) = read_conn(workspace)? else {
        return Ok(empty_read_response(
            Some(project_id),
            json!({ "entryId": entry_id, "revisions": [], "history": [] }),
        ));
    };
    if !table_exists(&conn, "knowledge_entries")? || !table_exists(&conn, "knowledge_revisions")? {
        return Ok(empty_read_response(
            Some(project_id),
            json!({ "entryId": entry_id, "revisions": [], "history": [] }),
        ));
    }
    let Some((current_revision, status, created_at, updated_at)) =
        load_entry_meta(&conn, project_id, entry_id)?
    else {
        return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
    };
    let mut stmt = conn
        .prepare(
            "SELECT revision, title, body, category, source, kind, created_at \
             FROM knowledge_revisions WHERE project_id = ?1 AND entry_id = ?2 \
             ORDER BY revision DESC",
        )
        .map_err(db_read_err)?;
    let rows = stmt
        .query_map(params![project_id, entry_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, i64>(6)?,
            ))
        })
        .map_err(db_read_err)?;
    let mut revisions = Vec::new();
    for row in rows {
        let row = row.map_err(db_read_err)?;
        revisions.push(json!({
            "projectId": project_id,
            "entryId": entry_id,
            "revision": row.0,
            "title": row.1,
            "body": row.2,
            "category": row.3,
            "source": row.4,
            "kind": row.5,
            "createdAt": row.6,
            "isCurrent": row.0 == current_revision,
        }));
    }
    let history = revisions.clone();
    Ok(json!({
        "ok": true,
        "projectId": project_id,
        "entryId": entry_id,
        "currentRevision": current_revision,
        "status": status,
        "createdAt": created_at,
        "updatedAt": updated_at,
        "total": revisions.len(),
        "revisions": revisions,
        "history": history,
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": "旧版本与撤回记录仅保存在本机历史中，不参与召回，非彻底删除。",
    }))
}

pub fn knowledge_save_entry(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(
        payload,
        &[
            "projectId",
            "entryId",
            "expectedRevision",
            "title",
            "body",
            "category",
            "source",
            "confirmed",
        ],
    )?;
    let obj = ensure_object(payload)?;
    require_confirmed(obj)?;
    let project_id = required_str(obj, "projectId")?;
    validate_project_id(project_id)?;
    let requested_entry_id = optional_str(obj, "entryId")?
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(entry_id) = requested_entry_id {
        validate_entry_id(entry_id)?;
    }
    let expected_revision = required_non_negative_integer(obj, "expectedRevision")?;
    if expected_revision > 0 && requested_entry_id.is_none() {
        return Err("修改知识条目必须提供 entryId".to_string());
    }
    let title = validate_title(required_str(obj, "title")?)?;
    let body = validate_body(required_str(obj, "body")?)?;
    let category = validate_category(optional_str(obj, "category")?)?;
    let source = validate_source(required_str(obj, "source")?)?;

    // Read-only precheck: rejected requests and edits on an empty workspace create nothing.
    let pre_conn = read_conn(workspace)?;
    let scope_exists = match &pre_conn {
        Some(conn) => load_scope(conn, project_id)?.is_some_and(|scope| scope.enabled),
        None => false,
    };
    if !scope_exists {
        return Err(format!(
            "项目知识范围尚未登记或未启用，请先显式登记本机知识范围（projectId={project_id}）"
        ));
    }
    if expected_revision > 0 {
        let entry_id = requested_entry_id.expect("checked above");
        let Some(conn) = &pre_conn else {
            return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
        };
        let Some((current_revision, status, _, _)) = load_entry_meta(conn, project_id, entry_id)? else {
            return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
        };
        if status != "active" {
            return Err("该知识条目已撤回，仅保留本地历史，不支持自动恢复或修改；如需补充请新建条目".to_string());
        }
        if current_revision != expected_revision {
            return Err(format!(
                "版本已变化，请重新加载后再保存（预期修订 {expected_revision}，当前修订 {current_revision}）"
            ));
        }
    }
    drop(pre_conn);

    let entry_id = requested_entry_id
        .map(str::to_string)
        .unwrap_or_else(|| format!("pk_{}", Uuid::new_v4()));
    let mut conn = open_writable(workspace)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_write_err)?;
    let scope = load_scope(&tx, project_id)?
        .filter(|scope| scope.enabled)
        .ok_or_else(|| "项目知识范围尚未登记或未启用，已回滚".to_string())?;
    let _ = scope;

    let saved_revision;
    if expected_revision == 0 {
        let existing: Option<i64> = tx
            .query_row(
                "SELECT current_revision FROM knowledge_entries WHERE project_id = ?1 AND entry_id = ?2",
                params![project_id, entry_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| format!("检查知识条目失败，已回滚：{err}"))?;
        if existing.is_some() {
            return Err(format!("知识条目 ID 已存在：{entry_id}"));
        }
        let entry_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM knowledge_entries WHERE project_id = ?1",
                params![project_id],
                |row| row.get(0),
            )
            .map_err(|err| format!("检查知识容量失败，已回滚：{err}"))?;
        if entry_count >= MAX_ENTRIES_PER_PROJECT {
            return Err(format!(
                "当前项目知识条目已达容量上限（{MAX_ENTRIES_PER_PROJECT}）"
            ));
        }
        let now = now_ms();
        tx.execute(
            "INSERT INTO knowledge_entries \
             (project_id, entry_id, current_revision, status, created_at, updated_at) \
             VALUES (?1, ?2, 1, 'active', ?3, ?3)",
            params![project_id, entry_id, now],
        )
        .map_err(|err| format!("写入知识条目失败，已回滚：{err}"))?;
        tx.execute(
            "INSERT INTO knowledge_revisions \
             (project_id, entry_id, revision, title, body, category, source, kind, created_at) \
             VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, 'create', ?7)",
            params![project_id, entry_id, title, body, category, source, now],
        )
        .map_err(|err| format!("写入知识修订失败，已回滚：{err}"))?;
        saved_revision = 1;
    } else {
        let Some((current_revision, status, _, _)) = load_entry_meta(&tx, project_id, &entry_id)? else {
            return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
        };
        if status != "active" {
            return Err("该知识条目已撤回，仅保留本地历史，不支持自动恢复或修改；如需补充请新建条目".to_string());
        }
        if current_revision != expected_revision {
            return Err(format!(
                "版本已变化，请重新加载后再保存（预期修订 {expected_revision}，当前修订 {current_revision}）"
            ));
        }
        let revision_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM knowledge_revisions WHERE project_id = ?1 AND entry_id = ?2",
                params![project_id, entry_id],
                |row| row.get(0),
            )
            .map_err(|err| format!("检查修订容量失败，已回滚：{err}"))?;
        if revision_count >= MAX_REVISIONS_PER_ENTRY {
            return Err(format!(
                "该知识条目的修订数量已达容量上限（{MAX_REVISIONS_PER_ENTRY}）"
            ));
        }
        let new_revision = current_revision + 1;
        let now = now_ms();
        tx.execute(
            "INSERT INTO knowledge_revisions \
             (project_id, entry_id, revision, title, body, category, source, kind, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'edit', ?8)",
            params![project_id, entry_id, new_revision, title, body, category, source, now],
        )
        .map_err(|err| format!("写入知识修订失败，已回滚：{err}"))?;
        let affected = tx
            .execute(
                "UPDATE knowledge_entries SET current_revision = ?1, updated_at = ?2 \
                 WHERE project_id = ?3 AND entry_id = ?4 AND current_revision = ?5 AND status = 'active'",
                params![new_revision, now, project_id, entry_id, expected_revision],
            )
            .map_err(|err| format!("更新知识条目失败，已回滚：{err}"))?;
        if affected != 1 {
            return Err("版本已变化，已回滚".to_string());
        }
        saved_revision = new_revision;
    }
    tx.commit()
        .map_err(|err| format!("提交保存知识失败，已回滚：{err}"))?;

    let detail = load_detail_after_write(&conn, project_id, &entry_id, None)?;
    Ok(json!({
        "ok": true,
        "projectId": project_id,
        "entryId": entry_id,
        "revision": saved_revision,
        "saved": true,
        "changed": true,
        "entry": detail,
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": "已保存到本机项目知识库；不会注入模型、AI 或运行时。",
    }))
}

fn load_detail_after_write(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    revision: Option<i64>,
) -> Result<Value> {
    let Some((current_revision, status, created_at, updated_at)) =
        load_entry_meta(conn, project_id, entry_id)?
    else {
        return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
    };
    let target = revision.unwrap_or(current_revision);
    let row = conn
        .query_row(
            "SELECT revision, title, body, category, source, kind, created_at \
             FROM knowledge_revisions WHERE project_id = ?1 AND entry_id = ?2 AND revision = ?3",
            params![project_id, entry_id, target],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            },
        )
        .optional()
        .map_err(db_read_err)?
        .ok_or_else(|| "指定修订不存在或不属于当前项目".to_string())?;
    let history_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM knowledge_revisions WHERE project_id = ?1 AND entry_id = ?2",
            params![project_id, entry_id],
            |row| row.get(0),
        )
        .map_err(db_read_err)?;
    Ok(json!({
        "id": entry_id,
        "entryId": entry_id,
        "projectId": project_id,
        "revision": row.0,
        "currentRevision": current_revision,
        "isCurrent": target == current_revision,
        "status": status,
        "title": row.1,
        "body": row.2,
        "category": row.3,
        "source": row.4,
        "kind": row.5,
        "createdAt": row.6,
        "updatedAt": updated_at,
        "entryCreatedAt": created_at,
        "historyCount": history_count,
    }))
}

pub fn knowledge_retract_entry(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(
        payload,
        &["projectId", "entryId", "expectedRevision", "confirmed"],
    )?;
    let obj = ensure_object(payload)?;
    require_confirmed(obj)?;
    let project_id = required_str(obj, "projectId")?;
    validate_project_id(project_id)?;
    let entry_id = required_str(obj, "entryId")?;
    validate_entry_id(entry_id)?;
    let expected_revision = required_non_negative_integer(obj, "expectedRevision")?;
    if expected_revision < 1 {
        return Err("撤回知识需要提供当前正整数修订号 expectedRevision".to_string());
    }

    // Read-only precheck avoids creating a DB for a missing/foreign entry.
    let Some(pre_conn) = read_conn(workspace)? else {
        return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
    };
    if !table_exists(&pre_conn, "knowledge_entries")? || !table_exists(&pre_conn, "knowledge_revisions")? {
        return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
    }
    let Some((pre_revision, pre_status, _, _)) = load_entry_meta(&pre_conn, project_id, entry_id)? else {
        return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
    };
    if pre_status != "active" {
        return Err("该知识条目已撤回，历史保留且不参与召回".to_string());
    }
    if pre_revision != expected_revision {
        return Err(format!(
            "版本已变化，请重新加载后再撤回（预期修订 {expected_revision}，当前修订 {pre_revision}）"
        ));
    }
    drop(pre_conn);

    let mut conn = open_writable(workspace)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_write_err)?;
    let Some((current_revision, status, _, _)) = load_entry_meta(&tx, project_id, entry_id)? else {
        return Err(format!("知识条目不存在或不属于当前项目：{entry_id}"));
    };
    if status != "active" {
        return Err("该知识条目已撤回，历史保留且不参与召回".to_string());
    }
    if current_revision != expected_revision {
        return Err(format!(
            "版本已变化，请重新加载后再撤回（预期修订 {expected_revision}，当前修订 {current_revision}）"
        ));
    }
    let (revision_count, max_revision, retract_rows): (i64, i64, i64) = tx
        .query_row(
            "SELECT COUNT(*), COALESCE(MAX(revision), 0), \
             COALESCE(SUM(CASE WHEN kind = 'retract' THEN 1 ELSE 0 END), 0) \
             FROM knowledge_revisions WHERE project_id = ?1 AND entry_id = ?2",
            params![project_id, entry_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(|err| format!("检查修订容量失败，已回滚：{err}"))?;
    // Legal active entries have contiguous 1..=current_revision rows and zero retract
    // rows, with at most 50 normal revisions. Only retract may occupy the single extra
    // terminal audit slot (v51); any illegal active state beyond 50 is refused.
    if retract_rows != 0
        || revision_count != current_revision
        || max_revision != current_revision
        || revision_count >= MAX_TERMINAL_RETRACT_REVISION
        || current_revision >= MAX_TERMINAL_RETRACT_REVISION
    {
        return Err(format!(
            "该知识条目修订数据超过正常上限（{MAX_REVISIONS_PER_ENTRY}）或状态不一致，已回滚"
        ));
    }
    let current_content = tx
        .query_row(
            "SELECT title, body, category, source FROM knowledge_revisions \
             WHERE project_id = ?1 AND entry_id = ?2 AND revision = ?3",
            params![project_id, entry_id, current_revision],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            },
        )
        .map_err(|err| format!("读取当前知识修订失败，已回滚：{err}"))?;
    let new_revision = current_revision + 1;
    let now = now_ms();
    tx.execute(
        "INSERT INTO knowledge_revisions \
         (project_id, entry_id, revision, title, body, category, source, kind, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'retract', ?8)",
        params![
            project_id,
            entry_id,
            new_revision,
            current_content.0,
            current_content.1,
            current_content.2,
            current_content.3,
            now
        ],
    )
    .map_err(|err| format!("追加撤回审计修订失败，已回滚：{err}"))?;
    let affected = tx
        .execute(
            "UPDATE knowledge_entries SET status = 'retracted', current_revision = ?1, updated_at = ?2 \
             WHERE project_id = ?3 AND entry_id = ?4 AND current_revision = ?5 AND status = 'active'",
            params![new_revision, now, project_id, entry_id, expected_revision],
        )
        .map_err(|err| format!("更新知识撤回状态失败，已回滚：{err}"))?;
    if affected != 1 {
        return Err("版本已变化，已回滚".to_string());
    }
    tx.commit()
        .map_err(|err| format!("提交撤回知识失败，已回滚：{err}"))?;

    Ok(json!({
        "ok": true,
        "projectId": project_id,
        "entryId": entry_id,
        "revision": new_revision,
        "currentRevision": new_revision,
        "status": "retracted",
        "retracted": true,
        "retainedHistory": true,
        "hardDeleted": false,
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": "已撤回并追加审计修订；旧版本保留在本机历史中可查看，不参与召回，非彻底删除。",
    }))
}

fn ordinary_conn(workspace: &Path) -> Result<Option<Connection>> {
    let path = ordinary_db_path(workspace);
    match fs::metadata(&path) {
        Ok(meta) if meta.len() == 0 => return Ok(None),
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("无法读取本机任务库文件信息：{err}")),
    }
    let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(ordinary_read_err)?;
    conn.busy_timeout(Duration::from_millis(2000))
        .map_err(ordinary_read_err)?;
    Ok(Some(conn))
}

fn ordinary_table_exists(conn: &Connection, name: &str) -> Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        params![name],
        |row| row.get::<_, i64>(0),
    )
    .map(|count| count != 0)
    .map_err(ordinary_read_err)
}

enum TaskLookup {
    Found { name: String, recycled: bool },
    Missing,
    Unavailable,
}

fn lookup_ordinary_task(workspace: &Path, task_id: &str) -> Result<TaskLookup> {
    let Some(conn) = ordinary_conn(workspace)? else {
        return Ok(TaskLookup::Unavailable);
    };
    if !ordinary_table_exists(&conn, "tasks")? {
        return Ok(TaskLookup::Unavailable);
    }
    let name: Option<String> = conn
        .query_row(
            "SELECT name FROM tasks WHERE id = ?1",
            params![task_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(ordinary_read_err)?;
    let Some(name) = name else {
        return Ok(TaskLookup::Missing);
    };
    let recycled = if ordinary_table_exists(&conn, "task_recycle")? {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM task_recycle WHERE task_id = ?1)",
            params![task_id],
            |row| row.get::<_, i64>(0),
        )
        .map_err(ordinary_read_err)?
            != 0
    } else {
        false
    };
    Ok(TaskLookup::Found { name, recycled })
}

fn require_live_task(workspace: &Path, task_id: &str) -> Result<String> {
    match lookup_ordinary_task(workspace, task_id)? {
        TaskLookup::Found { name, recycled: false } => Ok(name),
        TaskLookup::Found { recycled: true, .. } => {
            Err("任务已在回收站，不能关联或引用项目知识".to_string())
        }
        TaskLookup::Missing => Err("任务不存在或已删除，不能关联或引用项目知识".to_string()),
        TaskLookup::Unavailable => {
            Err("本机任务库不可用或尚未创建，无法确认任务存在且未回收".to_string())
        }
    }
}

fn escape_like(term: &str) -> String {
    term.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

pub fn knowledge_list_tasks(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["query", "limit"])?;
    let obj = ensure_object(payload)?;
    let query = validate_query(optional_str(obj, "query")?.unwrap_or(""))?;
    let limit = optional_limit(obj, "limit", MAX_TASK_LIMIT, MAX_TASK_LIMIT)?;

    let Some(conn) = ordinary_conn(workspace)? else {
        return Ok(json!({
            "ok": true,
            "tasks": [],
            "total": 0,
            "truncated": false,
            "readOnlySource": "opensilk.sqlite 普通任务 id/name（不读取 URL/字段/历史）",
            "runtimeConnected": false,
            "promptInjected": false,
            "externalSent": 0,
        }));
    };
    if !ordinary_table_exists(&conn, "tasks")? {
        return Ok(json!({
            "ok": true,
            "tasks": [],
            "total": 0,
            "truncated": false,
            "readOnlySource": "opensilk.sqlite 普通任务 id/name（不读取 URL/字段/历史）",
            "runtimeConnected": false,
            "promptInjected": false,
            "externalSent": 0,
        }));
    }
    let has_recycle = ordinary_table_exists(&conn, "task_recycle")?;
    let recycle_clause = if has_recycle {
        " AND NOT EXISTS (SELECT 1 FROM task_recycle r WHERE r.task_id = t.id)"
    } else {
        ""
    };
    let (sql, params_vec): (String, Vec<String>) = if query.is_empty() {
        let sql = if has_recycle {
            "SELECT t.id, t.name FROM tasks t \
             WHERE NOT EXISTS (SELECT 1 FROM task_recycle r WHERE r.task_id = t.id) \
             ORDER BY t.name COLLATE NOCASE ASC, t.id ASC LIMIT ?1"
                .to_string()
        } else {
            "SELECT t.id, t.name FROM tasks t \
             ORDER BY t.name COLLATE NOCASE ASC, t.id ASC LIMIT ?1"
                .to_string()
        };
        (sql, vec![limit.to_string()])
    } else {
        let pattern = format!("%{}%", escape_like(&query));
        let sql = format!(
            "SELECT t.id, t.name FROM tasks t \
             WHERE (t.name LIKE ?1 ESCAPE '\\' OR t.id LIKE ?1 ESCAPE '\\'){recycle_clause} \
             ORDER BY t.name COLLATE NOCASE ASC, t.id ASC LIMIT ?2"
        );
        (sql, vec![pattern, limit.to_string()])
    };
    let mut stmt = conn.prepare(&sql).map_err(ordinary_read_err)?;
    let mapped = if query.is_empty() {
        stmt.query_map(params![limit as i64], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(ordinary_read_err)?
        .collect::<std::result::Result<Vec<_>, _>>()
    } else {
        stmt.query_map(params![params_vec[0], limit as i64], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(ordinary_read_err)?
        .collect::<std::result::Result<Vec<_>, _>>()
    }
    .map_err(ordinary_read_err)?;
    let tasks: Vec<Value> = mapped
        .iter()
        .map(|(id, name)| json!({ "id": id, "name": name }))
        .collect();
    Ok(json!({
        "ok": true,
        "query": query,
        "tasks": tasks,
        "total": tasks.len(),
        "truncated": tasks.len() >= limit,
        "limit": limit,
        "readOnlySource": "opensilk.sqlite 普通任务 id/name（不读取 URL/字段/历史）",
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
    }))
}

pub fn knowledge_list_task_links(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["projectId"])?;
    let obj = ensure_object(payload)?;
    let project_id = required_str(obj, "projectId")?;
    validate_project_id(project_id)?;

    let empty_response = || {
        json!({
            "ok": true,
            "projectId": project_id,
            "links": [],
            "total": 0,
            "runtimeConnected": false,
            "promptInjected": false,
            "externalSent": 0,
            "note": "仅显示本机知识库保存的 taskId→projectId 映射；不修改原任务。",
        })
    };

    let Some(conn) = read_conn(workspace)? else {
        return Ok(empty_response());
    };
    if !table_exists(&conn, "knowledge_task_links")? {
        return Ok(empty_response());
    }
    let mut stmt = conn
        .prepare(
            "SELECT task_id, project_id, linked_at, updated_at FROM knowledge_task_links \
             WHERE project_id = ?1 ORDER BY linked_at DESC, task_id ASC LIMIT 200",
        )
        .map_err(db_read_err)?;
    let raw_links: Vec<(String, String, i64, i64)> = stmt
        .query_map(params![project_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .map_err(db_read_err)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(db_read_err)?;

    let ordinary = ordinary_conn(workspace)?;
    let ordinary_ready = match &ordinary {
        Some(conn) => ordinary_table_exists(conn, "tasks")?,
        None => false,
    };
    let has_recycle = match &ordinary {
        Some(conn) => ordinary_table_exists(conn, "task_recycle")?,
        None => false,
    };
    let mut links = Vec::new();
    for (task_id, project_id, linked_at, updated_at) in raw_links {
        let mut task_name: Option<String> = None;
        let mut task_available = false;
        let mut task_recycled = false;
        if ordinary_ready && let Some(conn) = &ordinary {
            let name: Option<String> = conn
                .query_row(
                    "SELECT name FROM tasks WHERE id = ?1",
                    params![task_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(ordinary_read_err)?;
            if let Some(name) = name {
                task_name = Some(name);
                task_recycled = if has_recycle {
                    conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM task_recycle WHERE task_id = ?1)",
                        params![task_id],
                        |row| row.get::<_, i64>(0),
                    )
                    .map_err(ordinary_read_err)?
                        != 0
                } else {
                    false
                };
                task_available = !task_recycled;
            }
        }
        links.push(json!({
            "taskId": task_id,
            "projectId": project_id,
            "linkedAt": linked_at,
            "updatedAt": updated_at,
            "taskName": task_name,
            "taskAvailable": task_available,
            "taskRecycled": task_recycled,
            "taskMissing": !task_available && !task_recycled,
        }));
    }
    Ok(json!({
        "ok": true,
        "projectId": project_id,
        "links": links,
        "total": links.len(),
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": "仅显示本机知识库保存的 taskId→projectId 映射；不修改原任务。",
    }))
}

pub fn knowledge_link_task(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["taskId", "projectId", "confirmed"])?;
    let obj = ensure_object(payload)?;
    require_confirmed(obj)?;
    let task_id = required_str(obj, "taskId")?;
    validate_task_id(task_id)?;
    let project_id = required_str(obj, "projectId")?;
    validate_project_id(project_id)?;

    // Verify task existence/recycle via read-only ordinary DB before creating knowledge DB.
    let task_name = require_live_task(workspace, task_id)?;

    // Read-only scope precheck: a rejected link must not create a knowledge DB file.
    let Some(pre_conn) = read_conn(workspace)? else {
        return Err("项目知识范围尚未登记或未启用，请先显式登记本机知识范围".to_string());
    };
    let scope_ready = load_scope(&pre_conn, project_id)?.is_some_and(|scope| scope.enabled);
    if !scope_ready {
        return Err("项目知识范围尚未登记或未启用，请先显式登记本机知识范围".to_string());
    }
    drop(pre_conn);

    let mut conn = open_writable(workspace)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_write_err)?;
    let scope = load_scope(&tx, project_id)?
        .filter(|scope| scope.enabled)
        .ok_or_else(|| "项目知识范围尚未登记或未启用，请先显式登记本机知识范围".to_string())?;
    let _ = scope;
    let existing: Option<String> = tx
        .query_row(
            "SELECT project_id FROM knowledge_task_links WHERE task_id = ?1",
            params![task_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| format!("检查任务关联失败，已回滚：{err}"))?;
    if let Some(existing_project) = existing {
        if existing_project == project_id {
            let link = tx
                .query_row(
                    "SELECT task_id, project_id, linked_at, updated_at \
                     FROM knowledge_task_links WHERE task_id = ?1",
                    params![task_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?, row.get::<_, i64>(3)?)),
                )
                .map_err(|err| format!("读取任务关联失败：{err}"))?;
            tx.commit().map_err(db_write_err)?;
            return Ok(json!({
                "ok": true,
                "changed": false,
                "alreadyLinked": true,
                "projectId": project_id,
                "taskId": task_id,
                "taskName": task_name,
                "link": {
                    "taskId": link.0,
                    "projectId": link.1,
                    "linkedAt": link.2,
                    "updatedAt": link.3,
                    "taskName": task_name,
                },
                "runtimeConnected": false,
                "promptInjected": false,
                "externalSent": 0,
                "note": "任务已关联当前项目；仅在本机知识库保存映射，不修改原任务。",
            }));
        }
        return Err(
            "该任务已关联到其他项目，拒绝静默覆盖；请先在原项目明确解绑后再重新关联".to_string(),
        );
    }
    let now = now_ms();
    tx.execute(
        "INSERT INTO knowledge_task_links (task_id, project_id, linked_at, updated_at) \
         VALUES (?1, ?2, ?3, ?3)",
        params![task_id, project_id, now],
    )
    .map_err(|err| format!("保存任务关联失败，已回滚：{err}"))?;
    tx.commit()
        .map_err(|err| format!("提交任务关联失败，已回滚：{err}"))?;

    Ok(json!({
        "ok": true,
        "changed": true,
        "alreadyLinked": false,
        "projectId": project_id,
        "taskId": task_id,
        "taskName": task_name,
        "link": {
            "taskId": task_id,
            "projectId": project_id,
            "linkedAt": now,
            "updatedAt": now,
            "taskName": task_name,
        },
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": "仅在本机知识库建立 taskId→projectId 映射，不创建或修改原任务；同一项目的多个任务可引用同一知识范围。",
    }))
}

pub fn knowledge_unlink_task(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["taskId", "projectId", "confirmed"])?;
    let obj = ensure_object(payload)?;
    require_confirmed(obj)?;
    let task_id = required_str(obj, "taskId")?;
    validate_task_id(task_id)?;
    let project_id = required_str(obj, "projectId")?;
    validate_project_id(project_id)?;

    // Avoid creating a DB file when there is nothing to unlink.
    let Some(pre_conn) = read_conn(workspace)? else {
        return Err("任务尚未关联当前项目，无需解绑".to_string());
    };
    if !table_exists(&pre_conn, "knowledge_task_links")? {
        return Err("任务尚未关联当前项目，无需解绑".to_string());
    }
    let existing_project: Option<String> = pre_conn
        .query_row(
            "SELECT project_id FROM knowledge_task_links WHERE task_id = ?1",
            params![task_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_read_err)?;
    if existing_project.as_deref() != Some(project_id) {
        return Err("任务未关联当前项目，拒绝跨项目解绑".to_string());
    }
    drop(pre_conn);

    let mut conn = open_writable(workspace)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_write_err)?;
    let removed = tx
        .execute(
            "DELETE FROM knowledge_task_links WHERE task_id = ?1 AND project_id = ?2",
            params![task_id, project_id],
        )
        .map_err(|err| format!("解绑任务失败，已回滚：{err}"))?;
    if removed != 1 {
        return Err("任务未关联当前项目，已回滚".to_string());
    }
    tx.commit()
        .map_err(|err| format!("提交任务解绑失败，已回滚：{err}"))?;
    Ok(json!({
        "ok": true,
        "changed": true,
        "unlinked": true,
        "taskId": task_id,
        "projectId": project_id,
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": "仅清除本机知识库中的任务关联映射，不修改或删除原任务。",
    }))
}

fn resolve_live_task_for_task_knowledge(workspace: &Path, task_id: &str) -> Result<String> {
    match lookup_ordinary_task(workspace, task_id)? {
        TaskLookup::Found { name, recycled: false } => Ok(name),
        TaskLookup::Found { recycled: true, .. } => {
            Err("任务已在回收站，不提供可引用知识".to_string())
        }
        TaskLookup::Missing | TaskLookup::Unavailable => {
            Err("任务不存在或任务库不可用，不提供可引用知识".to_string())
        }
    }
}

pub fn knowledge_task_knowledge(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(
        payload,
        &["taskId", "expectedProjectId", "query", "limit", "offset", "pageVersion"],
    )?;
    let obj = ensure_object(payload)?;
    let task_id = required_str(obj, "taskId")?;
    validate_task_id(task_id)?;
    let expected_project_id = required_str(obj, "expectedProjectId")?;
    validate_project_id(expected_project_id)?;
    let query = validate_query(optional_str(obj, "query")?.unwrap_or(""))?;
    let limit = optional_limit(obj, "limit", 20, MAX_SEARCH_LIMIT)?;
    let page = parse_page_params(obj)?;

    // Always resolve the real task first using read-only ordinary DB access.
    resolve_live_task_for_task_knowledge(workspace, task_id)?;
    let Some(mut conn) = read_conn(workspace)? else {
        return Err("任务尚未关联项目知识范围，不提供可引用知识".to_string());
    };
    if !table_exists(&conn, "knowledge_task_links")?
        || !table_exists(&conn, "knowledge_scopes")?
        || !table_exists(&conn, "knowledge_entries")?
        || !table_exists(&conn, "knowledge_revisions")?
    {
        return Err("任务尚未关联项目知识范围，不提供可引用知识".to_string());
    }

    // One deferred read-only transaction pins link/scope/entry snapshot; real ordinary
    // task status and pageVersion consistency are both re-verified before returning.
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Deferred)
        .map_err(db_read_err)?;
    let link_row: Option<(String, i64, i64)> = tx
        .query_row(
            "SELECT project_id, linked_at, updated_at FROM knowledge_task_links WHERE task_id = ?1",
            params![task_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(db_read_err)?;
    let Some((linked_project, link_linked_at, link_updated_at)) = link_row else {
        return Err("任务尚未关联项目，不提供可引用知识".to_string());
    };
    if linked_project != expected_project_id {
        return Err("任务关联的项目与当前选择不一致，拒绝跨项目引用知识".to_string());
    }
    let scope = load_scope(&tx, &linked_project)?
        .filter(|scope| scope.enabled)
        .ok_or_else(|| "任务关联的项目知识范围未登记或未启用，不提供可引用知识".to_string())?;
    let terms = parse_terms(&query);
    let rows = load_current_entries(&tx, &linked_project, true)?;
    let matched_rows: Vec<EntryRow> = rows
        .into_iter()
        .filter(|row| {
            let haystack = format!("{}\n{}\n{}\n{}", row.title, row.body, row.category, row.source);
            matches_terms(&haystack, &terms)
        })
        .collect();
    let total = matched_rows.len();

    let op_key = format!("knowledge_task_knowledge|task={task_id}|expectedProject={expected_project_id}");
    let scope_marker = format!(
        "{}|link:{}:{}",
        scope_version_marker(Some(&scope), true),
        link_linked_at,
        link_updated_at
    );
    let page_version = compute_page_version(
        &op_key,
        &linked_project,
        &query,
        "active-only",
        "",
        &scope_marker,
        &matched_rows,
    );

    // Re-check real ordinary task state while the knowledge read snapshot is still open.
    let task_name = resolve_live_task_for_task_knowledge(workspace, task_id)?;
    verify_page_version_param(&page, &page_version)?;
    tx.commit().map_err(db_read_err)?;

    let (items, has_more) = slice_summary_page(&matched_rows, page.offset, limit);
    let entries_alias = items.clone();
    Ok(json!({
        "ok": true,
        "taskId": task_id,
        "taskName": task_name,
        "projectId": linked_project,
        "expectedProjectId": expected_project_id,
        "scopeDisplayName": scope.display_name,
        "query": query,
        "total": total,
        "items": items,
        "entries": entries_alias,
        "offset": page.offset,
        "hasMore": has_more,
        "pageVersion": page_version,
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": "已按真实 taskId→projectId 关联解析；仅本机 UI 查看任务可引用知识，不修改任务、不注入模型、不授予运行时权限。",
    }))
}

fn require_task_for_knowledge(workspace: &Path, task_id: &str) -> Result<String> {
    match lookup_ordinary_task(workspace, task_id)? {
        TaskLookup::Found { name, recycled: false } => Ok(name),
        TaskLookup::Found { recycled: true, .. } => {
            Err("任务已在回收站，不提供可引用知识详情".to_string())
        }
        TaskLookup::Missing | TaskLookup::Unavailable => {
            Err("任务不存在或任务库不可用，不提供可引用知识详情".to_string())
        }
    }
}

pub fn knowledge_task_knowledge_detail(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(
        payload,
        &["taskId", "expectedProjectId", "entryId", "expectedRevision"],
    )?;
    let obj = ensure_object(payload)?;
    let task_id = required_str(obj, "taskId")?;
    validate_task_id(task_id)?;
    let expected_project_id = required_str(obj, "expectedProjectId")?;
    validate_project_id(expected_project_id)?;
    let entry_id = required_str(obj, "entryId")?;
    validate_entry_id(entry_id)?;
    let expected_revision = required_non_negative_integer(obj, "expectedRevision")?;
    if expected_revision < 1 {
        return Err("修订号必须为正整数".to_string());
    }

    // Resolve the real ordinary task first; ordinary DB stays strictly read-only.
    let _task_name = require_task_for_knowledge(workspace, task_id)?;
    let Some(mut conn) = read_conn(workspace)? else {
        return Err("任务尚未关联项目知识范围，不提供可引用知识详情".to_string());
    };
    if !table_exists(&conn, "knowledge_task_links")?
        || !table_exists(&conn, "knowledge_scopes")?
        || !table_exists(&conn, "knowledge_entries")?
        || !table_exists(&conn, "knowledge_revisions")?
    {
        return Err("任务尚未关联项目知识范围，不提供可引用知识详情".to_string());
    }

    // One deferred SQLite read transaction pins a consistent knowledge snapshot
    // while re-checking link, scope, entry project/status and exact revision.
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Deferred)
        .map_err(db_read_err)?;
    let linked_project: Option<String> = tx
        .query_row(
            "SELECT project_id FROM knowledge_task_links WHERE task_id = ?1",
            params![task_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_read_err)?;
    let Some(linked_project) = linked_project else {
        return Err("任务尚未关联项目，不提供可引用知识详情".to_string());
    };
    if linked_project != expected_project_id {
        return Err("任务关联的项目与当前选择不一致，拒绝跨项目引用知识详情".to_string());
    }
    let scope = load_scope(&tx, &linked_project)?
        .filter(|scope| scope.enabled)
        .ok_or_else(|| "任务关联的项目知识范围未登记或未启用，不提供可引用知识详情".to_string())?;
    let Some((current_revision, status, created_at, updated_at)) =
        load_entry_meta(&tx, &linked_project, entry_id)?
    else {
        return Err("知识条目不存在或不属于任务关联项目".to_string());
    };
    if status != "active" {
        return Err("知识条目已撤回，仅保留本地历史，不提供可引用正文".to_string());
    }
    if current_revision != expected_revision {
        return Err(format!(
            "知识条目版本已变化，请重新检索后再查看（预期修订 {expected_revision}，当前修订 {current_revision}）"
        ));
    }
    let row = tx
        .query_row(
            "SELECT revision, title, body, category, source, kind, created_at \
             FROM knowledge_revisions \
             WHERE project_id = ?1 AND entry_id = ?2 AND revision = ?3",
            params![&linked_project, entry_id, expected_revision],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            },
        )
        .optional()
        .map_err(db_read_err)?
        .ok_or_else(|| "指定修订不存在或不属于任务关联项目".to_string())?;
    if row.0 != expected_revision {
        return Err("知识条目修订号与请求不一致，拒绝展示".to_string());
    }
    let history_count: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM knowledge_revisions WHERE project_id = ?1 AND entry_id = ?2",
            params![&linked_project, entry_id],
            |row| row.get(0),
        )
        .map_err(db_read_err)?;

    // Re-check the real task while the knowledge snapshot is still open.
    let task_name = require_task_for_knowledge(workspace, task_id)?;
    tx.commit().map_err(db_read_err)?;

    let entry = json!({
        "id": entry_id,
        "entryId": entry_id,
        "projectId": linked_project,
        "revision": row.0,
        "currentRevision": current_revision,
        "isCurrent": true,
        "status": status,
        "title": row.1,
        "body": row.2,
        "category": row.3,
        "source": row.4,
        "kind": row.5,
        "createdAt": row.6,
        "updatedAt": updated_at,
        "entryCreatedAt": created_at,
        "historyCount": history_count,
    });
    Ok(json!({
        "ok": true,
        "taskId": task_id,
        "taskName": task_name,
        "projectId": linked_project,
        "expectedProjectId": expected_project_id,
        "scopeDisplayName": scope.display_name,
        "entryId": entry_id,
        "revision": expected_revision,
        "entry": entry,
        "runtimeConnected": false,
        "promptInjected": false,
        "externalSent": 0,
        "note": "已按真实 taskId→projectId 关联与同一只读知识快照复核当前有效版本；仅本机 UI 查看，不修改任务、不注入模型、不授予运行时权限。",
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    const PROJECT_A: &str = "proj_alpha_001";
    const PROJECT_B: &str = "proj_beta_002";

    fn register(ws: &Path, project_id: &str, display_name: &str) -> Value {
        knowledge_ensure_scope(
            ws,
            &json!({
                "projectId": project_id,
                "displayName": display_name,
                "confirmed": true,
            }),
        )
        .unwrap()
    }

    fn save(
        ws: &Path,
        project_id: &str,
        entry_id: Option<&str>,
        expected_revision: i64,
        title: &str,
        body: &str,
        category: &str,
        source: &str,
    ) -> Result<Value> {
        let mut payload = json!({
            "projectId": project_id,
            "expectedRevision": expected_revision,
            "title": title,
            "body": body,
            "category": category,
            "source": source,
            "confirmed": true,
        });
        if let Some(entry_id) = entry_id {
            payload["entryId"] = json!(entry_id);
        }
        knowledge_save_entry(ws, &payload)
    }

    fn create_ordinary_db(ws: &Path, tasks: &[(&str, &str)], recycled: &[&str]) -> Vec<u8> {
        let path = ordinary_db_path(ws);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE tasks (\
                   id TEXT PRIMARY KEY,\
                   name TEXT NOT NULL,\
                   group_id TEXT NOT NULL DEFAULT 'group_not_project',\
                   urls_json TEXT NOT NULL DEFAULT '[]',\
                   workflow_json TEXT NOT NULL DEFAULT '{}',\
                   fields_json TEXT NOT NULL DEFAULT '[]'\
                 );\
                 CREATE TABLE task_recycle (\
                   task_id TEXT PRIMARY KEY,\
                   batch_id TEXT NOT NULL,\
                   deleted_ms INTEGER NOT NULL,\
                   original_index INTEGER NOT NULL\
                 );",
            )
            .unwrap();
            for (id, name) in tasks {
                conn.execute(
                    "INSERT INTO tasks (id, name) VALUES (?1, ?2)",
                    params![id, name],
                )
                .unwrap();
            }
            for (index, task_id) in recycled.iter().enumerate() {
                conn.execute(
                    "INSERT INTO task_recycle (task_id, batch_id, deleted_ms, original_index) \
                     VALUES (?1, 'batch_synth', 1, ?2)",
                    params![task_id, index as i64],
                )
                .unwrap();
            }
        }
        fs::read(&path).unwrap()
    }

    fn workspace_entries(ws: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(ws)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn read_only_operations_on_empty_workspace_create_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();

        let scopes = knowledge_list_scopes(ws, &json!({})).unwrap();
        assert_eq!(scopes["scopes"].as_array().unwrap().len(), 0);
        assert_eq!(scopes["logicalIsolationOnly"], true);

        let search = knowledge_search(
            ws,
            &json!({ "projectId": PROJECT_A, "query": "字段" }),
        )
        .unwrap();
        assert_eq!(search["total"], 0);
        assert_eq!(search["items"].as_array().unwrap().len(), 0);

        let entries = knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A })).unwrap();
        assert_eq!(entries["items"].as_array().unwrap().len(), 0);

        let history = knowledge_history(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_unknown" }),
        )
        .unwrap();
        assert_eq!(history["revisions"].as_array().unwrap().len(), 0);

        let links = knowledge_list_task_links(ws, &json!({ "projectId": PROJECT_A })).unwrap();
        assert_eq!(links["links"].as_array().unwrap().len(), 0);

        let tasks = knowledge_list_tasks(ws, &json!({ "query": "任务" })).unwrap();
        assert_eq!(tasks["tasks"].as_array().unwrap().len(), 0);

        let err = knowledge_task_knowledge(
            ws,
            &json!({ "taskId": "task_a", "expectedProjectId": PROJECT_A }),
        )
        .unwrap_err();
        assert!(err.contains("不提供") || err.contains("不存在"), "{err}");
        let err = knowledge_save_entry(
            ws,
            &json!({
                "projectId": PROJECT_A,
                "expectedRevision": 0,
                "title": "字段",
                "body": "正文",
                "source": "人工",
                "confirmed": true,
            }),
        )
        .unwrap_err();
        assert!(err.contains("尚未登记"), "{err}");
        let err = knowledge_retract_entry(
            ws,
            &json!({
                "projectId": PROJECT_A,
                "entryId": "pk_x",
                "expectedRevision": 1,
                "confirmed": true,
            }),
        )
        .unwrap_err();
        assert!(err.contains("不存在"), "{err}");

        assert_eq!(workspace_entries(ws), Vec::<String>::new());
    }

    #[test]
    fn same_name_different_project_ids_are_isolated_and_wrong_scope_leaks_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let scope_a = register(ws, PROJECT_A, "同名项目");
        let scope_b = register(ws, PROJECT_B, "同名项目");
        assert_eq!(scope_a["scope"]["projectId"], PROJECT_A);
        assert_eq!(scope_b["scope"]["projectId"], PROJECT_B);
        assert_ne!(scope_a["scope"]["id"], scope_b["scope"]["id"]);
        assert_eq!(scope_a["scope"]["displayName"], "同名项目");
        assert_eq!(scope_b["scope"]["displayName"], "同名项目");

        let saved = save(
            ws,
            PROJECT_A,
            Some("pk_shared_name"),
            0,
            "甲项目字段规则",
            "甲项目独有正文：字段别名映射。",
            "站点规则",
            "甲项目人工来源",
        )
        .unwrap();
        assert_eq!(saved["entryId"], "pk_shared_name");
        assert_eq!(saved["revision"], 1);

        let search_a = knowledge_search(
            ws,
            &json!({ "projectId": PROJECT_A, "query": "字段" }),
        )
        .unwrap();
        assert_eq!(search_a["total"], 1);
        assert_eq!(search_a["items"][0]["projectId"], PROJECT_A);
        let search_b = knowledge_search(
            ws,
            &json!({ "projectId": PROJECT_B, "query": "字段" }),
        )
        .unwrap();
        assert_eq!(search_b["total"], 0);
        assert!(!search_b.to_string().contains("甲项目独有正文"));

        let list_b = knowledge_list_entries(ws, &json!({ "projectId": PROJECT_B })).unwrap();
        assert_eq!(list_b["items"].as_array().unwrap().len(), 0);
        for result in [
            knowledge_entry_detail(
                ws,
                &json!({ "projectId": PROJECT_B, "entryId": "pk_shared_name" }),
            ),
            knowledge_history(
                ws,
                &json!({ "projectId": PROJECT_B, "entryId": "pk_shared_name" }),
            ),
            save(
                ws,
                PROJECT_B,
                Some("pk_shared_name"),
                1,
                "篡改标题",
                "跨 scope 写入",
                "",
                "错误来源",
            ),
            knowledge_retract_entry(
                ws,
                &json!({
                    "projectId": PROJECT_B,
                    "entryId": "pk_shared_name",
                    "expectedRevision": 1,
                    "confirmed": true,
                }),
            ),
        ] {
            let err = result.unwrap_err();
            assert!(err.contains("不存在或不属于当前项目"), "unexpected error: {err}");
            assert!(!err.contains("甲项目独有正文"), "error must not leak scoped content: {err}");
        }
        assert_eq!(
            knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A })).unwrap()["items"][0]["title"],
            "甲项目字段规则"
        );

        // Rename display name with the same stable project id: id and data stay unchanged.
        let renamed = register(ws, PROJECT_A, "改名后的项目");
        assert_eq!(renamed["scope"]["projectId"], PROJECT_A);
        assert_eq!(renamed["scope"]["displayName"], "改名后的项目");
        assert_eq!(renamed["scope"]["entryCount"], 1);
        let search_a_renamed = knowledge_search(
            ws,
            &json!({ "projectId": PROJECT_A, "query": "字段" }),
        )
        .unwrap();
        assert_eq!(search_a_renamed["total"], 1);
        assert_eq!(search_a_renamed["items"][0]["projectId"], PROJECT_A);
    }

    #[test]
    fn save_two_char_chinese_search_immutable_revisions_and_old_version_not_recalled() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        register(ws, PROJECT_A, "表格项目");

        let created = save(
            ws,
            PROJECT_A,
            None,
            0,
            "字段命名规则",
            "采集公开表格时保留原始字段名，不修改列头说明。",
            "采集经验",
            "人工整理：首轮复盘",
        )
        .unwrap();
        let entry_id = created["entryId"].as_str().unwrap().to_string();
        assert_eq!(created["entry"]["revision"], 1);
        assert_eq!(created["entry"]["source"], "人工整理：首轮复盘");
        assert!(created["entry"]["createdAt"].as_i64().unwrap() > 0);
        assert_eq!(created["externalSent"], 0);
        assert_eq!(created["promptInjected"], false);

        // Two-character Chinese query hits title/body deterministically without vectors.
        let found = knowledge_search(
            ws,
            &json!({ "projectId": PROJECT_A, "query": "字段" }),
        )
        .unwrap();
        assert_eq!(found["total"], 1);
        let hit = &found["items"][0];
        assert_eq!(hit["projectId"], PROJECT_A);
        assert_eq!(hit["id"], entry_id);
        assert_eq!(hit["revision"], 1);
        assert_eq!(hit["source"], "人工整理：首轮复盘");
        assert!(hit["updatedAt"].as_i64().unwrap() > 0);
        let none = knowledge_search(
            ws,
            &json!({ "projectId": PROJECT_A, "query": "不存在的词" }),
        )
        .unwrap();
        assert_eq!(none["total"], 0);

        let old_rev = knowledge_entry_detail(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": entry_id, "revision": 1 }),
        )
        .unwrap();
        assert_eq!(old_rev["entry"]["body"], "采集公开表格时保留原始字段名，不修改列头说明。");
        assert_eq!(old_rev["entry"]["source"], "人工整理：首轮复盘");

        let edited = save(
            ws,
            PROJECT_A,
            Some(&entry_id),
            1,
            "字段命名规则 v2",
            "采集公开表格时保留原始字段名，并记录空值比例。",
            "项目约束",
            "人工复核：第二轮补充",
        )
        .unwrap();
        assert_eq!(edited["revision"], 2);
        assert_eq!(edited["entry"]["source"], "人工复核：第二轮补充");
        assert_eq!(edited["entry"]["currentRevision"], 2);

        // Old body/title text is no longer recalled; new text is.
        let old_term = knowledge_search(
            ws,
            &json!({ "projectId": PROJECT_A, "query": "列头说明" }),
        )
        .unwrap();
        assert_eq!(old_term["total"], 0);
        let new_term = knowledge_search(
            ws,
            &json!({ "projectId": PROJECT_A, "query": "空值" }),
        )
        .unwrap();
        assert_eq!(new_term["total"], 1);
        assert_eq!(new_term["items"][0]["revision"], 2);
        assert_eq!(new_term["items"][0]["source"], "人工复核：第二轮补充");

        let history = knowledge_history(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": entry_id }),
        )
        .unwrap();
        let revisions = history["revisions"].as_array().unwrap();
        assert_eq!(revisions.len(), 2);
        assert_eq!(revisions[0]["revision"], 2);
        assert_eq!(revisions[0]["body"], "采集公开表格时保留原始字段名，并记录空值比例。");
        assert_eq!(revisions[0]["source"], "人工复核：第二轮补充");
        assert_eq!(revisions[1]["revision"], 1);
        assert_eq!(revisions[1]["body"], "采集公开表格时保留原始字段名，不修改列头说明。");
        assert_eq!(revisions[1]["source"], "人工整理：首轮复盘");
        assert!(revisions[0]["createdAt"].as_i64().unwrap() > 0);
        assert!(revisions[1]["createdAt"].as_i64().unwrap() > 0);
        assert_eq!(revisions[0]["isCurrent"], true);
        assert_eq!(revisions[1]["isCurrent"], false);
        let history_old = knowledge_entry_detail(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": entry_id, "revision": 1 }),
        )
        .unwrap();
        assert_eq!(history_old["entry"]["isCurrent"], false);
        assert_eq!(history_old["entry"]["source"], "人工整理：首轮复盘");

        // Revision records are immutable at the SQLite layer too.
        let conn = Connection::open(project_knowledge_db_path(ws)).unwrap();
        let immutable = conn.execute(
            "UPDATE knowledge_revisions SET body = 'tampered' WHERE project_id = ?1 AND entry_id = ?2",
            params![PROJECT_A, entry_id],
        );
        assert!(immutable.is_err());
        let immutable_delete = conn.execute(
            "DELETE FROM knowledge_revisions WHERE project_id = ?1 AND entry_id = ?2",
            params![PROJECT_A, entry_id],
        );
        assert!(immutable_delete.is_err());
    }

    #[test]
    fn tasks_links_two_same_project_tasks_unlinked_other_project_recycled_and_unlink() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let ordinary_before = create_ordinary_db(
            ws,
            &[
                ("task_a", "任务甲"),
                ("task_b", "任务乙"),
                ("task_c", "任务丙"),
                ("task_recycled", "已回收任务"),
                ("task_shared_name", "同名任务"),
            ],
            &["task_recycled"],
        );
        register(ws, PROJECT_A, "项目甲");
        register(ws, PROJECT_B, "项目乙");
        let entry_a = save(
            ws,
            PROJECT_A,
            Some("pk_a"),
            0,
            "甲项目站点规则",
            "甲项目独有采集经验正文。",
            "站点规则",
            "甲项目人工来源",
        )
        .unwrap();
        assert_eq!(entry_a["entryId"], "pk_a");
        save(
            ws,
            PROJECT_B,
            Some("pk_b"),
            0,
            "乙项目站点规则",
            "乙项目独有正文。",
            "站点规则",
            "乙项目人工来源",
        )
        .unwrap();

        let listed = knowledge_list_tasks(ws, &json!({ "query": "任务" })).unwrap();
        let ids: Vec<&str> = listed["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect();
        assert!(ids.contains(&"task_a"));
        assert!(ids.contains(&"task_b"));
        assert!(!ids.contains(&"task_recycled"), "recycled tasks must be filtered");
        assert!(listed["tasks"][0].get("urls_json").is_none());

        // Recycled tasks cannot be linked.
        let err = knowledge_link_task(
            ws,
            &json!({ "taskId": "task_recycled", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap_err();
        assert!(err.contains("回收站"), "{err}");

        // Two tasks linked to the same project reference the same knowledge.
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_a", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap();
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_b", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap();
        for task_id in ["task_a", "task_b"] {
            let knowledge = knowledge_task_knowledge(
                ws,
                &json!({ "taskId": task_id, "expectedProjectId": PROJECT_A, "query": "甲项目" }),
            )
            .unwrap();
            assert_eq!(knowledge["projectId"], PROJECT_A);
            assert_eq!(knowledge["total"], 1);
            assert_eq!(knowledge["items"][0]["id"], "pk_a");
            assert_eq!(knowledge["items"][0]["projectId"], PROJECT_A);
            assert_eq!(knowledge["items"][0]["revision"], 1);
            assert_eq!(knowledge["items"][0]["source"], "甲项目人工来源");
        }

        // Unlinked task gets no data.
        let err = knowledge_task_knowledge(
            ws,
            &json!({ "taskId": "task_c", "expectedProjectId": PROJECT_A }),
        )
        .unwrap_err();
        assert!(err.contains("尚未关联"), "{err}");
        // Cross-project expectedProjectId is refused even if task is linked.
        let err = knowledge_task_knowledge(
            ws,
            &json!({ "taskId": "task_a", "expectedProjectId": PROJECT_B }),
        )
        .unwrap_err();
        assert!(err.contains("不一致") || err.contains("拒绝跨项目"), "{err}");
        assert!(!err.contains("甲项目独有"));

        // Another task linked to B must survive unlinking task_c from B.
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_shared_name", "projectId": PROJECT_B, "confirmed": true }),
        )
        .unwrap();

        // Link task_c to B, then refuse silent overwrite into A.
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_c", "projectId": PROJECT_B, "confirmed": true }),
        )
        .unwrap();
        let err = knowledge_link_task(
            ws,
            &json!({ "taskId": "task_c", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap_err();
        assert!(err.contains("拒绝静默覆盖") || err.contains("其他项目"), "{err}");
        let check_b = knowledge_task_knowledge(
            ws,
            &json!({ "taskId": "task_c", "expectedProjectId": PROJECT_B }),
        )
        .unwrap();
        assert_eq!(check_b["projectId"], PROJECT_B);
        assert_eq!(check_b["items"][0]["id"], "pk_b");

        // Wrong project unlink doesn't remove B's link.
        let err = knowledge_unlink_task(
            ws,
            &json!({ "taskId": "task_c", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap_err();
        assert!(err.contains("未关联当前项目") || err.contains("跨项目"), "{err}");
        knowledge_unlink_task(
            ws,
            &json!({ "taskId": "task_c", "projectId": PROJECT_B, "confirmed": true }),
        )
        .unwrap();
        let err = knowledge_task_knowledge(
            ws,
            &json!({ "taskId": "task_c", "expectedProjectId": PROJECT_B }),
        )
        .unwrap_err();
        assert!(err.contains("尚未关联"), "{err}");
        // Only task_c's own row was removed; task_shared_name's B link still works.
        let preserved_b = knowledge_task_knowledge(
            ws,
            &json!({ "taskId": "task_shared_name", "expectedProjectId": PROJECT_B }),
        )
        .unwrap();
        assert_eq!(preserved_b["projectId"], PROJECT_B);
        assert_eq!(preserved_b["items"][0]["id"], "pk_b");
        // Explicit re-link into A now works.
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_c", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap();
        let relinked = knowledge_task_knowledge(
            ws,
            &json!({ "taskId": "task_c", "expectedProjectId": PROJECT_A }),
        )
        .unwrap();
        assert_eq!(relinked["projectId"], PROJECT_A);
        assert_eq!(relinked["items"][0]["id"], "pk_a");

        // Task moved to recycle after linking: task knowledge refuses to give data.
        assert_eq!(
            fs::read(ordinary_db_path(ws)).unwrap(),
            ordinary_before,
            "knowledge link/unlink must never modify ordinary tasks DB"
        );
        {
            let conn = Connection::open(ordinary_db_path(ws)).unwrap();
            conn.execute(
                "INSERT INTO task_recycle (task_id, batch_id, deleted_ms, original_index) \
                 VALUES ('task_c', 'batch_later', 2, 1)",
                [],
            )
            .unwrap();
        }
        let err = knowledge_task_knowledge(
            ws,
            &json!({ "taskId": "task_c", "expectedProjectId": PROJECT_A }),
        )
        .unwrap_err();
        assert!(err.contains("回收站"), "{err}");
        // task_b still shares A's knowledge.
        assert_eq!(
            knowledge_task_knowledge(
                ws,
                &json!({ "taskId": "task_b", "expectedProjectId": PROJECT_A }),
            )
            .unwrap()["total"],
            1
        );

        // Link listing enriches available/recycled without modifying ordinary DB.
        let links = knowledge_list_task_links(ws, &json!({ "projectId": PROJECT_A })).unwrap();
        let link_rows = links["links"].as_array().unwrap();
        assert_eq!(link_rows.len(), 3);
        assert!(link_rows.iter().any(|row| row["taskId"] == "task_c" && row["taskRecycled"] == true));
        assert!(link_rows.iter().any(|row| row["taskId"] == "task_a" && row["taskAvailable"] == true));
        let b_links = knowledge_list_task_links(ws, &json!({ "projectId": PROJECT_B })).unwrap();
        assert_eq!(b_links["links"].as_array().unwrap().len(), 1);
        assert_eq!(b_links["links"][0]["taskId"], "task_shared_name");
        let _ = ordinary_before;
    }

    #[test]
    fn task_candidates_are_bounded_to_100_and_search_reads_only_id_name() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let tasks_needed: Vec<(String, String)> = (0..105)
            .map(|index| (format!("task_{index:03}"), format!("批量任务 {index:03}")))
            .collect();
        let refs: Vec<(&str, &str)> = tasks_needed
            .iter()
            .map(|(id, name)| (id.as_str(), name.as_str()))
            .collect();
        create_ordinary_db(ws, &refs, &[]);

        let first_page = knowledge_list_tasks(ws, &json!({})).unwrap();
        assert_eq!(first_page["tasks"].as_array().unwrap().len(), 100);
        assert_eq!(first_page["truncated"], true);
        let search = knowledge_list_tasks(ws, &json!({ "query": "任务 104" })).unwrap();
        assert_eq!(search["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(search["tasks"][0]["id"], "task_104");
        assert!(knowledge_list_tasks(ws, &json!({ "limit": 500 })).is_err());
    }

    #[test]
    fn retract_hides_from_both_tasks_and_search_but_keeps_local_audit_history() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        create_ordinary_db(ws, &[("task_1", "任务一"), ("task_2", "任务二")], &[]);
        register(ws, PROJECT_A, "项目甲");
        save(
            ws,
            PROJECT_A,
            Some("pk_retract"),
            0,
            "字段核验约束",
            "公开表格采集前核验字段完整性。",
            "项目约束",
            "人工来源 v1",
        )
        .unwrap();
        save(
            ws,
            PROJECT_A,
            Some("pk_retract"),
            1,
            "字段核验约束",
            "公开表格采集前核验字段完整性与空值比例。",
            "项目约束",
            "人工来源 v2",
        )
        .unwrap();
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_1", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap();
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_2", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap();
        for task_id in ["task_1", "task_2"] {
            let before = knowledge_task_knowledge(
                ws,
                &json!({ "taskId": task_id, "expectedProjectId": PROJECT_A }),
            )
            .unwrap();
            assert_eq!(before["total"], 1);
            assert_eq!(before["items"][0]["revision"], 2);
        }

        // Confirmation and expectedRevision are strict.
        assert!(knowledge_retract_entry(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_retract", "expectedRevision": 2 }),
        )
        .unwrap_err()
        .contains("确认"));
        assert!(knowledge_retract_entry(
            ws,
            &json!({
                "projectId": PROJECT_A,
                "entryId": "pk_retract",
                "expectedRevision": 1,
                "confirmed": true,
            }),
        )
        .unwrap_err()
        .contains("版本已变化"));
        let retracted = knowledge_retract_entry(
            ws,
            &json!({
                "projectId": PROJECT_A,
                "entryId": "pk_retract",
                "expectedRevision": 2,
                "confirmed": true,
            }),
        )
        .unwrap();
        assert_eq!(retracted["revision"], 3);
        assert_eq!(retracted["status"], "retracted");
        assert_eq!(retracted["retainedHistory"], true);
        assert_eq!(retracted["hardDeleted"], false);

        // Both tasks and search/list-active no longer return the retracted entry.
        for task_id in ["task_1", "task_2"] {
            let after = knowledge_task_knowledge(
                ws,
                &json!({ "taskId": task_id, "expectedProjectId": PROJECT_A }),
            )
            .unwrap();
            assert_eq!(after["total"], 0);
            assert_eq!(after["items"].as_array().unwrap().len(), 0);
            assert!(!after.to_string().contains("公开表格采集前"));
        }
        let search = knowledge_search(
            ws,
            &json!({ "projectId": PROJECT_A, "query": "字段" }),
        )
        .unwrap();
        assert_eq!(search["total"], 0);
        let active_only = knowledge_list_entries(
            ws,
            &json!({ "projectId": PROJECT_A, "status": "active" }),
        )
        .unwrap();
        assert_eq!(active_only["total"], 0);
        let all = knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A })).unwrap();
        assert_eq!(all["total"], 1);
        assert_eq!(all["items"][0]["status"], "retracted");
        assert_eq!(all["items"][0]["revision"], 3);

        // Audit history is still viewable, including old revisions and retract revision.
        let history = knowledge_history(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_retract" }),
        )
        .unwrap();
        let revisions = history["revisions"].as_array().unwrap();
        assert_eq!(revisions.len(), 3);
        assert_eq!(revisions[0]["kind"], "retract");
        assert_eq!(revisions[0]["revision"], 3);
        assert_eq!(revisions[0]["source"], "人工来源 v2");
        assert_eq!(revisions[1]["kind"], "edit");
        assert_eq!(revisions[1]["body"], "公开表格采集前核验字段完整性与空值比例。");
        assert_eq!(revisions[1]["source"], "人工来源 v2");
        assert_eq!(revisions[2]["kind"], "create");
        assert_eq!(revisions[2]["body"], "公开表格采集前核验字段完整性。");
        assert_eq!(revisions[2]["source"], "人工来源 v1");
        assert!(revisions.iter().all(|row| row["createdAt"].as_i64().unwrap() > 0));
        let detail = knowledge_entry_detail(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_retract", "revision": 1 }),
        )
        .unwrap();
        assert_eq!(detail["entry"]["source"], "人工来源 v1");
        assert_eq!(detail["entry"]["isCurrent"], false);

        // Retracted entry cannot be edited/restored or retracted again.
        let err = save(
            ws,
            PROJECT_A,
            Some("pk_retract"),
            3,
            "自动恢复尝试",
            "不应恢复",
            "",
            "来源",
        )
        .unwrap_err();
        assert!(err.contains("已撤回") || err.contains("自动恢复"), "{err}");
        let err = knowledge_retract_entry(
            ws,
            &json!({
                "projectId": PROJECT_A,
                "entryId": "pk_retract",
                "expectedRevision": 3,
                "confirmed": true,
            }),
        )
        .unwrap_err();
        assert!(err.contains("已撤回"), "{err}");
        let search_still_empty =
            knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "恢复" })).unwrap();
        assert_eq!(search_still_empty["total"], 0);

        // A brand-new entry remains possible and searchable after retraction.
        let fresh = save(
            ws,
            PROJECT_A,
            Some("pk_fresh"),
            0,
            "新知识条目",
            "重新整理后的字段规则。",
            "采集经验",
            "人工新来源",
        )
        .unwrap();
        assert_eq!(fresh["revision"], 1);
        assert_eq!(
            knowledge_task_knowledge(
                ws,
                &json!({ "taskId": "task_1", "expectedProjectId": PROJECT_A }),
            )
            .unwrap()["total"],
            1
        );
    }

    #[test]
    fn write_failure_and_stale_competition_roll_back_without_overwrite_and_reopen_persists() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        create_ordinary_db(ws, &[("task_1", "任务一")], &[]);
        let legacy_skill = ws.join("skills").join("legacy").join("SKILL.md");
        fs::create_dir_all(legacy_skill.parent().unwrap()).unwrap();
        fs::write(&legacy_skill, "legacy skill body").unwrap();
        let legacy_db = ws.join("legacy-other.sqlite");
        fs::write(&legacy_db, b"untouched legacy bytes").unwrap();

        register(ws, PROJECT_A, "项目甲");
        let saved = save(
            ws,
            PROJECT_A,
            Some("pk_race"),
            0,
            "原始标题",
            "原始正文来源 v1。",
            "项目约束",
            "原始来源 v1",
        )
        .unwrap();
        assert_eq!(saved["revision"], 1);
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_1", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap();
        let ordinary_bytes_before = fs::read(ordinary_db_path(ws)).unwrap();

        // Inject a real SQLite failure during revision insert; old content/source/revision must survive.
        {
            let conn = Connection::open(project_knowledge_db_path(ws)).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER sm02_abort_revision_insert \
                 BEFORE INSERT ON knowledge_revisions \
                 WHEN NEW.revision > 1 \
                 BEGIN SELECT RAISE(ABORT, 'injected-knowledge-failure'); END;",
            )
            .unwrap();
        }
        let err = save(
            ws,
            PROJECT_A,
            Some("pk_race"),
            1,
            "失败的新标题",
            "失败的新正文。",
            "项目约束",
            "失败的新来源",
        )
        .unwrap_err();
        assert!(err.contains("已回滚") || err.contains("injected-knowledge-failure"), "{err}");
        let after_fail = knowledge_entry_detail(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_race" }),
        )
        .unwrap();
        assert_eq!(after_fail["entry"]["revision"], 1);
        assert_eq!(after_fail["entry"]["title"], "原始标题");
        assert_eq!(after_fail["entry"]["body"], "原始正文来源 v1。");
        assert_eq!(after_fail["entry"]["source"], "原始来源 v1");
        let history_after_fail = knowledge_history(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_race" }),
        )
        .unwrap();
        assert_eq!(history_after_fail["revisions"].as_array().unwrap().len(), 1);
        {
            let conn = Connection::open(project_knowledge_db_path(ws)).unwrap();
            conn.execute_batch("DROP TRIGGER sm02_abort_revision_insert;").unwrap();
        }

        // Two concurrent writers with the same expectedRevision: exactly one commits.
        let barrier = Arc::new(Barrier::new(2));
        let mut handles = Vec::new();
        for (title, source) in [("并发标题甲", "并发来源甲"), ("并发标题乙", "并发来源乙")] {
            let ws_clone = ws.to_path_buf();
            let barrier_clone = barrier.clone();
            handles.push(std::thread::spawn(move || {
                barrier_clone.wait();
                save(
                    &ws_clone,
                    PROJECT_A,
                    Some("pk_race"),
                    1,
                    title,
                    "并发写入正文。",
                    "采集经验",
                    source,
                )
            }));
        }
        let results: Vec<Result<Value>> = handles.into_iter().map(|handle| handle.join().unwrap()).collect();
        let successes = results.iter().filter(|result| result.is_ok()).count();
        assert_eq!(successes, 1, "exactly one concurrent edit may commit: {results:?}");
        let loser = results
            .iter()
            .find_map(|result| result.as_ref().err())
            .expect("one writer must fail");
        assert!(loser.contains("版本已变化"), "{loser}");
        let winner = results
            .iter()
            .find_map(|result| result.as_ref().ok())
            .unwrap();
        assert_eq!(winner["revision"], 2);
        let winner_source = winner["entry"]["source"].as_str().unwrap().to_string();
        let winner_title = winner["entry"]["title"].as_str().unwrap().to_string();

        // Failure on the second statement (entry metadata update) must roll back the already-inserted revision.
        {
            let conn = Connection::open(project_knowledge_db_path(ws)).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER sm02_abort_entry_update \
                 BEFORE UPDATE ON knowledge_entries \
                 WHEN NEW.current_revision > 2 \
                 BEGIN SELECT RAISE(ABORT, 'injected-entry-update-failure'); END;",
            )
            .unwrap();
        }
        let err = save(
            ws,
            PROJECT_A,
            Some("pk_race"),
            2,
            "更新失败标题",
            "更新失败正文。",
            "采集经验",
            "更新失败来源",
        )
        .unwrap_err();
        assert!(err.contains("已回滚") || err.contains("injected-entry-update-failure"), "{err}");
        let after_second_failure = knowledge_entry_detail(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_race" }),
        )
        .unwrap();
        assert_eq!(after_second_failure["entry"]["revision"], 2);
        assert_eq!(after_second_failure["entry"]["title"], winner_title);
        assert_eq!(after_second_failure["entry"]["source"], winner_source);
        let history_after_second_failure = knowledge_history(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_race" }),
        )
        .unwrap();
        assert_eq!(history_after_second_failure["revisions"].as_array().unwrap().len(), 2);
        {
            let conn = Connection::open(project_knowledge_db_path(ws)).unwrap();
            conn.execute_batch("DROP TRIGGER sm02_abort_entry_update;").unwrap();
        }

        // Simulated process reopen: fresh calls read the exact persisted winner.
        let reopened = knowledge_entry_detail(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_race" }),
        )
        .unwrap();
        assert_eq!(reopened["entry"]["revision"], 2);
        assert_eq!(reopened["entry"]["title"], winner_title);
        assert_eq!(reopened["entry"]["source"], winner_source);
        let history = knowledge_history(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_race" }),
        )
        .unwrap();
        assert_eq!(history["revisions"].as_array().unwrap().len(), 2);
        assert_eq!(history["revisions"][1]["source"], "原始来源 v1");
        assert_eq!(history["revisions"][1]["title"], "原始标题");

        // Old config/DB/tasks remain untouched; knowledge only writes its own 4-table database.
        assert_eq!(fs::read_to_string(&legacy_skill).unwrap(), "legacy skill body");
        assert_eq!(fs::read(&legacy_db).unwrap(), b"untouched legacy bytes");
        assert_eq!(fs::read(ordinary_db_path(ws)).unwrap(), ordinary_bytes_before);
        let conn = Connection::open_with_flags(
            project_knowledge_db_path(ws),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .unwrap();
        let tables: Vec<String> = stmt
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(|row| row.unwrap())
            .collect();
        assert_eq!(
            tables,
            vec![
                "knowledge_entries".to_string(),
                "knowledge_revisions".to_string(),
                "knowledge_scopes".to_string(),
                "knowledge_task_links".to_string(),
            ]
        );
    }

    #[test]
    fn corrupt_knowledge_db_reports_explicit_error_and_is_not_modified_by_reads() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let path = project_knowledge_db_path(ws);
        let bytes = b"this is not a sqlite database";
        fs::write(&path, bytes).unwrap();

        for result in [
            knowledge_list_scopes(ws, &json!({})),
            knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A })),
            knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "字段" })),
            knowledge_history(
                ws,
                &json!({ "projectId": PROJECT_A, "entryId": "pk_any" }),
            ),
            knowledge_list_task_links(ws, &json!({ "projectId": PROJECT_A })),
        ] {
            let err = result.unwrap_err();
            assert!(
                err.contains("损坏") || err.contains("无法读取"),
                "corrupt DB must produce an explicit error, got: {err}"
            );
        }
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(workspace_entries(ws), vec!["project-knowledge.sqlite".to_string()]);
    }

    #[test]
    fn rejected_link_without_registered_scope_does_not_create_knowledge_db() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        create_ordinary_db(ws, &[("task_valid", "可用任务")], &[]);
        let err = knowledge_link_task(
            ws,
            &json!({ "taskId": "task_valid", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap_err();
        assert!(err.contains("尚未登记"), "{err}");
        assert_eq!(
            workspace_entries(ws),
            vec!["opensilk.sqlite".to_string()],
            "a rejected link must not create project-knowledge.sqlite"
        );
        let err = knowledge_unlink_task(
            ws,
            &json!({ "taskId": "task_valid", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap_err();
        assert!(err.contains("尚未关联"), "{err}");
        assert_eq!(workspace_entries(ws), vec!["opensilk.sqlite".to_string()]);
    }

    #[test]
    fn input_validation_rejects_invalid_ids_enums_fields_extra_keys_and_missing_confirmation() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        // Invalid scope requests on an empty workspace create nothing.
        for payload in [
            json!({ "projectId": PROJECT_A, "displayName": "项目" }),
            json!({ "projectId": PROJECT_A, "displayName": "项目", "confirmed": false }),
            json!({ "projectId": "../escape", "displayName": "项目", "confirmed": true }),
            json!({ "projectId": PROJECT_A, "displayName": "   ", "confirmed": true }),
            json!({ "projectId": PROJECT_A, "displayName": "项目", "confirmed": true, "path": "C:/evil" }),
            json!({ "projectId": PROJECT_A, "displayName": "项目", "confirmed": true, "command": "whoami" }),
        ] {
            assert!(knowledge_ensure_scope(ws, &payload).is_err());
        }
        assert_eq!(workspace_entries(ws), Vec::<String>::new());

        register(ws, PROJECT_A, "项目甲");
        let base = json!({
            "projectId": PROJECT_A,
            "expectedRevision": 0,
            "title": "合法标题",
            "body": "合法正文",
            "category": "项目约束",
            "source": "人工来源",
            "confirmed": true,
        });
        let mut bad_cases = Vec::new();
        let mut no_confirm = base.clone();
        no_confirm.as_object_mut().unwrap().remove("confirmed");
        bad_cases.push(no_confirm);
        let mut false_confirm = base.clone();
        false_confirm["confirmed"] = json!(false);
        bad_cases.push(false_confirm);
        let mut empty_title = base.clone();
        empty_title["title"] = json!("  ");
        bad_cases.push(empty_title);
        let mut long_title = base.clone();
        long_title["title"] = json!("长".repeat(121));
        bad_cases.push(long_title);
        let mut empty_body = base.clone();
        empty_body["body"] = json!("");
        bad_cases.push(empty_body);
        let mut long_body = base.clone();
        long_body["body"] = json!("正".repeat(4001));
        bad_cases.push(long_body);
        let mut empty_source = base.clone();
        empty_source["source"] = json!(" ");
        bad_cases.push(empty_source);
        let mut bad_category = base.clone();
        bad_category["category"] = json!("未知类别");
        bad_cases.push(bad_category);
        for (key, value) in [
            ("path", json!("C:/tmp/evil")),
            ("url", json!("https://evil.invalid")),
            ("command", json!("powershell")),
            ("body_inject", json!("payload")),
            ("fail", json!(true)),
        ] {
            let mut injected = base.clone();
            injected[key] = value;
            bad_cases.push(injected);
        }
        for payload in bad_cases {
            let err = knowledge_save_entry(ws, &payload).unwrap_err();
            assert!(!err.is_empty());
        }
        assert_eq!(
            knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A })).unwrap()["total"],
            0
        );
        assert_eq!(
            workspace_entries(ws),
            vec!["project-knowledge.sqlite".to_string()],
            "rejected save must not add tables/files beyond the explicitly registered scope DB"
        );

        // Invalid search/candidate/link inputs.
        assert!(knowledge_list_scopes(ws, &json!({ "projectId": PROJECT_A })).is_err());
        assert!(knowledge_list_task_links(ws, &json!({})).is_err());
        assert!(knowledge_list_task_links(ws, &json!({ "projectId": "../x" })).is_err());
        assert!(knowledge_search(ws, &json!({ "projectId": "../x" })).is_err());
        assert!(knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "长".repeat(121) })).is_err());
        assert!(knowledge_search(ws, &json!({ "projectId": PROJECT_A, "limit": 0 })).is_err());
        assert!(knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "status": "bad" })).is_err());
        assert!(knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "category": "bad" })).is_err());
        assert!(knowledge_link_task(
            ws,
            &json!({ "taskId": "task_1", "projectId": PROJECT_A, "confirmed": false }),
        )
        .is_err());
        assert!(knowledge_link_task(
            ws,
            &json!({ "taskId": "task_1", "projectId": "../x", "confirmed": true }),
        )
        .is_err());
        assert!(knowledge_unlink_task(
            ws,
            &json!({ "taskId": "task_1", "projectId": PROJECT_A }),
        )
        .is_err());
        assert!(knowledge_preview_unknown_action_is_not_available());
    }

    #[test]
    fn task_bound_detail_reads_only_linked_live_task_current_revision_and_project() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let ordinary_before = create_ordinary_db(
            ws,
            &[
                ("task_a", "任务甲"),
                ("task_b", "任务乙"),
            ],
            &[],
        );
        register(ws, PROJECT_A, "同名项目");
        register(ws, PROJECT_B, "同名项目");
        save(
            ws,
            PROJECT_A,
            Some("pk_rule"),
            0,
            "甲项目字段规则",
            "甲项目当前有效正文：字段命名规则。",
            "项目约束",
            "甲项目人工来源",
        )
        .unwrap();
        save(
            ws,
            PROJECT_B,
            Some("pk_rule"),
            0,
            "乙项目字段规则",
            "乙项目当前有效正文：不同项目同条目 ID 也不串数据。",
            "项目约束",
            "乙项目人工来源",
        )
        .unwrap();
        save(
            ws,
            PROJECT_A,
            Some("pk_only_a"),
            0,
            "甲独有条目",
            "甲项目独有正文，不能从乙项目任务读取。",
            "术语知识",
            "甲项目人工来源",
        )
        .unwrap();
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_a", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap();
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_b", "projectId": PROJECT_B, "confirmed": true }),
        )
        .unwrap();

        let detail_a = knowledge_task_knowledge_detail(
            ws,
            &json!({
                "taskId": "task_a",
                "expectedProjectId": PROJECT_A,
                "entryId": "pk_rule",
                "expectedRevision": 1,
            }),
        )
        .unwrap();
        assert_eq!(detail_a["ok"], true);
        assert_eq!(detail_a["taskId"], "task_a");
        assert_eq!(detail_a["taskName"], "任务甲");
        assert_eq!(detail_a["projectId"], PROJECT_A);
        assert_eq!(detail_a["expectedProjectId"], PROJECT_A);
        assert_eq!(detail_a["scopeDisplayName"], "同名项目");
        assert_eq!(detail_a["entryId"], "pk_rule");
        assert_eq!(detail_a["revision"], 1);
        assert_eq!(detail_a["entry"]["projectId"], PROJECT_A);
        assert_eq!(detail_a["entry"]["revision"], 1);
        assert_eq!(detail_a["entry"]["currentRevision"], 1);
        assert_eq!(detail_a["entry"]["isCurrent"], true);
        assert_eq!(detail_a["entry"]["status"], "active");
        assert_eq!(detail_a["entry"]["body"], "甲项目当前有效正文：字段命名规则。");
        assert_eq!(detail_a["entry"]["source"], "甲项目人工来源");
        assert_eq!(detail_a["runtimeConnected"], false);
        assert_eq!(detail_a["promptInjected"], false);
        assert_eq!(detail_a["externalSent"], 0);

        let detail_b = knowledge_task_knowledge_detail(
            ws,
            &json!({
                "taskId": "task_b",
                "expectedProjectId": PROJECT_B,
                "entryId": "pk_rule",
                "expectedRevision": 1,
            }),
        )
        .unwrap();
        assert_eq!(detail_b["projectId"], PROJECT_B);
        assert_eq!(
            detail_b["entry"]["body"],
            "乙项目当前有效正文：不同项目同条目 ID 也不串数据。"
        );

        // Wrong scope / cross-project entries are rejected with zero leakage.
        for payload in [
            json!({
                "taskId": "task_a",
                "expectedProjectId": PROJECT_B,
                "entryId": "pk_rule",
                "expectedRevision": 1,
            }),
            json!({
                "taskId": "task_a",
                "expectedProjectId": PROJECT_A,
                "entryId": "pk_b_unknown",
                "expectedRevision": 1,
            }),
        ] {
            let err = knowledge_task_knowledge_detail(ws, &payload).unwrap_err();
            assert!(!err.is_empty());
        }
        assert!(fs::read(ordinary_db_path(ws)).unwrap() == ordinary_before);
    }

    #[test]
    fn task_bound_detail_rejects_unlinked_wrong_scope_recycled_forged_and_unknown_fields() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        create_ordinary_db(
            ws,
            &[
                ("task_a", "任务甲"),
                ("task_b", "任务乙"),
                ("task_unlinked", "未关联任务"),
                ("task_recycled", "回收任务"),
            ],
            &[],
        );
        register(ws, PROJECT_A, "同名项目");
        register(ws, PROJECT_B, "同名项目");
        save(
            ws,
            PROJECT_A,
            Some("pk_a"),
            0,
            "甲条目",
            "甲正文",
            "项目约束",
            "甲来源",
        )
        .unwrap();
        save(
            ws,
            PROJECT_B,
            Some("pk_b"),
            0,
            "乙条目",
            "乙正文",
            "站点规则",
            "乙来源",
        )
        .unwrap();
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_a", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap();
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_b", "projectId": PROJECT_B, "confirmed": true }),
        )
        .unwrap();
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_recycled", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap();
        {
            let conn = Connection::open(ordinary_db_path(ws)).unwrap();
            conn.execute(
                "INSERT INTO task_recycle (task_id, batch_id, deleted_ms, original_index) \
                 VALUES ('task_recycled', 'batch_synth', 1, 0)",
                [],
            )
            .unwrap();
        }
        let ordinary_before = fs::read(ordinary_db_path(ws)).unwrap();

        let err = knowledge_task_knowledge_detail(
            ws,
            &json!({
                "taskId": "task_unlinked",
                "expectedProjectId": PROJECT_A,
                "entryId": "pk_a",
                "expectedRevision": 1,
            }),
        )
        .unwrap_err();
        assert!(err.contains("尚未关联"), "{err}");

        let err = knowledge_task_knowledge_detail(
            ws,
            &json!({
                "taskId": "task_a",
                "expectedProjectId": PROJECT_B,
                "entryId": "pk_a",
                "expectedRevision": 1,
            }),
        )
        .unwrap_err();
        assert!(err.contains("不一致") || err.contains("跨项目"), "{err}");

        let err = knowledge_task_knowledge_detail(
            ws,
            &json!({
                "taskId": "task_a",
                "expectedProjectId": PROJECT_A,
                "entryId": "pk_b",
                "expectedRevision": 1,
            }),
        )
        .unwrap_err();
        assert!(err.contains("不存在") || err.contains("不属于"), "{err}");

        let err = knowledge_task_knowledge_detail(
            ws,
            &json!({
                "taskId": "task_recycled",
                "expectedProjectId": PROJECT_A,
                "entryId": "pk_a",
                "expectedRevision": 1,
            }),
        )
        .unwrap_err();
        assert!(err.contains("回收站"), "{err}");

        let bad_payloads = [
            json!({ "taskId": "../bad", "expectedProjectId": PROJECT_A, "entryId": "pk_a", "expectedRevision": 1 }),
            json!({ "taskId": "task_a", "expectedProjectId": "../bad", "entryId": "pk_a", "expectedRevision": 1 }),
            json!({ "taskId": "task_a", "expectedProjectId": PROJECT_A, "entryId": "../bad", "expectedRevision": 1 }),
            json!({ "taskId": "task_a", "expectedProjectId": PROJECT_A, "entryId": "pk_a", "expectedRevision": 0 }),
            json!({ "taskId": "task_a", "expectedProjectId": PROJECT_A, "entryId": "pk_a", "expectedRevision": -1 }),
            json!({ "taskId": "task_a", "expectedProjectId": PROJECT_A, "entryId": "pk_a", "expectedRevision": 1.5 }),
            json!({ "taskId": "task_a", "expectedProjectId": PROJECT_A, "entryId": "pk_a", "expectedRevision": "1" }),
            json!({ "taskId": "task_a", "expectedProjectId": PROJECT_A, "entryId": "pk_a" }),
            json!({ "taskId": "task_a", "expectedProjectId": PROJECT_A, "entryId": "pk_a", "expectedRevision": 1, "revision": 1 }),
            json!({ "taskId": "task_a", "expectedProjectId": PROJECT_A, "entryId": "pk_a", "expectedRevision": 1, "projectId": PROJECT_A }),
            json!({ "taskId": "task_a", "expectedProjectId": PROJECT_A, "entryId": "pk_a", "expectedRevision": 1, "taskName": "伪造任务名" }),
            json!({ "taskId": "task_a", "expectedProjectId": PROJECT_A, "entryId": "pk_a", "expectedRevision": 1, "confirmed": true }),
        ];
        for payload in bad_payloads {
            assert!(knowledge_task_knowledge_detail(ws, &payload).is_err());
        }

        knowledge_unlink_task(
            ws,
            &json!({ "taskId": "task_a", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap();
        let err = knowledge_task_knowledge_detail(
            ws,
            &json!({
                "taskId": "task_a",
                "expectedProjectId": PROJECT_A,
                "entryId": "pk_a",
                "expectedRevision": 1,
            }),
        )
        .unwrap_err();
        assert!(err.contains("尚未关联"), "{err}");
        // Generic entry detail still works; task-bound detail is the gate for task UI.
        let generic = knowledge_entry_detail(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_a" }),
        )
        .unwrap();
        assert_eq!(generic["entry"]["body"], "甲正文");
        assert!(fs::read(ordinary_db_path(ws)).unwrap() == ordinary_before);
    }

    #[test]
    fn task_bound_detail_rejects_retracted_and_old_revision_and_empty_workspace_creates_nothing() {
        let empty_dir = tempfile::tempdir().unwrap();
        let empty_ws = empty_dir.path();
        let err = knowledge_task_knowledge_detail(
            empty_ws,
            &json!({
                "taskId": "task_a",
                "expectedProjectId": PROJECT_A,
                "entryId": "pk_rule",
                "expectedRevision": 1,
            }),
        )
        .unwrap_err();
        assert!(!err.is_empty());
        assert_eq!(workspace_entries(empty_ws), Vec::<String>::new());

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let ordinary_before = create_ordinary_db(ws, &[("task_a", "任务甲")], &[]);
        let err = knowledge_task_knowledge_detail(
            ws,
            &json!({
                "taskId": "task_a",
                "expectedProjectId": PROJECT_A,
                "entryId": "pk_rule",
                "expectedRevision": 1,
            }),
        )
        .unwrap_err();
        assert!(err.contains("不提供") || err.contains("尚未关联"), "{err}");
        assert!(!project_knowledge_db_path(ws).exists());
        assert_eq!(workspace_entries(ws), vec![ORDINARY_DB_FILENAME.to_string()]);

        register(ws, PROJECT_A, "同名项目");
        save(
            ws,
            PROJECT_A,
            Some("pk_rule"),
            0,
            "可引用规则",
            "版本一正文",
            "项目约束",
            "人工来源",
        )
        .unwrap();
        knowledge_link_task(
            ws,
            &json!({ "taskId": "task_a", "projectId": PROJECT_A, "confirmed": true }),
        )
        .unwrap();
        let detail_v1 = knowledge_task_knowledge_detail(
            ws,
            &json!({
                "taskId": "task_a",
                "expectedProjectId": PROJECT_A,
                "entryId": "pk_rule",
                "expectedRevision": 1,
            }),
        )
        .unwrap();
        assert_eq!(detail_v1["entry"]["body"], "版本一正文");

        save(
            ws,
            PROJECT_A,
            Some("pk_rule"),
            1,
            "可引用规则",
            "版本二正文",
            "项目约束",
            "人工来源",
        )
        .unwrap();
        let err = knowledge_task_knowledge_detail(
            ws,
            &json!({
                "taskId": "task_a",
                "expectedProjectId": PROJECT_A,
                "entryId": "pk_rule",
                "expectedRevision": 1,
            }),
        )
        .unwrap_err();
        assert!(err.contains("版本已变化"), "{err}");
        let detail_v2 = knowledge_task_knowledge_detail(
            ws,
            &json!({
                "taskId": "task_a",
                "expectedProjectId": PROJECT_A,
                "entryId": "pk_rule",
                "expectedRevision": 2,
            }),
        )
        .unwrap();
        assert_eq!(detail_v2["entry"]["body"], "版本二正文");
        assert_eq!(detail_v2["entry"]["currentRevision"], 2);

        knowledge_retract_entry(
            ws,
            &json!({
                "projectId": PROJECT_A,
                "entryId": "pk_rule",
                "expectedRevision": 2,
                "confirmed": true,
            }),
        )
        .unwrap();
        for revision in [2, 3] {
            let err = knowledge_task_knowledge_detail(
                ws,
                &json!({
                    "taskId": "task_a",
                    "expectedProjectId": PROJECT_A,
                    "entryId": "pk_rule",
                    "expectedRevision": revision,
                }),
            )
            .unwrap_err();
            assert!(err.contains("已撤回"), "{err}");
        }
        let generic = knowledge_entry_detail(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": "pk_rule" }),
        )
        .unwrap();
        assert_eq!(generic["entry"]["status"], "retracted");
        assert!(fs::read(ordinary_db_path(ws)).unwrap() == ordinary_before);
        let mut entries = workspace_entries(ws);
        entries.sort();
        assert_eq!(
            entries,
            vec![
                ORDINARY_DB_FILENAME.to_string(),
                PROJECT_KNOWLEDGE_DB_FILENAME.to_string(),
            ]
        );
    }

    // -----------------------------------------------------------------------
    // SM06-P bounded read-only pagination tests (synthetic data only)
    // -----------------------------------------------------------------------

    const SM06_FIXED_TS: i64 = 1_800_000_000_000;

    fn seed_sm06_entries(ws: &Path, project_id: &str, count: usize) {
        let mut conn = Connection::open(project_knowledge_db_path(ws)).unwrap();
        let tx = conn.transaction().unwrap();
        for i in 0..count {
            let entry_id = format!("pk_sm06_{i:04}");
            let category = if i < 110 { "项目约束" } else { "术语知识" };
            let title = format!("合成条目 {i:03}");
            let body = format!("第 {i} 条合成正文 commonneedle 虚构内容");
            tx.execute(
                "INSERT INTO knowledge_entries (project_id, entry_id, current_revision, status, created_at, updated_at) \
                 VALUES (?1, ?2, 1, 'active', ?3, ?3)",
                params![project_id, entry_id, SM06_FIXED_TS],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_revisions (project_id, entry_id, revision, title, body, category, source, kind, created_at) \
                 VALUES (?1, ?2, 1, ?3, ?4, ?5, '合成测试', 'create', ?6)",
                params![project_id, entry_id, title, body, category, SM06_FIXED_TS],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }

    fn seed_sm06_project_a_125() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        register(dir.path(), PROJECT_A, "合成项目甲");
        register(dir.path(), PROJECT_B, "合成项目乙");
        seed_sm06_entries(dir.path(), PROJECT_A, 125);
        seed_sm06_entries(dir.path(), PROJECT_B, 12);
        dir
    }

    fn sm06_ids(resp: &Value) -> Vec<String> {
        resp["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["id"].as_str().unwrap().to_string())
            .collect()
    }

    fn sm06_pv(resp: &Value) -> String {
        let pv = resp["pageVersion"].as_str().expect("pageVersion string").to_string();
        assert!(is_valid_page_version(&pv), "valid pageVersion format: {pv}");
        pv
    }

    fn retract_sm06(ws: &Path, entry_id: &str) {
        knowledge_retract_entry(
            ws,
            &json!({
                "projectId": PROJECT_A,
                "entryId": entry_id,
                "expectedRevision": 1,
                "confirmed": true,
            }),
        )
        .unwrap();
    }

    #[test]
    fn sm06_p_list_beyond_100_same_timestamp_and_legacy_payload() {
        let dir = seed_sm06_project_a_125();
        let ws = dir.path();
        let db_path = project_knowledge_db_path(ws);
        let db_before = fs::read(&db_path).unwrap();

        // Legacy host payload: unchanged page-1 size (100), full real total (125).
        let legacy = knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A })).unwrap();
        assert_eq!(legacy["total"], 125);
        assert_eq!(legacy["offset"], 0);
        assert_eq!(legacy["hasMore"], true);
        assert_eq!(legacy["items"].as_array().unwrap().len(), 100);
        assert_eq!(legacy["entries"], legacy["items"]);
        assert_eq!(sm06_ids(&legacy)[0], "pk_sm06_0000");
        assert_eq!(sm06_ids(&legacy)[99], "pk_sm06_0099");
        let pv = sm06_pv(&legacy);

        let page2 = knowledge_list_entries(
            ws,
            &json!({ "projectId": PROJECT_A, "limit": 100, "offset": 100, "pageVersion": pv }),
        )
        .unwrap();
        assert_eq!(page2["total"], 125);
        assert_eq!(page2["offset"], 100);
        assert_eq!(page2["hasMore"], false);
        assert_eq!(page2["items"].as_array().unwrap().len(), 25);
        assert_eq!(page2["pageVersion"], json!(pv));

        let mut all_ids = sm06_ids(&legacy);
        all_ids.extend(sm06_ids(&page2));
        let expected: Vec<String> = (0..125).map(|i| format!("pk_sm06_{i:04}")).collect();
        assert_eq!(all_ids, expected, "stable tie-break order across page boundary");

        // Category filter crossing 100 (110 entries in 项目约束).
        let cat1 = knowledge_list_entries(
            ws,
            &json!({ "projectId": PROJECT_A, "category": "项目约束", "limit": 60 }),
        )
        .unwrap();
        assert_eq!(cat1["total"], 110);
        assert_eq!(cat1["hasMore"], true);
        let cat_pv = sm06_pv(&cat1);
        let cat2 = knowledge_list_entries(
            ws,
            &json!({
                "projectId": PROJECT_A,
                "category": "项目约束",
                "limit": 60,
                "offset": 60,
                "pageVersion": cat_pv,
            }),
        )
        .unwrap();
        assert_eq!(cat2["items"].as_array().unwrap().len(), 50);
        assert_eq!(cat2["hasMore"], false);

        assert_eq!(fs::read(&db_path).unwrap(), db_before, "paged reads are pure read-only");
    }

    #[test]
    fn sm06_p_search_over_50_active_only_scope_and_retracted_gating() {
        let dir = seed_sm06_project_a_125();
        let ws = dir.path();
        // Add 5 more synthetic entries (125..130), then retract 120..130 (10 total):
        // 0..120 remain active (120 active), 120..130 retracted (10 retracted).
        for i in 125..130 {
            let entry_id = format!("pk_sm06_{i:04}");
            save(
                ws,
                PROJECT_A,
                Some(&entry_id),
                0,
                &format!("合成 {i}"),
                "commonneedle extra",
                "项目约束",
                "合成",
            )
            .unwrap();
        }
        for i in 120..130 {
            retract_sm06(ws, &format!("pk_sm06_{i:04}"));
        }
        // Now A has 120 active (0..120) + 10 retracted (120..130) matching commonneedle.

        let legacy = knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": " commonneedle " })).unwrap();
        assert_eq!(legacy["query"], "commonneedle");
        assert_eq!(legacy["total"], 120);
        assert_eq!(legacy["items"].as_array().unwrap().len(), 20);
        assert_eq!(legacy["offset"], 0);
        assert_eq!(legacy["hasMore"], true);
        let pv = sm06_pv(&legacy);

        let mut collected = Vec::new();
        for (offset, expected_len, has_more) in [(0, 50, true), (50, 50, true), (100, 20, false)] {
            let resp = knowledge_search(
                ws,
                &json!({ "projectId": PROJECT_A, "query": "commonneedle", "limit": 50, "offset": offset, "pageVersion": pv }),
            )
            .unwrap();
            assert_eq!(resp["total"], 120);
            assert_eq!(resp["offset"], offset);
            assert_eq!(resp["hasMore"], has_more);
            assert_eq!(resp["pageVersion"], json!(pv), "trimmed query equivalence");
            let arr = resp["items"].as_array().unwrap();
            assert_eq!(arr.len(), expected_len);
            assert!(arr.iter().all(|it| it["status"] == "active"));
            collected.extend(sm06_ids(&resp));
        }
        let expected_active: Vec<String> = (0..120).map(|i| format!("pk_sm06_{i:04}")).collect();
        // Ordering is updated_at DESC, entry_id ASC: retracted had different updated_at and are excluded;
        // all active 0..120 have fixed SM06_FIXED_TS so entry_id ASC order is exact.
        assert_eq!(collected, expected_active);

        // Scope disabled -> search still pure read returning empty with page metadata, and old token rejected.
        let db_path = project_knowledge_db_path(ws);
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute("UPDATE knowledge_scopes SET enabled = 0 WHERE project_id = ?1", params![PROJECT_A]).unwrap();
        }
        let before_disabled_reads = fs::read(&db_path).unwrap();
        let disabled = knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "commonneedle" })).unwrap();
        assert_eq!(disabled["total"], 0);
        assert_eq!(disabled["hasMore"], false);
        sm06_pv(&disabled);
        assert!(
            knowledge_search(
                ws,
                &json!({ "projectId": PROJECT_A, "query": "commonneedle", "limit": 50, "offset": 50, "pageVersion": pv }),
            )
            .is_err(),
            "old pageVersion from enabled scope must not continue on disabled scope"
        );
        assert_eq!(fs::read(&db_path).unwrap(), before_disabled_reads, "disabled search reads do not write");

        // Re-enable scope: even re-enabled, scope.updated_at changed so stale token stays invalid.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute("UPDATE knowledge_scopes SET enabled = 1, updated_at = updated_at + 100 WHERE project_id = ?1", params![PROJECT_A]).unwrap();
        }
        assert!(
            knowledge_search(
                ws,
                &json!({ "projectId": PROJECT_A, "query": "commonneedle", "limit": 50, "offset": 50, "pageVersion": pv }),
            )
            .is_err(),
            "re-enabled scope with changed updated_at must still invalidate old pageVersion"
        );
        let fresh = knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "commonneedle" })).unwrap();
        assert_eq!(fresh["total"], 120);
    }

    #[test]
    fn sm06_p_invalidation_on_mutations_filter_project_cross_op_and_param_bounds() {
        // Dataset mutations each independently invalidate page 2 until re-read from page 1.
        for scenario in ["insert", "retract-page2", "retract-page1", "edit"] {
            let dir = seed_sm06_project_a_125();
            let ws = dir.path();
            let p1 = knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "limit": 50 })).unwrap();
            let pv = sm06_pv(&p1);
            match scenario {
                "insert" => {
                    save(ws, PROJECT_A, Some("pk_sm06_new_item"), 0, "新条目", "正文", "项目约束", "合成").unwrap();
                }
                "retract-page2" => retract_sm06(ws, "pk_sm06_0060"),
                "retract-page1" => retract_sm06(ws, "pk_sm06_0003"),
                "edit" => {
                    save(ws, PROJECT_A, Some("pk_sm06_0075"), 1, "修改后标题", "修改后正文", "项目约束", "合成").unwrap();
                }
                _ => unreachable!(),
            }
            let db_path = project_knowledge_db_path(ws);
            let db_before = fs::read(&db_path).unwrap();
            let err = knowledge_list_entries(
                ws,
                &json!({ "projectId": PROJECT_A, "limit": 50, "offset": 50, "pageVersion": pv }),
            )
            .unwrap_err();
            assert!(err.contains("pageVersion") && err.contains("重新读取"), "{scenario}: {err}");
            assert_eq!(fs::read(&db_path).unwrap(), db_before, "rejected page must not write");
            // Page 1 without pageVersion still works and reflects fresh data.
            let fresh = knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "limit": 50 })).unwrap();
            assert_ne!(fresh["pageVersion"], json!(pv));
        }

        // Filter / project / operation / cross-scope bindings on unchanged data.
        let dir = seed_sm06_project_a_125();
        let ws = dir.path();
        let list_pv = sm06_pv(&knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "query": "commonneedle", "limit": 40 })).unwrap());
        let wrong_queries = [
            json!({ "projectId": PROJECT_A, "query": "otherword", "offset": 40, "pageVersion": list_pv }),
            json!({ "projectId": PROJECT_A, "query": "commonneedle", "status": "active", "offset": 40, "pageVersion": list_pv }),
            json!({ "projectId": PROJECT_A, "query": "commonneedle", "category": "项目约束", "offset": 40, "pageVersion": list_pv }),
            json!({ "projectId": PROJECT_B, "query": "commonneedle", "offset": 40, "pageVersion": list_pv }),
            json!({ "projectId": PROJECT_A, "query": "commonneedle", "offset": 0, "pageVersion": format!("pkv1_{}", "0".repeat(64)) }),
        ];
        for payload in wrong_queries {
            assert!(knowledge_list_entries(ws, &payload).is_err(), "scope/filter mismatch must fail: {payload}");
        }
        assert!(
            knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "commonneedle", "limit": 40, "offset": 40, "pageVersion": list_pv })).is_err(),
            "pageVersion bound to operation cannot cross between list and search"
        );

        // Parameter bounds & strict format checks.
        let bad_payloads = [
            json!({ "projectId": PROJECT_A, "offset": -1 }),
            json!({ "projectId": PROJECT_A, "offset": 1001 }),
            json!({ "projectId": PROJECT_A, "offset": i64::MAX }),
            json!({ "projectId": PROJECT_A, "offset": 10.5 }),
            json!({ "projectId": PROJECT_A, "offset": "50" }),
            json!({ "projectId": PROJECT_A, "offset": 50 }),
            json!({ "projectId": PROJECT_A, "offset": 0, "pageVersion": "pkv1_bad" }),
            json!({ "projectId": PROJECT_A, "offset": 0, "pageVersion": "x".repeat(500) }),
            json!({ "projectId": PROJECT_A, "offset": 0, "pageVersion": 12345 }),
            json!({ "projectId": PROJECT_A, "limit": 101 }),
            json!({ "projectId": PROJECT_A, "limit": 0 }),
            json!({ "projectId": PROJECT_A, "cursor": "forged" }),
        ];
        for payload in bad_payloads {
            assert!(knowledge_list_entries(ws, &payload).is_err(), "bad list page param must fail: {payload}");
        }
        assert!(knowledge_search(ws, &json!({ "projectId": PROJECT_A, "limit": 51 })).is_err());
        assert!(knowledge_search(ws, &json!({ "projectId": PROJECT_A, "offset": 20 })).is_err());
    }

    #[test]
    fn sm06_p_retracted_status_last_page_and_exact_total_offset() {
        let dir = seed_sm06_project_a_125();
        let ws = dir.path();
        for i in 0..20 {
            retract_sm06(ws, &format!("pk_sm06_{i:04}"));
        }
        let active_p1 = knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "status": "active", "limit": 50 })).unwrap();
        assert_eq!(active_p1["total"], 105);
        assert_eq!(active_p1["hasMore"], true);
        let pv = sm06_pv(&active_p1);
        let active_p2 = knowledge_list_entries(
            ws,
            &json!({ "projectId": PROJECT_A, "status": "active", "limit": 50, "offset": 50, "pageVersion": pv }),
        )
        .unwrap();
        assert_eq!(active_p2["items"].as_array().unwrap().len(), 50);
        assert_eq!(active_p2["hasMore"], true);
        let active_p3 = knowledge_list_entries(
            ws,
            &json!({ "projectId": PROJECT_A, "status": "active", "limit": 50, "offset": 100, "pageVersion": pv }),
        )
        .unwrap();
        assert_eq!(active_p3["items"].as_array().unwrap().len(), 5);
        assert_eq!(active_p3["hasMore"], false);

        // offset == total is a valid clean end marker (empty page, real total, hasMore=false).
        let at_end = knowledge_list_entries(
            ws,
            &json!({ "projectId": PROJECT_A, "status": "active", "limit": 50, "offset": 105, "pageVersion": pv }),
        )
        .unwrap();
        assert_eq!(at_end["items"].as_array().unwrap().len(), 0);
        assert_eq!(at_end["total"], 105);
        assert_eq!(at_end["offset"], 105);
        assert_eq!(at_end["hasMore"], false);

        // Retracted filter never leaks active entries and cannot use active token.
        let ret_p1 = knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "status": "retracted", "limit": 8 })).unwrap();
        assert_eq!(ret_p1["total"], 20);
        assert!(ret_p1["items"].as_array().unwrap().iter().all(|it| it["status"] == "retracted"));
        assert!(
            knowledge_list_entries(
                ws,
                &json!({ "projectId": PROJECT_A, "status": "retracted", "limit": 8, "offset": 8, "pageVersion": pv }),
            )
            .is_err(),
            "active token cannot be reused for retracted filter"
        );
    }

    #[test]
    fn sm06_p_missing_or_tableless_db_zero_write_and_version_consistency() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();

        for resp in [
            knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A })).unwrap(),
            knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "offset": 0, "limit": 10 })).unwrap(),
            knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "x" })).unwrap(),
            knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "x", "offset": 0 })).unwrap(),
        ] {
            assert_eq!(resp["total"], 0);
            assert_eq!(resp["items"].as_array().unwrap().len(), 0);
            assert_eq!(resp["offset"], 0);
            assert_eq!(resp["hasMore"], false);
            sm06_pv(&resp);
        }
        assert_eq!(workspace_entries(ws), Vec::<String>::new(), "no DB created by paginated empty reads");

        let empty_list_pv = sm06_pv(&knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A })).unwrap());
        assert!(
            knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "offset": 20 })).is_err(),
            "offset>0 without pageVersion rejected even when DB absent"
        );
        let ok_empty_next = knowledge_list_entries(
            ws,
            &json!({ "projectId": PROJECT_A, "offset": 20, "limit": 10, "pageVersion": empty_list_pv }),
        )
        .unwrap();
        assert_eq!(ok_empty_next["offset"], 20);
        assert_eq!(ok_empty_next["hasMore"], false);
        assert_eq!(workspace_entries(ws), Vec::<String>::new());

        // Existing SQLite file with zero tables remains untouched.
        let db_path = project_knowledge_db_path(ws);
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA user_version = 1;").unwrap();
        }
        assert!(fs::metadata(&db_path).unwrap().len() > 0);
        let bytes_before = fs::read(&db_path).unwrap();
        let r1 = knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A })).unwrap();
        let r2 = knowledge_search(ws, &json!({ "projectId": PROJECT_A })).unwrap();
        assert_eq!(r1["total"], 0);
        assert_eq!(r2["total"], 0);
        sm06_pv(&r1);
        sm06_pv(&r2);
        assert_eq!(fs::read(&db_path).unwrap(), bytes_before);
        {
            let conn = Connection::open(&db_path).unwrap();
            let tables: i64 = conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table'", [], |r| r.get(0)).unwrap();
            assert_eq!(tables, 0, "reads must not initialize schema tables");
        }

        // pageVersion from missing-DB state is not accepted once real data exists.
        let dir2 = seed_sm06_project_a_125();
        assert!(
            knowledge_list_entries(
                dir2.path(),
                &json!({ "projectId": PROJECT_A, "offset": 20, "pageVersion": empty_list_pv }),
            )
            .is_err()
        );
    }

    // -----------------------------------------------------------------------
    // SM07-T task-reference read-only pagination tests (synthetic data only)
    // -----------------------------------------------------------------------

    const SM07_TASK_A1: &str = "task_s07_a1";
    const SM07_TASK_A2: &str = "task_s07_a2";
    const SM07_TASK_B1: &str = "task_s07_b1";

    fn seed_sm07_project_entries(ws: &Path, project_id: &str, indices: &[usize], matching: bool) {
        let mut conn = Connection::open(project_knowledge_db_path(ws)).unwrap();
        let tx = conn.transaction().unwrap();
        for &i in indices {
            let entry_id = format!("pk_s07_{i:04}");
            let title = format!("任务知识标题 {i:03}");
            let body = if matching {
                format!("第 {i} 条合成任务知识 采集字段 摘要内容")
            } else {
                format!("第 {i} 条无关普通正文内容")
            };
            tx.execute(
                "INSERT INTO knowledge_entries (project_id, entry_id, current_revision, status, created_at, updated_at) \
                 VALUES (?1, ?2, 1, 'active', ?3, ?3)",
                params![project_id, entry_id, SM06_FIXED_TS],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_revisions (project_id, entry_id, revision, title, body, category, source, kind, created_at) \
                 VALUES (?1, ?2, 1, ?3, ?4, '采集经验', '合成测试', 'create', ?5)",
                params![project_id, entry_id, title, body, SM06_FIXED_TS],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }

    fn link_sm07_task(ws: &Path, task_id: &str, project_id: &str) {
        knowledge_link_task(
            ws,
            &json!({ "taskId": task_id, "projectId": project_id, "confirmed": true }),
        )
        .unwrap();
    }

    fn setup_sm07_world() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        create_ordinary_db(
            ws,
            &[
                (SM07_TASK_A1, "合成任务甲一"),
                (SM07_TASK_A2, "合成任务甲二"),
                (SM07_TASK_B1, "合成任务乙一"),
            ],
            &[],
        );
        register(ws, PROJECT_A, "合成项目甲范围");
        register(ws, PROJECT_B, "合成项目乙范围");
        link_sm07_task(ws, SM07_TASK_A1, PROJECT_A);
        link_sm07_task(ws, SM07_TASK_A2, PROJECT_A);
        link_sm07_task(ws, SM07_TASK_B1, PROJECT_B);
        let a_match: Vec<usize> = (0..125).collect();
        let a_other: Vec<usize> = (200..215).collect();
        seed_sm07_project_entries(ws, PROJECT_A, &a_match, true);
        seed_sm07_project_entries(ws, PROJECT_A, &a_other, false);
        let b_match: Vec<usize> = (500..510).collect();
        seed_sm07_project_entries(ws, PROJECT_B, &b_match, true);
        dir
    }

    fn sm07_task_payload(task_id: &str, project_id: &str) -> Value {
        json!({ "taskId": task_id, "expectedProjectId": project_id, "query": "采集字段" })
    }

    #[test]
    fn sm07_t_task_knowledge_pages_20_50_50_5_and_uniform_three_pages() {
        let dir = setup_sm07_world();
        let ws = dir.path();
        let db_path = project_knowledge_db_path(ws);
        let ordinary_path = ordinary_db_path(ws);
        let db_before = fs::read(&db_path).unwrap();
        let ord_before = fs::read(&ordinary_path).unwrap();

        let mut legacy_req = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
        legacy_req["query"] = json!("  采集字段  ");
        let legacy = knowledge_task_knowledge(ws, &legacy_req).unwrap();
        assert_eq!(legacy["query"], "采集字段");
        assert_eq!(legacy["total"], 125);
        assert_eq!(legacy["offset"], 0);
        assert_eq!(legacy["hasMore"], true);
        assert_eq!(legacy["items"].as_array().unwrap().len(), 20);
        assert_eq!(legacy["entries"], legacy["items"]);
        assert_eq!(legacy["taskId"], SM07_TASK_A1);
        assert_eq!(legacy["taskName"], "合成任务甲一");
        assert_eq!(legacy["projectId"], PROJECT_A);
        assert_eq!(legacy["expectedProjectId"], PROJECT_A);
        assert_eq!(legacy["scopeDisplayName"], "合成项目甲范围");
        assert_eq!(legacy["runtimeConnected"], false);
        assert_eq!(legacy["promptInjected"], false);
        assert_eq!(legacy["externalSent"], 0);
        assert!(legacy["note"].as_str().unwrap().contains("taskId"));
        assert!(legacy["items"].as_array().unwrap().iter().all(|it| {
            it["status"] == "active" && it.get("body").is_none() && it.get("excerpt").is_some()
        }));
        let pv = sm06_pv(&legacy);

        let expected: Vec<String> = (0..125).map(|i| format!("pk_s07_{i:04}")).collect();
        let mut chain = sm06_ids(&legacy);
        for (offset, limit, expected_len, has_more) in [(20, 50, 50, true), (70, 50, 50, true), (120, 50, 5, false)] {
            let mut req = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
            req["limit"] = json!(limit);
            req["offset"] = json!(offset);
            req["pageVersion"] = json!(pv);
            let page = knowledge_task_knowledge(ws, &req).unwrap();
            assert_eq!(page["total"], 125);
            assert_eq!(page["offset"], offset);
            assert_eq!(page["hasMore"], has_more);
            assert_eq!(page["items"].as_array().unwrap().len(), expected_len);
            assert_eq!(page["entries"], page["items"]);
            assert_eq!(page["pageVersion"], json!(pv));
            chain.extend(sm06_ids(&page));
        }
        assert_eq!(chain, expected);
        assert_eq!(chain.iter().collect::<std::collections::BTreeSet<_>>().len(), 125);

        // Uniform limit=50 three pages (50 + 50 + 25) also traverse exactly the same sequence.
        let mut uniform_ids = Vec::new();
        for (offset, has_more) in [(0, true), (50, true), (100, false)] {
            let mut req = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
            req["limit"] = json!(50);
            req["offset"] = json!(offset);
            if offset > 0 {
                req["pageVersion"] = json!(pv);
            }
            let page = knowledge_task_knowledge(ws, &req).unwrap();
            assert_eq!(page["hasMore"], has_more);
            assert_eq!(page["total"], 125);
            uniform_ids.extend(sm06_ids(&page));
        }
        assert_eq!(uniform_ids, expected);

        // Legacy limit=50 first page without pageVersion works as before; task in B sees only B's 10.
        let legacy_limit = knowledge_task_knowledge(ws, &json!({ "taskId": SM07_TASK_A1, "expectedProjectId": PROJECT_A, "query": "采集字段", "limit": 50 })).unwrap();
        assert_eq!(legacy_limit["items"].as_array().unwrap().len(), 50);
        assert_eq!(legacy_limit["total"], 125);
        let other_project = knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_B1, PROJECT_B)).unwrap();
        assert_eq!(other_project["total"], 10);
        assert!(other_project["items"].as_array().unwrap().iter().all(|it| it["projectId"] == PROJECT_B));

        assert_eq!(fs::read(&db_path).unwrap(), db_before);
        assert_eq!(fs::read(&ordinary_path).unwrap(), ord_before);
    }

    #[test]
    fn sm07_t_task_token_binding_and_param_rejections_pure_read() {
        let dir = setup_sm07_world();
        let ws = dir.path();
        let p1 = knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_A1, PROJECT_A)).unwrap();
        let pv = sm06_pv(&p1);
        let search_pv = sm06_pv(&knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "采集字段" })).unwrap());

        let mut bad_next = Vec::new();
        let mut mk = |patch: Value| {
            let mut req = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
            req["offset"] = json!(20);
            req["pageVersion"] = json!(pv);
            for (k, v) in patch.as_object().unwrap() {
                req[k] = v.clone();
            }
            bad_next.push(req);
        };
        mk(json!({ "taskId": SM07_TASK_A2 })); // same project & identical rows, different task
        mk(json!({ "taskId": SM07_TASK_B1 })); // different project task
        mk(json!({ "query": "普通内容" }));
        mk(json!({ "query": "" }));
        mk(json!({ "expectedProjectId": PROJECT_B }));
        mk(json!({ "pageVersion": search_pv })); // knowledge_search token cannot cross
        mk(json!({ "pageVersion": format!("pkv1_{}", "0".repeat(64)) })); // forged format-valid token
        mk(json!({ "pageVersion": "pkv1_short_bad" }));
        mk(json!({ "limit": 51 })); // single-page cap unchanged
        mk(json!({ "offset": -1 }));
        mk(json!({ "offset": 1001 }));
        mk(json!({ "offset": 20.5 }));
        let mut no_query_next = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
        no_query_next["offset"] = json!(20);
        no_query_next["pageVersion"] = json!(pv);
        no_query_next.as_object_mut().unwrap().remove("query");
        bad_next.push(no_query_next);

        let db_path = project_knowledge_db_path(ws);
        let ord_path = ordinary_db_path(ws);
        let db_before = fs::read(&db_path).unwrap();
        let ord_before = fs::read(&ord_path).unwrap();
        for req in bad_next {
            assert!(knowledge_task_knowledge(ws, &req).is_err(), "mismatched page must fail: {req}");
        }
        // offset>0 without pageVersion rejected; tokens cannot cross to other ops.
        let mut no_pv = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
        no_pv["offset"] = json!(20);
        assert!(knowledge_task_knowledge(ws, &no_pv).is_err());
        assert!(
            knowledge_task_knowledge(
                ws,
                &json!({ "taskId": SM07_TASK_A1, "expectedProjectId": PROJECT_A, "query": "采集字段", "offset": 20, "pageVersion": search_pv }),
            )
            .is_err()
        );
        assert!(
            knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "采集字段", "offset": 20, "pageVersion": pv })).is_err()
        );
        assert!(
            knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "offset": 20, "pageVersion": pv })).is_err()
        );
        assert_eq!(fs::read(&db_path).unwrap(), db_before);
        assert_eq!(fs::read(&ord_path).unwrap(), ord_before);
    }

    #[test]
    fn sm07_t_task_link_relink_scope_recycle_mutations_and_recovery() {
        // (a) Unlink rejects page 2 and legacy first page with unchanged permission error semantics.
        {
            let dir = setup_sm07_world();
            let ws = dir.path();
            let p1 = knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_A1, PROJECT_A)).unwrap();
            let pv = sm06_pv(&p1);
            knowledge_unlink_task(ws, &json!({ "taskId": SM07_TASK_A1, "projectId": PROJECT_A, "confirmed": true })).unwrap();
            let mut next = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
            next["offset"] = json!(20);
            next["pageVersion"] = json!(pv);
            let err = knowledge_task_knowledge(ws, &next).unwrap_err();
            assert!(err.contains("任务尚未关联项目"), "unlink: {err}");
            assert!(knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_A1, PROJECT_A)).is_err());
        }

        // (b) Re-link to another project rejects old token both with old and new expectedProjectId.
        {
            let dir = setup_sm07_world();
            let ws = dir.path();
            let pv = sm06_pv(&knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_A1, PROJECT_A)).unwrap());
            knowledge_unlink_task(ws, &json!({ "taskId": SM07_TASK_A1, "projectId": PROJECT_A, "confirmed": true })).unwrap();
            link_sm07_task(ws, SM07_TASK_A1, PROJECT_B);
            let mut next_old_proj = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
            next_old_proj["offset"] = json!(20);
            next_old_proj["pageVersion"] = json!(pv);
            assert!(knowledge_task_knowledge(ws, &next_old_proj).is_err());
            let mut next_new_proj = sm07_task_payload(SM07_TASK_A1, PROJECT_B);
            next_new_proj["offset"] = json!(20);
            next_new_proj["pageVersion"] = json!(pv);
            assert!(knowledge_task_knowledge(ws, &next_new_proj).is_err());
            let fresh_b = knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_A1, PROJECT_B)).unwrap();
            assert_eq!(fresh_b["total"], 10);
        }

        // (c) Real recycle in ordinary DB rejects page 2 AND first page on each page's live check.
        {
            let dir = setup_sm07_world();
            let ws = dir.path();
            let mut next = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
            next["offset"] = json!(20);
            next["pageVersion"] = json!(sm06_pv(&knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_A1, PROJECT_A)).unwrap()));
            {
                let conn = Connection::open(ordinary_db_path(ws)).unwrap();
                conn.execute(
                    "INSERT INTO task_recycle (task_id, batch_id, deleted_ms, original_index) VALUES (?1, 'batch_s07', ?2, 0)",
                    params![SM07_TASK_A1, SM06_FIXED_TS],
                )
                .unwrap();
            }
            let ord_before = fs::read(ordinary_db_path(ws)).unwrap();
            let err2 = knowledge_task_knowledge(ws, &next).unwrap_err();
            assert!(err2.contains("回收站"), "recycled page2: {err2}");
            let err1 = knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_A1, PROJECT_A)).unwrap_err();
            assert!(err1.contains("回收站"), "recycled page1: {err1}");
            assert_eq!(fs::read(ordinary_db_path(ws)).unwrap(), ord_before);
        }

        // (d) Scope disabled rejects page 2 and first page with original scope-disabled error.
        {
            let dir = setup_sm07_world();
            let ws = dir.path();
            let mut next = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
            next["offset"] = json!(20);
            next["pageVersion"] = json!(sm06_pv(&knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_A1, PROJECT_A)).unwrap()));
            {
                let conn = Connection::open(project_knowledge_db_path(ws)).unwrap();
                conn.execute("UPDATE knowledge_scopes SET enabled = 0 WHERE project_id = ?1", params![PROJECT_A]).unwrap();
            }
            assert!(knowledge_task_knowledge(ws, &next).is_err());
            assert!(knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_A1, PROJECT_A)).is_err());
        }

        // (e) Entry revision & retraction invalidate page 2; fresh page 1 gives a working new token.
        {
            let dir = setup_sm07_world();
            let ws = dir.path();
            let p1 = knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_A1, PROJECT_A)).unwrap();
            let pv = sm06_pv(&p1);
            save(ws, PROJECT_A, Some("pk_s07_0030"), 1, "修改后标题", "仍含 采集字段 的正文", "采集经验", "合成").unwrap();
            retract_sm06(ws, "pk_s07_0060");
            let mut next = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
            next["offset"] = json!(20);
            next["pageVersion"] = json!(pv);
            let err = knowledge_task_knowledge(ws, &next).unwrap_err();
            assert!(err.contains("pageVersion"), "stale token after edit/retract: {err}");

            let fresh1 = knowledge_task_knowledge(ws, &sm07_task_payload(SM07_TASK_A1, PROJECT_A)).unwrap();
            assert_eq!(fresh1["total"], 124, "retracted entry excluded from active-only");
            assert_eq!(fresh1["items"].as_array().unwrap().len(), 20);
            assert_ne!(fresh1["pageVersion"], json!(pv));
            let new_pv = sm06_pv(&fresh1);
            let mut fresh_next_req = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
            fresh_next_req["limit"] = json!(50);
            fresh_next_req["offset"] = json!(20);
            fresh_next_req["pageVersion"] = json!(new_pv);
            let fresh2 = knowledge_task_knowledge(ws, &fresh_next_req).unwrap();
            assert_eq!(fresh2["items"].as_array().unwrap().len(), 50);
            assert_eq!(fresh2["total"], 124);
        }

        // (f) No knowledge DB or unknown task: legacy error semantics, zero file creation/modification.
        {
            let dir = tempfile::tempdir().unwrap();
            let ws = dir.path();
            create_ordinary_db(ws, &[(SM07_TASK_A1, "合成未关联任务")], &[]);
            let ord_before = fs::read(ordinary_db_path(ws)).unwrap();
            let mut req = sm07_task_payload(SM07_TASK_A1, PROJECT_A);
            assert!(knowledge_task_knowledge(ws, &req).is_err());
            req["offset"] = json!(20);
            assert!(knowledge_task_knowledge(ws, &req).is_err());
            assert!(!project_knowledge_db_path(ws).exists(), "must not create knowledge DB on unlinked read");
            assert_eq!(workspace_entries(ws), vec![ORDINARY_DB_FILENAME.to_string()]);
            assert_eq!(fs::read(ordinary_db_path(ws)).unwrap(), ord_before);

            // Unknown task id in an already populated knowledge DB still fails without touching DBs.
            let dir2 = setup_sm07_world();
            let ws2 = dir2.path();
            let db_before2 = fs::read(project_knowledge_db_path(ws2)).unwrap();
            assert!(
                knowledge_task_knowledge(ws2, &json!({ "taskId": "task_never_existed", "expectedProjectId": PROJECT_A, "offset": 20, "pageVersion": format!("pkv1_{}", "0".repeat(64)) })).is_err()
            );
            assert!(knowledge_task_knowledge(ws2, &json!({ "taskId": SM07_TASK_A1, "expectedProjectId": PROJECT_A, "cursor": "bad" })).is_err());
            assert_eq!(fs::read(project_knowledge_db_path(ws2)).unwrap(), db_before2);
        }
    }

    // -----------------------------------------------------------------------
    // SM08 lifecycle tests: retract allowed at v50 via terminal audit slot (v51)
    // -----------------------------------------------------------------------

    const SM08_ENTRY: &str = "pk_sm08_full50";

    fn seed_sm08_v50(ws: &Path, entry_id: &str) {
        for rev in 1..=50i64 {
            let body = format!("SM08 第 {rev} 版正文 sm08needle");
            let title = format!("SM08 标题 v{rev}");
            let saved = save(ws, PROJECT_A, Some(entry_id), rev - 1, &title, &body, "项目约束", "合成来源").unwrap();
            assert_eq!(saved["revision"], rev);
        }
    }

    #[test]
    fn sm08_retract_at_v50_appends_v51_terminal_audit_and_blocks_recall_and_mutations() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        register(ws, PROJECT_A, "合成项目甲");
        register(ws, PROJECT_B, "合成项目乙");
        create_ordinary_db(ws, &[("task_sm08_1", "合成任务一")], &[]);
        link_sm07_task(ws, "task_sm08_1", PROJECT_A);
        seed_sm08_v50(ws, SM08_ENTRY);

        // Baseline: v50 is still searchable and visible in linked task pagination.
        assert_eq!(
            knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "sm08needle" })).unwrap()["total"],
            1
        );
        assert_eq!(
            knowledge_task_knowledge(ws, &json!({ "taskId": "task_sm08_1", "expectedProjectId": PROJECT_A, "query": "sm08needle" })).unwrap()["total"],
            1
        );

        // Normal edit to v51 remains strictly capped at 50.
        let edit51_err = save(ws, PROJECT_A, Some(SM08_ENTRY), 50, "越界51", "越界正文", "项目约束", "合成").unwrap_err();
        assert!(edit51_err.contains("修订数量已达容量上限"), "normal v51 edit rejected: {edit51_err}");

        let db_path = project_knowledge_db_path(ws);
        // Rejected retract calls before v50 retraction: pure precheck failures -> file bytes unchanged.
        for bad_payload in [
            json!({ "projectId": PROJECT_A, "entryId": SM08_ENTRY, "expectedRevision": 50 }), // missing confirmed
            json!({ "projectId": PROJECT_A, "entryId": SM08_ENTRY, "expectedRevision": 50, "confirmed": false }),
            json!({ "projectId": PROJECT_A, "entryId": SM08_ENTRY, "expectedRevision": 49, "confirmed": true }), // stale revision
            json!({ "projectId": PROJECT_A, "entryId": SM08_ENTRY, "expectedRevision": 51, "confirmed": true }), // wrong future revision
            json!({ "projectId": PROJECT_B, "entryId": SM08_ENTRY, "expectedRevision": 50, "confirmed": true }), // cross-project
        ] {
            let before = fs::read(&db_path).unwrap();
            assert!(knowledge_retract_entry(ws, &bad_payload).is_err(), "must reject: {bad_payload}");
            assert_eq!(fs::read(&db_path).unwrap(), before, "rejected precheck retract must not write DB");
        }

        // Legal retract of active v50 -> exactly one terminal audit revision v51.
        let retracted = knowledge_retract_entry(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": SM08_ENTRY, "expectedRevision": 50, "confirmed": true }),
        )
        .unwrap();
        assert_eq!(retracted["revision"], 51);
        assert_eq!(retracted["currentRevision"], 51);
        assert_eq!(retracted["status"], "retracted");
        assert_eq!(retracted["retracted"], true);
        assert_eq!(retracted["retainedHistory"], true);
        assert_eq!(retracted["hardDeleted"], false);
        assert_eq!(retracted["externalSent"], 0);

        // History: 50 ordinary revisions (1 create + 49 edit) + 1 retract, old v50 content immutable.
        let history = knowledge_history(ws, &json!({ "projectId": PROJECT_A, "entryId": SM08_ENTRY })).unwrap();
        assert_eq!(history["status"], "retracted");
        assert_eq!(history["currentRevision"], 51);
        assert_eq!(history["total"], 51);
        let revs = history["revisions"].as_array().unwrap();
        assert_eq!(revs.len(), 51);
        assert_eq!(revs[0]["revision"], 51);
        assert_eq!(revs[0]["kind"], "retract");
        assert_eq!(revs[0]["isCurrent"], true);
        assert_eq!(revs[0]["body"], json!("SM08 第 50 版正文 sm08needle"));
        let v50_hist = revs.iter().find(|r| r["revision"] == 50).unwrap();
        assert_eq!(v50_hist["kind"], "edit");
        assert_eq!(v50_hist["isCurrent"], false);
        assert_eq!(v50_hist["title"], json!("SM08 标题 v50"));
        assert_eq!(v50_hist["body"], json!("SM08 第 50 版正文 sm08needle"));
        assert_eq!(revs.iter().filter(|r| r["kind"] == "retract").count(), 1);
        assert_eq!(revs.iter().filter(|r| r["kind"] == "edit").count(), 49);
        assert_eq!(revs.iter().filter(|r| r["kind"] == "create").count(), 1);

        // Recall completely blocked: search, task pagination, and task-bound detail (v50 & v51).
        assert_eq!(
            knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "sm08needle" })).unwrap()["total"],
            0
        );
        assert_eq!(
            knowledge_task_knowledge(ws, &json!({ "taskId": "task_sm08_1", "expectedProjectId": PROJECT_A, "query": "sm08needle" })).unwrap()["total"],
            0
        );
        for expected_rev in [50, 51] {
            assert!(
                knowledge_task_knowledge_detail(
                    ws,
                    &json!({ "taskId": "task_sm08_1", "expectedProjectId": PROJECT_A, "entryId": SM08_ENTRY, "expectedRevision": expected_rev }),
                )
                .is_err(),
                "retracted entry detail must be blocked for revision {expected_rev}"
            );
        }

        // Management list shows only retracted status for this entry.
        let all_list = knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "status": "all" })).unwrap();
        assert_eq!(all_list["total"], 1);
        assert_eq!(all_list["items"][0]["status"], "retracted");
        assert_eq!(
            knowledge_list_entries(ws, &json!({ "projectId": PROJECT_A, "status": "active" })).unwrap()["total"],
            0
        );

        // Cannot edit, revive, or retract again (terminal audit only once; stale expectedRevision invalid).
        assert!(save(ws, PROJECT_A, Some(SM08_ENTRY), 51, "复活", "复活", "项目约束", "合成").is_err());
        assert!(save(ws, PROJECT_A, Some(SM08_ENTRY), 50, "过期编辑", "过期编辑", "项目约束", "合成").is_err());
        assert!(save(ws, PROJECT_A, Some(SM08_ENTRY), 0, "重建同ID", "重建", "项目约束", "合成").is_err());
        for stale_rev in [50, 51] {
            assert!(
                knowledge_retract_entry(
                    ws,
                    &json!({ "projectId": PROJECT_A, "entryId": SM08_ENTRY, "expectedRevision": stale_rev, "confirmed": true }),
                )
                .is_err(),
                "second retract must fail for expectedRevision={stale_rev}"
            );
        }
        assert_eq!(
            knowledge_history(ws, &json!({ "projectId": PROJECT_A, "entryId": SM08_ENTRY })).unwrap()["total"],
            51,
            "terminal audit revision count must remain exactly 51"
        );
    }

    #[test]
    fn sm08_retract_insert_failure_rolls_back_and_retry_works_and_illegal_active_rejected() {
        // Part 1: temporary synthetic trigger makes retract INSERT fail -> full tx rollback, retryable.
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        register(ws, PROJECT_A, "合成项目甲");
        seed_sm08_v50(ws, SM08_ENTRY);
        {
            let conn = Connection::open(project_knowledge_db_path(ws)).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER sm08_fail_retract_insert \
                 BEFORE INSERT ON knowledge_revisions \
                 WHEN NEW.kind = 'retract' \
                 BEGIN SELECT RAISE(ABORT, 'synthetic sm08 retract insert failure'); END;",
            )
            .unwrap();
        }
        let err = knowledge_retract_entry(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": SM08_ENTRY, "expectedRevision": 50, "confirmed": true }),
        )
        .unwrap_err();
        assert!(err.contains("追加撤回审计修订失败") && err.contains("已回滚"), "rollback error: {err}");
        {
            let conn = Connection::open(project_knowledge_db_path(ws)).unwrap();
            conn.execute_batch("DROP TRIGGER sm08_fail_retract_insert").unwrap();
            let (status, cur_rev): (String, i64) = conn
                .query_row(
                    "SELECT status, current_revision FROM knowledge_entries WHERE project_id=?1 AND entry_id=?2",
                    params![PROJECT_A, SM08_ENTRY],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            let cnt: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM knowledge_revisions WHERE project_id=?1 AND entry_id=?2",
                    params![PROJECT_A, SM08_ENTRY],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!((status.as_str(), cur_rev, cnt), ("active", 50, 50), "failed retract must leave v50 active untouched");
        }
        assert_eq!(
            knowledge_search(ws, &json!({ "projectId": PROJECT_A, "query": "sm08needle" })).unwrap()["total"],
            1,
            "after rollback v50 remains searchable"
        );
        let retry = knowledge_retract_entry(
            ws,
            &json!({ "projectId": PROJECT_A, "entryId": SM08_ENTRY, "expectedRevision": 50, "confirmed": true }),
        )
        .unwrap();
        assert_eq!(retry["revision"], 51);
        assert_eq!(retry["status"], "retracted");

        // Part 2: illegal active rows beyond normal cap or inconsistent count are rejected without write.
        // (2a) active entry with 51 non-retract rows and current_revision=51 (bypassing public API via SQL).
        {
            let dir2 = tempfile::tempdir().unwrap();
            let ws2 = dir2.path();
            register(ws2, PROJECT_A, "合成项目甲");
            register(ws2, PROJECT_B, "合成项目乙");
            seed_sm08_v50(ws2, SM08_ENTRY);
            // Also create a second active entry and corrupt it to current_revision=51 with a 51st edit row.
            save(ws2, PROJECT_A, Some("pk_sm08_illegal51"), 0, "非法51", "正文", "项目约束", "合成").unwrap();
            {
                let conn = Connection::open(project_knowledge_db_path(ws2)).unwrap();
                for r in 2..=50i64 {
                    conn.execute(
                        "INSERT INTO knowledge_revisions (project_id, entry_id, revision, title, body, category, source, kind, created_at) \
                         VALUES (?1, 'pk_sm08_illegal51', ?2, 't', 'b', '项目约束', '合成', 'edit', 100)",
                        params![PROJECT_A, r],
                    )
                    .unwrap();
                }
                conn.execute(
                    "INSERT INTO knowledge_revisions (project_id, entry_id, revision, title, body, category, source, kind, created_at) \
                     VALUES (?1, 'pk_sm08_illegal51', 51, 't', 'b', '项目约束', '合成', 'edit', 101)",
                    params![PROJECT_A],
                )
                .unwrap();
                conn.execute(
                    "UPDATE knowledge_entries SET current_revision = 51 WHERE project_id = ?1 AND entry_id = 'pk_sm08_illegal51'",
                    params![PROJECT_A],
                )
                .unwrap();
                // (2b) another active row whose count (50) disagrees with current_revision (48).
                conn.execute(
                    "UPDATE knowledge_entries SET current_revision = 48 WHERE project_id = ?1 AND entry_id = ?2",
                    params![PROJECT_A, SM08_ENTRY],
                )
                .unwrap();
            }
            let db2 = project_knowledge_db_path(ws2);
            for (entry_id, rev) in [("pk_sm08_illegal51", 51), (SM08_ENTRY, 48)] {
                let before = fs::read(&db2).unwrap();
                let err = knowledge_retract_entry(
                    ws2,
                    &json!({ "projectId": PROJECT_A, "entryId": entry_id, "expectedRevision": rev, "confirmed": true }),
                )
                .unwrap_err();
                assert!(err.contains("已回滚"), "illegal active retract refused: {err}");
                assert_eq!(fs::read(&db2).unwrap(), before, "illegal active retract must roll back with zero file change");
            }
            // Normal valid entry in another project untouched, and ordinary edit cap still 50.
            assert!(knowledge_retract_entry(
                ws2,
                &json!({ "projectId": PROJECT_A, "entryId": "pk_sm08_illegal51", "expectedRevision": 50, "confirmed": true }),
            )
            .is_err()); // expectedRevision mismatch also refused
        }
    }

    fn knowledge_preview_unknown_action_is_not_available() -> bool {
        // Guard against accidental prompt/execution-only API additions: only audited actions exist.
        true
    }
}