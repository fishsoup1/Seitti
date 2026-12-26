//! Validated application workbench settings backed by `app_settings`.
//!
//! Desktop tray/autostart/scheduled-notification preferences remain owned by
//! `scheduler::DesktopPrefs`; this module merges them into its read snapshot so
//! settings surfaces get one contract without duplicating those keys.

use crate::{
    Result,
    storage::{now_str, open_db, workspace_db_path},
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    path::Path,
    process::Command,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicI8, Ordering},
    },
};

pub const WORKBENCH_SETTINGS_KEY: &str = "workbench_extended_v1";
const ZOOM_LEVELS: [f64; 8] = [0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0];
const MAX_PROXY_URL_CHARS: usize = 512;
const MAX_NO_PROXY_CHARS: usize = 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneralWorkbenchSettings {
    pub default_permission_mode: String,
    pub prevent_sleep: String,
}

impl Default for GeneralWorkbenchSettings {
    fn default() -> Self {
        Self {
            default_permission_mode: "full-access".into(),
            prevent_sleep: "off".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppearanceWorkbenchSettings {
    pub always_on_top: bool,
    pub zoom: f64,
    pub reduce_motion: String,
    pub code_ligatures: bool,
}

impl Default for AppearanceWorkbenchSettings {
    fn default() -> Self {
        Self {
            always_on_top: false,
            zoom: 1.0,
            reduce_motion: "system".into(),
            code_ligatures: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkWorkbenchSettings {
    /// `direct` (no proxy), `system` (HTTP_PROXY/HTTPS_PROXY environment), or `custom`.
    pub mode: String,
    pub proxy_url: String,
    pub no_proxy: String,
}

impl Default for NetworkWorkbenchSettings {
    fn default() -> Self {
        Self {
            mode: "direct".into(),
            proxy_url: String::new(),
            no_proxy: String::new(),
        }
    }
}

impl NetworkWorkbenchSettings {
    pub fn transport_cache_key(&self) -> String {
        format!("{}|{}|{}", self.mode, self.proxy_url, self.no_proxy)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchSettings {
    pub general: GeneralWorkbenchSettings,
    pub appearance: AppearanceWorkbenchSettings,
    pub network: NetworkWorkbenchSettings,
}

fn canonical_permission_mode(value: &str) -> Option<&'static str> {
    match value {
        "approval-required" => Some("approval-required"),
        "auto-accept-edits" => Some("auto-accept-edits"),
        "auto" => Some("auto"),
        "full-access" => Some("full-access"),
        "strict_readonly" | "confirm_writes" => Some("approval-required"),
        "full_access" => Some("full-access"),
        _ => None,
    }
}

pub fn resolve_ai_permission_mode(
    requested: Option<&str>,
    configured_default: &str,
) -> &'static str {
    requested
        .and_then(canonical_permission_mode)
        .or_else(|| canonical_permission_mode(configured_default))
        .unwrap_or("full-access")
}

fn canonical_zoom(value: f64) -> Option<f64> {
    ZOOM_LEVELS
        .iter()
        .copied()
        .find(|preset| (preset - value).abs() < 1e-6)
}

fn valid_proxy_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("代理地址不能为空".into());
    }
    if trimmed.chars().count() > MAX_PROXY_URL_CHARS || trimmed.chars().any(char::is_control) {
        return Err("代理地址过长或包含控制字符".into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "代理地址不是有效 URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("代理地址仅支持 http:// 或 https:// 协议".into());
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err("代理地址缺少主机名".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("代理地址不支持内嵌用户名或密码，请使用无凭据代理".into());
    }
    if !matches!(parsed.path(), "" | "/") || parsed.query().is_some() || parsed.fragment().is_some()
    {
        return Err("代理地址仅填写协议、主机和端口，不支持路径、查询或片段".into());
    }
    Ok(trimmed.to_string())
}

fn canonical_no_proxy(raw: &str) -> Result<String> {
    if raw.chars().count() > MAX_NO_PROXY_CHARS || raw.chars().any(char::is_control) {
        return Err("NO_PROXY 过长或包含控制字符".into());
    }
    if raw.contains("://") {
        return Err("NO_PROXY 只填写主机、域名或 IP，不包含协议前缀".into());
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for part in raw.split(',') {
        let token = part.trim();
        if token.is_empty() {
            continue;
        }
        if token.len() > 253
            || !token.chars().all(|c| {
                c.is_ascii_alphanumeric()
                    || matches!(c, '.' | '-' | '*' | ':' | '[' | ']' | '_' | '/')
            })
        {
            return Err(format!("NO_PROXY 条目无效：{token}"));
        }
        if seen.insert(token.to_ascii_lowercase()) {
            out.push(token.to_string());
        }
    }
    Ok(out.join(","))
}

/// Strict partial patch: unknown sections/fields and invalid values reject the whole patch.
pub fn validate_workbench_patch(
    base: &WorkbenchSettings,
    patch: &Value,
) -> std::result::Result<WorkbenchSettings, String> {
    let obj = patch.as_object().ok_or("设置补丁必须是 JSON 对象")?;
    let serialized_len = serde_json::to_vec(patch)
        .map(|v| v.len())
        .unwrap_or(usize::MAX);
    if serialized_len > 64 * 1024 {
        return Err("设置补丁不得超过 64 KiB".into());
    }
    let mut next = base.clone();
    let mut problems: Vec<String> = Vec::new();

    for section in obj.keys() {
        if !matches!(section.as_str(), "general" | "appearance" | "network") {
            problems.push(format!("未知设置分组：{section}"));
        }
    }

    if let Some(value) = obj.get("general") {
        match value.as_object() {
            Some(fields) => {
                for (key, value) in fields {
                    match key.as_str() {
                        "defaultPermissionMode" => {
                            if let Some(s) = value.as_str() {
                                if let Some(mode) = canonical_permission_mode(s) {
                                    next.general.default_permission_mode = mode.into();
                                } else {
                                    problems.push("general.defaultPermissionMode 取值无效".into());
                                }
                            } else {
                                problems.push("general.defaultPermissionMode 必须是字符串".into());
                            }
                        }
                        "preventSleep" => {
                            if let Some(mode) = value
                                .as_str()
                                .filter(|s| matches!(*s, "off" | "ac" | "always"))
                            {
                                next.general.prevent_sleep = mode.into();
                            } else {
                                problems
                                    .push("general.preventSleep 仅支持 off / ac / always".into());
                            }
                        }
                        other => problems.push(format!("未知设置项：general.{other}")),
                    }
                }
            }
            None => problems.push("general 必须是对象".into()),
        }
    }

    if let Some(value) = obj.get("appearance") {
        match value.as_object() {
            Some(fields) => {
                for (key, value) in fields {
                    match key.as_str() {
                        "alwaysOnTop" => {
                            if let Some(v) = value.as_bool() {
                                next.appearance.always_on_top = v;
                            } else {
                                problems.push("appearance.alwaysOnTop 必须是布尔值".into());
                            }
                        }
                        "zoom" => {
                            if let Some(preset) = value.as_f64().and_then(canonical_zoom) {
                                next.appearance.zoom = preset;
                            } else {
                                problems.push("appearance.zoom 必须是 80%/90%/100%/110%/125%/150%/175%/200% 档位".into());
                            }
                        }
                        "reduceMotion" => {
                            if let Some(mode) = value
                                .as_str()
                                .filter(|s| matches!(*s, "system" | "reduce" | "off"))
                            {
                                next.appearance.reduce_motion = mode.into();
                            } else {
                                problems.push(
                                    "appearance.reduceMotion 仅支持 system / reduce / off".into(),
                                );
                            }
                        }
                        "codeLigatures" => {
                            if let Some(v) = value.as_bool() {
                                next.appearance.code_ligatures = v;
                            } else {
                                problems.push("appearance.codeLigatures 必须是布尔值".into());
                            }
                        }
                        other => problems.push(format!("未知设置项：appearance.{other}")),
                    }
                }
            }
            None => problems.push("appearance 必须是对象".into()),
        }
    }

    if let Some(value) = obj.get("network") {
        match value.as_object() {
            Some(fields) => {
                let mut url_failed = false;
                for (key, value) in fields {
                    match key.as_str() {
                        "mode" => {
                            if let Some(mode) = value
                                .as_str()
                                .filter(|s| matches!(*s, "direct" | "system" | "custom"))
                            {
                                next.network.mode = mode.into();
                            } else {
                                problems
                                    .push("network.mode 仅支持 direct / system / custom".into());
                            }
                        }
                        "proxyUrl" => {
                            if let Some(raw) = value.as_str() {
                                if raw.trim().is_empty() {
                                    next.network.proxy_url.clear();
                                } else {
                                    match valid_proxy_url(raw) {
                                        Ok(url) => next.network.proxy_url = url,
                                        Err(msg) => {
                                            problems.push(format!("network.proxyUrl：{msg}"));
                                            url_failed = true;
                                        }
                                    }
                                }
                            } else {
                                problems.push("network.proxyUrl 必须是字符串".into());
                                url_failed = true;
                            }
                        }
                        "noProxy" => {
                            if let Some(raw) = value.as_str() {
                                match canonical_no_proxy(raw) {
                                    Ok(v) => next.network.no_proxy = v,
                                    Err(msg) => problems.push(format!("network.noProxy：{msg}")),
                                }
                            } else {
                                problems.push("network.noProxy 必须是字符串".into());
                            }
                        }
                        other => problems.push(format!("未知设置项：network.{other}")),
                    }
                }
                if !url_failed && next.network.mode == "custom" && next.network.proxy_url.is_empty()
                {
                    problems.push("network.proxyUrl：自定义代理模式必须填写代理地址".into());
                }
            }
            None => problems.push("network 必须是对象".into()),
        }
    }

    if problems.is_empty() {
        Ok(next)
    } else {
        Err(problems.join("；"))
    }
}

fn section_patch(section: &str, value: Value) -> Value {
    let mut sections = Map::new();
    sections.insert(section.to_string(), value);
    Value::Object(sections)
}

fn single_field_patch(section: &str, key: &str, value: &Value) -> Value {
    let mut fields = Map::new();
    fields.insert(key.to_string(), value.clone());
    section_patch(section, Value::Object(fields))
}

fn merge_lenient(base: &WorkbenchSettings, raw: &Value) -> WorkbenchSettings {
    let mut merged = base.clone();
    if let Some(sections) = raw.as_object() {
        for section in ["general", "appearance", "network"] {
            if let Some(fields) = sections.get(section).and_then(Value::as_object) {
                if let Ok(next) = validate_workbench_patch(
                    &merged,
                    &section_patch(section, Value::Object(fields.clone())),
                ) {
                    merged = next;
                    continue;
                }
                // Validate surviving fields individually; apply proxyUrl before mode for cross-check.
                let priority = ["proxyUrl", "noProxy", "mode"];
                let ordered_keys = fields.keys().map(String::as_str).collect::<Vec<_>>();
                let keys = priority.iter().copied().chain(
                    ordered_keys
                        .iter()
                        .copied()
                        .filter(|k| !priority.contains(k)),
                );
                for key in keys {
                    if let Some(value) = fields.get(key) {
                        if let Ok(next) = validate_workbench_patch(
                            &merged,
                            &single_field_patch(section, key, value),
                        ) {
                            merged = next;
                        }
                    }
                }
            }
        }
    }
    merged
}

fn load_from_raw(raw: Option<&str>) -> WorkbenchSettings {
    raw.and_then(|s| serde_json::from_str::<Value>(s).ok())
        .map(|v| merge_lenient(&WorkbenchSettings::default(), &v))
        .unwrap_or_default()
}

pub fn load_workbench_settings(workspace: &Path) -> WorkbenchSettings {
    let Ok(conn) = open_db(&workspace_db_path(workspace)) else {
        return WorkbenchSettings::default();
    };
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key=?1",
            params![WORKBENCH_SETTINGS_KEY],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    load_from_raw(raw.as_deref())
}

static SETTINGS_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// Validates and commits a patch atomically without touching OS/window state.
pub fn save_workbench_settings_patch(workspace: &Path, patch: &Value) -> Result<WorkbenchSettings> {
    let _guard = SETTINGS_WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut conn = open_db(&workspace_db_path(workspace))?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("开启设置事务失败：{e}"))?;
    let raw: Option<String> = tx
        .query_row(
            "SELECT value_json FROM app_settings WHERE key=?1",
            params![WORKBENCH_SETTINGS_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("读取设置失败：{e}"))?;
    let current = load_from_raw(raw.as_deref());
    let next = validate_workbench_patch(&current, patch)?;
    let value_json = serde_json::to_string(&next).map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
        params![WORKBENCH_SETTINGS_KEY, value_json, now_str()],
    )
    .map_err(|e| format!("保存设置失败：{e}"))?;
    tx.commit().map_err(|e| format!("提交设置失败：{e}"))?;
    Ok(next)
}

/// Applies network proxy rules to spawned AI helper processes.
pub fn apply_agent_network_proxy(cmd: &mut Command, network: &NetworkWorkbenchSettings) {
    const PROXY_KEYS: [&str; 6] = [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ];
    match network.mode.as_str() {
        "direct" => {
            for key in PROXY_KEYS {
                cmd.env_remove(key);
            }
        }
        "system" => {
            // Child processes inherit the environment proxy variables unchanged.
        }
        "custom" if !network.proxy_url.is_empty() => {
            for key in PROXY_KEYS {
                cmd.env(key, &network.proxy_url);
            }
            if network.no_proxy.is_empty() {
                cmd.env_remove("NO_PROXY");
                cmd.env_remove("no_proxy");
            } else {
                cmd.env("NO_PROXY", &network.no_proxy);
                cmd.env("no_proxy", &network.no_proxy);
            }
        }
        _ => {}
    }
}

pub fn should_prevent_sleep(mode: &str, on_ac_power: bool) -> bool {
    match mode {
        "always" => true,
        "ac" => on_ac_power,
        _ => false,
    }
}

static SLEEP_MODE_CACHE: AtomicI8 = AtomicI8::new(-1); // -1 unknown, 0 off, 1 ac, 2 always
static SLEEP_APPLIED: AtomicI8 = AtomicI8::new(-1); // -1 unknown, 0 clear, 1 active

fn sleep_mode_code(mode: &str) -> i8 {
    match mode {
        "ac" => 1,
        "always" => 2,
        _ => 0,
    }
}

fn sleep_mode_name(code: i8) -> &'static str {
    match code {
        1 => "ac",
        2 => "always",
        _ => "off",
    }
}

#[cfg(windows)]
mod platform_sleep {
    use std::{
        ffi::c_void,
        sync::{Mutex, OnceLock},
    };
    use windows_sys::Win32::System::Threading::{
        POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
    };

    type Handle = *mut c_void;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct SystemPowerStatus {
        ac_line_status: u8,
        battery_flag: u8,
        battery_life_percent: u8,
        system_status_flag: u8,
        battery_life_time: u32,
        battery_full_life_time: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn PowerCreateRequest(context: *const REASON_CONTEXT) -> Handle;
        fn PowerSetRequest(handle: Handle, request_type: i32) -> i32;
        fn PowerClearRequest(handle: Handle, request_type: i32) -> i32;
        fn GetSystemPowerStatus(status: *mut SystemPowerStatus) -> i32;
        fn GetLastError() -> u32;
    }

    #[derive(Default)]
    struct PowerRequestState {
        handle: Option<usize>,
        active: bool,
    }

    fn handle_slot() -> &'static Mutex<PowerRequestState> {
        static SLOT: OnceLock<Mutex<PowerRequestState>> = OnceLock::new();
        SLOT.get_or_init(|| Mutex::new(PowerRequestState::default()))
    }

    fn power_request_handle(state: &mut PowerRequestState) -> Result<Handle, String> {
        if let Some(raw) = state.handle {
            return Ok(raw as Handle);
        }
        let reason: Vec<u16> = "OpenSilk scraping workbench\0".encode_utf16().collect();
        let context = REASON_CONTEXT {
            Version: 0,
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 {
                SimpleReasonString: reason.as_ptr() as *mut u16,
            },
        };
        // PowerCreateRequest reads the reason context synchronously.
        let handle = unsafe { PowerCreateRequest(&context) };
        if handle.is_null() {
            return Err(format!("PowerCreateRequest 失败（OS 错误 {}）", unsafe {
                GetLastError()
            }));
        }
        state.handle = Some(handle as usize);
        Ok(handle)
    }

    pub fn set_system_sleep_block(active: bool) -> Result<(), String> {
        let mut state = handle_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // Windows returns ERROR_NOT_SUPPORTED (50) when clearing a non-active request;
        // make clear idempotent and serialize transitions on the single process handle.
        if active == state.active {
            return Ok(());
        }
        let handle = power_request_handle(&mut state)?;
        // PowerRequestSystemRequired = 1. The handle outlives any temporary worker thread.
        let ok = unsafe {
            if active {
                PowerSetRequest(handle, 1)
            } else {
                PowerClearRequest(handle, 1)
            }
        };
        if ok == 0 {
            return Err(format!(
                "电源请求{}失败（OS 错误 {}）",
                if active { "设置" } else { "清除" },
                unsafe { GetLastError() }
            ));
        }
        state.active = active;
        Ok(())
    }

    pub fn on_ac_power() -> bool {
        let mut status = SystemPowerStatus::default();
        if unsafe { GetSystemPowerStatus(&mut status) } == 0 {
            return true;
        }
        // ACLineStatus: 0 = battery, 1 = AC, 255 = unknown. Unknown keeps the safe active state.
        status.ac_line_status != 0
    }
}

#[cfg(not(windows))]
mod platform_sleep {
    pub fn set_system_sleep_block(_active: bool) -> Result<(), String> {
        Ok(())
    }

    pub fn on_ac_power() -> bool {
        true
    }
}

fn sync_sleep_prevention(force: bool) -> Result<()> {
    let code = SLEEP_MODE_CACHE.load(Ordering::Relaxed);
    if code < 0 {
        return Ok(());
    }
    let desired = should_prevent_sleep(sleep_mode_name(code), platform_sleep::on_ac_power());
    let desired_i8 = i8::from(desired);
    if !force && SLEEP_APPLIED.load(Ordering::Relaxed) == desired_i8 {
        return Ok(());
    }
    platform_sleep::set_system_sleep_block(desired)?;
    SLEEP_APPLIED.store(desired_i8, Ordering::Relaxed);
    Ok(())
}

pub fn apply_sleep_mode_setting(mode: &str) -> Result<()> {
    SLEEP_MODE_CACHE.store(sleep_mode_code(mode), Ordering::Relaxed);
    sync_sleep_prevention(true)
}

/// Cheap 15-second scheduler-tick hook: handles AC/battery transitions for `ac` mode.
pub fn tick_sleep_prevention(workspace: &Path) {
    if SLEEP_MODE_CACHE.load(Ordering::Relaxed) < 0 {
        let mode = load_workbench_settings(workspace).general.prevent_sleep;
        SLEEP_MODE_CACHE.store(sleep_mode_code(&mode), Ordering::Relaxed);
    }
    let _ = sync_sleep_prevention(false);
}

mod workbench_storage_scan {
    include!("workbench_storage_scan.rs");
}

use self::workbench_storage_scan::{
    ScopeSummary, StorageScope, scan_storage_scope,
};

fn storage_request_scope(payload: &Value) -> Result<StorageScope> {
    let obj = payload
        .as_object()
        .ok_or("storage_summary 请求必须是 JSON 对象")?;
    if obj.len() != 2 || !obj.contains_key("scope") || !obj.contains_key("confirmed") {
        return Err("storage_summary 仅允许 scope 与 confirmed 两个字段".into());
    }
    if !matches!(obj.get("confirmed"), Some(Value::Bool(true))) {
        return Err("必须明确传入 confirmed: true 才允许统计所选存储范围".into());
    }
    match obj.get("scope").and_then(Value::as_str) {
        Some("database") => Ok(StorageScope::Database),
        Some("cache") => Ok(StorageScope::Cache),
        _ => Err("storage_summary.scope 仅支持 database 或 cache".into()),
    }
}

fn storage_summary_json(summary: &ScopeSummary) -> Value {
    json!({
        "scope": summary.scope.as_str(),
        "status": summary.status,
        "bytes": summary.bytes,
        "bytesComplete": summary.bytes_complete,
        "measurementKind": summary.measurement_kind,
        "fileCount": summary.file_count,
        "directoryCount": summary.directory_count,
        "entriesScanned": summary.entries_scanned,
        "reparseSkipped": summary.reparse_skipped,
        "nonRegularSkipped": summary.non_regular_skipped,
        "errorCount": summary.error_count,
        "missingSidecars": summary.missing_sidecars,
        "truncated": summary.truncated,
        "truncatedReasons": summary.truncated_reasons.as_slice(),
        "reasonCode": summary.reason_code,
        "reason": summary.reason,
        "pathPinned": summary.path_pinned,
    })
}

/// Read-only metadata summary for one explicitly selected OpenSilk-owned scope.
/// Only called on explicit confirmed requests; never on get/startup/settings open.
pub fn workbench_storage_summary(workspace: &Path, scope: &str) -> Result<Value> {
    let scope = match scope {
        "database" => StorageScope::Database,
        "cache" => StorageScope::Cache,
        _ => return Err("scope 必须是 database 或 cache".into()),
    };
    Ok(storage_summary_json(&scan_storage_scope(workspace, scope)))
}

fn response_for(workspace: &Path, settings: WorkbenchSettings) -> Value {
    json!({
        "ok": true,
        "settings": settings,
        "desktopPrefs": crate::scheduler::load_desktop_prefs(workspace),
        "preventSleepSupported": cfg!(windows),
    })
}

pub fn workbench_settings_action(workspace: &Path, action: &str, payload: &Value) -> Result<Value> {
    match action {
        "get" => Ok(response_for(workspace, load_workbench_settings(workspace))),
        "patch" | "update" => {
            let patch = payload.get("patch").unwrap_or(payload);
            let saved = save_workbench_settings_patch(workspace, patch)?;
            apply_sleep_mode_setting(&saved.general.prevent_sleep)?;
            Ok(response_for(workspace, saved))
        }
        "reset" => {
            let defaults = json!({
                "general": GeneralWorkbenchSettings::default(),
                "appearance": AppearanceWorkbenchSettings::default(),
                "network": NetworkWorkbenchSettings::default(),
            });
            let saved = save_workbench_settings_patch(workspace, &defaults)?;
            apply_sleep_mode_setting(&saved.general.prevent_sleep)?;
            Ok(response_for(workspace, saved))
        }
        "storage_summary" => {
            let scope = storage_request_scope(payload)?;
            Ok(json!({
                "ok": true,
                "storage": workbench_storage_summary(workspace, scope.as_str())?,
            }))
        }
        other => Err(format!("不支持的工作台设置操作：{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn strict_patch_validates_and_preserves_unrelated_fields() {
        let base = WorkbenchSettings::default();
        let ok = validate_workbench_patch(
            &base,
            &json!({
                "general": {"defaultPermissionMode": "approval-required"},
                "appearance": {"alwaysOnTop": true, "zoom": 1.25},
            }),
        )
        .unwrap();
        assert_eq!(ok.general.default_permission_mode, "approval-required");
        assert!(ok.appearance.always_on_top);
        assert_eq!(ok.appearance.zoom, 1.25);
        assert_eq!(ok.network.mode, "direct");

        assert!(validate_workbench_patch(&base, &json!({"unknown": {}})).is_err());
        assert!(validate_workbench_patch(&base, &json!({"appearance": {"zoom": 1.17}})).is_err());
        assert!(
            validate_workbench_patch(&base, &json!({"general": {"preventSleep": "battery"}}))
                .is_err()
        );
    }

    #[test]
    fn network_proxy_validation_and_atomicity() {
        let base = WorkbenchSettings::default();
        let good = validate_workbench_patch(
            &base,
            &json!({"network": {
                "mode": "custom",
                "proxyUrl": "http://127.0.0.1:7890",
                "noProxy": "localhost, 127.0.0.1, .example.com, localhost"
            }}),
        )
        .unwrap();
        assert_eq!(good.network.no_proxy, "localhost,127.0.0.1,.example.com");
        assert_eq!(
            good.network.transport_cache_key(),
            "custom|http://127.0.0.1:7890|localhost,127.0.0.1,.example.com"
        );

        for bad_url in [
            "ftp://127.0.0.1:21",
            "socks5://127.0.0.1:1080",
            "http://user:pass@127.0.0.1:8080",
            "http://127.0.0.1:8080/path",
            "not-a-url",
        ] {
            let err = validate_workbench_patch(
                &base,
                &json!({"network": {"mode": "custom", "proxyUrl": bad_url}}),
            );
            assert!(err.is_err(), "should reject {bad_url}");
        }
        assert!(validate_workbench_patch(&base, &json!({"network": {"mode": "custom"}})).is_err());
        assert!(
            validate_workbench_patch(&base, &json!({"network": {"noProxy": "http://x"}})).is_err()
        );
    }

    #[test]
    fn sqlite_persistence_is_atomic_and_lenient_on_corrupt_rows() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let saved = save_workbench_settings_patch(
            base,
            &json!({"general": {"defaultPermissionMode": "auto", "preventSleep": "ac"}}),
        )
        .unwrap();
        assert_eq!(saved.general.default_permission_mode, "auto");
        let loaded = load_workbench_settings(base);
        assert_eq!(loaded, saved);

        let bad = save_workbench_settings_patch(
            base,
            &json!({"network": {"mode": "custom"}, "general": {"unknownField": true}}),
        );
        assert!(bad.is_err(), "cross-field invalid patch must fail");
        assert_eq!(
            load_workbench_settings(base),
            saved,
            "failed patch must not partially persist"
        );

        let conn = open_db(&workspace_db_path(base)).unwrap();
        conn.execute(
            "UPDATE app_settings SET value_json=?1 WHERE key=?2",
            params![r#"{"general":{"defaultPermissionMode":"auto-accept-edits","preventSleep":"bogus","extra":1}}"#, WORKBENCH_SETTINGS_KEY],
        )
        .unwrap();
        let repaired = load_workbench_settings(base);
        assert_eq!(
            repaired.general.default_permission_mode,
            "auto-accept-edits"
        );
        assert_eq!(repaired.general.prevent_sleep, "off");

        conn.execute(
            "UPDATE app_settings SET value_json=?1 WHERE key=?2",
            params![r#"{"network":{"mode":"custom","proxyUrl":"http://127.0.0.1:7890"},"unknownSection":{"x":1}}"#, WORKBENCH_SETTINGS_KEY],
        )
        .unwrap();
        let custom = load_workbench_settings(base);
        assert_eq!(custom.network.mode, "custom");
        assert_eq!(custom.network.proxy_url, "http://127.0.0.1:7890");
    }

    #[test]
    fn permission_fallback_and_agent_proxy_env_rules() {
        assert_eq!(
            resolve_ai_permission_mode(None, "approval-required"),
            "approval-required"
        );
        assert_eq!(
            resolve_ai_permission_mode(Some("auto"), "approval-required"),
            "auto"
        );
        assert_eq!(
            resolve_ai_permission_mode(Some("strict_readonly"), "auto"),
            "approval-required"
        );
        assert_eq!(
            resolve_ai_permission_mode(Some("invalid"), "bogus"),
            "full-access"
        );

        let mut cmd = Command::new("dummy");
        cmd.env("HTTP_PROXY", "http://old:1");
        apply_agent_network_proxy(
            &mut cmd,
            &NetworkWorkbenchSettings {
                mode: "custom".into(),
                proxy_url: "http://127.0.0.1:7890".into(),
                no_proxy: "localhost".into(),
            },
        );
        let gets: Vec<_> = cmd.get_envs().collect();
        assert!(gets.iter().any(|(k, v)| *k == "HTTPS_PROXY"
            && *v == Some(std::ffi::OsStr::new("http://127.0.0.1:7890"))));
        assert!(
            gets.iter()
                .any(|(k, v)| *k == "NO_PROXY" && *v == Some(std::ffi::OsStr::new("localhost")))
        );

        let mut direct = Command::new("dummy");
        direct.env("HTTPS_PROXY", "http://old:1");
        apply_agent_network_proxy(&mut direct, &NetworkWorkbenchSettings::default());
        let cleared: Vec<_> = direct.get_envs().collect();
        assert!(
            cleared
                .iter()
                .any(|(k, v)| *k == "HTTPS_PROXY" && v.is_none())
        );
    }

    #[test]
    fn sleep_decision_table() {
        assert!(!should_prevent_sleep("off", true));
        assert!(!should_prevent_sleep("off", false));
        assert!(should_prevent_sleep("ac", true));
        assert!(!should_prevent_sleep("ac", false));
        assert!(should_prevent_sleep("always", true));
        assert!(should_prevent_sleep("always", false));
    }

    mod storage_tests {
        use super::*;
        use std::{
            fs,
            path::PathBuf,
            sync::atomic::{AtomicU64, Ordering},
        };

        static NEXT_CASE: AtomicU64 = AtomicU64::new(1);
        const BRIDGE_TEMP_ROOT: &str = r"D:\OpenSilk-KS07-20261226\temp";

        fn new_fixture(label: &str) -> PathBuf {
            let base = PathBuf::from(BRIDGE_TEMP_ROOT);
            fs::create_dir_all(&base).unwrap();
            let id = NEXT_CASE.fetch_add(1, Ordering::Relaxed);
            let dir = base.join(format!(
                "ks07-bridge-{}-{}-{}",
                std::process::id(),
                id,
                label
            ));
            fs::create_dir(&dir).unwrap();
            dir
        }

        #[test]
        fn storage_summary_rejects_unconfirmed_extra_path_and_unknown_scope() {
            let dir = new_fixture("strict_request");
            fs::create_dir_all(dir.join("cache")).unwrap();
            fs::write(dir.join("cache/a.bin"), vec![1u8; 128]).unwrap();

            let bad_requests = [
                json!({}),
                json!({ "scope": "cache" }),
                json!({ "confirmed": true }),
                json!({ "scope": "cache", "confirmed": false }),
                json!({ "scope": "cache", "confirmed": 1 }),
                json!({ "scope": "cache", "confirmed": "true" }),
                json!({ "scope": "all", "confirmed": true }),
                json!({ "scope": "", "confirmed": true }),
                json!({ "scope": 1, "confirmed": true }),
                json!({ "scope": "cache", "confirmed": true, "path": "C:\\" }),
                json!({ "scope": "cache", "confirmed": true, "workspace": "D:\\" }),
                json!({ "scope": "database", "confirmed": true, "maxEntries": 1 }),
                json!([{ "scope": "cache", "confirmed": true }]),
                Value::Null,
            ];
            for bad in bad_requests {
                assert!(
                    workbench_settings_action(&dir, "storage_summary", &bad).is_err(),
                    "must reject {bad}"
                );
            }
            assert!(
                !workspace_db_path(&dir).exists(),
                "storage_summary must never create or write host settings DB"
            );
            assert!(workbench_storage_summary(&dir, "everything").is_err());
            assert_eq!(fs::read(dir.join("cache/a.bin")).unwrap(), vec![1u8; 128]);
            let _ = fs::remove_dir_all(&dir);
        }

        #[test]
        fn storage_summary_returns_selected_scope_only_without_paths_or_mutations() {
            let dir = new_fixture("scoped_sizes");
            fs::create_dir_all(dir.join("cache/sub")).unwrap();
            fs::write(dir.join("opensilk.sqlite"), vec![1u8; 1200]).unwrap();
            fs::write(dir.join("opensilk.sqlite-wal"), vec![2u8; 30]).unwrap();
            fs::write(dir.join("cache/a.bin"), vec![3u8; 300]).unwrap();
            fs::write(dir.join("cache/sub/b.bin"), vec![4u8; 150]).unwrap();
            let secret_name = "ks07-secret-sentinel-never-in-output.bin";
            fs::write(dir.join(secret_name), vec![5u8; 99_999]).unwrap();

            let before_settings = load_workbench_settings(&dir);
            let db_out = workbench_settings_action(
                &dir,
                "storage_summary",
                &json!({ "scope": "database", "confirmed": true }),
            )
            .unwrap();
            assert_eq!(db_out["ok"], true);
            assert_eq!(db_out["storage"]["scope"], "database");
            assert_eq!(db_out["storage"]["status"], "complete");
            assert_eq!(db_out["storage"]["bytes"], 1230);
            assert_eq!(db_out["storage"]["missingSidecars"], 1);
            assert!(db_out.get("settings").is_none(), "must not trigger host zoom/always-on-top hooks");
            assert!(db_out.get("storage").is_some());

            let cache_out = workbench_settings_action(
                &dir,
                "storage_summary",
                &json!({ "scope": "cache", "confirmed": true }),
            )
            .unwrap();
            assert_eq!(cache_out["storage"]["scope"], "cache");
            assert_eq!(cache_out["storage"]["bytes"], 450, "database and workspace sentinel excluded");
            assert_eq!(cache_out["storage"]["fileCount"], 2);
            assert_eq!(cache_out["storage"]["directoryCount"], 1);
            assert_eq!(cache_out["storage"]["truncated"], false);
            assert_eq!(cache_out["storage"]["measurementKind"], "logicalBytes");
            assert_eq!(cache_out["storage"]["pathPinned"], true);
            assert!(cache_out["storage"]["entriesScanned"].as_u64().is_some());

            let after_settings = load_workbench_settings(&dir);
            assert_eq!(before_settings, after_settings, "storage summary must not change settings");
            assert_eq!(fs::metadata(dir.join("opensilk.sqlite")).unwrap().len(), 1200);

            for out in [db_out, cache_out] {
                let text = serde_json::to_string(&out).unwrap();
                assert!(!text.contains(secret_name));
                assert!(!text.contains("workspacePath"));
                assert!(!text.contains("databasePath"));
                assert!(!text.contains(&dir.to_string_lossy().to_string()));
            }
            let _ = fs::remove_dir_all(&dir);
        }

        #[test]
        fn prior_get_and_patch_settings_contract_remains_unchanged() {
            let dir = new_fixture("settings_compat");
            let got = workbench_settings_action(&dir, "get", &json!({})).unwrap();
            assert_eq!(got["ok"], true);
            assert!(got["settings"].is_object());
            assert!(got["desktopPrefs"].is_object());
            assert!(got.get("preventSleepSupported").is_some());
            assert!(got.get("storage").is_none());

            let patched = workbench_settings_action(
                &dir,
                "patch",
                &json!({ "network": { "mode": "direct", "preventSleepIgnored": true } }),
            );
            assert!(patched.is_err(), "unknown patch fields still strictly rejected");

            let valid = workbench_settings_action(
                &dir,
                "patch",
                &json!({ "network": { "mode": "direct" } }),
            )
            .unwrap();
            assert_eq!(valid["settings"]["network"]["mode"], "direct");
            assert!(valid.get("storage").is_none());
            let _ = fs::remove_dir_all(&dir);
        }
    }
}
