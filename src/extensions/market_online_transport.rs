//! Transport boundary for SM03-B1 online public extension catalogs.
//!
//! Only fixed HTTPS official hosts and fixed path shapes are accepted. There is
//! intentionally no configurable base URL, proxy, auth, cookie, or retry input.

use std::{fmt, sync::Arc};
use url::Url;

pub const MAX_BODY_BYTES: usize = 1024 * 1024; // 1 MiB hard per-response ceiling

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportError {
    Unavailable,
    InvalidRequestUrl,
    Timeout,
    Network,
    TooLarge,
    HttpStatus(u16),
    ContentType,
    RedirectedUrl,
    InvalidBody,
}

impl TransportError {
    pub fn safe_message(&self) -> String {
        match self {
            Self::Unavailable => {
                "在线公开目录不可用：当前构建未启用 model-client 或传输不可用。".to_string()
            }
            Self::InvalidRequestUrl => "在线目录目标地址未通过固定来源白名单校验。".to_string(),
            Self::Timeout => "公开目录请求超时，未自动重试。".to_string(),
            Self::Network => "公开目录连接失败（未自动重试，不使用代理或凭据）。".to_string(),
            Self::TooLarge => "公开目录响应超过 1MiB 大小上限，已中止读取。".to_string(),
            Self::HttpStatus(code) => {
                format!("公开目录返回非 2xx 状态（HTTP {code}），已拒绝且不跟随重定向。")
            }
            Self::ContentType => {
                "公开目录响应 Content-Type 不是 application/json，已拒绝。".to_string()
            }
            Self::RedirectedUrl => "公开目录响应最终地址与请求地址不一致，已拒绝。".to_string(),
            Self::InvalidBody => "公开目录响应不是有效 UTF-8 JSON 或结构异常。".to_string(),
        }
    }
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.safe_message())
    }
}

impl std::error::Error for TransportError {}

impl From<TransportError> for String {
    fn from(value: TransportError) -> Self {
        value.safe_message()
    }
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub content_length: Option<u64>,
    pub final_url: String,
    pub body: Vec<u8>,
}

pub trait HttpTransport: Send + Sync {
    fn get(&self, url: &Url) -> std::result::Result<HttpResponse, TransportError>;
}

pub(crate) fn is_lower_hex_40(s: &str) -> bool {
    s.len() == 40
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn has_no_encoded_traversal(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && !lower.contains("%2e")
        && !lower.contains("%5c")
}

/// Defense-in-depth check on the exact URL passed to reqwest. URLs are built by
/// code from constant origins, never from user-provided URLs.
pub fn validate_outbound_url(url: &Url) -> std::result::Result<(), TransportError> {
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.cannot_be_a_base()
    {
        return Err(TransportError::InvalidRequestUrl);
    }
    let host = url.host_str().unwrap_or("");
    let segments: Vec<&str> = url.path_segments().map(|s| s.collect()).unwrap_or_default();
    match host {
        "registry.modelcontextprotocol.io" => {
            let list_shape =
                segments.len() == 2 && segments[0] == "v0.1" && segments[1] == "servers";
            let detail_shape = segments.len() == 5
                && segments[0] == "v0.1"
                && segments[1] == "servers"
                && segments[3] == "versions"
                && has_no_encoded_traversal(segments[2])
                && !segments[2].to_ascii_lowercase().contains("%3f")
                && !segments[2].to_ascii_lowercase().contains("%23")
                && has_no_encoded_traversal(segments[4])
                && !segments[4].to_ascii_lowercase().contains("%2f");
            if !list_shape && !detail_shape {
                return Err(TransportError::InvalidRequestUrl);
            }
            if detail_shape && url.query().is_some() {
                return Err(TransportError::InvalidRequestUrl);
            }
            let mut seen = [false; 3];
            for (k, v) in url.query_pairs() {
                if !list_shape || v.contains(char::is_control) || v.len() > 2048 {
                    return Err(TransportError::InvalidRequestUrl);
                }
                let idx = match k.as_ref() {
                    "limit" => {
                        if v != "50" {
                            return Err(TransportError::InvalidRequestUrl);
                        }
                        0
                    }
                    "version" => {
                        if v != "latest" {
                            return Err(TransportError::InvalidRequestUrl);
                        }
                        1
                    }
                    "cursor" => 2,
                    _ => return Err(TransportError::InvalidRequestUrl),
                };
                if seen[idx] {
                    return Err(TransportError::InvalidRequestUrl);
                }
                seen[idx] = true;
            }
            Ok(())
        }
        "api.github.com" => {
            if segments.len() < 4
                || segments[0] != "repos"
                || !matches!(segments[1], "openai" | "anthropics")
                || segments[2] != "skills"
            {
                return Err(TransportError::InvalidRequestUrl);
            }
            if segments.len() == 7 && segments[3..] == ["git", "ref", "heads", "main"] {
                return if url.query().is_none() {
                    Ok(())
                } else {
                    Err(TransportError::InvalidRequestUrl)
                };
            }
            if segments[3] != "contents" {
                return Err(TransportError::InvalidRequestUrl);
            }
            let tail = &segments[4..];
            let shape_ok = match (segments[1], tail) {
                ("openai", ["skills", ".curated"]) => true,
                ("openai", ["skills", ".curated", slug]) => is_valid_transport_slug(slug),
                ("openai", ["skills", ".curated", slug, "references"]) => {
                    is_valid_transport_slug(slug)
                }
                ("openai", ["skills", ".curated", slug, "references", file]) => {
                    is_valid_transport_slug(slug) && is_safe_ref_text_basename(file)
                }
                ("openai", ["skills", ".curated", slug, file]) => {
                    is_valid_transport_slug(slug) && is_allowed_package_root_file(file)
                }
                ("anthropics", ["skills"]) => true,
                ("anthropics", ["skills", slug]) => is_valid_transport_slug(slug),
                ("anthropics", ["skills", slug, "references"]) => {
                    is_valid_transport_slug(slug)
                }
                ("anthropics", ["skills", slug, "references", file]) => {
                    is_valid_transport_slug(slug) && is_safe_ref_text_basename(file)
                }
                ("anthropics", ["skills", slug, file]) => {
                    is_valid_transport_slug(slug) && is_allowed_package_root_file(file)
                }
                _ => false,
            };
            if !shape_ok {
                return Err(TransportError::InvalidRequestUrl);
            }
            for seg in tail {
                if !has_no_encoded_traversal(seg) {
                    return Err(TransportError::InvalidRequestUrl);
                }
            }
            let pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
            if pairs.len() != 1 || pairs[0].0 != "ref" || !is_lower_hex_40(&pairs[0].1) {
                return Err(TransportError::InvalidRequestUrl);
            }
            Ok(())
        }
        _ => Err(TransportError::InvalidRequestUrl),
    }
}

fn is_valid_transport_slug(s: &str) -> bool {
    if s.is_empty()
        || s.len() > 64
        || !s.is_ascii()
        || !s
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return false;
    }
    let b = s.as_bytes();
    b[0] != b'-' && b[b.len() - 1] != b'-' && !s.contains("--")
}

pub(crate) fn is_allowed_package_root_file(name: &str) -> bool {
    matches!(
        name,
        "SKILL.md"
            | "LICENSE"
            | "LICENSE.txt"
            | "LICENSE.md"
            | "README.md"
            | "NOTICE"
            | "NOTICE.txt"
    )
}

pub(crate) fn is_license_file_name(name: &str) -> bool {
    matches!(name, "LICENSE" | "LICENSE.txt" | "LICENSE.md")
}

/// Strict ASCII safe basename for files directly inside `references/`.
/// Only `<stem>.md` or `<stem>.txt` with stem `[A-Za-z0-9_-]+`, never dot-prefixed,
/// never Windows reserved names (CON/PRN/AUX/NUL/COM1-9/LPT1-9).
pub(crate) fn is_safe_ref_text_basename(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 128
        || !name.is_ascii()
        || name.starts_with('.')
        || name.ends_with('.')
        || name.ends_with(' ')
    {
        return false;
    }
    let stem = if let Some(s) = name.strip_suffix(".md") {
        s
    } else if let Some(s) = name.strip_suffix(".txt") {
        s
    } else {
        return false;
    };
    if stem.is_empty()
        || !stem
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return false;
    }
    let up = stem.to_ascii_uppercase();
    if matches!(up.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return false;
    }
    if up.len() == 4
        && (up.starts_with("COM") || up.starts_with("LPT"))
        && matches!(up.as_bytes()[3], b'1'..=b'9')
    {
        return false;
    }
    true
}

/// Pure response policy shared by production and fixture transports: exact final
/// URL (no silent redirect), 2xx only, JSON content-type, and 1 MiB body cap.
pub fn validate_http_response(
    request_url: &Url,
    resp: &HttpResponse,
) -> std::result::Result<(), TransportError> {
    let final_url = Url::parse(&resp.final_url).map_err(|_| TransportError::RedirectedUrl)?;
    if &final_url != request_url {
        return Err(TransportError::RedirectedUrl);
    }
    if !(200..300).contains(&resp.status) {
        return Err(TransportError::HttpStatus(resp.status));
    }
    let essence = resp
        .content_type
        .as_deref()
        .and_then(|ct| ct.split(';').next())
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    if essence != "application/json" {
        return Err(TransportError::ContentType);
    }
    if resp
        .content_length
        .is_some_and(|n| n > MAX_BODY_BYTES as u64)
        || resp.body.len() > MAX_BODY_BYTES
    {
        return Err(TransportError::TooLarge);
    }
    Ok(())
}

pub fn parse_json_response(
    request_url: &Url,
    resp: &HttpResponse,
) -> std::result::Result<serde_json::Value, TransportError> {
    validate_http_response(request_url, resp)?;
    serde_json::from_slice(&resp.body).map_err(|_| TransportError::InvalidBody)
}

/// Bounded incremental accumulator used by the reqwest chunk loop.
#[derive(Debug, Default)]
pub struct BoundedBody {
    buf: Vec<u8>,
}

impl BoundedBody {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &[u8]) -> std::result::Result<(), TransportError> {
        if self.buf.len().saturating_add(chunk.len()) > MAX_BODY_BYTES {
            return Err(TransportError::TooLarge);
        }
        self.buf.extend_from_slice(chunk);
        Ok(())
    }

    pub fn into_vec(self) -> Vec<u8> {
        self.buf
    }
}

struct DisabledTransport;

impl HttpTransport for DisabledTransport {
    fn get(&self, _url: &Url) -> std::result::Result<HttpResponse, TransportError> {
        Err(TransportError::Unavailable)
    }
}

pub fn default_transport() -> std::result::Result<Arc<dyn HttpTransport>, TransportError> {
    #[cfg(feature = "model-client")]
    {
        Ok(Arc::new(ReqwestTransport::new()?))
    }
    #[cfg(not(feature = "model-client"))]
    {
        Ok(Arc::new(DisabledTransport))
    }
}

#[cfg(feature = "model-client")]
pub struct ReqwestTransport {
    client: reqwest::Client,
}

#[cfg(feature = "model-client")]
impl ReqwestTransport {
    pub fn new() -> std::result::Result<Self, TransportError> {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::ACCEPT,
            reqwest::header::HeaderValue::from_static("application/json"),
        );
        let client = reqwest::Client::builder()
            .default_headers(headers)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_gzip()
            .referer(false)
            .pool_max_idle_per_host(0)
            .connect_timeout(std::time::Duration::from_secs(5))
            .timeout(std::time::Duration::from_secs(12))
            .user_agent("OpenSilk-Market-Online/1.0")
            .build()
            .map_err(|_| TransportError::Network)?;
        Ok(Self { client })
    }

    async fn get_async(&self, url: Url) -> std::result::Result<HttpResponse, TransportError> {
        let mut res = self.client.get(url).send().await.map_err(|e| {
            if e.is_timeout() {
                TransportError::Timeout
            } else {
                TransportError::Network
            }
        })?;
        let status = res.status().as_u16();
        let final_url = res.url().to_string();
        let content_type = res
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let content_length = res
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok());
        if content_length.is_some_and(|n| n > MAX_BODY_BYTES as u64) {
            return Err(TransportError::TooLarge);
        }
        let mut body = BoundedBody::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| {
            if e.is_timeout() {
                TransportError::Timeout
            } else {
                TransportError::Network
            }
        })? {
            body.push(&chunk)?;
        }
        Ok(HttpResponse {
            status,
            content_type,
            content_length,
            final_url,
            body: body.into_vec(),
        })
    }
}

#[cfg(feature = "model-client")]
impl HttpTransport for ReqwestTransport {
    fn get(&self, url: &Url) -> std::result::Result<HttpResponse, TransportError> {
        validate_outbound_url(url)?;
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| TransportError::Network)?;
        rt.block_on(async {
            tokio::time::timeout(
                std::time::Duration::from_secs(15),
                self.get_async(url.clone()),
            )
            .await
            .map_err(|_| TransportError::Timeout)?
        })
    }
}
