use crate::engine::PythonRuntime;
use crate::error::AppError;
use crate::launch::{build_launch_args_for_mode, OwnedProcessTree, StartTarget};
use crate::model::{EnvironmentMode, ProbeCleanup, WindowMode};
use crate::profile::ProfileRoot;
use crate::util::new_id;
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

enum FixtureHit {
    Navigation,
    Beacon,
    BeaconFailed,
}

pub(crate) struct ProbeLaunchOutcome {
    pub ok: bool,
    pub navigation_observed: bool,
    pub beacon_received: bool,
    pub elapsed_ms: u64,
    pub error: Option<String>,
    pub cleanup: ProbeCleanup,
}

pub(crate) struct AttachProbeOutcome {
    pub ok: bool,
    pub version: Option<String>,
    pub elapsed_ms: u64,
    pub error: Option<String>,
}

/// 接管模式的健康探测：直接请求本机 CDP 端点的 `/json/version`，确认
/// 已打开的浏览器仍在监听且支持 CDP 协议；不会启动/关闭任何浏览器进程。
pub(crate) fn run_attach_probe(
    endpoint: &str,
    timeout_ms: u64,
) -> Result<AttachProbeOutcome, AppError> {
    let started = Instant::now();
    let Some(port) = endpoint.rsplit_once(':').and_then(|(_, p)| p.parse::<u16>().ok()) else {
        return Ok(AttachProbeOutcome {
            ok: false,
            version: None,
            elapsed_ms: 0,
            error: Some("CDP 端点格式无效".to_string()),
        });
    };
    let timeout = Duration::from_millis(timeout_ms.clamp(200, 15_000));
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = match TcpStream::connect_timeout(&addr, timeout) {
        Ok(stream) => stream,
        Err(err) => {
            return Ok(AttachProbeOutcome {
                ok: false,
                version: None,
                elapsed_ms: started.elapsed().as_millis() as u64,
                error: Some(format!(
                    "无法连接本机 CDP 端点 127.0.0.1:{port}（请确认浏览器已带 --remote-debugging-port={port} 启动）: {err}"
                )),
            });
        }
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let request = format!(
        "GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAccept: application/json\r\n\r\n"
    );
    if let Err(err) = stream.write_all(request.as_bytes()) {
        return Ok(AttachProbeOutcome {
            ok: false,
            version: None,
            elapsed_ms: started.elapsed().as_millis() as u64,
            error: Some(format!("向 CDP 端点发送请求失败: {err}")),
        });
    }
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() > 128 * 1024 {
                    break;
                }
            }
            Err(err)
                if matches!(
                    err.kind(),
                    ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::ConnectionReset
                ) =>
            {
                break;
            }
            Err(err) => {
                return Ok(AttachProbeOutcome {
                    ok: false,
                    version: None,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    error: Some(format!("读取 CDP 端点响应失败: {err}")),
                });
            }
        }
    }
    let text = String::from_utf8_lossy(&raw);
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((text.as_ref(), ""));
    let status_ok = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .is_some_and(|code| code == "200");
    if !status_ok {
        return Ok(AttachProbeOutcome {
            ok: false,
            version: None,
            elapsed_ms: started.elapsed().as_millis() as u64,
            error: Some("本机端口有响应但不是可用的 Chrome DevTools Protocol /json/version 接口".to_string()),
        });
    }
    let parsed: serde_json::Value = match serde_json::from_str(body.trim()) {
        Ok(value) => value,
        Err(err) => {
            return Ok(AttachProbeOutcome {
                ok: false,
                version: None,
                elapsed_ms: started.elapsed().as_millis() as u64,
                error: Some(format!("CDP /json/version 响应不是合法 JSON: {err}")),
            });
        }
    };
    let has_ws = parsed
        .get("webSocketDebuggerUrl")
        .and_then(|v| v.as_str())
        .is_some_and(|v| v.starts_with("ws://"));
    if !has_ws {
        return Ok(AttachProbeOutcome {
            ok: false,
            version: None,
            elapsed_ms: started.elapsed().as_millis() as u64,
            error: Some("CDP 响应缺少 webSocketDebuggerUrl，无法接管该浏览器".to_string()),
        });
    }
    let browser = parsed
        .get("Browser")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    Ok(AttachProbeOutcome {
        ok: true,
        version: browser,
        elapsed_ms: started.elapsed().as_millis() as u64,
        error: None,
    })
}

/// 健康探测的"实际启动"阶段：使用独立临时配置目录直接启动已通过策略校验的标准浏览器，
/// 只访问本进程在 127.0.0.1 随机端口上提供的静态夹具页；页面脚本回调本地信标后才判定启动成功。
/// 结束（含失败/超时）时只终止本探测创建的 Job Object 中的进程树，并删除临时配置目录。
pub(crate) fn run_launch_probe_for_mode(
    executable: &str,
    window_mode: WindowMode,
    profiles: &ProfileRoot,
    timeout_ms: u64,
    mode: EnvironmentMode,
) -> Result<ProbeLaunchOutcome, AppError> {
    let token = new_id();
    let probe_id = new_id();
    let profile_dir = profiles.create_probe_profile(&probe_id)?;
    let (server, hits) = match FixtureServer::start(token.clone()) {
        Ok(server) => server,
        Err(err) => {
            let _ = profiles.remove_generated_dir(&profile_dir);
            return Err(err);
        }
    };
    let args = match build_launch_args_for_mode(
        Path::new(&profile_dir),
        window_mode,
        &StartTarget::LocalProbe {
            port: server.port(),
            token: &token,
        },
        mode,
    ) {
        Ok(args) => args,
        Err(err) => {
            drop(server);
            let _ = profiles.remove_generated_dir(&profile_dir);
            return Err(err);
        }
    };

    let started = Instant::now();
    let mut tree = match OwnedProcessTree::spawn(executable, &args) {
        Ok(tree) => tree,
        Err(err) => {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            drop(server);
            let profile_removed = remove_profile_with_retry(profiles, &profile_dir);
            return Ok(ProbeLaunchOutcome {
                ok: false,
                navigation_observed: false,
                beacon_received: false,
                elapsed_ms,
                error: Some(err.message),
                cleanup: ProbeCleanup {
                    process_tree_terminated: true,
                    profile_removed,
                },
            });
        }
    };

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut navigation = false;
    let mut beacon = false;
    let mut beacon_failed = false;
    let mut failure_reason: Option<String> = None;

    loop {
        drain_hits(&hits, &mut navigation, &mut beacon, &mut beacon_failed);
        if beacon || beacon_failed {
            break;
        }
        match tree.try_wait() {
            Ok(Some(status)) => {
                // 主进程退出前可能刚完成信标请求，给在途请求一点收尾时间再判定早退。
                thread::sleep(Duration::from_millis(60));
                drain_hits(&hits, &mut navigation, &mut beacon, &mut beacon_failed);
                if !beacon && !beacon_failed {
                    failure_reason = Some(format!("浏览器进程在本地夹具就绪前退出（{status}）"));
                }
                break;
            }
            Ok(None) => {}
            Err(err) => {
                failure_reason = Some(format!("等待浏览器进程失败: {err}"));
                break;
            }
        }
        if Instant::now() >= deadline {
            if !beacon && !beacon_failed {
                failure_reason = Some(format!("等待本地夹具信标超时（{timeout_ms} ms）"));
            }
            break;
        }
        thread::sleep(Duration::from_millis(25));
    }

    let elapsed_ms = started.elapsed().as_millis() as u64;
    let process_tree_terminated = tree.terminate_tree();
    drop(tree);
    drop(server);
    let profile_removed = remove_profile_with_retry(profiles, &profile_dir);

    let ok = beacon && !beacon_failed;
    let error = if ok {
        None
    } else if beacon_failed {
        Some("本地夹具页面脚本加载失败（收到 beacon-failed）".to_string())
    } else {
        Some(failure_reason.unwrap_or_else(|| "未收到本地夹具信标".to_string()))
    };

    Ok(ProbeLaunchOutcome {
        ok,
        navigation_observed: navigation,
        beacon_received: beacon,
        elapsed_ms,
        error,
        cleanup: ProbeCleanup {
            process_tree_terminated,
            profile_removed,
        },
    })
}

/// Firefox / Camoucat 模式的实际启动探测：通过受管 Python/Playwright 启动器
/// 打开临时 probe-* 配置（Camoucat 由 launch_options 生成一次性临时身份），
/// 访问同一个本地夹具页并等待信标；超时或成功后终止整个 Job Object 进程树。
pub(crate) fn run_managed_probe(
    executable: &str,
    python: &PythonRuntime,
    mode: EnvironmentMode,
    window_mode: WindowMode,
    profiles: &ProfileRoot,
    timeout_ms: u64,
) -> Result<ProbeLaunchOutcome, AppError> {
    let token = new_id();
    let probe_id = new_id();
    let profile_dir = profiles.create_probe_profile(&probe_id)?;
    let (server, hits) = match FixtureServer::start(token.clone()) {
        Ok(server) => server,
        Err(err) => {
            let _ = profiles.remove_generated_dir(&profile_dir);
            return Err(err);
        }
    };
    let url = format!(
        "http://127.0.0.1:{}/probe?run={}",
        server.port(),
        token
    );
    let error_file = Path::new(&profile_dir).join("probe-error.txt");
    let args = vec![
        "-m".to_string(),
        "opensilk_phase3_worker.runtime_probe".to_string(),
        "--mode".to_string(),
        mode.as_str().to_string(),
        "--executable".to_string(),
        executable.to_string(),
        "--profile-dir".to_string(),
        profile_dir.clone(),
        "--window-mode".to_string(),
        window_mode.as_str().to_string(),
        "--url".to_string(),
        url,
        "--timeout-ms".to_string(),
        timeout_ms.to_string(),
        "--error-file".to_string(),
        error_file.to_string_lossy().to_string(),
    ];
    let envs = vec![
        ("PYTHONPATH".to_string(), python.python_path_string()),
        ("PYTHONIOENCODING".to_string(), "utf-8".to_string()),
        ("CAMOUCAT_TELEMETRY".to_string(), "0".to_string()),
        ("DO_NOT_TRACK".to_string(), "1".to_string()),
    ];
    let started = Instant::now();
    let mut tree = match OwnedProcessTree::spawn_with_env(
        &python.executable.to_string_lossy(),
        &args,
        &envs,
    ) {
        Ok(tree) => tree,
        Err(err) => {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            drop(server);
            let profile_removed = remove_profile_with_retry(profiles, &profile_dir);
            return Ok(ProbeLaunchOutcome {
                ok: false,
                navigation_observed: false,
                beacon_received: false,
                elapsed_ms,
                error: Some(err.message),
                cleanup: ProbeCleanup {
                    process_tree_terminated: true,
                    profile_removed,
                },
            });
        }
    };

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut navigation = false;
    let mut beacon = false;
    let mut beacon_failed = false;
    let mut failure_reason: Option<String> = None;

    loop {
        drain_hits(&hits, &mut navigation, &mut beacon, &mut beacon_failed);
        if beacon || beacon_failed {
            break;
        }
        match tree.try_wait() {
            Ok(Some(status)) => {
                thread::sleep(Duration::from_millis(120));
                drain_hits(&hits, &mut navigation, &mut beacon, &mut beacon_failed);
                if !beacon && !beacon_failed {
                    let detail = std::fs::read_to_string(&error_file)
                        .ok()
                        .map(|text| text.trim().to_string())
                        .filter(|text| !text.is_empty());
                    failure_reason = Some(match detail {
                        Some(detail) => format!("浏览器启动器异常退出（{status}）: {detail}"),
                        None => format!("浏览器启动器在本地夹具就绪前退出（{status}）"),
                    });
                }
                break;
            }
            Ok(None) => {}
            Err(err) => {
                failure_reason = Some(format!("等待浏览器启动器失败: {err}"));
                break;
            }
        }
        if Instant::now() >= deadline {
            if !beacon && !beacon_failed {
                failure_reason = Some(format!("等待本地夹具信标超时（{timeout_ms} ms）"));
            }
            break;
        }
        thread::sleep(Duration::from_millis(40));
    }

    let elapsed_ms = started.elapsed().as_millis() as u64;
    let process_tree_terminated = tree.terminate_tree();
    drop(tree);
    drop(server);
    let profile_removed = remove_profile_with_retry(profiles, &profile_dir);

    let ok = beacon && !beacon_failed;
    let error = if ok {
        None
    } else if beacon_failed {
        Some("本地夹具页面脚本加载失败（收到 beacon-failed）".to_string())
    } else {
        Some(failure_reason.unwrap_or_else(|| "未收到本地夹具信标".to_string()))
    };
    Ok(ProbeLaunchOutcome {
        ok,
        navigation_observed: navigation,
        beacon_received: beacon,
        elapsed_ms,
        error,
        cleanup: ProbeCleanup {
            process_tree_terminated,
            profile_removed,
        },
    })
}

fn drain_hits(
    hits: &mpsc::Receiver<FixtureHit>,
    navigation: &mut bool,
    beacon: &mut bool,
    beacon_failed: &mut bool,
) {
    while let Ok(hit) = hits.try_recv() {
        match hit {
            FixtureHit::Navigation => *navigation = true,
            FixtureHit::Beacon => *beacon = true,
            FixtureHit::BeaconFailed => *beacon_failed = true,
        }
    }
}

fn remove_profile_with_retry(profiles: &ProfileRoot, profile_dir: &str) -> bool {
    for attempt in 0..30 {
        match profiles.remove_generated_dir(profile_dir) {
            Ok(_) => return true,
            Err(_) if attempt < 29 => thread::sleep(Duration::from_millis(100)),
            Err(_) => return false,
        }
    }
    false
}

struct FixtureServer {
    port: u16,
    stop: Arc<AtomicBool>,
    join: Option<thread::JoinHandle<()>>,
}

impl FixtureServer {
    fn start(token: String) -> Result<(Self, mpsc::Receiver<FixtureHit>), AppError> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .map_err(|err| AppError::launch_failed(format!("无法绑定本地探测夹具服务: {err}")))?;
        listener
            .set_nonblocking(true)
            .map_err(|err| AppError::launch_failed(format!("无法设置夹具监听为非阻塞: {err}")))?;
        let port = listener
            .local_addr()
            .map_err(|err| AppError::launch_failed(format!("无法读取夹具监听地址: {err}")))?
            .port();
        let stop = Arc::new(AtomicBool::new(false));
        let (sender, receiver) = mpsc::channel();
        let thread_stop = Arc::clone(&stop);
        let join = thread::spawn(move || {
            while !thread_stop.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => handle_connection(stream, &token, &sender),
                    Err(err) if err.kind() == ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => thread::sleep(Duration::from_millis(20)),
                }
            }
        });
        Ok((
            Self {
                port,
                stop,
                join: Some(join),
            },
            receiver,
        ))
    }

    fn port(&self) -> u16 {
        self.port
    }
}

impl Drop for FixtureServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

fn handle_connection(mut stream: TcpStream, token: &str, sender: &mpsc::Sender<FixtureHit>) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));

    let mut buffer = [0u8; 8192];
    let mut filled = 0usize;
    loop {
        if filled >= buffer.len() {
            break;
        }
        match stream.read(&mut buffer[filled..]) {
            Ok(0) => break,
            Ok(n) => {
                filled += n;
                if buffer[..filled].windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            Err(err)
                if err.kind() == ErrorKind::WouldBlock || err.kind() == ErrorKind::TimedOut =>
            {
                if filled == 0 {
                    // 浏览器预连接/空连接，直接放弃
                    return;
                }
                break;
            }
            Err(_) => return,
        }
    }
    if filled == 0 {
        return;
    }
    let request = String::from_utf8_lossy(&buffer[..filled]);
    let first_line = request.lines().next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    if method != "GET" {
        let _ = write_response(&stream, 405, "text/plain; charset=utf-8", "method not allowed");
        return;
    }
    let (path, query) = match target.split_once('?') {
        Some((path, query)) => (path, query),
        None => (target, ""),
    };
    let token_matches = query_value(query, "run") == Some(token);
    match path {
        "/probe" => {
            if token_matches {
                let _ = sender.send(FixtureHit::Navigation);
                let html = PROBE_HTML_TEMPLATE.replace("__TOKEN__", token);
                let _ = write_response(&stream, 200, "text/html; charset=utf-8", &html);
            } else {
                let _ = write_response(&stream, 403, "text/plain; charset=utf-8", "bad token");
            }
        }
        "/beacon" => {
            if token_matches {
                let _ = sender.send(FixtureHit::Beacon);
                let _ = write_response(&stream, 200, "text/plain; charset=utf-8", "opensilk-probe-ok");
            } else {
                let _ = write_response(&stream, 403, "text/plain; charset=utf-8", "bad token");
            }
        }
        "/beacon-failed" => {
            if token_matches {
                let _ = sender.send(FixtureHit::BeaconFailed);
            }
            let _ = write_response(&stream, 200, "text/plain; charset=utf-8", "noted");
        }
        "/favicon.ico" => {
            let _ = write_response(&stream, 204, "text/plain; charset=utf-8", "");
        }
        _ => {
            let _ = write_response(&stream, 404, "text/plain; charset=utf-8", "not found");
        }
    }
}

fn query_value<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        (k == key).then_some(v)
    })
}

fn write_response(
    stream: &TcpStream,
    status: u16,
    content_type: &str,
    body: &str,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "OK",
    };
    let response = if status == 204 {
        format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        )
    } else {
        format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    };
    let mut writer = stream;
    writer.write_all(response.as_bytes())?;
    writer.flush()
}

const PROBE_HTML_TEMPLATE: &str = r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>OpenSilk Runtime Probe</title><link rel="icon" href="data:,"></head>
<body><p id="status">loading</p><script>
fetch("/beacon?run=__TOKEN__")
  .then(function (r) { return r.text(); })
  .then(function (t) { document.getElementById("status").textContent = t; })
  .catch(function () { fetch("/beacon-failed?run=__TOKEN__").catch(function () {}); });
</script></body></html>"#;