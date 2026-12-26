//! Layer 3A — Progressive `<workspace>/skills/<id>/SKILL.md` Registry (`docs/PRD.md` §5.7).
//!
//! Stores reusable scraping methodology skills as plain Markdown files with YAML
//! frontmatter. Only compact metadata (`id`, `name`, `description`, `tags`) is
//! indexed by default; full Markdown bodies are loaded on demand when matched.

use crate::{
    Result,
    extensions::guard::{sanitize_skill_body_for_prompt, validate_skill_id},
    storage::now_str,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMeta {
    pub id: String,
    pub name: String,
    pub description: String,
    pub tags: Vec<String>,
    pub triggers: Vec<String>,
    pub enabled: bool,
    pub builtin: bool,
    pub path: String,
    pub body_chars: usize,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDocument {
    #[serde(flatten)]
    pub meta: SkillMeta,
    pub body: String,
}

const BUILTIN_SKILLS: &[(&str, &str)] = &[
    (
        "ecommerce-sku-table",
        "---\nname: 电商多规格与参数表提取\ndescription: 指导 AI Agent 识别商品卡片、规格参数表（table/dl/ul）、原价与现价以及主图链接，优先使用稳定语义选择器。\ntags: [电商, SKU, 表格, 商品详情]\ntriggers: [价格, 商品, sku, 规格, 参数表, 销量, 店铺, product, price]\nenabled: true\nbuiltin: true\n---\n\n# 电商多规格与参数表提取指南\n\n1. **主列表容器优先语义化**：优先寻找商品卡片重复父容器（如 `[data-sku]`、`.product-item`、`.goods-card`），禁止使用绝对路径 `/html/body/...`。\n2. **价格字段分离**：同时出现促销价与划线原价时，拆分为 `price`（主现价）与 `original_price`（划线价），避免拼成杂乱字符串。\n3. **规格参数表对齐**：对于 `<table>` 或 `<dl><dt>/<dd>` 参数区块，以键名文本对齐字段而非依赖固定列序号。\n4. **图片属性优先级**：图片字段优先读取 `src`，懒加载场景回退检查 `data-src` / `data-original`。\n",
    ),
    (
        "pagination-and-scroll",
        "---\nname: 分页与无限滚动识别策略\ndescription: 辨别静态 href 翻页、AJAX 点击“下一页/加载更多”与瀑布流无限滚动，匹配最合适的 Scrapy 或 Playwright 引擎策略。\ntags: [分页, 滚动加载, 翻页策略, Playwright]\ntriggers: [分页, 翻页, 下一页, 滚动, 瀑布流, 加载更多, pagination, next, scroll]\nenabled: true\nbuiltin: true\n---\n\n# 分页与无限滚动识别策略\n\n1. **静态 `<a href>` 翻页**：若“下一页”按钮具备真实可访问的 `href` 且不含 `javascript:`，优先设置 `nextAction: \"href\"` 与 `enginePolicy: \"scrapy\"`。\n2. **点击异步翻页 / Load More**：若按钮为 `<button>` 或 `href=\"#\"`，设置 `nextAction: \"click\"` 并路由至 `playwright`。\n3. **无限滚动列表**：若无显式翻页控件且列表随滚动追加，优先保留卡片容器选择器并开启滚动与行指纹去重。\n4. **翻页收敛防死循环**：显式设置合理的 `maxPages` 上限（默认 5–10 页），遇到禁用态（`disabled` / `aria-disabled=\"true\"`）立即停止。\n",
    ),
    (
        "json-api-and-har",
        "---\nname: JSON API 与 HAR 接口结构抽取\ndescription: 辅助识别列表 JSON 响应中的 itemsKey 数组路径、嵌套对象字段点路径及 SSR 内嵌 JSON 状态块。\ntags: [JSON, API, HAR, SSR]\ntriggers: [api, json, har, 接口, itemskey, 列表接口, hydration, __next_data__]\nenabled: true\nbuiltin: true\n---\n\n# JSON API 与 HAR 接口结构抽取指南\n\n1. **定位列表数组 `itemsKey`**：优先寻找包含对象数组（长度 ≥ 2 且对象键结构一致）的字段路径，例如 `data.items`、`result.list` 或 `records`。\n2. **嵌套字段点路径**：嵌套属性采用点路径（如 `author.name`、`pricing.amount`）映射，保持字段名简洁稳定。\n3. **SSR 内嵌数据**：对于现代前端框架页面，优先检查 `<script id=\"__NEXT_DATA__\">` 或 `application/ld+json` 结构化数据，避免对易变混淆 class 名写脆弱选择器。\n",
    ),
];

pub fn skills_dir(workspace: &Path) -> PathBuf {
    workspace.join("skills")
}

/// Seeds the 3 clean-room built-in methodology skills once when `<workspace>/skills/` is empty.
pub fn ensure_seed_skills(workspace: &Path) -> Result<PathBuf> {
    let dir = skills_dir(workspace);
    let existed = dir.exists();
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建 skills 目录：{e}"))?;
    let has_any = existed
        && fs::read_dir(&dir)
            .ok()
            .is_some_and(|mut it| it.any(|e| e.ok().is_some_and(|x| x.path().join("SKILL.md").is_file())));
    if !has_any {
        for (id, content) in BUILTIN_SKILLS {
            let sd = dir.join(id);
            let target = sd.join("SKILL.md");
            if !target.exists() {
                fs::create_dir_all(&sd).map_err(|e| e.to_string())?;
                fs::write(&target, content).map_err(|e| e.to_string())?;
            }
        }
    }
    seed_reverse_skill_pack(workspace, &dir)?;
    Ok(dir)
}

const REVERSE_PACK_MARKER: &str = ".reverse-skill-pack-v1";

/// Seeds the normalized `reverse-skill` pack (27 skills + `_shared` router/contract) once per workspace.
fn seed_reverse_skill_pack(workspace: &Path, dir: &Path) -> Result<()> {
    if crate::extensions::reverse_pack::REVERSE_SKILL_FILES.is_empty() {
        return Ok(());
    }
    let marker = dir.join(REVERSE_PACK_MARKER);
    if marker.exists() {
        return Ok(());
    }
    for (rel, content) in crate::extensions::reverse_pack::REVERSE_SKILL_FILES {
        let target = dir.join(rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("无法创建逆向技能目录：{e}"))?;
        }
        if !target.exists() {
            fs::write(&target, content).map_err(|e| format!("写入逆向技能失败：{e}"))?;
        }
    }
    fs::create_dir_all(workspace.join("js_reverse_cache").join("tasks"))
        .map_err(|e| format!("无法创建 js_reverse_cache 目录：{e}"))?;
    fs::write(&marker, "reverse-skill pack v1\n").map_err(|e| e.to_string())?;
    Ok(())
}

fn parse_inline_list(raw: &str) -> Vec<String> {
    let trimmed = raw.trim().trim_start_matches('[').trim_end_matches(']');
    trimmed
        .split([',', '，'])
        .map(|s| s.trim().trim_matches('"').trim_matches('\'').to_owned())
        .filter(|s| !s.is_empty())
        .collect()
}

fn parse_skill_markdown(id: &str, path: &Path, raw: &str) -> SkillDocument {
    let text = raw.trim_start_matches('\u{feff}');
    let mut name = id.to_owned();
    let mut description = String::new();
    let mut tags = Vec::new();
    let mut triggers = Vec::new();
    let mut enabled = true;
    let mut builtin = false;
    let mut body = text.to_owned();

    if let Some(rest) = text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n")) {
        if let Some(end_idx) = rest.find("\n---").or_else(|| rest.find("\r\n---")) {
            let fm = &rest[..end_idx];
            let after = &rest[end_idx..];
            body = after
                .trim_start_matches("\r\n---")
                .trim_start_matches("\n---")
                .trim_start_matches(['\r', '\n'])
                .to_owned();
            for line in fm.lines() {
                let Some((k, v)) = line.split_once(':') else { continue };
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim().trim_matches('"').trim_matches('\'');
                match key.as_str() {
                    "name" if !val.is_empty() => name = val.to_owned(),
                    "description" => description = val.to_owned(),
                    "tags" => tags = parse_inline_list(val),
                    "triggers" => triggers = parse_inline_list(val),
                    "enabled" => enabled = !matches!(val.to_ascii_lowercase().as_str(), "false" | "0" | "no"),
                    "builtin" => builtin = matches!(val.to_ascii_lowercase().as_str(), "true" | "1" | "yes"),
                    _ => {}
                }
            }
        }
    }

    let updated_at = fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs().to_string())
        .unwrap_or_else(now_str);

    let meta = SkillMeta {
        id: id.to_owned(),
        name,
        description,
        tags,
        triggers,
        enabled,
        builtin,
        path: path.to_string_lossy().into_owned(),
        body_chars: body.chars().count(),
        updated_at,
    };
    SkillDocument { meta, body }
}

fn render_skill_markdown(
    name: &str,
    description: &str,
    tags: &[String],
    triggers: &[String],
    enabled: bool,
    builtin: bool,
    body: &str,
) -> String {
    let clean_line = |s: &str| s.replace(['\r', '\n'], " ").trim().to_owned();
    let tag_list = tags.iter().map(|s| clean_line(s)).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ");
    let trig_list = triggers.iter().map(|s| clean_line(s)).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ");
    format!(
        "---\nname: {}\ndescription: {}\ntags: [{}]\ntriggers: [{}]\nenabled: {}\nbuiltin: {}\n---\n\n{}\n",
        clean_line(name),
        clean_line(description),
        tag_list,
        trig_list,
        if enabled { "true" } else { "false" },
        if builtin { "true" } else { "false" },
        body.trim()
    )
}

/// Lists lightweight metadata index of all skills in `<workspace>/skills/` (progressive loading).
pub fn list_skills(workspace: &Path) -> Result<Vec<SkillMeta>> {
    let dir = ensure_seed_skills(workspace)?;
    let mut out = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(folder) = path.file_name().and_then(|s| s.to_str()) else { continue };
        let Ok(id) = validate_skill_id(folder) else { continue };
        let md_path = path.join("SKILL.md");
        if !md_path.is_file() {
            continue;
        }
        if let Ok(raw) = fs::read_to_string(&md_path) {
            out.push(parse_skill_markdown(&id, &md_path, &raw).meta);
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

pub fn read_skill(workspace: &Path, raw_id: &str) -> Result<SkillDocument> {
    let id = validate_skill_id(raw_id)?;
    let dir = ensure_seed_skills(workspace)?;
    let md_path = dir.join(&id).join("SKILL.md");
    if !md_path.is_file() {
        return Err(format!("未找到 Skill：{id}"));
    }
    let raw = fs::read_to_string(&md_path).map_err(|e| format!("读取 SKILL.md 失败：{e}"))?;
    Ok(parse_skill_markdown(&id, &md_path, &raw))
}

pub fn save_skill(workspace: &Path, payload: &Value) -> Result<SkillDocument> {
    let raw_id = payload.get("id").and_then(Value::as_str).ok_or("缺少 Skill ID")?;
    let id = validate_skill_id(raw_id)?;
    let name = payload.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&id);
    let description = payload.get("description").and_then(Value::as_str).unwrap_or("").trim();
    let body = payload.get("body").and_then(Value::as_str).unwrap_or("").trim();
    if body.is_empty() {
        return Err("SKILL.md 正文内容不能为空".into());
    }
    let read_arr = |key: &str| -> Vec<String> {
        payload
            .get(key)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .or_else(|| payload.get(key).and_then(Value::as_str).map(parse_inline_list))
            .unwrap_or_default()
    };
    let tags = read_arr("tags");
    let triggers = read_arr("triggers");
    let enabled = payload.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let dir = ensure_seed_skills(workspace)?;
    let target_dir = dir.join(&id);
    fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;
    let md_path = target_dir.join("SKILL.md");
    let builtin = md_path
        .is_file()
        .then(|| fs::read_to_string(&md_path).ok())
        .flatten()
        .map(|raw| parse_skill_markdown(&id, &md_path, &raw).meta.builtin)
        .unwrap_or(false);
    let rendered = render_skill_markdown(name, description, &tags, &triggers, enabled, builtin, body);
    fs::write(&md_path, rendered).map_err(|e| format!("写入 SKILL.md 失败：{e}"))?;
    read_skill(workspace, &id)
}

pub fn toggle_skill(workspace: &Path, raw_id: &str, enabled: bool) -> Result<SkillDocument> {
    let doc = read_skill(workspace, raw_id)?;
    save_skill(
        workspace,
        &json!({
            "id": doc.meta.id,
            "name": doc.meta.name,
            "description": doc.meta.description,
            "tags": doc.meta.tags,
            "triggers": doc.meta.triggers,
            "enabled": enabled,
            "body": doc.body,
        }),
    )
}

pub fn delete_skill(workspace: &Path, raw_id: &str) -> Result<Value> {
    let id = validate_skill_id(raw_id)?;
    let dir = ensure_seed_skills(workspace)?;
    let target_dir = dir.join(&id);
    if !target_dir.exists() {
        return Err(format!("未找到 Skill：{id}"));
    }
    fs::remove_dir_all(&target_dir).map_err(|e| format!("删除 Skill 失败：{e}"))?;
    Ok(json!({ "ok": true, "deletedId": id }))
}

/// Progressive on-demand matcher for AI Agent: returns compact catalog + top matched sanitized bodies.
pub fn match_skills_for_task(
    workspace: &Path,
    query: &str,
    explicit_ids: &[String],
    max_loaded: usize,
) -> Result<Value> {
    let all = list_skills(workspace)?;
    let enabled_all: Vec<SkillMeta> = all.into_iter().filter(|s| s.enabled).collect();
    let q_lower = query.to_ascii_lowercase();
    let mut scored: Vec<(i32, SkillMeta)> = enabled_all
        .iter()
        .cloned()
        .map(|meta| {
            let mut score = 0i32;
            if explicit_ids.iter().any(|x| x == &meta.id) {
                score += 100;
            }
            for t in &meta.triggers {
                if !t.is_empty() && q_lower.contains(&t.to_ascii_lowercase()) {
                    score += 15;
                }
            }
            for tag in &meta.tags {
                if !tag.is_empty() && q_lower.contains(&tag.to_ascii_lowercase()) {
                    score += 8;
                }
            }
            if !meta.name.is_empty() && q_lower.contains(&meta.name.to_ascii_lowercase()) {
                score += 10;
            }
            (score, meta)
        })
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.id.cmp(&b.1.id)));

    let mut loaded = Vec::new();
    for (score, meta) in scored.into_iter().filter(|(s, _)| *s > 0).take(max_loaded.clamp(1, 5)) {
        if let Ok(doc) = read_skill(workspace, &meta.id) {
            loaded.push(json!({
                "id": doc.meta.id,
                "name": doc.meta.name,
                "description": doc.meta.description,
                "score": score,
                "body": sanitize_skill_body_for_prompt(&doc.body),
            }));
        }
    }

    // Every reverse-skill specialist references `../_shared/js-reverse-workflow.md`,
    // so keep the shared stage-gate contract loaded alongside any matched pack skill.
    let has_reverse_specialist = loaded.iter().any(|item| {
        item["id"]
            .as_str()
            .is_some_and(|id| id != "_shared" && crate::extensions::reverse_pack::REVERSE_SKILL_IDS.contains(&id))
    });
    let has_shared = loaded.iter().any(|item| item["id"].as_str() == Some("_shared"));
    if has_reverse_specialist && !has_shared && enabled_all.iter().any(|m| m.id == "_shared") {
        if let Ok(doc) = read_skill(workspace, "_shared") {
            loaded.push(json!({
                "id": doc.meta.id,
                "name": doc.meta.name,
                "description": doc.meta.description,
                "score": 0,
                "body": sanitize_skill_body_for_prompt(&doc.body),
            }));
        }
    }

    let catalog: Vec<Value> = enabled_all
        .iter()
        .map(|m| json!({ "id": m.id, "name": m.name, "description": m.description, "tags": m.tags }))
        .collect();

    Ok(json!({
        "catalog": catalog,
        "loaded": loaded,
        "skillsDir": skills_dir(workspace).to_string_lossy(),
    }))
}
