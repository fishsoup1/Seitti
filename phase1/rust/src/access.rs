//! Ordinary HTTP access-control classification. No bypass/retry logic exists.

use std::collections::BTreeMap;

const CHALLENGE_BODY_MARKERS: &[&str] = &[
    "<title>just a moment...</title>",
    "cf-challenge",
    "challenge-platform",
    "verify you are human",
    "captcha-delivery",
    "attention required! | cloudflare",
];

fn header_value<'a>(headers: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

pub fn classify_access_control(
    status: u16,
    body: &str,
    headers: &BTreeMap<String, String>,
) -> Option<&'static str> {
    match status {
        429 => return Some("http_429"),
        401 => return Some("http_401"),
        403 => return Some("http_403"),
        407 => return Some("http_407"),
        451 => return Some("http_451"),
        _ => {}
    }
    let cf_mitigated = header_value(headers, "cf-mitigated").unwrap_or("");
    let has_retry_after = headers
        .keys()
        .any(|key| key.eq_ignore_ascii_case("retry-after"));
    if status == 503 && (has_retry_after || !cf_mitigated.is_empty()) {
        return Some("http_503_retry_or_challenge");
    }
    if cf_mitigated.to_ascii_lowercase().contains("challenge") {
        return Some("challenge");
    }
    let lowered = body.to_ascii_lowercase();
    if CHALLENGE_BODY_MARKERS
        .iter()
        .any(|marker| lowered.contains(marker))
    {
        return Some("challenge");
    }
    None
}