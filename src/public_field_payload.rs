use serde_json::{Value,json};use std::collections::HashSet;
type Result<T>=std::result::Result<T,String>;
fn allow(value: bool) -> Result<()> {
    if value {
        Ok(())
    } else {
        Err("仅支持不含网址、示例和执行配置的公开字段模板。".into())
    }
}
fn sensitive(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    [
        "credential",
        "password",
        "token",
        "cookie",
        "secret",
        "sessionid",
        "api_key",
        "apikey",
        "验证码",
        "密钥",
        "密码",
        "口令",
    ]
    .iter()
    .any(|word| lower.contains(word))
}
fn v2_selector(css:&str)->bool {
    if css.is_empty()||css.len()>120||css.trim()!=css||!css.is_ascii(){return false}
    let simple=|s:&str|{let at=s.bytes().position(|b|b==b'.'||b==b'#').unwrap_or(s.len());let (tag,rest)=s.split_at(at);if !tag.is_empty()&&!matches!(tag,"a"|"article"|"main"|"nav"|"section"|"ul"|"ol"|"li"|"table"|"tbody"|"tr"|"td"|"p"|"div"|"span"|"h1"|"h2"|"h3"|"h4"|"h5"|"h6"|"strong"|"time"){return false}if rest.is_empty(){return !tag.is_empty()}let sym=&rest[1..];!sym.is_empty()&&sym.len()<=33&&sym.bytes().next().is_some_and(|b|b.is_ascii_alphabetic()||b==b'_')&&sym.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-'))};
    if css.bytes().any(|b|b.is_ascii_whitespace()&&b!=b' '){return false}
    let parts:Vec<_>=css.split_ascii_whitespace().collect();let mut tags=0;let mut was_tag=false;for s in parts{if s==">"{if !was_tag{return false}was_tag=false}else{if !simple(s){return false}tags+=1;was_tag=true}}was_tag&&tags<=4
}
pub fn canonical(raw: &str) -> Result<Vec<u8>> {
    allow(raw.len() <= 131072)?;
    let p: Value = serde_json::from_str(raw).map_err(|_| "无法读取字段模板 JSON")?;
    if p.get("format").and_then(Value::as_str)==Some("opensilk.public-fields.v2") {
        let fs=p.get("fields").and_then(Value::as_array).ok_or("缺少字段")?;
        allow(p.as_object().is_some_and(|o|o.len()==2) && (1..=64).contains(&fs.len()))?;
        let mut hints=Vec::with_capacity(fs.len());let mut result=Vec::with_capacity(fs.len());
        for (i,f) in fs.iter().enumerate(){
            allow(f.get("selector").and_then(Value::as_str).is_some_and(v2_selector))?;
            let arr=f.get("cleaners").and_then(Value::as_array).ok_or("缺少无参数清洗标签")?;
            allow(f.as_object().is_some_and(|o|o.len()==4) && arr.len()<=20 && arr.iter().all(|x|matches!(x.as_str(),Some("Trim"|"HtmlDecode"))) && (arr.is_empty()||f["kind"]=="ExtractText"))?;
            hints.push(json!({"key":format!("f{}",i+1),"label":f["name"],"placeholder":f["kind"],"defaultValue":f["selector"]}));
            result.push(json!({"name":f["name"],"kind":f["kind"],"selector":f["selector"],"cleaners":arr}));
        }
        // Reuse the exact data-only V1 field validator. Its format is a fixed constant, so this can recurse only once.
        let v1=json!({"format":"opensilk.template.v1","exportedAt":"2000-01-01T00:00:00.000Z","template":{
            "id":"opensilk-public-fields-v1","name":"公开字段模板","category":"接口与结构化","tags":[],"desc":"","engineHint":"auto","uses":0,"favorite":false,"updatedAt":"","sampleUrl":"","paramHints":hints,"previewColumns":[],"previewRows":[],"usageSteps":[],"cautionNotes":[]}});
        canonical(&v1.to_string())?;let clean=json!({"format":"opensilk.public-fields.v2","fields":result});allow(p==clean)?;
        return serde_json::to_vec_pretty(&clean).map_err(|e|e.to_string())
    }
    let stamp = p["exportedAt"].as_str().ok_or("缺少导出时间")?;
    allow(
        stamp.len() == 24
            && stamp
                .bytes()
                .zip(b"0000-00-00T00:00:00.000Z")
                .all(|(b, pat)| {
                    if *pat == b'0' {
                        b.is_ascii_digit()
                    } else {
                        b == *pat
                    }
                }),
    )?;
    let cols = p["template"]["paramHints"].as_array().ok_or("缺少字段")?;
    allow((1..=64).contains(&cols.len()))?;
    let mut seen = HashSet::new();
    let mut fields = vec![];
    for (i, c) in cols.iter().enumerate() {
        let name = c["label"].as_str().ok_or("字段名无效")?;
        let ty = c["placeholder"].as_str().ok_or("字段类型无效")?;
        let css = c["defaultValue"].as_str().ok_or("CSS 定位无效")?;
        allow(
            name.chars().count() <= 48
                && !name.trim().is_empty()
                && name
                    .chars()
                    .all(|v| v.is_alphanumeric() || " _.-".contains(v))
                && !sensitive(name)
                && seen.insert(name),
        )?;
        allow(matches!(ty, "ExtractText" | "ExtractHref" | "ExtractSrc"))?;
        allow(
            !css.trim().is_empty()
                && css.len() <= 220
                && css
                    .bytes()
                    .all(|v| v.is_ascii_alphanumeric() || b"-_.#:() >".contains(&v))
                && !sensitive(css),
        )?;
        fields.push(
            json!({"key":format!("f{}",i+1),"label":name,"placeholder":ty,"defaultValue":css}),
        );
    }
    let clean = json!({"format":"opensilk.template.v1","exportedAt":stamp,"template":{
        "id":"opensilk-public-fields-v1","name":"公开字段模板","category":"接口与结构化","tags":[],"desc":"","engineHint":"auto","uses":0,
        "favorite":false,"updatedAt":"","sampleUrl":"","paramHints":fields,"previewColumns":[],"previewRows":[],"usageSteps":[],"cautionNotes":[]}});
    allow(p == clean)?;
    serde_json::to_vec_pretty(&clean).map_err(|e| e.to_string())
}
