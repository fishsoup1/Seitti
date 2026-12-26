# -*- coding: utf-8 -*-
"""Local HTTP bridge that keeps one pre-warmed Doubao ACP process ready.

Doubao ACP's first prompt on a fresh process is fast (~5-8s); a second prompt on the
same process stalls ~10s. So each user turn takes a pre-warmed single-use client and
the bridge immediately warms the next one in the background.

Spawned lazily by the Rust backend; exits automatically when its stdin pipe closes
(which happens when the OpenSilk process exits).
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from doubao_acp import DoubaoAcpClient

ClientKey = tuple[str, str, str]
READY: dict[ClientKey, DoubaoAcpClient] = {}
PREWARMING: set[ClientKey] = set()
COND = threading.Condition()
PROMPT_LOCK = threading.Lock()
TOKEN = secrets.token_urlsafe(18)
DEBUG = bool(os.environ.get("OPENSILK_ACP_DEBUG"))


def dbg(msg: str) -> None:
    if DEBUG:
        print(f"[{time.monotonic():.2f}] {msg}", file=sys.stderr, flush=True)


def _key(binary: str, model: str, effort: str) -> ClientKey:
    return (os.path.normcase(binary), model, effort)


def _prewarm_worker(key: ClientKey, binary: str, model: str, effort: str) -> None:
    dbg(f"prewarm start {key[1]}/{key[2]}")
    t0 = time.monotonic()
    client = DoubaoAcpClient(binary, model, effort)
    ok = False
    try:
        client.warm(15.0)
        ok = True
        dbg(f"prewarm warm done {time.monotonic()-t0:.2f}s")
    except Exception as exc:
        dbg(f"prewarm failed {time.monotonic()-t0:.2f}s: {exc}")
        client.close()
    stored = False
    with COND:
        PREWARMING.discard(key)
        if ok and key not in READY:
            READY[key] = client
            stored = True
        COND.notify_all()
    if not stored:
        try:
            client.close()
        except Exception:
            pass


def ensure_prewarm(binary: str, model: str, effort: str) -> None:
    key = _key(binary, model, effort)
    with COND:
        if key in READY or key in PREWARMING:
            return
        PREWARMING.add(key)
    threading.Thread(
        target=_prewarm_worker,
        args=(key, binary, model, effort),
        daemon=True,
    ).start()


def take_client(binary: str, model: str, effort: str, wait_sec: float = 16.0) -> tuple[DoubaoAcpClient, bool]:
    ensure_prewarm(binary, model, effort)
    key = _key(binary, model, effort)
    t0 = time.monotonic()
    deadline = t0 + wait_sec
    with COND:
        while key not in READY and key in PREWARMING:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            COND.wait(timeout=min(remaining, 0.5))
        client = READY.pop(key, None)
    if client is not None:
        dbg(f"take_client ready after {time.monotonic()-t0:.2f}s")
        return client, True
    dbg(f"take_client miss after {time.monotonic()-t0:.2f}s")
    return DoubaoAcpClient(binary, model, effort), False


def close_all() -> None:
    with COND:
        clients = list(READY.values())
        READY.clear()
    for client in clients:
        try:
            client.close()
        except Exception:
            pass


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, fmt: str, *args: Any) -> None:
        return

    def _authorized(self) -> bool:
        return self.headers.get("X-OpenSilk-Token", "") == TOKEN

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/prompt":
            self.send_error(404)
            return
        if not self._authorized():
            self.send_error(403)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length).decode("utf-8", errors="replace"))
        except Exception:
            self.send_error(400)
            return
        binary = str(body.get("cliBinary") or "").strip()
        model = str(body.get("model") or "").strip()
        effort = str(body.get("effort") or "").strip().lower()
        if effort == "ultra":
            effort = "xhigh"
        prompt = str(body.get("prompt") or "")
        timeout = max(5.0, min(300.0, float(body.get("timeoutSec") or 90.0)))
        if not binary or not prompt:
            self.send_error(400)
            return

        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

        def write_line(obj: dict[str, Any]) -> None:
            try:
                self.wfile.write((json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8"))
                self.wfile.flush()
            except Exception:
                pass

        client, was_warm = take_client(binary, model, effort)
        dbg(f"prompt begin was_warm={was_warm} len={len(prompt)}")
        last_raw = {"text": ""}

        def on_delta(raw: str) -> None:
            old = last_raw["text"]
            last_raw["text"] = raw
            chunk = raw[len(old):] if raw.startswith(old) else raw
            if chunk:
                write_line({"type": "delta", "chunk": chunk})

        try:
            content, thought, elapsed = client.prompt(
                prompt, timeout, on_delta=on_delta, use_warm=was_warm
            )
            dbg(f"prompt done elapsed={elapsed:.2f}s")
            write_line(
                {
                    "type": "done",
                    "content": content,
                    "thinking": thought,
                    "durationMs": max(0, int(elapsed * 1000)),
                }
            )
        except Exception as exc:
            write_line({"type": "error", "error": str(exc)[:400]})
        finally:
            try:
                client.close()
            except Exception:
                pass
            # Immediately prepare a fresh single-use process for the next user turn.
            ensure_prewarm(binary, model, effort)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cli-exe", required=True)
    ap.add_argument("--model", default="")
    ap.add_argument("--effort", default="")
    args = ap.parse_args()

    def watch_parent() -> None:
        try:
            sys.stdin.read()
        except Exception:
            pass
        close_all()
        os._exit(0)

    threading.Thread(target=watch_parent, daemon=True).start()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    port = server.server_address[1]
    sys.stdout.write(json.dumps({"url": f"http://127.0.0.1:{port}", "token": TOKEN}) + "\n")
    sys.stdout.flush()
    # Only the startup line goes to stdout; redirect accidental future prints to devnull.
    try:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    except Exception:
        pass
    effort = args.effort.strip().lower()
    if effort == "ultra":
        effort = "xhigh"
    if args.model:
        ensure_prewarm(args.cli_exe, args.model, effort)
    try:
        server.serve_forever()
    finally:
        close_all()


if __name__ == "__main__":
    main()