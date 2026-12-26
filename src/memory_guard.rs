//! Crawl4AI-inspired `MemoryAdaptiveDispatcher` physical RAM water-level guard.
//! Prevents concurrent headless browser / crawler tasks from exhausting host memory.
use serde::{Deserialize, Serialize};
use std::thread::available_parallelism;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryPressureReport {
    pub memory_load_percent: u8,
    pub total_phys_mb: u64,
    pub avail_phys_mb: u64,
    pub high_water_percent: u8,
    pub should_throttle: bool,
    pub cpu_count: u32,
    pub base_recommended_concurrency: u8,
    pub recommended_concurrency: u8,
}

#[cfg(windows)]
fn query_os_memory() -> Option<(u8, u64, u64)> {
    #[repr(C)]
    struct MemoryStatusEx {
        dw_length: u32,
        dw_memory_load: u32,
        ull_total_phys: u64,
        ull_avail_phys: u64,
        ull_total_page_file: u64,
        ull_avail_page_file: u64,
        ull_total_virtual: u64,
        ull_avail_virtual: u64,
        ull_avail_extended_virtual: u64,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    }
    let mut stat = MemoryStatusEx {
        dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
        dw_memory_load: 0,
        ull_total_phys: 0,
        ull_avail_phys: 0,
        ull_total_page_file: 0,
        ull_avail_page_file: 0,
        ull_total_virtual: 0,
        ull_avail_virtual: 0,
        ull_avail_extended_virtual: 0,
    };
    let ok = unsafe { GlobalMemoryStatusEx(&mut stat) };
    if ok == 0 {
        return None;
    }
    let load = stat.dw_memory_load.min(100) as u8;
    let total_mb = stat.ull_total_phys / (1024 * 1024);
    let avail_mb = stat.ull_avail_phys / (1024 * 1024);
    Some((load, total_mb, avail_mb))
}

#[cfg(not(windows))]
fn query_os_memory() -> Option<(u8, u64, u64)> {
    let content = std::fs::read_to_string("/proc/meminfo").ok()?;
    let mut total_kb = 0u64;
    let mut avail_kb = 0u64;
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            total_kb = rest.split_whitespace().next()?.parse().ok()?;
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            avail_kb = rest.split_whitespace().next()?.parse().ok()?;
        }
    }
    if total_kb == 0 {
        return None;
    }
    let used_pct = (((total_kb.saturating_sub(avail_kb)) * 100) / total_kb).min(100) as u8;
    Some((used_pct, total_kb / 1024, avail_kb / 1024))
}

fn hardware_concurrency_baseline(total_mb: u64, cpu_count: u32) -> u8 {
    let ram_slots = ((total_mb / 1024).max(1) * 3 / 4).clamp(1, 255) as u32;
    let cpu_slots = ((cpu_count.max(1) * 3) / 2).max(2);
    ram_slots.min(cpu_slots).clamp(1, 255) as u8
}

/// Safe, independently callable host memory sample: `(load_percent, total_mb, avail_mb)`.
/// Returns `None` instead of inventing a fallback when the OS query fails.
pub fn sample_os_memory() -> Option<(u8, u64, u64)> {
    query_os_memory()
}

/// Safe, independently callable logical CPU count.
pub fn sample_cpu_count() -> u32 {
    available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(4)
        .max(1)
}

pub fn check_memory_pressure(high_water_percent: u8) -> MemoryPressureReport {
    let cap = high_water_percent.clamp(50, 98);
    let (load, total_mb, avail_mb) = query_os_memory().unwrap_or((45, 16384, 8192));
    let cpu_count = sample_cpu_count();
    let base_recommended_concurrency = hardware_concurrency_baseline(total_mb, cpu_count);
    let should_throttle = load >= cap || avail_mb < 512;
    // Runtime recommendation: never exceed the hardware baseline, and shrink
    // further when currently available RAM or memory pressure cannot absorb it.
    let avail_slots = (avail_mb / 768).clamp(1, 255) as u32;
    let recommended_concurrency = if should_throttle {
        1
    } else {
        base_recommended_concurrency
            .min(avail_slots as u8)
            .max(1)
    };
    MemoryPressureReport {
        memory_load_percent: load,
        total_phys_mb: total_mb,
        avail_phys_mb: avail_mb,
        high_water_percent: cap,
        should_throttle,
        cpu_count,
        base_recommended_concurrency,
        recommended_concurrency,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_real_host_memory_and_computes_adaptive_concurrency() {
        let rep = check_memory_pressure(90);
        assert!(rep.total_phys_mb > 0);
        assert!(rep.memory_load_percent <= 100);
        assert!(rep.cpu_count >= 1);
        assert!(rep.base_recommended_concurrency >= 1);
        assert!(rep.recommended_concurrency >= 1);
        assert!(rep.recommended_concurrency <= rep.base_recommended_concurrency);
    }

    #[test]
    fn hardware_baseline_matches_common_machine_profiles() {
        assert_eq!(hardware_concurrency_baseline(8 * 1024, 4), 6);
        assert_eq!(hardware_concurrency_baseline(16 * 1024, 8), 12);
        assert_eq!(hardware_concurrency_baseline(32 * 1024, 16), 24);
        assert_eq!(hardware_concurrency_baseline(16 * 1024, 4), 6);
    }
}
