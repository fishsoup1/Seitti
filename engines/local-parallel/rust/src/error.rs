use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PhaseError {
    pub code: String,
    pub message: String,
}

impl PhaseError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl fmt::Display for PhaseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for PhaseError {}

pub type PhaseResult<T> = Result<T, PhaseError>;

pub fn err<T>(code: impl Into<String>, message: impl Into<String>) -> PhaseResult<T> {
    Err(PhaseError::new(code, message))
}

impl From<opensilk_phase2::errors::AppError> for PhaseError {
    fn from(value: opensilk_phase2::errors::AppError) -> Self {
        Self::new(value.code, value.message)
    }
}

impl From<rusqlite::Error> for PhaseError {
    fn from(value: rusqlite::Error) -> Self {
        Self::new("storage_error", format!("SQLite error: {value}"))
    }
}

impl From<serde_json::Error> for PhaseError {
    fn from(value: serde_json::Error) -> Self {
        Self::new("invalid_json", value.to_string())
    }
}

impl From<std::io::Error> for PhaseError {
    fn from(value: std::io::Error) -> Self {
        Self::new("io_error", value.to_string())
    }
}