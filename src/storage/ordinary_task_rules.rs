//! Update only the stored ordinary workflow and its derived columns; compare the opening rule atomically.
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
#[path="../ordinary_url_variable.rs"] mod url_variable;
fn keys(v: &Value, ks: &str) -> bool {
    v.as_object().is_some_and(|o| {
        o.keys()
            .all(|k| ks.split_ascii_whitespace().any(|p| p == k))
    })
}
fn label(v: &Value) -> Result<String, String> {
    let s = v
        .as_str()
        .filter(|s| {
            !s.trim().is_empty() && s.chars().count() <= 120 && !s.chars().any(char::is_control)
        })
        .ok_or("invalid-rule-columns")?;
    Ok(s.to_owned())
}
fn safe_text(v: &Value, max: usize, allow_empty: bool) -> bool {
    v.as_str().is_some_and(|s| {
        s.chars().count() <= max
            && !s.chars().any(char::is_control)
            && (allow_empty || !s.trim().is_empty())
    })
}
fn safe_id(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 64
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}
fn num_in(v: &Value, lo: f64, hi: f64) -> bool {
    v.as_f64().is_some_and(|n| n.is_finite() && n >= lo && n <= hi)
}
fn int_in(v: &Value, lo: i64, hi: i64) -> bool {
    v.as_i64().is_some_and(|n| n >= lo && n <= hi)
}
fn sensitive_name(s: &str) -> bool {
    let l = s.to_ascii_lowercase();
    ["password", "credential", "cookie", "sessionid", "token", "secret", "验证码", "密码", "密钥"]
        .iter()
        .any(|w| l.contains(w))
}
fn field_label(v: &Value) -> Result<String, String> {
    let s = label(v)?;
    if sensitive_name(&s) {
        return Err("unsupported-ordinary-rule".into());
    }
    Ok(s)
}
fn suspicious_key(k: &str) -> bool {
    let norm: String = k
        .chars()
        .filter(|c| *c != '_' && *c != '-')
        .flat_map(char::to_lowercase)
        .collect();
    matches!(
        norm.as_str(),
        "cookie"
            | "cookies"
            | "cookiejar"
            | "authorization"
            | "proxyauthorization"
            | "password"
            | "passwd"
            | "token"
            | "accesstoken"
            | "refreshtoken"
            | "secret"
            | "apikey"
            | "accesskey"
            | "sessionid"
            | "xapikey"
            | "sig"
            | "signature"
            | "auth"
            | "credentials"
            | "headers"
            | "httpheaders"
            | "proxy"
            | "session"
            | "sessions"
            | "storage"
            | "storagestate"
            | "localstorage"
            | "rows"
            | "row"
            | "rowdata"
            | "records"
            | "results"
            | "dataset"
            | "datasets"
            | "items"
            | "data"
    )
}
fn reserved_key(k: &str) -> bool {
    matches!(k, "__proto__" | "constructor" | "prototype")
}
fn embedded_url_ok(s: &str) -> bool {
    if !(s.starts_with("http://") || s.starts_with("https://")) {
        return true;
    }
    if s.len() > 4096 || s.chars().any(|c| c.is_whitespace() || c.is_control()) || s.contains('#') {
        return false;
    }
    let (_, rest) = s.split_once("://").unwrap_or(("", ""));
    let auth = rest.split(['/', '?']).next().unwrap_or("");
    if auth.is_empty() || auth.contains('@') {
        return false;
    }
    if let Some((_, query)) = s.split_once('?') {
        for pair in query.split('&') {
            let key = pair.split('=').next().unwrap_or("");
            if suspicious_key(key) {
                return false;
            }
        }
    }
    true
}
fn reject_sensitive(v: &Value, depth: usize) -> Result<(), String> {
    if depth > 64 {
        return Err("unsupported-ordinary-rule".into());
    }
    match v {
        Value::Object(map) => {
            for (k, val) in map {
                if reserved_key(k) || suspicious_key(k) {
                    return Err("unsupported-ordinary-rule".into());
                }
                reject_sensitive(val, depth + 1)?;
            }
        }
        Value::Array(items) => {
            for item in items {
                reject_sensitive(item, depth + 1)?;
            }
        }
        Value::String(s) if !embedded_url_ok(s) => {
            return Err("unsupported-ordinary-rule".into());
        }
        _ => {}
    }
    Ok(())
}
fn cleaners(v: &Value) -> bool {
    v.as_array().is_some_and(|a| {
        a.len() <= 20
            && a.iter().all(|c| match c["type"].as_str() {
                Some("Trim" | "HtmlDecode") => keys(c, "type"),
                Some("Replace") => {
                    keys(c, "type find replace")
                        && c.get("find")
                            .is_none_or(|x| safe_text(x, 256, true))
                        && c.get("replace")
                            .is_none_or(|x| safe_text(x, 256, true))
                }
                Some("AddPrefix") => {
                    keys(c, "type prefix")
                        && c.get("prefix").is_none_or(|x| safe_text(x, 256, true))
                }
                Some("AddSuffix") => {
                    keys(c, "type suffix")
                        && c.get("suffix").is_none_or(|x| safe_text(x, 256, true))
                }
                _ => false,
            })
    })
}
fn triggers(v: &Value) -> bool {
    let Some(rules) = v.as_array() else {
        return false;
    };
    if rules.len() > 12 {
        return false;
    }
    for r in rules {
        if !keys(r, "id name enabled priority action loopLevel groups")
            || !matches!(
                r["action"].as_str(),
                Some("NotSave" | "BreakLoop" | "EndWorkflow")
            )
            || r.get("id").is_some_and(|x| !safe_text(x, 64, false))
            || r.get("name").is_some_and(|x| !safe_text(x, 120, false))
            || r.get("enabled").is_some_and(|x| !x.is_boolean())
            || r.get("priority").is_some_and(|x| !int_in(x, -10000, 10000))
            || r.get("loopLevel").is_some_and(|x| !int_in(x, 0, 8))
        {
            return false;
        }
        let Some(groups) = r["groups"].as_array() else {
            return false;
        };
        if groups.is_empty() || groups.len() > 8 {
            return false;
        }
        for g in groups {
            if !keys(g, "conditions") {
                return false;
            }
            let Some(cs) = g["conditions"].as_array() else {
                return false;
            };
            if cs.is_empty() || cs.len() > 8 {
                return false;
            }
            if cs.iter().any(|z| {
                !keys(z, "field op value cleaners dateTimeType")
                    || z.get("field").is_some_and(|x| !safe_text(x, 120, false))
                    || z.get("op").is_some_and(|x| !safe_text(x, 64, false))
                    || z.get("value").is_some_and(|x| !safe_text(x, 120, true))
                    || z.get("dateTimeType").is_some_and(|x| {
                        !matches!(
                            x.as_str(),
                            Some("Custom" | "CurrentTime" | "ZeroPoint")
                        )
                    })
                    || z.get("cleaners").is_some_and(|c| !cleaners(c))
            }) {
                return false;
            }
        }
    }
    true
}
fn locator_ok(v: &Value) -> bool {
    keys(v, "kind value")
        && matches!(v["kind"].as_str(), Some("css" | "xpath"))
        && safe_text(&v["value"], 500, false)
}
fn retry_ok(v: &Value) -> bool {
    keys(
        v,
        "maxRetry intervalSec conditionText retryConditions retryOnEmpty",
    ) && v.get("maxRetry").is_none_or(|x| !int_in(x, 0, 50))
        && v.get("intervalSec").is_none_or(|x| !num_in(x, 0.0, 3600.0))
        && v
            .get("conditionText")
            .is_none_or(|x| !safe_text(x, 240, true))
        && v.get("retryConditions").is_none_or(|x| {
            !x.as_array().is_some_and(|a| {
                a.len() <= 16 && a.iter().all(|s| safe_text(s, 240, true))
            })
        })
        && v.get("retryOnEmpty").is_none_or(|x| !x.is_boolean())
}
fn common_ok(n: &Value) -> bool {
    n.get("id").is_none_or(safe_id)
        && n.get("name").is_none_or(|x| safe_text(x, 120, false))
        && n.get("waitBeforeSec").is_none_or(|x| num_in(x, 0.0, 600.0))
        && n.get("retry").is_none_or(retry_ok)
}
fn viewport_ok(v: &Value) -> bool {
    keys(
        v,
        "container motion maxSteps intervalMs timeoutMs stopUnchanged stopMarker",
    ) && v
        .get("container")
        .is_none_or(|x| safe_text(x, 64, false))
        && matches!(v["motion"].as_str(), Some("screen" | "bottom"))
        && int_in(&v["maxSteps"], 1, 50)
        && int_in(&v["intervalMs"], 30, 3000)
        && int_in(&v["timeoutMs"], 300, 30000)
        && v["stopUnchanged"].is_boolean()
        && safe_text(&v["stopMarker"], 64, true)
}
fn preview_dedup_ok(v: &Value) -> bool {
    keys(v, "fieldIds")
        && v["fieldIds"].as_array().is_some_and(|a| {
            a.len() <= 128 && a.iter().all(|x| safe_text(x, 64, false))
        })
}
// Editor-only local HTML scroll review settings (web/flow-workbench/ordinary-scroll.ts
// checkedScrollPlan). Pure bounded data only; never projected into executable rules.
fn scroll_selector(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        let b = s.as_bytes();
        b.len() >= 2
            && b.len() <= 65
            && (b[0] == b'#' || b[0] == b'.')
            && (b[1].is_ascii_alphabetic() || b[1] == b'_')
            && b[2..]
                .iter()
                .all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
    })
}
fn scroll_node_ids(n: &Value, ids: &mut Vec<String>, scroll: &mut Vec<String>) {
    if let Some(id) = n["id"].as_str() {
        ids.push(id.to_owned());
        if n["type"] == "loop" && n["loopType"] == "ScrollWeb" {
            scroll.push(id.to_owned());
        }
    }
    if let Some(children) = n["children"].as_array() {
        for c in children {
            scroll_node_ids(c, ids, scroll);
        }
    }
}
fn scroll_plans_ok(d: &Value) -> bool {
    let Some(v) = d.get("localScrollReviewPlans") else {
        return true;
    };
    let Some(map) = v.as_object() else {
        return false;
    };
    if map.len() > 32 {
        return false;
    }
    let mut ids = Vec::new();
    let mut scroll = Vec::new();
    scroll_node_ids(&d["root"], &mut ids, &mut scroll);
    for (k, p) in map {
        if !safe_id(&Value::String(k.clone()))
            || reserved_key(k)
            || suspicious_key(k)
            || ids.iter().filter(|id| id.as_str() == k).count() != 1
            || !scroll.iter().any(|id| id == k)
        {
            return false;
        }
        if !keys(
            p,
            "scope container motion maxSteps intervalMs timeoutMs stopUnchanged stopMarker",
        ) || !p.as_object().is_some_and(|o| o.len() == 8)
        {
            return false;
        }
        let scope = p["scope"].as_str();
        if !matches!(scope, Some("page" | "element"))
            || !matches!(p["motion"].as_str(), Some("bottom" | "screen"))
            || !int_in(&p["maxSteps"], 1, 50)
            || !int_in(&p["intervalMs"], 30, 3000)
            || !int_in(&p["timeoutMs"], 50, 30000)
            || !p["stopUnchanged"].is_boolean()
        {
            return false;
        }
        if scope == Some("element") {
            if !scroll_selector(&p["container"]) {
                return false;
            }
        } else if p["container"].as_str() != Some("") {
            return false;
        }
        if !(p["stopMarker"].as_str() == Some("") || scroll_selector(&p["stopMarker"])) {
            return false;
        }
    }
    true
}
fn fixed_path(v: &str) -> bool {
    let lower=v.to_ascii_lowercase();
    let terms=["credential","password","passwd","username","session","token","secret","account","cookie","authorization","authorisation","apikey","api-key","api_key","privatekey","private-key","private_key"];
    if v.len()>160 || !v.starts_with('/') || terms.iter().any(|t| lower.contains(t)) {return false;}
    let Some(stem)=v[1..].strip_suffix(".html") else{return false;};
    stem.split('/').all(|p| !p.is_empty() && p.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-'))
}
fn fixed_pager_shape(n:&Value)->bool {
    let Some(paths)=n.get("ordinaryApprovedPagerPaths").and_then(Value::as_array) else{return false;};
    let Some(cap)=n["maxIterations"].as_u64() else{return false;};
    n["loopType"]=="FixedItem" && n["paginationMode"]=="fixed" && (2..=30).contains(&cap)
        && paths.len()==cap as usize && paths.get(1)==n.get("ordinaryDeclaredTarget")
        && paths.iter().enumerate().all(|(i,p)|p.as_str().is_some_and(fixed_path)&&!paths[..i].contains(p))
}
fn fixed_pager_source(root:&Value)->bool {
    let Some(children)=root["children"].as_array() else{return true;};
    if !children.iter().any(|n|n.get("ordinaryApprovedPagerPaths").is_some()){return true;}
    if children.len()!=1{return false;}
    let Some(paths)=children[0].get("ordinaryApprovedPagerPaths") else{return false;};
    let Some(url)=root["url"].as_str().and_then(|s|s.strip_prefix("http://127.0.0.1:")) else{return false;};
    let Some((port,tail))=url.split_once('/') else{return false;};
    port.parse::<u16>().is_ok_and(|n|n>=49152 && n.to_string()==port)
        && paths.as_array().and_then(|x|x.first()).and_then(Value::as_str)==Some(format!("/{tail}").as_str())
}
// Phase-1 scope for ordinaryWaitAfterSec: strict canonical high-loopback fixed HTML,
// explicit single root -> VariableItemList -> extract_data with 1-12 plain text fields.
fn wait_after_fixed_source(url:&str)->Option<&str>{
    let (port,tail)=url.strip_prefix("http://127.0.0.1:")?.split_once('/')?;
    (port.len()==5&&port.parse::<u16>().is_ok_and(|p|p>=49152&&p.to_string()==port)&&fixed_path(&format!("/{tail}"))).then_some(port)
}
fn wait_after_anchor_selector(v:&Value)->Option<String> {
    let raw=v["value"].as_str()?;
    let cls=match v["kind"].as_str()? {
        "css"=>raw.strip_prefix("a.")?,
        "xpath"=>raw.strip_prefix("//a[contains(concat(' ', normalize-space(@class), ' '), ' ")?.strip_suffix(" ')]")?,
        _=>return None,
    };
    let bytes=cls.as_bytes();
    if !(1..=33).contains(&bytes.len())
        || !(bytes[0].is_ascii_alphabetic()||bytes[0]==b'_')
        || !bytes.iter().all(|b|b.is_ascii_alphanumeric()||*b==b'_'||*b==b'-')
    {
        return None;
    }
    let selector=format!("a.{cls}");
    let lower=selector.to_ascii_lowercase();
    let terms=["credential","password","passwd","username","session","token","secret","account","cookie","authorization","authorisation","apikey","api-key","api_key","privatekey","private-key","private_key"];
    if terms.iter().any(|t|lower.contains(t)) {return None;}
    Some(selector)
}
fn wait_after_list(list:&Value)->bool {
    let Some(lchildren)=list["children"].as_array().filter(|a|a.len()==1) else{return false;};
    let Some(extract)=lchildren.first() else{return false;};
    list["type"]=="loop"
        && list["loopType"]=="VariableItemList"
        && list.get("paginationMode").is_none()
        && list.get("ordinaryDeclaredTarget").is_none()
        && list.get("ordinaryApprovedPagerPaths").is_none()
        && list.get("ordinaryPageExit").is_none()
        && list.get("dedupOnScroll")!=Some(&Value::Bool(true))
        && extract["type"]=="extract_data"
        && extract["fields"].as_array().is_some_and(|fs|{
            (1..=12).contains(&fs.len())&&fs.iter().all(|f|{
                f.get("extractType").and_then(Value::as_str)==Some("ExtractText")
                    &&f.get("attributeName").is_none()
                    &&f.get("fixedValue").is_none()
            })
        })
}
fn wait_after_pager(list:&Value)->bool {
    if !(list["type"]=="loop" && fixed_pager_shape(list)) {return false;}
    let Some(selector)=wait_after_anchor_selector(&list["locator"]) else{return false;};
    let Some(children)=list["children"].as_array().filter(|a|a.len()==2) else{return false;};
    let (Some(inner),Some(click))=(children.first(),children.get(1)) else{return false;};
    wait_after_list(inner)
        && click["type"]=="click"
        && click.get("useLoopItem")==Some(&Value::Bool(true))
        && click.get("ajaxLoad")!=Some(&Value::Bool(true))
        && click.get("locator").and_then(wait_after_anchor_selector).is_some_and(|s|s==selector)
        && list.get("dedupOnScroll")!=Some(&Value::Bool(true))
}
fn wait_after_scope(d:&Value)->bool {
    let root=&d["root"];
    let Some(children)=root["children"].as_array().filter(|a|a.len()==1) else{return false;};
    let Some(list)=children.first() else{return false;};
    (wait_after_list(list)||wait_after_pager(list))
        && root["url"].as_str().and_then(wait_after_fixed_source).is_some()
        && d.get("ordinaryViewport").is_none()
        && root.get("jsonApi").is_none()
        && root.get("ordinaryPublisherRetry").is_none()
        && root.get("ordinaryUrlVariable").is_none()
}
fn wait_after_urls(root:&Value,urls:&[String])->bool {
    let Some(root_url)=root["url"].as_str() else{return false;};
    let Some(port)=wait_after_fixed_source(root_url) else{return false;};
    let pager=root["children"].as_array().and_then(|a|{
        let [list]=a.as_slice() else{return None;};
        Some(wait_after_pager(list))
    }).unwrap_or(false);
    if pager {return urls.len()==1&&urls.first().is_some_and(|u|u==root_url);}
    (1..=30).contains(&urls.len())
        &&urls.iter().enumerate().all(|(i,u)|wait_after_fixed_source(u)==Some(port)&&!urls[..i].contains(u))
        &&urls.iter().any(|u|u==root_url)
}

fn walk(n: &Value, depth: usize, out: &mut Vec<String>, count: &mut usize) -> Result<(), String> {
    *count += 1;
    if depth > 6 || *count > 128 {
        return Err("rule-too-large".into());
    }
    if !common_ok(n) {
        return Err("unsupported-ordinary-rule".into());
    }
    match n["type"].as_str() {
        Some("navigate")
            if depth == 0
                && keys(
                    n,
                    "id type name url timeoutSec blockPopup children waitBeforeSec ordinaryWaitAfterSec useLoopUrl ordinaryPublisherRetry ordinaryUrlVariable jsonApi",
                ) =>
        {
            if !n.get("url").is_some_and(|u| {
                safe_text(u, 4096, false)
                    && !u.as_str().unwrap_or("").chars().any(char::is_whitespace)
            }) || n.get("timeoutSec").is_some_and(|x| !num_in(x, 0.3, 3600.0))
                || n.get("blockPopup").is_some_and(|x| !x.is_boolean())
                || n.get("useLoopUrl").is_some_and(|x| !x.is_boolean())
                || n.get("ordinaryPublisherRetry")
                    .is_some_and(|x| x != &Value::Bool(true))
                || n.get("ordinaryUrlVariable")
                    .is_some_and(|x| url_variable::paths(x).is_none())
                || n.get("ordinaryWaitAfterSec").is_some_and(|x| !int_in(x, 1, 600))
            {
                return Err("unsupported-ordinary-rule".into());
            }
            if let Some(j) = n.get("jsonApi") {
                if !keys(j, "enabled itemsPath publicFields")
                    || j["enabled"] != true
                    || !safe_text(&j["itemsPath"], 300, false)
                {
                    return Err("unsupported-ordinary-rule".into());
                }
                let fs = j["publicFields"].as_array().ok_or("invalid-rule-columns")?;
                if fs.len() > 12 {
                    return Err("invalid-rule-columns".into());
                }
                for f in fs {
                    if !keys(f, "name path")
                        || !safe_text(&f["path"], 300, false)
                    {
                        return Err("invalid-rule-columns".into());
                    }
                    out.push(field_label(&f["name"])?)
                }
            }
        }
        Some("loop")
            if depth > 0
                && keys(
                    n,
                    "id type name loopType locator maxIterations children dedupOnScroll paginationMode ordinaryDeclaredTarget ordinaryApprovedPagerPaths ordinaryPageExit intervalMs waitBeforeSec",
                ) =>
        {
            if !safe_text(&n["loopType"], 64, false)
                || n.get("locator").is_some_and(|x| !locator_ok(x))
                || n.get("maxIterations")
                    .is_some_and(|x| !num_in(x, 1.0, 250.0))
                || n.get("dedupOnScroll").is_some_and(|x| !x.is_boolean())
                || n.get("paginationMode")
                    .is_some_and(|x| !matches!(x.as_str(), Some("smart" | "fixed")))
                || n.get("intervalMs")
                    .is_some_and(|x| !num_in(x, 0.0, 600000.0))
                || n.get("ordinaryDeclaredTarget")
                    .is_some_and(|x| !safe_text(x, 500, false))
                || n.get("ordinaryApprovedPagerPaths").is_some_and(|_| depth!=1 || !fixed_pager_shape(n))
                || n.get("ordinaryPageExit").is_some_and(|x| {
                    !keys(x, "fieldId op value")
                        || !safe_text(&x["fieldId"], 64, false)
                        || !matches!(x["op"].as_str(), Some("eq" | "contains" | "empty"))
                        || !safe_text(&x["value"], 120, true)
                })
            {
                return Err("unsupported-ordinary-rule".into());
            }
        }
        Some("extract_data")
            if depth > 0
                && keys(
                    n,
                    "id type name useLoopItem fields triggers waitBeforeSec retry",
                ) =>
        {
            if n.get("useLoopItem").is_some_and(|x| !x.is_boolean())
                || !triggers(&n["triggers"])
            {
                return Err("unsupported-ordinary-rule".into());
            }
            let fs = n["fields"].as_array().ok_or("invalid-rule-columns")?;
            if fs.len() > 64 {
                return Err("invalid-rule-columns".into());
            }
            for f in fs {
                if !cleaners(&f["cleaners"])
                    || !keys(
                        f,
                        "id name extractType selectorKind useRelative relativeSelector absSelector cleaners allowDefault defaultValue attributeName fixedValue",
                    )
                    || !matches!(
                        f["extractType"].as_str(),
                        Some(
                            "ExtractText"
                                | "ExtractHref"
                                | "ExtractPageURL"
                                | "ExtractPageTitle"
                                | "GenerateCurrentDateTime"
                                | "GenerateFixedValue"
                                | "ExtractMultiLineMerge"
                        )
                    )
                    || f.get("id").is_some_and(|x| !safe_id(x))
                    || f.get("selectorKind")
                        .is_some_and(|x| !matches!(x.as_str(), Some("css" | "xpath")))
                    || f.get("useRelative").is_some_and(|x| !x.is_boolean())
                    || f.get("relativeSelector")
                        .is_some_and(|x| !safe_text(x, 500, true))
                    || f.get("absSelector").is_some_and(|x| !safe_text(x, 500, true))
                    || f.get("allowDefault").is_some_and(|x| !x.is_boolean())
                    || f.get("defaultValue")
                        .is_some_and(|x| !safe_text(x, 120, true))
                    || f.get("attributeName")
                        .is_some_and(|x| !safe_text(x, 120, true))
                    || f.get("fixedValue")
                        .is_some_and(|x| !safe_text(x, 4096, true))
                {
                    return Err("unsupported-ordinary-field".into());
                }
                if matches!(f["extractType"].as_str(),Some("ExtractPageTitle" | "GenerateCurrentDateTime")) && (f["selectorKind"]!="css" || f["useRelative"]!=false || f["relativeSelector"]!="" || f["absSelector"]!="" || f["cleaners"].as_array().is_none_or(|v|!v.is_empty()) || f.get("fixedValue").is_some() || f.get("attributeName").is_some() || f.get("allowDefault").is_some() || f.get("defaultValue").is_some()) { return Err("unsupported-ordinary-field".into()); }
                out.push(field_label(&f["name"])?)
            }
            return Ok(());
        }
        Some("click")
            if depth > 0
                && keys(
                    n,
                    "id type name useLoopItem ajaxLoad ajaxTimeoutSec locator waitBeforeSec retry",
                ) =>
        {
            if n.get("useLoopItem").is_some_and(|x| !x.is_boolean())
                || n.get("ajaxLoad").is_some_and(|x| !x.is_boolean())
                || n.get("ajaxTimeoutSec")
                    .is_some_and(|x| !num_in(x, 0.0, 3600.0))
                || n.get("locator").is_some_and(|x| !locator_ok(x))
            {
                return Err("unsupported-ordinary-rule".into());
            }
            return Ok(());
        }
        _ => return Err("unsupported-ordinary-rule".into()),
    }
    let children = n["children"].as_array().ok_or("invalid-rule-tree")?;
    if children.len() > 128 {
        return Err("rule-too-large".into());
    }
    for c in children {
        walk(c, depth + 1, out, count)?
    }
    Ok(())
}
fn cols(d: &Value) -> Result<Vec<String>, String> {
    if d["version"] != "2.0" {
        return Err("unsupported-ordinary-rule".into());
    }
    reject_sensitive(d, 0)?;
    if !keys(
        d,
        "version name enginePolicy settings root ordinaryViewport localPreviewDedup localScrollReviewPlans",
    ) || !keys(&d["settings"], "timeoutSec disableImages dedupFields")
        || !safe_text(&d["name"], 120, false)
        || !matches!(
            d["enginePolicy"].as_str(),
            Some("auto" | "scrapy" | "playwright")
        )
        || d["settings"]
            .get("timeoutSec")
            .is_some_and(|x| !num_in(x, 0.3, 3600.0))
        || d["settings"]
            .get("disableImages")
            .is_some_and(|x| !x.is_boolean())
        || d["settings"]
            .get("dedupFields")
            .is_some_and(|x| {
                !x.as_array().is_some_and(|a| {
                    a.len() <= 128 && a.iter().all(|n| field_label(n).is_ok())
                })
            })
        || d.get("ordinaryViewport")
            .is_some_and(|x| !viewport_ok(x))
        || d.get("localPreviewDedup")
            .is_some_and(|x| !preview_dedup_ok(x))
    {
        return Err("unsupported-ordinary-rule".into());
    };
    let mut out = Vec::new();
    let mut n = 0;
    walk(&d["root"], 0, &mut out, &mut n)?;
    if !scroll_plans_ok(d) {
        return Err("unsupported-ordinary-rule".into());
    }
    if !fixed_pager_source(&d["root"]) {return Err("unsupported-ordinary-rule".into());}
    if d["root"].get("ordinaryWaitAfterSec").is_some() && !wait_after_scope(d) {
        return Err("unsupported-ordinary-rule".into());
    }
    if out.len() > 128 {
        return Err("invalid-rule-columns".into());
    }
    Ok(out)
}
fn offline_static(doc: &Value) -> bool {
    fn css(s: &Value) -> bool {
        s.as_str().is_some_and(|x| {
            !x.trim().is_empty()
                && x.len() <= 240
                && x.is_ascii()
                && x.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b' ' | b'>')
                })
        })
    }
    fn check(n: &Value) -> bool {
        match n["type"].as_str() {
            Some("navigate") => {
                n.get("jsonApi").is_none()
                    && n["children"]
                        .as_array()
                        .is_some_and(|a| a.len() <= 1 && a.iter().all(check))
            }
            Some("loop") => {
                n["loopType"] == "VariableItemList"
                    && keys(&n["locator"], "kind value")
                    && n["locator"]["kind"] == "css"
                    && css(&n["locator"]["value"])
                    && n["children"]
                        .as_array()
                        .is_some_and(|a| a.len() == 1 && a.iter().all(check))
            }
            Some("extract_data") => {
                n["triggers"].as_array().is_some_and(|a| a.is_empty())
                    && n["fields"].as_array().is_some_and(|a| {
                        a.iter().all(|f| {
                            matches!(
                                f["extractType"].as_str(),
                                Some("ExtractText" | "ExtractHref")
                            ) && f["selectorKind"] == "css"
                                && css(&f["absSelector"])
                                && (!f["useRelative"].as_bool().unwrap_or(false)
                                    || css(&f["relativeSelector"]))
                        })
                    })
            }
            _ => false,
        }
    }
    doc.get("ordinaryViewport").is_none() && check(&doc["root"])
}
fn without_label(d: &Value) -> Value {
    let mut copy = d.clone();
    if let Some(o) = copy.as_object_mut() {
        o.remove("name");
    }
    copy
}
fn without_plans(d: &Value) -> Value {
    let mut copy = without_label(d);
    if let Some(o) = copy.as_object_mut() {
        o.remove("localScrollReviewPlans");
    }
    copy
}
fn canonical(v: &Value) -> String {
    match v {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = String::from("{");
            for (i, key) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String((*key).clone()).to_string());
                out.push(':');
                out.push_str(&canonical(&map[*key]));
            }
            out.push('}');
            out
        }
        Value::Array(items) => {
            let mut out = String::from("[");
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&canonical(item));
            }
            out.push(']');
            out
        }
        _ => v.to_string(),
    }
}
fn field_list(v: &Value) -> Result<Vec<String>, String> {
    let arr = v.as_array().ok_or("invalid-rule-columns")?;
    if arr.len() > 128 {
        return Err("invalid-rule-columns".into());
    }
    arr.iter().map(label).collect()
}
fn summary(doc: &Value, fields: &[String]) -> Value {
    json!({
        "version": doc["version"].as_str().unwrap_or(""),
        "name": doc["name"].as_str().unwrap_or(""),
        "fieldCount": fields.len(),
        "fields": fields,
    })
}
fn validate_snapshot(
    doc: &Value,
    fields: &[String],
    allowed: fn(&str) -> bool,
    urls: &[String],
    offline: bool,
) -> Result<Vec<String>, String> {
    let expected = cols(doc)?;
    if expected != fields {
        return Err("invalid-rule-columns".into());
    }
    let source = doc
        .pointer("/root/url")
        .and_then(Value::as_str)
        .filter(|s| allowed(s))
        .ok_or("ordinary-source-unavailable")?;
    if !urls.iter().any(|u| u == source) {
        return Err("ordinary-rule-conflict".into());
    }
    if !url_variable::stored(&doc["root"], urls) {
        return Err("invalid-url-variable-sources".into());
    }
    if offline
        && (!offline_static(doc) || doc.get("localScrollReviewPlans").is_some())
    {
        return Err("unsupported-offline-rule".into());
    }
    if doc.pointer("/root/ordinaryWaitAfterSec").is_some() {
        if offline {
            return Err("unsupported-offline-rule".into());
        }
        if !wait_after_urls(&doc["root"], urls) {
            return Err("unsupported-wait-after-source".into());
        }
    }
    Ok(expected)
}
fn remember(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    doc: &Value,
    fields: &[String],
    now: &str,
    source: &str,
) -> Result<(), String> {
    let expected = cols(doc)?;
    if expected != fields {
        return Err("invalid-rule-columns".into());
    }
    let sum = summary(doc, fields);
    tx.execute(
        "INSERT INTO ordinary_rule_previous(task_id,summary_json,workflow_json,fields_json,saved_at,source) VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(task_id) DO UPDATE SET summary_json=excluded.summary_json,workflow_json=excluded.workflow_json,fields_json=excluded.fields_json,saved_at=excluded.saved_at,source=excluded.source",
        params![
            id,
            canonical(&sum),
            doc.to_string(),
            json!(fields).to_string(),
            now,
            source
        ],
    )
    .map_err(|_| "rule-write-failed")?;
    Ok(())
}
fn previous_snapshot(
    workflow: Value,
    fields: Vec<String>,
    saved_at: String,
    source: String,
    sum: Value,
) -> Value {
    json!({
        "workflow": workflow,
        "fields": fields,
        "savedAt": saved_at,
        "source": source,
        "summary": sum,
    })
}
const HISTORY_YEAR_MIN: u32 = 1;
const HISTORY_YEAR_MAX: u32 = 9999;
fn saved_at_ok(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 19 {
        return false;
    }
    if b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b' '
        || b[13] != b':'
        || b[16] != b':'
    {
        return false;
    }
    if b.iter()
        .enumerate()
        .any(|(i, c)| !matches!(i, 4 | 7 | 10 | 13 | 16) && !c.is_ascii_digit())
    {
        return false;
    }
    let digits = |start: usize, len: usize| -> u32 {
        b[start..start + len]
            .iter()
            .fold(0, |n, c| n * 10 + u32::from(*c - b'0'))
    };
    let year = digits(0, 4);
    let month = digits(5, 2);
    let day = digits(8, 2);
    let hour = digits(11, 2);
    let minute = digits(14, 2);
    let second = digits(17, 2);
    if !(HISTORY_YEAR_MIN..=HISTORY_YEAR_MAX).contains(&year)
        || !(1..=12).contains(&month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return false;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=max_day).contains(&day)
}
fn validate_history_metadata(
    sum_raw: &str,
    saved_at: &str,
    source: &str,
    prev_doc: &Value,
    prev_fields: &[String],
) -> Result<Value, String> {
    if !saved_at_ok(saved_at) || !matches!(source, "save" | "restore" | "offline-save") {
        return Err("unreadable-rule".into());
    }
    let stored: Value = serde_json::from_str(sum_raw).map_err(|_| "unreadable-rule")?;
    let expected = summary(prev_doc, prev_fields);
    if stored != expected {
        return Err("unreadable-rule".into());
    }
    Ok(expected)
}
pub fn previous(c: &Connection, p: &Value) -> Result<Value, String> {
    let offline = p.get("offlineDraft") == Some(&Value::Bool(true));
    if !keys(p, if offline { "id offlineDraft" } else { "id" }) || p.to_string().len() > 4096 {
        return Err("invalid-ordinary-rule-request".into());
    }
    let id = p["id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 150)
        .ok_or("invalid-task")?;
    let allowed: fn(&str) -> bool = if offline {
        super::ordinary_task_settings::offline_source
    } else {
        super::ordinary_task_settings::local_source
    };
    let found: Option<(String, String, String, Option<String>)> = c
        .query_row(
            "SELECT workflow_json, fields_json, urls_json, workflow_json ->> '$.root.url' FROM tasks WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM task_recycle WHERE task_id=?1)",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|_| "rule-storage-unavailable")?;
    let (cur_raw, cur_fields_raw, urls_raw, stored_url) = found.ok_or("ordinary-rule-not-found")?;
    if !stored_url.as_deref().is_some_and(allowed) {
        return Err("ordinary-rule-not-found".into());
    }
    let cur_doc: Value = serde_json::from_str(&cur_raw).map_err(|_| "unreadable-rule")?;
    let cur_fields: Vec<String> =
        serde_json::from_str(&cur_fields_raw).map_err(|_| "unreadable-rule")?;
    let urls: Vec<String> = serde_json::from_str(&urls_raw).map_err(|_| "unreadable-rule")?;
    validate_snapshot(&cur_doc, &cur_fields, allowed, &urls, offline)?;
    let prev_row: Option<(String, String, String, String, String)> = c
        .query_row(
            "SELECT summary_json, workflow_json, fields_json, saved_at, source FROM ordinary_rule_previous WHERE task_id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|_| "rule-storage-unavailable")?;
    let previous_out = match prev_row {
        None => Value::Null,
        Some((sum_raw, prev_raw, prev_fields_raw, saved_at, source)) => {
            let prev_doc: Value = serde_json::from_str(&prev_raw).map_err(|_| "unreadable-rule")?;
            let prev_fields: Vec<String> =
                serde_json::from_str(&prev_fields_raw).map_err(|_| "unreadable-rule")?;
            validate_snapshot(&prev_doc, &prev_fields, allowed, &urls, offline)?;
            let cur_source_url = cur_doc
                .pointer("/root/url")
                .and_then(Value::as_str)
                .unwrap_or("");
            let prev_source_url = prev_doc
                .pointer("/root/url")
                .and_then(Value::as_str)
                .unwrap_or("");
            if offline && cur_source_url != prev_source_url {
                return Err("unsupported-offline-rule".into());
            }
            let expected_sum = validate_history_metadata(
                &sum_raw,
                &saved_at,
                &source,
                &prev_doc,
                &prev_fields,
            )?;
            previous_snapshot(prev_doc, prev_fields, saved_at, source, expected_sum)
        }
    };
    Ok(json!({
        "ok": true,
        "id": id,
        "current": {"workflow": cur_doc, "fields": cur_fields},
        "previous": previous_out,
    }))
}
pub fn restore(c: &mut Connection, p: &Value, now: &str) -> Result<Value, String> {
    let offline = p.get("offlineDraft") == Some(&Value::Bool(true));
    if !keys(
        p,
        if offline {
            "id offlineDraft current previous"
        } else {
            "id current previous"
        },
    ) || p.to_string().len() > 2 * 1024 * 1024
    {
        return Err("invalid-ordinary-rule-restore".into());
    }
    let id = p["id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 150)
        .ok_or("invalid-task")?;
    let cur_exp = &p["current"];
    let prev_exp = &p["previous"];
    if !keys(cur_exp, "workflow fields") || !keys(prev_exp, "workflow fields savedAt source") {
        return Err("invalid-ordinary-rule-restore".into());
    }
    let expected_cur_cols =
        field_list(&cur_exp["fields"]).map_err(|_| "invalid-ordinary-rule-restore")?;
    let expected_prev_cols =
        field_list(&prev_exp["fields"]).map_err(|_| "invalid-ordinary-rule-restore")?;
    if cur_exp["workflow"].as_object().is_none() || prev_exp["workflow"].as_object().is_none() {
        return Err("invalid-ordinary-rule-restore".into());
    }
    let expected_prev_saved = prev_exp["savedAt"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 32)
        .ok_or("invalid-ordinary-rule-restore")?;
    let expected_prev_source = prev_exp["source"]
        .as_str()
        .filter(|s| matches!(*s, "save" | "restore" | "offline-save"))
        .ok_or("invalid-ordinary-rule-restore")?;
    let allowed: fn(&str) -> bool = if offline {
        super::ordinary_task_settings::offline_source
    } else {
        super::ordinary_task_settings::local_source
    };
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| "rule-storage-unavailable")?;
    let found: Option<(String, String, String, String, Option<String>)> = tx
        .query_row(
            "SELECT name, workflow_json, fields_json, urls_json, workflow_json ->> '$.root.url' FROM tasks WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM task_recycle WHERE task_id=?1)",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|_| "rule-storage-unavailable")?;
    let (name, cur_raw, cur_fields_raw, urls_raw, stored_url) =
        found.ok_or("ordinary-rule-not-found")?;
    if !stored_url.as_deref().is_some_and(allowed) {
        return Err("ordinary-rule-not-found".into());
    }
    let cur_doc: Value = serde_json::from_str(&cur_raw).map_err(|_| "unreadable-rule")?;
    let cur_fields: Vec<String> =
        serde_json::from_str(&cur_fields_raw).map_err(|_| "unreadable-rule")?;
    let prev_row: Option<(String, String, String, String, String)> = tx
        .query_row(
            "SELECT summary_json, workflow_json, fields_json, saved_at, source FROM ordinary_rule_previous WHERE task_id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|_| "rule-storage-unavailable")?;
    let (prev_sum_raw, prev_raw, prev_fields_raw, prev_saved, prev_source) =
        prev_row.ok_or("ordinary-rule-previous-none")?;
    let prev_doc: Value = serde_json::from_str(&prev_raw).map_err(|_| "unreadable-rule")?;
    let prev_fields: Vec<String> =
        serde_json::from_str(&prev_fields_raw).map_err(|_| "unreadable-rule")?;
    let urls: Vec<String> = serde_json::from_str(&urls_raw).map_err(|_| "unreadable-rule")?;
    // Validate both complete snapshots inside the write transaction before any row
    // can become the next previous version or task update.
    validate_snapshot(&cur_doc, &cur_fields, allowed, &urls, offline)?;
    let prev_cols = validate_snapshot(&prev_doc, &prev_fields, allowed, &urls, offline)?;
    let cur_source_url = cur_doc
        .pointer("/root/url")
        .and_then(Value::as_str)
        .unwrap_or("");
    let prev_source_url = prev_doc
        .pointer("/root/url")
        .and_then(Value::as_str)
        .unwrap_or("");
    if offline && cur_source_url != prev_source_url {
        return Err("unsupported-offline-rule".into());
    }
    let prev_sum = validate_history_metadata(
        &prev_sum_raw,
        &prev_saved,
        &prev_source,
        &prev_doc,
        &prev_fields,
    )?;
    if canonical(&cur_doc) != canonical(&cur_exp["workflow"])
        || cur_fields != expected_cur_cols
        || canonical(&prev_doc) != canonical(&prev_exp["workflow"])
        || prev_fields != expected_prev_cols
        || prev_saved != expected_prev_saved
        || prev_source != expected_prev_source
    {
        return Err("ordinary-rule-conflict".into());
    }
    let mut next_doc = prev_doc.clone();
    next_doc["name"] = json!(name);
    let already = without_label(&cur_doc) == without_label(&next_doc) && cur_fields == prev_cols;
    if already {
        tx.commit().map_err(|_| "rule-commit-failed")?;
        return Ok(json!({
            "ok": true,
            "id": id,
            "name": name,
            "count": prev_cols.len(),
            "changed": false,
            "fields": prev_cols,
            "doc": next_doc,
            "previous": previous_snapshot(prev_doc, prev_fields, prev_saved, prev_source, prev_sum),
        }));
    }
    remember(&tx, id, &cur_doc, &cur_fields, now, "restore")?;
    let updated = tx
        .execute(
            "UPDATE tasks SET workflow_json=?2,fields_json=?3,updated_at=?4 WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM task_recycle WHERE task_id=?1)",
            params![id, next_doc.to_string(), json!(prev_cols).to_string(), now],
        )
        .map_err(|_| "rule-write-failed")?;
    if updated != 1 {
        return Err("ordinary-rule-not-found".into());
    }
    tx.commit().map_err(|_| "rule-commit-failed")?;
    Ok(json!({
        "ok": true,
        "id": id,
        "name": name,
        "count": prev_cols.len(),
        "changed": true,
        "fields": prev_cols,
        "doc": next_doc,
        "previous": previous_snapshot(cur_doc.clone(), cur_fields.clone(), now.to_owned(), "restore".into(), summary(&cur_doc, &cur_fields)),
    }))
}
pub fn apply(c: &mut Connection, p: &Value, now: &str) -> Result<Value, String> {
    let offline = p.get("offlineDraft") == Some(&Value::Bool(true));
    let allowed: fn(&str) -> bool = if offline {
        super::ordinary_task_settings::offline_source
    } else {
        super::ordinary_task_settings::local_source
    };
    if !keys(
        p,
        if offline {
            "id base next offlineDraft"
        } else {
            "id base next"
        },
    ) || p.to_string().len() > 384 * 1024
    {
        return Err("invalid-ordinary-rule-patch".into());
    }
    let id = p["id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 150)
        .ok_or("invalid-task")?;
    let (base, want) = (&p["base"], &p["next"]);
    let old_cols = cols(base)?;
    let next_cols = cols(want)?;
    let plans_touched = base.get("localScrollReviewPlans").is_some()
        || want.get("localScrollReviewPlans").is_some();
    let source = |d: &Value| {
        d.pointer("/root/url")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .filter(|s| allowed(s))
            .ok_or("ordinary-source-unavailable")
    };
    let base_source = source(base)?;
    let next_source = source(want)?;
    if offline
        && (base_source != next_source
            || plans_touched
            || !offline_static(base)
            || !offline_static(want))
    {
        return Err("unsupported-offline-rule".into());
    }
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| "rule-storage-unavailable")?;
    let stored_source:Option<String>=tx.query_row("SELECT workflow_json ->> '$.root.url' FROM tasks WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM task_recycle WHERE task_id=?1)",[id],|r|r.get(0)).optional().map_err(|_|"rule-storage-unavailable")?;
    if !stored_source.as_deref().is_some_and(allowed) {
        return Err("ordinary-rule-not-found".into());
    }
    let found:Option<(String,String,String,String)>=tx.query_row("SELECT name,workflow_json,fields_json,urls_json FROM tasks WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM task_recycle WHERE task_id=?1)",[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional().map_err(|_|"rule-storage-unavailable")?;
    let (name, current_raw, stored_cols, raw_urls) = found.ok_or("ordinary-rule-not-found")?;
    let stored: Value = serde_json::from_str(&current_raw).map_err(|_| "unreadable-rule")?;
    let fields: Vec<String> = serde_json::from_str(&stored_cols).map_err(|_| "unreadable-rule")?;
    let urls: Vec<String> = serde_json::from_str(&raw_urls).map_err(|_| "unreadable-rule")?;
    // The current row is about to become the persisted previous snapshot; validate
    // its complete snapshot and the incoming target inside this transaction first.
    validate_snapshot(&stored, &fields, allowed, &urls, offline)?;
    validate_snapshot(want, &next_cols, allowed, &urls, offline)?;
    if !urls.contains(&base_source)
        || !urls.contains(&next_source)
        || (offline && stored_source.as_deref() != Some(base_source.as_str()))
        || !allowed(
            stored
                .pointer("/root/url")
                .and_then(Value::as_str)
                .unwrap_or(""),
        )
    {
        return Err("ordinary-rule-conflict".into());
    }
    // Only an actual change to the stored plan (add / modify / clear / remove) takes the
    // isolated plan-only branch where every other node, field, URL, and setting is frozen
    // (CAS below pins base to stored). When the stored plan is present in want unchanged,
    // ordinary rule edits go through the exact original cols/walk/validate_snapshot/CAS
    // checks; the stored plan is then re-attached verbatim and scroll_plans_ok (in cols)
    // re-verifies that every key still uniquely binds an existing ScrollWeb node.
    let plan_only = want.get("localScrollReviewPlans") != stored.get("localScrollReviewPlans");
    if plan_only && without_plans(base) != without_plans(want) {
        return Err("unsupported-ordinary-rule".into());
    }
    let current = without_label(&stored);
    let desired = without_label(want);
    let already = current == desired && fields == next_cols;
    if !already && (current != without_label(base) || fields != old_cols) {
        return Err("ordinary-rule-conflict".into());
    }
    if !already {
        let mut doc = if plan_only {
            let mut copy = stored.clone();
            if let Some(o) = copy.as_object_mut() {
                match want.get("localScrollReviewPlans") {
                    Some(plans) => {
                        o.insert("localScrollReviewPlans".into(), plans.clone());
                    }
                    None => {
                        o.remove("localScrollReviewPlans");
                    }
                }
            }
            copy
        } else {
            let mut copy = want.clone();
            if let Some(o) = copy.as_object_mut() {
                o.remove("localScrollReviewPlans");
                if let Some(plan) = stored.get("localScrollReviewPlans") {
                    o.insert("localScrollReviewPlans".into(), plan.clone());
                }
            }
            copy
        };
        doc["name"] = json!(name);
        if cols(&doc)? != next_cols {
            return Err("invalid-rule-columns".into());
        }
        remember(
            &tx,
            id,
            &stored,
            &fields,
            now,
            if offline { "offline-save" } else { "save" },
        )?;
        tx.execute(
            "UPDATE tasks SET workflow_json=?2,fields_json=?3,updated_at=?4 WHERE id=?1",
            params![id, doc.to_string(), json!(next_cols).to_string(), now],
        )
        .map_err(|_| "rule-write-failed")?;
    }
    tx.commit().map_err(|_| "rule-commit-failed")?;
    Ok(json!({"ok":true,"id":id,"name":name,"count":next_cols.len(),"changed":!already}))
}
