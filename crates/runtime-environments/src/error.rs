use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;

/// 稳定错误码，供 IPC 调用方与 R2 执行入口做类型化分支，不依赖 message 文本。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    Validation,
    InvalidRequest,
    NotFound,
    Conflict,
    NoDefaultEnvironment,
    EnvironmentDisabled,
    BrowserNotFound,
    BrowserRejected,
    ProfileRootInvalid,
    LaunchFailed,
    SchemaUnsupported,
    Storage,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppError {
    pub code: ErrorCode,
    pub message: String,
    pub details: Value,
}

impl AppError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: Value::Null,
        }
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = details;
        self
    }

    /// 在现有 details 对象上追加字段（不覆盖已有键，例如 `conflict` 分类）。
    pub fn with_detail(mut self, key: &str, value: Value) -> Self {
        if let Some(map) = self.details.as_object_mut() {
            map.insert(key.to_string(), value);
            self
        } else {
            self.with_details(serde_json::json!({ key: value }))
        }
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Validation, message)
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidRequest, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotFound, message)
    }

    pub fn conflict(kind: &str, message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Conflict, message).with_details(serde_json::json!({ "conflict": kind }))
    }

    pub fn browser_not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::BrowserNotFound, message)
    }

    pub fn browser_rejected(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::BrowserRejected, message)
    }

    pub fn profile_root_invalid(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::ProfileRootInvalid, message)
    }

    pub fn launch_failed(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::LaunchFailed, message)
    }

    pub fn schema_unsupported(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::SchemaUnsupported, message)
    }

    pub fn storage(context: &str, err: impl fmt::Display) -> Self {
        Self::new(ErrorCode::Storage, format!("持久化操作失败（{context}）: {err}"))
            .with_details(serde_json::json!({ "context": context }))
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal, message)
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{:?}] {}", self.code, self.message)
    }
}

impl std::error::Error for AppError {}