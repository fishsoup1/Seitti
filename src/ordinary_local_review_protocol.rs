//! Fixed localhost-only ordinary rule review helper protocol.
//!
//! Transport is plain `std::net::TcpStream` over IPv4 `127.0.0.1` to a user-supplied
//! high port. No DNS, proxy, redirect, retry, cookie, credential or generic model
//! client is used. Request and response bodies are strict whitelist JSON.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpStream};
use std::time::{Duration, Instant};

pub const COMMAND_NAME: &str = "ordinary_local_review_v1";
pub const HOST: &str = "127.0.0.1";
pub const PATH: &str = "/opensilk-rule-review-v1";
pub const PORT_MIN: u16 = 49152;
pub const PORT_MAX: u16 = 65535;
pub const MAX_BODY_BYTES: usize = 8192;
pub const MAX_HEAD_BYTES: usize = 4096;
pub const TOTAL_BUDGET: Duration = Duration::from_secs(5);
pub const MAX_GROUPS: usize = 34;
pub const MAX_CANDIDATES: usize = 3;
pub const MAX_ROWS: u8 = 12;
pub const MAX_CHECKED: u8 = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GroupKind {
    Field,
    Pager,
    Click,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocatorKind {
    Css,
    Xpath,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Shape {
    Tag,
    Class,
    Id,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Candidate {
    pub id: u8,
    #[serde(rename = "locatorKind")]
    pub locator_kind: LocatorKind,
    pub shape: Shape,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Group {
    pub id: u16,
    pub kind: GroupKind,
    pub candidates: Vec<Candidate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub version: u8,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub rows: u8,
    pub checked: u8,
    pub groups: Vec<Group>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Recommendation {
    #[serde(rename = "groupId")]
    pub group_id: u16,
    #[serde(rename = "candidateId")]
    pub candidate_id: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Response {
    pub version: u8,
    #[serde(rename = "requestId")]
    pub request_id: String,
    pub recommendations: Vec<Recommendation>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProtocolError {
    InvalidConfirmation,
    InvalidPort,
    InvalidRequest,
    RequestTooLarge,
    ConnectFailed,
    Timeout,
    Io,
    ResponseTooLarge,
    InvalidResponse,
}

impl ProtocolError {
    pub const fn message(self) -> &'static str {
        match self {
            Self::InvalidConfirmation => "需明确确认后才请求本机服务。",
            Self::InvalidPort => "本机服务端口无效。",
            Self::InvalidRequest => "本机服务请求结构无效。",
            Self::RequestTooLarge => "本机服务请求超出 8 KiB 上限。",
            Self::ConnectFailed => "无法连接本机服务。",
            Self::Timeout => "本机服务请求超时。",
            Self::Io => "本机服务通信失败。",
            Self::ResponseTooLarge => "本机服务响应超出 8 KiB 上限。",
            Self::InvalidResponse => "本机服务响应无效。",
        }
    }
}

impl std::fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for ProtocolError {}

pub fn validate_port(port: u16) -> Result<(), ProtocolError> {
    if (PORT_MIN..=PORT_MAX).contains(&port) {
        Ok(())
    } else {
        Err(ProtocolError::InvalidPort)
    }
}

fn is_request_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn check_request(request: &Request) -> Result<(), ProtocolError> {
    let fail = || ProtocolError::InvalidRequest;
    if request.version != 1 || !is_request_id(&request.request_id) {
        return Err(fail());
    }
    if !(1..=MAX_ROWS).contains(&request.rows) || request.checked > MAX_CHECKED {
        return Err(fail());
    }
    if request.groups.is_empty() || request.groups.len() > MAX_GROUPS {
        return Err(fail());
    }
    for (group_index, group) in request.groups.iter().enumerate() {
        if usize::from(group.id) != group_index + 1 {
            return Err(fail());
        }
        if group.candidates.is_empty() || group.candidates.len() > MAX_CANDIDATES {
            return Err(fail());
        }
        for (candidate_index, candidate) in group.candidates.iter().enumerate() {
            if usize::from(candidate.id) != candidate_index + 1 {
                return Err(fail());
            }
        }
    }
    let canonical = serde_json::to_string(request).map_err(|_| fail())?;
    if canonical.len() > MAX_BODY_BYTES {
        return Err(ProtocolError::RequestTooLarge);
    }
    Ok(())
}

pub fn validate_request(raw: &str) -> Result<Request, ProtocolError> {
    if raw.len() > MAX_BODY_BYTES {
        return Err(ProtocolError::RequestTooLarge);
    }
    let request: Request =
        serde_json::from_str(raw).map_err(|_| ProtocolError::InvalidRequest)?;
    check_request(&request)?;
    Ok(request)
}

fn check_response(response: &Response, request: &Request) -> Result<(), ProtocolError> {
    if response.version != 1 || response.request_id != request.request_id {
        return Err(ProtocolError::InvalidResponse);
    }
    if response.recommendations.len() > request.groups.len() {
        return Err(ProtocolError::InvalidResponse);
    }
    let mut seen_groups = HashSet::new();
    for rec in &response.recommendations {
        let group = request
            .groups
            .iter()
            .find(|group| group.id == rec.group_id)
            .ok_or(ProtocolError::InvalidResponse)?;
        if !group
            .candidates
            .iter()
            .any(|candidate| candidate.id == rec.candidate_id)
        {
            return Err(ProtocolError::InvalidResponse);
        }
        if !seen_groups.insert(rec.group_id) {
            return Err(ProtocolError::InvalidResponse);
        }
    }
    Ok(())
}

pub fn validate_response(raw: &str, request: &Request) -> Result<Response, ProtocolError> {
    if raw.len() > MAX_BODY_BYTES {
        return Err(ProtocolError::ResponseTooLarge);
    }
    let response: Response =
        serde_json::from_str(raw).map_err(|_| ProtocolError::InvalidResponse)?;
    check_response(&response, request)?;
    Ok(response)
}

fn remaining(deadline: Instant) -> Result<Duration, ProtocolError> {
    match deadline.checked_duration_since(Instant::now()) {
        Some(left) if !left.is_zero() => Ok(left),
        _ => Err(ProtocolError::Timeout),
    }
}

fn apply_timeouts(stream: &mut TcpStream, deadline: Instant) -> Result<(), ProtocolError> {
    let left = remaining(deadline)?;
    stream
        .set_read_timeout(Some(left))
        .map_err(|_| ProtocolError::Io)?;
    stream
        .set_write_timeout(Some(left))
        .map_err(|_| ProtocolError::Io)?;
    Ok(())
}

fn write_all_deadline(
    stream: &mut TcpStream,
    mut data: &[u8],
    deadline: Instant,
) -> Result<(), ProtocolError> {
    while !data.is_empty() {
        apply_timeouts(stream, deadline)?;
        match stream.write(data) {
            Ok(0) => return Err(ProtocolError::Io),
            Ok(written) => data = &data[written..],
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error)
                if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
            {
                return Err(ProtocolError::Timeout);
            }
            Err(_) => return Err(ProtocolError::Io),
        }
    }
    Ok(())
}

fn read_some(
    stream: &mut TcpStream,
    buffer: &mut [u8],
    deadline: Instant,
) -> Result<usize, ProtocolError> {
    loop {
        apply_timeouts(stream, deadline)?;
        match stream.read(buffer) {
            Ok(read) => return Ok(read),
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error)
                if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
            {
                return Err(ProtocolError::Timeout);
            }
            Err(_) => return Err(ProtocolError::Io),
        }
    }
}

fn read_head(
    stream: &mut TcpStream,
    deadline: Instant,
) -> Result<(Vec<u8>, Vec<u8>), ProtocolError> {
    let mut buffered = Vec::with_capacity(512);
    let mut chunk = [0u8; 1024];
    loop {
        if let Some(position) = buffered
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
        {
            if position > MAX_HEAD_BYTES {
                return Err(ProtocolError::InvalidResponse);
            }
            let head = buffered[..position].to_vec();
            let body_prefix = buffered[position + 4..].to_vec();
            return Ok((head, body_prefix));
        }
        if buffered.len() > MAX_HEAD_BYTES {
            return Err(ProtocolError::InvalidResponse);
        }
        let read = read_some(stream, &mut chunk, deadline)?;
        if read == 0 {
            return Err(ProtocolError::InvalidResponse);
        }
        buffered.extend_from_slice(&chunk[..read]);
    }
}

fn json_content_type(value: &str) -> bool {
    let mut parts = value.split(';');
    let media = parts.next().unwrap_or("").trim();
    if !media.eq_ignore_ascii_case("application/json") {
        return false;
    }
    let mut parameters = 0usize;
    for part in parts {
        parameters += 1;
        if parameters > 1 || !part.trim().eq_ignore_ascii_case("charset=utf-8") {
            return false;
        }
    }
    true
}

fn parse_head(head: &[u8]) -> Result<usize, ProtocolError> {
    let fail = || ProtocolError::InvalidResponse;
    if head.is_empty() || head.len() > MAX_HEAD_BYTES {
        return Err(fail());
    }
    let text = std::str::from_utf8(head).map_err(|_| fail())?;
    let printable = |line: &str| {
        line.bytes()
            .all(|b| b == b'\t' || (0x20..=0x7e).contains(&b))
    };
    let mut lines = text.split("\r\n");
    let status = lines.next().ok_or_else(fail)?;
    if !printable(status) {
        return Err(fail());
    }
    let rest = status.strip_prefix("HTTP/1.1 ").ok_or_else(fail)?;
    if rest != "200" && !rest.starts_with("200 ") {
        return Err(fail());
    }
    let mut content_type_seen = false;
    let mut content_length: Option<usize> = None;
    let mut connection_seen = false;
    for line in lines {
        if line.is_empty() || !printable(line) {
            return Err(fail());
        }
        let (name, value) = line.split_once(':').ok_or_else(fail)?;
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(fail());
        }
        let value = value.trim_matches(|c| c == ' ' || c == '\t');
        if name.eq_ignore_ascii_case("content-type") {
            if content_type_seen || !json_content_type(value) {
                return Err(fail());
            }
            content_type_seen = true;
        } else if name.eq_ignore_ascii_case("content-length") {
            if content_length.is_some()
                || value.is_empty()
                || value.len() > 5
                || !value.bytes().all(|b| b.is_ascii_digit())
            {
                return Err(fail());
            }
            let length: usize = value.parse().map_err(|_| fail())?;
            if length.to_string() != value {
                return Err(fail());
            }
            if length > MAX_BODY_BYTES {
                return Err(ProtocolError::ResponseTooLarge);
            }
            content_length = Some(length);
        } else if name.eq_ignore_ascii_case("connection") {
            if connection_seen || !value.eq_ignore_ascii_case("close") {
                return Err(fail());
            }
            connection_seen = true;
        } else {
            return Err(fail());
        }
    }
    if !content_type_seen {
        return Err(fail());
    }
    content_length.ok_or_else(fail)
}

fn exchange(port: u16, request: &Request, budget: Duration) -> Result<Response, ProtocolError> {
    validate_port(port)?;
    let canonical = serde_json::to_string(request).map_err(|_| ProtocolError::InvalidRequest)?;
    if canonical.len() > MAX_BODY_BYTES {
        return Err(ProtocolError::RequestTooLarge);
    }
    let deadline = Instant::now()
        .checked_add(budget)
        .ok_or(ProtocolError::Timeout)?;
    let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
    let mut stream = TcpStream::connect_timeout(&address.into(), remaining(deadline)?).map_err(
        |error| match error.kind() {
            ErrorKind::TimedOut | ErrorKind::WouldBlock => ProtocolError::Timeout,
            _ => ProtocolError::ConnectFailed,
        },
    )?;
    let _ = stream.set_nodelay(true);
    let head = format!(
        "POST {PATH} HTTP/1.1\r\nHost: {HOST}:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        canonical.len()
    );
    write_all_deadline(&mut stream, head.as_bytes(), deadline)?;
    write_all_deadline(&mut stream, canonical.as_bytes(), deadline)?;
    let (head_bytes, mut body) = read_head(&mut stream, deadline)?;
    let content_length = parse_head(&head_bytes)?;
    if body.len() > content_length {
        return Err(ProtocolError::InvalidResponse);
    }
    let mut chunk = [0u8; 1024];
    while body.len() < content_length {
        let want = (content_length - body.len()).min(chunk.len());
        let read = read_some(&mut stream, &mut chunk[..want], deadline)?;
        if read == 0 {
            return Err(ProtocolError::InvalidResponse);
        }
        body.extend_from_slice(&chunk[..read]);
    }
    let text = std::str::from_utf8(&body).map_err(|_| ProtocolError::InvalidResponse)?;
    validate_response(text, request)
}

pub fn request_review(
    port: u16,
    raw_request: &str,
    confirmed: bool,
) -> Result<Response, ProtocolError> {
    if !confirmed {
        return Err(ProtocolError::InvalidConfirmation);
    }
    validate_port(port)?;
    let request = validate_request(raw_request)?;
    exchange(port, &request, TOTAL_BUDGET)
}

pub fn review_json(
    port: u16,
    raw_request: &str,
    confirmed: bool,
) -> Result<String, ProtocolError> {
    let response = request_review(port, raw_request, confirmed)?;
    serde_json::to_string(&response).map_err(|_| ProtocolError::InvalidResponse)
}

pub fn review_value(port: u16, raw_request: &str, confirmed: bool) -> Result<Value, ProtocolError> {
    let response = request_review(port, raw_request, confirmed)?;
    serde_json::to_value(response).map_err(|_| ProtocolError::InvalidResponse)
}