//! Strictly scoped MCP stdio task-query protocol and authorization kernel.
//!
//! Scope of this file:
//! - Newline-delimited JSON-RPC 2.0 over stdio for the MCP `initialize` /
//!   `notifications/initialized` / `ping` / `tools/list` / `tools/call` subset
//!   (protocol versions `2025-06-18` and `2024-11-05`).
//! - Two read-only tools over an opaque task catalog: exactly one of
//!   `opensilk_list_authorized_tasks` or `opensilk_get_task_status`.
//! - Session-scoped grants bound to an exact opaque task reference, exact
//!   version, and one capability (`metadata` or `status`). Default is deny.
//!
//! Properties:
//! - Pure `std` + `serde_json`; no filesystem, network, process or database
//!   access and no logging or debug output.
//! - Grants can only be changed by a trusted in-process caller holding
//!   `GrantPolicy`; the wire protocol exposes no grant or revoke surface.
//! - Every tool call re-checks the supplied policy before touching the catalog.
//! - Unauthorized, revoked, wrong-version, cross-task and unknown-task requests
//!   share one uniform, input-free error (`-32001`, `task unavailable`).
//! - Request ids must be a non-empty UTF-8 string of at most 128 bytes or an
//!   exact JSON integer (`i64`/`u64` range). Each valid id is single-use within
//!   a session and tracking is capped at 4096 ids; `null`, fractional, boolean,
//!   object and oversized ids are rejected with `id: null` and never echoed.
//! - Catalog status records must echo the requested `task_ref` and `version`;
//!   a mismatched record is denied with the same `-32001` error.
//! - Each session holds at most 256 granted `(task_ref, version)` keys; list
//!   scanning is bounded to at most 256 granted keys and 50 returned entries.
//! - Incoming frames are read with a hard 64 KiB bound. As soon as a frame
//!   exceeds the bound the reader returns `TooLong` without draining more
//!   input, and `serve_stdio` writes one fixed error before ending the
//!   connection without processing any residual bytes.
//!
//! This file is not referenced by the native OpenSilk application.

use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, BufRead, Write};

/// Latest MCP protocol version supported by this kernel.
pub const PROTOCOL_VERSION_2025_06_18: &str = "2025-06-18";
/// Previous MCP protocol version supported by this kernel.
pub const PROTOCOL_VERSION_2024_11_05: &str = "2024-11-05";
/// Version offered when a client requests an unrecognized protocol version.
pub const LATEST_PROTOCOL_VERSION: &str = PROTOCOL_VERSION_2025_06_18;
/// Exact protocol version whitelist.
pub const SUPPORTED_PROTOCOL_VERSIONS: [&str; 2] = [
    PROTOCOL_VERSION_2025_06_18,
    PROTOCOL_VERSION_2024_11_05,
];

/// Fixed server name reported in `initialize`.
pub const SERVER_NAME: &str = "opensilk-mcp-task-query-kernel";
/// Fixed server version reported in `initialize`.
pub const SERVER_VERSION: &str = "0.1.0";

/// Maximum size of one incoming frame in bytes (excluding the line terminator).
pub const MAX_FRAME_BYTES: usize = 64 * 1024;
/// Maximum length of an opaque task reference or session identifier.
pub const MAX_TASK_REF_BYTES: usize = 64;
/// Maximum length of a session identifier.
pub const MAX_SESSION_ID_BYTES: usize = 64;
/// Maximum accepted numeric task version.
pub const MAX_TASK_VERSION: u32 = 999_999;
/// Maximum byte length of a string JSON-RPC request id.
pub const MAX_REQUEST_ID_BYTES: usize = 128;
/// Maximum number of distinct request ids tracked per session.
pub const MAX_TRACKED_REQUEST_IDS: usize = 4096;
/// Maximum number of distinct `(task_ref, version)` keys granted per session.
pub const MAX_GRANTS_PER_SESSION: usize = 256;
/// Maximum number of granted metadata keys scanned by one list call.
pub const MAX_LIST_GRANT_SCAN: usize = MAX_GRANTS_PER_SESSION;
/// Maximum number of entries returned by the list tool.
pub const MAX_LIST_LIMIT: usize = 50;
/// Default list limit when the caller omits `limit`.
pub const DEFAULT_LIST_LIMIT: usize = 50;
/// Maximum accepted length of the initialize `protocolVersion` string.
const MAX_PROTOCOL_VERSION_TEXT_BYTES: usize = 32;
/// Maximum accepted length of `clientInfo.name` / `clientInfo.version`.
const MAX_CLIENT_INFO_BYTES: usize = 64;
/// Maximum accepted method name length.
const MAX_METHOD_NAME_BYTES: usize = 128;

/// The only list tool exposed over MCP.
pub const TOOL_LIST_AUTHORIZED_TASKS: &str = "opensilk_list_authorized_tasks";
/// The only status tool exposed over MCP.
pub const TOOL_GET_TASK_STATUS: &str = "opensilk_get_task_status";

/// JSON-RPC / server error codes used by this kernel.
pub const ERR_PARSE_ERROR: i64 = -32700;
pub const ERR_INVALID_REQUEST: i64 = -32600;
pub const ERR_METHOD_NOT_FOUND: i64 = -32601;
pub const ERR_INVALID_PARAMS: i64 = -32602;
pub const ERR_NOT_INITIALIZED: i64 = -32002;
/// Single de-identified error for every denied or unavailable task query.
pub const ERR_TASK_UNAVAILABLE: i64 = -32001;
/// Uniform message paired with [`ERR_TASK_UNAVAILABLE`].
pub const TASK_UNAVAILABLE_MESSAGE: &str = "task unavailable";

/// Capabilities that can be granted independently for one task version.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Capability {
    /// Allows the task reference, version and kind to be listed.
    Metadata,
    /// Allows reading the predefined status enum for the task version.
    Status,
}

impl Capability {
    /// Stable wire token for this capability.
    pub const fn as_str(self) -> &'static str {
        match self {
            Capability::Metadata => "metadata",
            Capability::Status => "status",
        }
    }
}

/// Predefined, non-sensitive task kinds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskKind {
    Scrape,
    Monitor,
    Schedule,
    Import,
    OrdinaryRun,
}

impl TaskKind {
    /// Stable wire token for this kind.
    pub const fn as_str(self) -> &'static str {
        match self {
            TaskKind::Scrape => "scrape",
            TaskKind::Monitor => "monitor",
            TaskKind::Schedule => "schedule",
            TaskKind::Import => "import",
            TaskKind::OrdinaryRun => "ordinary-run",
        }
    }
}

/// Predefined, non-sensitive task status values.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskStatus {
    Pending,
    Running,
    Succeeded,
    Failed,
    Paused,
    Cancelled,
    Draft,
    Completed,
    Blocked,
    Stopped,
}

impl TaskStatus {
    /// Stable wire token for this status.
    pub const fn as_str(self) -> &'static str {
        match self {
            TaskStatus::Pending => "pending",
            TaskStatus::Running => "running",
            TaskStatus::Succeeded => "succeeded",
            TaskStatus::Failed => "failed",
            TaskStatus::Paused => "paused",
            TaskStatus::Cancelled => "cancelled",
            TaskStatus::Draft => "draft",
            TaskStatus::Completed => "completed",
            TaskStatus::Blocked => "blocked",
            TaskStatus::Stopped => "stopped",
        }
    }
}

/// Metadata record returned by a trusted catalog reader.
///
/// Only `task_ref`, `version` and `kind` leave the kernel; the reader must
/// return opaque ASCII references and predefined enums only.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CatalogTask {
    pub task_ref: String,
    pub version: u32,
    pub kind: TaskKind,
}

/// Status record returned by a trusted catalog reader.
///
/// `task_ref` and `version` must identify the exact record requested; the
/// kernel denies a mismatched record with the same uniform error as an
/// unauthorized request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CatalogStatus {
    pub task_ref: String,
    pub version: u32,
    pub status: TaskStatus,
}

/// Trusted, host-injected task catalog reader.
///
/// Implementations are supplied by the embedding application (or by an
/// isolated fixture). The kernel calls these methods only after an exact
/// session/task/version/capability grant has been verified.
pub trait TaskCatalogReader {
    fn read_metadata(&self, task_ref: &str, version: u32) -> Option<CatalogTask>;
    fn read_status(&self, task_ref: &str, version: u32) -> Option<CatalogStatus>;
}

/// Returns `true` when `value` is a bounded opaque ASCII identifier:
/// 1..=64 bytes, first byte ASCII alphanumeric, remaining bytes ASCII
/// alphanumeric, `_` or `-`. Wildcards, separators, dots and non-ASCII text
/// are rejected.
pub fn is_valid_task_ref(value: &str) -> bool {
    is_opaque_ascii(value, MAX_TASK_REF_BYTES)
}

/// Returns `true` for a valid bounded opaque session identifier.
pub fn is_valid_session_id(value: &str) -> bool {
    is_opaque_ascii(value, MAX_SESSION_ID_BYTES)
}

/// Returns `true` when `version` is within the bounded positive version range.
pub fn is_valid_version(version: u32) -> bool {
    (1..=MAX_TASK_VERSION).contains(&version)
}

fn is_opaque_ascii(value: &str, max_len: usize) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > max_len {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
}

/// Errors returned by trusted grant-policy mutations.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PolicyError {
    InvalidSessionId,
    InvalidTaskRef,
    InvalidVersion,
    /// The session already holds [`MAX_GRANTS_PER_SESSION`] distinct
    /// `(task_ref, version)` keys and the grant targets a new key.
    SessionGrantLimit,
}

fn validate_policy_target(
    session_id: &str,
    task_ref: &str,
    version: u32,
) -> Result<(), PolicyError> {
    if !is_valid_session_id(session_id) {
        return Err(PolicyError::InvalidSessionId);
    }
    if !is_valid_task_ref(task_ref) {
        return Err(PolicyError::InvalidTaskRef);
    }
    if !is_valid_version(version) {
        return Err(PolicyError::InvalidVersion);
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct CapabilitySet(u8);

impl CapabilitySet {
    const METADATA_BIT: u8 = 1 << 0;
    const STATUS_BIT: u8 = 1 << 1;

    fn bit(capability: Capability) -> u8 {
        match capability {
            Capability::Metadata => Self::METADATA_BIT,
            Capability::Status => Self::STATUS_BIT,
        }
    }

    fn insert(&mut self, capability: Capability) {
        self.0 |= Self::bit(capability);
    }

    fn remove(&mut self, capability: Capability) -> bool {
        let bit = Self::bit(capability);
        let had = self.0 & bit != 0;
        self.0 &= !bit;
        had
    }

    fn contains(self, capability: Capability) -> bool {
        self.0 & Self::bit(capability) != 0
    }

    fn is_empty(self) -> bool {
        self.0 == 0
    }
}

type TaskKey = (String, u32);

/// Session-scoped grant store.
///
/// Grants are exact: session id + opaque task reference + version + capability.
/// There is no wildcard, no default grant, no global fallback and no
/// inheritance between sessions, versions, tasks or capabilities.
///
/// Only trusted in-process code can call [`GrantPolicy::grant`] and
/// [`GrantPolicy::revoke`]. No MCP tool reaches this type mutably.
#[derive(Clone, Debug, Default)]
pub struct GrantPolicy {
    sessions: BTreeMap<String, BTreeMap<TaskKey, CapabilitySet>>,
}

impl GrantPolicy {
    /// Creates an empty, default-deny policy.
    pub fn new() -> Self {
        Self::default()
    }

    /// Grants one capability for an exact task reference and version in one
    /// session. Rejects invalid identifiers and out-of-range versions.
    ///
    /// A session may hold at most [`MAX_GRANTS_PER_SESSION`] distinct
    /// `(task_ref, version)` keys. Granting another capability to an existing
    /// key is always allowed; a new key beyond the cap is rejected until a
    /// revoked key frees a slot.
    pub fn grant(
        &mut self,
        session_id: &str,
        task_ref: &str,
        version: u32,
        capability: Capability,
    ) -> Result<(), PolicyError> {
        validate_policy_target(session_id, task_ref, version)?;
        let key = (task_ref.to_owned(), version);
        let session = self.sessions.entry(session_id.to_owned()).or_default();
        if !session.contains_key(&key) && session.len() >= MAX_GRANTS_PER_SESSION {
            return Err(PolicyError::SessionGrantLimit);
        }
        session.entry(key).or_default().insert(capability);
        Ok(())
    }

    /// Revokes one capability for an exact task reference and version. Returns
    /// whether a grant was removed. Revoking a missing grant is a no-op.
    pub fn revoke(
        &mut self,
        session_id: &str,
        task_ref: &str,
        version: u32,
        capability: Capability,
    ) -> Result<bool, PolicyError> {
        validate_policy_target(session_id, task_ref, version)?;
        let Some(session) = self.sessions.get_mut(session_id) else {
            return Ok(false);
        };
        let key = (task_ref.to_owned(), version);
        let Some(set) = session.get_mut(&key) else {
            return Ok(false);
        };
        let removed = set.remove(capability);
        if set.is_empty() {
            session.remove(&key);
        }
        let session_is_empty = session.is_empty();
        if session_is_empty {
            self.sessions.remove(session_id);
        }
        Ok(removed)
    }

    /// Checks one exact grant. Invalid identifiers or versions are denied.
    pub fn is_granted(
        &self,
        session_id: &str,
        task_ref: &str,
        version: u32,
        capability: Capability,
    ) -> bool {
        if validate_policy_target(session_id, task_ref, version).is_err() {
            return false;
        }
        self.sessions
            .get(session_id)
            .and_then(|session| session.get(&(task_ref.to_owned(), version)))
            .is_some_and(|set| set.contains(capability))
    }

    /// Iterates exact task references/versions holding a metadata grant for
    /// the session in deterministic key order. The session map is capped at
    /// [`MAX_GRANTS_PER_SESSION`] keys and this iterator never touches the
    /// catalog, so catalog entries without a grant are never observed.
    ///
    /// Callers must bound their scan (the list path uses
    /// [`MAX_LIST_GRANT_SCAN`]); this method never collects the grant set.
    fn metadata_grants_iter<'a>(
        &'a self,
        session_id: &'a str,
    ) -> impl Iterator<Item = &'a TaskKey> + 'a {
        self.sessions
            .get(session_id)
            .into_iter()
            .flat_map(|session| session.iter())
            .filter(|(_, set)| set.contains(Capability::Metadata))
            .map(|(key, _)| key)
    }
}

/// Error returned when a protocol session identifier is invalid.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionError {
    InvalidSessionId,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    AwaitingInitialize,
    AwaitingInitialized,
    Ready,
}

/// Canonical key for a valid request id: strings and integers are distinct
/// namespaces, and integers are normalized to one canonical value.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum RequestIdKey {
    String(String),
    Integer(i128),
}

enum ParsedRequestId {
    /// The `id` member is absent, so the message is a notification.
    Missing,
    Valid { value: Value, key: RequestIdKey },
    /// `null`, fractional/exponent numbers, booleans, objects, arrays, empty
    /// strings and strings longer than [`MAX_REQUEST_ID_BYTES`].
    Invalid,
}

fn parse_request_id(object: &Map<String, Value>) -> ParsedRequestId {
    let Some(value) = object.get("id") else {
        return ParsedRequestId::Missing;
    };
    match value {
        Value::String(text) => {
            if text.is_empty() || text.len() > MAX_REQUEST_ID_BYTES {
                ParsedRequestId::Invalid
            } else {
                ParsedRequestId::Valid {
                    value: value.clone(),
                    key: RequestIdKey::String(text.clone()),
                }
            }
        }
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                ParsedRequestId::Valid {
                    value: value.clone(),
                    key: RequestIdKey::Integer(i128::from(integer)),
                }
            } else if let Some(integer) = number.as_u64() {
                ParsedRequestId::Valid {
                    value: value.clone(),
                    key: RequestIdKey::Integer(i128::from(integer)),
                }
            } else {
                ParsedRequestId::Invalid
            }
        }
        _ => ParsedRequestId::Invalid,
    }
}

/// One MCP stdio connection state machine bound to a single session id.
///
/// The session itself stores no grants. Every `handle_line` call receives the
/// current [`GrantPolicy`] from the trusted host, so a revocation or grant
/// takes effect on the very next message. Request ids are single-use within a
/// session and tracked in a bounded set.
#[derive(Clone, Debug)]
pub struct ProtocolSession {
    session_id: String,
    phase: Phase,
    negotiated_protocol_version: Option<&'static str>,
    used_request_ids: BTreeSet<RequestIdKey>,
}

impl ProtocolSession {
    /// Creates a session in the pre-initialize state.
    pub fn new(session_id: &str) -> Result<Self, SessionError> {
        if !is_valid_session_id(session_id) {
            return Err(SessionError::InvalidSessionId);
        }
        Ok(Self {
            session_id: session_id.to_owned(),
            phase: Phase::AwaitingInitialize,
            negotiated_protocol_version: None,
            used_request_ids: BTreeSet::new(),
        })
    }

    /// Session identifier used to look up grants.
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Number of distinct valid request ids consumed by this session so far.
    pub fn used_request_id_count(&self) -> usize {
        self.used_request_ids.len()
    }

    /// Current lifecycle phase as a static token.
    pub fn phase(&self) -> &'static str {
        match self.phase {
            Phase::AwaitingInitialize => "awaiting_initialize",
            Phase::AwaitingInitialized => "awaiting_initialized",
            Phase::Ready => "ready",
        }
    }

    /// Protocol version selected during `initialize`, if any.
    pub fn negotiated_protocol_version(&self) -> Option<&'static str> {
        self.negotiated_protocol_version
    }

    /// Handles one raw protocol frame (line content without terminator) and
    /// returns at most one serialized JSON-RPC response line.
    ///
    /// Notifications return `None`. Invalid input never panics and never echoes
    /// the input bytes in the response. A raw slice larger than
    /// [`MAX_FRAME_BYTES`] is rejected immediately without parsing.
    pub fn handle_line(
        &mut self,
        raw: &[u8],
        policy: &GrantPolicy,
        catalog: &dyn TaskCatalogReader,
    ) -> Option<String> {
        if raw.len() > MAX_FRAME_BYTES {
            return Some(serialize_response(&frame_too_large_response()));
        }
        let Ok(text) = std::str::from_utf8(raw) else {
            return Some(serialize_response(&error_response(
                Value::Null,
                ERR_PARSE_ERROR,
                "parse error",
            )));
        };
        let Ok(value) = serde_json::from_str::<Value>(text) else {
            return Some(serialize_response(&error_response(
                Value::Null,
                ERR_PARSE_ERROR,
                "parse error",
            )));
        };
        self.handle_value(value, policy, catalog)
            .map(|response| serialize_response(&response))
    }

    /// Serves newline-delimited messages from `reader`, writing one JSON-RPC
    /// response line per applicable frame to `writer` and flushing after each
    /// line.
    ///
    /// Returns `Ok(())` on clean EOF. If a frame exceeds [`MAX_FRAME_BYTES`],
    /// one fixed `frame too large` error is written and the connection ends
    /// immediately: residual input is neither drained nor processed.
    pub fn serve_stdio<R: BufRead, W: Write>(
        &mut self,
        mut reader: R,
        writer: &mut W,
        policy: &GrantPolicy,
        catalog: &dyn TaskCatalogReader,
    ) -> io::Result<()> {
        loop {
            match read_bounded_frame(&mut reader)? {
                FrameRead::Eof => return Ok(()),
                FrameRead::TooLong => {
                    write_frame_too_large_error(writer)?;
                    return Ok(());
                }
                FrameRead::Line(raw) => {
                    if let Some(response) = self.handle_line(&raw, policy, catalog) {
                        write_json_line(writer, &response)?;
                    }
                }
            }
        }
    }

    fn handle_value(
        &mut self,
        value: Value,
        policy: &GrantPolicy,
        catalog: &dyn TaskCatalogReader,
    ) -> Option<Value> {
        let Some(object) = value.as_object() else {
            return Some(error_response(
                Value::Null,
                ERR_INVALID_REQUEST,
                "invalid request",
            ));
        };

        // Resolve the request id first. Missing id means notification; any
        // invalid id type/range yields id null and is never echoed or tracked.
        let id_field = object.get("id");
        let is_notification = id_field.is_none();
        let (id, id_key) = match parse_request_id(object) {
            ParsedRequestId::Missing => (Value::Null, None),
            ParsedRequestId::Invalid => {
                return Some(error_response(
                    Value::Null,
                    ERR_INVALID_REQUEST,
                    "invalid request",
                ));
            }
            ParsedRequestId::Valid { value, key } => (value, Some(key)),
        };

        // Every valid request id is single-use per session, including ids of
        // initialize, ping and requests that later fail validation. Duplicate,
        // exhausted and over-limit requests are rejected before any dispatch
        // or catalog access.
        if let Some(key) = id_key {
            if self.used_request_ids.contains(&key) {
                return Some(error_response(id, ERR_INVALID_REQUEST, "duplicate request id"));
            }
            if self.used_request_ids.len() >= MAX_TRACKED_REQUEST_IDS {
                return Some(error_response(
                    id,
                    ERR_INVALID_REQUEST,
                    "session request id limit reached; start a new session",
                ));
            }
            self.used_request_ids.insert(key);
        }

        let has_only_known_members = object
            .keys()
            .all(|key| matches!(key.as_str(), "jsonrpc" | "method" | "params" | "id"));
        let valid_method = matches!(
            object.get("method"),
            Some(Value::String(method))
                if !method.is_empty() && method.len() <= MAX_METHOD_NAME_BYTES
        );
        let valid_params_shape = match object.get("params") {
            None | Some(Value::Null) | Some(Value::Object(_)) | Some(Value::Array(_)) => true,
            Some(_) => false,
        };
        let valid_envelope = has_only_known_members
            && object.get("jsonrpc").and_then(Value::as_str) == Some("2.0")
            && valid_method
            && valid_params_shape;
        if !valid_envelope {
            return Some(error_response(
                if is_notification { Value::Null } else { id },
                ERR_INVALID_REQUEST,
                "invalid request",
            ));
        }

        let method = object
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let params = object.get("params");

        if is_notification {
            if method == "notifications/initialized"
                && params_are_empty_or_absent(params)
                && self.phase == Phase::AwaitingInitialized
            {
                self.phase = Phase::Ready;
            }
            return None;
        }

        match method {
            "initialize" => Some(self.handle_initialize(id, params)),
            "ping" => {
                if params_are_empty_or_absent(params) {
                    Some(result_response(id, json!({})))
                } else {
                    Some(error_response(id, ERR_INVALID_PARAMS, "invalid params"))
                }
            }
            "tools/list" => {
                if self.phase != Phase::Ready {
                    return Some(error_response(
                        id,
                        ERR_NOT_INITIALIZED,
                        "not initialized",
                    ));
                }
                if !params_are_empty_or_absent(params) {
                    return Some(error_response(id, ERR_INVALID_PARAMS, "invalid params"));
                }
                Some(result_response(id, json!({ "tools": tool_definitions() })))
            }
            "tools/call" => {
                if self.phase != Phase::Ready {
                    return Some(error_response(
                        id,
                        ERR_NOT_INITIALIZED,
                        "not initialized",
                    ));
                }
                Some(self.handle_tools_call(id, params, policy, catalog))
            }
            "notifications/initialized" => {
                Some(error_response(id, ERR_INVALID_REQUEST, "invalid request"))
            }
            _ => Some(error_response(id, ERR_METHOD_NOT_FOUND, "method not found")),
        }
    }

    fn handle_initialize(&mut self, id: Value, params: Option<&Value>) -> Value {
        if self.phase != Phase::AwaitingInitialize {
            return error_response(id, ERR_INVALID_REQUEST, "already initialized");
        }
        let Some(Value::Object(params)) = params else {
            return error_response(id, ERR_INVALID_PARAMS, "invalid params");
        };
        if params
            .keys()
            .any(|key| !matches!(key.as_str(), "protocolVersion" | "capabilities" | "clientInfo"))
        {
            return error_response(id, ERR_INVALID_PARAMS, "invalid params");
        }
        let Some(requested_version) = params.get("protocolVersion").and_then(Value::as_str) else {
            return error_response(id, ERR_INVALID_PARAMS, "invalid params");
        };
        if requested_version.is_empty()
            || requested_version.len() > MAX_PROTOCOL_VERSION_TEXT_BYTES
        {
            return error_response(id, ERR_INVALID_PARAMS, "invalid params");
        }
        let Some(Value::Object(_)) = params.get("capabilities") else {
            return error_response(id, ERR_INVALID_PARAMS, "invalid params");
        };
        let Some(Value::Object(client_info)) = params.get("clientInfo") else {
            return error_response(id, ERR_INVALID_PARAMS, "invalid params");
        };
        let valid_client_info = matches!(
            (
                client_info.get("name").and_then(Value::as_str),
                client_info.get("version").and_then(Value::as_str)
            ),
            (Some(name), Some(version))
                if !name.is_empty()
                    && name.len() <= MAX_CLIENT_INFO_BYTES
                    && !version.is_empty()
                    && version.len() <= MAX_CLIENT_INFO_BYTES
        );
        if !valid_client_info {
            return error_response(id, ERR_INVALID_PARAMS, "invalid params");
        }

        let selected_version: &'static str = match requested_version {
            PROTOCOL_VERSION_2025_06_18 => PROTOCOL_VERSION_2025_06_18,
            PROTOCOL_VERSION_2024_11_05 => PROTOCOL_VERSION_2024_11_05,
            _ => LATEST_PROTOCOL_VERSION,
        };
        self.phase = Phase::AwaitingInitialized;
        self.negotiated_protocol_version = Some(selected_version);
        result_response(
            id,
            json!({
                "protocolVersion": selected_version,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": SERVER_NAME, "version": SERVER_VERSION }
            }),
        )
    }

    fn handle_tools_call(
        &self,
        id: Value,
        params: Option<&Value>,
        policy: &GrantPolicy,
        catalog: &dyn TaskCatalogReader,
    ) -> Value {
        let Some(Value::Object(params)) = params else {
            return error_response(id, ERR_INVALID_PARAMS, "invalid params");
        };
        if params
            .keys()
            .any(|key| !matches!(key.as_str(), "name" | "arguments"))
        {
            return error_response(id, ERR_INVALID_PARAMS, "invalid params");
        }
        let Some(name) = params.get("name").and_then(Value::as_str) else {
            return error_response(id, ERR_INVALID_PARAMS, "invalid params");
        };
        let empty_arguments = Map::new();
        let arguments = match params.get("arguments") {
            None => &empty_arguments,
            Some(Value::Object(arguments)) => arguments,
            Some(_) => return error_response(id, ERR_INVALID_PARAMS, "invalid params"),
        };

        match name {
            TOOL_LIST_AUTHORIZED_TASKS => {
                let Ok(limit) = validate_list_arguments(arguments) else {
                    return error_response(id, ERR_INVALID_PARAMS, "invalid arguments");
                };
                let payload = self.list_authorized_tasks(policy, catalog, limit);
                tool_success_response(id, payload)
            }
            TOOL_GET_TASK_STATUS => {
                let Ok((task_ref, version)) = validate_status_arguments(arguments) else {
                    return error_response(id, ERR_INVALID_PARAMS, "invalid arguments");
                };
                match self.get_task_status(policy, catalog, &task_ref, version) {
                    Some(status) => tool_success_response(
                        id,
                        json!({
                            "task_ref": task_ref,
                            "version": version,
                            "status": status.as_str()
                        }),
                    ),
                    None => error_response(id, ERR_TASK_UNAVAILABLE, TASK_UNAVAILABLE_MESSAGE),
                }
            }
            _ => error_response(id, ERR_INVALID_PARAMS, "unknown tool"),
        }
    }

    fn list_authorized_tasks(
        &self,
        policy: &GrantPolicy,
        catalog: &dyn TaskCatalogReader,
        limit: usize,
    ) -> Value {
        let mut tasks: Vec<Value> = Vec::new();
        let mut truncated = false;
        // Iterate granted metadata keys lazily and bound the scan. The grant
        // store is itself capped per session, so stale grants cannot cause an
        // unbounded scan or unbounded catalog reads.
        for (task_ref, version) in policy
            .metadata_grants_iter(&self.session_id)
            .take(MAX_LIST_GRANT_SCAN)
        {
            let version = *version;
            if !is_valid_task_ref(task_ref) || !is_valid_version(version) {
                continue;
            }
            let Some(record) = catalog.read_metadata(task_ref, version) else {
                continue;
            };
            if record.task_ref != task_ref.as_str() || record.version != version {
                continue;
            }
            if tasks.len() >= limit {
                truncated = true;
                break;
            }
            let mut capabilities = vec![json!("metadata")];
            if policy.is_granted(&self.session_id, task_ref, version, Capability::Status) {
                capabilities.push(json!("status"));
            }
            tasks.push(json!({
                "task_ref": task_ref,
                "version": version,
                "kind": record.kind.as_str(),
                "capabilities": capabilities
            }));
        }
        json!({ "tasks": tasks, "truncated": truncated })
    }

    fn get_task_status(
        &self,
        policy: &GrantPolicy,
        catalog: &dyn TaskCatalogReader,
        task_ref: &str,
        version: u32,
    ) -> Option<TaskStatus> {
        if !is_valid_task_ref(task_ref) || !is_valid_version(version) {
            return None;
        }
        if !policy.is_granted(&self.session_id, task_ref, version, Capability::Status) {
            return None;
        }
        // A catalog record must be bound to the exact requested task_ref and
        // version; a mismatched binding is denied exactly like no grant.
        catalog.read_status(task_ref, version).and_then(|record| {
            if record.task_ref == task_ref && record.version == version {
                Some(record.status)
            } else {
                None
            }
        })
    }
}

fn params_are_empty_or_absent(params: Option<&Value>) -> bool {
    match params {
        None | Some(Value::Null) => true,
        Some(Value::Object(map)) => map.is_empty(),
        _ => false,
    }
}

fn validate_list_arguments(arguments: &Map<String, Value>) -> Result<usize, ()> {
    if arguments.keys().any(|key| key.as_str() != "limit") {
        return Err(());
    }
    match arguments.get("limit") {
        None => Ok(DEFAULT_LIST_LIMIT),
        Some(value) => {
            let limit = value.as_u64().ok_or(())?;
            if limit == 0 || limit > MAX_LIST_LIMIT as u64 {
                return Err(());
            }
            Ok(limit as usize)
        }
    }
}

fn validate_status_arguments(arguments: &Map<String, Value>) -> Result<(String, u32), ()> {
    if arguments.len() != 2
        || arguments
            .keys()
            .any(|key| key.as_str() != "task_ref" && key.as_str() != "version")
    {
        return Err(());
    }
    let task_ref = arguments
        .get("task_ref")
        .and_then(Value::as_str)
        .ok_or(())?;
    if !is_valid_task_ref(task_ref) {
        return Err(());
    }
    let version = arguments
        .get("version")
        .and_then(Value::as_u64)
        .ok_or(())?;
    if version == 0 || version > MAX_TASK_VERSION as u64 {
        return Err(());
    }
    Ok((task_ref.to_owned(), version as u32))
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": TOOL_LIST_AUTHORIZED_TASKS,
            "description": "List opaque task references explicitly granted to this session. Returns an empty list when nothing is granted.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": MAX_LIST_LIMIT
                    }
                },
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        },
        {
            "name": TOOL_GET_TASK_STATUS,
            "description": "Return the predefined status of one explicitly granted task version. The status capability must be granted for the exact task reference and version.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task_ref": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": MAX_TASK_REF_BYTES,
                        "pattern": "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$"
                    },
                    "version": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": MAX_TASK_VERSION
                    }
                },
                "required": ["task_ref", "version"],
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }
    ])
}

fn result_response(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    })
}

fn error_response(id: Value, code: i64, message: &'static str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message
        }
    })
}

fn tool_success_response(id: Value, payload: Value) -> Value {
    let text = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_owned());
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "content": [{ "type": "text", "text": text }],
            "structuredContent": payload,
            "isError": false
        }
    })
}

fn frame_too_large_response() -> Value {
    error_response(Value::Null, ERR_INVALID_REQUEST, "frame too large")
}

fn serialize_response(response: &Value) -> String {
    serde_json::to_string(response).unwrap_or_else(|_| {
        r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"internal error"}}"#
            .to_owned()
    })
}

fn write_json_line<W: Write>(writer: &mut W, line: &str) -> io::Result<()> {
    writer.write_all(line.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

/// Serializes the fixed oversized-frame error line shared by stdio loops.
pub fn frame_too_large_response_line() -> String {
    serialize_response(&frame_too_large_response())
}

/// Writes the fixed oversized-frame error line and flushes it.
pub fn write_frame_too_large_error<W: Write>(writer: &mut W) -> io::Result<()> {
    write_json_line(writer, &frame_too_large_response_line())
}

/// Result of reading one bounded frame from a buffered byte stream.
#[derive(Debug, PartialEq, Eq)]
pub enum FrameRead {
    /// One complete line, with `\n` and an optional preceding `\r` removed.
    Line(Vec<u8>),
    /// The frame exceeded [`MAX_FRAME_BYTES`]. Returned immediately without
    /// consuming the overflowing chunk or draining the rest of the line.
    TooLong,
    /// Clean end of stream.
    Eof,
}

/// Reads one newline-terminated frame without ever retaining more than
/// [`MAX_FRAME_BYTES`] bytes.
///
/// As soon as the next chunk would push the frame past the limit, this returns
/// [`FrameRead::TooLong`] immediately without consuming that chunk or waiting
/// for a newline/EOF. The connection owner (`serve_stdio`) is expected to emit
/// one fixed error and end the connection instead of draining residual input.
pub fn read_bounded_frame<R: BufRead>(reader: &mut R) -> io::Result<FrameRead> {
    let mut buffer: Vec<u8> = Vec::new();
    let mut saw_bytes = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if !saw_bytes {
                return Ok(FrameRead::Eof);
            }
            if buffer.last() == Some(&b'\r') {
                buffer.pop();
            }
            return Ok(FrameRead::Line(buffer));
        }
        saw_bytes = true;

        if let Some(newline_pos) = available.iter().position(|byte| *byte == b'\n') {
            if buffer.len().saturating_add(newline_pos) > MAX_FRAME_BYTES {
                return Ok(FrameRead::TooLong);
            }
            buffer.extend_from_slice(&available[..newline_pos]);
            reader.consume(newline_pos + 1);
            if buffer.last() == Some(&b'\r') {
                buffer.pop();
            }
            return Ok(FrameRead::Line(buffer));
        }

        let chunk_len = available.len();
        if buffer.len().saturating_add(chunk_len) > MAX_FRAME_BYTES {
            return Ok(FrameRead::TooLong);
        }
        buffer.extend_from_slice(available);
        reader.consume(chunk_len);
    }
}