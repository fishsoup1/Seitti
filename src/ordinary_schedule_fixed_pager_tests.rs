use super::*;

const SEED: &[&str] = &["/catalog/page-1.html"];

fn css_locator(class: &str) -> Value {
    json!({"kind": "css", "value": format!("a.{class}")})
}

fn xpath_locator(class: &str) -> Value {
    let value = format!(
        "//a[contains(concat(' ', normalize-space(@class), ' '), ' {} ')]",
        class
    );
    json!({"kind": "xpath", "value": value})
}

fn three_paths() -> Value {
    json!([
        "/catalog/page-1.html",
        "/catalog/page-2.html",
        "/catalog/page-3.html"
    ])
}

fn cross_directory_paths() -> Value {
    json!([
        "/catalog/page-1.html",
        "/archive/2026/page-2.html",
        "/promo/landing.html"
    ])
}

fn fixed_node(paths: Value, declared: &str, outer: Value, click: Value) -> Value {
    let max_pages = paths.as_array().map_or(0, |items| items.len());
    json!({
        "id": "fixed-pager",
        "name": "catalog pager",
        "type": "loop",
        "loopType": "FixedItem",
        "locator": outer,
        "maxIterations": max_pages,
        "paginationMode": "fixed",
        "children": [
            {
                "id": "rows",
                "type": "loop",
                "loopType": "VariableItemList",
                "children": [{"type": "field", "name": "title"}]
            },
            {
                "id": "next",
                "name": "next page",
                "type": "click",
                "useLoopItem": true,
                "ajaxLoad": false,
                "ajaxTimeoutSec": 10,
                "locator": click
            }
        ],
        "ordinaryDeclaredTarget": declared,
        "ordinaryApprovedPagerPaths": paths
    })
}

fn valid_node() -> Value {
    fixed_node(
        three_paths(),
        "/catalog/page-2.html",
        css_locator("next"),
        css_locator("next"),
    )
}

fn never_forbidden(_: &str) -> bool {
    false
}

fn forbid_shadow(value: &str) -> bool {
    value.contains("shadow")
}

fn forbid_css_form(value: &str) -> bool {
    value.starts_with("a.")
}

fn assert_rejected(node: &Value, seeds: &[&str], forbidden: fn(&str) -> bool) {
    match review_fixed_pager(node, seeds, forbidden) {
        Err(code) => assert_eq!(code, ERR),
        Ok(_) => panic!("expected rejection with {ERR}"),
    }
}

fn assert_click_rejected(change: impl FnOnce(&mut Value)) {
    let mut node = valid_node();
    change(&mut node["children"][1]);
    assert_rejected(&node, SEED, never_forbidden);
}

#[test]
fn accepts_three_pages_css_and_xpath_across_directories() {
    let cases = vec![
        (css_locator("next"), css_locator("next")),
        (xpath_locator("next"), css_locator("next")),
        (css_locator("next"), xpath_locator("next")),
        (xpath_locator("next"), xpath_locator("next")),
    ];

    for (outer, click) in cases {
        let node = fixed_node(
            cross_directory_paths(),
            "/archive/2026/page-2.html",
            outer,
            click,
        );
        let (list, plan) = review_fixed_pager(&node, SEED, never_forbidden)
            .unwrap()
            .expect("fixed pager plan");

        assert_eq!(list, &node["children"][0]);
        assert_eq!(
            plan,
            json!({
                "next": "a.next",
                "maxPages": 3,
                "declaredTarget": "/archive/2026/page-2.html",
                "approvedPaths": [
                    "/catalog/page-1.html",
                    "/archive/2026/page-2.html",
                    "/promo/landing.html"
                ]
            })
        );
    }
}

#[test]
fn accepts_single_char_and_max_length_classes_with_click_defaults() {
    let max_class = format!("n{}", "a".repeat(32));
    for class in ["x", "_", max_class.as_str()] {
        let node = fixed_node(
            cross_directory_paths(),
            "/archive/2026/page-2.html",
            css_locator(class),
            xpath_locator(class),
        );
        let (_, plan) = review_fixed_pager(&node, SEED, never_forbidden)
            .unwrap()
            .expect("class boundary plan");
        let expected = format!("a.{class}");
        assert_eq!(plan["next"].as_str(), Some(expected.as_str()));
    }

    let mut node = fixed_node(
        three_paths(),
        "/catalog/page-2.html",
        css_locator("x"),
        css_locator("x"),
    );
    {
        let click = node["children"][1].as_object_mut().unwrap();
        click.remove("id");
        click.remove("name");
        click.remove("ajaxLoad");
        click.remove("ajaxTimeoutSec");
    }
    let (_, plan) = review_fixed_pager(&node, SEED, never_forbidden)
        .unwrap()
        .expect("click defaults plan");
    assert_eq!(plan["next"].as_str(), Some("a.x"));
}

#[test]
fn keeps_ordinary_tasks_compatible() {
    let ordinary = json!({
        "id": "ordinary",
        "type": "loop",
        "loopType": "VariableItemList",
        "children": [{"type": "extract", "name": "title"}],
        "exitCondition": {"type": "never"},
        "ordinaryDeclaredTarget": "/catalog/page-2.html"
    });
    assert!(
        review_fixed_pager(&ordinary, &[], never_forbidden)
            .unwrap()
            .is_none()
    );

    let scalar = json!(42);
    assert!(
        review_fixed_pager(&scalar, &["not-a-path"], never_forbidden)
            .unwrap()
            .is_none()
    );

    let stray = json!({
        "type": "loop",
        "loopType": "VariableItemList",
        "ordinaryApprovedPagerPaths": []
    });
    assert_rejected(&stray, &[], never_forbidden);
}

#[test]
fn rejects_wrong_start_same_directory_and_plan_mismatches() {
    let wrong_start = fixed_node(
        json!([
            "/catalog/page-2.html",
            "/catalog/page-3.html",
            "/catalog/page-4.html"
        ]),
        "/catalog/page-3.html",
        css_locator("next"),
        css_locator("next"),
    );
    assert_rejected(&wrong_start, SEED, never_forbidden);

    let duplicate = fixed_node(
        json!([
            "/catalog/page-1.html",
            "/catalog/page-2.html",
            "/catalog/page-2.html"
        ]),
        "/catalog/page-2.html",
        css_locator("next"),
        css_locator("next"),
    );
    assert_rejected(&duplicate, SEED, never_forbidden);

    let mismatch = fixed_node(
        three_paths(),
        "/catalog/page-3.html",
        css_locator("next"),
        css_locator("next"),
    );
    assert_rejected(&mismatch, SEED, never_forbidden);

    let non_string = fixed_node(
        json!(["/catalog/page-1.html", 7, "/catalog/page-3.html"]),
        "/catalog/page-2.html",
        css_locator("next"),
        css_locator("next"),
    );
    assert_rejected(&non_string, SEED, never_forbidden);
}

#[test]
fn rejects_bad_paths_lengths_and_iteration_mismatches() {
    for bad in [
        "https://example.com/catalog/page-2.html",
        "http://example.com/catalog/page-2.html",
        "//example.com/catalog/page-2.html",
        "file:///catalog/page-2.html",
        "catalog/page-2.html",
        "/catalog/page-2.html?page=2",
        "/catalog/page-2.html#next",
        "/catalog/../page-2.html",
        "/catalog/./page-2.html",
        "/catalog//page-2.html",
        "/catalog/page 2.html",
        "/catalog/page%202.html",
        "/catalog/page-2.HTML",
        "/catalog/页面-2.html",
        "/catalog/page-2.htm",
        "/catalog/page-2.html/",
        "/catalog/page.2.html",
        "/catalog\\page-2.html",
    ] {
        let node = fixed_node(
            json!(["/catalog/page-1.html", bad, "/promo/page-3.html"]),
            bad,
            css_locator("next"),
            css_locator("next"),
        );
        assert_rejected(&node, SEED, never_forbidden);
    }

    fn sized_path(total: usize) -> String {
        let prefix = "/catalog/";
        let suffix = ".html";
        format!(
            "{prefix}{}{suffix}",
            "a".repeat(total - prefix.len() - suffix.len())
        )
    }

    for (total, accepted) in [(160usize, true), (161usize, false)] {
        let path = sized_path(total);
        let node = fixed_node(
            json!([
                "/catalog/page-1.html",
                path.clone(),
                "/promo/page-3.html"
            ]),
            &path,
            css_locator("next"),
            css_locator("next"),
        );
        if accepted {
            assert!(
                review_fixed_pager(&node, SEED, never_forbidden)
                    .unwrap()
                    .is_some()
            );
        } else {
            assert_rejected(&node, SEED, never_forbidden);
        }
    }

    for bad in [
        json!(2),
        json!(4),
        json!(3.0),
        json!("3"),
        json!(-3),
        json!(null),
    ] {
        let mut node = valid_node();
        node["maxIterations"] = bad;
        assert_rejected(&node, SEED, never_forbidden);
    }
}

#[test]
fn rejects_bad_seeds_and_page_count_bounds() {
    assert_rejected(&valid_node(), &[], never_forbidden);
    assert_rejected(
        &valid_node(),
        &["/catalog/page-1.html", "/catalog/page-2.html"],
        never_forbidden,
    );

    for seed in [
        "https://example.com/catalog/page-1.html",
        "catalog/page-1.html",
        "/catalog/page-1.html?x=1",
        "/catalog/../page-1.html",
        "/other/page-1.html",
    ] {
        assert_rejected(&valid_node(), &[seed], never_forbidden);
    }

    for count in [2usize, 30] {
        let paths: Vec<String> = (1..=count)
            .map(|index| format!("/catalog/p-{index}.html"))
            .collect();
        let seed = paths[0].clone();
        let target = paths[1].clone();
        let node = fixed_node(
            json!(paths.clone()),
            &target,
            css_locator("next"),
            css_locator("next"),
        );
        assert!(
            review_fixed_pager(&node, &[seed.as_str()], never_forbidden)
                .unwrap()
                .is_some()
        );
    }

    for count in [1usize, 31] {
        let paths: Vec<String> = (1..=count)
            .map(|index| format!("/catalog/p-{index}.html"))
            .collect();
        let seed = paths[0].clone();
        let target = if paths.len() > 1 {
            paths[1].clone()
        } else {
            paths[0].clone()
        };
        let node = fixed_node(
            json!(paths.clone()),
            &target,
            css_locator("next"),
            css_locator("next"),
        );
        assert_rejected(&node, &[seed.as_str()], never_forbidden);
    }
}

#[test]
fn rejects_unknown_settings_missing_fields_and_bad_children() {
    for (key, value) in [
        ("exitCondition", json!({"type": "always"})),
        ("ajaxLoad", json!(false)),
        ("retry", json!(1)),
        ("url", json!("https://example.com/next")),
    ] {
        let mut node = valid_node();
        node[key] = value;
        assert_rejected(&node, SEED, never_forbidden);
    }

    for mode in [
        json!("auto"),
        json!("Fixed"),
        json!("FIXED"),
        json!(true),
        json!(null),
        json!(1),
    ] {
        let mut node = valid_node();
        node["paginationMode"] = mode;
        assert_rejected(&node, SEED, never_forbidden);
    }

    for key in [
        "type",
        "loopType",
        "locator",
        "maxIterations",
        "paginationMode",
        "children",
        "ordinaryDeclaredTarget",
        "ordinaryApprovedPagerPaths",
    ] {
        let mut node = valid_node();
        assert!(node.as_object_mut().unwrap().remove(key).is_some());
        assert_rejected(&node, SEED, never_forbidden);
    }

    let mut null_paths = valid_node();
    null_paths["ordinaryApprovedPagerPaths"] = Value::Null;
    assert_rejected(&null_paths, SEED, never_forbidden);

    let mut empty_paths = valid_node();
    empty_paths["ordinaryApprovedPagerPaths"] = json!([]);
    assert_rejected(&empty_paths, SEED, never_forbidden);

    let mut one_child = valid_node();
    let first = one_child["children"][0].clone();
    one_child["children"] = json!([first]);
    assert_rejected(&one_child, SEED, never_forbidden);

    let mut three_children = valid_node();
    let click = three_children["children"][1].clone();
    three_children["children"]
        .as_array_mut()
        .unwrap()
        .push(click);
    assert_rejected(&three_children, SEED, never_forbidden);

    let mut bad_list = valid_node();
    bad_list["children"][0]["loopType"] = json!("FixedItem");
    assert_rejected(&bad_list, SEED, never_forbidden);

    let mut non_object_list = valid_node();
    non_object_list["children"][0] = json!("VariableItemList");
    assert_rejected(&non_object_list, SEED, never_forbidden);

    let mut non_object_click = valid_node();
    non_object_click["children"][1] = json!([]);
    assert_rejected(&non_object_click, SEED, never_forbidden);
}

#[test]
fn rejects_invalid_arbitrary_and_mismatched_locators() {
    let mut invalid_locators = Vec::new();

    for value in [
        "button.next",
        "a.next:hover",
        "a.next[href]",
        "a.next:nth-child(2)",
        "a.next .child",
        "a.next, a.other",
        "a.next + a.other",
        "a.1next",
        "a.-next",
        "a.next ",
        " a.next",
        "a.next\n",
        "a.next#id",
        "a.",
        "div.next",
    ] {
        invalid_locators.push(json!({"kind": "css", "value": value}));
    }

    for value in [
        "//button[contains(concat(' ', normalize-space(@class), ' '), ' next ')]",
        "//a[@class='next']",
        "//a[contains(@class, 'next')]",
        "//a[contains(., 'next')]",
        "//*[@id='next']",
        "//a[contains(concat(' ', normalize-space(@class), ' '), ' next ')]/span",
        " //a[contains(concat(' ', normalize-space(@class), ' '), ' next ')]",
        "//a[ contains(concat(' ', normalize-space(@class), ' '), ' next ')]",
        "//a[contains(concat(' ', normalize-space(@class), ' '),  ' next ')]",
        "//a[contains(concat(\" \", normalize-space(@class), \" \"), \" next \")]",
        "//a[contains(concat(' ', normalize-space(@class), ' '), ' next ')] ",
        "//a[contains(concat(' ', normalize-space(@class), ' '), ' 1next ')]",
        "//a[contains(concat(' ', normalize-space(@class), ' '), ' next ')",
    ] {
        invalid_locators.push(json!({"kind": "xpath", "value": value}));
    }

    let canonical_xpath =
        "//a[contains(concat(' ', normalize-space(@class), ' '), ' next ')]";
    invalid_locators.push(json!({"kind": "CSS", "value": "a.next"}));
    invalid_locators.push(json!({"kind": "css3", "value": "a.next"}));
    invalid_locators.push(json!({"kind": "xpath", "value": "a.next"}));
    invalid_locators.push(json!({"kind": "css", "value": canonical_xpath}));
    invalid_locators.push(json!({"kind": "css", "value": 42}));
    invalid_locators.push(json!({"kind": "css"}));
    invalid_locators.push(json!({"kind": "css", "value": "a.next", "extra": true}));

    let too_long = format!("n{}", "a".repeat(33));
    invalid_locators.push(css_locator(&too_long));
    invalid_locators.push(xpath_locator(&too_long));

    for locator in invalid_locators {
        let node = fixed_node(
            three_paths(),
            "/catalog/page-2.html",
            locator.clone(),
            locator,
        );
        assert_rejected(&node, SEED, never_forbidden);
    }

    let css_mismatch = fixed_node(
        three_paths(),
        "/catalog/page-2.html",
        css_locator("next"),
        css_locator("prev"),
    );
    assert_rejected(&css_mismatch, SEED, never_forbidden);

    let xpath_mismatch = fixed_node(
        three_paths(),
        "/catalog/page-2.html",
        xpath_locator("next"),
        css_locator("prev"),
    );
    assert_rejected(&xpath_mismatch, SEED, never_forbidden);
}

#[test]
fn rejects_sensitive_or_forbidden_paths_and_css() {
    for bad in [
        "/catalog/token/page-2.html",
        "/catalog/Password/page-2.html",
        "/catalog/passwd/page-2.html",
        "/catalog/username/page-2.html",
        "/catalog/session/page-2.html",
        "/catalog/secret/page-2.html",
        "/catalog/account/page-2.html",
        "/catalog/cookie/page-2.html",
        "/catalog/authorization/page-2.html",
        "/catalog/authorisation/page-2.html",
        "/catalog/api-key/page-2.html",
        "/catalog/api_key/page-2.html",
        "/catalog/ApiKey/page-2.html",
        "/catalog/private-key/page-2.html",
        "/catalog/private_key/page-2.html",
        "/catalog/PrivateKey/page-2.html",
        "/catalog/credentials/page-2.html",
    ] {
        let node = fixed_node(
            json!(["/catalog/page-1.html", bad, "/promo/page-3.html"]),
            bad,
            css_locator("next"),
            css_locator("next"),
        );
        assert_rejected(&node, SEED, never_forbidden);
    }

    let forbidden_seed = fixed_node(
        json!([
            "/catalog/shadow.html",
            "/catalog/page-2.html",
            "/promo/page-3.html"
        ]),
        "/catalog/page-2.html",
        css_locator("next"),
        css_locator("next"),
    );
    assert_rejected(
        &forbidden_seed,
        &["/catalog/shadow.html"],
        forbid_shadow,
    );

    let forbidden_path = fixed_node(
        json!([
            "/catalog/page-1.html",
            "/catalog/shadow.html",
            "/promo/page-3.html"
        ]),
        "/catalog/shadow.html",
        css_locator("next"),
        css_locator("next"),
    );
    assert_rejected(&forbidden_path, SEED, forbid_shadow);

    for class in [
        "token",
        "MyPassword",
        "api_key",
        "Private-Key",
        "cookie",
        "sessionId",
        "user-account",
    ] {
        let node = fixed_node(
            three_paths(),
            "/catalog/page-2.html",
            css_locator(class),
            css_locator(class),
        );
        assert_rejected(&node, SEED, never_forbidden);
    }

    let forbidden_css = fixed_node(
        three_paths(),
        "/catalog/page-2.html",
        xpath_locator("shadow"),
        css_locator("shadow"),
    );
    assert_rejected(&forbidden_css, SEED, forbid_shadow);

    let forbidden_normalized_css = fixed_node(
        three_paths(),
        "/catalog/page-2.html",
        xpath_locator("next"),
        xpath_locator("next"),
    );
    assert_rejected(
        &forbidden_normalized_css,
        SEED,
        forbid_css_form,
    );
}

#[test]
fn rejects_bad_click_tail() {
    assert_click_rejected(|click| click["type"] = json!("button"));
    assert_click_rejected(|click| click["useLoopItem"] = json!(false));
    assert_click_rejected(|click| click["useLoopItem"] = json!(1));
    assert_click_rejected(|click| click["useLoopItem"] = Value::Null);
    assert_click_rejected(|click| {
        click.as_object_mut().unwrap().remove("useLoopItem");
    });

    assert_click_rejected(|click| click["ajaxLoad"] = json!(true));
    assert_click_rejected(|click| click["ajaxLoad"] = json!(0));
    assert_click_rejected(|click| click["ajaxLoad"] = json!("false"));
    assert_click_rejected(|click| click["ajaxLoad"] = Value::Null);

    for timeout in [
        json!(9),
        json!(11),
        json!(10.0),
        json!("10"),
        json!(-10),
        json!(null),
    ] {
        assert_click_rejected(move |click| click["ajaxTimeoutSec"] = timeout);
    }

    assert_click_rejected(|click| click["exitCondition"] = json!({"type": "always"}));
    assert_click_rejected(|click| click["script"] = json!("alert(1)"));
    assert_click_rejected(|click| click["ajaxOptions"] = json!({}));
    assert_click_rejected(|click| {
        click.as_object_mut().unwrap().remove("locator");
    });
}
