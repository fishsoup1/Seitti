//! S5 native download endpoint for the isolated sidebar WebView2.
//!
//! Two cooperating official handlers share one per-tab `DownloadGate`:
//! * WRY's `with_download_started_handler` (handler A) refuses every download by default and only
//!   redirects the single armed canonical URL to an owned temporary sink.
//! * `ICoreWebView2_4::add_DownloadStarting` (handler B) verifies URL/tab binding, reads
//!   `ContentDisposition` / `MimeType` / `TotalBytesToReceive`, cancels invalid downloads, and
//!   monitors `BytesReceivedChanged` / `StateChanged` until the bounded sink is validated.
//!
//! No JS, DevTools, fetch service, shell or default Downloads folder is involved.
use super::{SLOT, Slot, Tab, fail, page_tab, snap, stop_find_quiet};
use super::super::download_policy::{
    ARM_BUSY, ArmedDownload, BIND_FAILED, BYTES_EMPTY, BYTES_LARGE, Claim, ClaimedDownload,
    DOWNLOAD_TTL, DownloadArmView, DownloadBook, DownloadGate, DownloadStatus, DownloadTarget,
    MAX_DOWNLOAD_BYTES, META_SIZE_UNKNOWN, NOT_ATTACHMENT, SAVE_CANCELLED, SAVE_EXISTS,
    SAVE_FAILED, SIZE_MISMATCH, SINK_MISSING, SaveTicket, WATCH_FAILED, download_target,
    reconcile_gate, validate_download_bytes, validate_download_meta, validate_download_save_path,
};
use super::super::Snapshot;
use std::{
    cell::{Cell, RefCell},
    io::{self, Read, Write},
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    rc::Rc,
    time::Instant,
};
use webview2_com::{
    BytesReceivedChangedEventHandler, DownloadStartingEventHandler, StateChangedEventHandler,
    take_pwstr,
};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use windows::core::{Interface, PCWSTR, PWSTR};

pub(super) const PAGE_LOAD_FAILED: &str = "页面未能载入。";
pub(super) const DOWNLOAD_TAB_CLOSED: &str = "标签页已关闭，下载已取消，未保留文件。";
pub(super) const DOWNLOAD_TAB_SWITCHED: &str = "标签页已切换，下载已取消，未保留文件。";
const CAP_EXCEEDED: &str = "文件超过 2 MB 上限，已取消。";
const CAPTURE_BUSY_DOWNLOAD: &str = "截图处理中，请稍候。";

/// Page flags shared with `build()` so an authorized navigation-turned-download leaves the
/// already-loaded document usable and does not surface a false load failure.
pub(super) struct PageDownloadFlags {
    pub(super) loading: Rc<Cell<bool>>,
    pub(super) loaded: Rc<Cell<bool>>,
    pub(super) accepted: Rc<Cell<bool>>,
    pub(super) notice: Rc<RefCell<String>>,
}

/// Register handler B on the already-hardened WebView2. Called once per owned tab right after WRY
/// creates the child webview.
pub(super) fn install_handler(
    view: &ICoreWebView2,
    tab_id: u8,
    gate: Rc<RefCell<DownloadGate>>,
    book: Rc<RefCell<DownloadBook>>,
    flags: PageDownloadFlags,
    sink_dir: Rc<tempfile::TempDir>,
    token: &mut i64,
) -> Result<(), String> {
    let webview4: ICoreWebView2_4 = view.cast().map_err(fail)?;
    let handler = DownloadStartingEventHandler::create(Box::new(move |_, args| {
        if let Some(args) = args {
            on_download_starting(&args, tab_id, &gate, &book, &flags, &sink_dir);
        }
        Ok(())
    }));
    unsafe { webview4.add_DownloadStarting(&handler, token) }.map_err(fail)?;
    Ok(())
}

pub(super) fn status(slot: &Slot) -> DownloadStatus {
    let now = Instant::now();
    let arm = slot
        .tab
        .as_ref()
        .map_or_else(DownloadArmView::default, |t| {
            t.gate.borrow().arm_view(now)
        });
    slot.downloads.borrow().status(arm)
}

pub(super) fn reconcile(slot: &mut Slot) {
    let now = Instant::now();
    let (active_id, auth_epoch, visible) =
        (slot.active_id, slot.download_epoch, slot.bounds.is_some());
    if let Some(tab) = slot.tab.as_ref() {
        let cleared = reconcile_gate(
            &mut tab.gate.borrow_mut(),
            active_id,
            auth_epoch,
            visible,
            now,
        );
        if let Some(armed) = cleared {
            cleanup_sink(&tab.dir, armed.id);
        }
        let expired = tab.gate.borrow_mut().maybe_expire(now);
        if let Some(armed) = expired {
            cleanup_sink(&tab.dir, armed.id);
        }
    }
}

pub(super) fn clear_tab_arm(tab: &Tab) {
    let cleared = tab.gate.borrow_mut().clear_unclaimed();
    if let Some(armed) = cleared {
        cleanup_sink(&tab.dir, armed.id);
    }
}

pub(super) fn clear_all_arms(slot: &mut Slot) {
    for tab in slot.parked.values() {
        clear_tab_arm(tab);
    }
    if let Some(tab) = slot.tab.as_ref() {
        clear_tab_arm(tab);
    }
}

pub(super) fn arm_download(slot: &mut Slot, raw_url: &str) -> Result<(), String> {
    if slot.capture.is_active() {
        return Err(CAPTURE_BUSY_DOWNLOAD.into());
    }
    let now = Instant::now();
    let tab = page_tab(slot, "允许下载文件")?;
    let origin = tab.origin.borrow().clone();
    let target = download_target(raw_url, &origin).map_err(|e| e.to_owned())?;
    if tab.gate.borrow().current(now).is_some() {
        return Err(ARM_BUSY.to_owned());
    }
    let ticket_id = slot.downloads.borrow_mut().next_id();
    let sink_path = owned_sink_path(tab.dir.path(), ticket_id);
    if sink_path.exists() {
        return Err("无法创建隔离下载临时文件。".into());
    }
    let ticket = ArmedDownload {
        id: ticket_id,
        tab_id: slot.active_id,
        auth_epoch: slot.download_epoch,
        origin,
        url: target.url,
        file_name: target.file_name,
        ext: target.ext,
        sink_path,
        deadline: now + DOWNLOAD_TTL,
        claimed: false,
        preapproved: false,
    };
    tab.gate
        .borrow_mut()
        .arm(ticket, now)
        .map_err(|e| e.to_owned())?;
    Ok(())
}

/// Explicit user confirmation of the guest load: navigates the active WebView to the armed
/// canonical URL only after the native ticket was validated and never on typing/arming alone.
pub(super) fn load_armed_download(slot: &mut Slot) -> Result<(), String> {
    if slot.capture.is_active() {
        return Err(CAPTURE_BUSY_DOWNLOAD.into());
    }
    let now = Instant::now();
    let tab = page_tab(slot, "载入下载地址")?;
    let url = {
        let gate = tab.gate.borrow();
        let Some(armed) = gate.current(now) else {
            return Err("下载允许已失效，请重新允许。".into());
        };
        if armed.claimed || armed.preapproved {
            return Err("下载已经开始，无需重复载入。".into());
        }
        if armed.tab_id != slot.active_id || armed.auth_epoch != slot.download_epoch {
            return Err("页面已变化，请重新允许下载。".into());
        }
        armed.url.clone()
    };
    tab.notice.borrow_mut().clear();
    tab.loaded.set(false);
    stop_find_quiet(tab);
    tab.web.load_url(&url).map_err(fail)?;
    Ok(())
}

pub(super) fn cancel_arm(slot: &mut Slot) -> Result<(), String> {
    let tab = slot.tab.as_ref().ok_or("当前没有已打开网页。")?;
    let now = Instant::now();
    let mut gate = tab.gate.borrow_mut();
    if let Some(armed) = gate.current(now) {
        if armed.claimed || armed.preapproved {
            return Err("下载已经开始，无法撤回本次允许。".into());
        }
    }
    let cleared = gate.clear_unclaimed();
    drop(gate);
    match cleared {
        Some(armed) => {
            cleanup_sink(&tab.dir, armed.id);
            Ok(())
        }
        None => Err("当前没有待确认的下载允许。".into()),
    }
}

/// Native Save As for one validated in-memory buffer. No SLOT or DownloadBook borrow is held
/// while the modal dialog runs (the dialog pumps native messages, so a private-session reset can
/// legitimately be dispatched re-entrantly). After the dialog, every cancel, failure, success and
/// the atomic publish itself are gated by `verify_save_ticket`: the originating book must still be
/// the session's current `Rc` (pointer identity) and the exact per-save token must still be active.
/// A stale dialog continuation therefore can neither publish old bytes nor mutate a new session's
/// receipt that happens to reuse the same numeric id.
pub(super) fn save_download(seq: u64, id: u64) -> Result<Snapshot, String> {
    let (origin, ticket): (Rc<RefCell<DownloadBook>>, SaveTicket) =
        SLOT.with(|cell| -> Result<_, String> {
            let mut slot = cell
                .try_borrow_mut()
                .map_err(|_| "浏览器正在打开。".to_owned())?;
            if seq <= slot.seq {
                return Err("已忽略过期的浏览请求。".into());
            }
            slot.seq = seq;
            reconcile(&mut slot);
            let origin = slot.downloads.clone();
            let ticket = {
                let mut guard = origin.borrow_mut();
                guard.begin_save(id).map_err(|e| e.to_owned())?
            };
            Ok((origin, ticket))
        })?;

    // No borrow is live here. `rfd` is modal and pumps the thread's message loop.
    let chosen = choose_download_save_path(&ticket.file_name, ticket.ext);

    // Re-read only the current book's `Rc` handle; the borrow ends before `continue_save` runs.
    let current = SLOT.with(|cell| cell.try_borrow().ok().map(|slot| slot.downloads.clone()));
    if let Some(current) = current {
        let _ = continue_save(&current, &origin, ticket, chosen);
    }
    snapshot_now()
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum SaveContinuation {
    Cancelled,
    Published(String),
    Failed(&'static str),
    /// The originating book is no longer the current session book or its token is stale: nothing
    /// was published and neither book was mutated by this continuation.
    Discarded,
}

/// True only when `origin` is pointer-identical to the session's current book and `origin` still
/// holds `(id, token)` as its single in-flight save. `Rc::ptr_eq` is the identity check; a numeric
/// receipt id alone is never sufficient because a fresh private session restarts ids at 1.
fn verify_save_ticket(
    current: &Rc<RefCell<DownloadBook>>,
    origin: &Rc<RefCell<DownloadBook>>,
    id: u64,
    token: u64,
) -> bool {
    Rc::ptr_eq(current, origin) && origin.borrow().is_saving(id, token)
}

/// Post-dialog continuation, split out so the reset/equal-id/stale-token/collision cases are
/// exercised directly against independent books. `current` is the session book observed after the
/// modal returned; `origin` is the book that opened the dialog.
fn continue_save(
    current: &Rc<RefCell<DownloadBook>>,
    origin: &Rc<RefCell<DownloadBook>>,
    mut ticket: SaveTicket,
    chosen: Option<PathBuf>,
) -> SaveContinuation {
    let Some(path) = chosen else {
        if !verify_save_ticket(current, origin, ticket.id, ticket.token) {
            return SaveContinuation::Discarded;
        }
        let data = std::mem::take(&mut ticket.data);
        let aborted = origin.borrow_mut().abort_save(
            ticket.id,
            ticket.token,
            data,
            SAVE_CANCELLED,
        );
        return if aborted {
            SaveContinuation::Cancelled
        } else {
            SaveContinuation::Discarded
        };
    };
    if !verify_save_ticket(current, origin, ticket.id, ticket.token) {
        return SaveContinuation::Discarded;
    }
    match publish_download_save(&path, &ticket.data, ticket.ext) {
        Ok(saved_name) => {
            if !verify_save_ticket(current, origin, ticket.id, ticket.token) {
                return SaveContinuation::Discarded;
            }
            let finished = origin
                .borrow_mut()
                .finish_save(ticket.id, ticket.token, saved_name.clone());
            if finished {
                SaveContinuation::Published(saved_name)
            } else {
                SaveContinuation::Discarded
            }
        }
        Err(message) => {
            if verify_save_ticket(current, origin, ticket.id, ticket.token) {
                let data = std::mem::take(&mut ticket.data);
                let _ = origin
                    .borrow_mut()
                    .abort_save(ticket.id, ticket.token, data, message);
                SaveContinuation::Failed(message)
            } else {
                SaveContinuation::Discarded
            }
        }
    }
}

fn snapshot_now() -> Result<Snapshot, String> {
    SLOT.with(|cell| {
        let slot = cell
            .try_borrow()
            .map_err(|_| "浏览器正在打开。".to_owned())?;
        let capture = slot.capture.status();
        let download = status(&slot);
        match slot.tab.as_ref() {
            Some(tab) => snap(tab, capture, download, slot.chrome.status()),
            None => Ok(Snapshot {
                capture,
                download,
                ..Snapshot::default()
            }),
        }
    })
}

fn choose_download_save_path(file_name: &str, ext: &'static str) -> Option<PathBuf> {
    let filter = match ext {
        "txt" => "TXT 文本",
        "csv" => "CSV 表格",
        _ => "JSON 文件",
    };
    rfd::FileDialog::new()
        .set_title("保存下载文件")
        .add_filter(filter, &[ext])
        .set_file_name(file_name)
        .save_file()
}

fn publish_download_save(
    path: &Path,
    bytes: &[u8],
    ext: &'static str,
) -> Result<String, &'static str> {
    let file_name = validate_download_save_path(path, ext)?;
    let parent = path.parent().ok_or(SAVE_FAILED)?;
    let mut temp = tempfile::Builder::new()
        .prefix(".opensilk-download-")
        .suffix(".tmp")
        .tempfile_in(parent)
        .map_err(|_| SAVE_FAILED)?;
    let written = (|| -> io::Result<()> {
        temp.as_file_mut().write_all(bytes)?;
        temp.as_file_mut().flush()?;
        temp.as_file().sync_all()?;
        if temp.as_file().metadata()?.len() != bytes.len() as u64 {
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "short download write",
            ));
        }
        Ok(())
    })();
    if written.is_err() {
        // Dropping the owned NamedTempFile cleans only this newly created temporary file.
        return Err(SAVE_FAILED);
    }
    match temp.persist_noclobber(path) {
        Ok(file) => {
            drop(file);
            Ok(file_name)
        }
        Err(error) => {
            let exists = error.error.kind() == io::ErrorKind::AlreadyExists
                || matches!(error.error.raw_os_error(), Some(80) | Some(183));
            // Dropping PersistError owns the temp file; never delete or overwrite the chosen target.
            drop(error);
            Err(if exists { SAVE_EXISTS } else { SAVE_FAILED })
        }
    }
}

/// Sole construction of an owned temporary sink path: directly inside the tab's owned TempDir,
/// named from the numeric ticket id only (never from server-provided names or URLs).
fn owned_sink_path(dir: &Path, ticket_id: u64) -> PathBuf {
    dir.join(format!("opensilk-download-{ticket_id}.part"))
}

/// Remove only the exact sink we generated for `ticket_id` directly inside the tab's owned
/// TempDir. The TempDir handle itself is passed in (never a stored arbitrary path), and the path is
/// reconstructed from that handle + numeric ticket id, so cleanup cannot delete a previously saved
/// user file merely because of a filename prefix.
pub(super) fn cleanup_sink(dir: &tempfile::TempDir, ticket_id: u64) {
    let root = dir.path();
    if !root.is_absolute() || ticket_id == 0 || !root.is_dir() {
        return;
    }
    let path = owned_sink_path(root, ticket_id);
    if path.parent() == Some(root) {
        let _ = std::fs::remove_file(path);
    }
}

/// A navigation the user explicitly armed returned a normal document response (for example inline
/// HTML or a non-attachment JSON/plain page) instead of starting a download. Never mark this as a
/// saved file: record one user-bound failure receipt explaining that nothing was saved.
pub(super) fn report_non_attachment_load(
    book: &Rc<RefCell<DownloadBook>>,
    armed: &ArmedDownload,
) {
    book.borrow_mut().record_rejected(
        armed.id,
        armed.tab_id,
        armed.file_name.clone(),
        armed.ext,
        NOT_ATTACHMENT,
    );
}

fn read_op_string(
    read: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>,
) -> Option<String> {
    let mut ptr = PWSTR::null();
    read(&mut ptr).ok()?;
    if ptr.is_null() {
        return Some(String::new());
    }
    Some(take_pwstr(ptr))
}

fn reject_claim(
    args: &ICoreWebView2DownloadStartingEventArgs,
    operation: &ICoreWebView2DownloadOperation,
    gate: &Rc<RefCell<DownloadGate>>,
    book: &Rc<RefCell<DownloadBook>>,
    claimed: &ClaimedDownload,
    sink_dir: &tempfile::TempDir,
    message: &str,
) {
    gate.borrow_mut().abort_claim(claimed.id);
    // Ignore HRESULTs here: the request is already being refused and no bytes are published.
    let _ = unsafe { args.SetCancel(true) };
    let _ = unsafe { operation.Cancel() };
    cleanup_sink(sink_dir, claimed.id);
    book.borrow_mut().record_rejected(
        claimed.id,
        claimed.tab_id,
        claimed.file_name.clone(),
        claimed.ext,
        message,
    );
}

fn on_download_starting(
    args: &ICoreWebView2DownloadStartingEventArgs,
    tab_id: u8,
    gate: &Rc<RefCell<DownloadGate>>,
    book: &Rc<RefCell<DownloadBook>>,
    flags: &PageDownloadFlags,
    sink_dir: &Rc<tempfile::TempDir>,
) {
    let Ok(operation) = (unsafe { args.DownloadOperation() }) else {
        // Unbound/unreadable request: cancel silently, never touch receipts or history.
        let _ = unsafe { args.SetCancel(true) };
        return;
    };
    let Some(uri) = read_op_string(|ptr| unsafe { operation.Uri(ptr) }) else {
        let _ = unsafe { args.SetCancel(true) };
        let _ = unsafe { operation.Cancel() };
        return;
    };
    let now = Instant::now();
    let claimed = match gate.borrow_mut().claim_for_native(&uri, tab_id, now) {
        Claim::Refused { .. } => {
            // Default-deny for unarmed, background, duplicate, expired or mismatched requests:
            // cancel at the runtime and write nothing into the session book/UI history.
            let _ = unsafe { args.SetCancel(true) };
            let _ = unsafe { operation.Cancel() };
            return;
        }
        Claim::Accepted(claimed) => claimed,
    };
    let mime = read_op_string(|ptr| unsafe { operation.MimeType(ptr) }).unwrap_or_default();
    let disposition =
        read_op_string(|ptr| unsafe { operation.ContentDisposition(ptr) }).unwrap_or_default();
    let mut total = 0i64;
    let total_known = unsafe { operation.TotalBytesToReceive(&mut total) }.is_ok();
    let target = DownloadTarget {
        url: claimed.url.clone(),
        origin: claimed.origin.clone(),
        file_name: claimed.file_name.clone(),
        ext: claimed.ext,
    };
    let plan = if total_known {
        validate_download_meta(&target, &mime, &disposition, total)
    } else {
        Err(META_SIZE_UNKNOWN)
    };
    let plan = match plan {
        Ok(plan) => plan,
        Err(message) => {
            reject_claim(args, &operation, gate, book, &claimed, sink_dir, message);
            return;
        }
    };
    // Re-assert our own sink path and suppress the default download UI/folder regardless of which
    // handler ran first.
    let sink_wide: Vec<u16> = claimed
        .sink_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let path_set =
        unsafe { args.SetResultFilePath(PCWSTR::from_raw(sink_wide.as_ptr())) }.is_ok();
    let handled_set = unsafe { args.SetHandled(true) }.is_ok();
    if !path_set || !handled_set {
        reject_claim(args, &operation, gate, book, &claimed, sink_dir, BIND_FAILED);
        return;
    }
    // A navigation that turns into this download leaves the previous document displayed. Keep the
    // tab usable and absorb the matching NavigationCompleted failure if it arrives after us.
    if flags.loading.replace(false) {
        flags.accepted.set(true);
    }
    flags.loaded.set(true);
    {
        let mut notice = flags.notice.borrow_mut();
        if notice.as_str() == PAGE_LOAD_FAILED {
            notice.clear();
        }
    }
    let receipt_id = book.borrow_mut().start_receipt(
        claimed.id,
        claimed.tab_id,
        plan.file_name.clone(),
        plan.ext,
    );
    let attached = attach_monitors(
        &operation,
        book.clone(),
        receipt_id,
        claimed.id,
        claimed.ext,
        sink_dir.clone(),
        plan.expected_total,
    );
    if !attached {
        let _ = unsafe { args.SetCancel(true) };
        let _ = unsafe { operation.Cancel() };
        gate.borrow_mut().abort_claim(claimed.id);
        cleanup_sink(sink_dir, claimed.id);
        book.borrow_mut()
            .finish_failed(receipt_id, claimed.id, 0, WATCH_FAILED);
    }
}

fn attach_monitors(
    operation: &ICoreWebView2DownloadOperation,
    book: Rc<RefCell<DownloadBook>>,
    receipt_id: u64,
    ticket_id: u64,
    ext: &'static str,
    sink_dir: Rc<tempfile::TempDir>,
    expected_total: u64,
) -> bool {
    let mut byte_token = 0i64;
    let bytes_handler = BytesReceivedChangedEventHandler::create(Box::new({
        let book = book.clone();
        move |operation, _| {
            if let Some(operation) = operation {
                let mut received = 0i64;
                if unsafe { operation.BytesReceived(&mut received) }.is_ok() && received >= 0 {
                    let received = received as u64;
                    if received > MAX_DOWNLOAD_BYTES {
                        // Record the terminal state before cancelling so the follow-up USER_CANCELED
                        // notification cannot replace the real oversize failure.
                        let _ = book
                            .borrow_mut()
                            .finish_failed(receipt_id, ticket_id, received, CAP_EXCEEDED);
                        let _ = unsafe { operation.Cancel() };
                    } else {
                        let _ = book
                            .borrow_mut()
                            .update_progress(receipt_id, ticket_id, received);
                    }
                }
            }
            Ok(())
        }
    }));
    if unsafe { operation.add_BytesReceivedChanged(&bytes_handler, &mut byte_token) }.is_err() {
        return false;
    }
    let mut state_token = 0i64;
    let state_handler = StateChangedEventHandler::create(Box::new({
        let book = book.clone();
        let sink_dir = sink_dir.clone();
        move |operation, _| {
            if let Some(operation) = operation {
                let mut state = COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS;
                if unsafe { operation.State(&mut state) }.is_ok()
                    && state != COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS
                {
                    on_terminal_state(
                        &operation,
                        state,
                        &book,
                        receipt_id,
                        ticket_id,
                        ext,
                        &sink_dir,
                        expected_total,
                    );
                }
            }
            Ok(())
        }
    }));
    if unsafe { operation.add_StateChanged(&state_handler, &mut state_token) }.is_err() {
        return false;
    }
    true
}

fn on_terminal_state(
    operation: &ICoreWebView2DownloadOperation,
    state: COREWEBVIEW2_DOWNLOAD_STATE,
    book: &Rc<RefCell<DownloadBook>>,
    receipt_id: u64,
    ticket_id: u64,
    ext: &'static str,
    sink_dir: &tempfile::TempDir,
    expected_total: u64,
) {
    let sink_path = owned_sink_path(sink_dir.path(), ticket_id);
    let mut received = 0i64;
    let _ = unsafe { operation.BytesReceived(&mut received) };
    let received = received.max(0) as u64;
    if state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED {
        if !book.borrow().is_downloading(receipt_id, ticket_id) {
            cleanup_sink(sink_dir, ticket_id);
            return;
        }
        if received == 0 || received != expected_total {
            let _ = book
                .borrow_mut()
                .finish_failed(receipt_id, ticket_id, received, SIZE_MISMATCH);
            cleanup_sink(sink_dir, ticket_id);
            return;
        }
        let outcome = match read_bounded_private_file(&sink_path) {
            Ok(bytes) if bytes.len() as u64 == received => validate_download_bytes(ext, &bytes)
                .map(|()| bytes),
            Ok(_) => Err(SIZE_MISMATCH),
            Err(message) => Err(message),
        };
        match outcome {
            Ok(bytes) => {
                let _ = book
                    .borrow_mut()
                    .finish_ready(receipt_id, ticket_id, bytes);
            }
            Err(message) => {
                let _ = book
                    .borrow_mut()
                    .finish_failed(receipt_id, ticket_id, received, message);
            }
        }
        cleanup_sink(sink_dir, ticket_id);
    } else if state == COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED {
        let mut reason = COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NONE;
        let _ = unsafe { operation.InterruptReason(&mut reason) };
        let message = interrupt_message(reason);
        let mut book = book.borrow_mut();
        if reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_CANCELED
            || reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_SHUTDOWN
        {
            let _ = book.finish_cancelled(receipt_id, ticket_id, received, message);
        } else {
            let _ = book.finish_failed(receipt_id, ticket_id, received, message);
        }
        drop(book);
        cleanup_sink(sink_dir, ticket_id);
    }
}

fn interrupt_message(reason: COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON) -> &'static str {
    if reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_CANCELED {
        "下载已取消，未保留文件。"
    } else if reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_SHUTDOWN {
        "会话已关闭，下载已取消，未保留文件。"
    } else if reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_FILE_TOO_LARGE {
        CAP_EXCEEDED
    } else if reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_SERVER_CONTENT_LENGTH_MISMATCH {
        SIZE_MISMATCH
    } else if reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_FILE_BLOCKED_BY_POLICY
        || reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_FILE_SECURITY_CHECK_FAILED
        || reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_SERVER_BAD_CONTENT
        || reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_SERVER_CROSS_ORIGIN_REDIRECT
        || reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_SERVER_FORBIDDEN
    {
        "下载被安全策略阻止，未保留文件。"
    } else if reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NETWORK_FAILED
        || reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NETWORK_DISCONNECTED
        || reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NETWORK_TIMEOUT
        || reason == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NETWORK_SERVER_DOWN
    {
        "网络中断，下载未完成，未保留文件。"
    } else {
        "下载未完成，未保留文件。"
    }
}

/// Read the owned sink with a hard cap and without following symlinks/reparse points.
fn read_bounded_private_file(path: &Path) -> Result<Vec<u8>, &'static str> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| SINK_MISSING)?;
    if !meta.is_file() {
        return Err(SINK_MISSING);
    }
    let len = meta.len();
    if len == 0 {
        return Err(BYTES_EMPTY);
    }
    if len > MAX_DOWNLOAD_BYTES {
        return Err(BYTES_LARGE);
    }
    let file = std::fs::File::open(path).map_err(|_| SINK_MISSING)?;
    let mut bytes = Vec::with_capacity(len as usize);
    file.take(MAX_DOWNLOAD_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| SINK_MISSING)?;
    if bytes.len() as u64 != len || bytes.len() as u64 > MAX_DOWNLOAD_BYTES {
        return Err(SINK_MISSING);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::super::super::download_policy::{
        DownloadBook, ReceiptStateKind, SAVE_BUSY, SAVE_CANCELLED, SAVE_EXISTS, SAVE_FAILED,
    };
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn save_to_path(path: &Path, bytes: &[u8], ext: &'static str) -> Result<String, &'static str> {
        publish_download_save(path, bytes, ext)
    }

    fn entry_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn save_writes_exact_bytes_once_and_never_replaces_existing_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("报告.csv");
        let data = "名称,数量\n苹果,2\n".as_bytes();
        assert_eq!(save_to_path(&path, data, "csv").unwrap(), "报告.csv");
        assert_eq!(fs::read(&path).unwrap(), data);
        assert_eq!(entry_names(dir.path()), vec!["报告.csv"]);

        let keep = dir.path().join("已有.json");
        fs::write(&keep, b"user data").unwrap();
        assert_eq!(
            save_to_path(&keep, b"{\"ok\":true}", "json"),
            Err(SAVE_EXISTS)
        );
        assert_eq!(fs::read(&keep).unwrap(), b"user data");
        assert_eq!(entry_names(dir.path()), vec!["已有.json", "报告.csv"]);
    }

    #[test]
    fn publish_noclobber_preserves_target_created_after_temp_write() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("raced.csv");
        let parent = target.parent().unwrap();
        let mut temp = tempfile::Builder::new()
            .prefix(".opensilk-download-")
            .suffix(".tmp")
            .tempfile_in(parent)
            .unwrap();
        temp.write_all(b"new download").unwrap();
        temp.as_file_mut().flush().unwrap();
        temp.as_file().sync_all().unwrap();
        // Another writer wins the race after our temp file was written.
        fs::write(&target, b"user replacement").unwrap();
        assert!(temp.persist_noclobber(&target).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"user replacement");
        assert_eq!(entry_names(dir.path()), vec!["raced.csv"]);
    }

    #[test]
    fn failed_save_rejects_wrong_suffix_and_leaves_user_files_untouched() {
        let dir = tempdir().unwrap();
        let keep = dir.path().join("keep.txt");
        fs::write(&keep, b"user data").unwrap();
        let wrong = dir.path().join("download.html");
        assert_eq!(
            save_to_path(&wrong, b"<html>", "txt"),
            Err(super::super::super::download_policy::SAVE_EXTENSION)
        );
        assert!(!wrong.exists());
        assert_eq!(fs::read(&keep).unwrap(), b"user data");
        assert_eq!(entry_names(dir.path()), vec!["keep.txt"]);
    }

    #[test]
    fn failed_write_removes_only_its_own_partial_temp_file() {
        let dir = tempdir().unwrap();
        let keep = dir.path().join("keep.csv");
        fs::write(&keep, b"user data").unwrap();
        let mut temp = tempfile::Builder::new()
            .prefix(".opensilk-download-")
            .suffix(".tmp")
            .tempfile_in(dir.path())
            .unwrap();
        temp.write_all(b"partial").unwrap();
        let partial = temp.path().to_path_buf();
        assert!(partial.exists());
        drop(temp);
        assert!(!partial.exists());
        assert_eq!(fs::read(&keep).unwrap(), b"user data");
        assert_eq!(entry_names(dir.path()), vec!["keep.csv"]);
    }

    #[test]
    fn bounded_sink_read_rejects_missing_empty_symlink_and_oversize() {
        let dir = tempdir().unwrap();
        assert_eq!(
            read_bounded_private_file(&dir.path().join("missing.csv")).unwrap_err(),
            SINK_MISSING
        );
        let empty = dir.path().join("empty.csv");
        fs::write(&empty, b"").unwrap();
        assert_eq!(read_bounded_private_file(&empty).unwrap_err(), BYTES_EMPTY);

        let big = dir.path().join("big.csv");
        fs::write(&big, vec![b'a'; MAX_DOWNLOAD_BYTES as usize + 1]).unwrap();
        assert_eq!(read_bounded_private_file(&big).unwrap_err(), BYTES_LARGE);

        let good = dir.path().join("good.csv");
        fs::write(&good, b"a,b\n1,2\n").unwrap();
        assert_eq!(read_bounded_private_file(&good).unwrap(), b"a,b\n1,2\n");

        #[cfg(windows)]
        {
            let link = dir.path().join("link.csv");
            let target = dir.path().join("target.csv");
            fs::write(&target, b"a,b\n").unwrap();
            if std::os::windows::fs::symlink_file(&target, &link).is_ok() {
                assert_eq!(read_bounded_private_file(&link).unwrap_err(), SINK_MISSING);
            }
        }
    }

    #[test]
    fn cleanup_uses_exact_owned_tempdir_and_ticket_id_never_filename_prefix() {
        let dir = tempdir().unwrap();
        let user_file = dir.path().join("report.csv");
        fs::write(&user_file, b"keep").unwrap();
        // A user file whose name merely matches the sink prefix is never touched: cleanup derives
        // the exact path from (owned TempDir, ticket id) instead of trusting a stored path/prefix.
        let user_prefixed = dir.path().join("opensilk-download-7.part");
        fs::write(&user_prefixed, b"user-owned").unwrap();
        cleanup_sink(&dir, 8);
        assert!(user_prefixed.exists());

        let sink8 = owned_sink_path(dir.path(), 8);
        fs::write(&sink8, b"partial").unwrap();
        cleanup_sink(&dir, 8);
        assert!(!sink8.exists());

        // A nested directory's file is outside the generated child slot of the owned TempDir.
        let nested = dir.path().join("nested");
        fs::create_dir(&nested).unwrap();
        let nested_sink = owned_sink_path(&nested, 9);
        fs::write(&nested_sink, b"nested").unwrap();
        cleanup_sink(&dir, 9);
        assert!(nested_sink.exists());

        // Ticket 0 is never a valid sink id; the TempDir handle stays the ownership root.
        cleanup_sink(&dir, 0);
        assert!(user_file.exists());
        assert!(user_prefixed.exists());
    }

    fn book_with_ready(file: &str, bytes: &[u8]) -> (Rc<RefCell<DownloadBook>>, u64) {
        let book = Rc::new(RefCell::new(DownloadBook::new()));
        let id = {
            let mut guard = book.borrow_mut();
            let id = guard.start_receipt(1, 1, file.into(), "csv");
            assert_eq!(id, 1);
            assert!(guard.finish_ready(id, 1, bytes.to_vec()));
            id
        };
        (book, id)
    }

    #[test]
    fn save_book_dialog_cancel_and_race_keep_receipt_honest() {
        let mut book = DownloadBook::new();
        let ticket = book.next_id();
        let id = book.start_receipt(ticket, 1, "a.csv".into(), "csv");
        assert!(book.finish_ready(id, ticket, b"a,b\n".to_vec()));
        let mut save = book.begin_save(id).unwrap();
        let token = save.token;
        let data = std::mem::take(&mut save.data);
        assert!(book.abort_save(id, token, data, SAVE_CANCELLED));
        assert_eq!(
            book.status(DownloadArmView::default()).receipts[0].state,
            ReceiptStateKind::Ready
        );
        let save = book.begin_save(id).unwrap();
        assert_eq!(book.begin_save(id), Err(SAVE_BUSY));
        assert!(book.abort_save(id, save.token, save.data, SAVE_EXISTS));
        let save = book.begin_save(id).unwrap();
        assert!(book.abort_save(id, save.token, save.data, SAVE_FAILED));
        assert_eq!(book.status(DownloadArmView::default()).count, 1);
    }

    #[test]
    fn reset_during_open_save_dialog_discards_old_ticket_and_never_publishes_old_bytes() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("report.csv");
        let (old_book, old_id) = book_with_ready("report.csv", b"old session bytes");
        assert_eq!(old_id, 1);
        let old_ticket = old_book.borrow_mut().begin_save(old_id).unwrap();
        let old_token = old_ticket.token;

        // Private session reset while the Save dialog is open: fresh book whose numeric ids
        // restart at 1, so the new session's receipt has the same numeric id.
        let (new_book, new_id) = book_with_ready("report.csv", b"new session bytes");
        assert_eq!(new_id, old_id);
        assert!(!Rc::ptr_eq(&old_book, &new_book));

        assert_eq!(
            continue_save(&new_book, &old_book, old_ticket, Some(target.clone())),
            SaveContinuation::Discarded
        );
        assert!(!target.exists(), "old continuation must not publish old bytes");
        let row = new_book
            .borrow()
            .status(DownloadArmView::default())
            .receipts
            .into_iter()
            .find(|r| r.id == new_id)
            .unwrap();
        assert_eq!(row.state, ReceiptStateKind::Ready);
        assert_eq!(row.message, "");
        assert_eq!(row.bytes, b"new session bytes".len() as u64);

        // The stale token cannot observe or mutate the new book even though numeric ids match.
        assert!(!verify_save_ticket(&new_book, &old_book, old_id, old_token));
        assert!(!new_book.borrow().is_saving(new_id, old_token));
        assert!(!new_book
            .borrow_mut()
            .abort_save(new_id, old_token, b"old".to_vec(), SAVE_CANCELLED));
        assert!(!new_book
            .borrow_mut()
            .finish_save(new_id, old_token, "old.csv".into()));

        // The new session saves its own bytes with its own token.
        let new_ticket = new_book.borrow_mut().begin_save(new_id).unwrap();
        assert_ne!(new_ticket.token, old_token);
        assert_eq!(
            continue_save(&new_book, &new_book, new_ticket, Some(target.clone())),
            SaveContinuation::Published("report.csv".into())
        );
        assert_eq!(fs::read(&target).unwrap(), b"new session bytes");
        let row = new_book
            .borrow()
            .status(DownloadArmView::default())
            .receipts
            .into_iter()
            .find(|r| r.id == new_id)
            .unwrap();
        assert_eq!(row.state, ReceiptStateKind::Saved);
    }

    #[test]
    fn dialog_cancel_after_reset_cannot_abort_new_sessions_equal_id_save() {
        let (old_book, old_id) = book_with_ready("same.csv", b"old bytes");
        let old_ticket = old_book.borrow_mut().begin_save(old_id).unwrap();

        let (new_book, new_id) = book_with_ready("same.csv", b"new bytes");
        assert_eq!(new_id, old_id);
        let new_ticket = new_book.borrow_mut().begin_save(new_id).unwrap();
        assert_eq!(
            continue_save(&new_book, &old_book, old_ticket, None),
            SaveContinuation::Discarded
        );
        assert!(
            new_book.borrow().is_saving(new_id, new_ticket.token),
            "old dialog cancel must not abort the new session's save"
        );
        assert_eq!(
            new_book.borrow().status(DownloadArmView::default()).receipts[0].message,
            ""
        );

        assert!(new_book
            .borrow_mut()
            .abort_save(new_id, new_ticket.token, new_ticket.data.clone(), SAVE_CANCELLED));
        assert_eq!(
            new_book.borrow().status(DownloadArmView::default()).receipts[0].message,
            SAVE_CANCELLED
        );
    }

    #[test]
    fn stale_callback_and_collision_refusal_leave_existing_target_untouched() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("report.csv");
        fs::write(&target, b"existing user file").unwrap();
        let (book, id) = book_with_ready("report.csv", b"new download");

        let first = book.borrow_mut().begin_save(id).unwrap();
        let first_token = first.token;
        assert_eq!(
            continue_save(&book, &book, first, Some(target.clone())),
            SaveContinuation::Failed(SAVE_EXISTS)
        );
        assert_eq!(fs::read(&target).unwrap(), b"existing user file");
        let row = book.borrow().status(DownloadArmView::default()).receipts[0].clone();
        assert_eq!(row.state, ReceiptStateKind::Ready);
        assert_eq!(row.message, SAVE_EXISTS);

        // Stale callback for the failed save token cannot mutate the Ready receipt afterwards.
        assert!(!book
            .borrow_mut()
            .finish_save(id, first_token, "late.csv".into()));
        assert!(!book
            .borrow_mut()
            .abort_save(id, first_token, b"late".to_vec(), "late"));
        let row = book.borrow().status(DownloadArmView::default()).receipts[0].clone();
        assert_eq!(row.state, ReceiptStateKind::Ready);
        assert_eq!(row.message, SAVE_EXISTS);

        let fresh = dir.path().join("fresh.csv");
        let second = book.borrow_mut().begin_save(id).unwrap();
        let second_token = second.token;
        assert_ne!(second_token, first_token);
        assert_eq!(
            continue_save(&book, &book, second, Some(fresh.clone())),
            SaveContinuation::Published("fresh.csv".into())
        );
        assert_eq!(fs::read(&fresh).unwrap(), b"new download");
        assert!(!book
            .borrow_mut()
            .abort_save(id, second_token, b"late".to_vec(), "late"));
        assert!(!book
            .borrow_mut()
            .finish_save(id, first_token, "wrong.csv".into()));
        let row = book.borrow().status(DownloadArmView::default()).receipts[0].clone();
        assert_eq!(row.state, ReceiptStateKind::Saved);
        assert_eq!(row.file_name, "fresh.csv");
    }

    #[test]
    fn save_ticket_verification_binds_rc_identity_and_exact_token() {
        let (a, id_a) = book_with_ready("a.csv", b"a");
        let ticket_a = a.borrow_mut().begin_save(id_a).unwrap();
        let (b, id_b) = book_with_ready("a.csv", b"a");
        assert_eq!(id_a, id_b);
        let ticket_b = b.borrow_mut().begin_save(id_b).unwrap();
        assert!(verify_save_ticket(&a, &a, id_a, ticket_a.token));
        assert!(
            !verify_save_ticket(&b, &a, id_a, ticket_a.token),
            "equal numeric id on another Rc must fail"
        );
        assert!(
            !verify_save_ticket(&a, &a, id_a, ticket_b.token),
            "wrong token on the same Rc must fail"
        );
        assert!(!verify_save_ticket(&a, &b, id_b, ticket_b.token));
        assert!(!verify_save_ticket(&b, &b, id_b, ticket_a.token));
    }

    #[test]
    fn non_attachment_normal_load_records_bound_failure_without_ready_or_saved_state() {
        let mut book = DownloadBook::new();
        let ticket = book.next_id();
        let armed = ArmedDownload {
            id: ticket,
            tab_id: 1,
            auth_epoch: 1,
            origin: "http://127.0.0.1:8080".into(),
            url: "http://127.0.0.1:8080/bound.csv".into(),
            file_name: "bound.csv".into(),
            ext: "csv",
            sink_path: PathBuf::from(r"C:\Temp\owned\opensilk-download-1.part"),
            deadline: Instant::now() + DOWNLOAD_TTL,
            claimed: false,
            preapproved: false,
        };
        let cell = Rc::new(RefCell::new(book));
        report_non_attachment_load(&cell, &armed);
        let guard = cell.borrow();
        let row = &guard.status(DownloadArmView::default()).receipts[0];
        assert_eq!(row.state, ReceiptStateKind::Failed);
        assert_eq!(row.file_name, "bound.csv");
        assert_eq!(row.bytes, 0);
        assert_eq!(row.message, NOT_ATTACHMENT);
    }

    #[test]
    fn native_download_handler_uses_only_official_wv2_and_wry_apis() {
        let native_src = include_str!("native.rs");
        let download_src = include_str!("download.rs");
        let sidebar_src = include_str!("../browser_sidebar.rs");
        let policy_src = include_str!("download_policy.rs");

        // WRY handler redirects the one armed URL to the owned sink; WRY no longer deny-all-wired
        // as a constant closure and never allows without consulting the gate.
        assert!(native_src.contains(".with_download_started_handler("));
        assert!(native_src.contains("allow_for_wry(&url, Instant::now())"));
        assert!(!native_src.contains("with_download_started_handler(|_, _: &mut PathBuf| false)"));
        assert!(native_src.contains("download::install_handler("));
        assert!(native_src.contains("download::reconcile(&mut slot)"));
        assert!(native_src.contains("download::save_download(seq, *id)"));
        assert!(native_src.contains("download::load_armed_download(&mut slot)"));
        assert!(native_src.contains("download::cancel_arm(&mut slot)"));
        assert!(native_src.contains("download::clear_tab_arm("));
        assert!(native_src.contains("Op::ResetSession {}"));

        // Official ICoreWebView2_4 download event + DownloadOperation metadata and monitoring.
        for needle in [
            "ICoreWebView2_4",
            "add_DownloadStarting",
            "DownloadStartingEventHandler::create",
            "BytesReceivedChangedEventHandler::create",
            "StateChangedEventHandler::create",
            "DownloadOperation()",
            "ContentDisposition(",
            "MimeType(",
            "TotalBytesToReceive(",
            "BytesReceived(",
            "State(",
            "InterruptReason(",
            "SetResultFilePath(",
            "SetHandled(true)",
            "SetCancel(true)",
            "add_BytesReceivedChanged",
            "add_StateChanged",
            "persist_noclobber",
            ".save_file()",
        ] {
            assert!(download_src.contains(needle), "missing {needle}");
        }
        assert!(download_src.contains("validate_download_meta("));
        assert!(download_src.contains("validate_download_bytes("));
        assert!(download_src.contains("validate_download_save_path("));
        assert!(download_src.contains("MAX_DOWNLOAD_BYTES"));
        // Save dialog continuation is bound to originating Rc + unique token, and the modal opens
        // with no SLOT/DownloadBook borrow live.
        assert!(download_src.contains("Rc::ptr_eq(current, origin)"));
        assert!(download_src.contains("verify_save_ticket("));
        assert!(download_src.contains("continue_save("));
        assert!(download_src.contains("let chosen = choose_download_save_path"));
        // Unbound refusals are silent (no URL-derived basename function or receipt insertion).
        assert!(download_src.contains("report_non_attachment_load("));
        // Temp cleanup derives the exact sink path from the owned TempDir + ticket id.

        // No JS / DevTools / OS shell / extra HTTP client / generic fetch service in the endpoint.
        // Inspect production code only so the forbidden-token lists below cannot match themselves.
        let download_code = download_src
            .split("#[cfg(test)]")
            .next()
            .unwrap_or(download_src);
        let native_code = native_src.split("#[cfg(test)]").next().unwrap_or(native_src);
        let policy_code = policy_src.split("#[cfg(test)]").next().unwrap_or(policy_src);

        // Download authorization generation is decoupled from capture's geometry view_epoch:
        // valid-bounds Show is GeometrySync and keeps an armed ticket, while hide, document
        // change and tab switch advance it fail-closed. Capture geometry protection is unchanged.
        assert!(native_code.contains("download_epoch"));
        assert!(policy_code.contains("next_auth_epoch"));
        for boundary in [
            "AuthBoundary::GeometrySync",
            "AuthBoundary::Hide",
            "AuthBoundary::DocumentChange",
            "AuthBoundary::TabSwitch",
        ] {
            assert!(native_code.contains(boundary), "missing native {boundary}");
            assert!(policy_code.contains(boundary), "missing policy {boundary}");
        }
        let show_start = native_code.find("Op::Show {").expect("Op::Show");
        let show_code = &native_code[show_start..];
        let show_end = show_code.find("Op::State => {}").expect("Op::State");
        let show_code = &show_code[..show_end];
        let bounds_pos = show_code.find("let r = match bounds").expect("bounds check");
        let pre_bounds = &show_code[..bounds_pos];
        assert!(pre_bounds.contains("slot.capture.abort_active(CAPTURE_STALE)"));
        assert!(pre_bounds.contains("slot.view_epoch = slot.view_epoch.wrapping_add(1)"));
        assert!(pre_bounds.contains("AuthBoundary::GeometrySync"));
        assert!(!pre_bounds.contains("clear_all_arms"));
        // Invalid bounds (genuine hide) still clear arms and advance the auth generation.
        let post_bounds = &show_code[bounds_pos..];
        assert!(post_bounds.contains("clear_all_arms"));
        assert!(post_bounds.contains("AuthBoundary::Hide"));
        for forbidden in [
            "display_basename_for_uri",
            ".refuse(",
            "cleanup_sink_path",
        ] {
            assert!(!download_code.contains(forbidden), "forbidden {forbidden}");
            assert!(!policy_code.contains(forbidden), "forbidden {forbidden}");
        }
        for forbidden in [
            "ExecuteScript",
            "AddScriptToExecuteOnDocumentCreated",
            "OpenExternal",
            "ShellExecute",
            "Command::new",
            "std::process",
            "reqwest",
            "ureq",
            "WebView2Fetch",
            "DevToolsProtocol",
        ] {
            assert!(!download_code.contains(forbidden), "forbidden {forbidden}");
        }
        for forbidden in ["ExecuteScript", "AddScriptToExecuteOnDocumentCreated", "ShellExecute"] {
            assert!(!native_code.contains(forbidden), "forbidden {forbidden}");
            assert!(!policy_code.contains(forbidden), "forbidden {forbidden}");
        }

        // New ops/enum/state are present in the trusted wire contract.
        for needle in [
            "ArmDownload {",
            "LoadArmedDownload {}",
            "CancelDownloadArm {}",
            "SaveDownload {",
            "ClearDownloads {}",
            "ResetSession {}",
            "download: download_policy::DownloadStatus",
            "mod download_policy;",
        ] {
            assert!(sidebar_src.contains(needle), "missing {needle}");
        }
    }
}