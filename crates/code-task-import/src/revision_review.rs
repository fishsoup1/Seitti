//! Read-only revision/candidate static comparison for the code task review dialog.
//!
//! This module never writes the registry, store, candidate selection, license or
//! active pointer, never executes package content and never reads the mutable
//! source directory. Current and candidate facts are rebuilt from the frozen
//! app-owned payload through the existing hardened scanner; only closed counts,
//! safe labels and short digest prefixes leave this module.

use crate::limits::CAP_MAX_PACKAGE_FILES;
use crate::registry::{
    READINESS_CANDIDATE_NOT_READY, READINESS_REGISTERED_NOT_READY,
};
use crate::scanner::{
    scan_package_for_review, StagedSnapshot, STAGED_SNAPSHOT_FORMAT,
};
use crate::store::{
    is_valid_version_name, read_small_file, Store, MARKER_FILE, MARKER_MAGIC, PAYLOAD_DIR,
    SNAPSHOT_FILE,
};
use crate::winfs::DirHandle;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub const REVISION_REVIEW_PAGE_SIZE: u32 = 4;
pub const REVISION_REVIEW_MAX_PAGE: u32 = 1000;
const SNAPSHOT_READ_CAP: u64 = 8 * 1024 * 1024;
const MARKER_READ_CAP: u64 = 4096;
const SHORT_DIGEST_HEX_CHARS: usize = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevisionReviewError {
    InvalidCodeTaskId,
    NotFound,
    PageOutOfRange,
    CurrentUnverifiable,
    RegistryIntegrity,
    Storage,
}

impl std::fmt::Display for RevisionReviewError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let code = match self {
            Self::InvalidCodeTaskId => "invalid_code_task_id",
            Self::NotFound => "not_found",
            Self::PageOutOfRange => "page_out_of_range",
            Self::CurrentUnverifiable => "current_unverifiable",
            Self::RegistryIntegrity => "registry_integrity",
            Self::Storage => "storage_unavailable",
        };
        formatter.write_str(code)
    }
}

impl std::error::Error for RevisionReviewError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionReviewCurrent {
    pub revision_id: i64,
    pub version_label: Option<String>,
    pub file_count: u64,
    pub total_bytes: u64,
    pub digest_short: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionReviewCandidate {
    pub revision_id: i64,
    pub version_label: Option<String>,
    pub verifiable: bool,
    pub file_count: Option<u64>,
    pub total_bytes: Option<u64>,
    pub digest_short: Option<String>,
    pub added: Option<u64>,
    pub deleted: Option<u64>,
    pub modified: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionReviewPage {
    pub code_task_id: String,
    pub current: RevisionReviewCurrent,
    pub candidates: Vec<RevisionReviewCandidate>,
    pub page: u32,
    pub page_size: u32,
    pub total_candidates: u64,
    pub total_pages: u64,
}

#[derive(Debug, Clone)]
struct ProjectRow {
    source_id: String,
    task_id: String,
    current_revision_id: Option<i64>,
    current_digest: Option<String>,
}

#[derive(Debug, Clone)]
struct RevisionRow {
    revision_id: i64,
    source_id: String,
    task_id: String,
    version_label: Option<String>,
    digest: String,
    manifest_json: String,
    entry_path: String,
    file_count: i64,
    total_bytes: i64,
    is_active: bool,
    version_dir: String,
    readiness: String,
}

#[derive(Debug)]
struct VerifiedFacts {
    file_count: u64,
    total_bytes: u64,
    digest_short: String,
    stats: HashMap<String, ([u8; 32], u64)>,
}

pub(crate) fn inspect(
    store: &Store,
    connection: &Connection,
    code_task_id: &str,
    page: u32,
) -> Result<RevisionReviewPage, RevisionReviewError> {
    if !valid_code_task_id(code_task_id) {
        return Err(RevisionReviewError::InvalidCodeTaskId);
    }
    if page == 0 || page > REVISION_REVIEW_MAX_PAGE {
        return Err(RevisionReviewError::PageOutOfRange);
    }

    let project = connection
        .query_row(
            "SELECT source_id, task_id, current_revision_id, current_digest
             FROM opensilk_native_projects
             WHERE code_task_id = ?1",
            params![code_task_id],
            |row| {
                Ok(ProjectRow {
                    source_id: row.get(0)?,
                    task_id: row.get(1)?,
                    current_revision_id: row.get(2)?,
                    current_digest: row.get(3)?,
                })
            },
        )
        .optional()
        .map_err(|_| RevisionReviewError::Storage)?;
    let Some(project) = project else {
        return Err(RevisionReviewError::NotFound);
    };
    if !valid_source_id(&project.source_id) || !valid_task_id(&project.task_id) {
        return Err(RevisionReviewError::RegistryIntegrity);
    }
    let Some(current_revision_id) = project.current_revision_id else {
        return Err(RevisionReviewError::RegistryIntegrity);
    };
    let Some(current_digest) = project.current_digest.as_deref() else {
        return Err(RevisionReviewError::RegistryIntegrity);
    };
    if current_revision_id <= 0 || !valid_digest(current_digest) {
        return Err(RevisionReviewError::RegistryIntegrity);
    }

    let current_row = connection
        .query_row(
            "SELECT revision_id, source_id, task_id, version_label, digest, manifest_json,
                    entry_path, file_count, total_bytes, is_active, version_dir, readiness
             FROM opensilk_native_revisions
             WHERE revision_id = ?1",
            params![current_revision_id],
            map_revision_row,
        )
        .optional()
        .map_err(|_| RevisionReviewError::Storage)?;
    let Some(current_row) = current_row else {
        return Err(RevisionReviewError::RegistryIntegrity);
    };
    if current_row.source_id != project.source_id
        || current_row.task_id != project.task_id
        || !current_row.is_active
        || current_row.readiness != READINESS_REGISTERED_NOT_READY
        || current_row.digest != current_digest
    {
        return Err(RevisionReviewError::RegistryIntegrity);
    }

    let current_facts = verify_revision(store, &project.source_id, &project.task_id, &current_row)
        .map_err(|_| RevisionReviewError::CurrentUnverifiable)?;

    let candidate_count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM opensilk_native_revisions
             WHERE source_id = ?1 AND task_id = ?2
               AND is_active = 0 AND readiness = ?3",
            params![
                &project.source_id,
                &project.task_id,
                READINESS_CANDIDATE_NOT_READY
            ],
            |row| row.get(0),
        )
        .map_err(|_| RevisionReviewError::Storage)?;
    if candidate_count < 0 {
        return Err(RevisionReviewError::RegistryIntegrity);
    }
    let total_candidates = candidate_count as u64;
    let page_size = u64::from(REVISION_REVIEW_PAGE_SIZE);
    let total_pages = if total_candidates == 0 {
        0
    } else {
        (total_candidates + page_size - 1) / page_size
    };
    if u64::from(page) > 1 && u64::from(page) > total_pages {
        return Err(RevisionReviewError::PageOutOfRange);
    }

    let offset = (u64::from(page) - 1)
        .checked_mul(page_size)
        .and_then(|value| i64::try_from(value).ok())
        .ok_or(RevisionReviewError::PageOutOfRange)?;
    let mut statement = connection
        .prepare(
            "SELECT revision_id, source_id, task_id, version_label, digest, manifest_json,
                    entry_path, file_count, total_bytes, is_active, version_dir, readiness
             FROM opensilk_native_revisions
             WHERE source_id = ?1 AND task_id = ?2
               AND is_active = 0 AND readiness = ?3
             ORDER BY revision_id ASC
             LIMIT ?4 OFFSET ?5",
        )
        .map_err(|_| RevisionReviewError::Storage)?;
    let mapped = statement
        .query_map(
            params![
                &project.source_id,
                &project.task_id,
                READINESS_CANDIDATE_NOT_READY,
                i64::from(REVISION_REVIEW_PAGE_SIZE),
                offset
            ],
            map_revision_row,
        )
        .map_err(|_| RevisionReviewError::Storage)?;
    let mut candidate_rows = Vec::with_capacity(REVISION_REVIEW_PAGE_SIZE as usize);
    for row in mapped {
        candidate_rows.push(row.map_err(|_| RevisionReviewError::Storage)?);
    }
    if candidate_rows.len() > REVISION_REVIEW_PAGE_SIZE as usize {
        return Err(RevisionReviewError::RegistryIntegrity);
    }

    let mut candidates = Vec::with_capacity(candidate_rows.len());
    for row in candidate_rows {
        if row.revision_id <= 0
            || row.source_id != project.source_id
            || row.task_id != project.task_id
            || row.is_active
            || row.readiness != READINESS_CANDIDATE_NOT_READY
        {
            return Err(RevisionReviewError::RegistryIntegrity);
        }
        match verify_revision(store, &project.source_id, &project.task_id, &row) {
            Ok(facts) => {
                let (added, deleted, modified) = diff_stats(&current_facts.stats, &facts.stats);
                candidates.push(RevisionReviewCandidate {
                    revision_id: row.revision_id,
                    version_label: row.version_label.clone(),
                    verifiable: true,
                    file_count: Some(facts.file_count),
                    total_bytes: Some(facts.total_bytes),
                    digest_short: Some(facts.digest_short),
                    added: Some(added),
                    deleted: Some(deleted),
                    modified: Some(modified),
                });
            }
            Err(_) => {
                candidates.push(RevisionReviewCandidate {
                    revision_id: row.revision_id,
                    version_label: row.version_label.clone(),
                    verifiable: false,
                    file_count: None,
                    total_bytes: None,
                    digest_short: None,
                    added: None,
                    deleted: None,
                    modified: None,
                });
            }
        }
    }

    Ok(RevisionReviewPage {
        code_task_id: code_task_id.to_string(),
        current: RevisionReviewCurrent {
            revision_id: current_row.revision_id,
            version_label: current_row.version_label.clone(),
            file_count: current_facts.file_count,
            total_bytes: current_facts.total_bytes,
            digest_short: current_facts.digest_short,
        },
        candidates,
        page,
        page_size: REVISION_REVIEW_PAGE_SIZE,
        total_candidates,
        total_pages,
    })
}

fn map_revision_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RevisionRow> {
    Ok(RevisionRow {
        revision_id: row.get(0)?,
        source_id: row.get(1)?,
        task_id: row.get(2)?,
        version_label: row.get(3)?,
        digest: row.get(4)?,
        manifest_json: row.get(5)?,
        entry_path: row.get(6)?,
        file_count: row.get(7)?,
        total_bytes: row.get(8)?,
        is_active: row.get::<_, i64>(9)? != 0,
        version_dir: row.get(10)?,
        readiness: row.get(11)?,
    })
}

fn verify_revision(
    store: &Store,
    expected_source_id: &str,
    expected_task_id: &str,
    row: &RevisionRow,
) -> Result<VerifiedFacts, ()> {
    if row.revision_id <= 0
        || row.source_id != expected_source_id
        || row.task_id != expected_task_id
        || !valid_digest(&row.digest)
        || !is_valid_version_name(&row.version_dir)
        || row.file_count <= 0
        || row.file_count > CAP_MAX_PACKAGE_FILES as i64
        || row.total_bytes < 0
        || row.entry_path.is_empty()
        || row.manifest_json.is_empty()
    {
        return Err(());
    }
    let file_count = row.file_count as u64;
    let total_bytes = row.total_bytes as u64;
    let digest_short = short_digest(&row.digest).ok_or(())?;

    let directory = store.versions_root().join(&row.version_dir);
    let directory_handle = DirHandle::open_app(&directory).map_err(|_| ())?;

    let marker = read_small_file(&directory.join(MARKER_FILE), MARKER_READ_CAP).map_err(|_| ())?;
    let expected_marker = format!("{MARKER_MAGIC}\n{}\n", row.digest);
    if marker != expected_marker.as_bytes() {
        return Err(());
    }

    let snapshot_bytes = read_small_file(&directory.join(SNAPSHOT_FILE), SNAPSHOT_READ_CAP)
        .map_err(|_| ())?;
    let snapshot: StagedSnapshot = serde_json::from_slice(&snapshot_bytes).map_err(|_| ())?;
    if snapshot.format != STAGED_SNAPSHOT_FORMAT
        || snapshot.digest != row.digest
        || snapshot.id != row.task_id
        || snapshot.source_id != row.source_id
        || snapshot.manifest_json != row.manifest_json
        || snapshot.entry_path != row.entry_path
        || snapshot.version_label != row.version_label
        || snapshot.file_count != row.file_count as usize
        || snapshot.total_bytes != total_bytes
        || snapshot.limits.validate().is_err()
    {
        return Err(());
    }
    let mut snapshot_inventory: HashMap<String, u64> = HashMap::with_capacity(snapshot.files.len());
    let mut snapshot_inventory_bytes: u64 = 0;
    for file in &snapshot.files {
        if file.path.is_empty() || snapshot_inventory.insert(file.path.clone(), file.size).is_some() {
            return Err(());
        }
        snapshot_inventory_bytes = snapshot_inventory_bytes.checked_add(file.size).ok_or(())?;
    }
    if snapshot.files.len() != snapshot.file_count
        || snapshot_inventory.len() != snapshot.file_count
        || snapshot_inventory_bytes != total_bytes
    {
        return Err(());
    }

    let payload_handle = DirHandle::open_app(&directory.join(PAYLOAD_DIR)).map_err(|_| ())?;
    let scanned = scan_package_for_review(&payload_handle, &snapshot.limits).ok_or(())?;
    drop(payload_handle);
    drop(directory_handle);

    if scanned.snapshot.format != STAGED_SNAPSHOT_FORMAT
        || scanned.snapshot.format != snapshot.format
        || scanned.snapshot.digest != row.digest
        || scanned.snapshot.digest != snapshot.digest
        || scanned.manifest.id != row.task_id
        || scanned.manifest.id != snapshot.id
        || scanned.manifest.name != snapshot.name
        || scanned.manifest.entry_path != row.entry_path
        || scanned.manifest.entry_path != snapshot.entry_path
        || scanned.manifest.manifest_json != row.manifest_json
        || scanned.manifest.manifest_json != snapshot.manifest_json
        || scanned.manifest.version_label != row.version_label
        || scanned.manifest.version_label != snapshot.version_label
        || scanned.snapshot.id != row.task_id
        || scanned.snapshot.name != snapshot.name
        || scanned.snapshot.manifest_json != row.manifest_json
        || scanned.snapshot.manifest_json != snapshot.manifest_json
        || scanned.snapshot.entry_path != row.entry_path
        || scanned.snapshot.entry_path != snapshot.entry_path
        || scanned.snapshot.version_label != row.version_label
        || scanned.snapshot.version_label != snapshot.version_label
        || scanned.snapshot.file_count != row.file_count as usize
        || scanned.snapshot.file_count != snapshot.file_count
        || scanned.snapshot.total_bytes != total_bytes
        || scanned.snapshot.total_bytes != snapshot.total_bytes
        || scanned.snapshot.limits != snapshot.limits
        || scanned.records.len() != scanned.snapshot.file_count
    {
        return Err(());
    }
    let mut scanned_inventory: HashMap<String, u64> =
        HashMap::with_capacity(scanned.snapshot.files.len());
    for file in &scanned.snapshot.files {
        if file.path.is_empty() || scanned_inventory.insert(file.path.clone(), file.size).is_some() {
            return Err(());
        }
    }
    // The scanned order is canonical, but a stored snapshot's inventory is
    // equivalent as a (path, size) set; duplicates or forged details fail closed.
    if scanned.snapshot.files.len() != scanned.snapshot.file_count
        || scanned_inventory.len() != scanned.snapshot.file_count
        || scanned_inventory != snapshot_inventory
    {
        return Err(());
    }

    let mut stats: HashMap<String, ([u8; 32], u64)> = HashMap::with_capacity(scanned.records.len());
    let mut summed_bytes: u64 = 0;
    for (path, data) in scanned.records {
        if path.is_empty() {
            return Err(());
        }
        let size = data.len() as u64;
        summed_bytes = summed_bytes.checked_add(size).ok_or(())?;
        let digest = Sha256::digest(&data);
        let mut hash = [0u8; 32];
        hash.copy_from_slice(&digest);
        stats.insert(path, (hash, size));
    }
    if summed_bytes != total_bytes || stats.len() as u64 != file_count {
        return Err(());
    }
    if stats.len() != snapshot_inventory.len()
        || snapshot_inventory
            .iter()
            .any(|(path, size)| stats.get(path).map_or(true, |(_, actual_size)| actual_size != size))
    {
        return Err(());
    }

    Ok(VerifiedFacts {
        file_count,
        total_bytes,
        digest_short,
        stats,
    })
}

fn diff_stats(
    current: &HashMap<String, ([u8; 32], u64)>,
    candidate: &HashMap<String, ([u8; 32], u64)>,
) -> (u64, u64, u64) {
    let mut added = 0u64;
    let mut modified = 0u64;
    let mut deleted = 0u64;
    for (path, (candidate_hash, _size)) in candidate {
        match current.get(path) {
            None => added += 1,
            Some((current_hash, _current_size)) => {
                if current_hash != candidate_hash {
                    modified += 1;
                }
            }
        }
    }
    for path in current.keys() {
        if !candidate.contains_key(path) {
            deleted += 1;
        }
    }
    (added, deleted, modified)
}

pub(crate) fn valid_code_task_id(value: &str) -> bool {
    value
        .strip_prefix("ct-")
        .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(is_lower_hex_byte))
}

fn valid_source_id(value: &str) -> bool {
    value
        .strip_prefix("src-")
        .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(is_lower_hex_byte))
}

fn valid_task_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 || !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

fn valid_digest(value: &str) -> bool {
    value
        .strip_prefix("sha256:")
        .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(is_lower_hex_byte))
}

fn short_digest(value: &str) -> Option<String> {
    if !valid_digest(value) {
        return None;
    }
    Some(value[7..7 + SHORT_DIGEST_HEX_CHARS].to_string())
}

fn is_lower_hex_byte(byte: u8) -> bool {
    byte.is_ascii_digit() || matches!(byte, b'a'..=b'f')
}