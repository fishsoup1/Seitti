//! Local read-only MCP grant kernel for CR-M02-A.
//!
//! Scope of this file:
//! - Independent app-local grant store at
//!   `<app_local_root>/mcp-read-grants-v1/grants.sqlite`.
//! - Preview and authorize one exact saved ordinary-run snapshot identified by
//!   `(owner task id, run id)` plus its frozen spec SHA-256 fingerprint.
//! - Read-only, scoped metadata/status queries. The grant store is separate
//!   from the source databases; the source databases are always opened
//!   read-only with `PRAGMA query_only = ON` and are never migrated or created.
//!
//! This library is not wired into the native OpenSilk application, CLI or IPC.
//! It expects a trusted host to inject the app-local root and workspace DB
//! path and to pass the current time/barrier only through in-process Rust
//! handles. No JSON request can supply paths, owner/run ids, time, grants or
//! raw tokens.
//!
//! Security boundary note: this is a local authorization gate, not an OS
//! sandbox. The same Windows user can already read the SQLite files directly.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fmt;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

/// Fixed subdirectory under the injected app-local root for the grant store.
pub const GRANT_DIR_NAME: &str = "mcp-read-grants-v1";
/// Fixed grant database filename.
pub const GRANT_DB_NAME: &str = "grants.sqlite";
/// Fixed ordinary-run database subdirectory under the app-local root.
pub const ORDINARY_DIR_NAME: &str = "ordinary-tasks-v1";
/// Fixed ordinary-run database filename.
pub const ORDINARY_DB_NAME: &str = "local.sqlite";
/// Fixed workspace database filename supplied by the trusted host.
pub const WORKSPACE_DB_NAME: &str = "opensilk.sqlite";

/// Protocol alias version for the one frozen snapshot represented by a grant.
pub const PROTOCOL_SNAPSHOT_VERSION: u32 = 1;
/// Metadata kind emitted for ordinary-run snapshots.
pub const KIND_ORDINARY_RUN: &str = "ordinary-run";

/// Maximum byte length of an opaque owner task identifier.
///
/// Matches the production ordinary source-task-id bound (`[A-Za-z0-9][A-Za-z0-9_-]{0,95}`,
/// i.e. 96 bytes maximum). Public protocol aliases keep their independent 64-byte cap.
pub const MAX_OWNER_BYTES: usize = 96;
/// Maximum byte length of an opaque public grant/task identifier.
pub const MAX_PUBLIC_ID_BYTES: usize = 64;
/// Maximum raw spec size accepted from `os_ordinary_job` (512 KiB).
pub const MAX_SPEC_BYTES: usize = 512 * 1024;
/// Maximum active grants stored in one grant database.
pub const MAX_ACTIVE_GRANTS: i64 = 256;
/// Default grant lifetime (24 hours).
pub const DEFAULT_GRANT_TTL_SECS: u64 = 24 * 60 * 60;
/// Maximum grant lifetime (7 days).
pub const MAX_GRANT_TTL_SECS: u64 = 7 * 24 * 60 * 60;
/// Preview snapshot lifetime before confirmation (5 minutes).
pub const PREVIEW_TTL_SECS: u64 = 5 * 60;

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const MAX_OWNER_CREATED_AT_BYTES: usize = 128;

const GRANT_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS grants (
    grant_id TEXT PRIMARY KEY NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    receipt_id TEXT NOT NULL UNIQUE,
    task_ref TEXT NOT NULL UNIQUE,
    version INTEGER NOT NULL CHECK(version = 1),
    workspace_db TEXT NOT NULL,
    owner_task_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    owner_created_at TEXT NOT NULL,
    spec_sha256 TEXT NOT NULL,
    can_metadata INTEGER NOT NULL CHECK(can_metadata IN (0, 1)),
    can_status INTEGER NOT NULL CHECK(can_status IN (0, 1)),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    CHECK(can_metadata + can_status >= 1),
    CHECK(expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS idx_grants_token_hash ON grants(token_hash);
"#;

/// Static, input-free error codes returned by the grant kernel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantError {
    /// Caller-supplied identifier/scope/ttl failed bounded validation.
    InvalidArgument,
    /// Host-provided or derived path is unsafe, missing or a reparse point.
    InvalidPath,
    /// Source SQLite database is missing, changed or otherwise unreadable.
    SourceUnavailable,
    /// Missing/invalid/revoked/expired/unknown token (default deny).
    Unauthorized,
    /// Valid token does not carry the requested capability.
    ScopeNotGranted,
    /// Authorized snapshot is no longer active, changed or has an unknown state.
    Unavailable,
    /// Trusted confirmation was not granted.
    NotApproved,
    /// The preview snapshot was cancelled.
    Cancelled,
    /// The preview snapshot expired before confirmation.
    PreviewExpired,
    /// The preview snapshot was already consumed by a prior activation.
    AlreadyConsumed,
    /// The grant database already holds the maximum active grants.
    GrantLimitReached,
    /// Independent grant storage could not complete a trusted transaction.
    StorageFailure,
    /// Time arithmetic overflowed the supported range.
    ClockOverflow,
}

impl GrantError {
    /// Stable opaque error token for logs/UI; contains no paths or source data.
    pub const fn code(self) -> &'static str {
        match self {
            Self::InvalidArgument => "invalid-argument",
            Self::InvalidPath => "invalid-path",
            Self::SourceUnavailable => "source-unavailable",
            Self::Unauthorized => "unauthorized",
            Self::ScopeNotGranted => "scope-not-granted",
            Self::Unavailable => "unavailable",
            Self::NotApproved => "not-approved",
            Self::Cancelled => "cancelled",
            Self::PreviewExpired => "preview-expired",
            Self::AlreadyConsumed => "already-consumed",
            Self::GrantLimitReached => "grant-limit-reached",
            Self::StorageFailure => "storage-failure",
            Self::ClockOverflow => "clock-overflow",
        }
    }
}

impl fmt::Display for GrantError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for GrantError {}

/// Independently selectable capabilities for one frozen run snapshot.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Metadata,
    Status,
}

impl Scope {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Metadata => "metadata",
            Self::Status => "status",
        }
    }
}

/// Public status enum for a live ordinary run.
///
/// Real `completed`/`succeeded` map to [`RunState::Completed`], real
/// `stopped`/`cancelled` map to [`RunState::Stopped`], and `blocked` stays a
/// distinct [`RunState::Blocked`] value. Unknown states are rejected.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    Draft,
    Pending,
    Running,
    Paused,
    Completed,
    Failed,
    Blocked,
    Stopped,
}

impl RunState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Paused => "paused",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Blocked => "blocked",
            Self::Stopped => "stopped",
        }
    }

    fn from_db(value: &str) -> Option<Self> {
        match value {
            "draft" => Some(Self::Draft),
            "pending" => Some(Self::Pending),
            "running" => Some(Self::Running),
            "paused" => Some(Self::Paused),
            "completed" | "succeeded" => Some(Self::Completed),
            "failed" => Some(Self::Failed),
            "blocked" => Some(Self::Blocked),
            "stopped" | "cancelled" => Some(Self::Stopped),
            _ => None,
        }
    }
}

/// De-identified local preview summary. Contains no owner/run/path/spec/name.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PreviewSummary {
    pub kind: &'static str,
    pub version: u32,
    pub available_scopes: Vec<Scope>,
}

/// Public metadata for the one authorized run snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct AuthorizedTaskMetadata {
    pub task_ref: String,
    pub version: u32,
    pub kind: &'static str,
    pub scopes: Vec<Scope>,
}

/// Public status for the one authorized run snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TaskStatusView {
    pub task_ref: String,
    pub version: u32,
    pub state: RunState,
}

/// Minimal authenticated grant claim exposed to the future stdio adapter.
/// Contains no owner/run/path/spec/token/hash or other secret material.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct GrantClaim {
    pub task_ref: String,
    pub version: u32,
    pub scopes: Vec<Scope>,
}

/// Trusted local admin summary for one selected `(workspace, owner, run)`.
/// Contains no token, token hash, workspace path, owner, spec or raw source data.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SelectedGrantSummary {
    pub grant_id: String,
    pub task_ref: String,
    pub version: u32,
    pub can_metadata: bool,
    pub can_status: bool,
    pub created_at: u64,
    pub expires_at: u64,
    /// Time-only freshness: `now < expires_at`. This deliberately does NOT
    /// re-check or claim that the bound source snapshot is still valid.
    pub time_valid: bool,
}

/// Trusted clock injection point. Not reachable from JSON/CLI input.
pub trait Clock: Send + Sync {
    fn now_unix_secs(&self) -> u64;
}

/// Default wall-clock source.
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_unix_secs(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .unwrap_or(0)
    }
}

/// Trusted in-process barrier invoked after source read phases and before the
/// next authentication phase. Test fixtures use these hooks for deterministic
/// in-flight revocation/expiry checks; they are never reachable from JSON/CLI.
pub trait QueryBarrier: Send + Sync {
    fn after_first_read(&self) {}
    fn after_second_read(&self) {}
}

/// Default barrier that does nothing.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopBarrier;

impl QueryBarrier for NoopBarrier {}

/// Internal, non-forgeable preview snapshot. Not `Clone`, not serializable and
/// fields are private; it can only be created by [`LocalGrantService::preview`].
pub struct PreparedSnapshot {
    service_id: String,
    owner_task_id: String,
    run_id: String,
    owner_created_at: String,
    spec_sha256: String,
    preview_expires_at: u64,
    cancelled: bool,
    consumed: bool,
}

impl PreparedSnapshot {
    /// De-identified summary safe to display in the trusted local dialog.
    pub fn summary(&self) -> PreviewSummary {
        PreviewSummary {
            kind: KIND_ORDINARY_RUN,
            version: PROTOCOL_SNAPSHOT_VERSION,
            available_scopes: vec![Scope::Metadata, Scope::Status],
        }
    }

    /// Marks this preview as cancelled. Any later activation is rejected.
    pub fn cancel(&mut self) {
        self.cancelled = true;
    }
}

impl fmt::Debug for PreparedSnapshot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PreparedSnapshot { redacted }")
    }
}

/// One-time local receipt returned only on successful first activation.
///
/// The raw bearer token lives only in this value and is never written to
/// SQLite, logs, queries, revoke results or `Debug` output.
pub struct IssuedGrantReceipt {
    pub grant_id: String,
    pub receipt_id: String,
    pub task_ref: String,
    pub version: u32,
    pub kind: &'static str,
    pub scopes: Vec<Scope>,
    pub expires_at: u64,
    token: String,
}

impl IssuedGrantReceipt {
    /// Exposes the raw token to the trusted local receipt/UI configuration.
    pub fn token(&self) -> &str {
        &self.token
    }
}

impl fmt::Debug for IssuedGrantReceipt {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IssuedGrantReceipt")
            .field("grant_id", &self.grant_id)
            .field("receipt_id", &self.receipt_id)
            .field("task_ref", &self.task_ref)
            .field("version", &self.version)
            .field("kind", &self.kind)
            .field("scopes", &self.scopes)
            .field("expires_at", &self.expires_at)
            .field("token", &"<redacted>")
            .finish()
    }
}

/// Narrow token-scoped handle returned by [`LocalGrantService::open_for_token`].
///
/// It exposes only the de-identified authenticated claim and the two scoped
/// read-only queries. Each query still performs full fresh token authentication
/// and source binding verification inside the underlying service. Admin
/// operations (`preview`/`activate`/`list_selected_grants`/`revoke`) are not
/// reachable through this handle.
pub struct TokenAuthorizedService {
    inner: LocalGrantService,
    token: String,
    claim: GrantClaim,
}

impl fmt::Debug for TokenAuthorizedService {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("TokenAuthorizedService { redacted }")
    }
}

impl TokenAuthorizedService {
    /// Minimal authenticated claim (alias/version/scopes only).
    pub fn claim(&self) -> GrantClaim {
        self.claim.clone()
    }

    /// Alias for [`Self::claim`] for callers that prefer the explicit name.
    pub fn authenticated_claim(&self) -> GrantClaim {
        self.claim()
    }

    /// Freshly authenticated metadata query for this handle's token.
    pub fn query_metadata(&self) -> Result<AuthorizedTaskMetadata, GrantError> {
        self.inner.query_metadata(Some(&self.token))
    }

    /// Freshly authenticated status query for this handle's token.
    pub fn query_status(&self) -> Result<TaskStatusView, GrantError> {
        self.inner.query_status(Some(&self.token))
    }
}

/// Trusted local authorization service bound to one validated app-local root
/// and one validated workspace database path.
pub struct LocalGrantService {
    service_id: String,
    app_root: PathBuf,
    ordinary_db: PathBuf,
    workspace_db: PathBuf,
    workspace_db_canonical: String,
    grant_dir: PathBuf,
    grant_db: PathBuf,
    clock: Arc<dyn Clock>,
    barrier: Arc<dyn QueryBarrier>,
}

impl fmt::Debug for LocalGrantService {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LocalGrantService { redacted }")
    }
}

impl LocalGrantService {
    /// Opens a trusted service over validated host-injected paths.
    ///
    /// This validates that the ordinary DB and workspace DB exist and that no
    /// path component is a symlink or Windows reparse/junction, but it never
    /// creates or migrates any database.
    pub fn open(app_local_root: &Path, workspace_db: &Path) -> Result<Self, GrantError> {
        Self::open_with_clock_and_barrier(
            app_local_root,
            workspace_db,
            Arc::new(SystemClock),
            Arc::new(NoopBarrier),
        )
    }

    /// Trusted constructor with deterministic clock injection for hosts/tests.
    pub fn open_with_clock(
        app_local_root: &Path,
        workspace_db: &Path,
        clock: Arc<dyn Clock>,
    ) -> Result<Self, GrantError> {
        Self::open_with_clock_and_barrier(
            app_local_root,
            workspace_db,
            clock,
            Arc::new(NoopBarrier),
        )
    }

    /// Trusted constructor with deterministic clock and query barrier. Only
    /// in-process host/test code can reach this; no wire request passes time.
    #[doc(hidden)]
    pub fn open_with_clock_and_barrier(
        app_local_root: &Path,
        workspace_db: &Path,
        clock: Arc<dyn Clock>,
        barrier: Arc<dyn QueryBarrier>,
    ) -> Result<Self, GrantError> {
        if !app_local_root.is_absolute() || !workspace_db.is_absolute() {
            return Err(GrantError::InvalidPath);
        }
        check_plain_chain(app_local_root, true)?;
        if workspace_db.file_name().and_then(|name| name.to_str()) != Some(WORKSPACE_DB_NAME) {
            return Err(GrantError::InvalidPath);
        }
        check_plain_chain(workspace_db, false)?;
        let workspace_db_canonical = fs::canonicalize(workspace_db)
            .map_err(|_| GrantError::InvalidPath)?
            .to_str()
            .ok_or(GrantError::InvalidPath)?
            .to_owned();

        let ordinary_dir = app_local_root.join(ORDINARY_DIR_NAME);
        check_plain_chain(&ordinary_dir, true)?;
        let ordinary_db = ordinary_dir.join(ORDINARY_DB_NAME);
        check_plain_chain(&ordinary_db, false)?;

        let grant_dir = app_local_root.join(GRANT_DIR_NAME);
        match fs::symlink_metadata(&grant_dir) {
            Ok(_) => check_plain_chain(&grant_dir, true)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(GrantError::InvalidPath),
        }
        let grant_db = grant_dir.join(GRANT_DB_NAME);
        match fs::symlink_metadata(&grant_db) {
            Ok(_) => check_plain_chain(&grant_db, false)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(GrantError::InvalidPath),
        }

        Ok(Self {
            service_id: Uuid::new_v4().simple().to_string(),
            app_root: app_local_root.to_path_buf(),
            ordinary_db,
            workspace_db: workspace_db.to_path_buf(),
            workspace_db_canonical,
            grant_dir,
            grant_db,
            clock,
            barrier,
        })
    }

    /// Token-only external initialization for the future stdio adapter.
    ///
    /// The caller supplies only the trusted app-local root and bearer token;
    /// it never supplies a workspace path. Token format is checked first, then
    /// the fixed grant store is queried read-only. Expired/revoked/unknown
    /// tokens and all path failures return the same static `Unauthorized`
    /// error before any source path/DB is touched or created. Only after
    /// authentication succeeds is the grant row's bound canonical workspace
    /// path resolved (including Windows `\\?\` canonical paths).
    pub fn open_for_token(
        app_local_root: &Path,
        token: &str,
    ) -> Result<TokenAuthorizedService, GrantError> {
        if !is_valid_token(token) {
            return Err(GrantError::Unauthorized);
        }
        if !app_local_root.is_absolute() {
            return Err(GrantError::Unauthorized);
        }
        check_plain_chain(app_local_root, true).map_err(|_| GrantError::Unauthorized)?;
        let grant_dir = app_local_root.join(GRANT_DIR_NAME);
        let grant_db = grant_dir.join(GRANT_DB_NAME);
        check_plain_chain(&grant_db, false).map_err(|_| GrantError::Unauthorized)?;

        let conn = open_read_only(&grant_db).map_err(|_| GrantError::Unauthorized)?;
        let hash = hash_token(token);
        let Some(grant) =
            fetch_grant_by_hash(&conn, &hash).map_err(|_| GrantError::Unauthorized)?
        else {
            return Err(GrantError::Unauthorized);
        };
        let clock: Arc<dyn Clock> = Arc::new(SystemClock);
        let now = clock.now_unix_secs();
        if now > i64::MAX as u64 {
            return Err(GrantError::Unauthorized);
        }
        grant
            .validate_basic(now)
            .map_err(|_| GrantError::Unauthorized)?;
        if !grant.can_metadata && !grant.can_status {
            return Err(GrantError::Unauthorized);
        }

        // Authentication succeeded: now resolve only the workspace path
        // already bound into the trusted grant row (never an external path).
        let stored_workspace = grant.workspace_db.clone();
        let workspace_db = PathBuf::from(&stored_workspace);
        if workspace_db.file_name().and_then(|name| name.to_str()) != Some(WORKSPACE_DB_NAME) {
            return Err(GrantError::Unauthorized);
        }
        check_plain_chain(&workspace_db, false).map_err(|_| GrantError::Unauthorized)?;
        let canonical = fs::canonicalize(&workspace_db).map_err(|_| GrantError::Unauthorized)?;
        let canonical_str = canonical.to_str().ok_or(GrantError::Unauthorized)?;
        if canonical_str != stored_workspace {
            return Err(GrantError::Unauthorized);
        }
        let ordinary_db = app_local_root
            .join(ORDINARY_DIR_NAME)
            .join(ORDINARY_DB_NAME);
        check_plain_chain(&ordinary_db, false).map_err(|_| GrantError::Unauthorized)?;

        let claim = GrantClaim {
            task_ref: grant.task_ref.clone(),
            version: grant.version,
            scopes: grant.scopes(),
        };
        let inner = Self {
            service_id: Uuid::new_v4().simple().to_string(),
            app_root: app_local_root.to_path_buf(),
            ordinary_db,
            workspace_db,
            workspace_db_canonical: stored_workspace,
            grant_dir,
            grant_db,
            clock,
            barrier: Arc::new(NoopBarrier),
        };
        Ok(TokenAuthorizedService {
            inner,
            token: token.to_owned(),
            claim,
        })
    }

    /// Trusted local preview for one explicitly selected owner task and run.
    ///
    /// Does not enumerate tasks or runs. On any denial it returns a static
    /// error without exposing hidden task details or creating storage.
    pub fn preview(&self, owner: &str, run_id: &str) -> Result<PreparedSnapshot, GrantError> {
        if !is_valid_owner(owner) || !is_valid_run_id(run_id) {
            return Err(GrantError::InvalidArgument);
        }
        let now = self.clock.now_unix_secs();
        let preview_expires_at = now
            .checked_add(PREVIEW_TTL_SECS)
            .ok_or(GrantError::ClockOverflow)?;
        let live = self.read_source_snapshot(owner, run_id)?;
        Ok(PreparedSnapshot {
            service_id: self.service_id.clone(),
            owner_task_id: owner.to_owned(),
            run_id: run_id.to_owned(),
            owner_created_at: live.owner_created_at,
            spec_sha256: live.spec_sha256,
            preview_expires_at,
            cancelled: false,
            consumed: false,
        })
    }

    /// Trusted confirmation. Revalidates every source binding and fingerprint
    /// before generating a token or writing the independent grant store.
    ///
    /// The prepared snapshot is single-use and is consumed before the final
    /// cross-check, so a changed/cancelled/expired preview can never be
    /// approved later by replay.
    pub fn activate(
        &self,
        prepared: &mut PreparedSnapshot,
        trusted_approved: bool,
        scopes: &[Scope],
        ttl_secs: Option<u64>,
    ) -> Result<IssuedGrantReceipt, GrantError> {
        if prepared.service_id != self.service_id {
            return Err(GrantError::InvalidArgument);
        }
        if prepared.cancelled {
            return Err(GrantError::Cancelled);
        }
        if prepared.consumed {
            return Err(GrantError::AlreadyConsumed);
        }
        let now = self.clock.now_unix_secs();
        if now > i64::MAX as u64 {
            return Err(GrantError::ClockOverflow);
        }
        if now >= prepared.preview_expires_at {
            // An expired preview is permanently dead, even if the clock later
            // moves backwards or the caller retries with trusted_approved=true.
            prepared.consumed = true;
            return Err(GrantError::PreviewExpired);
        }
        if !trusted_approved {
            // Explicit refusal is single-use too: consume atomically so the
            // same prepared snapshot can never be approved on a later retry.
            prepared.consumed = true;
            return Err(GrantError::NotApproved);
        }
        let (can_metadata, can_status) = validate_scopes(scopes)?;
        let ttl = ttl_secs.unwrap_or(DEFAULT_GRANT_TTL_SECS);
        if ttl == 0 || ttl > MAX_GRANT_TTL_SECS {
            return Err(GrantError::InvalidArgument);
        }
        let expires_at = now.checked_add(ttl).ok_or(GrantError::ClockOverflow)?;
        if expires_at > i64::MAX as u64 {
            return Err(GrantError::ClockOverflow);
        }

        // Consume before the cross-check: whether it fails now or succeeds,
        // this preview handle can never issue a second token.
        prepared.consumed = true;
        if !is_valid_owner(&prepared.owner_task_id) || !is_valid_run_id(&prepared.run_id) {
            return Err(GrantError::Unavailable);
        }
        let live = self.read_source_snapshot(&prepared.owner_task_id, &prepared.run_id)?;
        if live.owner_created_at != prepared.owner_created_at
            || live.spec_sha256 != prepared.spec_sha256
        {
            return Err(GrantError::Unavailable);
        }

        self.ensure_grant_layout()?;
        let mut conn = Connection::open_with_flags(
            &self.grant_db,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(|_| GrantError::StorageFailure)?;
        check_plain_chain(&self.grant_db, false)?;
        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")
            .map_err(|_| GrantError::StorageFailure)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| GrantError::StorageFailure)?;
        tx.execute_batch(GRANT_SCHEMA_SQL)
            .map_err(|_| GrantError::StorageFailure)?;
        tx.execute("DELETE FROM grants WHERE expires_at <= ?1", params![now as i64])
            .map_err(|_| GrantError::StorageFailure)?;
        let active: i64 = tx
            .query_row("SELECT COUNT(*) FROM grants", [], |row| row.get(0))
            .map_err(|_| GrantError::StorageFailure)?;
        if active >= MAX_ACTIVE_GRANTS {
            return Err(GrantError::GrantLimitReached);
        }

        // Generate secrets/aliases only after all validation and the cap check.
        let grant_id = format!("grant-{}", Uuid::new_v4().simple());
        let receipt_id = format!("receipt-{}", Uuid::new_v4().simple());
        let task_ref = format!("run-{}", Uuid::new_v4().simple());
        let token = generate_token();
        let token_hash = hash_token(&token);
        tx.execute(
            "INSERT INTO grants (
                grant_id, token_hash, receipt_id, task_ref, version, workspace_db,
                owner_task_id, run_id, owner_created_at, spec_sha256,
                can_metadata, can_status, created_at, expires_at
             ) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                &grant_id,
                &token_hash,
                &receipt_id,
                &task_ref,
                &self.workspace_db_canonical,
                &prepared.owner_task_id,
                &prepared.run_id,
                &prepared.owner_created_at,
                &prepared.spec_sha256,
                can_metadata as i64,
                can_status as i64,
                now as i64,
                expires_at as i64,
            ],
        )
        .map_err(|_| GrantError::StorageFailure)?;
        tx.commit().map_err(|_| GrantError::StorageFailure)?;

        Ok(IssuedGrantReceipt {
            grant_id,
            receipt_id,
            task_ref,
            version: PROTOCOL_SNAPSHOT_VERSION,
            kind: KIND_ORDINARY_RUN,
            scopes: ordered_scopes(can_metadata, can_status),
            expires_at,
            token,
        })
    }

    /// Trusted local admin listing for the currently bound
    /// `(workspace_db, owner, run_id)`. Read-only, no bearer token, and never
    /// creates the grant directory/database or reads source databases.
    ///
    /// Returns at most `MAX_ACTIVE_GRANTS` minimal rows. `time_valid` is
    /// strictly a time check (`now < expires_at`) and does not assert that the
    /// source snapshot is still present, bound or unchanged; callers may still
    /// list and revoke old grants after the source becomes invalid.
    pub fn list_selected_grants(
        &self,
        owner: &str,
        run_id: &str,
    ) -> Result<Vec<SelectedGrantSummary>, GrantError> {
        if !is_valid_owner(owner) || !is_valid_run_id(run_id) {
            return Err(GrantError::InvalidArgument);
        }
        if !self.grant_db_exists()? {
            return Ok(Vec::new());
        }
        check_plain_chain(&self.grant_db, false)?;
        let conn = open_read_only(&self.grant_db).map_err(|_| GrantError::StorageFailure)?;
        let now = self.clock.now_unix_secs();
        let mut stmt = conn
            .prepare(
                "SELECT grant_id, task_ref, version, can_metadata, can_status, created_at, expires_at
                 FROM grants
                 WHERE workspace_db = ?1 AND owner_task_id = ?2 AND run_id = ?3
                 ORDER BY created_at ASC, grant_id ASC
                 LIMIT ?4",
            )
            .map_err(|_| GrantError::StorageFailure)?;
        let rows = stmt
            .query_map(
                params![&self.workspace_db_canonical, owner, run_id, MAX_ACTIVE_GRANTS],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, i64>(5)?,
                        row.get::<_, i64>(6)?,
                    ))
                },
            )
            .map_err(|_| GrantError::StorageFailure)?;
        let mut out = Vec::new();
        for row in rows {
            let (grant_id, task_ref, version, can_metadata, can_status, created_at, expires_at) =
                row.map_err(|_| GrantError::StorageFailure)?;
            let can_metadata = match can_metadata {
                1 => true,
                0 => false,
                _ => return Err(GrantError::StorageFailure),
            };
            let can_status = match can_status {
                1 => true,
                0 => false,
                _ => return Err(GrantError::StorageFailure),
            };
            let version = u32::try_from(version).map_err(|_| GrantError::StorageFailure)?;
            if version != PROTOCOL_SNAPSHOT_VERSION
                || !is_valid_public_id(&grant_id)
                || !is_valid_public_id(&task_ref)
                || (!can_metadata && !can_status)
                || created_at <= 0
                || expires_at <= created_at
            {
                return Err(GrantError::StorageFailure);
            }
            let created_at = created_at as u64;
            let expires_at = expires_at as u64;
            out.push(SelectedGrantSummary {
                grant_id,
                task_ref,
                version,
                can_metadata,
                can_status,
                created_at,
                expires_at,
                time_valid: now < expires_at,
            });
        }
        Ok(out)
    }

    /// Trusted revocation by public grant id plus the selected owner/run and
    /// the exact canonical workspace binding. No bearer token is required or
    /// exposed. Missing grant DB never creates storage; committed revocation
    /// cannot be resurrected. Source databases are never consulted, so an
    /// invalid source snapshot does not prevent revoking an old grant.
    pub fn revoke(&self, grant_id: &str, owner: &str, run_id: &str) -> Result<bool, GrantError> {
        if !is_valid_public_id(grant_id) || !is_valid_owner(owner) || !is_valid_run_id(run_id) {
            return Err(GrantError::InvalidArgument);
        }
        if !self.grant_db_exists()? {
            return Ok(false);
        }
        check_plain_chain(&self.grant_db, false)?;
        let mut conn = Connection::open_with_flags(&self.grant_db, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|_| GrantError::StorageFailure)?;
        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")
            .map_err(|_| GrantError::StorageFailure)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| GrantError::StorageFailure)?;
        let changed = tx
            .execute(
                "DELETE FROM grants
                 WHERE grant_id = ?1 AND owner_task_id = ?2 AND run_id = ?3 AND workspace_db = ?4",
                params![grant_id, owner, run_id, &self.workspace_db_canonical],
            )
            .map_err(|_| GrantError::StorageFailure)?;
        tx.commit().map_err(|_| GrantError::StorageFailure)?;
        Ok(changed > 0)
    }

    /// Scoped metadata query for the one authorized frozen run snapshot.
    pub fn query_metadata(
        &self,
        token: Option<&str>,
    ) -> Result<AuthorizedTaskMetadata, GrantError> {
        let (grant, _) = self.verify_scoped_query(token, Scope::Metadata)?;
        let scopes = grant.scopes();
        Ok(AuthorizedTaskMetadata {
            task_ref: grant.task_ref,
            version: grant.version,
            kind: KIND_ORDINARY_RUN,
            scopes,
        })
    }

    /// Scoped status query for the one authorized frozen run snapshot.
    pub fn query_status(&self, token: Option<&str>) -> Result<TaskStatusView, GrantError> {
        let (grant, snapshot) = self.verify_scoped_query(token, Scope::Status)?;
        Ok(TaskStatusView {
            task_ref: grant.task_ref,
            version: grant.version,
            state: snapshot.state,
        })
    }

    fn verify_scoped_query(
        &self,
        token: Option<&str>,
        scope: Scope,
    ) -> Result<(StoredGrant, SourceSnapshot), GrantError> {
        // 1. First fresh grant auth, then first source verification.
        let now1 = self.clock.now_unix_secs();
        let (first, _) = self.authorize_and_verify(token, scope, now1)?;
        self.barrier.after_first_read();
        // 2. Second fresh grant auth, then second source verification.
        let now2 = self.clock.now_unix_secs();
        let (last, snapshot) = self.authorize_and_verify(token, scope, now2)?;
        if !same_binding(&first, &last) {
            return Err(GrantError::Unauthorized);
        }
        // 3. Late hook after the second source verification, before the final
        // grant-only authentication, so revocation/expiry that commits after
        // the second source read is still observed before returning data.
        self.barrier.after_second_read();
        let now3 = self.clock.now_unix_secs();
        let final_grant = self
            .authenticate(token, scope, now3)
            .map_err(|_| GrantError::Unauthorized)?;
        if !final_grant.has_scope(scope) || !same_binding(&last, &final_grant) {
            return Err(GrantError::Unauthorized);
        }
        Ok((final_grant, snapshot))
    }

    fn authorize_and_verify(
        &self,
        token: Option<&str>,
        scope: Scope,
        now: u64,
    ) -> Result<(StoredGrant, SourceSnapshot), GrantError> {
        // Authentication happens before any source DB path/open is touched.
        let grant = self.authenticate(token, scope, now)?;
        let snapshot = self.read_source_snapshot(&grant.owner_task_id, &grant.run_id)?;
        if snapshot.owner_created_at != grant.owner_created_at
            || snapshot.spec_sha256 != grant.spec_sha256
        {
            return Err(GrantError::Unavailable);
        }
        Ok((grant, snapshot))
    }

    fn authenticate(
        &self,
        token: Option<&str>,
        required: Scope,
        now: u64,
    ) -> Result<StoredGrant, GrantError> {
        let Some(token) = token else {
            return Err(GrantError::Unauthorized);
        };
        if !is_valid_token(token) {
            return Err(GrantError::Unauthorized);
        }
        if !self.grant_db_exists()? {
            return Err(GrantError::Unauthorized);
        }
        check_plain_chain(&self.grant_db, false)?;
        let conn = open_read_only(&self.grant_db).map_err(|_| GrantError::Unauthorized)?;
        let hash = hash_token(token);
        let grant = fetch_grant_by_hash(&conn, &hash).map_err(|_| GrantError::Unauthorized)?;
        let grant = grant.ok_or(GrantError::Unauthorized)?;
        grant.validate(&self.workspace_db_canonical, now)?;
        if !grant.has_scope(required) {
            return Err(GrantError::ScopeNotGranted);
        }
        Ok(grant)
    }

    fn read_source_snapshot(
        &self,
        owner: &str,
        run_id: &str,
    ) -> Result<SourceSnapshot, GrantError> {
        if validate_source_paths(&self.ordinary_db, &self.workspace_db).is_err() {
            return Err(GrantError::Unavailable);
        }
        let owner_created_at = self.read_workspace_owner(owner)?;
        let (spec, state) = self.read_ordinary_run(owner, run_id)?;
        let spec_sha256 = spec_fingerprint(owner, run_id, spec.as_bytes());
        Ok(SourceSnapshot {
            owner_created_at,
            spec_sha256,
            state,
        })
    }

    fn read_workspace_owner(&self, owner: &str) -> Result<String, GrantError> {
        let conn = open_read_only(&self.workspace_db).map_err(|_| GrantError::Unavailable)?;
        // Single statement snapshot: avoids a tasks -> task_recycle TOCTOU
        // where the task could be recycled between two separate queries.
        let created_at: Option<String> = conn
            .query_row(
                "SELECT t.created_at
                 FROM tasks t
                 WHERE t.id = ?1
                   AND NOT EXISTS (SELECT 1 FROM task_recycle r WHERE r.task_id = t.id)",
                [owner],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| GrantError::Unavailable)?;
        let created_at = created_at.ok_or(GrantError::Unavailable)?;
        if created_at.is_empty()
            || created_at.len() > MAX_OWNER_CREATED_AT_BYTES
            || created_at.contains('\0')
        {
            return Err(GrantError::Unavailable);
        }
        Ok(created_at)
    }

    fn read_ordinary_run(&self, owner: &str, run_id: &str) -> Result<(String, RunState), GrantError> {
        let mut conn = open_read_only(&self.ordinary_db).map_err(|_| GrantError::Unavailable)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(|_| GrantError::Unavailable)?;
        let header: Option<(i64, String, String, String)> = tx
            .query_row(
                "SELECT length(CAST(spec AS BLOB)), typeof(spec), source_task_id, state
                 FROM os_ordinary_job WHERE id = ?1 AND source_task_id = ?2",
                params![run_id, owner],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
            .map_err(|_| GrantError::Unavailable)?;
        let Some((spec_len, spec_type, source_task_id, state_raw)) = header else {
            return Err(GrantError::Unavailable);
        };
        if source_task_id != owner || spec_type != "text" {
            return Err(GrantError::Unavailable);
        }
        if spec_len < 0 || spec_len as usize > MAX_SPEC_BYTES {
            return Err(GrantError::Unavailable);
        }
        let state = RunState::from_db(&state_raw).ok_or(GrantError::Unavailable)?;
        // Only after SQL length(CAST(spec AS BLOB)) proved the bound do we fetch raw spec.
        let spec: String = tx
            .query_row(
                "SELECT spec FROM os_ordinary_job WHERE id = ?1 AND source_task_id = ?2",
                params![run_id, owner],
                |row| row.get(0),
            )
            .map_err(|_| GrantError::Unavailable)?;
        if spec.len() != spec_len as usize {
            return Err(GrantError::Unavailable);
        }
        let parsed: Value = serde_json::from_str(&spec).map_err(|_| GrantError::Unavailable)?;
        let object = parsed.as_object().ok_or(GrantError::Unavailable)?;
        if object.get("sourceTaskId").and_then(Value::as_str) != Some(owner) {
            return Err(GrantError::Unavailable);
        }
        Ok((spec, state))
    }

    fn grant_db_exists(&self) -> Result<bool, GrantError> {
        if !self.app_root.is_absolute() {
            return Err(GrantError::InvalidPath);
        }
        check_plain_chain(&self.app_root, true)?;
        match fs::symlink_metadata(&self.grant_dir) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(_) => return Err(GrantError::InvalidPath),
            Ok(_) => check_plain_chain(&self.grant_dir, true)?,
        }
        match fs::symlink_metadata(&self.grant_db) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(_) => Err(GrantError::InvalidPath),
            Ok(_) => {
                check_plain_chain(&self.grant_db, false)?;
                Ok(true)
            }
        }
    }

    fn ensure_grant_layout(&self) -> Result<(), GrantError> {
        check_plain_chain(&self.app_root, true)?;
        match fs::symlink_metadata(&self.grant_dir) {
            Ok(_) => check_plain_chain(&self.grant_dir, true)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&self.grant_dir).map_err(|_| GrantError::StorageFailure)?;
                check_plain_chain(&self.grant_dir, true)?;
            }
            Err(_) => return Err(GrantError::InvalidPath),
        }
        match fs::symlink_metadata(&self.grant_db) {
            Ok(_) => check_plain_chain(&self.grant_db, false)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(GrantError::InvalidPath),
        }
        Ok(())
    }
}

#[derive(Clone)]
struct SourceSnapshot {
    owner_created_at: String,
    spec_sha256: String,
    state: RunState,
}

#[derive(Clone)]
struct StoredGrant {
    grant_id: String,
    task_ref: String,
    version: u32,
    workspace_db: String,
    owner_task_id: String,
    run_id: String,
    owner_created_at: String,
    spec_sha256: String,
    can_metadata: bool,
    can_status: bool,
    created_at: u64,
    expires_at: u64,
}

impl StoredGrant {
    fn has_scope(&self, scope: Scope) -> bool {
        match scope {
            Scope::Metadata => self.can_metadata,
            Scope::Status => self.can_status,
        }
    }

    fn scopes(&self) -> Vec<Scope> {
        ordered_scopes(self.can_metadata, self.can_status)
    }

    fn validate_basic(&self, now: u64) -> Result<(), GrantError> {
        if self.version != PROTOCOL_SNAPSHOT_VERSION
            || !is_valid_public_id(&self.grant_id)
            || !is_valid_public_id(&self.task_ref)
            || self.workspace_db.is_empty()
            || self.workspace_db.len() > 32 * 1024
            || self.workspace_db.contains('\0')
            || !is_valid_owner(&self.owner_task_id)
            || !is_valid_run_id(&self.run_id)
            || self.owner_created_at.is_empty()
            || self.owner_created_at.len() > MAX_OWNER_CREATED_AT_BYTES
            || self.owner_created_at.contains('\0')
            || !is_valid_sha256_hex(&self.spec_sha256)
            || (!self.can_metadata && !self.can_status)
            || self.created_at == 0
            || self.expires_at <= self.created_at
            || self.expires_at <= now
        {
            return Err(GrantError::Unauthorized);
        }
        Ok(())
    }

    fn validate(&self, workspace_db: &str, now: u64) -> Result<(), GrantError> {
        self.validate_basic(now)?;
        if self.workspace_db != workspace_db {
            return Err(GrantError::Unauthorized);
        }
        Ok(())
    }
}

const GRANT_SELECT_SQL: &str = "SELECT grant_id, task_ref, version, workspace_db, owner_task_id,
    run_id, owner_created_at, spec_sha256, can_metadata, can_status, created_at, expires_at
    FROM grants WHERE token_hash = ?1";

fn fetch_grant_by_hash(
    conn: &Connection,
    token_hash: &str,
) -> rusqlite::Result<Option<StoredGrant>> {
    conn.query_row(GRANT_SELECT_SQL, [token_hash], row_to_grant)
        .optional()
}

fn row_to_grant(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredGrant> {
    let version: i64 = row.get(2)?;
    let version = u32::try_from(version).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let can_metadata = match row.get::<_, i64>(8)? {
        1 => true,
        0 => false,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    let can_status = match row.get::<_, i64>(9)? {
        1 => true,
        0 => false,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    let created_at: i64 = row.get(10)?;
    let expires_at: i64 = row.get(11)?;
    if created_at <= 0 || expires_at <= created_at {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(StoredGrant {
        grant_id: row.get(0)?,
        task_ref: row.get(1)?,
        version,
        workspace_db: row.get(3)?,
        owner_task_id: row.get(4)?,
        run_id: row.get(5)?,
        owner_created_at: row.get(6)?,
        spec_sha256: row.get(7)?,
        can_metadata,
        can_status,
        created_at: created_at as u64,
        expires_at: expires_at as u64,
    })
}

fn same_binding(left: &StoredGrant, right: &StoredGrant) -> bool {
    left.grant_id == right.grant_id
        && left.task_ref == right.task_ref
        && left.version == right.version
        && left.workspace_db == right.workspace_db
        && left.owner_task_id == right.owner_task_id
        && left.run_id == right.run_id
        && left.owner_created_at == right.owner_created_at
        && left.spec_sha256 == right.spec_sha256
        && left.can_metadata == right.can_metadata
        && left.can_status == right.can_status
        && left.created_at == right.created_at
        && left.expires_at == right.expires_at
}

fn validate_scopes(scopes: &[Scope]) -> Result<(bool, bool), GrantError> {
    if scopes.is_empty() || scopes.len() > 2 {
        return Err(GrantError::InvalidArgument);
    }
    let mut can_metadata = false;
    let mut can_status = false;
    for scope in scopes {
        match scope {
            Scope::Metadata => {
                if can_metadata {
                    return Err(GrantError::InvalidArgument);
                }
                can_metadata = true;
            }
            Scope::Status => {
                if can_status {
                    return Err(GrantError::InvalidArgument);
                }
                can_status = true;
            }
        }
    }
    Ok((can_metadata, can_status))
}

fn ordered_scopes(can_metadata: bool, can_status: bool) -> Vec<Scope> {
    let mut scopes = Vec::with_capacity(2);
    if can_metadata {
        scopes.push(Scope::Metadata);
    }
    if can_status {
        scopes.push(Scope::Status);
    }
    scopes
}

fn generate_token() -> String {
    let first = Uuid::new_v4().simple().to_string();
    let second = Uuid::new_v4().simple().to_string();
    format!("{first}{second}")
}

fn open_read_only(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.execute_batch("PRAGMA query_only = ON;")?;
    Ok(conn)
}

fn validate_source_paths(ordinary_db: &Path, workspace_db: &Path) -> Result<(), GrantError> {
    check_plain_chain(ordinary_db, false)?;
    check_plain_chain(workspace_db, false)?;
    Ok(())
}

fn check_existing_plain(path: &Path, want_dir: bool) -> Result<(), GrantError> {
    let meta = fs::symlink_metadata(path).map_err(|_| GrantError::InvalidPath)?;
    if !is_plain_metadata(&meta, want_dir) {
        return Err(GrantError::InvalidPath);
    }
    Ok(())
}

fn is_plain_metadata(meta: &fs::Metadata, want_dir: bool) -> bool {
    if meta.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    if want_dir {
        meta.is_dir()
    } else {
        meta.is_file()
    }
}

fn check_plain_chain(path: &Path, final_is_dir: bool) -> Result<(), GrantError> {
    if !path.is_absolute() {
        return Err(GrantError::InvalidPath);
    }
    let normal_count = path
        .components()
        .filter(|component| matches!(component, Component::Normal(_)))
        .count();
    if normal_count == 0 {
        return Err(GrantError::InvalidPath);
    }
    let mut current = PathBuf::new();
    let mut seen_normal = 0usize;
    for component in path.components() {
        match component {
            Component::Prefix(_) => current.push(component.as_os_str()),
            Component::RootDir => {
                current.push(component.as_os_str());
                check_existing_plain(&current, true)?;
            }
            Component::Normal(segment) => {
                let Some(text) = segment.to_str() else {
                    return Err(GrantError::InvalidPath);
                };
                if text.is_empty() || text.contains('\0') {
                    return Err(GrantError::InvalidPath);
                }
                seen_normal += 1;
                current.push(segment);
                let want_dir = if seen_normal == normal_count {
                    final_is_dir
                } else {
                    true
                };
                check_existing_plain(&current, want_dir)?;
            }
            _ => return Err(GrantError::InvalidPath),
        }
    }
    Ok(())
}

fn sha256_hex(parts: &[&[u8]]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    let digest = hasher.finalize();
    hex_encode(&digest)
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn hash_token(token: &str) -> String {
    sha256_hex(&[b"opensilk-mcp-local-grant-token-v1\0", token.as_bytes()])
}

fn spec_fingerprint(owner: &str, run_id: &str, spec: &[u8]) -> String {
    sha256_hex(&[
        b"opensilk-mcp-local-grant-spec-v1\0",
        owner.as_bytes(),
        b"\0",
        run_id.as_bytes(),
        b"\0",
        spec,
    ])
}

fn is_opaque_id(value: &str, max_bytes: usize) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > max_bytes {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
}

fn is_valid_owner(value: &str) -> bool {
    is_opaque_id(value, MAX_OWNER_BYTES)
}

fn is_valid_public_id(value: &str) -> bool {
    is_opaque_id(value, MAX_PUBLIC_ID_BYTES)
}

fn is_lower_hex(value: &str, expected_len: usize) -> bool {
    value.len() == expected_len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_valid_run_id(value: &str) -> bool {
    is_lower_hex(value, 32)
}

fn is_valid_token(value: &str) -> bool {
    is_lower_hex(value, 64)
}

fn is_valid_sha256_hex(value: &str) -> bool {
    is_lower_hex(value, 64)
}