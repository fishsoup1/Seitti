use std::collections::HashMap;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};

use opensilk_phase4::backend::Phase3Backend;
use opensilk_phase4::error::{err, PhaseError, PhaseResult};
use opensilk_phase4::ipc::dispatch_ipc;
use opensilk_phase4::memory::{MemorySampler, WindowsMemorySampler};
use opensilk_phase4::memory_policy::{MemorySample, PressurePolicy, PressureThresholds};
use opensilk_phase4::service::{Phase4Service, RuntimePaths, ServiceTuning};
use opensilk_phase4::spec::StartDemoRequest;

#[derive(Default)]
struct HarnessOptions {
    project_root: Option<PathBuf>,
    demo_root: Option<PathBuf>,
    runtime_root: Option<PathBuf>,
    idle_timeout_ms: Option<u64>,
    shutdown_grace_ms: Option<u64>,
    stale_worker_ms: Option<i64>,
    sample_interval_ms: Option<u64>,
    control_wait_ms: Option<u64>,
    downgrade_stable_ms: Option<u64>,
    recovery_stable_ms: Option<u64>,
    manual_memory: bool,
    enable_test_controls: bool,
}

const VALUE_FLAGS: &[&str] = &[
    "project-root",
    "demo-root",
    "runtime-root",
    "idle-timeout-ms",
    "shutdown-grace-ms",
    "stale-worker-ms",
    "sample-interval-ms",
    "control-wait-ms",
    "downgrade-stable-ms",
    "recovery-stable-ms",
];
const BOOL_FLAGS: &[&str] = &["manual-memory", "enable-test-controls"];

fn parse_u64(flags: &HashMap<String, String>, name: &str) -> PhaseResult<Option<u64>> {
    match flags.get(name) {
        Some(text) => text
            .parse::<u64>()
            .map(Some)
            .map_err(|_| PhaseError::new("invalid_arguments", format!("--{name} must be an integer"))),
        None => Ok(None),
    }
}

fn parse_options(args: &[String]) -> PhaseResult<HarnessOptions> {
    let mut values: HashMap<String, String> = HashMap::new();
    let mut bools: HashMap<String, bool> = HashMap::new();
    let mut index = 0;
    while index < args.len() {
        let token = &args[index];
        let Some(name) = token.strip_prefix("--") else {
            return err("invalid_arguments", format!("unexpected argument: {token}"));
        };
        if BOOL_FLAGS.contains(&name) {
            if bools.insert(name.to_string(), true).is_some() {
                return err("invalid_arguments", format!("duplicate flag: --{name}"));
            }
            index += 1;
            continue;
        }
        if !VALUE_FLAGS.contains(&name) {
            return err("invalid_arguments", format!("unknown flag: --{name}"));
        }
        let Some(value) = args.get(index + 1) else {
            return err("invalid_arguments", format!("missing value for --{name}"));
        };
        if values.insert(name.to_string(), value.clone()).is_some() {
            return err("invalid_arguments", format!("duplicate flag: --{name}"));
        }
        index += 2;
    }
    Ok(HarnessOptions {
        project_root: values.get("project-root").map(PathBuf::from),
        demo_root: values.get("demo-root").map(PathBuf::from),
        runtime_root: values.get("runtime-root").map(PathBuf::from),
        idle_timeout_ms: parse_u64(&values, "idle-timeout-ms")?,
        shutdown_grace_ms: parse_u64(&values, "shutdown-grace-ms")?,
        stale_worker_ms: match parse_u64(&values, "stale-worker-ms")? {
            Some(value) if value <= i64::MAX as u64 => Some(value as i64),
            Some(_) => return err("invalid_arguments", "--stale-worker-ms is out of range"),
            None => None,
        },
        sample_interval_ms: parse_u64(&values, "sample-interval-ms")?,
        control_wait_ms: parse_u64(&values, "control-wait-ms")?,
        downgrade_stable_ms: parse_u64(&values, "downgrade-stable-ms")?,
        recovery_stable_ms: parse_u64(&values, "recovery-stable-ms")?,
        manual_memory: bools.get("manual-memory").copied().unwrap_or(false),
        enable_test_controls: bools
            .get("enable-test-controls")
            .copied()
            .unwrap_or(false),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RequestLine {
    #[serde(default, rename = "id")]
    _id: Value,
    command: String,
    #[serde(default)]
    args: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FaultStartArgs {
    spec: StartDemoRequest,
    fault: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InjectMemoryArgs {
    sample: MemorySample,
}

fn default_project_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("..").join("..")
}

fn resolve_root(path: Option<PathBuf>, fallback: PathBuf) -> PhaseResult<PathBuf> {
    let candidate = path.unwrap_or(fallback);
    fs::canonicalize(&candidate).map_err(|error| {
        PhaseError::new(
            "invalid_arguments",
            format!("cannot resolve path {}: {error}", candidate.display()),
        )
    })
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let options = match parse_options(&args) {
        Ok(options) => options,
        Err(error) => {
            eprintln!("harness arguments error: {error}");
            std::process::exit(2);
        }
    };
    let project_root = match resolve_root(options.project_root, default_project_root()) {
        Ok(root) => root,
        Err(error) => {
            eprintln!("harness project root error: {error}");
            std::process::exit(2);
        }
    };
    let default_demo_root = std::env::temp_dir().join("opensilk-phase4-harness-demo");
    let demo_root = match options.demo_root {
        Some(root) => root,
        None => default_demo_root,
    };
    let demo_root = if demo_root.is_absolute() {
        demo_root
    } else {
        match std::env::current_dir() {
            Ok(cwd) => cwd.join(demo_root),
            Err(error) => {
                eprintln!("harness current dir error: {error}");
                std::process::exit(2);
            }
        }
    };
    let mut tuning = ServiceTuning::default();
    if let Some(value) = options.idle_timeout_ms {
        tuning.idle_timeout_ms = value;
    }
    if let Some(value) = options.shutdown_grace_ms {
        tuning.shutdown_grace_ms = value;
    }
    if let Some(value) = options.stale_worker_ms {
        tuning.stale_worker_ms = value;
    }
    if let Some(value) = options.sample_interval_ms {
        tuning.sample_interval_ms = value;
    }
    if let Some(value) = options.control_wait_ms {
        tuning.control_wait_ms = value;
    }
    if options.downgrade_stable_ms.is_some() || options.recovery_stable_ms.is_some() {
        let defaults = PressurePolicy::default();
        tuning.pressure_policy = PressurePolicy {
            downgrade_stable_ms: options.downgrade_stable_ms.unwrap_or(defaults.downgrade_stable_ms),
            recovery_stable_ms: options.recovery_stable_ms.unwrap_or(defaults.recovery_stable_ms),
            load_hysteresis: defaults.load_hysteresis,
            avail_hysteresis_mb: defaults.avail_hysteresis_mb,
            thresholds: PressureThresholds::default(),
        };
    }
    tuning.manual_memory = options.manual_memory;

    let paths = RuntimePaths::from_project_root(&project_root);
    let sampler: Arc<dyn MemorySampler> = Arc::new(WindowsMemorySampler);
    let service = match Phase4Service::new(
        demo_root.clone(),
        paths,
        Arc::new(Phase3Backend),
        sampler,
        tuning,
    ) {
        Ok(service) => {
            if let Some(runtime_root) = options.runtime_root {
                service.with_runtime_data_root(runtime_root)
            } else {
                service
            }
        }
        Err(error) => {
            eprintln!("harness service init error: {error}");
            std::process::exit(2);
        }
    };
    let ready = json!({
        "ready": true,
        "pid": std::process::id(),
        "protocol": opensilk_phase4::HARNESS_IPC_PROTOCOL,
        "commands": opensilk_phase4::PHASE4_IPC_COMMANDS,
        "test_controls": options.enable_test_controls,
    });
    println!("{ready}");
    let _ = io::stdout().flush();

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                eprintln!("harness stdin error: {error}");
                break;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        let id = serde_json::from_str::<Value>(&line)
            .ok()
            .and_then(|value| value.get("id").cloned())
            .unwrap_or(Value::Null);
        let response = handle_line(&service, &line, options.enable_test_controls);
        let payload = match response {
            Ok(data) => json!({"id": id, "ok": true, "data": data}),
            Err(error) => json!({
                "id": id,
                "ok": false,
                "error": {"code": error.code, "message": error.message}
            }),
        };
        let mut stdout = io::stdout().lock();
        if writeln!(stdout, "{payload}").is_err() {
            break;
        }
        if stdout.flush().is_err() {
            break;
        }
    }
}

fn handle_line(service: &Phase4Service, line: &str, test_controls: bool) -> PhaseResult<Value> {
    let parsed: RequestLine = serde_json::from_str(line).map_err(|error| {
        PhaseError::new("invalid_request", format!("invalid JSON line request: {error}"))
    })?;
    if parsed.command.starts_with("_test_") {
        if !test_controls {
            return err(
                "test_controls_disabled",
                "harness test controls require --enable-test-controls",
            );
        }
        return match parsed.command.as_str() {
            "_test_start_with_fault" => {
                let args: FaultStartArgs = serde_json::from_value(parsed.args).map_err(|error| {
                    PhaseError::new(
                        "invalid_arguments",
                        format!("invalid fault start args: {error}"),
                    )
                })?;
                service.start_with_demo_fault(args.spec, &args.fault)
            }
            "_test_apply_memory_sample" => {
                let args: InjectMemoryArgs = serde_json::from_value(parsed.args).map_err(|error| {
                    PhaseError::new(
                        "invalid_arguments",
                        format!("invalid memory sample args: {error}"),
                    )
                })?;
                service.test_apply_memory_sample(args.sample)
            }
            "_test_memory_view" => Ok(service.test_memory_view()),
            other => err("unknown_command", format!("unknown test command: {other}")),
        };
    }
    dispatch_ipc(service, &parsed.command, parsed.args)
}