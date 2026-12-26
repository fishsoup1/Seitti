use serde_json::{json, Map, Value};
use std::collections::HashSet;

const ENGINE_ONLY: &str = "scheduled-json-static-engine-only";
const REVIEW_INVALID: &str = "scheduled-json-review-invalid";

fn review_invalid() -> String {
    REVIEW_INVALID.to_owned()
}

pub fn project_json(
    owner: &str,
    name: &str,
    site: &str,
    engine: &str,
    urls: &Value,
    doc: &Value,
    public_name: fn(&str) -> bool,
    forbidden: fn(&str) -> bool,
) -> Result<Value, String> {
    if engine != "scrapy" {
        return Err(ENGINE_ONLY.to_owned());
    }

    let parsed = parse_urls(urls).ok_or_else(review_invalid)?;
    let validated = validate_doc(doc, &parsed, public_name, forbidden)
        .ok_or_else(review_invalid)?;

    let fields: Vec<Value> = validated
        .fields
        .iter()
        .map(|(field_name, selector)| {
            json!({
                "name": field_name,
                "selector": selector,
            })
        })
        .collect();

    Ok(json!({
        "format": "public-json",
        "name": name,
        "sourceTaskId": owner,
        "origin": parsed.origin,
        "siteId": site,
        "paths": parsed.paths,
        "engine": "scrapy",
        "list": validated.items_path,
        "fields": fields,
        "timeoutMs": validated.timeout_sec * 1000,
        "maxRowsPerPage": 250,
        "authorized": true,
    }))
}

struct ParsedUrls {
    origin: String,
    first_url: String,
    paths: Vec<String>,
}

struct ValidatedDoc {
    items_path: String,
    fields: Vec<(String, String)>,
    timeout_sec: u64,
}

fn parse_urls(urls: &Value) -> Option<ParsedUrls> {
    let array = urls.as_array()?;
    if array.is_empty() || array.len() > 30 {
        return None;
    }

    let mut origin: Option<String> = None;
    let mut first_url: Option<String> = None;
    let mut seen_paths = HashSet::with_capacity(array.len());
    let mut paths = Vec::with_capacity(array.len());

    for item in array {
        let raw = item.as_str()?;
        let (item_origin, path) = parse_static_json_url(raw)?;

        if origin.as_deref().is_none() {
            origin = Some(item_origin);
            first_url = Some(raw.to_owned());
        } else if origin.as_deref() != Some(item_origin.as_str()) {
            return None;
        }

        if !seen_paths.insert(path.to_owned()) {
            return None;
        }
        paths.push(path.to_owned());
    }

    Some(ParsedUrls {
        origin: origin?,
        first_url: first_url?,
        paths,
    })
}

const URL_PREFIX: &str = "http://127.0.0.1:";

fn parse_static_json_url(raw: &str) -> Option<(String, &str)> {
    let rest = raw.strip_prefix(URL_PREFIX)?;
    let slash = rest.find('/')?;
    let port_text = &rest[..slash];

    if port_text.len() != 5 || !port_text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }

    let port: u32 = port_text.parse().ok()?;
    if !(49152..=65535).contains(&port) {
        return None;
    }

    let path = &rest[slash..];
    validate_url_path(path)?;

    Some((format!("{}{}", URL_PREFIX, port_text), path))
}

fn validate_url_path(path: &str) -> Option<()> {
    if !path.starts_with('/') || path.chars().count() > 160 {
        return None;
    }

    let body = &path[1..];
    if body.is_empty() {
        return None;
    }

    let mut segments = body.split('/').peekable();
    while let Some(segment) = segments.next() {
        if segment.is_empty() {
            return None;
        }

        if segments.peek().is_none() {
            let stem = segment.strip_suffix(".json")?;
            if stem.is_empty() || !stem.bytes().all(is_url_segment_byte) {
                return None;
            }
        } else if !segment.bytes().all(is_url_segment_byte) {
            return None;
        }
    }

    Some(())
}

fn is_url_segment_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

fn validate_doc(
    doc: &Value,
    parsed: &ParsedUrls,
    public_name: fn(&str) -> bool,
    forbidden: fn(&str) -> bool,
) -> Option<ValidatedDoc> {
    let doc_obj = doc.as_object()?;
    require_allowed_keys(
        doc_obj,
        &["version", "name", "enginePolicy", "settings", "root"],
    )?;

    for key in ["version", "name", "enginePolicy", "settings", "root"] {
        if !doc_obj.contains_key(key) {
            return None;
        }
    }

    if doc_obj.get("version").and_then(Value::as_str) != Some("2.0") {
        return None;
    }
    if !doc_obj.get("name")?.is_string() {
        return None;
    }
    match doc_obj.get("enginePolicy")?.as_str()? {
        "auto" | "scrapy" => {}
        _ => return None,
    }

    let settings = doc_obj.get("settings")?.as_object()?;
    require_allowed_keys(settings, &["timeoutSec", "disableImages", "dedupFields"])?;

    let settings_timeout = match settings.get("timeoutSec") {
        Some(value) => Some(parse_timeout_sec(value)?),
        None => None,
    };

    if let Some(value) = settings.get("disableImages") {
        if !value.is_boolean() {
            return None;
        }
    }

    if !settings.get("dedupFields")?.as_array()?.is_empty() {
        return None;
    }

    let root = doc_obj.get("root")?.as_object()?;
    require_allowed_keys(
        root,
        &[
            "id",
            "name",
            "type",
            "url",
            "children",
            "timeoutSec",
            "blockPopup",
            "jsonApi",
        ],
    )?;

    if root.get("type")?.as_str()? != "navigate" {
        return None;
    }
    if root.get("url")?.as_str()? != parsed.first_url.as_str() {
        return None;
    }
    if !root.get("children")?.as_array()?.is_empty() {
        return None;
    }

    for key in ["id", "name"] {
        if let Some(value) = root.get(key) {
            if !value.is_string() {
                return None;
            }
        }
    }

    let root_timeout = match root.get("timeoutSec") {
        Some(value) => Some(parse_timeout_sec(value)?),
        None => None,
    };

    if let Some(value) = root.get("blockPopup") {
        if !value.is_boolean() {
            return None;
        }
    }

    let timeout_sec = root_timeout.or(settings_timeout)?;

    let json_api = root.get("jsonApi")?.as_object()?;
    require_exact_keys(json_api, &["enabled", "itemsPath", "publicFields"])?;

    if !matches!(json_api.get("enabled"), Some(Value::Bool(true))) {
        return None;
    }

    let items_path = json_api.get("itemsPath")?.as_str()?;
    validate_pointer(items_path, true, forbidden)?;

    let public_fields = json_api.get("publicFields")?.as_array()?;
    if public_fields.is_empty() || public_fields.len() > 12 {
        return None;
    }

    let mut fields = Vec::with_capacity(public_fields.len());
    let mut seen_names = HashSet::with_capacity(public_fields.len());
    let mut seen_paths = HashSet::with_capacity(public_fields.len());

    for field in public_fields {
        let field_obj = field.as_object()?;
        require_exact_keys(field_obj, &["name", "path"])?;

        let field_name = field_obj.get("name")?.as_str()?;
        let name_is_public = public_name(field_name);
        if is_sensitive_auth_name(field_name) || !name_is_public {
            return None;
        }

        let pointer = field_obj.get("path")?.as_str()?;
        validate_pointer(pointer, false, forbidden)?;

        if !seen_names.insert(field_name.to_owned()) {
            return None;
        }
        if !seen_paths.insert(pointer.to_owned()) {
            return None;
        }

        fields.push((field_name.to_owned(), pointer.to_owned()));
    }

    Some(ValidatedDoc {
        items_path: items_path.to_owned(),
        fields,
        timeout_sec,
    })
}

fn require_allowed_keys(obj: &Map<String, Value>, allowed: &[&str]) -> Option<()> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return None;
        }
    }
    Some(())
}

fn require_exact_keys(obj: &Map<String, Value>, keys: &[&str]) -> Option<()> {
    if obj.len() != keys.len() {
        return None;
    }
    require_allowed_keys(obj, keys)
}

fn parse_timeout_sec(value: &Value) -> Option<u64> {
    let seconds = value.as_u64()?;
    if (1..=120).contains(&seconds) {
        Some(seconds)
    } else {
        None
    }
}

fn validate_pointer(
    pointer: &str,
    allow_empty: bool,
    forbidden: fn(&str) -> bool,
) -> Option<()> {
    if pointer.is_empty() {
        return if allow_empty { Some(()) } else { None };
    }

    if pointer.chars().count() > 180 {
        return None;
    }

    let body = pointer.strip_prefix('/')?;
    if body.is_empty() {
        return None;
    }

    let mut segment_count = 0usize;
    for key in body.split('/') {
        segment_count += 1;
        if segment_count > 6 || key.is_empty() {
            return None;
        }

        let key_len = key.chars().count();
        if key_len == 0 || key_len > 48 {
            return None;
        }

        let mut chars = key.chars();
        let first = chars.next()?;
        if !is_pointer_key_first(first) {
            return None;
        }
        if !chars.all(is_pointer_key_rest) {
            return None;
        }

        if is_rejected_key(key, forbidden) {
            return None;
        }
    }

    Some(())
}

fn is_pointer_key_first(ch: char) -> bool {
    ch == '_'
        || ch.is_ascii_alphabetic()
        || ('\u{4E00}'..='\u{9FFF}').contains(&ch)
}

fn is_pointer_key_rest(ch: char) -> bool {
    is_pointer_key_first(ch) || ch.is_ascii_digit() || ch == '-'
}

fn is_rejected_key(key: &str, forbidden: fn(&str) -> bool) -> bool {
    if forbidden(key) {
        return true;
    }

    let lower = key.to_ascii_lowercase();
    if is_sensitive_auth_name(key) { return true; }
    matches!(
        lower.as_str(),
        "__proto__"
            | "constructor"
            | "prototype"
            | "authorization"
            | "authorisation"
            | "api-key"
            | "api_key"
            | "private-key"
            | "private_key"
    )
}

fn is_sensitive_auth_name(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    low.contains("authorization") || low.contains("authorisation")
}

#[cfg(test)]
#[path="ordinary_schedule_json_tests.rs"] mod tests;
