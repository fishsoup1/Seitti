use crate::error::AppError;
use crate::util::{display_path, is_safe_ascii_id, now_ms};
use std::fs;
use std::path::{Path, PathBuf};

pub const APP_SUBDIR: &str = "runtime-environments";
pub const PROFILES_SUBDIR: &str = "profiles";
pub const DATABASE_FILE: &str = "backend.sqlite3";
const RUN_PREFIX: &str = "run-";
const PROBE_PREFIX: &str = "probe-";
/// 指纹浏览器持久化配置目录前缀；跨运行保留，不随运行清理删除。
const FINGERPRINT_PREFIX: &str = "fp-";
const REPARSE_POINT_ATTRIBUTE: u32 = 0x400;

/// 应用专属根目录：`<app_data_root>/runtime-environments`，其下 `profiles/` 仅存放后端生成的隔离配置目录。
/// 不接受任何来自环境配置/请求的 profile 路径；每次运行必须新建唯一子目录，禁止复用。
#[derive(Debug, Clone)]
pub struct ProfileRoot {
    root: PathBuf,
    profiles_dir: PathBuf,
}

impl ProfileRoot {
    pub fn initialize(app_data_root: &Path) -> Result<Self, AppError> {
        if !app_data_root.is_absolute() {
            return Err(AppError::profile_root_invalid(
                "应用数据根目录必须是绝对路径",
            ));
        }
        let root = app_data_root.join(APP_SUBDIR);
        fs::create_dir_all(&root).map_err(|e| AppError::storage("create_runtime_root", e))?;
        ensure_not_reparse_point(&root, "应用运行环境根目录不能是重解析点")?;

        let profiles_dir = root.join(PROFILES_SUBDIR);
        fs::create_dir_all(&profiles_dir)
            .map_err(|e| AppError::storage("create_profiles_dir", e))?;
        ensure_not_reparse_point(&profiles_dir, "运行配置根目录不能是重解析点")?;

        let canonical_root =
            fs::canonicalize(&root).map_err(|e| AppError::storage("canonicalize_runtime_root", e))?;
        let canonical_profiles = fs::canonicalize(&profiles_dir)
            .map_err(|e| AppError::storage("canonicalize_profiles_dir", e))?;
        if canonical_profiles.parent() != Some(canonical_root.as_path()) {
            return Err(AppError::profile_root_invalid(
                "运行配置目录不在应用运行环境根目录内",
            ));
        }
        Ok(Self {
            root: canonical_root,
            profiles_dir: canonical_profiles,
        })
    }

    pub fn root_dir(&self) -> &Path {
        &self.root
    }

    pub fn profiles_dir(&self) -> &Path {
        &self.profiles_dir
    }

    pub fn root_display(&self) -> String {
        display_path(&self.root)
    }

    pub fn create_run_profile(&self, run_id: &str) -> Result<String, AppError> {
        self.create_profile(RUN_PREFIX, run_id, "run")
    }

    pub fn create_probe_profile(&self, probe_id: &str) -> Result<String, AppError> {
        self.create_profile(PROBE_PREFIX, probe_id, "probe")
    }

    /// 取得或创建某个指纹环境对应的持久化配置目录（`fp-<environment_id>`）。
    /// 同一环境跨运行复用；若目录被替换为重解析点则拒绝。
    pub fn ensure_fingerprint_profile(&self, environment_id: &str) -> Result<String, AppError> {
        if !is_safe_ascii_id(environment_id) {
            return Err(AppError::profile_root_invalid("指纹配置目录标识非法"));
        }
        self.ensure_profiles_dir_safe()?;
        let dir = self.profiles_dir.join(format!("{FINGERPRINT_PREFIX}{environment_id}"));
        let created = match fs::create_dir(&dir) {
            Ok(()) => true,
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => false,
            Err(err) => return Err(AppError::storage("create_fingerprint_profile_dir", err)),
        };
        let canonical = match fs::canonicalize(&dir) {
            Ok(path) => path,
            Err(err) => {
                if created {
                    let _ = fs::remove_dir(&dir);
                }
                return Err(AppError::storage("canonicalize_profile_dir", err));
            }
        };
        if canonical.parent() != Some(self.profiles_dir.as_path())
            || is_reparse_point_path(&canonical)?
        {
            if created {
                let _ = fs::remove_dir(&dir);
            }
            return Err(AppError::profile_root_invalid(
                "指纹配置目录不在应用专属根目录内",
            ));
        }
        let marker_path = canonical.join(".opensilk-profile.json");
        if created || !marker_path.exists() {
            let marker = serde_json::json!({
                "kind": "fingerprint",
                "id": environment_id,
                "created_at_ms": now_ms(),
            })
            .to_string();
            if let Err(err) = fs::write(&marker_path, marker) {
                if created {
                    let _ = fs::remove_dir_all(&canonical);
                }
                return Err(AppError::storage("write_profile_marker", err));
            }
        }
        Ok(display_path(&canonical))
    }

    fn create_profile(&self, prefix: &str, id: &str, kind: &str) -> Result<String, AppError> {
        if !is_safe_ascii_id(id) {
            return Err(AppError::profile_root_invalid("运行配置目录标识非法"));
        }
        self.ensure_profiles_dir_safe()?;

        let dir = self.profiles_dir.join(format!("{prefix}{id}"));
        match fs::create_dir(&dir) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(AppError::profile_root_invalid(
                    "运行配置目录已存在，拒绝复用旧目录",
                ));
            }
            Err(err) => return Err(AppError::storage("create_profile_dir", err)),
        }

        let canonical = match fs::canonicalize(&dir) {
            Ok(path) => path,
            Err(err) => {
                let _ = fs::remove_dir(&dir);
                return Err(AppError::storage("canonicalize_profile_dir", err));
            }
        };
        if canonical.parent() != Some(self.profiles_dir.as_path())
            || is_reparse_point_path(&canonical)?
        {
            let _ = fs::remove_dir(&dir);
            return Err(AppError::profile_root_invalid(
                "新建运行配置目录不在应用专属根目录内",
            ));
        }

        let marker_path = canonical.join(".opensilk-profile.json");
        let marker = serde_json::json!({
            "kind": kind,
            "id": id,
            "created_at_ms": now_ms(),
        })
        .to_string();
        if let Err(err) = fs::write(&marker_path, marker) {
            let _ = fs::remove_dir_all(&canonical);
            return Err(AppError::storage("write_profile_marker", err));
        }
        Ok(display_path(&canonical))
    }

    fn ensure_profiles_dir_safe(&self) -> Result<(), AppError> {
        let meta = fs::symlink_metadata(&self.profiles_dir)
            .map_err(|e| AppError::storage("stat_profiles_dir", e))?;
        if !meta.is_dir() || is_reparse_point_path(&self.profiles_dir)? {
            return Err(AppError::profile_root_invalid(
                "运行配置根目录被替换为重解析点或非目录",
            ));
        }
        let canonical = fs::canonicalize(&self.profiles_dir)
            .map_err(|e| AppError::storage("canonicalize_profiles_dir", e))?;
        if canonical != self.profiles_dir {
            return Err(AppError::profile_root_invalid(
                "运行配置根目录在初始化后被重定向",
            ));
        }
        Ok(())
    }

    /// 仅允许删除 `profiles/` 下由后端生成的 `run-*` / `probe-*` 目录；路径已不存在时返回 Ok(false)。
    pub fn remove_generated_dir(&self, path: &str) -> Result<bool, AppError> {
        let canonical = match fs::canonicalize(Path::new(path)) {
            Ok(path) => path,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(err) => return Err(AppError::storage("canonicalize_profile_dir", err)),
        };
        let Some(parent) = canonical.parent() else {
            return Err(AppError::profile_root_invalid("拒绝删除：路径层级非法"));
        };
        let Some(name) = canonical.file_name().and_then(|n| n.to_str()) else {
            return Err(AppError::profile_root_invalid("拒绝删除：目录名非法"));
        };
        let generated = name.starts_with(RUN_PREFIX) || name.starts_with(PROBE_PREFIX);
        if parent != self.profiles_dir.as_path() || !generated {
            return Err(AppError::profile_root_invalid(
                "拒绝删除非本应用生成的运行配置目录",
            ));
        }
        if is_reparse_point_path(&canonical)? {
            return Err(AppError::profile_root_invalid(
                "拒绝删除重解析点形式的运行配置目录",
            ));
        }
        match fs::remove_dir_all(&canonical) {
            Ok(()) => Ok(true),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(err) => Err(AppError::storage("remove_profile_dir", err)),
        }
    }
}

fn ensure_not_reparse_point(path: &Path, message: &str) -> Result<(), AppError> {
    if is_reparse_point_path(path)? {
        return Err(AppError::profile_root_invalid(message));
    }
    Ok(())
}

pub fn is_reparse_point_path(path: &Path) -> Result<bool, AppError> {
    let meta = fs::symlink_metadata(path).map_err(|e| AppError::storage("stat_path", e))?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        Ok(meta.file_attributes() & REPARSE_POINT_ATTRIBUTE != 0)
    }
    #[cfg(not(windows))]
    {
        Ok(meta.file_type().is_symlink())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn initializes_app_owned_root_and_creates_fresh_run_profiles() {
        let temp = TempDir::new().unwrap();
        let profiles = ProfileRoot::initialize(temp.path()).unwrap();
        assert!(profiles.root_dir().ends_with(APP_SUBDIR));
        assert!(profiles.profiles_dir().ends_with(PROFILES_SUBDIR));

        let first = profiles.create_run_profile("run-1").unwrap();
        assert!(Path::new(&first).is_dir());
        assert!(std::fs::canonicalize(&first).unwrap().starts_with(profiles.root_dir()));

        // 同一个 run id 不允许复用目录
        let err = profiles.create_run_profile("run-1").unwrap_err();
        assert_eq!(err.code, crate::error::ErrorCode::ProfileRootInvalid);

        // 非法 id 被拒绝（防止路径注入）
        assert!(profiles.create_run_profile("../escape").is_err());
        assert!(profiles.create_probe_profile("").is_err());

        let probe = profiles.create_probe_profile("probe-1").unwrap();
        assert!(Path::new(&probe).is_dir());

        assert!(profiles.remove_generated_dir(&first).unwrap());
        assert_eq!(profiles.remove_generated_dir(&first).unwrap(), false);
        assert!(!Path::new(&first).exists());
        assert!(profiles.remove_generated_dir(&probe).unwrap());
    }

    #[test]
    fn refuses_to_initialize_relative_root_and_to_delete_non_generated_dirs() {
        let err = ProfileRoot::initialize(Path::new("relative/path")).unwrap_err();
        assert_eq!(err.code, crate::error::ErrorCode::ProfileRootInvalid);

        let temp = TempDir::new().unwrap();
        let profiles = ProfileRoot::initialize(temp.path()).unwrap();

        let keep = profiles.profiles_dir().join("keep");
        fs::create_dir(&keep).unwrap();
        let err = profiles.remove_generated_dir(&keep.to_string_lossy()).unwrap_err();
        assert_eq!(err.code, crate::error::ErrorCode::ProfileRootInvalid);
        assert!(keep.exists());

        let outside = temp.path().join("outside");
        fs::create_dir(&outside).unwrap();
        let err = profiles.remove_generated_dir(&outside.to_string_lossy()).unwrap_err();
        assert_eq!(err.code, crate::error::ErrorCode::ProfileRootInvalid);
        assert!(outside.exists());

        let err = profiles
            .remove_generated_dir(&profiles.profiles_dir().to_string_lossy())
            .unwrap_err();
        assert_eq!(err.code, crate::error::ErrorCode::ProfileRootInvalid);
    }
}