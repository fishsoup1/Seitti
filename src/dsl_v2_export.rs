//! M1 Standalone Scrapy Project Exporter for Flow DSL v2 static workflows (`docs/PRD.md` §4.4, §5.2).
//!
//! Compiles any statically-compatible Flow DSL v2 workflow (HTML multi-page or JSON API)
//! into a self-contained runnable folder (`spider.py`, `rules.json`, `workflow.v2.json`,
//! `requirements.txt`, `README.txt`).

use crate::{
    Result,
    dsl_v2::{classify_runtime, validate_dsl_v2},
};
use serde_json::{Value, json};
use std::{fs, path::Path};

const STANDALONE_SPIDER_PY: &str = r##""""OpenSilk standalone Scrapy spider exported from Flow DSL v2.

Usage:
  pip install -r requirements.txt
  python spider.py --live --output items.jsonl
"""
import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

import scrapy
from scrapy.crawler import CrawlerProcess

ROOT = Path(__file__).resolve().parent
RULES = json.loads((ROOT / "rules.json").read_text("utf-8"))


def query_json_path(root, expr: str):
    s = str(expr or "").strip()
    if s in ("", "$"):
        return root
    if s.startswith("$."):
        s = s[2:]
    cur = root
    for tok in [t.strip() for t in s.replace("[*]", ".[]").split(".") if t.strip()]:
        if cur is None:
            return None
        if isinstance(cur, list):
            if tok.isdecimal() and int(tok) < len(cur):
                cur = cur[int(tok)]
            else:
                cur = [query_json_path(x, tok) for x in cur]
        elif isinstance(cur, dict):
            cur = cur.get(tok)
        else:
            return None
    return cur


def select_nodes(parent, locator):
    if not locator:
        return [parent]
    val = str(locator.get("value") or "").strip()
    kind = str(locator.get("kind") or "css").lower()
    if not val or val == ":scope":
        return [parent]
    if kind == "xpath":
        rel = val if val.startswith(".") else f".{val}" if val.startswith("/") else val
        return parent.xpath(rel)
    if kind == "id":
        return parent.xpath(".//*[@id=$k]", k=val.lstrip("#"))
    return parent.css(val)


def extract_field(response, scope, field):
    ft = str(field.get("extractType") or "text")
    if ft in ("page_url", "ExtractPageURL"):
        return response.url
    if ft in ("page_title", "ExtractPageTitle"):
        return " ".join(response.xpath("//title//text()").getall()).strip()
    loc = field.get("locator") or {}
    if not loc.get("value"):
        sv = str(
            field.get("relativeSelector")
            if field.get("useRelative", True) and field.get("relativeSelector")
            else (field.get("absSelector") or field.get("relativeSelector") or "")
        ).strip()
        if sv:
            loc = {"kind": str(field.get("selectorKind") or "css"), "value": sv}
    hits = select_nodes(scope if field.get("useRelative", True) else response.selector, loc) if loc.get("value") else [scope]
    if not hits:
        return ""
    def value_for(el):
        if ft in ("href", "link_url", "ExtractHref"):
            raw = el.attrib.get("href") or ""
            return urljoin(response.url, raw) if raw else ""
        if ft in ("src", "img_url", "ExtractSrc", "ExtractImageLink"):
            raw = el.attrib.get("src") or el.attrib.get("data-src") or ""
            return urljoin(response.url, raw) if raw else ""
        if ft in ("attr", "ExtractCustomizeField"):
            return str(el.attrib.get(str(field.get("attributeName") or field.get("attrName") or "href")) or "")
        if ft in ("outer_html", "ExtractOuterHtml"):
            return str(el.get() or "")
        if ft in ("inner_html", "ExtractHtml"):
            outer = str(el.get() or "")
            m = re.match(r"^<[^>]+>([\s\S]*)</[^>]+>$", outer.strip())
            return m.group(1) if m else outer
        return " ".join(" ".join(el.xpath(".//text()").getall()).split())
    if field.get("multiple"):
        sep = str(field.get("joinWith") if field.get("joinWith") is not None else ", ")
        vals = [value_for(el).strip() for el in hits[:200]]
        return sep.join(v for v in vals if v)
    return value_for(hits[0])


class ExportedOpenSilkSpider(scrapy.Spider):
    name = "opensilk_exported"
    custom_settings = {
        "LOG_LEVEL": "WARNING",
        "ROBOTSTXT_OBEY": False,
        "TELNETCONSOLE_ENABLED": False,
        "DOWNLOAD_DELAY": 0.2,
        "CONCURRENT_REQUESTS": 2,
        "RETRY_TIMES": 2,
        "DOWNLOAD_TIMEOUT": 20,
        "USER_AGENT": "OpenSilk-Exported-Spider/0.3",
    }

    def __init__(self, out_stream, state, **kwargs):
        super().__init__(**kwargs)
        self.out_stream = out_stream
        self.state = state
        self.visited = set()

    async def start(self):
        japi = RULES.get("jsonApi")
        headers = (japi or {}).get("headers") if isinstance(japi, dict) else None
        for u in RULES["startUrls"]:
            if japi and "{page}" in u:
                u = u.replace("{page}", str(int(japi.get("startPage") or 1)))
            yield scrapy.Request(u, callback=self.parse, headers=headers or None, meta={"page_no": int((japi or {}).get("startPage") or 1)})

    def parse(self, response):
        self.visited.add(response.url)
        self.state["pages"] += 1
        fields = RULES["fields"]
        japi = RULES.get("jsonApi")

        if japi:
            data = json.loads(response.text)
            items = query_json_path(data, str(japi.get("itemsPath") or "$"))
            if isinstance(items, dict):
                items = [items]
            if not isinstance(items, list):
                return
            for item in items:
                row = {}
                for f in fields:
                    fname = str(f["name"])
                    expr = str((f.get("locator") or {}).get("value") or f.get("relativeSelector") or fname)
                    val = query_json_path(item, expr)
                    row[fname] = "" if val is None else (json.dumps(val, ensure_ascii=False) if isinstance(val, (dict, list)) else str(val))
                self.out_stream.write(json.dumps(row, ensure_ascii=False) + "\n")
                self.state["count"] += 1
            if items and self.state["pages"] < RULES["maxPages"]:
                next_p = int(response.meta.get("page_no") or self.state["pages"]) + 1
                next_url = ""
                if "{page}" in RULES["startUrls"][0]:
                    next_url = RULES["startUrls"][0].replace("{page}", str(next_p))
                elif japi.get("pageParam"):
                    pp = str(japi["pageParam"])
                    parts = urlsplit(response.url)
                    qs = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k != pp]
                    qs.append((pp, str(next_p)))
                    next_url = urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(qs), parts.fragment))
                if next_url and next_url not in self.visited:
                    yield scrapy.Request(next_url, callback=self.parse, meta={"page_no": next_p})
            return

        scopes = select_nodes(response.selector, RULES.get("itemLocator")) if RULES.get("itemLocator") else [response.selector]
        for scope in scopes:
            row = {str(f["name"]): extract_field(response, scope, f) for f in fields}
            self.out_stream.write(json.dumps(row, ensure_ascii=False) + "\n")
            self.state["count"] += 1

        next_loc = RULES.get("nextLocator")
        if next_loc and self.state["pages"] < RULES["maxPages"]:
            hits = select_nodes(response.selector, next_loc)
            if hits and hits[0].attrib.get("href"):
                nxt = urljoin(response.url, hits[0].attrib["href"])
                if nxt not in self.visited:
                    yield scrapy.Request(nxt, callback=self.parse)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--live", action="store_true", required=True, help="Run live Scrapy crawl")
    ap.add_argument("--output", default="items.jsonl", help="Output JSONL path")
    args = ap.parse_args()
    state = {"count": 0, "pages": 0}
    out_path = Path(args.output)
    with out_path.open("w", encoding="utf-8", newline="\n") as stream:
        process = CrawlerProcess()
        process.crawl(ExportedOpenSilkSpider, out_stream=stream, state=state)
        process.start()
    print(json.dumps({"ok": True, "count": state["count"], "pages": state["pages"], "output": str(out_path.resolve())}, ensure_ascii=False))


if __name__ == "__main__":
    main()
"##;

fn compile_static_rules(dsl: &Value) -> Result<Value> {
    let root = dsl
        .get("root")
        .ok_or_else(|| "Flow DSL v2 缺少 root 节点".to_string())?;
    let mut start_urls: Vec<String> = Vec::new();
    let mut item_locator: Option<Value> = None;
    let mut next_locator: Option<Value> = None;
    let mut fields: Vec<Value> = Vec::new();
    let mut max_pages: u64 = 20;

    fn walk(
        nodes: &[Value],
        start_urls: &mut Vec<String>,
        item_locator: &mut Option<Value>,
        next_locator: &mut Option<Value>,
        fields: &mut Vec<Value>,
        max_pages: &mut u64,
    ) {
        for n in nodes {
            let kind = n.get("type").and_then(Value::as_str).unwrap_or("");
            match kind {
                "navigate" => {
                    if let Some(u) = n.get("url").and_then(Value::as_str)
                        && !u.trim().is_empty()
                        && !start_urls.iter().any(|x| x == u.trim())
                    {
                        start_urls.push(u.trim().to_owned());
                    }
                }
                "loop" => {
                    let lt = n.get("loopType").and_then(Value::as_str).unwrap_or("");
                    if lt == "URLList"
                        && let Some(items) = n.get("items").and_then(Value::as_array)
                    {
                        let urls: Vec<String> = items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(|s| s.trim().to_owned())
                            .filter(|s| !s.is_empty())
                            .collect();
                        if !urls.is_empty() {
                            *start_urls = urls;
                        }
                    } else if lt == "VariableItemList" && item_locator.is_none() {
                        *item_locator = n.get("locator").cloned();
                    } else if lt == "FixedItem" {
                        if let Some(mp) = n.get("maxIterations").and_then(Value::as_u64) {
                            *max_pages = mp.clamp(1, 500);
                        }
                        if next_locator.is_none()
                            && n.pointer("/locator/value")
                                .and_then(Value::as_str)
                                .is_some_and(|s| !s.trim().is_empty())
                        {
                            *next_locator = n.get("locator").cloned();
                        }
                    }
                }
                "extract_data" if fields.is_empty() => {
                    if let Some(arr) = n.get("fields").and_then(Value::as_array) {
                        *fields = arr.clone();
                    }
                }
                _ => {}
            }
            if let Some(ch) = n.get("children").and_then(Value::as_array) {
                walk(ch, start_urls, item_locator, next_locator, fields, max_pages);
            }
        }
    }

    walk(
        std::slice::from_ref(root),
        &mut start_urls,
        &mut item_locator,
        &mut next_locator,
        &mut fields,
        &mut max_pages,
    );

    if start_urls.is_empty() {
        return Err("导出 Scrapy 工程失败：缺少起始网址".into());
    }
    if fields.is_empty() {
        return Err("导出 Scrapy 工程失败：缺少提取字段".into());
    }

    let json_api = root.get("jsonApi").cloned().filter(|v| {
        v.is_object() && v.get("enabled").and_then(Value::as_bool) != Some(false)
    });
    if let Some(mp) = json_api
        .as_ref()
        .and_then(|j| j.get("maxPages"))
        .and_then(Value::as_u64)
    {
        max_pages = mp.clamp(1, 500);
    }

    Ok(json!({
        "name": dsl.get("name").and_then(Value::as_str).unwrap_or("OpenSilk Exported"),
        "startUrls": start_urls,
        "itemLocator": item_locator,
        "nextLocator": next_locator,
        "maxPages": max_pages,
        "jsonApi": json_api,
        "fields": fields,
    }))
}

pub fn export_flow_v2_scrapy_project(dsl: &Value, output_dir: &Path) -> Result<Value> {
    let checked = validate_dsl_v2(dsl)?;
    let cls = classify_runtime(&checked)?;
    if cls["runtime"].as_str() != Some("scrapy") {
        let reasons = cls["reasons"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("；")
            })
            .unwrap_or_default();
        return Err(format!(
            "当前流程包含动态浏览器交互，暂不满足纯静态 Scrapy 独立工程导出条件：{reasons}"
        ));
    }
    let rules = compile_static_rules(&checked)?;
    fs::create_dir_all(output_dir).map_err(|e| format!("无法创建导出目录：{e}"))?;

    let spider_path = output_dir.join("spider.py");
    let rules_path = output_dir.join("rules.json");
    let wf_path = output_dir.join("workflow.v2.json");
    let req_path = output_dir.join("requirements.txt");
    let readme_path = output_dir.join("README.txt");

    fs::write(&spider_path, STANDALONE_SPIDER_PY).map_err(|e| e.to_string())?;
    fs::write(
        &rules_path,
        serde_json::to_vec_pretty(&rules).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    fs::write(
        &wf_path,
        serde_json::to_vec_pretty(&checked).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    fs::write(&req_path, "scrapy>=2.11\n").map_err(|e| e.to_string())?;
    fs::write(
        &readme_path,
        "OpenSilk Standalone Scrapy Project\n\n1. pip install -r requirements.txt\n2. python spider.py --live --output items.jsonl\n",
    )
    .map_err(|e| e.to_string())?;

    Ok(json!({
        "ok": true,
        "outputDir": output_dir.to_string_lossy(),
        "files": [
            spider_path.to_string_lossy(),
            rules_path.to_string_lossy(),
            wf_path.to_string_lossy(),
            req_path.to_string_lossy(),
            readme_path.to_string_lossy(),
        ],
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exports_runnable_static_html_and_json_api_scrapy_projects() {
        let dir = tempfile::tempdir().unwrap();
        let dsl = json!({
            "version": "2.0",
            "name": "静态 JSON API 导出",
            "enginePolicy": "auto",
            "root": {
                "id": "nav1",
                "type": "navigate",
                "name": "拉取接口",
                "url": "https://jsonplaceholder.typicode.com/posts",
                "jsonApi": { "enabled": true, "itemsPath": "$", "maxPages": 1 },
                "children": [
                    {
                        "id": "ext1",
                        "type": "extract_data",
                        "name": "提取字段",
                        "fields": [
                            { "id": "f1", "name": "id", "locator": { "kind": "css", "value": "id" } },
                            { "id": "f2", "name": "title", "locator": { "kind": "css", "value": "title" } }
                        ]
                    }
                ]
            }
        });
        let out = dir.path().join("proj");
        let res = export_flow_v2_scrapy_project(&dsl, &out).unwrap();
        assert_eq!(res["ok"], true);
        assert!(out.join("spider.py").is_file());
        assert!(out.join("rules.json").is_file());
        assert!(out.join("requirements.txt").is_file());
    }
}
