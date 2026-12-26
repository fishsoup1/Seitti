//! Quota resolution for Phase 1 (Rust mirror of the Python policy module).

use serde::Serialize;
use serde_json::Value;

use crate::errors::Phase1Error;
use crate::models::{
    SiteRule, MAX_INTERVAL_MS, MAX_REQUESTED_CONCURRENCY, MIN_REQUESTED_CONCURRENCY,
};

pub const UNCONFIGURED_IN_FLIGHT_LIMIT: u32 = 1;
pub const UNCONFIGURED_MIN_INTERVAL_MS: i64 = 1000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CrossTaskQuota {
    pub max_in_flight: u32,
    pub min_interval_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PolicyDecision {
    pub requested_concurrency: u32,
    pub in_flight_limit: u32,
    pub min_interval_ms: i64,
    pub explicit_quota: bool,
    pub acceleration_active: bool,
    pub memory_recommendation: u32,
    pub site_limit_before_memory: u32,
    pub cross_task_applied: bool,
}

pub fn parse_cross_task_quota(value: &Value) -> Result<CrossTaskQuota, Phase1Error> {
    let object = value
        .as_object()
        .ok_or_else(|| Phase1Error::Policy("cross_task_quota must be an object".into()))?;
    for key in object.keys() {
        if !matches!(key.as_str(), "max_in_flight" | "min_interval_ms") {
            return Err(Phase1Error::Policy(format!(
                "cross_task_quota has unsupported fields: {key}"
            )));
        }
    }
    let limit = object
        .get("max_in_flight")
        .and_then(Value::as_i64)
        .filter(|v| (1..=i64::from(MAX_REQUESTED_CONCURRENCY)).contains(v))
        .ok_or_else(|| {
            Phase1Error::Policy(
                "cross_task_quota.max_in_flight must be an integer between 1 and 16".into(),
            )
        })? as u32;
    let interval = object
        .get("min_interval_ms")
        .and_then(Value::as_i64)
        .filter(|v| (0..=MAX_INTERVAL_MS).contains(v))
        .ok_or_else(|| Phase1Error::Policy("cross_task_quota.min_interval_ms is invalid".into()))?;
    Ok(CrossTaskQuota {
        max_in_flight: limit,
        min_interval_ms: interval,
    })
}

pub fn resolve_policy(
    requested_concurrency: u32,
    site_rule: Option<&SiteRule>,
    cross_task_quota: Option<&CrossTaskQuota>,
    memory_recommendation: u32,
    acceleration_active: bool,
) -> Result<PolicyDecision, Phase1Error> {
    if !(MIN_REQUESTED_CONCURRENCY..=MAX_REQUESTED_CONCURRENCY).contains(&requested_concurrency) {
        return Err(Phase1Error::Policy(
            "requested_concurrency must be an integer between 1 and 16".into(),
        ));
    }
    if !(0..=MAX_REQUESTED_CONCURRENCY).contains(&memory_recommendation) {
        return Err(Phase1Error::Policy(
            "memory_recommendation must be an integer between 0 and 16".into(),
        ));
    }

    let (mut site_limit, mut site_interval, explicit_quota) = if acceleration_active {
        let rule = site_rule.ok_or_else(|| {
            Phase1Error::Policy("test acceleration requires an explicitly authorized site rule".into())
        })?;
        if !rule.explicit_authorized {
            return Err(Phase1Error::Policy(
                "test acceleration requires an explicitly authorized site rule".into(),
            ));
        }
        if !rule.owned_local_demo {
            return Err(Phase1Error::Policy(
                "test acceleration is allowed only on an owned local demo site".into(),
            ));
        }
        let quota = rule.simulated_quota.as_ref().ok_or_else(|| {
            Phase1Error::Policy("test acceleration requires an explicit simulated_quota".into())
        })?;
        (quota.max_in_flight, quota.min_interval_ms, true)
    } else if let Some(rule) = site_rule.filter(|rule| rule.explicit_authorized) {
        (rule.max_in_flight, rule.min_interval_ms, true)
    } else {
        (
            UNCONFIGURED_IN_FLIGHT_LIMIT,
            UNCONFIGURED_MIN_INTERVAL_MS,
            false,
        )
    };

    let cross_task_applied = cross_task_quota.is_some();
    if let Some(cross) = cross_task_quota {
        site_limit = site_limit.min(cross.max_in_flight);
        site_interval = site_interval.max(cross.min_interval_ms);
    }
    let effective_limit = requested_concurrency
        .min(site_limit)
        .min(memory_recommendation);
    Ok(PolicyDecision {
        requested_concurrency,
        in_flight_limit: effective_limit,
        min_interval_ms: site_interval,
        explicit_quota,
        acceleration_active,
        memory_recommendation,
        site_limit_before_memory: site_limit,
        cross_task_applied,
    })
}