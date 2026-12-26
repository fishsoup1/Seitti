# -*- coding: utf-8 -*-
"""Persistent client for `doubao acp serve` (Agent Client Protocol v1).

One-shot `doubao -p` pays ~20s per call for runtime update + sandbox setup.
ACP keeps the Doubao runtime hot and streams message chunks over JSON-RPC.
"""

from __future__ import annotations

import json
import os
import queue
import re
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable

_ACP_DEBUG = bool(os.environ.get("OPENSILK_ACP_DEBUG"))


def _dbg(msg: str) -> None:
    if _ACP_DEBUG:
        import sys
        print(f"[acp {time.monotonic():.2f}] {msg}", file=sys.stderr, flush=True)


def extract_partial_json_reply(raw: str) -> str:
    """Best-effort streaming extraction of `reply` (or `message`) from a JSON response."""
    s = raw or ""
    m = re.search(r'"(?:reply|message)"\s*:\s*"', s)
    if not m:
        return ""
    buf: list[str] = []
    escaped = False
    for ch in s[m.end():]:
        if escaped:
            buf.append("\\" + ch)
            escaped = False
        elif ch == "\\":
            escaped = True
        elif ch == '"':
            break
        else:
            buf.append(ch)
    frag = "".join(buf)
    if not frag:
        return ""
    if escaped:
        frag = frag[:-1]
    try:
        val = json.loads('"' + frag + '"')
        return val if isinstance(val, str) else ""
    except Exception:
        return (
            frag.replace("\\n", "\n")
            .replace("\\r", "\r")
            .replace("\\t", "\t")
            .replace('\\"', '"')
            .replace("\\\\", "\\")
        )


def build_acp_command(cli_binary: str, model: str, effort: str) -> list[str]:
    is_cmd = os.name == "nt" and cli_binary.lower().endswith((".cmd", ".bat"))
    prefix = ["cmd.exe", "/C", cli_binary] if is_cmd else [cli_binary]
    cmd = [*prefix, "acp", "serve", "--permission-mode", "default"]
    if model:
        cmd.extend(["--model", model])
    if effort in ("none", "minimal", "low", "medium", "high", "xhigh", "max"):
        cmd.extend(["--effort", effort])
    return cmd


class DoubaoAcpClient:
    def __init__(self, cli_binary: str, model: str, effort: str):
        self.cli_binary = cli_binary
        self.model = model
        self.effort = effort
        self.proc: subprocess.Popen[str] | None = None
        self.q: queue.Queue[str | None] = queue.Queue()
        self.req_id = 0
        self._lock = threading.Lock()
        self._sessions: dict[str, tuple[str, int]] = {}
        self._warm_sid = ""
        self.cwd = str(Path(tempfile.gettempdir()) / "opensilk-acp-cwd")
        try:
            os.makedirs(self.cwd, exist_ok=True)
        except Exception:
            self.cwd = tempfile.gettempdir()

    def _reader(self, proc: subprocess.Popen[str], q: queue.Queue[str | None]) -> None:
        try:
            for line in proc.stdout or []:
                q.put(line)
        except Exception:
            pass
        q.put(None)

    def start(self, timeout: float) -> None:
        if self.proc is not None and self.proc.poll() is None:
            return
        if self.proc is not None:
            self.close()
        cmd = build_acp_command(self.cli_binary, self.model, self.effort)
        kwargs: dict[str, Any] = {
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.DEVNULL,
            "text": True,
            "encoding": "utf-8",
            "errors": "replace",
            "bufsize": 1,
        }
        if os.name == "nt":
            kwargs["creationflags"] = 0x08000000
        try:
            self.proc = subprocess.Popen(cmd, **kwargs)
        except OSError as oe:
            raise RuntimeError(f"ACP_UNAVAILABLE:{str(oe)[:120]}") from oe
        self.q = queue.Queue()
        threading.Thread(target=self._reader, args=(self.proc, self.q), daemon=True).start()
        try:
            self._request(
                "initialize",
                {
                    "protocolVersion": 1,
                    "clientInfo": {"name": "OpenSilk", "version": "0.3.0"},
                    "clientCapabilities": {},
                },
                timeout,
            )
        except RuntimeError as exc:
            self.close()
            raise RuntimeError(f"ACP_UNAVAILABLE:{exc}") from exc

    def close(self) -> None:
        proc = self.proc
        self.proc = None
        self._sessions.clear()
        self._warm_sid = ""
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def _send(self, obj: dict[str, Any]) -> None:
        proc = self.proc
        if proc is None or proc.stdin is None or proc.poll() is not None:
            raise RuntimeError("LLM_ERROR:ACP_EXIT")
        try:
            proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
            proc.stdin.flush()
        except Exception as exc:
            raise RuntimeError("LLM_ERROR:ACP_WRITE") from exc

    def _recv(self, deadline: float) -> dict[str, Any]:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("LLM_TIMEOUT")
            try:
                line = self.q.get(timeout=min(remaining, 0.5))
            except queue.Empty:
                proc = self.proc
                if proc is not None and proc.poll() is not None and self.q.empty():
                    raise RuntimeError("LLM_ERROR:ACP_EXIT")
                continue
            if line is None:
                raise RuntimeError("LLM_ERROR:ACP_CLOSED")
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(msg, dict):
                return msg

    def _respond_permission(self, req_id: Any) -> None:
        try:
            self._send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {"outcome": {"outcome": "cancelled"}},
                }
            )
        except Exception:
            pass

    def _request(
        self,
        method: str,
        params: dict[str, Any],
        timeout: float,
        on_notification: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        self.req_id += 1
        rid = self.req_id
        self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        deadline = time.monotonic() + max(1.0, timeout)
        while True:
            msg = self._recv(deadline)
            if msg.get("id") == rid and ("result" in msg or "error" in msg):
                if "error" in msg:
                    err = msg.get("error") or {}
                    message = str(err.get("message") if isinstance(err, dict) else err)[:160]
                    raise RuntimeError(f"LLM_ERROR:ACP_{message}")
                res = msg.get("result")
                return res if isinstance(res, dict) else {}
            if msg.get("method") and "id" in msg:
                # OpenSilk only uses ACP for pure text planning/chat; never grant tool permissions.
                self._respond_permission(msg.get("id"))
                continue
            if on_notification is not None:
                on_notification(msg)

    def _open_session(self, timeout: float) -> str:
        new_res = self._request(
            "session/new", {"cwd": self.cwd, "mcpServers": []}, min(20.0, timeout)
        )
        sid = str(new_res.get("sessionId") or "")
        if not sid:
            raise RuntimeError("ACP_UNAVAILABLE:acp session/new returned no sessionId")
        return sid

    def warm(self, timeout: float) -> str:
        """Initialize the process and create a session ahead of the first prompt."""
        with self._lock:
            self.start(min(20.0, timeout))
            self._warm_sid = self._open_session(timeout)
            return self._warm_sid

    def prompt(
        self,
        text: str,
        timeout: float,
        on_delta: Callable[[str], None] | None = None,
        session_key: str = "",
        use_warm: bool = False,
    ) -> tuple[str, str, float]:
        with self._lock:
            _dbg(f"prompt enter use_warm={use_warm} warm_sid={bool(self._warm_sid)} proc={self.proc.poll() if self.proc else 'none'}")
            self.start(min(20.0, timeout))
            _dbg("prompt start done")
            if use_warm and self._warm_sid:
                sid = self._warm_sid
                self._warm_sid = ""
                entry = None
                reused = False
                next_uses = 1
            else:
                entry = self._sessions.get(session_key) if session_key else None
                if entry and entry[1] >= 8:
                    self._sessions.pop(session_key, None)
                    entry = None
                reused = bool(entry)
                sid = entry[0] if entry else self._open_session(timeout)
                next_uses = (entry[1] if entry else 0) + 1
            _dbg(f"prompt session ready reused={reused}")
            started = time.monotonic()

            for attempt in (1, 2):
                chunks: list[str] = []
                thoughts: list[str] = []

                def on_notify(msg: dict[str, Any]) -> None:
                    if msg.get("method") != "session/update":
                        return
                    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
                    update = params.get("update") if isinstance(params.get("update"), dict) else {}
                    kind = str(update.get("sessionUpdate") or "")
                    if kind == "agent_message_chunk":
                        content = update.get("content") if isinstance(update.get("content"), dict) else {}
                        chunk = content.get("text")
                        if isinstance(chunk, str) and chunk:
                            chunks.append(chunk)
                            if on_delta is not None:
                                try:
                                    on_delta("".join(chunks))
                                except Exception:
                                    pass
                    elif kind == "agent_thought_chunk":
                        content = update.get("content") if isinstance(update.get("content"), dict) else {}
                        chunk = content.get("text")
                        if isinstance(chunk, str) and chunk:
                            thoughts.append(chunk)

                try:
                    _dbg("prompt request sending")
                    self._request(
                        "session/prompt",
                        {"sessionId": sid, "prompt": [{"type": "text", "text": text}]},
                        timeout,
                        on_notification=on_notify,
                    )
                    _dbg("prompt request done")
                    if session_key:
                        self._sessions[session_key] = (sid, next_uses)
                    return "".join(chunks), "".join(thoughts), time.monotonic() - started
                except RuntimeError as exc:
                    if reused and attempt == 1 and not chunks:
                        # A stale/expired session should not fail the user's turn; retry once on a fresh one.
                        self._sessions.pop(session_key, None)
                        sid = self._open_session(timeout)
                        reused = False
                        next_uses = 1
                        started = time.monotonic()
                        continue
                    raise
            raise RuntimeError("LLM_ERROR:ACP_RETRY_EXHAUSTED")