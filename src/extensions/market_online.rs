//! SM03-B1 — Safe, explicit opt-in online public extension directory (backend only).
//!
//! Scope:
//! - Only three fixed public sources (`mcp-registry`, `openai-skills`, `anthropic-skills`).
//! - GET-only, fixed official HTTPS hosts/paths, no redirects/proxy/auth/cookies.
//! - Pure in-memory, workspace+source isolated opaque tokens with bounded TTL.
//! - Never downloads, writes, installs, executes, or connects to extension endpoints.
//! - Production `dataMode` is always `public`; injected fixture service returns `fixture`.

#[path = "market_online_parse.rs"]
pub(crate) mod market_online_parse;
#[path = "market_online_transport.rs"]
pub mod market_online_transport;
#[path = "market_online_install.rs"]
pub(crate) mod market_online_install;

pub use market_online_transport::{HttpResponse, HttpTransport, TransportError};

use crate::{Result, storage::now_iso_utc};
use market_online_parse::{
    MAX_SKILL_MD_DECODED, clean_text, decode_github_file_text, is_valid_skill_slug,
    parse_github_commit_ref, parse_registry_detail_value, parse_registry_page_value,
    parse_skill_dir_files, parse_skill_directory_value, parse_skill_frontmatter,
};
use market_online_transport::{default_transport, is_lower_hex_40, parse_json_response};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use url::Url;
use uuid::Uuid;

const REGISTRY_ORIGIN: &str = "https://registry.modelcontextprotocol.io";
const OPENAI_ORIGIN: &str = "https://github.com/openai/skills";
const ANTHROPIC_ORIGIN: &str = "https://github.com/anthropics/skills";
const REGISTRY_API_BASE: &str = "https://registry.modelcontextprotocol.io/";
const GITHUB_API_BASE: &str = "https://api.github.com/";

const CATALOG_TTL: Duration = Duration::from_secs(300); // 5 minutes
const MAX_CATALOGS: usize = 32;
const MAX_CURSORS: usize = 256;
const MAX_CATALOG_ITEMS: usize = 1000; // bounded memory per catalog
const REGISTRY_PAGE_LIMIT: usize = 50;
const SKILL_PAGE_SIZE: usize = 50;
const MAX_PAGES: usize = 20; // never crawl whole registry

const ACTION_REFRESH: &str = "market_online_refresh";
const ACTION_NEXT: &str = "market_online_next";
const ACTION_PREVIEW: &str = "market_online_preview";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Source {
    McpRegistry,
    OpenAiSkills,
    AnthropicSkills,
}

impl Source {
    fn parse(s: &str) -> Result<Self> {
        match s {
            "mcp-registry" => Ok(Self::McpRegistry),
            "openai-skills" => Ok(Self::OpenAiSkills),
            "anthropic-skills" => Ok(Self::AnthropicSkills),
            _ => Err("source 不在允许的三个公开来源内。".into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::McpRegistry => "mcp-registry",
            Self::OpenAiSkills => "openai-skills",
            Self::AnthropicSkills => "anthropic-skills",
        }
    }

    fn origin(self) -> &'static str {
        match self {
            Self::McpRegistry => REGISTRY_ORIGIN,
            Self::OpenAiSkills => OPENAI_ORIGIN,
            Self::AnthropicSkills => ANTHROPIC_ORIGIN,
        }
    }

    fn github_owner(self) -> &'static str {
        match self {
            Self::OpenAiSkills => "openai",
            Self::AnthropicSkills => "anthropics",
            Self::McpRegistry => "",
        }
    }

    fn github_publisher(self) -> &'static str {
        match self {
            Self::OpenAiSkills => "openai",
            Self::AnthropicSkills => "anthropic",
            Self::McpRegistry => "",
        }
    }

    fn skills_prefix(self) -> &'static str {
        match self {
            Self::OpenAiSkills => "skills/.curated",
            Self::AnthropicSkills => "skills",
            Self::McpRegistry => "",
        }
    }

    fn is_skill(self) -> bool {
        !matches!(self, Self::McpRegistry)
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ItemData {
    pub entry_key: String,
    pub name: String,
    pub display_name: String,
    pub kind: &'static str,
    pub description: String,
    pub version: String,
    pub version_kind: &'static str,
    pub status: &'static str,
    pub license_status: &'static str,
    pub license_label: Option<String>,
    pub publisher: Option<String>,
    pub transport_labels: Vec<String>,
}

impl ItemData {
    fn to_json(&self) -> Value {
        json!({
            "entryKey": self.entry_key,
            "name": self.name,
            "displayName": self.display_name,
            "kind": self.kind,
            "description": self.description,
            "version": self.version,
            "versionKind": self.version_kind,
            "status": self.status,
            "licenseStatus": self.license_status,
            "licenseLabel": self.license_label,
            "publisher": self.publisher,
            "transportLabels": self.transport_labels,
        })
    }

    fn identity_key(&self) -> String {
        format!("{}\u{1f}{}", self.name, self.version)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DataMode {
    Public,
    Fixture,
}

impl DataMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Fixture => "fixture",
        }
    }
}

struct CatalogRecord {
    source: Source,
    scope_hash: String,
    fetched_at: String,
    created: Instant,
    items: Vec<ItemData>,
    identity_index: HashMap<String, usize>,
}

enum CursorKind {
    Registry {
        raw_cursor: String,
        next_page_index: usize,
    },
    Memory {
        next_offset: usize,
        next_page_index: usize,
    },
}

struct CursorRecord {
    catalog_token: String,
    source: Source,
    scope_hash: String,
    created: Instant,
    kind: CursorKind,
}

#[derive(Default)]
struct MarketState {
    catalogs: HashMap<String, CatalogRecord>,
    cursors: HashMap<String, CursorRecord>,
}

pub(crate) struct MarketOnlineService {
    transport: Arc<dyn HttpTransport>,
    data_mode: DataMode,
    state: Mutex<MarketState>,
    clock_advance_secs: std::sync::atomic::AtomicU64,
    package_tokens: Mutex<market_online_install::PackageReviewStore>,
}

fn err_token() -> String {
    "目录或分页令牌无效、已过期、已使用，或不属于当前工作区/来源。".to_string()
}

fn now_with_skew(skew_secs: u64) -> Instant {
    Instant::now() + Duration::from_secs(skew_secs)
}

fn valid_token(s: &str, prefix: &str) -> bool {
    s.len() == prefix.len() + 32
        && s.starts_with(prefix)
        && s[prefix.len()..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn new_token(prefix: &str) -> String {
    format!("{prefix}{}", Uuid::new_v4().simple())
}

fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in &digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn scope_hash(workspace: &Path) -> Result<String> {
    let canon = std::fs::canonicalize(workspace)
        .map_err(|_| "工作区路径无效，无法建立隔离范围。".to_string())?;
    if !canon.is_dir() {
        return Err("工作区路径不是目录。".into());
    }
    Ok(sha256_hex(canon.to_string_lossy().as_bytes()))
}

fn validate_keys<'a>(payload: &'a Value, expected: &[&str]) -> Result<&'a Map<String, Value>> {
    let map = payload
        .as_object()
        .ok_or_else(|| "请求参数必须是 JSON 对象。".to_string())?;
    if map.len() != expected.len() || !expected.iter().all(|k| map.contains_key(*k)) {
        return Err("请求包含缺失或不允许的字段（严格白名单）。".into());
    }
    Ok(map)
}

fn source_and_confirmed(map: &Map<String, Value>) -> Result<Source> {
    if map.get("confirmedPublicFetch") != Some(&Value::Bool(true)) {
        return Err("必须显式传入 confirmedPublicFetch:true 才能访问公开目录。".into());
    }
    let s = map
        .get("source")
        .and_then(Value::as_str)
        .ok_or_else(|| "source 必须是字符串。".to_string())?;
    Source::parse(s)
}

fn evict_catalog(state: &mut MarketState, catalog_token: &str) {
    state.catalogs.remove(catalog_token);
    state
        .cursors
        .retain(|_, c| c.catalog_token != catalog_token);
}

fn prune_state(state: &mut MarketState, now: Instant) {
    state
        .catalogs
        .retain(|_, c| now.saturating_duration_since(c.created) < CATALOG_TTL);
    let live: HashSet<&str> = state.catalogs.keys().map(String::as_str).collect();
    state.cursors.retain(|_, cur| {
        now.saturating_duration_since(cur.created) < CATALOG_TTL
            && live.contains(cur.catalog_token.as_str())
    });
}

fn cap_cursor_map(state: &mut MarketState) {
    if state.cursors.len() <= MAX_CURSORS {
        return;
    }
    let mut by_age: Vec<(&str, Instant)> = state
        .cursors
        .iter()
        .map(|(k, v)| (k.as_str(), v.created))
        .collect();
    by_age.sort_by_key(|(_, t)| *t);
    let remove_count = state.cursors.len() - MAX_CURSORS;
    let doomed: Vec<String> = by_age
        .into_iter()
        .take(remove_count)
        .map(|(k, _)| k.to_string())
        .collect();
    for k in doomed {
        state.cursors.remove(&k);
    }
}

fn insert_cursor(state: &mut MarketState, record: CursorRecord) -> String {
    let token = new_token("cur_");
    state.cursors.insert(token.clone(), record);
    cap_cursor_map(state);
    token
}

fn base_url(raw: &str) -> Result<Url> {
    Url::parse(raw).map_err(|_| "内部固定基址无效。".into())
}

fn registry_list_url(raw_cursor: Option<&str>) -> Result<Url> {
    let mut url = base_url(REGISTRY_API_BASE)?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "固定基址不可分段。".to_string())?;
        segs.pop_if_empty();
        segs.push("v0.1").push("servers");
    }
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("limit", &REGISTRY_PAGE_LIMIT.to_string())
            .append_pair("version", "latest");
        if let Some(cursor) = raw_cursor {
            q.append_pair("cursor", cursor);
        }
    }
    Ok(url)
}

fn registry_detail_url(name: &str, version: &str) -> Result<Url> {
    let mut url = base_url(REGISTRY_API_BASE)?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "固定基址不可分段。".to_string())?;
        segs.pop_if_empty();
        segs.push("v0.1")
            .push("servers")
            .push(name)
            .push("versions")
            .push(version);
    }
    Ok(url)
}

fn github_ref_url(source: Source) -> Result<Url> {
    let mut url = base_url(GITHUB_API_BASE)?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "固定基址不可分段。".to_string())?;
        segs.pop_if_empty();
        segs.push("repos")
            .push(source.github_owner())
            .push("skills")
            .push("git")
            .push("ref")
            .push("heads")
            .push("main");
    }
    Ok(url)
}

fn push_github_contents_segments(url: &mut Url, source: Source) -> Result<()> {
    let mut segs = url
        .path_segments_mut()
        .map_err(|_| "固定基址不可分段。".to_string())?;
    segs.pop_if_empty();
    segs.push("repos")
        .push(source.github_owner())
        .push("skills")
        .push("contents");
    match source {
        Source::OpenAiSkills => {
            segs.push("skills").push(".curated");
        }
        Source::AnthropicSkills => {
            segs.push("skills");
        }
        Source::McpRegistry => return Err("MCP 来源不支持技能目录路径。".into()),
    }
    Ok(())
}

fn github_skills_dir_url(source: Source, commit: &str) -> Result<Url> {
    let mut url = base_url(GITHUB_API_BASE)?;
    push_github_contents_segments(&mut url, source)?;
    url.query_pairs_mut().append_pair("ref", commit);
    Ok(url)
}

fn github_skill_dir_url(source: Source, slug: &str, commit: &str) -> Result<Url> {
    if !is_valid_skill_slug(slug) || !is_lower_hex_40(commit) {
        return Err("技能目录路径参数未通过校验。".into());
    }
    let mut url = base_url(GITHUB_API_BASE)?;
    push_github_contents_segments(&mut url, source)?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "固定基址不可分段。".to_string())?;
        segs.push(slug);
    }
    url.query_pairs_mut().append_pair("ref", commit);
    Ok(url)
}

fn github_skill_file_url(source: Source, slug: &str, commit: &str, file_name: &str) -> Result<Url> {
    if !is_valid_skill_slug(slug)
        || !is_lower_hex_40(commit)
        || !matches!(
            file_name,
            "SKILL.md" | "LICENSE" | "LICENSE.txt" | "LICENSE.md"
        )
    {
        return Err("技能文件路径参数未通过校验。".into());
    }
    let mut url = base_url(GITHUB_API_BASE)?;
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

fn append_unique_items(catalog: &mut CatalogRecord, incoming: Vec<ItemData>) -> Vec<usize> {
    let mut indices = Vec::new();
    let mut seen_in_page = HashSet::new();
    for mut item in incoming {
        let key = item.identity_key();
        let idx = if let Some(&existing) = catalog.identity_index.get(&key) {
            existing
        } else if catalog.items.len() >= MAX_CATALOG_ITEMS {
            continue;
        } else {
            item.entry_key = new_token("ent_");
            let idx = catalog.items.len();
            catalog.identity_index.insert(key, idx);
            catalog.items.push(item);
            idx
        };
        if seen_in_page.insert(idx) {
            indices.push(idx);
        }
    }
    indices
}

fn json_items(items: &[ItemData], indices: &[usize]) -> Vec<Value> {
    indices
        .iter()
        .filter_map(|&i| items.get(i))
        .map(ItemData::to_json)
        .collect()
}

impl MarketOnlineService {
    pub(crate) fn new(transport: Arc<dyn HttpTransport>, data_mode: DataMode) -> Self {
        Self {
            transport,
            data_mode,
            state: Mutex::new(MarketState::default()),
            clock_advance_secs: std::sync::atomic::AtomicU64::new(0),
            package_tokens: Mutex::new(market_online_install::PackageReviewStore::default()),
        }
    }

    #[allow(dead_code)] // exercised by the isolated harness crate
    pub(crate) fn for_fixture_tests(transport: Arc<dyn HttpTransport>) -> Self {
        Self::new(transport, DataMode::Fixture)
    }

    #[allow(dead_code)] // exercised by the isolated harness crate
    pub(crate) fn advance_clock_for_tests(&self, secs: u64) -> Result<()> {
        if self.data_mode != DataMode::Fixture {
            return Err("仅 fixture 服务可推进测试时钟。".into());
        }
        self.clock_advance_secs
            .fetch_add(secs, std::sync::atomic::Ordering::Relaxed);
        Ok(())
    }

    pub(crate) fn dispatch(
        &self,
        workspace: &Path,
        action: &str,
        payload: &Value,
    ) -> Result<Value> {
        match action {
            ACTION_REFRESH => self.refresh(workspace, payload),
            ACTION_NEXT => self.next(workspace, payload),
            ACTION_PREVIEW => self.preview(workspace, payload),
            _ => Err("不支持的在线目录操作（仅支持 refresh/next/preview）。".into()),
        }
    }

    fn catalog_envelope(
        &self,
        source: Source,
        catalog_token: &str,
        fetched_at: &str,
        items: Vec<Value>,
        next_token: Option<String>,
    ) -> Value {
        json!({
            "ok": true,
            "source": source.as_str(),
            "origin": source.origin(),
            "fetchedAt": fetched_at,
            "dataMode": self.data_mode.as_str(),
            "catalogToken": catalog_token,
            "items": items,
            "nextToken": next_token,
        })
    }

    fn fetch_json(&self, url: &Url) -> Result<Value> {
        let resp = self.transport.get(url).map_err(|e| e.safe_message())?;
        parse_json_response(url, &resp).map_err(|e| e.safe_message().into())
    }

    fn fetch_registry_page(
        &self,
        raw_cursor: Option<&str>,
    ) -> Result<(Vec<ItemData>, Option<String>)> {
        let url = registry_list_url(raw_cursor)?;
        let value = self.fetch_json(&url)?;
        parse_registry_page_value(&value)
    }

    fn fetch_skill_items(&self, source: Source) -> Result<(String, Vec<ItemData>)> {
        let ref_url = github_ref_url(source)?;
        let ref_value = self.fetch_json(&ref_url)?;
        let commit = parse_github_commit_ref(&ref_value)?;
        let dir_url = github_skills_dir_url(source, &commit)?;
        let dir_value = self.fetch_json(&dir_url)?;
        let items = parse_skill_directory_value(
            &dir_value,
            source.skills_prefix(),
            &commit,
            source.github_publisher(),
        )?;
        Ok((commit, items))
    }

    fn refresh(&self, workspace: &Path, payload: &Value) -> Result<Value> {
        let map = validate_keys(payload, &["source", "confirmedPublicFetch"])?;
        let source = source_and_confirmed(map)?;
        let scope = scope_hash(workspace)?;

        // Network happens outside the state mutex and only after full validation.
        let (fetched_at, items_in, upstream_cursor) = if source == Source::McpRegistry {
            let (items, next_cursor) = self.fetch_registry_page(None)?;
            (now_iso_utc(), items, next_cursor)
        } else {
            let (_, items) = self.fetch_skill_items(source)?;
            (now_iso_utc(), items, None)
        };

        let now = self.now();
        let mut state = self.lock_state()?;
        prune_state(&mut state, now);

        // A refresh for the same workspace+source supersedes older tokens/cursors.
        let superseded: Vec<String> = state
            .catalogs
            .iter()
            .filter(|(_, c)| c.scope_hash == scope && c.source == source)
            .map(|(k, _)| k.clone())
            .collect();
        for token in superseded {
            evict_catalog(&mut state, &token);
        }

        let catalog_token = new_token("cat_");
        let mut catalog = CatalogRecord {
            source,
            scope_hash: scope,
            fetched_at: fetched_at.clone(),
            created: now,
            items: Vec::new(),
            identity_index: HashMap::new(),
        };
        let all_indices = append_unique_items(&mut catalog, items_in);

        let (page_indices, next_token) = if source == Source::McpRegistry {
            let next = upstream_cursor.and_then(|raw_cursor| {
                (MAX_PAGES > 1).then(|| {
                    insert_cursor(
                        &mut state,
                        CursorRecord {
                            catalog_token: catalog_token.clone(),
                            source,
                            scope_hash: catalog.scope_hash.clone(),
                            created: now,
                            kind: CursorKind::Registry {
                                raw_cursor,
                                next_page_index: 2,
                            },
                        },
                    )
                })
            });
            (all_indices, next)
        } else {
            // In-memory skills index: return the first bounded page only, then
            // paginate over already-fetched metadata without further network GETs.
            let total = catalog.items.len();
            let first_end = total.min(SKILL_PAGE_SIZE);
            let next = (total > SKILL_PAGE_SIZE).then(|| {
                insert_cursor(
                    &mut state,
                    CursorRecord {
                        catalog_token: catalog_token.clone(),
                        source,
                        scope_hash: catalog.scope_hash.clone(),
                        created: now,
                        kind: CursorKind::Memory {
                            next_offset: SKILL_PAGE_SIZE,
                            next_page_index: 2,
                        },
                    },
                )
            });
            (all_indices[..first_end].to_vec(), next)
        };

        let page_items = json_items(&catalog.items, &page_indices);
        state.catalogs.insert(catalog_token.clone(), catalog);
        while state.catalogs.len() > MAX_CATALOGS {
            let oldest = state
                .catalogs
                .iter()
                .min_by_key(|(_, c)| c.created)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(k) => evict_catalog(&mut state, &k),
                None => break,
            }
        }

        Ok(self.catalog_envelope(source, &catalog_token, &fetched_at, page_items, next_token))
    }

    fn next(&self, workspace: &Path, payload: &Value) -> Result<Value> {
        let map = validate_keys(payload, &["source", "cursorToken", "confirmedPublicFetch"])?;
        let source = source_and_confirmed(map)?;
        let cursor_token = map
            .get("cursorToken")
            .and_then(Value::as_str)
            .ok_or_else(|| "cursorToken 必须是字符串。".to_string())?;
        if !valid_token(cursor_token, "cur_") {
            return Err(err_token().into());
        }
        let scope = scope_hash(workspace)?;
        let now = self.now();

        // Consume cursor atomically before any I/O: single-use, no replay.
        let (catalog_token, kind, catalog_fetched_at, memory_page) = {
            let mut state = self.lock_state()?;
            prune_state(&mut state, now);
            let cursor = state.cursors.remove(cursor_token).ok_or_else(err_token)?;
            if cursor.source != source || cursor.scope_hash != scope {
                return Err(err_token().into());
            }
            let catalog = state
                .catalogs
                .get(&cursor.catalog_token)
                .ok_or_else(err_token)?;
            if catalog.scope_hash != scope || catalog.source != source {
                return Err(err_token().into());
            }
            match &cursor.kind {
                CursorKind::Registry {
                    raw_cursor,
                    next_page_index,
                } => (
                    cursor.catalog_token,
                    CursorKind::Registry {
                        raw_cursor: raw_cursor.clone(),
                        next_page_index: *next_page_index,
                    },
                    catalog.fetched_at.clone(),
                    None,
                ),
                CursorKind::Memory {
                    next_offset,
                    next_page_index,
                } => {
                    let start = (*next_offset).min(catalog.items.len());
                    let end = (start + SKILL_PAGE_SIZE).min(catalog.items.len());
                    let slice: Vec<ItemData> = catalog.items[start..end].to_vec();
                    (
                        cursor.catalog_token,
                        CursorKind::Memory {
                            next_offset: *next_offset,
                            next_page_index: *next_page_index,
                        },
                        catalog.fetched_at.clone(),
                        Some((slice, end, end < catalog.items.len())),
                    )
                }
            }
        };

        match kind {
            CursorKind::Memory {
                next_page_index, ..
            } => {
                let Some((slice, end, has_more)) = memory_page else {
                    return Err("分页状态异常。".into());
                };
                let next_token = if has_more && next_page_index < MAX_PAGES {
                    let mut state = self.lock_state()?;
                    prune_state(&mut state, self.now());
                    if !state.catalogs.contains_key(&catalog_token) {
                        return Err(err_token().into());
                    }
                    Some(insert_cursor(
                        &mut state,
                        CursorRecord {
                            catalog_token: catalog_token.clone(),
                            source,
                            scope_hash: scope,
                            created: now,
                            kind: CursorKind::Memory {
                                next_offset: end,
                                next_page_index: next_page_index + 1,
                            },
                        },
                    ))
                } else {
                    None
                };
                let values = slice.iter().map(ItemData::to_json).collect();
                Ok(self.catalog_envelope(
                    source,
                    &catalog_token,
                    &catalog_fetched_at,
                    values,
                    next_token,
                ))
            }
            CursorKind::Registry {
                raw_cursor,
                next_page_index,
            } => {
                if next_page_index > MAX_PAGES {
                    return Err("目录分页页数已达安全上限。".into());
                }
                // One official page GET per next call. No full crawl.
                let (items, upstream_next) = self.fetch_registry_page(Some(&raw_cursor))?;
                let mut state = self.lock_state()?;
                let lock_now = self.now();
                prune_state(&mut state, lock_now);
                let catalog = state
                    .catalogs
                    .get_mut(&catalog_token)
                    .ok_or_else(err_token)?;
                if catalog.source != source || catalog.scope_hash != scope {
                    return Err(err_token().into());
                }
                let indices = append_unique_items(catalog, items);
                let page_items = json_items(&catalog.items, &indices);
                let catalog_scope = catalog.scope_hash.clone();
                let next_token = match (upstream_next, next_page_index < MAX_PAGES) {
                    (Some(raw), true) => Some(insert_cursor(
                        &mut state,
                        CursorRecord {
                            catalog_token: catalog_token.clone(),
                            source,
                            scope_hash: catalog_scope,
                            created: lock_now,
                            kind: CursorKind::Registry {
                                raw_cursor: raw,
                                next_page_index: next_page_index + 1,
                            },
                        },
                    )),
                    _ => None,
                };
                Ok(self.catalog_envelope(
                    source,
                    &catalog_token,
                    &catalog_fetched_at,
                    page_items,
                    next_token,
                ))
            }
        }
    }

    fn preview(&self, workspace: &Path, payload: &Value) -> Result<Value> {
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
        let source = source_and_confirmed(map)?;
        let catalog_token = map
            .get("catalogToken")
            .and_then(Value::as_str)
            .ok_or_else(|| "catalogToken 必须是字符串。".to_string())?;
        let entry_key = map
            .get("entryKey")
            .and_then(Value::as_str)
            .ok_or_else(|| "entryKey 必须是字符串。".to_string())?;
        let version = map
            .get("version")
            .and_then(Value::as_str)
            .ok_or_else(|| "version 必须是字符串。".to_string())?;
        if !valid_token(catalog_token, "cat_")
            || !valid_token(entry_key, "ent_")
            || version.is_empty()
            || version.len() > 128
            || version.chars().any(char::is_control)
        {
            return Err("预览令牌或版本参数格式不合法。".into());
        }
        let scope = scope_hash(workspace)?;
        let now = self.now();
        let selected = {
            let mut state = self.lock_state()?;
            prune_state(&mut state, now);
            let catalog = state.catalogs.get(catalog_token).ok_or_else(err_token)?;
            if catalog.source != source || catalog.scope_hash != scope {
                return Err(err_token().into());
            }
            let entry = catalog
                .items
                .iter()
                .find(|i| i.entry_key == entry_key)
                .ok_or_else(err_token)?;
            if entry.version != version {
                return Err("预览版本与目录条目绑定版本不一致，已拒绝。".into());
            }
            entry.clone()
        };

        // Exact user-initiated detail GET(s) for the bound entry only.
        let preview = if source == Source::McpRegistry {
            let url = registry_detail_url(&selected.name, &selected.version)?;
            let value = self.fetch_json(&url)?;
            let detail = parse_registry_detail_value(&value, &selected.name, &selected.version)?;
            let mut notices = base_notices();
            notices.push(
                "MCP Registry 收录仅证明发布元数据权限，不代表安全、许可、签名或可执行性背书。"
                    .into(),
            );
            match detail.status {
                "deprecated" => {
                    notices.push("该版本官方状态为 deprecated（即使 latest 也可能已弃用）。".into())
                }
                "deleted" => notices.push("该版本官方状态为 deleted，不应使用。".into()),
                "unverified" => {
                    notices.push("未获取到明确的官方 active 状态，按 unverified 展示。".into())
                }
                _ => {}
            }
            notices.push(
                "上游目录元数据未提供可确认的许可证声明，许可状态按 unknown 处理并需人工审阅。"
                    .into(),
            );
            let metadata_text = build_metadata_text(source, &detail, None);
            json!({
                "name": detail.name,
                "displayName": detail.display_name,
                "description": detail.description,
                "version": detail.version,
                "versionKind": detail.version_kind,
                "status": detail.status,
                "licenseStatus": detail.license_status,
                "licenseLabel": detail.license_label,
                "publisher": detail.publisher,
                "transportLabels": detail.transport_labels,
                "notices": notices,
                "metadataText": metadata_text,
                "installAvailable": false,
            })
        } else {
            if !is_valid_skill_slug(&selected.name) || !is_lower_hex_40(&selected.version) {
                return Err("技能绑定条目格式异常，已拒绝详情请求。".into());
            }
            let skill_dir_expected = format!("{}/{}", source.skills_prefix(), selected.name);
            let skill_md_expected = format!("{skill_dir_expected}/SKILL.md");

            // 1) GET the exact pinned single-skill directory metadata first. This
            //    verifies ordinary file type/path/sha/size and detects LICENSE,
            //    LICENSE.txt or LICENSE.md by existence only (never file content).
            let dir_url = github_skill_dir_url(source, &selected.name, &selected.version)?;
            let dir_value = self.fetch_json(&dir_url)?;
            let (skill_md_meta, has_license_file) =
                parse_skill_dir_files(&dir_value, &skill_dir_expected, MAX_SKILL_MD_DECODED)?;

            // 2) Only because SKILL.md exists as a verified ordinary file in the
            //    directory listing, GET its exact pinned contents and match sha/size.
            let skill_url =
                github_skill_file_url(source, &selected.name, &selected.version, "SKILL.md")?;
            let skill_value = self.fetch_json(&skill_url)?;
            let skill_md_text = decode_github_file_text(
                &skill_value,
                &skill_md_expected,
                &skill_md_meta,
                MAX_SKILL_MD_DECODED,
            )?;
            let fm = parse_skill_frontmatter(&skill_md_text);

            let name_mismatch = fm.name.as_deref().is_some_and(|n| n != selected.name);
            let description = fm
                .description
                .clone()
                .filter(|d| !d.is_empty())
                .unwrap_or_else(|| clean_text(&selected.description, 500));
            let (license_status, license_label): (&'static str, Option<String>) =
                if fm.license_complex {
                    ("review-required", None)
                } else if let Some(lic) = fm.license.clone() {
                    ("declared", Some(lic))
                } else if has_license_file {
                    ("review-required", None)
                } else {
                    ("unknown", None)
                };

            let preview_item = ItemData {
                entry_key: selected.entry_key.clone(),
                name: selected.name.clone(),
                display_name: selected.name.clone(),
                kind: "skill",
                description,
                version: selected.version.clone(),
                version_kind: "git-commit",
                status: "unverified",
                license_status,
                license_label: license_label.clone(),
                publisher: selected.publisher.clone(),
                transport_labels: Vec::new(),
            };

            let mut notices = base_notices();
            notices.push("技能目录来自固定公开仓库 commit 的目录结构，无官方全球统一 Skills 市场状态；仓库许可不自动套用于单个技能。".into());
            notices.push("版本为精确 40 位 git commit（git-commit），不是语义化版本。".into());
            if fm.malformed || !fm.found || name_mismatch {
                notices.push("SKILL.md frontmatter 存在复杂/无法严格解析字段或 name 不一致，已忽略非必要内容并需人工审阅。".into());
            }
            match license_status {
                "declared" => notices.push("许可证标签仅来自技能目录 frontmatter 的声明（declared），仍需人工核对 LICENSE 原文。".into()),
                "review-required" if has_license_file => notices.push("技能目录中存在 LICENSE、LICENSE.txt 或 LICENSE.md 普通文件（未拉取全文），许可证需逐项人工审阅（review-required）。".into()),
                "review-required" => notices.push("许可证声明结构复杂或无法严格解析，需人工审阅（review-required）。".into()),
                _ => notices.push("技能目录未发现常见 LICENSE 文件或 frontmatter 许可声明（unknown），需人工确认。".into()),
            }
            let extra = format!(
                "目录路径: {skill_dir_expected}\n固定提交: {}\n目录名(name): {}",
                selected.version, preview_item.name
            );
            let metadata_text = build_metadata_text(source, &preview_item, Some(&extra));
            json!({
                "name": preview_item.name,
                "displayName": preview_item.display_name,
                "description": preview_item.description,
                "version": preview_item.version,
                "versionKind": preview_item.version_kind,
                "status": preview_item.status,
                "licenseStatus": preview_item.license_status,
                "licenseLabel": preview_item.license_label,
                "publisher": preview_item.publisher,
                "transportLabels": preview_item.transport_labels,
                "notices": notices,
                "metadataText": metadata_text,
                "installAvailable": false,
            })
        };

        Ok(json!({
            "ok": true,
            "source": source.as_str(),
            "origin": source.origin(),
            "dataMode": self.data_mode.as_str(),
            "entryKey": selected.entry_key,
            "version": selected.version,
            "preview": preview,
        }))
    }

    fn now(&self) -> Instant {
        now_with_skew(
            self.clock_advance_secs
                .load(std::sync::atomic::Ordering::Relaxed),
        )
    }

    fn lock_state(&self) -> Result<std::sync::MutexGuard<'_, MarketState>> {
        self.state
            .lock()
            .map_err(|_| "在线目录内存缓存锁异常。".to_string())
    }

    pub(crate) fn package_data_mode_str(&self) -> &'static str {
        self.data_mode.as_str()
    }

    pub(crate) fn bound_entry_for_package(
        &self,
        workspace: &Path,
        source: Source,
        catalog_token: &str,
        entry_key: &str,
        version: &str,
    ) -> Result<(String, ItemData)> {
        let scope = scope_hash(workspace)?;
        let now = self.now();
        let mut state = self.lock_state()?;
        prune_state(&mut state, now);
        let catalog = state.catalogs.get(catalog_token).ok_or_else(err_token)?;
        if catalog.source != source || catalog.scope_hash != scope {
            return Err(err_token().into());
        }
        let entry = catalog
            .items
            .iter()
            .find(|i| i.entry_key == entry_key)
            .ok_or_else(err_token)?;
        if entry.version != version {
            return Err("所选版本与目录条目绑定版本不一致。".into());
        }
        Ok((scope, entry.clone()))
    }
}

fn base_notices() -> Vec<String> {
    vec![
        "未安装、未下载、未接入 OpenSilk 运行时；本预览只读公开元数据，不会自动连接第三方 endpoint。".into(),
        "目录信息均为不可信普通文本，不构成安全审计或指令；扩展安全、签名与许可需人工审阅。".into(),
    ]
}

fn build_metadata_text(source: Source, item: &ItemData, extra: Option<&str>) -> String {
    let transport = if item.transport_labels.is_empty() {
        "无".to_string()
    } else {
        item.transport_labels.join(", ")
    };
    let publisher = item.publisher.as_deref().unwrap_or("未声明");
    let license_label = item.license_label.as_deref().unwrap_or("未声明");
    let mut text = format!(
        "来源: {}\n条目类型: {} ({})\n名称: {}\n显示名: {}\n版本: {}\n目录状态: {}\n命名空间/发布者: {}\n传输类型: {}\n许可证状态: {}\n许可证标签: {}",
        source.origin(),
        item.kind,
        item.version_kind,
        item.name,
        item.display_name,
        item.version,
        item.status,
        publisher,
        transport,
        item.license_status,
        license_label,
    );
    if let Some(extra) = extra {
        text.push('\n');
        text.push_str(extra);
    }
    clean_text_preserve_lines(&text, 3000)
}

fn clean_text_preserve_lines(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| *c == '\n' || !c.is_control())
        .collect();
    cleaned
        .lines()
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect::<Vec<_>>()
        .join("\n")
        .chars()
        .take(max_chars)
        .collect()
}

static PUBLIC_SERVICE: OnceLock<std::result::Result<MarketOnlineService, String>> = OnceLock::new();

fn public_service() -> Result<&'static MarketOnlineService> {
    match PUBLIC_SERVICE.get_or_init(|| {
        default_transport()
            .map(|t| MarketOnlineService::new(t, DataMode::Public))
            .map_err(|e| e.safe_message())
    }) {
        Ok(service) => Ok(service),
        Err(err) => Err(err.clone()),
    }
}

pub fn market_online_refresh(workspace: &Path, payload: &Value) -> Result<Value> {
    public_service()?.refresh(workspace, payload)
}

pub fn market_online_next(workspace: &Path, payload: &Value) -> Result<Value> {
    public_service()?.next(workspace, payload)
}

pub fn market_online_preview(workspace: &Path, payload: &Value) -> Result<Value> {
    public_service()?.preview(workspace, payload)
}

pub fn market_online_package_prepare(workspace: &Path, payload: &Value) -> Result<Value> {
    public_service()?.package_prepare(workspace, payload)
}

pub fn market_online_package_confirm(workspace: &Path, payload: &Value) -> Result<Value> {
    public_service()?.package_confirm(workspace, payload)
}

pub fn market_online_package_revoke(workspace: &Path, payload: &Value) -> Result<Value> {
    public_service()?.package_revoke(workspace, payload)
}

pub fn market_online_package_list(workspace: &Path, payload: &Value) -> Result<Value> {
    public_service()?.package_list(workspace, payload)
}

pub fn market_online_package_read(workspace: &Path, payload: &Value) -> Result<Value> {
    public_service()?.package_read(workspace, payload)
}

pub fn market_online_package_remove(workspace: &Path, payload: &Value) -> Result<Value> {
    public_service()?.package_remove(workspace, payload)
}
