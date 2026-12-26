use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::{Component, Path};

pub const SNAPSHOT_SCHEMA_VERSION: u32 = 1;
pub const IPC_CONTRACT_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserKind {
    Edge,
    Chrome,
    Firefox,
}

impl BrowserKind {
    /// System-installed browsers that participate in detection/allowlist policy.
    pub const ALL: [BrowserKind; 2] = [BrowserKind::Edge, BrowserKind::Chrome];

    pub fn as_str(self) -> &'static str {
        match self {
            BrowserKind::Edge => "edge",
            BrowserKind::Chrome => "chrome",
            BrowserKind::Firefox => "firefox",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw {
            "edge" => Ok(BrowserKind::Edge),
            "chrome" => Ok(BrowserKind::Chrome),
            "firefox" => Ok(BrowserKind::Firefox),
            other => Err(AppError::validation(format!("不支持的浏览器类型: {other}"))
                .with_details(serde_json::json!({ "field": "browser_kind", "allowed": ["edge", "chrome", "firefox"] }))),
        }
    }

    pub fn is_system_browser(self) -> bool {
        matches!(self, BrowserKind::Edge | BrowserKind::Chrome)
    }

    pub fn executable_name(self) -> &'static str {
        match self {
            BrowserKind::Edge => "msedge.exe",
            BrowserKind::Chrome => "chrome.exe",
            BrowserKind::Firefox => "firefox.exe",
        }
    }

    /// 版本信息资源 CompanyName 必须包含的厂商标识（小写比较）。
    pub fn vendor_company_token(self) -> &'static str {
        match self {
            BrowserKind::Edge => "microsoft corporation",
            BrowserKind::Chrome => "google llc",
            BrowserKind::Firefox => "mozilla",
        }
    }

    /// 版本信息资源 ProductName 必须包含的产品标识（小写比较）。
    pub fn product_token(self) -> &'static str {
        match self {
            BrowserKind::Edge => "microsoft edge",
            BrowserKind::Chrome => "google chrome",
            BrowserKind::Firefox => "firefox",
        }
    }

    /// Authenticode 有效签名证书 Subject Organization (OID 2.5.4.10) 必须精确匹配（忽略大小写）的签名者。
    pub fn required_signer_org(self) -> &'static str {
        match self {
            BrowserKind::Edge => "Microsoft Corporation",
            BrowserKind::Chrome => "Google LLC",
            BrowserKind::Firefox => "Mozilla Corporation",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowMode {
    Visible,
    Headless,
}

impl WindowMode {
    pub fn as_str(self) -> &'static str {
        match self {
            WindowMode::Visible => "visible",
            WindowMode::Headless => "headless",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw {
            "visible" => Ok(WindowMode::Visible),
            "headless" => Ok(WindowMode::Headless),
            other => Err(AppError::validation(format!("不支持的窗口模式: {other}"))
                .with_details(serde_json::json!({ "field": "window_mode", "allowed": ["visible", "headless"] }))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserSource {
    AutoDetected,
    ExplicitApproved,
}

impl BrowserSource {
    pub fn as_str(self) -> &'static str {
        match self {
            BrowserSource::AutoDetected => "auto_detected",
            BrowserSource::ExplicitApproved => "explicit_approved",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathMode {
    Auto,
    Explicit,
}

/// 运行环境类型：
/// - standard：每次运行使用全新隔离 run-* 配置目录的标准 Chrome/Edge；
/// - firefox：每次运行使用全新隔离 run-* 配置目录的 Playwright Firefox；
/// - fingerprint：Camoucat/Firefox 指纹引擎，使用持久化 fp-* 配置目录与固定身份；
/// - attach：通过本地 CDP 端点接管用户已打开的浏览器，不启动新浏览器也不创建配置目录。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentMode {
    #[default]
    Standard,
    Firefox,
    Fingerprint,
    Attach,
}

impl EnvironmentMode {
    pub const ALL: [EnvironmentMode; 4] = [
        EnvironmentMode::Standard,
        EnvironmentMode::Firefox,
        EnvironmentMode::Fingerprint,
        EnvironmentMode::Attach,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            EnvironmentMode::Standard => "standard",
            EnvironmentMode::Firefox => "firefox",
            EnvironmentMode::Fingerprint => "fingerprint",
            EnvironmentMode::Attach => "attach",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw {
            "standard" => Ok(EnvironmentMode::Standard),
            "firefox" => Ok(EnvironmentMode::Firefox),
            "fingerprint" => Ok(EnvironmentMode::Fingerprint),
            "attach" => Ok(EnvironmentMode::Attach),
            other => Err(AppError::validation(format!("不支持的运行环境类型: {other}")).with_details(
                serde_json::json!({ "field": "mode", "allowed": ["standard", "firefox", "fingerprint", "attach"] }),
            )),
        }
    }
}

/// 仅允许本机回环 CDP 端点：`http://127.0.0.1:<port>`（或 localhost）。
/// 拒绝远端主机、凭据、路径、查询串，避免把浏览器控制权暴露到网络。
pub fn validate_cdp_endpoint(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return Err(AppError::validation("cdp_endpoint 长度必须为 1–256 个字符")
            .with_details(serde_json::json!({ "field": "cdp_endpoint" })));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(AppError::validation("cdp_endpoint 不能包含控制字符或空白")
            .with_details(serde_json::json!({ "field": "cdp_endpoint" })));
    }
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .ok_or_else(|| {
            AppError::validation("cdp_endpoint 必须以 http://127.0.0.1:<端口> 形式提供")
                .with_details(serde_json::json!({ "field": "cdp_endpoint" }))
        })?;
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if authority.contains('/') || authority.contains('@') || authority.contains('?') || authority.contains('#') {
        return Err(AppError::validation("cdp_endpoint 只能包含主机与端口，不能带路径或凭据")
            .with_details(serde_json::json!({ "field": "cdp_endpoint" })));
    }
    let (host, port_raw) = authority.rsplit_once(':').ok_or_else(|| {
        AppError::validation("cdp_endpoint 必须显式指定端口，例如 http://127.0.0.1:9222")
            .with_details(serde_json::json!({ "field": "cdp_endpoint" }))
    })?;
    let host_ok = matches!(host, "127.0.0.1" | "localhost");
    if !host_ok {
        return Err(AppError::validation("cdp_endpoint 仅允许本机回环地址 127.0.0.1 或 localhost")
            .with_details(serde_json::json!({ "field": "cdp_endpoint" })));
    }
    let port: u16 = port_raw.parse().map_err(|_| {
        AppError::validation("cdp_endpoint 端口必须是 1–65535 的整数")
            .with_details(serde_json::json!({ "field": "cdp_endpoint" }))
    })?;
    if port == 0 {
        return Err(AppError::validation("cdp_endpoint 端口必须是 1–65535 的整数")
            .with_details(serde_json::json!({ "field": "cdp_endpoint" })));
    }
    Ok(format!("http://127.0.0.1:{port}"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeEnvironment {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub mode: EnvironmentMode,
    pub browser_kind: BrowserKind,
    /// null 表示只读自动检测；非 null 为已校验的标准安装路径。attach 模式恒为 null。
    pub browser_path: Option<String>,
    pub window_mode: WindowMode,
    /// 仅 attach 模式使用：本机 CDP 端点（如 http://127.0.0.1:9222）。
    #[serde(default)]
    pub cdp_endpoint: Option<String>,
    pub enabled: bool,
    pub is_default: bool,
    pub revision: u64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

impl RuntimeEnvironment {
    pub fn path_mode(&self) -> PathMode {
        if self.browser_path.is_none() {
            PathMode::Auto
        } else {
            PathMode::Explicit
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateEnvironmentInput {
    pub name: String,
    #[serde(default)]
    pub mode: EnvironmentMode,
    pub browser_kind: BrowserKind,
    #[serde(default)]
    pub browser_path: Option<String>,
    #[serde(default)]
    pub cdp_endpoint: Option<String>,
    pub window_mode: WindowMode,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateEnvironmentInput {
    pub name: String,
    #[serde(default)]
    pub mode: EnvironmentMode,
    pub browser_kind: BrowserKind,
    #[serde(default)]
    pub browser_path: Option<String>,
    #[serde(default)]
    pub cdp_endpoint: Option<String>,
    pub window_mode: WindowMode,
    pub enabled: bool,
    pub expected_revision: u64,
}

fn default_true() -> bool {
    true
}

/// 经过语法校验、待持久化的字段集合；`browser_path` 由后端完成策略校验后替换为规范化路径。
#[derive(Debug, Clone)]
pub struct ValidatedEnvironmentFields {
    pub name: String,
    pub name_key: String,
    pub mode: EnvironmentMode,
    pub browser_kind: BrowserKind,
    pub browser_path: Option<String>,
    pub cdp_endpoint: Option<String>,
    pub window_mode: WindowMode,
    pub enabled: bool,
}

pub fn validate_fields(
    name: &str,
    mode: EnvironmentMode,
    browser_kind: BrowserKind,
    browser_path: Option<&str>,
    cdp_endpoint: Option<&str>,
    window_mode: WindowMode,
    enabled: bool,
) -> Result<ValidatedEnvironmentFields, AppError> {
    let (name, name_key) = validate_name(name)?;
    let (browser_path, cdp_endpoint) = match mode {
        EnvironmentMode::Attach => {
            if !browser_kind.is_system_browser() {
                return Err(AppError::validation("接管已打开的浏览器模式仅支持 Chrome 或 Edge")
                    .with_details(serde_json::json!({ "field": "browser_kind", "allowed": ["chrome", "edge"] })));
            }
            let endpoint = cdp_endpoint.ok_or_else(|| {
                AppError::validation("接管已打开的浏览器必须提供本机 CDP 端点（如 http://127.0.0.1:9222）")
                    .with_details(serde_json::json!({ "field": "cdp_endpoint" }))
            })?;
            (None, Some(validate_cdp_endpoint(endpoint)?))
        }
        EnvironmentMode::Standard => {
            if !browser_kind.is_system_browser() {
                return Err(AppError::validation("标准隔离模式仅支持 Chrome 或 Edge")
                    .with_details(serde_json::json!({ "field": "browser_kind", "allowed": ["chrome", "edge"] })));
            }
            if cdp_endpoint.map(str::trim).is_some_and(|v| !v.is_empty()) {
                return Err(AppError::validation("只有接管已打开的浏览器模式可以设置 cdp_endpoint")
                    .with_details(serde_json::json!({ "field": "cdp_endpoint" })));
            }
            let browser_path = match browser_path {
                Some(raw) => Some(validate_browser_path_syntax(raw)?),
                None => None,
            };
            (browser_path, None)
        }
        EnvironmentMode::Firefox | EnvironmentMode::Fingerprint => {
            if browser_kind != BrowserKind::Firefox {
                return Err(AppError::validation("Firefox / Camoucat 指纹环境必须使用 firefox 引擎")
                    .with_details(serde_json::json!({ "field": "browser_kind", "allowed": ["firefox"] })));
            }
            if browser_path.map(str::trim).is_some_and(|v| !v.is_empty()) {
                return Err(AppError::validation("Firefox / Camoucat 引擎路径由应用托管，不能自定义 browser_path")
                    .with_details(serde_json::json!({ "field": "browser_path" })));
            }
            if cdp_endpoint.map(str::trim).is_some_and(|v| !v.is_empty()) {
                return Err(AppError::validation("只有接管已打开的浏览器模式可以设置 cdp_endpoint")
                    .with_details(serde_json::json!({ "field": "cdp_endpoint" })));
            }
            (None, None)
        }
    };
    Ok(ValidatedEnvironmentFields {
        name,
        name_key,
        mode,
        browser_kind,
        browser_path,
        cdp_endpoint,
        window_mode,
        enabled,
    })
}

pub fn validate_name(raw: &str) -> Result<(String, String), AppError> {
    let trimmed = raw.trim();
    let char_count = trimmed.chars().count();
    if char_count == 0 || char_count > 64 {
        return Err(AppError::validation("环境名称长度必须为 1–64 个字符")
            .with_details(serde_json::json!({ "field": "name", "min": 1, "max": 64 })));
    }
    if trimmed.chars().any(is_forbidden_name_char) {
        return Err(AppError::validation("环境名称不能包含控制字符或换行分隔符")
            .with_details(serde_json::json!({ "field": "name" })));
    }
    Ok((trimmed.to_string(), trimmed.to_lowercase()))
}

fn is_forbidden_name_char(c: char) -> bool {
    c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')
}

/// 仅做语法校验；路径是否属于批准的标准安装目录、厂商是否真实由 `BrowserPolicy` 判定。
pub fn validate_browser_path_syntax(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 1024 {
        return Err(AppError::validation("browser_path 长度必须为 1–1024 个字符")
            .with_details(serde_json::json!({ "field": "browser_path" })));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(AppError::validation("browser_path 不能包含控制字符")
            .with_details(serde_json::json!({ "field": "browser_path" })));
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(AppError::validation("browser_path 必须是绝对路径")
            .with_details(serde_json::json!({ "field": "browser_path" })));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(AppError::validation("browser_path 不能包含上级目录（..）组件")
            .with_details(serde_json::json!({ "field": "browser_path" })));
    }
    Ok(trimmed.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedBrowser {
    pub browser_kind: BrowserKind,
    pub executable: String,
    pub source: BrowserSource,
    pub version: Option<String>,
    pub company: String,
    pub product_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunSnapshot {
    pub snapshot_id: String,
    pub schema_version: u32,
    pub environment_id: String,
    pub environment_name: String,
    #[serde(default)]
    pub mode: EnvironmentMode,
    pub browser_kind: BrowserKind,
    pub configured_browser_path: Option<String>,
    #[serde(default)]
    pub cdp_endpoint: Option<String>,
    pub window_mode: WindowMode,
    pub resolved_browser: ResolvedBrowser,
    pub profile_dir: String,
    pub profile_root: String,
    pub launch_args: Vec<String>,
    pub start_url: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LaunchPlan {
    pub snapshot_id: String,
    pub environment_id: String,
    pub environment_name: String,
    #[serde(default)]
    pub mode: EnvironmentMode,
    pub browser_kind: BrowserKind,
    pub executable: String,
    pub browser_source: BrowserSource,
    pub browser_version: Option<String>,
    pub window_mode: WindowMode,
    pub profile_dir: String,
    #[serde(default)]
    pub cdp_endpoint: Option<String>,
    pub launch_args: Vec<String>,
    pub start_url: String,
    pub snapshot_created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RejectedCandidate {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BrowserDetectionEntry {
    pub browser_kind: BrowserKind,
    pub detected: bool,
    pub executable: Option<String>,
    pub version: Option<String>,
    pub company: Option<String>,
    pub product_name: Option<String>,
    pub source: Option<BrowserSource>,
    pub searched_roots: Vec<String>,
    pub reason: Option<String>,
    pub rejected_candidates: Vec<RejectedCandidate>,
}

impl BrowserDetectionEntry {
    pub fn detected(resolved: ResolvedBrowser, searched_roots: Vec<String>) -> Self {
        Self {
            browser_kind: resolved.browser_kind,
            detected: true,
            executable: Some(resolved.executable),
            version: resolved.version,
            company: Some(resolved.company),
            product_name: Some(resolved.product_name),
            source: Some(resolved.source),
            searched_roots,
            reason: None,
            rejected_candidates: Vec::new(),
        }
    }

    pub fn from_error(kind: BrowserKind, error: &AppError) -> Self {
        let searched_roots = string_array(&error.details, "searched_roots");
        let rejected_candidates = error
            .details
            .get("rejected_candidates")
            .and_then(|v| v.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let path = item.get("path")?.as_str()?.to_string();
                        let reason = item.get("reason")?.as_str()?.to_string();
                        Some(RejectedCandidate { path, reason })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Self {
            browser_kind: kind,
            detected: false,
            executable: None,
            version: None,
            company: None,
            product_name: None,
            source: None,
            searched_roots,
            reason: Some(error.message.clone()),
            rejected_candidates,
        }
    }
}

pub fn string_array(value: &serde_json::Value, key: &str) -> Vec<String> {
    value
        .get(key)
        .and_then(|v| v.as_array())
        .map(|items| items.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DetectionStatus {
    Detected,
    NotFound,
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LaunchStatus {
    Healthy,
    NotAttempted,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeOverall {
    Healthy,
    NotDetected,
    Rejected,
    LaunchFailed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProbeDetection {
    pub status: DetectionStatus,
    pub executable: Option<String>,
    pub version: Option<String>,
    pub source: Option<BrowserSource>,
    pub company: Option<String>,
    pub product_name: Option<String>,
    pub detail: Option<String>,
    pub searched_roots: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProbeLaunch {
    pub status: LaunchStatus,
    pub attempted: bool,
    pub fixture_navigation_observed: bool,
    pub fixture_beacon_received: bool,
    pub elapsed_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProbeCleanup {
    /// 探测拥有的进程树已不存在；未创建进程时为 true（没有遗留进程）。
    pub process_tree_terminated: bool,
    pub profile_removed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProbeReport {
    pub environment_id: String,
    pub environment_name: String,
    #[serde(default)]
    pub mode: EnvironmentMode,
    pub browser_kind: BrowserKind,
    #[serde(default)]
    pub cdp_endpoint: Option<String>,
    pub configured_path_mode: PathMode,
    pub window_mode: WindowMode,
    pub checked_at_ms: i64,
    pub detection: ProbeDetection,
    pub launch: ProbeLaunch,
    pub cleanup: Option<ProbeCleanup>,
    pub overall: ProbeOverall,
}