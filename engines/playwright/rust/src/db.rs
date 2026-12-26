use std::path::Path;

use rusqlite::Connection;

use opensilk_phase2::db::open_db as open_phase2_db;
use opensilk_phase2::errors::{err, AppResult};

use crate::contract::{
    PHASE3_ADAPTER_VERSION, PHASE3_CONTRACT_VERSION, PHASE3_SCHEMA_VERSION, PROTOCOL_VERSION,
};

pub const PHASE3_SCHEMA_SQL: &str = include_str!("../../contracts/schema_extension.sql");

pub fn open_phase3_db(path: &Path) -> AppResult<Connection> {
    let conn = open_phase2_db(path)?;
    conn.execute_batch(PHASE3_SCHEMA_SQL)?;
    verify_phase3_schema_meta(&conn)?;
    Ok(conn)
}

fn verify_phase3_schema_meta(conn: &Connection) -> AppResult<()> {
    let checks = [
        ("schema_version", PHASE3_SCHEMA_VERSION.to_string()),
        ("contract_version", PHASE3_CONTRACT_VERSION.to_string()),
        ("protocol_version", PROTOCOL_VERSION.to_string()),
        ("adapter_version", PHASE3_ADAPTER_VERSION.to_string()),
        ("feature_flag_default", "off".to_string()),
        ("resource_metering", "per_network_request".to_string()),
    ];
    for (key, expected) in checks {
        let actual: Option<String> = conn
            .query_row(
                "SELECT value FROM phase3_schema_meta WHERE key = ?1",
                [key],
                |row| row.get(0),
            )
            .ok();
        if actual.as_deref() != Some(expected.as_str()) {
            return err(
                "schema_mismatch",
                format!("phase3 schema meta {key} expected {expected}, found {actual:?}"),
            );
        }
    }
    Ok(())
}

pub fn phase3_table_names(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT name FROM sqlite_master
         WHERE type IN ('table', 'view', 'index')
           AND name LIKE 'phase3_%'
         ORDER BY name",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut names = Vec::new();
    for row in rows {
        names.push(row?);
    }
    Ok(names)
}