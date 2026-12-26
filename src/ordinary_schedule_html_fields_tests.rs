use super::*;
use serde_json::{json, Value};

fn name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn forbidden(token: &str) -> bool {
    matches!(token, "secret" | "forbidden")
}

fn literal_ok(literal: &str) -> bool {
    literal.len() <= 128 && !literal.contains("BAD") && !literal.contains('\n')
}

fn run(fields: &Value, list: &str) -> Result<Vec<Value>, String> {
    review_html_fields(fields, list, name_ok, forbidden, literal_ok)
}

fn assert_bad(fields: Value, list: &str) {
    assert_eq!(
        run(&fields, list),
        Err("scheduled-fields-not-supported".to_owned())
    );
}

fn row(name: &str, selector: &str) -> Value {
    json!({
        "id": "opaque-row-id",
        "name": name,
        "extractType": "ExtractText",
        "selectorKind": "css",
        "useRelative": true,
        "relativeSelector": selector,
            "cleaners": []
    })
}

fn page(name: &str, selector: &str) -> Value {
    json!({
        "id": "opaque-page-id",
        "name": name,
        "extractType": "ExtractText",
        "selectorKind": "css",
        "useRelative": false,
        "absSelector": selector,
            "cleaners": []
    })
}

#[test]
fn row_and_page_fields_project_together() {
    let fields = json!([
        {
            "id": "row-1",
            "name": "title",
            "extractType": "ExtractText",
            "selectorKind": "css",
            "useRelative": true,
            "relativeSelector": "td.title-cell",
            "cleaners": [
                {"type": "Trim"},
                {"type": "Replace", "find": "  ", "replace": " "}
            ]
        },
        {
            "id": "page-1",
            "name": "summary",
            "extractType": "ExtractText",
            "selectorKind": "css",
            "useRelative": false,
            "absSelector": "p.summary_1",
            "cleaners": [{"type": "HtmlDecode"}]
        },
        {
            "name": "published",
            "extractType": "ExtractText",
            "selectorKind": "css",
            "useRelative": false,
            "absSelector": "time.published",
            "cleaners": []
        }
    ]);

    assert_eq!(
        run(&fields, "tr.rows"),
        Ok(vec![
            json!({
                "name": "title",
                "selector": "td.title-cell",
                "cleaners": [
                    {"type": "Trim"},
                    {"type": "Replace", "find": "  ", "replace": " "}
                ]
            }),
            json!({
                "name": "summary",
                "selector": "p.summary_1",
                "scope": "page",
                "cleaners": [{"type": "HtmlDecode"}]
            }),
            json!({
                "name": "published",
                "selector": "time.published",
                "scope": "page"
            })
        ])
    );
}

#[test]
fn cleaners_preserve_literal_spaces_and_allow_empty_values() {
    let fields = json!([{
        "name": "body",
        "extractType": "ExtractText",
        "selectorKind": "css",
        "useRelative": true,
        "relativeSelector": "p.body",
        "cleaners": [
            {"type": "Trim"},
            {"type": "HtmlDecode"},
            {"type": "Replace", "find": "  ", "replace": ""},
            {"type": "Replace", "find": " x ", "replace": "   "},
            {"type": "AddPrefix", "prefix": "  lead"},
            {"type": "AddPrefix", "prefix": ""},
            {"type": "AddSuffix", "suffix": "trail  "},
            {"type": "AddSuffix", "suffix": ""}
        ]
    }]);

    assert_eq!(
        run(&fields, "rows"),
        Ok(vec![json!({
            "name": "body",
            "selector": "p.body",
            "cleaners": [
                {"type": "Trim"},
                {"type": "HtmlDecode"},
                {"type": "Replace", "find": "  ", "replace": ""},
                {"type": "Replace", "find": " x ", "replace": "   "},
                {"type": "AddPrefix", "prefix": "  lead"},
                {"type": "AddPrefix", "prefix": ""},
                {"type": "AddSuffix", "suffix": "trail  "},
                {"type": "AddSuffix", "suffix": ""}
            ]
        })])
    );
}

#[test]
fn table_row_td_parity() {
    assert!(run(&json!([row("cell", "td.cell")]), "tr.rows").is_ok());
    assert!(run(&json!([row("cell", "td._cell-1")]), "tr.list").is_ok());
    assert!(run(&json!([row("head", "h2.heading")]), "rows").is_ok());

    assert_bad(json!([row("cell", "td.cell")]), "rows");
    assert_bad(json!([row("heading","h2.heading")]),"tr.rows");
    assert_bad(json!([row("cell", "td.cell")]), "rtrRows");
    assert_bad(json!([page("cell", "td.cell")]), "tr.rows");
}

#[test]
fn optional_rows_require_at_least_one_required_field() {
    let mixed = json!([
        row("title", "h1.title"),
        {
            "name": "subtitle",
            "extractType": "ExtractText",
            "selectorKind": "css",
            "useRelative": true,
            "relativeSelector": "h2.subtitle",
            "cleaners": [],
            "allowDefault": true,
            "defaultValue": "未提供"
        },
        {
            "name": "author",
            "extractType": "ExtractText",
            "selectorKind": "css",
            "useRelative": true,
            "relativeSelector": "span.author",
            "cleaners": [],
            "allowDefault": true,
            "defaultValue": "—"
        }
    ]);

    assert_eq!(
        run(&mixed, "rows"),
        Ok(vec![
            json!({"name": "title", "selector": "h1.title"}),
            json!({
                "name": "subtitle",
                "selector": "h2.subtitle",
                "missingText": "未提供"
            }),
            json!({
                "name": "author",
                "selector": "span.author",
                "missingText": "—"
            })
        ])
    );

    let all_optional = json!([
        {
            "name": "subtitle",
            "extractType": "ExtractText",
            "selectorKind": "css",
            "useRelative": true,
            "relativeSelector": "h2.subtitle",
            "cleaners": [],
            "allowDefault": true,
            "defaultValue": "未提供"
        },
        {
            "name": "author",
            "extractType": "ExtractText",
            "selectorKind": "css",
            "useRelative": true,
            "relativeSelector": "span.author",
            "cleaners": [],
            "allowDefault": true,
            "defaultValue": "—"
        }
    ]);
    assert_bad(all_optional, "rows");

    let optional_row_plus_page = json!([
        {
            "name": "subtitle",
            "extractType": "ExtractText",
            "selectorKind": "css",
            "useRelative": true,
            "relativeSelector": "h2.subtitle",
            "cleaners": [],
            "allowDefault": true,
            "defaultValue": "未提供"
        },
        page("meta", "p.meta")
    ]);
    assert!(run(&optional_row_plus_page, "rows").is_ok());
}

#[test]
fn defaults_are_row_only_and_exact() {
    let valid_default = json!([
        row("title", "h1.title"),
        {
            "name": "note",
            "extractType": "ExtractText",
            "selectorKind": "css",
            "useRelative": true,
            "relativeSelector": "p.note",
            "cleaners": [],
            "allowDefault": true,
            "defaultValue": "未提供"
        }
    ]);
    assert_eq!(
        run(&valid_default, "rows"),
        Ok(vec![
            json!({"name": "title", "selector": "h1.title"}),
            json!({
                "name": "note",
                "selector": "p.note",
                "missingText": "未提供"
            })
        ])
    );

    let mut field = row("note", "p.note");
    field["defaultValue"] = json!("—");
    assert_bad(json!([field]), "rows");

    let mut field = row("note", "p.note");
    field["allowDefault"] = json!(true);
    assert_bad(json!([field]), "rows");

    let mut field = row("note", "p.note");
    field["allowDefault"] = json!(false);
    field["defaultValue"] = json!("—");
    assert_bad(json!([field]), "rows");

    let mut field = row("note", "p.note");
    field["allowDefault"] = json!(true);
    field["defaultValue"] = json!("N/A");
    assert_bad(json!([field]), "rows");

    let mut field = row("note", "p.note");
    field["allowDefault"] = json!("true");
    field["defaultValue"] = json!("—");
    assert_bad(json!([field]), "rows");

    let mut field = row("note", "p.note");
    field["allowDefault"] = json!(true);
    field["defaultValue"] = json!("未提供 ");
    assert_bad(json!([field]), "rows");

    let mut field = row("note", "p.note");
    field["allowDefault"] = json!(true);
    field["defaultValue"] = Value::Null;
    assert_bad(json!([field]), "rows");

    let mut field = page("note", "p.note");
    field["allowDefault"] = json!(true);
    field["defaultValue"] = json!("未提供");
    assert_bad(json!([field]), "tr.rows");

    let mut field = page("note", "p.note");
    field["allowDefault"] = json!(false);
    assert_bad(json!([field]), "tr.rows");

    let mut field = page("note", "p.note");
    field["defaultValue"] = json!("—");
    assert_bad(json!([field]), "tr.rows");
}

#[test]
fn rejects_duplicate_names() {
    assert_bad(
        json!([
            row("title", "h1.title"),
            row("title", "h2.title")
        ]),
        "rows",
    );
    assert_bad(
        json!([
            row("title", "h1.title"),
            page("title", "p.other")
        ]),
        "tr.rows",
    );

    let mut second = row("title", "h2.title");
    second["allowDefault"] = json!(true);
    second["defaultValue"] = json!("—");
    assert_bad(json!([row("title", "h1.title"), second]), "rows");
}

#[test]
fn rejects_invalid_shapes_and_keys() {
    assert_bad(json!({}), "rows");
    assert_bad(Value::Null, "rows");
    assert_bad(json!([]), "rows");
    assert_bad(json!(["not-an-object"]), "rows");
    assert_bad(json!([1]), "rows");

    for key in ["selector", "url", "expression", "extra", "default_text"] {
        let mut field = row("title", "h1.title");
        field
            .as_object_mut()
            .unwrap()
            .insert(key.to_owned(), json!("x"));
        assert_bad(json!([field]), "rows");
    }
}

#[test]
fn rejects_invalid_names() {
    let mut field = row("title", "h1.title");
    let _ = field.as_object_mut().unwrap().remove("name");
    assert_bad(json!([field]), "rows");

    for bad_name in [
        json!(7),
        Value::Null,
        json!(""),
        json!("bad name"),
        json!("名字"),
        json!("a".repeat(65)),
    ] {
        let mut field = row("title", "h1.title");
        field["name"] = bad_name;
        assert_bad(json!([field]), "rows");
    }
}

#[test]
fn rejects_invalid_field_types_and_locator_shape() {
    let mut field = row("title", "h1.title");
    field["extractType"] = json!("ExtractHtml");
    assert_bad(json!([field]), "rows");

    let mut field = row("title", "h1.title");
    field["selectorKind"] = json!("xpath");
    assert_bad(json!([field]), "rows");

    let mut field = row("title", "h1.title");
    field["useRelative"] = json!("true");
    assert_bad(json!([field]), "rows");

    let mut field = row("title", "h1.title");
    field["useRelative"] = json!(1);
    assert_bad(json!([field]), "rows");

    let mut field = row("title", "h1.title");
    let _ = field.as_object_mut().unwrap().remove("useRelative");
    assert_bad(json!([field]), "rows");

    let row_without_relative = json!({
        "name": "title",
        "extractType": "ExtractText",
        "selectorKind": "css",
        "useRelative": true,
        "absSelector": "h1.title"
    });
    assert_bad(json!([row_without_relative]), "rows");

    let mut row_with_both = row("title", "h1.title");
    row_with_both["absSelector"] = json!("p.other");
    assert_eq!(run(&json!([row_with_both]),"rows"),Ok(vec![json!({"name":"title","selector":"h1.title"})]));

    let page_without_abs = json!({
        "name": "title",
        "extractType": "ExtractText",
        "selectorKind": "css",
        "useRelative": false,
        "relativeSelector": "h1.title"
    });
    assert_bad(json!([page_without_abs]), "rows");

    let mut page_with_both = page("title", "p.title");
    page_with_both["relativeSelector"] = json!("h1.title");
    assert_eq!(run(&json!([page_with_both]),"rows"),Ok(vec![json!({"name":"title","selector":"p.title","scope":"page"})]));

    let mut field = row("title", "h1.title");
    field["relativeSelector"] = json!(42);
    assert_bad(json!([field]), "rows");

    let mut field = page("title", "p.title");
    field["absSelector"] = Value::Null;
    assert_bad(json!([field]), "rows");
}

#[test]
fn rejects_invalid_locators_and_forbidden_classes() {
    let bad_row_selectors = [
        "",
        "h1",
        "h1.",
        "h1.a.b",
        "div.a",
        "H1.a",
        "h7.a",
        "a.link",
        "tr.row",
        "p.a b",
        "p.a > b",
        "p#a",
        "p.a:hover",
        "p.1a",
        "p.-a",
        "p.a/b",
        "p.a$b",
        "p.é",
    ];
    for selector in bad_row_selectors {
        assert_bad(json!([row("field", selector)]), "rows");
    }

    let too_long = format!("p.{}", "a".repeat(34));
    assert_bad(json!([row("field", &too_long)]), "rows");

    assert_bad(json!([row("field", "p.secret")]), "rows");
    assert_bad(json!([row("field", "span.forbidden")]), "rows");
    assert_bad(json!([page("field", "p.secret")]), "rows");
    assert_bad(json!([page("field", "td.cell")]), "tr.rows");

    let max_len = format!("p.{}", "a".repeat(33));
    assert!(run(&json!([row("field", &max_len)]), "rows").is_ok());

    for selector in [
        "p.a",
        "p._a",
        "p.a-b_9",
        "span.A1",
        "time.published_at",
        "strong.x",
    ] {
        assert!(run(&json!([row("field", selector)]), "rows").is_ok());
    }
}

#[test]
fn rejects_invalid_cleaners_and_literals() {
    for bad_cleaners in [json!("Trim"), json!({}), Value::Null] {
        let mut field = row("body", "p.body");
        field["cleaners"] = bad_cleaners;
        assert_bad(json!([field]), "rows");
    }

    let bad_cleaner_values = [
        json!("Trim"),
        json!([]),
        json!({}),
        json!({"type": 1}),
        json!({"type": "trim"}),
        json!({"type": "Lower"}),
        json!({"type": "Trim", "extra": true}),
        json!({"type": "HtmlDecode", "extra": "x"}),
        json!({"type": "Replace", "find": "a"}),
        json!({"type": "Replace", "find": "a", "replace": "b", "extra": "x"}),
        json!({"type": "Replace", "find": 1, "replace": "b"}),
        json!({"type": "Replace", "find": "a", "replace": 1}),
        json!({"type": "Replace", "find": "", "replace": "b"}),
        json!({"type": "AddPrefix", "prefix": "x", "extra": "y"}),
        json!({"type": "AddPrefix"}),
        json!({"type": "AddPrefix", "prefix": 1}),
        json!({"type": "AddSuffix", "suffix": "x", "extra": "y"}),
        json!({"type": "AddSuffix"}),
        json!({"type": "AddSuffix", "suffix": true}),
    ];
    for cleaner in bad_cleaner_values {
        let mut field = row("body", "p.body");
        field["cleaners"] = json!([cleaner]);
        assert_bad(json!([field]), "rows");
    }

    let bad_literals = [
        json!({"type": "Replace", "find": "BAD", "replace": "x"}),
        json!({"type": "Replace", "find": "x", "replace": "BAD"}),
        json!({"type": "Replace", "find": "x", "replace": "line\nbreak"}),
        json!({"type": "AddPrefix", "prefix": "BAD"}),
        json!({"type": "AddSuffix", "suffix": "BAD"}),
    ];
    for cleaner in bad_literals {
        let mut field = row("body", "p.body");
        field["cleaners"] = json!([cleaner]);
        assert_bad(json!([field]), "rows");
    }
}

#[test]
fn enforces_field_and_cleaner_limits() {
    let mut fields: Vec<Value> = (0..12)
        .map(|i| row(&format!("field{i}"), "p.item"))
        .collect();
    assert!(run(&Value::Array(fields.clone()), "rows").is_ok());

    fields.push(row("field12", "p.item"));
    assert_bad(Value::Array(fields), "rows");

    let mut field = row("body", "p.body");
    field["cleaners"] = Value::Array(
        (0..20)
            .map(|_| json!({"type": "Trim"}))
            .collect::<Vec<_>>(),
    );
    assert!(run(&json!([field.clone()]), "rows").is_ok());

    field["cleaners"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type": "HtmlDecode"}));
    assert_bad(json!([field]), "rows");
}

#[test]
fn requires_real_saved_cleaner_array(){let mut f=row("title","h1.title");f.as_object_mut().unwrap().remove("cleaners");assert_bad(json!([f]),"article.rows");}
