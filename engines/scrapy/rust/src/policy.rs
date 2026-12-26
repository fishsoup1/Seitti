use serde::{Deserialize, Serialize};

use crate::contract::{
    validate_site_key, DEFAULT_SITE_IN_FLIGHT, DEFAULT_SITE_INTERVAL_MS, MAX_INTERVAL_MS,
    MAX_REQUESTED_CONCURRENCY, MIN_REQUESTED_CONCURRENCY,
};
use crate::errors::{err, AppResult};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SiteAuthorization {
    pub site_key: String,
    pub max_in_flight: u32,
    pub min_interval_ms: u64,
    pub explicit_authorized: bool,
    pub owned_local_demo: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CrossTaskQuota {
    pub max_in_flight: u32,
    pub min_interval_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AccelerationPolicy {
    pub source: String,
    pub enabled: bool,
    pub max_in_flight: u32,
    pub min_interval_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyInput {
    pub requested_concurrency: u32,
    #[serde(default)]
    pub site_authorization: Option<SiteAuthorization>,
    #[serde(default)]
    pub cross_task_quota: Option<CrossTaskQuota>,
    #[serde(default)]
    pub acceleration: Option<AccelerationPolicy>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PolicyDecision {
    pub in_flight_limit: u32,
    pub min_interval_ms: u64,
    pub explicit_quota: bool,
    pub acceleration_active: bool,
    pub site_limit_before_requested: u32,
    pub cross_task_applied: bool,
}

fn validate_quota_limit(value: u32, where_name: &str) -> AppResult<()> {
    if !(MIN_REQUESTED_CONCURRENCY..=MAX_REQUESTED_CONCURRENCY).contains(&value) {
        return err(
            "invalid_policy",
            format!("{where_name} must be between 1 and 16"),
        );
    }
    Ok(())
}

fn validate_interval(value: u64, where_name: &str) -> AppResult<()> {
    if value > MAX_INTERVAL_MS {
        return err("invalid_policy", format!("{where_name} is out of range"));
    }
    Ok(())
}

/// Resolve the effective site policy as the minimum of every explicit bound.
///
/// - unconfigured site: 1 in-flight, >= 1000 ms between starts;
/// - run requested concurrency defaults to 8 and is bounded to 1..16;
/// - explicit site authorization supplies the baseline max/interval;
/// - static_phase2 acceleration requires explicit authorization for an owned
///   local demo, cannot raise the authorized in-flight cap, and remains
///   bounded by cross-task quotas;
/// - cross-task quota always lowers max and raises interval.
pub fn resolve_policy(input: &PolicyInput) -> AppResult<PolicyDecision> {
    validate_quota_limit(input.requested_concurrency, "requested_concurrency")?;

    let auth = input.site_authorization.as_ref();
    if let Some(auth) = auth {
        validate_site_key(&auth.site_key)?;
        validate_quota_limit(auth.max_in_flight, "site_authorization.max_in_flight")?;
        validate_interval(
            auth.min_interval_ms,
            "site_authorization.min_interval_ms",
        )?;
    }
    if let Some(cross) = input.cross_task_quota.as_ref() {
        validate_quota_limit(cross.max_in_flight, "cross_task_quota.max_in_flight")?;
        validate_interval(cross.min_interval_ms, "cross_task_quota.min_interval_ms")?;
    }
    if let Some(accel) = input.acceleration.as_ref() {
        if accel.source != "static_phase2" {
            return err(
                "invalid_policy",
                "acceleration source must be static_phase2",
            );
        }
        validate_quota_limit(accel.max_in_flight, "acceleration.max_in_flight")?;
        validate_interval(accel.min_interval_ms, "acceleration.min_interval_ms")?;
    }

    let acceleration_active = input
        .acceleration
        .as_ref()
        .is_some_and(|accel| accel.enabled);
    let (mut site_limit, mut site_interval, explicit_quota) = if acceleration_active {
        let accel = input.acceleration.as_ref().expect("checked enabled");
        let Some(auth) = auth else {
            return err(
                "acceleration_not_authorized",
                "static_phase2 acceleration requires an explicitly authorized owned local demo site",
            );
        };
        if !auth.explicit_authorized || !auth.owned_local_demo {
            return err(
                "acceleration_not_authorized",
                "static_phase2 acceleration requires explicit_authorized and owned_local_demo",
            );
        }
        (
            auth.max_in_flight.min(accel.max_in_flight),
            accel.min_interval_ms,
            true,
        )
    } else if let Some(auth) = auth.filter(|auth| auth.explicit_authorized) {
        (auth.max_in_flight, auth.min_interval_ms, true)
    } else {
        (
            DEFAULT_SITE_IN_FLIGHT,
            DEFAULT_SITE_INTERVAL_MS,
            false,
        )
    };

    let mut cross_task_applied = false;
    if let Some(cross) = input.cross_task_quota.as_ref() {
        cross_task_applied = true;
        site_limit = site_limit.min(cross.max_in_flight);
        site_interval = site_interval.max(cross.min_interval_ms);
    }
    let in_flight_limit = input.requested_concurrency.min(site_limit).max(1);
    Ok(PolicyDecision {
        in_flight_limit,
        min_interval_ms: site_interval,
        explicit_quota,
        acceleration_active,
        site_limit_before_requested: site_limit,
        cross_task_applied,
    })
}

impl CrossTaskQuota {
    pub fn new(max_in_flight: u32, min_interval_ms: u64) -> Self {
        Self {
            max_in_flight,
            min_interval_ms,
        }
    }
}