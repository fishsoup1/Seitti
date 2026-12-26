use super::{
    CAPTURE_STALE, CaptureBook, CaptureStatus,
    chrome_debug::{CHROME_REQUESTED_NOTICE, ChromeDebug},
    devtools_policy::{
        DEVTOOLS_NOT_READY, DevToolsPageState, DevToolsTicket, devtools_gate, devtools_receipt,
        next_devtools_generation,
    },
    download_policy::{
        AuthBoundary, DownloadBook, DownloadGate, next_auth_epoch,
    },
    refresh_policy::{
        REFRESH_ALREADY_PENDING, REFRESH_API_FAILED, REFRESH_PAGE_LOADING, RefreshTracker,
        next_refresh_id,
    },
    FIND_READ_FAILED, FIND_START_FAILED, FIND_UNAVAILABLE, FindStateKind, FindStatus, Op,
    PRINT_UNAVAILABLE, Snapshot, find_term_error, page_action_error, page_same_origin,
    selection_quote::{self, SelectionFailure, SelectionOutcome, SelectionPermit, SelectionQuote, ScreenRect},
    target, zoom_allowed,
};
use std::{
    cell::{Cell, RefCell},
    path::PathBuf,
    rc::Rc,
    thread,
    time::{Duration, Instant},
};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::Graphics::Gdi::ClientToScreen;
use windows::Win32::UI::WindowsAndMessaging::GetClientRect;
use windows::core::{BOOL, Interface, PCWSTR};
use wry::{
    Rect, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows,
    dpi::{PhysicalPosition, PhysicalSize},
};

#[path = "capture.rs"]
mod capture;
#[path = "download.rs"]
mod download;
#[path = "guest_region.rs"]
mod guest_region;

struct Tab {
    /// Private tab id this owned WebView was built for; never changes while the tab is parked.
    id: u8,
    web: WebView,
    _ctx: WebContext,
    dir: Rc<tempfile::TempDir>,
    origin: Rc<RefCell<String>>,
    loading: Rc<Cell<bool>>,
    loaded: Rc<Cell<bool>>,
    doc_epoch: Rc<Cell<u64>>,
    /// S7-exclusive ownership generation for DevTools confirmation tickets: process-lifetime
    /// unique and never reused by a rebuilt WebView or replacement document, unlike `doc_epoch`.
    devtools_epoch: Rc<Cell<u64>>,
    notice: Rc<RefCell<String>>,
    find: Rc<RefCell<FindStatus>>,
    gate: Rc<RefCell<DownloadGate>>,
    /// Per-tab explicit refresh receipt; only real accepted main-frame NavigationIds update it.
    refresh: Rc<RefCell<RefreshTracker>>,
}
struct Slot {
    active_id: u8,
    parked: std::collections::BTreeMap<u8, Tab>,
    tab: Option<Tab>,
    seq: u64,
    bounds: Option<Rect>,
    /// Last validated logical viewport from a native Show/ShowCutout, used to derive the true
    /// physical-per-logical UI scale for selection permits without asking the renderer.
    viewport: Option<[i32; 2]>,
    /// True only when the active tab's verified WRY child may carry a non-default region.
    clip_active: bool,
    view_epoch: u64,
    /// Download authorization generation, independent from capture's geometry `view_epoch`.
    download_epoch: u64,
    capture: CaptureBook,
    downloads: Rc<RefCell<DownloadBook>>,
    /// S8: one optional independent Google Chrome debugging session owned by this sidebar lifetime.
    chrome: ChromeDebug,
}
impl Slot {
    fn new() -> Self {
        Self {
            active_id: 1,
            parked: std::collections::BTreeMap::new(),
            tab: None,
            seq: 0,
            bounds: None,
            viewport: None,
            clip_active: false,
            view_epoch: 0,
            download_epoch: 0,
            capture: CaptureBook::new(),
            downloads: Rc::new(RefCell::new(DownloadBook::new())),
            chrome: ChromeDebug::new(),
        }
    }
    /// Reset only this private sidebar session: release every owned WebView/profile and clear its
    /// receipt list. Nothing outside the owned TempDirs or the in-memory book is touched.
    fn reset_session(&mut self) {
        self.chrome.shutdown();
        for (_, t) in std::mem::take(&mut self.parked) {
            stop_find_quiet(&t);
            dispose(t);
        }
        self.active_id = 1;
        if let Some(t) = self.tab.take() {
            stop_find_quiet(&t);
            dispose(t);
        }
        self.bounds = None;
        self.viewport = None;
        self.clip_active = false;
        self.view_epoch = self.view_epoch.wrapping_add(1);
        self.download_epoch = next_auth_epoch(self.download_epoch, AuthBoundary::DocumentChange);
        self.downloads = Rc::new(RefCell::new(DownloadBook::new()));
    }
}
thread_local! { static SLOT: RefCell<Slot> = RefCell::new(Slot::new()); }
fn fail<T>(_: T) -> String {
    "无法建立独立的 WebView2 会话。请检查本机 WebView2 Runtime。".into()
}
fn dispose(tab: Tab) {
    let Tab { web, _ctx, dir, .. } = tab;
    let _ = web.set_visible(false);
    drop(web);
    drop(_ctx);
    // The runtime releases the unique TempDir asynchronously. Never remove user profiles.
    // Keep the owned TempDir handle through cleanup: `try_unwrap` consumes it when we are the last
    // owner; if native handler closures still hold Rc clones, the last clone drops the TempDir and
    // the bounded sweep covers files the runtime releases late.
    let path = match Rc::try_unwrap(dir) {
        Ok(temp) => temp.keep(),
        Err(shared) => {
            let path = shared.path().to_path_buf();
            drop(shared);
            path
        }
    };
    thread::spawn(move || {
        for _ in 0..40 {
            if !path.exists() || std::fs::remove_dir_all(&path).is_ok() {
                break;
            }
            thread::sleep(Duration::from_millis(250));
        }
    });
}
fn bounds(
    w: &tauri::WebviewWindow,
    [x, y, width, height]: [i32; 4],
    [vw, vh]: [i32; 2],
) -> std::result::Result<Rect, String> {
    let size = w.inner_size().map_err(fail)?;
    if vw < 100
        || vh < 100
        || vw > 32000
        || vh > 32000
        || x < 0
        || y < 28
        || width < 80
        || height < 64
        || x.saturating_add(width) > vw + 1
        || y.saturating_add(height) > vh + 1
    {
        return Err("浏览区域位置已变化。".into());
    }
    // Derive scale from the actual host client, not screen DPR: WebView zoom and off-monitor DPI can differ.
    let sx = size.width as f64 / vw as f64;
    let sy = size.height as f64 / vh as f64;
    let left = (x as f64 * sx).ceil() as i32;
    let top = (y as f64 * sy).ceil() as i32;
    let r = ((x + width).min(vw) as f64 * sx).floor() as i32;
    let b = ((y + height).min(vh) as f64 * sy).floor() as i32;
    if r <= left || b <= top {
        return Err("浏览区域太小。".into());
    }
    Ok(Rect {
        position: PhysicalPosition::new(left, top).into(),
        size: PhysicalSize::new((r - left) as u32, (b - top) as u32).into(),
    })
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum ClipState {
    None,
    OldPreserved,
    Cleared,
    Applied,
}
impl ClipState {
    const fn region_may_exist(self) -> bool {
        matches!(self, Self::OldPreserved | Self::Applied)
    }
}
struct CutoutError {
    message: String,
    state: ClipState,
}
fn clear_region_for_tab(win: &tauri::WebviewWindow, tab: &Tab) -> std::result::Result<(), String> {
    let clip = guest_region::verify_active_guest(win, &tab.web)?;
    let mut backend = guest_region::WinRegionBackend;
    guest_region::clear_region(&mut backend, clip.child)
        .map_err(|_| "无法恢复当前网页的显示区域。".to_owned())
}
fn hide_after_geometry_error(win: &tauri::WebviewWindow, slot: &mut Slot) {
    if slot.clip_active {
        let cleared = slot
            .tab
            .as_ref()
            .map_or(true, |tab| clear_region_for_tab(win, tab).is_ok());
        if cleared {
            slot.clip_active = false;
        }
    }
    download::clear_all_arms(slot);
    slot.download_epoch = next_auth_epoch(slot.download_epoch, AuthBoundary::Hide);
    slot.bounds = None;
    slot.viewport = None;
    if let Some(tab) = &slot.tab {
        let _ = tab.web.set_visible(false);
    }
}
/// Replaces the cutout region in place after verifying the exact active WRY child. The guest
/// rectangle is never re-bound here: callers call `set_bounds` only when geometry really changed.
/// A single `SetWindowRgn` atomically replaces any previous cutout, so switching between menu and
/// extensions never clears the region first (which used to flash the full page between two calls).
/// Any failure returns the precise region state so the caller can fail closed and restore safety.
fn try_show_cutout(
    win: &tauri::WebviewWindow,
    tab: &Tab,
    guest_bounds: [i32; 4],
    cutout: [i32; 4],
    old_clipped: bool,
    was_visible: bool,
) -> std::result::Result<(), CutoutError> {
    let initial = if old_clipped {
        ClipState::OldPreserved
    } else {
        ClipState::None
    };
    let clip = guest_region::verify_active_guest(win, &tab.web)
        .map_err(|message| CutoutError { message, state: initial })?;
    let hole = guest_region::physical_hole(
        clip.client,
        guest_bounds[2],
        guest_bounds[3],
        cutout,
    )
    .map_err(|_| CutoutError {
        message: "当前网页可见区域不足，无法同时显示浮层。".to_owned(),
        state: initial,
    })?;
    let mut backend = guest_region::WinRegionBackend;
    if guest_region::apply_cutout(&mut backend, clip.child, clip.client, hole).is_err() {
        return Err(CutoutError {
            message: "无法保留当前网页的可见区域，已隐藏网页。".to_owned(),
            state: initial,
        });
    }
    if !was_visible && tab.web.set_visible(true).is_err() {
        let state = if guest_region::clear_region(&mut backend, clip.child).is_ok() {
            ClipState::Cleared
        } else {
            ClipState::Applied
        };
        return Err(CutoutError {
            message: "无法显示当前网页。".to_owned(),
            state,
        });
    }
    Ok(())
}
fn build(
    parent: &tauri::WebviewWindow,
    rect: Rect,
    tab_id: u8,
    book: Rc<RefCell<DownloadBook>>,
) -> std::result::Result<Tab, String> {
    if [
        "WEBVIEW2_USER_DATA_FOLDER",
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
        "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
    ]
    .iter()
    .any(|k| std::env::var_os(k).is_some_and(|v| !v.is_empty()))
    {
        return Err("无法确认浏览环境隔离，未打开网页。".into());
    }
    let dir = Rc::new(
        tempfile::Builder::new()
            .prefix("opensilk-side-")
            .tempdir()
            .map_err(fail)?,
    );
    let mut ctx = WebContext::new(Some(dir.path().to_owned()));
    let origin = Rc::new(RefCell::new(String::new()));
    let loading = Rc::new(Cell::new(false));
    let loaded = Rc::new(Cell::new(false));
    let doc_epoch = Rc::new(Cell::new(0u64));
    // Every newly built private WebView starts with its own never-used S7 ownership generation.
    let devtools_epoch = Rc::new(Cell::new(next_devtools_generation()));
    let notice = Rc::new(RefCell::new(String::new()));
    let find = Rc::new(RefCell::new(FindStatus::default()));
    let gate = Rc::new(RefCell::new(DownloadGate::default()));
    let refresh = Rc::new(RefCell::new(RefreshTracker::new(tab_id)));
    let accepted = Rc::new(Cell::new(false));
    let (origin1, n, l) = (origin.clone(), notice.clone(), loading.clone());
    let wry_gate = gate.clone();
    let web = WebViewBuilder::new_with_web_context(&mut ctx)
        .with_incognito(true)
        .with_visible(false)
        .with_focused(false)
        .with_bounds(rect)
        .with_browser_extensions_enabled(false)
        .with_devtools(false)
        .with_default_context_menus(false)
        .with_browser_accelerator_keys(false)
        .with_clipboard(false)
        .with_general_autofill_enabled(false)
        .with_autoplay(false)
        .with_navigation_handler(move |addr| {
            let ok = target(&addr)
                .is_some_and(|u| u.origin().ascii_serialization() == *origin1.borrow());
            if !ok {
                *n.borrow_mut() = "未打开跳转地址；前往其他站点请在地址栏确认。".into();
                l.set(false)
            }
            ok
        })
        .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny)
        // WRY's WebViewAttributes defaults to allow-all downloads; keep this explicit handler and
        // let only the one armed canonical URL reach the owned temporary sink.
        .with_download_started_handler(move |url, path: &mut PathBuf| {
            let allowed = wry_gate.borrow_mut().allow_for_wry(&url, Instant::now());
            match allowed {
                Some(sink) => {
                    *path = sink;
                    true
                }
                None => false,
            }
        })
        .build_as_child(parent)
        .map_err(fail)?;
    let view = web.webview();
    let mut token = 0;
    // Verify no normal/daily profile, message bridge, autofill, popups, credentials or OS permission prompts.
    unsafe {
        let mut actual = windows::core::PWSTR::null();
        web.environment()
            .cast::<ICoreWebView2Environment7>()
            .map_err(fail)?
            .UserDataFolder(&mut actual)
            .map_err(fail)?;
        let actual = PathBuf::from(take_pwstr(actual));
        if actual
            .canonicalize()
            .ok()
            .zip(dir.path().canonicalize().ok())
            .is_none_or(|(a, b)| a != b)
        {
            return Err("独立浏览资料目录不匹配。".into());
        }
        let mut private = BOOL::default();
        view.cast::<ICoreWebView2_13>()
            .map_err(fail)?
            .Profile()
            .map_err(fail)?
            .IsInPrivateModeEnabled(&mut private)
            .map_err(fail)?;
        if !private.as_bool() {
            return Err("未启用独立临时会话。".into());
        }
        let cfg = view.Settings().map_err(fail)?;
        cfg.SetAreHostObjectsAllowed(false).map_err(fail)?;
        cfg.SetIsWebMessageEnabled(false).map_err(fail)?;
        cfg.SetAreDevToolsEnabled(false).map_err(fail)?;
        cfg.SetAreDefaultScriptDialogsEnabled(false).map_err(fail)?;
        cfg.cast::<ICoreWebView2Settings4>()
            .map_err(fail)?
            .SetIsPasswordAutosaveEnabled(false)
            .map_err(fail)?;
        web.controller()
            .cast::<ICoreWebView2Controller4>()
            .map_err(fail)?
            .SetAllowExternalDrop(false)
            .map_err(fail)?;
        view.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, a| {
                if let Some(a) = a {
                    a.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?
                }
                Ok(())
            })),
            &mut token,
        )
        .map_err(fail)?;
        view.cast::<ICoreWebView2_18>()
            .map_err(fail)?
            .add_LaunchingExternalUriScheme(
                &LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, a| {
                    if let Some(a) = a {
                        a.SetCancel(true)?
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(fail)?;
        view.cast::<ICoreWebView2_5>()
            .map_err(fail)?
            .add_ClientCertificateRequested(
                &ClientCertificateRequestedEventHandler::create(Box::new(|_, a| {
                    if let Some(a) = a {
                        a.SetCancel(true)?;
                        a.SetHandled(true)?
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(fail)?;
        view.cast::<ICoreWebView2_10>()
            .map_err(fail)?
            .add_BasicAuthenticationRequested(
                &BasicAuthenticationRequestedEventHandler::create(Box::new(|_, a| {
                    if let Some(a) = a {
                        a.SetCancel(true)?
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(fail)?;
        let org = origin.clone();
        view.add_FrameNavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, a| {
                if let Some(a) = a {
                    let mut uri = windows::core::PWSTR::null();
                    a.Uri(&mut uri)?;
                    let uri = take_pwstr(uri);
                    if !target(&uri)
                        .is_some_and(|u| u.origin().ascii_serialization() == *org.borrow())
                    {
                        a.SetCancel(true)?
                    }
                }
                Ok(())
            })),
            &mut token,
        )
        .map_err(fail)?;
        let busy = loading.clone();
        let ready = loaded.clone();
        let find_state = find.clone();
        let document = doc_epoch.clone();
        let devtools_owner = devtools_epoch.clone();
        let nav_gate = gate.clone();
        let nav_accepted = accepted.clone();
        let refresh_start = refresh.clone();
        let start_dir = dir.clone();
        view.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, a| {
                if let Some(a) = a {
                    let mut cancelled = BOOL::default();
                    a.Cancel(&mut cancelled)?;
                    let active = !cancelled.as_bool();
                    if active {
                        nav_accepted.set(false);
                        let mut redirected = BOOL::default();
                        let _ = a.IsRedirected(&mut redirected);
                        let mut uri = windows::core::PWSTR::null();
                        let uri = if a.Uri(&mut uri).is_ok() && !uri.is_null() {
                            Some(take_pwstr(uri))
                        } else {
                            None
                        };
                        let cleared = nav_gate.borrow_mut().on_navigation(
                            uri.as_deref(),
                            redirected.as_bool(),
                            Instant::now(),
                        );
                        if let Some(armed) = cleared {
                            download::cleanup_sink(&start_dir, armed.id);
                        }
                        ready.set(false);
                        find_state.borrow_mut().reset();
                        document.set(document.get().wrapping_add(1));
                        // Any accepted main-frame navigation starts a replacement document (including
                        // same-origin and redirects): old DevTools confirmation tickets go stale.
                        devtools_owner.set(next_devtools_generation());
                        let mut navigation_id = 0u64;
                        if a.NavigationId(&mut navigation_id).is_ok() {
                            refresh_start
                                .borrow_mut()
                                .on_navigation_started(navigation_id);
                        }
                    }
                    busy.set(active);
                }
                Ok(())
            })),
            &mut token,
        )
        .map_err(fail)?;
        let busy = loading.clone();
        let ready = loaded.clone();
        let msg = notice.clone();
        let done_gate = gate.clone();
        let done_accepted = accepted.clone();
        let refresh_done = refresh.clone();
        let done_view = view.clone();
        let done_book = book.clone();
        let done_dir = dir.clone();
        view.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, a| {
                busy.set(false);
                let mut ok = BOOL::default();
                let mut navigation_id = 0u64;
                let navigation_id = if let Some(a) = a.as_ref() {
                    a.IsSuccess(&mut ok)?;
                    a.NavigationId(&mut navigation_id)
                        .ok()
                        .map(|()| navigation_id)
                } else {
                    None
                };
                let success = ok.as_bool();
                if let Some(navigation_id) = navigation_id {
                    refresh_done
                        .borrow_mut()
                        .on_navigation_completed(navigation_id, success);
                }
                let was_accepted = done_accepted.replace(false);
                let absorbed = !success && was_accepted;
                if !absorbed {
                    ready.set(success);
                    if !success && msg.borrow().is_empty() {
                        *msg.borrow_mut() = download::PAGE_LOAD_FAILED.into()
                    }
                }
                if success {
                    let mut uri = windows::core::PWSTR::null();
                    let current = if done_view.Source(&mut uri).is_ok() && !uri.is_null() {
                        take_pwstr(uri)
                    } else {
                        String::new()
                    };
                    let dropped = done_gate
                        .borrow_mut()
                        .on_loaded(&current, true, Instant::now());
                    if let Some(armed) = dropped {
                        download::cleanup_sink(&done_dir, armed.id);
                        // A normal document load (non-attachment HTML/JSON/plain response) is
                        // never a saved download; visibly explain the refusal in the receipt list.
                        download::report_non_attachment_load(&done_book, &armed);
                    }
                }
                Ok(())
            })),
            &mut token,
        )
        .map_err(fail)?;
        download::install_handler(
            &view,
            tab_id,
            gate.clone(),
            book,
            download::PageDownloadFlags {
                loading: loading.clone(),
                loaded: loaded.clone(),
                accepted: accepted.clone(),
                notice: notice.clone(),
            },
            dir.clone(),
            &mut token,
        )?;
    }
    Ok(Tab {
        id: tab_id,
        web,
        _ctx: ctx,
        dir,
        origin,
        loading,
        loaded,
        doc_epoch,
        devtools_epoch,
        notice,
        find,
        gate,
        refresh,
    })
}
fn read_zoom(web: &WebView) -> std::result::Result<u16, String> {
    let mut factor = 1.0_f64;
    unsafe {
        web.controller()
            .cast::<ICoreWebView2Controller>()
            .map_err(|_| "无法读取当前标签的缩放比例。".to_owned())?
            .ZoomFactor(&mut factor)
            .map_err(|_| "无法读取当前标签的缩放比例。".to_owned())?;
    }
    let percent = (factor * 100.0).round();
    if !factor.is_finite() || !(25.0..=500.0).contains(&percent) {
        return Err("缩放比例反馈无效。".into());
    }
    Ok(percent as u16)
}
fn set_zoom(web: &WebView, percent: u16) -> std::result::Result<(), String> {
    if !zoom_allowed(percent) {
        return Err("不支持的缩放比例。".into());
    }
    unsafe {
        web.controller()
            .cast::<ICoreWebView2Controller>()
            .map_err(|_| "无法调整当前标签的缩放比例。".to_owned())?
            .SetZoomFactor(percent as f64 / 100.0)
            .map_err(|_| "无法调整当前标签的缩放比例。".to_owned())?;
    }
    Ok(())
}
fn find_object(web: &WebView) -> std::result::Result<ICoreWebView2Find, String> {
    unsafe {
        web.webview()
            .cast::<ICoreWebView2_28>()
            .map_err(|_| FIND_UNAVAILABLE.to_owned())?
            .Find()
            .map_err(|_| FIND_UNAVAILABLE.to_owned())
    }
}
fn read_find_counts(find: &ICoreWebView2Find) -> windows::core::Result<(i32, i32)> {
    unsafe {
        let mut count = 0i32;
        find.MatchCount(&mut count)?;
        let mut active = 0i32;
        find.ActiveMatchIndex(&mut active)?;
        Ok((count.max(0), active))
    }
}
fn stop_find_quiet(t: &Tab) {
    let had_session = {
        let mut state = t.find.borrow_mut();
        let active = state.state != FindStateKind::Idle;
        state.reset();
        active
    };
    if had_session {
        if let Ok(find) = find_object(&t.web) {
            let _ = unsafe { find.Stop() };
        }
    }
}
fn page_tab<'a>(slot: &'a Slot, action: &str) -> std::result::Result<&'a Tab, String> {
    let tab = slot.tab.as_ref();
    let same_origin = tab.is_some_and(|t| {
        let url = t.web.url().ok();
        let origin = t.origin.borrow();
        page_same_origin(origin.as_str(), url.as_deref())
    });
    let (loading, loaded) = tab.map_or((false, false), |t| (t.loading.get(), t.loaded.get()));
    match page_action_error(action, slot.bounds.is_some(), loading, loaded, same_origin) {
        Some(error) => Err(error),
        None => tab.ok_or_else(|| format!("当前标签页没有已加载的同源网页，无法{action}。")),
    }
}
fn find_page(t: &Tab, term: &str) -> std::result::Result<(), String> {
    let wide: Vec<u16> = term.encode_utf16().chain(std::iter::once(0)).collect();
    let find = find_object(&t.web)?;
    let env = t
        .web
        .environment()
        .cast::<ICoreWebView2Environment15>()
        .map_err(|_| FIND_UNAVAILABLE.to_owned())?;
    let options = unsafe { env.CreateFindOptions() }
        .map_err(|_| "无法创建页面内查找选项。".to_owned())?;
    unsafe {
        options
            .SetFindTerm(PCWSTR::from_raw(wide.as_ptr()))
            .map_err(|_| "无法设置页面内查找选项。".to_owned())?;
        options
            .SetSuppressDefaultFindDialog(true)
            .map_err(|_| "无法设置页面内查找选项。".to_owned())?;
    }
    let generation = t.find.borrow_mut().begin();
    let state = t.find.clone();
    let notice = t.notice.clone();
    let find_for_read = find.clone();
    let handler = webview2_com::FindStartCompletedHandler::create(Box::new(move |result| {
        if result.is_err() {
            let applied = state.borrow_mut().complete(generation, None);
            if applied {
                *notice.borrow_mut() = FIND_START_FAILED.to_owned();
            }
            return Ok(());
        }
        let counts = read_find_counts(&find_for_read).ok();
        let applied = state.borrow_mut().complete(generation, counts);
        if applied && counts.is_none() {
            *notice.borrow_mut() = FIND_READ_FAILED.to_owned();
        }
        Ok(())
    }));
    if unsafe { find.Start(&options, &handler) }.is_err() {
        let applied = t.find.borrow_mut().complete(generation, None);
        if applied {
            *t.notice.borrow_mut() = FIND_START_FAILED.to_owned();
        }
        return Err(FIND_START_FAILED.to_owned());
    }
    Ok(())
}
fn step_find(t: &Tab, next: bool) -> std::result::Result<(), String> {
    let generation = {
        let state = t.find.borrow();
        if state.state == FindStateKind::Working {
            return Err("查找尚未完成，请稍候。".into());
        }
        if state.state != FindStateKind::Ready {
            return Err("请先查找页面内容。".into());
        }
        if state.count <= 0 {
            return Err("当前没有匹配结果。".into());
        }
        state.generation
    };
    let find = find_object(&t.web)?;
    let moved = unsafe {
        if next {
            find.FindNext()
        } else {
            find.FindPrevious()
        }
    };
    if moved.is_err() {
        return Err("无法移动到匹配结果。".to_owned());
    }
    let counts = read_find_counts(&find).map_err(|_| FIND_READ_FAILED.to_owned())?;
    let mut state = t.find.borrow_mut();
    if !state.update_counts(generation, counts.0, counts.1) {
        return Err("查找状态已变化，请重新查找。".into());
    }
    Ok(())
}
fn stop_find(t: &Tab) -> std::result::Result<(), String> {
    let had_session = {
        let mut state = t.find.borrow_mut();
        let active = state.state != FindStateKind::Idle;
        state.reset();
        active
    };
    match find_object(&t.web) {
        Ok(find) => unsafe { find.Stop().map_err(|_| "无法停止页面内查找。".to_owned()) },
        Err(_) if !had_session => Ok(()),
        Err(error) => Err(error),
    }
}
fn print_page(t: &Tab) -> std::result::Result<(), String> {
    unsafe {
        t.web
            .webview()
            .cast::<ICoreWebView2_16>()
            .map_err(|_| PRINT_UNAVAILABLE.to_owned())?
            .ShowPrintUI(COREWEBVIEW2_PRINT_DIALOG_KIND_BROWSER)
            .map_err(|_| "无法打开浏览器打印预览。".to_owned())?;
    }
    Ok(())
}
fn read_live_find(t: &Tab) -> FindStatus {
    let mut status = t.find.borrow().clone();
    if status.state != FindStateKind::Ready {
        return status;
    }
    if let Ok(find) = find_object(&t.web) {
        if let Ok((count, active)) = read_find_counts(&find) {
            let mut state = t.find.borrow_mut();
            if state.update_counts(status.generation, count, active) {
                status.count = state.count;
                status.active = state.active;
            }
        }
    }
    status
}
fn bump_devtools_epoch(t: &Tab) {
    t.devtools_epoch.set(next_devtools_generation());
}
fn open_devtools(t: &Tab) -> std::result::Result<&'static str, &'static str> {
    // The official ICoreWebView2::OpenDevToolsWindow path is the only DevTools entry. It opens the
    // native window owned by this private WebView even though AreDevToolsEnabled stays false, so
    // context menus, shortcuts, scripting and CDP routing from the page remain unavailable.
    let raw = unsafe { t.web.webview().OpenDevToolsWindow() };
    devtools_receipt(raw.map_err(|_| ()))
}
fn open_devtools_page(
    slot: &Slot,
    tab: u8,
    devtools_epoch: u64,
) -> std::result::Result<(), String> {
    // Reuses the existing visible / loaded / same-origin page guard before the ticket gate.
    // "Visible" means the real full guest is showing: bounds alone are not enough while a native
    // cutout menu (clip_active) still owns the region.
    let t = page_tab(slot, "打开开发者工具")?;
    t.notice.borrow_mut().clear();
    let url = t.web.url().ok();
    let origin = t.origin.borrow().clone();
    let page = DevToolsPageState {
        tab_id: t.id,
        devtools_epoch: t.devtools_epoch.get(),
        visible: slot.bounds.is_some() && !slot.clip_active,
        loading: t.loading.get(),
        loaded: t.loaded.get(),
    };
    let ticket = DevToolsTicket { tab, devtools_epoch };
    devtools_gate(page, &origin, url.as_deref(), ticket).map_err(str::to_owned)?;
    let notice = open_devtools(t).map_err(str::to_owned)?;
    *t.notice.borrow_mut() = notice.to_owned();
    Ok(())
}
fn snap(
    t: &Tab,
    capture: CaptureStatus,
    download_status: super::download_policy::DownloadStatus,
    chrome_debug: super::ChromeDebugStatus,
) -> std::result::Result<Snapshot, String> {
    let mut b = BOOL::default();
    let mut f = BOOL::default();
    unsafe {
        t.web.webview().CanGoBack(&mut b).map_err(fail)?;
        t.web.webview().CanGoForward(&mut f).map_err(fail)?
    }
    let address = t
        .web
        .url()
        .ok()
        .filter(|s| target(s).is_some())
        .unwrap_or_default();
    Ok(Snapshot {
        address,
        back: b.as_bool(),
        forward: f.as_bool(),
        loading: t.loading.get(),
        notice: t.notice.borrow().clone(),
        zoom: read_zoom(&t.web)?,
        find: read_live_find(t),
        capture,
        download: download_status,
        tab: t.id,
        devtools_epoch: t.devtools_epoch.get(),
        chrome_debug,
        refresh: t.refresh.borrow().receipt(),
        selection: None,
    })
}
/// S8: the independent Google Chrome window uses the same S7 live-page gate and exclusive ticket
/// as the WebView2 entry, but its target URL is read from the Tab's current real URL here; the
/// renderer never supplies a URL, executable, flags, PID or profile path. If Chrome is missing,
/// fails genuine verification, conflicts with policy, or cannot be isolated in its own Job, the
/// real error is returned and no Edge window is opened as a fallback.
fn open_chrome_devtools_page(
    slot: &mut Slot,
    tab: u8,
    devtools_epoch: u64,
) -> std::result::Result<(), String> {
    let (url, tab_id) = {
        let t = page_tab(slot, "在 Google Chrome 中调试")?;
        let url = t.web.url().ok();
        let origin = t.origin.borrow().clone();
        let page = DevToolsPageState {
            tab_id: t.id,
            devtools_epoch: t.devtools_epoch.get(),
            visible: slot.bounds.is_some() && !slot.clip_active,
            loading: t.loading.get(),
            loaded: t.loaded.get(),
        };
        let ticket = DevToolsTicket { tab, devtools_epoch };
        devtools_gate(page, &origin, url.as_deref(), ticket).map_err(str::to_owned)?;
        let url = url.ok_or_else(|| DEVTOOLS_NOT_READY.to_owned())?;
        (url, t.id)
    };
    if let Some(t) = slot.tab.as_ref() {
        t.notice.borrow_mut().clear();
    }
    let notice = slot.chrome.launch(&url, tab_id)?;
    if let Some(t) = slot.tab.as_ref() {
        *t.notice.borrow_mut() = notice.to_owned();
    }
    Ok(())
}
/// Reconciles only our own Chrome process handle (manual close/crash). A finished Chrome clears its
/// own request receipt so a later poll no longer claims it is open and a fresh launch is possible.
fn reconcile_chrome(slot: &mut Slot) {
    if slot.chrome.reconcile() {
        if let Some(t) = &slot.tab {
            let mut notice = t.notice.borrow_mut();
            if notice.as_str() == CHROME_REQUESTED_NOTICE {
                notice.clear();
            }
        }
    }
}
pub(super) fn dispatch(
    win: &tauri::WebviewWindow,
    op: Op,
    seq: u64,
) -> std::result::Result<Snapshot, String> {
    if matches!(&op, Op::ReadSelection { .. }) {
        return Err("选区读取只能通过异步入口。".into());
    }
    if matches!(&op, Op::Capture {}) {
        return capture::capture_page(win, seq);
    }
    if let Op::SaveDownload { id } = &op {
        return download::save_download(seq, *id);
    }
    SLOT.with(|s| {
        let mut slot = s.try_borrow_mut().map_err(|_| "浏览器正在打开。")?;
        if seq <= slot.seq {
            return Err("已忽略过期的浏览请求。".into());
        }
        slot.seq = seq;
        download::reconcile(&mut slot);
        capture::reconcile(&mut slot);
        reconcile_chrome(&mut slot);
        match op {
            Op::SelectTab { id } => {
                if !(1..=4).contains(&id) {return Err("标签页无效。".into());}
                if id!=slot.active_id {
                    if slot.clip_active {
                        let cleared = slot
                            .tab
                            .as_ref()
                            .map_or(Ok(()), |tab| clear_region_for_tab(win, tab));
                        cleared.map_err(|e| format!("无法切换标签页：{e}"))?;
                        slot.clip_active = false;
                    }
                    let previous = slot.active_id;
                    download::clear_all_arms(&mut slot);
                    slot.downloads
                        .borrow_mut()
                        .cancel_downloading_for_tab(previous, download::DOWNLOAD_TAB_SWITCHED);
                    slot.capture.reset();
                    slot.view_epoch = slot.view_epoch.wrapping_add(1);
                    slot.download_epoch = next_auth_epoch(slot.download_epoch, AuthBoundary::TabSwitch);
                    if let Some(tab)=&slot.tab {stop_find_quiet(tab);tab.web.set_visible(false).map_err(fail)?;}
                    if let Some(tab)=slot.tab.take() {slot.parked.insert(previous,tab);}
                    slot.active_id=id;
                    slot.tab=slot.parked.remove(&id);
                    if let Some(tab)=&slot.tab {stop_find_quiet(tab);}
                    // Moved tabs stay hidden until React measures the destination canvas.
                    slot.bounds=None;
                    slot.viewport=None;
                }
            }
            Op::DropTab { id } => {
                if !(1..=4).contains(&id) || id==slot.active_id {return Err("先切换标签页再关闭。".into());}
                slot.capture.reset();
                slot.chrome.end_for_tab(id);
                if let Some(t)=slot.parked.remove(&id) {
                    download::clear_tab_arm(&t);
                    slot.downloads
                        .borrow_mut()
                        .cancel_downloading_for_tab(id, download::DOWNLOAD_TAB_CLOSED);
                    stop_find_quiet(&t);
                    dispose(t);
                }
            }
            Op::Close => {
                slot.chrome.shutdown();
                slot.capture.reset();
                download::clear_all_arms(&mut slot);
                for tab_id in 1..=4u8 {
                    slot.downloads
                        .borrow_mut()
                        .cancel_downloading_for_tab(tab_id, download::DOWNLOAD_TAB_CLOSED);
                }
                slot.downloads.borrow_mut().clear_all();
                if let Some(t) = &slot.tab {
                    if slot.clip_active {
                        let _ = clear_region_for_tab(win, t);
                    }
                }
                slot.clip_active = false;
                for (_,t) in std::mem::take(&mut slot.parked) {stop_find_quiet(&t);dispose(t);}
                slot.active_id=1;
                if let Some(t) = slot.tab.take() {
                    stop_find_quiet(&t);
                    dispose(t)
                }
                slot.bounds = None;
                slot.viewport = None;
                slot.download_epoch = next_auth_epoch(slot.download_epoch, AuthBoundary::Hide);
                return Ok(Snapshot::default());
            }
            Op::Hide => {
                slot.capture.abort_active(CAPTURE_STALE);
                download::clear_all_arms(&mut slot);
                slot.view_epoch = slot.view_epoch.wrapping_add(1);
                slot.download_epoch = next_auth_epoch(slot.download_epoch, AuthBoundary::Hide);
                let was_clipped = slot.clip_active;
                let mut cleared = !was_clipped;
                if let Some(t) = &slot.tab {
                    if was_clipped {
                        cleared = clear_region_for_tab(win, t).is_ok();
                    }
                    stop_find_quiet(t);
                    if let Err(e) = t.web.set_visible(false) {
                        slot.bounds = None;
                        if cleared {
                            slot.clip_active = false;
                        }
                        return Err(fail(e));
                    }
                }
                slot.bounds = None;
                slot.viewport = None;
                if cleared {
                    slot.clip_active = false;
                }
            }
            Op::Show {
                bounds: input,
                viewport,
            } => {
                // Geometry/layout sync: capture's view_epoch still advances and any active capture
                // is aborted (unchanged geometry protection). A pure valid-bounds Show is
                // `GeometrySync` for downloads: an armed ticket in the visible, unchanged document
                // survives layout syncs so the status strip can offer “载入并下载”.
                slot.capture.abort_active(CAPTURE_STALE);
                slot.download_epoch =
                    next_auth_epoch(slot.download_epoch, AuthBoundary::GeometrySync);
                slot.view_epoch = slot.view_epoch.wrapping_add(1);
                let r = match bounds(win, input, viewport) {
                    Ok(v) => v,
                    Err(e) => {
                        // Invalid bounds genuinely hide the webview: fail closed for downloads too.
                        if slot.clip_active {
                            let cleared = slot
                                .tab
                                .as_ref()
                                .map_or(true, |tab| clear_region_for_tab(win, tab).is_ok());
                            if cleared {
                                slot.clip_active = false;
                            }
                        }
                        download::clear_all_arms(&mut slot);
                        slot.download_epoch =
                            next_auth_epoch(slot.download_epoch, AuthBoundary::Hide);
                        slot.bounds = None;
                        slot.viewport = None;
                        if let Some(t) = &slot.tab {
                            let _ = t.web.set_visible(false);
                        }
                        return Err(e);
                    }
                };
                if slot.clip_active {
                    let cleared = slot
                        .tab
                        .as_ref()
                        .map_or(Ok(()), |tab| clear_region_for_tab(win, tab));
                    if let Err(e) = cleared {
                        hide_after_geometry_error(win, &mut slot);
                        return Err(e);
                    }
                    slot.clip_active = false;
                }
                let same_bounds = slot.bounds == Some(r);
                slot.bounds = Some(r);
                slot.viewport = Some(viewport);
                if let Some(t) = &slot.tab {
                    if !same_bounds {
                        if let Err(e) = t.web.set_bounds(r) {
                            hide_after_geometry_error(win, &mut slot);
                            return Err(fail(e));
                        }
                        if let Err(e) = t.web.set_visible(true) {
                            hide_after_geometry_error(win, &mut slot);
                            return Err(fail(e));
                        }
                    }
                }
            }
            Op::ShowCutout {
                bounds: input,
                viewport,
                cutout,
            } => {
                slot.capture.abort_active(CAPTURE_STALE);
                slot.download_epoch =
                    next_auth_epoch(slot.download_epoch, AuthBoundary::GeometrySync);
                slot.view_epoch = slot.view_epoch.wrapping_add(1);
                let r = match bounds(win, input, viewport) {
                    Ok(v) => v,
                    Err(e) => {
                        hide_after_geometry_error(win, &mut slot);
                        return Err(e);
                    }
                };
                if guest_region::validate_logical_hole(input[2], input[3], cutout).is_err() {
                    hide_after_geometry_error(win, &mut slot);
                    return Err("当前网页可见区域不足，无法同时显示浮层。".into());
                }
                if slot.tab.is_none() {
                    hide_after_geometry_error(win, &mut slot);
                    return Err("当前标签没有可保留的浏览画面。".into());
                }
                // Close/open/switch overlays all target the same measured guest rectangle. Only a
                // real geometry change rebinds the WebView; a pure cutout update (menu -> extensions
                // or a subpanel height change) uses the existing bounds and atomically replaces
                // the window region, so the page never resets or jumps.
                let same_bounds = slot.bounds == Some(r);
                let was_visible = slot.bounds.is_some();
                let old_clipped = slot.clip_active;
                if !same_bounds {
                    let tab = slot.tab.as_ref().expect("checked above");
                    if let Err(e) = tab.web.set_bounds(r) {
                        hide_after_geometry_error(win, &mut slot);
                        return Err(fail(e));
                    }
                }
                let outcome = {
                    let tab = slot.tab.as_ref().expect("checked above");
                    try_show_cutout(win, tab, input, cutout, old_clipped, was_visible)
                };
                match outcome {
                    Ok(()) => {
                        slot.bounds = Some(r);
                        slot.viewport = Some(viewport);
                        slot.clip_active = true;
                    }
                    Err(failure) => {
                        slot.clip_active = failure.state.region_may_exist();
                        hide_after_geometry_error(win, &mut slot);
                        return Err(failure.message);
                    }
                }
            }
            Op::State => {}
            Op::SetZoom { percent } => {
                if !zoom_allowed(percent) {
                    return Err("不支持的缩放比例。".into());
                }
                slot.capture.abort_active(CAPTURE_STALE);
                let t = slot
                    .tab
                    .as_ref()
                    .ok_or("当前标签尚未打开网页，无法调整缩放。")?;
                set_zoom(&t.web, percent)?;
            }
            Op::Open { address } => {
                let u = target(&address).ok_or("请输入 HTTPS 网址，或带端口的本地测试页。")?;
                let r = slot.bounds.ok_or("当前浏览区域不可见。")?;
                let changes_origin = slot
                    .tab
                    .as_ref()
                    .is_some_and(|t| *t.origin.borrow() != u.origin().ascii_serialization());
                if slot.clip_active && (changes_origin || slot.tab.is_none()) {
                    return Err("请先关闭浏览浮层，再切换到其他站点。".into());
                }
                download::clear_all_arms(&mut slot);
                slot.capture.reset();
                slot.view_epoch = slot.view_epoch.wrapping_add(1);
                slot.download_epoch =
                    next_auth_epoch(slot.download_epoch, AuthBoundary::DocumentChange);
                if changes_origin {
                    if let Some(old) = slot.tab.take() {
                        stop_find_quiet(&old);
                        dispose(old)
                    }
                    slot.clip_active = false;
                }
                if slot.tab.is_none() {
                    let built = build(win, r, slot.active_id, slot.downloads.clone())?;
                    slot.tab = Some(built)
                }
                let t = slot.tab.as_ref().unwrap();
                *t.origin.borrow_mut() = u.origin().ascii_serialization();
                t.notice.borrow_mut().clear();
                bump_devtools_epoch(t);
                t.refresh.borrow_mut().clear_for_document_change();
                t.loaded.set(false);
                t.doc_epoch.set(t.doc_epoch.get().wrapping_add(1));
                stop_find_quiet(t);
                t.web.load_url(u.as_str()).map_err(fail)?;
                t.web.set_visible(true).map_err(fail)?;
            }
            Op::ArmDownload { url } => download::arm_download(&mut slot, &url)?,
            Op::LoadArmedDownload {} => download::load_armed_download(&mut slot)?,
            Op::CancelDownloadArm {} => download::cancel_arm(&mut slot)?,
            Op::SaveDownload { .. } => unreachable!(),
            Op::ClearDownloads {} => {
                slot.downloads
                    .borrow_mut()
                    .clear()
                    .map_err(|e| e.to_owned())?;
            }
            Op::ResetSession {} => {
                if slot.clip_active {
                    if let Some(t) = &slot.tab {
                        let _ = clear_region_for_tab(win, t);
                    }
                }
                slot.clip_active = false;
                // Replaces the receipt book wholesale; releasing owned temp profiles is async.
                slot.reset_session();
                return Ok(Snapshot::default());
            }
            Op::Find { term } => {
                let t = page_tab(&slot, "在页面中查找")?;
                t.notice.borrow_mut().clear();
                if let Some(error) = find_term_error(&term) {
                    return Err(error.to_owned());
                }
                find_page(t, &term)?;
            }
            Op::FindNext {} => {
                let t = page_tab(&slot, "查找下一处")?;
                t.notice.borrow_mut().clear();
                step_find(t, true)?;
            }
            Op::FindPrevious {} => {
                let t = page_tab(&slot, "查找上一处")?;
                t.notice.borrow_mut().clear();
                step_find(t, false)?;
            }
            Op::FindStop {} => {
                let t = page_tab(&slot, "关闭页面内查找")?;
                t.notice.borrow_mut().clear();
                stop_find(t)?;
            }
            Op::Print {} => {
                let t = page_tab(&slot, "打印当前网页")?;
                t.notice.borrow_mut().clear();
                print_page(t)?;
            }
            Op::OpenDevTools { tab, devtools_epoch } => {
                open_devtools_page(&slot, tab, devtools_epoch)?;
            }
            Op::OpenChromeDevTools { tab, devtools_epoch } => {
                open_chrome_devtools_page(&mut slot, tab, devtools_epoch)?;
            }
            Op::Capture {} => unreachable!(),
            Op::ReadSelection { .. } => unreachable!("handled before dispatch"),
            act => {
                if slot.bounds.is_none() {
                    return Err("浏览器未显示。".into());
                }
                // Refuse duplicate/late explicit refresh before touching any unrelated bookkeeping.
                if matches!(&act, Op::Refresh) {
                    let t = slot.tab.as_ref().ok_or("尚未打开网页。")?;
                    if t.refresh.borrow().receipt().is_pending() {
                        return Err(REFRESH_ALREADY_PENDING.into());
                    }
                    if t.loading.get() {
                        return Err(REFRESH_PAGE_LOADING.into());
                    }
                }
                download::clear_all_arms(&mut slot);
                slot.download_epoch =
                    next_auth_epoch(slot.download_epoch, AuthBoundary::DocumentChange);
                slot.capture.reset();
                let t = slot.tab.as_ref().ok_or("尚未打开网页。")?;
                t.notice.borrow_mut().clear();
                unsafe {
                    match act {
                        Op::Back => {
                            bump_devtools_epoch(t);
                            t.refresh.borrow_mut().clear_for_document_change();
                            t.loaded.set(false);
                            t.doc_epoch.set(t.doc_epoch.get().wrapping_add(1));
                            stop_find_quiet(t);
                            t.web.webview().GoBack().map_err(fail)?
                        }
                        Op::Forward => {
                            bump_devtools_epoch(t);
                            t.refresh.borrow_mut().clear_for_document_change();
                            t.loaded.set(false);
                            t.doc_epoch.set(t.doc_epoch.get().wrapping_add(1));
                            stop_find_quiet(t);
                            t.web.webview().GoForward().map_err(fail)?
                        }
                        Op::Refresh => {
                            bump_devtools_epoch(t);
                            let refresh_id = next_refresh_id();
                            t.refresh
                                .borrow_mut()
                                .begin(refresh_id)
                                .map_err(str::to_owned)?;
                            t.loaded.set(false);
                            t.doc_epoch.set(t.doc_epoch.get().wrapping_add(1));
                            stop_find_quiet(t);
                            t.web.reload().map_err(|_| {
                                t.refresh
                                    .borrow_mut()
                                    .fail_request(refresh_id, REFRESH_API_FAILED);
                                REFRESH_API_FAILED
                            })?;
                        }
                        Op::Stop => {
                            let stopped = t.web.webview().Stop().map_err(fail);
                            if stopped.is_ok() {
                                t.refresh.borrow_mut().cancel_stopped();
                            }
                            stopped?
                        }
                        _ => unreachable!(),
                    }
                }
            }
        }
        download::reconcile(&mut slot);
        capture::reconcile(&mut slot);
        reconcile_chrome(&mut slot);
        let capture = slot.capture.status();
        let download = download::status(&slot);
        let chrome_debug = slot.chrome.status();
        match slot.tab.as_ref() {
            Some(t) => snap(t, capture, download, chrome_debug),
            None => Ok(Snapshot {
                capture,
                download,
                ..Snapshot::default()
            }),
        }
    })
}

pub(super) struct SelectionTicket {
    permit: SelectionPermit,
    tab: u8,
    devtools_epoch: u64,
    doc_epoch: u64,
    view_epoch: u64,
    seq: u64,
    address: String,
}

pub(super) enum SelectionStart {
    Rejected(Snapshot),
    Ready(SelectionTicket),
}

fn selection_rejected(failure: SelectionFailure, tab: u8, devtools_epoch: u64) -> Snapshot {
    Snapshot {
        selection: Some(SelectionOutcome::failure(failure, tab, devtools_epoch)),
        ..Snapshot::default()
    }
}

/// Re-checks the explicit ownership ticket and the loopback-only policy against the live Tab.
fn selection_gate(slot: &Slot, tab: u8, devtools_epoch: u64) -> std::result::Result<(&Tab, String), SelectionFailure> {
    if tab == 0
        || devtools_epoch == 0
        || slot.bounds.is_none()
        || slot.clip_active
        || slot.viewport.is_none()
    {
        return Err(SelectionFailure::PermitInvalid);
    }
    let t = slot.tab.as_ref().ok_or(SelectionFailure::PermitInvalid)?;
    if t.id != tab
        || t.devtools_epoch.get() != devtools_epoch
        || t.loading.get()
        || !t.loaded.get()
    {
        return Err(SelectionFailure::PermitInvalid);
    }
    let url = t.web.url().map_err(|_| SelectionFailure::PermitInvalid)?;
    if super::devtools_policy::devtools_target(url.as_str()).is_none() {
        return Err(SelectionFailure::PermitInvalid);
    }
    if !page_same_origin(&t.origin.borrow(), Some(url.as_str())) {
        return Err(SelectionFailure::PermitInvalid);
    }
    Ok((t, url))
}

fn selection_client_rect(hwnd: HWND) -> Option<ScreenRect> {
    let mut rc = RECT::default();
    if unsafe { GetClientRect(hwnd, &mut rc) }.is_err() {
        return None;
    }
    let width = rc.right.checked_sub(rc.left)?;
    let height = rc.bottom.checked_sub(rc.top)?;
    if width <= 0 || height <= 0 {
        return None;
    }
    let mut origin = POINT { x: 0, y: 0 };
    if !unsafe { ClientToScreen(hwnd, &mut origin) }.as_bool() {
        return None;
    }
    ScreenRect::new(
        origin.x,
        origin.y,
        origin.x.checked_add(width)?,
        origin.y.checked_add(height)?,
    )
}

/// Builds the one-shot permit entirely from live native facts: verified WRY child, real host and
/// guest screen client rectangles, and the scale derived from the last validated viewport.
fn build_selection_permit(
    win: &tauri::WebviewWindow,
    slot: &Slot,
    tab: &Tab,
) -> std::result::Result<SelectionPermit, SelectionFailure> {
    let clip = guest_region::verify_active_guest(win, &tab.web)
        .map_err(|_| SelectionFailure::PermitInvalid)?;
    let parent = win.hwnd().map_err(|_| SelectionFailure::PermitInvalid)?;
    if parent.0.is_null() || clip.child.is_null() {
        return Err(SelectionFailure::PermitInvalid);
    }
    let host = selection_client_rect(parent).ok_or(SelectionFailure::PermitInvalid)?;
    let guest = selection_client_rect(HWND(clip.child)).ok_or(SelectionFailure::PermitInvalid)?;
    if !host.contains_rect(guest) {
        return Err(SelectionFailure::PermitInvalid);
    }
    let [vw, vh] = slot.viewport.ok_or(SelectionFailure::PermitInvalid)?;
    if vw < 100 || vh < 100 {
        return Err(SelectionFailure::PermitInvalid);
    }
    let size = win.inner_size().map_err(|_| SelectionFailure::PermitInvalid)?;
    let sx = f64::from(size.width) / f64::from(vw);
    let sy = f64::from(size.height) / f64::from(vh);
    if !sx.is_finite() || !sy.is_finite() || (sx - sy).abs() > sx * 0.02 {
        return Err(SelectionFailure::PermitInvalid);
    }
    let scale = (sx + sy) / 2.0;
    if !scale.is_finite()
        || !(selection_quote::MIN_UI_SCALE..=selection_quote::MAX_UI_SCALE).contains(&scale)
    {
        return Err(SelectionFailure::PermitInvalid);
    }
    Ok(SelectionPermit {
        parent_hwnd: parent.0 as usize,
        child_hwnd: clip.child as usize,
        owner_pid: std::process::id(),
        host_client_rect: host,
        guest_client_rect: guest,
        scale,
    })
}

fn begin_selection(
    win: &tauri::WebviewWindow,
    tab: u8,
    devtools_epoch: u64,
    seq: u64,
) -> std::result::Result<SelectionStart, String> {
    SLOT.with(|s| {
        let mut slot = s.try_borrow_mut().map_err(|_| "浏览器正在打开。".to_owned())?;
        if seq <= slot.seq {
            return Err("已忽略过期的浏览请求。".into());
        }
        slot.seq = seq;
        download::reconcile(&mut slot);
        capture::reconcile(&mut slot);
        reconcile_chrome(&mut slot);
        let (t, address) = match selection_gate(&slot, tab, devtools_epoch) {
            Ok(found) => found,
            Err(failure) => {
                return Ok(SelectionStart::Rejected(selection_rejected(
                    failure,
                    tab,
                    devtools_epoch,
                )));
            }
        };
        let permit = match build_selection_permit(win, &slot, t) {
            Ok(permit) => permit,
            Err(failure) => {
                return Ok(SelectionStart::Rejected(selection_rejected(
                    failure,
                    tab,
                    devtools_epoch,
                )));
            }
        };
        let ticket = SelectionTicket {
            permit,
            tab,
            devtools_epoch,
            doc_epoch: t.doc_epoch.get(),
            view_epoch: slot.view_epoch,
            seq,
            address,
        };
        Ok(SelectionStart::Ready(ticket))
    })
}

/// Second main-thread verification after the bounded MTA read: the same tab, document, view and
/// sequence must still be current, the page must still be fully visible, and the live host/guest
/// rectangles must reproduce the exact permit. Any mismatch discards the quote and its text.
fn finish_selection(
    win: &tauri::WebviewWindow,
    ticket: SelectionTicket,
    result: std::result::Result<SelectionQuote, SelectionFailure>,
    seq: u64,
) -> std::result::Result<Snapshot, String> {
    SLOT.with(|s| {
        let Ok(slot) = s.try_borrow() else {
            return Ok(selection_rejected(
                SelectionFailure::PermitInvalid,
                ticket.tab,
                ticket.devtools_epoch,
            ));
        };
        let mut valid = seq == ticket.seq
            && slot.seq == ticket.seq
            && slot.view_epoch == ticket.view_epoch
            && slot.bounds.is_some()
            && !slot.clip_active
            && slot.viewport.is_some();
        if valid {
            valid = match selection_gate(&slot, ticket.tab, ticket.devtools_epoch) {
                Ok((tab, address)) => {
                    address == ticket.address
                        && tab.doc_epoch.get() == ticket.doc_epoch
                        && tab.loaded.get()
                }
                Err(_) => false,
            };
        }
        if valid {
            valid = slot.tab.as_ref().is_some_and(|tab| {
                build_selection_permit(win, &slot, tab)
                    .ok()
                    .is_some_and(|permit| permit == ticket.permit)
            });
        }
        if !valid {
            return Ok(selection_rejected(
                SelectionFailure::PermitInvalid,
                ticket.tab,
                ticket.devtools_epoch,
            ));
        }
        let outcome = match result {
            Ok(quote) => SelectionOutcome::success(quote, ticket.tab, ticket.devtools_epoch),
            Err(failure) => SelectionOutcome::failure(failure, ticket.tab, ticket.devtools_epoch),
        };
        Ok(Snapshot {
            selection: Some(outcome),
            ..Snapshot::default()
        })
    })
}

/// Two-hop async entry: capture the native permit on the main thread, run the bounded UIA reader on
/// a blocking worker so the UI thread never stalls, then verify ownership again on the main thread
/// before returning the one-shot `Snapshot.selection` value.
pub(super) async fn read_selection_command(
    window: &tauri::WebviewWindow,
    tab: u8,
    devtools_epoch: u64,
    seq: u64,
) -> std::result::Result<Snapshot, String> {
    let shell = window.clone();
    let (send, mut recv) = tauri::async_runtime::channel(1);
    window
        .run_on_main_thread(move || {
            let result = if super::trusted(&shell) {
                begin_selection(&shell, tab, devtools_epoch, seq)
            } else {
                Err("主页面已切换。".to_owned())
            };
            let _ = send.try_send(result);
        })
        .map_err(|_| "无法调用浏览器界面线程。")?;
    let start = recv.recv().await.ok_or("浏览器没有响应。".to_owned())??;
    let ticket = match start {
        SelectionStart::Rejected(snapshot) => return Ok(snapshot),
        SelectionStart::Ready(ticket) => ticket,
    };
    let permit = ticket.permit.clone();
    let quoted = tauri::async_runtime::spawn_blocking(move || selection_quote::read_selection(permit))
        .await
        .unwrap_or_else(|_| Err(SelectionFailure::Unavailable));
    let shell = window.clone();
    let (send, mut recv) = tauri::async_runtime::channel(1);
    window
        .run_on_main_thread(move || {
            let result = if super::trusted(&shell) {
                finish_selection(&shell, ticket, quoted, seq)
            } else {
                Err("主页面已切换。".to_owned())
            };
            let _ = send.try_send(result);
        })
        .map_err(|_| "无法调用浏览器界面线程。")?;
    recv.recv().await.ok_or("浏览器没有响应。".to_owned())?
}
