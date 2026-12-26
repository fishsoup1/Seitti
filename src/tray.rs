//! Windows System Tray resident host for unattended background scheduling (`docs/PRD.md` §4.3).

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tauri::{
    AppHandle, Manager,
    image::Image,
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

// Official Seitti Brand Kit v1 32x32 tray sprites (Seitti/windows/tray-{black,white}-32.png), decoded to raw RGBA.
const TRAY_ICON_SIZE: u32 = 32;
const TRAY_ICON_BLACK: &[u8] = include_bytes!("tray_assets/tray-black-32.rgba");
const TRAY_ICON_WHITE: &[u8] = include_bytes!("tray_assets/tray-white-32.rgba");
const _: () = assert!(TRAY_ICON_BLACK.len() == 32 * 32 * 4);
const _: () = assert!(TRAY_ICON_WHITE.len() == 32 * 32 * 4);

fn build_tray_icon(light_taskbar: bool) -> Image<'static> {
    let rgba = if light_taskbar { TRAY_ICON_BLACK } else { TRAY_ICON_WHITE };
    Image::new_owned(rgba.to_vec(), TRAY_ICON_SIZE, TRAY_ICON_SIZE)
}

#[cfg(windows)]
fn system_uses_light_tray() -> bool {
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_READ, REG_DWORD, RegCloseKey, RegOpenKeyExW, RegQueryValueExW,
    };
    let subkey = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect::<Vec<u16>>();
    let value = "SystemUsesLightTheme".encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let mut key: HKEY = std::ptr::null_mut();
    // Follow the Windows taskbar/tray setting, never the webview's forced light theme.
    let opened = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_READ, &mut key) };
    if opened != 0 {
        return true;
    }
    let mut kind = 0u32;
    let mut data = 0u32;
    let mut data_len = std::mem::size_of::<u32>() as u32;
    let queried = unsafe {
        RegQueryValueExW(
            key,
            value.as_ptr(),
            std::ptr::null(),
            &mut kind,
            (&mut data as *mut u32).cast::<u8>(),
            &mut data_len,
        )
    };
    unsafe { RegCloseKey(key) };
    if queried != 0 || kind != REG_DWORD || data_len != std::mem::size_of::<u32>() as u32 {
        return true;
    }
    data == 1
}

#[cfg(not(windows))]
fn system_uses_light_tray() -> bool {
    true
}

pub fn setup_system_tray(app: &AppHandle, force_quit: Arc<AtomicBool>) -> Result<(), String> {
    let show_item = MenuItemBuilder::with_id("tray_show", "显示 Seitti 工作台")
        .build(app)
        .map_err(|e| e.to_string())?;
    let toggle_sched = MenuItemBuilder::with_id("tray_toggle_sched", "暂停 / 恢复后台定时调度")
        .build(app)
        .map_err(|e| e.to_string())?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", "彻底退出 Seitti")
        .build(app)
        .map_err(|e| e.to_string())?;
    let menu = MenuBuilder::new(app)
        .items(&[&show_item, &toggle_sched, &quit_item])
        .build()
        .map_err(|e| e.to_string())?;

    let icon = build_tray_icon(system_uses_light_tray());

    let quit_flag = force_quit.clone();
    TrayIconBuilder::with_id("opensilk_tray")
        .icon(icon)
        .tooltip("Seitti 个人采集工作台（后台定时调度运行中）")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "tray_show" => {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            }
            "tray_toggle_sched" => {
                let next = !opensilk::scheduler::is_scheduler_paused();
                opensilk::scheduler::set_scheduler_paused(next);
            }
            "tray_quit" => {
                quit_flag.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                if let Some(win) = tray.app_handle().get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            }
        })
        .build(app)
        .map_err(|e| e.to_string())?;
    Ok(())
}
