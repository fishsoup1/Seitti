//! R120-A local-only transfer contract for scheduled ingestion into
//! MySQL or PostgreSQL business databases.
//!
//! The contract is append-only and transport-free: there is no upsert or
//! arbitrary SQL, and no network, driver, credential-store, or process
//! execution code. Source snapshots can only be loaded through the existing
//! ordinary-task read-only SQLite path. Each planned batch carries a SHA-256
//! digest, and a local durable ledger binds those digests to one claimed run
//! so a crash or unknown commit boundary cannot silently replay a batch.

use rusqlite::{Connection, OpenFlags, OptionalExtension, params, types::Value as SqlValue};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

pub const CONTRACT_VERSION: u64 = 1;
pub const MAX_CONFIG_BYTES: usize = 65_536;
pub const MAX_COLUMNS: usize = 128;
/// Bounded by the existing read-only ordinary page contract: any page cursor
/// must stay at or below offset 7500, so a full snapshot may contain at most
/// 7500 rows regardless of how the page byte budget splits pages.
pub const MAX_SNAPSHOT_ROWS: usize = 7_500;
pub const MAX_SOURCE_INPUT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_SOURCE_COLUMN_BYTES: usize = 256;
pub const MAX_TEXT_BYTES: usize = 65_536;
pub const MAX_DECIMAL_DIGITS: usize = 65;
pub const MAX_DECIMAL_SCALE: usize = 30;
pub const MAX_ROWS_PER_BATCH_CAP: u32 = 500;
pub const MIN_BYTES_PER_BATCH: usize = 256;
pub const MAX_BYTES_PER_BATCH_CAP: usize = 4 * 1024 * 1024;
pub const MAX_LEDGER_BYTES: usize = 1_048_576;

const LEDGER_VERSION: u64 = 1;
const LEDGER_TOP_FIELDS: &[&str] = &[
    "version",
    "sourceTaskId",
    "sourceRunId",
    "planDigest",
    "totalRows",
    "entries",
    "checksum",
];
const LEDGER_ENTRY_FIELDS: &[&str] = &["batchIndex", "firstRow", "rowCount", "digest", "state"];
const TOP_LEVEL_FIELDS: &[&str] = &[
    "version",
    "engine",
    "connectionRef",
    "schema",
    "table",
    "columns",
    "maxRowsPerBatch",
    "maxBytesPerBatch",
    "emptySource",
];
const COLUMN_FIELDS: &[&str] = &["source", "target", "type", "nullable"];

static LEDGER_TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContractError {
    code: &'static str,
    detail: &'static str,
}

impl ContractError {
    const fn new(code: &'static str, detail: &'static str) -> Self {
        Self { code, detail }
    }

    /// Stable machine-readable failure code. Details are static strings so
    /// configuration values and source data are never echoed in errors.
    pub const fn code(self) -> &'static str {
        self.code
    }

    pub const fn detail(self) -> &'static str {
        self.detail
    }
}

impl fmt::Display for ContractError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)
    }
}

impl std::error::Error for ContractError {}

fn err(code: &'static str, detail: &'static str) -> ContractError {
    ContractError::new(code, detail)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DatabaseEngine {
    MySql,
    PostgreSql,
}

impl DatabaseEngine {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MySql => "mysql",
            Self::PostgreSql => "postgresql",
        }
    }

    fn quote_identifier(self, identifier: &str) -> String {
        match self {
            Self::MySql => format!("`{}`", identifier.replace('`', "``")),
            Self::PostgreSql => format!("\"{}\"", identifier.replace('"', "\"\"")),
        }
    }

    fn placeholder(self, zero_based_position: usize) -> String {
        match self {
            Self::MySql => "?".to_owned(),
            Self::PostgreSql => format!("${}", zero_based_position + 1),
        }
    }
}

impl fmt::Display for DatabaseEngine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColumnType {
    Text,
    Integer,
    Boolean,
    Decimal,
}

impl ColumnType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Integer => "integer",
            Self::Boolean => "boolean",
            Self::Decimal => "decimal",
        }
    }

    const fn digest_tag(self) -> u64 {
        match self {
            Self::Text => 1,
            Self::Integer => 2,
            Self::Boolean => 3,
            Self::Decimal => 4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmptySourcePolicy {
    Skip,
    Reject,
}

impl EmptySourcePolicy {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Skip => "skip",
            Self::Reject => "reject",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColumnMapping {
    source: String,
    target: String,
    value_type: ColumnType,
    nullable: bool,
}

impl ColumnMapping {
    pub fn source(&self) -> &str {
        &self.source
    }

    pub fn target(&self) -> &str {
        &self.target
    }

    pub const fn value_type(&self) -> ColumnType {
        self.value_type
    }

    pub const fn nullable(&self) -> bool {
        self.nullable
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DatabaseExportConfig {
    engine: DatabaseEngine,
    connection_ref: String,
    schema: Option<String>,
    table: String,
    columns: Vec<ColumnMapping>,
    max_rows_per_batch: u32,
    max_bytes_per_batch: usize,
    empty_source: EmptySourcePolicy,
}

impl DatabaseExportConfig {
    /// Parse and validate a JSON configuration. Only the documented whitelist
    /// of fields is accepted; fields such as mode, keyColumns, password, url,
    /// dsn, sql, and command are rejected as unsupported.
    pub fn from_json(input: &str) -> Result<Self, ContractError> {
        if input.len() > MAX_CONFIG_BYTES {
            return Err(err(
                "config-too-large",
                "configuration exceeds the local size limit",
            ));
        }
        let value: Value = serde_json::from_str(input)
            .map_err(|_| err("invalid-config-json", "configuration is not valid JSON"))?;
        Self::from_value(&value)
    }

    pub fn from_value(value: &Value) -> Result<Self, ContractError> {
        let obj = value
            .as_object()
            .ok_or_else(|| err("invalid-config-json", "configuration must be a JSON object"))?;
        reject_unknown_fields(
            obj,
            TOP_LEVEL_FIELDS,
            err(
                "unsupported-config-field",
                "configuration contains a field outside the export whitelist",
            ),
        )?;

        let version = required_u64(obj, "version")?;
        if version != CONTRACT_VERSION {
            return Err(err(
                "unsupported-config-version",
                "configuration version is not supported",
            ));
        }

        let engine = match required_str(obj, "engine")? {
            "mysql" => DatabaseEngine::MySql,
            "postgresql" => DatabaseEngine::PostgreSql,
            _ => {
                return Err(err(
                    "unsupported-database-engine",
                    "destination engine must be mysql or postgresql",
                ));
            }
        };

        let connection_ref = required_str(obj, "connectionRef")?;
        if !valid_connection_ref(connection_ref) {
            return Err(err(
                "invalid-connection-ref",
                "connectionRef must be an opaque local vault handle, not a URL or DSN",
            ));
        }

        let schema = match obj.get("schema") {
            None => None,
            Some(Value::String(schema)) => {
                if !valid_identifier(schema, engine) {
                    return Err(err(
                        "invalid-schema-name",
                        "schema is not a safe destination identifier",
                    ));
                }
                Some(schema.clone())
            }
            Some(_) => {
                return Err(err(
                    "invalid-schema-name",
                    "schema must be a string when present",
                ));
            }
        };

        let table = required_str(obj, "table")?;
        if !valid_identifier(table, engine) {
            return Err(err(
                "invalid-table-name",
                "table is not a safe destination identifier",
            ));
        }

        let raw_columns = obj
            .get("columns")
            .and_then(Value::as_array)
            .ok_or_else(|| err("invalid-config-json", "columns must be a JSON array"))?;
        if raw_columns.is_empty() || raw_columns.len() > MAX_COLUMNS {
            return Err(err(
                "invalid-column-count",
                "columns must contain between 1 and the supported maximum",
            ));
        }

        let mut columns = Vec::with_capacity(raw_columns.len());
        let mut source_seen = HashSet::with_capacity(raw_columns.len());
        let mut target_seen = HashSet::with_capacity(raw_columns.len());
        for raw_column in raw_columns {
            let col = raw_column
                .as_object()
                .ok_or_else(|| err("invalid-config-json", "each column must be an object"))?;
            reject_unknown_fields(
                col,
                COLUMN_FIELDS,
                err(
                    "unsupported-config-field",
                    "column contains a field outside the export whitelist",
                ),
            )?;

            let source = required_str(col, "source")?;
            if !valid_source_column(source) {
                return Err(err(
                    "invalid-source-column",
                    "source column name is empty, too long, or contains control characters",
                ));
            }
            let target = required_str(col, "target")?;
            if !valid_identifier(target, engine) {
                return Err(err(
                    "invalid-target-column",
                    "target column is not a safe destination identifier",
                ));
            }
            let value_type = match required_str(col, "type")? {
                "text" => ColumnType::Text,
                "integer" => ColumnType::Integer,
                "boolean" => ColumnType::Boolean,
                "decimal" => ColumnType::Decimal,
                _ => {
                    return Err(err(
                        "invalid-column-type",
                        "column type must be text, integer, boolean, or decimal",
                    ));
                }
            };
            let nullable = col
                .get("nullable")
                .and_then(Value::as_bool)
                .ok_or_else(|| err("invalid-config-json", "nullable must be a boolean"))?;

            if !source_seen.insert(source.to_owned()) {
                return Err(err(
                    "invalid-column-mapping",
                    "source column names must be unique",
                ));
            }
            let collision_key = match engine {
                DatabaseEngine::MySql => target.to_lowercase(),
                DatabaseEngine::PostgreSql => target.to_owned(),
            };
            if !target_seen.insert(collision_key) {
                return Err(err(
                    "invalid-column-mapping",
                    "target column names must be unique for the destination engine",
                ));
            }
            columns.push(ColumnMapping {
                source: source.to_owned(),
                target: target.to_owned(),
                value_type,
                nullable,
            });
        }

        let max_rows = required_u64(obj, "maxRowsPerBatch")?;
        if !(1..=u64::from(MAX_ROWS_PER_BATCH_CAP)).contains(&max_rows) {
            return Err(err(
                "invalid-batch-limits",
                "maxRowsPerBatch is outside the supported range",
            ));
        }
        let max_bytes = required_u64(obj, "maxBytesPerBatch")?;
        if max_bytes < MIN_BYTES_PER_BATCH as u64 || max_bytes > MAX_BYTES_PER_BATCH_CAP as u64 {
            return Err(err(
                "invalid-batch-limits",
                "maxBytesPerBatch is outside the supported range",
            ));
        }

        let empty_source = match required_str(obj, "emptySource")? {
            "skip" => EmptySourcePolicy::Skip,
            "reject" => EmptySourcePolicy::Reject,
            _ => {
                return Err(err(
                    "invalid-empty-policy",
                    "emptySource must be skip or reject",
                ));
            }
        };

        Ok(Self {
            engine,
            connection_ref: connection_ref.to_owned(),
            schema,
            table: table.to_owned(),
            columns,
            max_rows_per_batch: max_rows as u32,
            max_bytes_per_batch: max_bytes as usize,
            empty_source,
        })
    }

    pub const fn engine(&self) -> DatabaseEngine {
        self.engine
    }

    pub fn connection_ref(&self) -> &str {
        &self.connection_ref
    }

    pub fn schema(&self) -> Option<&str> {
        self.schema.as_deref()
    }

    pub fn table(&self) -> &str {
        &self.table
    }

    pub fn columns(&self) -> &[ColumnMapping] {
        &self.columns
    }

    pub const fn max_rows_per_batch(&self) -> u32 {
        self.max_rows_per_batch
    }

    pub const fn max_bytes_per_batch(&self) -> usize {
        self.max_bytes_per_batch
    }

    pub const fn empty_source(&self) -> EmptySourcePolicy {
        self.empty_source
    }
}

fn reject_unknown_fields(
    object: &Map<String, Value>,
    allowed: &'static [&'static str],
    error: ContractError,
) -> Result<(), ContractError> {
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err(error);
    }
    Ok(())
}

fn required_str<'a>(
    object: &'a Map<String, Value>,
    field: &'static str,
) -> Result<&'a str, ContractError> {
    match object.get(field) {
        Some(Value::String(value)) => Ok(value),
        _ => Err(err(
            "invalid-config-json",
            "a required config field is missing or has the wrong JSON type",
        )),
    }
}

fn required_u64(object: &Map<String, Value>, field: &'static str) -> Result<u64, ContractError> {
    match object.get(field) {
        Some(Value::Number(value)) => value.as_u64().ok_or_else(|| {
            err(
                "invalid-config-json",
                "a numeric config field is not an unsigned integer",
            )
        }),
        _ => Err(err(
            "invalid-config-json",
            "a required config field is missing or has the wrong JSON type",
        )),
    }
}

fn valid_connection_ref(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 || !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'_' | b'-' | b'.'))
}

fn valid_source_column(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_SOURCE_COLUMN_BYTES
        && !value.trim().is_empty()
        && !value.chars().any(char::is_control)
}

fn valid_identifier(value: &str, engine: DatabaseEngine) -> bool {
    if value.is_empty() {
        return false;
    }
    match engine {
        DatabaseEngine::MySql if value.chars().count() > 64 => return false,
        DatabaseEngine::PostgreSql if value.len() > 63 => return false,
        _ => {}
    }
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first == '_' || first.is_alphabetic()) && chars.all(|ch| ch == '_' || ch.is_alphanumeric())
}

fn valid_source_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 96
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'_' | b'-'))
}

struct CanonicalHasher(Sha256);

impl CanonicalHasher {
    fn new(domain: &[u8]) -> Self {
        let mut inner = Sha256::new();
        put_bytes(&mut inner, domain);
        Self(inner)
    }

    fn bytes(&mut self, bytes: &[u8]) {
        put_bytes(&mut self.0, bytes);
    }

    fn u64(&mut self, value: u64) {
        self.0.update(value.to_be_bytes());
    }

    fn i64(&mut self, value: i64) {
        self.0.update(value.to_be_bytes());
    }

    fn finish(self) -> BatchDigest {
        let output = self.0.finalize();
        let mut bytes = [0u8; 32];
        bytes.copy_from_slice(&output);
        BatchDigest(bytes)
    }
}

fn put_bytes(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_be_bytes());
    hasher.update(bytes);
}

/// SHA-256 digest over a canonical, length-prefixed encoding of a planned
/// batch and the exact destination/source context that produced it.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct BatchDigest([u8; 32]);

impl BatchDigest {
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    pub fn to_hex(&self) -> String {
        let mut output = String::with_capacity(64);
        for byte in self.0 {
            use fmt::Write as _;
            let _ = write!(&mut output, "{byte:02x}");
        }
        output
    }

    pub fn from_hex(value: &str) -> Option<Self> {
        if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        let mut bytes = [0u8; 32];
        for (index, slot) in bytes.iter_mut().enumerate() {
            let pair = &value[index * 2..index * 2 + 2];
            *slot = u8::from_str_radix(pair, 16).ok()?;
        }
        Some(Self(bytes))
    }
}

impl fmt::Display for BatchDigest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

impl fmt::Debug for BatchDigest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "BatchDigest({})", self.to_hex())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceIdentity {
    task_id: String,
    run_id: String,
}

impl SourceIdentity {
    fn new(task_id: &str, run_id: &str) -> Result<Self, ContractError> {
        if !valid_source_id(task_id) || !valid_source_id(run_id) {
            return Err(err(
                "source-identity-invalid",
                "source task and run identifiers do not match the ordinary result contract",
            ));
        }
        Ok(Self {
            task_id: task_id.to_owned(),
            run_id: run_id.to_owned(),
        })
    }

    pub fn task_id(&self) -> &str {
        &self.task_id
    }

    pub fn run_id(&self) -> &str {
        &self.run_id
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CellValue {
    Null,
    Boolean(bool),
    Integer(i64),
    Decimal(String),
    Text(String),
}

/// A completed ordinary result loaded exclusively through the existing
/// read-only SQLite reader. The type has no public constructor; callers cannot
/// inject a synthetic or mutable snapshot into the export plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceSnapshot {
    source: SourceIdentity,
    columns: Vec<String>,
    reported_total_rows: u64,
    rows: Vec<Vec<CellValue>>,
}

impl SourceSnapshot {
    pub fn source(&self) -> &SourceIdentity {
        &self.source
    }

    pub fn columns(&self) -> &[String] {
        &self.columns
    }

    pub const fn reported_total_rows(&self) -> u64 {
        self.reported_total_rows
    }

    pub fn rows(&self) -> &[Vec<CellValue>] {
        &self.rows
    }
}

/// Read and validate a completed result from the real private ordinary-task
/// store (`<store>/local.sqlite`) in one SQLite read-only transaction.
///
/// `expected_task_id` is the task authorization supplied by the user; it is
/// never inferred from `run_id`. The task must be explicitly authorized,
/// completed, owned by that expected task, and produced by scrapy or
/// playwright before any row is returned.
pub fn load_completed_snapshot(
    store: &Path,
    expected_task_id: &str,
    run_id: &str,
) -> Result<SourceSnapshot, ContractError> {
    if !valid_source_id(expected_task_id) || !valid_source_id(run_id) {
        return Err(err(
            "source-identity-invalid",
            "expected task and run identifiers do not match the ordinary result contract",
        ));
    }

    let store_metadata = fs::symlink_metadata(store).map_err(|_| source_unavailable())?;
    if store_metadata.file_type().is_symlink() || is_reparse_point(&store_metadata) {
        return Err(err(
            "source-path-unsafe",
            "ordinary private store path must not be a symlink or reparse point",
        ));
    }
    let db_path = store.join("local.sqlite");
    let db_metadata = fs::symlink_metadata(&db_path).map_err(|_| source_unavailable())?;
    if db_metadata.file_type().is_symlink()
        || is_reparse_point(&db_metadata)
        || !db_metadata.is_file()
    {
        return Err(err(
            "source-path-unsafe",
            "ordinary private SQLite file must be a regular non-reparse file",
        ));
    }

    let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| source_unavailable())?;
    let _ = conn.busy_timeout(Duration::from_secs(4));
    conn.execute_batch("PRAGMA query_only = ON;")
        .map_err(|_| source_unavailable())?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|_| source_unavailable())?;
    validate_source_schema(&tx)?;

    let job = tx
        .query_row(
            "SELECT spec, state, actual, source_task_id
             FROM os_ordinary_job WHERE id = ?1",
            params![run_id],
            |row| {
                Ok((
                    row.get::<_, SqlValue>(0)?,
                    row.get::<_, SqlValue>(1)?,
                    row.get::<_, SqlValue>(2)?,
                    row.get::<_, SqlValue>(3)?,
                ))
            },
        )
        .optional()
        .map_err(|_| source_unavailable())?
        .ok_or_else(source_unavailable)?;

    let spec_raw = sql_text(job.0, "source-shape-invalid", "task spec is not a string")?;
    let state = sql_text(job.1, "source-shape-invalid", "task state is not a string")?;
    let actual = sql_text(
        job.2,
        "source-shape-invalid",
        "task actual engine is not a string",
    )?;
    let source_task_id = sql_text(
        job.3,
        "source-shape-invalid",
        "task source_task_id is not a string",
    )?;
    if state != "completed" {
        return Err(err(
            "source-not-completed",
            "only a completed ordinary result may be exported",
        ));
    }
    if source_task_id != expected_task_id {
        return Err(err(
            "source-task-mismatch",
            "ordinary result does not belong to the expected task",
        ));
    }
    if !matches!(actual.as_str(), "scrapy" | "playwright") {
        return Err(err(
            "source-engine-unsupported",
            "ordinary result was not produced by an approved scrape engine",
        ));
    }

    let spec_value: Value = serde_json::from_str(&spec_raw)
        .map_err(|_| err("source-shape-invalid", "task spec is not valid JSON"))?;
    let spec_object = spec_value
        .as_object()
        .ok_or_else(|| err("source-shape-invalid", "task spec must be a JSON object"))?;
    if spec_object.get("authorized") != Some(&Value::Bool(true)) {
        return Err(err(
            "source-not-authorized",
            "ordinary task has not been explicitly authorized for export",
        ));
    }
    let columns = parse_spec_columns(spec_object)?;
    let source = SourceIdentity::new(&source_task_id, run_id)?;

    let page_counts = {
        let mut page_stmt = tx
            .prepare("SELECT idx, row_count FROM os_ordinary_page WHERE job = ?1 ORDER BY idx")
            .map_err(|_| source_unavailable())?;
        let page_iter = page_stmt
            .query_map(params![run_id], |row| {
                Ok((row.get::<_, SqlValue>(0)?, row.get::<_, SqlValue>(1)?))
            })
            .map_err(|_| source_unavailable())?;
        let mut counts = HashMap::new();
        let mut declared_total = 0u64;
        for item in page_iter {
            let (idx_value, count_value) = item.map_err(|_| source_unavailable())?;
            let idx = match idx_value {
                SqlValue::Integer(value) if value >= 0 => value,
                _ => {
                    return Err(err(
                        "source-shape-invalid",
                        "ordinary page index is not a non-negative integer",
                    ));
                }
            };
            let count = match count_value {
                SqlValue::Integer(value) if value >= 0 => value as u64,
                _ => {
                    return Err(err(
                        "source-shape-invalid",
                        "ordinary page row count is not a non-negative integer",
                    ));
                }
            };
            if counts.insert(idx, count).is_some() {
                return Err(err(
                    "source-shape-invalid",
                    "ordinary page index is duplicated",
                ));
            }
            declared_total = declared_total
                .checked_add(count)
                .filter(|total| *total <= MAX_SNAPSHOT_ROWS as u64)
                .ok_or_else(|| {
                    err(
                        "source-too-large",
                        "source result exceeds the read-only snapshot row limit",
                    )
                })?;
        }
        (counts, declared_total)
    };
    let (page_counts, declared_total) = page_counts;

    let column_set: HashSet<&str> = columns.iter().map(String::as_str).collect();
    let mut rows = Vec::with_capacity(declared_total as usize);
    let mut actual_counts: HashMap<i64, u64> = HashMap::new();
    let mut last_seq: HashMap<i64, i64> = HashMap::new();
    let mut input_bytes = 0usize;
    let mut mapped_bytes = 0usize;

    {
        let mut row_stmt = tx
            .prepare("SELECT idx, seq, data FROM os_ordinary_row WHERE job = ?1 ORDER BY idx, seq")
            .map_err(|_| source_unavailable())?;
        let row_iter = row_stmt
            .query_map(params![run_id], |row| {
                Ok((
                    row.get::<_, SqlValue>(0)?,
                    row.get::<_, SqlValue>(1)?,
                    row.get::<_, SqlValue>(2)?,
                ))
            })
            .map_err(|_| source_unavailable())?;
        for item in row_iter {
            let (idx_value, seq_value, data_value) = item.map_err(|_| source_unavailable())?;
            let idx = match idx_value {
                SqlValue::Integer(value) if value >= 0 => value,
                _ => {
                    return Err(err(
                        "source-shape-invalid",
                        "ordinary row index is not a non-negative integer",
                    ));
                }
            };
            let seq = match seq_value {
                SqlValue::Integer(value) if value >= 0 => value,
                _ => {
                    return Err(err(
                        "source-shape-invalid",
                        "ordinary row sequence is not a non-negative integer",
                    ));
                }
            };
            if last_seq
                .insert(idx, seq)
                .is_some_and(|previous| seq <= previous)
            {
                return Err(err(
                    "source-row-shape-invalid",
                    "ordinary rows are not strictly ordered by page and sequence",
                ));
            }
            let raw = sql_text(
                data_value,
                "source-row-shape-invalid",
                "ordinary row payload is not a JSON string",
            )?;
            input_bytes = input_bytes
                .checked_add(raw.len())
                .filter(|bytes| *bytes <= MAX_SOURCE_INPUT_BYTES)
                .ok_or_else(|| {
                    err(
                        "source-input-too-large",
                        "source input exceeds the 16 MiB snapshot budget",
                    )
                })?;
            if rows.len() >= MAX_SNAPSHOT_ROWS {
                return Err(err(
                    "source-too-large",
                    "source result exceeds the read-only snapshot row limit",
                ));
            }

            let parsed: Value = serde_json::from_str(&raw).map_err(|_| {
                err(
                    "source-row-shape-invalid",
                    "ordinary result row is not valid JSON",
                )
            })?;
            let object = parsed.as_object().ok_or_else(|| {
                err(
                    "source-row-shape-invalid",
                    "ordinary result row is not a JSON object keyed by column name",
                )
            })?;
            if object.keys().any(|key| !column_set.contains(key.as_str())) {
                return Err(err(
                    "source-row-shape-invalid",
                    "ordinary result row contains a key outside the declared columns",
                ));
            }
            let mut row = Vec::with_capacity(columns.len());
            for column in &columns {
                match object.get(column) {
                    None | Some(Value::Null) => row.push(CellValue::Null),
                    Some(Value::String(text)) => {
                        mapped_bytes = mapped_bytes
                            .checked_add(text.len())
                            .filter(|bytes| *bytes <= MAX_SOURCE_INPUT_BYTES)
                            .ok_or_else(|| {
                                err(
                                    "source-input-too-large",
                                    "mapped source values exceed the 16 MiB snapshot budget",
                                )
                            })?;
                        row.push(CellValue::Text(text.clone()));
                    }
                    Some(_) => {
                        return Err(err(
                            "source-value-unsupported-json",
                            "ordinary result cells must be strings or null",
                        ));
                    }
                }
            }
            let count = actual_counts.entry(idx).or_insert(0);
            *count = count.checked_add(1).unwrap_or(u64::MAX);
            rows.push(row);
        }
    }

    if rows.len() as u64 != declared_total {
        return Err(err(
            "source-page-count-mismatch",
            "ordinary page counts do not match the captured rows",
        ));
    }
    for (idx, declared) in &page_counts {
        if actual_counts.get(idx).copied().unwrap_or(0) != *declared {
            return Err(err(
                "source-page-count-mismatch",
                "ordinary page row count does not match its captured rows",
            ));
        }
    }
    for idx in actual_counts.keys() {
        if !page_counts.contains_key(idx) {
            return Err(err(
                "source-page-count-mismatch",
                "captured row belongs to a page missing from the page table",
            ));
        }
    }

    Ok(SourceSnapshot {
        source,
        columns,
        reported_total_rows: rows.len() as u64,
        rows,
    })
}

fn source_unavailable() -> ContractError {
    err(
        "source-unavailable",
        "ordinary private read-only source is unavailable",
    )
}

fn validate_source_schema(conn: &Connection) -> Result<(), ContractError> {
    let tables: HashSet<String> = {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .map_err(|_| {
                err(
                    "source-not-ordinary-store",
                    "source is not a recognized ordinary-task SQLite database",
                )
            })?;
        let iter = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|_| {
                err(
                    "source-not-ordinary-store",
                    "source is not a recognized ordinary-task SQLite database",
                )
            })?;
        iter.collect::<rusqlite::Result<HashSet<String>>>()
            .map_err(|_| {
                err(
                    "source-not-ordinary-store",
                    "source is not a recognized ordinary-task SQLite database",
                )
            })?
    };
    const BASE: [&str; 4] = [
        "os_ordinary_version",
        "os_ordinary_job",
        "os_ordinary_page",
        "os_ordinary_row",
    ];
    const ALLOWED: [&str; 6] = [
        "os_ordinary_version",
        "os_ordinary_job",
        "os_ordinary_page",
        "os_ordinary_row",
        "os_ordinary_alert",
        "os_ordinary_key",
    ];
    if !BASE.iter().all(|table| tables.contains(*table))
        || !tables.iter().all(|table| ALLOWED.contains(&table.as_str()))
    {
        return Err(err(
            "source-not-ordinary-store",
            "source is not a recognized ordinary-task SQLite database",
        ));
    }
    for (table, required) in [
        (
            "os_ordinary_job",
            &["id", "spec", "state", "actual", "source_task_id"][..],
        ),
        (
            "os_ordinary_page",
            &["job", "idx", "engine", "row_count"][..],
        ),
        ("os_ordinary_row", &["job", "idx", "seq", "data"][..]),
    ] {
        let mut stmt = conn
            .prepare(&format!("PRAGMA table_info({table})"))
            .map_err(|_| {
                err(
                    "source-not-ordinary-store",
                    "source is not a recognized ordinary-task SQLite database",
                )
            })?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|_| {
                err(
                    "source-not-ordinary-store",
                    "source is not a recognized ordinary-task SQLite database",
                )
            })?
            .collect::<rusqlite::Result<HashSet<String>>>()
            .map_err(|_| {
                err(
                    "source-not-ordinary-store",
                    "source is not a recognized ordinary-task SQLite database",
                )
            })?;
        if !required.iter().all(|column| columns.contains(*column)) {
            return Err(err(
                "source-not-ordinary-store",
                "source is not a recognized ordinary-task SQLite database",
            ));
        }
    }
    Ok(())
}

fn sql_text(
    value: SqlValue,
    code: &'static str,
    detail: &'static str,
) -> Result<String, ContractError> {
    match value {
        SqlValue::Text(text) => Ok(text),
        _ => Err(err(code, detail)),
    }
}

fn parse_spec_columns(spec: &Map<String, Value>) -> Result<Vec<String>, ContractError> {
    let fields = spec
        .get("fields")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            err(
                "source-shape-invalid",
                "ordinary task spec has no field list",
            )
        })?;
    if fields.is_empty() || fields.len() > MAX_COLUMNS {
        return Err(err(
            "source-shape-invalid",
            "source column count is outside the supported range",
        ));
    }
    let mut columns = Vec::with_capacity(fields.len());
    let mut seen = HashSet::with_capacity(fields.len());
    for field in fields {
        let column = field
            .as_object()
            .and_then(|object| object.get("name"))
            .and_then(Value::as_str)
            .ok_or_else(|| err("source-shape-invalid", "source column name is not a string"))?;
        if !valid_source_column(column) || !seen.insert(column.to_owned()) {
            return Err(err(
                "source-shape-invalid",
                "source column names must be valid and unique",
            ));
        }
        columns.push(column.to_owned());
    }
    Ok(columns)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatementColumn {
    target: String,
    value_type: ColumnType,
    nullable: bool,
}

impl StatementColumn {
    pub fn target(&self) -> &str {
        &self.target
    }

    pub const fn value_type(&self) -> ColumnType {
        self.value_type
    }

    pub const fn nullable(&self) -> bool {
        self.nullable
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatementTemplate {
    engine: DatabaseEngine,
    sql: String,
    columns: Vec<StatementColumn>,
}

impl StatementTemplate {
    pub const fn engine(&self) -> DatabaseEngine {
        self.engine
    }

    pub fn sql(&self) -> &str {
        &self.sql
    }

    pub fn columns(&self) -> &[StatementColumn] {
        &self.columns
    }

    pub fn parameter_count(&self) -> usize {
        self.columns.len()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportBatch {
    index: u32,
    first_row: usize,
    row_count: usize,
    payload_bytes: usize,
    parameters: Vec<Vec<CellValue>>,
    digest: BatchDigest,
}

impl ExportBatch {
    pub const fn index(&self) -> u32 {
        self.index
    }

    pub const fn first_row(&self) -> usize {
        self.first_row
    }

    pub const fn row_count(&self) -> usize {
        self.row_count
    }

    pub const fn payload_bytes(&self) -> usize {
        self.payload_bytes
    }

    pub fn parameters(&self) -> &[Vec<CellValue>] {
        &self.parameters
    }

    pub fn digest(&self) -> &BatchDigest {
        &self.digest
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedExport {
    source: SourceIdentity,
    engine: DatabaseEngine,
    connection_ref: String,
    schema: Option<String>,
    table: String,
    statement: StatementTemplate,
    batches: Vec<ExportBatch>,
    total_rows: usize,
    plan_digest: BatchDigest,
}

impl PreparedExport {
    pub fn source(&self) -> &SourceIdentity {
        &self.source
    }

    pub const fn engine(&self) -> DatabaseEngine {
        self.engine
    }

    pub fn connection_ref(&self) -> &str {
        &self.connection_ref
    }

    pub fn schema(&self) -> Option<&str> {
        self.schema.as_deref()
    }

    pub fn table(&self) -> &str {
        &self.table
    }

    pub fn statement(&self) -> &StatementTemplate {
        &self.statement
    }

    pub fn batches(&self) -> &[ExportBatch] {
        &self.batches
    }

    pub const fn total_rows(&self) -> usize {
        self.total_rows
    }

    pub fn plan_digest(&self) -> &BatchDigest {
        &self.plan_digest
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportPlan {
    source: SourceIdentity,
    outcome: PlanOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PlanOutcome {
    SkippedEmpty {
        engine: DatabaseEngine,
        connection_ref: String,
        table: String,
    },
    Prepared(PreparedExport),
}

impl ExportPlan {
    pub fn source(&self) -> &SourceIdentity {
        &self.source
    }

    pub fn prepared_export(&self) -> Option<&PreparedExport> {
        match &self.outcome {
            PlanOutcome::Prepared(prepared) => Some(prepared),
            PlanOutcome::SkippedEmpty { .. } => None,
        }
    }

    pub fn is_skipped_empty(&self) -> bool {
        matches!(self.outcome, PlanOutcome::SkippedEmpty { .. })
    }

    /// A skipped empty result is a local no-op; it produces a receipt without
    /// generating SQL, a ledger, or contacting a database.
    pub fn skipped_receipt(&self) -> Option<ExportReceipt> {
        match &self.outcome {
            PlanOutcome::SkippedEmpty {
                engine,
                connection_ref,
                table,
            } => Some(ExportReceipt {
                state: ReceiptState::Skipped,
                source_run_id: self.source.run_id.clone(),
                engine: *engine,
                connection_ref: connection_ref.clone(),
                table: table.clone(),
                rows_committed: 0,
                batches_committed: 0,
                batches_total: 0,
            }),
            PlanOutcome::Prepared(_) => None,
        }
    }
}

/// Build an append-only, parameterized export plan from a completed snapshot
/// that was loaded from the private read-only ordinary store.
pub fn build_export_plan(
    config: &DatabaseExportConfig,
    snapshot: &SourceSnapshot,
) -> Result<ExportPlan, ContractError> {
    validate_column_binding(config, snapshot)?;

    if snapshot.rows.is_empty() {
        return match config.empty_source {
            EmptySourcePolicy::Skip => Ok(ExportPlan {
                source: snapshot.source.clone(),
                outcome: PlanOutcome::SkippedEmpty {
                    engine: config.engine,
                    connection_ref: config.connection_ref.clone(),
                    table: config.table.clone(),
                },
            }),
            EmptySourcePolicy::Reject => Err(err(
                "empty-source-not-allowed",
                "empty source is rejected by configuration",
            )),
        };
    }

    let statement = build_statement(config);
    let source_indices = config
        .columns
        .iter()
        .map(|column| {
            snapshot
                .columns
                .iter()
                .position(|source| source == &column.source)
        })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| {
            err(
                "source-columns-mismatch",
                "source snapshot columns do not match the configured mapping",
            )
        })?;

    let max_rows = config.max_rows_per_batch as usize;
    let max_bytes = config.max_bytes_per_batch;
    let mut batches = Vec::new();
    let mut current_parameters: Vec<Vec<CellValue>> = Vec::with_capacity(max_rows);
    let mut current_bytes = 0usize;
    let mut current_first_row = 0usize;

    for (row_index, row) in snapshot.rows.iter().enumerate() {
        let mut parameters = Vec::with_capacity(config.columns.len());
        let mut row_bytes = 0usize;
        for (mapping, &source_index) in config.columns.iter().zip(source_indices.iter()) {
            let value = &row[source_index];
            validate_cell(value, mapping)?;
            row_bytes = row_bytes
                .checked_add(cell_payload_bytes(value))
                .ok_or_else(|| {
                    err(
                        "source-row-exceeds-byte-budget",
                        "a source row exceeds the configured batch byte budget",
                    )
                })?;
            parameters.push(value.clone());
        }
        if row_bytes > max_bytes {
            return Err(err(
                "source-row-exceeds-byte-budget",
                "a source row exceeds the configured batch byte budget",
            ));
        }

        let should_flush = !current_parameters.is_empty()
            && (current_parameters.len() == max_rows
                || current_bytes.saturating_add(row_bytes) > max_bytes);
        if should_flush {
            push_batch(
                &mut batches,
                snapshot,
                config,
                &statement,
                current_first_row,
                current_bytes,
                std::mem::take(&mut current_parameters),
            )?;
            current_parameters = Vec::with_capacity(max_rows);
            current_bytes = 0;
        }
        if current_parameters.is_empty() {
            current_first_row = row_index;
        }
        current_parameters.push(parameters);
        current_bytes += row_bytes;
    }

    if !current_parameters.is_empty() {
        push_batch(
            &mut batches,
            snapshot,
            config,
            &statement,
            current_first_row,
            current_bytes,
            current_parameters,
        )?;
    }

    let plan_digest = compute_plan_digest(snapshot, config, &statement, &batches);
    let prepared = PreparedExport {
        source: snapshot.source.clone(),
        engine: config.engine,
        connection_ref: config.connection_ref.clone(),
        schema: config.schema.clone(),
        table: config.table.clone(),
        statement,
        batches,
        total_rows: snapshot.rows.len(),
        plan_digest,
    };
    Ok(ExportPlan {
        source: snapshot.source.clone(),
        outcome: PlanOutcome::Prepared(prepared),
    })
}

fn validate_column_binding(
    config: &DatabaseExportConfig,
    snapshot: &SourceSnapshot,
) -> Result<(), ContractError> {
    if config.columns.len() != snapshot.columns.len()
        || config
            .columns
            .iter()
            .any(|mapping| !snapshot.columns.contains(&mapping.source))
    {
        return Err(err(
            "source-columns-mismatch",
            "source snapshot columns do not match the configured mapping",
        ));
    }
    Ok(())
}

fn build_statement(config: &DatabaseExportConfig) -> StatementTemplate {
    let engine = config.engine;
    let table_ref = match &config.schema {
        Some(schema) => format!(
            "{}.{}",
            engine.quote_identifier(schema),
            engine.quote_identifier(&config.table)
        ),
        None => engine.quote_identifier(&config.table),
    };
    let column_list = config
        .columns
        .iter()
        .map(|column| engine.quote_identifier(&column.target))
        .collect::<Vec<_>>()
        .join(", ");
    let placeholders = (0..config.columns.len())
        .map(|position| engine.placeholder(position))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!("INSERT INTO {table_ref} ({column_list}) VALUES ({placeholders})");
    let columns = config
        .columns
        .iter()
        .map(|column| StatementColumn {
            target: column.target.clone(),
            value_type: column.value_type,
            nullable: column.nullable,
        })
        .collect();

    StatementTemplate {
        engine,
        sql,
        columns,
    }
}

fn validate_cell(value: &CellValue, mapping: &ColumnMapping) -> Result<(), ContractError> {
    match (value, mapping.value_type) {
        (CellValue::Null, _) if !mapping.nullable => Err(err(
            "source-value-null-forbidden",
            "a non-nullable target column received a null value",
        )),
        (CellValue::Null, _) => Ok(()),
        (CellValue::Boolean(_), ColumnType::Boolean) => Ok(()),
        (CellValue::Integer(_), ColumnType::Integer) => Ok(()),
        (CellValue::Text(text), ColumnType::Text) => {
            if text.len() > MAX_TEXT_BYTES {
                return Err(err(
                    "source-value-too-large",
                    "a text value exceeds the supported cell size",
                ));
            }
            if text.as_bytes().contains(&0) {
                return Err(err(
                    "source-value-invalid-text",
                    "text values must not contain NUL bytes",
                ));
            }
            Ok(())
        }
        (CellValue::Decimal(decimal), ColumnType::Decimal) => {
            if !valid_decimal(decimal) {
                return Err(err(
                    "source-value-invalid-decimal",
                    "decimal values must be plain base-10 strings within precision limits",
                ));
            }
            Ok(())
        }
        _ => Err(err(
            "source-value-type-mismatch",
            "a source cell does not match its configured column type",
        )),
    }
}

pub fn valid_decimal(value: &str) -> bool {
    let body = value.strip_prefix('-').unwrap_or(value);
    if body.is_empty() {
        return false;
    }
    let (integer, fraction) = match body.split_once('.') {
        Some((integer, fraction)) => {
            if fraction.is_empty() || fraction.contains('.') {
                return false;
            }
            (integer, Some(fraction))
        }
        None => (body, None),
    };
    if integer.is_empty() || !integer.bytes().all(|byte| byte.is_ascii_digit()) {
        return false;
    }
    let fraction_digits = match fraction {
        Some(fraction) => {
            if !fraction.bytes().all(|byte| byte.is_ascii_digit())
                || fraction.len() > MAX_DECIMAL_SCALE
            {
                return false;
            }
            fraction.len()
        }
        None => 0,
    };
    let total_digits = integer.len() + fraction_digits;
    (1..=MAX_DECIMAL_DIGITS).contains(&total_digits)
}

/// Deterministic application payload accounting for batching, not a claim
/// about database wire size: null=1, boolean=2, integer=9, text/decimal=1+len.
fn cell_payload_bytes(value: &CellValue) -> usize {
    match value {
        CellValue::Null => 1,
        CellValue::Boolean(_) => 2,
        CellValue::Integer(_) => 9,
        CellValue::Decimal(decimal) => 1 + decimal.len(),
        CellValue::Text(text) => 1 + text.len(),
    }
}

fn push_batch(
    batches: &mut Vec<ExportBatch>,
    snapshot: &SourceSnapshot,
    config: &DatabaseExportConfig,
    statement: &StatementTemplate,
    first_row: usize,
    payload_bytes: usize,
    parameters: Vec<Vec<CellValue>>,
) -> Result<(), ContractError> {
    let index = u32::try_from(batches.len()).map_err(|_| {
        err(
            "source-too-large",
            "source result exceeds the supported batch count",
        )
    })?;
    let row_count = parameters.len();
    let digest = compute_batch_digest(
        snapshot,
        config,
        statement,
        index,
        first_row,
        row_count,
        payload_bytes,
        &parameters,
    );
    batches.push(ExportBatch {
        index,
        first_row,
        row_count,
        payload_bytes,
        parameters,
        digest,
    });
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn compute_batch_digest(
    snapshot: &SourceSnapshot,
    config: &DatabaseExportConfig,
    statement: &StatementTemplate,
    index: u32,
    first_row: usize,
    row_count: usize,
    payload_bytes: usize,
    parameters: &[Vec<CellValue>],
) -> BatchDigest {
    let mut hasher = CanonicalHasher::new(b"opensilk-database-export-batch-v1");
    hasher.bytes(snapshot.source.task_id().as_bytes());
    hasher.bytes(snapshot.source.run_id().as_bytes());
    hasher.bytes(config.engine.as_str().as_bytes());
    hasher.bytes(config.connection_ref.as_bytes());
    match &config.schema {
        Some(schema) => {
            hasher.u64(1);
            hasher.bytes(schema.as_bytes());
        }
        None => hasher.u64(0),
    }
    hasher.bytes(config.table.as_bytes());
    hasher.bytes(statement.sql.as_bytes());
    hasher.u64(statement.columns.len() as u64);
    for column in &statement.columns {
        hasher.bytes(column.target.as_bytes());
        hasher.u64(column.value_type.digest_tag());
        hasher.u64(u64::from(column.nullable));
    }
    hasher.u64(u64::from(index));
    hasher.u64(first_row as u64);
    hasher.u64(row_count as u64);
    hasher.u64(payload_bytes as u64);
    hasher.u64(parameters.len() as u64);
    for row in parameters {
        hasher.u64(row.len() as u64);
        for cell in row {
            encode_cell(&mut hasher, cell);
        }
    }
    hasher.finish()
}

fn encode_cell(hasher: &mut CanonicalHasher, cell: &CellValue) {
    match cell {
        CellValue::Null => hasher.u64(0),
        CellValue::Boolean(value) => {
            hasher.u64(1);
            hasher.u64(u64::from(*value));
        }
        CellValue::Integer(value) => {
            hasher.u64(2);
            hasher.i64(*value);
        }
        CellValue::Decimal(decimal) => {
            hasher.u64(3);
            hasher.bytes(decimal.as_bytes());
        }
        CellValue::Text(text) => {
            hasher.u64(4);
            hasher.bytes(text.as_bytes());
        }
    }
}

fn compute_plan_digest(
    snapshot: &SourceSnapshot,
    config: &DatabaseExportConfig,
    statement: &StatementTemplate,
    batches: &[ExportBatch],
) -> BatchDigest {
    let mut hasher = CanonicalHasher::new(b"opensilk-database-export-plan-v1");
    hasher.bytes(snapshot.source.task_id().as_bytes());
    hasher.bytes(snapshot.source.run_id().as_bytes());
    hasher.bytes(config.engine.as_str().as_bytes());
    hasher.bytes(config.connection_ref.as_bytes());
    match &config.schema {
        Some(schema) => {
            hasher.u64(1);
            hasher.bytes(schema.as_bytes());
        }
        None => hasher.u64(0),
    }
    hasher.bytes(config.table.as_bytes());
    hasher.bytes(statement.sql.as_bytes());
    hasher.u64(statement.columns.len() as u64);
    for column in &statement.columns {
        hasher.bytes(column.target.as_bytes());
        hasher.u64(column.value_type.digest_tag());
        hasher.u64(u64::from(column.nullable));
    }
    hasher.u64(snapshot.rows.len() as u64);
    hasher.u64(batches.len() as u64);
    for batch in batches {
        hasher.u64(u64::from(batch.index));
        hasher.u64(batch.first_row as u64);
        hasher.u64(batch.row_count as u64);
        hasher.u64(batch.payload_bytes as u64);
        hasher.bytes(batch.digest.as_bytes());
    }
    hasher.finish()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiptState {
    Saved,
    Skipped,
    Failed,
    Unconfirmed,
}

impl ReceiptState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Saved => "saved",
            Self::Skipped => "skipped",
            Self::Failed => "failed",
            Self::Unconfirmed => "unconfirmed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BatchOutcome {
    Committed,
    RolledBack,
    Unknown,
}

impl BatchOutcome {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Committed => "committed",
            Self::RolledBack => "rolled-back",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportReceipt {
    state: ReceiptState,
    source_run_id: String,
    engine: DatabaseEngine,
    connection_ref: String,
    table: String,
    rows_committed: u64,
    batches_committed: u32,
    batches_total: u32,
}

impl ExportReceipt {
    pub const fn state(&self) -> ReceiptState {
        self.state
    }

    pub fn source_run_id(&self) -> &str {
        &self.source_run_id
    }

    pub const fn engine(&self) -> DatabaseEngine {
        self.engine
    }

    pub fn connection_ref(&self) -> &str {
        &self.connection_ref
    }

    pub fn table(&self) -> &str {
        &self.table
    }

    pub const fn rows_committed(&self) -> u64 {
        self.rows_committed
    }

    pub const fn batches_committed(&self) -> u32 {
        self.batches_committed
    }

    pub const fn batches_total(&self) -> u32 {
        self.batches_total
    }

    /// Result completion and export completion are separate. A failed or
    /// unconfirmed export never authorizes replaying the claimed scheduled
    /// slot; a future retry needs a new claim or explicit reconciliation.
    pub const fn retry_same_slot_allowed(&self) -> bool {
        false
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LedgerBatchState {
    Pending,
    Claimed,
    Committed,
    RolledBack,
    Unknown,
}

impl LedgerBatchState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Claimed => "claimed",
            Self::Committed => "committed",
            Self::RolledBack => "rolled-back",
            Self::Unknown => "unknown",
        }
    }

    fn from_str(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(Self::Pending),
            "claimed" => Some(Self::Claimed),
            "committed" => Some(Self::Committed),
            "rolled-back" => Some(Self::RolledBack),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }

    fn digest_tag(self) -> u64 {
        match self {
            Self::Pending => 1,
            Self::Claimed => 2,
            Self::Committed => 3,
            Self::RolledBack => 4,
            Self::Unknown => 5,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerEntry {
    batch_index: u32,
    first_row: usize,
    row_count: usize,
    digest: BatchDigest,
    state: LedgerBatchState,
}

impl LedgerEntry {
    pub const fn batch_index(&self) -> u32 {
        self.batch_index
    }

    pub const fn first_row(&self) -> usize {
        self.first_row
    }

    pub const fn row_count(&self) -> usize {
        self.row_count
    }

    pub fn digest(&self) -> &BatchDigest {
        &self.digest
    }

    pub const fn state(&self) -> LedgerBatchState {
        self.state
    }
}

/// Durable local ledger for one prepared export plan. Entries bind the plan's
/// batch digests to explicit Pending -> Claimed -> terminal transitions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportLedger {
    source_task_id: String,
    source_run_id: String,
    plan_digest: BatchDigest,
    total_rows: u64,
    entries: Vec<LedgerEntry>,
}

impl ExportLedger {
    pub fn source_task_id(&self) -> &str {
        &self.source_task_id
    }

    pub fn source_run_id(&self) -> &str {
        &self.source_run_id
    }

    pub fn plan_digest(&self) -> &BatchDigest {
        &self.plan_digest
    }

    pub const fn total_rows(&self) -> u64 {
        self.total_rows
    }

    pub fn entries(&self) -> &[LedgerEntry] {
        &self.entries
    }

    pub fn validate_against(&self, plan: &PreparedExport) -> Result<(), ContractError> {
        if self.source_task_id != plan.source.task_id()
            || self.source_run_id != plan.source.run_id()
            || self.plan_digest != plan.plan_digest
            || self.total_rows != plan.total_rows as u64
            || self.entries.len() != plan.batches.len()
        {
            return Err(err(
                "ledger-plan-mismatch",
                "ledger header does not match the prepared export plan",
            ));
        }
        for (entry, batch) in self.entries.iter().zip(plan.batches.iter()) {
            if entry.batch_index != batch.index
                || entry.first_row != batch.first_row
                || entry.row_count != batch.row_count
                || entry.digest != batch.digest
            {
                return Err(err(
                    "ledger-plan-mismatch",
                    "ledger batch digest or metadata does not match the prepared export plan",
                ));
            }
        }
        Ok(())
    }

    /// Mark claims left by an interrupted process as Unknown, because the
    /// send/commit boundary is no longer knowable. Returns true if changed.
    pub fn recover_claims(&mut self, plan: &PreparedExport) -> Result<bool, ContractError> {
        self.validate_against(plan)?;
        let mut changed = false;
        for entry in &mut self.entries {
            if entry.state == LedgerBatchState::Claimed {
                entry.state = LedgerBatchState::Unknown;
                changed = true;
            }
        }
        Ok(changed)
    }

    /// Claim exactly the next pending batch before sending it. A previously
    /// claimed, committed, rolled-back, or unknown batch is never re-claimable.
    pub fn claim_batch(
        &mut self,
        plan: &PreparedExport,
        batch_index: u32,
    ) -> Result<(), ContractError> {
        self.validate_against(plan)?;
        let index = usize::try_from(batch_index).map_err(|_| {
            err(
                "ledger-batch-index-invalid",
                "batch index does not identify a batch in the prepared plan",
            )
        })?;
        if self.entries.get(index).is_none() {
            return Err(err(
                "ledger-batch-index-invalid",
                "batch index does not identify a batch in the prepared plan",
            ));
        }
        if self.entries[..index]
            .iter()
            .any(|earlier| earlier.state != LedgerBatchState::Committed)
        {
            return Err(err(
                "ledger-batch-not-next",
                "all earlier batches must be committed before claiming this batch",
            ));
        }
        let entry = &mut self.entries[index];
        match entry.state {
            LedgerBatchState::Pending => {
                entry.state = LedgerBatchState::Claimed;
                Ok(())
            }
            LedgerBatchState::Claimed => Err(err(
                "ledger-batch-already-claimed",
                "a claimed batch must never be sent again",
            )),
            LedgerBatchState::Committed => Err(err(
                "ledger-batch-already-committed",
                "a committed batch must never be sent again",
            )),
            LedgerBatchState::RolledBack | LedgerBatchState::Unknown => Err(err(
                "ledger-batch-terminal",
                "a failed or unknown batch must never be replayed in the same slot",
            )),
        }
    }

    pub fn record_outcome(
        &mut self,
        plan: &PreparedExport,
        batch_index: u32,
        outcome: BatchOutcome,
    ) -> Result<(), ContractError> {
        self.validate_against(plan)?;
        let index = usize::try_from(batch_index).map_err(|_| {
            err(
                "ledger-batch-index-invalid",
                "batch index does not identify a batch in the prepared plan",
            )
        })?;
        let entry = self.entries.get_mut(index).ok_or_else(|| {
            err(
                "ledger-batch-index-invalid",
                "batch index does not identify a batch in the prepared plan",
            )
        })?;
        if entry.state != LedgerBatchState::Claimed {
            return Err(err(
                "ledger-batch-not-claimed",
                "batch outcome requires a durably claimed batch",
            ));
        }
        entry.state = match outcome {
            BatchOutcome::Committed => LedgerBatchState::Committed,
            BatchOutcome::RolledBack => LedgerBatchState::RolledBack,
            BatchOutcome::Unknown => LedgerBatchState::Unknown,
        };
        Ok(())
    }

    pub fn receipt(&self, plan: &PreparedExport) -> Result<ExportReceipt, ContractError> {
        self.validate_against(plan)?;
        let total = u32::try_from(self.entries.len()).map_err(|_| {
            err(
                "ledger-plan-mismatch",
                "ledger batch count exceeds the receipt range",
            )
        })?;
        let mut committed_rows = 0u64;
        let mut committed_batches = 0u32;

        for (index, entry) in self.entries.iter().enumerate() {
            match entry.state {
                LedgerBatchState::Committed => {
                    committed_rows = committed_rows.saturating_add(entry.row_count as u64);
                    committed_batches = committed_batches.saturating_add(1);
                }
                LedgerBatchState::RolledBack => {
                    if self.entries[index + 1..]
                        .iter()
                        .any(|later| later.state != LedgerBatchState::Pending)
                    {
                        return Ok(self.receipt_with(
                            plan,
                            ReceiptState::Unconfirmed,
                            committed_rows,
                            committed_batches,
                            total,
                        ));
                    }
                    return Ok(self.receipt_with(
                        plan,
                        ReceiptState::Failed,
                        committed_rows,
                        committed_batches,
                        total,
                    ));
                }
                LedgerBatchState::Unknown | LedgerBatchState::Claimed => {
                    return Ok(self.receipt_with(
                        plan,
                        ReceiptState::Unconfirmed,
                        committed_rows,
                        committed_batches,
                        total,
                    ));
                }
                LedgerBatchState::Pending => {
                    return Ok(self.receipt_with(
                        plan,
                        ReceiptState::Unconfirmed,
                        committed_rows,
                        committed_batches,
                        total,
                    ));
                }
            }
        }

        Ok(self.receipt_with(
            plan,
            ReceiptState::Saved,
            committed_rows,
            committed_batches,
            total,
        ))
    }

    fn receipt_with(
        &self,
        plan: &PreparedExport,
        state: ReceiptState,
        rows_committed: u64,
        batches_committed: u32,
        batches_total: u32,
    ) -> ExportReceipt {
        ExportReceipt {
            state,
            source_run_id: plan.source.run_id.clone(),
            engine: plan.engine,
            connection_ref: plan.connection_ref.clone(),
            table: plan.table.clone(),
            rows_committed,
            batches_committed,
            batches_total,
        }
    }

    pub fn save(&self, path: &Path) -> Result<(), ContractError> {
        if let Ok(metadata) = fs::symlink_metadata(path)
            && (metadata.file_type().is_symlink()
                || is_reparse_point(&metadata)
                || !metadata.is_file())
        {
            return Err(err(
                "ledger-path-unsafe",
                "ledger destination is not a regular local file",
            ));
        }

        let bytes = serde_json::to_vec(&self.to_json()).map_err(|_| {
            err(
                "ledger-write-failed",
                "ledger could not be encoded for local persistence",
            )
        })?;
        if bytes.len() > MAX_LEDGER_BYTES {
            return Err(err(
                "ledger-too-large",
                "ledger exceeds the local persistence size limit",
            ));
        }

        let parent = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        if !parent.is_dir() {
            return Err(err(
                "ledger-write-failed",
                "ledger parent directory is unavailable",
            ));
        }

        let temp = ledger_temp_path(parent);
        let write_result = (|| -> Result<(), std::io::Error> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, path)
        })();
        if write_result.is_err() {
            let _ = fs::remove_file(&temp);
            return Err(err(
                "ledger-write-failed",
                "ledger could not be atomically persisted",
            ));
        }
        Ok(())
    }

    pub fn load(path: &Path) -> Result<Self, ContractError> {
        let metadata = fs::symlink_metadata(path)
            .map_err(|_| err("ledger-unavailable", "local export ledger is not available"))?;
        if metadata.file_type().is_symlink() || is_reparse_point(&metadata) || !metadata.is_file() {
            return Err(err(
                "ledger-path-unsafe",
                "ledger source is not a regular local file",
            ));
        }
        if metadata.len() > MAX_LEDGER_BYTES as u64 {
            return Err(err(
                "ledger-too-large",
                "ledger exceeds the local persistence size limit",
            ));
        }
        let bytes = fs::read(path).map_err(|_| {
            err(
                "ledger-unavailable",
                "local export ledger could not be read",
            )
        })?;
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| err("ledger-invalid", "local export ledger is not valid JSON"))?;
        Self::from_json_value(&value)
    }

    fn to_json(&self) -> Value {
        let entries = self
            .entries
            .iter()
            .map(|entry| {
                json!({
                    "batchIndex": entry.batch_index,
                    "firstRow": entry.first_row as u64,
                    "rowCount": entry.row_count as u64,
                    "digest": entry.digest.to_hex(),
                    "state": entry.state.as_str()
                })
            })
            .collect::<Vec<_>>();
        json!({
            "version": LEDGER_VERSION,
            "sourceTaskId": self.source_task_id,
            "sourceRunId": self.source_run_id,
            "planDigest": self.plan_digest.to_hex(),
            "totalRows": self.total_rows,
            "entries": entries,
            "checksum": self.checksum().to_hex()
        })
    }

    fn from_json_value(value: &Value) -> Result<Self, ContractError> {
        let invalid = || err("ledger-invalid", "local export ledger has an invalid shape");
        let object = value.as_object().ok_or_else(invalid)?;
        reject_unknown_fields(object, LEDGER_TOP_FIELDS, invalid())?;

        if object.get("version").and_then(Value::as_u64) != Some(LEDGER_VERSION) {
            return Err(err(
                "ledger-version-unsupported",
                "local export ledger version is not supported",
            ));
        }

        let source_task_id = object
            .get("sourceTaskId")
            .and_then(Value::as_str)
            .filter(|value| valid_source_id(value))
            .ok_or_else(invalid)?;
        let source_run_id = object
            .get("sourceRunId")
            .and_then(Value::as_str)
            .filter(|value| valid_source_id(value))
            .ok_or_else(invalid)?;
        let plan_digest = object
            .get("planDigest")
            .and_then(Value::as_str)
            .and_then(BatchDigest::from_hex)
            .ok_or_else(invalid)?;
        let total_rows = object
            .get("totalRows")
            .and_then(Value::as_u64)
            .filter(|total| (1..=MAX_SNAPSHOT_ROWS as u64).contains(total))
            .ok_or_else(invalid)?;
        let raw_entries = object
            .get("entries")
            .and_then(Value::as_array)
            .filter(|entries| !entries.is_empty() && entries.len() <= MAX_SNAPSHOT_ROWS)
            .ok_or_else(invalid)?;

        let mut entries = Vec::with_capacity(raw_entries.len());
        let mut expected_first_row = 0u64;
        for (expected_index, raw_entry) in raw_entries.iter().enumerate() {
            let entry = raw_entry.as_object().ok_or_else(invalid)?;
            reject_unknown_fields(entry, LEDGER_ENTRY_FIELDS, invalid())?;
            let batch_index = entry
                .get("batchIndex")
                .and_then(Value::as_u64)
                .filter(|index| *index == expected_index as u64)
                .ok_or_else(invalid)?;
            let first_row = entry
                .get("firstRow")
                .and_then(Value::as_u64)
                .filter(|row| *row == expected_first_row)
                .ok_or_else(invalid)?;
            let row_count = entry
                .get("rowCount")
                .and_then(Value::as_u64)
                .filter(|count| (1..=u64::from(MAX_ROWS_PER_BATCH_CAP)).contains(count))
                .ok_or_else(invalid)?;
            expected_first_row = expected_first_row
                .checked_add(row_count)
                .filter(|next| *next <= total_rows)
                .ok_or_else(invalid)?;
            let digest = entry
                .get("digest")
                .and_then(Value::as_str)
                .and_then(BatchDigest::from_hex)
                .ok_or_else(invalid)?;
            let state = entry
                .get("state")
                .and_then(Value::as_str)
                .and_then(LedgerBatchState::from_str)
                .ok_or_else(invalid)?;
            entries.push(LedgerEntry {
                batch_index: batch_index as u32,
                first_row: first_row as usize,
                row_count: row_count as usize,
                digest,
                state,
            });
        }
        if expected_first_row != total_rows {
            return Err(invalid());
        }

        let checksum = object
            .get("checksum")
            .and_then(Value::as_str)
            .and_then(BatchDigest::from_hex)
            .ok_or_else(invalid)?;
        let ledger = Self {
            source_task_id: source_task_id.to_owned(),
            source_run_id: source_run_id.to_owned(),
            plan_digest,
            total_rows,
            entries,
        };
        if ledger.checksum() != checksum {
            return Err(err(
                "ledger-checksum-mismatch",
                "local export ledger checksum does not match its contents",
            ));
        }
        Ok(ledger)
    }

    fn checksum(&self) -> BatchDigest {
        let mut hasher = CanonicalHasher::new(b"opensilk-database-export-ledger-v1");
        hasher.u64(LEDGER_VERSION);
        hasher.bytes(self.source_task_id.as_bytes());
        hasher.bytes(self.source_run_id.as_bytes());
        hasher.bytes(self.plan_digest.as_bytes());
        hasher.u64(self.total_rows);
        hasher.u64(self.entries.len() as u64);
        for entry in &self.entries {
            hasher.u64(u64::from(entry.batch_index));
            hasher.u64(entry.first_row as u64);
            hasher.u64(entry.row_count as u64);
            hasher.bytes(entry.digest.as_bytes());
            hasher.u64(entry.state.digest_tag());
        }
        hasher.finish()
    }
}

pub fn bind_ledger(plan: &PreparedExport) -> ExportLedger {
    let entries = plan
        .batches
        .iter()
        .map(|batch| LedgerEntry {
            batch_index: batch.index,
            first_row: batch.first_row,
            row_count: batch.row_count,
            digest: batch.digest,
            state: LedgerBatchState::Pending,
        })
        .collect();
    ExportLedger {
        source_task_id: plan.source.task_id.clone(),
        source_run_id: plan.source.run_id.clone(),
        plan_digest: plan.plan_digest,
        total_rows: plan.total_rows as u64,
        entries,
    }
}

/// Create a fresh durable ledger without overwriting an existing local file.
pub fn create_durable_ledger(
    plan: &PreparedExport,
    path: &Path,
) -> Result<ExportLedger, ContractError> {
    if fs::symlink_metadata(path).is_ok() {
        return Err(err(
            "ledger-already-exists",
            "an existing local ledger must be loaded instead of overwritten",
        ));
    }
    let ledger = bind_ledger(plan);
    ledger.save(path)?;
    Ok(ledger)
}

/// Load a ledger, bind it to the exact plan, and turn abandoned claims into
/// Unknown before persisting the recovered state.
pub fn load_recovered_ledger(
    path: &Path,
    plan: &PreparedExport,
) -> Result<ExportLedger, ContractError> {
    let mut ledger = ExportLedger::load(path)?;
    ledger.validate_against(plan)?;
    if ledger.recover_claims(plan)? {
        ledger.save(path)?;
    }
    Ok(ledger)
}

/// Durably claim one batch before its send begins. Memory is updated only
/// after the updated ledger has been persisted.
pub fn claim_batch_durable(
    plan: &PreparedExport,
    ledger: &mut ExportLedger,
    path: &Path,
    batch_index: u32,
) -> Result<(), ContractError> {
    let mut next = ledger.clone();
    next.claim_batch(plan, batch_index)?;
    next.save(path)?;
    *ledger = next;
    Ok(())
}

/// Durably record one terminal batch outcome after send returns.
pub fn record_outcome_durable(
    plan: &PreparedExport,
    ledger: &mut ExportLedger,
    path: &Path,
    batch_index: u32,
    outcome: BatchOutcome,
) -> Result<(), ContractError> {
    let mut next = ledger.clone();
    next.record_outcome(plan, batch_index, outcome)?;
    next.save(path)?;
    *ledger = next;
    Ok(())
}

fn ledger_temp_path(parent: &Path) -> PathBuf {
    let sequence = LEDGER_TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    parent.join(format!(
        ".opensilk-export-ledger-{}-{sequence}.tmp",
        std::process::id()
    ))
}

fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        false
    }
}
