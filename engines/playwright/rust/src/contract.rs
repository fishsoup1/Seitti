use opensilk_phase2::errors::{err, AppResult};

pub const PHASE3_CONTRACT_VERSION: &str = "opensilk.phase3.contract/v1";
pub const PHASE3_ADAPTER_VERSION: u32 = 1;
pub const PHASE3_SCHEMA_VERSION: i64 = 1;
pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_BROWSER_CONTEXTS: u32 = 3;
pub const MAX_HTTP_CONCURRENCY: u32 = 8;
pub const DEFAULT_BROWSER_CONTEXTS: u32 = 3;
pub const DEFAULT_MEMORY_RECOMMENDATION: u32 = 16;
pub const MAX_MEMORY_RECOMMENDATION: u32 = 16;
pub const POLL_WAIT_MAX_MS: u64 = 75;
pub const MAX_REQUEST_ID_CHARS: usize = 128;
pub const MAX_RESOURCE_URL_CHARS: usize = 2048;

pub const FEATURE_FLAG_NAME: &str = "opensilk.phase3.enabled";
pub const FEATURE_FLAG_DEFAULT: bool = false;

pub const ALLOWED_RESOURCE_TYPES: &[&str] = &[
    "document",
    "stylesheet",
    "script",
    "image",
    "font",
    "xhr",
    "fetch",
    "media",
    "manifest",
    "texttrack",
    "eventsource",
    "other",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerKind {
    Http,
    Browser,
}

impl WorkerKind {
    pub fn parse(value: &str) -> AppResult<Self> {
        match value {
            "http" => Ok(Self::Http),
            "browser" => Ok(Self::Browser),
            other => err(
                "invalid_worker_kind",
                format!("worker kind must be http or browser, got {other}"),
            ),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Browser => "browser",
        }
    }

    pub fn context_target(self, requested_concurrency: u32) -> u32 {
        match self {
            Self::Http => 0,
            Self::Browser => requested_concurrency.min(MAX_BROWSER_CONTEXTS),
        }
    }
}

pub fn validate_request_id(value: &str) -> AppResult<()> {
    if value.is_empty() || value.len() > MAX_REQUEST_ID_CHARS {
        return err(
            "protocol_error",
            "request_id must be 1..128 ASCII characters",
        );
    }
    if !value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
    {
        return err("protocol_error", "request_id contains unsupported characters");
    }
    Ok(())
}

pub fn validate_memory_source(value: &str) -> AppResult<()> {
    if value.is_empty()
        || value.chars().count() > 64
        || value.chars().any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return err(
            "invalid_memory_source",
            "memory source must be 1..64 non-whitespace printable characters",
        );
    }
    Ok(())
}

pub fn is_allowed_resource_type(value: &str) -> bool {
    ALLOWED_RESOURCE_TYPES.contains(&value)
}