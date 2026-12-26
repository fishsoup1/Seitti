//! R120-E2 native host for the database export service.
//!
//! This module owns the fixed product paths, window activation gate, native
//! review/receipt state, CA selection/hash pinning, owner checks, and bounded
//! background tick entry. It is transport-free and UI-free: the production
//! command module supplies the Windows Credential Manager vault adapter and
//! RFD dialogs, while contract tests inject fake implementations.

use crate::ordinary_database_export_plan::{DatabaseEngine, load_completed_snapshot};
use crate::ordinary_database_export_recurring::{self as recurring, RecurringPreview};
use crate::ordinary_database_export_service::{
    ApproveRequest, ColumnDraft, ConfigDraft, ConnectionTestRequest,
    DatabaseExportService, ExportBackend, JobView, PreviewRequest, PreviewView, SecretVault,
    validate_ssl_ca_file,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const EXPORT_SIDECAR_DIR_NAME: &str = "ordinary-database-export-service-v1";
const STORE_DIR_NAME: &str = "ordinary-tasks-v1";
const WORKSPACE_DB_NAME: &str = "opensilk.sqlite";
const MAX_PAYLOAD_BYTES: usize = 65_536;
const MAX_PENDING_REVIEWS: usize = 32;
const MAX_LIST_RUNS: usize = 100;
const MAX_PAGE_LIMIT: usize = 50;
const MAX_PAGE_OFFSET: u64 = 100_000;
const MAX_DELAY_SECONDS: u64 = 86_400;
const MAX_VALID_SECONDS: u64 = 86_400;
const HOST_TICK_MAX_JOBS: usize = 1;
const INACTIVE_MISSED_CODE: &str = "inactive-window-missed";
const INACTIVE_UNKNOWN_CODE: &str = "window-inactive-unknown";
const STOP_UNKNOWN_CODE: &str = "stop-unknown";

pub trait ExportClock: Send + Sync {
    fn now_ms(&self) -> Result<i64, String>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl ExportClock for SystemClock {
    fn now_ms(&self) -> Result<i64, String> {
        let elapsed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "clock-invalid".to_string())?;
        i64::try_from(elapsed.as_millis())
            .ok()
            .filter(|value| *value > 0)
            .ok_or_else(|| "clock-invalid".to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecurringApprovalInfo {
    pub source_engine: String,
    pub schedule_generation: i64,
    pub schedule_minutes: u32,
    pub schedule_expires_at_ms: i64,
    pub approved_at_ms: i64,
    pub task_digest: String,
    pub schedule_revision_digest: String,
    pub schedule_spec_digest: String,
    pub target_digest: String,
}

#[derive(Debug, Clone)]
pub struct ApprovalPrompt {
    pub owner: String,
    pub config_id: String,
    pub config_revision: u64,
    pub engine: String,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub schema: String,
    pub table: String,
    pub username_hint: String,
    pub columns: Vec<ColumnDraft>,
    pub source_task_id: String,
    pub source_run_id: String,
    pub total_rows: u64,
    pub batch_count: u32,
    pub due_at_ms: i64,
    pub approval_expires_at_ms: i64,
    pub recurring: Option<RecurringApprovalInfo>,
}

impl ApprovalPrompt {
    fn from_preview(pv: &PreviewView) -> Self {
        Self {
            owner: pv.source_task_id().to_owned(),
            config_id: pv.config_id().to_owned(),
            config_revision: pv.config_revision(),
            engine: pv.engine().to_owned(),
            host: pv.host().to_owned(),
            port: pv.port(),
            database: pv.database().to_owned(),
            schema: pv.schema().to_owned(),
            table: pv.table().to_owned(),
            username_hint: pv.username_hint().to_owned(),
            columns: pv.columns().to_vec(),
            source_task_id: pv.source_task_id().to_owned(),
            source_run_id: pv.source_run_id().to_owned(),
            total_rows: pv.total_rows(),
            batch_count: pv.batch_count(),
            due_at_ms: pv.due_at_ms(),
            approval_expires_at_ms: pv.approval_expires_at_ms(),
            recurring: None,
        }
    }

    fn from_recurring_preview(pv: &RecurringPreview, approved_at_ms: i64) -> Self {
        Self {
            owner: pv.owner.clone(),
            config_id: pv.config_id.clone(),
            config_revision: pv.config_revision,
            engine: pv.engine.clone(),
            host: pv.host.clone(),
            port: pv.port,
            database: pv.database.clone(),
            schema: pv.schema.clone(),
            table: pv.table.clone(),
            username_hint: pv.username_hint.clone(),
            columns: pv.columns.clone(),
            source_task_id: pv.owner.clone(),
            source_run_id: "recurring".to_owned(),
            total_rows: 0,
            batch_count: 0,
            due_at_ms: approved_at_ms,
            approval_expires_at_ms: pv.expires_at_ms,
            recurring: Some(RecurringApprovalInfo {
                source_engine: pv.source_engine.clone(),
                schedule_generation: pv.schedule_generation,
                schedule_minutes: pv.schedule_minutes,
                schedule_expires_at_ms: pv.schedule_expires_at_ms,
                approved_at_ms,
                task_digest: pv.task_digest.clone(),
                schedule_revision_digest: pv.schedule_revision_digest.clone(),
                schedule_spec_digest: pv.schedule_spec_digest.clone(),
                target_digest: pv.target_digest.clone(),
            }),
        }
    }

    pub fn description(&self) -> String {
        let mapping = self
            .columns
            .iter()
            .map(|column| {
                format!(
                    "{} -> {} (text, {})",
                    column.source,
                    column.target,
                    if column.nullable { "NULL" } else { "NOT NULL" }
                )
            })
            .collect::<Vec<_>>()
            .join("; ");
        if let Some(info) = &self.recurring {
            return format!(
                "批准定期数据库写入导出\n每次该固定任务采集完成将这些映射列写到精确目标，直至期限\n目标: {} {}:{} database={} schema={} table={}\n映射 ({} 列): {}\n来源任务: {} 来源引擎: {} 调度代次: {} 间隔分钟: {}\n任务原始版本SHA256: {}\n调度revision SHA256: {}\n调度spec SHA256: {}\n目标SHA256: {}\n批准时间(epoch ms): {} 批准有效期至(epoch ms): {} 调度批准期限(epoch ms): {}\n点击“是/Yes”明确批准；点击“否/No”取消。",
                self.engine,
                self.host,
                self.port,
                self.database,
                self.schema,
                self.table,
                self.columns.len(),
                mapping,
                self.source_task_id,
                info.source_engine,
                info.schedule_generation,
                info.schedule_minutes,
                info.task_digest,
                info.schedule_revision_digest,
                info.schedule_spec_digest,
                info.target_digest,
                info.approved_at_ms,
                self.approval_expires_at_ms,
                info.schedule_expires_at_ms
            );
        }
        format!(
            "批准数据库写入导出\n目标: {} {}:{} database={} schema={} table={}\n映射 ({} 列): {}\n来源任务: {} 运行: {}\n行数: {} 批次数: {}\n计划执行时间(epoch ms): {} 批准有效期至(epoch ms): {}\n点击“是/Yes”明确批准；点击“否/No”取消。",
            self.engine,
            self.host,
            self.port,
            self.database,
            self.schema,
            self.table,
            self.columns.len(),
            mapping,
            self.source_task_id,
            self.source_run_id,
            self.total_rows,
            self.batch_count,
            self.due_at_ms,
            self.approval_expires_at_ms
        )
    }
}

pub trait ApprovalConfirmer: Send + Sync {
    /// Return true only after the operator explicitly confirms this exact
    /// native-built prompt. Production uses an RFD dialog.
    fn confirm_approval(&self, prompt: &ApprovalPrompt) -> bool;

    /// Recurring grant confirmation uses the same native RFD path. The prompt
    /// description states the exact fixed-task/target/mapping/expiry scope.
    fn confirm_recurring_approval(&self, prompt: &ApprovalPrompt) -> bool {
        self.confirm_approval(prompt)
    }
}

pub trait CaPicker: Send + Sync {
    /// Production uses an RFD file dialog restricted to pem/crt. Returning
    /// None means the operator cancelled.
    fn pick_ca_file(&self) -> Option<String>;
}

struct PendingReview {
    owner: String,
    token: String,
    config_id: String,
    config_revision: u64,
    target_digest: String,
    source_digest: String,
    due_at_ms: i64,
    approval_expires_at_ms: i64,
    created_ms: i64,
    prompt: ApprovalPrompt,
}

struct PendingRecurringReview {
    owner: String,
    preview: RecurringPreview,
    created_ms: i64,
    expires_at_ms: i64,
}

struct HostState {
    paused: bool,
    stopped: bool,
    selected_ca: HashMap<String, String>,
    pending: HashMap<String, PendingReview>,
    pending_recurring: HashMap<String, PendingRecurringReview>,
}

pub struct ExportHost {
    workspace_db: PathBuf,
    ordinary_store_dir: PathBuf,
    service: Arc<DatabaseExportService>,
    clock: Arc<dyn ExportClock>,
    confirmer: Arc<dyn ApprovalConfirmer>,
    picker: Arc<dyn CaPicker>,
    state: Mutex<HostState>,
    open: AtomicBool,
    epoch: AtomicU64,
    epoch_started_ms: AtomicI64,
    shutdown: AtomicBool,
    tick_busy: AtomicBool,
}

impl ExportHost {
    #[allow(clippy::too_many_arguments)]
    pub fn open(
        workspace_db: &Path,
        ordinary_store_dir: &Path,
        sidecar_dir: &Path,
        vault: Arc<dyn SecretVault>,
        backend: Arc<dyn ExportBackend>,
        clock: Arc<dyn ExportClock>,
        confirmer: Arc<dyn ApprovalConfirmer>,
        picker: Arc<dyn CaPicker>,
    ) -> Result<Self, String> {
        Self::open_with_timeout(
            workspace_db,
            ordinary_store_dir,
            sidecar_dir,
            vault,
            backend,
            clock,
            confirmer,
            picker,
            60_000,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn open_with_timeout(
        workspace_db: &Path,
        ordinary_store_dir: &Path,
        sidecar_dir: &Path,
        vault: Arc<dyn SecretVault>,
        backend: Arc<dyn ExportBackend>,
        clock: Arc<dyn ExportClock>,
        confirmer: Arc<dyn ApprovalConfirmer>,
        picker: Arc<dyn CaPicker>,
        timeout_ms: u64,
    ) -> Result<Self, String> {
        validate_fixed_path(workspace_db, WORKSPACE_DB_NAME)?;
        validate_fixed_path(ordinary_store_dir, STORE_DIR_NAME)?;
        validate_fixed_path(sidecar_dir, EXPORT_SIDECAR_DIR_NAME)?;
        let workspace_meta =
            fs::symlink_metadata(workspace_db).map_err(|_| "workspace-unavailable".to_string())?;
        if workspace_meta.file_type().is_symlink()
            || is_reparse_point(&workspace_meta)
            || !workspace_meta.is_file()
        {
            return Err("workspace-unavailable".into());
        }
        if ordinary_store_dir.exists() {
            let meta = fs::symlink_metadata(ordinary_store_dir)
                .map_err(|_| "host-path-invalid".to_string())?;
            if meta.file_type().is_symlink() || is_reparse_point(&meta) || !meta.is_dir() {
                return Err("host-path-invalid".into());
            }
        } else {
            fs::create_dir_all(ordinary_store_dir).map_err(|_| "host-path-invalid".to_string())?;
        }
        let mut service = DatabaseExportService::open_with_timeout(
            ordinary_store_dir,
            sidecar_dir,
            vault,
            backend,
            timeout_ms,
        )
        .map_err(|error| error.code().to_owned())?;
        service
            .attach_recurring_paths(workspace_db)
            .map_err(|error| error.code().to_owned())?;
        Ok(Self {
            workspace_db: workspace_db.to_path_buf(),
            ordinary_store_dir: ordinary_store_dir.to_path_buf(),
            service: Arc::new(service),
            clock,
            confirmer,
            picker,
            state: Mutex::new(HostState {
                paused: false,
                stopped: false,
                selected_ca: HashMap::new(),
                pending: HashMap::new(),
                pending_recurring: HashMap::new(),
            }),
            open: AtomicBool::new(false),
            epoch: AtomicU64::new(0),
            epoch_started_ms: AtomicI64::new(0),
            shutdown: AtomicBool::new(false),
            tick_busy: AtomicBool::new(false),
        })
    }

    pub fn workspace_db(&self) -> &Path {
        &self.workspace_db
    }

    pub fn is_open(&self) -> bool {
        self.open.load(Ordering::Acquire) && !self.shutdown.load(Ordering::Acquire)
    }

    pub fn is_shutdown(&self) -> bool {
        self.shutdown.load(Ordering::Acquire)
    }

    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    /// Open the visible-window activation epoch. The first tick of a new epoch
    /// can never silently catch up jobs whose due time elapsed while hidden or
    /// while the process was closed: those queued jobs become missed first.
    pub fn set_open(&self, on: bool) {
        if on {
            if self.shutdown.load(Ordering::Acquire) {
                return;
            }
            let Ok(state) = self.state.lock() else {
                return;
            };
            if self.open.load(Ordering::Acquire) {
                return;
            }
            let Ok(now) = self.native_now() else {
                return;
            };
            let _ = self
                .service
                .mark_missed_due(now, now, INACTIVE_MISSED_CODE);
            // A tick from the previous epoch may still be unwinding against
            // the stop gate. It will finalize its own running row; marking
            // every running row unknown here would race with that finalize.
            let tick_in_flight = self.tick_busy.load(Ordering::Acquire);
            if !tick_in_flight {
                let _ = self.service.mark_running_unknown(now, INACTIVE_UNKNOWN_CODE);
            }
            if state.paused {
                self.service.pause();
            } else {
                self.service.resume();
            }
            if state.paused || state.stopped || tick_in_flight {
                // Keep the gate closed for the in-flight old-epoch tick until
                // it returns; the next tick's completion clears it if still open.
                self.service.request_stop();
            } else {
                self.service.clear_stop();
            }
            self.epoch.fetch_add(1, Ordering::AcqRel);
            self.epoch_started_ms.store(now, Ordering::Release);
            self.open.store(true, Ordering::Release);
        } else {
            let was_open = self.open.swap(false, Ordering::AcqRel);
            self.epoch_started_ms.store(0, Ordering::Release);
            self.epoch.fetch_add(1, Ordering::AcqRel);
            let Ok(mut state) = self.state.lock() else {
                self.service.request_stop();
                return;
            };
            state.pending.clear();
            state.pending_recurring.clear();
            state.selected_ca.clear();
            drop(state);
            self.service.request_stop();
            if !was_open {
                return;
            }
            if !self.tick_busy.load(Ordering::Acquire)
                && let Ok(now) = self.native_now()
            {
                let _ = self.service.mark_running_unknown(now, INACTIVE_UNKNOWN_CODE);
            }
        }
    }

    pub fn shutdown(&self) {
        if self.shutdown.swap(true, Ordering::AcqRel) {
            return;
        }
        self.set_open(false);
        self.service.close();
    }

    /// Background tick entry. Only a still-current visible activation epoch can
    /// run it, only one tick may be in flight, and at most one job runs per
    /// tick so real writes stay bounded and off the UI thread.
    pub async fn tick_if_open(&self) -> Result<Value, String> {
        if self.shutdown.load(Ordering::Acquire) {
            return Ok(json!({"skipped": true, "reason": "host-shutdown"}));
        }
        if !self.open.load(Ordering::Acquire) {
            return Ok(json!({"skipped": true, "reason": "window-inactive"}));
        }
        let epoch = self.epoch.load(Ordering::Acquire);
        {
            let state = self
                .state
                .lock()
                .map_err(|_| "host-lock-failed".to_string())?;
            if state.paused {
                return Ok(json!({"skipped": true, "reason": "paused", "epoch": epoch}));
            }
            if state.stopped {
                return Ok(json!({"skipped": true, "reason": "stopped", "epoch": epoch}));
            }
        }
        if self
            .tick_busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Ok(json!({"skipped": true, "reason": "tick-in-progress", "epoch": epoch}));
        }
        let _busy = TickBusyGuard(&self.tick_busy);
        let result = self.tick_current_epoch(epoch).await;
        self.release_stop_gate_after_tick();
        result
    }

    async fn tick_current_epoch(&self, epoch: u64) -> Result<Value, String> {
        if self.shutdown.load(Ordering::Acquire)
            || !self.open.load(Ordering::Acquire)
            || self.epoch.load(Ordering::Acquire) != epoch
        {
            return Ok(json!({"skipped": true, "reason": "epoch-changed"}));
        }
        {
            let state = self
                .state
                .lock()
                .map_err(|_| "host-lock-failed".to_string())?;
            if state.paused || state.stopped {
                return Ok(json!({"skipped": true, "reason": "control-inactive", "epoch": epoch}));
            }
        }
        let now = self.native_now()?;
        let epoch_start_ms = self.epoch_started_ms.load(Ordering::Acquire);
        if epoch_start_ms <= 0 {
            return Ok(json!({"skipped": true, "reason": "epoch-invalid"}));
        }
        let recurring_report = self
            .service
            .reconcile_recurring_tick(now, epoch_start_ms)
            .map_err(|error| error.code().to_owned())?;
        let report = self
            .service
            .tick_bounded(now, HOST_TICK_MAX_JOBS)
            .await
            .map_err(|error| error.code().to_owned())?;
        let processed = report
            .processed()
            .iter()
            .map(JobView::to_json)
            .collect::<Vec<_>>();
        Ok(json!({
            "ok": true,
            "op": "tick",
            "epoch": epoch,
            "nowMs": now,
            "processed": processed,
            "processedCount": processed.len(),
            "paused": report.paused(),
            "stopped": report.stopped(),
            "closed": report.closed(),
            "recurring": recurring_report.to_json(),
        }))
    }

    fn release_stop_gate_after_tick(&self) {
        if self.shutdown.load(Ordering::Acquire) || !self.open.load(Ordering::Acquire) {
            return;
        }
        let Ok(state) = self.state.lock() else {
            return;
        };
        if !state.paused && !state.stopped {
            // A hide/reopen that overlapped this tick kept the stop gate closed
            // so the old-epoch execution could not commit after going inactive.
            self.service.clear_stop();
        }
    }

    pub async fn action(&self, op: &str, payload: &Value) -> Result<Value, String> {
        self.require_active()?;
        let encoded_len = serde_json::to_string(payload)
            .map(|value| value.len())
            .map_err(|_| "payload-invalid".to_string())?;
        if encoded_len > MAX_PAYLOAD_BYTES {
            return Err("payload-invalid".into());
        }
        match op {
            "list-runs" => self.action_list_runs(payload),
            "run-fields" => self.action_run_fields(payload),
            "config-list" => self.action_page(op, payload, PageKind::Configs),
            "job-list" => self.action_page(op, payload, PageKind::Jobs),
            "list-receipts" => self.action_page(op, payload, PageKind::Receipts),
            "create-config" => self.action_create_config(payload),
            "update-config" => self.action_update_config(payload),
            "select-ca" => self.action_select_ca(payload),
            "test-connection" => self.action_test_connection(payload).await,
            "preview" => self.action_preview(payload),
            "approve" => self.action_approve(payload).await,
            "enable" => self.action_enable(payload, true),
            "disable" => self.action_enable(payload, false),
            "pause" | "resume" | "stop" => self.action_control(op, payload),
            "recurring-preview" => self.action_recurring_preview(payload),
            "recurring-approve" => self.action_recurring_approve(payload),
            "recurring-status" => self.action_recurring_status(payload),
            "recurring-disable" => self.action_recurring_disable(payload),
            _ => Err("operation-invalid".into()),
        }
    }

    fn require_active(&self) -> Result<u64, String> {
        if self.shutdown.load(Ordering::Acquire) {
            return Err("host-shutdown".into());
        }
        if !self.open.load(Ordering::Acquire) {
            return Err("window-inactive".into());
        }
        Ok(self.epoch.load(Ordering::Acquire))
    }

    fn native_now(&self) -> Result<i64, String> {
        let now = self.clock.now_ms()?;
        if now <= 0 {
            return Err("clock-invalid".into());
        }
        Ok(now)
    }

    fn validate_owner(&self, owner: &str) -> Result<(), String> {
        if !valid_source_id(owner) {
            return Err("owner-invalid".into());
        }
        let conn = Connection::open_with_flags(&self.workspace_db, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|_| "workspace-unavailable".to_string())?;
        let _ = conn.busy_timeout(Duration::from_secs(2));
        conn.execute_batch("PRAGMA query_only = ON;")
            .map_err(|_| "workspace-unavailable".to_string())?;
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM tasks t JOIN task_groups g ON g.id = t.group_id \
                 WHERE t.id = ?1 \
                   AND NOT EXISTS (SELECT 1 FROM task_recycle x WHERE x.task_id = t.id) \
                 LIMIT 1",
                params![owner],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| "workspace-unavailable".to_string())?;
        if found.is_none() {
            return Err("owner-unavailable".into());
        }
        Ok(())
    }

    fn action_list_runs(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(payload, &["owner"])?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let items = self.read_completed_runs(owner)?;
        let has_more = items.len() > MAX_LIST_RUNS;
        let items = items.into_iter().take(MAX_LIST_RUNS).collect::<Vec<_>>();
        Ok(json!({
            "op": "list-runs",
            "owner": owner,
            "items": items,
            "hasMore": has_more,
        }))
    }

    fn action_run_fields(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(payload, &["owner", "runId"])?;
        let owner = owner_field(object)?;
        let run_id = text_field(object, "runId", 96)?;
        self.validate_owner(owner)?;
        let snapshot = load_completed_snapshot(&self.ordinary_store_dir, owner, run_id)
            .map_err(|error| error.code().to_owned())?;
        Ok(json!({
            "op": "run-fields",
            "owner": owner,
            "runId": run_id,
            "rowCount": snapshot.reported_total_rows(),
            "fields": snapshot.columns(),
        }))
    }

    fn action_page(
        &self,
        op: &str,
        payload: &Value,
        kind: PageKind,
    ) -> Result<Value, String> {
        let object = exact_object(payload, &["owner", "offset", "limit"])?;
        let owner = owner_field(object)?;
        let offset = unsigned_field(object, "offset")?;
        let limit = unsigned_field(object, "limit")?;
        if offset > MAX_PAGE_OFFSET || limit == 0 || limit > MAX_PAGE_LIMIT as u64 {
            return Err("page-invalid".into());
        }
        self.validate_owner(owner)?;
        let fetch_limit = limit as usize + 1;
        let mut items = match kind {
            PageKind::Configs => self
                .service
                .list_configs_for_owner(owner, fetch_limit, offset as usize)
                .map_err(|error| error.code().to_owned())?
                .into_iter()
                .map(|view| view.to_json())
                .collect::<Vec<_>>(),
            PageKind::Jobs => self
                .service
                .list_jobs_for_owner(owner, false, fetch_limit, offset as usize)
                .map_err(|error| error.code().to_owned())?
                .into_iter()
                .map(|view| view.to_json())
                .collect::<Vec<_>>(),
            PageKind::Receipts => self
                .service
                .list_jobs_for_owner(owner, true, fetch_limit, offset as usize)
                .map_err(|error| error.code().to_owned())?
                .into_iter()
                .map(|view| view.to_json())
                .collect::<Vec<_>>(),
        };
        let has_more = items.len() > limit as usize;
        items.truncate(limit as usize);
        let next_offset = has_more.then_some(offset + limit);
        Ok(json!({
            "op": op,
            "owner": owner,
            "items": items,
            "offset": offset,
            "limit": limit,
            "hasMore": has_more,
            "nextOffset": next_offset,
        }))
    }

    fn action_select_ca(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(payload, &["owner"])?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let selected = self
            .picker
            .pick_ca_file()
            .ok_or_else(|| "ca-selection-cancelled".to_string())?;
        if selected.is_empty()
            || selected.len() > 4096
            || selected.chars().any(char::is_control)
        {
            return Err("target-ssl-ca-invalid".into());
        }
        let digest = validate_ssl_ca_file(&selected).map_err(|error| error.code().to_owned())?;
        let file_type = Path::new(&selected)
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(file_type.as_str(), "pem" | "crt") {
            return Err("target-ssl-ca-invalid".into());
        }
        let mut state = self
            .state
            .lock()
            .map_err(|_| "host-lock-failed".to_string())?;
        state.selected_ca.insert(selected.clone(), digest.clone());
        Ok(json!({
            "op": "select-ca",
            "owner": owner,
            "path": selected,
            "digest": digest,
            "fileType": file_type,
        }))
    }

    fn action_create_config(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(
            payload,
            &[
                "owner",
                "engine",
                "runId",
                "host",
                "port",
                "database",
                "schema",
                "table",
                "username",
                "password",
                "sslCaPath",
                "columns",
            ],
        )?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let draft = self.build_draft(object, owner)?;
        let now = self.native_now()?;
        let view = self
            .service
            .create_config(draft, now)
            .map_err(|error| error.code().to_owned())?;
        Ok(json!({"op": "create-config", "owner": owner, "config": view.to_json()}))
    }

    fn action_update_config(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(
            payload,
            &[
                "owner",
                "configId",
                "revision",
                "engine",
                "runId",
                "host",
                "port",
                "database",
                "schema",
                "table",
                "username",
                "password",
                "sslCaPath",
                "columns",
            ],
        )?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let config_id = opaque_id_field(object, "configId")?;
        let revision = unsigned_field(object, "revision")?;
        if revision == 0 || revision > i64::MAX as u64 {
            return Err("payload-invalid".into());
        }
        let current = self
            .service
            .config(config_id)
            .map_err(|error| error.code().to_owned())?;
        if current.source_task_id() != owner {
            return Err("owner-mismatch".into());
        }
        let draft = self.build_draft(object, owner)?;
        let now = self.native_now()?;
        let view = self
            .service
            .update_config(config_id, revision, draft, now)
            .map_err(|error| error.code().to_owned())?;
        Ok(json!({"op": "update-config", "owner": owner, "config": view.to_json()}))
    }

    fn build_draft(
        &self,
        object: &Map<String, Value>,
        owner: &str,
    ) -> Result<ConfigDraft, String> {
        let engine = match text_field(object, "engine", 16)? {
            "mysql" => DatabaseEngine::MySql,
            "postgresql" => DatabaseEngine::PostgreSql,
            _ => return Err("payload-invalid".into()),
        };
        let run_id = text_field(object, "runId", 96)?;
        if !valid_source_id(run_id) {
            return Err("source-identity-invalid".into());
        }
        let _ = load_completed_snapshot(&self.ordinary_store_dir, owner, run_id)
            .map_err(|error| error.code().to_owned())?;
        let host = text_field(object, "host", 255)?;
        let port = unsigned_field(object, "port")?;
        let port = u16::try_from(port)
            .ok()
            .filter(|value| *value != 0)
            .ok_or_else(|| "payload-invalid".to_string())?;
        let database = text_field(object, "database", 255)?;
        let schema = text_field(object, "schema", 255)?;
        let table = text_field(object, "table", 255)?;
        let username = text_field(object, "username", 255)?;
        let password = object
            .get("password")
            .and_then(Value::as_str)
            .ok_or_else(|| "payload-invalid".to_string())?;
        if password.is_empty() || password.len() > 8_192 || password.as_bytes().contains(&0) {
            return Err("invalid-password".into());
        }
        let ssl_ca_path = text_field(object, "sslCaPath", 4096)?;
        {
            let state = self
                .state
                .lock()
                .map_err(|_| "host-lock-failed".to_string())?;
            let expected = state
                .selected_ca
                .get(ssl_ca_path)
                .ok_or_else(|| "target-ssl-ca-unselected".to_string())?;
            let digest =
                validate_ssl_ca_file(ssl_ca_path).map_err(|error| error.code().to_owned())?;
            if !digest.eq_ignore_ascii_case(expected) {
                return Err("target-ssl-ca-changed".into());
            }
        }
        let columns_value = object
            .get("columns")
            .ok_or_else(|| "payload-invalid".to_string())?;
        let columns = parse_columns(columns_value)?;
        Ok(ConfigDraft {
            engine,
            source_task_id: owner.to_owned(),
            source_run_id: run_id.to_owned(),
            host: host.to_owned(),
            port,
            database: database.to_owned(),
            schema: schema.to_owned(),
            table: table.to_owned(),
            username: username.to_owned(),
            password: password.to_owned(),
            ssl_ca_path: ssl_ca_path.to_owned(),
            columns,
        })
    }

    fn action_enable(&self, payload: &Value, enabled: bool) -> Result<Value, String> {
        let object = exact_object(payload, &["owner", "configId", "revision"])?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let config_id = opaque_id_field(object, "configId")?;
        let revision = unsigned_field(object, "revision")?;
        if revision == 0 || revision > i64::MAX as u64 {
            return Err("payload-invalid".into());
        }
        let current = self
            .service
            .config(config_id)
            .map_err(|error| error.code().to_owned())?;
        if current.source_task_id() != owner {
            return Err("owner-mismatch".into());
        }
        let view = self
            .service
            .set_enabled(config_id, revision, enabled)
            .map_err(|error| error.code().to_owned())?;
        Ok(json!({
            "op": if enabled { "enable" } else { "disable" },
            "owner": owner,
            "config": view.to_json(),
        }))
    }

    async fn action_test_connection(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(
            payload,
            &["owner", "configId", "configRevision", "confirmed"],
        )?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let config_id = opaque_id_field(object, "configId")?;
        let revision = unsigned_field(object, "configRevision")?;
        let confirmed = object
            .get("confirmed")
            .and_then(Value::as_bool)
            .ok_or_else(|| "payload-invalid".to_string())?;
        if !confirmed {
            return Err("confirmation-required".into());
        }
        if revision == 0 || revision > i64::MAX as u64 {
            return Err("payload-invalid".into());
        }
        let current = self
            .service
            .config(config_id)
            .map_err(|error| error.code().to_owned())?;
        if current.source_task_id() != owner {
            return Err("owner-mismatch".into());
        }
        let report = self
            .service
            .test_connection(ConnectionTestRequest {
                config_id: config_id.to_owned(),
                config_revision: revision,
                confirmed: true,
            })
            .await
            .map_err(|error| error.code().to_owned())?;
        Ok(json!({
            "op": "test-connection",
            "owner": owner,
            "configId": config_id,
            "revision": revision,
            "report": report.to_json(),
            "writeApproved": report.write_approved(),
        }))
    }

    fn action_preview(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(
            payload,
            &[
                "owner",
                "configId",
                "configRevision",
                "delaySeconds",
                "validSeconds",
            ],
        )?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let config_id = opaque_id_field(object, "configId")?;
        let revision = unsigned_field(object, "configRevision")?;
        let delay_seconds = unsigned_field(object, "delaySeconds")?;
        let valid_seconds = unsigned_field(object, "validSeconds")?;
        if delay_seconds > MAX_DELAY_SECONDS
            || valid_seconds == 0
            || valid_seconds > MAX_VALID_SECONDS
            || revision == 0
            || revision > i64::MAX as u64
        {
            return Err("approval-window-invalid".into());
        }
        let current = self
            .service
            .config(config_id)
            .map_err(|error| error.code().to_owned())?;
        if current.source_task_id() != owner {
            return Err("owner-mismatch".into());
        }
        let now = self.native_now()?;
        let due_at_ms = now
            .checked_add(
                i64::try_from(delay_seconds.saturating_mul(1_000))
                    .map_err(|_| "approval-window-invalid".to_string())?,
            )
            .ok_or_else(|| "approval-window-invalid".to_string())?;
        let approval_expires_at_ms = now
            .checked_add(
                i64::try_from(valid_seconds.saturating_mul(1_000))
                    .map_err(|_| "approval-window-invalid".to_string())?,
            )
            .ok_or_else(|| "approval-window-invalid".to_string())?;
        if due_at_ms > approval_expires_at_ms {
            return Err("approval-window-invalid".into());
        }
        let preview = self
            .service
            .preview(PreviewRequest {
                config_id: config_id.to_owned(),
                config_revision: revision,
                due_at_ms,
                approval_expires_at_ms,
                now_ms: now,
            })
            .map_err(|error| error.code().to_owned())?;
        let review_id = crate::ordinary_database_export_service::random_hex(16)
            .map_err(|error| error.code().to_owned())?;
        let mut summary = preview.to_json();
        if let Some(map) = summary.as_object_mut() {
            map.remove("reviewToken");
            map.insert("reviewId".to_owned(), json!(&review_id));
        }
        let pending = PendingReview {
            owner: owner.to_owned(),
            token: preview.review_token().to_owned(),
            config_id: config_id.to_owned(),
            config_revision: revision,
            target_digest: preview.target_digest().to_owned(),
            source_digest: preview.source_digest().to_owned(),
            due_at_ms,
            approval_expires_at_ms,
            created_ms: now,
            prompt: ApprovalPrompt::from_preview(&preview),
        };
        let mut state = self
            .state
            .lock()
            .map_err(|_| "host-lock-failed".to_string())?;
        state
            .pending
            .retain(|_, entry| now <= entry.approval_expires_at_ms);
        while state.pending.len() >= MAX_PENDING_REVIEWS {
            let Some(oldest) = state
                .pending
                .iter()
                .min_by_key(|(key, entry)| (entry.created_ms, key.as_str()))
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            state.pending.remove(&oldest);
        }
        if state.pending.contains_key(&review_id) {
            return Err("random-unavailable".into());
        }
        state.pending.insert(review_id, pending);
        Ok(summary)
    }

    async fn action_approve(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(payload, &["owner", "reviewId"])?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let review_id = text_field(object, "reviewId", 64)?;
        if !valid_review_id(review_id) {
            return Err("review-not-found".into());
        }
        let epoch = self.require_active()?;
        let now = self.native_now()?;
        let pending = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| "host-lock-failed".to_string())?;
            let Some(existing) = state.pending.get(review_id) else {
                return Err("review-not-found".into());
            };
            if existing.owner != owner {
                return Err("owner-mismatch".into());
            }
            if now > existing.approval_expires_at_ms {
                state.pending.remove(review_id);
                return Err("approval-expired".into());
            }
            state
                .pending
                .remove(review_id)
                .ok_or_else(|| "review-not-found".to_string())?
        };
        let current = self
            .service
            .config(&pending.config_id)
            .map_err(|error| error.code().to_owned())?;
        if current.source_task_id() != owner {
            return Err("owner-mismatch".into());
        }
        if current.revision() != pending.config_revision {
            return Err("config-changed".into());
        }
        if !current.enabled() {
            return Err("config-disabled".into());
        }
        if !self.confirmer.confirm_approval(&pending.prompt) {
            if self.require_active().ok() == Some(epoch)
                && self
                    .native_now()
                    .map(|current_now| current_now <= pending.approval_expires_at_ms)
                    .unwrap_or(false)
            {
                if let Ok(mut state) = self.state.lock()
                    && !state.pending.contains_key(review_id)
                {
                    state.pending.insert(review_id.to_owned(), pending);
                }
            }
            return Err("approval-cancelled".into());
        }
        let after_epoch = self
            .require_active()
            .map_err(|_| "approval-window-inactive".to_string())?;
        if after_epoch != epoch {
            return Err("approval-window-inactive".into());
        }
        let approve_now = self.native_now()?;
        let request = ApproveRequest {
            review_token: pending.token,
            config_id: pending.config_id,
            config_revision: pending.config_revision,
            target_digest: pending.target_digest,
            source_digest: pending.source_digest,
            due_at_ms: pending.due_at_ms,
            approval_expires_at_ms: pending.approval_expires_at_ms,
            now_ms: approve_now,
        };
        let job = self
            .service
            .approve(request)
            .await
            .map_err(|error| error.code().to_owned())?;
        Ok(json!({
            "op": "approve",
            "owner": owner,
            "reviewId": review_id,
            "job": job.to_json(),
        }))
    }

    fn action_control(&self, op: &str, payload: &Value) -> Result<Value, String> {
        if op == "stop" {
            let object = exact_object(payload, &["owner", "confirmed"])?;
            let owner = owner_field(object)?;
            let confirmed = object
                .get("confirmed")
                .and_then(Value::as_bool)
                .ok_or_else(|| "payload-invalid".to_string())?;
            if !confirmed {
                return Err("confirmation-required".into());
            }
            self.validate_owner(owner)?;
            let mut state = self
                .state
                .lock()
                .map_err(|_| "host-lock-failed".to_string())?;
            state.stopped = true;
            self.service.request_stop();
            let mut unknown = Vec::new();
            if !self.tick_busy.load(Ordering::Acquire)
                && let Ok(now) = self.native_now()
            {
                unknown = self
                    .service
                    .mark_running_unknown(now, STOP_UNKNOWN_CODE)
                    .unwrap_or_default();
            }
            let epoch = self.epoch.load(Ordering::Acquire);
            return Ok(json!({
                "op": "stop",
                "owner": owner,
                "paused": state.paused,
                "stopped": true,
                "stopRequested": true,
                "epoch": epoch,
                "runningUnknown": unknown.iter().map(JobView::to_json).collect::<Vec<_>>(),
                "runningUnknownCount": unknown.len(),
            }));
        }
        let object = exact_object(payload, &["owner"])?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let mut state = self
            .state
            .lock()
            .map_err(|_| "host-lock-failed".to_string())?;
        let epoch = self.epoch.load(Ordering::Acquire);
        match op {
            "pause" => {
                state.paused = true;
                self.service.pause();
                Ok(json!({
                    "op": "pause",
                    "owner": owner,
                    "paused": true,
                    "stopped": state.stopped,
                    "epoch": epoch,
                }))
            }
            "resume" => {
                let tick_in_flight = self.tick_busy.load(Ordering::Acquire);
                let was_inactive = state.paused || state.stopped || self.service.is_stopped();
                state.paused = false;
                state.stopped = false;
                self.service.resume();
                if tick_in_flight {
                    // Keep the old-epoch tick gated until it unwinds; its
                    // completion releases the gate if the window stays open.
                    self.service.request_stop();
                } else {
                    self.service.clear_stop();
                }
                let now = self.native_now()?;
                let missed = if was_inactive {
                    self.service
                        .mark_missed_due(now, now, INACTIVE_MISSED_CODE)
                        .map_err(|error| error.code().to_owned())?
                } else {
                    Vec::new()
                };
                Ok(json!({
                    "op": "resume",
                    "owner": owner,
                    "paused": false,
                    "stopped": false,
                    "epoch": epoch,
                    "missed": missed.iter().map(JobView::to_json).collect::<Vec<_>>(),
                    "missedCount": missed.len(),
                }))
            }
            _ => Err("operation-invalid".into()),
        }
    }

    fn action_recurring_preview(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(
            payload,
            &["owner", "configId", "configRevision", "validSeconds"],
        )?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let config_id = opaque_id_field(object, "configId")?;
        let config_revision = unsigned_field(object, "configRevision")?;
        if config_revision == 0 || config_revision > i64::MAX as u64 {
            return Err("payload-invalid".into());
        }
        let valid_seconds = unsigned_field(object, "validSeconds")?;
        if valid_seconds == 0 || valid_seconds > 86_400 {
            return Err("approval-window-invalid".into());
        }
        self.require_active()?;
        let now = self.native_now()?;
        let preview = recurring::preview(
            &self.service,
            owner,
            config_id,
            config_revision,
            valid_seconds,
            now,
        )
        .map_err(|error| error.code().to_owned())?;
        let expires_at_ms = preview.expires_at_ms;
        let review_id = crate::ordinary_database_export_service::random_hex(16)
            .map_err(|error| error.code().to_owned())?;
        let summary = preview.to_json(&review_id);
        let pending = PendingRecurringReview {
            owner: owner.to_owned(),
            preview,
            created_ms: now,
            expires_at_ms,
        };
        let mut state = self
            .state
            .lock()
            .map_err(|_| "host-lock-failed".to_string())?;
        state
            .pending_recurring
            .retain(|_, entry| now <= entry.expires_at_ms);
        while state.pending_recurring.len() >= MAX_PENDING_REVIEWS {
            let Some(oldest) = state
                .pending_recurring
                .iter()
                .min_by_key(|(key, entry)| (entry.created_ms, key.as_str()))
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            state.pending_recurring.remove(&oldest);
        }
        if state.pending_recurring.contains_key(&review_id) {
            return Err("random-unavailable".into());
        }
        state.pending_recurring.insert(review_id, pending);
        Ok(summary)
    }

    fn action_recurring_approve(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(payload, &["owner", "reviewId"])?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let review_id = text_field(object, "reviewId", 64)?;
        if !valid_review_id(review_id) {
            return Err("review-not-found".into());
        }
        let epoch = self.require_active()?;
        let now = self.native_now()?;
        let pending = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| "host-lock-failed".to_string())?;
            let Some(existing) = state.pending_recurring.get(review_id) else {
                return Err("review-not-found".into());
            };
            if existing.owner != owner {
                return Err("owner-mismatch".into());
            }
            if now > existing.expires_at_ms {
                state.pending_recurring.remove(review_id);
                return Err("approval-expired".into());
            }
            state
                .pending_recurring
                .remove(review_id)
                .ok_or_else(|| "review-not-found".to_string())?
        };
        let prompt = ApprovalPrompt::from_recurring_preview(&pending.preview, now);
        if !self.confirmer.confirm_recurring_approval(&prompt) {
            if self.require_active().ok() == Some(epoch)
                && self
                    .native_now()
                    .map(|current_now| current_now <= pending.expires_at_ms)
                    .unwrap_or(false)
            {
                if let Ok(mut state) = self.state.lock()
                    && !state.pending_recurring.contains_key(review_id)
                {
                    state.pending_recurring.insert(review_id.to_owned(), pending);
                }
            }
            return Err("approval-cancelled".into());
        }
        let after_epoch = self
            .require_active()
            .map_err(|_| "approval-window-inactive".to_string())?;
        if after_epoch != epoch {
            return Err("approval-window-inactive".into());
        }
        let approve_now = self.native_now()?;
        if approve_now > pending.expires_at_ms {
            return Err("approval-expired".into());
        }
        let grant =
            recurring::store_grant(&self.service, &pending.preview, approve_now)
                .map_err(|error| error.code().to_owned())?;
        Ok(json!({
            "op": "recurring-approve",
            "owner": owner,
            "reviewId": review_id,
            "writeApproved": true,
            "grant": recurring::grant_to_json(&grant, approve_now),
        }))
    }

    fn action_recurring_status(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(payload, &["owner"])?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let now = self.native_now()?;
        recurring::status(&self.service, owner, now).map_err(|error| error.code().to_owned())
    }

    fn action_recurring_disable(&self, payload: &Value) -> Result<Value, String> {
        let object = exact_object(payload, &["owner", "grantId", "confirmed"])?;
        let owner = owner_field(object)?;
        self.validate_owner(owner)?;
        let grant_id = text_field(object, "grantId", 64)?;
        if !valid_opaque_id(grant_id) {
            return Err("recurring-grant-not-found".into());
        }
        let confirmed = object
            .get("confirmed")
            .and_then(Value::as_bool)
            .ok_or_else(|| "payload-invalid".to_string())?;
        if !confirmed {
            return Err("confirmation-required".into());
        }
        let now = self.native_now()?;
        recurring::disable_grant(&self.service, owner, grant_id, now)
            .map_err(|error| error.code().to_owned())
    }

    fn read_completed_runs(&self, owner: &str) -> Result<Vec<Value>, String> {
        let dir_meta = fs::symlink_metadata(&self.ordinary_store_dir)
            .map_err(|_| "source-unavailable".to_string())?;
        if dir_meta.file_type().is_symlink() || is_reparse_point(&dir_meta) {
            return Err("source-path-unsafe".into());
        }
        let db_path = self.ordinary_store_dir.join("local.sqlite");
        let db_meta = fs::symlink_metadata(&db_path)
            .map_err(|_| "source-unavailable".to_string())?;
        if db_meta.file_type().is_symlink()
            || is_reparse_point(&db_meta)
            || !db_meta.is_file()
        {
            return Err("source-path-unsafe".into());
        }
        let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|_| "source-unavailable".to_string())?;
        let _ = conn.busy_timeout(Duration::from_secs(2));
        conn.execute_batch("PRAGMA query_only = ON;")
            .map_err(|_| "source-unavailable".to_string())?;
        require_columns(
            &conn,
            "os_ordinary_job",
            &["id", "state", "updated", "source_task_id"],
        )?;
        require_columns(&conn, "os_ordinary_row", &["job"])?;
        let mut statement = conn
            .prepare(
                "SELECT j.id, j.updated, \
                 (SELECT COUNT(*) FROM os_ordinary_row r WHERE r.job = j.id) \
                 FROM os_ordinary_job j \
                 WHERE j.source_task_id = ?1 AND j.state = 'completed' \
                 ORDER BY j.updated DESC, j.id DESC LIMIT 101",
            )
            .map_err(|_| "source-shape-invalid".to_string())?;
        let rows = statement
            .query_map(params![owner], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, f64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(|_| "source-shape-invalid".to_string())?;
        let mut items = Vec::new();
        for row in rows {
            let (run_id, updated, row_count) =
                row.map_err(|_| "source-shape-invalid".to_string())?;
            if !valid_source_id(&run_id) || !updated.is_finite() || updated <= 0.0 || row_count < 0 {
                return Err("source-shape-invalid".into());
            }
            let completed_ms = (updated * 1000.0).round();
            if completed_ms < 1.0 || completed_ms > i64::MAX as f64 {
                return Err("source-shape-invalid".into());
            }
            items.push(json!({
                "runId": run_id,
                "taskId": owner,
                "completedAtMs": completed_ms as i64,
                "rowCount": row_count as u64,
            }));
        }
        Ok(items)
    }
}

#[derive(Clone, Copy)]
enum PageKind {
    Configs,
    Jobs,
    Receipts,
}

struct TickBusyGuard<'a>(&'a AtomicBool);

impl Drop for TickBusyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn exact_object<'a>(payload: &'a Value, fields: &[&str]) -> Result<&'a Map<String, Value>, String> {
    let object = payload
        .as_object()
        .ok_or_else(|| "payload-invalid".to_string())?;
    if object.len() != fields.len() || fields.iter().any(|key| !object.contains_key(*key)) {
        return Err("payload-invalid".into());
    }
    Ok(object)
}

fn owner_field(object: &Map<String, Value>) -> Result<&str, String> {
    let owner = object
        .get("owner")
        .and_then(Value::as_str)
        .ok_or_else(|| "payload-invalid".to_string())?;
    if !valid_source_id(owner) {
        return Err("owner-invalid".into());
    }
    Ok(owner)
}

fn text_field<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    max_bytes: usize,
) -> Result<&'a str, String> {
    let value = object
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| "payload-invalid".to_string())?;
    if value.is_empty()
        || value.len() > max_bytes
        || value.chars().any(char::is_control)
    {
        return Err("payload-invalid".into());
    }
    Ok(value)
}

fn unsigned_field(object: &Map<String, Value>, key: &str) -> Result<u64, String> {
    object
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| "payload-invalid".to_string())
}

fn opaque_id_field<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a str, String> {
    let value = text_field(object, key, 64)?;
    if !valid_opaque_id(value) {
        return Err("config-not-found".into());
    }
    Ok(value)
}

fn parse_columns(value: &Value) -> Result<Vec<ColumnDraft>, String> {
    let array = value
        .as_array()
        .ok_or_else(|| "payload-invalid".to_string())?;
    if array.is_empty() || array.len() > 128 {
        return Err("payload-invalid".into());
    }
    let mut columns = Vec::with_capacity(array.len());
    for item in array {
        let object = item
            .as_object()
            .ok_or_else(|| "payload-invalid".to_string())?;
        if object.len() != 3
            || !["source", "target", "nullable"]
                .iter()
                .all(|key| object.contains_key(*key))
        {
            return Err("payload-invalid".into());
        }
        let source = text_field(object, "source", 256)?;
        let target = text_field(object, "target", 256)?;
        let nullable = object
            .get("nullable")
            .and_then(Value::as_bool)
            .ok_or_else(|| "payload-invalid".to_string())?;
        columns.push(ColumnDraft::new(source, target, nullable));
    }
    Ok(columns)
}

fn validate_fixed_path(path: &Path, expected_name: &str) -> Result<(), String> {
    if !path.is_absolute() || path.file_name().and_then(|value| value.to_str()) != Some(expected_name) {
        return Err("host-path-invalid".into());
    }
    Ok(())
}

fn valid_source_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 96
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'_' | b'-'))
}

fn valid_opaque_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn valid_review_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        false
    }
}

fn require_columns(conn: &Connection, table: &str, required: &[&str]) -> Result<(), String> {
    let mut statement = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|_| "source-shape-invalid".to_string())?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|_| "source-shape-invalid".to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "source-shape-invalid".to_string())?;
    if required.iter().any(|column| !names.iter().any(|name| name == column)) {
        return Err("source-shape-invalid".into());
    }
    Ok(())
}