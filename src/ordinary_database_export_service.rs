//! R120-E1 native-host control plane for scheduled ingestion into MySQL or
//! PostgreSQL business databases.
//!
//! This module is intentionally not wired into `lib.rs`, `main.rs`, the
//! scheduler, or the UI yet. The native local host owns this service and its
//! [`SecretVault`]; no frontend row data, SQL, or arbitrary files are accepted.
//! The sidecar SQLite database lives in a fixed app-private directory separate
//! from the ordinary task store, persists only redacted configuration fields
//! with a random `secretRef` plus job identifiers/digest plans, and never holds
//! a DSN, password, username, connection target, TLS CA path, or private key.
//! The credential bundle is stored only in the injected [`SecretVault`].
//!
//! Flow: validated configuration revisions (disabled by default) -> preview
//! from the real read-only completed snapshot with a one-time in-memory review
//! token -> explicit approval bound to token, target, config revision, and
//! source digest -> queued job -> atomic claim on an app-visible tick ->
//! re-read source and re-compare approval binding -> real transport execution
//! through the existing strict-TLS whole-run transaction entries.

use crate::ordinary_database_export_plan::{
    ContractError, DatabaseEngine, DatabaseExportConfig, MAX_COLUMNS, build_export_plan,
    load_completed_snapshot,
};
use crate::ordinary_database_export_recurring as recurring;
use crate::ordinary_database_export_transport::{
    self as transport, DriverTargetInput, RunApproval, RunApprovalRequest, RunOutcome,
    TransportError,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

const SIDECAR_FILE: &str = "export-service.sqlite";
const SERVICE_CONNECTION_REF: &str = "opensilk-service-v1";
const SERVICE_MAX_ROWS_PER_BATCH: u32 = 500;
const SERVICE_MAX_BYTES_PER_BATCH: u64 = 1_048_576;
const DEFAULT_EXECUTION_TIMEOUT_MS: u64 = 60_000;
const MAX_EXECUTION_TIMEOUT_MS: u64 = 600_000;
const MAX_PENDING_REVIEWS: usize = 32;
const MAX_BUNDLE_BYTES: usize = 2_400;
const MAX_CA_FILE_BYTES: u64 = 1_048_576;

const CONFIG_TABLE: &str = "os_export_config";
const JOB_TABLE: &str = "os_export_job";

const SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS os_export_config (
    config_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    engine TEXT NOT NULL CHECK (engine IN ('mysql', 'postgresql')),
    source_task_id TEXT NOT NULL,
    source_run_id TEXT NOT NULL,
    mapping_json TEXT NOT NULL,
    secret_ref TEXT NOT NULL,
    host_hint TEXT NOT NULL,
    user_hint TEXT NOT NULL,
    tls_ca_configured INTEGER NOT NULL CHECK (tls_ca_configured IN (0, 1)),
    created_ms INTEGER NOT NULL,
    PRIMARY KEY (config_id, revision)
);
CREATE TABLE IF NOT EXISTS os_export_job (
    job_id TEXT PRIMARY KEY,
    config_id TEXT NOT NULL,
    config_revision INTEGER NOT NULL,
    engine TEXT NOT NULL CHECK (engine IN ('mysql', 'postgresql')),
    source_task_id TEXT NOT NULL,
    source_run_id TEXT NOT NULL,
    plan_digest TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    batch_key TEXT NOT NULL,
    total_rows INTEGER NOT NULL,
    due_at_ms INTEGER NOT NULL,
    approval_expires_at_ms INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'saved', 'already', 'conflict', 'failed', 'stopped', 'unknown', 'missed')),
    created_ms INTEGER NOT NULL,
    started_ms INTEGER,
    finished_ms INTEGER,
    outcome_code TEXT NOT NULL DEFAULT '',
    CHECK (length(plan_digest) = 64 AND length(payload_digest) = 64 AND length(batch_key) = 64)
);
CREATE INDEX IF NOT EXISTS os_export_job_due_idx ON os_export_job(state, due_at_ms);
CREATE TABLE IF NOT EXISTS os_recurring_grant (
    grant_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    config_id TEXT NOT NULL,
    config_revision INTEGER NOT NULL,
    engine TEXT NOT NULL CHECK (engine IN ('mysql', 'postgresql')),
    source_engine TEXT NOT NULL CHECK (source_engine IN ('scrapy', 'playwright')),
    target_digest TEXT NOT NULL,
    mapping_digest TEXT NOT NULL,
    schedule_generation INTEGER NOT NULL,
    schedule_revision_digest TEXT NOT NULL,
    schedule_spec_digest TEXT NOT NULL,
    task_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'disabled', 'stopped')),
    reason TEXT NOT NULL DEFAULT '',
    approved_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL,
    changed_ms INTEGER NOT NULL,
    CHECK (length(target_digest) = 64 AND length(mapping_digest) = 64
        AND length(schedule_revision_digest) = 64 AND length(schedule_spec_digest) = 64
        AND length(task_digest) = 64)
);
CREATE INDEX IF NOT EXISTS os_recurring_grant_owner_idx ON os_recurring_grant(owner, approved_ms DESC);
CREATE TABLE IF NOT EXISTS os_recurring_occurrence (
    owner TEXT NOT NULL,
    generation INTEGER NOT NULL,
    slot INTEGER NOT NULL,
    run_id TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    job_id TEXT NOT NULL UNIQUE,
    config_id TEXT NOT NULL,
    config_revision INTEGER NOT NULL,
    engine TEXT NOT NULL CHECK (engine IN ('mysql', 'postgresql')),
    plan_digest TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    batch_key TEXT NOT NULL,
    source_digest TEXT NOT NULL,
    total_rows INTEGER NOT NULL,
    created_ms INTEGER NOT NULL,
    PRIMARY KEY (owner, generation, slot, run_id),
    CHECK (length(plan_digest) = 64 AND length(payload_digest) = 64
        AND length(batch_key) = 64 AND length(source_digest) = 64)
);
CREATE INDEX IF NOT EXISTS os_recurring_occurrence_grant_idx ON os_recurring_occurrence(grant_id);
";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServiceError {
    code: &'static str,
    detail: &'static str,
}

impl ServiceError {
    pub const fn new(code: &'static str, detail: &'static str) -> Self {
        Self { code, detail }
    }

    pub const fn code(self) -> &'static str {
        self.code
    }

    pub const fn detail(self) -> &'static str {
        self.detail
    }
}

impl fmt::Display for ServiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)
    }
}

impl std::error::Error for ServiceError {}

impl From<ContractError> for ServiceError {
    fn from(error: ContractError) -> Self {
        Self {
            code: error.code(),
            detail: error.detail(),
        }
    }
}

impl From<TransportError> for ServiceError {
    fn from(error: TransportError) -> Self {
        Self {
            code: error.code(),
            detail: error.detail(),
        }
    }
}

fn err(code: &'static str, detail: &'static str) -> ServiceError {
    ServiceError::new(code, detail)
}

struct TimeoutState {
    stopped: bool,
    waker: Option<Waker>,
}

struct TimeoutWatchdog {
    state: Arc<(Mutex<TimeoutState>, Condvar)>,
}

impl Drop for TimeoutWatchdog {
    fn drop(&mut self) {
        let (lock, condvar) = &*self.state;
        let mut guard = lock.lock().unwrap_or_else(|error| error.into_inner());
        guard.stopped = true;
        condvar.notify_all();
    }
}

struct TimeoutFuture<F> {
    future: Pin<Box<F>>,
    deadline: Instant,
    state: Arc<(Mutex<TimeoutState>, Condvar)>,
    armed: bool,
    _watchdog: TimeoutWatchdog,
}

impl<F: Future> Future for TimeoutFuture<F> {
    type Output = Result<F::Output, ()>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.get_mut();
        if Instant::now() >= this.deadline {
            return Poll::Ready(Err(()));
        }
        {
            let (lock, _) = &*this.state;
            let mut guard = lock.lock().unwrap_or_else(|error| error.into_inner());
            guard.waker = Some(cx.waker().clone());
        }
        if !this.armed {
            this.armed = true;
            let state = Arc::clone(&this.state);
            let deadline = this.deadline;
            std::thread::spawn(move || {
                let (lock, condvar) = &*state;
                let mut guard = lock.lock().unwrap_or_else(|error| error.into_inner());
                loop {
                    if guard.stopped {
                        return;
                    }
                    let now = Instant::now();
                    if now >= deadline {
                        break;
                    }
                    let (next, wait) = condvar
                        .wait_timeout(guard, deadline - now)
                        .unwrap_or_else(|error| error.into_inner());
                    guard = next;
                    if wait.timed_out() {
                        break;
                    }
                }
                let waker = guard.waker.take();
                drop(guard);
                if let Some(waker) = waker {
                    waker.wake();
                }
            });
        }
        match this.future.as_mut().poll(cx) {
            Poll::Ready(value) => Poll::Ready(Ok(value)),
            Poll::Pending => {
                if Instant::now() >= this.deadline {
                    Poll::Ready(Err(()))
                } else {
                    Poll::Pending
                }
            }
        }
    }
}

/// Executor-independent timeout: a small watchdog thread wakes the stored
/// waker at the deadline, and dropping the future stops the thread early.
async fn with_timeout<F: Future>(future: F, timeout: Duration) -> Result<F::Output, ()> {
    let state = Arc::new((
        Mutex::new(TimeoutState {
            stopped: false,
            waker: None,
        }),
        Condvar::new(),
    ));
    TimeoutFuture {
        future: Box::pin(future),
        deadline: Instant::now() + timeout,
        state: Arc::clone(&state),
        armed: false,
        _watchdog: TimeoutWatchdog { state },
    }
    .await
}

fn sidecar_unavailable() -> ServiceError {
    err("sidecar-unavailable", "export service sidecar database is unavailable")
}

fn sidecar_write_failed() -> ServiceError {
    err("sidecar-write-failed", "export service sidecar update failed")
}

fn sidecar_invalid() -> ServiceError {
    err("sidecar-invalid", "export service sidecar row is invalid")
}

/// Injectable secret store. The future Windows `secret_vault` wiring adapts
/// `set_secret/get_secret/delete_secret` behind this trait; the service never
/// writes the returned secret anywhere else.
pub trait SecretVault: Send + Sync {
    fn set_secret(&self, secret_ref: &str, secret: &str) -> Result<(), ServiceError>;
    fn get_secret(&self, secret_ref: &str) -> Result<Option<String>, ServiceError>;
    fn delete_secret(&self, secret_ref: &str) -> Result<(), ServiceError>;
}

/// Exact execution context passed to the native backend. It contains the
/// in-memory password only inside `input` and has no Debug output.
pub struct ServiceExecution<'a> {
    pub plan: &'a crate::ordinary_database_export_plan::PreparedExport,
    pub input: &'a DriverTargetInput,
    pub approval: &'a RunApproval,
    pub stop: &'a AtomicBool,
}

pub trait ExportBackend: Send + Sync {
    fn execute<'a>(
        &'a self,
        task: ServiceExecution<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<RunOutcome, TransportError>> + 'a>>;
    fn preflight<'a>(
        &'a self,
        plan: &'a crate::ordinary_database_export_plan::PreparedExport,
        input: &'a DriverTargetInput,
    ) -> Pin<Box<dyn Future<Output = Result<(), TransportError>> + 'a>>;
}

/// Production backend: strict-TLS read-only preflight and the existing
/// single-transaction whole-run entries. No retry loop lives here.
#[derive(Debug, Default, Clone, Copy)]
pub struct RealExportBackend;

impl ExportBackend for RealExportBackend {
    fn execute<'a>(
        &'a self,
        task: ServiceExecution<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<RunOutcome, TransportError>> + 'a>> {
        Box::pin(async move {
            match task.plan.engine() {
                DatabaseEngine::MySql => {
                    transport::execute_mysql_service_run(
                        task.plan,
                        task.input,
                        task.approval,
                        task.stop,
                    )
                    .await
                }
                DatabaseEngine::PostgreSql => {
                    transport::execute_postgres_service_run(
                        task.plan,
                        task.input,
                        task.approval,
                        task.stop,
                    )
                    .await
                }
            }
        })
    }

    fn preflight<'a>(
        &'a self,
        plan: &'a crate::ordinary_database_export_plan::PreparedExport,
        input: &'a DriverTargetInput,
    ) -> Pin<Box<dyn Future<Output = Result<(), TransportError>> + 'a>> {
        Box::pin(async move {
            match plan.engine() {
                DatabaseEngine::MySql => {
                    transport::preflight_service_mysql_target(plan, input).await
                }
                DatabaseEngine::PostgreSql => {
                    transport::preflight_service_postgres_target(plan, input).await
                }
            }
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColumnDraft {
    pub source: String,
    pub target: String,
    pub nullable: bool,
}

impl ColumnDraft {
    pub fn new(source: &str, target: &str, nullable: bool) -> Self {
        Self {
            source: source.to_owned(),
            target: target.to_owned(),
            nullable,
        }
    }
}

#[derive(Clone)]
pub struct ConfigDraft {
    pub engine: DatabaseEngine,
    pub source_task_id: String,
    pub source_run_id: String,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub schema: String,
    pub table: String,
    pub username: String,
    pub password: String,
    pub ssl_ca_path: String,
    pub columns: Vec<ColumnDraft>,
}

impl fmt::Debug for ConfigDraft {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConfigDraft")
            .field("engine", &self.engine)
            .field("source_task_id", &self.source_task_id)
            .field("source_run_id", &self.source_run_id)
            .field("host", &"<redacted>")
            .field("port", &self.port)
            .field("database", &"<redacted>")
            .field("schema", &"<redacted>")
            .field("table", &"<redacted>")
            .field("username", &"<redacted>")
            .field("password", &"<redacted>")
            .field("ssl_ca_path", &"<redacted>")
            .field("columns", &self.columns)
            .finish()
    }
}

#[derive(Clone)]
struct CredentialBundle {
    engine: DatabaseEngine,
    host: String,
    port: u16,
    database: String,
    schema: String,
    table: String,
    username: String,
    password: String,
    ssl_ca_path: String,
    ssl_ca_digest: String,
}

impl fmt::Debug for CredentialBundle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("CredentialBundle(<redacted>)")
    }
}

fn bundle_from_draft(draft: &ConfigDraft) -> Result<CredentialBundle, ServiceError> {
    let ssl_ca_digest = validate_ssl_ca_file(&draft.ssl_ca_path)?;
    Ok(CredentialBundle {
        engine: draft.engine,
        host: draft.host.clone(),
        port: draft.port,
        database: draft.database.clone(),
        schema: draft.schema.clone(),
        table: draft.table.clone(),
        username: draft.username.clone(),
        password: draft.password.clone(),
        ssl_ca_path: draft.ssl_ca_path.clone(),
        ssl_ca_digest,
    })
}

fn encode_bundle(bundle: &CredentialBundle) -> Result<String, ServiceError> {
    let value = json!({
        "version": 1,
        "engine": bundle.engine.as_str(),
        "host": &bundle.host,
        "port": bundle.port,
        "database": &bundle.database,
        "schema": &bundle.schema,
        "table": &bundle.table,
        "username": &bundle.username,
        "password": &bundle.password,
        "sslCaPath": &bundle.ssl_ca_path,
        "sslCaDigest": &bundle.ssl_ca_digest,
    });
    let encoded = serde_json::to_string(&value).map_err(|_| {
        err("credential-invalid", "credential bundle could not be encoded")
    })?;
    if encoded.len() > MAX_BUNDLE_BYTES {
        return Err(err(
            "credential-too-large",
            "credential bundle exceeds the vault size limit",
        ));
    }
    Ok(encoded)
}

fn bundle_str(object: &serde_json::Map<String, Value>, key: &str) -> Result<String, ServiceError> {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| err("credential-invalid", "stored credential bundle has an invalid field"))
}

fn decode_bundle(raw: &str) -> Result<CredentialBundle, ServiceError> {
    const FIELDS: [&str; 11] = [
        "version",
        "engine",
        "host",
        "port",
        "database",
        "schema",
        "table",
        "username",
        "password",
        "sslCaPath",
        "sslCaDigest",
    ];
    let value: Value = serde_json::from_str(raw)
        .map_err(|_| err("credential-invalid", "stored credential bundle is not valid JSON"))?;
    let object = value
        .as_object()
        .ok_or_else(|| err("credential-invalid", "stored credential bundle must be an object"))?;
    if object.len() != FIELDS.len() || object.keys().any(|key| !FIELDS.contains(&key.as_str())) {
        return Err(err(
            "credential-invalid",
            "stored credential bundle has an unexpected shape",
        ));
    }
    if object.get("version").and_then(Value::as_u64) != Some(1) {
        return Err(err(
            "credential-invalid",
            "stored credential bundle version is not supported",
        ));
    }
    let engine = match object.get("engine").and_then(Value::as_str) {
        Some("mysql") => DatabaseEngine::MySql,
        Some("postgresql") => DatabaseEngine::PostgreSql,
        _ => {
            return Err(err(
                "credential-invalid",
                "stored credential bundle engine is not supported",
            ));
        }
    };
    let port = object
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|value| u16::try_from(value).ok())
        .filter(|value| *value != 0)
        .ok_or_else(|| err("credential-invalid", "stored credential bundle port is invalid"))?;
    let bundle = CredentialBundle {
        engine,
        host: bundle_str(object, "host")?,
        port,
        database: bundle_str(object, "database")?,
        schema: bundle_str(object, "schema")?,
        table: bundle_str(object, "table")?,
        username: bundle_str(object, "username")?,
        password: bundle_str(object, "password")?,
        ssl_ca_path: bundle_str(object, "sslCaPath")?,
        ssl_ca_digest: bundle_str(object, "sslCaDigest")?,
    };
    validate_bundle(&bundle)?;
    Ok(bundle)
}

fn validate_password(password: &str) -> Result<(), ServiceError> {
    if password.is_empty() || password.len() > 8_192 || password.as_bytes().contains(&0) {
        return Err(err(
            "invalid-password",
            "password is empty, too long, or contains NUL",
        ));
    }
    Ok(())
}

fn validate_bundle(bundle: &CredentialBundle) -> Result<(), ServiceError> {
    transport::validate_service_target_fields(
        &bundle.host,
        bundle.port,
        &bundle.database,
        &bundle.schema,
        &bundle.table,
        &bundle.username,
        &bundle.ssl_ca_path,
    )
    .map_err(ServiceError::from)?;
    validate_password(&bundle.password)?;
    if !valid_hex64(&bundle.ssl_ca_digest) {
        return Err(err(
            "credential-invalid",
            "stored credential bundle has an invalid CA digest",
        ));
    }
    validate_ssl_ca_file_unchanged(&bundle.ssl_ca_path, &bundle.ssl_ca_digest)?;
    Ok(())
}

/// Validate a user-selected TLS CA file and return its SHA-256 digest. Only
/// absolute regular `.pem`/`.crt` files containing certificate PEM blocks and
/// no private-key material are accepted.
pub fn validate_ssl_ca_file(path: &str) -> Result<String, ServiceError> {
    let candidate = Path::new(path);
    let extension_ok = candidate
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| matches!(value.to_ascii_lowercase().as_str(), "pem" | "crt"))
        .unwrap_or(false);
    if !candidate.is_absolute() || !extension_ok {
        return Err(err(
            "target-ssl-ca-invalid",
            "TLS CA path must be an absolute PEM or CRT certificate path",
        ));
    }
    let metadata = fs::symlink_metadata(candidate)
        .map_err(|_| err("target-ssl-ca-invalid", "TLS CA file is unavailable"))?;
    if metadata.file_type().is_symlink()
        || is_reparse_point(&metadata)
        || !metadata.is_file()
        || metadata.len() == 0
        || metadata.len() > MAX_CA_FILE_BYTES
    {
        return Err(err(
            "target-ssl-ca-invalid",
            "TLS CA file must be a regular non-reparse certificate file",
        ));
    }
    let bytes = fs::read(candidate)
        .map_err(|_| err("target-ssl-ca-invalid", "TLS CA file is unavailable"))?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_CA_FILE_BYTES || bytes.contains(&0) {
        return Err(err(
            "target-ssl-ca-invalid",
            "TLS CA file is empty or contains binary data",
        ));
    }
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| err("target-ssl-ca-invalid", "TLS CA file must be UTF-8 PEM text"))?;
    if text.to_ascii_uppercase().contains("PRIVATE KEY") {
        return Err(err(
            "target-ssl-ca-private-key",
            "TLS CA file must not contain private key material",
        ));
    }
    if !text.contains("-----BEGIN CERTIFICATE-----")
        || !text.contains("-----END CERTIFICATE-----")
    {
        return Err(err(
            "target-ssl-ca-invalid",
            "TLS CA file must contain a PEM certificate block",
        ));
    }
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let digest = hasher.finalize();
    let mut output = String::with_capacity(64);
    for byte in digest {
        use fmt::Write as _;
        let _ = write!(&mut output, "{byte:02x}");
    }
    Ok(output)
}

pub fn validate_ssl_ca_file_unchanged(
    path: &str,
    expected_digest: &str,
) -> Result<(), ServiceError> {
    let digest = validate_ssl_ca_file(path)?;
    if !digest.eq_ignore_ascii_case(expected_digest) {
        return Err(err(
            "target-ssl-ca-changed",
            "TLS CA file changed after it was selected or configured",
        ));
    }
    Ok(())
}

fn validate_ca_file(path: &str) -> Result<(), ServiceError> {
    validate_ssl_ca_file(path).map(|_| ())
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

fn validate_source_id(value: &str) -> bool {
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
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn valid_review_token(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_hex_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_secret_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b'/'))
}

fn validate_time(now_ms: i64) -> Result<(), ServiceError> {
    if now_ms <= 0 {
        return Err(err(
            "invalid-time",
            "timestamp must be a positive epoch millisecond value",
        ));
    }
    Ok(())
}

fn mask_hint(value: &str) -> String {
    let mut chars = value.chars();
    let first = chars.next();
    match (first, chars.next()) {
        (Some(first), Some(_)) => format!("{first}***"),
        _ => "***".to_owned(),
    }
}

fn parse_engine(value: &str) -> Result<DatabaseEngine, ServiceError> {
    match value {
        "mysql" => Ok(DatabaseEngine::MySql),
        "postgresql" => Ok(DatabaseEngine::PostgreSql),
        _ => Err(sidecar_invalid()),
    }
}

fn random_bytes(out: &mut [u8]) -> Result<(), ServiceError> {
    #[cfg(windows)]
    {
        #[link(name = "bcrypt")]
        unsafe extern "system" {
            fn BCryptGenRandom(
                algorithm: *mut core::ffi::c_void,
                buffer: *mut u8,
                length: u32,
                flags: u32,
            ) -> i32;
        }
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        let status = unsafe {
            BCryptGenRandom(
                core::ptr::null_mut(),
                out.as_mut_ptr(),
                out.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            return Err(err(
                "random-unavailable",
                "operating system random source failed",
            ));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        use std::io::Read;
        let mut file = fs::File::open("/dev/urandom")
            .map_err(|_| err("random-unavailable", "operating system random source failed"))?;
        file.read_exact(out)
            .map_err(|_| err("random-unavailable", "operating system random source failed"))?;
        Ok(())
    }
}

pub(crate) fn random_hex(byte_count: usize) -> Result<String, ServiceError> {
    let mut bytes = vec![0u8; byte_count];
    random_bytes(&mut bytes)?;
    let mut output = String::with_capacity(byte_count * 2);
    for byte in bytes {
        use fmt::Write as _;
        let _ = write!(&mut output, "{byte:02x}");
    }
    Ok(output)
}

struct FieldHasher(Sha256);

impl FieldHasher {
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

    fn u64(&mut self, value: u64) {
        self.0.update(value.to_be_bytes());
    }

    fn finish_hex(self) -> String {
        let digest = self.0.finalize();
        let mut output = String::with_capacity(64);
        for byte in digest {
            use fmt::Write as _;
            let _ = write!(&mut output, "{byte:02x}");
        }
        output
    }
}

fn encode_mapping(columns: &[ColumnDraft]) -> Result<String, ServiceError> {
    let values = columns
        .iter()
        .map(|column| {
            json!({
                "source": &column.source,
                "target": &column.target,
                "nullable": column.nullable,
            })
        })
        .collect::<Vec<_>>();
    serde_json::to_string(&Value::Array(values))
        .map_err(|_| err("invalid-config-json", "column mapping could not be encoded"))
}

fn decode_mapping(raw: &str) -> Result<Vec<ColumnDraft>, ServiceError> {
    let invalid = || sidecar_invalid();
    let value: Value = serde_json::from_str(raw).map_err(|_| invalid())?;
    let array = value.as_array().ok_or_else(invalid)?;
    if array.is_empty() || array.len() > MAX_COLUMNS {
        return Err(invalid());
    }
    let mut columns = Vec::with_capacity(array.len());
    for item in array {
        let object = item.as_object().ok_or_else(invalid)?;
        if object.len() != 3
            || !["source", "target", "nullable"]
                .iter()
                .all(|key| object.contains_key(*key))
        {
            return Err(invalid());
        }
        let source = object
            .get("source")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let target = object
            .get("target")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let nullable = object
            .get("nullable")
            .and_then(Value::as_bool)
            .ok_or_else(invalid)?;
        if source.is_empty()
            || source.len() > 256
            || source.trim().is_empty()
            || source.chars().any(char::is_control)
        {
            return Err(invalid());
        }
        columns.push(ColumnDraft {
            source: source.to_owned(),
            target: target.to_owned(),
            nullable,
        });
    }
    Ok(columns)
}

fn build_export_config(
    engine: DatabaseEngine,
    schema: &str,
    table: &str,
    columns: &[ColumnDraft],
) -> Result<DatabaseExportConfig, ServiceError> {
    let columns_json = columns
        .iter()
        .map(|column| {
            json!({
                "source": &column.source,
                "target": &column.target,
                "type": "text",
                "nullable": column.nullable,
            })
        })
        .collect::<Vec<_>>();
    let value = json!({
        "version": 1,
        "engine": engine.as_str(),
        "connectionRef": SERVICE_CONNECTION_REF,
        "schema": schema,
        "table": table,
        "columns": columns_json,
        "maxRowsPerBatch": SERVICE_MAX_ROWS_PER_BATCH,
        "maxBytesPerBatch": SERVICE_MAX_BYTES_PER_BATCH,
        "emptySource": "reject",
    });
    let text = serde_json::to_string(&value)
        .map_err(|_| err("invalid-config-json", "configuration could not be encoded"))?;
    DatabaseExportConfig::from_json(&text).map_err(ServiceError::from)
}

fn validate_draft(draft: &ConfigDraft) -> Result<(), ServiceError> {
    if !validate_source_id(&draft.source_task_id) || !validate_source_id(&draft.source_run_id) {
        return Err(err(
            "source-identity-invalid",
            "source task and run identifiers are invalid",
        ));
    }
    transport::validate_service_target_fields(
        &draft.host,
        draft.port,
        &draft.database,
        &draft.schema,
        &draft.table,
        &draft.username,
        &draft.ssl_ca_path,
    )
    .map_err(ServiceError::from)?;
    validate_password(&draft.password)?;
    validate_ca_file(&draft.ssl_ca_path)?;
    if draft.columns.is_empty() || draft.columns.len() > MAX_COLUMNS {
        return Err(err(
            "invalid-column-count",
            "mapping must contain between 1 and the supported maximum columns",
        ));
    }
    let _ = build_export_config(draft.engine, &draft.schema, &draft.table, &draft.columns)?;
    Ok(())
}

fn build_driver_input(bundle: &CredentialBundle) -> DriverTargetInput {
    DriverTargetInput::new(
        &bundle.host,
        bundle.port,
        &bundle.database,
        Some(&bundle.schema),
        &bundle.table,
        &bundle.username,
        &bundle.password,
    )
    .with_ssl_ca(&bundle.ssl_ca_path)
}

fn target_digest(
    config_id: &str,
    revision: u64,
    bundle: &CredentialBundle,
    columns: &[ColumnDraft],
) -> String {
    let mut hasher = FieldHasher::new(b"opensilk-r120e1-target-v1");
    hasher.text(config_id);
    hasher.u64(revision);
    hasher.text(bundle.engine.as_str());
    hasher.text(&bundle.host);
    hasher.u64(u64::from(bundle.port));
    hasher.text(&bundle.database);
    hasher.text(&bundle.schema);
    hasher.text(&bundle.table);
    hasher.text(&bundle.username);
    hasher.text(&bundle.ssl_ca_path);
    hasher.u64(columns.len() as u64);
    for column in columns {
        hasher.text(&column.source);
        hasher.text(&column.target);
        hasher.u64(u64::from(column.nullable));
    }
    hasher.u64(u64::from(SERVICE_MAX_ROWS_PER_BATCH));
    hasher.u64(SERVICE_MAX_BYTES_PER_BATCH);
    hasher.text("reject");
    hasher.finish_hex()
}

fn mapping_digest_of(columns: &[ColumnDraft]) -> String {
    let mut hasher = FieldHasher::new(b"opensilk-r120e4-mapping-v1");
    hasher.u64(columns.len() as u64);
    for column in columns {
        hasher.text(&column.source);
        hasher.text(&column.target);
        hasher.u64(u64::from(column.nullable));
    }
    hasher.finish_hex()
}

fn source_digest(
    prepared: &crate::ordinary_database_export_plan::PreparedExport,
    request: &RunApprovalRequest,
) -> String {
    let mut hasher = FieldHasher::new(b"opensilk-r120e1-source-v1");
    hasher.text(prepared.source().task_id());
    hasher.text(prepared.source().run_id());
    hasher.text(&prepared.plan_digest().to_hex());
    hasher.text(request.payload_digest());
    hasher.text(request.batch_key());
    hasher.u64(prepared.total_rows() as u64);
    hasher.u64(prepared.batches().len() as u64);
    hasher.finish_hex()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigView {
    config_id: String,
    revision: u64,
    enabled: bool,
    engine: String,
    source_task_id: String,
    source_run_id: String,
    columns: Vec<ColumnDraft>,
    host_hint: String,
    username_hint: String,
    tls_ca_configured: bool,
    created_ms: i64,
}

impl ConfigView {
    pub fn config_id(&self) -> &str {
        &self.config_id
    }

    pub const fn revision(&self) -> u64 {
        self.revision
    }

    pub const fn enabled(&self) -> bool {
        self.enabled
    }

    pub fn engine(&self) -> &str {
        &self.engine
    }

    pub fn source_task_id(&self) -> &str {
        &self.source_task_id
    }

    pub fn source_run_id(&self) -> &str {
        &self.source_run_id
    }

    pub fn columns(&self) -> &[ColumnDraft] {
        &self.columns
    }

    pub fn username_hint(&self) -> &str {
        &self.username_hint
    }

    pub fn host_hint(&self) -> &str {
        &self.host_hint
    }

    pub const fn tls_ca_configured(&self) -> bool {
        self.tls_ca_configured
    }

    pub fn to_json(&self) -> Value {
        json!({
            "configId": &self.config_id,
            "revision": self.revision,
            "enabled": self.enabled,
            "engine": &self.engine,
            "sourceTaskId": &self.source_task_id,
            "sourceRunId": &self.source_run_id,
            "columns": self.columns.iter().map(|column| json!({
                "source": &column.source,
                "target": &column.target,
                "type": "text",
                "nullable": column.nullable,
            })).collect::<Vec<_>>(),
            "hostHint": &self.host_hint,
            "usernameHint": &self.username_hint,
            "tlsCaConfigured": self.tls_ca_configured,
            "createdMs": self.created_ms,
        })
    }
}

#[derive(Clone)]
struct ConfigRow {
    config_id: String,
    revision: u64,
    enabled: bool,
    engine: DatabaseEngine,
    source_task_id: String,
    source_run_id: String,
    columns: Vec<ColumnDraft>,
    secret_ref: String,
    host_hint: String,
    user_hint: String,
    tls_ca_configured: bool,
    created_ms: i64,
}

struct RawConfigRow {
    config_id: String,
    revision: i64,
    enabled: i64,
    engine: String,
    source_task_id: String,
    source_run_id: String,
    mapping_json: String,
    secret_ref: String,
    host_hint: String,
    user_hint: String,
    tls_ca_configured: i64,
    created_ms: i64,
}

fn map_raw_config_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawConfigRow> {
    Ok(RawConfigRow {
        config_id: row.get(0)?,
        revision: row.get(1)?,
        enabled: row.get(2)?,
        engine: row.get(3)?,
        source_task_id: row.get(4)?,
        source_run_id: row.get(5)?,
        mapping_json: row.get(6)?,
        secret_ref: row.get(7)?,
        host_hint: row.get(8)?,
        user_hint: row.get(9)?,
        tls_ca_configured: row.get(10)?,
        created_ms: row.get(11)?,
    })
}

fn finish_config_row(raw: RawConfigRow) -> Result<ConfigRow, ServiceError> {
    if raw.revision <= 0
        || raw.created_ms <= 0
        || !matches!(raw.enabled, 0 | 1)
        || !matches!(raw.tls_ca_configured, 0 | 1)
        || !valid_opaque_id(&raw.config_id)
        || !validate_source_id(&raw.source_task_id)
        || !validate_source_id(&raw.source_run_id)
        || !valid_secret_ref(&raw.secret_ref)
    {
        return Err(sidecar_invalid());
    }
    let engine = parse_engine(&raw.engine)?;
    let columns = decode_mapping(&raw.mapping_json)?;
    // Validates mapping identifiers/duplicates/limits with the plan parser.
    let _ = build_export_config(engine, "s", "t", &columns)?;
    Ok(ConfigRow {
        config_id: raw.config_id,
        revision: raw.revision as u64,
        enabled: raw.enabled == 1,
        engine,
        source_task_id: raw.source_task_id,
        source_run_id: raw.source_run_id,
        columns,
        secret_ref: raw.secret_ref,
        host_hint: raw.host_hint,
        user_hint: raw.user_hint,
        tls_ca_configured: raw.tls_ca_configured == 1,
        created_ms: raw.created_ms,
    })
}

impl ConfigRow {
    fn view(&self) -> ConfigView {
        ConfigView {
            config_id: self.config_id.clone(),
            revision: self.revision,
            enabled: self.enabled,
            engine: self.engine.as_str().to_owned(),
            source_task_id: self.source_task_id.clone(),
            source_run_id: self.source_run_id.clone(),
            columns: self.columns.clone(),
            host_hint: self.host_hint.clone(),
            username_hint: self.user_hint.clone(),
            tls_ca_configured: self.tls_ca_configured,
            created_ms: self.created_ms,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobState {
    Queued,
    Running,
    Saved,
    Already,
    Conflict,
    Failed,
    Stopped,
    Unknown,
    Missed,
}

impl JobState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Saved => "saved",
            Self::Already => "already",
            Self::Conflict => "conflict",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
            Self::Unknown => "unknown",
            Self::Missed => "missed",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "queued" => Self::Queued,
            "running" => Self::Running,
            "saved" => Self::Saved,
            "already" => Self::Already,
            "conflict" => Self::Conflict,
            "failed" => Self::Failed,
            "stopped" => Self::Stopped,
            "unknown" => Self::Unknown,
            "missed" => Self::Missed,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobView {
    job_id: String,
    config_id: String,
    config_revision: u64,
    engine: String,
    source_task_id: String,
    source_run_id: String,
    plan_digest: String,
    payload_digest: String,
    batch_key: String,
    total_rows: u64,
    due_at_ms: i64,
    approval_expires_at_ms: i64,
    state: JobState,
    created_ms: i64,
    started_ms: Option<i64>,
    finished_ms: Option<i64>,
    outcome_code: String,
}

impl JobView {
    pub fn job_id(&self) -> &str {
        &self.job_id
    }

    pub fn config_id(&self) -> &str {
        &self.config_id
    }

    pub const fn config_revision(&self) -> u64 {
        self.config_revision
    }

    pub fn plan_digest(&self) -> &str {
        &self.plan_digest
    }

    pub fn payload_digest(&self) -> &str {
        &self.payload_digest
    }

    pub fn batch_key(&self) -> &str {
        &self.batch_key
    }

    pub fn engine(&self) -> &str {
        &self.engine
    }

    pub fn source_task_id(&self) -> &str {
        &self.source_task_id
    }

    pub fn source_run_id(&self) -> &str {
        &self.source_run_id
    }

    pub const fn due_at_ms(&self) -> i64 {
        self.due_at_ms
    }

    pub const fn approval_expires_at_ms(&self) -> i64 {
        self.approval_expires_at_ms
    }

    pub const fn started_ms(&self) -> Option<i64> {
        self.started_ms
    }

    pub const fn finished_ms(&self) -> Option<i64> {
        self.finished_ms
    }

    pub const fn total_rows(&self) -> u64 {
        self.total_rows
    }

    pub const fn state(&self) -> JobState {
        self.state
    }

    pub fn outcome_code(&self) -> &str {
        &self.outcome_code
    }

    pub const fn retry_same_slot_allowed(&self) -> bool {
        false
    }

    pub fn to_json(&self) -> Value {
        json!({
            "jobId": &self.job_id,
            "configId": &self.config_id,
            "configRevision": self.config_revision,
            "engine": &self.engine,
            "sourceTaskId": &self.source_task_id,
            "sourceRunId": &self.source_run_id,
            "planDigest": &self.plan_digest,
            "payloadDigest": &self.payload_digest,
            "batchKey": &self.batch_key,
            "totalRows": self.total_rows,
            "dueAtMs": self.due_at_ms,
            "approvalExpiresAtMs": self.approval_expires_at_ms,
            "state": self.state.as_str(),
            "createdMs": self.created_ms,
            "startedMs": self.started_ms,
            "finishedMs": self.finished_ms,
            "outcomeCode": &self.outcome_code,
            "retrySameSlotAllowed": false,
        })
    }
}

struct JobRow {
    job_id: String,
    config_id: String,
    config_revision: u64,
    engine: DatabaseEngine,
    source_task_id: String,
    source_run_id: String,
    plan_digest: String,
    payload_digest: String,
    batch_key: String,
    total_rows: u64,
    due_at_ms: i64,
    approval_expires_at_ms: i64,
    state: JobState,
    created_ms: i64,
    started_ms: Option<i64>,
    finished_ms: Option<i64>,
    outcome_code: String,
}

struct RawJobRow {
    job_id: String,
    config_id: String,
    config_revision: i64,
    engine: String,
    source_task_id: String,
    source_run_id: String,
    plan_digest: String,
    payload_digest: String,
    batch_key: String,
    total_rows: i64,
    due_at_ms: i64,
    approval_expires_at_ms: i64,
    state: String,
    created_ms: i64,
    started_ms: Option<i64>,
    finished_ms: Option<i64>,
    outcome_code: String,
}

fn map_raw_job_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawJobRow> {
    Ok(RawJobRow {
        job_id: row.get(0)?,
        config_id: row.get(1)?,
        config_revision: row.get(2)?,
        engine: row.get(3)?,
        source_task_id: row.get(4)?,
        source_run_id: row.get(5)?,
        plan_digest: row.get(6)?,
        payload_digest: row.get(7)?,
        batch_key: row.get(8)?,
        total_rows: row.get(9)?,
        due_at_ms: row.get(10)?,
        approval_expires_at_ms: row.get(11)?,
        state: row.get(12)?,
        created_ms: row.get(13)?,
        started_ms: row.get(14)?,
        finished_ms: row.get(15)?,
        outcome_code: row.get(16)?,
    })
}

fn valid_hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn finish_job_row(raw: RawJobRow) -> Result<JobRow, ServiceError> {
    let state = JobState::parse(&raw.state).ok_or_else(sidecar_invalid)?;
    if !valid_opaque_id(&raw.job_id)
        || !valid_opaque_id(&raw.config_id)
        || raw.config_revision <= 0
        || raw.total_rows < 0
        || raw.created_ms <= 0
        || raw.due_at_ms <= 0
        || raw.approval_expires_at_ms <= 0
        || !validate_source_id(&raw.source_task_id)
        || !validate_source_id(&raw.source_run_id)
        || !valid_hex64(&raw.plan_digest)
        || !valid_hex64(&raw.payload_digest)
        || !valid_hex64(&raw.batch_key)
    {
        return Err(sidecar_invalid());
    }
    Ok(JobRow {
        job_id: raw.job_id,
        config_id: raw.config_id,
        config_revision: raw.config_revision as u64,
        engine: parse_engine(&raw.engine)?,
        source_task_id: raw.source_task_id,
        source_run_id: raw.source_run_id,
        plan_digest: raw.plan_digest.to_ascii_lowercase(),
        payload_digest: raw.payload_digest.to_ascii_lowercase(),
        batch_key: raw.batch_key.to_ascii_lowercase(),
        total_rows: raw.total_rows as u64,
        due_at_ms: raw.due_at_ms,
        approval_expires_at_ms: raw.approval_expires_at_ms,
        state,
        created_ms: raw.created_ms,
        started_ms: raw.started_ms,
        finished_ms: raw.finished_ms,
        outcome_code: raw.outcome_code,
    })
}

impl JobRow {
    fn view(&self) -> JobView {
        JobView {
            job_id: self.job_id.clone(),
            config_id: self.config_id.clone(),
            config_revision: self.config_revision,
            engine: self.engine.as_str().to_owned(),
            source_task_id: self.source_task_id.clone(),
            source_run_id: self.source_run_id.clone(),
            plan_digest: self.plan_digest.clone(),
            payload_digest: self.payload_digest.clone(),
            batch_key: self.batch_key.clone(),
            total_rows: self.total_rows,
            due_at_ms: self.due_at_ms,
            approval_expires_at_ms: self.approval_expires_at_ms,
            state: self.state,
            created_ms: self.created_ms,
            started_ms: self.started_ms,
            finished_ms: self.finished_ms,
            outcome_code: self.outcome_code.clone(),
        }
    }
}

#[derive(Clone)]
struct PendingReview {
    config_id: String,
    config_revision: u64,
    target_digest: String,
    source_digest: String,
    plan_digest: String,
    payload_digest: String,
    batch_key: String,
    total_rows: u64,
    batch_count: u32,
    due_at_ms: i64,
    approval_expires_at_ms: i64,
    created_ms: i64,
}

struct Binding {
    engine: DatabaseEngine,
    host: String,
    port: u16,
    database: String,
    schema: String,
    table: String,
    username_hint: String,
    columns: Vec<ColumnDraft>,
    plan_digest: String,
    payload_digest: String,
    batch_key: String,
    total_rows: u64,
    batch_count: u32,
    target_digest: String,
    source_digest: String,
}

pub struct PreviewRequest {
    pub config_id: String,
    pub config_revision: u64,
    pub due_at_ms: i64,
    pub approval_expires_at_ms: i64,
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewView {
    review_token: String,
    config_id: String,
    config_revision: u64,
    engine: String,
    host: String,
    port: u16,
    database: String,
    schema: String,
    table: String,
    username_hint: String,
    columns: Vec<ColumnDraft>,
    source_task_id: String,
    source_run_id: String,
    total_rows: u64,
    batch_count: u32,
    payload_digest: String,
    plan_digest: String,
    batch_key: String,
    target_digest: String,
    source_digest: String,
    due_at_ms: i64,
    approval_expires_at_ms: i64,
    created_ms: i64,
}

impl PreviewView {
    pub fn review_token(&self) -> &str {
        &self.review_token
    }

    pub fn config_id(&self) -> &str {
        &self.config_id
    }

    pub const fn config_revision(&self) -> u64 {
        self.config_revision
    }

    pub fn engine(&self) -> &str {
        &self.engine
    }

    pub fn host(&self) -> &str {
        &self.host
    }

    pub const fn port(&self) -> u16 {
        self.port
    }

    pub fn database(&self) -> &str {
        &self.database
    }

    pub fn schema(&self) -> &str {
        &self.schema
    }

    pub fn table(&self) -> &str {
        &self.table
    }

    pub fn username_hint(&self) -> &str {
        &self.username_hint
    }

    pub const fn created_ms(&self) -> i64 {
        self.created_ms
    }

    pub fn columns(&self) -> &[ColumnDraft] {
        &self.columns
    }

    pub fn source_task_id(&self) -> &str {
        &self.source_task_id
    }

    pub fn source_run_id(&self) -> &str {
        &self.source_run_id
    }

    pub const fn total_rows(&self) -> u64 {
        self.total_rows
    }

    pub const fn batch_count(&self) -> u32 {
        self.batch_count
    }

    pub fn payload_digest(&self) -> &str {
        &self.payload_digest
    }

    pub fn plan_digest(&self) -> &str {
        &self.plan_digest
    }

    pub fn batch_key(&self) -> &str {
        &self.batch_key
    }

    pub fn target_digest(&self) -> &str {
        &self.target_digest
    }

    pub fn source_digest(&self) -> &str {
        &self.source_digest
    }

    pub const fn due_at_ms(&self) -> i64 {
        self.due_at_ms
    }

    pub const fn approval_expires_at_ms(&self) -> i64 {
        self.approval_expires_at_ms
    }

    pub fn to_json(&self) -> Value {
        json!({
            "reviewToken": &self.review_token,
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
            "sourceTaskId": &self.source_task_id,
            "sourceRunId": &self.source_run_id,
            "totalRows": self.total_rows,
            "batchCount": self.batch_count,
            "payloadDigest": &self.payload_digest,
            "planDigest": &self.plan_digest,
            "batchKey": &self.batch_key,
            "targetDigest": &self.target_digest,
            "sourceDigest": &self.source_digest,
            "dueAtMs": self.due_at_ms,
            "approvalExpiresAtMs": self.approval_expires_at_ms,
            "approvalValidUntilMs": self.approval_expires_at_ms,
            "createdMs": self.created_ms,
            "writeApproved": false,
        })
    }
}

pub struct ApproveRequest {
    pub review_token: String,
    pub config_id: String,
    pub config_revision: u64,
    pub target_digest: String,
    pub source_digest: String,
    pub due_at_ms: i64,
    pub approval_expires_at_ms: i64,
    pub now_ms: i64,
}

pub struct ConnectionTestRequest {
    pub config_id: String,
    pub config_revision: u64,
    pub confirmed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionTestReport {
    engine: String,
    schema: String,
    table: String,
    preflight_passed: bool,
    write_approved: bool,
}

impl ConnectionTestReport {
    pub const fn write_approved(&self) -> bool {
        self.write_approved
    }

    pub const fn preflight_passed(&self) -> bool {
        self.preflight_passed
    }

    pub fn to_json(&self) -> Value {
        json!({
            "engine": &self.engine,
            "schema": &self.schema,
            "table": &self.table,
            "preflightPassed": self.preflight_passed,
            "writeApproved": self.write_approved,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TickReport {
    now_ms: i64,
    processed: Vec<JobView>,
    paused: bool,
    stopped: bool,
    closed: bool,
}

impl TickReport {
    pub fn processed(&self) -> &[JobView] {
        &self.processed
    }

    pub const fn now_ms(&self) -> i64 {
        self.now_ms
    }

    pub const fn paused(&self) -> bool {
        self.paused
    }

    pub const fn stopped(&self) -> bool {
        self.stopped
    }

    pub const fn closed(&self) -> bool {
        self.closed
    }
}

#[derive(Debug, Clone)]
pub(crate) struct RecurringConfigBinding {
    pub config_id: String,
    pub config_revision: u64,
    pub engine: String,
    pub source_task_id: String,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub schema: String,
    pub table: String,
    pub username_hint: String,
    pub columns: Vec<ColumnDraft>,
    pub target_digest: String,
    pub mapping_digest: String,
}

#[derive(Debug, Clone)]
pub(crate) struct RecurringPreparedOccurrence {
    pub engine: DatabaseEngine,
    pub target_digest: String,
    pub mapping_digest: String,
    pub plan_digest: String,
    pub payload_digest: String,
    pub batch_key: String,
    pub source_digest: String,
    pub total_rows: u64,
}

#[derive(Debug, Clone)]
pub(crate) struct RecurringOccurrenceDraft {
    pub owner: String,
    pub generation: i64,
    pub slot: i64,
    pub run_id: String,
    pub grant_id: String,
    pub job_id: String,
    pub config_id: String,
    pub config_revision: u64,
    pub engine: DatabaseEngine,
    pub plan_digest: String,
    pub payload_digest: String,
    pub batch_key: String,
    pub source_digest: String,
    pub total_rows: u64,
    pub due_at_ms: i64,
    pub approval_expires_at_ms: i64,
    pub created_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RecurringEnqueueOutcome {
    Inserted,
    AlreadyRecorded,
}

#[derive(Debug, Clone)]
pub(crate) struct RecurringOccurrenceRow {
    pub owner: String,
    pub run_id: String,
    pub grant_id: String,
    pub config_id: String,
    pub config_revision: u64,
    pub engine: DatabaseEngine,
    pub plan_digest: String,
    pub payload_digest: String,
    pub batch_key: String,
    pub source_digest: String,
    pub total_rows: u64,
}

pub struct DatabaseExportService {
    ordinary_store_dir: PathBuf,
    sidecar_path: PathBuf,
    vault: Arc<dyn SecretVault>,
    backend: Arc<dyn ExportBackend>,
    timeout_ms: u64,
    pending: Mutex<HashMap<String, PendingReview>>,
    paused: AtomicBool,
    stopped: AtomicBool,
    closed: AtomicBool,
    recurring: Option<recurring::RecurringPaths>,
}

impl Drop for DatabaseExportService {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::SeqCst);
        self.stopped.store(true, Ordering::SeqCst);
    }
}

/// Fixed per-user app-private sidecar directory. Never shared with the
/// ordinary task store under the workspace.
pub fn default_sidecar_dir() -> Result<PathBuf, ServiceError> {
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or_else(|| err("service-path-invalid", "local app data directory is unavailable"))?;
        Ok(base
            .join("OpenSilk")
            .join("ordinary-database-export-service-v1"))
    }
    #[cfg(not(windows))]
    {
        let base = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .or_else(|| {
                std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local").join("share"))
            })
            .ok_or_else(|| err("service-path-invalid", "local app data directory is unavailable"))?;
        Ok(base
            .join("OpenSilk")
            .join("ordinary-database-export-service-v1"))
    }
}

fn validate_existing_dir(path: &Path) -> Result<(), ServiceError> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|_| err("service-path-invalid", "service directory is unavailable"))?;
    if metadata.file_type().is_symlink() || is_reparse_point(&metadata) || !metadata.is_dir() {
        return Err(err(
            "service-path-invalid",
            "service directory must be a real local directory",
        ));
    }
    Ok(())
}

impl DatabaseExportService {
    pub fn open(
        ordinary_store_dir: &Path,
        sidecar_dir: &Path,
        vault: Arc<dyn SecretVault>,
        backend: Arc<dyn ExportBackend>,
    ) -> Result<Self, ServiceError> {
        Self::open_with_timeout(
            ordinary_store_dir,
            sidecar_dir,
            vault,
            backend,
            DEFAULT_EXECUTION_TIMEOUT_MS,
        )
    }

    pub fn open_default(
        ordinary_store_dir: &Path,
        vault: Arc<dyn SecretVault>,
        backend: Arc<dyn ExportBackend>,
    ) -> Result<Self, ServiceError> {
        let sidecar_dir = default_sidecar_dir()?;
        Self::open(ordinary_store_dir, &sidecar_dir, vault, backend)
    }

    pub fn open_with_timeout(
        ordinary_store_dir: &Path,
        sidecar_dir: &Path,
        vault: Arc<dyn SecretVault>,
        backend: Arc<dyn ExportBackend>,
        timeout_ms: u64,
    ) -> Result<Self, ServiceError> {
        if timeout_ms == 0 || timeout_ms > MAX_EXECUTION_TIMEOUT_MS {
            return Err(err(
                "invalid-timeout",
                "execution timeout is outside the supported range",
            ));
        }
        if !ordinary_store_dir.is_absolute() || !sidecar_dir.is_absolute() {
            return Err(err(
                "service-path-invalid",
                "service paths must be absolute",
            ));
        }
        validate_existing_dir(ordinary_store_dir)?;
        if !sidecar_dir.exists() {
            fs::create_dir_all(sidecar_dir).map_err(|_| sidecar_unavailable())?;
        }
        validate_existing_dir(sidecar_dir)?;
        let ordinary_canon = fs::canonicalize(ordinary_store_dir)
            .map_err(|_| err("service-path-invalid", "ordinary task store path is unavailable"))?;
        let sidecar_canon = fs::canonicalize(sidecar_dir).map_err(|_| sidecar_unavailable())?;
        if ordinary_canon == sidecar_canon {
            return Err(err(
                "sidecar-path-invalid",
                "sidecar directory must be separate from the ordinary task store",
            ));
        }
        let sidecar_path = sidecar_dir.join(SIDECAR_FILE);
        if let Ok(metadata) = fs::symlink_metadata(&sidecar_path)
            && (metadata.file_type().is_symlink()
                || is_reparse_point(&metadata)
                || !metadata.is_file())
        {
            return Err(err(
                "sidecar-path-invalid",
                "sidecar database must be a regular local file",
            ));
        }
        let service = Self {
            ordinary_store_dir: ordinary_store_dir.to_path_buf(),
            sidecar_path,
            vault,
            backend,
            timeout_ms,
            pending: Mutex::new(HashMap::new()),
            paused: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            recurring: None,
        };
        {
            let conn = service.open_conn()?;
            let mode: String = conn
                .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
                .map_err(|_| sidecar_unavailable())?;
            if !mode.eq_ignore_ascii_case("wal") {
                return Err(sidecar_unavailable());
            }
            conn.execute_batch(SCHEMA_SQL).map_err(|_| sidecar_unavailable())?;
            conn.execute(
                "UPDATE os_export_job
                 SET state = 'unknown',
                     finished_ms = COALESCE(finished_ms, started_ms, created_ms),
                     outcome_code = 'restart-interrupted'
                 WHERE state = 'running'",
                [],
            )
            .map_err(|_| sidecar_unavailable())?;
        }
        Ok(service)
    }

    fn open_conn(&self) -> Result<Connection, ServiceError> {
        let conn = Connection::open(&self.sidecar_path).map_err(|_| sidecar_unavailable())?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|_| sidecar_unavailable())?;
        conn.execute_batch("PRAGMA synchronous = FULL;")
            .map_err(|_| sidecar_unavailable())?;
        Ok(conn)
    }

    pub(crate) fn attach_recurring_paths(&mut self, workspace_db: &Path) -> Result<(), ServiceError> {
        self.recurring = Some(recurring::RecurringPaths::from_workspace_db(workspace_db)?);
        Ok(())
    }

    pub(crate) fn recurring_paths(&self) -> Option<&recurring::RecurringPaths> {
        self.recurring.as_ref()
    }

    pub(crate) fn recurring_open_sidecar(&self) -> Result<Connection, ServiceError> {
        self.open_conn()
    }

    pub(crate) fn recurring_store_dir(&self) -> &Path {
        &self.ordinary_store_dir
    }

    pub(crate) fn recurring_config_binding(
        &self,
        owner: &str,
        config_id: &str,
        config_revision: u64,
    ) -> Result<RecurringConfigBinding, ServiceError> {
        let row = self
            .load_current_config(config_id)?
            .ok_or_else(|| err("config-not-found", "configuration was not found"))?;
        if row.source_task_id != owner {
            return Err(err(
                "owner-mismatch",
                "configuration belongs to another task",
            ));
        }
        if row.revision != config_revision {
            return Err(err(
                "config-revision-stale",
                "configuration revision is not current",
            ));
        }
        if !row.enabled {
            return Err(err("config-disabled", "configuration is disabled"));
        }
        let bundle = self.load_bundle(&row)?;
        let target = target_digest(&row.config_id, row.revision, &bundle, &row.columns);
        let mapping = mapping_digest_of(&row.columns);
        Ok(RecurringConfigBinding {
            config_id: row.config_id.clone(),
            config_revision: row.revision,
            engine: row.engine.as_str().to_owned(),
            source_task_id: row.source_task_id.clone(),
            host: bundle.host.clone(),
            port: bundle.port,
            database: bundle.database.clone(),
            schema: bundle.schema.clone(),
            table: bundle.table.clone(),
            username_hint: row.user_hint.clone(),
            columns: row.columns.clone(),
            target_digest: target,
            mapping_digest: mapping,
        })
    }

    pub(crate) fn recurring_prepare_occurrence(
        &self,
        owner: &str,
        config_id: &str,
        config_revision: u64,
        run_id: &str,
    ) -> Result<RecurringPreparedOccurrence, ServiceError> {
        let row = self
            .load_current_config(config_id)?
            .ok_or_else(|| err("config-not-found", "configuration was not found"))?;
        if row.source_task_id != owner {
            return Err(err(
                "owner-mismatch",
                "configuration belongs to another task",
            ));
        }
        if row.revision != config_revision {
            return Err(err(
                "config-revision-stale",
                "configuration revision is not current",
            ));
        }
        if !row.enabled {
            return Err(err("config-disabled", "configuration is disabled"));
        }
        let bundle = self.load_bundle(&row)?;
        let target = target_digest(&row.config_id, row.revision, &bundle, &row.columns);
        let mapping = mapping_digest_of(&row.columns);
        let snapshot = load_completed_snapshot(&self.ordinary_store_dir, owner, run_id)
            .map_err(ServiceError::from)?;
        let export_config =
            build_export_config(row.engine, &bundle.schema, &bundle.table, &row.columns)?;
        let plan = build_export_plan(&export_config, &snapshot).map_err(ServiceError::from)?;
        let prepared = plan.prepared_export().ok_or_else(|| {
            err(
                "empty-source-not-allowed",
                "empty source is rejected by configuration",
            )
        })?;
        let input = build_driver_input(&bundle);
        let request =
            transport::build_approval_request(prepared, &input).map_err(ServiceError::from)?;
        Ok(RecurringPreparedOccurrence {
            engine: row.engine,
            target_digest: target,
            mapping_digest: mapping,
            plan_digest: prepared.plan_digest().to_hex(),
            payload_digest: request.payload_digest().to_owned(),
            batch_key: request.batch_key().to_owned(),
            source_digest: source_digest(prepared, &request),
            total_rows: prepared.total_rows() as u64,
        })
    }

    pub(crate) fn recurring_enqueue(
        &self,
        draft: RecurringOccurrenceDraft,
    ) -> Result<RecurringEnqueueOutcome, ServiceError> {
        let invalid = || err("recurring-occurrence-invalid", "recurring occurrence is invalid");
        if !validate_source_id(&draft.owner)
            || !validate_source_id(&draft.run_id)
            || !valid_opaque_id(&draft.grant_id)
            || !valid_opaque_id(&draft.job_id)
            || !valid_opaque_id(&draft.config_id)
            || draft.generation <= 0
            || draft.slot <= 0
            || draft.config_revision == 0
            || draft.config_revision > i64::MAX as u64
        {
            return Err(invalid());
        }
        if ![
            draft.plan_digest.as_str(),
            draft.payload_digest.as_str(),
            draft.batch_key.as_str(),
            draft.source_digest.as_str(),
        ]
        .iter()
        .all(|digest| valid_hex_digest(digest))
        {
            return Err(invalid());
        }
        if draft.total_rows == 0
            || draft.total_rows > i64::MAX as u64
            || draft.created_ms <= 0
            || draft.due_at_ms <= 0
            || draft.approval_expires_at_ms <= 0
            || draft.due_at_ms > draft.approval_expires_at_ms
            || draft.created_ms > draft.approval_expires_at_ms
        {
            return Err(invalid());
        }
        let mut conn = self.open_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| sidecar_write_failed())?;
        let grant = tx
            .query_row(
                "SELECT owner, config_id, config_revision, engine, state, expires_ms \
                 FROM os_recurring_grant WHERE grant_id = ?1",
                params![&draft.grant_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, i64>(5)?,
                    ))
                },
            )
            .optional()
            .map_err(|_| sidecar_unavailable())?;
        let Some((grant_owner, grant_config, grant_revision, grant_engine, grant_state, expires)) =
            grant
        else {
            return Err(err(
                "recurring-grant-inactive",
                "recurring approval grant is not active",
            ));
        };
        if grant_owner != draft.owner
            || grant_config != draft.config_id
            || grant_revision != draft.config_revision as i64
            || grant_engine != draft.engine.as_str()
        {
            return Err(err(
                "recurring-binding-invalid",
                "recurring occurrence does not match its approval grant",
            ));
        }
        if grant_state != "active" || draft.created_ms > expires {
            return Err(err(
                "recurring-grant-inactive",
                "recurring approval grant is not active",
            ));
        }
        let recorded: Option<String> = tx
            .query_row(
                "SELECT job_id FROM os_recurring_occurrence \
                 WHERE (owner = ?1 AND generation = ?2 AND slot = ?3 AND run_id = ?4) \
                    OR job_id = ?5 LIMIT 1",
                params![
                    &draft.owner,
                    draft.generation,
                    draft.slot,
                    &draft.run_id,
                    &draft.job_id
                ],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| sidecar_unavailable())?;
        if recorded.is_some() {
            return Ok(RecurringEnqueueOutcome::AlreadyRecorded);
        }
        let occurrence_changed = tx
            .execute(
                "INSERT INTO os_recurring_occurrence \
                 (owner, generation, slot, run_id, grant_id, job_id, config_id, config_revision, \
                  engine, plan_digest, payload_digest, batch_key, source_digest, total_rows, created_ms) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    &draft.owner,
                    draft.generation,
                    draft.slot,
                    &draft.run_id,
                    &draft.grant_id,
                    &draft.job_id,
                    &draft.config_id,
                    draft.config_revision as i64,
                    draft.engine.as_str(),
                    &draft.plan_digest,
                    &draft.payload_digest,
                    &draft.batch_key,
                    &draft.source_digest,
                    draft.total_rows as i64,
                    draft.created_ms
                ],
            )
            .map_err(|_| sidecar_write_failed())?;
        if occurrence_changed != 1 {
            return Err(sidecar_write_failed());
        }
        let job_changed = tx
            .execute(
                "INSERT INTO os_export_job \
                 (job_id, config_id, config_revision, engine, source_task_id, source_run_id, \
                  plan_digest, payload_digest, batch_key, total_rows, due_at_ms, \
                  approval_expires_at_ms, state, created_ms, started_ms, finished_ms, outcome_code) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'queued', ?13, NULL, NULL, '')",
                params![
                    &draft.job_id,
                    &draft.config_id,
                    draft.config_revision as i64,
                    draft.engine.as_str(),
                    &draft.owner,
                    &draft.run_id,
                    &draft.plan_digest,
                    &draft.payload_digest,
                    &draft.batch_key,
                    draft.total_rows as i64,
                    draft.due_at_ms,
                    draft.approval_expires_at_ms,
                    draft.created_ms
                ],
            )
            .map_err(|_| sidecar_write_failed())?;
        if job_changed != 1 {
            return Err(sidecar_write_failed());
        }
        tx.commit().map_err(|_| sidecar_write_failed())?;
        Ok(RecurringEnqueueOutcome::Inserted)
    }

    pub(crate) fn recurring_occurrence_for_job(
        &self,
        job_id: &str,
    ) -> Result<Option<RecurringOccurrenceRow>, ServiceError> {
        if !valid_opaque_id(job_id) {
            return Ok(None);
        }
        let conn = self.open_conn()?;
        let raw = conn
            .query_row(
                "SELECT owner, generation, slot, run_id, grant_id, job_id, config_id, \
                        config_revision, engine, plan_digest, payload_digest, batch_key, \
                        source_digest, total_rows, created_ms \
                 FROM os_recurring_occurrence WHERE job_id = ?1",
                params![job_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, i64>(7)?,
                        row.get::<_, String>(8)?,
                        row.get::<_, String>(9)?,
                        row.get::<_, String>(10)?,
                        row.get::<_, String>(11)?,
                        row.get::<_, String>(12)?,
                        row.get::<_, i64>(13)?,
                        row.get::<_, i64>(14)?,
                    ))
                },
            )
            .optional()
            .map_err(|_| sidecar_unavailable())?;
        let Some((
            owner,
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
        )) = raw
        else {
            return Ok(None);
        };
        let engine = parse_engine(&engine)?;
        if !validate_source_id(&owner)
            || !validate_source_id(&run_id)
            || generation <= 0
            || slot <= 0
            || config_revision <= 0
            || total_rows <= 0
            || created_ms <= 0
            || !valid_opaque_id(&grant_id)
            || !valid_opaque_id(&job_id)
            || !valid_opaque_id(&config_id)
            || ![
                plan_digest.as_str(),
                payload_digest.as_str(),
                batch_key.as_str(),
                source_digest.as_str(),
            ]
            .iter()
            .all(|digest| valid_hex_digest(digest))
        {
            return Err(sidecar_invalid());
        }
        Ok(Some(RecurringOccurrenceRow {
            owner,
            run_id,
            grant_id,
            config_id,
            config_revision: config_revision as u64,
            engine,
            plan_digest,
            payload_digest,
            batch_key,
            source_digest,
            total_rows: total_rows as u64,
        }))
    }

    pub(crate) fn reconcile_recurring_tick(
        &self,
        now_ms: i64,
        epoch_start_ms: i64,
    ) -> Result<recurring::RecurringTickReport, ServiceError> {
        recurring::reconcile_tick(self, now_ms, epoch_start_ms)
    }

    pub fn request_stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
    }

    pub fn clear_stop(&self) {
        self.stopped.store(false, Ordering::SeqCst);
    }

    pub fn pause(&self) {
        self.paused.store(true, Ordering::SeqCst);
    }

    pub fn resume(&self) {
        self.paused.store(false, Ordering::SeqCst);
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.stopped.store(true, Ordering::SeqCst);
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn load_current_config(&self, config_id: &str) -> Result<Option<ConfigRow>, ServiceError> {
        if !valid_opaque_id(config_id) {
            return Ok(None);
        }
        let conn = self.open_conn()?;
        let raw = conn
            .query_row(
                &format!(
                    "SELECT config_id, revision, enabled, engine, source_task_id, source_run_id, \
                     mapping_json, secret_ref, host_hint, user_hint, tls_ca_configured, created_ms \
                     FROM {CONFIG_TABLE} WHERE config_id = ?1 ORDER BY revision DESC LIMIT 1"
                ),
                params![config_id],
                map_raw_config_row,
            )
            .optional()
            .map_err(|_| sidecar_unavailable())?;
        raw.map(finish_config_row).transpose()
    }

    fn load_job(&self, job_id: &str) -> Result<Option<JobRow>, ServiceError> {
        if !valid_opaque_id(job_id) {
            return Ok(None);
        }
        let conn = self.open_conn()?;
        let raw = conn
            .query_row(
                &format!(
                    "SELECT job_id, config_id, config_revision, engine, source_task_id, source_run_id, \
                     plan_digest, payload_digest, batch_key, total_rows, due_at_ms, \
                     approval_expires_at_ms, state, created_ms, started_ms, finished_ms, outcome_code \
                     FROM {JOB_TABLE} WHERE job_id = ?1"
                ),
                params![job_id],
                map_raw_job_row,
            )
            .optional()
            .map_err(|_| sidecar_unavailable())?;
        raw.map(finish_job_row).transpose()
    }

    fn load_bundle(&self, row: &ConfigRow) -> Result<CredentialBundle, ServiceError> {
        let raw = self
            .vault
            .get_secret(&row.secret_ref)
            .map_err(|_| err("credential-vault-failed", "credential vault read failed"))?
            .ok_or_else(|| err("credential-unavailable", "stored credential is unavailable"))?;
        let bundle = decode_bundle(&raw)?;
        if bundle.engine != row.engine {
            return Err(err(
                "credential-invalid",
                "stored credential does not match the configuration engine",
            ));
        }
        Ok(bundle)
    }

    fn compute_binding(
        &self,
        row: &ConfigRow,
        bundle: &CredentialBundle,
    ) -> Result<Binding, ServiceError> {
        let snapshot = load_completed_snapshot(
            &self.ordinary_store_dir,
            &row.source_task_id,
            &row.source_run_id,
        )
        .map_err(ServiceError::from)?;
        let export_config =
            build_export_config(row.engine, &bundle.schema, &bundle.table, &row.columns)?;
        let plan = build_export_plan(&export_config, &snapshot).map_err(ServiceError::from)?;
        let prepared = plan.prepared_export().ok_or_else(|| {
            err(
                "empty-source-not-allowed",
                "empty source is rejected by configuration",
            )
        })?;
        let input = build_driver_input(bundle);
        let request =
            transport::build_approval_request(prepared, &input).map_err(ServiceError::from)?;
        let plan_digest = prepared.plan_digest().to_hex();
        let target_digest = target_digest(&row.config_id, row.revision, bundle, &row.columns);
        let source_digest = source_digest(prepared, &request);
        Ok(Binding {
            engine: row.engine,
            host: bundle.host.clone(),
            port: bundle.port,
            database: bundle.database.clone(),
            schema: bundle.schema.clone(),
            table: bundle.table.clone(),
            username_hint: row.user_hint.clone(),
            columns: row.columns.clone(),
            plan_digest,
            payload_digest: request.payload_digest().to_owned(),
            batch_key: request.batch_key().to_owned(),
            total_rows: prepared.total_rows() as u64,
            batch_count: prepared.batches().len() as u32,
            target_digest,
            source_digest,
        })
    }

    pub fn create_config(
        &self,
        draft: ConfigDraft,
        now_ms: i64,
    ) -> Result<ConfigView, ServiceError> {
        validate_time(now_ms)?;
        validate_draft(&draft)?;
        let config_id = random_hex(16)?;
        let secret_ref = format!("r120e1-{}", random_hex(16)?);
        let mapping_json = encode_mapping(&draft.columns)?;
        let secret = encode_bundle(&bundle_from_draft(&draft)?)?;
        self.vault
            .set_secret(&secret_ref, &secret)
            .map_err(|_| err("credential-vault-failed", "credential vault write failed"))?;
        let inserted = (|| -> Result<(), ServiceError> {
            let mut conn = self.open_conn()?;
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|_| sidecar_write_failed())?;
            let changed = tx
                .execute(
                    &format!(
                        "INSERT INTO {CONFIG_TABLE} \
                         (config_id, revision, enabled, engine, source_task_id, source_run_id, \
                          mapping_json, secret_ref, host_hint, user_hint, tls_ca_configured, created_ms) \
                         VALUES (?1, 1, 0, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9)"
                    ),
                    params![
                        &config_id,
                        draft.engine.as_str(),
                        &draft.source_task_id,
                        &draft.source_run_id,
                        &mapping_json,
                        &secret_ref,
                        mask_hint(&draft.host),
                        mask_hint(&draft.username),
                        now_ms,
                    ],
                )
                .map_err(|_| sidecar_write_failed())?;
            if changed != 1 {
                return Err(sidecar_write_failed());
            }
            tx.commit().map_err(|_| sidecar_write_failed())?;
            Ok(())
        })();
        if let Err(error) = inserted {
            let _ = self.vault.delete_secret(&secret_ref);
            return Err(error);
        }
        self.load_current_config(&config_id)?
            .map(|row| row.view())
            .ok_or_else(sidecar_invalid)
    }

    pub fn update_config(
        &self,
        config_id: &str,
        expected_revision: u64,
        draft: ConfigDraft,
        now_ms: i64,
    ) -> Result<ConfigView, ServiceError> {
        validate_time(now_ms)?;
        validate_draft(&draft)?;
        if !valid_opaque_id(config_id) {
            return Err(err("config-not-found", "configuration was not found"));
        }
        let secret_ref = format!("r120e1-{}", random_hex(16)?);
        let mapping_json = encode_mapping(&draft.columns)?;
        let secret = encode_bundle(&bundle_from_draft(&draft)?)?;
        let mut vault_written = false;
        let updated = (|| -> Result<(), ServiceError> {
            let mut conn = self.open_conn()?;
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|_| sidecar_write_failed())?;
            let current: Option<i64> = tx
                .query_row(
                    &format!("SELECT MAX(revision) FROM {CONFIG_TABLE} WHERE config_id = ?1"),
                    params![config_id],
                    |row| row.get::<_, Option<i64>>(0),
                )
                .map_err(|_| sidecar_unavailable())?;
            let Some(current) = current else {
                return Err(err("config-not-found", "configuration was not found"));
            };
            if current <= 0 || current as u64 != expected_revision {
                return Err(err(
                    "config-revision-conflict",
                    "configuration revision does not match the expected revision",
                ));
            }
            let next_revision = expected_revision
                .checked_add(1)
                .filter(|value| *value <= i64::MAX as u64)
                .ok_or_else(|| {
                    err(
                        "config-revision-conflict",
                        "configuration revision cannot be advanced",
                    )
                })?;
            self.vault
                .set_secret(&secret_ref, &secret)
                .map_err(|_| err("credential-vault-failed", "credential vault write failed"))?;
            vault_written = true;
            let changed = tx
                .execute(
                    &format!(
                        "INSERT INTO {CONFIG_TABLE} \
                         (config_id, revision, enabled, engine, source_task_id, source_run_id, \
                          mapping_json, secret_ref, host_hint, user_hint, tls_ca_configured, created_ms) \
                         VALUES (?1, ?2, 0, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10)"
                    ),
                    params![
                        config_id,
                        next_revision as i64,
                        draft.engine.as_str(),
                        &draft.source_task_id,
                        &draft.source_run_id,
                        &mapping_json,
                        &secret_ref,
                        mask_hint(&draft.host),
                        mask_hint(&draft.username),
                        now_ms,
                    ],
                )
                .map_err(|_| sidecar_write_failed())?;
            if changed != 1 {
                return Err(sidecar_write_failed());
            }
            tx.commit().map_err(|_| sidecar_write_failed())?;
            Ok(())
        })();
        if let Err(error) = updated {
            if vault_written {
                let _ = self.vault.delete_secret(&secret_ref);
            }
            return Err(error);
        }
        self.load_current_config(config_id)?
            .map(|row| row.view())
            .ok_or_else(sidecar_invalid)
    }

    pub fn set_enabled(
        &self,
        config_id: &str,
        revision: u64,
        enabled: bool,
    ) -> Result<ConfigView, ServiceError> {
        if !valid_opaque_id(config_id) {
            return Err(err("config-not-found", "configuration was not found"));
        }
        let mut conn = self.open_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| sidecar_write_failed())?;
        let current: Option<i64> = tx
            .query_row(
                &format!("SELECT MAX(revision) FROM {CONFIG_TABLE} WHERE config_id = ?1"),
                params![config_id],
                |row| row.get::<_, Option<i64>>(0),
            )
            .map_err(|_| sidecar_unavailable())?;
        let Some(current) = current else {
            return Err(err("config-not-found", "configuration was not found"));
        };
        if current <= 0 || current as u64 != revision {
            return Err(err(
                "config-revision-stale",
                "configuration revision is not current",
            ));
        }
        let changed = tx
            .execute(
                &format!(
                    "UPDATE {CONFIG_TABLE} SET enabled = ?1 WHERE config_id = ?2 AND revision = ?3"
                ),
                params![i64::from(enabled), config_id, revision as i64],
            )
            .map_err(|_| sidecar_write_failed())?;
        if changed != 1 {
            return Err(sidecar_write_failed());
        }
        tx.commit().map_err(|_| sidecar_write_failed())?;
        self.load_current_config(config_id)?
            .map(|row| row.view())
            .ok_or_else(sidecar_invalid)
    }

    pub fn config(&self, config_id: &str) -> Result<ConfigView, ServiceError> {
        self.load_current_config(config_id)?
            .map(|row| row.view())
            .ok_or_else(|| err("config-not-found", "configuration was not found"))
    }

    pub fn list_configs_for_owner(
        &self,
        owner: &str,
        limit: usize,
        offset: usize,
    ) -> Result<Vec<ConfigView>, ServiceError> {
        if !validate_source_id(owner) {
            return Err(err(
                "source-identity-invalid",
                "source task identifier is invalid",
            ));
        }
        if limit == 0 || limit > 100 || offset > 100_000 {
            return Err(err("page-invalid", "page window is invalid"));
        }
        let conn = self.open_conn()?;
        let sql = format!(
            "SELECT c.config_id, c.revision, c.enabled, c.engine, c.source_task_id, c.source_run_id, \
             c.mapping_json, c.secret_ref, c.host_hint, c.user_hint, c.tls_ca_configured, c.created_ms \
             FROM {CONFIG_TABLE} c \
             WHERE c.source_task_id = ?1 \
               AND c.revision = (SELECT MAX(c2.revision) FROM {CONFIG_TABLE} c2 \
                                 WHERE c2.config_id = c.config_id) \
             ORDER BY c.created_ms DESC, c.config_id DESC LIMIT ?2 OFFSET ?3"
        );
        let mut statement = conn.prepare(&sql).map_err(|_| sidecar_unavailable())?;
        let rows = statement
            .query_map(
                params![owner, limit as i64, offset as i64],
                map_raw_config_row,
            )
            .map_err(|_| sidecar_unavailable())?;
        let mut views = Vec::new();
        for raw in rows {
            let raw = raw.map_err(|_| sidecar_unavailable())?;
            views.push(finish_config_row(raw)?.view());
        }
        Ok(views)
    }

    pub fn list_jobs_for_owner(
        &self,
        owner: &str,
        finished_only: bool,
        limit: usize,
        offset: usize,
    ) -> Result<Vec<JobView>, ServiceError> {
        if !validate_source_id(owner) {
            return Err(err(
                "source-identity-invalid",
                "source task identifier is invalid",
            ));
        }
        if limit == 0 || limit > 100 || offset > 100_000 {
            return Err(err("page-invalid", "page window is invalid"));
        }
        let conn = self.open_conn()?;
        let finished = if finished_only {
            " AND state NOT IN ('queued','running')"
        } else {
            ""
        };
        let sql = format!(
            "SELECT job_id, config_id, config_revision, engine, source_task_id, source_run_id, \
             plan_digest, payload_digest, batch_key, total_rows, due_at_ms, approval_expires_at_ms, \
             state, created_ms, started_ms, finished_ms, outcome_code \
             FROM {JOB_TABLE} WHERE source_task_id = ?1{finished} \
             ORDER BY created_ms DESC, job_id DESC LIMIT ?2 OFFSET ?3"
        );
        let mut statement = conn.prepare(&sql).map_err(|_| sidecar_unavailable())?;
        let rows = statement
            .query_map(
                params![owner, limit as i64, offset as i64],
                map_raw_job_row,
            )
            .map_err(|_| sidecar_unavailable())?;
        let mut views = Vec::new();
        for raw in rows {
            let raw = raw.map_err(|_| sidecar_unavailable())?;
            views.push(finish_job_row(raw)?.view());
        }
        Ok(views)
    }

    pub fn mark_missed_due(
        &self,
        now_ms: i64,
        cutoff_ms: i64,
        code: &'static str,
    ) -> Result<Vec<JobView>, ServiceError> {
        validate_time(now_ms)?;
        validate_time(cutoff_ms)?;
        if cutoff_ms > now_ms {
            return Err(err(
                "invalid-time",
                "missed cutoff cannot be later than the current time",
            ));
        }
        if self.closed.load(Ordering::SeqCst) {
            return Err(err("service-closed", "export service is closed"));
        }
        let mut conn = self.open_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| sidecar_write_failed())?;
        let ids = {
            let mut statement = tx
                .prepare(&format!(
                    "SELECT job_id FROM {JOB_TABLE} \
                     WHERE state = 'queued' AND due_at_ms <= ?1 \
                     ORDER BY due_at_ms, created_ms, job_id"
                ))
                .map_err(|_| sidecar_unavailable())?;
            let rows = statement
                .query_map(params![cutoff_ms], |row| row.get::<_, String>(0))
                .map_err(|_| sidecar_unavailable())?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|_| sidecar_unavailable())?
        };
        for job_id in &ids {
            tx.execute(
                &format!(
                    "UPDATE {JOB_TABLE} SET state = 'missed', finished_ms = ?1, outcome_code = ?2 \
                     WHERE job_id = ?3 AND state = 'queued'"
                ),
                params![now_ms, code, job_id],
            )
            .map_err(|_| sidecar_write_failed())?;
        }
        tx.commit().map_err(|_| sidecar_write_failed())?;
        let mut views = Vec::with_capacity(ids.len());
        for job_id in ids {
            if let Some(view) = self.job_view(&job_id)? {
                views.push(view);
            }
        }
        Ok(views)
    }

    pub fn mark_running_unknown(
        &self,
        now_ms: i64,
        code: &'static str,
    ) -> Result<Vec<JobView>, ServiceError> {
        validate_time(now_ms)?;
        if self.closed.load(Ordering::SeqCst) {
            return Err(err("service-closed", "export service is closed"));
        }
        let mut conn = self.open_conn()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| sidecar_write_failed())?;
        let ids = {
            let mut statement = tx
                .prepare(&format!(
                    "SELECT job_id FROM {JOB_TABLE} WHERE state = 'running' \
                     ORDER BY started_ms, created_ms, job_id"
                ))
                .map_err(|_| sidecar_unavailable())?;
            let rows = statement
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|_| sidecar_unavailable())?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|_| sidecar_unavailable())?
        };
        for job_id in &ids {
            tx.execute(
                &format!(
                    "UPDATE {JOB_TABLE} SET state = 'unknown', finished_ms = ?1, outcome_code = ?2 \
                     WHERE job_id = ?3 AND state = 'running'"
                ),
                params![now_ms, code, job_id],
            )
            .map_err(|_| sidecar_write_failed())?;
        }
        tx.commit().map_err(|_| sidecar_write_failed())?;
        let mut views = Vec::with_capacity(ids.len());
        for job_id in ids {
            if let Some(view) = self.job_view(&job_id)? {
                views.push(view);
            }
        }
        Ok(views)
    }

    pub fn preview(&self, request: PreviewRequest) -> Result<PreviewView, ServiceError> {
        validate_time(request.now_ms)?;
        if request.due_at_ms <= 0
            || request.approval_expires_at_ms <= request.now_ms
            || request.due_at_ms > request.approval_expires_at_ms
        {
            return Err(err(
                "approval-window-invalid",
                "due time and approval validity window are invalid",
            ));
        }
        let row = self
            .load_current_config(&request.config_id)?
            .ok_or_else(|| err("config-not-found", "configuration was not found"))?;
        if row.revision != request.config_revision {
            return Err(err(
                "config-revision-stale",
                "configuration revision is not current",
            ));
        }
        let bundle = self.load_bundle(&row)?;
        let binding = self.compute_binding(&row, &bundle)?;
        let pending = PendingReview {
            config_id: row.config_id.clone(),
            config_revision: row.revision,
            target_digest: binding.target_digest.clone(),
            source_digest: binding.source_digest.clone(),
            plan_digest: binding.plan_digest.clone(),
            payload_digest: binding.payload_digest.clone(),
            batch_key: binding.batch_key.clone(),
            total_rows: binding.total_rows,
            batch_count: binding.batch_count,
            due_at_ms: request.due_at_ms,
            approval_expires_at_ms: request.approval_expires_at_ms,
            created_ms: request.now_ms,
        };
        let token = random_hex(32)?;
        {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| err("service-lock-failed", "review store lock is unavailable"))?;
            map.retain(|_, entry| request.now_ms <= entry.approval_expires_at_ms);
            while map.len() >= MAX_PENDING_REVIEWS {
                let Some(oldest) = map
                    .iter()
                    .min_by_key(|(_, entry)| {
                        (entry.created_ms, entry.config_id.clone(), entry.config_revision)
                    })
                    .map(|(key, _)| key.clone())
                else {
                    break;
                };
                map.remove(&oldest);
            }
            if map.contains_key(&token) {
                return Err(err(
                    "random-unavailable",
                    "review token collision could not be resolved",
                ));
            }
            map.insert(token.clone(), pending);
        }
        Ok(PreviewView {
            review_token: token,
            config_id: row.config_id,
            config_revision: row.revision,
            engine: binding.engine.as_str().to_owned(),
            host: binding.host,
            port: binding.port,
            database: binding.database,
            schema: binding.schema,
            table: binding.table,
            username_hint: binding.username_hint,
            columns: binding.columns,
            source_task_id: row.source_task_id,
            source_run_id: row.source_run_id,
            total_rows: binding.total_rows,
            batch_count: binding.batch_count,
            payload_digest: binding.payload_digest,
            plan_digest: binding.plan_digest,
            batch_key: binding.batch_key,
            target_digest: binding.target_digest,
            source_digest: binding.source_digest,
            due_at_ms: request.due_at_ms,
            approval_expires_at_ms: request.approval_expires_at_ms,
            created_ms: request.now_ms,
        })
    }

    pub async fn approve(&self, request: ApproveRequest) -> Result<JobView, ServiceError> {
        validate_time(request.now_ms)?;
        if !valid_review_token(&request.review_token) {
            return Err(err(
                "review-token-invalid",
                "review token is missing or invalid",
            ));
        }
        let pending = {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| err("service-lock-failed", "review store lock is unavailable"))?;
            map.remove(&request.review_token).ok_or_else(|| {
                err(
                    "review-token-invalid",
                    "review token is invalid or already used",
                )
            })?
        };
        if request.config_id != pending.config_id
            || request.config_revision != pending.config_revision
            || request.target_digest != pending.target_digest
            || request.source_digest != pending.source_digest
            || request.due_at_ms != pending.due_at_ms
            || request.approval_expires_at_ms != pending.approval_expires_at_ms
            || pending.due_at_ms > pending.approval_expires_at_ms
        {
            return Err(err(
                "review-mismatch",
                "approval request does not match the pending preview",
            ));
        }
        if request.now_ms > pending.approval_expires_at_ms {
            return Err(err(
                "approval-expired",
                "approval validity has elapsed",
            ));
        }
        if self.closed.load(Ordering::SeqCst) {
            return Err(err("service-closed", "export service is closed"));
        }
        if self.stopped.load(Ordering::SeqCst) {
            return Err(err("run-stopped", "export service is stopped"));
        }
        if self.paused.load(Ordering::SeqCst) {
            return Err(err("service-paused", "export service is paused"));
        }
        let row = self
            .load_current_config(&pending.config_id)?
            .ok_or_else(|| err("config-not-found", "configuration was not found"))?;
        if row.revision != pending.config_revision {
            return Err(err(
                "config-changed",
                "configuration changed after preview",
            ));
        }
        if !row.enabled {
            return Err(err("config-disabled", "configuration is disabled"));
        }
        let bundle = self.load_bundle(&row)?;
        let binding = self.compute_binding(&row, &bundle)?;
        if binding.target_digest != pending.target_digest
            || binding.source_digest != pending.source_digest
            || binding.plan_digest != pending.plan_digest
            || binding.payload_digest != pending.payload_digest
            || binding.batch_key != pending.batch_key
            || binding.total_rows != pending.total_rows
            || binding.batch_count != pending.batch_count
        {
            return Err(err(
                "source-changed",
                "source or target changed after preview",
            ));
        }
        let job_id = random_hex(16)?;
        {
            let mut conn = self.open_conn()?;
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|_| sidecar_write_failed())?;
            let changed = tx
                .execute(
                    &format!(
                        "INSERT INTO {JOB_TABLE} \
                         (job_id, config_id, config_revision, engine, source_task_id, source_run_id, \
                          plan_digest, payload_digest, batch_key, total_rows, due_at_ms, \
                          approval_expires_at_ms, state, created_ms) \
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'queued', ?13)"
                    ),
                    params![
                        &job_id,
                        &pending.config_id,
                        pending.config_revision as i64,
                        row.engine.as_str(),
                        &row.source_task_id,
                        &row.source_run_id,
                        &pending.plan_digest,
                        &pending.payload_digest,
                        &pending.batch_key,
                        pending.total_rows as i64,
                        pending.due_at_ms,
                        pending.approval_expires_at_ms,
                        request.now_ms,
                    ],
                )
                .map_err(|_| sidecar_write_failed())?;
            if changed != 1 {
                return Err(sidecar_write_failed());
            }
            tx.commit().map_err(|_| sidecar_write_failed())?;
        }
        if pending.due_at_ms <= request.now_ms
            && let Some(view) = self.run_job_if_due(&job_id, request.now_ms).await?
        {
            return Ok(view);
        }
        self.job_view(&job_id)?
            .ok_or_else(sidecar_invalid)
    }

    pub async fn test_connection(
        &self,
        request: ConnectionTestRequest,
    ) -> Result<ConnectionTestReport, ServiceError> {
        if !request.confirmed {
            return Err(err(
                "confirmation-required",
                "target connection test requires explicit confirmation",
            ));
        }
        if self.closed.load(Ordering::SeqCst) {
            return Err(err("service-closed", "export service is closed"));
        }
        if self.stopped.load(Ordering::SeqCst) {
            return Err(err("run-stopped", "export service is stopped"));
        }
        if self.paused.load(Ordering::SeqCst) {
            return Err(err("service-paused", "export service is paused"));
        }
        let row = self
            .load_current_config(&request.config_id)?
            .ok_or_else(|| err("config-not-found", "configuration was not found"))?;
        if row.revision != request.config_revision {
            return Err(err(
                "config-revision-stale",
                "configuration revision is not current",
            ));
        }
        let bundle = self.load_bundle(&row)?;
        let snapshot = load_completed_snapshot(
            &self.ordinary_store_dir,
            &row.source_task_id,
            &row.source_run_id,
        )
        .map_err(ServiceError::from)?;
        let export_config =
            build_export_config(row.engine, &bundle.schema, &bundle.table, &row.columns)?;
        let plan = build_export_plan(&export_config, &snapshot).map_err(ServiceError::from)?;
        let prepared = plan.prepared_export().ok_or_else(|| {
            err(
                "empty-source-not-allowed",
                "empty source is rejected by configuration",
            )
        })?;
        let input = build_driver_input(&bundle);
        let preflight = with_timeout(
            self.backend.preflight(prepared, &input),
            Duration::from_millis(self.timeout_ms),
        )
        .await;
        match preflight {
            Err(()) => Err(err("preflight-timeout", "target preflight timed out")),
            Ok(Ok(())) => Ok(ConnectionTestReport {
                engine: row.engine.as_str().to_owned(),
                schema: bundle.schema.clone(),
                table: bundle.table.clone(),
                preflight_passed: true,
                write_approved: false,
            }),
            Ok(Err(error)) => Err(ServiceError::from(error)),
        }
    }

    pub fn job_view(&self, job_id: &str) -> Result<Option<JobView>, ServiceError> {
        self.load_job(job_id)?.map(|row| Ok(row.view())).transpose()
    }

    pub async fn tick(&self, now_ms: i64) -> Result<TickReport, ServiceError> {
        self.tick_limited(now_ms, usize::MAX).await
    }

    pub async fn tick_bounded(
        &self,
        now_ms: i64,
        max_jobs: usize,
    ) -> Result<TickReport, ServiceError> {
        if max_jobs == 0 || max_jobs > MAX_PENDING_REVIEWS {
            return Err(err("tick-limit-invalid", "tick job limit is invalid"));
        }
        self.tick_limited(now_ms, max_jobs).await
    }

    async fn tick_limited(
        &self,
        now_ms: i64,
        max_jobs: usize,
    ) -> Result<TickReport, ServiceError> {
        validate_time(now_ms)?;
        let mut report = TickReport {
            now_ms,
            processed: Vec::new(),
            paused: false,
            stopped: false,
            closed: false,
        };
        if self.closed.load(Ordering::SeqCst) {
            report.closed = true;
            return Ok(report);
        }
        if self.stopped.load(Ordering::SeqCst) {
            report.stopped = true;
            return Ok(report);
        }
        if self.paused.load(Ordering::SeqCst) {
            report.paused = true;
            return Ok(report);
        }
        let expired = {
            let conn = self.open_conn()?;
            let mut statement = conn
                .prepare(&format!(
                    "SELECT job_id FROM {JOB_TABLE} \
                     WHERE state = 'queued' AND approval_expires_at_ms < ?1 \
                     ORDER BY due_at_ms, created_ms, job_id"
                ))
                .map_err(|_| sidecar_unavailable())?;
            let rows = statement
                .query_map(params![now_ms], |row| row.get::<_, String>(0))
                .map_err(|_| sidecar_unavailable())?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|_| sidecar_unavailable())?
        };
        for job_id in expired {
            if report.processed.len() >= max_jobs {
                break;
            }
            if self.closed.load(Ordering::SeqCst)
                || self.stopped.load(Ordering::SeqCst)
                || self.paused.load(Ordering::SeqCst)
            {
                break;
            }
            if self.finish_queued(
                &job_id,
                now_ms,
                JobState::Missed,
                "approval-expired",
                true,
            )? && let Some(view) = self.job_view(&job_id)?
            {
                report.processed.push(view);
            }
        }
        if report.processed.len() >= max_jobs {
            return Ok(report);
        }
        let due = {
            let conn = self.open_conn()?;
            let mut statement = conn
                .prepare(&format!(
                    "SELECT job_id FROM {JOB_TABLE} \
                     WHERE state = 'queued' AND due_at_ms <= ?1 \
                     ORDER BY due_at_ms, created_ms, job_id"
                ))
                .map_err(|_| sidecar_unavailable())?;
            let rows = statement
                .query_map(params![now_ms], |row| row.get::<_, String>(0))
                .map_err(|_| sidecar_unavailable())?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|_| sidecar_unavailable())?
        };
        for job_id in due {
            if report.processed.len() >= max_jobs {
                break;
            }
            if self.closed.load(Ordering::SeqCst) {
                report.closed = true;
                break;
            }
            if self.stopped.load(Ordering::SeqCst) {
                report.stopped = true;
                break;
            }
            if self.paused.load(Ordering::SeqCst) {
                report.paused = true;
                break;
            }
            if let Some(view) = self.run_job_if_due(&job_id, now_ms).await? {
                report.processed.push(view);
            }
        }
        Ok(report)
    }

    fn finish_queued(
        &self,
        job_id: &str,
        now_ms: i64,
        state: JobState,
        code: &'static str,
        require_expired: bool,
    ) -> Result<bool, ServiceError> {
        let conn = self.open_conn()?;
        let changed = if require_expired {
            conn.execute(
                &format!(
                    "UPDATE {JOB_TABLE} SET state = ?1, finished_ms = ?2, outcome_code = ?3 \
                     WHERE job_id = ?4 AND state = 'queued' AND approval_expires_at_ms < ?2"
                ),
                params![state.as_str(), now_ms, code, job_id],
            )
        } else {
            conn.execute(
                &format!(
                    "UPDATE {JOB_TABLE} SET state = ?1, finished_ms = ?2, outcome_code = ?3 \
                     WHERE job_id = ?4 AND state = 'queued'"
                ),
                params![state.as_str(), now_ms, code, job_id],
            )
        }
        .map_err(|_| sidecar_write_failed())?;
        Ok(changed == 1)
    }

    fn finish_running(
        &self,
        job_id: &str,
        now_ms: i64,
        state: JobState,
        code: &'static str,
    ) -> Result<JobView, ServiceError> {
        let conn = self.open_conn()?;
        let changed = conn
            .execute(
                &format!(
                    "UPDATE {JOB_TABLE} SET state = ?1, finished_ms = ?2, outcome_code = ?3 \
                     WHERE job_id = ?4 AND state = 'running'"
                ),
                params![state.as_str(), now_ms, code, job_id],
            )
            .map_err(|_| sidecar_write_failed())?;
        if changed != 1 {
            return Err(err(
                "sidecar-state-invalid",
                "claimed job could not be finalized",
            ));
        }
        self.job_view(job_id)?.ok_or_else(sidecar_invalid)
    }

    async fn run_job_if_due(
        &self,
        job_id: &str,
        now_ms: i64,
    ) -> Result<Option<JobView>, ServiceError> {
        let Some(job) = self.load_job(job_id)? else {
            return Ok(None);
        };
        if job.state != JobState::Queued {
            return Ok(None);
        }
        if now_ms > job.approval_expires_at_ms {
            if self.finish_queued(
                job_id,
                now_ms,
                JobState::Missed,
                "approval-expired",
                true,
            )? && let Some(view) = self.job_view(job_id)?
            {
                return Ok(Some(view));
            }
            return Ok(None);
        }
        if job.due_at_ms > now_ms {
            return Ok(None);
        }
        if let Some(occurrence) = self.recurring_occurrence_for_job(job_id)? {
            match recurring::gate_occurrence(self, &occurrence, now_ms, false)? {
                recurring::RecurringGate::Valid => {}
                recurring::RecurringGate::Rejected { code } => {
                    let _ =
                        self.finish_queued(job_id, now_ms, JobState::Missed, code, false)?;
                    if let Some(view) = self.job_view(job_id)?
                        && view.state() == JobState::Missed
                    {
                        return Ok(Some(view));
                    }
                    return Ok(None);
                }
            }
        }
        let current = self.load_current_config(&job.config_id)?;
        let Some(row) = current else {
            if self.finish_queued(job_id, now_ms, JobState::Missed, "config-changed", false)?
                && let Some(view) = self.job_view(job_id)?
            {
                return Ok(Some(view));
            }
            return Ok(None);
        };
        if row.revision != job.config_revision {
            if self.finish_queued(job_id, now_ms, JobState::Missed, "config-changed", false)?
                && let Some(view) = self.job_view(job_id)?
            {
                return Ok(Some(view));
            }
            return Ok(None);
        }
        if !row.enabled
            || self.closed.load(Ordering::SeqCst)
            || self.stopped.load(Ordering::SeqCst)
            || self.paused.load(Ordering::SeqCst)
        {
            return Ok(None);
        }
        let claimed = {
            let conn = self.open_conn()?;
            conn.execute(
                &format!(
                    "UPDATE {JOB_TABLE} SET state = 'running', started_ms = ?1, outcome_code = '' \
                     WHERE job_id = ?2 AND state = 'queued' AND due_at_ms <= ?1 \
                     AND approval_expires_at_ms >= ?1"
                ),
                params![now_ms, job_id],
            )
            .map_err(|_| sidecar_write_failed())?
        };
        if claimed != 1 {
            return Ok(None);
        }
        self.execute_claimed_job(job_id, now_ms).await.map(Some)
    }

    async fn execute_claimed_job(
        &self,
        job_id: &str,
        now_ms: i64,
    ) -> Result<JobView, ServiceError> {
        let job = self
            .load_job(job_id)?
            .filter(|row| row.state == JobState::Running)
            .ok_or_else(|| {
                err(
                    "sidecar-state-invalid",
                    "claimed job state is inconsistent",
                )
            })?;
        if self.closed.load(Ordering::SeqCst) {
            return self.finish_running(job_id, now_ms, JobState::Stopped, "service-closed");
        }
        if self.stopped.load(Ordering::SeqCst) {
            return self.finish_running(job_id, now_ms, JobState::Stopped, "run-stopped");
        }
        if self.paused.load(Ordering::SeqCst) {
            return self.finish_running(job_id, now_ms, JobState::Stopped, "service-paused");
        }
        if now_ms > job.approval_expires_at_ms {
            return self.finish_running(job_id, now_ms, JobState::Missed, "approval-expired");
        }
        let Some(row) = self.load_current_config(&job.config_id)? else {
            return self.finish_running(job_id, now_ms, JobState::Missed, "config-changed");
        };
        if row.revision != job.config_revision {
            return self.finish_running(job_id, now_ms, JobState::Missed, "config-changed");
        }
        if !row.enabled {
            return self.finish_running(job_id, now_ms, JobState::Missed, "config-disabled");
        }
        let bundle = match self.load_bundle(&row) {
            Ok(bundle) => bundle,
            Err(error) => {
                return self.finish_running(job_id, now_ms, JobState::Failed, error.code());
            }
        };
        let recurring_occurrence = self.recurring_occurrence_for_job(job_id)?;
        let source_run_id = recurring_occurrence
            .as_ref()
            .map(|occurrence| occurrence.run_id.as_str())
            .unwrap_or(row.source_run_id.as_str());
        if source_run_id != job.source_run_id {
            return self.finish_running(job_id, now_ms, JobState::Failed, "source-changed");
        }
        let snapshot = match load_completed_snapshot(
            &self.ordinary_store_dir,
            &row.source_task_id,
            source_run_id,
        ) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                return self.finish_running(job_id, now_ms, JobState::Failed, error.code());
            }
        };
        let export_config =
            match build_export_config(row.engine, &bundle.schema, &bundle.table, &row.columns) {
                Ok(config) => config,
                Err(error) => {
                    return self.finish_running(job_id, now_ms, JobState::Failed, error.code());
                }
            };
        let plan = match build_export_plan(&export_config, &snapshot) {
            Ok(plan) => plan,
            Err(error) => {
                return self.finish_running(job_id, now_ms, JobState::Failed, error.code());
            }
        };
        let Some(prepared) = plan.prepared_export() else {
            return self.finish_running(job_id, now_ms, JobState::Failed, "empty-source-not-allowed");
        };
        if prepared.plan_digest().to_hex() != job.plan_digest
            || prepared.total_rows() as u64 != job.total_rows
            || prepared.source().task_id() != job.source_task_id
            || prepared.source().run_id() != source_run_id
            || prepared.engine() != job.engine
        {
            return self.finish_running(job_id, now_ms, JobState::Failed, "source-changed");
        }
        let input = build_driver_input(&bundle);
        let request = match transport::build_approval_request(prepared, &input) {
            Ok(request) => request,
            Err(error) => {
                return self.finish_running(job_id, now_ms, JobState::Failed, error.code());
            }
        };
        if request.engine() != row.engine
            || request.schema() != bundle.schema
            || request.table() != bundle.table
            || request.batch_key() != job.batch_key
            || request.payload_digest() != job.payload_digest
            || request.row_count() != job.total_rows as i64
        {
            return self.finish_running(job_id, now_ms, JobState::Failed, "approval-binding-mismatch");
        }
        if let Some(occurrence) = recurring_occurrence {
            match recurring::gate_occurrence(self, &occurrence, now_ms, true)? {
                recurring::RecurringGate::Valid => {
                    if prepared.plan_digest().to_hex() != occurrence.plan_digest
                        || prepared.total_rows() as u64 != occurrence.total_rows
                        || request.engine().as_str() != occurrence.engine.as_str()
                        || request.batch_key() != occurrence.batch_key
                        || request.payload_digest() != occurrence.payload_digest
                        || request.row_count() != occurrence.total_rows as i64
                        || source_digest(prepared, &request) != occurrence.source_digest
                    {
                        return self.finish_running(job_id, now_ms, JobState::Failed, "source-changed");
                    }
                }
                recurring::RecurringGate::Rejected { code } => {
                    return self.finish_running(job_id, now_ms, JobState::Missed, code);
                }
            }
        }
        if self.closed.load(Ordering::SeqCst) {
            return self.finish_running(job_id, now_ms, JobState::Stopped, "service-closed");
        }
        if self.stopped.load(Ordering::SeqCst) {
            return self.finish_running(job_id, now_ms, JobState::Stopped, "run-stopped");
        }
        if self.paused.load(Ordering::SeqCst) {
            return self.finish_running(job_id, now_ms, JobState::Stopped, "service-paused");
        }
        if now_ms > job.approval_expires_at_ms {
            return self.finish_running(job_id, now_ms, JobState::Missed, "approval-expired");
        }
        let approval = RunApproval::approve_explicitly(request);
        let task = ServiceExecution {
            plan: prepared,
            input: &input,
            approval: &approval,
            stop: &self.stopped,
        };
        let outcome = with_timeout(
            self.backend.execute(task),
            Duration::from_millis(self.timeout_ms),
        )
        .await;
        let (state, code) = match outcome {
            Err(()) => (JobState::Unknown, "execution-timeout"),
            Ok(Ok(RunOutcome::Committed)) => (JobState::Saved, "saved"),
            Ok(Ok(RunOutcome::AlreadyCommitted)) => (JobState::Already, "already-committed"),
            Ok(Ok(RunOutcome::Conflict)) => (JobState::Conflict, "conflict"),
            Ok(Ok(RunOutcome::Unknown)) => (JobState::Unknown, "commit-unknown"),
            Ok(Ok(RunOutcome::RolledBack(error))) if error.code() == "run-stopped" => {
                (JobState::Stopped, "run-stopped")
            }
            Ok(Ok(RunOutcome::RolledBack(error))) => (JobState::Failed, error.code()),
            Ok(Err(error)) => (JobState::Failed, error.code()),
        };
        self.finish_running(job_id, now_ms, state, code)
    }
}