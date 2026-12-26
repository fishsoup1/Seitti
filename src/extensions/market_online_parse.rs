//! Pure, bounded parsers for official MCP Registry and GitHub metadata payloads.
//!
//! Untrusted strings are normalized as plain display text. Remote endpoint URLs,
//! package URLs, scripts, env, and raw SKILL.md bodies are never surfaced.

use super::{ItemData, market_online_transport::is_lower_hex_40};
use serde_json::{Map, Value};

pub const MAX_REGISTRY_ITEMS_PER_PAGE: usize = 200;
pub const MAX_DIRECTORY_ITEMS: usize = 1000;
pub const MAX_SKILL_ITEMS: usize = 200;
pub const MAX_SKILL_MD_DECODED: usize = 256 * 1024;
pub const MAX_LICENSE_DECODED: usize = 128 * 1024;
const OFFICIAL_META_KEY: &str = "io.modelcontextprotocol.registry/official";

pub(crate) fn clean_text(raw: &str, max_chars: usize) -> String {
    let without_control: String = raw.chars().filter(|c| !c.is_control()).collect();
    without_control
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

pub(crate) fn is_valid_skill_slug(s: &str) -> bool {
    if s.is_empty() || s.len() > 64 || !s.is_ascii() {
        return false;
    }
    if s.starts_with('.') || s.starts_with('-') || s.ends_with('-') || s.contains("--") {
        return false;
    }
    s.bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub(crate) fn is_valid_registry_name(s: &str) -> bool {
    if s.len() < 5 || s.len() > 256 || s.contains("..") {
        return false;
    }
    let Some((ns, slug)) = s.split_once('/') else {
        return false;
    };
    if slug.contains('/') || ns.len() < 3 || ns.len() > 128 {
        return false;
    }
    let nb = ns.as_bytes();
    if !nb[0].is_ascii_alphanumeric() || !nb[nb.len() - 1].is_ascii_alphanumeric() {
        return false;
    }
    if !ns
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
    {
        return false;
    }
    let sb = slug.as_bytes();
    if sb.is_empty() || !sb[0].is_ascii_alphanumeric() {
        return false;
    }
    sb.iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub(crate) fn is_valid_registry_version(v: &str) -> bool {
    if v.is_empty() || v.len() > 64 || !v.is_ascii() || v.eq_ignore_ascii_case("latest") {
        return false;
    }
    let b = v.as_bytes();
    b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'+' | b'-'))
}

fn registry_status(entry: &Value) -> &'static str {
    let status = entry
        .get("_meta")
        .and_then(|m| m.get(OFFICIAL_META_KEY))
        .and_then(|m| m.get("status"))
        .and_then(Value::as_str);
    match status {
        Some("active") => "active",
        Some("deprecated") => "deprecated",
        Some("deleted") => "deleted",
        _ => "unverified",
    }
}

/// Only fixed, well-known transport type labels are allowed. Arbitrary strings,
/// addresses, package commands and env values are never echoed.
fn normalize_transport_type(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "stdio" => Some("stdio"),
        "streamable-http" => Some("streamable-http"),
        "sse" => Some("sse"),
        _ => None,
    }
}

fn push_transport_label(out: &mut Vec<String>, label: &'static str) {
    const MAX_LABELS: usize = 8;
    if out.len() < MAX_LABELS && !out.iter().any(|l| l == label) {
        out.push(label.to_string());
    }
}

fn transport_labels(server: &Map<String, Value>) -> Vec<String> {
    const MAX_LABELS: usize = 8;
    let mut out: Vec<String> = Vec::new();
    if let Some(arr) = server.get("remotes").and_then(Value::as_array) {
        for remote in arr.iter().take(32) {
            if out.len() >= MAX_LABELS {
                break;
            }
            if let Some(label) = remote
                .get("type")
                .and_then(Value::as_str)
                .and_then(normalize_transport_type)
            {
                push_transport_label(&mut out, label);
            }
        }
    }
    if let Some(arr) = server.get("packages").and_then(Value::as_array) {
        for package in arr.iter().take(32) {
            if out.len() >= MAX_LABELS {
                break;
            }
            if let Some(label) = package
                .get("transport")
                .and_then(|t| t.get("type"))
                .and_then(Value::as_str)
                .and_then(normalize_transport_type)
            {
                push_transport_label(&mut out, label);
            }
        }
    }
    out
}

fn registry_item(entry: &Value) -> Result<ItemData, String> {
    let server = entry
        .get("server")
        .and_then(Value::as_object)
        .ok_or_else(|| "目录项缺少 server 对象。".to_string())?;
    let name = server
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| "目录项缺少合法名称。".to_string())?;
    if !is_valid_registry_name(name) {
        return Err("目录项名称不符合官方命名空间/名称约束。".into());
    }
    let version = server
        .get("version")
        .and_then(Value::as_str)
        .ok_or_else(|| "目录项缺少准确版本号。".to_string())?;
    if !is_valid_registry_version(version) {
        return Err("目录项版本不是精确版本标识。".into());
    }
    let display_name = server
        .get("title")
        .and_then(Value::as_str)
        .map(|s| clean_text(s, 120))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| name.to_string());
    let description = server
        .get("description")
        .and_then(Value::as_str)
        .map(|s| clean_text(s, 500))
        .unwrap_or_default();
    let publisher = name.split_once('/').map(|(ns, _)| ns.to_string());
    let labels = transport_labels(server);
    Ok(ItemData {
        entry_key: String::new(),
        name: name.to_string(),
        display_name,
        kind: "mcp",
        description,
        version: version.to_string(),
        version_kind: "registry-version",
        status: registry_status(entry),
        license_status: "unknown",
        license_label: None,
        publisher,
        transport_labels: labels,
    })
}

fn parse_next_cursor(v: &Value) -> Result<Option<String>, String> {
    let Some(metadata) = v.get("metadata") else {
        return Ok(None);
    };
    if metadata.is_null() {
        return Ok(None);
    }
    if !metadata.is_object() {
        return Err("目录 metadata 字段结构异常。".into());
    }
    match metadata.get("nextCursor") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            if s.trim().is_empty() {
                Ok(None)
            } else if s.len() > 1024 || s.chars().any(char::is_control) {
                Err("上游游标格式或长度不合规。".into())
            } else {
                Ok(Some(s.clone()))
            }
        }
        _ => Err("上游游标类型异常。".into()),
    }
}

pub(crate) fn parse_registry_page_value(
    v: &Value,
) -> Result<(Vec<ItemData>, Option<String>), String> {
    let obj = v
        .as_object()
        .ok_or_else(|| "目录响应顶层不是对象。".to_string())?;
    let servers = obj
        .get("servers")
        .and_then(Value::as_array)
        .ok_or_else(|| "目录响应缺少 servers 数组。".to_string())?;
    if servers.len() > MAX_REGISTRY_ITEMS_PER_PAGE {
        return Err("单页目录条目数量超过上限。".into());
    }
    let mut items = Vec::with_capacity(servers.len());
    for entry in servers {
        if !entry.is_object() {
            return Err("servers 数组元素不是对象。".into());
        }
        items.push(registry_item(entry)?);
    }
    let next = parse_next_cursor(v)?;
    Ok((items, next))
}

pub(crate) fn parse_registry_detail_value(
    v: &Value,
    expected_name: &str,
    expected_version: &str,
) -> Result<ItemData, String> {
    if !v.is_object() || v.get("servers").is_some() {
        return Err("版本详情响应不是单个 ServerResponse 对象。".into());
    }
    let item = registry_item(v)?;
    if item.name != expected_name || item.version != expected_version {
        return Err("详情返回的名称或版本与所选目录绑定不一致，已拒绝。".into());
    }
    Ok(item)
}

pub(crate) fn parse_github_commit_ref(v: &Value) -> Result<String, String> {
    let obj = v
        .as_object()
        .ok_or_else(|| "git ref 响应不是对象。".to_string())?;
    if obj.get("ref").and_then(Value::as_str) != Some("refs/heads/main") {
        return Err("git ref 不是 refs/heads/main。".into());
    }
    let target = obj
        .get("object")
        .and_then(Value::as_object)
        .ok_or_else(|| "git ref 缺少 object。".to_string())?;
    if target.get("type").and_then(Value::as_str) != Some("commit") {
        return Err("git ref 目标类型不是 commit。".into());
    }
    let sha = target
        .get("sha")
        .and_then(Value::as_str)
        .ok_or_else(|| "git ref 缺少 commit sha。".to_string())?;
    if !is_lower_hex_40(sha) {
        return Err("commit sha 不是合法 40 位小写十六进制。".into());
    }
    Ok(sha.to_string())
}

pub(crate) fn parse_skill_directory_value(
    v: &Value,
    path_prefix: &str,
    commit: &str,
    publisher: &str,
) -> Result<Vec<ItemData>, String> {
    if !is_lower_hex_40(commit) {
        return Err("内部 commit 绑定无效。".into());
    }
    let arr = v
        .as_array()
        .ok_or_else(|| "目录 listing 响应不是数组。".to_string())?;
    if arr.len() > MAX_DIRECTORY_ITEMS {
        return Err("目录条目数量超过 GitHub 目录上限。".into());
    }
    let mut out = Vec::new();
    for entry in arr {
        if out.len() >= MAX_SKILL_ITEMS {
            break;
        }
        let Some(obj) = entry.as_object() else {
            return Err("目录条目不是对象。".into());
        };
        // Only ordinary directories. Explicitly rejects symlink/submodule/file.
        if obj.get("type").and_then(Value::as_str) != Some("dir") || has_submodule_or_target(obj) {
            continue;
        }
        let Some(name) = obj.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Some(path) = obj.get("path").and_then(Value::as_str) else {
            continue;
        };
        if !is_valid_skill_slug(name) {
            continue;
        }
        let expected_path = format!("{path_prefix}/{name}");
        if path != expected_path {
            continue;
        }
        out.push(ItemData {
            entry_key: String::new(),
            name: name.to_string(),
            display_name: name.to_string(),
            kind: "skill",
            description: String::new(),
            version: commit.to_string(),
            version_kind: "git-commit",
            status: "unverified",
            license_status: "review-required",
            license_label: None,
            publisher: Some(publisher.to_string()),
            transport_labels: Vec::new(),
        });
    }
    Ok(out)
}

fn has_submodule_or_target(obj: &Map<String, Value>) -> bool {
    obj.get("submodule_git_url").is_some_and(|v| !v.is_null())
        || obj.get("target").is_some_and(|v| !v.is_null())
}

pub(crate) fn decode_base64_bounded(s: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    // Bounded canonical base64 length for max_bytes decoded bytes.
    let max_clean = max_bytes.saturating_add(2) / 3 * 4;
    // Raw input may carry GitHub's bounded ASCII line wrapping (60-char lines with
    // LF or CRLF); bound raw size first so whitespace cannot bypass size limits.
    let max_raw = max_clean.saturating_add(max_clean / 8).saturating_add(64);
    if s.len() > max_raw {
        return Err("base64 原始输入长度超过允许范围。".into());
    }

    let mut clean = Vec::with_capacity(s.len().min(max_clean));
    for b in s.bytes() {
        if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            continue;
        }
        if !b.is_ascii() || b.is_ascii_control() {
            return Err("base64 内容包含非法字符。".into());
        }
        clean.push(b);
    }
    if clean.is_empty() || clean.len() % 4 != 0 || clean.len() > max_clean {
        return Err("base64 清理后长度非法或超过上限。".into());
    }

    // Pre-compute declared decoded length to enforce the byte ceiling before decode.
    let pad = usize::from(clean.ends_with(b"="))
        + usize::from(clean.len() >= 2 && clean[clean.len() - 2] == b'=');
    let expected_decoded = (clean.len() / 4).saturating_mul(3).saturating_sub(pad);
    if expected_decoded > max_bytes {
        return Err("解码后内容超过允许大小。".into());
    }

    let bytes = STANDARD
        .decode(clean.as_slice())
        .map_err(|_| "base64 编码非法（字符、padding 或尾部位不合规）。".to_string())?;
    if bytes.len() != expected_decoded || bytes.len() > max_bytes {
        return Err("base64 解码长度异常或超限。".into());
    }
    // Canonical round-trip rejects non-canonical trailing `=` and unused trailing bits.
    if STANDARD.encode(&bytes).as_bytes() != clean.as_slice() {
        return Err("base64 非规范编码（padding 或尾部位非法）。".into());
    }
    Ok(bytes)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SkillFileMeta {
    pub sha: String,
    pub size: u64,
}

const SKILL_LICENSE_CANDIDATES: [&str; 3] = ["LICENSE", "LICENSE.txt", "LICENSE.md"];

/// Inspects the pinned single-skill directory listing from GitHub Contents.
///
/// Only candidate metadata is read; `download_url` and directory scripts are never
/// followed or returned. Required candidates (SKILL.md and any standard LICENSE*
/// file) must be ordinary `file` entries at the exact fixed path, with a 40-hex sha
/// and bounded size, and must not be symlinks or submodules. Returns the validated
/// SKILL.md metadata and whether a license file exists (for review-required only).
pub(crate) fn parse_skill_dir_files(
    v: &Value,
    expected_dir_path: &str,
    max_skill_md_bytes: usize,
) -> Result<(SkillFileMeta, bool), String> {
    let arr = v
        .as_array()
        .ok_or_else(|| "技能目录元数据响应不是数组。".to_string())?;
    if arr.len() > MAX_DIRECTORY_ITEMS {
        return Err("技能单项目录条目数量超过上限。".into());
    }
    let mut skill_md: Option<SkillFileMeta> = None;
    let mut has_license = false;
    let mut seen_names: Vec<&str> = Vec::new();

    for entry in arr {
        let obj = entry
            .as_object()
            .ok_or_else(|| "技能目录条目不是对象。".to_string())?;
        let Some(name) = obj.get("name").and_then(Value::as_str) else {
            return Err("技能目录条目缺少 name。".into());
        };
        let is_candidate = name == "SKILL.md" || SKILL_LICENSE_CANDIDATES.contains(&name);
        if !is_candidate {
            continue; // ignore scripts, README, subdirectories unrelated to review
        }
        if seen_names.contains(&name) {
            return Err("技能目录候选文件存在重复 name。".into());
        }
        seen_names.push(name);

        let path = obj
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| "候选文件缺少 path。".to_string())?;
        let expected_path = format!("{expected_dir_path}/{name}");
        if path != expected_path {
            return Err("候选文件 path 与固定技能目录路径不一致。".into());
        }
        if obj.get("type").and_then(Value::as_str) != Some("file") || has_submodule_or_target(obj) {
            return Err("候选文件不是普通文件（拒绝 symlink/submodule/target）。".into());
        }
        let sha = obj
            .get("sha")
            .and_then(Value::as_str)
            .ok_or_else(|| "候选文件缺少 sha。".to_string())?;
        if !is_lower_hex_40(sha) {
            return Err("候选文件 sha 不是合法 40 位小写十六进制。".into());
        }
        let size = obj
            .get("size")
            .and_then(Value::as_u64)
            .ok_or_else(|| "候选文件缺少合法 size。".to_string())?;
        let limit = if name == "SKILL.md" {
            max_skill_md_bytes as u64
        } else {
            MAX_LICENSE_DECODED as u64
        };
        if size > limit {
            return Err("候选文件声明 size 超过上限。".into());
        }
        if name == "SKILL.md" {
            skill_md = Some(SkillFileMeta {
                sha: sha.to_string(),
                size,
            });
        } else {
            has_license = true;
        }
    }

    let skill_md = skill_md.ok_or_else(|| "技能目录缺少普通 SKILL.md 文件。".to_string())?;
    Ok((skill_md, has_license))
}

pub(crate) fn decode_github_file_text(
    v: &Value,
    expected_path: &str,
    expected: &SkillFileMeta,
    max_bytes: usize,
) -> Result<String, String> {
    let obj = v
        .as_object()
        .ok_or_else(|| "文件内容响应不是对象。".to_string())?;
    if obj.get("type").and_then(Value::as_str) != Some("file") || has_submodule_or_target(obj) {
        return Err("目标路径不是普通文件（拒绝 symlink/submodule/target）。".into());
    }
    if obj.get("path").and_then(Value::as_str) != Some(expected_path) {
        return Err("文件返回 path 与预定目录路径不一致。".into());
    }
    let sha = obj
        .get("sha")
        .and_then(Value::as_str)
        .ok_or_else(|| "文件响应缺少 sha。".to_string())?;
    if sha != expected.sha {
        return Err("文件 sha 与目录元数据记录不一致。".into());
    }
    let size = obj
        .get("size")
        .and_then(Value::as_u64)
        .ok_or_else(|| "文件响应缺少合法 size。".to_string())?;
    if size != expected.size || size > max_bytes as u64 {
        return Err("文件 size 与目录元数据记录不一致或超限。".into());
    }
    if obj.get("encoding").and_then(Value::as_str) != Some("base64") {
        return Err("文件内容编码不是 base64。".into());
    }
    let content = obj
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| "文件响应缺少 content。".to_string())?;
    let bytes = decode_base64_bounded(content, max_bytes)?;
    if bytes.len() as u64 != size {
        return Err("解码后字节数与 size 不一致。".into());
    }
    String::from_utf8(bytes).map_err(|_| "文本文件不是有效 UTF-8。".into())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ScalarField {
    Missing,
    Simple(String),
    Complex,
}

pub(crate) fn parse_simple_scalar(raw: &str) -> ScalarField {
    let t = raw.trim();
    if t.is_empty() {
        return ScalarField::Missing;
    }
    if t.starts_with('"') {
        if t.len() >= 2 && t.ends_with('"') {
            let inner = &t[1..t.len() - 1];
            if !inner.contains('"') && !inner.contains('\\') && !inner.chars().any(char::is_control)
            {
                return ScalarField::Simple(inner.to_string());
            }
        }
        return ScalarField::Complex;
    }
    if t.starts_with('\'') {
        if t.len() >= 2 && t.ends_with('\'') {
            let inner = &t[1..t.len() - 1];
            if !inner.contains('\'') && !inner.chars().any(char::is_control) {
                return ScalarField::Simple(inner.to_string());
            }
        }
        return ScalarField::Complex;
    }
    if t.starts_with(['|', '>', '[', '{', '&', '*', '!', '%', '@', '`'])
        || t.starts_with("- ")
        || t.starts_with('?')
        || t.contains(": ")
        || t.ends_with(':')
        || t.contains(" #")
        || t.chars().any(char::is_control)
    {
        return ScalarField::Complex;
    }
    ScalarField::Simple(t.to_string())
}

#[derive(Debug, Default, Clone)]
pub(crate) struct SkillFrontmatter {
    pub found: bool,
    pub malformed: bool,
    pub name: Option<String>,
    pub description: Option<String>,
    pub license: Option<String>,
    pub license_complex: bool,
}

/// Conservative line parser: extracts only top-level `name`, `description`, and
/// `license` scalars. Complex YAML is flagged for manual review, never evaluated.
pub(crate) fn parse_skill_frontmatter(text: &str) -> SkillFrontmatter {
    let trimmed_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = trimmed_bom.split('\n');
    let first = lines.next().unwrap_or("").trim_end_matches('\r');
    if first != "---" {
        return SkillFrontmatter {
            found: false,
            malformed: true,
            license_complex: true,
            ..SkillFrontmatter::default()
        };
    }
    let mut body_lines: Vec<&str> = Vec::new();
    let mut closed = false;
    for (idx, raw) in lines.by_ref().enumerate() {
        if idx >= 512 {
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
        return SkillFrontmatter {
            found: true,
            malformed: true,
            license_complex: true,
            ..SkillFrontmatter::default()
        };
    }
    let mut out = SkillFrontmatter {
        found: true,
        ..SkillFrontmatter::default()
    };
    for line in body_lines {
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        if line.starts_with(' ') || line.starts_with('\t') || line.starts_with('-') {
            // Nested/indented lines are never read as top-level fields.
            out.malformed = true;
            continue;
        }
        let Some((key_raw, value_raw)) = line.split_once(':') else {
            out.malformed = true;
            out.license_complex = true;
            continue;
        };
        let key = key_raw.trim();
        if key.is_empty() || key.contains(char::is_whitespace) {
            out.malformed = true;
            out.license_complex = true;
            continue;
        }
        match key {
            "name" => match parse_simple_scalar(value_raw) {
                ScalarField::Simple(s) if is_valid_skill_slug(&s) => out.name = Some(s),
                ScalarField::Missing => {}
                _ => out.malformed = true,
            },
            "description" => {
                if let ScalarField::Simple(s) = parse_simple_scalar(value_raw) {
                    let clean = clean_text(&s, 500);
                    if !clean.is_empty() {
                        out.description = Some(clean);
                    }
                }
            }
            "license" => match parse_simple_scalar(value_raw) {
                ScalarField::Simple(s) => {
                    let clean = clean_text(&s, 80);
                    if clean.is_empty() || clean.contains("://") {
                        out.license_complex = true;
                    } else {
                        out.license = Some(clean);
                    }
                }
                _ => out.license_complex = true,
            },
            _ => {}
        }
    }
    out
}
