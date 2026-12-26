//! S9-B1 independent selection-quote reader for the verified private WRY guest.
//!
//! Pure policy and geometry live in the first half of this file; every OS call is confined to
//! `mod win32`. The single entry point is [`read_selection`]: it re-verifies the exact owned
//! child window against live Win32 facts inside a bounded MTA worker thread, then reads exactly
//! one non-degenerate UI Automation text selection from that child only.
//!
//! Safety shape:
//! - The only input is a [`SelectionPermit`] built by the trusted main thread from a live
//!   `verify_active_guest` result plus the real screen client rectangles and UI scale.
//! - The worker only calls read-only UI Automation queries on the exact `WRY_WEBVIEW` child
//!   handle: `ElementFromHandle` -> `FindFirst(Document)` -> `GetSelection` -> `GetBoundingRectangles`
//!   -> metadata-only ancestor walk -> one bounded `GetText(N+1)`.
//! - Bounding rectangles must be finite, positive and fully inside the verified client before any
//!   text is fetched. Text is policy-checked (length, control/invisible characters, secret-like
//!   content) and never logged, persisted, echoed in errors or sent to a model.
//! - Anything unexpected fails closed with a [`SelectionFailure`] code and honest static copy.

#![cfg_attr(not(test), allow(dead_code))]

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};

/// Maximum UTF-16 code units allowed in one quoted selection (JS `.length` compatible).
pub const SELECTION_TEXT_MAX_UTF16: usize = 300;
/// `GetText(N+1)`: a selection longer than the cap returns at least this many units and is rejected.
pub const SELECTION_READ_LIMIT_UTF16: i32 = (SELECTION_TEXT_MAX_UTF16 + 1) as i32;
/// At most this many line boundary rectangles may describe the single selection segment.
pub const MAX_SELECTION_RECTS: usize = 8;
/// Exact window class of the private WRY/WebView2 child verified by `guest_region`.
pub const GUEST_CLASS: &str = "WRY_WEBVIEW";
/// Bounded UI scale (physical pixels per workbench logical CSS pixel).
pub const MIN_UI_SCALE: f64 = 0.5;
pub const MAX_UI_SCALE: f64 = 8.0;
/// UI Automation client-side timeouts (milliseconds). Fail closed when exceeded.
pub const UIA_CONNECTION_TIMEOUT_MS: u32 = 1200;
pub const UIA_TRANSACTION_TIMEOUT_MS: u32 = 1200;
/// Upper bound the caller waits for the one-shot MTA worker before returning `Unavailable`.
pub const SELECTION_READ_WAIT_MS: u64 = 4_000;

const MAX_CLIENT_EDGE: i32 = 65_535;
const MAX_SCREEN_COORDINATE: i32 = 1_000_000;
const MAX_LOGICAL_EDGE: f64 = 32_000.0;
const MAX_ANCESTOR_DEPTH: usize = 16;

// Official UI Automation control type ids (verified against the windows crate bindings in tests).
const CONTROL_BUTTON: i32 = 50_000;
const CONTROL_CHECKBOX: i32 = 50_002;
const CONTROL_COMBOBOX: i32 = 50_003;
const CONTROL_EDIT: i32 = 50_004;
const CONTROL_HYPERLINK: i32 = 50_005;
const CONTROL_LISTITEM: i32 = 50_007;
const CONTROL_LIST: i32 = 50_008;
const CONTROL_MENUITEM: i32 = 50_011;
const CONTROL_RADIOBUTTON: i32 = 50_013;
const CONTROL_SLIDER: i32 = 50_015;
const CONTROL_SPINNER: i32 = 50_016;
const CONTROL_TABITEM: i32 = 50_019;
const CONTROL_TEXT: i32 = 50_020;
const CONTROL_TREE: i32 = 50_023;
const CONTROL_TREEITEM: i32 = 50_024;
const CONTROL_GROUP: i32 = 50_026;
const CONTROL_DATAGRID: i32 = 50_028;
const CONTROL_DATAITEM: i32 = 50_029;
const CONTROL_DOCUMENT: i32 = 50_030;
const CONTROL_SPLITBUTTON: i32 = 50_031;
const CONTROL_PANE: i32 = 50_033;
const CONTROL_HEADER: i32 = 50_034;
const CONTROL_HEADERITEM: i32 = 50_035;
const CONTROL_TABLE: i32 = 50_036;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SelectionFailure {
    /// Window ownership, class, parent, live client rectangle or scale did not re-verify.
    PermitInvalid,
    /// Another explicit read is still in flight.
    Busy,
    /// UI Automation, the document or its text pattern is unavailable / timed out.
    Unavailable,
    /// No selection, a degenerate range or only whitespace.
    NoSelection,
    /// More than one selection segment was reported.
    MultipleRanges,
    /// Bounding rectangles were empty, too many, non-finite, non-positive or outside the client.
    BoundsInvalid,
    /// The enclosing element is not ordinary visible text.
    NotPlainText,
    /// The selection sits in a password, input or editable control.
    SensitiveField,
    /// The ancestor metadata did not lead to the verified document element.
    ForeignDocument,
    /// The selected text exceeds [`SELECTION_TEXT_MAX_UTF16`].
    TooLong,
    /// Control or invisible formatting characters were present.
    UnsafeText,
    /// Conservative secret-like content match (account, contact, token, credential).
    SensitiveText,
}

impl SelectionFailure {
    pub const ALL: [Self; 12] = [
        Self::PermitInvalid,
        Self::Busy,
        Self::Unavailable,
        Self::NoSelection,
        Self::MultipleRanges,
        Self::BoundsInvalid,
        Self::NotPlainText,
        Self::SensitiveField,
        Self::ForeignDocument,
        Self::TooLong,
        Self::UnsafeText,
        Self::SensitiveText,
    ];

    /// Stable machine code for a future native command result. Never includes selected content.
    pub const fn code(self) -> &'static str {
        match self {
            Self::PermitInvalid => "permit_invalid",
            Self::Busy => "busy",
            Self::Unavailable => "unavailable",
            Self::NoSelection => "no_selection",
            Self::MultipleRanges => "multiple_ranges",
            Self::BoundsInvalid => "bounds_invalid",
            Self::NotPlainText => "not_plain_text",
            Self::SensitiveField => "sensitive_field",
            Self::ForeignDocument => "foreign_document",
            Self::TooLong => "too_long",
            Self::UnsafeText => "unsafe_text",
            Self::SensitiveText => "sensitive_text",
        }
    }

    /// Honest user-facing copy. Static strings only, so rejected text can never leak back.
    pub const fn message(self) -> &'static str {
        match self {
            Self::PermitInvalid => "当前浏览区域校验失败，未读取选区。",
            Self::Busy => "已有一次选区读取正在进行，请稍候再试。",
            Self::Unavailable => "暂时无法读取网页选区，请确认本机页面可见后重试。",
            Self::NoSelection => "未检测到普通文字选区，请先在页面中用鼠标拖选文字。",
            Self::MultipleRanges => "检测到多处选区，请只选择一段连续文字。",
            Self::BoundsInvalid => "选区不在当前可见网页区域内，未读取文字。",
            Self::NotPlainText => "当前选区不是普通可见文字，未读取。",
            Self::SensitiveField => "当前选区位于输入或敏感字段内，未读取。",
            Self::ForeignDocument => "无法确认选区属于当前网页文档，未读取。",
            Self::TooLong => "选区文字超过 300 个字符，请缩短后重试。",
            Self::UnsafeText => "选区包含不可见或控制字符，未读取。",
            Self::SensitiveText => "选区可能包含账号、联系方式或令牌等敏感信息，未读取。",
        }
    }
}

/// Inclusive-exclusive physical screen rectangle (top-left origin, right/bottom excluded).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScreenRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl ScreenRect {
    pub fn new(left: i32, top: i32, right: i32, bottom: i32) -> Option<Self> {
        let rect = Self { left, top, right, bottom };
        rect.valid().then_some(rect)
    }

    pub fn valid(self) -> bool {
        if self.left < -MAX_SCREEN_COORDINATE
            || self.top < -MAX_SCREEN_COORDINATE
            || self.right > MAX_SCREEN_COORDINATE
            || self.bottom > MAX_SCREEN_COORDINATE
        {
            return false;
        }
        let width = i64::from(self.right) - i64::from(self.left);
        let height = i64::from(self.bottom) - i64::from(self.top);
        (1..=i64::from(MAX_CLIENT_EDGE)).contains(&width)
            && (1..=i64::from(MAX_CLIENT_EDGE)).contains(&height)
    }

    pub fn contains_rect(self, other: Self) -> bool {
        other.left >= self.left
            && other.top >= self.top
            && other.right <= self.right
            && other.bottom <= self.bottom
    }

    pub fn contains_f64(self, left: f64, top: f64, right: f64, bottom: f64) -> bool {
        left >= f64::from(self.left)
            && top >= f64::from(self.top)
            && right <= f64::from(self.right)
            && bottom <= f64::from(self.bottom)
    }
}

/// Read-only live window facts, supplied by Win32 in production and by a fake in tests.
pub trait WindowProbe {
    fn is_window(&mut self, hwnd: usize) -> bool;
    fn parent(&mut self, hwnd: usize) -> usize;
    fn process_id(&mut self, hwnd: usize) -> u32;
    fn class_name(&mut self, hwnd: usize) -> Option<String>;
    fn client_rect_screen(&mut self, hwnd: usize) -> Option<ScreenRect>;
    fn current_process_id(&mut self) -> u32;
}

/// Everything the trusted main thread must establish before one explicit read.
///
/// `host_client_rect` is the workbench host window client rectangle in physical screen pixels,
/// `guest_client_rect` is the exact `WRY_WEBVIEW` child client rectangle in physical screen
/// pixels, and `scale` is physical pixels per workbench logical CSS pixel. None of these values
/// may originate from the renderer or from the page.
#[derive(Clone, Debug, PartialEq)]
pub struct SelectionPermit {
    pub parent_hwnd: usize,
    pub child_hwnd: usize,
    pub owner_pid: u32,
    pub host_client_rect: ScreenRect,
    pub guest_client_rect: ScreenRect,
    pub scale: f64,
}

/// Only constructible through [`verify_permit`]; the reader accepts nothing unchecked.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct VerifiedPermit {
    parent_hwnd: usize,
    child_hwnd: usize,
    host_client_rect: ScreenRect,
    guest_client_rect: ScreenRect,
    scale: f64,
}

impl VerifiedPermit {
    pub fn parent_hwnd(&self) -> usize {
        self.parent_hwnd
    }

    pub fn child_hwnd(&self) -> usize {
        self.child_hwnd
    }

    pub fn host_client_rect(&self) -> ScreenRect {
        self.host_client_rect
    }

    pub fn guest_client_rect(&self) -> ScreenRect {
        self.guest_client_rect
    }

    pub fn scale(&self) -> f64 {
        self.scale
    }
}

/// Re-checks every ownership claim against live, read-only window queries. No enumeration and no
/// guessing: only the two exact handles named by the trusted host may be inspected.
pub fn verify_permit(
    permit: &SelectionPermit,
    probe: &mut impl WindowProbe,
) -> Result<VerifiedPermit, SelectionFailure> {
    if permit.parent_hwnd == 0 || permit.child_hwnd == 0 || permit.parent_hwnd == permit.child_hwnd {
        return Err(SelectionFailure::PermitInvalid);
    }
    let own_pid = probe.current_process_id();
    if own_pid == 0 || permit.owner_pid == 0 || permit.owner_pid != own_pid {
        return Err(SelectionFailure::PermitInvalid);
    }
    if !probe.is_window(permit.parent_hwnd) || !probe.is_window(permit.child_hwnd) {
        return Err(SelectionFailure::PermitInvalid);
    }
    if probe.parent(permit.child_hwnd) != permit.parent_hwnd {
        return Err(SelectionFailure::PermitInvalid);
    }
    // The host must be the top-level workbench window, never a nested or unrelated child window.
    if probe.parent(permit.parent_hwnd) != 0 {
        return Err(SelectionFailure::PermitInvalid);
    }
    if probe.process_id(permit.parent_hwnd) != permit.owner_pid
        || probe.process_id(permit.child_hwnd) != permit.owner_pid
    {
        return Err(SelectionFailure::PermitInvalid);
    }
    if probe.class_name(permit.child_hwnd).as_deref() != Some(GUEST_CLASS) {
        return Err(SelectionFailure::PermitInvalid);
    }
    if !permit.host_client_rect.valid() || !permit.guest_client_rect.valid() {
        return Err(SelectionFailure::PermitInvalid);
    }
    if !permit.host_client_rect.contains_rect(permit.guest_client_rect) {
        return Err(SelectionFailure::PermitInvalid);
    }
    if !permit.scale.is_finite() || !(MIN_UI_SCALE..=MAX_UI_SCALE).contains(&permit.scale) {
        return Err(SelectionFailure::PermitInvalid);
    }
    let host_w = f64::from(permit.host_client_rect.right - permit.host_client_rect.left);
    let host_h = f64::from(permit.host_client_rect.bottom - permit.host_client_rect.top);
    let guest_w = f64::from(permit.guest_client_rect.right - permit.guest_client_rect.left);
    let guest_h = f64::from(permit.guest_client_rect.bottom - permit.guest_client_rect.top);
    for logical in [host_w / permit.scale, host_h / permit.scale, guest_w / permit.scale, guest_h / permit.scale] {
        if !(1.0..=MAX_LOGICAL_EDGE).contains(&logical) {
            return Err(SelectionFailure::PermitInvalid);
        }
    }
    // The live client rectangles must still be byte-for-byte what the host measured.
    if probe.client_rect_screen(permit.child_hwnd) != Some(permit.guest_client_rect) {
        return Err(SelectionFailure::PermitInvalid);
    }
    if probe.client_rect_screen(permit.parent_hwnd) != Some(permit.host_client_rect) {
        return Err(SelectionFailure::PermitInvalid);
    }
    Ok(VerifiedPermit {
        parent_hwnd: permit.parent_hwnd,
        child_hwnd: permit.child_hwnd,
        host_client_rect: permit.host_client_rect,
        guest_client_rect: permit.guest_client_rect,
        scale: permit.scale,
    })
}

/// One physical screen bounding rectangle exactly as UI Automation reported it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PhysicalRect {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

impl PhysicalRect {
    pub fn right(self) -> f64 {
        self.left + self.width
    }

    pub fn bottom(self) -> f64 {
        self.top + self.height
    }

    pub fn finite_positive(self) -> bool {
        self.left.is_finite()
            && self.top.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.right().is_finite()
            && self.bottom().is_finite()
            && self.width > 0.0
            && self.height > 0.0
    }
}

/// Anchor rectangle converted to workbench logical CSS pixels (viewport relative).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LogicalRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[allow(dead_code)]
impl LogicalRect {
    pub fn width(self) -> i32 {
        self.right - self.left
    }

    pub fn height(self) -> i32 {
        self.bottom - self.top
    }

    pub fn valid(self) -> bool {
        self.left >= 0
            && self.top >= 0
            && self.right > self.left
            && self.bottom > self.top
            && self.right <= MAX_LOGICAL_EDGE as i32
            && self.bottom <= MAX_LOGICAL_EDGE as i32
    }
}

/// Bounding box around every line rectangle of the one selection (for anchor placement).
pub fn union_rects(rects: &[LogicalRect]) -> Option<LogicalRect> {
    let first = rects.first()?;
    let mut out = *first;
    for rect in &rects[1..] {
        out.left = out.left.min(rect.left);
        out.top = out.top.min(rect.top);
        out.right = out.right.max(rect.right);
        out.bottom = out.bottom.max(rect.bottom);
    }
    out.valid().then_some(out)
}

/// Parses the flat `[left, top, width, height, ...]` double array returned by UI Automation.
/// Exactly 1..=[`MAX_SELECTION_RECTS`] finite, positive rectangles are accepted.
pub fn parse_bounding_rectangles(values: &[f64]) -> Result<Vec<PhysicalRect>, SelectionFailure> {
    if values.is_empty() || values.len() % 4 != 0 {
        return Err(SelectionFailure::BoundsInvalid);
    }
    let count = values.len() / 4;
    if count == 0 || count > MAX_SELECTION_RECTS {
        return Err(SelectionFailure::BoundsInvalid);
    }
    let mut rects = Vec::with_capacity(count);
    for chunk in values.chunks_exact(4) {
        let rect = PhysicalRect {
            left: chunk[0],
            top: chunk[1],
            width: chunk[2],
            height: chunk[3],
        };
        if !rect.finite_positive() {
            return Err(SelectionFailure::BoundsInvalid);
        }
        rects.push(rect);
    }
    Ok(rects)
}

/// Validates bounds before any text is fetched: every rectangle must lie completely inside the
/// verified client rectangle. This is the gate the reader applies before calling `GetText`.
pub fn validate_physical_rects(
    values: &[f64],
    permit: &VerifiedPermit,
) -> Result<Vec<PhysicalRect>, SelectionFailure> {
    let rects = parse_bounding_rectangles(values)?;
    let guest = permit.guest_client_rect();
    for rect in &rects {
        if !guest.contains_f64(rect.left, rect.top, rect.right(), rect.bottom()) {
            return Err(SelectionFailure::BoundsInvalid);
        }
    }
    Ok(rects)
}

/// Converts validated physical rectangles to workbench logical CSS rectangles. Rounding is
/// outward (`floor` near edge, `ceil` far edge) so the anchor never shrinks and a comment panel
/// placed relative to it cannot cover the selected text.
pub fn convert_rects(
    rects: &[PhysicalRect],
    permit: &VerifiedPermit,
) -> Result<Vec<LogicalRect>, SelectionFailure> {
    if rects.is_empty() || rects.len() > MAX_SELECTION_RECTS {
        return Err(SelectionFailure::BoundsInvalid);
    }
    let host = permit.host_client_rect();
    let guest = permit.guest_client_rect();
    let scale = permit.scale;
    if !scale.is_finite() || scale <= 0.0 {
        return Err(SelectionFailure::PermitInvalid);
    }
    let mut out = Vec::with_capacity(rects.len());
    for rect in rects {
        if !rect.finite_positive() {
            return Err(SelectionFailure::BoundsInvalid);
        }
        if !guest.contains_f64(rect.left, rect.top, rect.right(), rect.bottom()) {
            return Err(SelectionFailure::BoundsInvalid);
        }
        let left = ((rect.left - f64::from(host.left)) / scale).floor();
        let top = ((rect.top - f64::from(host.top)) / scale).floor();
        let right = ((rect.right() - f64::from(host.left)) / scale).ceil();
        let bottom = ((rect.bottom() - f64::from(host.top)) / scale).ceil();
        if !(0.0..=MAX_LOGICAL_EDGE).contains(&left)
            || !(0.0..=MAX_LOGICAL_EDGE).contains(&top)
            || !(1.0..=MAX_LOGICAL_EDGE).contains(&right)
            || !(1.0..=MAX_LOGICAL_EDGE).contains(&bottom)
        {
            return Err(SelectionFailure::BoundsInvalid);
        }
        let logical = LogicalRect {
            left: left as i32,
            top: top as i32,
            right: right as i32,
            bottom: bottom as i32,
        };
        if !logical.valid() {
            return Err(SelectionFailure::BoundsInvalid);
        }
        out.push(logical);
    }
    Ok(out)
}

/// Maps the number of ranges returned by `IUIAutomationTextPattern::GetSelection`.
pub fn selection_count_outcome(count: i32) -> Result<(), SelectionFailure> {
    if count < 0 {
        Err(SelectionFailure::Unavailable)
    } else if count == 0 {
        Err(SelectionFailure::NoSelection)
    } else if count == 1 {
        Ok(())
    } else {
        Err(SelectionFailure::MultipleRanges)
    }
}

/// Maps `IUIAutomationTextRange::CompareEndpoints(start, range, end)`: only a strictly positive
/// span (start before end) is a real selection; equal or reversed endpoints are degenerate.
pub fn range_endpoint_outcome(compare: i32) -> Result<(), SelectionFailure> {
    if compare < 0 {
        Ok(())
    } else {
        Err(SelectionFailure::NoSelection)
    }
}

/// Maps `IUIAutomationTextPattern::SupportedTextSelection`: 0 means the provider offers none.
pub fn supported_text_selection_outcome(supported: i32) -> Result<(), SelectionFailure> {
    if supported == 0 {
        Err(SelectionFailure::NoSelection)
    } else {
        Ok(())
    }
}

/// Metadata inspected for the enclosing element and each ancestor. Never includes names or values.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ElementMeta {
    pub control_type: i32,
    pub is_password: bool,
    pub is_offscreen: bool,
}

fn is_input_or_editable_control(control_type: i32) -> bool {
    matches!(
        control_type,
        CONTROL_EDIT
            | CONTROL_COMBOBOX
            | CONTROL_CHECKBOX
            | CONTROL_RADIOBUTTON
            | CONTROL_SLIDER
            | CONTROL_SPINNER
            | CONTROL_BUTTON
            | CONTROL_SPLITBUTTON
            | CONTROL_MENUITEM
            | CONTROL_TABITEM
    )
}

fn is_allowed_ancestor_control(control_type: i32) -> bool {
    matches!(
        control_type,
        CONTROL_TEXT
            | CONTROL_HYPERLINK
            | CONTROL_LISTITEM
            | CONTROL_LIST
            | CONTROL_TREE
            | CONTROL_TREEITEM
            | CONTROL_GROUP
            | CONTROL_DATAGRID
            | CONTROL_DATAITEM
            | CONTROL_PANE
            | CONTROL_HEADER
            | CONTROL_HEADERITEM
            | CONTROL_TABLE
    )
}

/// Validates the metadata-only chain from the enclosing element up to the verified document.
/// The final ancestor must be the exact document element matched by runtime identity.
pub fn validate_enclosing_chain(
    enclosing: ElementMeta,
    ancestors: &[ElementMeta],
    reached_verified_document: bool,
) -> Result<(), SelectionFailure> {
    if enclosing.is_password || is_input_or_editable_control(enclosing.control_type) {
        return Err(SelectionFailure::SensitiveField);
    }
    if enclosing.is_offscreen {
        return Err(SelectionFailure::NotPlainText);
    }
    if enclosing.control_type != CONTROL_TEXT {
        return Err(SelectionFailure::NotPlainText);
    }
    if !reached_verified_document || ancestors.is_empty() || ancestors.len() > MAX_ANCESTOR_DEPTH {
        return Err(SelectionFailure::ForeignDocument);
    }
    let last = ancestors.len() - 1;
    for (index, step) in ancestors.iter().enumerate() {
        if step.is_password || is_input_or_editable_control(step.control_type) {
            return Err(SelectionFailure::SensitiveField);
        }
        if index == last {
            if step.control_type != CONTROL_DOCUMENT {
                return Err(SelectionFailure::ForeignDocument);
            }
        } else if step.control_type == CONTROL_DOCUMENT || !is_allowed_ancestor_control(step.control_type) {
            return Err(SelectionFailure::ForeignDocument);
        }
    }
    Ok(())
}

fn is_invisible_format(ch: char) -> bool {
    matches!(
        ch as u32,
        0x00AD
            | 0x061C
            | 0x180E
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x206F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
            | 0xE0000..=0xE007F
    )
}

/// Normalizes and conservatively filters one selected text segment.
///
/// Length is checked in UTF-16 units (matching the renderer and the native `GetText(N+1)` scan).
/// `\r\n`/`\r` become `\n`; tabs and newlines are allowed; every other control or invisible
/// formatting character is rejected. Leading/trailing whitespace is trimmed; empty text is
/// `NoSelection`. Secret-like content is rejected conservatively without echoing it.
pub fn normalize_selection_text(raw: &str) -> Result<String, SelectionFailure> {
    if raw.is_empty() {
        return Err(SelectionFailure::NoSelection);
    }
    if raw.encode_utf16().count() > SELECTION_TEXT_MAX_UTF16 {
        return Err(SelectionFailure::TooLong);
    }
    let mut normalized = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                normalized.push('\n');
            }
            '\n' | '\t' => normalized.push(ch),
            ch if ch.is_control() || is_invisible_format(ch) => return Err(SelectionFailure::UnsafeText),
            ch => normalized.push(ch),
        }
    }
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Err(SelectionFailure::NoSelection);
    }
    if trimmed.encode_utf16().count() > SELECTION_TEXT_MAX_UTF16 {
        return Err(SelectionFailure::TooLong);
    }
    if looks_sensitive(trimmed) {
        return Err(SelectionFailure::SensitiveText);
    }
    Ok(trimmed.to_owned())
}

fn looks_sensitive(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.contains("-----begin") && lower.contains("private key") {
        return true;
    }
    if lower.contains("bearer ") {
        return true;
    }
    if contains_email(&lower) {
        return true;
    }
    if contains_long_digit_run(text) {
        return true;
    }
    if contains_token_like(&lower) {
        return true;
    }
    if contains_url_with_query(&lower) {
        return true;
    }
    contains_keyword_assignment(&lower)
}

fn is_email_local(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'%' | b'+' | b'-')
}

fn is_domain_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'.'
}

fn contains_email(text: &str) -> bool {
    let bytes = text.as_bytes();
    for (at, byte) in bytes.iter().enumerate() {
        if *byte != b'@' {
            continue;
        }
        let mut start = at;
        while start > 0 && is_email_local(bytes[start - 1]) {
            start -= 1;
        }
        let local = &bytes[start..at];
        if local.is_empty()
            || local.len() > 64
            || !local.iter().any(u8::is_ascii_alphanumeric)
            || local.first() == Some(&b'.')
            || local.last() == Some(&b'.')
        {
            continue;
        }
        let mut end = at + 1;
        while end < bytes.len() && is_domain_byte(bytes[end]) {
            end += 1;
        }
        let mut domain = &bytes[at + 1..end];
        while matches!(domain.last(), Some(b'.') | Some(b'-')) {
            domain = &domain[..domain.len() - 1];
        }
        if domain.is_empty() || domain.len() > 253 {
            continue;
        }
        let labels: Vec<&[u8]> = domain.split(|b| *b == b'.').collect();
        if labels.len() < 2 {
            continue;
        }
        let tld = labels[labels.len() - 1];
        if tld.len() < 2 || !tld.iter().all(u8::is_ascii_alphabetic) {
            continue;
        }
        let labels_ok = labels.iter().all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label.first() != Some(&b'-')
                && label.last() != Some(&b'-')
                && label.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        });
        if labels_ok {
            return true;
        }
    }
    false
}

/// Eleven or more digits linked only by common phone/card separators (spaces, dashes, dots,
/// underscores, parentheses, plus). Ordinary dates and short decimals stay below this threshold.
fn contains_long_digit_run(text: &str) -> bool {
    let mut digits = 0u32;
    for ch in text.chars() {
        if ch.is_ascii_digit() {
            digits += 1;
            if digits >= 11 {
                return true;
            }
        } else if !(digits > 0 && matches!(ch, ' ' | '\t' | '-' | '_' | '.' | '(' | ')' | '+')) {
            digits = 0;
        }
    }
    false
}

fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'+' | b'/' | b'=')
}

fn contains_token_like(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut start = 0;
    while start < bytes.len() {
        if !is_token_byte(bytes[start]) {
            start += 1;
            continue;
        }
        let mut end = start;
        while end < bytes.len() && is_token_byte(bytes[end]) {
            end += 1;
        }
        let run = &bytes[start..end];
        if run.len() >= 32
            && run.iter().any(u8::is_ascii_digit)
            && run.iter().any(u8::is_ascii_alphabetic)
        {
            return true;
        }
        let token = &lower[start..end];
        let prefixed = token.starts_with("sk-")
            || token.starts_with("pk-")
            || token.starts_with("ghp_")
            || token.starts_with("gho_")
            || token.starts_with("xoxb-")
            || token.starts_with("xoxp-")
            || token.starts_with("github_pat_")
            || token.starts_with("akia")
            || token.starts_with("aiza");
        if prefixed && token.len() >= 10 {
            return true;
        }
        if token.starts_with("eyj") && token.len() >= 20 {
            return true;
        }
        start = end;
    }
    false
}

/// A selected URL that carries a query or fragment could smuggle tokens or private path data
/// into the chat draft, so it is rejected conservatively.
fn contains_url_with_query(lower: &str) -> bool {
    for scheme in ["http://", "https://"] {
        let mut offset = 0usize;
        while offset < lower.len() {
            let Some(found) = lower[offset..].find(scheme) else {
                break;
            };
            let start = offset + found + scheme.len();
            let tail = &lower[start..];
            let end = tail
                .find(|ch: char| ch.is_whitespace() || matches!(ch, '<' | '>' | '"' | '\''))
                .unwrap_or(tail.len());
            let url = &tail[..end];
            if url.contains('?') || url.contains('#') {
                return true;
            }
            offset = start + end.max(1);
        }
    }
    false
}

const SECRET_KEYWORDS: [&str; 22] = [
    "password",
    "passwd",
    "passcode",
    "api key",
    "api_key",
    "apikey",
    "access token",
    "access key",
    "auth token",
    "api token",
    "secret key",
    "private key",
    "tokens",
    "token",
    "secret",
    "密码",
    "口令",
    "验证码",
    "密钥",
    "私钥",
    "银行卡",
    "身份证",
];

/// Rejects an explicit `keyword: value` / `密码：xxx` / `验证码是xxx` assignment only; prose that
/// merely mentions the word without a separator and payload is allowed.
fn contains_keyword_assignment(lower: &str) -> bool {
    for keyword in SECRET_KEYWORDS {
        let mut offset = 0usize;
        while offset < lower.len() {
            let Some(found) = lower[offset..].find(keyword) else {
                break;
            };
            let after_index = offset + found + keyword.len();
            let after = &lower[after_index..];
            let trimmed = after.trim_start();
            if let Some(first) = trimmed.chars().next() {
                if matches!(first, ':' | '=' | '：' | '＝' | '是' | '为') {
                    let payload = trimmed[first.len_utf8()..].trim_start();
                    let token_len = payload
                        .chars()
                        .take_while(|ch| !ch.is_whitespace() && !matches!(ch, '，' | '。' | ',' | '；' | ';'))
                        .count();
                    if (3..=128).contains(&token_len) {
                        return true;
                    }
                }
            }
            offset = after_index;
        }
    }
    false
}

/// The single validated selection returned to the trusted host. Holds nothing else.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SelectionQuote {
    text: String,
    rects: Vec<LogicalRect>,
}

impl SelectionQuote {
    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn rects(&self) -> &[LogicalRect] {
        &self.rects
    }

    pub fn anchor(&self) -> Option<LogicalRect> {
        union_rects(&self.rects)
    }

    pub fn text_len_utf16(&self) -> usize {
        self.text.encode_utf16().count()
    }
}

/// Assembles a quote from already-parsed rectangles and the single bounded text result.
pub fn build_quote(
    rects: &[PhysicalRect],
    raw_text: &str,
    permit: &VerifiedPermit,
) -> Result<SelectionQuote, SelectionFailure> {
    if rects.is_empty() || rects.len() > MAX_SELECTION_RECTS {
        return Err(SelectionFailure::BoundsInvalid);
    }
    let text = normalize_selection_text(raw_text)?;
    let logical = convert_rects(rects, permit)?;
    Ok(SelectionQuote { text, rects: logical })
}

static READ_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

/// Releases the single-flight slot on every exit path, including a detached timed-out worker.
struct InFlightGuard {
    slot: &'static AtomicBool,
}

impl InFlightGuard {
    fn try_acquire(slot: &'static AtomicBool) -> Option<Self> {
        slot.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self { slot })
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.slot.store(false, Ordering::Release);
    }
}

/// Reads the one real user selection from the verified guest child. Exactly one read may be in
/// flight; the UIA work happens on a fresh bounded MTA worker thread and the caller waits at most
/// [`SELECTION_READ_WAIT_MS`] before failing closed. Nothing is sent to a model or persisted.
/// One-shot wire result returned only for an explicit `read_selection` op. Text and rectangles are
/// never cached in the polled snapshot state; failures carry static copy only.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionOutcome {
    pub ok: bool,
    pub reason: String,
    pub message: String,
    pub text: String,
    pub rects: Vec<[i32; 4]>,
    pub tab: u8,
    pub devtools_epoch: u64,
}

impl SelectionOutcome {
    pub fn success(quote: SelectionQuote, tab: u8, devtools_epoch: u64) -> Self {
        Self {
            ok: true,
            reason: String::new(),
            message: String::new(),
            text: quote.text().to_owned(),
            rects: quote
                .rects()
                .iter()
                .map(|rect| [rect.left, rect.top, rect.right, rect.bottom])
                .collect(),
            tab,
            devtools_epoch,
        }
    }

    pub fn failure(failure: SelectionFailure, tab: u8, devtools_epoch: u64) -> Self {
        Self {
            ok: false,
            reason: failure.code().to_owned(),
            message: failure.message().to_owned(),
            text: String::new(),
            rects: Vec::new(),
            tab,
            devtools_epoch,
        }
    }
}

pub fn read_selection(permit: SelectionPermit) -> Result<SelectionQuote, SelectionFailure> {
    let Some(guard) = InFlightGuard::try_acquire(&READ_IN_FLIGHT) else {
        return Err(SelectionFailure::Busy);
    };
    let (sender, receiver) = std::sync::mpsc::channel();
    let spawned = std::thread::Builder::new()
        .name("opensilk-s9b-selection".to_owned())
        .spawn(move || {
            let _guard = guard;
            let result = read_selection_worker(permit);
            let _ = sender.send(result);
        });
    if spawned.is_err() {
        return Err(SelectionFailure::Unavailable);
    }
    match receiver.recv_timeout(std::time::Duration::from_millis(SELECTION_READ_WAIT_MS)) {
        Ok(result) => result,
        Err(_) => Err(SelectionFailure::Unavailable),
    }
}

#[cfg(windows)]
fn read_selection_worker(permit: SelectionPermit) -> Result<SelectionQuote, SelectionFailure> {
    win32::read_worker(permit)
}

#[cfg(not(windows))]
fn read_selection_worker(_permit: SelectionPermit) -> Result<SelectionQuote, SelectionFailure> {
    Err(SelectionFailure::Unavailable)
}

#[cfg(windows)]
mod win32 {
    use super::*;
    use std::ffi::c_void;
    use windows::Win32::Foundation::{HWND, POINT, RECT};
    use windows::Win32::Graphics::Gdi::ClientToScreen;
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT, COINIT_DISABLE_OLE1DDE, COINIT_MULTITHREADED, CoCreateInstance,
        CoInitializeEx, CoUninitialize, SAFEARRAY,
    };
    use windows::Win32::System::Ole::{
        SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetDim, SafeArrayGetLBound, SafeArrayGetUBound,
        SafeArrayUnaccessData,
    };
    use windows::Win32::System::Variant::{VARIANT, VT_I4};
    use windows::Win32::UI::Accessibility::{
        CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationElement, IUIAutomationTextPattern,
        IUIAutomationTreeWalker, TextPatternRangeEndpoint_End, TextPatternRangeEndpoint_Start,
        TreeScope_Descendants, UIA_ControlTypePropertyId, UIA_DocumentControlTypeId, UIA_TextPatternId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetClientRect, GetParent, GetWindowThreadProcessId, IsWindow,
    };
    use windows::core::Interface;

    struct WinProbe;

    fn hwnd_from(raw: usize) -> HWND {
        HWND(raw as *mut c_void)
    }

    impl WindowProbe for WinProbe {
        fn is_window(&mut self, hwnd: usize) -> bool {
            hwnd != 0 && unsafe { IsWindow(Some(hwnd_from(hwnd))) }.as_bool()
        }

        fn parent(&mut self, hwnd: usize) -> usize {
            if hwnd == 0 {
                return 0;
            }
            unsafe { GetParent(hwnd_from(hwnd)) }
                .map_or(0, |parent| parent.0 as usize)
        }

        fn process_id(&mut self, hwnd: usize) -> u32 {
            if hwnd == 0 {
                return 0;
            }
            let mut pid = 0u32;
            unsafe {
                GetWindowThreadProcessId(hwnd_from(hwnd), Some(&mut pid));
            }
            pid
        }

        fn class_name(&mut self, hwnd: usize) -> Option<String> {
            if hwnd == 0 {
                return None;
            }
            let mut buffer = [0u16; 64];
            let len = unsafe { GetClassNameW(hwnd_from(hwnd), &mut buffer) };
            if len <= 0 || len as usize >= buffer.len() {
                return None;
            }
            String::from_utf16(&buffer[..len as usize]).ok()
        }

        fn client_rect_screen(&mut self, hwnd: usize) -> Option<ScreenRect> {
            if hwnd == 0 {
                return None;
            }
            let window = hwnd_from(hwnd);
            let mut local = RECT::default();
            if unsafe { GetClientRect(window, &mut local) }.is_err() {
                return None;
            }
            let width = local.right.checked_sub(local.left)?;
            let height = local.bottom.checked_sub(local.top)?;
            if width <= 0 || height <= 0 {
                return None;
            }
            let mut origin = POINT { x: 0, y: 0 };
            if !unsafe { ClientToScreen(window, &mut origin) }.as_bool() {
                return None;
            }
            let right = origin.x.checked_add(width)?;
            let bottom = origin.y.checked_add(height)?;
            ScreenRect::new(origin.x, origin.y, right, bottom)
        }

        fn current_process_id(&mut self) -> u32 {
            std::process::id()
        }
    }

    struct ComInitialized;

    impl Drop for ComInitialized {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    fn variant_i4(value: i32) -> VARIANT {
        let mut variant = VARIANT::default();
        // VARIANT_0_0 (vt + lVal) is the generated VT_I4 layout used by CreatePropertyCondition.
        unsafe {
            let inner = &mut *variant.Anonymous.Anonymous;
            inner.vt = VT_I4;
            inner.Anonymous.lVal = value;
        }
        variant
    }

    /// Takes ownership of the raw SAFEARRAY returned by `GetBoundingRectangles` and copies at most
    /// `MAX_SELECTION_RECTS * 4` doubles out of it before destroying the array exactly once.
    fn take_double_safearray(raw: *mut SAFEARRAY) -> Result<Vec<f64>, SelectionFailure> {
        if raw.is_null() {
            return Err(SelectionFailure::BoundsInvalid);
        }
        let destroy = |ptr: *mut SAFEARRAY| {
            unsafe {
                let _ = SafeArrayDestroy(ptr);
            }
        };
        let (dims, element_size) = unsafe { ((*raw).cDims, (*raw).cbElements) };
        if dims != 1 || element_size != 8 || unsafe { SafeArrayGetDim(raw) } != 1 {
            destroy(raw);
            return Err(SelectionFailure::BoundsInvalid);
        }
        let lbound = match unsafe { SafeArrayGetLBound(raw, 1) } {
            Ok(value) => value,
            Err(_) => {
                destroy(raw);
                return Err(SelectionFailure::BoundsInvalid);
            }
        };
        let ubound = match unsafe { SafeArrayGetUBound(raw, 1) } {
            Ok(value) => value,
            Err(_) => {
                destroy(raw);
                return Err(SelectionFailure::BoundsInvalid);
            }
        };
        let total = i64::from(ubound) - i64::from(lbound) + 1;
        if total <= 0 || total % 4 != 0 || total / 4 > MAX_SELECTION_RECTS as i64 {
            destroy(raw);
            return Err(SelectionFailure::BoundsInvalid);
        }
        let mut data: *mut c_void = std::ptr::null_mut();
        if unsafe { SafeArrayAccessData(raw, &mut data) }.is_err() || data.is_null() {
            destroy(raw);
            return Err(SelectionFailure::BoundsInvalid);
        }
        let count = total as usize;
        let values = unsafe { std::slice::from_raw_parts(data.cast::<f64>(), count) }.to_vec();
        unsafe {
            let _ = SafeArrayUnaccessData(raw);
        }
        destroy(raw);
        Ok(values)
    }

    fn enclosing_meta(element: &IUIAutomationElement) -> Result<ElementMeta, SelectionFailure> {
        let control_type = unsafe { element.CurrentControlType() }
            .map_err(|_| SelectionFailure::Unavailable)?
            .0;
        let is_password = unsafe { element.CurrentIsPassword() }
            .map_err(|_| SelectionFailure::Unavailable)?
            .as_bool();
        let is_offscreen = unsafe { element.CurrentIsOffscreen() }
            .map_err(|_| SelectionFailure::Unavailable)?
            .as_bool();
        Ok(ElementMeta {
            control_type,
            is_password,
            is_offscreen,
        })
    }

    fn ancestor_meta(element: &IUIAutomationElement) -> Result<ElementMeta, SelectionFailure> {
        let control_type = unsafe { element.CurrentControlType() }
            .map_err(|_| SelectionFailure::Unavailable)?
            .0;
        let is_password = unsafe { element.CurrentIsPassword() }
            .map_err(|_| SelectionFailure::Unavailable)?
            .as_bool();
        Ok(ElementMeta {
            control_type,
            is_password,
            is_offscreen: false,
        })
    }

    /// Walks parent metadata only (never names, values or siblings) until the runtime identity
    /// matches the verified document element or the bounded depth runs out.
    fn ancestor_chain(
        automation: &IUIAutomation,
        walker: &IUIAutomationTreeWalker,
        enclosing: &IUIAutomationElement,
        document: &IUIAutomationElement,
    ) -> Result<(Vec<ElementMeta>, bool), SelectionFailure> {
        let mut steps = Vec::new();
        let mut current = enclosing.clone();
        for _ in 0..MAX_ANCESTOR_DEPTH {
            let parent = match unsafe { walker.GetParentElement(&current) } {
                Ok(parent) => parent,
                Err(_) => break,
            };
            let meta = ancestor_meta(&parent)?;
            let is_document = unsafe { automation.CompareElements(&parent, document) }
                .map(|same| same.as_bool())
                .unwrap_or(false);
            steps.push(meta);
            if is_document {
                return Ok((steps, true));
            }
            current = parent;
        }
        Ok((steps, false))
    }

    fn read_verified(permit: &VerifiedPermit) -> Result<SelectionQuote, SelectionFailure> {
        let init = unsafe {
            CoInitializeEx(
                None,
                COINIT(COINIT_MULTITHREADED.0 | COINIT_DISABLE_OLE1DDE.0),
            )
        };
        if init.is_err() {
            return Err(SelectionFailure::Unavailable);
        }
        let _com = ComInitialized;

        let automation: IUIAutomation =
            unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }
                .map_err(|_| SelectionFailure::Unavailable)?;
        let automation2: IUIAutomation2 = automation.cast().map_err(|_| SelectionFailure::Unavailable)?;
        unsafe {
            automation2
                .SetConnectionTimeout(UIA_CONNECTION_TIMEOUT_MS)
                .map_err(|_| SelectionFailure::Unavailable)?;
            automation2
                .SetTransactionTimeout(UIA_TRANSACTION_TIMEOUT_MS)
                .map_err(|_| SelectionFailure::Unavailable)?;
            // Client-side setting only: the reader must never move keyboard focus anywhere.
            let _ = automation2.SetAutoSetFocus(false);
        }

        let guest = unsafe { automation.ElementFromHandle(hwnd_from(permit.child_hwnd())) }
            .map_err(|_| SelectionFailure::Unavailable)?;
        let document_variant = variant_i4(UIA_DocumentControlTypeId.0);
        let document_condition = unsafe {
            automation.CreatePropertyCondition(UIA_ControlTypePropertyId, &document_variant)
        }
        .map_err(|_| SelectionFailure::Unavailable)?;
        let document = unsafe { guest.FindFirst(TreeScope_Descendants, &document_condition) }
            .map_err(|_| SelectionFailure::Unavailable)?;

        let pattern: IUIAutomationTextPattern =
            unsafe { document.GetCurrentPatternAs(UIA_TextPatternId) }
                .map_err(|_| SelectionFailure::Unavailable)?;
        let supported = unsafe { pattern.SupportedTextSelection() }
            .map_err(|_| SelectionFailure::Unavailable)?;
        supported_text_selection_outcome(supported.0)?;

        let selection = unsafe { pattern.GetSelection() }.map_err(|_| SelectionFailure::Unavailable)?;
        let count = unsafe { selection.Length() }.map_err(|_| SelectionFailure::Unavailable)?;
        selection_count_outcome(count)?;
        let range = unsafe { selection.GetElement(0) }.map_err(|_| SelectionFailure::Unavailable)?;
        let endpoints = unsafe {
            range.CompareEndpoints(
                TextPatternRangeEndpoint_Start,
                &range,
                TextPatternRangeEndpoint_End,
            )
        }
        .map_err(|_| SelectionFailure::Unavailable)?;
        range_endpoint_outcome(endpoints)?;

        // Bounds are validated against the live verified client BEFORE any text is fetched.
        let raw_bounds = unsafe { range.GetBoundingRectangles() }.map_err(|_| SelectionFailure::Unavailable)?;
        let bounds_values = take_double_safearray(raw_bounds)?;
        let physical = validate_physical_rects(&bounds_values, permit)?;

        // Metadata-only checks: ordinary visible Text inside the exact verified Document, with no
        // password/input/editable/unknown ancestor between the text and the document.
        let enclosing = unsafe { range.GetEnclosingElement() }.map_err(|_| SelectionFailure::NotPlainText)?;
        let enclosing_meta = enclosing_meta(&enclosing)?;
        let walker = unsafe { automation.ControlViewWalker() }.map_err(|_| SelectionFailure::Unavailable)?;
        let (ancestors, reached) = ancestor_chain(&automation, &walker, &enclosing, &document)?;
        validate_enclosing_chain(enclosing_meta, &ancestors, reached)?;

        // One bounded read: N+1 units proves whether the range exceeds the cap without reading more.
        let raw_text = unsafe { range.GetText(SELECTION_READ_LIMIT_UTF16) }
            .map_err(|_| SelectionFailure::Unavailable)?;
        let wide: &[u16] = &raw_text;
        if wide.len() > SELECTION_TEXT_MAX_UTF16 {
            return Err(SelectionFailure::TooLong);
        }
        let decoded = String::from_utf16(wide).map_err(|_| SelectionFailure::UnsafeText)?;
        let text = normalize_selection_text(&decoded)?;
        let rects = convert_rects(&physical, permit)?;

        // Tail re-check: the exact child's live client rectangle must still match the permit.
        let mut probe = WinProbe;
        if probe.client_rect_screen(permit.child_hwnd()) != Some(permit.guest_client_rect()) {
            return Err(SelectionFailure::PermitInvalid);
        }
        Ok(SelectionQuote { text, rects })
    }

    pub(super) fn read_worker(permit: SelectionPermit) -> Result<SelectionQuote, SelectionFailure> {
        let mut probe = WinProbe;
        let verified = verify_permit(&permit, &mut probe)?;
        read_verified(&verified)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    const PARENT: usize = 0x1000;
    const CHILD: usize = 0x2000;
    const OWN_PID: u32 = 42;

    fn host_rect() -> ScreenRect {
        ScreenRect::new(100, 40, 1100, 840).expect("host rect")
    }

    fn guest_rect() -> ScreenRect {
        ScreenRect::new(220, 120, 1020, 720).expect("guest rect")
    }

    fn valid_permit() -> SelectionPermit {
        SelectionPermit {
            parent_hwnd: PARENT,
            child_hwnd: CHILD,
            owner_pid: OWN_PID,
            host_client_rect: host_rect(),
            guest_client_rect: guest_rect(),
            scale: 1.0,
        }
    }

    #[derive(Clone)]
    struct FakeProbe {
        windows: Vec<usize>,
        parents: HashMap<usize, usize>,
        pids: HashMap<usize, u32>,
        classes: HashMap<usize, Option<String>>,
        clients: HashMap<usize, Option<ScreenRect>>,
        own_pid: u32,
    }

    impl FakeProbe {
        fn valid() -> Self {
            let mut probe = Self {
                windows: vec![PARENT, CHILD],
                parents: HashMap::new(),
                pids: HashMap::new(),
                classes: HashMap::new(),
                clients: HashMap::new(),
                own_pid: OWN_PID,
            };
            probe.parents.insert(PARENT, 0);
            probe.parents.insert(CHILD, PARENT);
            probe.pids.insert(PARENT, OWN_PID);
            probe.pids.insert(CHILD, OWN_PID);
            probe.classes.insert(CHILD, Some(GUEST_CLASS.to_owned()));
            probe.clients.insert(PARENT, Some(host_rect()));
            probe.clients.insert(CHILD, Some(guest_rect()));
            probe
        }
    }

    impl WindowProbe for FakeProbe {
        fn is_window(&mut self, hwnd: usize) -> bool {
            self.windows.contains(&hwnd)
        }

        fn parent(&mut self, hwnd: usize) -> usize {
            self.parents.get(&hwnd).copied().unwrap_or(0)
        }

        fn process_id(&mut self, hwnd: usize) -> u32 {
            self.pids.get(&hwnd).copied().unwrap_or(0)
        }

        fn class_name(&mut self, hwnd: usize) -> Option<String> {
            self.classes.get(&hwnd).cloned().flatten()
        }

        fn client_rect_screen(&mut self, hwnd: usize) -> Option<ScreenRect> {
            self.clients.get(&hwnd).copied().flatten()
        }

        fn current_process_id(&mut self) -> u32 {
            self.own_pid
        }
    }

    fn verified(permit: &SelectionPermit) -> VerifiedPermit {
        let mut probe = FakeProbe::valid();
        verify_permit(permit, &mut probe).expect("valid permit")
    }

    fn meta(control_type: i32) -> ElementMeta {
        ElementMeta {
            control_type,
            is_password: false,
            is_offscreen: false,
        }
    }

    #[test]
    fn permit_verifies_only_the_exact_owned_top_level_wry_child() {
        let permit = valid_permit();
        let mut probe = FakeProbe::valid();
        let ok = verify_permit(&permit, &mut probe).expect("valid permit");
        assert_eq!(ok.child_hwnd(), CHILD);
        assert_eq!(ok.parent_hwnd(), PARENT);
        assert_eq!(ok.host_client_rect(), host_rect());
        assert_eq!(ok.guest_client_rect(), guest_rect());
        assert_eq!(ok.scale(), 1.0);

        for scale in [0.5, 1.0, 1.25, 1.5, 2.0, 3.0, 8.0] {
            let mut scaled = permit.clone();
            scaled.scale = scale;
            let guest_w = f64::from(guest_rect().right - guest_rect().left);
            let guest_h = f64::from(guest_rect().bottom - guest_rect().top);
            let mut probe = FakeProbe::valid();
            let result = verify_permit(&scaled, &mut probe);
            if guest_w / scale <= MAX_LOGICAL_EDGE && guest_h / scale <= MAX_LOGICAL_EDGE {
                assert!(result.is_ok(), "scale {scale} should verify");
            }
        }

        let mut zero_parent = permit.clone();
        zero_parent.parent_hwnd = 0;
        let mut zero_child = permit.clone();
        zero_child.child_hwnd = 0;
        let mut same = permit.clone();
        same.child_hwnd = same.parent_hwnd;
        let mut zero_pid = permit.clone();
        zero_pid.owner_pid = 0;
        let mut wrong_pid = permit.clone();
        wrong_pid.owner_pid = 7;
        let mut bad_scale_nan = permit.clone();
        bad_scale_nan.scale = f64::NAN;
        let mut bad_scale_low = permit.clone();
        bad_scale_low.scale = 0.25;
        let mut bad_scale_high = permit.clone();
        bad_scale_high.scale = 9.0;
        let mut host_outside = permit.clone();
        host_outside.guest_client_rect = ScreenRect::new(1110, 120, 1200, 300).unwrap();
        let mut zero_guest = permit.clone();
        zero_guest.guest_client_rect = ScreenRect {
            left: 220,
            top: 120,
            right: 220,
            bottom: 720,
        };
        for bad in [
            zero_parent,
            zero_child,
            same,
            zero_pid,
            wrong_pid,
            bad_scale_nan,
            bad_scale_low,
            bad_scale_high,
            host_outside,
            zero_guest,
        ] {
            let mut probe = FakeProbe::valid();
            assert_eq!(verify_permit(&bad, &mut probe), Err(SelectionFailure::PermitInvalid));
        }

        // Live window facts that disagree with the permit claims must all fail closed.
        let mutations: Vec<Box<dyn Fn(&mut FakeProbe)>> = vec![
            Box::new(|p| p.windows.retain(|h| *h != CHILD)),
            Box::new(|p| p.windows.retain(|h| *h != PARENT)),
            Box::new(|p| {
                p.parents.insert(CHILD, 0x3000);
            }),
            Box::new(|p| {
                p.parents.insert(PARENT, 0x4000);
            }),
            Box::new(|p| {
                p.pids.insert(PARENT, 7);
            }),
            Box::new(|p| {
                p.pids.insert(CHILD, 7);
            }),
            Box::new(|p| {
                p.classes.insert(CHILD, Some("Chrome_WidgetWin_1".to_owned()));
            }),
            Box::new(|p| {
                p.classes.insert(CHILD, Some("WRY_WEBVIEW ".to_owned()));
            }),
            Box::new(|p| {
                p.classes.insert(CHILD, None);
            }),
            Box::new(|p| {
                p.clients.insert(CHILD, Some(ScreenRect::new(221, 120, 1020, 720).unwrap()));
            }),
            Box::new(|p| {
                p.clients.insert(PARENT, None);
            }),
            Box::new(|p| p.own_pid = 99),
        ];
        for mutate in mutations {
            let mut probe = FakeProbe::valid();
            mutate(&mut probe);
            assert_eq!(verify_permit(&permit, &mut probe), Err(SelectionFailure::PermitInvalid));
        }
    }

    #[test]
    fn screen_rect_bounds_are_bounded_and_containment_is_exact() {
        assert!(ScreenRect::new(0, 0, 1, 1).is_some());
        assert!(ScreenRect::new(-32000, -32000, 100, 100).is_some());
        assert!(ScreenRect::new(0, 0, 0, 10).is_none());
        assert!(ScreenRect::new(0, 0, 10, 0).is_none());
        assert!(ScreenRect::new(10, 10, 5, 20).is_none());
        assert!(ScreenRect::new(0, 0, MAX_CLIENT_EDGE + 1, 10).is_none());
        assert!(ScreenRect::new(-2_000_000, 0, 10, 10).is_none());
        let outer = ScreenRect::new(10, 10, 110, 110).unwrap();
        let inner = ScreenRect::new(10, 10, 110, 110).unwrap();
        assert!(outer.contains_rect(inner));
        assert!(!outer.contains_rect(ScreenRect::new(11, 10, 111, 110).unwrap()));
        assert!(outer.contains_f64(10.0, 10.0, 110.0, 110.0));
        assert!(!outer.contains_f64(9.999, 10.0, 110.0, 110.0));
        assert!(!outer.contains_f64(10.0, 10.0, 110.001, 110.0));
    }

    #[test]
    fn logical_conversion_maps_outward_from_the_host_client_origin() {
        let permit = verified(&valid_permit());
        let rects = [PhysicalRect {
            left: 250.0,
            top: 140.0,
            width: 120.0,
            height: 24.0,
        }];
        let logical = convert_rects(&rects, &permit).expect("converts");
        assert_eq!(
            logical,
            vec![LogicalRect {
                left: 150,
                top: 100,
                right: 270,
                bottom: 124,
            }]
        );

        // Fractional 125% scaling rounds floor/ceil outward so the anchor never shrinks.
        let mut scaled_permit = valid_permit();
        scaled_permit.scale = 1.25;
        let mut probe = FakeProbe::valid();
        let scaled = verify_permit(&scaled_permit, &mut probe).expect("scaled permit");
        let frac = [PhysicalRect {
            left: 250.3,
            top: 140.2,
            width: 120.1,
            height: 24.4,
        }];
        let logical = convert_rects(&frac, &scaled).expect("converts scaled");
        assert_eq!(
            logical,
            vec![LogicalRect {
                left: 120,
                top: 80,
                right: 217,
                bottom: 100,
            }]
        );
        let anchor = logical[0];
        assert!(f64::from(anchor.left) * 1.25 + 100.0 <= 250.3 + 1e-9);
        assert!(f64::from(anchor.right) * 1.25 + 100.0 >= 370.4 - 1e-9);
    }

    #[test]
    fn rectangle_validation_rejects_bad_counts_shapes_and_out_of_client_bounds() {
        let permit = verified(&valid_permit());
        let one = [250.0, 140.0, 120.0, 24.0];
        assert_eq!(parse_bounding_rectangles(&one).map(|r| r.len()), Ok(1));
        let eight: Vec<f64> = (0..MAX_SELECTION_RECTS)
            .flat_map(|i| [250.0, 140.0 + i as f64 * 20.0, 120.0, 18.0])
            .collect();
        assert_eq!(parse_bounding_rectangles(&eight).map(|r| r.len()), Ok(8));
        let nine: Vec<f64> = (0..=MAX_SELECTION_RECTS)
            .flat_map(|i| [250.0, 140.0 + i as f64 * 10.0, 120.0, 8.0])
            .collect();
        for bad in [
            vec![],
            vec![250.0, 140.0, 120.0],
            nine,
            vec![f64::NAN, 140.0, 120.0, 24.0],
            vec![250.0, f64::INFINITY, 120.0, 24.0],
            vec![250.0, 140.0, 0.0, 24.0],
            vec![250.0, 140.0, -5.0, 24.0],
            vec![250.0, 140.0, 120.0, 0.0],
            vec![250.0, 140.0, f64::INFINITY, 24.0],
        ] {
            assert_eq!(parse_bounding_rectangles(&bad), Err(SelectionFailure::BoundsInvalid), "{bad:?}");
        }

        // Bounds outside the verified guest client are rejected before any text fetch.
        for bad in [
            vec![219.9, 140.0, 120.0, 24.0],
            vec![250.0, 119.9, 120.0, 24.0],
            vec![950.0, 140.0, 70.1, 24.0],
            vec![250.0, 690.0, 120.0, 30.1],
        ] {
            assert_eq!(validate_physical_rects(&bad, &permit), Err(SelectionFailure::BoundsInvalid));
        }
        // Touching the client edge is still fully inside.
        let edge = validate_physical_rects(&[220.0, 120.0, 800.0, 600.0], &permit).expect("edge rect");
        assert_eq!(edge.len(), 1);
        // convert_rects enforces the same containment independently.
        assert_eq!(
            convert_rects(&[PhysicalRect { left: 219.0, top: 140.0, width: 10.0, height: 10.0 }], &permit),
            Err(SelectionFailure::BoundsInvalid)
        );
        assert_eq!(convert_rects(&[], &permit), Err(SelectionFailure::BoundsInvalid));
    }

    #[test]
    fn union_rects_covers_every_line_without_inventing_an_anchor() {
        let lines = [
            LogicalRect { left: 40, top: 100, right: 260, bottom: 124 },
            LogicalRect { left: 100, top: 130, right: 320, bottom: 152 },
        ];
        assert_eq!(
            union_rects(&lines),
            Some(LogicalRect { left: 40, top: 100, right: 320, bottom: 152 })
        );
        assert_eq!(union_rects(&[]), None);
        assert_eq!(union_rects(&[LogicalRect { left: 0, top: 0, right: 0, bottom: 0 }]), None);
    }

    #[test]
    fn selection_count_endpoints_and_supported_selection_outcomes_are_strict() {
        assert_eq!(selection_count_outcome(1), Ok(()));
        assert_eq!(selection_count_outcome(0), Err(SelectionFailure::NoSelection));
        assert_eq!(selection_count_outcome(2), Err(SelectionFailure::MultipleRanges));
        assert_eq!(selection_count_outcome(9), Err(SelectionFailure::MultipleRanges));
        assert_eq!(selection_count_outcome(-1), Err(SelectionFailure::Unavailable));

        assert_eq!(range_endpoint_outcome(-1), Ok(()));
        assert_eq!(range_endpoint_outcome(-512), Ok(()));
        assert_eq!(range_endpoint_outcome(0), Err(SelectionFailure::NoSelection));
        assert_eq!(range_endpoint_outcome(1), Err(SelectionFailure::NoSelection));

        assert_eq!(supported_text_selection_outcome(0), Err(SelectionFailure::NoSelection));
        assert_eq!(supported_text_selection_outcome(1), Ok(()));
        assert_eq!(supported_text_selection_outcome(2), Ok(()));
    }

    #[test]
    fn plain_text_policy_accepts_ordinary_selection_and_normalizes_line_endings() {
        for ok in [
            "人工选中的普通测试文字",
            "第一行\n第二行",
            "  hello\r\nworld\r  ",
            "The quick brown fox jumps over 13 lazy dogs.",
            "2026-12-24",
            "版本 2.0 更新了 3 个字段",
            "详情见 https://example.com/docs",
            "价格 3.14159 元",
            "第一列\t第二列",
            "a\r\nb\nc",
        ] {
            assert!(normalize_selection_text(ok).is_ok(), "should accept {ok:?}");
        }
        assert_eq!(normalize_selection_text("  hello\r\nworld\r  "), Ok("hello\nworld".to_owned()));
        assert_eq!(normalize_selection_text("a\r\nb\nc"), Ok("a\nb\nc".to_owned()));
        assert_eq!(normalize_selection_text("  纯文字  "), Ok("纯文字".to_owned()));

        // UTF-16 length boundary: 300 units pass, 301 fail (emoji count as two units).
        let max_ascii = "a".repeat(SELECTION_TEXT_MAX_UTF16);
        assert_eq!(normalize_selection_text(&max_ascii).map(|s| s.len()), Ok(300));
        let over_ascii = "a".repeat(SELECTION_TEXT_MAX_UTF16 + 1);
        assert_eq!(normalize_selection_text(&over_ascii), Err(SelectionFailure::TooLong));
        let max_emoji = "😀".repeat(150);
        assert_eq!(max_emoji.encode_utf16().count(), 300);
        assert!(normalize_selection_text(&max_emoji).is_ok());
        let over_emoji = "😀".repeat(151);
        assert_eq!(over_emoji.encode_utf16().count(), 302);
        assert_eq!(normalize_selection_text(&over_emoji), Err(SelectionFailure::TooLong));
    }

    #[test]
    fn plain_text_policy_rejects_empty_control_and_invisible_characters() {
        assert_eq!(normalize_selection_text(""), Err(SelectionFailure::NoSelection));
        assert_eq!(normalize_selection_text("   \t\n  "), Err(SelectionFailure::NoSelection));
        for bad in [
            "a\u{0000}b",
            "a\u{0007}b",
            "a\u{000B}b",
            "a\u{000C}b",
            "a\u{001F}b",
            "a\u{007F}b",
            "a\u{0085}b",
            "a\u{009F}b",
            "a\u{00AD}b",
            "a\u{061C}b",
            "a\u{180E}b",
            "a\u{200B}b",
            "a\u{200E}b",
            "a\u{202E}b",
            "a\u{2066}b",
            "a\u{FEFF}b",
            "a\u{FFF9}b",
        ] {
            assert_eq!(normalize_selection_text(bad), Err(SelectionFailure::UnsafeText), "{bad:?}");
        }
    }

    #[test]
    fn plain_text_policy_conservatively_rejects_secret_like_content() {
        for sensitive in [
            "联系我 alice@example.com",
            "邮箱：alice.smith+tag@mail.example.com.cn",
            "电话 13800138000",
            "电话 138 0013 8000",
            "电话 138-0013-8000",
            "电话 +86 13800138000",
            "卡号 6222020200001111222",
            "身份证 420106199001011234",
            "密码：abc123",
            "密码是 abc123",
            "password: hunter2",
            "PASSWORD = hunter2",
            "token: abcdef",
            "验证码：123456",
            "密钥：abcd1234",
            "Bearer abc.def.ghi",
            "sk-1234567890abcdef",
            "ghp_1234567890abcdef",
            "github_pat_1234567890abcdef",
            "AKIA1234567890ABCDEF",
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
            "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6",
            "-----BEGIN RSA PRIVATE KEY-----",
            "打开 https://example.com/page?token=1 查看",
            "查看 https://example.com/page#secret",
        ] {
            assert_eq!(
                normalize_selection_text(sensitive),
                Err(SelectionFailure::SensitiveText),
                "should reject {sensitive:?}"
            );
        }
        for ordinary in [
            "密码学是一门有趣的学科",
            "The token expired after lunch",
            "secret garden by the river",
            "请打开 https://example.com/docs 阅读",
            "订单 2026-12-24 已发货",
        ] {
            assert!(
                normalize_selection_text(ordinary).is_ok(),
                "should keep ordinary text {ordinary:?}"
            );
        }
    }

    #[test]
    fn enclosing_chain_accepts_only_plain_text_inside_the_verified_document() {
        let document = meta(CONTROL_DOCUMENT);
        assert_eq!(validate_enclosing_chain(meta(CONTROL_TEXT), &[document], true), Ok(()));
        assert_eq!(
            validate_enclosing_chain(
                meta(CONTROL_TEXT),
                &[meta(CONTROL_GROUP), meta(CONTROL_PANE), document],
                true,
            ),
            Ok(())
        );
        assert_eq!(
            validate_enclosing_chain(
                meta(CONTROL_TEXT),
                &[meta(CONTROL_LISTITEM), meta(CONTROL_LIST), document],
                true,
            ),
            Ok(())
        );
        assert_eq!(
            validate_enclosing_chain(
                meta(CONTROL_TEXT),
                &[meta(CONTROL_HYPERLINK), document],
                true,
            ),
            Ok(())
        );
        // A text element that itself carries the password flag is never plain text.
        let locked = ElementMeta {
            control_type: CONTROL_TEXT,
            is_password: true,
            is_offscreen: false,
        };
        assert_eq!(
            validate_enclosing_chain(locked, &[document], true),
            Err(SelectionFailure::SensitiveField)
        );
        // Input and editable controls are rejected as sensitive fields.
        for control in [
            CONTROL_EDIT,
            CONTROL_COMBOBOX,
            CONTROL_CHECKBOX,
            CONTROL_RADIOBUTTON,
            CONTROL_SLIDER,
            CONTROL_SPINNER,
            CONTROL_BUTTON,
            CONTROL_SPLITBUTTON,
            CONTROL_MENUITEM,
            CONTROL_TABITEM,
        ] {
            assert_eq!(
                validate_enclosing_chain(meta(control), &[document], true),
                Err(SelectionFailure::SensitiveField),
                "enclosing {control}"
            );
            assert_eq!(
                validate_enclosing_chain(meta(CONTROL_TEXT), &[meta(control), document], true),
                Err(SelectionFailure::SensitiveField),
                "ancestor {control}"
            );
        }
        // Offscreen enclosing elements are hidden content.
        let offscreen = ElementMeta {
            control_type: CONTROL_TEXT,
            is_password: false,
            is_offscreen: true,
        };
        assert_eq!(
            validate_enclosing_chain(offscreen, &[document], true),
            Err(SelectionFailure::NotPlainText)
        );
        // Non-text enclosing controls and unknown ancestors fail closed.
        assert_eq!(
            validate_enclosing_chain(meta(CONTROL_HYPERLINK), &[document], true),
            Err(SelectionFailure::NotPlainText)
        );
        assert_eq!(
            validate_enclosing_chain(meta(CONTROL_TEXT), &[meta(50_025), document], true),
            Err(SelectionFailure::ForeignDocument)
        );
        assert_eq!(
            validate_enclosing_chain(meta(CONTROL_TEXT), &[meta(CONTROL_IMAGE_OR_UNKNOWN)], true),
            Err(SelectionFailure::ForeignDocument)
        );
        // Password ancestors are sensitive even below an allowed container.
        let mut locked_group = meta(CONTROL_GROUP);
        locked_group.is_password = true;
        assert_eq!(
            validate_enclosing_chain(meta(CONTROL_TEXT), &[locked_group, document], true),
            Err(SelectionFailure::SensitiveField)
        );
        // Chain must terminate at the verified document: missing, nested or wrong terminal fails.
        assert_eq!(
            validate_enclosing_chain(meta(CONTROL_TEXT), &[], true),
            Err(SelectionFailure::ForeignDocument)
        );
        assert_eq!(
            validate_enclosing_chain(meta(CONTROL_TEXT), &[meta(CONTROL_GROUP)], true),
            Err(SelectionFailure::ForeignDocument)
        );
        assert_eq!(
            validate_enclosing_chain(meta(CONTROL_TEXT), &[meta(CONTROL_GROUP), meta(CONTROL_GROUP)], false),
            Err(SelectionFailure::ForeignDocument)
        );
        assert_eq!(
            validate_enclosing_chain(
                meta(CONTROL_TEXT),
                &[document, meta(CONTROL_GROUP), document],
                true,
            ),
            Err(SelectionFailure::ForeignDocument)
        );
        // Depth is bounded to MAX_ANCESTOR_DEPTH steps.
        let mut too_deep = vec![meta(CONTROL_GROUP); MAX_ANCESTOR_DEPTH];
        too_deep.push(document);
        assert_eq!(
            validate_enclosing_chain(meta(CONTROL_TEXT), &too_deep, true),
            Err(SelectionFailure::ForeignDocument)
        );
    }

    const CONTROL_IMAGE_OR_UNKNOWN: i32 = 50_006;

    #[test]
    fn build_quote_combines_policy_text_and_converted_bounds() {
        let permit = verified(&valid_permit());
        let rects = [
            PhysicalRect { left: 250.0, top: 140.0, width: 120.0, height: 24.0 },
            PhysicalRect { left: 250.0, top: 170.0, width: 80.0, height: 20.0 },
        ];
        let quote = build_quote(&rects, " 第一行\r\n第二行 ", &permit).expect("quote");
        assert_eq!(quote.text(), "第一行\n第二行");
        assert_eq!(quote.text_len_utf16(), "第一行\n第二行".encode_utf16().count());
        assert_eq!(quote.rects().len(), 2);
        assert_eq!(
            quote.anchor(),
            Some(LogicalRect { left: 150, top: 100, right: 270, bottom: 150 })
        );
        assert_eq!(build_quote(&rects, "密码：abc123", &permit), Err(SelectionFailure::SensitiveText));
        assert_eq!(build_quote(&rects, "   ", &permit), Err(SelectionFailure::NoSelection));
        assert_eq!(build_quote(&[], "普通文字", &permit), Err(SelectionFailure::BoundsInvalid));
    }

    #[test]
    fn selection_outcome_wire_is_one_shot_camel_case_without_native_identity() {
        let permit = verified(&valid_permit());
        let rects = [PhysicalRect { left: 250.0, top: 140.0, width: 120.0, height: 24.0 }];
        let quote = build_quote(&rects, "普通测试文字", &permit).expect("quote");
        let ok = SelectionOutcome::success(quote, 2, 7);
        let json = serde_json::to_value(&ok).expect("serialize ok outcome");
        assert_eq!(
            json,
            serde_json::json!({
                "ok": true,
                "reason": "",
                "message": "",
                "text": "普通测试文字",
                "rects": [[150, 100, 270, 124]],
                "tab": 2,
                "devtoolsEpoch": 7
            })
        );
        for absent in ["hostClientRect", "guestClientRect", "childHwnd", "parentHwnd", "scale", "permit"] {
            assert!(json.get(absent).is_none(), "{absent}");
        }
        let fail = SelectionOutcome::failure(SelectionFailure::NoSelection, 2, 7);
        let json = serde_json::to_value(&fail).expect("serialize failure outcome");
        assert_eq!(json["ok"], false);
        assert_eq!(json["reason"], "no_selection");
        assert_eq!(json["message"], SelectionFailure::NoSelection.message());
        assert_eq!(json["text"], "");
        assert_eq!(json["rects"], serde_json::json!([]));
        assert_eq!(json["tab"], 2);
        assert_eq!(json["devtoolsEpoch"], 7);
        assert!(!json.to_string().contains("普通测试文字"));
    }

    #[test]
    fn failure_codes_and_messages_are_static_unique_and_never_echo_content() {
        let mut codes = std::collections::HashSet::new();
        for failure in SelectionFailure::ALL {
            let code = failure.code();
            let message = failure.message();
            assert!(!code.is_empty());
            assert!(code.chars().all(|ch| ch.is_ascii_lowercase() || ch == '_'));
            assert!(codes.insert(code), "duplicate code {code}");
            assert!(!message.is_empty());
            assert!(!message.contains('{') && !message.contains('}'));
        }
        assert_eq!(SelectionFailure::ALL.len(), 12);
    }

    #[test]
    fn in_flight_guard_allows_one_explicit_read_and_releases_on_drop() {
        static TEST_SLOT: AtomicBool = AtomicBool::new(false);
        let first = InFlightGuard::try_acquire(&TEST_SLOT);
        assert!(first.is_some(), "first read enters");
        assert!(InFlightGuard::try_acquire(&TEST_SLOT).is_none(), "second read is busy");
        drop(first);
        let second = InFlightGuard::try_acquire(&TEST_SLOT);
        assert!(second.is_some(), "slot is released after drop");
        drop(second);
        assert!(!TEST_SLOT.load(Ordering::Acquire));
    }

    #[cfg(windows)]
    #[test]
    fn read_selection_rejects_unverified_handles_without_opening_automation() {
        let permit = SelectionPermit {
            parent_hwnd: 0x7FFF_FFF0,
            child_hwnd: 0x7FFF_FFF1,
            owner_pid: std::process::id(),
            host_client_rect: ScreenRect::new(0, 0, 800, 600).unwrap(),
            guest_client_rect: ScreenRect::new(10, 10, 700, 500).unwrap(),
            scale: 1.0,
        };
        assert_eq!(read_selection(permit), Err(SelectionFailure::PermitInvalid));
    }

    #[cfg(windows)]
    #[test]
    fn pure_control_type_constants_match_official_uia_ids() {
        use windows::Win32::UI::Accessibility::{
            SupportedTextSelection_None, SupportedTextSelection_Single,
            UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId,
            UIA_DataGridControlTypeId, UIA_DataItemControlTypeId, UIA_DocumentControlTypeId,
            UIA_EditControlTypeId, UIA_GroupControlTypeId, UIA_HeaderControlTypeId,
            UIA_HeaderItemControlTypeId, UIA_HyperlinkControlTypeId, UIA_ListItemControlTypeId,
            UIA_ListControlTypeId, UIA_MenuItemControlTypeId, UIA_PaneControlTypeId,
            UIA_RadioButtonControlTypeId, UIA_SliderControlTypeId, UIA_SpinnerControlTypeId,
            UIA_SplitButtonControlTypeId, UIA_TabItemControlTypeId, UIA_TableControlTypeId,
            UIA_TextControlTypeId, UIA_TreeControlTypeId, UIA_TreeItemControlTypeId,
        };
        for (ours, official) in [
            (CONTROL_BUTTON, UIA_ButtonControlTypeId.0),
            (CONTROL_CHECKBOX, UIA_CheckBoxControlTypeId.0),
            (CONTROL_COMBOBOX, UIA_ComboBoxControlTypeId.0),
            (CONTROL_EDIT, UIA_EditControlTypeId.0),
            (CONTROL_HYPERLINK, UIA_HyperlinkControlTypeId.0),
            (CONTROL_LISTITEM, UIA_ListItemControlTypeId.0),
            (CONTROL_LIST, UIA_ListControlTypeId.0),
            (CONTROL_MENUITEM, UIA_MenuItemControlTypeId.0),
            (CONTROL_RADIOBUTTON, UIA_RadioButtonControlTypeId.0),
            (CONTROL_SLIDER, UIA_SliderControlTypeId.0),
            (CONTROL_SPINNER, UIA_SpinnerControlTypeId.0),
            (CONTROL_TABITEM, UIA_TabItemControlTypeId.0),
            (CONTROL_TEXT, UIA_TextControlTypeId.0),
            (CONTROL_TREE, UIA_TreeControlTypeId.0),
            (CONTROL_TREEITEM, UIA_TreeItemControlTypeId.0),
            (CONTROL_GROUP, UIA_GroupControlTypeId.0),
            (CONTROL_DATAGRID, UIA_DataGridControlTypeId.0),
            (CONTROL_DATAITEM, UIA_DataItemControlTypeId.0),
            (CONTROL_DOCUMENT, UIA_DocumentControlTypeId.0),
            (CONTROL_SPLITBUTTON, UIA_SplitButtonControlTypeId.0),
            (CONTROL_PANE, UIA_PaneControlTypeId.0),
            (CONTROL_HEADER, UIA_HeaderControlTypeId.0),
            (CONTROL_HEADERITEM, UIA_HeaderItemControlTypeId.0),
            (CONTROL_TABLE, UIA_TableControlTypeId.0),
        ] {
            assert_eq!(ours, official);
        }
        assert_eq!(supported_text_selection_outcome(SupportedTextSelection_None.0), Err(SelectionFailure::NoSelection));
        assert_eq!(supported_text_selection_outcome(SupportedTextSelection_Single.0), Ok(()));
    }

    #[test]
    fn production_reader_uses_only_scoped_read_apis_and_never_controls_the_page() {
        let src = include_str!("selection_quote.rs");
        let production = src.split("#[cfg(test)]").next().unwrap_or(src);
        for required in [
            "ElementFromHandle",
            "FindFirst",
            "UIA_DocumentControlTypeId",
            "UIA_TextPatternId",
            "GetSelection",
            "GetBoundingRectangles",
            "GetEnclosingElement",
            "GetText",
            "CompareEndpoints",
            "ControlViewWalker",
            "GetParentElement",
            "CompareElements",
            "CoInitializeEx",
            "COINIT_MULTITHREADED",
            "COINIT_DISABLE_OLE1DDE",
            "CoUninitialize",
            "CUIAutomation8",
            "IUIAutomation2",
            "SetConnectionTimeout",
            "SetTransactionTimeout",
            "GetClientRect",
            "ClientToScreen",
            "GetWindowThreadProcessId",
            "GetClassNameW",
            "IsWindow",
            "GetParent",
            "WRY_WEBVIEW",
            "std::process::id()",
            "SafeArrayDestroy",
            "SafeArrayAccessData",
            "SafeArrayUnaccessData",
            "SafeArrayGetLBound",
            "SafeArrayGetUBound",
            "SELECTION_TEXT_MAX_UTF16",
            "SELECTION_READ_LIMIT_UTF16",
            "MAX_SELECTION_RECTS",
        ] {
            assert!(production.contains(required), "missing {required}");
        }
        for forbidden in [
            "DocumentRange",
            "FindText",
            ".SetFocus(",
            "::SetFocus(",
            "MoveEndpointByUnit",
            "ExpandToEnclosingUnit",
            "RangeFromPoint",
            "RangeFromChild",
            "GetVisibleRanges",
            "ValuePattern",
            "CurrentName",
            "GetCurrentPropertyValue",
            "EnumWindows",
            "EnumChildWindows",
            "FindWindow",
            "FindWindowEx",
            "GetDesktopWindow",
            "GetForegroundWindow",
            "GetShellWindow",
            "WindowFromPoint",
            "CapturePreview",
            "ExecuteScript",
            "AddScriptToExecuteOnDocumentCreated",
            "DevToolsProtocol",
            "PostMessage",
            "SendMessage",
            "OpenProcess",
            "WriteProcessMemory",
            "DuplicateHandle",
            "CreateProcess",
            "ShellExecute",
            "OpenClipboard",
            "GetClipboardData",
            "SetClipboardData",
            "SetWindowRgn",
            "SendInput",
            "SetForegroundWindow",
            "std::fs",
            "TcpStream",
            "reqwest",
            ".unwrap()",
            ".expect(",
            "println!",
            "dbg!",
        ] {
            assert!(!production.contains(forbidden), "forbidden {forbidden}");
        }
    }
}