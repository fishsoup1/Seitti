use serde_json::Value;

const V1_FORMAT: &str = "opensilk.local-field-config.v1";
const V2_FORMAT: &str = "opensilk.local-field-config.v2";
const V3_FORMAT: &str = "opensilk.local-field-config.v3";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldScope {
    Row,
    Page,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldKind {
    Text(FieldScope),
    Href,
    PageUrl,
    PageTitle,
    RunTime,
    Fixed,
}

fn has_base_keys(field: &Value) -> bool {
    ["name", "selector", "cleaners"]
        .iter()
        .all(|key| field.get(*key).is_some())
}

fn exact_keys(object: &serde_json::Map<String, Value>, keys: &[&str]) -> bool {
    object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
}

pub fn field_kind(format: &str, field: &Value) -> Option<FieldKind> {
    let object = field.as_object()?;
    match format {
        V1_FORMAT => {
            if !has_base_keys(field) {
                return None;
            }
            let valid_keys = object.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "name" | "selector" | "cleaners" | "missing"
                )
            });
            if valid_keys {
                Some(FieldKind::Text(FieldScope::Row))
            } else {
                None
            }
        }
        V2_FORMAT => {
            if !has_base_keys(field) {
                return None;
            }
            let valid_keys = object.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "scope" | "name" | "selector" | "cleaners" | "missing"
                )
            });
            if !valid_keys {
                return None;
            }
            match object.get("scope")?.as_str()? {
                "row" => Some(FieldKind::Text(FieldScope::Row)),
                "page" if !object.contains_key("missing") => {
                    Some(FieldKind::Text(FieldScope::Page))
                }
                _ => None,
            }
        }
        V3_FORMAT => match object.get("kind")?.as_str()? {
            "text" => {
                let allowed = ["name", "kind", "selector", "cleaners", "scope", "missing"];
                if !object.keys().all(|key| allowed.contains(&key.as_str())) {
                    return None;
                }
                for key in ["name", "kind", "selector", "cleaners", "scope"] {
                    if !object.contains_key(key) {
                        return None;
                    }
                }
                match object.get("scope")?.as_str()? {
                    "row" => Some(FieldKind::Text(FieldScope::Row)),
                    "page" if !object.contains_key("missing") => {
                        Some(FieldKind::Text(FieldScope::Page))
                    }
                    _ => None,
                }
            }
            "href" if exact_keys(object, &["name", "kind", "selector"]) => Some(FieldKind::Href),
            "page-url" if exact_keys(object, &["name", "kind"]) => Some(FieldKind::PageUrl),
            "page-title" if exact_keys(object, &["name", "kind"]) => Some(FieldKind::PageTitle),
            "run-time" if exact_keys(object, &["name", "kind"]) => Some(FieldKind::RunTime),
            "fixed" if exact_keys(object, &["name", "kind", "literal"]) => Some(FieldKind::Fixed),
            _ => None,
        },
        _ => None,
    }
}

#[allow(dead_code)]
pub fn field_scope(format: &str, field: &Value) -> Option<FieldScope> {
    match field_kind(format, field)? {
        FieldKind::Text(scope) => Some(scope),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn v1_field() -> Value {
        json!({
            "name": "price",
            "selector": ".price::text",
            "cleaners": ["trim", "decimal"]
        })
    }

    fn v2_row() -> Value {
        json!({
            "scope": "row",
            "name": "price",
            "selector": ".price::text",
            "cleaners": ["trim"]
        })
    }

    fn v2_page() -> Value {
        json!({
            "scope": "page",
            "name": "total",
            "selector": ".total::text",
            "cleaners": ["trim"]
        })
    }

    fn v3_text() -> Value {
        json!({
            "kind": "text",
            "name": "price",
            "selector": "span.price",
            "cleaners": [],
            "scope": "row"
        })
    }

    fn v3_meta(kind: &str) -> Value {
        json!({"name": "页面元数据", "kind": kind})
    }

    #[test]
    fn v1_is_backward_compatible() {
        assert_eq!(field_scope(V1_FORMAT, &v1_field()), Some(FieldScope::Row));

        let mut with_missing = v1_field();
        with_missing["missing"] = json!("0.00");
        assert_eq!(
            field_scope(V1_FORMAT, &with_missing),
            Some(FieldScope::Row)
        );

        let mut with_null_missing = v1_field();
        with_null_missing["missing"] = Value::Null;
        assert_eq!(
            field_scope(V1_FORMAT, &with_null_missing),
            Some(FieldScope::Row)
        );
    }

    #[test]
    fn v1_rejects_scope_and_extra_or_missing_keys() {
        let mut with_scope = v1_field();
        with_scope["scope"] = json!("row");
        assert_eq!(field_scope(V1_FORMAT, &with_scope), None);

        for key in ["name", "selector", "cleaners"] {
            let mut field = v1_field();
            field.as_object_mut().expect("object").remove(key);
            assert_eq!(
                field_scope(V1_FORMAT, &field),
                None,
                "v1 missing required key: {key}"
            );
        }

        for key in [
            "extra",
            "urls",
            "tasks",
            "samples",
            "credentials",
            "automation_settings",
        ] {
            let mut field = v1_field();
            field[key] = Value::Null;
            assert_eq!(
                field_scope(V1_FORMAT, &field),
                None,
                "v1 accepted extra key: {key}"
            );
        }
    }

    #[test]
    fn v2_supports_mixed_explicit_scopes() {
        assert_eq!(field_scope(V2_FORMAT, &v2_row()), Some(FieldScope::Row));
        assert_eq!(field_scope(V2_FORMAT, &v2_page()), Some(FieldScope::Page));

        let mut row_with_missing = v2_row();
        row_with_missing["missing"] = json!("n/a");
        assert_eq!(
            field_scope(V2_FORMAT, &row_with_missing),
            Some(FieldScope::Row)
        );

        let mut row_with_null_missing = v2_row();
        row_with_null_missing["missing"] = Value::Null;
        assert_eq!(
            field_scope(V2_FORMAT, &row_with_null_missing),
            Some(FieldScope::Row)
        );

        let fields = [v2_row(), v2_page(), row_with_missing];
        let scopes: Vec<_> = fields
            .iter()
            .map(|field| field_scope(V2_FORMAT, field))
            .collect();
        assert_eq!(
            scopes,
            vec![
                Some(FieldScope::Row),
                Some(FieldScope::Page),
                Some(FieldScope::Row)
            ]
        );
    }

    #[test]
    fn v2_page_forbids_missing_key_even_when_null() {
        for missing in [json!("n/a"), Value::Null, json!(""), json!(0)] {
            let mut field = v2_page();
            field["missing"] = missing.clone();
            assert_eq!(
                field_scope(V2_FORMAT, &field),
                None,
                "page accepted missing={missing}"
            );
        }
    }

    #[test]
    fn v2_rejects_non_string_unknown_and_wrong_case_scopes() {
        for scope in [
            Value::Null,
            json!(1),
            json!(false),
            json!(["row"]),
            json!({"kind": "row"}),
        ] {
            let mut field = v2_row();
            field["scope"] = scope.clone();
            assert_eq!(
                field_scope(V2_FORMAT, &field),
                None,
                "accepted non-string scope: {scope}"
            );
        }

        for scope in [
            "Row", "ROW", "rOw", "Page", "PAGE", "pAgE", "column", " row", "row ", "",
        ] {
            let mut field = v2_row();
            field["scope"] = json!(scope);
            assert_eq!(
                field_scope(V2_FORMAT, &field),
                None,
                "accepted invalid scope: {scope:?}"
            );
        }
    }

    #[test]
    fn rejects_unknown_or_wrong_case_formats() {
        for format in [
            "",
            "opensilk.local-field-config.v0",
            "opensilk.local-field-config.v3",
            "opensilk.local-field-config.V1",
            "opensilk.local-field-config.V2",
            "OpenSilk.local-field-config.v1",
            "opensilk.local-field-config.v1 ",
        ] {
            assert_eq!(
                field_scope(format, &v1_field()),
                None,
                "accepted format: {format:?}"
            );
            assert_eq!(
                field_scope(format, &v2_row()),
                None,
                "accepted format: {format:?}"
            );
        }
    }

    #[test]
    fn rejects_non_object_fields() {
        for field in [
            Value::Null,
            json!([]),
            json!("field"),
            json!(1),
            json!(true),
        ] {
            assert_eq!(field_scope(V1_FORMAT, &field), None);
            assert_eq!(field_scope(V2_FORMAT, &field), None);
            assert_eq!(field_kind(V3_FORMAT, &field), None);
        }
    }

    #[test]
    fn v2_rejects_missing_required_keys() {
        let mut without_scope = v2_row();
        without_scope.as_object_mut().expect("object").remove("scope");
        assert_eq!(field_scope(V2_FORMAT, &without_scope), None);

        for key in ["name", "selector", "cleaners"] {
            let mut row = v2_row();
            row.as_object_mut().expect("object").remove(key);
            assert_eq!(
                field_scope(V2_FORMAT, &row),
                None,
                "v2 row missing required key: {key}"
            );

            let mut page = v2_page();
            page.as_object_mut().expect("object").remove(key);
            assert_eq!(
                field_scope(V2_FORMAT, &page),
                None,
                "v2 page missing required key: {key}"
            );
        }
    }

    #[test]
    fn rejects_extra_unknown_and_forbidden_keys() {
        for key in [
            "extra",
            "unknown",
            "urls",
            "url",
            "tasks",
            "samples",
            "credentials",
            "automation",
            "automation_settings",
            "webhook",
        ] {
            for (format, mut field) in [
                (V1_FORMAT, v1_field()),
                (V2_FORMAT, v2_row()),
                (V2_FORMAT, v2_page()),
            ] {
                field[key] = Value::Null;
                assert_eq!(
                    field_scope(format, &field),
                    None,
                    "accepted extra key {key} for {format}"
                );
            }
        }
    }

    #[test]
    fn leaves_non_scope_values_to_the_caller() {
        let mut v1 = v1_field();
        v1["name"] = json!(42);
        v1["selector"] = json!(["caller", "validates"]);
        v1["cleaners"] = Value::Null;
        assert_eq!(field_scope(V1_FORMAT, &v1), Some(FieldScope::Row));

        let mut row = v2_row();
        row["name"] = Value::Null;
        row["selector"] = json!({"any": "shape"});
        row["cleaners"] = json!(false);
        row["missing"] = json!({"literal": 1});
        assert_eq!(field_scope(V2_FORMAT, &row), Some(FieldScope::Row));

        let mut page = v2_page();
        page["name"] = json!(false);
        page["selector"] = Value::Null;
        page["cleaners"] = json!("caller checks cleaner rules");
        assert_eq!(field_scope(V2_FORMAT, &page), Some(FieldScope::Page));
    }

    #[test]
    fn v3_accepts_mixed_text_and_exact_meta_kinds() {
        assert_eq!(
            field_kind(V3_FORMAT, &v3_text()),
            Some(FieldKind::Text(FieldScope::Row))
        );
        let mut page = v3_text();
        page["scope"] = json!("page");
        assert_eq!(
            field_kind(V3_FORMAT, &page),
            Some(FieldKind::Text(FieldScope::Page))
        );
        let mut row_missing = v3_text();
        row_missing["missing"] = json!("未提供");
        assert_eq!(
            field_kind(V3_FORMAT, &row_missing),
            Some(FieldKind::Text(FieldScope::Row))
        );
        assert_eq!(
            field_kind(V3_FORMAT, &v3_meta("page-url")),
            Some(FieldKind::PageUrl)
        );
        assert_eq!(
            field_kind(V3_FORMAT, &v3_meta("page-title")),
            Some(FieldKind::PageTitle)
        );
        assert_eq!(
            field_kind(V3_FORMAT, &v3_meta("run-time")),
            Some(FieldKind::RunTime)
        );
        let fixed = json!({"name": "固定文本", "kind": "fixed", "literal": "  0012  "});
        assert_eq!(field_kind(V3_FORMAT, &fixed), Some(FieldKind::Fixed));
    }

    #[test]
    fn v3_rejects_wrong_schema_extra_keys_and_href() {
        let mut page_missing = v3_text();
        page_missing["scope"] = json!("page");
        page_missing["missing"] = Value::Null;
        assert_eq!(field_kind(V3_FORMAT, &page_missing), None);

        for bare in [v1_field(), v2_row(), v2_page()] {
            assert_eq!(field_kind(V3_FORMAT, &bare), None);
        }
        for kind in ["", "Text", "Href", "href", "page-url ", "fixed ", "secret"] {
            assert_eq!(
                field_kind(V3_FORMAT, &v3_meta(kind)),
                None,
                "accepted kind: {kind:?}"
            );
        }
        for extra in ["selector", "cleaners", "scope", "missing", "literal", "value", "url"] {
            let mut field = v3_meta("page-url");
            field[extra] = Value::Null;
            assert_eq!(
                field_kind(V3_FORMAT, &field),
                None,
                "meta accepted extra key: {extra}"
            );
        }
        let mut fixed = json!({"name": "固定文本", "kind": "fixed", "literal": "  0012  "});
        fixed.as_object_mut().expect("object").remove("literal");
        assert_eq!(field_kind(V3_FORMAT, &fixed), None);
        let mut fixed_extra = json!({"name": "固定文本", "kind": "fixed", "literal": "  0012  "});
        fixed_extra["selector"] = json!("span.x");
        assert_eq!(field_kind(V3_FORMAT, &fixed_extra), None);
        let mut text_extra = v3_text();
        text_extra["literal"] = json!("x");
        assert_eq!(field_kind(V3_FORMAT, &text_extra), None);
    }

    #[test]
    fn v3_accepts_only_exact_href_name_kind_selector() {
        let href = json!({"name": "详情链接", "kind": "href", "selector": "a.detail"});
        assert_eq!(field_kind(V3_FORMAT, &href), Some(FieldKind::Href));
        // Selector class/sensitivity bounds belong to canonical_local, like other scope values.
        let mut non_scope = href.clone();
        non_scope["selector"] = json!(null);
        assert_eq!(field_kind(V3_FORMAT, &non_scope), Some(FieldKind::Href));
        for key in ["cleaners", "missing", "scope", "target", "url", "value", "href", "literal"] {
            let mut bad = href.clone();
            bad[key] = Value::Null;
            assert_eq!(field_kind(V3_FORMAT, &bad), None, "accepted extra {key}");
        }
        let mut missing = href.clone();
        missing.as_object_mut().expect("object").remove("selector");
        assert_eq!(field_kind(V3_FORMAT, &missing), None);
        let mut bare = v3_meta("href");
        bare["selector"] = json!("a.detail");
        assert_eq!(field_kind(V3_FORMAT, &bare), Some(FieldKind::Href));
    }
}