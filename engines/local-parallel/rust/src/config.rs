use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::error::{err, PhaseError, PhaseResult};

pub const PHASE4_CONTRACT_VERSION: &str = "opensilk.phase4.contract/v1";
pub const DEMO_CONFIG_SCHEMA: u32 = 1;
pub const DEMO_CONFIG_FILE: &str = "phase4-demo-config.json";
pub const DEMO_LEDGER_FILE: &str = "phase4-demo-ledger.sqlite";
pub const MAX_BROWSER_CONCURRENCY: u32 = 3;
pub const MAX_HTTP_CONCURRENCY: u32 = 8;
pub const MAX_DEMO_URLS: usize = 101;

static ATOMIC_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DemoConfig {
    pub enabled: bool,
    pub browser_concurrency: u32,
    pub http_concurrency: u32,
}

impl Default for DemoConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            browser_concurrency: MAX_BROWSER_CONCURRENCY,
            http_concurrency: MAX_HTTP_CONCURRENCY,
        }
    }
}

impl DemoConfig {
    pub fn validate(&self) -> PhaseResult<()> {
        if !(1..=MAX_BROWSER_CONCURRENCY).contains(&self.browser_concurrency) {
            return err(
                "invalid_config",
                format!("browser_concurrency must be between 1 and {MAX_BROWSER_CONCURRENCY}"),
            );
        }
        if !(1..=MAX_HTTP_CONCURRENCY).contains(&self.http_concurrency) {
            return err(
                "invalid_config",
                format!("http_concurrency must be between 1 and {MAX_HTTP_CONCURRENCY}"),
            );
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ConfigEnvelope {
    pub schema: u32,
    pub revision: u64,
    pub current: DemoConfig,
    pub previous: Option<DemoConfig>,
}

impl Default for ConfigEnvelope {
    fn default() -> Self {
        Self {
            schema: DEMO_CONFIG_SCHEMA,
            revision: 0,
            current: DemoConfig::default(),
            previous: None,
        }
    }
}

impl ConfigEnvelope {
    fn validate(&self) -> PhaseResult<()> {
        if self.schema != DEMO_CONFIG_SCHEMA {
            return err(
                "invalid_config",
                format!("unsupported demo config schema {}", self.schema),
            );
        }
        self.current.validate()?;
        if let Some(previous) = &self.previous {
            previous.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct ConfigStore {
    root: PathBuf,
}

impl ConfigStore {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn config_path(&self) -> PathBuf {
        self.root.join(DEMO_CONFIG_FILE)
    }

    pub fn ledger_path(&self) -> PathBuf {
        self.root.join(DEMO_LEDGER_FILE)
    }

    pub fn load(&self) -> PhaseResult<ConfigEnvelope> {
        let path = self.config_path();
        if !path.exists() {
            return Ok(ConfigEnvelope::default());
        }
        let bytes = fs::read(&path).map_err(|exc| {
            PhaseError::new(
                "invalid_config",
                format!("cannot read demo config {}: {exc}", path.display()),
            )
        })?;
        let envelope: ConfigEnvelope = serde_json::from_slice(&bytes).map_err(|exc| {
            PhaseError::new(
                "invalid_config",
                format!("demo config is corrupt and was not applied: {exc}"),
            )
        })?;
        envelope.validate()?;
        Ok(envelope)
    }

    pub fn save_next(&self, next: DemoConfig) -> PhaseResult<ConfigEnvelope> {
        next.validate()?;
        let existing = self.load()?;
        let envelope = ConfigEnvelope {
            schema: DEMO_CONFIG_SCHEMA,
            revision: existing.revision + 1,
            previous: Some(existing.current),
            current: next,
        };
        self.write_envelope(&envelope)?;
        Ok(envelope)
    }

    pub fn rollback(&self) -> PhaseResult<ConfigEnvelope> {
        let existing = self.load()?;
        let Some(previous) = existing.previous.clone() else {
            return err("no_previous_config", "no previous demo config to roll back to");
        };
        let envelope = ConfigEnvelope {
            schema: DEMO_CONFIG_SCHEMA,
            revision: existing.revision + 1,
            previous: Some(existing.current),
            current: previous,
        };
        envelope.validate()?;
        self.write_envelope(&envelope)?;
        Ok(envelope)
    }

    pub fn reset_default(&self) -> PhaseResult<ConfigEnvelope> {
        let (previous, revision) = match self.load() {
            Ok(existing) => (Some(existing.current), existing.revision + 1),
            Err(_) => (None, 1),
        };
        let envelope = ConfigEnvelope {
            schema: DEMO_CONFIG_SCHEMA,
            revision,
            previous,
            current: DemoConfig::default(),
        };
        self.write_envelope(&envelope)?;
        Ok(envelope)
    }

    fn write_envelope(&self, envelope: &ConfigEnvelope) -> PhaseResult<()> {
        envelope.validate()?;
        fs::create_dir_all(&self.root).map_err(|exc| {
            PhaseError::new(
                "config_write_failed",
                format!("cannot create demo state directory {}: {exc}", self.root.display()),
            )
        })?;
        let destination = self.config_path();
        let seq = ATOMIC_SEQ.fetch_add(1, Ordering::Relaxed);
        let temporary = self
            .root
            .join(format!(".{DEMO_CONFIG_FILE}.tmp-{}-{seq}", std::process::id()));
        let bytes = serde_json::to_vec_pretty(envelope)?;
        let write_result = (|| -> std::io::Result<()> {
            let mut file = File::create(&temporary)?;
            file.write_all(&bytes)?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            Ok(())
        })();
        if let Err(exc) = write_result {
            let _ = fs::remove_file(&temporary);
            return err(
                "config_write_failed",
                format!("cannot write demo config: {exc}"),
            );
        }
        if let Err(exc) = replace_file(&temporary, &destination) {
            let _ = fs::remove_file(&temporary);
            return err(
                "config_write_failed",
                format!("cannot replace demo config {}: {exc}", destination.display()),
            );
        }
        Ok(())
    }
}

#[cfg(windows)]
fn replace_file(source: &Path, destination: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(existing: *const u16, target: *const u16, flags: u32) -> i32;
    }
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;

    let mut source_w: Vec<u16> = source.as_os_str().encode_wide().collect();
    source_w.push(0);
    let mut destination_w: Vec<u16> = destination.as_os_str().encode_wide().collect();
    destination_w.push(0);
    let ok = unsafe {
        MoveFileExW(
            source_w.as_ptr(),
            destination_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn replace_file(source: &Path, destination: &Path) -> std::io::Result<()> {
    fs::rename(source, destination)
}

/// Validate that the demo state root is absolute and never points at the user's
/// original workspace database by filename or by using a shared DB path.
pub fn validate_demo_root(root: &Path) -> PhaseResult<()> {
    if !root.is_absolute() {
        return err(
            "invalid_demo_root",
            "demo state root must be an absolute explicit path",
        );
    }
    if root
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("opensilk.sqlite"))
    {
        return err(
            "unsafe_demo_root",
            "demo root must not be the original task database path",
        );
    }
    Ok(())
}

pub fn guard_ledger_path(root: &Path, ledger: &Path) -> PhaseResult<()> {
    validate_demo_root(root)?;
    if ledger.file_name().and_then(|name| name.to_str()) != Some(DEMO_LEDGER_FILE) {
        return err(
            "unsafe_demo_ledger",
            "demo ledger must use the dedicated phase4-demo-ledger.sqlite filename",
        );
    }
    if ledger.parent() != Some(root) {
        return err(
            "unsafe_demo_ledger",
            "demo ledger must live directly inside the explicit demo state root",
        );
    }
    if ledger.exists() {
        let metadata = fs::symlink_metadata(ledger)?;
        if metadata.file_type().is_symlink() {
            return err(
                "unsafe_demo_ledger",
                "demo ledger must not be a symlink",
            );
        }
    }
    Ok(())
}