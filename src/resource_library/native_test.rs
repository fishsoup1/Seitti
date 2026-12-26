//! Exercise the packaged React reader through a real isolated Windows WebView2 and Rust IPC.
//! No personal profile, installed executable, file picker, or external site is used.
use super::*;
use std::sync::{Arc, Mutex};
use tauri::{LogicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder, webview::PageLoadEvent};
use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
use windows::core::HSTRING;

// Only compiled into the isolated fixture. The normal app has no input test IPC.
#[tauri::command]
async fn resource_trial_input(
    window: WebviewWindow,
    action: String,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<(), String> {
    let size = match action.as_str() {
        "narrow" => Some((550., 440.)),
        "wide" => Some((1280., 640.)),
        "evidence" => Some((1280., 870.)),
        _ => None,
    };
    if let Some((w, h)) = size {
        return window
            .set_size(LogicalSize::new(w, h))
            .map_err(|error| error.to_string());
    }
    let capture = match action.as_str() {
        "capture-light" | "capture-dark" => {
            match std::env::var_os("OPENSILK_RESOURCE_QA_SCREENSHOTS") {
                Some(dir) => Some(std::path::PathBuf::from(dir).join(format!("{action}.json"))),
                None => return Ok(()),
            }
        }
        _ => None,
    };
    let (method, params) = match action.as_str() {
        "wheel" => (
            "Input.dispatchMouseEvent",
            serde_json::json!({
                "type": "mouseWheel", "x": x.ok_or("x")?, "y": y.ok_or("y")?,
                "deltaX": 0, "deltaY": 1200,
            }),
        ),
        "home" | "end" | "tab" | "enter" | "esc" | "home-up" | "end-up" | "tab-up" | "enter-up" | "esc-up" => {
            let (key, vk) = match action.trim_end_matches("-up") {
                "home" => ("Home", 36),
                "end" => ("End", 35),
                "tab" => ("Tab", 9),
                "esc" => ("Escape", 27),
                _ => ("Enter", 13),
            };
            let is_up = action.ends_with("-up");
            let mut event = serde_json::json!({
                "type": if is_up {"keyUp"} else if key == "Enter" {"keyDown"} else {"rawKeyDown"},
                "key": key, "code": key, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk,
            });
            // Like a hardware Enter, keyDown includes a char event and triggers native button activation.
            if key == "Enter" && !is_up {
                event["text"] = serde_json::json!("\r");
                event["unmodifiedText"] = serde_json::json!("\r");
            }
            ("Input.dispatchKeyEvent", event)
        }
        "focus" => (
            "Emulation.setFocusEmulationEnabled",
            serde_json::json!({ "enabled": true }),
        ),
        "capture-light" | "capture-dark" => (
            "Page.captureScreenshot",
            serde_json::json!({ "format": "png", "captureBeyondViewport": false }),
        ),
        _ => return Err("unexpected resource trial input".to_owned()),
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |platform| {
            let done = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                move |status, output| {
                    let _ = tx.send(status.map(|_| output).map_err(|error| error.to_string()));
                    Ok(())
                },
            ));
            if let Ok(webview) = unsafe { platform.controller().CoreWebView2() } {
                let _ = unsafe {
                    webview.CallDevToolsProtocolMethod(
                        &HSTRING::from(method),
                        &HSTRING::from(params.to_string()),
                        &done,
                    )
                };
            }
        })
        .map_err(|error| error.to_string())?;
    let output = rx.await.map_err(|error| error.to_string())??;
    if let Some(path) = capture {
        std::fs::write(path, output).map_err(|error| error.to_string())?;
    }
    Ok(())
}

// Return deterministic shell metadata without starting real project or model services.
#[tauri::command]
fn studio_init() -> serde_json::Value {
    serde_json::json!({"root":"isolated-resource-trial","python":"offline","spider":"offline","testStage":0})
}

#[tauri::command]
fn flow_v2_m1_store() -> serde_json::Value {
    serde_json::json!({"ok":true,"templates":[],"tasks":[],"runs":[],"logs":[],"messages":[],"settings":{}})
}

#[tauri::command]
fn resource_trial_finished(
    app: AppHandle,
    result: String,
    finished: tauri::State<Arc<Mutex<String>>>,
) {
    *finished.lock().unwrap() = result;
    app.exit(0);
}

#[test]
#[ignore = "Windows WebView2 acceptance; run after npm run build"]
fn native_offline_lookup() {
    let temp = tempfile::tempdir().unwrap();
    let fixture = temp.path().join("offline-fixture.md");
    let raw = format!(
        "# Manual\n\n## Opening\n\n```text\n{}TARGET-ONLY\n```\n\n## Ending\n\nDone.",
        "synthetic sample\n".repeat(100)
    );
    std::fs::write(&fixture, &raw).unwrap();
    let isolated = format!(
        "local.opensilk.resource-trial-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let cache = temp.path().join("webview");
    let result = Arc::new(Mutex::new(String::from("timeout")));
    let data_dir = Arc::new(Mutex::new(None::<std::path::PathBuf>));
    let db_record = data_dir.clone();
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = isolated.clone();
    let application = tauri::Builder::default()
        .any_thread()
        .manage(result.clone())
        .invoke_handler(tauri::generate_handler![
            super::resource_library,
            resource_trial_finished,
            resource_trial_input,
            studio_init,
            flow_v2_m1_store
        ])
        .setup(move |app| {
            let dir = app.path().app_local_data_dir()?;
            assert_eq!(dir.file_name().unwrap().to_string_lossy(), isolated);
            // create_dir fails if the path already exists. Never claim an existing profile.
            std::fs::create_dir(&dir)?;
            *db_record.lock().unwrap() = Some(dir.clone());
            import_doc(&db_at(&dir).unwrap(), &fixture, "opensource").unwrap();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("OpenSilk isolated resource test")
                .visible(false)
                .focused(false)
                .inner_size(1280., 640.)
                .data_directory(cache.clone())
                .on_download(|_, _| false)
                .on_navigation(|u| {
                    u.as_str() == "about:blank"
                        || (matches!(u.host_str(), Some("tauri.localhost" | "localhost"))
                            && matches!(u.scheme(), "http" | "https" | "tauri")
                            && u.port().is_none()
                            && matches!(u.path(), "/" | "/index.html"))
                })
                .on_page_load(|w, load| {
                    if matches!(load.event(), PageLoadEvent::Finished) {
                        w.eval(include_str!("native_trial.js"))
                            .expect("test driver");
                    }
                })
                .build()?;
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(45));
                handle.exit(2);
            });
            Ok(())
        })
        .build(context)
        .unwrap();
    let status = application.run_return(|_, _| {});
    if let Some(dir) = data_dir.lock().unwrap().take() {
        for file in [
            "reference-library.sqlite-wal",
            "reference-library.sqlite-shm",
            "reference-library.sqlite",
        ] {
            let path = dir.join(file);
            // SQLite/WAL handles may close just after the WebView2 event loop exits on Windows.
            for retry in 0..=30 {
                match std::fs::remove_file(&path) {
                    Ok(()) => break,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                    Err(error) if error.raw_os_error() == Some(32) && retry < 30 => {
                        std::thread::sleep(std::time::Duration::from_millis(50));
                    }
                    Err(error) => panic!("Could not clean isolated fixture {path:?}: {error}; result={}", result.lock().unwrap()),
                }
            }
        }
        std::fs::remove_dir(dir).unwrap();
    }
    assert_eq!(status, 0, "WebView2 timed out");
    assert_eq!(&*result.lock().unwrap(), "OK");
}
