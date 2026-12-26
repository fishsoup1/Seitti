//! R120-E4 recurring scheduled ingestion backend.
//!
//! This module never starts a scheduler or daemon and never writes the
//! ordinary schedule SQLite store. It reads the fixed schedule database
//! (`workspace_base/ordinary-schedules-v1/schedules.sqlite`) read-only during
//! native host previews and visible-window ticks, binds an explicit approval
//! grant to the saved task revision, schedule plan revision/spec, source
//! engine, target and mapping, and records at most one occurrence per
//! `(owner, generation, slot, run_id)` in the existing sidecar so restarts or
//! re-approvals can never resend the same completed run.

use crate::ordinary_database_export_service::{
    ColumnDraft, DatabaseExportService, RecurringEnqueueOutcome, RecurringOccurrenceDraft,
    RecurringOccurrenceRow, ServiceError, random_hex,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

const MAX_VALID_SECONDS: u64 = 86_400;
const MAX_ACTIVE_GRANTS: i64 = 64;
const MAX_STATUS_OCCURRENCES: i64 = 100;
const MAX_EVENT_SCAN: i64 = 32;
const MAX_SPEC_BYTES: usize = 1_048_576;
const MAX_TASK_NAME_BYTES: usize = 256;
const MAX_TASK_URLS_BYTES: usize = 65_536;
const MAX_TASK_WORKFLOW_BYTES: usize = 1_048_576;
const MAX_TASK_SETTINGS_BYTES: usize = 262_144;
const MAX_REASON_BYTES: usize = 256;

fn se(code: &'static str, detail: &'static str) -> ServiceError {
    ServiceError::new(code, detail)
}

#[derive(Debug, Clone)]
pub(crate) struct RecurringPaths {
    pub workspace_db: PathBuf,
    pub schedule_db: PathBuf,
}

impl RecurringPaths {
    pub(crate) fn from_workspace_db(workspace_db: &Path) -> Result<Self, ServiceError> {
        if !workspace_db.is_absolute()
            || workspace_db.file_name().and_then(|value| value.to_str())
                != Some("opensilk.sqlite")
        {
            return Err(se(
                "recurring-path-invalid",
                "recurring workspace database path is invalid",
            ));
        }
        let parent = workspace_db
            .parent()
            .ok_or_else(|| se("recurring-path-invalid", "recurring workspace parent is missing"))?;
        Ok(Self {
            workspace_db: workspace_db.to_path_buf(),
            schedule_db: parent
                .join("ordinary-schedules-v1")
                .join("schedules.sqlite"),
        })
    }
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

fn valid_source_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 96
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'_' | b'-'))
}

fn valid_opaque_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn checked_regular_file(
    path: &Path,
    unavailable: &'static str,
    untrusted: &'static str,
) -> Result<(), ServiceError> {
    let metadata = fs::symlink_metadata(path).map_err(|_| se(unavailable, "file is unavailable"))?;
    if metadata.file_type().is_symlink() || is_reparse_point(&metadata) || !metadata.is_file() {
        return Err(se(untrusted, "file is not a regular local file"));
    }
    Ok(())
}

fn open_schedule_readonly(path: &Path) -> Result<Connection, ServiceError> {
    if !path.is_absolute()
        || path.file_name().and_then(|value| value.to_str()) != Some("schedules.sqlite")
        || path
            .parent()
            .and_then(|value| value.file_name())
            .and_then(|value| value.to_str())
            != Some("ordinary-schedules-v1")
    {
        return Err(se(
            "recurring-schedule-untrusted",
            "schedule store path is not the fixed ordinary schedule store",
        ));
    }
    let dir = path
        .parent()
        .ok_or_else(|| se("recurring-schedule-untrusted", "schedule directory is missing"))?;
    let dir_meta = fs::symlink_metadata(dir)
        .map_err(|_| se("recurring-schedule-unavailable", "schedule directory is unavailable"))?;
    if dir_meta.file_type().is_symlink() || is_reparse_point(&dir_meta) || !dir_meta.is_dir() {
        return Err(se(
            "recurring-schedule-untrusted",
            "schedule directory is not a real local directory",
        ));
    }
    checked_regular_file(
        path,
        "recurring-schedule-unavailable",
        "recurring-schedule-untrusted",
    )?;
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| se("recurring-schedule-unavailable", "schedule store is unavailable"))?;
    let _ = conn.busy_timeout(Duration::from_secs(2));
    conn.execute_batch("PRAGMA query_only = ON;")
        .map_err(|_| se("recurring-schedule-unavailable", "schedule store is unavailable"))?;
    let names: Vec<String> = {
        let mut statement = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .map_err(|_| se("recurring-schedule-unavailable", "schedule store is unavailable"))?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|_| se("recurring-schedule-unavailable", "schedule store is unavailable"))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|_| se("recurring-schedule-unavailable", "schedule store is unavailable"))?
    };
    if !names.iter().any(|name| name == "os_schedule_plan")
        || !names.iter().any(|name| name == "os_schedule_event")
        || names
            .iter()
            .any(|name| name != "os_schedule_plan" && name != "os_schedule_event")
    {
        return Err(se(
            "recurring-schedule-untrusted",
            "schedule store schema is not recognized",
        ));
    }
    require_columns(
        &conn,
        "os_schedule_plan",
        &[
            "owner",
            "generation",
            "enabled",
            "revision",
            "spec",
            "minutes",
            "next_due",
            "expires",
            "reason",
        ],
    )?;
    require_columns(
        &conn,
        "os_schedule_event",
        &[
            "owner", "generation", "slot", "state", "run_id", "reason", "updated",
        ],
    )?;
    Ok(conn)
}

fn require_columns(
    conn: &Connection,
    table: &str,
    required: &[&str],
) -> Result<(), ServiceError> {
    let mut statement = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|_| se("recurring-schedule-untrusted", "schedule schema is invalid"))?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|_| se("recurring-schedule-untrusted", "schedule schema is invalid"))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| se("recurring-schedule-untrusted", "schedule schema is invalid"))?;
    if required
        .iter()
        .any(|column| !names.iter().any(|name| name == column))
    {
        return Err(se(
            "recurring-schedule-untrusted",
            "schedule schema is missing required columns",
        ));
    }
    Ok(())
}

fn open_workspace_readonly(path: &Path) -> Result<Connection, ServiceError> {
    if !path.is_absolute()
        || path.file_name().and_then(|value| value.to_str()) != Some("opensilk.sqlite")
    {
        return Err(se(
            "recurring-task-unavailable",
            "workspace store path is invalid",
        ));
    }
    checked_regular_file(
        path,
        "recurring-task-unavailable",
        "recurring-task-unavailable",
    )?;
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| se("recurring-task-unavailable", "workspace store is unavailable"))?;
    let _ = conn.busy_timeout(Duration::from_secs(2));
    conn.execute_batch("PRAGMA query_only = ON;")
        .map_err(|_| se("recurring-task-unavailable", "workspace store is unavailable"))?;
    Ok(conn)
}

fn open_store_readonly(store: &Path) -> Result<Connection, ServiceError> {
    let dir_meta = fs::symlink_metadata(store)
        .map_err(|_| se("source-unavailable", "ordinary private store is unavailable"))?;
    if dir_meta.file_type().is_symlink() || is_reparse_point(&dir_meta) || !dir_meta.is_dir() {
        return Err(se(
            "source-path-unsafe",
            "ordinary private store path is unsafe",
        ));
    }
    let db_path = store.join("local.sqlite");
    checked_regular_file(&db_path, "source-unavailable", "source-path-unsafe")?;
    let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| se("source-unavailable", "ordinary private store is unavailable"))?;
    let _ = conn.busy_timeout(Duration::from_secs(2));
    conn.execute_batch("PRAGMA query_only = ON;")
        .map_err(|_| se("source-unavailable", "ordinary private store is unavailable"))?;
    Ok(conn)
}

struct Hasher(Sha256);

impl Hasher {
    fn new(domain: &[u8]) -> Self {
        let mut hasher = Sha256::new();
        hasher.update((domain.len() as u64).to_be_bytes());
        hasher.update(domain);
        Self(hasher)
    }

    fn bytes(&mut self, value: &[u8]) {
        self.0.update((value.len() as u64).to_be_bytes());
        self.0.update(value);
    }

    fn text(&mut self, value: &str) {
        self.bytes(value.as_bytes());
    }

    fn finish_hex(self) -> String {
        let digest = self.0.finalize();
        let mut output = String::with_capacity(64);
        for byte in digest {
            use std::fmt::Write as _;
            let _ = write!(&mut output, "{byte:02x}");
        }
        output
    }
}

fn digest_fields(domain: &[u8], fields: &[&str]) -> String {
    let mut hasher = Hasher::new(domain);
    for field in fields {
        hasher.text(field);
    }
    hasher.finish_hex()
}

fn task_revision_digest(name: &str, urls: &str, workflow: &str, settings: &str) -> String {
    digest_fields(
        b"opensilk-r120e4-task-revision-v1",
        &[name, urls, workflow, settings],
    )
}

struct TaskRevision {
    digest: String,
}

fn read_task_revision(workspace_db: &Path, owner: &str) -> Result<TaskRevision, ServiceError> {
    let conn = open_workspace_readonly(workspace_db)?;
    let raw = conn
        .query_row(
            "SELECT name, urls_json, workflow_json, settings_json FROM tasks \
             WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM task_recycle WHERE task_id = ?1)",
            params![owner],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            },
        )
        .optional()
        .map_err(|_| se("recurring-task-unavailable", "saved task is unavailable"))?;
    let Some((name, urls, workflow, settings)) = raw else {
        return Err(se(
            "recurring-task-unavailable",
            "saved task is unavailable",
        ));
    };
    if name.trim().is_empty()
        || name.len() > MAX_TASK_NAME_BYTES
        || name.chars().any(char::is_control)
        || urls.len() > MAX_TASK_URLS_BYTES
        || workflow.len() > MAX_TASK_WORKFLOW_BYTES
        || settings.len() > MAX_TASK_SETTINGS_BYTES
    {
        return Err(se("recurring-task-invalid", "saved task revision is invalid"));
    }
    Ok(TaskRevision {
        digest: task_revision_digest(&name, &urls, &workflow, &settings),
    })
}

struct SchedulePlanRow {
    owner: String,
    generation: i64,
    enabled: i64,
    revision: String,
    spec: String,
    minutes: i64,
    expires: i64,
}

impl SchedulePlanRow {
    fn revision_digest(&self) -> String {
        digest_fields(
            b"opensilk-r120e4-schedule-revision-v1",
            &[&self.revision],
        )
    }

    fn spec_digest(&self) -> String {
        digest_fields(b"opensilk-r120e4-schedule-spec-v1", &[&self.spec])
    }
}

type RawPlanRow = (
    String,
    i64,
    i64,
    String,
    String,
    i64,
    i64,
    i64,
    String,
);

fn read_plan(
    conn: &Connection,
    owner: &str,
) -> Result<Option<SchedulePlanRow>, ServiceError> {
    let raw = conn
        .query_row(
            "SELECT owner, generation, enabled, revision, spec, minutes, next_due, expires, reason \
             FROM os_schedule_plan WHERE owner = ?1",
            params![owner],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, i64>(7)?,
                    row.get::<_, String>(8)?,
                ))
            },
        )
        .optional()
        .map_err(|_| se("recurring-schedule-invalid", "schedule plan row is invalid"))?;
    let Some((
        row_owner,
        generation,
        enabled,
        revision,
        spec,
        minutes,
        next_due,
        expires,
        reason,
    )): Option<RawPlanRow> = raw
    else {
        return Ok(None);
    };
    if row_owner != owner
        || !valid_source_id(&row_owner)
        || generation <= 0
        || !matches!(enabled, 0 | 1)
        || revision.is_empty()
        || revision.len() > 256
        || revision.chars().any(char::is_control)
        || spec.is_empty()
        || spec.len() > MAX_SPEC_BYTES
        || !(1..=10_080).contains(&minutes)
        || next_due <= 0
        || expires <= 0
        || reason.len() > MAX_REASON_BYTES
    {
        return Err(se("recurring-schedule-invalid", "schedule plan row is invalid"));
    }
    Ok(Some(SchedulePlanRow {
        owner: row_owner,
        generation,
        enabled,
        revision,
        spec,
        minutes,
        expires,
    }))
}

fn plan_source_engine(plan: &SchedulePlanRow, owner: &str) -> Result<String, &'static str> {
    if plan.owner != owner {
        return Err("recurring-schedule-invalid");
    }
    let value: Value =
        serde_json::from_str(&plan.spec).map_err(|_| "recurring-schedule-invalid")?;
    let object = value
        .as_object()
        .ok_or("recurring-schedule-invalid")?;
    if object.get("sourceTaskId").and_then(Value::as_str) != Some(owner) {
        return Err("recurring-schedule-invalid");
    }
    if object.get("authorized") != Some(&Value::Bool(true)) {
        return Err("recurring-schedule-invalid");
    }
    let engine = object
        .get("engine")
        .and_then(Value::as_str)
        .ok_or("recurring-schedule-invalid")?;
    if !matches!(engine, "scrapy" | "playwright") {
        return Err("recurring-schedule-invalid");
    }
    Ok(engine.to_owned())
}

#[derive(Debug, Clone)]
pub(crate) struct RecurringGrantRow {
    pub grant_id: String,
    pub owner: String,
    pub config_id: String,
    pub config_revision: u64,
    pub engine: String,
    pub source_engine: String,
    pub target_digest: String,
    pub mapping_digest: String,
    pub schedule_generation: i64,
    pub schedule_revision_digest: String,
    pub schedule_spec_digest: String,
    pub task_digest: String,
    pub state: String,
    pub reason: String,
    pub approved_ms: i64,
    pub expires_ms: i64,
    pub changed_ms: i64,
}

type RawGrant = (
    String,
    String,
    String,
    i64,
    String,
    String,
    String,
    String,
    i64,
    String,
    String,
    String,
    String,
    String,
    i64,
    i64,
    i64,
);

fn parse_grant(raw: RawGrant) -> Result<RecurringGrantRow, ServiceError> {
    let (
        grant_id,
        owner,
        config_id,
        config_revision,
        engine,
        source_engine,
        target_digest,
        mapping_digest,
        schedule_generation,
        schedule_revision_digest,
        schedule_spec_digest,
        task_digest,
        state,
        reason,
        approved_ms,
        expires_ms,
        changed_ms,
    ) = raw;
    let invalid = || se("sidecar-invalid", "recurring grant row is invalid");
    if !valid_opaque_id(&grant_id)
        || !valid_source_id(&owner)
        || !valid_opaque_id(&config_id)
        || config_revision <= 0
        || !matches!(engine.as_str(), "mysql" | "postgresql")
        || !matches!(source_engine.as_str(), "scrapy" | "playwright")
        || !valid_digest(&target_digest)
        || !valid_digest(&mapping_digest)
        || schedule_generation <= 0
        || !valid_digest(&schedule_revision_digest)
        || !valid_digest(&schedule_spec_digest)
        || !valid_digest(&task_digest)
        || !matches!(state.as_str(), "active" | "disabled" | "stopped")
        || reason.len() > MAX_REASON_BYTES
        || reason.chars().any(char::is_control)
        || approved_ms <= 0
        || expires_ms < approved_ms
        || changed_ms <= 0
    {
        return Err(invalid());
    }
    Ok(RecurringGrantRow {
        grant_id,
        owner,
        config_id,
        config_revision: config_revision as u64,
        engine,
        source_engine,
        target_digest,
        mapping_digest,
        schedule_generation,
        schedule_revision_digest,
        schedule_spec_digest,
        task_digest,
        state,
        reason,
        approved_ms,
        expires_ms,
        changed_ms,
    })
}

fn load_grant(
    conn: &Connection,
    grant_id: &str,
) -> Result<Option<RecurringGrantRow>, ServiceError> {
    if !valid_opaque_id(grant_id) {
        return Ok(None);
    }
    let raw = conn
        .query_row(
            "SELECT grant_id, owner, config_id, config_revision, engine, source_engine, \
                    target_digest, mapping_digest, schedule_generation, schedule_revision_digest, \
                    schedule_spec_digest, task_digest, state, reason, approved_ms, expires_ms, changed_ms \
             FROM os_recurring_grant WHERE grant_id = ?1",
            params![grant_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, i64>(8)?,
                    row.get::<_, String>(9)?,
                    row.get::<_, String>(10)?,
                    row.get::<_, String>(11)?,
                    row.get::<_, String>(12)?,
                    row.get::<_, String>(13)?,
                    row.get::<_, i64>(14)?,
                    row.get::<_, i64>(15)?,
                    row.get::<_, i64>(16)?,
                ))
            },
        )
        .optional()
        .map_err(|_| se("sidecar-unavailable", "recurring grant store is unavailable"))?;
    raw.map(parse_grant).transpose()
}

fn load_active_grants(conn: &Connection) -> Result<Vec<RecurringGrantRow>, ServiceError> {
    let mut statement = conn
        .prepare(
            "SELECT grant_id, owner, config_id, config_revision, engine, source_engine, \
                    target_digest, mapping_digest, schedule_generation, schedule_revision_digest, \
                    schedule_spec_digest, task_digest, state, reason, approved_ms, expires_ms, changed_ms \
             FROM os_recurring_grant WHERE state = 'active' \
             ORDER BY approved_ms ASC, grant_id ASC LIMIT ?1",
        )
        .map_err(|_| se("sidecar-unavailable", "recurring grant store is unavailable"))?;
    let rows = statement
        .query_map(params![MAX_ACTIVE_GRANTS], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, i64>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, String>(10)?,
                row.get::<_, String>(11)?,
                row.get::<_, String>(12)?,
                row.get::<_, String>(13)?,
                row.get::<_, i64>(14)?,
                row.get::<_, i64>(15)?,
                row.get::<_, i64>(16)?,
            ))
        })
        .map_err(|_| se("sidecar-unavailable", "recurring grant store is unavailable"))?;
    let mut grants = Vec::new();
    for row in rows {
        let raw = row.map_err(|_| se("sidecar-unavailable", "recurring grant store is unavailable"))?;
        grants.push(parse_grant(raw)?);
    }
    Ok(grants)
}

fn load_grants_for_owner(
    conn: &Connection,
    owner: &str,
) -> Result<Vec<RecurringGrantRow>, ServiceError> {
    let mut statement = conn
        .prepare(
            "SELECT grant_id, owner, config_id, config_revision, engine, source_engine, \
                    target_digest, mapping_digest, schedule_generation, schedule_revision_digest, \
                    schedule_spec_digest, task_digest, state, reason, approved_ms, expires_ms, changed_ms \
             FROM os_recurring_grant WHERE owner = ?1 \
             ORDER BY approved_ms DESC, grant_id DESC LIMIT 100",
        )
        .map_err(|_| se("sidecar-unavailable", "recurring grant store is unavailable"))?;
    let rows = statement
        .query_map(params![owner], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, i64>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, String>(10)?,
                row.get::<_, String>(11)?,
                row.get::<_, String>(12)?,
                row.get::<_, String>(13)?,
                row.get::<_, i64>(14)?,
                row.get::<_, i64>(15)?,
                row.get::<_, i64>(16)?,
            ))
        })
        .map_err(|_| se("sidecar-unavailable", "recurring grant store is unavailable"))?;
    let mut grants = Vec::new();
    for row in rows {
        let raw = row.map_err(|_| se("sidecar-unavailable", "recurring grant store is unavailable"))?;
        grants.push(parse_grant(raw)?);
    }
    Ok(grants)
}

fn active_grant_exists(
    conn: &Connection,
    owner: &str,
    now_ms: i64,
) -> Result<bool, ServiceError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM os_recurring_grant \
             WHERE owner = ?1 AND state = 'active' AND expires_ms >= ?2 LIMIT 1",
            params![owner, now_ms],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| se("sidecar-unavailable", "recurring grant store is unavailable"))?;
    Ok(found.is_some())
}

#[derive(Debug, Clone)]
pub(crate) struct RecurringPreview {
    pub owner: String,
    pub config_id: String,
    pub config_revision: u64,
    pub engine: String,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub schema: String,
    pub table: String,
    pub username_hint: String,
    pub columns: Vec<ColumnDraft>,
    pub target_digest: String,
    pub mapping_digest: String,
    pub source_engine: String,
    pub schedule_generation: i64,
    pub schedule_minutes: u32,
    pub schedule_expires_at_ms: i64,
    pub schedule_revision_digest: String,
    pub schedule_spec_digest: String,
    pub task_digest: String,
    pub created_ms: i64,
    pub expires_at_ms: i64,
}

impl RecurringPreview {
    pub(crate) fn to_json(&self, review_id: &str) -> Value {
        json!({
            "op": "recurring-preview",
            "owner": &self.owner,
            "reviewId": review_id,
            "configId": &self.config_id,
            "configRevision": self.config_revision,
            "engine": &self.engine,
            "host": &self.host,
            "port": self.port,
            "database": &self.database,
            "schema": &self.schema,
            "table": &self.table,
            "usernameHint": &self.username_hint,
            "columns": self.columns.iter().map(|column| json!({
                "source": &column.source,
                "target": &column.target,
                "type": "text",
                "nullable": column.nullable,
            })).collect::<Vec<_>>(),
            "sourceTaskId": &self.owner,
            "sourceEngine": &self.source_engine,
            "scheduleGeneration": self.schedule_generation,
            "scheduleMinutes": self.schedule_minutes,
            "scheduleExpiresAtMs": self.schedule_expires_at_ms,
            "scheduleRevisionDigest": &self.schedule_revision_digest,
            "scheduleSpecDigest": &self.schedule_spec_digest,
            "taskDigest": &self.task_digest,
            "targetDigest": &self.target_digest,
            "mappingDigest": &self.mapping_digest,
            "createdMs": self.created_ms,
            "approvalExpiresAtMs": self.expires_at_ms,
            "approvalValidUntilMs": self.expires_at_ms,
            "writeApproved": false,
            "recurring": true,
        })
    }
}

pub(crate) fn preview(
    service: &DatabaseExportService,
    owner: &str,
    config_id: &str,
    config_revision: u64,
    valid_seconds: u64,
    now_ms: i64,
) -> Result<RecurringPreview, ServiceError> {
    if now_ms <= 0
        || valid_seconds == 0
        || valid_seconds > MAX_VALID_SECONDS
        || config_revision == 0
        || config_revision > i64::MAX as u64
    {
        return Err(se(
            "approval-window-invalid",
            "recurring approval window is invalid",
        ));
    }
    let binding = service.recurring_config_binding(owner, config_id, config_revision)?;
    let paths = service
        .recurring_paths()
        .ok_or_else(|| se("recurring-unavailable", "recurring context is unavailable"))?;
    let schedule = open_schedule_readonly(&paths.schedule_db)?;
    let plan = read_plan(&schedule, owner)?
        .ok_or_else(|| se("recurring-schedule-unavailable", "schedule plan is unavailable"))?;
    let source_engine = plan_source_engine(&plan, owner)
        .map_err(|code| se(code, "ordinary schedule plan spec is invalid"))?;
    if plan.enabled != 1 {
        return Err(se(
            "recurring-schedule-disabled",
            "ordinary schedule plan is disabled",
        ));
    }
    if plan.expires <= now_ms {
        return Err(se(
            "recurring-approval-expired",
            "ordinary schedule approval has expired",
        ));
    }
    let valid_ms = i64::try_from(valid_seconds.checked_mul(1_000).ok_or_else(|| {
        se(
            "approval-window-invalid",
            "recurring approval window is invalid",
        )
    })?)
    .map_err(|_| {
        se(
            "approval-window-invalid",
            "recurring approval window is invalid",
        )
    })?;
    let expires_at_ms = now_ms
        .checked_add(valid_ms)
        .ok_or_else(|| se("approval-window-invalid", "recurring approval window is invalid"))?;
    if expires_at_ms > plan.expires {
        return Err(se(
            "approval-window-exceeds-schedule",
            "recurring approval validity exceeds the ordinary schedule approval",
        ));
    }
    let task = read_task_revision(&paths.workspace_db, owner)?;
    let sidecar = service.recurring_open_sidecar()?;
    if active_grant_exists(&sidecar, owner, now_ms)? {
        return Err(se(
            "recurring-already-approved",
            "an active recurring approval grant already exists",
        ));
    }
    Ok(RecurringPreview {
        owner: owner.to_owned(),
        config_id: binding.config_id,
        config_revision: binding.config_revision,
        engine: binding.engine,
        host: binding.host,
        port: binding.port,
        database: binding.database,
        schema: binding.schema,
        table: binding.table,
        username_hint: binding.username_hint,
        columns: binding.columns,
        target_digest: binding.target_digest,
        mapping_digest: binding.mapping_digest,
        source_engine,
        schedule_generation: plan.generation,
        schedule_minutes: plan.minutes as u32,
        schedule_expires_at_ms: plan.expires,
        schedule_revision_digest: plan.revision_digest(),
        schedule_spec_digest: plan.spec_digest(),
        task_digest: task.digest,
        created_ms: now_ms,
        expires_at_ms,
    })
}

pub(crate) fn verify_preview_current(
    service: &DatabaseExportService,
    preview: &RecurringPreview,
    now_ms: i64,
) -> Result<(), ServiceError> {
    if now_ms <= 0 {
        return Err(se("invalid-time", "timestamp is invalid"));
    }
    if now_ms > preview.expires_at_ms {
        return Err(se("approval-expired", "recurring review has expired"));
    }
    let binding = match service.recurring_config_binding(
        &preview.owner,
        &preview.config_id,
        preview.config_revision,
    ) {
        Ok(binding) => binding,
        Err(error) => {
            let code = match error.code() {
                "config-disabled" => "recurring-config-disabled",
                "config-not-found" | "owner-mismatch" | "config-revision-stale" => {
                    "recurring-config-changed"
                }
                _ => "recurring-review-stale",
            };
            return Err(se(code, "recurring configuration changed after preview"));
        }
    };
    if binding.engine != preview.engine
        || binding.target_digest != preview.target_digest
        || binding.mapping_digest != preview.mapping_digest
        || binding.config_id != preview.config_id
        || binding.config_revision != preview.config_revision
        || binding.source_task_id != preview.owner
    {
        return Err(se(
            "recurring-review-stale",
            "recurring target binding changed after preview",
        ));
    }
    let paths = service
        .recurring_paths()
        .ok_or_else(|| se("recurring-unavailable", "recurring context is unavailable"))?;
    let schedule = open_schedule_readonly(&paths.schedule_db)
        .map_err(|_| se("recurring-review-stale", "schedule plan changed after preview"))?;
    let plan = read_plan(&schedule, &preview.owner)
        .map_err(|_| se("recurring-review-stale", "schedule plan changed after preview"))?
        .ok_or_else(|| se("recurring-review-stale", "schedule plan is unavailable"))?;
    if plan.enabled != 1 {
        return Err(se(
            "recurring-schedule-disabled",
            "ordinary schedule plan is disabled",
        ));
    }
    if plan.expires <= now_ms {
        return Err(se(
            "recurring-approval-expired",
            "ordinary schedule approval has expired",
        ));
    }
    let source_engine = plan_source_engine(&plan, &preview.owner)
        .map_err(|_| se("recurring-review-stale", "schedule plan changed after preview"))?;
    if plan.generation != preview.schedule_generation
        || plan.revision_digest() != preview.schedule_revision_digest
        || plan.spec_digest() != preview.schedule_spec_digest
        || plan.expires != preview.schedule_expires_at_ms
        || source_engine != preview.source_engine
    {
        return Err(se(
            "recurring-review-stale",
            "schedule plan changed after preview",
        ));
    }
    let task = read_task_revision(&paths.workspace_db, &preview.owner)
        .map_err(|_| se("recurring-task-changed", "saved task revision changed after preview"))?;
    if task.digest != preview.task_digest {
        return Err(se(
            "recurring-task-changed",
            "saved task revision changed after preview",
        ));
    }
    let sidecar = service.recurring_open_sidecar()?;
    if active_grant_exists(&sidecar, &preview.owner, now_ms)? {
        return Err(se(
            "recurring-already-approved",
            "an active recurring approval grant already exists",
        ));
    }
    Ok(())
}

pub(crate) fn store_grant(
    service: &DatabaseExportService,
    preview: &RecurringPreview,
    approve_now_ms: i64,
) -> Result<RecurringGrantRow, ServiceError> {
    verify_preview_current(service, preview, approve_now_ms)?;
    let mut conn = service.recurring_open_sidecar()?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| se("sidecar-write-failed", "recurring grant could not be stored"))?;
    if active_grant_exists(&tx, &preview.owner, approve_now_ms)? {
        return Err(se(
            "recurring-already-approved",
            "an active recurring approval grant already exists",
        ));
    }
    let mut grant_id = None;
    for _ in 0..4 {
        let candidate = random_hex(16)
            .map_err(|_| se("random-unavailable", "grant identifier is unavailable"))?;
        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM os_recurring_grant WHERE grant_id = ?1",
                params![&candidate],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| se("sidecar-unavailable", "recurring grant store is unavailable"))?;
        if exists.is_none() {
            grant_id = Some(candidate);
            break;
        }
    }
    let Some(grant_id) = grant_id else {
        return Err(se(
            "random-unavailable",
            "grant identifier could not be allocated",
        ));
    };
    tx.execute(
        "INSERT INTO os_recurring_grant \
         (grant_id, owner, config_id, config_revision, engine, source_engine, target_digest, \
          mapping_digest, schedule_generation, schedule_revision_digest, schedule_spec_digest, \
          task_digest, state, reason, approved_ms, expires_ms, changed_ms) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'active', '', ?13, ?14, ?13)",
        params![
            &grant_id,
            &preview.owner,
            &preview.config_id,
            preview.config_revision as i64,
            &preview.engine,
            &preview.source_engine,
            &preview.target_digest,
            &preview.mapping_digest,
            preview.schedule_generation,
            &preview.schedule_revision_digest,
            &preview.schedule_spec_digest,
            &preview.task_digest,
            approve_now_ms,
            preview.expires_at_ms
        ],
    )
    .map_err(|_| se("sidecar-write-failed", "recurring grant could not be stored"))?;
    tx.commit()
        .map_err(|_| se("sidecar-write-failed", "recurring grant could not be stored"))?;
    load_grant(&conn, &grant_id)?.ok_or_else(|| se("sidecar-invalid", "recurring grant is invalid"))
}

pub(crate) fn grant_to_json(grant: &RecurringGrantRow, now_ms: i64) -> Value {
    let effective_state = if grant.state == "active" && now_ms > grant.expires_ms {
        "expired"
    } else {
        grant.state.as_str()
    };
    json!({
        "grantId": &grant.grant_id,
        "owner": &grant.owner,
        "state": &grant.state,
        "effectiveState": effective_state,
        "requiresReapproval": effective_state != "active",
        "reason": &grant.reason,
        "configId": &grant.config_id,
        "configRevision": grant.config_revision,
        "engine": &grant.engine,
        "sourceEngine": &grant.source_engine,
        "targetDigest": &grant.target_digest,
        "mappingDigest": &grant.mapping_digest,
        "scheduleGeneration": grant.schedule_generation,
        "scheduleRevisionDigest": &grant.schedule_revision_digest,
        "scheduleSpecDigest": &grant.schedule_spec_digest,
        "taskDigest": &grant.task_digest,
        "approvedAtMs": grant.approved_ms,
        "expiresAtMs": grant.expires_ms,
        "changedMs": grant.changed_ms,
    })
}

struct OccurrenceView {
    generation: i64,
    slot: i64,
    run_id: String,
    grant_id: String,
    job_id: String,
    config_id: String,
    config_revision: u64,
    engine: String,
    plan_digest: String,
    payload_digest: String,
    batch_key: String,
    source_digest: String,
    total_rows: u64,
    created_ms: i64,
    state: String,
    outcome_code: String,
    started_ms: Option<i64>,
    finished_ms: Option<i64>,
}

impl OccurrenceView {
    fn to_json(&self) -> Value {
        json!({
            "generation": self.generation,
            "slot": self.slot,
            "runId": &self.run_id,
            "grantId": &self.grant_id,
            "jobId": &self.job_id,
            "configId": &self.config_id,
            "configRevision": self.config_revision,
            "engine": &self.engine,
            "planDigest": &self.plan_digest,
            "payloadDigest": &self.payload_digest,
            "batchKey": &self.batch_key,
            "sourceDigest": &self.source_digest,
            "totalRows": self.total_rows,
            "createdMs": self.created_ms,
            "state": &self.state,
            "outcomeCode": &self.outcome_code,
            "startedMs": self.started_ms,
            "finishedMs": self.finished_ms,
        })
    }
}

type RawOccurrence = (
    i64,
    i64,
    String,
    String,
    String,
    String,
    i64,
    String,
    String,
    String,
    String,
    String,
    i64,
    i64,
    String,
    String,
    Option<i64>,
    Option<i64>,
);

fn load_occurrence_views(
    conn: &Connection,
    owner: &str,
) -> Result<Vec<OccurrenceView>, ServiceError> {
    let mut statement = conn
        .prepare(
            "SELECT o.generation, o.slot, o.run_id, o.grant_id, o.job_id, o.config_id, \
                    o.config_revision, o.engine, o.plan_digest, o.payload_digest, o.batch_key, \
                    o.source_digest, o.total_rows, o.created_ms, j.state, j.outcome_code, \
                    j.started_ms, j.finished_ms \
             FROM os_recurring_occurrence o JOIN os_export_job j ON j.job_id = o.job_id \
             WHERE o.owner = ?1 \
             ORDER BY o.created_ms DESC, o.slot DESC, o.run_id DESC LIMIT ?2",
        )
        .map_err(|_| se("sidecar-unavailable", "recurring occurrence store is unavailable"))?;
    let rows = statement
        .query_map(params![owner, MAX_STATUS_OCCURRENCES], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, String>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, String>(10)?,
                row.get::<_, String>(11)?,
                row.get::<_, i64>(12)?,
                row.get::<_, i64>(13)?,
                row.get::<_, String>(14)?,
                row.get::<_, String>(15)?,
                row.get::<_, Option<i64>>(16)?,
                row.get::<_, Option<i64>>(17)?,
            ))
        })
        .map_err(|_| se("sidecar-unavailable", "recurring occurrence store is unavailable"))?;
    let mut views = Vec::new();
    for row in rows {
        let raw: RawOccurrence =
            row.map_err(|_| se("sidecar-unavailable", "recurring occurrence store is unavailable"))?;
        let (
            generation,
            slot,
            run_id,
            grant_id,
            job_id,
            config_id,
            config_revision,
            engine,
            plan_digest,
            payload_digest,
            batch_key,
            source_digest,
            total_rows,
            created_ms,
            state,
            outcome_code,
            started_ms,
            finished_ms,
        ) = raw;
        if !valid_source_id(&run_id)
            || !valid_opaque_id(&grant_id)
            || !valid_opaque_id(&job_id)
            || !valid_opaque_id(&config_id)
            || generation <= 0
            || slot <= 0
            || config_revision <= 0
            || total_rows <= 0
            || created_ms <= 0
            || !matches!(engine.as_str(), "mysql" | "postgresql")
            || !valid_digest(&plan_digest)
            || !valid_digest(&payload_digest)
            || !valid_digest(&batch_key)
            || !valid_digest(&source_digest)
            || !matches!(
                state.as_str(),
                "queued" | "running" | "saved" | "already" | "conflict" | "failed" | "stopped"
                    | "unknown" | "missed"
            )
            || outcome_code.len() > MAX_REASON_BYTES
        {
            return Err(se("sidecar-invalid", "recurring occurrence row is invalid"));
        }
        views.push(OccurrenceView {
            generation,
            slot,
            run_id,
            grant_id,
            job_id,
            config_id,
            config_revision: config_revision as u64,
            engine,
            plan_digest,
            payload_digest,
            batch_key,
            source_digest,
            total_rows: total_rows as u64,
            created_ms,
            state,
            outcome_code,
            started_ms,
            finished_ms,
        });
    }
    Ok(views)
}

pub(crate) fn status(
    service: &DatabaseExportService,
    owner: &str,
    now_ms: i64,
) -> Result<Value, ServiceError> {
    if !valid_source_id(owner) || now_ms <= 0 {
        return Err(se("owner-invalid", "recurring status request is invalid"));
    }
    let conn = service.recurring_open_sidecar()?;
    let grants = load_grants_for_owner(&conn, owner)?;
    let occurrences = load_occurrence_views(&conn, owner)?;
    Ok(json!({
        "op": "recurring-status",
        "owner": owner,
        "nowMs": now_ms,
        "grants": grants.iter().map(|grant| grant_to_json(grant, now_ms)).collect::<Vec<_>>(),
        "occurrences": occurrences.iter().map(OccurrenceView::to_json).collect::<Vec<_>>(),
        "writeApproved": false,
    }))
}

pub(crate) fn disable_grant(
    service: &DatabaseExportService,
    owner: &str,
    grant_id: &str,
    now_ms: i64,
) -> Result<Value, ServiceError> {
    if !valid_source_id(owner) || !valid_opaque_id(grant_id) || now_ms <= 0 {
        return Err(se(
            "recurring-grant-not-found",
            "recurring grant was not found",
        ));
    }
    let mut conn = service.recurring_open_sidecar()?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| se("sidecar-write-failed", "recurring grant could not be disabled"))?;
    let Some(grant) = load_grant(&tx, grant_id)? else {
        return Err(se(
            "recurring-grant-not-found",
            "recurring grant was not found",
        ));
    };
    if grant.owner != owner {
        return Err(se(
            "recurring-grant-not-found",
            "recurring grant was not found",
        ));
    }
    let mut changed = false;
    let mut missed_queued = 0usize;
    if grant.state == "active" {
        changed = tx
            .execute(
                "UPDATE os_recurring_grant SET state = 'disabled', reason = 'user-disabled', changed_ms = ?1 \
                 WHERE grant_id = ?2 AND owner = ?3 AND state = 'active'",
                params![now_ms, grant_id, owner],
            )
            .map_err(|_| se("sidecar-write-failed", "recurring grant could not be disabled"))?
            == 1;
        missed_queued = tx
            .execute(
                "UPDATE os_export_job SET state = 'missed', finished_ms = ?1, outcome_code = 'grant-disabled' \
                 WHERE state = 'queued' AND job_id IN \
                   (SELECT job_id FROM os_recurring_occurrence WHERE grant_id = ?2 AND owner = ?3)",
                params![now_ms, grant_id, owner],
            )
            .map_err(|_| se("sidecar-write-failed", "recurring grant could not be disabled"))?;
    }
    let running = {
        let mut statement = tx
            .prepare(
                "SELECT o.job_id, o.run_id, o.slot, j.started_ms \
                 FROM os_recurring_occurrence o JOIN os_export_job j ON j.job_id = o.job_id \
                 WHERE o.grant_id = ?1 AND o.owner = ?2 AND j.state = 'running' \
                 ORDER BY j.started_ms, o.slot",
            )
            .map_err(|_| se("sidecar-unavailable", "recurring occurrence store is unavailable"))?;
        let rows = statement
            .query_map(params![grant_id, owner], |row| {
                Ok(json!({
                    "jobId": row.get::<_, String>(0)?,
                    "runId": row.get::<_, String>(1)?,
                    "slot": row.get::<_, i64>(2)?,
                    "startedMs": row.get::<_, Option<i64>>(3)?,
                }))
            })
            .map_err(|_| se("sidecar-unavailable", "recurring occurrence store is unavailable"))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|_| se("sidecar-unavailable", "recurring occurrence store is unavailable"))?
    };
    tx.commit()
        .map_err(|_| se("sidecar-write-failed", "recurring grant could not be disabled"))?;
    let updated = load_grant(&conn, grant_id)?
        .ok_or_else(|| se("sidecar-invalid", "recurring grant is invalid"))?;
    Ok(json!({
        "op": "recurring-disable",
        "owner": owner,
        "grantId": grant_id,
        "disabled": updated.state == "disabled",
        "changed": changed,
        "missedQueuedCount": missed_queued,
        "futureOnly": true,
        "committedWritesUnaffected": true,
        "running": running,
        "grant": grant_to_json(&updated, now_ms),
    }))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RecurringGate {
    Valid,
    Rejected { code: &'static str },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RunCheck {
    Ok,
    EngineChanged,
    NotCompleted,
    WrongOwner,
    Unavailable,
}

fn check_run(store: &Path, owner: &str, run_id: &str, source_engine: &str) -> RunCheck {
    if !valid_source_id(run_id) {
        return RunCheck::Unavailable;
    }
    let Ok(conn) = open_store_readonly(store) else {
        return RunCheck::Unavailable;
    };
    let raw = conn
        .query_row(
            "SELECT state, actual, source_task_id FROM os_ordinary_job WHERE id = ?1",
            params![run_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional();
    let Ok(Some((state, actual, source_task_id))) = raw else {
        return RunCheck::Unavailable;
    };
    if source_task_id != owner {
        return RunCheck::WrongOwner;
    }
    if state != "completed" {
        return RunCheck::NotCompleted;
    }
    if actual != source_engine {
        return RunCheck::EngineChanged;
    }
    RunCheck::Ok
}

pub(crate) fn check_grant_live(
    service: &DatabaseExportService,
    grant: &RecurringGrantRow,
    now_ms: i64,
) -> Result<Option<&'static str>, ServiceError> {
    if now_ms > grant.expires_ms {
        return Ok(Some("approval-expired"));
    }
    match service.recurring_config_binding(&grant.owner, &grant.config_id, grant.config_revision) {
        Err(error) => {
            let reason = match error.code() {
                "config-disabled" => "config-disabled",
                "config-not-found" | "owner-mismatch" | "config-revision-stale" => "config-changed",
                "target-ssl-ca-changed" => "target-changed",
                _ => "config-changed",
            };
            return Ok(Some(reason));
        }
        Ok(binding) => {
            if binding.engine != grant.engine
                || binding.target_digest != grant.target_digest
                || binding.mapping_digest != grant.mapping_digest
            {
                return Ok(Some("target-changed"));
            }
            if binding.config_id != grant.config_id
                || binding.config_revision != grant.config_revision
                || binding.source_task_id != grant.owner
            {
                return Ok(Some("config-changed"));
            }
        }
    }
    let Some(paths) = service.recurring_paths() else {
        return Ok(Some("schedule-unavailable"));
    };
    let conn = match open_schedule_readonly(&paths.schedule_db) {
        Ok(conn) => conn,
        Err(_) => return Ok(Some("schedule-unavailable")),
    };
    let plan = match read_plan(&conn, &grant.owner) {
        Ok(Some(plan)) => plan,
        Ok(None) => return Ok(Some("schedule-unavailable")),
        Err(_) => return Ok(Some("schedule-changed")),
    };
    if plan.enabled != 1 {
        return Ok(Some("schedule-disabled"));
    }
    if plan.generation != grant.schedule_generation {
        return Ok(Some("schedule-generation-changed"));
    }
    if plan.revision_digest() != grant.schedule_revision_digest {
        return Ok(Some("schedule-revision-changed"));
    }
    if plan.spec_digest() != grant.schedule_spec_digest {
        return Ok(Some("schedule-spec-changed"));
    }
    if plan.expires <= now_ms {
        return Ok(Some("approval-expired"));
    }
    match plan_source_engine(&plan, &grant.owner) {
        Ok(engine) if engine == grant.source_engine => {}
        Ok(_) => return Ok(Some("source-engine-changed")),
        Err(_) => return Ok(Some("schedule-changed")),
    }
    match read_task_revision(&paths.workspace_db, &grant.owner) {
        Ok(task) if task.digest == grant.task_digest => {}
        _ => return Ok(Some("task-changed")),
    }
    Ok(None)
}

pub(crate) fn stop_grant_and_miss_queued(
    service: &DatabaseExportService,
    grant_id: &str,
    owner: &str,
    now_ms: i64,
    reason: &'static str,
    miss_code: &'static str,
) -> Result<(), ServiceError> {
    let mut conn = service.recurring_open_sidecar()?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| se("sidecar-write-failed", "recurring grant could not be stopped"))?;
    tx.execute(
        "UPDATE os_recurring_grant SET state = 'stopped', reason = ?1, changed_ms = ?2 \
         WHERE grant_id = ?3 AND owner = ?4 AND state = 'active'",
        params![reason, now_ms, grant_id, owner],
    )
    .map_err(|_| se("sidecar-write-failed", "recurring grant could not be stopped"))?;
    tx.execute(
        "UPDATE os_export_job SET state = 'missed', finished_ms = ?1, outcome_code = ?2 \
         WHERE state = 'queued' AND job_id IN \
           (SELECT job_id FROM os_recurring_occurrence WHERE grant_id = ?3 AND owner = ?4)",
        params![now_ms, miss_code, grant_id, owner],
    )
    .map_err(|_| se("sidecar-write-failed", "recurring grant could not be stopped"))?;
    tx.commit()
        .map_err(|_| se("sidecar-write-failed", "recurring grant could not be stopped"))?;
    Ok(())
}

pub(crate) fn gate_occurrence(
    service: &DatabaseExportService,
    occurrence: &RecurringOccurrenceRow,
    now_ms: i64,
    allow_disabled_running: bool,
) -> Result<RecurringGate, ServiceError> {
    let conn = service.recurring_open_sidecar()?;
    let Some(grant) = load_grant(&conn, &occurrence.grant_id)? else {
        return Ok(RecurringGate::Rejected {
            code: "recurring-grant-inactive",
        });
    };
    if grant.owner != occurrence.owner
        || grant.config_id != occurrence.config_id
        || grant.config_revision != occurrence.config_revision
        || grant.engine != occurrence.engine.as_str()
    {
        return Ok(RecurringGate::Rejected {
            code: "recurring-binding-invalid",
        });
    }
    match grant.state.as_str() {
        "active" => {}
        "disabled" if allow_disabled_running => {}
        "disabled" => {
            return Ok(RecurringGate::Rejected {
                code: "recurring-grant-disabled",
            });
        }
        "stopped" => {
            return Ok(RecurringGate::Rejected {
                code: "recurring-grant-stopped",
            });
        }
        _ => {
            return Ok(RecurringGate::Rejected {
                code: "recurring-grant-inactive",
            });
        }
    }
    if now_ms > grant.expires_ms {
        stop_grant_and_miss_queued(
            service,
            &grant.grant_id,
            &grant.owner,
            now_ms,
            "approval-expired",
            "approval-expired",
        )?;
        return Ok(RecurringGate::Rejected {
            code: "approval-expired",
        });
    }
    if let Some(reason) = check_grant_live(service, &grant, now_ms)? {
        stop_grant_and_miss_queued(
            service,
            &grant.grant_id,
            &grant.owner,
            now_ms,
            reason,
            reason,
        )?;
        return Ok(RecurringGate::Rejected { code: reason });
    }
    match check_run(
        service.recurring_store_dir(),
        &grant.owner,
        &occurrence.run_id,
        &grant.source_engine,
    ) {
        RunCheck::Ok => Ok(RecurringGate::Valid),
        RunCheck::EngineChanged => {
            stop_grant_and_miss_queued(
                service,
                &grant.grant_id,
                &grant.owner,
                now_ms,
                "source-engine-changed",
                "source-engine-changed",
            )?;
            Ok(RecurringGate::Rejected {
                code: "source-engine-changed",
            })
        }
        RunCheck::NotCompleted => Ok(RecurringGate::Rejected {
            code: "source-not-completed",
        }),
        RunCheck::WrongOwner => Ok(RecurringGate::Rejected {
            code: "owner-mismatch",
        }),
        RunCheck::Unavailable => Ok(RecurringGate::Rejected {
            code: "source-unavailable",
        }),
    }
}

#[derive(Debug, Clone)]
struct StoppedEntry {
    owner: String,
    grant_id: String,
    reason: &'static str,
}

#[derive(Debug, Default)]
pub(crate) struct RecurringTickReport {
    active_before: usize,
    active_after: usize,
    stopped: Vec<StoppedEntry>,
    enqueued: Option<Value>,
    rejected_count: u64,
    rejected: BTreeMap<&'static str, u64>,
}

impl RecurringTickReport {
    pub(crate) fn to_json(&self) -> Value {
        json!({
            "activeBefore": self.active_before,
            "activeAfter": self.active_after,
            "stopped": self.stopped.iter().map(|entry| json!({
                "owner": &entry.owner,
                "grantId": &entry.grant_id,
                "reason": entry.reason,
            })).collect::<Vec<_>>(),
            "enqueued": self.enqueued,
            "rejectedCount": self.rejected_count,
            "rejected": self.rejected.iter().map(|(code, count)| json!({
                "code": code,
                "count": count,
            })).collect::<Vec<_>>(),
        })
    }
}

fn reject(report: &mut RecurringTickReport, code: &'static str) {
    report.rejected_count += 1;
    *report.rejected.entry(code).or_insert(0) += 1;
}

struct EligibleEvent {
    slot: i64,
    run_id: String,
}

fn load_eligible_events(
    conn: &Connection,
    grant: &RecurringGrantRow,
    epoch_start_ms: i64,
    now_ms: i64,
) -> Result<Vec<EligibleEvent>, ServiceError> {
    let mut statement = conn
        .prepare(
            "SELECT slot, run_id FROM os_schedule_event \
             WHERE owner = ?1 AND generation = ?2 AND state = 'completed' AND run_id <> '' \
               AND slot > ?3 AND updated > ?3 \
               AND slot > ?4 AND updated > ?4 \
               AND slot <= ?5 AND updated <= ?5 \
               AND slot <= ?6 AND updated <= ?6 \
             ORDER BY slot ASC, updated ASC, run_id ASC LIMIT ?7",
        )
        .map_err(|_| se("recurring-schedule-invalid", "schedule event query failed"))?;
    let rows = statement
        .query_map(
            params![
                &grant.owner,
                grant.schedule_generation,
                grant.approved_ms,
                epoch_start_ms,
                now_ms,
                grant.expires_ms,
                MAX_EVENT_SCAN
            ],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .map_err(|_| se("recurring-schedule-invalid", "schedule event query failed"))?;
    let mut events = Vec::new();
    for row in rows {
        let (slot, run_id) =
            row.map_err(|_| se("recurring-schedule-invalid", "schedule event row is invalid"))?;
        if slot <= 0 || !valid_source_id(&run_id) {
            continue;
        }
        events.push(EligibleEvent { slot, run_id });
    }
    Ok(events)
}

fn fresh_job_id(
    service: &DatabaseExportService,
    conn: &Connection,
) -> Result<String, ServiceError> {
    for _ in 0..8 {
        let candidate = random_hex(16)
            .map_err(|_| se("random-unavailable", "job identifier is unavailable"))?;
        let occurrence: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM os_recurring_occurrence WHERE job_id = ?1",
                params![&candidate],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| se("sidecar-unavailable", "recurring occurrence store is unavailable"))?;
        let job: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM os_export_job WHERE job_id = ?1",
                params![&candidate],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| se("sidecar-unavailable", "job store is unavailable"))?;
        if occurrence.is_none() && job.is_none() {
            let _ = service;
            return Ok(candidate);
        }
    }
    Err(se(
        "random-unavailable",
        "job identifier could not be allocated",
    ))
}

fn finish_active_after(report: &mut RecurringTickReport, valid: &[RecurringGrantRow]) {
    let stopped: HashSet<&str> = report
        .stopped
        .iter()
        .map(|entry| entry.grant_id.as_str())
        .collect();
    report.active_after = valid
        .iter()
        .filter(|grant| !stopped.contains(grant.grant_id.as_str()))
        .count();
}

pub(crate) fn reconcile_tick(
    service: &DatabaseExportService,
    now_ms: i64,
    epoch_start_ms: i64,
) -> Result<RecurringTickReport, ServiceError> {
    if now_ms <= 0 || epoch_start_ms <= 0 {
        return Err(se("invalid-time", "recurring tick time is invalid"));
    }
    let mut report = RecurringTickReport::default();
    let Some(paths) = service.recurring_paths() else {
        return Ok(report);
    };
    let sidecar = service.recurring_open_sidecar()?;
    let grants = load_active_grants(&sidecar)?;
    report.active_before = grants.len();
    if grants.is_empty() {
        return Ok(report);
    }
    let schedule = match open_schedule_readonly(&paths.schedule_db) {
        Ok(conn) => conn,
        Err(_) => {
            for grant in &grants {
                stop_grant_and_miss_queued(
                    service,
                    &grant.grant_id,
                    &grant.owner,
                    now_ms,
                    "schedule-unavailable",
                    "schedule-unavailable",
                )?;
                report.stopped.push(StoppedEntry {
                    owner: grant.owner.clone(),
                    grant_id: grant.grant_id.clone(),
                    reason: "schedule-unavailable",
                });
            }
            report.active_after = 0;
            return Ok(report);
        }
    };
    let mut valid = Vec::new();
    for grant in grants {
        match check_grant_live(service, &grant, now_ms)? {
            Some(reason) => {
                stop_grant_and_miss_queued(
                    service,
                    &grant.grant_id,
                    &grant.owner,
                    now_ms,
                    reason,
                    reason,
                )?;
                report.stopped.push(StoppedEntry {
                    owner: grant.owner.clone(),
                    grant_id: grant.grant_id.clone(),
                    reason,
                });
            }
            None => valid.push(grant),
        }
    }
    for grant in &valid {
        let events = match load_eligible_events(&schedule, grant, epoch_start_ms, now_ms) {
            Ok(events) => events,
            Err(_) => {
                stop_grant_and_miss_queued(
                    service,
                    &grant.grant_id,
                    &grant.owner,
                    now_ms,
                    "schedule-changed",
                    "schedule-changed",
                )?;
                report.stopped.push(StoppedEntry {
                    owner: grant.owner.clone(),
                    grant_id: grant.grant_id.clone(),
                    reason: "schedule-changed",
                });
                continue;
            }
        };
        let mut stop_reason: Option<&'static str> = None;
        for event in events {
            let recorded: Option<i64> = sidecar
                .query_row(
                    "SELECT 1 FROM os_recurring_occurrence \
                     WHERE owner = ?1 AND generation = ?2 AND slot = ?3 AND run_id = ?4 LIMIT 1",
                    params![
                        &grant.owner,
                        grant.schedule_generation,
                        event.slot,
                        &event.run_id
                    ],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|_| se("sidecar-unavailable", "recurring occurrence store is unavailable"))?;
            if recorded.is_some() {
                continue;
            }
            match check_run(
                service.recurring_store_dir(),
                &grant.owner,
                &event.run_id,
                &grant.source_engine,
            ) {
                RunCheck::Ok => {}
                RunCheck::EngineChanged => {
                    stop_reason = Some("source-engine-changed");
                    break;
                }
                RunCheck::NotCompleted => {
                    reject(&mut report, "source-not-completed");
                    continue;
                }
                RunCheck::WrongOwner => {
                    reject(&mut report, "owner-mismatch");
                    continue;
                }
                RunCheck::Unavailable => {
                    reject(&mut report, "source-unavailable");
                    continue;
                }
            }
            let prepared = match service.recurring_prepare_occurrence(
                &grant.owner,
                &grant.config_id,
                grant.config_revision,
                &event.run_id,
            ) {
                Ok(prepared) => prepared,
                Err(error) => {
                    let code = error.code();
                    if matches!(
                        code,
                        "config-disabled"
                            | "config-revision-stale"
                            | "owner-mismatch"
                            | "config-not-found"
                    ) {
                        stop_reason = Some(if code == "config-disabled" {
                            "config-disabled"
                        } else {
                            "config-changed"
                        });
                        break;
                    }
                    reject(&mut report, code);
                    continue;
                }
            };
            if prepared.engine.as_str() != grant.engine
                || prepared.target_digest != grant.target_digest
                || prepared.mapping_digest != grant.mapping_digest
            {
                stop_reason = Some("target-changed");
                break;
            }
            let job_id = fresh_job_id(service, &sidecar)?;
            let draft = RecurringOccurrenceDraft {
                owner: grant.owner.clone(),
                generation: grant.schedule_generation,
                slot: event.slot,
                run_id: event.run_id.clone(),
                grant_id: grant.grant_id.clone(),
                job_id: job_id.clone(),
                config_id: grant.config_id.clone(),
                config_revision: grant.config_revision,
                engine: prepared.engine,
                plan_digest: prepared.plan_digest.clone(),
                payload_digest: prepared.payload_digest.clone(),
                batch_key: prepared.batch_key.clone(),
                source_digest: prepared.source_digest.clone(),
                total_rows: prepared.total_rows,
                due_at_ms: now_ms,
                approval_expires_at_ms: grant.expires_ms,
                created_ms: now_ms,
            };
            match service.recurring_enqueue(draft)? {
                RecurringEnqueueOutcome::Inserted => {
                    report.enqueued = Some(json!({
                        "grantId": &grant.grant_id,
                        "owner": &grant.owner,
                        "generation": grant.schedule_generation,
                        "slot": event.slot,
                        "runId": &event.run_id,
                        "jobId": &job_id,
                        "planDigest": &prepared.plan_digest,
                        "payloadDigest": &prepared.payload_digest,
                        "batchKey": &prepared.batch_key,
                        "sourceDigest": &prepared.source_digest,
                        "totalRows": prepared.total_rows,
                    }));
                    finish_active_after(&mut report, &valid);
                    return Ok(report);
                }
                RecurringEnqueueOutcome::AlreadyRecorded => continue,
            }
        }
        if let Some(reason) = stop_reason {
            stop_grant_and_miss_queued(
                service,
                &grant.grant_id,
                &grant.owner,
                now_ms,
                reason,
                reason,
            )?;
            report.stopped.push(StoppedEntry {
                owner: grant.owner.clone(),
                grant_id: grant.grant_id.clone(),
                reason,
            });
        }
    }
    finish_active_after(&mut report, &valid);
    Ok(report)
}