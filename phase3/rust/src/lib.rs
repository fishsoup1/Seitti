//! OpenSilk Phase 3 additive control plane.
//!
//! This crate reuses the Phase 2 Rust ledger as the only completion authority.
//! It adds browser-worker protocol framing, per-network-request quota leases,
//! resource timing audit, and injectable memory recommendations. Python workers
//! never open SQLite and receive no database path.

pub mod adapter;
pub mod contract;
pub mod db;
pub mod extension;
pub mod protocol;
pub mod runtime_launch;

pub use contract::{
    PHASE3_ADAPTER_VERSION, PHASE3_CONTRACT_VERSION, PHASE3_SCHEMA_VERSION,
};