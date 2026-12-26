//! Two typed, local-only IPC operations. Omit "change" to read. The browser
//! never receives hardware identifiers, WMI queries, handles or scheme IDs.
use crate::commands::{Host, lock};
use serde::{Deserialize, Serialize};
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    sync::Mutex,
};
use tauri::State;
#[cfg(windows)]
mod screen_timeout;
#[cfg(windows)]
mod screens;
#[cfg(windows)]
mod wmi;

type Result<T> = std::result::Result<T, String>;
const STALE: &str = "设备、亮度或电源计划已改变。已重新读取，请核对后再操作。";
const UNAVAILABLE: &str = "此设备不支持或无法读取该设置。";

fn revision(value: impl Hash) -> String {
    let mut h = DefaultHasher::new();
    value.hash(&mut h);
    format!("{:016x}", h.finish())
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Display {
    id: String,
    name: String,
    link: &'static str,
    percent: Option<u8>,
    token: Option<String>,
    note: Option<&'static str>,
}
impl Display {
    fn available(id: String, name: String, link: &'static str, reading: Reading) -> Self {
        Self {
            token: Some(revision((&id, reading))),
            id,
            name,
            link,
            percent: Some(reading.percent()),
            note: None,
        }
    }
    #[cfg(windows)]
    fn unavailable(id: String, name: String, reason: &'static str) -> Self {
        Self {
            id,
            name,
            link: "",
            percent: None,
            token: None,
            note: Some(reason),
        }
    }
}
#[derive(Debug, Clone, Copy, Hash)]
struct Reading {
    min: u32,
    value: u32,
    max: u32,
}
impl Reading {
    fn new(min: u32, value: u32, max: u32) -> Option<Self> {
        (max > min && max <= u16::MAX as u32 && (min..=max).contains(&value)).then_some(Self {
            min,
            value,
            max,
        })
    }
    fn percent(self) -> u8 {
        let span = self.max - self.min;
        (((self.value - self.min) * 100 + span / 2) / span) as u8
    }
    #[cfg(any(windows, test))]
    fn physical(self, percent: u8) -> u32 {
        self.min + ((self.max - self.min) * u32::from(percent) + 50) / 100
    }
}
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Brightness {
    token: String,
    percent: u8,
}
#[derive(Deserialize, Serialize, PartialEq, Copy, Clone, Debug, Hash)]
#[serde(rename_all = "lowercase")]
enum Supply {
    Ac,
    Battery,
}
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Idle {
    supply: Supply,
    seconds: u32,
    token: String,
}
impl Idle {
    fn new(plan: &str, supply: Supply, seconds: u32) -> Self {
        Self {
            supply,
            seconds,
            token: revision((plan, supply, seconds)),
        }
    }
}
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ScreenTimeoutEdit {
    token: String,
    supply: Supply,
    minutes: u32,
}

fn guard_token(token: &str) -> bool {
    token.len() == 16 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

fn displays(mock: bool, change: Option<Brightness>) -> Result<Vec<Display>> {
    static DEVICE: Mutex<u8> = Mutex::new(48);
    let mut fixture = DEVICE
        .try_lock()
        .map_err(|_| "正在读取显示器，请稍后刷新。")?;
    if let Some(c) = &change
        && (!guard_token(&c.token) || c.percent > 100)
    {
        return Err("亮度须在 0% 至 100% 之间。".into());
    }
    if mock {
        let build = |p| {
            Display::available(
                "demo".into(),
                "测试显示器".into(),
                "DDC/CI",
                Reading::new(0, p as u32, 100).unwrap(),
            )
        };
        if let Some(c) = change {
            if build(*fixture).token.as_deref() != Some(&c.token) {
                return Err(STALE.into());
            }
            *fixture = c.percent;
        }
        return Ok(vec![build(*fixture)]);
    }
    #[cfg(windows)]
    return screens::access(change);
    #[cfg(not(windows))]
    Err(UNAVAILABLE.into())
}
fn idle(mock: bool, change: Option<ScreenTimeoutEdit>) -> Result<Vec<Idle>> {
    static POLICY: Mutex<[u32; 2]> = Mutex::new([1800, 600]);
    let mut fixture = POLICY
        .try_lock()
        .map_err(|_| "正在读取电源设置，请稍后刷新。")?;
    if let Some(c) = &change
        && (!guard_token(&c.token) || c.minutes > 1440)
    {
        return Err("请设置 1 至 1440 分钟，或选择从不。".into());
    }
    if mock {
        let read = |values: [u32; 2]| {
            vec![
                Idle::new("demo", Supply::Ac, values[0]),
                Idle::new("demo", Supply::Battery, values[1]),
            ]
        };
        if let Some(c) = change {
            let idx = usize::from(c.supply == Supply::Battery);
            if read(*fixture)[idx].token != c.token {
                return Err(STALE.into());
            }
            fixture[idx] = 60 * c.minutes;
        }
        return Ok(read(*fixture));
    }
    #[cfg(windows)]
    return screen_timeout::access(change);
    #[cfg(not(windows))]
    Err(UNAVAILABLE.into())
}

#[tauri::command]
pub async fn system_displays(
    host: State<'_, Host>,
    change: Option<Brightness>,
) -> Result<Vec<Display>> {
    let demo = lock(&host)?.stage != 0;
    tauri::async_runtime::spawn_blocking(move || displays(demo, change))
        .await
        .map_err(|_| "无法访问显示器。")?
}
#[tauri::command]
pub async fn system_idle(
    host: State<'_, Host>,
    change: Option<ScreenTimeoutEdit>,
) -> Result<Vec<Idle>> {
    let demo = lock(&host)?.stage != 0;
    tauri::async_runtime::spawn_blocking(move || idle(demo, change))
        .await
        .map_err(|_| "无法访问当前电源计划。")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ranges_and_rounding() {
        assert!(Reading::new(50, 50, 50).is_none());
        assert!(Reading::new(0, 101, 100).is_none());
        assert!(Reading::new(0, 0, 65536).is_none());
        let r = Reading::new(10, 110, 210).unwrap();
        assert_eq!((r.percent(), r.physical(75)), (50, 160));
        assert_eq!((r.physical(0), r.physical(100)), (10, 210));
        assert_eq!(Reading::new(0, 80, 100).unwrap().physical(0), 0);
        assert_eq!(Reading::new(0, 127, 255).unwrap().percent(), 50);
    }
    #[test]
    fn display_mock_read_apply_and_stale() {
        let before = displays(true, None).unwrap().remove(0);
        let edit = |p| {
            Some(Brightness {
                token: before.token.clone().unwrap(),
                percent: p,
            })
        };
        assert!(displays(true, edit(101)).is_err());
        assert!(
            displays(
                true,
                Some(Brightness {
                    token: "bad".to_owned(),
                    percent: 0
                })
            )
            .is_err()
        );
        let minimum = displays(true, edit(0)).unwrap().remove(0);
        assert_eq!(minimum.percent, Some(0));
        assert!(displays(true, edit(25)).is_err());
        let next = Brightness {
            token: minimum.token.unwrap(),
            percent: 81,
        };
        assert_eq!(displays(true, Some(next)).unwrap()[0].percent, Some(81));
        assert!(displays(true, edit(30)).is_err());
        assert_eq!(displays(true, None).unwrap()[0].percent, Some(81));
        assert!(
            serde_json::from_str::<Brightness>(
                r#"{"token":"0000000000000000","percent":55,"command":"run"}"#
            )
            .is_err()
        );
    }
    #[test]
    fn screen_timeout_mock_isolates_sources_and_rejects_stale() {
        let before = idle(true, None).unwrap();
        let edit = |supply, minutes| {
            Some(ScreenTimeoutEdit {
                token: before[0].token.clone(),
                supply,
                minutes,
            })
        };
        assert!(idle(true, edit(Supply::Battery, 30)).is_err());
        assert!(idle(true, edit(Supply::Ac, 1441)).is_err());
        let applied = idle(true, edit(Supply::Ac, 0)).unwrap();
        assert_eq!(applied[0].seconds, 0);
        assert_eq!(applied[1].seconds, before[1].seconds);
        assert!(idle(true, edit(Supply::Ac, 45)).is_err());
        assert_ne!(
            Idle::new("other-plan", Supply::Ac, 1800).token,
            before[0].token
        );
        assert!(
            serde_json::from_str::<ScreenTimeoutEdit>(
                r#"{"token":"0000000000000000","supply":"off","minutes":45}"#
            )
            .is_err()
        );
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "explicit local hardware detection; reads only"]
    fn host_readonly() {
        let screens = displays(false, None).expect("Could not read active display information");
        let plan = idle(false, None).expect("Could not read idle plan");
        assert!(plan.iter().any(|v| v.supply == Supply::Ac));
        for (i, d) in screens.iter().enumerate() {
            assert!(d.percent.is_none_or(|p| p <= 100));
            assert!(
                d.token.is_none() || screens[..i].iter().all(|other| other.token != d.token),
                "ambiguous target"
            );
        }
        println!(
            "screens={:?} plan={:?}",
            screens
                .iter()
                .map(|v| (v.name.as_str(), v.link, v.percent, v.note))
                .collect::<Vec<_>>(),
            plan.iter()
                .map(|v| (v.supply, v.seconds))
                .collect::<Vec<_>>()
        );
    }
}
