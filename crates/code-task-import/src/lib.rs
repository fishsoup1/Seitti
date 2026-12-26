//! OpenSilk native product private snapshot and registration core (P1-PRODUCT-A).
//!
//! Scope:
//! - Static, read-only package scanning and reviewed registration only.
//! - Never executes, imports, compiles, spawns, or networks with uploaded content.
//! - Frontend-safe receipts/list rows contain opaque ids, titles, labels, status,
//!   and reason only: no absolute paths, commands, snapshot bodies, or Python.
//! - The store root is supplied by the host at `open`; no environment variable
//!   or global directory registry is consulted by this library.
//! - Windows source reads are handle-verified and fail closed on reparse points,
//!   hard links, identity/path mismatches, or incompatible sharing.
//!
//! Concurrency boundary: this is an in-process local library, not a production
//! IPC service. It serializes operations with a process-local mutex and holds an
//! exclusive store lock file, but cannot prove safety against arbitrary external
//! kernel-level tampering; untrusted mutable directories are never declared safe.

mod error;
mod identity;
mod limits;
mod manifest;
mod registry;
mod revision_review;
mod run_access;
mod scanner;
mod store;
mod winfs;

pub use error::CoreError;
pub use limits::Limits;
pub use registry::{
    TaskListProjection, TaskListing, TASK_LIST_READINESS_NOT_READY,
};
pub use revision_review::{
    RevisionReviewCandidate, RevisionReviewCurrent, RevisionReviewError, RevisionReviewPage,
    REVISION_REVIEW_MAX_PAGE, REVISION_REVIEW_PAGE_SIZE,
};
pub use run_access::{
    HostWindowBinding, NativeConfirmationDecision, NativeRunConfirmation,
    ReviewedProgramAllowlistEntry, ReviewedProgramKind, RunAccessConfig, RunAccessError,
    RunAccessGate, RunAccessView, RunApproval, RunApprovalRequest, RunConfirmationPrompt,
    RunReviewPolicy, VerifiedSnapshotFile, VerifiedStaticArchive, VersionLease,
    RUN_ACCESS_DENIED_SCOPE, TRUSTED_RUNTIME_AVAILABLE, read_verified_static_archive,
};
pub use scanner::{ReceiptItem, ScanMode, ScanReceipt};
pub use store::CleanupReport;

use rand::rngs::OsRng;
use rand::RngCore;
use registry::{ListingRow, Precheck, RegisterOutcome};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use winfs::FileIdentity;

const DEFAULT_APPROVAL_TTL: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone)]
pub struct CoreConfig {
    pub limits: Limits,
    pub approval_ttl: Duration,
}

impl Default for CoreConfig {
    fn default() -> Self {
        Self {
            limits: Limits::default(),
            approval_ttl: DEFAULT_APPROVAL_TTL,
        }
    }
}

impl CoreConfig {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_limits(mut self, limits: Limits) -> Self {
        self.limits = limits;
        self
    }

    pub fn with_approval_ttl(mut self, approval_ttl: Duration) -> Self {
        self.approval_ttl = approval_ttl;
        self
    }
}

/// Opaque, non-serializable, non-cloneable confirmation capability issued by
/// scan and supplied by the trusted native host at apply time.
pub struct NativeApproval {
    scan_id: String,
    token: [u8; 32],
}

impl fmt::Debug for NativeApproval {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeApproval")
            .field("scan_id", &self.scan_id)
            .field("token", &"<redacted>")
            .finish()
    }
}

#[derive(Debug)]
pub struct ScanOutcome {
    /// Frontend-safe receipt. Contains no absolute paths and no snapshot body.
    pub receipt: ScanReceipt,
    /// Kept by the trusted native host only; must never be sent to the frontend.
    pub native_approval: Option<NativeApproval>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyItemResult {
    pub item_id: String,
    pub code_task_id: Option<String>,
    pub title: String,
    pub version_label: Option<String>,
    pub status: String,
    pub reason: Option<String>,
    pub detail: Option<String>,
    pub written: bool,
    pub active: bool,
    pub candidate: bool,
    pub current_revision_id: Option<i64>,
    pub current_digest: Option<String>,
    pub readiness: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyReport {
    pub scan_id: String,
    pub status: String,
    pub items: Vec<ApplyItemResult>,
    pub counts: BTreeMap<String, usize>,
    pub written_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscardOutcome {
    pub scan_id: String,
    pub removed: bool,
}

#[derive(Clone)]
struct ScanSession {
    mode: ScanMode,
    selected_folder: PathBuf,
    selected_identity: FileIdentity,
    items: Vec<scanner::SessionItem>,
    token_hash: [u8; 32],
    expires_at: Instant,
}

struct Inner {
    store: store::Store,
    connection: rusqlite::Connection,
    config: CoreConfig,
    sessions: HashMap<String, ScanSession>,
    consumed: HashSet<String>,
}

pub struct ImportCore {
    inner: Mutex<Inner>,
}

impl ImportCore {
    pub fn open(store_root: &Path) -> Result<Self, CoreError> {
        Self::open_with_config(store_root, CoreConfig::default())
    }

    pub fn open_with_config(store_root: &Path, config: CoreConfig) -> Result<Self, CoreError> {
        config.limits.validate()?;
        let store = store::Store::open(store_root)?;
        let connection = registry::open_database(&store.database_path())?;
        let referenced = registry::referenced_versions(&connection)?;
        let _cleanup = store.sweep_orphans(&referenced, &HashSet::new())?;
        Ok(Self {
            inner: Mutex::new(Inner {
                store,
                connection,
                config,
                sessions: HashMap::new(),
                consumed: HashSet::new(),
            }),
        })
    }

    pub fn database_path(&self) -> Result<PathBuf, CoreError> {
        let inner = self.lock_inner()?;
        Ok(inner.store.database_path())
    }

    /// Scan a native-host-selected folder. `mode` must explicitly distinguish a
    /// single package from a parent directory batch. Never writes the registry.
    pub fn scan(&self, mode: ScanMode, selected_folder: &Path) -> Result<ScanOutcome, CoreError> {
        self.scan_with_cancel(mode, selected_folder, &|| false)
    }

    pub fn scan_with_cancel(
        &self,
        mode: ScanMode,
        selected_folder: &Path,
        cancel: &dyn Fn() -> bool,
    ) -> Result<ScanOutcome, CoreError> {
        let mut inner = self.lock_inner()?;
        let scan_id = store::new_scan_id();
        let build = scanner::build_scan(
            &inner.store,
            &scan_id,
            mode,
            selected_folder,
            &inner.config.limits,
            cancel,
        )?;
        let has_ready = build.items.iter().any(|item| item.status == "ready");
        let native_approval = if has_ready {
            let mut token = [0u8; 32];
            OsRng.fill_bytes(&mut token);
            let token_hash = hash_token(&token);
            let expires_at = Instant::now() + inner.config.approval_ttl;
            let selected_identity = build
                .selected_identity
                .ok_or_else(|| CoreError::Storage("ready scan missing selected identity".to_string()))?;
            let session = ScanSession {
                mode,
                selected_folder: selected_folder.to_path_buf(),
                selected_identity,
                items: build.items.clone(),
                token_hash,
                expires_at,
            };
            inner.sessions.insert(scan_id.clone(), session);
            Some(NativeApproval {
                scan_id: scan_id.clone(),
                token,
            })
        } else {
            None
        };
        Ok(ScanOutcome {
            receipt: build.receipt,
            native_approval,
        })
    }

    /// Apply only the explicitly approved items of a live scan. The native
    /// approval capability is single-use, scan-bound, and expiry-checked.
    /// No database or candidate version write happens unless token checks pass.
    pub fn apply(
        &self,
        scan_id: &str,
        approved_item_ids: &[String],
        native_approval: &NativeApproval,
    ) -> Result<ApplyReport, CoreError> {
        self.apply_with_cancel(scan_id, approved_item_ids, native_approval, &|| false)
    }

    pub fn apply_with_cancel(
        &self,
        scan_id: &str,
        approved_item_ids: &[String],
        native_approval: &NativeApproval,
        cancel: &dyn Fn() -> bool,
    ) -> Result<ApplyReport, CoreError> {
        let mut inner = self.lock_inner()?;
        if cancel() {
            return Err(CoreError::Cancelled);
        }
        if native_approval.scan_id != scan_id {
            return Err(CoreError::ApprovalInvalid);
        }
        let supplied_hash = hash_token(&native_approval.token);
        let session_snapshot = {
            let Some(session) = inner.sessions.get(scan_id) else {
                return if inner.consumed.contains(scan_id) {
                    Err(CoreError::ApprovalConsumed)
                } else {
                    Err(CoreError::ApprovalInvalid)
                };
            };
            if !constant_time_eq(&session.token_hash, &supplied_hash) {
                return Err(CoreError::ApprovalInvalid);
            }
            if Instant::now() >= session.expires_at {
                inner.sessions.remove(scan_id);
                inner.consumed.insert(scan_id.to_string());
                inner.store.remove_scan_dir(scan_id);
                return Err(CoreError::ApprovalExpired);
            }
            session.clone()
        };

        if approved_item_ids.is_empty() {
            return Err(CoreError::InvalidSelection("empty".to_string()));
        }
        let mut seen: HashSet<&str> = HashSet::new();
        for item_id in approved_item_ids {
            if !seen.insert(item_id.as_str()) {
                return Err(CoreError::InvalidSelection("duplicate_item_id".to_string()));
            }
            if !session_snapshot
                .items
                .iter()
                .any(|item| item.receipt.item_id == *item_id)
            {
                return Err(CoreError::InvalidSelection("unknown_item_id".to_string()));
            }
        }

        // Consume the capability before any storage or DB mutation. A concurrent
        // duplicate call is serialized by the mutex and observes it consumed.
        inner.sessions.remove(scan_id);
        inner.consumed.insert(scan_id.to_string());

        let approved: HashSet<&str> = approved_item_ids.iter().map(String::as_str).collect();
        let mut results: Vec<ApplyItemResult> = Vec::new();
        let mut ready_pending: Vec<scanner::SessionItem> = Vec::new();

        // Preflight phase: read-only source drift re-verification and staged
        // payload integrity verification. Cancellation here writes nothing.
        for item in &session_snapshot.items {
            if !approved.contains(item.receipt.item_id.as_str()) {
                continue;
            }
            if item.status != "ready" {
                results.push(result_from_non_ready(item));
                continue;
            }
            if cancel() {
                inner.store.remove_scan_dir(scan_id);
                return Err(CoreError::Cancelled);
            }
            let Some(expected) = &item.staged else {
                results.push(result_rejected(
                    item,
                    "staging_integrity_failed",
                    Some("staging_missing".to_string()),
                ));
                continue;
            };
            let drift = scanner::verify_source_against_snapshot(
                &session_snapshot.selected_folder,
                session_snapshot.selected_identity,
                session_snapshot.mode,
                &item.package_name,
                item.package_identity,
                expected,
            );
            if !drift.unchanged {
                results.push(result_rejected(
                    item,
                    "snapshot_changed",
                    drift.reason,
                ));
                continue;
            }
            if let Err(detail) = scanner::verify_staged_payload(&inner.store, scan_id, item) {
                results.push(result_rejected(
                    item,
                    "staging_integrity_failed",
                    Some(detail),
                ));
                continue;
            }
            if cancel() {
                inner.store.remove_scan_dir(scan_id);
                return Err(CoreError::Cancelled);
            }
            ready_pending.push(item.clone());
        }
        if cancel() {
            inner.store.remove_scan_dir(scan_id);
            return Err(CoreError::Cancelled);
        }

        // Commit phase: per-item candidate publish then per-item SQLite
        // transaction. No cancel callback is consulted here; a committed
        // prefix is already whole-version durable per item.
        for item in ready_pending {
            let Some(snapshot) = item.staged.clone() else {
                continue;
            };
            let source_id = snapshot.source_id.clone();
            match registry::precheck(
                &inner.connection,
                &source_id,
                &snapshot.id,
                &snapshot.digest,
            ) {
                Ok(Precheck::Duplicate) => {
                    let (current_revision_id, current_digest) =
                        registry::current_reference(&inner.connection, &source_id, &snapshot.id)
                            .unwrap_or((None, None));
                    results.push(result_skipped_duplicate(
                        &item,
                        current_revision_id,
                        current_digest,
                    ));
                    continue;
                }
                Ok(_) => {}
                Err(error) => {
                    results.push(result_failed_rollback(&item, error.code()));
                    continue;
                }
            }
            let staged_dir = match scanner::staged_item_dir(&inner.store, scan_id, &item.receipt.item_id) {
                Ok(path) => path,
                Err(error) => {
                    results.push(result_rejected(&item, "storage_error", Some(error.code().to_string())));
                    continue;
                }
            };
            let version_name = match inner.store.publish_item(&staged_dir, &snapshot.digest) {
                Ok(name) => name,
                Err(error) => {
                    results.push(result_rejected(&item, "storage_error", Some(error.code().to_string())));
                    continue;
                }
            };
            match registry::register_revision(
                &mut inner.connection,
                &snapshot,
                &version_name,
            ) {
                RegisterOutcome::Registered { revision_id, digest } => {
                    let mut result = base_result(&item);
                    result.status = "registered".to_string();
                    result.written = true;
                    result.active = true;
                    result.current_revision_id = Some(revision_id);
                    result.current_digest = Some(digest);
                    result.readiness = Some(registry::READINESS_REGISTERED_NOT_READY.to_string());
                    results.push(result);
                }
                RegisterOutcome::CandidateAdded {
                    current_revision_id,
                    current_digest,
                } => {
                    let mut result = base_result(&item);
                    result.status = "candidate_added".to_string();
                    result.written = true;
                    result.candidate = true;
                    result.current_revision_id = current_revision_id;
                    result.current_digest = current_digest;
                    result.readiness = Some(registry::READINESS_CANDIDATE_NOT_READY.to_string());
                    results.push(result);
                }
                RegisterOutcome::SkippedDuplicate {
                    current_revision_id,
                    current_digest,
                } => {
                    inner.store.remove_version_dir(&version_name);
                    results.push(result_skipped_duplicate(
                        &item,
                        current_revision_id,
                        current_digest,
                    ));
                }
                RegisterOutcome::FailedRollback { detail } => {
                    inner.store.remove_version_dir(&version_name);
                    results.push(result_failed_rollback(&item, &detail));
                }
            }
        }

        inner.store.remove_scan_dir(scan_id);

        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        for result in &results {
            *counts.entry(result.status.clone()).or_insert(0) += 1;
        }
        let written_count = results.iter().filter(|result| result.written).count();
        Ok(ApplyReport {
            scan_id: scan_id.to_string(),
            status: "completed".to_string(),
            items: results,
            counts,
            written_count,
        })
    }

    pub fn discard(&self, scan_id: &str) -> Result<DiscardOutcome, CoreError> {
        if !store::is_valid_scan_id(scan_id) {
            return Err(CoreError::Configuration("invalid scan id".to_string()));
        }
        let mut inner = self.lock_inner()?;
        let session_removed = inner.sessions.remove(scan_id).is_some();
        let mut staged_exists = false;
        if let Ok(path) = inner.store.scan_dir(scan_id) {
            staged_exists = path.exists();
            if staged_exists {
                let _ = store::remove_tree(&path);
            }
        }
        Ok(DiscardOutcome {
            scan_id: scan_id.to_string(),
            removed: session_removed || staged_exists,
        })
    }

    pub fn list(&self) -> Result<Vec<TaskListing>, CoreError> {
        let inner = self.lock_inner()?;
        let rows: Vec<ListingRow> = registry::list_rows(&inner.connection)?;
        let mut listings = Vec::with_capacity(rows.len());
        for row in rows {
            let mut listing = row.listing;
            let intact = inner.store.verify_version_reference(
                &row.version_dir,
                &row.current_digest,
                &listing.code_task_id,
                &row.source_id,
            );
            if !intact {
                listing.readiness = "integrity_error".to_string();
            }
            listings.push(listing);
        }
        Ok(listings)
    }

    /// Frozen C1 host list projection. Returns exactly one row per registered
    /// project with JSON fields `codeTaskId`, `taskId`, `displayName`,
    /// `versionLabel`, `candidateCount`, and `readiness` (always `"not_ready"`).
    /// Candidate counts are computed by matching SQLite candidate revisions
    /// against verified private candidate directories; missing or corrupted
    /// candidate directories are excluded. No source/store paths are exposed.
    pub fn list_projection(&self) -> Result<Vec<TaskListProjection>, CoreError> {
        let inner = self.lock_inner()?;
        let rows = registry::projection_rows(&inner.connection)?;
        let mut projection = Vec::with_capacity(rows.len());
        for row in rows {
            let version_label = match row.current_version_label {
                Some(label) => label,
                None => match row.current_revision_id {
                    Some(revision_id) => format!("revision-{revision_id}"),
                    None => "revision-unavailable".to_string(),
                },
            };
            let mut candidate_count: u64 = 0;
            for candidate in &row.candidates {
                if row.current_revision_id == Some(candidate.revision_id) {
                    continue;
                }
                if inner.store.verify_version_reference(
                    &candidate.version_dir,
                    &candidate.digest,
                    &row.task_id,
                    &row.source_id,
                ) {
                    candidate_count = candidate_count.saturating_add(1);
                }
            }
            projection.push(TaskListProjection {
                code_task_id: row.code_task_id,
                task_id: row.task_id,
                display_name: row.display_name,
                version_label,
                candidate_count,
                readiness: TASK_LIST_READINESS_NOT_READY.to_string(),
            });
        }
        Ok(projection)
    }

    /// Read-only revision review for one registered project. Queries the active
    /// revision and a bounded page of same-project candidates, rebuilds both
    /// payloads through the hardened scanner and returns only closed counts and
    /// safe short digests. Never mutates the registry, store, license, candidate
    /// selection or active pointer, and never executes package content.
    pub fn inspect_revisions(
        &self,
        code_task_id: &str,
        page: u32,
    ) -> Result<RevisionReviewPage, RevisionReviewError> {
        let inner = self
            .lock_inner()
            .map_err(|_| RevisionReviewError::Storage)?;
        revision_review::inspect(&inner.store, &inner.connection, code_task_id, page)
    }

    /// Explicit recovery helper; called once on open under the exclusive store
    /// lock and safe to call again. Never deletes DB references or source files.
    pub fn cleanup_orphans(&self) -> Result<CleanupReport, CoreError> {
        let inner = self.lock_inner()?;
        let referenced = registry::referenced_versions(&inner.connection)?;
        let protected: HashSet<String> = inner.sessions.keys().cloned().collect();
        inner.store.sweep_orphans(&referenced, &protected)
    }

    fn lock_inner(&self) -> Result<std::sync::MutexGuard<'_, Inner>, CoreError> {
        self.inner
            .lock()
            .map_err(|_| CoreError::Storage("core state lock poisoned".to_string()))
    }
}

fn hash_token(token: &[u8; 32]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"opensilk-native-approval-v1\x00");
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

fn base_result(item: &scanner::SessionItem) -> ApplyItemResult {
    ApplyItemResult {
        item_id: item.receipt.item_id.clone(),
        code_task_id: item.receipt.task_id.clone(),
        title: item.receipt.title.clone(),
        version_label: item.receipt.version_label.clone(),
        status: String::new(),
        reason: None,
        detail: None,
        written: false,
        active: false,
        candidate: false,
        current_revision_id: None,
        current_digest: None,
        readiness: None,
    }
}

fn result_from_non_ready(item: &scanner::SessionItem) -> ApplyItemResult {
    let mut result = base_result(item);
    result.status = item.status.clone();
    result.reason = item.receipt.reason.clone();
    result
}

fn result_rejected(item: &scanner::SessionItem, reason: &str, detail: Option<String>) -> ApplyItemResult {
    let mut result = base_result(item);
    result.status = "rejected".to_string();
    result.reason = Some(reason.to_string());
    result.detail = detail;
    result
}

fn result_skipped_duplicate(
    item: &scanner::SessionItem,
    current_revision_id: Option<i64>,
    current_digest: Option<String>,
) -> ApplyItemResult {
    let mut result = base_result(item);
    result.status = "skipped_duplicate".to_string();
    result.current_revision_id = current_revision_id;
    result.current_digest = current_digest;
    result.readiness = Some(registry::READINESS_REGISTERED_NOT_READY.to_string());
    result
}

fn result_failed_rollback(item: &scanner::SessionItem, detail: &str) -> ApplyItemResult {
    let mut result = base_result(item);
    result.status = "failed_rollback".to_string();
    result.reason = Some("db_error".to_string());
    result.detail = Some(detail.to_string());
    result
}

#[cfg(test)]
mod private_token_tests {
    use super::*;

    #[test]
    fn forged_token_is_rejected_without_writes() {
        let root = tempfile::tempdir().unwrap();
        let store = root.path().join("store");
        std::fs::create_dir(&store).unwrap();
        let core = ImportCore::open(&store).unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("fixtures")
            .join("packages")
            .join("catalog-check");
        let outcome = core.scan(ScanMode::Single, &fixture).unwrap();
        let item_id = outcome.receipt.items[0].item_id.clone();
        let forged = NativeApproval {
            scan_id: outcome.receipt.scan_id.clone(),
            token: [0u8; 32],
        };
        let error = core
            .apply(&outcome.receipt.scan_id, &[item_id], &forged)
            .unwrap_err();
        assert_eq!(error, CoreError::ApprovalInvalid);
        assert!(core.list().unwrap().is_empty());
    }
}

