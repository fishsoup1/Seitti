// Pure-std, read-only storage scope scanner. Dependency-free for direct `rustc --test`.
// Only metadata and directory listings are accessed; file contents are never read.
// Measurement semantics: `logicalBytes` = sum of regular file logical lengths (Metadata::len),
// counted once per encountered directory entry (hard links are not deduplicated, sparse files
// are not charged their allocated cluster size). It is NOT allocated disk space or reclaimable space.

use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

#[cfg(windows)]
use std::{
    ffi::OsStr,
    io,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
    },
    path::{Component, Prefix},
    time::Instant,
};

pub const DB_FILENAME: &str = "opensilk.sqlite";

const MAX_ENTRIES_DEFAULT: usize = 50_000;
const MAX_DEPTH_DEFAULT: usize = 12;
// Cooperative check between items, not a hard OS timeout on a blocked syscall.
const MAX_DURATION_DEFAULT: Duration = Duration::from_millis(1500);

// Windows GetDriveTypeW return codes (winbase.h).
#[cfg(test)]
const DRIVE_UNKNOWN_CODE: u32 = 0;
#[cfg(test)]
const DRIVE_NO_ROOT_DIR_CODE: u32 = 1;
const DRIVE_REMOVABLE_CODE: u32 = 2;
const DRIVE_FIXED_CODE: u32 = 3;
#[cfg(test)]
const DRIVE_REMOTE_CODE: u32 = 4;
#[cfg(test)]
const DRIVE_CDROM_CODE: u32 = 5;
const DRIVE_RAMDISK_CODE: u32 = 6;

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetDriveTypeW(lpRootPathName: *const u16) -> u32;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageScope {
    Database,
    Cache,
}

impl StorageScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Database => "database",
            Self::Cache => "cache",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ScanLimits {
    pub max_entries: usize,
    pub max_depth: usize,
    pub max_duration: Duration,
}

impl Default for ScanLimits {
    fn default() -> Self {
        Self {
            max_entries: MAX_ENTRIES_DEFAULT,
            max_depth: MAX_DEPTH_DEFAULT,
            max_duration: MAX_DURATION_DEFAULT,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopeSummary {
    pub scope: StorageScope,
    pub status: &'static str,
    pub bytes: Option<u64>,
    pub bytes_complete: bool,
    pub measurement_kind: &'static str,
    pub file_count: u64,
    pub directory_count: u64,
    pub entries_scanned: u64,
    pub reparse_skipped: u64,
    pub non_regular_skipped: u64,
    pub error_count: u64,
    pub missing_sidecars: u64,
    pub truncated: bool,
    pub truncated_reasons: Vec<&'static str>,
    pub reason_code: &'static str,
    pub reason: &'static str,
    /// True only on Windows when ancestor handles and the selected scope anchor (DB main
    /// file or cache directory root) were validated and held for the performed operation.
    /// Always false on missing/unavailable/non-Windows results.
    pub path_pinned: bool,
}

impl ScopeSummary {
    fn new(
        scope: StorageScope,
        status: &'static str,
        bytes: Option<u64>,
        bytes_complete: bool,
        reason_code: &'static str,
        reason: &'static str,
    ) -> Self {
        Self {
            scope,
            status,
            bytes,
            bytes_complete,
            measurement_kind: "logicalBytes",
            file_count: 0,
            directory_count: 0,
            entries_scanned: 0,
            reparse_skipped: 0,
            non_regular_skipped: 0,
            error_count: 0,
            missing_sidecars: 0,
            truncated: false,
            truncated_reasons: Vec::new(),
            reason_code,
            reason,
            path_pinned: false,
        }
    }

    fn unavailable(scope: StorageScope, reason_code: &'static str, reason: &'static str) -> Self {
        Self::new(scope, "unavailable", None, false, reason_code, reason)
    }
}

/// Local non-network volume classes only:
/// - DRIVE_FIXED (3): local HDD/SSD volumes (and `subst` aliases to local folders).
/// - DRIVE_RAMDISK (6): local memory-backed block volume.
/// - DRIVE_REMOVABLE (2): local removable media bus (USB card readers etc.), not network redirectors.
/// Rejected: DRIVE_REMOTE (4, network SMB/WebDAV/mapped drives), DRIVE_CDROM (5, optical media),
/// DRIVE_NO_ROOT_DIR (1), DRIVE_UNKNOWN (0), and any unknown/other future code.
fn is_allowed_local_drive_type(code: u32) -> bool {
    matches!(
        code,
        DRIVE_FIXED_CODE | DRIVE_RAMDISK_CODE | DRIVE_REMOVABLE_CODE
    )
}

#[cfg(windows)]
fn drive_type_code_for_root(root: &Path) -> u32 {
    let mut wide: Vec<u16> = root.as_os_str().encode_wide().collect();
    wide.push(0);
    unsafe { GetDriveTypeW(wide.as_ptr()) }
}

#[cfg(windows)]
fn is_slash_unit(unit: u16) -> bool {
    unit == b'\\' as u16 || unit == b'/' as u16
}

#[cfg(windows)]
fn is_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & 0x400 != 0
}

/// Validates raw Windows path segments (without relying on Path::components normalization)
/// and returns `(volume_root D:\, [D:\, D:\seg1, D:\seg1\seg2, ...])` where every prefix is absolute.
#[cfg(windows)]
fn volume_root_and_prefixes(path: &Path) -> Result<(PathBuf, Vec<PathBuf>), &'static str> {
    if !path.is_absolute() {
        return Err("workspace_not_absolute");
    }
    let mut comps = path.components();
    let drive = match comps.next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(letter) => letter,
            _ => return Err("workspace_network_or_verbatim"),
        },
        _ => return Err("workspace_not_absolute"),
    };
    if !matches!(comps.next(), Some(Component::RootDir)) {
        return Err("workspace_drive_relative");
    }

    let raw: Vec<u16> = path.as_os_str().encode_wide().collect();
    if raw.len() < 3
        || raw[0] != u16::from(drive)
        || raw[1] != b':' as u16
        || !is_slash_unit(raw[2])
    {
        return Err("workspace_drive_relative");
    }

    // Raw segment checks catch '.' which Path::components() normalizes away, plus '..' , ADS colons,
    // trailing dot/space names and empty interior segments (doubled separators).
    let mut idx = 3usize;
    while idx < raw.len() {
        if is_slash_unit(raw[idx]) {
            // A single trailing separator is allowed; a second consecutive separator is empty segment.
            if idx + 1 == raw.len() {
                break;
            }
            return Err("workspace_non_normal_path");
        }
        let mut end = idx;
        while end < raw.len() && !is_slash_unit(raw[end]) {
            end += 1;
        }
        let seg = &raw[idx..end];
        let is_dot = seg.len() == 1 && seg[0] == b'.' as u16;
        let is_dotdot = seg.len() == 2 && seg[0] == b'.' as u16 && seg[1] == b'.' as u16;
        if is_dotdot {
            return Err("workspace_escapes_root");
        }
        if is_dot
            || seg.last() == Some(&(b'.' as u16))
            || seg.last() == Some(&(b' ' as u16))
            || seg.contains(&(b':' as u16))
        {
            return Err("workspace_non_normal_path");
        }
        idx = end;
    }

    let root_wide = [u16::from(drive), b':' as u16, b'\\' as u16];
    let root = PathBuf::from(OsString::from_wide(&root_wide));
    if !root.is_absolute() || root.parent().is_some() {
        return Err("workspace_invalid_volume_root");
    }

    let mut cur = root.clone();
    let mut prefixes = vec![root.clone()];
    for comp in path.components().skip(2) {
        match comp {
            Component::Normal(part) => {
                cur.push(part);
                if !cur.is_absolute() {
                    return Err("workspace_non_absolute_prefix");
                }
                prefixes.push(cur.clone());
            }
            _ => return Err("workspace_non_normal_path"),
        }
    }
    if prefixes.first() != Some(&root) || !prefixes.iter().all(|p| p.is_absolute()) {
        return Err("workspace_non_absolute_prefix");
    }
    Ok((root, prefixes))
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExpectedKind {
    Dir,
    File,
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NodeError {
    NotFound,
    Reparse,
    NonRegular,
    Io,
}

#[cfg(windows)]
fn map_io_error(err: io::Error) -> NodeError {
    if err.kind() == io::ErrorKind::NotFound {
        NodeError::NotFound
    } else {
        NodeError::Io
    }
}

#[cfg(windows)]
fn open_nofollow_handle(path: &Path, expected: ExpectedKind) -> io::Result<fs::File> {
    // Deliberately omit FILE_SHARE_DELETE (0x4) so opened directories cannot be renamed/deleted
    // underneath us. OPEN_REPARSE_POINT opens a link itself rather than following its target.
    const FILE_READ_ATTRIBUTES: u32 = 0x0080;
    const FILE_SHARE_READ: u32 = 0x0001;
    const FILE_SHARE_WRITE: u32 = 0x0002;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

    let mut flags = FILE_FLAG_OPEN_REPARSE_POINT;
    if expected == ExpectedKind::Dir {
        flags |= FILE_FLAG_BACKUP_SEMANTICS;
    }
    let mut options = fs::OpenOptions::new();
    options
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(flags);
    options.open(path)
}

/// Validates with non-following `symlink_metadata`, then opens a non-following handle and
/// re-validates the metadata of the opened object itself.
#[cfg(windows)]
fn open_validated(
    path: &Path,
    expected: ExpectedKind,
) -> Result<(fs::File, fs::Metadata), NodeError> {
    let pre = fs::symlink_metadata(path).map_err(map_io_error)?;
    if is_reparse(&pre) {
        return Err(NodeError::Reparse);
    }
    let kind_ok = match expected {
        ExpectedKind::Dir => pre.is_dir(),
        ExpectedKind::File => pre.is_file(),
    };
    if !kind_ok {
        return Err(NodeError::NonRegular);
    }

    let file = open_nofollow_handle(path, expected).map_err(map_io_error)?;
    let meta = file.metadata().map_err(map_io_error)?;
    if is_reparse(&meta) {
        return Err(NodeError::Reparse);
    }
    let handle_kind_ok = match expected {
        ExpectedKind::Dir => meta.is_dir(),
        ExpectedKind::File => meta.is_file(),
    };
    if !handle_kind_ok {
        return Err(NodeError::NonRegular);
    }

    Ok((file, meta))
}

#[cfg(windows)]
fn workspace_issue_summary(
    scope: StorageScope,
    status: &'static str,
    code: &'static str,
    text: &'static str,
    io_error: bool,
) -> ScopeSummary {
    let mut s = ScopeSummary::new(scope, status, None, false, code, text);
    if io_error {
        s.error_count = 1;
    }
    s
}

#[cfg(windows)]
/// Opens and holds every absolute ancestor handle from volume root `D:\` down to workspace
/// (no FILE_SHARE_DELETE), preventing any ancestor component from being renamed/replaced.
fn open_workspace_chain(
    workspace: &Path,
    scope: StorageScope,
) -> (Vec<fs::File>, Option<ScopeSummary>) {
    let (volume_root, prefixes) = match volume_root_and_prefixes(workspace) {
        Ok(ok) => ok,
        Err(code) => {
            let text = match code {
                "workspace_not_absolute"
                | "workspace_drive_relative"
                | "workspace_invalid_volume_root"
                | "workspace_non_absolute_prefix" => "工作区不是本地绝对路径，已拒绝扫描",
                "workspace_network_or_verbatim" => "工作区为 UNC 或扩展设备路径，已拒绝扫描",
                _ => "工作区包含点段、上级段、ADS 冒号或异常路径段，已拒绝扫描",
            };
            return (
                Vec::new(),
                Some(workspace_issue_summary(
                    scope,
                    "unavailable",
                    code,
                    text,
                    false,
                )),
            );
        }
    };

    // Classify volume root before touching any workspace descendant. Rejects mapped network drives.
    let drive_type = drive_type_code_for_root(&volume_root);
    if !is_allowed_local_drive_type(drive_type) {
        return (
            Vec::new(),
            Some(workspace_issue_summary(
                scope,
                "unavailable",
                "workspace_drive_type_rejected",
                "卷类型不是允许的本地磁盘类型（拒绝网络映射盘、光驱或未知卷）",
                false,
            )),
        );
    }

    let mut handles = Vec::with_capacity(prefixes.len());
    for (idx, prefix) in prefixes.iter().enumerate() {
        if !prefix.is_absolute() || prefix.to_string_lossy().ends_with(':') {
            return (
                Vec::new(),
                Some(workspace_issue_summary(
                    scope,
                    "unavailable",
                    "workspace_non_absolute_prefix",
                    "内部路径前缀不是绝对路径，已安全停止",
                    false,
                )),
            );
        }
        let is_workspace_root = idx + 1 == prefixes.len();
        match open_validated(prefix, ExpectedKind::Dir) {
            Ok((file, _)) => handles.push(file),
            Err(NodeError::NotFound) => {
                return (
                    Vec::new(),
                    Some(workspace_issue_summary(
                        scope,
                        "missing",
                        "workspace_missing",
                        "工作区目录不存在，大小未知（非 0 字节）",
                        false,
                    )),
                );
            }
            Err(NodeError::Reparse) => {
                let (code, text) = if is_workspace_root {
                    (
                        "workspace_root_reparse_rejected",
                        "工作区根本身是符号链接或重解析点，已拒绝扫描",
                    )
                } else {
                    (
                        "workspace_ancestor_reparse_rejected",
                        "工作区的上级目录包含符号链接或重解析点，已拒绝扫描",
                    )
                };
                return (
                    Vec::new(),
                    Some(workspace_issue_summary(
                        scope,
                        "unavailable",
                        code,
                        text,
                        false,
                    )),
                );
            }
            Err(NodeError::NonRegular) => {
                return (
                    Vec::new(),
                    Some(workspace_issue_summary(
                        scope,
                        "unavailable",
                        "workspace_not_directory",
                        "工作区或上级路径不是目录",
                        false,
                    )),
                );
            }
            Err(NodeError::Io) => {
                return (
                    Vec::new(),
                    Some(workspace_issue_summary(
                        scope,
                        "unavailable",
                        "workspace_open_failed",
                        "无法验证并打开工作区目录句柄，已安全停止扫描",
                        true,
                    )),
                );
            }
        }
    }
    (handles, None)
}

pub fn scan_storage_scope(workspace: &Path, scope: StorageScope) -> ScopeSummary {
    scan_storage_scope_inner(
        workspace,
        scope,
        ScanLimits::default(),
        &ScanHooks::default(),
    )
}

#[cfg(test)]
pub fn scan_storage_scope_with_limits(
    workspace: &Path,
    scope: StorageScope,
    limits: ScanLimits,
) -> ScopeSummary {
    scan_storage_scope_inner(workspace, scope, limits, &ScanHooks::default())
}

#[derive(Default)]
struct ScanHooks<'a> {
    fail_read_dir_name: Option<&'a str>,
    fail_open_name: Option<&'a str>,
}

fn scan_storage_scope_inner(
    workspace: &Path,
    scope: StorageScope,
    limits: ScanLimits,
    hooks: &ScanHooks<'_>,
) -> ScopeSummary {
    #[cfg(not(windows))]
    {
        let _ = (workspace, limits, hooks);
        return ScopeSummary::unavailable(
            scope,
            "unsupported_platform_nofollow",
            "当前非 Windows 平台尚无严格无跟随句柄实现，已安全拒绝扫描",
        );
    }
    #[cfg(windows)]
    {
        let start = Instant::now();
        // Kept in scope for the entire scan: these no-delete-share handles pin every ancestor.
        let (pinned_ancestors, workspace_error) = open_workspace_chain(workspace, scope);
        if let Some(summary) = workspace_error {
            return summary;
        }
        let _keep_ancestors_alive = pinned_ancestors;
        match scope {
            StorageScope::Database => scan_database(workspace, start, limits, hooks),
            StorageScope::Cache => scan_cache(workspace, start, limits, hooks),
        }
    }
}

#[cfg(windows)]
fn os_with_suffix(suffix: &str) -> OsString {
    let mut name = OsString::from(DB_FILENAME);
    name.push(suffix);
    name
}

#[cfg(windows)]
fn scan_database(
    workspace: &Path,
    start: Instant,
    limits: ScanLimits,
    hooks: &ScanHooks<'_>,
) -> ScopeSummary {
    let db_path = workspace.join(DB_FILENAME);
    // Keep main DB handle open (no-follow handle verified above) until its length is recorded.
    let (main_handle, main_meta) = match open_validated(&db_path, ExpectedKind::File) {
        Ok(ok) => ok,
        Err(NodeError::NotFound) => {
            return ScopeSummary::new(
                StorageScope::Database,
                "missing",
                None,
                false,
                "database_missing",
                "opensilk.sqlite 不存在，数据库大小未知（非 0 字节）",
            );
        }
        Err(NodeError::Reparse) => {
            return ScopeSummary::unavailable(
                StorageScope::Database,
                "database_reparse_rejected",
                "数据库主文件是符号链接或重解析点，已拒绝扫描",
            );
        }
        Err(NodeError::NonRegular) => {
            return ScopeSummary::unavailable(
                StorageScope::Database,
                "database_not_regular_file",
                "数据库主文件不是普通文件",
            );
        }
        Err(NodeError::Io) => {
            let mut s = ScopeSummary::unavailable(
                StorageScope::Database,
                "database_metadata_failed",
                "数据库主文件元数据或句柄打开失败",
            );
            s.error_count = 1;
            return s;
        }
    };
    let _pinned_main = main_handle;

    let mut bytes = main_meta.len();
    let mut file_count = 1u64;
    let mut entries_scanned = 1u64;
    let mut reparse_skipped = 0u64;
    let mut non_regular_skipped = 0u64;
    let mut error_count = 0u64;
    let mut missing_sidecars = 0u64;
    let mut timed_out = false;

    for suffix in ["-wal", "-shm"] {
        if start.elapsed() >= limits.max_duration {
            timed_out = true;
            break;
        }
        entries_scanned += 1;
        let sidecar_name = os_with_suffix(suffix);
        let sidecar_path = workspace.join(&sidecar_name);
        let fail_hook = sidecar_name
            .to_str()
            .is_some_and(|n| hooks.fail_open_name == Some(n));
        let outcome = if fail_hook {
            Err(NodeError::Io)
        } else {
            open_validated(&sidecar_path, ExpectedKind::File)
        };
        match outcome {
            Ok((_handle, meta)) => {
                bytes = bytes.saturating_add(meta.len());
                file_count += 1;
            }
            Err(NodeError::NotFound) => {
                // Optional WAL/SHM absence is normal and never an error.
                missing_sidecars += 1;
            }
            Err(NodeError::Reparse) => reparse_skipped += 1,
            Err(NodeError::NonRegular) => non_regular_skipped += 1,
            Err(NodeError::Io) => error_count += 1,
        }
    }

    let is_partial = timed_out || error_count > 0 || reparse_skipped > 0 || non_regular_skipped > 0;
    let (status, code, reason) = if timed_out {
        (
            "partial",
            "time_budget_reached",
            "触发协作式时间预算（非系统硬中断），仅包含数据库已知字节",
        )
    } else if error_count > 0 {
        (
            "partial",
            "sidecar_metadata_failed",
            "部分数据库伴随文件元数据读取失败，仅统计已知字节",
        )
    } else if reparse_skipped > 0 || non_regular_skipped > 0 {
        (
            "partial",
            "sidecar_unsafe_skipped",
            "数据库伴随文件包含链接或非普通文件，已跳过",
        )
    } else {
        (
            "complete",
            "ok",
            "已统计数据库逻辑字节（非磁盘分配或可释放空间）",
        )
    };

    ScopeSummary {
        scope: StorageScope::Database,
        status,
        bytes: Some(bytes),
        bytes_complete: !is_partial,
        measurement_kind: "logicalBytes",
        file_count,
        directory_count: 0,
        entries_scanned,
        reparse_skipped,
        non_regular_skipped,
        error_count,
        missing_sidecars,
        truncated: timed_out,
        truncated_reasons: if timed_out {
            vec!["time_budget"]
        } else {
            Vec::new()
        },
        reason_code: code,
        reason,
        path_pinned: true,
    }
}

#[cfg(windows)]
struct WalkState<'a> {
    limits: ScanLimits,
    start: Instant,
    entries_scanned: u64,
    bytes: u64,
    file_count: u64,
    directory_count: u64,
    reparse_skipped: u64,
    non_regular_skipped: u64,
    error_count: u64,
    truncated_reasons: Vec<&'static str>,
    hooks: &'a ScanHooks<'a>,
}

#[cfg(windows)]
impl WalkState<'_> {
    fn mark_truncated(&mut self, tag: &'static str) {
        if !self.truncated_reasons.contains(&tag) {
            self.truncated_reasons.push(tag);
        }
    }

    fn is_truncated(&self) -> bool {
        !self.truncated_reasons.is_empty()
    }

    fn budget_exhausted(&self) -> bool {
        self.start.elapsed() >= self.limits.max_duration
    }
}

#[cfg(windows)]
fn read_dir_checked(path: &Path, hooks: &ScanHooks<'_>) -> io::Result<fs::ReadDir> {
    let matches_hook = path
        .file_name()
        .and_then(OsStr::to_str)
        .is_some_and(|name| hooks.fail_read_dir_name == Some(name));
    if matches_hook {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "synthetic read_dir failure",
        ));
    }
    fs::read_dir(path)
}

#[cfg(windows)]
fn open_entry_checked(
    path: &Path,
    expected: ExpectedKind,
    hooks: &ScanHooks<'_>,
) -> Result<(fs::File, fs::Metadata), NodeError> {
    let fail = path
        .file_name()
        .and_then(OsStr::to_str)
        .is_some_and(|name| hooks.fail_open_name == Some(name));
    if fail {
        return Err(NodeError::Io);
    }
    open_validated(path, expected)
}

#[cfg(windows)]
type EntryItems<'a> = Box<dyn Iterator<Item = Result<PathBuf, ()>> + 'a>;

#[cfg(windows)]
fn adapt_entry(item: io::Result<fs::DirEntry>) -> Result<PathBuf, ()> {
    item.map(|entry| entry.path()).map_err(|_| ())
}

/// Process entries of a directory while every parent handle on the call stack stays alive,
/// keeping the whole path chain pinned on Windows. Both Ok and Err iterator items consume
/// `max_entries` budget slots; an iterator Err also increments `error_count`.
#[cfg(windows)]
fn process_entries(mut entries: EntryItems<'_>, depth: usize, state: &mut WalkState<'_>) {
    for item in &mut entries {
        if state.entries_scanned >= state.limits.max_entries as u64 {
            state.mark_truncated("max_entries");
            break;
        }
        if state.budget_exhausted() {
            state.mark_truncated("time_budget");
            break;
        }
        state.entries_scanned += 1;
        let child_path = match item {
            Ok(p) => p,
            Err(()) => {
                state.error_count += 1;
                continue;
            }
        };
        let child_depth = depth + 1;

        let meta = match fs::symlink_metadata(&child_path) {
            Ok(m) => m,
            Err(_) => {
                state.error_count += 1;
                continue;
            }
        };
        if is_reparse(&meta) {
            // Explicit non-following check before opening/descending: never follow links.
            state.reparse_skipped += 1;
            continue;
        }

        if meta.is_dir() {
            if child_depth > state.limits.max_depth {
                state.mark_truncated("max_depth");
                continue;
            }
            if state.budget_exhausted() {
                state.mark_truncated("time_budget");
                break;
            }
            match open_entry_checked(&child_path, ExpectedKind::Dir, state.hooks) {
                Ok((child_handle, _)) => {
                    let child_entries = match read_dir_checked(&child_path, state.hooks) {
                        Ok(iter) => iter,
                        Err(_) => {
                            state.error_count += 1;
                            continue;
                        }
                    };
                    let _pinned_child = child_handle;
                    state.directory_count += 1;
                    let adapted: EntryItems<'_> = Box::new(child_entries.map(adapt_entry));
                    process_entries(adapted, child_depth, state);
                    if state.is_truncated() && state.budget_exhausted() {
                        break;
                    }
                }
                Err(NodeError::Reparse) => state.reparse_skipped += 1,
                Err(NodeError::NonRegular) => state.non_regular_skipped += 1,
                Err(NodeError::NotFound) | Err(NodeError::Io) => state.error_count += 1,
            }
        } else if meta.is_file() {
            match open_entry_checked(&child_path, ExpectedKind::File, state.hooks) {
                Ok((_file_handle, handle_meta)) if handle_meta.is_file() => {
                    state.bytes = state.bytes.saturating_add(handle_meta.len());
                    state.file_count += 1;
                }
                Ok(_) => state.non_regular_skipped += 1,
                Err(NodeError::Reparse) => state.reparse_skipped += 1,
                Err(NodeError::NonRegular) => state.non_regular_skipped += 1,
                Err(NodeError::NotFound) | Err(NodeError::Io) => state.error_count += 1,
            }
        } else {
            state.non_regular_skipped += 1;
        }
    }
}

#[cfg(windows)]
fn scan_cache(
    workspace: &Path,
    start: Instant,
    limits: ScanLimits,
    hooks: &ScanHooks<'_>,
) -> ScopeSummary {
    let cache_root = workspace.join("cache");
    let (root_handle, _) = match open_validated(&cache_root, ExpectedKind::Dir) {
        Ok(ok) => ok,
        Err(NodeError::NotFound) => {
            return ScopeSummary::new(
                StorageScope::Cache,
                "missing",
                None,
                false,
                "cache_root_missing",
                "缓存目录尚不存在（与已确认为空的 0 字节目录区分）",
            );
        }
        Err(NodeError::Reparse) => {
            return ScopeSummary::unavailable(
                StorageScope::Cache,
                "cache_root_reparse_rejected",
                "缓存根目录是符号链接或重解析点，已拒绝扫描",
            );
        }
        Err(NodeError::NonRegular) => {
            return ScopeSummary::unavailable(
                StorageScope::Cache,
                "cache_root_not_directory",
                "缓存根路径存在但不是目录",
            );
        }
        Err(NodeError::Io) => {
            let mut s = ScopeSummary::unavailable(
                StorageScope::Cache,
                "cache_root_open_failed",
                "缓存根目录无法打开或校验，大小未知",
            );
            s.error_count = 1;
            return s;
        }
    };

    let root_entries = match read_dir_checked(&cache_root, hooks) {
        Ok(iter) => iter,
        Err(_) => {
            let mut s = ScopeSummary::unavailable(
                StorageScope::Cache,
                "cache_root_read_dir_failed",
                "无法读取缓存根目录列表，大小未知",
            );
            s.error_count = 1;
            return s;
        }
    };

    // Keep root handle alive (no FILE_SHARE_DELETE) for the full traversal.
    let _pinned_cache_root = root_handle;
    let mut state = WalkState {
        limits,
        start,
        entries_scanned: 0,
        bytes: 0,
        file_count: 0,
        directory_count: 0,
        reparse_skipped: 0,
        non_regular_skipped: 0,
        error_count: 0,
        truncated_reasons: Vec::new(),
        hooks,
    };
    let adapted: EntryItems<'_> = Box::new(root_entries.map(adapt_entry));
    process_entries(adapted, 0, &mut state);

    let truncated = state.is_truncated();
    let partial = truncated
        || state.error_count > 0
        || state.reparse_skipped > 0
        || state.non_regular_skipped > 0;
    let (status, code, reason) = if truncated {
        (
            "partial",
            "limits_reached",
            "达到扫描数量、深度或协作式时间预算上限（非系统硬中断），仅统计已知字节",
        )
    } else if state.error_count > 0 {
        (
            "partial",
            "partial_io_errors",
            "部分目录列表或文件元数据读取失败，仅统计已知字节",
        )
    } else if state.reparse_skipped > 0 {
        (
            "partial",
            "reparse_skipped",
            "跳过链接或重解析点，未计入其目标大小",
        )
    } else if state.non_regular_skipped > 0 {
        (
            "partial",
            "non_regular_skipped",
            "跳过非普通文件对象，仅统计普通文件逻辑字节",
        )
    } else {
        (
            "complete",
            "ok",
            "已完整统计缓存普通文件逻辑字节（非磁盘分配空间）",
        )
    };

    ScopeSummary {
        scope: StorageScope::Cache,
        status,
        bytes: Some(state.bytes),
        bytes_complete: !partial,
        measurement_kind: "logicalBytes",
        file_count: state.file_count,
        directory_count: state.directory_count,
        entries_scanned: state.entries_scanned,
        reparse_skipped: state.reparse_skipped,
        non_regular_skipped: state.non_regular_skipped,
        error_count: state.error_count,
        missing_sidecars: 0,
        truncated,
        truncated_reasons: state.truncated_reasons,
        reason_code: code,
        reason,
        path_pinned: true,
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    const SYNTHETIC_TEMP_ROOT: &str = r"D:\OpenSilk-KS07-20261226\temp";

    fn remove_tree_no_follow(path: &Path) {
        let Ok(meta) = fs::symlink_metadata(path) else {
            return;
        };
        if is_reparse(&meta) {
            // Remove only the link/junction itself, never traverse into its target.
            let _ = fs::remove_dir(path).or_else(|_| fs::remove_file(path));
            return;
        }
        if meta.is_dir() {
            if let Ok(entries) = fs::read_dir(path) {
                for entry in entries.flatten() {
                    remove_tree_no_follow(&entry.path());
                }
            }
            let _ = fs::remove_dir(path);
        } else {
            let _ = fs::remove_file(path);
        }
    }

    struct SyntheticDir(PathBuf);

    impl Drop for SyntheticDir {
        fn drop(&mut self) {
            remove_tree_no_follow(&self.0);
        }
    }

    fn new_case(name: &str) -> SyntheticDir {
        let base = PathBuf::from(SYNTHETIC_TEMP_ROOT);
        assert!(base.is_absolute(), "synthetic test root must be absolute");
        fs::create_dir_all(&base).unwrap();
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let dir = base.join(format!("ks07-{}-{}-{}", std::process::id(), id, name));
        fs::create_dir(&dir).unwrap();
        SyntheticDir(dir)
    }

    fn create_junction(link: &Path, target: &Path) {
        assert!(target.is_dir(), "junction target must be a directory");
        let output = std::process::Command::new("cmd.exe")
            .arg("/d")
            .arg("/c")
            .arg(format!(
                "mklink /J \"{}\" \"{}\"",
                link.display(),
                target.display()
            ))
            .output()
            .expect("run cmd mklink /J");
        assert!(
            output.status.success(),
            "mklink /J failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let meta = fs::symlink_metadata(link).unwrap();
        assert!(is_reparse(&meta), "created path must be a reparse point");
    }

    #[test]
    fn drive_type_policy_and_real_d_volume() {
        for code in [
            DRIVE_UNKNOWN_CODE,
            DRIVE_NO_ROOT_DIR_CODE,
            DRIVE_REMOTE_CODE,
            DRIVE_CDROM_CODE,
            7,
            99,
            u32::MAX,
        ] {
            assert!(
                !is_allowed_local_drive_type(code),
                "must reject drive type code {code}"
            );
        }
        for code in [DRIVE_REMOVABLE_CODE, DRIVE_FIXED_CODE, DRIVE_RAMDISK_CODE] {
            assert!(
                is_allowed_local_drive_type(code),
                "must accept local code {code}"
            );
        }
        let real_code = drive_type_code_for_root(Path::new(r"D:\"));
        assert!(
            is_allowed_local_drive_type(real_code),
            "real D volume type {real_code} must be local"
        );
        eprintln!("KS07 real D:\\ GetDriveTypeW code = {real_code}");
    }

    #[test]
    fn absolute_root_prefixes_and_raw_dot_segment_validation() {
        let (root, prefixes) = volume_root_and_prefixes(Path::new(r"D:\alpha\beta")).unwrap();
        assert_eq!(root, PathBuf::from(r"D:\"));
        assert_eq!(
            prefixes,
            vec![
                PathBuf::from(r"D:\"),
                PathBuf::from(r"D:\alpha"),
                PathBuf::from(r"D:\alpha\beta")
            ]
        );
        assert!(root.parent().is_none());
        for p in &prefixes {
            assert!(p.is_absolute(), "every prefix must be absolute: {p:?}");
            assert!(
                !p.to_string_lossy().ends_with(':'),
                "no drive-relative D: prefix: {p:?}"
            );
        }

        let (root_only, only) = volume_root_and_prefixes(Path::new(r"D:\")).unwrap();
        assert_eq!(root_only, PathBuf::from(r"D:\"));
        assert_eq!(only, vec![PathBuf::from(r"D:\")]);

        for bad in [
            r"D:",
            r"D:foo",
            r"D:\a\.\b",
            r"D:\a\../b",
            r"D:\a.\b",
            r"D:\a \b",
            r"D:\a:b",
            r"D:\a\\b",
            r"\\server\share\ws",
            r"\\?\D:\ws",
        ] {
            assert!(
                volume_root_and_prefixes(Path::new(bad)).is_err(),
                "must reject raw path {bad}"
            );
        }
    }

    #[test]
    fn path_pinned_contract_across_statuses_and_measurement_kind() {
        let case = new_case("pinned_contract");
        let ws = case.0.join("ws");
        fs::create_dir_all(ws.join("cache/sub")).unwrap();
        fs::write(ws.join(DB_FILENAME), vec![1u8; 90]).unwrap();
        fs::write(ws.join("cache/a.bin"), vec![2u8; 20]).unwrap();

        let db_ok = scan_storage_scope(&ws, StorageScope::Database);
        assert!(db_ok.path_pinned, "validated main DB + ancestor handles");
        assert_eq!(db_ok.measurement_kind, "logicalBytes");
        assert_eq!(db_ok.entries_scanned, 3, "main + wal + shm candidates");

        let cache_ok = scan_storage_scope(&ws, StorageScope::Cache);
        assert!(cache_ok.path_pinned);
        assert_eq!(cache_ok.measurement_kind, "logicalBytes");

        // Sidecar partial still pins validated main DB.
        let db_sidecar_partial = scan_storage_scope_inner(
            &ws,
            StorageScope::Database,
            ScanLimits::default(),
            &ScanHooks {
                fail_read_dir_name: None,
                fail_open_name: Some("opensilk.sqlite-wal"),
            },
        );
        assert_eq!(db_sidecar_partial.status, "partial");
        assert!(db_sidecar_partial.path_pinned);

        // Missing and unavailable anchors must never report pathPinned.
        let missing_ws = case.0.join("missing_ws");
        fs::create_dir(&missing_ws).unwrap();
        let missing_db = scan_storage_scope(&missing_ws, StorageScope::Database);
        assert_eq!(missing_db.status, "missing");
        assert!(!missing_db.path_pinned);
        let missing_cache = scan_storage_scope(&missing_ws, StorageScope::Cache);
        assert_eq!(missing_cache.status, "missing");
        assert!(!missing_cache.path_pinned);

        let root_fail = scan_storage_scope_inner(
            &ws,
            StorageScope::Cache,
            ScanLimits::default(),
            &ScanHooks {
                fail_read_dir_name: Some("cache"),
                fail_open_name: None,
            },
        );
        assert_eq!(root_fail.status, "unavailable");
        assert!(
            !root_fail.path_pinned,
            "failed root listing is unavailable, pathPinned false"
        );

        let illegal = scan_storage_scope(Path::new(r"\\server\share\ws"), StorageScope::Cache);
        assert_eq!(illegal.status, "unavailable");
        assert!(!illegal.path_pinned);
    }

    #[test]
    fn iterator_errors_consume_entry_budget_toward_max_entries() {
        let case = new_case("iter_error_budget");
        let ws = case.0.join("ws");
        let cache_dir = ws.join("cache");
        fs::create_dir_all(&cache_dir).unwrap();
        fs::write(cache_dir.join("a.bin"), vec![1u8; 10]).unwrap();
        fs::write(cache_dir.join("b.bin"), vec![2u8; 20]).unwrap();
        fs::write(cache_dir.join("c.bin"), vec![3u8; 30]).unwrap();

        // PathPinned setup equivalent to scanner context: validated root handle held.
        let (root_handle, _) = open_validated(&cache_dir, ExpectedKind::Dir).unwrap();
        let _keep = root_handle;

        // max_entries=2: Ok(a) consumes slot 1, synthetic iterator Err consumes slot 2,
        // then b/c are never processed because budget is full.
        let mut state = WalkState {
            limits: ScanLimits {
                max_entries: 2,
                max_depth: 5,
                max_duration: Duration::from_secs(30),
            },
            start: Instant::now(),
            entries_scanned: 0,
            bytes: 0,
            file_count: 0,
            directory_count: 0,
            reparse_skipped: 0,
            non_regular_skipped: 0,
            error_count: 0,
            truncated_reasons: Vec::new(),
            hooks: &ScanHooks::default(),
        };
        let items: Vec<Result<PathBuf, ()>> = vec![
            Ok(cache_dir.join("a.bin")),
            Err(()),
            Ok(cache_dir.join("b.bin")),
            Ok(cache_dir.join("c.bin")),
        ];
        process_entries(Box::new(items.into_iter()), 0, &mut state);
        assert_eq!(
            state.entries_scanned, 2,
            "Err item counted toward max_entries"
        );
        assert_eq!(state.error_count, 1);
        assert_eq!(
            state.file_count, 1,
            "b.bin was not processed after budget reached"
        );
        assert_eq!(state.bytes, 10);
        assert!(state.truncated_reasons.contains(&"max_entries"));
    }

    #[test]
    fn database_sizes_optional_sidecars_and_excludes_sentinels() {
        let case = new_case("db_sizes");
        let ws = case.0.join("ws");
        fs::create_dir(&ws).unwrap();
        fs::write(ws.join(DB_FILENAME), vec![1u8; 1000]).unwrap();
        fs::write(ws.join("opensilk.sqlite-wal"), vec![2u8; 37]).unwrap();
        fs::write(ws.join("other-sentinel.db"), vec![9u8; 7777]).unwrap();
        fs::create_dir_all(ws.join("cache/sub")).unwrap();
        fs::write(ws.join("cache/sub/cache-sentinel.bin"), vec![9u8; 8888]).unwrap();

        let s = scan_storage_scope(&ws, StorageScope::Database);
        assert_eq!(s.status, "complete", "{:?}", s.reason_code);
        assert_eq!(s.bytes, Some(1037));
        assert!(s.bytes_complete);
        assert_eq!(s.file_count, 2);
        assert_eq!(s.missing_sidecars, 1);
        assert_eq!(s.error_count, 0);
        assert!(!s.truncated);
        assert!(s.path_pinned);

        fs::write(ws.join("opensilk.sqlite-shm"), vec![3u8; 11]).unwrap();
        let with_shm = scan_storage_scope(&ws, StorageScope::Database);
        assert_eq!(with_shm.bytes, Some(1048));
        assert_eq!(with_shm.file_count, 3);
        assert_eq!(with_shm.missing_sidecars, 0);
        assert_eq!(with_shm.status, "complete");
    }

    #[test]
    fn cache_counts_only_regular_files_and_empty_vs_missing_distinguished() {
        let case = new_case("cache_sizes");
        let ws = case.0.join("ws");
        fs::create_dir_all(ws.join("cache/sub/deep")).unwrap();
        fs::create_dir_all(ws.join("cache/empty_dir")).unwrap();
        fs::write(ws.join("cache/a.bin"), vec![1u8; 128]).unwrap();
        fs::write(ws.join("cache/sub/b.bin"), vec![2u8; 64]).unwrap();
        fs::write(ws.join("cache/sub/deep/c.bin"), vec![3u8; 32]).unwrap();
        fs::write(ws.join(DB_FILENAME), vec![8u8; 9999]).unwrap();
        fs::write(ws.join("sentinel-other-file.bin"), vec![8u8; 5555]).unwrap();

        let s = scan_storage_scope(&ws, StorageScope::Cache);
        assert_eq!(s.status, "complete");
        assert_eq!(s.bytes, Some(224));
        assert_eq!(s.file_count, 3);
        assert_eq!(s.directory_count, 3);
        assert!(s.bytes_complete);
        assert!(!s.truncated);
        assert!(s.path_pinned);

        let empty_ws = case.0.join("empty_ws");
        fs::create_dir_all(empty_ws.join("cache")).unwrap();
        let empty = scan_storage_scope(&empty_ws, StorageScope::Cache);
        assert_eq!(empty.status, "complete");
        assert_eq!(empty.bytes, Some(0));
        assert_eq!(empty.file_count, 0);
        assert!(empty.bytes_complete);

        let missing_ws = case.0.join("missing_cache_ws");
        fs::create_dir(&missing_ws).unwrap();
        let missing = scan_storage_scope(&missing_ws, StorageScope::Cache);
        assert_eq!(missing.status, "missing");
        assert_eq!(missing.bytes, None);
        assert!(!missing.bytes_complete);
        assert!(!missing.path_pinned);
        assert_eq!(missing.reason_code, "cache_root_missing");

        let missing_workspace = case.0.join("does_not_exist_ws");
        let absent_ws = scan_storage_scope(&missing_workspace, StorageScope::Cache);
        assert_eq!(absent_ws.status, "missing");
        assert_eq!(absent_ws.bytes, None);
        assert_eq!(absent_ws.reason_code, "workspace_missing");
        assert!(!absent_ws.path_pinned);
    }

    #[test]
    fn database_missing_is_unknown_not_zero_and_sidecar_errors_are_partial() {
        let case = new_case("db_missing");
        let ws = case.0.join("ws");
        fs::create_dir(&ws).unwrap();
        let missing = scan_storage_scope(&ws, StorageScope::Database);
        assert_eq!(missing.status, "missing");
        assert_eq!(missing.bytes, None);
        assert_eq!(missing.file_count, 0);
        assert_eq!(missing.reason_code, "database_missing");
        assert!(!missing.path_pinned);

        fs::write(ws.join(DB_FILENAME), vec![5u8; 512]).unwrap();
        fs::write(ws.join("opensilk.sqlite-wal"), vec![5u8; 48]).unwrap();
        let ok = scan_storage_scope(&ws, StorageScope::Database);
        assert_eq!(ok.status, "complete");
        assert_eq!(ok.bytes, Some(560));
        assert_eq!(ok.missing_sidecars, 1);
        assert_eq!(ok.error_count, 0);

        let fail_sidecar = scan_storage_scope_inner(
            &ws,
            StorageScope::Database,
            ScanLimits::default(),
            &ScanHooks {
                fail_read_dir_name: None,
                fail_open_name: Some("opensilk.sqlite-wal"),
            },
        );
        assert_eq!(fail_sidecar.status, "partial");
        assert_eq!(fail_sidecar.bytes, Some(512));
        assert!(!fail_sidecar.bytes_complete);
        assert_eq!(fail_sidecar.error_count, 1);
    }

    #[test]
    fn read_dir_and_stat_errors_and_non_directory_root_are_explicit() {
        let case = new_case("cache_errors");
        let ws = case.0.join("ws");
        fs::create_dir_all(ws.join("cache/good_sub")).unwrap();
        fs::create_dir_all(ws.join("cache/locked_sub")).unwrap();
        fs::create_dir_all(ws.join("cache/stat_fail_sub")).unwrap();
        fs::write(ws.join("cache/top.bin"), vec![1u8; 100]).unwrap();
        fs::write(ws.join("cache/good_sub/inside.bin"), vec![2u8; 50]).unwrap();
        fs::write(ws.join("cache/locked_sub/unread.bin"), vec![3u8; 333]).unwrap();
        fs::write(ws.join("cache/stat_fail_sub/hidden.bin"), vec![4u8; 444]).unwrap();

        let root_fail = scan_storage_scope_inner(
            &ws,
            StorageScope::Cache,
            ScanLimits::default(),
            &ScanHooks {
                fail_read_dir_name: Some("cache"),
                fail_open_name: None,
            },
        );
        assert_eq!(root_fail.status, "unavailable");
        assert_eq!(root_fail.bytes, None);
        assert_eq!(root_fail.error_count, 1);

        let child_dir_fail = scan_storage_scope_inner(
            &ws,
            StorageScope::Cache,
            ScanLimits::default(),
            &ScanHooks {
                fail_read_dir_name: Some("locked_sub"),
                fail_open_name: None,
            },
        );
        assert_eq!(child_dir_fail.status, "partial");
        assert_eq!(child_dir_fail.bytes, Some(150));
        assert_eq!(child_dir_fail.file_count, 2);
        assert!(!child_dir_fail.bytes_complete);
        assert_eq!(child_dir_fail.error_count, 1);
        assert!(child_dir_fail.path_pinned);

        let stat_fail = scan_storage_scope_inner(
            &ws,
            StorageScope::Cache,
            ScanLimits::default(),
            &ScanHooks {
                fail_read_dir_name: None,
                fail_open_name: Some("hidden.bin"),
            },
        );
        assert_eq!(stat_fail.status, "partial");
        assert_eq!(stat_fail.bytes, Some(150));
        assert_eq!(stat_fail.error_count, 1);

        let file_root_ws = case.0.join("file_cache_root_ws");
        fs::create_dir(&file_root_ws).unwrap();
        fs::write(file_root_ws.join("cache"), vec![0u8; 77]).unwrap();
        let bad_root = scan_storage_scope(&file_root_ws, StorageScope::Cache);
        assert_eq!(bad_root.status, "unavailable");
        assert_eq!(bad_root.bytes, None);
        assert_eq!(bad_root.reason_code, "cache_root_not_directory");
        assert!(!bad_root.path_pinned);
    }

    #[test]
    fn depth_entries_and_time_limits_truncate_truthfully() {
        let case = new_case("limits");
        let ws = case.0.join("ws");
        for depth in 0..6 {
            let mut dir = ws.join("cache");
            for d in 0..depth {
                dir.push(format!("d{}", d));
            }
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("f.bin"), vec![7u8; 10]).unwrap();
        }

        let depth_limit = scan_storage_scope_with_limits(
            &ws,
            StorageScope::Cache,
            ScanLimits {
                max_entries: 1000,
                max_depth: 2,
                max_duration: Duration::from_secs(30),
            },
        );
        assert_eq!(depth_limit.status, "partial");
        assert!(depth_limit.truncated);
        assert!(depth_limit.truncated_reasons.contains(&"max_depth"));
        assert_eq!(depth_limit.file_count, 3);
        assert_eq!(depth_limit.bytes, Some(30));
        assert!(!depth_limit.bytes_complete);

        let entry_limit = scan_storage_scope_with_limits(
            &ws,
            StorageScope::Cache,
            ScanLimits {
                max_entries: 3,
                max_depth: 20,
                max_duration: Duration::from_secs(30),
            },
        );
        assert!(entry_limit.truncated);
        assert!(entry_limit.truncated_reasons.contains(&"max_entries"));
        assert_eq!(entry_limit.status, "partial");
        assert_eq!(
            entry_limit.entries_scanned, 3,
            "entriesScanned equals and never exceeds max_entries"
        );

        let time_limit = scan_storage_scope_with_limits(
            &ws,
            StorageScope::Cache,
            ScanLimits {
                max_entries: 1000,
                max_depth: 20,
                max_duration: Duration::ZERO,
            },
        );
        assert_eq!(time_limit.status, "partial");
        assert!(time_limit.truncated);
        assert!(time_limit.truncated_reasons.contains(&"time_budget"));
        assert_eq!(time_limit.bytes, Some(0));
        assert!(!time_limit.bytes_complete);
    }

    #[test]
    fn non_regular_and_descendant_junction_are_skipped_before_counting() {
        let case = new_case("reparse_skip");
        let ws = case.0.join("ws");
        fs::create_dir_all(ws.join("cache")).unwrap();
        fs::write(ws.join("cache/real.bin"), vec![1u8; 75]).unwrap();

        let outside = case.0.join("outside_sentinel");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("secret_file_name.bin"), vec![9u8; 64 * 1024]).unwrap();
        create_junction(&ws.join("cache/junction_link"), &outside);
        let s = scan_storage_scope(&ws, StorageScope::Cache);
        assert_eq!(s.status, "partial");
        assert_eq!(s.bytes, Some(75));
        assert_eq!(s.file_count, 1);
        assert_eq!(s.reparse_skipped, 1);
        assert_eq!(s.error_count, 0);
        assert!(s.path_pinned, "cache root itself was validated and pinned");
        assert!(outside.join("secret_file_name.bin").exists());
    }

    #[test]
    fn unc_non_absolute_and_parent_escaping_paths_rejected_lexically() {
        for bad in [
            PathBuf::from("relative/workspace"),
            PathBuf::from(r"\\server\share\opensilk"),
            PathBuf::from(r"\\?\UNC\server\share"),
        ] {
            let s = scan_storage_scope(&bad, StorageScope::Cache);
            assert_eq!(s.status, "unavailable");
            assert_eq!(s.bytes, None);
            assert_eq!(s.file_count, 0);
            assert!(!s.path_pinned);
        }

        // Raw '..' that would traverse above workspace segment.
        let raw_dotdot = PathBuf::from(r"D:\OpenSilk-KS07-20261226\..\outside");
        let s = scan_storage_scope(&raw_dotdot, StorageScope::Cache);
        assert_eq!(s.status, "unavailable");
        assert_eq!(s.reason_code, "workspace_escapes_root");
        assert_eq!(s.bytes, None);
        assert!(!s.path_pinned);

        // Path that does not exist but uses raw '..' segment must still fail lexical check,
        // not be converted into workspace_missing.
        let nonexist_dotdot = PathBuf::from(r"D:\OpenSilk-KS07-20261226\temp\no_such_a\..\b");
        let s2 = scan_storage_scope(&nonexist_dotdot, StorageScope::Cache);
        assert_eq!(s2.status, "unavailable");
        assert_eq!(s2.reason_code, "workspace_escapes_root");
    }

    #[test]
    fn root_ancestor_db_and_sidecar_junctions_and_safe_cleanup() {
        // Sibling layout under one outer synthetic case so cleanup of the inner fixture
        // can be explicitly verified not to follow links into its sibling target dir.
        let outer = new_case("junctions_outer");
        let fixture_path = outer.0.join("fixture");
        fs::create_dir(&fixture_path).unwrap();
        let fixture = SyntheticDir(fixture_path.clone());
        let fx = &fixture_path;

        let outside_ws = outer.0.join("outside_ws");
        fs::create_dir_all(outside_ws.join("cache")).unwrap();
        fs::create_dir_all(outside_ws.join("inner/cache")).unwrap();
        fs::write(outside_ws.join("cache/sentinel.bin"), vec![1u8; 64 * 1024]).unwrap();
        fs::write(
            outside_ws.join("inner/cache/sentinel.bin"),
            vec![1u8; 64 * 1024],
        )
        .unwrap();
        fs::write(outside_ws.join(DB_FILENAME), vec![2u8; 32768]).unwrap();

        let ws_junction = fx.join("ws_junction");
        create_junction(&ws_junction, &outside_ws);
        let root_link_scan = scan_storage_scope(&ws_junction, StorageScope::Cache);
        assert_eq!(root_link_scan.status, "unavailable");
        assert_eq!(root_link_scan.bytes, None);
        assert_eq!(
            root_link_scan.reason_code,
            "workspace_root_reparse_rejected"
        );
        assert!(!root_link_scan.path_pinned);

        let ancestor_link_scan =
            scan_storage_scope(&ws_junction.join("inner"), StorageScope::Cache);
        assert_eq!(ancestor_link_scan.status, "unavailable");
        assert_eq!(ancestor_link_scan.bytes, None);
        assert_eq!(
            ancestor_link_scan.reason_code,
            "workspace_ancestor_reparse_rejected"
        );
        assert!(!ancestor_link_scan.path_pinned);

        let cache_junc_ws = fx.join("cache_junc_ws");
        fs::create_dir(&cache_junc_ws).unwrap();
        create_junction(&cache_junc_ws.join("cache"), &outside_ws.join("cache"));
        let cache_root_scan = scan_storage_scope(&cache_junc_ws, StorageScope::Cache);
        assert_eq!(cache_root_scan.status, "unavailable");
        assert_eq!(cache_root_scan.bytes, None);
        assert_eq!(cache_root_scan.reason_code, "cache_root_reparse_rejected");
        assert!(!cache_root_scan.path_pinned);

        let db_junc_ws = fx.join("db_junc_ws");
        fs::create_dir(&db_junc_ws).unwrap();
        create_junction(&db_junc_ws.join(DB_FILENAME), &outside_ws.join("cache"));
        let db_link_scan = scan_storage_scope(&db_junc_ws, StorageScope::Database);
        assert_eq!(db_link_scan.status, "unavailable");
        assert_eq!(db_link_scan.bytes, None);
        assert_eq!(db_link_scan.reason_code, "database_reparse_rejected");
        assert!(!db_link_scan.path_pinned);

        let sidecar_ws = fx.join("sidecar_ws");
        fs::create_dir(&sidecar_ws).unwrap();
        fs::write(sidecar_ws.join(DB_FILENAME), vec![3u8; 300]).unwrap();
        create_junction(
            &sidecar_ws.join("opensilk.sqlite-wal"),
            &outside_ws.join("cache"),
        );
        let sidecar_link_scan = scan_storage_scope(&sidecar_ws, StorageScope::Database);
        assert_eq!(sidecar_link_scan.status, "partial");
        assert_eq!(sidecar_link_scan.bytes, Some(300));
        assert_eq!(sidecar_link_scan.reparse_skipped, 1);
        assert!(!sidecar_link_scan.bytes_complete);
        assert!(sidecar_link_scan.path_pinned);

        let file_link_target = outer.0.join("file_link_target.bin");
        fs::write(&file_link_target, vec![7u8; 8192]).unwrap();
        let file_link_ws = fx.join("file_link_ws");
        fs::create_dir(&file_link_ws).unwrap();
        let link_created =
            std::os::windows::fs::symlink_file(&file_link_target, file_link_ws.join(DB_FILENAME))
                .is_ok();
        if link_created {
            let fscan = scan_storage_scope(&file_link_ws, StorageScope::Database);
            assert_eq!(fscan.status, "unavailable");
            assert_eq!(fscan.bytes, None);
            assert_eq!(fscan.reason_code, "database_reparse_rejected");
            assert!(!fscan.path_pinned);
            eprintln!("KS07 file-symlink subcheck: EXECUTED and rejected");
        } else {
            eprintln!(
                "KS07 file-symlink subcheck: NOT created (OS privilege unavailable); 5 junction cases executed"
            );
        }

        // Explicitly clean ONLY the inner fixture directory containing links, while sibling outside_ws remains.
        drop(fixture);
        assert!(
            fs::symlink_metadata(&fixture_path).is_err(),
            "fixture dir must be cleaned"
        );
        assert_eq!(
            fs::metadata(outside_ws.join("cache/sentinel.bin"))
                .unwrap()
                .len(),
            64 * 1024,
            "outside sibling sentinel must remain intact after link-containing fixture cleanup"
        );
        assert_eq!(
            fs::read(outside_ws.join("cache/sentinel.bin")).unwrap(),
            vec![1u8; 64 * 1024]
        );
    }
}
