use serde_json::json;

const INVALID: &str = "scheduled-auto-export-invalid";
const MAX_TEMPLATE_CHARS: usize = 72;

const SUPPORTED_FORMATS: [&str; 8] = [
    "Csv",
    "Json",
    "Jsonl",
    "Xlsx",
    "Sqlite",
    "Xml",
    "Html",
    "Markdown",
];

const MARKERS: [&str; 4] = ["{task}", "{date}", "{time}", "{runId}"];

fn invalid() -> String {
    INVALID.to_owned()
}

fn is_allowed_literal(ch: char) -> bool {
    ch.is_ascii_alphanumeric()
        || ch == ' '
        || ch == '_'
        || ch == '-'
        || ('\u{4E00}'..='\u{9FFF}').contains(&ch)
}

fn valid_filename_template(template: &str) -> bool {
    let char_count = template.chars().count();
    if !(1..=MAX_TEMPLATE_CHARS).contains(&char_count) {
        return false;
    }

    let mut remaining = template;
    while let Some(ch) = remaining.chars().next() {
        if ch == '{' {
            let mut consumed = false;
            for marker in &MARKERS {
                if remaining.starts_with(*marker) {
                    remaining = &remaining[marker.len()..];
                    consumed = true;
                    break;
                }
            }
            if !consumed {
                return false;
            }
            continue;
        }

        if !is_allowed_literal(ch) {
            return false;
        }
        remaining = &remaining[ch.len_utf8()..];
    }

    true
}

pub fn reviewed_auto_export(settings: &serde_json::Value) -> Result<Option<serde_json::Value>, String> {
    let settings = settings.as_object().ok_or_else(invalid)?;

    let enabled = match settings.get("autoExportEnabled") {
        None => return Ok(None),
        Some(value) => value.as_bool().ok_or_else(invalid)?,
    };
    if !enabled {
        return Ok(None);
    }

    let conflict_policy = settings
        .get("conflictPolicy")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(invalid)?;
    if conflict_policy != "rename" {
        return Err(invalid());
    }

    let export_format = settings
        .get("autoExportFormat")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(invalid)?;
    if !SUPPORTED_FORMATS.contains(&export_format) {
        return Err(invalid());
    }

    let export_empty_file = settings
        .get("exportEmptyFile")
        .and_then(serde_json::Value::as_bool)
        .ok_or_else(invalid)?;

    let filename_template = settings
        .get("filenameTemplate")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(invalid)?;
    if !valid_filename_template(filename_template) {
        return Err(invalid());
    }

    Ok(Some(json!({
        "format": export_format,
        "template": filename_template,
        "empty": export_empty_file,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    const INVALID_ERROR: &str = "scheduled-auto-export-invalid";

    fn base_settings() -> serde_json::Value {
        json!({
            "autoExportEnabled": true,
            "conflictPolicy": "rename",
            "autoExportFormat": "Csv",
            "exportEmptyFile": false,
            "filenameTemplate": "report-{date}-{runId}"
        })
    }

    fn assert_invalid(settings: &serde_json::Value) {
        assert_eq!(
            reviewed_auto_export(settings),
            Err(INVALID_ERROR.to_string())
        );
    }

    fn with_template(template: &str) -> serde_json::Value {
        let mut settings = base_settings();
        settings["filenameTemplate"] = json!(template);
        settings
    }

    fn assert_valid_template(template: &str) {
        let settings = with_template(template);
        assert_eq!(
            reviewed_auto_export(&settings),
            Ok(Some(json!({
                "format": "Csv",
                "template": template,
                "empty": false
            }))),
            "expected valid template: {template:?}"
        );
    }

    fn assert_invalid_template(template: &str) {
        let settings = with_template(template);
        assert_eq!(
            reviewed_auto_export(&settings),
            Err(INVALID_ERROR.to_string()),
            "expected invalid template: {template:?}"
        );
    }

    #[test]
    fn missing_or_false_enabled_returns_none() {
        assert_eq!(reviewed_auto_export(&json!({})), Ok(None));
        assert_eq!(
            reviewed_auto_export(&json!({ "autoExportEnabled": false })),
            Ok(None)
        );

        let missing_with_invalid_controls = json!({
            "conflictPolicy": "overwrite",
            "autoExportFormat": null,
            "exportEmptyFile": 1,
            "filenameTemplate": "../bad\n",
            "unrelated": { "format": "Json", "template": "bad" }
        });
        assert_eq!(
            reviewed_auto_export(&missing_with_invalid_controls),
            Ok(None)
        );

        let disabled_with_invalid_controls = json!({
            "autoExportEnabled": false,
            "conflictPolicy": "overwrite",
            "autoExportFormat": "Yaml",
            "exportEmptyFile": "yes",
            "filenameTemplate": "../bad\n",
            "unrelated": { "format": "Json", "template": "bad" }
        });
        assert_eq!(
            reviewed_auto_export(&disabled_with_invalid_controls),
            Ok(None)
        );
    }

    #[test]
    fn settings_must_be_object_even_when_controls_absent() {
        for settings in [
            json!(null),
            json!([]),
            json!("settings"),
            json!(7),
            json!(true),
        ] {
            assert_invalid(&settings);
        }
    }

    #[test]
    fn enabled_must_be_boolean_when_present() {
        for value in [
            json!(null),
            json!("true"),
            json!("false"),
            json!(1),
            json!(0),
            json!([]),
            json!({}),
        ] {
            let mut settings = base_settings();
            settings["autoExportEnabled"] = value;
            assert_invalid(&settings);
        }
    }

    #[test]
    fn accepts_every_exact_format() {
        for format in [
            "Csv", "Json", "Jsonl", "Xlsx", "Sqlite", "Xml", "Html", "Markdown",
        ] {
            let mut settings = base_settings();
            settings["autoExportFormat"] = json!(format);
            assert_eq!(
                reviewed_auto_export(&settings),
                Ok(Some(json!({
                    "format": format,
                    "template": "report-{date}-{runId}",
                    "empty": false
                })))
            );
        }
    }

    #[test]
    fn rejects_non_exact_or_unknown_formats() {
        for bad in [
            "csv", "CSV", "json", "JsonL", "XLSX", "Sqlite3", "XML", "HTML", "Md",
            "Yaml", "Tsv", "Csv ", " Csv", "Csv\n", "",
        ] {
            let mut settings = base_settings();
            settings["autoExportFormat"] = json!(bad);
            assert_invalid(&settings);
        }

        for value in [
            json!(null),
            json!(1),
            json!(true),
            json!([]),
            json!({}),
        ] {
            let mut settings = base_settings();
            settings["autoExportFormat"] = value;
            assert_invalid(&settings);
        }

        let mut missing = base_settings();
        missing
            .as_object_mut()
            .unwrap()
            .remove("autoExportFormat");
        assert_invalid(&missing);
    }

    #[test]
    fn conflict_policy_must_be_exact_rename() {
        for bad in [
            "Rename",
            "RENAME",
            "overwrite",
            "replace",
            "rename ",
            " rename",
            "",
            "rename\n",
        ] {
            let mut settings = base_settings();
            settings["conflictPolicy"] = json!(bad);
            assert_invalid(&settings);
        }

        for value in [
            json!(null),
            json!(true),
            json!(1),
            json!([]),
            json!({}),
        ] {
            let mut settings = base_settings();
            settings["conflictPolicy"] = value;
            assert_invalid(&settings);
        }

        let mut missing = base_settings();
        missing
            .as_object_mut()
            .unwrap()
            .remove("conflictPolicy");
        assert_invalid(&missing);
    }

    #[test]
    fn export_empty_file_must_be_strict_boolean() {
        let mut true_settings = base_settings();
        true_settings["exportEmptyFile"] = json!(true);
        let true_output = reviewed_auto_export(&true_settings).unwrap().unwrap();
        assert_eq!(true_output["empty"], json!(true));

        let false_settings = base_settings();
        let false_output = reviewed_auto_export(&false_settings).unwrap().unwrap();
        assert_eq!(false_output["empty"], json!(false));

        for value in [
            json!(null),
            json!(0),
            json!(1),
            json!("true"),
            json!("false"),
            json!([]),
            json!({}),
        ] {
            let mut settings = base_settings();
            settings["exportEmptyFile"] = value;
            assert_invalid(&settings);
        }

        let mut missing = base_settings();
        missing
            .as_object_mut()
            .unwrap()
            .remove("exportEmptyFile");
        assert_invalid(&missing);
    }

    #[test]
    fn filename_template_must_be_present_string() {
        for value in [
            json!(null),
            json!(1),
            json!(true),
            json!([]),
            json!({}),
            json!(["report"]),
        ] {
            let mut settings = base_settings();
            settings["filenameTemplate"] = value;
            assert_invalid(&settings);
        }

        let mut missing = base_settings();
        missing
            .as_object_mut()
            .unwrap()
            .remove("filenameTemplate");
        assert_invalid(&missing);
    }

    #[test]
    fn accepts_ascii_cjk_spaces_underscore_hyphen_and_exact_markers() {
        for template in [
            "Report 2026_12-24",
            "导出_任务-结果 2026",
            "\u{4E00}\u{9FFF}",
            "{task}",
            "{date}",
            "{time}",
            "{runId}",
            "{task}-{date}-{time}-{runId}",
            "任务_{task}-{date}_{time}-{runId}",
            "x{task}y{date}z{time}w{runId}",
            "{task}{task}{date}{date}{time}{time}{runId}{runId}",
        ] {
            assert_valid_template(template);
        }
    }

    #[test]
    fn rejects_disallowed_unicode_and_lookalike_digits() {
        for template in [
            "\u{4DFF}",
            "\u{A000}",
            "\u{3007}",
            "\u{FF11}",
            "\u{0661}",
            "\u{0967}",
            "\u{2460}",
            "report-\u{FF11}",
            "report-\u{0661}",
            "caf\u{00E9}",
            "\u{FF41}\u{FF42}",
        ] {
            assert_invalid_template(template);
        }
    }

    #[test]
    fn rejects_paths_punctuation_control_chars_and_line_breaks() {
        for template in [
            "report.txt",
            "../report",
            "dir/report",
            "dir\\report",
            "C:report",
            "C:\\report",
            "/report",
            "report/",
            "report:2026",
            "report!",
            "report?",
            "report*",
            "report|name",
            "report(1)",
            "report[1]",
            "report#1",
            "report+1",
            "report=1",
            "report,1",
            "report;1",
            "report\tname",
            "report\nname",
            "report\rname",
            "report\r\nname",
            "report\n",
            "report\r",
            "report\r\n",
            "report{date}\n",
            "report{date}\r\n",
            "report\u{2028}name",
            "report\u{2029}name",
            "report\u{0085}name",
            "report\u{000B}name",
            "report\u{000C}name",
            "report\u{00A0}name",
            "report\u{0000}name",
        ] {
            assert_invalid_template(template);
        }
    }

    #[test]
    fn rejects_unbalanced_unknown_case_variant_and_unnamed_markers() {
        for template in [
            "",
            "{}",
            "{task",
            "task}",
            "{{task}",
            "{task}}",
            "}{task}",
            "{user}",
            "{unknown}",
            "{runid}",
            "{RunId}",
            "{RUNID}",
            "{Task}",
            "{DATE}",
            "{Time}",
            "{ task}",
            "{task }",
            "{ runId }",
            "{task:}",
            "{task-}",
            "{task}{}",
            "{task}{user}",
            "{task}{date",
            "{task{date}}",
            "{{task}}",
            "{task}{task",
            "{task}} ",
            " {task",
        ] {
            assert_invalid_template(template);
        }
    }

    #[test]
    fn enforces_72_unicode_character_template_limit_including_markers() {
        let valid = [
            "a".repeat(72),
            "汉".repeat(72),
            format!("{}{}", "x".repeat(66), "{task}"),
            format!("{}{}", "汉".repeat(65), "{runId}"),
            "{task}".repeat(12),
        ];
        for template in &valid {
            assert_valid_template(template);
        }

        let invalid = [
            "a".repeat(73),
            "汉".repeat(73),
            format!("{}{}", "x".repeat(67), "{task}"),
            format!("{}{}", "汉".repeat(66), "{runId}"),
            "{task}".repeat(13),
        ];
        for template in &invalid {
            assert_invalid_template(template);
        }
    }

    #[test]
    fn returns_exact_projection_without_copying_or_interpreting_unrelated_settings() {
        let settings = json!({
            "autoExportEnabled": true,
            "conflictPolicy": "rename",
            "autoExportFormat": "Markdown",
            "exportEmptyFile": true,
            "filenameTemplate": "导出-{task}-{date}_{time}-{runId}",
            "theme": "dark",
            "format": "NotTheOutput",
            "template": "not-the-output",
            "empty": "not-the-output",
            "nested": {
                "autoExportEnabled": false,
                "conflictPolicy": "overwrite",
                "autoExportFormat": "Yaml",
                "filenameTemplate": "../bad\n"
            }
        });

        let output = reviewed_auto_export(&settings).unwrap().unwrap();
        assert_eq!(
            output,
            json!({
                "format": "Markdown",
                "template": "导出-{task}-{date}_{time}-{runId}",
                "empty": true
            })
        );

        let object = output.as_object().unwrap();
        assert_eq!(object.len(), 3);
        assert!(!object.contains_key("conflictPolicy"));
        assert!(!object.contains_key("theme"));
        assert!(!object.contains_key("nested"));
    }
}
