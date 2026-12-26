//! Independent ordinary schedule control plane. Only reviewed fixed local text tasks.
//! No service registration or general scheduler integration. No network here.
use rusqlite::{Connection,OpenFlags,OptionalExtension,TransactionBehavior,params};
use serde_json::{Value,json};
use sha2::{Sha256,Digest};
use std::{fs,path::Path,time::{Duration,SystemTime,UNIX_EPOCH}};
#[path="ordinary_schedule_slots.rs"] mod slots;
#[path="local_field_literal.rs"] mod words;
#[path="ordinary_schedule_export.rs"] mod export;
#[path="ordinary_schedule_alerts.rs"] mod alerts;
#[path="ordinary_schedule_json.rs"] mod json_task;
#[path="ordinary_schedule_html_fields.rs"] mod html_fields;
#[path="ordinary_schedule_fixed_pager.rs"] mod fixed_pager;
type R<T>=Result<T,String>;
fn fail(s:&str)->String{s.into()}
fn ck(b:bool,s:&str)->R<()>{if b{Ok(())}else{Err(fail(s))}}
fn only(v:&Value,keys:&[&str])->bool{v.as_object().is_some_and(|o|o.keys().all(|k|keys.contains(&k.as_str())))}
fn id(s:&str)->bool{!s.is_empty()&&s.len()<=96&&s.bytes().next().is_some_and(|x|x.is_ascii_alphanumeric())&&s.bytes().all(|x|x.is_ascii_alphanumeric()||matches!(x,b'_'|b'-'))}
fn selector(s:&str,tags:&[&str])->bool{let Some((tag,c))=s.split_once('.')else{return false};tags.contains(&tag)&&!words::bad(s)&&!c.is_empty()&&c.len()<=33&&c.bytes().next().is_some_and(|b|b.is_ascii_alphabetic()||b==b'_')&&c.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-')}
fn local_url(s:&str)->Option<(&str,&str)>{
 let tail=s.strip_prefix("http://127.0.0.1:")?;
 let (port,path)=tail.split_once('/')?;
 let stem=path.strip_suffix(".html")?;
 if port.len()!=5||port.parse::<u16>().ok()?<49152||path.len()>159||stem.split('/').any(|v|v.is_empty()||!v.bytes().all(|x|x.is_ascii_alphanumeric()||matches!(x,b'_'|b'-'))){return None}
 let split="http://127.0.0.1:".len()+port.len();Some((&s[..split],&s[split..]))
}
#[derive(Debug,Clone)]
pub struct Review{pub owner:String,pub revision:String,pub minutes:u32,pub spec:Value}
pub fn review(db:&Path,owner:&str,site:&str,engine:&str)->R<Review>{
 ck(id(owner)&&site.len()>=3&&site.len()<=64&&site.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-')&&matches!(engine,"scrapy"|"playwright"),"scheduled-approval-invalid")?;
 let c=Connection::open_with_flags(db,OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|_|fail("scheduled-source-unavailable"))?;
 let q:Option<(String,String,String,String)>=c.query_row("SELECT name,urls_json,workflow_json,settings_json FROM tasks WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM task_recycle WHERE task_id=?1)",[owner],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional().map_err(|_|fail("scheduled-source-unavailable"))?;
 let (name,urls_raw,doc_raw,settings_raw)=q.ok_or("scheduled-owner-unavailable")?;
 ck(name.chars().count()<=80&&!name.trim().is_empty()&&!words::bad(&name)&&urls_raw.len()<=8192&&doc_raw.len()<=65536&&settings_raw.len()<=32768,"scheduled-source-unsupported")?;
 let parse=|s:&str|serde_json::from_str::<Value>(s).map_err(|_|fail("scheduled-source-unsupported"));
 let urls=parse(&urls_raw)?;let doc=parse(&doc_raw)?;let settings=parse(&settings_raw)?;
 ck(settings["scheduleEnabled"]==true,"scheduled-settings-not-supported")?;
 let auto_export=export::reviewed_auto_export(&settings)?;
 let local_alerts=alerts::reviewed_local_alerts(&settings)?;
 let minutes=settings["scheduleMinutes"].as_u64().filter(|n|(1..=10080).contains(n)).ok_or("scheduled-interval-invalid")? as u32;
 let mut spec=if doc["root"].get("jsonApi").is_some(){
  json_task::project_json(owner,&name,site,engine,&urls,&doc,words::local_name,words::bad)?
 }else{
 let us=urls.as_array().filter(|v|(1..=30).contains(&v.len())).ok_or("scheduled-source-unsupported")?;
 let first=us.first().and_then(Value::as_str).and_then(local_url).ok_or("scheduled-source-unsupported")?;
 let mut paths=Vec::new();for u in us{let (origin,path)=u.as_str().and_then(local_url).ok_or("scheduled-source-unsupported")?;ck(origin==first.0&&!paths.contains(&path),"scheduled-source-unsupported")?;paths.push(path)}
 let cfg=&doc["settings"];let r=&doc["root"];
 ck(only(&doc,&["version","name","enginePolicy","settings","root"])&&doc["version"]=="2.0"&&only(cfg,&["timeoutSec","disableImages","dedupFields"])&&cfg["dedupFields"].as_array().is_some_and(|a|a.is_empty()),"scheduled-workflow-not-supported")?;
 ck(only(r,&["id","name","type","url","children","timeoutSec","blockPopup","useLoopUrl","ordinaryWaitAfterSec","waitBeforeSec"])&&r["type"]=="navigate"&&r["url"]==us[0]&&r.get("useLoopUrl").is_none_or(|v|v==true||us.len()==1&&v==false),"scheduled-workflow-not-supported")?;
 // R121/R123: optional pre-navigation or post-parse waits are part of the saved rule (and revision).
 // Strict integer 1..=600 only: reject booleans, null, floats, strings, 0 and 601.
 let wait_before=match r.get("waitBeforeSec"){None=>None,Some(v)=>Some(v.as_u64().filter(|n|(1..=600).contains(n)).ok_or("scheduled-wait-before-navigation-invalid")? as u32)};
 let wait=match r.get("ordinaryWaitAfterSec"){None=>None,Some(v)=>Some(v.as_u64().filter(|n|(1..=600).contains(n)).ok_or("scheduled-wait-after-navigation-invalid")? as u32)};
 let any_wait=wait_before.is_some()||wait.is_some();
 let one=|v:&Value|v.as_array().is_some_and(|a|a.len()==1);
 ck(one(&r["children"]),"scheduled-workflow-not-supported")?;
 let first_node=&r["children"][0];let pager=fixed_pager::review_fixed_pager(first_node,&paths,words::bad)?;
 let (l,pg)=match pager{Some((l,p))=>(l,Some(p)),None=>(first_node,None)};let loc=&l["locator"];let list=loc["value"].as_str().unwrap_or("");
 ck(only(l,&["id","name","type","loopType","locator","maxIterations","children","dedupOnScroll"])&&l["type"]=="loop"&&l["loopType"]=="VariableItemList"&&l.get("dedupOnScroll").is_none_or(|v|v==false)&&one(&l["children"])&&only(loc,&["kind","value"])&&loc["kind"]=="css"&&selector(list,&["article","section","div","li","tr"]),"scheduled-list-not-supported")?;
 let x=&l["children"][0];ck(only(x,&["id","name","type","useLoopItem","fields","triggers"])&&x["type"]=="extract_data"&&x["useLoopItem"]==true&&x["triggers"].as_array().is_some_and(|a|a.is_empty()),"scheduled-workflow-not-supported")?;
 let fields=html_fields::review_html_fields(&x["fields"],list,words::local_name,words::bad,words::local_literal)?;
 // Wait mode only intersects the existing manual R115/R118 shape and scheduled text whitelist:
 // no link/meta/fixed/dynamic extract fields, and pagination remains the locked a.class pager above.
 if any_wait{ck(!fields.iter().any(|f|f.get("extract").is_some()),"scheduled-wait-not-supported")?;}
 if fields.iter().any(|f|f.get("extract").is_some()){ck(paths.len()==1&&pg.is_none()&&!words::bad(paths[0]),"scheduled-fields-not-supported")?;}
 if pg.is_some(){ck(fields.iter().all(|f|f.get("scope").is_none()),"scheduled-pager-not-supported")?;}
 let cap=l.get("maxIterations").map_or(Some(250),Value::as_u64).filter(|n|(1..=250).contains(n)).ok_or("scheduled-rows-invalid")?;
 let timeout=r.get("timeoutSec").unwrap_or(&cfg["timeoutSec"]).as_u64().filter(|n|(1..=120).contains(n)).ok_or("scheduled-timeout-invalid")?*1000;
 let mut result=json!({"name":name,"sourceTaskId":owner,"origin":first.0,"siteId":site,"paths":paths,"engine":engine,"list":list,"fields":fields,"timeoutMs":timeout,"maxRowsPerPage":cap,"authorized":true});if let Some(p)=pg{result["pagination"]=p;}if let Some(w)=wait_before{result["waitBeforeSec"]=json!(w);}if let Some(w)=wait{result["waitAfterSec"]=json!(w);}result
 };
 if let Some(v)=auto_export{spec["autoExport"]=v;}
 if let Some(v)=local_alerts{spec["alerts"]=v;}
 // Pin the exact saved rule and settings, not only the visible title or derived spec.
 let serialized=serde_json::to_vec(&json!([name,urls_raw,doc_raw,settings_raw,site,engine])).map_err(|_|fail("scheduled-source-unsupported"))?;
 let revision:String=Sha256::digest(serialized).iter().map(|b|format!("{b:02x}")).collect();Ok(Review{owner:owner.into(),revision,minutes,spec})
}
pub fn millis()->R<i64>{i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_|fail("schedule-clock-invalid"))?.as_millis()).map_err(|_|fail("schedule-clock-invalid"))}
const SCHEMA:&str=r#"
CREATE TABLE IF NOT EXISTS os_schedule_plan(owner TEXT PRIMARY KEY,generation INTEGER NOT NULL,enabled INTEGER NOT NULL,revision TEXT NOT NULL,spec TEXT NOT NULL,minutes INTEGER NOT NULL,next_due INTEGER NOT NULL,expires INTEGER NOT NULL,reason TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS os_schedule_event(owner TEXT NOT NULL,generation INTEGER NOT NULL,slot INTEGER NOT NULL,state TEXT NOT NULL,run_id TEXT NOT NULL DEFAULT '',reason TEXT NOT NULL DEFAULT '',updated INTEGER NOT NULL,PRIMARY KEY(owner,generation,slot));
"#;
fn clean(p:&Path,dir:bool)->R<()>{let m=fs::symlink_metadata(p).map_err(|_|fail("schedule-store-unavailable"))?;
 #[cfg(windows)] {use std::os::windows::fs::MetadataExt;ck(m.file_attributes()&0x400==0,"schedule-store-untrusted")?;}
 ck(!m.is_symlink()&&if dir{m.is_dir()}else{m.is_file()},"schedule-store-untrusted")}
pub fn open(path:&Path)->R<Connection>{
 let dir=path.parent().ok_or("schedule-store-untrusted")?;
 ck(path.is_absolute()&&path.file_name().and_then(|x|x.to_str())==Some("schedules.sqlite")&&dir.file_name().and_then(|x|x.to_str())==Some("ordinary-schedules-v1"),"schedule-store-untrusted")?;
 fs::create_dir_all(dir).map_err(|_|fail("schedule-store-unavailable"))?;clean(dir,true)?;
 if path.exists(){clean(path,false)?}
 let c=Connection::open(path).map_err(|_|fail("schedule-store-unavailable"))?;c.busy_timeout(Duration::from_secs(3)).map_err(|_|fail("schedule-store-unavailable"))?;
 let mut s=c.prepare("SELECT name FROM sqlite_master WHERE type='table'").map_err(|_|fail("schedule-store-unavailable"))?;let names=s.query_map([],|r|r.get::<_,String>(0)).map_err(|_|fail("schedule-store-unavailable"))?.collect::<Result<Vec<_>,_>>().map_err(|_|fail("schedule-store-unavailable"))?;drop(s);
 ck(names.iter().all(|s|matches!(s.as_str(),"os_schedule_plan"|"os_schedule_event")),"schedule-store-untrusted")?;
 c.execute_batch(SCHEMA).map_err(|_|fail("schedule-store-unavailable"))?;Ok(c)
}
#[derive(Debug,Clone)]
pub struct Ticket{pub owner:String,pub generation:i64,pub slot:i64,pub revision:String,pub spec:Value}
const GRACE:i64=3000;
const ACTIVE:&str="('claimed','prepared','dispatched','stop-requested','needs-review')";
fn err(_:rusqlite::Error)->String{fail("schedule-store-unavailable")}
pub fn arm(path:&Path,db:&Path,owner:&str,site:&str,engine:&str,expected:&str,expires:i64,confirmed:bool,now:i64)->R<Value>{
 ck(confirmed,"scheduled-explicit-approval-required")?;let v=review(db,owner,site,engine)?;ck(v.revision==expected,"scheduled-review-changed")?;
 let first=now.checked_add(i64::from(v.minutes)*60000).ok_or("schedule-clock-invalid")?;
 ck(now>0&&expires>first&&expires<=now.checked_add(86400000).ok_or("schedule-clock-invalid")?,"scheduled-expiry-invalid")?;
 let mut c=open(path)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
 let count:i64=tx.query_row(&format!("SELECT count(*) FROM os_schedule_event WHERE owner=?1 AND state IN {ACTIVE}"),[owner],|r|r.get(0)).map_err(err)?;ck(count==0,"scheduled-owner-busy")?;
 let total:i64=tx.query_row("SELECT count(*) FROM os_schedule_plan WHERE owner<>?1",[owner],|r|r.get(0)).map_err(err)?;ck(total<64,"scheduled-capacity")?;
 let generation:i64=tx.query_row("SELECT generation FROM os_schedule_plan WHERE owner=?1",[owner],|r|r.get::<_,i64>(0)).optional().map_err(err)?.unwrap_or(0).checked_add(1).ok_or("schedule-generation-invalid")?;
 tx.execute("INSERT INTO os_schedule_plan VALUES(?1,?2,1,?3,?4,?5,?6,?7,'') ON CONFLICT(owner) DO UPDATE SET generation=excluded.generation,enabled=1,revision=excluded.revision,spec=excluded.spec,minutes=excluded.minutes,next_due=excluded.next_due,expires=excluded.expires,reason=''",params![owner,generation,v.revision,v.spec.to_string(),v.minutes,first,expires]).map_err(err)?;tx.commit().map_err(err)?;
 Ok(json!({"owner":owner,"generation":generation,"nextDue":first,"expires":expires}))
}

fn insert_event(tx:&rusqlite::Transaction<'_>,owner:&str,g:i64,slot:i64,state:&str,reason:&str,now:i64)->R<usize>{
 tx.execute("INSERT OR IGNORE INTO os_schedule_event(owner,generation,slot,state,reason,updated) VALUES(?1,?2,?3,?4,?5,?6)",params![owner,g,slot,state,reason,now]).map_err(err)
}
pub fn due(path:&Path,now:i64,restarting:bool)->R<Vec<Ticket>>{
 ck(now>0,"schedule-clock-invalid")?;
 let mut c=open(path)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
 let records={let mut s=tx.prepare("SELECT owner,generation,revision,spec,minutes,next_due,expires FROM os_schedule_plan WHERE enabled=1 ORDER BY owner").map_err(err)?;
  let rows=s.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,u32>(4)?,r.get::<_,i64>(5)?,r.get::<_,i64>(6)?))).map_err(err)?;
  rows.collect::<Result<Vec<_>,_>>().map_err(err)?};
 let mut out=Vec::new();
 for (owner,generation,revision,raw,m,slot,expires) in records{
  if now>=expires{
   tx.execute("UPDATE os_schedule_plan SET enabled=0,reason='approval-expired' WHERE owner=?1 AND generation=?2",params![owner,generation]).map_err(err)?;
   if slot<=now{insert_event(&tx,&owner,generation,slot,"expired","approval-expired",now)?;}continue
  }
  let d=slots::decide(now,slot,m,GRACE,restarting).ok_or("schedule-clock-invalid")?;
  let next=match d{slots::Decision::Wait=>continue,slots::Decision::Missed{next}|slots::Decision::Due{next,..}=>next};
  tx.execute("UPDATE os_schedule_plan SET next_due=?1 WHERE owner=?2 AND generation=?3",params![next,owner,generation]).map_err(err)?;
  if matches!(d,slots::Decision::Missed{..}){insert_event(&tx,&owner,generation,slot,"missed",if restarting{"restart-no-catch-up"}else{"outside-due-window"},now)?;continue}
  let n:i64=tx.query_row(&format!("SELECT count(*) FROM os_schedule_event WHERE owner=?1 AND state IN {ACTIVE}"),[&owner],|r|r.get(0)).map_err(err)?;
  if n>0{insert_event(&tx,&owner,generation,slot,"conflict","previous-run-active",now)?;continue}
  let spec=serde_json::from_str(&raw).map_err(|_|fail("scheduled-spec-invalid"))?;
  if insert_event(&tx,&owner,generation,slot,"claimed","",now)?==1{out.push(Ticket{owner,generation,slot,revision,spec})}
 }
 tx.commit().map_err(err)?;Ok(out)
}
fn ticket_match(tx:&rusqlite::Transaction<'_>,t:&Ticket,now:i64,phase:&str)->R<bool>{
 if now<t.slot||now>t.slot.checked_add(15000).ok_or("schedule-clock-invalid")?{return Ok(false)}
 let n:i64=tx.query_row("SELECT count(*) FROM os_schedule_plan p JOIN os_schedule_event e ON e.owner=p.owner AND e.generation=p.generation WHERE p.owner=?1 AND p.generation=?2 AND e.slot=?3 AND e.state=?4 AND p.enabled=1 AND p.revision=?5 AND p.expires>?6",params![t.owner,t.generation,t.slot,phase,t.revision,now],|r|r.get(0)).map_err(err)?;
 Ok(n==1)
}
pub fn check_claim(path:&Path,t:&Ticket,now:i64)->R<bool>{
 let mut c=open(path)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
 let yes=ticket_match(&tx,t,now,"claimed")?;if !yes{tx.execute("UPDATE os_schedule_event SET state='cancelled',reason='approval-or-launch-window-ended',updated=?1 WHERE owner=?2 AND generation=?3 AND slot=?4 AND state='claimed'",params![now,t.owner,t.generation,t.slot]).map_err(err)?;}tx.commit().map_err(err)?;Ok(yes)
}
fn run_id(s:&str)->bool{s.len()==32&&s.bytes().all(|c|c.is_ascii_digit()||matches!(c,b'a'..=b'f'))}
pub fn prepare(path:&Path,t:&Ticket,run:&str,now:i64)->R<bool>{
 ck(run_id(run),"scheduled-run-invalid")?;let mut c=open(path)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
 let yes=ticket_match(&tx,t,now,"claimed")?;
 tx.execute("UPDATE os_schedule_event SET state=?1,run_id=?2,reason=?3,updated=?4 WHERE owner=?5 AND generation=?6 AND slot=?7 AND state='claimed'",params![if yes{"prepared"}else{"cancelled"},run,if yes{""}else{"approval-or-launch-window-ended"},now,t.owner,t.generation,t.slot]).map_err(err)?;
 tx.commit().map_err(err)?;Ok(yes)
}
pub fn commit_launch(path:&Path,t:&Ticket,run:&str,now:i64)->R<bool>{
 let mut c=open(path)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
 let yes=ticket_match(&tx,t,now,"prepared")?;
 let n=if yes{tx.execute("UPDATE os_schedule_event SET state='dispatched',updated=?1 WHERE owner=?2 AND generation=?3 AND slot=?4 AND state='prepared' AND run_id=?5",params![now,t.owner,t.generation,t.slot,run]).map_err(err)?}else{tx.execute("UPDATE os_schedule_event SET state='cancelled',reason='approval-or-launch-window-ended',updated=?1 WHERE owner=?2 AND generation=?3 AND slot=?4 AND state='prepared'",params![now,t.owner,t.generation,t.slot]).map_err(err)?;0};
 tx.commit().map_err(err)?;Ok(n==1)
}
pub fn finish(path:&Path,t:&Ticket,state:&str,reason:&str,now:i64,disable:bool)->R<()>{
 ck(matches!(state,"cancelled"|"conflict"|"blocked"|"failed"|"completed"|"stopped"|"needs-review"|"abandoned"),"schedule-state-invalid")?;
 let mut c=open(path)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
 tx.execute(&format!("UPDATE os_schedule_event SET state=?1,reason=?2,updated=?3 WHERE owner=?4 AND generation=?5 AND slot=?6 AND state IN {ACTIVE}"),params![state,reason,now,t.owner,t.generation,t.slot]).map_err(err)?;
 if disable{tx.execute("UPDATE os_schedule_plan SET enabled=0,reason=?1 WHERE owner=?2 AND generation=?3",params![reason,t.owner,t.generation]).map_err(err)?;}
 tx.commit().map_err(err)
}
/// Explicitly disable future slots. A slot already committed to dispatch remains its exact run.
pub fn disable(path:&Path,owner:&str,now:i64)->R<Value>{
 ck(id(owner),"scheduled-owner-invalid")?;let mut c=open(path)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
 let n=tx.execute("UPDATE os_schedule_plan SET enabled=0,reason='user-disabled' WHERE owner=?1",[owner]).map_err(err)?;ck(n==1,"scheduled-plan-unavailable")?;
 tx.execute("UPDATE os_schedule_event SET state='cancelled',reason='user-disabled',updated=?1 WHERE owner=?2 AND state IN ('claimed','prepared')",params![now,owner]).map_err(err)?;
 let active=tx.query_row("SELECT run_id FROM os_schedule_event WHERE owner=?1 AND state IN ('dispatched','stop-requested','needs-review') ORDER BY slot DESC LIMIT 1",[owner],|r|r.get::<_,String>(0)).optional().map_err(err)?;
 tx.commit().map_err(err)?;Ok(json!({"disabled":true,"activeRun":active}))
}
pub fn request_stop(path:&Path,owner:&str,run:&str,now:i64)->R<()>{
 ck(id(owner)&&run_id(run),"scheduled-run-invalid")?;let mut c=open(path)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
 let n=tx.execute("UPDATE os_schedule_event SET state='stop-requested',updated=?1 WHERE owner=?2 AND run_id=?3 AND state IN ('dispatched','stop-requested','needs-review')",params![now,owner,run]).map_err(err)?;
 ck(n==1,"scheduled-run-not-active")?;tx.commit().map_err(err)
}
pub fn pending_stop(path:&Path,t:&Ticket)->R<bool>{
 let c=open(path)?;let v:String=c.query_row("SELECT state FROM os_schedule_event WHERE owner=?1 AND generation=?2 AND slot=?3",params![t.owner,t.generation,t.slot],|r|r.get(0)).map_err(err)?;
 Ok(v=="stop-requested")
}
pub fn recover(path:&Path,now:i64)->R<Vec<(Ticket,String)>>{
 let mut c=open(path)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
 // Claims never become executable after a lost process. Committed run IDs are read back, never resumed.
 tx.execute("UPDATE os_schedule_event SET state='abandoned',reason='restart-no-replay',updated=?1 WHERE state IN ('claimed','prepared')",[now]).map_err(err)?;
 let rows={let mut s=tx.prepare("SELECT owner,generation,slot,run_id FROM os_schedule_event WHERE state IN ('dispatched','stop-requested','needs-review')").map_err(err)?;
 let rs=s.query_map([],|r|Ok((Ticket{owner:r.get(0)?,generation:r.get(1)?,slot:r.get(2)?,revision:String::new(),spec:Value::Null},r.get::<_,String>(3)?))).map_err(err)?;rs.collect::<Result<Vec<_>,_>>().map_err(err)?};
 tx.commit().map_err(err)?;let _=due(path,now,true)?;Ok(rows)
}
pub fn status(path:&Path)->R<Value>{
 let c=open(path)?;
 let plans={let mut s=c.prepare("SELECT owner,generation,enabled,minutes,next_due,expires,reason FROM os_schedule_plan ORDER BY owner").map_err(err)?;
 let rs=s.query_map([],|r|Ok(json!({"owner":r.get::<_,String>(0)?,"generation":r.get::<_,i64>(1)?,"enabled":r.get::<_,i64>(2)?==1,"minutes":r.get::<_,u32>(3)?,"nextDue":r.get::<_,i64>(4)?,"expires":r.get::<_,i64>(5)?,"reason":r.get::<_,String>(6)?}))).map_err(err)?;rs.collect::<Result<Vec<_>,_>>().map_err(err)?};
 let events={let mut s=c.prepare("SELECT owner,generation,slot,state,run_id,reason FROM os_schedule_event ORDER BY slot DESC,owner LIMIT 512").map_err(err)?;
 let rs=s.query_map([],|r|Ok(json!({"owner":r.get::<_,String>(0)?,"generation":r.get::<_,i64>(1)?,"slot":r.get::<_,i64>(2)?,"state":r.get::<_,String>(3)?,"runId":r.get::<_,String>(4)?,"reason":r.get::<_,String>(5)?}))).map_err(err)?;rs.collect::<Result<Vec<_>,_>>().map_err(err)?};
 Ok(json!({"plans":plans,"events":events}))
}
pub fn service_lock(path:&Path)->R<fs::File>{
 let _=open(path)?;
 let dir=path.parent().ok_or("schedule-store-untrusted")?;
 let p=dir.join("service.lock");
 let mut options=fs::OpenOptions::new();options.read(true).write(true).create(true);
 #[cfg(windows)]{use std::os::windows::fs::OpenOptionsExt;options.custom_flags(0x00200000);}
 let f=options.open(&p).map_err(|_|fail("schedule-service-lock-unavailable"))?;
 clean(&p,false)?;fs::File::try_lock(&f).map_err(|_|fail("schedule-service-already-active"))?;Ok(f)
}


pub fn revalidate_enabled(path:&Path,db:&Path,now:i64)->R<()>{
 if !path.is_file(){return Ok(())}
 let c=open(path)?;
 let items={let mut s=c.prepare("SELECT owner,generation,revision,spec FROM os_schedule_plan WHERE enabled=1").map_err(err)?;
  let rows=s.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?))).map_err(err)?;
  rows.collect::<Result<Vec<_>,_>>().map_err(err)?};
 drop(c);
 for (owner,g,revision,raw) in items {
  let v:Value=serde_json::from_str(&raw).map_err(|_|fail("scheduled-spec-invalid"))?;
  let valid=review(db,&owner,v["siteId"].as_str().unwrap_or(""),v["engine"].as_str().unwrap_or("")).is_ok_and(|r|r.revision==revision&&r.spec==v);
  if !valid{
   let mut c=open(path)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
   let changed=tx.execute("UPDATE os_schedule_plan SET enabled=0,reason='saved-review-changed' WHERE owner=?1 AND generation=?2 AND revision=?3 AND enabled=1",params![owner,g,revision]).map_err(err)?;
   if changed==1{tx.execute("UPDATE os_schedule_event SET state='cancelled',reason='saved-review-changed',updated=?1 WHERE owner=?2 AND generation=?3 AND state IN ('claimed','prepared')",params![now,owner,g]).map_err(err)?;}
   tx.commit().map_err(err)?;
  }
 }
 Ok(())
}
pub fn finish_stop_receipt(path:&Path,owner:&str,run:&str,state:&str,reason:&str,now:i64)->R<()>{
 ck(id(owner)&&run_id(run)&&matches!(state,"completed"|"stopped"|"blocked"|"failed"),"scheduled-stop-receipt-invalid")?;
 let mut c=open(path)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
 let g:Option<i64>=tx.query_row("SELECT generation FROM os_schedule_event WHERE owner=?1 AND run_id=?2 AND state IN ('dispatched','stop-requested','needs-review')",params![owner,run],|r|r.get(0)).optional().map_err(err)?;
 if let Some(g)=g {
  tx.execute("UPDATE os_schedule_event SET state=?1,reason=?2,updated=?3 WHERE owner=?4 AND generation=?5 AND run_id=?6 AND state IN ('dispatched','stop-requested','needs-review')",params![state,reason,now,owner,g,run]).map_err(err)?;
  if matches!(state,"blocked"|"failed"){tx.execute("UPDATE os_schedule_plan SET enabled=0,reason=?1 WHERE owner=?2 AND generation=?3",params![reason,owner,g]).map_err(err)?;}
 }
 tx.commit().map_err(err)
}

// Data-only concurrency and crash receipts independent of the browser fixture.
#[cfg(test)]
mod tests{
 use super::*;
 use std::{sync::{Arc,Barrier},thread};
 fn fixture()->(tempfile::TempDir,std::path::PathBuf){
  let t=tempfile::tempdir().unwrap();let p=t.path().join("ordinary-schedules-v1").join("schedules.sqlite");
  let c=open(&p).unwrap();
  c.execute("INSERT INTO os_schedule_plan VALUES('fixture',1,1,'revision','{}',1,100000,999999,'')",[]).unwrap();
  drop(c);(t,p)
 }
 #[test]fn atomic_claim_duplicate_and_restart_no_replay(){
  let (_t,p)=fixture();let b=Arc::new(Barrier::new(3));let handles:Vec<_>=(0..2).map(|_|{let p=p.clone();let b=b.clone();thread::spawn(move||{b.wait();due(&p,100000,false).unwrap().len()})}).collect();
  b.wait();assert_eq!(handles.into_iter().map(|h|h.join().unwrap()).sum::<usize>(),1);
  let v=status(&p).unwrap();assert_eq!(v["events"].as_array().unwrap().len(),1);assert_eq!(v["plans"][0]["nextDue"],160000);
  assert!(recover(&p,100010).unwrap().is_empty());assert_eq!(status(&p).unwrap()["events"][0]["state"],"abandoned");
  assert!(due(&p,100010,false).unwrap().is_empty());
 }
 #[test]fn disable_before_dispatch_cancels_claim(){
  let (_t,p)=fixture();let t=due(&p,100000,false).unwrap().pop().unwrap();
  assert!(check_claim(&p,&t,100001).unwrap());assert!(prepare(&p,&t,&"a".repeat(32),100002).unwrap());disable(&p,"fixture",100003).unwrap();
  assert!(!commit_launch(&p,&t,&"a".repeat(32),100004).unwrap());let v=status(&p).unwrap();
  assert_eq!(v["events"][0]["state"],"cancelled");assert_eq!(v["plans"][0]["enabled"],false)
 }
}

