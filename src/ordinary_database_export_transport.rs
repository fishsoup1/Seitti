//! R120-C dual-driver transport boundary for the R120-A database export plan.
//!
//! This module is deliberately not wired into the application or any product
//! entry point. Connection coordinates are separate in-memory fields (`host`,
//! `port`, `database`, `schema`, `table`, `user`, and an in-memory `password`),
//! never a URL or stored secret. Driver options require server-certificate and
//! hostname verification: MySQL `VerifyIdentity` and PostgreSQL `VerifyFull`.
//!
//! R120-C safety invariants:
//! - The old product-facing `DriverTarget::connect` and
//!   `execute_prepared_export` entries fail closed: there is no product host
//!   that can provide the explicit exact-target/data approval object yet.
//! - The legacy ledger runner exists only for synthetic connector tests; no
//!   real sqlx session implements the per-batch connector trait.
//! - Internal sqlx MySQL/PostgreSQL whole-run functions require an explicit
//!   `RunApproval` whose fields exactly match the target and data digest. They
//!   perform read-only engine/catalog preflight, then run exactly one
//!   transaction that inserts one remote `opensilk_ingest_receipts` row, sends
//!   every planned row with bound parameters, and commits once.
//! - A unique receipt conflict rolls back and re-selects the same batch key; a
//!   matching digest/row count is `AlreadyCommitted`, anything else is
//!   `Conflict`. Pre-commit failures and stops roll back. A commit error is
//!   always `Unknown` and is never resent.
//! - Errors contain only static codes/details. Passwords, connection fields,
//!   SQL parameter values, and database server error strings never appear in
//!   errors, Debug output, or logs.

use crate::ordinary_database_export_plan::{
    BatchOutcome, CellValue, ColumnType, DatabaseEngine, ExportBatch, ExportLedger, ExportReceipt,
    MAX_COLUMNS, MAX_SNAPSHOT_ROWS, MAX_TEXT_BYTES, PreparedExport, StatementColumn,
    valid_decimal,
};
#[cfg(test)]
use crate::ordinary_database_export_plan::{
    ContractError, LedgerBatchState, claim_batch_durable, record_outcome_durable,
};
use sha2::{Digest, Sha256};
use sqlx::mysql::{MySqlConnectOptions, MySqlConnection, MySqlRow, MySqlSslMode};
use sqlx::postgres::{PgConnectOptions, PgConnection, PgSslMode};
use sqlx::types::BigDecimal;
use sqlx::{ConnectOptions, MySql, Postgres, Row};
#[cfg(test)]
use sqlx::Connection;
use std::fmt;
use std::future::Future;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

const MAX_HOST_BYTES: usize = 255;
const MAX_FIELD_BYTES: usize = 255;
const MAX_PASSWORD_BYTES: usize = 8_192;
const MAX_STATEMENT_BYTES: usize = 65_536;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransportError {
    code: &'static str,
    detail: &'static str,
    batch_index: Option<u32>,
}

impl TransportError {
    /// Create an error from static, non-sensitive text. Callers must never pass
    /// connection strings, query values, or driver error strings here.
    pub const fn new(code: &'static str, detail: &'static str) -> Self {
        Self {
            code,
            detail,
            batch_index: None,
        }
    }

    pub const fn code(&self) -> &'static str {
        self.code
    }

    pub const fn detail(&self) -> &'static str {
        self.detail
    }

    pub const fn batch_index(&self) -> Option<u32> {
        self.batch_index
    }

    #[cfg(test)]
    fn with_batch(mut self, batch_index: u32) -> Self {
        if self.batch_index.is_none() {
            self.batch_index = Some(batch_index);
        }
        self
    }

    #[cfg(test)]
    fn from_contract(error: ContractError) -> Self {
        Self {
            code: error.code(),
            detail: error.detail(),
            batch_index: None,
        }
    }
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.batch_index {
            Some(index) => write!(f, "{}: {} (batch {index})", self.code, self.detail),
            None => write!(f, "{}: {}", self.code, self.detail),
        }
    }
}

impl std::error::Error for TransportError {}

/// Classified failure of one claimed batch delivery. `outcome` is restricted
/// to `RolledBack` (commit provably not reached/accepted) or `Unknown`
/// (commit boundary ambiguous).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BatchFailure {
    error: TransportError,
    outcome: BatchOutcome,
}

impl BatchFailure {
    /// Fail before or at the commit boundary with proof that the batch did not
    /// commit. Never use this after an ambiguous COMMIT attempt.
    pub const fn rolled_back(code: &'static str, detail: &'static str) -> Self {
        Self {
            error: TransportError::new(code, detail),
            outcome: BatchOutcome::RolledBack,
        }
    }

    /// The COMMIT boundary was crossed but its result is unknowable.
    pub const fn unknown(code: &'static str, detail: &'static str) -> Self {
        Self {
            error: TransportError::new(code, detail),
            outcome: BatchOutcome::Unknown,
        }
    }

    pub const fn error(&self) -> TransportError {
        self.error
    }

    pub const fn outcome(&self) -> BatchOutcome {
        self.outcome
    }
}

/// Explicit in-memory connection fields supplied by the caller. No URL, DSN,
/// or stored secret reference is accepted. `schema` and `table` must match the
/// prepared export, including `None` schema for an unqualified table. Debug
/// output redacts identity fields and the password.
pub struct DriverTargetInput {
    host: String,
    port: u16,
    database: String,
    schema: Option<String>,
    table: String,
    user: String,
    password: String,
    ssl_ca: Option<String>,
}

impl DriverTargetInput {
    pub fn new(
        host: &str,
        port: u16,
        database: &str,
        schema: Option<&str>,
        table: &str,
        user: &str,
        password: &str,
    ) -> Self {
        Self {
            host: host.to_owned(),
            port,
            database: database.to_owned(),
            schema: schema.map(str::to_owned),
            table: table.to_owned(),
            user: user.to_owned(),
            password: password.to_owned(),
            ssl_ca: None,
        }
    }

    /// Attach an explicit PEM CA file used only for this target's TLS
    /// verification. No system trust-store entry is added or modified.
    pub fn with_ssl_ca(mut self, ssl_ca: &str) -> Self {
        self.ssl_ca = Some(ssl_ca.to_owned());
        self
    }

    #[cfg(test)]
    pub(crate) fn host(&self) -> &str {
        &self.host
    }

    #[cfg(test)]
    pub(crate) const fn port(&self) -> u16 {
        self.port
    }

    #[cfg(test)]
    pub(crate) fn database(&self) -> &str {
        &self.database
    }

    #[cfg(test)]
    pub(crate) fn schema(&self) -> Option<&str> {
        self.schema.as_deref()
    }

    #[cfg(test)]
    pub(crate) fn table(&self) -> &str {
        &self.table
    }

    #[cfg(test)]
    pub(crate) fn user(&self) -> &str {
        &self.user
    }

    #[cfg(test)]
    pub(crate) fn ssl_ca(&self) -> Option<&str> {
        self.ssl_ca.as_deref()
    }

    fn validate(&self) -> Result<(), TransportError> {
        if !valid_host(&self.host) {
            return Err(TransportError::new(
                "target-host-invalid",
                "target host must be a single hostname or IP literal without URL syntax",
            ));
        }
        if self.port == 0 {
            return Err(TransportError::new(
                "target-port-invalid",
                "target port must be between 1 and 65535",
            ));
        }
        if !valid_field(&self.database) {
            return Err(TransportError::new(
                "target-database-invalid",
                "target database is empty, too long, or contains control characters",
            ));
        }
        if let Some(schema) = &self.schema
            && !valid_field(schema)
        {
            return Err(TransportError::new(
                "target-schema-invalid",
                "target schema is empty, too long, or contains control characters",
            ));
        }
        if !valid_field(&self.table) {
            return Err(TransportError::new(
                "target-table-invalid",
                "target table is empty, too long, or contains control characters",
            ));
        }
        if !valid_field(&self.user) {
            return Err(TransportError::new(
                "target-user-invalid",
                "target user is empty, too long, or contains control characters",
            ));
        }
        if self.password.is_empty()
            || self.password.len() > MAX_PASSWORD_BYTES
            || self.password.as_bytes().contains(&0)
        {
            return Err(TransportError::new(
                "target-password-invalid",
                "in-memory password is empty, too long, or contains NUL",
            ));
        }
        if let Some(ssl_ca) = &self.ssl_ca
            && !valid_ca_path(ssl_ca)
        {
            return Err(TransportError::new(
                "target-ssl-ca-invalid",
                "TLS CA path is empty, too long, or contains control characters",
            ));
        }
        Ok(())
    }

    fn matches_plan(&self, plan: &PreparedExport) -> bool {
        self.schema.as_deref() == plan.schema() && self.table == plan.table()
    }
}

impl fmt::Debug for DriverTargetInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DriverTargetInput")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("database", &self.database)
            .field("schema", &self.schema)
            .field("table", &self.table)
            .field("user", &"<redacted>")
            .field("password", &"<redacted>")
            .field("ssl_ca", &self.ssl_ca)
            .finish()
    }
}

const MAX_CA_PATH_BYTES: usize = 4_096;

fn valid_ca_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= MAX_CA_PATH_BYTES
        && !path.bytes().any(|byte| byte.is_ascii_control())
}

fn valid_host(host: &str) -> bool {
    if host.is_empty()
        || host.len() > MAX_HOST_BYTES
        || host.trim() != host
        || host.bytes().filter(|byte| *byte == b':').count() == 1
    {
        return false;
    }
    host.bytes().all(|byte| {
        byte.is_ascii_alphanumeric()
            || matches!(byte, b'.' | b'-' | b'_' | b':' | b'[' | b']' | b'%')
    })
}

fn valid_field(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_FIELD_BYTES
        && value.trim() == value
        && !value.bytes().any(|byte| byte.is_ascii_control())
}

/// A resolved destination driver built from explicit in-memory fields. Connect
/// options contain the password, so this type intentionally has no raw Debug
/// output.
pub struct DriverTarget {
    engine: DatabaseEngine,
    #[allow(dead_code)]
    options: DriverOptions,
}

#[allow(dead_code)]
enum DriverOptions {
    MySql(MySqlConnectOptions),
    PostgreSql(PgConnectOptions),
}

impl DriverTarget {
    pub const fn engine(&self) -> DatabaseEngine {
        self.engine
    }
}

#[cfg(test)]
impl DriverTarget {
    pub(crate) fn test_endpoint(&self) -> (String, u16, String, Option<String>) {
        match &self.options {
            DriverOptions::MySql(options) => (
                options.get_host().to_owned(),
                options.get_port(),
                options.get_username().to_owned(),
                options.get_database().map(str::to_owned),
            ),
            DriverOptions::PostgreSql(options) => (
                options.get_host().to_owned(),
                options.get_port(),
                options.get_username().to_owned(),
                options.get_database().map(str::to_owned),
            ),
        }
    }

    pub(crate) fn test_tls_mode(&self) -> &'static str {
        match &self.options {
            DriverOptions::MySql(options) => match options.get_ssl_mode() {
                MySqlSslMode::VerifyIdentity => "verify-identity",
                _ => "not-verify-identity",
            },
            DriverOptions::PostgreSql(options) => match options.get_ssl_mode() {
                PgSslMode::VerifyFull => "verify-full",
                _ => "not-verify-full",
            },
        }
    }

    /// Test-only connection path for the ignored R120-D fixture acceptance.
    /// Product code can never call this: `DriverTarget::connect` remains
    /// permanently fail-closed.
    pub(crate) async fn test_connect_mysql(&self) -> Result<MySqlConnection, TransportError> {
        match &self.options {
            DriverOptions::MySql(options) => MySqlConnection::connect_with(options)
                .await
                .map_err(|_| {
                    TransportError::new(
                        "test-connect-failed",
                        "MySQL fixture connection failed",
                    )
                }),
            DriverOptions::PostgreSql(_) => Err(TransportError::new(
                "driver-engine-mismatch",
                "test MySQL connection requires a MySQL target",
            )),
        }
    }

    /// Test-only connection path for the ignored R120-D fixture acceptance.
    pub(crate) async fn test_connect_postgres(&self) -> Result<PgConnection, TransportError> {
        match &self.options {
            DriverOptions::PostgreSql(options) => PgConnection::connect_with(options)
                .await
                .map_err(|_| {
                    TransportError::new(
                        "test-connect-failed",
                        "PostgreSQL fixture connection failed",
                    )
                }),
            DriverOptions::MySql(_) => Err(TransportError::new(
                "driver-engine-mismatch",
                "test PostgreSQL connection requires a PostgreSQL target",
            )),
        }
    }
}

impl fmt::Debug for DriverTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DriverTarget")
            .field("engine", &self.engine)
            .field("options", &"<redacted>")
            .finish()
    }
}

/// Synthetic/internal batch-session contract retained only so contract tests
/// can exercise the legacy ledger runner without a database. No real sqlx
/// connection implements this trait.
pub trait ExportSession {
    fn send_batch<'a>(
        &'a mut self,
        plan: &'a PreparedExport,
        batch: &'a ExportBatch,
    ) -> impl Future<Output = Result<(), BatchFailure>> + Send + 'a;
}

/// Opens one session for a prepared export. The only real driver target is
/// permanently closed to product callers until an explicit approval host
/// exists; the contract harness supplies a synthetic connector.
pub trait ExportConnector {
    type Session: ExportSession;

    fn connect<'a>(
        &'a self,
        plan: &'a PreparedExport,
    ) -> impl Future<Output = Result<Self::Session, TransportError>> + Send + 'a;
}

/// Inert placeholder returned by `DriverTarget::connect`; it cannot perform
/// network I/O or execute work.
#[derive(Debug)]
pub struct ClosedRealSession;

/// Validate every transport-side invariant of a prepared export without
/// reading credentials or touching a network.
pub fn validate_prepared_export(plan: &PreparedExport) -> Result<(), TransportError> {
    let engine = plan.engine();
    let statement = plan.statement();
    if statement.engine() != engine {
        return Err(TransportError::new(
            "plan-engine-mismatch",
            "statement template engine does not match the prepared export engine",
        ));
    }
    validate_statement_shape(engine, statement.sql(), statement.parameter_count())?;

    let columns = statement.columns();
    if columns.is_empty()
        || columns.len() > MAX_COLUMNS
        || columns.len() != statement.parameter_count()
    {
        return Err(TransportError::new(
            "plan-shape-invalid",
            "statement column metadata is inconsistent",
        ));
    }
    for column in columns {
        if column.target().is_empty() {
            return Err(TransportError::new(
                "plan-shape-invalid",
                "statement column target is empty",
            ));
        }
    }

    let batches = plan.batches();
    if batches.is_empty() {
        return Err(TransportError::new(
            "plan-shape-invalid",
            "prepared export has no batches",
        ));
    }
    let mut expected_first_row = 0usize;
    let mut total_rows = 0usize;
    for (position, batch) in batches.iter().enumerate() {
        if batch.index() as usize != position
            || batch.row_count() == 0
            || batch.parameters().len() != batch.row_count()
            || batch.first_row() != expected_first_row
            || batch.payload_bytes() == 0
        {
            return Err(TransportError::new(
                "plan-batch-invalid",
                "prepared batch metadata is inconsistent",
            ));
        }
        for row in batch.parameters() {
            if row.len() != columns.len() {
                return Err(TransportError::new(
                    "plan-batch-invalid",
                    "prepared batch row width does not match the statement",
                ));
            }
            for (value, column) in row.iter().zip(columns) {
                if !cell_matches(value, column) {
                    return Err(TransportError::new(
                        "plan-cell-invalid",
                        "prepared cell does not match its column contract",
                    ));
                }
            }
        }
        expected_first_row = expected_first_row
            .checked_add(batch.row_count())
            .ok_or_else(|| {
                TransportError::new("plan-batch-invalid", "prepared batch row range overflows")
            })?;
        total_rows = total_rows.checked_add(batch.row_count()).ok_or_else(|| {
            TransportError::new("plan-batch-invalid", "prepared batch row total overflows")
        })?;
    }
    if total_rows != plan.total_rows() || total_rows > MAX_SNAPSHOT_ROWS {
        return Err(TransportError::new(
            "plan-batch-invalid",
            "prepared batch rows do not match the prepared export total",
        ));
    }
    Ok(())
}

/// Validate the single-statement INSERT shape for the selected engine. This is
/// defense in depth around the plan builder; it rejects multi-statement text,
/// comments, and placeholder/parameter mismatches before any driver runs.
pub fn validate_statement_shape(
    engine: DatabaseEngine,
    sql: &str,
    parameter_count: usize,
) -> Result<(), TransportError> {
    let invalid = || {
        TransportError::new(
            "plan-statement-invalid",
            "statement is not a single parameterized INSERT template",
        )
    };
    if parameter_count == 0 || parameter_count > MAX_COLUMNS {
        return Err(TransportError::new(
            "plan-shape-invalid",
            "statement parameter count is outside the supported range",
        ));
    }
    if sql.is_empty()
        || sql.len() > MAX_STATEMENT_BYTES
        || !sql.starts_with("INSERT INTO ")
        || sql
            .bytes()
            .any(|byte| matches!(byte, b';' | b'\0' | b'\n' | b'\r'))
        || sql.contains("--")
        || sql.contains("/*")
        || sql.contains("*/")
    {
        return Err(invalid());
    }

    match engine {
        DatabaseEngine::MySql => {
            if sql.bytes().filter(|byte| *byte == b'?').count() != parameter_count {
                return Err(invalid());
            }
        }
        DatabaseEngine::PostgreSql => {
            let bytes = sql.as_bytes();
            let mut index = 0usize;
            let mut expected = 1usize;
            let mut found = 0usize;
            while index < bytes.len() {
                if bytes[index] != b'$' {
                    index += 1;
                    continue;
                }
                let start = index + 1;
                let mut end = start;
                while end < bytes.len() && bytes[end].is_ascii_digit() {
                    end += 1;
                }
                if end == start {
                    return Err(invalid());
                }
                let number = sql[start..end].parse::<usize>().map_err(|_| invalid())?;
                if number != expected {
                    return Err(invalid());
                }
                expected += 1;
                found += 1;
                index = end;
            }
            if found != parameter_count {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

fn cell_matches(value: &CellValue, column: &StatementColumn) -> bool {
    match (value, column.value_type()) {
        (CellValue::Null, _) => column.nullable(),
        (CellValue::Boolean(_), ColumnType::Boolean) => true,
        (CellValue::Integer(_), ColumnType::Integer) => true,
        (CellValue::Text(text), ColumnType::Text) => {
            text.len() <= MAX_TEXT_BYTES && !text.as_bytes().contains(&0)
        }
        (CellValue::Decimal(decimal), ColumnType::Decimal) => valid_decimal(decimal),
        _ => false,
    }
}

/// Build driver options from explicit in-memory target fields. Performs no
/// network I/O and never includes passwords or connection fields in errors.
pub fn resolve_driver_target(
    plan: &PreparedExport,
    input: &DriverTargetInput,
) -> Result<DriverTarget, TransportError> {
    validate_prepared_export(plan)?;
    input.validate()?;
    if !input.matches_plan(plan) {
        return Err(TransportError::new(
            "target-plan-mismatch",
            "target schema or table does not match the prepared export",
        ));
    }

    let engine = plan.engine();
    let options = match engine {
        DatabaseEngine::MySql => {
            let mut options = MySqlConnectOptions::new()
                .host(&input.host)
                .port(input.port)
                .username(&input.user)
                .password(&input.password)
                .database(&input.database)
                .ssl_mode(MySqlSslMode::VerifyIdentity)
                .disable_statement_logging();
            if let Some(ssl_ca) = &input.ssl_ca {
                options = options.ssl_ca(ssl_ca);
            }
            DriverOptions::MySql(options)
        }
        DatabaseEngine::PostgreSql => {
            // The passfile-reading constructor is avoided; endpoint, identity,
            // database, and TLS-mode fields are all overwritten below.
            let mut options = PgConnectOptions::new_without_pgpass()
                .host(&input.host)
                .port(input.port)
                .username(&input.user)
                .password(&input.password)
                .database(&input.database)
                .ssl_mode(PgSslMode::VerifyFull)
                // Neutralize any environment-derived CA path; native roots remain active.
                .ssl_root_cert_from_pem(Vec::new())
                .disable_statement_logging();
            if let Some(ssl_ca) = &input.ssl_ca {
                options = options.ssl_root_cert(ssl_ca);
            }
            DriverOptions::PostgreSql(options)
        }
    };
    Ok(DriverTarget { engine, options })
}

#[cfg(test)]
enum ExecutionState {
    Done(ExportReceipt),
    Pending(Vec<u32>),
}

#[cfg(test)]
fn inspect_ledger(
    plan: &PreparedExport,
    ledger: &ExportLedger,
) -> Result<ExecutionState, TransportError> {
    ledger
        .validate_against(plan)
        .map_err(TransportError::from_contract)?;
    let mut pending: Option<Vec<u32>> = None;
    for entry in ledger.entries() {
        match entry.state() {
            LedgerBatchState::Committed => {
                if pending.is_some() {
                    return Err(TransportError::new(
                        "ledger-state-invalid",
                        "ledger has a non-committed batch before a later committed batch",
                    ));
                }
            }
            LedgerBatchState::Pending => {
                pending
                    .get_or_insert_with(Vec::new)
                    .push(entry.batch_index());
            }
            LedgerBatchState::Claimed
            | LedgerBatchState::RolledBack
            | LedgerBatchState::Unknown => {
                if pending.is_some() {
                    return Err(TransportError::new(
                        "ledger-state-invalid",
                        "ledger has a pending batch before a terminal batch",
                    ));
                }
                return ledger
                    .receipt(plan)
                    .map(ExecutionState::Done)
                    .map_err(TransportError::from_contract);
            }
        }
    }
    match pending {
        Some(indices) => Ok(ExecutionState::Pending(indices)),
        None => ledger
            .receipt(plan)
            .map(ExecutionState::Done)
            .map_err(TransportError::from_contract),
    }
}

/// Run the legacy per-batch local-ledger protocol against a synthetic
/// connector. Compiled only for unit tests; no real sqlx session implements
/// the connector trait and this runner is unreachable from product code.
#[cfg(test)]
pub async fn execute_with_connector<C: ExportConnector>(
    plan: &PreparedExport,
    ledger: &mut ExportLedger,
    ledger_path: &Path,
    connector: &C,
) -> Result<ExportReceipt, TransportError> {
    validate_prepared_export(plan)?;
    let pending = match inspect_ledger(plan, ledger)? {
        ExecutionState::Done(receipt) => return Ok(receipt),
        ExecutionState::Pending(pending) => pending,
    };
    let mut session = connector.connect(plan).await?;
    run_synthetic_connector_batches(plan, ledger, ledger_path, &mut session, &pending).await
}

/// Legacy product-facing entry point. It is permanently fail-closed because no
/// explicit exact-target/data approval host exists yet; no connection or
/// per-batch commit can occur through this function.
pub async fn execute_prepared_export(
    _plan: &PreparedExport,
    _ledger: &mut ExportLedger,
    _ledger_path: &Path,
    _input: &DriverTargetInput,
) -> Result<ExportReceipt, TransportError> {
    Err(TransportError::new(
        "approval-required",
        "real database export requires an explicit exact-target and data approval host",
    ))
}

#[cfg(test)]
async fn run_synthetic_connector_batches<S: ExportSession>(
    plan: &PreparedExport,
    ledger: &mut ExportLedger,
    ledger_path: &Path,
    session: &mut S,
    pending: &[u32],
) -> Result<ExportReceipt, TransportError> {
    for &batch_index in pending {
        let batch = plan
            .batches()
            .get(batch_index as usize)
            .filter(|batch| batch.index() == batch_index)
            .ok_or_else(|| {
                TransportError::new(
                    "ledger-state-invalid",
                    "ledger references a batch outside the prepared export",
                )
            })?;

        claim_batch_durable(plan, ledger, ledger_path, batch.index())
            .map_err(|error| TransportError::from_contract(error).with_batch(batch.index()))?;

        match session.send_batch(plan, batch).await {
            Ok(()) => {
                record_outcome_durable(
                    plan,
                    ledger,
                    ledger_path,
                    batch.index(),
                    BatchOutcome::Committed,
                )
                .map_err(|error| TransportError::from_contract(error).with_batch(batch.index()))?;
            }
            Err(failure) => {
                record_outcome_durable(plan, ledger, ledger_path, batch.index(), failure.outcome())
                    .map_err(|error| {
                        TransportError::from_contract(error).with_batch(batch.index())
                    })?;
                return Err(failure.error().with_batch(batch.index()));
            }
        }
    }
    ledger.receipt(plan).map_err(TransportError::from_contract)
}

impl ExportConnector for DriverTarget {
    type Session = ClosedRealSession;

    async fn connect<'a>(
        &'a self,
        _plan: &'a PreparedExport,
    ) -> Result<Self::Session, TransportError> {
        Err(TransportError::new(
            "approval-required",
            "real database export requires an explicit exact-target and data approval host",
        ))
    }
}

impl ExportSession for ClosedRealSession {
    async fn send_batch<'a>(
        &'a mut self,
        _plan: &'a PreparedExport,
        _batch: &'a ExportBatch,
    ) -> Result<(), BatchFailure> {
        Err(BatchFailure::rolled_back(
            "approval-required",
            "real database export requires an explicit exact-target and data approval host",
        ))
    }
}

/// Fixed remote receipt ledger table name inside the target's explicit schema.
pub const REMOTE_RECEIPT_TABLE: &str = "opensilk_ingest_receipts";

const RECEIPT_COLUMN_BATCH_KEY: &str = "batch_key";
const RECEIPT_COLUMN_PAYLOAD_DIGEST: &str = "payload_digest";
const RECEIPT_COLUMN_ROW_COUNT: &str = "row_count";
const BATCH_KEY_DOMAIN: &[u8] = b"opensilk.r120c.batch-key.v1";
const PAYLOAD_DIGEST_DOMAIN: &[u8] = b"opensilk.r120c.payload-digest.v1";

fn hash_field(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_be_bytes());
    hasher.update(bytes);
}

fn finish_hex(hasher: Sha256) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = hasher.finalize();
    let mut output = String::with_capacity(64);
    for byte in digest {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

fn column_type_tag(column_type: ColumnType) -> u8 {
    match column_type {
        ColumnType::Text => 1,
        ColumnType::Integer => 2,
        ColumnType::Boolean => 3,
        ColumnType::Decimal => 4,
    }
}

/// Stable remote receipt key derived only from source task/run and canonical
/// target coordinates (host, port, database, schema, table). Mapping edits,
/// revisions, and individual batch boundaries never enter this digest.
pub fn derive_batch_key(
    plan: &PreparedExport,
    input: &DriverTargetInput,
) -> Result<String, TransportError> {
    validate_prepared_export(plan)?;
    input.validate()?;
    if !input.matches_plan(plan) {
        return Err(TransportError::new(
            "target-plan-mismatch",
            "target schema or table does not match the prepared export",
        ));
    }
    let canonical_host = input.host.to_ascii_lowercase();
    let canonical_port = input.port.to_string();
    let schema = input.schema.as_deref().unwrap_or("");
    let mut hasher = Sha256::new();
    hash_field(&mut hasher, BATCH_KEY_DOMAIN);
    hash_field(&mut hasher, plan.source().task_id().as_bytes());
    hash_field(&mut hasher, plan.source().run_id().as_bytes());
    hash_field(&mut hasher, canonical_host.as_bytes());
    hash_field(&mut hasher, canonical_port.as_bytes());
    hash_field(&mut hasher, input.database.as_bytes());
    hash_field(&mut hasher, schema.as_bytes());
    hash_field(&mut hasher, input.table.as_bytes());
    Ok(finish_hex(hasher))
}

/// Exact ordered payload digest over the statement, destination columns and
/// mapping types/nullability, and every cell value's type tag and bytes.
pub fn compute_payload_digest(plan: &PreparedExport) -> Result<String, TransportError> {
    validate_prepared_export(plan)?;
    let statement = plan.statement();
    let columns = statement.columns();
    let mut hasher = Sha256::new();
    hash_field(&mut hasher, PAYLOAD_DIGEST_DOMAIN);
    hash_field(&mut hasher, plan.engine().as_str().as_bytes());
    hash_field(
        &mut hasher,
        plan.schema().unwrap_or("").as_bytes(),
    );
    hash_field(&mut hasher, plan.table().as_bytes());
    hash_field(&mut hasher, statement.sql().as_bytes());
    hasher.update((columns.len() as u64).to_be_bytes());
    for column in columns {
        hash_field(&mut hasher, column.target().as_bytes());
        hasher.update([column_type_tag(column.value_type())]);
        hasher.update([u8::from(column.nullable())]);
    }
    hasher.update((plan.total_rows() as u64).to_be_bytes());
    for batch in plan.batches() {
        for row in batch.parameters() {
            hasher.update((row.len() as u64).to_be_bytes());
            for cell in row {
                match cell {
                    CellValue::Null => hasher.update([0]),
                    CellValue::Boolean(value) => {
                        hasher.update([1]);
                        hasher.update([u8::from(*value)]);
                    }
                    CellValue::Integer(value) => {
                        hasher.update([2]);
                        hasher.update(value.to_be_bytes());
                    }
                    CellValue::Decimal(value) => {
                        hasher.update([3]);
                        hash_field(&mut hasher, value.as_bytes());
                    }
                    CellValue::Text(value) => {
                        hasher.update([4]);
                        hash_field(&mut hasher, value.as_bytes());
                    }
                }
            }
        }
    }
    Ok(finish_hex(hasher))
}

/// Exact target and payload approval request shown to the user before any real
/// database connection may execute. No password or connection string is held.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunApprovalRequest {
    engine: DatabaseEngine,
    host: String,
    port: u16,
    database: String,
    schema: String,
    table: String,
    batch_key: String,
    payload_digest: String,
    row_count: i64,
}

impl RunApprovalRequest {
    pub const fn engine(&self) -> DatabaseEngine {
        self.engine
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

    pub fn batch_key(&self) -> &str {
        &self.batch_key
    }

    pub fn payload_digest(&self) -> &str {
        &self.payload_digest
    }

    pub const fn row_count(&self) -> i64 {
        self.row_count
    }
}

/// Explicit user consent for one exact target and payload. Must only be
/// constructed after showing `RunApprovalRequest` to the user and receiving
/// explicit consent for every field; no product host exists yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunApproval {
    request: RunApprovalRequest,
}

impl RunApproval {
    pub fn approve_explicitly(request: RunApprovalRequest) -> Self {
        Self { request }
    }

    pub fn request(&self) -> &RunApprovalRequest {
        &self.request
    }
}

pub fn build_approval_request(
    plan: &PreparedExport,
    input: &DriverTargetInput,
) -> Result<RunApprovalRequest, TransportError> {
    validate_prepared_export(plan)?;
    input.validate()?;
    if !input.matches_plan(plan) {
        return Err(TransportError::new(
            "target-plan-mismatch",
            "target schema or table does not match the prepared export",
        ));
    }
    if input.table == REMOTE_RECEIPT_TABLE || plan.table() == REMOTE_RECEIPT_TABLE {
        return Err(TransportError::new(
            "target-table-reserved",
            "the remote receipt ledger table name is reserved",
        ));
    }
    let Some(schema) = input.schema.as_deref() else {
        return Err(TransportError::new(
            "schema-required",
            "remote receipt and transaction require an explicit schema",
        ));
    };
    if plan.schema() != Some(schema) {
        return Err(TransportError::new(
            "target-plan-mismatch",
            "target schema does not match the prepared export schema",
        ));
    }
    let batch_key = derive_batch_key(plan, input)?;
    let payload_digest = compute_payload_digest(plan)?;
    let row_count = i64::try_from(plan.total_rows()).map_err(|_| {
        TransportError::new("row-count-overflow", "prepared export row count does not fit BIGINT")
    })?;
    Ok(RunApprovalRequest {
        engine: plan.engine(),
        host: input.host.clone(),
        port: input.port,
        database: input.database.clone(),
        schema: schema.to_owned(),
        table: input.table.clone(),
        batch_key,
        payload_digest,
        row_count,
    })
}

pub fn validate_approved_run(
    plan: &PreparedExport,
    input: &DriverTargetInput,
    approval: &RunApproval,
) -> Result<RunApprovalRequest, TransportError> {
    let expected = build_approval_request(plan, input)?;
    if approval.request() != &expected {
        return Err(TransportError::new(
            "approval-mismatch",
            "explicit approval does not match the exact target and payload",
        ));
    }
    Ok(expected)
}

/// Metadata observed by read-only preflight queries before any write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableInspection {
    pub name: String,
    pub table_type: String,
    pub engine: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerColumnInspection {
    pub name: String,
    pub data_type: String,
    pub max_chars: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerPrimaryKeyInspection {
    pub columns: Vec<String>,
    pub unique: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunPreflightSnapshot {
    pub ledger_table: Option<TableInspection>,
    pub target_table: Option<TableInspection>,
    pub ledger_columns: Vec<LedgerColumnInspection>,
    pub ledger_primary_key: Option<LedgerPrimaryKeyInspection>,
    pub mysql_sql_mode: Option<String>,
}

fn is_char_type(data_type: &str) -> bool {
    matches!(data_type.to_ascii_lowercase().as_str(), "char" | "character")
}

fn is_bigint_type(data_type: &str) -> bool {
    matches!(data_type.to_ascii_lowercase().as_str(), "bigint" | "int8")
}

fn ledger_column_shape_valid(columns: &[LedgerColumnInspection]) -> bool {
    if columns.len() != 3 {
        return false;
    }
    let mut batch_key = false;
    let mut payload_digest = false;
    let mut row_count = false;
    for column in columns {
        if column.name == RECEIPT_COLUMN_BATCH_KEY {
            if batch_key
                || !is_char_type(&column.data_type)
                || column.max_chars != Some(64)
            {
                return false;
            }
            batch_key = true;
        } else if column.name == RECEIPT_COLUMN_PAYLOAD_DIGEST {
            if payload_digest
                || !is_char_type(&column.data_type)
                || column.max_chars != Some(64)
            {
                return false;
            }
            payload_digest = true;
        } else if column.name == RECEIPT_COLUMN_ROW_COUNT {
            if row_count || !is_bigint_type(&column.data_type) || column.max_chars.is_some() {
                return false;
            }
            row_count = true;
        } else {
            return false;
        }
    }
    batch_key && payload_digest && row_count
}

fn ledger_primary_key_valid(primary_key: &Option<LedgerPrimaryKeyInspection>) -> bool {
    matches!(
        primary_key,
        Some(key) if key.unique && key.columns.len() == 1 && key.columns[0] == RECEIPT_COLUMN_BATCH_KEY
    )
}

fn mysql_sql_mode_is_strict(sql_mode: &str) -> bool {
    sql_mode.split(',').any(|mode| {
        matches!(
            mode.trim().to_ascii_uppercase().as_str(),
            "STRICT_TRANS_TABLES" | "STRICT_ALL_TABLES"
        )
    })
}

fn validate_ledger_shape(
    snapshot: &RunPreflightSnapshot,
    shape_error: TransportError,
    key_error: TransportError,
) -> Result<(), TransportError> {
    if !ledger_column_shape_valid(&snapshot.ledger_columns) {
        return Err(shape_error);
    }
    if !ledger_primary_key_valid(&snapshot.ledger_primary_key) {
        return Err(key_error);
    }
    Ok(())
}

fn validate_mysql_table(
    inspection: Option<&TableInspection>,
    expected_name: &str,
    missing_error: TransportError,
    kind_error: TransportError,
    engine_error: TransportError,
) -> Result<(), TransportError> {
    let table = inspection.ok_or(missing_error)?;
    if table.name != expected_name {
        return Err(kind_error);
    }
    if !table.table_type.eq_ignore_ascii_case("BASE TABLE") {
        return Err(kind_error);
    }
    match table.engine.as_deref() {
        Some(engine) if engine.eq_ignore_ascii_case("InnoDB") => Ok(()),
        _ => Err(engine_error),
    }
}

pub fn validate_mysql_preflight(
    schema: &str,
    target_table: &str,
    snapshot: &RunPreflightSnapshot,
) -> Result<(), TransportError> {
    if schema.is_empty() || target_table.is_empty() || target_table == REMOTE_RECEIPT_TABLE {
        return Err(TransportError::new(
            "mysql-preflight-invalid",
            "MySQL preflight requires an explicit schema and a non-reserved target table",
        ));
    }
    validate_mysql_table(
        snapshot.ledger_table.as_ref(),
        REMOTE_RECEIPT_TABLE,
        TransportError::new(
            "mysql-ledger-table-missing",
            "MySQL receipt ledger table was not found in the target schema",
        ),
        TransportError::new(
            "mysql-ledger-not-base-table",
            "MySQL receipt ledger must be a base table",
        ),
        TransportError::new(
            "mysql-ledger-not-innodb",
            "MySQL receipt ledger must use the InnoDB engine",
        ),
    )?;
    validate_mysql_table(
        snapshot.target_table.as_ref(),
        target_table,
        TransportError::new(
            "mysql-target-table-missing",
            "MySQL target table was not found in the target schema",
        ),
        TransportError::new(
            "mysql-target-not-base-table",
            "MySQL target must be a base table",
        ),
        TransportError::new(
            "mysql-target-not-innodb",
            "MySQL target table must use the InnoDB engine",
        ),
    )?;
    validate_ledger_shape(
        snapshot,
        TransportError::new(
            "mysql-ledger-shape-invalid",
            "MySQL receipt ledger columns do not match the fixed shape",
        ),
        TransportError::new(
            "mysql-ledger-primary-key-invalid",
            "MySQL receipt ledger must have a unique single-column primary key on batch_key",
        ),
    )?;
    let Some(sql_mode) = snapshot.mysql_sql_mode.as_deref() else {
        return Err(TransportError::new(
            "mysql-strict-mode-required",
            "MySQL session SQL mode must be strict",
        ));
    };
    if !mysql_sql_mode_is_strict(sql_mode) {
        return Err(TransportError::new(
            "mysql-strict-mode-required",
            "MySQL session SQL mode must contain strict mode",
        ));
    }
    Ok(())
}

pub fn validate_postgres_preflight(
    schema: &str,
    target_table: &str,
    snapshot: &RunPreflightSnapshot,
) -> Result<(), TransportError> {
    if schema.is_empty() || target_table.is_empty() || target_table == REMOTE_RECEIPT_TABLE {
        return Err(TransportError::new(
            "postgres-preflight-invalid",
            "PostgreSQL preflight requires an explicit schema and a non-reserved target table",
        ));
    }
    let ledger = snapshot.ledger_table.as_ref().ok_or_else(|| {
        TransportError::new(
            "postgres-ledger-table-missing",
            "PostgreSQL receipt ledger table was not found in the target schema",
        )
    })?;
    if ledger.name != REMOTE_RECEIPT_TABLE || ledger.table_type != "r" {
        return Err(TransportError::new(
            "postgres-ledger-not-base-table",
            "PostgreSQL receipt ledger must be an ordinary base table",
        ));
    }
    let target = snapshot.target_table.as_ref().ok_or_else(|| {
        TransportError::new(
            "postgres-target-table-missing",
            "PostgreSQL target table was not found in the target schema",
        )
    })?;
    if target.name != target_table || target.table_type != "r" {
        return Err(TransportError::new(
            "postgres-target-not-base-table",
            "PostgreSQL target must be an ordinary base table",
        ));
    }
    validate_ledger_shape(
        snapshot,
        TransportError::new(
            "postgres-ledger-shape-invalid",
            "PostgreSQL receipt ledger columns do not match the fixed shape",
        ),
        TransportError::new(
            "postgres-ledger-primary-key-invalid",
            "PostgreSQL receipt ledger must have a unique single-column primary key on batch_key",
        ),
    )?;
    Ok(())
}

#[allow(dead_code)]
fn preflight_decode_error(dialect: &'static str) -> TransportError {
    if dialect == "mysql" {
        TransportError::new(
            "mysql-preflight-decode-failed",
            "MySQL preflight metadata could not be decoded",
        )
    } else {
        TransportError::new(
            "postgres-preflight-decode-failed",
            "PostgreSQL preflight metadata could not be decoded",
        )
    }
}

fn decode_mysql_text_column(
    row: &MySqlRow,
    column: &str,
    error: TransportError,
) -> Result<String, TransportError> {
    let bytes: Vec<u8> = row.try_get(column).map_err(|_| error)?;
    String::from_utf8(bytes).map_err(|_| error)
}

#[allow(dead_code)]
async fn read_mysql_preflight_snapshot(
    connection: &mut MySqlConnection,
    schema: &str,
    target_table: &str,
) -> Result<RunPreflightSnapshot, TransportError> {
    let table_rows = sqlx::query(
        "SELECT TABLE_NAME, TABLE_TYPE, ENGINE FROM information_schema.TABLES \
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (?, ?)",
    )
    .bind(schema)
    .bind(REMOTE_RECEIPT_TABLE)
    .bind(target_table)
    .fetch_all(&mut *connection)
    .await
    .map_err(|_| {
        TransportError::new(
            "mysql-preflight-query-failed",
            "MySQL table preflight query failed",
        )
    })?;
    let mut ledger_table = None;
    let mut target_info = None;
    for row in table_rows {
        let name: String = row
            .try_get("TABLE_NAME")
            .map_err(|_| preflight_decode_error("mysql"))?;
        let table_type =
            decode_mysql_text_column(&row, "TABLE_TYPE", preflight_decode_error("mysql"))?;
        let engine: Option<String> = row
            .try_get("ENGINE")
            .map_err(|_| preflight_decode_error("mysql"))?;
        let inspection = TableInspection {
            name: name.clone(),
            table_type,
            engine,
        };
        if name == REMOTE_RECEIPT_TABLE {
            ledger_table = Some(inspection);
        } else if name == target_table {
            target_info = Some(inspection);
        }
    }

    let column_rows = sqlx::query(
        "SELECT COLUMN_NAME, DATA_TYPE, CAST(CHARACTER_MAXIMUM_LENGTH AS UNSIGNED) AS max_chars \
         FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
         ORDER BY ORDINAL_POSITION",
    )
    .bind(schema)
    .bind(REMOTE_RECEIPT_TABLE)
    .fetch_all(&mut *connection)
    .await
    .map_err(|_| {
        TransportError::new(
            "mysql-preflight-query-failed",
            "MySQL column preflight query failed",
        )
    })?;
    let mut ledger_columns = Vec::with_capacity(column_rows.len());
    for row in column_rows {
        let name: String = row
            .try_get("COLUMN_NAME")
            .map_err(|_| preflight_decode_error("mysql"))?;
        let data_type =
            decode_mysql_text_column(&row, "DATA_TYPE", preflight_decode_error("mysql"))?;
        let max_chars: Option<u64> = row
            .try_get("max_chars")
            .map_err(|_| preflight_decode_error("mysql"))?;
        ledger_columns.push(LedgerColumnInspection {
            name,
            data_type,
            max_chars,
        });
    }

    let pk_rows = sqlx::query(
        "SELECT COLUMN_NAME, CAST(NON_UNIQUE AS UNSIGNED) AS non_unique \
         FROM information_schema.STATISTICS \
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = 'PRIMARY' \
         ORDER BY SEQ_IN_INDEX",
    )
    .bind(schema)
    .bind(REMOTE_RECEIPT_TABLE)
    .fetch_all(&mut *connection)
    .await
    .map_err(|_| {
        TransportError::new(
            "mysql-preflight-query-failed",
            "MySQL primary-key preflight query failed",
        )
    })?;
    let mut pk_columns = Vec::with_capacity(pk_rows.len());
    let mut pk_unique = !pk_rows.is_empty();
    for row in pk_rows {
        let column_name: String = row
            .try_get("COLUMN_NAME")
            .map_err(|_| preflight_decode_error("mysql"))?;
        let non_unique: u64 = row
            .try_get("non_unique")
            .map_err(|_| preflight_decode_error("mysql"))?;
        if non_unique != 0 {
            pk_unique = false;
        }
        pk_columns.push(column_name);
    }
    let ledger_primary_key = Some(LedgerPrimaryKeyInspection {
        columns: pk_columns,
        unique: pk_unique,
    });

    let mode_row = sqlx::query("SELECT @@SESSION.sql_mode AS sql_mode")
        .fetch_optional(&mut *connection)
        .await
        .map_err(|_| {
            TransportError::new(
                "mysql-preflight-query-failed",
                "MySQL session SQL mode preflight query failed",
            )
        })?;
    let mysql_sql_mode = match mode_row {
        Some(row) => Some(
            row.try_get::<String, _>("sql_mode")
                .map_err(|_| preflight_decode_error("mysql"))?,
        ),
        None => None,
    };

    Ok(RunPreflightSnapshot {
        ledger_table,
        target_table: target_info,
        ledger_columns,
        ledger_primary_key,
        mysql_sql_mode,
    })
}

#[allow(dead_code)]
async fn read_postgres_preflight_snapshot(
    connection: &mut PgConnection,
    schema: &str,
    target_table: &str,
) -> Result<RunPreflightSnapshot, TransportError> {
    let table_rows = sqlx::query(
        "SELECT c.relname AS relation_name, c.relkind::text AS relation_kind \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = $1 AND c.relname IN ($2, $3)",
    )
    .bind(schema)
    .bind(REMOTE_RECEIPT_TABLE)
    .bind(target_table)
    .fetch_all(&mut *connection)
    .await
    .map_err(|_| {
        TransportError::new(
            "postgres-preflight-query-failed",
            "PostgreSQL table preflight query failed",
        )
    })?;
    let mut ledger_table = None;
    let mut target_info = None;
    for row in table_rows {
        let name: String = row
            .try_get("relation_name")
            .map_err(|_| preflight_decode_error("postgres"))?;
        let relkind: String = row
            .try_get("relation_kind")
            .map_err(|_| preflight_decode_error("postgres"))?;
        let inspection = TableInspection {
            name: name.clone(),
            table_type: relkind,
            engine: None,
        };
        if name == REMOTE_RECEIPT_TABLE {
            ledger_table = Some(inspection);
        } else if name == target_table {
            target_info = Some(inspection);
        }
    }

    let column_rows = sqlx::query(
        "SELECT column_name, data_type, character_maximum_length \
         FROM information_schema.columns \
         WHERE table_schema = $1 AND table_name = $2 \
         ORDER BY ordinal_position",
    )
    .bind(schema)
    .bind(REMOTE_RECEIPT_TABLE)
    .fetch_all(&mut *connection)
    .await
    .map_err(|_| {
        TransportError::new(
            "postgres-preflight-query-failed",
            "PostgreSQL column preflight query failed",
        )
    })?;
    let mut ledger_columns = Vec::with_capacity(column_rows.len());
    for row in column_rows {
        let name: String = row
            .try_get("column_name")
            .map_err(|_| preflight_decode_error("postgres"))?;
        let data_type: String = row
            .try_get("data_type")
            .map_err(|_| preflight_decode_error("postgres"))?;
        let max_chars: Option<i32> = row
            .try_get("character_maximum_length")
            .map_err(|_| preflight_decode_error("postgres"))?;
        let max_chars = max_chars.and_then(|value| u64::try_from(value).ok());
        ledger_columns.push(LedgerColumnInspection {
            name,
            data_type,
            max_chars,
        });
    }

    let pk_rows = sqlx::query(
        "SELECT a.attname AS column_name, i.indisunique AS is_unique \
         FROM pg_catalog.pg_index i \
         JOIN pg_catalog.pg_class c ON c.oid = i.indrelid \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (i.indkey) \
         WHERE n.nspname = $1 AND c.relname = $2 AND i.indisprimary \
         ORDER BY a.attnum",
    )
    .bind(schema)
    .bind(REMOTE_RECEIPT_TABLE)
    .fetch_all(&mut *connection)
    .await
    .map_err(|_| {
        TransportError::new(
            "postgres-preflight-query-failed",
            "PostgreSQL primary-key preflight query failed",
        )
    })?;
    let mut pk_columns = Vec::with_capacity(pk_rows.len());
    let mut pk_unique = !pk_rows.is_empty();
    for row in pk_rows {
        let column_name: String = row
            .try_get("column_name")
            .map_err(|_| preflight_decode_error("postgres"))?;
        let is_unique: bool = row
            .try_get("is_unique")
            .map_err(|_| preflight_decode_error("postgres"))?;
        if !is_unique {
            pk_unique = false;
        }
        pk_columns.push(column_name);
    }
    let ledger_primary_key = Some(LedgerPrimaryKeyInspection {
        columns: pk_columns,
        unique: pk_unique,
    });

    Ok(RunPreflightSnapshot {
        ledger_table,
        target_table: target_info,
        ledger_columns,
        ledger_primary_key,
        mysql_sql_mode: None,
    })
}

fn quote_identifier(engine: DatabaseEngine, identifier: &str) -> String {
    match engine {
        DatabaseEngine::MySql => format!("`{}`", identifier.replace('`', "``")),
        DatabaseEngine::PostgreSql => format!("\"{}\"", identifier.replace('"', "\"\"")),
    }
}

/// Bound SQL for the fixed remote receipt ledger table in one explicit schema.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunSqlBundle {
    pub select_receipt: String,
    pub insert_receipt: String,
}

pub fn build_run_sql(
    engine: DatabaseEngine,
    schema: &str,
) -> Result<RunSqlBundle, TransportError> {
    if schema.is_empty() || schema.bytes().any(|byte| byte.is_ascii_control()) {
        return Err(TransportError::new(
            "schema-invalid",
            "remote receipt schema must be a non-empty single identifier",
        ));
    }
    let ledger = format!(
        "{}.{}",
        quote_identifier(engine, schema),
        quote_identifier(engine, REMOTE_RECEIPT_TABLE)
    );
    let batch_key = quote_identifier(engine, RECEIPT_COLUMN_BATCH_KEY);
    let payload_digest = quote_identifier(engine, RECEIPT_COLUMN_PAYLOAD_DIGEST);
    let row_count = quote_identifier(engine, RECEIPT_COLUMN_ROW_COUNT);
    let (select_placeholder, insert_placeholders) = match engine {
        DatabaseEngine::MySql => ("?", "?, ?, ?"),
        DatabaseEngine::PostgreSql => ("$1", "$1, $2, $3"),
    };
    Ok(RunSqlBundle {
        select_receipt: format!(
            "SELECT {batch_key}, {payload_digest}, {row_count} FROM {ledger} WHERE {batch_key} = {select_placeholder}"
        ),
        insert_receipt: format!(
            "INSERT INTO {ledger} ({batch_key}, {payload_digest}, {row_count}) VALUES ({insert_placeholders})"
        ),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BoundParameter {
    NullText,
    NullInteger,
    NullBoolean,
    NullDecimal,
    Text(String),
    Integer(i64),
    Boolean(bool),
    Decimal(String),
}

/// Shared value binding contract used by both real drivers and the synthetic
/// transaction tests. Null bindings are typed from destination column metadata.
pub fn bind_row_parameters(
    row: &[CellValue],
    columns: &[StatementColumn],
) -> Result<Vec<BoundParameter>, TransportError> {
    if row.len() != columns.len() {
        return Err(TransportError::new(
            "value-bind-mismatch",
            "row width does not match the statement parameter count",
        ));
    }
    let mut bound = Vec::with_capacity(row.len());
    for (value, column) in row.iter().zip(columns) {
        let parameter = match (column.value_type(), value) {
            (ColumnType::Text, CellValue::Text(text)) => {
                BoundParameter::Text(text.clone())
            }
            (ColumnType::Text, CellValue::Null) if column.nullable() => {
                BoundParameter::NullText
            }
            (ColumnType::Integer, CellValue::Integer(value)) => {
                BoundParameter::Integer(*value)
            }
            (ColumnType::Integer, CellValue::Null) if column.nullable() => {
                BoundParameter::NullInteger
            }
            (ColumnType::Boolean, CellValue::Boolean(value)) => {
                BoundParameter::Boolean(*value)
            }
            (ColumnType::Boolean, CellValue::Null) if column.nullable() => {
                BoundParameter::NullBoolean
            }
            (ColumnType::Decimal, CellValue::Decimal(value)) => {
                BoundParameter::Decimal(value.clone())
            }
            (ColumnType::Decimal, CellValue::Null) if column.nullable() => {
                BoundParameter::NullDecimal
            }
            _ => {
                return Err(TransportError::new(
                    "value-bind-mismatch",
                    "cell does not match its destination column contract",
                ));
            }
        };
        bound.push(parameter);
    }
    Ok(bound)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteReceiptRow {
    pub batch_key: String,
    pub payload_digest: String,
    pub row_count: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiptInsertFailure {
    Conflict,
    Fatal(TransportError),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunOutcome {
    Committed,
    AlreadyCommitted,
    Conflict,
    RolledBack(TransportError),
    Unknown,
}

#[allow(async_fn_in_trait)]
pub trait RunTransaction {
    async fn select_receipt(
        &mut self,
        batch_key: &str,
    ) -> Result<Option<RemoteReceiptRow>, TransportError>;
    async fn begin(&mut self) -> Result<(), TransportError>;
    async fn insert_receipt(
        &mut self,
        receipt: &RemoteReceiptRow,
    ) -> Result<(), ReceiptInsertFailure>;
    async fn insert_target_row(
        &mut self,
        sql: &str,
        row: &[CellValue],
        columns: &[StatementColumn],
    ) -> Result<(), TransportError>;
    async fn commit(&mut self) -> Result<(), TransportError>;
    async fn rollback(&mut self) -> Result<(), TransportError>;
    fn stop_requested(&self) -> bool {
        false
    }
}

fn compare_receipt(existing: &RemoteReceiptRow, expected: &RemoteReceiptRow) -> RunOutcome {
    if existing.batch_key == expected.batch_key
        && existing.payload_digest == expected.payload_digest
        && existing.row_count == expected.row_count
    {
        RunOutcome::AlreadyCommitted
    } else {
        RunOutcome::Conflict
    }
}

fn run_stopped(detail: &'static str) -> TransportError {
    TransportError::new("run-stopped", detail)
}

/// A pre-commit failure is only `RolledBack` when the rollback itself is
/// confirmed. A failed or ambiguous ROLLBACK leaves the transaction state
/// unknown, so it must never be reported as rolled back.
async fn rollback_or_unknown<T: RunTransaction>(
    transaction: &mut T,
    error: TransportError,
) -> RunOutcome {
    match transaction.rollback().await {
        Ok(()) => RunOutcome::RolledBack(error),
        Err(_) => RunOutcome::Unknown,
    }
}

/// Shared whole-run transaction state machine. The remote receipt INSERT is
/// first, every planned row is sent through one bound target INSERT, and
/// COMMIT is called exactly once after the entire export succeeds.
///
/// The stop gate is checked before start, before BEGIN, before every row, and
/// before COMMIT. A stop observed in any of those points rolls back first;
/// if rollback cannot be confirmed the outcome is `Unknown`. Once COMMIT has
/// started, any unconfirmed result is `Unknown` and is never retried.
pub async fn run_whole_batch_transaction<T: RunTransaction>(
    transaction: &mut T,
    plan: &PreparedExport,
    request: &RunApprovalRequest,
) -> Result<RunOutcome, TransportError> {
    validate_prepared_export(plan)?;
    if request.table == REMOTE_RECEIPT_TABLE
        || request.batch_key.len() != 64
        || request.payload_digest.len() != 64
    {
        return Err(TransportError::new(
            "approval-request-invalid",
            "run approval request is not a valid fixed-ledger request",
        ));
    }
    if plan.engine() != request.engine
        || plan.schema() != Some(request.schema.as_str())
        || plan.table() != request.table
        || i64::try_from(plan.total_rows()).ok() != Some(request.row_count)
        || compute_payload_digest(plan)? != request.payload_digest
    {
        return Err(TransportError::new(
            "approval-plan-mismatch",
            "run approval request does not match the prepared export",
        ));
    }
    if transaction.stop_requested() {
        return Ok(RunOutcome::RolledBack(run_stopped(
            "run stopped before start",
        )));
    }

    let expected = RemoteReceiptRow {
        batch_key: request.batch_key.clone(),
        payload_digest: request.payload_digest.clone(),
        row_count: request.row_count,
    };

    if let Some(existing) = transaction.select_receipt(&expected.batch_key).await? {
        return Ok(compare_receipt(&existing, &expected));
    }
    if transaction.stop_requested() {
        return Ok(RunOutcome::RolledBack(run_stopped(
            "run stopped before start",
        )));
    }

    transaction.begin().await?;
    if transaction.stop_requested() {
        return Ok(
            rollback_or_unknown(transaction, run_stopped("run stopped before commit")).await,
        );
    }
    match transaction.insert_receipt(&expected).await {
        Ok(()) => {}
        Err(ReceiptInsertFailure::Conflict) => {
            if transaction.rollback().await.is_err() {
                return Ok(RunOutcome::Unknown);
            }
            return match transaction.select_receipt(&expected.batch_key).await? {
                Some(existing) => Ok(compare_receipt(&existing, &expected)),
                None => Ok(RunOutcome::Conflict),
            };
        }
        Err(ReceiptInsertFailure::Fatal(error)) => {
            return Ok(rollback_or_unknown(transaction, error).await);
        }
    }

    let columns = plan.statement().columns();
    let sql = plan.statement().sql();
    for batch in plan.batches() {
        for row in batch.parameters() {
            if transaction.stop_requested() {
                return Ok(rollback_or_unknown(
                    transaction,
                    run_stopped("run stopped before commit"),
                )
                .await);
            }
            if let Err(error) = transaction.insert_target_row(sql, row, columns).await {
                return Ok(rollback_or_unknown(transaction, error).await);
            }
        }
    }
    if transaction.stop_requested() {
        return Ok(
            rollback_or_unknown(transaction, run_stopped("run stopped before commit")).await,
        );
    }

    match transaction.commit().await {
        Ok(()) => Ok(RunOutcome::Committed),
        Err(_) => Ok(RunOutcome::Unknown),
    }
}

#[allow(dead_code)]
struct MySqlRunTransaction<'a> {
    connection: &'a mut MySqlConnection,
    sql: RunSqlBundle,
    stop: &'a AtomicBool,
    commit_started: bool,
}

impl RunTransaction for MySqlRunTransaction<'_> {
    async fn select_receipt(
        &mut self,
        batch_key: &str,
    ) -> Result<Option<RemoteReceiptRow>, TransportError> {
        let row = sqlx::query(&self.sql.select_receipt)
            .bind(batch_key)
            .fetch_optional(&mut *self.connection)
            .await
            .map_err(|_| {
                TransportError::new("receipt-select-failed", "MySQL receipt lookup failed")
            })?;
        match row {
            Some(row) => Ok(Some(RemoteReceiptRow {
                batch_key: decode_mysql_text_column(
                    &row,
                    "batch_key",
                    TransportError::new(
                        "mysql-receipt-decode-failed",
                        "MySQL receipt row could not be decoded",
                    ),
                )?,
                payload_digest: decode_mysql_text_column(
                    &row,
                    "payload_digest",
                    TransportError::new(
                        "mysql-receipt-decode-failed",
                        "MySQL receipt row could not be decoded",
                    ),
                )?,
                row_count: row.try_get("row_count").map_err(|_| {
                    TransportError::new(
                        "mysql-receipt-decode-failed",
                        "MySQL receipt row could not be decoded",
                    )
                })?,
            })),
            None => Ok(None),
        }
    }

    async fn begin(&mut self) -> Result<(), TransportError> {
        sqlx::raw_sql("START TRANSACTION")
            .execute(&mut *self.connection)
            .await
            .map_err(|_| {
                TransportError::new("begin-failed", "MySQL transaction could not begin")
            })?;
        Ok(())
    }

    async fn insert_receipt(
        &mut self,
        receipt: &RemoteReceiptRow,
    ) -> Result<(), ReceiptInsertFailure> {
        let result = sqlx::query(&self.sql.insert_receipt)
            .bind(&receipt.batch_key)
            .bind(&receipt.payload_digest)
            .bind(receipt.row_count)
            .execute(&mut *self.connection)
            .await;
        match result {
            Ok(done) if done.rows_affected() == 1 => Ok(()),
            Ok(_) => Err(ReceiptInsertFailure::Fatal(TransportError::new(
                "receipt-insert-rejected",
                "MySQL receipt insert did not affect exactly one row",
            ))),
            Err(sqlx::Error::Database(error)) if error.is_unique_violation() => {
                Err(ReceiptInsertFailure::Conflict)
            }
            Err(_) => Err(ReceiptInsertFailure::Fatal(TransportError::new(
                "receipt-insert-failed",
                "MySQL receipt insert failed",
            ))),
        }
    }

    async fn insert_target_row(
        &mut self,
        sql: &str,
        row: &[CellValue],
        columns: &[StatementColumn],
    ) -> Result<(), TransportError> {
        let bound = bind_row_parameters(row, columns)?;
        let mut query = sqlx::query::<MySql>(sql);
        for (parameter, column) in bound.into_iter().zip(columns) {
            query = match (column.value_type(), parameter) {
                (ColumnType::Text, BoundParameter::Text(value)) => query.bind(Some(value)),
                (ColumnType::Text, BoundParameter::NullText) => {
                    query.bind(Option::<String>::None)
                }
                (ColumnType::Integer, BoundParameter::Integer(value)) => query.bind(Some(value)),
                (ColumnType::Integer, BoundParameter::NullInteger) => {
                    query.bind(Option::<i64>::None)
                }
                (ColumnType::Boolean, BoundParameter::Boolean(value)) => query.bind(Some(value)),
                (ColumnType::Boolean, BoundParameter::NullBoolean) => {
                    query.bind(Option::<bool>::None)
                }
                (ColumnType::Decimal, BoundParameter::Decimal(value)) => query.bind(Some(value)),
                (ColumnType::Decimal, BoundParameter::NullDecimal) => {
                    query.bind(Option::<String>::None)
                }
                _ => {
                    return Err(TransportError::new(
                        "value-bind-mismatch",
                        "MySQL parameter does not match its destination column",
                    ));
                }
            };
        }
        match query.execute(&mut *self.connection).await {
            Ok(done) if done.rows_affected() == 1 => Ok(()),
            Ok(_) => Err(TransportError::new(
                "unexpected-row-count",
                "MySQL insert did not affect exactly one row",
            )),
            Err(_) => Err(TransportError::new(
                "insert-failed-before-commit",
                "MySQL row insert failed before commit",
            )),
        }
    }

    async fn commit(&mut self) -> Result<(), TransportError> {
        self.commit_started = true;
        sqlx::raw_sql("COMMIT")
            .execute(&mut *self.connection)
            .await
            .map_err(|_| {
                TransportError::new("commit-unknown", "MySQL commit outcome is unknown")
            })?;
        Ok(())
    }

    async fn rollback(&mut self) -> Result<(), TransportError> {
        if self.commit_started {
            return Err(TransportError::new(
                "commit-already-started",
                "MySQL rollback is forbidden after COMMIT started",
            ));
        }
        sqlx::raw_sql("ROLLBACK")
            .execute(&mut *self.connection)
            .await
            .map_err(|_| {
                TransportError::new("rollback-failed", "MySQL rollback failed")
            })?;
        Ok(())
    }

    fn stop_requested(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }
}

#[allow(dead_code)]
struct PgRunTransaction<'a> {
    connection: &'a mut PgConnection,
    sql: RunSqlBundle,
    stop: &'a AtomicBool,
    commit_started: bool,
}

impl RunTransaction for PgRunTransaction<'_> {
    async fn select_receipt(
        &mut self,
        batch_key: &str,
    ) -> Result<Option<RemoteReceiptRow>, TransportError> {
        let row = sqlx::query(&self.sql.select_receipt)
            .bind(batch_key)
            .fetch_optional(&mut *self.connection)
            .await
            .map_err(|_| {
                TransportError::new(
                    "receipt-select-failed",
                    "PostgreSQL receipt lookup failed",
                )
            })?;
        match row {
            Some(row) => Ok(Some(RemoteReceiptRow {
                batch_key: row.try_get("batch_key").map_err(|_| {
                    TransportError::new(
                        "postgres-receipt-decode-failed",
                        "PostgreSQL receipt row could not be decoded",
                    )
                })?,
                payload_digest: row.try_get("payload_digest").map_err(|_| {
                    TransportError::new(
                        "postgres-receipt-decode-failed",
                        "PostgreSQL receipt row could not be decoded",
                    )
                })?,
                row_count: row.try_get("row_count").map_err(|_| {
                    TransportError::new(
                        "postgres-receipt-decode-failed",
                        "PostgreSQL receipt row could not be decoded",
                    )
                })?,
            })),
            None => Ok(None),
        }
    }

    async fn begin(&mut self) -> Result<(), TransportError> {
        sqlx::raw_sql("BEGIN")
            .execute(&mut *self.connection)
            .await
            .map_err(|_| {
                TransportError::new(
                    "begin-failed",
                    "PostgreSQL transaction could not begin",
                )
            })?;
        Ok(())
    }

    async fn insert_receipt(
        &mut self,
        receipt: &RemoteReceiptRow,
    ) -> Result<(), ReceiptInsertFailure> {
        let result = sqlx::query(&self.sql.insert_receipt)
            .bind(&receipt.batch_key)
            .bind(&receipt.payload_digest)
            .bind(receipt.row_count)
            .execute(&mut *self.connection)
            .await;
        match result {
            Ok(done) if done.rows_affected() == 1 => Ok(()),
            Ok(_) => Err(ReceiptInsertFailure::Fatal(TransportError::new(
                "receipt-insert-rejected",
                "PostgreSQL receipt insert did not affect exactly one row",
            ))),
            Err(sqlx::Error::Database(error)) if error.is_unique_violation() => {
                Err(ReceiptInsertFailure::Conflict)
            }
            Err(_) => Err(ReceiptInsertFailure::Fatal(TransportError::new(
                "receipt-insert-failed",
                "PostgreSQL receipt insert failed",
            ))),
        }
    }

    async fn insert_target_row(
        &mut self,
        sql: &str,
        row: &[CellValue],
        columns: &[StatementColumn],
    ) -> Result<(), TransportError> {
        let bound = bind_row_parameters(row, columns)?;
        let mut query = sqlx::query::<Postgres>(sql);
        for (parameter, column) in bound.into_iter().zip(columns) {
            query = match (column.value_type(), parameter) {
                (ColumnType::Text, BoundParameter::Text(value)) => query.bind(Some(value)),
                (ColumnType::Text, BoundParameter::NullText) => {
                    query.bind(Option::<String>::None)
                }
                (ColumnType::Integer, BoundParameter::Integer(value)) => query.bind(Some(value)),
                (ColumnType::Integer, BoundParameter::NullInteger) => {
                    query.bind(Option::<i64>::None)
                }
                (ColumnType::Boolean, BoundParameter::Boolean(value)) => query.bind(Some(value)),
                (ColumnType::Boolean, BoundParameter::NullBoolean) => {
                    query.bind(Option::<bool>::None)
                }
                (ColumnType::Decimal, BoundParameter::Decimal(value)) => {
                    let decimal = value.parse::<BigDecimal>().map_err(|_| {
                        TransportError::new(
                            "value-bind-mismatch",
                            "PostgreSQL decimal does not match its column contract",
                        )
                    })?;
                    query.bind(Some(decimal))
                }
                (ColumnType::Decimal, BoundParameter::NullDecimal) => {
                    query.bind(Option::<BigDecimal>::None)
                }
                _ => {
                    return Err(TransportError::new(
                        "value-bind-mismatch",
                        "PostgreSQL parameter does not match its destination column",
                    ));
                }
            };
        }
        match query.execute(&mut *self.connection).await {
            Ok(done) if done.rows_affected() == 1 => Ok(()),
            Ok(_) => Err(TransportError::new(
                "unexpected-row-count",
                "PostgreSQL insert did not affect exactly one row",
            )),
            Err(_) => Err(TransportError::new(
                "insert-failed-before-commit",
                "PostgreSQL row insert failed before commit",
            )),
        }
    }

    async fn commit(&mut self) -> Result<(), TransportError> {
        self.commit_started = true;
        sqlx::raw_sql("COMMIT")
            .execute(&mut *self.connection)
            .await
            .map_err(|_| {
                TransportError::new(
                    "commit-unknown",
                    "PostgreSQL commit outcome is unknown",
                )
            })?;
        Ok(())
    }

    async fn rollback(&mut self) -> Result<(), TransportError> {
        if self.commit_started {
            return Err(TransportError::new(
                "commit-already-started",
                "PostgreSQL rollback is forbidden after COMMIT started",
            ));
        }
        sqlx::raw_sql("ROLLBACK")
            .execute(&mut *self.connection)
            .await
            .map_err(|_| {
                TransportError::new(
                    "rollback-failed",
                    "PostgreSQL rollback failed",
                )
            })?;
        Ok(())
    }

    fn stop_requested(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }
}

/// Internal MySQL whole-run transaction entry. Requiring `RunApproval` keeps
/// this out of every product path until an explicit user-consent host exists.
/// The caller owns the stop gate; the connection is used exactly once and is
/// never retried internally.
#[allow(dead_code)]
pub(crate) async fn execute_mysql_run_transaction(
    connection: &mut MySqlConnection,
    plan: &PreparedExport,
    input: &DriverTargetInput,
    approval: &RunApproval,
    stop: &AtomicBool,
) -> Result<RunOutcome, TransportError> {
    if plan.engine() != DatabaseEngine::MySql {
        return Err(TransportError::new(
            "driver-engine-mismatch",
            "MySQL transport received a non-MySQL prepared export",
        ));
    }
    let request = validate_approved_run(plan, input, approval)?;
    if stop.load(Ordering::SeqCst) {
        return Ok(RunOutcome::RolledBack(run_stopped(
            "run stopped before start",
        )));
    }
    let snapshot =
        read_mysql_preflight_snapshot(connection, &request.schema, &request.table).await?;
    validate_mysql_preflight(&request.schema, &request.table, &snapshot)?;
    let sql = build_run_sql(DatabaseEngine::MySql, &request.schema)?;
    let mut transaction = MySqlRunTransaction {
        connection,
        sql,
        stop,
        commit_started: false,
    };
    run_whole_batch_transaction(&mut transaction, plan, &request).await
}

/// Internal PostgreSQL whole-run transaction entry. Requiring `RunApproval`
/// keeps this out of every product path until an explicit user-consent host
/// exists. The caller owns the stop gate; the connection is used exactly once
/// and is never retried internally.
#[allow(dead_code)]
pub(crate) async fn execute_postgres_run_transaction(
    connection: &mut PgConnection,
    plan: &PreparedExport,
    input: &DriverTargetInput,
    approval: &RunApproval,
    stop: &AtomicBool,
) -> Result<RunOutcome, TransportError> {
    if plan.engine() != DatabaseEngine::PostgreSql {
        return Err(TransportError::new(
            "driver-engine-mismatch",
            "PostgreSQL transport received a non-PostgreSQL prepared export",
        ));
    }
    let request = validate_approved_run(plan, input, approval)?;
    if stop.load(Ordering::SeqCst) {
        return Ok(RunOutcome::RolledBack(run_stopped(
            "run stopped before start",
        )));
    }
    let snapshot =
        read_postgres_preflight_snapshot(connection, &request.schema, &request.table).await?;
    validate_postgres_preflight(&request.schema, &request.table, &snapshot)?;
    let sql = build_run_sql(DatabaseEngine::PostgreSql, &request.schema)?;
    let mut transaction = PgRunTransaction {
        connection,
        sql,
        stop,
        commit_started: false,
    };
    run_whole_batch_transaction(&mut transaction, plan, &request).await
}

/// R120-E1 controlled native-host validation for exact target fields before a
/// source snapshot is available. This reuses the driver boundary validators
/// and rejects the reserved receipt table name.
#[allow(dead_code)]
pub(crate) fn validate_service_target_fields(
    host: &str,
    port: u16,
    database: &str,
    schema: &str,
    table: &str,
    user: &str,
    ssl_ca: &str,
) -> Result<(), TransportError> {
    if !valid_host(host) {
        return Err(TransportError::new(
            "target-host-invalid",
            "target host must be a single hostname or IP literal without URL syntax",
        ));
    }
    if port == 0 {
        return Err(TransportError::new(
            "target-port-invalid",
            "target port must be between 1 and 65535",
        ));
    }
    if !valid_field(database) {
        return Err(TransportError::new(
            "target-database-invalid",
            "target database is empty, too long, or contains control characters",
        ));
    }
    if !valid_field(schema) {
        return Err(TransportError::new(
            "target-schema-invalid",
            "target schema is empty, too long, or contains control characters",
        ));
    }
    if !valid_field(table) {
        return Err(TransportError::new(
            "target-table-invalid",
            "target table is empty, too long, or contains control characters",
        ));
    }
    if table == REMOTE_RECEIPT_TABLE {
        return Err(TransportError::new(
            "target-table-reserved",
            "the remote receipt ledger table name is reserved",
        ));
    }
    if !valid_field(user) {
        return Err(TransportError::new(
            "target-user-invalid",
            "target user is empty, too long, or contains control characters",
        ));
    }
    if !valid_ca_path(ssl_ca) {
        return Err(TransportError::new(
            "target-ssl-ca-invalid",
            "TLS CA path is empty, too long, or contains control characters",
        ));
    }
    Ok(())
}

#[allow(dead_code)]
async fn service_connect_mysql(target: &DriverTarget) -> Result<MySqlConnection, TransportError> {
    use sqlx::Connection as _;
    match &target.options {
        DriverOptions::MySql(options) => MySqlConnection::connect_with(options)
            .await
            .map_err(|_| {
                TransportError::new("mysql-connect-failed", "MySQL target connection failed")
            }),
        DriverOptions::PostgreSql(_) => Err(TransportError::new(
            "driver-engine-mismatch",
            "MySQL connection requires a MySQL target",
        )),
    }
}

#[allow(dead_code)]
async fn service_connect_postgres(target: &DriverTarget) -> Result<PgConnection, TransportError> {
    use sqlx::Connection as _;
    match &target.options {
        DriverOptions::PostgreSql(options) => PgConnection::connect_with(options)
            .await
            .map_err(|_| {
                TransportError::new(
                    "postgres-connect-failed",
                    "PostgreSQL target connection failed",
                )
            }),
        DriverOptions::MySql(_) => Err(TransportError::new(
            "driver-engine-mismatch",
            "PostgreSQL connection requires a PostgreSQL target",
        )),
    }
}

/// R120-E1 controlled read-only connection test. It resolves the exact strict
/// TLS target, connects once, and validates the remote receipt ledger shape,
/// target base table, and engine session rules. It never writes and reports
/// nothing beyond transport validation success.
#[allow(dead_code)]
pub(crate) async fn preflight_service_mysql_target(
    plan: &PreparedExport,
    input: &DriverTargetInput,
) -> Result<(), TransportError> {
    if plan.engine() != DatabaseEngine::MySql {
        return Err(TransportError::new(
            "driver-engine-mismatch",
            "MySQL preflight requires a MySQL prepared export",
        ));
    }
    let target = resolve_driver_target(plan, input)?;
    let request = build_approval_request(plan, input)?;
    let mut connection = service_connect_mysql(&target).await?;
    let snapshot =
        read_mysql_preflight_snapshot(&mut connection, &request.schema, &request.table).await?;
    validate_mysql_preflight(&request.schema, &request.table, &snapshot)?;
    Ok(())
}

#[allow(dead_code)]
pub(crate) async fn preflight_service_postgres_target(
    plan: &PreparedExport,
    input: &DriverTargetInput,
) -> Result<(), TransportError> {
    if plan.engine() != DatabaseEngine::PostgreSql {
        return Err(TransportError::new(
            "driver-engine-mismatch",
            "PostgreSQL preflight requires a PostgreSQL prepared export",
        ));
    }
    let target = resolve_driver_target(plan, input)?;
    let request = build_approval_request(plan, input)?;
    let mut connection = service_connect_postgres(&target).await?;
    let snapshot =
        read_postgres_preflight_snapshot(&mut connection, &request.schema, &request.table).await?;
    validate_postgres_preflight(&request.schema, &request.table, &snapshot)?;
    Ok(())
}

/// R120-E1 controlled real write entry. The service host has already verified
/// its approval binding; the existing whole-run transaction still validates
/// the explicit `RunApproval`, runs read-only preflight, and commits at most
/// once without internal retries.
#[allow(dead_code)]
pub(crate) async fn execute_mysql_service_run(
    plan: &PreparedExport,
    input: &DriverTargetInput,
    approval: &RunApproval,
    stop: &AtomicBool,
) -> Result<RunOutcome, TransportError> {
    if plan.engine() != DatabaseEngine::MySql {
        return Err(TransportError::new(
            "driver-engine-mismatch",
            "MySQL transport received a non-MySQL prepared export",
        ));
    }
    let target = resolve_driver_target(plan, input)?;
    validate_approved_run(plan, input, approval)?;
    if stop.load(Ordering::SeqCst) {
        return Ok(RunOutcome::RolledBack(run_stopped(
            "run stopped before start",
        )));
    }
    let mut connection = service_connect_mysql(&target).await?;
    execute_mysql_run_transaction(&mut connection, plan, input, approval, stop).await
}

#[allow(dead_code)]
pub(crate) async fn execute_postgres_service_run(
    plan: &PreparedExport,
    input: &DriverTargetInput,
    approval: &RunApproval,
    stop: &AtomicBool,
) -> Result<RunOutcome, TransportError> {
    if plan.engine() != DatabaseEngine::PostgreSql {
        return Err(TransportError::new(
            "driver-engine-mismatch",
            "PostgreSQL transport received a non-PostgreSQL prepared export",
        ));
    }
    let target = resolve_driver_target(plan, input)?;
    validate_approved_run(plan, input, approval)?;
    if stop.load(Ordering::SeqCst) {
        return Ok(RunOutcome::RolledBack(run_stopped(
            "run stopped before start",
        )));
    }
    let mut connection = service_connect_postgres(&target).await?;
    execute_postgres_run_transaction(&mut connection, plan, input, approval, stop).await
}