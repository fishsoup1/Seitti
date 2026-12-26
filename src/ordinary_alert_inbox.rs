//! The original bell reads only typed local run receipts. No task titles, pages, credentials or input data.
use rusqlite::{Connection,OpenFlags};use serde_json::{json,Value};use std::path::Path;
type R=Result<Value,String>;
pub fn inbox(store:&Path,op:&str,q:Option<Value>)->R{
 let p=store.join("local.sqlite");let q=q.ok_or("invalid-alert-query")?;let a=q.as_object().ok_or("invalid-alert-query")?;
 let list=op=="alert-list";let before=if list{if !a.keys().all(|k|k=="before") {return Err("invalid-alert-query".into())}match a.get("before"){None|Some(Value::Null)=>i64::MAX,Some(v)=>v.as_i64().filter(|x|*x>0).ok_or("invalid-alert-query")?}}else{0};
 let mut mark=("",0);if !list{if op!="alert-mark"||a.len()!=2{return Err("invalid-alert-query".into())}mark=(a.get("mode").and_then(Value::as_str).filter(|v|matches!(*v,"one"|"through")).ok_or("invalid-alert-query")?,a.get("id").and_then(Value::as_i64).filter(|v|*v>0).ok_or("invalid-alert-query")?)}
 let empty=||if list{json!({"rows":[],"unread":0,"head":0,"more":false})}else{json!({"ok":true,"changed":0})};
 if !p.try_exists().map_err(|_|"ordinary-alerts-unavailable")?{return Ok(empty())}
 for candidate in [store,p.as_path()]{let m=std::fs::symlink_metadata(candidate).map_err(|_|"ordinary-alerts-unavailable")?;if m.file_type().is_symlink(){return Err("ordinary-alerts-unavailable".into())}#[cfg(windows)]{use std::os::windows::fs::MetadataExt;if m.file_attributes()&0x400!=0{return Err("ordinary-alerts-unavailable".into())}}}

 let flags=if list{OpenFlags::SQLITE_OPEN_READ_ONLY}else{OpenFlags::SQLITE_OPEN_READ_WRITE};
 let c=Connection::open_with_flags(p,flags).map_err(|_|"ordinary-alerts-unavailable")?;c.busy_timeout(std::time::Duration::from_secs(2)).map_err(|_|"ordinary-alerts-unavailable")?;
 let exists=c.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='os_ordinary_alert')",[],|r|r.get::<_,bool>(0)).map_err(|_|"ordinary-alerts-unavailable")?;if !exists{return Ok(empty())}let valid=c.query_row("SELECT count(*)=1 AND min(n)=1 FROM os_ordinary_version",[],|r|r.get::<_,bool>(0)).map_err(|_|"ordinary-alerts-unavailable")?;if !valid{return Err("ordinary-alerts-unavailable".into())}
 if !list{let sql=if mark.0=="one"{"UPDATE os_ordinary_alert SET seen=1 WHERE seq=? AND seen=0"}else{"UPDATE os_ordinary_alert SET seen=1 WHERE seq<=? AND seen=0"};let n=c.execute(sql,[mark.1]).map_err(|_|"ordinary-alerts-unavailable")?;return Ok(json!({"ok":true,"changed":n}))}
 let tx=c.unchecked_transaction().map_err(|_|"ordinary-alerts-unavailable")?;
 let(head,unread):(i64,i64)=tx.query_row("SELECT coalesce(max(seq),0),coalesce(sum(CASE WHEN seen=0 THEN 1 ELSE 0 END),0) FROM os_ordinary_alert",[],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|_|"ordinary-alerts-unavailable")?;
 let mut st=tx.prepare("SELECT seq,kind,units,datetime(created,'unixepoch'),seen,job FROM os_ordinary_alert WHERE seq<?1 AND seq<=?2 ORDER BY seq DESC LIMIT 31").map_err(|_|"ordinary-alerts-unavailable")?;
 let mut rows:Vec<Value>=st.query_map([before,head],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"kind":r.get::<_,String>(1)?,"units":r.get::<_,i64>(2)?,"at":r.get::<_,String>(3)?,"read":r.get::<_,i64>(4)?!=0,"job":r.get::<_,String>(5)?}))).map_err(|_|"ordinary-alerts-unavailable")?.collect::<rusqlite::Result<_>>().map_err(|_|"ordinary-alerts-unavailable")?;
 let more=rows.len()>30;rows.truncate(30);Ok(json!({"head":head,"unread":unread,"more":more,"rows":rows}))
}
