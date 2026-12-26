//! OpenSilk Phase 2 isolated control plane.
//!
//! Only this Rust module opens or writes the Phase 2 SQLite ledger. The Python
//! worker is a pure ordinary-HTTP GET executor connected solely through a
//! bounded JSON-lines protocol piped over stdin/stdout.

pub mod adapter;
pub mod contract;
pub mod db;
pub mod errors;
pub mod ledger;
pub mod model;
pub mod policy;
pub mod process;
pub mod protocol;

pub use contract::{
    ADAPTER_VERSION, CONTRACT_VERSION, DEFAULT_REQUESTED_CONCURRENCY, MAX_MESSAGE_BYTES,
    MAX_REQUESTED_CONCURRENCY, PROTOCOL_VERSION, SCHEMA_VERSION,
};