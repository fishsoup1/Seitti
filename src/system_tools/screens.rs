//! Physical displays only. Never simulate brightness by changing gamma.
use super::*;
use std::{
    collections::HashMap,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use windows::{
    Win32::{
        Devices::Display::*,
        Foundation::{GetLastError, HANDLE, LPARAM, RECT},
        Graphics::Gdi::*,
    },
    core::{BOOL, PCWSTR},
};

/// Twinkle Tray's probe order: luminance first, then the alternates some
/// panels expose instead (brightness, white backlight, firmware contrast).
const VCP_CANDIDATES: [u8; 4] = [0x10, 0x13, 0x6B, 0x12];
const NO_DDC: &str = "未读到硬件亮度。请在显示器菜单中开启 DDC/CI，或尝试直连后刷新。";
const TRANSIENT_DDC: [u32; 6] = [
    0xC026_2582, // I2C transmit
    0xC026_2583, // I2C receive
    0xC026_2586, // invalid timing status byte
    0xC026_2589, // invalid message command
    0xC026_258A, // invalid message length
    0xC026_258B, // invalid message checksum
];

static PROTOCOLS: OnceLock<Mutex<HashMap<String, Protocol>>> = OnceLock::new();
static WMI_PRESENT: AtomicBool = AtomicBool::new(false);

fn protocols() -> &'static Mutex<HashMap<String, Protocol>> {
    PROTOCOLS.get_or_init(|| Mutex::new(HashMap::new()))
}

unsafe extern "system" fn collect(h: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
    // SAFETY: EnumDisplayMonitors calls this synchronously with our local vector.
    unsafe {
        (*(data.0 as *mut Vec<HMONITOR>)).push(h);
    }
    BOOL(1)
}

struct Physical(Vec<PHYSICAL_MONITOR>);
impl Physical {
    fn open(h: HMONITOR) -> Option<Self> {
        let mut n = 0;
        // SAFETY: the API supplies the length, and windows-rs passes the same
        // slice length to the second call. The returned handles stay scoped.
        unsafe {
            GetNumberOfPhysicalMonitorsFromHMONITOR(h, &mut n).ok()?;
            if !(1..=32).contains(&n) {
                return None;
            }
            let mut v = vec![PHYSICAL_MONITOR::default(); n as usize];
            GetPhysicalMonitorsFromHMONITOR(h, &mut v).ok()?;
            Some(Self(v))
        }
    }
}
impl Drop for Physical {
    fn drop(&mut self) {
        let _ = unsafe { DestroyPhysicalMonitors(&self.0) };
    }
}

fn wide(s: &[u16]) -> String {
    String::from_utf16_lossy(s.split(|x| *x == 0).next().unwrap_or_default())
        .trim()
        .to_owned()
}

#[derive(Default)]
struct Target {
    friendly: String,
    internal: bool,
}

/// Active display targets keyed by their GDI device name (`\\.\DISPLAYn`).
/// QueryDisplayConfig supplies the EDID friendly name and connector type.
fn targets() -> HashMap<String, Target> {
    let mut out = HashMap::new();
    // SAFETY: buffers are sized from the API, and every request header is
    // fully initialized before being handed to DisplayConfigGetDeviceInfo.
    unsafe {
        let (mut path_count, mut mode_count) = (0u32, 0u32);
        if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count).0
            != 0
            || path_count == 0
        {
            return out;
        }
        let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); path_count as usize];
        let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); mode_count as usize];
        if QueryDisplayConfig(
            QDC_ONLY_ACTIVE_PATHS,
            &mut path_count,
            paths.as_mut_ptr(),
            &mut mode_count,
            modes.as_mut_ptr(),
            None,
        )
        .0
            != 0
        {
            return out;
        }
        for p in &paths[..path_count as usize] {
            let mut source = DISPLAYCONFIG_SOURCE_DEVICE_NAME::default();
            source.header.r#type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
            source.header.size = size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32;
            source.header.adapterId = p.sourceInfo.adapterId;
            source.header.id = p.sourceInfo.id;
            if DisplayConfigGetDeviceInfo(&mut source.header) != 0 {
                continue;
            }
            let mut target = DISPLAYCONFIG_TARGET_DEVICE_NAME::default();
            target.header.r#type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
            target.header.size = size_of::<DISPLAYCONFIG_TARGET_DEVICE_NAME>() as u32;
            target.header.adapterId = p.targetInfo.adapterId;
            target.header.id = p.targetInfo.id;
            if DisplayConfigGetDeviceInfo(&mut target.header) != 0 {
                continue;
            }
            let gdi = wide(&source.viewGdiDeviceName).to_ascii_uppercase();
            if gdi.is_empty() {
                continue;
            }
            let tech = target.outputTechnology.0;
            out.insert(
                gdi,
                Target {
                    friendly: wide(&target.monitorFriendlyDeviceName),
                    internal: matches!(
                        tech,
                        -2147483648 // INTERNAL
                            | 6 // LVDS
                            | 11 // DISPLAYPORT_EMBEDDED
                            | 13 // UDI_EMBEDDED
                    ),
                },
            );
        }
    }
    out
}

fn identity(h: HMONITOR, targets: &HashMap<String, Target>) -> Option<(String, String)> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    let mut dev = DISPLAY_DEVICEW {
        cb: size_of::<DISPLAY_DEVICEW>() as u32,
        ..Default::default()
    };
    // SAFETY: buffers use cbSize and are valid until both synchronous calls finish.
    unsafe {
        if !GetMonitorInfoW(h, &mut info.monitorInfo).as_bool()
            || !EnumDisplayDevicesW(PCWSTR(info.szDevice.as_ptr()), 0, &mut dev, 1).as_bool()
        {
            return None;
        }
    }
    // The interface path contains #{GUID}; the WMI InstanceName and stable
    // device key stop before it, so strip it before comparing (as Twinkle Tray does).
    let interface = wide(&dev.DeviceID);
    let mut path = interface
        .split("#{")
        .next()
        .unwrap_or(&interface)
        .trim_start_matches(r"\\?\")
        .replace('#', r"\")
        .to_ascii_uppercase();
    if path.is_empty() {
        path = wide(&info.szDevice).to_ascii_uppercase();
    }
    if path.is_empty() {
        return None;
    }
    // GDI's DISPLAY number is not necessarily the enumeration index.
    let gdi = wide(&info.szDevice);
    let number = gdi
        .to_ascii_uppercase()
        .strip_prefix(r"\\.\DISPLAY")
        .and_then(|s| s.parse::<u32>().ok());
    let target = targets.get(&gdi.to_ascii_uppercase());
    let mut label = if target.is_some_and(|t| t.internal) {
        "内置屏幕".to_owned()
    } else {
        number
            .map(|v| format!("显示器 {v}"))
            .unwrap_or_else(|| "显示器".to_owned())
    };
    if info.monitorInfo.dwFlags & 1 != 0 {
        label.push_str("（主屏）")
    } // MONITORINFOF_PRIMARY
    let model = wide(&dev.DeviceString);
    let friendly = target
        .map(|t| t.friendly.trim())
        .filter(|s| !s.is_empty())
        .or_else(|| (!model.trim().is_empty()).then_some(model.trim()));
    if let Some(name) = friendly
        && !name.eq_ignore_ascii_case("Generic PnP Monitor")
    {
        label.push_str(" · ");
        label.push_str(name);
    }
    Some((path, label))
}

fn transient(code: u32) -> bool {
    TRANSIENT_DDC.contains(&code)
}

/// Twinkle Tray retries only transient DDC/CI failures (I2C/timing/checksum),
/// not permanent ones such as an unsupported VCP or removed display.
fn retry_ddc(mut op: impl FnMut() -> bool) -> bool {
    for attempt in 0..3 {
        if op() {
            return true;
        }
        if attempt == 2 {
            break;
        }
        let err = unsafe { GetLastError() }.0;
        if !transient(err) {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

#[derive(Clone, Copy, Hash, Debug, PartialEq, Eq)]
enum Protocol {
    HighLevel,
    Vcp(u8),
}
impl Protocol {
    fn read(self, h: HANDLE) -> Option<Reading> {
        let (mut min, mut current, mut max) = (0, 0, 0);
        // SAFETY: h is owned by Physical while this call runs.
        let ok = match self {
            Self::HighLevel => retry_ddc(|| unsafe {
                GetMonitorBrightness(h, &mut min, &mut current, &mut max) != 0
            }),
            Self::Vcp(code) => retry_ddc(|| unsafe {
                GetVCPFeatureAndVCPFeatureReply(h, code, None, &mut current, Some(&mut max)) != 0
            }),
        };
        ok.then(|| Reading::new(min, current, max)).flatten()
    }
    fn probe(h: HANDLE) -> Option<(Self, Reading)> {
        // Query the high-level API directly: GetMonitorCapabilities is flaky
        // on panels that reject color-temperature queries (Twinkle Tray skips it).
        if let Some(r) = Self::HighLevel.read(h) {
            return Some((Self::HighLevel, r));
        }
        for code in VCP_CANDIDATES {
            let method = Self::Vcp(code);
            if let Some(r) = method.read(h) {
                return Some((method, r));
            }
        }
        None
    }
    fn set(self, h: HANDLE, target: u32) -> Result<Reading> {
        // SAFETY: h is owned by Physical while this call runs.
        let ok = match self {
            Self::HighLevel => retry_ddc(|| unsafe { SetMonitorBrightness(h, target) != 0 }),
            Self::Vcp(code) => retry_ddc(|| unsafe { SetVCPFeature(h, code, target) != 0 }),
        };
        if !ok {
            return Err("显示器拒绝了调节请求。请确认 DDC/CI 已开启且 HDR 未锁定亮度。".into());
        }
        for t in [40, 120, 240] {
            std::thread::sleep(Duration::from_millis(t));
            if let Some(actual) = self.read(h)
                && actual.value == target
            {
                return Ok(actual);
            }
        }
        Err("未能确认显示器已调到目标亮度，请以重新读取的值为准。".into())
    }
}

fn cached(key: &str) -> Option<Protocol> {
    protocols()
        .lock()
        .ok()
        .and_then(|cache| cache.get(key).copied())
}
fn remember(key: &str, method: Protocol) {
    if let Ok(mut cache) = protocols().lock() {
        cache.insert(key.to_owned(), method);
    }
}
fn forget(key: &str) {
    if let Ok(mut cache) = protocols().lock() {
        cache.remove(key);
    }
}

pub(super) fn access(change: Option<Brightness>) -> Result<Vec<Display>> {
    let mut monitors: Vec<HMONITOR> = vec![];
    // SAFETY: the callback only borrows the vector during this call.
    if !unsafe {
        EnumDisplayMonitors(
            None,
            None,
            Some(collect),
            LPARAM((&mut monitors as *mut Vec<HMONITOR>) as isize),
        )
    }
    .as_bool()
    {
        return Err("无法枚举本机显示器。".into());
    }
    if change.is_none()
        && let Ok(mut cache) = protocols().lock()
    {
        cache.clear();
    }
    let mut applied = false;
    // On desktops without a WMI panel, avoid paying the COM/WMI setup cost on
    // every slider write; a full refresh re-checks whether one appeared.
    let built_in = if change.is_none() || WMI_PRESENT.load(Ordering::Relaxed) {
        let rows = wmi::panels(change.as_ref(), &mut applied)?;
        if change.is_none() {
            WMI_PRESENT.store(!rows.is_empty(), Ordering::Relaxed);
        }
        rows
    } else {
        Vec::new()
    };
    let mut results: Vec<_> = built_in.iter().map(|(_, d)| d.clone()).collect();
    let targets = targets();
    for (i, h) in monitors.into_iter().enumerate() {
        let fallback = format!("显示器 {}", i + 1);
        let Some((key, name)) = identity(h, &targets) else {
            results.push(Display::unavailable(
                revision(i),
                fallback,
                "无法识别该显示器，请在本机重新连接后刷新。",
            ));
            continue;
        };
        if built_in.iter().any(|(path, _)| key.contains(path.as_str())) {
            continue;
        }
        let Some(physical) = Physical::open(h) else {
            results.push(Display::unavailable(revision(&key), name, NO_DDC));
            continue;
        };
        // Windows does not guarantee a persistent ordering inside a mirrored group.
        if physical.0.len() != 1 {
            results.push(Display::unavailable(
                revision(&key),
                name,
                "复制模式下无法区分多台显示器，切换到扩展模式后重试。",
            ));
            continue;
        }
        let monitor = physical.0[0].hPhysicalMonitor;
        let probed = match cached(&key) {
            Some(method) => method.read(monitor).map(|r| (method, r)),
            None => None,
        };
        let (method, mut value) = match probed {
            Some(found) => found,
            None => {
                forget(&key);
                let Some((method, value)) = Protocol::probe(monitor) else {
                    results.push(Display::unavailable(revision(&key), name, NO_DDC));
                    continue;
                };
                remember(&key, method);
                (method, value)
            }
        };
        let id = revision((&key, method));
        let mut row = Display::available(id.clone(), name.clone(), "DDC/CI", value);
        if !applied
            && let Some(c) = &change
            && row.token.as_deref() == Some(&c.token)
        {
            let target = value.physical(c.percent);
            if target != value.value {
                value = method.set(monitor, target)?
            }
            row = Display::available(id, name, "DDC/CI", value);
            applied = true;
        }
        results.push(row)
    }
    if change.is_some() && !applied {
        return Err(STALE.into());
    }
    Ok(results)
}