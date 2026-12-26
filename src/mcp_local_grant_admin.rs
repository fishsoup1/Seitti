//! Trusted native authorization transaction for the local read-only MCP grant
//! kernel (CR-M02-B2). Frontend input is limited to one strict whitelisted JSON
//! request; paths, workspace binding and clock always come from trusted host
//! code. The production command supplies the real native Windows confirmation
//! dialog; fixture tests may inject a trusted in-process confirmer directly.

use opensilk::mcp_local_grants::{
    Clock, GrantError, IssuedGrantReceipt, LocalGrantService, PreparedSnapshot, Scope,
    SelectedGrantSummary, SystemClock,
};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};

pub const COMPANION_CLI_FILE_NAME: &str = "opensilk-cli.exe";
const PROMPT_GATE_BUSY: &str = "grant-approval-busy";

/// True only when the filename marker exists as a plain file in `dir`.
/// This is a conservative availability hint, never a claim that the companion
/// is installed, reachable, or running.
pub fn companion_cli_available_in(dir: &Path) -> bool {
    dir.join(COMPANION_CLI_FILE_NAME).is_file()
}

/// Trusted context assembled by the native command from `OrdinaryProject.store`
/// and the existing window workspace. Never reachable from frontend JSON.
pub struct GrantAdminContext {
    app_local_root: PathBuf,
    workspace_db: PathBuf,
    companion_cli_available: bool,
    clock: Arc<dyn Clock>,
}

impl GrantAdminContext {
    pub fn new(app_local_root: PathBuf, workspace_db: PathBuf, companion_cli_available: bool) -> Self {
        Self {
            app_local_root,
            workspace_db,
            companion_cli_available,
            clock: Arc::new(SystemClock),
        }
    }

    /// Trusted test/fixture clock injection. Production uses `SystemClock`.
    pub fn with_clock(
        app_local_root: PathBuf,
        workspace_db: PathBuf,
        companion_cli_available: bool,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self {
            app_local_root,
            workspace_db,
            companion_cli_available,
            clock,
        }
    }

    fn open(&self) -> Result<LocalGrantService, String> {
        LocalGrantService::open_with_clock(&self.app_local_root, &self.workspace_db, self.clock.clone())
            .map_err(grant_error_code)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantApprovalDecision {
    Approved,
    Declined,
}

/// Production implementation is the real Windows `MessageBoxW` confirmation
/// dialog supplied by the thin Tauri command module. No approval callback is
/// accepted from the frontend.
pub trait GrantApprovalConfirmer: Sync {
    fn confirm(&self, prompt: &GrantApprovalPrompt) -> GrantApprovalDecision;
}

pub const NATIVE_CONFIRM_TITLE: &str = "确认仅本次运行的外部只读授权";

/// Real native Windows approval dialog. Default button is No
/// (`MB_DEFBUTTON2`), Cancel and the close button are available, and only the
/// explicit Yes button (`IDYES`) is Approved. Missing/invalid parent HWND,
/// dialog errors, No, Cancel, close (X) and non-Windows builds all decline.
pub fn confirm_message_box_with_parent(
    parent: *mut std::ffi::c_void,
    prompt: &GrantApprovalPrompt,
) -> GrantApprovalDecision {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            IDYES, IsWindow, MB_DEFBUTTON2, MB_ICONWARNING, MB_YESNOCANCEL, MessageBoxW,
        };
        if parent.is_null() || unsafe { IsWindow(parent) } == 0 {
            return GrantApprovalDecision::Declined;
        }
        let text: Vec<u16> = prompt
            .description()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let title: Vec<u16> = NATIVE_CONFIRM_TITLE
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let flags = MB_YESNOCANCEL | MB_DEFBUTTON2 | MB_ICONWARNING;
        let result = unsafe { MessageBoxW(parent, text.as_ptr(), title.as_ptr(), flags) };
        if result == IDYES {
            GrantApprovalDecision::Approved
        } else {
            GrantApprovalDecision::Declined
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (parent, prompt);
        GrantApprovalDecision::Declined
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrantApprovalPrompt {
    pub short_run_id: String,
    pub scopes: Vec<Scope>,
    pub scopes_text: String,
    pub ttl_wire: &'static str,
    pub ttl_label: &'static str,
    pub ttl_secs: u64,
}

impl GrantApprovalPrompt {
    fn new(run_id: &str, scopes: &[Scope], ttl: GrantTtl) -> Self {
        Self {
            short_run_id: run_id.chars().take(8).collect(),
            scopes: scopes.to_vec(),
            scopes_text: scopes_chinese(scopes),
            ttl_wire: ttl.wire,
            ttl_label: ttl.label,
            ttl_secs: ttl.secs,
        }
    }

    pub fn description(&self) -> String {
        format!(
            "仅为选定的这一次普通运行快照授权外部本机只读 MCP 访问\n\n\
             选定运行短 ID：{short}\n\
             授权范围：{scopes}\n\
             授权期限：{ttl_label}（{ttl_secs} 秒，自签发起算，到期自动失效）\n\n\
             这是仅针对当前这次冻结运行 ID 及当前源版本快照的授权：暂停后恢复同一运行且源版本未改变时，只要授权未过期、未被撤销，仍可读取；不包含后续运行、恢复为另一新运行或重新运行，任何新的运行（即使使用相同规则或任务配置）都不会自动获得授权；过期或被撤销后立即失效，不是全局授权。\n\
             仅按上方列出的已授权范围提供对应只读信息（未列出的范围不支持）；不包含采集数据行、原始日志、文件读取、任务启动/停止、采集执行、网络访问、账号、密钥或本机路径；不会自动配置外部客户端（用户可核对后手动复制本机配置），也不会自动写入客户端。\n\
             外部本机客户端获得元数据或状态后，可能按其自身设置发送给模型；仅在你信任该客户端并核对运行短 ID 与授权范围后才授权。\n\
             点击“是 / Yes”才会签发一次性凭据；点击“否 / No”、取消、关闭对话框、窗口失活或工作区改变都不会签发任何凭据。",
            short = self.short_run_id,
            scopes = self.scopes_text,
            ttl_label = self.ttl_label,
            ttl_secs = self.ttl_secs,
        )
    }
}

fn scopes_chinese(scopes: &[Scope]) -> String {
    scopes
        .iter()
        .map(|scope| match scope {
            Scope::Metadata => "去敏元数据（仅任务别名、版本与任务类型）",
            Scope::Status => "运行状态（仅当前阶段；不含数据行、原始日志或采集内容）",
        })
        .collect::<Vec<_>>()
        .join("；")
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct GrantTtl {
    wire: &'static str,
    label: &'static str,
    secs: u64,
}

impl GrantTtl {
    const H1: Self = Self { wire: "1h", label: "1 小时", secs: 3600 };
    const H24: Self = Self { wire: "24h", label: "24 小时", secs: 86_400 };
    const D7: Self = Self { wire: "7d", label: "7 天", secs: 604_800 };

    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "1h" => Ok(Self::H1),
            "24h" => Ok(Self::H24),
            "7d" => Ok(Self::D7),
            _ => Err("invalid-argument".into()),
        }
    }
}

enum GrantRequest {
    List {
        owner: String,
        run_id: String,
    },
    Issue {
        owner: String,
        run_id: String,
        scopes: Vec<Scope>,
        ttl: GrantTtl,
    },
    Revoke {
        owner: String,
        run_id: String,
        grant_id: String,
    },
}

fn invalid_request() -> String {
    "invalid-request".into()
}

fn exact_keys(object: &Map<String, Value>, allowed: &[&str]) -> Result<(), String> {
    if object.len() != allowed.len() || allowed.iter().any(|key| !object.contains_key(*key)) {
        return Err(invalid_request());
    }
    Ok(())
}

fn required_string(object: &Map<String, Value>, key: &str) -> Result<String, String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(invalid_request)
}

fn required_bool(object: &Map<String, Value>, key: &str) -> Result<bool, String> {
    object
        .get(key)
        .and_then(Value::as_bool)
        .ok_or_else(invalid_request)
}

fn parse_request(request: &Value) -> Result<GrantRequest, String> {
    let object = request.as_object().ok_or_else(invalid_request)?;
    let action = object
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(invalid_request)?;
    match action {
        "list" => {
            exact_keys(object, &["action", "owner", "runId"])?;
            Ok(GrantRequest::List {
                owner: required_string(object, "owner")?,
                run_id: required_string(object, "runId")?,
            })
        }
        "issue" => {
            let has_ttl = object.contains_key("ttl");
            if has_ttl {
                exact_keys(object, &["action", "owner", "runId", "metadata", "status", "ttl"])?;
            } else {
                exact_keys(object, &["action", "owner", "runId", "metadata", "status"])?;
            }
            let metadata = required_bool(object, "metadata")?;
            let status = required_bool(object, "status")?;
            let ttl = match object.get("ttl") {
                None => GrantTtl::H24,
                Some(Value::String(value)) => GrantTtl::parse(value)?,
                Some(_) => return Err("invalid-argument".into()),
            };
            let mut scopes = Vec::with_capacity(2);
            if metadata {
                scopes.push(Scope::Metadata);
            }
            if status {
                scopes.push(Scope::Status);
            }
            if scopes.is_empty() {
                return Err("invalid-argument".into());
            }
            Ok(GrantRequest::Issue {
                owner: required_string(object, "owner")?,
                run_id: required_string(object, "runId")?,
                scopes,
                ttl,
            })
        }
        "revoke" => {
            exact_keys(object, &["action", "owner", "runId", "grantId"])?;
            Ok(GrantRequest::Revoke {
                owner: required_string(object, "owner")?,
                run_id: required_string(object, "runId")?,
                grant_id: required_string(object, "grantId")?,
            })
        }
        _ => Err(invalid_request()),
    }
}

fn grant_error_code(error: GrantError) -> String {
    match error {
        GrantError::InvalidPath | GrantError::SourceUnavailable | GrantError::Unavailable => {
            "source-unavailable".into()
        }
        other => other.code().to_owned(),
    }
}

static ISSUE_PROMPT_GATE: Mutex<()> = Mutex::new(());

struct PromptGateGuard {
    _guard: MutexGuard<'static, ()>,
}

impl Drop for PromptGateGuard {
    fn drop(&mut self) {
        // MutexGuard releases the gate, including on early return or panic.
    }
}

fn acquire_issue_gate() -> Result<PromptGateGuard, String> {
    match ISSUE_PROMPT_GATE.try_lock() {
        Ok(guard) => Ok(PromptGateGuard { _guard: guard }),
        Err(TryLockError::Poisoned(poisoned)) => {
            Ok(PromptGateGuard { _guard: poisoned.into_inner() })
        }
        Err(TryLockError::WouldBlock) => Err(PROMPT_GATE_BUSY.into()),
    }
}

fn reject_prepared(
    service: &LocalGrantService,
    prepared: &mut PreparedSnapshot,
    scopes: &[Scope],
    ttl: GrantTtl,
) {
    let _ = service.activate(prepared, false, scopes, Some(ttl.secs));
    prepared.cancel();
}

fn selected_scopes(row: &SelectedGrantSummary) -> Vec<Scope> {
    let mut scopes = Vec::with_capacity(2);
    if row.can_metadata {
        scopes.push(Scope::Metadata);
    }
    if row.can_status {
        scopes.push(Scope::Status);
    }
    scopes
}

fn scope_wire(scopes: &[Scope]) -> Vec<&'static str> {
    scopes.iter().map(|scope| scope.as_str()).collect()
}

fn selected_grant_json(row: SelectedGrantSummary) -> Value {
    let scopes = scope_wire(&selected_scopes(&row));
    json!({
        "grantId": row.grant_id,
        "taskRef": row.task_ref,
        "version": row.version,
        "scopes": scopes,
        "createdAt": row.created_at,
        "expiresAt": row.expires_at,
        "timeValid": row.time_valid,
    })
}

fn issued_json(receipt: IssuedGrantReceipt) -> Value {
    let scopes = scope_wire(&receipt.scopes);
    let token = receipt.token().to_owned();
    json!({
        "issued": {
            "grantId": receipt.grant_id,
            "receiptId": receipt.receipt_id,
            "taskRef": receipt.task_ref,
            "version": receipt.version,
            "kind": receipt.kind,
            "scopes": scopes,
            "expiresAt": receipt.expires_at,
            "token": token,
        }
    })
}

/// Single strict native admin entry. Errors are static codes with no paths,
/// owner/spec/row content, tokens or hashes. Token material is present only in
/// the successful issue response returned once to the trusted caller.
pub fn handle_grant_action(
    request: &Value,
    context: &GrantAdminContext,
    confirmer: &dyn GrantApprovalConfirmer,
    host_recheck: &mut dyn FnMut() -> Result<(), String>,
) -> Result<Value, String> {
    match parse_request(request)? {
        GrantRequest::List { owner, run_id } => {
            host_recheck()?;
            let service = context.open()?;
            let rows = service
                .list_selected_grants(&owner, &run_id)
                .map_err(grant_error_code)?;
            let grants = rows
                .into_iter()
                .map(selected_grant_json)
                .collect::<Vec<Value>>();
            Ok(json!({
                "grants": grants,
                "companionCliAvailable": context.companion_cli_available,
            }))
        }
        GrantRequest::Revoke {
            owner,
            run_id,
            grant_id,
        } => {
            host_recheck()?;
            let service = context.open()?;
            let revoked = service
                .revoke(&grant_id, &owner, &run_id)
                .map_err(grant_error_code)?;
            Ok(json!({ "revoked": revoked }))
        }
        GrantRequest::Issue {
            owner,
            run_id,
            scopes,
            ttl,
        } => {
            let _gate = acquire_issue_gate()?;
            host_recheck()?;
            let service = context.open()?;
            host_recheck()?;
            let mut prepared = service
                .preview(&owner, &run_id)
                .map_err(grant_error_code)?;
            if let Err(error) = host_recheck() {
                reject_prepared(&service, &mut prepared, &scopes, ttl);
                return Err(error);
            }
            let prompt = GrantApprovalPrompt::new(&run_id, &scopes, ttl);
            let decision = confirmer.confirm(&prompt);
            if let Err(error) = host_recheck() {
                reject_prepared(&service, &mut prepared, &scopes, ttl);
                return Err(error);
            }
            if decision != GrantApprovalDecision::Approved {
                reject_prepared(&service, &mut prepared, &scopes, ttl);
                return Err("not-approved".into());
            }
            let receipt = service
                .activate(&mut prepared, true, &scopes, Some(ttl.secs))
                .map_err(grant_error_code)?;
            Ok(issued_json(receipt))
        }
    }
}