#![recursion_limit = "256"]

pub mod adapters;
pub mod ai_agent;
pub mod checkpoint_store;
pub mod dsl_v2;
pub mod dsl_v2_export;
pub mod engine;
pub mod env_health;
pub mod extensions;
pub mod git_pr;
pub mod live_runner;
pub mod mcp_local_grants;
pub mod mcp_local_stdio;
pub mod mcp_task_query;
pub mod usage_quotas;
pub mod m1_export;
pub mod ordinary_snapshot_file_export;
pub mod m1_store;
pub mod m2_runtime;
pub mod memory_guard;
pub use opensilk_phase4 as local_parallel_demo;
#[cfg(feature = "model-client")]
pub mod annotation_contract;
#[cfg(feature = "model-client")]
pub mod model_client;
pub mod model_jailbreak;
#[cfg(feature = "model-client")]
pub mod model_profiles;
#[cfg(feature = "model-client")]
pub mod provider_auth;
pub mod notifier;
pub mod playwright_runner;
pub mod remote_control;
pub mod proxy_pool;
pub mod proxy_sources;
pub mod scheduler;
pub mod secret_vault;
#[cfg(feature = "desktop")]
pub mod ordinary_database_export_plan;
#[cfg(feature = "desktop")]
pub mod ordinary_database_export_transport;
#[cfg(feature = "desktop")]
pub mod ordinary_database_export_service;
#[cfg(feature = "desktop")]
pub mod ordinary_database_export_host;
#[cfg(feature = "desktop")]
pub mod ordinary_database_export_recurring;
pub mod site_sessions;
pub mod sqlite_ingest;
pub mod storage;
pub mod store;
pub mod workbench_settings;
pub mod workflow;
use serde_json::{Value, json};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};
use workflow::Plan;

pub type Result<T> = std::result::Result<T, String>;

#[cfg(feature = "desktop")]
pub fn is_local_tauri_url(url: &tauri::Url) -> bool {
    matches!(
        (url.scheme(), url.host_str()),
        ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))
    ) && url.port().is_none()
        && matches!(url.path(), "/" | "/index.html")
}
pub const SPIDER: &str = include_str!("spider.py.in");
pub const MAX_SAMPLE: usize = 1024 * 1024;
pub fn local_path(path: &Path) -> Result<PathBuf> {
    fn accepted(p: &Path) -> bool {
        if !p.is_absolute() {
            return false;
        }
        #[cfg(windows)]
        if !matches!(
            p.components().next(),
            Some(std::path::Component::Prefix(pre))
                if matches!(
                    pre.kind(),
                    std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)
                )
        ) {
            return false;
        }
        true
    }
    if !accepted(path) {
        return Err("请选择本机绝对路径，不支持网络或设备路径。".into());
    }
    let absolute = fs::canonicalize(path).map_err(|e| format!("找不到本地路径：{e}"))?;
    if !accepted(&absolute) {
        return Err("请选择本机绝对路径，不支持网络或设备路径。".into());
    }
    Ok(absolute)
}
pub fn read_text(file: &Path, limit: usize) -> Result<String> {
    let f = fs::File::open(file).map_err(|e| e.to_string())?;
    if !f.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err("请选择普通文件".into());
    }
    let mut buf = String::new();
    f.take((limit + 1) as u64)
        .read_to_string(&mut buf)
        .map_err(|_| "需要 UTF-8 文本")?;
    if buf.len() > limit {
        return Err("文件过大".into());
    }
    Ok(buf.trim_start_matches('\u{feff}').into())
}
pub fn demo(api: bool) -> Value {
    let (ir, sample) = if api {
        (
            include_str!("../examples/api.json"),
            include_str!("../examples/sample.json"),
        )
    } else {
        (
            include_str!("../examples/books.json"),
            include_str!("../examples/books.html"),
        )
    };
    json!({"ir":serde_json::from_str::<Value>(ir.trim_start_matches('\u{feff}')).unwrap(),"sample":sample.trim_start_matches('\u{feff}')})
}
pub fn project_files(plan: &Plan, sample: &str) -> Result<Vec<(String, String)>> {
    if sample.len() > MAX_SAMPLE {
        return Err("样本不得超过 1 MiB".into());
    }
    let sample_file = if plan.items_key.is_empty() {
        "sample.html"
    } else {
        "sample.json"
    };
    let usage = if plan.local_only {
        "此工作流只能用本机样本，不能使用 --live。"
    } else {
        "需要已获授权的公开页面时，核对 rules.json 后显式执行 python -I -X utf8 spider.py --live --output live.jsonl。"
    };
    let pretty = |v: Value| serde_json::to_string_pretty(&v).map_err(|e| e.to_string());
    Ok(vec![
      ("workflow.json".into(),pretty(plan.as_ir())?),
      ("rules.json".into(),pretty(json!(plan))?),
      ("spider.py".into(),SPIDER.trim_start_matches('\u{feff}').into()),
      ("requirements.txt".into(),"Scrapy>=2.13,<3\n".into()),
      (sample_file.into(),sample.into()),
      ("说明.txt".into(),format!("Python 3.11+ / Scrapy 2.13+。先运行 python -I -X utf8 spider.py 做离线样本验证，结果写入 items.jsonl。\n{usage}\n不覆盖已有结果，每次更换输出文件名。遵循 robots.txt；不使用代理、Cookie 或跨域跳转。\nworkflow.json 为可重新导入的静态 Workflow IR；规则执行以 rules.json 为准，修改工作流后请重新生成。\n"))
    ])
}
pub fn write_generated(dir: &Path, plan: &Plan, sample: &str) -> Result<()> {
    use std::io::Write;
    for (file, content) in project_files(plan, sample)? {
        fs::File::create_new(dir.join(file))
            .and_then(|mut f| f.write_all(content.as_bytes()))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
pub fn export_project(parent: &Path, plan: &Plan, sample: &str) -> Result<PathBuf> {
    let dir = tempfile::Builder::new()
        .prefix("scrapy-")
        .tempdir_in(parent)
        .map_err(|e| e.to_string())?;
    write_generated(dir.path(), plan, sample)?;
    Ok(dir.keep())
}
