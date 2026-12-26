use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

use opensilk_phase3::adapter::{
    adapter_authorize_site, adapter_create, adapter_output, adapter_pause, adapter_resolve_block,
    adapter_resume, adapter_set_cross_task_quota, adapter_set_memory_recommendation,
    adapter_status, adapter_stop, adapter_stop_acceleration, start_run, Phase3StartOptions,
};
use opensilk_phase2::errors::{err, AppError, AppResult};
use opensilk_phase2::process::ChildOptions;
use serde::Serialize;
use serde_json::{Map, Value};

fn parse_flags(
    args: &[String],
    value_flags: &[&str],
    bool_flags: &[&str],
) -> AppResult<HashMap<String, String>> {
    let mut flags = HashMap::new();
    let mut index = 0;
    while index < args.len() {
        let token = &args[index];
        let Some(name) = token.strip_prefix("--") else {
            return err("invalid_arguments", format!("unexpected argument: {token}"));
        };
        if bool_flags.contains(&name) {
            if flags.insert(name.to_string(), "true".to_string()).is_some() {
                return err("invalid_arguments", format!("duplicate flag: --{name}"));
            }
            index += 1;
            continue;
        }
        if !value_flags.contains(&name) {
            return err("invalid_arguments", format!("unknown flag: --{name}"));
        }
        let Some(value) = args.get(index + 1) else {
            return err("invalid_arguments", format!("missing value for --{name}"));
        };
        if flags.insert(name.to_string(), value.clone()).is_some() {
            return err("invalid_arguments", format!("duplicate flag: --{name}"));
        }
        index += 2;
    }
    Ok(flags)
}

fn required<'a>(flags: &'a HashMap<String, String>, name: &str) -> AppResult<&'a str> {
    flags
        .get(name)
        .map(String::as_str)
        .ok_or_else(|| AppError::new("invalid_arguments", format!("missing --{name}")))
}

fn parse_u64(flags: &HashMap<String, String>, name: &str, default: Option<u64>) -> AppResult<u64> {
    match flags.get(name) {
        Some(text) => text
            .parse::<u64>()
            .map_err(|_| AppError::new("invalid_arguments", format!("--{name} must be an integer"))),
        None => default.ok_or_else(|| AppError::new("invalid_arguments", format!("missing --{name}"))),
    }
}

fn parse_u32(flags: &HashMap<String, String>, name: &str, default: Option<u32>) -> AppResult<u32> {
    match parse_u64(flags, name, default.map(u64::from))? {
        value if value <= u32::MAX as u64 => Ok(value as u32),
        _ => err("invalid_arguments", format!("--{name} is out of range")),
    }
}

fn print_ok<T: Serialize>(value: &T) -> AppResult<()> {
    let mut inner = match serde_json::to_value(value)? {
        Value::Object(map) => map,
        other => {
            let mut map = Map::new();
            map.insert("value".to_string(), other);
            map
        }
    };
    inner.insert("ok".to_string(), Value::Bool(true));
    println!("{}", serde_json::to_string(&Value::Object(inner))?);
    Ok(())
}

fn print_error(error: &AppError) {
    let value =
        serde_json::json!({"ok": false, "error": {"code": error.code, "message": error.message}});
    println!("{value}");
}

fn dispatch(args: &[String]) -> AppResult<i32> {
    let Some(command) = args.first().map(String::as_str) else {
        return err(
            "invalid_arguments",
            "usage: opensilk-phase3-adapter <create|start|status|pause|resume|stop|stop-acceleration|output|authorize-site|set-cross-task-quota|set-memory-recommendation|resolve-block> ...",
        );
    };
    let rest = &args[1..];
    match command {
        "create" => {
            let flags = parse_flags(rest, &["db", "plan", "run-id", "worker-kind"], &[])?;
            let db = PathBuf::from(required(&flags, "db")?);
            let plan_path = PathBuf::from(required(&flags, "plan")?);
            let plan_bytes = fs::read(&plan_path).map_err(|exc| {
                AppError::new(
                    "plan_read_failed",
                    format!("cannot read {}: {exc}", plan_path.display()),
                )
            })?;
            let result = adapter_create(
                &db,
                &plan_bytes,
                flags.get("run-id").map(String::as_str),
                required(&flags, "worker-kind")?,
            )?;
            print_ok(&result)?;
            Ok(0)
        }
        "authorize-site" => {
            let flags = parse_flags(
                rest,
                &["db", "site-key", "max-in-flight", "min-interval-ms"],
                &["owned-local-demo"],
            )?;
            let result = adapter_authorize_site(
                &PathBuf::from(required(&flags, "db")?),
                required(&flags, "site-key")?,
                parse_u32(&flags, "max-in-flight", None)?,
                parse_u64(&flags, "min-interval-ms", Some(0))?,
                flags.contains_key("owned-local-demo"),
            )?;
            print_ok(&result)?;
            Ok(0)
        }
        "set-cross-task-quota" => {
            let flags = parse_flags(
                rest,
                &["db", "site-key", "max-in-flight", "min-interval-ms"],
                &[],
            )?;
            let result = adapter_set_cross_task_quota(
                &PathBuf::from(required(&flags, "db")?),
                required(&flags, "site-key")?,
                parse_u32(&flags, "max-in-flight", None)?,
                parse_u64(&flags, "min-interval-ms", Some(0))?,
            )?;
            print_ok(&result)?;
            Ok(0)
        }
        "set-memory-recommendation" => {
            let flags = parse_flags(rest, &["db", "run-id", "recommendation", "source"], &[])?;
            let source = flags
                .get("source")
                .map(String::as_str)
                .unwrap_or("injected_signal");
            let result = adapter_set_memory_recommendation(
                &PathBuf::from(required(&flags, "db")?),
                required(&flags, "run-id")?,
                parse_u32(&flags, "recommendation", None)?,
                source,
            )?;
            print_ok(&result)?;
            Ok(0)
        }
        "start" => {
            let flags = parse_flags(
                rest,
                &[
                    "db",
                    "run-id",
                    "python",
                    "worker-script",
                    "worker-idle-timeout-ms",
                    "worker-shutdown-grace-ms",
                    "stale-worker-ms",
                    "demo-worker-fault",
                ],
                &[],
            )?;
            let demo_fault = flags.get("demo-worker-fault").cloned();
            if let Some(fault) = demo_fault.as_deref() {
                if !matches!(
                    fault,
                    "before_commit" | "after_commit_before_ack" | "duplicate_commit_after_ack"
                ) {
                    return err("invalid_arguments", "unsupported --demo-worker-fault value");
                }
            }
            let options = Phase3StartOptions {
                db_path: PathBuf::from(required(&flags, "db")?),
                run_id: required(&flags, "run-id")?.to_string(),
                child: ChildOptions {
                    python_exe: PathBuf::from(required(&flags, "python")?),
                    worker_script: PathBuf::from(required(&flags, "worker-script")?),
                    demo_fault,
                },
                idle_timeout_ms: parse_u64(&flags, "worker-idle-timeout-ms", Some(15_000))?,
                shutdown_grace_ms: parse_u64(&flags, "worker-shutdown-grace-ms", Some(2_000))?,
                stale_worker_ms: parse_u64(&flags, "stale-worker-ms", Some(15_000))? as i64,
                runtime_launch: None,
            };
            let (result, exit_code) = start_run(options)?;
            print_ok(&result)?;
            Ok(exit_code)
        }
        "status" => {
            let flags = parse_flags(rest, &["db", "run-id"], &[])?;
            let result = adapter_status(
                &PathBuf::from(required(&flags, "db")?),
                required(&flags, "run-id")?,
            )?;
            print_ok(&result)?;
            Ok(0)
        }
        "pause" => {
            let flags = parse_flags(rest, &["db", "run-id"], &[])?;
            let result = adapter_pause(
                &PathBuf::from(required(&flags, "db")?),
                required(&flags, "run-id")?,
            )?;
            print_ok(&result)?;
            Ok(0)
        }
        "resume" => {
            let flags = parse_flags(rest, &["db", "run-id"], &[])?;
            let result = adapter_resume(
                &PathBuf::from(required(&flags, "db")?),
                required(&flags, "run-id")?,
            )?;
            print_ok(&result)?;
            Ok(0)
        }
        "stop" => {
            let flags = parse_flags(rest, &["db", "run-id"], &[])?;
            let result = adapter_stop(
                &PathBuf::from(required(&flags, "db")?),
                required(&flags, "run-id")?,
            )?;
            print_ok(&result)?;
            Ok(0)
        }
        "stop-acceleration" => {
            let flags = parse_flags(rest, &["db", "run-id"], &[])?;
            let result = adapter_stop_acceleration(
                &PathBuf::from(required(&flags, "db")?),
                required(&flags, "run-id")?,
            )?;
            print_ok(&result)?;
            Ok(0)
        }
        "output" => {
            let flags = parse_flags(rest, &["db", "run-id"], &[])?;
            let result = adapter_output(
                &PathBuf::from(required(&flags, "db")?),
                required(&flags, "run-id")?,
            )?;
            print_ok(&result)?;
            Ok(0)
        }
        "resolve-block" => {
            let flags = parse_flags(rest, &["db", "site-key", "note"], &[])?;
            let result = adapter_resolve_block(
                &PathBuf::from(required(&flags, "db")?),
                required(&flags, "site-key")?,
                flags.get("note").map(String::as_str).unwrap_or(""),
            )?;
            print_ok(&result)?;
            Ok(0)
        }
        other => err("invalid_arguments", format!("unknown command: {other}")),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match dispatch(&args) {
        Ok(code) => ExitCode::from(code.clamp(0, 255) as u8),
        Err(error) => {
            print_error(&error);
            ExitCode::from(1)
        }
    }
}