//! Dual-track provider authentication:
//! 1. Local official CLI browser OAuth / device-code / QR flows (Codex, Claude Code, Gemini CLI, Doubao CLI)
//! 2. OpenRouter OAuth PKCE (loopback 127.0.0.1:0 callback, key saved straight to OS vault)
//! 3. Safe read-only HTTP connectivity probe for saved API-key/Ollama profiles.
//!
//! Security invariants:
//! - Never returns raw API keys or CLI tokens over IPC.
//! - Only `https://` URLs without embedded credentials/whitespace/control chars may be opened.
//! - All Windows subprocesses spawn with `CREATE_NO_WINDOW` (except Gemini interactive console login).

use crate::{
    Result,
    model_profiles::{self, Protocol},
    store::write_atomic,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env,
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use url::Url;
use uuid::Uuid;
use zeroize::Zeroize;

const CLI_PREF_FILE: &str = "cli-provider-pref.json";
const CLI_PROBE_DISK_CACHE_FILE: &str = "cli-providers-cache-v3.json";
const MAX_AUTH_URL_LEN: usize = 4096;
const MAX_OUTPUT_TAIL: usize = 16;
const MAX_DISCOVERED_MODELS: usize = 16;
const AUTH_TIMEOUT: Duration = Duration::from_secs(300);
const CLI_PROBE_TIMEOUT: Duration = Duration::from_secs(6);
// Native doubao.exe calls are fast when warm but its network/service startup is bursty: measured
// `auth status --verify` 1.3-16s and `model list --json` 6.5-31s. Tight timeouts flipped real logins
// to "not authenticated" and blanked the model list, so keep generous ceilings.
const DOUBAO_AUTH_TIMEOUT: Duration = Duration::from_secs(40);
const DOUBAO_MODELS_TIMEOUT: Duration = Duration::from_secs(60);
const CLI_PROBE_CACHE_TTL: Duration = Duration::from_secs(60);
const CLI_INSTALL_TIMEOUT: Duration = Duration::from_secs(360);
const CLI_UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(12);
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

static CLI_PROBE_CACHE: OnceLock<Mutex<Option<(Instant, Vec<CliProviderView>)>>> =
    OnceLock::new();
static CLI_REFRESH_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CliProbeDiskCache {
    saved_at_unix: u64,
    views: Vec<CliProviderView>,
}

fn unix_now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn load_cli_disk_cache(base: &Path) -> Option<Vec<CliProviderView>> {
    let raw = fs::read_to_string(base.join(CLI_PROBE_DISK_CACHE_FILE)).ok()?;
    let cache: CliProbeDiskCache = serde_json::from_str(&raw).ok()?;
    if cache.views.is_empty() {
        return None;
    }
    Some(cache.views)
}

fn save_cli_disk_cache(base: &Path, views: &[CliProviderView]) {
    let cache = CliProbeDiskCache {
        saved_at_unix: unix_now_secs(),
        views: views.to_vec(),
    };
    if let Ok(bytes) = serde_json::to_vec(&cache) {
        let _ = write_atomic(&base.join(CLI_PROBE_DISK_CACHE_FILE), &bytes);
    }
}

fn refresh_cli_providers_now(base: &Path) -> Vec<CliProviderView> {
    let previous = load_cli_disk_cache(base).unwrap_or_default();
    let kinds = CliProviderKind::all();
    let mut views: Vec<CliProviderView> = thread::scope(|s| {
        let handles: Vec<_> = kinds
            .into_iter()
            .map(|kind| s.spawn(move || probe_cli_provider(kind, None)))
            .collect();
        handles
            .into_iter()
            .zip(kinds)
            .map(|(h, kind)| h.join().unwrap_or_else(|_| probe_cli_provider(kind, None)))
            .collect()
    });
    // A transient model-list timeout must not wipe an already verified Doubao list.
    for view in &mut views {
        if view.id == "doubao" && view.authenticated && view.models.is_empty()
            && let Some(prev) = previous.iter().find(|p| {
                p.id == "doubao" && p.authenticated && !p.models.is_empty()
            })
        {
            view.models = prev.models.clone();
            view.model_names = prev.model_names.clone();
            view.model_efforts = prev.model_efforts.clone();
        }
    }
    sort_cli_views(&mut views);
    if let Ok(mut guard) = cli_probe_cache().lock() {
        *guard = Some((Instant::now(), views.clone()));
    }
    save_cli_disk_cache(base, &views);
    views
}

/// Signed-in providers first, then installed-but-logged-out, then not installed; popularity within each tier.
fn cli_view_sort_key(view: &CliProviderView) -> (u8, u8) {
    let state = if view.installed && view.authenticated {
        0
    } else if view.installed {
        1
    } else {
        2
    };
    let popularity = match view.id.as_str() {
        "codex" => 0,
        "claude" => 1,
        "antigravity" => 2,
        "doubao" => 3,
        "qwen" => 4,
        "opencode" => 5,
        "cursor" => 6,
        "copilot" => 7,
        "gemini" => 8,
        "grok" => 9,
        "kimi" => 10,
        "cline" => 11,
        "amp" => 12,
        "kiro" => 13,
        "droid" => 14,
        _ => u8::MAX,
    };
    (state, popularity)
}

fn sort_cli_views(views: &mut [CliProviderView]) {
    views.sort_by_key(cli_view_sort_key);
}

pub fn prewarm_cli_providers(base: PathBuf) {
    if CLI_REFRESH_IN_FLIGHT.swap(true, Ordering::AcqRel) {
        return;
    }
    let spawned = thread::Builder::new()
        .name("cli-prewarm".into())
        .spawn(move || {
            let _ = std::panic::catch_unwind(|| {
                let _ = refresh_cli_providers_now(&base);
            });
            CLI_REFRESH_IN_FLIGHT.store(false, Ordering::Release);
        });
    if spawned.is_err() {
        CLI_REFRESH_IN_FLIGHT.store(false, Ordering::Release);
    }
}

fn cli_probe_cache() -> &'static Mutex<Option<(Instant, Vec<CliProviderView>)>> {
    CLI_PROBE_CACHE.get_or_init(|| Mutex::new(None))
}

fn invalidate_cli_probe_cache() {
    if let Ok(mut guard) = cli_probe_cache().lock() {
        *guard = None;
    }
}

fn apply_cli_pref(views: &mut [CliProviderView], pref: Option<&CliPreference>) {
    for view in views {
        let is_pref = pref.is_some_and(|p| p.provider.eq_ignore_ascii_case(&view.id));
        view.preferred = is_pref && view.installed && view.authenticated;
        view.preferred_model = if view.preferred {
            pref.map(|p| p.model.clone())
        } else {
            None
        };
    }
}

// ---------------------------------------------------------------------------
// Public IPC DTOs
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CliProviderKind {
    Codex,
    Claude,
    Antigravity,
    Qwen,
    OpenCode,
    Cursor,
    Copilot,
    Doubao,
    Gemini,
    Grok,
    Kiro,
    Amp,
    Cline,
    Kimi,
    Droid,
}

impl CliProviderKind {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "codex" => Ok(Self::Codex),
            "claude" => Ok(Self::Claude),
            "antigravity" | "agy" => Ok(Self::Antigravity),
            "qwen" => Ok(Self::Qwen),
            "opencode" => Ok(Self::OpenCode),
            "cursor" => Ok(Self::Cursor),
            "copilot" => Ok(Self::Copilot),
            "doubao" | "豆包" => Ok(Self::Doubao),
            "gemini" => Ok(Self::Gemini),
            "grok" | "xai" => Ok(Self::Grok),
            "kiro" => Ok(Self::Kiro),
            "amp" => Ok(Self::Amp),
            "cline" => Ok(Self::Cline),
            "kimi" | "moonshot" => Ok(Self::Kimi),
            "droid" | "factory" => Ok(Self::Droid),
            _ => Err("不支持的本机 CLI 提供方。".into()),
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Antigravity => "antigravity",
            Self::Qwen => "qwen",
            Self::OpenCode => "opencode",
            Self::Cursor => "cursor",
            Self::Copilot => "copilot",
            Self::Doubao => "doubao",
            Self::Gemini => "gemini",
            Self::Grok => "grok",
            Self::Kiro => "kiro",
            Self::Amp => "amp",
            Self::Cline => "cline",
            Self::Kimi => "kimi",
            Self::Droid => "droid",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::Claude => "Claude Code",
            Self::Antigravity => "Antigravity",
            Self::Qwen => "Qwen Code",
            Self::OpenCode => "OpenCode",
            Self::Cursor => "Cursor CLI",
            Self::Copilot => "GitHub Copilot",
            Self::Doubao => "豆包 CLI",
            Self::Gemini => "Gemini CLI",
            Self::Grok => "Grok CLI",
            Self::Kiro => "Kiro CLI",
            Self::Amp => "Amp",
            Self::Cline => "Cline",
            Self::Kimi => "Kimi Code",
            Self::Droid => "Factory Droid",
        }
    }

    pub fn install_hint(self) -> &'static str {
        match self {
            Self::Codex => "npm i -g @openai/codex",
            Self::Claude => "npm i -g @anthropic-ai/claude-code",
            Self::Antigravity => "irm https://antigravity.google/cli/install.ps1 | iex",
            Self::Qwen => "npm i -g @qwen-code/qwen-code",
            Self::OpenCode => "npm i -g opencode-ai",
            Self::Cursor => "irm 'https://cursor.com/install?win32=true' | iex",
            Self::Copilot => "npm i -g @github/copilot",
            Self::Doubao => "npm i -g @bytedance/doubao-cli --foreground-scripts",
            Self::Gemini => "npm i -g @google/gemini-cli",
            Self::Grok => "npm i -g @xai-official/grok",
            Self::Kiro => "irm 'https://cli.kiro.dev/install.ps1' | iex",
            Self::Amp => "irm https://ampcode.com/install.ps1 | iex",
            Self::Cline => "npm i -g cline",
            Self::Kimi => "npm i -g @moonshot-ai/kimi-code",
            Self::Droid => "irm https://app.factory.ai/cli/windows | iex",
        }
    }

    pub fn supports_browser_auth(self) -> bool {
        true
    }

    pub fn supports_device_auth(self) -> bool {
        matches!(self, Self::Codex | Self::Copilot | Self::Grok | Self::Kiro | Self::Kimi)
    }

    pub fn supports_code_submit(self) -> bool {
        matches!(self, Self::Claude)
    }

    pub fn npm_package(self) -> Option<&'static str> {
        match self {
            Self::Codex => Some("@openai/codex"),
            Self::Claude => Some("@anthropic-ai/claude-code"),
            Self::Qwen => Some("@qwen-code/qwen-code"),
            Self::OpenCode => Some("opencode-ai"),
            Self::Copilot => Some("@github/copilot"),
            Self::Doubao => Some("@bytedance/doubao-cli"),
            Self::Gemini => Some("@google/gemini-cli"),
            Self::Grok => Some("@xai-official/grok"),
            Self::Cline => Some("cline"),
            Self::Kimi => Some("@moonshot-ai/kimi-code"),
            Self::Antigravity | Self::Cursor | Self::Kiro | Self::Amp | Self::Droid => None,
        }
    }

    fn self_update_args(self) -> Option<&'static [&'static str]> {
        match self {
            Self::Antigravity => Some(&["update"]),
            Self::Cursor => Some(&["update"]),
            Self::Grok => Some(&["update"]),
            Self::Kiro => Some(&["update", "--non-interactive"]),
            Self::Amp => Some(&["update"]),
            Self::Cline => Some(&["update"]),
            Self::Droid => Some(&["update"]),
            _ => None,
        }
    }

    fn version_args(self) -> &'static [&'static str] {
        match self {
            Self::Amp => &["version"],
            _ => &["--version"],
        }
    }

    fn install_plan(self) -> CliInstallPlan {
        match self {
            Self::Antigravity => CliInstallPlan::PowerShell(
                "irm https://antigravity.google/cli/install.ps1 | iex",
            ),
            Self::Cursor => {
                CliInstallPlan::PowerShell("irm 'https://cursor.com/install?win32=true' | iex")
            }
            Self::Kiro => {
                CliInstallPlan::PowerShell("irm 'https://cli.kiro.dev/install.ps1' | iex")
            }
            Self::Amp => CliInstallPlan::PowerShell("irm https://ampcode.com/install.ps1 | iex"),
            Self::Droid => {
                CliInstallPlan::PowerShell("irm https://app.factory.ai/cli/windows | iex")
            }
            _ => CliInstallPlan::Npm(
                self.npm_package().unwrap_or(""),
                matches!(self, Self::Doubao),
            ),
        }
    }

    pub fn models(self) -> &'static [&'static str] {
        match self {
            Self::Codex => &["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"],
            Self::Claude => &["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"],
            Self::Antigravity => &[
                "gemini-4-neon",
                "gemini-4-carbon",
                "gemini-helium",
                "gemini-4-hydrogen",
                "gemini-pro-orchestrator-neon",
                "gemini-pro-orchestrator",
            ],
            Self::Qwen => &["qwen3-coder-plus", "qwen3-coder-flash", "qwen3-max"],
            Self::OpenCode => &[
                "opencode/big-pickle",
                "anthropic/claude-sonnet-5-5",
                "openai/gpt-6.3-astra",
                "google/gemini-4-carbon",
            ],
            Self::Cursor => &["auto", "claude-sonnet-5-5", "gpt-6.3-astra", "gemini-4-carbon"],
            Self::Copilot => &["claude-sonnet-5-5", "gpt-6.3-astra", "gemini-4-carbon"],
            // Empty on purpose: Doubao models only ever come from the live `model list --json` response.
            Self::Doubao => &[],
            Self::Gemini => &["gemini-4-carbon", "gemini-3.8-flash", "gemini-4-neon", "gemini-helium"],
            Self::Grok => &["grok-4.5", "grok-4", "grok-code-fast-1"],
            Self::Kiro => &["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
            Self::Amp => &["medium"],
            Self::Cline => &["anthropic/claude-sonnet-5-5", "openai/gpt-6.3-astra", "google/gemini-4-carbon"],
            Self::Kimi => &["kimi-code/kimi-for-coding", "kimi-k3", "kimi-k2.5"],
            Self::Droid => &["claude-sonnet-5-5", "gpt-6.3-astra", "gemini-4-carbon"],
        }
    }

    fn all() -> [Self; 15] {
        [
            Self::Codex,
            Self::Claude,
            Self::Antigravity,
            Self::Qwen,
            Self::OpenCode,
            Self::Cursor,
            Self::Copilot,
            Self::Doubao,
            Self::Gemini,
            Self::Grok,
            Self::Kiro,
            Self::Amp,
            Self::Cline,
            Self::Kimi,
            Self::Droid,
        ]
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CliInstallPlan {
    Npm(&'static str, bool),
    PowerShell(&'static str),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliProviderView {
    pub id: String,
    pub label: String,
    pub installed: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub authenticated: bool,
    pub auth_method: Option<String>,
    pub account_hint: Option<String>,
    pub supports_browser_auth: bool,
    pub supports_device_auth: bool,
    pub supports_code_submit: bool,
    pub install_hint: String,
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub model_names: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub model_efforts: HashMap<String, Vec<String>>,
    pub preferred: bool,
    pub preferred_model: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliAuthView {
    pub session_id: String,
    pub provider_id: String,
    pub method: String,
    pub status: String,
    pub auth_url: Option<String>,
    pub device_code: Option<String>,
    pub message: String,
    pub needs_code_input: bool,
    pub output_tail: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRouterOAuthView {
    pub session_id: String,
    pub status: String,
    pub auth_url: Option<String>,
    pub message: String,
    pub profile_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpProbeResult {
    pub ok: bool,
    pub status_code: Option<u16>,
    pub latency_ms: u64,
    pub message: String,
    pub discovered_models: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliInstallResult {
    pub provider_id: String,
    pub ok: bool,
    pub message: String,
    pub output_tail: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliUpdateView {
    pub provider_id: String,
    pub current_version: Option<String>,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub check_supported: bool,
    pub source: String,
    pub message: String,
    pub update_command: Option<String>,
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

pub fn base64url_nopad(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
    }
    out
}

pub fn pkce_s256_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64url_nopad(&digest)
}

pub fn validate_external_https_url(raw: &str) -> Result<String> {
    let s = raw.trim();
    if s.is_empty()
        || s.len() > MAX_AUTH_URL_LEN
        || s.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("仅支持打开合法的 HTTPS 链接。".into());
    }
    let url = Url::parse(s).map_err(|_| "链接格式无效。".to_string())?;
    if url.scheme() != "https"
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("出于安全考虑，仅允许在浏览器打开不含账号凭据的 HTTPS 链接。".into());
    }
    Ok(url.into())
}

pub fn strip_ansi(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b'[' => {
                    i += 2;
                    while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                        i += 1;
                    }
                    if i < bytes.len() {
                        i += 1;
                    }
                    continue;
                }
                b']' => {
                    i += 2;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                }
                _ => {
                    i += 2;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub fn extract_allowed_https_url(text: &str) -> Option<String> {
    const PREFERRED_HOSTS: &[&str] = &[
        "auth.openai.com",
        "chatgpt.com",
        "platform.openai.com",
        "claude.ai",
        "console.anthropic.com",
        "accounts.google.com",
        "antigravity.google",
        "openrouter.ai",
        "github.com",
        "cursor.com",
        "qwen.ai",
        "dashscope.aliyuncs.com",
        "opencode.ai",
        "x.ai",
        "grok.com",
        "kiro.dev",
        "app.kiro.dev",
        "kimi.com",
        "moonshot.cn",
        "cline.bot",
        "ampcode.com",
        "factory.ai",
        "app.factory.ai",
    ];
    let clean = strip_ansi(text);
    let mut fallback: Option<String> = None;
    for raw_tok in clean.split_whitespace() {
        let Some(pos) = raw_tok.find("https://") else {
            continue;
        };
        let trimmed = raw_tok[pos..].trim_end_matches(|c: char| {
            matches!(c, ')' | ']' | '}' | ',' | '.' | ';' | '\'' | '"' | '>' | '`' | '|')
        });
        let Ok(normalized) = validate_external_https_url(trimmed) else {
            continue;
        };
        if let Ok(parsed) = Url::parse(&normalized)
            && let Some(host) = parsed.host_str()
        {
            let lower_host = host.to_ascii_lowercase();
            if PREFERRED_HOSTS
                .iter()
                .any(|h| lower_host == *h || lower_host.ends_with(&format!(".{h}")))
            {
                return Some(normalized);
            }
            let lower_url = normalized.to_ascii_lowercase();
            if fallback.is_none()
                && ["auth", "login", "oauth", "device", "signin", "authorize"]
                    .iter()
                    .any(|kw| lower_url.contains(kw))
            {
                fallback = Some(normalized);
            }
        }
    }
    fallback
}

pub fn extract_device_code(text: &str) -> Option<String> {
    let clean = strip_ansi(text);
    for raw in clean.split_whitespace() {
        let tok = raw.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-');
        let parts: Vec<&str> = tok.split('-').collect();
        if parts.len() == 2
            && (4..=6).contains(&parts[0].len())
            && (4..=6).contains(&parts[1].len())
            && parts.iter().all(|p| {
                p.bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            })
            && tok.bytes().any(|b| b.is_ascii_digit() || b.is_ascii_uppercase())
        {
            return Some(tok.to_owned());
        }
    }
    // Some providers print a single-block code on a line that labels it explicitly (e.g. "code: AB12CD").
    let lower = clean.to_ascii_lowercase();
    if lower.contains("code") || lower.contains("验证码") || lower.contains("设备码") {
        for raw in clean.split_whitespace() {
            let tok = raw.trim_matches(|c: char| !c.is_ascii_alphanumeric());
            if (4..=8).contains(&tok.len())
                && tok.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                && tok.bytes().any(|b| b.is_ascii_digit())
                && tok.bytes().any(|b| b.is_ascii_uppercase())
            {
                return Some(tok.to_owned());
            }
        }
    }
    None
}

fn sanitize_line(raw: &str) -> String {
    let clean = strip_ansi(raw).replace('\r', "");
    let trimmed = clean.trim();
    let max_chars = 220;
    if trimmed.chars().count() > max_chars {
        trimmed.chars().take(max_chars).collect()
    } else {
        trimmed.to_owned()
    }
}

fn sanitize_discovered_model(protocol: Protocol, raw: &str) -> Option<String> {
    let s = raw.trim();
    let s = if protocol == Protocol::Gemini {
        s.strip_prefix("models/").unwrap_or(s)
    } else {
        s
    };
    if s.is_empty() || s.len() > 150 || s.contains("::") {
        return None;
    }
    let allowed = |b: u8| {
        b.is_ascii_alphanumeric()
            || (if protocol == Protocol::Gemini {
                b"-._".as_slice()
            } else {
                b"-._/:+".as_slice()
            })
            .contains(&b)
    };
    if !s.bytes().all(allowed) {
        return None;
    }
    if !s.split('/').all(|p| !matches!(p, "" | "." | "..")) {
        return None;
    }
    Some(s.to_owned())
}

// ---------------------------------------------------------------------------
// External browser launcher
// ---------------------------------------------------------------------------

pub fn open_external_https(raw: &str) -> Result<String> {
    let clean = validate_external_https_url(raw)?;
    #[cfg(all(windows, feature = "desktop"))]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::{
            Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
            core::PCWSTR,
        };
        let op: Vec<u16> = std::ffi::OsStr::new("open")
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let target: Vec<u16> = std::ffi::OsStr::new(&clean)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let rc = unsafe {
            ShellExecuteW(
                None,
                PCWSTR(op.as_ptr()),
                PCWSTR(target.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (rc.0 as isize) <= 32 {
            return Err("无法调用系统默认浏览器打开链接。".into());
        }
        return Ok(clean);
    }
    #[cfg(all(windows, not(feature = "desktop")))]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("rundll32.exe");
        cmd.args(["url.dll,FileProtocolHandler", &clean])
            .creation_flags(CREATE_NO_WINDOW);
        cmd.spawn()
            .map_err(|_| "无法调用系统默认浏览器打开链接。".to_string())?;
        return Ok(clean);
    }
    #[cfg(not(windows))]
    {
        Err("当前平台不支持自动打开浏览器，请手动复制链接。".into())
    }
}

// ---------------------------------------------------------------------------
// Local CLI probing & preference persistence
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CliPreference {
    provider: String,
    model: String,
}

fn load_cli_pref(base: &Path) -> Option<CliPreference> {
    let raw = fs::read_to_string(base.join(CLI_PREF_FILE)).ok()?;
    let pref: CliPreference = serde_json::from_str(&raw).ok()?;
    CliProviderKind::parse(&pref.provider).ok()?;
    if pref.model.trim().is_empty() {
        return None;
    }
    Some(pref)
}

fn save_cli_pref(base: &Path, pref: Option<&CliPreference>) -> Result<()> {
    let path = base.join(CLI_PREF_FILE);
    match pref {
        Some(p) => {
            let bytes = serde_json::to_vec_pretty(p).map_err(|_| "无法序列化 CLI 偏好。".to_string())?;
            write_atomic(&path, &bytes).map_err(|_| "无法保存 CLI 偏好。".into())
        }
        None => {
            if path.exists() {
                let _ = fs::remove_file(&path);
            }
            Ok(())
        }
    }
}

fn is_cmd_script(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
}

fn build_cli_command(bin: &Path, args: &[&str]) -> Command {
    let mut cmd = if cfg!(windows) && is_cmd_script(bin) {
        let mut c = Command::new("cmd.exe");
        c.arg("/C").arg(bin).args(args);
        c
    } else {
        let mut c = Command::new(bin);
        c.args(args);
        c
    };
    if bin
        .file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("doubao"))
    {
        // Skip the Node shim's npm update check when a .cmd shim is used as fallback.
        cmd.env("DOUBAO_CLI_NO_UPDATE_CHECK", "1");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn find_cli_binary(kind: CliProviderKind) -> Option<PathBuf> {
    // Prefer the native Doubao runtime over the npm .cmd shim: the shim spawns node + runs an update
    // check, which turned a 1.2s auth probe into 5s+ and a 6.5s model fetch into 69s.
    if kind == CliProviderKind::Doubao
        && let Some(local) = env::var_os("LOCALAPPDATA")
    {
        let native = PathBuf::from(local)
            .join("doubao_cli")
            .join("app")
            .join("current")
            .join(if cfg!(windows) { "doubao.exe" } else { "doubao" });
        if native.is_file() {
            return Some(native);
        }
    }
    let names: &[&str] = match kind {
        CliProviderKind::Antigravity => &["agy"],
        CliProviderKind::Cursor => &["cursor-agent"],
        CliProviderKind::Kiro => &["kiro-cli"],
        _ => &[kind.id()],
    };
    let exts: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            for name in names {
                for ext in exts {
                    let candidate = dir.join(format!("{name}{ext}"));
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        }
    }
    #[cfg(windows)]
    {
        let mut extra: Vec<PathBuf> = Vec::new();
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            let p = PathBuf::from(local);
            match kind {
                CliProviderKind::Codex => {
                    extra.push(
                        p.join("Programs")
                            .join("OpenAI")
                            .join("Codex")
                            .join("bin")
                            .join("codex.exe"),
                    );
                }
                CliProviderKind::Antigravity => {
                    extra.push(p.join("agy").join("bin").join("agy.exe"));
                }
                CliProviderKind::Qwen => {
                    extra.push(p.join("qwen-code").join("bin").join("qwen.cmd"));
                    extra.push(p.join("qwen-code").join("bin").join("qwen.exe"));
                }
                CliProviderKind::OpenCode => {
                    extra.push(p.join("opencode").join("opencode.exe"));
                }
                CliProviderKind::Cursor => {
                    extra.push(p.join("cursor-agent").join("cursor-agent.exe"));
                }
                CliProviderKind::Copilot => {
                    extra.push(
                        p.join("Programs")
                            .join("GitHub Copilot CLI")
                            .join("copilot.exe"),
                    );
                }
                CliProviderKind::Kiro => {
                    for dir in ["Kiro CLI", "Kiro-Cli", "KiroCli", "Kiro"] {
                        extra.push(p.join("Programs").join(dir).join("kiro-cli.exe"));
                        extra.push(p.join("Programs").join(dir).join("bin").join("kiro-cli.exe"));
                    }
                    if let Some(program_files) = env::var_os("ProgramFiles") {
                        extra.push(
                            PathBuf::from(&program_files)
                                .join("Kiro-Cli")
                                .join("kiro-cli.exe"),
                        );
                        extra.push(
                            PathBuf::from(program_files)
                                .join("Kiro CLI")
                                .join("kiro-cli.exe"),
                        );
                    }
                }
                CliProviderKind::Amp => {
                    extra.push(p.join("amp").join("bin").join("amp.exe"));
                    extra.push(p.join("ampcode").join("bin").join("amp.exe"));
                    extra.push(p.join("Programs").join("Amp").join("amp.exe"));
                    extra.push(p.join("Programs").join("ampcode").join("amp.exe"));
                }
                CliProviderKind::Droid => {
                    extra.push(p.join("Programs").join("Droid").join("droid.exe"));
                    extra.push(p.join("Programs").join("Factory").join("droid.exe"));
                }
                _ => {}
            }
        }
        if let Some(profile) = env::var_os("USERPROFILE") {
            let p = PathBuf::from(profile);
            match kind {
                CliProviderKind::Claude => {
                    extra.push(p.join(".local").join("bin").join("claude.exe"));
                }
                CliProviderKind::Antigravity => {
                    extra.push(p.join(".local").join("bin").join("agy.exe"));
                }
                CliProviderKind::OpenCode => {
                    extra.push(p.join(".opencode").join("bin").join("opencode.exe"));
                    extra.push(p.join(".local").join("bin").join("opencode.exe"));
                }
                CliProviderKind::Cursor => {
                    extra.push(p.join(".local").join("bin").join("cursor-agent.exe"));
                }
                CliProviderKind::Gemini => {
                    extra.push(p.join(".local").join("bin").join("gemini.exe"));
                    extra.push(p.join(".gemini").join("bin").join("gemini.exe"));
                }
                CliProviderKind::Grok => {
                    extra.push(p.join(".local").join("bin").join("grok.exe"));
                    extra.push(p.join(".grok").join("bin").join("grok.exe"));
                }
                CliProviderKind::Kiro => {
                    extra.push(p.join(".local").join("bin").join("kiro-cli.exe"));
                    extra.push(p.join(".kiro").join("bin").join("kiro-cli.exe"));
                }
                CliProviderKind::Amp => {
                    extra.push(p.join(".local").join("bin").join("amp.exe"));
                    extra.push(p.join(".amp").join("bin").join("amp.exe"));
                }
                CliProviderKind::Cline => {
                    extra.push(p.join(".local").join("bin").join("cline.exe"));
                }
                CliProviderKind::Kimi => {
                    extra.push(p.join(".local").join("bin").join("kimi.exe"));
                    extra.push(p.join(".kimi-code").join("bin").join("kimi.exe"));
                }
                CliProviderKind::Droid => {
                    extra.push(p.join(".local").join("bin").join("droid.exe"));
                    extra.push(p.join(".factory").join("bin").join("droid.exe"));
                }
                _ => {}
            }
        }
        if let Some(appdata) = env::var_os("APPDATA") {
            let p = PathBuf::from(appdata).join("npm");
            for name in names {
                extra.push(p.join(format!("{name}.cmd")));
                extra.push(p.join(format!("{name}.exe")));
            }
        }
        for candidate in extra {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn kill_child_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("taskkill.exe");
        cmd.args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn run_cli_capture_split(bin: &Path, args: &[&str], timeout: Duration) -> (bool, String, String) {
    let mut cmd = build_cli_command(bin, args);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let Ok(mut child) = cmd.spawn() else {
        return (false, String::new(), String::new());
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let t_out = thread::spawn(move || {
        let mut buf = String::new();
        if let Some(s) = stdout {
            let _ = s.take(16 * 1024).read_to_string(&mut buf);
        }
        buf
    });
    let t_err = thread::spawn(move || {
        let mut buf = String::new();
        if let Some(s) = stderr {
            let _ = s.take(16 * 1024).read_to_string(&mut buf);
        }
        buf
    });
    let deadline = Instant::now() + timeout;
    let mut exited_ok = false;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exited_ok = status.success();
                break;
            }
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(40));
            }
            _ => {
                kill_child_tree(&mut child);
                break;
            }
        }
    }
    let out = t_out.join().unwrap_or_default();
    let err = t_err.join().unwrap_or_default();
    let out_clean = strip_ansi(&out);
    let combined = strip_ansi(&format!("{out}\n{err}"));
    (exited_ok, out_clean, combined)
}

fn run_cli_capture(bin: &Path, args: &[&str], timeout: Duration) -> (bool, String) {
    let (ok, _, combined) = run_cli_capture_split(bin, args, timeout);
    (ok, combined)
}

fn valid_cli_model_slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 120
        && !s.contains("::")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._/:+".contains(&b))
        && s.split('/').all(|p| !matches!(p, "" | "." | ".."))
}

const EFFORT_ORDER: &[&str] = &["low", "medium", "high", "xhigh", "max", "ultra"];

pub fn strip_effort_suffix(slug: &str) -> (&str, Option<&'static str>) {
    for (suffix, effort) in [
        ("-xhigh", "xhigh"),
        ("-high", "high"),
        ("-medium", "medium"),
        ("-low", "low"),
        ("-max", "max"),
        ("-none", "none"),
    ] {
        if let Some(base) = slug.strip_suffix(suffix)
            && !base.is_empty()
        {
            return (base, Some(effort));
        }
    }
    (slug, None)
}

fn sort_efforts(efforts: &mut Vec<String>) {
    efforts.sort_by_key(|e| {
        EFFORT_ORDER
            .iter()
            .position(|known| *known == e.as_str())
            .unwrap_or(usize::MAX)
    });
    efforts.dedup();
}

pub fn parse_codex_models_cache(raw: &str) -> (Vec<String>, HashMap<String, Vec<String>>) {
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return (Vec::new(), HashMap::new());
    };
    let Some(arr) = parsed.get("models").and_then(Value::as_array) else {
        return (Vec::new(), HashMap::new());
    };
    let mut out = Vec::new();
    let mut efforts_map: HashMap<String, Vec<String>> = HashMap::new();
    for item in arr {
        if item.get("visibility").and_then(Value::as_str) != Some("list") {
            continue;
        }
        if let Some(slug) = item.get("slug").and_then(Value::as_str).map(str::trim)
            && valid_cli_model_slug(slug)
            && !out.iter().any(|existing: &String| existing == slug)
        {
            let mut levels = Vec::new();
            if let Some(raw_levels) = item.get("supported_reasoning_levels").and_then(Value::as_array) {
                for lv in raw_levels {
                    if let Some(eff) = lv.get("effort").and_then(Value::as_str).map(str::trim)
                        && EFFORT_ORDER.contains(&eff)
                    {
                        levels.push(eff.to_owned());
                    }
                }
            }
            sort_efforts(&mut levels);
            if !levels.is_empty() {
                efforts_map.insert(slug.to_owned(), levels);
            }
            out.push(slug.to_owned());
            if out.len() >= 12 {
                break;
            }
        }
    }
    (out, efforts_map)
}

fn load_codex_local_models() -> (Vec<String>, HashMap<String, Vec<String>>) {
    let Some(home) = user_home_dir() else {
        return (Vec::new(), HashMap::new());
    };
    let Ok(raw) = fs::read_to_string(home.join(".codex").join("models_cache.json")) else {
        return (Vec::new(), HashMap::new());
    };
    parse_codex_models_cache(&raw)
}

pub fn parse_agy_models_stdout(raw: &str) -> (Vec<String>, HashMap<String, Vec<String>>) {
    let clean = strip_ansi(raw);
    let mut out: Vec<String> = Vec::new();
    let mut efforts_map: HashMap<String, Vec<String>> = HashMap::new();
    for line in clean.lines() {
        let Some(first) = line.split(['\t', ' ']).find(|tok| !tok.trim().is_empty()) else {
            continue;
        };
        let slug = first.trim();
        if !slug.starts_with("gemini-") || !valid_cli_model_slug(slug) {
            continue;
        }
        let (base, effort) = strip_effort_suffix(slug);
        if !out.iter().any(|existing| existing == base) {
            if out.len() >= 16 {
                continue;
            }
            out.push(base.to_owned());
            efforts_map.entry(base.to_owned()).or_default();
        }
        if let Some(eff) = effort
            && EFFORT_ORDER.contains(&eff)
        {
            let entry = efforts_map.entry(base.to_owned()).or_default();
            if !entry.iter().any(|e| e == eff) {
                entry.push(eff.to_owned());
            }
        }
    }
    for levels in efforts_map.values_mut() {
        sort_efforts(levels);
    }
    (out, efforts_map)
}

fn default_cli_model_efforts(kind: CliProviderKind, models: &[String]) -> HashMap<String, Vec<String>> {
    let mut map = HashMap::new();
    match kind {
        CliProviderKind::Codex => {
            let defaults: Vec<String> = EFFORT_ORDER.iter().map(|s| (*s).to_owned()).collect();
            for m in models {
                map.insert(m.clone(), defaults.clone());
            }
        }
        CliProviderKind::Antigravity => {
            for m in models {
                let levels: &[&str] = if m.starts_with("gemini-pro-orchestrator") {
                    &[]
                } else if m.contains("carbon") {
                    &["low", "medium", "high"]
                } else {
                    &["low", "medium", "high", "xhigh"]
                };
                map.insert(m.clone(), levels.iter().map(|s| (*s).to_owned()).collect());
            }
        }
        CliProviderKind::Doubao => {
            let defaults: Vec<String> = ["low", "medium", "high"].iter().map(|s| (*s).to_owned()).collect();
            for m in models {
                map.insert(m.clone(), defaults.clone());
            }
        }
        _ => {}
    }
    map
}

fn user_home_dir() -> Option<PathBuf> {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
}

fn non_empty_file(path: &Path) -> bool {
    path.metadata().is_ok_and(|m| m.is_file() && m.len() > 2)
}

fn qwen_creds_present() -> bool {
    if env::var("DASHSCOPE_API_KEY").is_ok_and(|v| !v.trim().is_empty()) {
        return true;
    }
    let Some(home) = user_home_dir() else {
        return false;
    };
    let dir = home.join(".qwen");
    if non_empty_file(&dir.join("oauth_creds.json"))
        || non_empty_file(&dir.join("credentials.json"))
    {
        return true;
    }
    if let Ok(raw) = fs::read_to_string(dir.join("settings.json")) {
        let lower = raw.to_ascii_lowercase();
        if lower.contains("\"selectedauthtype\"")
            || lower.contains("\"oauth\"")
            || lower.contains("\"apikey\"")
        {
            return true;
        }
    }
    false
}

fn opencode_creds_present() -> bool {
    if let Some(home) = user_home_dir()
        && non_empty_file(&home.join(".local").join("share").join("opencode").join("auth.json"))
    {
        return true;
    }
    if let Some(appdata) = env::var_os("APPDATA")
        && non_empty_file(&PathBuf::from(appdata).join("opencode").join("auth.json"))
    {
        return true;
    }
    false
}

fn copilot_creds_present() -> bool {
    let Some(home) = user_home_dir() else {
        return false;
    };
    if non_empty_file(&home.join(".config").join("github-copilot").join("apps.json")) {
        return true;
    }
    if let Ok(raw) = fs::read_to_string(home.join(".copilot").join("config.json")) {
        let lower = raw.to_ascii_lowercase();
        if lower.contains("oauth") || lower.contains("token") || lower.contains("\"user\"") {
            return true;
        }
    }
    false
}

fn env_non_empty(name: &str) -> bool {
    env::var(name).is_ok_and(|v| !v.trim().is_empty())
}

fn file_contains_any(path: &Path, needles: &[&str]) -> bool {
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    let lower = raw.to_ascii_lowercase();
    needles.iter().any(|needle| lower.contains(needle))
}

fn gemini_creds_present() -> bool {
    if env_non_empty("GEMINI_API_KEY") || env_non_empty("GOOGLE_API_KEY") {
        return true;
    }
    user_home_dir().is_some_and(|home| {
        non_empty_file(&home.join(".gemini").join("oauth_creds.json"))
    })
}

fn grok_creds_present() -> bool {
    if env_non_empty("XAI_API_KEY") {
        return true;
    }
    user_home_dir().is_some_and(|home| {
        let dir = home.join(".grok");
        non_empty_file(&dir.join("auth.json"))
            || non_empty_file(&dir.join("credentials.json"))
            || non_empty_file(&dir.join("oauth.json"))
    })
}

fn cline_creds_present() -> bool {
    let Some(home) = user_home_dir() else {
        return false;
    };
    let roots = [
        home.join(".cline").join("data"),
        home.join(".cline").join("data").join("settings"),
    ];
    for root in roots {
        for name in ["providers.json", "secrets.json", "globalState.json", "auth.json"] {
            let path = root.join(name);
            if file_contains_any(
                &path,
                &["apikey", "api_key", "token", "access", "oauth", "refresh", "provider"],
            ) {
                return true;
            }
        }
    }
    false
}

fn kimi_creds_present() -> bool {
    if env_non_empty("MOONSHOT_API_KEY") {
        return true;
    }
    let Some(home) = user_home_dir() else {
        return false;
    };
    let dir = home.join(".kimi-code").join("credentials");
    let Ok(entries) = fs::read_dir(&dir) else {
        return false;
    };
    entries
        .flatten()
        .any(|entry| entry.path().is_file() && non_empty_file(&entry.path()))
}

fn droid_creds_present() -> bool {
    if env_non_empty("FACTORY_API_KEY") {
        return true;
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(home) = user_home_dir() {
        roots.push(home.join(".factory"));
    }
    if let Some(appdata) = env::var_os("APPDATA") {
        roots.push(PathBuf::from(appdata).join("factory"));
    }
    for root in roots {
        for name in ["auth.json", "credentials.json", "token.json", ".auth.json"] {
            if non_empty_file(&root.join(name)) {
                return true;
            }
        }
        if file_contains_any(
            &root.join("settings.json"),
            &["\"apikey\"", "\"api_key\"", "\"authtoken\"", "\"access_token\"", "\"oauth\""],
        ) {
            return true;
        }
    }
    false
}

fn amp_account_hint_from(combined: &str) -> Option<String> {
    let clean = combined.trim();
    if clean.is_empty() {
        return None;
    }
    let lower = clean.to_ascii_lowercase();
    if lower.contains("no accounts")
        || lower.contains("no saved")
        || lower.contains("not logged in")
        || lower.contains("not signed in")
    {
        return None;
    }
    let first = clean
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|l| l.chars().take(80).collect::<String>());
    if first.as_deref().is_some_and(|l| {
        let low = l.to_ascii_lowercase();
        low.contains("account") || low.contains('@') || low.contains("signed in") || low.contains("logged in")
    }) {
        return first;
    }
    None
}

fn doubao_auth_output_ok(combined: &str) -> bool {
    let lower = combined.to_ascii_lowercase();
    (combined.contains("登录成功")
        || combined.contains("已登录")
        || lower.contains("logged in"))
        && !combined.contains("未登录")
        && !lower.contains("not logged in")
}

fn doubao_home_roots() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(local) = env::var_os("LOCALAPPDATA") {
        roots.push(PathBuf::from(local).join("doubao_cli").join("doubao-cli-pc-login"));
    }
    if let Some(home) = env::var_os("HOME") {
        roots.push(
            PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("doubao_cli")
                .join("doubao-cli-pc-login"),
        );
    }
    roots
}

/// Snapshot of every Doubao session file (path + size + mtime). Login success is only accepted when
/// this snapshot changes after `doubao login` starts, so a pre-existing session (or another account's
/// stale login dir) can never flip the UI to "已认证" without an actual new login.
fn doubao_session_fingerprint() -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    for root in doubao_home_roots() {
        let Ok(entries) = fs::read_dir(&root) else { continue };
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let session = dir.join("session");
            let Ok(meta) = fs::metadata(&session) else { continue };
            if !meta.is_file() || meta.len() == 0 {
                continue;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            parts.push(format!("{}:{}:{}", session.display(), meta.len(), mtime));
        }
    }
    parts.sort();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("|"))
    }
}

pub fn parse_doubao_models_stdout(
    raw: &str,
) -> (Vec<String>, HashMap<String, String>, HashMap<String, Vec<String>>) {
    let clean = strip_ansi(raw);
    let mut out: Vec<String> = Vec::new();
    let mut names_map: HashMap<String, String> = HashMap::new();
    let mut efforts_map: HashMap<String, Vec<String>> = HashMap::new();
    for line in clean.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if obj.get("type").and_then(Value::as_str) != Some("result") {
            continue;
        }
        if obj.get("is_error").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(result) = obj.get("result") else { continue };
        if result.get("type").and_then(Value::as_str) != Some("model_list") {
            continue;
        }
        let Some(models) = result.get("models").and_then(Value::as_array) else { continue };
        for item in models {
            let Some(id) = item.get("id").and_then(Value::as_str).map(str::trim) else { continue };
            if !valid_cli_model_slug(id) || out.iter().any(|existing| existing == id) {
                continue;
            }
            if out.len() >= 32 {
                break;
            }
            let mut levels = Vec::new();
            if let Some(raw_levels) = item.get("efforts").and_then(Value::as_array) {
                for lv in raw_levels {
                    if let Some(eff) = lv.as_str().map(str::trim)
                        && EFFORT_ORDER.contains(&eff)
                    {
                        levels.push(eff.to_owned());
                    }
                }
            }
            sort_efforts(&mut levels);
            if !levels.is_empty() {
                efforts_map.insert(id.to_owned(), levels);
            }
            let raw_name = item
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|n| !n.is_empty() && !n.chars().any(char::is_control))
                .map(|n| n.chars().take(80).collect::<String>());
            let label = raw_name
                .map(|n| n.strip_prefix("person-").unwrap_or(&n).to_owned())
                .unwrap_or_else(|| id.strip_prefix("person-").unwrap_or(id).to_owned());
            names_map.insert(id.to_owned(), label);
            out.push(id.to_owned());
        }
        break;
    }
    (out, names_map, efforts_map)
}

fn probe_cli_provider(kind: CliProviderKind, pref: Option<&CliPreference>) -> CliProviderView {
    let is_preferred = pref.is_some_and(|p| p.provider.eq_ignore_ascii_case(kind.id()));
    let preferred_model = if is_preferred {
        pref.map(|p| p.model.clone())
    } else {
        None
    };
    let Some(bin) = find_cli_binary(kind) else {
        return CliProviderView {
            id: kind.id().to_owned(),
            label: kind.label().to_owned(),
            installed: false,
            binary_path: None,
            version: None,
            authenticated: false,
            auth_method: None,
            account_hint: None,
            supports_browser_auth: kind.supports_browser_auth(),
            supports_device_auth: kind.supports_device_auth(),
            supports_code_submit: kind.supports_code_submit(),
            install_hint: kind.install_hint().to_owned(),
            models: kind.models().iter().map(|s| (*s).to_owned()).collect(),
            model_names: HashMap::new(),
            model_efforts: HashMap::new(),
            preferred: is_preferred,
            preferred_model,
        };
    };

    let bin_ref = &bin;
    let ((ver_ok, ver_raw), (authenticated, auth_method, account_hint)) = thread::scope(|s| {
        let ver_handle = s.spawn(move || run_cli_capture(bin_ref, kind.version_args(), CLI_PROBE_TIMEOUT));
        let auth_result = match kind {
            CliProviderKind::Codex => {
                // Note: `codex login status` prints "Logged in using ChatGPT" to stderr.
                let (ok, combined) = run_cli_capture(bin_ref, &["login", "status"], CLI_PROBE_TIMEOUT);
                let lower = combined.to_ascii_lowercase();
                let logged_in = ok && lower.contains("logged in") && !lower.contains("not logged in");
                if logged_in {
                    let method = if lower.contains("chatgpt") {
                        "chatgpt"
                    } else if lower.contains("api key") {
                        "api_key"
                    } else {
                        "oauth"
                    };
                    let hint = if method == "chatgpt" {
                        "ChatGPT 账号已登录"
                    } else if method == "api_key" {
                        "API Key 模式已登录"
                    } else {
                        "已登录"
                    };
                    (true, Some(method.to_owned()), Some(hint.to_owned()))
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::Claude => {
                let (ok, combined) = run_cli_capture(bin_ref, &["auth", "status"], CLI_PROBE_TIMEOUT);
                let lower = combined.to_ascii_lowercase();
                let logged_in = ok
                    && (lower.contains("\"loggedin\":true")
                        || lower.contains("\"loggedin\": true")
                        || (lower.contains("logged in") && !lower.contains("not logged in")));
                if logged_in {
                    (true, Some("oauth".to_owned()), Some("Claude 账号已登录".to_owned()))
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::Antigravity => {
                let (ok, combined) = run_cli_capture(bin_ref, &["login", "--status"], CLI_PROBE_TIMEOUT);
                if ok {
                    let hint = combined
                        .lines()
                        .map(str::trim)
                        .find(|l| !l.is_empty())
                        .map(|l| {
                            l.strip_prefix("Signed in as ")
                                .unwrap_or(l)
                                .trim_end_matches('.')
                                .chars()
                                .take(80)
                                .collect::<String>()
                        })
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "Google OAuth 已登录".to_owned());
                    (true, Some("oauth".to_owned()), Some(hint))
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::Qwen => {
                if qwen_creds_present() {
                    (
                        true,
                        Some("oauth".to_owned()),
                        Some("检测到本机 Qwen Code 认证信息".to_owned()),
                    )
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::OpenCode => {
                if opencode_creds_present() {
                    (
                        true,
                        Some("oauth".to_owned()),
                        Some("检测到本机 OpenCode 认证凭据".to_owned()),
                    )
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::Cursor => {
                let (ok, combined) = run_cli_capture(bin_ref, &["status"], CLI_PROBE_TIMEOUT);
                let lower = combined.to_ascii_lowercase();
                let logged_in = ok && lower.contains("logged in") && !lower.contains("not logged in");
                if logged_in {
                    (true, Some("oauth".to_owned()), Some("Cursor 账号已登录".to_owned()))
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::Copilot => {
                if copilot_creds_present() {
                    (
                        true,
                        Some("oauth".to_owned()),
                        Some("检测到 GitHub Copilot 登录凭据".to_owned()),
                    )
                } else {
                    let (ok, combined) = run_cli_capture(bin_ref, &["auth", "status"], CLI_PROBE_TIMEOUT);
                    let lower = combined.to_ascii_lowercase();
                    let logged_in = ok && lower.contains("logged in") && !lower.contains("not logged in");
                    if logged_in {
                        (true, Some("oauth".to_owned()), Some("GitHub 账号已登录".to_owned()))
                    } else {
                        (false, None, None)
                    }
                }
            }
            CliProviderKind::Doubao => {
                // `--verify` checks the credential with the server instead of trusting a local file.
                let (ok, combined) =
                    run_cli_capture(bin_ref, &["auth", "status", "--verify"], DOUBAO_AUTH_TIMEOUT);
                if ok && doubao_auth_output_ok(&combined) {
                    (true, Some("oauth".to_owned()), Some("豆包账号已登录".to_owned()))
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::Gemini => {
                if gemini_creds_present() {
                    (
                        true,
                        Some("oauth".to_owned()),
                        Some("检测到本机 Gemini CLI 认证信息".to_owned()),
                    )
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::Grok => {
                if grok_creds_present() {
                    (
                        true,
                        Some("oauth".to_owned()),
                        Some("检测到 xAI 账号登录凭据".to_owned()),
                    )
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::Kiro => {
                let (ok, combined) = run_cli_capture(bin_ref, &["whoami"], CLI_PROBE_TIMEOUT);
                let lower = combined.to_ascii_lowercase();
                let logged_in = ok
                    && !lower.contains("not logged in")
                    && !lower.contains("not authenticated")
                    && !lower.contains("login required")
                    && !lower.contains("no active")
                    && combined.trim().lines().any(|l| !l.trim().is_empty());
                if logged_in {
                    let hint = combined
                        .lines()
                        .map(str::trim)
                        .find(|l| !l.is_empty() && !l.eq_ignore_ascii_case("logged in"))
                        .map(|l| l.chars().take(80).collect::<String>())
                        .unwrap_or_else(|| "AWS 账号已登录".to_owned());
                    (true, Some("oauth".to_owned()), Some(hint))
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::Amp => {
                if env_non_empty("AMP_API_KEY") {
                    (true, Some("api_key".to_owned()), Some("AMP_API_KEY 已配置".to_owned()))
                } else {
                    let (ok, combined) =
                        run_cli_capture(bin_ref, &["account", "list"], CLI_PROBE_TIMEOUT);
                    let hint = if ok { amp_account_hint_from(&combined) } else { None };
                    if let Some(hint) = hint {
                        (true, Some("oauth".to_owned()), Some(hint))
                    } else {
                        (false, None, None)
                    }
                }
            }
            CliProviderKind::Cline => {
                if cline_creds_present() {
                    (
                        true,
                        Some("oauth".to_owned()),
                        Some("检测到 Cline CLI 已配置的模型提供方".to_owned()),
                    )
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::Kimi => {
                if kimi_creds_present() {
                    (
                        true,
                        Some("oauth".to_owned()),
                        Some("检测到 Kimi Code 登录凭据".to_owned()),
                    )
                } else {
                    (false, None, None)
                }
            }
            CliProviderKind::Droid => {
                if droid_creds_present() {
                    (
                        true,
                        Some("oauth".to_owned()),
                        Some("检测到 Factory 账号登录凭据".to_owned()),
                    )
                } else {
                    (false, None, None)
                }
            }
        };
        let ver_result = ver_handle.join().unwrap_or_else(|_| (false, String::new()));
        (ver_result, auth_result)
    });
    let version = if ver_ok {
        ver_raw
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .map(|l| l.chars().take(80).collect::<String>())
    } else {
        None
    };

    let (models, model_names, model_efforts): (
        Vec<String>,
        HashMap<String, String>,
        HashMap<String, Vec<String>>,
    ) = match kind {
        CliProviderKind::Codex => {
            let (live, efforts) = load_codex_local_models();
            if live.is_empty() {
                let fallback: Vec<String> = kind.models().iter().map(|s| (*s).to_owned()).collect();
                let fb_efforts = default_cli_model_efforts(kind, &fallback);
                (fallback, HashMap::new(), fb_efforts)
            } else {
                (live, HashMap::new(), efforts)
            }
        }
        CliProviderKind::Antigravity if authenticated => {
            let (_ok, stdout, _combined) =
                run_cli_capture_split(&bin, &["models"], Duration::from_secs(4));
            let (live, efforts) = parse_agy_models_stdout(&stdout);
            if live.is_empty() {
                let fallback: Vec<String> = kind.models().iter().map(|s| (*s).to_owned()).collect();
                let fb_efforts = default_cli_model_efforts(kind, &fallback);
                (fallback, HashMap::new(), fb_efforts)
            } else {
                (live, HashMap::new(), efforts)
            }
        }
        CliProviderKind::Doubao if authenticated => {
            let (_ok, stdout, _combined) =
                run_cli_capture_split(&bin, &["model", "list", "--json"], DOUBAO_MODELS_TIMEOUT);
            parse_doubao_models_stdout(&stdout)
        }
        _ => {
            let fallback: Vec<String> = kind.models().iter().map(|s| (*s).to_owned()).collect();
            let fb_efforts = default_cli_model_efforts(kind, &fallback);
            (fallback, HashMap::new(), fb_efforts)
        }
    };

    CliProviderView {
        id: kind.id().to_owned(),
        label: kind.label().to_owned(),
        installed: true,
        binary_path: Some(bin.to_string_lossy().into_owned()),
        version,
        authenticated,
        auth_method,
        account_hint,
        supports_browser_auth: kind.supports_browser_auth(),
        supports_device_auth: kind.supports_device_auth(),
        supports_code_submit: kind.supports_code_submit(),
        install_hint: kind.install_hint().to_owned(),
        models,
        model_names,
        model_efforts,
        preferred: is_preferred,
        preferred_model,
    }
}

pub fn list_cli_providers_cached(base: &Path, force_refresh: bool) -> Vec<CliProviderView> {
    let pref = load_cli_pref(base);
    if !force_refresh
        && let Ok(guard) = cli_probe_cache().lock()
        && let Some((at, views)) = guard.as_ref()
        && at.elapsed() < CLI_PROBE_CACHE_TTL
    {
        let mut cloned = views.clone();
        apply_cli_pref(&mut cloned, pref.as_ref());
        sort_cli_views(&mut cloned);
        return cloned;
    }
    if !force_refresh && let Some(mut disk_views) = load_cli_disk_cache(base) {
        sort_cli_views(&mut disk_views);
        if let Ok(mut guard) = cli_probe_cache().lock() {
            let stale_at = Instant::now()
                .checked_sub(CLI_PROBE_CACHE_TTL)
                .unwrap_or_else(Instant::now);
            *guard = Some((stale_at, disk_views.clone()));
        }
        prewarm_cli_providers(base.to_path_buf());
        apply_cli_pref(&mut disk_views, pref.as_ref());
        return disk_views;
    }
    let mut views = refresh_cli_providers_now(base);
    apply_cli_pref(&mut views, pref.as_ref());
    views
}

pub fn list_cli_providers(base: &Path) -> Vec<CliProviderView> {
    list_cli_providers_cached(base, false)
}

pub fn prefer_cli_provider(
    base: &Path,
    provider_id: Option<String>,
    model: Option<String>,
) -> Result<Vec<CliProviderView>> {
    match provider_id {
        None => save_cli_pref(base, None)?,
        Some(raw) => {
            let kind = CliProviderKind::parse(&raw)?;
            let chosen_model = model
                .map(|m| m.trim().to_owned())
                .filter(|m| !m.is_empty())
                .unwrap_or_else(|| kind.models().first().copied().unwrap_or("").to_owned());
            if !valid_cli_model_slug(&chosen_model) {
                return Err("该模型 ID 格式无效。".into());
            }
            save_cli_pref(
                base,
                Some(&CliPreference {
                    provider: kind.id().to_owned(),
                    model: chosen_model,
                }),
            )?;
        }
    }
    Ok(list_cli_providers_cached(base, false))
}

pub fn logout_cli_provider(base: &Path, provider_id: &str) -> Result<Vec<CliProviderView>> {
    let kind = CliProviderKind::parse(provider_id)?;
    let clear_pref = || {
        if load_cli_pref(base).is_some_and(|p| p.provider.eq_ignore_ascii_case(kind.id())) {
            let _ = save_cli_pref(base, None);
        }
    };
    let bin = find_cli_binary(kind).ok_or_else(|| "未检测到该 CLI 安装。".to_string())?;
    match kind {
        CliProviderKind::Codex => {
            let (ok, _) = run_cli_capture(&bin, &["logout"], Duration::from_secs(10));
            if !ok {
                return Err("Codex 退出登录失败，请稍后重试。".into());
            }
        }
        CliProviderKind::Claude => {
            let (ok, _) = run_cli_capture(&bin, &["auth", "logout"], Duration::from_secs(10));
            if !ok {
                return Err("Claude Code 退出登录失败，请稍后重试。".into());
            }
        }
        CliProviderKind::Cursor => {
            let (ok, _) = run_cli_capture(&bin, &["logout"], Duration::from_secs(10));
            if !ok {
                return Err("Cursor CLI 退出登录失败，请稍后重试。".into());
            }
        }
        CliProviderKind::Copilot => {
            let (ok, _) = run_cli_capture(&bin, &["logout"], Duration::from_secs(10));
            if !ok {
                return Err("GitHub Copilot 退出登录失败，请稍后重试。".into());
            }
        }
        CliProviderKind::Antigravity => {
            let (ok, _) = run_cli_capture(&bin, &["logout"], Duration::from_secs(10));
            if !ok {
                return Err("Antigravity 退出登录失败，请稍后重试。".into());
            }
        }
        CliProviderKind::Doubao => {
            let (ok, _) = run_cli_capture(&bin, &["logout"], Duration::from_secs(10));
            if !ok {
                return Err("豆包 CLI 退出登录失败，请稍后重试。".into());
            }
        }
        CliProviderKind::Qwen => {
            clear_pref();
            return Err("Qwen Code 请在终端内重新配置或删除 ~/.qwen 下认证凭据。".into());
        }
        CliProviderKind::OpenCode => {
            clear_pref();
            return Err("OpenCode 请在终端内运行 opencode auth logout 管理账号。".into());
        }
        CliProviderKind::Grok => {
            let (ok, _) = run_cli_capture(&bin, &["logout"], Duration::from_secs(10));
            if !ok {
                return Err("Grok CLI 退出登录失败，请稍后重试。".into());
            }
        }
        CliProviderKind::Kiro => {
            let (ok, _) = run_cli_capture(&bin, &["logout"], Duration::from_secs(10));
            if !ok {
                return Err("Kiro CLI 退出登录失败，请稍后重试。".into());
            }
        }
        CliProviderKind::Amp => {
            let (ok, _) = run_cli_capture(&bin, &["logout"], Duration::from_secs(10));
            if !ok {
                return Err("Amp 退出登录失败，请稍后重试。".into());
            }
        }
        CliProviderKind::Gemini => {
            clear_pref();
            return Err("Gemini CLI 请在终端内运行 gemini 后通过 /logout 管理登录状态。".into());
        }
        CliProviderKind::Cline => {
            clear_pref();
            return Err("Cline 请在终端内运行 cline auth 重新配置模型提供方。".into());
        }
        CliProviderKind::Kimi => {
            clear_pref();
            return Err("Kimi Code 请在终端内运行 kimi 后通过 /logout 管理登录状态。".into());
        }
        CliProviderKind::Droid => {
            clear_pref();
            return Err("Factory Droid 请在终端内运行 droid 后退出登录。".into());
        }
    }
    clear_pref();
    invalidate_cli_probe_cache();
    Ok(list_cli_providers_cached(base, true))
}

fn cli_display_binary(kind: CliProviderKind) -> &'static str {
    match kind {
        CliProviderKind::Antigravity => "agy",
        CliProviderKind::Cursor => "cursor-agent",
        CliProviderKind::Kiro => "kiro-cli",
        _ => kind.id(),
    }
}

fn result_tail(combined: &str) -> Vec<String> {
    let mut lines: Vec<String> = combined
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(|l| l.chars().take(240).collect())
        .collect();
    if lines.len() > 10 {
        lines = lines.split_off(lines.len() - 10);
    }
    lines
}

fn read_stream_capped<R: Read + Send + 'static>(mut reader: R, max_bytes: usize) -> String {
    let mut out: Vec<u8> = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.len() < max_bytes {
                    let take = n.min(max_bytes - out.len());
                    out.extend_from_slice(&buf[..take]);
                }
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Long-running installers/npm can emit far more than a pipe buffer; always drain both streams to
/// EOF so the child never blocks or dies on a closed pipe, while keeping only a bounded prefix.
fn run_cli_capture_full(bin: &Path, args: &[&str], timeout: Duration) -> (bool, String) {
    let mut cmd = build_cli_command(bin, args);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let Ok(mut child) = cmd.spawn() else {
        return (false, format!("无法启动 {}", bin.display()));
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let t_out = thread::spawn(move || {
        stdout
            .map(|s| read_stream_capped(s, 64 * 1024))
            .unwrap_or_default()
    });
    let t_err = thread::spawn(move || {
        stderr
            .map(|s| read_stream_capped(s, 64 * 1024))
            .unwrap_or_default()
    });
    let deadline = Instant::now() + timeout;
    let mut exited_ok = false;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exited_ok = status.success();
                break;
            }
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(60));
            }
            _ => {
                kill_child_tree(&mut child);
                break;
            }
        }
    }
    let out = t_out.join().unwrap_or_default();
    let err = t_err.join().unwrap_or_default();
    (exited_ok, strip_ansi(&format!("{out}\n{err}")))
}

fn run_npm_install(package: &str, foreground_scripts: bool) -> (bool, String) {
    let npm = if cfg!(windows) {
        PathBuf::from("npm.cmd")
    } else {
        PathBuf::from("npm")
    };
    let mut args: Vec<&str> = vec!["install", "-g", package];
    if foreground_scripts {
        args.push("--foreground-scripts");
    }
    run_cli_capture_full(&npm, &args, CLI_INSTALL_TIMEOUT)
}

fn run_powershell_install(script: &str) -> (bool, String) {
    if !cfg!(windows) {
        return (
            false,
            "该 CLI 的自动安装脚本仅支持 Windows；请参考安装命令手动安装。".to_owned(),
        );
    }
    run_cli_capture_full(
        &PathBuf::from("powershell.exe"),
        &[
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ],
        CLI_INSTALL_TIMEOUT,
    )
}

fn run_install_plan(kind: CliProviderKind) -> (bool, String) {
    match kind.install_plan() {
        CliInstallPlan::Npm(pkg, foreground) => run_npm_install(pkg, foreground),
        CliInstallPlan::PowerShell(script) => run_powershell_install(script),
    }
}

pub fn install_cli_provider(provider_id: &str) -> Result<CliInstallResult> {
    let kind = CliProviderKind::parse(provider_id)?;
    if let Some(bin) = find_cli_binary(kind) {
        let view = probe_cli_provider(kind, None);
        return Ok(CliInstallResult {
            provider_id: kind.id().to_owned(),
            ok: true,
            message: format!(
                "{} 已安装{}。",
                kind.label(),
                view.version
                    .map(|v| format!("（{v}）"))
                    .unwrap_or_default()
            ),
            output_tail: vec![bin.display().to_string()],
        });
    }
    let (ok, combined) = run_install_plan(kind);
    invalidate_cli_probe_cache();
    let view = probe_cli_provider(kind, None);
    let ok_final = ok && view.installed;
    let message = if ok_final {
        match view.version {
            Some(v) => format!("{} 安装完成（{v}）。", kind.label()),
            None => format!("{} 安装完成。", kind.label()),
        }
    } else if ok {
        format!(
            "{} 安装命令已执行，但尚未检测到可执行文件；请重启应用后点击「重新检测」。",
            kind.label()
        )
    } else {
        format!(
            "{} 安装失败，请查看下方输出，或手动执行安装命令。",
            kind.label()
        )
    };
    Ok(CliInstallResult {
        provider_id: kind.id().to_owned(),
        ok: ok_final,
        message,
        output_tail: result_tail(&combined),
    })
}

pub fn update_cli_provider(provider_id: &str) -> Result<CliInstallResult> {
    let kind = CliProviderKind::parse(provider_id)?;
    let bin = find_cli_binary(kind).ok_or_else(|| "未检测到该 CLI 安装。".to_string())?;
    let before_version = probe_cli_provider(kind, None).version;
    let (mut ok, mut combined, mut used_npm) = if let Some(args) = kind.self_update_args() {
        let (ok, combined) = run_cli_capture_full(&bin, args, CLI_INSTALL_TIMEOUT);
        (ok, combined, false)
    } else if let Some(pkg) = kind.npm_package() {
        let target = format!("{pkg}@latest");
        let (ok, combined) = run_npm_install(&target, matches!(kind, CliProviderKind::Doubao));
        (ok, combined, true)
    } else {
        return Err(format!("{} 暂不支持自动更新。", kind.label()));
    };
    if !ok && !used_npm && let Some(pkg) = kind.npm_package() {
        let target = format!("{pkg}@latest");
        let (fallback_ok, fallback_out) = run_npm_install(&target, false);
        if fallback_ok {
            ok = true;
            combined = fallback_out;
            used_npm = true;
        }
    }
    let _ = used_npm;
    invalidate_cli_probe_cache();
    let after = probe_cli_provider(kind, None);
    let changed = before_version.is_some()
        && after.version.is_some()
        && before_version.as_deref() != after.version.as_deref();
    let ok_final = ok || changed;
    let message = if changed {
        format!(
            "{} 已更新：{} → {}。",
            kind.label(),
            before_version.unwrap_or_else(|| "未知".into()),
            after.version.clone().unwrap_or_else(|| "未知".into())
        )
    } else if ok_final {
        format!(
            "{} 更新命令已执行，当前版本 {}。",
            kind.label(),
            after.version.clone().unwrap_or_else(|| "未知".into())
        )
    } else {
        format!("{} 更新失败，请查看下方输出或手动执行更新。", kind.label())
    };
    Ok(CliInstallResult {
        provider_id: kind.id().to_owned(),
        ok: ok_final,
        message,
        output_tail: result_tail(&combined),
    })
}

fn numeric_version_parts(raw: &str) -> Option<Vec<u64>> {
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() && !bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }
    let mut parts: Vec<u64> = Vec::new();
    let mut current: u64 = 0;
    let mut has_digit = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_digit() {
            current = current
                .saturating_mul(10)
                .saturating_add(u64::from(b - b'0'));
            has_digit = true;
            i += 1;
        } else if b == b'.' && has_digit {
            parts.push(current);
            current = 0;
            has_digit = false;
            i += 1;
            if i >= bytes.len() || !bytes[i].is_ascii_digit() {
                break;
            }
        } else {
            break;
        }
    }
    if has_digit {
        parts.push(current);
    }
    if parts.is_empty() { None } else { Some(parts) }
}

fn compare_numeric_versions(a: &[u64], b: &[u64]) -> std::cmp::Ordering {
    let len = a.len().max(b.len());
    for i in 0..len {
        let av = a.get(i).copied().unwrap_or(0);
        let bv = b.get(i).copied().unwrap_or(0);
        match av.cmp(&bv) {
            std::cmp::Ordering::Equal => {}
            other => return other,
        }
    }
    std::cmp::Ordering::Equal
}

fn npm_registry_base() -> String {
    if let Ok(raw) = env::var("NPM_CONFIG_REGISTRY") {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
            return trimmed.to_owned();
        }
    }
    if let Some(home) = user_home_dir() {
        if let Ok(raw) = fs::read_to_string(home.join(".npmrc")) {
            for line in raw.lines() {
                let line = line.trim();
                if let Some(rest) = line.strip_prefix("registry=") {
                    let value = rest.trim().trim_matches('"').trim_end_matches('/');
                    if value.starts_with("https://") || value.starts_with("http://") {
                        return value.to_owned();
                    }
                }
            }
        }
    }
    let npm = if cfg!(windows) {
        PathBuf::from("npm.cmd")
    } else {
        PathBuf::from("npm")
    };
    let (ok, combined) = run_cli_capture(&npm, &["config", "get", "registry"], Duration::from_secs(4));
    if ok {
        if let Some(value) = combined
            .lines()
            .map(str::trim)
            .rev()
            .find(|l| l.starts_with("https://") || l.starts_with("http://"))
        {
            return value.trim_end_matches('/').to_owned();
        }
    }
    "https://registry.npmjs.org".to_owned()
}

fn npm_update_client() -> Result<&'static reqwest::Client> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c);
    }
    let c = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(CLI_UPDATE_CHECK_TIMEOUT)
        .user_agent("OpenSilk/1.0")
        .build()
        .map_err(|e| format!("无法创建更新检查客户端：{e}"))?;
    Ok(CLIENT.get_or_init(|| c))
}

fn direct_probe_client() -> Result<&'static reqwest::Client> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c);
    }
    let c = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .no_gzip()
        .connect_timeout(Duration::from_secs(6))
        .user_agent("OpenSilk/0.3")
        .build()
        .map_err(|_| "无法初始化 HTTP 客户端。".to_string())?;
    Ok(CLIENT.get_or_init(|| c))
}

async fn fetch_npm_latest_version(package: &str) -> Result<String> {
    let registry = npm_registry_base();
    let encoded = package.replace('/', "%2f");
    let url = format!("{registry}/{encoded}/latest");
    let resp = npm_update_client()?
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("检查更新失败：{e}"))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取更新信息失败：{e}"))?;
    if !status.is_success() {
        return Err(format!("检查更新失败（HTTP {}）。", status.as_u16()));
    }
    let parsed: Value =
        serde_json::from_str(&text).map_err(|_| "更新服务返回了无法解析的响应。".to_string())?;
    parsed
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "更新服务未返回最新版本号。".to_string())
}

pub async fn check_cli_update(provider_id: &str) -> Result<CliUpdateView> {
    let kind = CliProviderKind::parse(provider_id)?;
    let view = tokio::task::spawn_blocking(move || probe_cli_provider(kind, None))
        .await
        .map_err(|e| format!("CLI 检测任务异常：{e}"))?;
    if !view.installed {
        return Err(format!("未检测到 {} 安装。", kind.label()));
    }
    let current = view.version.clone();
    if let Some(pkg) = kind.npm_package() {
        let latest = fetch_npm_latest_version(pkg).await?;
        let update_available = match (
            current.as_deref().and_then(numeric_version_parts),
            numeric_version_parts(&latest),
        ) {
            (Some(cur), Some(lat)) => {
                compare_numeric_versions(&cur, &lat) == std::cmp::Ordering::Less
            }
            _ => current
                .as_deref()
                .map(|c| !c.trim().eq_ignore_ascii_case(latest.trim()))
                .unwrap_or(true),
        };
        let update_command = kind
            .self_update_args()
            .map(|args| format!("{} {}", cli_display_binary(kind), args.join(" ")))
            .unwrap_or_else(|| format!("npm i -g {pkg}@latest"));
        let message = if update_available {
            format!(
                "发现新版本 {latest}（当前 {}）。",
                current.clone().unwrap_or_else(|| "未知".into())
            )
        } else {
            format!("已是最新版本 {latest}。")
        };
        return Ok(CliUpdateView {
            provider_id: kind.id().to_owned(),
            current_version: current,
            latest_version: Some(latest),
            update_available,
            check_supported: true,
            source: "npm".to_owned(),
            message,
            update_command: Some(update_command),
        });
    }
    if let Some(args) = kind.self_update_args() {
        let cmd = format!("{} {}", cli_display_binary(kind), args.join(" "));
        return Ok(CliUpdateView {
            provider_id: kind.id().to_owned(),
            current_version: current.clone(),
            latest_version: None,
            update_available: false,
            check_supported: false,
            source: "self".to_owned(),
            message: format!(
                "{} 由官方安装器维护更新；点击「更新 CLI」执行 `{cmd}`。",
                kind.label()
            ),
            update_command: Some(cmd),
        });
    }
    Err(format!("{} 暂不支持检查更新。", kind.label()))
}

/// Returns `(ephemeral_cfg, is_explicitly_preferred)` for AI Collect routing.
pub fn resolve_cli_for_agent(base: &Path) -> Option<(Value, bool)> {
    let pref = load_cli_pref(base);
    if let Some(ref p) = pref
        && let Ok(kind) = CliProviderKind::parse(&p.provider)
    {
        let view = probe_cli_provider(kind, pref.as_ref());
        if view.installed
            && view.authenticated
            && let Some(bin) = view.binary_path
        {
            return Some((
                json!({
                    "protocol": "cli",
                    "cliKind": kind.id(),
                    "cliBinary": bin,
                    "endpoint": format!("cli://{}", kind.id()),
                    "model": p.model,
                    "modelKey": format!("cli:{}::{}", kind.id(), p.model),
                    "apiKey": "",
                }),
                true,
            ));
        }
    }
    for kind in CliProviderKind::all() {
        let view = probe_cli_provider(kind, None);
        if view.installed
            && view.authenticated
            && let Some(bin) = view.binary_path
            && let Some(model) = view.models.first()
        {
            return Some((
                json!({
                    "protocol": "cli",
                    "cliKind": kind.id(),
                    "cliBinary": bin,
                    "endpoint": format!("cli://{}", kind.id()),
                    "model": model,
                    "modelKey": format!("cli:{}::{}", kind.id(), model),
                    "apiKey": "",
                }),
                false,
            ));
        }
    }
    None
}

/// Fast CLI lookup for hot paths (AI agent start): reads the preferred CLI config or disk
/// cache and locates the binary without running `--version` / auth / `model list` probes.
/// Those probes can take 10-40s for Doubao and must never sit in the send-message path.
pub fn resolve_cli_for_agent_fast(base: &Path) -> Option<(Value, bool)> {
    if let Some(pref) = load_cli_pref(base)
        && let Ok(kind) = CliProviderKind::parse(&pref.provider)
        && let Some(bin) = find_cli_binary(kind)
    {
        return Some((
            json!({
                "protocol": "cli",
                "cliKind": kind.id(),
                "cliBinary": bin.to_string_lossy(),
                "endpoint": format!("cli://{}", kind.id()),
                "model": pref.model,
                "modelKey": format!("cli:{}::{}", kind.id(), pref.model),
                "apiKey": "",
            }),
            true,
        ));
    }
    let views = load_cli_disk_cache(base)?;
    for view in views {
        if !view.installed || !view.authenticated {
            continue;
        }
        let Ok(kind) = CliProviderKind::parse(&view.id) else {
            continue;
        };
        let Some(bin) = view.binary_path.as_ref().map(PathBuf::from).or_else(|| find_cli_binary(kind)) else {
            continue;
        };
        let Some(model) = view.models.first().cloned().or_else(|| pref_fallback_model(kind)) else {
            continue;
        };
        return Some((
            json!({
                "protocol": "cli",
                "cliKind": kind.id(),
                "cliBinary": bin.to_string_lossy(),
                "endpoint": format!("cli://{}", kind.id()),
                "model": model,
                "modelKey": format!("cli:{}::{}", kind.id(), model),
                "apiKey": "",
            }),
            false,
        ));
    }
    None
}

fn pref_fallback_model(kind: CliProviderKind) -> Option<String> {
    kind.models().first().map(|s| (*s).to_owned())
}

// ---------------------------------------------------------------------------
// CLI Auth Flow State Machine
// ---------------------------------------------------------------------------

struct CliAuthState {
    provider: CliProviderKind,
    method: String,
    status: String,
    auth_url: Option<String>,
    device_code: Option<String>,
    message: String,
    needs_code_input: bool,
    output_tail: Vec<String>,
    browser_opened: bool,
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    cancelled: Arc<AtomicBool>,
    doubao_baseline: Option<String>,
    doubao_verify_attempt: Option<String>,
}

impl CliAuthState {
    fn view(&self, session_id: &str) -> CliAuthView {
        CliAuthView {
            session_id: session_id.to_owned(),
            provider_id: self.provider.id().to_owned(),
            method: self.method.clone(),
            status: self.status.clone(),
            auth_url: self.auth_url.clone(),
            device_code: self.device_code.clone(),
            message: self.message.clone(),
            needs_code_input: self.needs_code_input,
            output_tail: self.output_tail.clone(),
        }
    }

    fn ingest_line(&mut self, raw: &str) {
        let line = sanitize_line(raw);
        if line.is_empty() {
            return;
        }
        if self.output_tail.len() >= MAX_OUTPUT_TAIL {
            self.output_tail.remove(0);
        }
        self.output_tail.push(line.clone());

        if let Some(url) = extract_allowed_https_url(&line) {
            if self.auth_url.is_none() {
                self.auth_url = Some(url.clone());
                if !self.browser_opened {
                    self.browser_opened = true;
                    let _ = open_external_https(&url);
                }
                if self.method == "device" && self.device_code.is_none() {
                    self.message = "请在浏览器打开验证页面并完成授权。".to_owned();
                }
            }
        }
        if self.device_code.is_none()
            && self.method == "device"
            && let Some(code) = extract_device_code(&line)
        {
            self.device_code = Some(code);
            self.status = "waiting_device_code".to_owned();
            self.message = "请在浏览器打开验证页面并输入下方设备码。".to_owned();
        }
        let lower = line.to_ascii_lowercase();
        if self.provider == CliProviderKind::Claude
            && (lower.contains("paste") || lower.contains("code"))
            && self.status != "succeeded"
            && self.status != "failed"
            && self.status != "cancelled"
        {
            self.needs_code_input = true;
            self.status = "waiting_code".to_owned();
            self.message = "请在浏览器完成授权，然后将网页显示的授权码粘贴回下方。".to_owned();
        }
    }
}

static CLI_SESSIONS: OnceLock<Mutex<HashMap<String, Arc<Mutex<CliAuthState>>>>> = OnceLock::new();

fn cli_sessions() -> &'static Mutex<HashMap<String, Arc<Mutex<CliAuthState>>>> {
    CLI_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn spawn_line_reader<R: Read + Send + 'static>(reader: R, state: Arc<Mutex<CliAuthState>>) {
    thread::spawn(move || {
        let br = BufReader::new(reader);
        for line in br.lines() {
            let Ok(text) = line else { break };
            if let Ok(mut guard) = state.lock() {
                guard.ingest_line(&text);
            }
        }
    });
}

pub fn start_cli_auth(base: &Path, provider_id: &str, method: &str) -> Result<CliAuthView> {
    let kind = CliProviderKind::parse(provider_id)?;
    let normalized_method = if method.eq_ignore_ascii_case("device") {
        if !kind.supports_device_auth() {
            return Err("该 CLI 不支持设备码登录。".into());
        }
        "device"
    } else {
        "browser"
    };
    let bin = find_cli_binary(kind).ok_or_else(|| {
        format!(
            "未检测到 {}，请先安装：{}",
            kind.label(),
            kind.install_hint()
        )
    })?;

    if let Ok(mut map) = cli_sessions().lock() {
        for st in map.values() {
            if let Ok(mut g) = st.lock()
                && g.provider == kind
                && matches!(
                    g.status.as_str(),
                    "opening_browser" | "waiting_browser" | "waiting_device_code" | "waiting_code"
                )
            {
                g.cancelled.store(true, Ordering::Release);
                if let Some(mut child) = g.child.take() {
                    let _ = child.kill();
                }
                g.status = "cancelled".to_owned();
            }
        }
        if map.len() > 24 {
            map.clear();
        }
    }

    let session_id = Uuid::new_v4().simple().to_string();
    let cancelled = Arc::new(AtomicBool::new(false));

    if matches!(
        kind,
        CliProviderKind::Qwen
            | CliProviderKind::OpenCode
            | CliProviderKind::Doubao
            | CliProviderKind::Gemini
            | CliProviderKind::Cline
    ) {
        let sub_args: &[&str] = match kind {
            CliProviderKind::OpenCode => &["auth", "login"],
            CliProviderKind::Doubao => &["login"],
            CliProviderKind::Cline => &["auth", "cline"],
            _ => &[],
        };
        // Doubao's QR login exits on its own after scanning; close the console instead of leaving a dead cmd window.
        let keep_console_open = !matches!(kind, CliProviderKind::Doubao);
        let doubao_baseline = if kind == CliProviderKind::Doubao {
            doubao_session_fingerprint()
        } else {
            None
        };
        let mut cmd = if cfg!(windows) && is_cmd_script(&bin) {
            let mut c = Command::new("cmd.exe");
            c.arg(if keep_console_open { "/K" } else { "/C" })
                .arg(&bin)
                .args(sub_args);
            c
        } else {
            let mut c = Command::new(&bin);
            c.args(sub_args);
            c
        };
        if kind == CliProviderKind::Doubao {
            cmd.env("DOUBAO_CLI_NO_UPDATE_CHECK", "1");
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NEW_CONSOLE);
        }
        let child = cmd
            .spawn()
            .map_err(|_| format!("无法启动 {} 登录窗口，请在 PowerShell 中手动运行。", kind.label()))?;
        let auth_url = match kind {
            CliProviderKind::Qwen => Some("https://dashscope.console.aliyun.com/".to_owned()),
            CliProviderKind::OpenCode => Some("https://opencode.ai/".to_owned()),
            CliProviderKind::Gemini => Some("https://accounts.google.com/".to_owned()),
            CliProviderKind::Cline => Some("https://app.cline.bot/".to_owned()),
            _ => None,
        };
        let message = match kind {
            CliProviderKind::Doubao => {
                "已打开豆包 CLI 登录窗口，请用豆包 App 扫描窗口中的二维码并确认，登录完成后自动检测。".to_owned()
            }
            CliProviderKind::Gemini => {
                "已打开 Gemini CLI 终端窗口，请按提示选择 Login with Google 完成浏览器授权，完成后自动检测。".to_owned()
            }
            CliProviderKind::Cline => {
                "已打开 Cline 登录窗口，请按提示登录 Cline 账号，完成后自动检测。".to_owned()
            }
            _ => format!("已打开 {} 终端窗口，请按提示完成网页授权，完成后自动检测。", kind.label()),
        };
        let state = Arc::new(Mutex::new(CliAuthState {
            provider: kind,
            method: "browser".to_owned(),
            status: "waiting_browser".to_owned(),
            auth_url,
            device_code: None,
            message,
            needs_code_input: false,
            output_tail: Vec::new(),
            browser_opened: true,
            child: Some(child),
            stdin: None,
            cancelled,
            doubao_baseline,
            doubao_verify_attempt: None,
        }));
        let view = state.lock().map_err(|_| "登录状态锁异常。")?.view(&session_id);
        cli_sessions()
            .lock()
            .map_err(|_| "登录状态锁异常。")?
            .insert(session_id, state);
        let _ = base;
        return Ok(view);
    }

    let args: &[&str] = match (kind, normalized_method) {
        (CliProviderKind::Codex, "device") => &["login", "--device-auth"],
        (CliProviderKind::Codex, _) => &["login"],
        (CliProviderKind::Claude, _) => &["auth", "login"],
        (CliProviderKind::Antigravity, _) => &["login"],
        (CliProviderKind::Cursor, _) => &["login"],
        (CliProviderKind::Copilot, _) => &["login"],
        (CliProviderKind::Grok, "device") => &["login", "--device-auth"],
        (CliProviderKind::Grok, _) => &["login"],
        (CliProviderKind::Kiro, "device") => &["login", "--use-device-flow"],
        (CliProviderKind::Kiro, _) => &["login"],
        (CliProviderKind::Amp, _) => &["login"],
        (CliProviderKind::Kimi, _) => &["login"],
        (CliProviderKind::Droid, _) => &["login"],
        (
            CliProviderKind::Qwen
            | CliProviderKind::OpenCode
            | CliProviderKind::Doubao
            | CliProviderKind::Gemini
            | CliProviderKind::Cline,
            _,
        ) => unreachable!(),
    };

    let mut cmd = build_cli_command(&bin, args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    if kind == CliProviderKind::Claude {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }

    let mut child = cmd
        .spawn()
        .map_err(|_| format!("无法启动 {} 登录流程。", kind.label()))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let initial_status = if normalized_method == "device" {
        "waiting_device_code"
    } else {
        "waiting_browser"
    };
    let initial_msg = if normalized_method == "device" {
        format!("正在向 {} 请求设备码…", kind.label())
    } else {
        "正在启动官方网页登录，如浏览器未自动弹出请点击「打开浏览器」。".to_owned()
    };

    let state = Arc::new(Mutex::new(CliAuthState {
        provider: kind,
        method: normalized_method.to_owned(),
        status: initial_status.to_owned(),
        auth_url: None,
        device_code: None,
        message: initial_msg.to_owned(),
        needs_code_input: false,
        output_tail: Vec::new(),
        browser_opened: matches!(kind, CliProviderKind::Codex | CliProviderKind::Antigravity)
            && normalized_method == "browser",
        child: Some(child),
        stdin,
        cancelled: cancelled.clone(),
        doubao_baseline: None,
        doubao_verify_attempt: None,
    }));

    if let Some(s) = stdout {
        spawn_line_reader(s, state.clone());
    }
    if let Some(s) = stderr {
        spawn_line_reader(s, state.clone());
    }

    let monitor_state = state.clone();
    thread::spawn(move || {
        let deadline = Instant::now() + AUTH_TIMEOUT;
        loop {
            if cancelled.load(Ordering::Acquire) {
                return;
            }
            let done = {
                let Ok(mut guard) = monitor_state.lock() else {
                    return;
                };
                if let Some(ref mut ch) = guard.child {
                    match ch.try_wait() {
                        Ok(Some(status)) => Some(status.success()),
                        Ok(None) if Instant::now() < deadline => None,
                        _ => {
                            let _ = ch.kill();
                            let _ = ch.wait();
                            Some(false)
                        }
                    }
                } else {
                    return;
                }
            };
            if let Some(exited_ok) = done {
                let verified = probe_cli_provider(kind, None).authenticated;
                if let Ok(mut guard) = monitor_state.lock() {
                    guard.child = None;
                    guard.stdin = None;
                    if cancelled.load(Ordering::Acquire) {
                        guard.status = "cancelled".to_owned();
                        guard.message = "已取消网页登录。".to_owned();
                    } else if verified || exited_ok {
                        invalidate_cli_probe_cache();
                        guard.status = "succeeded".to_owned();
                        guard.needs_code_input = false;
                        guard.message = format!("{} 账号授权完成，现可用于 AI 采集。", kind.label());
                    } else {
                        guard.status = "failed".to_owned();
                        guard.needs_code_input = false;
                        guard.message = guard
                            .output_tail
                            .last()
                            .cloned()
                            .unwrap_or_else(|| "网页登录未完成，请重试或改用设备码登录。".to_owned());
                    }
                }
                return;
            }
            thread::sleep(Duration::from_millis(200));
        }
    });

    let view = state.lock().map_err(|_| "登录状态锁异常。")?.view(&session_id);
    cli_sessions()
        .lock()
        .map_err(|_| "登录状态锁异常。")?
        .insert(session_id, state);
    Ok(view)
}

pub fn poll_cli_auth(_base: &Path, session_id: &str) -> Result<CliAuthView> {
    let state = cli_sessions()
        .lock()
        .map_err(|_| "登录状态锁异常。")?
        .get(session_id)
        .cloned()
        .ok_or_else(|| "登录会话已过期，请重新发起。".to_string())?;
    let mut guard = state.lock().map_err(|_| "登录状态锁异常。")?;
    if guard.status == "waiting_browser" {
        let ready = match guard.provider {
            CliProviderKind::Qwen => qwen_creds_present(),
            CliProviderKind::OpenCode => opencode_creds_present(),
            CliProviderKind::Gemini => gemini_creds_present(),
            CliProviderKind::Cline => cline_creds_present(),
            // A Doubao login is only accepted once a session file changes after `doubao login`
            // started AND the official CLI confirms it with `auth status --verify`. Reading the
            // session directory alone reported "已认证" instantly from stale old credentials.
            CliProviderKind::Doubao => {
                let current = doubao_session_fingerprint();
                let changed = current.is_some()
                    && current.as_deref() != guard.doubao_baseline.as_deref();
                if !changed || guard.doubao_verify_attempt == current {
                    false
                } else {
                    guard.doubao_verify_attempt = current;
                    let verified = find_cli_binary(CliProviderKind::Doubao).is_some_and(|bin| {
                        let (ok, combined) = run_cli_capture(
                            &bin,
                            &["auth", "status", "--verify"],
                            DOUBAO_AUTH_TIMEOUT,
                        );
                        ok && doubao_auth_output_ok(&combined)
                    });
                    if !verified {
                        guard.message =
                            "检测到新的登录凭据，但尚未通过官方验证；请确认已在豆包登录窗口完成扫码。"
                                .to_owned();
                    }
                    verified
                }
            }
            _ => false,
        };
        if ready {
            invalidate_cli_probe_cache();
            guard.status = "succeeded".to_owned();
            guard.message = if guard.provider == CliProviderKind::Doubao {
                "豆包账号已登录并通过验证，正在获取模型列表…".to_owned()
            } else {
                format!("已检测到 {} 认证凭据，现可用于 AI 采集。", guard.provider.label())
            };
        }
    }
    Ok(guard.view(session_id))
}

pub fn submit_cli_auth_code(session_id: &str, code: &str) -> Result<CliAuthView> {
    let cleaned = code.trim();
    if cleaned.is_empty()
        || cleaned.len() > 2048
        || cleaned.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("请输入合法的授权码（不含空格或换行）。".into());
    }
    let state = cli_sessions()
        .lock()
        .map_err(|_| "登录状态锁异常。")?
        .get(session_id)
        .cloned()
        .ok_or_else(|| "登录会话已过期，请重新发起。".to_string())?;
    let mut guard = state.lock().map_err(|_| "登录状态锁异常。")?;
    let Some(ref mut stdin) = guard.stdin else {
        return Err("当前登录流程不需要或不再接受授权码输入。".into());
    };
    stdin
        .write_all(format!("{cleaned}\n").as_bytes())
        .and_then(|_| stdin.flush())
        .map_err(|_| "无法向 CLI 写入授权码，请取消后重试。".to_string())?;
    guard.needs_code_input = false;
    guard.message = "已提交授权码，正在等待官方验证…".to_owned();
    Ok(guard.view(session_id))
}

pub fn cancel_cli_auth(session_id: &str) -> Result<CliAuthView> {
    let state = cli_sessions()
        .lock()
        .map_err(|_| "登录状态锁异常。")?
        .get(session_id)
        .cloned()
        .ok_or_else(|| "登录会话已不存在。".to_string())?;
    let mut guard = state.lock().map_err(|_| "登录状态锁异常。")?;
    guard.cancelled.store(true, Ordering::Release);
    guard.stdin = None;
    if let Some(mut ch) = guard.child.take() {
        kill_child_tree(&mut ch);
    }
    guard.needs_code_input = false;
    guard.status = "cancelled".to_owned();
    guard.message = "已取消网页登录。".to_owned();
    Ok(guard.view(session_id))
}

// ---------------------------------------------------------------------------
// OpenRouter OAuth PKCE (loopback 127.0.0.1:0 callback + async token exchange)
// ---------------------------------------------------------------------------

struct OpenRouterOAuthState {
    status: String,
    auth_url: Option<String>,
    message: String,
    profile_id: Option<String>,
    verifier: String,
    pending_code: Option<String>,
    cancelled: Arc<AtomicBool>,
}

impl Drop for OpenRouterOAuthState {
    fn drop(&mut self) {
        self.verifier.zeroize();
        if let Some(ref mut c) = self.pending_code {
            c.zeroize();
        }
    }
}

impl OpenRouterOAuthState {
    fn view(&self, session_id: &str) -> OpenRouterOAuthView {
        OpenRouterOAuthView {
            session_id: session_id.to_owned(),
            status: self.status.clone(),
            auth_url: self.auth_url.clone(),
            message: self.message.clone(),
            profile_id: self.profile_id.clone(),
        }
    }
}

static OR_SESSIONS: OnceLock<Mutex<HashMap<String, Arc<Mutex<OpenRouterOAuthState>>>>> =
    OnceLock::new();

fn or_sessions() -> &'static Mutex<HashMap<String, Arc<Mutex<OpenRouterOAuthState>>>> {
    OR_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn respond_html(mut stream: TcpStream, status_line: &str, title: &str, body: &str) {
    let html = format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>{title}</title>\
        <style>body{{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0f12;color:#f1f2f4;\
        font-family:-apple-system,Segoe UI,sans-serif}}.card{{max-width:420px;padding:28px 32px;border-radius:14px;\
        border:1px solid #262930;background:#15171c;text-align:center}}h1{{margin:0 0 10px;font-size:18px}}\
        p{{margin:0;font-size:13px;line-height:1.6;color:#a0a7b4}}</style></head>\
        <body><div class=\"card\"><h1>{title}</h1><p>{body}</p></div></body></html>"
    );
    let resp = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
        html.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

pub fn start_openrouter_oauth(_base: &Path) -> Result<OpenRouterOAuthView> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|_| "无法创建本机 OAuth 回调端口。".to_string())?;
    let port = listener
        .local_addr()
        .map_err(|_| "无法读取本机 OAuth 回调端口。".to_string())?
        .port();
    listener
        .set_nonblocking(true)
        .map_err(|_| "无法初始化本机回调监听。".to_string())?;

    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge = pkce_s256_challenge(&verifier);
    let callback_url = format!("http://127.0.0.1:{port}/callback");
    let auth_url = Url::parse_with_params(
        "https://openrouter.ai/auth",
        &[
            ("callback_url", callback_url.as_str()),
            ("code_challenge", challenge.as_str()),
            ("code_challenge_method", "S256"),
        ],
    )
    .map_err(|_| "无法生成 OpenRouter 授权地址。".to_string())?
    .to_string();

    let session_id = Uuid::new_v4().simple().to_string();
    let cancelled = Arc::new(AtomicBool::new(false));
    let opened = open_external_https(&auth_url).is_ok();

    let state = Arc::new(Mutex::new(OpenRouterOAuthState {
        status: "waiting_browser".to_owned(),
        auth_url: Some(auth_url.clone()),
        message: if opened {
            "已在浏览器打开 OpenRouter 授权页面，请完成授权并自动返回。".to_owned()
        } else {
            "未能自动打开浏览器，请点击「打开浏览器」或复制授权链接手动完成。".to_owned()
        },
        profile_id: None,
        verifier,
        pending_code: None,
        cancelled: cancelled.clone(),
    }));

    let thread_state = state.clone();
    thread::spawn(move || {
        let deadline = Instant::now() + AUTH_TIMEOUT;
        loop {
            if cancelled.load(Ordering::Acquire) {
                return;
            }
            if Instant::now() >= deadline {
                if let Ok(mut g) = thread_state.lock() {
                    g.status = "failed".to_owned();
                    g.message = "OpenRouter 授权等待超时，请重试。".to_owned();
                }
                return;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
                    let mut buf = [0u8; 8192];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let path = first_line.split_whitespace().nth(1).unwrap_or("/");
                    if !path.starts_with("/callback") {
                        respond_html(
                            stream,
                            "404 Not Found",
                            "无效回调路径",
                            "请关闭此窗口并返回 OpenSilk。",
                        );
                        continue;
                    }
                    let parsed = Url::parse(&format!("http://127.0.0.1{path}")).ok();
                    let code = parsed.and_then(|u| {
                        u.query_pairs()
                            .find(|(k, _)| k == "code")
                            .map(|(_, v)| v.into_owned())
                    });
                    if let Some(c) = code.filter(|s| !s.trim().is_empty() && s.len() <= 2048) {
                        respond_html(
                            stream,
                            "200 OK",
                            "授权成功",
                            "已收到 OpenRouter 授权回调，OpenSilk 正在完成加密保存。你可以关闭此页面。",
                        );
                        if let Ok(mut g) = thread_state.lock() {
                            g.pending_code = Some(c.trim().to_owned());
                            g.status = "code_received".to_owned();
                            g.message = "已收到授权回调，正在换取密钥并加密保存…".to_owned();
                        }
                        return;
                    }
                    respond_html(
                        stream,
                        "400 Bad Request",
                        "未收到授权码",
                        "授权未完成或被拒绝，请返回 OpenSilk 重试。",
                    );
                    if let Ok(mut g) = thread_state.lock() {
                        g.status = "failed".to_owned();
                        g.message = "OpenRouter 回调中缺少授权码，请重试。".to_owned();
                    }
                    return;
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(60));
                }
                Err(_) => {
                    if let Ok(mut g) = thread_state.lock() {
                        g.status = "failed".to_owned();
                        g.message = "本机 OAuth 回调监听异常。".to_owned();
                    }
                    return;
                }
            }
        }
    });

    if let Ok(mut map) = or_sessions().lock() {
        if map.len() > 24 {
            map.clear();
        }
        map.insert(session_id.clone(), state.clone());
    }
    let view = state.lock().map_err(|_| "授权状态锁异常。")?.view(&session_id);
    Ok(view)
}

async fn exchange_openrouter_code(code: &str, verifier: &str) -> Result<String> {
    let client = direct_probe_client()?;
    let payload = serde_json::to_string(&json!({
        "code": code,
        "code_verifier": verifier,
        "code_challenge_method": "S256",
    }))
    .map_err(|_| "无法序列化授权参数。".to_string())?;
    let resp = client
        .post("https://openrouter.ai/api/v1/auth/keys")
        .timeout(Duration::from_secs(12))
        .header("Content-Type", "application/json")
        .body(payload)
        .send()
        .await
        .map_err(|_| "连接 OpenRouter 交换密钥失败，请检查网络。".to_string())?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("OpenRouter 授权换取失败（HTTP {}）。", status.as_u16()));
    }
    let raw = resp
        .text()
        .await
        .map_err(|_| "读取 OpenRouter 响应失败。".to_string())?;
    let parsed: Value =
        serde_json::from_str(&raw).map_err(|_| "OpenRouter 返回格式无效。".to_string())?;
    let key = parsed
        .get("key")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 2048)
        .ok_or_else(|| "OpenRouter 未返回有效密钥。".to_string())?;
    Ok(key.to_owned())
}

pub async fn poll_openrouter_oauth(
    base: PathBuf,
    session_id: String,
) -> Result<OpenRouterOAuthView> {
    let state = or_sessions()
        .lock()
        .map_err(|_| "授权状态锁异常。")?
        .get(&session_id)
        .cloned()
        .ok_or_else(|| "授权会话已过期，请重新发起。".to_string())?;

    let exchange_pair = {
        let mut guard = state.lock().map_err(|_| "授权状态锁异常。")?;
        if guard.status == "code_received" {
            let code = guard.pending_code.take();
            if let Some(c) = code {
                guard.status = "exchanging".to_owned();
                guard.message = "正在向 OpenRouter 换取并加密保存密钥…".to_owned();
                Some((c, guard.verifier.clone()))
            } else {
                None
            }
        } else {
            return Ok(guard.view(&session_id));
        }
    };

    let Some((mut code, mut verifier)) = exchange_pair else {
        return Ok(state.lock().map_err(|_| "授权状态锁异常。")?.view(&session_id));
    };

    let exchanged = exchange_openrouter_code(&code, &verifier).await;
    code.zeroize();
    verifier.zeroize();

    let saved = match exchanged {
        Ok(key) => model_profiles::upsert_openrouter_key(&base, key),
        Err(err) => Err(err),
    };

    let mut guard = state.lock().map_err(|_| "授权状态锁异常。")?;
    match saved {
        Ok(profile_id) => {
            guard.status = "succeeded".to_owned();
            guard.profile_id = Some(profile_id);
            guard.message = "OpenRouter 网页授权成功，密钥已加密写入 Windows 凭据管理器。".to_owned();
        }
        Err(err) => {
            guard.status = "failed".to_owned();
            guard.message = err;
        }
    }
    Ok(guard.view(&session_id))
}

pub fn cancel_openrouter_oauth(session_id: &str) -> Result<OpenRouterOAuthView> {
    let state = or_sessions()
        .lock()
        .map_err(|_| "授权状态锁异常。")?
        .get(session_id)
        .cloned()
        .ok_or_else(|| "授权会话已不存在。".to_string())?;
    let mut guard = state.lock().map_err(|_| "授权状态锁异常。")?;
    guard.cancelled.store(true, Ordering::Release);
    if let Some(ref mut c) = guard.pending_code {
        c.zeroize();
    }
    guard.pending_code = None;
    guard.status = "cancelled".to_owned();
    guard.message = "已取消 OpenRouter 网页授权。".to_owned();
    Ok(guard.view(session_id))
}

// ---------------------------------------------------------------------------
// Read-only HTTP connectivity probe
// ---------------------------------------------------------------------------

pub async fn test_http_profile(base: PathBuf, profile_id: String) -> Result<HttpProbeResult> {
    let (conn, secret) = model_profiles::probe_target(&base, &profile_id)?;
    let client = direct_probe_client()?;

    let probe_url = match conn.protocol {
        Protocol::Ollama => format!("{}api/tags", conn.endpoint),
        Protocol::Openai | Protocol::Anthropic | Protocol::Gemini => {
            format!("{}models", conn.endpoint)
        }
    };

    let mut req = client.get(&probe_url);
    match conn.protocol {
        Protocol::Ollama => {}
        Protocol::Openai => {
            if let Some(k) = secret.as_ref() {
                req = req.header("Authorization", format!("Bearer {}", k.expose()));
            }
        }
        Protocol::Anthropic => {
            if let Some(k) = secret.as_ref() {
                req = req
                    .header("x-api-key", k.expose())
                    .header("anthropic-version", "2023-06-01");
            }
        }
        Protocol::Gemini => {
            if let Some(k) = secret.as_ref() {
                req = req.header("x-goog-api-key", k.expose());
            }
        }
    }

    let started = Instant::now();
    let resp = match req.send().await {
        Ok(r) => r,
        Err(err) => {
            let latency_ms = started.elapsed().as_millis() as u64;
            let message = if err.is_timeout() {
                "连接超时，请检查服务地址或本机网络。".to_owned()
            } else {
                "无法连接到目标地址，请确认服务已启动且 URL 正确。".to_owned()
            };
            return Ok(HttpProbeResult {
                ok: false,
                status_code: None,
                latency_ms,
                message,
                discovered_models: Vec::new(),
            });
        }
    };
    let latency_ms = started.elapsed().as_millis() as u64;
    let code = resp.status().as_u16();
    if !resp.status().is_success() {
        let message = match code {
            401 | 403 => "鉴权失败，请检查 API Key 是否有效。",
            404 => "未找到模型列表端点，但不代表聊天接口不可用。",
            429 => "服务频率或额度受限（HTTP 429）。",
            300..=399 => "服务要求跳转，已按安全策略拦截。",
            _ => "服务端返回异常状态。",
        };
        return Ok(HttpProbeResult {
            ok: false,
            status_code: Some(code),
            latency_ms,
            message: message.to_owned(),
            discovered_models: Vec::new(),
        });
    }

    let mut discovered_models = Vec::new();
    if let Ok(raw) = resp.text().await
        && raw.len() <= 512 * 1024
        && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
    {
        let arr = match conn.protocol {
            Protocol::Ollama | Protocol::Gemini => parsed.get("models").and_then(Value::as_array),
            Protocol::Openai | Protocol::Anthropic => parsed.get("data").and_then(Value::as_array),
        };
        if let Some(items) = arr {
            for item in items {
                let raw_name = match conn.protocol {
                    Protocol::Ollama | Protocol::Gemini => item.get("name").and_then(Value::as_str),
                    Protocol::Openai | Protocol::Anthropic => item.get("id").and_then(Value::as_str),
                };
                if let Some(name) = raw_name
                    && let Some(clean) = sanitize_discovered_model(conn.protocol, name)
                    && !discovered_models.contains(&clean)
                {
                    discovered_models.push(clean);
                    if discovered_models.len() >= MAX_DISCOVERED_MODELS {
                        break;
                    }
                }
            }
        }
    }

    let message = if discovered_models.is_empty() {
        format!("连接正常（{latency_ms} ms）")
    } else {
        format!("连接正常（{latency_ms} ms · 发现 {} 个模型）", discovered_models.len())
    };
    Ok(HttpProbeResult {
        ok: true,
        status_code: Some(code),
        latency_ms,
        message,
        discovered_models,
    })
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_rfc7636_vector_matches() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
        assert_eq!(pkce_s256_challenge(verifier), expected);
    }

    #[test]
    fn base64url_padding_cases() {
        assert_eq!(base64url_nopad(b""), "");
        assert_eq!(base64url_nopad(b"f"), "Zg");
        assert_eq!(base64url_nopad(b"fo"), "Zm8");
        assert_eq!(base64url_nopad(b"foo"), "Zm9v");
        assert_eq!(base64url_nopad(&[0xfb, 0xff]), "-_8");
    }

    #[test]
    fn external_url_validation_rejects_unsafe_schemes_and_creds() {
        assert!(validate_external_https_url("https://openrouter.ai/auth?code_challenge=abc").is_ok());
        assert!(validate_external_https_url("http://openrouter.ai/auth").is_err());
        assert!(validate_external_https_url("javascript:alert(1)").is_err());
        assert!(validate_external_https_url("file:///C:/Windows/System32/cmd.exe").is_err());
        assert!(validate_external_https_url("https://user:pass@openrouter.ai/auth").is_err());
        assert!(validate_external_https_url("https://openrouter.ai/auth\r\nfoo").is_err());
        assert!(validate_external_https_url("https://openrouter.ai/auth bad").is_err());
    }

    #[test]
    fn strip_ansi_removes_csi_and_osc_sequences() {
        let s = "\x1b[32mLogged in\x1b[0m \x1b]8;;https://auth.openai.com/x\x07Open\x1b]8;;\x07";
        assert_eq!(strip_ansi(s), "Logged in Open");
    }

    #[test]
    fn extracts_auth_url_and_device_code() {
        let log = "Visit \x1b[36mhttps://auth.openai.com/codex/device\x1b[0m and enter code ABCD-1234.\n";
        assert_eq!(
            extract_allowed_https_url(log).as_deref(),
            Some("https://auth.openai.com/codex/device")
        );
        assert_eq!(extract_device_code(log).as_deref(), Some("ABCD-1234"));
    }

    #[test]
    fn sanitize_discovered_model_filters_invalid_slugs() {
        assert_eq!(
            sanitize_discovered_model(Protocol::Gemini, "models/gemini-2.5-flash").as_deref(),
            Some("gemini-2.5-flash")
        );
        assert!(sanitize_discovered_model(Protocol::Gemini, "openai/gpt-4o").is_none());
        assert!(sanitize_discovered_model(Protocol::Openai, "bad/../model").is_none());
        assert!(sanitize_discovered_model(Protocol::Openai, "a::b").is_none());
        assert_eq!(
            sanitize_discovered_model(Protocol::Openai, "openai/gpt-4o").as_deref(),
            Some("openai/gpt-4o")
        );
    }

    #[test]
    fn cli_provider_kind_supports_all_eight_providers() {
        for (raw, expected) in [
            ("codex", CliProviderKind::Codex),
            ("claude", CliProviderKind::Claude),
            ("antigravity", CliProviderKind::Antigravity),
            ("agy", CliProviderKind::Antigravity),
            ("qwen", CliProviderKind::Qwen),
            ("opencode", CliProviderKind::OpenCode),
            ("cursor", CliProviderKind::Cursor),
            ("copilot", CliProviderKind::Copilot),
            ("doubao", CliProviderKind::Doubao),
            ("豆包", CliProviderKind::Doubao),
            ("gemini", CliProviderKind::Gemini),
            ("grok", CliProviderKind::Grok),
            ("xai", CliProviderKind::Grok),
            ("kiro", CliProviderKind::Kiro),
            ("amp", CliProviderKind::Amp),
            ("cline", CliProviderKind::Cline),
            ("kimi", CliProviderKind::Kimi),
            ("droid", CliProviderKind::Droid),
        ] {
            assert_eq!(CliProviderKind::parse(raw).unwrap(), expected);
        }
        assert_eq!(CliProviderKind::all().len(), 15);
        assert!(CliProviderKind::parse("unknown-cli").is_err());
        assert_eq!(
            numeric_version_parts("grok 1.0.116"),
            Some(vec![1, 0, 116])
        );
        assert_eq!(
            compare_numeric_versions(&[0, 0, 1797912038], &[0, 0, 1797912039]),
            std::cmp::Ordering::Less
        );
        assert_eq!(
            compare_numeric_versions(&[1, 2], &[1, 2, 0]),
            std::cmp::Ordering::Equal
        );
        assert_eq!(
            extract_allowed_https_url("Open https://github.com/login/device to continue").as_deref(),
            Some("https://github.com/login/device")
        );
        assert_eq!(
            extract_allowed_https_url("Sign in at https://cursor.com/loginDeepControl").as_deref(),
            Some("https://cursor.com/loginDeepControl")
        );
    }

    #[test]
    fn doubao_auth_output_requires_verified_login() {
        assert!(doubao_auth_output_ok("登录成功，账号已通过验证\n用户 ID：123"));
        assert!(!doubao_auth_output_ok("尚未登录，请先运行 doubao login"));
        assert!(!doubao_auth_output_ok("not logged in"));
        assert!(!doubao_auth_output_ok(""));
    }

    #[test]
    fn doubao_has_no_fabricated_fallback_models() {
        assert!(CliProviderKind::Doubao.models().is_empty());
    }

    #[test]
    fn parses_doubao_model_list_json() {
        let raw = "[cli-chat] starting\n\
{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":{\"type\":\"model_list\",\"models\":[\
{\"id\":\"9\",\"name\":\"Auto\",\"is_default\":false,\"efforts\":[\"low\",\"medium\",\"high\"],\"default_effort\":\"medium\"},\
{\"id\":\"seed-2-2-preview\",\"name\":\"豆包 2.2 Turbo\",\"is_default\":false,\"efforts\":[\"low\",\"medium\",\"high\",\"xhigh\",\"max\"],\"default_effort\":\"high\"},\
{\"id\":\"person-deepseek-v4-1-flash-261017\",\"name\":\"DeepSeek V4.1 Flash\",\"is_default\":true,\"efforts\":[\"low\",\"medium\",\"high\"]},\
{\"id\":\"seed-2-2-preview\",\"name\":\"duplicate\",\"is_default\":false,\"efforts\":[]},\
{\"id\":\"bad/../slug\",\"name\":\"bad\",\"is_default\":false,\"efforts\":[\"low\"]},\
{\"id\":\"9\",\"name\":\"dup numeric\",\"is_default\":false,\"efforts\":[]}]}}\n";
        let (models, model_names, efforts) = parse_doubao_models_stdout(raw);
        assert_eq!(models, vec!["9", "seed-2-2-preview", "person-deepseek-v4-1-flash-261017"]);
        assert_eq!(model_names.get("9").map(String::as_str), Some("Auto"));
        assert_eq!(model_names.get("seed-2-2-preview").map(String::as_str), Some("豆包 2.2 Turbo"));
        assert_eq!(
            model_names.get("person-deepseek-v4-1-flash-261017").map(String::as_str),
            Some("DeepSeek V4.1 Flash")
        );
        assert_eq!(
            efforts.get("9"),
            Some(&vec!["low".to_owned(), "medium".to_owned(), "high".to_owned()])
        );
        assert_eq!(
            efforts.get("seed-2-2-preview"),
            Some(&vec![
                "low".to_owned(),
                "medium".to_owned(),
                "high".to_owned(),
                "xhigh".to_owned(),
                "max".to_owned()
            ])
        );
    }

    #[test]
    fn parses_live_codex_cache_and_agy_models() {
        let codex_json = r#"{
            "models": [
                {
                    "slug": "gpt-6.3-astra",
                    "visibility": "list",
                    "supported_reasoning_levels": [
                        {"effort": "low"},
                        {"effort": "medium"},
                        {"effort": "high"},
                        {"effort": "persistent"}
                    ]
                },
                {"slug": "hidden-model", "visibility": "hide"},
                {"slug": "gpt-6.2-sol", "visibility": "list"},
                {"slug": "gpt-6.3-astra", "visibility": "list"},
                {"slug": "bad/../slug", "visibility": "list"}
            ]
        }"#;
        let (codex_models, codex_efforts) = parse_codex_models_cache(codex_json);
        assert_eq!(codex_models, vec!["gpt-6.3-astra", "gpt-6.2-sol"]);
        assert_eq!(
            codex_efforts.get("gpt-6.3-astra"),
            Some(&vec!["low".to_owned(), "medium".to_owned(), "high".to_owned()])
        );

        assert_eq!(strip_effort_suffix("gemini-4-neon-xhigh"), ("gemini-4-neon", Some("xhigh")));
        assert_eq!(strip_effort_suffix("gemini-pro-orchestrator-neon"), ("gemini-pro-orchestrator-neon", None));

        let agy_out = concat!(
            "Fetching available models...\n",
            "gemini-4-neon-high\tGemini Neon (High)\n",
            "gemini-4-neon-xhigh\tGemini Neon (XHigh)\n",
            "gemini-4-neon-medium\tGemini Neon (Medium)\n",
            "gemini-4-neon-low\tGemini Neon (Low)\n",
            "gemini-4-carbon-medium\tGemini Carbon (Medium)\n",
            "gemini-4-carbon-high\tGemini Carbon (High)\n",
            "gemini-4-carbon-low\tGemini Carbon (Low)\n",
            "gemini-helium-high\tGemini Helium (High)\n",
            "gemini-4-hydrogen-low\tGemini Hydrogen (Low)\n",
            "gemini-pro-orchestrator-neon\tOrchestrator (Neon)\n",
            "gemini-pro-orchestrator\tOrchestrator (Carbon)\n",
            "other-line ignored\n"
        );
        let (agy_models, agy_efforts) = parse_agy_models_stdout(agy_out);
        assert_eq!(
            agy_models,
            vec![
                "gemini-4-neon",
                "gemini-4-carbon",
                "gemini-helium",
                "gemini-4-hydrogen",
                "gemini-pro-orchestrator-neon",
                "gemini-pro-orchestrator",
            ]
        );
        assert_eq!(
            agy_efforts.get("gemini-4-neon"),
            Some(&vec!["low".to_owned(), "medium".to_owned(), "high".to_owned(), "xhigh".to_owned()])
        );
        assert_eq!(
            agy_efforts.get("gemini-4-carbon"),
            Some(&vec!["low".to_owned(), "medium".to_owned(), "high".to_owned()])
        );
        assert_eq!(
            agy_efforts.get("gemini-pro-orchestrator-neon"),
            Some(&Vec::<String>::new())
        );

        assert!(valid_cli_model_slug("gemini-4-neon"));
        assert!(valid_cli_model_slug("openai/gpt-6.3-astra"));
        assert!(!valid_cli_model_slug("bad/../slug"));
        assert!(!valid_cli_model_slug("a::b"));
    }

    #[test]
    fn sorts_signed_in_cli_views_by_popularity_before_other_tiers() {
        let make = |id: &str, installed: bool, authenticated: bool| CliProviderView {
            id: id.to_owned(),
            label: id.to_owned(),
            installed,
            binary_path: None,
            version: None,
            authenticated,
            auth_method: None,
            account_hint: None,
            supports_browser_auth: true,
            supports_device_auth: false,
            supports_code_submit: false,
            install_hint: String::new(),
            models: vec!["m1".to_owned()],
            model_names: HashMap::new(),
            model_efforts: HashMap::new(),
            preferred: false,
            preferred_model: None,
        };
        let mut views = vec![
            make("copilot", false, false),
            make("qwen", true, false),
            make("doubao", true, true),
            make("claude", false, false),
            make("antigravity", true, true),
            make("codex", true, true),
        ];
        sort_cli_views(&mut views);
        let ids: Vec<&str> = views.iter().map(|v| v.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["codex", "antigravity", "doubao", "qwen", "claude", "copilot"]
        );
    }

    #[test]
    fn apply_cli_pref_overlays_without_reprobing() {
        let make_view = |id: &str, installed: bool, authenticated: bool| CliProviderView {
            id: id.to_owned(),
            label: id.to_owned(),
            installed,
            binary_path: None,
            version: None,
            authenticated,
            auth_method: None,
            account_hint: None,
            supports_browser_auth: true,
            supports_device_auth: false,
            supports_code_submit: false,
            install_hint: String::new(),
            models: vec!["m1".to_owned()],
            model_names: HashMap::new(),
            model_efforts: HashMap::new(),
            preferred: false,
            preferred_model: None,
        };
        let mut views = vec![
            make_view("codex", true, true),
            make_view("antigravity", true, true),
            make_view("claude", false, false),
        ];
        views[0].preferred = true;
        views[0].preferred_model = Some("old".to_owned());

        let pref = CliPreference {
            provider: "antigravity".to_owned(),
            model: "gemini-4-neon".to_owned(),
        };
        apply_cli_pref(&mut views, Some(&pref));
        assert!(!views[0].preferred);
        assert!(views[0].preferred_model.is_none());
        assert!(views[1].preferred);
        assert_eq!(views[1].preferred_model.as_deref(), Some("gemini-4-neon"));
        assert!(!views[2].preferred);

        // Uninstalled / unauthenticated provider must not become preferred
        let unauth_pref = CliPreference {
            provider: "claude".to_owned(),
            model: "claude-opus-5-5".to_owned(),
        };
        apply_cli_pref(&mut views, Some(&unauth_pref));
        assert!(views.iter().all(|v| !v.preferred && v.preferred_model.is_none()));

        apply_cli_pref(&mut views, None);
        assert!(views.iter().all(|v| !v.preferred && v.preferred_model.is_none()));
    }

    #[test]
    fn cli_disk_cache_round_trips_and_overlays_pref() {
        let dir = tempfile::Builder::new()
            .prefix("cc-cli-cache-test-")
            .tempdir()
            .unwrap();
        let cached = vec![CliProviderView {
            id: "codex".to_owned(),
            label: "OpenAI Codex".to_owned(),
            installed: true,
            binary_path: None,
            version: Some("1.0.0".to_owned()),
            authenticated: true,
            auth_method: Some("oauth".to_owned()),
            account_hint: Some("ok".to_owned()),
            supports_browser_auth: true,
            supports_device_auth: false,
            supports_code_submit: false,
            install_hint: String::new(),
            models: vec!["gpt-5".to_owned()],
            model_names: HashMap::new(),
            model_efforts: HashMap::new(),
            preferred: false,
            preferred_model: None,
        }];
        save_cli_disk_cache(dir.path(), &cached);
        let loaded = load_cli_disk_cache(dir.path()).expect("disk cache should load");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, "codex");
        assert_eq!(loaded[0].models, vec!["gpt-5"]);

        let pref = CliPreference {
            provider: "codex".to_owned(),
            model: "gpt-5".to_owned(),
        };
        save_cli_pref(dir.path(), Some(&pref)).unwrap();
        // Reset in-memory cache so disk path is exercised cleanly.
        invalidate_cli_probe_cache();
        let fast = list_cli_providers_cached(dir.path(), false);
        assert_eq!(fast.len(), 1);
        assert_eq!(fast[0].id, "codex");
        assert!(fast[0].preferred);
        assert_eq!(fast[0].preferred_model.as_deref(), Some("gpt-5"));
    }
}
