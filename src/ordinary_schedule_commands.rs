//! Tauri command for the independent ordinary schedule control plane only.
use std::sync::{Arc,OnceLock};
use serde_json::Value;
use tauri::{AppHandle,Manager,WebviewWindow,State};
use crate::ordinary_schedule_runtime::ScheduleRuntime;
pub struct ScheduleHost(pub Arc<ScheduleRuntime>);
type OpenHook=fn(&AppHandle,bool);
type ShutdownHook=fn(&AppHandle);
static EXPORT_OPEN_HOOK:OnceLock<OpenHook>=OnceLock::new();
static EXPORT_SHUTDOWN_HOOK:OnceLock<ShutdownHook>=OnceLock::new();
pub fn register_export_hooks(open:OpenHook,shutdown:ShutdownHook){let _=EXPORT_OPEN_HOOK.set(open);let _=EXPORT_SHUTDOWN_HOOK.set(shutdown);}
pub fn set_open(app:&AppHandle,open:bool){if let Some(s)=app.try_state::<ScheduleHost>(){s.0.set_open(open)} if let Some(hook)=EXPORT_OPEN_HOOK.get(){hook(app,open);}}
pub fn shutdown(app:&AppHandle){if let Some(s)=app.try_state::<ScheduleHost>(){s.0.shutdown()} if let Some(hook)=EXPORT_SHUTDOWN_HOOK.get(){hook(app);}}
#[tauri::command]
pub async fn ordinary_schedule_action(window:WebviewWindow,service:State<'_,ScheduleHost>,op:String,payload:Value)->Result<Value,String>{
 let u=window.url().map_err(|_|"ordinary-schedule-window-unavailable")?;
 if !matches!(window.label(),"main"|"reopened")||!(matches!((u.scheme(),u.host_str()),("http"|"https",Some("tauri.localhost"))|("tauri",Some("localhost"))) && u.port().is_none()&&matches!(u.path(),"/"|"/index.html")) {return Err("ordinary-workbench-only".into())}
 let s=service.0.clone();
 if crate::flow_v2_commands::ordinary_workspace(&window)?!=s.db{return Err("ordinary-schedule-workspace-changed".into())}
 tauri::async_runtime::spawn_blocking(move||s.action(&op,&payload)).await.map_err(|_|"ordinary-schedule-service-unavailable".to_string())?
}
