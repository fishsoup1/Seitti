//! SM01-20261225 — Offline Extension Market (Phase 1).
//!
//! Dedicated local SQLite database (`<workspace>/extension-market.sqlite`) with
//! only market-owned tables. It never mutates `opensilk.sqlite`, `<workspace>/skills`,
//! or legacy MCP configuration. Nothing installed here is wired into the runtime,
//! AI prompt injection, or tool authorization.

use crate::Result;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    fmt::Write as _,
    path::{Path, PathBuf},
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub const MARKET_DB_FILENAME: &str = "extension-market.sqlite";

const SOURCE_LABEL: &str = "OpenSilk 内置离线目录（自制样例，无第三方）";
const LICENSE_LABEL: &str = "Apache-2.0";
const PERMISSION_NOTE: &str = "本期不请求、不授予任何实际资源权限；安装默认本地禁用，仅保存本地内容快照与启用标记，未接入运行时，不代表 AI 或工具调用授权。";
const PREVIEW_TOKEN_TTL: Duration = Duration::from_secs(300);
const MAX_PREVIEW_TOKENS: usize = 128;

struct CatalogVersion {
    version: &'static str,
    notes: &'static str,
    content_kind: &'static str,
    snapshot: &'static str,
}

struct CatalogItem {
    id: &'static str,
    display_name: &'static str,
    summary: &'static str,
    kind: &'static str,
    category: &'static str,
    transport: Option<&'static str>,
    versions: &'static [CatalogVersion],
}

const NO_REQUESTED_PERMISSIONS: &[&str] = &[];
const NO_DECLARED_PERMISSIONS: &[&str] = &[];

const CATALOG: &[CatalogItem] = &[
    CatalogItem {
        id: "public-table-completeness",
        display_name: "公开表格字段完整性检查",
        summary: "检查公开网页表格的列头、必填字段与空值比例，输出只读核验清单，不执行脚本。",
        kind: "skill",
        category: "表格核验",
        transport: None,
        versions: &[
            CatalogVersion {
                version: "1.0.0",
                notes: "基础版：列头对齐、空值统计与只读核验清单。",
                content_kind: "skill-md",
                snapshot: "---\nname: public-table-completeness\ndescription: 检查公开网页表格的列头、字段缺失与空值分布，输出只读核验清单，不执行脚本。\n---\n\n# 公开表格字段完整性检查\n\n1. 只处理页面公开可见的静态表格结构，不登录、不提交表单。\n2. 对齐表头与数据列，统计每列的非空数量与空值数量。\n3. 输出缺失值清单，不修改原始页面或表格数据。\n",
            },
            CatalogVersion {
                version: "2.0.0",
                notes: "第二版：增加字段完整率与重复列头/合并单元格偏移提示。",
                content_kind: "skill-md",
                snapshot: "---\nname: public-table-completeness\ndescription: 检查公开网页表格的列头、字段缺失与空值分布，输出只读核验清单与完整率，不执行脚本。\n---\n\n# 公开表格字段完整性检查\n\n1. 只处理页面公开可见的静态表格结构，不登录、不提交表单。\n2. 对齐表头与数据列，统计每列的非空数量与空值数量。\n3. 输出缺失值清单，不修改原始页面或表格数据。\n4. 识别重复列头与合并单元格造成的列偏移，并在结果中标记。\n5. 生成字段完整率（非空数 / 总行数），保留两位小数。\n",
            },
        ],
    },
    CatalogItem {
        id: "public-list-field-map",
        display_name: "公开列表字段映射检查",
        summary: "为公开列表页整理稳定字段映射与缺失提示，仅输出字段检查建议，不注入正文。",
        kind: "skill",
        category: "列表抽取",
        transport: None,
        versions: &[
            CatalogVersion {
                version: "1.0.0",
                notes: "基础版：标题、链接、时间字段映射与空值提示。",
                content_kind: "skill-md",
                snapshot: "---\nname: public-list-field-map\ndescription: 为公开列表页生成稳定字段映射与缺失提示，不执行脚本。\n---\n\n# 公开列表字段映射检查\n\n1. 仅读取公开列表页的重复条目结构，记录标题、链接与时间字段。\n2. 字段映射使用语义标签，避免依赖易变的样式类名。\n3. 标出缺失字段的条目，不抓取登录后内容。\n",
            },
            CatalogVersion {
                version: "2.0.0",
                notes: "第二版：增加重复条目提示与日期格式一致性检查。",
                content_kind: "skill-md",
                snapshot: "---\nname: public-list-field-map\ndescription: 为公开列表页生成稳定字段映射、重复条目提示与日期一致性检查，不执行脚本。\n---\n\n# 公开列表字段映射检查\n\n1. 仅读取公开列表页的重复条目结构，记录标题、链接与时间字段。\n2. 字段映射使用语义标签，避免依赖易变的样式类名。\n3. 标出缺失字段的条目，不抓取登录后内容。\n4. 标记标题与链接同时重复的条目，供人工复核。\n5. 检查日期字段格式是否一致，并列出不一致的示例值。\n",
            },
        ],
    },
    CatalogItem {
        id: "public-table-schema-inspector",
        display_name: "公开表格结构检查器（离线声明）",
        summary: "仅展示离线 MCP 声明字段，不包含启动命令、连接地址或凭据。",
        kind: "mcp",
        category: "表格核验",
        transport: Some("stdio"),
        versions: &[
            CatalogVersion {
                version: "1.0.0",
                notes: "基础声明：列头与空值摘要能力声明（不连接服务）。",
                content_kind: "mcp-declaration",
                snapshot: "{\n  \"schema\": \"opensilk.mcp-declaration/v1\",\n  \"name\": \"public-table-schema-inspector\",\n  \"displayName\": \"公开表格结构检查器（离线声明）\",\n  \"description\": \"离线声明样例：描述检查公开表格列头与空值字段的能力，不代表可连接服务。\",\n  \"transport\": \"stdio\",\n  \"mode\": \"declaration-only\",\n  \"capabilities\": [\"public-table-schema-summary\"],\n  \"runtimeIntegrated\": false\n}\n",
            },
            CatalogVersion {
                version: "2.0.0",
                notes: "第二版声明：增加重复列头提示能力，仍无连接信息或可执行指令。",
                content_kind: "mcp-declaration",
                snapshot: "{\n  \"schema\": \"opensilk.mcp-declaration/v1\",\n  \"name\": \"public-table-schema-inspector\",\n  \"displayName\": \"公开表格结构检查器（离线声明）\",\n  \"description\": \"离线声明样例 v2：在列头与空值摘要之外，声明重复列头提示能力；仍不包含可执行指令或连接信息。\",\n  \"transport\": \"stdio\",\n  \"mode\": \"declaration-only\",\n  \"capabilities\": [\"public-table-schema-summary\", \"duplicate-header-notice\"],\n  \"runtimeIntegrated\": false\n}\n",
            },
        ],
    },
    CatalogItem {
        id: "public-page-metadata-reader",
        display_name: "公开页面元数据读取器（离线声明）",
        summary: "仅声明 streamable HTTP 传输字段与元数据读取能力，不含实际地址、凭据或命令。",
        kind: "mcp",
        category: "页面信息",
        transport: Some("streamable-http"),
        versions: &[
            CatalogVersion {
                version: "1.0.0",
                notes: "基础声明：公开标题与发布时间元数据能力声明（不连接服务）。",
                content_kind: "mcp-declaration",
                snapshot: "{\n  \"schema\": \"opensilk.mcp-declaration/v1\",\n  \"name\": \"public-page-metadata-reader\",\n  \"displayName\": \"公开页面元数据读取器（离线声明）\",\n  \"description\": \"离线声明样例：描述读取公开页面标题与发布时间元数据的能力，不代表可连接服务。\",\n  \"transport\": \"streamable-http\",\n  \"mode\": \"declaration-only\",\n  \"capabilities\": [\"public-page-metadata-summary\"],\n  \"runtimeIntegrated\": false\n}\n",
            },
            CatalogVersion {
                version: "2.0.0",
                notes: "第二版声明：增加 canonical 链接一致性提示能力，仍无实际端点或凭据。",
                content_kind: "mcp-declaration",
                snapshot: "{\n  \"schema\": \"opensilk.mcp-declaration/v1\",\n  \"name\": \"public-page-metadata-reader\",\n  \"displayName\": \"公开页面元数据读取器（离线声明）\",\n  \"description\": \"离线声明样例 v2：在标题与发布时间之外，声明 canonical 链接一致性提示能力；仍不包含实际连接地址、凭据或命令。\",\n  \"transport\": \"streamable-http\",\n  \"mode\": \"declaration-only\",\n  \"capabilities\": [\"public-page-metadata-summary\", \"canonical-link-notice\"],\n  \"runtimeIntegrated\": false\n}\n",
            },
        ],
    },
];

static CLOCK_SEQ: AtomicU64 = AtomicU64::new(0);

fn now_marker() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = CLOCK_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{nanos}-{seq}")
}

pub fn market_db_path(workspace: &Path) -> PathBuf {
    workspace.join(MARKET_DB_FILENAME)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn kind_label(kind: &str) -> &'static str {
    match kind {
        "skill" => "技能（SKILL.md）",
        "mcp" => "MCP 声明",
        _ => "未知类型",
    }
}

fn transport_label(transport: Option<&str>) -> Option<&'static str> {
    transport.map(|value| match value {
        "stdio" => "stdio（仅声明字段）",
        "streamable-http" => "streamable-http（仅声明字段）",
        _ => "仅声明字段",
    })
}

fn action_label(action: &str) -> &'static str {
    match action {
        "install" => "安装",
        "upgrade" => "升级",
        "downgrade" => "回退",
        "current" => "当前版本",
        "blocked" => "不可变更",
        _ => "未知操作",
    }
}

fn validate_slug(id: &str) -> Result<()> {
    let invalid = || "扩展 id 不合法：需为 1-64 位小写字母、数字或单连字符".to_string();
    if id.is_empty() || id.len() > 64 {
        return Err(invalid());
    }
    let bytes = id.as_bytes();
    let mut prev_hyphen = false;
    for (idx, byte) in bytes.iter().copied().enumerate() {
        let ok = byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-';
        if !ok {
            return Err(invalid());
        }
        if byte == b'-' && (idx == 0 || prev_hyphen || idx + 1 == bytes.len()) {
            return Err(invalid());
        }
        prev_hyphen = byte == b'-';
    }
    Ok(())
}

fn validate_digest_format(digest: &str) -> Result<()> {
    if digest.len() == 64
        && digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        Ok(())
    } else {
        Err("内容指纹格式不合法：需为 64 位小写 sha256 十六进制".to_string())
    }
}

fn find_item(id: &str) -> Option<&'static CatalogItem> {
    CATALOG.iter().find(|item| item.id == id)
}

#[cfg(test)]
fn find_version(item: &'static CatalogItem, version: &str) -> Option<&'static CatalogVersion> {
    item.versions.iter().find(|entry| entry.version == version)
}

fn version_index(item: &CatalogItem, version: &str) -> Option<usize> {
    item.versions
        .iter()
        .position(|entry| entry.version == version)
}

fn version_digest(version: &CatalogVersion) -> String {
    sha256_hex(version.snapshot.as_bytes())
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

fn required_bool(obj: &Map<String, Value>, key: &str) -> Result<bool> {
    obj.get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("缺少布尔参数：{key}"))
}

#[derive(Debug, Clone)]
struct InstalledRecord {
    id: String,
    kind: String,
    version: String,
    digest: String,
    enabled: bool,
    installed_at: String,
    updated_at: String,
}

#[derive(Debug, Default)]
struct MarketState {
    revision: u64,
    installed: BTreeMap<String, InstalledRecord>,
    subscriptions: BTreeSet<String>,
}

#[derive(Debug, Clone)]
struct PreviewEntry {
    token: String,
    workspace: PathBuf,
    id: String,
    version: String,
    digest: String,
    action: String,
    state_token: String,
    expires_at: Instant,
}

#[derive(Default)]
struct PreviewStore {
    entries: VecDeque<PreviewEntry>,
}

impl PreviewStore {
    #[allow(clippy::too_many_arguments)]
    fn issue(
        &mut self,
        workspace: PathBuf,
        id: &str,
        version: &str,
        digest: &str,
        action: &str,
        state_token: &str,
        now: Instant,
        ttl: Duration,
        capacity: usize,
    ) -> String {
        self.entries.retain(|entry| entry.expires_at > now);
        while self.entries.len() >= capacity.max(1) {
            self.entries.pop_front();
        }
        let mut token = Uuid::new_v4().to_string();
        while self.entries.iter().any(|entry| entry.token == token) {
            token = Uuid::new_v4().to_string();
        }
        self.entries.push_back(PreviewEntry {
            token: token.clone(),
            workspace,
            id: id.to_string(),
            version: version.to_string(),
            digest: digest.to_string(),
            action: action.to_string(),
            state_token: state_token.to_string(),
            expires_at: now + ttl,
        });
        token
    }

    #[allow(clippy::too_many_arguments)]
    fn consume(
        &mut self,
        token: &str,
        workspace: &Path,
        id: &str,
        version: &str,
        digest: &str,
        action: &str,
        state_token: &str,
        now: Instant,
    ) -> Result<()> {
        if token.trim().is_empty() {
            return Err("缺少预览令牌：请先预览并确认".to_string());
        }
        if let Some(pos) = self.entries.iter().position(|entry| entry.token == token) {
            if self.entries[pos].expires_at <= now {
                self.entries.remove(pos);
                return Err("预览令牌已过期（有效期 5 分钟），请重新预览".to_string());
            }
            let entry = &self.entries[pos];
            if entry.workspace.as_path() != workspace {
                return Err("预览令牌与当前工作区不匹配，请重新预览".to_string());
            }
            if entry.id != id {
                return Err("预览令牌与扩展不匹配，请重新预览".to_string());
            }
            if entry.version != version {
                return Err("预览令牌与版本不匹配，请重新预览".to_string());
            }
            if entry.digest != digest {
                return Err("预览令牌与内容指纹不匹配，请重新预览".to_string());
            }
            if entry.action != action {
                return Err("预览令牌与操作类型不匹配，请重新预览".to_string());
            }
            if entry.state_token != state_token {
                return Err("预览令牌与状态令牌不匹配，请重新预览".to_string());
            }
            self.entries.remove(pos);
            return Ok(());
        }
        self.entries.retain(|entry| entry.expires_at > now);
        Err("预览令牌无效或已使用，请重新预览".to_string())
    }
}

static PREVIEW_STORE: LazyLock<Mutex<PreviewStore>> =
    LazyLock::new(|| Mutex::new(PreviewStore::default()));

fn workspace_binding_key(workspace: &Path) -> PathBuf {
    std::fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf())
}

fn issue_preview_token(
    workspace: PathBuf,
    id: &str,
    version: &str,
    digest: &str,
    action: &str,
    state_token: &str,
) -> Result<String> {
    let mut store = PREVIEW_STORE
        .lock()
        .map_err(|_| "预览令牌存储不可用，请重试".to_string())?;
    Ok(store.issue(
        workspace,
        id,
        version,
        digest,
        action,
        state_token,
        Instant::now(),
        PREVIEW_TOKEN_TTL,
        MAX_PREVIEW_TOKENS,
    ))
}

fn consume_preview_token(
    token: &str,
    workspace: &Path,
    id: &str,
    version: &str,
    digest: &str,
    action: &str,
    state_token: &str,
) -> Result<()> {
    let mut store = PREVIEW_STORE
        .lock()
        .map_err(|_| "预览令牌存储不可用，请重试".to_string())?;
    store.consume(
        token,
        workspace,
        id,
        version,
        digest,
        action,
        state_token,
        Instant::now(),
    )
}

#[cfg(test)]
fn expire_preview_token_for_test(token: &str) {
    if let Ok(mut store) = PREVIEW_STORE.lock() {
        if let Some(entry) = store.entries.iter_mut().find(|entry| entry.token == token) {
            entry.expires_at = Instant::now() - Duration::from_secs(1);
        }
    }
}

fn db_read_err(err: impl std::fmt::Display) -> String {
    format!("本机扩展市场数据库损坏或无法读取：{err}")
}

fn db_write_err(err: impl std::fmt::Display) -> String {
    format!("本机扩展市场数据库无法初始化或写入（可能已损坏）：{err}")
}

fn state_token(revision: u64, record: Option<&InstalledRecord>) -> String {
    match record {
        None => format!("r{revision}:absent"),
        Some(rec) => format!(
            "r{revision}:{}:{}:{}",
            rec.version,
            rec.digest,
            if rec.enabled { "enabled" } else { "disabled" }
        ),
    }
}

fn load_installed(conn: &Connection, id: &str) -> Result<Option<InstalledRecord>> {
    conn.query_row(
        "SELECT extension_id, kind, version, digest, enabled, installed_at, updated_at \
         FROM market_installed WHERE extension_id = ?1",
        params![id],
        |row| {
            Ok(InstalledRecord {
                id: row.get(0)?,
                kind: row.get(1)?,
                version: row.get(2)?,
                digest: row.get(3)?,
                enabled: row.get::<_, i64>(4)? != 0,
                installed_at: row.get(5)?,
                updated_at: row.get(6)?,
            })
        },
    )
    .optional()
    .map_err(db_read_err)
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool> {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![name],
        |_| Ok(()),
    )
    .optional()
    .map(|row| row.is_some())
    .map_err(db_read_err)
}

/// Pure read-only state loader. Never creates the workspace, database, or folders.
/// A missing market database is treated as an empty installation set.
fn read_state(workspace: &Path) -> Result<MarketState> {
    let path = market_db_path(workspace);
    if !path.exists() {
        return Ok(MarketState::default());
    }
    let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(db_read_err)?;
    conn.busy_timeout(Duration::from_millis(2000))
        .map_err(db_read_err)?;

    let mut state = MarketState::default();
    if table_exists(&conn, "market_installed")? {
        let mut stmt = conn
            .prepare(
                "SELECT extension_id, kind, version, digest, enabled, installed_at, updated_at \
                 FROM market_installed ORDER BY extension_id",
            )
            .map_err(db_read_err)?;
        let rows = stmt
            .query_map([], |row| {
                Ok(InstalledRecord {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    version: row.get(2)?,
                    digest: row.get(3)?,
                    enabled: row.get::<_, i64>(4)? != 0,
                    installed_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })
            .map_err(db_read_err)?;
        for row in rows {
            let rec = row.map_err(db_read_err)?;
            state.installed.insert(rec.id.clone(), rec);
        }
    }
    if table_exists(&conn, "market_subscriptions")? {
        let mut stmt = conn
            .prepare("SELECT extension_id FROM market_subscriptions ORDER BY extension_id")
            .map_err(db_read_err)?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(db_read_err)?;
        for row in rows {
            state.subscriptions.insert(row.map_err(db_read_err)?);
        }
    }
    state.revision = load_revision(&conn)?;
    Ok(state)
}

fn load_revision(conn: &Connection) -> Result<u64> {
    if !table_exists(conn, "market_meta")? {
        return Ok(0);
    }
    let stored: Option<i64> = conn
        .query_row(
            "SELECT value FROM market_meta WHERE key = 'epoch'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_read_err)?;
    match stored {
        None => Ok(0),
        Some(value) if value >= 0 => Ok(value as u64),
        Some(_) => Err("本机扩展市场数据库损坏：修订号无效".to_string()),
    }
}

fn bump_market_revision(tx: &rusqlite::Transaction<'_>) -> Result<u64> {
    tx.execute(
        "INSERT INTO market_meta (key, value) VALUES ('epoch', 1) \
         ON CONFLICT(key) DO UPDATE SET value = value + 1",
        [],
    )
    .map_err(|err| format!("更新本机市场修订失败，已回滚：{err}"))?;
    let stored: i64 = tx
        .query_row(
            "SELECT value FROM market_meta WHERE key = 'epoch'",
            [],
            |row| row.get(0),
        )
        .map_err(|err| format!("读取本机市场修订失败，已回滚：{err}"))?;
    Ok(stored.max(0) as u64)
}

fn init_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;\
         CREATE TABLE IF NOT EXISTS market_installed (\
           extension_id TEXT PRIMARY KEY NOT NULL,\
           kind TEXT NOT NULL,\
           version TEXT NOT NULL,\
           digest TEXT NOT NULL,\
           enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),\
           installed_at TEXT NOT NULL,\
           updated_at TEXT NOT NULL\
         );\
         CREATE TABLE IF NOT EXISTS market_artifacts (\
           extension_id TEXT NOT NULL,\
           version TEXT NOT NULL,\
           digest TEXT NOT NULL,\
           snapshot_json TEXT NOT NULL,\
           created_at TEXT NOT NULL,\
           PRIMARY KEY (extension_id, version)\
         );\
         CREATE TABLE IF NOT EXISTS market_subscriptions (\
           extension_id TEXT PRIMARY KEY NOT NULL,\
           updated_at TEXT NOT NULL\
         );\
         CREATE TABLE IF NOT EXISTS market_meta (\
           key TEXT PRIMARY KEY NOT NULL,\
           value INTEGER NOT NULL\
         );",
    )
    .map_err(db_write_err)
}

fn open_writable(workspace: &Path) -> Result<Connection> {
    let path = market_db_path(workspace);
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
        && !parent.is_dir()
    {
        return Err("工作区目录不存在，无法保存本机扩展市场数据".to_string());
    }
    let conn = Connection::open(&path).map_err(map_open_write_err)?;
    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(db_write_err)?;
    init_schema(&conn)?;
    Ok(conn)
}

fn map_open_write_err(err: impl std::fmt::Display) -> String {
    format!("无法打开本机扩展市场数据库（可能已损坏）：{err}")
}

fn version_json(version: &CatalogVersion) -> Value {
    json!({
        "version": version.version,
        "digest": version_digest(version),
        "notes": version.notes,
        "contentKind": version.content_kind,
    })
}

fn catalog_item_json(item: &CatalogItem) -> Value {
    json!({
        "id": item.id,
        "displayName": item.display_name,
        "summary": item.summary,
        "kind": item.kind,
        "kindLabel": kind_label(item.kind),
        "category": item.category,
        "source": SOURCE_LABEL,
        "license": LICENSE_LABEL,
        "transport": item.transport,
        "transportLabel": transport_label(item.transport),
        "permissions": {
            "requested": NO_REQUESTED_PERMISSIONS,
            "declared": NO_DECLARED_PERMISSIONS,
            "note": PERMISSION_NOTE,
        },
        "versions": item.versions.iter().map(version_json).collect::<Vec<_>>(),
    })
}

fn installed_value(record: &InstalledRecord, state: &MarketState) -> Value {
    let item = find_item(&record.id);
    json!({
        "id": record.id,
        "displayName": item.map(|entry| entry.display_name).unwrap_or(&record.id),
        "kind": record.kind,
        "kindLabel": kind_label(&record.kind),
        "category": item.map(|entry| entry.category).unwrap_or(""),
        "version": record.version,
        "digest": record.digest,
        "enabled": record.enabled,
        "enabledLabel": if record.enabled { "本地启用标记" } else { "本地禁用（默认）" },
        "revision": state.revision,
        "installedAt": record.installed_at,
        "updatedAt": record.updated_at,
        "subscribed": state.subscriptions.contains(&record.id),
        "currentState": state_token(state.revision, Some(record)),
        "runtimeConnected": false,
        "statusLabel": "本机已安装 · 未接入运行时",
    })
}

fn snapshot_of_state(state: &MarketState) -> Value {
    json!({
        "revision": state.revision,
        "installed": state
            .installed
            .values()
            .map(|record| installed_value(record, state))
            .collect::<Vec<_>>(),
        "subscriptions": state.subscriptions.iter().cloned().collect::<Vec<_>>(),
    })
}

pub fn market_list(workspace: &Path) -> Result<Value> {
    let state = read_state(workspace)?;
    let mut out = json!({
        "ok": true,
        "offline": true,
        "runtimeConnected": false,
        "modeLabel": "市场（离线）",
        "sourceNotice": SOURCE_LABEL,
        "items": CATALOG.iter().map(catalog_item_json).collect::<Vec<_>>(),
    });
    if let Some(obj) = out.as_object_mut() {
        if let Some(state_obj) = snapshot_of_state(&state).as_object() {
            for (key, value) in state_obj {
                obj.insert(key.clone(), value.clone());
            }
        }
    }
    Ok(out)
}

pub fn market_installed(workspace: &Path) -> Result<Value> {
    let state = read_state(workspace)?;
    let state_snapshot = snapshot_of_state(&state);
    Ok(json!({
        "ok": true,
        "offline": true,
        "runtimeConnected": false,
        "revision": state_snapshot["revision"],
        "installed": state_snapshot["installed"],
        "subscriptions": state_snapshot["subscriptions"],
    }))
}

pub fn market_search(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["query", "category", "kind"])?;
    let obj = ensure_object(payload)?;
    let query_raw = match obj.get("query") {
        None | Some(Value::Null) => "",
        Some(Value::String(text)) => text.trim(),
        Some(_) => return Err("query 必须为字符串".to_string()),
    };
    if query_raw.chars().count() > 120 {
        return Err("搜索关键词过长（最多 120 字符）".to_string());
    }
    let category = match obj.get("category") {
        None | Some(Value::Null) => "",
        Some(Value::String(text)) => text.trim(),
        Some(_) => return Err("category 必须为字符串".to_string()),
    };
    let kind = match obj.get("kind") {
        None | Some(Value::Null) => "",
        Some(Value::String(text)) => text.trim(),
        Some(_) => return Err("kind 必须为字符串".to_string()),
    };
    if !kind.is_empty() && kind != "skill" && kind != "mcp" {
        return Err("kind 仅支持 skill 或 mcp".to_string());
    }
    // Search is strictly read-only; this also surfaces a corrupt store explicitly.
    let state = read_state(workspace)?;
    let query_lower = query_raw.to_lowercase();
    let items: Vec<Value> = CATALOG
        .iter()
        .filter(|item| {
            if !category.is_empty() && item.category != category {
                return false;
            }
            if !kind.is_empty() && item.kind != kind {
                return false;
            }
            if query_lower.is_empty() {
                return true;
            }
            let haystack = format!(
                "{} {} {} {} {} {}",
                item.id,
                item.display_name,
                item.summary,
                item.category,
                kind_label(item.kind),
                item.versions
                    .iter()
                    .map(|entry| format!("{} {}", entry.version, entry.notes))
                    .collect::<Vec<_>>()
                    .join(" ")
            )
            .to_lowercase();
            haystack.contains(&query_lower)
        })
        .map(catalog_item_json)
        .collect();
    Ok(json!({
        "ok": true,
        "offline": true,
        "runtimeConnected": false,
        "revision": state.revision,
        "query": query_raw,
        "category": category,
        "kind": kind,
        "total": items.len(),
        "items": items,
    }))
}

fn preview_action(
    item: &CatalogItem,
    record: Option<&InstalledRecord>,
    target_index: usize,
) -> &'static str {
    let Some(rec) = record else {
        return "install";
    };
    let Some(current_index) = version_index(item, &rec.version) else {
        return "blocked";
    };
    let Some(current_entry) = item.versions.get(current_index) else {
        return "blocked";
    };
    if version_digest(current_entry) != rec.digest {
        return "blocked";
    }
    if target_index > current_index {
        "upgrade"
    } else if target_index < current_index {
        "downgrade"
    } else {
        "current"
    }
}

pub fn market_preview(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["id", "version"])?;
    let obj = ensure_object(payload)?;
    let id = required_str(obj, "id")?;
    validate_slug(id)?;
    let item = find_item(id).ok_or_else(|| format!("未知扩展 id：{id}"))?;
    let version_str = required_str(obj, "version")?;
    let target_index = version_index(item, version_str)
        .ok_or_else(|| format!("不存在或未经审核的版本：{version_str}"))?;
    let version = &item.versions[target_index];
    let state = read_state(workspace)?;
    let current = state.installed.get(id);
    let digest = version_digest(version);
    let action = preview_action(item, current, target_index);
    let current_state = state_token(state.revision, current);
    let preview_token = issue_preview_token(
        workspace_binding_key(workspace),
        item.id,
        version.version,
        &digest,
        action,
        &current_state,
    )?;
    Ok(json!({
        "ok": true,
        "offline": true,
        "runtimeConnected": false,
        "preview": {
            "id": item.id,
            "version": version.version,
            "displayName": item.display_name,
            "summary": item.summary,
            "kind": item.kind,
            "kindLabel": kind_label(item.kind),
            "category": item.category,
            "source": SOURCE_LABEL,
            "license": LICENSE_LABEL,
            "transport": item.transport,
            "transportLabel": transport_label(item.transport),
            "permissions": {
                "requested": NO_REQUESTED_PERMISSIONS,
                "declared": NO_DECLARED_PERMISSIONS,
                "note": PERMISSION_NOTE,
            },
            "digest": digest,
            "snapshot": version.snapshot,
            "contentKind": version.content_kind,
            "notes": version.notes,
            "revision": state.revision,
            "currentState": current_state,
            "current": current.map(|rec| installed_value(rec, &state)),
            "subscribed": state.subscriptions.contains(id),
            "action": action,
            "actionLabel": action_label(action),
            "previewToken": preview_token,
        }
    }))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VersionChange {
    Install,
    Upgrade,
    Downgrade,
}

impl VersionChange {
    fn action(self) -> &'static str {
        match self {
            Self::Install => "install",
            Self::Upgrade => "upgrade",
            Self::Downgrade => "downgrade",
        }
    }
}

fn change_version(workspace: &Path, payload: &Value, change: VersionChange) -> Result<Value> {
    ensure_allowed_keys(
        payload,
        &[
            "id",
            "version",
            "digest",
            "expectedState",
            "confirmed",
            "previewToken",
        ],
    )?;
    let obj = ensure_object(payload)?;
    require_confirmed(obj)?;

    let id = required_str(obj, "id")?;
    validate_slug(id)?;
    let item = find_item(id).ok_or_else(|| format!("未知扩展 id：{id}"))?;
    let version_str = required_str(obj, "version")?;
    let target_index = version_index(item, version_str)
        .ok_or_else(|| format!("不存在或未经审核的版本：{version_str}"))?;
    let version = &item.versions[target_index];
    let supplied_digest = required_str(obj, "digest")?;
    validate_digest_format(supplied_digest)?;
    let expected_state = required_str(obj, "expectedState")?;
    let preview_token = required_str(obj, "previewToken")?;
    let snapshot_digest = version_digest(version);
    if supplied_digest != snapshot_digest {
        return Err("内容指纹不匹配：请重新预览后再确认".to_string());
    }

    // A real one-time preview token is required before any DB file or state is touched.
    consume_preview_token(
        preview_token,
        &workspace_binding_key(workspace),
        id,
        version_str,
        supplied_digest,
        change.action(),
        expected_state,
    )?;

    // Early read-only state check keeps a rejected request from creating a DB file.
    let pre_state = read_state(workspace)?;
    let pre_actual = state_token(pre_state.revision, pre_state.installed.get(id));
    if expected_state != pre_actual {
        return Err(format!(
            "本机状态已变化，请重新预览后再确认（预期 {expected_state}，当前 {pre_actual}）"
        ));
    }

    let mut conn = open_writable(workspace)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_write_err)?;
    let current = load_installed(&tx, id)?;
    let tx_revision = load_revision(&tx)?;
    let actual_state = state_token(tx_revision, current.as_ref());
    if expected_state != actual_state {
        return Err(format!(
            "本机状态已变化，请重新预览后再确认（预期 {expected_state}，当前 {actual_state}）"
        ));
    }

    let (enabled, installed_at) = match (change, current.as_ref()) {
        (VersionChange::Install, None) => (false, now_marker()),
        (VersionChange::Install, Some(_)) => {
            return Err("扩展已安装，当前状态已变化；请刷新后选择升级、回退或卸载".to_string());
        }
        (VersionChange::Upgrade | VersionChange::Downgrade, None) => {
            return Err("扩展尚未安装，当前状态已变化；请重新预览".to_string());
        }
        (requested, Some(rec)) => {
            let current_index = version_index(item, &rec.version)
                .ok_or_else(|| "已安装版本不在离线目录中，拒绝变更".to_string())?;
            let current_version = &item.versions[current_index];
            if version_digest(current_version) != rec.digest {
                return Err("已安装内容指纹与离线目录不一致，拒绝变更".to_string());
            }
            match requested {
                VersionChange::Upgrade if target_index > current_index => {}
                VersionChange::Upgrade if target_index == current_index => {
                    return Err("当前已是该版本，无需升级".to_string());
                }
                VersionChange::Upgrade => {
                    return Err("目标版本低于当前版本，请使用显式回退".to_string());
                }
                VersionChange::Downgrade if target_index < current_index => {}
                VersionChange::Downgrade if target_index == current_index => {
                    return Err("当前已是该版本，无需回退".to_string());
                }
                VersionChange::Downgrade => {
                    return Err("目标版本高于当前版本，请使用升级".to_string());
                }
                VersionChange::Install => {}
            }
            (rec.enabled, rec.installed_at.clone())
        }
    };

    let now = now_marker();
    tx.execute(
        "INSERT INTO market_installed \
         (extension_id, kind, version, digest, enabled, installed_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
         ON CONFLICT(extension_id) DO UPDATE SET \
           kind = excluded.kind, version = excluded.version, digest = excluded.digest, \
           enabled = excluded.enabled, installed_at = excluded.installed_at, updated_at = excluded.updated_at",
        params![
            id,
            item.kind,
            version.version,
            snapshot_digest,
            if enabled { 1_i64 } else { 0_i64 },
            installed_at,
            now
        ],
    )
    .map_err(|err| format!("写入本机扩展状态失败，已回滚：{err}"))?;

    tx.execute(
        "DELETE FROM market_artifacts WHERE extension_id = ?1",
        params![id],
    )
    .map_err(|err| format!("清理旧版本内容快照失败，已回滚：{err}"))?;
    tx.execute(
        "INSERT INTO market_artifacts \
         (extension_id, version, digest, snapshot_json, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, version.version, snapshot_digest, version.snapshot, now],
    )
    .map_err(|err| format!("写入本机扩展内容快照失败，已回滚：{err}"))?;
    tx.execute(
        "UPDATE market_subscriptions SET updated_at = ?1 WHERE extension_id = ?2",
        params![now, id],
    )
    .map_err(|err| format!("更新本机关注状态失败，已回滚：{err}"))?;
    bump_market_revision(&tx)?;
    tx.commit()
        .map_err(|err| format!("提交本机扩展变更失败，已回滚：{err}"))?;

    let state = read_state(workspace)?;
    let installed = state
        .installed
        .get(id)
        .ok_or_else(|| "提交后未能读取本机扩展记录".to_string())?;
    let action = change.action();
    Ok(json!({
        "ok": true,
        "offline": true,
        "runtimeConnected": false,
        "revision": state.revision,
        "action": action,
        "actionLabel": action_label(action),
        "installed": installed_value(installed, &state),
    }))
}

pub fn market_install(workspace: &Path, payload: &Value) -> Result<Value> {
    change_version(workspace, payload, VersionChange::Install)
}

pub fn market_upgrade(workspace: &Path, payload: &Value) -> Result<Value> {
    change_version(workspace, payload, VersionChange::Upgrade)
}

pub fn market_downgrade(workspace: &Path, payload: &Value) -> Result<Value> {
    change_version(workspace, payload, VersionChange::Downgrade)
}

pub fn market_set_enabled(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["id", "enabled", "expectedState", "confirmed"])?;
    let obj = ensure_object(payload)?;
    require_confirmed(obj)?;
    let id = required_str(obj, "id")?;
    validate_slug(id)?;
    let _ = find_item(id).ok_or_else(|| format!("未知扩展 id：{id}"))?;
    let enabled = required_bool(obj, "enabled")?;
    let expected_state = required_str(obj, "expectedState")?;

    // Early read-only check avoids creating a DB file for a stale/not-installed request.
    let pre_state = read_state(workspace)?;
    let pre_record = pre_state
        .installed
        .get(id)
        .ok_or_else(|| format!("扩展「{id}」尚未安装，无法修改本机启用状态"))?;
    let pre_actual = state_token(pre_state.revision, Some(pre_record));
    if expected_state != pre_actual {
        return Err(format!(
            "本机状态已变化，请刷新后再确认（预期 {expected_state}，当前 {pre_actual}）"
        ));
    }

    let mut conn = open_writable(workspace)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_write_err)?;
    let current = load_installed(&tx, id)?
        .ok_or_else(|| format!("扩展「{id}」尚未安装，无法修改本机启用状态"))?;
    let tx_revision = load_revision(&tx)?;
    let actual_state = state_token(tx_revision, Some(&current));
    if expected_state != actual_state {
        return Err(format!(
            "本机状态已变化，请刷新后再确认（预期 {expected_state}，当前 {actual_state}）"
        ));
    }
    tx.execute(
        "UPDATE market_installed SET enabled = ?1, updated_at = ?2 WHERE extension_id = ?3",
        params![if enabled { 1_i64 } else { 0_i64 }, now_marker(), id],
    )
    .map_err(|err| format!("更新本机启用状态失败，已回滚：{err}"))?;
    bump_market_revision(&tx)?;
    tx.commit()
        .map_err(|err| format!("提交本机启用状态失败，已回滚：{err}"))?;

    let state = read_state(workspace)?;
    let installed = state
        .installed
        .get(id)
        .ok_or_else(|| "提交后未能读取本机扩展记录".to_string())?;
    Ok(json!({
        "ok": true,
        "offline": true,
        "runtimeConnected": false,
        "revision": state.revision,
        "installed": installed_value(installed, &state),
        "note": "仅记录本地引用与启用状态标记，不代表 AI 或工具调用授权，未接入运行时。",
    }))
}

pub fn market_set_subscription(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["id", "subscribed", "confirmed"])?;
    let obj = ensure_object(payload)?;
    require_confirmed(obj)?;
    let id = required_str(obj, "id")?;
    validate_slug(id)?;
    let _ = find_item(id).ok_or_else(|| format!("未知扩展 id：{id}"))?;
    let subscribed = required_bool(obj, "subscribed")?;

    let mut conn = open_writable(workspace)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_write_err)?;
    if subscribed {
        tx.execute(
            "INSERT INTO market_subscriptions (extension_id, updated_at) VALUES (?1, ?2) \
             ON CONFLICT(extension_id) DO UPDATE SET updated_at = excluded.updated_at",
            params![id, now_marker()],
        )
        .map_err(|err| format!("保存本机关注状态失败，已回滚：{err}"))?;
    } else {
        tx.execute(
            "DELETE FROM market_subscriptions WHERE extension_id = ?1",
            params![id],
        )
        .map_err(|err| format!("更新本机关注状态失败，已回滚：{err}"))?;
    }
    bump_market_revision(&tx)?;
    tx.commit()
        .map_err(|err| format!("提交本机关注状态失败，已回滚：{err}"))?;

    let state = read_state(workspace)?;
    Ok(json!({
        "ok": true,
        "offline": true,
        "runtimeConnected": false,
        "revision": state.revision,
        "id": id,
        "subscribed": state.subscriptions.contains(id),
        "subscriptions": state.subscriptions.iter().cloned().collect::<Vec<_>>(),
        "note": "仅用于本机关注，不后台联网。",
    }))
}

pub fn market_uninstall(workspace: &Path, payload: &Value) -> Result<Value> {
    ensure_allowed_keys(payload, &["id", "expectedState", "confirmed"])?;
    let obj = ensure_object(payload)?;
    require_confirmed(obj)?;
    let id = required_str(obj, "id")?;
    validate_slug(id)?;
    let _ = find_item(id).ok_or_else(|| format!("未知扩展 id：{id}"))?;
    let expected_state = required_str(obj, "expectedState")?;

    // Early read-only check avoids creating a DB file for a stale/not-installed request.
    let pre_state = read_state(workspace)?;
    let pre_record = pre_state
        .installed
        .get(id)
        .ok_or_else(|| format!("扩展「{id}」尚未安装，无需卸载"))?;
    let pre_actual = state_token(pre_state.revision, Some(pre_record));
    if expected_state != pre_actual {
        return Err(format!(
            "本机状态已变化，请刷新后再确认（预期 {expected_state}，当前 {pre_actual}）"
        ));
    }

    let mut conn = open_writable(workspace)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_write_err)?;
    let current =
        load_installed(&tx, id)?.ok_or_else(|| format!("扩展「{id}」尚未安装，无需卸载"))?;
    let tx_revision = load_revision(&tx)?;
    let actual_state = state_token(tx_revision, Some(&current));
    if expected_state != actual_state {
        return Err(format!(
            "本机状态已变化，请刷新后再确认（预期 {expected_state}，当前 {actual_state}）"
        ));
    }
    let removed_artifacts = tx
        .execute(
            "DELETE FROM market_artifacts WHERE extension_id = ?1",
            params![id],
        )
        .map_err(|err| format!("删除本机扩展内容快照失败，已回滚：{err}"))?;
    tx.execute(
        "DELETE FROM market_installed WHERE extension_id = ?1",
        params![id],
    )
    .map_err(|err| format!("删除本机扩展状态失败，已回滚：{err}"))?;
    let removed_subscription = tx
        .execute(
            "DELETE FROM market_subscriptions WHERE extension_id = ?1",
            params![id],
        )
        .map_err(|err| format!("清除本机关注状态失败，已回滚：{err}"))?;
    bump_market_revision(&tx)?;
    tx.commit()
        .map_err(|err| format!("提交本机卸载失败，已回滚：{err}"))?;

    let state = read_state(workspace)?;
    Ok(json!({
        "ok": true,
        "offline": true,
        "runtimeConnected": false,
        "revision": state.revision,
        "uninstalledId": id,
        "removedArtifacts": removed_artifacts,
        "removedSubscription": removed_subscription > 0,
        "note": "仅删除本机扩展市场自身记录，不触碰旧技能/MCP 配置与运行时。",
    }))
}

// ---- SM04-B1 read-only runtime verification helpers (never create or write files) ----

#[derive(Debug, Clone)]
pub(crate) struct RuntimeCatalogVersionInfo {
    pub kind: &'static str,
    pub display_name: &'static str,
    pub version: &'static str,
    pub snapshot: &'static str,
    pub digest: String,
}

pub(crate) fn market_runtime_catalog_version(
    id: &str,
    version: &str,
) -> Option<RuntimeCatalogVersionInfo> {
    let item = find_item(id)?;
    let entry = item
        .versions
        .iter()
        .find(|entry| entry.version == version)?;
    Some(RuntimeCatalogVersionInfo {
        kind: item.kind,
        display_name: item.display_name,
        version: entry.version,
        snapshot: entry.snapshot,
        digest: version_digest(entry),
    })
}

#[derive(Debug, Clone)]
pub(crate) struct RuntimeInstalledSnapshot {
    pub id: String,
    pub kind: String,
    pub version: String,
    pub digest: String,
    pub enabled: bool,
    pub current_state: String,
    pub artifact_version: Option<String>,
    pub artifact_digest: Option<String>,
    pub artifact_snapshot: Option<String>,
}

/// Reads `market_installed`, `market_meta` epoch and `market_artifacts` from one
/// consistent read-only SQLite snapshot transaction. Never initializes schema or writes.
pub(crate) fn market_runtime_read_installed(
    workspace: &Path,
    only_id: Option<&str>,
) -> Result<(u64, Vec<RuntimeInstalledSnapshot>)> {
    let path = market_db_path(workspace);
    if !path.exists() {
        return Ok((0, Vec::new()));
    }
    let mut conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(db_read_err)?;
    conn.busy_timeout(Duration::from_millis(2000))
        .map_err(db_read_err)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Deferred)
        .map_err(db_read_err)?;
    let revision = load_revision(&tx)?;
    if !table_exists(&tx, "market_installed")? {
        drop(tx);
        return Ok((revision, Vec::new()));
    }
    let rows: Vec<InstalledRecord> = {
        let mut stmt = tx
            .prepare(
                "SELECT extension_id, kind, version, digest, enabled, installed_at, updated_at \
                 FROM market_installed WHERE (?1 IS NULL OR extension_id = ?1) ORDER BY extension_id",
            )
            .map_err(db_read_err)?;
        let mapped = stmt
            .query_map(params![only_id], |row| {
                Ok(InstalledRecord {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    version: row.get(2)?,
                    digest: row.get(3)?,
                    enabled: row.get::<_, i64>(4)? != 0,
                    installed_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })
            .map_err(db_read_err)?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row.map_err(db_read_err)?);
        }
        out
    };

    let mut out = Vec::with_capacity(rows.len());
    for rec in rows {
        let artifact: Option<(String, String, String)> = tx
            .query_row(
                "SELECT version, digest, snapshot_json FROM market_artifacts \
                 WHERE extension_id = ?1 AND version = ?2",
                params![rec.id, rec.version],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(db_read_err)?;
        let current_state = state_token(revision, Some(&rec));
        let (artifact_version, artifact_digest, artifact_snapshot) = match artifact {
            Some((v, d, s)) => (Some(v), Some(d), Some(s)),
            None => (None, None, None),
        };
        out.push(RuntimeInstalledSnapshot {
            id: rec.id,
            kind: rec.kind,
            version: rec.version,
            digest: rec.digest,
            enabled: rec.enabled,
            current_state,
            artifact_version,
            artifact_digest,
            artifact_snapshot,
        });
    }
    drop(tx); // read-only transaction ends without any write
    Ok((revision, out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn digest_for(id: &str, version: &str) -> String {
        let item = find_item(id).expect("known item");
        version_digest(find_version(item, version).expect("known version"))
    }

    fn preview(ws: &Path, id: &str, version: &str) -> Value {
        let res = market_preview(ws, &json!({ "id": id, "version": version })).unwrap();
        res["preview"].clone()
    }

    fn mutation_payload(p: &Value, id: &str, version: &str) -> Value {
        json!({
            "id": id,
            "version": version,
            "digest": p["digest"],
            "expectedState": p["currentState"],
            "previewToken": p["previewToken"],
            "confirmed": true,
        })
    }

    fn install(ws: &Path, id: &str, version: &str) -> Value {
        let p = preview(ws, id, version);
        market_install(ws, &mutation_payload(&p, id, version)).unwrap()
    }

    fn upgrade(ws: &Path, id: &str, version: &str) -> Result<Value> {
        let p = preview(ws, id, version);
        market_upgrade(ws, &mutation_payload(&p, id, version))
    }

    fn downgrade(ws: &Path, id: &str, version: &str) -> Result<Value> {
        let p = preview(ws, id, version);
        market_downgrade(ws, &mutation_payload(&p, id, version))
    }

    fn revision(ws: &Path) -> u64 {
        market_list(ws).unwrap()["revision"].as_u64().unwrap()
    }

    fn artifact_row(ws: &Path, id: &str) -> (String, String, String) {
        let conn =
            Connection::open_with_flags(market_db_path(ws), OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        conn.query_row(
            "SELECT version, digest, snapshot_json FROM market_artifacts WHERE extension_id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap()
    }

    fn subscription_updated_at(ws: &Path, id: &str) -> String {
        let conn =
            Connection::open_with_flags(market_db_path(ws), OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        conn.query_row(
            "SELECT updated_at FROM market_subscriptions WHERE extension_id = ?1",
            params![id],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn has_forbidden_mcp_fields(value: &Value) -> bool {
        match value {
            Value::Object(map) => {
                for (key, item) in map {
                    let lower = key.to_ascii_lowercase();
                    if [
                        "command",
                        "args",
                        "arguments",
                        "url",
                        "endpoint",
                        "env",
                        "credentials",
                        "token",
                        "path",
                    ]
                    .contains(&lower.as_str())
                    {
                        return true;
                    }
                    if has_forbidden_mcp_fields(item) {
                        return true;
                    }
                }
                false
            }
            Value::Array(items) => items.iter().any(has_forbidden_mcp_fields),
            _ => false,
        }
    }

    #[test]
    fn catalog_samples_are_clean_room_valid_and_have_real_v2_differences() {
        assert!(CATALOG.iter().any(|item| item.kind == "skill"));
        assert!(CATALOG.iter().any(|item| item.kind == "mcp"));
        for item in CATALOG {
            validate_slug(item.id).unwrap();
            assert!(item.id.len() <= 64);
            assert!(!item.display_name.is_empty());
            assert!(item.display_name.chars().any(|ch| !ch.is_ascii()));
            assert_eq!(
                item.display_name == item.id,
                false,
                "display name must be separate from slug"
            );
            assert!(!item.summary.is_empty());
            assert!(!item.category.is_empty());
            assert_eq!(SOURCE_LABEL, "OpenSilk 内置离线目录（自制样例，无第三方）");
            assert_eq!(LICENSE_LABEL, "Apache-2.0");
            assert_eq!(NO_REQUESTED_PERMISSIONS.len(), 0);
            assert_eq!(NO_DECLARED_PERMISSIONS.len(), 0);
            assert!(PERMISSION_NOTE.contains("未接入运行时"));
            assert!(item.versions.len() >= 2, "{} needs a v2 sample", item.id);
            let v1 = &item.versions[0];
            let v2 = &item.versions[1];
            assert_ne!(v1.version, v2.version);
            assert_ne!(
                v1.snapshot, v2.snapshot,
                "v1/v2 content must differ for {}",
                item.id
            );
            assert_ne!(version_digest(v1), version_digest(v2));
            for version in item.versions {
                let digest = version_digest(version);
                assert_eq!(digest.len(), 64);
                validate_digest_format(&digest).unwrap();
                match item.kind {
                    "skill" => {
                        assert_eq!(version.content_kind, "skill-md");
                        assert!(version.snapshot.starts_with("---\n"));
                        assert!(version.snapshot.contains(&format!("name: {}\n", item.id)));
                        assert!(version.snapshot.contains("description: "));
                        assert!(!version.snapshot.to_ascii_lowercase().contains("<script"));
                    }
                    "mcp" => {
                        assert_eq!(version.content_kind, "mcp-declaration");
                        let parsed: Value = serde_json::from_str(version.snapshot).unwrap();
                        assert_eq!(parsed["name"], item.id);
                        assert_eq!(parsed["transport"], item.transport.unwrap());
                        assert_eq!(parsed["mode"], "declaration-only");
                        assert_eq!(parsed["runtimeIntegrated"], false);
                        assert!(!has_forbidden_mcp_fields(&parsed));
                        assert!(!version.snapshot.contains("://"));
                    }
                    other => panic!("unexpected kind {other}"),
                }
            }
        }
    }

    #[test]
    fn read_only_operations_on_empty_workspace_create_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let list = market_list(ws).unwrap();
        assert_eq!(list["offline"], true);
        assert_eq!(list["runtimeConnected"], false);
        assert!(list["items"].as_array().unwrap().len() >= 4);
        assert!(list["installed"].as_array().unwrap().is_empty());

        let search = market_search(ws, &json!({ "query": "表格" })).unwrap();
        assert!(search["total"].as_u64().unwrap() >= 1);
        let empty = market_search(ws, &json!({ "query": "不存在的关键词" })).unwrap();
        assert_eq!(empty["total"], 0);

        let installed = market_installed(ws).unwrap();
        assert!(installed["installed"].as_array().unwrap().is_empty());
        assert!(installed["subscriptions"].as_array().unwrap().is_empty());

        let p = preview(ws, "public-table-completeness", "1.0.0");
        assert_eq!(p["currentState"], "r0:absent");
        assert_eq!(p["revision"], 0);
        assert_eq!(p["action"], "install");
        let token = p["previewToken"].as_str().unwrap();
        assert_eq!(token.len(), 36);
        assert_eq!(p["permissions"]["requested"].as_array().unwrap().len(), 0);
        assert_eq!(p["permissions"]["declared"].as_array().unwrap().len(), 0);

        let p_mcp = preview(ws, "public-table-schema-inspector", "2.0.0");
        assert_eq!(p_mcp["currentState"], "r0:absent");
        assert_ne!(p_mcp["previewToken"].as_str().unwrap(), token);
        assert_eq!(p_mcp["transport"], "stdio");

        assert_eq!(
            fs::read_dir(ws).unwrap().count(),
            0,
            "read-only operations must create no workspace entries"
        );
    }

    #[test]
    fn corrupt_market_db_returns_explicit_error_without_mutation() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let bytes = b"not a valid sqlite database for sm01";
        fs::write(market_db_path(ws), bytes).unwrap();
        for result in [
            market_list(ws),
            market_installed(ws),
            market_search(ws, &json!({ "query": "表格" })),
            market_preview(
                ws,
                &json!({ "id": "public-table-completeness", "version": "1.0.0" }),
            ),
        ] {
            let err = result.expect_err("corrupt DB must fail");
            assert!(err.contains("损坏"), "unexpected error: {err}");
        }
        assert_eq!(fs::read(market_db_path(ws)).unwrap(), bytes);
        let digest = digest_for("public-table-completeness", "1.0.0");
        let token = issue_preview_token(
            workspace_binding_key(ws),
            "public-table-completeness",
            "1.0.0",
            &digest,
            "install",
            "r0:absent",
        )
        .unwrap();
        let err = market_install(
            ws,
            &json!({
                "id": "public-table-completeness",
                "version": "1.0.0",
                "digest": digest,
                "expectedState": "r0:absent",
                "previewToken": token,
                "confirmed": true,
            }),
        )
        .expect_err("corrupt DB must reject write");
        assert!(err.contains("损坏"), "unexpected error: {err}");
        assert_eq!(fs::read(market_db_path(ws)).unwrap(), bytes);
    }

    #[test]
    fn empty_existing_market_db_is_treated_as_empty_installed_set() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        fs::write(market_db_path(ws), b"").unwrap();
        let installed = market_installed(ws).unwrap();
        assert!(installed["installed"].as_array().unwrap().is_empty());
        assert!(installed["subscriptions"].as_array().unwrap().is_empty());
        assert_eq!(installed["revision"], 0);
        assert_eq!(fs::read(market_db_path(ws)).unwrap(), b"");
    }

    #[test]
    fn install_persists_exact_snapshots_for_both_kinds_and_reopens() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let res_skill = install(ws, "public-table-completeness", "1.0.0");
        assert_eq!(res_skill["action"], "install");
        assert_eq!(res_skill["revision"], 1);
        assert_eq!(res_skill["installed"]["enabled"], false);
        assert_eq!(res_skill["installed"]["enabledLabel"], "本地禁用（默认）");
        assert_eq!(
            res_skill["installed"]["statusLabel"],
            "本机已安装 · 未接入运行时"
        );
        assert!(
            res_skill["installed"]["currentState"]
                .as_str()
                .unwrap()
                .starts_with("r1:")
        );
        let res_mcp = install(ws, "public-table-schema-inspector", "1.0.0");
        assert_eq!(res_mcp["revision"], 2);
        assert_eq!(res_mcp["installed"]["enabled"], false);
        assert_eq!(res_mcp["installed"]["kind"], "mcp");

        let listed = market_installed(ws).unwrap();
        assert_eq!(listed["installed"].as_array().unwrap().len(), 2);
        assert_eq!(listed["revision"], 2);
        assert_eq!(listed["runtimeConnected"], false);

        for (id, ver) in [
            ("public-table-completeness", "1.0.0"),
            ("public-table-schema-inspector", "1.0.0"),
        ] {
            let item = find_item(id).unwrap();
            let version = find_version(item, ver).unwrap();
            let (stored_ver, stored_digest, stored_snapshot) = artifact_row(ws, id);
            assert_eq!(stored_ver, ver);
            assert_eq!(stored_digest, version_digest(version));
            assert_eq!(stored_snapshot, version.snapshot);
        }
        // Fresh connection call simulates reopening the workspace database.
        let reopened = market_installed(ws).unwrap();
        assert_eq!(reopened["installed"].as_array().unwrap().len(), 2);
        assert_eq!(
            reopened["revision"], 2,
            "revision must persist across reopen"
        );
        assert_eq!(reopened["installed"][0]["enabled"], false);
        assert!(!ws.join("skills").exists());
        assert!(!ws.join("opensilk.sqlite").exists());
        let entries: Vec<String> = fs::read_dir(ws)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec![MARKET_DB_FILENAME.to_string()]);
    }

    #[test]
    fn disable_restore_and_subscription_persist_really() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        install(ws, "public-table-completeness", "1.0.0");
        let sub = market_set_subscription(
            ws,
            &json!({ "id": "public-table-completeness", "subscribed": true, "confirmed": true }),
        )
        .unwrap();
        assert_eq!(sub["subscribed"], true);
        assert_eq!(sub["revision"], 2);

        let p = preview(ws, "public-table-completeness", "1.0.0");
        assert_eq!(p["action"], "current");
        assert_eq!(p["subscribed"], true);
        assert_eq!(p["revision"], 2);
        let state_v1 = p["currentState"].as_str().unwrap().to_string();
        assert!(state_v1.starts_with("r2:"));
        assert!(
            state_v1.ends_with(":disabled"),
            "install defaults to local disabled"
        );
        assert_eq!(p["current"]["enabledLabel"], "本地禁用（默认）");

        // Restore is only a local marker; it still does not connect the runtime.
        let restored = market_set_enabled(
            ws,
            &json!({
                "id": "public-table-completeness",
                "enabled": true,
                "expectedState": state_v1,
                "confirmed": true,
            }),
        )
        .unwrap();
        assert_eq!(restored["revision"], 3);
        assert_eq!(restored["installed"]["enabled"], true);
        assert_eq!(restored["installed"]["enabledLabel"], "本地启用标记");
        assert_eq!(
            restored["installed"]["statusLabel"],
            "本机已安装 · 未接入运行时"
        );
        assert!(restored["note"].as_str().unwrap().contains("未接入运行时"));
        assert!(
            restored["note"]
                .as_str()
                .unwrap()
                .contains("不代表 AI 或工具调用授权")
        );
        let enabled_state = restored["installed"]["currentState"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(enabled_state.starts_with("r3:"));
        assert!(enabled_state.ends_with(":enabled"));

        let disabled = market_set_enabled(
            ws,
            &json!({
                "id": "public-table-completeness",
                "enabled": false,
                "expectedState": enabled_state,
                "confirmed": true,
            }),
        )
        .unwrap();
        assert_eq!(disabled["revision"], 4);
        assert_eq!(disabled["installed"]["enabled"], false);
        assert_eq!(disabled["installed"]["enabledLabel"], "本地禁用（默认）");
        assert!(disabled["note"].as_str().unwrap().contains("未接入运行时"));
        let disabled_state = disabled["installed"]["currentState"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(disabled_state.starts_with("r4:"));
        assert!(disabled_state.ends_with(":disabled"));

        // Reopen state from SQLite and verify real persistence.
        let persisted = market_installed(ws).unwrap();
        assert_eq!(persisted["revision"], 4);
        assert_eq!(persisted["installed"][0]["enabled"], false);
        assert_eq!(persisted["installed"][0]["subscribed"], true);
        assert_eq!(persisted["subscriptions"][0], "public-table-completeness");

        let unsub = market_set_subscription(
            ws,
            &json!({ "id": "public-table-completeness", "subscribed": false, "confirmed": true }),
        )
        .unwrap();
        assert_eq!(unsub["subscribed"], false);
        assert_eq!(unsub["revision"], 5);
        let final_state = market_installed(ws).unwrap();
        assert_eq!(final_state["subscriptions"].as_array().unwrap().len(), 0);
        assert_eq!(final_state["revision"], 5);
    }

    #[test]
    fn upgrade_downgrade_preserve_enabled_state_and_exact_content() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        install(ws, "public-table-schema-inspector", "1.0.0");
        let p1 = preview(ws, "public-table-schema-inspector", "1.0.0");
        assert_eq!(p1["current"]["enabled"], false);
        let enabled = market_set_enabled(
            ws,
            &json!({
                "id": "public-table-schema-inspector",
                "enabled": true,
                "expectedState": p1["currentState"],
                "confirmed": true,
            }),
        )
        .unwrap();
        assert_eq!(enabled["revision"], 2);
        let old_state = enabled["installed"]["currentState"]
            .as_str()
            .unwrap()
            .to_string();

        let upgraded = upgrade(ws, "public-table-schema-inspector", "2.0.0").unwrap();
        assert_eq!(upgraded["action"], "upgrade");
        assert_eq!(upgraded["actionLabel"], "升级");
        assert_eq!(upgraded["revision"], 3);
        assert_eq!(upgraded["installed"]["version"], "2.0.0");
        assert_eq!(
            upgraded["installed"]["digest"],
            digest_for("public-table-schema-inspector", "2.0.0")
        );
        assert_eq!(
            upgraded["installed"]["enabled"], true,
            "explicit local marker survives upgrade"
        );
        let (v2_ver, v2_digest, v2_snapshot) = artifact_row(ws, "public-table-schema-inspector");
        assert_eq!(v2_ver, "2.0.0");
        assert_eq!(
            v2_digest,
            digest_for("public-table-schema-inspector", "2.0.0")
        );
        assert_eq!(
            v2_snapshot,
            find_version(find_item("public-table-schema-inspector").unwrap(), "2.0.0")
                .unwrap()
                .snapshot
        );
        assert_ne!(
            v2_snapshot,
            find_version(find_item("public-table-schema-inspector").unwrap(), "1.0.0")
                .unwrap()
                .snapshot
        );
        assert_ne!(
            old_state.as_str(),
            upgraded["installed"]["currentState"].as_str().unwrap()
        );

        let p_old = preview(ws, "public-table-schema-inspector", "1.0.0");
        assert_eq!(p_old["action"], "downgrade");
        assert_eq!(p_old["actionLabel"], "回退");
        let downgraded = downgrade(ws, "public-table-schema-inspector", "1.0.0").unwrap();
        assert_eq!(downgraded["action"], "downgrade");
        assert_eq!(downgraded["actionLabel"], "回退");
        assert_eq!(downgraded["revision"], 4);
        assert_eq!(downgraded["installed"]["version"], "1.0.0");
        assert_eq!(downgraded["installed"]["enabled"], true);
        let (v1_ver, v1_digest, v1_snapshot) = artifact_row(ws, "public-table-schema-inspector");
        assert_eq!(v1_ver, "1.0.0");
        assert_eq!(
            v1_digest,
            digest_for("public-table-schema-inspector", "1.0.0")
        );
        assert_eq!(
            v1_snapshot,
            find_version(find_item("public-table-schema-inspector").unwrap(), "1.0.0")
                .unwrap()
                .snapshot
        );
        let reopened = market_installed(ws).unwrap();
        assert_eq!(reopened["installed"][0]["version"], "1.0.0");
        assert_eq!(reopened["revision"], 4);
    }

    #[test]
    fn upgrade_failure_rolls_back_installed_artifact_and_subscription() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        install(ws, "public-table-completeness", "1.0.0");
        market_set_subscription(
            ws,
            &json!({ "id": "public-table-completeness", "subscribed": true, "confirmed": true }),
        )
        .unwrap();
        let before_sub = subscription_updated_at(ws, "public-table-completeness");
        let before_revision = revision(ws);
        assert_eq!(before_revision, 2);
        let before = preview(ws, "public-table-completeness", "1.0.0");
        let before_state = before["currentState"].as_str().unwrap().to_string();
        assert!(before_state.starts_with(&format!("r{before_revision}:")));

        {
            let conn = Connection::open(market_db_path(ws)).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER sm01_abort_artifact_insert \
                 BEFORE INSERT ON market_artifacts \
                 BEGIN SELECT RAISE(ABORT, 'injected-market-failure'); END;",
            )
            .unwrap();
        }
        let v2 = preview(ws, "public-table-completeness", "2.0.0");
        let v2_payload = mutation_payload(&v2, "public-table-completeness", "2.0.0");
        let err = market_upgrade(ws, &v2_payload)
            .expect_err("trigger-injected failure must fail upgrade");
        assert!(
            err.contains("已回滚") || err.contains("injected-market-failure"),
            "unexpected error: {err}"
        );

        let (ver, digest, snapshot) = artifact_row(ws, "public-table-completeness");
        assert_eq!(ver, "1.0.0");
        assert_eq!(digest, digest_for("public-table-completeness", "1.0.0"));
        assert_eq!(
            snapshot,
            find_version(find_item("public-table-completeness").unwrap(), "1.0.0")
                .unwrap()
                .snapshot
        );
        let state_after_fail = market_installed(ws).unwrap();
        assert_eq!(
            state_after_fail["revision"], before_revision,
            "failed transaction must roll back revision"
        );
        assert_eq!(state_after_fail["installed"][0]["version"], "1.0.0");
        assert_eq!(state_after_fail["installed"][0]["enabled"], false);
        assert_eq!(
            state_after_fail["installed"][0]["currentState"],
            before_state
        );
        assert_eq!(
            state_after_fail["subscriptions"][0],
            "public-table-completeness"
        );
        assert_eq!(
            subscription_updated_at(ws, "public-table-completeness"),
            before_sub
        );

        {
            let conn = Connection::open(market_db_path(ws)).unwrap();
            conn.execute_batch("DROP TRIGGER sm01_abort_artifact_insert;")
                .unwrap();
        }
        // The failed token was consumed; retrying with the same token is rejected without writes.
        let replay_err = market_upgrade(ws, &v2_payload).unwrap_err();
        assert!(
            replay_err.contains("令牌"),
            "unexpected error: {replay_err}"
        );
        assert_eq!(revision(ws), before_revision);
        // A fresh preview confirms the unchanged prior state and succeeds with a new token.
        let retried = upgrade(ws, "public-table-completeness", "2.0.0").unwrap();
        assert_eq!(retried["installed"]["version"], "2.0.0");
        assert_eq!(retried["revision"], before_revision + 1);
        let after_retry = market_installed(ws).unwrap();
        assert_eq!(after_retry["subscriptions"][0], "public-table-completeness");
    }

    #[test]
    fn rejects_unknown_forged_stale_unconfirmed_and_injected_requests() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let skill_id = "public-table-completeness";
        let d1 = digest_for(skill_id, "1.0.0");
        let d2 = digest_for(skill_id, "2.0.0");

        // Unknown / invalid ids and versions.
        assert!(market_preview(ws, &json!({ "id": "../escape", "version": "1.0.0" })).is_err());
        assert!(market_preview(ws, &json!({ "id": "Bad-Upper", "version": "1.0.0" })).is_err());
        assert!(market_preview(ws, &json!({ "id": "a--b", "version": "1.0.0" })).is_err());
        assert!(market_preview(ws, &json!({ "id": "x".repeat(65), "version": "1.0.0" })).is_err());
        assert!(
            market_preview(ws, &json!({ "id": "not-a-catalog-id", "version": "1.0.0" })).is_err()
        );
        assert!(market_preview(ws, &json!({ "id": skill_id, "version": "9.9.9" })).is_err());
        let err = market_install(
            ws,
            &json!({ "id": "not-a-catalog-id", "version": "1.0.0", "digest": d1, "expectedState": "r0:absent", "confirmed": true }),
        )
        .unwrap_err();
        assert!(err.contains("未知扩展"), "{err}");

        // Direct catalog digest with no preview token must reject and create nothing.
        let digest_only = json!({
            "id": skill_id, "version": "1.0.0", "digest": d1, "expectedState": "r0:absent", "confirmed": true
        });
        let err = market_install(ws, &digest_only).unwrap_err();
        assert!(
            err.contains("缺少字符串参数：previewToken") || err.contains("预览令牌"),
            "{err}"
        );
        let mut forged_token = digest_only.clone();
        forged_token["previewToken"] = json!(Uuid::new_v4().to_string());
        let err = market_install(ws, &forged_token).unwrap_err();
        assert!(err.contains("令牌无效或已使用"), "{err}");
        assert!(
            !market_db_path(ws).exists(),
            "rejected installs must not create a DB"
        );

        // Real preview token from here on; validation failures must not consume it.
        let p0 = preview(ws, skill_id, "1.0.0");
        let base = mutation_payload(&p0, skill_id, "1.0.0");
        let token0 = base["previewToken"].as_str().unwrap().to_string();
        assert_eq!(token0.len(), 36);
        assert_ne!(token0, d1);

        let mut no_confirm = base.clone();
        no_confirm.as_object_mut().unwrap().remove("confirmed");
        assert!(
            market_install(ws, &no_confirm)
                .unwrap_err()
                .contains("确认")
        );
        let mut false_confirm = base.clone();
        false_confirm["confirmed"] = json!(false);
        assert!(
            market_install(ws, &false_confirm)
                .unwrap_err()
                .contains("确认")
        );
        let mut bad_digest = base.clone();
        bad_digest["digest"] = json!("0".repeat(64));
        assert!(
            market_install(ws, &bad_digest)
                .unwrap_err()
                .contains("指纹")
        );
        let mut malformed_digest = base.clone();
        malformed_digest["digest"] = json!("xyz");
        assert!(
            market_install(ws, &malformed_digest)
                .unwrap_err()
                .contains("指纹")
        );
        let mut stale_expected = base.clone();
        stale_expected["expectedState"] = json!("r999:absent");
        assert!(
            market_install(ws, &stale_expected)
                .unwrap_err()
                .contains("令牌")
        );
        assert!(
            !market_db_path(ws).exists(),
            "rejected installs must not create a DB"
        );

        // Path/URL/command/body/fail injection via extra keys is rejected.
        for (key, value) in [
            ("path", json!("C:/tmp/evil")),
            ("url", json!("https://evil.invalid/mcp")),
            ("command", json!("powershell")),
            ("args", json!(["-c", "whoami"])),
            ("env", json!({ "TOKEN": "x" })),
            ("body", json!("injected")),
            ("content", json!("injected")),
            ("fail", json!(true)),
        ] {
            let mut injected = base.clone();
            injected[key] = value;
            let err = market_install(ws, &injected).unwrap_err();
            assert!(
                err.contains("不支持的参数"),
                "key {key} should be rejected: {err}"
            );
        }
        assert!(
            !market_db_path(ws).exists(),
            "rejected installs must not create a DB"
        );

        // Valid install consumes the exact preview token; replay is rejected with no extra write.
        let installed = market_install(ws, &base).unwrap();
        assert_eq!(installed["revision"], 1);
        let replay = market_install(ws, &base).unwrap_err();
        assert!(replay.contains("令牌无效或已使用"), "{replay}");
        assert_eq!(revision(ws), 1);
        let p1 = preview(ws, skill_id, "1.0.0");
        let state1 = p1["currentState"].as_str().unwrap().to_string();

        // Token bound to install/absent cannot be reused for a stale install or another action.
        let mut stale_upgrade = mutation_payload(&p1, skill_id, "2.0.0");
        stale_upgrade["digest"] = json!(d2);
        assert!(market_upgrade(ws, &stale_upgrade).is_err());
        let p2 = preview(ws, skill_id, "2.0.0");
        assert_eq!(p2["action"], "upgrade");
        let mut stale_upgrade = mutation_payload(&p2, skill_id, "2.0.0");
        stale_upgrade["expectedState"] = json!("r0:absent");
        let err = market_upgrade(ws, &stale_upgrade).unwrap_err();
        assert!(err.contains("令牌"), "{err}");
        // Same preview token is rejected for the wrong action and does not mutate state.
        let err = market_install(ws, &mutation_payload(&p2, skill_id, "2.0.0")).unwrap_err();
        assert!(err.contains("操作类型不匹配"), "{err}");
        let mut wrong_digest = mutation_payload(&p2, skill_id, "2.0.0");
        wrong_digest["digest"] = json!("f".repeat(64));
        assert!(
            market_upgrade(ws, &wrong_digest)
                .unwrap_err()
                .contains("指纹")
        );
        assert_eq!(revision(ws), 1);
        assert_eq!(
            market_installed(ws).unwrap()["installed"][0]["version"],
            "1.0.0"
        );
        assert!(downgrade(ws, skill_id, "2.0.0").is_err());
        let same_version_err = upgrade(ws, skill_id, "1.0.0").unwrap_err();
        assert!(
            same_version_err.contains("令牌") || same_version_err.contains("无需升级"),
            "{same_version_err}"
        );
        let err = market_upgrade(
            ws,
            &json!({
                "id": "not-a-catalog-id",
                "version": "2.0.0",
                "digest": d2,
                "expectedState": state1,
                "previewToken": p2["previewToken"],
                "confirmed": true,
            }),
        )
        .unwrap_err();
        assert!(err.contains("未知扩展"), "{err}");

        // Unconfirmed enable / subscription / uninstall and wrong expected state.
        assert!(
            market_set_enabled(
                ws,
                &json!({ "id": skill_id, "enabled": false, "expectedState": state1, "confirmed": false })
            )
            .unwrap_err()
            .contains("确认")
        );
        assert!(
            market_set_enabled(
                ws,
                &json!({ "id": skill_id, "enabled": false, "expectedState": "stale", "confirmed": true })
            )
            .unwrap_err()
            .contains("状态已变化")
        );
        assert!(
            market_set_subscription(ws, &json!({ "id": skill_id, "subscribed": true }))
                .unwrap_err()
                .contains("确认")
        );
        assert!(
            market_set_subscription(
                ws,
                &json!({ "id": "not-a-catalog-id", "subscribed": true, "confirmed": true })
            )
            .is_err()
        );
        assert!(
            market_uninstall(ws, &json!({ "id": skill_id, "expectedState": state1 }))
                .unwrap_err()
                .contains("确认")
        );
        assert!(
            market_uninstall(
                ws,
                &json!({ "id": skill_id, "expectedState": "stale", "confirmed": true })
            )
            .unwrap_err()
            .contains("状态已变化")
        );
        let still_there = market_installed(ws).unwrap();
        assert_eq!(still_there["installed"][0]["version"], "1.0.0");
        assert_eq!(still_there["revision"], 1);
    }

    #[test]
    fn uninstall_removes_only_target_market_rows_and_never_touches_legacy_config() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let legacy_skill = ws.join("skills").join("legacy-skill").join("SKILL.md");
        fs::create_dir_all(legacy_skill.parent().unwrap()).unwrap();
        let legacy_body =
            "---\nname: legacy-skill\ndescription: legacy untouched\n---\n\nlegacy body\n";
        fs::write(&legacy_skill, legacy_body).unwrap();
        let legacy_db = ws.join("opensilk.sqlite");
        {
            let conn = Connection::open(&legacy_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, name TEXT NOT NULL, command TEXT NOT NULL);\
                 INSERT INTO mcp_servers (id, name, command) VALUES ('legacy-mcp', 'Legacy MCP', 'python');",
            )
            .unwrap();
        }

        let skill_id = "public-table-completeness";
        let mcp_id = "public-table-schema-inspector";
        install(ws, skill_id, "1.0.0");
        install(ws, mcp_id, "1.0.0");
        market_set_subscription(
            ws,
            &json!({ "id": skill_id, "subscribed": true, "confirmed": true }),
        )
        .unwrap();
        market_set_subscription(
            ws,
            &json!({ "id": mcp_id, "subscribed": true, "confirmed": true }),
        )
        .unwrap();

        // Exercise market lifecycle operations and keep checking legacy files.
        let p = preview(ws, skill_id, "1.0.0");
        market_set_enabled(ws, &json!({
            "id": skill_id, "enabled": false, "expectedState": p["currentState"], "confirmed": true
        })).unwrap();
        upgrade(ws, skill_id, "2.0.0").unwrap();
        downgrade(ws, skill_id, "1.0.0").unwrap();
        assert_eq!(fs::read_to_string(&legacy_skill).unwrap(), legacy_body);

        let state = market_installed(ws).unwrap();
        let skill_row = state["installed"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == skill_id)
            .unwrap();
        let uninstall = market_uninstall(
            ws,
            &json!({
                "id": skill_id,
                "expectedState": skill_row["currentState"],
                "confirmed": true,
            }),
        )
        .unwrap();
        assert_eq!(uninstall["uninstalledId"], skill_id);
        assert_eq!(uninstall["removedArtifacts"], 1);
        assert_eq!(uninstall["removedSubscription"], true);
        assert_eq!(uninstall["revision"], 8);

        let after = market_installed(ws).unwrap();
        assert_eq!(after["revision"], 8);
        let remaining: Vec<&str> = after["installed"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect();
        assert_eq!(remaining, vec![mcp_id]);
        let subs: Vec<&str> = after["subscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect();
        assert_eq!(subs, vec![mcp_id]);
        let conn =
            Connection::open_with_flags(&legacy_db, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let legacy_len: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM mcp_servers WHERE id = 'legacy-mcp'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(legacy_len, 1);
        drop(conn);
        let conn =
            Connection::open_with_flags(market_db_path(ws), OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        let artifact_ids: Vec<String> = conn
            .prepare("SELECT extension_id FROM market_artifacts ORDER BY extension_id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(|row| row.unwrap())
            .collect();
        assert_eq!(artifact_ids, vec![mcp_id.to_string()]);
        assert_eq!(fs::read_to_string(&legacy_skill).unwrap(), legacy_body);
    }

    #[test]
    fn preview_tokens_are_random_one_time_bound_and_expire() {
        let dir_a = tempfile::tempdir().unwrap();
        let ws_a = dir_a.path();
        let dir_b = tempfile::tempdir().unwrap();
        let ws_b = dir_b.path();
        let id = "public-table-completeness";
        let other = "public-list-field-map";

        let p = preview(ws_a, id, "1.0.0");
        let token = p["previewToken"].as_str().unwrap().to_string();
        let payload = mutation_payload(&p, id, "1.0.0");
        assert_eq!(token.len(), 36);
        assert_ne!(token, p["digest"].as_str().unwrap());
        assert!(!token.contains(id));
        assert!(!token.contains("1.0.0"));
        assert!(!token.contains("absent"));

        // Cross-workspace token is rejected and creates nothing.
        let err = market_install(ws_b, &payload).unwrap_err();
        assert!(err.contains("工作区不匹配"), "{err}");
        assert!(!market_db_path(ws_b).exists());
        assert!(!market_db_path(ws_a).exists());

        // Cross-item token.
        let other_digest = digest_for(other, "1.0.0");
        let cross_item = json!({
            "id": other,
            "version": "1.0.0",
            "digest": other_digest,
            "expectedState": "r0:absent",
            "previewToken": token,
            "confirmed": true,
        });
        let err = market_install(ws_a, &cross_item).unwrap_err();
        assert!(err.contains("扩展不匹配"), "{err}");

        // Cross-version token.
        let mut cross_version = payload.clone();
        cross_version["version"] = json!("2.0.0");
        cross_version["digest"] = json!(digest_for(id, "2.0.0"));
        let err = market_install(ws_a, &cross_version).unwrap_err();
        assert!(err.contains("版本不匹配"), "{err}");

        // A token bound to a different digest cannot be paired with the real digest.
        let bound_other_digest = issue_preview_token(
            workspace_binding_key(ws_a),
            id,
            "1.0.0",
            &digest_for(id, "2.0.0"),
            "install",
            "r0:absent",
        )
        .unwrap();
        let mut wrong_digest = payload.clone();
        wrong_digest["previewToken"] = json!(bound_other_digest);
        let err = market_install(ws_a, &wrong_digest).unwrap_err();
        assert!(err.contains("内容指纹不匹配"), "{err}");

        // Wrong action and wrong state token are rejected without consuming the token.
        let err = market_upgrade(ws_a, &payload).unwrap_err();
        assert!(err.contains("操作类型不匹配"), "{err}");
        let mut wrong_state = payload.clone();
        wrong_state["expectedState"] = json!("r1:absent");
        let err = market_install(ws_a, &wrong_state).unwrap_err();
        assert!(err.contains("状态令牌不匹配"), "{err}");
        assert!(!market_db_path(ws_a).exists());

        // The exact original request still succeeds once.
        let res = market_install(ws_a, &payload).unwrap();
        assert_eq!(res["revision"], 1);
        let replay = market_install(ws_a, &payload).unwrap_err();
        assert!(replay.contains("令牌无效或已使用"), "{replay}");
        assert_eq!(revision(ws_a), 1);

        // Expired tokens fail explicitly and cannot touch the DB.
        let dir_exp = tempfile::tempdir().unwrap();
        let ws_exp = dir_exp.path();
        let p_exp = preview(ws_exp, id, "1.0.0");
        let token_exp = p_exp["previewToken"].as_str().unwrap().to_string();
        expire_preview_token_for_test(&token_exp);
        let expired_payload = mutation_payload(&p_exp, id, "1.0.0");
        let err = market_install(ws_exp, &expired_payload).unwrap_err();
        assert!(err.contains("已过期"), "{err}");
        assert!(!market_db_path(ws_exp).exists());
        let err = market_install(ws_exp, &expired_payload).unwrap_err();
        assert!(err.contains("令牌无效或已使用"), "{err}");
        assert!(!market_db_path(ws_b).exists());
        assert!(!market_db_path(ws_exp).exists());

        // Bounded in-memory store: capacity eviction and TTL expiry.
        let mut store = PreviewStore::default();
        let base_now = Instant::now();
        let ttl = Duration::from_secs(300);
        let ws_fake = PathBuf::from("C:/synthetic/preview-store");
        let digest = digest_for(id, "1.0.0");
        let first = store.issue(
            ws_fake.clone(),
            id,
            "1.0.0",
            &digest,
            "install",
            "r0:absent",
            base_now,
            ttl,
            4,
        );
        let mut latest = first.clone();
        for idx in 1..=4_u64 {
            latest = store.issue(
                ws_fake.clone(),
                id,
                "1.0.0",
                &digest,
                "install",
                "r0:absent",
                base_now + Duration::from_millis(idx),
                ttl,
                4,
            );
        }
        assert_eq!(store.entries.len(), 4);
        let err = store
            .consume(
                &first,
                &ws_fake,
                id,
                "1.0.0",
                &digest,
                "install",
                "r0:absent",
                base_now + Duration::from_secs(1),
            )
            .unwrap_err();
        assert!(err.contains("令牌无效或已使用"), "{err}");
        store
            .consume(
                &latest,
                &ws_fake,
                id,
                "1.0.0",
                &digest,
                "install",
                "r0:absent",
                base_now + Duration::from_secs(1),
            )
            .unwrap();
        let short_lived = store.issue(
            ws_fake.clone(),
            id,
            "1.0.0",
            &digest,
            "install",
            "r0:absent",
            base_now,
            Duration::from_secs(1),
            8,
        );
        let err = store
            .consume(
                &short_lived,
                &ws_fake,
                id,
                "1.0.0",
                &digest,
                "install",
                "r0:absent",
                base_now + Duration::from_secs(2),
            )
            .unwrap_err();
        assert!(err.contains("已过期"), "{err}");
        assert!(store.entries.iter().all(|entry| entry.token != short_lived));
    }

    #[test]
    fn revision_prevents_aba_across_uninstall_reinstall_and_disable_restore() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let id = "public-table-completeness";
        let p_old_absent = preview(ws, id, "1.0.0");
        assert_eq!(p_old_absent["currentState"], "r0:absent");

        let installed = install(ws, id, "1.0.0");
        assert_eq!(installed["revision"], 1);
        assert_eq!(installed["installed"]["enabled"], false);
        let state1 = installed["installed"]["currentState"]
            .as_str()
            .unwrap()
            .to_string();

        let uninstalled = market_uninstall(
            ws,
            &json!({ "id": id, "expectedState": state1, "confirmed": true }),
        )
        .unwrap();
        assert_eq!(uninstalled["revision"], 2);

        // absent -> install -> uninstall must not revive the old absent state token.
        let p_after_uninstall = preview(ws, id, "1.0.0");
        assert_eq!(p_after_uninstall["currentState"], "r2:absent");
        assert_ne!(
            p_after_uninstall["currentState"],
            p_old_absent["currentState"]
        );
        assert_ne!(
            p_after_uninstall["previewToken"],
            p_old_absent["previewToken"]
        );
        let err = market_install(ws, &mutation_payload(&p_old_absent, id, "1.0.0")).unwrap_err();
        assert!(err.contains("状态已变化") || err.contains("令牌"), "{err}");
        assert_eq!(revision(ws), 2);
        assert!(
            market_installed(ws).unwrap()["installed"]
                .as_array()
                .unwrap()
                .is_empty()
        );

        // Reinstall gets a new revision even for identical version/digest.
        let reinstalled = install(ws, id, "1.0.0");
        assert_eq!(reinstalled["revision"], 3);
        assert_eq!(reinstalled["installed"]["enabled"], false);
        let r3_state = reinstalled["installed"]["currentState"]
            .as_str()
            .unwrap()
            .to_string();
        assert_ne!(r3_state, state1);

        // Capture a preview while disabled, then enable and disable again (ABA shape).
        let stale_disabled = preview(ws, id, "1.0.0");
        assert_eq!(stale_disabled["action"], "current");
        assert_eq!(stale_disabled["currentState"], r3_state);

        let p_enable = preview(ws, id, "1.0.0");
        let enabled = market_set_enabled(
            ws,
            &json!({
                "id": id,
                "enabled": true,
                "expectedState": p_enable["currentState"],
                "confirmed": true,
            }),
        )
        .unwrap();
        assert_eq!(enabled["revision"], 4);
        let r4_state = enabled["installed"]["currentState"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(r4_state.starts_with("r4:"));
        assert!(r4_state.ends_with(":enabled"));

        let p_disable = preview(ws, id, "1.0.0");
        let disabled = market_set_enabled(
            ws,
            &json!({
                "id": id,
                "enabled": false,
                "expectedState": p_disable["currentState"],
                "confirmed": true,
            }),
        )
        .unwrap();
        assert_eq!(disabled["revision"], 5);
        let r5_state = disabled["installed"]["currentState"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(r5_state.starts_with("r5:"));
        assert!(r5_state.ends_with(":disabled"));
        assert_ne!(
            r5_state, r3_state,
            "same version/digest/enabled must not repeat state token"
        );

        let err = market_set_enabled(
            ws,
            &json!({
                "id": id,
                "enabled": true,
                "expectedState": stale_disabled["currentState"],
                "confirmed": true,
            }),
        )
        .unwrap_err();
        assert!(err.contains("状态已变化"), "{err}");
        assert_eq!(revision(ws), 5);

        // Uninstalling the last item keeps the epoch; reopen does not reset it.
        let uninstalled = market_uninstall(
            ws,
            &json!({ "id": id, "expectedState": r5_state, "confirmed": true }),
        )
        .unwrap();
        assert_eq!(uninstalled["revision"], 6);
        let reopened = market_installed(ws).unwrap();
        assert_eq!(reopened["revision"], 6);
        assert!(reopened["installed"].as_array().unwrap().is_empty());
        assert!(reopened["subscriptions"].as_array().unwrap().is_empty());
        let p_final = preview(ws, id, "1.0.0");
        assert_eq!(p_final["currentState"], "r6:absent");
    }

    #[test]
    fn concurrent_confirmation_allows_only_one_winner_without_overwrite() {
        use std::sync::{Arc, Barrier};

        let id = "public-table-completeness";
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().to_path_buf();
        install(&ws, id, "1.0.0");
        let p_a = preview(&ws, id, "2.0.0");
        let p_b = preview(&ws, id, "2.0.0");
        assert_ne!(p_a["previewToken"], p_b["previewToken"]);
        let payload_a = mutation_payload(&p_a, id, "2.0.0");
        let payload_b = mutation_payload(&p_b, id, "2.0.0");

        let barrier = Arc::new(Barrier::new(2));
        let mut handles = Vec::new();
        for payload in [payload_a, payload_b] {
            let ws_clone = ws.clone();
            let barrier_clone = barrier.clone();
            handles.push(std::thread::spawn(move || {
                barrier_clone.wait();
                market_upgrade(&ws_clone, &payload)
            }));
        }
        let results: Vec<Result<Value>> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        let successes = results.iter().filter(|result| result.is_ok()).count();
        assert_eq!(successes, 1, "exactly one concurrent mutation may commit");
        let loser = results
            .iter()
            .find_map(|result| result.as_ref().err())
            .expect("one racer must fail");
        assert!(
            loser.contains("状态已变化") || loser.contains("令牌"),
            "{loser}"
        );

        let state = market_installed(&ws).unwrap();
        assert_eq!(state["revision"], 2);
        assert_eq!(state["installed"][0]["version"], "2.0.0");
        let v2 = find_version(find_item(id).unwrap(), "2.0.0").unwrap();
        let (ver, digest, snapshot) = artifact_row(&ws, id);
        assert_eq!(ver, "2.0.0");
        assert_eq!(digest, version_digest(v2));
        assert_eq!(snapshot, v2.snapshot);

        // Same token raced by two callers: only one can consume it.
        let dir_same = tempfile::tempdir().unwrap();
        let ws_same = dir_same.path().to_path_buf();
        install(&ws_same, id, "1.0.0");
        let p = preview(&ws_same, id, "2.0.0");
        let payload = mutation_payload(&p, id, "2.0.0");
        let barrier = Arc::new(Barrier::new(2));
        let mut handles = Vec::new();
        for _ in 0..2 {
            let ws_clone = ws_same.clone();
            let barrier_clone = barrier.clone();
            let payload_clone = payload.clone();
            handles.push(std::thread::spawn(move || {
                barrier_clone.wait();
                market_upgrade(&ws_clone, &payload_clone)
            }));
        }
        let results: Vec<Result<Value>> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        let loser = results
            .iter()
            .find_map(|result| result.as_ref().err())
            .expect("same token must not be reusable");
        assert!(loser.contains("令牌无效或已使用"), "{loser}");
        let state_same = market_installed(&ws_same).unwrap();
        assert_eq!(state_same["revision"], 2);
        assert_eq!(state_same["installed"][0]["version"], "2.0.0");
    }

    #[test]
    fn legacy_three_table_market_db_is_read_only_compatible_until_real_write() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let id = "public-page-metadata-reader";
        let item = find_item(id).unwrap();
        let v1 = find_version(item, "1.0.0").unwrap();
        let v2 = find_version(item, "2.0.0").unwrap();
        let d1 = version_digest(v1);
        let old_db = market_db_path(ws);
        {
            let conn = Connection::open(&old_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE market_installed (\
                   extension_id TEXT PRIMARY KEY NOT NULL,\
                   kind TEXT NOT NULL,\
                   version TEXT NOT NULL,\
                   digest TEXT NOT NULL,\
                   enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),\
                   installed_at TEXT NOT NULL,\
                   updated_at TEXT NOT NULL\
                 );\
                 CREATE TABLE market_artifacts (\
                   extension_id TEXT NOT NULL,\
                   version TEXT NOT NULL,\
                   digest TEXT NOT NULL,\
                   snapshot_json TEXT NOT NULL,\
                   created_at TEXT NOT NULL,\
                   PRIMARY KEY (extension_id, version)\
                 );\
                 CREATE TABLE market_subscriptions (\
                   extension_id TEXT PRIMARY KEY NOT NULL,\
                   updated_at TEXT NOT NULL\
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO market_installed \
                 (extension_id, kind, version, digest, enabled, installed_at, updated_at) \
                 VALUES (?1, 'mcp', '1.0.0', ?2, 1, 'legacy-created', 'legacy-updated')",
                params![id, d1],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO market_artifacts \
                 (extension_id, version, digest, snapshot_json, created_at) \
                 VALUES (?1, '1.0.0', ?2, ?3, 'legacy-created')",
                params![id, d1, v1.snapshot],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO market_subscriptions (extension_id, updated_at) VALUES (?1, 'legacy-created')",
                params![id],
            )
            .unwrap();
        }
        let before_bytes = fs::read(&old_db).unwrap();

        let listed = market_list(ws).unwrap();
        assert_eq!(listed["revision"], 0);
        let installed = market_installed(ws).unwrap();
        assert_eq!(installed["revision"], 0);
        assert_eq!(installed["installed"][0]["version"], "1.0.0");
        assert_eq!(installed["installed"][0]["enabled"], true);
        assert_eq!(
            installed["installed"][0]["currentState"],
            format!("r0:1.0.0:{d1}:enabled")
        );
        assert_eq!(installed["subscriptions"][0], id);
        let searched = market_search(ws, &json!({ "query": "元数据" })).unwrap();
        assert_eq!(searched["revision"], 0);
        assert!(searched["total"].as_u64().unwrap() >= 1);

        let p = preview(ws, id, "2.0.0");
        assert_eq!(p["revision"], 0);
        assert_eq!(p["action"], "upgrade");
        assert_eq!(p["currentState"], format!("r0:1.0.0:{d1}:enabled"));
        assert_eq!(p["previewToken"].as_str().unwrap().len(), 36);

        {
            let conn =
                Connection::open_with_flags(&old_db, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
            let has_meta: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'market_meta'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(
                has_meta, 0,
                "read-only operations must not add market_meta to an old DB"
            );
            let installed_rows: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM market_installed WHERE extension_id = ?1",
                    params![id],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(installed_rows, 1);
        }
        assert_eq!(
            fs::read(&old_db).unwrap(),
            before_bytes,
            "read-only operations must not write"
        );

        let upgraded = market_upgrade(ws, &mutation_payload(&p, id, "2.0.0")).unwrap();
        assert_eq!(upgraded["revision"], 1);
        assert_eq!(upgraded["action"], "upgrade");
        assert_eq!(upgraded["installed"]["version"], "2.0.0");
        assert_eq!(
            upgraded["installed"]["enabled"], true,
            "legacy explicit marker is preserved"
        );
        let (ver, digest, snapshot) = artifact_row(ws, id);
        assert_eq!(ver, "2.0.0");
        assert_eq!(digest, version_digest(v2));
        assert_eq!(snapshot, v2.snapshot);
        {
            let conn =
                Connection::open_with_flags(&old_db, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
            let epoch: i64 = conn
                .query_row(
                    "SELECT value FROM market_meta WHERE key = 'epoch'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(epoch, 1);
        }

        // Reopen keeps epoch; uninstall of the last item must not reset it.
        let p_uninstall = preview(ws, id, "2.0.0");
        let uninstalled = market_uninstall(
            ws,
            &json!({ "id": id, "expectedState": p_uninstall["currentState"], "confirmed": true }),
        )
        .unwrap();
        assert_eq!(uninstalled["revision"], 2);
        let after = market_installed(ws).unwrap();
        assert_eq!(after["revision"], 2);
        assert!(after["installed"].as_array().unwrap().is_empty());
        assert!(after["subscriptions"].as_array().unwrap().is_empty());
        let conn = Connection::open_with_flags(&old_db, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let epoch: i64 = conn
            .query_row(
                "SELECT value FROM market_meta WHERE key = 'epoch'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(epoch, 2);
        assert_eq!(preview(ws, id, "1.0.0")["currentState"], "r2:absent");
    }
}
