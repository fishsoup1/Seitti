//! Unified `opensilk.sqlite` schema (`docs/PRD.md` §5.3) with SQLite WAL + FTS5.

use crate::Result;
use rusqlite::{Connection, params};
use serde_json::{Value, json};

pub const CORE_SYSTEM_TABLES: &[&str] = &[
    "task_groups",
    "task_recycle",
    "tasks",
    "ordinary_rule_previous",
    "templates",
    "templates_fts",
    "template_params",
    "schedules",
    "runs",
    "run_items",
    "run_logs",
    "checkpoints",
    "datasets",
    "site_sessions",
    "proxies",
    "notifiers",
    "app_settings",
    "metrics_daily",
    "export_jobs",
    "recognition_feedback",
    "local_inbox",
    "mcp_servers",
    "task_lifecycle_events",
    "_ingest_runs",
    "_change_events",
    "_ttl_cache",
];

pub fn is_system_table(name: &str) -> bool {
    name.starts_with("sqlite_")
        || name.starts_with("templates_fts")
        || CORE_SYSTEM_TABLES.contains(&name)
}

const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS task_groups (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    group_id TEXT NOT NULL REFERENCES task_groups(id),
    urls_json TEXT NOT NULL,
    url_source TEXT NOT NULL DEFAULT 'manual',
    workflow_json TEXT NOT NULL,
    fields_json TEXT NOT NULL DEFAULT '[]',
    settings_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'ready',
    last_run_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_group_updated ON tasks(group_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS ordinary_rule_previous (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    summary_json TEXT NOT NULL,
    workflow_json TEXT NOT NULL,
    fields_json TEXT NOT NULL,
    saved_at TEXT NOT NULL,
    source TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    description TEXT NOT NULL DEFAULT '',
    engine_hint TEXT NOT NULL DEFAULT 'auto',
    uses INTEGER NOT NULL DEFAULT 0,
    favorite INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    params_json TEXT NOT NULL DEFAULT '[]',
    workflow_json TEXT NOT NULL DEFAULT '{}',
    recipe_json TEXT NOT NULL DEFAULT '{}'
);

CREATE VIRTUAL TABLE IF NOT EXISTS templates_fts USING fts5(
    id UNINDEXED,
    name,
    category,
    tags_text,
    description,
    tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS template_params (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    template_id TEXT NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
    param_key TEXT NOT NULL,
    label TEXT NOT NULL,
    param_type TEXT NOT NULL DEFAULT 'text',
    required INTEGER NOT NULL DEFAULT 1,
    default_value TEXT NOT NULL DEFAULT '',
    options_json TEXT NOT NULL DEFAULT '[]',
    UNIQUE(template_id, param_key)
);

CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    cron_expr TEXT NOT NULL DEFAULT '',
    interval_min INTEGER NOT NULL DEFAULT 0,
    overlap_policy TEXT NOT NULL DEFAULT 'skip',
    next_run_at TEXT NOT NULL DEFAULT '',
    last_run_at TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_recycle (task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE RESTRICT, batch_id TEXT NOT NULL, deleted_ms INTEGER NOT NULL, original_index INTEGER NOT NULL);
CREATE TRIGGER IF NOT EXISTS recycle_guard_task_update BEFORE UPDATE ON tasks WHEN EXISTS(SELECT 1 FROM task_recycle a WHERE a.task_id=OLD.id) BEGIN SELECT RAISE(ABORT,'任务在回收站，不能更改'); END;
CREATE TRIGGER IF NOT EXISTS recycle_guard_schedule_insert BEFORE INSERT ON schedules WHEN NEW.enabled<>0 AND EXISTS(SELECT 1 FROM task_recycle a WHERE a.task_id=NEW.task_id) BEGIN SELECT RAISE(ABORT,'回收站任务不能启用计划'); END;
CREATE TRIGGER IF NOT EXISTS recycle_guard_schedule_update BEFORE UPDATE ON schedules WHEN NEW.enabled<>0 AND EXISTS(SELECT 1 FROM task_recycle a WHERE a.task_id=NEW.task_id) BEGIN SELECT RAISE(ABORT,'回收站任务不能启用计划'); END;

CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    lot TEXT UNIQUE NOT NULL,
    env TEXT NOT NULL DEFAULT 'local',
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    item_count INTEGER NOT NULL DEFAULT 0,
    duplicate_count INTEGER NOT NULL DEFAULT 0,
    avg_per_min INTEGER NOT NULL DEFAULT 0,
    warning_text TEXT NOT NULL DEFAULT '',
    stats_json TEXT NOT NULL DEFAULT '{}',
    export_status TEXT NOT NULL DEFAULT '未导出',
    exported_at TEXT NOT NULL DEFAULT '',
    backup_status TEXT NOT NULL DEFAULT '未备份'
);
CREATE INDEX IF NOT EXISTS idx_runs_task_started ON runs(task_id, started_at DESC);

CREATE TABLE IF NOT EXISTS run_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    batch_no INTEGER NOT NULL DEFAULT 1,
    item_index INTEGER NOT NULL,
    data_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_items_run_idx ON run_items(run_id, item_index);

CREATE TABLE IF NOT EXISTS run_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    step_id TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_logs_run_ts ON run_logs(run_id, ts DESC);

CREATE TABLE IF NOT EXISTS checkpoints (
    task_id TEXT PRIMARY KEY,
    workflow_name TEXT NOT NULL,
    status TEXT NOT NULL,
    resume_plan_json TEXT NOT NULL,
    events_json TEXT NOT NULL DEFAULT '[]',
    updated_at_ms INTEGER NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS datasets (
    table_name TEXT PRIMARY KEY,
    task_id TEXT NOT NULL DEFAULT '',
    workflow_name TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    row_count INTEGER NOT NULL DEFAULT 0,
    columns_json TEXT NOT NULL DEFAULT '[]',
    dedup_fields_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS site_sessions (
    id TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    storage_state_path TEXT NOT NULL DEFAULT '',
    cookies_json TEXT NOT NULL DEFAULT '[]',
    saved_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_site_sessions_domain ON site_sessions(domain);

CREATE TABLE IF NOT EXISTS proxies (
    id TEXT PRIMARY KEY,
    protocol TEXT NOT NULL DEFAULT 'http',
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    region TEXT NOT NULL DEFAULT '',
    secret_ref TEXT NOT NULL DEFAULT '',
    health_score REAL NOT NULL DEFAULT 1.0,
    fail_count INTEGER NOT NULL DEFAULT 0,
    cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    stats_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifiers (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    config_json TEXT NOT NULL DEFAULT '{}',
    secret_ref TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS metrics_daily (
    day TEXT PRIMARY KEY,
    runs_total INTEGER NOT NULL DEFAULT 0,
    runs_ok INTEGER NOT NULL DEFAULT 0,
    runs_failed INTEGER NOT NULL DEFAULT 0,
    rows_captured INTEGER NOT NULL DEFAULT 0,
    proxy_errors INTEGER NOT NULL DEFAULT 0,
    ai_tokens INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS export_jobs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    lot TEXT NOT NULL,
    format TEXT NOT NULL,
    fields_json TEXT NOT NULL,
    path TEXT NOT NULL,
    status TEXT NOT NULL,
    file_count INTEGER NOT NULL DEFAULT 1,
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    finished_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recognition_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at TEXT NOT NULL
);
-- Only future, committed source events; presentation data is deliberately coarse.
CREATE TABLE IF NOT EXISTS local_inbox(
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 kind TEXT NOT NULL CHECK(kind IN ('feedback','export_ok','export_fail')),
 units INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL, is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0,1))
);
CREATE INDEX IF NOT EXISTS local_inbox_unread ON local_inbox(is_read,seq);
CREATE TRIGGER IF NOT EXISTS local_inbox_feedback_new AFTER INSERT ON recognition_feedback
BEGIN INSERT INTO local_inbox(kind,units,at) VALUES('feedback',0,NEW.created_at); END;
CREATE TRIGGER IF NOT EXISTS local_inbox_export_new AFTER INSERT ON export_jobs
WHEN NEW.status IN ('completed','failed')
BEGIN INSERT INTO local_inbox(kind,units,at) VALUES(CASE WHEN NEW.status='completed' THEN 'export_ok' ELSE 'export_fail' END,CASE WHEN NEW.status='completed' THEN MAX(0,NEW.file_count) ELSE 0 END,NEW.finished_at); END;


CREATE TABLE IF NOT EXISTS _ingest_runs (
    run_id INTEGER PRIMARY KEY AUTOINCREMENT,
    workflow_name TEXT NOT NULL,
    source_url TEXT NOT NULL,
    table_name TEXT NOT NULL,
    rows_received INTEGER NOT NULL,
    rows_upserted INTEGER NOT NULL,
    new_count INTEGER DEFAULT 0,
    changed_count INTEGER DEFAULT 0,
    same_count INTEGER DEFAULT 0,
    dedup_fields TEXT NOT NULL,
    ingested_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS _change_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL,
    table_name TEXT NOT NULL,
    row_hash TEXT NOT NULL,
    key_summary TEXT NOT NULL,
    change_kind TEXT NOT NULL,
    diff_json TEXT NOT NULL,
    recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS _ttl_cache (
    namespace TEXT NOT NULL,
    cache_key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    expires_at REAL NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (namespace, cache_key)
);

CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    transport TEXT NOT NULL DEFAULT 'stdio',
    command TEXT NOT NULL DEFAULT '',
    args_json TEXT NOT NULL DEFAULT '[]',
    url TEXT NOT NULL DEFAULT '',
    env_keys_json TEXT NOT NULL DEFAULT '[]',
    secret_ref TEXT NOT NULL DEFAULT '',
    read_only_only INTEGER NOT NULL DEFAULT 1,
    timeout_sec INTEGER NOT NULL DEFAULT 15,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_tools_json TEXT NOT NULL DEFAULT '[]',
    last_probe_at TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_lifecycle_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_name TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    run_id TEXT NOT NULL DEFAULT '',
    engine TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lifecycle_events_run ON task_lifecycle_events(run_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_lifecycle_events_name ON task_lifecycle_events(event_name, id DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_task_id ON runs(task_id);
CREATE INDEX IF NOT EXISTS idx_run_logs_run_id ON run_logs(run_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_proxies_endpoint ON proxies(protocol, host, port);
CREATE INDEX IF NOT EXISTS idx_proxies_healthy ON proxies(enabled, cooldown_until_ms, health_score DESC);
CREATE INDEX IF NOT EXISTS idx_schedules_enabled ON schedules(enabled);
CREATE INDEX IF NOT EXISTS idx_checkpoints_updated ON checkpoints(updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_change_events_run_table ON _change_events(run_id, table_name);
CREATE INDEX IF NOT EXISTS idx_ttl_cache_expires ON _ttl_cache(expires_at);
"#;

const SCHEMA_VERSION: i64 = 3;

/// 16 clean-room structural pattern templates (`docs/PRD.md` §4.1, zero commercial pricing/limits).
const SEED_TEMPLATES: &[(&str, &str, &str, &str, &str, &str)] = &[
    ("tpl_static_paginated_list", "静态分页列表采集", "列表分页", r#"["静态HTML","分页","Scrapy"]"#, "适用服务端渲染的通用列表与下一页链接结构，自动走 Scrapy 静态高速引擎。", "scrapy"),
    ("tpl_detail_drilldown", "列表穿透二级详情页", "详情下钻", r#"["详情页","二级穿透","关联合并"]"#, "从列表卡片自动进入每条详情页，合并提取主列表与详情正文/规格字段。", "auto"),
    ("tpl_infinite_scroll_feed", "无限滚动信息流采集", "滚动加载", r#"["无限滚动","Playwright","去重"]"#, "适配懒加载瀑布流与动态列表，自动滚动至底部并按行指纹增量去重。", "playwright"),
    ("tpl_load_more_button", "点击“加载更多”列表采集", "滚动加载", r#"["AJAX","加载更多","Playwright"]"#, "循环点击“加载更多”按钮等待新节点渲染后统一提取全量卡片数据。", "playwright"),
    ("tpl_form_keyword_search", "表单关键词检索结果采集", "交互表单", r#"["搜索框","文本列表","批量关键词"]"#, "按关键词列表循环输入检索词、触发提交并分页收集搜索结果。", "playwright"),
    ("tpl_category_tab_switch", "分类筛选 / 下拉切换采集", "交互表单", r#"["下拉框","分类切换","多维采集"]"#, "依次切换页面分类下拉框或筛选标签，合并提取各分类下的结构化条目。", "playwright"),
    ("tpl_html_table_extract", "标准 HTML 表格提取", "表格公告", r#"["表格","合并单元格","公告"]"#, "提取规范 `<table>` 列表及招投标/公告栏行列，自动对齐列头与字段名。", "scrapy"),
    ("tpl_json_api_pagination", "JSON API 分页接口采集", "接口数据", r#"["JSON","API","itemsKey"]"#, "直连结构化 JSON 接口，按 `itemsKey` 路径与页码模板高速抓取。", "scrapy"),
    ("tpl_ssr_hydration_extract", "SSR 内嵌状态 / JSON-LD 直提", "接口数据", r#"["__NEXT_DATA__","JSON-LD","免XPath"]"#, "直接解析页面内嵌结构化 JSON 状态块，避免脆弱 DOM 路径依赖。", "scrapy"),
    ("tpl_article_fit_markdown", "正文净室 Markdown 提取", "正文资讯", r#"["Fit Markdown","去噪","新闻资讯"]"#, "自动剪枝导航与广告侧栏，将详情页主体转为干净的 Markdown 文档。", "scrapy"),
    ("tpl_prelogin_session_list", "预登录会话受限列表采集", "登录态采集", r#"["预登录","Cookie","人工介入"]"#, "绑定本地持久登录态与人工校验暂停点，安全采集需登录的授权列表页。", "playwright"),
    ("tpl_url_batch_detail", "批量 URL 清单详情采集", "详情下钻", r#"["URLList","批量采集","详情提取"]"#, "导入批量详情页 URL 清单，按统一字段映射顺序抓取并写入 SQLite。", "auto"),
    ("tpl_media_links_collector", "图片与文档附件链接采集", "媒体附件", r#"["图片","PDF","附件下载"]"#, "批量提取页面主图、视频源与 PDF/文档下载链接，衔接本地文件下载器。", "auto"),
    ("tpl_kv_spec_table", "键值对规格参数（Label 锚定）", "详情下钻", r#"["KV锚定","稳定XPath","规格参数"]"#, "通过标签文本锚定相邻值节点，抵抗页面字段顺序变动。", "scrapy"),
    ("tpl_fixture_catalog_30", "本地夹具：3页×10条商品目录", "本地夹具", r#"["离线夹具","分页","验收测试"]"#, "配套内置离线 3 页商品夹具，用于零联网快速验证智能识别与 5 格式导出。", "auto"),
    ("tpl_fixture_scroll_25", "本地夹具：25条无限滚动流", "本地夹具", r#"["离线夹具","滚动","验收测试"]"#, "配套内置离线滚动流夹具，用于验证滚动去重与断点续采。", "auto"),
];

fn table_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let name: String = row.get(1).map_err(|e| e.to_string())?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn init_schema(conn: &Connection) -> Result<()> {
    let current_ver: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap_or(0);
    if current_ver == SCHEMA_VERSION {
        return Ok(());
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启数据库初始化事务失败：{e}"))?;
    tx.execute_batch(SCHEMA_SQL)
        .map_err(|e| format!("初始化 opensilk.sqlite 表结构失败：{e}"))?;
    if !table_has_column(&tx, "templates", "recipe_json")? {
        tx.execute(
            "ALTER TABLE templates ADD COLUMN recipe_json TEXT NOT NULL DEFAULT '{}'",
            [],
        )
        .map_err(|e| format!("升级 opensilk.sqlite 模板表失败：{e}"))?;
    }
    let ts = super::now_str();
    tx.execute(
        "INSERT OR IGNORE INTO task_groups (id, name, is_default, created_at, updated_at) VALUES (?1, ?2, 1, ?3, ?3)",
        params!["grp_default", "默认任务组", ts],
    )
    .map_err(|e| format!("初始化默认任务组失败：{e}"))?;

    let tpl_count: i64 = tx
        .query_row("SELECT COUNT(*) FROM templates", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if tpl_count == 0 {
        for &(id, name, category, tags_json, desc, engine_hint) in SEED_TEMPLATES {
            tx.execute(
                "INSERT OR IGNORE INTO templates (id, name, category, tags_json, description, engine_hint, uses, favorite, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, ?7)",
                params![id, name, category, tags_json, desc, engine_hint, ts],
            )
            .map_err(|e| format!("初始化模板种子失败：{e}"))?;
            sync_template_fts_row(&tx, id, name, category, tags_json, desc)?;
        }
    }
    tx.pragma_update(None, "user_version", SCHEMA_VERSION)
        .map_err(|e| format!("更新 opensilk.sqlite 版本失败：{e}"))?;
    tx.commit()
        .map_err(|e| format!("提交 opensilk.sqlite 初始化事务失败：{e}"))?;
    Ok(())
}

pub fn sync_template_fts_row(
    conn: &Connection,
    id: &str,
    name: &str,
    category: &str,
    tags_json: &str,
    description: &str,
) -> Result<()> {
    let tags_text = serde_json::from_str::<Vec<String>>(tags_json)
        .map(|v| v.join(" "))
        .unwrap_or_else(|_| tags_json.to_owned());
    conn.execute("DELETE FROM templates_fts WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO templates_fts (id, name, category, tags_text, description) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, name, category, tags_text, description],
    )
    .map_err(|e| format!("同步 FTS5 模板索引失败：{e}"))?;
    Ok(())
}

pub fn search_templates_fts(conn: &Connection, query: &str, limit: usize) -> Result<Vec<Value>> {
    let trimmed = query.trim();
    let lim = limit.clamp(1, 500) as i64;
    let mut rows_out = Vec::new();
    if trimmed.is_empty() {
        let mut stmt = conn
            .prepare("SELECT id, name, category, tags_json, description, engine_hint, uses, favorite, updated_at, params_json, recipe_json FROM templates ORDER BY favorite DESC, uses DESC, id ASC LIMIT ?1")
            .map_err(|e| e.to_string())?;
        let iter = stmt
            .query_map(params![lim], row_to_template_json)
            .map_err(|e| e.to_string())?;
        for r in iter {
            rows_out.push(r.map_err(|e| e.to_string())?);
        }
        return Ok(rows_out);
    }

    // Build safe FTS5 query (double-quoted phrase prefix tokens) + substring fallback for CJK
    let escaped_fts = trimmed
        .split_whitespace()
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{}\"*", t.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" ");
    let like = format!("%{trimmed}%");

    let mut stmt = conn
        .prepare(
            "SELECT t.id, t.name, t.category, t.tags_json, t.description, t.engine_hint, t.uses, t.favorite, t.updated_at, t.params_json, t.recipe_json
             FROM templates t
             WHERE t.id IN (SELECT id FROM templates_fts WHERE templates_fts MATCH ?1)
                OR t.name LIKE ?2
                OR t.category LIKE ?2
                OR t.tags_json LIKE ?2
                OR t.description LIKE ?2
             ORDER BY t.favorite DESC, t.uses DESC, t.id ASC
             LIMIT ?3",
        )
        .map_err(|e| format!("FTS5 模板检索查询失败：{e}"))?;

    let iter = stmt
        .query_map(params![escaped_fts, like, lim], row_to_template_json)
        .map_err(|e| format!("FTS5 模板检索执行失败：{e}"))?;
    for r in iter {
        rows_out.push(r.map_err(|e| e.to_string())?);
    }
    Ok(rows_out)
}

pub(crate) fn row_to_template_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let tags_raw: String = r.get(3)?;
    let tags: Value = serde_json::from_str(&tags_raw).unwrap_or_else(|_| json!([]));
    let params_raw: String = r.get(9)?;
    let params: Value = serde_json::from_str(&params_raw).unwrap_or_else(|_| json!([]));
    let recipe_raw: String = r.get(10)?;
    let recipe: Value = serde_json::from_str(&recipe_raw).unwrap_or_else(|_| json!({}));
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "name": r.get::<_, String>(1)?,
        "category": r.get::<_, String>(2)?,
        "tags": tags,
        "desc": r.get::<_, String>(4)?,
        "engineHint": r.get::<_, String>(5)?,
        "uses": r.get::<_, i64>(6)?,
        "favorite": r.get::<_, i64>(7)? != 0,
        "updatedAt": r.get::<_, String>(8)?,
        "params": params,
        "recipe": recipe,
    }))
}
