//! Unified Rust-native SQLite storage engine (`<workspace>/opensilk.sqlite`).
//!
//! Replaces all scattered storage layers and Python subprocess SQLite CRUD with
//! `rusqlite` (bundled SQLite3 with WAL journaling, foreign keys, and FTS5).

pub mod checkpoints;
pub mod ops;
mod ops_local;
mod task_labels;
mod ordinary_template_shelf;
mod ordinary_task_settings;
mod ordinary_task_rules;
mod local_inbox;
mod task_recycle;
pub mod schema;
pub mod warehouse;

use crate::{Result, adapters::StorageAdapter, checkpoint_store::CheckpointRecord};
use rusqlite::Connection;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub const WORKSPACE_DB_FILENAME: &str = "opensilk.sqlite";

/// Canonical path to the unified workspace database: `<workspace>/opensilk.sqlite`.
pub fn workspace_db_path(workspace_root: &Path) -> PathBuf {
    workspace_root.join(WORKSPACE_DB_FILENAME)
}

/// Opens (or initializes) an OpenSilk SQLite database with WAL, foreign keys, and core schema.
pub fn open_db(db_path: &Path) -> Result<Connection> {
    if let Some(parent) = db_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建数据库目录：{e}"))?;
    }
    let conn = Connection::open(db_path).map_err(|e| format!("无法打开 SQLite 数据库：{e}"))?;
    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(|e| format!("设置 SQLite 超时失败：{e}"))?;
    conn.execute_batch(
        "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;",
    )
    .map_err(|e| format!("初始化 SQLite PRAGMA 失败：{e}"))?;
    schema::init_schema(&conn)?;
    Ok(conn)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn now_epoch_secs_f64() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}

/// Civil date `(year, month, day)` from Unix days using Howard Hinnant's algorithm.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

fn utc_components() -> (i64, u32, u32, u32, u32, u32) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400) as u32;
    let (y, m, d) = civil_from_days(days);
    (y, m, d, rem / 3600, (rem % 3600) / 60, rem % 60)
}

pub fn now_str() -> String {
    let (y, m, d, hh, mm, ss) = utc_components();
    format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}")
}

pub fn now_iso_utc() -> String {
    let (y, m, d, hh, mm, ss) = utc_components();
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

pub fn today_ymd() -> String {
    let (y, m, d, _, _, _) = utc_components();
    format!("{y:04}-{m:02}-{d:02}")
}

/// Concrete O0 `StorageAdapter` backed by Rust-native `rusqlite` (`opensilk.sqlite`).
#[derive(Debug, Clone)]
pub struct SqliteStorageAdapter {
    db_path: PathBuf,
}

impl SqliteStorageAdapter {
    pub fn new(db_path: PathBuf) -> Self {
        Self { db_path }
    }

    pub fn for_workspace(workspace_root: &Path) -> Self {
        Self {
            db_path: workspace_db_path(workspace_root),
        }
    }
}

impl StorageAdapter for SqliteStorageAdapter {
    fn backend_name(&self) -> &'static str {
        "opensilk-rusqlite"
    }

    fn db_path(&self) -> &Path {
        &self.db_path
    }

    fn execute_store_op(&self, op: &str, payload: &Value) -> Result<Value> {
        ops::store_op(&self.db_path, op, payload)
    }

    fn ingest_dataset(&self, table: &str, dsl: &Value, payload: &Value) -> Result<Value> {
        warehouse::ingest_to_sqlite(&self.db_path, table, dsl, payload)
    }

    fn query_datacenter(
        &self,
        table: Option<&str>,
        query: Option<&str>,
        limit: usize,
    ) -> Result<Value> {
        warehouse::query_sqlite_datacenter(&self.db_path, table, query, limit)
    }

    fn save_checkpoint(&self, record: Value) -> Result<CheckpointRecord> {
        checkpoints::save_checkpoint_db(&self.db_path, record)
    }

    fn load_checkpoint(&self, task_id: &str) -> Result<Option<CheckpointRecord>> {
        checkpoints::load_checkpoint_db(&self.db_path, task_id)
    }

    fn list_checkpoints(&self) -> Result<Vec<CheckpointRecord>> {
        checkpoints::list_checkpoints_db(&self.db_path)
    }

    fn clear_checkpoint(&self, task_id: &str) -> Result<bool> {
        checkpoints::clear_checkpoint_db(&self.db_path, task_id)
    }

    fn search_templates_fts(&self, query: &str, limit: usize) -> Result<Vec<Value>> {
        let conn = open_db(&self.db_path)?;
        schema::search_templates_fts(&conn, query, limit)
    }
}
