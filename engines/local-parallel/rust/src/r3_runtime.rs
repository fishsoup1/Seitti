use std::path::Path;

use runtime_environments::{AppError, ErrorCode, RunSnapshot, RuntimeBackend};
use serde::{Deserialize, Serialize};

use opensilk_phase3::runtime_launch::RuntimeLaunchSpec;

use crate::error::{PhaseError, PhaseResult};

pub const RUNTIME_SELECTION_CONTRACT: &str = "r3.runtime_environment_v1";

/// Narrow additive request field used only by the R3 path. Presence of this
/// object opts a browser run into trusted runtime-environment selection; absence
/// preserves historical legacy browser behavior untouched. Unknown fields such as
/// executable, profile_dir, shell args or connection endpoints are rejected by
/// serde before the service sees the request.
///
/// The UI supplies only the settings IDs and revisions it displayed, so a stale
/// explicit or default selection is refused instead of launching a different
/// configuration than the one the user confirmed.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RuntimeSelectionRequest {
    #[serde(default)]
    pub environment_id: Option<String>,
    #[serde(default)]
    pub expected_revision: Option<u64>,
    #[serde(default)]
    pub expected_default_environment_id: Option<String>,
    #[serde(default)]
    pub expected_default_revision: Option<u64>,
}

impl RuntimeSelectionRequest {
    pub fn validate(&self) -> PhaseResult<()> {
        match (
            &self.environment_id,
            self.expected_revision,
            &self.expected_default_environment_id,
            self.expected_default_revision,
        ) {
            (Some(id), Some(_), None, None) => validate_selection_id(id),
            (None, None, Some(id), Some(_)) => validate_selection_id(id),
            _ => Err(PhaseError::new(
                "invalid_runtime_selection",
                "运行环境选择必须携带已展示的配置版本（显式选择：environment_id + expected_revision；默认：expected_default_environment_id + expected_default_revision），拒绝未确认或混合请求",
            )),
        }
    }

    pub fn is_explicit(&self) -> bool {
        self.environment_id.is_some()
    }
}

fn validate_selection_id(id: &str) -> PhaseResult<()> {
    if id.is_empty()
        || id.chars().count() > 128
        || id.trim() != id
        || id.chars().any(char::is_control)
    {
        return Err(PhaseError::new(
            "invalid_runtime_selection",
            "运行环境 ID 必须为 1–128 个可打印字符",
        ));
    }
    Ok(())
}

fn stale_selection_error(detail: &str) -> PhaseError {
    PhaseError::new(
        "runtime_selection_stale",
        format!(
            "运行环境选择已过期：{detail}。请刷新运行环境列表并重新选择；不会自动改用其他配置。"
        ),
    )
}

/// Immutable backend binding between one local demo run and its R1 snapshot.
/// The UI never receives or supplies snapshot IDs; resume and relaunch read this
/// trusted binding and reopen the snapshot through the local R1 backend.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeBinding {
    pub contract: String,
    pub selection: String,
    pub snapshot_id: String,
    pub environment_id: String,
    pub environment_revision: u64,
    pub environment_name: String,
    #[serde(default = "default_binding_mode")]
    pub mode: String,
    pub browser_kind: String,
    pub executable: String,
    pub window_mode: String,
    pub profile_dir: String,
    #[serde(default)]
    pub cdp_endpoint: Option<String>,
    pub snapshot_created_at_ms: i64,
}

fn default_binding_mode() -> String {
    "standard".to_string()
}

fn runtime_code(code: ErrorCode) -> &'static str {
    match code {
        ErrorCode::Validation => "validation",
        ErrorCode::InvalidRequest => "invalid_request",
        ErrorCode::NotFound => "not_found",
        ErrorCode::Conflict => "conflict",
        ErrorCode::NoDefaultEnvironment => "no_default_environment",
        ErrorCode::EnvironmentDisabled => "environment_disabled",
        ErrorCode::BrowserNotFound => "browser_not_found",
        ErrorCode::BrowserRejected => "browser_rejected",
        ErrorCode::ProfileRootInvalid => "profile_root_invalid",
        ErrorCode::LaunchFailed => "launch_failed",
        ErrorCode::SchemaUnsupported => "schema_unsupported",
        ErrorCode::Storage => "storage",
        ErrorCode::Internal => "internal",
    }
}

pub fn map_runtime_error(error: AppError) -> PhaseError {
    PhaseError::new(
        runtime_code(error.code),
        format!("运行环境不可用：{}", error.message),
    )
}

fn open_backend(runtime_root: &Path) -> PhaseResult<RuntimeBackend> {
    RuntimeBackend::open(runtime_root).map_err(map_runtime_error)
}

fn binding_from_snapshot(
    backend: &RuntimeBackend,
    snapshot: &RunSnapshot,
    selection: &RuntimeSelectionRequest,
    environment_revision: u64,
) -> PhaseResult<RuntimeBinding> {
    // Revalidate the snapshot's executable (standard path + OS trust/revocation)
    // and require its app-owned profile dir to exist before any run is created.
    let plan = backend
        .launch_plan_from_snapshot(&snapshot.snapshot_id)
        .map_err(map_runtime_error)?;
    if plan.snapshot_id != snapshot.snapshot_id
        || plan.environment_id != snapshot.environment_id
        || plan.profile_dir != snapshot.profile_dir
    {
        return Err(PhaseError::new(
            "runtime_snapshot_mismatch",
            "运行快照校验结果与准备记录不一致，拒绝启动",
        ));
    }
    Ok(RuntimeBinding {
        contract: RUNTIME_SELECTION_CONTRACT.to_string(),
        selection: if selection.is_explicit() {
            "explicit".to_string()
        } else {
            "default".to_string()
        },
        snapshot_id: plan.snapshot_id,
        environment_id: plan.environment_id,
        environment_revision,
        environment_name: plan.environment_name,
        mode: plan.mode.as_str().to_string(),
        browser_kind: plan.browser_kind.as_str().to_string(),
        executable: plan.executable,
        window_mode: plan.window_mode.as_str().to_string(),
        profile_dir: plan.profile_dir,
        cdp_endpoint: plan.cdp_endpoint,
        snapshot_created_at_ms: plan.snapshot_created_at_ms,
    })
}

/// Resolve default/explicit environment, check the displayed settings revision
/// against the immutable snapshot preparation, and return the bound snapshot.
/// Any failure after profile creation removes the generated run-* directory.
pub fn prepare_runtime_binding(
    runtime_root: &Path,
    selection: &RuntimeSelectionRequest,
) -> PhaseResult<RuntimeBinding> {
    selection.validate()?;
    let backend = open_backend(runtime_root)?;
    let explicit = selection.is_explicit();
    let expected_id = selection
        .environment_id
        .clone()
        .or_else(|| selection.expected_default_environment_id.clone())
        .expect("validated selection always carries an environment id");
    let expected_revision = selection
        .expected_revision
        .or(selection.expected_default_revision)
        .expect("validated selection always carries an expected revision");

    // Pre-check before prepare_run so a changed/deleted/disabled selection is
    // refused before allocating any snapshot or profile work.
    let current = if explicit {
        backend
            .get_environment(&expected_id)
            .map_err(map_runtime_error)?
    } else {
        match backend.get_default_environment().map_err(map_runtime_error)? {
            Some(environment) => environment,
            None => {
                return Err(PhaseError::new(
                    "no_default_environment",
                    "运行环境不可用：设置中尚未指定默认运行环境。请到设置 → 运行环境创建或指定默认环境。",
                ))
            }
            }
    };
    if current.id != expected_id {
        return Err(stale_selection_error("设置中的默认运行环境已变更"));
    }
    if current.revision != expected_revision {
        return Err(stale_selection_error("运行环境配置已在设置中更新（版本不一致）"));
    }
    if !current.enabled {
        return Err(PhaseError::new(
            "environment_disabled",
            "运行环境不可用：所选运行环境已禁用，请到设置中启用或刷新后选择其他环境。",
        ));
    }
    if !explicit && !current.is_default {
        return Err(stale_selection_error("设置中的默认运行环境已变更"));
    }

    let snapshot = backend
        .prepare_run(if explicit {
            Some(expected_id.as_str())
        } else {
            None
        })
        .map_err(map_runtime_error)?;

    // Post-check the immutable snapshot against the environment record. Because
    // R1 revisions are monotonic and preparation holds the store lock, an equal
    // revision plus matching snapshot fields proves the prepared snapshot is the
    // configuration the UI displayed; otherwise clean its profile and refuse.
    let post = match backend.get_environment(&snapshot.environment_id) {
        Ok(environment) => environment,
        Err(_) => {
            let _ = backend.cleanup_snapshot_profile(&snapshot.snapshot_id);
            return Err(stale_selection_error(
                "所选运行环境在启动准备期间已被删除",
            ));
        }
    };
    let snapshot_matches_selection = snapshot.environment_id == expected_id
        && post.id == expected_id
        && post.revision == expected_revision
        && post.enabled
        && (explicit || post.is_default)
        && snapshot.environment_name == post.name
        && snapshot.mode == post.mode
        && snapshot.browser_kind == post.browser_kind
        && snapshot.window_mode == post.window_mode
        && snapshot.configured_browser_path == post.browser_path
        && snapshot.cdp_endpoint == post.cdp_endpoint;
    if !snapshot_matches_selection {
        let _ = backend.cleanup_snapshot_profile(&snapshot.snapshot_id);
        return Err(stale_selection_error(
            "运行环境配置在启动准备期间发生变化",
        ));
    }

    match binding_from_snapshot(&backend, &snapshot, selection, post.revision) {
        Ok(binding) => Ok(binding),
        Err(error) => {
            let _ = backend.cleanup_snapshot_profile(&snapshot.snapshot_id);
            Err(error)
        }
    }
}

/// Build the trusted launch description for the bound run at actual launch time.
/// Only the bound snapshot ID is used; the current default environment and any
/// later environment edits are never consulted. The snapshot record is verified
/// against the binding and the executable is revalidated by R1 (trust/revocation).
pub fn build_launch_spec(
    runtime_root: &Path,
    binding: &RuntimeBinding,
) -> PhaseResult<RuntimeLaunchSpec> {
    if binding.contract != RUNTIME_SELECTION_CONTRACT {
        return Err(PhaseError::new(
            "runtime_binding_invalid",
            "运行绑定契约版本不受支持，拒绝启动",
        ));
    }
    let backend = open_backend(runtime_root)?;
    let snapshot = backend
        .get_snapshot(&binding.snapshot_id)
        .map_err(map_runtime_error)?;
    if snapshot.snapshot_id != binding.snapshot_id
        || snapshot.environment_id != binding.environment_id
        || snapshot.environment_name != binding.environment_name
        || snapshot.mode.as_str() != binding.mode
        || snapshot.browser_kind.as_str() != binding.browser_kind
        || snapshot.window_mode.as_str() != binding.window_mode
        || snapshot.profile_dir != binding.profile_dir
        || snapshot.cdp_endpoint != binding.cdp_endpoint
    {
        return Err(PhaseError::new(
            "runtime_snapshot_mismatch",
            "提交的不可变快照与运行绑定不一致，拒绝启动",
        ));
    }
    let plan = backend
        .launch_plan_from_snapshot(&binding.snapshot_id)
        .map_err(map_runtime_error)?;
    if plan.snapshot_id != binding.snapshot_id
        || plan.environment_id != binding.environment_id
        || plan.executable != binding.executable
        || plan.mode.as_str() != binding.mode
        || plan.window_mode.as_str() != binding.window_mode
        || plan.profile_dir != binding.profile_dir
        || plan.cdp_endpoint != binding.cdp_endpoint
    {
        return Err(PhaseError::new(
            "runtime_snapshot_mismatch",
            "重新校验后的快照启动计划与运行绑定不一致，拒绝启动",
        ));
    }
    let spec = RuntimeLaunchSpec {
        schema_version: opensilk_phase3::runtime_launch::RUNTIME_LAUNCH_SCHEMA_VERSION,
        snapshot_id: plan.snapshot_id,
        environment_id: plan.environment_id,
        environment_name: plan.environment_name,
        mode: plan.mode.as_str().to_string(),
        browser_kind: plan.browser_kind.as_str().to_string(),
        executable: plan.executable,
        window_mode: plan.window_mode.as_str().to_string(),
        profile_dir: plan.profile_dir,
        cdp_endpoint: plan.cdp_endpoint,
    };
    spec.validate().map_err(|message| {
        PhaseError::new(
            "invalid_runtime_launch",
            format!("运行环境启动描述未通过校验：{message}"),
        )
    })?;
    Ok(spec)
}

/// Remove only the app-owned run-* profile directory of a bound snapshot.
pub fn cleanup_binding_profile(runtime_root: &Path, binding: &RuntimeBinding) -> bool {
    match RuntimeBackend::open(runtime_root) {
        Ok(backend) => backend
            .cleanup_snapshot_profile(&binding.snapshot_id)
            .unwrap_or(false),
        Err(_) => false,
    }
}