// Only ordinary field cards are moved. Referencing tasks contain their own saved field definitions.
use super::{fields,keys,label,sid,Res};
use rusqlite::{params,Connection,OptionalExtension};
use serde_json::{Value,json};

pub(super) fn list(c:&Connection,p:&Value)->Res<Value>{
 if !keys(p,&["action","before"]){return Err("无效的已移出模板查询。".into())}
 let before=if p["before"].is_null(){None}else{Some(p["before"].as_i64().filter(|v|*v>0).ok_or("翻页位置无效。")?)};
 let mut q=c.prepare("SELECT a.seq,a.id,a.name,a.field_count,coalesce(v.revision,0) FROM ordinary_fields_archived a LEFT JOIN ordinary_field_revisions v ON v.id=a.id WHERE ?1 IS NULL OR a.seq<?1 ORDER BY a.seq DESC LIMIT 21").map_err(|e|e.to_string())?;
 let mut rows=q.query_map([before],|r|Ok((r.get::<_,i64>(0)?,json!({"id":r.get::<_,String>(1)?,"name":r.get::<_,String>(2)?,"count":r.get::<_,i64>(3)?,"revision":r.get::<_,i64>(4)?})))).and_then(|it|it.collect::<rusqlite::Result<Vec<_>>>()).map_err(|e|e.to_string())?;
 let next=if rows.len()>20{rows.truncate(20);Some(rows.last().unwrap().0)}else{None};Ok(json!({"cards":rows.into_iter().map(|(_,v)|v).collect::<Vec<_>>(),"before":next}))
}
pub(super) fn change(c:&Connection,p:&Value)->Res<Value>{
 if !keys(p,&["action","requestId","id","expectedName","revision","name"]){return Err("模板修改参数不完整。".into())}
 let id=p["id"].as_str().filter(|s|sid(s)).ok_or("模板编号无效。")?;let nonce=p["requestId"].as_str().filter(|s|sid(s)).ok_or("操作编号无效。")?;
 let expected=label(&p["expectedName"],64)?;let name=label(&p["name"],64)?.trim();let key=name.to_lowercase();
 let rev=p["revision"].as_i64().filter(|n|(0..9_007_199_254_740_991).contains(n)).ok_or("模板版本无效。")?;
 let action=p["action"].as_str().ok_or("操作无效。")?;let restore=action=="restore";if !matches!(action,"rename"|"archive"|"restore")||action=="archive"&&name!=expected{return Err("模板操作无效。".into())}
 let sql=if restore{"SELECT name,fields_json,field_count FROM ordinary_fields_archived WHERE id=?1"}else{"SELECT name,fields_json,field_count FROM ordinary_public_fields WHERE id=?1"};
 let old:Option<(String,String,i64)>=c.query_row(sql,[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(|e|e.to_string())?;
 let (old_name,raw,count)=old.ok_or("此模板已移动或不在原位置；请刷新。")?;
 let actual:Option<i64>=c.query_row("SELECT revision FROM ordinary_field_revisions WHERE id=?1",[id],|r|r.get(0)).optional().map_err(|e|e.to_string())?;
 if old_name!=expected||rev!=actual.unwrap_or(0){return Err("模板已被其他窗口更改；请刷新，没有覆盖。".into())}
 if raw.len()>131072||fields(&serde_json::from_str::<Value>(&raw).map_err(|_|"模板字段内容无效。")?)?.len() as i64!=count{return Err("模板字段回读不一致，未修改。".into())}
 if action!="archive"{
  let exists:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM ordinary_public_fields WHERE label_key=?1 AND id<>?2)",params![key,id],|r|r.get(0)).map_err(|e|e.to_string())?;
  if exists{return Err("库内已有同名模板，请换一个名称；没有覆盖。".into())}
 }
 let write=|res:rusqlite::Result<usize>|->Res<()>{match res{Ok(1)=>Ok(()),Ok(_)=>Err("模板状态已改变。".into()),Err(e)=>Err(e.to_string())}};
 match action {
  "rename"=>{if old_name==name{return Err("名称没有变化。".into())}write(c.execute("UPDATE ordinary_public_fields SET name=?1,label_key=?2 WHERE id=?3",params![name,key,id]))?},
  "archive"=>{write(c.execute("INSERT INTO ordinary_fields_archived(id,name,fields_json,field_count) VALUES(?1,?2,?3,?4)",params![id,old_name,raw,count]))?;write(c.execute("DELETE FROM ordinary_public_fields WHERE id=?1",[id]))?},
  "restore"=>{let active:i64=c.query_row("SELECT count(*) FROM ordinary_public_fields",[],|r|r.get(0)).map_err(|e|e.to_string())?;if active>=128{return Err("模板库已满，先移出一个模板再还原。".into())}
   write(c.execute("INSERT INTO ordinary_public_fields(id,label_key,name,fields_json,field_count) VALUES(?1,?2,?3,?4,?5)",params![id,key,name,raw,count]))?;write(c.execute("DELETE FROM ordinary_fields_archived WHERE id=?1",[id]))?},_=>unreachable!()
 }
 write(c.execute("INSERT INTO ordinary_field_revisions(id,revision) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision",params![id,rev+1]))?;
 Ok(json!({"action":action,"requestId":nonce,"id":id,"name":name,"revision":rev+1,"count":count,"archived":action=="archive"}))
}
