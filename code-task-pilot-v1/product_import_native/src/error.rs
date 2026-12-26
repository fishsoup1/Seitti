use std::fmt;

/// Product-facing error. No variant carries an absolute source/store path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoreError {
    Configuration(String),
    StoreBusy,
    Storage(String),
    Database(String),
    ScanMissing,
    ApprovalInvalid,
    ApprovalExpired,
    ApprovalConsumed,
    InvalidSelection(String),
    Cancelled,
}

impl CoreError {
    pub fn code(&self) -> &'static str {
        match self {
            CoreError::Configuration(_) => "configuration_error",
            CoreError::StoreBusy => "store_busy",
            CoreError::Storage(_) => "storage_error",
            CoreError::Database(_) => "database_error",
            CoreError::ScanMissing => "scan_missing",
            CoreError::ApprovalInvalid => "approval_invalid",
            CoreError::ApprovalExpired => "approval_expired",
            CoreError::ApprovalConsumed => "approval_consumed",
            CoreError::InvalidSelection(_) => "invalid_selection",
            CoreError::Cancelled => "cancelled",
        }
    }
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CoreError::Configuration(message) => write!(f, "configuration error: {message}"),
            CoreError::StoreBusy => write!(f, "store is already open by another core instance"),
            CoreError::Storage(message) => write!(f, "storage error: {message}"),
            CoreError::Database(message) => write!(f, "database error: {message}"),
            CoreError::ScanMissing => write!(f, "scan session no longer exists"),
            CoreError::ApprovalInvalid => write!(f, "native approval token is not valid for this scan"),
            CoreError::ApprovalExpired => write!(f, "native approval token has expired"),
            CoreError::ApprovalConsumed => write!(f, "native approval token was already consumed"),
            CoreError::InvalidSelection(message) => write!(f, "invalid approved item selection: {message}"),
            CoreError::Cancelled => write!(f, "operation was cancelled"),
        }
    }
}

impl std::error::Error for CoreError {}