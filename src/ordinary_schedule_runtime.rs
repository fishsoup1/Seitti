//! Ordinary scheduler service follows the application's visible workbench lifecycle.
//! No system service, tray daemon, unattended OS startup or legacy scheduler calls.
use std::{path::PathBuf,sync::{Arc,Mutex,atomic::{AtomicBool,Ordering}},thread,time::{Duration,Instant}};
use serde_json::{Value,json};
use super::{ordinary_schedule_control as c,ordinary_schedule_runner as runner};
use crate::ordinary_task_bridge as host;
type R<T>=Result<T,String>;
pub struct ScheduleRuntime{
 pub db:PathBuf,
 path:PathBuf,project:PathBuf,store:PathBuf,
 current:Mutex<Option<Arc<AtomicBool>>>,shutdown:AtomicBool,ready:AtomicBool,
 problem:Mutex<String>,started:AtomicBool,
}
impl ScheduleRuntime{
 pub fn new(db:PathBuf,path:PathBuf,project:PathBuf,store:PathBuf)->Arc<Self>{
  Arc::new(Self{db,path,project,store,current:Mutex::new(None),shutdown:AtomicBool::new(false),ready:AtomicBool::new(false),problem:Mutex::new(String::new()),started:AtomicBool::new(false)})
 }
 fn gate(&self)->Option<Arc<AtomicBool>>{self.current.lock().ok().and_then(|g|g.clone())}
 pub fn is_open(&self)->bool{self.gate().is_some()&&!self.shutdown.load(Ordering::Acquire)}
 pub fn set_open(&self,on:bool){
  if let Ok(mut g)=self.current.lock(){
   if on&&!self.shutdown.load(Ordering::Acquire){if g.is_none(){*g=Some(Arc::new(AtomicBool::new(true)));}}
   else{if let Some(v)=g.take(){v.store(false,Ordering::Release);}self.ready.store(false,Ordering::Release);}
  }
 }
 pub fn shutdown(&self){self.shutdown.store(true,Ordering::Release);self.set_open(false)}
 pub fn launch(self:&Arc<Self>)->Option<thread::JoinHandle<()>>{
  if self.started.swap(true,Ordering::AcqRel){return None}let service=self.clone();
  Some(thread::spawn(move||{if let Err(e)=service.run(){service.ready.store(false,Ordering::Release);if let Ok(mut p)=service.problem.lock(){*p=e;}}}))
 }
 fn run(&self)->R<()>{
  let mut leader=None;
  let mut last:Option<Arc<AtomicBool>>=None;
  let mut workers:Vec<thread::JoinHandle<R<()>>>=Vec::new();
  let mut stoppers:Vec<thread::JoinHandle<()>>=Vec::new();
  let mut refresh=Instant::now();
  loop{
   let current=self.gate();
   // A hidden or exited window invalidates that particular activation epoch.
   // A later show gets a different atomic gate, so an older claim cannot start.
   let changed=match (&last,&current){(Some(a),Some(b))=>!Arc::ptr_eq(a,b),(None,None)=>false,_=>true};
   if changed&&last.is_some() {
    self.ready.store(false,Ordering::Release);
    if self.path.is_file(){
     if let Ok(v)=c::status(&self.path){
      for e in v["events"].as_array().into_iter().flatten(){
       if !matches!(e["state"].as_str(),Some("dispatched"|"stop-requested")){continue}
       let (Some(owner),Some(run))=(e["owner"].as_str(),e["runId"].as_str())else{continue};
       let (owner,run)=(owner.to_owned(),run.to_owned());let(p,j,s)=(self.path.clone(),self.project.clone(),self.store.clone());
       stoppers.push(thread::spawn(move||{let _=runner::stop(&p,&j,&s,&owner,&run,true);}));
      }
     }
    }
    last=None;
   }
   let mut i=0;while i<workers.len(){if workers[i].is_finished(){workers.swap_remove(i).join().map_err(|_|"scheduled-worker-lost".to_string())??;}else{i+=1}}
   let mut i=0;while i<stoppers.len(){if stoppers[i].is_finished(){let _=stoppers.swap_remove(i).join();}else{i+=1}}
   if self.shutdown.load(Ordering::Acquire)&&workers.is_empty()&&stoppers.is_empty(){return Ok(())}
   if let Some(gate)=current {
    if !self.path.is_file(){self.ready.store(true,Ordering::Release);}
    else if workers.is_empty()&&stoppers.is_empty()&&(last.is_none()||leader.is_none()){
     if leader.is_none(){leader=Some(c::service_lock(&self.path)?)}
     for(t,run)in c::recover(&self.path,c::millis()?)?{
      match host::call(&self.project,&self.store,"status",&run,None,false){Ok(v)=>runner::settle(&self.path,&t,&v)?,Err(_)=>c::finish(&self.path,&t,"needs-review","existing-run-receipt-unavailable",c::millis()?,true)?}
     }
     last=Some(gate.clone());self.ready.store(true,Ordering::Release);
     refresh=Instant::now()-Duration::from_secs(2);
    }
    if leader.is_some()&&last.as_ref().is_some_and(|a|Arc::ptr_eq(a,&gate))&&gate.load(Ordering::Acquire){
     if refresh.elapsed()>=Duration::from_secs(1){c::revalidate_enabled(&self.path,&self.db,c::millis()?)?;refresh=Instant::now()}
     for t in c::due(&self.path,c::millis()?,false)?{
      let(p,d,j,s,g)=(self.path.clone(),self.db.clone(),self.project.clone(),self.store.clone(),gate.clone());
      workers.push(thread::spawn(move||runner::dispatch(&p,&d,&j,&s,&t,Some(&g))));
     }
    }
   }
   thread::sleep(Duration::from_millis(100));
  }
 }
 pub fn action(&self,op:&str,v:&Value)->R<Value>{
  let fields=match op{"status"=>&["owner"][..],"review"=>&["owner","siteId","engine"][..],"arm"=>&["owner","siteId","engine","revision","expires","confirmed"][..],"disable"=>&["owner","confirmed"][..],"stop"=>&["owner","runId","confirmed"][..],_=>return Err("ordinary-schedule-operation-invalid".into())};
  if !v.as_object().is_some_and(|o|o.len()==fields.len()&&fields.iter().all(|k|o.contains_key(*k))){return Err("ordinary-schedule-payload-invalid".into())}
  let owner=v["owner"].as_str().filter(|s|!s.is_empty()&&s.len()<=96&&s.bytes().next().is_some_and(|x|x.is_ascii_alphanumeric())&&s.bytes().all(|x|x.is_ascii_alphanumeric()||matches!(x,b'_'|b'-'))).ok_or("scheduled-owner-invalid")?;
  if host::lifecycle::card(&self.db,owner)?.is_none(){return Err("scheduled-owner-unavailable".into())}
  let problem=self.problem.lock().map_err(|_|"schedule-service-unavailable")?.clone();
  let strval=|k:&str|v[k].as_str().ok_or("ordinary-schedule-payload-invalid");
  match op{
   "status"=>{
    let full=if self.path.is_file(){c::status(&self.path)?}else{json!({"plans":[],"events":[]})};
    let plan=full["plans"].as_array().and_then(|a|a.iter().find(|p|p["owner"]==owner)).cloned();
    let events=full["events"].as_array().into_iter().flatten().filter(|e|e["owner"]==owner).take(12).cloned().collect::<Vec<_>>();
    Ok(json!({"owner":owner,"open":self.is_open(),"ready":self.ready.load(Ordering::Acquire),"problem":problem,"plan":plan,"events":events}))
   },
   "review"|"arm"=>{
    if !self.is_open()||!problem.is_empty(){return Err("schedule-service-not-active".into())}
    let review=c::review(&self.db,owner,strval("siteId")?,strval("engine")?)?;
    if review.minutes>=1440{return Err("scheduled-interval-exceeds-approval-window".into())}
    if op=="review"{return Ok(json!({"owner":review.owner,"revision":review.revision,"minutes":review.minutes,"spec":review.spec}))}
    c::arm(&self.path,&self.db,owner,strval("siteId")?,strval("engine")?,strval("revision")?,v["expires"].as_i64().ok_or("scheduled-expiry-invalid")?,v["confirmed"]==true,c::millis()?)
   },
   "disable"=>{if v["confirmed"]!=true{return Err("scheduled-explicit-approval-required".into())}c::disable(&self.path,owner,c::millis()?)},
   "stop"=>runner::stop(&self.path,&self.project,&self.store,owner,strval("runId")?,v["confirmed"]==true),
   _=>Err("ordinary-schedule-operation-invalid".into())
  }
 }
}
