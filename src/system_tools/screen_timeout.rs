//! Windows VIDEOIDLE is display inactivity in seconds. Zero means
//! never turn off the display. System sleep and hibernate are independent.
use super::*;
use windows::{
    Win32::{
        Foundation::{HLOCAL, LocalFree},
        System::{
            Power::*,
            SystemServices::{GUID_VIDEO_POWERDOWN_TIMEOUT, GUID_VIDEO_SUBGROUP},
        },
    },
    core::GUID,
};

fn checked(status: u32) -> Result<()> {
    match status {
        0 => Ok(()),
        5 => Err("没有权限修改当前电源设置，或设备策略不允许此操作。".into()),
        n => Err(format!("Windows 电源设置不可用（{n}），请检查电源计划。")),
    }
}

fn plan() -> Result<GUID> {
    let mut ptr = std::ptr::null_mut();
    // SAFETY: Windows allocates a GUID on success; copy then release it once.
    unsafe {
        checked(PowerGetActiveScheme(None, &mut ptr).0)?;
        if ptr.is_null() {
            return Err(UNAVAILABLE.into());
        }
        let id = *ptr;
        let _ = LocalFree(Some(HLOCAL(ptr.cast())));
        Ok(id)
    }
}

fn read(g: &GUID, supply: Supply) -> Result<Idle> {
    let mut seconds = 0;
    let group = Some(&GUID_VIDEO_SUBGROUP as *const GUID);
    let setting = Some(&GUID_VIDEO_POWERDOWN_TIMEOUT as *const GUID);
    // SAFETY: all GUIDs and the output remain live during these calls.
    checked(unsafe {
        match supply {
            Supply::Ac => PowerReadACValueIndex(None, Some(g), group, setting, &mut seconds).0,
            Supply::Battery => PowerReadDCValueIndex(None, Some(g), group, setting, &mut seconds),
        }
    })?;
    Ok(Idle::new(&format!("{g:?}"), supply, seconds))
}

fn apply(g: &GUID, supply: Supply, seconds: u32) -> Result<()> {
    if plan()? != *g {
        return Err(STALE.into());
    }
    let group = Some(&GUID_VIDEO_SUBGROUP as *const GUID);
    let setting = Some(&GUID_VIDEO_POWERDOWN_TIMEOUT as *const GUID);
    // SAFETY: only the requested supply's VIDEOIDLE value is modified.
    checked(unsafe {
        match supply {
            Supply::Ac => PowerWriteACValueIndex(None, g, group, setting, seconds).0,
            Supply::Battery => PowerWriteDCValueIndex(None, g, group, setting, seconds),
        }
    })?;
    // Never re-activate an old plan if the user switched in Settings.
    if plan()? != *g {
        return Err("设置已写入旧计划，但当前计划已切换。请重新核对。".into());
    }
    checked(unsafe { PowerSetActiveScheme(None, Some(g)).0 })
        .map_err(|e| format!("时长已写入但未能启用。{e}"))
}

pub(super) fn access(change: Option<ScreenTimeoutEdit>) -> Result<Vec<Idle>> {
    let mut caps = SYSTEM_POWER_CAPABILITIES::default();
    let has_battery = unsafe { GetPwrCapabilities(&mut caps) } && caps.SystemBatteriesPresent;
    let g = plan()?;
    let mut rows = vec![read(&g, Supply::Ac)?];
    if has_battery && let Ok(battery) = read(&g, Supply::Battery) {
        rows.push(battery);
    }
    if let Some(c) = change {
        let row = rows
            .iter_mut()
            .find(|v| v.supply == c.supply && v.token == c.token)
            .ok_or(STALE)?;
        let seconds = 60 * c.minutes;
        if row.seconds != seconds {
            apply(&g, c.supply, seconds)?;
            *row = read(&g, c.supply)?;
            if row.seconds != seconds {
                return Err("系统返回的时长与所选不符，请检查电源策略。".into());
            }
        }
    }
    if plan()? != g {
        return Err(STALE.into());
    }
    Ok(rows)
}
