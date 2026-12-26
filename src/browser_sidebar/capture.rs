use super::{SLOT, Slot, page_tab, snap};
use super::super::{
    CAPTURE_BUSY, CAPTURE_USER_CANCELLED, CapturePageState, CaptureTicket, Snapshot,
    page_same_origin,
};
use std::{
    ffi::c_void,
    fs::File,
    io::{self, Write},
    path::{Component, Path, Prefix},
    sync::{Arc, Mutex},
    thread,
};
use tempfile::NamedTempFile;
use webview2_com::{
    CapturePreviewCompletedHandler,
    Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
};
use windows::Win32::{
    System::Com::{ISequentialStream, IStream, STREAM_SEEK_END, STREAM_SEEK_SET},
    UI::Shell::SHCreateMemStream,
};
use wry::WebViewExtWindows;

const CAPTURE_ACTION: &str = "截取当前网页截图";
const CAPTURE_START_FAILED: &str = "无法启动网页截图，请稍后重试。";
const CAPTURE_FAILED: &str = "截取网页截图失败，未保存。";
const CAPTURE_STREAM_FAILED: &str = "无法读取网页截图数据，未保存。";
const CAPTURE_INVALID: &str = "截取到的网页截图无效，未保存。";
const CAPTURE_TOO_LARGE: &str = "网页截图超出大小限制，未保存。";
const CAPTURE_SAVE_EXISTS: &str = "该位置已有同名文件，未覆盖。";
const CAPTURE_SAVE_FAILED: &str = "截图保存失败，未保留不完整文件。";
const CAPTURE_STATE_UNCONFIRMED: &str = "截图保存状态未能确认，请检查目标位置后重试。";
const SAVE_PATH_LOCAL: &str = "请选择本机磁盘上的保存位置。";
const SAVE_PATH_INVALID: &str = "保存路径无效。";
const SAVE_PATH_LONG: &str = "保存路径过长。";
const SAVE_NAME_EMPTY: &str = "请填写有效的文件名。";
const SAVE_NAME_INVALID: &str = "文件名包含无效字符。";
const SAVE_NAME_TRAILING: &str = "文件名末尾不能是空格或句点。";
const SAVE_NAME_LONG: &str = "文件名过长。";
const SAVE_NAME_RESERVED: &str = "文件或目录使用了 Windows 保留设备名。";
const SAVE_EXTENSION: &str = "请使用 .png 后缀。";

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
const MIN_CAPTURE_BYTES: usize = 33;
const MAX_CAPTURE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_CAPTURE_DIMENSION: u32 = 16_384;
const MAX_CAPTURE_PIXELS: u64 = 64_000_000;
const MAX_PATH_CHARS: usize = 1024;
const MAX_FILE_NAME_UTF16: usize = 255;

pub(super) fn page_state(slot: &Slot) -> CapturePageState {
    let tab = slot.tab.as_ref();
    CapturePageState {
        tab_id: slot.active_id,
        doc_epoch: tab.map_or(0, |t| t.doc_epoch.get()),
        view_epoch: slot.view_epoch,
        visible: slot.bounds.is_some() && tab.is_some(),
        loading: tab.is_some_and(|t| t.loading.get()),
        loaded: tab.is_some_and(|t| t.loaded.get()),
        same_origin: tab.is_some_and(|t| {
            page_same_origin(&t.origin.borrow(), t.web.url().ok().as_deref())
        }),
    }
}

pub(super) fn reconcile(slot: &mut Slot) {
    if !slot.capture.is_active() {
        return;
    }
    let state = page_state(slot);
    slot.capture.reconcile(state);
}

pub(super) fn capture_page(
    win: &tauri::WebviewWindow,
    seq: u64,
) -> Result<Snapshot, String> {
    let stream = memory_stream()?;
    let (view, ticket) = SLOT.with(|cell| -> Result<_, String> {
        let mut slot = cell.try_borrow_mut().map_err(|_| "浏览器正在打开。")?;
        if seq <= slot.seq {
            return Err("已忽略过期的浏览请求。".into());
        }
        slot.seq = seq;
        reconcile(&mut slot);
        if slot.capture.is_active() {
            return Err(CAPTURE_BUSY.to_owned());
        }
        let (view, state) = {
            let tab = page_tab(&slot, CAPTURE_ACTION)?;
            (tab.web.webview().clone(), page_state(&slot))
        };
        let ticket = slot.capture.begin(state).map_err(|e| e.to_owned())?;
        Ok((view, ticket))
    })?;

    let callback_win = win.clone();
    let callback_ticket = ticket;
    let mut held_stream = Some(stream.clone());
    let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
        let outcome = match held_stream.take() {
            Some(stream) if result.is_ok() => read_png_stream(&stream),
            _ => Err(CAPTURE_FAILED.to_owned()),
        };
        schedule_completion(&callback_win, callback_ticket, outcome);
        Ok(())
    }));
    let started = unsafe {
        view.CapturePreview(
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
            &stream,
            &handler,
        )
    };
    drop(handler);
    drop(stream);
    if started.is_err() {
        SLOT.with(|cell| {
            if let Ok(mut slot) = cell.try_borrow_mut() {
                slot.capture
                    .finish_failed(ticket, CAPTURE_START_FAILED.to_owned());
            }
        });
        return Err(CAPTURE_START_FAILED.to_owned());
    }
    SLOT.with(|cell| {
        let slot = cell.try_borrow().map_err(|_| "浏览器正在打开。")?;
        let capture = slot.capture.status();
        let download = super::download::status(&slot);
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

fn memory_stream() -> Result<IStream, String> {
    unsafe { SHCreateMemStream(None) }.ok_or_else(|| CAPTURE_START_FAILED.to_owned())
}

// The COM callback only drains its own memory stream. Owned bytes and plain metadata cross the
// thread boundary; the stream never leaves this callback.
fn schedule_completion(
    win: &tauri::WebviewWindow,
    ticket: CaptureTicket,
    outcome: Result<Vec<u8>, String>,
) {
    let pending = Arc::new(Mutex::new(Some(outcome)));
    let worker_pending = pending.clone();
    let worker_win = win.clone();
    let spawned = thread::Builder::new()
        .name("opensilk-capture-save".into())
        .spawn(move || {
            let outcome = worker_pending.lock().ok().and_then(|mut slot| slot.take());
            if let Some(outcome) = outcome {
                let _ = worker_win.run_on_main_thread(move || {
                    finish_capture(ticket, outcome);
                });
            }
        });
    if spawned.is_err() {
        // Never run the blocking save dialog from inside the WebView2 completion callback.
        finish_failed(ticket, CAPTURE_FAILED.to_owned());
    }
}

// Runs as a fresh main-thread event after the WebView2 callback has returned. The slot is borrowed
// only around pure state checks/transitions, never while the native save dialog is open.
fn finish_capture(ticket: CaptureTicket, outcome: Result<Vec<u8>, String>) {
    let bytes = match outcome {
        Err(message) => {
            finish_failed(ticket, message);
            return;
        }
        Ok(bytes) => bytes,
    };
    let ready = SLOT.with(|cell| {
        let Ok(mut slot) = cell.try_borrow_mut() else {
            return false;
        };
        let state = page_state(&slot);
        if !slot.capture.reconcile_ticket(ticket, state) {
            return false;
        }
        slot.capture.enter_saving(ticket)
    });
    if !ready {
        return;
    }
    let Some(path) = choose_png_save_path() else {
        SLOT.with(|cell| {
            if let Ok(mut slot) = cell.try_borrow_mut() {
                slot.capture
                    .finish_cancelled(ticket, CAPTURE_USER_CANCELLED);
            }
        });
        return;
    };
    // The native dialog pumps messages, so the active page can change while it is open.
    let still_current = SLOT.with(|cell| {
        let Ok(mut slot) = cell.try_borrow_mut() else {
            return false;
        };
        let state = page_state(&slot);
        slot.capture.reconcile_ticket(ticket, state)
    });
    if !still_current {
        return;
    }
    let file_name = match validate_save_path(&path) {
        Ok(file_name) => file_name,
        Err(message) => {
            finish_failed(ticket, message.to_owned());
            return;
        }
    };
    let temp = match write_capture_temp(&path, &bytes) {
        Ok(temp) => temp,
        Err(error) => {
            finish_failed(ticket, save_error_message(error).to_owned());
            return;
        }
    };
    // Bind the ticket recheck, atomic noclobber publish and status commit in one short borrow.
    // The modal dialog is long closed; no dialog or WebView operation runs under this borrow.
    // On every early return the owned NamedTempFile drops and cleans only its own temp file.
    let state_unconfirmed = SLOT.with(move |cell| {
        let Ok(mut slot) = cell.try_borrow_mut() else {
            return true;
        };
        let state = page_state(&slot);
        if !slot.capture.reconcile_ticket(ticket, state) {
            return false;
        }
        match publish_temp_capture(temp, &path, file_name) {
            Ok(file_name) => !slot.capture.finish_saved(ticket, file_name),
            Err(error) => {
                let _ = slot
                    .capture
                    .finish_failed(ticket, save_error_message(error).to_owned());
                false
            }
        }
    });
    if state_unconfirmed {
        // A published target is never removed by path here: the user may already have replaced it.
        // Record an honest failure only if this exact ticket is still the active one.
        finish_failed(ticket, CAPTURE_STATE_UNCONFIRMED.to_owned());
    }
}

fn finish_failed(ticket: CaptureTicket, message: String) {
    SLOT.with(|cell| {
        if let Ok(mut slot) = cell.try_borrow_mut() {
            slot.capture.finish_failed(ticket, message);
        }
    });
}

fn choose_png_save_path() -> Option<std::path::PathBuf> {
    rfd::FileDialog::new()
        .set_title("保存网页截图")
        .add_filter("PNG 图片", &["png"])
        .set_file_name("网页截图.png")
        .save_file()
}

fn read_png_stream(stream: &IStream) -> Result<Vec<u8>, String> {
    let reader = ISequentialStream::from(stream.clone());
    let mut end = 0u64;
    unsafe { stream.Seek(0, STREAM_SEEK_END, Some(&mut end)) }
        .map_err(|_| CAPTURE_STREAM_FAILED.to_owned())?;
    let len = capture_size(end).map_err(|e| e.to_owned())?;
    unsafe { stream.Seek(0, STREAM_SEEK_SET, None) }
        .map_err(|_| CAPTURE_STREAM_FAILED.to_owned())?;
    let mut bytes = vec![0u8; len];
    let mut offset = 0usize;
    while offset < len {
        let want = (len - offset).min(1024 * 1024) as u32;
        let mut read = 0u32;
        unsafe {
            reader.Read(
                bytes[offset..].as_mut_ptr().cast::<c_void>(),
                want,
                Some(&mut read),
            )
        }
        .ok()
        .map_err(|_| CAPTURE_STREAM_FAILED.to_owned())?;
        if read == 0 || read > want {
            return Err(CAPTURE_STREAM_FAILED.to_owned());
        }
        offset += read as usize;
    }
    let mut extra = 0u8;
    let mut extra_read = 0u32;
    unsafe {
        reader.Read(
            (&mut extra as *mut u8).cast::<c_void>(),
            1,
            Some(&mut extra_read),
        )
    }
    .ok()
    .map_err(|_| CAPTURE_STREAM_FAILED.to_owned())?;
    if extra_read != 0 {
        return Err(CAPTURE_STREAM_FAILED.to_owned());
    }
    validate_png(&bytes).map_err(|e| e.to_owned())?;
    Ok(bytes)
}

fn capture_size(size: u64) -> Result<usize, &'static str> {
    if size < MIN_CAPTURE_BYTES as u64 {
        return Err(CAPTURE_INVALID);
    }
    if size > MAX_CAPTURE_BYTES {
        return Err(CAPTURE_TOO_LARGE);
    }
    usize::try_from(size).map_err(|_| CAPTURE_TOO_LARGE)
}

fn validate_png(bytes: &[u8]) -> Result<(), &'static str> {
    if bytes.len() < MIN_CAPTURE_BYTES || !bytes.starts_with(&PNG_SIGNATURE) {
        return Err(CAPTURE_INVALID);
    }
    if u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) != 13
        || &bytes[12..16] != b"IHDR"
    {
        return Err(CAPTURE_INVALID);
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    if width == 0
        || height == 0
        || width > MAX_CAPTURE_DIMENSION
        || height > MAX_CAPTURE_DIMENSION
        || u64::from(width) * u64::from(height) > MAX_CAPTURE_PIXELS
    {
        return Err(CAPTURE_INVALID);
    }
    let (depth, color, compression, filter, interlace) =
        (bytes[24], bytes[25], bytes[26], bytes[27], bytes[28]);
    let depth_ok = match color {
        0 => matches!(depth, 1 | 2 | 4 | 8 | 16),
        2 | 4 | 6 => matches!(depth, 8 | 16),
        3 => matches!(depth, 1 | 2 | 4 | 8),
        _ => false,
    };
    if !depth_ok || compression != 0 || filter != 0 || interlace > 1 {
        return Err(CAPTURE_INVALID);
    }
    let expected = u32::from_be_bytes([bytes[29], bytes[30], bytes[31], bytes[32]]);
    if expected != crc32(&bytes[12..29]) {
        return Err(CAPTURE_INVALID);
    }
    Ok(())
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

fn validate_save_path(path: &Path) -> Result<String, &'static str> {
    let raw = path.as_os_str().to_str().ok_or(SAVE_PATH_INVALID)?;
    if raw.is_empty() {
        return Err(SAVE_PATH_INVALID);
    }
    if raw.chars().count() > MAX_PATH_CHARS {
        return Err(SAVE_PATH_LONG);
    }
    if matches!(raw.chars().last(), Some('\\' | '/')) {
        return Err(SAVE_PATH_INVALID);
    }
    if !path.is_absolute() {
        return Err(SAVE_PATH_LOCAL);
    }
    let mut components = path.components();
    match components.next() {
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_)) => {}
        _ => return Err(SAVE_PATH_LOCAL),
    }
    if !matches!(components.next(), Some(Component::RootDir)) {
        return Err(SAVE_PATH_INVALID);
    }
    let mut file_name = None;
    for component in components {
        let Component::Normal(part) = component else {
            return Err(SAVE_PATH_INVALID);
        };
        let part = part.to_str().ok_or(SAVE_NAME_INVALID)?;
        validate_component(part)?;
        file_name = Some(part);
    }
    let file_name = file_name.ok_or(SAVE_NAME_EMPTY)?;
    let (stem, extension) = file_name.rsplit_once('.').ok_or(SAVE_EXTENSION)?;
    if !extension.eq_ignore_ascii_case("png") {
        return Err(SAVE_EXTENSION);
    }
    if stem.trim_matches([' ', '.']).is_empty() {
        return Err(SAVE_NAME_EMPTY);
    }
    Ok(file_name.to_owned())
}

fn validate_component(part: &str) -> Result<(), &'static str> {
    if part.is_empty() || part.trim_matches([' ', '.']).is_empty() {
        return Err(SAVE_NAME_EMPTY);
    }
    if part.ends_with([' ', '.']) {
        return Err(SAVE_NAME_TRAILING);
    }
    if part.encode_utf16().count() > MAX_FILE_NAME_UTF16 {
        return Err(SAVE_NAME_LONG);
    }
    if part.chars().any(|c| {
        c.is_control()
            || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
    }) {
        return Err(SAVE_NAME_INVALID);
    }
    if is_reserved_device(part) {
        return Err(SAVE_NAME_RESERVED);
    }
    Ok(())
}

fn is_reserved_device(part: &str) -> bool {
    let trimmed = part.trim_end_matches([' ', '.']);
    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or(trimmed)
        .trim_end_matches([' ', '.']);
    let upper = stem.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    ["COM", "LPT"].iter().any(|prefix| {
        upper.strip_prefix(prefix).is_some_and(|rest| {
            matches!(
                rest,
                "0" | "1"
                    | "2"
                    | "3"
                    | "4"
                    | "5"
                    | "6"
                    | "7"
                    | "8"
                    | "9"
                    | "¹"
                    | "²"
                    | "³"
            )
        })
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SaveFileError {
    AlreadyExists,
    WriteFailed,
}

fn save_error_message(error: SaveFileError) -> &'static str {
    match error {
        SaveFileError::AlreadyExists => CAPTURE_SAVE_EXISTS,
        SaveFileError::WriteFailed => CAPTURE_SAVE_FAILED,
    }
}

fn save_png_to_new_file(path: &Path, bytes: &[u8]) -> Result<String, &'static str> {
    let file_name = validate_save_path(path)?;
    let temp = write_capture_temp(path, bytes).map_err(save_error_message)?;
    publish_temp_capture(temp, path, file_name).map_err(save_error_message)
}

fn create_capture_temp(path: &Path) -> Result<NamedTempFile, SaveFileError> {
    let parent = path.parent().ok_or(SaveFileError::WriteFailed)?;
    tempfile::Builder::new()
        .prefix(".opensilk-capture-")
        .suffix(".tmp")
        .tempfile_in(parent)
        .map_err(|_| SaveFileError::WriteFailed)
}

fn write_verified_temp(
    mut temp: NamedTempFile,
    expected_len: u64,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> Result<NamedTempFile, SaveFileError> {
    let result = (|| -> io::Result<()> {
        write(temp.as_file_mut())?;
        temp.as_file_mut().flush()?;
        temp.as_file().sync_all()?;
        if temp.as_file().metadata()?.len() != expected_len {
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "short capture write",
            ));
        }
        Ok(())
    })();
    if result.is_err() {
        // Dropping the owned temp removes only this newly created temporary file.
        return Err(SaveFileError::WriteFailed);
    }
    Ok(temp)
}

fn write_capture_temp(path: &Path, bytes: &[u8]) -> Result<NamedTempFile, SaveFileError> {
    let temp = create_capture_temp(path)?;
    write_verified_temp(temp, bytes.len() as u64, |file| file.write_all(bytes))
}

fn is_existing_target_error(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::AlreadyExists
        || matches!(error.raw_os_error(), Some(80) | Some(183))
}

fn publish_temp_capture(
    temp: NamedTempFile,
    path: &Path,
    file_name: String,
) -> Result<String, SaveFileError> {
    match temp.persist_noclobber(path) {
        Ok(file) => {
            drop(file);
            Ok(file_name)
        }
        Err(error) => {
            let exists = is_existing_target_error(&error.error);
            // Dropping PersistError owns the temp file and removes only that temp path.
            // Never delete the chosen target path here.
            drop(error);
            Err(if exists {
                SaveFileError::AlreadyExists
            } else {
                SaveFileError::WriteFailed
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut data = Vec::new();
        data.extend_from_slice(&PNG_SIGNATURE);
        data.extend_from_slice(&13u32.to_be_bytes());
        data.extend_from_slice(b"IHDR");
        data.extend_from_slice(&width.to_be_bytes());
        data.extend_from_slice(&height.to_be_bytes());
        data.extend_from_slice(&[8, 6, 0, 0, 0]);
        let checksum = crc32(&data[12..29]);
        data.extend_from_slice(&checksum.to_be_bytes());
        data
    }

    #[test]
    fn png_signature_and_ihdr_are_verified() {
        let good = png(1280, 720);
        assert!(validate_png(&good).is_ok());
        assert!(validate_png(&png(8_000, 8_000)).is_ok());

        let mut bad_sig = good.clone();
        bad_sig[0] = 0;
        assert!(validate_png(&bad_sig).is_err());

        let mut bad_type = good.clone();
        bad_type[12..16].copy_from_slice(b"IDAT");
        assert!(validate_png(&bad_type).is_err());

        let mut bad_crc = good.clone();
        bad_crc[32] ^= 1;
        assert!(validate_png(&bad_crc).is_err());

        assert!(validate_png(&png(0, 100)).is_err());
        assert!(validate_png(&png(16_385, 1)).is_err());
        assert!(validate_png(&png(16_384, 16_384)).is_err());
        assert!(validate_png(&good[..32]).is_err());

        let mut bad_interlace = good.clone();
        bad_interlace[28] = 2;
        let checksum = crc32(&bad_interlace[12..29]).to_be_bytes();
        bad_interlace[29..33].copy_from_slice(&checksum);
        assert!(validate_png(&bad_interlace).is_err());
    }

    #[test]
    fn capture_byte_budget_is_bounded_at_both_ends() {
        assert_eq!(capture_size(32), Err(CAPTURE_INVALID));
        assert_eq!(capture_size(33), Ok(33));
        assert_eq!(capture_size(MAX_CAPTURE_BYTES), Ok(MAX_CAPTURE_BYTES as usize));
        assert_eq!(capture_size(MAX_CAPTURE_BYTES + 1), Err(CAPTURE_TOO_LARGE));
    }

    #[test]
    fn memory_stream_round_trips_exact_png_bytes() {
        let data = png(800, 600);
        let stream = unsafe { SHCreateMemStream(Some(data.as_slice())) }.unwrap();
        assert_eq!(read_png_stream(&stream).unwrap(), data);

        let mut bad = data;
        bad[7] = 0;
        let stream = unsafe { SHCreateMemStream(Some(bad.as_slice())) }.unwrap();
        assert!(read_png_stream(&stream).is_err());
    }

    #[test]
    fn save_path_accepts_chinese_directories_and_png_extension() {
        assert_eq!(
            validate_save_path(Path::new(r"C:\用户\中文目录\网页截图.PNG")).as_deref(),
            Ok("网页截图.PNG")
        );
        assert_eq!(
            validate_save_path(Path::new(r"D:\My Shots\page 2.png")).as_deref(),
            Ok("page 2.png")
        );
    }

    #[test]
    fn save_path_rejects_relative_wrong_suffix_and_traversal() {
        for path in [
            Path::new("截图.png"),
            Path::new(r"..\截图.png"),
            Path::new(r"C:\tmp\..\截图.png"),
            Path::new(r"C:\tmp\截图"),
            Path::new(r"C:\tmp\截图.jpg"),
            Path::new(r"C:\tmp\截图.png.txt"),
            Path::new(r"C:\tmp\.png"),
            Path::new(r"C:\tmp\截图.png "),
            Path::new(r"C:\tmp\截图.png."),
            Path::new(r"C:\tmp\截图.png\"),
        ] {
            assert!(validate_save_path(path).is_err(), "{path:?}");
        }
    }

    #[test]
    fn save_path_rejects_windows_devices_and_alternate_data_streams() {
        for path in [
            Path::new(r"C:\tmp\CON.png"),
            Path::new(r"C:\tmp\nul.PNG"),
            Path::new(r"C:\tmp\COM1.png"),
            Path::new(r"C:\tmp\LPT9.png"),
            Path::new(r"C:\tmp\COM¹.png"),
            Path::new(r"C:\tmp\NUL\shot.png"),
            Path::new(r"C:\tmp\网页.png:payload"),
            Path::new(r"C:\tmp\a:b.png"),
        ] {
            assert!(validate_save_path(path).is_err(), "{path:?}");
        }
    }

    #[test]
    fn save_path_rejects_network_verbatim_invalid_characters_and_long_names() {
        for path in [
            Path::new(r"\\server\share\shot.png"),
            Path::new(r"\\?\C:\tmp\shot.png"),
            Path::new(r"\\.\C:\tmp\shot.png"),
            Path::new(r"C:\tmp\a<b.png"),
            Path::new(r"C:\tmp\a?b.png"),
            Path::new(r"C:\tmp\a|b.png"),
        ] {
            assert!(validate_save_path(path).is_err(), "{path:?}");
        }
        let long = format!(r"C:\tmp\{}.png", "a".repeat(256));
        assert!(validate_save_path(Path::new(&long)).is_err());
        let deep = format!(r"C:\{}.png", "a\\".repeat(600));
        assert!(validate_save_path(Path::new(&deep)).is_err());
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
    fn save_creates_new_file_and_writes_exact_bytes() {
        let dir = tempdir().unwrap();
        let chinese = dir.path().join("中文目录");
        fs::create_dir(&chinese).unwrap();
        let path = chinese.join("网页截图.png");
        let data = png(1024, 768);
        assert_eq!(
            save_png_to_new_file(&path, &data).unwrap(),
            "网页截图.png"
        );
        assert_eq!(fs::read(&path).unwrap(), data);
        assert_eq!(fs::metadata(&path).unwrap().len(), data.len() as u64);
        assert_eq!(entry_names(&chinese), vec!["网页截图.png"]);
    }

    #[test]
    fn save_never_overwrites_existing_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("已有.png");
        fs::write(&path, b"keep this user file").unwrap();
        assert_eq!(
            save_png_to_new_file(&path, &png(10, 10)),
            Err(CAPTURE_SAVE_EXISTS)
        );
        assert_eq!(fs::read(&path).unwrap(), b"keep this user file");
        assert_eq!(entry_names(dir.path()), vec!["已有.png"]);
    }

    #[test]
    fn publish_noclobber_preserves_target_created_after_temp_write() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("竞争.png");
        let temp = write_capture_temp(&path, &png(20, 20)).unwrap();
        assert_eq!(temp.path().parent(), Some(dir.path()));
        fs::write(&path, b"user replacement").unwrap();
        assert_eq!(
            publish_temp_capture(temp, &path, "竞争.png".to_owned()),
            Err(SaveFileError::AlreadyExists)
        );
        assert_eq!(fs::read(&path).unwrap(), b"user replacement");
        assert_eq!(entry_names(dir.path()), vec!["竞争.png"]);
    }

    #[test]
    fn failed_write_removes_only_the_new_partial_file() {
        let dir = tempdir().unwrap();
        let keep = dir.path().join("keep.txt");
        fs::write(&keep, b"user data").unwrap();
        let path = dir.path().join("残片.png");

        let temp = create_capture_temp(&path).unwrap();
        assert_eq!(temp.path().parent(), Some(dir.path()));
        let result = write_verified_temp(temp, 100, |file| {
            file.write_all(&[1, 2, 3])?;
            Err(io::Error::new(io::ErrorKind::Other, "disk full"))
        });
        assert!(matches!(result, Err(SaveFileError::WriteFailed)));
        assert!(!path.exists());
        assert_eq!(fs::read(&keep).unwrap(), b"user data");
        assert_eq!(entry_names(dir.path()), vec!["keep.txt"]);

        let short = dir.path().join("短写.png");
        let temp = create_capture_temp(&short).unwrap();
        let result = write_verified_temp(temp, 100, |file| file.write_all(&[1, 2, 3]));
        assert!(matches!(result, Err(SaveFileError::WriteFailed)));
        assert!(!short.exists());
        assert_eq!(fs::read(&keep).unwrap(), b"user data");
        assert_eq!(entry_names(dir.path()), vec!["keep.txt"]);
    }
}
