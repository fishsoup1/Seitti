//! S8 independent Google Chrome debugging window for the confirmed active private loopback page.
//!
//! Scope: one owned Chrome process per sidebar lifetime, launched only after the user explicitly
//! confirmed the current loopback URL. Detection never searches PATH and never runs shell helpers:
//! it checks the two standard system install locations returned by `SHGetKnownFolderPath`, checks
//! the file's version resource, and verifies the Authenticode signature plus the `Google LLC`
//! publisher with the real `WinVerifyTrust` API using cached material only. Chrome policy is read
//! (never written) from the official HKLM/HKCU policy keys; only dangerous values/subkeys block
//! launch. Launch uses `CreateProcessW` with `CREATE_SUSPENDED`, assigns the child to a private
//! kill-on-close Job Object, and only then resumes it. The fixed command line adds Chrome's official
//! ordinary --disable-background-mode so closing the owned browser window does not leave a hidden
//! background root alive, and never enables remote debugging, CDP, script execution, sandbox
//! weakening or extension loading. The target URL is always read from the live Tab in `native.rs`,
//! never from the renderer. Owned-window monitoring enumerates only this launch's own main UI
//! thread (never other processes/threads), validates each window's PID/TID before reading its
//! class, and only finishes the owned Job after a real visible/minimized own Chrome window was
//! observed and then continuously absent for a stable interval with no query errors.
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::devtools_policy::devtools_target;

// ---------------------------------------------------------------------------
// User-facing receipts and real errors (no silent fallback to Microsoft Edge)
// ---------------------------------------------------------------------------

pub(super) const CHROME_ALREADY_OPEN: &str = "本次独立 Chrome 已打开，请先关闭或切到它";
pub(super) const CHROME_REQUESTED_NOTICE: &str =
    "已请求启动独立 Google Chrome 调试窗口；关闭该标签页、重置会话或关闭浏览器时会结束它";
pub(super) const CHROME_NOT_FOUND: &str =
    "未在标准安装位置找到 Google Chrome；仅支持系统标准安装，未打开 Edge 替代窗口。";
pub(super) const CHROME_VERIFY_FAILED: &str =
    "Google Chrome 正版识别失败（版本或签名校验未通过），未打开 Edge 替代窗口。";
pub(super) const CHROME_POLICY_CONFLICT: &str =
    "本机 Chrome 策略与独立调试窗口冲突，未启动 Chrome，也未回退 Edge。";
pub(super) const CHROME_POLICY_UNREADABLE: &str =
    "无法确认本机 Chrome 策略，未启动 Chrome，也未回退 Edge。";
pub(super) const CHROME_JOB_FAILED: &str =
    "无法为独立 Chrome 建立进程隔离，未启动 Chrome，也未回退 Edge。";
pub(super) const CHROME_LAUNCH_FAILED: &str =
    "无法启动独立 Google Chrome 调试窗口，请重试。";
pub(super) const CHROME_TARGET_UNSUPPORTED: &str =
    "Chrome 调试窗口仅支持带端口的本机 HTTP(S) 页面，未启动 Chrome。";
pub(super) const CHROME_COMMAND_INVALID: &str =
    "Chrome 调试启动参数未通过本机校验，未启动 Chrome。";

// ---------------------------------------------------------------------------
// Pure policy: fixed candidates, Windows argv quoting, fixed command, policy gate
// ---------------------------------------------------------------------------

pub(super) const CHROME_PROFILE_PREFIX: &str = "opensilk-chrome-";
pub(super) const CHROME_WINDOW_CLASS: &str = "Chrome_WidgetWin_1";
/// Once a real own Chrome window has been observed, this long continuous no-error absence is
/// required before the owned Job is closed. Shorter flickers or query failures never trigger it.
pub(super) const CHROME_WINDOW_ABSENT_STABLE: Duration = Duration::from_secs(2);
const CHROME_MAX_COMMANDLINE_UTF16: usize = 8192;
const CHROME_RELATIVE_PATH: [&str; 4] = ["Google", "Chrome", "Application", "chrome.exe"];
pub(super) const CHROME_POLICY_KEY: &str = r"SOFTWARE\Policies\Google\Chrome";
/// Gated value policies. Presence alone blocks for the first group; DWORD policies only tolerate
/// the single explicit "allowed" value and treat every other value or type conservatively.
const GATED_VALUE_POLICIES: [&str; 9] = [
    "UserDataDir",
    "DeveloperToolsAvailability",
    "DeveloperToolsDisabled",
    "IncognitoModeAvailability",
    "IncognitoEnabled",
    "RestoreOnStartup",
    "RestoreOnStartupURLs",
    "ExtensionInstallForcelist",
    "ExtensionSettings",
];
/// Chrome stores list policies as numbered registry values under a subkey; any such subkey blocks.
const GATED_SUBKEYS: [&str; 3] = ["RestoreOnStartupURLs", "ExtensionInstallForcelist", "ExtensionSettings"];

/// Fixed standard-install candidates: (known-folder root, candidate chrome.exe). Never PATH, never
/// user-supplied executable paths, never other programs.
pub(super) fn chrome_candidates(program_files: &Path, program_files_x86: &Path) -> Vec<(PathBuf, PathBuf)> {
    let mut out: Vec<(PathBuf, PathBuf)> = Vec::new();
    for root in [program_files, program_files_x86] {
        if root.as_os_str().is_empty() {
            continue;
        }
        let mut candidate = root.to_path_buf();
        for part in CHROME_RELATIVE_PATH {
            candidate.push(part);
        }
        if out.iter().any(|(existing, _)| existing == root) {
            continue;
        }
        out.push((root.to_path_buf(), candidate));
    }
    out
}

/// Quote one argv element for the Windows C runtime / `CommandLineToArgvW` parser. Our inputs are
/// paths and a canonical URL, so embedded double quotes and control characters are rejected rather
/// than escaped; trailing backslashes are doubled so they never escape the closing quote.
pub(super) fn quote_windows_arg(raw: &str) -> Option<String> {
    if raw.chars().any(|c| c == '"' || c.is_control()) {
        return None;
    }
    let trailing = raw.chars().rev().take_while(|&c| c == '\\').count();
    let mut out = String::with_capacity(raw.len() + 2 + trailing);
    out.push('"');
    out.push_str(raw);
    for _ in 0..trailing {
        out.push('\\');
    }
    out.push('"');
    Some(out)
}

/// Fixed Chrome command line. The five ordinary switches plus Chrome's official DevTools switch
/// are the only options; the last argument is the canonical confirmed loopback URL. No remote
/// debugging, CDP, script, extension, proxy, sandbox or fingerprint switch can be added.
pub(super) fn build_chrome_command(
    exe: &Path,
    profile_dir: &Path,
    url: &str,
) -> Result<String, &'static str> {
    // Raw whitespace/control characters are rejected before URL parsing, which would otherwise
    // silently percent-encode them and accept a target the user never confirmed.
    if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(CHROME_TARGET_UNSUPPORTED);
    }
    let target = devtools_target(url).ok_or(CHROME_TARGET_UNSUPPORTED)?;
    let exe_text = exe.to_str().ok_or(CHROME_COMMAND_INVALID)?;
    if !exe.is_absolute() || exe.file_name().and_then(|n| n.to_str()) != Some("chrome.exe") {
        return Err(CHROME_COMMAND_INVALID);
    }
    let profile_text = profile_dir.to_str().ok_or(CHROME_COMMAND_INVALID)?;
    let profile_leaf = profile_dir.file_name().and_then(|n| n.to_str());
    if !profile_dir.is_absolute()
        || profile_dir.parent().is_none()
        || !profile_leaf.is_some_and(|n| n.starts_with(CHROME_PROFILE_PREFIX))
    {
        return Err(CHROME_COMMAND_INVALID);
    }
    let quoted_exe = quote_windows_arg(exe_text).ok_or(CHROME_COMMAND_INVALID)?;
    let quoted_profile = quote_windows_arg(profile_text).ok_or(CHROME_COMMAND_INVALID)?;
    let quoted_url = quote_windows_arg(target.as_str()).ok_or(CHROME_COMMAND_INVALID)?;
    let line = format!(
        "{quoted_exe} --user-data-dir={quoted_profile} --incognito --no-first-run --no-default-browser-check --new-window --disable-background-mode --auto-open-devtools-for-tabs {quoted_url}"
    );
    if line.encode_utf16().count() > CHROME_MAX_COMMANDLINE_UTF16 {
        return Err(CHROME_COMMAND_INVALID);
    }
    Ok(line)
}

/// Policy value as read from one registry view. Anything that is not the expected REG_DWORD is
/// `Other`, which every value gate treats conservatively.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum PolicyValue {
    Dword(u32),
    Other,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct ChromePolicy {
    pub(super) values: Vec<(String, PolicyValue)>,
    pub(super) subkeys: Vec<String>,
}

impl ChromePolicy {
    fn present(&self, name: &str) -> bool {
        self.values.iter().any(|(key, _)| key.eq_ignore_ascii_case(name))
    }
    fn every_dword_is(&self, name: &str, expected: u32) -> bool {
        self.values
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case(name))
            .all(|(_, value)| matches!(value, PolicyValue::Dword(actual) if *actual == expected))
    }
    fn has_subkey(&self, name: &str) -> bool {
        self.subkeys.iter().any(|key| key.eq_ignore_ascii_case(name))
    }
}

/// Returns the offending Chrome policy name, or `None` when every existing policy is compatible
/// with the fixed independent launch. An existing policy key with unrelated values is fine.
pub(super) fn policy_conflict(policy: &ChromePolicy) -> Option<&'static str> {
    // UserDataDir would override --user-data-dir and point Chrome at a non-private profile.
    if policy.present("UserDataDir") {
        return Some("UserDataDir");
    }
    // DeveloperToolsAvailability: 0 blocks DevTools, 2 blocks it for extensions; only 1 is allowed.
    if policy.present("DeveloperToolsAvailability") && !policy.every_dword_is("DeveloperToolsAvailability", 1) {
        return Some("DeveloperToolsAvailability");
    }
    // Legacy DeveloperToolsDisabled: only 0 (not disabled) is compatible.
    if policy.present("DeveloperToolsDisabled") && !policy.every_dword_is("DeveloperToolsDisabled", 0) {
        return Some("DeveloperToolsDisabled");
    }
    // IncognitoModeAvailability: 0 enabled, 1 disabled, 2 forced; only 0 is compatible.
    if policy.present("IncognitoModeAvailability") && !policy.every_dword_is("IncognitoModeAvailability", 0) {
        return Some("IncognitoModeAvailability");
    }
    // Legacy IncognitoEnabled: only 1 (enabled) is compatible.
    if policy.present("IncognitoEnabled") && !policy.every_dword_is("IncognitoEnabled", 1) {
        return Some("IncognitoEnabled");
    }
    if policy.present("RestoreOnStartup")
        || policy.present("RestoreOnStartupURLs")
        || policy.has_subkey("RestoreOnStartupURLs")
    {
        return Some("RestoreOnStartup");
    }
    if policy.present("ExtensionInstallForcelist") || policy.has_subkey("ExtensionInstallForcelist") {
        return Some("ExtensionInstallForcelist");
    }
    if policy.present("ExtensionSettings") || policy.has_subkey("ExtensionSettings") {
        return Some("ExtensionSettings");
    }
    None
}

/// Result of one read-only observation of only our own launched Chrome UI thread.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WindowPresence {
    /// At least one own `Chrome_WidgetWin_1` window is visible or minimized (iconic).
    Present,
    /// Enumeration completed without error and found no visible/minimized own Chrome window.
    Absent,
    /// The enumeration or a required window query failed; never guess termination from this.
    QueryError,
}

/// Pure state machine for auto-finishing the owned Chrome session after the user closes its
/// window. It intentionally stays conservative: before a real own visible/minimized window has
/// been observed, absence is never treated as closing (slow startup is not killed). Once seen,
/// the window must be continuously absent for `CHROME_WINDOW_ABSENT_STABLE` with no query errors.
#[derive(Debug, Default)]
pub(super) struct WindowWatch {
    seen: bool,
    absent_since: Option<Instant>,
    ended: bool,
}

impl WindowWatch {
    pub(super) fn new() -> Self {
        Self::default()
    }
    /// Returns true exactly once when the owned session should be finished now.
    pub(super) fn observe(&mut self, now: Instant, presence: WindowPresence) -> bool {
        if self.ended {
            return false;
        }
        match presence {
            WindowPresence::Present => {
                self.seen = true;
                self.absent_since = None;
            }
            WindowPresence::QueryError => {
                // A failed query breaks the continuous no-error confirmation window.
                self.absent_since = None;
            }
            WindowPresence::Absent => {
                if !self.seen {
                    return false;
                }
                let since = *self.absent_since.get_or_insert(now);
                if now.saturating_duration_since(since) >= CHROME_WINDOW_ABSENT_STABLE {
                    self.ended = true;
                    return true;
                }
            }
        }
        false
    }
}

/// Pure classifier for one window that has already been enumerated from our own UI thread.
/// PID, TID and exact class must all match, and a minimized (iconic) window still counts as in use.
pub(super) fn is_own_chrome_window(
    expected_process_id: u32,
    expected_thread_id: u32,
    window_process_id: u32,
    window_thread_id: u32,
    class_name: &str,
    visible: bool,
    iconic: bool,
) -> bool {
    expected_process_id != 0
        && expected_thread_id != 0
        && window_process_id == expected_process_id
        && window_thread_id == expected_thread_id
        && class_name == CHROME_WINDOW_CLASS
        && (visible || iconic)
}

/// Defense in depth before any recursive delete: only an absolute path whose leaf still carries
/// our unique private prefix and has no traversal components may be cleaned. Anything else is left
/// untouched.
pub(super) fn is_owned_profile_path(path: &Path) -> bool {
    path.is_absolute()
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(CHROME_PROFILE_PREFIX))
        && path
            .components()
            .all(|part| !matches!(part, std::path::Component::CurDir | std::path::Component::ParentDir))
}

// ---------------------------------------------------------------------------
// Windows implementation: owned handles, standard-location detection, policy read, Job launch
// ---------------------------------------------------------------------------

mod win {
    use super::PolicyValue;
    use super::super::ChromeDebugStatus;
    use super::{
        CHROME_JOB_FAILED, CHROME_LAUNCH_FAILED, CHROME_NOT_FOUND,
        CHROME_POLICY_CONFLICT, CHROME_POLICY_UNREADABLE, CHROME_PROFILE_PREFIX,
        CHROME_REQUESTED_NOTICE, CHROME_VERIFY_FAILED, GATED_SUBKEYS, GATED_VALUE_POLICIES,
        ChromePolicy, WindowPresence, WindowWatch, build_chrome_command, chrome_candidates,
        is_owned_profile_path, is_own_chrome_window,
    };
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS, GetLastError,
        HANDLE, HWND, LPARAM, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Security::Cryptography::{
        CERT_CONTEXT, CERT_NAME_SIMPLE_DISPLAY_TYPE, CertGetNameStringW,
    };
    use windows_sys::Win32::Security::WinTrust::{
        WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_FILE_INFO,
        WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_REVOCATION_CHECK_NONE, WTD_REVOKE_NONE,
        WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE, WTHelperGetProvCertFromChain,
        WTHelperGetProvSignerFromChain, WTHelperProvDataFromStateData, WinVerifyTrust,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VS_FIXEDFILEINFO, VerQueryValueW,
    };
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        TerminateJobObject,
    };
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY,
        REG_DWORD, REG_VALUE_TYPE, RegCloseKey, RegOpenKeyExW, RegQueryValueExW,
    };
    use windows_sys::Win32::System::Threading::{
        CREATE_SUSPENDED, CreateProcessW, PROCESS_INFORMATION, ResumeThread, STARTUPINFOW,
        TerminateProcess, WaitForSingleObject,
    };
    use windows_sys::Win32::UI::Shell::{FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX86, SHGetKnownFolderPath};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumThreadWindows, GetClassNameW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    };
    use windows_sys::core::BOOL;

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }
    fn wide_path(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    }

    struct OwnedHandle(HANDLE);
    // Kernel handles are safe to wait on and close from another thread; moving the sole owning
    // handle into the bounded cleanup thread transfers that ownership without aliasing.
    unsafe impl Send for OwnedHandle {}
    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CloseHandle(self.0) };
            }
        }
    }
    /// Private Job Object. Closing the last handle terminates every process still in the Job, so
    /// both explicit shutdown and an OpenSilk crash/exit end only our own Chrome process tree.
    struct JobHandle(HANDLE);
    impl Drop for JobHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    TerminateJobObject(self.0, 1);
                    CloseHandle(self.0);
                }
            }
        }
    }
    struct RegKey(HKEY);
    impl Drop for RegKey {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { RegCloseKey(self.0) };
            }
        }
    }

    /// Standard Windows known folder, never PATH. Any failure is a real detection failure.
    fn known_folder(folder: &windows_sys::core::GUID) -> Result<PathBuf, String> {
        let mut raw: *mut u16 = std::ptr::null_mut();
        let hr = unsafe { SHGetKnownFolderPath(folder, 0, std::ptr::null_mut(), &mut raw) };
        if hr < 0 || raw.is_null() {
            return Err(CHROME_NOT_FOUND.to_owned());
        }
        let mut len = 0usize;
        while len < 32768 && unsafe { *raw.add(len) } != 0 {
            len += 1;
        }
        let text = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(raw, len) });
        unsafe { CoTaskMemFree(raw.cast()) };
        if text.is_empty() {
            return Err(CHROME_NOT_FOUND.to_owned());
        }
        Ok(PathBuf::from(text))
    }

    fn version_string(buf: &[u8], key: &str) -> Option<String> {
        let wide_key = wide(key);
        let mut ptr: *mut c_void = std::ptr::null_mut();
        let mut len: u32 = 0;
        let ok = unsafe {
            VerQueryValueW(buf.as_ptr().cast(), wide_key.as_ptr(), &mut ptr, &mut len)
        };
        if ok == 0 || ptr.is_null() || len == 0 {
            return None;
        }
        // VerQueryValueW reports this length in UTF-16 characters including the NUL terminator;
        // slicing `len` units and stopping at the first NUL keeps the full value without overrun.
        let units = unsafe { std::slice::from_raw_parts(ptr.cast::<u16>(), len as usize) };
        let end = units.iter().position(|&c| c == 0).unwrap_or(units.len());
        Some(String::from_utf16_lossy(&units[..end]))
    }

    /// Product/company from the PE version resource must name Google Chrome / Google LLC.
    fn verify_version_resource(path: &Path) -> Result<(), &'static str> {
        let file = wide_path(path);
        let mut handle: u32 = 0;
        let size = unsafe { GetFileVersionInfoSizeW(file.as_ptr(), &mut handle) };
        if size == 0 {
            return Err(CHROME_VERIFY_FAILED);
        }
        let mut buf = vec![0u8; size as usize];
        if unsafe { GetFileVersionInfoW(file.as_ptr(), 0, size, buf.as_mut_ptr().cast()) } == 0 {
            return Err(CHROME_VERIFY_FAILED);
        }
        let mut ptr: *mut c_void = std::ptr::null_mut();
        let mut len: u32 = 0;
        let root_key = wide("\\");
        let fixed_ok = unsafe { VerQueryValueW(buf.as_ptr().cast(), root_key.as_ptr(), &mut ptr, &mut len) };
        if fixed_ok == 0 || ptr.is_null() || (len as usize) < std::mem::size_of::<VS_FIXEDFILEINFO>() {
            return Err(CHROME_VERIFY_FAILED);
        }
        let fixed = unsafe { &*(ptr as *const VS_FIXEDFILEINFO) };
        // 0xFEEF04BD is the fixed version signature; dwFileType 1 is VFT_APP.
        if fixed.dwSignature != 0xFEEF04BD || fixed.dwFileType != 1 {
            return Err(CHROME_VERIFY_FAILED);
        }
        let translation_key = wide("\\VarFileInfo\\Translation");
        let tr_ok = unsafe {
            VerQueryValueW(buf.as_ptr().cast(), translation_key.as_ptr(), &mut ptr, &mut len)
        };
        if tr_ok == 0 || ptr.is_null() || len < 4 {
            return Err(CHROME_VERIFY_FAILED);
        }
        let language = unsafe { *ptr.cast::<u16>() };
        let codepage = unsafe { *ptr.cast::<u16>().add(1) };
        let prefix = format!("\\StringFileInfo\\{language:04x}{codepage:04x}\\");
        let product = version_string(&buf, &format!("{prefix}ProductName")).ok_or(CHROME_VERIFY_FAILED)?;
        let company = version_string(&buf, &format!("{prefix}CompanyName")).ok_or(CHROME_VERIFY_FAILED)?;
        if product != "Google Chrome" || company != "Google LLC" {
            return Err(CHROME_VERIFY_FAILED);
        }
        Ok(())
    }

    fn certificate_simple_name(cert: *const CERT_CONTEXT) -> Option<String> {
        if cert.is_null() {
            return None;
        }
        let mut buf = [0u16; 256];
        let len = unsafe {
            CertGetNameStringW(
                cert,
                CERT_NAME_SIMPLE_DISPLAY_TYPE,
                0,
                std::ptr::null(),
                buf.as_mut_ptr(),
                buf.len() as u32,
            )
        };
        if len <= 1 || len as usize > buf.len() {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..len as usize - 1]))
    }

    /// Real Authenticode verification with cached material only (no network retrieval), then the
    /// signer certificate's simple name must be exactly `Google LLC`. Conservative failure refuses.
    fn verify_authenticode_google(path: &Path) -> Result<(), &'static str> {
        let file_path = wide_path(path);
        let mut file_info = WINTRUST_FILE_INFO {
            cbStruct: std::mem::size_of::<WINTRUST_FILE_INFO>() as u32,
            pcwszFilePath: file_path.as_ptr(),
            hFile: std::ptr::null_mut(),
            pgKnownSubject: std::ptr::null_mut(),
        };
        let mut data = WINTRUST_DATA::default();
        data.cbStruct = std::mem::size_of::<WINTRUST_DATA>() as u32;
        data.dwUIChoice = WTD_UI_NONE;
        data.fdwRevocationChecks = WTD_REVOKE_NONE;
        data.dwUnionChoice = WTD_CHOICE_FILE;
        data.Anonymous.pFile = &mut file_info;
        data.dwStateAction = WTD_STATEACTION_VERIFY;
        data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_NONE;
        let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
        let status = unsafe {
            WinVerifyTrust(
                std::ptr::null_mut(),
                &mut action,
                (&mut data as *mut WINTRUST_DATA).cast(),
            )
        };
        let mut publisher_ok = false;
        if status == 0 && !data.hWVTStateData.is_null() {
            unsafe {
                let provider = WTHelperProvDataFromStateData(data.hWVTStateData);
                if !provider.is_null() {
                    let signer = WTHelperGetProvSignerFromChain(provider, 0, 0, 0);
                    if !signer.is_null() {
                        let cert = WTHelperGetProvCertFromChain(signer, 0);
                        if !cert.is_null() && !(*cert).pCert.is_null() {
                            publisher_ok = certificate_simple_name((*cert).pCert).as_deref() == Some("Google LLC");
                        }
                    }
                }
            }
        }
        if !data.hWVTStateData.is_null() {
            data.dwStateAction = WTD_STATEACTION_CLOSE;
            unsafe {
                WinVerifyTrust(
                    std::ptr::null_mut(),
                    &mut action,
                    (&mut data as *mut WINTRUST_DATA).cast(),
                );
            }
        }
        if publisher_ok { Ok(()) } else { Err(CHROME_VERIFY_FAILED) }
    }

    fn verify_chrome_binary(path: &Path) -> Result<(), &'static str> {
        verify_version_resource(path)?;
        verify_authenticode_google(path)?;
        Ok(())
    }

    /// Formal detection. Only the first existing standard-location candidate is ever considered;
    /// its canonical target must stay exactly under the same known folder (junctions/symlinks are
    /// refused), then its version resource and signature are verified. Never scans or runs anything.
    pub(super) fn detect_chrome_install() -> Result<PathBuf, String> {
        let program_files = known_folder(&FOLDERID_ProgramFiles)?;
        let program_files_x86 = known_folder(&FOLDERID_ProgramFilesX86)?;
        for (root, candidate) in chrome_candidates(&program_files, &program_files_x86) {
            let meta = match std::fs::symlink_metadata(&candidate) {
                Ok(meta) => meta,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err(CHROME_VERIFY_FAILED.to_owned()),
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(CHROME_VERIFY_FAILED.to_owned());
            }
            let canonical_root = std::fs::canonicalize(&root).map_err(|_| CHROME_VERIFY_FAILED.to_owned())?;
            let mut expected = canonical_root;
            for part in ["Google", "Chrome", "Application", "chrome.exe"] {
                expected.push(part);
            }
            let actual = std::fs::canonicalize(&candidate).map_err(|_| CHROME_VERIFY_FAILED.to_owned())?;
            if actual != expected {
                return Err(CHROME_VERIFY_FAILED.to_owned());
            }
            verify_chrome_binary(&candidate)?;
            return Ok(candidate);
        }
        Err(CHROME_NOT_FOUND.to_owned())
    }

    fn read_policy_view(root: HKEY, view: u32) -> Result<ChromePolicy, String> {
        let mut policy = ChromePolicy::default();
        let path = wide(super::CHROME_POLICY_KEY);
        let mut key: HKEY = std::ptr::null_mut();
        let opened = unsafe { RegOpenKeyExW(root, path.as_ptr(), 0, KEY_READ | view, &mut key) };
        if opened == ERROR_FILE_NOT_FOUND || opened == ERROR_PATH_NOT_FOUND {
            return Ok(policy);
        }
        if opened != ERROR_SUCCESS || key.is_null() {
            return Err(CHROME_POLICY_UNREADABLE.to_owned());
        }
        let key = RegKey(key);
        for name in GATED_VALUE_POLICIES {
            let value_name = wide(name);
            let mut value_type: REG_VALUE_TYPE = 0;
            let mut size: u32 = 0;
            let queried = unsafe {
                RegQueryValueExW(
                    key.0,
                    value_name.as_ptr(),
                    std::ptr::null(),
                    &mut value_type,
                    std::ptr::null_mut(),
                    &mut size,
                )
            };
            if queried == ERROR_FILE_NOT_FOUND {
                continue;
            }
            if queried != ERROR_SUCCESS {
                return Err(CHROME_POLICY_UNREADABLE.to_owned());
            }
            if value_type == REG_DWORD && size == 4 {
                let mut raw: u32 = 0;
                let mut raw_size: u32 = 4;
                let mut raw_type: REG_VALUE_TYPE = 0;
                let reread = unsafe {
                    RegQueryValueExW(
                        key.0,
                        value_name.as_ptr(),
                        std::ptr::null(),
                        &mut raw_type,
                        (&mut raw as *mut u32).cast::<u8>(),
                        &mut raw_size,
                    )
                };
                if reread != ERROR_SUCCESS || raw_type != REG_DWORD || raw_size != 4 {
                    return Err(CHROME_POLICY_UNREADABLE.to_owned());
                }
                policy.values.push((name.to_owned(), PolicyValue::Dword(raw)));
            } else {
                policy.values.push((name.to_owned(), PolicyValue::Other));
            }
        }
        for subkey_name in GATED_SUBKEYS {
            let subkey = wide(subkey_name);
            let mut subkey_handle: HKEY = std::ptr::null_mut();
            let opened = unsafe { RegOpenKeyExW(key.0, subkey.as_ptr(), 0, KEY_READ | view, &mut subkey_handle) };
            if opened == ERROR_SUCCESS && !subkey_handle.is_null() {
                policy.subkeys.push(subkey_name.to_owned());
                unsafe { RegCloseKey(subkey_handle) };
            } else if opened == ERROR_FILE_NOT_FOUND || opened == ERROR_PATH_NOT_FOUND {
                continue;
            } else {
                return Err(CHROME_POLICY_UNREADABLE.to_owned());
            }
        }
        Ok(policy)
    }

    /// Read-only policy gate across HKLM/HKCU and both 32/64-bit registry views; never writes.
    pub(super) fn check_chrome_policy() -> Result<(), String> {
        let mut merged = ChromePolicy::default();
        for (root, view) in [
            (HKEY_LOCAL_MACHINE, KEY_WOW64_64KEY),
            (HKEY_LOCAL_MACHINE, KEY_WOW64_32KEY),
            (HKEY_CURRENT_USER, KEY_WOW64_64KEY),
            (HKEY_CURRENT_USER, KEY_WOW64_32KEY),
        ] {
            let part = read_policy_view(root, view)?;
            merged.values.extend(part.values);
            merged.subkeys.extend(part.subkeys);
        }
        if super::policy_conflict(&merged).is_some() {
            return Err(CHROME_POLICY_CONFLICT.to_owned());
        }
        Ok(())
    }

    fn create_kill_on_close_job() -> Result<JobHandle, &'static str> {
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err(CHROME_JOB_FAILED);
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            windows_sys::Win32::System::JobObjects::SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if configured == 0 {
            unsafe { CloseHandle(job) };
            return Err(CHROME_JOB_FAILED);
        }
        Ok(JobHandle(job))
    }

    struct SpawnedProcess {
        process: OwnedHandle,
        thread: OwnedHandle,
        process_id: u32,
        thread_id: u32,
    }

    fn create_suspended_process(exe: &Path, command_line: &str) -> Result<SpawnedProcess, u32> {
        let exe_wide = wide_path(exe);
        let mut command_wide: Vec<u16> = command_line.encode_utf16().chain(std::iter::once(0)).collect();
        let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
        startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut process: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let created = unsafe {
            CreateProcessW(
                exe_wide.as_ptr(),
                command_wide.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                CREATE_SUSPENDED,
                std::ptr::null(),
                std::ptr::null(),
                &startup,
                &mut process,
            )
        };
        if created == 0 {
            return Err(unsafe { GetLastError() });
        }
        Ok(SpawnedProcess {
            process: OwnedHandle(process.hProcess),
            thread: OwnedHandle(process.hThread),
            process_id: process.dwProcessId,
            thread_id: process.dwThreadId,
        })
    }

    struct ThreadWindowQuery {
        process_id: u32,
        thread_id: u32,
        found: bool,
        error: bool,
    }

    /// Callback for EnumThreadWindows scoped to our own launched main UI thread only. PID/TID are
    /// validated BEFORE reading the class: a window not created by our exact process+thread is
    /// never inspected further or touched. Window titles are never read.
    unsafe extern "system" fn enum_thread_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
        if lparam == 0 {
            return 0;
        }
        let ctx = unsafe { &mut *(lparam as *mut ThreadWindowQuery) };
        let mut window_pid: u32 = 0;
        let window_tid = unsafe { GetWindowThreadProcessId(hwnd, &mut window_pid) };
        if window_tid == 0 || window_pid == 0 {
            ctx.error = true;
            return 1;
        }
        if window_tid != ctx.thread_id || window_pid != ctx.process_id {
            return 1;
        }
        let mut class_buf = [0u16; 32];
        let class_len = unsafe { GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32) };
        if class_len <= 0 || class_len as usize > class_buf.len() {
            ctx.error = true;
            return 1;
        }
        let class_name = String::from_utf16_lossy(&class_buf[..class_len as usize]);
        let visible = unsafe { IsWindowVisible(hwnd) } != 0;
        let iconic = unsafe { IsIconic(hwnd) } != 0;
        if is_own_chrome_window(
            ctx.process_id,
            ctx.thread_id,
            window_pid,
            window_tid,
            &class_name,
            visible,
            iconic,
        ) {
            ctx.found = true;
        }
        1
    }

    fn query_own_chrome_window(session: &ChromeSession) -> WindowPresence {
        let mut query = ThreadWindowQuery {
            process_id: session.process_id,
            thread_id: session.thread_id,
            found: false,
            error: false,
        };
        let enumerated = unsafe {
            EnumThreadWindows(
                session.thread_id,
                Some(enum_thread_window),
                (&mut query as *mut ThreadWindowQuery) as LPARAM,
            )
        };
        if enumerated == 0 {
            return WindowPresence::QueryError;
        }
        if query.found {
            WindowPresence::Present
        } else if query.error {
            WindowPresence::QueryError
        } else {
            WindowPresence::Absent
        }
    }

    struct ChromeSession {
        job: JobHandle,
        process: OwnedHandle,
        /// Retained handle of the exact main UI thread from CreateProcessW; keeping it open
        /// prevents the thread id from being recycled while own-window monitoring is active.
        thread: OwnedHandle,
        process_id: u32,
        thread_id: u32,
        watch: WindowWatch,
        profile: Option<tempfile::TempDir>,
        bound_tab: u8,
    }

    pub(crate) struct ChromeDebug {
        session: Option<ChromeSession>,
    }

    impl ChromeDebug {
        pub(crate) const fn new() -> Self {
            Self { session: None }
        }
        pub(crate) fn status(&self) -> ChromeDebugStatus {
            ChromeDebugStatus { running: self.session.is_some() }
        }
        fn bound_tab(&self) -> Option<u8> {
            self.session.as_ref().map(|session| session.bound_tab)
        }
        /// Reconciles only our own root process handle and windows of our own main UI thread.
        /// Returns true when the owned session just finished: the root exited, or a previously
        /// seen own visible/minimized Chrome window stayed continuously absent for the stable
        /// interval with no query errors. Never-seen windows and query errors never terminate.
        pub(crate) fn reconcile(&mut self) -> bool {
            let Some(session) = self.session.as_mut() else { return false };
            // 0 is WAIT_OBJECT_0; WAIT_TIMEOUT means our root is still running. Any other result
            // is a query failure and must never be treated as an exited process or as absence.
            let wait = unsafe { WaitForSingleObject(session.process.0, 0) };
            let exited = if wait == 0 {
                true
            } else if wait == WAIT_TIMEOUT {
                false
            } else {
                session.watch.observe(Instant::now(), WindowPresence::QueryError);
                return false;
            };
            let window_finished = if exited {
                false
            } else {
                let presence = query_own_chrome_window(session);
                session.watch.observe(Instant::now(), presence)
            };
            if exited || window_finished {
                self.finish();
                true
            } else {
                false
            }
        }
        fn finish(&mut self) {
            let Some(session) = self.session.take() else { return };
            let ChromeSession { job, process, thread, profile, .. } = session;
            // Close our Job immediately: this alone terminates only this launch's process tree.
            // Waiting on our own process handle and cleaning the exact owned TempDir happen in a
            // background thread so slow filesystem work never blocks the UI/native call.
            drop(job);
            schedule_profile_cleanup(process, thread, profile);
        }
        pub(crate) fn end_for_tab(&mut self, tab: u8) {
            if self.bound_tab() == Some(tab) {
                self.finish();
            }
        }
        pub(crate) fn shutdown(&mut self) {
            self.finish();
        }
        pub(crate) fn launch(&mut self, url: &str, tab: u8) -> Result<&'static str, String> {
            self.reconcile();
            if self.session.is_some() {
                return Err(super::CHROME_ALREADY_OPEN.to_owned());
            }
            let exe = detect_chrome_install()?;
            check_chrome_policy()?;
            let profile = tempfile::Builder::new()
                .prefix(CHROME_PROFILE_PREFIX)
                .tempdir()
                .map_err(|_| CHROME_LAUNCH_FAILED.to_owned())?;
            let command_line = build_chrome_command(&exe, profile.path(), url).map_err(str::to_owned)?;
            let job = create_kill_on_close_job().map_err(str::to_owned)?;
            let spawned = match create_suspended_process(&exe, &command_line) {
                Ok(spawned) => spawned,
                Err(code) => return Err(format!("{CHROME_LAUNCH_FAILED}（系统错误码 {code}）")),
            };
            let SpawnedProcess { process, thread, process_id, thread_id } = spawned;
            if unsafe { AssignProcessToJobObject(job.0, process.0) } == 0 {
                let code = unsafe { GetLastError() };
                // Only this still-suspended child is terminated; it never ran any code. Closing
                // our Job and cleaning the exact owned TempDir happen in the bounded reaper.
                unsafe { TerminateProcess(process.0, 1) };
                drop(job);
                schedule_profile_cleanup(process, thread, Some(profile));
                return Err(format!("{CHROME_JOB_FAILED}（系统错误码 {code}）"));
            }
            if unsafe { ResumeThread(thread.0) } == u32::MAX {
                let code = unsafe { GetLastError() };
                drop(job);
                schedule_profile_cleanup(process, thread, Some(profile));
                return Err(format!("{CHROME_LAUNCH_FAILED}（系统错误码 {code}）"));
            }
            self.session = Some(ChromeSession {
                job,
                process,
                thread,
                process_id,
                thread_id,
                watch: WindowWatch::new(),
                profile: Some(profile),
                bound_tab: tab,
            });
            Ok(CHROME_REQUESTED_NOTICE)
        }
    }

    impl Drop for ChromeDebug {
        fn drop(&mut self) {
            self.finish();
        }
    }

    /// Background reaper for ONLY our own retained process/thread handles and exact owned TempDir.
    /// The caller closes our Job first and returns immediately; this thread waits (bounded) on our
    /// own process handle, closes our handles, then removes only the exact owned directory with
    /// bounded retries. On any failure it leaves the directory untouched rather than widening scope.
    fn schedule_profile_cleanup(process: OwnedHandle, thread: OwnedHandle, profile: Option<tempfile::TempDir>) {
        let path = profile.map(|dir| dir.keep());
        let _ = std::thread::Builder::new()
            .name("opensilk-chrome-reap".into())
            .spawn(move || {
                let _ = unsafe { WaitForSingleObject(process.0, 5000) };
                drop(process);
                drop(thread);
                if let Some(path) = path {
                    cleanup_owned_profile(&path);
                }
            });
    }

    fn cleanup_owned_profile(path: &Path) {
        if !is_owned_profile_path(path) {
            return;
        }
        for attempt in 0..40u32 {
            if std::fs::remove_dir_all(path).is_ok() || !path.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(if attempt < 8 { 100 } else { 250 }));
        }
    }

    /// Low-risk test helper: creates and configures the same private Job without launching anything.
    #[cfg(test)]
    pub(super) fn test_job_accepts_kill_on_close() -> bool {
        let Ok(job) = create_kill_on_close_job() else { return false };
        let mut in_job = 0i32;
        let queried = unsafe {
            windows_sys::Win32::System::JobObjects::IsProcessInJob(
                windows_sys::Win32::System::Threading::GetCurrentProcess(),
                job.0,
                &mut in_job,
            )
        };
        queried != 0 && in_job == 0
    }

    /// Low-risk test helper: enumerates only the current test thread's windows through the same
    /// official API to confirm the call returns success and never reports a foreign PID/TID.
    #[cfg(test)]
    pub(super) fn test_enum_thread_windows_scoped_to_current_thread() -> (bool, usize, usize) {
        use windows_sys::Win32::System::Threading::GetCurrentThreadId;
        struct Ctx {
            process_id: u32,
            thread_id: u32,
            windows: usize,
            foreign: usize,
        }
        unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
            if lparam == 0 {
                return 0;
            }
            let ctx = unsafe { &mut *(lparam as *mut Ctx) };
            let mut window_pid: u32 = 0;
            let window_tid = unsafe { GetWindowThreadProcessId(hwnd, &mut window_pid) };
            if window_tid != 0 && window_tid == ctx.thread_id && window_pid == ctx.process_id {
                ctx.windows += 1;
            } else {
                ctx.foreign += 1;
            }
            1
        }
        let mut ctx = Ctx {
            process_id: std::process::id(),
            thread_id: unsafe { GetCurrentThreadId() },
            windows: 0,
            foreign: 0,
        };
        let ok = unsafe {
            EnumThreadWindows(
                ctx.thread_id,
                Some(callback),
                (&mut ctx as *mut Ctx) as LPARAM,
            )
        };
        (ok != 0, ctx.windows, ctx.foreign)
    }

    /// Low-risk test helper: verifies the exact owned TempDir cleanup path removes an owned
    /// prefixed fixture directory (including files) and leaves a non-owned fixture untouched.
    #[cfg(test)]
    pub(super) fn test_cleanup_owned_profile_removes_only_owned() -> (bool, bool) {
        let owned = tempfile::Builder::new().prefix(CHROME_PROFILE_PREFIX).tempdir().unwrap();
        let owned_path = owned.keep();
        std::fs::write(owned_path.join("Preferences"), b"fixture").unwrap();
        cleanup_owned_profile(&owned_path);
        let removed_owned = !owned_path.exists();
        let foreign = tempfile::Builder::new().prefix("opensilk-foreign-").tempdir().unwrap();
        let foreign_path = foreign.path().to_path_buf();
        cleanup_owned_profile(&foreign_path);
        let kept_foreign = foreign_path.exists();
        (removed_owned, kept_foreign)
    }
}

pub(super) use win::ChromeDebug;

// ---------------------------------------------------------------------------
// Tests: pure policy + fixtures + low-risk real Win32 Job/argv parser paths. No Chrome launch,
// no personal data, no network, no registry writes.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn fixture_exe() -> PathBuf {
        PathBuf::from(r"C:\Program Files\Google\Chrome\Application\chrome.exe")
    }
    fn fixture_profile() -> PathBuf {
        PathBuf::from(r"C:\Users\A B\AppData\Local\Temp\opensilk-chrome-fixture123")
    }

    #[test]
    fn chrome_messages_are_honest_distinct_and_never_claim_fallback_or_success() {
        assert_eq!(CHROME_ALREADY_OPEN, "本次独立 Chrome 已打开，请先关闭或切到它");
        let errors = [
            CHROME_NOT_FOUND,
            CHROME_VERIFY_FAILED,
            CHROME_POLICY_CONFLICT,
            CHROME_POLICY_UNREADABLE,
            CHROME_JOB_FAILED,
            CHROME_LAUNCH_FAILED,
            CHROME_TARGET_UNSUPPORTED,
            CHROME_COMMAND_INVALID,
        ];
        for error in errors {
            assert!(error.ends_with('。'), "{error}");
            assert!(error.contains("未") || error.contains("无法"), "{error}");
            assert!(!error.contains("已打开"), "{error}");
            assert!(error.chars().count() <= 64, "{error}");
        }
        for error in [CHROME_NOT_FOUND, CHROME_VERIFY_FAILED, CHROME_POLICY_CONFLICT, CHROME_POLICY_UNREADABLE, CHROME_JOB_FAILED] {
            assert!(error.contains("未打开 Edge 替代窗口") || error.contains("未回退 Edge"), "{error}");
        }
        assert!(CHROME_REQUESTED_NOTICE.starts_with("已请求启动"));
        assert!(!CHROME_REQUESTED_NOTICE.contains("已打开"));
        assert!(CHROME_REQUESTED_NOTICE.contains("关闭该标签页、重置会话或关闭浏览器时会结束它"));
        assert!(CHROME_REQUESTED_NOTICE.chars().count() <= 64);
        let mut unique: Vec<&str> = errors.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), errors.len());
    }

    #[test]
    fn chrome_candidates_are_fixed_standard_install_paths_only() {
        let pf = Path::new(r"C:\Program Files");
        let pf86 = Path::new(r"C:\Program Files (x86)");
        let both = chrome_candidates(pf, pf86);
        assert_eq!(both.len(), 2);
        assert_eq!(both[0].0, pf);
        assert_eq!(both[0].1, pf.join(r"Google\Chrome\Application\chrome.exe"));
        assert_eq!(both[1].0, pf86);
        assert_eq!(both[1].1, pf86.join(r"Google\Chrome\Application\chrome.exe"));
        // Same root (32-bit Windows or deduped fixtures) appears only once.
        let one = chrome_candidates(pf, pf);
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].1.as_path(), Path::new(r"C:\Program Files\Google\Chrome\Application\chrome.exe"));
        assert!(chrome_candidates(Path::new(""), Path::new("")).is_empty());
    }

    #[test]
    fn quote_windows_arg_is_strict_and_handles_trailing_backslashes() {
        assert_eq!(quote_windows_arg("").as_deref(), Some(r#""""#));
        assert_eq!(quote_windows_arg("--incognito").as_deref(), Some(r#""--incognito""#));
        assert_eq!(quote_windows_arg(r"C:\A B\chrome.exe").as_deref(), Some(r#""C:\A B\chrome.exe""#));
        assert_eq!(quote_windows_arg(r"C:\A B\").as_deref(), Some(r#""C:\A B\\""#));
        assert_eq!(quote_windows_arg(r"C:\A B\\").as_deref(), Some(r#""C:\A B\\\\""#));
        for bad in ["a\"b", "a\nb", "a\rb", "a\0b", "a\tb", "a\u{7f}b"] {
            assert_eq!(quote_windows_arg(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn build_chrome_command_is_fixed_safe_and_never_adds_debug_or_escape_switches() {
        let cmd = build_chrome_command(&fixture_exe(), &fixture_profile(), "HTTP://LOCALHOST:8080/page?x=1").unwrap();
        assert_eq!(
            cmd,
            r#""C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="C:\Users\A B\AppData\Local\Temp\opensilk-chrome-fixture123" --incognito --no-first-run --no-default-browser-check --new-window --disable-background-mode --auto-open-devtools-for-tabs "http://localhost:8080/page?x=1""#
        );
        for required in [
            "--user-data-dir=",
            "--incognito",
            "--no-first-run",
            "--no-default-browser-check",
            "--new-window",
            "--disable-background-mode",
            "--auto-open-devtools-for-tabs",
        ] {
            assert_eq!(cmd.matches(required).count(), 1, "{required}");
        }
        // Only the seven fixed switches precede the one confirmed URL argument.
        let switches: Vec<&str> = cmd.split(" --").skip(1).collect();
        assert_eq!(switches.len(), 7, "{switches:?}");
        assert!(cmd.starts_with(r#""C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="#));
        assert!(cmd.ends_with(r#""http://localhost:8080/page?x=1""#));
        for forbidden in [
            "remote-debugging",
            "no-sandbox",
            "disable-web-security",
            "ignore-certificate-errors",
            "load-extension",
            "--proxy",
            "user-agent",
            "disable-features",
            "enable-features",
        ] {
            assert!(!cmd.contains(forbidden), "{forbidden}");
        }
    }

    #[test]
    fn build_chrome_command_rejects_bad_targets_paths_and_lengths() {
        let exe = fixture_exe();
        let profile = fixture_profile();
        for bad_url in [
            "",
            "https://example.com/",
            "http://localhost/",
            "https://localhost:443/",
            "http://user:pass@127.0.0.1:8080/",
            "http://127.0.0.2:8080/",
            "file:///C:/x.html",
            "javascript:alert(1)",
            "http://localhost:8080/space here",
            "http://localhost:8080/\n",
        ] {
            assert_eq!(build_chrome_command(&exe, &profile, bad_url), Err(CHROME_TARGET_UNSUPPORTED), "{bad_url:?}");
        }
        let good_url = "http://127.0.0.1:8080/";
        assert_eq!(build_chrome_command(Path::new("chrome.exe"), &profile, good_url), Err(CHROME_COMMAND_INVALID));
        assert_eq!(
            build_chrome_command(Path::new(r"C:\Program Files\Google\Chrome\Application\not-chrome.exe"), &profile, good_url),
            Err(CHROME_COMMAND_INVALID)
        );
        assert_eq!(
            build_chrome_command(&exe, Path::new(r"C:\Users\A B\AppData\Local\Temp\daily-profile"), good_url),
            Err(CHROME_COMMAND_INVALID)
        );
        assert_eq!(build_chrome_command(&exe, Path::new("opensilk-chrome-relative"), good_url), Err(CHROME_COMMAND_INVALID));
        // A profile path with an embedded quote can never be constructed, even with the right prefix.
        assert_eq!(
            build_chrome_command(&exe, Path::new("C:\\Temp\\opensilk-chrome-a\"b"), good_url),
            Err(CHROME_COMMAND_INVALID)
        );
        let huge = format!("C:\\Temp\\opensilk-chrome-{}", "a".repeat(8300));
        assert_eq!(build_chrome_command(&exe, Path::new(&huge), good_url), Err(CHROME_COMMAND_INVALID));
        // IPv6 loopback and https with explicit port are supported targets.
        let v6 = build_chrome_command(&exe, &profile, "http://[::1]:5173/x?y=1#z").unwrap();
        assert!(v6.ends_with(r#""http://[::1]:5173/x?y=1#z""#));
        let https = build_chrome_command(&exe, &profile, "https://127.0.0.1:1443/a").unwrap();
        assert!(https.ends_with(r#""https://127.0.0.1:1443/a""#));
    }

    #[test]
    fn policy_gate_blocks_only_dangerous_values_and_subkeys() {
        let empty = ChromePolicy::default();
        assert_eq!(policy_conflict(&empty), None);
        // An existing key with unrelated values/subkeys must not block launch.
        let unrelated = ChromePolicy {
            values: vec![
                ("MetricsReportingEnabled".into(), PolicyValue::Dword(0)),
                ("LocalNetworkAccessAllowedForUrls".into(), PolicyValue::Other),
            ],
            subkeys: vec!["LocalNetworkAccessAllowedForUrls".into(), "HomepageLocation".into()],
        };
        assert_eq!(policy_conflict(&unrelated), None);

        let allowed = ChromePolicy {
            values: vec![
                ("DeveloperToolsAvailability".into(), PolicyValue::Dword(1)),
                ("DeveloperToolsDisabled".into(), PolicyValue::Dword(0)),
                ("IncognitoModeAvailability".into(), PolicyValue::Dword(0)),
                ("IncognitoEnabled".into(), PolicyValue::Dword(1)),
                ("SomeUnrelatedString".into(), PolicyValue::Other),
            ],
            subkeys: vec![],
        };
        assert_eq!(policy_conflict(&allowed), None);

        let conflicts: Vec<(ChromePolicy, &str)> = vec![
            (ChromePolicy { values: vec![("UserDataDir".into(), PolicyValue::Other)], subkeys: vec![] }, "UserDataDir"),
            (ChromePolicy { values: vec![("DeveloperToolsAvailability".into(), PolicyValue::Dword(0))], subkeys: vec![] }, "DeveloperToolsAvailability"),
            (ChromePolicy { values: vec![("DeveloperToolsAvailability".into(), PolicyValue::Dword(2))], subkeys: vec![] }, "DeveloperToolsAvailability"),
            (ChromePolicy { values: vec![("DeveloperToolsAvailability".into(), PolicyValue::Other)], subkeys: vec![] }, "DeveloperToolsAvailability"),
            (ChromePolicy { values: vec![("DeveloperToolsDisabled".into(), PolicyValue::Dword(1))], subkeys: vec![] }, "DeveloperToolsDisabled"),
            (ChromePolicy { values: vec![("IncognitoModeAvailability".into(), PolicyValue::Dword(1))], subkeys: vec![] }, "IncognitoModeAvailability"),
            (ChromePolicy { values: vec![("IncognitoModeAvailability".into(), PolicyValue::Dword(2))], subkeys: vec![] }, "IncognitoModeAvailability"),
            (ChromePolicy { values: vec![("IncognitoEnabled".into(), PolicyValue::Dword(0))], subkeys: vec![] }, "IncognitoEnabled"),
            (ChromePolicy { values: vec![("RestoreOnStartup".into(), PolicyValue::Dword(4))], subkeys: vec![] }, "RestoreOnStartup"),
            (ChromePolicy { values: vec![], subkeys: vec!["RestoreOnStartupURLs".into()] }, "RestoreOnStartup"),
            (ChromePolicy { values: vec![("ExtensionInstallForcelist".into(), PolicyValue::Other)], subkeys: vec![] }, "ExtensionInstallForcelist"),
            (ChromePolicy { values: vec![], subkeys: vec!["ExtensionInstallForcelist".into()] }, "ExtensionInstallForcelist"),
            (ChromePolicy { values: vec![("ExtensionSettings".into(), PolicyValue::Other)], subkeys: vec![] }, "ExtensionSettings"),
            (ChromePolicy { values: vec![], subkeys: vec!["ExtensionSettings".into()] }, "ExtensionSettings"),
        ];
        for (policy, expected) in conflicts {
            assert_eq!(policy_conflict(&policy), Some(expected), "{policy:?}");
        }
        // A conflicting duplicate in another registry view wins even if an earlier view allowed it.
        let mixed = ChromePolicy {
            values: vec![
                ("DeveloperToolsAvailability".into(), PolicyValue::Dword(1)),
                ("DeveloperToolsAvailability".into(), PolicyValue::Dword(0)),
            ],
            subkeys: vec![],
        };
        assert_eq!(policy_conflict(&mixed), Some("DeveloperToolsAvailability"));
    }

    #[test]
    fn build_chrome_command_roundtrips_through_real_windows_arg_parser() {
        let cmd = build_chrome_command(&fixture_exe(), &fixture_profile(), "http://127.0.0.1:8080/a?b=1").unwrap();
        let wide: Vec<u16> = cmd.encode_utf16().chain(std::iter::once(0)).collect();
        let mut argc: i32 = 0;
        let argv = unsafe { windows_sys::Win32::UI::Shell::CommandLineToArgvW(wide.as_ptr(), &mut argc) };
        assert!(!argv.is_null(), "CommandLineToArgvW parses the fixed command line");
        let args: Vec<String> = (0..argc as usize)
            .map(|index| unsafe {
                let ptr = *argv.add(index);
                let mut len = 0usize;
                while *ptr.add(len) != 0 {
                    len += 1;
                }
                String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
            })
            .collect();
        unsafe { windows_sys::Win32::Foundation::LocalFree(argv.cast()) };
        assert_eq!(
            args,
            vec![
                r"C:\Program Files\Google\Chrome\Application\chrome.exe".to_owned(),
                r"--user-data-dir=C:\Users\A B\AppData\Local\Temp\opensilk-chrome-fixture123".to_owned(),
                "--incognito".to_owned(),
                "--no-first-run".to_owned(),
                "--no-default-browser-check".to_owned(),
                "--new-window".to_owned(),
                "--disable-background-mode".to_owned(),
                "--auto-open-devtools-for-tabs".to_owned(),
                "http://127.0.0.1:8080/a?b=1".to_owned(),
            ]
        );
    }

    #[test]
    fn kill_on_close_job_is_created_without_spawning_anything() {
        assert!(win::test_job_accepts_kill_on_close());
    }

    #[test]
    fn low_risk_lifecycle_paths_cleanup_only_owned_tempdir() {
        // No session: reconcile/end_for_tab/shutdown are harmless no-ops.
        let mut debug = ChromeDebug::new();
        assert!(!debug.status().running);
        assert!(!debug.reconcile());
        debug.end_for_tab(1);
        debug.shutdown();
        // A TempDir with our private prefix is the only kind build_chrome_command accepts.
        let private = tempfile::Builder::new().prefix(CHROME_PROFILE_PREFIX).tempdir().unwrap();
        assert!(build_chrome_command(&fixture_exe(), private.path(), "http://localhost:5173/").is_ok());
        assert!(is_owned_profile_path(private.path()));
    }

    #[test]
    fn owned_profile_path_guard_rejects_other_or_traversal_paths() {
        assert!(is_owned_profile_path(Path::new(r"C:\Users\A B\AppData\Local\Temp\opensilk-chrome-abc123")));
        for bad in [
            Path::new(r"C:\Users\A B\AppData\Local\Temp\daily-profile"),
            Path::new(r"opensilk-chrome-relative"),
            Path::new(r"C:\Temp\daily\..\opensilk-chrome-x"),
            Path::new(r"C:\Temp\opensilk-chrome-x\.."),
            Path::new(r"C:\Temp\opensilk-chrome-x\child"),
        ] {
            assert!(!is_owned_profile_path(bad), "{bad:?}");
        }
    }

    #[test]
    fn window_watch_never_guesses_during_slow_startup() {
        let base = Instant::now();
        let at = |ms: u64| base + Duration::from_millis(ms);
        let mut watch = WindowWatch::new();
        // Startup may take any time before an own visible/minimized Chrome window is actually seen.
        for ms in [0u64, 500, 2_000, 10_000, 120_000] {
            assert!(!watch.observe(at(ms), WindowPresence::Absent), "absent before first sight must not finish at {ms}ms");
        }
        assert!(!watch.observe(at(120_500), WindowPresence::Present), "first real own window is recorded");
        assert!(!watch.observe(at(121_000), WindowPresence::Absent));
        assert!(!watch.observe(at(122_999), WindowPresence::Absent), "1.999s absence is still within the stable window");
        assert!(watch.observe(at(123_000), WindowPresence::Absent), "2s continuous absence after first sight finishes");
    }

    #[test]
    fn window_classifier_counts_only_own_visible_or_minimized_chrome_windows() {
        // A minimized (iconic) own browser window is still in use and must never be treated as closed.
        assert!(is_own_chrome_window(100, 7, 100, 7, CHROME_WINDOW_CLASS, true, false));
        assert!(is_own_chrome_window(100, 7, 100, 7, CHROME_WINDOW_CLASS, false, true));
        assert!(is_own_chrome_window(100, 7, 100, 7, CHROME_WINDOW_CLASS, true, true));
        // Hidden helper windows of our own process/thread do not count as a visible browser window.
        assert!(!is_own_chrome_window(100, 7, 100, 7, CHROME_WINDOW_CLASS, false, false));
        // Minimized own window over a long interval never triggers the absent watchdog.
        let base = Instant::now();
        let mut watch = WindowWatch::new();
        for ms in [0u64, 1_000, 60_000, 600_000] {
            assert!(!watch.observe(base + Duration::from_millis(ms), WindowPresence::Present));
        }
        // External/other-process/other-thread/wrong-class windows never match, so they are untouched.
        for (pid, tid, class, visible, iconic) in [
            (101, 7, CHROME_WINDOW_CLASS, true, false),
            (100, 8, CHROME_WINDOW_CLASS, true, false),
            (100, 7, "Chrome_WidgetWin_0", true, false),
            (100, 7, "OtherWindowClass", true, true),
        ] {
            assert!(
                !is_own_chrome_window(100, 7, pid, tid, class, visible, iconic),
                "foreign/wrong window must not classify as own: pid={pid} tid={tid} class={class}"
            );
        }
        assert!(!is_own_chrome_window(0, 0, 0, 0, CHROME_WINDOW_CLASS, true, false));
    }

    #[test]
    fn window_watch_tolerates_temporary_absence_and_requires_full_stable_window() {
        let base = Instant::now();
        let at = |ms: u64| base + Duration::from_millis(ms);
        let mut watch = WindowWatch::new();
        assert!(!watch.observe(at(0), WindowPresence::Present));
        // Brief disappearance (e.g. temporary switch) shorter than the stable window...
        assert!(!watch.observe(at(1_000), WindowPresence::Absent));
        assert!(!watch.observe(at(2_000), WindowPresence::Absent));
        // ...then the own window is back: the absence timer must reset, never accumulate.
        assert!(!watch.observe(at(2_500), WindowPresence::Present));
        assert!(!watch.observe(at(3_000), WindowPresence::Absent));
        assert!(!watch.observe(at(4_500), WindowPresence::Absent));
        assert!(!watch.observe(at(4_999), WindowPresence::Absent));
        assert!(watch.observe(at(5_000), WindowPresence::Absent));
    }

    #[test]
    fn window_watch_query_errors_reset_and_never_finish() {
        let base = Instant::now();
        let at = |ms: u64| base + Duration::from_millis(ms);
        let mut watch = WindowWatch::new();
        // Query errors before ever seeing an own window can never cause termination.
        for ms in [0u64, 1_000, 10_000] {
            assert!(!watch.observe(at(ms), WindowPresence::QueryError));
        }
        assert!(!watch.observe(at(11_000), WindowPresence::Present));
        assert!(!watch.observe(at(11_500), WindowPresence::Absent));
        assert!(!watch.observe(at(13_000), WindowPresence::Absent));
        assert!(!watch.observe(at(13_500), WindowPresence::QueryError));
        // The error broke the continuous no-error window: timer restarts on the next clean absence.
        assert!(!watch.observe(at(14_000), WindowPresence::Absent));
        assert!(!watch.observe(at(15_500), WindowPresence::Absent));
        assert!(!watch.observe(at(15_900), WindowPresence::QueryError));
        assert!(!watch.observe(at(16_000), WindowPresence::Absent));
        assert!(!watch.observe(at(17_999), WindowPresence::Absent));
        assert!(watch.observe(at(18_000), WindowPresence::Absent));
        // A session whose queries only fail after first sight also never finishes.
        let mut errors_only = WindowWatch::new();
        assert!(!errors_only.observe(at(0), WindowPresence::Present));
        for ms in [1_000u64, 2_000, 3_000, 4_000, 10_000] {
            assert!(!errors_only.observe(at(ms), WindowPresence::QueryError));
        }
    }

    #[test]
    fn window_watch_finishes_once_after_user_closed_window_and_never_leaks_to_next_session() {
        let base = Instant::now();
        let at = |ms: u64| base + Duration::from_millis(ms);
        let mut watch = WindowWatch::new();
        assert!(!watch.observe(at(0), WindowPresence::Present));
        assert!(!watch.observe(at(500), WindowPresence::Absent));
        assert!(!watch.observe(at(2_499), WindowPresence::Absent));
        assert!(watch.observe(at(2_500), WindowPresence::Absent), "user closed window, stable absence reached");
        // Repeated ticks/observations after the decision never report a second finish.
        for ms in [2_501u64, 3_000, 4_000, 60_000] {
            assert!(!watch.observe(at(ms), WindowPresence::Absent));
            assert!(!watch.observe(at(ms), WindowPresence::Present));
        }
        // A fresh session/watch starts unseen: absent observations never inherit the old finish.
        let mut next = WindowWatch::new();
        assert!(!next.observe(at(60_000), WindowPresence::Absent));
        assert!(!next.observe(at(61_000), WindowPresence::Absent));
    }

    #[test]
    fn enum_thread_windows_is_scoped_to_the_calling_thread() {
        let (ok, windows, foreign) = win::test_enum_thread_windows_scoped_to_current_thread();
        assert!(ok, "EnumThreadWindows must return success even when the calling thread has no top-level windows");
        assert_eq!(foreign, 0, "EnumThreadWindows must never report a window of another process/thread");
        // `windows` may be zero on a headless test thread; any reported window was verified as this exact pid/tid.
        let _ = windows;
    }

    #[test]
    fn cleanup_removes_only_exact_owned_tempdir() {
        let (removed_owned, kept_foreign) = win::test_cleanup_owned_profile_removes_only_owned();
        assert!(removed_owned, "exact owned opensilk-chrome-* TempDir must be removed with its files");
        assert!(kept_foreign, "cleanup must never touch a directory without the private prefix");
    }

    #[test]
    fn real_machine_detection_probe_is_env_gated() {
        if std::env::var("OPENSILK_S8_REAL_CHROME_PROBE").as_deref() != Ok("1") {
            return;
        }
        let exe = win::detect_chrome_install().expect("standard Google Chrome install verifies on this machine");
        assert_eq!(exe.file_name().and_then(|n| n.to_str()), Some("chrome.exe"));
        let text = exe.to_string_lossy();
        assert!(text.contains(r"Google\Chrome\Application\chrome.exe"), "{text}");
        assert!(text.starts_with(r"C:\Program Files"), "{text}");
        // Policy read is read-only and the current machine must pass the gate.
        assert_eq!(win::check_chrome_policy(), Ok(()));
    }
}