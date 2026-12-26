# -*- coding: utf-8 -*-
"""Independent Playwright runtime driver for CC Scrapy Workflow DSL v2."""

import atexit
import base64
import datetime
import glob
import hashlib
import html as html_lib
import json
import os
import random
import re
import sys
import time
from pathlib import Path
from urllib.parse import urljoin, urlsplit

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from playwright_extract import (
    _apply_cleaners,
    _build_semantic_locator,
    _eval_triggers,
    _query_json_path,
    _resolve_field,
    _resolve_frame_root,
    _to_pw_selector,
)
from browser_observe import (
    NetworkRecorder,
    capture_aria_snapshot,
    redact_url,
    write_observation_artifacts,
)
from runtime_support import (
    AutoThrottle,
    QueueCheckpoint,
    ResponseStore,
    parse_retry_after,
    response_is_blocked,
)

_CACHE_RESOURCE_TYPES = frozenset({"document", "script", "stylesheet", "xhr", "fetch"})
_CACHE_MAX_BODY_BYTES = 5 * 1024 * 1024


def _stable_key(raw: str) -> str:
    return hashlib.sha1(str(raw).encode("utf-8", "ignore")).hexdigest()[:16]


def _flow_plan_signature(dsl: dict) -> str:
    raw = json.dumps(dsl or {}, ensure_ascii=False, sort_keys=True, default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def _request_body_bytes(request) -> bytes:
    try:
        raw = getattr(request, "post_data_buffer", None)
        if raw:
            return bytes(raw)
    except Exception:
        pass
    try:
        raw_text = getattr(request, "post_data", None)
        if raw_text:
            return str(raw_text).encode("utf-8")
    except Exception:
        pass
    return b""


class _PlaywrightRuntimeHooks:
    """AutoThrottle sampling + disk response cache for one browser context."""

    def __init__(
        self,
        throttle: AutoThrottle | None = None,
        floor: float = 0.0,
        cache: ResponseStore | None = None,
        stats: dict | None = None,
    ):
        self.throttle = throttle
        self.floor = max(0.0, float(floor))
        self.cache = cache
        self.stats = stats if isinstance(stats, dict) else {}
        self._started: dict[int, tuple[float, str]] = {}
        self._replayed: set[str] = set()

    def _bump(self, key: str, delta: int = 1):
        self.stats[key] = int(self.stats.get(key) or 0) + delta

    def _on_request(self, request):
        if self.throttle is None:
            return
        try:
            rtype = str(request.resource_type or "").lower()
        except Exception:
            return
        if rtype not in ("document", "xhr", "fetch"):
            return
        try:
            domain = (urlsplit(request.url).netloc or "default").lower()
        except Exception:
            domain = "default"
        self._started[id(request)] = (time.monotonic(), domain)
        if len(self._started) > 4000:
            for key in list(self._started.keys())[:1000]:
                self._started.pop(key, None)

    def _finish_start(self, request):
        return self._started.pop(id(request), None)

    def _on_request_finished(self, request):
        self._finish_start(request)

    def _on_throttle_response(self, response):
        if self.throttle is None:
            return
        try:
            req = response.request
            started = self._finish_start(req)
            if not started:
                return
            start_t, domain = started
            latency = max(0.0, time.monotonic() - start_t)
            status = int(response.status or 0)
            headers = response.headers or {}
            ctype = str(headers.get("content-type") or "")
            try:
                header_map = {str(k).lower(): str(v) for k, v in dict(headers).items()}
            except Exception:
                header_map = {}
            blocked = bool(str(headers.get("cf-mitigated") or "").strip()) or response_is_blocked(status, ctype, b"")
            retry_after = None if not blocked else parse_retry_after(header_map)
            self.throttle.record(domain, latency, not blocked, self.floor, retry_after)
            self._bump("autoThrottleAdjustments")
            if blocked:
                self._bump("autoThrottleBlocks")
            self.stats["autoThrottleDelays"] = {k: round(v, 3) for k, v in self.throttle.delays.items()}
        except Exception:
            return

    def try_fulfill_from_cache(self, route) -> bool:
        if self.cache is None:
            return False
        req = route.request
        try:
            rtype = str(req.resource_type or "").lower()
        except Exception:
            rtype = ""
        if rtype not in _CACHE_RESOURCE_TYPES:
            return False
        body = _request_body_bytes(req)
        cached = self.cache.load(req.method, req.url, body)
        if cached is None:
            return False
        fingerprint = self.cache.fingerprint(req.method, req.url, body)
        headers = {str(k): str(v) for k, v in cached.get("headers") or []}
        try:
            self._replayed.add(fingerprint)
            self._bump("cacheHits")
            route.fulfill(status=int(cached.get("status") or 200), headers=headers, body=cached.get("body") or b"")
            return True
        except Exception:
            self._replayed.discard(fingerprint)
            self.stats["cacheHits"] = max(0, int(self.stats.get("cacheHits") or 0) - 1)
            return False

    def _on_cache_response(self, response):
        if self.cache is None:
            return
        try:
            req = response.request
            rtype = str(req.resource_type or "").lower()
            if rtype not in _CACHE_RESOURCE_TYPES:
                return
            body = _request_body_bytes(req)
            fingerprint = self.cache.fingerprint(req.method, req.url, body)
            if fingerprint in self._replayed:
                self._replayed.discard(fingerprint)
                return
            self._bump("cacheMisses")
            status = int(response.status or 0)
            if status < 200 or status >= 300:
                return
            try:
                content_length = int(response.headers.get("content-length") or 0)
            except Exception:
                content_length = 0
            if content_length > _CACHE_MAX_BODY_BYTES:
                return
            resp_body = response.body()
            if not resp_body or len(resp_body) > _CACHE_MAX_BODY_BYTES:
                return
            # response.headers strips Set-Cookie; headers_array preserves cookies needed by replay.
            try:
                cache_headers = [
                    (str(item.get("name") or ""), str(item.get("value") or ""))
                    for item in (response.headers_array() or [])
                    if str(item.get("name") or "").strip()
                ]
            except Exception:
                cache_headers = list((response.headers or {}).items())
            if self.cache.save(
                req.method,
                req.url,
                body,
                status,
                cache_headers,
                resp_body,
            ):
                self._bump("cacheWrites")
        except Exception:
            return

    def attach(self, context):
        if self.throttle is not None:
            context.on("request", self._on_request)
            context.on("response", self._on_throttle_response)
            context.on("requestfinished", self._on_request_finished)
            context.on("requestfailed", self._on_request_finished)
        if self.cache is not None:
            context.on("response", self._on_cache_response)

    def detach(self, context):
        listeners = (
            ("request", self._on_request),
            ("response", self._on_throttle_response),
            ("requestfinished", self._on_request_finished),
            ("requestfailed", self._on_request_finished),
            ("response", self._on_cache_response),
        )
        for event, handler in listeners:
            try:
                context.remove_listener(event, handler)
            except Exception:
                pass
        self._started.clear()
        self._replayed.clear()

_SMART_NEXT_SCAN_JS = r"""
(args) => {
  const visited = new Set((args && args.visited) || []);
  const current = String((args && args.currentUrl) || location.href || '');
  const storedAttr = String((args && args.storedAttr) || '');
  const norm = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  const classOf = (el) => {
    if (!el) return '';
    const c = el.className;
    if (typeof c === 'string') return c;
    return (el.getAttribute && el.getAttribute('class')) || '';
  };
  const attrOf = (el, k) => (el && el.getAttribute) ? (el.getAttribute(k) || '') : '';
  const tagOf = (el) => (el && el.tagName ? String(el.tagName).toLowerCase() : '');
  const hidden = (el) => {
    let cur = el, depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      if (cur.hasAttribute('hidden')) return true;
      if (attrOf(cur, 'aria-hidden').toLowerCase() === 'true') return true;
      try {
        const cs = getComputedStyle(cur);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return true;
      } catch (e) {}
      cur = cur.parentElement; depth++;
    }
    try {
      const r = el.getBoundingClientRect();
      if (r && r.width <= 0 && r.height <= 0) return true;
    } catch (e) {}
    return false;
  };
  const disabled = (el) => {
    let cur = el, depth = 0;
    while (cur && cur.nodeType === 1 && depth < 4) {
      if (cur.disabled === true || cur.hasAttribute('disabled')) return true;
      if (attrOf(cur, 'aria-disabled').toLowerCase() === 'true') return true;
      if (/(^|[-_\s])(disabled|is-disabled|next-disabled)([-_\s]|$)/i.test(classOf(cur))) return true;
      cur = cur.parentElement; depth++;
    }
    return false;
  };
  const visitedHref = (el) => {
    const raw = attrOf(el, 'href').trim();
    if (!raw || /^(#|javascript:|data:|vbscript:)/i.test(raw) || !current) return false;
    try {
      const abs = new URL(raw, current).href;
      return abs === current || visited.has(abs);
    } catch (e) { return false; }
  };
  const pagerContext = (el) => {
    let cur = el.parentElement, depth = 0;
    while (cur && depth < 7) {
      const tag = tagOf(cur);
      const sig = (attrOf(cur, 'id') + ' ' + classOf(cur) + ' ' + attrOf(cur, 'aria-label') + ' ' + attrOf(cur, 'data-testid')).toLowerCase();
      if (tag === 'nav' || /(pagination|pager|paginator|paging|page-nav|pagenav|page-numbers|分页)/.test(sig)) return true;
      if (tag === 'body' || tag === 'html') break;
      cur = cur.parentElement; depth++;
    }
    return false;
  };
  const ancestorNextHint = (el) => {
    let cur = el.parentElement, depth = 0;
    while (cur && depth < 3) {
      const sig = (attrOf(cur, 'id') + ' ' + classOf(cur) + ' ' + attrOf(cur, 'aria-label')).toLowerCase();
      if (/(^|[-_\s])next([-_\s]|$)|nextpage|next_page|arrow-right|right-arrow|arrow-next|next-arrow/.test(sig)) return true;
      cur = cur.parentElement; depth++;
    }
    return false;
  };
  const score = (el) => {
    if (!el || !el.isConnected || hidden(el) || disabled(el) || visitedHref(el)) return -1;
    if (el.closest && el.closest('[data-cc-picker-toolbox]')) return -1;
    const rel = attrOf(el, 'rel').toLowerCase();
    const rawText = norm(el.innerText || el.textContent || '');
    let alt = '';
    try { alt = norm(Array.from(el.querySelectorAll('img[alt]')).map(x => x.getAttribute('alt') || '').join(' ')); } catch (e) {}
    const text = norm(rawText + ' ' + alt);
    const label = norm([
      attrOf(el, 'aria-label'), attrOf(el, 'title'),
      tagOf(el) === 'input' ? (el.value || '') : attrOf(el, 'value')
    ].filter(Boolean).join(' '));
    const combined = (text + ' ' + label).toLowerCase();
    if (/(上一页|上页|上一頁|上頁|前一页|前页|首页|末页)|\b(?:prev|previous|first|last|back)\b/i.test(combined) && !/\bnext\b/i.test(rel)) return -1;
    let s = 0;
    if (/\bnext\b/i.test(rel)) s += 100;
    const pagerCtx = pagerContext(el);
    const core = text.toLowerCase().replace(/[\s›»>→]+$/g, '').trim();
    if (['下一页','下页','下一頁','下頁','next','next page','nextpage'].includes(core)) s += 80;
    else if (/^[›»>→]+$/.test(text)) s += pagerCtx ? 55 : 20;
    const lbl = label.toLowerCase();
    if (/(下一页|下页|下一頁|下頁)/.test(lbl) || /\bnext page\b/i.test(lbl) || /^next(?:\s|$)/i.test(lbl)) s += 60;
    const idcls = (attrOf(el, 'id') + ' ' + classOf(el)).toLowerCase();
    if (/(^|[-_\s])next([-_\s]|$)|nextpage|next_page|arrow-right|right-arrow|arrow-next|next-arrow/.test(idcls)) s += pagerCtx ? 55 : 28;
    else {
      let innerNext = false;
      try {
        const inner = Array.from(el.querySelectorAll('[id], [class], [aria-label]')).slice(0, 12);
        innerNext = inner.some((n) => /(^|[-_\s])next([-_\s]|$)|nextpage|next_page|arrow-right|right-arrow|arrow-next|next-arrow/.test(
          (attrOf(n, 'id') + ' ' + classOf(n) + ' ' + attrOf(n, 'aria-label')).toLowerCase()
        ));
      } catch (e) {}
      if (ancestorNextHint(el) || innerNext) s += pagerCtx ? 45 : 30;
    }
    if (pagerCtx) s += 25;
    return s;
  };
  const absXPath = (el) => {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      let idx = 1;
      let sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) idx++;
        sib = sib.previousElementSibling;
      }
      parts.unshift(cur.tagName.toLowerCase() + '[' + idx + ']');
      cur = cur.parentElement;
    }
    return '/' + parts.join('/');
  };
  const candidates = Array.from(document.querySelectorAll('a[href], button, [role="button"], input[type="button"], input[type="submit"], [onclick]'));
  let best = null, bestScore = 0, bestStored = false;
  for (const el of candidates) {
    const stored = storedAttr && el.hasAttribute(storedAttr);
    let s = score(el);
    if (s <= 0) continue;
    if (stored) s += 22;
    if (s > bestScore) { best = el; bestScore = s; bestStored = Boolean(stored); }
  }
  if (!best && storedAttr) {
    const sEl = document.querySelector('[' + storedAttr + ']');
    if (sEl) {
      const s = score(sEl);
      if (s >= 0 && !hidden(sEl) && !disabled(sEl) && !visitedHref(sEl)) { best = sEl; bestScore = s; bestStored = true; }
    }
  }
  if (storedAttr) {
    try { document.querySelectorAll('[' + storedAttr + ']').forEach(n => n.removeAttribute(storedAttr)); } catch (e) {}
  }
  return best ? { xpath: absXPath(best), score: bestScore, stored: bestStored, text: norm(best.innerText || best.textContent || '') } : { xpath: '', score: 0, stored: false, text: '' };
}
"""


def _page_signature(page) -> str:
    try:
        return str(page.evaluate("""() => {
          const t = (document.body && (document.body.innerText || document.body.textContent)) || '';
          let h = 2166136261;
          for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
          return t.length + ':' + (h >>> 0).toString(16);
        }"""))
    except Exception:
        return ""


def _smart_next_locator(page, stored_loc, pager_seen):
    token = ""
    if stored_loc is not None:
        try:
            if stored_loc.count() > 0:
                token = "data-opensilk-store-" + str(int(time.time() * 1000))
                stored_loc.first.evaluate("(el, k) => el.setAttribute(k, '1')", token)
        except Exception:
            token = ""
    try:
        res = page.evaluate(
            _SMART_NEXT_SCAN_JS,
            {
                "visited": list(pager_seen or []),
                "currentUrl": str(page.url or ""),
                "storedAttr": token,
            },
        )
    except Exception:
        res = None
    finally:
        if token:
            try:
                page.locator(f"[{token}]").first.evaluate("(el, k) => el.removeAttribute(k)", token)
            except Exception:
                pass
    if isinstance(res, dict) and res.get("xpath"):
        return page.locator("xpath=" + str(res["xpath"]))
    return None


def _pager_children_for_smart(children, loc_cfg, smart: bool):
    if not smart or not isinstance(loc_cfg, dict):
        return children
    lv = str(loc_cfg.get("value") or "").strip()
    lk = str(loc_cfg.get("kind") or "css")
    if not lv:
        return children
    out = []
    for ch in children or []:
        if isinstance(ch, dict) and ch.get("type") == "click" and not ch.get("useLoopItem"):
            cl = ch.get("locator") or {}
            if str(cl.get("value") or "").strip() == lv and str(cl.get("kind") or "css") == lk:
                patched = dict(ch)
                patched["useLoopItem"] = True
                out.append(patched)
                continue
        out.append(ch)
    return out


def _find_chromium_executable(pw, prefer_real_chrome: bool = False, allow_headless_shell: bool = True) -> tuple[str | None, str]:
    system_candidates = [
        (r"C:\Program Files\Google\Chrome\Application\chrome.exe", "本机 Google Chrome"),
        (r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe", "本机 Google Chrome"),
        (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", "本机 Microsoft Edge"),
        (r"C:\Program Files\Microsoft\Edge\Application\msedge.exe", "本机 Microsoft Edge"),
        ("/usr/bin/google-chrome", "System Chrome"),
        ("/usr/bin/chromium-browser", "System Chromium"),
    ]
    if prefer_real_chrome:
        for path, label in system_candidates:
            if os.path.isfile(path):
                return path, label

    try:
        exe = pw.chromium.executable_path
        if exe and os.path.exists(exe):
            return exe, "Playwright 自带 Chromium"
    except Exception:
        pass

    local_app = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~\\AppData\\Local")
    ms_pw = os.path.join(local_app, "ms-playwright")
    if os.path.isdir(ms_pw):
        patterns = [
            os.path.join(ms_pw, "chromium-*", "chrome-win*", "chrome.exe"),
        ]
        if allow_headless_shell:
            patterns.append(
                os.path.join(ms_pw, "chromium_headless_shell-*", "chrome-headless-shell-win*", "chrome-headless-shell.exe")
            )
        found = []
        for pat in patterns:
            found.extend(glob.glob(pat))
        found.sort(reverse=True)
        for cand in found:
            if os.path.isfile(cand):
                return cand, f"复用本机 ms-playwright 内核 ({os.path.basename(os.path.dirname(os.path.dirname(cand)))})"

    for path, label in system_candidates:
        if os.path.isfile(path):
            return path, label

    return None, "未检测到可用的 Chromium / Edge / Chrome 内核"


_STEALTH_HARMFUL_ARGS = [
    "--enable-automation",
    "--disable-extensions",
    "--disable-default-apps",
    "--disable-component-update",
    "--disable-background-networking",
    "--disable-popup-blocking",
]


def _stealth_launch_kwargs(
    headless: bool,
    real_chrome: bool = False,
    block_webrtc: bool = False,
    hide_canvas: bool = True,
    dns_over_https: bool = False,
    window_size: tuple[int, int] = (1440, 900),
) -> tuple[dict, dict]:
    """Return (chromium.launch kwargs, browser context kwargs) for stealth runs."""
    args = [
        "--disable-blink-features=AutomationControlled",
        "--disable-features=IsolateOrigins,site-per-process,AutomationControlled",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-infobars",
        f"--window-size={window_size[0]},{window_size[1]}",
    ]
    if block_webrtc:
        args.extend([
            "--webrtc-ip-handling-policy=disable_non_proxied_udp",
            "--force-webrtc-ip-handling-policy",
        ])
    if hide_canvas:
        args.append("--fingerprinting-canvas-image-data-noise")
    if dns_over_https:
        args.append("--dns-over-https-templates=https://cloudflare-dns.com/dns-query")
    launch_kwargs = {
        "headless": headless,
        "args": args,
        "ignore_default_args": list(_STEALTH_HARMFUL_ARGS),
    }
    context_kwargs = {
        "viewport": {"width": window_size[0], "height": window_size[1]},
        "color_scheme": "dark",
        "device_scale_factor": 2,
        "extra_http_headers": {"Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"},
    }
    return launch_kwargs, context_kwargs


def _launch_browser(
    pw,
    headless: bool = True,
    stealth: bool = False,
    real_chrome: bool = False,
    block_webrtc: bool = False,
    hide_canvas: bool = True,
    dns_over_https: bool = False,
):
    exe, _ = _find_chromium_executable(pw, prefer_real_chrome=real_chrome, allow_headless_shell=not stealth)
    launch_kwargs: dict = {"headless": headless}
    if stealth:
        launch_kwargs, _ = _stealth_launch_kwargs(
            headless,
            real_chrome=real_chrome,
            block_webrtc=block_webrtc,
            hide_canvas=hide_canvas,
            dns_over_https=dns_over_https,
        )
    if exe:
        launch_kwargs["executable_path"] = exe
    return pw.chromium.launch(**launch_kwargs)


def _launch_persistent_context(
    pw,
    user_data_dir: str,
    headless: bool = True,
    real_chrome: bool = False,
    block_webrtc: bool = False,
    hide_canvas: bool = True,
    dns_over_https: bool = False,
    ctx_overrides: dict | None = None,
):
    os.makedirs(user_data_dir, exist_ok=True)
    exe, _ = _find_chromium_executable(pw, prefer_real_chrome=real_chrome, allow_headless_shell=False)
    launch_kwargs, context_kwargs = _stealth_launch_kwargs(
        headless,
        real_chrome=real_chrome,
        block_webrtc=block_webrtc,
        hide_canvas=hide_canvas,
        dns_over_https=dns_over_https,
    )
    if ctx_overrides:
        context_kwargs.update(ctx_overrides)
    if exe:
        launch_kwargs["executable_path"] = exe
    return pw.chromium.launch_persistent_context(user_data_dir=user_data_dir, **launch_kwargs, **context_kwargs)


def _sync_playwright_factory(stealth: bool):
    """Prefer Patchright for stealth runs; fall back to stock Playwright."""
    if stealth:
        try:
            from patchright.sync_api import sync_playwright as patch_sync_playwright  # type: ignore

            return patch_sync_playwright, "patchright"
        except Exception:
            pass
    from playwright.sync_api import sync_playwright as pw_sync_playwright

    return pw_sync_playwright, "playwright"


def probe():
    try:
        import playwright  # noqa: F401
        from playwright.sync_api import sync_playwright
    except Exception:
        print(
            json.dumps(
                {
                    "installed": False,
                    "version": None,
                    "browserReady": False,
                    "stealthReady": False,
                    "hint": "未安装 Python playwright 包，请先安装 playwright 与 Chromium 浏览器内核。",
                },
                ensure_ascii=False,
            )
        )
        return

    version = None
    stealth_version = None
    try:
        import importlib.metadata

        version = importlib.metadata.version("playwright")
        try:
            stealth_version = importlib.metadata.version("patchright")
        except Exception:
            stealth_version = None
    except Exception:
        pass

    browser_ready = False
    hint = "Playwright 已安装"
    try:
        with sync_playwright() as p:
            exe, label = _find_chromium_executable(p)
            browser_ready = bool(exe and os.path.exists(exe))
            hint = f"Playwright {version or ''} 就绪 · {label}".strip() if browser_ready else label
            if stealth_version:
                hint += f" · Patchright {stealth_version} 已就绪"
    except Exception as exc:
        hint = f"Playwright 环境检查失败：{exc}"

    print(
        json.dumps(
            {
                "installed": True,
                "version": version,
                "browserReady": browser_ready,
                "stealthReady": bool(stealth_version),
                "stealthVersion": stealth_version,
                "hint": hint,
            },
            ensure_ascii=False,
        )
    )



class _ControlBridge:
    """Non-blocking file-signal control & streaming JSONL bridge for GUI/Rust IPC.

    Live preview uses Chromium CDP Page.startScreencast (latest-frame backpressure via
    screencastFrameAck), with throttled screenshot fallback for non-CDP engines and
    file-queued pointer/keyboard actions so the paused browser stays interactive.
    """

    def __init__(
        self,
        control_dir: str = "",
        manual_pause_timeout_sec: int = 1800,
        delay_ms: int = 0,
        jitter_ms: int = 0,
        capture_frames: bool = False,
    ):
        self.dir = Path(control_dir) if control_dir else None
        self.events_path = (self.dir / "events.jsonl") if self.dir else None
        self.rows_path = (self.dir / "rows.jsonl") if self.dir else None
        self.manual_pause_timeout_sec = max(10, int(manual_pause_timeout_sec or 1800))
        self.delay_ms = max(0, int(delay_ms or 0))
        self.jitter_ms = max(0, int(jitter_ms or 0))
        self.stopped_by_user = False
        self.capture_frames = bool(capture_frames)
        self.frames_dir = (self.dir / "frames") if (self.dir and self.capture_frames) else None
        if self.frames_dir:
            self.frames_dir.mkdir(parents=True, exist_ok=True)
        self.frame_seq = 0
        self.frame_min_interval = 0.22
        self._last_action_ts = 0.0
        self._last_frame_ts = 0.0
        self._last_cleanup = 0.0
        self._last_frame_jpeg = None
        self._last_frame_source = ""
        self._last_frame_url = ""
        self._last_frame_size = (1280, 720)
        self._live_action = "实时网页"
        self._live_message = ""
        self._live_rect = None
        self._cdp = None
        self._cdp_page = None
        self._cdp_retry_after = 0.0
        self._pending_acks = []
        self._latest_cdp_event = None
        self._events_fh = None
        self._rows_fh = None
        atexit.register(self.close)

    def _write_line(self, attr: str, path, rec: dict):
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
        rec = {"ts": int(time.time() * 1000), "event": event, **payload}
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
        if self.dir and (self.dir / "stop.flag").exists():
            self.stopped_by_user = True
            return True
        return False

    def detach_screencast(self, page=None):
        if page is not None and self._cdp_page is not None and self._cdp_page is not page:
            return
        cdp = self._cdp
        self._cdp = None
        self._cdp_page = None
        self._pending_acks = []
        self._latest_cdp_event = None
        if cdp is not None:
            try:
                cdp.send("Page.stopScreencast")
            except Exception:
                pass
            try:
                cdp.detach()
            except Exception:
                pass

    def _ensure_screencast(self, page) -> bool:
        if not self.capture_frames or page is None:
            return False
        if self._cdp_page is page and self._cdp is not None:
            return True
        if time.time() < self._cdp_retry_after:
            return False
        self.detach_screencast()
        cdp = None
        try:
            cdp = page.context.new_cdp_session(page)
            cdp.on("Page.screencastFrame", self._on_screencast_frame)
            cdp.send(
                "Page.startScreencast",
                {"format": "jpeg", "quality": 58, "maxWidth": 1280, "maxHeight": 900, "everyNthFrame": 1},
            )
            self._cdp = cdp
            self._cdp_page = page
            return True
        except Exception:
            if cdp is not None:
                try:
                    cdp.detach()
                except Exception:
                    pass
            self._cdp = None
            self._cdp_page = None
            self._cdp_retry_after = time.time() + 8.0
            return False

    def _on_screencast_frame(self, event):
        try:
            sid = event.get("sessionId")
            if sid is not None:
                self._pending_acks.append(sid)
                if len(self._pending_acks) > 48:
                    del self._pending_acks[:-24]
            self._latest_cdp_event = event
        except Exception:
            pass

    def _drain_cdp(self, page):
        acks = self._pending_acks
        self._pending_acks = []
        cdp = self._cdp
        if cdp is not None:
            for sid in acks:
                try:
                    cdp.send("Page.screencastFrameAck", {"sessionId": sid})
                except Exception:
                    pass
        ev = self._latest_cdp_event
        self._latest_cdp_event = None
        if ev is None:
            return
        try:
            data = base64.b64decode(ev.get("data") or "")
            if not data:
                return
            meta = ev.get("metadata") or {}
            width = int(meta.get("deviceWidth") or meta.get("width") or 1280)
            height = int(meta.get("deviceHeight") or meta.get("height") or 720)
            url = ""
            try:
                url = str(page.url or "")
            except Exception:
                url = self._last_frame_url
            self._write_frame(
                data,
                url,
                self._live_action,
                self._live_message,
                width,
                height,
                self._live_rect,
                source="cdp",
            )
        except Exception:
            pass

    def pump(self, page):
        """Flush queued preview interactions and drain latest CDP frame while idle."""
        if not self.frames_dir or page is None:
            return
        try:
            if page.is_closed():
                return
        except Exception:
            return
        self._ensure_screencast(page)
        self._drain_cdp(page)
        self._pump_actions(page)

    def _write_frame(self, data, url, action, message, width=1280, height=720, rect=None, ts=None, source="cdp"):
        if not data or not self.frames_dir:
            return
        try:
            self.frame_seq += 1
            seq = self.frame_seq
            fname = f"frame_{seq}.jpg"
            tmp = self.frames_dir / f".{fname}.tmp"
            tmp.write_bytes(data)
            os.replace(tmp, self.frames_dir / fname)
            clean_rect = None
            if isinstance(rect, dict):
                try:
                    rx = float(rect.get("x") or 0)
                    ry = float(rect.get("y") or 0)
                    rw = float(rect.get("width") or 0)
                    rh = float(rect.get("height") or 0)
                    if rw >= 2 and rh >= 2:
                        clean_rect = {"x": round(rx, 1), "y": round(ry, 1), "width": round(rw, 1), "height": round(rh, 1)}
                except Exception:
                    clean_rect = None
            stamp = time.time() if ts is None else ts
            self._last_frame_ts = stamp
            self._last_frame_jpeg = data
            self._last_frame_source = "cdp" if source in ("cdp", "reuse") else source
            self._last_frame_url = url or self._last_frame_url
            self._last_frame_size = (max(1, int(width or 1280)), max(1, int(height or 720)))
            self.emit(
                "frame",
                seq=seq,
                file=fname,
                url=url,
                action=str(action or ""),
                message=str(message or "")[:300],
                tsMs=int(stamp * 1000),
                width=self._last_frame_size[0],
                height=self._last_frame_size[1],
                rect=clean_rect,
            )
            if stamp - self._last_cleanup > 8.0:
                self._last_cleanup = stamp
                for old in self.frames_dir.glob("frame_*.jpg"):
                    m = re.match(r"frame_(\d+)\.jpg$", old.name)
                    if m and int(m.group(1)) <= seq - 16:
                        try:
                            old.unlink(missing_ok=True)
                        except Exception:
                            pass
        except Exception:
            pass

    def capture(self, page, action: str, message: str = "", force: bool = False, highlight_loc=None):
        """Update live action metadata and emit the newest CDP frame or a screenshot fallback."""
        if not self.frames_dir or page is None:
            return
        try:
            if page.is_closed():
                return
        except Exception:
            return
        now = time.time()
        if not force and now - self._last_action_ts < self.frame_min_interval:
            return
        self._last_action_ts = now
        rect = None
        if highlight_loc is not None:
            try:
                box = highlight_loc.first.bounding_box(timeout=250)
                if box and box.get("width", 0) >= 2 and box.get("height", 0) >= 2:
                    rect = {
                        "x": float(box.get("x") or 0),
                        "y": float(box.get("y") or 0),
                        "width": float(box.get("width") or 0),
                        "height": float(box.get("height") or 0),
                    }
            except Exception:
                rect = None
        url = ""
        try:
            url = str(page.url or "")
        except Exception:
            url = self._last_frame_url
        self._live_action = str(action or "")
        self._live_message = str(message or "")
        self._live_rect = rect
        self._ensure_screencast(page)
        if self._cdp is not None:
            try:
                page.wait_for_timeout(1)
            except Exception:
                pass
            before_seq = self.frame_seq
            self._drain_cdp(page)
            if self.frame_seq != before_seq:
                return
            if self._last_frame_source == "cdp" and self._last_frame_jpeg is not None:
                self._write_frame(
                    self._last_frame_jpeg,
                    url,
                    action,
                    message,
                    self._last_frame_size[0],
                    self._last_frame_size[1],
                    rect,
                    source="reuse",
                )
                return
        shot = None
        try:
            shot = page.screenshot(type="jpeg", quality=55, timeout=3000)
        except Exception:
            shot = None
        if not shot:
            return
        width, height = 1280, 720
        try:
            vs = page.viewport_size or {}
            width = int(vs.get("width") or 1280)
            height = int(vs.get("height") or 720)
        except Exception:
            pass
        self._write_frame(shot, url, action, message, width, height, rect, source="shot")

    def _pump_actions(self, page):
        if not self.dir:
            return
        try:
            files = sorted(self.dir.glob("preview_action_*.json"))[:20]
        except Exception:
            return
        for fp in files:
            try:
                raw = fp.read_text(encoding="utf-8")
            except Exception:
                continue
            try:
                fp.unlink(missing_ok=True)
            except Exception:
                pass
            try:
                act = json.loads(raw)
            except Exception:
                continue
            if not isinstance(act, dict):
                continue
            try:
                self._apply_action(page, act)
            except Exception:
                pass

    def _apply_action(self, page, act: dict):
        kind = str(act.get("action") or "").strip().lower()

        def num(key, default=0.0):
            try:
                v = float(act.get(key))
                if v != v or v in (float("inf"), float("-inf")):
                    return default
                return v
            except Exception:
                return default

        label = "预览交互"
        if kind == "click":
            button = str(act.get("button") or "left").lower()
            if button not in ("left", "right", "middle"):
                button = "left"
            page.mouse.click(num("x"), num("y"), button=button)
            label = "点击页面"
            try:
                page.wait_for_timeout(90)
                page.wait_for_load_state("domcontentloaded", timeout=1500)
            except Exception:
                pass
        elif kind == "drag":
            button = str(act.get("button") or "left").lower()
            if button not in ("left", "right", "middle"):
                button = "left"
            x1, y1 = num("x1"), num("y1")
            x2, y2 = num("x2"), num("y2")
            steps = int(max(2, min(40, num("steps", 12))))
            page.mouse.move(x1, y1)
            page.mouse.down(button=button)
            try:
                page.mouse.move(x2, y2, steps=steps)
                try:
                    page.wait_for_timeout(80)
                except Exception:
                    time.sleep(0.08)
            finally:
                page.mouse.up(button=button)
            label = "拖动页面"
            try:
                page.wait_for_timeout(80)
                page.wait_for_load_state("domcontentloaded", timeout=1500)
            except Exception:
                pass
        elif kind == "scroll":
            page.mouse.move(num("x"), num("y"))
            page.mouse.wheel(num("dx"), num("dy"))
            label = "滚动页面"
            try:
                page.wait_for_timeout(40)
            except Exception:
                time.sleep(0.04)
        elif kind == "key":
            key = str(act.get("key") or "")
            if not key:
                return
            page.keyboard.press(key)
            label = f"按键 {key}"
            try:
                page.wait_for_timeout(60)
            except Exception:
                time.sleep(0.06)
        elif kind == "text":
            text = str(act.get("text") or "")[:2000]
            if not text:
                return
            page.keyboard.insert_text(text)
            label = "输入文本"
            try:
                page.wait_for_timeout(60)
            except Exception:
                time.sleep(0.06)
        elif kind == "back":
            page.go_back(wait_until="domcontentloaded", timeout=6000)
            label = "后退"
        elif kind == "forward":
            page.go_forward(wait_until="domcontentloaded", timeout=6000)
            label = "前进"
        elif kind == "reload":
            page.reload(wait_until="domcontentloaded", timeout=10000)
            label = "刷新页面"
        else:
            return
        self._live_action = label
        self._live_message = "预览交互"
        self._live_rect = None
        self._drain_cdp(page)
        self.capture(page, label, "预览交互", force=True)

    def wait(self, page, ms: int, max_sec: float = 15.0):
        """Wait while keeping screencast frames flowing and processing preview actions."""
        if ms <= 0:
            return
        deadline = time.time() + min(max(0.0, float(max_sec)), ms / 1000.0)
        while True:
            if self.stop_requested():
                return
            if self.dir and (self.dir / "pause.flag").exists():
                if not self.wait_if_paused(page, "", "任务已暂停，等待恢复", manual=False):
                    return
            rem = deadline - time.time()
            if rem <= 0:
                break
            step = int(max(10, min(100, rem * 1000)))
            try:
                page.wait_for_timeout(step)
            except Exception:
                time.sleep(step / 1000.0)
            self.pump(page)

    def pace(self, page):
        total = self.delay_ms + (random.randint(0, self.jitter_ms) if self.jitter_ms > 0 else 0)
        if total > 0:
            self.wait(page, min(15000, total))

    def wait_if_paused(self, page, step_id: str, note: str, manual: bool = False, captcha_kind: str = "") -> bool:
        """Returns True if resumed, False if stopped or timed out."""
        if not self.dir:
            return True
        if self.stop_requested():
            return False
        if not manual and not (self.dir / "pause.flag").exists():
            return True
        cur_url = ""
        try:
            cur_url = str(page.url or "")
        except Exception:
            pass
        self.emit(
            "paused_needs_human" if manual else "paused",
            stepId=step_id,
            url=cur_url,
            note=note,
            captchaKind=(str(captcha_kind or "")[:32] if manual else ""),
        )
        self.capture(page, "等待人工确认" if manual else "任务已暂停", str(note or ""), force=True)
        deadline = time.time() + self.manual_pause_timeout_sec
        resume_file = self.dir / "resume.flag"
        pause_file = self.dir / "pause.flag"
        last_shot = time.time()
        while time.time() < deadline:
            if self.stop_requested():
                return False
            if resume_file.exists():
                for fp in (resume_file, pause_file):
                    try:
                        fp.unlink(missing_ok=True)
                    except Exception:
                        pass
                self.emit("resumed", stepId=step_id, message="收到恢复指令，继续执行采集流程")
                return True
            self.pump(page)
            if self._cdp is None and time.time() - last_shot >= 0.4:
                self.capture(page, "等待人工确认" if manual else "任务已暂停", str(note or ""), force=True)
                last_shot = time.time()
            try:
                page.wait_for_timeout(90)
            except Exception:
                time.sleep(0.09)
        self.stopped_by_user = True
        self.emit("log", level="warn", stepId=step_id, message="人工介入等待超时，已安全终止本次采集")
        return False


_CF_PROBE_JS = r"""
() => {
  const q = s => { try { return !!document.querySelector(s); } catch (e) { return false; } };
  let cfIframe = false;
  try {
    cfIframe = Array.from(document.querySelectorAll('iframe')).some(f =>
      /challenges\.cloudflare\.com|\/cdn-cgi\/challenge-platform/i.test(String(f.src || ''))
    );
  } catch (e) {}
  let text = '';
  try { text = ((document.body && document.body.innerText) || '').slice(0, 1400); } catch (e) {}
  return {
    title: String(document.title || ''),
    url: String(location.href || ''),
    text,
    challengeForm: q('#challenge-form, #challenge-running, #cf-challenge-running, #cf-please-wait, #challenge-stage, #challenge-error-title'),
    cfWidget: q('#cf-turnstile, .cf-turnstile, [name="cf-turnstile-response"], script[src*="challenges.cloudflare.com/turnstile"]'),
    cfIframe,
  };
}
"""

_CF_STRONG_RE = re.compile(
    r"just a moment|checking your browser|verify you are human|performing security verification|"
    r"attention required|please stand by|checking if the site connection is secure|"
    r"请稍候|正在验证|正在进行安全验证|验证您是真人|确认您是真人",
    re.I,
)
_CF_WEAK_RE = re.compile(r"人机验证|安全验证|完成安全验证|安全检查", re.I)


def _detect_cloudflare_challenge(page) -> str:
    """Return '' / 'turnstile' / 'interstitial' when the page is blocked by a CF challenge."""
    info = None
    for _ in range(2):
        try:
            info = page.evaluate(_CF_PROBE_JS) or {}
            break
        except Exception:
            try:
                page.wait_for_timeout(120)
            except Exception:
                pass
    if not isinstance(info, dict):
        return ""
    title = str(info.get("title") or "")
    text = str(info.get("text") or "")
    hay = f"{title}\n{text}"
    cf_ui = bool(info.get("cfIframe") or info.get("cfWidget") or info.get("challengeForm"))
    url = str(info.get("url") or "")
    if _CF_STRONG_RE.search(hay):
        return "turnstile" if (info.get("cfIframe") or info.get("cfWidget")) else "interstitial"
    if cf_ui and (_CF_WEAK_RE.search(hay) or "/cdn-cgi/challenge-platform" in url):
        return "turnstile" if (info.get("cfIframe") or info.get("cfWidget")) else "interstitial"
    return ""


def _find_cf_frame(page):
    try:
        for fr in page.frames:
            if "challenges.cloudflare.com" in str(fr.url or ""):
                return fr
    except Exception:
        pass
    return None


def _human_click(page, x: float, y: float):
    start_x = x - random.uniform(28, 70)
    start_y = y + random.uniform(18, 44)
    page.mouse.move(start_x, start_y)
    page.wait_for_timeout(random.randint(60, 140))
    for i in range(1, 4):
        nx = start_x + (x - start_x) * (i / 3) + random.uniform(-3, 3)
        ny = start_y + (y - start_y) * (i / 3) + random.uniform(-2, 2)
        page.mouse.move(nx, ny)
        page.wait_for_timeout(random.randint(35, 95))
    page.wait_for_timeout(random.randint(120, 260))
    page.mouse.click(x, y, delay=random.randint(45, 120))


def _click_cloudflare_control(page) -> bool:
    frame = _find_cf_frame(page)
    if frame is not None:
        for sel in ('input[type="checkbox"]', 'label', '[role="checkbox"]'):
            try:
                loc = frame.locator(sel).first
                if loc.count() > 0 and loc.is_visible():
                    box = loc.bounding_box()
                    if box and box.get("width", 0) > 0 and box.get("height", 0) > 0:
                        _human_click(page, box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
                        return True
            except Exception:
                continue

    selectors = (
        '#cf-turnstile iframe',
        'iframe[src*="challenges.cloudflare.com"]',
        '#cf-turnstile',
        '.cf-turnstile',
        '#challenge-stage',
    )
    for sel in selectors:
        try:
            loc = page.locator(sel).first
            if loc.count() <= 0 or not loc.is_visible():
                continue
            box = loc.bounding_box()
            if not box or box.get("width", 0) <= 0 or box.get("height", 0) <= 0:
                continue
            w, h = float(box["width"]), float(box["height"])
            px = float(box["x"]) + (28.0 if w >= 180 else w / 2)
            py = float(box["y"]) + (min(28.0, h / 2) if h >= 80 else h / 2)
            _human_click(page, px, py)
            return True
        except Exception:
            continue
    return False


def _wait_cloudflare_clear(page, timeout_ms: int = 10000, bridge=None) -> bool:
    deadline = time.time() + max(1.0, timeout_ms / 1000.0)
    while time.time() < deadline:
        if bridge is not None and bridge.stop_requested():
            return False
        if not _detect_cloudflare_challenge(page):
            return True
        try:
            page.wait_for_timeout(350)
        except Exception:
            time.sleep(0.35)
    return not _detect_cloudflare_challenge(page)


def _solve_cloudflare_challenge(page, kind: str, bridge=None, step_id: str = "", max_attempts: int = 3) -> bool:
    for attempt in range(1, max_attempts + 1):
        if bridge is not None and bridge.stop_requested():
            return False
        if _wait_cloudflare_clear(page, timeout_ms=6000, bridge=bridge):
            return True
        clicked = False
        for _ in range(2):
            try:
                clicked = _click_cloudflare_control(page)
            except Exception:
                clicked = False
            if clicked:
                break
            try:
                page.wait_for_timeout(700)
            except Exception:
                time.sleep(0.7)
            if not _detect_cloudflare_challenge(page):
                return True
        if bridge is not None and hasattr(bridge, "emit"):
            try:
                bridge.emit(
                    "log",
                    level="info",
                    stepId=step_id,
                    message=f"Cloudflare 自动处理第 {attempt}/{max_attempts} 次：{'已点击校验控件' if clicked else '等待自动验证'}",
                )
            except Exception:
                pass
        if _wait_cloudflare_clear(page, timeout_ms=9000 if clicked else 6000, bridge=bridge):
            try:
                page.wait_for_load_state("domcontentloaded", timeout=5000)
            except Exception:
                pass
            return True
        kind = _detect_cloudflare_challenge(page) or kind
    return not _detect_cloudflare_challenge(page)


def _execute_ast(page, dsl: dict, live: bool = False, skip_offset: int = 0, bridge: _ControlBridge | None = None, runtime_cfg: dict | None = None):
    rows = []
    seen_dedup = set()
    dedup_fields = list((dsl.get("settings") or {}).get("dedupFields") or [])
    logs = []
    checkpoint_events = []
    network_taps: dict[str, list] = {}
    dropped = 0
    duplicates = 0
    pages_visited = 0
    halted = False
    break_depth = 0
    skipped_items = 0
    pager_seen: set[str] | None = None
    solve_cloudflare = bool((runtime_cfg or {}).get("solve_cloudflare"))
    healed_logged: set[str] = set()
    throttle = (runtime_cfg or {}).get("throttle")
    throttle_floor = max(0.0, float((runtime_cfg or {}).get("throttle_floor") or 0.0))
    ckpt = (runtime_cfg or {}).get("checkpoint")
    checkpoint_enabled = bool(ckpt is not None and getattr(ckpt, "enabled", False))
    checkpoint_sig = str((runtime_cfg or {}).get("checkpoint_signature") or _flow_plan_signature(dsl))
    done_keys: set[str] = set()
    prior_count = 0
    checkpoint_resumed = False
    checkpoint_pending = False
    finished_by_control = False
    resume_page_credit = False

    def log_msg(msg: str, level: str = "info", step_id: str = ""):
        logs.append(msg)
        if bridge:
            bridge.emit("log", level=level, stepId=step_id, message=msg)

    if checkpoint_enabled and ckpt.exists():
        ckpt_data = ckpt.load()
        if ckpt_data and ckpt_data.get("version") == 1 and ckpt_data.get("planSignature") == checkpoint_sig:
            restored_done = {str(x) for x in (ckpt_data.get("doneKeys") or []) if x}
            counters = ckpt_data.get("counters") if isinstance(ckpt_data.get("counters"), dict) else {}
            restored_count = max(0, int(counters.get("count") or 0))
            if restored_done or restored_count > 0:
                done_keys.update(restored_done)
                prior_count = restored_count
                pages_visited = max(0, int(counters.get("pages") or 0))
                dropped = max(0, int(counters.get("dropped") or 0))
                duplicates = max(0, int(counters.get("duplicates") or 0))
                seen_dedup = {str(x) for x in (ckpt_data.get("seenDedup") or [])}
                skip_offset = 0
                checkpoint_resumed = True
                checkpoint_pending = True
                resume_page_credit = True
                log_msg(
                    f"已从队列断点恢复采集：完成 {len(done_keys)} 项，累计已采集 {prior_count} 条",
                    step_id="storage",
                )
        elif ckpt_data:
            ckpt.cleanup()
            log_msg("流程内容已变更，旧队列断点已失效，本次从起始页重新采集", level="info", step_id="storage")

    def _save_checkpoint(notify: bool = False) -> bool:
        nonlocal checkpoint_pending
        if not checkpoint_enabled:
            return False
        data = {
            "version": 1,
            "runtime": "playwright",
            "planSignature": checkpoint_sig,
            "savedAt": time.time(),
            "pending": [{"kind": "resume", "doneKeys": len(done_keys)}],
            "doneKeys": sorted(done_keys)[-80000:],
            "counters": {
                "count": prior_count + len(rows),
                "pages": pages_visited,
                "dropped": dropped,
                "duplicates": duplicates,
            },
            "seenDedup": sorted(seen_dedup)[-50000:],
        }
        ok = ckpt.save(data)
        if ok:
            checkpoint_pending = True
            if notify:
                log_msg(
                    f"已保存队列断点：完成 {len(done_keys)} 项，累计已采集 {prior_count + len(rows)} 条",
                    step_id="storage",
                )
        return ok

    def _maybe_periodic_checkpoint():
        if checkpoint_enabled and ckpt.should_save():
            _save_checkpoint(notify=False)

    def _cleanup_checkpoint():
        nonlocal checkpoint_pending
        if not checkpoint_enabled:
            return
        ckpt.cleanup()
        checkpoint_pending = False

    def throttle_wait(target_url: str = ""):
        if not (live and throttle is not None):
            return
        try:
            domain = (urlsplit(target_url or str(page.url or "")).netloc or "default").lower()
            delay = throttle.delay_for(domain, throttle_floor)
        except Exception:
            return
        if delay <= 0:
            return
        ms = int(min(delay, 30.0) * 1000)
        if ms <= 0:
            return
        if bridge:
            bridge.wait(page, ms, max_sec=30.0)
        else:
            time.sleep(ms / 1000.0)

    def count_page_visit():
        nonlocal pages_visited, resume_page_credit
        if resume_page_credit:
            resume_page_credit = False
        else:
            pages_visited += 1

    def ensure_challenge_cleared(target_page, step_id: str = "") -> bool:
        if not live:
            return True
        try:
            kind = _detect_cloudflare_challenge(target_page)
        except Exception:
            kind = ""
        if not kind:
            return True
        log_msg(f"检测到 Cloudflare 人机校验（{kind}）", level="warn", step_id=step_id)
        if solve_cloudflare:
            if _solve_cloudflare_challenge(target_page, kind, bridge=bridge, step_id=step_id):
                log_msg("Cloudflare 校验已自动通过", step_id=step_id)
                if bridge:
                    bridge.capture(target_page, "已通过人机校验", "Cloudflare", force=False)
                return True
        if bridge:
            return bridge.wait_if_paused(
                target_page,
                step_id,
                "检测到 Cloudflare 人机校验，自动处理未通过，请在浏览器完成后点击「继续采集」",
                manual=True,
                captcha_kind=kind,
            )
        return False

    def emit_cp(kind: str, action_id: str, message: str):
        if len(checkpoint_events) < 200:
            checkpoint_events.append(
                {
                    "kind": kind,
                    "actionId": action_id,
                    "message": message,
                    "timestampMs": int(datetime.datetime.now().timestamp() * 1000),
                }
            )
        if bridge:
            cur_url = ""
            try:
                cur_url = str(page.url or "")
            except Exception:
                pass
            bridge.emit(
                "progress",
                stepId=action_id,
                pages=max(1, pages_visited),
                rows=prior_count + len(rows),
                url=cur_url,
                message=message,
            )

    def _resolve_node_locator(loc_cfg: dict, scope_loc=None):
        if not isinstance(loc_cfg, dict):
            return None
        frame_root = _resolve_frame_root(page, loc_cfg)
        base_root = scope_loc if (scope_loc is not None and frame_root is page) else frame_root
        pw_sel = _to_pw_selector(str(loc_cfg.get("kind") or "css"), str(loc_cfg.get("value") or ""))
        if pw_sel:
            cand = base_root.locator(pw_sel)
            if cand.count() > 0:
                return cand
        if loc_cfg.get("semantic"):
            sem = _build_semantic_locator(base_root, loc_cfg.get("semantic") or {})
            if sem is not None and sem.count() > 0:
                return sem
        return base_root.locator(pw_sel) if pw_sel else None

    def _locator_disabled(loc) -> bool:
        if loc is None:
            return False
        try:
            if loc.count() <= 0:
                return False
            return bool(loc.first.evaluate("""el => {
              const nodes = [el];
              const clickable = el.closest && el.closest('a,button,[role="button"]');
              if (clickable) nodes.push(clickable);
              const item = el.closest && el.closest('li');
              if (item) nodes.push(item);
              return nodes.some(n => {
                if (!n) return false;
                if (n.disabled === true) return true;
                if (String(n.getAttribute('aria-disabled') || '').toLowerCase() === 'true') return true;
                const cls = typeof n.className === 'string' ? n.className : (n.getAttribute('class') || '');
                return /(^|[-_\\s])(disabled|is-disabled|next-disabled)([-_\\s]|$)/i.test(cls);
              });
            }"""))
        except Exception:
            return False

    def _resolve_pager_locator(loc_cfg: dict, smart_pager: bool, seen: set[str] | None):
        stored = None
        if isinstance(loc_cfg, dict) and str(loc_cfg.get("value") or "").strip():
            stored = _resolve_node_locator(loc_cfg, None)
            if stored is not None:
                try:
                    if stored.count() <= 0 or not stored.first.is_visible() or _locator_disabled(stored):
                        stored = None
                except Exception:
                    stored = None
        if not smart_pager:
            return stored
        smart_loc = _smart_next_locator(page, stored, seen)
        if smart_loc is not None:
            return smart_loc
        return stored

    trace_stack: list[dict] = []

    def _trace_begin(node: dict, cur_page) -> dict:
        node_id = str(node.get("id") or "")
        step_type = str(node.get("type") or "")
        label = str(node.get("name") or step_type or "步骤")
        url = ""
        try:
            url = str(cur_page.url or "") if cur_page is not None else ""
        except Exception:
            url = ""
        now = time.time()
        counter = int(getattr(_trace_begin, "counter", 0)) + 1
        _trace_begin.counter = counter
        tr = {
            "traceId": counter,
            "nodeId": node_id,
            "label": label,
            "stepType": step_type,
            "startedT": now,
            "pageUrl": url,
            "output": {},
            "done": False,
        }
        trace_stack.append(tr)
        if bridge:
            bridge.emit(
                "step_start",
                traceId=tr["traceId"],
                nodeId=node_id,
                label=label,
                stepType=step_type,
                pageUrl=url,
                tsMs=int(now * 1000),
            )
        return tr

    def _summarize_row(row: dict) -> dict:
        out: dict = {}
        if not isinstance(row, dict):
            return out
        for k, v in list(row.items())[:20]:
            s = "" if v is None else str(v)
            out[str(k)[:60]] = s[:160] + ("…" if len(s) > 160 else "")
        return out

    def _trace_meta(updates: dict):
        if not trace_stack:
            return
        top = trace_stack[-1]
        if isinstance(top.get("output"), dict):
            top["output"].update(updates)

    def _trace_finish(trace: dict | None, status: str = "success"):
        if not trace or trace.get("done"):
            return
        trace["done"] = True
        try:
            trace_stack.remove(trace)
        except ValueError:
            pass
        duration_ms = max(0, int((time.time() - float(trace.get("startedT") or time.time())) * 1000))
        out = trace.get("output") if isinstance(trace.get("output"), dict) else {}
        if bridge:
            bridge.emit(
                "step_end",
                traceId=trace["traceId"],
                nodeId=trace.get("nodeId") or "",
                label=trace.get("label") or "",
                stepType=trace.get("stepType") or "",
                status=status,
                durationMs=duration_ms,
                pageUrl=trace.get("pageUrl") or "",
                output=out,
                tsMs=int(time.time() * 1000),
            )

    def run_nodes(nodes: list, scope_loc=None, loop_text: str = "", active_page=None, path_key: str = "", track_extracts: bool = True):
        nonlocal dropped, duplicates, pages_visited, halted, break_depth, skipped_items, pager_seen, finished_by_control, resume_page_credit
        cur_page = active_page or page
        local_trace = None
        for node in nodes or []:
            if local_trace is not None:
                _trace_finish(local_trace, "success")
                local_trace = None
            if halted or break_depth > 0:
                return
            if bridge:
                if bridge.stop_requested():
                    halted = True
                    return
                bridge.pump(cur_page)
                if not bridge.wait_if_paused(cur_page, str(node.get("id") or ""), "任务已暂停，等待恢复", manual=False):
                    halted = True
                    return
            local_trace = _trace_begin(node, cur_page)
            kind = node.get("type")
            if kind == "navigate":
                field_key = str(node.get("loopUrlField") or "")
                from_field = rows[-1].get(field_key, "") if (node.get("useLoopUrl") and field_key and rows) else ""
                target_url = from_field or (loop_text if (node.get("useLoopUrl") and loop_text) else str(node.get("url") or ""))
                if live and target_url:
                    throttle_wait(target_url)
                    wait_sec = float(node.get("waitBeforeSec") or 0)
                    if wait_sec > 0:
                        if bridge:
                            bridge.wait(cur_page, int(min(10.0, wait_sec) * 1000))
                        else:
                            cur_page.wait_for_timeout(int(min(10.0, wait_sec) * 1000))
                    timeout_ms = int(min(60, max(5, int(node.get("timeoutSec") or 25))) * 1000)
                    if node.get("useLoopUrl") and node.get("openInNewTab"):
                        sub_page = cur_page.context.new_page()
                        try:
                            sub_page.goto(target_url, wait_until="domcontentloaded", timeout=timeout_ms)
                            if not ensure_challenge_cleared(sub_page, str(node.get("id") or "")):
                                halted = True
                                _trace_finish(local_trace, "stopped")
                                local_trace = None
                                return
                            count_page_visit()
                            emit_cp("navigate", str(node.get("id") or ""), f"打开详情页：{target_url}")
                            if bridge:
                                bridge.capture(sub_page, "打开详情页", target_url, force=True)
                            _trace_meta({"url": target_url, "newTab": True})
                            _trace_finish(local_trace, "success")
                            local_trace = None
                            run_nodes(node.get("children") or [], None, target_url, active_page=sub_page, path_key=path_key, track_extracts=track_extracts)
                        except Exception as sub_err:
                            log_msg(f"详情页不可达 ({target_url})：{sub_err}", level="warn", step_id=str(node.get("id") or ""))
                            _trace_meta({"url": target_url, "error": str(sub_err)[:200]})
                            _trace_finish(local_trace, "error")
                            local_trace = None
                        finally:
                            if bridge:
                                bridge.detach_screencast(sub_page)
                            sub_page.close()
                        continue
                    cur_page.goto(target_url, wait_until="domcontentloaded", timeout=timeout_ms)
                    if not ensure_challenge_cleared(cur_page, str(node.get("id") or "")):
                        halted = True
                        _trace_finish(local_trace, "stopped")
                        local_trace = None
                        return
                    count_page_visit()
                    emit_cp("navigate", str(node.get("id") or ""), f"已加载网页：{target_url}")
                    if bridge:
                        bridge.capture(cur_page, "打开页面", target_url, force=True)
                        bridge.pace(cur_page)
                    _trace_meta({"url": target_url})
                _trace_finish(local_trace, "success")
                local_trace = None
                run_nodes(node.get("children") or [], None, target_url or loop_text, active_page=cur_page, path_key=path_key, track_extracts=track_extracts)
                continue
            elif kind == "loop":
                lt = node.get("loopType")
                max_iter = max(1, int(node.get("maxIterations") or 50))
                if lt == "VariableItemList":
                    loc_cfg = node.get("locator") or {}
                    items = _resolve_node_locator(loc_cfg, None)
                    if items is None:
                        continue
                    total = min(items.count(), max_iter)
                    start_idx = min(total, max(0, int(skip_offset) - skipped_items))
                    skipped_items += start_idx
                    emit_cp("loop-initialized", str(node.get("id") or ""), f"列表匹配 {total} 项，断点偏移跳过 {start_idx} 项")
                    logs.append(f"循环列表「{node.get('name')}」匹配 {total} 项（起始下标 {start_idx}）")
                    node_id = str(node.get("id") or "")
                    for idx in range(start_idx, total):
                        if halted:
                            _trace_finish(local_trace, "stopped")
                            local_trace = None
                            return
                        if break_depth > 0:
                            _trace_finish(local_trace, "success")
                            local_trace = None
                            break_depth -= 1
                            return
                        item_key = _stable_key(f"{path_key}/{node_id}@item:{idx}")
                        if item_key in done_keys:
                            continue
                        emit_cp("loop-advanced", node_id, f"推进至第 {idx + 1}/{total} 项")
                        run_nodes(node.get("children") or [], items.nth(idx), loop_text, path_key=item_key, track_extracts=False)
                        if not halted and break_depth == 0:
                            done_keys.add(item_key)
                            _maybe_periodic_checkpoint()
                elif lt == "FixedItem":
                    loc_cfg = node.get("locator") or {}
                    smart_pager = str(node.get("paginationMode") or "") == "smart"
                    limit = None if smart_pager else max_iter
                    prev_pager_seen = pager_seen
                    pager_seen = {str(page.url or "")}
                    try:
                        page_idx = 0
                        while limit is None or page_idx < limit:
                            if halted:
                                _trace_finish(local_trace, "stopped")
                                local_trace = None
                                return
                            if break_depth > 0:
                                _trace_finish(local_trace, "success")
                                local_trace = None
                                break_depth -= 1
                                return
                            before_url = str(page.url or "")
                            before_sig = _page_signature(page)
                            if bridge and page_idx > 0:
                                bridge.capture(cur_page, "开始采集新页", f"第 {page_idx + 1} 页", force=False)
                            pager_loc = _resolve_pager_locator(loc_cfg, smart_pager, pager_seen)
                            pager_el = pager_loc.first if (pager_loc is not None and pager_loc.count() > 0) else None
                            if smart_pager and pager_el is None:
                                log_msg("智能翻页：未找到可用的下一页按钮，已到最后一页")
                            if page_idx > 0:
                                pages_visited += 1
                            page_node_id = str(node.get("id") or "")
                            page_path_key = _stable_key(f"{path_key}/{page_node_id}@page:{page_idx}")
                            children = _pager_children_for_smart(node.get("children") or [], loc_cfg, smart_pager)
                            run_nodes(children, pager_el, loop_text, path_key=page_path_key, track_extracts=track_extracts)
                            if halted:
                                _trace_finish(local_trace, "stopped")
                                local_trace = None
                                return
                            if bridge:
                                bridge.capture(cur_page, "翻页检查", f"已处理第 {page_idx + 1} 页 · 累计 {prior_count + len(rows)} 条", force=False)
                            after_url = str(page.url or "")
                            after_sig = _page_signature(page)
                            if not live:
                                break
                            if smart_pager:
                                if pager_el is None:
                                    break
                                if after_url == before_url and after_sig == before_sig:
                                    changed = False
                                    deadline = time.time() + 2.5
                                    while time.time() < deadline:
                                        if bridge:
                                            bridge.wait(cur_page, 180)
                                        else:
                                            page.wait_for_timeout(180)
                                        if str(page.url or "") != before_url or _page_signature(page) != before_sig:
                                            changed = True
                                            break
                                    if not changed:
                                        break
                                    if bridge:
                                        bridge.capture(cur_page, "智能翻页", "检测到页面已更新", force=True)
                                    after_url = str(page.url or "")
                                    after_sig = _page_signature(page)
                                if after_url != before_url and after_url in pager_seen:
                                    break
                                pager_seen.add(after_url)
                            elif after_url == before_url and after_sig == before_sig:
                                break
                            page_idx += 1
                            _trace_meta({"pages": page_idx, "rows": prior_count + len(rows)})
                            if not halted and break_depth == 0:
                                _maybe_periodic_checkpoint()
                    finally:
                        pager_seen = prev_pager_seen
                elif lt == "URLList":
                    node_id = str(node.get("id") or "")
                    for idx, u in enumerate(list(node.get("items") or [])[:max_iter]):
                        if halted:
                            _trace_finish(local_trace, "stopped")
                            local_trace = None
                            return
                        if break_depth > 0:
                            _trace_finish(local_trace, "success")
                            local_trace = None
                            break_depth -= 1
                            return
                        url_key = _stable_key(f"{path_key}/{node_id}@url:{idx}:{u}")
                        if url_key in done_keys:
                            continue
                        if live and u:
                            throttle_wait(str(u))
                            page.goto(str(u), wait_until="domcontentloaded")
                            if not ensure_challenge_cleared(page, str(node.get("id") or "")):
                                halted = True
                                _trace_finish(local_trace, "stopped")
                                local_trace = None
                                return
                        run_nodes(node.get("children") or [], None, str(u), path_key=url_key, track_extracts=False)
                        if not halted and break_depth == 0:
                            done_keys.add(url_key)
                            _maybe_periodic_checkpoint()
                elif lt == "TextList":
                    node_id = str(node.get("id") or "")
                    for idx, txt in enumerate(list(node.get("items") or [])[:max_iter]):
                        if halted:
                            _trace_finish(local_trace, "stopped")
                            local_trace = None
                            return
                        if break_depth > 0:
                            _trace_finish(local_trace, "success")
                            local_trace = None
                            break_depth -= 1
                            return
                        text_key = _stable_key(f"{path_key}/{node_id}@text:{idx}")
                        if text_key in done_keys:
                            continue
                        run_nodes(node.get("children") or [], scope_loc, str(txt), path_key=text_key, track_extracts=False)
                        if not halted and break_depth == 0:
                            done_keys.add(text_key)
                            _maybe_periodic_checkpoint()
                elif lt == "ScrollWeb":
                    prev_height = -1
                    unchanged = 0
                    sc = min(20, int(node.get("scrollCount") or 2))
                    interval_ms = min(4000, max(150, int(node.get("intervalMs") or 700)))
                    mode = str(node.get("scrollMode") or "bottom")
                    for s_idx in range(sc):
                        if mode == "screen":
                            page.evaluate("window.scrollBy(0, window.innerHeight || 800)")
                        else:
                            page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
                        if bridge:
                            bridge.wait(cur_page, interval_ms)
                        else:
                            page.wait_for_timeout(interval_ms)
                        cur_height = page.evaluate("() => (document.body && document.body.scrollHeight) || 0")
                        if bridge:
                            bridge.capture(cur_page, "滚动加载", f"第 {s_idx + 1}/{sc} 次滚动", force=False)
                        if cur_height == prev_height:
                            unchanged += 1
                            if node.get("stopWhenUnchanged") and unchanged >= 2:
                                break
                        else:
                            unchanged = 0
                        prev_height = cur_height
                    logs.append(f"滚动加载「{node.get('name')}」完成")
                    run_nodes(node.get("children") or [], scope_loc, loop_text, path_key=path_key, track_extracts=track_extracts)
                else:
                    run_nodes(node.get("children") or [], scope_loc, loop_text, path_key=path_key, track_extracts=track_extracts)
            elif kind == "click":
                target = scope_loc if node.get("useLoopItem") else _resolve_node_locator(node.get("locator") or {}, None)
                if target is not None and target.count() > 0:
                    try:
                        first_btn = target.first
                        if _locator_disabled(target):
                            log_msg(f"点击步骤「{node.get('name')}」目标已禁用，已到最后一页")
                            continue
                        href = ""
                        try:
                            href = first_btn.get_attribute("href") or ""
                        except Exception:
                            href = ""
                        if pager_seen is not None and href and not re.match(r"^\s*(#|javascript:|data:|vbscript:)", href, re.I):
                            try:
                                next_url = urljoin(str(page.url or ""), href)
                                if next_url in pager_seen:
                                    log_msg(f"点击步骤「{node.get('name')}」下一页地址已访问过，已到最后一页")
                                    continue
                            except Exception:
                                pass
                        if live:
                            throttle_wait(str(page.url or ""))
                            if bridge:
                                bridge.capture(page, "点击元素", f"「{node.get('name')}」", force=False, highlight_loc=first_btn)
                            first_btn.click(timeout=5000)
                            if node.get("ajaxLoad"):
                                wait_ms = min(10000, max(300, int(float(node.get("ajaxTimeoutSec") or 1.5) * 1000)))
                                if bridge:
                                    bridge.wait(cur_page, wait_ms)
                                else:
                                    page.wait_for_timeout(wait_ms)
                            else:
                                page.wait_for_load_state("domcontentloaded", timeout=8000)
                            if not ensure_challenge_cleared(cur_page, str(node.get("id") or "")):
                                halted = True
                                _trace_finish(local_trace, "stopped")
                                local_trace = None
                                return
                            emit_cp("click-stable", str(node.get("id") or ""), f"点击步骤「{node.get('name')}」完成")
                            if bridge:
                                bridge.capture(cur_page, "点击完成", f"「{node.get('name')}」", force=True)
                    except Exception as exc:
                        logs.append(f"点击步骤「{node.get('name')}」未触发跳转：{exc}")
            elif kind == "enter_text":
                loc = _resolve_node_locator(node.get("locator") or {}, scope_loc)
                if loc is not None and loc.count() > 0:
                    txt_val = loop_text if (node.get("useLoopText") and loop_text) else str(node.get("text") or "")
                    loc.first.fill(txt_val)
                    if node.get("pressEnter"):
                        loc.first.press("Enter")
                        if live:
                            if bridge:
                                bridge.wait(cur_page, 600)
                            else:
                                page.wait_for_timeout(600)
            elif kind == "mouse_over":
                loc = _resolve_node_locator(node.get("locator") or {}, scope_loc)
                if loc is not None and loc.count() > 0:
                    loc.first.hover()
            elif kind == "switch_combo":
                loc = _resolve_node_locator(node.get("locator") or {}, scope_loc)
                if loc is not None and loc.count() > 0:
                    loc.first.select_option(str(node.get("optionValue") or ""))
            elif kind == "back_page":
                if live:
                    page.go_back(wait_until="domcontentloaded")
            elif kind == "condition":
                for br in node.get("branches") or []:
                    bmode = str(br.get("mode") or "always")
                    matched = False
                    if bmode == "always":
                        matched = True
                    elif bmode in ("has_element", "not_has_element"):
                        bloc = _resolve_node_locator(br.get("locator") or {}, scope_loc)
                        exists = bloc is not None and bloc.count() > 0
                        matched = exists if bmode == "has_element" else (not exists)
                    elif bmode in ("contains_text", "not_contains_text"):
                        needle = str(br.get("text") or "")
                        body_txt = page.evaluate("() => (document.body && document.body.innerText) || ''")
                        has_txt = needle in body_txt
                        matched = has_txt if bmode == "contains_text" else (not has_txt)
                    if matched:
                        run_nodes(br.get("children") or [], scope_loc, loop_text, path_key=path_key, track_extracts=track_extracts)
                        break
            elif kind == "extract_data":
                extract_node_id = str(node.get("id") or "")
                extract_key = _stable_key(f"{path_key}/{extract_node_id}@extract")
                if track_extracts and extract_key in done_keys:
                    continue

                def _mark_extract_done():
                    if track_extracts:
                        _mark_extract_done()

                row = {}
                skip_row = False
                for f in node.get("fields") or []:
                    fname = str(f.get("name") or "")
                    heal_sink: list = []
                    try:
                        raw_val = _resolve_field(cur_page, scope_loc if node.get("useLoopItem", True) else None, f, heal_sink=heal_sink)
                    except LookupError:
                        if f.get("allowSkip"):
                            skip_row = True
                            break
                        raw_val = str(f.get("defaultValue") or "") if f.get("allowDefault") else ""
                    for he in heal_sink:
                        heal_key = f"{he.get('fieldId', '')}|{fname}|{he.get('oldSelector', '')}"
                        if heal_key in healed_logged:
                            continue
                        healed_logged.add(heal_key)
                        heal_msg = f"字段「{fname}」原选择器失效，已按指纹自愈（相似度 {float(he.get('score') or 0):.2f}）"
                        log_msg(heal_msg, level="warn", step_id=str(node.get("id") or ""))
                        if bridge:
                            bridge.emit("healed", stepId=str(node.get("id") or ""), message=heal_msg, fields=[he])
                        _trace_meta({"healedFields": [he]})
                    if f.get("allowSkip") and raw_val == "":
                        skip_row = True
                        break
                    row[fname] = _apply_cleaners(raw_val, f.get("cleaners") or [])
                if skip_row:
                    _mark_extract_done()
                    continue
                action, loop_lvl, trg_name = _eval_triggers(node.get("triggers") or [], row)
                if action == "NotSave":
                    dropped += 1
                    _mark_extract_done()
                    logs.append(f"触发器「{trg_name}」丢弃本条数据")
                    continue
                if action == "BreakLoop":
                    break_depth = loop_lvl + 1
                    _mark_extract_done()
                    logs.append(f"触发器「{trg_name}」跳出循环")
                    _trace_meta({"breakLoop": True, "trigger": trg_name[:80]})
                    _trace_finish(local_trace, "success")
                    local_trace = None
                    return
                if action == "EndWorkflow":
                    halted = True
                    finished_by_control = True
                    _mark_extract_done()
                    logs.append(f"触发器「{trg_name}」终止工作流")
                    _trace_meta({"endWorkflow": True, "trigger": trg_name[:80]})
                    _trace_finish(local_trace, "success")
                    local_trace = None
                    return
                if node.get("mergeWithParentRow") and rows:
                    rows[-1].update(row)
                    _mark_extract_done()
                    emit_cp("extract-completed", str(node.get("id") or ""), f"已合并第 {prior_count + len(rows)} 条详情页字段")
                    continue
                if dedup_fields:
                    key = json.dumps([row.get(k, "") for k in dedup_fields], ensure_ascii=False)
                    if key in seen_dedup:
                        duplicates += 1
                        _mark_extract_done()
                        continue
                    seen_dedup.add(key)
                rows.append(row)
                _mark_extract_done()
                if bridge:
                    bridge.write_row(row)
                _trace_meta({"rowIndex": prior_count + len(rows), "fields": _summarize_row(row)})
                emit_cp("extract-completed", str(node.get("id") or ""), f"已提取第 {prior_count + len(rows)} 条记录")
                if bridge:
                    bridge.capture(
                        cur_page,
                        "提取数据",
                        f"第 {prior_count + len(rows)} 条",
                        force=False,
                        highlight_loc=scope_loc if node.get("useLoopItem", True) else None,
                    )
                _maybe_periodic_checkpoint()
            elif kind == "network_tap":
                tap_name = str(node.get("tapName") or "").strip()
                url_pat = str(node.get("urlPattern") or "").strip()
                want_method = str(node.get("method") or "ANY").upper()
                if tap_name and url_pat:
                    bucket = network_taps.setdefault(tap_name, [])

                    def _make_on_res(b_ref, pat: str, m_filter: str):
                        def _on_res(response):
                            try:
                                if m_filter != "ANY" and response.request.method.upper() != m_filter:
                                    return
                                if pat not in response.url:
                                    return
                                if response.status < 200 or response.status >= 300:
                                    return
                                data = response.json()
                                if len(b_ref) < 200:
                                    b_ref.append(data)
                            except Exception:
                                pass
                        return _on_res

                    page.on("response", _make_on_res(bucket, url_pat, want_method))
                    logs.append(f"已挂载实时接口旁路嗅探「{tap_name}」（匹配 {url_pat}）")
            elif kind == "extract_api_tap":
                api_node_id = str(node.get("id") or "")
                api_key = _stable_key(f"{path_key}/{api_node_id}@apiTap")
                if api_key in done_keys:
                    continue
                tap_name = str(node.get("tapName") or "").strip()
                consume_mode = str(node.get("consumeMode") or "all")
                items_path = str(node.get("itemsPath") or "")
                captured = list(network_taps.get(tap_name) or [])
                if consume_mode == "latest" and captured:
                    captured = [captured[-1]]
                elif consume_mode == "drain" and tap_name in network_taps:
                    network_taps[tap_name] = []
                f_defs = list(node.get("fields") or [])
                tap_extracted = 0
                for payload in captured:
                    arr = _query_json_path(payload, items_path) if items_path else payload
                    items = arr if isinstance(arr, list) else ([arr] if isinstance(arr, dict) else [])
                    for item in items:
                        if not isinstance(item, dict):
                            continue
                        row = {}
                        for fm in f_defs:
                            fname = str(fm.get("name") or "")
                            raw_v = _query_json_path(item, str(fm.get("jsonPath") or ""))
                            if raw_v is None:
                                s_val = ""
                            elif isinstance(raw_v, list):
                                s_val = ", ".join(str(x) for x in raw_v)
                            elif isinstance(raw_v, dict):
                                s_val = json.dumps(raw_v, ensure_ascii=False)
                            else:
                                s_val = str(raw_v)
                            row[fname] = _apply_cleaners(s_val, fm.get("cleaners") or [])
                        if dedup_fields:
                            key = json.dumps([row.get(k, "") for k in dedup_fields], ensure_ascii=False)
                            if key in seen_dedup:
                                duplicates += 1
                                continue
                            seen_dedup.add(key)
                        rows.append(row)
                        if bridge:
                            bridge.write_row(row)
                        tap_extracted += 1
                log_msg(f"接口旁路「{tap_name}」直提 {tap_extracted} 条 JSON 记录", step_id=str(node.get("id") or ""))
                emit_cp("extract-completed", str(node.get("id") or ""), f"API 旁路直提 {tap_extracted} 条记录")
                done_keys.add(api_key)
                _maybe_periodic_checkpoint()
            elif kind == "dismiss_overlay":
                for cs in (node.get("closeSelectors") or [])[:8]:
                    sel = str(cs or "").strip()
                    if not sel or any(k in sel.lower() for k in ("captcha", "turnstile", "hcaptcha", "recaptcha", "geetest")):
                        continue
                    try:
                        btn = page.locator(_to_pw_selector("css", sel)).first
                        if btn.count() > 0 and btn.is_visible():
                            btn.click(timeout=800)
                            log_msg(f"已关闭遮罩弹窗按钮：{sel}", step_id=str(node.get("id") or ""))
                            break
                    except Exception:
                        continue
            elif kind == "manual_pause":
                if live:
                    node_id = str(node.get("id") or "")
                    note = str(node.get("note") or "检测到登录或人机校验暂停点，请在浏览器完成后点击「继续采集」")
                    captcha_kind = str(node.get("captchaKind") or "")
                    auto_solved = False
                    if solve_cloudflare:
                        try:
                            challenge_kind = _detect_cloudflare_challenge(cur_page)
                        except Exception:
                            challenge_kind = ""
                        if challenge_kind:
                            log_msg(f"检测到 Cloudflare 人机校验（{challenge_kind}），开始自动处理", level="warn", step_id=node_id)
                            if _solve_cloudflare_challenge(cur_page, challenge_kind, bridge=bridge, step_id=node_id):
                                auto_solved = True
                                log_msg("Cloudflare 人机校验已自动通过，跳过人工暂停", step_id=node_id)
                    if auto_solved:
                        _trace_meta({"note": note[:200], "autoSolved": True})
                    else:
                        log_msg(f"人工介入暂停：{note}", level="warn", step_id=node_id)
                        if bridge:
                            if not bridge.wait_if_paused(
                                cur_page,
                                node_id,
                                note,
                                manual=True,
                                captcha_kind=captcha_kind,
                            ):
                                halted = True
                                _trace_meta({"note": note[:200], "aborted": True})
                                _trace_finish(local_trace, "stopped")
                                local_trace = None
                                return
                        _trace_meta({
                            "note": note[:200],
                            "resumed": True,
                            **({"captchaKind": captcha_kind} if captcha_kind.strip() else {}),
                        })
            elif kind == "break_loop":
                break_depth = 1
                _trace_meta({"breakLoop": True})
                _trace_finish(local_trace, "success")
                local_trace = None
                return
            elif kind == "complete":
                halted = True
                finished_by_control = True
                _trace_meta({"completed": True})
                _trace_finish(local_trace, "success")
                local_trace = None
                return

        if local_trace is not None:
            _trace_finish(local_trace, "success")
            local_trace = None

    if live and not ensure_challenge_cleared(page, str(dsl["root"].get("id") or "")):
        halted = True
    try:
        if not halted:
            run_nodes([dsl["root"]], None)
    except Exception:
        if checkpoint_enabled and (done_keys or rows or prior_count > 0):
            _save_checkpoint(notify=False)
        raise
    total_count = prior_count + len(rows)
    final_status = "stopped" if (bridge and bridge.stopped_by_user) else "completed"
    stopped_by_user = bool(bridge and bridge.stopped_by_user)
    if checkpoint_enabled:
        if finished_by_control or (not halted and not stopped_by_user):
            _cleanup_checkpoint()
        elif done_keys or rows or prior_count > 0 or halted:
            _save_checkpoint(notify=True)
    checkpoint_state = {
        "enabled": bool(checkpoint_enabled),
        "resumed": bool(checkpoint_resumed),
        "pending": bool(checkpoint_pending),
        "doneKeys": len(done_keys),
    }
    emit_cp("workflow-completed", str(dsl["root"].get("id") or ""), f"运行结束，累计产出 {total_count} 条")
    if bridge:
        bridge.capture(page, "采集结束", f"累计 {total_count} 条 · 共 {max(1, pages_visited)} 页", force=True)
    return {
        "ok": True,
        "status": final_status,
        "runtime": "playwright",
        "count": total_count,
        "pages": max(1, pages_visited),
        "rows": rows[:50],
        "dropped": dropped,
        "duplicates": duplicates,
        "logs": logs[:100],
        "checkpointEvents": checkpoint_events,
        "checkpointState": checkpoint_state,
    }


def dry_run(dsl_path: str, sample_path: str, skip_offset: int = 0):
    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:
        raise RuntimeError(f"Playwright 未安装，无法执行离线试跑：{exc}")

    with open(dsl_path, "r", encoding="utf-8") as f:
        dsl = json.load(f)
    with open(sample_path, "r", encoding="utf-8") as f:
        sample_html = f.read()

    with sync_playwright() as p:
        browser = _launch_browser(p, headless=True)
        try:
            context = browser.new_context()
            context.route("**/*", lambda route: route.abort())
            page = context.new_page()
            page.set_content(sample_html, wait_until="domcontentloaded")
            result = _execute_ast(page, dsl, live=False, skip_offset=skip_offset)
        finally:
            browser.close()
    print(json.dumps(result, ensure_ascii=False))


def _has_manual_pause(node: dict) -> bool:
    if node.get("type") == "manual_pause":
        return True
    for ch in node.get("children") or []:
        if _has_manual_pause(ch):
            return True
    for br in node.get("branches") or []:
        for ch in br.get("children") or []:
            if _has_manual_pause(ch):
                return True
    return False


def live_run(dsl_path: str, runtime_opts_path: str = "", control_dir: str = ""):
    with open(dsl_path, "r", encoding="utf-8") as f:
        dsl = json.load(f)
    rt = {}
    if runtime_opts_path and os.path.isfile(runtime_opts_path):
        with open(runtime_opts_path, "r", encoding="utf-8") as rf:
            rt = json.load(rf) or {}

    bridge = _ControlBridge(
        control_dir=control_dir,
        manual_pause_timeout_sec=int(rt.get("manualPauseTimeoutSec") or 1800),
        delay_ms=int(rt.get("delayMs") or 0),
        jitter_ms=int(rt.get("jitterMs") or 0),
        capture_frames=bool(rt.get("livePreview")),
    )

    if rt.get("headless") is not None:
        headless = bool(rt.get("headless"))
    else:
        headless = not _has_manual_pause(dsl["root"])

    def _rt_bool(key: str, default: bool) -> bool:
        value = rt.get(key)
        return default if value is None else bool(value)

    stealth = _rt_bool("stealthMode", True)
    cf_flag = rt.get("solveCloudflare")
    if cf_flag is None:
        cf_flag = rt.get("detectCloudflare")
    solve_cloudflare = True if cf_flag is None else bool(cf_flag)
    real_chrome = _rt_bool("realChrome", False)
    hide_canvas = _rt_bool("hideCanvas", True)
    block_webrtc = _rt_bool("blockWebrtc", True)
    dns_over_https = _rt_bool("dnsOverHttps", False)
    profile_dir = str(rt.get("stealthProfileDir") or "").strip()

    ctx_base: dict = {}
    ua = str(rt.get("userAgent") or "").strip()
    if ua:
        ctx_base["user_agent"] = ua
    storage_state_path = str(rt.get("storageStatePath") or "").strip()
    if storage_state_path and os.path.isfile(storage_state_path):
        ctx_base["storage_state"] = storage_state_path
    proxy_server = str(rt.get("proxyServer") or "").strip()
    if proxy_server:
        proxy_cfg = {"server": proxy_server}
        if rt.get("proxyUsername"):
            proxy_cfg["username"] = str(rt["proxyUsername"])
        if rt.get("proxyPassword"):
            proxy_cfg["password"] = str(rt["proxyPassword"])
        ctx_base["proxy"] = proxy_cfg

    ctx_kwargs = dict(ctx_base)
    if stealth:
        _, stealth_ctx = _stealth_launch_kwargs(
            headless,
            real_chrome=real_chrome,
            block_webrtc=block_webrtc,
            hide_canvas=hide_canvas,
            dns_over_https=dns_over_https,
        )
        stealth_ctx.update(ctx_base)
        if rt.get("locale"):
            stealth_ctx["locale"] = str(rt["locale"])
        if rt.get("timezone"):
            stealth_ctx["timezone_id"] = str(rt["timezone"])
        ctx_kwargs = stealth_ctx

    disable_images = bool(rt.get("disableImages")) or bool((dsl.get("settings") or {}).get("disableImages"))
    block_ads = bool(rt.get("blockAds"))
    skip_offset = max(0, int(rt.get("skipOffset") or 0))
    save_storage_path = str(rt.get("saveStorageStatePath") or "").strip()
    network_record = _rt_bool("networkRecord", True)
    observation_dir = str(rt.get("observationDir") or "").strip()
    try:
        aria_depth = max(1, int(rt.get("ariaSnapshotDepth") or 8))
    except (TypeError, ValueError):
        aria_depth = 8
    recorder = NetworkRecorder(enabled=network_record)

    read_only = _rt_bool("conversationReadOnly", False)
    auto_throttle = _rt_bool("autoThrottle", True)
    try:
        throttle_start_ms = rt.get("autoThrottleStartDelayMs")
        throttle_start_ms = 250 if throttle_start_ms is None else max(0, int(throttle_start_ms))
        throttle_max_ms = rt.get("autoThrottleMaxDelayMs")
        throttle_max_ms = 30000 if throttle_max_ms is None else max(throttle_start_ms, int(throttle_max_ms))
        throttle_target = rt.get("autoThrottleTargetConcurrency")
        throttle_target = 1.0 if throttle_target is None else max(0.01, float(throttle_target))
    except (TypeError, ValueError):
        throttle_start_ms, throttle_max_ms, throttle_target = 250, 30000, 1.0
    throttle_floor = max(0.0, int(rt.get("delayMs") or 0) / 1000.0)
    throttle = (
        AutoThrottle(
            start_delay=throttle_start_ms / 1000.0,
            max_delay=throttle_max_ms / 1000.0,
            target_concurrency=throttle_target,
        )
        if auto_throttle
        else None
    )

    cache_dir = str(rt.get("responseCacheDir") or "").strip()
    response_cache_enabled = bool(_rt_bool("responseCache", False) and cache_dir and not read_only)
    cache_store = ResponseStore(cache_dir) if response_cache_enabled else None

    checkpoint_dir = str(rt.get("checkpointDir") or "").strip()
    try:
        checkpoint_interval = float(rt.get("checkpointIntervalSec")) if rt.get("checkpointIntervalSec") is not None else 300.0
    except (TypeError, ValueError):
        checkpoint_interval = 300.0
    queue_checkpoint_enabled = bool(_rt_bool("queueCheckpoint", True) and checkpoint_dir and not read_only)
    queue_checkpoint = (
        QueueCheckpoint(checkpoint_dir, checkpoint_interval) if queue_checkpoint_enabled else None
    )
    runtime_stats: dict = {}
    runtime_hooks = _PlaywrightRuntimeHooks(
        throttle=throttle,
        floor=throttle_floor,
        cache=cache_store,
        stats=runtime_stats,
    )
    runtime_cfg = {
        "solve_cloudflare": solve_cloudflare,
        "stealth": stealth,
        "throttle": throttle,
        "throttle_floor": throttle_floor,
        "checkpoint": queue_checkpoint,
        "checkpoint_signature": _flow_plan_signature(dsl),
        "stats": runtime_stats,
    }

    sync_playwright, browser_backend = _sync_playwright_factory(stealth)
    bridge.emit(
        "started",
        runtime="playwright",
        headful=not headless,
        stealth=stealth,
        browserBackend=browser_backend,
        url=str((dsl.get("root") or {}).get("url") or ""),
    )
    if stealth:
        bridge.emit(
            "log",
            level="info",
            stepId="root",
            message=(
                f"隐身浏览器已启用（{browser_backend}，持久化配置={'开' if profile_dir else '关'}，"
                f"Cloudflare 自动过盾={'开' if solve_cloudflare else '关'}，Canvas 噪声={'开' if hide_canvas else '关'}）"
            ),
        )

    proxy_plan = rt.get("proxyPlan") or {}
    candidates = list(proxy_plan.get("candidates") or [])
    if not candidates and proxy_server:
        candidates = [{
            "id": "",
            "server": proxy_server,
            "username": rt.get("proxyUsername"),
            "password": rt.get("proxyPassword"),
            "safeLabel": proxy_server,
        }]
    if candidates:
        block_webrtc = bool(rt.get("blockWebrtc", True))

    ad_fragments = (
        "doubleclick.net", "googlesyndication.com", "googleadservices.com", "googletagservices.com",
        "google-analytics.com", "googletagmanager.com", "amazon-adsystem.com", "adnxs.com", "criteo.com",
        "taboola.com", "outbrain.com", "quantserve.com", "scorecardresearch.com", "adsrvr.org",
        "pubmatic.com", "rubiconproject.com", "openx.net", "yahoo.com/syndication", "facebook.net/en_us/fbevents",
        "hotjar.com", "clarity.ms", "adform.net", "smartadserver.com", "/ads/", "adserver", "adservice",
        "/tracking/", "tracker.", "beacon.",
    )

    def _install_route_guards(context):
        if not (disable_images or block_ads or response_cache_enabled):
            return

        def _filter_route(route):
            req = route.request
            try:
                if disable_images and req.resource_type == "image":
                    route.abort()
                    return
                if block_ads and any(k in req.url.lower() for k in ad_fragments):
                    route.abort()
                    return
                if response_cache_enabled and runtime_hooks.try_fulfill_from_cache(route):
                    return
            except Exception:
                pass
            route.continue_()

        context.route("**/*", _filter_route)

    def _run_in_context(context, cand, t0, persistent_profile: bool):
        _install_route_guards(context)
        if network_record:
            recorder.clear()
            recorder.attach(context)
        runtime_hooks.attach(context)
        try:
            page = context.pages[0] if context.pages else context.new_page()
            result = _execute_ast(
                page,
                dsl,
                live=True,
                skip_offset=skip_offset,
                bridge=bridge,
                runtime_cfg=runtime_cfg,
            )
            snapshot = capture_aria_snapshot(page, depth=aria_depth, boxes=False) if network_record else ""
            if cand and cand.get("id"):
                bridge.emit(
                    "proxy_feedback",
                    proxyId=str(cand["id"]),
                    safeLabel=str(cand.get("safeLabel") or cand.get("server") or "proxy"),
                    ok=True,
                    statusCode=200,
                    latencyMs=max(0, int(time.time() * 1000) - t0),
                )
            if save_storage_path:
                os.makedirs(os.path.dirname(save_storage_path) or ".", exist_ok=True)
                context.storage_state(path=save_storage_path)
            try:
                final_ua = str(page.evaluate("() => navigator.userAgent") or "")
            except Exception:
                final_ua = ""
            stats = recorder.stats()
            observation_saved = False
            if network_record and observation_dir:
                try:
                    write_observation_artifacts(
                        observation_dir,
                        recorder,
                        snapshot,
                        meta={
                            "taskId": str(rt.get("taskId") or ""),
                            "url": redact_url(str(page.url or "")),
                        },
                    )
                    observation_saved = True
                except Exception as obs_exc:
                    safe_obs_err = redact_url(str(obs_exc))[:180]
                    bridge.emit(
                        "log",
                        level="warn",
                        stepId="root",
                        message=f"浏览器观测产物写入失败：{safe_obs_err}",
                    )
            if network_record:
                bridge.emit(
                    "log",
                    level="info",
                    stepId="root",
                    message=(
                        f"浏览器观测：网络录制 {stats['recorded']} 条（丢弃 {stats['dropped']}，"
                        f"响应体 {stats['bodyBytes']} B），ARIA 快照 {len(snapshot.splitlines())} 行"
                        f"{'，已保存到工作区 observations 目录' if observation_saved else ''}"
                    ),
                )
            if response_cache_enabled:
                bridge.emit(
                    "log",
                    level="info",
                    stepId="storage",
                    message=(
                        f"响应缓存统计：命中 {int(runtime_stats.get('cacheHits') or 0)} 次 · "
                        f"未命中 {int(runtime_stats.get('cacheMisses') or 0)} 次 · "
                        f"录制 {int(runtime_stats.get('cacheWrites') or 0)} 条"
                    ),
                )
            cp_state = result.get("checkpointState") or {}
            applied = {
                "userAgent": final_ua,
                "disableImages": disable_images,
                "blockAds": block_ads,
                "proxyUsed": cand is not None,
                "storageStateLoaded": bool(storage_state_path and os.path.isfile(storage_state_path)),
                "headful": not headless,
                "stealthMode": stealth,
                "browserBackend": browser_backend,
                "solveCloudflare": solve_cloudflare,
                "persistentProfile": persistent_profile,
                "networkRecord": network_record,
                "networkRecorded": int(stats["recorded"]),
                "networkDropped": int(stats["dropped"]),
                "networkBytes": int(stats["bodyBytes"]),
                "ariaSnapshotChars": len(snapshot),
                "observationSaved": observation_saved,
                "autoThrottle": bool(auto_throttle),
                "queueCheckpoint": bool(queue_checkpoint_enabled),
                "responseCache": bool(response_cache_enabled),
            }
            if auto_throttle and throttle is not None:
                applied["autoThrottleStartDelayMs"] = int(throttle.start_delay * 1000)
                applied["autoThrottleMaxDelayMs"] = int(throttle.max_delay * 1000)
                applied["autoThrottleAdjustments"] = int(runtime_stats.get("autoThrottleAdjustments") or 0)
                applied["autoThrottleBlocks"] = int(runtime_stats.get("autoThrottleBlocks") or 0)
                applied["autoThrottleDelays"] = runtime_stats.get("autoThrottleDelays") or {}
            if cp_state.get("resumed"):
                applied["resumedFromCheckpoint"] = True
            if cp_state.get("enabled"):
                applied["checkpointPending"] = bool(cp_state.get("pending"))
                applied["checkpointDoneKeys"] = int(cp_state.get("doneKeys") or 0)
            if response_cache_enabled:
                applied["responseCacheDir"] = cache_dir
                applied["cacheHits"] = int(runtime_stats.get("cacheHits") or 0)
                applied["cacheMisses"] = int(runtime_stats.get("cacheMisses") or 0)
                applied["cacheWrites"] = int(runtime_stats.get("cacheWrites") or 0)
            result["appliedRuntime"] = applied
            return result
        finally:
            runtime_hooks.detach(context)
            if network_record:
                recorder.detach(context)

    with sync_playwright() as p:
        result = None
        persistent_ok = bool(stealth and profile_dir and not candidates)
        if persistent_ok:
            context = _launch_persistent_context(
                p,
                profile_dir,
                headless=headless,
                real_chrome=real_chrome,
                block_webrtc=block_webrtc,
                hide_canvas=hide_canvas,
                dns_over_https=dns_over_https,
                ctx_overrides=ctx_base,
            )
            try:
                result = _run_in_context(context, None, int(time.time() * 1000), True)
            finally:
                context.close()
        else:
            browser = _launch_browser(
                p,
                headless=headless,
                stealth=stealth,
                real_chrome=real_chrome,
                block_webrtc=block_webrtc,
                hide_canvas=hide_canvas,
                dns_over_https=dns_over_https,
            )
            try:
                attempt_list = candidates if candidates else [None]
                last_err = None
                for idx, cand in enumerate(attempt_list):
                    run_ctx_kwargs = dict(ctx_kwargs)
                    if cand is not None:
                        pcfg = {"server": str(cand.get("server") or "")}
                        if cand.get("username"):
                            pcfg["username"] = str(cand["username"])
                        if cand.get("password"):
                            pcfg["password"] = str(cand["password"])
                        run_ctx_kwargs["proxy"] = pcfg
                    t0 = int(time.time() * 1000)
                    context = browser.new_context(**run_ctx_kwargs)
                    if stealth:
                        try:
                            context.add_init_script(
                                "Object.defineProperty(navigator, 'webdriver', {get: () => undefined});"
                            )
                        except Exception:
                            pass
                    try:
                        result = _run_in_context(context, cand, t0, False)
                        break
                    except Exception as exc:
                        last_err = exc
                        if cand and cand.get("id"):
                            safe_err = re.sub(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@\s:]+):([^/@\s]+)@", r"\1***:***@", str(exc))[:240]
                            bridge.emit(
                                "proxy_feedback",
                                proxyId=str(cand["id"]),
                                safeLabel=str(cand.get("safeLabel") or cand.get("server") or "proxy"),
                                ok=False,
                                latencyMs=max(0, int(time.time() * 1000) - t0),
                                reason=safe_err,
                            )
                        if idx + 1 >= len(attempt_list):
                            raise
                    finally:
                        context.close()
                if result is None and last_err is not None:
                    raise last_err
            finally:
                browser.close()
        bridge.emit(
            result.get("status") or "completed",
            count=result["count"],
            pages=result.get("pages", 1),
            dropped=result["dropped"],
            duplicates=result["duplicates"],
            appliedRuntime=result["appliedRuntime"],
        )
        bridge.close()
    print(json.dumps(result, ensure_ascii=False))


def main():
    args = sys.argv[1:]
    if not args:
        raise SystemExit("usage: --probe | --dry-run <dsl> <sample> | --live <dsl> --confirmed [--runtime-options <json>] [--control-dir <dir>]")
    if args[0] == "--probe":
        probe()
        return
    if args[0] == "--dry-run" and len(args) in (3, 4):
        offset = int(args[3]) if len(args) == 4 else 0
        dry_run(args[1], args[2], offset)
        return
    if args[0] == "--live" and len(args) >= 3 and args[2] == "--confirmed":
        rt_path = ""
        ctrl_dir = ""
        i = 3
        while i < len(args):
            if args[i] == "--runtime-options" and i + 1 < len(args):
                rt_path = args[i + 1]
                i += 2
            elif args[i] == "--control-dir" and i + 1 < len(args):
                ctrl_dir = args[i + 1]
                i += 2
            else:
                raise SystemExit(f"unknown option: {args[i]}")
        live_run(args[1], rt_path, ctrl_dir)
        return
    raise SystemExit("invalid arguments")


if __name__ == "__main__":
    main()
