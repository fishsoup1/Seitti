//! Handle-verified Windows filesystem primitives.
//!
//! Source reads open every directory and file with `FILE_FLAG_OPEN_REPARSE_POINT`,
//! deny write/delete sharing (`FILE_SHARE_READ`), compare the opened handle's
//! volume/file id and path against the parent enumeration, and re-check file
//! metadata before and after reading. Any unsupported handle query fails closed.
//! This is intentional: normalized path strings or `lstat` alone are not treated
//! as a concurrency proof.

use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Component, Path, Prefix};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS, ERROR_FILE_NOT_FOUND,
    ERROR_NO_MORE_FILES, ERROR_PATH_NOT_FOUND, ERROR_SHARING_VIOLATION, GENERIC_READ, GENERIC_WRITE,
    HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FileAttributeTagInfo, FileBasicInfo, FileIdExtdDirectoryInfo,
    FileIdExtdDirectoryRestartInfo, FileIdInfo, FileStandardInfo, GetFileInformationByHandle,
    GetFileInformationByHandleEx, GetFinalPathNameByHandleW, MoveFileExW, ReadFile,
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_ATTRIBUTE_TAG_INFO, FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_EXTD_DIR_INFO, FILE_ID_INFO, FILE_SHARE_MODE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_STANDARD_INFO, MOVEFILE_WRITE_THROUGH, OPEN_EXISTING,
    VOLUME_NAME_DOS,
};

use crate::error::CoreError;

const FILE_READ_ATTRIBUTES: u32 = 0x80;
const SYNCHRONIZE: u32 = 0x0010_0000;
const DIRECTORY_ACCESS: u32 = 0x0001 | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
const ENUM_BUFFER_BYTES: usize = 64 * 1024;
const IO_CHUNK: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FsError {
    ReparsePoint,
    NotDirectory,
    NotRegularFile,
    HardLink,
    IdentityMismatch,
    SourceChanged,
    PathEscape,
    Busy,
    InvalidPath(String),
    Io { operation: &'static str, code: u32 },
}

impl FsError {
    pub fn io(operation: &'static str, code: u32) -> Self {
        FsError::Io { operation, code }
    }

    pub fn code(&self) -> &'static str {
        match self {
            FsError::ReparsePoint => "reparse_point",
            FsError::NotDirectory => "not_directory",
            FsError::NotRegularFile => "non_regular_file",
            FsError::HardLink => "hard_link",
            FsError::IdentityMismatch => "source_identity_mismatch",
            FsError::SourceChanged => "source_changed_during_scan",
            FsError::PathEscape => "path_escape",
            FsError::Busy => "source_busy",
            FsError::InvalidPath(_) => "invalid_path_component",
            FsError::Io { .. } => "io_error",
        }
    }

    pub fn message(&self) -> String {
        match self {
            FsError::ReparsePoint => "symbolic link, junction, or reparse point rejected".to_string(),
            FsError::NotDirectory => "path is not a directory".to_string(),
            FsError::NotRegularFile => "path is not a regular file".to_string(),
            FsError::HardLink => "file has hard links".to_string(),
            FsError::IdentityMismatch => "opened handle identity differs from enumerated directory entry".to_string(),
            FsError::SourceChanged => "source metadata changed while it was being read".to_string(),
            FsError::PathEscape => "opened handle resolved outside the verified parent".to_string(),
            FsError::Busy => "source is held open with an incompatible sharing mode".to_string(),
            FsError::InvalidPath(message) => message.clone(),
            FsError::Io { operation, code } => format!("{operation} failed (win32={code})"),
        }
    }
}

impl From<FsError> for CoreError {
    fn from(value: FsError) -> Self {
        CoreError::Storage(value.message())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileIdentity {
    pub volume: u64,
    pub file_id: [u8; 16],
}

#[derive(Debug, Clone)]
pub struct FileStat {
    pub identity: FileIdentity,
    pub size: u64,
    pub nlinks: u32,
    pub attributes: u32,
    pub is_dir: bool,
    pub last_write: i64,
    pub change_time: i64,
}

#[derive(Debug, Clone)]
pub struct DirEntryInfo {
    pub name: String,
    pub file_id: [u8; 16],
    pub size: u64,
    pub attributes: u32,
    pub is_dir: bool,
    pub is_reparse: bool,
    pub last_write: i64,
    pub change_time: i64,
}

pub struct OwnedHandle(pub HANDLE);

// Windows HANDLE values are process-wide kernel object references and may be
// used from another thread when access is externally synchronized.
unsafe impl Send for OwnedHandle {}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if self.0 != INVALID_HANDLE_VALUE && !self.0.is_null() {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

pub struct DirHandle {
    pub(crate) handle: OwnedHandle,
    pub final_path: Vec<u16>,
    pub identity: FileIdentity,
}

pub struct FileHandle {
    pub handle: OwnedHandle,
    pub stat: FileStat,
}

fn last_error() -> u32 {
    unsafe { GetLastError() }
}

pub fn validate_host_absolute_dir_path(path: &Path) -> Result<(), CoreError> {
    let text = path.as_os_str().to_string_lossy();
    if text.contains('\0') {
        return Err(CoreError::Configuration("path contains NUL".to_string()));
    }
    let mut components = path.components();
    match components.next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(_) => {}
            _ => {
                return Err(CoreError::Configuration(
                    "only normal drive-letter absolute paths are accepted; device/UNC/verbatim prefixes are rejected".to_string(),
                ))
            }
        },
        _ => return Err(CoreError::Configuration("path must be absolute with a drive letter".to_string())),
    }
    match components.next() {
        Some(Component::RootDir) => {}
        _ => return Err(CoreError::Configuration("path must be absolute with a drive root".to_string())),
    }
    let mut has_normal = false;
    for component in components {
        match component {
            Component::Normal(_) => has_normal = true,
            _ => {
                return Err(CoreError::Configuration(
                    "absolute paths containing '.'/'..'/verbatim or extra prefix components are rejected".to_string(),
                ))
            }
        }
    }
    if !has_normal {
        return Err(CoreError::Configuration("drive root is not an acceptable selected folder".to_string()));
    }
    Ok(())
}

fn prefixed_wide(path: &Path) -> Vec<u16> {
    let mut wide: Vec<u16> = "\\\\?\\".encode_utf16().collect();
    wide.extend(path.as_os_str().encode_wide());
    wide
}

fn join_wide(parent: &[u16], name: &str) -> Vec<u16> {
    let mut result = parent.to_vec();
    if !result.ends_with(&[b'\\' as u16]) {
        result.push(b'\\' as u16);
    }
    result.extend(name.encode_utf16());
    result
}

fn open_raw(wide: &[u16], desired: u32, share: FILE_SHARE_MODE, flags: u32) -> Result<OwnedHandle, FsError> {
    let mut terminated = wide.to_vec();
    terminated.push(0);
    let handle = unsafe {
        CreateFileW(
            terminated.as_ptr(),
            desired,
            share,
            std::ptr::null(),
            OPEN_EXISTING,
            flags,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        let code = last_error();
        if code == ERROR_SHARING_VIOLATION {
            return Err(FsError::Busy);
        }
        return Err(FsError::io("CreateFileW", code));
    }
    Ok(OwnedHandle(handle))
}

fn get_attribute_tag(handle: HANDLE) -> Result<FILE_ATTRIBUTE_TAG_INFO, FsError> {
    let mut info: FILE_ATTRIBUTE_TAG_INFO = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileAttributeTagInfo,
            (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(FsError::io("GetFileInformationByHandleEx(attribute)", last_error()));
    }
    Ok(info)
}

fn get_file_id(handle: HANDLE) -> Result<FileIdentity, FsError> {
    let mut info: FILE_ID_INFO = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            (&mut info as *mut FILE_ID_INFO).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(FsError::io("GetFileInformationByHandleEx(FileIdInfo)", last_error()));
    }
    Ok(FileIdentity {
        volume: info.VolumeSerialNumber,
        file_id: info.FileId.Identifier,
    })
}

fn get_basic_info(handle: HANDLE) -> Result<FILE_BASIC_INFO, FsError> {
    let mut info: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&mut info as *mut FILE_BASIC_INFO).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(FsError::io("GetFileInformationByHandleEx(basic)", last_error()));
    }
    Ok(info)
}

fn get_standard_info(handle: HANDLE) -> Result<FILE_STANDARD_INFO, FsError> {
    let mut info: FILE_STANDARD_INFO = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileStandardInfo,
            (&mut info as *mut FILE_STANDARD_INFO).cast(),
            std::mem::size_of::<FILE_STANDARD_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(FsError::io("GetFileInformationByHandleEx(standard)", last_error()));
    }
    Ok(info)
}

fn get_by_handle(handle: HANDLE) -> Result<BY_HANDLE_FILE_INFORMATION, FsError> {
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(handle, &mut info) };
    if ok == 0 {
        return Err(FsError::io("GetFileInformationByHandle", last_error()));
    }
    Ok(info)
}

fn query_stat(handle: HANDLE) -> Result<FileStat, FsError> {
    let tag = get_attribute_tag(handle)?;
    if tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || tag.ReparseTag != 0 {
        return Err(FsError::ReparsePoint);
    }
    let identity = get_file_id(handle)?;
    let basic = get_basic_info(handle)?;
    let standard = get_standard_info(handle)?;
    let _by_handle = get_by_handle(handle)?;
    if standard.EndOfFile < 0 {
        return Err(FsError::SourceChanged);
    }
    Ok(FileStat {
        identity,
        size: standard.EndOfFile as u64,
        nlinks: standard.NumberOfLinks,
        attributes: tag.FileAttributes,
        is_dir: standard.Directory != 0 || (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0),
        last_write: basic.LastWriteTime,
        change_time: basic.ChangeTime,
    })
}

fn get_final_path(handle: HANDLE) -> Result<Vec<u16>, FsError> {
    let mut capacity: u32 = 512;
    loop {
        let mut buffer = vec![0u16; capacity as usize];
        let length = unsafe {
            GetFinalPathNameByHandleW(
                handle,
                buffer.as_mut_ptr(),
                capacity,
                VOLUME_NAME_DOS,
            )
        };
        if length == 0 {
            return Err(FsError::io("GetFinalPathNameByHandleW", last_error()));
        }
        if length >= capacity {
            capacity = length.saturating_add(1);
            if capacity > 32768 * 2 {
                return Err(FsError::Io { operation: "GetFinalPathNameByHandleW", code: 206 });
            }
            continue;
        }
        buffer.truncate(length as usize);
        while buffer.last() == Some(&0) {
            buffer.pop();
        }
        return Ok(buffer);
    }
}

fn ascii_fold_unit(unit: u16) -> u16 {
    if (b'a' as u16..=b'z' as u16).contains(&unit) {
        unit - 32
    } else {
        unit
    }
}

fn wide_eq_ignore_ascii(a: &[u16], b: &[u16]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(left, right)| ascii_fold_unit(*left) == ascii_fold_unit(*right))
}

fn is_child_path(parent: &[u16], child: &[u16], name: &str) -> bool {
    let name_wide: Vec<u16> = name.encode_utf16().collect();
    let mut expected = parent.to_vec();
    if !expected.ends_with(&[b'\\' as u16]) {
        expected.push(b'\\' as u16);
    }
    let expected_len = expected.len();
    if child.len() != expected_len + name_wide.len() {
        return false;
    }
    if !wide_eq_ignore_ascii(&child[..expected_len], &expected) {
        return false;
    }
    wide_eq_ignore_ascii(&child[expected_len..], &name_wide)
}

impl DirHandle {
    fn from_handle(handle: OwnedHandle) -> Result<Self, FsError> {
        let stat = query_stat(handle.0)?;
        if !stat.is_dir {
            return Err(FsError::NotDirectory);
        }
        let final_path = get_final_path(handle.0)?;
        Ok(Self {
            handle,
            final_path,
            identity: stat.identity,
        })
    }

    /// Open a host-selected source directory. Share mode deliberately denies
    /// write/delete sharing so concurrent replacement fails closed.
    pub fn open_source(path: &Path) -> Result<Self, CoreError> {
        validate_host_absolute_dir_path(path)?;
        let wide = prefixed_wide(path);
        let handle = open_raw(
            &wide,
            GENERIC_READ,
            FILE_SHARE_READ,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
        )
        .map_err(|error| match error {
            FsError::ReparsePoint => CoreError::Configuration("selected folder is a reparse point".to_string()),
            FsError::NotDirectory => CoreError::Configuration("selected folder is not a directory".to_string()),
            FsError::Busy => CoreError::Configuration("selected folder is busy".to_string()),
            other => CoreError::Storage(other.message()),
        })?;
        let stat = query_stat(handle.0).map_err(|error| match error {
            FsError::ReparsePoint => {
                CoreError::Configuration("selected folder is a reparse point".to_string())
            }
            FsError::NotDirectory => {
                CoreError::Configuration("selected folder is not a directory".to_string())
            }
            other => CoreError::from(other),
        })?;
        if !stat.is_dir {
            return Err(CoreError::Configuration("selected folder is not a directory".to_string()));
        }
        Self::from_handle(handle).map_err(Into::into)
    }

    /// Open a host-owned store directory or app-owned subdirectory. It still
    /// rejects links/reparse points by handle.
    pub fn open_app(path: &Path) -> Result<Self, CoreError> {
        validate_host_absolute_dir_path(path)?;
        let wide = prefixed_wide(path);
        let handle = open_raw(
            &wide,
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
        )?;
        Self::from_handle(handle).map_err(Into::into)
    }

    pub fn open_child_dir_named(&self, name: &str, file_id: [u8; 16]) -> Result<Self, FsError> {
        let expected = DirEntryInfo {
            name: name.to_string(),
            file_id,
            size: 0,
            attributes: 0x10,
            is_dir: true,
            is_reparse: false,
            last_write: 0,
            change_time: 0,
        };
        self.open_child_dir(&expected)
    }

    pub fn open_child_dir(&self, expected: &DirEntryInfo) -> Result<Self, FsError> {
        if expected.is_reparse || expected.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FsError::ReparsePoint);
        }
        if !expected.is_dir {
            return Err(FsError::NotDirectory);
        }
        let wide = join_wide(&self.final_path, &expected.name);
        let handle = open_raw(
            &wide,
            DIRECTORY_ACCESS,
            FILE_SHARE_READ,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
        )?;
        let tag = get_attribute_tag(handle.0)?;
        if tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || tag.ReparseTag != 0 {
            return Err(FsError::ReparsePoint);
        }
        let stat = query_stat(handle.0)?;
        if !stat.is_dir {
            return Err(FsError::NotDirectory);
        }
        let expected_identity = FileIdentity {
            volume: self.identity.volume,
            file_id: expected.file_id,
        };
        if stat.identity != expected_identity {
            return Err(FsError::IdentityMismatch);
        }
        let final_path = get_final_path(handle.0)?;
        if !is_child_path(&self.final_path, &final_path, &expected.name) {
            return Err(FsError::PathEscape);
        }
        Ok(Self {
            handle,
            final_path,
            identity: stat.identity,
        })
    }

    pub fn open_child_file(&self, expected: &DirEntryInfo) -> Result<FileHandle, FsError> {
        if expected.is_reparse || expected.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(FsError::ReparsePoint);
        }
        if expected.is_dir {
            return Err(FsError::NotRegularFile);
        }
        let wide = join_wide(&self.final_path, &expected.name);
        let handle = open_raw(
            &wide,
            GENERIC_READ,
            FILE_SHARE_READ,
            FILE_FLAG_OPEN_REPARSE_POINT,
        )?;
        let tag = get_attribute_tag(handle.0)?;
        if tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || tag.ReparseTag != 0 {
            return Err(FsError::ReparsePoint);
        }
        let stat = query_stat(handle.0)?;
        if stat.is_dir {
            return Err(FsError::NotRegularFile);
        }
        if stat.attributes & 0x40 != 0 {
            return Err(FsError::NotRegularFile);
        }
        if stat.nlinks != 1 {
            return Err(FsError::HardLink);
        }
        let expected_identity = FileIdentity {
            volume: self.identity.volume,
            file_id: expected.file_id,
        };
        if stat.identity != expected_identity {
            return Err(FsError::IdentityMismatch);
        }
        if stat.size != expected.size
            || stat.last_write != expected.last_write
            || stat.change_time != expected.change_time
        {
            return Err(FsError::SourceChanged);
        }
        let final_path = get_final_path(handle.0)?;
        if !is_child_path(&self.final_path, &final_path, &expected.name) {
            return Err(FsError::PathEscape);
        }
        Ok(FileHandle { handle, stat })
    }

    pub fn stream(&self) -> DirStream<'_> {
        DirStream {
            dir: self,
            buffer: vec![0u64; ENUM_BUFFER_BYTES / 8],
            offset: 0,
            need_fetch: true,
            done: false,
            first: true,
        }
    }
}

impl FileHandle {
    /// Read the entire file (bounded by `cap`) and verify the same handle's
    /// identity/link count/size/change time are unchanged after the read.
    pub fn read_all_bounded(&self, cap: u64) -> Result<Vec<u8>, FsError> {
        if self.stat.size > cap {
            return Err(FsError::SourceChanged);
        }
        let mut data = Vec::with_capacity(self.stat.size as usize);
        let mut chunk = vec![0u8; IO_CHUNK];
        loop {
            let mut read: u32 = 0;
            let ok = unsafe {
                ReadFile(
                    self.handle.0,
                    chunk.as_mut_ptr().cast(),
                    chunk.len() as u32,
                    &mut read,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 {
                return Err(FsError::io("ReadFile", last_error()));
            }
            if read == 0 {
                break;
            }
            data.extend_from_slice(&chunk[..read as usize]);
            if data.len() as u64 > cap {
                return Err(FsError::SourceChanged);
            }
        }
        if data.len() as u64 != self.stat.size {
            return Err(FsError::SourceChanged);
        }
        let after = query_stat(self.handle.0)?;
        if after.identity != self.stat.identity
            || after.nlinks != 1
            || after.size != self.stat.size
            || after.last_write != self.stat.last_write
            || after.change_time != self.stat.change_time
            || after.is_dir
        {
            return Err(FsError::SourceChanged);
        }
        Ok(data)
    }
}

pub struct DirStream<'a> {
    dir: &'a DirHandle,
    buffer: Vec<u64>,
    offset: usize,
    need_fetch: bool,
    done: bool,
    first: bool,
}

impl<'a> DirStream<'a> {
    /// Pull exactly one directory entry from the open directory handle. The
    /// Windows API fills one bounded 64 KiB buffer at a time; entries are
    /// parsed lazily so budget/cancel checks run between entries and the
    /// handle is closed as soon as the consumer stops early.
    pub fn next_entry(&mut self) -> Result<Option<DirEntryInfo>, FsError> {
        let buffer_bytes = self.buffer.len() * std::mem::size_of::<u64>();
        loop {
            if self.done {
                return Ok(None);
            }
            if self.need_fetch {
                let class = if self.first {
                    FileIdExtdDirectoryRestartInfo
                } else {
                    FileIdExtdDirectoryInfo
                };
                self.first = false;
                let ok = unsafe {
                    GetFileInformationByHandleEx(
                        self.dir.handle.0,
                        class,
                        self.buffer.as_mut_ptr().cast(),
                        buffer_bytes as u32,
                    )
                };
                if ok == 0 {
                    let code = last_error();
                    if code == ERROR_NO_MORE_FILES {
                        self.done = true;
                        return Ok(None);
                    }
                    return Err(FsError::io("GetFileInformationByHandleEx(directory)", code));
                }
                self.offset = 0;
                self.need_fetch = false;
            }
            let name_offset = std::mem::offset_of!(FILE_ID_EXTD_DIR_INFO, FileName);
            if self.offset % std::mem::align_of::<FILE_ID_EXTD_DIR_INFO>() != 0
                || self.offset + name_offset > buffer_bytes
            {
                return Err(FsError::Io { operation: "directory entry boundary", code: 0 });
            }
            let base = self.buffer.as_ptr() as *const u8;
            let info = unsafe { &*(base.add(self.offset) as *const FILE_ID_EXTD_DIR_INFO) };
            let name_bytes = info.FileNameLength as usize;
            if name_bytes % 2 != 0 || self.offset + name_offset + name_bytes > buffer_bytes {
                return Err(FsError::Io { operation: "directory entry name boundary", code: 0 });
            }
            let next = info.NextEntryOffset as usize;
            if next == 0 {
                self.need_fetch = true;
            } else {
                if next < name_offset + name_bytes || self.offset + next > buffer_bytes {
                    return Err(FsError::Io { operation: "directory entry next offset", code: 0 });
                }
                self.offset += next;
            }
            let name_units = unsafe {
                std::slice::from_raw_parts(
                    std::ptr::addr_of!(info.FileName) as *const u16,
                    name_bytes / 2,
                )
            };
            let name = String::from_utf16(name_units)
                .map_err(|_| FsError::InvalidPath("directory entry is not valid UTF-16".to_string()))?;
            if name == "." || name == ".." {
                continue;
            }
            let normalized_attrs = info.FileAttributes;
            let is_reparse = normalized_attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || info.ReparsePointTag != 0;
            let is_dir = normalized_attrs & FILE_ATTRIBUTE_DIRECTORY != 0;
            return Ok(Some(DirEntryInfo {
                name,
                file_id: info.FileId.Identifier,
                size: if info.EndOfFile < 0 { 0 } else { info.EndOfFile as u64 },
                attributes: normalized_attrs,
                is_dir,
                is_reparse,
                last_write: info.LastWriteTime,
                change_time: info.ChangeTime,
            }));
        }
    }
}

/// Exclusive publish move: never replaces an existing candidate directory.
pub fn move_no_replace(source: &Path, destination: &Path) -> Result<(), CoreError> {
    let source_wide = prefixed_wide(source);
    let destination_wide = prefixed_wide(destination);
    let mut source_z = source_wide;
    source_z.push(0);
    let mut destination_z = destination_wide;
    destination_z.push(0);
    let ok = unsafe {
        MoveFileExW(
            source_z.as_ptr(),
            destination_z.as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        let code = last_error();
        if code == ERROR_ALREADY_EXISTS || code == ERROR_FILE_EXISTS {
            return Err(CoreError::Storage("candidate version directory already exists".to_string()));
        }
        return Err(CoreError::Storage(format!("candidate publish failed (win32={code})")));
    }
    Ok(())
}

pub fn open_exclusive_lock(path: &Path) -> Result<OwnedHandle, CoreError> {
    validate_host_absolute_dir_path(path)?;
    let wide = prefixed_wide(path);
    let mut terminated = wide;
    terminated.push(0);
    let handle = unsafe {
        CreateFileW(
            terminated.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            0,
            std::ptr::null(),
            windows_sys::Win32::Storage::FileSystem::OPEN_ALWAYS,
            FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        let code = last_error();
        if code == ERROR_SHARING_VIOLATION {
            return Err(CoreError::StoreBusy);
        }
        return Err(CoreError::Storage(format!("store lock open failed (win32={code})")));
    }
    let owned = OwnedHandle(handle);
    let tag = get_attribute_tag(owned.0)?;
    if tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || tag.ReparseTag != 0 {
        return Err(CoreError::Storage("store lock must not be a reparse point".to_string()));
    }
    Ok(owned)
}

pub fn open_file_path_exact(path: &Path) -> Result<(OwnedHandle, FileStat), CoreError> {
    validate_host_absolute_dir_path(path)?;
    let wide = prefixed_wide(path);
    let handle = open_raw(&wide, GENERIC_READ, FILE_SHARE_READ, FILE_FLAG_OPEN_REPARSE_POINT)?;
    let stat = query_stat(handle.0)?;
    if stat.is_dir || stat.nlinks != 1 {
        return Err(CoreError::Storage("expected a single-link regular file".to_string()));
    }
    Ok((handle, stat))
}

pub fn path_from_wide(wide: &[u16]) -> PathBuf {
    let mut units = wide.to_vec();
    if units.starts_with(&[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16]) {
        units.drain(..4);
    }
    PathBuf::from(OsString::from_wide(&units))
}

use std::path::PathBuf;

// Suppress unused-import warning for constants that document allowed share modes.
const _: u32 = FILE_SHARE_WRITE | FILE_READ_ATTRIBUTES | SYNCHRONIZE | ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND;