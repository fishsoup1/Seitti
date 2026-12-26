//! Model profile commands are available only to the bundled studio UI.
//! The embedded browser cannot reach the profile store, credentials, or suggestions.
use crate::{
    code_task_import_commands::{CallerContext, CodeTaskImportHost},
    commands::{Host, confirm, lock},
};
use opensilk::{
    Result,
    annotation_contract::{AnnotationSidecar, ValidatedAnnotationPlan},
    model_client::{Mapping, Request, annotation_error_code, review_code_annotation},
    model_jailbreak::{self, JailbreakConfig},
    model_profiles::{self, Change, Selection, Snapshot},
    provider_auth::{
        self, CliAuthView, CliInstallResult, CliProviderView, CliUpdateView, HttpProbeResult,
        OpenRouterOAuthView,
    },
};
use serde::Deserialize;
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{State, Webview, WebviewWindow};

fn workspace(view: &Webview, host: &Host) -> Result<PathBuf> {
    let url = view.url().map_err(|_| "无法识别请求来源。")?;
    if view.label() != "main" || !opensilk::is_local_tauri_url(&url) {
        return Err("只允许在工作台主窗口管理模型连接。".into());
    }
    let state = lock(host)?;
    if state.stage != 0 {
        return Err("自测不会读取真实模型配置。".into());
    }
    Ok(state.base.clone())
}

#[tauri::command]
pub async fn draft_model_profiles(webview: Webview, host: State<'_, Host>) -> Result<Snapshot> {
    let base = workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || model_profiles::list(base))
        .await
        .map_err(|_| "未完成模型配置读取。")?
}
#[tauri::command]
pub async fn draft_model_save(
    webview: Webview,
    host: State<'_, Host>,
    change: Change,
) -> Result<Snapshot> {
    let base = workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || model_profiles::save(base, change))
        .await
        .map_err(|_| "未完成模型配置保存。")?
}
#[tauri::command]
pub async fn draft_model_remove(
    webview: Webview,
    host: State<'_, Host>,
    revision: String,
    profile_id: String,
) -> Result<Snapshot> {
    let base = workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || model_profiles::remove(base, revision, profile_id))
        .await
        .map_err(|_| "未完成模型连接移除。")?
}
#[tauri::command]
pub async fn draft_model_prefer(
    webview: Webview,
    host: State<'_, Host>,
    revision: String,
    target: Option<Selection>,
) -> Result<Snapshot> {
    let base = workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || model_profiles::prefer(base, revision, target))
        .await
        .map_err(|_| "未完成默认选择保存。")?
}

#[tauri::command]
pub async fn model_jailbreak_list(
    webview: Webview,
    host: State<'_, Host>,
) -> Result<std::collections::BTreeMap<String, JailbreakConfig>> {
    let base = workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || model_jailbreak::list(&base))
        .await
        .map_err(|_| "未完成模型破甲配置读取。")?
}

#[tauri::command]
pub async fn model_jailbreak_save(
    webview: Webview,
    host: State<'_, Host>,
    model_key: String,
    config: JailbreakConfig,
) -> Result<std::collections::BTreeMap<String, JailbreakConfig>> {
    let base = workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || model_jailbreak::save(&base, &model_key, config))
        .await
        .map_err(|_| "未完成模型破甲配置保存。")?
}

#[tauri::command]
pub async fn model_jailbreak_remove(
    webview: Webview,
    host: State<'_, Host>,
    model_key: String,
) -> Result<std::collections::BTreeMap<String, JailbreakConfig>> {
    let base = workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || model_jailbreak::remove(&base, &model_key))
        .await
        .map_err(|_| "未完成模型破甲配置移除。")?
}

static IN_FLIGHT: AtomicBool = AtomicBool::new(false);
struct Slot;
impl Drop for Slot {
    fn drop(&mut self) {
        IN_FLIGHT.store(false, Ordering::Release);
    }
}
#[tauri::command]
pub async fn draft_suggest(
    webview: Webview,
    host: State<'_, Host>,
    request: Request,
) -> Result<Mapping> {
    let base = workspace(&webview, &host)?;
    if IN_FLIGHT.swap(true, Ordering::Acquire) {
        return Err("上一条建议仍在处理中。".into());
    }
    let _slot = Slot;
    let reviewed = request.review(base)?;
    let text = reviewed.confirmation();
    let ok = tauri::async_runtime::spawn_blocking(move || confirm("确认发送字段结构", &text))
        .await
        .map_err(|_| "未完成发送确认。")?;
    if !ok {
        return Err("已取消，未发送任何结构。".into());
    }
    workspace(&webview, &host)?;
    reviewed.send().await
}

#[tauri::command]
pub async fn provider_cli_list(
    webview: Webview,
    host: State<'_, Host>,
    refresh: Option<bool>,
) -> Result<Vec<CliProviderView>> {
    let base = workspace(&webview, &host)?;
    let force = refresh.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || provider_auth::list_cli_providers_cached(&base, force))
        .await
        .map_err(|_| "未完成本机 CLI 检测。".into())
}

#[tauri::command]
pub async fn provider_cli_auth_start(
    webview: Webview,
    host: State<'_, Host>,
    provider_id: String,
    method: Option<String>,
) -> Result<CliAuthView> {
    let base = workspace(&webview, &host)?;
    let auth_method = method.unwrap_or_else(|| "browser".to_owned());
    tauri::async_runtime::spawn_blocking(move || {
        provider_auth::start_cli_auth(&base, &provider_id, &auth_method)
    })
    .await
    .map_err(|_| "未完成 CLI 网页登录启动。")?
}

#[tauri::command]
pub async fn provider_cli_auth_poll(
    webview: Webview,
    host: State<'_, Host>,
    session_id: String,
) -> Result<CliAuthView> {
    let base = workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || provider_auth::poll_cli_auth(&base, &session_id))
        .await
        .map_err(|_| "未完成 CLI 登录状态查询。")?
}

#[tauri::command]
pub async fn provider_cli_auth_submit(
    webview: Webview,
    host: State<'_, Host>,
    session_id: String,
    code: String,
) -> Result<CliAuthView> {
    workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || provider_auth::submit_cli_auth_code(&session_id, &code))
        .await
        .map_err(|_| "未完成授权码提交。")?
}

#[tauri::command]
pub async fn provider_cli_auth_cancel(
    webview: Webview,
    host: State<'_, Host>,
    session_id: String,
) -> Result<CliAuthView> {
    workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || provider_auth::cancel_cli_auth(&session_id))
        .await
        .map_err(|_| "未完成登录取消。")?
}

#[tauri::command]
pub async fn provider_cli_logout(
    webview: Webview,
    host: State<'_, Host>,
    provider_id: String,
) -> Result<Vec<CliProviderView>> {
    let base = workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || provider_auth::logout_cli_provider(&base, &provider_id))
        .await
        .map_err(|_| "未完成 CLI 退出登录。")?
}

#[tauri::command]
pub async fn provider_cli_prefer(
    webview: Webview,
    host: State<'_, Host>,
    provider_id: Option<String>,
    model: Option<String>,
) -> Result<Vec<CliProviderView>> {
    let base = workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || {
        provider_auth::prefer_cli_provider(&base, provider_id, model)
    })
    .await
    .map_err(|_| "未完成默认 CLI 保存。")?
}

#[tauri::command]
pub async fn provider_cli_install(
    webview: Webview,
    host: State<'_, Host>,
    provider_id: String,
) -> Result<CliInstallResult> {
    workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || {
        provider_auth::install_cli_provider(&provider_id)
    })
    .await
    .map_err(|_| "未完成 CLI 安装。")?
}

#[tauri::command]
pub async fn provider_cli_check_update(
    webview: Webview,
    host: State<'_, Host>,
    provider_id: String,
) -> Result<CliUpdateView> {
    workspace(&webview, &host)?;
    provider_auth::check_cli_update(&provider_id).await
}

#[tauri::command]
pub async fn provider_cli_update(
    webview: Webview,
    host: State<'_, Host>,
    provider_id: String,
) -> Result<CliInstallResult> {
    workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || {
        provider_auth::update_cli_provider(&provider_id)
    })
    .await
    .map_err(|_| "未完成 CLI 更新。")?
}

#[tauri::command]
pub async fn provider_openrouter_oauth_start(
    webview: Webview,
    host: State<'_, Host>,
) -> Result<OpenRouterOAuthView> {
    let base = workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || provider_auth::start_openrouter_oauth(&base))
        .await
        .map_err(|_| "未完成 OpenRouter 授权启动。")?
}

#[tauri::command]
pub async fn provider_openrouter_oauth_poll(
    webview: Webview,
    host: State<'_, Host>,
    session_id: String,
) -> Result<OpenRouterOAuthView> {
    let base = workspace(&webview, &host)?;
    provider_auth::poll_openrouter_oauth(base, session_id).await
}

#[tauri::command]
pub async fn provider_openrouter_oauth_cancel(
    webview: Webview,
    host: State<'_, Host>,
    session_id: String,
) -> Result<OpenRouterOAuthView> {
    workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || provider_auth::cancel_openrouter_oauth(&session_id))
        .await
        .map_err(|_| "未完成 OpenRouter 授权取消。")?
}

#[tauri::command]
pub async fn provider_open_external_url(
    webview: Webview,
    host: State<'_, Host>,
    url: String,
) -> Result<String> {
    workspace(&webview, &host)?;
    tauri::async_runtime::spawn_blocking(move || provider_auth::open_external_https(&url))
        .await
        .map_err(|_| "未能打开系统浏览器。")?
}

#[tauri::command]
pub async fn provider_test_http(
    webview: Webview,
    host: State<'_, Host>,
    profile_id: String,
) -> Result<HttpProbeResult> {
    let base = workspace(&webview, &host)?;
    provider_auth::test_http_profile(base, profile_id).await
}

// ---------------------------------------------------------------------------
// ANN4: controlled AI annotation draft command (single reviewed model send)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeAnnotationRequest {
    code_task_id: String,
    version_digest: String,
    node_ids: Vec<String>,
    revision: String,
    target: Selection,
}

static ANNOTATION_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct AnnotationSlot;
impl Drop for AnnotationSlot {
    fn drop(&mut self) {
        ANNOTATION_IN_FLIGHT.store(false, Ordering::Release);
    }
}

fn annotation_workspace(window: &WebviewWindow, host: &Host) -> Result<PathBuf> {
    let view: &Webview = window.as_ref();
    workspace(view, host)
}

fn valid_annotation_node_ids(node_ids: &[String]) -> bool {
    if !(1..=8).contains(&node_ids.len()) {
        return false;
    }
    let mut seen = HashSet::with_capacity(node_ids.len());
    node_ids.iter().all(|node_id| {
        !node_id.trim().is_empty()
            && node_id.chars().count() <= 4096
            && !node_id
                .chars()
                .any(|ch| ch.is_control() || ch == '\u{FEFF}')
            && seen.insert(node_id.as_str())
    })
}

#[tauri::command]
pub async fn draft_code_annotations(
    window: WebviewWindow,
    host: State<'_, Host>,
    code_host: State<'_, CodeTaskImportHost>,
    request: CodeAnnotationRequest,
) -> Result<AnnotationSidecar> {
    let base = annotation_workspace(&window, &host)?;
    let caller = CallerContext::from_window(&window).map_err(|error| error.code().to_string())?;
    if !valid_annotation_node_ids(&request.node_ids) {
        return Err("host-invalid-request".into());
    }
    if ANNOTATION_IN_FLIGHT.swap(true, Ordering::Acquire) {
        return Err("annotation-busy".into());
    }
    let _slot = AnnotationSlot;

    let plan = {
        let host_handle = code_host.inner().clone();
        let caller = caller.clone();
        let code_task_id = request.code_task_id.clone();
        let version_digest = request.version_digest.clone();
        let node_ids = request.node_ids.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<ValidatedAnnotationPlan> {
            let (graph, outline) = host_handle
                .prepare_annotation_context(&caller, &code_task_id, &version_digest, &node_ids)
                .map_err(|error| error.code().to_string())?;
            ValidatedAnnotationPlan::from_outline(outline, &version_digest, &node_ids, &graph)
                .map_err(annotation_error_code)
        })
        .await
        .map_err(|_| "annotation-unavailable".to_string())??
    };

    let review = {
        let base = base.clone();
        let code_task_id = request.code_task_id.clone();
        let revision = request.revision.clone();
        let target = request.target.clone();
        tauri::async_runtime::spawn_blocking(move || {
            review_code_annotation(base, &code_task_id, &revision, &target, plan)
        })
        .await
        .map_err(|_| "annotation-unavailable".to_string())??
    };

    if let Some(sidecar) = review.cached_sidecar() {
        if sidecar.version_id() != request.version_digest.as_str() {
            return Err("annotation-version-mismatch".into());
        }
        let host_handle = code_host.inner().clone();
        let caller = caller.clone();
        let code_task_id = request.code_task_id.clone();
        let version_digest = request.version_digest.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<()> {
            host_handle
                .ensure_annotation_version(&caller, &code_task_id, &version_digest)
                .map_err(|error| error.code().to_string())?;
            review.revalidate_model()
        })
        .await
        .map_err(|_| "annotation-unavailable".to_string())??;
        annotation_workspace(&window, &host)?;
        return Ok(sidecar);
    }

    let text = review.confirmation();
    let ok = tauri::async_runtime::spawn_blocking(move || confirm("确认发送静态结构", &text))
        .await
        .map_err(|_| "annotation-unavailable".to_string())?;
    if !ok {
        return Err("annotation-cancelled".into());
    }

    // After explicit native consent, re-check the main window, stage and the
    // exact active task version before any network call. No store lock is held
    // across the model request.
    annotation_workspace(&window, &host)?;
    let post_confirm_caller =
        CallerContext::from_window(&window).map_err(|error| error.code().to_string())?;
    {
        let host_handle = code_host.inner().clone();
        let code_task_id = request.code_task_id.clone();
        let version_digest = request.version_digest.clone();
        tauri::async_runtime::spawn_blocking(move || {
            host_handle
                .ensure_annotation_version(&post_confirm_caller, &code_task_id, &version_digest)
                .map_err(|error| error.code().to_string())
        })
        .await
        .map_err(|_| "annotation-unavailable".to_string())??;
    }

    let sidecar = review.send_uncached().await?;

    annotation_workspace(&window, &host)?;
    let post_response_caller =
        CallerContext::from_window(&window).map_err(|error| error.code().to_string())?;
    let host_handle = code_host.inner().clone();
    let code_task_id = request.code_task_id.clone();
    let version_digest = request.version_digest.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<AnnotationSidecar> {
        host_handle
            .ensure_annotation_version(&post_response_caller, &code_task_id, &version_digest)
            .map_err(|error| error.code().to_string())?;
        review.revalidate_model()?;
        if sidecar.version_id() != version_digest.as_str() {
            return Err("annotation-version-mismatch".into());
        }
        review.store_cached(sidecar.clone());
        Ok(sidecar)
    })
    .await
    .map_err(|_| "annotation-unavailable".to_string())?
}

#[cfg(test)]
mod annotation_request_tests {
    use super::{CodeAnnotationRequest, valid_annotation_node_ids};
    use serde_json::json;

    fn valid_value() -> serde_json::Value {
        json!({
            "codeTaskId": "task-1",
            "versionDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "nodeIds": ["node-1"],
            "revision": "11111111111111111111111111111111",
            "target": {
                "profileId": "0123456789abcdef0123456789abcdef",
                "model": "fixture-model"
            }
        })
    }

    #[test]
    fn request_accepts_only_exact_camel_case_fields() {
        let parsed: CodeAnnotationRequest = serde_json::from_value(valid_value()).unwrap();
        assert_eq!(parsed.code_task_id, "task-1");
        assert_eq!(parsed.node_ids, vec!["node-1".to_string()]);
        assert_eq!(parsed.target.model, "fixture-model");

        let mut extra = valid_value();
        extra["url"] = json!("https://example.test/");
        assert!(serde_json::from_value::<CodeAnnotationRequest>(extra).is_err());

        let mut wrong_case = valid_value();
        let value = wrong_case.as_object_mut().unwrap();
        let code_task_id = value.remove("codeTaskId").unwrap();
        value.insert("code_task_id".to_string(), code_task_id);
        assert!(serde_json::from_value::<CodeAnnotationRequest>(wrong_case).is_err());

        let mut extra_target = valid_value();
        extra_target["target"]["endpoint"] = json!("https://example.test/");
        assert!(serde_json::from_value::<CodeAnnotationRequest>(extra_target).is_err());
    }

    #[test]
    fn node_ids_are_bounded_and_unique() {
        assert!(valid_annotation_node_ids(&["n1".to_string()]));
        assert!(!valid_annotation_node_ids(&[]));
        let nine: Vec<String> = (0..9).map(|index| format!("n{index}")).collect();
        assert!(!valid_annotation_node_ids(&nine));
        assert!(!valid_annotation_node_ids(&["n1".to_string(), "n1".to_string()]));
        assert!(!valid_annotation_node_ids(&["   ".to_string()]));
    }
}
