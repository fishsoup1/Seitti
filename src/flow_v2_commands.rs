#[path = "plain_html_preview.rs"]
mod plain_html_preview;
use crate::commands::Host;
use opensilk::{
    checkpoint_store::{
        CheckpointRecord, clear_checkpoint, list_checkpoints, load_checkpoint, save_checkpoint,
    },
    dsl_v2::{classify_runtime, validate_dsl_v2},
    dsl_v2_export::export_flow_v2_scrapy_project,
    env_health::check_env_health,
    live_runner::{
        LiveRunOptions, concurrency_advice, control_live_run, enqueue_live_action, live_frame,
        live_trace_shot, poll_live_run_since, start_live_run,
    },
    m1_export::{export_m1_split, export_m1_to_path, open_local_export_target},
    m1_store::m1_store_op,
    m2_runtime::{auto_export_local_file, probe_local_browsers, run_db_adapter, run_file_downloader},
    playwright_runner::{dry_run_playwright_sample, probe_playwright},
    site_sessions::{
        capture_site_session, delete_site_session, fetch_live_page_snapshot, list_site_sessions,
        save_manual_session_cookies,
    },
    sqlite_ingest::{
        compare_dataset_runs, export_dataset_sqlite, ingest_to_sqlite,
        query_sqlite_datacenter_paged, sqlite_cache_get, sqlite_cache_put,
    },
    storage::workspace_db_path,
};
use rfd::FileDialog;
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::{Mutex, OnceLock},
};
use tauri::State;

static LAST_M1_EXPORT_DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

fn m1_export_stem(task_name: &str) -> String {
    let safe_stem: String = task_name
        .trim()
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                || c.is_control()
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    if safe_stem.is_empty() {
        "export".to_string()
    } else {
        safe_stem
    }
}

fn m1_export_save_dialog(ext: &str, stem: &str, title: Option<&str>) -> Option<PathBuf> {
    let mut dialog = FileDialog::new()
        .set_file_name(format!("{stem}.{ext}"))
        .add_filter(&ext.to_uppercase(), &[ext]);
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    if let Ok(guard) = LAST_M1_EXPORT_DIR.get_or_init(Default::default).lock()
        && let Some(prev) = guard.as_ref()
        && prev.is_dir()
    {
        dialog = dialog.set_directory(prev);
    }
    let chosen = dialog.save_file()?;
    if let Some(parent) = chosen.parent()
        && let Ok(mut guard) = LAST_M1_EXPORT_DIR.get_or_init(Default::default).lock()
    {
        *guard = Some(parent.to_path_buf());
    }
    Some(chosen)
}

/// Dedicated no-clobber snapshot picker: always user-driven native save dialog and
/// explicit non-overwrite title; shares M1 stem cleaning, filter and last directory.
pub(crate) fn choose_snapshot_export_save_path(
    task_name: &str,
    format: &str,
) -> Result<Option<PathBuf>, String> {
    let ext = match format {
        "csv" => "csv",
        "json" => "json",
        _ => return Err("unsupported-export-format".to_string()),
    };
    let stem = m1_export_stem(task_name);
    Ok(m1_export_save_dialog(
        ext,
        &stem,
        Some("保存快照导出（不覆盖已有文件）"),
    ))
}

fn workspace_base(host: &State<'_, Host>) -> Result<PathBuf, String> {
    let s = host.lock().map_err(|_| "工作区会话不可用".to_string())?;
    Ok(s.base.clone())
}

pub(crate) fn ordinary_workspace(window:&tauri::WebviewWindow)->Result<PathBuf,String>{
 use tauri::Manager;let host=window.try_state::<Host>().ok_or("工作区不可用。")?;Ok(workspace_db_path(&workspace_base(&host)?))
}

#[tauri::command]
pub fn flow_v2_validate(doc: Value) -> Result<Value, String> {
    let checked = validate_dsl_v2(&doc)?;
    classify_runtime(&checked)
}

#[tauri::command]
pub async fn flow_v2_probe_playwright() -> Result<Value, String> {
    tokio::task::spawn_blocking(probe_playwright)
        .await
        .map_err(|e| format!("探测任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_run_playwright_sample(
    doc: Value,
    sample: String,
    resume_offset: Option<usize>,
) -> Result<Value, String> {
    let offset = resume_offset.unwrap_or(0);
    tokio::task::spawn_blocking(move || dry_run_playwright_sample(&doc, &sample, offset))
        .await
        .map_err(|e| format!("Playwright 试跑任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_save_checkpoint(
    host: State<'_, Host>,
    record: Value,
) -> Result<CheckpointRecord, String> {
    let base = workspace_base(&host)?;
    tokio::task::spawn_blocking(move || save_checkpoint(&base, record))
        .await
        .map_err(|e| format!("保存检查点任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_load_checkpoint(
    host: State<'_, Host>,
    task_id: String,
) -> Result<Option<CheckpointRecord>, String> {
    let base = workspace_base(&host)?;
    tokio::task::spawn_blocking(move || load_checkpoint(&base, &task_id))
        .await
        .map_err(|e| format!("读取检查点任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_list_checkpoints(
    host: State<'_, Host>,
) -> Result<Vec<CheckpointRecord>, String> {
    let base = workspace_base(&host)?;
    tokio::task::spawn_blocking(move || list_checkpoints(&base))
        .await
        .map_err(|e| format!("列出检查点任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_clear_checkpoint(
    host: State<'_, Host>,
    task_id: String,
) -> Result<bool, String> {
    let base = workspace_base(&host)?;
    tokio::task::spawn_blocking(move || clear_checkpoint(&base, &task_id))
        .await
        .map_err(|e| format!("清理检查点任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_ingest_sqlite(
    host: State<'_, Host>,
    doc: Value,
    table_name: String,
    data: Value,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let db_path = workspace_db_path(&base);
    tokio::task::spawn_blocking(move || ingest_to_sqlite(&db_path, &table_name, &doc, &data))
        .await
        .map_err(|e| format!("SQLite 入库任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_query_datacenter(
    host: State<'_, Host>,
    table_name: Option<String>,
    query: Option<String>,
    run_id: Option<i64>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let db_path = workspace_db_path(&base);
    tokio::task::spawn_blocking(move || {
        opensilk::storage::warehouse::query_sqlite_datacenter_filtered(
            &db_path,
            table_name.as_deref(),
            query.as_deref(),
            run_id,
            limit.unwrap_or(50),
            offset.unwrap_or(0),
        )
    })
    .await
    .map_err(|e| format!("数据中心查询异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_delete_datacenter_rows(
    host: State<'_, Host>,
    table_name: String,
    row_hashes: Vec<String>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let db_path = workspace_db_path(&base);
    tokio::task::spawn_blocking(move || {
        opensilk::storage::warehouse::delete_sqlite_datacenter_rows(&db_path, &table_name, &row_hashes)
    })
    .await
    .map_err(|e| format!("删除数据记录异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_task_recent_runs(
    host: State<'_, Host>,
    task_ids: Vec<String>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let db_path = workspace_db_path(&base);
    tokio::task::spawn_blocking(move || {
        opensilk::storage::warehouse::query_task_recent_runs(&db_path, &task_ids)
    })
    .await
    .map_err(|e| format!("查询最近运行记录异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_export_dataset_sqlite(
    host: State<'_, Host>,
    table_name: String,
    target_path: Option<String>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let db_path = workspace_db_path(&base);
    let out = match target_path.filter(|s| !s.trim().is_empty()) {
        Some(p) => PathBuf::from(p),
        None => base.join("exports").join(format!("{table_name}.sqlite")),
    };
    tokio::task::spawn_blocking(move || export_dataset_sqlite(&db_path, &table_name, &out))
        .await
        .map_err(|e| format!("导出独立 SQLite 异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_compare_dataset_runs(
    host: State<'_, Host>,
    table_name: String,
    run_id_a: i64,
    run_id_b: i64,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let db_path = workspace_db_path(&base);
    tokio::task::spawn_blocking(move || {
        compare_dataset_runs(&db_path, &table_name, run_id_a, run_id_b)
    })
    .await
    .map_err(|e| format!("历史批次对比异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_cache_put(
    host: State<'_, Host>,
    namespace: String,
    key: String,
    value: Value,
    ttl_sec: Option<u64>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let db_path = workspace_db_path(&base);
    tokio::task::spawn_blocking(move || {
        sqlite_cache_put(&db_path, &namespace, &key, &value, ttl_sec.unwrap_or(3600))
    })
    .await
    .map_err(|e| format!("TTL 缓存写入异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_cache_get(
    host: State<'_, Host>,
    namespace: String,
    key: String,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let db_path = workspace_db_path(&base);
    tokio::task::spawn_blocking(move || sqlite_cache_get(&db_path, &namespace, &key))
        .await
        .map_err(|e| format!("TTL 缓存读取异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_m1_store(
    host: State<'_, Host>,
    ordinary: State<'_, crate::ordinary_task_commands::OrdinaryProject>,
    op: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let db_path = workspace_db_path(&base);
    let body = payload.unwrap_or_else(|| json!({}));
    let store=ordinary.store.clone();
    tokio::task::spawn_blocking(move || {
        if op=="task_catalog_lookup"{return crate::ordinary_task_bridge::lifecycle::catalog(&db_path,&body)}
        if op=="task_recycle_batch" && body["mode"]=="archive"{return crate::ordinary_task_bridge::lifecycle::while_archiving(&store.ok_or("普通任务库不可用，未归档。")?,&body,||m1_store_op(&db_path,&op,&body))}
        m1_store_op(&db_path, &op, &body)
    })
        .await
        .map_err(|e| format!("M1 存储任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_m1_export(
    host: State<'_, Host>,
    format: String,
    task_name: String,
    payload: Value,
    target_path: Option<String>,
    include_bom: Option<bool>,
    allow_empty: Option<bool>,
    split_rows: Option<usize>,
) -> Result<Value, String> {
    let (base, stage) = {
        let s = host.lock().map_err(|_| "工作区会话不可用".to_string())?;
        (s.base.clone(), s.stage)
    };
    let bom = include_bom.unwrap_or(true);
    let empty_ok = allow_empty.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let ext = format.trim().to_ascii_lowercase();
        if let Some(each)=split_rows {
            if target_path.is_some(){return Err("拆分导出仅接受用户选定的父目录。".into());}
            let parent=if stage>0 {let p=base.join("exports");std::fs::create_dir_all(&p).map_err(|e|e.to_string())?;p} else {
                let Some(p)=FileDialog::new().set_title("选择父目录：将在里面新建独立分片文件夹").pick_folder() else {return Ok(json!({"ok":false,"cancelled":true}));};p
            };
            return export_m1_split(&ext,&parent,&task_name,&payload,bom,each);
        }
        let stem = m1_export_stem(&task_name);
        let resolved: PathBuf = if let Some(explicit) = target_path
            && !explicit.trim().is_empty()
        {
            PathBuf::from(explicit)
        } else if stage > 0 {
            base.join("exports").join(format!("{stem}.{ext}"))
        } else {
            let Some(chosen) = m1_export_save_dialog(&ext, &stem, None) else {
                return Ok(json!({ "ok": false, "cancelled": true }));
            };
            chosen
        };
        export_m1_to_path(&ext, &resolved, &task_name, &payload, bom, empty_ok)
    })
    .await
    .map_err(|e| format!("M1 导出任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_m1_open_path(
    path: String,
    reveal_folder: Option<bool>,
) -> Result<bool, String> {
    let reveal = reveal_folder.unwrap_or(false);
    tokio::task::spawn_blocking(move || open_local_export_target(&PathBuf::from(path), reveal))
        .await
        .map_err(|e| format!("打开本机路径异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_m2_auto_export(req: Value) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || auto_export_local_file(&req))
        .await
        .map_err(|e| format!("自动导出任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_m2_db_adapter(req: Value) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || run_db_adapter(&req))
        .await
        .map_err(|e| format!("数据库导出任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_m2_download(req: Value) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || run_file_downloader(&req))
        .await
        .map_err(|e| format!("文件下载任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_m2_probe_browsers() -> Result<Value, String> {
    tokio::task::spawn_blocking(probe_local_browsers)
        .await
        .map_err(|e| format!("浏览器环境检测异常：{e}"))
}

#[tauri::command]
pub async fn flow_v2_env_health(host: State<'_, Host>) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    tokio::task::spawn_blocking(move || check_env_health(&base))
        .await
        .map_err(|e| format!("环境体检任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_concurrency_advice() -> Result<Value, String> {
    tokio::task::spawn_blocking(concurrency_advice)
        .await
        .map_err(|e| format!("并发建议任务异常：{e}"))
}

#[tauri::command]
pub async fn flow_v2_probe_python(path: Option<String>) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || opensilk::env_health::probe_python_path(path.as_deref()))
        .await
        .map_err(|e| format!("Python 探测任务异常：{e}"))
}

#[tauri::command]
pub async fn flow_v2_pick_python() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| {
        let mut dialog = FileDialog::new().set_title("选择项目 Python 解释器");
        if cfg!(windows) {
            dialog = dialog.add_filter("Python 解释器", &["exe"]);
        }
        Ok(dialog.pick_file().map(|p| p.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| format!("选择 Python 解释器异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_start_live_run(
    host: State<'_, Host>,
    doc: Value,
    options: Option<Value>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let opts: LiveRunOptions = options
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| format!("运行参数格式非法：{e}"))?
        .unwrap_or_default();
    tokio::task::spawn_blocking(move || start_live_run(&base, &doc, opts))
        .await
        .map_err(|e| format!("启动真网页采集任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_poll_live_run(
    run_id: String,
    since_event: Option<usize>,
    since_preview: Option<u64>,
    since_trace: Option<u64>,
) -> Result<Value, String> {
    let since = since_event.unwrap_or(0);
    tokio::task::spawn_blocking(move || poll_live_run_since(&run_id, since, since_preview, since_trace))
        .await
        .map_err(|e| format!("轮询真网页任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_control_live_run(
    run_id: String,
    action: String,
) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || control_live_run(&run_id, &action))
        .await
        .map_err(|e| format!("控制真网页任务异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_live_frame(run_id: String, since_seq: Option<u64>) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || live_frame(&run_id, since_seq))
        .await
        .map_err(|e| format!("读取实时网页画面异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_live_trace_shot(run_id: String, trace_id: u64) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || live_trace_shot(&run_id, trace_id))
        .await
        .map_err(|e| format!("读取步骤执行截图异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_live_action(run_id: String, action: Value) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || enqueue_live_action(&run_id, &action))
        .await
        .map_err(|e| format!("发送预览交互异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_capture_site_session(
    host: State<'_, Host>,
    url: String,
    task_id: Option<String>,
    options: Option<Value>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let tid = task_id.unwrap_or_default();
    let opts = options.unwrap_or_else(|| json!({}));
    tokio::task::spawn_blocking(move || capture_site_session(&base, &url, &tid, &opts))
        .await
        .map_err(|e| format!("捕获站点登录态异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_save_site_session_cookies(
    host: State<'_, Host>,
    domain: String,
    task_id: Option<String>,
    cookies: Value,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let tid = task_id.unwrap_or_default();
    tokio::task::spawn_blocking(move || save_manual_session_cookies(&base, &domain, &tid, &cookies))
        .await
        .map_err(|e| format!("保存站点会话 Cookie 异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_list_site_sessions(host: State<'_, Host>) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    tokio::task::spawn_blocking(move || list_site_sessions(&base))
        .await
        .map_err(|e| format!("查询站点会话异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_delete_site_session(
    host: State<'_, Host>,
    id: String,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    tokio::task::spawn_blocking(move || delete_site_session(&base, &id))
        .await
        .map_err(|e| format!("删除站点会话异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_fetch_live_snapshot(
    host: State<'_, Host>,
    url: String,
    task_id: Option<String>,
    options: Option<Value>,
) -> Result<Value, String> {
    if options.as_ref().and_then(|v|v.get("plainDocumentOnly")).and_then(Value::as_bool)==Some(true) {
        let html = plain_html_preview::read(&url).await?;
        return Ok(json!({"url":url,"html":html}));
    }
    let base = workspace_base(&host)?;
    let tid = task_id.unwrap_or_default();
    let opts = options.unwrap_or_else(|| json!({}));
    tokio::task::spawn_blocking(move || fetch_live_page_snapshot(&base, &url, &tid, &opts))
        .await
        .map_err(|e| format!("抓取实页渲染 DOM 异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_export_scrapy_project(
    doc: Value,
    output_dir: String,
) -> Result<Value, String> {
    let target = PathBuf::from(output_dir);
    tokio::task::spawn_blocking(move || export_flow_v2_scrapy_project(&doc, &target))
        .await
        .map_err(|e| format!("导出独立 Scrapy 工程异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_proxy_pool(
    host: State<'_, Host>,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let p = payload.unwrap_or_else(|| json!({}));
    tokio::task::spawn_blocking(move || opensilk::proxy_pool::proxy_pool_action(&base, &action, &p))
        .await
        .map_err(|e| format!("代理池操作异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_usage_quotas(refresh: Option<bool>) -> Result<Value, String> {
    opensilk::usage_quotas::fetch_usage_quotas(refresh.unwrap_or(false)).await
}

#[tauri::command]
pub async fn flow_v2_workspace_pr(host: State<'_, Host>) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    tokio::task::spawn_blocking(move || opensilk::git_pr::workspace_pr_status(&base))
        .await
        .map_err(|e| format!("PR 状态查询异常：{e}"))
}

#[tauri::command]
pub async fn flow_v2_scheduler(
    host: State<'_, Host>,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let p = payload.unwrap_or_else(|| json!({}));
    tokio::task::spawn_blocking(move || opensilk::scheduler::scheduler_action(&base, &action, &p))
        .await
        .map_err(|e| format!("定时调度操作异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_workbench_settings(
    window: tauri::WebviewWindow,
    host: State<'_, Host>,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    if action == "open_data_folder" {
        let base = workspace_base(&host)?;
        let opened = tokio::task::spawn_blocking(move || open_local_export_target(&base, false))
            .await
            .map_err(|e| format!("打开数据目录异常：{e}"))??;
        return Ok(json!({ "ok": opened }));
    }
    let base = workspace_base(&host)?;
    let p = payload.unwrap_or_else(|| json!({}));
    let out = tokio::task::spawn_blocking(move || {
        opensilk::workbench_settings::workbench_settings_action(&base, &action, &p)
    })
    .await
    .map_err(|e| format!("工作台设置操作异常：{e}"))??;
    if matches!(out["settings"]["appearance"].as_object().map(|_| ()), Some(())) {
        if let Some(always_on_top) = out["settings"]["appearance"]["alwaysOnTop"].as_bool() {
            window
                .set_always_on_top(always_on_top)
                .map_err(|e| e.to_string())?;
        }
        if let Some(zoom) = out["settings"]["appearance"]["zoom"].as_f64() {
            window.set_zoom(zoom).map_err(|e| e.to_string())?;
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn flow_v2_remote_control(
    host: State<'_, Host>,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let p = payload.unwrap_or_else(|| json!({}));
    tokio::task::spawn_blocking(move || {
        opensilk::remote_control::remote_control_action(&base, &action, &p)
    })
    .await
    .map_err(|e| format!("手机控制操作异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_notifier(
    host: State<'_, Host>,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let p = payload.unwrap_or_else(|| json!({}));
    tokio::task::spawn_blocking(move || opensilk::notifier::notifier_action(&base, &action, &p))
        .await
        .map_err(|e| format!("通知配置操作异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_ai_agent(
    host: State<'_, Host>,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let p = payload.unwrap_or_else(|| json!({}));
    tokio::task::spawn_blocking(move || opensilk::ai_agent::ai_agent_action(&base, &action, &p))
        .await
        .map_err(|e| format!("AI Agent 操作异常：{e}"))?
}

#[tauri::command]
pub async fn flow_v2_extensions(
    host: State<'_, Host>,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let base = workspace_base(&host)?;
    let p = payload.unwrap_or_else(|| json!({}));
    tokio::task::spawn_blocking(move || opensilk::extensions::extensions_action(&base, &action, &p))
        .await
        .map_err(|e| format!("扩展管理操作异常：{e}"))?
}
