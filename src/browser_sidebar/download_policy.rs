//! Pure S5 download policy: canonical same-origin URL check, Content-Disposition / MIME / byte
//! validation, one-shot URL-bound native tickets, bounded session receipts and Save-As path checks.
//! No WebView2, shell or network calls live here so every boundary is unit-testable.
use serde::Serialize;
use std::{
    collections::VecDeque,
    path::{Component, Path, PathBuf, Prefix},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
use super::target;

pub(super) const DOWNLOAD_TTL: Duration = Duration::from_secs(45);
pub(super) const MAX_DOWNLOAD_BYTES: u64 = 2 * 1024 * 1024;
pub(super) const MAX_RECEIPTS: usize = 12;
pub(super) const MAX_DOWNLOAD_URL_CHARS: usize = 2048;
pub(super) const MAX_SAVE_PATH_CHARS: usize = 1024;
pub(super) const MAX_BASENAME_UTF16: usize = 200;
pub(super) const MAX_FILE_NAME_UTF16: usize = 255;

pub(super) const URL_NO_ORIGIN: &str = "当前标签页没有已加载的同源网页，无法允许下载。";
pub(super) const URL_RULE: &str =
    "仅允许当前网站同源、不含查询参数或锚点的 .txt / .csv / .json 地址。";
pub(super) const URL_ORIGIN: &str = "下载地址必须与当前标签页同源。";
pub(super) const URL_NAME: &str =
    "下载地址中的文件名不安全或不是 .txt / .csv / .json，已拒绝。";
pub(super) const ARM_BUSY: &str = "当前标签已有待确认的下载允许，请先完成或取消。";
/// Internal refusal reasons returned by the gate. They are never persisted into session receipts:
/// unarmed or background website downloads are rejected silently so no website-chosen name or URL
/// can enter history.
pub(super) const REFUSE_UNAUTHORIZED: &str = "已拒绝未授权的下载请求。";
pub(super) const REFUSE_EXPIRED: &str = "下载允许已过期，已拒绝。";
pub(super) const REFUSE_MISMATCH: &str = "已拒绝与允许地址不符的下载请求。";
pub(super) const REFUSE_DUPLICATE: &str = "下载请求重复，已拒绝。";
pub(super) const META_DISPOSITION: &str = "服务器返回的 Content-Disposition 不安全，已拒绝。";
pub(super) const META_MIME: &str =
    "服务器返回的文件类型不在允许范围（仅 .txt / .csv / .json 文本），已拒绝。";
pub(super) const META_NAME: &str = "服务器提供的文件名不安全或类型不一致，已拒绝。";
pub(super) const META_SIZE_UNKNOWN: &str = "无法确认下载大小或内容为空，未开始下载。";
pub(super) const META_SIZE_LARGE: &str = "文件超过 2 MB 上限，未开始下载。";
pub(super) const BYTES_EMPTY: &str = "下载内容为空，未保留文件。";
pub(super) const BYTES_LARGE: &str = "文件超过 2 MB 上限，未保留文件。";
pub(super) const BYTES_BINARY: &str = "文件包含二进制或不可信控制字符，未保留文件。";
pub(super) const BYTES_MARKUP: &str = "文件内容像 HTML/脚本标记，未保留文件。";
pub(super) const BYTES_JSON: &str = "文件内容不是有效的 JSON，未保留文件。";
pub(super) const SIZE_MISMATCH: &str = "文件大小与服务器声明不一致，未保留文件。";
pub(super) const SINK_MISSING: &str = "无法读取隔离下载内容，未保留文件。";
pub(super) const BIND_FAILED: &str = "无法绑定隔离下载位置，已拒绝。";
pub(super) const WATCH_FAILED: &str = "无法监视下载状态，已取消。";
pub(super) const SAVE_BUSY: &str = "正在保存另一个下载文件，请稍候。";
pub(super) const SAVE_MISSING: &str = "下载记录已变化，无法保存。";
pub(super) const SAVE_NOT_READY: &str = "该下载尚未通过验证，无法另存为。";
pub(super) const SAVE_CANCELLED: &str = "已取消保存，未写入任何文件。";
pub(super) const SAVE_EXISTS: &str = "该位置已有同名文件，未覆盖。";
pub(super) const SAVE_FAILED: &str = "保存下载文件失败，未保留不完整文件。";
pub(super) const SAVE_PATH_LOCAL: &str = "请选择本机磁盘上的保存位置。";
pub(super) const SAVE_PATH_INVALID: &str = "保存路径无效。";
pub(super) const SAVE_PATH_LONG: &str = "保存路径过长。";
pub(super) const SAVE_NAME_EMPTY: &str = "请填写有效的文件名。";
pub(super) const SAVE_NAME_INVALID: &str = "文件名包含无效字符。";
pub(super) const SAVE_NAME_TRAILING: &str = "文件名末尾不能是空格或句点。";
pub(super) const SAVE_NAME_LONG: &str = "文件名过长。";
pub(super) const SAVE_NAME_RESERVED: &str = "文件或目录使用了 Windows 保留设备名。";
pub(super) const SAVE_EXTENSION: &str = "请保留与下载文件一致的后缀。";
pub(super) const NOT_ATTACHMENT: &str =
    "服务器返回的是普通网页而非附件下载（需要 Content-Disposition: attachment），未保存任何文件。";

fn is_bidi_control(c: char) -> bool {
    matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

fn is_unsafe_name_char(c: char) -> bool {
    c.is_control()
        || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        || is_bidi_control(c)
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

fn allowed_extension(extension: &str) -> Option<&'static str> {
    if extension.eq_ignore_ascii_case("txt") {
        Some("txt")
    } else if extension.eq_ignore_ascii_case("csv") {
        Some("csv")
    } else if extension.eq_ignore_ascii_case("json") {
        Some("json")
    } else {
        None
    }
}

/// Validate a basename that is about to become a suggested or saved file name. Never accepts
/// separators, ADS colons, CR/LF/control characters, reserved devices, dot files or foreign suffixes.
pub(super) fn safe_download_basename(name: &str) -> Result<(String, &'static str), &'static str> {
    if name.is_empty()
        || name.trim() != name
        || name.starts_with('.')
        || name.ends_with([' ', '.'])
        || name.encode_utf16().count() > MAX_BASENAME_UTF16
    {
        return Err(SAVE_NAME_INVALID);
    }
    if name.chars().any(is_unsafe_name_char) || name.contains('%') {
        return Err(SAVE_NAME_INVALID);
    }
    if is_reserved_device(name) {
        return Err(SAVE_NAME_RESERVED);
    }
    let (stem, extension) = name.rsplit_once('.').ok_or(SAVE_EXTENSION)?;
    if stem.trim_matches([' ', '.']).is_empty() {
        return Err(SAVE_NAME_EMPTY);
    }
    let ext = allowed_extension(extension).ok_or(SAVE_EXTENSION)?;
    Ok((name.to_owned(), ext))
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str, lossy: bool) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                if lossy {
                    out.push(b'%');
                    i += 1;
                    continue;
                }
                return None;
            }
            let (Some(hi), Some(lo)) = (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) else {
                if lossy {
                    out.push(b'%');
                    i += 1;
                    continue;
                }
                return None;
            };
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    if lossy {
        Some(String::from_utf8_lossy(&out).into_owned())
    } else {
        String::from_utf8(out).ok()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct DownloadTarget {
    pub(super) url: String,
    pub(super) origin: String,
    pub(super) file_name: String,
    pub(super) ext: &'static str,
}

/// Canonical same-origin download URL: no userinfo, query, fragment, dot segments or encoded
/// separators; last path segment must decode to a safe inert-format basename.
pub(super) fn download_target(raw: &str, origin: &str) -> Result<DownloadTarget, &'static str> {
    if origin.is_empty() {
        return Err(URL_NO_ORIGIN);
    }
    if raw.is_empty()
        || raw.trim() != raw
        || raw.chars().count() > MAX_DOWNLOAD_URL_CHARS
        || raw
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '\\' | '?' | '#' | '@'))
    {
        return Err(URL_RULE);
    }
    let parsed = target(raw).ok_or(URL_RULE)?;
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(URL_RULE);
    }
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err(URL_RULE);
    }
    if parsed.origin().ascii_serialization() != origin {
        return Err(URL_ORIGIN);
    }
    let after_scheme = raw.split_once("://").map_or("", |(_, rest)| rest);
    let raw_path = after_scheme
        .find('/')
        .map_or("", |at| &after_scheme[at..]);
    if raw_path.is_empty()
        || raw_path
            .split('/')
            .any(|seg| seg == "." || seg == "..")
        || raw_path.to_ascii_lowercase().contains("%2e")
        || raw_path.to_ascii_lowercase().contains("%2f")
        || raw_path.to_ascii_lowercase().contains("%5c")
    {
        return Err(URL_NAME);
    }
    let segment = parsed
        .path_segments()
        .and_then(|mut parts| parts.next_back())
        .ok_or(URL_NAME)?;
    if segment.is_empty() {
        return Err(URL_NAME);
    }
    let decoded = percent_decode(segment, false).ok_or(URL_NAME)?;
    let (file_name, ext) = safe_download_basename(&decoded).map_err(|_| URL_NAME)?;
    Ok(DownloadTarget {
        url: parsed.as_str().to_owned(),
        origin: origin.to_owned(),
        file_name,
        ext,
    })
}

fn split_header_parts(header: &str) -> Option<Vec<String>> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut escaped = false;
    for c in header.chars() {
        if escaped {
            current.push(c);
            escaped = false;
            continue;
        }
        match c {
            '\\' if quoted => escaped = true,
            '"' => {
                quoted = !quoted;
                current.push(c);
            }
            ';' if !quoted => parts.push(std::mem::take(&mut current)),
            _ => current.push(c),
        }
    }
    if quoted || escaped {
        return None;
    }
    parts.push(current);
    Some(parts)
}

fn decode_extended_filename(value: &str) -> Option<String> {
    let mut pieces = value.splitn(3, '\'');
    let charset = pieces.next()?;
    let language = pieces.next()?;
    let encoded = pieces.next()?;
    if !charset.eq_ignore_ascii_case("utf-8") || encoded.is_empty() {
        return None;
    }
    if !language
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-')
        || language.len() > 32
    {
        return None;
    }
    percent_decode(encoded, false)
}

/// Parse an optional Content-Disposition header. Any present header must be `attachment` with at
/// most one unambiguous, strictly decodable safe filename parameter.
pub(super) fn parse_content_disposition(header: &str) -> Result<Option<String>, &'static str> {
    if header.trim().is_empty() {
        return Ok(None);
    }
    if header.chars().any(|c| c.is_control()) {
        return Err(META_DISPOSITION);
    }
    let parts = split_header_parts(header).ok_or(META_DISPOSITION)?;
    let disposition = parts.first().map_or("", |p| p.trim());
    if !disposition.eq_ignore_ascii_case("attachment") {
        return Err(META_DISPOSITION);
    }
    let mut plain: Option<String> = None;
    let mut extended: Option<String> = None;
    for part in parts.iter().skip(1) {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let (key, value) = part.split_once('=').ok_or(META_DISPOSITION)?;
        let key = key.trim();
        let value = value.trim();
        if key.is_empty() || value.is_empty() {
            return Err(META_DISPOSITION);
        }
        let value = if value.starts_with('"') {
            if value.len() < 2 || !value.ends_with('"') {
                return Err(META_DISPOSITION);
            }
            value[1..value.len() - 1].to_owned()
        } else {
            value.to_owned()
        };
        if value.is_empty() {
            return Err(META_DISPOSITION);
        }
        if key.eq_ignore_ascii_case("filename") {
            if plain.is_some() {
                return Err(META_DISPOSITION);
            }
            plain = Some(value);
        } else if key.eq_ignore_ascii_case("filename*") {
            if extended.is_some() {
                return Err(META_DISPOSITION);
            }
            extended = Some(decode_extended_filename(&value).ok_or(META_DISPOSITION)?);
        }
    }
    if let (Some(plain), Some(extended)) = (&plain, &extended) {
        if plain != extended {
            return Err(META_DISPOSITION);
        }
    }
    let declared = extended.or(plain);
    if let Some(name) = &declared {
        safe_download_basename(name).map_err(|_| META_NAME)?;
    }
    Ok(declared)
}

pub(super) fn mime_allowed(ext: &str, mime_raw: &str) -> bool {
    if mime_raw.chars().any(|c| c.is_control()) {
        return false;
    }
    let base = mime_raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        (ext, base.as_str()),
        ("txt", "text/plain") | ("csv", "text/csv") | ("json", "application/json")
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct DownloadPlan {
    pub(super) file_name: String,
    pub(super) ext: &'static str,
    pub(super) expected_total: u64,
}

/// Validate DownloadOperation metadata before any byte is accepted. Unknown, zero or oversized
/// totals fail closed; MIME must match the URL suffix and any Content-Disposition filename must be
/// safe and share that suffix.
pub(super) fn validate_download_meta(
    target: &DownloadTarget,
    mime_raw: &str,
    disposition_raw: &str,
    total_bytes: i64,
) -> Result<DownloadPlan, &'static str> {
    if !mime_allowed(target.ext, mime_raw) {
        return Err(META_MIME);
    }
    let declared = parse_content_disposition(disposition_raw)?;
    let (file_name, ext) = match declared {
        Some(name) => {
            let (safe, ext) = safe_download_basename(&name).map_err(|_| META_NAME)?;
            if ext != target.ext {
                return Err(META_NAME);
            }
            (safe, ext)
        }
        None => (target.file_name.clone(), target.ext),
    };
    let expected_total = match total_bytes {
        n if n <= 0 => return Err(META_SIZE_UNKNOWN),
        n if (n as u64) > MAX_DOWNLOAD_BYTES => return Err(META_SIZE_LARGE),
        n => n as u64,
    };
    Ok(DownloadPlan {
        file_name,
        ext,
        expected_total,
    })
}

const REJECTED_MAGIC: &[&[u8]] = &[
    b"MZ",
    b"\x7fELF",
    b"\xfe\xed\xfa\xce",
    b"\xce\xfa\xed\xfe",
    b"\xfe\xed\xfa\xcf",
    b"\xcf\xfa\xed\xfe",
    b"\xca\xfe\xba\xbe",
    b"\xbe\xba\xfe\xca",
    b"PK\x03\x04",
    b"PK\x05\x06",
    b"PK\x07\x08",
    b"Rar!\x1a\x07",
    b"7z\xbc\xaf\x27\x1c",
    b"\x1f\x8b",
    b"BZh",
    b"\xfd7zXZ\x00",
    b"MSCF",
    b"%PDF-",
    b"\xd0\xcf\x11\xe0",
    b"#!",
    b"\x89PNG\r\n\x1a\n",
    b"GIF87a",
    b"GIF89a",
    b"\xff\xd8\xff",
];

const REJECTED_MARKUP: &[&str] = &[
    "<script",
    "</script",
    "<html",
    "<!doctype",
    "<iframe",
    "<svg",
    "<object",
    "<embed",
    "javascript:",
    "vbscript:",
    "data:text/html",
];

/// Byte-level inertness check for the three allowed text formats: bounded positive size, no NUL or
/// binary/archive/executable magic, valid UTF-8 text, no markup/script markers, and real JSON syntax
/// for `.json`.
pub(super) fn validate_download_bytes(ext: &str, bytes: &[u8]) -> Result<(), &'static str> {
    let len = bytes.len();
    if len == 0 {
        return Err(BYTES_EMPTY);
    }
    if len as u64 > MAX_DOWNLOAD_BYTES {
        return Err(BYTES_LARGE);
    }
    if bytes.contains(&0) || REJECTED_MAGIC.iter().any(|magic| bytes.starts_with(magic)) {
        return Err(BYTES_BINARY);
    }
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let text = std::str::from_utf8(body).map_err(|_| BYTES_BINARY)?;
    if text
        .chars()
        .any(|c| (c.is_control() && !matches!(c, '\t' | '\n' | '\r')) || is_bidi_control(c))
    {
        return Err(BYTES_BINARY);
    }
    if text.trim_start().starts_with('<') {
        return Err(BYTES_MARKUP);
    }
    let lower = text.to_ascii_lowercase();
    if REJECTED_MARKUP.iter().any(|marker| lower.contains(marker)) {
        return Err(BYTES_MARKUP);
    }
    if ext == "json" {
        serde_json::from_str::<serde_json::Value>(text).map_err(|_| BYTES_JSON)?;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ReceiptStateKind {
    Downloading,
    Ready,
    Saving,
    Saved,
    Failed,
    Cancelled,
}

/// Wire view of a receipt. Deliberately carries only a safe basename, actual state, bytes and a
/// generic message: never a URL, query, path, sink path or chosen save directory.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DownloadReceiptView {
    pub(super) id: u64,
    pub(super) file_name: String,
    pub(super) state: ReceiptStateKind,
    pub(super) bytes: u64,
    pub(super) message: String,
}

#[derive(Debug)]
struct DownloadReceipt {
    view: DownloadReceiptView,
    ticket_id: u64,
    tab_id: u8,
    ext: &'static str,
    data: Option<Vec<u8>>,
}

static NEXT_SAVE_TOKEN: AtomicU64 = AtomicU64::new(1);

fn next_save_token() -> u64 {
    loop {
        let token = NEXT_SAVE_TOKEN.fetch_add(1, Ordering::Relaxed);
        if token != 0 {
            return token;
        }
    }
}

/// One in-flight native Save As. The token is unique process-wide and paired with the originating
/// `Rc<RefCell<DownloadBook>>` identity so a numeric receipt id reused by a fresh private session
/// can never be observed, cancelled, finished or published by an older dialog continuation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SaveTicket {
    pub(super) id: u64,
    pub(super) token: u64,
    pub(super) file_name: String,
    pub(super) ext: &'static str,
    pub(super) data: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DownloadArmView {
    pub(super) active: bool,
    pub(super) file_name: String,
    pub(super) expires_in_ms: u64,
}

impl Default for DownloadArmView {
    fn default() -> Self {
        Self {
            active: false,
            file_name: String::new(),
            expires_in_ms: 0,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DownloadStatus {
    pub(super) arm: DownloadArmView,
    pub(super) receipts: Vec<DownloadReceiptView>,
    pub(super) count: usize,
    pub(super) max: usize,
}

impl Default for DownloadStatus {
    fn default() -> Self {
        Self {
            arm: DownloadArmView::default(),
            receipts: Vec::new(),
            count: 0,
            max: MAX_RECEIPTS,
        }
    }
}

/// Bounded, newest-first session receipts. Buffers for validated downloads stay private in memory
/// (`data`) and are only cloned out for a user-confirmed Save As; stale callbacks are rejected by
/// receipt id + ticket id + current state.
#[derive(Debug)]
pub(super) struct DownloadBook {
    next_id: u64,
    receipts: VecDeque<DownloadReceipt>,
    /// `(receipt id, unique save token)` of the single in-flight native Save As, if any.
    saving: Option<(u64, u64)>,
}

impl DownloadBook {
    pub(super) const fn new() -> Self {
        Self {
            next_id: 0,
            receipts: VecDeque::new(),
            saving: None,
        }
    }

    pub(super) fn next_id(&mut self) -> u64 {
        self.next_id = self.next_id.wrapping_add(1);
        if self.next_id == 0 {
            self.next_id = 1;
        }
        self.next_id
    }

    pub(super) fn status(&self, arm: DownloadArmView) -> DownloadStatus {
        let receipts: Vec<DownloadReceiptView> =
            self.receipts.iter().map(|r| r.view.clone()).collect();
        DownloadStatus {
            arm,
            count: receipts.len(),
            max: MAX_RECEIPTS,
            receipts,
        }
    }

    fn push(&mut self, receipt: DownloadReceipt) {
        if self.receipts.len() >= MAX_RECEIPTS {
            // Never evict the receipt whose validated buffer is currently being saved.
            let saving = self.saving.map(|(id, _)| id);
            let victim = self
                .receipts
                .iter()
                .rposition(|r| Some(r.view.id) != saving);
            match victim {
                Some(index) => {
                    self.receipts.remove(index);
                }
                None => return,
            }
        }
        self.receipts.push_front(receipt);
    }

    fn find(&self, id: u64) -> Option<&DownloadReceipt> {
        self.receipts.iter().find(|r| r.view.id == id)
    }

    fn find_mut(&mut self, id: u64) -> Option<&mut DownloadReceipt> {
        self.receipts.iter_mut().find(|r| r.view.id == id)
    }

    pub(super) fn start_receipt(
        &mut self,
        ticket_id: u64,
        tab_id: u8,
        file_name: String,
        ext: &'static str,
    ) -> u64 {
        let id = self.next_id();
        self.push(DownloadReceipt {
            view: DownloadReceiptView {
                id,
                file_name,
                state: ReceiptStateKind::Downloading,
                bytes: 0,
                message: String::new(),
            },
            ticket_id,
            tab_id,
            ext,
            data: None,
        });
        id
    }

    pub(super) fn is_downloading(&self, id: u64, ticket_id: u64) -> bool {
        self.find(id).is_some_and(|r| {
            r.ticket_id == ticket_id && r.view.state == ReceiptStateKind::Downloading
        })
    }

    pub(super) fn update_progress(&mut self, id: u64, ticket_id: u64, bytes: u64) -> bool {
        let Some(r) = self.find_mut(id) else {
            return false;
        };
        if r.ticket_id != ticket_id || r.view.state != ReceiptStateKind::Downloading {
            return false;
        }
        r.view.bytes = bytes;
        true
    }

    pub(super) fn finish_ready(&mut self, id: u64, ticket_id: u64, data: Vec<u8>) -> bool {
        let Some(r) = self.find_mut(id) else {
            return false;
        };
        if r.ticket_id != ticket_id || r.view.state != ReceiptStateKind::Downloading {
            return false;
        }
        r.view.bytes = data.len() as u64;
        r.view.state = ReceiptStateKind::Ready;
        r.view.message.clear();
        r.data = Some(data);
        true
    }

    fn finish_unsuccessful(
        &mut self,
        id: u64,
        ticket_id: u64,
        bytes: u64,
        message: &str,
        state: ReceiptStateKind,
    ) -> bool {
        let Some(r) = self.find_mut(id) else {
            return false;
        };
        if r.ticket_id != ticket_id || r.view.state != ReceiptStateKind::Downloading {
            return false;
        }
        r.view.bytes = bytes;
        r.view.state = state;
        r.view.message = message.to_owned();
        r.data = None;
        true
    }

    pub(super) fn finish_failed(
        &mut self,
        id: u64,
        ticket_id: u64,
        bytes: u64,
        message: &str,
    ) -> bool {
        self.finish_unsuccessful(id, ticket_id, bytes, message, ReceiptStateKind::Failed)
    }

    pub(super) fn finish_cancelled(
        &mut self,
        id: u64,
        ticket_id: u64,
        bytes: u64,
        message: &str,
    ) -> bool {
        self.finish_unsuccessful(id, ticket_id, bytes, message, ReceiptStateKind::Cancelled)
    }

    /// Record an authorized ticket whose metadata failed validation before transfer began.
    pub(super) fn record_rejected(
        &mut self,
        ticket_id: u64,
        tab_id: u8,
        file_name: String,
        ext: &'static str,
        message: &str,
    ) {
        let id = self.next_id();
        self.push(DownloadReceipt {
            view: DownloadReceiptView {
                id,
                file_name,
                state: ReceiptStateKind::Failed,
                bytes: 0,
                message: message.to_owned(),
            },
            ticket_id,
            tab_id,
            ext,
            data: None,
        });
    }

    pub(super) fn cancel_downloading_for_tab(&mut self, tab_id: u8, message: &str) {
        for r in self.receipts.iter_mut() {
            if r.tab_id == tab_id && r.view.state == ReceiptStateKind::Downloading {
                r.view.state = ReceiptStateKind::Cancelled;
                r.view.message = message.to_owned();
                r.data = None;
            }
        }
    }

    pub(super) fn begin_save(&mut self, id: u64) -> Result<SaveTicket, &'static str> {
        if self.saving.is_some() {
            return Err(SAVE_BUSY);
        }
        let r = self.find_mut(id).ok_or(SAVE_MISSING)?;
        if r.view.state != ReceiptStateKind::Ready {
            return Err(SAVE_NOT_READY);
        }
        let data = r.data.take().ok_or(SAVE_NOT_READY)?;
        let token = next_save_token();
        let ticket = SaveTicket {
            id,
            token,
            file_name: r.view.file_name.clone(),
            ext: r.ext,
            data,
        };
        r.view.state = ReceiptStateKind::Saving;
        r.view.message.clear();
        self.saving = Some((id, token));
        Ok(ticket)
    }

    pub(super) fn is_saving(&self, id: u64, token: u64) -> bool {
        self.saving == Some((id, token))
            && self
                .find(id)
                .is_some_and(|r| r.view.state == ReceiptStateKind::Saving)
    }

    /// Dialog cancelled, rejected path or failed write: return the validated buffer to the receipt
    /// so the user may retry without re-downloading, and never touch a published target. A stale
    /// token or a book that is no longer the session's current book is rejected before any mutation.
    pub(super) fn abort_save(
        &mut self,
        id: u64,
        token: u64,
        data: Vec<u8>,
        message: &str,
    ) -> bool {
        if self.saving != Some((id, token)) {
            return false;
        }
        if !self
            .find(id)
            .is_some_and(|r| r.view.state == ReceiptStateKind::Saving)
        {
            return false;
        }
        self.saving = None;
        let Some(r) = self.find_mut(id) else {
            return false;
        };
        r.view.state = ReceiptStateKind::Ready;
        r.view.message = message.to_owned();
        r.data = Some(data);
        true
    }

    pub(super) fn finish_save(&mut self, id: u64, token: u64, saved_name: String) -> bool {
        if self.saving != Some((id, token)) {
            return false;
        }
        if !self
            .find(id)
            .is_some_and(|r| r.view.state == ReceiptStateKind::Saving)
        {
            return false;
        }
        self.saving = None;
        let Some(r) = self.find_mut(id) else {
            return false;
        };
        r.view.state = ReceiptStateKind::Saved;
        r.view.file_name = saved_name;
        r.view.message.clear();
        r.data = None;
        true
    }

    pub(super) fn clear(&mut self) -> Result<(), &'static str> {
        if self.saving.is_some() {
            return Err(SAVE_BUSY);
        }
        self.receipts.clear();
        Ok(())
    }

    pub(super) fn clear_all(&mut self) {
        self.receipts.clear();
        self.saving = None;
    }
}

pub(super) fn validate_download_save_path(
    path: &Path,
    allowed_ext: &str,
) -> Result<String, &'static str> {
    let raw = path.as_os_str().to_str().ok_or(SAVE_PATH_LOCAL)?;
    if raw.is_empty() {
        return Err(SAVE_PATH_INVALID);
    }
    if raw.chars().count() > MAX_SAVE_PATH_CHARS {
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
        validate_save_component(part)?;
        file_name = Some(part);
    }
    let file_name = file_name.ok_or(SAVE_NAME_EMPTY)?;
    let (stem, extension) = file_name.rsplit_once('.').ok_or(SAVE_EXTENSION)?;
    if !extension.eq_ignore_ascii_case(allowed_ext) {
        return Err(SAVE_EXTENSION);
    }
    if stem.trim_matches([' ', '.']).is_empty() {
        return Err(SAVE_NAME_EMPTY);
    }
    Ok(file_name.to_owned())
}

fn validate_save_component(part: &str) -> Result<(), &'static str> {
    if part.is_empty() || part.trim_matches([' ', '.']).is_empty() {
        return Err(SAVE_NAME_EMPTY);
    }
    if part.ends_with([' ', '.']) {
        return Err(SAVE_NAME_TRAILING);
    }
    if part.encode_utf16().count() > MAX_FILE_NAME_UTF16 {
        return Err(SAVE_NAME_LONG);
    }
    if part.chars().any(is_unsafe_name_char) {
        return Err(SAVE_NAME_INVALID);
    }
    if is_reserved_device(part) {
        return Err(SAVE_NAME_RESERVED);
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ArmedDownload {
    pub(super) id: u64,
    pub(super) tab_id: u8,
    pub(super) auth_epoch: u64,
    pub(super) origin: String,
    pub(super) url: String,
    pub(super) file_name: String,
    pub(super) ext: &'static str,
    pub(super) sink_path: PathBuf,
    pub(super) deadline: Instant,
    pub(super) claimed: bool,
    pub(super) preapproved: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ClaimedDownload {
    pub(super) id: u64,
    pub(super) tab_id: u8,
    pub(super) origin: String,
    pub(super) url: String,
    pub(super) file_name: String,
    pub(super) ext: &'static str,
    pub(super) sink_path: PathBuf,
    pub(super) native_first: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Claim {
    Accepted(ClaimedDownload),
    /// Unarmed, expired, mismatched or duplicate attempt. Carries no URL-derived metadata and is
    /// rejected silently at the book layer (never written to receipts or history).
    Refused { message: &'static str },
}

/// One pending ticket per WebView. WRY's `download_started_handler` (A) and our
/// `ICoreWebView2_4::add_DownloadStarting` handler (B) share this gate. The cooperative
/// `claimed` / `preapproved` flags make the one-shot decision identical whether the runtime invokes
/// A before B or B before A; a second request always fails closed.
#[derive(Debug, Default)]
pub(super) struct DownloadGate {
    armed: Option<ArmedDownload>,
}

impl DownloadGate {
    pub(super) fn arm(&mut self, ticket: ArmedDownload, now: Instant) -> Result<(), &'static str> {
        self.maybe_expire(now);
        if self.armed.is_some() {
            return Err(ARM_BUSY);
        }
        self.armed = Some(ticket);
        Ok(())
    }

    pub(super) fn maybe_expire(&mut self, now: Instant) -> Option<ArmedDownload> {
        let expired = self.armed.as_ref().is_some_and(|a| now > a.deadline);
        if expired {
            return self.armed.take();
        }
        None
    }

    pub(super) fn current(&self, now: Instant) -> Option<&ArmedDownload> {
        self.armed.as_ref().filter(|a| now <= a.deadline)
    }

    pub(super) fn clear_unclaimed(&mut self) -> Option<ArmedDownload> {
        if self
            .armed
            .as_ref()
            .is_some_and(|a| a.claimed || a.preapproved)
        {
            return None;
        }
        self.armed.take()
    }

    pub(super) fn arm_view(&self, now: Instant) -> DownloadArmView {
        match self.armed.as_ref() {
            Some(a) if now <= a.deadline => DownloadArmView {
                active: true,
                file_name: a.file_name.clone(),
                expires_in_ms: a.deadline.saturating_duration_since(now).as_millis() as u64,
            },
            _ => DownloadArmView::default(),
        }
    }

    /// Handler A (WRY closure): allow at most the one armed canonical URL and redirect it to the
    /// owned temporary sink; everything else returns `None` so WRY cancels the download.
    pub(super) fn allow_for_wry(&mut self, url: &str, now: Instant) -> Option<PathBuf> {
        let armed = self.armed.as_mut()?;
        if now > armed.deadline {
            self.armed = None;
            return None;
        }
        if armed.url != url {
            return None;
        }
        if armed.preapproved {
            armed.preapproved = false;
            let path = armed.sink_path.clone();
            self.armed = None;
            return Some(path);
        }
        if !armed.claimed {
            armed.claimed = true;
            return Some(armed.sink_path.clone());
        }
        None
    }

    /// Handler B (ICoreWebView2_4 download handler): verify the URL/tab binding and claim the
    /// one-shot ticket for metadata validation. A mismatching or duplicate request is refused and
    /// clears any remaining unclaimed allow.
    pub(super) fn claim_for_native(&mut self, url: &str, tab_id: u8, now: Instant) -> Claim {
        let Some(armed) = self.armed.as_ref() else {
            return Claim::Refused {
                message: REFUSE_UNAUTHORIZED,
            };
        };
        if now > armed.deadline {
            self.armed = None;
            return Claim::Refused {
                message: REFUSE_EXPIRED,
            };
        }
        if armed.tab_id != tab_id || armed.url != url {
            self.armed = None;
            return Claim::Refused {
                message: REFUSE_MISMATCH,
            };
        }
        if armed.preapproved {
            self.armed = None;
            return Claim::Refused {
                message: REFUSE_DUPLICATE,
            };
        }
        let native_first = !armed.claimed;
        let info = ClaimedDownload {
            id: armed.id,
            tab_id: armed.tab_id,
            origin: armed.origin.clone(),
            url: armed.url.clone(),
            file_name: armed.file_name.clone(),
            ext: armed.ext,
            sink_path: armed.sink_path.clone(),
            native_first,
        };
        if native_first {
            if let Some(a) = self.armed.as_mut() {
                a.claimed = true;
                a.preapproved = true;
            }
        } else {
            // A already allowed this event; B is the final validator for it.
            self.armed = None;
        }
        Claim::Accepted(info)
    }

    pub(super) fn abort_claim(&mut self, ticket_id: u64) {
        if self.armed.as_ref().is_some_and(|a| a.id == ticket_id) {
            self.armed = None;
        }
    }

    /// Top-level navigation handler: clear an unclaimed ticket unless this is the exact armed URL
    /// and not a redirect. Accepted downloads are finished by A/B, not by navigations.
    pub(super) fn on_navigation(
        &mut self,
        uri: Option<&str>,
        redirected: bool,
        now: Instant,
    ) -> Option<ArmedDownload> {
        if self.maybe_expire(now).is_some() {
            return None;
        }
        let armed = self.armed.as_ref()?;
        if armed.claimed || armed.preapproved {
            return None;
        }
        let related = !redirected && uri.is_some_and(|u| armed.url == u);
        if related {
            return None;
        }
        self.armed.take()
    }

    /// A top-level document actually loaded at the armed URL (not a download): the item did not
    /// turn into a download, so drop the allow instead of keeping it alive.
    pub(super) fn on_loaded(
        &mut self,
        uri: &str,
        success: bool,
        now: Instant,
    ) -> Option<ArmedDownload> {
        if self.maybe_expire(now).is_some() {
            return None;
        }
        let armed = self.armed.as_ref()?;
        if success && !armed.claimed && !armed.preapproved && armed.url == uri {
            return self.armed.take();
        }
        None
    }
}

/// Authorization boundary for one-shot download tickets. The authorization generation is kept
/// separate from capture's geometry `view_epoch`: a pure layout sync (`Op::Show` with valid bounds)
/// is `GeometrySync` and must not invalidate an armed download, while genuine hide, document change
/// and tab switch do advance the generation fail-closed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AuthBoundary {
    GeometrySync,
    Hide,
    DocumentChange,
    TabSwitch,
}

pub(super) fn next_auth_epoch(epoch: u64, boundary: AuthBoundary) -> u64 {
    match boundary {
        AuthBoundary::GeometrySync => epoch,
        AuthBoundary::Hide | AuthBoundary::DocumentChange | AuthBoundary::TabSwitch => {
            epoch.wrapping_add(1)
        }
    }
}

/// Reconcile the active tab's ticket with visibility, auth generation, tab id and short TTL.
/// In-flight accepted downloads are left to their state callbacks.
pub(super) fn reconcile_gate(
    gate: &mut DownloadGate,
    tab_id: u8,
    auth_epoch: u64,
    visible: bool,
    now: Instant,
) -> Option<ArmedDownload> {
    let armed = gate.armed.as_ref()?;
    if now > armed.deadline {
        return gate.armed.take();
    }
    if armed.claimed || armed.preapproved {
        return None;
    }
    if !visible || armed.tab_id != tab_id || armed.auth_epoch != auth_epoch {
        return gate.armed.take();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn target_for(path: &str) -> Result<DownloadTarget, &'static str> {
        download_target(&format!("http://127.0.0.1:8080{path}"), "http://127.0.0.1:8080")
    }

    fn armed(id: u64, tab_id: u8, auth_epoch: u64, now: Instant) -> ArmedDownload {
        ArmedDownload {
            id,
            tab_id,
            auth_epoch,
            origin: "http://127.0.0.1:8080".into(),
            url: "http://127.0.0.1:8080/data.csv".into(),
            file_name: "data.csv".into(),
            ext: "csv",
            sink_path: PathBuf::from(format!(r"C:\Temp\owned\opensilk-download-{id}.part")),
            deadline: now + DOWNLOAD_TTL,
            claimed: false,
            preapproved: false,
        }
    }

    #[test]
    fn canonical_same_origin_url_is_bounded_and_inert_extension_only() {
        let target = target_for("/data.csv").unwrap();
        assert_eq!(target.url, "http://127.0.0.1:8080/data.csv");
        assert_eq!(target.file_name, "data.csv");
        assert_eq!(target.ext, "csv");
        assert_eq!(
            target_for("/%E6%8A%A5%E5%91%8A.json").unwrap().file_name,
            "报告.json"
        );
        assert_eq!(
            download_target(
                "http://127.0.0.1:8080/报告.txt",
                "http://127.0.0.1:8080"
            )
            .unwrap()
            .url,
            "http://127.0.0.1:8080/%E6%8A%A5%E5%91%8A.txt"
        );
        assert_eq!(target_for("/notes.TXT").unwrap().ext, "txt");
        assert_eq!(
            target_for("/data%20name.csv").unwrap().file_name,
            "data name.csv"
        );

        for bad in [
            "",
            "/",
            "/data.csv?download=1",
            "/data.csv?",
            "/data.csv#frag",
            "/data.csv#",
            "/data.html",
            "/data.exe",
            "/data.zip",
            "/data.js",
            "/data.csv.zip",
            "/data",
            "/.hidden.csv",
            "/%2e%2e.csv",
            "/%2E%2E/secret.csv",
            "/a/./data.csv",
            "/a/../data.csv",
            "/a/%2e%2e/data.csv",
            "/a%2f..%2fdata.csv",
            "/a%5c..%5cdata.csv",
            "/a%00b.csv",
            "/a%0d%0ab.csv",
            "/CON.csv",
            "/nul.txt",
            "/COM1.json",
            "/LPT¹.csv",
            "/data.csv ",
            " /data.csv",
            "/data%09name.csv",
            "/data%25.csv",
            "/data...",
            "/data.csv.",
        ] {
            assert!(target_for(bad).is_err(), "should reject {bad:?}");
        }

        assert_eq!(
            download_target("https://example.com/a.csv", "http://127.0.0.1:8080"),
            Err(URL_ORIGIN)
        );
        assert_eq!(
            download_target("http://127.0.0.1:8081/a.csv", "http://127.0.0.1:8080"),
            Err(URL_ORIGIN)
        );
        assert_eq!(
            download_target("http://127.0.0.1:8080/a.csv", ""),
            Err(URL_NO_ORIGIN)
        );
        assert_eq!(
            download_target(
                "http://user@127.0.0.1:8080/a.csv",
                "http://127.0.0.1:8080"
            ),
            Err(URL_RULE)
        );
        assert_eq!(
            download_target("http://127.0.0.1:8080/data.exe", "http://127.0.0.1:8080"),
            Err(URL_NAME)
        );
        assert_eq!(
            download_target("http://127.0.0.1:8080/a.csv", "http://127.0.0.1:8080").is_ok(),
            true
        );
        let huge = format!("http://127.0.0.1:8080/{}.csv", "a".repeat(2048));
        assert!(download_target(&huge, "http://127.0.0.1:8080").is_err());
    }

    #[test]
    fn loopback_http_requires_explicit_port_and_https_for_remote_hosts() {
        assert!(download_target("https://example.com/a.csv", "https://example.com").is_ok());
        assert!(download_target("http://example.com/a.csv", "http://example.com").is_err());
        assert!(download_target("http://127.0.0.1/a.csv", "http://127.0.0.1").is_err());
        assert!(download_target("https://127.0.0.1:8443/a.csv", "https://127.0.0.1:8443").is_ok());
    }

    #[test]
    fn content_disposition_requires_attachment_and_unambiguous_safe_name() {
        assert_eq!(parse_content_disposition(""), Ok(None));
        assert_eq!(parse_content_disposition("   "), Ok(None));
        assert_eq!(
            parse_content_disposition("attachment; filename=\"report.csv\""),
            Ok(Some("report.csv".into()))
        );
        assert_eq!(
            parse_content_disposition("ATTACHMENT; FILENAME=data.json; size=12"),
            Ok(Some("data.json".into()))
        );
        assert_eq!(
            parse_content_disposition("attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.csv"),
            Ok(Some("报告.csv".into()))
        );
        assert_eq!(
            parse_content_disposition(
                "attachment; filename=\"report.csv\"; filename*=UTF-8''report.csv"
            ),
            Ok(Some("report.csv".into()))
        );
        assert_eq!(
            parse_content_disposition("attachment; filename=\"a;b.csv\""),
            Ok(Some("a;b.csv".into()))
        );

        for bad in [
            "inline; filename=report.csv",
            "attachment; filename=\"report.csv",
            "attachment; filename=report.csv\r\nX: y",
            "attachment; filename=../report.csv",
            "attachment; filename=..\\report.csv",
            "attachment; filename=report.html",
            "attachment; filename=report.exe",
            "attachment; filename=CON.csv",
            "attachment; filename=C:evil.csv",
            "attachment; filename=report.csv:ads",
            "attachment; filename=\"\"",
            "attachment; filename=a.csv; filename=b.csv",
            "attachment; filename=a.csv; filename*=UTF-8''b.csv",
            "attachment; filename*=ISO-8859-1''a.csv",
            "attachment; filename*=UTF-8''%FF.csv",
            "attachment; filename",
        ] {
            assert!(
                parse_content_disposition(bad).is_err(),
                "should reject {bad:?}"
            );
        }
    }

    #[test]
    fn metadata_requires_matching_mime_safe_name_and_known_capped_total() {
        let csv = target_for("/data.csv").unwrap();
        let plan = validate_download_meta(&csv, "text/csv; charset=utf-8", "attachment; filename=\"report.csv\"", 64)
            .unwrap();
        assert_eq!(plan.file_name, "report.csv");
        assert_eq!(plan.ext, "csv");
        assert_eq!(plan.expected_total, 64);

        // Missing Content-Disposition falls back to the URL basename only when MIME matches.
        let plan = validate_download_meta(&csv, "text/csv", "", 64).unwrap();
        assert_eq!(plan.file_name, "data.csv");

        assert_eq!(
            validate_download_meta(&csv, "text/html", "attachment; filename=data.csv", 64),
            Err(META_MIME)
        );
        assert_eq!(
            validate_download_meta(&csv, "application/octet-stream", "", 64),
            Err(META_MIME)
        );
        assert_eq!(
            validate_download_meta(&csv, "text/csv", "inline", 64),
            Err(META_DISPOSITION)
        );
        assert_eq!(
            validate_download_meta(&csv, "text/csv", "attachment; filename=\"report.json\"", 64),
            Err(META_NAME)
        );
        assert_eq!(
            validate_download_meta(&csv, "text/csv", "", 0),
            Err(META_SIZE_UNKNOWN)
        );
        assert_eq!(
            validate_download_meta(&csv, "text/csv", "", -1),
            Err(META_SIZE_UNKNOWN)
        );
        assert_eq!(
            validate_download_meta(&csv, "text/csv", "", MAX_DOWNLOAD_BYTES as i64 + 1),
            Err(META_SIZE_LARGE)
        );
        assert!(validate_download_meta(&csv, "text/csv", "", MAX_DOWNLOAD_BYTES as i64).is_ok());

        let json = target_for("/data.json").unwrap();
        assert!(validate_download_meta(&json, "application/json", "", 10).is_ok());
        assert_eq!(
            validate_download_meta(&json, "text/plain", "", 10),
            Err(META_MIME)
        );
        let txt = target_for("/notes.txt").unwrap();
        assert!(validate_download_meta(&txt, "text/plain", "attachment", 10).is_ok());
    }

    #[test]
    fn byte_validation_rejects_binary_archives_executables_markup_and_bad_json() {
        assert!(validate_download_bytes("csv", b"id,name\n1,alice\n").is_ok());
        assert!(validate_download_bytes("txt", "中文文本\r\n".as_bytes()).is_ok());
        assert!(validate_download_bytes("json", br#"{"a":[1,2],"ok":true}"#).is_ok());
        assert!(validate_download_bytes("json", b"\xEF\xBB\xBF{\"ok\":true}").is_ok());

        assert_eq!(validate_download_bytes("txt", b""), Err(BYTES_EMPTY));
        assert_eq!(
            validate_download_bytes("txt", &vec![b'a'; MAX_DOWNLOAD_BYTES as usize + 1]),
            Err(BYTES_LARGE)
        );
        for bad in [
            &b"a\x00b"[..],
            b"MZ\x90\x00",
            b"\x7fELF\x02\x01",
            b"\xfe\xed\xfa\xce\x00",
            b"PK\x03\x04rest",
            b"PK\x05\x06rest",
            b"Rar!\x1a\x07\x00",
            b"7z\xbc\xaf\x27\x1c",
            b"\x1f\x8b\x08\x00",
            b"BZh9",
            b"\xfd7zXZ\x00",
            b"MSCF\x00",
            b"%PDF-1.7",
            b"\xd0\xcf\x11\xe0",
            b"#!/bin/sh\nrm -rf /",
            b"\x89PNG\r\n\x1a\n",
            b"GIF89a",
            b"\xff\xd8\xff\xe0",
            b"\xff\xfe\x00",
        ] {
            assert!(validate_download_bytes("txt", bad).is_err(), "{bad:?}");
        }
        for markup in [
            &b"<html><body>x</body></html>"[..],
            b"  \n <!doctype html><script>alert(1)</script>",
            b"\xEF\xBB\xBF<html>",
            b"id,name\n1,<script>alert(1)</script>",
            b"see javascript:alert(1)",
            b"<svg onload=alert(1)>",
        ] {
            assert_eq!(validate_download_bytes("csv", markup), Err(BYTES_MARKUP), "{markup:?}");
        }
        assert_eq!(validate_download_bytes("json", b"{not json}"), Err(BYTES_JSON));
        assert_eq!(validate_download_bytes("json", b"<html>{}"), Err(BYTES_MARKUP));
        assert_eq!(validate_download_bytes("txt", b"a\x01b"), Err(BYTES_BINARY));
        assert_eq!(
            validate_download_bytes("txt", "a\u{202e}b".as_bytes()),
            Err(BYTES_BINARY)
        );
    }

    #[test]
    fn tickets_are_one_shot_url_bound_and_refuse_second_or_mismatched_requests() {
        let now = Instant::now();
        // A first, then B (WRY handler registered before ours).
        let mut gate = DownloadGate::default();
        gate.arm(armed(1, 1, 7, now), now).unwrap();
        let sink = gate
            .allow_for_wry("http://127.0.0.1:8080/data.csv", now)
            .unwrap();
        assert_eq!(sink, PathBuf::from(r"C:\Temp\owned\opensilk-download-1.part"));
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_none());
        let Claim::Accepted(info) =
            gate.claim_for_native("http://127.0.0.1:8080/data.csv", 1, now)
        else {
            panic!("first event should be accepted");
        };
        assert_eq!(info.id, 1);
        assert!(!info.native_first);
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_none());
        assert!(matches!(
            gate.claim_for_native("http://127.0.0.1:8080/data.csv", 1, now),
            Claim::Refused { message: REFUSE_UNAUTHORIZED, .. }
        ));

        // B first, then A.
        let mut gate = DownloadGate::default();
        gate.arm(armed(2, 2, 9, now), now).unwrap();
        let Claim::Accepted(info) =
            gate.claim_for_native("http://127.0.0.1:8080/data.csv", 2, now)
        else {
            panic!("native-first event should be accepted");
        };
        assert!(info.native_first);
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_some());
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_none());
        assert!(matches!(
            gate.claim_for_native("http://127.0.0.1:8080/data.csv", 2, now),
            Claim::Refused { message: REFUSE_UNAUTHORIZED, .. }
        ));
        // A duplicate arriving while the pre-approval is still pending is refused and clears it.
        let mut gate = DownloadGate::default();
        gate.arm(armed(21, 2, 9, now), now).unwrap();
        assert!(matches!(
            gate.claim_for_native("http://127.0.0.1:8080/data.csv", 2, now),
            Claim::Accepted(_)
        ));
        assert!(matches!(
            gate.claim_for_native("http://127.0.0.1:8080/data.csv", 2, now),
            Claim::Refused { message: REFUSE_DUPLICATE, .. }
        ));
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_none());

        // A background request for a different URL is refused and clears the unclaimed allow.
        let mut gate = DownloadGate::default();
        gate.arm(armed(3, 1, 1, now), now).unwrap();
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/other.csv", now).is_none());
        assert!(matches!(
            gate.claim_for_native("http://127.0.0.1:8080/other.csv", 1, now),
            Claim::Refused { message: REFUSE_MISMATCH, .. }
        ));
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_none());
        assert!(matches!(
            gate.claim_for_native("http://127.0.0.1:8080/data.csv", 1, now),
            Claim::Refused { message: REFUSE_UNAUTHORIZED, .. }
        ));

        // A request from another tab id is refused even for the same URL.
        let mut gate = DownloadGate::default();
        gate.arm(armed(4, 1, 1, now), now).unwrap();
        assert!(matches!(
            gate.claim_for_native("http://127.0.0.1:8080/data.csv", 2, now),
            Claim::Refused { message: REFUSE_MISMATCH, .. }
        ));

        // Busy gate refuses a second arm.
        let mut gate = DownloadGate::default();
        gate.arm(armed(5, 1, 1, now), now).unwrap();
        assert_eq!(gate.arm(armed(6, 1, 1, now), now), Err(ARM_BUSY));
    }

    #[test]
    fn stale_tickets_expire_and_navigation_or_redirect_clears_them() {
        let now = Instant::now();
        let after = now + DOWNLOAD_TTL + Duration::from_millis(1);

        // Expiry: neither handler may allow after TTL; arm_view reports inactive.
        let mut gate = DownloadGate::default();
        gate.arm(armed(1, 1, 1, now), now).unwrap();
        assert!(gate.arm_view(now).active);
        assert!(gate.arm_view(now).expires_in_ms <= 45_000);
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", after).is_none());
        assert!(gate.arm_view(after).active == false);
        // The first handler already expired and cleared the ticket, so B sees unauthorized.
        assert!(matches!(
            gate.claim_for_native("http://127.0.0.1:8080/data.csv", 1, after),
            Claim::Refused { message: REFUSE_UNAUTHORIZED, .. }
        ));

        // Expiry when B runs first.
        let mut gate = DownloadGate::default();
        gate.arm(armed(2, 1, 1, now), now).unwrap();
        assert!(matches!(
            gate.claim_for_native("http://127.0.0.1:8080/data.csv", 1, after),
            Claim::Refused { message: REFUSE_EXPIRED, .. }
        ));
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", after).is_none());

        // Unrelated top-level navigation clears.
        let mut gate = DownloadGate::default();
        gate.arm(armed(3, 1, 1, now), now).unwrap();
        let cleared = gate.on_navigation(Some("http://127.0.0.1:8080/other"), false, now);
        assert!(cleared.is_some());
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_none());

        // Navigation without a readable URI fail-closed clears.
        let mut gate = DownloadGate::default();
        gate.arm(armed(4, 1, 1, now), now).unwrap();
        assert!(gate.on_navigation(None, false, now).is_some());

        // Redirects clear even if the visible URL matches.
        let mut gate = DownloadGate::default();
        gate.arm(armed(5, 1, 1, now), now).unwrap();
        assert!(gate
            .on_navigation(Some("http://127.0.0.1:8080/data.csv"), true, now)
            .is_some());
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_none());

        // The exact armed URL navigation keeps the ticket for the upcoming DownloadStarting.
        let mut gate = DownloadGate::default();
        gate.arm(armed(6, 1, 1, now), now).unwrap();
        assert!(gate
            .on_navigation(Some("http://127.0.0.1:8080/data.csv"), false, now)
            .is_none());
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_some());

        // Rendering the armed URL as a normal document drops the allow.
        let mut gate = DownloadGate::default();
        gate.arm(armed(7, 1, 1, now), now).unwrap();
        assert!(gate
            .on_loaded("http://127.0.0.1:8080/data.csv", true, now)
            .is_some());
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_none());
        let mut gate = DownloadGate::default();
        gate.arm(armed(8, 1, 1, now), now).unwrap();
        assert!(gate
            .on_loaded("http://127.0.0.1:8080/data.csv", false, now)
            .is_none());
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_some());
    }

    #[test]
    fn reconcile_clears_ticket_on_hide_switch_epoch_change_and_expiry() {
        let now = Instant::now();
        let after = now + DOWNLOAD_TTL + Duration::from_secs(1);
        let fresh = |gate: &mut DownloadGate| {
            gate.arm(armed(1, 2, 11, now), now).unwrap();
        };

        let mut gate = DownloadGate::default();
        fresh(&mut gate);
        assert!(reconcile_gate(&mut gate, 2, 11, true, now).is_none());
        assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", now).is_some());

        for (tab_id, epoch, visible, at) in [
            (2, 11, false, now),
            (1, 11, true, now),
            (2, 12, true, now),
            (2, 11, true, after),
        ] {
            let mut gate = DownloadGate::default();
            fresh(&mut gate);
            let cleared = reconcile_gate(&mut gate, tab_id, epoch, visible, at);
            assert!(cleared.is_some(), "{tab_id} {epoch} {visible}");
            assert!(gate.allow_for_wry("http://127.0.0.1:8080/data.csv", at).is_none());
        }
    }

    #[test]
    fn geometry_only_show_sync_keeps_arm_while_hide_document_change_and_tab_switch_invalidate() {
        let now = Instant::now();
        let armed_auth = 7u64;

        // Pure layout/geometry Show with valid bounds: auth generation is unchanged (idempotent),
        // visibility stays true, so reconcile keeps the armed ticket alive for the full TTL.
        let mut gate = DownloadGate::default();
        gate.arm(armed(1, 1, armed_auth, now), now).unwrap();
        let sync_auth = next_auth_epoch(armed_auth, AuthBoundary::GeometrySync);
        assert_eq!(sync_auth, armed_auth);
        assert!(reconcile_gate(&mut gate, 1, sync_auth, true, now).is_none());
        assert!(gate.current(now).is_some(), "geometry-only Show must not drop the arm");
        // A second consecutive geometry sync is still idempotent.
        let sync_auth2 = next_auth_epoch(sync_auth, AuthBoundary::GeometrySync);
        assert_eq!(sync_auth2, armed_auth);
        assert!(reconcile_gate(&mut gate, 1, sync_auth2, true, now).is_none());
        assert!(gate.current(now).is_some());

        // Explicit hide advances the generation and visibility=false clears the ticket.
        let hide_auth = next_auth_epoch(sync_auth2, AuthBoundary::Hide);
        assert_eq!(hide_auth, armed_auth + 1);
        assert!(reconcile_gate(&mut gate, 1, hide_auth, false, now).is_some());
        assert!(gate.current(now).is_none());

        // Document change (Open/navigation/back/forward/refresh/reload) advances the generation:
        // same tab id and visible=true are not enough to keep an old ticket.
        let mut doc = DownloadGate::default();
        doc.arm(armed(2, 1, armed_auth, now), now).unwrap();
        let doc_auth = next_auth_epoch(armed_auth, AuthBoundary::DocumentChange);
        assert_eq!(doc_auth, armed_auth + 1);
        assert!(reconcile_gate(&mut doc, 1, doc_auth, true, now).is_some());
        assert!(doc.current(now).is_none());

        // A different tab id clears the ticket even at the same generation, and a tab switch also
        // advances the generation.
        let mut other = DownloadGate::default();
        other.arm(armed(3, 1, armed_auth, now), now).unwrap();
        assert!(reconcile_gate(&mut other, 2, armed_auth, true, now).is_some());
        assert!(other.current(now).is_none());

        let mut switched = DownloadGate::default();
        switched.arm(armed(4, 1, armed_auth, now), now).unwrap();
        let switch_auth = next_auth_epoch(armed_auth, AuthBoundary::TabSwitch);
        assert_eq!(switch_auth, armed_auth + 1);
        assert!(reconcile_gate(&mut switched, 2, switch_auth, true, now).is_some());
        assert!(switched.current(now).is_none());

        // Expiry still clears a geometry-synced arm after the 45-second TTL.
        let mut expiring = DownloadGate::default();
        expiring.arm(armed(5, 1, armed_auth, now), now).unwrap();
        let after = now + DOWNLOAD_TTL + Duration::from_millis(1);
        assert!(reconcile_gate(&mut expiring, 1, armed_auth, true, after).is_some());
        assert!(expiring.current(after).is_none());
    }

    #[test]
    fn receipts_stay_bounded_and_stale_callbacks_are_ignored() {
        let mut book = DownloadBook::new();
        let first_ticket = book.next_id();
        let first = book.start_receipt(first_ticket, 1, "one.csv".into(), "csv");
        assert!(book.update_progress(first, first_ticket, 12));
        // A different ticket id (stale callback) cannot mutate the receipt.
        assert!(!book.update_progress(first, first_ticket + 999, 99));
        assert!(!book.finish_ready(first, first_ticket + 1, b"stale".to_vec()));
        assert!(book.finish_ready(first, first_ticket, b"id,value\n1,2\n".to_vec()));
        assert_eq!(book.status(DownloadArmView::default()).receipts[0].bytes, 13);
        assert!(!book.finish_failed(first, first_ticket, 0, "late failure"));
        assert!(!book.update_progress(first, first_ticket, 3));
        // Old ids after clear cannot touch new receipts.
        assert!(book.clear().is_ok());
        let second_ticket = book.next_id();
        let second = book.start_receipt(second_ticket, 1, "two.json".into(), "json");
        assert_ne!(first, second);
        assert!(!book.finish_ready(first, first_ticket, b"old".to_vec()));
        assert!(!book.finish_cancelled(first, first_ticket, 0, "old"));
        assert!(book.is_downloading(second, second_ticket));

        // Bounded quota: never more than MAX_RECEIPTS, oldest evicted first.
        let mut book = DownloadBook::new();
        let mut ids = Vec::new();
        for index in 0..(MAX_RECEIPTS + 5) {
            let ticket = book.next_id();
            ids.push(book.start_receipt(ticket, 1, format!("f{index}.txt"), "txt"));
            assert!(book.status(DownloadArmView::default()).receipts.len() <= MAX_RECEIPTS);
        }
        let status: DownloadStatus = book.status(DownloadArmView::default());
        assert_eq!(status.count, MAX_RECEIPTS);
        assert_eq!(status.max, MAX_RECEIPTS);
        assert_eq!(status.receipts.len(), MAX_RECEIPTS);
        assert_eq!(status.receipts[0].file_name, format!("f{}.txt", MAX_RECEIPTS + 4));
        assert!(status
            .receipts
            .iter()
            .all(|r| r.file_name != "f0.txt" && r.file_name != "f4.txt"));
        assert!(status.receipts.iter().all(|r| !r.file_name.contains(':') && !r.file_name.contains('/')));
    }

    #[test]
    fn receipt_serialization_omits_urls_paths_and_private_buffers() {
        let mut book = DownloadBook::new();
        let ticket = book.next_id();
        let id = book.start_receipt(ticket, 1, "report.csv".into(), "csv");
        assert!(book.finish_ready(id, ticket, b"a,b\n".to_vec()));
        let json = serde_json::to_value(book.status(DownloadArmView::default())).unwrap();
        let receipt = &json["receipts"][0];
        assert_eq!(receipt["fileName"], "report.csv");
        assert_eq!(receipt["state"], "ready");
        assert_eq!(receipt["bytes"], 4);
        assert_eq!(receipt["message"], "");
        assert!(receipt.get("data").is_none());
        assert!(receipt.get("path").is_none());
        assert!(receipt.get("url").is_none());
        assert!(receipt.get("sink").is_none());
        assert!(json.get("saving").is_none());

        // Only an explicitly user-bound ticket can add a receipt; refusals never touch the book.
        book.record_rejected(ticket, 1, "bound.csv".into(), "csv", META_MIME);
        let status = book.status(DownloadArmView::default());
        assert_eq!(status.receipts[0].state, ReceiptStateKind::Failed);
        assert_eq!(status.receipts[0].bytes, 0);
        assert_eq!(status.receipts[0].message, META_MIME);
        assert_eq!(status.count, 2);
        let text = serde_json::to_string(&status).unwrap();
        assert!(!text.contains("127.0.0.1"));
        assert!(!text.contains("C:\\\\"));
        assert!(!text.contains("http"));
    }

    #[test]
    fn unbound_refused_claim_carries_no_url_derived_metadata() {
        let now = Instant::now();
        let mut gate = DownloadGate::default();
        let refused = gate.claim_for_native("http://127.0.0.1:8080/secret-name.csv", 1, now);
        assert_eq!(
            refused,
            Claim::Refused {
                message: REFUSE_UNAUTHORIZED
            }
        );
        let debug = format!("{refused:?}");
        assert!(!debug.contains("secret-name"));
        assert!(!debug.contains("127.0.0.1"));
        assert!(!debug.contains("secret-name.csv"));
    }

    #[test]
    fn save_lifecycle_is_single_flight_and_dialog_cancel_keeps_ready_buffer() {
        let mut book = DownloadBook::new();
        let ticket = book.next_id();
        let first = book.start_receipt(ticket, 1, "report.csv".into(), "csv");
        let second = book.start_receipt(ticket, 1, "second.json".into(), "json");
        assert_eq!(book.begin_save(first), Err(SAVE_NOT_READY));
        assert!(book.finish_ready(first, ticket, b"a,b\n1,2\n".to_vec()));
        assert!(book.finish_ready(second, ticket, b"{\"ok\":true}".to_vec()));

        let save = book.begin_save(first).unwrap();
        assert_eq!(save.file_name, "report.csv");
        assert_eq!(save.ext, "csv");
        assert_eq!(save.data, b"a,b\n1,2\n");
        assert!(book.is_saving(first, save.token));
        // A second save cannot start while the native dialog is open.
        assert_eq!(book.begin_save(second), Err(SAVE_BUSY));
        assert_eq!(book.clear(), Err(SAVE_BUSY));
        // Cancel returns the validated buffer to Ready; no receipt is dropped.
        assert!(book.abort_save(first, save.token, save.data.clone(), SAVE_CANCELLED));
        assert!(!book.is_saving(first, save.token));
        let view = book
            .status(DownloadArmView::default())
            .receipts
            .into_iter()
            .find(|r| r.id == first)
            .unwrap();
        assert_eq!(view.state, ReceiptStateKind::Ready);
        assert_eq!(view.message, SAVE_CANCELLED);
        assert_eq!(view.bytes, 8);
        let other = book
            .status(DownloadArmView::default())
            .receipts
            .into_iter()
            .find(|r| r.id == second)
            .unwrap();
        assert_eq!(other.state, ReceiptStateKind::Ready);
        assert_eq!(other.file_name, "second.json");

        let save = book.begin_save(first).unwrap();
        assert_ne!(save.token, 0);
        assert_eq!(save.data, b"a,b\n1,2\n");
        assert!(book.finish_save(first, save.token, "renamed.csv".into()));
        let view = book
            .status(DownloadArmView::default())
            .receipts
            .into_iter()
            .find(|r| r.id == first)
            .unwrap();
        assert_eq!(view.state, ReceiptStateKind::Saved);
        assert_eq!(view.file_name, "renamed.csv");
        assert_eq!(view.message, "");
        assert_eq!(view.bytes, 8);
        // Stale dialog completion (old token, after Saved) cannot turn Saved back into Ready.
        assert!(!book.abort_save(first, save.token, b"late".to_vec(), "late"));
        assert!(!book.finish_save(first, save.token, "late.csv".into()));
    }

    #[test]
    fn stale_or_foreign_save_tokens_cannot_mutate_equal_numeric_ids_across_books() {
        // Session A: receipt id 1, validated, Save dialog opened with token A.
        let mut a = DownloadBook::new();
        let ta = a.next_id();
        let ra = a.start_receipt(ta, 1, "report.csv".into(), "csv");
        assert!(a.finish_ready(ra, ta, b"old session bytes".to_vec()));
        let save_a = a.begin_save(ra).unwrap();

        // Fresh private session B reuses numeric receipt id 1 and starts its own save (token B).
        let mut b = DownloadBook::new();
        let tb = b.next_id();
        let rb = b.start_receipt(tb, 1, "report.csv".into(), "csv");
        assert_eq!(rb, ra, "a fresh book reuses numeric receipt ids");
        assert!(b.finish_ready(rb, tb, b"new session bytes".to_vec()));
        let save_b = b.begin_save(rb).unwrap();
        assert_ne!(save_a.token, save_b.token, "save tokens are process-unique");

        // Old token cannot observe, cancel or finish the new book's equal numeric id.
        assert!(!b.is_saving(ra, save_a.token));
        assert!(b.is_saving(rb, save_b.token));
        assert!(!b.abort_save(ra, save_a.token, save_a.data.clone(), SAVE_CANCELLED));
        assert!(!b.finish_save(ra, save_a.token, "stale.csv".into()));
        let row = b
            .status(DownloadArmView::default())
            .receipts
            .into_iter()
            .find(|r| r.id == rb)
            .unwrap();
        assert_eq!(row.state, ReceiptStateKind::Saving);
        assert_eq!(row.message, "");
        assert_eq!(row.bytes, b"new session bytes".len() as u64);

        // A stale/colliding token is refused on its own book too, leaving the live save intact.
        assert!(!a.is_saving(ra, save_a.token.wrapping_add(1)));
        assert!(!a.abort_save(ra, save_a.token + 1, b"intruder".to_vec(), "late"));
        assert!(!a.finish_save(ra, save_a.token + 1, "intruder.csv".into()));
        assert!(a.is_saving(ra, save_a.token));

        // New session's own token still works; A's old token stays dead afterwards.
        assert!(b.abort_save(rb, save_b.token, save_b.data.clone(), SAVE_CANCELLED));
        assert!(!b.is_saving(rb, save_b.token));
        assert!(a.abort_save(ra, save_a.token, save_a.data.clone(), SAVE_CANCELLED));
        assert!(!a.abort_save(ra, save_a.token, save_a.data.clone(), SAVE_CANCELLED));
    }

    #[test]
    fn bounded_quota_never_evicts_a_receipt_being_saved() {
        let mut book = DownloadBook::new();
        let ticket = book.next_id();
        let oldest = book.start_receipt(ticket, 1, "keep.csv".into(), "csv");
        assert!(book.finish_ready(oldest, ticket, b"keep".to_vec()));
        for index in 0..(MAX_RECEIPTS - 1) {
            let t = book.next_id();
            book.start_receipt(t, 1, format!("n{index}.csv"), "csv");
        }
        // Oldest is at capacity and begins saving: it must survive eviction pressure.
        let save = book.begin_save(oldest).unwrap();
        for index in 0..6 {
            let t = book.next_id();
            book.start_receipt(t, 1, format!("new{index}.csv"), "csv");
        }
        let status = book.status(DownloadArmView::default());
        assert_eq!(status.count, MAX_RECEIPTS);
        assert!(status.receipts.iter().any(|r| r.id == oldest && r.state == ReceiptStateKind::Saving));
        assert_eq!(save.data, b"keep");
        assert!(book.finish_save(oldest, save.token, "keep.csv".into()));
    }

    #[test]
    fn clearing_records_drops_buffers_without_touching_files_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let user_file = dir.path().join("user-saved.csv");
        fs::write(&user_file, b"user data").unwrap();

        let mut book = DownloadBook::new();
        let ticket = book.next_id();
        let id = book.start_receipt(ticket, 1, "report.csv".into(), "csv");
        assert!(book.finish_ready(id, ticket, b"a,b".to_vec()));
        assert!(book.clear().is_ok());
        assert_eq!(book.status(DownloadArmView::default()).count, 0);
        assert_eq!(fs::read(&user_file).unwrap(), b"user data");

        // Closing a tab cancels only that tab's in-flight receipts.
        let t1 = book.next_id();
        let r1 = book.start_receipt(t1, 1, "a.csv".into(), "csv");
        let t2 = book.next_id();
        let r2 = book.start_receipt(t2, 2, "b.csv".into(), "csv");
        book.cancel_downloading_for_tab(1, "标签页已关闭，下载已取消，未保留文件。");
        let status = book.status(DownloadArmView::default());
        assert_eq!(status.receipts.iter().find(|r| r.id == r1).unwrap().state, ReceiptStateKind::Cancelled);
        assert_eq!(status.receipts.iter().find(|r| r.id == r2).unwrap().state, ReceiptStateKind::Downloading);
    }

    #[test]
    fn save_path_requires_local_drive_same_extension_and_no_traversal_or_ads() {
        assert_eq!(
            validate_download_save_path(Path::new(r"C:\用户\中文目录\报告.CSV"), "csv").as_deref(),
            Ok("报告.CSV")
        );
        assert_eq!(
            validate_download_save_path(Path::new(r"D:\My Files\report 2.json"), "json").as_deref(),
            Ok("report 2.json")
        );
        for path in [
            Path::new("report.csv"),
            Path::new(r"..\report.csv"),
            Path::new(r"C:\tmp\..\report.csv"),
            Path::new(r"C:\tmp\report.txt"),
            Path::new(r"C:\tmp\report.csv.exe"),
            Path::new(r"C:\tmp\.csv"),
            Path::new(r"C:\tmp\report.csv "),
            Path::new(r"C:\tmp\report.csv."),
            Path::new(r"C:\tmp\report.csv\\"),
            Path::new(r"\\server\share\report.csv"),
            Path::new(r"\\?\C:\tmp\report.csv"),
            Path::new(r"\\.\C:\tmp\report.csv"),
            Path::new(r"C:\tmp\CON.csv"),
            Path::new(r"C:\tmp\nul.CSV"),
            Path::new(r"C:\tmp\COM1.csv"),
            Path::new(r"C:\tmp\report.csv:payload"),
            Path::new(r"C:\tmp\a<b.csv"),
            Path::new(r"C:\tmp\a?b.csv"),
            Path::new(r"C:\tmp\a|b.csv"),
        ] {
            assert!(
                validate_download_save_path(path, "csv").is_err(),
                "{path:?}"
            );
        }
        let long = format!(r"C:\tmp\{}.csv", "a".repeat(260));
        assert!(validate_download_save_path(Path::new(&long), "csv").is_err());
        let too_deep = format!(r"C:\tmp\{}\report.csv", "d".repeat(1030));
        assert!(validate_download_save_path(Path::new(&too_deep), "csv").is_err());
    }

    #[test]
    fn safe_basename_rejects_windows_devices_crlf_and_bidi_names() {
        assert_eq!(
            safe_download_basename("报告.csv").unwrap(),
            ("报告.csv".to_owned(), "csv")
        );
        for bad in [
            "",
            ".csv",
            "..csv",
            "a/b.csv",
            "a\\b.csv",
            "C:evil.csv",
            "a.csv:ads",
            "a\r\nb.csv",
            "CON.csv",
            "COM¹.txt",
            "a.csv ",
            "a.csv.",
            "a\u{202e}.csv",
            "100%.csv",
            "trailing\u{0007}.json",
        ] {
            assert!(safe_download_basename(bad).is_err(), "{bad:?}");
        }
        assert_eq!(safe_download_basename("a.exe"), Err(SAVE_EXTENSION));
    }
}