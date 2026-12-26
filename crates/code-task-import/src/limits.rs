use crate::error::CoreError;
use serde::{Deserialize, Serialize};

pub const DEFAULT_MAX_PACKAGE_FILES: usize = 1000;
pub const CAP_MAX_PACKAGE_FILES: usize = 1000;
pub const DEFAULT_MAX_PACKAGE_BYTES: u64 = 50 * 1024 * 1024;
pub const CAP_MAX_PACKAGE_BYTES: u64 = 50 * 1024 * 1024;
pub const DEFAULT_MAX_BATCH_ITEMS: usize = 100;
pub const CAP_MAX_BATCH_ITEMS: usize = 100;
pub const DEFAULT_MAX_BATCH_BYTES: u64 = 500 * 1024 * 1024;
pub const CAP_MAX_BATCH_BYTES: u64 = 500 * 1024 * 1024;
pub const DEFAULT_MAX_ROOT_ENTRIES: usize = 4096;
pub const CAP_MAX_ROOT_ENTRIES: usize = 4096;
pub const DEFAULT_MAX_PACKAGE_ENTRIES: usize = 4096;
pub const CAP_MAX_PACKAGE_ENTRIES: usize = 4096;
pub const DEFAULT_MAX_BATCH_ENTRIES: usize = 131072;
pub const CAP_MAX_BATCH_ENTRIES: usize = 131072;
pub const DEFAULT_MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
pub const CAP_MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
pub const DEFAULT_MAX_MANIFEST_BYTES: u64 = 50 * 1024 * 1024;
pub const CAP_MAX_MANIFEST_BYTES: u64 = 50 * 1024 * 1024;
pub const DEFAULT_MAX_DEPTH: usize = 1024;
pub const CAP_MAX_DEPTH: usize = 1024;
pub const DEFAULT_MAX_RELPATH_BYTES: usize = 4096;
pub const CAP_MAX_RELPATH_BYTES: usize = 4096;

/// Protocol limits mirroring the read-only P1 R3 reference semantics.
/// Lower positive values are allowed for tests; values above the protocol
/// caps or non-positive values are rejected.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limits {
    pub max_package_files: usize,
    pub max_package_bytes: u64,
    pub max_batch_items: usize,
    pub max_batch_bytes: u64,
    pub max_root_entries: usize,
    pub max_package_entries: usize,
    pub max_batch_entries: usize,
    pub max_file_bytes: u64,
    pub max_manifest_bytes: u64,
    pub max_depth: usize,
    pub max_relpath_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_package_files: DEFAULT_MAX_PACKAGE_FILES,
            max_package_bytes: DEFAULT_MAX_PACKAGE_BYTES,
            max_batch_items: DEFAULT_MAX_BATCH_ITEMS,
            max_batch_bytes: DEFAULT_MAX_BATCH_BYTES,
            max_root_entries: DEFAULT_MAX_ROOT_ENTRIES,
            max_package_entries: DEFAULT_MAX_PACKAGE_ENTRIES,
            max_batch_entries: DEFAULT_MAX_BATCH_ENTRIES,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            max_manifest_bytes: DEFAULT_MAX_MANIFEST_BYTES,
            max_depth: DEFAULT_MAX_DEPTH,
            max_relpath_bytes: DEFAULT_MAX_RELPATH_BYTES,
        }
    }
}

impl Limits {
    pub fn validate(&self) -> Result<(), CoreError> {
        let checks: [(&str, u128, u128); 11] = [
            ("max_package_files", self.max_package_files as u128, CAP_MAX_PACKAGE_FILES as u128),
            ("max_package_bytes", self.max_package_bytes as u128, CAP_MAX_PACKAGE_BYTES as u128),
            ("max_batch_items", self.max_batch_items as u128, CAP_MAX_BATCH_ITEMS as u128),
            ("max_batch_bytes", self.max_batch_bytes as u128, CAP_MAX_BATCH_BYTES as u128),
            ("max_root_entries", self.max_root_entries as u128, CAP_MAX_ROOT_ENTRIES as u128),
            ("max_package_entries", self.max_package_entries as u128, CAP_MAX_PACKAGE_ENTRIES as u128),
            ("max_batch_entries", self.max_batch_entries as u128, CAP_MAX_BATCH_ENTRIES as u128),
            ("max_file_bytes", self.max_file_bytes as u128, CAP_MAX_FILE_BYTES as u128),
            ("max_manifest_bytes", self.max_manifest_bytes as u128, CAP_MAX_MANIFEST_BYTES as u128),
            ("max_depth", self.max_depth as u128, CAP_MAX_DEPTH as u128),
            ("max_relpath_bytes", self.max_relpath_bytes as u128, CAP_MAX_RELPATH_BYTES as u128),
        ];
        for (label, value, cap) in checks {
            if value == 0 {
                return Err(CoreError::Configuration(format!("{label} must be positive")));
            }
            if value > cap {
                return Err(CoreError::Configuration(format!(
                    "{label} must not exceed protocol cap {cap}"
                )));
            }
        }
        Ok(())
    }
}