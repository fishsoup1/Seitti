use crate::error::{AppError, ErrorCode};
use crate::model::{
    BrowserKind, EnvironmentMode, RunSnapshot, RuntimeEnvironment, SNAPSHOT_SCHEMA_VERSION,
    ValidatedEnvironmentFields, WindowMode,
};
use crate::util::new_id;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::json;
use std::path::Path;
use std::time::Duration;

pub const SCHEMA_VERSION: i64 = 1;

const SELECT_ENV_COLUMNS: &str = "id, name, mode, browser_kind, browser_path, cdp_endpoint, window_mode, enabled, is_default, revision, created_at_ms, updated_at_ms";

const SCHEMA_V1_SQL: &str = r#"
CREATE TABLE runtime_environments (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    mode TEXT NOT NULL DEFAULT 'standard' CHECK (mode IN ('standard', 'firefox', 'fingerprint', 'attach')),
    browser_kind TEXT NOT NULL CHECK (browser_kind IN ('edge', 'chrome', 'firefox')),
    browser_path TEXT,
    cdp_endpoint TEXT,
    window_mode TEXT NOT NULL CHECK (window_mode IN ('visible', 'headless')),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    is_default INTEGER NOT NULL CHECK (is_default IN (0, 1)),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE UNIQUE INDEX runtime_environments_single_default
    ON runtime_environments (is_default) WHERE is_default = 1;

CREATE TABLE run_snapshots (
    id TEXT PRIMARY KEY NOT NULL,
    environment_id TEXT NOT NULL,
    spec_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);

CREATE TRIGGER run_snapshots_no_update
    BEFORE UPDATE ON run_snapshots
    BEGIN
        SELECT RAISE(ABORT, 'run snapshot is immutable');
    END;

CREATE TRIGGER run_snapshots_no_delete
    BEFORE DELETE ON run_snapshots
    BEGIN
        SELECT RAISE(ABORT, 'run snapshot is immutable');
    END;
"#;

pub struct EnvironmentStore {
    conn: Connection,
}

impl EnvironmentStore {
    pub fn open(path: &Path) -> Result<Self, AppError> {
        let conn = Connection::open(path).map_err(|e| AppError::storage("open_database", e))?;
        Self::from_connection(conn)
    }

    fn from_connection(mut conn: Connection) -> Result<Self, AppError> {
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|e| AppError::storage("busy_timeout", e))?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;",
        )
        .map_err(|e| AppError::storage("init_pragmas", e))?;
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|e| AppError::storage("read_user_version", e))?;
        if version == 0 {
            let tx = conn
                .transaction()
                .map_err(|e| AppError::storage("begin_schema_init", e))?;
            tx.execute_batch(SCHEMA_V1_SQL)
                .map_err(|e| AppError::storage("apply_schema_v1", e))?;
            tx.pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(|e| AppError::storage("write_user_version", e))?;
            tx.commit()
                .map_err(|e| AppError::storage("commit_schema_v1", e))?;
        } else if version != SCHEMA_VERSION {
            return Err(AppError::schema_unsupported(format!(
                "数据库 schema 版本 {version} 不受支持（当前仅支持 {SCHEMA_VERSION}）"
            ))
            .with_details(json!({ "found": version, "supported": SCHEMA_VERSION })));
        }
        ensure_environment_mode_columns(&mut conn)?;
        Ok(Self { conn })
    }

    pub fn schema_version(&self) -> Result<i64, AppError> {
        self.conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|e| AppError::storage("read_user_version", e))
    }

    pub fn list_environments(&self) -> Result<Vec<RuntimeEnvironment>, AppError> {
        let sql = format!(
            "SELECT {SELECT_ENV_COLUMNS} FROM runtime_environments ORDER BY created_at_ms ASC, name_key ASC"
        );
        let mut stmt = self
            .conn
            .prepare(&sql)
            .map_err(|e| AppError::storage("list_environments_prepare", e))?;
        let rows = stmt
            .query_map([], map_env_row)
            .map_err(|e| AppError::storage("list_environments_query", e))?;
        let mut result = Vec::new();
        for row in rows {
            result.push(row.map_err(|e| map_db_err("list_environments", e))?);
        }
        Ok(result)
    }

    pub fn get_environment(&self, id: &str) -> Result<RuntimeEnvironment, AppError> {
        fetch_environment(&self.conn, id)?.ok_or_else(|| {
            AppError::not_found("运行环境不存在").with_details(json!({ "id": id }))
        })
    }

    pub fn get_default_environment(&self) -> Result<Option<RuntimeEnvironment>, AppError> {
        let sql = format!(
            "SELECT {SELECT_ENV_COLUMNS} FROM runtime_environments WHERE is_default = 1 LIMIT 1"
        );
        self.conn
            .query_row(&sql, [], map_env_row)
            .optional()
            .map_err(|e| map_db_err("get_default_environment", e))
    }

    pub fn insert_environment(
        &mut self,
        fields: &ValidatedEnvironmentFields,
        requested_default: bool,
        now_ms: i64,
    ) -> Result<RuntimeEnvironment, AppError> {
        let tx = self
            .conn
            .transaction()
            .map_err(|e| AppError::storage("insert_environment_begin", e))?;
        let default_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM runtime_environments WHERE is_default = 1",
                [],
                |row| row.get(0),
            )
            .map_err(|e| AppError::storage("count_default_environments", e))?;

        if requested_default && default_count > 0 {
            return Err(AppError::conflict(
                "default_conflict",
                "已存在默认运行环境；切换默认环境请使用 environment.set_default",
            )
            .with_detail("requested_default", json!(true)));
        }
        if !requested_default && default_count == 0 {
            return Err(AppError::validation(
                "首个运行环境必须设为默认环境（is_default=true）",
            )
            .with_details(json!({ "field": "is_default" })));
        }

        let id = new_id();
        let is_default = i64::from(requested_default);
        tx.execute(
            "INSERT INTO runtime_environments
                (id, name, name_key, mode, browser_kind, browser_path, cdp_endpoint, window_mode, enabled, is_default, revision, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ?11, ?11)",
            params![
                id,
                fields.name,
                fields.name_key,
                fields.mode.as_str(),
                fields.browser_kind.as_str(),
                fields.browser_path,
                fields.cdp_endpoint,
                fields.window_mode.as_str(),
                i64::from(fields.enabled),
                is_default,
                now_ms,
            ],
        )
        .map_err(|e| map_db_err("insert_environment", e))?;

        let created = fetch_environment(&tx, &id)?
            .ok_or_else(|| AppError::internal("插入运行环境后无法读取记录"))?;
        tx.commit()
            .map_err(|e| AppError::storage("insert_environment_commit", e))?;
        Ok(created)
    }

    pub fn update_environment(
        &mut self,
        id: &str,
        fields: &ValidatedEnvironmentFields,
        expected_revision: u64,
        now_ms: i64,
    ) -> Result<RuntimeEnvironment, AppError> {
        let tx = self
            .conn
            .transaction()
            .map_err(|e| AppError::storage("update_environment_begin", e))?;
        let current = fetch_environment(&tx, id)?.ok_or_else(|| {
            AppError::not_found("运行环境不存在").with_details(json!({ "id": id }))
        })?;
        if current.revision != expected_revision {
            return Err(revision_conflict(expected_revision, current.revision));
        }
        if current.is_default && !fields.enabled {
            return Err(AppError::conflict(
                "default_cannot_be_disabled",
                "默认运行环境不可禁用；请先通过 environment.set_default 切换默认环境",
            )
            .with_detail("id", json!(id)));
        }

        let changed = tx
            .execute(
                "UPDATE runtime_environments
                 SET name = ?1, name_key = ?2, mode = ?3, browser_kind = ?4, browser_path = ?5,
                     cdp_endpoint = ?6, window_mode = ?7, enabled = ?8, revision = ?9, updated_at_ms = ?10
                 WHERE id = ?11 AND revision = ?12",
                params![
                    fields.name,
                    fields.name_key,
                    fields.mode.as_str(),
                    fields.browser_kind.as_str(),
                    fields.browser_path,
                    fields.cdp_endpoint,
                    fields.window_mode.as_str(),
                    i64::from(fields.enabled),
                    (current.revision + 1) as i64,
                    now_ms,
                    id,
                    expected_revision as i64,
                ],
            )
            .map_err(|e| map_db_err("update_environment", e))?;
        if changed != 1 {
            return Err(revision_conflict(expected_revision, current.revision));
        }

        let updated = fetch_environment(&tx, id)?
            .ok_or_else(|| AppError::internal("更新运行环境后无法读取记录"))?;
        tx.commit()
            .map_err(|e| AppError::storage("update_environment_commit", e))?;
        Ok(updated)
    }

    pub fn set_default_environment(
        &mut self,
        id: &str,
        expected_revision: u64,
        now_ms: i64,
    ) -> Result<RuntimeEnvironment, AppError> {
        let tx = self
            .conn
            .transaction()
            .map_err(|e| AppError::storage("set_default_begin", e))?;
        let target = fetch_environment(&tx, id)?.ok_or_else(|| {
            AppError::not_found("运行环境不存在").with_details(json!({ "id": id }))
        })?;
        if target.revision != expected_revision {
            return Err(revision_conflict(expected_revision, target.revision));
        }
        if !target.enabled {
            return Err(AppError::conflict(
                "disabled_cannot_be_default",
                "已禁用的运行环境不能设为默认环境",
            )
            .with_detail("id", json!(id)));
        }
        if target.is_default {
            tx.commit()
                .map_err(|e| AppError::storage("set_default_commit", e))?;
            return Ok(target);
        }

        tx.execute(
            "UPDATE runtime_environments
             SET is_default = 0, revision = revision + 1, updated_at_ms = ?1
             WHERE is_default = 1 AND id <> ?2",
            params![now_ms, id],
        )
        .map_err(|e| map_db_err("clear_previous_default", e))?;

        let changed = tx
            .execute(
                "UPDATE runtime_environments
                 SET is_default = 1, revision = revision + 1, updated_at_ms = ?1
                 WHERE id = ?2 AND revision = ?3",
                params![now_ms, id, expected_revision as i64],
            )
            .map_err(|e| map_db_err("set_default_environment", e))?;
        if changed != 1 {
            return Err(revision_conflict(expected_revision, target.revision));
        }

        let updated = fetch_environment(&tx, id)?
            .ok_or_else(|| AppError::internal("切换默认环境后无法读取记录"))?;
        tx.commit()
            .map_err(|e| AppError::storage("set_default_commit", e))?;
        Ok(updated)
    }

    pub fn delete_environment(&mut self, id: &str, expected_revision: u64) -> Result<(), AppError> {
        let tx = self
            .conn
            .transaction()
            .map_err(|e| AppError::storage("delete_environment_begin", e))?;
        let target = fetch_environment(&tx, id)?.ok_or_else(|| {
            AppError::not_found("运行环境不存在").with_details(json!({ "id": id }))
        })?;
        if target.revision != expected_revision {
            return Err(revision_conflict(expected_revision, target.revision));
        }
        if target.is_default {
            let total: i64 = tx
                .query_row("SELECT COUNT(*) FROM runtime_environments", [], |row| row.get(0))
                .map_err(|e| AppError::storage("count_environments", e))?;
            if total > 1 {
                return Err(AppError::conflict(
                    "default_must_be_reassigned_first",
                    "默认运行环境不可直接删除；请先把其他环境设为默认",
                )
                .with_detail("id", json!(id))
                .with_detail("total", json!(total)));
            }
        }
        let changed = tx
            .execute(
                "DELETE FROM runtime_environments WHERE id = ?1 AND revision = ?2",
                params![id, expected_revision as i64],
            )
            .map_err(|e| map_db_err("delete_environment", e))?;
        if changed != 1 {
            return Err(revision_conflict(expected_revision, target.revision));
        }
        tx.commit()
            .map_err(|e| AppError::storage("delete_environment_commit", e))?;
        Ok(())
    }

    pub fn insert_snapshot(&mut self, snapshot: &RunSnapshot) -> Result<(), AppError> {
        let spec_json = serde_json::to_string(snapshot)
            .map_err(|e| AppError::internal(format!("序列化运行快照失败: {e}")))?;
        self.conn
            .execute(
                "INSERT INTO run_snapshots (id, environment_id, spec_json, created_at_ms) VALUES (?1, ?2, ?3, ?4)",
                params![
                    snapshot.snapshot_id,
                    snapshot.environment_id,
                    spec_json,
                    snapshot.created_at_ms
                ],
            )
            .map_err(|e| map_db_err("insert_snapshot", e))?;
        Ok(())
    }

    pub fn get_snapshot(&self, snapshot_id: &str) -> Result<RunSnapshot, AppError> {
        let spec_json: Option<String> = self
            .conn
            .query_row(
                "SELECT spec_json FROM run_snapshots WHERE id = ?1",
                params![snapshot_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| map_db_err("get_snapshot", e))?;
        let Some(spec_json) = spec_json else {
            return Err(AppError::not_found("运行快照不存在")
                .with_details(json!({ "snapshot_id": snapshot_id })));
        };
        decode_snapshot(&spec_json)
    }

    pub fn list_snapshots(&self) -> Result<Vec<RunSnapshot>, AppError> {
        let mut stmt = self
            .conn
            .prepare("SELECT spec_json FROM run_snapshots ORDER BY created_at_ms DESC, id ASC")
            .map_err(|e| AppError::storage("list_snapshots_prepare", e))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| AppError::storage("list_snapshots_query", e))?;
        let mut snapshots = Vec::new();
        for row in rows {
            let spec_json = row.map_err(|e| map_db_err("list_snapshots", e))?;
            snapshots.push(decode_snapshot(&spec_json)?);
        }
        Ok(snapshots)
    }
}

fn decode_snapshot(spec_json: &str) -> Result<RunSnapshot, AppError> {
    let snapshot: RunSnapshot = serde_json::from_str(spec_json).map_err(|e| {
        AppError::new(ErrorCode::Storage, format!("运行快照数据损坏，无法解析: {e}"))
    })?;
    if snapshot.schema_version != SNAPSHOT_SCHEMA_VERSION {
        return Err(AppError::schema_unsupported(format!(
            "运行快照 schema 版本 {} 不受支持（当前仅支持 {}）",
            snapshot.schema_version, SNAPSHOT_SCHEMA_VERSION
        )));
    }
    Ok(snapshot)
}

fn revision_conflict(expected: u64, actual: u64) -> AppError {
    AppError::conflict("revision_conflict", "运行环境已被其他操作修改，请刷新后重试")
        .with_detail("expected_revision", json!(expected))
        .with_detail("actual_revision", json!(actual))
}

fn ensure_environment_mode_columns(conn: &mut Connection) -> Result<(), AppError> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(runtime_environments)")
        .map_err(|e| AppError::storage("inspect_runtime_environments", e))?;
    let mut columns = std::collections::HashSet::new();
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| AppError::storage("inspect_runtime_environments", e))?;
    for row in rows {
        columns.insert(row.map_err(|e| map_db_err("inspect_runtime_environments", e))?);
    }
    drop(stmt);
    if !columns.contains("mode") {
        conn.execute(
            "ALTER TABLE runtime_environments ADD COLUMN mode TEXT NOT NULL DEFAULT 'standard' CHECK (mode IN ('standard', 'firefox', 'fingerprint', 'attach'))",
            [],
        )
        .map_err(|e| AppError::storage("migrate_runtime_environments_mode", e))?;
    }
    if !columns.contains("cdp_endpoint") {
        conn.execute("ALTER TABLE runtime_environments ADD COLUMN cdp_endpoint TEXT", [])
            .map_err(|e| AppError::storage("migrate_runtime_environments_cdp_endpoint", e))?;
    }
    ensure_environment_constraints(conn)?;
    Ok(())
}

/// SQLite cannot alter CHECK constraints in place. Databases created before
/// Firefox/Camoucat support are rebuilt once, preserving all rows and moving
/// legacy Chromium fingerprint environments onto the Camoucat/Firefox engine.
fn ensure_environment_constraints(conn: &mut Connection) -> Result<(), AppError> {
    let table_sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runtime_environments'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| AppError::storage("inspect_runtime_environments_sql", e))?;
    let Some(table_sql) = table_sql else {
        return Ok(());
    };
    let lowered = table_sql.to_ascii_lowercase();
    let needs_rebuild = !lowered.contains("'firefox'") || !lowered.contains("'standard', 'firefox'");
    if !needs_rebuild {
        return Ok(());
    }
    let tx = conn
        .transaction()
        .map_err(|e| AppError::storage("begin_environment_constraints_migration", e))?;
    tx.execute_batch(
        r#"
CREATE TABLE runtime_environments_next (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    mode TEXT NOT NULL DEFAULT 'standard' CHECK (mode IN ('standard', 'firefox', 'fingerprint', 'attach')),
    browser_kind TEXT NOT NULL CHECK (browser_kind IN ('edge', 'chrome', 'firefox')),
    browser_path TEXT,
    cdp_endpoint TEXT,
    window_mode TEXT NOT NULL CHECK (window_mode IN ('visible', 'headless')),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    is_default INTEGER NOT NULL CHECK (is_default IN (0, 1)),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
INSERT INTO runtime_environments_next
    (id, name, name_key, mode, browser_kind, browser_path, cdp_endpoint, window_mode,
     enabled, is_default, revision, created_at_ms, updated_at_ms)
SELECT id, name, name_key, mode, browser_kind, browser_path, cdp_endpoint, window_mode,
       enabled, is_default, revision, created_at_ms, updated_at_ms
FROM runtime_environments;
DROP TABLE runtime_environments;
ALTER TABLE runtime_environments_next RENAME TO runtime_environments;
CREATE UNIQUE INDEX runtime_environments_single_default
    ON runtime_environments (is_default) WHERE is_default = 1;
UPDATE runtime_environments
SET browser_kind = 'firefox', browser_path = NULL
WHERE mode = 'fingerprint';
"#,
    )
    .map_err(|e| AppError::storage("migrate_runtime_environments_constraints", e))?;
    tx.commit()
        .map_err(|e| AppError::storage("commit_environment_constraints_migration", e))?;
    Ok(())
}

fn fetch_environment(conn: &Connection, id: &str) -> Result<Option<RuntimeEnvironment>, AppError> {
    let sql = format!("SELECT {SELECT_ENV_COLUMNS} FROM runtime_environments WHERE id = ?1");
    conn.query_row(&sql, params![id], map_env_row)
        .optional()
        .map_err(|e| map_db_err("fetch_environment", e))
}

fn map_env_row(row: &Row<'_>) -> rusqlite::Result<RuntimeEnvironment> {
    let kind_raw: String = row.get("browser_kind")?;
    let mode_raw: String = row.get("mode")?;
    let window_raw: String = row.get("window_mode")?;
    let browser_kind = BrowserKind::parse(&kind_raw)
        .map_err(|e| conversion_error("browser_kind", e.message))?;
    let mode = EnvironmentMode::parse(&mode_raw)
        .map_err(|e| conversion_error("mode", e.message))?;
    let window_mode =
        WindowMode::parse(&window_raw).map_err(|e| conversion_error("window_mode", e.message))?;
    Ok(RuntimeEnvironment {
        id: row.get("id")?,
        name: row.get("name")?,
        mode,
        browser_kind,
        browser_path: row.get("browser_path")?,
        window_mode,
        cdp_endpoint: row.get("cdp_endpoint")?,
        enabled: row.get::<_, i64>("enabled")? != 0,
        is_default: row.get::<_, i64>("is_default")? != 0,
        revision: row.get::<_, i64>("revision")? as u64,
        created_at_ms: row.get("created_at_ms")?,
        updated_at_ms: row.get("updated_at_ms")?,
    })
}

fn conversion_error(column: &str, message: String) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        0,
        rusqlite::types::Type::Text,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("列 {column} 数据非法: {message}"),
        )),
    )
}

fn map_db_err(context: &str, err: rusqlite::Error) -> AppError {
    if let rusqlite::Error::SqliteFailure(sqlite_err, message) = &err {
        if sqlite_err.code == rusqlite::ErrorCode::ConstraintViolation {
            let text = message.clone().unwrap_or_default();
            if text.contains("runtime_environments.name_key") {
                return AppError::conflict("duplicate_name", "环境名称已存在（不区分大小写）")
                    .with_detail("field", json!("name"));
            }
            if text.contains("is_default") {
                return AppError::conflict("default_conflict", "已存在默认运行环境");
            }
            if text.contains("immutable") {
                return AppError::conflict("snapshot_immutable", "运行快照不可修改或删除");
            }
            return AppError::validation(format!("数据约束校验失败（{context}）"))
                .with_details(json!({ "context": context, "constraint": text }));
        }
    }
    AppError::storage(context, err)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::validate_fields;
    use tempfile::TempDir;

    fn legacy_schema_sql() -> &'static str {
        r#"
PRAGMA user_version = 1;
CREATE TABLE runtime_environments (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    mode TEXT NOT NULL DEFAULT 'standard' CHECK (mode IN ('standard', 'fingerprint', 'attach')),
    browser_kind TEXT NOT NULL CHECK (browser_kind IN ('edge', 'chrome')),
    browser_path TEXT,
    cdp_endpoint TEXT,
    window_mode TEXT NOT NULL CHECK (window_mode IN ('visible', 'headless')),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    is_default INTEGER NOT NULL CHECK (is_default IN (0, 1)),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX runtime_environments_single_default
    ON runtime_environments (is_default) WHERE is_default = 1;
INSERT INTO runtime_environments
    (id, name, name_key, mode, browser_kind, browser_path, cdp_endpoint, window_mode,
     enabled, is_default, revision, created_at_ms, updated_at_ms)
VALUES
    ('env-fp', '旧指纹 Chrome', '旧指纹 chrome', 'fingerprint', 'chrome',
     'C:\Program Files\Google\Chrome\Application\chrome.exe', NULL, 'headless', 1, 1, 2, 100, 100);
"#
    }

    #[test]
    fn legacy_fingerprint_rows_migrate_to_camoucat_firefox() {
        let temp = TempDir::new().unwrap();
        let path = temp.path().join("legacy.sqlite3");
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(legacy_schema_sql()).unwrap();
        }
        let mut store = EnvironmentStore::open(&path).unwrap();
        let migrated = store.get_environment("env-fp").unwrap();
        assert_eq!(migrated.mode, EnvironmentMode::Fingerprint);
        assert_eq!(migrated.browser_kind, BrowserKind::Firefox);
        assert!(migrated.browser_path.is_none());
        assert_eq!(migrated.revision, 2);
        assert!(migrated.is_default);

        let mut fields = validate_fields(
            "Firefox 隔离",
            EnvironmentMode::Firefox,
            BrowserKind::Firefox,
            None,
            None,
            crate::model::WindowMode::Headless,
            true,
        )
        .unwrap();
        fields.browser_path = None;
        let created = store.insert_environment(&fields, false, 200).unwrap();
        assert_eq!(created.mode, EnvironmentMode::Firefox);
        assert_eq!(created.browser_kind, BrowserKind::Firefox);
    }
}
