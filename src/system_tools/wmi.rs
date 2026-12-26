//! Active internal panels exposed by the Windows brightness provider.
//! All COM objects stay on the same background thread, and all object
//! paths come from the local WMI provider, never from renderer input.
use super::*;
use windows::{
    Win32::System::{
        Com::*,
        Ole::*,
        Rpc::{RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE},
        Variant::*,
        Wmi::*,
    },
    core::{BSTR, PCWSTR, Result as ComResult, w},
};
struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

fn connect() -> ComResult<IWbemServices> {
    // SAFETY: caller owns an initialized COM apartment until all objects drop.
    unsafe {
        let locator: IWbemLocator = CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER)?;
        let empty = BSTR::new();
        let svc = locator.ConnectServer(
            &BSTR::from(r"ROOT\WMI"),
            &empty,
            &empty,
            &empty,
            WBEM_FLAG_CONNECT_USE_MAX_WAIT.0,
            &empty,
            None,
        )?;
        CoSetProxyBlanket(
            &svc,
            RPC_C_AUTHN_WINNT,
            RPC_C_AUTHZ_NONE,
            None,
            RPC_C_AUTHN_LEVEL_CALL,
            RPC_C_IMP_LEVEL_IMPERSONATE,
            None,
            EOAC_NONE,
        )?;
        Ok(svc)
    }
}
fn field(o: &IWbemClassObject, key: PCWSTR) -> Option<VARIANT> {
    let mut value = VARIANT::default();
    unsafe { o.Get(key, 0, &mut value, None, None).ok()? }
    Some(value)
}
fn text(o: &IWbemClassObject, key: PCWSTR) -> Option<String> {
    let v = field(o, key)?;
    // SAFETY: check the VARIANT tag before borrowing the contained BSTR.
    (v.vt() == VT_BSTR)
        .then(|| unsafe { v.Anonymous.Anonymous.Anonymous.bstrVal.to_string() })
        .filter(|s| !s.is_empty())
}

fn query(svc: &IWbemServices, sql: &'static str) -> ComResult<Vec<(String, IWbemClassObject)>> {
    let items = unsafe {
        svc.ExecQuery(
            &BSTR::from("WQL"),
            &BSTR::from(sql),
            WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY | WBEM_FLAG_ENSURE_LOCATABLE,
            None,
        )?
    };
    let mut rows = Vec::new();
    for _ in 0..32 {
        let mut v = [None];
        let mut n = 0;
        unsafe { items.Next(1400, &mut v, &mut n).ok()? }
        let Some(item) = v[0].take() else { break };
        if field(&item, w!("Active"))
            .as_ref()
            .and_then(|v| bool::try_from(v).ok())
            == Some(true)
            && let Some(name) = text(&item, w!("InstanceName"))
        {
            rows.push((name.to_ascii_uppercase(), item));
        }
    }
    Ok(rows)
}
fn current(o: &IWbemClassObject) -> Option<u8> {
    let n = u32::try_from(&field(o, w!("CurrentBrightness"))?).ok()?;
    (n <= 100).then_some(n as u8)
}
fn nearest_level(levels: impl Iterator<Item = u8>, target: u8) -> Option<u8> {
    // A provider may support zero, or its lowest hardware step may be higher.
    levels
        .filter(|v| *v <= 100)
        .min_by_key(|v| v.abs_diff(target))
}

fn nearest(o: &IWbemClassObject, p: u8) -> Option<u8> {
    let values = field(o, w!("Level"))?;
    if values.vt().0 != (VT_ARRAY.0 | VT_UI1.0) {
        return None;
    }
    // SAFETY: the array belongs to the live VARIANT, its element size and
    // dimension are checked before obtaining a single byte at each index.
    unsafe {
        let a = values.Anonymous.Anonymous.Anonymous.parray;
        if a.is_null() || SafeArrayGetDim(a) != 1 || SafeArrayGetElemsize(a) != 1 {
            return None;
        }
        let start = SafeArrayGetLBound(a, 1).ok()?;
        let end = SafeArrayGetUBound(a, 1).ok()?;
        if !(0..=255).contains(&end.checked_sub(start)?) {
            return None;
        }
        nearest_level(
            (start..=end).filter_map(|i| {
                let mut v = 0u8;
                SafeArrayGetElement(a, &i, (&mut v as *mut u8).cast()).ok()?;
                Some(v)
            }),
            p,
        )
    }
}

fn write(svc: &IWbemServices, path: &str, p: u8) -> Option<()> {
    let (mut class, mut input, mut output) = (None, None, None);
    // SAFETY: class, method name and fields are fixed. Method instance path
    // is read from the provider for this exact active panel.
    unsafe {
        svc.GetObject(
            &BSTR::from("WmiMonitorBrightnessMethods"),
            WBEM_GENERIC_FLAG_TYPE(0),
            None,
            Some(&mut class),
            None,
        )
        .ok()?;
        class?
            .GetMethod(w!("WmiSetBrightness"), 0, &mut input, &mut output)
            .ok()?;
        let params = input?.SpawnInstance(0).ok()?;
        params.Put(w!("Timeout"), 0, &VARIANT::from(0i32), 0).ok()?;
        params.Put(w!("Brightness"), 0, &VARIANT::from(p), 0).ok()?;
        let mut result = None;
        svc.ExecMethod(
            &BSTR::from(path),
            &BSTR::from("WmiSetBrightness"),
            WBEM_GENERIC_FLAG_TYPE(0),
            None,
            &params,
            Some(&mut result),
            None,
        )
        .ok()?;
        (u32::try_from(&field(&result?, w!("ReturnValue"))?).ok()? == 0).then_some(())
    }
}

const READ: &str = "SELECT * FROM WmiMonitorBrightness";
pub(super) fn panels(
    change: Option<&Brightness>,
    applied: &mut bool,
) -> Result<Vec<(String, Display)>> {
    let mut rows = vec![];
    if unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_err() {
        return Ok(rows);
    }
    let _apt = Apartment;
    let Ok(svc) = connect() else { return Ok(rows) };
    let Ok(panels) = query(&svc, READ) else {
        return Ok(rows);
    };
    if panels.is_empty() {
        return Ok(rows);
    }
    let methods = query(&svc, "SELECT * FROM WmiMonitorBrightnessMethods").unwrap_or_default();
    for (i, (instance, item)) in panels.into_iter().enumerate() {
        let Some(mut p) = current(&item) else {
            continue;
        };
        let key = instance
            .rsplit_once('_')
            .map(|x| x.0)
            .unwrap_or(&instance)
            .to_owned();
        let row = |value| {
            Display::available(
                revision((&instance, "WMI")),
                format!("内置屏幕 {}", i + 1),
                "WMI",
                Reading {
                    min: 0,
                    value: value as u32,
                    max: 100,
                },
            )
        };
        let Some(path) = methods
            .iter()
            .find(|(k, _)| k == &instance)
            .and_then(|(_, o)| text(o, w!("__RELPATH")))
        else {
            let mut d = row(p);
            d.note = Some("驱动只提供了亮度读数，未开放调节接口。");
            d.token = None;
            rows.push((key, d));
            continue;
        };
        if !*applied
            && let Some(c) = change
            && row(p).token.as_deref() == Some(&c.token)
        {
            let target = nearest(&item, c.percent).ok_or("驱动未提供可用的亮度档位。")?;
            if target != p {
                write(&svc, &path, target).ok_or("内置屏幕调节失败，请检查显卡驱动和权限。")?;
                for t in [50, 150, 250] {
                    std::thread::sleep(std::time::Duration::from_millis(t));
                    if let Some(actual) = query(&svc, READ)
                        .ok()
                        .and_then(|v| v.into_iter().find(|(k, _)| k == &instance))
                        .and_then(|(_, obj)| current(&obj))
                    {
                        p = actual;
                        if p == target {
                            break;
                        }
                    }
                }
                if p != target {
                    return Err("无法确认内屏亮度，请重新读取。".into());
                }
            }
            *applied = true
        }
        rows.push((key, row(p)))
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::nearest_level;

    #[test]
    fn only_supported_hardware_steps() {
        let nearest = |levels: &[u8], p| nearest_level(levels.iter().copied(), p);
        assert_eq!(nearest(&[0, 10, 20, 100], 0), Some(0));
        assert_eq!(nearest(&[55, 5, 12], 0), Some(5));
        assert_eq!(nearest(&[0, 10, 60, 120], 51), Some(60));
        assert_eq!(nearest(&[255], 100), None);
        assert_eq!(nearest(&[], 0), None);
    }
}
