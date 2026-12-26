//! Trusted workbench only. The remote child is a raw WRY/WebView2 with no IPC or scripts from the host.
use serde::{Deserialize, Serialize};
use url::Url;
#[path = "browser_sidebar/devtools_policy.rs"]
mod devtools_policy;
#[path = "browser_sidebar/download_policy.rs"]
mod download_policy;
#[path = "browser_sidebar/refresh_policy.rs"]
mod refresh_policy;
#[path = "browser_sidebar/selection_quote.rs"]
mod selection_quote;
#[cfg(windows)]
#[path = "browser_sidebar/chrome_debug.rs"]
mod chrome_debug;
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Op {
    Show {
        bounds: [i32; 4],
        viewport: [i32; 2],
    },
    /// Show the active tab behind one trusted menu/extension rectangle. `cutout` is a bounded
    /// guest-local logical rectangle; the native host converts it against the live guest client.
    ShowCutout {
        bounds: [i32; 4],
        viewport: [i32; 2],
        cutout: [i32; 4],
    },
    Open {
        address: String,
    },
    SelectTab { id: u8 },
    DropTab { id: u8 },
    Back,
    Forward,
    Refresh,
    Stop,
    State,
    SetZoom { percent: u16 },
    Find { term: String },
    FindNext {},
    FindPrevious {},
    FindStop {},
    Print {},
    /// Requests the native WebView2 DevTools window only for the explicitly confirmed active private
    /// loopback page. `tab` and `devtools_epoch` are the exact ownership ticket from the Snapshot:
    /// the S7-owned process-lifetime generation, never the reusable capture/download `doc_epoch`.
    #[serde(rename = "open_devtools")]
    OpenDevTools {
        tab: u8,
        devtools_epoch: u64,
    },
    /// S8: launches the one independent Google Chrome debugging window for the explicitly confirmed
    /// active private loopback page. Only the exact ownership ticket travels; native re-validates
    /// through the same S7 gate and reads the target URL from the live Tab, never from the renderer.
    #[serde(rename = "open_chrome_devtools")]
    OpenChromeDevTools {
        tab: u8,
        devtools_epoch: u64,
    },
    /// S9-B: one explicit read of the current UI Automation text selection from the verified private
    /// loopback guest. Only the trusted ownership ticket travels; the renderer never sends handles,
    /// coordinates, targets or scripts. The one-shot result rides `Snapshot.selection` and is absent
    /// from every ordinary state poll.
    #[serde(rename = "read_selection")]
    ReadSelection {
        tab: u8,
        devtools_epoch: u64,
    },
    Capture {},
    Hide,
    Close,
    ArmDownload {
        url: String,
    },
    LoadArmedDownload {},
    CancelDownloadArm {},
    SaveDownload {
        id: u64,
    },
    ClearDownloads {},
    ResetSession {},
}
pub(super) const ZOOM_PRESETS: [u16; 8] = [75, 90, 100, 110, 125, 150, 175, 200];
pub(super) const FIND_TERM_MAX_CHARS: usize = 128;
pub(super) const FIND_UNAVAILABLE: &str =
    "当前 WebView2 Runtime 不支持页面内查找，请更新 WebView2 Runtime。";
pub(super) const PRINT_UNAVAILABLE: &str =
    "当前 WebView2 Runtime 不支持网页打印，请更新 WebView2 Runtime。";
pub(super) const FIND_START_FAILED: &str =
    "页面内查找未能启动，请更新 WebView2 Runtime 后重试。";
pub(super) const FIND_READ_FAILED: &str =
    "已启动页面内查找，但无法读取匹配结果，请更新 WebView2 Runtime。";
pub(super) const CAPTURE_BUSY: &str = "截图正在处理中，请稍候。";
pub(super) const CAPTURE_STALE: &str =
    "页面或标签已变化，截图已取消，未写入文件。";
pub(super) const CAPTURE_USER_CANCELLED: &str =
    "已取消保存网页截图，未写入任何文件。";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum CaptureStateKind {
    #[default]
    Idle,
    Capturing,
    Saving,
    Saved,
    Cancelled,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CaptureStatus {
    state: CaptureStateKind,
    file_name: String,
    message: String,
}

impl CaptureStatus {
    pub(super) const fn idle() -> Self {
        Self {
            state: CaptureStateKind::Idle,
            file_name: String::new(),
            message: String::new(),
        }
    }
    pub(super) fn capturing() -> Self {
        Self {
            state: CaptureStateKind::Capturing,
            file_name: String::new(),
            message: String::new(),
        }
    }
    pub(super) fn saving() -> Self {
        Self {
            state: CaptureStateKind::Saving,
            file_name: String::new(),
            message: String::new(),
        }
    }
    pub(super) fn saved(file_name: String) -> Self {
        Self {
            state: CaptureStateKind::Saved,
            file_name,
            message: String::new(),
        }
    }
    pub(super) fn cancelled(message: &str) -> Self {
        Self {
            state: CaptureStateKind::Cancelled,
            file_name: String::new(),
            message: message.to_owned(),
        }
    }
    pub(super) fn failed(message: String) -> Self {
        Self {
            state: CaptureStateKind::Failed,
            file_name: String::new(),
            message,
        }
    }
}

impl Default for CaptureStatus {
    fn default() -> Self {
        Self::idle()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct CaptureTicket {
    id: u64,
    tab_id: u8,
    doc_epoch: u64,
    view_epoch: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct CapturePageState {
    pub(super) tab_id: u8,
    pub(super) doc_epoch: u64,
    pub(super) view_epoch: u64,
    pub(super) visible: bool,
    pub(super) loading: bool,
    pub(super) loaded: bool,
    pub(super) same_origin: bool,
}

#[derive(Debug)]
pub(super) struct CaptureBook {
    next_id: u64,
    active: Option<CaptureTicket>,
    status: CaptureStatus,
}

impl CaptureBook {
    pub(super) const fn new() -> Self {
        Self {
            next_id: 0,
            active: None,
            status: CaptureStatus::idle(),
        }
    }
    pub(super) fn status(&self) -> CaptureStatus {
        self.status.clone()
    }
    pub(super) fn is_active(&self) -> bool {
        self.active.is_some()
    }
    fn active_is(&self, ticket: CaptureTicket) -> bool {
        self.active
            .is_some_and(|active| active.id == ticket.id && active == ticket)
    }
    fn ticket_ready(ticket: CaptureTicket, page: CapturePageState) -> bool {
        page.visible
            && !page.loading
            && page.loaded
            && page.same_origin
            && page.tab_id == ticket.tab_id
            && page.doc_epoch == ticket.doc_epoch
            && page.view_epoch == ticket.view_epoch
    }
    pub(super) fn begin(&mut self, page: CapturePageState) -> Result<CaptureTicket, &'static str> {
        if self.active.is_some() {
            return Err(CAPTURE_BUSY);
        }
        self.next_id = self.next_id.wrapping_add(1);
        if self.next_id == 0 {
            self.next_id = 1;
        }
        let ticket = CaptureTicket {
            id: self.next_id,
            tab_id: page.tab_id,
            doc_epoch: page.doc_epoch,
            view_epoch: page.view_epoch,
        };
        self.active = Some(ticket);
        self.status = CaptureStatus::capturing();
        Ok(ticket)
    }
    pub(super) fn reconcile(&mut self, page: CapturePageState) -> bool {
        let Some(ticket) = self.active else {
            return false;
        };
        if Self::ticket_ready(ticket, page) {
            return false;
        }
        self.active = None;
        self.status = CaptureStatus::cancelled(CAPTURE_STALE);
        true
    }
    pub(super) fn reconcile_ticket(
        &mut self,
        ticket: CaptureTicket,
        page: CapturePageState,
    ) -> bool {
        if !self.active_is(ticket) {
            return false;
        }
        if Self::ticket_ready(ticket, page) {
            return true;
        }
        self.active = None;
        self.status = CaptureStatus::cancelled(CAPTURE_STALE);
        false
    }
    pub(super) fn abort_active(&mut self, message: &str) -> bool {
        if self.active.take().is_some() {
            self.status = CaptureStatus::cancelled(message);
            true
        } else {
            false
        }
    }
    pub(super) fn reset(&mut self) {
        self.active = None;
        self.status = CaptureStatus::idle();
    }
    pub(super) fn enter_saving(&mut self, ticket: CaptureTicket) -> bool {
        if !self.active_is(ticket) {
            return false;
        }
        self.status = CaptureStatus::saving();
        true
    }
    pub(super) fn finish_saved(&mut self, ticket: CaptureTicket, file_name: String) -> bool {
        if !self.active_is(ticket) {
            return false;
        }
        self.active = None;
        self.status = CaptureStatus::saved(file_name);
        true
    }
    pub(super) fn finish_cancelled(&mut self, ticket: CaptureTicket, message: &str) -> bool {
        if !self.active_is(ticket) {
            return false;
        }
        self.active = None;
        self.status = CaptureStatus::cancelled(message);
        true
    }
    pub(super) fn finish_failed(&mut self, ticket: CaptureTicket, message: String) -> bool {
        if !self.active_is(ticket) {
            return false;
        }
        self.active = None;
        self.status = CaptureStatus::failed(message);
        true
    }
}
pub(super) fn zoom_allowed(percent: u16) -> bool {
    ZOOM_PRESETS.contains(&percent)
}
pub(super) fn page_same_origin(origin: &str, url: Option<&str>) -> bool {
    !origin.is_empty()
        && url
            .and_then(|u| target(u))
            .is_some_and(|u| u.origin().ascii_serialization() == origin)
}
pub(super) fn page_action_error(
    action: &str,
    visible: bool,
    loading: bool,
    loaded: bool,
    same_origin: bool,
) -> Option<String> {
    if !visible {
        return Some(format!("当前浏览区域不可见，无法{action}。"));
    }
    if loading {
        return Some(format!("页面加载中，无法{action}。"));
    }
    if !loaded || !same_origin {
        return Some(format!("当前标签页没有已加载的同源网页，无法{action}。"));
    }
    None
}
pub(super) fn find_term_error(term: &str) -> Option<&'static str> {
    if term.trim().is_empty() {
        return Some("请输入要查找的文字。");
    }
    if term.chars().count() > FIND_TERM_MAX_CHARS {
        return Some("查找内容不能超过 128 个字符。");
    }
    if term.chars().any(|c| c.is_control()) {
        return Some("查找内容不能包含控制字符。");
    }
    None
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum FindStateKind {
    Idle,
    Working,
    Ready,
    Error,
}
impl Default for FindStateKind {
    fn default() -> Self {
        Self::Idle
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FindStatus {
    state: FindStateKind,
    count: i32,
    active: i32,
    generation: u64,
}
impl Default for FindStatus {
    fn default() -> Self {
        Self {
            state: FindStateKind::Idle,
            count: 0,
            active: -1,
            generation: 0,
        }
    }
}
impl FindStatus {
    pub(super) fn begin(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.state = FindStateKind::Working;
        self.count = 0;
        self.active = -1;
        self.generation
    }
    pub(super) fn reset(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.state = FindStateKind::Idle;
        self.count = 0;
        self.active = -1;
    }
    pub(super) fn complete(&mut self, generation: u64, counts: Option<(i32, i32)>) -> bool {
        if self.generation != generation || self.state != FindStateKind::Working {
            return false;
        }
        match counts {
            Some((count, active)) => {
                self.state = FindStateKind::Ready;
                self.count = count.max(0);
                self.active = active;
            }
            None => {
                self.state = FindStateKind::Error;
                self.count = 0;
                self.active = -1;
            }
        }
        true
    }
    pub(super) fn update_counts(&mut self, generation: u64, count: i32, active: i32) -> bool {
        if self.generation != generation || self.state != FindStateKind::Ready {
            return false;
        }
        self.count = count.max(0);
        self.active = active;
        true
    }
}
/// Non-sensitive S8 status exposed to the renderer: only whether OpenSilk's single owned independent
/// Chrome launch is still running. PID, profile path, executable path and URL never travel.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ChromeDebugStatus {
    running: bool,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    address: String,
    back: bool,
    forward: bool,
    loading: bool,
    notice: String,
    zoom: u16,
    find: FindStatus,
    capture: CaptureStatus,
    download: download_policy::DownloadStatus,
    /// Active private tab id and its S7-owned, process-lifetime unique document generation: the only
    /// ownership fields a DevTools confirmation ticket may carry. `devtools_epoch` is 0 when no live
    /// private WebView exists; it is never the existing `doc_epoch`.
    tab: u8,
    devtools_epoch: u64,
    /// S8 independent Chrome launch status (running flag only); never a process/profile receipt.
    chrome_debug: ChromeDebugStatus,
    /// Per-tab explicit refresh receipt: only the monotonic id, tab, typed state, matching real
    /// NavigationId and a short honest message; never page contents, URLs or request counts.
    refresh: refresh_policy::RefreshReceipt,
    /// One-shot S9-B selection result, present only on the direct response to `read_selection`.
    /// Ordinary `state` polls and every cached snapshot keep this absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    selection: Option<selection_quote::SelectionOutcome>,
}
impl Default for Snapshot {
    fn default() -> Self {
        Self {
            address: String::new(),
            back: false,
            forward: false,
            loading: false,
            notice: String::new(),
            zoom: 100,
            find: FindStatus::default(),
            capture: CaptureStatus::idle(),
            download: download_policy::DownloadStatus::default(),
            tab: 1,
            devtools_epoch: 0,
            chrome_debug: ChromeDebugStatus::default(),
            refresh: refresh_policy::RefreshReceipt::idle(1),
            selection: None,
        }
    }
}
fn target(s: &str) -> Option<Url> {
    if s.len() > 8192 || s.trim() != s || s.chars().any(|c| c.is_control() || c == '\\') {
        return None;
    }
    let (_, rest) = s.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let u = Url::parse(s).ok()?;
    let h = u.host_str()?.trim_end_matches('.');
    if !u.username().is_empty()
        || u.password().is_some()
        || h.is_empty()
        || h.ends_with(".localhost")
    {
        return None;
    }
    let loopback = matches!(h, "localhost" | "127.0.0.1" | "[::1]");
    if !((u.scheme() == "https" && !loopback)
        || (matches!(u.scheme(), "https" | "http") && loopback && u.port().is_some()))
    {
        return None;
    }
    Some(u)
}
fn trusted(window: &tauri::WebviewWindow) -> bool {
    window.label() == "main"
        && window.url().is_ok_and(|u| {
            matches!(
                (u.scheme(), u.host_str()),
                ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))
            ) && matches!(u.path(), "/" | "/index.html")
                && u.port().is_none()
                && u.query().is_none()
                && u.fragment().is_none()
                && u.username().is_empty()
                && u.password().is_none()
        })
}
#[tauri::command]
pub async fn browser_sidebar_action(
    window: tauri::WebviewWindow,
    request: Op,
    seq: u64,
) -> Result<Snapshot, String> {
    if !trusted(&window) {
        return Err("只能在工作台中打开浏览器。".into());
    }
    #[cfg(not(windows))]
    {
        let _ = (request, seq);
        Err("此版本的浏览器侧栏需要 Windows WebView2。".into())
    }
    #[cfg(windows)]
    {
        let request = match request {
            Op::ReadSelection { tab, devtools_epoch } => {
                return native::read_selection_command(&window, tab, devtools_epoch, seq).await;
            }
            other => other,
        };
        let (send, mut recv) = tauri::async_runtime::channel(1);
        let shell = window.clone();
        window
            .run_on_main_thread(move || {
                let result = if trusted(&shell) {
                    native::dispatch(&shell, request, seq)
                } else {
                    Err("主页面已切换。".into())
                };
                let _ = send.try_send(result);
            })
            .map_err(|_| "无法调用浏览器界面线程。")?;
        recv.recv().await.ok_or("浏览器没有响应。".to_owned())?
    }
}
#[cfg(windows)]
#[path = "browser_sidebar/native.rs"]
mod native;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoom_presets_are_closed_set() {
        for percent in [75, 90, 100, 110, 125, 150, 175, 200] {
            assert!(zoom_allowed(percent));
        }
        for percent in [0, 50, 74, 99, 101, 149, 201, 250, 1000] {
            assert!(!zoom_allowed(percent));
        }
        assert_eq!(Snapshot::default().zoom, 100);
    }

    #[test]
    fn target_policy_stays_https_or_port_loopback() {
        assert!(target("https://example.com/path?q=1").is_some());
        assert!(target("http://127.0.0.1:8080/").is_some());
        assert!(target("http://example.com").is_none());
        assert!(target("https://127.0.0.1").is_none());
        assert!(target("https://user@example.com").is_none());
        assert!(target("https://example.localhost").is_none());
    }

    #[test]
    fn find_terms_require_visible_text_and_bounded_input() {
        assert_eq!(find_term_error("2"), None);
        assert_eq!(find_term_error("测试 2"), None);
        let max = "a".repeat(FIND_TERM_MAX_CHARS);
        assert_eq!(find_term_error(&max), None);
        let too_long = "a".repeat(FIND_TERM_MAX_CHARS + 1);
        assert_eq!(
            find_term_error(&too_long),
            Some("查找内容不能超过 128 个字符。")
        );
        assert_eq!(find_term_error(""), Some("请输入要查找的文字。"));
        assert_eq!(find_term_error("   "), Some("请输入要查找的文字。"));
        assert_eq!(
            find_term_error("2\n"),
            Some("查找内容不能包含控制字符。")
        );
        assert_eq!(
            find_term_error("2\u{0}"),
            Some("查找内容不能包含控制字符。")
        );
        assert_eq!(
            find_term_error("2\u{7f}"),
            Some("查找内容不能包含控制字符。")
        );
    }

    #[test]
    fn find_state_stays_working_until_real_counts_arrive() {
        let mut status = FindStatus::default();
        assert_eq!(status, FindStatus::default());
        assert_eq!(status.state, FindStateKind::Idle);
        let generation = status.begin();
        assert_eq!(status.state, FindStateKind::Working);
        assert_eq!((status.count, status.active), (0, -1));
        assert!(status.complete(generation, Some((2, 0))));
        assert_eq!(status.state, FindStateKind::Ready);
        assert_eq!((status.count, status.active), (2, 0));
        assert!(status.update_counts(generation, 2, 1));
        assert_eq!((status.count, status.active), (2, 1));
        assert_eq!(status.generation, generation);
    }

    #[test]
    fn find_state_reports_zero_matches_and_failures_explicitly() {
        let mut zero = FindStatus::default();
        let generation = zero.begin();
        assert!(zero.complete(generation, Some((0, -1))));
        assert_eq!(zero.state, FindStateKind::Ready);
        assert_eq!((zero.count, zero.active), (0, -1));

        let mut failed = FindStatus::default();
        let generation = failed.begin();
        assert!(failed.complete(generation, None));
        assert_eq!(failed.state, FindStateKind::Error);
        assert_eq!((failed.count, failed.active), (0, -1));
    }

    #[test]
    fn find_state_ignores_stale_callbacks_by_generation_and_tab() {
        let mut tab_a = FindStatus::default();
        let stale = tab_a.begin();
        let fresh = tab_a.begin();
        assert!(!tab_a.complete(stale, Some((9, 8))));
        assert_eq!(tab_a.state, FindStateKind::Working);
        assert_eq!((tab_a.count, tab_a.active), (0, -1));
        assert!(tab_a.complete(fresh, Some((2, 0))));
        assert!(!tab_a.complete(stale, Some((7, 1))));
        assert_eq!((tab_a.count, tab_a.active), (2, 0));

        let mut tab_b = FindStatus::default();
        let b_generation = tab_b.begin();
        assert!(!tab_b.update_counts(fresh, 5, 0));
        assert_eq!(tab_b.state, FindStateKind::Working);
        assert!(tab_b.complete(b_generation, Some((3, 2))));
        assert_eq!((tab_b.count, tab_b.active), (3, 2));

        tab_b.reset();
        assert!(!tab_b.complete(b_generation, Some((4, 0))));
        assert_eq!(tab_b.state, FindStateKind::Idle);
        assert_eq!((tab_b.count, tab_b.active), (0, -1));
    }

    #[test]
    fn page_guard_requires_visible_loaded_same_origin_document() {
        assert!(page_same_origin(
            "https://example.com",
            Some("https://example.com/page?q=1")
        ));
        assert!(page_same_origin(
            "http://127.0.0.1:8080",
            Some("http://127.0.0.1:8080/")
        ));
        assert!(!page_same_origin("", Some("https://example.com/page")));
        assert!(!page_same_origin("https://example.com", None));
        assert!(!page_same_origin(
            "https://example.com",
            Some("about:blank")
        ));
        assert!(!page_same_origin(
            "https://example.com",
            Some("http://example.com/")
        ));
        assert!(!page_same_origin(
            "https://example.com",
            Some("https://example.com:444/")
        ));

        assert!(page_action_error("打印当前网页", true, false, true, true).is_none());
        assert_eq!(
            page_action_error("打印当前网页", false, false, true, true).as_deref(),
            Some("当前浏览区域不可见，无法打印当前网页。")
        );
        assert_eq!(
            page_action_error("打印当前网页", true, true, false, true).as_deref(),
            Some("页面加载中，无法打印当前网页。")
        );
        assert_eq!(
            page_action_error("打印当前网页", true, false, false, true).as_deref(),
            Some("当前标签页没有已加载的同源网页，无法打印当前网页。")
        );
        assert_eq!(
            page_action_error("在页面中查找", true, false, true, false).as_deref(),
            Some("当前标签页没有已加载的同源网页，无法在页面中查找。")
        );
    }

    #[test]
    fn page_action_failures_name_the_feature_and_runtime() {
        for message in [
            FIND_UNAVAILABLE,
            PRINT_UNAVAILABLE,
            FIND_START_FAILED,
            FIND_READ_FAILED,
        ] {
            assert!(message.contains("WebView2 Runtime"));
            assert!(message.ends_with('。'));
        }
        assert!(FIND_UNAVAILABLE.contains("页面内查找"));
        assert!(PRINT_UNAVAILABLE.contains("网页打印"));
    }

    #[test]
    fn page_action_ops_use_strict_wire_tags() {
        match serde_json::from_str::<Op>(r#"{"op":"find","term":"2"}"#).unwrap() {
            Op::Find { term } => assert_eq!(term, "2"),
            _ => panic!("expected find op"),
        }
        assert!(matches!(
            serde_json::from_str::<Op>(r#"{"op":"find_next"}"#).unwrap(),
            Op::FindNext {}
        ));
        assert!(matches!(
            serde_json::from_str::<Op>(r#"{"op":"find_previous"}"#).unwrap(),
            Op::FindPrevious {}
        ));
        assert!(matches!(
            serde_json::from_str::<Op>(r#"{"op":"find_stop"}"#).unwrap(),
            Op::FindStop {}
        ));
        assert!(matches!(
            serde_json::from_str::<Op>(r#"{"op":"print"}"#).unwrap(),
            Op::Print {}
        ));
        assert!(serde_json::from_str::<Op>(r#"{"op":"find"}"#).is_err());
        assert!(serde_json::from_str::<Op>(
            r#"{"op":"find","term":"2","address":"https://example.com"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<Op>(r#"{"op":"find_next","term":"2"}"#).is_err());
        assert!(serde_json::from_str::<Op>(
            r#"{"op":"print","address":"https://example.com"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<Op>(r#"{"op":"print_to_pdf"}"#).is_err());
    }

    #[test]
    fn snapshot_reports_find_state_without_echoing_search_term() {
        let snapshot = Snapshot::default();
        assert_eq!(snapshot.find, FindStatus::default());
        let json = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(json["find"]["state"].as_str(), Some("idle"));
        assert_eq!(json["find"]["count"].as_i64(), Some(0));
        assert_eq!(json["find"]["active"].as_i64(), Some(-1));
        assert_eq!(json["find"]["generation"].as_u64(), Some(0));
        assert!(json["find"].get("term").is_none());
        assert!(json.get("term").is_none());
        assert_eq!(json["capture"]["state"].as_str(), Some("idle"));
        assert_eq!(json["capture"]["fileName"].as_str(), Some(""));
        assert_eq!(json["capture"]["message"].as_str(), Some(""));
        assert!(json["capture"].get("path").is_none());
        assert!(json["capture"].get("bytes").is_none());
        assert_eq!(json["download"]["arm"]["active"].as_bool(), Some(false));
        assert_eq!(json["download"]["arm"]["fileName"].as_str(), Some(""));
        assert_eq!(json["download"]["arm"]["expiresInMs"].as_u64(), Some(0));
        assert_eq!(json["download"]["count"].as_u64(), Some(0));
        assert_eq!(
            json["download"]["max"].as_u64(),
            Some(download_policy::MAX_RECEIPTS as u64)
        );
        assert_eq!(json["download"]["receipts"].as_array().map(Vec::len), Some(0));
        assert!(json["download"].get("url").is_none());
        assert!(json["download"].get("path").is_none());
    }

    #[test]
    fn download_ops_use_strict_wire_tags() {
        match serde_json::from_str::<Op>(
            r#"{"op":"arm_download","url":"http://127.0.0.1:8080/data.csv"}"#,
        )
        .unwrap()
        {
            Op::ArmDownload { url } => assert_eq!(url, "http://127.0.0.1:8080/data.csv"),
            _ => panic!("expected arm_download"),
        }
        assert!(matches!(
            serde_json::from_str::<Op>(r#"{"op":"load_armed_download"}"#).unwrap(),
            Op::LoadArmedDownload {}
        ));
        assert!(matches!(
            serde_json::from_str::<Op>(r#"{"op":"cancel_download_arm"}"#).unwrap(),
            Op::CancelDownloadArm {}
        ));
        match serde_json::from_str::<Op>(r#"{"op":"save_download","id":7}"#).unwrap() {
            Op::SaveDownload { id } => assert_eq!(id, 7),
            _ => panic!("expected save_download"),
        }
        assert!(matches!(
            serde_json::from_str::<Op>(r#"{"op":"clear_downloads"}"#).unwrap(),
            Op::ClearDownloads {}
        ));
        assert!(matches!(
            serde_json::from_str::<Op>(r#"{"op":"reset_session"}"#).unwrap(),
            Op::ResetSession {}
        ));

        for bad in [
            r#"{"op":"arm_download"}"#,
            r#"{"op":"arm_download","url":"http://127.0.0.1:8080/a.csv","path":"C:\\tmp\\a.csv"}"#,
            r#"{"op":"arm_download","url":"http://127.0.0.1:8080/a.csv","origin":"http://127.0.0.1:8080"}"#,
            r#"{"op":"load_armed_download","url":"http://127.0.0.1:8080/a.csv"}"#,
            r#"{"op":"cancel_download_arm","id":1}"#,
            r#"{"op":"save_download"}"#,
            r#"{"op":"save_download","id":"7"}"#,
            r#"{"op":"save_download","id":7,"path":"C:\\tmp\\a.csv"}"#,
            r#"{"op":"clear_downloads","all":true}"#,
            r#"{"op":"reset_session","tabs":[]}"#,
            r#"{"op":"download"}"#,
        ] {
            assert!(serde_json::from_str::<Op>(bad).is_err(), "{bad}");
        }
    }

    fn ready_page() -> CapturePageState {
        CapturePageState {
            tab_id: 1,
            doc_epoch: 4,
            view_epoch: 9,
            visible: true,
            loading: false,
            loaded: true,
            same_origin: true,
        }
    }

    #[test]
    fn capture_ops_are_parameterless_and_strict() {
        assert!(matches!(
            serde_json::from_str::<Op>(r#"{"op":"capture"}"#).unwrap(),
            Op::Capture {}
        ));
        assert!(serde_json::from_str::<Op>(
            r#"{"op":"capture","path":"C:\\Users\\test\\shot.png"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<Op>(
            r#"{"op":"capture","address":"https://example.com/"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<Op>(r#"{"op":"capture","bytes":[]}"#).is_err());
        assert!(serde_json::from_str::<Op>(r#"{"op":"capture_to_file"}"#).is_err());
    }

    #[test]
    fn show_cutout_wire_requires_bounded_rectangles_and_rejects_extra_fields() {
        let parsed: Op = serde_json::from_str(
            r#"{"op":"show_cutout","bounds":[0,78,790,392],"viewport":[790,470],"cutout":[549,0,240,360]}"#,
        )
        .unwrap();
        match parsed {
            Op::ShowCutout { bounds, viewport, cutout } => {
                assert_eq!(bounds, [0, 78, 790, 392]);
                assert_eq!(viewport, [790, 470]);
                assert_eq!(cutout, [549, 0, 240, 360]);
            }
            _ => panic!("expected show_cutout"),
        }
        // The wire tag is strict: missing geometry, extra fields and the old full-screen-only form fail.
        for bad in [
            r#"{"op":"show_cutout","bounds":[0,78,790,392],"viewport":[790,470]}"#,
            r#"{"op":"show_cutout","bounds":[0,78,790,392],"cutout":[549,0,240,360]}"#,
            r#"{"op":"show_cutout","bounds":[0,78,790,392],"viewport":[790,470],"cutout":[549,0,240,360],"visible":true}"#,
            r#"{"op":"show_cutout","bounds":[0,78,790,392],"viewport":[790,470],"cutout":[549,0,240,360],"address":"https://example.com/"}"#,
            r#"{"op":"show_cutout","bounds":[0,78,790],"viewport":[790,470],"cutout":[549,0,240,360]}"#,
            r#"{"op":"show_cutout","bounds":[0,78,790,392],"viewport":[790,470],"cutout":[549,0,240]}"#,
        ] {
            assert!(serde_json::from_str::<Op>(bad).is_err(), "{bad}");
        }
        // Range/geometry validation remains in dispatch; serde only accepts the bounded shape.
        assert!(serde_json::from_str::<Op>(
            r#"{"op":"show_cutout","bounds":[-1,0,790,392],"viewport":[790,470],"cutout":[549,0,240,360]}"#
        )
        .is_ok());
    }

    #[test]
    fn capture_book_allows_one_active_operation() {
        let mut book = CaptureBook::new();
        let page = ready_page();
        assert_eq!(book.status().state, CaptureStateKind::Idle);
        let ticket = book.begin(page).unwrap();
        assert!(book.is_active());
        assert_eq!(book.status().state, CaptureStateKind::Capturing);
        assert_eq!(book.begin(page), Err(CAPTURE_BUSY));
        assert!(book.enter_saving(ticket));
        assert_eq!(book.status().state, CaptureStateKind::Saving);
        assert_eq!(book.begin(page), Err(CAPTURE_BUSY));
        assert!(book.finish_cancelled(ticket, CAPTURE_USER_CANCELLED));
        assert!(!book.is_active());
        assert_eq!(book.status().state, CaptureStateKind::Cancelled);
        assert_eq!(book.status().message, CAPTURE_USER_CANCELLED);
    }

    #[test]
    fn capture_book_invalidates_when_page_tab_or_view_changes() {
        let mutations: [fn(&mut CapturePageState); 7] = [
            |p| p.visible = false,
            |p| p.loading = true,
            |p| p.loaded = false,
            |p| p.same_origin = false,
            |p| p.tab_id = 2,
            |p| p.doc_epoch += 1,
            |p| p.view_epoch += 1,
        ];
        for mutate in mutations {
            let mut book = CaptureBook::new();
            let page = ready_page();
            let ticket = book.begin(page).unwrap();
            let mut changed = page;
            mutate(&mut changed);
            assert!(book.reconcile(changed));
            assert!(!book.is_active());
            assert_eq!(book.status().state, CaptureStateKind::Cancelled);
            assert_eq!(book.status().message, CAPTURE_STALE);
            assert!(!book.finish_saved(ticket, "错页.png".into()));
            assert_eq!(book.status().state, CaptureStateKind::Cancelled);
        }
    }

    #[test]
    fn capture_book_ignores_old_receipts_after_reset_or_new_capture() {
        let mut book = CaptureBook::new();
        let page = ready_page();
        let old = book.begin(page).unwrap();
        book.reset();
        let fresh = book.begin(page).unwrap();
        assert!(!book.finish_saved(old, "旧页.png".into()));
        assert!(!book.finish_failed(old, "旧错误".into()));
        assert!(!book.finish_cancelled(old, "旧取消"));
        assert_eq!(book.status().state, CaptureStateKind::Capturing);
        assert_eq!(book.status().file_name, "");
        assert!(book.enter_saving(fresh));
        assert!(book.finish_saved(fresh, "当前页.png".into()));
        assert_eq!(book.status().state, CaptureStateKind::Saved);
        assert_eq!(book.status().file_name, "当前页.png");

        let mut aborted = CaptureBook::new();
        let first = aborted.begin(page).unwrap();
        assert!(aborted.abort_active(CAPTURE_STALE));
        assert_eq!(aborted.status().state, CaptureStateKind::Cancelled);
        let second = aborted.begin(page).unwrap();
        assert!(!aborted.finish_saved(first, "失效.png".into()));
        assert_eq!(aborted.status().state, CaptureStateKind::Capturing);
        assert!(aborted.finish_failed(second, "写入失败".into()));
        assert_eq!(aborted.status().state, CaptureStateKind::Failed);
        assert_eq!(aborted.status().message, "写入失败");
    }

    #[test]
    fn capture_book_checks_the_matching_ticket_after_dialog() {
        let mut book = CaptureBook::new();
        let page = ready_page();
        let ticket = book.begin(page).unwrap();
        assert!(book.reconcile_ticket(ticket, page));
        let mut moved = page;
        moved.doc_epoch += 1;
        assert!(!book.reconcile_ticket(ticket, moved));
        assert!(!book.is_active());
        assert_eq!(book.status().state, CaptureStateKind::Cancelled);
        assert!(!book.enter_saving(ticket));
        assert!(!book.finish_saved(ticket, "错页.png".into()));
        assert_eq!(book.status().state, CaptureStateKind::Cancelled);
    }

    #[test]
    fn devtools_ops_use_strict_wire_tags_and_exact_ownership_fields() {
        match serde_json::from_str::<Op>(r#"{"op":"open_devtools","tab":2,"devtools_epoch":7}"#).unwrap() {
            Op::OpenDevTools { tab, devtools_epoch } => assert_eq!((tab, devtools_epoch), (2, 7)),
            _ => panic!("expected open_devtools"),
        }
        assert!(matches!(
            serde_json::from_str::<Op>(r#"{"op":"open_devtools","tab":1,"devtools_epoch":0}"#).unwrap(),
            Op::OpenDevTools { tab: 1, devtools_epoch: 0 }
        ));
        // The old reusable doc_epoch field name is not silently accepted.
        assert!(serde_json::from_str::<Op>(r#"{"op":"open_devtools","tab":2,"doc_epoch":7}"#).is_err());
        // No arbitrary target, host, path, port, route or PID may ride along with the ticket.
        for bad in [
            r#"{"op":"open_devtools"}"#,
            r#"{"op":"open_devtools","tab":2}"#,
            r#"{"op":"open_devtools","devtools_epoch":7}"#,
            r#"{"op":"open_devtools","tab":"2","devtools_epoch":7}"#,
            r#"{"op":"open_devtools","tab":2,"devtools_epoch":"7"}"#,
            r#"{"op":"open_devtools","tab":2,"devtools_epoch":7.0}"#,
            r#"{"op":"open_devtools","tab":-1,"devtools_epoch":7}"#,
            r#"{"op":"open_devtools","tab":300,"devtools_epoch":7}"#,
            r#"{"op":"open_devtools","tab":2,"devtools_epoch":7,"doc_epoch":7}"#,
            r#"{"op":"open_devtools","tab":2,"devtools_epoch":7,"address":"http://127.0.0.1:8080/"}"#,
            r#"{"op":"open_devtools","tab":2,"devtools_epoch":7,"url":"http://127.0.0.1:8080/"}"#,
            r#"{"op":"open_devtools","tab":2,"devtools_epoch":7,"host":"localhost"}"#,
            r#"{"op":"open_devtools","tab":2,"devtools_epoch":7,"port":8080}"#,
            r#"{"op":"open_devtools","tab":2,"devtools_epoch":7,"pid":1234}"#,
            r#"{"op":"open_devtools","tab":2,"devtools_epoch":7,"route":"/page"}"#,
            r#"{"op":"open_devtools","tab":2,"devtools_epoch":7,"target":"127.0.0.1:8080"}"#,
            r#"{"op":"open_devtools_window"}"#,
            r#"{"op":"open_devtools","tab":2,"devtools_epoch":7,"redirect":"http://localhost:8080/"}"#,
        ] {
            assert!(serde_json::from_str::<Op>(bad).is_err(), "{bad}");
        }
        // A generation value above the JS safe integer range still deserializes as u64 but the gate
        // rejects mismatches; the issuer never hands out values above DEVTOOLS_GENERATION_MAX.
        let max = devtools_policy::DEVTOOLS_GENERATION_MAX;
        assert_eq!(max, 9_007_199_254_740_991);
        assert!(max < (1u64 << 53));
    }

    #[test]
    fn snapshot_exposes_only_tab_and_devtools_epoch_for_devtools_tickets() {
        let snapshot = Snapshot::default();
        assert_eq!((snapshot.tab, snapshot.devtools_epoch), (1, 0));
        let json = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(json["tab"].as_u64(), Some(1));
        assert_eq!(json["devtoolsEpoch"].as_u64(), Some(0));
        assert!(json.get("docEpoch").is_none());
        let large = serde_json::to_value(Snapshot { devtools_epoch: devtools_policy::DEVTOOLS_GENERATION_MAX, ..Snapshot::default() }).unwrap();
        assert_eq!(large["devtoolsEpoch"].as_u64(), Some(devtools_policy::DEVTOOLS_GENERATION_MAX));
        for absent in [
            "devtools",
            "devTools",
            "target",
            "host",
            "pid",
            "route",
            "debugPort",
            "remoteDebuggingPort",
            "selection",
        ] {
            assert!(json.get(absent).is_none(), "{absent}");
        }
        let serialized = serde_json::to_string(&snapshot).unwrap();
        assert!(!serialized.contains("remote-debugging-port"));
        assert!(!serialized.contains("OpenDevToolsWindow"));
    }

    #[test]
    fn selection_ops_use_strict_wire_tags_and_snapshot_selection_stays_one_shot() {
        let parsed: Op = serde_json::from_str(
            r#"{"op":"read_selection","tab":2,"devtools_epoch":7}"#,
        )
        .unwrap();
        match parsed {
            Op::ReadSelection { tab, devtools_epoch } => {
                assert_eq!((tab, devtools_epoch), (2, 7));
            }
            _ => panic!("expected read_selection"),
        }
        // The renderer may send only the exact ownership ticket: no HWND, coordinates, target,
        // address, script, text or extra epoch may ride along.
        for bad in [
            r#"{"op":"read_selection"}"#,
            r#"{"op":"read_selection","tab":2}"#,
            r#"{"op":"read_selection","devtools_epoch":7}"#,
            r#"{"op":"read_selection","tab":"2","devtools_epoch":7}"#,
            r#"{"op":"read_selection","tab":2,"devtools_epoch":"7"}"#,
            r#"{"op":"read_selection","tab":2,"devtools_epoch":7.0}"#,
            r#"{"op":"read_selection","tab":-1,"devtools_epoch":7}"#,
            r#"{"op":"read_selection","tab":300,"devtools_epoch":7}"#,
            r#"{"op":"read_selection","tab":2,"devtools_epoch":7,"doc_epoch":7}"#,
            r#"{"op":"read_selection","tab":2,"devtools_epoch":7,"hwnd":1234}"#,
            r#"{"op":"read_selection","tab":2,"devtools_epoch":7,"rects":[[0,0,1,1]]}"#,
            r#"{"op":"read_selection","tab":2,"devtools_epoch":7,"target":"127.0.0.1:8080"}"#,
            r#"{"op":"read_selection","tab":2,"devtools_epoch":7,"script":"return 1"}"#,
            r#"{"op":"read_selection","tab":2,"devtools_epoch":7,"address":"http://127.0.0.1:8080/"}"#,
            r#"{"op":"ReadSelection","tab":2,"devtools_epoch":7}"#,
            r#"{"op":"readSelection","tab":2,"devtools_epoch":7}"#,
            r#"{"op":"read_selection_window","tab":2,"devtools_epoch":7}"#,
        ] {
            assert!(serde_json::from_str::<Op>(bad).is_err(), "{bad}");
        }
        // Ordinary state snapshots never carry a selection field, cached or live.
        let poll = serde_json::to_value(Snapshot::default()).unwrap();
        assert!(poll.get("selection").is_none());
        assert!(!serde_json::to_string(&Snapshot::default()).unwrap().contains("selection"));
        // Only a direct read_selection response may carry the one-shot outcome.
        let one_shot = Snapshot {
            selection: Some(selection_quote::SelectionOutcome::failure(
                selection_quote::SelectionFailure::NoSelection,
                2,
                7,
            )),
            ..Snapshot::default()
        };
        let json = serde_json::to_value(&one_shot).unwrap();
        let selection = json.get("selection").and_then(|value| value.as_object()).expect("selection outcome");
        assert_eq!(selection.get("ok").and_then(|value| value.as_bool()), Some(false));
        assert_eq!(selection.get("reason").and_then(|value| value.as_str()), Some("no_selection"));
        assert_eq!(selection.get("text").and_then(|value| value.as_str()), Some(""));
        assert_eq!(selection.get("rects"), Some(&serde_json::json!([])));
        assert_eq!(selection.get("tab").and_then(|value| value.as_u64()), Some(2));
        assert_eq!(selection.get("devtoolsEpoch").and_then(|value| value.as_u64()), Some(7));
        for absent in ["hostClientRect", "guestClientRect", "childHwnd", "parentHwnd", "permit"] {
            assert!(selection.get(absent).is_none(), "{absent}");
        }
        let native = include_str!("browser_sidebar/native.rs");
        let snap_start = native.find("fn snap(").unwrap();
        let snap_end = snap_start + native[snap_start..].find("\n/// S8:").unwrap();
        let snap_fn = &native[snap_start..snap_end];
        assert!(snap_fn.contains("selection: None,"), "ordinary snapshots explicitly clear selection");
        let host = include_str!("browser_sidebar.rs");
        assert!(host.contains("return native::read_selection_command(&window, tab, devtools_epoch, seq).await;"));
    }

    #[test]
    fn selection_native_wiring_requires_async_two_hop_and_second_verification() {
        let native = include_str!("browser_sidebar/native.rs");
        let selection = &native[native.find("pub(super) struct SelectionTicket").unwrap()..];
        let command = &native[native.find("pub(super) async fn read_selection_command(").unwrap()..];
        let begin_at = command.find("begin_selection(&shell, tab, devtools_epoch, seq)").unwrap();
        let spawn_at = command.find("spawn_blocking(move || selection_quote::read_selection(permit))").unwrap();
        let finish_at = command.find("finish_selection(&shell, ticket, quoted, seq)").unwrap();
        assert!(begin_at < spawn_at && spawn_at < finish_at);
        assert_eq!(command.matches("super::trusted(&shell)").count(), 2, "both main-thread hops re-check trusted host");
        assert!(command.contains("std::result::Result<Snapshot, String>"));
        // The blocking dispatch arm can never serve a selection read synchronously.
        assert!(native.contains("if matches!(&op, Op::ReadSelection { .. }) {\n        return Err(\"选区读取只能通过异步入口。\".into());\n    }"));
        assert!(native.contains("Op::ReadSelection { .. } => unreachable!(\"handled before dispatch\")"));
        // Main-thread permit: live owned WRY child, real client rects, verified scale and page policy.
        let permit = &native[native.find("fn build_selection_permit(").unwrap()..native.find("fn begin_selection(").unwrap()];
        for required in [
            "guest_region::verify_active_guest(win, &tab.web)",
            "win.hwnd()",
            "selection_client_rect(parent)",
            "selection_client_rect(HWND(clip.child))",
            "host.contains_rect(guest)",
            "win.inner_size()",
            "selection_quote::MIN_UI_SCALE..=selection_quote::MAX_UI_SCALE",
        ] {
            assert!(permit.contains(required), "missing native permit fact: {required}");
        }
        let gate = &native[native.find("fn selection_gate(").unwrap()..native.find("fn selection_client_rect(").unwrap()];
        for required in [
            "slot.bounds.is_none()",
            "slot.clip_active",
            "slot.viewport.is_none()",
            "t.id != tab",
            "t.devtools_epoch.get() != devtools_epoch",
            "t.loading.get()",
            "!t.loaded.get()",
            "devtools_policy::devtools_target(url.as_str()).is_none()",
            "page_same_origin(&t.origin.borrow(), Some(url.as_str()))",
        ] {
            assert!(gate.contains(required), "missing gate check: {required}");
        }
        let begin = &native[native.find("fn begin_selection(").unwrap()..native.find("fn finish_selection(").unwrap()];
        assert!(begin.contains("doc_epoch: t.doc_epoch.get()"));
        // Second main-thread verification: any ownership/geometry drift discards the quote before outcome assembly.
        let finish = &native[native.find("fn finish_selection(").unwrap()..native.find("pub(super) async fn read_selection_command(").unwrap()];
        for required in [
            "seq == ticket.seq",
            "slot.seq == ticket.seq",
            "slot.view_epoch == ticket.view_epoch",
            "slot.bounds.is_some()",
            "!slot.clip_active",
            "slot.viewport.is_some()",
            "address == ticket.address",
            "tab.doc_epoch.get() == ticket.doc_epoch",
            "tab.loaded.get()",
            "permit == ticket.permit",
        ] {
            assert!(finish.contains(required), "missing second verification check: {required}");
        }
        let reject_at = finish.find("if !valid").unwrap();
        let success_at = finish.find("SelectionOutcome::success").unwrap();
        assert!(reject_at < success_at, "invalid tickets must reject before the quote is serialized");
        assert!(finish[reject_at..success_at].contains("SelectionFailure::PermitInvalid"));
        // Selection native code is read-only: no script, clipboard, filesystem, logging or command launch.
        for forbidden in [
            "ExecuteScript",
            "CallDevToolsProtocolMethod",
            "clipboard",
            "std::fs",
            "File::",
            "println!",
            "eprintln!",
            "log::",
            "SetFocus",
            "SendInput",
            "Command::new",
        ] {
            assert!(!selection.contains(forbidden), "forbidden token in selection native wiring: {forbidden}");
        }
    }

    #[test]
    fn devtools_guard_keeps_devtools_disabled_and_single_native_api_entry() {
        let native = include_str!("browser_sidebar/native.rs");
        assert!(native.contains(".with_devtools(false)"));
        assert!(native.contains("SetAreDevToolsEnabled(false)"));
        assert!(!native.contains(".with_devtools(true)"));
        assert!(!native.contains("SetAreDevToolsEnabled(true)"));
        assert!(!native.contains("AreDevToolsEnabled(true)"));
        // Exactly one native DevTools call exists: the explicit ICoreWebView2::OpenDevToolsWindow().
        assert_eq!(native.matches("OpenDevToolsWindow(").count(), 1);
        assert_eq!(native.matches(".OpenDevToolsWindow()").count(), 1);
        // S7-owned generation: allocated at WebView build, refreshed on the same events that make
        // the old document disappear (main-frame navigation start, Open, Back, Forward, Refresh),
        // and read only from the live local Tab when gating.
        assert!(native.contains("devtools_epoch: Rc<Cell<u64>>"));
        assert!(native.contains("Rc::new(Cell::new(next_devtools_generation()))"));
        assert!(native.contains("devtools_owner.set(next_devtools_generation());"));
        assert_eq!(native.matches("fn bump_devtools_epoch(t: &Tab)").count(), 1);
        assert_eq!(native.matches("bump_devtools_epoch(t);").count(), 4);
        assert_eq!(native.matches("next_devtools_generation()").count(), 3);
        assert!(native.contains("devtools_epoch: t.devtools_epoch.get(),"));
        assert!(native.contains("let ticket = DevToolsTicket { tab, devtools_epoch };"));
        // The DevTools gate/dispatch never reads the reusable capture/download doc_epoch.
        let gate_fn = &native[native.find("fn open_devtools_page(").unwrap()..native.find("fn snap(").unwrap()];
        assert!(!gate_fn.contains("doc_epoch"));
        // Native visible requires the real full guest: bounds present and no native cutout clip active.
        assert!(gate_fn.contains("visible: slot.bounds.is_some() && !slot.clip_active,"));
        // Both DevTools entries (S7 WebView2 and S8 Chrome) plus the S9-B2 selection gate must require the real full guest.
        assert_eq!(native.matches("!slot.clip_active").count(), 3);
        let ticket_fn = &native[native.find("fn open_devtools(t: &Tab)").unwrap()..native.find("fn snap(").unwrap()];
        assert!(!ticket_fn.contains("doc_epoch"));
        let policy = include_str!("browser_sidebar/devtools_policy.rs");
        assert!(!policy.contains("doc_epoch"));
        for forbidden in [
            "CallDevToolsProtocolMethod",
            "ExecuteScript",
            "AddScriptToExecuteOnDocumentCreated",
            "CapturePreview",
            "GetCookies",
            "remote-debugging-port",
            "additional_browser_args",
            "SetVirtualHostNameToFolderMapping",
            "PostWebMessageAsJson",
            "SetIsWebMessageEnabled(true)",
            "SetAreHostObjectsAllowed(true)",
            "SetAreDevToolsEnabled(",
        ] {
            if forbidden == "SetAreDevToolsEnabled(" {
                // Only the preserved explicit disable calls may exist.
                assert_eq!(native.matches(forbidden).count(), 1);
                assert!(native.contains("SetAreDevToolsEnabled(false)"));
                continue;
            }
            assert!(!native.contains(forbidden), "forbidden native token: {forbidden}");
        }
    }

    #[test]
    fn chrome_devtools_op_accepts_only_exact_ownership_ticket() {
        match serde_json::from_str::<Op>(r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7}"#).unwrap() {
            Op::OpenChromeDevTools { tab, devtools_epoch } => assert_eq!((tab, devtools_epoch), (2, 7)),
            _ => panic!("expected open_chrome_devtools"),
        }
        assert!(matches!(
            serde_json::from_str::<Op>(r#"{"op":"open_chrome_devtools","tab":1,"devtools_epoch":0}"#).unwrap(),
            Op::OpenChromeDevTools { tab: 1, devtools_epoch: 0 }
        ));
        // No URL, executable, flags, profile, PID or deprecated doc_epoch may ride along.
        for bad in [
            r#"{"op":"open_chrome_devtools"}"#,
            r#"{"op":"open_chrome_devtools","tab":2}"#,
            r#"{"op":"open_chrome_devtools","devtools_epoch":7}"#,
            r#"{"op":"open_chrome_devtools","tab":"2","devtools_epoch":7}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":"7"}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7.0}"#,
            r#"{"op":"open_chrome_devtools","tab":-1,"devtools_epoch":7}"#,
            r#"{"op":"open_chrome_devtools","tab":300,"devtools_epoch":7}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"doc_epoch":7}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"address":"http://127.0.0.1:8080/"}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"url":"http://127.0.0.1:8080/"}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"host":"localhost"}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"port":8080}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"pid":1234}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"profile":"C:/tmp/x"}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"user_data_dir":"C:/tmp/x"}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"exe":"C:/Program Files/Google/Chrome/Application/chrome.exe"}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"flags":["--incognito"]}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"args":["http://localhost:8080/"]}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"command":"chrome.exe"}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"redirect":"http://localhost:8080/"}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"incognito":true}"#,
            r#"{"op":"open_chrome_devtools","tab":2,"devtools_epoch":7,"new_window":true}"#,
            r#"{"op":"open_chrome_devtools_window"}"#,
        ] {
            assert!(serde_json::from_str::<Op>(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn snapshot_exposes_only_running_flag_for_chrome_debug() {
        let snapshot = Snapshot::default();
        let json = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(json["chromeDebug"], serde_json::json!({"running": false}));
        let keys: Vec<&str> = json["chromeDebug"].as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys, vec!["running"]);
        let serialized = serde_json::to_string(&snapshot).unwrap();
        for forbidden in [
            "chrome.exe",
            "Program Files",
            "opensilk-chrome-",
            "user-data-dir",
            "--incognito",
            "remote-debugging",
            "OpenDevToolsWindow",
            "pid",
            "profileDir",
            "job",
        ] {
            assert!(!serialized.contains(forbidden), "forbidden snapshot token: {forbidden}");
        }
    }

    #[test]
    fn chrome_debug_guard_requires_formal_detection_policy_gate_suspended_job_and_owned_cleanup() {
        let chrome = include_str!("browser_sidebar/chrome_debug.rs");
        let production = &chrome[..chrome.find("#[cfg(test)]").expect("chrome_debug keeps tests last")];
        let native = include_str!("browser_sidebar/native.rs");
        for required in [
            "SHGetKnownFolderPath",
            "FOLDERID_ProgramFiles",
            "FOLDERID_ProgramFilesX86",
            "GetFileVersionInfoSizeW",
            "GetFileVersionInfoW",
            "VerQueryValueW",
            "\"Google Chrome\"",
            "\"Google LLC\"",
            "WinVerifyTrust",
            "WTD_CACHE_ONLY_URL_RETRIEVAL",
            "WTD_STATEACTION_VERIFY",
            "WTD_STATEACTION_CLOSE",
            "WTHelperProvDataFromStateData",
            "CertGetNameStringW",
            "CERT_NAME_SIMPLE_DISPLAY_TYPE",
            "RegOpenKeyExW",
            "RegQueryValueExW",
            "KEY_WOW64_64KEY",
            "KEY_WOW64_32KEY",
            "SOFTWARE\\Policies\\Google\\Chrome",
            "UserDataDir",
            "DeveloperToolsAvailability",
            "IncognitoModeAvailability",
            "RestoreOnStartup",
            "ExtensionInstallForcelist",
            "ExtensionSettings",
            "CreateProcessW",
            "CREATE_SUSPENDED",
            "CreateJobObjectW",
            "SetInformationJobObject",
            "JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE",
            "AssignProcessToJobObject",
            "ResumeThread",
            "TerminateJobObject",
            "TerminateProcess",
            "WaitForSingleObject",
            "[\"Google\", \"Chrome\", \"Application\", \"chrome.exe\"]",
            "tempfile::Builder::new()",
            "schedule_profile_cleanup",
            "--disable-background-mode",
            "EnumThreadWindows",
            "GetWindowThreadProcessId",
            "GetClassNameW",
            "IsWindowVisible",
            "IsIconic",
            "Chrome_WidgetWin_1",
            "WindowWatch",
            "opensilk-chrome-reap",
            "is_owned_profile_path",
        ] {
            assert!(production.contains(required), "missing chrome_debug guard token: {required}");
        }
        // One fixed command line builder; one process creation; one resume; job assignment between them.
        assert_eq!(production.matches("CreateProcessW(").count(), 1);
        assert_eq!(production.matches("CreateJobObjectW(").count(), 1);
        assert_eq!(production.matches("AssignProcessToJobObject(").count(), 1);
        assert_eq!(production.matches("ResumeThread(").count(), 1);
        assert_eq!(production.matches("TerminateJobObject(").count(), 1);
        assert_eq!(production.matches("TerminateProcess(").count(), 1);
        assert_eq!(production.matches("--user-data-dir=").count(), 1);
        assert_eq!(production.matches("--incognito").count(), 1);
        assert_eq!(production.matches("--no-first-run").count(), 1);
        assert_eq!(production.matches("--no-default-browser-check").count(), 1);
        assert_eq!(production.matches("--new-window").count(), 1);
        assert_eq!(production.matches("--new-window --disable-background-mode --auto-open-devtools-for-tabs").count(), 1);
        assert_eq!(production.matches("--auto-open-devtools-for-tabs").count(), 1);
        assert_eq!(production.matches("EnumThreadWindows(").count(), 1);
        assert_eq!(production.matches("GetWindowThreadProcessId(").count(), 1);
        assert_eq!(production.matches("GetClassNameW(").count(), 1);
        assert_eq!(production.matches("IsWindowVisible(").count(), 1);
        assert_eq!(production.matches("IsIconic(").count(), 1);
        assert_eq!(production.matches("remove_dir_all(").count(), 1);
        assert_eq!(production.matches("\"本次独立 Chrome 已打开，请先关闭或切到它\"").count(), 1);
        let create_at = production.find("CreateProcessW(").unwrap();
        let assign_at = production.find("AssignProcessToJobObject(").unwrap();
        let resume_at = production.find("ResumeThread(").unwrap();
        assert!(create_at < assign_at && assign_at < resume_at, "suspended create -> Job assign -> resume");
        // No shell, generic process spawning, window enumeration, global kill, network debugging or
        // registry writes. Only the official APIs above are allowed.
        for forbidden in [
            "std::process::Command",
            "Command::new",
            "taskkill",
            "powershell",
            "cmd.exe",
            "ShellExecute",
            "WinExec",
            "EnumWindows",
            "FindWindow",
            "FindWindowEx",
            "GetWindowText",
            "GetWindowTextW",
            "GetWindowTextA",
            "SendMessage",
            "PostMessage",
            "SetForegroundWindow",
            "ShowWindow",
            "DestroyWindow",
            "CloseWindow",
            "SetWindowPos",
            "MoveWindow",
            "remote-debugging-port",
            "remote-debugging-pipe",
            "CallDevToolsProtocolMethod",
            "no-sandbox",
            "disable-web-security",
            "ignore-certificate-errors",
            "load-extension",
            "--proxy",
            "RegSetValue",
            "RegCreateKey",
            "RegDelete",
            "RegFlushKey",
            "var(\"PATH\")",
            "var_os(\"PATH\")",
        ] {
            assert!(!production.contains(forbidden), "forbidden chrome_debug token: {forbidden}");
        }
        // Own-window callback: PID/TID ownership is verified before reading the class name, and
        // never reads titles or mutates/inspects foreign windows.
        let callback = &production[production.find("fn enum_thread_window(").unwrap()
            ..production.find("fn query_own_chrome_window(").unwrap()];
        let pid_query_at = callback.find("GetWindowThreadProcessId(").unwrap();
        let ownership_at = callback
            .find("if window_tid != ctx.thread_id || window_pid != ctx.process_id")
            .unwrap();
        let class_at = callback.find("GetClassNameW(").unwrap();
        assert!(pid_query_at < ownership_at && ownership_at < class_at, "PID/TID gate before class check");
        // Native target URL always comes from the live Tab, through the same S7 gate and only with
        // the ownership ticket; no renderer-supplied address/exe/flags/profile/PID exists here.
        let s8_fn = &native[native.find("fn open_chrome_devtools_page(").unwrap()..native.find("fn reconcile_chrome(").unwrap()];
        assert!(s8_fn.contains("page_tab(slot, \"在 Google Chrome 中调试\")"));
        assert!(s8_fn.contains("let url = t.web.url().ok();"));
        assert!(s8_fn.contains("visible: slot.bounds.is_some() && !slot.clip_active,"));
        assert!(s8_fn.contains("let ticket = DevToolsTicket { tab, devtools_epoch };"));
        assert!(s8_fn.contains("devtools_gate(page, &origin, url.as_deref(), ticket)"));
        assert!(s8_fn.contains("let notice = slot.chrome.launch(&url, tab_id)?;"));
        assert!(!s8_fn.contains("address"));
        assert!(!s8_fn.contains("doc_epoch"));
        assert!(native.contains("Op::OpenChromeDevTools { tab, devtools_epoch } => {\n                open_chrome_devtools_page(&mut slot, tab, devtools_epoch)?;\n            }"));
        // Lifecycle wiring: reconcile every op (including S9-B2's main-thread selection begin), drop bound tab, close browser, reset session, Slot drop.
        assert_eq!(native.matches("reconcile_chrome(&mut slot);").count(), 3);
        assert!(native.contains("slot.chrome.end_for_tab(id);"));
        assert!(native.contains("slot.chrome.shutdown();"));
        assert!(native.contains("self.chrome.shutdown();"));
        assert!(native.contains("chrome: ChromeDebug::new(),"));
        assert!(native.contains("let chrome_debug = slot.chrome.status();"));
        assert!(!native.contains("CreateProcessW"));
        assert!(!native.contains("CreateJobObjectW"));
        assert!(!native.contains("TerminateProcess"));
        assert!(!native.contains("remote-debugging-port"));
    }
}
