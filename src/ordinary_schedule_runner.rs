//! Dispatch only an already-claimed, locally reviewed scheduled slot.
//! No startup/IPC registration and no old scheduler. The caller owns the leader lease.
use std::{path::Path,sync::atomic::{AtomicBool,Ordering},thread,time::{Duration,Instant}};
use serde_json::{Value,json};
use crate::ordinary_task_bridge as host;
use super::ordinary_schedule_control as control;
use control::{Ticket,millis};
fn err(s:&str)->String{s.into()}
fn receipt(project:&Path,store:&Path,run:&str)->Result<Value,String>{host::call(project,store,"status",run,None,false)}
fn matching(db:&Path,t:&Ticket)->bool{
 let site=t.spec["siteId"].as_str().unwrap_or("");let engine=t.spec["engine"].as_str().unwrap_or("");
 control::review(db,&t.owner,site,engine).is_ok_and(|r|r.revision==t.revision&&r.spec==t.spec&&r.owner==t.owner)
}
pub(crate) fn settle(path:&Path,t:&Ticket,v:&Value)->Result<(),String>{
 let state=v["state"].as_str().unwrap_or("");let reason=v["reason"].as_str().unwrap_or("");
 match state {
 "completed" if t.spec.get("autoExport").is_some()=>{
  // Result completion and export completion are distinct; never re-run a slot on export failure.
  let receipt=&v["autoExport"];let policy=&t.spec["autoExport"];
  let same=receipt["format"]==policy["format"]&&receipt["rows"].as_u64().is_some()&&receipt["rows"]==v["rows"];
  let export_state=match (same,receipt["state"].as_str()){
   (true,Some("saved")) if receipt["path"].as_str().is_some_and(|p|!p.is_empty()) && receipt["bytes"].as_u64().is_some() && receipt["digest"].as_str().is_some_and(|d|d.len()==64&&d.bytes().all(|b|b.is_ascii_hexdigit()))=>"auto-export-saved",
   (true,Some("skipped")) if receipt["rows"]==0&&policy["empty"]==false=>"auto-export-skipped",
   (true,Some("failed"))=>"auto-export-failed",_=>"auto-export-unconfirmed"};
  control::finish(path,t,state,export_state,millis()?,matches!(export_state,"auto-export-failed"|"auto-export-unconfirmed"))
 }
 "completed"|"stopped"=>control::finish(path,t,state,reason,millis()?,false),
 "blocked"|"failed"=>control::finish(path,t,state,reason,millis()?,true),
 "draft"=>control::finish(path,t,"abandoned","restart-no-replay",millis()?,true),
 _=>control::finish(path,t,"needs-review","existing-run-needs-review",millis()?,true)
 }
}
pub(crate) fn dispatch(path:&Path,db:&Path,project:&Path,store:&Path,t:&Ticket,gate:Option<&AtomicBool>)->Result<(),String>{
 let open=||gate.is_none_or(|v|v.load(Ordering::Acquire));
 let action=||{
  if !open(){return control::finish(path,t,"cancelled","app-window-closed",millis()?,false)}
  if !control::check_claim(path,t,millis()?)?{return Ok(())}
  if !matching(db,t){return control::finish(path,t,"cancelled","saved-review-changed",millis()?,true)}
  // Creating a draft is local-only. Actual start revalidates publisher and robots
  // in the existing isolated ordinary native/Python entry before target access.
  let r=host::call(project,store,"create","",Some(t.spec.clone()),false)?;
  let run=r["id"].as_str().ok_or("scheduled-draft-unconfirmed")?;
  if r["state"]!="draft"||r["sourceTaskId"].as_str()!=Some(&t.owner){return Err(err("scheduled-draft-unconfirmed"))}
  if !control::prepare(path,t,run,millis()?)?{return Ok(())}
  if !open(){return control::finish(path,t,"cancelled","app-window-closed",millis()?,false)}
  if !matching(db,t){return control::finish(path,t,"cancelled","saved-review-changed",millis()?,true)}
  if !control::commit_launch(path,t,run,millis()?)?{return Ok(())}
  // Atomic dispatch is the linearization point. Disabling after this point
  // affects future slots; explicit Stop refers to this exact recorded run ID.
  if !open()||control::pending_stop(path,t)?{return control::finish(path,t,"cancelled","stopped-before-native-start",millis()?,false)}
  match host::call(project,store,"start",run,None,true){
   Ok(out)=>settle(path,t,&out),
   Err(_)=>match receipt(project,store,run){Ok(out)=>settle(path,t,&out),Err(_)=>control::finish(path,t,"failed","scheduled-worker-receipt-unavailable",millis()?,true)}
  }
 };
 // Exclusive owner guard is the same file used by manual saved-run starts.
 let outcome=host::lifecycle::while_scheduled_owner(db,store,&t.owner,action);
 if let Err(e)=outcome{
  let busy=e.contains("正在运行")||e=="scheduled-owner-busy";
  control::finish(path,t,if busy{"conflict"}else{"failed"},if busy{"owner-active-or-paused"}else{"scheduled-owner-or-worker-unavailable"},millis()?,!busy)?;
 }
 Ok(())
}
pub fn serve(path:&Path,db:&Path,project:&Path,store:&Path,duration_ms:u64)->Result<Value,String>{
 if !(50..=180000).contains(&duration_ms){return Err(err("schedule-service-duration-invalid"))}
 let _leader=control::service_lock(path)?;
 for (t,run) in control::recover(path,millis()?)?{
  match receipt(project,store,&run){Ok(v)=>settle(path,&t,&v)?,Err(_)=>control::finish(path,&t,"needs-review","existing-run-receipt-unavailable",millis()?,true)?}
 }
 let end=Instant::now()+Duration::from_millis(duration_ms);
 let mut workers=Vec::new();
 while Instant::now()<end{
  for t in control::due(path,millis()?,false)?{
   let (p,d,j,s)=(path.to_owned(),db.to_owned(),project.to_owned(),store.to_owned());
   workers.push(thread::spawn(move||dispatch(&p,&d,&j,&s,&t,None)));
  }
  // Reap every completion instead of growing the worker handle list.
  let mut i=0;while i<workers.len(){if workers[i].is_finished(){workers.swap_remove(i).join().map_err(|_|err("scheduled-thread-failed"))??;}else{i+=1}}
  thread::sleep(Duration::from_millis(100));
 }
 for w in workers {w.join().map_err(|_|err("scheduled-thread-failed"))??}
 control::status(path)
}
pub fn stop(path:&Path,project:&Path,store:&Path,owner:&str,run:&str,confirmed:bool)->Result<Value,String>{
 if !confirmed{return Err(err("scheduled-stop-confirmation-required"))}
 control::request_stop(path,owner,run,millis()?)?;
 let deadline=Instant::now()+Duration::from_secs(12);let mut asked=false;
 loop{
  let view=receipt(project,store,run)?;let state=view["state"].as_str().unwrap_or("");
  if matches!(state,"completed"|"failed"|"blocked"|"stopped"){control::finish_stop_receipt(path,owner,run,state,view["reason"].as_str().unwrap_or(""),millis()?)?;return Ok(json!({"run":view,"stopped":state=="stopped"}))}
  if matches!(state,"running"|"paused")&&!asked{
   if host::call(project,store,"stop",run,None,false).is_ok(){asked=true}
  }
  if state=="draft" {
   if control::status(path)?["events"].as_array().is_some_and(|a|a.iter().any(|e|e["owner"]==owner&&e["runId"]==run&&e["state"]=="cancelled")){return Ok(json!({"run":view,"stopped":false,"notLaunched":true}))}
  }
  if Instant::now()>=deadline{return Ok(json!({"run":view,"stopped":false,"stopPending":true}))}
  thread::sleep(Duration::from_millis(70));
 }
}
