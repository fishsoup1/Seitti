//! Expand one literal filename variable; no expressions, URL decoding or fallback source.
use serde_json::Value;
use std::collections::HashSet;
fn atom(s:&str)->bool{!s.is_empty()&&s.bytes().all(|c|c.is_ascii_alphanumeric()||matches!(c,b'-'|b'_'))}
pub fn paths(v:&Value)->Option<Vec<String>>{
 let m=v.as_object()?;if m.len()!=2{return None}let p=m.get("pattern")?.as_str()?;let vals=m.get("values")?.as_array()?;
 if p.len()>128||!p.starts_with('/')||vals.is_empty()||vals.len()>30{return None}
 let (dir,file)=p.rsplit_once('/')?;if !dir.is_empty()&&!dir[1..].split('/').all(atom){return None}
 let name=file.strip_prefix('{')?.strip_suffix("}.html")?;if name.len()>24||!name.as_bytes().first()?.is_ascii_alphabetic()||!name.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'){return None}
 let mut seen=HashSet::new();vals.iter().map(|v|{let x=v.as_str()?;if x.len()>48||!atom(x)||!seen.insert(x){return None}let path=format!("{dir}/{x}.html");(path.len()<=160).then_some(path)}).collect()
}
pub fn stored(root:&Value,urls:&[String])->bool{
 let Some(v)=root.get("ordinaryUrlVariable")else{return true};
 let Some(u)=root["url"].as_str()else{return false};let Some((port,_))=u.strip_prefix("http://127.0.0.1:").and_then(|s|s.split_once('/'))else{return false};
 if !port.parse::<u16>().is_ok_and(|n|n>=49152&&n.to_string()==port)||root.get("useLoopUrl").is_some()||root.get("jsonApi").is_some()||!urls.iter().any(|x|x==u){return false}
 let Some(ch)=root["children"].as_array()else{return false};if ch.len()!=1||ch[0]["loopType"]!="VariableItemList"{return false}
 let origin=format!("http://127.0.0.1:{port}");
 paths(v).is_some_and(|ps|ps.iter().all(|path|urls.contains(&format!("{origin}{path}"))))
}
