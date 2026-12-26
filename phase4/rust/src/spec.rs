use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use url::Url;

use opensilk_phase2::contract::{
    validate_loopback_url, MAX_INTERVAL_MS, PLAN_SCHEMA,
};
use opensilk_phase2::policy::{AccelerationPolicy, CrossTaskQuota, PolicyDecision, PolicyInput, SiteAuthorization};

use crate::config::{
    DemoConfig, MAX_BROWSER_CONCURRENCY, MAX_DEMO_URLS, MAX_HTTP_CONCURRENCY,
};
use crate::error::{err, PhaseError, PhaseResult};
use crate::r3_runtime::RuntimeSelectionRequest;

pub const DEFAULT_SITE_IN_FLIGHT: u32 = 1;
pub const DEFAULT_SITE_INTERVAL_MS: u64 = 1000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkerKind {
    Browser,
    Http,
}

impl WorkerKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Browser => "browser",
            Self::Http => "http",
        }
    }

    pub fn max_concurrency(self) -> u32 {
        match self {
            Self::Browser => MAX_BROWSER_CONCURRENCY,
            Self::Http => MAX_HTTP_CONCURRENCY,
        }
    }

    pub fn default_concurrency(self, config: &DemoConfig) -> u32 {
        match self {
            Self::Browser => config.browser_concurrency,
            Self::Http => config.http_concurrency,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SiteAuthorizationRequest {
    pub max_in_flight: u32,
    pub min_interval_ms: u64,
    #[serde(default)]
    pub owned_local_demo: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct StaticAccelerationRequest {
    pub max_in_flight: u32,
    pub min_interval_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartDemoRequest {
    pub worker_kind: WorkerKind,
    pub urls: Vec<String>,
    #[serde(default)]
    pub requested_concurrency: Option<u32>,
    #[serde(default)]
    pub site_authorization: Option<SiteAuthorizationRequest>,
    #[serde(default)]
    pub static_acceleration: Option<StaticAccelerationRequest>,
    /// Additive R3 opt-in. Absent keeps historical legacy browser behavior;
    /// present on a browser run requires a valid saved default/explicit runtime
    /// environment and fails closed when none is usable. Rejected for HTTP runs.
    #[serde(default)]
    pub runtime_selection: Option<RuntimeSelectionRequest>,
}

#[derive(Debug, Clone)]
pub struct ValidatedSpec {
    pub kind: WorkerKind,
    pub urls: Vec<String>,
    pub site_key: String,
    pub requested_concurrency: u32,
    pub site_authorization: Option<SiteAuthorizationRequest>,
    pub static_acceleration: Option<StaticAccelerationRequest>,
    pub runtime_selection: Option<RuntimeSelectionRequest>,
}

#[derive(Debug, Clone)]
pub struct EffectiveSpec {
    pub effective_concurrency: u32,
    pub min_interval_ms: u64,
    pub acceleration_active: bool,
    pub explicit_site_quota: bool,
    pub cross_task_applied: bool,
}

impl EffectiveSpec {
    pub fn from_policy(decision: &PolicyDecision) -> Self {
        Self {
            effective_concurrency: decision.in_flight_limit,
            min_interval_ms: decision.min_interval_ms,
            acceleration_active: decision.acceleration_active,
            explicit_site_quota: decision.explicit_quota,
            cross_task_applied: decision.cross_task_applied,
        }
    }
}

fn reject_credential_query(url: &Url) -> PhaseResult<()> {
    let Some(query) = url.query() else {
        return Ok(());
    };
    for pair in query.split('&') {
        let key = pair.split('=').next().unwrap_or("").to_ascii_lowercase();
        let suspicious = key.contains("token")
            || key.contains("secret")
            || key.contains("passwd")
            || key.contains("password")
            || key.contains("credential")
            || key.contains("cookie")
            || key.contains("session")
            || key == "auth"
            || key == "authorization"
            || key == "api_key"
            || key == "apikey"
            || key == "key";
        if suspicious {
            return err(
                "credentials_not_allowed",
                format!("query parameter '{key}' looks like a credential and is not allowed"),
            );
        }
    }
    Ok(())
}

/// Validate a finite fixed list of GET target URLs. The request type has no
/// method or header field at all; it can only describe ordinary loopback GETs.
pub fn validate_url_list(urls: &[String]) -> PhaseResult<(String, Vec<String>)> {
    if urls.is_empty() {
        return err("invalid_demo_list", "demo URL list must contain at least 1 URL");
    }
    if urls.len() > MAX_DEMO_URLS {
        return err(
            "invalid_demo_list",
            format!("demo URL list is limited to {MAX_DEMO_URLS} fixed URLs"),
        );
    }
    let mut site_key: Option<String> = None;
    let mut seen = HashSet::new();
    for (index, raw) in urls.iter().enumerate() {
        let origin = validate_loopback_url(raw).map_err(|error| {
            PhaseError::new(error.code, format!("urls[{index}]: {}", error.message))
        })?;
        let parsed = Url::parse(raw).map_err(|error| {
            PhaseError::new("invalid_url", format!("urls[{index}]: {error}"))
        })?;
        if parsed.scheme() != "http" {
            return err(
                "invalid_url",
                format!("urls[{index}]: only ordinary GET http:// URLs are allowed"),
            );
        }
        reject_credential_query(&parsed)?;
        match &site_key {
            None => site_key = Some(origin),
            Some(existing) if existing != &origin => {
                return err(
                    "mixed_origins_not_splittable",
                    "all URLs in one controlled demo run must share one literal 127.0.0.1 origin",
                );
            }
            Some(_) => {}
        }
        let normalized = parsed.to_string();
        if !seen.insert(normalized) {
            return err(
                "duplicate_demo_url",
                format!("urls[{index}] duplicates another URL in the fixed list"),
            );
        }
    }
    let site_key = site_key.expect("non-empty list validated");
    Ok((site_key, urls.to_vec()))
}

pub fn validate_start_request(
    request: StartDemoRequest,
    config: &DemoConfig,
) -> PhaseResult<ValidatedSpec> {
    config.validate()?;
    let (site_key, urls) = validate_url_list(&request.urls)?;
    let kind = request.worker_kind;
    let requested_concurrency = request
        .requested_concurrency
        .unwrap_or_else(|| kind.default_concurrency(config));
    let kind_max = kind.max_concurrency();
    if !(1..=kind_max).contains(&requested_concurrency) {
        return err(
            "concurrency_out_of_range",
            format!(
                "{} requested_concurrency must be between 1 and {kind_max}",
                kind.as_str()
            ),
        );
    }
    if requested_concurrency as usize > urls.len() {
        return err(
            "list_not_splittable",
            format!(
                "requested_concurrency={requested_concurrency} exceeds the {} fixed URL(s); refusing an unsafe split",
                urls.len()
            ),
        );
    }

    if let Some(auth) = &request.site_authorization {
        if !auth.owned_local_demo {
            return err(
                "local_demo_authorization_required",
                "site authorization requires owned_local_demo=true for the explicit local demo origin",
            );
        }
        if !(1..=MAX_HTTP_CONCURRENCY).contains(&auth.max_in_flight) {
            return err(
                "invalid_site_authorization",
                format!("site max_in_flight must be between 1 and {MAX_HTTP_CONCURRENCY}"),
            );
        }
        if auth.min_interval_ms > MAX_INTERVAL_MS {
            return err(
                "invalid_site_authorization",
                "site min_interval_ms is out of range",
            );
        }
    }
    if let Some(accel) = &request.static_acceleration {
        if request.site_authorization.is_none() {
            return err(
                "acceleration_not_authorized",
                "static acceleration requires explicit owned_local_demo site authorization",
            );
        }
        if !(1..=MAX_HTTP_CONCURRENCY).contains(&accel.max_in_flight) {
            return err(
                "invalid_acceleration",
                format!("acceleration max_in_flight must be between 1 and {MAX_HTTP_CONCURRENCY}"),
            );
        }
        if accel.min_interval_ms > MAX_INTERVAL_MS {
            return err(
                "invalid_acceleration",
                "acceleration min_interval_ms is out of range",
            );
        }
    }

    match (kind, &request.runtime_selection) {
        (WorkerKind::Http, Some(_)) => {
            return err(
                "runtime_selection_not_supported",
                "HTTP 静态请求池不使用浏览器运行环境；请移除 runtime_selection",
            );
        }
        (WorkerKind::Browser, Some(selection)) => {
            selection.validate()?;
        }
        (WorkerKind::Browser, None) | (WorkerKind::Http, None) => {}
    }

    Ok(ValidatedSpec {
        kind,
        urls,
        site_key,
        requested_concurrency,
        site_authorization: request.site_authorization,
        static_acceleration: request.static_acceleration,
        runtime_selection: request.runtime_selection,
    })
}

pub fn acceleration_policy(spec: &ValidatedSpec) -> Option<AccelerationPolicy> {
    spec.static_acceleration.as_ref().map(|accel| AccelerationPolicy {
        source: "static_phase2".to_string(),
        enabled: true,
        max_in_flight: accel.max_in_flight,
        min_interval_ms: accel.min_interval_ms,
    })
}

/// Reuse the Phase 2 policy resolver so Phase 4's displayed effective
/// concurrency and interval are exactly the adapter's effective policy.
pub fn resolve_effective_policy(
    site_key: &str,
    requested_concurrency: u32,
    rows: &SitePolicyRows,
    acceleration: Option<AccelerationPolicy>,
) -> PhaseResult<PolicyDecision> {
    let site_authorization = match (rows.site_max_in_flight, rows.site_min_interval_ms) {
        (Some(max_in_flight), Some(min_interval_ms)) if rows.authorized => {
            Some(SiteAuthorization {
                site_key: site_key.to_string(),
                max_in_flight,
                min_interval_ms,
                explicit_authorized: true,
                owned_local_demo: rows.owned_local_demo,
            })
        }
        _ => None,
    };
    let cross_task_quota = match (rows.cross_max_in_flight, rows.cross_min_interval_ms) {
        (Some(max_in_flight), Some(min_interval_ms)) => Some(CrossTaskQuota {
            max_in_flight,
            min_interval_ms,
        }),
        _ => None,
    };
    let input = PolicyInput {
        requested_concurrency,
        site_authorization,
        cross_task_quota,
        acceleration,
    };
    opensilk_phase2::policy::resolve_policy(&input).map_err(PhaseError::from)
}

#[derive(Debug, Clone, Default)]
pub struct SitePolicyRows {
    pub authorized: bool,
    pub owned_local_demo: bool,
    pub site_max_in_flight: Option<u32>,
    pub site_min_interval_ms: Option<u64>,
    pub cross_max_in_flight: Option<u32>,
    pub cross_min_interval_ms: Option<u64>,
}

impl SitePolicyRows {
    pub fn is_explicitly_authorized(&self) -> bool {
        self.authorized && self.site_max_in_flight.is_some() && self.site_min_interval_ms.is_some()
    }
}

pub fn build_frozen_plan(spec: &ValidatedSpec) -> PhaseResult<Vec<u8>> {
    let items: Vec<serde_json::Value> = spec
        .urls
        .iter()
        .enumerate()
        .map(|(index, url)| {
            serde_json::json!({
                "item_id": format!("item-{index:04}"),
                "url": url,
            })
        })
        .collect();
    let static_acceleration = spec.static_acceleration.as_ref().map(|accel| {
        serde_json::json!({
            "max_in_flight": accel.max_in_flight,
            "min_interval_ms": accel.min_interval_ms,
            "enabled": true,
        })
    });
    let plan = serde_json::json!({
        "schema": PLAN_SCHEMA,
        "flow_version": "phase4-local-parallel-demo-v1",
        "owned_local_demo": true,
        // The plan keeps the requested baseline; site authorization and static
        // acceleration are resolved live by the adapter policy, so stopping
        // acceleration returns claims to min(requested, site authorization).
        "requested_concurrency": spec.requested_concurrency,
        "items": items,
        "static_acceleration": static_acceleration,
    });
    Ok(serde_json::to_vec(&plan)?)
}

pub fn plan_profile_json(spec: &ValidatedSpec, effective: &EffectiveSpec) -> serde_json::Value {
    serde_json::json!({
        "worker_kind": spec.kind.as_str(),
        "site_key": spec.site_key,
        "url_count": spec.urls.len(),
        "requested_concurrency": spec.requested_concurrency,
        "effective_concurrency": effective.effective_concurrency,
        "min_interval_ms": effective.min_interval_ms,
        "explicit_site_quota": effective.explicit_site_quota,
        "cross_task_applied": effective.cross_task_applied,
        "acceleration_active": effective.acceleration_active,
        "static_acceleration": spec.static_acceleration,
    })
}