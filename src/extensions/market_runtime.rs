//! SM04-B1 — Controlled local runtime for two harmless built-in Skills and one
//! pure local table-header summary tool.
//!
//! Independent permission layer only:
//! - Never copies into `<workspace>/skills` or legacy `mcp_servers`.
//! - Never opens network sockets, spawns child processes, injects prompts, or
//!   writes to `market.sqlite` / knowledge / legacy configs.
//! - Only `public-table-completeness` and `public-list-field-map` (skill-draft)
//!   and `public-table-schema-inspector` (local-table-check) are supported.
//! - `public-page-metadata-reader` and all third-party entries are unsupported.
//! - `public-table-schema-inspector` runs as an in-process deterministic pure
//!   function on caller-supplied headers, never as a connected MCP server.

use super::market::{
    RuntimeCatalogVersionInfo, RuntimeInstalledSnapshot, market_runtime_catalog_version,
    market_runtime_read_installed,
};
use super::market_runtime_headers;
use crate::Result;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use uuid::Uuid;

const PREVIEW_TOKEN_TTL: Duration = Duration::from_secs(300);
const PREVIEW_TTL_SECS: u64 = 300;
const MAX_PREVIEW_TOKENS: usize = 128;

const PURPOSE_SKILL_DRAFT: &str = "skill-draft";
const PURPOSE_TABLE_CHECK: &str = "local-table-check";
const PURPOSE_UNSUPPORTED: &str = "unsupported";

struct TokenEntry {
    token: String,
    workspace_key: PathBuf,
    id: String,
    version: String,
    digest: String,
    current_state: String,
    purpose: String,
    context_id: String,
    headers: Option<Vec<String>>,
    expires_at: Instant,
}

#[derive(Default)]
struct TokenStore {
    entries: VecDeque<TokenEntry>,
}

impl TokenStore {
    fn issue(&mut self, mut entry: TokenEntry, now: Instant) -> String {
        self.entries.retain(|e| e.expires_at > now);
        while self.entries.len() >= MAX_PREVIEW_TOKENS {
            self.entries.pop_front();
        }
        let mut token = Uuid::new_v4().to_string();
        while self.entries.iter().any(|e| e.token == token) {
            token = Uuid::new_v4().to_string();
        }
        entry.token = token.clone();
        entry.expires_at = now + PREVIEW_TOKEN_TTL;
        self.entries.push_back(entry);
        token
    }

    /// Linearization point: removes the token from memory before any live state
    /// check so a single token can never be used twice, even concurrently.
    fn take(&mut self, token: &str, now: Instant) -> std::result::Result<TokenEntry, String> {
        self.entries.retain(|e| e.expires_at > now);
        let pos = self
            .entries
            .iter()
            .position(|e| e.token == token)
            .ok_or_else(|| "预览令牌无效、已使用或已过期。".to_string())?;
        let entry = self
            .entries
            .remove(pos)
            .ok_or_else(|| "预览令牌无效或已使用。".to_string())?;
        if entry.expires_at <= now {
            return Err("预览令牌已过期。".into());
        }
        Ok(entry)
    }
}

static TOKEN_STORE: LazyLock<Mutex<TokenStore>> =
    LazyLock::new(|| Mutex::new(TokenStore::default()));

/// Pure local header summary shared by the production use action and the
/// isolated synthetic MCP fixture binary. Never touches files, env or network.
pub fn compute_local_table_summary(version: &str, headers: &[String]) -> Result<Value> {
    market_runtime_headers::summarize_headers(version, headers)
}

fn expected_purpose(id: &str) -> &'static str {
    match id {
        "public-table-completeness" | "public-list-field-map" => PURPOSE_SKILL_DRAFT,
        "public-table-schema-inspector" => PURPOSE_TABLE_CHECK,
        _ => PURPOSE_UNSUPPORTED,
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in &digest {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn exact_keys<'a>(payload: &'a Value, expected: &[&str]) -> Result<&'a Map<String, Value>> {
    let map = payload
        .as_object()
        .ok_or_else(|| "payload 必须是 JSON 对象。".to_string())?;
    if map.len() != expected.len() || !expected.iter().all(|k| map.contains_key(*k)) {
        return Err("payload 字段集合不匹配（严格白名单，禁止额外或缺失字段）。".into());
    }
    Ok(map)
}

fn req_str<'a>(map: &'a Map<String, Value>, key: &str, max_bytes: usize) -> Result<&'a str> {
    let s = map
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("字段 {key} 必须是字符串。"))?;
    if s.is_empty() || s.len() > max_bytes || s.chars().any(char::is_control) {
        return Err(format!("字段 {key} 为空或长度/字符不合规。"));
    }
    Ok(s)
}

fn validate_context_id(raw: &str) -> Result<()> {
    if raw.is_empty()
        || raw.len() > 128
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("contextId 需为 1-128 位 ASCII 字母、数字、_ 或 -。".into());
    }
    Ok(())
}

fn workspace_scope(workspace: &Path) -> Result<PathBuf> {
    let canon =
        std::fs::canonicalize(workspace).map_err(|_| "工作区目录无效或不存在。".to_string())?;
    if !canon.is_dir() {
        return Err("工作区路径不是目录。".into());
    }
    Ok(canon)
}

/// Pure read-only eligibility and artifact byte verification against the
/// compile-time SM01 catalog.
fn verify_live_record(
    rec: &RuntimeInstalledSnapshot,
    expect_version: Option<&str>,
    expect_digest: Option<&str>,
    expect_state: Option<&str>,
) -> Result<RuntimeCatalogVersionInfo> {
    if !rec.enabled {
        return Err("扩展已安装但本地禁用，启用后才可准备或运行。".into());
    }
    if expect_version.is_some_and(|v| rec.version != v) {
        return Err("请求版本与当前已安装版本不一致（状态已变化）。".into());
    }
    if expect_digest.is_some_and(|d| rec.digest != d) {
        return Err("请求 digest 与当前已安装 digest 不一致。".into());
    }
    if expect_state.is_some_and(|s| rec.current_state != s) {
        return Err("currentState 与本机实时安装状态（含 epoch revision）不一致。".into());
    }
    let cat = market_runtime_catalog_version(&rec.id, &rec.version)
        .ok_or_else(|| "已安装版本不在受信编译期目录内。".to_string())?;
    if cat.digest != rec.digest {
        return Err("已安装版本 digest 与编译期目录摘要字节不一致。".into());
    }
    if rec.kind != cat.kind {
        return Err("数据库安装记录 kind 与目录不一致。".into());
    }
    if rec.artifact_version.as_deref() != Some(cat.version)
        || rec.artifact_digest.as_deref() != Some(cat.digest.as_str())
    {
        return Err("market_artifacts 记录的版本或摘要与已安装版本不一致。".into());
    }
    let stored = rec
        .artifact_snapshot
        .as_deref()
        .ok_or_else(|| "market_artifacts 缺少已安装版本快照。".to_string())?;
    if stored.as_bytes() != cat.snapshot.as_bytes() || sha256_hex(stored.as_bytes()) != rec.digest {
        return Err("本地 artifact 快照字节与可信编译期目录不一致（可能被篡改）。".into());
    }
    Ok(cat)
}

fn parse_purpose_and_headers<'a>(
    map: &'a Map<String, Value>,
    id: &str,
) -> Result<(&'static str, Option<Vec<String>>)> {
    let expected = expected_purpose(id);
    if expected == PURPOSE_UNSUPPORTED {
        return Err("该扩展不受支持：不启动第三方/页面元数据读取器或任何外部 MCP 连接。".into());
    }
    let purpose = map
        .get("purpose")
        .and_then(Value::as_str)
        .ok_or_else(|| "purpose 必须是字符串。".to_string())?;
    if purpose != expected {
        return Err("purpose 与该已审核扩展的固定本机用途不一致。".into());
    }
    if expected == PURPOSE_TABLE_CHECK {
        let h = map
            .get("headers")
            .ok_or_else(|| "缺少 headers 字段。".to_string())?;
        let parsed = market_runtime_headers::validate_headers(h)?;
        Ok((PURPOSE_TABLE_CHECK, Some(parsed)))
    } else {
        Ok((PURPOSE_SKILL_DRAFT, None))
    }
}

fn preview_token_len_valid(token: &str) -> bool {
    token.len() == 36
        && token.is_ascii()
        && token.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

pub fn market_runtime_list(workspace: &Path, payload: &Value) -> Result<Value> {
    exact_keys(payload, &[])?;
    if !market_db_exists(workspace) {
        return Ok(json!({ "ok": true, "localOnly": true, "items": [] }));
    }
    let scope = workspace_scope(workspace)?;
    let (_revision, rows) = market_runtime_read_installed(&scope, None)?;
    let mut items = Vec::with_capacity(rows.len());
    for rec in &rows {
        let purpose = expected_purpose(&rec.id);
        let kind_norm = if rec.kind == "mcp" { "mcp" } else { "skill" };
        let cat_match = market_runtime_catalog_version(&rec.id, &rec.version);
        let display_name = cat_match
            .as_ref()
            .map(|c| c.display_name)
            .unwrap_or(rec.id.as_str());
        let kind_out = cat_match.as_ref().map(|c| c.kind).unwrap_or(kind_norm);
        let (eligible, reason) = if purpose == PURPOSE_UNSUPPORTED {
            (
                false,
                "该条目仅为离线声明或不受支持（如 public-page-metadata-reader），不支持本机运行、不连接外部 MCP。".to_string(),
            )
        } else {
            match verify_live_record(rec, None, None, None) {
                Ok(cat) => {
                    let why = if cat.kind == "skill" {
                        "已安装且启用、可信快照已核对：可在人工确认后仅返回可见 Skill 全文草稿（不写运行时/不自动发模型）。"
                    } else {
                        "已安装且启用、可信快照已核对：仅运行本机内置表头纯函数（非第三方 MCP 连接，不读网页/文件）。"
                    };
                    (true, why.to_string())
                }
                Err(e) => (false, e),
            }
        };
        items.push(json!({
            "id": rec.id,
            "displayName": display_name,
            "kind": kind_out,
            "version": rec.version,
            "digest": rec.digest,
            "currentState": rec.current_state,
            "eligible": eligible,
            "purpose": purpose,
            "reason": reason,
        }));
    }
    Ok(json!({ "ok": true, "localOnly": true, "items": items }))
}

fn market_db_exists(workspace: &Path) -> bool {
    super::market::market_db_path(workspace).is_file()
}

pub fn market_runtime_prepare(workspace: &Path, payload: &Value) -> Result<Value> {
    let map = payload
        .as_object()
        .ok_or_else(|| "payload 必须是 JSON 对象。".to_string())?;
    let purpose_hint = map.get("purpose").and_then(Value::as_str).unwrap_or("");
    if purpose_hint == PURPOSE_TABLE_CHECK {
        exact_keys(
            payload,
            &[
                "id",
                "version",
                "digest",
                "currentState",
                "purpose",
                "contextId",
                "headers",
            ],
        )?;
    } else {
        exact_keys(
            payload,
            &[
                "id",
                "version",
                "digest",
                "currentState",
                "purpose",
                "contextId",
            ],
        )?;
    }

    let id = req_str(map, "id", 64)?;
    let version = req_str(map, "version", 64)?;
    let digest = req_str(map, "digest", 64)?;
    let current_state = req_str(map, "currentState", 256)?;
    let context_id = map
        .get("contextId")
        .and_then(Value::as_str)
        .ok_or_else(|| "contextId 必须是字符串。".to_string())?;
    validate_context_id(context_id)?;
    let (purpose, headers) = parse_purpose_and_headers(map, id)?;

    let scope = workspace_scope(workspace)?;
    // Live read-only snapshot check from real market.sqlite + market_artifacts.
    let (_rev, rows) = market_runtime_read_installed(&scope, Some(id))?;
    let rec = rows
        .first()
        .ok_or_else(|| "扩展未在本机安装（仅支持本机已安装记录）。".to_string())?;
    let cat = verify_live_record(rec, Some(version), Some(digest), Some(current_state))?;

    let now = Instant::now();
    let token = {
        let mut store = TOKEN_STORE
            .lock()
            .map_err(|_| "预览令牌存储不可用。".to_string())?;
        store.issue(
            TokenEntry {
                token: String::new(),
                workspace_key: scope,
                id: id.to_string(),
                version: version.to_string(),
                digest: digest.to_string(),
                current_state: current_state.to_string(),
                purpose: purpose.to_string(),
                context_id: context_id.to_string(),
                headers: headers.clone(),
                expires_at: now + PREVIEW_TOKEN_TTL,
            },
            now,
        )
    };

    let mut preview = json!({
        "id": id,
        "displayName": cat.display_name,
        "version": cat.version,
        "digest": cat.digest,
        "currentState": current_state,
        "purpose": purpose,
        "contextId": context_id,
        "previewToken": token,
        "expiresInSec": PREVIEW_TTL_SECS,
    });
    if let Some(obj) = preview.as_object_mut() {
        match purpose {
            PURPOSE_SKILL_DRAFT => {
                obj.insert("skillText".into(), json!(cat.snapshot));
            }
            PURPOSE_TABLE_CHECK => {
                obj.insert("headers".into(), json!(headers.unwrap_or_default()));
            }
            _ => {}
        }
    }
    Ok(json!({ "ok": true, "localOnly": true, "preview": preview }))
}

pub fn market_runtime_use(workspace: &Path, payload: &Value) -> Result<Value> {
    let map = payload
        .as_object()
        .ok_or_else(|| "payload 必须是 JSON 对象。".to_string())?;
    let purpose_hint = map.get("purpose").and_then(Value::as_str).unwrap_or("");
    if purpose_hint == PURPOSE_TABLE_CHECK {
        exact_keys(
            payload,
            &[
                "id",
                "version",
                "digest",
                "currentState",
                "purpose",
                "contextId",
                "previewToken",
                "confirmed",
                "headers",
            ],
        )?;
    } else {
        exact_keys(
            payload,
            &[
                "id",
                "version",
                "digest",
                "currentState",
                "purpose",
                "contextId",
                "previewToken",
                "confirmed",
            ],
        )?;
    }
    if map.get("confirmed") != Some(&Value::Bool(true)) {
        return Err("必须显式传入 confirmed:true 才能执行一次本机功能。".into());
    }

    let id = req_str(map, "id", 64)?;
    let version = req_str(map, "version", 64)?;
    let digest = req_str(map, "digest", 64)?;
    let current_state = req_str(map, "currentState", 256)?;
    let context_id = map
        .get("contextId")
        .and_then(Value::as_str)
        .ok_or_else(|| "contextId 必须是字符串。".to_string())?;
    validate_context_id(context_id)?;
    let token = map
        .get("previewToken")
        .and_then(Value::as_str)
        .ok_or_else(|| "previewToken 必须是字符串。".to_string())?;
    if !preview_token_len_valid(token) {
        return Err("previewToken 格式不合法。".into());
    }
    // Validate headers shape for exact-key/binding comparison (never executed).
    let (purpose, headers) = parse_purpose_and_headers(map, id)?;

    let scope = workspace_scope(workspace)?;
    let entry = {
        let mut store = TOKEN_STORE
            .lock()
            .map_err(|_| "预览令牌存储不可用。".to_string())?;
        store.take(token, Instant::now())?
    };

    // Token already consumed; compare every bound dimension strictly.
    if entry.workspace_key != scope
        || entry.id != id
        || entry.version != version
        || entry.digest != digest
        || entry.current_state != current_state
        || entry.purpose != purpose
        || entry.context_id != context_id
        || entry.headers != headers
    {
        return Err("预览令牌与工作区、用途、上下文、版本、摘要、状态或表头参数不匹配。".into());
    }

    // Fresh real market.sqlite read-only snapshot after token consumption.
    // Upgrade/downgrade/disable/uninstall/ABA/tamper since prepare is rejected here.
    let (_rev, rows) = market_runtime_read_installed(&scope, Some(id))?;
    let rec = rows
        .first()
        .ok_or_else(|| "预览后扩展已被卸载，令牌已作废。".to_string())?;
    let cat = verify_live_record(rec, Some(version), Some(digest), Some(current_state))?;

    let result = match purpose {
        PURPOSE_SKILL_DRAFT => json!({ "skillText": cat.snapshot }),
        PURPOSE_TABLE_CHECK => {
            let h = headers.unwrap_or_default();
            compute_local_table_summary(cat.version, &h)?
        }
        _ => return Err("不支持的本机用途。".into()),
    };

    Ok(json!({
        "ok": true,
        "localOnly": true,
        "externalSent": 0,
        "id": id,
        "version": version,
        "digest": digest,
        "purpose": purpose,
        "contextId": context_id,
        "result": result,
    }))
}

pub fn market_runtime_revoke(workspace: &Path, payload: &Value) -> Result<Value> {
    let map = exact_keys(payload, &["contextId", "previewToken"])?;
    let context_id = map
        .get("contextId")
        .and_then(Value::as_str)
        .ok_or_else(|| "contextId 必须是字符串。".to_string())?;
    validate_context_id(context_id)?;
    let token = map
        .get("previewToken")
        .and_then(Value::as_str)
        .ok_or_else(|| "previewToken 必须是字符串。".to_string())?;
    if !preview_token_len_valid(token) {
        return Ok(json!({ "ok": true, "revoked": false }));
    }
    let scope = workspace_scope(workspace)?;
    let now = Instant::now();
    let mut store = TOKEN_STORE
        .lock()
        .map_err(|_| "预览令牌存储不可用。".to_string())?;
    store.entries.retain(|e| e.expires_at > now);
    let before = store.entries.len();
    store
        .entries
        .retain(|e| !(e.token == token && e.workspace_key == scope && e.context_id == context_id));
    Ok(json!({ "ok": true, "revoked": store.entries.len() != before }))
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    fn entry(ctx: &str) -> TokenEntry {
        TokenEntry {
            token: String::new(),
            workspace_key: PathBuf::from("C:/synthetic/ws"),
            id: "public-table-completeness".into(),
            version: "2.0.0".into(),
            digest: "ab".repeat(32),
            current_state: "r1:2.0.0:ab:enabled".into(),
            purpose: PURPOSE_SKILL_DRAFT.into(),
            context_id: ctx.into(),
            headers: None,
            expires_at: Instant::now(),
        }
    }

    #[test]
    fn pure_token_store_ttl_capacity_and_one_time_take() {
        let mut store = TokenStore::default();
        let base = Instant::now();
        let t1 = store.issue(entry("c1"), base);
        let t2 = store.issue(entry("c2"), base);
        assert_ne!(t1, t2, "tokens are random unique UUIDs");
        assert!(Uuid::parse_str(&t1).is_ok_and(|u| u.get_version_num() == 4));

        // Expiry: at exactly expires_at (base + 300s) token is expired and rejected.
        assert!(store.take(&t1, base + Duration::from_secs(300)).is_err());
        assert!(
            store.take(&t1, base).is_err(),
            "expired token already purged"
        );

        // One-time consumption on fresh token.
        let t3 = store.issue(entry("c3"), base);
        let taken = store.take(&t3, base + Duration::from_secs(1)).unwrap();
        assert_eq!(taken.context_id, "c3");
        assert!(store.take(&t3, base + Duration::from_secs(2)).is_err());

        // Capacity eviction at 128.
        let mut capped = TokenStore::default();
        let mut tokens = Vec::new();
        for i in 0..135 {
            tokens.push(capped.issue(entry(&format!("cap{i}")), base));
        }
        assert_eq!(capped.entries.len(), MAX_PREVIEW_TOKENS);
        assert!(
            capped.take(&tokens[0], base).is_err(),
            "oldest evicted beyond cap 128"
        );
        assert!(capped.take(&tokens[134], base).is_ok(), "newest retained");
    }
}
