//! Read-only ordinary snapshot preparation and short-lived one-shot export cache.
//!
//! This module is intentionally independent of Tauri/window discovery: callers pass an
//! absolute private ordinary-store path and a closed request value. Preparation reads a
//! bound, fixed-prefix snapshot in one read-only SQLite transaction and either returns a
//! fixed legacy receipt (short batches / known non-plain task shapes) or keeps a bounded,
//! non-serializable matrix behind a single exclusive ready slot. Nothing is written
//! until a successful exact `consume` produces an opaque consumed payload that can be
//! passed to the existing M1 CSV/JSON writer through a no-clobber entry point.

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    fs,
    path::{Component, Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const SNAPSHOT_EXPORT_SCOPE: &str = "ordinary_snapshot_file_export";
pub const SNAPSHOT_EXPORT_VERSION: u64 = 1;
pub const SNAPSHOT_EXPORT_MIN_ROWS: usize = 1200;
pub const SNAPSHOT_EXPORT_MAX_ROWS: usize = 7500;
pub const SNAPSHOT_EXPORT_MAX_COLUMNS: usize = 12;
pub const SNAPSHOT_EXPORT_MAX_COLUMN_BYTES: usize = 256;
pub const SNAPSHOT_EXPORT_MAX_TASK_NAME_BYTES: usize = 256;
pub const SNAPSHOT_EXPORT_MAX_SPEC_BYTES: usize = 65_536;
pub const SNAPSHOT_EXPORT_MAX_DATA_BYTES: usize = 8 * 1024 * 1024;
pub const SNAPSHOT_EXPORT_MAX_CELL_BYTES: usize = 65_536;
pub const SNAPSHOT_EXPORT_MAX_TTL: Duration = Duration::from_secs(60);
pub const SNAPSHOT_EXPORT_DEFAULT_TTL: Duration = Duration::from_secs(60);

pub const LEGACY_REASON_BELOW_THRESHOLD: &str = "below-threshold";
pub const LEGACY_REASON_UNSUPPORTED_FORMAT: &str = "unsupported-format";
pub const LEGACY_REASON_APPEND_PAGINATION: &str = "append-pagination";
pub const LEGACY_REASON_HISTORICAL_METADATA_UNAVAILABLE: &str =
    "historical-metadata-unavailable";

pub const ERR_INVALID_REQUEST: &str = "invalid-snapshot-request";
pub const ERR_INVALID_TTL: &str = "invalid-snapshot-ttl";
pub const ERR_NO_SUCH_TASK: &str = "no-such-task";
pub const ERR_STORE_UNAVAILABLE: &str = "ordinary-private-store-unavailable";
pub const ERR_NOT_ORDINARY_DB: &str = "not-an-ordinary-task-database";
pub const ERR_SCHEMA_UNSUPPORTED: &str = "unsupported-schema";
pub const ERR_READ_UNAVAILABLE: &str = "read-unavailable";
pub const ERR_STATE_UNSUPPORTED: &str = "task-state-unsupported";
pub const ERR_SPEC_LIMIT: &str = "snapshot-spec-limit";
pub const ERR_INVALID_SPEC: &str = "invalid-spec";
pub const ERR_COLUMNS_MISMATCH: &str = "snapshot-columns-mismatch";
pub const ERR_RANGE_INVALID: &str = "snapshot-range-invalid";
pub const ERR_INVALID_ROW: &str = "invalid-row";
pub const ERR_INVALID_ROW_SHAPE: &str = "invalid-row-shape";
pub const ERR_DATA_LIMIT: &str = "task-data-limit";
pub const ERR_UNSAFE_SHEET_TEXT: &str = "unsafe-sheet-text";
pub const ERR_BUSY: &str = "snapshot-export-busy";
pub const ERR_CANCELLED: &str = "snapshot-export-cancelled";
pub const ERR_NOT_FOUND: &str = "snapshot-export-not-found";
pub const ERR_INVALID_TOKEN: &str = "snapshot-export-invalid-token";
pub const ERR_MISMATCH: &str = "snapshot-export-mismatch";
pub const ERR_EXPIRED: &str = "snapshot-export-expired";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotExportFormat {
    Csv,
    Json,
}

impl SnapshotExportFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Csv => "csv",
            Self::Json => "json",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "csv" => Some(Self::Csv),
            "json" => Some(Self::Json),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotExportWindow {
    Main,
    Reopened,
}

impl SnapshotExportWindow {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Main => "main",
            Self::Reopened => "reopened",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "main" => Some(Self::Main),
            "reopened" => Some(Self::Reopened),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotExportRequest {
    window: SnapshotExportWindow,
    run_id: String,
    owner: String,
    through: usize,
    columns: Vec<String>,
    format: SnapshotExportFormat,
}

fn valid_run_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn valid_owner(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 96
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'_' | b'-'))
}

impl SnapshotExportRequest {
    pub fn parse(raw: &Value) -> Result<Self, String> {
        let obj = raw.as_object().ok_or_else(|| ERR_INVALID_REQUEST.to_string())?;
        if obj.len() != 6 {
            return Err(ERR_INVALID_REQUEST.into());
        }
        const KEYS: [&str; 6] = ["runId", "owner", "through", "columns", "format", "window"];
        if !KEYS.iter().all(|key| obj.contains_key(*key)) {
            return Err(ERR_INVALID_REQUEST.into());
        }
        let run_id = obj
            .get("runId")
            .and_then(Value::as_str)
            .filter(|s| valid_run_id(s))
            .ok_or_else(|| ERR_INVALID_REQUEST.to_string())?
            .to_owned();
        let owner = obj
            .get("owner")
            .and_then(Value::as_str)
            .filter(|s| valid_owner(s))
            .ok_or_else(|| ERR_INVALID_REQUEST.to_string())?
            .to_owned();
        let through = obj
            .get("through")
            .and_then(Value::as_u64)
            .filter(|&n| (1..=SNAPSHOT_EXPORT_MAX_ROWS as u64).contains(&n))
            .ok_or_else(|| ERR_INVALID_REQUEST.to_string())? as usize;
        let columns_value = obj
            .get("columns")
            .and_then(Value::as_array)
            .filter(|a| (1..=SNAPSHOT_EXPORT_MAX_COLUMNS).contains(&a.len()))
            .ok_or_else(|| ERR_INVALID_REQUEST.to_string())?;
        let mut columns = Vec::with_capacity(columns_value.len());
        let mut seen = HashSet::with_capacity(columns_value.len());
        for item in columns_value {
            let col = item
                .as_str()
                .filter(|s| {
                    !s.trim().is_empty()
                        && s.len() <= SNAPSHOT_EXPORT_MAX_COLUMN_BYTES
                        && !s.chars().any(char::is_control)
                })
                .ok_or_else(|| ERR_INVALID_REQUEST.to_string())?;
            if !seen.insert(col.to_owned()) {
                return Err(ERR_INVALID_REQUEST.into());
            }
            columns.push(col.to_owned());
        }
        let format = obj
            .get("format")
            .and_then(Value::as_str)
            .and_then(SnapshotExportFormat::parse)
            .ok_or_else(|| ERR_INVALID_REQUEST.to_string())?;
        let window = obj
            .get("window")
            .and_then(Value::as_str)
            .and_then(SnapshotExportWindow::parse)
            .ok_or_else(|| ERR_INVALID_REQUEST.to_string())?;
        Ok(Self {
            window,
            run_id,
            owner,
            through,
            columns,
            format,
        })
    }

    pub fn window(&self) -> SnapshotExportWindow {
        self.window
    }

    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    pub fn owner(&self) -> &str {
        &self.owner
    }

    pub fn through(&self) -> usize {
        self.through
    }

    pub fn columns(&self) -> &[String] {
        &self.columns
    }

    pub fn format(&self) -> SnapshotExportFormat {
        self.format
    }
}

/// True iff the cell would be rejected by the existing frontend CSV guard:
/// `v = cell.trimStart(); /^[=+@-]/.test(v) && !/^[-+]?\d+(?:\.\d+)?$/.test(v)`.
///
/// The trim set is the ECMAScript WhiteSpace + LineTerminator set; digits and
/// numeric syntax are ASCII-only and trailing line terminators are not stripped.
pub fn is_unsafe_csv_sheet_text(cell: &str) -> bool {
    let trimmed = cell.trim_start_matches(|c| {
        matches!(
            c,
            '\u{0009}'..='\u{000D}'
                | ' '
                | '\u{00A0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
        )
    });
    let bytes = trimmed.as_bytes();
    if !matches!(bytes.first(), Some(b'=' | b'+' | b'@' | b'-')) {
        return false;
    }
    let rest = if matches!(bytes.first(), Some(b'-' | b'+')) {
        &bytes[1..]
    } else {
        bytes
    };
    let mut parts = rest.split(|b| *b == b'.');
    let integer = parts.next().unwrap_or_default();
    let valid = !integer.is_empty()
        && integer.iter().all(u8::is_ascii_digit)
        && parts
            .next()
            .is_none_or(|frac| !frac.is_empty() && frac.iter().all(u8::is_ascii_digit))
        && parts.next().is_none();
    !valid
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotPreparation {
    kind: &'static str,
    run_id: String,
    owner: String,
    through: usize,
    columns: Vec<String>,
    format: SnapshotExportFormat,
    token: Option<String>,
    reason: Option<&'static str>,
    task_name: Option<String>,
}

impl SnapshotPreparation {
    fn ready(request: &SnapshotExportRequest, token: String, task_name: String) -> Self {
        Self {
            kind: "ready",
            run_id: request.run_id.clone(),
            owner: request.owner.clone(),
            through: request.through,
            columns: request.columns.clone(),
            format: request.format,
            token: Some(token),
            reason: None,
            task_name: Some(task_name),
        }
    }

    fn legacy(request: &SnapshotExportRequest, reason: &'static str) -> Self {
        Self {
            kind: "legacy",
            run_id: request.run_id.clone(),
            owner: request.owner.clone(),
            through: request.through,
            columns: request.columns.clone(),
            format: request.format,
            token: None,
            reason: Some(reason),
            task_name: None,
        }
    }

    pub fn kind(&self) -> &'static str {
        self.kind
    }

    /// Internal default task name for a ready receipt's native FileDialog; never part
    /// of the serialized receipt. Legacy receipts do not carry a synthetic default.
    pub fn task_name(&self) -> Option<&str> {
        self.task_name.as_deref()
    }

    pub fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }

    pub fn reason(&self) -> Option<&str> {
        self.reason
    }

    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    pub fn owner(&self) -> &str {
        &self.owner
    }

    pub fn through(&self) -> usize {
        self.through
    }

    pub fn columns(&self) -> &[String] {
        &self.columns
    }

    pub fn format(&self) -> SnapshotExportFormat {
        self.format
    }

    /// Closed JSON receipt. It never contains rows, spec, paths, reasons or data.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("scope".into(), json!(SNAPSHOT_EXPORT_SCOPE));
        out.insert("version".into(), json!(SNAPSHOT_EXPORT_VERSION));
        out.insert("kind".into(), json!(self.kind));
        out.insert("runId".into(), json!(self.run_id));
        out.insert("owner".into(), json!(self.owner));
        out.insert("through".into(), json!(self.through));
        out.insert("columns".into(), json!(self.columns));
        out.insert("format".into(), json!(self.format.as_str()));
        if let Some(token) = &self.token {
            out.insert("token".into(), json!(token));
        }
        if let Some(reason) = self.reason {
            out.insert("reason".into(), json!(reason));
        }
        Value::Object(out)
    }
}

struct PreparedPayload {
    columns: Vec<String>,
    rows: Vec<Vec<String>>,
}

/// Opaque, non-Serialize payload produced only by an exact one-shot `consume`.
pub struct ConsumedSnapshotExport {
    request: SnapshotExportRequest,
    payload: PreparedPayload,
    task_name: String,
}

impl std::fmt::Debug for ConsumedSnapshotExport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConsumedSnapshotExport")
            .field("run_id", &self.request.run_id)
            .field("owner", &self.request.owner)
            .field("through", &self.request.through)
            .field("format", &self.request.format)
            .finish_non_exhaustive()
    }
}

impl ConsumedSnapshotExport {
    pub fn request(&self) -> &SnapshotExportRequest {
        &self.request
    }

    pub fn row_count(&self) -> usize {
        self.payload.rows.len()
    }

    pub fn columns(&self) -> &[String] {
        &self.payload.columns
    }

    /// Internal default task name for the later native FileDialog; never source fields.
    pub fn task_name(&self) -> &str {
        &self.task_name
    }
}

/// Write a consumed snapshot through the existing M1 CSV/JSON encoder with an
/// atomic no-clobber publish. The selected parent directory must already exist.
pub fn write_consumed_snapshot(
    consumed: ConsumedSnapshotExport,
    target_path: &Path,
) -> Result<Value, String> {
    let ConsumedSnapshotExport {
        request, payload, ..
    } = consumed;
    if payload.columns != request.columns || payload.rows.len() != request.through {
        return Err(ERR_INVALID_REQUEST.into());
    }
    let payload_value = json!({
        "columns": payload.columns,
        "rows": payload.rows,
    });
    crate::m1_export::export_m1_csv_json_noclobber(
        request.format.as_str(),
        target_path,
        &payload_value,
        request.format == SnapshotExportFormat::Csv,
        false,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RequestBinding {
    window: SnapshotExportWindow,
    run_id: String,
    owner: String,
    through: usize,
    columns: Vec<String>,
    format: SnapshotExportFormat,
}

impl RequestBinding {
    fn from_request(request: &SnapshotExportRequest) -> Self {
        Self {
            window: request.window,
            run_id: request.run_id.clone(),
            owner: request.owner.clone(),
            through: request.through,
            columns: request.columns.clone(),
            format: request.format,
        }
    }

    fn matches(
        &self,
        window: &str,
        run_id: &str,
        owner: &str,
        through: usize,
        columns: &[String],
        format: SnapshotExportFormat,
    ) -> bool {
        self.window.as_str() == window
            && self.run_id == run_id
            && self.owner == owner
            && self.through == through
            && self.columns == columns
            && self.format == format
    }
}

enum Slot {
    Empty,
    Preparing {
        reservation: u64,
        binding: RequestBinding,
    },
    Ready {
        token: String,
        binding: RequestBinding,
        expires_at: Instant,
        payload: PreparedPayload,
        task_name: String,
    },
}

struct CacheState {
    sequence: u64,
    slot: Slot,
}

/// One exclusive ready slot owned by the caller (no global state). C stores it in
/// `OrdinaryProject` behind the application's existing synchronization boundary.
pub struct SnapshotExportCache {
    ttl: Duration,
    state: Mutex<CacheState>,
}

impl std::fmt::Debug for SnapshotExportCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SnapshotExportCache")
            .field("ttl", &self.ttl)
            .finish_non_exhaustive()
    }
}

impl Default for SnapshotExportCache {
    fn default() -> Self {
        Self::new()
    }
}

impl SnapshotExportCache {
    pub fn new() -> Self {
        Self {
            ttl: SNAPSHOT_EXPORT_DEFAULT_TTL,
            state: Mutex::new(CacheState {
                sequence: 0,
                slot: Slot::Empty,
            }),
        }
    }

    pub fn with_ttl(ttl: Duration) -> Result<Self, String> {
        if ttl.is_zero() || ttl > SNAPSHOT_EXPORT_MAX_TTL {
            return Err(ERR_INVALID_TTL.into());
        }
        Ok(Self {
            ttl,
            state: Mutex::new(CacheState {
                sequence: 0,
                slot: Slot::Empty,
            }),
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, CacheState>, String> {
        self.state.lock().map_err(|_| ERR_BUSY.to_string())
    }

    fn purge_expired(slot: &mut Slot, now: Instant) {
        if matches!(&*slot, Slot::Ready { expires_at, .. } if now >= *expires_at) {
            *slot = Slot::Empty;
        }
    }

    /// Parse a closed request JSON value and prepare it.
    pub fn prepare_json(&self, store: &Path, raw: &Value) -> Result<SnapshotPreparation, String> {
        let request = SnapshotExportRequest::parse(raw)?;
        self.prepare(store, &request)
    }

    /// Reserve the slot, read a fixed snapshot, then publish a ready slot or a fixed
    /// legacy receipt. Errors never leave a reserved/ready slot behind.
    pub fn prepare(
        &self,
        store: &Path,
        request: &SnapshotExportRequest,
    ) -> Result<SnapshotPreparation, String> {
        let binding = RequestBinding::from_request(request);
        let reservation = {
            let mut state = self.lock()?;
            Self::purge_expired(&mut state.slot, Instant::now());
            if !matches!(state.slot, Slot::Empty) {
                return Err(ERR_BUSY.into());
            }
            state.sequence = state.sequence.wrapping_add(1);
            if state.sequence == 0 {
                state.sequence = 1;
            }
            let reservation = state.sequence;
            state.slot = Slot::Preparing {
                reservation,
                binding: binding.clone(),
            };
            reservation
        };

        match read_prepared(store, request) {
            Ok(ReadOutcome::Legacy(reason)) => {
                let mut state = self.lock()?;
                match &state.slot {
                    Slot::Preparing {
                        reservation: active,
                        binding: active_binding,
                    } if *active == reservation && *active_binding == binding => {
                        state.slot = Slot::Empty;
                        Ok(SnapshotPreparation::legacy(request, reason))
                    }
                    _ => Err(ERR_CANCELLED.into()),
                }
            }
            Ok(ReadOutcome::Ready { payload, task_name }) => {
                let token = Uuid::new_v4().hyphenated().to_string();
                let mut state = self.lock()?;
                match &state.slot {
                    Slot::Preparing {
                        reservation: active,
                        binding: active_binding,
                    } if *active == reservation && *active_binding == binding => {
                        state.slot = Slot::Ready {
                            token: token.clone(),
                            binding,
                            expires_at: Instant::now() + self.ttl,
                            payload,
                            task_name: task_name.clone(),
                        };
                        Ok(SnapshotPreparation::ready(request, token, task_name))
                    }
                    _ => Err(ERR_CANCELLED.into()),
                }
            }
            Err(error) => {
                let mut state = self.lock()?;
                if matches!(
                    &state.slot,
                    Slot::Preparing { reservation: active, .. } if *active == reservation
                ) {
                    state.slot = Slot::Empty;
                }
                Err(error)
            }
        }
    }

    /// Atomically remove the live ready slot only when the exact request binding
    /// (window/runId/owner/through/columns/format) and token both match. Wrong fields
    /// or tokens never clear the slot. An exact match that already expired is cleared
    /// and reports false (no live reservation was cancelled).
    #[allow(clippy::too_many_arguments)]
    pub fn cancel(
        &self,
        window: &str,
        run_id: &str,
        owner: &str,
        through: usize,
        columns: &[String],
        format: SnapshotExportFormat,
        token: &str,
    ) -> bool {
        let Ok(mut state) = self.lock() else {
            return false;
        };
        let exact = matches!(
            &state.slot,
            Slot::Ready {
                token: stored,
                binding,
                ..
            } if stored.as_str() == token
                && binding.matches(window, run_id, owner, through, columns, format)
        );
        if !exact {
            return false;
        }
        let live = matches!(
            &state.slot,
            Slot::Ready { expires_at, .. } if Instant::now() < *expires_at
        );
        state.slot = Slot::Empty;
        live
    }

    /// Release the exact token only after its actual `expires_at` has passed. Early
    /// timer firing or any other valid token never clears the slot.
    pub fn expire(&self, token: &str) -> bool {
        let Ok(mut state) = self.lock() else {
            return false;
        };
        let due = matches!(
            &state.slot,
            Slot::Ready {
                token: stored,
                expires_at,
                ..
            } if stored.as_str() == token && Instant::now() >= *expires_at
        );
        if due {
            state.slot = Slot::Empty;
        }
        due
    }

    /// Atomically take the ready payload when token and every binding field match
    /// exactly. Any error leaves an unexpired valid slot untouched.
    #[allow(clippy::too_many_arguments)]
    pub fn consume(
        &self,
        window: &str,
        run_id: &str,
        owner: &str,
        through: usize,
        columns: &[String],
        format: SnapshotExportFormat,
        token: &str,
    ) -> Result<ConsumedSnapshotExport, String> {
        let mut state = self.lock()?;
        let now = Instant::now();
        if matches!(&state.slot, Slot::Ready { expires_at, .. } if now >= *expires_at) {
            state.slot = Slot::Empty;
            return Err(ERR_EXPIRED.into());
        }
        match &state.slot {
            Slot::Empty => return Err(ERR_NOT_FOUND.into()),
            Slot::Preparing { .. } => return Err(ERR_BUSY.into()),
            Slot::Ready {
                token: stored,
                binding,
                ..
            } => {
                if stored.as_str() != token {
                    return Err(ERR_INVALID_TOKEN.into());
                }
                if !binding.matches(window, run_id, owner, through, columns, format) {
                    return Err(ERR_MISMATCH.into());
                }
            }
        }
        let Slot::Ready {
            binding,
            payload,
            task_name,
            ..
        } = std::mem::replace(&mut state.slot, Slot::Empty)
        else {
            return Err(ERR_NOT_FOUND.into());
        };
        let request = SnapshotExportRequest {
            window: binding.window,
            run_id: binding.run_id,
            owner: binding.owner,
            through: binding.through,
            columns: binding.columns,
            format: binding.format,
        };
        Ok(ConsumedSnapshotExport {
            request,
            payload,
            task_name,
        })
    }
}

enum ReadOutcome {
    Legacy(&'static str),
    Ready {
        payload: PreparedPayload,
        task_name: String,
    },
}

fn check_no_reparse(_path: &Path, meta: &fs::Metadata) -> Result<(), String> {
    if meta.file_type().is_symlink() {
        return Err(ERR_STORE_UNAVAILABLE.into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(ERR_STORE_UNAVAILABLE.into());
        }
    }
    Ok(())
}

fn table_names(conn: &Connection) -> Result<HashSet<String>, String> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .map_err(|_| ERR_READ_UNAVAILABLE.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|_| ERR_READ_UNAVAILABLE.to_string())?;
    rows.collect::<rusqlite::Result<HashSet<String>>>()
        .map_err(|_| ERR_READ_UNAVAILABLE.to_string())
}

fn column_names(conn: &Connection, table: &str) -> Result<HashSet<String>, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|_| ERR_READ_UNAVAILABLE.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|_| ERR_READ_UNAVAILABLE.to_string())?;
    rows.collect::<rusqlite::Result<HashSet<String>>>()
        .map_err(|_| ERR_READ_UNAVAILABLE.to_string())
}

fn is_declared_append_selector(value: &str) -> Option<bool> {
    let Some(rest) = value.strip_prefix("button.") else {
        return Some(false);
    };
    let bytes = rest.as_bytes();
    let valid_suffix = !bytes.is_empty()
        && bytes.len() <= 33
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'_' | b'-'));
    if valid_suffix { Some(true) } else { None }
}

fn valid_committed_state(state: &str) -> bool {
    matches!(
        state,
        "running" | "paused" | "completed" | "stopped" | "blocked" | "failed"
    )
}

fn valid_task_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name.len() <= SNAPSHOT_EXPORT_MAX_TASK_NAME_BYTES
        && !name.chars().any(char::is_control)
}

const ORDINARY_STORE_BASENAME: &str = "ordinary-tasks-v1";

fn read_prepared(
    store: &Path,
    request: &SnapshotExportRequest,
) -> Result<ReadOutcome, String> {
    if !store.is_absolute()
        || store
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        || store.file_name().and_then(|n| n.to_str()) != Some(ORDINARY_STORE_BASENAME)
    {
        return Err(ERR_STORE_UNAVAILABLE.into());
    }
    let store_meta = fs::symlink_metadata(store).map_err(|_| ERR_STORE_UNAVAILABLE.to_string())?;
    check_no_reparse(store, &store_meta)?;
    if !store_meta.is_dir() {
        return Err(ERR_STORE_UNAVAILABLE.into());
    }
    let db_path = store.join("local.sqlite");
    let db_meta = fs::symlink_metadata(&db_path).map_err(|_| ERR_STORE_UNAVAILABLE.to_string())?;
    check_no_reparse(&db_path, &db_meta)?;
    if !db_meta.is_file() {
        return Err(ERR_STORE_UNAVAILABLE.into());
    }

    let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| ERR_STORE_UNAVAILABLE.to_string())?;
    let _ = conn.busy_timeout(Duration::from_secs(4));
    let tx = conn
        .unchecked_transaction()
        .map_err(|_| ERR_READ_UNAVAILABLE.to_string())?;

    let tables = table_names(&tx)?;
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
    if !BASE.iter().all(|t| tables.contains(*t))
        || !tables.iter().all(|t| ALLOWED.contains(&t.as_str()))
    {
        return Err(ERR_NOT_ORDINARY_DB.into());
    }
    let job_cols = column_names(&tx, "os_ordinary_job")?;
    let page_cols = column_names(&tx, "os_ordinary_page")?;
    let row_cols = column_names(&tx, "os_ordinary_row")?;
    const JOB_REQUIRED: [&str; 6] = ["id", "spec", "state", "next", "request", "source_task_id"];
    const PAGE_REQUIRED: [&str; 3] = ["job", "idx", "row_count"];
    const ROW_REQUIRED: [&str; 4] = ["job", "idx", "seq", "data"];
    if !JOB_REQUIRED.iter().all(|c| job_cols.contains(*c))
        || !PAGE_REQUIRED.iter().all(|c| page_cols.contains(*c))
        || !ROW_REQUIRED.iter().all(|c| row_cols.contains(*c))
    {
        return Err(ERR_SCHEMA_UNSUPPORTED.into());
    }

    // The first job-row query is exactly bound by id + owner and selects only the
    // bounded spec + state needed for preparation. Absent, empty/NULL owner and
    // foreign-owner rows all return the same fixed error without reading their data.
    let bound = tx
        .query_row(
            "SELECT \
                CASE \
                    WHEN spec IS NULL THEN 0 \
                    WHEN typeof(spec) <> 'text' THEN 3 \
                    WHEN octet_length(spec) <= 65536 THEN 1 \
                    ELSE 2 \
                END, \
                CASE \
                    WHEN spec IS NOT NULL AND typeof(spec) = 'text' AND octet_length(spec) <= 65536 \
                    THEN spec \
                END, \
                CASE \
                    WHEN typeof(state) = 'text' AND octet_length(state) <= 64 THEN state \
                END \
             FROM os_ordinary_job \
             WHERE id = ?1 COLLATE BINARY AND source_task_id = ?2 COLLATE BINARY",
            rusqlite::params![request.run_id(), request.owner()],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|_| ERR_READ_UNAVAILABLE.to_string())?;
    let Some((spec_kind, spec_opt, state_opt)) = bound else {
        return Err(ERR_NO_SUCH_TASK.into());
    };
    let state = state_opt.ok_or_else(|| ERR_STATE_UNSUPPORTED.to_string())?;
    if !valid_committed_state(&state) {
        return Err(ERR_STATE_UNSUPPORTED.into());
    }
    let spec_raw = match spec_kind {
        1 => spec_opt.ok_or_else(|| ERR_INVALID_SPEC.to_string())?,
        2 => return Err(ERR_SPEC_LIMIT.into()),
        _ => return Err(ERR_INVALID_SPEC.into()),
    };
    let spec_value: Value =
        serde_json::from_str(&spec_raw).map_err(|_| ERR_INVALID_SPEC.to_string())?;
    let spec = spec_value
        .as_object()
        .ok_or_else(|| ERR_INVALID_SPEC.to_string())?;
    let authorized_missing = !spec.contains_key("authorized");
    if let Some(authorized) = spec.get("authorized")
        && authorized.as_bool() != Some(true)
    {
        return Err(ERR_INVALID_SPEC.into());
    }
    if let Some(source_task_id) = spec.get("sourceTaskId")
        && source_task_id.as_str() != Some(request.owner())
    {
        return Err(ERR_INVALID_SPEC.into());
    }
    let task_name = match spec.get("name") {
        None => None,
        Some(value) => {
            let name = value
                .as_str()
                .ok_or_else(|| ERR_INVALID_SPEC.to_string())?;
            if !valid_task_name(name) {
                return Err(ERR_INVALID_SPEC.into());
            }
            Some(name.to_owned())
        }
    };
    let fields = spec
        .get("fields")
        .and_then(Value::as_array)
        .ok_or_else(|| ERR_INVALID_SPEC.to_string())?;
    if fields.len() != request.columns().len() {
        return Err(ERR_COLUMNS_MISMATCH.into());
    }
    let mut actual_columns = Vec::with_capacity(fields.len());
    for field in fields {
        let name = field
            .as_object()
            .and_then(|o| o.get("name"))
            .and_then(Value::as_str)
            .ok_or_else(|| ERR_INVALID_SPEC.to_string())?;
        actual_columns.push(name.to_owned());
    }
    if actual_columns != request.columns() {
        return Err(ERR_COLUMNS_MISMATCH.into());
    }

    let total: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM (SELECT 1 FROM os_ordinary_row WHERE job = ?1 LIMIT 7501)",
            [request.run_id()],
            |row| row.get(0),
        )
        .map_err(|_| ERR_READ_UNAVAILABLE.to_string())?;
    if total > SNAPSHOT_EXPORT_MAX_ROWS as i64 {
        return Err(ERR_DATA_LIMIT.into());
    }
    if total < 0 || request.through() as i64 > total {
        return Err(ERR_RANGE_INVALID.into());
    }

    // Validate known task shape without reading rows so anomalies never become legacy.
    let known_other_format = match spec.get("format") {
        None => false,
        Some(Value::String(format))
            if matches!(
                format.as_str(),
                "public-json" | "declared-detail" | "declared-frame"
            ) =>
        {
            true
        }
        Some(_) => return Err(ERR_INVALID_SPEC.into()),
    };
    let append_pagination = match spec.get("pagination") {
        None => false,
        Some(pagination) => {
            let page = pagination
                .as_object()
                .ok_or_else(|| ERR_INVALID_SPEC.to_string())?;
            let next = page
                .get("next")
                .and_then(Value::as_str)
                .ok_or_else(|| ERR_INVALID_SPEC.to_string())?;
            is_declared_append_selector(next).ok_or_else(|| ERR_INVALID_SPEC.to_string())?
        }
    };

    // Missing historical authorization/name never enters the new direct path and
    // never borrows a default name. It is only accepted as a fixed legacy receipt
    // after binding/schema/state/columns/range/known-shape checks all passed.
    if authorized_missing || task_name.is_none() {
        return Ok(ReadOutcome::Legacy(
            LEGACY_REASON_HISTORICAL_METADATA_UNAVAILABLE,
        ));
    }
    if request.through() < SNAPSHOT_EXPORT_MIN_ROWS {
        return Ok(ReadOutcome::Legacy(LEGACY_REASON_BELOW_THRESHOLD));
    }
    if known_other_format {
        return Ok(ReadOutcome::Legacy(LEGACY_REASON_UNSUPPORTED_FORMAT));
    }
    if append_pagination {
        return Ok(ReadOutcome::Legacy(LEGACY_REASON_APPEND_PAGINATION));
    }

    let mut stmt = tx
        .prepare(
            "SELECT CASE \
                WHEN typeof(data) = 'text' AND octet_length(data) <= 8388608 THEN data \
             END \
             FROM os_ordinary_row WHERE job = ?1 ORDER BY idx, seq LIMIT ?2",
        )
        .map_err(|_| ERR_READ_UNAVAILABLE.to_string())?;
    let mut iter = stmt
        .query(rusqlite::params![request.run_id(), request.through() as i64])
        .map_err(|_| ERR_READ_UNAVAILABLE.to_string())?;
    let mut rows: Vec<Vec<String>> = Vec::with_capacity(request.through());
    let mut raw_bytes = 0usize;
    loop {
        match iter.next() {
            Ok(Some(row)) => {
                let raw_opt: Option<String> = row
                    .get::<_, Option<String>>(0)
                    .map_err(|_| ERR_INVALID_ROW.to_string())?;
                let raw = raw_opt.ok_or_else(|| ERR_DATA_LIMIT.to_string())?;
                raw_bytes = raw_bytes
                    .checked_add(raw.len())
                    .ok_or_else(|| ERR_DATA_LIMIT.to_string())?;
                if raw_bytes > SNAPSHOT_EXPORT_MAX_DATA_BYTES {
                    return Err(ERR_DATA_LIMIT.into());
                }
                let value: Value =
                    serde_json::from_str(&raw).map_err(|_| ERR_INVALID_ROW.to_string())?;
                let object = value
                    .as_object()
                    .ok_or_else(|| ERR_INVALID_ROW_SHAPE.to_string())?;
                if object.len() != request.columns().len() {
                    return Err(ERR_INVALID_ROW_SHAPE.into());
                }
                let mut cells = Vec::with_capacity(request.columns().len());
                for column in request.columns() {
                    let cell = object
                        .get(column)
                        .and_then(Value::as_str)
                        .ok_or_else(|| ERR_INVALID_ROW_SHAPE.to_string())?;
                    if cell.len() > SNAPSHOT_EXPORT_MAX_CELL_BYTES {
                        return Err(ERR_INVALID_ROW.into());
                    }
                    cells.push(cell.to_owned());
                }
                rows.push(cells);
            }
            Ok(None) => break,
            Err(_) => return Err(ERR_READ_UNAVAILABLE.into()),
        }
    }
    if rows.len() != request.through() {
        return Err(ERR_RANGE_INVALID.into());
    }

    if request.format() == SnapshotExportFormat::Csv
        && (request
            .columns()
            .iter()
            .any(|column| is_unsafe_csv_sheet_text(column))
            || rows
                .iter()
                .any(|row| row.iter().any(|cell| is_unsafe_csv_sheet_text(cell))))
    {
        return Err(ERR_UNSAFE_SHEET_TEXT.into());
    }

    let task_name = task_name.ok_or_else(|| ERR_INVALID_SPEC.to_string())?;
    Ok(ReadOutcome::Ready {
        payload: PreparedPayload {
            columns: request.columns.clone(),
            rows,
        },
        task_name,
    })
}

// --- Closed RD07-C1 route adapter -------------------------------------------------
// Outer Tauri wiring owns origin/label verification, `spawn_blocking` and exact-token
// TTL scheduling. This pure adapter owns strict operation/confirmation/key/UUID
// validation and only ever passes a consumed task name + format to the internal chooser.

pub const OP_PREPARE_SNAPSHOT_FILE_EXPORT: &str = "prepare-snapshot-file-export";
pub const OP_CANCEL_SNAPSHOT_FILE_EXPORT: &str = "cancel-snapshot-file-export";
pub const OP_COMMIT_SNAPSHOT_FILE_EXPORT: &str = "commit-snapshot-file-export";

const ROUTE_BINDING_KEYS: [&str; 4] = ["owner", "through", "columns", "format"];

fn valid_route_window_label(label: &str) -> bool {
    matches!(label, "main" | "reopened")
}

fn parse_route_binding(
    actual_window_label: &str,
    id: Option<&str>,
    spec: Option<&Value>,
    token_required: bool,
) -> Result<(SnapshotExportRequest, Option<String>), String> {
    if !valid_route_window_label(actual_window_label) {
        return Err(ERR_INVALID_REQUEST.into());
    }
    let obj = spec
        .and_then(Value::as_object)
        .ok_or_else(|| ERR_INVALID_REQUEST.to_string())?;
    let expected_len = if token_required { 5 } else { 4 };
    if obj.len() != expected_len || !ROUTE_BINDING_KEYS.iter().all(|k| obj.contains_key(*k)) {
        return Err(ERR_INVALID_REQUEST.into());
    }
    let token = if token_required {
        let raw_token = obj
            .get("token")
            .and_then(Value::as_str)
            .ok_or_else(|| ERR_INVALID_TOKEN.to_string())?;
        let parsed = Uuid::parse_str(raw_token).map_err(|_| ERR_INVALID_TOKEN.to_string())?;
        if parsed.hyphenated().to_string() != raw_token
            || parsed.get_version_num() != 4
            || !matches!(parsed.get_variant(), uuid::Variant::RFC4122)
        {
            return Err(ERR_INVALID_TOKEN.into());
        }
        Some(raw_token.to_owned())
    } else {
        None
    };
    let run_id = id.ok_or_else(|| ERR_INVALID_REQUEST.to_string())?;
    let mut closed = Map::with_capacity(6);
    for key in ROUTE_BINDING_KEYS {
        if let Some(value) = obj.get(key) {
            closed.insert(key.to_owned(), value.clone());
        }
    }
    closed.insert("runId".into(), json!(run_id));
    closed.insert("window".into(), json!(actual_window_label));
    let request = SnapshotExportRequest::parse(&Value::Object(closed))?;
    Ok((request, token))
}

/// Closed RD07-C1 adapter shared by the native command and synthetic tests.
///
/// - `window` and `runId` only come from the trusted outer caller arguments, never spec.
/// - `prepare` / `cancel` require `confirmed == Some(false)` and never call `chooser`.
/// - `commit` requires `confirmed == Some(true)`, atomically consumes once, then calls
///   `chooser(task_name, format)` exactly once. Cancelled/invalid-window selections
///   return `{"ok":false,"cancelled":true}` and write nothing. Writer errors propagate
///   without retry or fallback; `consume` never re-grants an already consumed slot.
pub fn route_snapshot_file_export<F>(
    cache: &SnapshotExportCache,
    store: &Path,
    actual_window_label: &str,
    op: &str,
    id: Option<&str>,
    spec: Option<&Value>,
    confirmed: Option<bool>,
    chooser: F,
) -> Result<Value, String>
where
    F: FnOnce(&str, &str) -> Result<Option<PathBuf>, String>,
{
    match op {
        OP_PREPARE_SNAPSHOT_FILE_EXPORT => {
            if confirmed != Some(false) {
                return Err(ERR_INVALID_REQUEST.into());
            }
            let (request, _) = parse_route_binding(actual_window_label, id, spec, false)?;
            Ok(cache.prepare(store, &request)?.to_value())
        }
        OP_CANCEL_SNAPSHOT_FILE_EXPORT => {
            if confirmed != Some(false) {
                return Err(ERR_INVALID_REQUEST.into());
            }
            let (request, token) = parse_route_binding(actual_window_label, id, spec, true)?;
            let token = token.ok_or_else(|| ERR_INVALID_TOKEN.to_string())?;
            let cancelled = cache.cancel(
                actual_window_label,
                request.run_id(),
                request.owner(),
                request.through(),
                request.columns(),
                request.format(),
                &token,
            );
            Ok(json!({ "ok": true, "cancelled": cancelled }))
        }
        OP_COMMIT_SNAPSHOT_FILE_EXPORT => {
            if confirmed != Some(true) {
                return Err(ERR_INVALID_REQUEST.into());
            }
            let (request, token) = parse_route_binding(actual_window_label, id, spec, true)?;
            let token = token.ok_or_else(|| ERR_INVALID_TOKEN.to_string())?;
            let consumed = cache.consume(
                actual_window_label,
                request.run_id(),
                request.owner(),
                request.through(),
                request.columns(),
                request.format(),
                &token,
            )?;
            let format = consumed.request().format();
            let chosen = chooser(consumed.task_name(), format.as_str())?;
            let Some(target_path) = chosen else {
                return Ok(json!({ "ok": false, "cancelled": true }));
            };
            if !valid_route_window_label(actual_window_label)
                || request.window().as_str() != actual_window_label
            {
                return Ok(json!({ "ok": false, "cancelled": true }));
            }
            write_consumed_snapshot(consumed, &target_path)
        }
        _ => Err(ERR_INVALID_REQUEST.into()),
    }
}