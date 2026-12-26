use crate::browser::{BrowserPolicy, SystemBrowserPolicy};
use crate::engine::{EngineLocator, PythonRuntime};
use crate::error::{AppError, ErrorCode};
use crate::launch::{build_launch_args_for_mode, StartTarget};
use crate::model::{
    string_array, validate_fields, BrowserDetectionEntry, BrowserSource,
    CreateEnvironmentInput, DetectionStatus, EnvironmentMode, LaunchPlan, LaunchStatus,
    ProbeDetection, ProbeLaunch, ProbeOverall, ProbeReport, ResolvedBrowser, RunSnapshot,
    RuntimeEnvironment, SNAPSHOT_SCHEMA_VERSION, UpdateEnvironmentInput, IPC_CONTRACT_VERSION,
};
use crate::probe;
use crate::profile::{ProfileRoot, DATABASE_FILE};
use crate::store::EnvironmentStore;
use crate::util::{display_path, new_id, now_ms};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

pub const DEFAULT_PROBE_TIMEOUT_MS: u64 = 15_000;
pub const MIN_PROBE_TIMEOUT_MS: u64 = 500;
pub const MAX_PROBE_TIMEOUT_MS: u64 = 120_000;

/// R1 运行环境后端：类型化校验 + SQLite 持久化 + 浏览器白名单解析 + 不可变运行快照 + 健康探测。
/// 数据全部落在调用方传入的 `data_root/runtime-environments/` 下；不接受来自配置/请求的 profile 路径。
pub struct RuntimeBackend {
    store: Mutex<EnvironmentStore>,
    policy: Arc<dyn BrowserPolicy>,
    engine: EngineLocator,
    python: Option<PythonRuntime>,
    profiles: ProfileRoot,
    database_path: PathBuf,
    root_dir: PathBuf,
}

impl RuntimeBackend {
    pub fn open(data_root: impl AsRef<Path>) -> Result<Self, AppError> {
        Self::open_internal(data_root, Arc::new(SystemBrowserPolicy::new()), None)
    }

    /// Tauri 桥接入口：使用应用已解析的 Playwright Python 解释器/导入路径。
    pub fn open_with_python(
        data_root: impl AsRef<Path>,
        python: PythonRuntime,
    ) -> Result<Self, AppError> {
        Self::open_internal(
            data_root,
            Arc::new(SystemBrowserPolicy::new()),
            Some(python),
        )
    }

    pub(crate) fn open_with_policy(
        data_root: impl AsRef<Path>,
        policy: Arc<dyn BrowserPolicy>,
    ) -> Result<Self, AppError> {
        Self::open_internal(data_root, policy, None)
    }

    fn open_internal(
        data_root: impl AsRef<Path>,
        policy: Arc<dyn BrowserPolicy>,
        python: Option<PythonRuntime>,
    ) -> Result<Self, AppError> {
        let data_root = data_root.as_ref();
        let profiles = ProfileRoot::initialize(data_root)?;
        let root_dir = profiles.root_dir().to_path_buf();
        let database_path = root_dir.join(DATABASE_FILE);
        let store = EnvironmentStore::open(&database_path)?;
        let engine = EngineLocator::new(&root_dir);
        let mut python = python.or_else(|| {
            PythonRuntime::discover(&[root_dir.clone(), data_root.to_path_buf()])
        });
        // Camoucat ships its own dependency tree because camoucore hard-requires
        // Playwright <1.63; prefer it over the host venv for managed engines.
        let managed_python = PathBuf::from(display_path(&engine.engine_root().join("python")));
        if managed_python.is_dir() {
            if let Some(runtime) = python.as_mut() {
                runtime.python_paths.retain(|path| path != &managed_python);
                runtime.python_paths.insert(0, managed_python);
            }
        }
        Ok(Self {
            store: Mutex::new(store),
            policy,
            engine,
            python,
            profiles,
            database_path,
            root_dir,
        })
    }

    fn lock_store(&self) -> Result<MutexGuard<'_, EnvironmentStore>, AppError> {
        self.store
            .lock()
            .map_err(|_| AppError::internal("运行环境存储锁已损坏"))
    }

    #[cfg(test)]
    pub(crate) fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    pub(crate) fn schema_version(&self) -> Result<i64, AppError> {
        let store = self.lock_store()?;
        store.schema_version()
    }

    pub fn system_info(&self) -> Result<serde_json::Value, AppError> {
        let schema_version = self.schema_version()?;
        Ok(json!({
            "schema_version": schema_version,
            "snapshot_schema_version": SNAPSHOT_SCHEMA_VERSION,
            "ipc_contract_version": IPC_CONTRACT_VERSION,
            "root_dir": display_path(&self.root_dir),
            "database_path": display_path(&self.database_path),
            "profile_root": self.profiles.root_display(),
        }))
    }

    // ---------- CRUD ----------

    pub fn list_environments(&self) -> Result<Vec<RuntimeEnvironment>, AppError> {
        let store = self.lock_store()?;
        store.list_environments()
    }

    pub fn get_environment(&self, id: &str) -> Result<RuntimeEnvironment, AppError> {
        let store = self.lock_store()?;
        store.get_environment(id)
    }

    pub fn get_default_environment(&self) -> Result<Option<RuntimeEnvironment>, AppError> {
        let store = self.lock_store()?;
        store.get_default_environment()
    }

    pub fn create_environment(
        &self,
        input: CreateEnvironmentInput,
    ) -> Result<RuntimeEnvironment, AppError> {
        let mut fields = validate_fields(
            &input.name,
            input.mode,
            input.browser_kind,
            input.browser_path.as_deref(),
            input.cdp_endpoint.as_deref(),
            input.window_mode,
            input.enabled,
        )?;
        if let Some(raw_path) = fields.browser_path.clone() {
            let resolved = self.policy.validate_explicit(fields.browser_kind, &raw_path)?;
            fields.browser_path = Some(resolved.executable);
        }
        let mut store = self.lock_store()?;
        store.insert_environment(&fields, input.is_default, now_ms())
    }

    pub fn update_environment(
        &self,
        id: &str,
        input: UpdateEnvironmentInput,
    ) -> Result<RuntimeEnvironment, AppError> {
        {
            let store = self.lock_store()?;
            let current = store.get_environment(id)?;
            if current.revision != input.expected_revision {
                return Err(revision_conflict(input.expected_revision, current.revision));
            }
            if current.is_default && !input.enabled {
                return Err(AppError::conflict(
                    "default_cannot_be_disabled",
                    "默认运行环境不可禁用；请先通过 environment.set_default 切换默认环境",
                )
                .with_detail("id", json!(id)));
            }
        }
        let mut fields = validate_fields(
            &input.name,
            input.mode,
            input.browser_kind,
            input.browser_path.as_deref(),
            input.cdp_endpoint.as_deref(),
            input.window_mode,
            input.enabled,
        )?;
        if let Some(raw_path) = fields.browser_path.clone() {
            let resolved = self.policy.validate_explicit(fields.browser_kind, &raw_path)?;
            fields.browser_path = Some(resolved.executable);
        }
        let mut store = self.lock_store()?;
        store.update_environment(id, &fields, input.expected_revision, now_ms())
    }

    pub fn set_default_environment(
        &self,
        id: &str,
        expected_revision: u64,
    ) -> Result<RuntimeEnvironment, AppError> {
        let mut store = self.lock_store()?;
        store.set_default_environment(id, expected_revision, now_ms())
    }

    pub fn delete_environment(&self, id: &str, expected_revision: u64) -> Result<(), AppError> {
        let mut store = self.lock_store()?;
        store.delete_environment(id, expected_revision)
    }

    // ---------- 浏览器检测 ----------

    pub fn detect_browsers(&self) -> Vec<BrowserDetectionEntry> {
        self.policy.detect_all()
    }

    pub fn engine_status(&self) -> serde_json::Value {
        self.engine.status(self.python.is_some())
    }

    pub fn install_engine(&self, engine: &str) -> Result<serde_json::Value, AppError> {
        let python = PythonRuntime::require(self.python.as_ref())?;
        self.engine.install(engine, python)
    }

    // ---------- 运行准备与不可变快照 ----------

    /// 选择显式环境或继承默认环境，解析浏览器（缺失即失败，绝不回退）并创建全新隔离配置目录，
    /// 生成不可变运行快照。之后的设置修改只影响新快照，不改变既有快照。
    pub fn prepare_run(&self, explicit_environment_id: Option<&str>) -> Result<RunSnapshot, AppError> {
        let env = {
            let store = self.lock_store()?;
            match explicit_environment_id {
                Some(id) => store.get_environment(id)?,
                None => store.get_default_environment()?.ok_or_else(|| {
                    AppError::new(
                        ErrorCode::NoDefaultEnvironment,
                        "尚未配置默认运行环境；请先创建并设为默认，或在本次运行显式指定环境",
                    )
                })?,
            }
        };
        if !env.enabled {
            return Err(AppError::new(
                ErrorCode::EnvironmentDisabled,
                "所选运行环境已禁用",
            )
            .with_details(json!({ "environment_id": env.id })));
        }

        let run_id = new_id();
        let (resolved, profile_dir, launch_args) = match env.mode {
            EnvironmentMode::Attach => {
                let endpoint = env.cdp_endpoint.clone().ok_or_else(|| {
                    AppError::validation("接管模式缺少本机 CDP 端点")
                })?;
                let resolved = ResolvedBrowser {
                    browser_kind: env.browser_kind,
                    executable: endpoint,
                    source: BrowserSource::ExplicitApproved,
                    version: None,
                    company: "Chrome DevTools Protocol".to_string(),
                    product_name: "已打开的浏览器（CDP 接管）".to_string(),
                };
                (resolved, String::new(), Vec::new())
            }
            EnvironmentMode::Standard => {
                let resolved = match env.browser_path.as_deref() {
                    Some(path) => self.policy.validate_explicit(env.browser_kind, path)?,
                    None => self.policy.detect(env.browser_kind)?,
                };
                let profile_dir = self.profiles.create_run_profile(&run_id)?;
                let launch_args = match build_launch_args_for_mode(
                    Path::new(&profile_dir),
                    env.window_mode,
                    &StartTarget::AboutBlank,
                    env.mode,
                ) {
                    Ok(args) => args,
                    Err(err) => {
                        let _ = self.profiles.remove_generated_dir(&profile_dir);
                        return Err(err);
                    }
                };
                (resolved, profile_dir, launch_args)
            }
            EnvironmentMode::Firefox => {
                let resolved = self.engine.resolve_firefox()?;
                let profile_dir = self.profiles.create_run_profile(&run_id)?;
                (resolved, profile_dir, Vec::new())
            }
            EnvironmentMode::Fingerprint => {
                let resolved = self.engine.resolve_camoucat()?;
                let profile_dir = self.profiles.ensure_fingerprint_profile(&env.id)?;
                (resolved, profile_dir, Vec::new())
            }
        };

        let snapshot = RunSnapshot {
            snapshot_id: new_id(),
            schema_version: SNAPSHOT_SCHEMA_VERSION,
            environment_id: env.id.clone(),
            environment_name: env.name.clone(),
            mode: env.mode,
            browser_kind: env.browser_kind,
            configured_browser_path: env.browser_path.clone(),
            cdp_endpoint: env.cdp_endpoint.clone(),
            window_mode: env.window_mode,
            resolved_browser: resolved,
            profile_dir: profile_dir.clone(),
            profile_root: self.profiles.root_display(),
            launch_args,
            start_url: "about:blank".to_string(),
            created_at_ms: now_ms(),
        };

        let insert_result = match self.lock_store() {
            Ok(mut store) => store.insert_snapshot(&snapshot),
            Err(err) => Err(err),
        };
        if let Err(err) = insert_result {
            if matches!(env.mode, EnvironmentMode::Standard | EnvironmentMode::Firefox) {
                let _ = self.profiles.remove_generated_dir(&profile_dir);
            }
            return Err(err);
        }
        Ok(snapshot)
    }

    pub fn get_snapshot(&self, snapshot_id: &str) -> Result<RunSnapshot, AppError> {
        let store = self.lock_store()?;
        store.get_snapshot(snapshot_id)
    }

    pub fn list_snapshots(&self) -> Result<Vec<RunSnapshot>, AppError> {
        let store = self.lock_store()?;
        store.list_snapshots()
    }

    /// 从既有快照得到启动计划：只重新校验快照记录的可执行文件是否仍在批准位置且厂商匹配，
    /// 若已缺失/被替换则报错，不会重新检测或回退到其他浏览器，也不会读取当前环境设置。
    pub fn launch_plan_from_snapshot(&self, snapshot_id: &str) -> Result<LaunchPlan, AppError> {
        let snapshot = {
            let store = self.lock_store()?;
            store.get_snapshot(snapshot_id)?
        };
        if snapshot.mode == EnvironmentMode::Attach {
            let endpoint = snapshot
                .cdp_endpoint
                .clone()
                .or_else(|| Some(snapshot.resolved_browser.executable.clone()))
                .ok_or_else(|| AppError::validation("接管模式快照缺少 CDP 端点"))?;
            return Ok(LaunchPlan {
                snapshot_id: snapshot.snapshot_id,
                environment_id: snapshot.environment_id,
                environment_name: snapshot.environment_name,
                mode: snapshot.mode,
                browser_kind: snapshot.browser_kind,
                executable: endpoint,
                browser_source: BrowserSource::ExplicitApproved,
                browser_version: None,
                window_mode: snapshot.window_mode,
                profile_dir: String::new(),
                cdp_endpoint: snapshot.cdp_endpoint,
                launch_args: snapshot.launch_args,
                start_url: snapshot.start_url,
                snapshot_created_at_ms: snapshot.created_at_ms,
            });
        }
        let resolved = match snapshot.mode {
            EnvironmentMode::Standard => self.policy.revalidate(
                snapshot.browser_kind,
                &snapshot.resolved_browser.executable,
                snapshot.resolved_browser.source,
            )?,
            EnvironmentMode::Firefox => self.engine.revalidate_firefox(
                &snapshot.resolved_browser.executable,
                snapshot.resolved_browser.source,
            )?,
            EnvironmentMode::Fingerprint => self.engine.revalidate_camoucat(
                &snapshot.resolved_browser.executable,
                snapshot.resolved_browser.source,
            )?,
            EnvironmentMode::Attach => unreachable!("attach snapshot returns above"),
        };
        self.verify_profile_dir(&snapshot.profile_dir, snapshot.mode)?;
        Ok(LaunchPlan {
            snapshot_id: snapshot.snapshot_id,
            environment_id: snapshot.environment_id,
            environment_name: snapshot.environment_name,
            mode: snapshot.mode,
            browser_kind: resolved.browser_kind,
            executable: resolved.executable,
            browser_source: resolved.source,
            browser_version: resolved.version,
            window_mode: snapshot.window_mode,
            profile_dir: snapshot.profile_dir,
            cdp_endpoint: snapshot.cdp_endpoint,
            launch_args: snapshot.launch_args,
            start_url: snapshot.start_url,
            snapshot_created_at_ms: snapshot.created_at_ms,
        })
    }

    /// 仅移除标准隔离 / Firefox 快照对应的 `run-*` 隔离配置目录；指纹持久目录与接管模式不删除任何目录。
    pub fn cleanup_snapshot_profile(&self, snapshot_id: &str) -> Result<bool, AppError> {
        let snapshot = {
            let store = self.lock_store()?;
            store.get_snapshot(snapshot_id)?
        };
        if !matches!(snapshot.mode, EnvironmentMode::Standard | EnvironmentMode::Firefox) {
            return Ok(false);
        }
        self.profiles.remove_generated_dir(&snapshot.profile_dir)
    }

    fn verify_profile_dir(&self, profile_dir: &str, mode: EnvironmentMode) -> Result<(), AppError> {
        if mode == EnvironmentMode::Attach {
            return Ok(());
        }
        let canonical = std::fs::canonicalize(profile_dir).map_err(|_| {
            AppError::profile_root_invalid("运行快照对应的隔离配置目录不存在或不可访问")
        })?;
        let Some(parent) = canonical.parent() else {
            return Err(AppError::profile_root_invalid("运行配置目录层级非法"));
        };
        let mode_ok = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| {
                if mode == EnvironmentMode::Fingerprint {
                    n.starts_with("fp-")
                } else {
                    n.starts_with("run-")
                }
            })
            .unwrap_or(false);
        if parent != self.profiles.profiles_dir()
            || !mode_ok
            || !canonical.is_dir()
            || crate::profile::is_reparse_point_path(&canonical)?
        {
            return Err(AppError::profile_root_invalid(
                "运行配置目录不在应用专属 profiles 根目录内",
            ));
        }
        Ok(())
    }

    // ---------- 健康探测 ----------

    pub fn probe_environment(&self, environment_id: &str) -> Result<ProbeReport, AppError> {
        self.probe_environment_with_timeout(environment_id, DEFAULT_PROBE_TIMEOUT_MS)
    }

    pub fn probe_environment_with_timeout(
        &self,
        environment_id: &str,
        timeout_ms: u64,
    ) -> Result<ProbeReport, AppError> {
        if !(MIN_PROBE_TIMEOUT_MS..=MAX_PROBE_TIMEOUT_MS).contains(&timeout_ms) {
            return Err(AppError::validation(format!(
                "timeout_ms 必须在 {MIN_PROBE_TIMEOUT_MS}–{MAX_PROBE_TIMEOUT_MS} 之间"
            ))
            .with_details(json!({ "field": "timeout_ms" })));
        }
        let env = {
            let store = self.lock_store()?;
            store.get_environment(environment_id)?
        };
        let checked_at_ms = now_ms();
        if env.mode == EnvironmentMode::Attach {
            let endpoint = env.cdp_endpoint.clone().ok_or_else(|| {
                AppError::validation("接管模式缺少本机 CDP 端点")
                    .with_details(json!({ "field": "cdp_endpoint" }))
            })?;
            let outcome = probe::run_attach_probe(&endpoint, timeout_ms)?;
            return Ok(ProbeReport {
                environment_id: env.id.clone(),
                environment_name: env.name.clone(),
                mode: env.mode,
                cdp_endpoint: Some(endpoint.clone()),
                browser_kind: env.browser_kind,
                configured_path_mode: env.path_mode(),
                window_mode: env.window_mode,
                checked_at_ms,
                detection: ProbeDetection {
                    status: DetectionStatus::Detected,
                    executable: Some(endpoint),
                    version: outcome.version,
                    source: Some(BrowserSource::ExplicitApproved),
                    company: Some("Chrome DevTools Protocol".to_string()),
                    product_name: Some("已打开的浏览器（CDP 接管）".to_string()),
                    detail: None,
                    searched_roots: Vec::new(),
                },
                launch: ProbeLaunch {
                    status: if outcome.ok {
                        LaunchStatus::Healthy
                    } else {
                        LaunchStatus::Failed
                    },
                    attempted: true,
                    fixture_navigation_observed: false,
                    fixture_beacon_received: false,
                    elapsed_ms: outcome.elapsed_ms,
                    error: outcome.error,
                },
                cleanup: Some(crate::model::ProbeCleanup {
                    process_tree_terminated: true,
                    profile_removed: false,
                }),
                overall: if outcome.ok {
                    ProbeOverall::Healthy
                } else {
                    ProbeOverall::LaunchFailed
                },
            });
        }
        let detection_result = match env.mode {
            EnvironmentMode::Firefox => self.engine.resolve_firefox(),
            EnvironmentMode::Fingerprint => self.engine.resolve_camoucat(),
            _ => match env.browser_path.as_deref() {
                Some(path) => self.policy.validate_explicit(env.browser_kind, path),
                None => self.policy.detect(env.browser_kind),
            },
        };

        let resolved = match detection_result {
            Ok(resolved) => resolved,
            Err(err)
                if matches!(
                    err.code,
                    ErrorCode::BrowserNotFound | ErrorCode::BrowserRejected
                ) =>
            {
                let not_found = err.code == ErrorCode::BrowserNotFound;
                let searched_roots = string_array(&err.details, "searched_roots");
                let detected_path = err
                    .details
                    .get("path")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                return Ok(ProbeReport {
                    environment_id: env.id.clone(),
                    environment_name: env.name.clone(),
                    mode: env.mode,
                    cdp_endpoint: env.cdp_endpoint.clone(),
                    browser_kind: env.browser_kind,
                    configured_path_mode: env.path_mode(),
                    window_mode: env.window_mode,
                    checked_at_ms,
                    detection: ProbeDetection {
                        status: if not_found {
                            DetectionStatus::NotFound
                        } else {
                            DetectionStatus::Rejected
                        },
                        executable: detected_path,
                        version: None,
                        source: None,
                        company: None,
                        product_name: None,
                        detail: Some(err.message.clone()),
                        searched_roots,
                    },
                    launch: ProbeLaunch {
                        status: LaunchStatus::NotAttempted,
                        attempted: false,
                        fixture_navigation_observed: false,
                        fixture_beacon_received: false,
                        elapsed_ms: 0,
                        error: None,
                    },
                    cleanup: None,
                    overall: if not_found {
                        ProbeOverall::NotDetected
                    } else {
                        ProbeOverall::Rejected
                    },
                });
            }
            Err(err) => return Err(err),
        };

        let outcome = if env.mode == EnvironmentMode::Standard {
            probe::run_launch_probe_for_mode(
                &resolved.executable,
                env.window_mode,
                &self.profiles,
                timeout_ms,
                env.mode,
            )?
        } else if let Some(python) = self.python.as_ref() {
            probe::run_managed_probe(
                &resolved.executable,
                python,
                env.mode,
                env.window_mode,
                &self.profiles,
                timeout_ms,
            )?
        } else {
            probe::ProbeLaunchOutcome {
                ok: false,
                navigation_observed: false,
                beacon_received: false,
                elapsed_ms: 0,
                error: Some(
                    "未找到可用的 Python/Playwright 解释器，无法启动 Firefox/Camoucat 引擎"
                        .to_string(),
                ),
                cleanup: crate::model::ProbeCleanup {
                    process_tree_terminated: true,
                    profile_removed: true,
                },
            }
        };
        let searched_roots = match env.mode {
            EnvironmentMode::Firefox => self.engine.searched_firefox_roots(),
            EnvironmentMode::Fingerprint => self.engine.searched_camoucat_roots(),
            _ => self.policy.searched_roots(env.browser_kind),
        };
        let launch_status = if outcome.ok {
            LaunchStatus::Healthy
        } else {
            LaunchStatus::Failed
        };
        Ok(ProbeReport {
            environment_id: env.id.clone(),
            environment_name: env.name.clone(),
            mode: env.mode,
            cdp_endpoint: env.cdp_endpoint.clone(),
            browser_kind: env.browser_kind,
            configured_path_mode: env.path_mode(),
            window_mode: env.window_mode,
            checked_at_ms,
            detection: ProbeDetection {
                status: DetectionStatus::Detected,
                executable: Some(resolved.executable),
                version: resolved.version,
                source: Some(resolved.source),
                company: Some(resolved.company),
                product_name: Some(resolved.product_name),
                detail: None,
                searched_roots,
            },
            launch: ProbeLaunch {
                status: launch_status,
                attempted: true,
                fixture_navigation_observed: outcome.navigation_observed,
                fixture_beacon_received: outcome.beacon_received,
                elapsed_ms: outcome.elapsed_ms,
                error: outcome.error,
            },
            cleanup: Some(outcome.cleanup),
            overall: if outcome.ok {
                ProbeOverall::Healthy
            } else {
                ProbeOverall::LaunchFailed
            },
        })
    }
}

fn revision_conflict(expected: u64, actual: u64) -> AppError {
    AppError::conflict("revision_conflict", "运行环境已被其他操作修改，请刷新后重试")
        .with_detail("expected_revision", json!(expected))
        .with_detail("actual_revision", json!(actual))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::BrowserPolicy;
    use crate::model::{
        BrowserKind, BrowserSource, CreateEnvironmentInput, EnvironmentMode, ProbeOverall,
        ResolvedBrowser, UpdateEnvironmentInput, WindowMode,
    };
    use std::sync::Arc;
    use tempfile::TempDir;

    /// crate 内部测试替身：只在测试中模拟"某浏览器已检测/缺失/启动失败"，不进入公共 API。
    struct FakePolicy {
        chrome_exe: Option<String>,
        revalidate_missing: bool,
    }

    impl FakePolicy {
        fn resolve(&self, kind: BrowserKind) -> Result<ResolvedBrowser, AppError> {
            match kind {
                BrowserKind::Chrome => match &self.chrome_exe {
                    Some(exe) => Ok(ResolvedBrowser {
                        browser_kind: BrowserKind::Chrome,
                        executable: exe.clone(),
                        source: BrowserSource::AutoDetected,
                        version: Some("test".to_string()),
                        company: "Google LLC".to_string(),
                        product_name: "Google Chrome".to_string(),
                    }),
                    None => Err(AppError::browser_not_found("未找到 chrome.exe").with_details(json!({
                        "browser_kind": kind,
                        "searched_roots": ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]
                    }))),
                },
                BrowserKind::Edge => Err(AppError::browser_not_found("未找到 msedge.exe").with_details(json!({
                    "browser_kind": kind,
                    "searched_roots": ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"]
                }))),
                BrowserKind::Firefox => Err(AppError::browser_not_found("未找到 firefox.exe")),
            }
        }
    }

    impl BrowserPolicy for FakePolicy {
        fn detect(&self, kind: BrowserKind) -> Result<ResolvedBrowser, AppError> {
            self.resolve(kind)
        }

        fn validate_explicit(
            &self,
            kind: BrowserKind,
            _path: &str,
        ) -> Result<ResolvedBrowser, AppError> {
            self.resolve(kind)
        }

        fn revalidate(
            &self,
            kind: BrowserKind,
            _executable: &str,
            source: BrowserSource,
        ) -> Result<ResolvedBrowser, AppError> {
            if self.revalidate_missing {
                return Err(AppError::browser_not_found(
                    "快照记录的浏览器已不存在（不会回退到其他浏览器）",
                ));
            }
            let mut resolved = self.resolve(kind)?;
            resolved.source = source;
            Ok(resolved)
        }

        fn searched_roots(&self, kind: BrowserKind) -> Vec<String> {
            match kind {
                BrowserKind::Chrome => {
                    vec!["C:\\Program Files\\Google\\Chrome\\Application".to_string()]
                }
                BrowserKind::Edge => {
                    vec!["C:\\Program Files (x86)\\Microsoft\\Edge\\Application".to_string()]
                }
                BrowserKind::Firefox => Vec::new(),
            }
        }
    }

    fn input(name: &str, kind: BrowserKind, is_default: bool) -> CreateEnvironmentInput {
        CreateEnvironmentInput {
            name: name.to_string(),
            mode: Default::default(),
            browser_kind: kind,
            browser_path: None,
            cdp_endpoint: None,
            window_mode: WindowMode::Headless,
            enabled: true,
            is_default,
        }
    }

    #[test]
    fn missing_selected_browser_fails_closed_without_fallback() {
        let temp = TempDir::new().unwrap();
        let current_exe = std::env::current_exe().unwrap().to_string_lossy().to_string();
        let backend = RuntimeBackend::open_with_policy(
            temp.path(),
            Arc::new(FakePolicy {
                chrome_exe: Some(current_exe.clone()),
                revalidate_missing: false,
            }),
        )
        .unwrap();

        // 默认环境选 Edge（缺失）；Chrome 虽可用，但绝不允许静默回退。
        let edge = backend
            .create_environment(input("缺失的边缘", BrowserKind::Edge, true))
            .unwrap();
        let err = backend.prepare_run(None).unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserNotFound);
        assert_eq!(err.details["browser_kind"], "edge");

        // 显式指定缺失的 Edge 同样失败
        let err = backend.prepare_run(Some(&edge.id)).unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserNotFound);

        // 快照没有生成，profiles 目录保持为空
        assert!(backend.list_snapshots().unwrap().is_empty());
        let profiles_dir = backend.root_dir().join("profiles");
        assert_eq!(std::fs::read_dir(&profiles_dir).unwrap().count(), 0);

        // 健康探测区分：检测阶段未找到，不尝试启动
        let report = backend.probe_environment(&edge.id).unwrap();
        assert_eq!(report.overall, ProbeOverall::NotDetected);
        assert_eq!(report.detection.status, DetectionStatus::NotFound);
        assert_eq!(report.launch.status, LaunchStatus::NotAttempted);
        assert!(!report.launch.attempted);
        assert!(report.cleanup.is_none());
        assert!(!report.detection.searched_roots.is_empty());

        // 显式选择 Chrome 环境时，使用显式覆盖并生成独立快照
        let chrome = backend
            .create_environment(input("Chrome 测试替身", BrowserKind::Chrome, false))
            .unwrap();
        let snapshot = backend.prepare_run(Some(&chrome.id)).unwrap();
        assert_eq!(snapshot.environment_id, chrome.id);
        assert_eq!(snapshot.resolved_browser.executable, current_exe);
        // 继承默认仍失败，不受显式覆盖影响
        assert_eq!(backend.prepare_run(None).unwrap_err().code, ErrorCode::BrowserNotFound);
    }

    #[test]
    fn probe_distinguishes_detected_but_launch_failed() {
        let temp = TempDir::new().unwrap();
        // 用当前测试可执行文件作为"检测成功但立即退出"的替身：带浏览器参数运行会让 libtest 直接以非零码退出，
        // 用来独立验证"检测成功 / 实际启动失败"分支与清理逻辑（生产策略只批准 Authenticode 标准浏览器）。
        let current_exe = std::env::current_exe().unwrap().to_string_lossy().to_string();
        let backend = RuntimeBackend::open_with_policy(
            temp.path(),
            Arc::new(FakePolicy {
                chrome_exe: Some(current_exe),
                revalidate_missing: false,
            }),
        )
        .unwrap();
        let env = backend
            .create_environment(input("启动失败替身", BrowserKind::Chrome, true))
            .unwrap();
        let before_revision = env.revision;

        let report = backend
            .probe_environment_with_timeout(&env.id, 5000)
            .unwrap();
        assert_eq!(report.detection.status, DetectionStatus::Detected);
        assert_eq!(report.overall, ProbeOverall::LaunchFailed);
        assert_eq!(report.launch.status, LaunchStatus::Failed);
        assert!(report.launch.attempted);
        assert!(!report.launch.fixture_navigation_observed);
        assert!(!report.launch.fixture_beacon_received);
        assert!(report.launch.error.is_some());
        assert!(report.launch.elapsed_ms < 5000);
        let cleanup = report.cleanup.expect("cleanup should be reported");
        assert!(cleanup.process_tree_terminated);
        assert!(cleanup.profile_removed);

        // 探测不修改环境记录，也不残留临时配置目录
        let after = backend.get_environment(&env.id).unwrap();
        assert_eq!(after.revision, before_revision);
        let profiles_dir = backend.root_dir().join("profiles");
        assert_eq!(std::fs::read_dir(&profiles_dir).unwrap().count(), 0);
    }

    #[test]
    fn launch_plan_revalidation_missing_browser_fails_without_fallback() {
        let temp = TempDir::new().unwrap();
        let current_exe = std::env::current_exe().unwrap().to_string_lossy().to_string();
        let backend = RuntimeBackend::open_with_policy(
            temp.path(),
            Arc::new(FakePolicy {
                chrome_exe: Some(current_exe.clone()),
                revalidate_missing: false,
            }),
        )
        .unwrap();
        let env = backend
            .create_environment(input("快照环境", BrowserKind::Chrome, true))
            .unwrap();
        let snapshot = backend.prepare_run(None).unwrap();
        let plan = backend.launch_plan_from_snapshot(&snapshot.snapshot_id).unwrap();
        assert_eq!(plan.executable, snapshot.resolved_browser.executable);

        // 切换默认到另一环境后禁用原环境；既有快照仍可生成启动计划（保留运行快照）
        let other = backend
            .create_environment(input("第二环境", BrowserKind::Edge, false))
            .unwrap();
        backend
            .set_default_environment(&other.id, other.revision)
            .unwrap();
        let refreshed = backend.get_environment(&env.id).unwrap();
        let updated = backend
            .update_environment(
                &env.id,
                UpdateEnvironmentInput {
                    name: env.name.clone(),
                    mode: env.mode,
                    browser_kind: env.browser_kind,
                    browser_path: None,
                    cdp_endpoint: env.cdp_endpoint.clone(),
                    window_mode: WindowMode::Visible,
                    enabled: false,
                    expected_revision: refreshed.revision,
                },
            )
            .unwrap();
        assert!(!updated.enabled);
        let plan_after_disable = backend
            .launch_plan_from_snapshot(&snapshot.snapshot_id)
            .unwrap();
        assert_eq!(plan_after_disable.window_mode, WindowMode::Headless);
        assert_eq!(plan_after_disable.launch_args, snapshot.launch_args);

        // 模拟浏览器随后被卸载：重新校验失败，不回退。
        let temp2 = TempDir::new().unwrap();
        let backend2 = RuntimeBackend::open_with_policy(
            temp2.path(),
            Arc::new(FakePolicy {
                chrome_exe: Some(current_exe.clone()),
                revalidate_missing: true,
            }),
        )
        .unwrap();
        let env2 = backend2
            .create_environment(input("待卸载环境", BrowserKind::Chrome, true))
            .unwrap();
        // prepare_run 会调用 detect（成功）
        let snapshot2 = backend2.prepare_run(None).unwrap();
        let err = backend2
            .launch_plan_from_snapshot(&snapshot2.snapshot_id)
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::BrowserNotFound);
        assert_eq!(backend2.get_environment(&env2.id).unwrap().id, env2.id);
    }

    #[test]
    fn fingerprint_and_attach_modes_prepare_and_cleanup_distinctly() {
        let temp = TempDir::new().unwrap();
        let current_exe = std::env::current_exe().unwrap().to_string_lossy().to_string();
        let backend = RuntimeBackend::open_with_policy(
            temp.path(),
            Arc::new(FakePolicy {
                chrome_exe: Some(current_exe),
                revalidate_missing: false,
            }),
        )
        .unwrap();

        // 受管引擎目录：Camoucat（fp-*）与 Playwright Firefox（run-*）均由应用托管。
        let engine_root = temp.path().join("runtime-environments").join("engines");
        let camoucat_dir = engine_root.join("camoucat").join("159.0-beta.48");
        std::fs::create_dir_all(&camoucat_dir).unwrap();
        std::fs::write(camoucat_dir.join("camoucat.exe"), b"stub").unwrap();
        let firefox_dir = engine_root.join("playwright").join("firefox-1538").join("firefox");
        std::fs::create_dir_all(&firefox_dir).unwrap();
        std::fs::write(firefox_dir.join("firefox.exe"), b"stub").unwrap();

        // 指纹模式：Camoucat/Firefox 持久化 fp-* 目录，跨运行复用，清理时绝不删除
        let fingerprint = backend
            .create_environment(CreateEnvironmentInput {
                name: "Camoucat 指纹".to_string(),
                mode: EnvironmentMode::Fingerprint,
                browser_kind: BrowserKind::Firefox,
                browser_path: None,
                cdp_endpoint: None,
                window_mode: WindowMode::Headless,
                enabled: true,
                is_default: true,
            })
            .unwrap();
        let snap_a = backend.prepare_run(Some(&fingerprint.id)).unwrap();
        let snap_b = backend.prepare_run(Some(&fingerprint.id)).unwrap();
        assert_eq!(snap_a.profile_dir, snap_b.profile_dir);
        assert!(Path::new(&snap_a.profile_dir)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("fp-"));
        assert_eq!(snap_a.browser_kind, BrowserKind::Firefox);
        assert_eq!(snap_a.mode, EnvironmentMode::Fingerprint);
        assert!(snap_a.resolved_browser.executable.ends_with("camoucat.exe"));
        assert!(snap_a.launch_args.is_empty());
        let plan = backend.launch_plan_from_snapshot(&snap_a.snapshot_id).unwrap();
        assert!(plan.executable.ends_with("camoucat.exe"));
        assert!(!backend.cleanup_snapshot_profile(&snap_a.snapshot_id).unwrap());
        assert!(Path::new(&snap_a.profile_dir).is_dir());

        // Firefox 运行环境：每次运行新建 run-*，可清理
        let firefox = backend
            .create_environment(CreateEnvironmentInput {
                name: "Firefox 隔离".to_string(),
                mode: EnvironmentMode::Firefox,
                browser_kind: BrowserKind::Firefox,
                browser_path: None,
                cdp_endpoint: None,
                window_mode: WindowMode::Headless,
                enabled: true,
                is_default: false,
            })
            .unwrap();
        let snap_fx = backend.prepare_run(Some(&firefox.id)).unwrap();
        assert_eq!(snap_fx.mode, EnvironmentMode::Firefox);
        assert!(snap_fx
            .profile_dir
            .split(['/', '\\'])
            .last()
            .unwrap()
            .starts_with("run-"));
        assert!(snap_fx.resolved_browser.executable.ends_with("firefox.exe"));
        assert!(snap_fx.launch_args.is_empty());
        assert!(backend.cleanup_snapshot_profile(&snap_fx.snapshot_id).unwrap());
        assert!(!Path::new(&snap_fx.profile_dir).exists());

        // Firefox/Camoucat 不接受 Chromium 或自定义 browser_path
        assert!(backend
            .create_environment(CreateEnvironmentInput {
                name: "错误指纹 Chrome".to_string(),
                mode: EnvironmentMode::Fingerprint,
                browser_kind: BrowserKind::Chrome,
                browser_path: None,
                cdp_endpoint: None,
                window_mode: WindowMode::Headless,
                enabled: true,
                is_default: false,
            })
            .is_err());
        assert!(backend
            .create_environment(CreateEnvironmentInput {
                name: "错误 Firefox 路径".to_string(),
                mode: EnvironmentMode::Firefox,
                browser_kind: BrowserKind::Firefox,
                browser_path: Some(r"C:\tmp\firefox.exe".to_string()),
                cdp_endpoint: None,
                window_mode: WindowMode::Headless,
                enabled: true,
                is_default: false,
            })
            .is_err());

        // 接管模式：不创建 profile，不启动外部浏览器；仅接受本机回环 CDP 端点
        let bad = backend.create_environment(CreateEnvironmentInput {
            name: "远端 CDP".to_string(),
            mode: EnvironmentMode::Attach,
            browser_kind: BrowserKind::Chrome,
            browser_path: None,
            cdp_endpoint: Some("http://192.168.1.8:9222".to_string()),
            window_mode: WindowMode::Visible,
            enabled: true,
            is_default: false,
        });
        assert!(bad.is_err());

        let attach = backend
            .create_environment(CreateEnvironmentInput {
                name: "接管浏览器".to_string(),
                mode: EnvironmentMode::Attach,
                browser_kind: BrowserKind::Chrome,
                browser_path: None,
                cdp_endpoint: Some("http://localhost:9222/".to_string()),
                window_mode: WindowMode::Visible,
                enabled: true,
                is_default: false,
            })
            .unwrap();
        assert_eq!(attach.cdp_endpoint.as_deref(), Some("http://127.0.0.1:9222"));
        assert!(attach.browser_path.is_none());
        let snap = backend.prepare_run(Some(&attach.id)).unwrap();
        assert_eq!(snap.mode, EnvironmentMode::Attach);
        assert!(snap.profile_dir.is_empty());
        assert!(snap.launch_args.is_empty());
        let plan = backend.launch_plan_from_snapshot(&snap.snapshot_id).unwrap();
        assert_eq!(plan.executable, "http://127.0.0.1:9222");
        assert_eq!(plan.cdp_endpoint.as_deref(), Some("http://127.0.0.1:9222"));
        assert!(!backend.cleanup_snapshot_profile(&snap.snapshot_id).unwrap());
    }
}