//! Pure projection for one ordinary scheduled "extra field".
//!
//! The module accepts only a literal, stored JSON object and returns the exact
//! projection consumed by the ordinary schedule control plane. It never
//! resolves URLs, evaluates expressions, reads cookies or credentials, touches
//! the network, or executes anything.

pub use serde_json::Value;
use serde_json::json;

/// Single error value returned for every rejected input.
pub const ERR_NOT_SUPPORTED: &str = "scheduled-fields-not-supported";

const COMMON_KEY_COUNT: usize = 8;
const FIXED_KEY_COUNT: usize = 9;

const ALLOWED_LIST_TAGS: [&str; 5] = ["article", "section", "div", "li", "tr"];

/// Lowercase, separator-free tokens that must never appear in a field name,
/// CSS class, list tag/class, or fixed literal. `__proto__` compacts to
/// `proto`, which also covers `__proto__` / `_proto_` / `proto` spellings.
const SENSITIVE_TOKENS: &[&str] = &[
    "密码",
    "口令",
    "密钥",
    "私钥",
    "凭证",
    "凭据",
    "账号",
    "帐号",
    "账户",
    "帐户",
    "令牌",
    "验证码",
    "password",
    "passwd",
    "passcode",
    "pwd",
    "token",
    "credential",
    "account",
    "username",
    "secret",
    "login",
    "signin",
    "captcha",
    "authorization",
    "authorisation",
    "oauth",
    "bearer",
    "cookie",
    "session",
    "csrf",
    "xsrf",
    "apikey",
    "privatekey",
    "accesskey",
    "constructor",
    "prototype",
    "proto",
];

/// Project one stored extra field.
///
/// * `list` — the ordinary list selector configured for the field; must be
///   exactly `tag.class` (`article.entry`, `section.entry`, ...) for every
///   extract type.
/// * `name_ok` — caller check; the name must be accepted (`true`).
/// * `forbidden` — caller check; returning `true` rejects the name or any CSS
///   class (the list class for every type, and the href `a.Class`).
/// * `literal_ok` — caller check for the `GenerateFixedValue` literal; the
///   original, untrimmed literal must be accepted (`true`).
///
/// Every rejection returns `Err("scheduled-fields-not-supported".to_string())`.
/// `raw` is only read, never modified.
pub fn project_extra_field(
    raw: &Value,
    list: &str,
    name_ok: fn(&str) -> bool,
    forbidden: fn(&str) -> bool,
    literal_ok: fn(&str) -> bool,
) -> Result<Value, String> {
    project_inner(raw, list, name_ok, forbidden, literal_ok)
        .ok_or_else(|| ERR_NOT_SUPPORTED.to_string())
}

fn project_inner(
    raw: &Value,
    list: &str,
    name_ok: fn(&str) -> bool,
    forbidden: fn(&str) -> bool,
    literal_ok: fn(&str) -> bool,
) -> Option<Value> {
    if !valid_list(list, forbidden) {
        return None;
    }
    let obj = raw.as_object()?;

    let extract_type = obj.get("extractType")?.as_str()?;
    let is_fixed = match extract_type {
        "ExtractHref" | "ExtractPageURL" | "ExtractPageTitle" | "GenerateCurrentDateTime" => false,
        "GenerateFixedValue" => true,
        _ => return None,
    };

    let expected_len = if is_fixed { FIXED_KEY_COUNT } else { COMMON_KEY_COUNT };
    if obj.len() != expected_len {
        return None;
    }
    for key in obj.keys() {
        let known = matches!(
            key.as_str(),
            "id" | "name"
                | "extractType"
                | "selectorKind"
                | "useRelative"
                | "relativeSelector"
                | "absSelector"
                | "cleaners"
        ) || (is_fixed && key == "fixedValue");
        if !known {
            return None;
        }
    }

    let id = obj.get("id")?.as_str()?;
    if !valid_id(id) {
        return None;
    }

    let name = obj.get("name")?.as_str()?;
    if !valid_name(name, name_ok, forbidden) {
        return None;
    }

    if obj.get("selectorKind")?.as_str()? != "css" {
        return None;
    }
    match obj.get("cleaners")? {
        Value::Array(items) if items.is_empty() => {}
        _ => return None,
    }

    let use_relative = obj.get("useRelative")?.as_bool()?;
    let relative = obj.get("relativeSelector")?.as_str()?;
    let absolute = obj.get("absSelector")?.as_str()?;

    match extract_type {
        "ExtractHref" => {
            if !use_relative {
                return None;
            }
            let class = href_class(relative)?;
            if forbidden(class) {
                return None;
            }
            if absolute != format!("{list} {relative}") {
                return None;
            }
            Some(json!({
                "name": name,
                "selector": relative,
                "extract": "href",
            }))
        }
        "ExtractPageURL" => {
            simple_projection(name, "", "page-url", use_relative, relative, absolute)
        }
        "ExtractPageTitle" => {
            simple_projection(name, "title", "page-title", use_relative, relative, absolute)
        }
        "GenerateCurrentDateTime" => {
            simple_projection(name, "", "run-time", use_relative, relative, absolute)
        }
        "GenerateFixedValue" => {
            if use_relative || !relative.is_empty() || !absolute.is_empty() {
                return None;
            }
            let literal = obj.get("fixedValue")?.as_str()?;
            if !valid_literal(literal, literal_ok) {
                return None;
            }
            Some(json!({
                "name": name,
                "selector": "",
                "extract": "fixed",
                "literal": literal,
            }))
        }
        _ => None,
    }
}

fn simple_projection(
    name: &str,
    selector: &str,
    extract: &str,
    use_relative: bool,
    relative: &str,
    absolute: &str,
) -> Option<Value> {
    if use_relative || !relative.is_empty() || !absolute.is_empty() {
        return None;
    }
    Some(json!({
        "name": name,
        "selector": selector,
        "extract": extract,
    }))
}

/// List values are exactly `tag.class`: one lowercase tag, one dot, and one
/// ordinary CSS class. Bare tags, extra dots/classes, whitespace, combinators,
/// `#`, attribute syntax, and other tag casings are rejected.
fn valid_list(list: &str, forbidden: fn(&str) -> bool) -> bool {
    let Some((tag, class)) = list.split_once('.') else {
        return false;
    };
    if !ALLOWED_LIST_TAGS.contains(&tag) {
        return false;
    }
    valid_class(class) && !forbidden(class)
}

/// CSS class: `[A-Za-z_][A-Za-z0-9_-]{0,32}` (total length 1..=33), no
/// sensitive tokens. Chinese tokens are covered for completeness even though
/// the class charset is ASCII-only.
fn valid_class(class: &str) -> bool {
    let mut chars = class.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    if class.chars().count() > 33 {
        return false;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return false;
    }
    !is_sensitive(class)
}

fn valid_id(id: &str) -> bool {
    let count = id.chars().count();
    if count == 0 || count > 96 {
        return false;
    }
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn valid_name(name: &str, name_ok: fn(&str) -> bool, forbidden: fn(&str) -> bool) -> bool {
    let count = name.chars().count();
    if count == 0 || count > 48 {
        return false;
    }
    if name.trim() != name {
        return false;
    }
    for c in name.chars() {
        let allowed = c.is_ascii_alphanumeric()
            || ('\u{3400}'..='\u{9FFF}').contains(&c)
            || matches!(c, ' ' | '_' | '.' | '-');
        if !allowed {
            return false;
        }
    }
    if is_sensitive(name) || !name_ok(name) || forbidden(name) {
        return false;
    }
    true
}

/// Validates `a.Class` for `ExtractHref` and returns `Class`.
fn href_class(relative: &str) -> Option<&str> {
    let class = relative.strip_prefix("a.")?;
    valid_class(class).then_some(class)
}

fn valid_literal(literal: &str, literal_ok: fn(&str) -> bool) -> bool {
    if literal.chars().count() > 40 {
        return false;
    }
    if literal.chars().any(char::is_control) {
        return false;
    }
    if is_sensitive(literal) {
        return false;
    }
    literal_ok(literal)
}

fn is_sensitive(text: &str) -> bool {
    let compact: String = text
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    SENSITIVE_TOKENS.iter().any(|token| compact.contains(token))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const LIST_TAGS: [&str; 5] = [
        "article.entry",
        "section.entry",
        "div.entry",
        "li.entry",
        "tr.entry",
    ];

    fn allow_name(_: &str) -> bool {
        true
    }
    fn forbid_none(_: &str) -> bool {
        false
    }
    fn allow_literal(_: &str) -> bool {
        true
    }
    fn deny_name(_: &str) -> bool {
        false
    }
    fn forbid_all(_: &str) -> bool {
        true
    }
    fn deny_literal(_: &str) -> bool {
        false
    }

    fn project(raw: &Value, list: &str) -> Result<Value, String> {
        project_extra_field(raw, list, allow_name, forbid_none, allow_literal)
    }

    fn href_raw(list: &str, class: &str, name: &str) -> Value {
        json!({
            "id": "field_01-a",
            "name": name,
            "extractType": "ExtractHref",
            "selectorKind": "css",
            "useRelative": true,
            "relativeSelector": format!("a.{class}"),
            "absSelector": format!("{list} a.{class}"),
            "cleaners": [],
        })
    }

    fn simple_raw(extract_type: &str, name: &str) -> Value {
        json!({
            "id": "field_01-a",
            "name": name,
            "extractType": extract_type,
            "selectorKind": "css",
            "useRelative": false,
            "relativeSelector": "",
            "absSelector": "",
            "cleaners": [],
        })
    }

    fn fixed_raw(literal: &str) -> Value {
        let mut v = simple_raw("GenerateFixedValue", "固定值");
        v.as_object_mut()
            .unwrap()
            .insert("fixedValue".to_string(), Value::String(literal.to_string()));
        v
    }

    fn assert_err(result: Result<Value, String>) {
        match result {
            Ok(v) => panic!("expected error, got {v}"),
            Err(e) => assert_eq!(e, ERR_NOT_SUPPORTED),
        }
    }

    #[test]
    fn href_projection_article_basic() {
        let raw = href_raw("article.entry", "title-link", "标题链接");
        let out = project(&raw, "article.entry").unwrap();
        assert_eq!(
            out,
            json!({"name": "标题链接", "selector": "a.title-link", "extract": "href"})
        );
        assert_eq!(out.as_object().unwrap().len(), 3);
    }

    #[test]
    fn href_projection_all_authorized_list_tags() {
        for list in LIST_TAGS {
            let raw = href_raw(list, "Item_1-x", "列表项");
            assert_eq!(raw["absSelector"], format!("{list} a.Item_1-x"));
            let out = project(&raw, list).unwrap();
            assert_eq!(out["name"], "列表项");
            assert_eq!(out["selector"], "a.Item_1-x");
            assert_eq!(out["extract"], "href");
            let other = if list == "div.entry" {
                "section.entry"
            } else {
                "div.entry"
            };
            assert_err(project(&raw, other));
        }
        for bad_list in [
            "script.entry",
            "a.entry",
            "DIV.entry",
            "",
            "article div",
            "iframe.entry",
            "article",
            "div",
            "article.entry.extra",
            "article..entry",
            "article.entry ",
            " article.entry",
            "article.entry>a",
            "article.entry #x",
            "article.entry[href]",
            "article.entry:first-child",
            "ARTICLE.entry",
            "Article.entry",
            "article.1entry",
            "article.-entry",
            "article.",
            ".entry",
            "article.entry/sub",
            "article.token",
            "article.username",
            "article.user-password",
            "article.__proto__",
            "article.authorisation",
            "article.凭据",
        ] {
            assert_err(project(&href_raw("article.entry", "item", "字段"), bad_list));
        }
    }

    #[test]
    fn page_url_projection() {
        let raw = simple_raw("ExtractPageURL", "页面地址");
        let out = project(&raw, "div.entry").unwrap();
        assert_eq!(
            out,
            json!({"name": "页面地址", "selector": "", "extract": "page-url"})
        );
    }

    #[test]
    fn page_title_projection() {
        let raw = simple_raw("ExtractPageTitle", "页面标题");
        let out = project(&raw, "li.entry").unwrap();
        assert_eq!(
            out,
            json!({"name": "页面标题", "selector": "title", "extract": "page-title"})
        );
    }

    #[test]
    fn current_datetime_projection() {
        let raw = simple_raw("GenerateCurrentDateTime", "当前时间");
        let out = project(&raw, "tr.entry").unwrap();
        assert_eq!(
            out,
            json!({"name": "当前时间", "selector": "", "extract": "run-time"})
        );
    }

    #[test]
    fn fixed_value_preserves_literal_exactly() {
        for literal in [
            "  前后空格  ",
            "0012",
            "✎ 笔记 №① → ★",
            "  ",
            "0",
            "₀₁₂",
            " a ",
        ] {
            let raw = fixed_raw(literal);
            let out = project(&raw, "article.entry").unwrap();
            assert_eq!(out["name"], "固定值");
            assert_eq!(out["selector"], "");
            assert_eq!(out["extract"], "fixed");
            assert_eq!(out["literal"], literal);
            assert_eq!(out.as_object().unwrap().len(), 4);
        }
    }

    #[test]
    fn fixed_value_allows_empty_string_and_40_unicode_chars() {
        let out = project(&fixed_raw(""), "div.entry").unwrap();
        assert_eq!(out["literal"], "");

        let forty_emoji = "😀".repeat(40);
        assert_eq!(forty_emoji.chars().count(), 40);
        let out = project(&fixed_raw(&forty_emoji), "div.entry").unwrap();
        assert_eq!(out["literal"], forty_emoji);

        let forty_cjk = "字".repeat(40);
        assert_eq!(forty_cjk.chars().count(), 40);
        assert!(project(&fixed_raw(&forty_cjk), "div.entry").is_ok());

        let forty_one = format!("{}x", "字".repeat(40));
        assert_err(project(&fixed_raw(&forty_one), "div.entry"));
    }

    #[test]
    fn projection_is_exact_and_input_untouched() {
        let raw = href_raw("section.entry", "card", "卡片链接");
        let before = raw.clone();
        let out = project(&raw, "section.entry").unwrap();
        assert_eq!(raw, before);
        let obj = out.as_object().unwrap();
        assert_eq!(obj.len(), 3);
        assert!(obj.contains_key("name") && obj.contains_key("selector") && obj.contains_key("extract"));
        assert!(!obj.contains_key("id"));
        assert!(!obj.contains_key("absSelector"));
        assert!(!obj.contains_key("cleaners"));

        let fixed = fixed_raw(" 原样 ");
        let before = fixed.clone();
        let out = project(&fixed, "tr.entry").unwrap();
        assert_eq!(fixed, before);
        assert_eq!(out.as_object().unwrap().len(), 4);
    }

    #[test]
    fn name_and_id_boundaries_accepted() {
        let name_max = format!("{} a_1.", "字".repeat(43));
        assert_eq!(name_max.chars().count(), 48);
        assert!(project(&simple_raw("ExtractPageURL", &name_max), "article.entry").is_ok());

        let edge_name = format!("\u{3400}{}\u{9FFF}", "字".repeat(46));
        assert_eq!(edge_name.chars().count(), 48);
        assert!(project(&simple_raw("ExtractPageTitle", &edge_name), "article.entry").is_ok());

        assert!(project(&simple_raw("ExtractPageURL", "字"), "article.entry").is_ok());
        assert!(project(&href_raw("div.entry", "_A-z09", "字段 1"), "div.entry").is_ok());

        let mut id96 = String::from("9");
        while id96.len() < 96 {
            id96.push_str("a_-Z9");
        }
        id96.truncate(96);
        assert_eq!(id96.len(), 96);
        let mut raw = simple_raw("ExtractPageURL", "页面");
        raw["id"] = Value::String(id96);
        assert!(project(&raw, "div.entry").is_ok());
    }

    #[test]
    fn non_href_types_still_validate_list() {
        for extract_type in [
            "ExtractPageURL",
            "ExtractPageTitle",
            "GenerateCurrentDateTime",
        ] {
            for list in LIST_TAGS {
                assert!(project(&simple_raw(extract_type, "字段"), list).is_ok());
            }
            for bad_list in [
                "script.entry",
                "DIV.entry",
                "",
                "article div",
                "a.entry",
                "article",
                "section",
                "div",
                "li",
                "tr",
                "article.entry.extra",
                "article..entry",
                " article.entry",
                "article.entry ",
                "article.entry>a",
                "article.entry#x",
                "article.entry[href]",
                "ARTICLE.entry",
                "article.token",
                "article.password",
                "article.username",
                "article.凭据",
            ] {
                assert_err(project(&simple_raw(extract_type, "字段"), bad_list));
            }
        }
        for list in LIST_TAGS {
            assert!(project(&fixed_raw("固定"), list).is_ok());
        }
        assert_err(project(&fixed_raw("固定"), "iframe.entry"));
        assert_err(project(&fixed_raw("固定"), "table.entry"));
        assert_err(project(&fixed_raw("固定"), "article"));
    }

    #[test]
    fn rejects_non_object_raw() {
        for raw in [json!([]), json!("field"), json!(42), json!(null), json!(true)] {
            assert_err(project(&raw, "div.entry"));
        }
    }

    #[test]
    fn rejects_missing_keys() {
        for key in [
            "id",
            "name",
            "extractType",
            "selectorKind",
            "useRelative",
            "relativeSelector",
            "absSelector",
            "cleaners",
        ] {
            let mut raw = href_raw("article.entry", "item", "字段");
            let _ = raw.as_object_mut().unwrap().remove(key);
            assert_err(project(&raw, "article.entry"));
            let mut raw = fixed_raw("字面");
            let _ = raw.as_object_mut().unwrap().remove(key);
            assert_err(project(&raw, "article.entry"));
        }
        let mut raw = fixed_raw("字面");
        let _ = raw.as_object_mut().unwrap().remove("fixedValue");
        assert_err(project(&raw, "article.entry"));
    }

    #[test]
    fn rejects_extra_keys() {
        for key in [
            "script",
            "url",
            "headers",
            "cookies",
            "expression",
            "schedule",
            "enabled",
            "extract",
            "selector",
        ] {
            let mut raw = href_raw("article.entry", "item", "字段");
            raw.as_object_mut()
                .unwrap()
                .insert(key.to_string(), json!("x"));
            assert_err(project(&raw, "article.entry"));
        }
        for extract_type in [
            "ExtractPageURL",
            "ExtractPageTitle",
            "GenerateCurrentDateTime",
        ] {
            let mut raw = simple_raw(extract_type, "字段");
            raw.as_object_mut()
                .unwrap()
                .insert("fixedValue".to_string(), json!("x"));
            assert_err(project(&raw, "div.entry"));
        }
        for key in ["foo", "literal", "cleaners2"] {
            let mut raw = fixed_raw("字面");
            raw.as_object_mut()
                .unwrap()
                .insert(key.to_string(), json!("x"));
            assert_err(project(&raw, "div.entry"));
        }
    }

    #[test]
    fn rejects_fixed_value_wrong_type() {
        for bad in [
            json!(123),
            json!(null),
            json!(["字"]),
            json!({"v": "字"}),
            json!(true),
        ] {
            let mut raw = simple_raw("GenerateFixedValue", "固定值");
            raw.as_object_mut()
                .unwrap()
                .insert("fixedValue".to_string(), bad);
            assert_err(project(&raw, "div.entry"));
        }
    }

    #[test]
    fn rejects_invalid_id() {
        let long = "a".repeat(97);
        for bad in [
            "",
            "_abc",
            "-abc",
            "a b",
            "a.b",
            "a:b",
            "字段",
            "a\n",
            "a/b",
            long.as_str(),
        ] {
            let mut raw = simple_raw("ExtractPageURL", "字段");
            raw["id"] = Value::String(bad.to_string());
            assert_err(project(&raw, "div.entry"));
        }
        let mut raw = simple_raw("ExtractPageURL", "字段");
        raw["id"] = json!(123);
        assert_err(project(&raw, "div.entry"));
    }

    #[test]
    fn rejects_invalid_name_shape() {
        let long = "字".repeat(49);
        let bad_names = [
            "",
            " ",
            " 前导",
            "尾随 ",
            "前 导 ",
            long.as_str(),
            "a/b",
            "a@b",
            "a+b",
            "a:b",
            "a\tb",
            "a\nb",
            "表情😀",
            "かな",
            "！",
            "\u{33FF}",
            "a\u{00A0}b",
        ];
        for bad in bad_names {
            assert_err(project(&simple_raw("ExtractPageURL", bad), "div.entry"));
            assert_err(project(&href_raw("div.entry", "item", bad), "div.entry"));
        }
        let mut raw = simple_raw("ExtractPageURL", "字段");
        raw["name"] = json!(123);
        assert_err(project(&raw, "div.entry"));
    }

    #[test]
    fn rejects_sensitive_names() {
        let bad_names = [
            "密码",
            "登录密码",
            "口令",
            "密钥",
            "私钥",
            "凭证",
            "凭据",
            "账号",
            "帐号",
            "账户",
            "帐户",
            "令牌",
            "验证码",
            "password",
            "userPassword",
            "pass_word",
            "pass-word",
            "pass.word",
            "PWD",
            "Passwd",
            "passcode",
            "token",
            "my Token",
            "credential",
            "account",
            "username",
            "user_name",
            "user-name",
            "secret",
            "login",
            "user-login",
            "captcha",
            "authorization",
            "authorisation",
            "oauth",
            "bearer",
            "cookie",
            "session",
            "csrf",
            "xsrf",
            "api key",
            "API-Key",
            "api_key",
            "apikey",
            "private key",
            "private_key",
            "private-key",
            "access key",
            "constructor",
            "prototype",
            "__proto__",
            "proto_type",
            "my-constructor",
        ];
        for bad in bad_names {
            assert_err(project(&href_raw("article.entry", "item", bad), "article.entry"));
            assert_err(project(&simple_raw("ExtractPageTitle", bad), "article.entry"));
        }
    }

    #[test]
    fn rejects_non_css_selector_kind() {
        for bad in [
            json!("xpath"),
            json!("CSS"),
            json!(""),
            json!("css "),
            json!(1),
            json!(null),
            json!(["css"]),
        ] {
            let mut raw = href_raw("article.entry", "item", "字段");
            raw["selectorKind"] = bad;
            assert_err(project(&raw, "article.entry"));
        }
    }

    #[test]
    fn rejects_cleaners_other_than_empty_array() {
        for bad in [
            json!(["trim"]),
            json!([""]),
            json!([null]),
            json!(null),
            json!({}),
            json!("[]"),
            json!(0),
            json!(true),
        ] {
            let mut raw = href_raw("article.entry", "item", "字段");
            raw["cleaners"] = bad;
            assert_err(project(&raw, "article.entry"));
        }
    }

    #[test]
    fn rejects_invalid_href_selectors_and_links() {
        let long_class = format!("a.{}", "a".repeat(34));
        let bad_relatives = [
            "div.item",
            "a",
            "a.",
            "a.1item",
            "a.-item",
            "a.item span",
            "a.item>span",
            "a.item ",
            " a.item",
            "a.item:hover",
            "a.item.css",
            "a.item[href]",
            "a.item[href^='http']",
            "a.item<script>",
            "javascript:alert(1)",
            "https://evil.example/a.item",
            "//evil.example/a.item",
            "a.item https://evil.example",
            "a.item\u{0000}",
            long_class.as_str(),
        ];
        for bad in bad_relatives {
            let mut raw = href_raw("article.entry", "item", "字段");
            raw["relativeSelector"] = Value::String(bad.to_string());
            raw["absSelector"] = Value::String(format!("article.entry {bad}"));
            assert_err(project(&raw, "article.entry"));
        }

        let bad_absolutes = [
            "article.entry a.item extra",
            "article.entry  a.item",
            " article.entry a.item",
            "article.entry a.item ",
            "ARTICLE.entry a.item",
            "div.entry a.item",
            "div a.item",
            "article a.item",
            "article.entry a.item https://evil.example",
            "https://evil.example a.item",
            "//evil.example/article.entry a.item",
            "article.entry a.other",
            "a.item",
            "article.entry",
            "article",
            "",
        ];
        for bad in bad_absolutes {
            let mut raw = href_raw("article.entry", "item", "字段");
            raw["absSelector"] = Value::String(bad.to_string());
            assert_err(project(&raw, "article.entry"));
        }

        for bad in [
            "a.../etc/passwd",
            "a.item/../secret",
            "a.item?next=https://evil.example",
        ] {
            let mut raw = href_raw("article.entry", "item", "字段");
            raw["relativeSelector"] = Value::String(bad.to_string());
            raw["absSelector"] = Value::String(format!("article.entry {bad}"));
            assert_err(project(&raw, "article.entry"));
        }
    }

    #[test]
    fn rejects_sensitive_and_forbidden_class() {
        for class in [
            "token",
            "pass_word",
            "user-password",
            "secret",
            "login_link",
            "account",
            "username",
            "authorisation",
            "__proto__",
            "constructor-x",
            "prototype",
            "captcha_img",
            "api_key",
            "private-key",
            "credential",
            "authorization",
            "cookie",
            "my.session",
            "1bad",
            "-bad",
            "",
        ] {
            let raw = href_raw("article.entry", class, "字段");
            assert_err(project(&raw, "article.entry"));
        }

        let ok_class = format!("C{}", "a".repeat(32));
        assert_eq!(ok_class.len(), 33);
        let raw = href_raw("div.entry", &ok_class, "字段");
        assert!(project(&raw, "div.entry").is_ok());

        let forbidden = |s: &str| s.contains("blocked");
        let raw = href_raw("div.entry", "blocked-item", "正常字段");
        assert_err(project_extra_field(
            &raw,
            "div.entry",
            allow_name,
            forbidden,
            allow_literal,
        ));
    }

    #[test]
    fn rejects_wrong_use_relative() {
        let mut raw = href_raw("article.entry", "item", "字段");
        raw["useRelative"] = json!(false);
        assert_err(project(&raw, "article.entry"));

        for extract_type in [
            "ExtractPageURL",
            "ExtractPageTitle",
            "GenerateCurrentDateTime",
        ] {
            let mut raw = simple_raw(extract_type, "字段");
            raw["useRelative"] = json!(true);
            assert_err(project(&raw, "article.entry"));
        }
        let mut raw = fixed_raw("字面");
        raw["useRelative"] = json!(true);
        assert_err(project(&raw, "article.entry"));

        for bad in [json!("true"), json!(1), json!(0), json!(null), json!([])] {
            let mut raw = simple_raw("ExtractPageURL", "字段");
            raw["useRelative"] = bad.clone();
            assert_err(project(&raw, "article.entry"));
            let mut raw = href_raw("article.entry", "item", "字段");
            raw["useRelative"] = bad;
            assert_err(project(&raw, "article.entry"));
        }
    }

    #[test]
    fn rejects_non_empty_selectors_for_non_href() {
        for extract_type in [
            "ExtractPageURL",
            "ExtractPageTitle",
            "GenerateCurrentDateTime",
        ] {
            for (rel, abs) in [("a.x", ""), ("", "div"), (" ", ""), ("", " "), ("title", "")] {
                let mut raw = simple_raw(extract_type, "字段");
                raw["relativeSelector"] = json!(rel);
                raw["absSelector"] = json!(abs);
                assert_err(project(&raw, "div.entry"));
            }
        }
        for (rel, abs) in [("a.x", ""), ("", "div"), (" ", "")] {
            let mut raw = fixed_raw("字面");
            raw["relativeSelector"] = json!(rel);
            raw["absSelector"] = json!(abs);
            assert_err(project(&raw, "div.entry"));
        }
    }

    #[test]
    fn rejects_invalid_fixed_literals() {
        let bad_literals = [
            "字".repeat(41),
            "a".repeat(41),
            "行\n换行".to_string(),
            "回\r车".to_string(),
            "制\t表".to_string(),
            "\u{0000}".to_string(),
            "\u{0007}".to_string(),
            "\u{007F}".to_string(),
            "\u{0085}".to_string(),
            "\u{009F}".to_string(),
            "my-password".to_string(),
            "token=abc123".to_string(),
            "登录密码".to_string(),
            "API KEY: 123".to_string(),
            "  __proto__  ".to_string(),
            "constructor".to_string(),
            "username: admin".to_string(),
            "authorisation=1".to_string(),
            "凭据".to_string(),
            "帐号".to_string(),
            "帐户".to_string(),
            "私钥".to_string(),
        ];
        for bad in &bad_literals {
            assert_err(project(&fixed_raw(bad), "div.entry"));
        }
    }

    #[test]
    fn rejects_unknown_types_and_scripts() {
        for bad in [
            "ExtractText",
            "extractHref",
            "extracthref",
            "RunScript",
            "Script",
            "eval",
            "GenerateTimestamp",
            "ExtractHTML",
            "",
            "fixed",
        ] {
            let raw = simple_raw(bad, "字段");
            assert_err(project(&raw, "article.entry"));
        }
        let mut raw = href_raw("article.entry", "item", "字段");
        raw.as_object_mut().unwrap().insert(
            "script".to_string(),
            json!("fetch('https://evil.example')"),
        );
        assert_err(project(&raw, "article.entry"));
    }

    #[test]
    fn rejects_callback_denials() {
        let href = href_raw("article.entry", "item", "字段");
        assert_err(project_extra_field(
            &href,
            "article.entry",
            deny_name,
            forbid_none,
            allow_literal,
        ));
        assert_err(project_extra_field(
            &href,
            "article.entry",
            allow_name,
            forbid_all,
            allow_literal,
        ));

        let simple = simple_raw("ExtractPageTitle", "字段");
        assert_err(project_extra_field(
            &simple,
            "article.entry",
            deny_name,
            forbid_none,
            allow_literal,
        ));
        assert_err(project_extra_field(
            &simple,
            "article.entry",
            allow_name,
            forbid_all,
            allow_literal,
        ));

        let fixed = fixed_raw("正常字面");
        assert_err(project_extra_field(
            &fixed,
            "div.entry",
            allow_name,
            forbid_none,
            deny_literal,
        ));
        assert_err(project_extra_field(
            &fixed,
            "div.entry",
            deny_name,
            forbid_none,
            allow_literal,
        ));
        assert_err(project_extra_field(
            &fixed,
            "div.entry",
            allow_name,
            forbid_all,
            allow_literal,
        ));
        assert!(project_extra_field(&fixed, "div.entry", allow_name, forbid_none, allow_literal).is_ok());
    }

    #[test]
    fn errors_use_single_message() {
        let err = project_extra_field(&json!({}), "div.entry", allow_name, forbid_none, allow_literal)
            .unwrap_err();
        assert_eq!(err, "scheduled-fields-not-supported");
        let err = project(&href_raw("article.entry", "item", "密码"), "article.entry").unwrap_err();
        assert_eq!(err, "scheduled-fields-not-supported");
    }

    #[test]
    fn rejects_bare_and_malformed_lists() {
        let bare = ["article", "section", "div", "li", "tr"];
        for tag in bare {
            assert_err(project(&href_raw("article.entry", "item", "字段"), tag));
            assert_err(project(&simple_raw("ExtractPageURL", "字段"), tag));
            assert_err(project(&simple_raw("ExtractPageTitle", "字段"), tag));
            assert_err(project(&simple_raw("GenerateCurrentDateTime", "字段"), tag));
            assert_err(project(&fixed_raw("字面"), tag));
        }

        let list33 = format!("article.A{}", "b".repeat(32));
        assert_eq!(list33.len(), "article.".len() + 33);
        let raw = href_raw(&list33, "item", "字段");
        assert!(project(&raw, &list33).is_ok());

        let malformed_owned = [
            format!("article.{}", "a".repeat(34)),
            format!("article.{}", "字".repeat(2)),
            "article.".to_string(),
            ".entry".to_string(),
            "article..entry".to_string(),
            "article.entry.secondary".to_string(),
            "article.entry>a".to_string(),
            "article.entry a".to_string(),
            "article.entry\u{0009}".to_string(),
            "article.entry#id".to_string(),
            "article.entry[href]".to_string(),
            "article.entry(href)".to_string(),
            " article.entry".to_string(),
            "article.entry ".to_string(),
            "ARTICLE.entry".to_string(),
            "Article.entry".to_string(),
            "article.1entry".to_string(),
            "article.-entry".to_string(),
            "article._".to_string() + "a".repeat(33).as_str(),
        ];
        for bad in &malformed_owned {
            assert_err(project(&href_raw("article.entry", "item", "字段"), bad));
            assert_err(project(&simple_raw("ExtractPageURL", "字段"), bad));
            assert_err(project(&fixed_raw("字面"), bad));
        }
        // `article._` + 33 chars is a 34-char class -> rejected; 33-char class is allowed.
        let list33_underscore = format!("article._{}", "a".repeat(32));
        assert_eq!(list33_underscore.len(), "article.".len() + 33);
        let raw = href_raw(&list33_underscore, "item", "字段");
        assert!(project(&raw, &list33_underscore).is_ok());

        let sensitive_lists = [
            "article.token",
            "article.username",
            "article.user_name",
            "article.user-name",
            "article.password",
            "article.pass_word",
            "article.authorisation",
            "article.authorization",
            "article.credential",
            "article.account",
            "article.secret",
            "article.login",
            "article.captcha",
            "article.api-key",
            "article.api_key",
            "article.private-key",
            "article.private_key",
            "article.cookie",
            "article.session",
            "article.csrf",
            "article.__proto__",
            "article.constructor",
            "article.prototype",
            "article.凭据",
            "article.帐号",
            "article.帐户",
            "article.私钥",
            "article.密码",
        ];
        for bad in sensitive_lists {
            assert_err(project(&href_raw("article.entry", "item", "字段"), bad));
            assert_err(project(&simple_raw("ExtractPageURL", "字段"), bad));
            assert_err(project(&simple_raw("ExtractPageTitle", "字段"), bad));
            assert_err(project(&simple_raw("GenerateCurrentDateTime", "字段"), bad));
            assert_err(project(&fixed_raw("字面"), bad));
        }
    }

    #[test]
    fn rejects_forbidden_list_class_callback() {
        let forbidden = |s: &str| s.contains("blocked");
        for extract_type in [
            "ExtractPageURL",
            "ExtractPageTitle",
            "GenerateCurrentDateTime",
        ] {
            let raw = simple_raw(extract_type, "字段");
            assert_err(project_extra_field(
                &raw,
                "article.blocked-entry",
                allow_name,
                forbidden,
                allow_literal,
            ));
        }
        let fixed = fixed_raw("字面");
        assert_err(project_extra_field(
            &fixed,
            "div.blocked",
            allow_name,
            forbidden,
            allow_literal,
        ));
        let href = href_raw("article.blocked-entry", "item", "字段");
        assert_err(project_extra_field(
            &href,
            "article.blocked-entry",
            allow_name,
            forbidden,
            allow_literal,
        ));
        // A non-blocked list class passes the same callback.
        let ok = href_raw("article.entry", "item", "字段");
        assert!(project_extra_field(
            &ok,
            "article.entry",
            allow_name,
            forbidden,
            allow_literal
        )
        .is_ok());
    }
}