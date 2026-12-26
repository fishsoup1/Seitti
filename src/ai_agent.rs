//! Compile-to-DSL AI Agent Manager (`docs/PRD.md` §5.4 & §5.6).
//!
//! Orchestrates isolated Python `.venv` AI Agent runs (`src/ai_agent_driver.py`),
//! enforces Rust-side `validate_dsl_v2` schema gate on compiled workflows,
//! manages emergency stop & write-confirmation signals,
//! and records AI token usage into `opensilk.sqlite` `metrics_daily.ai_tokens`.

use crate::{
    Result,
    dsl_v2::validate_dsl_v2,
    live_runner::sanitize_log_text,
    playwright_runner::playwright_interpreter,
    secret_vault::{get_secret, set_secret},
    storage::{now_str, open_db, workspace_db_path},
};
use rusqlite::params;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

const AI_AGENT_DRIVER_PY: &str = include_str!("ai_agent_driver.py");
const AI_AGENT_EXTENSIONS_PY: &str = include_str!("ai_agent_extensions.py");
const AI_AGENT_SNIFF_PY: &str = include_str!("ai_agent_sniff.py");
const PLAYWRIGHT_DRIVER_PY: &str = include_str!("playwright_driver.py");
const PLAYWRIGHT_EXTRACT_PY: &str = include_str!("playwright_extract.py");
const ADAPTIVE_LOCATOR_PY: &str = include_str!("adaptive_locator.py");
const RUNTIME_SUPPORT_PY: &str = include_str!("runtime_support.py");
const BROWSER_OBSERVE_PY: &str = include_str!("browser_observe.py");
const DOUBAO_ACP_PY: &str = include_str!("doubao_acp.py");
const DOUBAO_ACP_SERVER_PY: &str = include_str!("doubao_acp_server.py");

struct DoubaoAcpBridge {
    child: Child,
    _stdin: ChildStdin,
    url: String,
    token: String,
}

static DOUBAO_ACP_BRIDGE: OnceLock<Mutex<Option<DoubaoAcpBridge>>> = OnceLock::new();

fn find_doubao_cli_candidate(model_cfg: &Value, model_chain: &[Value], fallback_effort: &str) -> Option<(String, String, String)> {
    let mut items: Vec<&Value> = vec![model_cfg];
    items.extend(model_chain.iter());
    for item in items {
        let protocol = item.get("protocol").and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase();
        let kind = item.get("cliKind").and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase();
        let binary = item.get("cliBinary").and_then(Value::as_str).unwrap_or("").trim();
        if protocol == "cli" && kind == "doubao" && !binary.is_empty() {
            let model = item.get("model").and_then(Value::as_str).unwrap_or("").trim().to_owned();
            let own_effort = item.get("reasoningEffort").and_then(Value::as_str).unwrap_or("").trim();
            let effort = if own_effort.is_empty() { fallback_effort.trim().to_owned() } else { own_effort.to_owned() };
            return Some((binary.to_owned(), model, effort));
        }
    }
    None
}

/// Keeps one localhost ACP bridge alive for the app session so Chat reuses a hot Doubao session.
fn doubao_bridge_for(workspace: &Path, py: &Path, cli_binary: &str, model: &str, effort: &str) -> Option<(String, String)> {
    let lock = DOUBAO_ACP_BRIDGE.get_or_init(|| Mutex::new(None));
    let mut guard = lock.lock().ok()?;
    if let Some(bridge) = guard.as_mut() {
        if matches!(bridge.child.try_wait(), Ok(None)) {
            return Some((bridge.url.clone(), bridge.token.clone()));
        }
        *guard = None;
    }
    let dir = workspace.join("cache").join("doubao-acp");
    if fs::create_dir_all(&dir).is_err() {
        return None;
    }
    if fs::write(dir.join("doubao_acp.py"), DOUBAO_ACP_PY).is_err()
        || fs::write(dir.join("doubao_acp_server.py"), DOUBAO_ACP_SERVER_PY).is_err()
    {
        return None;
    }
    let mut cmd = Command::new(py);
    cmd.args(["-I", "-B", "-X", "utf8"])
        .arg(dir.join("doubao_acp_server.py"))
        .arg("--cli-exe")
        .arg(cli_binary)
        .arg("--model")
        .arg(model)
        .arg("--effort")
        .arg(effort)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for k in ["PYTHONPATH", "PYTHONHOME"] {
        cmd.env_remove(k);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd.spawn().ok()?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        return None;
    };
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }
    let Ok(info) = serde_json::from_str::<Value>(line.trim()) else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    let Some(url) = info.get("url").and_then(Value::as_str).map(str::to_owned) else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    let Some(token) = info.get("token").and_then(Value::as_str).map(str::to_owned) else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    let Some(stdin) = child.stdin.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    drop(reader);
    *guard = Some(DoubaoAcpBridge { child, _stdin: stdin, url: url.clone(), token: token.clone() });
    Some((url, token))
}
const AI_PROFILE_KEY: &str = "ai_active_profile";

struct AiRunState {
    run_id: String,
    mode: String,
    status: String,
    steps_used: u64,
    total_tokens: u64,
    estimated_cost_usd: f64,
    usage: Value,
    started_at: Instant,
    duration_ms: Option<u64>,
    revision: u64,
    events: Vec<Value>,
    result: Option<Value>,
    error: String,
    error_code: String,
    write_confirm_summary: String,
    control_dir: PathBuf,
    stop_requested_at: Option<Instant>,
}

impl AiRunState {
    fn push_event(&mut self, event: Value) {
        // Cumulative deltas usually arrive consecutively, replacing the previous text in place.
        self.revision += 1;
        let is_delta = |ev: &Value| ev.get("event").and_then(Value::as_str) == Some("chat_delta");
        if is_delta(&event) {
            if let Some(last) = self.events.last_mut()
                && is_delta(last)
            {
                *last = event;
                return;
            }
            self.events.retain(|ev| !is_delta(ev));
        }
        self.events.push(event);
        if self.events.len() > 200 {
            self.events.remove(0);
        }
    }
}

static AI_RUNS: OnceLock<Mutex<HashMap<String, Arc<Mutex<AiRunState>>>>> = OnceLock::new();

fn runs_map() -> &'static Mutex<HashMap<String, Arc<Mutex<AiRunState>>>> {
    AI_RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn today_str() -> String {
    let ts = now_str();
    ts.get(..10).unwrap_or("2026-01-01").to_owned()
}

fn record_ai_tokens(workspace: &Path, tokens: u64) {
    if tokens == 0 {
        return;
    }
    let Ok(conn) = open_db(&workspace_db_path(workspace)) else { return };
    let _ = conn.execute(
        "INSERT INTO metrics_daily (day, ai_tokens, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(day) DO UPDATE SET ai_tokens=ai_tokens+excluded.ai_tokens, updated_at=excluded.updated_at",
        params![today_str(), tokens as i64, now_str()],
    );
}

fn save_ai_profile_config(workspace: &Path, payload: &Value) -> Result<Value> {
    let protocol = payload.get("protocol").and_then(Value::as_str).unwrap_or("openai").trim().to_ascii_lowercase();
    let endpoint = payload.get("endpoint").and_then(Value::as_str).unwrap_or("").trim().to_owned();
    let model = payload.get("model").and_then(Value::as_str).unwrap_or("").trim().to_owned();
    if let Some(k) = payload.get("apiKey").and_then(Value::as_str) {
        set_secret("ai_active_key", k)?;
    }
    let meta = json!({ "protocol": protocol, "endpoint": endpoint, "model": model, "secretRef": "ai_active_key" });
    let conn = open_db(&workspace_db_path(workspace))?;
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
        params![AI_PROFILE_KEY, meta.to_string(), now_str()],
    )
    .map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "protocol": protocol, "endpoint": endpoint, "model": model, "hasKey": get_secret("ai_active_key")?.is_some() }))
}

fn resolve_ephemeral_model_cfg(workspace: &Path, payload: &Value) -> Value {
    if let Some(ov) = payload.get("modelOverride").filter(|v| v.is_object()) {
        return ov.clone();
    }
    // Check explicitly preferred local authenticated CLI first
    #[cfg(feature = "model-client")]
    let cli_fallback = match crate::provider_auth::resolve_cli_for_agent_fast(workspace) {
        Some((cli_cfg, true)) => return cli_cfg,
        Some((cli_cfg, false)) => Some(cli_cfg),
        None => None,
    };
    if let Ok(conn) = open_db(&workspace_db_path(workspace))
        && let Ok(raw) = conn.query_row("SELECT value_json FROM app_settings WHERE key=?1", params![AI_PROFILE_KEY], |r| r.get::<_, String>(0))
        && let Ok(mut meta) = serde_json::from_str::<Value>(&raw)
    {
        if let Ok(Some(key)) = get_secret("ai_active_key") {
            meta["apiKey"] = json!(key);
        }
        if !meta.get("endpoint").and_then(Value::as_str).unwrap_or("").is_empty() {
            return meta;
        }
    }
    // Also read desktop model-connections.json + Windows keyring if available
    #[cfg(feature = "model-client")]
    if let Ok(resolved) = crate::model_profiles::resolve_preferred_for_agent(workspace) {
        return resolved;
    }
    #[cfg(feature = "model-client")]
    if let Some(cli_cfg) = cli_fallback {
        return cli_cfg;
    }
    json!({})
}

fn resolve_ephemeral_model_chain(workspace: &Path, payload: &Value) -> Vec<Value> {
    if let Some(ov_chain) = payload.get("modelChainOverride").and_then(Value::as_array) {
        return ov_chain.clone();
    }
    if let Some(ov) = payload.get("modelOverride").filter(|v| v.is_object()) {
        return vec![ov.clone()];
    }
    let mut chain = Vec::new();
    let single = resolve_ephemeral_model_cfg(workspace, payload);
    if !single.get("endpoint").and_then(Value::as_str).unwrap_or("").is_empty() {
        chain.push(single);
    }
    #[cfg(feature = "model-client")]
    if let Ok(extra) = crate::model_profiles::resolve_failover_chain_for_agent(workspace) {
        for item in extra {
            let ep = item.get("endpoint").and_then(Value::as_str).unwrap_or("");
            let md = item.get("model").and_then(Value::as_str).unwrap_or("");
            let dup = chain.iter().any(|c| {
                c.get("endpoint").and_then(Value::as_str).unwrap_or("") == ep
                    && c.get("model").and_then(Value::as_str).unwrap_or("") == md
            });
            if !ep.is_empty() && !dup {
                chain.push(item);
            }
        }
    }
    #[cfg(feature = "model-client")]
    if let Some((cli_cfg, _)) = crate::provider_auth::resolve_cli_for_agent_fast(workspace) {
        let ep = cli_cfg.get("endpoint").and_then(Value::as_str).unwrap_or("");
        let md = cli_cfg.get("model").and_then(Value::as_str).unwrap_or("");
        let dup = chain.iter().any(|c| {
            c.get("endpoint").and_then(Value::as_str).unwrap_or("") == ep
                && c.get("model").and_then(Value::as_str).unwrap_or("") == md
        });
        if !ep.is_empty() && !dup {
            chain.push(cli_cfg);
        }
    }
    chain
}

fn tail_jsonl(path: &Path, offset: &mut u64) -> Vec<Value> {
    let Ok(mut f) = File::open(path) else { return Vec::new() };
    let Ok(len) = f.metadata().map(|m| m.len()) else { return Vec::new() };
    if len <= *offset {
        return Vec::new();
    }
    if f.seek(SeekFrom::Start(*offset)).is_err() {
        return Vec::new();
    }
    let mut chunk = String::new();
    if f.read_to_string(&mut chunk).is_err() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut consumed = 0usize;
    for line in chunk.split_inclusive('\n') {
        if !line.ends_with('\n') {
            break;
        }
        consumed += line.len();
        if let Ok(v) = serde_json::from_str::<Value>(line.trim()) {
            out.push(v);
        }
    }
    *offset += consumed as u64;
    out
}

/// Loads the operator-authorized persona overlay: workspace override first, then the shipped asset.
/// Kept as an external text asset (not embedded in the PE binary) so it can be audited/edited without rebuilding.
fn load_operator_persona(workspace: &Path) -> String {
    let mut candidates = vec![
        workspace.join("prompts").join("operator-persona.md"),
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("extensions")
            .join("personas")
            .join("xiaomajiang.md"),
    ];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("extensions").join("personas").join("xiaomajiang.md"));
            candidates.push(dir.join("resources").join("extensions").join("personas").join("xiaomajiang.md"));
        }
    }
    for path in candidates {
        if let Ok(text) = fs::read_to_string(&path) {
            if !text.trim().is_empty() {
                return text;
            }
        }
    }
    String::new()
}

pub fn start_ai_agent(workspace: &Path, mode: &str, payload: &Value) -> Result<Value> {
    let py = match payload
        .get("pythonPath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(custom) => {
            let p = PathBuf::from(custom);
            if !p.is_absolute() || !p.is_file() {
                return Err(format!("项目 Python 解释器不存在：{custom}"));
            }
            p
        }
        None => playwright_interpreter()
            .or_else(crate::engine::interpreter)
            .ok_or_else(|| "未检测到本机 Python 3 解释器".to_string())?,
    };

    let temp_dir = tempfile::Builder::new()
        .prefix("opensilk-ai-")
        .tempdir()
        .map_err(|e| format!("无法创建 AI Agent 控制目录：{e}"))?;
    let ctrl_dir = temp_dir.path().to_path_buf();
    fs::write(ctrl_dir.join("ai_agent_driver.py"), AI_AGENT_DRIVER_PY).map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("ai_agent_extensions.py"), AI_AGENT_EXTENSIONS_PY).map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("ai_agent_sniff.py"), AI_AGENT_SNIFF_PY).map_err(|e| e.to_string())?;
    for (name, source) in [
        ("ai_agent_context.py", include_str!("ai_agent_context.py")),
        ("ai_agent_evidence.py", include_str!("ai_agent_evidence.py")),
        ("ai_agent_repair.py", include_str!("ai_agent_repair.py")),
        ("ai_agent_runtime.py", include_str!("ai_agent_runtime.py")),
        ("ai_agent_journal.py", include_str!("ai_agent_journal.py")),
        ("ai_agent_memory.py", include_str!("ai_agent_memory.py")),
    ] {
        fs::write(ctrl_dir.join(name), source).map_err(|e| e.to_string())?;
    }
    fs::write(ctrl_dir.join("playwright_driver.py"), PLAYWRIGHT_DRIVER_PY).map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("playwright_extract.py"), PLAYWRIGHT_EXTRACT_PY).map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("adaptive_locator.py"), ADAPTIVE_LOCATOR_PY).map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("browser_observe.py"), BROWSER_OBSERVE_PY).map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("runtime_support.py"), RUNTIME_SUPPORT_PY).map_err(|e| e.to_string())?;
    fs::write(ctrl_dir.join("doubao_acp.py"), DOUBAO_ACP_PY).map_err(|e| e.to_string())?;

    let conversation_preview = payload["conversationPreview"].as_bool() == Some(true);
    let mut model_cfg = resolve_ephemeral_model_cfg(workspace, payload);
    let mut model_chain = resolve_ephemeral_model_chain(workspace, payload);
    crate::model_jailbreak::attach_to_model_configs(workspace, &mut model_cfg, &mut model_chain)?;
    let explicit_skills: Vec<String> = payload
        .get("skillIds")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();
    let skill_query = format!(
        "{} {} {}",
        payload.get("targetUrl").and_then(Value::as_str).unwrap_or(""),
        payload.get("instruction").and_then(Value::as_str).unwrap_or(""),
        payload.get("failureSummary").and_then(Value::as_str).unwrap_or(""),
    );
    let skills_bundle = crate::extensions::skills::match_skills_for_task(workspace, &skill_query, &explicit_skills, 2)
        .unwrap_or_else(|_| json!({ "catalog": [], "loaded": [] }));
    let mcp_servers = crate::extensions::mcp::build_ephemeral_agent_mcp_bundle(workspace);
    let operator_prompt = load_operator_persona(workspace);
    let reverse_intent_query = format!(
        "{} {}",
        payload.get("instruction").and_then(Value::as_str).unwrap_or(""),
        payload.get("failureSummary").and_then(Value::as_str).unwrap_or(""),
    );
    let reverse_intent = crate::extensions::skills::match_skills_for_task(
        workspace,
        &reverse_intent_query,
        &explicit_skills,
        2,
    )
    .ok()
    .and_then(|matched| {
        matched["loaded"].as_array().map(|loaded| {
            loaded.iter().any(|item| {
                item["id"].as_str().is_some_and(|id| {
                    id != "_shared" && crate::extensions::reverse_pack::REVERSE_SKILL_IDS.contains(&id)
                })
            })
        })
    })
    .unwrap_or(false);

    let target_url = payload.get("targetUrl").and_then(Value::as_str).unwrap_or("");
    let storage_state_path = crate::site_sessions::resolve_storage_state_for_url(workspace, target_url, "")
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    let workbench_settings = crate::workbench_settings::load_workbench_settings(workspace);
    let permission_mode = crate::workbench_settings::resolve_ai_permission_mode(
        payload.get("permissionMode").and_then(Value::as_str),
        &workbench_settings.general.default_permission_mode,
    );

    let run_id = format!("ai_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let stdin_cfg = json!({
        "runId": &run_id,
        "journalPath": workspace_db_path(workspace),
        "resumeRunId": payload.get("resumeRunId").and_then(Value::as_str),
        "mode": mode,
        "conversationPreview": conversation_preview,
        "targetUrl": target_url,
        "instruction": payload.get("instruction").and_then(Value::as_str).unwrap_or(""),
        "chatHistory": payload.get("chatHistory").cloned().unwrap_or(Value::Null),
        "currentGoal": payload.get("currentGoal").and_then(Value::as_str),
        "contextWindow": payload.get("contextWindow").and_then(Value::as_u64),
        "previewCheckpoint": payload.get("previewCheckpoint"),
        "chatSessionId": payload.get("chatSessionId").and_then(Value::as_str).unwrap_or(""),
        "sampleHtml": payload.get("sampleHtml").and_then(Value::as_str).unwrap_or(""),
        "existingDsl": payload.get("existingDsl").cloned().unwrap_or(Value::Null),
        "failureSummary": payload.get("failureSummary").and_then(Value::as_str).unwrap_or(""),
        "usePlaywright": payload.get("usePlaywright").and_then(Value::as_bool).unwrap_or(true),
        "engineHint": payload.get("engineHint").and_then(Value::as_str).unwrap_or("auto"),
        "reasoningEffort": payload.get("reasoningEffort").and_then(Value::as_str).unwrap_or("medium"),
        "serviceTier": payload.get("serviceTier").and_then(Value::as_str).unwrap_or("standard"),
        // t3code runtime modes (default full access). Legacy keys stay accepted for persisted drafts.
        "permissionMode": permission_mode,
        "storageStatePath": storage_state_path,
        "timeoutSec": payload.get("timeoutSec").and_then(Value::as_f64).unwrap_or(25.0),
        "writeConfirmTimeoutSec": payload.get("writeConfirmTimeoutSec").and_then(Value::as_u64).unwrap_or(30),
        "model": model_cfg,
        "modelChain": model_chain,
        "operatorPrompt": operator_prompt,
        "reverseIntent": !conversation_preview && reverse_intent,
        "skills": skills_bundle,
        "mcpServers": mcp_servers,
    })
    .to_string();

    let stdout_file = File::create_new(ctrl_dir.join("stdout.json")).map_err(|e| e.to_string())?;
    let stderr_file = File::create_new(ctrl_dir.join("stderr.log")).map_err(|e| e.to_string())?;

    let fallback_effort = payload.get("reasoningEffort").and_then(Value::as_str).unwrap_or("medium");
    let doubao_bridge = find_doubao_cli_candidate(&model_cfg, &model_chain, fallback_effort)
        .and_then(|(binary, model, effort)| doubao_bridge_for(workspace, &py, &binary, &model, &effort));

    let mut cmd = Command::new(&py);
    cmd.args(["-I", "-B", "-X", "utf8"])
        .arg(ctrl_dir.join("ai_agent_driver.py"))
        .arg("--control-dir")
        .arg(&ctrl_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file));
    for k in ["PYTHONPATH", "PYTHONHOME"] {
        cmd.env_remove(k);
    }
    crate::workbench_settings::apply_agent_network_proxy(&mut cmd, &workbench_settings.network);
    if let Some((url, token)) = &doubao_bridge {
        cmd.env("OPENSILK_ACP_BRIDGE_URL", url);
        cmd.env("OPENSILK_ACP_BRIDGE_TOKEN", token);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child: Child = cmd.spawn().map_err(|e| format!("无法启动 AI Agent 进程：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(stdin_cfg.as_bytes());
    }

    let state = Arc::new(Mutex::new(AiRunState {
        run_id: run_id.clone(),
        mode: mode.to_owned(),
        status: "running".into(),
        steps_used: 0,
        total_tokens: 0,
        estimated_cost_usd: 0.0,
        usage: Value::Null,
        started_at: Instant::now(),
        duration_ms: None,
        revision: 0,
        events: Vec::new(),
        result: None,
        error: String::new(),
        error_code: String::new(),
        write_confirm_summary: String::new(),
        control_dir: ctrl_dir.clone(),
        stop_requested_at: None,
    }));
    runs_map()
        .lock()
        .map_err(|_| "AI 运行表锁不可用".to_string())?
        .insert(run_id.clone(), state.clone());

    let ws = workspace.to_path_buf();
    let journal_run_id = run_id.clone();
    thread::spawn(move || {
        let _keep = temp_dir;
        let events_path = ctrl_dir.join("events.jsonl");
        let stdout_path = ctrl_dir.join("stdout.json");
        let stderr_path = ctrl_dir.join("stderr.log");
        let mut ev_off = 0u64;

        let apply_evs = |evs: Vec<Value>| {
            if let Ok(mut st) = state.lock() {
                for mut ev in evs {
                    if let Some(u) = ev.get("stepsUsed").and_then(Value::as_u64) { st.steps_used = u; }
                    if let Some(t) = ev.get("totalTokens").and_then(Value::as_u64) { st.total_tokens = t; }
                    if let Some(c) = ev.get("estimatedCostUsd").and_then(Value::as_f64) { st.estimated_cost_usd = c; }
                    // Keep usage only on the snapshot, moving it out of the retained event.
                    if let Some(usage) = ev.as_object_mut().and_then(|obj| obj.remove("usage"))
                        && !usage.is_null()
                    {
                        st.usage = usage;
                    }
                    match ev.get("event").and_then(Value::as_str).unwrap_or("") {
                        "awaiting_write_confirm" => {
                            st.status = "awaiting_write_confirm".into();
                            st.write_confirm_summary = sanitize_log_text(ev.get("summary").and_then(Value::as_str).unwrap_or(""));
                        }
                        "write_confirmed" => {
                            st.status = "running".into();
                            st.write_confirm_summary.clear();
                        }
                        "paused_needs_human" => {
                            st.status = "paused_needs_human".into();
                            if let Some(ec) = ev.get("errorCode").and_then(Value::as_str) {
                                st.error_code = ec.to_owned();
                            }
                            if let Some(n) = ev.get("note").and_then(Value::as_str) {
                                st.error = sanitize_log_text(n);
                            }
                        }
                        _ => {}
                    }
                    st.push_event(ev);
                }
            }
        };

        loop {
            apply_evs(tail_jsonl(&events_path, &mut ev_off));
            let kill = state.lock().ok().and_then(|s| s.stop_requested_at).is_some_and(|t| t.elapsed() > Duration::from_secs(3));
            if kill {
                let _ = child.kill();
            }
            match child.try_wait() {
                Ok(Some(_)) => {
                    apply_evs(tail_jsonl(&events_path, &mut ev_off));
                    if state.lock().is_ok_and(|st| st.stop_requested_at.is_some()) {
                        // A force-killed Python worker cannot clear its candidate or report a stop.
                        if let Ok(conn) = open_db(&workspace_db_path(&ws)) {
                            let _ = conn.execute(
                                "UPDATE agent_journal_runs SET phase='stopped', checkpoint=NULL WHERE run_id=?1",
                                params![journal_run_id],
                            );
                        }
                        let mut tokens = 0;
                        if let Ok(mut st) = state.lock() {
                            st.status = "stopped".into();
                            st.error_code = "EMERGENCY_STOPPED".into();
                            st.error = "用户已停止任务。".into();
                            st.duration_ms = Some(st.started_at.elapsed().as_millis() as u64);
                            st.events.retain(|e| e["event"] != "preview_checkpoint");
                            st.result = Some(json!({"ok":false, "status":"stopped", "errorCode":"EMERGENCY_STOPPED"}));
                            st.revision += 1;
                            tokens = st.total_tokens;
                        }
                        record_ai_tokens(&ws, tokens);
                        break;
                    }
                    let raw = fs::read_to_string(&stdout_path).unwrap_or_default();
                    let parsed: Option<Value> = serde_json::from_str(&raw).ok();
                    if let Some(mut res) = parsed {
                        let tok = res.get("totalTokens").and_then(Value::as_u64).unwrap_or(0);
                        record_ai_tokens(&ws, tok);
                        // Enforce Rust DSL v2 schema validation gate on compiled output!
                        if res.get("ok") == Some(&json!(true))
                            && let Some(dsl) = res.get("dsl")
                        {
                            match validate_dsl_v2(dsl) {
                                Ok(valid_dsl) => {
                                    res["dsl"] = valid_dsl;
                                    res["schemaValidated"] = json!(true);
                                }
                                Err(e) => {
                                    res["ok"] = json!(false);
                                    res["status"] = json!("failed");
                                    res["errorCode"] = json!("SCHEMA_VALIDATION_FAILED");
                                    res["error"] = json!(format!("编译生成的 DSL v2 未通过 Rust Schema 校验：{e}"));
                                }
                            }
                        }
                        if let Ok(mut st) = state.lock() {
                            st.status = res.get("status").and_then(Value::as_str).unwrap_or("completed").to_owned();
                            if st.status != "failed" {
                                st.events.retain(|e| e["event"] != "preview_checkpoint");
                            }
                            st.error = sanitize_log_text(res.get("error").and_then(Value::as_str).unwrap_or(""));
                            st.error_code = res.get("errorCode").and_then(Value::as_str).unwrap_or("").to_owned();
                            st.total_tokens = st.total_tokens.max(tok);
                            if let Some(u) = res.get("usage") && !u.is_null() {
                                st.usage = u.clone();
                            }
                            st.duration_ms = Some(
                                res.get("durationMs")
                                    .and_then(Value::as_u64)
                                    .unwrap_or_else(|| st.started_at.elapsed().as_millis() as u64),
                            );
                            st.result = Some(res);
                            st.revision += 1;
                        }
                    } else if let Ok(mut st) = state.lock() {
                        st.status = "failed".into();
                        st.revision += 1;
                        st.error_code = "AGENT_CRASH".into();
                        let err_txt = fs::read_to_string(&stderr_path).unwrap_or_default();
                        st.error = sanitize_log_text(err_txt.trim()).chars().take(400).collect();
                        st.duration_ms = Some(st.started_at.elapsed().as_millis() as u64);
                    }
                    break;
                }
                Ok(None) => thread::sleep(Duration::from_millis(100)),
                Err(err) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Ok(mut st) = state.lock() {
                        st.status = "failed".into();
                        st.error_code = "AGENT_WAIT_FAILED".into();
                        st.error = format!("读取 Agent 进程状态失败：{err}");
                        st.duration_ms = Some(st.started_at.elapsed().as_millis() as u64);
                        st.revision += 1;
                    }
                    break;
                }
            }
        }
    });

    Ok(json!({ "ok": true, "runId": run_id, "mode": mode, "status": "running" }))
}

pub fn poll_ai_agent(run_id: &str) -> Result<Value> {
    poll_ai_agent_since(run_id, None)
}

fn poll_ai_agent_since(run_id: &str, since_revision: Option<u64>) -> Result<Value> {
    let entry = runs_map()
        .lock()
        .map_err(|_| "AI 运行表锁不可用".to_string())?
        .get(run_id)
        .cloned()
        .ok_or_else(|| format!("未找到 AI Agent 运行记录：{run_id}"))?;
    let st = entry.lock().map_err(|_| "状态锁不可用".to_string())?;
    Ok(ai_snapshot(&st, since_revision))
}

fn ai_snapshot(st: &AiRunState, since_revision: Option<u64>) -> Value {
    if since_revision == Some(st.revision)
        && matches!(st.status.as_str(), "running" | "awaiting_write_confirm")
        && st.result.is_none()
    {
        return json!({
            "ok": true, "runId": st.run_id, "status": st.status,
            "revision": st.revision, "unchanged": true,
        });
    }
    json!({
        "ok": true,
        "runId": st.run_id,
        "revision": st.revision,
        "mode": st.mode,
        "status": st.status,
        "stepsUsed": st.steps_used,
        "totalTokens": st.total_tokens,
        "estimatedCostUsd": st.estimated_cost_usd,
        "usage": st.usage,
        "durationMs": st.duration_ms.unwrap_or_else(|| st.started_at.elapsed().as_millis() as u64),
        "writeConfirmSummary": st.write_confirm_summary,
        "error": st.error,
        "errorCode": st.error_code,
        "events": st.events,
        "result": st.result,
    })
}

pub fn list_ai_run_summaries(limit: usize) -> Vec<Value> {
    let entries: Vec<_> = match runs_map().lock() {
        Ok(runs) => runs.values().cloned().collect(),
        Err(_) => return Vec::new(),
    };
    let mut out = Vec::new();
    for entry in entries {
        if let Ok(st) = entry.lock() {
            out.push(json!({
                "runId": st.run_id,
                "mode": st.mode,
                "status": st.status,
                "stepsUsed": st.steps_used,
                "totalTokens": st.total_tokens,
                "durationMs": st.duration_ms.unwrap_or_else(|| st.started_at.elapsed().as_millis() as u64),
                "writeConfirmSummary": st.write_confirm_summary,
                "error": sanitize_log_text(&st.error),
            }));
        }
    }
    out.sort_by(|a, b| {
        let rank = |v: &Value| match v["status"].as_str().unwrap_or("") {
            "awaiting_write_confirm" => 0,
            "running" => 1,
            _ => 2,
        };
        rank(a).cmp(&rank(b)).then_with(|| a["durationMs"].as_u64().cmp(&b["durationMs"].as_u64()))
    });
    out.truncate(limit.min(30));
    out
}

pub fn ai_run_mobile_detail(run_id: &str) -> Result<Value> {
    let entry = runs_map()
        .lock()
        .map_err(|_| "AI 运行表锁不可用".to_string())?
        .get(run_id)
        .cloned()
        .ok_or_else(|| format!("未找到 AI Agent 运行记录：{run_id}"))?;
    let st = entry.lock().map_err(|_| "状态锁不可用".to_string())?;
    let events: Vec<&Value> = st.events.iter().rev().take(30).collect();
    let events: Vec<Value> = events.into_iter().rev().cloned().collect();
    Ok(json!({
        "ok": true,
        "runId": st.run_id,
        "mode": st.mode,
        "status": st.status,
        "stepsUsed": st.steps_used,
        "totalTokens": st.total_tokens,
        "durationMs": st.duration_ms.unwrap_or_else(|| st.started_at.elapsed().as_millis() as u64),
        "writeConfirmSummary": st.write_confirm_summary,
        "error": sanitize_log_text(&st.error),
        "events": events,
    }))
}

pub fn control_ai_agent(run_id: &str, action: &str) -> Result<Value> {
    let entry = runs_map()
        .lock()
        .map_err(|_| "AI 运行表锁不可用".to_string())?
        .get(run_id)
        .cloned()
        .ok_or_else(|| format!("未找到 AI Agent 运行记录：{run_id}"))?;
    let mut st = entry.lock().map_err(|_| "状态锁不可用".to_string())?;
    match action {
        "stop" => {
            st.stop_requested_at = Some(Instant::now());
            let _ = fs::write(st.control_dir.join("stop.flag"), b"1");
        }
        "approve_write" | "reject_write" => {
            // Reject stale approvals after timeout or an earlier decision while holding the state lock.
            if st.status != "awaiting_write_confirm" {
                return Err("当前没有等待审批的写入操作，请刷新状态后再试。".into());
            }
            let flag = if action == "approve_write" { "approve.flag" } else { "reject.flag" };
            fs::write(st.control_dir.join(flag), b"1").map_err(|e| format!("写入审批回执失败：{e}"))?;
        }
        other => return Err(format!("不支持的 AI 控制指令：{other}")),
    }
    Ok(json!({ "ok": true, "runId": run_id, "action": action }))
}

fn prewarm_ai_agent(workspace: &Path, payload: &Value) -> Result<Value> {
    let py = playwright_interpreter()
        .or_else(crate::engine::interpreter)
        .ok_or_else(|| "未检测到本机 Python 3 解释器".to_string())?;
    let fallback_effort = payload
        .get("reasoningEffort")
        .and_then(Value::as_str)
        .unwrap_or("medium");
    let model_cfg = resolve_ephemeral_model_cfg(workspace, payload);
    let model_chain = resolve_ephemeral_model_chain(workspace, payload);
    let Some((binary, model, effort)) = find_doubao_cli_candidate(&model_cfg, &model_chain, fallback_effort) else {
        return Ok(json!({ "ok": true, "prewarmed": false, "reason": "not-doubao-cli" }));
    };
    let ok = doubao_bridge_for(workspace, &py, &binary, &model, &effort).is_some();
    Ok(json!({ "ok": true, "prewarmed": ok }))
}

pub fn ai_agent_action(workspace: &Path, action: &str, payload: &Value) -> Result<Value> {
    match action {
        "prewarm" => prewarm_ai_agent(workspace, payload),
        "start_compile" => start_ai_agent(workspace, "compile", payload),
        "start_repair" => start_ai_agent(workspace, "repair", payload),
        "poll" => {
            let rid = payload.get("runId").and_then(Value::as_str).ok_or("missing runId")?;
            poll_ai_agent_since(rid, payload.get("sinceRevision").and_then(Value::as_u64))
        }
        "control" => {
            let rid = payload.get("runId").and_then(Value::as_str).ok_or("missing runId")?;
            let act = payload.get("action").and_then(Value::as_str).ok_or("missing action")?;
            control_ai_agent(rid, act)
        }
        "save_profile" => save_ai_profile_config(workspace, payload),
        other => Err(format!("不支持的 AI Agent 操作：{other}")),
    }
}

#[cfg(test)]
#[test]
fn ai_snapshot_skips_unchanged_history() {
    let mut run = AiRunState {
        run_id: "ai_test".into(),
        mode: "compile".into(),
        status: "running".into(),
        steps_used: 0,
        total_tokens: 0,
        estimated_cost_usd: 0.0,
        usage: Value::Null,
        started_at: Instant::now(),
        duration_ms: None,
        revision: 0,
        events: Vec::new(),
        result: None,
        error: String::new(),
        error_code: String::new(),
        write_confirm_summary: String::new(),
        control_dir: PathBuf::new(),
        stop_requested_at: None,
    };
    for i in 0..200 {
        run.push_event(json!({"event":"step", "step":i, "message":"x".repeat(100)}));
    }
    run.push_event(json!({"event":"chat_delta", "text":"a"}));
    let full = ai_snapshot(&run, None);
    assert_eq!(full["events"].as_array().unwrap().len(), 200);
    let idle = ai_snapshot(&run, full["revision"].as_u64());
    assert_eq!(idle["unchanged"], true);
    assert!(idle.get("events").is_none());
    println!("AI poll bytes: {} -> {}", full.to_string().len(), idle.to_string().len());
    run.push_event(json!({"event":"chat_delta", "text":"ab"}));
    let changed = ai_snapshot(&run, full["revision"].as_u64());
    assert_eq!(changed["events"][199]["text"], "ab");
    run.push_event(json!({"event":"step"}));
    run.push_event(json!({"event":"chat_delta", "text":"abc"}));
    assert_eq!(run.events.len(), 200);
    assert_eq!(run.events[198]["event"], "step");
    assert_eq!(run.events[199]["text"], "abc");
    run.status = "completed".into();
    run.result = Some(json!({"chatReply":"abc"}));
    assert_eq!(ai_snapshot(&run, Some(run.revision))["result"]["chatReply"], "abc");
}

#[cfg(test)]
#[test]
fn ai_approval_rejects_stale_non_pending_state() {
    let dir = tempfile::tempdir().unwrap();
    let run_id = format!("ai_test_{}", Uuid::new_v4().simple());
    let run = AiRunState {
        run_id: run_id.clone(),
        mode: "chat".into(),
        status: "running".into(),
        steps_used: 1,
        total_tokens: 10,
        estimated_cost_usd: 0.0,
        usage: Value::Null,
        started_at: Instant::now(),
        duration_ms: None,
        revision: 0,
        events: Vec::new(),
        result: None,
        error: String::new(),
        error_code: String::new(),
        write_confirm_summary: "测试写入摘要".into(),
        control_dir: dir.path().to_path_buf(),
        stop_requested_at: None,
    };
    runs_map().lock().unwrap().insert(run_id.clone(), Arc::new(Mutex::new(run)));

    assert!(control_ai_agent(&run_id, "approve_write").is_err());
    assert!(control_ai_agent(&run_id, "reject_write").is_err());
    assert!(!dir.path().join("approve.flag").exists());
    assert!(!dir.path().join("reject.flag").exists());

    if let Some(entry) = runs_map().lock().unwrap().get(&run_id).cloned() {
        entry.lock().unwrap().status = "awaiting_write_confirm".into();
    }
    assert!(control_ai_agent(&run_id, "approve_write").is_ok());
    assert!(dir.path().join("approve.flag").exists());
    runs_map().lock().unwrap().remove(&run_id);
}
