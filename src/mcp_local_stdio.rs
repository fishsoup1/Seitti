//! Productized local read-only MCP stdio adapter for CR-M02-B1.
//!
//! Scope:
//! - Reuses the M01 JSON-RPC protocol kernel (`ProtocolSession`, bounded frame
//!   reader, `GrantPolicy`, `TaskCatalogReader`, exact two tools) and the
//!   M02-A local read-only grant kernel (`LocalGrantService::open_for_token`).
//! - Reads `OPENSILK_MCP_TOKEN` only from the process environment; never from
//!   argv, JSON, files, or logs.
//! - Resolves the app-local root on Windows only from the OS trusted known
//!   folder (`SHGetKnownFolderPath(FOLDERID_LocalAppData)` +
//!   `local.opensilk.workbench`). Non-Windows and failures default-deny.
//! - Opens a fresh token-only grant handle for every protocol frame and builds
//!   a minimal in-memory M01 policy from that handle's immutable claim.
//! - Catalog metadata/status reads execute fresh M02-A scoped queries and
//!   strictly verify that returned alias/version match the claim and request.
//! - Before writing any response line, refuses to echo the non-empty process
//!   token anywhere in the serialized JSON; if detected it replaces the line
//!   with a fixed `invalid request` / `id:null` frame and ends the connection.
//!
//! No extra tools, network access, global authorization, file/record/log access
//! or external path/owner/run input exist here. This is not an OS sandbox and
//! still relies on the M02-A local authorization gate.

use crate::mcp_local_grants::{
    GrantClaim, LocalGrantService, RunState, Scope, TokenAuthorizedService, KIND_ORDINARY_RUN,
};
use crate::mcp_task_query::{
    read_bounded_frame, write_frame_too_large_error, Capability, CatalogStatus, CatalogTask,
    FrameRead, GrantPolicy, ProtocolSession, TaskCatalogReader, TaskKind, TaskStatus,
};
use serde_json::Value;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

/// Process-environment variable holding the local bearer token.
pub const TOKEN_ENV: &str = "OPENSILK_MCP_TOKEN";
/// Fixed app-local subdirectory under the OS LocalAppData known folder.
pub const APP_LOCAL_DIR_NAME: &str = "local.opensilk.workbench";
/// Fixed session identifier used by the product stdio server process.
pub const PRODUCT_SESSION_ID: &str = "opensilk-local-stdio";

/// Fixed replacement line used if any serialized response would contain the
/// non-empty process token (for example, a malicious client placing the token
/// in its own JSON-RPC request id).
const FIXED_INVALID_REQUEST_LINE: &str =
    r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"invalid request"}}"#;

/// Resolves the trusted app-local root from the OS known folder.
///
/// On Windows this calls `SHGetKnownFolderPath(FOLDERID_LocalAppData)` and
/// appends `local.opensilk.workbench`; it does not read `LOCALAPPDATA`, `TEMP`
/// or any argv path and does not create directories. On non-Windows systems or
/// on any error it returns `None`, which makes every token access default-deny.
pub fn trusted_app_local_root() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        known_local_app_data_root()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[cfg(windows)]
fn known_local_app_data_root() -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::ptr;
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath};

    let mut raw: *mut u16 = ptr::null_mut();
    let result = unsafe {
        SHGetKnownFolderPath(
            &FOLDERID_LocalAppData,
            0,
            ptr::null_mut(),
            &mut raw,
        )
    };
    if result < 0 {
        if !raw.is_null() {
            unsafe { CoTaskMemFree(raw as *const core::ffi::c_void) };
        }
        return None;
    }
    if raw.is_null() {
        return None;
    }

    // Bound the UTF-16 scan while looking for the OS-provided NUL terminator.
    const MAX_UTF16_UNITS: usize = 32_768;
    let mut len = 0usize;
    while len < MAX_UTF16_UNITS {
        if unsafe { *raw.add(len) } == 0 {
            break;
        }
        len += 1;
    }
    let resolved = if len > 0 && len < MAX_UTF16_UNITS {
        let units = unsafe { std::slice::from_raw_parts(raw, len) };
        let path = PathBuf::from(OsString::from_wide(units));
        if path.is_absolute() && path.components().next().is_some() {
            Some(path.join(APP_LOCAL_DIR_NAME))
        } else {
            None
        }
    } else {
        None
    };
    unsafe { CoTaskMemFree(raw as *const core::ffi::c_void) };
    resolved
}

/// Runs the production stdio server over stdin/stdout using only the OS known
/// folder for the app-local root. No paths or tokens are read from argv.
pub fn run_stdio() -> io::Result<()> {
    let app_root = trusted_app_local_root();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let reader = stdin.lock();
    let mut writer = stdout.lock();
    let result = serve_stdio_with_root(reader, &mut writer, app_root.as_deref());
    let _ = writer.flush();
    result
}

/// Trusted host entry for serving newline-delimited JSON-RPC over provided
/// streams with an already-resolved app-local root. The production CLI passes
/// only [`trusted_app_local_root()`]; the isolated test fixture binary passes
/// its trusted temporary fixture root. There is no wire/argv/env path input.
pub fn serve_stdio_with_root<R: BufRead, W: Write>(
    mut reader: R,
    writer: &mut W,
    app_root: Option<&Path>,
) -> io::Result<()> {
    let mut session = ProtocolSession::new(PRODUCT_SESSION_ID).map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidInput, "stdio session unavailable")
    })?;

    loop {
        match read_bounded_frame(&mut reader)? {
            FrameRead::Eof => return Ok(()),
            FrameRead::TooLong => {
                write_frame_too_large_error(writer)?;
                return Ok(());
            }
            FrameRead::Line(raw) => {
                let token = read_env_token();
                let frame = FrameAccess::new(app_root, token);
                let catalog = ProductCatalog::new(frame.service(), frame.claim());
                if let Some(response) = session.handle_line(&raw, frame.policy(), &catalog) {
                    if response_contains_secret(&response, frame.secret_token()) {
                        write_fixed_invalid_request(writer)?;
                        return Ok(());
                    }
                    write_json_line(writer, &response)?;
                }
            }
        }
    }
}

fn read_env_token() -> Option<String> {
    std::env::var_os(TOKEN_ENV)
        .and_then(|value| value.into_string().ok())
        .filter(|value| !value.is_empty())
}

/// Per-frame grant state: one fresh token-only M02-A service and the minimal
/// M01 policy built only from its immutable claim.
struct FrameAccess {
    token: Option<String>,
    service: Option<TokenAuthorizedService>,
    claim: Option<GrantClaim>,
    policy: GrantPolicy,
}

impl FrameAccess {
    fn new(app_root: Option<&Path>, token: Option<String>) -> Self {
        let service = match (app_root, token.as_deref()) {
            (Some(root), Some(value)) => LocalGrantService::open_for_token(root, value).ok(),
            _ => None,
        };
        let claim = service.as_ref().map(TokenAuthorizedService::claim);
        let mut policy = GrantPolicy::new();
        if let Some(claim) = claim.as_ref() {
            let mut valid = true;
            let mut any_scope = false;
            for scope in &claim.scopes {
                let capability = match scope {
                    Scope::Metadata => Capability::Metadata,
                    Scope::Status => Capability::Status,
                };
                if policy
                    .grant(PRODUCT_SESSION_ID, &claim.task_ref, claim.version, capability)
                    .is_err()
                {
                    valid = false;
                    break;
                }
                any_scope = true;
            }
            if !valid || !any_scope {
                policy = GrantPolicy::new();
            }
        }
        Self {
            token,
            service,
            claim,
            policy,
        }
    }

    fn service(&self) -> Option<&TokenAuthorizedService> {
        self.service.as_ref()
    }

    fn claim(&self) -> Option<&GrantClaim> {
        self.claim.as_ref()
    }

    fn policy(&self) -> &GrantPolicy {
        &self.policy
    }

    fn secret_token(&self) -> Option<&str> {
        self.token.as_deref()
    }
}

/// Catalog adapter that only performs fresh M02-A scoped queries for the exact
/// alias/version bound to the grant claim.
struct ProductCatalog<'a> {
    service: Option<&'a TokenAuthorizedService>,
    claim: Option<&'a GrantClaim>,
}

impl<'a> ProductCatalog<'a> {
    fn new(
        service: Option<&'a TokenAuthorizedService>,
        claim: Option<&'a GrantClaim>,
    ) -> Self {
        Self { service, claim }
    }
}

impl TaskCatalogReader for ProductCatalog<'_> {
    fn read_metadata(&self, task_ref: &str, version: u32) -> Option<CatalogTask> {
        let service = self.service?;
        let claim = self.claim?;
        if claim.task_ref != task_ref || claim.version != version {
            return None;
        }
        let metadata = service.query_metadata().ok()?;
        if metadata.task_ref != task_ref
            || metadata.version != version
            || metadata.task_ref != claim.task_ref
            || metadata.version != claim.version
            || metadata.kind != KIND_ORDINARY_RUN
        {
            return None;
        }
        Some(CatalogTask {
            task_ref: metadata.task_ref,
            version: metadata.version,
            kind: TaskKind::OrdinaryRun,
        })
    }

    fn read_status(&self, task_ref: &str, version: u32) -> Option<CatalogStatus> {
        let service = self.service?;
        let claim = self.claim?;
        if claim.task_ref != task_ref || claim.version != version {
            return None;
        }
        let status = service.query_status().ok()?;
        if status.task_ref != task_ref
            || status.version != version
            || status.task_ref != claim.task_ref
            || status.version != claim.version
        {
            return None;
        }
        Some(CatalogStatus {
            task_ref: status.task_ref,
            version: status.version,
            status: map_run_state(status.state),
        })
    }
}

fn map_run_state(state: RunState) -> TaskStatus {
    match state {
        RunState::Draft => TaskStatus::Draft,
        RunState::Pending => TaskStatus::Pending,
        RunState::Running => TaskStatus::Running,
        RunState::Paused => TaskStatus::Paused,
        RunState::Completed => TaskStatus::Completed,
        RunState::Failed => TaskStatus::Failed,
        RunState::Blocked => TaskStatus::Blocked,
        RunState::Stopped => TaskStatus::Stopped,
    }
}

fn response_contains_secret(response: &str, secret: Option<&str>) -> bool {
    let Some(secret) = secret.filter(|value| !value.is_empty()) else {
        return false;
    };
    if response.contains(secret) {
        return true;
    }
    if let Ok(value) = serde_json::from_str::<Value>(response) {
        if json_contains_secret(&value, secret) {
            return true;
        }
    }
    if let Ok(encoded) = serde_json::to_string(secret) {
        if encoded.len() >= 2 {
            let escaped = &encoded[1..encoded.len() - 1];
            if !escaped.is_empty() && response.contains(escaped) {
                return true;
            }
        }
    }
    false
}

fn json_contains_secret(value: &Value, secret: &str) -> bool {
    match value {
        Value::String(text) => text.contains(secret),
        Value::Array(items) => items.iter().any(|item| json_contains_secret(item, secret)),
        Value::Object(map) => map
            .iter()
            .any(|(key, value)| key.contains(secret) || json_contains_secret(value, secret)),
        _ => false,
    }
}

fn write_fixed_invalid_request<W: Write>(writer: &mut W) -> io::Result<()> {
    writer.write_all(FIXED_INVALID_REQUEST_LINE.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn write_json_line<W: Write>(writer: &mut W, line: &str) -> io::Result<()> {
    writer.write_all(line.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}