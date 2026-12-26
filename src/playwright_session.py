# -*- coding: utf-8 -*-
"""Playwright site session (storage_state) capture & live rendered DOM snapshot helper."""

import argparse
import json
import os
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from playwright_driver import _launch_browser


def _load_opts(path: str) -> dict:
    if path and os.path.isfile(path):
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f) or {}
    return {}


def capture_session(url: str, out_state_path: str, opts_path: str = ""):
    from playwright.sync_api import sync_playwright

    rt = _load_opts(opts_path)
    headless = bool(rt.get("headless", False))
    wait_sec = max(1, min(600, int(rt.get("waitSec") or (3 if headless else 120))))
    ua = str(rt.get("userAgent") or "").strip()
    existing_state = str(rt.get("storageStatePath") or "").strip()
    auto_click = str(rt.get("autoClickSelector") or "").strip()
    auto_wait_ms = max(0, min(15000, int(rt.get("autoWaitMs") or 300)))
    done_flag = str(rt.get("doneFlagPath") or "").strip()

    os.makedirs(os.path.dirname(os.path.abspath(out_state_path)) or ".", exist_ok=True)
    ctx_kwargs = {}
    if ua:
        ctx_kwargs["user_agent"] = ua
    if existing_state and os.path.isfile(existing_state):
        ctx_kwargs["storage_state"] = existing_state

    with sync_playwright() as p:
        browser = _launch_browser(p, headless=headless)
        try:
            context = browser.new_context(**ctx_kwargs)
            page = context.new_page()
            page.goto(url, wait_until="domcontentloaded", timeout=30000)

            if auto_click:
                loc = page.locator(auto_click).first
                if loc.count() > 0:
                    loc.click(timeout=5000)
                if auto_wait_ms > 0:
                    page.wait_for_timeout(auto_wait_ms)
                context.storage_state(path=out_state_path)
            elif headless:
                if auto_wait_ms > 0:
                    page.wait_for_timeout(auto_wait_ms)
                context.storage_state(path=out_state_path)
            else:
                # Headful interactive login: persist snapshots periodically until user closes window or signals done.
                deadline = time.time() + wait_sec
                last_save = 0.0
                while time.time() < deadline:
                    if page.is_closed():
                        break
                    if done_flag and os.path.exists(done_flag):
                        try:
                            os.remove(done_flag)
                        except Exception:
                            pass
                        break
                    now = time.time()
                    if now - last_save >= 1.2:
                        try:
                            context.storage_state(path=out_state_path)
                            last_save = now
                        except Exception:
                            break
                    try:
                        page.wait_for_timeout(200)
                    except Exception:
                        break
                try:
                    context.storage_state(path=out_state_path)
                except Exception:
                    pass
        finally:
            try:
                browser.close()
            except Exception:
                pass

    state_data = {}
    if os.path.isfile(out_state_path):
        with open(out_state_path, "r", encoding="utf-8") as f:
            state_data = json.load(f) or {}

    cookies = state_data.get("cookies") or []
    origins = state_data.get("origins") or []
    cookie_meta = [
        {
            "name": str(c.get("name") or ""),
            "domain": str(c.get("domain") or ""),
            "path": str(c.get("path") or "/"),
            "secure": bool(c.get("secure", False)),
            "httpOnly": bool(c.get("httpOnly", False)),
        }
        for c in cookies
        if isinstance(c, dict) and c.get("name")
    ]
    domain = urlsplit(url).hostname or ""
    print(
        json.dumps(
            {
                "ok": True,
                "url": url,
                "domain": domain,
                "storageStatePath": os.path.abspath(out_state_path),
                "cookieCount": len(cookie_meta),
                "cookies": cookie_meta,
                "originCount": len(origins),
            },
            ensure_ascii=False,
        )
    )


def fetch_snapshot(url: str, opts_path: str = ""):
    from playwright.sync_api import sync_playwright

    rt = _load_opts(opts_path)
    ua = str(rt.get("userAgent") or "").strip()
    storage_state = str(rt.get("storageStatePath") or "").strip()
    wait_ms = max(0, min(8000, int(rt.get("waitMs") or 350)))
    max_bytes = max(32768, min(1024 * 1024, int(rt.get("maxBytes") or 900 * 1024)))
    disable_images = bool(rt.get("disableImages", True))

    ctx_kwargs = {}
    if ua:
        ctx_kwargs["user_agent"] = ua
    loaded_state = bool(storage_state and os.path.isfile(storage_state))
    if loaded_state:
        ctx_kwargs["storage_state"] = storage_state

    with sync_playwright() as p:
        browser = _launch_browser(p, headless=True)
        try:
            context = browser.new_context(**ctx_kwargs)
            if disable_images:
                context.route(
                    "**/*",
                    lambda route: route.abort()
                    if route.request.resource_type in ("image", "media", "font")
                    else route.continue_(),
                )
            page = context.new_page()
            page.goto(url, wait_until="domcontentloaded", timeout=25000)
            if wait_ms > 0:
                page.wait_for_timeout(wait_ms)
            final_url = str(page.url or url)
            title = str(page.title() or "")
            raw_html = str(page.content() or "")
        finally:
            browser.close()

    encoded = raw_html.encode("utf-8")
    truncated = len(encoded) > max_bytes
    if truncated:
        raw_html = encoded[:max_bytes].decode("utf-8", errors="ignore")

    print(
        json.dumps(
            {
                "ok": True,
                "url": final_url,
                "title": title,
                "html": raw_html,
                "byteLen": len(raw_html.encode("utf-8")),
                "truncated": truncated,
                "storageStateLoaded": loaded_state,
            },
            ensure_ascii=False,
        )
    )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--capture-session", nargs=2, metavar=("URL", "OUT_STATE"))
    ap.add_argument("--fetch-snapshot", metavar="URL")
    ap.add_argument("--options", default="")
    args = ap.parse_args()
    if args.capture_session:
        capture_session(args.capture_session[0], args.capture_session[1], args.options)
        return
    if args.fetch_snapshot:
        fetch_snapshot(args.fetch_snapshot, args.options)
        return
    raise SystemExit("usage: --capture-session <url> <out_state.json> | --fetch-snapshot <url>")


if __name__ == "__main__":
    main()
