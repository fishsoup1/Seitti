//! Pure reviewed ordinary bounded pager shape; no network or launch.
use serde_json::{Value, json};
use std::collections::HashSet;

const ERR: &str = "scheduled-pager-not-supported";

const NODE_KEYS: &[&str] = &[
    "id",
    "name",
    "type",
    "loopType",
    "locator",
    "maxIterations",
    "paginationMode",
    "children",
    "ordinaryDeclaredTarget",
    "ordinaryApprovedPagerPaths",
];

const CLICK_KEYS: &[&str] = &[
    "id",
    "name",
    "type",
    "useLoopItem",
    "ajaxLoad",
    "ajaxTimeoutSec",
    "locator",
];

const XPATH_PREFIX: &str =
    "//a[contains(concat(' ', normalize-space(@class), ' '), ' ";
const XPATH_SUFFIX: &str = " ')]";

fn fail<T>() -> Result<T, String> {
    Err(ERR.to_owned())
}

pub fn review_fixed_pager<'a>(
    node: &'a Value,
    seeds: &[&str],
    forbidden: fn(&str) -> bool,
) -> Result<Option<(&'a Value, Value)>, String> {
    let obj = match node.as_object() {
        Some(obj) => obj,
        None => return Ok(None),
    };

    let is_fixed = obj.get("type").and_then(Value::as_str) == Some("loop")
        && obj.get("loopType").and_then(Value::as_str) == Some("FixedItem");

    if !is_fixed {
        if obj.contains_key("ordinaryApprovedPagerPaths") {
            return fail();
        }
        return Ok(None);
    }

    if obj.keys().any(|key| !NODE_KEYS.contains(&key.as_str())) {
        return fail();
    }

    if obj.get("paginationMode").and_then(Value::as_str) != Some("fixed") {
        return fail();
    }

    let children = match obj.get("children").and_then(Value::as_array) {
        Some(children) if children.len() == 2 => children,
        _ => return fail(),
    };

    let list_node: &'a Value = &children[0];
    let list_ok = list_node.as_object().map_or(false, |child| {
        child.get("type").and_then(Value::as_str) == Some("loop")
            && child.get("loopType").and_then(Value::as_str) == Some("VariableItemList")
    });
    if !list_ok {
        return fail();
    }

    let outer_css = match obj.get("locator").and_then(parse_locator) {
        Some(css) => css,
        None => return fail(),
    };

    let click = match children[1].as_object() {
        Some(click) => click,
        None => return fail(),
    };
    if click.keys().any(|key| !CLICK_KEYS.contains(&key.as_str())) {
        return fail();
    }
    if click.get("type").and_then(Value::as_str) != Some("click") {
        return fail();
    }
    if click.get("useLoopItem").and_then(Value::as_bool) != Some(true) {
        return fail();
    }
    match click.get("ajaxLoad") {
        None => {}
        Some(value) if value.as_bool() == Some(false) => {}
        _ => return fail(),
    }
    match click.get("ajaxTimeoutSec") {
        None => {}
        Some(value) if value.as_u64() == Some(10) => {}
        _ => return fail(),
    }

    let click_css = match click.get("locator").and_then(parse_locator) {
        Some(css) => css,
        None => return fail(),
    };
    if click_css != outer_css {
        return fail();
    }
    if forbidden(&outer_css) || has_sensitive(&outer_css) {
        return fail();
    }

    if seeds.len() != 1 {
        return fail();
    }
    let seed = seeds[0];
    if !valid_path(seed) || forbidden(seed) || has_sensitive(seed) {
        return fail();
    }

    let max_iterations = match obj.get("maxIterations").and_then(Value::as_u64) {
        Some(value) => value,
        None => return fail(),
    };
    let raw_paths = match obj.get("ordinaryApprovedPagerPaths").and_then(Value::as_array) {
        Some(paths) => paths,
        None => return fail(),
    };
    if raw_paths.len() < 2
        || raw_paths.len() > 30
        || max_iterations != raw_paths.len() as u64
    {
        return fail();
    }

    let mut approved: Vec<&str> = Vec::with_capacity(raw_paths.len());
    let mut seen: HashSet<&str> = HashSet::with_capacity(raw_paths.len());
    for raw in raw_paths {
        let path = match raw.as_str() {
            Some(path) => path,
            None => return fail(),
        };
        if !valid_path(path) || !seen.insert(path) {
            return fail();
        }
        if forbidden(path) || has_sensitive(path) {
            return fail();
        }
        approved.push(path);
    }

    if approved.first().copied() != Some(seed) {
        return fail();
    }

    let declared_target = match obj.get("ordinaryDeclaredTarget").and_then(Value::as_str) {
        Some(target) => target,
        None => return fail(),
    };
    if approved.get(1).copied() != Some(declared_target) {
        return fail();
    }

    Ok(Some((
        list_node,
        json!({
            "next": outer_css,
            "maxPages": raw_paths.len(),
            "declaredTarget": declared_target,
            "approvedPaths": approved,
        }),
    )))
}

fn parse_locator(value: &Value) -> Option<String> {
    let obj = value.as_object()?;
    if obj.len() != 2 {
        return None;
    }
    let kind = obj.get("kind")?.as_str()?;
    let raw = obj.get("value")?.as_str()?;

    let class = match kind {
        "css" => raw.strip_prefix("a.")?,
        "xpath" => raw
            .strip_prefix(XPATH_PREFIX)?
            .strip_suffix(XPATH_SUFFIX)?,
        _ => return None,
    };

    if !valid_class(class) {
        return None;
    }
    Some(format!("a.{class}"))
}

fn valid_class(class: &str) -> bool {
    if !class.is_ascii() || class.is_empty() || class.len() > 33 {
        return false;
    }
    let bytes = class.as_bytes();
    if !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
}

fn valid_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 160 || !path.is_ascii() {
        return false;
    }
    let stem = match path.strip_suffix(".html") {
        Some(stem) => stem,
        None => return false,
    };
    if stem.len() < 2 || !stem.starts_with('/') || stem.ends_with('/') {
        return false;
    }
    stem[1..].split('/').all(|segment| {
        !segment.is_empty()
            && segment
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    })
}

fn has_sensitive(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    const WORDS: &[&str] = &[
        "credential",
        "password",
        "passwd",
        "username",
        "session",
        "token",
        "secret",
        "account",
        "cookie",
        "authorization",
        "authorisation",
    ];
    WORDS.iter().any(|word| lower.contains(*word))
        || lower.contains("apikey")
        || lower.contains("api-key")
        || lower.contains("api_key")
        || lower.contains("privatekey")
        || lower.contains("private-key")
        || lower.contains("private_key")
}

#[cfg(test)]
#[path="ordinary_schedule_fixed_pager_tests.rs"] mod tests;
