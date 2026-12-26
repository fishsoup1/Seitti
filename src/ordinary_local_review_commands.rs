//! Thin Tauri async adapter for the optional localhost ordinary rule review helper.
//!
//! All validation, confirmation checks, networking and response verification live
//! in `ordinary_local_review_protocol`; this module only checks that the call comes
//! from the ordinary workbench main/reopened app webview and hops off the UI thread.

use serde_json::Value;

#[tauri::command]
pub async fn ordinary_local_review_v1(
    window: tauri::WebviewWindow,
    port: u32,
    request: String,
    confirmed: bool,
) -> Result<Value, String> {
    let u = window
        .url()
        .map_err(|_| "本机服务窗口校验失败。".to_string())?;
    if !matches!(window.label(), "main" | "reopened")
        || !(matches!(
            (u.scheme(), u.host_str()),
            ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))
        ) && u.port().is_none()
            && matches!(u.path(), "/" | "/index.html"))
    {
        return Err("本机服务仅接受普通工作台窗口调用。".to_string());
    }
    let port = u16::try_from(port).map_err(|_| "本机服务端口无效。".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::ordinary_local_review_protocol::review_value(port, &request, confirmed)
            .map_err(|error| error.message().to_string())
    })
    .await
    .map_err(|_| "本机服务暂不可用。".to_string())?
}