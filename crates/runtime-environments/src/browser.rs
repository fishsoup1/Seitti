use crate::error::{AppError, ErrorCode};
use crate::model::{
    BrowserDetectionEntry, BrowserKind, BrowserSource, RejectedCandidate, ResolvedBrowser,
};
use crate::util::display_path;
use serde_json::json;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

/// 浏览器解析策略。生产默认实现为 `SystemBrowserPolicy`（仅 Program Files 标准路径 +
/// Authenticode 有效签名者校验 + 厂商版本信息校验）；测试可在 crate 内注入实现。
pub trait BrowserPolicy: Send + Sync {
    fn detect(&self, kind: BrowserKind) -> Result<ResolvedBrowser, AppError>;
    fn validate_explicit(&self, kind: BrowserKind, path: &str) -> Result<ResolvedBrowser, AppError>;
    fn revalidate(
        &self,
        kind: BrowserKind,
        executable: &str,
        source: BrowserSource,
    ) -> Result<ResolvedBrowser, AppError>;

    fn searched_roots(&self, _kind: BrowserKind) -> Vec<String> {
        Vec::new()
    }

    fn detect_all(&self) -> Vec<BrowserDetectionEntry> {
        BrowserKind::ALL
            .iter()
            .map(|&kind| match self.detect(kind) {
                Ok(resolved) => BrowserDetectionEntry::detected(resolved, self.searched_roots(kind)),
                Err(error) => BrowserDetectionEntry::from_error(kind, &error),
            })
            .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileIdentity {
    pub company: String,
    pub product_name: String,
    pub original_filename: String,
    pub version: Option<String>,
    pub signer_organization: String,
}

pub trait VendorVerifier: Send + Sync {
    fn inspect(&self, kind: BrowserKind, canonical_exe: &Path) -> Result<FileIdentity, String>;
}

/// 标准安装根：`<Program Files 基目录>/<relative_root>`。
/// v1 仅允许系统级 Program Files（含 Program Files (x86)），不允许 LOCALAPPDATA/用户目录路径。
#[derive(Debug, Clone)]
pub struct ApprovedInstallRoot {
    pub kind: BrowserKind,
    pub base: PathBuf,
    pub relative_root: PathBuf,
}

impl ApprovedInstallRoot {
    fn expected_root(&self) -> Option<PathBuf> {
        let canonical_base = std::fs::canonicalize(&self.base).ok()?;
        Some(canonical_base.join(&self.relative_root))
    }

    fn display_root(&self) -> String {
        display_path(&self.base.join(&self.relative_root))
    }
}

/// 只信任 Program Files 标准安装路径下的真实标准浏览器可执行文件：
/// 解析重解析点后的规范化路径必须与标准路径完全一致，再通过 Authenticode 有效签名、
/// 签名者 Organization、PE 版本信息资源（CompanyName / ProductName / OriginalFilename）校验。
pub struct BrowserLocator {
    roots: Vec<ApprovedInstallRoot>,
    verifier: Arc<dyn VendorVerifier>,
}

impl BrowserLocator {
    pub fn new(roots: Vec<ApprovedInstallRoot>, verifier: Arc<dyn VendorVerifier>) -> Self {
        Self { roots, verifier }
    }

    pub fn searched_roots(&self, kind: BrowserKind) -> Vec<String> {
        self.roots
            .iter()
            .filter(|root| root.kind == kind)
            .map(ApprovedInstallRoot::display_root)
            .collect()
    }

    fn expected_exe_paths(&self, kind: BrowserKind) -> Vec<PathBuf> {
        self.roots
            .iter()
            .filter(|root| root.kind == kind)
            .filter_map(|root| {
                root.expected_root()
                    .map(|expected_root| expected_root.join(kind.executable_name()))
            })
            .collect()
    }

    pub fn detect(&self, kind: BrowserKind) -> Result<ResolvedBrowser, AppError> {
        let searched = self.searched_roots(kind);
        let mut rejected: Vec<RejectedCandidate> = Vec::new();
        for root in self.roots.iter().filter(|root| root.kind == kind) {
            let Some(expected_root) = root.expected_root() else {
                continue;
            };
            let expected_exe = expected_root.join(kind.executable_name());
            let exists_or_link = expected_exe.exists() || std::fs::symlink_metadata(&expected_exe).is_ok();
            if !exists_or_link {
                continue;
            }
            match self.validate_canonical_standard(kind, &expected_exe, BrowserSource::AutoDetected) {
                Ok(resolved) => return Ok(resolved),
                Err(error)
                    if matches!(
                        error.code,
                        ErrorCode::BrowserRejected | ErrorCode::BrowserNotFound
                    ) =>
                {
                    rejected.push(RejectedCandidate {
                        path: display_path(&expected_exe),
                        reason: error
                            .details
                            .get("reason")
                            .and_then(|v| v.as_str())
                            .unwrap_or("not_found_at_standard_path")
                            .to_string(),
                    });
                }
                Err(error) => return Err(error),
            }
        }
        if !rejected.is_empty() {
            return Err(AppError::browser_rejected(format!(
                "在标准安装路径检测到候选 {}，但未通过安全校验",
                kind.executable_name()
            ))
            .with_details(json!({
                "browser_kind": kind,
                "searched_roots": searched,
                "rejected_candidates": rejected,
            })));
        }
        Err(AppError::browser_not_found(format!(
            "未在 Program Files 标准安装路径中找到 {}",
            kind.executable_name()
        ))
        .with_details(json!({
            "browser_kind": kind,
            "searched_roots": searched,
            "rejected_candidates": [],
        })))
    }

    pub fn validate_explicit(&self, kind: BrowserKind, raw_path: &str) -> Result<ResolvedBrowser, AppError> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
            return Err(self.rejected(kind, "path_invalid", trimmed, None));
        }
        let input_path = Path::new(trimmed);
        if !input_path.is_absolute() {
            return Err(self.rejected(kind, "path_not_absolute", trimmed, None));
        }
        if input_path
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        {
            return Err(self.rejected(kind, "path_contains_parent_dir", trimmed, None));
        }
        let suggested = input_path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.eq_ignore_ascii_case(kind.executable_name()))
            .unwrap_or(false);
        if !suggested {
            return Err(self.rejected(
                kind,
                "unexpected_executable_name",
                trimmed,
                Some(json!({ "expected_file_name": kind.executable_name() })),
            ));
        }

        let expected_paths = self.expected_exe_paths(kind);
        match std::fs::canonicalize(input_path) {
            Ok(canonical) => {
                let Some(expected) = expected_paths
                    .iter()
                    .find(|expected| paths_equal_ci(&canonical, expected))
                else {
                    return Err(self.rejected(
                        kind,
                        "outside_approved_standard_install_paths",
                        &display_path(&canonical),
                        Some(json!({ "approved_paths": expected_paths.iter().map(|p| display_path(p)).collect::<Vec<_>>() })),
                    ));
                };
                self.validate_canonical_standard(kind, expected, BrowserSource::ExplicitApproved)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let normalized_input = normalize_windows_path_string(trimmed);
                let is_standard_missing = expected_paths
                    .iter()
                    .any(|expected| normalized_input.eq_ignore_ascii_case(&normalize_windows_path_string(&display_path(expected))));
                if is_standard_missing {
                    Err(AppError::browser_not_found(format!(
                        "所选 {} 不存在（不会自动回退到其他浏览器）",
                        kind.executable_name()
                    ))
                    .with_details(json!({
                        "browser_kind": kind,
                        "path": trimmed,
                        "explicit": true,
                    })))
                } else {
                    Err(self.rejected(
                        kind,
                        "not_standard_canonical_install_path",
                        trimmed,
                        Some(json!({ "io_error": error.to_string() })),
                    ))
                }
            }
            Err(error) => Err(self.rejected(
                kind,
                "cannot_resolve_path",
                trimmed,
                Some(json!({ "io_error": error.to_string() })),
            )),
        }
    }

    pub fn revalidate(
        &self,
        kind: BrowserKind,
        executable: &str,
        source: BrowserSource,
    ) -> Result<ResolvedBrowser, AppError> {
        let expected_paths = self.expected_exe_paths(kind);
        let canonical = match std::fs::canonicalize(executable) {
            Ok(canonical) => canonical,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(AppError::browser_not_found(format!(
                    "快照记录的 {} 已不存在（不会自动回退到其他浏览器）",
                    kind.executable_name()
                ))
                .with_details(json!({
                    "browser_kind": kind,
                    "path": executable,
                    "explicit": true,
                })));
            }
            Err(error) => {
                return Err(self.rejected(
                    kind,
                    "cannot_resolve_path",
                    executable,
                    Some(json!({ "io_error": error.to_string() })),
                ));
            }
        };
        let Some(expected) = expected_paths
            .iter()
            .find(|expected| paths_equal_ci(&canonical, expected))
        else {
            return Err(self.rejected(
                kind,
                "outside_approved_standard_install_paths",
                &display_path(&canonical),
                None,
            ));
        };
        self.validate_canonical_standard(kind, expected, source)
    }

    fn validate_canonical_standard(
        &self,
        kind: BrowserKind,
        expected_exe: &Path,
        source: BrowserSource,
    ) -> Result<ResolvedBrowser, AppError> {
        let expected_display = display_path(expected_exe);
        let name_ok = expected_exe
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.eq_ignore_ascii_case(kind.executable_name()))
            .unwrap_or(false);
        if !name_ok {
            return Err(self.rejected(
                kind,
                "unexpected_executable_name",
                &expected_display,
                Some(json!({ "expected_file_name": kind.executable_name() })),
            ));
        }

        let canonical = match std::fs::canonicalize(expected_exe) {
            Ok(canonical) => canonical,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(AppError::browser_not_found(format!(
                    "所选 {} 不存在（不会自动回退到其他浏览器）",
                    kind.executable_name()
                ))
                .with_details(json!({
                    "browser_kind": kind,
                    "path": expected_display,
                    "explicit": source == BrowserSource::ExplicitApproved,
                })));
            }
            Err(error) => {
                return Err(self.rejected(
                    kind,
                    "cannot_resolve_path",
                    &expected_display,
                    Some(json!({ "io_error": error.to_string() })),
                ));
            }
        };
        let canonical_display = display_path(&canonical);

        // 规范化后必须仍是标准安装路径本身：任何 junction/symlink 重定向（包括指向其它目录）都失败关闭。
        if !paths_equal_ci(&canonical, expected_exe) {
            return Err(self.rejected(
                kind,
                "not_canonical_standard_install_path",
                &canonical_display,
                Some(json!({ "expected_path": expected_display })),
            ));
        }

        let metadata = std::fs::metadata(&canonical).map_err(|error| {
            self.rejected(
                kind,
                "cannot_stat_executable",
                &canonical_display,
                Some(json!({ "io_error": error.to_string() })),
            )
        })?;
        if !metadata.is_file() {
            return Err(self.rejected(kind, "not_a_regular_file", &canonical_display, None));
        }
        if crate::profile::is_reparse_point_path(&canonical).unwrap_or(true) {
            return Err(self.rejected(kind, "reparse_point_not_allowed", &canonical_display, None));
        }

        let identity = self.verifier.inspect(kind, &canonical).map_err(|reason| {
            self.rejected(
                kind,
                "vendor_inspection_failed",
                &canonical_display,
                Some(json!({ "detail": reason })),
            )
        })?;

        let company_ok = identity
            .company
            .to_lowercase()
            .contains(kind.vendor_company_token());
        let product_ok = identity
            .product_name
            .to_lowercase()
            .contains(kind.product_token());
        let original_ok = identity
            .original_filename
            .eq_ignore_ascii_case(kind.executable_name());
        if !company_ok || !product_ok || !original_ok {
            return Err(self.rejected(
                kind,
                "vendor_identity_mismatch",
                &canonical_display,
                Some(json!({
                    "expected_company_token": kind.vendor_company_token(),
                    "expected_product_token": kind.product_token(),
                    "expected_original_filename": kind.executable_name(),
                    "actual_company": identity.company,
                    "actual_product_name": identity.product_name,
                    "actual_original_filename": identity.original_filename,
                })),
            ));
        }
        let signer_ok = identity
            .signer_organization
            .trim()
            .eq_ignore_ascii_case(kind.required_signer_org());
        if !signer_ok {
            return Err(self.rejected(
                kind,
                "signer_organization_mismatch",
                &canonical_display,
                Some(json!({
                    "expected_signer_organization": kind.required_signer_org(),
                    "actual_signer_organization": identity.signer_organization,
                })),
            ));
        }

        Ok(ResolvedBrowser {
            browser_kind: kind,
            executable: canonical_display,
            source,
            version: identity.version,
            company: identity.company,
            product_name: identity.product_name,
        })
    }

    fn rejected(
        &self,
        kind: BrowserKind,
        reason: &str,
        path: &str,
        extra: Option<serde_json::Value>,
    ) -> AppError {
        let mut details = json!({
            "browser_kind": kind,
            "reason": reason,
            "path": path,
        });
        if let Some(extra) = extra {
            details["context"] = extra;
        }
        AppError::browser_rejected(format!("浏览器可执行文件未通过批准校验（{reason}）"))
            .with_details(details)
    }
}

fn paths_equal_ci(a: &Path, b: &Path) -> bool {
    display_path(a).eq_ignore_ascii_case(&display_path(b))
}

fn normalize_windows_path_string(raw: &str) -> String {
    let mut value = raw.replace('/', "\\");
    while value.ends_with('\\') && value.len() > 3 {
        value.pop();
    }
    value
}

pub struct SystemBrowserPolicy {
    locator: BrowserLocator,
}

impl SystemBrowserPolicy {
    pub fn new() -> Self {
        Self {
            locator: BrowserLocator::new(system_approved_roots(), Arc::new(system_verifier())),
        }
    }
}

impl Default for SystemBrowserPolicy {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserPolicy for SystemBrowserPolicy {
    fn detect(&self, kind: BrowserKind) -> Result<ResolvedBrowser, AppError> {
        self.locator.detect(kind)
    }

    fn validate_explicit(&self, kind: BrowserKind, path: &str) -> Result<ResolvedBrowser, AppError> {
        self.locator.validate_explicit(kind, path)
    }

    fn revalidate(
        &self,
        kind: BrowserKind,
        executable: &str,
        source: BrowserSource,
    ) -> Result<ResolvedBrowser, AppError> {
        self.locator.revalidate(kind, executable, source)
    }

    fn searched_roots(&self, kind: BrowserKind) -> Vec<String> {
        self.locator.searched_roots(kind)
    }
}

/// 仅允许系统级 Program Files 标准安装目录；不读取注册表自定义安装、不读取 LOCALAPPDATA/用户目录、不扫描 PATH。
pub fn system_approved_roots() -> Vec<ApprovedInstallRoot> {
    let program_files = std::env::var_os("ProgramFiles").map(PathBuf::from);
    let program_files_x86 = std::env::var_os("ProgramFiles(x86)").map(PathBuf::from);

    let mut roots: Vec<ApprovedInstallRoot> = Vec::new();
    if let Some(base) = &program_files_x86 {
        roots.push(ApprovedInstallRoot {
            kind: BrowserKind::Edge,
            base: base.clone(),
            relative_root: PathBuf::from("Microsoft").join("Edge").join("Application"),
        });
    }
    if let Some(base) = &program_files {
        roots.push(ApprovedInstallRoot {
            kind: BrowserKind::Edge,
            base: base.clone(),
            relative_root: PathBuf::from("Microsoft").join("Edge").join("Application"),
        });
        roots.push(ApprovedInstallRoot {
            kind: BrowserKind::Chrome,
            base: base.clone(),
            relative_root: PathBuf::from("Google").join("Chrome").join("Application"),
        });
    }
    if let Some(base) = &program_files_x86 {
        roots.push(ApprovedInstallRoot {
            kind: BrowserKind::Chrome,
            base: base.clone(),
            relative_root: PathBuf::from("Google").join("Chrome").join("Application"),
        });
    }

    let mut seen = HashSet::new();
    roots.retain(|root| seen.insert(root.display_root().to_lowercase()));
    roots
}

#[cfg(windows)]
fn system_verifier() -> WindowsVendorVerifier {
    WindowsVendorVerifier
}

#[cfg(not(windows))]
fn system_verifier() -> UnsupportedVerifier {
    UnsupportedVerifier
}

#[cfg(windows)]
struct WindowsVendorVerifier;

#[cfg(windows)]
impl VendorVerifier for WindowsVendorVerifier {
    fn inspect(&self, _kind: BrowserKind, canonical_exe: &Path) -> Result<FileIdentity, String> {
        let signer_organization = verify_authenticode_signer_organization(canonical_exe)?;
        let mut identity = read_file_version_identity(canonical_exe)?;
        identity.signer_organization = signer_organization;
        Ok(identity)
    }
}

/// 离线 Authenticode 校验（Windows 标准 WinVerifyTrust + 签名者证书 Subject Organization）：
/// - 使用系统默认信任与吊销策略（`WTD_REVOKE_WHOLECHAIN`），仅允许从本地缓存检索吊销信息
///   （`WTD_CACHE_ONLY_URL_RETRIEVAL`），不发起联网请求，也不关闭吊销检查；
/// - 吊销、未知/离线不可用的吊销状态、无签名、不受信任等任何非成功结果一律失败关闭；
/// - 仅当签名有效且受信任时返回签名者 Organization。
#[cfg(windows)]
fn verify_authenticode_signer_organization(path: &Path) -> Result<String, String> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Security::WinTrust::{
        WinVerifyTrust, WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_FILE_INFO,
        WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_REVOKE_WHOLECHAIN, WTD_STATEACTION_CLOSE,
        WTD_STATEACTION_VERIFY, WTD_UI_NONE,
    };

    let path_wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let mut file_info: WINTRUST_FILE_INFO = std::mem::zeroed();
        file_info.cbStruct = std::mem::size_of::<WINTRUST_FILE_INFO>() as u32;
        file_info.pcwszFilePath = path_wide.as_ptr();
        file_info.hFile = std::ptr::null_mut();
        file_info.pgKnownSubject = std::ptr::null_mut();

        let mut data: WINTRUST_DATA = std::mem::zeroed();
        data.cbStruct = std::mem::size_of::<WINTRUST_DATA>() as u32;
        data.pPolicyCallbackData = std::ptr::null_mut();
        data.pSIPClientData = std::ptr::null_mut();
        data.dwUIChoice = WTD_UI_NONE;
        data.fdwRevocationChecks = WTD_REVOKE_WHOLECHAIN;
        data.dwUnionChoice = WTD_CHOICE_FILE;
        data.Anonymous.pFile = &mut file_info;
        data.dwStateAction = WTD_STATEACTION_VERIFY;
        data.hWVTStateData = std::ptr::null_mut();
        data.pwszURLReference = std::ptr::null_mut();
        data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;
        data.dwUIContext = 0;
        data.pSignatureSettings = std::ptr::null_mut();

        let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
        let null_hwnd: HWND = std::ptr::null_mut();
        let status = WinVerifyTrust(
            null_hwnd,
            &mut action as *mut _,
            &mut data as *mut WINTRUST_DATA as *mut c_void,
        );

        let extracted: Result<String, String> = if status == 0 {
            extract_signer_organization(data.hWVTStateData)
        } else {
            Err(describe_winverifytrust_failure(status))
        };

        // 无论成功失败都释放 WinVerifyTrust 状态数据。
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        let _ = WinVerifyTrust(
            null_hwnd,
            &mut action as *mut _,
            &mut data as *mut WINTRUST_DATA as *mut c_void,
        );

        extracted
    }
}

/// 将 WinVerifyTrust 失败码分类为可读原因；吊销与离线吊销状态未知均失败关闭。
pub(crate) fn describe_winverifytrust_failure(status: i32) -> String {
    let code = status as u32;
    match code {
        0x800B_010C => format!("证书已被吊销，拒绝信任（WinVerifyTrust 0x{code:08X}）"),
        0x8009_2013 | 0x8009_2012 | 0x800B_010E => format!(
            "离线缓存中无可用吊销状态，需要联网验证后才能信任（WinVerifyTrust 0x{code:08X}）"
        ),
        0x800B_0100 => format!("未找到内嵌 Authenticode 签名（WinVerifyTrust 0x{code:08X}）"),
        0x800B_0004 | 0x800B_0109 => {
            format!("签名者或证书链不受系统信任（WinVerifyTrust 0x{code:08X}）")
        }
        _ => format!("WinVerifyTrust 校验失败 0x{code:08X}"),
    }
}

#[cfg(windows)]
unsafe fn extract_signer_organization(
    state_data: windows_sys::Win32::Foundation::HANDLE,
) -> Result<String, String> {
    use std::ffi::c_void;
    use windows_sys::Win32::Security::Cryptography::{
        CERT_CONTEXT, CERT_NAME_ATTR_TYPE, CertGetNameStringW,
    };
    use windows_sys::Win32::Security::WinTrust::{
        CRYPT_PROVIDER_CERT, WTHelperGetProvCertFromChain, WTHelperGetProvSignerFromChain,
        WTHelperProvDataFromStateData,
    };

    if state_data.is_null() {
        return Err("WinVerifyTrust 未返回状态数据".to_string());
    }
    unsafe {
        let provider_data = WTHelperProvDataFromStateData(state_data);
        if provider_data.is_null() {
            return Err("WTHelperProvDataFromStateData 返回空".to_string());
        }
        let signer = WTHelperGetProvSignerFromChain(provider_data, 0, 0, 0);
        if signer.is_null() {
            return Err("未找到 Authenticode 签名者".to_string());
        }
        if (*signer).dwError != 0 {
            return Err(format!("签名者校验错误 0x{:08X}", (*signer).dwError));
        }
        let provider_cert: *mut CRYPT_PROVIDER_CERT = WTHelperGetProvCertFromChain(signer, 0);
        if provider_cert.is_null() || (*provider_cert).pCert.is_null() {
            return Err("未找到签名者证书".to_string());
        }
        if (*provider_cert).dwError != 0 {
            return Err(format!("签名者证书链错误 0x{:08X}", (*provider_cert).dwError));
        }
        if (*provider_cert).fTestCert != 0 {
            return Err("拒绝测试证书签名".to_string());
        }
        let cert: *const CERT_CONTEXT = (*provider_cert).pCert;
        // CERT_NAME_ATTR_TYPE 的 pvTypePara 是 ANSI OID 字符串指针（即使调用 W 版本 API）。
        let oid_ansi = b"2.5.4.10\0";
        let mut buffer = [0u16; 256];
        let len = CertGetNameStringW(
            cert,
            CERT_NAME_ATTR_TYPE,
            0,
            oid_ansi.as_ptr() as *const c_void,
            buffer.as_mut_ptr(),
            buffer.len() as u32,
        );
        if len <= 1 {
            return Err("签名者证书缺少 Organization（OID 2.5.4.10）".to_string());
        }
        if len as usize > buffer.len() {
            return Err("签名者 Organization 名称超出缓冲区".to_string());
        }
        Ok(String::from_utf16_lossy(&buffer[..(len as usize - 1)]))
    }
}

#[cfg(windows)]
fn read_file_version_identity(canonical_exe: &Path) -> Result<FileIdentity, String> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    let file_wide: Vec<u16> = canonical_exe
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let mut handle: u32 = 0;
        let size = GetFileVersionInfoSizeW(file_wide.as_ptr(), &mut handle);
        if size == 0 {
            return Err(format!(
                "GetFileVersionInfoSizeW 失败: {}",
                std::io::Error::last_os_error()
            ));
        }
        let mut data = vec![0u8; size as usize];
        if GetFileVersionInfoW(file_wide.as_ptr(), 0, size, data.as_mut_ptr() as *mut c_void) == 0 {
            return Err(format!(
                "GetFileVersionInfoW 失败: {}",
                std::io::Error::last_os_error()
            ));
        }

        let translation_key = wide(r"\VarFileInfo\Translation");
        let mut translation_ptr: *mut c_void = std::ptr::null_mut();
        let mut translation_len: u32 = 0;
        if VerQueryValueW(
            data.as_ptr() as *const c_void,
            translation_key.as_ptr(),
            &mut translation_ptr,
            &mut translation_len,
        ) == 0
            || translation_ptr.is_null()
            || translation_len < 4
        {
            return Err("缺少版本翻译表（VarFileInfo\\Translation）".to_string());
        }
        let words = std::slice::from_raw_parts(translation_ptr as *const u16, 2);
        let language = words[0];
        let code_page = words[1];

        let query = |key: &str| -> Option<String> {
            let key_wide = wide(&format!(
                r"\StringFileInfo\{language:04x}{code_page:04x}\{key}"
            ));
            let mut ptr: *mut c_void = std::ptr::null_mut();
            let mut len: u32 = 0;
            if VerQueryValueW(
                data.as_ptr() as *const c_void,
                key_wide.as_ptr(),
                &mut ptr,
                &mut len,
            ) == 0
                || ptr.is_null()
                || len == 0
            {
                return None;
            }
            let units = std::slice::from_raw_parts(ptr as *const u16, len as usize);
            let end = units.iter().position(|&c| c == 0).unwrap_or(units.len());
            if end == 0 {
                None
            } else {
                Some(String::from_utf16_lossy(&units[..end]))
            }
        };

        Ok(FileIdentity {
            company: query("CompanyName").ok_or("版本资源缺少 CompanyName")?,
            product_name: query("ProductName").ok_or("版本资源缺少 ProductName")?,
            original_filename: query("OriginalFilename").ok_or("版本资源缺少 OriginalFilename")?,
            version: query("FileVersion")
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
            signer_organization: String::new(),
        })
    }
}

#[cfg(not(windows))]
struct UnsupportedVerifier;

#[cfg(not(windows))]
impl VendorVerifier for UnsupportedVerifier {
    fn inspect(&self, _kind: BrowserKind, _canonical_exe: &Path) -> Result<FileIdentity, String> {
        Err("当前平台不支持 Windows Authenticode 离线校验".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;
    use tempfile::TempDir;

    struct TestVerifier;

    impl VendorVerifier for TestVerifier {
        fn inspect(&self, _kind: BrowserKind, canonical_exe: &Path) -> Result<FileIdentity, String> {
            let raw = fs::read_to_string(canonical_exe).map_err(|e| e.to_string())?;
            let parts: Vec<&str> = raw.trim().split('|').collect();
            if parts.first() != Some(&"TESTBROWSER") || parts.len() != 5 {
                return Err("不是测试用浏览器夹具".to_string());
            }
            Ok(FileIdentity {
                company: parts[1].to_string(),
                product_name: parts[2].to_string(),
                original_filename: parts[3].to_string(),
                version: Some("1.2.3.4".to_string()),
                signer_organization: parts[4].to_string(),
            })
        }
    }

    fn write_fixture(path: &Path, company: &str, product: &str, original: &str, signer: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(
            path,
            format!("TESTBROWSER|{company}|{product}|{original}|{signer}"),
        )
        .unwrap();
    }

    fn root_for(base: &Path, kind: BrowserKind) -> ApprovedInstallRoot {
        let relative_root = match kind {
            BrowserKind::Chrome => PathBuf::from("Google").join("Chrome").join("Application"),
            BrowserKind::Edge => PathBuf::from("Microsoft").join("Edge").join("Application"),
            BrowserKind::Firefox => PathBuf::from("Mozilla").join("Firefox"),
        };
        ApprovedInstallRoot {
            kind,
            base: base.to_path_buf(),
            relative_root,
        }
    }

    fn locator_for(base: &Path, kind: BrowserKind) -> BrowserLocator {
        BrowserLocator::new(vec![root_for(base, kind)], Arc::new(TestVerifier))
    }

    fn chrome_exe(base: &Path) -> PathBuf {
        base.join("Google")
            .join("Chrome")
            .join("Application")
            .join("chrome.exe")
    }

    #[test]
    fn detect_and_explicit_accept_verified_standard_fixture() {
        let temp = TempDir::new().unwrap();
        let exe = chrome_exe(temp.path());
        write_fixture(&exe, "Google LLC", "Google Chrome", "chrome.exe", "Google LLC");
        let locator = locator_for(temp.path(), BrowserKind::Chrome);

        let detected = locator.detect(BrowserKind::Chrome).unwrap();
        assert_eq!(detected.source, BrowserSource::AutoDetected);
        assert!(detected.executable.ends_with("chrome.exe"));
        assert_eq!(detected.company, "Google LLC");

        let explicit = locator
            .validate_explicit(BrowserKind::Chrome, &exe.to_string_lossy())
            .unwrap();
        assert_eq!(explicit.source, BrowserSource::ExplicitApproved);
        assert_eq!(explicit.version.as_deref(), Some("1.2.3.4"));

        let revalidated = locator
            .revalidate(
                BrowserKind::Chrome,
                &detected.executable,
                BrowserSource::AutoDetected,
            )
            .unwrap();
        assert_eq!(revalidated, detected);
    }

    #[test]
    fn detect_missing_browser_reports_searched_roots() {
        let temp = TempDir::new().unwrap();
        let locator = locator_for(temp.path(), BrowserKind::Chrome);
        let err = locator.detect(BrowserKind::Chrome).unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserNotFound);
        let roots = crate::model::string_array(&err.details, "searched_roots");
        assert_eq!(roots.len(), 1);
        assert!(roots[0].ends_with("Application"));
    }

    #[test]
    fn rejects_untrusted_identity_and_non_standard_paths() {
        let temp = TempDir::new().unwrap();
        let exe = chrome_exe(temp.path());
        let locator = locator_for(temp.path(), BrowserKind::Chrome);

        // 厂商/产品信息不符
        write_fixture(&exe, "Not Google LLC", "Some Browser", "chrome.exe", "Google LLC");
        let err = locator.detect(BrowserKind::Chrome).unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserRejected);
        assert_eq!(err.details["rejected_candidates"][0]["reason"], "vendor_identity_mismatch");

        // 签名者 Organization 不符
        write_fixture(&exe, "Google LLC", "Google Chrome", "chrome.exe", "Evil Corp");
        let err = locator.detect(BrowserKind::Chrome).unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserRejected);
        assert_eq!(err.details["rejected_candidates"][0]["reason"], "signer_organization_mismatch");

        // 校验器失败关闭
        fs::write(&exe, "not a browser").unwrap();
        let err = locator.detect(BrowserKind::Chrome).unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserRejected);
        assert_eq!(err.details["rejected_candidates"][0]["reason"], "vendor_inspection_failed");

        // 恢复合法夹具用于后续路径测试
        write_fixture(&exe, "Google LLC", "Google Chrome", "chrome.exe", "Google LLC");

        // 批准目录外的副本：显式拒绝
        let outside = temp.path().join("outside");
        write_fixture(
            &outside.join("chrome.exe"),
            "Google LLC",
            "Google Chrome",
            "chrome.exe",
            "Google LLC",
        );
        let err = locator
            .validate_explicit(BrowserKind::Chrome, &outside.join("chrome.exe").to_string_lossy())
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserRejected);
        assert_eq!(err.details["reason"], "outside_approved_standard_install_paths");

        // 非标准文件名
        let edge_exe = exe.with_file_name("msedge.exe");
        write_fixture(&edge_exe, "Google LLC", "Google Chrome", "chrome.exe", "Google LLC");
        let err = locator
            .validate_explicit(BrowserKind::Chrome, &edge_exe.to_string_lossy())
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserRejected);
        assert_eq!(err.details["reason"], "unexpected_executable_name");

        // 标准路径缺失：BrowserNotFound（显式）
        let missing = temp.path().join("missing_base").join("Google").join("Chrome").join("Application").join("chrome.exe");
        let err = locator
            .validate_explicit(BrowserKind::Chrome, &missing.to_string_lossy())
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserRejected);
        assert_eq!(err.details["reason"], "not_standard_canonical_install_path");

        fs::remove_file(&exe).unwrap();
        let err = locator
            .validate_explicit(BrowserKind::Chrome, &exe.to_string_lossy())
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserNotFound);
        assert_eq!(err.details["explicit"], true);
    }

    #[test]
    fn rejects_directory_with_executable_name() {
        let temp = TempDir::new().unwrap();
        let exe = chrome_exe(temp.path());
        fs::create_dir_all(&exe).unwrap();
        let locator = locator_for(temp.path(), BrowserKind::Chrome);
        let err = locator.detect(BrowserKind::Chrome).unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserRejected);
        assert_eq!(err.details["rejected_candidates"][0]["reason"], "not_a_regular_file");
    }

    #[cfg(windows)]
    fn make_junction(link: &Path, target: &Path) {
        use std::os::windows::process::CommandExt;
        let output = Command::new("cmd")
            .raw_arg(format!(
                "/C mklink /J \"{}\" \"{}\"",
                link.display(),
                target.display()
            ))
            .output()
            .expect("spawn cmd mklink");
        assert!(
            output.status.success(),
            "mklink /J failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[cfg(windows)]
    #[test]
    fn rejects_junction_redirect_away_from_canonical_standard_path() {
        let temp = TempDir::new().unwrap();
        let base = temp.path().join("pf");
        fs::create_dir_all(&base).unwrap();
        // 标准位置 base\Google 被替换为指向外部目录的 junction，外部目录里放着合法夹具。
        let outside = temp.path().join("outside");
        let outside_app = outside.join("Chrome").join("Application");
        write_fixture(
            &outside_app.join("chrome.exe"),
            "Google LLC",
            "Google Chrome",
            "chrome.exe",
            "Google LLC",
        );
        make_junction(&base.join("Google"), &outside);

        let locator = locator_for(&base, BrowserKind::Chrome);
        let err = locator.detect(BrowserKind::Chrome).unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserRejected);
        assert_eq!(err.details["rejected_candidates"][0]["reason"], "not_canonical_standard_install_path");

        let via_junction = base
            .join("Google")
            .join("Chrome")
            .join("Application")
            .join("chrome.exe");
        let err = locator
            .validate_explicit(BrowserKind::Chrome, &via_junction.to_string_lossy())
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserRejected);
    }

    #[cfg(windows)]
    #[test]
    fn real_windows_verifier_rejects_unsigned_file() {
        let verifier = WindowsVendorVerifier;
        let temp = TempDir::new().unwrap();
        let unsigned = temp.path().join("chrome.exe");
        fs::write(&unsigned, b"MZ-not-signed").unwrap();
        let err = verifier.inspect(BrowserKind::Chrome, &unsigned).unwrap_err();
        assert!(!err.is_empty(), "unsigned file must be rejected fail-closed");

        // 仅目录签名（无内嵌 Authenticode）的系统文件同样失败关闭。
        let cmd = Path::new(r"C:\Windows\System32\cmd.exe");
        if cmd.exists() {
            let result = verifier.inspect(BrowserKind::Edge, cmd);
            assert!(
                result.is_err(),
                "catalog-only signed file lacks embedded Authenticode and must fail closed"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn revocation_failure_codes_are_classified_and_fail_closed() {
        let offline = describe_winverifytrust_failure(0x8009_2013u32 as i32);
        assert!(offline.contains("需要联网验证"), "{offline}");
        let no_check = describe_winverifytrust_failure(0x8009_2012u32 as i32);
        assert!(no_check.contains("需要联网验证"), "{no_check}");
        let revoked = describe_winverifytrust_failure(0x800B_010Cu32 as i32);
        assert!(revoked.contains("吊销"), "{revoked}");
        let other = describe_winverifytrust_failure(0x8000_4005u32 as i32);
        assert!(other.contains("0x80004005"), "{other}");
    }

    #[cfg(windows)]
    #[test]
    fn real_windows_verifier_reports_installed_chrome_result_honestly() {
        let Some(program_files) = std::env::var_os("ProgramFiles").map(PathBuf::from) else {
            return;
        };
        let Some(base) = std::fs::canonicalize(program_files).ok() else {
            return;
        };
        let exe = base
            .join("Google")
            .join("Chrome")
            .join("Application")
            .join("chrome.exe");
        if !exe.exists() {
            eprintln!("SKIP: no standard Chrome at {}", exe.display());
            return;
        }
        match WindowsVendorVerifier.inspect(BrowserKind::Chrome, &exe) {
            Ok(identity) => {
                // 只有系统信任与吊销验证通过后才会走到这里
                assert_eq!(identity.signer_organization.trim(), "Google LLC");
                assert_eq!(identity.original_filename.to_lowercase(), "chrome.exe");
                assert!(identity.product_name.to_lowercase().contains("google chrome"));
                eprintln!("installed Chrome passed offline cache-only trust + revocation verification");
            }
            Err(reason) => {
                // 离线吊销缓存缺失等情况必须失败关闭，不能为了测试通过而绕过
                assert!(!reason.is_empty());
                eprintln!(
                    "installed Chrome rejected by offline cache-only trust/revocation verification (fail closed): {reason}"
                );
            }
        }
    }
}