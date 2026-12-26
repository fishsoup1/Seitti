//! Native desktop coordination for saved task starts and reversible archive operations.
//! Locks are per stable owner, held across the authoritative check AND write/worker.
//! OS locks release on process exit. Lockfiles have no data and are deliberately not unlinked.
use super::read_fast;
#[path="ordinary_url_variable.rs"] mod url_variable;
use rusqlite::{Connection,OpenFlags,OptionalExtension};
use serde_json::{Value,json};
use std::{fs::{self,File,OpenOptions},path::Path};
fn valid(id:&str)->bool{let b=id.as_bytes();!b.is_empty()&&b.len()<=96&&b[0].is_ascii_alphanumeric()&&b.iter().all(|c|c.is_ascii_alphanumeric()||matches!(c,b'_'|b'-'))}
fn clean(p:&Path,dir:bool)->Result<(),String>{let m=fs::symlink_metadata(p).map_err(|_|"无法确认任务锁目录。")?;
 #[cfg(windows)]{use std::os::windows::fs::MetadataExt;if m.file_attributes()&0x400!=0{return Err("任务锁路径不可信。".into())}}
 if m.is_symlink()||if dir{!m.is_dir()}else{!m.is_file()}{return Err("任务锁路径不可信。".into())}Ok(())}
fn get_lock(store:&Path,id:&str,exclusive:bool)->Result<File,String>{
 if !super::is_owned_db_location(store)||!valid(id){return Err("无法确认普通任务标识。".into())}
 fs::create_dir_all(store).map_err(|_|"无法打开普通任务目录。")?;clean(store,true)?;
 let dir=store.join("owner-locks-v1");if let Err(e)=fs::create_dir(&dir){if e.kind()!=std::io::ErrorKind::AlreadyExists{return Err("无法打开任务锁目录。".into())}}clean(&dir,true)?;
 let token:String=id.bytes().map(|x|format!("{x:02x}")).collect();let p=dir.join(token);
 let mut o=OpenOptions::new();o.read(true).write(true).create(true);
 #[cfg(windows)]{use std::os::windows::fs::OpenOptionsExt;o.custom_flags(0x00200000);}
 let f=o.open(&p).map_err(|_|"无法打开任务锁。")?;clean(&p,false)?;
 let r=if exclusive{File::try_lock(&f)}else{File::try_lock_shared(&f)};r.map_err(|_|"这项任务正在运行或正在移入回收站；先完成当前操作。")?;Ok(f)
}
fn ro(db:&Path)->Result<Connection,String>{Connection::open_with_flags(db,OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|_|"无法读取本地任务库。".into())}
pub fn card(db:&Path,id:&str)->Result<Option<Value>,String>{
 if !valid(id){return Err("任务标识无效。".into())}
 card_on(&ro(db)?,id)
}
fn card_on(conn:&Connection,id:&str)->Result<Option<Value>,String>{
 conn.query_row("SELECT t.id,t.name,g.name FROM tasks t JOIN task_groups g ON g.id=t.group_id WHERE t.id=?1 AND NOT EXISTS(SELECT 1 FROM task_recycle x WHERE x.task_id=t.id)",[id],|r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"group":r.get::<_,String>(2)?}))).optional().map_err(|_|"无法确认任务是否仍在任务中心。".into())
}
pub fn catalog(db:&Path,p:&Value)->Result<Value,String>{
 let o=p.as_object().filter(|v|v.len()==1).ok_or("查询格式无效。")?;
 if let Some(id)=o.get("id").and_then(Value::as_str){return Ok(json!({"task":card(db,id)?}))}
 if let Some(ids)=o.get("ids").and_then(Value::as_array){
  if ids.len()>28{return Err("搜索标识过多。".into())}let conn=ro(db)?;let tx=conn.unchecked_transaction().map_err(|_|"本地任务库不可用。")?;let mut out=Vec::new();
  for v in ids{let id=v.as_str().filter(|x|valid(x)).ok_or("搜索标识无效。")?;if let Some(x)=card_on(&tx,id)?{out.push(x)}}
  return Ok(json!({"tasks":out}))
 }
 let q=o.get("query").and_then(Value::as_str).filter(|v|v.chars().count()<=160).ok_or("查询过长。")?;
 let conn=ro(db)?;let words:Vec<_>=q.split_whitespace().collect();if words.len()>16{return Ok(json!({"tasks":[]}))}
 let mut sql=String::from("SELECT t.id,t.name,g.name FROM tasks t JOIN task_groups g ON g.id=t.group_id WHERE NOT EXISTS(SELECT 1 FROM task_recycle x WHERE x.task_id=t.id)");
 for i in 0..words.len(){sql.push_str(&format!(" AND instr(lower(t.name||' '||g.name||' '||t.id),lower(?{}))>0",i+1))}
 sql.push_str(&format!(" ORDER BY (lower(t.name)=lower(?{})) DESC, t.updated_at DESC,t.id LIMIT 60",words.len()+1));
 let mut args=words;args.push(q.trim());let mut s=conn.prepare(&sql).map_err(|_|"无法搜索本地任务库。")?;
 let rows=s.query_map(rusqlite::params_from_iter(args),|r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"group":r.get::<_,String>(2)?}))).map_err(|_|"无法搜索本地任务库。")?.collect::<Result<Vec<_>,_>>().map_err(|_|"无法读取本地任务。")?;Ok(json!({"tasks":rows}))
}
fn verify_variable(db:&Path,store:&Path,run:&str,owner:&str)->Result<(),String>{
 let err="网址变量或任务来源已变化，未启动；已入库结果仍保留。";let q=ro(&store.join("local.sqlite"))?;
 let raw:String=q.query_row("SELECT spec FROM os_ordinary_job WHERE id=?1 AND source_task_id=?2",rusqlite::params![run,owner],|r|r.get(0)).map_err(|_|err)?;
 let spec:Value=serde_json::from_str(&raw).map_err(|_|err)?;let var=spec.get("sourceVariable").ok_or(err)?;let origin=spec["origin"].as_str().ok_or(err)?;
 let (doc,urls):(String,String)=ro(db)?.query_row("SELECT workflow_json,urls_json FROM tasks WHERE id=?1",[owner],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|_|err)?;
 let d:Value=serde_json::from_str(&doc).map_err(|_|err)?;let urls:Vec<String>=serde_json::from_str(&urls).map_err(|_|err)?;let root=&d["root"];
 let actual=url_variable::paths(var).ok_or(err)?;if root.get("ordinaryUrlVariable")!=Some(var)||!url_variable::stored(root,&urls)||spec["paths"]!=json!(actual)||actual.iter().any(|p|!urls.contains(&format!("{origin}{p}"))){return Err(err.into())}Ok(())
}
fn verify_fixed_pager(db:&Path,store:&Path,run:&str,owner:&str)->Result<(),String>{
 let err="已审阅的固定路径或任务来源已变化，未启动；已入库数据保留。";
 let raw:String=ro(&store.join("local.sqlite"))?.query_row("SELECT spec FROM os_ordinary_job WHERE id=?1 AND source_task_id=?2",rusqlite::params![run,owner],|r|r.get(0)).map_err(|_|err)?;
 let spec:Value=serde_json::from_str(&raw).map_err(|_|err)?;let pg=&spec["pagination"];let paths=pg["approvedPaths"].as_array().filter(|x|(2..=30).contains(&x.len())).ok_or(err)?;
 let seed=paths[0].as_str().ok_or(err)?;let origin=spec["origin"].as_str().ok_or(err)?;let source=format!("{origin}{seed}");
 let (doc,urls):(String,String)=ro(db)?.query_row("SELECT workflow_json,urls_json FROM tasks WHERE id=?1",[owner],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|_|err)?;
 let d:Value=serde_json::from_str(&doc).map_err(|_|err)?;let urls:Vec<String>=serde_json::from_str(&urls).map_err(|_|err)?;
 let children=d["root"]["children"].as_array().filter(|x|x.len()==1).ok_or(err)?;let p=&children[0];let actions=p["children"].as_array().filter(|x|x.len()==2).ok_or(err)?;
 let sel=pg["next"].as_str().and_then(|s|s.strip_prefix("a.")).filter(|s|s.len()<=33&&!s.is_empty()&&s.bytes().next().is_some_and(|b|b.is_ascii_alphabetic()||b==b'_')&&s.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-')).ok_or(err)?;
 let css=format!("a.{sel}");let xpath=format!("//a[contains(concat(' ', normalize-space(@class), ' '), ' {sel} ')]");
 let matches=|loc:&Value| (loc["kind"]=="css"&&loc["value"]==css)||(loc["kind"]=="xpath"&&loc["value"]==xpath);
 if urls!=[source.clone()]||d["root"]["url"]!=source||spec["paths"]!=json!([seed])||p["type"]!="loop"||p["loopType"]!="FixedItem"||p["paginationMode"]!="fixed"||p["ordinaryApprovedPagerPaths"]!=pg["approvedPaths"]||p["maxIterations"]!=pg["maxPages"]||p["ordinaryDeclaredTarget"]!=pg["declaredTarget"]||!matches(&p["locator"])||actions[1]["type"]!="click"||!matches(&actions[1]["locator"]){return Err(err.into())}Ok(())
}
pub fn verify_detail_saved_source(db:&Path,spec:&Value)->Result<(),String>{
 let err="固定详情需要已保存的当前本机任务来源，未执行。";
 let owner=spec["sourceTaskId"].as_str().filter(|x|valid(x)).ok_or(err)?;
 let origin=spec["origin"].as_str().ok_or(err)?;let path=spec["detailBatch"]["sourcePath"].as_str().ok_or(err)?;
 let url=format!("{origin}{path}");
 let c=ro(db)?;if card_on(&c,owner)?.is_none(){return Err(err.into())}
 let (doc,urls):(String,String)=c.query_row("SELECT workflow_json,urls_json FROM tasks WHERE id=?1",[owner],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|_|err)?;
 let d:Value=serde_json::from_str(&doc).map_err(|_|err)?;let urls:Vec<String>=serde_json::from_str(&urls).map_err(|_|err)?;
 if d["root"]["type"]!="navigate"||d["root"]["url"]!=url||!urls.contains(&url){return Err(err.into())}Ok(())
}
pub fn verify_frame_saved_source(db:&Path,spec:&Value)->Result<(),String>{
 let err="静态子文档需要已保存、来源一致的单一本机普通任务，未执行。";
 let owner=spec["sourceTaskId"].as_str().filter(|x|valid(x)).ok_or(err)?;
 let origin=spec["origin"].as_str().ok_or(err)?;let path=spec["framePlan"]["parentPath"].as_str().ok_or(err)?;
 let url=format!("{origin}{path}");let c=ro(db)?;if card_on(&c,owner)?.is_none(){return Err(err.into())}
 let (doc,urls):(String,String)=c.query_row("SELECT workflow_json,urls_json FROM tasks WHERE id=?1",[owner],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|_|err)?;
 let d:Value=serde_json::from_str(&doc).map_err(|_|err)?;let urls:Vec<String>=serde_json::from_str(&urls).map_err(|_|err)?;
 if spec["format"]!="declared-frame"||d["root"]["type"]!="navigate"||d["root"]["url"]!=url||urls!=[url]{return Err(err.into())}Ok(())
}
pub fn verify_frame_saved_run(db:&Path,store:&Path,run:&str,owner:&str)->Result<(),String>{
 let err="静态子文档运行的已存任务来源发生变化，未启动。";
 if !valid(owner)||run.len()!=32||!run.bytes().all(|b|b.is_ascii_digit()||matches!(b,b'a'..=b'f')){return Err(err.into())}
 let raw:String=ro(&store.join("local.sqlite"))?.query_row("SELECT spec FROM os_ordinary_job WHERE id=?1 AND source_task_id=?2",rusqlite::params![run,owner],|r|r.get(0)).map_err(|_|err)?;
 let spec:Value=serde_json::from_str(&raw).map_err(|_|err)?;
 if spec["sourceTaskId"]!=owner{return Err(err.into())}verify_frame_saved_source(db,&spec)
}
pub fn verify_detail_saved_run(db:&Path,store:&Path,run:&str,owner:&str)->Result<(),String>{
 let err="固定详情运行的任务或已存来源发生变化，未启动。";
 if !valid(owner)||run.len()!=32||!run.bytes().all(|b|b.is_ascii_digit()||matches!(b,b'a'..=b'f')){return Err(err.into())}
 let raw:String=ro(&store.join("local.sqlite"))?.query_row("SELECT spec FROM os_ordinary_job WHERE id=?1 AND source_task_id=?2",rusqlite::params![run,owner],|r|r.get(0)).map_err(|_|err)?;
 let spec:Value=serde_json::from_str(&raw).map_err(|_|err)?;
 if spec["format"]!="declared-detail"||spec["sourceTaskId"]!=owner{return Err(err.into())}
 verify_detail_saved_source(db,&spec)
}
pub fn while_saved_run<T>(db:&Path,store:&Path,run:&str,action:impl FnOnce()->Result<T,String>)->Result<T,String>{
 if run.len()!=32||!run.bytes().all(|b|b.is_ascii_digit()||matches!(b,b'a'..=b'f')){return Err("运行标识无效。".into())}
 let s=read_fast::try_read(store,"status",run,None)?.ok_or("无法读取本次运行的归属。")?;let owner=s["sourceTaskId"].as_str().ok_or("无法确认运行归属，未启动。")?;
 // A truly unowned one-off job is not a saved task and cannot be archived; never infer an owner by name.
 if owner.is_empty(){if s["usesUrlVariable"]==true{return Err("网址变量需要已保存的任务。".into())}if s["usesApprovedPager"]==true{return Err("固定分页需要已保存的任务。".into())}if s["fetchUnit"]=="detail"{return Err("固定详情需要已保存的任务。".into())}if s["usesDeclaredFrame"]==true{return Err("静态子文档需要已保存的任务。".into())}return action()}if !valid(owner){return Err("任务归属无效，未启动。".into())}
 let _guard=get_lock(store,owner,false)?;if card(db,owner)?.is_none(){return Err("任务已移入回收站或不存在，未启动采集。".into())}if s["usesUrlVariable"]==true{verify_variable(db,store,run,owner)?}if s["usesApprovedPager"]==true{verify_fixed_pager(db,store,run,owner)?}if s["fetchUnit"]=="detail"{verify_detail_saved_run(db,store,run,owner)?}if s["usesDeclaredFrame"]==true{verify_frame_saved_run(db,store,run,owner)?}action()
}
/// The scheduled caller holds the same owner lock exclusively. Existing manual starts
/// use shared locks; neither a second scheduled launch nor a manual launch can race it.
pub fn while_scheduled_owner<T>(db:&Path,store:&Path,owner:&str,action:impl FnOnce()->Result<T,String>)->Result<T,String>{
 let _guard=get_lock(store,owner,true)?;
 if card(db,owner)?.is_none(){return Err("scheduled-owner-unavailable".into())}
 let v=read_fast::try_read(store,"task-overview","",Some(&json!({"owners":[owner]})))?.ok_or("scheduled-owner-status-unavailable")?;
 let row=v["owners"].as_array().filter(|x|x.len()==1).and_then(|a|a.first()).ok_or("scheduled-owner-status-unavailable")?;
 if row["owner"].as_str()!=Some(owner)||row["active"].as_u64()!=Some(0)||row["paused"].as_u64()!=Some(0){return Err("scheduled-owner-busy".into())}
 action()
}
pub fn while_archiving<T>(store:&Path,p:&Value,write:impl FnOnce()->Result<T,String>)->Result<T,String>{
 let items=p["items"].as_array().filter(|v|!v.is_empty()&&v.len()<=200).ok_or("每批支持 1–200 个任务。")?;
 let mut owners:Vec<&str>=items.iter().map(|v|v["id"].as_str().filter(|s|valid(s)).ok_or("任务标识无效。")).collect::<Result<_,_>>()?;owners.sort_unstable();
 if owners.windows(2).any(|x|x[0]==x[1]){return Err("不能重复归档同一项任务。".into())}
 let _guards=owners.iter().map(|id|get_lock(store,id,true)).collect::<Result<Vec<_>,_>>()?;
 for ids in owners.chunks(20){let s=read_fast::try_read(store,"task-overview","",Some(&json!({"owners":ids})))?.ok_or("无法确认普通任务运行状态，未归档。")?;
 let rs=s["owners"].as_array().filter(|x|x.len()==ids.len()).ok_or("无法确认归属。")?;for (r,id) in rs.iter().zip(ids){if r["owner"].as_str()!=Some(*id)||r["active"].as_u64()!=Some(0)||r["paused"].as_u64()!=Some(0){return Err("请先停止正在运行或暂停的普通任务。".into())}}}
 write()
}
