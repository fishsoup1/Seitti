//! Native, unprivileged browser occupying the trusted shell's right-hand tab.
//! The trusted shell sends bounds and an explicitly opened HTTP(S) address; the isolated page has no Tauri bridge.
use serde::Deserialize;
use url::Url;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Bounds {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
pub enum Update {
    Show { seq: u64, bounds: Bounds, #[serde(default)] address: Option<String>, #[serde(default)] full: bool },
    Hide { seq: u64 },
    Close { seq: u64 },
}

impl Update {
    #[cfg(windows)]
    fn seq(&self) -> u64 {
        match *self {
            Self::Show { seq, .. } | Self::Hide { seq } | Self::Close { seq } => seq,
        }
    }
}

fn trusted_shell(label: &str, url: &Url) -> bool {
    label == "main"
        && matches!(
            (url.scheme(), url.host_str()),
            ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))
        )
        && matches!(url.path(), "/" | "/index.html")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

#[tauri::command]
pub async fn open_web_lab(window: tauri::WebviewWindow, update: Update) -> Result<(), String> {
    if !window
        .url()
        .is_ok_and(|u| trusted_shell(window.label(), &u))
    {
        return Err("只能从工作台主窗口打开网页实验室".into());
    }
    #[cfg(windows)]
    {
        let parent = window.hwnd().map_err(|_| "找不到工作台主窗口")?.0 as isize;
        let shell=window.clone();
        let dark=window.theme().unwrap_or(crate::WORKBENCH_THEME)==tauri::Theme::Dark;
        let (sent, mut received) = tauri::async_runtime::channel(1);
        window
            .run_on_main_thread(move || {
                native::bind_focus(parent, move |command| {
                    if shell.url().is_ok_and(|u|trusted_shell(shell.label(),&u)){
                        let script=match command {
                            native::FocusCommand::Single => "window.dispatchEvent(new Event('cc-focus-single'))",
                            native::FocusCommand::Batch => "window.dispatchEvent(new Event('cc-focus-batch'))",
                            native::FocusCommand::Preview => "window.dispatchEvent(new Event('cc-focus-preview'))",
                            native::FocusCommand::SelectAll => "window.dispatchEvent(new Event('cc-focus-select-all'))",
                            native::FocusCommand::Undo => "window.dispatchEvent(new Event('cc-focus-undo'))",
                            native::FocusCommand::Escape => "window.dispatchEvent(new Event('cc-focus-escape'))",
                            native::FocusCommand::Return => "window.dispatchEvent(new Event('cc-focus-return'))",
                        };
                        let _=shell.eval(script);
                    }
                });
                let _ = sent.try_send(native::update_with_appearance(parent, update, dark));
            })
            .map_err(|_| "无法切换网页实验室")?;
        received.recv().await.ok_or("网页实验室未响应")?
    }
    #[cfg(not(windows))]
    {
        let _ = update;
        Err("网页实验室需要 Windows 和 Microsoft Edge WebView2".into())
    }
}

#[cfg(windows)]
pub(crate) fn sync_window_appearance(window:&tauri::WebviewWindow, theme:tauri::Theme) {
    if let Ok(hwnd)=window.hwnd() {
        // Called on the native window's event thread; this never crosses to a site.
        let _=native::theme_changed(hwnd.0 as isize, theme==tauri::Theme::Dark);
    }
}

#[cfg(any(windows, test))]
fn web_address(input: &str) -> Option<Url> {
    if input.is_empty()
        || input.len() > 8192
        || input.chars().any(char::is_control)
        || input.contains('\\')
        || !input.split_once("://").is_some_and(|(scheme, host)| {
            matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https")
                && !host.starts_with('/')
                && !host
                    .split(['/', '?', '#'])
                    .next()
                    .unwrap_or_default()
                    .contains('@')
        })
    {
        return None;
    }
    let url = Url::parse(input).ok()?;
    let host = url.host_str()?.trim_end_matches('.');
    if host.is_empty()
        || matches!(
            host,
            "tauri.localhost" | "ipc.localhost" | "asset.localhost"
        )
        || !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > 8192
    {
        return None;
    }
    Some(url)
}

#[cfg(windows)]
mod native;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_lab_reserved_urls_are_not_web_targets() {
        for s in [
            "javascript:1",
            "file:///D:/x.html",
            "data:text/html,x",
            "about:blank",
            "edge://settings",
            "blob:https://example.org",
            "https:///example.org",
            "http://",
            "http://u:p@example.org/",
            "http://@example.org/",
            "https://user@example.org/",
            "https://IPC.localhost./a",
            "http://tauri.localhost",
            "https://asset.localhost/foo",
            "tauri://localhost",
            "http://foo\\bar/",
            "http://ex\nample.org",
            "ftp://example.org",
        ] {
            assert!(web_address(s).is_none(), "{s}");
        }
        assert!(web_address(&format!("https://example.org/{}", "a".repeat(8192))).is_none());
        assert!(web_address("https://example.org/a?b=2&b=3#c").is_some());
        assert!(web_address("http://127.0.0.1:8080/本地页面").is_some());
    }

    #[test]
    fn web_lab_only_from_main_local_document() {
        let main = Url::parse("http://tauri.localhost/index.html").unwrap();
        assert!(trusted_shell("main", &main));
        assert!(!trusted_shell("other", &main));
        for s in [
            "about:blank",
            "https://example.org/",
            "http://tauri.localhost/other.html",
            "http://tauri.localhost:8080/",
            "https://tauri.localhost.example.org/",
            "http://tauri.localhost/?x=1",
            "http://ipc.localhost/",
        ] {
            assert!(!trusted_shell("main", &Url::parse(s).unwrap()));
        }
    }

    #[test]
    fn web_lab_spot_action_accepts_only_valid_selectors() {
        let action: PickAction = serde_json::from_str(
            r#"{"spot":{"selectors":[{"kind":"xpath","selector":"//a[@title=\"x\"]","all":true},{"kind":"css","selector":".next","all":false}]}}"#,
        )
        .unwrap();
        let PickAction::Spot { selectors } = action else { panic!("spot action expected") };
        assert_eq!(selectors.len(), 2);
        let script = spot_script(&selectors).unwrap();
        assert!(script.contains(r#"\"x\""#));
        assert!(script.contains(r#""all":true"#));

        let empty = spot_script(&[]).unwrap();
        assert!(empty.ends_with(")([])"));
        assert!(
            spot_script(&[SpotSelector { kind: "jquery".into(), selector: "#a".into(), all: false }])
                .unwrap_err()
                .contains("定位方式")
        );
        assert!(
            spot_script(&[SpotSelector { kind: "css".into(), selector: "a".repeat(4097), all: false }])
                .unwrap_err()
                .contains("过长")
        );
        assert!(
            spot_script(&vec![
                SpotSelector { kind: "css".into(), selector: ".x".into(), all: false };
                25
            ])
            .unwrap_err()
            .contains("24")
        );
    }
}


#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpotSelector {
    pub kind: String,
    pub selector: String,
    #[serde(default)]
    pub all: bool,
}

#[cfg(any(windows, test))]
fn spot_script(selectors: &[SpotSelector]) -> Result<String, String> {
    if selectors.len() > 24 {
        return Err("最多同时定位 24 个元素。".into());
    }
    let mut clean = Vec::with_capacity(selectors.len());
    for item in selectors {
        let kind = match item.kind.trim() {
            "xpath" => "xpath",
            "css" => "css",
            _ => return Err("不支持的网页定位方式。".into()),
        };
        let selector = item.selector.trim();
        if selector.is_empty() {
            continue;
        }
        if selector.len() > 4096 || selector.chars().any(|c| c == '\0') {
            return Err("元素选择器过长或无效，无法在页面中定位。".into());
        }
        clean.push(serde_json::json!({
            "kind": kind,
            "selector": selector,
            "all": item.all,
        }));
    }
    let payload = serde_json::to_string(&clean).map_err(|_| "无法生成元素定位脚本。".to_owned())?;
    Ok(format!("({})({payload})", include_str!("web_lab/spot.js")))
}

/// The isolated renderer cannot call this endpoint; only the local Tauri shell
/// can request a fixed picker script. No script source is accepted from the renderer.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PickAction {
    Arm, Single, AuthorArm, AuthorSingle, Pager, SelectAll, Children, Undo, Pulse, Read, Cancel, Verify,
    Sync { fields: u32, #[serde(rename = "loop")] is_loop: bool },
    Hint { visible: bool },
    Spot { selectors: Vec<SpotSelector> },
}

type PickResult = Result<serde_json::Value, String>;

#[tauri::command]
pub async fn pick_web_lab(window: tauri::WebviewWindow, action: PickAction) -> PickResult {
    if !window.url().is_ok_and(|url| trusted_shell(window.label(), &url)) {
        return Err("只能在工作台内使用网页点选。".into());
    }
    #[cfg(windows)]
    {
        let parent = window.hwnd().map_err(|_| "找不到工作台窗口")?.0 as isize;
        let (tx, mut rx) = tauri::async_runtime::channel(1);
        window.run_on_main_thread(move || native::pick(parent, action, tx))
            .map_err(|_| "无法调度网页点选")?;
        tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv()).await
            .map_err(|_| "网页没有响应，请取消后重试。")?
            .ok_or_else(|| "网页已经关闭".to_owned())?
    }
    #[cfg(not(windows))]
    {
        let _ = action;
        Err("网页点选需要 Windows WebView2。".into())
    }
}

#[tauri::command]
pub async fn export_web_lab_element(
    window: tauri::WebviewWindow,
    host: tauri::State<'_, crate::commands::Host>,
) -> Result<Option<std::path::PathBuf>, String> {
    if !window.url().is_ok_and(|url| trusted_shell(window.label(), &url)) {
        return Err("只能从工作台主窗口保存元素截图。".into());
    }
    #[cfg(windows)]
    {
        let raw = window.hwnd().map_err(|_| "找不到工作台窗口")?.0 as isize;
        let (send, mut receive) = tauri::async_runtime::channel(1);
        window.run_on_main_thread(move || native::element_capture::selected(raw, send))
            .map_err(|_| "无法调度浏览器截图。")?;
        let png = tokio::time::timeout(std::time::Duration::from_secs(8), receive.recv())
            .await.map_err(|_| "浏览器没有响应，请重试。")?
            .ok_or("网页已关闭。")??;
        crate::studio::choose_save_async(
            host.inner().clone(),
            "网页元素".into(),
            "png".into(),
            png,
        )
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = host;
        Err("网页截图需要 Windows WebView2。".into())
    }
}
