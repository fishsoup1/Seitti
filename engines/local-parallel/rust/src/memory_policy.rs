use serde::{Deserialize, Serialize};

use crate::error::{err, PhaseResult};

pub const LEVEL_NORMAL: u8 = 4;
pub const LEVEL_THREE: u8 = 3;
pub const LEVEL_TWO: u8 = 2;
pub const LEVEL_ONE: u8 = 1;
pub const LEVEL_ZERO: u8 = 0;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MemorySample {
    pub sampled_at_ms: i64,
    pub memory_load_percent: u8,
    pub total_phys_mb: u64,
    pub avail_phys_mb: u64,
    pub cpu_count: u32,
    pub source: String,
}

impl MemorySample {
    pub fn validate(&self) -> PhaseResult<()> {
        if self.memory_load_percent > 100 {
            return err("invalid_memory_sample", "memory_load_percent must be 0..100");
        }
        if self.total_phys_mb == 0 {
            return err("invalid_memory_sample", "total_phys_mb must be positive");
        }
        if self.avail_phys_mb > self.total_phys_mb {
            return err("invalid_memory_sample", "avail_phys_mb cannot exceed total_phys_mb");
        }
        if self.cpu_count == 0 {
            return err("invalid_memory_sample", "cpu_count must be at least 1");
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PressureThresholds {
    pub level3_load: u8,
    pub level2_load: u8,
    pub level1_load: u8,
    pub level0_load: u8,
    pub level3_avail_mb: u64,
    pub level2_avail_mb: u64,
    pub level1_avail_mb: u64,
    pub level0_avail_mb: u64,
}

impl Default for PressureThresholds {
    fn default() -> Self {
        Self {
            level3_load: 78,
            level2_load: 86,
            level1_load: 92,
            level0_load: 96,
            level3_avail_mb: 2048,
            level2_avail_mb: 1536,
            level1_avail_mb: 1024,
            level0_avail_mb: 512,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PressurePolicy {
    pub downgrade_stable_ms: u64,
    pub recovery_stable_ms: u64,
    pub load_hysteresis: u8,
    pub avail_hysteresis_mb: u64,
    pub thresholds: PressureThresholds,
}

impl Default for PressurePolicy {
    fn default() -> Self {
        Self {
            downgrade_stable_ms: 750,
            recovery_stable_ms: 3_000,
            load_hysteresis: 5,
            avail_hysteresis_mb: 256,
            thresholds: PressureThresholds::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PressureStep {
    pub previous_level: u8,
    pub level: u8,
    pub recommendation: u32,
    pub level_changed: bool,
    pub changed: bool,
    pub reason: String,
    pub pending_target: Option<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PendingChange {
    target: u8,
    since_ms: i64,
    recovery: bool,
}

#[derive(Debug, Clone)]
pub struct PressureController {
    policy: PressurePolicy,
    configured_concurrency: u32,
    level: u8,
    pending: Option<PendingChange>,
}

impl PressureController {
    pub fn new(policy: PressurePolicy, configured_concurrency: u32) -> PhaseResult<Self> {
        if configured_concurrency == 0 || configured_concurrency > 8 {
            return err(
                "invalid_concurrency",
                "memory pressure controller concurrency must be between 1 and 8",
            );
        }
        if policy.load_hysteresis >= 50 || policy.avail_hysteresis_mb > 4096 {
            return err("invalid_pressure_policy", "hysteresis values are out of range");
        }
        let t = &policy.thresholds;
        if t.level3_load >= t.level2_load
            || t.level2_load >= t.level1_load
            || t.level1_load >= t.level0_load
            || t.level0_load > 100
            || t.level3_avail_mb <= t.level2_avail_mb
            || t.level2_avail_mb <= t.level1_avail_mb
            || t.level1_avail_mb <= t.level0_avail_mb
        {
            return err("invalid_pressure_policy", "pressure thresholds must be strictly ordered");
        }
        Ok(Self {
            policy,
            configured_concurrency,
            level: LEVEL_NORMAL,
            pending: None,
        })
    }

    pub fn level(&self) -> u8 {
        self.level
    }

    pub fn configured_concurrency(&self) -> u32 {
        self.configured_concurrency
    }

    pub fn recommendation_for_level(&self, level: u8) -> u32 {
        if level == LEVEL_NORMAL {
            self.configured_concurrency
        } else {
            self.configured_concurrency.min(u32::from(level))
        }
    }

    pub fn recommendation(&self) -> u32 {
        self.recommendation_for_level(self.level)
    }

    fn raw_pressure_level(&self, sample: &MemorySample) -> u8 {
        let t = &self.policy.thresholds;
        let load = sample.memory_load_percent;
        let avail = sample.avail_phys_mb;
        if load >= t.level0_load || avail <= t.level0_avail_mb {
            LEVEL_ZERO
        } else if load >= t.level1_load || avail <= t.level1_avail_mb {
            LEVEL_ONE
        } else if load >= t.level2_load || avail <= t.level2_avail_mb {
            LEVEL_TWO
        } else if load >= t.level3_load || avail <= t.level3_avail_mb {
            LEVEL_THREE
        } else {
            LEVEL_NORMAL
        }
    }

    fn recovery_hysteresis_satisfied(&self, sample: &MemorySample, target: u8) -> bool {
        let t = &self.policy.thresholds;
        let load_limit = |threshold: u8| threshold.saturating_sub(self.policy.load_hysteresis);
        let avail_floor =
            |threshold: u64| threshold.saturating_add(self.policy.avail_hysteresis_mb);
        match target {
            LEVEL_NORMAL => {
                sample.memory_load_percent <= load_limit(t.level3_load)
                    && sample.avail_phys_mb >= avail_floor(t.level3_avail_mb)
            }
            LEVEL_THREE => {
                sample.memory_load_percent <= load_limit(t.level2_load)
                    && sample.avail_phys_mb >= avail_floor(t.level2_avail_mb)
            }
            LEVEL_TWO => {
                sample.memory_load_percent <= load_limit(t.level1_load)
                    && sample.avail_phys_mb >= avail_floor(t.level1_avail_mb)
            }
            LEVEL_ONE => {
                sample.memory_load_percent <= load_limit(t.level0_load)
                    && sample.avail_phys_mb >= avail_floor(t.level0_avail_mb)
            }
            _ => false,
        }
    }

    pub fn step(&mut self, sample: &MemorySample) -> PressureStep {
        let previous_level = self.level;
        let previous_recommendation = self.recommendation();
        let pressure = self.raw_pressure_level(sample);
        let now = sample.sampled_at_ms;
        let mut reason;

        if pressure < self.level {
            let target = pressure.max(self.level - 1);
            reason = "downgrade_pending".to_string();
            match self.pending {
                Some(pending)
                    if !pending.recovery && pending.target == target && now < pending.since_ms => {}
                Some(pending)
                    if !pending.recovery
                        && pending.target == target
                        && (now - pending.since_ms) as u64 >= self.policy.downgrade_stable_ms =>
                {
                    self.level = target;
                    self.pending = None;
                    reason = "downgrade_stable_window_elapsed".to_string();
                }
                Some(pending) if !pending.recovery && pending.target == target => {}
                _ => {
                    self.pending = Some(PendingChange {
                        target,
                        since_ms: now,
                        recovery: false,
                    });
                }
            }
        } else if pressure > self.level {
            let target = pressure.min(self.level + 1);
            if self.recovery_hysteresis_satisfied(sample, target) {
                reason = "recovery_pending".to_string();
                match self.pending {
                    Some(pending)
                        if pending.recovery && pending.target == target && now < pending.since_ms => {}
                    Some(pending)
                        if pending.recovery
                            && pending.target == target
                            && (now - pending.since_ms) as u64 >= self.policy.recovery_stable_ms =>
                    {
                        self.level = target;
                        self.pending = None;
                        reason = "recovery_hysteresis_stable_window_elapsed".to_string();
                    }
                    Some(pending) if pending.recovery && pending.target == target => {}
                    _ => {
                        self.pending = Some(PendingChange {
                            target,
                            since_ms: now,
                            recovery: true,
                        });
                    }
                }
            } else {
                self.pending = None;
                reason = "recovery_hysteresis_hold".to_string();
            }
        } else {
            self.pending = None;
            reason = "within_level_band".to_string();
        }

        let recommendation = self.recommendation();
        PressureStep {
            previous_level,
            level: self.level,
            recommendation,
            level_changed: self.level != previous_level,
            changed: recommendation != previous_recommendation || self.level != previous_level,
            reason,
            pending_target: self.pending.map(|pending| pending.target),
        }
    }
}

pub fn level_label(level: u8) -> &'static str {
    match level {
        LEVEL_NORMAL => "正常并发",
        LEVEL_THREE => "压力 3 级",
        LEVEL_TWO => "压力 2 级",
        LEVEL_ONE => "压力 1 级",
        LEVEL_ZERO => "压力 0 级（排空）",
        _ => "未知",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(ts: i64, load: u8, avail: u64) -> MemorySample {
        MemorySample {
            sampled_at_ms: ts,
            memory_load_percent: load,
            total_phys_mb: 16_384,
            avail_phys_mb: avail,
            cpu_count: 8,
            source: "injected_test".to_string(),
        }
    }

    fn policy() -> PressurePolicy {
        PressurePolicy {
            downgrade_stable_ms: 100,
            recovery_stable_ms: 300,
            load_hysteresis: 5,
            avail_hysteresis_mb: 256,
            thresholds: PressureThresholds::default(),
        }
    }

    #[test]
    fn steps_three_two_one_zero_and_drains_with_stable_windows() {
        let mut controller = PressureController::new(policy(), 3).unwrap();
        assert_eq!(controller.recommendation(), 3);
        // 80% load is level 3; sub-window samples do not change the level.
        let step = controller.step(&sample(0, 80, 8000));
        assert_eq!(step.level, LEVEL_NORMAL);
        assert_eq!(step.pending_target, Some(LEVEL_THREE));
        let step = controller.step(&sample(99, 80, 8000));
        assert_eq!(step.level, LEVEL_NORMAL);
        let step = controller.step(&sample(100, 80, 8000));
        assert!(step.level_changed);
        assert_eq!(step.level, LEVEL_THREE);
        assert_eq!(step.recommendation, 3);
        // One level per stable window: 3 -> 2 -> 1 -> 0.
        for (expected, load, start) in [
            (LEVEL_TWO, 88, 200),
            (LEVEL_ONE, 94, 350),
            (LEVEL_ZERO, 97, 500),
        ] {
            let step = controller.step(&sample(start, load, 8000));
            assert_eq!(step.level, expected + 1);
            let step = controller.step(&sample(start + 100, load, 8000));
            assert_eq!(step.level, expected);
            assert_eq!(step.recommendation, u32::from(expected));
        }
    }

    #[test]
    fn recovery_requires_hysteresis_and_stable_window_and_never_jitters() {
        let mut controller = PressureController::new(policy(), 3).unwrap();
        controller.step(&sample(0, 88, 8000));
        controller.step(&sample(100, 88, 8000));
        controller.step(&sample(200, 88, 8000));
        controller.step(&sample(300, 88, 8000));
        assert_eq!(controller.level(), LEVEL_TWO);

        // 82% load is below the 86 threshold but inside the 86-5=81 hysteresis band.
        let step = controller.step(&sample(400, 82, 8000));
        assert_eq!(step.level, LEVEL_TWO);
        assert_eq!(step.pending_target, None);
        let step = controller.step(&sample(500, 82, 8000));
        assert_eq!(step.level, LEVEL_TWO);

        // True recovery below hysteresis floor for the full stable window.
        let step = controller.step(&sample(600, 75, 8000));
        assert_eq!(step.level, LEVEL_TWO);
        assert_eq!(step.pending_target, Some(LEVEL_THREE));
        // A noisy sample inside the band cancels the pending recovery.
        controller.step(&sample(750, 82, 8000));
        let step = controller.step(&sample(800, 75, 8000));
        assert_eq!(step.level, LEVEL_TWO);
        controller.step(&sample(950, 75, 8000));
        let step = controller.step(&sample(1100, 75, 8000));
        assert_eq!(step.level, LEVEL_THREE);
        // Recover to normal only after its own hysteresis and window.
        controller.step(&sample(1200, 65, 9000));
        let step = controller.step(&sample(1500, 65, 9000));
        assert_eq!(step.level, LEVEL_NORMAL);
        assert_eq!(step.recommendation, 3);
    }

    #[test]
    fn low_available_memory_also_drives_pressure_and_cap_is_monotonic() {
        let mut controller = PressureController::new(policy(), 8).unwrap();
        let step = controller.step(&sample(0, 10, 512));
        assert_eq!(step.pending_target, Some(LEVEL_THREE));
        let step = controller.step(&sample(100, 10, 512));
        assert_eq!(step.level, LEVEL_THREE);
        assert_eq!(step.recommendation, 3);
        let step = controller.step(&sample(250, 10, 512));
        assert_eq!(step.level, LEVEL_THREE);
        let step = controller.step(&sample(350, 10, 512));
        assert_eq!(step.level, LEVEL_TWO);
        assert_eq!(step.recommendation, 2);
    }

    #[test]
    fn timestamp_rollback_does_not_trigger_early_transition() {
        let mut controller = PressureController::new(policy(), 3).unwrap();
        controller.step(&sample(1000, 80, 8000));
        controller.step(&sample(900, 80, 8000));
        assert_eq!(controller.level(), LEVEL_NORMAL);
        controller.step(&sample(1050, 80, 8000));
        assert_eq!(controller.level(), LEVEL_NORMAL);
        controller.step(&sample(1100, 80, 8000));
        assert_eq!(controller.level(), LEVEL_THREE);
    }
}