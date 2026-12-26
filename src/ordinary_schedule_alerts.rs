use serde_json::Value;
use std::collections::HashSet;

const INVALID: &str = "scheduled-local-alert-invalid";
const CHANNEL: &str = "工作台本地消息";

fn invalid<T>() -> Result<T, String> {
    Err(INVALID.to_owned())
}

fn valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 96
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
}

pub fn reviewed_local_alerts(settings: &Value) -> Result<Option<Value>, String> {
    let settings = match settings.as_object() {
        Some(settings) => settings,
        None => return invalid(),
    };

    let rules_value = match settings.get("notificationRules") {
        Some(value) => value,
        None => return Ok(None),
    };

    let rules = match rules_value.as_array() {
        Some(rules) => rules,
        None => return invalid(),
    };

    if rules.len() > 3 {
        return invalid();
    }
    if rules.is_empty() {
        return Ok(None);
    }

    let mut ids: HashSet<&str> = HashSet::with_capacity(rules.len());
    let mut events: HashSet<&str> = HashSet::with_capacity(rules.len());
    let mut selected: Vec<Value> = Vec::new();

    for rule_value in rules {
        let rule = match rule_value.as_object() {
            Some(rule) => rule,
            None => return invalid(),
        };
        if rule.len() != 4 {
            return invalid();
        }

        let id = match rule.get("id").and_then(Value::as_str) {
            Some(id) => id,
            None => return invalid(),
        };
        let enabled = match rule.get("enabled").and_then(Value::as_bool) {
            Some(enabled) => enabled,
            None => return invalid(),
        };
        let channel = match rule.get("channel").and_then(Value::as_str) {
            Some(channel) => channel,
            None => return invalid(),
        };
        let event = match rule.get("event").and_then(Value::as_str) {
            Some(event) => event,
            None => return invalid(),
        };

        if !valid_id(id) || channel != CHANNEL {
            return invalid();
        }

        let code = match event {
            "任务执行失败" => "run_failed",
            "发布方要求停止" => "run_blocked",
            "完成但零条结果" => "run_empty",
            _ => return invalid(),
        };

        if !ids.insert(id) || !events.insert(event) {
            return invalid();
        }

        if enabled {
            selected.push(Value::String(code.to_owned()));
        }
    }

    if selected.is_empty() {
        Ok(None)
    } else {
        Ok(Some(Value::Array(selected)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const EVENT_FAILED: &str = "任务执行失败";
    const EVENT_BLOCKED: &str = "发布方要求停止";
    const EVENT_EMPTY: &str = "完成但零条结果";

    fn rule(id: &str, enabled: bool, channel: &str, event: &str) -> Value {
        json!({
            "id": id,
            "enabled": enabled,
            "channel": channel,
            "event": event,
        })
    }

    fn with_rules(rules: Value) -> Value {
        json!({ "notificationRules": rules })
    }

    fn assert_none(result: Result<Option<Value>, String>) {
        assert_eq!(result, Ok::<Option<Value>, String>(None));
    }

    fn assert_alerts(result: Result<Option<Value>, String>, expected: Value) {
        assert_eq!(
            result,
            Ok::<Option<Value>, String>(Some(expected))
        );
    }

    fn assert_invalid(result: Result<Option<Value>, String>) {
        assert_eq!(result, Err(INVALID.to_owned()));
    }

    #[test]
    fn missing_or_empty_rules_yield_none() {
        assert_none(reviewed_local_alerts(&json!({})));
        assert_none(reviewed_local_alerts(
            &json!({"theme": "dark", "enabled": true})
        ));
        assert_none(reviewed_local_alerts(&with_rules(json!([]))));
    }

    #[test]
    fn root_must_be_object() {
        for input in [
            json!(null),
            json!([]),
            json!(""),
            json!(0),
            json!(true),
        ] {
            assert_invalid(reviewed_local_alerts(&input));
        }
    }

    #[test]
    fn rules_must_be_array() {
        for value in [
            json!(null),
            json!({}),
            json!("x"),
            json!(0),
            json!(true),
        ] {
            assert_invalid(reviewed_local_alerts(&with_rules(value)));
        }
    }

    #[test]
    fn enabled_codes_are_projected_in_input_order_without_source_fields() {
        let result = reviewed_local_alerts(&with_rules(json!([
            rule("id-9", true, CHANNEL, EVENT_EMPTY),
            rule("id-1", true, CHANNEL, EVENT_FAILED),
            rule("id_5", true, CHANNEL, EVENT_BLOCKED),
        ])));

        assert_alerts(
            result,
            json!(["run_empty", "run_failed", "run_blocked"]),
        );
    }

    #[test]
    fn each_event_maps_exactly_and_disabled_rule_is_omitted() {
        for (event, code) in [
            (EVENT_FAILED, "run_failed"),
            (EVENT_BLOCKED, "run_blocked"),
            (EVENT_EMPTY, "run_empty"),
        ] {
            assert_alerts(
                reviewed_local_alerts(&with_rules(json!([
                    rule("event-id", true, CHANNEL, event)
                ]))),
                json!([code]),
            );

            assert_none(reviewed_local_alerts(&with_rules(json!([
                rule("event-id", false, CHANNEL, event)
            ]))));
        }
    }

    #[test]
    fn all_disabled_rules_yield_none() {
        let result = reviewed_local_alerts(&with_rules(json!([
            rule("id-1", false, CHANNEL, EVENT_FAILED),
            rule("id-2", false, CHANNEL, EVENT_BLOCKED),
            rule("id-3", false, CHANNEL, EVENT_EMPTY),
        ])));

        assert_none(result);
    }

    #[test]
    fn at_most_three_rules_are_allowed() {
        assert_alerts(
            reviewed_local_alerts(&with_rules(json!([
                rule("id-1", true, CHANNEL, EVENT_FAILED),
                rule("id-2", true, CHANNEL, EVENT_BLOCKED),
                rule("id-3", false, CHANNEL, EVENT_EMPTY),
            ]))),
            json!(["run_failed", "run_blocked"]),
        );

        assert_invalid(reviewed_local_alerts(&with_rules(json!([
            rule("id-1", true, CHANNEL, EVENT_FAILED),
            rule("id-2", true, CHANNEL, EVENT_BLOCKED),
            rule("id-3", true, CHANNEL, EVENT_EMPTY),
            rule("id-4", true, CHANNEL, EVENT_FAILED),
        ]))));
    }

    #[test]
    fn duplicate_ids_are_rejected_even_when_disabled() {
        for (first_enabled, second_enabled) in [
            (false, false),
            (false, true),
            (true, false),
            (true, true),
        ] {
            let result = reviewed_local_alerts(&with_rules(json!([
                rule("same-id", first_enabled, CHANNEL, EVENT_FAILED),
                rule("same-id", second_enabled, CHANNEL, EVENT_BLOCKED),
            ])));

            assert_invalid(result);
        }
    }

    #[test]
    fn duplicate_events_are_rejected_even_when_disabled() {
        for (first_enabled, second_enabled) in [
            (false, false),
            (false, true),
            (true, false),
            (true, true),
        ] {
            let result = reviewed_local_alerts(&with_rules(json!([
                rule("first-id", first_enabled, CHANNEL, EVENT_FAILED),
                rule("second-id", second_enabled, CHANNEL, EVENT_FAILED),
            ])));

            assert_invalid(result);
        }
    }

    #[test]
    fn every_rule_must_be_object() {
        for bad_rule in [
            json!(null),
            json!([]),
            json!("rule"),
            json!(7),
            json!(true),
        ] {
            assert_invalid(reviewed_local_alerts(&with_rules(json!([bad_rule]))));
        }
    }

    #[test]
    fn rule_requires_exactly_the_four_fields() {
        for field in ["id", "enabled", "channel", "event"] {
            let mut item = rule("id-1", true, CHANNEL, EVENT_FAILED);
            item.as_object_mut().unwrap().remove(field);
            assert_invalid(reviewed_local_alerts(&with_rules(json!([item]))));
        }

        for extra in [
            "recipient",
            "url",
            "text",
            "credentials",
            "osBanner",
            "anything",
        ] {
            let mut item = rule("id-1", true, CHANNEL, EVENT_FAILED);
            item.as_object_mut()
                .unwrap()
                .insert(extra.to_owned(), json!("x"));
            assert_invalid(reviewed_local_alerts(&with_rules(json!([item]))));
        }
    }

    #[test]
    fn enabled_must_be_strictly_boolean() {
        for bad_enabled in [
            json!(0),
            json!(1),
            json!("true"),
            json!(null),
            json!([]),
            json!({}),
        ] {
            let item = json!({
                "id": "id-1",
                "enabled": bad_enabled,
                "channel": CHANNEL,
                "event": EVENT_FAILED,
            });

            assert_invalid(reviewed_local_alerts(&with_rules(json!([item]))));
        }
    }

    #[test]
    fn channel_must_be_exact() {
        for bad_channel in [
            json!("webhook"),
            json!(""),
            json!("工作台本地消息 "),
            json!("本地消息"),
            json!("os_banner"),
            json!(1),
            json!(null),
        ] {
            let item = json!({
                "id": "id-1",
                "enabled": true,
                "channel": bad_channel,
                "event": EVENT_FAILED,
            });

            assert_invalid(reviewed_local_alerts(&with_rules(json!([item]))));
        }
    }

    #[test]
    fn event_must_be_known_exact_name() {
        for bad_event in [
            json!(""),
            json!("run_failed"),
            json!("任务执行失败 "),
            json!("完成但零条结果 "),
            json!("unknown"),
            json!(1),
            json!(null),
            json!([]),
        ] {
            let item = json!({
                "id": "id-1",
                "enabled": true,
                "channel": CHANNEL,
                "event": bad_event,
            });

            assert_invalid(reviewed_local_alerts(&with_rules(json!([item]))));
        }
    }

    #[test]
    fn id_validation_enforces_length_character_set_and_ascii() {
        let valid_96 = "a".repeat(96);
        assert_alerts(
            reviewed_local_alerts(&with_rules(json!([
                rule(&valid_96, true, CHANNEL, EVENT_FAILED)
            ]))),
            json!(["run_failed"]),
        );

        assert_alerts(
            reviewed_local_alerts(&with_rules(json!([
                rule("Az09_-", true, CHANNEL, EVENT_FAILED)
            ]))),
            json!(["run_failed"]),
        );

        let bad_ids = vec![
            String::new(),
            "a".repeat(97),
            "has space".to_owned(),
            "has.dot".to_owned(),
            "path/to".to_owned(),
            "colon:id".to_owned(),
            "line\nbreak".to_owned(),
            "任务".to_owned(),
            "café".to_owned(),
            "id😀".to_owned(),
        ];

        for id in bad_ids {
            let result = reviewed_local_alerts(&with_rules(json!([
                rule(&id, true, CHANNEL, EVENT_FAILED)
            ])));

            assert_invalid(result);
        }
    }

    #[test]
    fn disabled_rules_are_still_validated() {
        let cases = [
            rule("", false, CHANNEL, EVENT_FAILED),
            rule("id-1", false, "webhook", EVENT_FAILED),
            rule("id-1", false, CHANNEL, "unknown"),
            json!({
                "id": "id-1",
                "enabled": false,
                "channel": CHANNEL,
                "event": EVENT_FAILED,
                "text": "blocked",
            }),
        ];

        for item in cases {
            assert_invalid(reviewed_local_alerts(&with_rules(json!([item]))));
        }
    }

    #[test]
    fn unrelated_settings_are_ignored_and_not_projected() {
        let input = json!({
            "theme": "dark",
            "webhook": "https://example.invalid",
            "notificationRules": [
                rule("alert_1", true, CHANNEL, EVENT_FAILED)
            ],
        });

        assert_alerts(
            reviewed_local_alerts(&input),
            json!(["run_failed"]),
        );
    }
}
