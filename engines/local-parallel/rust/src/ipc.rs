use serde::Deserialize;
use serde_json::Value;

use crate::config::DemoConfig;
use crate::error::{err, PhaseResult};
use crate::service::{Phase4Service, PHASE4_IPC_COMMANDS};
use crate::spec::StartDemoRequest;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetConfigArgs {
    config: DemoConfig,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StartArgs {
    spec: StartDemoRequest,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResolveBlockArgs {
    note: String,
}

fn require_no_args(args: &Value) -> PhaseResult<()> {
    match args {
        Value::Null => Ok(()),
        Value::Object(map) if map.is_empty() => Ok(()),
        _ => err(
            "invalid_arguments",
            "this command does not accept any arguments",
        ),
    }
}

/// Plain IPC dispatcher shared by the Thin Tauri wrappers in the host app and
/// the standalone harness server. Both use the same command names and payloads.
pub fn dispatch_ipc(service: &Phase4Service, command: &str, args: Value) -> PhaseResult<Value> {
    if !PHASE4_IPC_COMMANDS.contains(&command) {
        return err("unknown_command", format!("unknown local demo command: {command}"));
    }
    match command {
        "local_parallel_demo_state" => {
            require_no_args(&args)?;
            service.state()
        }
        "local_parallel_demo_set_config" => {
            let parsed: SetConfigArgs = serde_json::from_value(args).map_err(|error| {
                crate::error::PhaseError::new(
                    "invalid_arguments",
                    format!("invalid set_config arguments: {error}"),
                )
            })?;
            service.set_config(parsed.config)
        }
        "local_parallel_demo_rollback_config" => {
            require_no_args(&args)?;
            service.rollback_config()
        }
        "local_parallel_demo_reset_config" => {
            require_no_args(&args)?;
            service.reset_config()
        }
        "local_parallel_demo_start" => {
            let parsed: StartArgs = serde_json::from_value(args).map_err(|error| {
                crate::error::PhaseError::new(
                    "invalid_arguments",
                    format!("invalid start arguments: {error}"),
                )
            })?;
            service.start(parsed.spec)
        }
        "local_parallel_demo_pause" => {
            require_no_args(&args)?;
            service.pause()
        }
        "local_parallel_demo_resume" => {
            require_no_args(&args)?;
            service.resume()
        }
        "local_parallel_demo_stop" => {
            require_no_args(&args)?;
            service.stop()
        }
        "local_parallel_demo_stop_acceleration" => {
            require_no_args(&args)?;
            service.stop_acceleration()
        }
        "local_parallel_demo_resolve_block" => {
            let parsed: ResolveBlockArgs = serde_json::from_value(args).map_err(|error| {
                crate::error::PhaseError::new(
                    "invalid_arguments",
                    format!("invalid resolve_block arguments: {error}"),
                )
            })?;
            service.resolve_block(&parsed.note)
        }
        "local_parallel_demo_output" => {
            require_no_args(&args)?;
            service.output()
        }
        _ => unreachable!("command membership checked above"),
    }
}