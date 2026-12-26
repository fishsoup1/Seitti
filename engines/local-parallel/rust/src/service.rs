use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::sync::{Arc, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::backend::{AdapterBackend, Phase3Backend, StartRunParams};
use crate::config::{
    guard_ledger_path, validate_demo_root, ConfigEnvelope, ConfigStore, DemoConfig,
    PHASE4_CONTRACT_VERSION, MAX_BROWSER_CONCURRENCY, MAX_DEMO_URLS, MAX_HTTP_CONCURRENCY,
};
use crate::error::{err, PhaseError, PhaseResult};
use crate::memory::{wall_clock_ms, MemorySampler, WindowsMemorySampler};
use crate::memory_policy::{
    level_label, MemorySample, PressureController, PressurePolicy, PressureStep, LEVEL_NORMAL,
};
use crate::progress::RunProgress;
use crate::r3_runtime::{
    cleanup_binding_profile, prepare_runtime_binding, RuntimeBinding,
};
use crate::spec::{
    acceleration_policy, build_frozen_plan, plan_profile_json, resolve_effective_policy,
    validate_start_request, EffectiveSpec, StartDemoRequest, WorkerKind,
    DEFAULT_SITE_IN_FLIGHT, DEFAULT_SITE_INTERVAL_MS,
};

pub const PHASE4_IPC_COMMANDS: &[&str] = &[
    "local_parallel_demo_state",
    "local_parallel_demo_set_config",
    "local_parallel_demo_rollback_config",
    "local_parallel_demo_reset_config",
    "local_parallel_demo_start",
    "local_parallel_demo_pause",
    "local_parallel_demo_resume",
    "local_parallel_demo_stop",
    "local_parallel_demo_stop_acceleration",
    "local_parallel_demo_resolve_block",
    "local_parallel_demo_output",
];

#[derive(Debug, Clone)]
pub struct RuntimePaths {
    pub python_exe: PathBuf,
    pub browser_worker_script: PathBuf,
    pub http_worker_script: PathBuf,
}

impl RuntimePaths {
    pub fn from_project_root(root: &Path) -> Self {
        let python_exe = if cfg!(windows) {
            root.join(".venv").join("Scripts").join("python.exe")
        } else {
            root.join(".venv").join("bin").join("python")
        };
        Self {
            python_exe,
            browser_worker_script: root.join("engines").join("playwright").join("python").join("worker_entry.py"),
            http_worker_script: root.join("engines").join("scrapy").join("python").join("worker_entry.py"),
        }
    }

    pub fn worker_script(&self, kind: WorkerKind) -> PathBuf {
        match kind {
            WorkerKind::Browser => self.browser_worker_script.clone(),
            WorkerKind::Http => self.http_worker_script.clone(),
        }
    }

    pub fn validate(&self, kind: WorkerKind) -> PhaseResult<()> {
        if !self.python_exe.is_file() {
            return err(
                "runtime_not_ready",
                format!(
                    "fixed local Python runtime is missing: {}",
                    self.python_exe.display()
                ),
            );
        }
        let script = self.worker_script(kind);
        if !script.is_file() {
            return err(
                "runtime_not_ready",
                format!(
                    "fixed {} worker entrypoint is missing: {}",
                    kind.as_str(),
                    script.display()
                ),
            );
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct ServiceTuning {
    pub idle_timeout_ms: u64,
    pub shutdown_grace_ms: u64,
    pub stale_worker_ms: i64,
    pub sample_interval_ms: u64,
    pub control_wait_ms: u64,
    pub pressure_policy: PressurePolicy,
    /// Test-only mode. The production host never enables manual memory control.
    pub manual_memory: bool,
}

impl Default for ServiceTuning {
    fn default() -> Self {
        Self {
            idle_timeout_ms: 15_000,
            shutdown_grace_ms: 2_000,
            stale_worker_ms: 15_000,
            sample_interval_ms: 750,
            control_wait_ms: 8_000,
            pressure_policy: PressurePolicy::default(),
            manual_memory: false,
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct PressureEvent {
    pub ts_ms: i64,
    pub previous_level: u8,
    pub level: u8,
    pub level_label: String,
    pub recommendation: u32,
    pub load_percent: u8,
    pub avail_phys_mb: u64,
    pub reason: String,
}

#[derive(Debug)]
struct MemoryView {
    controller: PressureController,
    run_id: Option<String>,
    latest_sample: Option<MemorySample>,
    pressure_level: u8,
    recommendation: u32,
    last_applied_recommendation: Option<u32>,
    apply_error: Option<PhaseError>,
    sample_error: Option<PhaseError>,
    degraded: bool,
    events: Vec<PressureEvent>,
}

impl MemoryView {
    fn new(configured_concurrency: u32, policy: PressurePolicy, run_id: Option<String>) -> PhaseResult<Self> {
        let controller = PressureController::new(policy, configured_concurrency)?;
        let recommendation = controller.recommendation();
        Ok(Self {
            controller,
            run_id,
            latest_sample: None,
            pressure_level: LEVEL_NORMAL,
            recommendation,
            last_applied_recommendation: None,
            apply_error: None,
            sample_error: None,
            degraded: false,
            events: Vec::new(),
        })
    }

    fn apply_sample(&mut self, sample: MemorySample) -> PressureStep {
        let step = self.controller.step(&sample);
        self.pressure_level = step.level;
        self.recommendation = step.recommendation;
        self.latest_sample = Some(sample);
        self.sample_error = None;
        self.degraded = false;
        if step.changed || step.level_changed {
            if let Some(latest) = self.latest_sample.as_ref() {
                self.events.push(PressureEvent {
                    ts_ms: latest.sampled_at_ms,
                    previous_level: step.previous_level,
                    level: step.level,
                    level_label: level_label(step.level).to_string(),
                    recommendation: step.recommendation,
                    load_percent: latest.memory_load_percent,
                    avail_phys_mb: latest.avail_phys_mb,
                    reason: step.reason.clone(),
                });
                if self.events.len() > 64 {
                    let overflow = self.events.len() - 64;
                    self.events.drain(0..overflow);
                }
            }
        }
        step
    }

    fn apply_sensor_error(&mut self, error: PhaseError) -> bool {
        self.sample_error = Some(error);
        self.degraded = true;
        let fallback = self.controller.configured_concurrency().min(1).max(1);
        let changed = self.recommendation != fallback;
        self.recommendation = fallback;
        changed
    }

    fn to_json(&self) -> Value {
        let error = self
            .sample_error
            .as_ref()
            .or(self.apply_error.as_ref())
            .map(|error| json!({"code": error.code, "message": error.message}));
        json!({
            "run_id": self.run_id,
            "configured_concurrency": self.controller.configured_concurrency(),
            "pressure_level": self.pressure_level,
            "level_label": level_label(self.pressure_level),
            "recommendation": self.recommendation,
            "latest_sample": self.latest_sample,
            "events": self.events,
            "last_applied_recommendation": self.last_applied_recommendation,
            "degraded": self.degraded,
            "error": error,
        })
    }

    fn disabled_json() -> Value {
        json!({
            "run_id": null,
            "configured_concurrency": null,
            "pressure_level": null,
            "level_label": "未启用",
            "recommendation": null,
            "latest_sample": null,
            "events": [],
            "last_applied_recommendation": null,
            "degraded": false,
            "error": null,
        })
    }
}

#[derive(Debug, Clone)]
struct RunDescriptor {
    run_id: String,
    kind: WorkerKind,
    urls: Vec<String>,
    site_key: String,
    requested_concurrency: u32,
    effective_concurrency: u32,
    min_interval_ms: u64,
    explicit_site_quota: bool,
    cross_task_applied: bool,
    acceleration_declared: bool,
    started_at_ms: i64,
    finished_at_ms: Option<i64>,
    db_path: PathBuf,
    last_summary: Option<Value>,
    last_error: Option<PhaseError>,
    runtime_binding: Option<RuntimeBinding>,
    runtime_profile_cleaned: bool,
}

struct ActiveRun {
    descriptor: RunDescriptor,
    run_handle: JoinHandle<()>,
    done_rx: Receiver<PhaseResult<Value>>,
    monitor_stop: Arc<AtomicBool>,
    monitor_handle: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct Inner {
    active: Option<ActiveRun>,
    last: Option<RunDescriptor>,
    last_error: Option<PhaseError>,
}

pub struct Phase4Service {
    store: ConfigStore,
    ledger_path: PathBuf,
    paths: RuntimePaths,
    backend: Arc<dyn AdapterBackend>,
    sampler: Arc<dyn MemorySampler>,
    tuning: ServiceTuning,
    runtime_root: RwLock<Option<PathBuf>>,
    inner: Mutex<Inner>,
    memory: Arc<Mutex<MemoryView>>,
    seq: AtomicU64,
}

impl Phase4Service {
    pub fn new(
        root: PathBuf,
        paths: RuntimePaths,
        backend: Arc<dyn AdapterBackend>,
        sampler: Arc<dyn MemorySampler>,
        tuning: ServiceTuning,
    ) -> PhaseResult<Self> {
        validate_demo_root(&root)?;
        let store = ConfigStore::new(root);
        let ledger_path = store.ledger_path();
        guard_ledger_path(store.root(), &ledger_path)?;
        let memory = MemoryView::new(
            MAX_BROWSER_CONCURRENCY,
            tuning.pressure_policy.clone(),
            None,
        )?;
        Ok(Self {
            store,
            ledger_path,
            paths,
            backend,
            sampler,
            tuning,
            runtime_root: RwLock::new(None),
            inner: Mutex::new(Inner::default()),
            memory: Arc::new(Mutex::new(memory)),
            seq: AtomicU64::new(1),
        })
    }

    /// Inject the shared R2/R1 app data root used for `runtime-environments/`.
    /// Only the additive R3 browser path opens this store; HTTP and legacy runs
    /// never require or create it.
    pub fn with_runtime_data_root(self, runtime_root: PathBuf) -> Self {
        *self
            .runtime_root
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(runtime_root);
        self
    }

    /// Fallible late initialization from the native app handle-derived data
    /// root on authorized browser start/resume. Never guesses a platform path;
    /// an already-fixed root must match exactly or startup is refused.
    pub fn set_runtime_data_root(&self, runtime_root: PathBuf) -> PhaseResult<()> {
        let mut guard = self
            .runtime_root
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(existing) = guard.as_ref() {
            if existing == &runtime_root {
                return Ok(());
            }
            return Err(PhaseError::new(
                "runtime_root_mismatch",
                "运行环境存储根目录已固定为应用数据目录，拒绝切换到其他位置",
            ));
        }
        *guard = Some(runtime_root);
        Ok(())
    }

    pub fn runtime_root_snapshot(&self) -> Option<PathBuf> {
        self.runtime_root
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Kind of the run that resume would operate on (active or last). Used by
    /// the Tauri command to require the trusted local main webview before any
    /// browser resume mutation; HTTP runs keep their existing behavior.
    pub fn resumable_worker_kind(&self) -> Option<WorkerKind> {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner
            .active
            .as_ref()
            .map(|active| active.descriptor.kind)
            .or_else(|| inner.last.as_ref().map(|descriptor| descriptor.kind))
    }

    pub fn with_defaults(root: PathBuf, paths: RuntimePaths) -> PhaseResult<Self> {
        Self::new(
            root,
            paths,
            Arc::new(Phase3Backend),
            Arc::new(WindowsMemorySampler),
            ServiceTuning::default(),
        )
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_memory(&self) -> std::sync::MutexGuard<'_, MemoryView> {
        self.memory.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn config_payload(envelope: &ConfigEnvelope) -> Value {
        json!({
            "enabled": envelope.current.enabled,
            "browser_concurrency": envelope.current.browser_concurrency,
            "http_concurrency": envelope.current.http_concurrency,
            "revision": envelope.revision,
            "can_rollback": envelope.previous.is_some(),
            "previous": envelope.previous,
        })
    }

    fn feature_payload(envelope: &ConfigEnvelope) -> Value {
        json!({
            "contract_version": PHASE4_CONTRACT_VERSION,
            "name": "本地并行采集（受控 Demo）",
            "default_enabled": false,
            "enabled": envelope.current.enabled,
            "config": Self::config_payload(envelope),
            "limits": {
                "browser_max_concurrency": MAX_BROWSER_CONCURRENCY,
                "http_max_concurrency": MAX_HTTP_CONCURRENCY,
                "max_urls": MAX_DEMO_URLS,
                "default_site_in_flight": DEFAULT_SITE_IN_FLIGHT,
                "default_site_min_interval_ms": DEFAULT_SITE_INTERVAL_MS,
            },
        })
    }

    fn disabled_state(&self, envelope: &ConfigEnvelope, inner: &Inner) -> Value {
        json!({
            "feature": Self::feature_payload(envelope),
            "run": null,
            "memory": MemoryView::disabled_json(),
            "last_error": inner.last_error,
            "isolation": {
                "isolated_demo_ledger": true,
                "ledger_kind": "explicit_temp_demo_ledger",
                "original_user_database_opened": false,
                "adapter_branch": "disabled_zero_calls",
            },
        })
    }

    fn record_error(&self, error: &PhaseError) {
        self.lock_inner().last_error = Some(error.clone());
    }

    fn new_run_id(&self) -> String {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        format!("p4-{}-{}-{seq}", wall_clock_ms(), std::process::id())
    }

    fn cleanup_descriptor_profile(&self, descriptor: &mut RunDescriptor) {
        if descriptor.runtime_profile_cleaned {
            return;
        }
        let Some(binding) = descriptor.runtime_binding.as_ref() else {
            return;
        };
        let runtime_root = self.runtime_root_snapshot();
        let Some(root) = runtime_root.as_ref() else {
            return;
        };
        let _ = cleanup_binding_profile(root, binding);
        descriptor.runtime_profile_cleaned = true;
    }

    fn refresh_completed_locked(&self, inner: &mut Inner) -> PhaseResult<()> {
        let done = {
            let Some(active) = inner.active.as_ref() else {
                return Ok(());
            };
            match active.done_rx.try_recv() {
                Ok(result) => Some(result),
                Err(TryRecvError::Empty) => None,
                Err(TryRecvError::Disconnected) => Some(Err(PhaseError::new(
                    "worker_thread_lost",
                    "the local demo worker thread ended without reporting a result",
                ))),
            }
        };
        let Some(result) = done else {
            return Ok(());
        };
        let active = inner
            .active
            .take()
            .expect("active run was observed immediately above");
        active.monitor_stop.store(true, Ordering::SeqCst);
        if let Some(handle) = active.monitor_handle {
            let _ = handle.join();
        }
        let _ = active.run_handle.join();
        let mut descriptor = active.descriptor;
        descriptor.finished_at_ms = Some(wall_clock_ms());
        let failed = result.is_err();
        match result {
            Ok(summary) => {
                descriptor.last_summary = Some(summary);
                descriptor.last_error = None;
            }
            Err(error) => {
                descriptor.last_error = Some(error.clone());
                inner.last_error = Some(error);
            }
        }
        // Clean the app-owned per-run profile only after a terminal run or a
        // failed start/worker thread; paused/blocked/worker_exited runs keep it
        // so the supported resume path reuses the same immutable snapshot.
        let terminal = failed
            || self
                .backend
                .status(&descriptor.db_path, &descriptor.run_id)
                .ok()
                .and_then(|status| {
                    status
                        .get("status")
                        .and_then(Value::as_str)
                        .map(|text| matches!(text, "completed" | "completed_with_failures" | "cancelled"))
                })
                .unwrap_or(false);
        if terminal {
            self.cleanup_descriptor_profile(&mut descriptor);
        }
        inner.last = Some(descriptor);
        Ok(())
    }

    fn refresh_completed(&self) -> PhaseResult<()> {
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)
    }

    fn configure_memory_for_run(
        &self,
        run_id: &str,
        effective_concurrency: u32,
    ) -> PhaseResult<()> {
        let mut view = MemoryView::new(
            effective_concurrency,
            self.tuning.pressure_policy.clone(),
            Some(run_id.to_string()),
        )?;
        view.last_applied_recommendation = Some(effective_concurrency);
        *self.lock_memory() = view;
        Ok(())
    }

    fn start_worker_and_monitor(
        &self,
        descriptor: RunDescriptor,
        demo_fault: Option<String>,
    ) -> PhaseResult<ActiveRun> {
        let worker_script = self.paths.worker_script(descriptor.kind);
        let runtime_binding = match descriptor.runtime_binding.clone() {
            Some(binding) => {
                let Some(root) = self.runtime_root_snapshot() else {
                    return err(
                        "runtime_root_unavailable",
                        "运行环境存储根目录未配置，无法启动已绑定运行环境的浏览器任务",
                    );
                };
                Some((root, binding))
            }
            None => None,
        };
        let params = StartRunParams {
            db_path: descriptor.db_path.clone(),
            run_id: descriptor.run_id.clone(),
            worker_kind: descriptor.kind,
            python_exe: self.paths.python_exe.clone(),
            worker_script,
            idle_timeout_ms: self.tuning.idle_timeout_ms,
            shutdown_grace_ms: self.tuning.shutdown_grace_ms,
            stale_worker_ms: self.tuning.stale_worker_ms,
            demo_fault,
            runtime_binding,
        };
        let backend = self.backend.clone();
        let run_id_for_thread = descriptor.run_id.clone();
        let (tx, done_rx) = mpsc::channel();
        let run_handle = thread::Builder::new()
            .name(format!("p4-run-{}", descriptor.run_id))
            .spawn(move || {
                let result = backend.start_run(params);
                let _ = tx.send(result);
            })
            .map_err(|error| {
                PhaseError::new(
                    "worker_thread_spawn_failed",
                    format!("cannot start local demo worker thread: {error}"),
                )
            })?;
        let monitor_stop = Arc::new(AtomicBool::new(false));
        let monitor_handle = if self.tuning.manual_memory {
            None
        } else {
            let stop = monitor_stop.clone();
            let backend = self.backend.clone();
            let sampler = self.sampler.clone();
            let memory = self.memory.clone();
            let interval_ms = self.tuning.sample_interval_ms.max(10);
            let db_path = descriptor.db_path.clone();
            match thread::Builder::new()
                .name(format!("p4-mem-{}", descriptor.run_id))
                .spawn(move || {
                    monitor_memory_loop(
                        backend,
                        sampler,
                        memory,
                        stop,
                        run_id_for_thread,
                        db_path,
                        interval_ms,
                    );
                }) {
                Ok(handle) => Some(handle),
                Err(error) => {
                    monitor_stop.store(true, Ordering::SeqCst);
                    let _ = self
                        .backend
                        .stop(&descriptor.db_path, &descriptor.run_id);
                    let _ = run_handle.join();
                    return err(
                        "memory_monitor_spawn_failed",
                        format!("cannot start memory monitor thread: {error}"),
                    );
                }
            }
        };
        Ok(ActiveRun {
            descriptor,
            run_handle,
            done_rx,
            monitor_stop,
            monitor_handle,
        })
    }

    fn site_policy_rows_with_default(
        &self,
        db_path: &Path,
        site_key: &str,
    ) -> PhaseResult<crate::spec::SitePolicyRows> {
        self.backend.site_policy_rows(db_path, site_key)
    }

    pub fn state(&self) -> PhaseResult<Value> {
        let envelope = self.store.load()?;
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        if !envelope.current.enabled {
            return Ok(self.disabled_state(&envelope, &inner));
        }
        let run_view = if let Some(active) = inner.active.as_ref() {
            Some(self.run_view_locked(&active.descriptor, true)?)
        } else if let Some(last) = inner.last.as_ref() {
            Some(self.run_view_locked(last, false)?)
        } else {
            None
        };
        let memory = self.lock_memory().to_json();
        Ok(json!({
            "feature": Self::feature_payload(&envelope),
            "run": run_view,
            "memory": memory,
            "last_error": inner.last_error,
            "isolation": {
                "isolated_demo_ledger": true,
                "ledger_kind": "explicit_temp_demo_ledger",
                "original_user_database_opened": false,
                "adapter_branch": "enabled_controlled_demo",
            },
        }))
    }

    fn run_view_locked(&self, descriptor: &RunDescriptor, active: bool) -> PhaseResult<Value> {
        let ledger = self
            .backend
            .status(&descriptor.db_path, &descriptor.run_id)?;
        let item_rows = self
            .backend
            .item_states(&descriptor.db_path, &descriptor.run_id)?;
        let progress = RunProgress::from_item_states(
            descriptor.urls.len() as u32,
            descriptor.effective_concurrency,
            &item_rows,
        );
        let status_text = ledger
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        let pause_requested = ledger
            .get("pause_requested")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let cancel_requested = ledger
            .get("cancel_requested")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let outcome = descriptor
            .last_summary
            .as_ref()
            .and_then(|summary| summary.get("outcome"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                if active {
                    Some(if cancel_requested {
                        "stopping".to_string()
                    } else if pause_requested {
                        "pausing".to_string()
                    } else {
                        "running".to_string()
                    })
                } else if let Some(error) = descriptor.last_error.as_ref() {
                    Some(format!("error:{}", error.code))
                } else {
                    None
                }
            });
        let module_state = if let Some(error) = descriptor.last_error.as_ref() {
            format!("error:{}", error.code)
        } else if active {
            if cancel_requested {
                "stopping".to_string()
            } else if pause_requested {
                "pausing".to_string()
            } else {
                "running".to_string()
            }
        } else if status_text == "blocked_needs_human" {
            "blocked".to_string()
        } else {
            match outcome.as_deref() {
                Some("paused") => "paused".to_string(),
                Some("cancelled") => "cancelled".to_string(),
                Some("memory_pressure_drained") => "drained".to_string(),
                Some("completed") => "completed".to_string(),
                Some("completed_with_failures") => "completed_with_failures".to_string(),
                Some("worker_exited") => "worker_exited".to_string(),
                Some(other) if other.starts_with("error:") => other.to_string(),
                Some(other) => other.to_string(),
                None => "idle".to_string(),
            }
        };
        let acceleration = ledger.get("acceleration").cloned().unwrap_or(Value::Null);
        let acceleration_active = acceleration
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let last_error = descriptor
            .last_error
            .as_ref()
            .map(|error| format!("{}: {}", error.code, error.message));
        Ok(json!({
            "run_id": descriptor.run_id,
            "active": active,
            "module_state": module_state,
            "outcome": outcome,
            "worker_kind": descriptor.kind.as_str(),
            "site_key": descriptor.site_key,
            "url_count": descriptor.urls.len(),
            "requested_concurrency": descriptor.requested_concurrency,
            "effective_concurrency": descriptor.effective_concurrency,
            "shard_count": descriptor.effective_concurrency,
            "min_interval_ms": descriptor.min_interval_ms,
            "explicit_site_quota": descriptor.explicit_site_quota,
            "cross_task_applied": descriptor.cross_task_applied,
            "acceleration_declared": descriptor.acceleration_declared,
            "acceleration_active": acceleration_active,
            "acceleration": acceleration,
            "status": status_text,
            "pause_requested": pause_requested,
            "cancel_requested": cancel_requested,
            "counts": ledger.get("counts").cloned().unwrap_or(Value::Null),
            "raw_result_count": ledger.get("raw_result_count").cloned().unwrap_or(Value::Null),
            "output_row_count": ledger.get("output_row_count").cloned().unwrap_or(Value::Null),
            "queue": progress.queue,
            "shards": progress.shards,
            "resource": {
                "leases_active": ledger.get("resource_leases_active").cloned().unwrap_or(Value::Null),
                "requests_total": ledger.get("resource_requests_total").cloned().unwrap_or(Value::Null),
                "requests_released": ledger.get("resource_requests_released").cloned().unwrap_or(Value::Null),
            },
            "worker": ledger.get("worker").cloned().unwrap_or(Value::Null),
            "site_blocks": ledger.get("site_blocks").cloned().unwrap_or(Value::Array(Vec::new())),
            "ledger_memory_recommendation": ledger.get("memory_recommendation").cloned().unwrap_or(Value::Null),
            "ledger_memory_source": ledger.get("memory_source").cloned().unwrap_or(Value::Null),
            "ledger_last_error": ledger.get("last_error").cloned().unwrap_or(Value::Null),
            "started_at_ms": descriptor.started_at_ms,
            "finished_at_ms": descriptor.finished_at_ms,
            "last_error": last_error,
            "runtime": descriptor.runtime_binding.as_ref(),
            "runtime_profile_cleaned": descriptor.runtime_profile_cleaned,
        }))
    }

    pub fn set_config(&self, next: DemoConfig) -> PhaseResult<Value> {
        next.validate()?;
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        if inner.active.is_some() {
            let error = PhaseError::new(
                "run_active",
                "stop the active local demo run before changing module configuration",
            );
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        match self.store.save_next(next) {
            Ok(envelope) => {
                inner.last_error = None;
                Ok(Self::config_payload(&envelope))
            }
            Err(error) => {
                inner.last_error = Some(error.clone());
                Err(error)
            }
        }
    }

    pub fn rollback_config(&self) -> PhaseResult<Value> {
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        if inner.active.is_some() {
            let error = PhaseError::new(
                "run_active",
                "stop the active local demo run before rolling back configuration",
            );
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        match self.store.rollback() {
            Ok(envelope) => {
                inner.last_error = None;
                Ok(Self::config_payload(&envelope))
            }
            Err(error) => {
                inner.last_error = Some(error.clone());
                Err(error)
            }
        }
    }

    pub fn reset_config(&self) -> PhaseResult<Value> {
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        if inner.active.is_some() {
            let error = PhaseError::new(
                "run_active",
                "stop the active local demo run before resetting configuration",
            );
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        match self.store.reset_default() {
            Ok(envelope) => {
                inner.last_error = None;
                Ok(Self::config_payload(&envelope))
            }
            Err(error) => {
                inner.last_error = Some(error.clone());
                Err(error)
            }
        }
    }

    pub fn start(&self, request: StartDemoRequest) -> PhaseResult<Value> {
        self.start_internal(request, None)
    }

    /// Internal test hook for ACK/crash recovery acceptance. Not part of IPC.
    pub fn start_with_demo_fault(
        &self,
        request: StartDemoRequest,
        demo_fault: &str,
    ) -> PhaseResult<Value> {
        if !matches!(
            demo_fault,
            "before_commit" | "after_commit_before_ack" | "duplicate_commit_after_ack"
        ) {
            return err("invalid_demo_fault", "unsupported local demo fault value");
        }
        self.start_internal(request, Some(demo_fault.to_string()))
    }

    fn start_internal(
        &self,
        request: StartDemoRequest,
        demo_fault: Option<String>,
    ) -> PhaseResult<Value> {
        let envelope = self.store.load()?;
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        if !envelope.current.enabled {
            let error = PhaseError::new(
                "feature_disabled",
                "本地并行采集（受控 Demo）默认关闭；请先在设置中明确开启",
            );
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        if inner.active.is_some() {
            let error = PhaseError::new(
                "run_active",
                "a local demo run is already active; pause or stop it first",
            );
            inner.last_error = Some(error.clone());
            return Err(error);
        }

        let spec = match validate_start_request(request, &envelope.current) {
            Ok(spec) => spec,
            Err(error) => {
                inner.last_error = Some(error.clone());
                return Err(error);
            }
        };
        if let Err(error) = self.paths.validate(spec.kind) {
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        if let Err(error) = guard_ledger_path(self.store.root(), &self.ledger_path) {
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        // R3: prepare/revalidate the selected or default runtime environment and
        // its immutable run snapshot BEFORE any durable ledger/site/run work.
        // Any failure blocks clearly and never falls back to another browser.
        let runtime_binding = match (&spec.kind, &spec.runtime_selection) {
            (WorkerKind::Browser, Some(selection)) => {
                let runtime_root = self.runtime_root_snapshot();
        let Some(root) = runtime_root.as_ref() else {
                    let error = PhaseError::new(
                        "runtime_root_unavailable",
                        "运行环境存储根目录未配置，无法启动浏览器运行环境",
                    );
                    inner.last_error = Some(error.clone());
                    return Err(error);
                };
                match prepare_runtime_binding(root, selection) {
                    Ok(binding) => Some(binding),
                    Err(error) => {
                        inner.last_error = Some(error.clone());
                        return Err(error);
                    }
                }
            }
            _ => None,
        };
        let runtime_root_for_cleanup = self.runtime_root_snapshot();
        let cleanup_runtime_binding = |binding: &Option<RuntimeBinding>| {
            if let (Some(root), Some(binding)) = (runtime_root_for_cleanup.as_ref(), binding.as_ref()) {
                let _ = cleanup_binding_profile(root, binding);
            }
        };
        let prepared = (|| -> PhaseResult<EffectiveSpec> {
            if let Some(auth) = &spec.site_authorization {
                self.backend.authorize_site(
                    &self.ledger_path,
                    &spec.site_key,
                    auth.max_in_flight,
                    auth.min_interval_ms,
                    auth.owned_local_demo,
                )?;
            }
            let rows = self.site_policy_rows_with_default(&self.ledger_path, &spec.site_key)?;
            let decision = resolve_effective_policy(
                &spec.site_key,
                spec.requested_concurrency,
                &rows,
                acceleration_policy(&spec),
            )?;
            Ok(EffectiveSpec::from_policy(&decision))
        })();
        let effective = match prepared {
            Ok(prepared) => prepared,
            Err(error) => {
                cleanup_runtime_binding(&runtime_binding);
                inner.last_error = Some(error.clone());
                return Err(error);
            }
        };
        let plan = match build_frozen_plan(&spec) {
            Ok(plan) => plan,
            Err(error) => {
                cleanup_runtime_binding(&runtime_binding);
                inner.last_error = Some(error.clone());
                return Err(error);
            }
        };
        let run_id = self.new_run_id();
        let created = match self
            .backend
            .create_run(&self.ledger_path, &plan, &run_id, spec.kind)
        {
            Ok(created) => created,
            Err(error) => {
                cleanup_runtime_binding(&runtime_binding);
                inner.last_error = Some(error.clone());
                return Err(error);
            }
        };
        if let Err(error) = self.backend.set_memory_recommendation(
            &self.ledger_path,
            &run_id,
            effective.effective_concurrency,
            "phase4_initial",
        ) {
            cleanup_runtime_binding(&runtime_binding);
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        if let Err(error) =
            self.configure_memory_for_run(&run_id, effective.effective_concurrency)
        {
            cleanup_runtime_binding(&runtime_binding);
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        let previous_runtime = inner
            .last
            .as_ref()
            .and_then(|descriptor| descriptor.runtime_binding.clone());
        let descriptor = RunDescriptor {
            run_id: run_id.clone(),
            kind: spec.kind,
            urls: spec.urls.clone(),
            site_key: spec.site_key.clone(),
            requested_concurrency: spec.requested_concurrency,
            effective_concurrency: effective.effective_concurrency,
            min_interval_ms: effective.min_interval_ms,
            explicit_site_quota: effective.explicit_site_quota,
            cross_task_applied: effective.cross_task_applied,
            acceleration_declared: effective.acceleration_active,
            started_at_ms: wall_clock_ms(),
            finished_at_ms: None,
            db_path: self.ledger_path.clone(),
            last_summary: None,
            last_error: None,
            runtime_binding: runtime_binding.clone(),
            runtime_profile_cleaned: false,
        };
        match self.start_worker_and_monitor(descriptor.clone(), demo_fault) {
            Ok(active) => {
                // A new run supersedes the previous in-memory resumable binding;
                // clean that old app-owned profile so it cannot linger.
                let runtime_root_for_previous = self.runtime_root_snapshot();
            if let (Some(root), Some(previous)) = (runtime_root_for_previous.as_ref(), previous_runtime) {
                    if runtime_binding
                        .as_ref()
                        .map(|current| current.snapshot_id != previous.snapshot_id)
                        .unwrap_or(true)
                    {
                        let _ = cleanup_binding_profile(root, &previous);
                    }
                }
                inner.active = Some(active);
                inner.last = None;
                inner.last_error = None;
                Ok(json!({
                    "run_id": run_id,
                    "accepted": true,
                    "created": created,
                    "runtime": runtime_binding.clone(),
                    "effective": {
                        "requested_concurrency": descriptor.requested_concurrency,
                        "effective_concurrency": descriptor.effective_concurrency,
                        "shard_count": descriptor.effective_concurrency,
                        "min_interval_ms": descriptor.min_interval_ms,
                        "explicit_site_quota": descriptor.explicit_site_quota,
                        "cross_task_applied": descriptor.cross_task_applied,
                        "acceleration_active": descriptor.acceleration_declared,
                    },
                    "profile": plan_profile_json(&spec, &effective),
                }))
            }
            Err(error) => {
                cleanup_runtime_binding(&runtime_binding);
                inner.last_error = Some(error.clone());
                Err(error)
            }
        }
    }

    pub fn pause(&self) -> PhaseResult<Value> {
        let envelope = self.store.load()?;
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        if !envelope.current.enabled {
            let error = PhaseError::new("feature_disabled", "module is disabled");
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        let Some(active) = inner.active.as_ref() else {
            let error = PhaseError::new("no_active_run", "no active local demo run to pause");
            inner.last_error = Some(error.clone());
            return Err(error);
        };
        let result = self
            .backend
            .pause(&active.descriptor.db_path, &active.descriptor.run_id);
        match result {
            Ok(result) => Ok(result),
            Err(error) => {
                inner.last_error = Some(error.clone());
                Err(error)
            }
        }
    }

    pub fn resume(&self) -> PhaseResult<Value> {
        let envelope = self.store.load()?;
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        if !envelope.current.enabled {
            let error = PhaseError::new("feature_disabled", "module is disabled");
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        if inner.active.is_some() {
            let error = PhaseError::new(
                "run_active",
                "a local demo run is already active; pause or stop it first",
            );
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        let Some(previous_descriptor) = inner.last.clone() else {
            let error = PhaseError::new("no_run_to_resume", "no previous local demo run to resume");
            inner.last_error = Some(error.clone());
            return Err(error);
        };
        if let Err(error) = self.paths.validate(previous_descriptor.kind) {
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        // R3: revalidate the immutable snapshot bound to this run BEFORE any
        // ledger mutation or worker spawn. The current default environment and
        // later settings edits are never consulted; missing/rejected browsers
        // block clearly instead of switching to another runtime.
        if let Some(binding) = previous_descriptor.runtime_binding.as_ref() {
            let runtime_root = self.runtime_root_snapshot();
        let Some(root) = runtime_root.as_ref() else {
                let error = PhaseError::new(
                    "runtime_root_unavailable",
                    "运行环境存储根目录未配置，无法恢复已绑定运行环境的浏览器任务",
                );
                inner.last_error = Some(error.clone());
                return Err(error);
            };
            if let Err(error) = crate::r3_runtime::build_launch_spec(root, binding) {
                inner.last_error = Some(error.clone());
                return Err(error);
            }
        }
        let ledger_status = match self
            .backend
            .status(&previous_descriptor.db_path, &previous_descriptor.run_id)
        {
            Ok(status) => status,
            Err(error) => {
                inner.last_error = Some(error.clone());
                return Err(error);
            }
        };
        let status_text = ledger_status
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("");
        let pending_count = ledger_status
            .get("counts")
            .and_then(|counts| counts.get("pending"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let needs_resume_transition = match status_text {
            "paused" | "blocked_needs_human" => true,
            "ready" if pending_count > 0 => false,
            other => {
                let error = PhaseError::new(
                    "run_not_resumable",
                    format!("local demo run status '{other}' cannot be resumed"),
                );
                inner.last_error = Some(error.clone());
                return Err(error);
            }
        };
        if needs_resume_transition {
            if let Err(error) = self
                .backend
                .resume(&previous_descriptor.db_path, &previous_descriptor.run_id)
            {
                inner.last_error = Some(error.clone());
                return Err(error);
            }
        }
        if let Err(error) = self.backend.set_memory_recommendation(
            &previous_descriptor.db_path,
            &previous_descriptor.run_id,
            previous_descriptor.effective_concurrency,
            "phase4_resume",
        ) {
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        if let Err(error) = self.configure_memory_for_run(
            &previous_descriptor.run_id,
            previous_descriptor.effective_concurrency,
        ) {
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        let mut descriptor = previous_descriptor.clone();
        descriptor.started_at_ms = wall_clock_ms();
        descriptor.finished_at_ms = None;
        descriptor.last_summary = None;
        descriptor.last_error = None;
        match self.start_worker_and_monitor(descriptor.clone(), None) {
            Ok(active) => {
                inner.active = Some(active);
                inner.last = None;
                inner.last_error = None;
                Ok(json!({
                    "run_id": descriptor.run_id,
                    "resumed": true,
                    "runtime": descriptor.runtime_binding.as_ref(),
                    "effective": {
                        "requested_concurrency": descriptor.requested_concurrency,
                        "effective_concurrency": descriptor.effective_concurrency,
                        "shard_count": descriptor.effective_concurrency,
                        "min_interval_ms": descriptor.min_interval_ms,
                    }
                }))
            }
            Err(error) => {
                inner.last = Some(previous_descriptor);
                inner.last_error = Some(error.clone());
                Err(error)
            }
        }
    }

    pub fn stop(&self) -> PhaseResult<Value> {
        let envelope = self.store.load()?;
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        if !envelope.current.enabled {
            let error = PhaseError::new("feature_disabled", "module is disabled");
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        let Some(active) = inner.active.as_ref() else {
            let error = PhaseError::new("no_active_run", "no active local demo run to stop");
            inner.last_error = Some(error.clone());
            return Err(error);
        };
        if let Err(error) = self
            .backend
            .stop(&active.descriptor.db_path, &active.descriptor.run_id)
        {
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        drop(inner);

        let deadline = Instant::now() + Duration::from_millis(self.tuning.control_wait_ms.max(100));
        loop {
            self.refresh_completed()?;
            let still_active = self.lock_inner().active.is_some();
            if !still_active || Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        self.state()
    }

    pub fn stop_acceleration(&self) -> PhaseResult<Value> {
        let envelope = self.store.load()?;
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        if !envelope.current.enabled {
            let error = PhaseError::new("feature_disabled", "module is disabled");
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        let target = inner
            .active
            .as_ref()
            .map(|active| {
                (
                    active.descriptor.db_path.clone(),
                    active.descriptor.run_id.clone(),
                )
            })
            .or_else(|| {
                inner
                    .last
                    .as_ref()
                    .map(|last| (last.db_path.clone(), last.run_id.clone()))
            });
        let Some((db_path, run_id)) = target else {
            let error = PhaseError::new(
                "no_run",
                "no local demo run is available for stopping acceleration",
            );
            inner.last_error = Some(error.clone());
            return Err(error);
        };
        match self.backend.stop_acceleration(&db_path, &run_id) {
            Ok(result) => Ok(result),
            Err(error) => {
                inner.last_error = Some(error.clone());
                Err(error)
            }
        }
    }

    pub fn resolve_block(&self, note: &str) -> PhaseResult<Value> {
        let trimmed = note.trim();
        if trimmed.is_empty() || trimmed.chars().count() > 500 || trimmed.chars().any(char::is_control)
        {
            let error = PhaseError::new(
                "invalid_review_note",
                "人工复核备注必须为 1..500 个可打印字符",
            );
            self.record_error(&error);
            return Err(error);
        }
        let envelope = self.store.load()?;
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        if !envelope.current.enabled {
            let error = PhaseError::new("feature_disabled", "module is disabled");
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        let target = inner
            .active
            .as_ref()
            .map(|active| {
                (
                    active.descriptor.db_path.clone(),
                    active.descriptor.site_key.clone(),
                )
            })
            .or_else(|| {
                inner
                    .last
                    .as_ref()
                    .map(|last| (last.db_path.clone(), last.site_key.clone()))
            });
        let Some((db_path, site_key)) = target else {
            let error = PhaseError::new("no_run", "no local demo run is available for review");
            inner.last_error = Some(error.clone());
            return Err(error);
        };
        match self.backend.resolve_block(&db_path, &site_key, trimmed) {
            Ok(result) => {
                inner.last_error = None;
                Ok(result)
            }
            Err(error) => {
                inner.last_error = Some(error.clone());
                Err(error)
            }
        }
    }

    pub fn output(&self) -> PhaseResult<Value> {
        let envelope = self.store.load()?;
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        if !envelope.current.enabled {
            let error = PhaseError::new("feature_disabled", "module is disabled");
            inner.last_error = Some(error.clone());
            return Err(error);
        }
        let target = inner
            .active
            .as_ref()
            .map(|active| {
                (
                    active.descriptor.db_path.clone(),
                    active.descriptor.run_id.clone(),
                )
            })
            .or_else(|| {
                inner
                    .last
                    .as_ref()
                    .map(|last| (last.db_path.clone(), last.run_id.clone()))
            });
        let Some((db_path, run_id)) = target else {
            let error = PhaseError::new("no_run", "no local demo run output is available");
            inner.last_error = Some(error.clone());
            return Err(error);
        };
        match self.backend.output(&db_path, &run_id) {
            Ok(output) => Ok(output),
            Err(error) => {
                inner.last_error = Some(error.clone());
                Err(error)
            }
        }
    }

    /// Test-only synchronous pressure injection through the same pressure
    /// controller and adapter recommendation path used by the monitor thread.
    pub fn test_apply_memory_sample(&self, sample: MemorySample) -> PhaseResult<Value> {
        sample.validate()?;
        let mut inner = self.lock_inner();
        self.refresh_completed_locked(&mut inner)?;
        let target = inner
            .active
            .as_ref()
            .map(|active| {
                (
                    active.descriptor.db_path.clone(),
                    active.descriptor.run_id.clone(),
                )
            })
            .or_else(|| {
                inner
                    .last
                    .as_ref()
                    .map(|last| (last.db_path.clone(), last.run_id.clone()))
            });
        let Some((db_path, run_id)) = target else {
            return err("no_run", "no local demo run is active for pressure injection");
        };
        let (recommendation, needs_apply) = {
            let mut view = self.lock_memory();
            let step = view.apply_sample(sample);
            (
                step.recommendation,
                view.last_applied_recommendation != Some(step.recommendation),
            )
        };
        if needs_apply {
            match self.backend.set_memory_recommendation(
                &db_path,
                &run_id,
                recommendation,
                "phase4_injected_signal",
            ) {
                Ok(_) => {
                    let mut view = self.lock_memory();
                    view.last_applied_recommendation = Some(recommendation);
                    view.apply_error = None;
                }
                Err(error) => {
                    self.lock_memory().apply_error = Some(error.clone());
                    inner.last_error = Some(error.clone());
                    return Err(error);
                }
            }
        }
        Ok(self.lock_memory().to_json())
    }

    pub fn test_memory_view(&self) -> Value {
        self.lock_memory().to_json()
    }

    pub fn force_complete_join_for_tests(&self) -> PhaseResult<()> {
        self.refresh_completed()
    }
}

impl Drop for Phase4Service {
    fn drop(&mut self) {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if inner.active.is_some() {
            return;
        }
        let runtime_root_for_drop = self.runtime_root_snapshot();
            if let (Some(root), Some(descriptor)) = (runtime_root_for_drop.as_ref(), inner.last.as_ref()) {
            if let Some(binding) = descriptor.runtime_binding.as_ref() {
                let _ = cleanup_binding_profile(root, binding);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn monitor_memory_loop(
    backend: Arc<dyn AdapterBackend>,
    sampler: Arc<dyn MemorySampler>,
    memory: Arc<Mutex<MemoryView>>,
    stop: Arc<AtomicBool>,
    run_id: String,
    db_path: PathBuf,
    interval_ms: u64,
) {
    let interval = Duration::from_millis(interval_ms);
    while !stop.load(Ordering::SeqCst) {
        match sampler.sample() {
            Ok(sample) => {
                let to_apply = {
                    let mut view = memory.lock().unwrap_or_else(|p| p.into_inner());
                    if view.run_id.as_deref() != Some(run_id.as_str()) {
                        break;
                    }
                    let step = view.apply_sample(sample);
                    if view.last_applied_recommendation != Some(step.recommendation) {
                        Some((
                            step.recommendation,
                            "phase4_windows_memory".to_string(),
                            false,
                        ))
                    } else {
                        None
                    }
                };
                if let Some((recommendation, source, _)) = to_apply {
                    match backend.set_memory_recommendation(
                        &db_path,
                        &run_id,
                        recommendation,
                        &source,
                    ) {
                        Ok(_) => {
                            let mut view = memory.lock().unwrap_or_else(|p| p.into_inner());
                            if view.run_id.as_deref() == Some(run_id.as_str())
                                && view.recommendation == recommendation
                            {
                                view.last_applied_recommendation = Some(recommendation);
                                view.apply_error = None;
                            }
                        }
                        Err(error) => {
                            let mut view = memory.lock().unwrap_or_else(|p| p.into_inner());
                            if view.run_id.as_deref() == Some(run_id.as_str()) {
                                view.apply_error = Some(error);
                            }
                        }
                    }
                }
            }
            Err(error) => {
                let to_apply = {
                    let mut view = memory.lock().unwrap_or_else(|p| p.into_inner());
                    if view.run_id.as_deref() != Some(run_id.as_str()) {
                        break;
                    }
                    let changed = view.apply_sensor_error(error);
                    let rec = view.recommendation;
                    if changed || view.last_applied_recommendation != Some(rec) {
                        Some(rec)
                    } else {
                        None
                    }
                };
                if let Some(recommendation) = to_apply {
                    match backend.set_memory_recommendation(
                        &db_path,
                        &run_id,
                        recommendation,
                        "phase4_memory_sensor_error",
                    ) {
                        Ok(_) => {
                            let mut view = memory.lock().unwrap_or_else(|p| p.into_inner());
                            if view.run_id.as_deref() == Some(run_id.as_str()) {
                                view.last_applied_recommendation = Some(recommendation);
                                view.apply_error = None;
                            }
                        }
                        Err(error) => {
                            let mut view = memory.lock().unwrap_or_else(|p| p.into_inner());
                            if view.run_id.as_deref() == Some(run_id.as_str()) {
                                view.apply_error = Some(error);
                            }
                        }
                    }
                }
            }
        }
        let deadline = Instant::now() + interval;
        while Instant::now() < deadline {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            thread::sleep(remaining.min(Duration::from_millis(10)));
        }
    }
}