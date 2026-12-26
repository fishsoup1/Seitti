use crate::error::CoreError;
use crate::scanner::{StagedSnapshot, STAGED_SNAPSHOT_FORMAT};
use crate::winfs::{
    move_no_replace, open_exclusive_lock, open_file_path_exact, path_from_wide, DirEntryInfo,
    DirHandle, FileHandle, OwnedHandle,
};
use rand::rngs::OsRng;
use rand::RngCore;
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

pub const STAGING_DIR: &str = "staging";
pub const VERSIONS_DIR: &str = "versions";
pub const DATABASE_FILE: &str = "import_registry.sqlite3";
pub const LOCK_FILE: &str = ".opensilk-native.lock";
pub const SNAPSHOT_FILE: &str = "snapshot.json";
pub const PAYLOAD_DIR: &str = "payload";
pub const MARKER_FILE: &str = "opensilk-version.marker";
pub const MARKER_MAGIC: &str = "opensilk-native-version-v1";

pub fn random_hex(byte_count: usize) -> String {
    let mut bytes = vec![0u8; byte_count];
    OsRng.fill_bytes(&mut bytes);
    let mut out = String::with_capacity(byte_count * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

pub fn new_scan_id() -> String {
    format!("s-{}", random_hex(16))
}

pub fn new_item_id() -> String {
    format!("i-{}", random_hex(16))
}

pub fn new_version_name() -> String {
    format!("v-{}", random_hex(16))
}

pub fn valid_hex32(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

pub fn is_valid_scan_id(scan_id: &str) -> bool {
    scan_id.starts_with("s-") && valid_hex32(&scan_id[2..])
}

pub fn is_valid_version_name(name: &str) -> bool {
    name.starts_with("v-") && valid_hex32(&name[2..])
}

pub fn is_valid_item_id(item_id: &str) -> bool {
    item_id.starts_with("i-") && valid_hex32(&item_id[2..])
}

#[derive(Debug, Clone, Default)]
pub struct CleanupReport {
    pub staging_removed: usize,
    pub orphan_versions_removed: usize,
    pub skipped: usize,
}

pub struct Store {
    pub root: PathBuf,
    pub _root_handle: DirHandle,
    pub staging_handle: DirHandle,
    pub versions_handle: DirHandle,
    pub _lock_handle: OwnedHandle,
}

impl Store {
    pub fn open(root: &Path) -> Result<Self, CoreError> {
        crate::winfs::validate_host_absolute_dir_path(root)?;
        if !root.exists() {
            return Err(CoreError::Configuration(
                "host-provided store root must already exist".to_string(),
            ));
        }
        let root_handle = DirHandle::open_app(root)?;
        let lock_path = root.join(LOCK_FILE);
        let lock_handle = open_exclusive_lock(&lock_path)?;

        let staging_path = root.join(STAGING_DIR);
        let versions_path = root.join(VERSIONS_DIR);
        for directory in [&staging_path, &versions_path] {
            match fs::create_dir(directory) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => {
                    return Err(CoreError::Storage(format!(
                        "could not create app-owned store subdirectory: {}",
                        error.kind()
                    )))
                }
            }
        }
        let staging_handle = DirHandle::open_app(&staging_path)?;
        let versions_handle = DirHandle::open_app(&versions_path)?;
        Ok(Self {
            root: root.to_path_buf(),
            _root_handle: root_handle,
            staging_handle,
            versions_handle,
            _lock_handle: lock_handle,
        })
    }

    pub fn database_path(&self) -> PathBuf {
        self.root.join(DATABASE_FILE)
    }

    pub fn staging_root(&self) -> PathBuf {
        self.root.join(STAGING_DIR)
    }

    pub fn versions_root(&self) -> PathBuf {
        self.root.join(VERSIONS_DIR)
    }

    pub fn scan_dir(&self, scan_id: &str) -> Result<PathBuf, CoreError> {
        if !is_valid_scan_id(scan_id) {
            return Err(CoreError::Configuration("invalid scan id".to_string()));
        }
        Ok(self.staging_root().join(scan_id))
    }

    pub fn create_scan_dir(&self, scan_id: &str) -> Result<PathBuf, CoreError> {
        let path = self.scan_dir(scan_id)?;
        match fs::create_dir(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(CoreError::Storage("scan staging directory already exists".to_string()))
            }
            Err(error) => {
                return Err(CoreError::Storage(format!(
                    "could not create private scan staging: {}",
                    error.kind()
                )))
            }
        }
        let _ = DirHandle::open_app(&path)?;
        let items = path.join("items");
        fs::create_dir(&items).map_err(|_| CoreError::Storage("could not create staging items directory".to_string()))?;
        Ok(path)
    }

    pub fn create_item_dir(&self, scan_dir: &Path, item_id: &str) -> Result<PathBuf, CoreError> {
        if !is_valid_item_id(item_id) {
            return Err(CoreError::Configuration("invalid item id".to_string()));
        }
        let item_dir = scan_dir.join("items").join(item_id);
        fs::create_dir(&item_dir)
            .map_err(|_| CoreError::Storage("could not create private item staging".to_string()))?;
        let _ = DirHandle::open_app(&item_dir)?;
        Ok(item_dir)
    }

    pub fn remove_scan_dir(&self, scan_id: &str) {
        if let Ok(path) = self.scan_dir(scan_id) {
            let _ = remove_tree(&path);
        }
    }

    pub fn remove_item_dir(&self, scan_dir: &Path, item_id: &str) {
        if is_valid_item_id(item_id) {
            let _ = remove_tree(&scan_dir.join("items").join(item_id));
        }
    }

    pub fn publish_item(&self, staged_item_dir: &Path, digest: &str) -> Result<String, CoreError> {
        let marker_path = staged_item_dir.join(MARKER_FILE);
        let (marker_handle, marker_stat) = open_file_path_exact(&marker_path)?;
        let marker_bytes = FileHandle {
            handle: marker_handle,
            stat: marker_stat,
        }
        .read_all_bounded(4096)
        .map_err(|error| CoreError::Storage(error.message()))?;
        let expected_marker = format!("{MARKER_MAGIC}\n{digest}\n");
        if marker_bytes != expected_marker.as_bytes() {
            return Err(CoreError::Storage("staged candidate marker mismatch".to_string()));
        }
        drop(marker_bytes);
        let versions = self.versions_root();
        for _ in 0..8 {
            let name = new_version_name();
            let destination = versions.join(&name);
            match move_no_replace(staged_item_dir, &destination) {
                Ok(()) => return Ok(name),
                Err(error) if error.to_string().contains("already exists") => continue,
                Err(error) => return Err(error),
            }
        }
        Err(CoreError::Storage("could not allocate unique candidate version directory".to_string()))
    }

    pub fn remove_version_dir(&self, version_name: &str) {
        if is_valid_version_name(version_name) {
            let _ = remove_tree(&self.versions_root().join(version_name));
        }
    }

    pub fn verify_version_reference(
        &self,
        version_name: &str,
        expected_digest: &str,
        expected_task_id: &str,
        expected_source_id: &str,
    ) -> bool {
        if !is_valid_version_name(version_name) {
            return false;
        }
        let directory = self.versions_root().join(version_name);
        let Ok(dir_handle) = DirHandle::open_app(&directory) else {
            return false;
        };
        let Ok(marker) = read_small_file(&directory.join(MARKER_FILE), 4096) else {
            return false;
        };
        if marker != format!("{MARKER_MAGIC}\n{expected_digest}\n").as_bytes() {
            return false;
        }
        let Ok(snapshot_bytes) = read_small_file(&directory.join(SNAPSHOT_FILE), 8 * 1024 * 1024) else {
            return false;
        };
        let Ok(snapshot) = serde_json::from_slice::<StagedSnapshot>(&snapshot_bytes) else {
            return false;
        };
        if snapshot.format != STAGED_SNAPSHOT_FORMAT
            || snapshot.digest != expected_digest
            || snapshot.id != expected_task_id
            || snapshot.source_id != expected_source_id
        {
            return false;
        }
        let payload = directory.join(PAYLOAD_DIR);
        let Ok(payload_handle) = DirHandle::open_app(&payload) else {
            return false;
        };
        if !crate::scanner::verify_payload_against_snapshot(&payload_handle, &snapshot) {
            return false;
        }
        drop(payload_handle);
        drop(dir_handle);
        true
    }

    pub fn sweep_orphans(
        &self,
        referenced_versions: &HashSet<String>,
        protected_scans: &HashSet<String>,
    ) -> Result<CleanupReport, CoreError> {
        let mut report = CleanupReport::default();
        let staging_path = self.staging_root();
        if let Ok(children) = list_children_bounded(&self.staging_handle, 4096) {
            for child in children {
                if !child.is_dir || child.is_reparse {
                    report.skipped += 1;
                    continue;
                }
                if child.name.starts_with("s-")
                    && valid_hex32(&child.name[2..])
                    && !protected_scans.contains(&child.name)
                {
                    match remove_tree(&staging_path.join(&child.name)) {
                        Ok(()) => report.staging_removed += 1,
                        Err(_) => report.skipped += 1,
                    }
                } else {
                    report.skipped += 1;
                }
            }
        } else {
            report.skipped += 1;
        }

        let versions_path = self.versions_root();
        if let Ok(children) = list_children_bounded(&self.versions_handle, 4096) {
            for child in children {
                if !child.is_dir || child.is_reparse {
                    report.skipped += 1;
                    continue;
                }
                if !is_valid_version_name(&child.name) || referenced_versions.contains(&child.name) {
                    if !is_valid_version_name(&child.name) {
                        report.skipped += 1;
                    }
                    continue;
                }
                let directory = versions_path.join(&child.name);
                let owned_marker = read_small_file(&directory.join(MARKER_FILE), 4096)
                    .map(|bytes| bytes.starts_with(MARKER_MAGIC.as_bytes()))
                    .unwrap_or(false);
                if !owned_marker {
                    report.skipped += 1;
                    continue;
                }
                match remove_tree(&directory) {
                    Ok(()) => report.orphan_versions_removed += 1,
                    Err(_) => report.skipped += 1,
                }
            }
        } else {
            report.skipped += 1;
        }
        Ok(report)
    }
}

pub(crate) fn read_small_file(path: &Path, cap: u64) -> Result<Vec<u8>, CoreError> {
    let (handle, stat) = open_file_path_exact(path)?;
    FileHandle { handle, stat }
        .read_all_bounded(cap)
        .map_err(|error| CoreError::Storage(error.message()))
}

fn list_children_bounded(dir: &DirHandle, max_entries: usize) -> Result<Vec<DirEntryInfo>, CoreError> {
    let mut stream = dir.stream();
    let mut entries = Vec::new();
    loop {
        let entry = stream
            .next_entry()
            .map_err(|error| CoreError::Storage(error.message()))?;
        let Some(entry) = entry else { break };
        if entries.len() >= max_entries {
            return Err(CoreError::Storage("app-owned directory entry budget exceeded".to_string()));
        }
        entries.push(entry);
    }
    entries.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(entries)
}

pub fn remove_tree(path: &Path) -> Result<(), CoreError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(CoreError::Storage("cannot inspect app-owned cleanup path".to_string())),
    };
    if metadata.file_type().is_symlink() {
        return Err(CoreError::Storage("refusing to follow link during app-owned cleanup".to_string()));
    }
    if metadata.is_dir() {
        let dir_handle = DirHandle::open_app(path)?;
        let parent_path = path_from_wide(&dir_handle.final_path);
        let children = list_children_bounded(&dir_handle, 131072)?;
        for child in children {
            if child.is_reparse {
                return Err(CoreError::Storage("refusing to follow reparse entry during cleanup".to_string()));
            }
            let child_path = parent_path.join(&child.name);
            if child.is_dir {
                // Verify the child directory handle before recursing, then close
                // it so the recursive call can remove that directory on Windows.
                {
                    let _child_handle = dir_handle.open_child_dir(&child)?;
                }
                remove_tree(&child_path)?;
            } else {
                let file_handle = dir_handle.open_child_file(&child)?;
                drop(file_handle);
                fs::remove_file(&child_path)
                    .map_err(|_| CoreError::Storage("could not remove app-owned staged file".to_string()))?;
            }
        }
        drop(dir_handle);
        fs::remove_dir(path)
            .map_err(|_| CoreError::Storage("could not remove app-owned directory".to_string()))
    } else {
        if metadata.len() > 0 {
            // Verify a regular single-link file before deleting an app-owned flat path.
            let (handle, stat) = open_file_path_exact(path)?;
            drop(handle);
            if stat.is_dir || stat.nlinks != 1 {
                return Err(CoreError::Storage("refusing to remove unexpected app-owned file".to_string()));
            }
        }
        fs::remove_file(path)
            .map_err(|_| CoreError::Storage("could not remove app-owned file".to_string()))
    }
}

pub fn write_staged_snapshot(
    item_dir: &Path,
    snapshot: &StagedSnapshot,
    records: &[(String, Vec<u8>)],
) -> Result<(), CoreError> {
    let payload = item_dir.join(PAYLOAD_DIR);
    fs::create_dir(&payload)
        .map_err(|_| CoreError::Storage("could not create private payload directory".to_string()))?;
    let _ = DirHandle::open_app(&payload)?;
    for (relative, data) in records {
        let mut current = payload.clone();
        let parts: Vec<&str> = relative.split('/').collect();
        for part in &parts[..parts.len().saturating_sub(1)] {
            current.push(part);
            match fs::create_dir(&current) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(CoreError::Storage("could not create staged payload directory".to_string())),
            }
        }
        current.push(parts.last().copied().unwrap_or(""));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&current)
            .map_err(|_| CoreError::Storage("could not create staged payload file exclusively".to_string()))?;
        file.write_all(data)
            .map_err(|_| CoreError::Storage("staged payload write failed".to_string()))?;
        file.sync_all()
            .map_err(|_| CoreError::Storage("staged payload sync failed".to_string()))?;
    }
    let snapshot_bytes = serde_json::to_vec(snapshot)
        .map_err(|_| CoreError::Storage("staged snapshot serialization failed".to_string()))?;
    write_new_synced(&item_dir.join(SNAPSHOT_FILE), &snapshot_bytes)?;
    let marker = format!("{MARKER_MAGIC}\n{}\n", snapshot.digest);
    write_new_synced(&item_dir.join(MARKER_FILE), marker.as_bytes())?;
    Ok(())
}

fn write_new_synced(path: &Path, data: &[u8]) -> Result<(), CoreError> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| CoreError::Storage("staged metadata file already exists".to_string()))?;
    file.write_all(data)
        .map_err(|_| CoreError::Storage("staged metadata write failed".to_string()))?;
    file.sync_all()
        .map_err(|_| CoreError::Storage("staged metadata sync failed".to_string()))?;
    Ok(())
}

