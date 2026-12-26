//! ANN4 transport tests. These use only synthetic outline/graph fixtures,
//! pure payload/reply helpers and a temporary fake model registry on disk.
//! No real model profile, credential vault, network or provider is touched;
//! `send_uncached` is deliberately never called here.

use super::{
    ANNOTATION_MAX_TOKENS, ANNOTATION_REQUEST_TIMEOUT, annotation_chat_options,
    annotation_chat_request, decode_annotation_response, review_code_annotation,
};
use crate::annotation_contract::{MAX_BUDGET_BYTES, SYSTEM_PROMPT, ValidatedAnnotationPlan};
use crate::model_profiles::{Protocol, Selection};
use serde_json::{Value, json};
use std::{fs, path::Path};

fn digest(ch: char) -> String {
    format!("sha256:{}", ch.to_string().repeat(64))
}

fn anchor(path: &str, start_line: u64, start_column: u64, end_line: u64, end_column: u64) -> Value {
    json!({
        "path": path,
        "startLine": start_line,
        "startColumn": start_column,
        "endLine": end_line,
        "endColumn": end_column,
        "columnUnit": "utf16"
    })
}

fn graph_value(version: &str, node_id: &str, path: &str, node_anchor: &Value) -> Value {
    json!({
        "schemaVersion": 1,
        "versionId": version,
        "mode": "static",
        "status": "complete",
        "ok": true,
        "columnUnit": "utf16",
        "lineBase": 1,
        "columnBase": 0,
        "nodes": [{
            "id": node_id,
            "kind": "function",
            "path": path,
            "anchor": node_anchor
        }],
        "edges": []
    })
}

fn outline_value(version: &str, node_id: &str, node_anchor: &Value, ops: &[&str]) -> Value {
    let facts: Vec<Value> = ops
        .iter()
        .enumerate()
        .map(|(index, op)| {
            json!({
                "id": format!("e{}", index + 1),
                "line": (index as u64) + 2,
                "op": op
            })
        })
        .collect();
    json!({
        "schemaVersion": 1,
        "versionId": version,
        "items": [{
            "nodeId": node_id,
            "anchor": node_anchor,
            "modelEvidence": {
                "ordinal": 1,
                "facts": facts
            },
            "omittedCount": 0
        }]
    })
}

fn fixture_plan_for(
    version: &str,
    node_id: &str,
    path: &str,
    ops: &[&str],
) -> ValidatedAnnotationPlan {
    let node_anchor = anchor(path, 1, 0, 4, 12);
    let graph = graph_value(version, node_id, path, &node_anchor);
    let outline = outline_value(version, node_id, &node_anchor, ops);
    ValidatedAnnotationPlan::from_outline(
        outline,
        version,
        &[node_id.to_string()],
        &graph,
    )
    .unwrap()
}

fn fixture_plan() -> ValidatedAnnotationPlan {
    fixture_plan_for(
        &digest('a'),
        "node-alpha",
        "pkg/module.py",
        &["assign", "return"],
    )
}

fn valid_reply() -> &'static str {
    r#"{"items":[{"ordinal":1,"titleZh":"静态赋值与返回","evidenceSummary":"证据表明此处包含赋值并可能返回。","confidence":"grounded","evidenceIds":["e1","e2"]}]}"#
}

fn write_registry(dir: &Path, revision: &str, label: &str, model: &str) {
    let registry = json!({
        "schema": 1,
        "revision": revision,
        "entries": [{
            "connection": {
                "id": "0123456789abcdef0123456789abcdef",
                "label": label,
                "protocol": "openai",
                "endpoint": "https://api.example.test/v1/",
                "models": [model]
            },
            "key_slot": "fedcba9876543210fedcba9876543210"
        }],
        "preferred": null,
        "fallbacks": []
    });
    fs::write(
        dir.join("model-connections.json"),
        serde_json::to_vec(&registry).unwrap(),
    )
    .unwrap();
}

fn fixture_target() -> Selection {
    Selection {
        profile_id: "0123456789abcdef0123456789abcdef".into(),
        model: "fixture-model".into(),
    }
}

fn expect_err<T>(result: crate::Result<T>) -> String {
    match result {
        Ok(_) => panic!("expected an error"),
        Err(code) => code,
    }
}

#[test]
fn deterministic_source_free_payload_and_request_shape() {
    let version = digest('a');
    let plan = fixture_plan();
    let rebuilt = fixture_plan();
    assert_eq!(plan.model_json(), rebuilt.model_json());
    assert!(plan.model_json().len() <= MAX_BUDGET_BYTES);
    for forbidden in [
        "node-alpha",
        "pkg/module.py",
        version.as_str(),
        "versionId",
        "titleZh",
    ] {
        assert!(!plan.model_json().contains(forbidden));
    }

    let request = annotation_chat_request(&plan).unwrap();
    assert_eq!(request.system.as_deref(), Some(SYSTEM_PROMPT));
    assert!(request.tools.is_none());
    assert_eq!(request.messages.len(), 1);
    assert_eq!(
        request.messages[0].content.texts(),
        vec![plan.model_json()]
    );

    let options = annotation_chat_options();
    assert_eq!(options.max_tokens, Some(ANNOTATION_MAX_TOKENS));
    assert!(ANNOTATION_MAX_TOKENS <= 2048);
    assert!(options.tool_choice.is_none());
    assert!(ANNOTATION_REQUEST_TIMEOUT >= std::time::Duration::from_secs(30));
    assert!(ANNOTATION_REQUEST_TIMEOUT <= std::time::Duration::from_secs(45));
}

#[test]
fn fixture_replies_are_strictly_validated_with_fixed_codes() {
    let plan = fixture_plan();
    let sidecar =
        decode_annotation_response(&plan, true, false, &[valid_reply().to_string()]).unwrap();
    assert_eq!(sidecar.version_id(), plan.version_id());
    assert_eq!(sidecar.items().len(), 1);
    assert_eq!(sidecar.items()[0].node_id(), "node-alpha");
    assert_eq!(sidecar.items()[0].anchor().path(), "pkg/module.py");
    assert_eq!(sidecar.items()[0].title_zh(), "静态赋值与返回");

    assert_eq!(
        decode_annotation_response(&plan, false, false, &[valid_reply().to_string()]).unwrap_err(),
        "annotation-reply-rejected"
    );
    assert_eq!(
        decode_annotation_response(&plan, true, true, &[valid_reply().to_string()]).unwrap_err(),
        "annotation-reply-rejected"
    );
    assert_eq!(
        decode_annotation_response(&plan, true, false, &[]).unwrap_err(),
        "annotation-reply-rejected"
    );
    assert_eq!(
        decode_annotation_response(
            &plan,
            true,
            false,
            &[valid_reply().to_string(), "{}".to_string()]
        )
        .unwrap_err(),
        "annotation-reply-rejected"
    );

    let oversized = "x".repeat(MAX_BUDGET_BYTES + 1);
    assert_eq!(
        decode_annotation_response(&plan, true, false, &[oversized]).unwrap_err(),
        "annotation-limit_reply"
    );

    let fenced = format!("```json\n{}\n```", valid_reply());
    assert_eq!(
        decode_annotation_response(&plan, true, false, &[fenced]).unwrap_err(),
        "annotation-invalid_reply"
    );

    let malicious = [
        r#"{"items":[{"ordinal":1,"titleZh":"已保存数据","evidenceSummary":"证据表明此处包含赋值并可能返回。","confidence":"grounded","evidenceIds":["e1","e2"]}]}"#.to_string(),
        r#"{"items":[{"ordinal":1,"titleZh":"静态赋值与返回","evidenceSummary":"证据表明此处包含赋值并可能返回。","confidence":"grounded","evidenceIds":["e1","e2"],"source":"pkg/module.py"}]}"#.to_string(),
        r#"{"items":[{"ordinal":1,"titleZh":"静态赋值与返回","evidenceSummary":"证据表明此处包含赋值并可能返回。","confidence":"grounded","evidenceIds":["e3"]}]}"#.to_string(),
        r#"{"items":[{"ordinal":1,"titleZh":"空标题","evidenceSummary":"","confidence":"unknown","evidenceIds":[]}]}"#.to_string(),
        r#"{"items":[{"ordinal":1,"titleZh":"静态赋值与返回","evidenceSummary":"此处赋值并返回。","confidence":"grounded","evidenceIds":["e1","e2"]}]}"#.to_string(),
    ];
    for raw in &malicious {
        let err = decode_annotation_response(&plan, true, false, std::slice::from_ref(raw))
            .unwrap_err();
        assert!(err.starts_with("annotation-"), "unexpected error code: {err}");
        assert!(!err.contains("已保存"));
        assert!(!err.contains("pkg/module.py"));
        assert!(!err.contains("source"));
        assert!(!err.contains("SECRET"));
    }
    assert_eq!(
        decode_annotation_response(&plan, true, false, std::slice::from_ref(&malicious[0]))
            .unwrap_err(),
        "annotation-unsafe_text"
    );
    assert_eq!(
        decode_annotation_response(&plan, true, false, std::slice::from_ref(&malicious[1]))
            .unwrap_err(),
        "annotation-invalid_reply"
    );
    assert_eq!(
        decode_annotation_response(&plan, true, false, std::slice::from_ref(&malicious[2]))
            .unwrap_err(),
        "annotation-invalid_evidence_ref"
    );
    assert_eq!(
        decode_annotation_response(&plan, true, false, std::slice::from_ref(&malicious[3]))
            .unwrap_err(),
        "annotation-invalid_unknown"
    );
    assert_eq!(
        decode_annotation_response(&plan, true, false, std::slice::from_ref(&malicious[4]))
            .unwrap_err(),
        "annotation-unsupported_claim"
    );

    let all_unknown = r#"{"items":[{"ordinal":1,"titleZh":"","evidenceSummary":"","confidence":"unknown","evidenceIds":[]}]}"#;
    let empty = decode_annotation_response(&plan, true, false, &[all_unknown.to_string()]).unwrap();
    assert!(empty.items().is_empty());
    assert_eq!(empty.version_id(), plan.version_id());
}

#[test]
fn confirmation_is_exact_bounded_and_does_not_grant_long_term_permission() {
    let dir = tempfile::tempdir().unwrap();
    let revision = "11111111111111111111111111111111";
    write_registry(dir.path(), revision, "离线测试连接", "fixture-model");
    let target = fixture_target();
    let plan = fixture_plan();
    let model_json = plan.model_json().to_string();
    let version = plan.version_id().to_string();
    let review = review_code_annotation(
        dir.path().to_path_buf(),
        "task-ann4-confirm",
        revision,
        &target,
        plan,
    )
    .unwrap();

    let text = review.confirmation();
    assert!(text.contains("离线测试连接"));
    assert!(text.contains(Protocol::Openai.label()));
    assert!(text.contains("fixture-model"));
    assert!(text.contains("只发送编号"));
    assert!(text.contains("固定 AST tokens"));
    assert!(text.contains("来源行号"));
    assert!(text.contains("不发送原始源码"));
    assert!(text.contains("账号或网址"));
    assert!(text.contains("不表示该模型已获长期许可"));
    assert!(text.contains(&model_json));
    assert!(text.contains(&format!("{} 字节", model_json.len())));
    assert!(model_json.len() <= MAX_BUDGET_BYTES);
    for forbidden in [
        "api.example.test",
        "pkg/module.py",
        "node-alpha",
        "fedcba9876543210fedcba9876543210",
        version.as_str(),
    ] {
        assert!(!text.contains(forbidden), "confirmation leaked {forbidden}");
    }
    assert!(text.len() < MAX_BUDGET_BYTES + 4096);
}

#[test]
fn cache_is_strictly_scoped_and_registry_is_revalidated() {
    let dir = tempfile::tempdir().unwrap();
    let revision = "22222222222222222222222222222222";
    write_registry(dir.path(), revision, "离线测试连接", "fixture-model");
    let target = fixture_target();
    let sidecar: crate::annotation_contract::AnnotationSidecar =
        decode_annotation_response(&fixture_plan(), true, false, &[valid_reply().to_string()])
            .unwrap();

    let review = review_code_annotation(
        dir.path().to_path_buf(),
        "task-ann4-cache-a",
        revision,
        &target,
        fixture_plan(),
    )
    .unwrap();
    assert!(review.cached_sidecar().is_none());
    review.store_cached(sidecar.clone());
    assert_eq!(review.cached_sidecar(), Some(sidecar.clone()));
    assert!(review.revalidate_model().is_ok());

    let other_task = review_code_annotation(
        dir.path().to_path_buf(),
        "task-ann4-cache-b",
        revision,
        &target,
        fixture_plan(),
    )
    .unwrap();
    assert!(other_task.cached_sidecar().is_none());

    let other_plan = fixture_plan_for(
        &digest('a'),
        "node-beta",
        "pkg/other.py",
        &["assign", "return"],
    );
    let other_fingerprint = review_code_annotation(
        dir.path().to_path_buf(),
        "task-ann4-cache-a",
        revision,
        &target,
        other_plan,
    )
    .unwrap();
    assert!(other_fingerprint.cached_sidecar().is_none());

    let next_revision = "33333333333333333333333333333333";
    write_registry(dir.path(), next_revision, "离线测试连接", "fixture-model");
    assert_eq!(
        expect_err(review.revalidate_model()),
        "annotation-model-changed"
    );
    assert_eq!(
        expect_err(review_code_annotation(
            dir.path().to_path_buf(),
            "task-ann4-cache-a",
            revision,
            &target,
            fixture_plan(),
        )),
        "annotation-model-unavailable"
    );
    let next_review = review_code_annotation(
        dir.path().to_path_buf(),
        "task-ann4-cache-a",
        next_revision,
        &target,
        fixture_plan(),
    )
    .unwrap();
    assert!(next_review.cached_sidecar().is_none());

    write_registry(dir.path(), next_revision, "已换标签连接", "fixture-model");
    assert_eq!(
        expect_err(next_review.revalidate_model()),
        "annotation-model-changed"
    );

    let unknown_target = Selection {
        profile_id: "0123456789abcdef0123456789abcdef".into(),
        model: "missing-model".into(),
    };
    assert_eq!(
        expect_err(review_code_annotation(
            dir.path().to_path_buf(),
            "task-ann4-cache-a",
            next_revision,
            &unknown_target,
            fixture_plan(),
        )),
        "annotation-model-unavailable"
    );
}