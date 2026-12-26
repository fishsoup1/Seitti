use opensilk::{
    MAX_SAMPLE, Result, demo,
    dsl_v2::{classify_runtime, validate_dsl_v2},
    dsl_v2_export::export_flow_v2_scrapy_project,
    engine::Job,
    env_health::check_env_health,
    export_project,
    live_runner::{LiveRunOptions, control_live_run, poll_live_run, start_live_run},
    m1_export::export_m1_to_path,
    m1_store::m1_store_op,
    m2_runtime::{auto_export_local_file, probe_local_browsers, run_db_adapter, run_file_downloader},
    memory_guard::check_memory_pressure,
    read_text,
    site_sessions::{
        capture_site_session, delete_site_session, fetch_live_page_snapshot, list_site_sessions,
        save_manual_session_cookies,
    },
    sqlite_ingest::{
        compare_dataset_runs, export_dataset_sqlite, ingest_to_sqlite, inspect_sqlite_warehouse,
        query_sqlite_datacenter_paged, sqlite_cache_get, sqlite_cache_put,
    },
    workflow::compile,
};
use serde_json::{Value, json};
use std::{
    env,
    io::{self, BufRead, Write},
    path::Path,
    time::Duration,
};

fn run(args: &[String]) -> Result<Value> {
    let usage = "opensilk-cli run <task_id> [--workspace dir] [--engine auto|scrapy|playwright] [--allow-loopback] [--timeout-sec N] | env-check [workspace] | demo [api] | check workflow.json | preview workflow.json sample.html | generate workflow.json sample.html output-folder | flow-v2-ingest dsl_v2.json payload.json db.sqlite table_name | sqlite-inspect db.sqlite";
    let cmd = args.first().map(String::as_str).unwrap_or("");
    if cmd == "run" && args.len() >= 2 {
        let task_id = &args[1];
        let mut ws = env::var_os("CC_SCRAPY_WORKSPACE")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from("."));
        let mut engine: Option<String> = None;
        let mut allow_loopback = false;
        let mut timeout_sec = 300u64;
        let mut i = 2usize;
        while i < args.len() {
            match args[i].as_str() {
                "--workspace" if i + 1 < args.len() => { ws = std::path::PathBuf::from(&args[i + 1]); i += 2; }
                "--engine" if i + 1 < args.len() => { engine = Some(args[i + 1].clone()); i += 2; }
                "--allow-loopback" => { allow_loopback = true; i += 1; }
                "--timeout-sec" if i + 1 < args.len() => {
                    timeout_sec = args[i + 1].parse().unwrap_or(300);
                    i += 2;
                }
                _ => { i += 1; }
            }
        }
        return opensilk::scheduler::run_task_cli(&ws, task_id, engine, allow_loopback, timeout_sec);
    }
    if cmd == "flow-v2-ingest" && args.len() == 5 {
        let dsl: Value = serde_json::from_str(&read_text(Path::new(&args[1]), 512 * 1024)?)
            .map_err(|e| e.to_string())?;
        let payload: Value =
            serde_json::from_str(&read_text(Path::new(&args[2]), 16 * 1024 * 1024)?)
                .map_err(|e| e.to_string())?;
        return ingest_to_sqlite(Path::new(&args[3]), &args[4], &dsl, &payload);
    }
    if cmd == "sqlite-inspect" && args.len() == 2 {
        return inspect_sqlite_warehouse(Path::new(&args[1]));
    }
    if cmd == "env-check" && args.len() <= 2 {
        let ws = args
            .get(1)
            .map(Path::new)
            .unwrap_or_else(|| Path::new("."));
        return check_env_health(ws);
    }
    let (ir, sample) = match (cmd, args.len()) {
        ("demo", 1) | ("demo", 2) => {
            let example = demo(args.get(1).is_some_and(|s| s == "api"));
            (
                example["ir"].clone(),
                example["sample"].as_str().unwrap().to_owned(),
            )
        }
        ("check", 2) | ("preview", 3) | ("generate", 4) => {
            let ir: Value = serde_json::from_str(&read_text(Path::new(&args[1]), 256 * 1024)?)
                .map_err(|e| e.to_string())?;
            let sample = if args.len() >= 3 {
                read_text(Path::new(&args[2]), MAX_SAMPLE)?
            } else {
                String::new()
            };
            (ir, sample)
        }
        _ => return Err(usage.into()),
    };
    let plan = compile(&ir)?;
    match cmd {
        "check" => Ok(
            json!({"name":plan.name,"fields":plan.fields.len(),"maxPages":plan.max_pages,"ok":true}),
        ),
        "generate" => Ok(json!({"path":export_project(Path::new(&args[3]),&plan,&sample)?})),
        _ => {
            let mut job = Job::start(&plan, &sample, false)?;
            loop {
                if let Some(report) = job.poll()? {
                    return Ok(report.summary);
                }
                std::thread::sleep(Duration::from_millis(40));
            }
        }
    }
}
fn run_jsonl_rpc() -> Result<()> {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    for line_res in stdin.lock().lines() {
        let line = line_res.map_err(|e| e.to_string())?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let resp = json!({"id": Value::Null, "ok": false, "error": format!("invalid json: {e}")});
                writeln!(stdout, "{}", serde_json::to_string(&resp).unwrap())
                    .map_err(|e| e.to_string())?;
                stdout.flush().map_err(|e| e.to_string())?;
                continue;
            }
        };
        let req_id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");
        let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

        if method == "shutdown" {
            let resp = json!({"id": req_id, "ok": true, "result": {"bye": true}});
            writeln!(stdout, "{}", serde_json::to_string(&resp).unwrap())
                .map_err(|e| e.to_string())?;
            stdout.flush().map_err(|e| e.to_string())?;
            break;
        }

        let res: Result<Value> = match method {
            "ping" => Ok(json!({"service": "opensilk-rpc", "version": "0.3.0"})),
            "memory_status" => {
                let hw = params
                    .get("highWaterPercent")
                    .and_then(Value::as_u64)
                    .unwrap_or(85) as u8;
                serde_json::to_value(check_memory_pressure(hw)).map_err(|e| e.to_string())
            }
            "validate_v2" => {
                let doc = params.get("doc").cloned().unwrap_or(Value::Null);
                validate_dsl_v2(&doc).and_then(|c| classify_runtime(&c))
            }
            "ingest_sqlite" => {
                let db = params
                    .get("dbPath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing dbPath".to_string())?;
                let tbl = params
                    .get("table")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing table".to_string())?;
                let doc = params.get("doc").cloned().unwrap_or(Value::Null);
                let payload = params.get("payload").cloned().unwrap_or(Value::Null);
                ingest_to_sqlite(Path::new(db), tbl, &doc, &payload)
            }
            "query_datacenter" => {
                let db = params
                    .get("dbPath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing dbPath".to_string())?;
                let tbl = params.get("table").and_then(Value::as_str);
                let q = params.get("query").and_then(Value::as_str);
                let lim = params.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
                let off = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                query_sqlite_datacenter_paged(Path::new(db), tbl, q, lim, off)
            }
            "export_dataset_sqlite" => {
                let db = params
                    .get("dbPath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing dbPath".to_string())?;
                let tbl = params
                    .get("table")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing table".to_string())?;
                let target = params
                    .get("targetPath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing targetPath".to_string())?;
                export_dataset_sqlite(Path::new(db), tbl, Path::new(target))
            }
            "compare_dataset_runs" => {
                let db = params
                    .get("dbPath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing dbPath".to_string())?;
                let tbl = params
                    .get("table")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing table".to_string())?;
                let a = params.get("runIdA").and_then(Value::as_i64).unwrap_or(0);
                let b = params.get("runIdB").and_then(Value::as_i64).unwrap_or(0);
                compare_dataset_runs(Path::new(db), tbl, a, b)
            }
            "inspect_sqlite" => {
                let db = params
                    .get("dbPath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing dbPath".to_string())?;
                inspect_sqlite_warehouse(Path::new(db))
            }
            "cache_put" => {
                let db = params
                    .get("dbPath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing dbPath".to_string())?;
                let ns = params.get("namespace").and_then(Value::as_str).unwrap_or("default");
                let k = params.get("key").and_then(Value::as_str).unwrap_or("");
                let v = params.get("value").cloned().unwrap_or(Value::Null);
                let ttl = params.get("ttlSec").and_then(Value::as_u64).unwrap_or(3600);
                sqlite_cache_put(Path::new(db), ns, k, &v, ttl)
            }
            "cache_get" => {
                let db = params
                    .get("dbPath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing dbPath".to_string())?;
                let ns = params.get("namespace").and_then(Value::as_str).unwrap_or("default");
                let k = params.get("key").and_then(Value::as_str).unwrap_or("");
                sqlite_cache_get(Path::new(db), ns, k)
            }
            "m1_store" => {
                let db = params
                    .get("dbPath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing dbPath".to_string())?;
                let op = params
                    .get("op")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing op".to_string())?;
                let payload = params.get("payload").cloned().unwrap_or_else(|| json!({}));
                m1_store_op(Path::new(db), op, &payload)
            }
            "m1_export" => {
                let fmt = params
                    .get("format")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing format".to_string())?;
                let target = params
                    .get("targetPath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing targetPath".to_string())?;
                let task_name = params
                    .get("taskName")
                    .and_then(Value::as_str)
                    .unwrap_or("导出任务");
                let payload = params.get("payload").cloned().unwrap_or(Value::Null);
                let include_bom = params
                    .get("includeBom")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let allow_empty = params
                    .get("allowEmpty")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                export_m1_to_path(
                    fmt,
                    Path::new(target),
                    task_name,
                    &payload,
                    include_bom,
                    allow_empty,
                )
            }
            "m2_auto_export" => auto_export_local_file(&params),
            "m2_db_adapter" => run_db_adapter(&params),
            "m2_download" => run_file_downloader(&params),
            "m2_probe_browsers" => Ok(probe_local_browsers()),
            "env_health" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .unwrap_or(".");
                check_env_health(Path::new(ws))
            }
            "start_live_run" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing workspace".to_string())?;
                let doc = params.get("doc").cloned().unwrap_or(Value::Null);
                let opts: LiveRunOptions = params
                    .get("options")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|e| format!("invalid live options: {e}"))?
                    .unwrap_or_default();
                start_live_run(Path::new(ws), &doc, opts)
            }
            "poll_live_run" => {
                let run_id = params
                    .get("runId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing runId".to_string())?;
                let since = params
                    .get("sinceEvent")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                poll_live_run(run_id, since)
            }
            "control_live_run" => {
                let run_id = params
                    .get("runId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing runId".to_string())?;
                let action = params
                    .get("action")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing action".to_string())?;
                control_live_run(run_id, action)
            }
            "capture_site_session" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing workspace".to_string())?;
                let url = params
                    .get("url")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing url".to_string())?;
                let tid = params.get("taskId").and_then(Value::as_str).unwrap_or("");
                let opts = params.get("options").cloned().unwrap_or_else(|| json!({}));
                capture_site_session(Path::new(ws), url, tid, &opts)
            }
            "save_site_session_cookies" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing workspace".to_string())?;
                let domain = params
                    .get("domain")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing domain".to_string())?;
                let tid = params.get("taskId").and_then(Value::as_str).unwrap_or("");
                let cookies = params.get("cookies").cloned().unwrap_or_else(|| json!([]));
                save_manual_session_cookies(Path::new(ws), domain, tid, &cookies)
            }
            "list_site_sessions" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing workspace".to_string())?;
                list_site_sessions(Path::new(ws))
            }
            "delete_site_session" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing workspace".to_string())?;
                let id = params
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing id".to_string())?;
                delete_site_session(Path::new(ws), id)
            }
            "fetch_live_snapshot" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing workspace".to_string())?;
                let url = params
                    .get("url")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing url".to_string())?;
                let tid = params.get("taskId").and_then(Value::as_str).unwrap_or("");
                let opts = params.get("options").cloned().unwrap_or_else(|| json!({}));
                fetch_live_page_snapshot(Path::new(ws), url, tid, &opts)
            }
            "export_scrapy_project" => {
                let doc = params.get("doc").cloned().unwrap_or(Value::Null);
                let out = params
                    .get("outputDir")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing outputDir".to_string())?;
                export_flow_v2_scrapy_project(&doc, Path::new(out))
            }
            "proxy_pool" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing workspace".to_string())?;
                let action = params
                    .get("action")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing action".to_string())?;
                let payload = params.get("payload").cloned().unwrap_or_else(|| json!({}));
                opensilk::proxy_pool::proxy_pool_action(Path::new(ws), action, &payload)
            }
            "scheduler" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing workspace".to_string())?;
                let action = params
                    .get("action")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing action".to_string())?;
                let payload = params.get("payload").cloned().unwrap_or_else(|| json!({}));
                opensilk::scheduler::scheduler_action(Path::new(ws), action, &payload)
            }
            "notifier" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing workspace".to_string())?;
                let action = params
                    .get("action")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing action".to_string())?;
                let payload = params.get("payload").cloned().unwrap_or_else(|| json!({}));
                opensilk::notifier::notifier_action(Path::new(ws), action, &payload)
            }
            "ai_agent" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing workspace".to_string())?;
                let action = params
                    .get("action")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing action".to_string())?;
                let payload = params.get("payload").cloned().unwrap_or_else(|| json!({}));
                opensilk::ai_agent::ai_agent_action(Path::new(ws), action, &payload)
            }
            "extensions" => {
                let ws = params
                    .get("workspace")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing workspace".to_string())?;
                let action = params
                    .get("action")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing action".to_string())?;
                let payload = params.get("payload").cloned().unwrap_or_else(|| json!({}));
                opensilk::extensions::extensions_action(Path::new(ws), action, &payload)
            }
            _ => Err(format!("unknown rpc method: {method}")),
        };

        let envelope = match res {
            Ok(val) => json!({"id": req_id, "ok": true, "result": val}),
            Err(err) => json!({"id": req_id, "ok": false, "error": err}),
        };
        writeln!(stdout, "{}", serde_json::to_string(&envelope).unwrap())
            .map_err(|e| e.to_string())?;
        stdout.flush().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn main() {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    if raw_args.len() == 2 && raw_args[0] == "--mode" && raw_args[1] == "mcp-task-query" {
        if opensilk::mcp_local_stdio::run_stdio().is_err() {
            std::process::exit(1);
        }
        return;
    }
    if raw_args.len() == 2 && raw_args[0] == "--mode" && raw_args[1] == "rpc" {
        if let Err(e) = run_jsonl_rpc() {
            eprintln!("{e}");
            std::process::exit(1);
        }
        return;
    }
    match run(&raw_args) {
        Ok(v) => {
            println!("{}", serde_json::to_string_pretty(&v).unwrap());
            if let Some(s) = v["status"].as_str() {
                match s {
                    "success" => {}
                    "warning" => std::process::exit(2),
                    _ => std::process::exit(1),
                }
            }
        }
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}
