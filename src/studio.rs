//! Typed IPC for the existing Open Vetta workflow editor.
//! File operations always use a native picker (or private fixtures in --self-test).
use crate::commands::{Host, confirm, lock};
use opensilk::{
    MAX_SAMPLE, Result, SPIDER, demo,
    engine::{self, Job},
    export_project, local_path, read_text,
    store::write_atomic,
    workflow::compile,
};
use rfd::FileDialog;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::PathBuf, time::Duration};
use tauri::State;

#[tauri::command]
pub async fn studio_init(host: State<'_, Host>) -> Result<Value> {
    let h = host.inner().clone();
    tokio::task::spawn_blocking(move || {
        // Discovery can start subprocesses. Keep unrelated workspace commands responsive.
        let python = engine::interpreter();
        let s = lock(&h)?;
        Ok(
            json!({"html":demo(false),"api":demo(true),"projects":s.lib.list()?,"root":s.lib.base,
            "python":python,"spider":SPIDER.trim_start_matches('\u{feff}'),"testStage":s.stage,
            "visualInput":s.stage == 1 && std::env::args().nth(2).as_deref()==Some("--visual-input")}),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub fn studio_changed(host: State<'_, Host>, value: bool) -> Result<()> {
    lock(&host)?.flow_dirty = value;
    Ok(())
}
#[tauri::command]
pub async fn studio_open(host: State<'_, Host>, key: String) -> Result<Value> {
    let h = host.inner().clone();
    tokio::task::spawn_blocking(move || lock(&h)?.lib.read(&key))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn studio_save(
    host: State<'_, Host>,
    key: String,
    rev: String,
    ir: Value,
) -> Result<Value> {
    let h = host.inner().clone();
    tokio::task::spawn_blocking(move || {
        let s = lock(&h)?;
        let saved = s.lib.save(&ir, &key, &rev)?;
        Ok(json!({"current":saved,"projects":s.lib.list()?}))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn studio_validate(ir: Value) -> Result<Value> {
    Ok(json!(compile(&ir)?))
}
#[tauri::command]
pub async fn studio_run(
    host: State<'_, Host>,
    ticket: u32,
    ir: Value,
    sample: String,
    live: bool,
) -> Result<Value> {
    let plan = compile(&ir)?;
    if live && plan.local_only {
        return Err("本地样本草稿不能联网，请使用本地试跑。".into());
    }
    let h = host.inner().clone();
    tokio::task::spawn_blocking(move || -> Result<()> {
        let test = lock(&h)?.stage != 0;
        if live
            && (test
                || !confirm(
                    "确认联网采集",
                    &format!(
                        "仅采集你确认有权访问的公开页面。起点：{}\n最多 {} 页，同源 GET，不使用代理或 Cookie，遵循 robots.txt。确认开始？",
                        plan.start_url, plan.max_pages
                    ),
                ))
        {
            return Err("已取消联网采集".into());
        }
        let mut s = lock(&h)?;
        if s.job.is_some() {
            return Err("已有工作流正在运行".into());
        }
        if s.cancelled == Some(ticket) {
            return Err("任务已停止".into());
        }
        s.job = Some((ticket, Job::start(&plan, &sample, live)?));
        s.report = None;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;
    loop {
        tokio::time::sleep(Duration::from_millis(70)).await;
        let mut s = lock(&host)?;
        let Some((_, job)) = s.job.as_mut().filter(|(key, _)| *key == ticket) else {
            return Err("任务已停止".into());
        };
        match job.poll() {
            Ok(None) => continue,
            Ok(Some(report)) => {
                let value = report.summary.clone();
                s.report = Some((ticket, report));
                s.job = None;
                return Ok(value);
            }
            Err(e) => {
                s.job = None;
                return Err(e);
            }
        }
    }
}
#[tauri::command]
pub async fn studio_stop(host: State<'_, Host>, ticket: u32) -> Result<()> {
    let mut s = lock(&host)?;
    s.cancelled = Some(ticket);
    if s.job.as_ref().is_some_and(|(key, _)| *key == ticket) {
        s.job = None
    }
    Ok(())
}
fn sandbox(host: &Host) -> Result<Option<PathBuf>> {
    let s = lock(host)?;
    Ok((s.stage != 0).then(|| s.base.clone()))
}
#[tauri::command]
pub async fn sample_file(host: State<'_, Host>) -> Result<Option<String>> {
    let h = host.inner().clone();
    tokio::task::spawn_blocking(move || {
        let file = if let Some(base) = sandbox(&h)? {
            let picked = base.join("pick-sample.txt");
            if picked.is_file() {
                Some(picked)
            } else {
                let path = base.join("fixture.html");
                std::fs::write(&path, demo(false)["sample"].as_str().ok_or("样本无效")?)
                    .map_err(|e| e.to_string())?;
                Some(path)
            }
        } else {
            FileDialog::new()
                .add_filter("UTF-8 样本", &["html", "htm", "txt", "json"])
                .pick_file()
        };
        file.map(|p| read_text(&local_path(&p)?, MAX_SAMPLE))
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn studio_import(host: State<'_, Host>) -> Result<Option<Value>> {
    let h = host.inner().clone();
    tokio::task::spawn_blocking(move || {
        let file = if let Some(base) = sandbox(&h)? {
            Some(base.join("workflow.json"))
        } else {
            FileDialog::new()
                .add_filter("Workflow IR", &["json"])
                .pick_file()
        };
        let Some(path) = file else { return Ok(None) };
        let raw: Value = serde_json::from_str(&read_text(&local_path(&path)?, 256 * 1024)?)
            .map_err(|e| e.to_string())?;
        let ir = if raw["ir"].is_object() {
            &raw["ir"]
        } else {
            &raw
        };
        compile(ir)?;
        Ok(Some(json!({"ir":ir,"imported":true})))
    })
    .await
    .map_err(|e| e.to_string())?
}
pub fn choose_save(host: &Host, stem: &str, ext: &str, bytes: &[u8]) -> Result<Option<PathBuf>> {
    let filename = format!("{stem}.{ext}");
    let file = if let Some(base) = sandbox(host)? {
        Some(base.join(&filename))
    } else {
        FileDialog::new()
            .add_filter(ext, &[ext])
            .set_file_name(filename)
            .save_file()
    };
    let Some(path) = file else { return Ok(None) };
    if path.is_symlink()
        || path
            .extension()
            .is_none_or(|e| !e.eq_ignore_ascii_case(ext))
    {
        return Err(format!("请选择本地 .{ext} 文件"));
    }
    let parent = local_path(path.parent().ok_or("文件夹无效")?)?;
    let dest = parent.join(path.file_name().ok_or("未指定文件名")?);
    write_atomic(&dest, bytes)?;
    Ok(Some(dest))
}
pub async fn choose_save_async(
    host: Host,
    stem: String,
    ext: String,
    bytes: Vec<u8>,
) -> Result<Option<PathBuf>> {
    tokio::task::spawn_blocking(move || choose_save(&host, &stem, &ext, &bytes))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn export_rules(host: State<'_, Host>, ir: Value) -> Result<Option<PathBuf>> {
    compile(&ir)?;
    let bytes = serde_json::to_vec_pretty(&ir).map_err(|e| e.to_string())?;
    choose_save_async(host.inner().clone(), "workflow".into(), "json".into(), bytes).await
}
#[tauri::command]
pub async fn export_pick_sample(
    host: State<'_, Host>,
    ir: Value,
    sample: String,
) -> Result<Option<PathBuf>> {
    if !compile(&ir)?.local_only || sample.trim().is_empty() || sample.len() > 256 * 1024 {
        return Err("请选择有效的本地点选样本，且不能超过 256 KiB。".into());
    }
    // Use a text file so the copy is not inadvertently opened as live HTML.
    // The renderer offers this action only for its generated minimum-structure sample.
    choose_save_async(
        host.inner().clone(),
        "pick-sample".into(),
        "txt".into(),
        sample.into_bytes(),
    )
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResultKind {
    Csv,
    Jsonl,
    Json,
}
#[tauri::command]
pub async fn export_rows(
    host: State<'_, Host>,
    kind: ResultKind,
    ticket: u32,
) -> Result<Option<PathBuf>> {
    let ext = match kind {
        ResultKind::Csv => "csv",
        ResultKind::Jsonl => "jsonl",
        ResultKind::Json => "json",
    };
    let h = host.inner().clone();
    tokio::task::spawn_blocking(move || {
        let bytes = lock(&h)?
            .report
            .as_ref()
            .filter(|(id, report)| *id == ticket && !report.rows.is_empty())
            .ok_or("没有本次试跑的可导出结果，请重新试跑。")?
            .1
            .encode(ext)?;
        choose_save(&h, "items", ext, &bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn generate_project(
    host: State<'_, Host>,
    ir: Value,
    sample: String,
) -> Result<Option<PathBuf>> {
    let p = compile(&ir)?;
    let h = host.inner().clone();
    tokio::task::spawn_blocking(move || {
        let dir = if let Some(base) = sandbox(&h)? {
            Some(base)
        } else {
            FileDialog::new()
                .set_title("选择存放位置，将新建独立 Scrapy 工程")
                .pick_folder()
        };
        dir.map(|d| export_project(&local_path(&d)?, &p, &sample))
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}
