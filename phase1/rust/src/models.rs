//! Frozen Phase 1 plan validation and canonical identity.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use url::{Host, Url};

use crate::errors::Phase1Error;

pub const PLAN_SCHEMA: &str = "opensilk.phase1.plan/v1";
pub const DEFAULT_REQUESTED_CONCURRENCY: u32 = 8;
pub const MIN_REQUESTED_CONCURRENCY: u32 = 1;
pub const MAX_REQUESTED_CONCURRENCY: u32 = 16;
pub const MAX_INTERVAL_MS: i64 = 86_400_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SimulatedQuota {
    pub max_in_flight: u32,
    pub min_interval_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SiteRule {
    pub site_key: String,
    #[serde(default)]
    pub explicit_authorized: bool,
    pub max_in_flight: u32,
    pub min_interval_ms: i64,
    #[serde(default)]
    pub owned_local_demo: bool,
    #[serde(default)]
    pub simulated_quota: Option<SimulatedQuota>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlanItem {
    pub item_id: String,
    pub input_index: usize,
    pub url: String,
    pub site_key: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub schema: String,
    pub run_id: String,
    pub flow_version: String,
    pub requested_concurrency: u32,
    pub site_rules: BTreeMap<String, SiteRule>,
    pub items: Vec<PlanItem>,
    pub canonical_json: String,
    pub plan_hash: String,
    pub acceleration_eligible: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawItem {
    #[serde(default)]
    item_id: Option<String>,
    #[serde(default)]
    input_index: Option<i64>,
    url: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawPlan {
    schema: String,
    run_id: String,
    flow_version: String,
    #[serde(default)]
    requested_concurrency: Option<u32>,
    #[serde(default)]
    site_rules: Option<Vec<Value>>,
    input_sequence: Vec<RawItem>,
}

fn invalid(message: impl Into<String>) -> Phase1Error {
    Phase1Error::Invalid(message.into())
}

fn validate_quota_limit(value: i64, field: &str) -> Result<u32, Phase1Error> {
    if !(i64::from(MIN_REQUESTED_CONCURRENCY)..=i64::from(MAX_REQUESTED_CONCURRENCY))
        .contains(&value)
    {
        return Err(invalid(format!(
            "{field} must be an integer between 1 and 16"
        )));
    }
    Ok(value as u32)
}

fn validate_interval(value: i64, field: &str) -> Result<i64, Phase1Error> {
    if !(0..=MAX_INTERVAL_MS).contains(&value) {
        return Err(invalid(format!(
            "{field} must be an integer between 0 and {MAX_INTERVAL_MS}"
        )));
    }
    Ok(value)
}

fn check_known_keys(
    value: &Value,
    allowed: &[&str],
    required: &[&str],
    where_: &str,
) -> Result<(), Phase1Error> {
    let object = value
        .as_object()
        .ok_or_else(|| invalid(format!("{where_} must be an object")))?;
    for key in object.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(invalid(format!(
                "{where_} has unsupported fields: {key}"
            )));
        }
    }
    for key in required {
        if !object.contains_key(*key) {
            return Err(invalid(format!("{where_} is missing fields: {key}")));
        }
    }
    Ok(())
}

fn integer_field(value: &Value, field: &str) -> Result<i64, Phase1Error> {
    let number = value
        .as_i64()
        .ok_or_else(|| invalid(format!("{field} must be an integer")))?;
    Ok(number)
}

/// Validate an ordinary loopback HTTP URL and return its canonical site key.
pub fn validate_loopback_url(raw: &str) -> Result<String, Phase1Error> {
    if raw.is_empty() {
        return Err(invalid("url must be a non-empty string"));
    }
    if raw.len() > 2048 {
        return Err(invalid("url exceeds 2048 characters"));
    }
    if raw.trim() != raw
        || raw
            .chars()
            .any(|ch| ch.is_whitespace() || (ch as u32) < 32 || ch == '\u{7f}')
    {
        return Err(invalid(
            "url must not contain whitespace or control characters",
        ));
    }
    if raw.contains('#') {
        return Err(invalid("url fragments are not allowed"));
    }
    let parsed = Url::parse(raw).map_err(|err| invalid(format!("invalid url: {err}")))?;
    if parsed.scheme() != "http" {
        return Err(invalid("only ordinary http:// URLs are allowed"));
    }
    let authority = raw
        .strip_prefix("http://")
        .unwrap_or_default()
        .split(['/', '?'])
        .next()
        .unwrap_or_default();
    if authority.contains('@')
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(invalid("url credentials are not allowed"));
    }
    match parsed.host() {
        Some(Host::Ipv4(addr)) if addr == std::net::Ipv4Addr::new(127, 0, 0, 1) => {}
        _ => return Err(invalid("Phase 1 allows only literal 127.0.0.1 target URLs")),
    }
    if let Some(port) = parsed.port() {
        if port == 0 {
            return Err(invalid("url port must be between 1 and 65535"));
        }
    }
    // A literal port 0 is normalized differently across URL parsers; reject it
    // explicitly from the raw authority as well.
    let host_part = authority.split(':').next().unwrap_or_default();
    if host_part != "127.0.0.1" {
        return Err(invalid("Phase 1 allows only literal 127.0.0.1 target URLs"));
    }
    if let Some((_, port_text)) = authority.rsplit_once(':') {
        let port: u32 = port_text
            .parse()
            .map_err(|_| invalid("url port must be between 1 and 65535"))?;
        if !(1..=65535).contains(&port) {
            return Err(invalid("url port must be between 1 and 65535"));
        }
    }
    let site_key = match parsed.port() {
        None | Some(80) => "http://127.0.0.1".to_owned(),
        Some(port) => format!("http://127.0.0.1:{port}"),
    };
    Ok(site_key)
}

pub fn validate_site_key(site_key: &str) -> Result<String, Phase1Error> {
    if site_key.is_empty() || site_key.trim() != site_key {
        return Err(invalid("site_key must be a non-empty canonical origin"));
    }
    if site_key.contains('?') || site_key.contains('#') {
        return Err(invalid(
            "site_key must be an origin without path, query, or fragment",
        ));
    }
    let after_scheme = site_key.strip_prefix("http://").unwrap_or(site_key);
    if after_scheme.contains('/') {
        return Err(invalid(
            "site_key must be an origin without path, query, or fragment",
        ));
    }
    let canonical = validate_loopback_url(site_key)?;
    if canonical != site_key {
        return Err(invalid("site_key is not canonical"));
    }
    Ok(canonical)
}

pub fn parse_simulated_quota(value: &Value) -> Result<SimulatedQuota, Phase1Error> {
    check_known_keys(
        value,
        &["max_in_flight", "min_interval_ms"],
        &["max_in_flight", "min_interval_ms"],
        "simulated_quota",
    )?;
    let obj = value.as_object().expect("object checked");
    let limit = validate_quota_limit(
        integer_field(&obj["max_in_flight"], "simulated_quota.max_in_flight")?,
        "simulated_quota.max_in_flight",
    )?;
    let interval = validate_interval(
        integer_field(&obj["min_interval_ms"], "simulated_quota.min_interval_ms")?,
        "simulated_quota.min_interval_ms",
    )?;
    Ok(SimulatedQuota {
        max_in_flight: limit,
        min_interval_ms: interval,
    })
}

pub fn parse_site_rule(value: &Value) -> Result<SiteRule, Phase1Error> {
    check_known_keys(
        value,
        &[
            "site_key",
            "explicit_authorized",
            "max_in_flight",
            "min_interval_ms",
            "owned_local_demo",
            "simulated_quota",
        ],
        &["site_key"],
        "site_rule",
    )?;
    let obj = value.as_object().expect("object checked");
    let site_key = obj["site_key"]
        .as_str()
        .ok_or_else(|| invalid("site_rule.site_key must be a string"))?;
    let site_key = validate_site_key(site_key)?;
    let explicit_authorized = match obj.get("explicit_authorized") {
        None => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return Err(invalid("site_rule.explicit_authorized must be boolean")),
    };
    let owned_local_demo = match obj.get("owned_local_demo") {
        None => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return Err(invalid("site_rule.owned_local_demo must be boolean")),
    };
    let max_in_flight = match obj.get("max_in_flight") {
        None => 1,
        Some(raw) => validate_quota_limit(
            integer_field(raw, "site_rule.max_in_flight")?,
            "site_rule.max_in_flight",
        )?,
    };
    let min_interval_ms = match obj.get("min_interval_ms") {
        None => 0,
        Some(raw) => validate_interval(
            integer_field(raw, "site_rule.min_interval_ms")?,
            "site_rule.min_interval_ms",
        )?,
    };
    let simulated_quota = match obj.get("simulated_quota") {
        None | Some(Value::Null) => None,
        Some(raw) => {
            let quota = parse_simulated_quota(raw)?;
            if !explicit_authorized || !owned_local_demo {
                return Err(invalid(
                    "site_rule.simulated_quota requires explicit_authorized and owned_local_demo",
                ));
            }
            Some(quota)
        }
    };
    Ok(SiteRule {
        site_key,
        explicit_authorized,
        max_in_flight,
        min_interval_ms,
        owned_local_demo,
        simulated_quota,
    })
}

fn valid_run_id(run_id: &str) -> bool {
    let mut chars = run_id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphanumeric() && run_id.len() <= 128) {
        return false;
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-'))
}

fn valid_flow_version(flow_version: &str) -> bool {
    !flow_version.is_empty()
        && flow_version.len() <= 128
        && flow_version.trim() == flow_version
        && !flow_version
            .chars()
            .any(|ch| (ch as u32) < 32 || ch == '\u{7f}')
}

fn valid_item_id(item_id: &str) -> bool {
    !item_id.is_empty()
        && item_id.len() <= 256
        && item_id.trim() == item_id
        && !item_id
            .chars()
            .any(|ch| (ch as u32) < 32 || ch == '\u{7f}')
}

impl Plan {
    pub fn from_json(text: &str) -> Result<Self, Phase1Error> {
        let value: Value =
            serde_json::from_str(text).map_err(|err| invalid(format!("invalid plan JSON: {err}")))?;
        Self::from_value(&value)
    }

    pub fn from_value(value: &Value) -> Result<Self, Phase1Error> {
        let raw: RawPlan = serde_json::from_value(value.clone())
            .map_err(|err| invalid(format!("invalid plan: {err}")))?;
        if raw.schema != PLAN_SCHEMA {
            return Err(invalid(format!("plan.schema must be {PLAN_SCHEMA}")));
        }
        if !valid_run_id(&raw.run_id) {
            return Err(invalid(
                "plan.run_id must match ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
            ));
        }
        if !valid_flow_version(&raw.flow_version) {
            return Err(invalid(
                "plan.flow_version must be a non-empty string up to 128 chars",
            ));
        }
        let requested = raw.requested_concurrency.unwrap_or(DEFAULT_REQUESTED_CONCURRENCY);
        validate_quota_limit(i64::from(requested), "plan.requested_concurrency")?;

        let mut site_rules = BTreeMap::new();
        for raw_rule in raw.site_rules.unwrap_or_default() {
            let rule = parse_site_rule(&raw_rule)?;
            if site_rules.contains_key(&rule.site_key) {
                return Err(invalid(format!(
                    "duplicate site rule for {}",
                    rule.site_key
                )));
            }
            site_rules.insert(rule.site_key.clone(), rule);
        }

        if raw.input_sequence.is_empty() {
            return Err(invalid("plan.input_sequence must be a non-empty list"));
        }
        let mut items = Vec::with_capacity(raw.input_sequence.len());
        let mut seen_ids = std::collections::BTreeSet::new();
        for (position, item) in raw.input_sequence.iter().enumerate() {
            if let Some(index) = item.input_index {
                if index != position as i64 {
                    return Err(invalid(format!(
                        "input_sequence[{position}].input_index must equal its frozen position {position}"
                    )));
                }
            }
            let site_key = validate_loopback_url(&item.url)?;
            let item_id = match &item.item_id {
                None => {
                    let digest = Sha256::digest(item.url.as_bytes());
                    let prefix: String = digest
                        .iter()
                        .take(6)
                        .map(|byte| format!("{byte:02x}"))
                        .collect();
                    format!("item-{position:05}-{prefix}")
                }
                Some(raw_id) => {
                    if !valid_item_id(raw_id) {
                        return Err(invalid(format!(
                            "input_sequence[{position}].item_id is invalid"
                        )));
                    }
                    raw_id.clone()
                }
            };
            if !seen_ids.insert(item_id.clone()) {
                return Err(invalid(format!(
                    "duplicate item_id in input_sequence: {item_id}"
                )));
            }
            items.push(PlanItem {
                item_id,
                input_index: position,
                url: item.url.clone(),
                site_key,
            });
        }
        let acceleration_eligible = site_rules
            .values()
            .any(|rule| rule.simulated_quota.is_some());
        let mut plan = Self {
            schema: PLAN_SCHEMA.to_owned(),
            run_id: raw.run_id,
            flow_version: raw.flow_version,
            requested_concurrency: requested,
            site_rules,
            items,
            canonical_json: String::new(),
            plan_hash: String::new(),
            acceleration_eligible,
        };
        let canonical = plan.canonical_value();
        plan.canonical_json = serde_json::to_string(&canonical)
            .map_err(|err| invalid(format!("cannot canonicalize plan: {err}")))?;
        plan.plan_hash = Sha256::digest(plan.canonical_json.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Ok(plan)
    }

    pub fn site_rule(&self, site_key: &str) -> Option<&SiteRule> {
        self.site_rules.get(site_key)
    }

    pub fn canonical_value(&self) -> Value {
        let rules: Vec<Value> = self
            .site_rules
            .values()
            .map(|rule| {
                json!({
                    "site_key": rule.site_key,
                    "explicit_authorized": rule.explicit_authorized,
                    "max_in_flight": rule.max_in_flight,
                    "min_interval_ms": rule.min_interval_ms,
                    "owned_local_demo": rule.owned_local_demo,
                    "simulated_quota": rule.simulated_quota.as_ref().map(|quota| json!({
                        "max_in_flight": quota.max_in_flight,
                        "min_interval_ms": quota.min_interval_ms,
                    })),
                })
            })
            .collect();
        let items: Vec<Value> = self
            .items
            .iter()
            .map(|item| {
                json!({
                    "item_id": item.item_id,
                    "input_index": item.input_index,
                    "url": item.url,
                })
            })
            .collect();
        json!({
            "schema": self.schema,
            "run_id": self.run_id,
            "flow_version": self.flow_version,
            "requested_concurrency": self.requested_concurrency,
            "site_rules": rules,
            "input_sequence": items,
        })
    }
}