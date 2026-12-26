use crate::error::CoreError;
use crate::identity::source_id_from_identity;
use crate::limits::Limits;
use crate::manifest::{
    fold_case, is_forbidden_secret_name, parse_and_validate, validate_component_name,
    ManifestFailure, ManifestMeta, ValidManifest, MANIFEST_NAME, SRC_DIR_NAME,
};
use crate::store::{
    new_item_id, write_staged_snapshot, Store, PAYLOAD_DIR,
};
use crate::winfs::{DirEntryInfo, DirHandle, FileHandle, FileIdentity, FsError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

pub const STAGED_SNAPSHOT_FORMAT: &str = "opensilk.native.package.snapshot.v2";
pub const DIGEST_DOMAIN: &[u8] = b"opensilk-package-digest-v1\x00";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScanMode {
    Single,
    Batch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReceiptItem {
    #[serde(rename = "itemId")]
    pub item_id: String,
    pub title: String,
    #[serde(rename = "id")]
    pub task_id: Option<String>,
    #[serde(rename = "versionLabel")]
    pub version_label: Option<String>,
    pub status: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanReceipt {
    pub scan_id: String,
    pub status: String,
    pub reason: Option<String>,
    pub items: Vec<ReceiptItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StagedFile {
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StagedSnapshot {
    pub format: String,
    /// Opaque per-package-root identity from the verified source directory handle.
    pub source_id: String,
    pub id: String,
    pub name: String,
    pub version_label: Option<String>,
    pub manifest_json: String,
    pub entry_path: String,
    pub digest: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub files: Vec<StagedFile>,
    pub limits: Limits,
}

#[derive(Debug, Clone)]
pub struct SessionItem {
    pub receipt: ReceiptItem,
    pub status: String,
    pub staged: Option<StagedSnapshot>,
    pub package_name: String,
    pub package_identity: Option<FileIdentity>,
}

#[derive(Debug, Clone)]
pub struct ScanBuild {
    pub receipt: ScanReceipt,
    pub selected_identity: Option<FileIdentity>,
    pub items: Vec<SessionItem>,
}

#[derive(Debug, Clone)]
pub struct DriftResult {
    pub unchanged: bool,
    pub reason: Option<String>,
}

#[derive(Debug)]
pub enum StreamAbort {
    Cancelled,
    LimitRootBatch,
    LimitRootPackage,
    LimitPackageEntries,
    LimitBatchEntries,
    Fs(FsError),
}

pub struct ScanBudget<'a> {
    pub limits: &'a Limits,
    pub batch_mode: bool,
    pub batch_entries: usize,
    pub package_entries: usize,
    pub batch_used: u64,
    pub batch_limit: Option<u64>,
    pub cancel: &'a dyn Fn() -> bool,
}

impl<'a> ScanBudget<'a> {
    pub fn new(limits: &'a Limits, batch_mode: bool, cancel: &'a dyn Fn() -> bool) -> Self {
        Self {
            limits,
            batch_mode,
            batch_entries: 0,
            package_entries: 0,
            batch_used: 0,
            batch_limit: if batch_mode {
                Some(limits.max_batch_bytes)
            } else {
                None
            },
            cancel,
        }
    }
}

/// Generic bounded streaming collector shared by the Windows handle stream and
/// unit-test fake iterators. It pulls at most `max_root_entries` entries,
/// increments package/batch counters as each entry is pulled, checks budgets
/// before pulling the next entry, and sorts only after EOF.
pub(crate) fn collect_bounded_stream<F>(
    mut next_entry: F,
    limits: &Limits,
    mut package_entries: Option<&mut usize>,
    mut batch_entries: Option<&mut usize>,
    parent_root: bool,
    cancel: &dyn Fn() -> bool,
) -> Result<Vec<DirEntryInfo>, StreamAbort>
where
    F: FnMut() -> Result<Option<DirEntryInfo>, FsError>,
{
    if cancel() {
        return Err(StreamAbort::Cancelled);
    }
    let mut local = 0usize;
    let mut entries = Vec::new();
    loop {
        if cancel() {
            return Err(StreamAbort::Cancelled);
        }
        let Some(entry) = next_entry().map_err(StreamAbort::Fs)? else {
            break;
        };
        local += 1;
        let package_overflow = if let Some(counter) = package_entries.as_deref_mut() {
            *counter += 1;
            *counter > limits.max_package_entries
        } else {
            false
        };
        let batch_overflow = if let Some(counter) = batch_entries.as_deref_mut() {
            *counter += 1;
            *counter > limits.max_batch_entries
        } else {
            false
        };
        if local > limits.max_root_entries {
            return Err(if parent_root {
                StreamAbort::LimitRootBatch
            } else {
                StreamAbort::LimitRootPackage
            });
        }
        if package_overflow {
            return Err(StreamAbort::LimitPackageEntries);
        }
        if batch_overflow {
            return Err(StreamAbort::LimitBatchEntries);
        }
        entries.push(entry);
    }
    entries.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(entries)
}

fn collect_package_entries(
    dir: &DirHandle,
    budget: &mut ScanBudget<'_>,
    parent_root: bool,
    label: &str,
) -> Result<Vec<DirEntryInfo>, StreamAbort> {
    let _ = label;
    let limits = budget.limits;
    let cancel = budget.cancel;
    let batch_mode = budget.batch_mode;
    if cancel() {
        return Err(StreamAbort::Cancelled);
    }
    let mut stream = dir.stream();
    let package_counter = if parent_root {
        None
    } else {
        Some(&mut budget.package_entries)
    };
    let batch_counter = if batch_mode {
        Some(&mut budget.batch_entries)
    } else {
        None
    };
    collect_bounded_stream(
        || stream.next_entry(),
        limits,
        package_counter,
        batch_counter,
        parent_root,
        cancel,
    )
}

enum FailureKind {
    Rejected(String),
    Unsupported(String),
    Cancelled,
    BatchLimit(String),
}

struct PackageFailure {
    kind: FailureKind,
    meta: ManifestMeta,
}

fn package_failure(meta: &ManifestMeta, kind: FailureKind) -> PackageFailure {
    PackageFailure {
        kind,
        meta: meta.clone(),
    }
}

fn fs_code(error: FsError) -> String {
    error.code().to_string()
}

fn map_stream_abort(abort: StreamAbort, meta: &ManifestMeta) -> PackageFailure {
    match abort {
        StreamAbort::Cancelled => package_failure(meta, FailureKind::Cancelled),
        StreamAbort::LimitRootBatch => package_failure(meta, FailureKind::BatchLimit("limit_root_entries".to_string())),
        StreamAbort::LimitRootPackage => package_failure(meta, FailureKind::Rejected("limit_root_entries".to_string())),
        StreamAbort::LimitPackageEntries => package_failure(meta, FailureKind::Rejected("limit_package_entries".to_string())),
        StreamAbort::LimitBatchEntries => package_failure(meta, FailureKind::BatchLimit("limit_batch_entries".to_string())),
        StreamAbort::Fs(error) => package_failure(meta, FailureKind::Rejected(fs_code(error))),
    }
}

fn manifest_failure(failure: ManifestFailure) -> PackageFailure {
    if failure.code == "Unsupported" {
        package_failure(&failure.meta, FailureKind::Unsupported(failure.detail))
    } else {
        package_failure(&failure.meta, FailureKind::Rejected(failure.code))
    }
}

pub struct PackageCore {
    pub meta: ValidManifest,
    pub records: Vec<(String, Vec<u8>)>,
    pub snapshot: StagedSnapshot,
}

struct WalkState<'a, 'b> {
    budget: &'b mut ScanBudget<'a>,
    limits: &'a Limits,
    records: Vec<(String, Vec<u8>)>,
    directory_paths: HashSet<String>,
    file_count: usize,
    total_bytes: u64,
    protected_handles: Vec<FileHandle>,
    meta: ManifestMeta,
}

enum WalkError {
    Failure(PackageFailure),
}

fn walk_failure(meta: &ManifestMeta, kind: FailureKind) -> WalkError {
    WalkError::Failure(package_failure(meta, kind))
}

fn walk_directory(
    dir: &DirHandle,
    rel_dir: &str,
    depth: usize,
    state: &mut WalkState<'_, '_>,
) -> Result<(), WalkError> {
    if (state.budget.cancel)() {
        return Err(walk_failure(&state.meta, FailureKind::Cancelled));
    }
    let entries = collect_package_entries(dir, state.budget, false, rel_dir)
        .map_err(|abort| WalkError::Failure(map_stream_abort(abort, &state.meta)))?;
    let mut seen: HashMap<String, String> = HashMap::new();
    for entry in entries {
        if (state.budget.cancel)() {
            return Err(walk_failure(&state.meta, FailureKind::Cancelled));
        }
        let name = &entry.name;
        if let Err((_code, _detail)) = validate_component_name(name, "invalid_path_component") {
            return Err(walk_failure(
                &state.meta,
                FailureKind::Rejected("invalid_path_component".to_string()),
            ));
        }
        let folded = fold_case(name);
        if let Some(previous) = seen.get(&folded) {
            let _ = previous;
            return Err(walk_failure(
                &state.meta,
                FailureKind::Rejected("case_collision".to_string()),
            ));
        }
        seen.insert(folded, name.clone());
        let rel_path = format!("{rel_dir}/{name}");
        if rel_path.len() > state.limits.max_relpath_bytes {
            return Err(walk_failure(
                &state.meta,
                FailureKind::Rejected("limit_relpath_length".to_string()),
            ));
        }
        if entry.is_reparse || entry.attributes & 0x400 != 0 {
            return Err(walk_failure(
                &state.meta,
                FailureKind::Rejected("reparse_point".to_string()),
            ));
        }
        if entry.is_dir {
            if is_forbidden_secret_name(name, true) {
                return Err(walk_failure(
                    &state.meta,
                    FailureKind::Rejected("forbidden_secret_file".to_string()),
                ));
            }
            if depth + 1 > state.limits.max_depth {
                return Err(walk_failure(
                    &state.meta,
                    FailureKind::Rejected("limit_depth".to_string()),
                ));
            }
            let child_dir = dir.open_child_dir(&entry).map_err(|error| {
                walk_failure(&state.meta, FailureKind::Rejected(fs_code(error)))
            })?;
            state.directory_paths.insert(rel_path.clone());
            walk_directory(&child_dir, &rel_path, depth + 1, state)?;
        } else if entry.attributes & 0x40 != 0 {
            return Err(walk_failure(
                &state.meta,
                FailureKind::Rejected("non_regular_file".to_string()),
            ));
        } else {
            if is_forbidden_secret_name(name, false) {
                return Err(walk_failure(
                    &state.meta,
                    FailureKind::Rejected("forbidden_secret_file".to_string()),
                ));
            }
            let file_handle = dir.open_child_file(&entry).map_err(|error| {
                walk_failure(&state.meta, FailureKind::Rejected(fs_code(error)))
            })?;
            if file_handle.stat.nlinks != 1 {
                return Err(walk_failure(
                    &state.meta,
                    FailureKind::Rejected("hard_link".to_string()),
                ));
            }
            if depth + 1 > state.limits.max_depth {
                return Err(walk_failure(
                    &state.meta,
                    FailureKind::Rejected("limit_depth".to_string()),
                ));
            }
            state.file_count += 1;
            if state.file_count > state.limits.max_package_files {
                return Err(walk_failure(
                    &state.meta,
                    FailureKind::Rejected("limit_package_files".to_string()),
                ));
            }
            let size = file_handle.stat.size;
            if size > state.limits.max_file_bytes {
                return Err(walk_failure(
                    &state.meta,
                    FailureKind::Rejected("limit_file_bytes".to_string()),
                ));
            }
            if size > state.limits.max_package_bytes {
                return Err(walk_failure(
                    &state.meta,
                    FailureKind::Rejected("limit_package_bytes".to_string()),
                ));
            }
            if let (Some(limit), Some(_)) = (state.budget.batch_limit, Some(())) {
                if state.budget.batch_used.saturating_add(size) > limit {
                    return Err(walk_failure(
                        &state.meta,
                        FailureKind::BatchLimit("limit_batch_bytes".to_string()),
                    ));
                }
            }
            let cap = state.limits.max_file_bytes.min(state.limits.max_package_bytes);
            let data = file_handle.read_all_bounded(cap).map_err(|error| {
                walk_failure(&state.meta, FailureKind::Rejected(fs_code(error)))
            })?;
            if data.len() as u64 > state.limits.max_file_bytes {
                return Err(walk_failure(
                    &state.meta,
                    FailureKind::Rejected("limit_file_bytes".to_string()),
                ));
            }
            if state.total_bytes.saturating_add(data.len() as u64) > state.limits.max_package_bytes {
                return Err(walk_failure(
                    &state.meta,
                    FailureKind::Rejected("limit_package_bytes".to_string()),
                ));
            }
            if let Some(limit) = state.budget.batch_limit {
                if state.budget.batch_used.saturating_add(data.len() as u64) > limit {
                    return Err(walk_failure(
                        &state.meta,
                        FailureKind::BatchLimit("limit_batch_bytes".to_string()),
                    ));
                }
                state.budget.batch_used += data.len() as u64;
            }
            state.total_bytes += data.len() as u64;
            state.records.push((rel_path, data));
            state.protected_handles.push(file_handle);
        }
    }
    Ok(())
}

fn sized_rejection(size: u64, limits: &Limits, include_manifest: bool) -> Option<&'static str> {
    if include_manifest && size > limits.max_manifest_bytes {
        return Some("limit_manifest_bytes");
    }
    if size > limits.max_file_bytes {
        return Some("limit_file_bytes");
    }
    if size > limits.max_package_bytes {
        return Some("limit_package_bytes");
    }
    None
}

fn compute_digest(records: &[(String, Vec<u8>)]) -> String {
    let mut ordered: Vec<&(String, Vec<u8>)> = records.iter().collect();
    ordered.sort_by(|left, right| left.0.cmp(&right.0));
    let mut hasher = Sha256::new();
    hasher.update(DIGEST_DOMAIN);
    for (path, data) in ordered {
        let path_bytes = path.as_bytes();
        hasher.update((path_bytes.len() as u64).to_be_bytes());
        hasher.update(path_bytes);
        hasher.update((data.len() as u64).to_be_bytes());
        hasher.update(data);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    format!("sha256:{hex}")
}

fn scan_package_core<'a>(
    dir_handle: &DirHandle,
    limits: &'a Limits,
    budget: &mut ScanBudget<'a>,
) -> Result<PackageCore, PackageFailure> {
    let mut receipt_meta = ManifestMeta::default();
    let root_entries = collect_package_entries(dir_handle, budget, false, "package root")
        .map_err(|abort| map_stream_abort(abort, &receipt_meta))?;

    let root_names: Vec<String> = root_entries.iter().map(|entry| entry.name.clone()).collect();
    for name in &root_names {
        if name != MANIFEST_NAME && name != SRC_DIR_NAME {
            return Err(package_failure(
                &receipt_meta,
                FailureKind::Rejected("unexpected_root_entry".to_string()),
            ));
        }
    }
    let manifest_entry = root_entries.iter().find(|entry| entry.name == MANIFEST_NAME);
    if manifest_entry.is_none() {
        return Err(package_failure(
            &receipt_meta,
            FailureKind::Rejected("missing_manifest".to_string()),
        ));
    }
    let src_entry = root_entries.iter().find(|entry| entry.name == SRC_DIR_NAME);
    if src_entry.is_none() {
        return Err(package_failure(
            &receipt_meta,
            FailureKind::Rejected("missing_src".to_string()),
        ));
    }
    let manifest_entry = manifest_entry.unwrap();
    let src_entry = src_entry.unwrap();

    if manifest_entry.is_reparse || manifest_entry.attributes & 0x400 != 0 {
        return Err(package_failure(
            &receipt_meta,
            FailureKind::Rejected("reparse_point".to_string()),
        ));
    }
    if manifest_entry.is_dir {
        return Err(package_failure(
            &receipt_meta,
            FailureKind::Rejected("manifest_not_file".to_string()),
        ));
    }
    let manifest_handle = dir_handle.open_child_file(manifest_entry).map_err(|error| {
        if error == FsError::NotRegularFile {
            package_failure(&receipt_meta, FailureKind::Rejected("manifest_not_file".to_string()))
        } else {
            package_failure(&receipt_meta, FailureKind::Rejected(fs_code(error)))
        }
    })?;
    if manifest_handle.stat.nlinks != 1 {
        return Err(package_failure(
            &receipt_meta,
            FailureKind::Rejected("hard_link".to_string()),
        ));
    }
    let manifest_size = manifest_handle.stat.size;
    if let Some(code) = sized_rejection(manifest_size, limits, true) {
        return Err(package_failure(
            &receipt_meta,
            FailureKind::Rejected(code.to_string()),
        ));
    }
    if let Some(limit) = budget.batch_limit {
        if budget.batch_used.saturating_add(manifest_size) > limit {
            return Err(package_failure(
                &receipt_meta,
                FailureKind::BatchLimit("limit_batch_bytes".to_string()),
            ));
        }
    }
    let manifest_cap = limits
        .max_manifest_bytes
        .min(limits.max_file_bytes)
        .min(limits.max_package_bytes);
    let manifest_bytes = manifest_handle.read_all_bounded(manifest_cap).map_err(|error| {
        package_failure(&receipt_meta, FailureKind::Rejected(fs_code(error)))
    })?;
    if let Some(code) = sized_rejection(manifest_bytes.len() as u64, limits, true) {
        return Err(package_failure(
            &receipt_meta,
            FailureKind::Rejected(code.to_string()),
        ));
    }
    if let Some(limit) = budget.batch_limit {
        if budget.batch_used.saturating_add(manifest_bytes.len() as u64) > limit {
            return Err(package_failure(
                &receipt_meta,
                FailureKind::BatchLimit("limit_batch_bytes".to_string()),
            ));
        }
        budget.batch_used += manifest_bytes.len() as u64;
    }

    let manifest = match parse_and_validate(&manifest_bytes, limits) {
        Ok(manifest) => manifest,
        Err(failure) => return Err(manifest_failure(failure)),
    };
    receipt_meta = ManifestMeta {
        id: Some(manifest.id.clone()),
        name: Some(manifest.name.clone()),
        version_label: manifest.version_label.clone(),
        manifest_json: Some(manifest.manifest_json.clone()),
        entry_kind: Some("script".to_string()),
        entry_path: Some(manifest.entry_path.clone()),
    };

    if src_entry.is_reparse || src_entry.attributes & 0x400 != 0 {
        return Err(package_failure(
            &receipt_meta,
            FailureKind::Rejected("reparse_point".to_string()),
        ));
    }
    if !src_entry.is_dir {
        return Err(package_failure(
            &receipt_meta,
            FailureKind::Rejected("src_not_directory".to_string()),
        ));
    }
    let src_handle = dir_handle.open_child_dir(src_entry).map_err(|error| {
        if error == FsError::NotDirectory {
            package_failure(&receipt_meta, FailureKind::Rejected("src_not_directory".to_string()))
        } else {
            package_failure(&receipt_meta, FailureKind::Rejected(fs_code(error)))
        }
    })?;

    let mut state = WalkState {
        budget,
        limits,
        records: vec![(MANIFEST_NAME.to_string(), manifest_bytes.clone())],
        directory_paths: HashSet::from([SRC_DIR_NAME.to_string()]),
        file_count: 1,
        total_bytes: manifest_bytes.len() as u64,
        protected_handles: vec![manifest_handle],
        meta: receipt_meta.clone(),
    };
    walk_directory(&src_handle, SRC_DIR_NAME, 1, &mut state).map_err(|WalkError::Failure(failure)| failure)?;

    let required_relpath = format!("{SRC_DIR_NAME}/{}", manifest.entry_path);
    let exact_files: HashSet<&str> = state.records.iter().map(|record| record.0.as_str()).collect();
    if !exact_files.contains(required_relpath.as_str()) {
        let folded_required = fold_case(&required_relpath);
        if state
            .records
            .iter()
            .any(|record| fold_case(&record.0) == folded_required)
        {
            return Err(package_failure(
                &receipt_meta,
                FailureKind::Rejected("case_collision".to_string()),
            ));
        }
        if state.directory_paths.contains(&required_relpath) {
            return Err(package_failure(
                &receipt_meta,
                FailureKind::Rejected("entry_not_file".to_string()),
            ));
        }
        return Err(package_failure(
            &receipt_meta,
            FailureKind::Rejected("entry_missing".to_string()),
        ));
    }

    let digest = compute_digest(&state.records);
    let mut sorted_files: Vec<StagedFile> = state
        .records
        .iter()
        .map(|(path, data)| StagedFile {
            path: path.clone(),
            size: data.len() as u64,
        })
        .collect();
    sorted_files.sort_by(|left, right| left.path.cmp(&right.path));
    let snapshot = StagedSnapshot {
        format: STAGED_SNAPSHOT_FORMAT.to_string(),
        source_id: source_id_from_identity(dir_handle.identity),
        id: manifest.id.clone(),
        name: manifest.name.clone(),
        version_label: manifest.version_label.clone(),
        manifest_json: manifest.manifest_json.clone(),
        entry_path: manifest.entry_path.clone(),
        digest,
        file_count: state.file_count,
        total_bytes: state.total_bytes,
        files: sorted_files,
        limits: limits.clone(),
    };
    // Keep source file handles alive until after the digest and snapshot are formed.
    drop(state.protected_handles);
    let _ = &manifest_bytes;
    Ok(PackageCore {
        meta: manifest,
        records: state.records,
        snapshot,
    })
}

pub enum ItemAbort {
    Cancelled,
    BatchLimit(String),
    Fatal(CoreError),
}

fn build_session_item(
    meta: &ManifestMeta,
    package_name: &str,
    item_id: String,
    status: &str,
    reason: Option<String>,
    staged: Option<StagedSnapshot>,
    package_identity: Option<FileIdentity>,
) -> SessionItem {
    let title = meta
        .name
        .clone()
        .unwrap_or_else(|| package_name.to_string());
    let receipt = ReceiptItem {
        item_id,
        title,
        task_id: meta.id.clone(),
        version_label: meta.version_label.clone(),
        status: status.to_string(),
        reason,
    };
    SessionItem {
        receipt,
        status: status.to_string(),
        staged,
        package_name: package_name.to_string(),
        package_identity,
    }
}

fn prepare_package_item<'a>(
    store: &Store,
    scan_dir: &Path,
    dir_handle: &DirHandle,
    package_name: &str,
    item_id: String,
    limits: &'a Limits,
    budget: &mut ScanBudget<'a>,
) -> Result<SessionItem, ItemAbort> {
    let item_dir = store
        .create_item_dir(scan_dir, &item_id)
        .map_err(ItemAbort::Fatal)?;
    let result = scan_package_core(dir_handle, limits, budget);
    let package_identity = Some(dir_handle.identity);
    match result {
        Ok(core) => {
            let snapshot = core.snapshot.clone();
            if let Err(error) = write_staged_snapshot(&item_dir, &snapshot, &core.records) {
                store.remove_item_dir(scan_dir, &item_id);
                return Err(ItemAbort::Fatal(error));
            }
            let meta = ManifestMeta {
                id: Some(core.meta.id.clone()),
                name: Some(core.meta.name.clone()),
                version_label: core.meta.version_label.clone(),
                manifest_json: Some(core.meta.manifest_json.clone()),
                entry_kind: Some("script".to_string()),
                entry_path: Some(core.meta.entry_path.clone()),
            };
            Ok(build_session_item(
                &meta,
                package_name,
                item_id,
                "ready",
                None,
                Some(snapshot),
                package_identity,
            ))
        }
        Err(failure) => {
            store.remove_item_dir(scan_dir, &item_id);
            match failure.kind {
                FailureKind::Cancelled => Err(ItemAbort::Cancelled),
                FailureKind::BatchLimit(code) => Err(ItemAbort::BatchLimit(code)),
                FailureKind::Rejected(code) => Ok(build_session_item(
                    &failure.meta,
                    package_name,
                    item_id,
                    "rejected",
                    Some(code),
                    None,
                    None,
                )),
                FailureKind::Unsupported(detail) => Ok(build_session_item(
                    &failure.meta,
                    package_name,
                    item_id,
                    "unsupported",
                    Some(detail),
                    None,
                    None,
                )),
            }
        }
    }
}

fn make_receipt(scan_id: &str, status: &str, reason: Option<String>, items: Vec<SessionItem>) -> ScanReceipt {
    ScanReceipt {
        scan_id: scan_id.to_string(),
        status: status.to_string(),
        reason,
        items: items.into_iter().map(|item| item.receipt).collect(),
    }
}

fn cancelled_build(scan_id: &str) -> ScanBuild {
    ScanBuild {
        receipt: ScanReceipt {
            scan_id: scan_id.to_string(),
            status: "cancelled".to_string(),
            reason: Some("cancelled".to_string()),
            items: Vec::new(),
        },
        selected_identity: None,
        items: Vec::new(),
    }
}

fn rejected_build(scan_id: &str, reason: &str) -> ScanBuild {
    ScanBuild {
        receipt: ScanReceipt {
            scan_id: scan_id.to_string(),
            status: "rejected".to_string(),
            reason: Some(reason.to_string()),
            items: Vec::new(),
        },
        selected_identity: None,
        items: Vec::new(),
    }
}

fn package_title(selected_folder: &Path) -> String {
    selected_folder
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "package".to_string())
}

pub fn build_scan(
    store: &Store,
    scan_id: &str,
    mode: ScanMode,
    selected_folder: &Path,
    limits: &Limits,
    cancel: &dyn Fn() -> bool,
) -> Result<ScanBuild, CoreError> {
    crate::winfs::validate_host_absolute_dir_path(selected_folder)?;
    if cancel() {
        return Ok(cancelled_build(scan_id));
    }
    let root_handle = open_source_root(selected_folder, mode)?;
    match mode {
        ScanMode::Single => {
            let scan_dir = store.create_scan_dir(scan_id)?;
            let item_id = new_item_id();
            let title = package_title(selected_folder);
            let mut budget = ScanBudget::new(limits, false, cancel);
            let result = prepare_package_item(
                store,
                &scan_dir,
                &root_handle,
                &title,
                item_id,
                limits,
                &mut budget,
            );
            match result {
                Ok(item) => {
                    let ready = item.status == "ready";
                    if !ready {
                        store.remove_scan_dir(scan_id);
                    }
                    let status = item.status.clone();
                    let reason = item.receipt.reason.clone();
                    let items = vec![item];
                    let receipt = make_receipt(scan_id, &status, reason, items.clone());
                    Ok(ScanBuild {
                        receipt,
                        selected_identity: Some(root_handle.identity),
                        items,
                    })
                }
                Err(ItemAbort::Cancelled) => {
                    store.remove_scan_dir(scan_id);
                    Ok(cancelled_build(scan_id))
                }
                Err(ItemAbort::BatchLimit(code)) => {
                    store.remove_scan_dir(scan_id);
                    Ok(rejected_build(scan_id, &code))
                }
                Err(ItemAbort::Fatal(error)) => {
                    store.remove_scan_dir(scan_id);
                    Err(error)
                }
            }
        }
        ScanMode::Batch => build_batch_scan(store, scan_id, &root_handle, limits, cancel),
    }
}

fn open_source_root(path: &Path, mode: ScanMode) -> Result<DirHandle, CoreError> {
    match DirHandle::open_source(path) {
        Ok(handle) => Ok(handle),
        Err(error) => {
            let _ = mode;
            Err(error)
        }
    }
}

fn build_batch_scan<'a>(
    store: &Store,
    scan_id: &str,
    root_handle: &DirHandle,
    limits: &'a Limits,
    cancel: &'a dyn Fn() -> bool,
) -> Result<ScanBuild, CoreError> {
    let mut budget = ScanBudget::new(limits, true, cancel);
    let root_entries = match collect_package_entries(root_handle, &mut budget, true, "parent root") {
        Ok(entries) => entries,
        Err(StreamAbort::Cancelled) => return Ok(cancelled_build(scan_id)),
        Err(StreamAbort::Fs(error)) => return Err(CoreError::from(error)),
        Err(StreamAbort::LimitRootBatch) => {
            return Ok(rejected_build(scan_id, "limit_root_entries"));
        }
        Err(StreamAbort::LimitBatchEntries) => {
            return Ok(rejected_build(scan_id, "limit_batch_entries"));
        }
        Err(StreamAbort::LimitRootPackage) | Err(StreamAbort::LimitPackageEntries) => {
            return Ok(rejected_build(scan_id, "limit_root_entries"));
        }
    };
    if root_entries.iter().any(|entry| entry.name == MANIFEST_NAME) {
        return Err(CoreError::Configuration(
            "parent_directory contains opensilk.task.json; call scan(single) explicitly".to_string(),
        ));
    }

    enum Slot {
        Directory(DirEntryInfo),
        PreRejected { name: String, reason: String },
    }
    let mut slots: Vec<Slot> = Vec::new();
    for entry in root_entries {
        if entry.name == MANIFEST_NAME {
            continue;
        }
        if entry.is_reparse || entry.attributes & 0x400 != 0 {
            slots.push(Slot::PreRejected {
                name: entry.name,
                reason: "reparse_point".to_string(),
            });
        } else if entry.is_dir {
            slots.push(Slot::Directory(entry));
        }
    }
    if slots.len() > limits.max_batch_items {
        return Ok(rejected_build(scan_id, "limit_batch_items"));
    }
    if slots.is_empty() {
        return Ok(ScanBuild {
            receipt: ScanReceipt {
                scan_id: scan_id.to_string(),
                status: "ready".to_string(),
                reason: None,
                items: Vec::new(),
            },
            selected_identity: Some(root_handle.identity),
            items: Vec::new(),
        });
    }

    let scan_dir = store.create_scan_dir(scan_id)?;
    let mut items: Vec<SessionItem> = Vec::new();
    for slot in slots {
        if cancel() {
            store.remove_scan_dir(scan_id);
            return Ok(cancelled_build(scan_id));
        }
        match slot {
            Slot::PreRejected { name, reason } => {
                let meta = ManifestMeta::default();
                let item = build_session_item(
                    &meta,
                    &name,
                    new_item_id(),
                    "rejected",
                    Some(reason),
                    None,
                    None,
                );
                items.push(item);
            }
            Slot::Directory(entry) => {
                let item_id = new_item_id();
                let dir_handle = match root_handle.open_child_dir(&entry) {
                    Ok(handle) => handle,
                    Err(error) => {
                        let meta = ManifestMeta::default();
                        let item = build_session_item(
                            &meta,
                            &entry.name,
                            item_id,
                            "rejected",
                            Some(fs_code(error)),
                            None,
                            None,
                        );
                        items.push(item);
                        continue;
                    }
                };
                budget.package_entries = 0;
                match prepare_package_item(
                    store,
                    &scan_dir,
                    &dir_handle,
                    &entry.name,
                    item_id.clone(),
                    limits,
                    &mut budget,
                ) {
                    Ok(item) => items.push(item),
                    Err(ItemAbort::Cancelled) => {
                        store.remove_scan_dir(scan_id);
                        return Ok(cancelled_build(scan_id));
                    }
                    Err(ItemAbort::BatchLimit(code)) => {
                        store.remove_scan_dir(scan_id);
                        return Ok(rejected_build(scan_id, &code));
                    }
                    Err(ItemAbort::Fatal(error)) => {
                        store.remove_scan_dir(scan_id);
                        return Err(error);
                    }
                }
            }
        }
    }

    // Same-batch conflicts: all ready items for an id with >1 digest are blocked,
    // including the first. Staged candidates for blocked items are removed.
    let mut digests_by_id: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for item in &items {
        if item.status == "ready" {
            if let (Some(task_id), Some(staged)) = (&item.receipt.task_id, &item.staged) {
                digests_by_id
                    .entry(task_id.clone())
                    .or_default()
                    .insert(staged.digest.clone());
            }
        }
    }
    let conflict_ids: HashSet<String> = digests_by_id
        .into_iter()
        .filter(|(_, digests)| digests.len() > 1)
        .map(|(id, _)| id)
        .collect();
    if !conflict_ids.is_empty() {
        for item in &mut items {
            if item.status == "ready" {
                if let Some(task_id) = &item.receipt.task_id {
                    if conflict_ids.contains(task_id) {
                        let item_id = item.receipt.item_id.clone();
                        store.remove_item_dir(&scan_dir, &item_id);
                        item.status = "rejected".to_string();
                        item.receipt.status = "rejected".to_string();
                        item.receipt.reason = Some("batch_id_content_conflict".to_string());
                        item.staged = None;
                        item.package_identity = None;
                    }
                }
            }
        }
    }

    let has_ready = items.iter().any(|item| item.status == "ready");
    if !has_ready {
        store.remove_scan_dir(scan_id);
    }
    let receipt = make_receipt(scan_id, "ready", None, items.clone());
    Ok(ScanBuild {
        receipt,
        selected_identity: Some(root_handle.identity),
        items,
    })
}

/// Read-only source drift check using fresh handle-verified opens and the
/// limits stored in the reviewed snapshot. It never writes staging or DB.
pub fn verify_source_against_snapshot(
    selected_folder: &Path,
    selected_identity: FileIdentity,
    mode: ScanMode,
    package_name: &str,
    package_identity: Option<FileIdentity>,
    expected: &StagedSnapshot,
) -> DriftResult {
    let root = match DirHandle::open_source(selected_folder) {
        Ok(root) => root,
        Err(error) => {
            return DriftResult {
                unchanged: false,
                reason: Some(error.code().to_string()),
            }
        }
    };
    if root.identity != selected_identity {
        return DriftResult {
            unchanged: false,
            reason: Some("source_identity_mismatch".to_string()),
        };
    }
    let package_dir = match mode {
        ScanMode::Single => root,
        ScanMode::Batch => {
            let Some(identity) = package_identity else {
                return DriftResult {
                    unchanged: false,
                    reason: Some("source_identity_mismatch".to_string()),
                };
            };
            match root.open_child_dir_named(package_name, identity.file_id) {
                Ok(handle) => handle,
                Err(error) => {
                    return DriftResult {
                        unchanged: false,
                        reason: Some(fs_code(error)),
                    }
                }
            }
        }
    };
    let no_cancel = || false;
    let mut budget = ScanBudget::new(&expected.limits, false, &no_cancel);
    match scan_package_core(&package_dir, &expected.limits, &mut budget) {
        Ok(core) => {
            let reason = if core.snapshot.source_id != expected.source_id {
                Some("source_identity_mismatch".to_string())
            } else if core.snapshot.digest != expected.digest {
                Some("digest_mismatch".to_string())
            } else if core.meta.id != expected.id {
                Some("id_mismatch".to_string())
            } else if core.meta.entry_path != expected.entry_path {
                Some("entry_path_mismatch".to_string())
            } else {
                None
            };
            DriftResult {
                unchanged: reason.is_none(),
                reason,
            }
        }
        Err(failure) => {
            let reason = match failure.kind {
                FailureKind::Rejected(code) => code,
                FailureKind::Unsupported(detail) => detail,
                FailureKind::Cancelled => "cancelled".to_string(),
                FailureKind::BatchLimit(code) => code,
            };
            DriftResult {
                unchanged: false,
                reason: Some(reason),
            }
        }
    }
}

/// Re-scan the app-owned staged payload and prove it still matches the reviewed
/// digest/id/entry path before publishing. Never reads the mutable source.
pub fn verify_staged_payload(
    store: &Store,
    scan_id: &str,
    item: &SessionItem,
) -> Result<(), String> {
    let Some(expected) = &item.staged else {
        return Err("staging_missing".to_string());
    };
    let scan_dir = store
        .scan_dir(scan_id)
        .map_err(|_| "staging_path_invalid".to_string())?;
    let payload = scan_dir
        .join("items")
        .join(&item.receipt.item_id)
        .join(PAYLOAD_DIR);
    let handle = DirHandle::open_app(&payload).map_err(|error| error.code().to_string())?;
    let no_cancel = || false;
    let mut budget = ScanBudget::new(&expected.limits, false, &no_cancel);
    match scan_package_core(&handle, &expected.limits, &mut budget) {
        Ok(core) => {
            if core.snapshot.digest != expected.digest {
                Err("staged_digest_mismatch".to_string())
            } else if core.meta.id != expected.id {
                Err("staged_id_mismatch".to_string())
            } else if core.meta.entry_path != expected.entry_path {
                Err("staged_entry_path_mismatch".to_string())
            } else {
                Ok(())
            }
        }
        Err(failure) => {
            let reason = match failure.kind {
                FailureKind::Rejected(code) => code,
                FailureKind::Unsupported(detail) => detail,
                FailureKind::Cancelled => "cancelled".to_string(),
                FailureKind::BatchLimit(code) => code,
            };
            Err(format!("staged_payload_invalid:{reason}"))
        }
    }
}

/// Re-scan an app-owned directory and prove it still matches the reviewed
/// snapshot's digest, id, and entry path. Used for staged payload preflight and
/// registry list reference checks; never consults the mutable source.
pub(crate) fn verify_payload_against_snapshot(
    dir_handle: &DirHandle,
    expected: &StagedSnapshot,
) -> bool {
    let no_cancel = || false;
    let mut budget = ScanBudget::new(&expected.limits, false, &no_cancel);
    match scan_package_core(dir_handle, &expected.limits, &mut budget) {
        Ok(core) => {
            core.snapshot.digest == expected.digest
                && core.meta.id == expected.id
                && core.meta.entry_path == expected.entry_path
        }
        Err(_) => false,
    }
}

/// Same-pass scan output for the read-only revision review. The caller recomputes
/// the per-file digest map from these records and drops them before scanning the
/// next candidate; no raw paths leave the native core.
pub(crate) struct ReviewScanOutput {
    pub snapshot: StagedSnapshot,
    pub manifest: ValidManifest,
    pub records: Vec<(String, Vec<u8>)>,
}

/// Re-scan an app-owned version payload with the existing scanner rules. Returns
/// `None` on any rejection instead of surfacing a path-bearing failure detail.
pub(crate) fn scan_package_for_review(
    dir_handle: &DirHandle,
    limits: &Limits,
) -> Option<ReviewScanOutput> {
    let no_cancel = || false;
    let mut budget = ScanBudget::new(limits, false, &no_cancel);
    match scan_package_core(dir_handle, limits, &mut budget) {
        Ok(core) => Some(ReviewScanOutput {
            snapshot: core.snapshot,
            manifest: core.meta,
            records: core.records,
        }),
        Err(_) => None,
    }
}

pub fn staged_item_dir(store: &Store, scan_id: &str, item_id: &str) -> Result<PathBuf, CoreError> {
    Ok(store
        .scan_dir(scan_id)?
        .join("items")
        .join(item_id))
}


#[cfg(test)]
mod bounded_stream_tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    fn entry(name: &str) -> DirEntryInfo {
        DirEntryInfo {
            name: name.to_string(),
            file_id: [0u8; 16],
            size: 0,
            attributes: 0x10,
            is_dir: true,
            is_reparse: false,
            last_write: 0,
            change_time: 0,
        }
    }

    struct FakeStream {
        pulled: Rc<RefCell<usize>>,
        total: usize,
    }

    impl FakeStream {
        fn next(&mut self) -> Result<Option<DirEntryInfo>, FsError> {
            let mut pulled = self.pulled.borrow_mut();
            if *pulled >= self.total {
                return Ok(None);
            }
            let index = *pulled;
            *pulled += 1;
            Ok(Some(entry(&format!("item-{index:05}"))))
        }
    }

    #[test]
    fn root_budget_stops_before_pulling_more_entries() {
        let limits = Limits {
            max_root_entries: 2,
            ..Limits::default()
        };
        let pulled = Rc::new(RefCell::new(0usize));
        let mut stream = FakeStream {
            pulled: pulled.clone(),
            total: 1_000_000,
        };
        let mut package_entries = 0usize;
        let mut batch_entries = 0usize;
        let result = collect_bounded_stream(
            || stream.next(),
            &limits,
            Some(&mut package_entries),
            Some(&mut batch_entries),
            false,
            &|| false,
        );
        assert!(matches!(result, Err(StreamAbort::LimitRootPackage)));
        assert_eq!(*pulled.borrow(), 3, "must stop immediately when the budget is exceeded");
        assert_eq!(package_entries, 3);
        assert_eq!(batch_entries, 3);
    }

    #[test]
    fn package_and_batch_entry_budgets_stop_early_independently() {
        let package_limits = Limits {
            max_package_entries: 2,
            ..Limits::default()
        };
        let pulled = Rc::new(RefCell::new(0usize));
        let mut stream = FakeStream {
            pulled: pulled.clone(),
            total: 1_000_000,
        };
        let mut package_entries = 0usize;
        let result = collect_bounded_stream(
            || stream.next(),
            &package_limits,
            Some(&mut package_entries),
            None,
            false,
            &|| false,
        );
        assert!(matches!(result, Err(StreamAbort::LimitPackageEntries)));
        assert_eq!(*pulled.borrow(), 3);

        let batch_limits = Limits {
            max_batch_entries: 2,
            ..Limits::default()
        };
        let pulled = Rc::new(RefCell::new(0usize));
        let mut stream = FakeStream {
            pulled: pulled.clone(),
            total: 1_000_000,
        };
        let mut batch_entries = 0usize;
        let result = collect_bounded_stream(
            || stream.next(),
            &batch_limits,
            None,
            Some(&mut batch_entries),
            true,
            &|| false,
        );
        assert!(matches!(result, Err(StreamAbort::LimitBatchEntries)));
        assert_eq!(*pulled.borrow(), 3);
    }

    #[test]
    fn cancellation_fires_during_enumeration_and_stops_pulling() {
        let limits = Limits::default();
        let pulled = Rc::new(RefCell::new(0usize));
        let mut stream = FakeStream {
            pulled: pulled.clone(),
            total: 1_000_000,
        };
        let cancel_counter = pulled.clone();
        let cancel = move || *cancel_counter.borrow() >= 2;
        let result = collect_bounded_stream(|| stream.next(), &limits, None, None, false, &cancel);
        assert!(matches!(result, Err(StreamAbort::Cancelled)));
        assert_eq!(*pulled.borrow(), 2, "cancel must stop before requesting the next entry");
    }

    #[test]
    fn complete_enumeration_is_sorted_only_after_eof() {
        let limits = Limits::default();
        let names = ["c", "a", "b"];
        let mut index = 0usize;
        let result = collect_bounded_stream(
            || {
                if index >= names.len() {
                    Ok(None)
                } else {
                    let value = entry(names[index]);
                    index += 1;
                    Ok(Some(value))
                }
            },
            &limits,
            None,
            None,
            false,
            &|| false,
        )
        .unwrap();
        let collected: Vec<String> = result.into_iter().map(|entry| entry.name).collect();
        assert_eq!(collected, vec!["a", "b", "c"]);
    }

    #[test]
    fn iterator_error_stops_without_further_pulls() {
        let limits = Limits::default();
        let calls = Rc::new(RefCell::new(0usize));
        let calls_clone = calls.clone();
        let result = collect_bounded_stream(
            move || {
                *calls_clone.borrow_mut() += 1;
                Err(FsError::Busy)
            },
            &limits,
            None,
            None,
            false,
            &|| false,
        );
        assert!(matches!(result, Err(StreamAbort::Fs(FsError::Busy))));
        assert_eq!(*calls.borrow(), 1);
    }
}