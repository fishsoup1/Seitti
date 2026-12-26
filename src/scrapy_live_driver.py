# -*- coding: utf-8 -*-
"""Streaming live Scrapy runtime driver for OpenSilk Flow DSL v2 (static workflows)."""

import argparse
import asyncio
import atexit
import hashlib
import importlib.util
import ipaddress
import json
import os
import random
import re
import socket
import sys
import threading
import time
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

import scrapy
from scrapy.crawler import CrawlerProcess
from scrapy.core.downloader.handlers.http11 import BaseHttpDownloadHandler
from scrapy.http import HtmlResponse, Request, Response, TextResponse
from parsel import Selector

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from adaptive_locator import relocate_fingerprint
from playwright_extract import _apply_cleaners, _eval_triggers, _query_json_path
from scrapy_spider_support import AutoThrottle, QueueCheckpoint, ResponseCache, register_runtime


def _now_ms() -> int:
    return int(time.time() * 1000)


class _EventStream:
    def __init__(self, control_dir: str):
        self.dir = Path(control_dir) if control_dir else None
        self.events_path = (self.dir / "events.jsonl") if self.dir else None
        self.rows_path = (self.dir / "rows.jsonl") if self.dir else None
        self._events_fh = None
        self._rows_fh = None
        atexit.register(self.close)

    def _write_line(self, attr: str, path: Path | None, rec: dict):
        if not path:
            return
        line = json.dumps(rec, ensure_ascii=False) + "\n"
        fh = getattr(self, attr)
        if fh is None or fh.closed:
            fh = path.open("a", encoding="utf-8", newline="\n", buffering=1)
            setattr(self, attr, fh)
        fh.write(line)
        fh.flush()

    def emit(self, event: str, **payload):
        if not self.events_path:
            return
        rec = {"ts": _now_ms(), "event": event, **payload}
        self._write_line("_events_fh", self.events_path, rec)

    def write_row(self, row: dict):
        if not self.rows_path:
            return
        self._write_line("_rows_fh", self.rows_path, row)

    def close(self):
        for attr in ("_events_fh", "_rows_fh"):
            fh = getattr(self, attr, None)
            if fh is not None and not fh.closed:
                try:
                    fh.close()
                except OSError:
                    pass
            setattr(self, attr, None)

    def stop_requested(self) -> bool:
        return bool(self.dir and (self.dir / "stop.flag").exists())


def _load_storage_state_cookies(state_path: str) -> dict[str, str]:
    if not state_path or not os.path.isfile(state_path):
        return {}
    try:
        with open(state_path, "r", encoding="utf-8") as f:
            data = json.load(f) or {}
        out: dict[str, str] = {}
        for item in data.get("cookies") or []:
            if isinstance(item, dict) and item.get("name"):
                out[str(item["name"])] = str(item.get("value") or "")
        return out
    except Exception:
        return {}


def _check_live_url(url: str, allow_loopback: bool) -> str:
    parsed = urlsplit(str(url or "").strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError(f"不支持的目标网址协议：{url}")
    if parsed.username or parsed.password:
        raise ValueError("网址不得包含明文账密")
    host = parsed.hostname.lower()
    if host.endswith(".invalid"):
        raise ValueError("演示域名不可用于真实联网采集")
    if host == "169.254.169.254" or host.startswith("169.254."):
        raise ValueError("禁止访问云元数据保留地址")
    if not allow_loopback:
        if host in ("localhost", "127.0.0.1", "::1") or host.endswith((".local", ".localhost", ".test")):
            raise ValueError("本地回环地址需显式允许方可采集")
        try:
            ip = ipaddress.ip_address(host)
            if ip.is_loopback or ip.is_link_local:
                raise ValueError("禁止访问本机回环或链路本地地址")
        except ValueError as ve:
            if "禁止访问" in str(ve):
                raise
    return url


def _root_node(el):
    return getattr(el, "root", el)


def _node_attrs(node) -> dict:
    try:
        return dict(getattr(node, "attrib", None) or {})
    except Exception:
        return {}


_DISABLED_CLASS_RE = re.compile(r"(^|[-_\s])(disabled|is-disabled|next-disabled)([-_\s]|$)", re.I)
_NON_NAV_HREF_RE = re.compile(r"^(#|javascript:|data:|vbscript:)", re.I)
_PAGER_CONTEXT_RE = re.compile(r"(pagination|pager|paginator|paging|page-nav|pagenav|page-numbers|分页)")
_NEXT_HINT_RE = re.compile(r"(^|[-_\s])next([-_\s]|$)|nextpage|next_page|arrow-right|right-arrow|arrow-next|next-arrow", re.I)
_PREV_LABEL_RE = re.compile(r"(上一页|上页|上一頁|上頁|前一页|前页|首页|末页)|\b(?:prev|previous|first|last|back)\b", re.I)
_REL_NEXT_RE = re.compile(r"\bnext\b", re.I)
_TRAIL_ARROW_RE = re.compile(r"[\s›»>→]+$")
_ONLY_ARROW_RE = re.compile(r"[›»>→]+")
_NEXT_CN_RE = re.compile(r"(下一页|下页|下一頁|下頁)")
_NEXT_PAGE_EN_RE = re.compile(r"\bnext page\b", re.I)
_NEXT_START_EN_RE = re.compile(r"^next(?:\s|$)", re.I)


def _is_disabled_next(el) -> bool:
    if el is None:
        return False
    try:
        node = _root_node(el)
        cur = node
        depth = 0
        while cur is not None and depth < 4:
            attrs = _node_attrs(cur)
            if "disabled" in attrs or str(attrs.get("aria-disabled") or "").lower() == "true":
                return True
            classes = str(attrs.get("class") or "")
            if _DISABLED_CLASS_RE.search(classes):
                return True
            cur = cur.getparent() if hasattr(cur, "getparent") else None
            depth += 1
    except Exception:
        return False
    return False


def _node_hidden(node) -> bool:
    cur = _root_node(node)
    depth = 0
    while cur is not None and depth < 5:
        attrs = _node_attrs(cur)
        if "hidden" in attrs or str(attrs.get("aria-hidden") or "").lower() == "true":
            return True
        style = str(attrs.get("style") or "").lower().replace(" ", "")
        if "display:none" in style or "visibility:hidden" in style or "visibility:collapse" in style:
            return True
        cur = cur.getparent() if hasattr(cur, "getparent") else None
        depth += 1
    return False


def _node_text(node) -> str:
    try:
        return " ".join((node.text_content() or "").split())
    except Exception:
        try:
            return " ".join("".join(node.itertext()).split())
        except Exception:
            return ""


def _node_href(node) -> str:
    return str(_node_attrs(node).get("href") or "").strip()


def _is_visited_href(node, base_url: str, visited_urls: set[str]) -> bool:
    raw = _node_href(node)
    if not raw or not base_url or _NON_NAV_HREF_RE.match(raw):
        return False
    try:
        abs_url = urljoin(base_url, raw)
    except Exception:
        return False
    return abs_url == base_url or abs_url in visited_urls


def _has_pager_context(node) -> bool:
    cur = node.getparent() if hasattr(node, "getparent") else None
    depth = 0
    while cur is not None and depth < 7:
        tag = str(cur.tag or "").lower() if isinstance(getattr(cur, "tag", None), str) else ""
        sig = " ".join(
            str(_node_attrs(cur).get(k) or "") for k in ("id", "class", "aria-label", "data-testid")
        ).lower()
        if tag == "nav" or _PAGER_CONTEXT_RE.search(sig):
            return True
        cur = cur.getparent() if hasattr(cur, "getparent") else None
        depth += 1
    return False


def _has_ancestor_next_hint(node) -> bool:
    cur = node.getparent() if hasattr(node, "getparent") else None
    depth = 0
    while cur is not None and depth < 3:
        sig = " ".join(str(_node_attrs(cur).get(k) or "") for k in ("id", "class", "aria-label")).lower()
        if _NEXT_HINT_RE.search(sig):
            return True
        cur = cur.getparent() if hasattr(cur, "getparent") else None
        depth += 1
    return False


def _has_descendant_next_hint(node) -> bool:
    try:
        for i, child in enumerate(node.iterdescendants()):
            if i >= 12:
                break
            attrs = _node_attrs(child)
            sig = " ".join(str(attrs.get(k) or "") for k in ("id", "class", "aria-label")).lower()
            if _NEXT_HINT_RE.search(sig):
                return True
    except Exception:
        pass
    return False


def _score_next_node(node, base_url: str, visited_urls: set[str]) -> int:
    node = _root_node(node)
    if node is None or _is_disabled_next(node) or _node_hidden(node) or _is_visited_href(node, base_url, visited_urls):
        return -1
    attrs = _node_attrs(node)
    rel = str(attrs.get("rel") or "").lower()
    text_raw = _node_text(node)
    try:
        alt = " ".join(str(img.get("alt") or "") for img in node.iter("img") if img.get("alt"))
    except Exception:
        alt = ""
    text = " ".join(f"{text_raw} {alt}".split())
    label_parts = [
        str(attrs.get("aria-label") or ""),
        str(attrs.get("title") or ""),
        str(attrs.get("value") or ""),
    ]
    label = " ".join(" ".join(label_parts).split())
    combined = f"{text} {label}".lower()
    if _PREV_LABEL_RE.search(combined) and not _REL_NEXT_RE.search(rel):
        return -1
    score = 0
    if _REL_NEXT_RE.search(rel):
        score += 100
    pager_ctx = _has_pager_context(node)
    core = _TRAIL_ARROW_RE.sub("", text.lower()).strip()
    if core in ("下一页", "下页", "下一頁", "下頁", "next", "next page", "nextpage"):
        score += 80
    elif _ONLY_ARROW_RE.fullmatch(text):
        score += 55 if pager_ctx else 20
    lbl = label.lower()
    if (
        _NEXT_CN_RE.search(lbl)
        or _NEXT_PAGE_EN_RE.search(lbl)
        or _NEXT_START_EN_RE.search(lbl)
    ):
        score += 60
    idcls = f"{attrs.get('id') or ''} {attrs.get('class') or ''}"
    if _NEXT_HINT_RE.search(idcls):
        score += 55 if pager_ctx else 28
    elif _has_ancestor_next_hint(node) or _has_descendant_next_hint(node):
        score += 45 if pager_ctx else 30
    if pager_ctx:
        score += 25
    return score


def _detect_smart_next_node(selector, base_url: str, visited_urls: set[str], stored_hit=None):
    stored_node = _root_node(stored_hit) if stored_hit is not None else None
    stored_usable = (
        stored_node is not None
        and not _is_disabled_next(stored_node)
        and not _node_hidden(stored_node)
        and not _is_visited_href(stored_node, base_url, visited_urls)
    )
    stored_score = _score_next_node(stored_node, base_url, visited_urls) if stored_usable else -1
    best_node = None
    best_score = 0
    try:
        candidates = selector.xpath(
            '//a[@href] | //button | //*[@role="button"] | //input[@type="button" or @type="submit"] | //*[@onclick]'
        )
    except Exception:
        candidates = []
    for sel in candidates:
        node = _root_node(sel)
        score = _score_next_node(node, base_url, visited_urls)
        if score > best_score:
            best_score = score
            best_node = node
    if stored_usable:
        if (
            best_node is not None
            and best_node is not stored_node
            and best_score >= 50
            and 0 <= stored_score < 30
        ):
            return best_node
        return stored_node
    if best_node is not None and best_score >= 50:
        return best_node
    return None


def _extract_static_plan(dsl: dict) -> dict:
    """Compile a static Flow DSL v2 AST into a Scrapy extraction plan."""
    root = dsl.get("root") or {}
    start_url = str(root.get("url") or "").strip()
    start_urls: list[str] = [start_url] if start_url else []
    item_locator: dict | None = None
    extract_node: dict | None = None
    next_locator: dict | None = None
    max_pages = 20
    pagination_mode = "fixed"

    def walk(nodes: list):
        nonlocal item_locator, extract_node, next_locator, max_pages, pagination_mode
        for node in nodes or []:
            kind = node.get("type")
            if kind == "navigate":
                u = str(node.get("url") or "").strip()
                if u and u not in start_urls:
                    start_urls.append(u)
                walk(node.get("children") or [])
            elif kind == "loop":
                lt = node.get("loopType")
                if lt == "URLList":
                    urls = [str(x).strip() for x in (node.get("items") or []) if str(x).strip()]
                    if urls:
                        start_urls[:] = urls[: max(1, int(node.get("maxIterations") or 200))]
                    walk(node.get("children") or [])
                elif lt == "VariableItemList":
                    if item_locator is None:
                        item_locator = node.get("locator") or {}
                    walk(node.get("children") or [])
                elif lt == "FixedItem":
                    smart_pager = str(node.get("paginationMode") or "") == "smart"
                    pagination_mode = "smart" if smart_pager else "fixed"
                    max_pages = 0 if smart_pager else max(1, int(node.get("maxIterations") or 20))
                    loc = node.get("locator") or {}
                    if loc.get("value"):
                        next_locator = loc
                    walk(node.get("children") or [])
                else:
                    walk(node.get("children") or [])
            elif kind == "click":
                loc = node.get("locator") or {}
                if loc.get("value") and next_locator is None:
                    next_locator = loc
            elif kind == "extract_data":
                if extract_node is None:
                    extract_node = node
            elif kind == "condition":
                for br in node.get("branches") or []:
                    walk(br.get("children") or [])

    walk([root])
    if not start_urls:
        raise ValueError("静态 Scrapy 任务缺少有效起始网址")
    if not extract_node:
        raise ValueError("静态 Scrapy 任务缺少 extract_data 提取节点")
    json_api = root.get("jsonApi") if isinstance(root.get("jsonApi"), dict) else None
    if json_api and json_api.get("enabled") is False:
        json_api = None
    if json_api and json_api.get("maxPages"):
        max_pages = max(1, int(json_api.get("maxPages") or max_pages))
    return {
        "start_urls": start_urls,
        "item_locator": item_locator,
        "extract_node": extract_node,
        "next_locator": next_locator,
        "max_pages": max_pages,
        "pagination_mode": pagination_mode,
        "json_api": json_api,
        "dedup_fields": list((dsl.get("settings") or {}).get("dedupFields") or []),
    }


def _select_nodes(parent, locator: dict | None):
    if not locator:
        return [parent]
    val = str(locator.get("value") or "").strip()
    kind = str(locator.get("kind") or "css").strip().lower()
    if not val or val == ":scope":
        return [parent]
    if kind == "xpath":
        rel = val if val.startswith(".") else f".{val}" if val.startswith("/") else val
        return parent.xpath(rel)
    if kind == "id":
        return parent.xpath(".//*[@id=$k]", k=val.lstrip("#"))
    return parent.css(val)


def _select_semantic_nodes(base, sem: dict | None):
    if not isinstance(sem, dict):
        return []
    strategy = str(sem.get("strategy") or "").strip()
    value = str(sem.get("value") or "").strip()
    if not strategy or not value:
        return []
    if strategy == "role":
        hits = base.xpath(".//*[@role=$v]", v=value)
        name = str(sem.get("name") or "").strip()
        if name:
            hits = [h for h in hits if name.lower() in " ".join(h.xpath("string(.)").getall()).lower()]
    elif strategy == "label":
        hits = base.xpath(".//*[@aria-label=$v or @title=$v]", v=value)
    elif strategy == "placeholder":
        hits = base.xpath(".//*[@placeholder=$v]", v=value)
    elif strategy == "testId":
        hits = base.xpath(".//*[@data-testid=$v]", v=value)
    elif strategy == "text":
        hits = base.xpath(".//*[contains(normalize-space(string(.)), $v)]", v=value)
    else:
        hits = []
    has_text = str(sem.get("hasText") or "").strip()
    if has_text:
        hits = [h for h in hits if has_text.lower() in " ".join(h.xpath("string(.)").getall()).lower()]
    return hits


def _field_primary_candidates(field: dict, loc: dict):
    """Yield (use_relative, selector_kind, selector_value) in the same tier order as Playwright."""
    seen = set()

    def push(use_rel: bool, kind: str, value: str):
        v = str(value or "").strip()
        if not v:
            return
        key = (use_rel, kind, v)
        if key in seen:
            return
        seen.add(key)
        yield_candidates.append(key)

    yield_candidates: list[tuple[bool, str, str]] = []
    kind = str(field.get("selectorKind") or loc.get("kind") or "css").strip().lower()
    use_rel = bool(field.get("useRelative", True))
    if use_rel and field.get("relativeSelector"):
        push(True, kind, str(field.get("relativeSelector")))
    if not use_rel and field.get("absSelector"):
        push(False, kind, str(field.get("absSelector")))
    if loc.get("value"):
        push(use_rel, str(loc.get("kind") or kind), str(loc.get("value")))
    if field.get("useBackup"):
        if field.get("useBackupRelative") and field.get("backupRelativeSelector"):
            push(True, kind, str(field.get("backupRelativeSelector")))
        if not field.get("useBackupRelative") and field.get("backupAbsSelector"):
            push(False, kind, str(field.get("backupAbsSelector")))
    return yield_candidates


def _extract_field_value(response, scope, field: dict, heal_sink: list | None = None) -> str:
    ft = str(field.get("extractType") or "text")
    if ft in ("page_url", "ExtractPageURL"):
        return response.url
    if ft in ("page_title", "ExtractPageTitle"):
        return " ".join(response.xpath("//title//text()").getall()).strip()
    if ft in ("fixed_text", "GenerateFixedValue"):
        return str(field.get("fixedValue") or "")
    if ft in ("timestamp", "GenerateCurrentDateTime"):
        return time.strftime("%Y-%m-%d %H:%M:%S")

    loc = field.get("locator") or {}
    if not loc.get("value"):
        sk = str(field.get("selectorKind") or "css")
        sv = str(
            field.get("relativeSelector")
            if field.get("useRelative", True) and field.get("relativeSelector")
            else (field.get("absSelector") or field.get("relativeSelector") or "")
        ).strip()
        if sv:
            loc = {"kind": sk, "value": sv}

    def value_for(el) -> str:
        if ft in ("href", "link_url", "page_link", "ExtractHref"):
            raw = el.attrib.get("href") or ""
            return urljoin(response.url, raw) if raw else ""
        if ft in ("src", "img_url", "bg_img_url", "ExtractSrc", "ExtractImageLink"):
            raw = el.attrib.get("src") or el.attrib.get("data-src") or ""
            return urljoin(response.url, raw) if raw else ""
        if ft in ("attr", "ExtractCustomizeField"):
            an = str(field.get("attributeName") or field.get("attrName") or "href")
            return str(el.attrib.get(an) or "")
        if ft in ("outer_html", "ExtractOuterHtml"):
            return str(el.get() or "")
        if ft in ("inner_html", "ExtractHtml"):
            outer = str(el.get() or "")
            m = re.match(r"^<[^>]+>([\s\S]*)</[^>]+>$", outer.strip())
            return m.group(1) if m else outer
        raw_text = " ".join(" ".join(el.xpath(".//text()").getall()).split())
        if ft in ("ReviewCount", "ExtractReviewCount"):
            m = re.search(r"(\d[\d,]*)", raw_text)
            return m.group(1).replace(",", "") if m else raw_text
        return raw_text

    def read_hits(hits) -> str:
        if not hits:
            return ""
        if field.get("multiple"):
            sep = str(field.get("joinWith") if field.get("joinWith") is not None else ", ")
            vals = [value_for(el).strip() for el in hits[:200]]
            return sep.join(v for v in vals if v)
        return value_for(hits[0])

    for use_rel, kind, sel_val in _field_primary_candidates(field, loc):
        base = scope if (use_rel and scope is not None) else response.selector
        try:
            hits = _select_nodes(base, {"kind": kind, "value": sel_val})
        except Exception:
            hits = []
        val = read_hits(hits)
        if val != "":
            return val

    if field.get("semantic"):
        sem_base = scope if (field.get("useRelative", True) and scope is not None) else response.selector
        try:
            val = read_hits(_select_semantic_nodes(sem_base, field.get("semantic") or {}))
            if val != "":
                return val
        except Exception:
            pass

    # Adaptive ElementFingerprint relocation (server-side lxml, mirrors Playwright tier).
    fp = field.get("fingerprint")
    if isinstance(fp, dict) and fp and field.get("adaptiveHeal", True) is not False:
        try:
            use_rel = bool(field.get("useRelative", True)) and scope is not None
            root_selector = scope if use_rel else response.selector
            root_el = getattr(root_selector, "root", None)
            if root_el is not None:
                match = relocate_fingerprint(root_el, fp, scope=root_el if use_rel else None, threshold=0.66)
                if match:
                    matched_sel = Selector(root=match["element"], type="html")
                    healed_val = value_for(matched_sel)
                    if healed_val != "":
                        if heal_sink is not None:
                            heal_sink.append(
                                {
                                    "fieldName": str(field.get("name") or field.get("displayName") or field.get("id") or "未命名字段"),
                                    "fieldId": str(field.get("id") or ""),
                                    "oldSelector": str(field.get("relativeSelector") or field.get("absSelector") or loc.get("value") or ""),
                                    "suggestedAbsXPath": str(match.get("suggestedAbsXPath") or ""),
                                    "suggestedRelXPath": str(match.get("suggestedRelXPath") or ""),
                                    "score": float(match.get("score") or 0),
                                    "tied": int(match.get("tied") or 1),
                                    "engine": "scrapy",
                                }
                            )
                        return healed_val
        except Exception:
            pass

    raise LookupError(f"未命中字段 {field.get('name')}")


class _CurlImpersonateDownloadHandler(BaseHttpDownloadHandler):
    """Scrapy download handler using curl_cffi browser TLS/HTTP2 impersonation."""

    lazy = False

    def __init__(self, crawler):
        super().__init__(crawler)
        from browserforge.headers import HeaderGenerator
        from curl_cffi import requests as curl_requests

        self._curl_requests = curl_requests
        self._impersonate = str(crawler.settings.get("CURL_IMPERSONATE") or "chrome")
        self._custom_ua = str(crawler.settings.get("CURL_CUSTOM_UA") or "").strip()
        self._header_gen = HeaderGenerator(browser="chrome", os="windows")
        self._base_headers: dict | None = None
        self._local = threading.local()

    def _headers_for(self, request) -> dict:
        if self._base_headers is None:
            generated = {str(k): str(v) for k, v in self._header_gen.generate().items()}
            if self._custom_ua:
                generated["User-Agent"] = self._custom_ua
            self._base_headers = generated
        merged = dict(self._base_headers)
        try:
            req_headers = {
                (k.decode("latin-1") if isinstance(k, bytes) else str(k)): (
                    v.decode("latin-1") if isinstance(v, bytes) else str(v)
                )
                for k, v in request.headers.to_tuple_list()
            }
        except Exception:
            req_headers = {}
        for k, v in req_headers.items():
            lk = k.lower()
            if lk == "host":
                continue
            if lk == "user-agent" and not self._custom_ua:
                continue
            merged[k] = v
        return merged

    def _session_for(self, proxy_url: str, timeout: float):
        key = (proxy_url or "", self._impersonate, round(timeout, 1))
        sessions = getattr(self._local, "sessions", None)
        if sessions is None:
            sessions = {}
            self._local.sessions = sessions
        sess = sessions.get(key)
        if sess is None:
            kwargs = {"impersonate": self._impersonate}
            if proxy_url:
                kwargs["proxies"] = {"http": proxy_url, "https": proxy_url}
            sess = self._curl_requests.Session(**kwargs)
            sessions[key] = sess
        return sess

    def _download_sync(self, request):
        proxy_url = str(request.meta.get("proxy") or "").strip()
        timeout = float(
            request.meta.get("download_timeout")
            or self.crawler.settings.getfloat("DOWNLOAD_TIMEOUT")
            or 20.0
        )
        sess = self._session_for(proxy_url, timeout)
        method = str(request.method or "GET").upper()
        body = request.body if method not in ("GET", "HEAD") and request.body else None
        try:
            resp = sess.request(
                method,
                request.url,
                headers=self._headers_for(request),
                data=body,
                timeout=timeout,
                allow_redirects=False,
            )
        except Exception as exc:
            msg = str(exc)
            if "timeout" in msg.lower() or "timed out" in msg.lower():
                raise TimeoutError(msg) from exc
            raise ConnectionError(msg) from exc

        raw_headers: list[tuple[str, str]] = []
        try:
            items = resp.headers.multi_items() if hasattr(resp.headers, "multi_items") else resp.headers.items()
            for k, v in items:
                lk = str(k).lower()
                # curl_cffi transparently decompresses; strip encoding headers to avoid double decode.
                if lk in ("content-encoding", "content-length", "transfer-encoding"):
                    continue
                raw_headers.append((str(k), str(v)))
        except Exception:
            raw_headers = []
        content_type = ""
        try:
            content_type = str(resp.headers.get("content-type") or "").lower()
        except Exception:
            pass
        body_bytes = resp.content or b""
        if "html" in content_type:
            cls = HtmlResponse
        elif any(t in content_type for t in ("text/", "json", "xml", "javascript")):
            cls = TextResponse
        else:
            cls = Response
        kwargs = {
            "url": str(resp.url or request.url),
            "status": int(resp.status_code),
            "headers": raw_headers,
            "body": body_bytes,
            "request": request,
            "flags": request.flags,
        }
        if cls is not Response:
            try:
                enc = getattr(resp, "encoding", None)
                if isinstance(enc, str) and enc:
                    kwargs["encoding"] = enc
            except Exception:
                pass
            return cls(**kwargs)
        return Response(**kwargs)

    async def download_request(self, request: Request) -> Response:
        return await asyncio.to_thread(self._download_sync, request)

    async def close(self) -> None:
        sessions = getattr(self._local, "sessions", None) or {}
        for sess in sessions.values():
            try:
                sess.close()
            except Exception:
                pass


class _OpenSilkStaticSpider(scrapy.Spider):
    name = "opensilk_static_v2"
    handle_httpstatus_list = [403, 407, 429, 500, 502, 503, 504]

    def __init__(self, plan: dict, rt: dict, stream: _EventStream, state: dict, **kwargs):
        super().__init__(**kwargs)
        self.plan = plan
        self.rt = rt
        self.stream = stream
        self.state = state
        self.allow_loopback = bool(rt.get("allowLoopback", False))
        self.skip_offset = max(0, int(rt.get("skipOffset") or 0))
        self.skipped = 0
        self.seen_dedup: set[str] = set()
        self.visited_urls: set[str] = set()
        self.session_cookies = _load_storage_state_cookies(str(rt.get("storageStatePath") or ""))
        pplan = rt.get("proxyPlan") or {}
        self.proxy_policy = str(pplan.get("policy") or "direct").lower()
        self.proxy_candidates = list(pplan.get("candidates") or [])
        self.proxy_fail_threshold = max(1, int(pplan.get("failThreshold") or 3))
        self.proxy_fails: dict[str, int] = {}
        self.proxy_cooled: set[str] = set()
        self.proxy_cursor = 0
        self.proxy_sticky_idx = 0
        self.proxy_switches = 0
        self.healed_logged: set[str] = set()
        self.plan_signature = self._build_plan_signature()
        self.stats: dict = {}
        checkpoint_interval = rt.get("checkpointIntervalSec")
        if checkpoint_interval is None:
            checkpoint_interval = 300
        self.checkpoint = (
            QueueCheckpoint(rt.get("checkpointDir"), float(checkpoint_interval))
            if (not rt.get("conversationReadOnly") and rt.get("queueCheckpoint") is not False and rt.get("checkpointDir"))
            else None
        )

    def _redact_msg(self, text: str) -> str:
        return re.sub(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@\s:]+):([^/@\s]+)@", r"\1***:***@", str(text or ""))[:260]

    def _build_plan_signature(self) -> str:
        ext = self.plan.get("extract_node") or {}
        fields = []
        for f in ext.get("fields") or []:
            fields.append(
                {
                    "id": f.get("id"),
                    "name": f.get("name"),
                    "locator": f.get("locator"),
                    "rel": f.get("relativeSelector"),
                    "abs": f.get("absSelector"),
                    "extractType": f.get("extractType"),
                    "xml": f.get("xml"),
                    "cleaners": f.get("cleaners"),
                    "triggers": f.get("triggers"),
                }
            )
        payload = {
            "start": self.plan.get("start_urls") or [],
            "item": self.plan.get("item_locator"),
            "next": self.plan.get("next_locator"),
            "mode": self.plan.get("pagination_mode"),
            "maxPages": self.plan.get("max_pages"),
            "jsonApi": self.plan.get("json_api"),
            "dedup": self.plan.get("dedup_fields") or [],
            "fields": fields,
        }
        raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, default=str)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]

    def _start_specs(self) -> list[dict]:
        japi = self.plan.get("json_api")
        headers = {}
        if japi and isinstance(japi.get("headers"), dict):
            headers = {str(k): str(v) for k, v in japi["headers"].items() if k and v}
        specs: list[dict] = []
        for u in self.plan["start_urls"]:
            if japi and "{page}" in u:
                start_p = max(1, int(japi.get("startPage") or 1))
                u = u.replace("{page}", str(start_p))
            specs.append(
                {
                    "url": u,
                    "headers": dict(headers),
                    "pageNo": int((japi or {}).get("startPage") or 1),
                    "resumeOffset": 0,
                    "pageCounted": False,
                    "forceRotate": False,
                    "proxyAttempts": 0,
                }
            )
        return specs

    def _pending_start_descriptors(self, exclude_urls: set[str] | None = None) -> list[dict]:
        excludes = set(self.visited_urls)
        excludes.update(exclude_urls or set())
        out: list[dict] = []
        seen: set[str] = set()
        for spec in self._start_specs():
            url = spec["url"]
            if url in excludes or url in seen:
                continue
            seen.add(url)
            out.append(spec)
        return out

    def _descriptor_for_request(self, request) -> dict:
        meta = request.meta or {}
        return {
            "url": request.url,
            "headers": dict(meta.get("orig_headers") or {}),
            "pageNo": int(meta.get("page_no") or 1),
            "resumeOffset": max(0, int(meta.get("resume_offset") or 0)),
            "pageCounted": bool(meta.get("page_counted")),
            "forceRotate": bool(meta.get("force_rotate")),
            "proxyAttempts": int(meta.get("proxy_attempts") or 0),
        }

    def _descriptor_for_response(self, response, resume_offset: int | None = None, page_counted: bool | None = None) -> dict:
        req = getattr(response, "request", None)
        if req is not None:
            desc = self._descriptor_for_request(req)
        else:
            meta = getattr(response, "meta", {}) or {}
            desc = {
                "url": response.url,
                "headers": dict(meta.get("orig_headers") or {}),
                "pageNo": int(meta.get("page_no") or 1),
                "resumeOffset": max(0, int(meta.get("resume_offset") or 0)),
                "pageCounted": bool(meta.get("page_counted")),
                "forceRotate": bool(meta.get("force_rotate")),
                "proxyAttempts": int(meta.get("proxy_attempts") or 0),
            }
        desc["url"] = response.url
        if resume_offset is not None:
            desc["resumeOffset"] = max(0, int(resume_offset))
        if page_counted is not None:
            desc["pageCounted"] = bool(page_counted)
        return desc

    def _pending_with_starts(self, primary: dict | None = None) -> list[dict]:
        pending: list[dict] = []
        seen: set[str] = set()
        if primary:
            pending.append(primary)
            seen.add(str(primary.get("url") or ""))
        for desc in self._pending_start_descriptors(seen):
            pending.append(desc)
            seen.add(str(desc.get("url") or ""))
        return pending

    def _save_checkpoint(self, pending: list[dict], notify: bool = False):
        if not (self.checkpoint and self.checkpoint.enabled):
            return False
        pending = [p for p in (pending or []) if p and p.get("url")]
        data = {
            "version": 1,
            "planSignature": self.plan_signature,
            "savedAt": time.time(),
            "pending": pending,
            "counters": {
                "count": int(self.state.get("count") or 0),
                "pages": int(self.state.get("pages") or 0),
                "dropped": int(self.state.get("dropped") or 0),
                "duplicates": int(self.state.get("duplicates") or 0),
                "skipped": int(self.skipped or 0),
            },
            "seenDedup": sorted(self.seen_dedup),
            "visitedUrls": sorted(self.visited_urls),
            "healedLogged": sorted(self.healed_logged),
            "healed": list(self.state.get("healed") or [])[-20:],
            "proxySwitches": int(self.proxy_switches or 0),
        }
        ok = self.checkpoint.save(data)
        if ok:
            self.state["checkpointPending"] = bool(pending)
            if notify:
                self.stream.emit(
                    "log",
                    level="info",
                    stepId="storage",
                    message=f"已保存队列断点：待处理 {len(pending)} 个请求，已采集 {int(self.state.get('count') or 0)} 条，已见 {len(self.visited_urls)} 个网址",
                )
        return ok

    def _maybe_periodic_checkpoint(self, pending: list[dict]):
        if self.checkpoint and self.checkpoint.enabled and self.checkpoint.should_save():
            self._save_checkpoint(pending, notify=False)

    def _restore_checkpoint(self, data: dict) -> list[dict]:
        counters = data.get("counters") or {}
        self.state["count"] = max(0, int(counters.get("count") or 0))
        self.state["pages"] = max(0, int(counters.get("pages") or 0))
        self.state["dropped"] = max(0, int(counters.get("dropped") or 0))
        self.state["duplicates"] = max(0, int(counters.get("duplicates") or 0))
        self.skipped = max(0, int(counters.get("skipped") or 0))
        self.seen_dedup = {str(x) for x in (data.get("seenDedup") or [])}
        self.visited_urls = {str(x) for x in (data.get("visitedUrls") or [])}
        self.healed_logged = {str(x) for x in (data.get("healedLogged") or [])}
        healed = data.get("healed")
        if isinstance(healed, list):
            self.state["healed"] = healed[:20]
        self.proxy_switches = int(data.get("proxySwitches") or 0)
        self.state["resumed"] = True
        # Queue checkpoint already tracks per-page offsets and cumulative counters,
        # so the legacy row-based skipOffset must not be applied again.
        self.skip_offset = 0
        return [d for d in (data.get("pending") or []) if isinstance(d, dict) and d.get("url")]

    def _request_from_descriptor(self, desc: dict):
        return self._make_request(
            str(desc.get("url") or ""),
            desc.get("headers") or None,
            int(desc.get("pageNo") or 1),
            force_rotate=bool(desc.get("forceRotate")),
            attempts=int(desc.get("proxyAttempts") or 0),
            resume_offset=int(desc.get("resumeOffset") or 0),
            page_counted=bool(desc.get("pageCounted")),
        )

    def _stop_with_checkpoint(self, response, resume_offset: int | None = None, page_counted: bool | None = None):
        self.state["stopped"] = True
        primary = self._descriptor_for_response(response, resume_offset=resume_offset, page_counted=page_counted)
        self._save_checkpoint(self._pending_with_starts(primary), notify=True)
        self.crawler.engine.close_spider(self, reason="user_stopped")

    def _pick_proxy(self, force_rotate: bool = False) -> dict | None:
        if self.proxy_policy == "direct" or not self.proxy_candidates:
            return None
        healthy = [c for c in self.proxy_candidates if str(c.get("id") or "") not in self.proxy_cooled]
        if not healthy:
            return None
        if self.proxy_policy == "on_error" and not force_rotate:
            return healthy[0]
        idx = self.proxy_cursor % len(healthy)
        self.proxy_cursor += 1
        return healthy[idx]

    def _make_request(
        self,
        url: str,
        headers: dict | None,
        page_no: int,
        force_rotate: bool = False,
        attempts: int = 0,
        resume_offset: int = 0,
        page_counted: bool = False,
    ):
        meta = {
            "page_no": page_no,
            "proxy_attempts": attempts,
            "orig_headers": headers or {},
            "resume_offset": max(0, int(resume_offset or 0)),
            "page_counted": bool(page_counted),
            "force_rotate": bool(force_rotate),
        }
        chosen = self._pick_proxy(force_rotate=force_rotate)
        if chosen:
            meta["proxy"] = str(chosen.get("url") or chosen.get("server") or "")
            meta["proxy_id"] = str(chosen.get("id") or "")
            meta["proxy_label"] = str(chosen.get("safeLabel") or chosen.get("server") or "proxy")
            meta["proxy_t0"] = _now_ms()
        return scrapy.Request(
            url,
            callback=self.parse,
            errback=self.on_error,
            headers=headers or None,
            cookies=self.session_cookies or None,
            dont_filter=True,
            meta=meta,
        )

    def _record_proxy_failure(self, meta: dict, status_code: int | None, reason: str):
        pid = str(meta.get("proxy_id") or "")
        if not pid:
            return None
        label = str(meta.get("proxy_label") or "proxy")
        lat = max(0, _now_ms() - int(meta.get("proxy_t0") or _now_ms()))
        safe_reason = self._redact_msg(reason)
        self.proxy_fails[pid] = self.proxy_fails.get(pid, 0) + 1
        self.proxy_cooled.add(pid)
        self.stream.emit(
            "proxy_feedback",
            proxyId=pid,
            safeLabel=label,
            ok=False,
            statusCode=status_code,
            latencyMs=lat,
            reason=safe_reason,
        )
        attempts = int(meta.get("proxy_attempts") or 0) + 1
        if attempts < len(self.proxy_candidates):
            nxt = self._pick_proxy(force_rotate=True)
            if nxt:
                self.proxy_switches += 1
                return attempts
        return None

    async def start(self):
        if self.checkpoint and self.checkpoint.enabled and self.checkpoint.exists():
            data = self.checkpoint.load()
            if data and data.get("planSignature") == self.plan_signature:
                pending = [d for d in (data.get("pending") or []) if isinstance(d, dict) and d.get("url")]
                if pending:
                    restored = self._restore_checkpoint(data)
                    self.stream.emit(
                        "log",
                        level="info",
                        stepId="navigate",
                        message=(
                            f"已从队列断点恢复采集：待处理 {len(restored)} 个请求，"
                            f"累计已采集 {self.state['count']} 条，已见 {len(self.visited_urls)} 个网址"
                        ),
                    )
                    for desc in restored:
                        safe = _check_live_url(str(desc["url"]), self.allow_loopback)
                        desc = dict(desc)
                        desc["url"] = safe
                        yield self._request_from_descriptor(desc)
                    return
                self.checkpoint.cleanup()
            elif data:
                self.checkpoint.cleanup()
                self.stream.emit(
                    "log",
                    level="warn",
                    stepId="navigate",
                    message="检测到旧队列断点，但流程内容已变更，本次从起始页重新采集",
                )
        for spec in self._start_specs():
            safe = _check_live_url(str(spec["url"]), self.allow_loopback)
            yield self._make_request(
                safe,
                spec.get("headers") or None,
                int(spec.get("pageNo") or 1),
                resume_offset=0,
                page_counted=False,
            )

    def on_error(self, failure):
        req = getattr(failure, "request", None)
        meta = getattr(req, "meta", {}) or {}
        msg = self._redact_msg(str(failure.value))
        next_attempt = self._record_proxy_failure(meta, None, msg)
        if next_attempt is not None and req is not None:
            yield self._make_request(
                req.url,
                meta.get("orig_headers") or None,
                int(meta.get("page_no") or 1),
                force_rotate=True,
                attempts=next_attempt,
                resume_offset=int(meta.get("resume_offset") or 0),
                page_counted=bool(meta.get("page_counted")),
            )
            return
        self.state["error"] = msg
        if req is not None:
            primary = self._descriptor_for_request(req)
            self._save_checkpoint(self._pending_with_starts(primary), notify=False)
        self.stream.emit("log", level="error", stepId="navigate", message=f"请求失败：{msg}")

    def closed(self, reason):
        if not (self.checkpoint and self.checkpoint.enabled):
            return
        if reason == "finished" and not self.state.get("stopped") and not self.state.get("error"):
            if not self.state.get("checkpointPending"):
                self.checkpoint.cleanup()
        if self.state.get("checkpointPending") and reason == "finished" and not self.state.get("error") and not self.state.get("stopped"):
            # A pending descriptor can exist only while more requests are still queued.
            # If the engine still finished, those requests are gone and must not stay stale.
            self.checkpoint.cleanup()
            self.state["checkpointPending"] = False

    def parse(self, response):
        if self.stream.stop_requested():
            self._stop_with_checkpoint(
                response,
                resume_offset=int(response.meta.get("resume_offset") or 0),
                page_counted=bool(response.meta.get("page_counted")),
            )
            return

        if self.rt.get("conversationReadOnly"):
            html = response.text[:24000].lower()
            if response.status != 200 or 'name="cf-turnstile-response"' in html or 'id="challenge-form"' in html or 'type="password"' in html:
                self.state["error"] = "网页要求登录、限制访问或返回异常；已停止，保留已采的数据"
                return

        pid = str(response.meta.get("proxy_id") or "")
        if response.status in (403, 407, 429, 500, 502, 503, 504):
            next_attempt = self._record_proxy_failure(response.meta, int(response.status), f"HTTP {response.status}")
            if next_attempt is not None:
                yield self._make_request(
                    response.url,
                    response.meta.get("orig_headers") or None,
                    int(response.meta.get("page_no") or 1),
                    force_rotate=True,
                    attempts=next_attempt,
                    resume_offset=int(response.meta.get("resume_offset") or 0),
                    page_counted=bool(response.meta.get("page_counted")),
                )
                return
            self.state["error"] = f"请求返回异常状态码 HTTP {response.status}"
            primary = self._descriptor_for_response(
                response,
                resume_offset=int(response.meta.get("resume_offset") or 0),
                page_counted=bool(response.meta.get("page_counted")),
            )
            self._save_checkpoint(self._pending_with_starts(primary), notify=False)
            self.stream.emit("log", level="error", stepId="navigate", message=self.state["error"])
            return
        if pid:
            lat = max(0, _now_ms() - int(response.meta.get("proxy_t0") or _now_ms()))
            self.stream.emit(
                "proxy_feedback",
                proxyId=pid,
                safeLabel=str(response.meta.get("proxy_label") or "proxy"),
                ok=True,
                statusCode=int(response.status),
                latencyMs=lat,
            )

        self.visited_urls.add(response.url)
        if not response.meta.get("page_counted"):
            self.state["pages"] += 1
        page_no = self.state["pages"]
        resume_offset = max(0, int(response.meta.get("resume_offset") or 0))
        self.stream.emit(
            "progress",
            stepId="navigate",
            pages=page_no,
            rows=self.state["count"],
            url=response.url,
            message=f"Scrapy 已获取第 {page_no} 页 ({response.status})：{response.url}",
        )

        ext = self.plan["extract_node"]
        dedup_fields = self.plan["dedup_fields"]
        japi = self.plan.get("json_api")

        if japi:
            try:
                payload_data = json.loads(response.text)
            except Exception:
                primary = self._descriptor_for_response(response, resume_offset=resume_offset, page_counted=True)
                self._save_checkpoint(self._pending_with_starts(primary), notify=False)
                raise
            items_path = str(japi.get("itemsPath") or "$").strip()
            items = _query_json_path(payload_data, items_path)
            if isinstance(items, dict):
                items = [items]
            if not isinstance(items, list):
                err = ValueError(f"JSON API itemsPath ({items_path}) 未指向数组")
                primary = self._descriptor_for_response(response, resume_offset=resume_offset, page_counted=True)
                self._save_checkpoint(self._pending_with_starts(primary), notify=False)
                raise err
            for idx, item in enumerate(items):
                if idx < resume_offset:
                    continue
                if self.stream.stop_requested():
                    self._stop_with_checkpoint(response, resume_offset=idx, page_counted=True)
                    return
                if self.skipped < self.skip_offset:
                    self.skipped += 1
                    continue
                row = {}
                skip_row = False
                for f in ext.get("fields") or []:
                    fname = str(f.get("name") or "")
                    loc = f.get("locator") or {}
                    expr = str(
                        loc.get("value")
                        or f.get("relativeSelector")
                        or f.get("absSelector")
                        or fname
                    ).strip()
                    val = _query_json_path(item, expr)
                    raw_val = "" if val is None else (json.dumps(val, ensure_ascii=False) if isinstance(val, (dict, list)) else str(val))
                    if f.get("allowSkip") and raw_val == "":
                        skip_row = True
                        break
                    row[fname] = _apply_cleaners(raw_val, f.get("cleaners") or [])
                if skip_row:
                    continue
                action, _, _ = _eval_triggers(ext.get("triggers") or [], row)
                if action == "NotSave":
                    self.state["dropped"] += 1
                    continue
                if action in ("BreakLoop", "EndWorkflow"):
                    self.state["checkpointPending"] = False
                    if self.checkpoint and self.checkpoint.enabled:
                        self.checkpoint.cleanup()
                    return
                if dedup_fields:
                    key = json.dumps([row.get(k, "") for k in dedup_fields], ensure_ascii=False)
                    if key in self.seen_dedup:
                        self.state["duplicates"] += 1
                        continue
                    self.seen_dedup.add(key)
                self.state["count"] += 1
                if len(self.state["preview"]) < 50:
                    self.state["preview"].append(row)
                self.stream.write_row(row)
            self.stream.emit(
                "progress",
                stepId=str(ext.get("id") or ""),
                pages=page_no,
                rows=self.state["count"],
                url=response.url,
                message=f"JSON API 第 {page_no} 页提取完成，累计 {self.state['count']} 条",
            )
            # Paginate JSON API if pageParam or {page} template configured and current page had items
            next_req = None
            page_cap = int(self.plan.get("max_pages") or 0)
            if items and (page_cap <= 0 or page_no < page_cap):
                cur_p = int(response.meta.get("page_no") or page_no)
                next_p = cur_p + 1
                next_url = ""
                orig = self.plan["start_urls"][0]
                if "{page}" in orig:
                    next_url = orig.replace("{page}", str(next_p))
                elif japi.get("pageParam"):
                    pp = str(japi["pageParam"]).strip()
                    parts = urlsplit(response.url)
                    qs = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k != pp]
                    qs.append((pp, str(next_p)))
                    next_url = urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(qs), parts.fragment))
                if next_url and next_url not in self.visited_urls:
                    safe_next = _check_live_url(next_url, self.allow_loopback)
                    next_req = self._make_request(
                        safe_next,
                        response.meta.get("orig_headers") or None,
                        next_p,
                        force_rotate=(self.proxy_policy in ("per_page", "per_request")),
                    )
            if self.stream.stop_requested():
                self.state["stopped"] = True
                if next_req is not None:
                    primary = self._descriptor_for_request(next_req)
                    self._save_checkpoint(self._pending_with_starts(primary), notify=True)
                else:
                    self.state["checkpointPending"] = False
                    if self.checkpoint and self.checkpoint.enabled:
                        self.checkpoint.cleanup()
                self.crawler.engine.close_spider(self, reason="user_stopped")
                return
            if next_req is not None:
                self._maybe_periodic_checkpoint(self._pending_with_starts(self._descriptor_for_request(next_req)))
                yield next_req
            else:
                remaining = self._pending_start_descriptors()
                if remaining:
                    self._maybe_periodic_checkpoint(remaining)
            return

        item_loc = self.plan["item_locator"]
        scopes = _select_nodes(response.selector, item_loc) if item_loc else [response.selector]

        for idx, scope in enumerate(scopes):
            if idx < resume_offset:
                continue
            if self.stream.stop_requested():
                self._stop_with_checkpoint(response, resume_offset=idx, page_counted=True)
                return
            if self.skipped < self.skip_offset:
                self.skipped += 1
                continue
            row = {}
            skip_row = False
            for f in ext.get("fields") or []:
                fname = str(f.get("name") or "")
                heal_sink: list = []
                try:
                    raw_val = _extract_field_value(response, scope, f, heal_sink=heal_sink)
                except LookupError:
                    if f.get("allowSkip"):
                        skip_row = True
                        break
                    raw_val = str(f.get("defaultValue") or "") if f.get("allowDefault") else ""
                for he in heal_sink:
                    heal_key = f"{he.get('fieldId', '')}|{fname}|{he.get('oldSelector', '')}"
                    if heal_key in self.healed_logged:
                        continue
                    self.healed_logged.add(heal_key)
                    msg = f"字段「{fname}」原选择器失效，已按指纹自愈（相似度 {float(he.get('score') or 0):.2f}）"
                    self.stream.emit("healed", stepId=str(ext.get("id") or ""), message=msg, fields=[he])
                    self.state.setdefault("healed", []).append(he)
                if f.get("allowSkip") and raw_val == "":
                    skip_row = True
                    break
                row[fname] = _apply_cleaners(raw_val, f.get("cleaners") or [])
            if skip_row:
                continue
            action, _, trg_name = _eval_triggers(ext.get("triggers") or [], row)
            if action == "NotSave":
                self.state["dropped"] += 1
                continue
            if action in ("BreakLoop", "EndWorkflow"):
                self.state["checkpointPending"] = False
                if self.checkpoint and self.checkpoint.enabled:
                    self.checkpoint.cleanup()
                self.stream.emit("log", level="info", stepId=str(ext.get("id") or ""), message=f"触发器「{trg_name}」停止提取")
                return
            if dedup_fields:
                key = json.dumps([row.get(k, "") for k in dedup_fields], ensure_ascii=False)
                if key in self.seen_dedup:
                    self.state["duplicates"] += 1
                    continue
                self.seen_dedup.add(key)
            self.state["count"] += 1
            if len(self.state["preview"]) < 50:
                self.state["preview"].append(row)
            self.stream.write_row(row)

        self.stream.emit(
            "progress",
            stepId=str(ext.get("id") or ""),
            pages=page_no,
            rows=self.state["count"],
            url=response.url,
            message=f"第 {page_no} 页提取完成，累计 {self.state['count']} 条",
        )

        next_loc = self.plan["next_locator"]
        smart = str(self.plan.get("pagination_mode") or "fixed") == "smart"
        page_cap = int(self.plan.get("max_pages") or 0)
        next_req = None
        if smart or (next_loc and (page_cap <= 0 or page_no < page_cap)):
            stored_hits = _select_nodes(response.selector, next_loc) if next_loc else []
            stored_hit = stored_hits[0] if stored_hits else None
            if smart:
                hit = _detect_smart_next_node(response.selector, response.url, self.visited_urls, stored_hit)
            else:
                hit = stored_hit
            if hit is None:
                if smart:
                    self.stream.emit("log", level="info", stepId="page", message="智能翻页：未找到可用的下一页按钮，已到最后一页")
            elif _is_disabled_next(hit):
                self.stream.emit("log", level="info", stepId=str(next_loc and "page" or ""), message="下一页按钮已禁用，已到最后一页")
            else:
                node = _root_node(hit)
                href = _node_href(node)
                if href and not re.match(r"^(#|javascript:|data:|vbscript:)", href, re.I):
                    next_url = urljoin(response.url, href)
                    if next_url not in self.visited_urls:
                        if self.rt.get("conversationReadOnly"):
                            a, b = urlsplit(self.plan["start_urls"][0]), urlsplit(next_url)
                            if (a.scheme, a.netloc) != (b.scheme, b.netloc):
                                self.state["error"] = "下一页跳到站外，已停止"
                                return
                        safe_next = _check_live_url(next_url, self.allow_loopback)
                        next_req = self._make_request(
                            safe_next,
                            None,
                            page_no + 1,
                            force_rotate=(self.proxy_policy in ("per_page", "per_request")),
                        )
                    elif smart:
                        self.stream.emit("log", level="info", stepId="page", message="智能翻页：下一页地址已访问过，已到最后一页")
                elif smart:
                    self.stream.emit("log", level="info", stepId="page", message="智能翻页：下一页按钮需要浏览器动态点击，请切换 Playwright 引擎")

        if self.stream.stop_requested():
            self.state["stopped"] = True
            if next_req is not None:
                primary = self._descriptor_for_request(next_req)
                self._save_checkpoint(self._pending_with_starts(primary), notify=True)
            else:
                self.state["checkpointPending"] = False
                if self.checkpoint and self.checkpoint.enabled:
                    self.checkpoint.cleanup()
            self.crawler.engine.close_spider(self, reason="user_stopped")
            return
        if next_req is not None:
            self._maybe_periodic_checkpoint(self._pending_with_starts(self._descriptor_for_request(next_req)))
            jitter_ms = max(0, int(self.rt.get("jitterMs") or 0))
            if jitter_ms > 0:
                time.sleep(random.uniform(0, min(3.0, jitter_ms / 1000.0)))
            yield next_req
        else:
            remaining = self._pending_start_descriptors()
            if remaining:
                self._maybe_periodic_checkpoint(remaining)


def live_run(dsl_path: str, runtime_opts_path: str = "", control_dir: str = ""):
    with open(dsl_path, "r", encoding="utf-8") as f:
        dsl = json.load(f)
    rt = {}
    if runtime_opts_path and os.path.isfile(runtime_opts_path):
        with open(runtime_opts_path, "r", encoding="utf-8") as rf:
            rt = json.load(rf) or {}

    stream = _EventStream(control_dir)
    plan = _extract_static_plan(dsl)
    strict = bool(rt.get("conversationReadOnly"))
    if strict and (plan.get("json_api") or len(plan["start_urls"]) != 1):
        raise ValueError("对话采集只支持单网址网页列表")
    allow_loopback = bool(rt.get("allowLoopback", False))
    for u in plan["start_urls"]:
        _check_live_url(u.replace("{page}", "1"), allow_loopback)
    delay_sec = max(0.0, min(15.0, float(rt.get("delayMs") or 100) / 1000.0))
    concurrency = max(1, min(16, int(rt.get("concurrency") or 2)))
    retry_times = max(0, min(5, int(rt.get("retryTimes") if rt.get("retryTimes") is not None else 2)))
    timeout_sec = max(5, min(60, int(rt.get("timeoutSec") or 20)))
    custom_ua = str(rt.get("userAgent") or "").strip()
    ua = custom_ua or "OpenSilk/0.3 (+https://github.com/opensilk)"
    requested_imp = str(rt.get("httpImpersonate") if rt.get("httpImpersonate") is not None else "").strip().lower()
    if requested_imp in ("off", "none", "false", "0", "disable"):
        imp_mode = ""
    elif requested_imp in ("", "on", "auto", "true", "1"):
        imp_mode = "chrome"
    else:
        imp_mode = requested_imp
    curl_ready = bool(importlib.util.find_spec("curl_cffi") and importlib.util.find_spec("browserforge"))
    use_impersonate = bool(imp_mode and curl_ready)
    auto_throttle = rt.get("autoThrottle") is not False and not strict
    start_ms_raw = rt.get("autoThrottleStartDelayMs")
    start_delay = max(delay_sec, 0.25) if start_ms_raw is None else max(0.0, float(start_ms_raw) / 1000.0)
    max_ms_raw = rt.get("autoThrottleMaxDelayMs")
    max_delay = 30.0 if max_ms_raw is None else max(start_delay, float(max_ms_raw) / 1000.0)
    target_conc_raw = rt.get("autoThrottleTargetConcurrency")
    target_conc = 1.0 if target_conc_raw is None else max(0.1, min(16.0, float(target_conc_raw)))
    throttle = AutoThrottle(start_delay, max_delay, target_conc, block_backoff=True) if auto_throttle else None
    cache_dir = str(rt.get("responseCacheDir") or "").strip()
    response_cache_enabled = bool(rt.get("responseCache")) and not strict and bool(cache_dir)
    response_cache = ResponseCache(cache_dir) if response_cache_enabled else None
    checkpoint_dir = str(rt.get("checkpointDir") or "").strip()
    queue_checkpoint_enabled = bool(rt.get("queueCheckpoint") is not False and checkpoint_dir and not strict)
    stats: dict = {}
    state = {
        "count": 0,
        "pages": 0,
        "dropped": 0,
        "duplicates": 0,
        "preview": [],
        "error": "",
        "stopped": False,
        "healed": [],
        "stats": stats,
    }

    stream.emit("started", runtime="scrapy", headful=False, url=plan["start_urls"][0])
    if imp_mode and not curl_ready:
        stream.emit("log", level="warn", stepId="root", message="未检测到 curl_cffi / browserforge，已回退默认 HTTP 下载器")
    elif use_impersonate:
        stream.emit(
            "log",
            level="info",
            stepId="root",
            message=f"浏览器 TLS 指纹伪装已启用（impersonate={imp_mode} + 浏览器级请求头）",
        )
    if auto_throttle and throttle is not None:
        stream.emit(
            "log",
            level="info",
            stepId="root",
            message=(
                f"自适应限速 AutoThrottle 已启用（初始 {throttle.start_delay:.2f}s · 上限 {throttle.max_delay:.1f}s · "
                f"目标并发 {throttle.target_concurrency:g} · 按延迟与封禁/Retry-After 自动调速）"
            ),
        )
    if response_cache_enabled:
        stream.emit(
            "log",
            level="info",
            stepId="root",
            message="响应录制回放已启用（命中缓存直接回放，未命中自动抓取并录制）",
        )
    if queue_checkpoint_enabled:
        stream.emit(
            "log",
            level="info",
            stepId="root",
            message="队列断点已启用（停止/失败或周期保存待处理请求与去重集合，正常完成后自动清理）",
        )

    has_proxy_plan = bool((rt.get("proxyPlan") or {}).get("candidates"))
    runtime_bag = {"throttle": throttle, "cache": response_cache, "stats": stats}
    runtime_key = register_runtime(runtime_bag)
    settings = {
        "LOG_LEVEL": "WARNING",
        "ROBOTSTXT_OBEY": bool(rt.get("obeyRobots", False)),
        "TELNETCONSOLE_ENABLED": False,
        "COOKIES_ENABLED": not strict,
        "REDIRECT_ENABLED": not strict,
        "METAREFRESH_ENABLED": not strict,
        "HTTPPROXY_ENABLED": not strict,
        "DOWNLOAD_DELAY": delay_sec,
        "RANDOMIZE_DOWNLOAD_DELAY": bool(int(rt.get("jitterMs") or 0) > 0),
        "CONCURRENT_REQUESTS": concurrency,
        "RETRY_ENABLED": not strict and not has_proxy_plan,
        "RETRY_TIMES": 0 if has_proxy_plan else retry_times,
        "DOWNLOAD_TIMEOUT": timeout_sec,
        "USER_AGENT": ua,
        "OPENSILK_RUNTIME_KEY": runtime_key,
        "OPENSILK_THROTTLE_DEBUG": bool(rt.get("autoThrottleDebug")),
    }
    if auto_throttle:
        settings["EXTENSIONS"] = {
            "scrapy_spider_support.OpenSilkAutoThrottleExtension": 500,
        }
    if response_cache_enabled:
        settings["DOWNLOADER_MIDDLEWARES"] = {
            "scrapy_spider_support.OpenSilkResponseCacheMiddleware": 450,
        }
    if use_impersonate:
        settings["DOWNLOAD_HANDLERS"] = {
            "http": _CurlImpersonateDownloadHandler,
            "https": _CurlImpersonateDownloadHandler,
        }
        settings["CURL_IMPERSONATE"] = imp_mode
        settings["CURL_CUSTOM_UA"] = custom_ua
    process = CrawlerProcess(settings=settings)
    process.crawl(_OpenSilkStaticSpider, plan=plan, rt=rt, stream=stream, state=state)
    process.start()

    if response_cache_enabled:
        stream.emit(
            "log",
            level="info",
            stepId="storage",
            message=(
                f"响应缓存统计：命中 {int(stats.get('cacheHits') or 0)} 次 · "
                f"未命中 {int(stats.get('cacheMisses') or 0)} 次 · 录制 {int(stats.get('cacheWrites') or 0)} 条"
            ),
        )
    status = "stopped" if state["stopped"] else ("failed" if state["error"] and (strict or state["count"] == 0) else "completed")
    applied = {
        "userAgent": (custom_ua or f"{imp_mode}（浏览器头自动匹配）") if use_impersonate else ua,
        "httpImpersonate": imp_mode if use_impersonate else "",
        "concurrency": concurrency,
        "delayMs": int(delay_sec * 1000),
        "scrapyVersion": scrapy.__version__,
        "autoThrottle": bool(auto_throttle),
        "queueCheckpoint": bool(queue_checkpoint_enabled),
    }
    if auto_throttle and throttle is not None:
        applied["autoThrottleStartDelayMs"] = int(throttle.start_delay * 1000)
        applied["autoThrottleMaxDelayMs"] = int(throttle.max_delay * 1000)
        applied["autoThrottleAdjustments"] = int(stats.get("autoThrottleAdjustments") or 0)
        applied["autoThrottleBlocks"] = int(stats.get("autoThrottleBlocks") or 0)
        applied["autoThrottleDelays"] = stats.get("autoThrottleDelays") or {}
    if state.get("resumed"):
        applied["resumedFromCheckpoint"] = True
    if response_cache_enabled:
        applied["responseCache"] = True
        applied["responseCacheDir"] = cache_dir
        applied["cacheHits"] = int(stats.get("cacheHits") or 0)
        applied["cacheMisses"] = int(stats.get("cacheMisses") or 0)
        applied["cacheWrites"] = int(stats.get("cacheWrites") or 0)
    if state.get("healed"):
        applied["healedFields"] = state["healed"][:20]
    stream.emit(
        status,
        count=state["count"],
        pages=state["pages"],
        dropped=state["dropped"],
        duplicates=state["duplicates"],
        error=state["error"],
        appliedRuntime=applied,
    )
    stream.close()
    print(
        json.dumps(
            {
                "ok": status != "failed",
                "status": status,
                "runtime": "scrapy",
                "count": state["count"],
                "pages": state["pages"],
                "rows": state["preview"],
                "dropped": state["dropped"],
                "duplicates": state["duplicates"],
                "error": state["error"],
                "appliedRuntime": applied,
            },
            ensure_ascii=False,
        )
    )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--live", required=True)
    ap.add_argument("--confirmed", action="store_true")
    ap.add_argument("--runtime-options", default="")
    ap.add_argument("--control-dir", default="")
    args = ap.parse_args()
    if not args.confirmed:
        raise SystemExit("missing --confirmed")
    live_run(args.live, args.runtime_options, args.control_dir)


if __name__ == "__main__":
    main()
