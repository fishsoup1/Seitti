//! A data-only export. Shares the normal desktop Save As dialog; no caller-supplied path.
use crate::{commands::Host, studio::choose_save};
use opensilk::Result;
#[cfg(test)] use serde_json::{Value, json};
use std::path::PathBuf;
use tauri::State;

#[path = "public_field_payload.rs"]
mod payload;
use payload::canonical;
#[path = "local_field_config_payload.rs"]
mod local_payload;
#[tauri::command]
pub async fn export_local_field_config(host: State<'_, Host>, content: String, confirmed: bool) -> Result<Option<PathBuf>> {
    if !confirmed { return Err("未确认本地配置文件。".into()); }
    let h=host.inner().clone();
    tokio::task::spawn_blocking(move || {
        let bytes=local_payload::canonical_local(&content)?;
        choose_save(&h,"本地字段配置.opensilk","json",&bytes)
    }).await.map_err(|e|e.to_string())?
}
#[tauri::command]
pub async fn export_public_fields(
    host: State<'_, Host>,
    content: String,
) -> Result<Option<PathBuf>> {
    let h = host.inner().clone();
    tokio::task::spawn_blocking(move || save_fields(&h, &content))
        .await
        .map_err(|e| e.to_string())?
}
fn save_fields(host: &Host, raw: &str) -> Result<Option<PathBuf>> {
    let bytes = canonical(raw)?;
    choose_save(host, "公开字段.opensilk", "json", &bytes)
}
#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Value {
        json!({"format":"opensilk.template.v1","exportedAt":"2026-12-21T11:22:33.000Z","template":{
        "id":"opensilk-public-fields-v1","name":"公开字段模板","category":"接口与结构化","tags":[],"desc":"","engineHint":"auto","uses":0,
        "favorite":false,"updatedAt":"","sampleUrl":"","paramHints":[{"key":"f1","label":"标题","placeholder":"ExtractText","defaultValue":"article > h2.title"}],
        "previewColumns":[],"previewRows":[],"usageSteps":[],"cautionNotes":[]}})
    }
    #[test]
    fn native_save_roundtrip_in_private_fixture() {
        use crate::commands::Session;
        use std::sync::{Arc, Mutex};
        let dir = tempfile::tempdir().unwrap();
        let session = Session::open(dir.path().to_owned(), 1).unwrap();
        let host: Host = Arc::new(Mutex::new(session));
        let p = fixture();
        let result = save_fields(&host, &p.to_string()).unwrap().unwrap();
        assert_eq!(
            result.file_name().unwrap().to_string_lossy(),
            "公开字段.opensilk.json"
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&std::fs::read(&result).unwrap()).unwrap(),
            p
        );
        let before = std::fs::read(&result).unwrap();
        assert!(save_fields(&host, "{}").is_err());
        assert_eq!(std::fs::read(&result).unwrap(), before);
    }
    #[test]
    fn serializes_only_declared_data() {
        let p = fixture();
        assert_eq!(
            serde_json::from_slice::<Value>(&canonical(&p.to_string()).unwrap()).unwrap(),
            p
        );
    }
    #[test]
    fn rejects_hidden_payloads_and_unsupported_fields() {
        let mut p = fixture();
        p["workflow"] = json!({});
        assert!(canonical(&p.to_string()).is_err());
        let mut p = fixture();
        p["template"]["previewRows"] = json!([{"sample":"a"}]);
        assert!(canonical(&p.to_string()).is_err());
        let mut p = fixture();
        p["template"]["paramHints"][0]["defaultValue"] = json!("a[href]");
        assert!(canonical(&p.to_string()).is_err());
        let mut p = fixture();
        p["template"]["paramHints"][0]["placeholder"] = json!("ExtractHtml");
        assert!(canonical(&p.to_string()).is_err());
    }
}
