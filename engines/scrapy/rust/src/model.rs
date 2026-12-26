use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::contract::{
    canonical_json, is_valid_item_id, sha256_hex, validate_loopback_url, MAX_INTERVAL_MS,
    MAX_PLAN_BYTES, MAX_PLAN_ITEMS, MAX_REQUESTED_CONCURRENCY, MIN_REQUESTED_CONCURRENCY,
    PLAN_SCHEMA,
};
use crate::errors::{err, AppError, AppResult};

fn default_requested_concurrency() -> u32 {
    crate::contract::DEFAULT_REQUESTED_CONCURRENCY
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RawPlan {
    pub schema: String,
    pub flow_version: String,
    pub owned_local_demo: bool,
    #[serde(default = "default_requested_concurrency")]
    pub requested_concurrency: u32,
    pub items: Vec<RawPlanItem>,
    #[serde(default)]
    pub static_acceleration: Option<RawStaticAcceleration>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RawPlanItem {
    #[serde(default)]
    pub item_id: Option<String>,
    pub url: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RawStaticAcceleration {
    pub max_in_flight: u32,
    pub min_interval_ms: u64,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NormalizedPlan {
    pub schema: String,
    pub flow_version: String,
    pub owned_local_demo: bool,
    pub requested_concurrency: u32,
    pub items: Vec<NormalizedPlanItem>,
    pub static_acceleration: Option<NormalizedStaticAcceleration>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NormalizedPlanItem {
    pub item_id: String,
    pub input_index: u32,
    pub url: String,
    pub site_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NormalizedStaticAcceleration {
    pub source: String,
    pub enabled: bool,
    pub max_in_flight: u32,
    pub min_interval_ms: u64,
}

#[derive(Debug, Clone)]
pub struct FrozenPlan {
    pub plan: NormalizedPlan,
    pub canonical_json: String,
    pub plan_hash: String,
}

pub fn validate_and_normalize_plan(raw_bytes: &[u8]) -> AppResult<FrozenPlan> {
    if raw_bytes.len() > MAX_PLAN_BYTES {
        return err("invalid_plan", "plan exceeds 1 MiB");
    }
    let text = std::str::from_utf8(raw_bytes)
        .map_err(|exc| AppError::new("invalid_plan", format!("plan is not UTF-8: {exc}")))?;
    let raw: RawPlan = serde_json::from_str(text)
        .map_err(|exc| AppError::new("invalid_plan", format!("invalid plan JSON: {exc}")))?;
    if raw.schema != PLAN_SCHEMA {
        return err(
            "invalid_plan",
            format!("plan schema must be {PLAN_SCHEMA}"),
        );
    }
    if raw.flow_version.is_empty()
        || raw.flow_version.len() > 128
        || raw.flow_version.chars().any(|ch| ch.is_control())
    {
        return err("invalid_plan", "flow_version must be 1..128 printable characters");
    }
    if !raw.owned_local_demo {
        return err(
            "invalid_plan",
            "Phase 2 plans require owned_local_demo=true and literal 127.0.0.1 URLs",
        );
    }
    if !(MIN_REQUESTED_CONCURRENCY..=MAX_REQUESTED_CONCURRENCY)
        .contains(&raw.requested_concurrency)
    {
        return err(
            "invalid_plan",
            "requested_concurrency must be an integer between 1 and 16",
        );
    }
    if raw.items.is_empty() || raw.items.len() > MAX_PLAN_ITEMS {
        return err("invalid_plan", "plan must contain 1..2000 items");
    }
    let mut seen_ids = HashSet::new();
    let mut items = Vec::with_capacity(raw.items.len());
    for (index, raw_item) in raw.items.into_iter().enumerate() {
        let item_id = raw_item
            .item_id
            .unwrap_or_else(|| format!("item-{index:04}"));
        if !is_valid_item_id(&item_id) {
            return err(
                "invalid_plan",
                format!("items[{index}].item_id is invalid or too long"),
            );
        }
        if !seen_ids.insert(item_id.clone()) {
            return err("invalid_plan", format!("duplicate item_id: {item_id}"));
        }
        let site_key = validate_loopback_url(&raw_item.url)?;
        items.push(NormalizedPlanItem {
            item_id,
            input_index: index as u32,
            url: raw_item.url,
            site_key,
        });
    }
    let static_acceleration = match raw.static_acceleration {
        None => None,
        Some(accel) => {
            if !(MIN_REQUESTED_CONCURRENCY..=MAX_REQUESTED_CONCURRENCY)
                .contains(&accel.max_in_flight)
            {
                return err(
                    "invalid_plan",
                    "static_acceleration.max_in_flight must be between 1 and 16",
                );
            }
            if accel.min_interval_ms > MAX_INTERVAL_MS {
                return err(
                    "invalid_plan",
                    "static_acceleration.min_interval_ms is out of range",
                );
            }
            Some(NormalizedStaticAcceleration {
                source: "static_phase2".to_string(),
                enabled: accel.enabled,
                max_in_flight: accel.max_in_flight,
                min_interval_ms: accel.min_interval_ms,
            })
        }
    };
    let plan = NormalizedPlan {
        schema: raw.schema,
        flow_version: raw.flow_version,
        owned_local_demo: true,
        requested_concurrency: raw.requested_concurrency,
        items,
        static_acceleration,
    };
    let canonical_json = canonical_json(&plan)?;
    let plan_hash = sha256_hex(canonical_json.as_bytes());
    Ok(FrozenPlan {
        plan,
        canonical_json,
        plan_hash,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WorkPolicy {
    pub in_flight_limit: u32,
    pub min_interval_ms: u64,
    pub acceleration_active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WorkItem {
    pub run_id: String,
    pub item_id: String,
    pub input_index: u32,
    pub url: String,
    pub site_key: String,
    pub attempt_id: String,
    pub attempt_no: u32,
    pub claimed_at_ms: i64,
    pub policy: WorkPolicy,
}