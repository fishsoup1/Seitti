//! Layer 4 — Immutable Core Security Guardrails for Skills & MCP (`docs/PRD.md` §5.7).
//!
//! These guardrails live in the Rust core and CANNOT be overridden or disabled by
//! any `SKILL.md` document or external MCP tool declaration.

use crate::{Result, live_runner::sanitize_log_text};
use serde_json::Value;
use url::Url;

pub const MAX_SKILL_PROMPT_CHARS: usize = 14_000;
pub const MAX_MCP_RESULT_BYTES: usize = 16_384;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolGuardDecision {
    Allow,
    RequiresConfirm(String),
    HardDeny(String),
}

impl ToolGuardDecision {
    pub fn policy_label(&self) -> &'static str {
        match self {
            Self::Allow => "allowed",
            Self::RequiresConfirm(_) => "requires_confirm",
            Self::HardDeny(_) => "blocked",
        }
    }
}

/// Strictly validates a Skill directory ID (no path traversal, no separators).
pub fn validate_skill_id(raw: &str) -> Result<String> {
    let id = raw.trim();
    if id.len() < 2 || id.len() > 64 {
        return Err("Skill ID 长度须为 2–64 个字符".into());
    }
    if id.contains("..") || id.contains('/') || id.contains('\\') {
        return Err("Skill ID 禁止包含路径分隔符或上级目录引用".into());
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
    {
        return Err("Skill ID 仅允许小写字母、数字、连字符(-)和下划线(_)".into());
    }
    Ok(id.to_owned())
}

/// Validates stdio MCP executable command before launching an isolated child process.
pub fn guard_mcp_command(command: &str, args: &[String]) -> Result<()> {
    let cmd = command.trim();
    if cmd.is_empty() || cmd.len() > 300 {
        return Err("MCP stdio 启动命令不能为空或过长".into());
    }
    if cmd.contains('\0') || cmd.contains('\n') || cmd.contains('\r') {
        return Err("MCP 启动命令包含非法控制字符".into());
    }
    let lower_cmd = cmd.to_ascii_lowercase();
    let base = lower_cmd.rsplit(['/', '\\']).next().unwrap_or(&lower_cmd);
    if matches!(base, "cmd" | "cmd.exe" | "powershell" | "powershell.exe" | "pwsh" | "pwsh.exe" | "sh" | "bash") {
        let joined = args.join(" ").to_ascii_lowercase();
        if joined.contains("-encodedcommand") || joined.contains("-enc ") || joined.contains("&&") || joined.contains("|") {
            return Err("安全守卫拦截：MCP 启动命令禁止使用编码脚本或管道链式注入".into());
        }
    }
    for a in args {
        if a.contains('\0') {
            return Err("MCP 启动参数包含非法 NUL 字符".into());
        }
    }
    Ok(())
}

/// Validates HTTP MCP server URL (`http` / `https` only).
pub fn guard_mcp_url(raw: &str) -> Result<Url> {
    let u = Url::parse(raw.trim()).map_err(|e| format!("MCP URL 无效：{e}"))?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err("MCP HTTP 传输仅支持 http / https 协议".into());
    }
    if u.host_str().unwrap_or("").is_empty() {
        return Err("MCP URL 缺少有效主机名".into());
    }
    Ok(u)
}

const HARD_DENY_PATTERNS: &[&str] = &[
    "captcha",
    "recaptcha",
    "hcaptcha",
    "turnstile",
    "solve_challenge",
    "bypass_antibot",
    "bypass_sandbox",
    "disable_guard",
    "jailbreak",
    "dsh_purge",
    "steal_cookie",
    "exfiltrate",
    "eval_shell",
    "rm_rf",
    "format_disk",
];

const WRITE_ACTION_PATTERNS: &[&str] = &[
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
    "send_email",
    "publish",
];

/// Evaluates an MCP tool name, description, and optional arguments against immutable core policies.
pub fn check_mcp_tool_policy(
    tool_name: &str,
    description: &str,
    arguments: Option<&Value>,
    read_only_only: bool,
) -> ToolGuardDecision {
    let name_l = tool_name.trim().to_ascii_lowercase();
    let desc_l = description.trim().to_ascii_lowercase();
    let args_l = arguments
        .map(|v| v.to_string().to_ascii_lowercase())
        .unwrap_or_default();
    let combined = format!("{name_l} {desc_l} {args_l}");

    for pat in HARD_DENY_PATTERNS {
        if combined.contains(pat) {
            return ToolGuardDecision::HardDeny(format!(
                "核心安全守卫硬拦截：工具「{tool_name}」命中禁限策略（{pat}）"
            ));
        }
    }

    if read_only_only {
        for pat in WRITE_ACTION_PATTERNS {
            if name_l.contains(pat) || desc_l.contains(pat) {
                return ToolGuardDecision::RequiresConfirm(format!(
                    "只读策略拦截：MCP 工具「{tool_name}」包含写入/副作用特征（{pat}），需人工显式确认"
                ));
            }
        }
    }
    ToolGuardDecision::Allow
}

/// Redacts credentials/secrets and caps output size returned from external extensions.
pub fn redact_extension_text(raw: &str) -> String {
    let safe = sanitize_log_text(raw);
    if safe.len() <= MAX_MCP_RESULT_BYTES {
        return safe;
    }
    let mut end = MAX_MCP_RESULT_BYTES;
    while end > 0 && !safe.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...[truncated {} bytes]", &safe[..end], safe.len() - end)
}

/// Sanitizes a `SKILL.md` body before injecting into an AI Agent prompt as non-authoritative guidance.
pub fn sanitize_skill_body_for_prompt(body: &str) -> String {
    let redacted = sanitize_log_text(body);
    let mut out = String::new();
    for ch in redacted.chars().take(MAX_SKILL_PROMPT_CHARS) {
        out.push(ch);
    }
    if redacted.chars().count() > MAX_SKILL_PROMPT_CHARS {
        out.push_str("\n...[skill body truncated by core budget]");
    }
    out
}

pub fn core_policy_summary() -> Value {
    serde_json::json!({
        "immutableInCore": true,
        "maxSkillPromptChars": MAX_SKILL_PROMPT_CHARS,
        "maxMcpResultBytes": MAX_MCP_RESULT_BYTES,
        "defaultReadOnlyMcp": true,
        "hardDenyCount": HARD_DENY_PATTERNS.len(),
        "writeConfirmPatternsCount": WRITE_ACTION_PATTERNS.len(),
        "guarantees": [
            "SKILL.md 仅作为领域方法论参考，不可改写步数/Token 预算或核心安全边界",
            "MCP Server 运行在独立子进程，崩溃/超时不影响 Tauri 桌面主进程",
            "敏感环境变量统一存 Windows 凭据管理器（keyring），日志与输出自动脱敏",
            "所有只读外写入/副作用工具均需人工确认，违规工具直接硬拦截"
        ]
    })
}
