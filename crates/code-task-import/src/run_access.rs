//! RUN-B read-only version access gate.
//!
//! This module sits beside the A2 registry without creating a second task
//! library, scheduler, or execution engine. It only:
//! - looks up the registered current revision by the platform-derived
//!   `codeTaskId` (`ct-...`), never by an uploader id, path, or digest;
//! - re-verifies the app-owned private archive at the Windows handle boundary
//!   (marker, snapshot, manifest, exact file set, every byte, deterministic
//!   package digest);
//! - checks the host's compile-time built-in reviewed-program allowlist;
//! - requires a native confirmation capability (never a boolean flag) that is
//!   single-use, expiring, window-bound, and bound to source identity, current
//!   revision/digest, input digest, and offline scope;
//! - returns an in-memory read-only version lease for the trusted host only,
//!   plus a five-field user-visible view containing no host paths.
//!
//! It never executes, imports, spawns, loads, interprets, or networks with
//! package content. No production trusted runtime exists in this phase;
//! `TRUSTED_RUNTIME_AVAILABLE` is `false` and the lease is preparation
//! evidence only, not execution.

use crate::identity;
use crate::limits::Limits;
use crate::manifest::{
    fold_case, is_forbidden_secret_name, parse_and_validate, validate_component_name, MANIFEST_NAME,
    SRC_DIR_NAME,
};
use crate::registry::{self, RunCurrentRevisionRow, READINESS_REGISTERED_NOT_READY};
use crate::scanner::{
    collect_bounded_stream, StagedSnapshot, StreamAbort, DIGEST_DOMAIN, STAGED_SNAPSHOT_FORMAT,
};
use crate::store::{self, Store, MARKER_FILE, MARKER_MAGIC, PAYLOAD_DIR, SNAPSHOT_FILE};
use crate::winfs::{DirEntryInfo, DirHandle, FileHandle, FsError};
use crate::ImportCore;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// No production execution runtime is wired in RUN-B. The access gate can
/// qualify a reviewed immutable version for run preparation; it cannot and
/// does not run it.
pub const TRUSTED_RUNTIME_AVAILABLE: bool = false;

/// Fixed, non-path scope shown when access is not allowed.
pub const RUN_ACCESS_DENIED_SCOPE: &str =
    "未列入宿主内置审阅白名单，不允许进入运行准备。";

const SNAPSHOT_READ_CAP: u64 = 8 * 1024 * 1024;
const MAX_POLICY_ENTRIES: usize = 64;
const MAX_SCOPE_CHARS: usize = 200;
const MAX_STATE_ENTRIES: usize = 128;
const MAX_TTL: Duration = Duration::from_secs(15 * 60);
const MAX_INPUT_BYTES_CAP: usize = 64 * 1024 * 1024;
const DEFAULT_REQUEST_TTL: Duration = Duration::from_secs(120);
const DEFAULT_APPROVAL_TTL: Duration = Duration::from_secs(120);
const DEFAULT_LEASE_TTL: Duration = Duration::from_secs(300);
const DEFAULT_MAX_INPUT_BYTES: usize = 16 * 1024 * 1024;

const INPUT_DIGEST_DOMAIN: &[u8] = b"opensilk-run-input-v1\x00";
const APPROVAL_TOKEN_DOMAIN: &[u8] = b"opensilk-run-approval-token-v1\x00";

/// Opaque host-owned native window binding. It is never accepted from a
/// frontend DTO and is not serialized by this module.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct HostWindowBinding(u64);

impl HostWindowBinding {
    pub const fn new(raw: u64) -> Self {
        Self(raw)
    }

    pub const fn raw(self) -> u64 {
        self.0
    }
}

/// The only reviewed offline program family supported by this gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewedProgramKind {
    OfflineCsvJsonCheck,
}

/// One compile-time, host-built-in reviewed program entry.
///
/// The uploader cannot add entries: this value comes only from the host's
/// `'static` policy, never from a manifest, SQLite row, request DTO, or
/// frontend payload. An empty or malformed policy denies access.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReviewedProgramAllowlistEntry {
    pub program: ReviewedProgramKind,
    pub version_digest: &'static str,
    pub license_scope: &'static str,
}

/// Immutable compile-time policy. Build the host list as a `static`/`const`
/// value; there is no runtime registration or "allow all" operation.
#[derive(Debug)]
pub struct RunReviewPolicy {
    entries: &'static [ReviewedProgramAllowlistEntry],
}

impl RunReviewPolicy {
    pub const fn new(entries: &'static [ReviewedProgramAllowlistEntry]) -> Self {
        Self { entries }
    }
}

/// Durations are capped; zero is allowed so tests can prove expiry without
/// sleeping. Defaults: request 120s, approval 120s, lease 300s, input 16 MiB.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunAccessConfig {
    pub request_ttl: Duration,
    pub approval_ttl: Duration,
    pub lease_ttl: Duration,
    pub max_input_bytes: usize,
}

impl Default for RunAccessConfig {
    fn default() -> Self {
        Self {
            request_ttl: DEFAULT_REQUEST_TTL,
            approval_ttl: DEFAULT_APPROVAL_TTL,
            lease_ttl: DEFAULT_LEASE_TTL,
            max_input_bytes: DEFAULT_MAX_INPUT_BYTES,
        }
    }
}

impl RunAccessConfig {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_request_ttl(mut self, request_ttl: Duration) -> Self {
        self.request_ttl = request_ttl;
        self
    }

    pub fn with_approval_ttl(mut self, approval_ttl: Duration) -> Self {
        self.approval_ttl = approval_ttl;
        self
    }

    pub fn with_lease_ttl(mut self, lease_ttl: Duration) -> Self {
        self.lease_ttl = lease_ttl;
        self
    }

    pub fn with_max_input_bytes(mut self, max_input_bytes: usize) -> Self {
        self.max_input_bytes = max_input_bytes;
        self
    }
}

/// The only user-visible DTO for RUN-B. JSON keys are exactly:
/// `codeTaskId`, `versionLabel`, `allowed`, `reason`, `licenseScope`.
/// No host path, source root, store path, archive path, file list, or digest
/// is present.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunAccessView {
    pub code_task_id: String,
    pub version_label: String,
    pub allowed: bool,
    pub reason: Option<String>,
    pub license_scope: String,
}

/// User-visible fields passed to the trusted native confirmation callback.
/// It deliberately carries no host path and no file content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunConfirmationPrompt {
    pub code_task_id: String,
    pub version_label: String,
    pub license_scope: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeConfirmationDecision {
    Confirmed,
    Cancelled,
}

/// Implemented only by the trusted native host around its real second
/// confirmation UI. The library never accepts a bare `bool` as permission and
/// never exposes a frontend approval flag. Tests use a dedicated test-only
/// harness implementing this trait.
pub trait NativeRunConfirmation {
    fn confirm_run(
        &self,
        window: HostWindowBinding,
        prompt: &RunConfirmationPrompt,
    ) -> NativeConfirmationDecision;
}

/// Opaque single-use native confirmation request. Not cloneable, serializable,
/// or constructible outside this module.
pub struct RunApprovalRequest {
    id: String,
    token: [u8; 32],
}

impl fmt::Debug for RunApprovalRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RunApprovalRequest")
            .field("id", &"<redacted>")
            .field("token", &"<redacted>")
            .finish()
    }
}

/// Opaque single-use approval capability issued only after the native
/// confirmation callback returns `Confirmed`. Not cloneable, serializable, or
/// constructible outside this module.
pub struct RunApproval {
    id: String,
    token: [u8; 32],
}

impl fmt::Debug for RunApproval {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RunApproval")
            .field("id", &"<redacted>")
            .field("token", &"<redacted>")
            .finish()
    }
}

/// One verified file in the host-only read-only snapshot. The relative path is
/// a package-relative path (for example `src/check_catalog.py`), never a host
/// filesystem path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedSnapshotFile {
    relative_path: String,
    bytes: Vec<u8>,
}

impl VerifiedSnapshotFile {
    pub fn relative_path(&self) -> &str {
        &self.relative_path
    }

    pub fn size(&self) -> u64 {
        self.bytes.len() as u64
    }

    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }
}

struct LeaseInner {
    fingerprint: VersionFingerprint,
    input_digest: String,
    window: HostWindowBinding,
    license_scope: String,
    entry_relative_path: String,
    manifest_json: String,
    total_bytes: u64,
    files: Vec<VerifiedSnapshotFile>,
    expires_at: Instant,
}

/// Host-only read-only version lease/file snapshot. It is not serializable and
/// exposes no host path, no store/archive path, no arbitrary filesystem read,
/// no directory listing, and no execution capability. It holds only the
/// bounded bytes re-verified from the app-owned private archive.
pub struct VersionLease {
    inner: LeaseInner,
}

impl fmt::Debug for VersionLease {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("VersionLease")
            .field("code_task_id", &self.inner.fingerprint.code_task_id)
            .field("version_label", &self.inner.fingerprint.version_label)
            .field("version_digest", &self.inner.fingerprint.version_digest)
            .field("file_count", &self.inner.files.len())
            .field("files", &"<redacted>")
            .finish()
    }
}

impl VersionLease {
    pub fn code_task_id(&self) -> &str {
        &self.inner.fingerprint.code_task_id
    }

    pub fn version_label(&self) -> &str {
        &self.inner.fingerprint.version_label
    }

    pub fn version_digest(&self) -> &str {
        &self.inner.fingerprint.version_digest
    }

    pub fn input_digest(&self) -> &str {
        &self.inner.input_digest
    }

    pub fn license_scope(&self) -> &str {
        &self.inner.license_scope
    }

    /// Package-relative entry path inside the verified snapshot
    /// (`src/<manifest entry.path>`), never an absolute host path.
    pub fn entry_relative_path(&self) -> &str {
        &self.inner.entry_relative_path
    }

    pub fn manifest_json(&self) -> &str {
        &self.inner.manifest_json
    }

    pub fn file_count(&self) -> usize {
        self.inner.files.len()
    }

    pub fn total_bytes(&self) -> u64 {
        self.inner.total_bytes
    }

    /// Bounded files inside this verified snapshot only, sorted by relative
    /// path. There is no filesystem-backed iterator here.
    pub fn files(&self) -> &[VerifiedSnapshotFile] {
        &self.inner.files
    }

    pub fn file(&self, relative_path: &str) -> Option<&VerifiedSnapshotFile> {
        self.inner
            .files
            .binary_search_by(|file| file.relative_path.as_str().cmp(relative_path))
            .ok()
            .map(|index| &self.inner.files[index])
    }
}

/// Read-only verified view of the currently active revision for static
/// analysis. It reuses the exact RUN-B archive verification (active row,
/// marker, snapshot, manifest, file set and digest) but deliberately carries
/// no review-policy decision, approval, lease, window binding or execution
/// capability. Callers may read these bounded archive bytes for static parsing
/// only; this type is host-only and exposes no host filesystem path.
pub struct VerifiedStaticArchive {
    code_task_id: String,
    display_name: String,
    version_label: String,
    version_digest: String,
    entry_relative_path: String,
    files: Vec<VerifiedSnapshotFile>,
}

impl VerifiedStaticArchive {
    pub fn code_task_id(&self) -> &str {
        &self.code_task_id
    }

    pub fn display_name(&self) -> &str {
        &self.display_name
    }

    pub fn version_label(&self) -> &str {
        &self.version_label
    }

    pub fn version_digest(&self) -> &str {
        &self.version_digest
    }

    /// Package-relative entry path inside the verified snapshot
    /// (`src/<manifest entry.path>`), never an absolute host path.
    pub fn entry_relative_path(&self) -> &str {
        &self.entry_relative_path
    }

    /// Bounded files inside this verified snapshot only, sorted by relative
    /// path. There is no filesystem-backed iterator here.
    pub fn files(&self) -> &[VerifiedSnapshotFile] {
        &self.files
    }
}

/// Static-analysis read permission: verifies and returns the active revision
/// through the same private archive verifier used by `RunAccessGate`. It never
/// promotes candidates, opens arbitrary paths, or consults run review policy.
pub fn read_verified_static_archive(
    core: &ImportCore,
    code_task_id: &str,
) -> Result<VerifiedStaticArchive, RunAccessError> {
    if !is_valid_code_task_id(code_task_id) {
        return Err(RunAccessError::InvalidCodeTaskId);
    }
    let inner = core
        .inner
        .lock()
        .map_err(|_| RunAccessError::Storage("core_state_unavailable"))?;
    let row = match registry::current_revision_for_run(&inner.connection, code_task_id) {
        Ok(Some(row)) => row,
        Ok(None) => return Err(RunAccessError::NotRegistered),
        Err(_) => return Err(RunAccessError::Storage("registry_read_failed")),
    };
    let archive =
        verify_current_archive(&inner.store, &row).map_err(RunAccessError::ArchiveIntegrity)?;
    Ok(VerifiedStaticArchive {
        code_task_id: archive.fingerprint.code_task_id,
        display_name: row.display_name,
        version_label: archive.fingerprint.version_label,
        version_digest: archive.fingerprint.version_digest,
        entry_relative_path: archive.entry_relative_path,
        files: archive.files,
    })
}

/// No host path or dynamic storage detail is carried in errors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunAccessError {
    Configuration(&'static str),
    InvalidPolicy(&'static str),
    InvalidCodeTaskId,
    NotRegistered,
    NotReviewed,
    ArchiveIntegrity(&'static str),
    RequestInvalid,
    RequestExpired,
    ConfirmationCancelled,
    TooManyPending,
    ApprovalInvalid,
    ApprovalExpired,
    ApprovalConsumed,
    WindowMismatch,
    InputTooLarge,
    InputChanged,
    CurrentVersionChanged,
    LeaseExpired,
    Storage(&'static str),
}

impl RunAccessError {
    pub fn code(&self) -> &'static str {
        match self {
            RunAccessError::Configuration(_) => "configuration_error",
            RunAccessError::InvalidPolicy(_) => "invalid_policy",
            RunAccessError::InvalidCodeTaskId => "invalid_code_task_id",
            RunAccessError::NotRegistered => "not_registered",
            RunAccessError::NotReviewed => "not_reviewed",
            RunAccessError::ArchiveIntegrity(_) => "archive_integrity_failed",
            RunAccessError::RequestInvalid => "request_invalid",
            RunAccessError::RequestExpired => "request_expired",
            RunAccessError::ConfirmationCancelled => "confirmation_cancelled",
            RunAccessError::TooManyPending => "too_many_pending",
            RunAccessError::ApprovalInvalid => "approval_invalid",
            RunAccessError::ApprovalExpired => "approval_expired",
            RunAccessError::ApprovalConsumed => "approval_consumed",
            RunAccessError::WindowMismatch => "window_mismatch",
            RunAccessError::InputTooLarge => "input_too_large",
            RunAccessError::InputChanged => "input_changed",
            RunAccessError::CurrentVersionChanged => "current_version_changed",
            RunAccessError::LeaseExpired => "lease_expired",
            RunAccessError::Storage(_) => "storage_error",
        }
    }

    fn detail_code(&self) -> &'static str {
        match self {
            RunAccessError::Configuration(code)
            | RunAccessError::InvalidPolicy(code)
            | RunAccessError::ArchiveIntegrity(code)
            | RunAccessError::Storage(code) => code,
            _ => self.code(),
        }
    }
}

impl fmt::Display for RunAccessError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "run access error: {}", self.detail_code())
    }
}

impl std::error::Error for RunAccessError {}

#[derive(Clone)]
struct VersionFingerprint {
    source_id: String,
    task_id: String,
    code_task_id: String,
    revision_id: i64,
    version_dir: String,
    version_digest: String,
    version_label: String,
}

impl VersionFingerprint {
    fn same_version(&self, other: &VersionFingerprint) -> bool {
        self.source_id == other.source_id
            && self.task_id == other.task_id
            && self.code_task_id == other.code_task_id
            && self.revision_id == other.revision_id
            && self.version_dir == other.version_dir
            && self.version_digest == other.version_digest
            && self.version_label == other.version_label
    }
}

struct VerifiedArchive {
    fingerprint: VersionFingerprint,
    manifest_json: String,
    entry_relative_path: String,
    total_bytes: u64,
    files: Vec<VerifiedSnapshotFile>,
}

#[derive(Clone)]
struct RunBinding {
    fingerprint: VersionFingerprint,
    input_digest: String,
    window: HostWindowBinding,
    license_scope: String,
    program: ReviewedProgramKind,
}

struct PendingRequest {
    token_hash: [u8; 32],
    binding: RunBinding,
    expires_at: Instant,
}

struct IssuedApproval {
    token_hash: [u8; 32],
    binding: RunBinding,
    expires_at: Instant,
    consumed: bool,
}

#[derive(Default)]
struct GateState {
    requests: HashMap<String, PendingRequest>,
    approvals: HashMap<String, IssuedApproval>,
}

enum ResolvedCurrent {
    NotFound,
    ArchiveFailed {
        fingerprint: VersionFingerprint,
        code: &'static str,
    },
    NotReviewed {
        fingerprint: VersionFingerprint,
    },
    Eligible {
        archive: VerifiedArchive,
        policy_entry: &'static ReviewedProgramAllowlistEntry,
    },
}

/// The RUN-B qualification gate. It borrows the existing authoritative
/// `ImportCore` (and therefore its exclusive store lock and schema-v2 SQLite
/// connection); it never opens a second task database or scheduler.
pub struct RunAccessGate<'a> {
    core: &'a ImportCore,
    policy: &'static RunReviewPolicy,
    config: RunAccessConfig,
    state: Mutex<GateState>,
}

impl<'a> RunAccessGate<'a> {
    pub fn open(
        core: &'a ImportCore,
        policy: &'static RunReviewPolicy,
    ) -> Result<Self, RunAccessError> {
        Self::open_with_config(core, policy, RunAccessConfig::default())
    }

    pub fn open_with_config(
        core: &'a ImportCore,
        policy: &'static RunReviewPolicy,
        config: RunAccessConfig,
    ) -> Result<Self, RunAccessError> {
        validate_policy(policy)?;
        validate_config(&config)?;
        Ok(Self {
            core,
            policy,
            config,
            state: Mutex::new(GateState::default()),
        })
    }

    /// User-visible read-only projection. The only returned fields are
    /// `codeTaskId`, `versionLabel`, `allowed`, `reason`, `licenseScope`.
    /// `allowed == true` means the current registered immutable version is
    /// verified and matches the host-built-in reviewed allowlist; it does not
    /// mean any script has executed. Actual execution remains unavailable in
    /// RUN-B (`TRUSTED_RUNTIME_AVAILABLE == false`).
    pub fn view(&self, code_task_id: &str) -> Result<RunAccessView, RunAccessError> {
        if !is_valid_code_task_id(code_task_id) {
            return Err(RunAccessError::InvalidCodeTaskId);
        }
        match resolve_current(self.core, code_task_id, self.policy)? {
            ResolvedCurrent::NotFound => Ok(RunAccessView {
                code_task_id: code_task_id.to_string(),
                version_label: String::new(),
                allowed: false,
                reason: Some("not_registered".to_string()),
                license_scope: RUN_ACCESS_DENIED_SCOPE.to_string(),
            }),
            ResolvedCurrent::ArchiveFailed { fingerprint, .. } => Ok(RunAccessView {
                code_task_id: code_task_id.to_string(),
                version_label: fingerprint.version_label,
                allowed: false,
                reason: Some("archive_integrity_failed".to_string()),
                license_scope: RUN_ACCESS_DENIED_SCOPE.to_string(),
            }),
            ResolvedCurrent::NotReviewed { fingerprint } => Ok(RunAccessView {
                code_task_id: code_task_id.to_string(),
                version_label: fingerprint.version_label,
                allowed: false,
                reason: Some("not_reviewed".to_string()),
                license_scope: RUN_ACCESS_DENIED_SCOPE.to_string(),
            }),
            ResolvedCurrent::Eligible {
                archive,
                policy_entry,
            } => Ok(RunAccessView {
                code_task_id: code_task_id.to_string(),
                version_label: archive.fingerprint.version_label,
                allowed: true,
                reason: None,
                license_scope: policy_entry.license_scope.to_string(),
            }),
        }
    }

    /// Verify the current private archive, compute the input digest, and create
    /// an opaque confirmation request. No approval exists until the trusted
    /// native host confirms it. This method never writes SQLite or storage.
    pub fn request_approval(
        &self,
        code_task_id: &str,
        input: &[u8],
        window: HostWindowBinding,
    ) -> Result<RunApprovalRequest, RunAccessError> {
        if !is_valid_code_task_id(code_task_id) {
            return Err(RunAccessError::InvalidCodeTaskId);
        }
        let input_digest = compute_input_digest(input, self.config.max_input_bytes)?;
        let (archive, policy_entry) = match resolve_current(self.core, code_task_id, self.policy)? {
            ResolvedCurrent::NotFound => return Err(RunAccessError::NotRegistered),
            ResolvedCurrent::ArchiveFailed { code, .. } => {
                return Err(RunAccessError::ArchiveIntegrity(code))
            }
            ResolvedCurrent::NotReviewed { .. } => return Err(RunAccessError::NotReviewed),
            ResolvedCurrent::Eligible {
                archive,
                policy_entry,
            } => (archive, policy_entry),
        };
        let binding = RunBinding {
            fingerprint: archive.fingerprint,
            input_digest,
            window,
            license_scope: policy_entry.license_scope.to_string(),
            program: policy_entry.program,
        };

        let mut token = [0u8; 32];
        OsRng.fill_bytes(&mut token);
        let id = format!("rr-{}", random_hex(16));
        let token_hash = hash_token(&token);
        let expires_at = Instant::now() + self.config.request_ttl;
        let mut state = self.lock_state()?;
        if state.requests.len() >= MAX_STATE_ENTRIES {
            return Err(RunAccessError::TooManyPending);
        }
        state.requests.insert(
            id.clone(),
            PendingRequest {
                token_hash,
                binding,
                expires_at,
            },
        );
        Ok(RunApprovalRequest { id, token })
    }

    /// Ask the trusted native confirmation callback to confirm the request.
    /// Both confirmation and cancellation consume the request; a bare bool is
    /// never accepted. The private archive is re-verified before the callback.
    pub fn confirm_approval(
        &self,
        request: &RunApprovalRequest,
        window: HostWindowBinding,
        confirmation: &dyn NativeRunConfirmation,
    ) -> Result<RunApproval, RunAccessError> {
        let supplied_hash = hash_token(&request.token);
        let pending = {
            let mut state = self.lock_state()?;
            let Some(existing) = state.requests.get(&request.id) else {
                return Err(RunAccessError::RequestInvalid);
            };
            if !constant_time_eq(&existing.token_hash, &supplied_hash) {
                return Err(RunAccessError::RequestInvalid);
            }
            if existing.binding.window != window {
                return Err(RunAccessError::WindowMismatch);
            }
            if Instant::now() >= existing.expires_at {
                state.requests.remove(&request.id);
                return Err(RunAccessError::RequestExpired);
            }
            state
                .requests
                .remove(&request.id)
                .ok_or(RunAccessError::RequestInvalid)?
        };

        let (archive, policy_entry) = match resolve_current(
            self.core,
            &pending.binding.fingerprint.code_task_id,
            self.policy,
        )? {
            resolved => expect_resolved_current(resolved, &pending.binding)?,
        };
        if policy_entry.program != pending.binding.program {
            return Err(RunAccessError::NotReviewed);
        }
        let prompt = RunConfirmationPrompt {
            code_task_id: archive.fingerprint.code_task_id,
            version_label: archive.fingerprint.version_label,
            license_scope: policy_entry.license_scope.to_string(),
        };
        match confirmation.confirm_run(window, &prompt) {
            NativeConfirmationDecision::Confirmed => {}
            NativeConfirmationDecision::Cancelled => {
                return Err(RunAccessError::ConfirmationCancelled)
            }
        }

        let mut token = [0u8; 32];
        OsRng.fill_bytes(&mut token);
        let id = format!("ra-{}", random_hex(16));
        let token_hash = hash_token(&token);
        let expires_at = Instant::now() + self.config.approval_ttl;
        let mut state = self.lock_state()?;
        if state.approvals.len() >= MAX_STATE_ENTRIES {
            return Err(RunAccessError::TooManyPending);
        }
        state.approvals.insert(
            id.clone(),
            IssuedApproval {
                token_hash,
                binding: pending.binding,
                expires_at,
                consumed: false,
            },
        );
        Ok(RunApproval { id, token })
    }

    /// Consume the single-use approval and produce a host-only read-only lease.
    /// The current registry row, private archive bytes, digest, whitelist
    /// entry, input digest, window, and expiry are all re-checked. A wrong
    /// window is rejected before consumption; any failure after the window
    /// check burns the approval (fail closed).
    pub fn begin_run_preparation(
        &self,
        approval: &RunApproval,
        input: &[u8],
        window: HostWindowBinding,
    ) -> Result<VersionLease, RunAccessError> {
        let supplied_hash = hash_token(&approval.token);
        let binding = {
            let mut state = self.lock_state()?;
            let Some(existing) = state.approvals.get_mut(&approval.id) else {
                return Err(RunAccessError::ApprovalInvalid);
            };
            if !constant_time_eq(&existing.token_hash, &supplied_hash) {
                return Err(RunAccessError::ApprovalInvalid);
            }
            if existing.consumed {
                return Err(RunAccessError::ApprovalConsumed);
            }
            if existing.binding.window != window {
                return Err(RunAccessError::WindowMismatch);
            }
            if Instant::now() >= existing.expires_at {
                existing.consumed = true;
                return Err(RunAccessError::ApprovalExpired);
            }
            existing.consumed = true;
            existing.binding.clone()
        };

        let supplied_input = compute_input_digest(input, self.config.max_input_bytes)?;
        if supplied_input != binding.input_digest {
            return Err(RunAccessError::InputChanged);
        }
        let (archive, policy_entry) = match resolve_current(
            self.core,
            &binding.fingerprint.code_task_id,
            self.policy,
        )? {
            resolved => expect_resolved_current(resolved, &binding)?,
        };
        if policy_entry.program != binding.program {
            return Err(RunAccessError::NotReviewed);
        }
        let expires_at = Instant::now() + self.config.lease_ttl;
        Ok(VersionLease {
            inner: LeaseInner {
                fingerprint: archive.fingerprint,
                input_digest: binding.input_digest,
                window: binding.window,
                license_scope: policy_entry.license_scope.to_string(),
                entry_relative_path: archive.entry_relative_path,
                manifest_json: archive.manifest_json,
                total_bytes: archive.total_bytes,
                files: archive.files,
                expires_at,
            },
        })
    }

    /// Re-check an issued lease before the host begins preparation: expiry,
    /// window, input bytes, registered current revision, whitelist, and every
    /// archived byte must still match the frozen lease snapshot.
    pub fn revalidate_lease(
        &self,
        lease: &VersionLease,
        input: &[u8],
        window: HostWindowBinding,
    ) -> Result<(), RunAccessError> {
        if Instant::now() >= lease.inner.expires_at {
            return Err(RunAccessError::LeaseExpired);
        }
        if lease.inner.window != window {
            return Err(RunAccessError::WindowMismatch);
        }
        let supplied_input = compute_input_digest(input, self.config.max_input_bytes)?;
        if supplied_input != lease.inner.input_digest {
            return Err(RunAccessError::InputChanged);
        }
        let expected = RunBinding {
            fingerprint: VersionFingerprint {
                source_id: lease.inner.fingerprint.source_id.clone(),
                task_id: lease.inner.fingerprint.task_id.clone(),
                code_task_id: lease.inner.fingerprint.code_task_id.clone(),
                revision_id: lease.inner.fingerprint.revision_id,
                version_dir: lease.inner.fingerprint.version_dir.clone(),
                version_digest: lease.inner.fingerprint.version_digest.clone(),
                version_label: lease.inner.fingerprint.version_label.clone(),
            },
            input_digest: lease.inner.input_digest.clone(),
            window: lease.inner.window,
            license_scope: lease.inner.license_scope.clone(),
            program: ReviewedProgramKind::OfflineCsvJsonCheck,
        };
        let (archive, policy_entry) = match resolve_current(
            self.core,
            &lease.inner.fingerprint.code_task_id,
            self.policy,
        )? {
            resolved => expect_resolved_current(resolved, &expected)?,
        };
        if policy_entry.program != expected.program
            || archive.manifest_json != lease.inner.manifest_json
            || archive.entry_relative_path != lease.inner.entry_relative_path
            || archive.total_bytes != lease.inner.total_bytes
            || archive.files != lease.inner.files
        {
            return Err(RunAccessError::ArchiveIntegrity("snapshot_mismatch"));
        }
        Ok(())
    }

    fn lock_state(&self) -> Result<std::sync::MutexGuard<'_, GateState>, RunAccessError> {
        self.state
            .lock()
            .map_err(|_| RunAccessError::Storage("gate_state_unavailable"))
    }
}

fn validate_policy(policy: &RunReviewPolicy) -> Result<(), RunAccessError> {
    if policy.entries.len() > MAX_POLICY_ENTRIES {
        return Err(RunAccessError::InvalidPolicy("too_many_policy_entries"));
    }
    let mut seen: HashSet<&str> = HashSet::new();
    for entry in policy.entries {
        if !is_valid_digest(entry.version_digest) {
            return Err(RunAccessError::InvalidPolicy("invalid_policy_digest"));
        }
        if !seen.insert(entry.version_digest) {
            return Err(RunAccessError::InvalidPolicy("duplicate_policy_digest"));
        }
        if entry.license_scope.is_empty()
            || entry.license_scope.trim() != entry.license_scope
            || entry.license_scope.chars().count() > MAX_SCOPE_CHARS
            || entry
                .license_scope
                .chars()
                .any(|ch| (ch as u32) < 32 || (ch as u32) == 127)
        {
            return Err(RunAccessError::InvalidPolicy("invalid_license_scope"));
        }
        match entry.program {
            ReviewedProgramKind::OfflineCsvJsonCheck => {}
        }
    }
    Ok(())
}

fn validate_config(config: &RunAccessConfig) -> Result<(), RunAccessError> {
    if config.request_ttl > MAX_TTL
        || config.approval_ttl > MAX_TTL
        || config.lease_ttl > MAX_TTL
    {
        return Err(RunAccessError::Configuration("ttl_exceeds_cap"));
    }
    if config.max_input_bytes == 0 || config.max_input_bytes > MAX_INPUT_BYTES_CAP {
        return Err(RunAccessError::Configuration("invalid_max_input_bytes"));
    }
    Ok(())
}

fn resolve_current(
    core: &ImportCore,
    code_task_id: &str,
    policy: &'static RunReviewPolicy,
) -> Result<ResolvedCurrent, RunAccessError> {
    let inner = core
        .inner
        .lock()
        .map_err(|_| RunAccessError::Storage("core_state_unavailable"))?;
    let row = match registry::current_revision_for_run(&inner.connection, code_task_id) {
        Ok(Some(row)) => row,
        Ok(None) => return Ok(ResolvedCurrent::NotFound),
        Err(_) => return Err(RunAccessError::Storage("registry_read_failed")),
    };
    let fingerprint = fingerprint_from_row(&row);
    match verify_current_archive(&inner.store, &row) {
        Ok(archive) => {
            if let Some(entry) = policy
                .entries
                .iter()
                .find(|entry| entry.version_digest == archive.fingerprint.version_digest)
            {
                Ok(ResolvedCurrent::Eligible {
                    archive,
                    policy_entry: entry,
                })
            } else {
                Ok(ResolvedCurrent::NotReviewed { fingerprint })
            }
        }
        Err(code) => Ok(ResolvedCurrent::ArchiveFailed { fingerprint, code }),
    }
}

fn expect_resolved_current(
    resolved: ResolvedCurrent,
    expected: &RunBinding,
) -> Result<(VerifiedArchive, &'static ReviewedProgramAllowlistEntry), RunAccessError> {
    match resolved {
        ResolvedCurrent::NotFound => Err(RunAccessError::CurrentVersionChanged),
        ResolvedCurrent::ArchiveFailed { fingerprint, code } => {
            if !fingerprint.same_version(&expected.fingerprint) {
                Err(RunAccessError::CurrentVersionChanged)
            } else {
                Err(RunAccessError::ArchiveIntegrity(code))
            }
        }
        ResolvedCurrent::NotReviewed { fingerprint } => {
            if !fingerprint.same_version(&expected.fingerprint) {
                Err(RunAccessError::CurrentVersionChanged)
            } else {
                Err(RunAccessError::NotReviewed)
            }
        }
        ResolvedCurrent::Eligible {
            archive,
            policy_entry,
        } => {
            if !archive
                .fingerprint
                .same_version(&expected.fingerprint)
                || policy_entry.license_scope != expected.license_scope
            {
                return Err(RunAccessError::CurrentVersionChanged);
            }
            Ok((archive, policy_entry))
        }
    }
}

fn fingerprint_from_row(row: &RunCurrentRevisionRow) -> VersionFingerprint {
    let version_label = match &row.version_label {
        Some(label) => label.clone(),
        None => format!("revision-{}", row.revision_id),
    };
    VersionFingerprint {
        source_id: row.source_id.clone(),
        task_id: row.task_id.clone(),
        code_task_id: row.code_task_id.clone(),
        revision_id: row.revision_id,
        version_dir: row.version_dir.clone(),
        version_digest: row.digest.clone(),
        version_label,
    }
}

fn compute_input_digest(input: &[u8], max_input_bytes: usize) -> Result<String, RunAccessError> {
    if input.len() > max_input_bytes {
        return Err(RunAccessError::InputTooLarge);
    }
    let mut hasher = Sha256::new();
    hasher.update(INPUT_DIGEST_DOMAIN);
    hasher.update((input.len() as u64).to_be_bytes());
    hasher.update(input);
    Ok(format!("sha256:{}", hex_lower(&hasher.finalize())))
}

fn is_valid_code_task_id(value: &str) -> bool {
    value.len() == 67
        && value.starts_with("ct-")
        && value.as_bytes()[3..]
            .iter()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn is_valid_digest(value: &str) -> bool {
    value.len() == 71
        && value.starts_with("sha256:")
        && value.as_bytes()[7..]
            .iter()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn random_hex(byte_count: usize) -> String {
    let mut bytes = vec![0u8; byte_count];
    OsRng.fill_bytes(&mut bytes);
    hex_lower(&bytes)
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn hash_token(token: &[u8; 32]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(APPROVAL_TOKEN_DOMAIN);
    hasher.update(token);
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn constant_time_eq(left: &[u8; 32], right: &[u8; 32]) -> bool {
    let mut difference = 0u8;
    for index in 0..32 {
        difference |= left[index] ^ right[index];
    }
    difference == 0
}

struct PayloadWalkState<'a> {
    limits: &'a Limits,
    package_entries: usize,
    records: Vec<(String, Vec<u8>)>,
    directory_paths: HashSet<String>,
    file_count: usize,
    total_bytes: u64,
    protected_handles: Vec<FileHandle>,
}

fn verify_current_archive(
    store: &Store,
    row: &RunCurrentRevisionRow,
) -> Result<VerifiedArchive, &'static str> {
    if !row.is_active || row.readiness != READINESS_REGISTERED_NOT_READY {
        return Err("revision_not_active");
    }
    if row.revision_id <= 0 || row.file_count <= 0 || row.total_bytes < 0 {
        return Err("db_snapshot_mismatch");
    }
    if !store::is_valid_version_name(&row.version_dir) {
        return Err("invalid_version_reference");
    }
    if !is_valid_digest(&row.digest) {
        return Err("invalid_digest");
    }
    let expected_code_task_id = identity::code_task_id(&row.source_id, &row.task_id);
    if expected_code_task_id != row.code_task_id {
        return Err("identity_mismatch");
    }

    let version_path = store.versions_root().join(&row.version_dir);
    let version_dir = DirHandle::open_app(&version_path).map_err(|error| error.code())?;
    let layout = collect_fixed_entries(&version_dir, 3)?;
    if layout.len() != 3 {
        return Err("version_layout_invalid");
    }
    let mut marker_entry: Option<&DirEntryInfo> = None;
    let mut snapshot_entry: Option<&DirEntryInfo> = None;
    let mut payload_entry: Option<&DirEntryInfo> = None;
    for entry in &layout {
        match entry.name.as_str() {
            MARKER_FILE => marker_entry = Some(entry),
            SNAPSHOT_FILE => snapshot_entry = Some(entry),
            PAYLOAD_DIR => payload_entry = Some(entry),
            _ => return Err("version_layout_invalid"),
        }
    }
    let marker_entry = marker_entry.ok_or("version_layout_invalid")?;
    let snapshot_entry = snapshot_entry.ok_or("version_layout_invalid")?;
    let payload_entry = payload_entry.ok_or("version_layout_invalid")?;

    let mut metadata_handles: Vec<FileHandle> = Vec::new();
    let marker_handle = version_dir
        .open_child_file(marker_entry)
        .map_err(|error| fs_code(&error))?;
    let marker_bytes = marker_handle
        .read_all_bounded(4096)
        .map_err(|error| fs_code(&error))?;
    metadata_handles.push(marker_handle);
    let expected_marker = format!("{MARKER_MAGIC}\n{}\n", row.digest);
    if marker_bytes != expected_marker.as_bytes() {
        return Err("marker_mismatch");
    }

    let snapshot_handle = version_dir
        .open_child_file(snapshot_entry)
        .map_err(|error| fs_code(&error))?;
    let snapshot_bytes = snapshot_handle
        .read_all_bounded(SNAPSHOT_READ_CAP)
        .map_err(|error| fs_code(&error))?;
    metadata_handles.push(snapshot_handle);
    let snapshot: StagedSnapshot =
        serde_json::from_slice(&snapshot_bytes).map_err(|_| "snapshot_invalid")?;
    if snapshot.limits.validate().is_err() {
        return Err("snapshot_limits_invalid");
    }
    let limits = &snapshot.limits;
    if snapshot.format != STAGED_SNAPSHOT_FORMAT
        || !is_valid_digest(&snapshot.digest)
        || snapshot.digest != row.digest
        || snapshot.source_id != row.source_id
        || snapshot.id != row.task_id
        || snapshot.name != row.display_name
        || snapshot.version_label != row.version_label
        || snapshot.manifest_json != row.manifest_json
        || snapshot.entry_path != row.entry_path
        || snapshot.file_count as i64 != row.file_count
        || snapshot.total_bytes as i64 != row.total_bytes
        || snapshot.file_count == 0
        || snapshot.file_count > limits.max_package_files
        || snapshot.total_bytes > limits.max_package_bytes
        || snapshot.files.len() != snapshot.file_count
    {
        return Err("snapshot_db_mismatch");
    }

    let payload_dir = version_dir
        .open_child_dir(payload_entry)
        .map_err(|error| fs_code(&error))?;
    let mut package_entries = 0usize;
    let root_entries = collect_package_entries(&payload_dir, limits, &mut package_entries)?;
    let mut manifest_entry: Option<&DirEntryInfo> = None;
    let mut src_entry: Option<&DirEntryInfo> = None;
    for entry in &root_entries {
        match entry.name.as_str() {
            MANIFEST_NAME => manifest_entry = Some(entry),
            SRC_DIR_NAME => src_entry = Some(entry),
            _ => return Err("unexpected_root_entry"),
        }
    }
    let manifest_entry = manifest_entry.ok_or("missing_manifest")?;
    let src_entry = src_entry.ok_or("missing_src")?;
    if manifest_entry.is_reparse || manifest_entry.attributes & 0x400 != 0 {
        return Err("reparse_point");
    }
    if manifest_entry.is_dir {
        return Err("manifest_not_file");
    }
    if src_entry.is_reparse || src_entry.attributes & 0x400 != 0 {
        return Err("reparse_point");
    }
    if !src_entry.is_dir {
        return Err("src_not_directory");
    }

    let manifest_handle = payload_dir
        .open_child_file(manifest_entry)
        .map_err(|error| fs_code(&error))?;
    if manifest_handle.stat.nlinks != 1 {
        return Err("hard_link");
    }
    if manifest_handle.stat.size > limits.max_manifest_bytes
        || manifest_handle.stat.size > limits.max_file_bytes
        || manifest_handle.stat.size > limits.max_package_bytes
    {
        return Err("limit_manifest_bytes");
    }
    let manifest_cap = limits
        .max_manifest_bytes
        .min(limits.max_file_bytes)
        .min(limits.max_package_bytes);
    let manifest_bytes = manifest_handle
        .read_all_bounded(manifest_cap)
        .map_err(|error| fs_code(&error))?;
    if manifest_bytes.len() as u64 > limits.max_manifest_bytes
        || manifest_bytes.len() as u64 > limits.max_file_bytes
        || manifest_bytes.len() as u64 > limits.max_package_bytes
    {
        return Err("limit_manifest_bytes");
    }
    let parsed = parse_and_validate(&manifest_bytes, limits).map_err(|_| "manifest_invalid")?;
    if parsed.id != snapshot.id
        || parsed.name != snapshot.name
        || parsed.version_label != snapshot.version_label
        || parsed.entry_path != snapshot.entry_path
        || parsed.manifest_json != snapshot.manifest_json
    {
        return Err("manifest_snapshot_mismatch");
    }

    let src_dir = payload_dir
        .open_child_dir(src_entry)
        .map_err(|error| fs_code(&error))?;
    let manifest_len = manifest_bytes.len() as u64;
    let mut state = PayloadWalkState {
        limits,
        package_entries,
        records: vec![(MANIFEST_NAME.to_string(), manifest_bytes)],
        directory_paths: HashSet::from([SRC_DIR_NAME.to_string()]),
        file_count: 1,
        total_bytes: manifest_len,
        protected_handles: vec![manifest_handle],
    };
    walk_payload_directory(&src_dir, SRC_DIR_NAME, 1, &mut state)?;

    let required_relpath = format!("{SRC_DIR_NAME}/{}", parsed.entry_path);
    if !state.records.iter().any(|(path, _)| path == &required_relpath) {
        let folded_required = fold_case(&required_relpath);
        if state
            .records
            .iter()
            .any(|(path, _)| fold_case(path) == folded_required)
        {
            return Err("case_collision");
        }
        if state.directory_paths.contains(&required_relpath) {
            return Err("entry_not_file");
        }
        return Err("entry_missing");
    }

    let mut ordered: Vec<&(String, Vec<u8>)> = state.records.iter().collect();
    ordered.sort_by(|left, right| left.0.cmp(&right.0));
    let mut hasher = Sha256::new();
    hasher.update(DIGEST_DOMAIN);
    for (path, data) in &ordered {
        let path_bytes = path.as_bytes();
        hasher.update((path_bytes.len() as u64).to_be_bytes());
        hasher.update(path_bytes);
        hasher.update((data.len() as u64).to_be_bytes());
        hasher.update(data);
    }
    let computed_digest = format!("sha256:{}", hex_lower(&hasher.finalize()));
    if computed_digest != row.digest || computed_digest != snapshot.digest {
        return Err("digest_mismatch");
    }
    if snapshot.files.len() != ordered.len() {
        return Err("snapshot_files_mismatch");
    }
    for (index, (path, data)) in ordered.iter().enumerate() {
        let staged_file = &snapshot.files[index];
        if staged_file.path != *path || staged_file.size != data.len() as u64 {
            return Err("snapshot_files_mismatch");
        }
    }
    let counted_files = state.records.len();
    let counted_bytes: u64 = state
        .records
        .iter()
        .map(|(_, data)| data.len() as u64)
        .sum();
    if counted_files != state.file_count
        || counted_bytes != state.total_bytes
        || state.file_count != snapshot.file_count
        || state.total_bytes != snapshot.total_bytes
    {
        return Err("snapshot_counts_mismatch");
    }
    drop(ordered);
    let records = std::mem::take(&mut state.records);
    let files = records
        .into_iter()
        .map(|(relative_path, bytes)| VerifiedSnapshotFile {
            relative_path,
            bytes,
        })
        .collect();
    drop(state.protected_handles);
    drop(metadata_handles);
    drop(src_dir);
    drop(payload_dir);
    drop(version_dir);

    Ok(VerifiedArchive {
        fingerprint: fingerprint_from_row(row),
        manifest_json: snapshot.manifest_json,
        entry_relative_path: required_relpath,
        total_bytes: counted_bytes,
        files,
    })
}

fn walk_payload_directory(
    dir: &DirHandle,
    rel_dir: &str,
    depth: usize,
    state: &mut PayloadWalkState<'_>,
) -> Result<(), &'static str> {
    let limits = state.limits;
    let entries = collect_package_entries(dir, limits, &mut state.package_entries)?;
    let mut seen: HashMap<String, String> = HashMap::new();
    for entry in entries {
        let name = &entry.name;
        validate_component_name(name, "invalid_path_component")
            .map_err(|_| "invalid_path_component")?;
        let folded = fold_case(name);
        if seen.insert(folded, name.clone()).is_some() {
            return Err("case_collision");
        }
        let rel_path = format!("{rel_dir}/{name}");
        if rel_path.len() > limits.max_relpath_bytes {
            return Err("limit_relpath_length");
        }
        if entry.is_reparse || entry.attributes & 0x400 != 0 {
            return Err("reparse_point");
        }
        if entry.is_dir {
            if is_forbidden_secret_name(name, true) {
                return Err("forbidden_secret_file");
            }
            if depth + 1 > limits.max_depth {
                return Err("limit_depth");
            }
            let child_dir = dir
                .open_child_dir(&entry)
                .map_err(|error| fs_code(&error))?;
            state.directory_paths.insert(rel_path.clone());
            walk_payload_directory(&child_dir, &rel_path, depth + 1, state)?;
        } else {
            if entry.attributes & 0x40 != 0 {
                return Err("non_regular_file");
            }
            if is_forbidden_secret_name(name, false) {
                return Err("forbidden_secret_file");
            }
            let file_handle = dir
                .open_child_file(&entry)
                .map_err(|error| fs_code(&error))?;
            if file_handle.stat.nlinks != 1 {
                return Err("hard_link");
            }
            if depth + 1 > limits.max_depth {
                return Err("limit_depth");
            }
            state.file_count += 1;
            if state.file_count > limits.max_package_files {
                return Err("limit_package_files");
            }
            let size = file_handle.stat.size;
            if size > limits.max_file_bytes {
                return Err("limit_file_bytes");
            }
            if size > limits.max_package_bytes {
                return Err("limit_package_bytes");
            }
            let cap = limits.max_file_bytes.min(limits.max_package_bytes);
            let data = file_handle
                .read_all_bounded(cap)
                .map_err(|error| fs_code(&error))?;
            if data.len() as u64 > limits.max_file_bytes {
                return Err("limit_file_bytes");
            }
            let Some(next_total) = state.total_bytes.checked_add(data.len() as u64) else {
                return Err("limit_package_bytes");
            };
            if next_total > limits.max_package_bytes {
                return Err("limit_package_bytes");
            }
            state.total_bytes = next_total;
            state.records.push((rel_path, data));
            state.protected_handles.push(file_handle);
        }
    }
    Ok(())
}

fn collect_fixed_entries(dir: &DirHandle, max: usize) -> Result<Vec<DirEntryInfo>, &'static str> {
    let mut stream = dir.stream();
    let mut entries = Vec::new();
    loop {
        let Some(entry) = stream.next_entry().map_err(|error| fs_code(&error))? else {
            break;
        };
        if entries.len() >= max {
            return Err("entry_budget_exceeded");
        }
        entries.push(entry);
    }
    entries.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(entries)
}

fn collect_package_entries(
    dir: &DirHandle,
    limits: &Limits,
    package_entries: &mut usize,
) -> Result<Vec<DirEntryInfo>, &'static str> {
    let mut stream = dir.stream();
    collect_bounded_stream(
        || stream.next_entry(),
        limits,
        Some(package_entries),
        None,
        false,
        &|| false,
    )
    .map_err(stream_code)
}

fn stream_code(abort: StreamAbort) -> &'static str {
    match abort {
        StreamAbort::Cancelled => "cancelled",
        StreamAbort::LimitRootBatch => "limit_root_entries",
        StreamAbort::LimitRootPackage => "limit_root_entries",
        StreamAbort::LimitPackageEntries => "limit_package_entries",
        StreamAbort::LimitBatchEntries => "limit_batch_entries",
        StreamAbort::Fs(error) => fs_code(&error),
    }
}

fn fs_code(error: &FsError) -> &'static str {
    error.code()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digest_and_identifier_validators_are_strict() {
        assert!(is_valid_digest(&format!("sha256:{}", "a".repeat(64))));
        assert!(!is_valid_digest(&format!("sha256:{}", "A".repeat(64))));
        assert!(!is_valid_digest("sha256:dead"));
        assert!(is_valid_code_task_id(&format!("ct-{}", "0".repeat(64))));
        assert!(!is_valid_code_task_id("catalog-check"));
        assert!(!is_valid_code_task_id(&format!("ct-{}", "A".repeat(64))));
    }

    #[test]
    fn input_digest_is_domain_separated_and_bounded() {
        let first = compute_input_digest(b"a,b\n1,2\n", 64).unwrap();
        let second = compute_input_digest(b"a,b\n1,3\n", 64).unwrap();
        assert_ne!(first, second);
        assert_eq!(first, compute_input_digest(b"a,b\n1,2\n", 64).unwrap());
        assert_eq!(
            compute_input_digest(b"too large", 4),
            Err(RunAccessError::InputTooLarge)
        );
    }
}