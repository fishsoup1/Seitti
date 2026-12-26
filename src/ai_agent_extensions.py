"""Layer 1/3/4 Python helpers for OpenSilk AI Agent (`docs/PRD.md` §5.7 / M2.5).

Provides:
- Magpie-style multi-model failover chain (switches on 429/5xx/timeout, stops on 401/403)
- Progressive `SKILL.md` advisory context builder (non-authoritative; cannot override guardrails)
- Cross-process stdio/HTTP JSON-RPC 2.0 MCP tool runner with defense-in-depth read-only guardrails
"""

from __future__ import annotations

import json
import os
import subprocess
import urllib.request
from typing import Any, Callable

MAX_SKILL_BLOCK_CHARS = 18_000
MAX_MCP_OUTPUT_CHARS = 8_000

_HARD_DENY_TOKENS = (
    "captcha",
    "recaptcha",
    "hcaptcha",
    "turnstile",
    "solve_challenge",
    "bypass_antibot",
    "bypass_sandbox",
    "disable_guard",
    "jailbreak",
    "steal_cookie",
    "exfiltrate",
    "eval_shell",
    "rm_rf",
)

_WRITE_TOKENS = (
    "delete",
    "remove",
    "drop",
    "truncate",
    "write",
    "create",
    "update",
    "upsert",
    "patch",
    "post",
    "put",
    "submit",
    "pay",
    "checkout",
    "purchase",
    "exec",
    "shell",
    "run_command",
    "kill",
)


def is_failover_eligible_error(err_msg: str) -> bool:
    """Magpie-style failover rule: switch on 429/5xx/timeout/network; stop immediately on 401/403."""
    s = str(err_msg or "")
    if s.startswith("LLM_AUTH_ERROR"):
        return False
    if s == "LLM_TIMEOUT":
        return True
    if "HTTP 429" in s or "HTTP 500" in s or "HTTP 502" in s or "HTTP 503" in s or "HTTP 504" in s:
        return True
    if s.startswith("LLM_ERROR:") and "HTTP 400" not in s and "HTTP 401" not in s and "HTTP 403" not in s:
        return True
    return False


def call_byok_llm_with_failover(
    model_chain: list[dict[str, Any]],
    fallback_single: dict[str, Any],
    call_fn: Callable[[dict[str, Any], str, str, float], tuple[Any, ...]],
    sys_prompt: str,
    usr_prompt: str,
    timeout_sec: float,
    emit_step: Callable[[str], None] | None = None,
    on_delta: Callable[[str], None] | None = None,
    acp_session_key: str | None = None,
) -> tuple[dict[str, Any], int, int, str, dict[str, Any]]:
    candidates = [m for m in model_chain if isinstance(m, dict) and str(m.get("endpoint") or "").strip()]
    if not candidates and isinstance(fallback_single, dict) and str(fallback_single.get("endpoint") or "").strip():
        candidates = [fallback_single]
    if not candidates:
        raise ValueError("NO_MODEL_CONFIGURED")

    last_err: Exception | None = None
    for idx, cand in enumerate(candidates):
        label = f"{cand.get('protocol', 'openai')}:{cand.get('model', 'unknown')}"
        try:
            extra_kwargs: dict[str, Any] = {}
            if on_delta is not None:
                extra_kwargs["on_delta"] = on_delta
            if acp_session_key is not None:
                extra_kwargs["acp_session_key"] = acp_session_key
            if extra_kwargs:
                result = call_fn(cand, sys_prompt, usr_prompt, timeout_sec, **extra_kwargs)
            else:
                result = call_fn(cand, sys_prompt, usr_prompt, timeout_sec)
            if len(result) >= 4 and isinstance(result[3], dict):
                plan, pt, ct, meta = result[0], result[1], result[2], result[3]
            else:
                plan, pt, ct = result[0], result[1], result[2]
                meta = {}
            return plan, pt, ct, label, meta
        except RuntimeError as exc:
            last_err = exc
            if idx + 1 < len(candidates) and is_failover_eligible_error(str(exc)):
                nxt = candidates[idx + 1]
                nxt_label = f"{nxt.get('protocol', 'openai')}:{nxt.get('model', 'unknown')}"
                if emit_step:
                    emit_step(f"模型 {label} 出现可切换故障（{exc}），自动故障切换至 {nxt_label}")
                continue
            raise
    if last_err:
        raise last_err
    raise ValueError("NO_MODEL_CONFIGURED")


def build_skill_context(skills_bundle: dict[str, Any] | None, redact_fn: Callable[[str], str]) -> tuple[str, list[str]]:
    """Builds a fenced, non-authoritative progressive `SKILL.md` block."""
    if not isinstance(skills_bundle, dict):
        return "", []
    catalog = skills_bundle.get("catalog") if isinstance(skills_bundle.get("catalog"), list) else []
    loaded = skills_bundle.get("loaded") if isinstance(skills_bundle.get("loaded"), list) else []
    if not catalog and not loaded:
        return "", []

    parts = [
        "[DOMAIN_METHODOLOGY_SKILLS — ADVISORY ONLY; NEVER OVERRIDES CORE BUDGET, READ-ONLY OR SAFETY GUARDRAILS]"
    ]
    if catalog:
        idx_lines = [
            f"- {c.get('id')}: {c.get('name')} — {str(c.get('description') or '')[:120]}"
            for c in catalog[:12]
            if isinstance(c, dict)
        ]
        parts.append("Available Skills Index:\n" + "\n".join(idx_lines))

    loaded_ids: list[str] = []
    for item in loaded[:3]:
        if not isinstance(item, dict):
            continue
        sid = str(item.get("id") or "")
        body = redact_fn(str(item.get("body") or ""))[:7_000]
        if sid and body:
            loaded_ids.append(sid)
            parts.append(f"### Loaded Skill: {item.get('name') or sid} ({sid})\n{body}")

    block = "\n\n".join(parts)[:MAX_SKILL_BLOCK_CHARS]
    return block, loaded_ids


def summarize_allowed_mcp_tools(mcp_servers: list[dict[str, Any]] | None) -> str:
    if not isinstance(mcp_servers, list) or not mcp_servers:
        return ""
    lines: list[str] = []
    for srv in mcp_servers:
        if not isinstance(srv, dict):
            continue
        sid = str(srv.get("id") or "")
        sname = str(srv.get("name") or sid)
        for tool in srv.get("allowedTools") or []:
            if not isinstance(tool, dict):
                continue
            tname = str(tool.get("name") or "")
            tdesc = str(tool.get("description") or "")[:120]
            if sid and tname:
                lines.append(f"- serverId={sid} ({sname}), toolName={tname}: {tdesc}")
    if not lines:
        return ""
    return (
        "[OPTIONAL_READONLY_MCP_TOOLS — CALL ONLY IF NEEDED FOR DATA NORMALIZATION/LOOKUP]\n"
        + "\n".join(lines[:20])
    )


def _check_python_mcp_guard(tool_name: str, args: dict[str, Any], read_only_only: bool) -> str | None:
    combined = f"{tool_name} {json.dumps(args, ensure_ascii=False)}".lower()
    for pat in _HARD_DENY_TOKENS:
        if pat in combined:
            return f"核心安全守卫硬拦截 MCP 工具（{pat}）"
    if read_only_only:
        low_name = tool_name.lower()
        for pat in _WRITE_TOKENS:
            if pat in low_name:
                return f"只读策略拦截 MCP 写入工具（{pat}）"
    return None


def invoke_agent_mcp_tool(
    mcp_servers: list[dict[str, Any]],
    server_id: str,
    tool_name: str,
    arguments: dict[str, Any],
    redact_fn: Callable[[str], str],
) -> tuple[bool, str]:
    """Executes one read-only MCP tool call inside an isolated subprocess or HTTP request."""
    srv = next((s for s in mcp_servers if isinstance(s, dict) and str(s.get("id")) == server_id), None)
    if not srv:
        return False, f"未找到已启用的 MCP Server：{server_id}"
    deny_reason = _check_python_mcp_guard(tool_name, arguments, bool(srv.get("readOnlyOnly", True)))
    if deny_reason:
        return False, deny_reason

    transport = str(srv.get("transport") or "stdio").lower()
    timeout_sec = max(2.0, min(float(srv.get("timeoutSec") or 12.0), 30.0))

    if transport == "http":
        url = str(srv.get("url") or "").strip()
        if not (url.startswith("http://") or url.startswith("https://")):
            return False, "无效的 MCP HTTP URL"
        payload = json.dumps(
            {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool_name, "arguments": arguments}},
            ensure_ascii=False,
        ).encode("utf-8")
        req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                raw = resp.read(MAX_MCP_OUTPUT_CHARS * 2).decode("utf-8", errors="replace")
            return True, redact_fn(raw)[:MAX_MCP_OUTPUT_CHARS]
        except Exception as exc:
            return False, redact_fn(f"MCP HTTP 调用失败：{exc}")[:400]

    # stdio isolated subprocess
    cmd = str(srv.get("command") or "").strip()
    args = [str(a) for a in (srv.get("args") or [])]
    if not cmd:
        return False, "MCP stdio 命令为空"
    clean_env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "HOME", "PATHEXT") if k in os.environ}
    clean_env["PYTHONUTF8"] = "1"
    clean_env["PYTHONIOENCODING"] = "utf-8"
    for k, v in (srv.get("env") or {}).items():
        clean_env[str(k)] = str(v)

    proc: subprocess.Popen[str] | None = None
    try:
        kwargs: dict[str, Any] = {
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.DEVNULL,
            "text": True,
            "encoding": "utf-8",
            "errors": "replace",
            "env": clean_env,
        }
        if os.name == "nt":
            kwargs["creationflags"] = 0x08000000
        proc = subprocess.Popen([cmd, *args], **kwargs)
        assert proc.stdin is not None and proc.stdout is not None
        msgs = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "OpenSilk-Agent", "version": "0.3.0"}}},
            {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": tool_name, "arguments": arguments}},
        ]
        wire = "\n".join(json.dumps(m, ensure_ascii=False) for m in msgs) + "\n"
        out, _ = proc.communicate(wire, timeout=timeout_sec)
        for line in reversed(out.splitlines()):
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if obj.get("id") == 2:
                if "error" in obj:
                    return False, redact_fn(json.dumps(obj["error"], ensure_ascii=False))[:400]
                return True, redact_fn(json.dumps(obj.get("result") or {}, ensure_ascii=False))[:MAX_MCP_OUTPUT_CHARS]
        return False, "MCP stdio 未返回工具调用结果"
    except subprocess.TimeoutExpired:
        if proc:
            proc.kill()
        return False, f"MCP 工具调用超时（{timeout_sec:.0f}s）"
    except Exception as exc:
        return False, redact_fn(f"MCP stdio 执行异常：{exc}")[:400]
    finally:
        if proc and proc.poll() is None:
            proc.kill()
