use serde::{Deserialize, Serialize};
use serde_json::Value;

use opensilk_phase2::contract::{validate_loopback_url, MAX_MESSAGE_BYTES};
use opensilk_phase2::errors::{err, AppError, AppResult};
use opensilk_phase2::protocol::{
    validate_commit_shape, CommitMessage, RequestWorkMessage, WorkerStats,
};

use crate::contract::{
    is_allowed_resource_type, validate_request_id, MAX_RESOURCE_URL_CHARS, PROTOCOL_VERSION,
};

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadyMessageV3 {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub run_id: String,
    pub worker_id: String,
    pub seq: u64,
    pub crawler_count: u32,
    #[serde(default)]
    pub browser_count: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResourceAcquireMessage {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub run_id: String,
    pub worker_id: String,
    pub seq: u64,
    pub request_id: String,
    pub attempt_id: String,
    pub item_id: String,
    pub method: String,
    pub url: String,
    pub resource_type: String,
    pub is_navigation: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResourceReleaseMessage {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub run_id: String,
    pub worker_id: String,
    pub seq: u64,
    pub request_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct BrowserStatsMessage {
    pub browser_count: u32,
    pub context_target: u32,
    pub contexts_created: u64,
    pub contexts_closed: u64,
    pub max_active_contexts: u32,
    pub resource_requests: u64,
    pub resource_grants: u64,
    pub resource_denied: u64,
    pub external_requests_blocked: u64,
    pub redirects_blocked: u64,
    pub popups_blocked: u64,
    pub downloads_blocked: u64,
    pub non_get_blocked: u64,
    pub unauthorized_navigation_blocked: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerExitMessageV3 {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub run_id: String,
    pub worker_id: String,
    pub seq: u64,
    pub crawler_count: u32,
    pub stop_reason: String,
    pub stats: WorkerStats,
    pub fault: Option<String>,
    #[serde(default)]
    pub browser_stats: Option<BrowserStatsMessage>,
}

#[derive(Debug, Clone)]
pub enum InboundMessageV3 {
    Ready(ReadyMessageV3),
    RequestWork(RequestWorkMessage),
    Commit(CommitMessage),
    ResourceAcquire(ResourceAcquireMessage),
    ResourceRelease(ResourceReleaseMessage),
    WorkerExit(WorkerExitMessageV3),
}

pub fn parse_inbound_line(line: &str) -> AppResult<InboundMessageV3> {
    if line.len() > MAX_MESSAGE_BYTES {
        return err("message_too_large", "worker message exceeds 256 KiB");
    }
    let value: Value = serde_json::from_str(line)
        .map_err(|exc| AppError::new("protocol_error", format!("invalid JSON: {exc}")))?;
    let kind = value
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::new("protocol_error", "message type is missing"))?;
    match kind {
        "ready" => {
            let msg: ReadyMessageV3 = serde_json::from_value(value)
                .map_err(|exc| AppError::new("protocol_error", format!("invalid ready: {exc}")))?;
            if msg.kind != "ready" {
                return err("protocol_error", "invalid ready type");
            }
            Ok(InboundMessageV3::Ready(msg))
        }
        "request_work" => {
            let msg: RequestWorkMessage = serde_json::from_value(value).map_err(|exc| {
                AppError::new("protocol_error", format!("invalid request_work: {exc}"))
            })?;
            if msg.kind != "request_work" {
                return err("protocol_error", "invalid request_work type");
            }
            Ok(InboundMessageV3::RequestWork(msg))
        }
        "commit" => {
            let msg: CommitMessage = serde_json::from_value(value)
                .map_err(|exc| AppError::new("protocol_error", format!("invalid commit: {exc}")))?;
            validate_commit_shape(&msg)?;
            Ok(InboundMessageV3::Commit(msg))
        }
        "resource_acquire" => {
            let msg: ResourceAcquireMessage = serde_json::from_value(value).map_err(|exc| {
                AppError::new("protocol_error", format!("invalid resource_acquire: {exc}"))
            })?;
            if msg.kind != "resource_acquire" {
                return err("protocol_error", "invalid resource_acquire type");
            }
            validate_request_id(&msg.request_id)?;
            if msg.method != "GET" {
                return err("protocol_error", "resource_acquire method must be GET");
            }
            if msg.url.is_empty()
                || msg.url.chars().count() > MAX_RESOURCE_URL_CHARS
                || msg.url.chars().any(|ch| ch.is_control() || ch.is_whitespace())
            {
                return err("protocol_error", "resource_acquire url is invalid");
            }
            if !is_allowed_resource_type(&msg.resource_type) {
                return err("protocol_error", "resource_acquire resource_type is invalid");
            }
            if validate_loopback_url(&msg.url).is_err() {
                return err(
                    "protocol_error",
                    "resource_acquire url must be a loopback http URL",
                );
            }
            Ok(InboundMessageV3::ResourceAcquire(msg))
        }
        "resource_release" => {
            let msg: ResourceReleaseMessage = serde_json::from_value(value).map_err(|exc| {
                AppError::new("protocol_error", format!("invalid resource_release: {exc}"))
            })?;
            if msg.kind != "resource_release" {
                return err("protocol_error", "invalid resource_release type");
            }
            validate_request_id(&msg.request_id)?;
            Ok(InboundMessageV3::ResourceRelease(msg))
        }
        "worker_exit" => {
            let msg: WorkerExitMessageV3 = serde_json::from_value(value).map_err(|exc| {
                AppError::new("protocol_error", format!("invalid worker_exit: {exc}"))
            })?;
            if msg.kind != "worker_exit" {
                return err("protocol_error", "invalid worker_exit type");
            }
            if msg.stop_reason.is_empty()
                || msg.stop_reason.chars().count() > 128
                || msg.stop_reason.chars().any(char::is_control)
            {
                return err("protocol_error", "worker_exit stop_reason is invalid");
            }
            if let Some(fault) = msg.fault.as_deref() {
                if !matches!(
                    fault,
                    "before_commit" | "after_commit_before_ack" | "duplicate_commit_after_ack"
                ) {
                    return err("protocol_error", "worker_exit fault is invalid");
                }
            }
            if let Some(stats) = msg.browser_stats.as_ref() {
                if stats.browser_count > 1
                    || stats.context_target > 3
                    || stats.max_active_contexts > 3
                    || stats.max_active_contexts > stats.context_target.max(1)
                {
                    return err("protocol_error", "worker_exit browser_stats bounds are invalid");
                }
            }
            Ok(InboundMessageV3::WorkerExit(msg))
        }
        other => err("protocol_error", format!("unknown message type: {other}")),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ResourceGrantMessage {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub run_id: String,
    pub seq: u64,
    pub request_id: String,
    pub decision: &'static str,
    pub wait_ms: u64,
    pub reason: String,
}

impl ResourceGrantMessage {
    pub fn new(
        run_id: String,
        seq: u64,
        request_id: String,
        decision: &'static str,
        wait_ms: u64,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            kind: "resource_grant",
            run_id,
            seq,
            request_id,
            decision,
            wait_ms,
            reason: reason.into(),
        }
    }
}