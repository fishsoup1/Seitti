//! OpenSilk Phase 4 — controlled local parallel demo module.
//!
//! This crate is intentionally isolated from the host workbench database: it
//! only writes its explicit `phase4-demo-config.json` and dedicated
//! `phase4-demo-ledger.sqlite` inside an injected demo state root, and routes
//! all run mutations through the real Phase 3 adapter/Phase 2 single-writer
//! SQLite control plane.

pub mod backend;
pub mod caller_guard;
pub mod config;
pub mod error;
pub mod ipc;
pub mod memory;
pub mod memory_policy;
pub mod progress;
pub mod r3_runtime;
pub mod service;
pub mod spec;

pub use config::{
    ConfigEnvelope, ConfigStore, DemoConfig, DEMO_CONFIG_FILE, DEMO_LEDGER_FILE,
    MAX_BROWSER_CONCURRENCY, MAX_DEMO_URLS, MAX_HTTP_CONCURRENCY, PHASE4_CONTRACT_VERSION,
};
pub use error::{PhaseError, PhaseResult};
pub use ipc::dispatch_ipc;
pub use memory::{MemorySampler, WindowsMemorySampler, WINDOWS_MEMORY_SOURCE};
pub use service::{Phase4Service, RuntimePaths, ServiceTuning, PHASE4_IPC_COMMANDS};
pub use spec::{SiteAuthorizationRequest, StartDemoRequest, StaticAccelerationRequest, WorkerKind};

pub const HARNESS_IPC_PROTOCOL: &str = "opensilk.phase4.ipc-lines/v1";