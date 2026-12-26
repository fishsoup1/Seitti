//! Independent local field-configuration data validator. No I/O, no task or execution options.
use serde_json::Value;
use std::collections::HashSet;
type Result<T>=std::result::Result<T,String>;
fn deny()->String{"本地字段配置含不受支持的内容。".into()}
fn require(b:bool)->Result<()>{if b{Ok(())}else{Err(deny())}}
fn keys(v:&Value,n:&[&str])->bool{v.as_object().is_some_and(|o|o.len()==n.len()&&n.iter().all(|k|o.contains_key(*k)))}
#[path="local_field_literal.rs"] mod words;
#[path="local_field_config_scope.rs"] mod version;
use version::{field_kind,FieldKind,FieldScope};
use words::{bad as private,local_name as name,local_literal};
const ROW_TAGS:[&str;11]=["h1","h2","h3","h4","h5","h6","p","span","strong","time","td"];
fn selector(s:&str,tag:&[&str])->bool{
 let Some((a,b))=s.split_once('.')else{return false};
 !private(s)&&tag.contains(&a)&&!b.is_empty()&&b.len()<=33&&b.bytes().next().is_some_and(|x|x.is_ascii_alphabetic()||x==b'_')&&b.bytes().all(|x|x.is_ascii_alphanumeric()||x==b'_'||x==b'-')
}
fn exact_row_selector(s:&str)->bool{
 if meta_private(s){return false}
 let Some((tag,rest))=s.split_once("[class=\"")else{return false};
 let Some(token)=rest.strip_suffix("\"]")else{return false};
 ROW_TAGS.contains(&tag)&&page_token(token)
}
fn row_td(s:&str)->bool{s.starts_with("td.")||s.starts_with("td[class=\"")}
fn page_token(s:&str)->bool{
 let b=s.as_bytes();
 !b.is_empty()&&b.len()<=33&&(b[0].is_ascii_alphabetic()||b[0]==b'_')&&b[1..].iter().all(|x|x.is_ascii_alphanumeric()||*x==b'_'||*x==b'-')
}
fn page_selector(s:&str)->bool{
 if private(s){return false}
 let Some(rest)=["h1","h2","h3","h4","h5","h6","p","span","strong","time"].iter().find_map(|t|s.strip_prefix(t))else{return false};
 if let Some(v)=rest.strip_prefix('.').or_else(||rest.strip_prefix('#')){return page_token(v)}
 if let Some(v)=rest.strip_prefix("[id=\"").and_then(|v|v.strip_suffix("\"]")).or_else(||rest.strip_prefix("[class=\"").and_then(|v|v.strip_suffix("\"]"))){return page_token(v)}
 false
}
fn literal(s:&Value)->bool{s.as_str().is_some_and(local_literal)}
fn meta_private(s:&str)->bool{
 let low=s.to_ascii_lowercase();
 private(s)||low.contains("authorization")||low.contains("authorisation")
}
fn meta_name(s:&str)->bool{
 let n=s.chars().count();
 n>=1&&n<=48&&!s.starts_with(' ')&&!s.ends_with(' ')
  &&s.chars().all(|c|c.is_ascii_alphanumeric()||('\u{3400}'..='\u{9fff}').contains(&c)||matches!(c,' '|'_'|'.'|'-'))
  &&!meta_private(s)
  &&!["constructor","prototype","__proto__"].iter().any(|w|s.eq_ignore_ascii_case(w))
}
fn cleaner(op:&Value)->bool{
 match op.get("type").and_then(Value::as_str){
  Some("Trim"|"HtmlDecode")=>keys(op,&["type"]),
  Some("Replace")=>keys(op,&["type","find","replace"])&&literal(&op["find"])&&op["find"].as_str().is_some_and(|s|!s.is_empty())&&literal(&op["replace"]),
  Some("AddPrefix")=>keys(op,&["type","prefix"])&&literal(&op["prefix"]),
  Some("AddSuffix")=>keys(op,&["type","suffix"])&&literal(&op["suffix"]),
  _=>false
 }
}
pub fn canonical_local(raw:&str)->Result<Vec<u8>>{
 require(raw.len()<=131072)?;
 let v:Value=serde_json::from_str(raw).map_err(|_|deny())?;
 require(keys(&v,&["format","list","fields"]))?;
 let format=v["format"].as_str().ok_or_else(deny)?;
 require(matches!(format,"opensilk.local-field-config.v1"|"opensilk.local-field-config.v2"|"opensilk.local-field-config.v3"))?;
 let list=v["list"].as_str().ok_or_else(deny)?;
 require(selector(list,&["article","section","div","li","tr"]))?;
 let fields=v["fields"].as_array().ok_or_else(deny)?;require((1..=12).contains(&fields.len()))?;
 let mut seen=HashSet::new();
 let mut has_meta=false;
 let mut hrefs=0usize;
 let v1=format=="opensilk.local-field-config.v1";
 for f in fields{
  match field_kind(format,f).ok_or_else(deny)?{
   FieldKind::Text(scope)=>{
    let n=f["name"].as_str().ok_or_else(deny)?;let s=f["selector"].as_str().ok_or_else(deny)?;
    let page=scope==FieldScope::Page;
    let row_ok=selector(s,&ROW_TAGS)||(!v1&&exact_row_selector(s));
    require(name(n)&&seen.insert(n)&&if page{page_selector(s)}else{row_ok&&list.starts_with("tr.")==row_td(s)})?;
    let ops=f["cleaners"].as_array().ok_or_else(deny)?;
    require(ops.len()<=8&&ops.iter().all(cleaner))?;
    if let Some(m)=f.get("missing"){require(matches!(m.as_str(),Some("未提供"|"—")))?;}
   }
   FieldKind::Href=>{
    has_meta=true;hrefs+=1;require(hrefs<=1)?;
    let n=f["name"].as_str().ok_or_else(deny)?;
    let s=f["selector"].as_str().ok_or_else(deny)?;
    require(meta_name(n)&&seen.insert(n)&&selector(s,&["a"])&&!meta_private(s))?;
   }
   FieldKind::PageUrl|FieldKind::PageTitle|FieldKind::RunTime=>{
    has_meta=true;
    let n=f["name"].as_str().ok_or_else(deny)?;
    require(meta_name(n)&&seen.insert(n))?;
   }
   FieldKind::Fixed=>{
    has_meta=true;
    let n=f["name"].as_str().ok_or_else(deny)?;
    let lit=f["literal"].as_str().ok_or_else(deny)?;
    require(meta_name(n)&&seen.insert(n)&&local_literal(lit))?;
   }
  }
 }
 if format=="opensilk.local-field-config.v3"{require(has_meta)?;}
 serde_json::to_vec_pretty(&v).map_err(|_|deny())
}
#[cfg(test)]
mod tests{
 use super::*;
 use serde_json::json;
 fn ok(v:Value)->bool{canonical_local(&v.to_string()).is_ok()}
 fn row_v2(selector:&str)->Value{json!({"format":"opensilk.local-field-config.v2","list":"article.entry","fields":[{"name":"标题","selector":selector,"cleaners":[],"scope":"row"}]})}
 fn row_v3(selector:&str)->Value{json!({"format":"opensilk.local-field-config.v3","list":"article.entry","fields":[{"name":"标题","kind":"text","selector":selector,"cleaners":[],"scope":"row"},{"name":"页面网址","kind":"page-url"}]})}
 fn row_v1(selector:&str)->Value{json!({"format":"opensilk.local-field-config.v1","list":"article.entry","fields":[{"name":"标题","selector":selector,"cleaners":[]}]})}
 #[test]
 fn r117_row_exact_class_v2_v3_only_and_old_v1_unchanged(){
  for tag in ["h1","h2","h3","h4","h5","h6","p","span","strong","time"]{
   let s=format!("{tag}[class=\"title\"]");
   assert!(ok(row_v2(&s)),"V2 row exact {s}");
   assert!(ok(row_v3(&s)),"V3 row exact {s}");
   assert!(!ok(row_v1(&s)),"V1 must reject exact row {s}");
  }
  let td=json!({"format":"opensilk.local-field-config.v2","list":"tr.rows","fields":[{"name":"单元格","selector":"td[class=\"cell\"]","cleaners":[],"scope":"row"}]});
  assert!(ok(td.clone()),"td exact row with tr list");
  let mut bad_td=td;bad_td["list"]=json!("article.entry");assert!(!ok(bad_td),"td exact requires tr list");
  assert!(ok(row_v2("h2[class=\"_x-1\"]")));
  assert!(ok(row_v2(&format!("h2[class=\"{}\"]","a".repeat(33)))));
  assert!(!ok(row_v2(&format!("h2[class=\"{}\"]","a".repeat(34)))));
  // V1 keeps the original tag.class whitelist, and V2/V3 keep all ordinary class shapes.
  assert!(ok(row_v1("h2.title")));
  assert!(ok(row_v2("h2.title")));
  assert!(ok(row_v3("h2.title")));
  // Stricter proof-sensitive words constrain only the new exact row shape; old tag.class stays compatible.
  assert!(ok(row_v1("h2.authorization")));
  assert!(ok(row_v2("h2.authorization")));
  assert!(ok(row_v3("h2.authorization")));
  let mixed=row_v2("h2[class=\"title\"]");
  let mut with_clean=mixed.clone();with_clean["fields"][0]["cleaners"]=json!([{"type":"Trim"}]);
  with_clean["fields"][0]["missing"]=json!("未提供");assert!(ok(with_clean),"exact row keeps cleaners/missing");
  let mut v3_no_meta=row_v3("h2[class=\"title\"]");v3_no_meta["fields"]=json!([{"name":"标题","kind":"text","selector":"h2[class=\"title\"]","cleaners":[],"scope":"row"}]);
  assert!(!ok(v3_no_meta),"all-text V3 remains rejected");
 }
 #[test]
 fn r117_row_exact_rejects_multiclass_id_complex_nested_and_private_values(){
  let bad=[
   "h2[class=\"title extra\"]","h2[class=\" title\"]","h2[class=\"title \"]","h2[class=\"\"]","h2[class=\"title\" ]","h2[ class=\"title\"]",
   "h2[id=\"title\"]","h2#title","h2[class=\"title\"][id=\"x\"]","h2[class=\"title\"].x","h2.title[class=\"title\"]",
   "h2[class=\"title\"] span","article.entry h2[class=\"title\"]","article.entry > h2[class=\"title\"]","h2[class=\"title\"], p[class=\"x\"]",
   ".//h2[@class=\"title\"]","//h2[@class=\"title\"]","h2[class=\"title\"]::text","h2[class=\"title\"] ",
   "H2[class=\"title\"]","h2[class='title']","h2[class=title]","h2[class=\"title\" i]","h2[class~=\"title\"]",
   "a[class=\"title\"]","div[class=\"title\"]","main[class=\"title\"]","title[class=\"title\"]","label[class=\"title\"]",
   "td[class=\"cell\"]","h2[class=\"password\"]","h2[class=\"account\"]","span[class=\"api-key\"]","p[class=\"secret\"]","time[class=\"session\"]",
   "h2[class=\"authorization\"]","p[class=\"authorisation\"]",
   "h2[class=\"验证码\"]","h2[class=\"1title\"]","h2[class=\"title\"","h2[class=\"title\"]x","h2[class=\"title.title\"]",
  ];
  for s in bad{
   let cfg=if s=="td[class=\"cell\"]"{
    let mut v=row_v2(s);v["list"]=json!("article.entry");v
   }else{row_v2(s)};
   assert!(!ok(cfg),"accepted bad row exact {s}");
   assert!(!ok(row_v3(s)),"V3 accepted bad row exact {s}");
  }
  let mut extra=row_v2("h2[class=\"title\"]");extra["fields"][0]["id"]=json!("nope");assert!(!ok(extra));
 }
}