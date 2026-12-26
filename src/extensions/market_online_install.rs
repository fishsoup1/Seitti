//! SM05-B1 — Explicit, isolated online skill text package install / MCP declaration
//! registration backend.
//!
//! Boundaries:
//! - Reuses SM03 real `catalogToken` / `entryKey` / `source` / `version` / workspace
//!   binding and fixed official GitHub / MCP Registry GET URLs only.
//! - Never follows `download_url`, third-party endpoints, redirects, or proxies.
//! - Skill package texts are stored ONLY in an independent SQLite database
//!   (`extension-market-online-installs.sqlite` in the workspace root), never in
//!   `<workspace>/skills`, `mcp_servers.json`, or executable locations. No runtime
//!   execution, model injection, auto-matching, or external MCP connection occurs.
//! - `prepare` touches only memory and network GETs (never creates/writes files);
//!   `confirm` never uses network and atomically writes the user-confirmed snapshot
//!   after strict one-time token + CAS `expectedState` checks.

#[path = "market_online_install_license.rs"]
pub(crate) mod license;

use super::market_online_parse::{
    decode_base64_bounded, is_valid_registry_name, is_valid_registry_version, is_valid_skill_slug,
    parse_registry_detail_value,
};
use super::market_online_transport::{
    is_allowed_package_root_file, is_license_file_name, is_lower_hex_40, is_safe_ref_text_basename,
    validate_outbound_url,
};
use super::{
    ItemData, MarketOnlineService, Source, github_skill_dir_url, push_github_contents_segments,
    registry_detail_url, scope_hash, sha256_hex, valid_token, validate_keys,
};
use crate::Result;
use crate::storage::now_iso_utc;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashSet, VecDeque},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use url::Url;

pub const ONLINE_INSTALL_DB_FILENAME: &str = "extension-market-online-installs.sqlite";

const MAX_FILE_BYTES: usize = 128 * 1024;
const MAX_TOTAL_BYTES: usize = 512 * 1024;
const MAX_PACKAGE_ITEMS: usize = 24;
const REVIEW_TOKEN_TTL: Duration = Duration::from_secs(300);
const REVIEW_TTL_SECS: u64 = 300;
const MAX_REVIEW_TOKENS: usize = 32;
const MAX_STORE_BYTES: usize = 4 * 1024 * 1024;
const MAX_DB_READ_LIMIT: u32 = 1000;

const SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS online_package_meta (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS online_package_records (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    origin TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    display_name TEXT NOT NULL,
    version TEXT NOT NULL,
    version_kind TEXT NOT NULL,
    artifact_digest TEXT NOT NULL,
    license_id TEXT,
    status TEXT NOT NULL,
    file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL,
    current_state TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    UNIQUE(source, name)
);
";

const ROW_COLS: &str = "id, source, origin, kind, name, display_name, version, version_kind, artifact_digest, license_id, status, file_count, total_bytes, current_state, recorded_at, payload_json";

pub fn online_package_db_path(workspace: &Path) -> PathBuf {
    workspace.join(ONLINE_INSTALL_DB_FILENAME)
}

fn is_lower_hex_64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn valid_review_token(s: &str) -> bool {
    valid_token(s, "orev_")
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

fn has_submodule_or_target(obj: &Map<String, Value>) -> bool {
    obj.get("submodule_git_url").is_some_and(|v| !v.is_null())
        || obj.get("target").is_some_and(|v| !v.is_null())
}

// ---------------------------------------------------------------------------
// Package model + deterministic digest
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(crate) struct PackageFile {
    path: String,
    size: u64,
    sha256: String,
    text: String,
}

impl PackageFile {
    fn to_json(&self) -> Value {
        json!({
            "path": self.path,
            "size": self.size,
            "sha256": self.sha256,
            "text": self.text,
        })
    }

    fn from_json(v: &Value) -> Result<Self> {
        let obj = v
            .as_object()
            .ok_or_else(|| "存储文件记录不是对象。".to_string())?;
        let keys = ["path", "size", "sha256", "text"];
        if obj.len() != 4 || !keys.iter().all(|k| obj.contains_key(*k)) {
            return Err("存储文件记录字段集合异常。".into());
        }
        Ok(Self {
            path: req_str(obj, "path", 160)?.to_string(),
            size: obj
                .get("size")
                .and_then(Value::as_u64)
                .ok_or_else(|| "文件 size 异常。".to_string())?,
            sha256: req_str(obj, "sha256", 64)?.to_string(),
            text: obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| "文件 text 必须是字符串。".to_string())?
                .to_string(),
        })
    }
}

fn skill_package_digest(
    source: Source,
    name: &str,
    version: &str,
    files: &[PackageFile],
) -> String {
    let mut sorted: Vec<&PackageFile> = files.iter().collect();
    sorted.sort_by(|a, b| a.path.cmp(&b.path));
    let arr: Vec<Value> = sorted
        .iter()
        .map(|f| json!([f.path, f.size, f.sha256, f.text]))
        .collect();
    let canonical = json!(["sm05-skill-package-v1", source.as_str(), name, version, arr]);
    sha256_hex(&serde_json::to_vec(&canonical).unwrap_or_default())
}

fn mcp_decl_digest(source: Source, name: &str, version: &str, decl: &Value) -> String {
    let canonical = json!([
        "sm05-mcp-declaration-v1",
        source.as_str(),
        name,
        version,
        decl.get("status"),
        decl.get("transportLabels"),
        decl.get("publisher"),
        decl.get("description")
    ]);
    sha256_hex(&serde_json::to_vec(&canonical).unwrap_or_default())
}

fn expected_stored_id(source: Source, name: &str) -> String {
    let hex = sha256_hex(format!("{}\u{1f}{}", source.as_str(), name).as_bytes());
    format!("oinst_{}", &hex[..32])
}

fn expected_absent_state(epoch: u64, id: &str) -> String {
    format!("absent:r{epoch}:{id}")
}

fn row_current_state(epoch: u64, id: &str, artifact_digest: &str) -> String {
    format!("r{epoch}:{id}:{artifact_digest}")
}

fn files_as_json(files: &[PackageFile]) -> Value {
    Value::Array(files.iter().map(PackageFile::to_json).collect())
}

fn total_file_bytes(files: &[PackageFile]) -> u64 {
    files.iter().map(|f| f.size).sum()
}

// ---------------------------------------------------------------------------
// One-shot in-memory review token store (no persistence of permission)
// ---------------------------------------------------------------------------

struct PackageTokenEntry {
    token: String,
    scope_hash: String,
    source_str: String,
    data_mode: &'static str,
    entry_key: String,
    id: String,
    expected_state: String,
    action: &'static str,
    package: PreparedPackage,
    expires_at: Instant,
}

#[derive(Clone)]
struct PreparedPackage {
    source: Source,
    kind: &'static str, // "skill" | "mcp"
    name: String,
    display_name: String,
    version: String,
    version_kind: &'static str,
    license_id: Option<&'static str>,
    artifact_digest: String,
    files: Vec<PackageFile>,
    declaration: Option<Value>,
}

impl PreparedPackage {
    fn mem_bytes(&self) -> usize {
        self.files
            .iter()
            .map(|f| f.text.len() + f.path.len() + 128)
            .sum::<usize>()
            + self
                .declaration
                .as_ref()
                .map(|d| d.to_string().len() + 256)
                .unwrap_or(0)
            + 512
    }

    fn files_json(&self) -> Value {
        files_as_json(&self.files)
    }

    fn decl_json(&self) -> Value {
        self.declaration.clone().unwrap_or(Value::Null)
    }

    fn payload_json_string(&self) -> String {
        serde_json::to_string(&json!({
            "files": self.files_json(),
            "declaration": self.decl_json(),
        }))
        .unwrap_or_else(|_| "{}".to_string())
    }

    fn verify_self_integrity(&self) -> Result<()> {
        match self.kind {
            "skill" => {
                if self.declaration.is_some() {
                    return Err("Skill 内存包不应包含 declaration。".into());
                }
                verify_skill_files_license_frontmatter(&self.files, &self.name, self.license_id)?;
                if skill_package_digest(self.source, &self.name, &self.version, &self.files)
                    != self.artifact_digest
                {
                    return Err("内存包整包摘要自校验失败。".into());
                }
                Ok(())
            }
            "mcp" => {
                let Some(decl) = self.declaration.as_ref() else {
                    return Err("内存 MCP 声明缺失。".into());
                };
                if !self.files.is_empty() || self.license_id.is_some() {
                    return Err("MCP 内存声明不应携带文件或许可。".into());
                }
                verify_mcp_declaration_common(self.source, &self.name, &self.version, decl)?;
                if mcp_decl_digest(self.source, &self.name, &self.version, decl)
                    != self.artifact_digest
                {
                    return Err("内存声明摘要自校验失败。".into());
                }
                Ok(())
            }
            _ => Err("未知内存包类型。".into()),
        }
    }
}

#[derive(Default)]
pub(crate) struct PackageReviewStore {
    entries: VecDeque<PackageTokenEntry>,
    held_bytes: usize,
}

impl PackageReviewStore {
    fn prune_expired(&mut self, now: Instant) {
        let before = self.entries.len();
        self.entries.retain(|e| e.expires_at > now);
        if self.entries.len() != before {
            self.held_bytes = self.entries.iter().map(|e| e.package.mem_bytes()).sum();
        }
    }

    fn issue(&mut self, mut entry: PackageTokenEntry, now: Instant) -> String {
        self.prune_expired(now);
        let pkg_bytes = entry.package.mem_bytes().min(MAX_STORE_BYTES);
        while self.entries.len() >= MAX_REVIEW_TOKENS
            || (!self.entries.is_empty()
                && self.held_bytes.saturating_add(pkg_bytes) > MAX_STORE_BYTES)
        {
            if let Some(old) = self.entries.pop_front() {
                self.held_bytes = self.held_bytes.saturating_sub(old.package.mem_bytes());
            } else {
                self.held_bytes = 0;
                break;
            }
        }
        let mut token = format!("orev_{}", uuid::Uuid::new_v4().simple());
        while self.entries.iter().any(|e| e.token == token) {
            token = format!("orev_{}", uuid::Uuid::new_v4().simple());
        }
        entry.token = token.clone();
        entry.expires_at = now + REVIEW_TOKEN_TTL;
        self.held_bytes = self.held_bytes.saturating_add(entry.package.mem_bytes());
        self.entries.push_back(entry);
        token
    }

    fn take(&mut self, token: &str, now: Instant) -> Result<PackageTokenEntry> {
        self.prune_expired(now);
        let pos = self
            .entries
            .iter()
            .position(|e| e.token == token)
            .ok_or_else(|| "reviewToken 无效、已消费、已撤销或已过期。".to_string())?;
        let entry = self
            .entries
            .remove(pos)
            .ok_or_else(|| "reviewToken 无效。".to_string())?;
        self.held_bytes = self.held_bytes.saturating_sub(entry.package.mem_bytes());
        if entry.expires_at <= now {
            return Err("reviewToken 已过期。".into());
        }
        Ok(entry)
    }

    fn revoke(&mut self, token: &str, scope: &str, source: Source, now: Instant) -> bool {
        self.prune_expired(now);
        let pos = self.entries.iter().position(|e| {
            e.token == token && e.scope_hash == scope && e.source_str == source.as_str()
        });
        if let Some(i) = pos {
            if let Some(removed) = self.entries.remove(i) {
                self.held_bytes = self.held_bytes.saturating_sub(removed.package.mem_bytes());
            }
            true
        } else {
            false
        }
    }
}

// ---------------------------------------------------------------------------
// Official fixed URLs (never built from remote URLs / user strings beyond validated slug/ref)
// ---------------------------------------------------------------------------

fn github_pkg_file_url(source: Source, slug: &str, commit: &str, file_name: &str) -> Result<Url> {
    if !is_valid_skill_slug(slug)
        || !is_lower_hex_40(commit)
        || !is_allowed_package_root_file(file_name)
        || file_name == "references"
    {
        return Err("技能包文件路径参数未通过固定白名单校验。".into());
    }
    let mut url =
        Url::parse("https://api.github.com/").map_err(|_| "固定基址无效。".to_string())?;
    push_github_contents_segments(&mut url, source)?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "固定基址不可分段。".to_string())?;
        segs.push(slug).push(file_name);
    }
    url.query_pairs_mut().append_pair("ref", commit);
    Ok(url)
}

fn github_pkg_refs_dir_url(source: Source, slug: &str, commit: &str) -> Result<Url> {
    if !is_valid_skill_slug(slug) || !is_lower_hex_40(commit) {
        return Err("references 目录参数未通过校验。".into());
    }
    let mut url =
        Url::parse("https://api.github.com/").map_err(|_| "固定基址无效。".to_string())?;
    push_github_contents_segments(&mut url, source)?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "固定基址不可分段。".to_string())?;
        segs.push(slug).push("references");
    }
    url.query_pairs_mut().append_pair("ref", commit);
    Ok(url)
}

fn github_pkg_ref_file_url(
    source: Source,
    slug: &str,
    commit: &str,
    ref_name: &str,
) -> Result<Url> {
    if !is_valid_skill_slug(slug)
        || !is_lower_hex_40(commit)
        || !is_safe_ref_text_basename(ref_name)
    {
        return Err("references 文件名未通过严格 ASCII 白名单校验。".into());
    }
    let mut url =
        Url::parse("https://api.github.com/").map_err(|_| "固定基址无效。".to_string())?;
    push_github_contents_segments(&mut url, source)?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "固定基址不可分段。".to_string())?;
        segs.push(slug).push("references").push(ref_name);
    }
    url.query_pairs_mut().append_pair("ref", commit);
    Ok(url)
}

// ---------------------------------------------------------------------------
// GitHub listing & content verification
// ---------------------------------------------------------------------------

struct FileMeta {
    name: String,
    rel_path: String,
    sha: String,
    size: u64,
}

impl FileMeta {
    fn rel_path(&self) -> String {
        self.rel_path.clone()
    }
}

fn parse_dir_common_fields<'a>(v: &'a Value) -> Result<&'a Map<String, Value>> {
    let obj = v
        .as_object()
        .ok_or_else(|| "目录条目不是对象。".to_string())?;
    if has_submodule_or_target(obj) {
        return Err("目录条目包含 submodule/target，拒绝整包。".into());
    }
    Ok(obj)
}

fn parse_file_meta_entry(
    obj: &Map<String, Value>,
    expected_path: &str,
    rel_path: &str,
) -> Result<FileMeta> {
    if obj.get("type").and_then(Value::as_str) != Some("file") {
        return Err("包内非普通文件类型（拒绝 symlink/目录/子模块）。".into());
    }
    if obj.get("path").and_then(Value::as_str) != Some(expected_path) {
        return Err("目录条目 path 与固定路径不一致。".into());
    }
    let sha = obj
        .get("sha")
        .and_then(Value::as_str)
        .ok_or_else(|| "目录条目缺少 sha。".to_string())?;
    if !is_lower_hex_40(sha) {
        return Err("目录条目 sha 不是 40 位小写 hex。".into());
    }
    let size = obj
        .get("size")
        .and_then(Value::as_u64)
        .ok_or_else(|| "目录条目缺少合法 size。".to_string())?;
    if size > MAX_FILE_BYTES as u64 {
        return Err("单文件超过 128KiB 上限。".into());
    }
    Ok(FileMeta {
        name: rel_path.rsplit('/').next().unwrap_or("").to_string(),
        rel_path: rel_path.to_string(),
        sha: sha.to_string(),
        size,
    })
}

enum RootManifestOutcome {
    MissingOrMultipleLicense {
        multiple: bool,
    },
    Manifest {
        skill_md: FileMeta,
        license: FileMeta,
        optional_root: Vec<FileMeta>,
        refs_dir: Option<FileMeta>,
    },
}

fn parse_root_manifest(v: &Value, skill_dir_path: &str) -> Result<RootManifestOutcome> {
    let arr = v
        .as_array()
        .ok_or_else(|| "技能目录元数据响应不是数组。".to_string())?;
    if arr.len() > MAX_PACKAGE_ITEMS {
        return Err("技能根目录条目超过数量上限。".into());
    }
    let mut seen: HashSet<String> = HashSet::new();
    let mut skill_md: Option<FileMeta> = None;
    let mut licenses: Vec<FileMeta> = Vec::new();
    let mut optional_root: Vec<FileMeta> = Vec::new();
    let mut refs_dir: Option<FileMeta> = None;

    for entry in arr {
        let obj = parse_dir_common_fields(entry)?;
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "目录条目缺少 name。".to_string())?;
        if name.starts_with('.') || name.contains('/') || name.contains('\\') || name.contains("..")
        {
            return Err("目录条目名称存在隐藏点/路径逃逸。".into());
        }
        if !seen.insert(name.to_string()) {
            return Err("技能目录存在重复 name。".into());
        }
        let expected_path = format!("{skill_dir_path}/{name}");
        if name == "references" {
            if obj.get("type").and_then(Value::as_str) != Some("dir")
                || obj.get("path").and_then(Value::as_str) != Some(expected_path.as_str())
            {
                return Err("references 条目不是合法普通目录或 path 不一致。".into());
            }
            let sha = obj
                .get("sha")
                .and_then(Value::as_str)
                .filter(|s| is_lower_hex_40(s))
                .ok_or_else(|| "references 目录 sha 不合法。".to_string())?;
            refs_dir = Some(FileMeta {
                name: name.to_string(),
                rel_path: "references".to_string(),
                sha: sha.to_string(),
                size: 0,
            });
            continue;
        }
        if !is_allowed_package_root_file(name) {
            // Any script, binary, unknown file or unknown directory blocks whole package.
            return Err("技能包包含白名单之外的文件/脚本/未知目录，整包阻断。".into());
        }
        let meta = parse_file_meta_entry(obj, &expected_path, name)?;
        if name == "SKILL.md" {
            skill_md = Some(meta);
        } else if is_license_file_name(name) {
            licenses.push(meta);
        } else if name == "README.md" {
            optional_root.push(meta);
        } else if name == "NOTICE" || name == "NOTICE.txt" {
            optional_root.push(meta);
        }
    }

    if licenses.len() > 1 {
        return Ok(RootManifestOutcome::MissingOrMultipleLicense { multiple: true });
    }
    if optional_root
        .iter()
        .filter(|f| f.name.starts_with("NOTICE"))
        .count()
        > 1
    {
        return Err("NOTICE 与 NOTICE.txt 同时存在多份，阻断整包。".into());
    }
    let skill_md = skill_md.ok_or_else(|| "技能目录缺少唯一普通 SKILL.md 文件。".to_string())?;
    let Some(license) = licenses.pop() else {
        return Ok(RootManifestOutcome::MissingOrMultipleLicense { multiple: false });
    };
    Ok(RootManifestOutcome::Manifest {
        skill_md,
        license,
        optional_root,
        refs_dir,
    })
}

fn parse_refs_manifest(
    v: &Value,
    skill_dir_path: &str,
    current_file_count: usize,
) -> Result<Vec<FileMeta>> {
    let arr = v
        .as_array()
        .ok_or_else(|| "references 目录响应不是数组。".to_string())?;
    if arr.len() > MAX_PACKAGE_ITEMS
        || current_file_count.saturating_add(arr.len()) > MAX_PACKAGE_ITEMS
    {
        return Err("references 文件数量超过整包 24 项上限。".into());
    }
    let mut seen: HashSet<String> = HashSet::new();
    let mut seen_fold: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let obj = parse_dir_common_fields(entry)?;
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "references 条目缺少 name。".to_string())?;
        if !is_safe_ref_text_basename(name) {
            return Err("references 文件名不符合安全 ASCII *.md/*.txt 规则。".into());
        }
        if !seen.insert(name.to_string()) {
            return Err("references 目录存在重复文件名。".into());
        }
        if !seen_fold.insert(name.to_ascii_lowercase()) {
            return Err("references 目录存在大小写折叠后重复的文件名（Windows 冲突）。".into());
        }
        let expected_path = format!("{skill_dir_path}/references/{name}");
        out.push(parse_file_meta_entry(
            obj,
            &expected_path,
            &format!("references/{name}"),
        )?);
    }
    Ok(out)
}

fn decode_package_file(value: &Value, expected_path: &str, meta: &FileMeta) -> Result<String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "文件内容响应不是对象。".to_string())?;
    if obj.get("type").and_then(Value::as_str) != Some("file") || has_submodule_or_target(obj) {
        return Err("文件内容不是普通文件（拒绝 symlink/submodule）。".into());
    }
    if obj.get("path").and_then(Value::as_str) != Some(expected_path) {
        return Err("内容响应 path 与目录元数据路径不一致。".into());
    }
    let sha = obj
        .get("sha")
        .and_then(Value::as_str)
        .ok_or_else(|| "内容响应缺少 sha。".to_string())?;
    if sha != meta.sha || !is_lower_hex_40(sha) {
        return Err("文件内容响应 sha 与目录记录不一致。".into());
    }
    let size = obj
        .get("size")
        .and_then(Value::as_u64)
        .ok_or_else(|| "内容响应缺少 size。".to_string())?;
    if size != meta.size || size > MAX_FILE_BYTES as u64 {
        return Err("文件内容 size 与目录记录不一致或超限。".into());
    }
    if obj.get("encoding").and_then(Value::as_str) != Some("base64") {
        return Err("文件内容编码不是 base64。".into());
    }
    let content = obj
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| "文件内容缺少 content。".to_string())?;
    let bytes = if meta.size == 0 {
        if !content.trim().is_empty() {
            return Err("声明为空的文件包含非空内容。".into());
        }
        Vec::new()
    } else {
        decode_base64_bounded(content, MAX_FILE_BYTES)?
    };
    if bytes.len() as u64 != size || bytes.len() > MAX_FILE_BYTES {
        return Err("base64 解码后字节长度与 size 不匹配。".into());
    }
    let text = String::from_utf8(bytes).map_err(|_| "文件内容不是有效 UTF-8。".to_string())?;
    license::validate_plain_text(&text, MAX_FILE_BYTES)?;
    Ok(text)
}

impl MarketOnlineService {
    fn fetch_pkg_json(&self, url: &Url) -> Result<Value> {
        validate_outbound_url(url).map_err(|e| e.safe_message())?;
        self.fetch_json(url)
    }

    fn fetch_pkg_text(
        &self,
        url: &Url,
        expected_path: &str,
        meta: &FileMeta,
        running_total: &mut u64,
    ) -> Result<PackageFile> {
        let value = self.fetch_pkg_json(url)?;
        let text = decode_package_file(&value, expected_path, meta)?;
        let bytes = text.len() as u64;
        *running_total = running_total.saturating_add(bytes);
        if *running_total > MAX_TOTAL_BYTES as u64 {
            return Err("包内文本总字节数超过 512KiB 上限。".into());
        }
        Ok(PackageFile {
            path: meta.rel_path(),
            size: bytes,
            sha256: sha256_hex(text.as_bytes()),
            text,
        })
    }
}

// ---------------------------------------------------------------------------
// Independent SQLite persistence (read-only for list/read; CAS for confirm/remove)
// ---------------------------------------------------------------------------

struct StoredRow {
    id: String,
    source: String,
    origin: String,
    kind: String,
    name: String,
    display_name: String,
    version: String,
    version_kind: String,
    artifact_digest: String,
    license_id: Option<String>,
    status: String,
    file_count: u64,
    total_bytes: u64,
    current_state: String,
    recorded_at: String,
    payload_json: String,
}

impl StoredRow {
    fn to_stored_json(&self) -> Value {
        json!({
            "id": self.id,
            "source": self.source,
            "origin": self.origin,
            "kind": self.kind,
            "name": self.name,
            "displayName": self.display_name,
            "version": self.version,
            "versionKind": self.version_kind,
            "artifactDigest": self.artifact_digest,
            "licenseId": self.license_id,
            "status": self.status,
            "fileCount": self.file_count,
            "totalBytes": self.total_bytes,
            "currentState": self.current_state,
            "recordedAt": self.recorded_at,
        })
    }
}

fn row_from_sql(r: &rusqlite::Row<'_>) -> rusqlite::Result<StoredRow> {
    let fc: i64 = r.get(11)?;
    let tb: i64 = r.get(12)?;
    Ok(StoredRow {
        id: r.get(0)?,
        source: r.get(1)?,
        origin: r.get(2)?,
        kind: r.get(3)?,
        name: r.get(4)?,
        display_name: r.get(5)?,
        version: r.get(6)?,
        version_kind: r.get(7)?,
        artifact_digest: r.get(8)?,
        license_id: r.get(9)?,
        status: r.get(10)?,
        file_count: if fc < 0 { u64::MAX } else { fc as u64 },
        total_bytes: if tb < 0 { u64::MAX } else { tb as u64 },
        current_state: r.get(13)?,
        recorded_at: r.get(14)?,
        payload_json: r.get(15)?,
    })
}

fn db_err<E: std::fmt::Display>(e: E) -> String {
    format!("在线隔离存储数据库操作失败：{e}")
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool> {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
        params![name],
        |_| Ok(()),
    )
    .optional()
    .map(|r| r.is_some())
    .map_err(db_err)
}

fn load_epoch(conn: &Connection) -> Result<u64> {
    if !table_exists(conn, "online_package_meta")? {
        return Ok(0);
    }
    let v: Option<i64> = conn
        .query_row(
            "SELECT value FROM online_package_meta WHERE key = 'epoch'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_err)?;
    Ok(v.unwrap_or(0).max(0) as u64)
}

fn bump_epoch(conn: &Connection) -> Result<u64> {
    conn.execute(
        "INSERT INTO online_package_meta (key, value) VALUES ('epoch', 1) \
         ON CONFLICT(key) DO UPDATE SET value = value + 1",
        [],
    )
    .map_err(db_err)?;
    load_epoch(conn)
}

fn open_db_readonly(path: &Path) -> Result<Connection> {
    let conn =
        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(db_err)?;
    conn.busy_timeout(Duration::from_millis(2000))
        .map_err(db_err)?;
    Ok(conn)
}

fn query_row_by_id(conn: &Connection, id: &str) -> Result<Option<StoredRow>> {
    if !table_exists(conn, "online_package_records")? {
        return Ok(None);
    }
    conn.query_row(
        &format!("SELECT {ROW_COLS} FROM online_package_records WHERE id = ?1"),
        params![id],
        row_from_sql,
    )
    .optional()
    .map_err(db_err)
}

fn valid_transport_labels(v: &Value) -> bool {
    let Some(arr) = v.as_array() else {
        return false;
    };
    if arr.len() > 8 {
        return false;
    }
    let mut seen = HashSet::new();
    for item in arr {
        let Some(s) = item.as_str() else {
            return false;
        };
        if !matches!(s, "stdio" | "streamable-http" | "sse") || !seen.insert(s) {
            return false;
        }
    }
    true
}

fn valid_rel_file_path(path: &str) -> bool {
    if is_allowed_package_root_file(path) {
        return true;
    }
    if let Some(name) = path.strip_prefix("references/") {
        return !name.contains('/') && is_safe_ref_text_basename(name);
    }
    false
}

fn verify_common_file_entries(files: &[PackageFile]) -> Result<()> {
    if files.is_empty() || files.len() > MAX_PACKAGE_ITEMS {
        return Err("文件数量超出允许范围。".into());
    }
    let mut seen_exact: HashSet<&str> = HashSet::with_capacity(files.len());
    let mut seen_fold: HashSet<String> = HashSet::with_capacity(files.len());
    let mut total: u64 = 0;
    for pf in files {
        if !valid_rel_file_path(&pf.path)
            || pf.size != pf.text.len() as u64
            || pf.size > MAX_FILE_BYTES as u64
            || !is_lower_hex_64(&pf.sha256)
            || pf.sha256 != sha256_hex(pf.text.as_bytes())
        {
            return Err("文件哈希/大小/路径自校验失败。".into());
        }
        license::validate_plain_text(&pf.text, MAX_FILE_BYTES)?;
        if !seen_exact.insert(pf.path.as_str()) {
            return Err("文件集合存在重复路径。".into());
        }
        if !seen_fold.insert(pf.path.to_ascii_lowercase()) {
            return Err("文件集合存在大小写折叠后重复路径（Windows 冲突）。".into());
        }
        total = total.saturating_add(pf.size);
        if total > MAX_TOTAL_BYTES as u64 {
            return Err("文件总字节数超过上限。".into());
        }
    }
    Ok(())
}

/// Pure re-verification shared by PreparedPackage self-check and stored row readback:
/// re-derives licenseId from the single full original LICENSE text and re-checks
/// strict SKILL.md frontmatter name/description/license consistency. No network.
fn verify_skill_files_license_frontmatter(
    files: &[PackageFile],
    expected_name: &str,
    expected_license_id: Option<&str>,
) -> Result<()> {
    verify_common_file_entries(files)?;
    if !is_valid_skill_slug(expected_name)
        || !matches!(expected_license_id, Some("Apache-2.0" | "MIT"))
    {
        return Err("Skill 名称 slug 或许可标识不合法。".into());
    }
    let has_skill = files.iter().filter(|f| f.path == "SKILL.md").count();
    let lic_files: Vec<&PackageFile> = files
        .iter()
        .filter(|f| is_license_file_name(&f.path))
        .collect();
    let readme_count = files.iter().filter(|f| f.path == "README.md").count();
    let notice_count = files
        .iter()
        .filter(|f| f.path == "NOTICE" || f.path == "NOTICE.txt")
        .count();
    if has_skill != 1 || lic_files.len() != 1 || readme_count > 1 || notice_count > 1 {
        return Err("Skill 文件集合缺少唯一 SKILL.md 或唯一原 LICENSE，或可选文件重复。".into());
    }
    let skill_file = files.iter().find(|f| f.path == "SKILL.md").unwrap();
    let lic_file = lic_files[0];
    let derived_id = license::verify_license_text(&lic_file.text)
        .ok_or_else(|| "LICENSE 原文未通过完整 Apache-2.0 或保守 MIT 模板机械核验。".to_string())?;
    if Some(derived_id) != expected_license_id {
        return Err("LICENSE 原文核验得出的许可标识与记录 licenseId 不一致。".into());
    }
    let fm = license::verify_skill_frontmatter_strict(&skill_file.text, expected_name)?;
    license::check_frontmatter_license_consistency(
        fm.license.as_deref(),
        derived_id,
        &lic_file.path,
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn verify_mcp_declaration_common(
    src: Source,
    name: &str,
    version: &str,
    decl_val: &Value,
) -> Result<()> {
    if src != Source::McpRegistry
        || !is_valid_registry_name(name)
        || !is_valid_registry_version(version)
    {
        return Err("MCP 声明来源/名称/版本不合法。".into());
    }
    let Some(decl) = decl_val.as_object() else {
        return Err("MCP declaration 缺失。".into());
    };
    let keys = [
        "name",
        "version",
        "status",
        "transportLabels",
        "publisher",
        "description",
    ];
    if decl.len() != 6 || !keys.iter().all(|k| decl.contains_key(*k)) {
        return Err("MCP declaration 字段集合异常。".into());
    }
    if decl.get("name").and_then(Value::as_str) != Some(name)
        || decl.get("version").and_then(Value::as_str) != Some(version)
        || decl.get("status").and_then(Value::as_str) != Some("active")
        || !valid_transport_labels(&decl["transportLabels"])
    {
        return Err("MCP declaration 内容不一致。".into());
    }
    if let Some(p) = decl.get("publisher") {
        if !p.is_null()
            && p.as_str()
                .is_none_or(|s| s.len() > 128 || s.chars().any(char::is_control))
        {
            return Err("MCP publisher 字段异常。".into());
        }
    }
    if decl
        .get("description")
        .and_then(Value::as_str)
        .is_none_or(|d| d.len() > 2000 || d.chars().any(|c| c.is_control() && c != ' '))
    {
        return Err("MCP description 字段异常。".into());
    }
    Ok(())
}

fn valid_current_state_strict(current_state: &str, id: &str, digest: &str) -> bool {
    let Some(rest) = current_state.strip_prefix('r') else {
        return false;
    };
    let Some((epoch_part, tail)) = rest.split_once(':') else {
        return false;
    };
    if epoch_part.is_empty() || !epoch_part.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Ok(epoch_num) = epoch_part.parse::<u64>() else {
        return false;
    };
    if epoch_num.to_string() != epoch_part {
        return false;
    }
    is_lower_hex_64(digest) && tail == format!("{id}:{digest}")
}

fn verify_row_integrity(row: &StoredRow) -> Result<(Vec<PackageFile>, Option<Value>)> {
    let src = Source::parse(&row.source)?;
    if row.origin != src.origin() || !is_lower_hex_64(&row.artifact_digest) {
        return Err("存储记录来源 origin 或摘要格式异常（可能被篡改）。".into());
    }
    if row.id != expected_stored_id(src, &row.name) {
        return Err("存储记录 id 与 source+name 确定性 id 不一致。".into());
    }
    if !valid_current_state_strict(&row.current_state, &row.id, &row.artifact_digest) {
        return Err("存储记录 currentState 格式不合法（非规范 r数字:id:digest）。".into());
    }
    let payload: Value = serde_json::from_str(&row.payload_json)
        .map_err(|_| "存储 payload_json 损坏。".to_string())?;
    let obj = payload
        .as_object()
        .ok_or_else(|| "存储 payload_json 不是对象。".to_string())?;
    if obj.len() != 2 || !obj.contains_key("files") || !obj.contains_key("declaration") {
        return Err("存储 payload_json 字段集合异常。".into());
    }
    let arr = obj["files"]
        .as_array()
        .ok_or_else(|| "存储 files 不是数组。".to_string())?;
    if arr.len() > MAX_PACKAGE_ITEMS {
        return Err("存储文件数量超过上限。".into());
    }
    let mut files = Vec::with_capacity(arr.len());
    for f in arr {
        files.push(PackageFile::from_json(f)?);
    }
    if total_file_bytes(&files) != row.total_bytes
        || files.len() as u64 != row.file_count
        || row.total_bytes > MAX_TOTAL_BYTES as u64
    {
        return Err("存储文件计数或总字节数不一致。".into());
    }
    let decl_val = obj["declaration"].clone();

    match row.kind.as_str() {
        "skill" => {
            if !src.is_skill()
                || row.version_kind != "git-commit"
                || row.status != "isolated-skill"
                || !is_lower_hex_40(&row.version)
                || !decl_val.is_null()
            {
                return Err("Skill 存储记录状态/版本字段不一致。".into());
            }
            verify_skill_files_license_frontmatter(&files, &row.name, row.license_id.as_deref())?;
            if skill_package_digest(src, &row.name, &row.version, &files) != row.artifact_digest {
                return Err("存储 Skill 整包摘要不匹配（拒绝返回篡改数据）。".into());
            }
            Ok((files, None))
        }
        "mcp" => {
            if src != Source::McpRegistry
                || row.version_kind != "registry-version"
                || row.status != "unconnected-mcp"
                || row.license_id.is_some()
                || !files.is_empty()
            {
                return Err("MCP 存储记录元数据不一致。".into());
            }
            verify_mcp_declaration_common(src, &row.name, &row.version, &decl_val)?;
            if mcp_decl_digest(src, &row.name, &row.version, &decl_val) != row.artifact_digest {
                return Err("MCP 声明摘要不匹配（拒绝返回篡改数据）。".into());
            }
            Ok((Vec::new(), Some(decl_val)))
        }
        _ => Err("存储 kind 字段未知。".into()),
    }
}

struct ExistingMeta {
    version: String,
    artifact_digest: String,
}

fn read_prepare_expected_and_existing(
    workspace: &Path,
    id: &str,
) -> Result<(String, Option<ExistingMeta>)> {
    let path = online_package_db_path(workspace);
    if !path.is_file() {
        return Ok((expected_absent_state(0, id), None));
    }
    let mut conn = open_db_readonly(&path)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Deferred)
        .map_err(db_err)?;
    let epoch = load_epoch(&tx)?;
    if !table_exists(&tx, "online_package_records")? {
        return Ok((expected_absent_state(epoch, id), None));
    }
    let found: Option<(String, String, String)> = tx
        .query_row(
            "SELECT version, artifact_digest, current_state FROM online_package_records WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(db_err)?;
    match found {
        Some((version, artifact_digest, current_state)) => Ok((
            current_state,
            Some(ExistingMeta {
                version,
                artifact_digest,
            }),
        )),
        None => Ok((expected_absent_state(epoch, id), None)),
    }
}

fn make_envelope(svc: &MarketOnlineService, src: Source, review: Value) -> Value {
    json!({
        "ok": true,
        "source": src.as_str(),
        "origin": src.origin(),
        "dataMode": svc.package_data_mode_str(),
        "review": review,
    })
}

fn make_review_value(
    entry_key: &str,
    kind: &str,
    name: &str,
    display_name: &str,
    version: &str,
    version_kind: &str,
    license_id: Option<&str>,
    license_status: &str,
    eligible: bool,
    reason: &str,
    artifact_digest: Option<&str>,
    files: Value,
    declaration: Value,
    expected_state: &str,
    review_token: Option<&str>,
    action: &str,
) -> Value {
    json!({
        "entryKey": entry_key,
        "kind": kind,
        "name": name,
        "displayName": display_name,
        "version": version,
        "versionKind": version_kind,
        "licenseId": license_id,
        "licenseStatus": license_status,
        "eligible": eligible,
        "reason": reason,
        "artifactDigest": artifact_digest,
        "files": files,
        "declaration": declaration,
        "expectedState": expected_state,
        "reviewToken": review_token,
        "expiresInSec": REVIEW_TTL_SECS,
        "action": action,
    })
}

fn build_token_entry(
    entry_key: &str,
    scope: &str,
    data_mode: &'static str,
    expected_state: &str,
    action: &'static str,
    pkg: PreparedPackage,
) -> PackageTokenEntry {
    PackageTokenEntry {
        token: String::new(),
        scope_hash: scope.to_string(),
        source_str: pkg.source.as_str().to_string(),
        data_mode,
        entry_key: entry_key.to_string(),
        id: expected_stored_id(pkg.source, &pkg.name),
        expected_state: expected_state.to_string(),
        action,
        package: pkg,
        expires_at: Instant::now(),
    }
}

impl MarketOnlineService {
    #[allow(dead_code)] // used only by the manually authorized #[ignore] public review smoke
    pub(crate) fn for_public_smoke_tests() -> Result<Self> {
        super::default_transport()
            .map(|t| Self::new(t, super::DataMode::Public))
            .map_err(|e| e.safe_message())
    }
}

impl MarketOnlineService {
    #[allow(dead_code)] // exercised by the isolated harness crate
    pub(crate) fn package_dispatch(
        &self,
        workspace: &Path,
        action: &str,
        payload: &Value,
    ) -> Result<Value> {
        match action {
            "market_online_package_prepare" => self.package_prepare(workspace, payload),
            "market_online_package_confirm" => self.package_confirm(workspace, payload),
            "market_online_package_revoke" => self.package_revoke(workspace, payload),
            "market_online_package_list" => self.package_list(workspace, payload),
            "market_online_package_read" => self.package_read(workspace, payload),
            "market_online_package_remove" => self.package_remove(workspace, payload),
            _ => Err("不支持的在线包隔离操作。".into()),
        }
    }

    fn blocked_skill_review(
        &self,
        src: Source,
        entry_key: &str,
        entry: &ItemData,
        workspace: &Path,
        license_status: &str,
        license_id: Option<&str>,
        reason: &str,
    ) -> Result<Value> {
        let id = expected_stored_id(src, &entry.name);
        let (live_expected, _) = read_prepare_expected_and_existing(workspace, &id)?;
        let review = make_review_value(
            entry_key,
            "skill",
            &entry.name,
            &entry.display_name,
            &entry.version,
            "git-commit",
            license_id,
            license_status,
            false,
            reason,
            None,
            json!([]),
            Value::Null,
            &live_expected,
            None,
            "blocked",
        );
        Ok(make_envelope(self, src, review))
    }

    fn finish_eligible_review(
        &self,
        workspace: &Path,
        scope: &str,
        entry_key: &str,
        pkg: PreparedPackage,
        license_status: &str,
        install_action: &'static str,
        replace_action: &'static str,
    ) -> Result<Value> {
        let src = pkg.source;
        let kind = pkg.kind;
        let name = pkg.name.clone();
        let display_name = pkg.display_name.clone();
        let version = pkg.version.clone();
        let version_kind = pkg.version_kind;
        let license_id = pkg.license_id;
        let artifact_digest = pkg.artifact_digest.clone();
        let id = expected_stored_id(src, &name);
        let (live_expected, existing) = read_prepare_expected_and_existing(workspace, &id)?;

        let mut action = install_action;
        let mut eligible = true;
        let mut issue_token = true;
        let mut reason = if kind == "skill" {
            "许可与 frontmatter 已机械核验；仅准备隔离文本包，确认后仅写入独立 SQLite（不安装到 skills/、不运行、不注入模型）。"
        } else {
            "官方 active 状态已再次确认；仅登记去 URL/命令/环境变量后的公开声明（非安装、不连接任何 MCP 服务）。"
        };

        if let Some(ex) = existing {
            if ex.version == pkg.version && ex.artifact_digest == pkg.artifact_digest {
                action = "current";
                eligible = false;
                issue_token = false;
                reason = "本机已存在相同版本与相同摘要的记录，当前无需重复写入（无令牌）。";
            } else if ex.version == pkg.version {
                action = "blocked";
                eligible = false;
                issue_token = false;
                reason = "检测到同版本但摘要不同（上游内容在同一版本标识下发生变化），拒绝替换且不发令牌。";
            } else {
                action = replace_action;
                reason =
                    "本机存在不同版本的隔离记录；仅在明确确认后原子替换，失败自动回滚保留旧内容。";
            }
        }

        let files_json = if action == "blocked" {
            json!([])
        } else {
            pkg.files_json()
        };
        let decl_json = if action == "blocked" && kind == "skill" {
            Value::Null
        } else {
            pkg.decl_json()
        };
        let out_digest = if action == "blocked" {
            None
        } else {
            Some(artifact_digest.as_str())
        };

        let token_opt = if issue_token {
            let now = self.now();
            let mut store = self
                .package_tokens
                .lock()
                .map_err(|_| "审阅令牌内存存储锁异常。".to_string())?;
            let data_mode = self.package_data_mode_str();
            let token = store.issue(
                build_token_entry(entry_key, scope, data_mode, &live_expected, action, pkg),
                now,
            );
            Some(token)
        } else {
            None
        };

        let review = make_review_value(
            entry_key,
            kind,
            &name,
            &display_name,
            &version,
            version_kind,
            license_id,
            license_status,
            eligible,
            reason,
            out_digest,
            files_json,
            decl_json,
            &live_expected,
            token_opt.as_deref(),
            action,
        );
        Ok(make_envelope(self, src, review))
    }

    pub(crate) fn package_prepare(&self, workspace: &Path, payload: &Value) -> Result<Value> {
        let map = validate_keys(
            payload,
            &[
                "source",
                "catalogToken",
                "entryKey",
                "version",
                "confirmedPublicFetch",
            ],
        )?;
        if map.get("confirmedPublicFetch") != Some(&Value::Bool(true)) {
            return Err("必须显式传入 confirmedPublicFetch:true。".into());
        }
        let src = Source::parse(req_str(map, "source", 32)?)?;
        let catalog_token = req_str(map, "catalogToken", 64)?;
        let entry_key = req_str(map, "entryKey", 64)?;
        let version = req_str(map, "version", 128)?;
        if !valid_token(catalog_token, "cat_") || !valid_token(entry_key, "ent_") {
            return Err("目录令牌或条目令牌格式不合法。".into());
        }
        let (scope, entry) =
            self.bound_entry_for_package(workspace, src, catalog_token, entry_key, version)?;

        if entry.kind == "mcp" {
            if src != Source::McpRegistry || !is_valid_registry_name(&entry.name) {
                return Err("MCP 条目来源或名称不合法。".into());
            }
            let detail_url = registry_detail_url(&entry.name, &entry.version)?;
            let detail_val = self.fetch_pkg_json(&detail_url)?;
            let detail = parse_registry_detail_value(&detail_val, &entry.name, &entry.version)?;
            let declaration = json!({
                "name": detail.name,
                "version": detail.version,
                "status": detail.status,
                "transportLabels": detail.transport_labels,
                "publisher": detail.publisher,
                "description": detail.description,
            });
            if detail.status != "active" {
                let id = expected_stored_id(src, &detail.name);
                let (live_expected, _) = read_prepare_expected_and_existing(workspace, &id)?;
                let reason = match detail.status {
                    "deprecated" => {
                        "该精确 Registry 版本官方状态为 deprecated，不登记（非 active）。"
                    }
                    "deleted" => "该精确 Registry 版本官方状态为 deleted，不登记。",
                    _ => "该精确 Registry 版本缺少明确 active 状态（unverified），不登记。",
                };
                let review = make_review_value(
                    entry_key,
                    "mcp",
                    &detail.name,
                    &detail.display_name,
                    &detail.version,
                    "registry-version",
                    None,
                    "not-applicable",
                    false,
                    reason,
                    None,
                    json!([]),
                    declaration,
                    &live_expected,
                    None,
                    "blocked",
                );
                return Ok(make_envelope(self, src, review));
            }

            let artifact_digest = mcp_decl_digest(src, &detail.name, &detail.version, &declaration);
            let pkg = PreparedPackage {
                source: src,
                kind: "mcp",
                name: detail.name.clone(),
                display_name: detail.display_name.clone(),
                version: detail.version.clone(),
                version_kind: "registry-version",
                license_id: None,
                artifact_digest,
                files: Vec::new(),
                declaration: Some(declaration),
            };
            return self.finish_eligible_review(
                workspace,
                &scope,
                entry_key,
                pkg,
                "not-applicable",
                "register-unconnected",
                "replace-declaration",
            );
        }

        // Skill flow.
        if !src.is_skill() || !is_valid_skill_slug(&entry.name) || !is_lower_hex_40(&entry.version)
        {
            return Err("技能条目名称、来源或 commit 版本不合法。".into());
        }
        let skill_dir_path = format!("{}/{}", src.skills_prefix(), entry.name);
        let dir_url = github_skill_dir_url(src, &entry.name, &entry.version)?;
        let dir_val = self.fetch_pkg_json(&dir_url)?;

        let root = match parse_root_manifest(&dir_val, &skill_dir_path)? {
            RootManifestOutcome::MissingOrMultipleLicense { multiple } => {
                let reason = if multiple {
                    "技能目录存在多份 LICENSE 文件，许可来源不唯一，整包阻断且未下载其它包文本。"
                } else {
                    "技能目录缺少唯一 LICENSE / LICENSE.txt / LICENSE.md 原许可文件（许可 unknown），不下载其它包文本、不发放确认令牌。"
                };
                return self.blocked_skill_review(
                    src, entry_key, &entry, workspace, "unknown", None, reason,
                );
            }
            RootManifestOutcome::Manifest {
                skill_md,
                license,
                optional_root,
                refs_dir,
            } => (skill_md, license, optional_root, refs_dir),
        };
        let (skill_md_meta, license_meta, mut optional_root, refs_dir) = root;

        // Fetch ONLY the unique license text first: if license fails, no other package texts are downloaded.
        let mut running_total: u64 = 0;
        let lic_url = github_pkg_file_url(src, &entry.name, &entry.version, &license_meta.name)?;
        let lic_file = self.fetch_pkg_text(
            &lic_url,
            &format!("{skill_dir_path}/{}", license_meta.name),
            &license_meta,
            &mut running_total,
        )?;
        let Some(license_id) = license::verify_license_text(&lic_file.text) else {
            return self.blocked_skill_review(
                src,
                entry_key,
                &entry,
                workspace,
                "incompatible",
                None,
                "原始 LICENSE 文本未能完整匹配规范 Apache-2.0 或标准 MIT 模板（存在自定义/其他/不完整条款或无法确认），阻断且不下载其它包文本。",
            );
        };

        let skill_url = github_pkg_file_url(src, &entry.name, &entry.version, "SKILL.md")?;
        let skill_file = self.fetch_pkg_text(
            &skill_url,
            &format!("{skill_dir_path}/SKILL.md"),
            &skill_md_meta,
            &mut running_total,
        )?;
        let fm = match license::verify_skill_frontmatter_strict(&skill_file.text, &entry.name) {
            Ok(fm) => fm,
            Err(_) => {
                return self.blocked_skill_review(
                    src,
                    entry_key,
                    &entry,
                    workspace,
                    "allowlisted",
                    Some(license_id),
                    "SKILL.md frontmatter 不唯一、name/description 不合规或含复杂 YAML，整包阻断。",
                );
            }
        };
        if license::check_frontmatter_license_consistency(
            fm.license.as_deref(),
            license_id,
            &license_meta.name,
        )
        .is_err()
        {
            return self.blocked_skill_review(
                src,
                entry_key,
                &entry,
                workspace,
                "incompatible",
                None,
                "frontmatter license 显式声明与已核实的原许可文件不一致或指向复杂，整包阻断。",
            );
        }

        let mut files: Vec<PackageFile> = Vec::with_capacity(MAX_PACKAGE_ITEMS);
        files.push(lic_file);
        files.push(skill_file);
        optional_root.sort_by(|a, b| a.name.cmp(&b.name));
        for fmeta in &optional_root {
            let url = github_pkg_file_url(src, &entry.name, &entry.version, &fmeta.name)?;
            files.push(self.fetch_pkg_text(
                &url,
                &format!("{skill_dir_path}/{}", fmeta.name),
                fmeta,
                &mut running_total,
            )?);
        }

        if let Some(_refs_meta) = refs_dir {
            let refs_url = github_pkg_refs_dir_url(src, &entry.name, &entry.version)?;
            let refs_val = self.fetch_pkg_json(&refs_url)?;
            let mut ref_metas = parse_refs_manifest(&refs_val, &skill_dir_path, files.len())?;
            ref_metas.sort_by(|a, b| a.name.cmp(&b.name));
            for fmeta in &ref_metas {
                let url = github_pkg_ref_file_url(src, &entry.name, &entry.version, &fmeta.name)?;
                files.push(self.fetch_pkg_text(
                    &url,
                    &format!("{skill_dir_path}/{}", fmeta.rel_path()),
                    fmeta,
                    &mut running_total,
                )?);
            }
        }

        if files.len() > MAX_PACKAGE_ITEMS || running_total > MAX_TOTAL_BYTES as u64 {
            return Err("整包文件数或总字节数超过上限。".into());
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        let artifact_digest = skill_package_digest(src, &entry.name, &entry.version, &files);
        let pkg = PreparedPackage {
            source: src,
            kind: "skill",
            name: entry.name.clone(),
            display_name: entry.display_name.clone(),
            version: entry.version.clone(),
            version_kind: "git-commit",
            license_id: Some(license_id),
            artifact_digest,
            files,
            declaration: None,
        };
        self.finish_eligible_review(
            workspace,
            &scope,
            entry_key,
            pkg,
            "allowlisted",
            "install-isolated",
            "replace-isolated",
        )
    }

    pub(crate) fn package_confirm(&self, workspace: &Path, payload: &Value) -> Result<Value> {
        let map = validate_keys(
            payload,
            &[
                "source",
                "entryKey",
                "version",
                "artifactDigest",
                "expectedState",
                "reviewToken",
                "confirmed",
            ],
        )?;
        if map.get("confirmed") != Some(&Value::Bool(true)) {
            return Err("必须显式传入 confirmed:true 才能确认写入隔离存储。".into());
        }
        let src = Source::parse(req_str(map, "source", 32)?)?;
        let entry_key = req_str(map, "entryKey", 64)?;
        let version = req_str(map, "version", 128)?;
        let artifact_digest = req_str(map, "artifactDigest", 64)?;
        let expected_state = req_str(map, "expectedState", 256)?;
        let review_token = req_str(map, "reviewToken", 64)?;
        if !valid_token(entry_key, "ent_")
            || !is_lower_hex_64(artifact_digest)
            || !valid_review_token(review_token)
        {
            return Err("confirm 参数格式不合法。".into());
        }

        let scope = scope_hash(workspace)?;
        // Consume one-time token first (no network, UI never supplies content).
        let entry = {
            let mut store = self
                .package_tokens
                .lock()
                .map_err(|_| "审阅令牌内存存储锁异常。".to_string())?;
            store.take(review_token, self.now())?
        };

        if entry.scope_hash != scope
            || entry.source_str != src.as_str()
            || entry.data_mode != self.package_data_mode_str()
            || entry.entry_key != entry_key
            || entry.package.version != version
            || entry.package.artifact_digest != artifact_digest
            || entry.expected_state != expected_state
            || !matches!(
                entry.action,
                "install-isolated"
                    | "register-unconnected"
                    | "replace-isolated"
                    | "replace-declaration"
            )
        {
            return Err(
                "reviewToken 与工作区/来源/版本/摘要/expectedState 绑定不匹配或动作不可写。".into(),
            );
        }
        entry.package.verify_self_integrity()?;
        let pkg = &entry.package;

        let db_path = online_package_db_path(workspace);
        let mut conn = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(db_err)?;
        conn.busy_timeout(Duration::from_millis(2000))
            .map_err(db_err)?;
        conn.execute_batch(SCHEMA_SQL).map_err(db_err)?;

        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_err)?;
        let existing = query_row_by_id(&tx, &entry.id)?;
        let epoch_now = load_epoch(&tx)?;
        let live_expected = match &existing {
            Some(r) => r.current_state.clone(),
            None => expected_absent_state(epoch_now, &entry.id),
        };
        if live_expected != expected_state {
            return Err("本地记录 expectedState 已变化（CAS 冲突/ABA 防护），未写入。".into());
        }
        if let Some(ex_row) = &existing {
            // Refuse to silently replace tampered/corrupt existing rows.
            verify_row_integrity(ex_row)?;
            if ex_row.version == pkg.version {
                return Err("同版本记录不能通过 replace 覆盖。".into());
            }
        }

        let next_epoch = bump_epoch(&tx)?;
        let new_current_state = row_current_state(next_epoch, &entry.id, &pkg.artifact_digest);
        let recorded_at = now_iso_utc();
        let payload_json = pkg.payload_json_string();
        let status = if pkg.kind == "skill" {
            "isolated-skill"
        } else {
            "unconnected-mcp"
        };
        let total_bytes = total_file_bytes(&pkg.files) as i64;
        let file_count = pkg.files.len() as i64;

        if existing.is_some() {
            let changed = tx
                .execute(
                    "UPDATE online_package_records SET \
                     display_name=?2, version=?3, version_kind=?4, artifact_digest=?5, license_id=?6, \
                     status=?7, file_count=?8, total_bytes=?9, current_state=?10, recorded_at=?11, payload_json=?12 \
                     WHERE id=?1 AND current_state=?13",
                    params![
                        entry.id,
                        pkg.display_name,
                        pkg.version,
                        pkg.version_kind,
                        pkg.artifact_digest,
                        pkg.license_id,
                        status,
                        file_count,
                        total_bytes,
                        new_current_state,
                        recorded_at,
                        payload_json,
                        expected_state,
                    ],
                )
                .map_err(db_err)?;
            if changed != 1 {
                return Err("原子 CAS 更新未命中当前状态，已回滚。".into());
            }
        } else {
            tx.execute(
                "INSERT INTO online_package_records (\
                 id, source, origin, kind, name, display_name, version, version_kind, artifact_digest, \
                 license_id, status, file_count, total_bytes, current_state, recorded_at, payload_json\
                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
                params![
                    entry.id,
                    pkg.source.as_str(),
                    pkg.source.origin(),
                    pkg.kind,
                    pkg.name,
                    pkg.display_name,
                    pkg.version,
                    pkg.version_kind,
                    pkg.artifact_digest,
                    pkg.license_id,
                    status,
                    file_count,
                    total_bytes,
                    new_current_state,
                    recorded_at,
                    payload_json,
                ],
            )
            .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)?;

        let row = StoredRow {
            id: entry.id.clone(),
            source: pkg.source.as_str().to_string(),
            origin: pkg.source.origin().to_string(),
            kind: pkg.kind.to_string(),
            name: pkg.name.clone(),
            display_name: pkg.display_name.clone(),
            version: pkg.version.clone(),
            version_kind: pkg.version_kind.to_string(),
            artifact_digest: pkg.artifact_digest.clone(),
            license_id: pkg.license_id.map(str::to_string),
            status: status.to_string(),
            file_count: file_count.max(0) as u64,
            total_bytes: total_bytes.max(0) as u64,
            current_state: new_current_state,
            recorded_at,
            payload_json,
        };
        Ok(json!({ "ok": true, "localOnly": true, "record": row.to_stored_json() }))
    }

    pub(crate) fn package_revoke(&self, workspace: &Path, payload: &Value) -> Result<Value> {
        let map = validate_keys(payload, &["source", "reviewToken"])?;
        let src = Source::parse(req_str(map, "source", 32)?)?;
        let review_token = req_str(map, "reviewToken", 64)?;
        if !valid_review_token(review_token) {
            return Ok(json!({ "ok": true, "revoked": false }));
        }
        let scope = scope_hash(workspace)?;
        let mut store = self
            .package_tokens
            .lock()
            .map_err(|_| "审阅令牌内存存储锁异常。".to_string())?;
        let revoked = store.revoke(review_token, &scope, src, self.now());
        Ok(json!({ "ok": true, "revoked": revoked }))
    }

    pub(crate) fn package_list(&self, workspace: &Path, payload: &Value) -> Result<Value> {
        validate_keys(payload, &[])?;
        let db_path = online_package_db_path(workspace);
        if !db_path.is_file() {
            return Ok(json!({ "ok": true, "localOnly": true, "items": [] }));
        }
        let mut conn = open_db_readonly(&db_path)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(db_err)?;
        if !table_exists(&tx, "online_package_records")? {
            drop(tx);
            return Ok(json!({ "ok": true, "localOnly": true, "items": [] }));
        }
        let mut stmt = tx
            .prepare(&format!(
                "SELECT {ROW_COLS} FROM online_package_records ORDER BY source, name LIMIT {}",
                MAX_DB_READ_LIMIT + 1
            ))
            .map_err(db_err)?;
        let mapped = stmt.query_map([], row_from_sql).map_err(db_err)?;
        let mut rows = Vec::new();
        for r in mapped {
            rows.push(r.map_err(db_err)?);
        }
        drop(stmt);
        if rows.len() as u32 > MAX_DB_READ_LIMIT {
            return Err("隔离存储记录数量超过读取上限。".into());
        }
        let mut items = Vec::with_capacity(rows.len());
        for row in &rows {
            verify_row_integrity(row)?;
            items.push(row.to_stored_json());
        }
        drop(tx);
        Ok(json!({ "ok": true, "localOnly": true, "items": items }))
    }

    pub(crate) fn package_read(&self, workspace: &Path, payload: &Value) -> Result<Value> {
        let map = validate_keys(payload, &["id", "expectedState"])?;
        let id = req_str(map, "id", 128)?;
        let expected_state = req_str(map, "expectedState", 256)?;
        let db_path = online_package_db_path(workspace);
        if !db_path.is_file() {
            return Err("隔离存储数据库不存在（未创建任何文件）。".into());
        }
        let mut conn = open_db_readonly(&db_path)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(db_err)?;
        let row = query_row_by_id(&tx, id)?.ok_or_else(|| "未找到指定隔离记录。".to_string())?;
        let (files, declaration) = verify_row_integrity(&row)?;
        if row.current_state != expected_state {
            return Err("expectedState 与当前记录状态不一致（记录已变更）。".into());
        }
        let record_json = row.to_stored_json();
        let files_json = files_as_json(&files);
        let decl_json = declaration.unwrap_or(Value::Null);
        drop(tx);
        Ok(json!({
            "ok": true,
            "localOnly": true,
            "record": record_json,
            "files": files_json,
            "declaration": decl_json,
        }))
    }

    pub(crate) fn package_remove(&self, workspace: &Path, payload: &Value) -> Result<Value> {
        let map = validate_keys(payload, &["id", "expectedState", "confirmed"])?;
        if map.get("confirmed") != Some(&Value::Bool(true)) {
            return Err("卸载/移除隔离记录必须显式 confirmed:true。".into());
        }
        let id = req_str(map, "id", 128)?;
        let expected_state = req_str(map, "expectedState", 256)?;
        let db_path = online_package_db_path(workspace);
        if !db_path.is_file() {
            return Err("隔离存储数据库不存在，无法移除。".into());
        }
        let mut conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(db_err)?;
        conn.busy_timeout(Duration::from_millis(2000))
            .map_err(db_err)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_err)?;
        let row = query_row_by_id(&tx, id)?.ok_or_else(|| "未找到指定隔离记录。".to_string())?;
        if row.current_state != expected_state {
            return Err("expectedState 与当前记录状态不一致（未移除）。".into());
        }
        let deleted = tx
            .execute(
                "DELETE FROM online_package_records WHERE id = ?1 AND current_state = ?2",
                params![id, expected_state],
            )
            .map_err(db_err)?;
        if deleted != 1 {
            return Err("原子移除未命中，已回滚。".into());
        }
        bump_epoch(&tx)?;
        tx.commit().map_err(db_err)?;
        Ok(json!({ "ok": true, "localOnly": true, "removedId": id }))
    }
}
