use serde_json::{json, Map, Value};
use std::collections::HashSet;
#[path="ordinary_schedule_extra_module/lib.rs"] mod extra;

const ERROR: &str = "scheduled-fields-not-supported";

const FIELD_KEYS: &[&str] = &[
    "id",
    "name",
    "extractType",
    "selectorKind",
    "useRelative",
    "relativeSelector",
    "absSelector",
    "cleaners",
    "allowDefault",
    "defaultValue",
];

fn invalid<T>() -> Result<T, String> {
    Err(ERROR.to_owned())
}

fn allowed_tag(tag: &str, is_row: bool, td_allowed: bool) -> bool {
    matches!(
        tag,
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "p" | "span" | "strong" | "time"
    ) || (is_row && td_allowed && tag == "td")
}

fn valid_selector(
    selector: &str,
    is_row: bool,
    td_allowed: bool,
    forbidden: fn(&str) -> bool,
) -> bool {
    let Some((tag, class)) = selector.split_once('.') else {
        return false;
    };

    if !allowed_tag(tag, is_row, td_allowed) {
        return false;
    }

    let bytes = class.as_bytes();
    if bytes.is_empty() || bytes.len() > 33 {
        return false;
    }
    if !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return false;
    }
    if !bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
    {
        return false;
    }

    !forbidden(class)
}

fn project_cleaner(raw: &Value, literal_ok: fn(&str) -> bool) -> Result<Value, String> {
    let Some(obj) = raw.as_object() else {
        return invalid();
    };
    let Some(kind) = obj.get("type").and_then(Value::as_str) else {
        return invalid();
    };

    match kind {
        "Trim" | "HtmlDecode" => {
            if obj.len() != 1 {
                return invalid();
            }
            Ok(json!({ "type": kind }))
        }
        "Replace" => {
            if obj.len() != 3 {
                return invalid();
            }
            let Some(find) = obj.get("find").and_then(Value::as_str) else {
                return invalid();
            };
            let Some(replace) = obj.get("replace").and_then(Value::as_str) else {
                return invalid();
            };
            if find.is_empty() || !literal_ok(find) || !literal_ok(replace) {
                return invalid();
            }
            Ok(json!({
                "type": "Replace",
                "find": find,
                "replace": replace
            }))
        }
        "AddPrefix" => {
            if obj.len() != 2 {
                return invalid();
            }
            let Some(prefix) = obj.get("prefix").and_then(Value::as_str) else {
                return invalid();
            };
            if !literal_ok(prefix) {
                return invalid();
            }
            Ok(json!({ "type": "AddPrefix", "prefix": prefix }))
        }
        "AddSuffix" => {
            if obj.len() != 2 {
                return invalid();
            }
            let Some(suffix) = obj.get("suffix").and_then(Value::as_str) else {
                return invalid();
            };
            if !literal_ok(suffix) {
                return invalid();
            }
            Ok(json!({ "type": "AddSuffix", "suffix": suffix }))
        }
        _ => invalid(),
    }
}

pub fn review_html_fields(
    value: &Value,
    list: &str,
    name_ok: fn(&str) -> bool,
    forbidden: fn(&str) -> bool,
    literal_ok: fn(&str) -> bool,
) -> Result<Vec<Value>, String> {
    let Some(fields) = value.as_array() else {
        return invalid();
    };
    if fields.is_empty() || fields.len() > 12 {
        return invalid();
    }

    let td_allowed = list.starts_with("tr.");
    let mut seen_names = HashSet::new();
    let mut required_count = 0usize;
    let mut has_href = false;
    let mut projected_fields = Vec::with_capacity(fields.len());

    for raw_field in fields {
        if raw_field.get("extractType").and_then(Value::as_str) != Some("ExtractText") {
            let projected = extra::project_extra_field(raw_field, list, name_ok, forbidden, literal_ok)?;
            let name = raw_field["name"].as_str().ok_or(ERROR)?;
            if !seen_names.insert(name) || projected["extract"] == "href" && has_href {
                return invalid();
            }
            has_href |= projected["extract"] == "href";
            required_count += 1;
            projected_fields.push(projected);
            continue;
        }
        let Some(obj) = raw_field.as_object() else {
            return invalid();
        };

        if obj.keys().any(|key| !FIELD_KEYS.contains(&key.as_str())) {
            return invalid();
        }

        let Some(name) = obj.get("name").and_then(Value::as_str) else {
            return invalid();
        };
        if !name_ok(name) || !seen_names.insert(name) {
            return invalid();
        }

        if obj.get("extractType").and_then(Value::as_str) != Some("ExtractText") {
            return invalid();
        }
        if obj.get("selectorKind").and_then(Value::as_str) != Some("css") {
            return invalid();
        }

        let Some(is_row) = obj.get("useRelative").and_then(Value::as_bool) else {
            return invalid();
        };

        let selector = if is_row {
            if obj.get("absSelector").is_some_and(|v| !v.is_string()) {
                return invalid();
            }
            let Some(selector) = obj.get("relativeSelector").and_then(Value::as_str) else {
                return invalid();
            };
            selector
        } else {
            if obj.get("relativeSelector").is_some_and(|v| !v.is_string()) {
                return invalid();
            }
            let Some(selector) = obj.get("absSelector").and_then(Value::as_str) else {
                return invalid();
            };
            selector
        };

        if !valid_selector(selector, is_row, td_allowed, forbidden) || (is_row && (selector.starts_with("td.") != td_allowed)) {
            return invalid();
        }

        let cleaners = match obj.get("cleaners") {
            None => return invalid(),
            Some(raw_cleaners) => {
                let Some(raw_cleaners) = raw_cleaners.as_array() else {
                    return invalid();
                };
                if raw_cleaners.len() > 20 {
                    return invalid();
                }

                let mut cleaned = Vec::with_capacity(raw_cleaners.len());
                for raw_cleaner in raw_cleaners {
                    cleaned.push(project_cleaner(raw_cleaner, literal_ok)?);
                }

                if cleaned.is_empty() {
                    None
                } else {
                    Some(cleaned)
                }
            }
        };

        let allow_default_key = obj.contains_key("allowDefault");
        let default_value_key = obj.contains_key("defaultValue");
        let missing_text: Option<&str>;

        if is_row && allow_default_key {
            if obj.get("allowDefault").and_then(Value::as_bool) != Some(true) {
                return invalid();
            }
            let Some(default_value) = obj.get("defaultValue").and_then(Value::as_str) else {
                return invalid();
            };
            if default_value != "未提供" && default_value != "—" {
                return invalid();
            }
            missing_text = Some(default_value);
        } else {
            if allow_default_key || default_value_key {
                return invalid();
            }
            required_count += 1;
            missing_text = None;
        }

        let mut projected = Map::new();
        projected.insert("name".to_owned(), Value::String(name.to_owned()));
        projected.insert("selector".to_owned(), Value::String(selector.to_owned()));
        if !is_row {
            projected.insert("scope".to_owned(), Value::String("page".to_owned()));
        }
        if let Some(cleaners) = cleaners {
            projected.insert("cleaners".to_owned(), Value::Array(cleaners));
        }
        if let Some(missing_text) = missing_text {
            projected.insert(
                "missingText".to_owned(),
                Value::String(missing_text.to_owned()),
            );
        }
        projected_fields.push(Value::Object(projected));
    }

    if required_count == 0 {
        return invalid();
    }

    Ok(projected_fields)
}

#[cfg(test)]
#[path="ordinary_schedule_html_fields_tests.rs"] mod tests;
