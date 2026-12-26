use super::*;
use serde_json::{json, Value};

const ORIGIN: &str = "http://127.0.0.1:50000";
const ROOT_URL: &str = "http://127.0.0.1:50000/catalog/index.json";
const NESTED_URL: &str =
    "http://127.0.0.1:50000/catalog/pages/page-1_v2.json";

fn no_forbidden(_: &str) -> bool {
    false
}

fn reject_named(key: &str) -> bool {
    matches!(key, "secret" | "internal")
}

fn allow_test_public_name(name: &str) -> bool {
    matches!(
        name,
        "title" | "detail_url" | "sku" | "商品名" | "价格"
    )
}

fn allow_any_public_name(_: &str) -> bool {
    true
}

fn urls_two() -> Value {
    json!([ROOT_URL, NESTED_URL])
}

fn base_doc() -> Value {
    json!({
        "version": "2.0",
        "name": "Synthetic saved task",
        "enginePolicy": "auto",
        "settings": {
            "timeoutSec": 30,
            "disableImages": true,
            "dedupFields": []
        },
        "root": {
            "id": "root",
            "name": "Start",
            "type": "navigate",
            "url": ROOT_URL,
            "children": [],
            "timeoutSec": 12,
            "blockPopup": true,
            "jsonApi": {
                "enabled": true,
                "itemsPath": "/data/items",
                "publicFields": [
                    {"name": "title", "path": "/title"},
                    {"name": "detail_url", "path": "/links/self"}
                ]
            }
        }
    })
}

fn project(urls: &Value, doc: &Value) -> Result<Value, String> {
    project_json(
        "owner-1",
        "Saved task",
        "site-42",
        "scrapy",
        urls,
        doc,
        allow_test_public_name,
        no_forbidden,
    )
}

fn assert_invalid(urls: &Value, doc: &Value) {
    assert_eq!(
        project(urls, doc),
        Err("scheduled-json-review-invalid".to_owned())
    );
}

fn assert_invalid_with(
    urls: &Value,
    doc: &Value,
    public_name: fn(&str) -> bool,
    forbidden: fn(&str) -> bool,
) {
    assert_eq!(
        project_json(
            "owner-1",
            "Saved task",
            "site-42",
            "scrapy",
            urls,
            doc,
            public_name,
            forbidden,
        ),
        Err("scheduled-json-review-invalid".to_owned())
    );
}

fn set_root_url(doc: &mut Value, url: &str) {
    doc["root"]["url"] = json!(url);
}

fn remove_root_timeout(doc: &mut Value) {
    doc["root"].as_object_mut().unwrap().remove("timeoutSec");
}

fn set_items_path(doc: &mut Value, path: &str) {
    doc["root"]["jsonApi"]["itemsPath"] = json!(path);
}

fn set_field_name(doc: &mut Value, name: &str) {
    doc["root"]["jsonApi"]["publicFields"][0]["name"] = json!(name);
}

fn set_field_path(doc: &mut Value, path: &str) {
    doc["root"]["jsonApi"]["publicFields"][0]["path"] = json!(path);
}

#[test]
fn projects_ordered_root_and_nested_json_paths() {
    let result = project(&urls_two(), &base_doc()).unwrap();

    assert_eq!(
        result,
        json!({
            "format": "public-json",
            "name": "Saved task",
            "sourceTaskId": "owner-1",
            "origin": ORIGIN,
            "siteId": "site-42",
            "paths": [
                "/catalog/index.json",
                "/catalog/pages/page-1_v2.json"
            ],
            "engine": "scrapy",
            "list": "/data/items",
            "fields": [
                {"name": "title", "selector": "/title"},
                {"name": "detail_url", "selector": "/links/self"}
            ],
            "timeoutMs": 12000,
            "maxRowsPerPage": 250,
            "authorized": true
        })
    );
}

#[test]
fn projects_top_level_array_with_empty_items_path() {
    let mut doc = base_doc();
    set_items_path(&mut doc, "");
    doc["root"]["jsonApi"]["publicFields"] = json!([
        {"name": "sku", "path": "/sku"},
        {"name": "商品名", "path": "/商品/名称"}
    ]);

    let result = project(&urls_two(), &doc).unwrap();

    assert_eq!(result["list"], json!(""));
    assert_eq!(
        result["fields"],
        json!([
            {"name": "sku", "selector": "/sku"},
            {"name": "商品名", "selector": "/商品/名称"}
        ])
    );
}

#[test]
fn uses_root_timeout_or_settings_fallback() {
    let urls = urls_two();
    let mut doc = base_doc();
    remove_root_timeout(&mut doc);

    let fallback = project(&urls, &doc).unwrap();
    assert_eq!(fallback["timeoutMs"], json!(30000));

    doc["root"]["timeoutSec"] = json!(1);
    assert_eq!(project(&urls, &doc).unwrap()["timeoutMs"], json!(1000));

    doc["root"]["timeoutSec"] = json!(120);
    assert_eq!(
        project(&urls, &doc).unwrap()["timeoutMs"],
        json!(120000)
    );
}

#[test]
fn rejects_non_scrapy_engine_before_other_validation() {
    for engine in ["auto", "Scrapy", "playwright", ""] {
        assert_eq!(
            project_json(
                "owner-1",
                "Saved task",
                "site-42",
                engine,
                &json!("not-an-array"),
                &json!(null),
                allow_any_public_name,
                no_forbidden,
            ),
            Err("scheduled-json-static-engine-only".to_owned())
        );
    }
}

#[test]
fn rejects_invalid_urls_origins_duplicates_and_limits() {
    let doc = base_doc();

    let invalid_cases = vec![
        json!([]),
        json!("not-an-array"),
        json!([ROOT_URL, ROOT_URL]),
        json!([ROOT_URL, NESTED_URL, ROOT_URL]),
        json!([ROOT_URL, "http://127.0.0.1:50001/catalog/other.json"]),
        json!([ROOT_URL, 42]),
        json!(["http://example.com:50000/catalog/index.json"]),
        json!(["http://127.0.0.1:49151/catalog/index.json"]),
        json!(["http://127.0.0.1:65536/catalog/index.json"]),
        json!(["http://127.0.0.1:5000/catalog/index.json"]),
        json!(["http://127.0.0.1:50000/catalog/index.json?x=1"]),
        json!(["http://127.0.0.1:50000/catalog/index.json#frag"]),
        json!(["http://127.0.0.1:50000/catalog/%69ndex.json"]),
        json!(["http://127.0.0.1:50000/catalog/../index.json"]),
        json!(["http://127.0.0.1:50000/catalog/./index.json"]),
        json!(["http://127.0.0.1:50000/catalog/index.txt"]),
        json!(["http://127.0.0.1:50000/catalog/.json"]),
        json!(["http://127.0.0.1:50000/catalog/index.json.json"]),
        json!(["http://127.0.0.1:50000/catalog//index.json"]),
        json!(["http://127.0.0.1:50000/catalog/index.json/"]),
        json!(["http://user@127.0.0.1:50000/catalog/index.json"]),
        json!(["ftp://127.0.0.1:50000/catalog/index.json"]),
        json!(["http://127.0.0.1:50000\\catalog\\index.json"]),
        json!(["http://127.0.0.1:50000/猫.json"]),
    ];

    for case in invalid_cases {
        assert_invalid(&case, &doc);
    }

    let too_many: Vec<String> = (0..31)
        .map(|index| format!("http://127.0.0.1:50000/item-{}.json", index))
        .collect();
    let mut many_doc = base_doc();
    set_root_url(&mut many_doc, &too_many[0]);
    assert_invalid(&json!(too_many), &many_doc);
}

#[test]
fn accepts_url_count_port_and_path_boundaries() {
    let mut doc = base_doc();

    let path_160 = format!("/{}.json", "a".repeat(154));
    let url_160 = format!("http://127.0.0.1:49152{}", path_160);
    set_root_url(&mut doc, &url_160);
    let result = project(&json!([url_160]), &doc).unwrap();
    assert_eq!(result["origin"], json!("http://127.0.0.1:49152"));
    assert_eq!(result["paths"], json!([path_160]));

    let url_max_port = "http://127.0.0.1:65535/z.json";
    set_root_url(&mut doc, url_max_port);
    let result = project(&json!([url_max_port]), &doc).unwrap();
    assert_eq!(result["origin"], json!("http://127.0.0.1:65535"));

    let path_161 = format!("/{}.json", "a".repeat(155));
    let url_161 = format!("http://127.0.0.1:50000{}", path_161);
    set_root_url(&mut doc, &url_161);
    assert_invalid(&json!([url_161]), &doc);

    let thirty: Vec<String> = (0..30)
        .map(|index| {
            format!(
                "http://127.0.0.1:50000/dir-{}/item-{}.json",
                index % 3,
                index
            )
        })
        .collect();
    set_root_url(&mut doc, &thirty[0]);
    let result = project(&json!(thirty), &doc).unwrap();
    assert_eq!(result["paths"].as_array().unwrap().len(), 30);
}

#[test]
fn rejects_unknown_options_json_api_headers_and_scripts() {
    let urls = urls_two();
    let mut cases = Vec::new();

    let mut doc = base_doc();
    doc.as_object_mut()
        .unwrap()
        .insert("options".to_owned(), json!({"retries": 3}));
    cases.push(doc);

    let mut doc = base_doc();
    doc["settings"]
        .as_object_mut()
        .unwrap()
        .insert("headers".to_owned(), json!({"X-Test": "1"}));
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]
        .as_object_mut()
        .unwrap()
        .insert("headers".to_owned(), json!({"Authorization": "x"}));
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]
        .as_object_mut()
        .unwrap()
        .insert("script".to_owned(), json!("return document.body"));
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]
        .as_object_mut()
        .unwrap()
        .insert("headers".to_owned(), json!({}));
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]
        .as_object_mut()
        .unwrap()
        .insert("script".to_owned(), json!("fetch('/x')"));
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["publicFields"][0]
        .as_object_mut()
        .unwrap()
        .insert("script".to_owned(), json!("x"));
    cases.push(doc);

    for doc in cases {
        assert_invalid(&urls, &doc);
    }
}

#[test]
fn rejects_bad_document_root_and_json_api_shapes() {
    let urls = urls_two();

    assert_invalid(&urls, &json!([]));
    assert_invalid(&urls, &json!(null));

    let mut cases = Vec::new();

    for missing in ["version", "name", "enginePolicy", "settings", "root"] {
        let mut doc = base_doc();
        doc.as_object_mut().unwrap().remove(missing);
        cases.push(doc);
    }

    let mut doc = base_doc();
    doc["version"] = json!(1.0);
    cases.push(doc);

    let mut doc = base_doc();
    doc["version"] = json!(2.0);
    cases.push(doc);

    let mut doc = base_doc();
    doc["name"] = json!(5);
    cases.push(doc);

    let mut doc = base_doc();
    doc["enginePolicy"] = json!("browser");
    cases.push(doc);

    let mut doc = base_doc();
    doc["settings"] = json!([]);
    cases.push(doc);

    let mut doc = base_doc();
    doc["settings"]["disableImages"] = json!("yes");
    cases.push(doc);

    let mut doc = base_doc();
    doc["settings"]["dedupFields"] = json!(["id"]);
    cases.push(doc);

    let mut doc = base_doc();
    doc["settings"]["dedupFields"] = json!({});
    cases.push(doc);
    let mut doc = base_doc();doc["settings"].as_object_mut().unwrap().remove("dedupFields");cases.push(doc);

    let mut doc = base_doc();
    doc["root"] = json!([]);
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["type"] = json!("click");
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["url"] = json!(NESTED_URL);
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["children"] = json!([{"id": "child"}]);
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["id"] = json!(7);
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["name"] = json!(false);
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["blockPopup"] = json!("true");
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"].as_object_mut().unwrap().remove("jsonApi");
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"] = json!([]);
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["enabled"] = json!(false);
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["enabled"] = json!("true");
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["itemsPath"] = json!(1);
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["publicFields"] = json!([]);
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["publicFields"] = json!({});
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["publicFields"] =
        Value::Array(vec![json!({"name": "title", "path": "/title"}); 13]);
    cases.push(doc);

    for key in ["enabled", "itemsPath", "publicFields"] {
        let mut doc = base_doc();
        doc["root"]["jsonApi"].as_object_mut().unwrap().remove(key);
        cases.push(doc);
    }

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["publicFields"][0] = json!({"name": "title"});
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["publicFields"][0] = json!({"path": "/title"});
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["publicFields"][0] =
        json!({"name": "title", "path": "/title", "extra": 1});
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["publicFields"][0] =
        json!({"name": 3, "path": "/title"});
    cases.push(doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["publicFields"][0] =
        json!({"name": "title", "path": 3});
    cases.push(doc);

    for doc in cases {
        assert_invalid(&urls, &doc);
    }
}

#[test]
fn rejects_invalid_field_names_and_pointers() {
    let urls = urls_two();

    let mut doc = base_doc();
    set_field_name(&mut doc, "email");
    assert_invalid(&urls, &doc);

    for bad_name in ["authorization", "Authorisation", "AUTHORIZATION"] {
        let mut doc = base_doc();
        set_field_name(&mut doc, bad_name);
        assert_invalid_with(
            &urls,
            &doc,
            allow_any_public_name,
            no_forbidden,
        );
    }

    let bad_pointers = [
        "",
        "title",
        "/",
        "//title",
        "/title/",
        "/a//b",
        "/1title",
        "/-title",
        "/ti.tle",
        "/ti tle",
        "/ti:tle",
        "/__proto__",
        "/Constructor",
        "/PROTOTYPE",
        "/Authorization",
        "/authorisation",
        "/api-key",
        "/API_KEY",
        "/private-key",
        "/private_key",
        "/a/b/c/d/e/f/g",
    ];

    for pointer in bad_pointers {
        let mut doc = base_doc();
        set_field_path(&mut doc, pointer);
        assert_invalid(&urls, &doc);
    }

    let too_long_key = format!("/{}", "a".repeat(49));
    let mut doc = base_doc();
    set_field_path(&mut doc, &too_long_key);
    assert_invalid(&urls, &doc);

    let too_long_cjk_key = format!("/{}", "界".repeat(49));
    let mut doc = base_doc();
    set_field_path(&mut doc, &too_long_cjk_key);
    assert_invalid(&urls, &doc);

    let over_180 = format!(
        "/{}/{}/{}/{}",
        "a".repeat(48),
        "b".repeat(48),
        "c".repeat(48),
        "d".repeat(48)
    );
    let mut doc = base_doc();
    set_field_path(&mut doc, &over_180);
    assert_invalid(&urls, &doc);

    let mut doc = base_doc();
    set_items_path(&mut doc, "/data/secret");
    assert_invalid_with(&urls, &doc, allow_test_public_name, reject_named);

    let mut doc = base_doc();
    set_field_path(&mut doc, "/secret");
    assert_invalid_with(&urls, &doc, allow_test_public_name, reject_named);

    for bad_items in [
        "/__proto__",
        "/data/Constructor",
        "/data/api_key",
        "/data/private-key",
        "/data/Authorization",
    ] {
        let mut doc = base_doc();
        set_items_path(&mut doc, bad_items);
        assert_invalid(&urls, &doc);
    }
}

#[test]
fn accepts_pointer_boundaries_and_six_segments() {
    let mut doc = base_doc();
    set_items_path(&mut doc, "/a1/b-c/d_e/商品/价格/ok");

    let key_48 = format!("/{}", "a".repeat(48));
    doc["root"]["jsonApi"]["publicFields"] = json!([
        {"name": "价格", "path": "/a1/b-c/d_e/商品/ok"},
        {"name": "title", "path": key_48}
    ]);

    let result = project(&urls_two(), &doc).unwrap();
    assert_eq!(result["list"], json!("/a1/b-c/d_e/商品/价格/ok"));
    assert_eq!(
        result["fields"][0],
        json!({"name": "价格", "selector": "/a1/b-c/d_e/商品/ok"})
    );
}

#[test]
fn rejects_duplicate_field_names_and_paths() {
    let urls = urls_two();

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["publicFields"] = json!([
        {"name": "title", "path": "/title"},
        {"name": "title", "path": "/name"}
    ]);
    assert_invalid(&urls, &doc);

    let mut doc = base_doc();
    doc["root"]["jsonApi"]["publicFields"] = json!([
        {"name": "title", "path": "/title"},
        {"name": "detail_url", "path": "/title"}
    ]);
    assert_invalid(&urls, &doc);
}

#[test]
fn rejects_bad_timeout_types_ranges_and_missing_fallback() {
    let urls = urls_two();
    let bad_values = [
        json!(0),
        json!(121),
        json!(-1),
        json!(12.0),
        json!(12.5),
        json!("12"),
        json!(null),
        json!(true),
    ];

    for bad in bad_values {
        let mut doc = base_doc();
        doc["root"]["timeoutSec"] = bad.clone();
        assert_invalid(&urls, &doc);

        let mut doc = base_doc();
        remove_root_timeout(&mut doc);
        doc["settings"]["timeoutSec"] = bad;
        assert_invalid(&urls, &doc);
    }

    let mut doc = base_doc();
    remove_root_timeout(&mut doc);
    doc["settings"]
        .as_object_mut()
        .unwrap()
        .remove("timeoutSec");
    assert_invalid(&urls, &doc);

    let mut doc = base_doc();
    doc["root"]["timeoutSec"] = json!(5);
    doc["settings"]["timeoutSec"] = json!(999);
    assert_invalid(&urls, &doc);
}
