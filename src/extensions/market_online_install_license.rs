//! Mechanical license template and strict frontmatter checks for SM05 isolated packages.
//!
//! No legal safety claim is made: only exact normalized Apache-2.0 template equality
//! (against the repository's full Apache-2.0 LICENSE) and conservative standard MIT
//! template + copyright notice matching are accepted. Custom/GPL/missing/extra or
//! contradictory terms never pass.

use super::super::market_online_parse::{
    ScalarField, is_valid_skill_slug, parse_simple_scalar, parse_skill_frontmatter,
};
use crate::Result;
use std::{collections::HashMap, sync::LazyLock};

const APACHE_LICENSE_TEXT: &str = include_str!("../../LICENSE");

const MIT_BODY: &str = "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.";

static APACHE_NORMALIZED: LazyLock<String> =
    LazyLock::new(|| normalize_license_ws(APACHE_LICENSE_TEXT));

fn normalize_license_ws(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Only LF / CR / TAB control characters are permitted in reviewed plain text;
/// NUL, ESC and all other non-text controls are rejected.
pub(crate) fn validate_plain_text(text: &str, max_bytes: usize) -> Result<()> {
    if text.len() > max_bytes {
        return Err("文本文件超过单文件 128KiB 大小上限。".into());
    }
    for c in text.chars() {
        if c == '\0' || (c.is_control() && !matches!(c, '\n' | '\r' | '\t')) {
            return Err("文本文件包含 NUL 或非文本控制字符。".into());
        }
    }
    Ok(())
}

fn matches_apache_2_0(text: &str) -> bool {
    let trimmed = text.strip_prefix('\u{feff}').unwrap_or(text);
    normalize_license_ws(trimmed) == *APACHE_NORMALIZED
}

fn is_valid_mit_copyright_line(line: &str) -> bool {
    let Some(rest) = line
        .strip_prefix("Copyright (c)")
        .or_else(|| line.strip_prefix("Copyright (C)"))
        .map(str::trim)
    else {
        return false;
    };
    if rest.is_empty() || rest.len() > 160 || rest.chars().any(char::is_control) {
        return false;
    }
    let Some(first) = rest.split_whitespace().next() else {
        return false;
    };
    // Allow year or year range (e.g. 2024 or 2024-2026) followed by holder text.
    let parts: Vec<&str> = first.split('-').collect();
    if parts.is_empty()
        || parts.len() > 2
        || !parts
            .iter()
            .all(|p| p.len() == 4 && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    let holder = rest[first.len()..].trim();
    if holder.is_empty()
        || holder.len() > 100
        || holder.starts_with([';', ':', '=', '.'])
        || holder.contains([';', '=', '\n', '\r'])
        || !holder.chars().any(|c| c.is_alphanumeric())
    {
        return false;
    }
    // Conservative rejection of obvious license/restriction clauses smuggled into
    // the copyright holder position. This is a mechanical filter, not legal review.
    let lower = holder.to_lowercase();
    const FORBIDDEN_HOLDER_TERMS: &[&str] = &[
        "no commercial",
        "non-commercial",
        "noncommercial",
        "commercial use",
        "commercial purposes",
        "commercial license",
        "personal use",
        "private use",
        "internal use",
        "educational use",
        "research use",
        "academic use",
        "non-profit",
        "nonprofit",
        "redistribution",
        "redistribute",
        "derivative",
        "sublicense",
        "sub-license",
        "permission",
        "permitted",
        "prohibited",
        "forbidden",
        "not allowed",
        "may not",
        "must not",
        "shall not",
        "all rights reserved",
        "rights reserved",
        "license",
        "licence",
        "licensed",
        "under the terms",
        "modification",
        "modify",
        "only for",
        "not for",
        "no use",
        "use restriction",
        "no rights",
        "without permission",
        "except",
        "restriction",
        "limitation",
    ];
    !FORBIDDEN_HOLDER_TERMS
        .iter()
        .any(|term| lower.contains(term))
}

fn matches_mit(text: &str) -> bool {
    let normalized_nl = text
        .strip_prefix('\u{feff}')
        .unwrap_or(text)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let lines: Vec<&str> = normalized_nl
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.len() < 3 || lines[0] != "MIT License" || !is_valid_mit_copyright_line(lines[1]) {
        return false;
    }
    normalize_license_ws(&lines[2..].join(" ")) == MIT_BODY
}

/// Verifies the raw per-skill LICENSE text. Returns `Some("Apache-2.0")` or
/// `Some("MIT")` only on complete canonical match, `None` otherwise.
pub(crate) fn verify_license_text(text: &str) -> Option<&'static str> {
    if text.trim().is_empty() {
        return None;
    }
    if matches_apache_2_0(text) {
        return Some("Apache-2.0");
    }
    if matches_mit(text) {
        return Some("MIT");
    }
    None
}

#[derive(Debug, Clone)]
pub(crate) struct StrictSkillFrontmatter {
    pub license: Option<String>,
}

/// Strict Agent Skills frontmatter validator for installation review:
/// - Requires `---` fenced block, unique simple top-level keys, no complex YAML;
/// - Requires valid `name` exactly equal to catalog slug and non-empty `description`;
/// - Rejects duplicate `name`/`description`/`license` (or any duplicate top-level key).
pub(crate) fn verify_skill_frontmatter_strict(
    text: &str,
    expected_slug: &str,
) -> Result<StrictSkillFrontmatter> {
    if !is_valid_skill_slug(expected_slug) {
        return Err("目录技能 slug 不合法。".into());
    }
    let trimmed_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = trimmed_bom.split('\n');
    let first = lines.next().unwrap_or("").trim_end_matches('\r');
    if first != "---" {
        return Err("SKILL.md 缺少起始 frontmatter `---` 标记。".into());
    }
    let mut body_lines: Vec<&str> = Vec::new();
    let mut closed = false;
    for (idx, raw) in lines.by_ref().enumerate() {
        if idx >= 256 {
            break;
        }
        let line = raw.trim_end_matches('\r');
        if line == "---" {
            closed = true;
            break;
        }
        body_lines.push(line);
    }
    if !closed {
        return Err("SKILL.md frontmatter 未闭合或行数超限。".into());
    }

    let mut seen_keys: HashMap<&str, usize> = HashMap::new();
    for line in body_lines {
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        if line.starts_with(' ') || line.starts_with('\t') || line.starts_with('-') {
            return Err("不支持嵌套/列表等复杂 YAML frontmatter，已阻断。".into());
        }
        let Some((key_raw, value_raw)) = line.split_once(':') else {
            return Err("frontmatter 行缺少键值分隔符。".into());
        };
        let key = key_raw.trim();
        if key.is_empty()
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err("frontmatter 键名不合法。".into());
        }
        *seen_keys.entry(key).or_insert(0) += 1;
        if seen_keys[key] > 1 {
            return Err("frontmatter 存在重复字段声明。".into());
        }
        match parse_simple_scalar(value_raw) {
            ScalarField::Simple(s) => {
                if s.chars()
                    .any(|c| c == '\0' || (c.is_control() && c != '\t'))
                {
                    return Err("frontmatter 标量包含非法控制字符。".into());
                }
            }
            ScalarField::Missing => {
                if matches!(key, "name" | "description" | "license") {
                    return Err("frontmatter 必需字段为空。".into());
                }
            }
            ScalarField::Complex => {
                return Err("frontmatter 含复杂 YAML 标量，诚实阻断而不猜测解析。".into());
            }
        }
    }

    let fm = parse_skill_frontmatter(text);
    if !fm.found || fm.malformed || fm.license_complex {
        return Err("SKILL.md frontmatter 结构复杂或解析未通过严格校验。".into());
    }
    let Some(name) = fm.name.filter(|n| is_valid_skill_slug(n)) else {
        return Err("SKILL.md frontmatter name 缺失或不合法。".into());
    };
    if name != expected_slug {
        return Err("SKILL.md frontmatter name 与目录 slug 不一致。".into());
    }
    let Some(_description) = fm.description.filter(|d| !d.trim().is_empty()) else {
        return Err("SKILL.md frontmatter description 缺失或为空。".into());
    };

    Ok(StrictSkillFrontmatter {
        license: fm.license,
    })
}

/// Returns `Ok(())` when explicit frontmatter `license` is absent (relies solely on
/// verified per-skill LICENSE text) or strictly consistent / points only to the
/// verified license file. Any contradictory or complex declaration returns `Err`.
pub(crate) fn check_frontmatter_license_consistency(
    declared: Option<&str>,
    verified_id: &str,
    verified_file: &str,
) -> std::result::Result<(), &'static str> {
    let Some(raw) = declared else {
        return Ok(());
    };
    let l = raw.trim();
    if l == verified_id || l == verified_file {
        return Ok(());
    }
    if l == format!("Complete terms in {verified_file}") {
        return Ok(());
    }
    Err("frontmatter license 声明与已核实原许可文件不一致或指向不明确。")
}
