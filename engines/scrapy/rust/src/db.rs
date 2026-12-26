use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};

use crate::contract::{ADAPTER_VERSION, CONTRACT_VERSION, PROTOCOL_VERSION, SCHEMA_VERSION};
use crate::errors::{err, AppResult};

pub const SCHEMA_SQL: &str = include_str!("../../contracts/schema.sql");

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn open_db(path: &Path) -> AppResult<Connection> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_FULL_MUTEX,
    )?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=FULL;
         PRAGMA foreign_keys=ON;
         PRAGMA busy_timeout=5000;",
    )?;
    conn.execute_batch(SCHEMA_SQL)?;
    verify_schema_meta(&conn)?;
    Ok(conn)
}

fn verify_schema_meta(conn: &Connection) -> AppResult<()> {
    let checks = [
        ("schema_version", SCHEMA_VERSION.to_string()),
        ("contract_version", CONTRACT_VERSION.to_string()),
        ("protocol_version", PROTOCOL_VERSION.to_string()),
        ("adapter_version", ADAPTER_VERSION.to_string()),
    ];
    for (key, expected) in checks {
        let actual: Option<String> = conn
            .query_row(
                "SELECT value FROM phase2_schema_meta WHERE key = ?1",
                [key],
                |row| row.get(0),
            )
            .ok();
        if actual.as_deref() != Some(expected.as_str()) {
            return err(
                "schema_mismatch",
                format!("phase2 schema meta {key} expected {expected}, found {actual:?}"),
            );
        }
    }
    Ok(())
}

pub fn table_names(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut names = Vec::new();
    for row in rows {
        names.push(row?);
    }
    Ok(names)
}