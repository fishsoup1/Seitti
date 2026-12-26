use serde::Serialize;
use sha2::{Digest, Sha256};
use url::Url;

use crate::errors::{err, AppResult};

pub const CONTRACT_VERSION: &str = "opensilk.phase2.contract/v1";
pub const PLAN_SCHEMA: &str = "opensilk.phase2.plan/v1";
pub const PROTOCOL_VERSION: u32 = 1;
pub const ADAPTER_VERSION: u32 = 1;
pub const SCHEMA_VERSION: i64 = 2;

pub const DEFAULT_REQUESTED_CONCURRENCY: u32 = 8;
pub const MIN_REQUESTED_CONCURRENCY: u32 = 1;
pub const MAX_REQUESTED_CONCURRENCY: u32 = 16;
pub const DEFAULT_SITE_IN_FLIGHT: u32 = 1;
pub const DEFAULT_SITE_INTERVAL_MS: u64 = 1000;
pub const MAX_INTERVAL_MS: u64 = 86_400_000;

pub const MAX_MESSAGE_BYTES: usize = 262_144;
pub const MAX_ROWS_PER_ITEM: usize = 500;
pub const MAX_BODY_PREVIEW_CHARS: usize = 2048;
pub const MAX_PLAN_ITEMS: usize = 2000;
pub const MAX_PLAN_BYTES: usize = 1_048_576;
pub const MAX_URL_CHARS: usize = 2048;
pub const RPC_TIMEOUT_MS: u64 = 20_000;
pub const POLL_WAIT_MAX_MS: u64 = 75;

pub fn canonical_json<T: Serialize>(value: &T) -> AppResult<String> {
    let normalized = serde_json::to_value(value)?;
    Ok(serde_json::to_string(&normalized)?)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

pub fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub fn validate_loopback_url(raw: &str) -> AppResult<String> {
    if raw.is_empty() {
        return err("invalid_url", "url must be a non-empty string");
    }
    if raw.len() > MAX_URL_CHARS {
        return err("invalid_url", "url exceeds 2048 characters");
    }
    if raw.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return err("invalid_url", "url must not contain whitespace or control characters");
    }
    if raw.contains('#') {
        return err("invalid_url", "url fragments are not allowed");
    }
    if raw.contains('\\') || raw.contains('@') {
        return err("invalid_url", "url userinfo and backslashes are not allowed");
    }
    let prefix = "http://127.0.0.1";
    if !raw.starts_with(prefix) {
        return err(
            "invalid_url",
            "Phase 2 allows only literal http://127.0.0.1 target URLs",
        );
    }
    let remainder = &raw[prefix.len()..];
    let first = remainder.chars().next();
    if !matches!(first, None | Some(':') | Some('/') | Some('?')) {
        return err(
            "invalid_url",
            "Phase 2 allows only literal http://127.0.0.1 target URLs",
        );
    }
    let parsed = Url::parse(raw).map_err(|exc| {
        crate::errors::AppError::new("invalid_url", format!("invalid url: {exc}"))
    })?;
    if parsed.scheme() != "http" {
        return err("invalid_url", "only ordinary http:// URLs are allowed");
    }
    if parsed.host_str() != Some("127.0.0.1") {
        return err("invalid_url", "Phase 2 allows only literal 127.0.0.1 targets");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return err("invalid_url", "url credentials are not allowed");
    }
    if parsed.fragment().is_some() {
        return err("invalid_url", "url fragments are not allowed");
    }
    let port = parsed.port().unwrap_or(80);
    if port == 0 {
        return err("invalid_url", "url port must be between 1 and 65535");
    }
    Ok(format!("http://127.0.0.1:{port}"))
}

pub fn validate_site_key(site_key: &str) -> AppResult<()> {
    let canonical = validate_loopback_url(site_key)?;
    if canonical != site_key {
        return err("invalid_site_key", "site_key must be a canonical loopback origin");
    }
    let parsed = Url::parse(site_key)
        .map_err(|exc| crate::errors::AppError::new("invalid_site_key", exc.to_string()))?;
    if parsed.path() != "/" || parsed.query().is_some() {
        return err(
            "invalid_site_key",
            "site_key must be an origin without path, query, or fragment",
        );
    }
    Ok(())
}

pub fn classify_access_control(http_status: u16, has_retry_after: bool) -> Option<&'static str> {
    match http_status {
        401 => Some("http_401"),
        403 => Some("http_403"),
        407 => Some("http_407"),
        429 => Some("http_429"),
        451 => Some("http_451"),
        503 if has_retry_after => Some("http_503_retry_after"),
        _ => None,
    }
}

pub fn is_valid_run_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphanumeric())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

pub fn is_valid_item_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}