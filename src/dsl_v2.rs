use crate::{Result, workflow::LOCAL_DRAFT_URL};
use serde_json::{Value, json};
use std::collections::HashSet;
use url::Url;

const MAX_NODES: usize = 80;
const MAX_DEPTH: usize = 8;

fn valid_text(s: &str, max: usize) -> bool {
    !s.is_empty() && s.chars().count() <= max && !s.chars().any(char::is_control)
}

fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_reserved_name(s: &str) -> bool {
    matches!(
        s.to_ascii_lowercase().as_str(),
        "__proto__" | "constructor" | "prototype"
    )
}

fn suspicious_key(s: &str) -> bool {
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

fn check_url(s: &str) -> Result<()> {
    if s == LOCAL_DRAFT_URL {
        return Ok(());
    }
    let u = Url::parse(s).map_err(|_| "DSL v2 中的网址必须是有效的 HTTP(S) URL".to_string())?;
    if !matches!(u.scheme(), "http" | "https")
        || !u.has_host()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
        || s.len() > 4096
        || s.chars().any(char::is_whitespace)
        || u.query_pairs().any(|(k, _)| suspicious_key(&k))
    {
        return Err("URL 仅允许无凭据的 HTTP(S) 地址，请移除账号、密钥、片段与空格。".into());
    }
    Ok(())
}

fn reject_private_values(v: &Value) -> Result<()> {
    match v {
        Value::Array(items) => {
            for item in items {
                reject_private_values(item)?;
            }
        }
        Value::Object(map) => {
            for (k, val) in map {
                if is_reserved_name(k) {
                    return Err("工作流包含保留关键字，已拒绝。".into());
                }
                if (suspicious_key(k)
                    || matches!(k.as_str(), "headers" | "httpHeaders" | "http_headers" | "proxy"))
                    && !(val.is_null()
                        || val.as_object().is_some_and(|m| m.is_empty())
                        || val.as_array().is_some_and(|a| a.is_empty())
                        || val.as_str() == Some(""))
                {
                    return Err("工作流包含凭据、Cookie 或代理配置，请先脱敏并移除。".into());
                }
                reject_private_values(val)?;
            }
        }
        Value::String(s) if s.starts_with("http://") || s.starts_with("https://") => {
            check_url(s)?;
        }
        _ => {}
    }
    Ok(())
}

fn validate_locator_extras(obj: &serde_json::Map<String, Value>) -> Result<()> {
    if let Some(fc) = obj.get("frameChain") {
        let arr = fc
            .as_array()
            .ok_or_else(|| "frameChain 必须是字符串数组".to_string())?;
        if arr.is_empty() || arr.len() > 4 {
            return Err("frameChain 嵌套层级需为 1–4 层".into());
        }
        for hop in arr {
            let s = hop.as_str().unwrap_or_default().trim();
            if !valid_text(s, 160) {
                return Err("frameChain 选择器需为 1–160 个有效字符".into());
            }
        }
    }
    if let Some(sem) = obj.get("semantic") {
        let sobj = sem
            .as_object()
            .ok_or_else(|| "semantic 定位器必须是对象".to_string())?;
        let strategy = sobj
            .get("strategy")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if !matches!(
            strategy,
            "role" | "label" | "placeholder" | "testId" | "text"
        ) {
            return Err(format!("不支持的语义定位策略：{strategy}"));
        }
        let val = sobj
            .get("value")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if !valid_text(val, 120) {
            return Err("semantic.value 需为 1–120 个有效字符".into());
        }
    }
    Ok(())
}

struct WalkStats {
    node_count: usize,
    extract_count: usize,
    ids: HashSet<String>,
}

fn validate_node(node: &Value, depth: usize, stats: &mut WalkStats) -> Result<()> {
    if depth > MAX_DEPTH {
        return Err(format!("工作流嵌套深度超过 {MAX_DEPTH} 层"));
    }
    stats.node_count += 1;
    if stats.node_count > MAX_NODES {
        return Err(format!("工作流节点总数超过 {MAX_NODES} 个"));
    }
    let obj = node
        .as_object()
        .ok_or_else(|| "工作流节点必须是对象".to_string())?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "工作流节点缺少 id".to_string())?;
    if !valid_id(id) || is_reserved_name(id) || !stats.ids.insert(id.to_owned()) {
        return Err(format!("节点 id 无效或重复：{id}"));
    }
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    if !valid_text(name, 60) {
        return Err(format!("节点 {id} 名称需为 1–60 个有效字符"));
    }
    let kind = obj
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("节点 {id} 缺少 type"))?;
    match kind {
        "navigate" => {
            let use_loop_url = obj
                .get("useLoopUrl")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let url = obj.get("url").and_then(Value::as_str).unwrap_or_default();
            if !use_loop_url {
                check_url(url)?;
            } else if !url.is_empty() {
                check_url(url)?;
            }
            if let Some(japi) = obj.get("jsonApi").and_then(Value::as_object) {
                if let Some(ip) = japi.get("itemsPath").and_then(Value::as_str)
                    && ip.trim().len() > 128
                {
                    return Err("jsonApi.itemsPath 过长".into());
                }
                if let Some(mp) = japi.get("maxPages").and_then(Value::as_u64)
                    && mp > 500
                {
                    return Err("jsonApi.maxPages 不得超过 500".into());
                }
            }
        }
        "loop" => {
            let loop_type = obj
                .get("loopType")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("循环节点 {id} 缺少 loopType"))?;
            if !matches!(
                loop_type,
                "FixedItem"
                    | "FixedItemList"
                    | "VariableItemList"
                    | "URLList"
                    | "TextList"
                    | "ScrollWeb"
            ) {
                return Err(format!("不支持的循环类型：{loop_type}"));
            }
            if let Some(mode) = obj.get("paginationMode").and_then(Value::as_str)
                && !matches!(mode, "smart" | "fixed")
            {
                return Err(format!("不支持的翻页方式：{mode}"));
            }
            if loop_type == "URLList" {
                let items = obj
                    .get("items")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "URLList 循环必须提供 items 数组".to_string())?;
                for item in items {
                    let s = item
                        .as_str()
                        .ok_or_else(|| "URLList 项必须为网址字符串".to_string())?;
                    check_url(s)?;
                }
            }
        }
        "extract_data" => {
            stats.extract_count += 1;
            let fields = obj
                .get("fields")
                .and_then(Value::as_array)
                .ok_or_else(|| format!("提取节点 {id} 缺少 fields 数组"))?;
            if fields.is_empty() || fields.len() > 40 {
                return Err("每个提取节点需包含 1–40 个字段".into());
            }
            let mut names = HashSet::new();
            for f in fields {
                let fobj = f
                    .as_object()
                    .ok_or_else(|| "提取字段必须是对象".to_string())?;
                let fname = fobj
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim();
                if !valid_text(fname, 64)
                    || is_reserved_name(fname)
                    || !names.insert(fname.to_owned())
                {
                    return Err(format!("字段名无效或在同一提取节点重复：{fname}"));
                }
                validate_locator_extras(fobj)?;
            }
        }
        "extract_api_tap" => {
            stats.extract_count += 1;
            let tap = obj
                .get("tapName")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            if !valid_text(tap, 48) {
                return Err("extract_api_tap 缺少有效的 tapName".into());
            }
            let fields = obj
                .get("fields")
                .and_then(Value::as_array)
                .ok_or_else(|| "extract_api_tap 缺少 fields 数组".to_string())?;
            if fields.is_empty() || fields.len() > 40 {
                return Err("extract_api_tap 需包含 1–40 个字段".into());
            }
        }
        "network_tap" => {
            let tap = obj
                .get("tapName")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            let pat = obj
                .get("urlPattern")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            if !valid_text(tap, 48) || !valid_text(pat, 200) {
                return Err("network_tap 需指定有效的 tapName 与 urlPattern".into());
            }
        }
        "dismiss_overlay" => {
            if let Some(loc) = obj.get("locator").and_then(Value::as_object) {
                validate_locator_extras(loc)?;
            }
            if let Some(cs) = obj.get("closeSelectors") {
                let arr = cs
                    .as_array()
                    .ok_or_else(|| "closeSelectors 必须是数组".to_string())?;
                if arr.len() > 8 {
                    return Err("closeSelectors 最多支持 8 个候选选择器".into());
                }
                for item in arr {
                    let s = item.as_str().unwrap_or_default().trim();
                    if !valid_text(s, 160) {
                        return Err("closeSelectors 项需为 1–160 个有效字符".into());
                    }
                }
            }
        }
        "click" | "enter_text" | "mouse_over" | "switch_combo" | "condition" | "back_page"
        | "break_loop" | "complete" | "manual_pause" => {
            if let Some(loc) = obj.get("locator").and_then(Value::as_object) {
                validate_locator_extras(loc)?;
            }
        }
        _ => return Err(format!("不支持的动作类型：{kind}")),
    }
    if kind == "loop"
        && let Some(loc) = obj.get("locator").and_then(Value::as_object)
    {
        validate_locator_extras(loc)?;
    }

    if let Some(children) = obj.get("children") {
        let arr = children
            .as_array()
            .ok_or_else(|| format!("节点 {id} 的 children 必须是数组"))?;
        for child in arr {
            validate_node(child, depth + 1, stats)?;
        }
    }
    if let Some(branches) = obj.get("branches") {
        let arr = branches
            .as_array()
            .ok_or_else(|| format!("条件节点 {id} 的 branches 必须是数组"))?;
        for br in arr {
            if let Some(ch) = br.get("children").and_then(Value::as_array) {
                for child in ch {
                    validate_node(child, depth + 1, stats)?;
                }
            }
        }
    }
    Ok(())
}

pub fn validate_dsl_v2(raw: &Value) -> Result<Value> {
    reject_private_values(raw)?;
    let obj = raw
        .as_object()
        .ok_or_else(|| "工作流 DSL v2 必须是 JSON 对象".to_string())?;
    if obj.get("version").and_then(Value::as_str) != Some("2.0") {
        return Err("仅支持 version 为 2.0 的工作流 DSL".into());
    }
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    if !valid_text(name, 80) {
        return Err("工作流名称需为 1–80 个有效字符".into());
    }
    let policy = obj
        .get("enginePolicy")
        .and_then(Value::as_str)
        .unwrap_or("auto");
    if !matches!(policy, "auto" | "scrapy" | "playwright") {
        return Err(format!("不支持的 enginePolicy：{policy}"));
    }
    let root = obj
        .get("root")
        .ok_or_else(|| "工作流 DSL v2 缺少 root 起始节点".to_string())?;
    if root.get("type").and_then(Value::as_str) != Some("navigate") {
        return Err("root 起始节点类型必须为 navigate".into());
    }
    let mut stats = WalkStats {
        node_count: 0,
        extract_count: 0,
        ids: HashSet::new(),
    };
    validate_node(root, 1, &mut stats)?;
    if stats.extract_count == 0 {
        return Err("工作流至少需要一个 extract_data 提取节点".into());
    }
    Ok(raw.clone())
}

fn collect_dynamic_reasons(node: &Value, reasons: &mut Vec<String>) {
    let Some(obj) = node.as_object() else {
        return;
    };
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "loop" => {
            let lt = obj.get("loopType").and_then(Value::as_str).unwrap_or("");
            if matches!(lt, "ScrollWeb" | "FixedItemList" | "TextList") {
                reasons.push(format!("包含动态循环类型 {lt}"));
            }
            if let Some(loc) = obj.get("locator").and_then(Value::as_object) {
                if loc.get("inIframe").and_then(Value::as_bool) == Some(true)
                    || loc
                        .get("frameChain")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty())
                {
                    reasons.push("循环定位位于 iframe / frameChain 内".into());
                }
                if loc.get("semantic").is_some() {
                    reasons.push("循环使用了语义化定位策略".into());
                }
            }
        }
        "click" => {
            if obj.get("ajaxLoad").and_then(Value::as_bool) == Some(true) {
                reasons.push("包含 AJAX 点击等待步骤".into());
            }
            if obj.get("openInNewTab").and_then(Value::as_bool) == Some(true) {
                reasons.push("包含新标签页点击交互".into());
            }
            if let Some(loc) = obj.get("locator").and_then(Value::as_object) {
                if loc.get("inIframe").and_then(Value::as_bool) == Some(true)
                    || loc
                        .get("frameChain")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty())
                {
                    reasons.push("点击定位位于 iframe / frameChain 内".into());
                }
                if loc.get("semantic").is_some() {
                    reasons.push("点击步骤使用了语义化定位策略".into());
                }
            }
        }
        "dismiss_overlay" => {
            reasons.push("包含弹窗遮罩关闭节点 dismiss_overlay".into());
        }
        "network_tap" | "extract_api_tap" => {
            reasons.push(format!("包含实时接口旁路嗅探节点 {kind}"));
        }
        "enter_text" | "mouse_over" | "switch_combo" | "condition" | "back_page"
        | "manual_pause" => {
            reasons.push(format!("包含浏览器交互/控制节点 {kind}"));
        }
        "extract_data" => {
            if let Some(fields) = obj.get("fields").and_then(Value::as_array) {
                for f in fields {
                    if f.get("inIframe").and_then(Value::as_bool) == Some(true)
                        || f.get("frameChain")
                            .and_then(Value::as_array)
                            .is_some_and(|a| !a.is_empty())
                    {
                        reasons.push("字段提取涉及 iframe 上下文".into());
                    }
                    if f.get("useBackup").and_then(Value::as_bool) == Some(true) {
                        reasons.push("字段启用了 4 级备用路径回退".into());
                    }
                    if f.get("semantic").is_some() {
                        reasons.push("字段启用了语义化定位策略".into());
                    }
                    if matches!(
                        f.get("extractType").and_then(Value::as_str),
                        Some("ExtractCleanMarkdown" | "ExtractFitMarkdown")
                    ) {
                        reasons.push("字段启用了净室/Fit Markdown 提纯".into());
                    }
                }
            }
        }
        _ => {}
    }

    if let Some(children) = obj.get("children").and_then(Value::as_array) {
        for ch in children {
            collect_dynamic_reasons(ch, reasons);
        }
    }
    if let Some(branches) = obj.get("branches").and_then(Value::as_array) {
        for br in branches {
            if let Some(ch) = br.get("children").and_then(Value::as_array) {
                for child in ch {
                    collect_dynamic_reasons(child, reasons);
                }
            }
        }
    }
}

pub fn classify_runtime(doc: &Value) -> Result<Value> {
    let checked = validate_dsl_v2(doc)?;
    let policy = checked
        .get("enginePolicy")
        .and_then(Value::as_str)
        .unwrap_or("auto");
    let mut reasons = Vec::new();
    if let Some(root) = checked.get("root") {
        collect_dynamic_reasons(root, &mut reasons);
    }
    reasons.sort();
    reasons.dedup();

    if policy == "scrapy" {
        if !reasons.is_empty() {
            return Err(format!(
                "已锁定 Scrapy 模式，但工作流含动态能力：{}",
                reasons.join("；")
            ));
        }
        return Ok(json!({
            "runtime": "scrapy",
            "reasons": ["仅包含静态导航、列表提取与基础翻页，可直接编译为 Scrapy"]
        }));
    }

    if policy == "playwright" {
        if reasons.is_empty() {
            reasons.push("工作流显式指定 Playwright 动态引擎".into());
        }
        return Ok(json!({
            "runtime": "playwright",
            "reasons": reasons
        }));
    }

    if reasons.is_empty() {
        Ok(json!({
            "runtime": "scrapy",
            "reasons": ["仅包含静态导航、列表提取与基础翻页，可直接编译为 Scrapy"]
        }))
    } else {
        Ok(json!({
            "runtime": "playwright",
            "reasons": reasons
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_doc(extra_child: Option<Value>, policy: &str) -> Value {
        let mut loop_children = vec![json!({
            "id": "ext1",
            "type": "extract_data",
            "name": "提取列表",
            "useLoopItem": true,
            "fields": [
                {
                    "id": "f1",
                    "name": "书名",
                    "extractType": "ExtractText",
                    "selectorKind": "css",
                    "useRelative": true,
                    "relativeSelector": "h3 a",
                    "absSelector": "article.book h3 a",
                    "cleaners": [{"type": "Trim"}]
                }
            ],
            "triggers": []
        })];
        if let Some(node) = extra_child {
            loop_children.push(node);
        }
        json!({
            "version": "2.0",
            "name": "测试工作流",
            "enginePolicy": policy,
            "settings": {"timeoutSec": 15, "dedupFields": []},
            "root": {
                "id": "nav1",
                "type": "navigate",
                "name": "打开网页",
                "url": "https://catalog.example.invalid/page-1.html",
                "children": [
                    {
                        "id": "loop1",
                        "type": "loop",
                        "name": "循环列表",
                        "loopType": "VariableItemList",
                        "locator": {"kind": "css", "value": "article.book"},
                        "children": loop_children
                    }
                ]
            }
        })
    }

    #[test]
    fn validates_and_routes_static_vs_playwright() {
        let static_doc = sample_doc(None, "auto");
        let res = classify_runtime(&static_doc).unwrap();
        assert_eq!(res["runtime"], "scrapy");

        let scroll_doc = sample_doc(
            Some(json!({
                "id": "scr1",
                "type": "loop",
                "name": "滚动网页",
                "loopType": "ScrollWeb",
                "scrollCount": 2,
                "children": []
            })),
            "auto",
        );
        let dyn_res = classify_runtime(&scroll_doc).unwrap();
        assert_eq!(dyn_res["runtime"], "playwright");
        assert!(
            dyn_res["reasons"]
                .as_array()
                .unwrap()
                .iter()
                .any(|x| x.as_str().unwrap_or("").contains("ScrollWeb"))
        );

        let conflict = sample_doc(
            Some(json!({
                "id": "pause1",
                "type": "manual_pause",
                "name": "人工登录暂停"
            })),
            "scrapy",
        );
        assert!(classify_runtime(&conflict).is_err());
    }

    #[test]
    fn rejects_credentials_and_excessive_depth() {
        let mut bad_url = sample_doc(None, "auto");
        bad_url["root"]["url"] = json!("https://example.invalid/?access_token=secret");
        assert!(validate_dsl_v2(&bad_url).is_err());

        let mut deep = json!({
            "id": "ext",
            "type": "extract_data",
            "name": "提取",
            "fields": [{"id": "f", "name": "标题"}]
        });
        for i in 0..10 {
            deep = json!({
                "id": format!("l{i}"),
                "type": "loop",
                "name": "嵌套",
                "loopType": "FixedItem",
                "children": [deep]
            });
        }
        let doc = json!({
            "version": "2.0",
            "name": "过深",
            "enginePolicy": "auto",
            "root": {
                "id": "nav",
                "type": "navigate",
                "name": "打开",
                "url": "https://example.invalid/",
                "children": [deep]
            }
        });
        assert!(validate_dsl_v2(&doc).is_err());
    }

    #[test]
    fn validates_pack_a_semantic_frame_chain_and_fingerprint() {
        let mut with_fp = sample_doc(None, "auto");
        with_fp["root"]["children"][0]["children"][0]["fields"][0]["fingerprint"] = json!({
            "tag": "span",
            "parentTag": "li",
            "stableClasses": ["price"],
            "stableAttrs": {"itemprop": "price"},
            "textPattern": "currency",
            "hasHref": false,
            "hasSrc": false
        });
        let r_static = classify_runtime(&with_fp).expect("fingerprint keeps static scrapy route");
        assert_eq!(r_static["runtime"], "scrapy");

        let with_overlay = sample_doc(
            Some(json!({
                "id": "ov1",
                "type": "dismiss_overlay",
                "name": "关闭弹窗",
                "closeSelectors": ["button.cookie-close"]
            })),
            "auto",
        );
        let r_dyn = classify_runtime(&with_overlay).expect("dismiss_overlay routes to playwright");
        assert_eq!(r_dyn["runtime"], "playwright");

        let mut bad_sem = sample_doc(None, "auto");
        bad_sem["root"]["children"][0]["children"][0]["fields"][0]["semantic"] = json!({
            "strategy": "unknown_strategy",
            "value": "btn"
        });
        assert!(validate_dsl_v2(&bad_sem).is_err());
    }
}
