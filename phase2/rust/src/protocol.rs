use std::collections::BTreeMap;
use std::io::BufRead;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::contract::{
    is_sha256_hex, MAX_BODY_PREVIEW_CHARS, MAX_MESSAGE_BYTES, MAX_ROWS_PER_ITEM, PROTOCOL_VERSION,
};
use crate::errors::{err, AppError, AppResult};
use crate::model::WorkItem;

#[derive(Debug)]
pub enum LineReadError {
    Io(String),
    TooLarge,
    InvalidUtf8,
}

pub fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, LineReadError> {
    let mut out: Vec<u8> = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .map_err(|exc| LineReadError::Io(exc.to_string()))?;
        if available.is_empty() {
            if out.is_empty() {
                return Ok(None);
            }
            return Err(LineReadError::Io(
                "worker stdout closed before newline".to_string(),
            ));
        }
        if let Some(pos) = available.iter().position(|byte| *byte == b'\n') {
            if out.len() + pos + 1 > max_bytes {
                return Err(LineReadError::TooLarge);
            }
            out.extend_from_slice(&available[..=pos]);
            reader.consume(pos + 1);
            break;
        }
        if out.len() + available.len() + 1 > max_bytes {
            return Err(LineReadError::TooLarge);
        }
        let len = available.len();
        out.extend_from_slice(available);
        reader.consume(len);
    }
    if out.last() == Some(&b'\n') {
        out.pop();
        if out.last() == Some(&b'\r') {
            out.pop();
        }
    }
    String::from_utf8(out)
        .map(Some)
        .map_err(|_| LineReadError::InvalidUtf8)
}

pub fn max_line_bytes() -> usize {
    MAX_MESSAGE_BYTES
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadyMessage {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub run_id: String,
    pub worker_id: String,
    pub seq: u64,
    pub crawler_count: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestWorkMessage {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub run_id: String,
    pub worker_id: String,
    pub seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct CommitRow {
    pub page_order: u32,
    pub row_index: u32,
    pub business_key: Option<String>,
    pub external_id: Option<String>,
    pub name: Option<String>,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FailurePayload {
    pub kind: String,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommitMessage {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub run_id: String,
    pub worker_id: String,
    pub seq: u64,
    pub item_id: String,
    pub attempt_id: String,
    pub outcome: String,
    pub http_status: Option<u16>,
    pub content_hash: Option<String>,
    pub rows: Vec<CommitRow>,
    pub failure: Option<FailurePayload>,
    pub safe_headers: BTreeMap<String, String>,
    pub body_preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WorkerStats {
    pub committed: u64,
    pub failed: u64,
    pub blocked: u64,
    pub duplicate_rejected: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerExitMessage {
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
}

#[derive(Debug, Clone)]
pub enum InboundMessage {
    Ready(ReadyMessage),
    RequestWork(RequestWorkMessage),
    Commit(CommitMessage),
    WorkerExit(WorkerExitMessage),
}

pub fn parse_inbound_line(line: &str) -> AppResult<InboundMessage> {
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
            let msg: ReadyMessage = serde_json::from_value(value)
                .map_err(|exc| AppError::new("protocol_error", format!("invalid ready: {exc}")))?;
            if msg.kind != "ready" {
                return err("protocol_error", "invalid ready type");
            }
            Ok(InboundMessage::Ready(msg))
        }
        "request_work" => {
            let msg: RequestWorkMessage = serde_json::from_value(value).map_err(|exc| {
                AppError::new("protocol_error", format!("invalid request_work: {exc}"))
            })?;
            if msg.kind != "request_work" {
                return err("protocol_error", "invalid request_work type");
            }
            Ok(InboundMessage::RequestWork(msg))
        }
        "commit" => {
            let msg: CommitMessage = serde_json::from_value(value)
                .map_err(|exc| AppError::new("protocol_error", format!("invalid commit: {exc}")))?;
            validate_commit_shape(&msg)?;
            Ok(InboundMessage::Commit(msg))
        }
        "worker_exit" => {
            let msg: WorkerExitMessage = serde_json::from_value(value).map_err(|exc| {
                AppError::new("protocol_error", format!("invalid worker_exit: {exc}"))
            })?;
            if msg.kind != "worker_exit" {
                return err("protocol_error", "invalid worker_exit type");
            }
            Ok(InboundMessage::WorkerExit(msg))
        }
        other => err("protocol_error", format!("unknown message type: {other}")),
    }
}

pub fn validate_commit_shape(msg: &CommitMessage) -> AppResult<()> {
    if msg.kind != "commit" {
        return err("protocol_error", "invalid commit type");
    }
    if !matches!(msg.outcome.as_str(), "success" | "failure" | "access_block") {
        return err("protocol_error", "commit outcome is invalid");
    }
    if let Some(status) = msg.http_status {
        if !(100..=599).contains(&status) {
            return err("protocol_error", "http_status must be 100..599");
        }
    }
    if let Some(hash) = msg.content_hash.as_deref() {
        if !is_sha256_hex(hash) {
            return err(
                "protocol_error",
                "content_hash must be a 64-character lowercase sha256 hex string",
            );
        }
    }
    if msg.rows.len() > MAX_ROWS_PER_ITEM {
        return err("protocol_error", "commit rows exceed 500");
    }
    if !msg.rows.is_empty() && msg.outcome != "success" {
        return err("protocol_error", "only success commits may carry rows");
    }
    if let Some(failure) = msg.failure.as_ref() {
        for (name, value) in [
            ("failure.kind", &failure.kind),
            ("failure.code", &failure.code),
            ("failure.message", &failure.message),
        ] {
            if value.is_empty() || value.chars().count() > 512 || value.chars().any(char::is_control) {
                return err(
                    "protocol_error",
                    format!("{name} must be 1..512 printable characters"),
                );
            }
        }
    }
    if msg.body_preview.chars().count() > MAX_BODY_PREVIEW_CHARS {
        return err("protocol_error", "body_preview exceeds 2048 characters");
    }
    if msg.safe_headers.len() > 8 {
        return err("protocol_error", "safe_headers has too many entries");
    }
    for (key, value) in &msg.safe_headers {
        if !matches!(
            key.as_str(),
            "content-type" | "retry-after" | "server" | "x-demo-page"
        ) {
            return err("protocol_error", format!("unsupported safe header: {key}"));
        }
        if value.chars().count() > 256 || value.chars().any(char::is_control) {
            return err("protocol_error", "safe header value is invalid");
        }
    }
    if msg.outcome == "failure" && msg.failure.is_none() {
        return err("protocol_error", "failure commit requires failure details");
    }
    if msg.outcome == "success" && msg.failure.is_some() {
        return err("protocol_error", "success commit must not carry failure details");
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HelloMessage {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub run_id: String,
    pub seq: u64,
    pub worker_id: String,
    pub plan_hash: String,
    pub flow_version: String,
    pub requested_concurrency: u32,
    pub max_message_bytes: usize,
    pub poll_after_ms: u64,
}

impl HelloMessage {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        run_id: String,
        worker_id: String,
        plan_hash: String,
        flow_version: String,
        requested_concurrency: u32,
    ) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            kind: "hello",
            run_id,
            seq: 0,
            worker_id,
            plan_hash,
            flow_version,
            requested_concurrency,
            max_message_bytes: MAX_MESSAGE_BYTES,
            poll_after_ms: 25,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WorkMessage {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub run_id: String,
    pub seq: u64,
    pub work_item: WorkItem,
}

impl WorkMessage {
    pub fn new(run_id: String, seq: u64, work_item: WorkItem) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            kind: "work",
            run_id,
            seq,
            work_item,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WaitMessage {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub run_id: String,
    pub seq: u64,
    pub reason: String,
    pub wait_ms: u64,
}

impl WaitMessage {
    pub fn new(run_id: String, seq: u64, reason: impl Into<String>, wait_ms: u64) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            kind: "wait",
            run_id,
            seq,
            reason: reason.into(),
            wait_ms,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ControlMessage {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub run_id: String,
    pub seq: u64,
    pub action: String,
    pub reason: String,
}

impl ControlMessage {
    pub fn new(run_id: String, seq: u64, action: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            kind: "control",
            run_id,
            seq,
            action: action.into(),
            reason: reason.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CommitAckMessage {
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub run_id: String,
    pub seq: u64,
    pub item_id: String,
    pub attempt_id: String,
    pub accepted: bool,
    pub ack: bool,
    pub reason: String,
    pub state: Option<String>,
    pub result_count: u32,
    pub checkpoint_seq: Option<u64>,
    pub stop_site: bool,
}

impl CommitAckMessage {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        run_id: String,
        seq: u64,
        item_id: String,
        attempt_id: String,
        accepted: bool,
        ack: bool,
        reason: impl Into<String>,
        state: Option<String>,
        result_count: u32,
        checkpoint_seq: Option<u64>,
        stop_site: bool,
    ) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            kind: "commit_ack",
            run_id,
            seq,
            item_id,
            attempt_id,
            accepted,
            ack,
            reason: reason.into(),
            state,
            result_count,
            checkpoint_seq,
            stop_site,
        }
    }
}

pub fn encode_outbound<T: Serialize>(message: &T) -> AppResult<Vec<u8>> {
    let json = serde_json::to_vec(message)?;
    if json.len() + 1 > MAX_MESSAGE_BYTES {
        return err("message_too_large", "outbound message exceeds 256 KiB");
    }
    let mut line = json;
    line.push(b'\n');
    Ok(line)
}