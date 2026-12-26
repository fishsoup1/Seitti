use super::{
    Bounds, DEVTOOLS, FOCUS_KEY, FOCUS_MENU, FocusCommand, OPEN_LINK, Pane, STATE, TAB_COUNT,
    apply_appearance, clear_pick, frame_scripts, notify_focus, pane_for, web_address,
};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::{
    Win32::{
        Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::Gdi::*,
        UI::{
            Controls::{DRAWITEMSTRUCT, ODS_DISABLED, ODS_FOCUS, ODS_SELECTED},
            HiDpi::GetDpiForWindow,
            Input::KeyboardAndMouse::{EnableWindow, SetFocus},
            Shell::{DefSubclassProc, RemoveWindowSubclass},
            WindowsAndMessaging::*,
        },
    },
    core::{BOOL, HSTRING, Interface, PWSTR, w},
};

pub(super) struct ChromePalette {
    canvas: COLORREF, field: COLORREF, text: COLORREF, pressed: COLORREF, dim: COLORREF,
}
pub(super) fn chrome_palette(dark:bool)->ChromePalette{
    if dark {
        ChromePalette{canvas:COLORREF(0x00181818),field:COLORREF(0x002c2c2c),text:COLORREF(0x00e5e5e5),pressed:COLORREF(0x00474747),dim:COLORREF(0x00898989)}
    } else {
        ChromePalette{canvas:COLORREF(0x00f5f5f5),field:COLORREF(0x00ffffff),text:COLORREF(0x00232323),pressed:COLORREF(0x00dddddd),dim:COLORREF(0x006b6b6b)}
    }
}

// The parent can resize again before an async DOM layout update arrives. Clip
// its old right edge immediately; if stale coordinates are unusable, hide.
pub(super) fn local_rect(parent: HWND, b: Bounds, full:bool) -> Option<RECT> {
    let mut area = RECT::default();
    unsafe { GetClientRect(parent, &mut area).ok()? };
    let dpi = unsafe { GetDpiForWindow(parent) }.max(96) as i32;
    clipped_rect(area, b, dpi, full)
}

// Must match the 46px .fw2-vpick-header plus the 36px custom app titlebar
// above the page viewport (--titlebar-h in theme-colors.css). The child only
// accepts its original full-height layout or the trusted focus top below both.
pub(super) const FOCUS_TOP_CSS: i32 = 82;

pub(super) fn clipped_rect(area: RECT, b: Bounds, dpi: i32, focused: bool) -> Option<RECT> {
    let right = b.right.min(area.right);
    let bottom = b.bottom.min(area.bottom);
    // Undecorated mode still reserves the shell's 56–324 CSS pixel sidebar.
    let min_rail = (56 * dpi + 95) / 96;
    let max_rail = (324 * dpi + 95) / 96;
    // Frontend sends ceil(box.top * dpr) where box.top is 82 CSS px in focus
    // mode; accept the rounded device-pixel result (never the old 90px top,
    // which painted the WebView2 child over the 36px titlebar and toolbar).
    let min_focus_top = (FOCUS_TOP_CSS * dpi) / 96;
    let max_focus_top = (FOCUS_TOP_CSS * dpi + 95) / 96 + 1;
    let focus_top_ok = b.top == 0 || (min_focus_top..=max_focus_top).contains(&b.top);
    if (focused && (!focus_top_ok || !(min_rail..=max_rail).contains(&b.left)))
        || (!focused && b.left < area.right / 3)
        || b.top < 0
        || right.saturating_sub(b.left) < 267 * dpi / 96
        || bottom.saturating_sub(b.top) < 104 * dpi / 96
    {
        return None;
    }
    Some(RECT {
        left: b.left,
        top: b.top,
        right,
        bottom,
    })
}

pub(super) unsafe extern "system" fn parent_proc(
    parent: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    if msg == WM_NCDESTROY {
        let old = STATE.with(|slot| {
            let mut state = slot.borrow_mut();
            state.parent = HWND::default();
            state.seq = 0;
            state.focus_event=None;
            state.pane.take()
        });
        unsafe {
            let _ = RemoveWindowSubclass(parent, Some(parent_proc), id);
        }
        if let Some(pane) = old {
            pane.close();
        }
    }
    let response = unsafe { DefSubclassProc(parent, msg, w, l) };
    if matches!(msg, WM_SIZE | WM_MOVE | WM_DPICHANGED) {
        let pane = STATE.with(|slot| slot.borrow().pane.clone());
        if let Some(pane) = pane.filter(|pane| pane.parent == parent) {
            if msg == WM_MOVE {
                pane.notify_moved();
            } else {
                let _ = pane.refresh_position();
            }
        }
    }
    response
}

pub(super) unsafe extern "system" fn edit_proc(
    address: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    if msg == WM_KEYDOWN
        && (w.0 == 0x0d || w.0 == 0x7b)
        && let Ok(parent) = unsafe { GetParent(address) }
        && let Some(pane) = pane_for(parent)
    {
        if l.0 & (1 << 30) == 0 {
            if w.0 == 0x7b {
                let _ = unsafe { PostMessageW(Some(parent), DEVTOOLS, WPARAM(0), LPARAM(0)) };
            } else {
                pane.press(pane.go);
            }
        }
        return LRESULT(0);
    }
    if msg == WM_CHAR && w.0 == 0x0d {
        return LRESULT(0);
    }
    if msg == WM_NCDESTROY {
        unsafe {
            let _ = RemoveWindowSubclass(address, Some(edit_proc), id);
        }
    }
    unsafe { DefSubclassProc(address, msg, w, l) }
}

pub(super) unsafe extern "system" fn proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    let pane=pane_for(hwnd);
    let palette=chrome_palette(pane.as_ref().map_or(crate::WORKBENCH_THEME==tauri::Theme::Dark,|p|p.dark.get()));
    if msg == WM_ERASEBKGND {
        let dc = HDC(w.0 as _);
        let mut area = RECT::default();
        unsafe {
            let _ = GetClientRect(hwnd, &mut area);
            FillRect(dc, &area, brush(dc, palette.canvas));
        }
        return LRESULT(1);
    }
    if matches!(msg, WM_CTLCOLOREDIT | WM_CTLCOLORSTATIC) {
        let dc = HDC(w.0 as _);
        unsafe {
            SetTextColor(dc, palette.text);
            SetBkMode(dc, TRANSPARENT);
            return LRESULT(
                brush(
                    dc,
                    if msg == WM_CTLCOLOREDIT {
                        palette.field
                    } else {
                        palette.canvas
                    },
                )
                .0 as _,
            );
        }
    }
    if msg == WM_DRAWITEM && l.0 != 0 {
        let item = unsafe { &*(l.0 as *const DRAWITEMSTRUCT) };
        unsafe { draw_button(item,&palette) };
        return LRESULT(1);
    }
    if let Some(pane) = pane {
        match msg {
            WM_SIZE => {
                let _ = pane.layout();
                return LRESULT(0);
            }
            WM_MOVE => {
                pane.notify_moved();
                return LRESULT(0);
            }
            WM_COMMAND if w.0 >> 16 == 0 => {
                pane.press(HWND(l.0 as _));
                return LRESULT(0);
            }
            OPEN_LINK => {
                pane.open_link();
                return LRESULT(0);
            }
            FOCUS_MENU => {
                if unsafe{IsWindowVisible(hwnd).as_bool()}&&pane.pick_armed.get()!=Some(pane.pick_epoch.get()){pane.focus_menu();}
                return LRESULT(0);
            }
            FOCUS_KEY => {
                if unsafe{IsWindowVisible(hwnd).as_bool()}{
                    match w.0{
                        1=>notify_focus(FocusCommand::Single),2=>notify_focus(FocusCommand::Batch),
                        3=>notify_focus(FocusCommand::Preview),4=>pane.toggle_chrome(),
                        5=>notify_focus(FocusCommand::Return),6=>notify_focus(FocusCommand::Escape),
                        7=>notify_focus(FocusCommand::SelectAll),8=>notify_focus(FocusCommand::Undo),_=>{}
                    }
                }
                return LRESULT(0);
            }
            DEVTOOLS => {
                if unsafe { IsWindowVisible(hwnd).as_bool() } {
                    pane.press(pane.tools);
                }
                return LRESULT(0);
            }
            _ => {}
        }
    }
    unsafe { DefWindowProcW(hwnd, msg, w, l) }
}

unsafe fn brush(dc: HDC, color: COLORREF) -> HBRUSH {
    unsafe {
        SetDCBrushColor(dc, color);
        HBRUSH(GetStockObject(DC_BRUSH).0)
    }
}

unsafe fn draw_button(item: &DRAWITEMSTRUCT,palette:&ChromePalette) {
    let mut area = item.rcItem;
    let state = item.itemState;
    let pressed = (state.0 & ODS_SELECTED.0) != 0;
    let disabled = (state.0 & ODS_DISABLED.0) != 0;
    let focused = (state.0 & ODS_FOCUS.0) != 0;
    let mut title = [0u16; 40];
    unsafe {
        let count = GetWindowTextW(item.hwndItem, &mut title) as usize;
        let dc = item.hDC;
        FillRect(
            dc,
            &area,
            brush(dc, if pressed { palette.pressed } else { palette.field }),
        );
        SetTextColor(dc, if disabled { palette.dim } else { palette.text });
        SetBkMode(dc, TRANSPARENT);
        DrawTextW(
            dc,
            &mut title[..count],
            &mut area,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
        );
        if focused {
            area.left += 2;
            area.top += 2;
            area.right -= 2;
            area.bottom -= 2;
            let _ = DrawFocusRect(dc, &area);
        }
    }
}

impl Pane {
    pub(super) fn set_appearance(&self,dark:bool)->Result<()>{
        if self.dark.get()==dark {return Ok(());}
        let current=self.browser.borrow().clone();
        let tabs=self.parked.borrow().clone();
        for (ctrl,web) in current.into_iter().chain(tabs.into_iter().flatten()) {
            let profile=unsafe {web.cast::<ICoreWebView2_13>()?.Profile()?};
            apply_appearance(&ctrl,&profile,dark)?;
        }
        self.dark.set(dark);
        unsafe {let _=RedrawWindow(Some(self.host.0),None,None,RDW_INVALIDATE|RDW_ERASE|RDW_ALLCHILDREN);}
        Ok(())
    }

    pub(super) fn controls(&self) -> [HWND; 5] {
        [self.back, self.reload, self.address, self.go, self.tools]
    }

    pub(super) fn set_full(&self,full:bool){
        if self.full.replace(full)!=full{self.focus_chrome.set(false);}
    }

    pub(super) fn toggle_chrome(&self){
        self.focus_chrome.set(!self.focus_chrome.get());
        let _=self.layout();
    }

    pub(super) fn focus_menu(&self){
        unsafe{
            let Ok(menu)=CreatePopupMenu() else{return};
            let entries=[
                (2,w!("打开网页点选操作台\tCtrl+Shift+2")),(1,w!("只点选单项\tCtrl+Shift+1")),
                (4,if self.focus_chrome.get(){w!("隐藏地址栏与标签\tF4")}else{w!("显示地址栏与标签\tF4")}),
                (5,w!("返回网址"))
            ];
            for (id,title) in entries{
                if !self.full.get()&&matches!(id,4|5){continue}
                let disabled=matches!(id,3|7|8)&&self.pick_armed.get()!=Some(self.pick_epoch.get());
                let _=AppendMenuW(menu,MF_STRING|if disabled{MF_GRAYED}else{MENU_ITEM_FLAGS(0)},id,title);
            }
            let mut pos=POINT::default();
            if GetCursorPos(&mut pos).is_ok(){
                let command=TrackPopupMenu(menu,TPM_RETURNCMD|TPM_NONOTIFY|TPM_RIGHTBUTTON,pos.x,pos.y,None,self.host.0,None).0;
                if command>0{let _=PostMessageW(Some(self.host.0),FOCUS_KEY,WPARAM(command as usize),LPARAM(0));}
            }
            let _=DestroyMenu(menu);
        }
    }

    pub(super) fn place(&self, area: Option<Bounds>) -> Result<()> {
        if area.is_none() {
            self.initial_address.borrow_mut().take();
            self.pick_epoch.set(self.pick_epoch.get().wrapping_add(1));
            if let Some((_, web)) = self.browser.borrow().as_ref() {clear_pick(web,&frame_scripts(self,web));}
        }
        self.desired.set(area);
        self.refresh_position()
    }

    pub(super) fn refresh_position(&self) -> Result<()> {
        if self.closed.get() {
            return Ok(());
        }
        let position = self.desired.get().and_then(|b| local_rect(self.parent, b, self.full.get()));
        let browser = self.browser.borrow().clone();
        unsafe {
            if let Some(r) = position.filter(|_| !IsIconic(self.parent).as_bool()) {
                SetWindowPos(
                    self.host.0,
                    Some(HWND_TOP),
                    r.left,
                    r.top,
                    r.right - r.left,
                    r.bottom - r.top,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                )?;
                self.layout()?;
                if let Some((ctrl, web)) = browser {
                    web.Settings()?.SetAreDefaultContextMenusEnabled(self.full.get())?;
                    ctrl.SetIsVisible(true)?;
                }
            } else {
                // Hide before invoking COM, including if focus was in the child.
                let _ = ShowWindow(self.host.0, SW_HIDE);
                if let Some((ctrl, _)) = browser {
                    ctrl.SetIsVisible(false)?;
                }
            }
        }
        Ok(())
    }

    pub(super) fn layout(&self) -> windows::core::Result<()> {
        unsafe {
            let dpi = GetDpiForWindow(self.host.0).max(96) as i32;
            let px = |n: i32| n * dpi / 96;
            let mut area = RECT::default();
            GetClientRect(self.host.0, &mut area)?;
            let width = area.right;
            if width < px(267) {
                return Ok(());
            }
            let decorated=!self.full.get()||self.focus_chrome.get();
            for child in self.controls(){
                let _=ShowWindow(child,if decorated{SW_SHOWNOACTIVATE}else{SW_HIDE});
            }
            if self.full.get(){let _=ShowWindow(self.status,SW_HIDE);}
            let move_to = |h, x, w| MoveWindow(h, x, px(7), w, px(28), true);
            move_to(self.back, px(8), px(44))?;
            move_to(self.reload, px(57), px(44))?;
            move_to(self.address, px(106), (width - px(248)).max(1))?;
            move_to(self.go, width - px(137), px(43))?;
            move_to(self.tools, width - px(89), px(81))?;
            let visible_tabs = decorated&&(self.active.get()!=0 || self.parked.borrow().iter().any(Option::is_some));
            let close_width=px(68);
            let tw=((width-px(16)-close_width)/TAB_COUNT as i32).max(1);
            let parked=self.parked.borrow();
            for (i, tab) in self.tabs.iter().copied().enumerate() {
                let exists=i==self.active.get()||parked[i].is_some();
                let caption=if i==0 {if i==self.active.get(){"● 原页"}else{"原页"}.into()} else {format!("{}标签 {}",if i==self.active.get(){"● "}else{""},i+1)};
                SetWindowTextW(tab,&HSTRING::from(caption))?;
                MoveWindow(tab,px(8)+i as i32*tw,px(42),tw-px(2),px(26),true)?;
                let _=ShowWindow(tab,if visible_tabs&&exists {SW_SHOWNOACTIVATE}else{SW_HIDE});
            }
            drop(parked);
            MoveWindow(self.close_tab,width-close_width-px(8),px(42),close_width,px(26),true)?;
            let _=ShowWindow(self.close_tab,if visible_tabs&&self.active.get()!=0 {SW_SHOWNOACTIVATE}else{SW_HIDE});
            area.top = px(if !decorated {0}else if visible_tabs {75}else{43}).min(area.bottom);
            MoveWindow(self.status, px(12), px(61), width - px(24), px(64), true)?;
            let browser = self.browser.borrow().clone();
            if let Some((ctrl, _)) = browser {
                ctrl.SetBounds(area)?;
            }
        }
        Ok(())
    }

    pub(super) fn notify_moved(&self) {
        let browser = self.browser.borrow().clone();
        if let Some((ctrl, _)) = browser {
            let _ = unsafe { ctrl.NotifyParentWindowPositionChanged() };
        }
    }

    pub(super) fn fail(&self, error: Error) {
        if self.closed.get() {
            return;
        }
        let text = match error {
            Error::CallbackError(text) => text,
            _ => "Edge WebView2 未能启动。请关闭网页标签再试。".into(),
        };
        let browser = self.browser.borrow_mut().take();
        if let Some((ctrl, _)) = browser {
            let _ = unsafe { ctrl.Close() };
        }
        unsafe {
            for child in self.controls() {
                let _ = EnableWindow(child, false);
            }
            let _ = SetWindowTextW(self.status, &HSTRING::from(text));
            if self.full.get(){notify_focus(FocusCommand::Return);}
            else{let _ = ShowWindow(self.status, SW_SHOWNOACTIVATE);}
        }
    }

    pub(super) fn active_is(&self, web:&ICoreWebView2)->bool {
        self.browser.borrow().as_ref().is_some_and(|(_, current)|current==web)
    }

    pub(super) fn select_tab(&self, index:usize) -> Result<()> {
        let old_index=self.active.get();
        if old_index==index { return Ok(()); }
        let Some(next)=self.parked.borrow_mut()[index].take() else {return Ok(())};
        let old=self.browser.borrow_mut().replace(next.clone());
        self.active.set(index);
        self.pick_epoch.set(self.pick_epoch.get().wrapping_add(1));
        if let Some((ctrl,web))=old {
            clear_pick(&web,&frame_scripts(self,&web));
            let _=unsafe { ctrl.SetIsVisible(false) };
            self.parked.borrow_mut()[old_index]=Some((ctrl,web));
        }
        let mut raw=PWSTR::null();
        unsafe {
            next.1.Source(&mut raw)?;
            let value=web_address(&take_pwstr(raw));
            SetWindowTextW(self.address,&HSTRING::from(value.as_ref().map_or("",|u|u.as_str())))?;
        }
        self.refresh_position()
    }

    pub(super) fn press(&self, button: HWND) {
        if let Some(index)=self.tabs.iter().position(|b|*b==button) {
            let _=self.select_tab(index);return;
        }
        if button==self.close_tab {
            let at=self.active.get();
            if at!=0 {let _=self.select_tab(0);if self.active.get()==0 && let Some((ctrl,_))=self.parked.borrow_mut()[at].take(){let _=unsafe{ctrl.Close()};}}
            let _=self.refresh_position();return;
        }
        let state = self.browser.borrow().clone();
        let Some((_, web)) = state else {
            return;
        };
        let op = (|| -> windows::core::Result<()> {
            unsafe {
                if button == self.tools {
                    web.OpenDevToolsWindow()
                } else if button == self.reload {
                    web.Reload()
                } else if button == self.back {
                    let mut can = BOOL::default();
                    web.CanGoBack(&mut can)?;
                    if can.as_bool() {
                        web.GoBack()?;
                    }
                    Ok(())
                } else if button == self.go {
                    let mut chars = [0u16; 8194];
                    let len = GetWindowTextW(self.address, &mut chars) as usize;
                    let text = String::from_utf16_lossy(&chars[..len]);
                    if let Some(url) = web_address(text.trim()) {
                        web.Navigate(&HSTRING::from(url.as_str()))
                    } else {
                        MessageBoxW(
                            Some(self.parent),
                            w!("请输入完整的 http:// 或 https:// 网址，不能包含账号和密码。"),
                            w!("请检查网址"),
                            MB_ICONINFORMATION,
                        );
                        let _ = SetFocus(Some(self.address));
                        Ok(())
                    }
                } else {
                    Ok(())
                }
            }
        })();
        if op.is_err() {
            unsafe {
                MessageBoxW(
                    Some(self.parent),
                    w!("操作失败。请检查网址或 WebView2 设置。"),
                    w!("网页实验室"),
                    MB_ICONERROR,
                );
            }
        }
    }
}
