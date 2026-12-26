//! Closed, project-owned operation interface. No caller-controlled executable, source path, database path, or shell command.
#[path="ordinary_alert_inbox.rs"] mod alerts;
#[path="ordinary_task_read.rs"] mod read_fast;
#[path="ordinary_task_lifecycle.rs"] pub mod lifecycle;
use serde_json::Value;
use std::{fs,io::Write,path::{Path,PathBuf},process::{Child,Command,Stdio}};
#[cfg(windows)] use std::os::windows::{io::AsRawHandle,process::CommandExt};

#[cfg(windows)]
struct ProcessScope(windows_sys::Win32::Foundation::HANDLE);
#[cfg(windows)]
impl ProcessScope {
 fn attach(c:&Child)->Result<Self,String>{
  use windows_sys::Win32::{Foundation::CloseHandle,System::JobObjects::*};
  unsafe {
   let handle=CreateJobObjectW(std::ptr::null(),std::ptr::null()); if handle.is_null(){return Err("ordinary-process-scope-unavailable".into())}
   let mut info:JOBOBJECT_EXTENDED_LIMIT_INFORMATION=std::mem::zeroed();info.BasicLimitInformation.LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
   if SetInformationJobObject(handle,JobObjectExtendedLimitInformation,(&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),std::mem::size_of_val(&info) as u32)==0 || AssignProcessToJobObject(handle,c.as_raw_handle())==0 {CloseHandle(handle);return Err("ordinary-process-scope-unavailable".into())}
   Ok(Self(handle))
  }
 }
}
#[cfg(windows)]
impl Drop for ProcessScope {fn drop(&mut self){unsafe{windows_sys::Win32::Foundation::CloseHandle(self.0);}}}

#[cfg(windows)]
fn stop_requested(p:&Path,id:&str)->bool{
 use std::os::windows::fs::MetadataExt;let expected=format!("OpenSilkStopV1:{id}");
 let Ok(info)=fs::symlink_metadata(p) else{return false};
 info.is_file() && info.file_attributes()&0x400==0 && info.len()==expected.len() as u64 && fs::read(p).is_ok_and(|v|v==expected.as_bytes())
}
pub fn is_owned_db_location(store:&Path)->bool {store.is_absolute() && store.file_name().and_then(|x|x.to_str())==Some("ordinary-tasks-v1")}
pub fn call(project:&Path,store:&Path,op:&str,id:&str,spec:Option<Value>,confirmed:bool)->Result<Value,String>{
 if !is_owned_db_location(store){return Err("invalid-ordinary-store".into())}
 if op=="monitor-summary"{if !id.is_empty()||spec.is_some()||confirmed{return Err("invalid-monitor-summary".into())}return read_fast::try_read(store,op,"",None)?.ok_or_else(||"monitor-summary-unavailable".into())}
 if op=="task-overview"{if !id.is_empty()||confirmed{return Err("invalid-owner-overview".into())}return read_fast::try_read(store,op,"",spec.as_ref())?.ok_or_else(||"owner-overview-unavailable".into())}
 if op=="checkpoint-evidence"{if confirmed{return Err("invalid-checkpoint-evidence".into())}return read_fast::try_read(store,op,id,spec.as_ref())?.ok_or_else(||"checkpoint-evidence-unavailable".into())}
 if matches!(op,"alert-list"|"alert-mark"){if !id.is_empty()||confirmed{return Err("invalid-alert-query".into())}return alerts::inbox(store,op,spec)}
 if !matches!(op,"frame-list"|"frame-preview"|"page-view"|"detail-preview"|"list"|"create"|"start"|"resume"|"pause"|"stop"|"status"|"sample"|"page"|"retry-export"|"task-history"|"detail-replay-review"|"detail-replay-create"|"detail-recovery-review"|"detail-recovery-create"){return Err("unknown-ordinary-operation".into())}
 if !matches!(op,"frame-list"|"frame-preview"|"page-view"|"detail-preview"|"list"|"create"|"task-history") && !(id.len()==32 && id.bytes().all(|c|c.is_ascii_digit()||matches!(c,b'a'..=b'f'))){return Err("invalid-task-id".into())}
 let long=matches!(op,"start"|"resume"); if long && !confirmed {return Err("explicit-start-required".into())}
 let data=if matches!(op,"frame-list"|"frame-preview"){if !confirmed||!id.is_empty(){return Err("explicit-frame-confirmation-required".into())}let bytes=serde_json::to_vec(spec.as_ref().ok_or("invalid-frame-request")?).map_err(|_|"invalid-frame-request")?;if bytes.len()>2048{return Err("invalid-frame-request".into())}bytes}else if op=="page-view"{if !confirmed||!id.is_empty(){return Err("explicit-view-confirmation-required".into())}let bytes=serde_json::to_vec(spec.as_ref().ok_or("invalid-view-request")?).map_err(|_|"invalid-view-request")?;if bytes.len()>512{return Err("invalid-view-request".into())}bytes}else if op=="detail-preview"{if !confirmed||!id.is_empty(){return Err("explicit-detail-confirmation-required".into())}let bytes=serde_json::to_vec(spec.as_ref().ok_or("invalid-detail-sample")?).map_err(|_|"invalid-detail-sample")?;if bytes.len()>8192{return Err("invalid-detail-sample".into())}bytes}else if matches!(op,"detail-replay-review"|"detail-replay-create"){let make=op=="detail-replay-create";let a=spec.as_ref().and_then(Value::as_object).ok_or("detail-replay-not-available")?;if confirmed!=make||a.len()!=if make{2}else{1}{return Err("detail-replay-not-available".into())}let owner=a.get("owner").and_then(Value::as_str).filter(|v|!v.is_empty()&&v.len()<=96&&v.bytes().next().is_some_and(|b|b.is_ascii_alphanumeric())&&v.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-')).ok_or("detail-replay-not-available")?;let mut q=serde_json::json!({"owner":owner});if make{let rev=a.get("revision").and_then(Value::as_str).filter(|v|v.len()==64&&v.bytes().all(|b|b.is_ascii_digit()||matches!(b,b'a'..=b'f'))).ok_or("detail-replay-not-available")?;q["revision"]=serde_json::json!(rev);q["confirmed"]=serde_json::json!(true);}serde_json::to_vec(&q).map_err(|_|"detail-replay-not-available")?}else if matches!(op,"detail-recovery-review"|"detail-recovery-create"){let make=op=="detail-recovery-create";let a=spec.as_ref().and_then(Value::as_object).ok_or("detail-recovery-not-available")?;if confirmed!=make||a.len()!=if make{3}else{1}{return Err("detail-recovery-not-available".into())}let owner=a.get("owner").and_then(Value::as_str).filter(|v|!v.is_empty()&&v.len()<=96&&v.bytes().next().is_some_and(|b|b.is_ascii_alphanumeric())&&v.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-')).ok_or("detail-recovery-not-available")?;let mut q=serde_json::json!({"owner":owner});if make{let rev=a.get("revision").and_then(Value::as_str).filter(|v|v.len()==64&&v.bytes().all(|b|b.is_ascii_digit()||matches!(b,b'a'..=b'f'))).ok_or("detail-recovery-not-available")?;let raw=a.get("rowIndices").and_then(Value::as_array).filter(|v|(1..=8).contains(&v.len())).ok_or("detail-recovery-not-available")?;let mut prev:Option<u64>=None;let mut indices=Vec::with_capacity(raw.len());for v in raw{let n=v.as_u64().filter(|n|*n<=119&&prev.map_or(true,|p|*n>p)).ok_or("detail-recovery-not-available")?;prev=Some(n);indices.push(serde_json::json!(n));}q["revision"]=serde_json::json!(rev);q["rowIndices"]=serde_json::Value::Array(indices);q["confirmed"]=serde_json::json!(true);}serde_json::to_vec(&q).map_err(|_|"detail-recovery-not-available")?}else if op=="create"{let v=spec.as_ref().ok_or("missing-spec")?;if v["format"]=="declared-frame"&&(!confirmed||!id.is_empty()){return Err("explicit-frame-confirmation-required".into())}if v["format"]=="declared-detail"&&(!confirmed||!id.is_empty()){return Err("explicit-detail-confirmation-required".into())}let s=serde_json::to_vec(v).map_err(|_|"invalid-task")?;if s.is_empty()||s.len()>65536{return Err("spec-too-large".into())}s}else if op=="task-history"{let v=spec.as_ref().ok_or("invalid-task-history")?;let a=v.as_object().ok_or("invalid-task-history")?;if a.len()!=3 || !a.contains_key("before") || !a.contains_key("through") || !a.get("task").and_then(Value::as_str).is_some_and(|t|!t.is_empty() && t.len()<=96 && t.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-'))){return Err("invalid-task-history".into())}let data=serde_json::to_vec(v).map_err(|_|"invalid-task-history")?;if data.len()>512{return Err("invalid-task-history".into())}data}else if op=="page"{let v=spec.as_ref().ok_or("invalid-page-query")?;let a=v.as_object().ok_or("invalid-page-query")?;if a.len()!=3||!matches!(a.get("offset").and_then(Value::as_u64),Some(0..=7500))||!matches!(a.get("limit").and_then(Value::as_u64),Some(1..=250))||!a.get("through").is_some_and(|x|x.is_null()||matches!(x.as_u64(),Some(0..=7500))){return Err("invalid-page-query".into())}serde_json::to_vec(v).map_err(|_|"invalid-page-query")?}else{if spec.is_some(){return Err("unexpected-spec".into())}if long{b"CONFIRM".to_vec()}else{vec![]}};
 let venv=project.join(".venv");let py:PathBuf=if cfg!(windows){venv.join("Scripts/python.exe")}else{venv.join("bin/python")};
 if !project.is_absolute()||!venv.join("pyvenv.cfg").is_file()||!py.is_file(){return Err("ordinary-project-runtime-unavailable".into())}
 if let Some(res)=read_fast::try_read(store,op,id,spec.as_ref())?{return Ok(res)}
 if !matches!(op,"frame-list"|"frame-preview"|"page-view"|"detail-preview"){fs::create_dir_all(store).map_err(|_|"ordinary-private-store-unavailable")?;}
 let tmp=tempfile::Builder::new().prefix("opensilk-ordinary-worker-").tempdir().map_err(|_|"ordinary-worker-unavailable")?;
 for (n,body) in [("ordinary_element_facts.py",include_bytes!("ordinary_element_facts.py").as_slice()),("ordinary_append_task.py",include_bytes!("ordinary_append_task.py").as_slice()),("ordinary_publisher_retry.py",include_bytes!("ordinary_publisher_retry.py").as_slice()),("ordinary_page_pager.py",include_bytes!("ordinary_page_pager.py").as_slice()),("ordinary_pager_chain.py",include_bytes!("ordinary_pager_chain.py").as_slice()),("ordinary_page_view.py",include_bytes!("ordinary_page_view.py").as_slice()),("ordinary_frame_view.py",include_bytes!("ordinary_frame_view.py").as_slice()),("ordinary_frame_job.py",include_bytes!("ordinary_frame_job.py").as_slice()),("ordinary_frame_job_shape.py",include_bytes!("ordinary_frame_job_module/ordinary_frame_job_shape.py").as_slice()),("ordinary_link_values.py",include_bytes!("ordinary_link_values_module/ordinary_link_values.py").as_slice()),("ordinary_meta_fields.py",include_bytes!("ordinary_meta_fields_module/ordinary_meta_fields.py").as_slice()),("ordinary_frame_declaration.py",include_bytes!("ordinary_frame_declaration_module/ordinary_frame_declaration.py").as_slice()),("ordinary_detail_preview.py",include_bytes!("ordinary_detail_preview.py").as_slice()),("ordinary_detail_declaration.py",include_bytes!("ordinary_detail_declaration.py").as_slice()),("ordinary_detail_job.py",include_bytes!("ordinary_detail_job.py").as_slice()),("ordinary_detail_job_shape.py",include_bytes!("ordinary_detail_job_shape.py").as_slice()),("ordinary_detail_replay.py",include_bytes!("ordinary_detail_replay_module/ordinary_detail_replay.py").as_slice()),("ordinary_detail_recovery.py",include_bytes!("ordinary_detail_recovery_module/ordinary_detail_recovery.py").as_slice()),("ordinary_local_export.py",include_bytes!("ordinary_local_export.py").as_slice()),("ordinary_task_cli.py",include_bytes!("ordinary_task_cli.py").as_slice()),("ordinary_task_core.py",include_bytes!("ordinary_task_core.py").as_slice()),("ordinary_task_adapters.py",include_bytes!("ordinary_task_adapters.py").as_slice()),("ordinary_row_policy.py",include_bytes!("ordinary_row_policy.py").as_slice()),("ordinary_public_json.py",include_bytes!("ordinary_public_json.py").as_slice()),("ordinary_viewport.py",include_bytes!("ordinary_viewport.py").as_slice()),("ordinary_value_cleaners.py",include_bytes!("ordinary_value_cleaners.py").as_slice())]{fs::write(tmp.path().join(n),body).map_err(|_|"ordinary-worker-unavailable")?}
 let mut cmd=Command::new(py);cmd.current_dir(tmp.path()).arg("-I").arg("-B").arg(tmp.path().join("ordinary_task_cli.py")).arg("--db").arg(store.join("local.sqlite")).arg(op).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
 match op{"frame-list"|"frame-preview"|"page-view"|"create"|"detail-preview"=>{cmd.arg("--spec-stdin");},"list"=>{},"task-history"=>{cmd.arg("--query-stdin");},"page"|"detail-replay-review"|"detail-replay-create"|"detail-recovery-review"|"detail-recovery-create"=>{cmd.arg(id).arg("--query-stdin");},_=>{cmd.arg(id);if long {cmd.arg("--confirm-stdin");}}}
 #[cfg(windows)] cmd.creation_flags(0x08000000).env("OPENSILK_ORDINARY_MANAGED_WINDOWS","1");
 // Keeping the bounded reply in our private worker tempdir avoids a pipe stall during stop polling.
 #[cfg(windows)] let response_file=if long{let p=tmp.path().join("reply.json");let f=fs::OpenOptions::new().write(true).create_new(true).open(&p).map_err(|_|"ordinary-worker-unavailable")?;cmd.stdout(Stdio::from(f));Some(p)}else{None};
 #[cfg(windows)] let previously_stopped=long && stop_requested(&store.join(format!(".stop-{id}.requested")),id);
 let mut child=cmd.spawn().map_err(|_|"ordinary-worker-launch-failed")?;
 // The task worker cannot proceed to a request or start Chromium before receiving CONFIRM on stdin.
 #[cfg(windows)] let _scope=match ProcessScope::attach(&child){Ok(g)=>g,Err(e)=>{drop(child.stdin.take());let _=child.kill();let _=child.wait();return Err(e)}};
 if let Some(mut input)=child.stdin.take(){if input.write_all(&data).is_err(){drop(input);let _=child.kill();let _=child.wait();return Err("ordinary-worker-input-closed".into())}}
 #[cfg(windows)] let output=if let Some(file)=response_file{
  use std::time::{Instant,Duration};let mut since:Option<Instant>=None;let signal=store.join(format!(".stop-{id}.requested"));
  let status=loop{
   if let Some(code)=child.try_wait().map_err(|_|"ordinary-worker-failed")?{break code}
   if !previously_stopped && stop_requested(&signal,id){
    let requested=since.get_or_insert_with(Instant::now);
    if requested.elapsed()>=Duration::from_millis(420){
     // Only this explicitly confirmed run and its descendants are in our private kill-on-close Job.
     // SQLite was asked to stop before the signal was created. Never relaunch collection.
     let killed=unsafe{windows_sys::Win32::System::JobObjects::TerminateJobObject(_scope.0,73)};
     if killed!=0{let _=child.wait();return call(project,store,"status",id,None,false)}
    }
   }else{since=None}
   std::thread::sleep(Duration::from_millis(55));
  };
  if fs::metadata(&file).map_err(|_|"ordinary-worker-invalid-response")?.len()>2*1024*1024{return Err("ordinary-worker-output-too-large".into())}
  std::process::Output{status,stdout:fs::read(&file).map_err(|_|"ordinary-worker-invalid-response")?,stderr:Vec::new()}
 }else{child.wait_with_output().map_err(|_|"ordinary-worker-failed")?};
 #[cfg(not(windows))] let output=child.wait_with_output().map_err(|_|"ordinary-worker-failed")?;
 if output.stdout.len()>2*1024*1024{return Err("ordinary-worker-output-too-large".into())}
 let v:Value=serde_json::from_slice(&output.stdout).map_err(|_|"ordinary-worker-invalid-response")?;
 if output.status.success()||(output.status.code()==Some(4)&&matches!(v.get("state").and_then(Value::as_str),Some("blocked"|"failed"))){Ok(v)}
 else{Err(v.get("error").and_then(Value::as_str).unwrap_or("ordinary-worker-failed").to_string())}
}
