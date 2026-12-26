//! Stable opaque identities derived from verified filesystem handles.
//!
//! These values are identifiers only. They never grant approval or capability;
//! `NativeApproval` remains the single-use random capability checked by `apply`.

use crate::winfs::FileIdentity;
use sha2::{Digest, Sha256};

const SOURCE_ID_DOMAIN: &[u8] = b"opensilk-native-source-id-v1\x00";
const CODE_TASK_ID_DOMAIN: &[u8] = b"opensilk-native-code-task-id-v1\x00";

/// Per-package-root source identity derived from the verified handle's volume
/// serial and stable 128-bit file id. No path string is an input or output.
pub fn source_id_from_identity(identity: FileIdentity) -> String {
    let mut hasher = Sha256::new();
    hasher.update(SOURCE_ID_DOMAIN);
    hasher.update(identity.volume.to_le_bytes());
    hasher.update(identity.file_id);
    format!("src-{}", hex_lower(&hasher.finalize()))
}

/// Deterministic UI-only task identifier for `(source, uploader task id)`.
/// Distinct source roots with the same uploader id produce distinct values.
pub fn code_task_id(source_id: &str, task_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(CODE_TASK_ID_DOMAIN);
    hasher.update((source_id.len() as u64).to_be_bytes());
    hasher.update(source_id.as_bytes());
    hasher.update((task_id.len() as u64).to_be_bytes());
    hasher.update(task_id.as_bytes());
    format!("ct-{}", hex_lower(&hasher.finalize()))
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}