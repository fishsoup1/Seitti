use crate::backend::{RuntimeBackend, DEFAULT_PROBE_TIMEOUT_MS};
use crate::error::AppError;
use crate::model::{
    BrowserKind, CreateEnvironmentInput, EnvironmentMode, UpdateEnvironmentInput, WindowMode,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IpcResponse {
    pub id: Option<String>,
    pub ok: bool,
    pub data: Value,
    pub error: Option<AppError>,
}

impl IpcResponse {
    fn success(id: Option<String>, data: Value) -> Self {
        Self {
            id,
            ok: true,
            data,
            error: None,
        }
    }

    fn failure(id: Option<String>, error: AppError) -> Self {
        Self {
            id,
            ok: false,
            data: Value::Null,
            error: Some(error),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct IpcRequest {
    #[serde(default)]
    id: Option<String>,
    command: String,
    #[serde(default)]
    payload: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyPayload {}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct IdPayload {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RevisionPayload {
    id: String,
    expected_revision: u64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdatePayload {
    id: String,
    name: String,
    #[serde(default)]
    mode: EnvironmentMode,
    browser_kind: BrowserKind,
    #[serde(default)]
    browser_path: Option<String>,
    #[serde(default)]
    cdp_endpoint: Option<String>,
    window_mode: WindowMode,
    enabled: bool,
    expected_revision: u64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PrepareRunPayload {
    #[serde(default)]
    environment_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SnapshotPayload {
    snapshot_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProbePayload {
    id: String,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct EngineInstallPayload {
    engine: String,
}

/// JSON IPC 入口：所有请求/响应均为 UTF-8 JSON 文本，未知字段一律拒绝。
pub fn handle_request(backend: &RuntimeBackend, raw_request: &str) -> IpcResponse {
    let request: IpcRequest = match serde_json::from_str(raw_request) {
        Ok(request) => request,
        Err(err) => {
            // 请求解析失败（如顶层含未知字段）时，若存在合法 id 仍回显，便于调用方对应请求。
            let salvaged_id = serde_json::from_str::<Value>(raw_request)
                .ok()
                .and_then(|value| value.get("id").and_then(Value::as_str).map(str::to_string))
                .filter(|id| validate_identifier(id, "id").is_ok());
            return IpcResponse::failure(
                salvaged_id,
                AppError::invalid_request(format!("请求不是合法的 IPC JSON 对象: {err}")),
            );
        }
    };
    let request_id = request.id;
    if let Some(id) = &request_id {
        if let Err(err) = validate_identifier(id, "id") {
            return IpcResponse::failure(request_id, err);
        }
    }
    let payload = match request.payload {
        None | Some(Value::Null) => json!({}),
        Some(value) => value,
    };
    match dispatch(backend, &request.command, payload) {
        Ok(data) => IpcResponse::success(request_id, data),
        Err(err) => IpcResponse::failure(request_id, err),
    }
}

/// 便捷包装：直接返回序列化后的响应 JSON 字符串。
pub fn handle_request_json(backend: &RuntimeBackend, raw_request: &str) -> String {
    let response = handle_request(backend, raw_request);
    serde_json::to_string(&response).unwrap_or_else(|err| {
        format!(
            r#"{{"id":null,"ok":false,"data":null,"error":{{"code":"internal","message":"响应序列化失败: {err}","details":null}}}}"#
        )
    })
}

fn dispatch(backend: &RuntimeBackend, command: &str, payload: Value) -> Result<Value, AppError> {
    match command {
        "system.info" => {
            let _: EmptyPayload = parse_payload(&payload)?;
            to_json(backend.system_info()?)
        }
        "environment.list" => {
            let _: EmptyPayload = parse_payload(&payload)?;
            to_json(backend.list_environments()?)
        }
        "environment.get" => {
            let p: IdPayload = parse_payload(&payload)?;
            validate_identifier(&p.id, "id")?;
            to_json(backend.get_environment(&p.id)?)
        }
        "environment.create" => {
            let input: CreateEnvironmentInput = parse_payload(&payload)?;
            to_json(backend.create_environment(input)?)
        }
        "environment.update" => {
            let p: UpdatePayload = parse_payload(&payload)?;
            validate_identifier(&p.id, "id")?;
            let input = UpdateEnvironmentInput {
                name: p.name,
                mode: p.mode,
                browser_kind: p.browser_kind,
                browser_path: p.browser_path,
                cdp_endpoint: p.cdp_endpoint,
                window_mode: p.window_mode,
                enabled: p.enabled,
                expected_revision: p.expected_revision,
            };
            to_json(backend.update_environment(&p.id, input)?)
        }
        "environment.set_default" => {
            let p: RevisionPayload = parse_payload(&payload)?;
            validate_identifier(&p.id, "id")?;
            to_json(backend.set_default_environment(&p.id, p.expected_revision)?)
        }
        "environment.delete" => {
            let p: RevisionPayload = parse_payload(&payload)?;
            validate_identifier(&p.id, "id")?;
            backend.delete_environment(&p.id, p.expected_revision)?;
            Ok(json!({ "deleted": true, "id": p.id }))
        }
        "browser.detect" => {
            let _: EmptyPayload = parse_payload(&payload)?;
            to_json(backend.detect_browsers())
        }
        "run.prepare" => {
            let p: PrepareRunPayload = parse_payload(&payload)?;
            if let Some(id) = &p.environment_id {
                validate_identifier(id, "environment_id")?;
            }
            to_json(backend.prepare_run(p.environment_id.as_deref())?)
        }
        "run.get_snapshot" => {
            let p: SnapshotPayload = parse_payload(&payload)?;
            validate_identifier(&p.snapshot_id, "snapshot_id")?;
            to_json(backend.get_snapshot(&p.snapshot_id)?)
        }
        "run.list_snapshots" => {
            let _: EmptyPayload = parse_payload(&payload)?;
            to_json(backend.list_snapshots()?)
        }
        "run.launch_plan" => {
            let p: SnapshotPayload = parse_payload(&payload)?;
            validate_identifier(&p.snapshot_id, "snapshot_id")?;
            to_json(backend.launch_plan_from_snapshot(&p.snapshot_id)?)
        }
        "run.cleanup_profile" => {
            let p: SnapshotPayload = parse_payload(&payload)?;
            validate_identifier(&p.snapshot_id, "snapshot_id")?;
            let removed = backend.cleanup_snapshot_profile(&p.snapshot_id)?;
            Ok(json!({ "snapshot_id": p.snapshot_id, "removed": removed }))
        }
        "environment.probe" => {
            let p: ProbePayload = parse_payload(&payload)?;
            validate_identifier(&p.id, "id")?;
            let timeout_ms = p.timeout_ms.unwrap_or(DEFAULT_PROBE_TIMEOUT_MS);
            to_json(backend.probe_environment_with_timeout(&p.id, timeout_ms)?)
        }
        "engine.status" => {
            let _: EmptyPayload = parse_payload(&payload)?;
            Ok(backend.engine_status())
        }
        "engine.install" => {
            let p: EngineInstallPayload = parse_payload(&payload)?;
            backend.install_engine(&p.engine)
        }
        other => Err(AppError::invalid_request(format!("未知 IPC 命令: {other}"))
            .with_details(json!({ "command": other }))),
    }
}

fn parse_payload<T: DeserializeOwned>(payload: &Value) -> Result<T, AppError> {
    serde_json::from_value(payload.clone()).map_err(|err| {
        AppError::invalid_request(format!("payload 不符合命令契约: {err}"))
    })
}

fn validate_identifier(value: &str, field: &str) -> Result<(), AppError> {
    let char_count = value.chars().count();
    if char_count == 0 || char_count > 128 || value.chars().any(|c| c.is_control()) {
        return Err(AppError::validation(format!(
            "{field} 必须是 1–128 个非控制字符"
        ))
        .with_details(json!({ "field": field })));
    }
    Ok(())
}

fn to_json<T: Serialize>(value: T) -> Result<Value, AppError> {
    serde_json::to_value(value).map_err(|err| AppError::internal(format!("响应序列化失败: {err}")))
}