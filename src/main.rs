#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod commands;
mod code_task_import_commands;
mod flow_v2_commands;
mod local_parallel_demo_commands;
mod ordinary_task_bridge;
mod ordinary_task_commands;
mod ordinary_local_review_protocol;
mod ordinary_local_review_commands;
mod ordinary_schedule_control;
mod ordinary_schedule_runner;
mod ordinary_schedule_runtime;
mod ordinary_schedule_commands;
mod ordinary_database_export_commands;
mod mcp_local_grant_admin;
mod mcp_local_grant_commands;
mod model_draft;
mod resource_library;
mod runtime_environments_commands;
mod public_fields;
mod studio;
mod system_tools;
mod tray;
mod browser_sidebar;
mod web_lab;
use commands::*;
use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use studio::*;
use tauri::{
    AppHandle, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent,
    webview::PageLoadEvent,
    window::Color,
};

pub(crate) const WORKBENCH_THEME: tauri::Theme = tauri::Theme::Light;
// Matches --rail-surface (#F6F7F9) so the webview never flashes the old dark frame while loading.
const WORKBENCH_BG: Color = Color(0xf6, 0xf7, 0xf9, 0xff);

#[tauri::command]
fn win_drag(window: tauri::WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_minimize(window: tauri::WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_toggle_maximize(window: tauri::WebviewWindow) -> Result<bool, String> {
    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
    if maximized {
        window.unmaximize().map_err(|e| e.to_string())?;
    } else {
        window.maximize().map_err(|e| e.to_string())?;
    }
    Ok(!maximized)
}

#[tauri::command]
fn win_is_maximized(window: tauri::WebviewWindow) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_close(window: tauri::WebviewWindow) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_quit(app: AppHandle, force_quit: tauri::State<'_, Arc<AtomicBool>>) -> Result<(), String> {
    force_quit.store(true, Ordering::SeqCst);
    app.exit(0);
    Ok(())
}

fn window(app: &AppHandle, label: &str, base: &Path, hidden: bool) -> Result<(), String> {
    use tauri::Manager;
    let revealed = Arc::new(AtomicBool::new(hidden));
    let reveal_on_load = revealed.clone();
    let win = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("Seitti  ·  个人采集工作台")
        .theme(Some(WORKBENCH_THEME))
        .background_color(WORKBENCH_BG)
        .decorations(false)
        .shadow(true)
        .inner_size(1360., 845.)
        .min_inner_size(1010., 666.)
        .visible(false)
        .focused(false)
        .devtools(false)
        .data_directory(base.join("cache"))
        .disable_drag_drop_handler()
        .on_download(|_, _| false)
        .on_navigation(|u| opensilk::is_local_tauri_url(u) || u.as_str() == "about:blank")
        .on_page_load(move |w, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished)
                && !reveal_on_load.swap(true, Ordering::AcqRel)
            {
                let _ = w.show();
                if w.label()=="main"&&w.is_visible().unwrap_or(false){ordinary_schedule_commands::set_open(w.app_handle(),true);}
                let _ = w.set_focus();
            }
        })
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()
        .map_err(|e| e.to_string())?;
    if !hidden {
        let fallback = win.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(550)).await;
            if !revealed.swap(true, Ordering::AcqRel) {
                let _ = fallback.show();
                if fallback.label()=="main"&&fallback.is_visible().unwrap_or(false){ordinary_schedule_commands::set_open(fallback.app_handle(),true);}
                let _ = fallback.set_focus();
            }
        });
    }
    Ok(())
}

#[tauri::command]
fn finish_test(
    host: tauri::State<'_, Host>,
    window: tauri::WebviewWindow,
    mut data: Value,
) -> Result<(), String> {
    {
        let mut s = lock(&host)?;
        if s.stage == 0 || s.result.is_some() {
            return Err("非自测进程".into());
        }
        if s.stage == 1 && data["ok"] == true && data["flowV2"].is_object() {
            let wh_db = opensilk::storage::workspace_db_path(&s.base);
            match opensilk::sqlite_ingest::inspect_sqlite_warehouse(&wh_db) {
                Ok(summary)
                    if summary["tables"]["scraped_items"]["count"].as_u64() == Some(6) =>
                {
                    data["flowV2"]["verifiedWarehouseRows"] = json!(6);
                }
                Ok(other) => {
                    data["ok"] = json!(false);
                    data["step"] = json!("flow-v2-warehouse-verification");
                    data["error"] = json!(format!("unexpected warehouse state: {other}"));
                }
                Err(error) => {
                    data["ok"] = json!(false);
                    data["step"] = json!("flow-v2-warehouse-verification");
                    data["error"] = json!(error);
                }
            }
        }
        s.result = Some(data);
    }
    window.close().map_err(|e| e.to_string())
}
#[derive(Default)]
struct Audit {
    results: Vec<Value>,
    reopen: bool,
    closed: u8,
}
fn launch(smoke: bool) -> Result<Value, String> {
    let temp = if smoke {
        Some(
            tempfile::Builder::new()
                .prefix("cc-desktop-")
                .tempdir()
                .map_err(|e| e.to_string())?,
        )
    } else {
        None
    };
    let base = if let Some(d) = &temp {
        d.path().to_owned()
    } else if let Some(dir) = env::var_os("CC_SCRAPY_WORKSPACE") {
        PathBuf::from(dir)
    } else {
        env::current_exe()
            .map_err(|e| e.to_string())?
            .parent()
            .ok_or("程序目录无效")?
            .join("workspace")
    };
    let host = Arc::new(Mutex::new(Session::open(base.clone(), u8::from(smoke))?));
    let tick = Arc::downgrade(&host);
    let initial = base.clone();
    let audit = Arc::new(Mutex::new(Audit::default()));
    let result = audit.clone();
    let force_quit = Arc::new(AtomicBool::new(false));
    let force_quit_setup = force_quit.clone();
    let local_parallel_demo = local_parallel_demo_commands::build_service()?;
    ordinary_schedule_commands::register_export_hooks(
        ordinary_database_export_commands::set_open,
        ordinary_database_export_commands::shutdown,
    );
    let runtime_python = || opensilk::playwright_runner::playwright_interpreter().map(|executable| {
        runtime_environments::PythonRuntime::with_executable(
            executable,
            &[std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))],
        )
    });
    let pool = tauri::Builder::default()
        .manage(host.clone())
        .manage(force_quit.clone())
        .manage(local_parallel_demo)
        .manage(runtime_environments_commands::RuntimeEnvironmentService::with_python_discovery(runtime_python))
        .invoke_handler(tauri::generate_handler![
            runtime_environments_commands::runtime_environment_system_info,
            runtime_environments_commands::runtime_environment_list,
            runtime_environments_commands::runtime_environment_create,
            runtime_environments_commands::runtime_environment_update,
            runtime_environments_commands::runtime_environment_set_default,
            runtime_environments_commands::runtime_environment_delete,
            runtime_environments_commands::runtime_environment_detect_browsers,
            runtime_environments_commands::runtime_environment_probe,
            runtime_environments_commands::runtime_environment_engine_status,
            runtime_environments_commands::runtime_environment_install_engine,
            runtime_environments_commands::runtime_environment_pick_executable,
            ordinary_task_commands::ordinary_task_action,
            mcp_local_grant_commands::ordinary_mcp_read_grant_action,
            ordinary_local_review_commands::ordinary_local_review_v1,
            ordinary_schedule_commands::ordinary_schedule_action,
            ordinary_database_export_commands::ordinary_database_export_action,
            local_parallel_demo_commands::local_parallel_demo_state,
            local_parallel_demo_commands::local_parallel_demo_set_config,
            local_parallel_demo_commands::local_parallel_demo_rollback_config,
            local_parallel_demo_commands::local_parallel_demo_reset_config,
            local_parallel_demo_commands::local_parallel_demo_start,
            local_parallel_demo_commands::local_parallel_demo_pause,
            local_parallel_demo_commands::local_parallel_demo_resume,
            local_parallel_demo_commands::local_parallel_demo_stop,
            local_parallel_demo_commands::local_parallel_demo_stop_acceleration,
            local_parallel_demo_commands::local_parallel_demo_resolve_block,
            local_parallel_demo_commands::local_parallel_demo_output,
            resource_library::resource_library,
            studio_init,
            studio_changed,
            studio_open,
            studio_save,
            studio_validate,
            model_draft::draft_model_profiles,
            model_draft::draft_model_save,
            model_draft::draft_model_remove,
            model_draft::draft_model_prefer,
            model_draft::model_jailbreak_list,
            model_draft::model_jailbreak_save,
            model_draft::model_jailbreak_remove,
            model_draft::draft_suggest,
            model_draft::draft_code_annotations,
            model_draft::provider_cli_list,
            model_draft::provider_cli_auth_start,
            model_draft::provider_cli_auth_poll,
            model_draft::provider_cli_auth_submit,
            model_draft::provider_cli_auth_cancel,
            model_draft::provider_cli_logout,
            model_draft::provider_cli_prefer,
            model_draft::provider_cli_install,
            model_draft::provider_cli_check_update,
            model_draft::provider_cli_update,
            model_draft::provider_openrouter_oauth_start,
            model_draft::provider_openrouter_oauth_poll,
            model_draft::provider_openrouter_oauth_cancel,
            model_draft::provider_open_external_url,
            model_draft::provider_test_http,
            studio_run,
            studio_stop,
            sample_file,
            export_pick_sample,
            studio_import,
            export_rules,
            public_fields::export_public_fields,
            public_fields::export_local_field_config,
            export_rows,
            generate_project,
            system_tools::system_displays,
            system_tools::system_idle,
            browser_sidebar::browser_sidebar_action,
            web_lab::open_web_lab,
            web_lab::pick_web_lab,
            web_lab::export_web_lab_element,
            flow_v2_commands::flow_v2_validate,
            flow_v2_commands::flow_v2_probe_playwright,
            flow_v2_commands::flow_v2_run_playwright_sample,
            flow_v2_commands::flow_v2_save_checkpoint,
            flow_v2_commands::flow_v2_load_checkpoint,
            flow_v2_commands::flow_v2_list_checkpoints,
            flow_v2_commands::flow_v2_clear_checkpoint,
            flow_v2_commands::flow_v2_ingest_sqlite,
            flow_v2_commands::flow_v2_query_datacenter,
            flow_v2_commands::flow_v2_delete_datacenter_rows,
            flow_v2_commands::flow_v2_task_recent_runs,
            flow_v2_commands::flow_v2_cache_put,
            flow_v2_commands::flow_v2_cache_get,
            flow_v2_commands::flow_v2_m1_store,
            flow_v2_commands::flow_v2_m1_export,
            flow_v2_commands::flow_v2_m1_open_path,
            flow_v2_commands::flow_v2_m2_auto_export,
            flow_v2_commands::flow_v2_m2_db_adapter,
            flow_v2_commands::flow_v2_m2_download,
            flow_v2_commands::flow_v2_m2_probe_browsers,
            flow_v2_commands::flow_v2_env_health,
            flow_v2_commands::flow_v2_concurrency_advice,
            flow_v2_commands::flow_v2_probe_python,
            flow_v2_commands::flow_v2_pick_python,
            flow_v2_commands::flow_v2_start_live_run,
            flow_v2_commands::flow_v2_poll_live_run,
            flow_v2_commands::flow_v2_control_live_run,
            flow_v2_commands::flow_v2_live_frame,
            flow_v2_commands::flow_v2_live_trace_shot,
            flow_v2_commands::flow_v2_live_action,
            flow_v2_commands::flow_v2_capture_site_session,
            flow_v2_commands::flow_v2_save_site_session_cookies,
            flow_v2_commands::flow_v2_list_site_sessions,
            flow_v2_commands::flow_v2_delete_site_session,
            flow_v2_commands::flow_v2_fetch_live_snapshot,
            flow_v2_commands::flow_v2_export_scrapy_project,
            flow_v2_commands::flow_v2_export_dataset_sqlite,
            flow_v2_commands::flow_v2_compare_dataset_runs,
            flow_v2_commands::flow_v2_proxy_pool,
            flow_v2_commands::flow_v2_usage_quotas,
            flow_v2_commands::flow_v2_workspace_pr,
            flow_v2_commands::flow_v2_scheduler,
            flow_v2_commands::flow_v2_workbench_settings,
            flow_v2_commands::flow_v2_remote_control,
            flow_v2_commands::flow_v2_notifier,
            flow_v2_commands::flow_v2_ai_agent,
            flow_v2_commands::flow_v2_extensions,
            win_drag,
            win_minimize,
            win_toggle_maximize,
            win_is_maximized,
            win_close,
            win_quit,
            code_task_import_commands::code_task_import_v1,
            code_task_import_commands::code_task_flow_v1,
            finish_test
        ])
        .setup(move |app| {
            { use tauri::Manager;
              // The self-test must use its disposable workspace even when the
              // desktop profile exists. Archive locks must never reach real tasks.
              let local_data = if smoke {
                  Some(initial.join("app-data"))
              } else {
                  app.path().app_local_data_dir().ok()
              };
              app.manage(ordinary_task_commands::OrdinaryProject::new(
                  PathBuf::from(env!("CARGO_MANIFEST_DIR")), local_data.clone(),
              ));
              if !smoke { if let Some(dir)=local_data.as_ref(){
                  let runtime=ordinary_schedule_runtime::ScheduleRuntime::new(
                      opensilk::storage::workspace_db_path(&initial),
                      initial.join("ordinary-schedules-v1").join("schedules.sqlite"),
                      PathBuf::from(env!("CARGO_MANIFEST_DIR")),
                      dir.join("ordinary-tasks-v1"));
                  let _=runtime.launch();
                  app.manage(ordinary_schedule_commands::ScheduleHost(runtime));
                  let (export_ws,export_store,export_sidecar)=ordinary_database_export_commands::production_paths(&initial,dir);
                  let export_host=match ordinary_database_export_commands::production_host(&export_ws,&export_store,&export_sidecar){
                      Ok(host)=>Some(Arc::new(host)),
                      Err(error)=>{eprintln!("ordinary database export host unavailable: {error}");None}
                  };
                  app.manage(ordinary_database_export_commands::ExportHostState(export_host.clone()));
                  if let Some(host)=export_host {
                      tauri::async_runtime::spawn(async move {
                          loop {
                              if host.is_shutdown(){break;}
                              let tick_host=host.clone();
                              let _=tauri::async_runtime::spawn_blocking(move||tauri::async_runtime::block_on(tick_host.tick_if_open())).await;
                              tokio::time::sleep(Duration::from_millis(400)).await;
                          }
                      });
                  }
              }}
              let flow_parser_dir = local_data.as_ref().map(|dir| dir.join("code-flow-parser-v1"));
              app.manage(code_task_import_commands::CodeTaskImportHost::new_lazy_production(local_data.as_ref().map(|dir| dir.join(code_task_import_commands::STORE_SUBDIR)))
                  .with_parser_discovery(move || code_task_import_commands::code_task_flow::StaticParserConfig {
                      python_path: opensilk::engine::interpreter(),
                      runtime_dir: flow_parser_dir.clone(),
                  }));
            }
            let start_minimized = !smoke && env::args().any(|a| a == "--minimized");
            window(app.handle(), "main", &initial, smoke || start_minimized)?;
            if !smoke {
                {
                    use tauri::Manager;
                    let saved_window_settings = opensilk::workbench_settings::load_workbench_settings(&initial);
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.set_always_on_top(saved_window_settings.appearance.always_on_top);
                        let _ = win.set_zoom(saved_window_settings.appearance.zoom);
                    }
                    let _ = opensilk::workbench_settings::apply_sleep_mode_setting(
                        &saved_window_settings.general.prevent_sleep,
                    );
                }
                let _ = tray::setup_system_tray(app.handle(), force_quit_setup.clone());
                let warm_base = initial.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let _ = opensilk::engine::interpreter();
                    let _ = opensilk::scheduler::load_desktop_prefs(&warm_base);
                    opensilk::remote_control::restore_remote_server(&warm_base);
                    opensilk::provider_auth::prewarm_cli_providers(warm_base);
                });
                let sched_ws = initial.clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        tokio::time::sleep(Duration::from_secs(15)).await;
                        let ws = sched_ws.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            opensilk::workbench_settings::tick_sleep_prevention(&ws);
                            opensilk::scheduler::tick_due_schedules(&ws)
                        }).await;
                    }
                });
            }
            if smoke {
                let control = app.handle().clone();
                let smoke_tick = tick.clone();
                tauri::async_runtime::spawn(async move {
                    let deadline = Instant::now() + Duration::from_secs(150);
                    loop {
                        tokio::time::sleep(Duration::from_millis(160)).await;
                        if Instant::now() > deadline {
                            control.exit(3);
                            break;
                        }
                        let Some(host) = smoke_tick.upgrade() else { break };
                        let Ok(s) = host.lock() else { break };
                        if s.closing {
                            continue;
                        }
                    }
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .map_err(|e| e.to_string())?;
    let status = pool.run_return(move |app, event| match event {
        RunEvent::WindowEvent { label, event: WindowEvent::Focused(true), .. } if !smoke && label=="main" => { use tauri::Manager; if app.get_webview_window("main").is_some_and(|w|w.is_visible().unwrap_or(false)){ ordinary_schedule_commands::set_open(app,true); } }
        #[cfg(windows)]
        RunEvent::WindowEvent { label, event: WindowEvent::ThemeChanged(theme), .. } if label == "main" => {
            use tauri::Manager;
            if let Some(window)=app.get_webview_window("main") {
                web_lab::sync_window_appearance(&window, theme);
            }
        }
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } => {
            if !smoke
                && label == "main"
                && !force_quit.load(Ordering::SeqCst)
                && opensilk::scheduler::cached_minimize_to_tray(&base)
            {
                use tauri::Manager;
                api.prevent_close();
                ordinary_schedule_commands::set_open(app,false);
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
                return;
            }
            let prompt = match host.lock() {
                Ok(mut s) => {
                    if s.closing {
                        api.prevent_close();
                        return;
                    }
                    s.closing = true;
                    s.flow_dirty || s.job.is_some()
                }
                Err(_) => return,
            };
            if !smoke
                && prompt
                && !confirm(
                    "退出工作台",
                    "存在未保存的编辑或执行中任务。确认放弃编辑并停止本窗口任务？",
                )
            {
                api.prevent_close();
                if let Ok(mut s) = host.lock() {
                    s.closing = false
                }
                return;
            }
            if !smoke&&label=="main" { ordinary_schedule_commands::set_open(app,false); }
            if let Ok(mut s) = host.lock() {
                s.job = None;
                if smoke && let Ok(mut check) = audit.lock() {
                    let r = s
                        .result
                        .take()
                        .unwrap_or_else(|| json!({"ok":false,"error":"missing result"}));
                    check.reopen = s.stage == 1 && r["ok"] == true;
                    check.results.push(r);
                }
            }
        }
        RunEvent::WindowEvent {
            event: WindowEvent::Destroyed,
            ..
        } if smoke => {
            if let Ok(mut check) = audit.lock() {
                check.closed += 1;
            }
        }
        RunEvent::ExitRequested { .. } if !smoke => { ordinary_schedule_commands::shutdown(app); }
        RunEvent::ExitRequested {
            api, code: None, ..
        } if smoke => {
            // Recreate both the native window and the Rust manager after an actual close.
            let reopen = audit
                .lock()
                .is_ok_and(|mut a| std::mem::take(&mut a.reopen));
            if !reopen {
                return;
            }
            api.prevent_exit();
            let app = app.clone();
            let base = base.clone();
            let host = host.clone();
            tauri::async_runtime::spawn(async move {
                let opened = (|| -> Result<(), String> {
                    *host.lock().map_err(|_| "状态不可用")? = Session::open(base.clone(), 2)?;
                    window(&app, "reopened", &base, true)
                })();
                if let Err(e) = opened {
                    eprintln!("reopen {e}");
                    app.exit(4)
                }
            });
        }
        _ => {}
    });
    let data = result.lock().map_err(|_| "自测记录不可用")?;
    let ok = status == 0
        && data.closed == 2
        && data.results.len() == 2
        && data.results.iter().all(|i| i["ok"] == true);
    Ok(json!({"ok":ok,"exit":status,"nativeCloses":data.closed,"stages":data.results}))
}
fn main() {
    let smoke = env::args().nth(1).as_deref() == Some("--self-test");
    let result = launch(smoke);
    if smoke {
        let data = result.unwrap_or_else(|e| json!({"ok":false,"error":e}));
        let serialized = data.to_string();
        eprintln!("CC_SELF_TEST={serialized}");
        // Windows GUI subsystem may not inherit stderr. Only diagnostic output,
        // never profile data; no path from the renderer or a command-line argument.
        let report =
            env::temp_dir().join(format!("cc-scrapy-self-test-{}.json", std::process::id()));
        if let Ok(mut f) = std::fs::File::create_new(report) {
            use std::io::Write;
            let _ = f.write_all(serialized.as_bytes());
        }
        std::process::exit(if data["ok"] == true { 0 } else { 2 });
    }
    if let Err(e) = result {
        rfd::MessageDialog::new()
            .set_level(rfd::MessageLevel::Error)
            .set_title("无法启动工作台")
            .set_description(format!("请确认 WebView2 已安装、工作目录可写。\n{e}"))
            .show();
        std::process::exit(1)
    }
}
