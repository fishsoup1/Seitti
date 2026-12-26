use std::time::{SystemTime, UNIX_EPOCH};

use crate::error::{PhaseError, PhaseResult};
use crate::memory_policy::MemorySample;

#[allow(dead_code)]
#[path = "../../../../src/memory_guard.rs"]
mod host_memory_guard;

pub const WINDOWS_MEMORY_SOURCE: &str = "windows_global_memory_status_ex";

pub fn wall_clock_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub trait MemorySampler: Send + Sync {
    fn sample(&self) -> PhaseResult<MemorySample>;
}

/// Reuses the safe standalone sampling functions exposed by the existing
/// host `src/memory_guard.rs`; failures are explicit, never replaced with a
/// fabricated sample.
#[derive(Debug, Default)]
pub struct WindowsMemorySampler;

impl MemorySampler for WindowsMemorySampler {
    fn sample(&self) -> PhaseResult<MemorySample> {
        let (load, total_mb, avail_mb) = host_memory_guard::sample_os_memory().ok_or_else(|| {
            PhaseError::new(
                "memory_sample_failed",
                "host memory query failed; no synthetic memory sample was substituted",
            )
        })?;
        let cpu_count = host_memory_guard::sample_cpu_count();
        let sample = MemorySample {
            sampled_at_ms: wall_clock_ms(),
            memory_load_percent: load,
            total_phys_mb: total_mb,
            avail_phys_mb: avail_mb,
            cpu_count,
            source: WINDOWS_MEMORY_SOURCE.to_string(),
        };
        sample.validate()?;
        Ok(sample)
    }
}

/// Test-only sampler that returns a fixed queued sequence. Never registered in
/// the production IPC command surface.
pub struct ScriptedMemorySampler {
    samples: std::sync::Mutex<std::collections::VecDeque<PhaseResult<MemorySample>>>,
    fallback: MemorySample,
}

impl ScriptedMemorySampler {
    pub fn new(
        samples: Vec<PhaseResult<MemorySample>>,
        fallback: MemorySample,
    ) -> Self {
        Self {
            samples: std::sync::Mutex::new(samples.into()),
            fallback,
        }
    }
}

impl MemorySampler for ScriptedMemorySampler {
    fn sample(&self) -> PhaseResult<MemorySample> {
        let mut guard = self.samples.lock().unwrap_or_else(|e| e.into_inner());
        guard.pop_front().unwrap_or_else(|| Ok(self.fallback.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn real_host_memory_sample_is_valid_and_matches_guard() {
        let sampler = WindowsMemorySampler;
        let sample = sampler.sample().expect("real host memory sample");
        sample.validate().unwrap();
        assert!(sample.total_phys_mb > 0);
        assert!(sample.memory_load_percent <= 100);
        assert!(sample.avail_phys_mb <= sample.total_phys_mb);
        assert!(sample.cpu_count >= 1);
        assert!(sample.sampled_at_ms > 0);
        assert_eq!(sample.source, WINDOWS_MEMORY_SOURCE);
        println!(
            "PHASE4_REAL_MEMORY_SAMPLE source={} load={}% total_mb={} avail_mb={} cpu={} sampled_at_ms={}",
            sample.source,
            sample.memory_load_percent,
            sample.total_phys_mb,
            sample.avail_phys_mb,
            sample.cpu_count,
            sample.sampled_at_ms
        );
    }

    #[test]
    fn scripted_sampler_returns_explicit_error_without_fallback_sample() {
        let fallback = MemorySample {
            sampled_at_ms: 1,
            memory_load_percent: 10,
            total_phys_mb: 1024,
            avail_phys_mb: 512,
            cpu_count: 2,
            source: "fallback".to_string(),
        };
        let sampler = ScriptedMemorySampler::new(
            vec![Err(PhaseError::new("memory_sample_failed", "injected"))],
            fallback,
        );
        let error = sampler.sample().unwrap_err();
        assert_eq!(error.code, "memory_sample_failed");
    }
}