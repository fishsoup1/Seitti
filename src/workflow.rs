use crate::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use url::Url;

/// Reserved origin for workflows that must be replayed with explicit local samples.
pub const LOCAL_DRAFT_URL: &str = "https://draft.example.invalid/";

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Field {
    pub name: String,
    pub selector: String,
    pub selector_type: String,
    pub extract: String,
    pub attribute: String,
}
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub name: String,
    pub start_url: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub local_only: bool,
    pub item_selector: String,
    pub selector_type: String,
    pub items_key: String,
    pub fields: Vec<Field>,
    pub next_selector: String,
    pub next_type: String,
    pub template: String,
    pub start_page: usize,
    pub max_pages: usize,
}

fn is_false(value: &bool) -> bool {
    !value
}

fn text(x: &Value, key: &str) -> String {
    x.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_owned()
}
fn alias(x: &Value, a: &str, b: &str) -> String {
    if x.get(a).is_some() {
        text(x, a)
    } else {
        text(x, b)
    }
}
fn lens(x: &Value) -> Result<String> {
    let k = alias(x, "selectorType", "selector_type").to_lowercase();
    match k.as_str() {
        "" => Ok("css".into()),
        "css" | "xpath" | "text" | "id" => Ok(k),
        _ => Err(format!("不支持的选择器：{k}")),
    }
}
fn valid_name(s: &str, max: usize) -> bool {
    !s.is_empty() && s.chars().count() <= max && !s.chars().any(char::is_control)
}
fn suspicious(s: &str) -> bool {
    matches!(
        s.to_ascii_lowercase().replace(['_', '-'], "").as_str(),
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
    )
}
fn reject_private(v: &Value) -> Result<()> {
    match v {
        Value::Array(list) => {
            for val in list {
                reject_private(val)?;
            }
        }
        Value::Object(map) => {
            for (k, val) in map {
                if (suspicious(k)
                    || matches!(
                        k.as_str(),
                        "headers"
                            | "httpHeaders"
                            | "http_headers"
                            | "auth"
                            | "proxy"
                            | "body"
                            | "params"
                    ))
                    && !(val.is_null()
                        || val.as_object().is_some_and(|m| m.is_empty())
                        || val.as_array().is_some_and(|a| a.is_empty())
                        || val.as_str() == Some(""))
                {
                    return Err("含凭据、请求头或自定义请求参数，请先脱敏并移除。".into());
                }
                reject_private(val)?;
            }
        }
        Value::String(s) if s.starts_with("http://") || s.starts_with("https://") => {
            url_check(s)?;
        }
        _ => {}
    }
    Ok(())
}
fn url_check(s: &str) -> Result<Url> {
    let u = Url::parse(s).map_err(|_| "起始地址或翻页模板需要完整的 HTTP(S) URL")?;
    if !matches!(u.scheme(), "http" | "https")
        || !u.has_host()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.query_pairs().any(|(k, _)| suspicious(&k))
        || u.fragment().is_some()
        || s.len() > 4096
        || s.chars().any(char::is_whitespace)
    {
        return Err("URL 仅允许 HTTP(S)，请移除账号、密钥、片段和空格。".into());
    }
    Ok(u)
}
fn pages(node: &Value, key: &str, snake: &str) -> Result<usize> {
    let n = match node.get(key).or_else(|| node.get(snake)) {
        None => 1,
        Some(n) => n
            .as_u64()
            .or_else(|| n.as_str()?.parse().ok())
            .unwrap_or_default(),
    };
    if !(1..=50).contains(&n) {
        return Err(format!("{key} 需要在 1–50 之间"));
    }
    Ok(n as usize)
}
fn node_flat(n: &Value) -> Result<Value> {
    let mut base = n.as_object().ok_or("节点必须为对象")?.clone();
    if let Some(m) = n["inputs"].as_object() {
        for (k, v) in m {
            base.entry(k.clone()).or_insert_with(|| v.clone());
        }
    }
    Ok(Value::Object(base))
}
fn fields(ext: &Value, api: bool) -> Result<Vec<Field>> {
    let raw = ext
        .get("fields")
        .or_else(|| ext.get("fieldSpecs"))
        .or_else(|| ext.get("field_specs"))
        .ok_or("缺少字段")?;
    let mut names = HashSet::new();
    let data = match raw {
        Value::Array(list) => list.clone(),
        Value::Object(mapping) => mapping
            .iter()
            .map(|(k, v)| {
                if v.is_object() {
                    let mut copy = v.clone();
                    if copy.get("name").is_none() {
                        copy["name"] = json!(k);
                    }
                    copy
                } else {
                    json!({"name":k,"selector":v})
                }
            })
            .collect(),
        _ => return Err("fields 必须为数组或映射".into()),
    };
    if !(1..=40).contains(&data.len()) {
        return Err("每个工作流需要 1–40 个字段".into());
    }
    data.iter()
        .map(|v| {
            let name = alias(v, "name", "logical");
            if !valid_name(&name, 64)
                || !names.insert(name.clone())
                || matches!(name.as_str(), "__proto__" | "constructor" | "prototype")
            {
                return Err(format!("字段名无效或重复：{name}"));
            }
            let mut selector = if api {
                alias(v, "sourceKey", "selector")
            } else {
                text(v, "selector")
            };
            if api && selector.is_empty() {
                selector = name.clone()
            }
            if !valid_name(&selector, 1024) {
                return Err(format!("字段 {name} 缺少合法选择器或 JSON 路径"));
            }
            let attribute = text(v, "attribute");
            let extract = match text(v, "extract").as_str() {
                "" if !attribute.is_empty() => "attribute",
                "" | "text" => "text",
                "attribute" => "attribute",
                "html" => "html",
                _ => return Err(format!("字段 {name} 的提取方式无效")),
            }
            .to_owned();
            if extract == "attribute" && !valid_name(&attribute, 80) {
                return Err(format!("字段 {name} 缺少属性名"));
            }
            if api && extract != "text" {
                return Err("JSON 路径不能使用 HTML 或属性提取".into());
            }
            let selector_type = if api { "json".into() } else { lens(v)? };
            Ok(Field {
                name,
                selector,
                selector_type,
                extract,
                attribute,
            })
        })
        .collect()
}

pub fn compile(ir: &Value) -> Result<Plan> {
    if serde_json::to_vec(ir).map_err(|e| e.to_string())?.len() > 256 * 1024 {
        return Err("工作流超过 256 KiB".into());
    }
    if !ir.is_object() {
        return Err("请输入 Workflow IR 对象".into());
    }
    let nodes = ir
        .get("nodes")
        .or_else(|| ir.get("steps"))
        .and_then(Value::as_array)
        .ok_or("需要 nodes 或 steps 节点数组")?;
    let mut first = Value::Null;
    let mut ext = Value::Null;
    let mut paging = Value::Null;
    for (i, n) in nodes.iter().enumerate() {
        let v = node_flat(n)?;
        match text(&v, "type").as_str() {
            "navigate" | "goto" | "http_request" | "request" | "http"
                if i == 0 && first.is_null() =>
            {
                first = v
            }
            "extract" | "extract_list" | "extract_detail" if ext.is_null() && paging.is_null() => {
                ext = v
            }
            "paginate" | "pagination" if !ext.is_null() && paging.is_null() => paging = v,
            op => {
                return Err(format!(
                    "第 {} 个节点「{}」不在当前静态采集范围，或顺序重复；原工作流未改动。",
                    i + 1,
                    op
                ));
            }
        }
    }
    if ext.is_null() {
        return Err("缺少 extract 节点".into());
    }
    reject_private(ir)?;
    let name = text(ir, "name");
    let name = if name.is_empty() {
        "未命名工作流".into()
    } else {
        name
    };
    if !valid_name(&name, 80) {
        return Err("名称需为 1–80 字".into());
    }
    if !matches!(
        text(&first, "method").to_ascii_uppercase().as_str(),
        "" | "GET"
    ) {
        return Err("当前只支持 GET".into());
    }
    let mut start_url = alias(ir, "startUrl", "start_url");
    let url = text(&first, "url");
    if start_url.is_empty() {
        start_url = url.clone()
    }
    if !url.is_empty() && start_url != url {
        return Err("startUrl 与首节点地址不一致".into());
    }
    let marked_local = match ir.get("localOnly") {
        None => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err("localOnly 必须为布尔值".into()),
    };
    let start = url_check(&start_url)?;
    let local_only = marked_local || start.host_str() == Some("draft.example.invalid");
    if local_only && start_url != LOCAL_DRAFT_URL {
        return Err("本地样本工作流只使用本地样本地址，不能改为真实网址。".into());
    }
    let items_key = alias(&ext, "itemsKey", "items_key");
    let item_selector = alias(&ext, "itemSelector", "item_selector");
    if !items_key.is_empty() && !item_selector.is_empty() {
        return Err("JSON 路径与 HTML 列表选择器不能同时使用".into());
    }
    if !valid_name(&item_selector, 1024) && !valid_name(&items_key, 512) {
        return Err("需要列表选择器或 JSON 路径（根数组填 $）".into());
    }
    let api = !items_key.is_empty();
    let fields = fields(&ext, api)?;
    let next_selector = alias(&paging, "selector", "nextSelector");
    let template = text(&paging, "url");
    if !matches!(
        text(&paging, "paginationStrategy").as_str(),
        "" | "url" | "link" | "next"
    ) || text(&ir["recording"], "paginationStrategy") == "click"
    {
        return Err("动态点击翻页不兼容 Scrapy；请改用下一页链接或 URL 模板。".into());
    }
    let start_page = pages(&paging, "startPage", "start_page")?;
    let max_pages = pages(&paging, "maxPages", "max_pages")?;
    if start_page + max_pages > 51 {
        return Err("分页范围不可越过第 50 页".into());
    }
    if !template.is_empty() {
        if !template.contains("{page}")
            || url_check(&template.replace("{page}", "1"))?.origin() != start.origin()
        {
            return Err("分页模板需要包含 {page} 并与起始地址同源".into());
        }
        if !next_selector.is_empty() {
            return Err("模板与下一页选择器只能二选一".into());
        }
    } else if max_pages > 1 && (next_selector.is_empty() || api) {
        return Err("多页抓取需要同源 URL 模板或 HTML 下一页链接".into());
    }
    if !next_selector.is_empty() && (api || !valid_name(&next_selector, 1024)) {
        return Err("下一页选择器不适用于当前模式".into());
    }
    Ok(Plan {
        name,
        start_url,
        local_only,
        item_selector,
        selector_type: lens(&ext)?,
        items_key,
        fields,
        next_selector,
        next_type: lens(&paging)?,
        template,
        start_page,
        max_pages,
    })
}

impl Plan {
    pub fn as_ir(&self) -> Value {
        let html = self.items_key.is_empty();
        let mut ext = json!({"id":"rows","type":"extract","fields":self.fields.iter().map(|f| if html {json!(f)}else{json!({"name":f.name,"sourceKey":f.selector})}).collect::<Vec<_>>()});
        if html {
            ext["itemSelector"] = json!(self.item_selector);
            ext["selectorType"] = json!(self.selector_type);
        } else {
            ext["itemsKey"] = json!(self.items_key)
        }
        let mut nodes = vec![
            json!({"id":"start","type":"navigate","url":self.start_url}),
            ext,
        ];
        if self.max_pages > 1 || !self.next_selector.is_empty() || !self.template.is_empty() {
            let mut p = json!({"id":"pages","type":"paginate","maxPages":self.max_pages,"startPage":self.start_page});
            if !self.template.is_empty() {
                p["url"] = json!(self.template);
                p["paginationStrategy"] = json!("url")
            }
            if !self.next_selector.is_empty() {
                p["selector"] = json!(self.next_selector);
                p["selectorType"] = json!(self.next_type);
            }
            nodes.push(p);
        }
        let mut value = json!({"version":"1.0","name":self.name,"startUrl":self.start_url,"nodes":nodes});
        if self.local_only {
            value["localOnly"] = json!(true);
        }
        value
    }
}
