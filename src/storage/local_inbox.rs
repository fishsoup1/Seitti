//! Local receipts only. No network, notes, task titles, file paths, URLs or historical backfill.
use rusqlite::{Connection,params};use serde_json::{Value,json};
type Result<T>=std::result::Result<T,String>;
pub fn read(c:&Connection,v:&Value)->Result<Value>{
 let before=match v.get("before"){None|Some(Value::Null)=>i64::MAX,Some(n)=>n.as_i64().filter(|n|*n>0).ok_or("消息页游标无效")?};
 let(unread,head):(i64,i64)=c.query_row("SELECT (SELECT count(*) FROM local_inbox WHERE is_read=0),COALESCE(MAX(seq),0) FROM local_inbox",[],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|e|e.to_string())?;
 let mut q=c.prepare("SELECT seq,kind,units,at,is_read FROM local_inbox WHERE seq<?1 AND seq<=?2 ORDER BY seq DESC LIMIT 31").map_err(|e|e.to_string())?;
 let mut rows=q.query_map([before,head],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"kind":r.get::<_,String>(1)?,"units":r.get::<_,i64>(2)?,"at":r.get::<_,String>(3)?,"read":r.get::<_,i64>(4)?!=0}))).map_err(|e|e.to_string())?.collect::<rusqlite::Result<Vec<_>>>().map_err(|e|e.to_string())?;
 let more=rows.len()>30;rows.truncate(30);Ok(json!({"rows":rows,"unread":unread,"head":head,"more":more}))
}
pub fn mark(c:&Connection,v:&Value)->Result<Value>{
 let id=v.get("id").and_then(Value::as_i64).filter(|n|*n>0).ok_or("消息编号无效")?;
 let sql=match v.get("mode").and_then(Value::as_str){Some("one")=>"UPDATE local_inbox SET is_read=1 WHERE seq=?1 AND is_read=0",Some("through")=>"UPDATE local_inbox SET is_read=1 WHERE seq<=?1 AND is_read=0",_=>return Err("未知的消息操作".into())};
 let changed=c.execute(sql,params![id]).map_err(|e|e.to_string())?;Ok(json!({"ok":true,"changed":changed}))
}
