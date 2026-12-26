//! Workspace-local data-only shelf: no task URLs, samples, workflow nodes or runner settings.
use rusqlite::{Connection,OptionalExtension,TransactionBehavior,params};
use serde_json::{Value,json};
use std::collections::HashSet;
#[path="ordinary_field_archive.rs"] mod field_archive;
type Res<T>=Result<T,String>;
fn keys(v:&Value,required:&[&str])->bool{v.as_object().is_some_and(|o|o.len()==required.len()&&required.iter().all(|k|o.contains_key(*k)))}
fn key_id(v:&str)->bool{matches!(v,"recipe_ecommerce_books"|"recipe_article_fit_markdown"|"recipe_quotes_feed"|"recipe_catalog_paginated_30"|"recipe_infinite_scroll_feed"|"recipe_news_list"|"recipe_jobs_board"|"recipe_table_notice"|"recipe_form_search"|"recipe_detail_drill")||v.strip_prefix("recipe_custom_").is_some_and(|s|s.len()==8&&s.bytes().all(|b|b.is_ascii_alphanumeric()))}
fn privname(s:&str)->bool{let l=s.to_lowercase();let joined=l.replace(['.','_','-',' '],"");["credential","password","sessionid","token","cookie","secret","apikey","input","textarea","密码","口令","验证码","密钥"].iter().any(|w|joined.contains(w))}
fn label(v:&Value,max:usize)->Res<&str>{v.as_str().filter(|s|!s.trim().is_empty()&&s.chars().count()<=max&&s.chars().all(|c|c.is_alphanumeric()||" _.-".contains(c))&&!privname(s)).ok_or_else(||"仅接受普通名称；不保存路径和敏感字段。".into())}
fn atom(s:&str)->bool{
 let (base,nth)=s.split_once(':').map_or((s,None),|(b,n)|(b,Some(n)));if let Some(n)=nth{let arg=n.strip_prefix("nth-child(").or_else(||n.strip_prefix("nth-of-type(")).and_then(|x|x.strip_suffix(')'));if !arg.is_some_and(|x|x.len()<=3&&!x.starts_with('0')&&!x.is_empty()&&x.bytes().all(|c|c.is_ascii_digit())){return false}}
 let bytes=base.as_bytes();if bytes.is_empty(){return false}let mut pos=0;
 while pos<bytes.len(){let marker=matches!(bytes[pos],b'#'|b'.');if marker{pos+=1}else if pos!=0||!bytes[pos].is_ascii_alphabetic(){return false}
 let a=pos;while pos<bytes.len()&&(bytes[pos].is_ascii_alphanumeric()||matches!(bytes[pos],b'_'|b'-')){pos+=1}if pos==a{return false}
 if !marker&&matches!(base[a..pos].to_ascii_lowercase().as_str(),"input"|"textarea"|"select"|"option"|"script"|"noscript"|"iframe"|"embed"|"object"|"form"|"style"|"meta"|"head"|"link"){return false}
 }true
}
fn selector(s:&str)->bool{if s.is_empty()||s.len()>220||!s.is_ascii()||privname(s){return false}let t=s.replace('>'," > ");let mut need=true;let mut n=0;for a in t.split_whitespace(){if a==">"{if need{return false}need=true}else{if !atom(a){return false}need=false;n+=1}}!need&&n>0}
fn fields(v:&Value)->Res<&Vec<Value>>{
 let a=v.as_array().filter(|v|!v.is_empty()&&v.len()<=64).ok_or("每个模板支持 1–64 个普通字段。")?;let mut seen=HashSet::new();
 for f in a{let clean=f.get("cleaners").is_some();if !(keys(f,&["name","kind","selector"])||clean&&keys(f,&["name","kind","selector","cleaners"])){return Err("字段模板含额外内容，未保存。".into())}
 let name=label(&f["name"],48)?;if !seen.insert(name){return Err("模板字段重名。".into())}
 let kind=f["kind"].as_str().filter(|k|matches!(*k,"ExtractText"|"ExtractHref"|"ExtractSrc")).ok_or("不能保存这种字段类型。")?;
 if !f["selector"].as_str().is_some_and(selector){return Err("只接受有限层级普通 CSS 字段定位。".into())}
 if clean{let ops=f["cleaners"].as_array().filter(|o|o.len()<=20).ok_or("规则无效。")?;if (!ops.is_empty()&&kind!="ExtractText")||ops.iter().any(|x|!matches!(x.as_str(),Some("Trim"|"HtmlDecode"))){return Err("仅支持清除首尾空白和 HTML 实体解码。".into())}}
 }Ok(a)
}
fn sid(id:&str)->bool{id.len()==32&&id.bytes().all(|b|b.is_ascii_digit()||matches!(b,b'a'..=b'f'))}
fn schema(c:&Connection)->Res<()>{c.execute_batch("CREATE TABLE IF NOT EXISTS ordinary_recipe_marks(id TEXT PRIMARY KEY);CREATE TABLE IF NOT EXISTS ordinary_public_fields(id TEXT PRIMARY KEY,label_key TEXT UNIQUE NOT NULL,name TEXT NOT NULL,fields_json TEXT NOT NULL,field_count INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS ordinary_fields_archived(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,name TEXT NOT NULL,fields_json TEXT NOT NULL,field_count INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS ordinary_field_revisions(id TEXT PRIMARY KEY,revision INTEGER NOT NULL);").map_err(|e|e.to_string())}
fn index(c:&Connection)->Res<Value>{let mut m=c.prepare("SELECT id FROM ordinary_recipe_marks ORDER BY id").map_err(|e|e.to_string())?;let marks=m.query_map([],|r|r.get::<_,String>(0)).and_then(|v|v.collect::<rusqlite::Result<Vec<_>>>()).map_err(|e|e.to_string())?;
 let mut q=c.prepare("SELECT f.id,f.name,f.field_count,coalesce(v.revision,0) FROM ordinary_public_fields f LEFT JOIN ordinary_field_revisions v ON v.id=f.id ORDER BY f.label_key,f.id").map_err(|e|e.to_string())?;let cards=q.query_map([],|r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"count":r.get::<_,i64>(2)?,"revision":r.get::<_,i64>(3)?}))).and_then(|v|v.collect::<rusqlite::Result<Vec<_>>>()).map_err(|e|e.to_string())?;Ok(json!({"marks":marks,"templates":cards}))}
pub(super) fn call(c:&mut Connection,p:&Value)->Res<Value>{
 let op=p["action"].as_str().ok_or("操作无效。")?;
 if op=="list"&&keys(p,&["action"]){schema(c)?;let t=c.transaction().map_err(|e|e.to_string())?;return index(&t)}
 if op=="archived"{schema(c)?;return field_archive::list(c,p)}
 if op=="get"&&keys(p,&["action","id"]){let id=p["id"].as_str().filter(|id|sid(id)).ok_or("模板编号无效。")?;schema(c)?;let(name,raw):(String,String)=c.query_row("SELECT name,fields_json FROM ordinary_public_fields WHERE id=?1",[id],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|_|"未找到已保存的模板。")?;let v:Value=serde_json::from_str(&raw).map_err(|_|"保存的字段无效。")?;fields(&v)?;return Ok(json!({"id":id,"name":name,"fields":v}))}
 schema(c)?;let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e|e.to_string())?;
 let r=if matches!(op,"rename"|"archive"|"restore"){field_archive::change(&tx,p)?}else if op=="mark"&&keys(p,&["action","id","on"]){let id=p["id"].as_str().filter(|v|key_id(v)).ok_or("收藏只接受配方编号。")?;let on=p["on"].as_bool().ok_or("收藏状态无效。")?;
 if on{let size:i64=tx.query_row("SELECT count(*) FROM ordinary_recipe_marks WHERE id<>?1",[id],|r|r.get(0)).map_err(|e|e.to_string())?;if size>=256{return Err("本地收藏已满。".into())}
 tx.execute("INSERT OR IGNORE INTO ordinary_recipe_marks(id) VALUES (?1)",[id])}else{tx.execute("DELETE FROM ordinary_recipe_marks WHERE id=?1",[id])}.map_err(|e|e.to_string())?;json!({"id":id,"on":on})
 }else if op=="import"&&keys(p,&["action","items","requestId"]){let nonce=p["requestId"].as_str().filter(|s|sid(s)).ok_or("批次编号无效。")?;let mut receipts=Vec::new();let rows=p["items"].as_array().filter(|v|!v.is_empty()&&v.len()<=16).ok_or("每批支持 1–16 个字段模板。")?;
 let(mut added,mut same)=(0,0);let mut tally=0;let mut existing:i64=tx.query_row("SELECT count(*) FROM ordinary_public_fields",[],|r|r.get(0)).map_err(|e|e.to_string())?;
 for row in rows{if !keys(row,&["name","fields"]){return Err("模板只接受名称与公开字段，不保存完整工作流。".into())}
 let name=label(&row["name"],64)?.trim();let key=name.to_lowercase();let a=fields(&row["fields"])?;let raw=serde_json::to_string(a).map_err(|_|"模板不能序列化。")?;tally+=raw.len();if tally>2*1024*1024||raw.len()>131072{return Err("模板内容过大。".into())}
 let old:Option<(String,String)>=tx.query_row("SELECT id,fields_json FROM ordinary_public_fields WHERE label_key=?1",[&key],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(|e|e.to_string())?;
 let id=if let Some((id,old))=old{if serde_json::from_str::<Value>(&old).ok().as_ref()!=Some(&row["fields"]){return Err(format!("同名模板「{name}」内容不同；请改名，整批未保存。"))}same+=1;id}
 else{if existing>=128{return Err("模板库最多保存 128 个模板。".into())}let id=uuid::Uuid::new_v4().simple().to_string();tx.execute("INSERT INTO ordinary_public_fields VALUES(?1,?2,?3,?4,?5)",params![id,key,name,raw,a.len()]).map_err(|e|e.to_string())?;added+=1;existing+=1;id};receipts.push(json!({"id":id,"name":name,"count":a.len()}));}
 json!({"requestId":nonce,"items":receipts,"added":added,"same":same,"count":rows.len()})
 }else{return Err("不支持的模板操作。".into())};tx.commit().map_err(|e|e.to_string())?;Ok(r)
}
// Create-only: the caller sends field data, never full workflow/settings. An ambiguous receipt can safely reuse the same task ID.
pub(super) fn draft(c:&mut Connection,p:&Value,save:fn(&Connection,&Value)->crate::Result<Value>)->Res<Value>{
 let from=p["urlSource"]=="task";let url_only=matches!(p["urlSource"].as_str(),Some("manual"|"file"|"batch"|"task"))&&keys(p,&["id","name","group","urls","urlSource","fields","urlOnly"])&&p["urlOnly"]==true;
 let reuse=from&&keys(p,&["id","name","group","urls","urlSource","fields","list"])&&keys(&p["list"],&["row","rel"]);
 if !(url_only||reuse||keys(p,&["id","name","group","urls","urlSource","fields"])){return Err("字段草稿仅接受普通字段和来源。".into())}
 let id=p["id"].as_str().filter(|s|s.starts_with("task_")&&s.len()<=96&&s.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-'))).ok_or("草稿编号无效。")?;
 let display=|v:&Value,max|v.as_str().is_some_and(|s|!s.trim().is_empty()&&s.chars().count()<=max&&!s.chars().any(char::is_control));
 if !display(&p["name"],80)||!display(&p["group"],80)||!matches!(p["urlSource"].as_str(),Some("manual"|"file"|"batch"|"task")){return Err("草稿来源、名称或分组无效。".into())}
 let urls=p["urls"].as_array().filter(|u|!u.is_empty()&&u.len()<=10000).ok_or("草稿网址数量无效。")?;
 let mut bytes=0;for u in urls{let text=u.as_str().filter(|s|s.len()<=2048&&!s.chars().any(char::is_control)).ok_or("来源网址无效。")?;bytes+=text.len();
 if bytes>2097152{return Err("来源网址总量过大。".into())}
 let uri=url::Url::parse(text).map_err(|_|"来源网址无效。")?;if !matches!(uri.scheme(),"http"|"https")||uri.host_str().is_none()||!uri.username().is_empty()||uri.password().is_some()||uri.query_pairs().any(|(k,_)|privname(&k))||uri.fragment().is_some_and(privname){return Err("来源仅支持不含登录资料的 HTTP(S) 网址。".into())}}
 let empty=Vec::new();let items=if url_only{if p["fields"].as_array().is_none_or(|v|!v.is_empty()){return Err("仅网址草稿不得夹带字段。".into())}&empty}else{fields(&p["fields"])?};let columns=items.iter().map(|f|f["name"].clone()).collect::<Vec<_>>();
 let row=if reuse{p["list"]["row"].as_str().filter(|v|v.is_empty()||selector(v)).ok_or("普通列表范围无效。")?}else{""};
 let mut rel=vec!["";items.len()];if reuse{let a=p["list"]["rel"].as_array().filter(|v|v.len()==items.len()).ok_or("字段范围数量无效。")?;
 for(i,r)in a.iter().enumerate(){rel[i]=r.as_str().filter(|v|v.is_empty()||!row.is_empty()&&(*v==":scope"||selector(v))).ok_or("相对字段定位无效。")?;}}
 let extract=items.iter().enumerate().map(|(i,f)|json!({"id":format!("reuse_f{}",i+1),"name":f["name"],"extractType":f["kind"],"selectorKind":"css","relativeSelector":rel[i],"absSelector":f["selector"],"useRelative":!rel[i].is_empty(),"cleaners":f["cleaners"].as_array().into_iter().flatten().map(|v|json!({"type":v})).collect::<Vec<_>>() })).collect::<Vec<_>>();
 let step=json!({"id":"reuse_extract","type":"extract_data","name":"提取普通字段","useLoopItem":!row.is_empty(),"triggers":[],"fields":extract});
 let children=if url_only{json!([])}else if row.is_empty(){json!([step])}else{json!([{"type":"loop","id":"reuse_list","name":"循环普通列表","loopType":"VariableItemList","maxIterations":100,"locator":{"kind":"css","value":row},"children":[step]}])};
 let doc=json!({"version":"2.0","name":p["name"],"enginePolicy":"auto","settings":{"timeoutSec":15,"disableImages":false,"dedupFields":[]},"root":{"id":"step_nav_1","type":"navigate","name":"打开网页","url":urls[0],"timeoutSec":15,"blockPopup":true,"children":children}});
 let settings=json!({"scheduleEnabled":false,"autoExportEnabled":false});let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e|e.to_string())?;
 let existing:Option<(String,String,String,String,String,String,String,bool)>=tx.query_row("SELECT t.name,g.name,t.urls_json,t.url_source,t.workflow_json,t.fields_json,t.settings_json,EXISTS(SELECT 1 FROM task_recycle r WHERE r.task_id=t.id) FROM tasks t JOIN task_groups g ON t.group_id=g.id WHERE t.id=?1",[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?,r.get(7)?))).optional().map_err(|e|e.to_string())?;
 if let Some((n,g,u,src,d,f,s,archived))=existing{
  let same=|raw:&str,expected:&Value|serde_json::from_str::<Value>(raw).ok().as_ref()==Some(expected);
  if archived||p["name"]!=n||p["group"]!=g||p["urlSource"]!=src||!same(&u,&p["urls"])||!same(&d,&doc)||!same(&f,&json!(columns))||!same(&s,&settings){return Err("编号对应的草稿已改变，未覆盖现有任务。".into())}
 }else{
  let a=save(&tx,&json!({"id":id,"name":p["name"],"group":p["group"],"urls":p["urls"],"urlSource":p["urlSource"],"workflow":doc,"fields":columns,"settings":settings,"status":"ready"}))?;if a["ok"]!=true||a["id"]!=id{return Err("任务库未能确认写入。".into())}
 }
 tx.commit().map_err(|e|e.to_string())?;Ok(json!({"ok":true,"id":id,"fields":columns,"workflow":doc}))
}

