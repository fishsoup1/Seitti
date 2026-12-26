//! Product wiring for the code-task import command (`code_task_import_v1`).
//!
//! The module is self-contained: `src/main.rs` mounts it as a module and the
//! independent Tauri fixture crate loads this exact file through `#[path]`, so
//! the production command handler, RPC envelope, trust checks and confirmation
//! binding are compiled and exercised by the fixture without a second copy.
//!
//! Authority boundaries:
//! - `product_import_native::ImportCore` is the only scanner / digest / registry
//!   implementation. This module never re-implements package scanning, semver
//!   or digest computation.
//! - `NativeApproval` stays inside the host state and is never serialized.
//! - The frontend only sees opaque ids, sanitized display labels, closed
//!   status/reason codes and readiness; never paths, source code, snapshots or
//!   manifest key/value fields.
//! - Native dialogs are injected through `DirectoryPicker` / `ConsentDialog`:
//!   production uses `rfd`, while the hidden fixture host injects scripted
//!   adapters at compile time.

use product_import_native::{
    ApplyItemResult, CoreError, ImportCore, NativeApproval, ReceiptItem,
    ReviewedProgramAllowlistEntry, RevisionReviewError, RevisionReviewPage, RunAccessError,
    RunAccessGate, RunAccessView, RunReviewPolicy, ScanMode, TaskListProjection,
    REVISION_REVIEW_MAX_PAGE, REVISION_REVIEW_PAGE_SIZE, TRUSTED_RUNTIME_AVAILABLE,
};
use serde::{Deserialize, Serialize, de};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Url, WebviewWindow};

/// The single IPC command name shared with `web/flow-workbench/CodeTaskImportProtocol.ts`.
pub const COMMAND_NAME: &str = "code_task_import_v1";
/// P2 static code-flow read command; separate from the import/run-gate contract.
pub const FLOW_COMMAND_NAME: &str = "code_task_flow_v1";
#[path = "code_task_flow.rs"]
pub mod code_task_flow;
/// App-owned subdirectory below `app_local_data_dir` used by the desktop host.
pub const STORE_SUBDIR: &str = "code-tasks-v1";
/// Only the original task-center windows may reach the command.
pub const TRUSTED_WINDOW_LABELS: [&str; 2] = ["main", "reopened"];
/// `WebviewUrl::App("index.html")` is normalized by Tauri to the app root URL
/// (`http://tauri.localhost/` on Windows, `tauri://localhost/` elsewhere); the
/// index file itself is never addressed as `/index.html` in the real webview.
pub const TRUSTED_PAGE_PATH: &str = "/";
/// Host-side approval deadline, kept strictly below `ImportCore`'s 15 minute default.
pub const HOST_APPROVAL_TTL: Duration = Duration::from_secs(14 * 60 + 30);
/// Bounded pending scan table per process (mirrors the reviewed host bound).
pub const MAX_PENDING_SCANS: usize = 8;
/// Bounded selection size; the protocol rejects larger arrays before any dialog.
pub const MAX_ITEM_IDS: usize = 100;
/// Bounded consumed-scan history so replayed confirmations stay rejected.
pub const MAX_CONSUMED_HISTORY: usize = 256;
/// One static graph parse at a time; additional graph requests fail closed with
/// `flow-busy` instead of queueing blocking work or racing shared temp files.
const MAX_CONCURRENT_FLOW_PARSES: usize = 1;

const MAX_NAME_CHARS: usize = 200;
const MAX_VERSION_CHARS: usize = 120;
const MAX_REASON_CHARS: usize = 120;
const MAX_RUN_SCOPE_CHARS: usize = 200;
const REVIEW_DIGEST_DOMAIN: &[u8] = b"opensilk-code-task-import-review-v1\x00";
const SELECTION_DIGEST_DOMAIN: &[u8] = b"opensilk-code-task-import-selection-v1\x00";

/// RUN-C production review allowlist is intentionally empty in this phase.
/// The list is compile-time only: no manifest, SQLite row, request field or
/// caller payload can add an entry or toggle this policy at runtime.
const NO_REVIEWED_PROGRAMS: &[ReviewedProgramAllowlistEntry] = &[];
static PRODUCTION_RUN_REVIEW_POLICY: RunReviewPolicy =
    RunReviewPolicy::new(NO_REVIEWED_PROGRAMS);

/// No verified isolated offline executor or bundled distribution interpreter is
/// wired in RUN-C. These are fixed build facts, not probed environment claims.
const TRUSTED_OFFLINE_EXECUTOR_AVAILABLE: bool = false;
const TRUSTED_OFFLINE_INTERPRETER_AVAILABLE: bool = false;
const RUN_BLOCKED_TRUSTED_RUNTIME: &str = "trusted_offline_runtime_unavailable";

/// Fixed reason/confirmation copy kept identical to the reviewed C0/B wording.
pub const SOURCE_CHANGE_POLICY: &str =
    "源变更口径：本次确认只登记扫描时的静态快照；确认时若项目清单或入口文件已变化，该项不会登记，需要重新选择并审阅。";

/// Closed host error codes. Nothing derived from OS or SQLite error text leaves
/// the host; the frontend only ever receives one of these static codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostError {
    code: &'static str,
}

impl HostError {
    pub const fn new(code: &'static str) -> Self {
        Self { code }
    }

    pub const fn code(self) -> &'static str {
        self.code
    }
}

impl From<HostError> for String {
    fn from(error: HostError) -> Self {
        error.code.to_string()
    }
}

/// Trusted caller identity derived from the real WebviewWindow. Construction is
/// private to the validated extractor so untrusted callers cannot fabricate one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallerContext {
    window_label: String,
    origin: String,
    path: String,
}

impl CallerContext {
    pub fn from_trusted(window_label: &str, url: &Url) -> Result<Self, HostError> {
        if !trusted_window_label(window_label) || !exact_local_tauri_url(url) {
            // `window.url()` on the real app resolves index.html to the origin root.
            return Err(HostError::new("host-untrusted-source"));
        }
        Ok(Self {
            window_label: window_label.to_string(),
            origin: url.origin().ascii_serialization(),
            path: url.path().to_string(),
        })
    }

    pub fn from_window(window: &WebviewWindow) -> Result<Self, HostError> {
        let url = window
            .url()
            .map_err(|_| HostError::new("host-untrusted-source"))?;
        Self::from_trusted(window.label(), &url)
    }

    pub fn window_label(&self) -> &str {
        &self.window_label
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn path(&self) -> &str {
        &self.path
    }
}

pub fn trusted_window_label(label: &str) -> bool {
    TRUSTED_WINDOW_LABELS.contains(&label)
}

/// Exact app-local page check: scheme + host + path only, no credentials, port,
/// query or fragment. Windows WebView2 serves bundled assets on
/// `http://tauri.localhost` at `/`; other desktop platforms use
/// `tauri://localhost` at `/`. `/index.html` is rejected as a distinct path.
pub fn exact_local_tauri_url(url: &Url) -> bool {
    if !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != TRUSTED_PAGE_PATH
    {
        return false;
    }
    #[cfg(windows)]
    {
        url.scheme() == "http" && url.host_str() == Some("tauri.localhost")
    }
    #[cfg(not(windows))]
    {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    }
}

// ---------------------------------------------------------------------------
// Strict typed RPC envelope (mirrors web/flow-workbench/CodeTaskImportProtocol.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestEnvelope {
    pub request: ImportRequest,
}

/// The original four closed import operations plus read-only run-access and
/// revision/candidate inspection. There is intentionally no caller-supplied
/// path, confirmation flag, command, snapshot, SQL, interpreter, grant, mode,
/// run id or candidate-version field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImportRequest {
    PickScan { mode: ScanMode },
    Confirm { scan_id: String, item_ids: Vec<String> },
    Discard { scan_id: String },
    List,
    InspectRunAccess { code_task_id: String },
    InspectRevisions { code_task_id: String, page: u32 },
}

impl<'de> Deserialize<'de> for ImportRequest {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: de::Deserializer<'de>,
    {
        let value = serde_json::Value::deserialize(deserializer)?;
        let object = value
            .as_object()
            .ok_or_else(|| de::Error::custom("request must be an object"))?;
        let op = object
            .get("op")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| de::Error::custom("request op must be a string"))?;
        match op {
            "pick_scan" => {
                require_keys(object, &["op", "mode"])?;
                let mode = match object
                    .get("mode")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| de::Error::custom("pick_scan mode must be a string"))?
                {
                    "single" => ScanMode::Single,
                    "batch" => ScanMode::Batch,
                    _ => return Err(de::Error::custom("unknown pick_scan mode")),
                };
                Ok(Self::PickScan { mode })
            }
            "confirm" => {
                require_keys(object, &["op", "scanId", "itemIds"])?;
                let scan_id = object
                    .get("scanId")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| de::Error::custom("confirm scanId must be a string"))?
                    .to_string();
                let item_ids = object
                    .get("itemIds")
                    .and_then(serde_json::Value::as_array)
                    .ok_or_else(|| de::Error::custom("confirm itemIds must be an array"))?
                    .iter()
                    .map(|item| {
                        item.as_str()
                            .map(str::to_string)
                            .ok_or_else(|| de::Error::custom("confirm itemIds must contain strings"))
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(Self::Confirm { scan_id, item_ids })
            }
            "discard" => {
                require_keys(object, &["op", "scanId"])?;
                let scan_id = object
                    .get("scanId")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| de::Error::custom("discard scanId must be a string"))?
                    .to_string();
                Ok(Self::Discard { scan_id })
            }
            "list" => {
                require_keys(object, &["op"])?;
                Ok(Self::List)
            }
            "inspect_run_access" => {
                require_keys(object, &["op", "codeTaskId"])?;
                let code_task_id = object
                    .get("codeTaskId")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| de::Error::custom("inspect_run_access codeTaskId must be a string"))?
                    .to_string();
                Ok(Self::InspectRunAccess { code_task_id })
            }
            "inspect_revisions" => {
                require_keys(object, &["op", "codeTaskId", "page"])?;
                let code_task_id = object
                    .get("codeTaskId")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| de::Error::custom("inspect_revisions codeTaskId must be a string"))?
                    .to_string();
                let page_value = object
                    .get("page")
                    .and_then(serde_json::Value::as_u64)
                    .ok_or_else(|| de::Error::custom("inspect_revisions page must be an unsigned integer"))?;
                if page_value > u64::from(u32::MAX) {
                    return Err(de::Error::custom("inspect_revisions page out of range"));
                }
                Ok(Self::InspectRevisions {
                    code_task_id,
                    page: page_value as u32,
                })
            }
            _ => Err(de::Error::custom("unknown operation")),
        }
    }
}

fn require_keys<E: de::Error>(
    object: &serde_json::Map<String, serde_json::Value>,
    expected: &[&str],
) -> Result<(), E> {
    if object.len() != expected.len() || !expected.iter().all(|key| object.contains_key(*key)) {
        return Err(E::custom("request fields do not match operation schema"));
    }
    Ok(())
}

pub fn parse_request_envelope(value: &serde_json::Value) -> Option<RequestEnvelope> {
    serde_json::from_value(value.clone()).ok()
}

// ---------------------------------------------------------------------------
// Frontend-safe response shapes (same wire format as B's protocol parser)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewStatus {
    Ready,
    Duplicate,
    Conflict,
    Unsupported,
    Invalid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewItem {
    pub item_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version_label: Option<String>,
    pub status: ReviewStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PickScanResult {
    Review {
        #[serde(rename = "scanId")]
        scan_id: String,
        items: Vec<ReviewItem>,
    },
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfirmStatus {
    Registered,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfirmItemStatus {
    Registered,
    Candidate,
    Duplicate,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmItem {
    pub item_id: String,
    pub status: ConfirmItemStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConfirmResult {
    pub status: ConfirmStatus,
    pub items: Vec<ConfirmItem>,
}

impl ConfirmResult {
    pub fn cancelled() -> Self {
        Self {
            status: ConfirmStatus::Cancelled,
            items: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DiscardResult {
    pub status: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeTaskRow {
    pub code_task_id: String,
    pub task_id: String,
    pub display_name: String,
    pub version_label: String,
    pub candidate_count: usize,
    pub readiness: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ListResult {
    pub status: &'static str,
    pub tasks: Vec<CodeTaskRow>,
}

/// Minimal read-only review state projected from RUN-B's `RunAccessView`.
/// `not_registered` only means no current registered version was found; it
/// makes no claim about run history. `reviewed` only means the current
/// immutable version passed content verification and matches the compile-time
/// allowlist; it never means execution is available.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RunContentReviewState {
    NotRegistered,
    NotReviewed,
    ArchiveIntegrityFailed,
    Reviewed,
}

/// Public content-review fields: no source path, archive path, digest, source
/// text or native capability token is ever placed here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunContentReview {
    pub state: RunContentReviewState,
    pub passed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub license_scope: Option<String>,
}

/// Trusted offline executor / interpreter restriction. All values are fixed
/// compile-time facts for this build; no system probing is implied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedOfflineRuntime {
    pub trusted_runtime_available: bool,
    pub executor_available: bool,
    pub interpreter_available: bool,
    pub blocker: &'static str,
}

/// Real available run actions for this phase: none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunAvailableActions {
    pub run: bool,
    pub pause: bool,
    pub resume: bool,
    pub stop: bool,
}

/// The entire wire shape of `inspect_run_access`. It deliberately has no
/// progress, run id, log, path, source, digest or grant field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunInfoResult {
    pub status: &'static str,
    pub code_task_id: String,
    pub content_review: RunContentReview,
    pub executor: TrustedOfflineRuntime,
    pub actions: RunAvailableActions,
}

/// Current registered revision facts for `inspect_revisions`. Static only:
/// never approved/runnable, never carries paths, filenames, source ids or full
/// digests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionReviewCurrentView {
    pub role: &'static str,
    pub revision_id: i64,
    pub version_label: String,
    pub active: bool,
    pub candidate: bool,
    pub verifiable: bool,
    pub file_count: u64,
    pub total_bytes: u64,
    pub digest_short: String,
}

/// Candidate revision facts. `verifiable == false` always carries null counts
/// and null diff fields; never fabricated zeros or cached values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionReviewCandidateView {
    pub role: &'static str,
    pub revision_id: i64,
    pub version_label: String,
    pub active: bool,
    pub candidate: bool,
    pub verifiable: bool,
    pub file_count: Option<u64>,
    pub total_bytes: Option<u64>,
    pub digest_short: Option<String>,
    pub added: Option<u64>,
    pub deleted: Option<u64>,
    pub modified: Option<u64>,
}

/// The entire wire shape of `inspect_revisions`: static candidate comparison
/// only. `scope`, `review_passed` and `runnable` are fixed contract flags, not
/// state derived from package content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionReviewResult {
    pub status: &'static str,
    pub code_task_id: String,
    pub scope: &'static str,
    pub review_passed: bool,
    pub runnable: bool,
    pub current: RevisionReviewCurrentView,
    pub candidates: Vec<RevisionReviewCandidateView>,
    pub page: u32,
    pub page_size: u32,
    pub total_candidates: u64,
    pub total_pages: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum ImportReply {
    PickScan(PickScanResult),
    Confirm(ConfirmResult),
    Discard(DiscardResult),
    List(ListResult),
    InspectRunAccess(RunInfoResult),
    InspectRevisions(RevisionReviewResult),
}

// ---------------------------------------------------------------------------
// Native dialog adapter boundary
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsentDecision {
    Cancelled,
    Accepted,
}

/// Host-reviewed selection description shown in the second native dialog.
/// Only sanitized display names and validated task ids are carried.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsentPrompt {
    items: Vec<ConsentPromptItem>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ConsentPromptItem {
    display_name: String,
    task_id: String,
}

impl ConsentPrompt {
    pub fn count(&self) -> usize {
        self.items.len()
    }

    pub fn names(&self) -> Vec<&str> {
        self.items
            .iter()
            .map(|item| item.display_name.as_str())
            .collect()
    }

    /// Fixed copy shown by the trusted native confirmation dialog.
    pub fn message(&self) -> String {
        let mut lines = Vec::with_capacity(self.items.len() + 3);
        lines.push(format!(
            "即将确认登记 {} 个代码任务（仅登记，不运行）：",
            self.items.len()
        ));
        for item in &self.items {
            lines.push(format!("- {}（{}）", item.display_name, item.task_id));
        }
        lines.push(SOURCE_CHANGE_POLICY.to_string());
        lines.push("不会安装依赖、执行脚本、联网或读取业务库。是否确认登记？".to_string());
        lines.join("\n")
    }
}

pub trait DirectoryPicker: Send {
    fn pick_folder(
        &mut self,
        mode: ScanMode,
        parent: Option<&WebviewWindow>,
    ) -> Result<Option<PathBuf>, HostError>;
}

pub trait ConsentDialog: Send {
    fn confirm_registration(
        &mut self,
        prompt: &ConsentPrompt,
        parent: Option<&WebviewWindow>,
    ) -> Result<ConsentDecision, HostError>;
}

/// Production rfd folder picker. Only the rfd native dialog chooses the folder;
/// the frontend never supplies a path.
pub struct RfdDirectoryPicker;

impl DirectoryPicker for RfdDirectoryPicker {
    fn pick_folder(
        &mut self,
        mode: ScanMode,
        parent: Option<&WebviewWindow>,
    ) -> Result<Option<PathBuf>, HostError> {
        let title = match mode {
            ScanMode::Single => "选择单个代码项目目录（只读扫描，不运行）",
            ScanMode::Batch => "选择批量代码项目父目录（只读扫描，不运行）",
        };
        let mut dialog = rfd::FileDialog::new().set_title(title);
        if let Some(parent) = parent {
            dialog = dialog.set_parent(parent);
        }
        Ok(dialog.pick_folder())
    }
}

/// Production rfd confirmation dialog. Only an explicit affirmative OK button
/// result (`MessageDialogResult::Ok`) is treated as consent.
pub struct RfdConsentDialog;

impl ConsentDialog for RfdConsentDialog {
    fn confirm_registration(
        &mut self,
        prompt: &ConsentPrompt,
        parent: Option<&WebviewWindow>,
    ) -> Result<ConsentDecision, HostError> {
        let mut dialog = rfd::MessageDialog::new()
            .set_level(rfd::MessageLevel::Info)
            .set_title("确认登记代码任务")
            .set_description(prompt.message())
            .set_buttons(rfd::MessageButtons::OkCancel);
        if let Some(parent) = parent {
            dialog = dialog.set_parent(parent);
        }
        match dialog.show() {
            rfd::MessageDialogResult::Ok => Ok(ConsentDecision::Accepted),
            _ => Ok(ConsentDecision::Cancelled),
        }
    }
}

// ---------------------------------------------------------------------------
// Host state
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScanPhase {
    Review,
    Confirming,
}

struct ReadyReview {
    name: String,
    task_id: String,
    version_label: Option<String>,
}

struct PendingScan {
    caller: CallerContext,
    mode: ScanMode,
    review_digest: String,
    ready: HashMap<String, ReadyReview>,
    /// Stays in host memory only and is never serialized.
    approval: Option<NativeApproval>,
    expires_at: Instant,
    phase: ScanPhase,
}

#[derive(Clone)]
struct SelectedReview {
    item_id: String,
    display_name: String,
    task_id: String,
    version_label: Option<String>,
}

struct HostInner {
    store_root: Option<PathBuf>,
    create_root: bool,
    host_ttl: Duration,
    picker: Box<dyn DirectoryPicker>,
    consent: Box<dyn ConsentDialog>,
    core: Option<ImportCore>,
    pending: HashMap<String, PendingScan>,
    consumed: HashSet<String>,
    consumed_order: VecDeque<String>,
    static_parser: Option<Arc<dyn Fn() -> code_task_flow::StaticParserConfig + Send + Sync>>,
}

/// Tauri managed state for code-task import. The store is opened lazily on the
/// first command so app startup performs no `code-tasks-v1` I/O.
pub struct CodeTaskImportHost {
    inner: Arc<Mutex<HostInner>>,
    flow_parses: Arc<AtomicUsize>,
}

impl Clone for CodeTaskImportHost {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
            flow_parses: Arc::clone(&self.flow_parses),
        }
    }
}

struct FlowParsePermit {
    active: Arc<AtomicUsize>,
}

impl Drop for FlowParsePermit {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::AcqRel);
    }
}

impl CodeTaskImportHost {
    /// Production constructor: lazy, creates its app-owned `code-tasks-v1`
    /// subdirectory under `app_local_data_dir` on first use, and uses rfd.
    pub fn new_lazy_production(store_root: Option<PathBuf>) -> Self {
        Self::new_inner(
            store_root,
            true,
            HOST_APPROVAL_TTL,
            Box::new(RfdDirectoryPicker),
            Box::new(RfdConsentDialog),
        )
    }

    /// Compile-time injection constructor used by the independent Tauri
    /// fixture host (scripted dialogs + explicitly pre-created private root).
    /// The root is never created implicitly here.
    pub fn new_with_adapters(
        store_root: PathBuf,
        host_ttl: Duration,
        picker: Box<dyn DirectoryPicker>,
        consent: Box<dyn ConsentDialog>,
    ) -> Self {
        Self::new_inner(Some(store_root), false, host_ttl, picker, consent)
    }

    fn new_inner(
        store_root: Option<PathBuf>,
        create_root: bool,
        host_ttl: Duration,
        picker: Box<dyn DirectoryPicker>,
        consent: Box<dyn ConsentDialog>,
    ) -> Self {
        Self {
            inner: Arc::new(Mutex::new(HostInner {
                store_root,
                create_root,
                host_ttl,
                picker,
                consent,
                core: None,
                pending: HashMap::new(),
                consumed: HashSet::new(),
                consumed_order: VecDeque::new(),
                static_parser: None,
            })),
            flow_parses: Arc::new(AtomicUsize::new(0)),
        }
    }

    /// Host-only static parser configuration for P2 code flow. When absent or
    /// invalid the flow command fails closed with `static-parser-unavailable`.
    pub fn with_static_parser(
        self,
        config: Option<code_task_flow::StaticParserConfig>,
    ) -> Self {
        if let Ok(mut inner) = self.inner.lock() {
            inner.static_parser = config.map(|parser| {
                Arc::new(move || parser.clone()) as Arc<dyn Fn() -> _ + Send + Sync>
            });
        }
        self
    }

    pub fn with_parser_discovery(
        self,
        discover: impl Fn() -> code_task_flow::StaticParserConfig + Send + Sync + 'static,
    ) -> Self {
        if let Ok(mut inner) = self.inner.lock() {
            inner.static_parser = Some(Arc::new(discover));
        }
        self
    }

    /// P2 static-flow request entry. Trusted window validation, closed DTO
    /// parsing and active-archive verification happen here; nothing is shared
    /// with the run gate (`RunAccessGate` / approvals / leases stay untouched).
    pub fn handle_flow(
        &self,
        caller: &CallerContext,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value, HostError> {
        if !trusted_window_label(caller.window_label()) {
            return Err(HostError::new("host-untrusted-source"));
        }
        let request = code_task_flow::parse_flow_request(body)?;
        self.handle_flow_request(caller, request)
    }

    fn try_acquire_flow_parse(&self) -> Result<FlowParsePermit, HostError> {
        let mut current = self.flow_parses.load(Ordering::Acquire);
        loop {
            if current >= MAX_CONCURRENT_FLOW_PARSES {
                return Err(HostError::new("flow-busy"));
            }
            match self.flow_parses.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    return Ok(FlowParsePermit {
                        active: Arc::clone(&self.flow_parses),
                    });
                }
                Err(observed) => current = observed,
            }
        }
    }

    /// Take an owned bounded snapshot under the short store lock, parse outside
    /// it, then re-verify the active version and archive integrity before
    /// exposing the graph. Any switch, deletion or tamper discards the parsed
    /// result instead of returning a stale graph.
    pub fn handle_flow_request(
        &self,
        caller: &CallerContext,
        request: code_task_flow::FlowRequest,
    ) -> Result<serde_json::Value, HostError> {
        if !trusted_window_label(caller.window_label()) {
            return Err(HostError::new("host-untrusted-source"));
        }
        match request {
            code_task_flow::FlowRequest::Graph { code_task_id } => {
                if !valid_code_task_id(&code_task_id) {
                    return Err(HostError::new("invalid-code-task-id"));
                }
                let _parse_permit = self.try_acquire_flow_parse()?;
                let (parser, snapshot) = {
                    let mut inner = self
                        .inner
                        .lock()
                        .map_err(|_| HostError::new("host-state-unavailable"))?;
                    let parser = inner.static_parser.clone();
                    let core = inner.ensure_core()?;
                    let snapshot = code_task_flow::verify_snapshot(core, &code_task_id)?;
                    (parser, snapshot)
                };
                let parser = parser.map(|resolve| resolve());
                let parsed = code_task_flow::parse_graph_snapshot(parser.as_ref(), &snapshot)?;
                {
                    let mut inner = self
                        .inner
                        .lock()
                        .map_err(|_| HostError::new("host-state-unavailable"))?;
                    let core = inner.ensure_core()?;
                    let current = code_task_flow::verify_snapshot(core, &code_task_id)?;
                    code_task_flow::ensure_snapshot_current(&snapshot, &current)?;
                }
                Ok(parsed.into_value(&snapshot))
            }
            code_task_flow::FlowRequest::Source {
                code_task_id,
                version_digest,
                source_id,
            } => {
                if !valid_code_task_id(&code_task_id) {
                    return Err(HostError::new("invalid-code-task-id"));
                }
                code_task_flow::validate_source_request(&version_digest, &source_id)?;
                let snapshot = {
                    let mut inner = self
                        .inner
                        .lock()
                        .map_err(|_| HostError::new("host-state-unavailable"))?;
                    let core = inner.ensure_core()?;
                    code_task_flow::verify_snapshot(core, &code_task_id)?
                };
                code_task_flow::execute_source_snapshot(&snapshot, &version_digest, &source_id)
            }
        }
    }

    /// Build the verified static graph plus a trusted AST annotation outline
    /// for later host-side model-evidence assembly. This is a native host
    /// entry point only: it registers no IPC command and returns no source
    /// files or source text. The active version is re-verified after parsing.
    pub fn prepare_annotation_context(
        &self,
        caller: &CallerContext,
        code_task_id: &str,
        version_digest: &str,
        node_ids: &[String],
    ) -> Result<(serde_json::Value, serde_json::Value), HostError> {
        if !trusted_window_label(caller.window_label()) {
            return Err(HostError::new("host-untrusted-source"));
        }
        if !valid_code_task_id(code_task_id) {
            return Err(HostError::new("invalid-code-task-id"));
        }
        code_task_flow::validate_annotation_request(version_digest, node_ids)?;
        let _parse_permit = self.try_acquire_flow_parse()?;
        let (parser, snapshot) = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| HostError::new("host-state-unavailable"))?;
            let parser = inner.static_parser.clone();
            let core = inner.ensure_core()?;
            let snapshot = code_task_flow::verify_snapshot(core, code_task_id)?;
            snapshot.ensure_expected_digest(version_digest)?;
            (parser, snapshot)
        };
        let parser = parser.map(|resolve| resolve());
        let context = code_task_flow::parse_annotation_context(
            parser.as_ref(),
            &snapshot,
            version_digest,
            node_ids,
        )?;
        {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| HostError::new("host-state-unavailable"))?;
            let core = inner.ensure_core()?;
            let current = code_task_flow::verify_snapshot(core, code_task_id)?;
            code_task_flow::ensure_snapshot_current(&snapshot, &current)?;
        }
        Ok(context)
    }

    /// Short-lock full verification that the active managed archive still
    /// matches the digest bound to an explicit model-send confirmation.
    pub fn ensure_annotation_version(
        &self,
        caller: &CallerContext,
        code_task_id: &str,
        version_digest: &str,
    ) -> Result<(), HostError> {
        if !trusted_window_label(caller.window_label()) {
            return Err(HostError::new("host-untrusted-source"));
        }
        if !valid_code_task_id(code_task_id) {
            return Err(HostError::new("invalid-code-task-id"));
        }
        code_task_flow::validate_annotation_version(version_digest)?;
        let snapshot = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| HostError::new("host-state-unavailable"))?;
            let core = inner.ensure_core()?;
            code_task_flow::verify_snapshot(core, code_task_id)?
        };
        snapshot.ensure_expected_digest(version_digest)
    }

    pub fn handle(
        &self,
        caller: &CallerContext,
        request: ImportRequest,
        parent: Option<&WebviewWindow>,
    ) -> Result<ImportReply, HostError> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| HostError::new("host-state-unavailable"))?;
        match request {
            ImportRequest::PickScan { mode } => {
                inner.pick_scan(caller, mode, parent).map(ImportReply::PickScan)
            }
            ImportRequest::Confirm { scan_id, item_ids } => inner
                .confirm(caller, &scan_id, &item_ids, parent)
                .map(ImportReply::Confirm),
            ImportRequest::Discard { scan_id } => {
                inner.discard(caller, &scan_id).map(ImportReply::Discard)
            }
            ImportRequest::List => inner.list().map(ImportReply::List),
            ImportRequest::InspectRunAccess { code_task_id } => inner
                .inspect_run_access(caller, &code_task_id)
                .map(ImportReply::InspectRunAccess),
            ImportRequest::InspectRevisions { code_task_id, page } => inner
                .inspect_revisions(caller, &code_task_id, page)
                .map(ImportReply::InspectRevisions),
        }
    }
}

impl HostInner {
    fn ensure_core(&mut self) -> Result<&mut ImportCore, HostError> {
        if self.core.is_none() {
            let Some(root) = self.store_root.as_ref() else {
                return Err(HostError::new("store-unavailable"));
            };
            if !root.is_absolute() {
                return Err(HostError::new("store-unavailable"));
            }
            if self.create_root {
                fs::create_dir_all(root).map_err(|_| HostError::new("store-unavailable"))?;
            } else if !root.is_dir() {
                return Err(HostError::new("store-unavailable"));
            }
            let core = ImportCore::open(root).map_err(|error| HostError::new(core_error_code(&error)))?;
            self.core = Some(core);
        }
        self.core
            .as_mut()
            .ok_or_else(|| HostError::new("store-unavailable"))
    }

    fn mark_consumed(&mut self, scan_id: &str) {
        if self.consumed.insert(scan_id.to_string()) {
            self.consumed_order.push_back(scan_id.to_string());
        }
        while self.consumed_order.len() > MAX_CONSUMED_HISTORY {
            if let Some(oldest) = self.consumed_order.pop_front() {
                self.consumed.remove(&oldest);
            }
        }
    }

    /// Read-only inspection: reuses the existing authoritative `ImportCore`
    /// (A2 single-write store lock + SQLite connection) and the RUN-B
    /// `RunAccessGate::view()` projection. It never mutates the registry,
    /// creates a scan, issues a grant/lease, or touches any executor.
    fn inspect_run_access(
        &mut self,
        caller: &CallerContext,
        code_task_id: &str,
    ) -> Result<RunInfoResult, HostError> {
        if !trusted_window_label(caller.window_label()) {
            return Err(HostError::new("host-untrusted-source"));
        }
        if !valid_code_task_id(code_task_id) {
            return Err(HostError::new("invalid-code-task-id"));
        }
        let core: &ImportCore = self.ensure_core()?;
        let gate = RunAccessGate::open(core, &PRODUCTION_RUN_REVIEW_POLICY)
            .map_err(|_| HostError::new("run-access-unavailable"))?;
        let view = gate
            .view(code_task_id)
            .map_err(|error| HostError::new(run_access_error_code(&error)))?;
        map_run_access_view(code_task_id, view)
    }

    /// Read-only revision/candidate inspection. Trusted caller, exact opaque id
    /// and bounded page are checked before touching the core; the core itself
    /// performs SELECT-only queries and re-verifies frozen payloads via handles.
    fn inspect_revisions(
        &mut self,
        caller: &CallerContext,
        code_task_id: &str,
        page: u32,
    ) -> Result<RevisionReviewResult, HostError> {
        if !trusted_window_label(caller.window_label()) {
            return Err(HostError::new("host-untrusted-source"));
        }
        if !valid_code_task_id(code_task_id) {
            return Err(HostError::new("invalid-code-task-id"));
        }
        if page == 0 || page > REVISION_REVIEW_MAX_PAGE {
            return Err(HostError::new("invalid-revision-page"));
        }
        let core: &ImportCore = self.ensure_core()?;
        let review = core
            .inspect_revisions(code_task_id, page)
            .map_err(|error| HostError::new(revision_review_error_code(&error)))?;
        map_revision_review_page(code_task_id, page, review)
    }

    fn expire_pending(&mut self, scan_id: &str) {
        if self.pending.remove(scan_id).is_some() {
            self.mark_consumed(scan_id);
            if let Some(core) = self.core.as_ref() {
                let _ = core.discard(scan_id);
            }
        }
    }

    fn pick_scan(
        &mut self,
        caller: &CallerContext,
        mode: ScanMode,
        parent: Option<&WebviewWindow>,
    ) -> Result<PickScanResult, HostError> {
        self.ensure_core()?;
        if self.pending.len() >= MAX_PENDING_SCANS {
            return Err(HostError::new("scan-busy"));
        }
        let Some(selected_path) = self
            .picker
            .pick_folder(mode, parent)
            .map_err(|error| HostError::new(error.code()))?
        else {
            return Ok(PickScanResult::Cancelled);
        };
        let core = self
            .core
            .as_ref()
            .ok_or_else(|| HostError::new("store-unavailable"))?;
        let outcome = core
            .scan_with_cancel(mode, &selected_path, &|| false)
            .map_err(|error| HostError::new(core_error_code(&error)))?;
        let receipt = outcome.receipt;
        if receipt.status == "cancelled" && receipt.items.is_empty() {
            return Ok(PickScanResult::Cancelled);
        }
        if receipt.items.is_empty() && receipt.status == "rejected" {
            return Err(HostError::new(scan_rejected_code(receipt.reason.as_deref())));
        }

        let mut items = Vec::with_capacity(receipt.items.len());
        let mut ready: HashMap<String, ReadyReview> = HashMap::new();
        for raw in &receipt.items {
            let mapped = map_review_item(raw);
            if mapped.status == ReviewStatus::Ready {
                if let (Some(task_id), Some(name)) = (mapped.task_id.clone(), mapped.name.clone()) {
                    ready.insert(
                        raw.item_id.clone(),
                        ReadyReview {
                            name,
                            task_id,
                            version_label: mapped.version_label.clone(),
                        },
                    );
                }
            }
            items.push(mapped);
        }
        let scan_id = receipt.scan_id;
        let digest = compute_review_digest(&scan_id, caller, mode, &items, &ready);
        let expiry = Instant::now()
            .checked_add(self.host_ttl)
            .ok_or_else(|| HostError::new("store-unavailable"))?;
        let phase = ScanPhase::Review;
        let approval = outcome.native_approval;
        self.pending.insert(
            scan_id.clone(),
            PendingScan {
                caller: caller.clone(),
                mode,
                review_digest: digest,
                ready,
                approval,
                expires_at: expiry,
                phase,
            },
        );
        Ok(PickScanResult::Review { scan_id, items })
    }

    fn confirm(
        &mut self,
        caller: &CallerContext,
        scan_id: &str,
        item_ids: &[String],
        parent: Option<&WebviewWindow>,
    ) -> Result<ConfirmResult, HostError> {
        if !valid_scan_id(scan_id) {
            return Err(HostError::new("invalid-scan-id"));
        }
        self.ensure_core()?;
        if self.consumed.contains(scan_id) {
            return Err(HostError::new("scan-already-confirmed"));
        }
        if item_ids.is_empty() {
            return Err(HostError::new("no-items-selected"));
        }
        if item_ids.len() > MAX_ITEM_IDS {
            return Err(HostError::new("too-many-items"));
        }
        let mut seen: HashSet<&str> = HashSet::with_capacity(item_ids.len());
        for item_id in item_ids {
            if !valid_item_id(item_id) {
                return Err(HostError::new("item-not-confirmable"));
            }
            if !seen.insert(item_id.as_str()) {
                return Err(HostError::new("duplicate-item-id"));
            }
        }

        let (bound_review_digest, bound_expires_at, selected) = {
            let Some(pending) = self.pending.get(scan_id) else {
                return Err(HostError::new("scan-not-found"));
            };
            if pending.caller != *caller {
                return Err(HostError::new("scan-not-owned"));
            }
            if pending.phase == ScanPhase::Confirming {
                return Err(HostError::new("scan-busy"));
            }
            if Instant::now() >= pending.expires_at {
                self.expire_pending(scan_id);
                return Err(HostError::new("approval-expired"));
            }
            let mut selected = Vec::with_capacity(item_ids.len());
            for item_id in item_ids {
                let Some(ready) = pending.ready.get(item_id) else {
                    return Err(HostError::new("item-not-confirmable"));
                };
                selected.push(SelectedReview {
                    item_id: item_id.clone(),
                    display_name: ready.name.clone(),
                    task_id: ready.task_id.clone(),
                    version_label: ready.version_label.clone(),
                });
            }
            if pending.approval.is_none() {
                return Err(HostError::new("item-not-confirmable"));
            }
            (
                pending.review_digest.clone(),
                pending.expires_at,
                selected,
            )
        };

        let approved_digest = compute_selection_digest(scan_id, caller, &selected);
        let prompt = ConsentPrompt {
            items: selected
                .iter()
                .map(|item| ConsentPromptItem {
                    display_name: item.display_name.clone(),
                    task_id: item.task_id.clone(),
                })
                .collect(),
        };

        if let Some(pending) = self.pending.get_mut(scan_id) {
            pending.phase = ScanPhase::Confirming;
        }
        let decision = match self.consent.confirm_registration(&prompt, parent) {
            Ok(decision) => decision,
            Err(error) => {
                self.reset_confirming(scan_id);
                return Err(HostError::new(error.code()));
            }
        };
        if decision != ConsentDecision::Accepted {
            self.reset_confirming(scan_id);
            return Ok(ConfirmResult::cancelled());
        }

        // Re-bind window, single scan, review digest, per-item ids and TTL after
        // the native affirmative receipt before touching the core.
        if self.consumed.contains(scan_id) {
            self.reset_confirming(scan_id);
            return Err(HostError::new("scan-already-confirmed"));
        }
        let recheck = {
            let Some(pending) = self.pending.get(scan_id) else {
                return Err(HostError::new("scan-not-found"));
            };
            if pending.caller != *caller {
                self.reset_confirming(scan_id);
                return Err(HostError::new("scan-not-owned"));
            }
            if pending.phase != ScanPhase::Confirming {
                return Err(HostError::new("scan-busy"));
            }
            if pending.review_digest != bound_review_digest || pending.expires_at != bound_expires_at {
                self.reset_confirming(scan_id);
                return Err(HostError::new("selection-invalid"));
            }
            if Instant::now() >= pending.expires_at {
                self.expire_pending(scan_id);
                return Err(HostError::new("approval-expired"));
            }
            let mut recheck = Vec::with_capacity(item_ids.len());
            for item_id in item_ids {
                let Some(ready) = pending.ready.get(item_id) else {
                    self.reset_confirming(scan_id);
                    return Err(HostError::new("item-not-confirmable"));
                };
                recheck.push(SelectedReview {
                    item_id: item_id.clone(),
                    display_name: ready.name.clone(),
                    task_id: ready.task_id.clone(),
                    version_label: ready.version_label.clone(),
                });
            }
            recheck
        };
        if compute_selection_digest(scan_id, caller, &recheck) != approved_digest {
            self.reset_confirming(scan_id);
            return Err(HostError::new("selection-invalid"));
        }

        let Some(pending) = self.pending.remove(scan_id) else {
            return Err(HostError::new("scan-not-found"));
        };
        self.mark_consumed(scan_id);
        let Some(approval) = pending.approval else {
            return Err(HostError::new("approval-invalid"));
        };
        let core = self
            .core
            .as_ref()
            .ok_or_else(|| HostError::new("store-unavailable"))?;
        match core.apply(scan_id, item_ids, &approval) {
            Ok(report) => Ok(map_apply_report(report)),
            Err(error) => Err(HostError::new(core_error_code(&error))),
        }
    }

    fn reset_confirming(&mut self, scan_id: &str) {
        if let Some(pending) = self.pending.get_mut(scan_id) {
            if pending.phase == ScanPhase::Confirming {
                pending.phase = ScanPhase::Review;
            }
        }
    }

    fn discard(&mut self, caller: &CallerContext, scan_id: &str) -> Result<DiscardResult, HostError> {
        if !valid_scan_id(scan_id) {
            return Err(HostError::new("invalid-scan-id"));
        }
        self.ensure_core()?;
        if self.consumed.contains(scan_id) {
            return Err(HostError::new("scan-already-confirmed"));
        }
        {
            let Some(pending) = self.pending.get(scan_id) else {
                return Err(HostError::new("scan-not-found"));
            };
            if pending.caller != *caller {
                return Err(HostError::new("scan-not-owned"));
            }
            if pending.phase == ScanPhase::Confirming {
                return Err(HostError::new("scan-busy"));
            }
        }
        self.pending.remove(scan_id);
        let core = self
            .core
            .as_ref()
            .ok_or_else(|| HostError::new("store-unavailable"))?;
        core.discard(scan_id)
            .map_err(|error| HostError::new(core_error_code(&error)))?;
        Ok(DiscardResult { status: "discarded" })
    }

    fn list(&mut self) -> Result<ListResult, HostError> {
        let core = self.ensure_core()?;
        // A's frozen C1 DTO (`TaskListProjection`) is the single authority for
        // list rows and verified candidate counts; no second DB connection.
        let rows = core
            .list_projection()
            .map_err(|error| HostError::new(core_error_code(&error)))?;
        let mut tasks = Vec::with_capacity(rows.len());
        for row in rows {
            tasks.push(map_projection_row(row)?);
        }
        Ok(ListResult { status: "ok", tasks })
    }
}

// ---------------------------------------------------------------------------
// Mapping helpers (A's receipts -> B's protocol)
// ---------------------------------------------------------------------------

fn map_review_item(raw: &ReceiptItem) -> ReviewItem {
    let status = match raw.status.as_str() {
        "ready" => ReviewStatus::Ready,
        "duplicate" => ReviewStatus::Duplicate,
        "conflict" => ReviewStatus::Conflict,
        "unsupported" => ReviewStatus::Unsupported,
        "rejected" => {
            if raw.reason.as_deref() == Some("batch_id_content_conflict") {
                ReviewStatus::Conflict
            } else {
                ReviewStatus::Invalid
            }
        }
        _ => ReviewStatus::Invalid,
    };
    let task_id = raw
        .task_id
        .as_deref()
        .map(|value| sanitize_task_id(value))
        .filter(|value| !value.is_empty());
    let name = sanitize_host_text(&raw.title, MAX_NAME_CHARS);
    let name = if name.is_empty() { None } else { Some(name) };
    let version_label = raw
        .version_label
        .as_deref()
        .map(|value| sanitize_host_text(value, MAX_VERSION_CHARS))
        .filter(|value| !value.is_empty());
    ReviewItem {
        item_id: raw.item_id.clone(),
        task_id,
        name,
        version_label,
        status,
        reason: safe_reason(raw.reason.as_deref()),
    }
}

fn map_apply_report(report: product_import_native::ApplyReport) -> ConfirmResult {
    let items = report
        .items
        .into_iter()
        .map(|item: ApplyItemResult| {
            let (status, reason) = match item.status.as_str() {
                "registered" => (ConfirmItemStatus::Registered, None),
                "candidate_added" => (ConfirmItemStatus::Candidate, None),
                "skipped_duplicate" => (ConfirmItemStatus::Duplicate, None),
                _ => (ConfirmItemStatus::Failed, safe_reason(item.reason.as_deref())),
            };
            ConfirmItem {
                item_id: item.item_id,
                status,
                reason,
            }
        })
        .collect();
    ConfirmResult {
        status: ConfirmStatus::Registered,
        items,
    }
}

fn map_projection_row(projection: TaskListProjection) -> Result<CodeTaskRow, HostError> {
    // A's `list_projection` always emits `not_ready`; any other readiness is a
    // contract break and fails closed instead of being shown as healthy.
    if projection.readiness != product_import_native::TASK_LIST_READINESS_NOT_READY {
        return Err(HostError::new("registry-integrity-error"));
    }
    let task_id = sanitize_task_id(&projection.task_id);
    if task_id.is_empty() || !valid_code_task_id(&projection.code_task_id) {
        return Err(HostError::new("registry-integrity-error"));
    }
    let display_name = sanitize_host_text(&projection.display_name, MAX_NAME_CHARS);
    if display_name.is_empty() {
        return Err(HostError::new("registry-integrity-error"));
    }
    let version_label = sanitize_host_text(&projection.version_label, MAX_VERSION_CHARS);
    if version_label.is_empty() {
        return Err(HostError::new("registry-integrity-error"));
    }
    let candidate_count = usize::try_from(projection.candidate_count)
        .map_err(|_| HostError::new("registry-integrity-error"))?;
    Ok(CodeTaskRow {
        task_id,
        code_task_id: projection.code_task_id,
        display_name,
        version_label,
        candidate_count,
        readiness: "not_ready",
    })
}

/// A's opaque UI identity: `ct-` plus 64 lowercase hex characters.
pub fn valid_code_task_id(value: &str) -> bool {
    value
        .strip_prefix("ct-")
        .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f')))
}

// ---------------------------------------------------------------------------
// Ids, digests, sanitization and fixed error mapping
// ---------------------------------------------------------------------------

pub fn valid_scan_id(value: &str) -> bool {
    value
        .strip_prefix("s-")
        .is_some_and(is_lower_hex_32)
}

pub fn valid_item_id(value: &str) -> bool {
    value
        .strip_prefix("i-")
        .is_some_and(is_lower_hex_32)
}

fn is_lower_hex_32(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn hash_segment(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_be_bytes());
    hasher.update(bytes);
}

fn hash_optional(hasher: &mut Sha256, value: Option<&str>) {
    match value {
        Some(text) => {
            hasher.update([1u8]);
            hash_segment(hasher, text.as_bytes());
        }
        None => hasher.update([0u8]),
    }
}

fn finalize_hex(hasher: Sha256) -> String {
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

fn compute_review_digest(
    scan_id: &str,
    caller: &CallerContext,
    mode: ScanMode,
    items: &[ReviewItem],
    ready: &HashMap<String, ReadyReview>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(REVIEW_DIGEST_DOMAIN);
    hash_segment(&mut hasher, scan_id.as_bytes());
    hash_segment(&mut hasher, caller.window_label().as_bytes());
    hash_segment(&mut hasher, caller.origin().as_bytes());
    hash_segment(&mut hasher, caller.path().as_bytes());
    hasher.update([match mode {
        ScanMode::Single => 1u8,
        ScanMode::Batch => 2u8,
    }]);
    hasher.update((items.len() as u64).to_be_bytes());
    for item in items {
        hash_segment(&mut hasher, item.item_id.as_bytes());
        hasher.update([match item.status {
            ReviewStatus::Ready => 1u8,
            ReviewStatus::Duplicate => 2u8,
            ReviewStatus::Conflict => 3u8,
            ReviewStatus::Unsupported => 4u8,
            ReviewStatus::Invalid => 5u8,
        }]);
        hash_optional(&mut hasher, item.task_id.as_deref());
        hash_optional(&mut hasher, item.name.as_deref());
        hash_optional(&mut hasher, item.version_label.as_deref());
        hash_optional(&mut hasher, item.reason.as_deref());
    }
    let mut ready_ids: Vec<&String> = ready.keys().collect();
    ready_ids.sort();
    hasher.update((ready_ids.len() as u64).to_be_bytes());
    for item_id in ready_ids {
        let entry = &ready[item_id];
        hash_segment(&mut hasher, item_id.as_bytes());
        hash_segment(&mut hasher, entry.name.as_bytes());
        hash_segment(&mut hasher, entry.task_id.as_bytes());
        hash_optional(&mut hasher, entry.version_label.as_deref());
    }
    finalize_hex(hasher)
}

fn compute_selection_digest(scan_id: &str, caller: &CallerContext, selected: &[SelectedReview]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(SELECTION_DIGEST_DOMAIN);
    hash_segment(&mut hasher, scan_id.as_bytes());
    hash_segment(&mut hasher, caller.window_label().as_bytes());
    hash_segment(&mut hasher, caller.origin().as_bytes());
    hash_segment(&mut hasher, caller.path().as_bytes());
    hasher.update((selected.len() as u64).to_be_bytes());
    for item in selected {
        hash_segment(&mut hasher, item.item_id.as_bytes());
        hash_segment(&mut hasher, item.display_name.as_bytes());
        hash_segment(&mut hasher, item.task_id.as_bytes());
        hash_optional(&mut hasher, item.version_label.as_deref());
    }
    finalize_hex(hasher)
}

fn sanitize_task_id(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return String::new();
    }
    if !trimmed
        .bytes()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        return String::new();
    }
    trimmed.to_string()
}

/// Sanitize host text before returning it to the renderer: collapse control
/// whitespace, redact path-like fragments and cap length. Mirrors B's
/// `sanitizeHostText` intent without letting regex-style backtracking in.
pub fn sanitize_host_text(value: &str, max_chars: usize) -> String {
    let mut cleaned = String::with_capacity(value.len());
    for ch in value.chars() {
        if ch.is_control() {
            cleaned.push(' ');
        } else {
            cleaned.push(ch);
        }
    }
    let trimmed = cleaned.trim();
    let bytes = trimmed.as_bytes();
    let mut cut: Option<usize> = None;
    for index in 0..bytes.len() {
        // `bytes[index]` is ASCII here, so `index` is a UTF-8 char boundary and the
        // preceding fullwidth colon can be inspected as a char instead of a byte.
        let drive_like = index + 2 < bytes.len()
            && bytes[index].is_ascii_alphabetic()
            && bytes[index + 1] == b':'
            && matches!(bytes[index + 2], b'\\' | b'/');
        if drive_like {
            let prev_ok = index == 0
                || trimmed[..index]
                    .chars()
                    .next_back()
                    .map_or(true, |ch| ch.is_whitespace() || matches!(ch, '(' | ':' | '：'));
            if prev_ok {
                cut = Some(index);
                break;
            }
        }
        if index + 1 < bytes.len() && bytes[index] == b'\\' && bytes[index + 1] == b'\\' {
            cut = Some(index);
            break;
        }
        if index == 0 && bytes[index] == b'/' {
            cut = Some(0);
            break;
        }
        if bytes[index] == b'\\' {
            let rest = &trimmed[index + 1..];
            for prefix in ["Users", "users", "home", "root", "Windows", "Program", "Temp", "tmp"] {
                if rest.starts_with(prefix) {
                    cut = Some(index);
                    break;
                }
            }
            if cut.is_some() {
                break;
            }
        }
    }
    let mut out = match cut {
        Some(index) => format!("{}[已隐藏本机路径]", trimmed[..index].trim_end()),
        None => trimmed.to_string(),
    };
    if out.chars().count() > max_chars {
        let truncated: String = out.chars().take(max_chars.saturating_sub(1)).collect();
        out = format!("{truncated}…");
    }
    out
}

/// Only closed, identifier-shaped reason codes are forwarded. Anything else
/// (including OS text or paths) is dropped rather than echoed.
fn safe_reason(reason: Option<&str>) -> Option<String> {
    let reason = reason?;
    if reason.is_empty() || reason.len() > MAX_REASON_CHARS {
        return None;
    }
    if reason
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':'))
    {
        Some(reason.to_string())
    } else {
        None
    }
}

fn run_access_error_code(error: &RunAccessError) -> &'static str {
    match error {
        RunAccessError::InvalidCodeTaskId => "invalid-code-task-id",
        RunAccessError::Storage(_) => "store-unavailable",
        _ => "run-access-unavailable",
    }
}

/// Pure projection from RUN-B's five-field view to the minimal RUN-C wire DTO.
/// Only closed states are accepted; an unknown reason fails closed instead of
/// inventing an "unreviewed" or "reviewed" result. Reviewed content never flips
/// any runtime/action flag: execution stays disabled in this phase.
pub fn map_run_access_view(
    expected_code_task_id: &str,
    view: RunAccessView,
) -> Result<RunInfoResult, HostError> {
    if !valid_code_task_id(expected_code_task_id) || view.code_task_id != expected_code_task_id {
        return Err(HostError::new("run-access-unavailable"));
    }
    let state = if view.allowed {
        if view.reason.is_some() {
            return Err(HostError::new("run-access-unavailable"));
        }
        RunContentReviewState::Reviewed
    } else {
        match view.reason.as_deref() {
            Some("not_registered") => RunContentReviewState::NotRegistered,
            Some("not_reviewed") => RunContentReviewState::NotReviewed,
            Some("archive_integrity_failed") => RunContentReviewState::ArchiveIntegrityFailed,
            _ => return Err(HostError::new("run-access-unavailable")),
        }
    };
    let version_label = if state == RunContentReviewState::NotRegistered {
        None
    } else {
        let label = sanitize_host_text(&view.version_label, MAX_VERSION_CHARS);
        if label.is_empty() {
            None
        } else {
            Some(label)
        }
    };
    let scope = sanitize_host_text(&view.license_scope, MAX_RUN_SCOPE_CHARS);
    let license_scope = if scope.is_empty() { None } else { Some(scope) };
    Ok(RunInfoResult {
        status: "ok",
        code_task_id: expected_code_task_id.to_string(),
        content_review: RunContentReview {
            state,
            passed: state == RunContentReviewState::Reviewed,
            version_label,
            license_scope,
        },
        executor: TrustedOfflineRuntime {
            trusted_runtime_available: TRUSTED_RUNTIME_AVAILABLE,
            executor_available: TRUSTED_OFFLINE_EXECUTOR_AVAILABLE,
            interpreter_available: TRUSTED_OFFLINE_INTERPRETER_AVAILABLE,
            blocker: RUN_BLOCKED_TRUSTED_RUNTIME,
        },
        actions: RunAvailableActions {
            run: false,
            pause: false,
            resume: false,
            stop: false,
        },
    })
}

fn revision_review_error_code(error: &RevisionReviewError) -> &'static str {
    match error {
        RevisionReviewError::InvalidCodeTaskId => "invalid-code-task-id",
        RevisionReviewError::NotFound => "revision-not-found",
        RevisionReviewError::PageOutOfRange => "invalid-revision-page",
        RevisionReviewError::CurrentUnverifiable => "revision-current-unverifiable",
        RevisionReviewError::RegistryIntegrity => "registry-integrity-error",
        RevisionReviewError::Storage => "store-unavailable",
    }
}

const MAX_SAFE_WIRE_INTEGER: u64 = 9_007_199_254_740_991;

fn safe_wire_u64(value: u64) -> Result<u64, HostError> {
    if value > MAX_SAFE_WIRE_INTEGER {
        return Err(HostError::new("registry-integrity-error"));
    }
    Ok(value)
}

fn safe_revision_label(raw: Option<&str>, revision_id: i64) -> Result<String, HostError> {
    if revision_id <= 0 || revision_id as u64 > MAX_SAFE_WIRE_INTEGER {
        return Err(HostError::new("registry-integrity-error"));
    }
    let fallback = format!("revision-{revision_id}");
    let Some(raw) = raw else {
        return Ok(fallback);
    };
    let cleaned = sanitize_host_text(raw, MAX_VERSION_CHARS);
    if cleaned.is_empty() {
        Ok(fallback)
    } else {
        Ok(cleaned)
    }
}

fn valid_short_digest(value: &str) -> bool {
    value.len() == 12
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

/// Pure projection from the native read-only page to the closed wire DTO.
/// Verifies the page arithmetic twice, rejects mixed verifiable/null candidate
/// rows, sanitizes labels and never forwards ids/paths/digests/manifests.
pub fn map_revision_review_page(
    expected_code_task_id: &str,
    requested_page: u32,
    page: RevisionReviewPage,
) -> Result<RevisionReviewResult, HostError> {
    if !valid_code_task_id(expected_code_task_id) {
        return Err(HostError::new("invalid-code-task-id"));
    }
    if requested_page == 0 || requested_page > REVISION_REVIEW_MAX_PAGE {
        return Err(HostError::new("invalid-revision-page"));
    }
    if page.code_task_id != expected_code_task_id
        || page.page != requested_page
        || page.page_size != REVISION_REVIEW_PAGE_SIZE
        || page.candidates.len() > REVISION_REVIEW_PAGE_SIZE as usize
    {
        return Err(HostError::new("registry-integrity-error"));
    }

    let total_candidates = safe_wire_u64(page.total_candidates)?;
    let page_size = u64::from(REVISION_REVIEW_PAGE_SIZE);
    if page.total_pages > u64::from(REVISION_REVIEW_MAX_PAGE)
        || total_candidates > u64::from(REVISION_REVIEW_MAX_PAGE) * page_size
    {
        return Err(HostError::new("registry-integrity-error"));
    }
    let expected_total_pages = if total_candidates == 0 {
        0
    } else {
        (total_candidates + page_size - 1) / page_size
    };
    if page.total_pages != expected_total_pages {
        return Err(HostError::new("registry-integrity-error"));
    }
    if total_candidates == 0 {
        if requested_page != 1 || !page.candidates.is_empty() {
            return Err(HostError::new("registry-integrity-error"));
        }
    } else {
        let requested = u64::from(requested_page);
        if requested > page.total_pages {
            return Err(HostError::new("registry-integrity-error"));
        }
        let offset = (requested - 1) * page_size;
        let expected_count = std::cmp::min(page_size, total_candidates - offset);
        if page.candidates.len() as u64 != expected_count {
            return Err(HostError::new("registry-integrity-error"));
        }
    }

    if page.current.revision_id <= 0 || !valid_short_digest(&page.current.digest_short) {
        return Err(HostError::new("registry-integrity-error"));
    }
    let current_label =
        safe_revision_label(page.current.version_label.as_deref(), page.current.revision_id)?;
    let current = RevisionReviewCurrentView {
        role: "active",
        revision_id: page.current.revision_id,
        version_label: current_label,
        active: true,
        candidate: false,
        verifiable: true,
        file_count: safe_wire_u64(page.current.file_count)?,
        total_bytes: safe_wire_u64(page.current.total_bytes)?,
        digest_short: page.current.digest_short,
    };

    let mut seen_revision_ids = HashSet::with_capacity(page.candidates.len() + 1);
    seen_revision_ids.insert(page.current.revision_id);
    let mut candidates = Vec::with_capacity(page.candidates.len());
    for candidate in page.candidates {
        if candidate.revision_id <= 0 || !seen_revision_ids.insert(candidate.revision_id) {
            return Err(HostError::new("registry-integrity-error"));
        }
        let label = safe_revision_label(candidate.version_label.as_deref(), candidate.revision_id)?;
        let view = if candidate.verifiable {
            let file_count = safe_wire_u64(
                candidate
                    .file_count
                    .ok_or_else(|| HostError::new("registry-integrity-error"))?,
            )?;
            let total_bytes = safe_wire_u64(
                candidate
                    .total_bytes
                    .ok_or_else(|| HostError::new("registry-integrity-error"))?,
            )?;
            let digest_short = candidate
                .digest_short
                .ok_or_else(|| HostError::new("registry-integrity-error"))?;
            if !valid_short_digest(&digest_short) {
                return Err(HostError::new("registry-integrity-error"));
            }
            let added = safe_wire_u64(
                candidate
                    .added
                    .ok_or_else(|| HostError::new("registry-integrity-error"))?,
            )?;
            let deleted = safe_wire_u64(
                candidate
                    .deleted
                    .ok_or_else(|| HostError::new("registry-integrity-error"))?,
            )?;
            let modified = safe_wire_u64(
                candidate
                    .modified
                    .ok_or_else(|| HostError::new("registry-integrity-error"))?,
            )?;
            RevisionReviewCandidateView {
                role: "candidate",
                revision_id: candidate.revision_id,
                version_label: label,
                active: false,
                candidate: true,
                verifiable: true,
                file_count: Some(file_count),
                total_bytes: Some(total_bytes),
                digest_short: Some(digest_short),
                added: Some(added),
                deleted: Some(deleted),
                modified: Some(modified),
            }
        } else {
            if candidate.file_count.is_some()
                || candidate.total_bytes.is_some()
                || candidate.digest_short.is_some()
                || candidate.added.is_some()
                || candidate.deleted.is_some()
                || candidate.modified.is_some()
            {
                return Err(HostError::new("registry-integrity-error"));
            }
            RevisionReviewCandidateView {
                role: "candidate",
                revision_id: candidate.revision_id,
                version_label: label,
                active: false,
                candidate: true,
                verifiable: false,
                file_count: None,
                total_bytes: None,
                digest_short: None,
                added: None,
                deleted: None,
                modified: None,
            }
        };
        candidates.push(view);
    }

    Ok(RevisionReviewResult {
        status: "ok",
        code_task_id: expected_code_task_id.to_string(),
        scope: "static_candidate_diff_only",
        review_passed: false,
        runnable: false,
        current,
        candidates,
        page: requested_page,
        page_size: REVISION_REVIEW_PAGE_SIZE,
        total_candidates,
        total_pages: page.total_pages,
    })
}

fn core_error_code(error: &CoreError) -> &'static str {
    match error {
        CoreError::Configuration(_) => "selection-invalid",
        CoreError::StoreBusy => "store-busy",
        CoreError::Storage(_) => "storage-error",
        CoreError::Database(_) => "storage-error",
        CoreError::ScanMissing => "scan-not-found",
        CoreError::ApprovalInvalid => "approval-invalid",
        CoreError::ApprovalExpired => "approval-expired",
        CoreError::ApprovalConsumed => "scan-already-confirmed",
        CoreError::InvalidSelection(_) => "selection-invalid",
        CoreError::Cancelled => "cancelled",
    }
}

fn scan_rejected_code(reason: Option<&str>) -> &'static str {
    match reason {
        Some("limit_root_entries") | Some("limit_batch_entries") => "scan-limit-entries",
        Some("limit_batch_items") => "scan-limit-batch-items",
        Some("limit_batch_bytes") => "scan-limit-batch-bytes",
        _ => "scan-rejected",
    }
}

// ---------------------------------------------------------------------------
// The single production IPC command exposed in `src/main.rs`
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn code_task_flow_v1(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    state: tauri::State<'_, CodeTaskImportHost>,
) -> Result<serde_json::Value, String> {
    let caller = CallerContext::from_window(&window).map_err(HostError::code_to_string)?;
    let parsed = {
        let body = match request.body() {
            tauri::ipc::InvokeBody::Json(value) => value,
            _ => return Err("host-invalid-request".to_string()),
        };
        if body
            .as_object()
            .is_none_or(|object| object.len() != 1 || !object.contains_key("request"))
        {
            return Err("host-invalid-request".to_string());
        }
        let inner = body
            .get("request")
            .ok_or_else(|| "host-invalid-request".to_string())?;
        code_task_flow::parse_flow_request(inner).map_err(HostError::code_to_string)?
    };
    let host = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || host.handle_flow_request(&caller, parsed))
        .await
        .map_err(|_| "flow-unavailable".to_string())?
        .map_err(HostError::code_to_string)
}

#[tauri::command]
pub fn code_task_import_v1(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    state: tauri::State<'_, CodeTaskImportHost>,
) -> Result<serde_json::Value, String> {
    let caller = CallerContext::from_window(&window).map_err(HostError::code_to_string)?;
    let body = match request.body() {
        tauri::ipc::InvokeBody::Json(value) => value,
        _ => return Err("host-invalid-request".to_string()),
    };
    let envelope = parse_request_envelope(body).ok_or_else(|| "host-invalid-request".to_string())?;
    let reply = state
        .handle(&caller, envelope.request, Some(&window))
        .map_err(HostError::code_to_string)?;
    serde_json::to_value(reply).map_err(|_| "host-response-unavailable".to_string())
}

impl HostError {
    pub fn code_to_string(self) -> String {
        self.code.to_string()
    }
}