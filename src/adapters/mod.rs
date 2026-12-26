//! O0 Core Adapter Abstraction Boundaries (`docs/PRD.md` §5.6).
//!
//! Decouples OpenSilk business orchestration from concrete third-party drivers
//! and reserves clean extension slots for M1 (WebView2/Playwright live),
//! M2 (AI Agent, Proxy Pool, Tray Scheduler, SMTP/Webhook Notifier), and M3.

use crate::{Result, checkpoint_store::CheckpointRecord};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

// ---------------------------------------------------------------------------
// 1. BrowserDriver — encapsulates WebView2 picking & Playwright execution
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserProbeStatus {
    pub installed: bool,
    pub version: Option<String>,
    pub browser_ready: bool,
    pub hint: String,
}

pub trait BrowserDriver: Send + Sync {
    fn driver_name(&self) -> &'static str;
    fn supports_live_browser(&self) -> bool;
    fn probe(&self) -> Result<BrowserProbeStatus>;
    fn dry_run_sample(
        &self,
        dsl: &Value,
        sample_html: &str,
        resume_offset: usize,
    ) -> Result<Value>;
    fn start_live(
        &self,
        workspace: &Path,
        dsl: &Value,
        options: crate::live_runner::LiveRunOptions,
    ) -> Result<Value>;
}

/// Default Playwright driver backed by `crate::playwright_runner` & `crate::live_runner`.
#[derive(Debug, Default, Clone, Copy)]
pub struct PlaywrightBrowserDriver;

impl BrowserDriver for PlaywrightBrowserDriver {
    fn driver_name(&self) -> &'static str {
        "playwright"
    }

    fn supports_live_browser(&self) -> bool {
        true
    }

    fn probe(&self) -> Result<BrowserProbeStatus> {
        let raw = crate::playwright_runner::probe_playwright()?;
        Ok(BrowserProbeStatus {
            installed: raw
                .get("installed")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            version: raw
                .get("version")
                .and_then(Value::as_str)
                .map(str::to_owned),
            browser_ready: raw
                .get("browserReady")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            hint: raw
                .get("hint")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        })
    }

    fn dry_run_sample(
        &self,
        dsl: &Value,
        sample_html: &str,
        resume_offset: usize,
    ) -> Result<Value> {
        crate::playwright_runner::dry_run_playwright_sample(dsl, sample_html, resume_offset)
    }

    fn start_live(
        &self,
        workspace: &Path,
        dsl: &Value,
        options: crate::live_runner::LiveRunOptions,
    ) -> Result<Value> {
        crate::live_runner::start_live_run(workspace, dsl, options)
    }
}

// ---------------------------------------------------------------------------
// 2. AiProvider — BYOK LLM routing & circuit breaker
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiProviderKind {
    OpenAiCompatible,
    Anthropic,
    Gemini,
    Ollama,
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiCompletionRequest {
    pub model: String,
    pub system_prompt: String,
    pub user_prompt: String,
    pub max_output_tokens: u32,
    pub json_schema: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiCompletionResponse {
    pub content: String,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
}

pub trait AiProvider: Send + Sync {
    fn provider_id(&self) -> &str;
    fn kind(&self) -> AiProviderKind;
    fn complete(&self, req: &AiCompletionRequest) -> Result<AiCompletionResponse>;
}

// ---------------------------------------------------------------------------
// 3. ProxyPool — static/dynamic proxy allocation, scoring & cooldown (§5.5)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyProtocol {
    Http,
    Https,
    Socks5,
}

/// Non-secret metadata for a proxy node. Credentials live exclusively in Windows `keyring`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyEndpoint {
    pub id: String,
    pub protocol: ProxyProtocol,
    pub host: String,
    pub port: u16,
    pub region: Option<String>,
    pub secret_ref: Option<String>,
    pub health_score: f32,
    pub cooldown_until_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyOutcome {
    pub ok: bool,
    pub status_code: Option<u16>,
    pub latency_ms: u32,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyPoolStats {
    pub total: usize,
    pub healthy: usize,
    pub cooling: usize,
    pub disabled: usize,
}

pub trait ProxyPool: Send + Sync {
    fn allocate(
        &self,
        task_id: &str,
        region: Option<&str>,
        sticky_ms: Option<u64>,
    ) -> Result<Option<ProxyEndpoint>>;
    fn report_result(&self, proxy_id: &str, outcome: &ProxyOutcome) -> Result<()>;
    fn release(&self, proxy_id: &str, cooldown_ms: Option<u64>) -> Result<()>;
    fn stats(&self) -> Result<ProxyPoolStats>;
}

// ---------------------------------------------------------------------------
// 4. Notifier — Desktop Toast, SMTP Email, Webhook (§5.6)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotifierChannel {
    Desktop,
    Smtp,
    Webhook,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPayload {
    pub title: String,
    pub body: String,
    pub severity: String,
    pub task_id: Option<String>,
    pub run_id: Option<String>,
}

pub trait Notifier: Send + Sync {
    fn channel(&self) -> NotifierChannel;
    fn notify(&self, msg: &NotificationPayload) -> Result<()>;
    fn test_connection(&self) -> Result<()>;
}

// ---------------------------------------------------------------------------
// 5. Exporter — 5 file formats, SQLite, spider.py, media downloader
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub format: String,
    pub target_path: PathBuf,
    pub task_name: String,
    pub payload: Value,
    pub include_bom: bool,
    pub allow_empty: bool,
}

pub trait Exporter: Send + Sync {
    fn supported_formats(&self) -> &'static [&'static str];
    fn export(&self, req: &ExportRequest) -> Result<Value>;
}

/// Default M0 local atomic file exporter backed by `crate::m1_export`.
#[derive(Debug, Default, Clone, Copy)]
pub struct LocalFileExporter;

impl Exporter for LocalFileExporter {
    fn supported_formats(&self) -> &'static [&'static str] {
        &["xlsx", "csv", "json", "html", "xml"]
    }

    fn export(&self, req: &ExportRequest) -> Result<Value> {
        crate::m1_export::export_m1_to_path(
            &req.format,
            &req.target_path,
            &req.task_name,
            &req.payload,
            req.include_bom,
            req.allow_empty,
        )
    }
}

// ---------------------------------------------------------------------------
// 6. Scheduler — local tray cron/interval scheduler & future cloud slot
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleSpec {
    pub id: String,
    pub task_id: String,
    pub cron_expr: Option<String>,
    pub interval_min: Option<u32>,
    pub overlap_policy: String,
    pub enabled: bool,
    pub next_run_at: Option<String>,
}

pub trait Scheduler: Send + Sync {
    fn scheduler_kind(&self) -> &'static str;
    fn upsert_schedule(&self, spec: &ScheduleSpec) -> Result<()>;
    fn remove_schedule(&self, schedule_id: &str) -> Result<bool>;
    fn list_schedules(&self) -> Result<Vec<ScheduleSpec>>;
}

// ---------------------------------------------------------------------------
// 7. StorageAdapter — unified `opensilk.sqlite` & future external DB slot
// ---------------------------------------------------------------------------

pub trait StorageAdapter: Send + Sync {
    fn backend_name(&self) -> &'static str;
    fn db_path(&self) -> &Path;
    fn execute_store_op(&self, op: &str, payload: &Value) -> Result<Value>;
    fn ingest_dataset(&self, table: &str, dsl: &Value, payload: &Value) -> Result<Value>;
    fn query_datacenter(
        &self,
        table: Option<&str>,
        query: Option<&str>,
        limit: usize,
    ) -> Result<Value>;
    fn save_checkpoint(&self, record: Value) -> Result<CheckpointRecord>;
    fn load_checkpoint(&self, task_id: &str) -> Result<Option<CheckpointRecord>>;
    fn list_checkpoints(&self) -> Result<Vec<CheckpointRecord>>;
    fn clear_checkpoint(&self, task_id: &str) -> Result<bool>;
    fn search_templates_fts(&self, query: &str, limit: usize) -> Result<Vec<Value>>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::SqliteStorageAdapter;

    #[test]
    fn o0_default_adapters_satisfy_contracts() {
        let dir = tempfile::tempdir().unwrap();
        let storage = SqliteStorageAdapter::for_workspace(dir.path());
        assert_eq!(storage.backend_name(), "opensilk-rusqlite");
        assert!(storage.db_path().ends_with("opensilk.sqlite"));

        let boot = storage
            .execute_store_op("bootstrap", &serde_json::json!({}))
            .unwrap();
        assert_eq!(boot["groups"][0]["name"], "默认任务组");

        let hits = storage.search_templates_fts("分页", 10).unwrap();
        assert!(!hits.is_empty(), "FTS5 template search should match seeded templates");

        let exporter = LocalFileExporter;
        assert!(exporter.supported_formats().contains(&"xlsx"));
        assert!(exporter.supported_formats().contains(&"csv"));

        let browser = PlaywrightBrowserDriver;
        assert_eq!(browser.driver_name(), "playwright");
        assert!(browser.supports_live_browser());
    }
}
