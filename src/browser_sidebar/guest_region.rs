//! Scoped window-region cutout for the dedicated `WRY_WEBVIEW` child owned by the active tab.
//!
//! The DOM overlay never chooses a window handle. The trusted main-thread host resolves the
//! active tab's WebView2 controller, obtains its dedicated container through `ParentWindow`, and
//! verifies that exact child against the live Tauri parent before any region call. Geometry is
//! bounded logical guest-local pixels converted from the child's own physical client rectangle.

pub(super) const GUEST_CLASS: &str = "WRY_WEBVIEW";
pub(super) const MIN_VISIBLE_AREA: i64 = 4096;
const MAX_CLIENT_EDGE: i32 = 65535;
// Win32 CombineRgn returns: 0 ERROR, 1 NULLREGION, 2 SIMPLEREGION, 3 COMPLEXREGION.
const RGN_NULL_RESULT: i32 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Size {
    pub(super) width: i32,
    pub(super) height: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct HolePx {
    pub(super) left: i32,
    pub(super) top: i32,
    pub(super) right: i32,
    pub(super) bottom: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ChildReject {
    Null,
    ParentMismatch,
    NotWindow,
    WrongParent,
    WrongProcess,
    WrongClass,
    EmptyClient,
    OversizedClient,
}

impl ChildReject {
    pub(super) const fn reason(self) -> &'static str {
        match self {
            Self::Null => "句柄为空",
            Self::ParentMismatch => "容器与宿主相同",
            Self::NotWindow => "不是有效窗口",
            Self::WrongParent => "父窗口不匹配",
            Self::WrongProcess => "进程不匹配",
            Self::WrongClass => "窗口类不匹配",
            Self::EmptyClient => "客户区为空",
            Self::OversizedClient => "客户区超出上限",
        }
    }
}

/// Minimal live window probe. The production implementation calls only the read-only Win32
/// queries below; tests supply a fake so handle rules stay deterministic offline.
pub(super) trait ChildProbe {
    fn is_window(&mut self, hwnd: usize) -> bool;
    fn parent(&mut self, hwnd: usize) -> usize;
    fn process_id(&mut self, hwnd: usize) -> u32;
    fn class_name(&mut self, hwnd: usize) -> Option<String>;
    fn client_size(&mut self, hwnd: usize) -> Option<(i32, i32)>;
    fn current_process_id(&mut self) -> u32;
}

/// Verifies the exact WRY child obtained from the active tab's controller `ParentWindow`.
/// Never accepts a guessed, enumerated or parent handle.
pub(super) fn verify_child(
    probe: &mut impl ChildProbe,
    parent: usize,
    child: usize,
) -> Result<Size, ChildReject> {
    if parent == 0 || child == 0 {
        return Err(ChildReject::Null);
    }
    if child == parent {
        return Err(ChildReject::ParentMismatch);
    }
    if !probe.is_window(child) {
        return Err(ChildReject::NotWindow);
    }
    if probe.parent(child) != parent {
        return Err(ChildReject::WrongParent);
    }
    let own_pid = probe.current_process_id();
    if own_pid == 0 || probe.process_id(child) != own_pid {
        return Err(ChildReject::WrongProcess);
    }
    if probe.class_name(child).as_deref() != Some(GUEST_CLASS) {
        return Err(ChildReject::WrongClass);
    }
    let (width, height) = probe.client_size(child).ok_or(ChildReject::EmptyClient)?;
    if width <= 0 || height <= 0 {
        return Err(ChildReject::EmptyClient);
    }
    if width > MAX_CLIENT_EDGE || height > MAX_CLIENT_EDGE {
        return Err(ChildReject::OversizedClient);
    }
    Ok(Size { width, height })
}

/// Logical guest-local hole validation. The hole is one bounded rectangle strictly inside the
/// visible guest canvas and must leave a meaningful real area uncovered so the page stays useful.
pub(super) fn validate_logical_hole(
    guest_w: i32,
    guest_h: i32,
    hole: [i32; 4],
) -> Result<(), &'static str> {
    if !(1..=32000).contains(&guest_w) || !(1..=32000).contains(&guest_h) {
        return Err("invalid guest bounds");
    }
    let gw = i64::from(guest_w);
    let gh = i64::from(guest_h);
    let [x, y, w, h] = hole.map(i64::from);
    if x < 0 || y < 0 || w <= 0 || h <= 0 {
        return Err("hole outside guest");
    }
    let right = x.checked_add(w).ok_or("hole overflow")?;
    let bottom = y.checked_add(h).ok_or("hole overflow")?;
    if right > gw || bottom > gh {
        return Err("hole outside guest");
    }
    let total = gw * gh;
    let visible = total - w * h;
    if visible < MIN_VISIBLE_AREA || visible * 5 < total {
        return Err("no unobscured area");
    }
    Ok(())
}

/// Converts the logical guest-local hole using the guest container's own live physical client
/// bounds. Rounding only tightens the hole: `ceil` on the near edges and `floor` on the far edges.
pub(super) fn physical_hole(
    client: Size,
    guest_w: i32,
    guest_h: i32,
    hole: [i32; 4],
) -> Result<HolePx, &'static str> {
    validate_logical_hole(guest_w, guest_h, hole)?;
    if client.width <= 0
        || client.height <= 0
        || client.width > MAX_CLIENT_EDGE
        || client.height > MAX_CLIENT_EDGE
    {
        return Err("invalid client bounds");
    }
    let cw = i64::from(client.width);
    let ch = i64::from(client.height);
    let gw = i64::from(guest_w);
    let gh = i64::from(guest_h);
    let [x, y, w, h] = hole.map(i64::from);
    let left = (x * cw + gw - 1) / gw;
    let top = (y * ch + gh - 1) / gh;
    let right = ((x + w) * cw) / gw;
    let bottom = ((y + h) * ch) / gh;
    if left < 0 || top < 0 || right > cw || bottom > ch || right <= left || bottom <= top {
        return Err("empty physical hole");
    }
    let hole_w = right - left;
    let hole_h = bottom - top;
    let total = cw * ch;
    let visible = total - hole_w * hole_h;
    if visible < 1024 || visible * 5 < total {
        return Err("no physical unobscured area");
    }
    Ok(HolePx {
        left: left as i32,
        top: top as i32,
        right: right as i32,
        bottom: bottom as i32,
    })
}

pub(super) trait RegionBackend {
    type Window: Copy;
    type Region: Copy;
    fn create_rect_region(&mut self, left: i32, top: i32, right: i32, bottom: i32)
        -> Option<Self::Region>;
    fn combine_diff(&mut self, dest: Self::Region, base: Self::Region, cut: Self::Region) -> i32;
    fn set_window_region(
        &mut self,
        window: Self::Window,
        region: Option<Self::Region>,
        redraw: bool,
    ) -> bool;
    fn delete_region(&mut self, region: Self::Region);
}

/// Creates the original full rectangle minus one hole and applies it to the verified guest child.
/// `SetWindowRgn` takes ownership only when it returns success; every other region handle,
/// including both temporary ones on failure, is deleted exactly once.
pub(super) fn apply_cutout<B: RegionBackend>(
    backend: &mut B,
    window: B::Window,
    client: Size,
    hole: HolePx,
) -> Result<(), &'static str> {
    if hole.left < 0
        || hole.top < 0
        || hole.right > client.width
        || hole.bottom > client.height
        || hole.right <= hole.left
        || hole.bottom <= hole.top
    {
        return Err("hole outside client");
    }
    let outer = backend
        .create_rect_region(0, 0, client.width, client.height)
        .ok_or("cannot create outer region")?;
    let inner = match backend.create_rect_region(hole.left, hole.top, hole.right, hole.bottom) {
        Some(region) => region,
        None => {
            backend.delete_region(outer);
            return Err("cannot create hole region");
        }
    };
    let combined = backend.combine_diff(outer, outer, inner);
    backend.delete_region(inner);
    if combined <= RGN_NULL_RESULT {
        backend.delete_region(outer);
        return Err("cannot cut hole region");
    }
    if !backend.set_window_region(window, Some(outer), true) {
        backend.delete_region(outer);
        return Err("cannot apply window region");
    }
    // Success: the system owns `outer`; it must never be deleted here.
    Ok(())
}

/// Restores the default full window rectangle (`hRgn == NULL`).
pub(super) fn clear_region<B: RegionBackend>(
    backend: &mut B,
    window: B::Window,
) -> Result<(), &'static str> {
    if backend.set_window_region(window, None, true) {
        Ok(())
    } else {
        Err("cannot restore window region")
    }
}

#[cfg(windows)]
pub(super) mod win32 {
    use std::ffi::c_void;

    const RGN_DIFF: i32 = 4;

    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn IsWindow(hwnd: *mut c_void) -> i32;
        fn GetParent(hwnd: *mut c_void) -> *mut c_void;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, pid: *mut u32) -> u32;
        fn GetClassNameW(hwnd: *mut c_void, name: *mut u16, max_count: i32) -> i32;
        fn GetClientRect(hwnd: *mut c_void, rect: *mut Rect) -> i32;
        fn SetWindowRgn(hwnd: *mut c_void, rgn: *mut c_void, redraw: i32) -> i32;
    }

    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn CreateRectRgn(left: i32, top: i32, right: i32, bottom: i32) -> *mut c_void;
        fn CombineRgn(dest: *mut c_void, base: *mut c_void, cut: *mut c_void, mode: i32) -> i32;
        fn DeleteObject(object: *mut c_void) -> i32;
    }

    pub(super) struct WinProbe;

    impl super::ChildProbe for WinProbe {
        fn is_window(&mut self, hwnd: usize) -> bool {
            !hwnd_checked(hwnd).is_null() && unsafe { IsWindow(hwnd_checked(hwnd)) != 0 }
        }

        fn parent(&mut self, hwnd: usize) -> usize {
            unsafe { GetParent(hwnd_checked(hwnd)) as usize }
        }

        fn process_id(&mut self, hwnd: usize) -> u32 {
            let mut pid = 0u32;
            unsafe {
                GetWindowThreadProcessId(hwnd_checked(hwnd), &mut pid);
            }
            pid
        }

        fn class_name(&mut self, hwnd: usize) -> Option<String> {
            let mut buffer = [0u16; 64];
            let len = unsafe {
                GetClassNameW(
                    hwnd_checked(hwnd),
                    buffer.as_mut_ptr(),
                    buffer.len() as i32,
                )
            };
            if len <= 0 || len as usize >= buffer.len() {
                return None;
            }
            String::from_utf16(&buffer[..len as usize]).ok()
        }

        fn client_size(&mut self, hwnd: usize) -> Option<(i32, i32)> {
            let mut rect = Rect {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            if unsafe { GetClientRect(hwnd_checked(hwnd), &mut rect) } == 0 {
                return None;
            }
            Some((rect.right - rect.left, rect.bottom - rect.top))
        }

        fn current_process_id(&mut self) -> u32 {
            std::process::id()
        }
    }

    fn hwnd_checked(raw: usize) -> *mut c_void {
        raw as *mut c_void
    }

    pub(crate) struct WinRegionBackend;

    impl super::RegionBackend for WinRegionBackend {
        type Window = *mut c_void;
        type Region = *mut c_void;

        fn create_rect_region(
            &mut self,
            left: i32,
            top: i32,
            right: i32,
            bottom: i32,
        ) -> Option<Self::Region> {
            let region = unsafe { CreateRectRgn(left, top, right, bottom) };
            if region.is_null() { None } else { Some(region) }
        }

        fn combine_diff(&mut self, dest: Self::Region, base: Self::Region, cut: Self::Region) -> i32 {
            unsafe { CombineRgn(dest, base, cut, RGN_DIFF) }
        }

        fn set_window_region(
            &mut self,
            window: Self::Window,
            region: Option<Self::Region>,
            redraw: bool,
        ) -> bool {
            let region = region.unwrap_or(std::ptr::null_mut());
            unsafe { SetWindowRgn(window, region, i32::from(redraw)) != 0 }
        }

        fn delete_region(&mut self, region: Self::Region) {
            unsafe {
                DeleteObject(region);
            }
        }
    }

    pub(crate) struct GuestClip {
        pub(crate) child: *mut c_void,
        pub(crate) client: super::Size,
    }

    /// Resolves the active tab's exact controller and its dedicated `WRY_WEBVIEW` child, then
    /// verifies every required live property before the caller may touch its window region.
    pub(crate) fn verify_active_guest(
        window: &tauri::WebviewWindow,
        web: &wry::WebView,
    ) -> Result<GuestClip, String> {
        use windows::Win32::Foundation::HWND;
        use wry::WebViewExtWindows;

        let parent = window
            .hwnd()
            .map_err(|_| "无法确认工作台窗口句柄。".to_owned())?;
        if parent.0.is_null() {
            return Err("无法确认工作台窗口句柄。".to_owned());
        }
        let controller = web.controller();
        let mut child = HWND::default();
        unsafe { controller.ParentWindow(&mut child) }
            .map_err(|_| "无法确认当前标签的隔离浏览容器。".to_owned())?;
        let mut probe = WinProbe;
        let client = super::verify_child(&mut probe, parent.0 as usize, child.0 as usize)
            .map_err(|reject| {
                format!("当前标签的隔离浏览容器校验失败（{}）。", reject.reason())
            })?;
        Ok(GuestClip {
            child: child.0,
            client,
        })
    }
}

#[cfg(windows)]
pub(super) use win32::{verify_active_guest, WinRegionBackend};

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone)]
    struct FakeProbe {
        is_window: bool,
        parent: usize,
        pid: u32,
        own_pid: u32,
        class_name: Option<String>,
        client: Option<(i32, i32)>,
    }

    impl FakeProbe {
        fn valid(parent: usize, child: usize) -> Self {
            let _ = child;
            Self {
                is_window: true,
                parent,
                pid: 42,
                own_pid: 42,
                class_name: Some(GUEST_CLASS.to_owned()),
                client: Some((790, 377)),
            }
        }
    }

    impl ChildProbe for FakeProbe {
        fn is_window(&mut self, _hwnd: usize) -> bool {
            self.is_window
        }
        fn parent(&mut self, _hwnd: usize) -> usize {
            self.parent
        }
        fn process_id(&mut self, _hwnd: usize) -> u32 {
            self.pid
        }
        fn class_name(&mut self, _hwnd: usize) -> Option<String> {
            self.class_name.clone()
        }
        fn client_size(&mut self, _hwnd: usize) -> Option<(i32, i32)> {
            self.client
        }
        fn current_process_id(&mut self) -> u32 {
            self.own_pid
        }
    }

    #[test]
    fn child_verification_accepts_only_exact_live_wry_child() {
        let parent = 0x1000usize;
        let child = 0x2000usize;
        let mut ok = FakeProbe::valid(parent, child);
        assert_eq!(verify_child(&mut ok, parent, child), Ok(Size { width: 790, height: 377 }));

        assert_eq!(verify_child(&mut ok, 0, child), Err(ChildReject::Null));
        assert_eq!(verify_child(&mut ok, parent, 0), Err(ChildReject::Null));
        assert_eq!(verify_child(&mut ok, parent, parent), Err(ChildReject::ParentMismatch));

        let mut missing = FakeProbe::valid(parent, child);
        missing.is_window = false;
        assert_eq!(verify_child(&mut missing, parent, child), Err(ChildReject::NotWindow));

        let mut detached = FakeProbe::valid(parent, child);
        detached.parent = 0x3000;
        assert_eq!(verify_child(&mut detached, parent, child), Err(ChildReject::WrongParent));

        let mut other_process = FakeProbe::valid(parent, child);
        other_process.pid = 7;
        assert_eq!(verify_child(&mut other_process, parent, child), Err(ChildReject::WrongProcess));

        for wrong_class in [Some("Chrome_WidgetWin_0".to_owned()), Some("WRY_WEBVIEW ".to_owned()), None] {
            let mut wrong = FakeProbe::valid(parent, child);
            wrong.class_name = wrong_class;
            assert_eq!(verify_child(&mut wrong, parent, child), Err(ChildReject::WrongClass));
        }

        let mut empty = FakeProbe::valid(parent, child);
        empty.client = Some((0, 10));
        assert_eq!(verify_child(&mut empty, parent, child), Err(ChildReject::EmptyClient));
        empty.client = Some((-1, 10));
        assert_eq!(verify_child(&mut empty, parent, child), Err(ChildReject::EmptyClient));
        empty.client = None;
        assert_eq!(verify_child(&mut empty, parent, child), Err(ChildReject::EmptyClient));
        empty.client = Some((MAX_CLIENT_EDGE + 1, 10));
        assert_eq!(verify_child(&mut empty, parent, child), Err(ChildReject::OversizedClient));
    }

    #[test]
    fn logical_hole_stays_bounded_inside_guest_and_leaves_visible_area() {
        // 790x377 guest with the 240px right menu leaving the left page strip visible.
        assert_eq!(validate_logical_hole(790, 377, [549, 0, 240, 360]), Ok(()));
        // 333x635 narrow pane: 240px menu anchored to the right edge, 91px of page remains.
        assert_eq!(validate_logical_hole(333, 542, [91, 0, 240, 350]), Ok(()));

        for bad in [
            [-1, 0, 100, 100],
            [0, 0, 0, 100],
            [0, 0, 100, 0],
            [0, 0, 800, 100],
            [0, 0, 100, 400],
            [i32::MAX, 0, 2, 2],
            [0, 0, 790, 377], // covers the entire guest: no unobscured page
        ] {
            assert!(validate_logical_hole(790, 377, bad).is_err(), "{bad:?}");
        }
        // Huge subpanel: 21% visible is still accepted, 19% is rejected.
        assert!(validate_logical_hole(1000, 1000, [0, 0, 790, 1000]).is_ok());
        assert!(validate_logical_hole(1000, 1000, [0, 0, 810, 1000]).is_err());
        // Tiny guest with enough area ratio but below the absolute 4096px floor is rejected.
        assert!(validate_logical_hole(80, 64, [0, 0, 40, 30]).is_err());
    }

    #[test]
    fn physical_conversion_uses_guest_client_bounds_without_enlarging_hole() {
        let client = Size { width: 1580, height: 754 };
        let hole = physical_hole(client, 790, 377, [549, 0, 240, 360]).unwrap();
        assert_eq!(hole, HolePx { left: 1098, top: 0, right: 1578, bottom: 720 });

        // Fractional scaling shrinks the hole inward (ceil near edge, floor far edge).
        let scaled = physical_hole(Size { width: 1000, height: 500 }, 790, 377, [549, 0, 240, 360]).unwrap();
        assert_eq!(scaled.left, 695); // ceil(694.936...)
        assert_eq!(scaled.right, 998); // floor(998.734...)
        assert_eq!(scaled.top, 0);
        assert_eq!(scaled.bottom, 477); // floor(477.453...)

        assert!(physical_hole(Size { width: 0, height: 10 }, 790, 377, [0, 0, 10, 10]).is_err());
        assert!(physical_hole(Size { width: 70000, height: 10 }, 790, 377, [0, 0, 10, 10]).is_err());
        // A sub-pixel hole that rounds away completely fails closed.
        assert!(physical_hole(Size { width: 10, height: 10 }, 790, 377, [1, 0, 1, 100]).is_err());
        // Invalid logical input is rejected before conversion.
        assert!(physical_hole(client, 790, 377, [0, 0, 790, 377]).is_err());
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Rgn {
        Outer,
        Inner,
    }

    struct FakeRegionBackend {
        next_outer_ok: bool,
        next_inner_ok: bool,
        combine_result: i32,
        set_result: bool,
        live: Vec<Rgn>,
        created: usize,
        deleted: Vec<Rgn>,
        last_set: Option<Option<Rgn>>,
        transferred: Vec<Rgn>,
    }

    impl FakeRegionBackend {
        fn new() -> Self {
            Self {
                next_outer_ok: true,
                next_inner_ok: true,
                combine_result: 3, // COMPLEXREGION
                set_result: true,
                live: Vec::new(),
                created: 0,
                deleted: Vec::new(),
                last_set: None,
                transferred: Vec::new(),
            }
        }
    }

    impl RegionBackend for FakeRegionBackend {
        type Window = usize;
        type Region = Rgn;

        fn create_rect_region(
            &mut self,
            _left: i32,
            _top: i32,
            _right: i32,
            _bottom: i32,
        ) -> Option<Self::Region> {
            let region = if self.created % 2 == 0 { Rgn::Outer } else { Rgn::Inner };
            let ok = if matches!(region, Rgn::Outer) {
                self.next_outer_ok
            } else {
                self.next_inner_ok
            };
            self.created += 1;
            if ok {
                self.live.push(region);
                Some(region)
            } else {
                None
            }
        }

        fn combine_diff(&mut self, _dest: Rgn, _base: Rgn, _cut: Rgn) -> i32 {
            self.combine_result
        }

        fn set_window_region(
            &mut self,
            _window: usize,
            region: Option<Rgn>,
            _redraw: bool,
        ) -> bool {
            self.last_set = Some(region.clone());
            if self.set_result {
                if let Some(handle) = region {
                    // Ownership moved into the system.
                    if let Some(pos) = self.live.iter().position(|r| r == &handle) {
                        self.live.remove(pos);
                    }
                    self.transferred.push(handle);
                }
                true
            } else {
                false
            }
        }

        fn delete_region(&mut self, region: Rgn) {
            if let Some(pos) = self.live.iter().position(|r| r == &region) {
                self.live.remove(pos);
            }
            self.deleted.push(region);
        }
    }

    #[test]
    fn cutout_applies_one_hole_and_transfers_only_outer_region_ownership() {
        let mut backend = FakeRegionBackend::new();
        let client = Size { width: 1580, height: 754 };
        let hole = HolePx { left: 1098, top: 0, right: 1578, bottom: 720 };
        assert_eq!(apply_cutout(&mut backend, 99, client, hole), Ok(()));
        assert_eq!(backend.created, 2);
        assert_eq!(backend.deleted, vec![Rgn::Inner], "only temporary hole is freed");
        assert_eq!(backend.transferred, vec![Rgn::Outer], "successful SetWindowRgn owns outer");
        assert!(backend.live.is_empty());
        assert_eq!(backend.last_set, Some(Some(Rgn::Outer)));
    }

    #[test]
    fn region_failures_free_every_temporary_handle_without_leaks() {
        // Failed SetWindowRgn: caller still owns outer, so both regions must be deleted.
        let mut set_fail = FakeRegionBackend::new();
        set_fail.set_result = false;
        let client = Size { width: 790, height: 377 };
        let hole = HolePx { left: 549, top: 0, right: 789, bottom: 360 };
        assert!(apply_cutout(&mut set_fail, 7, client, hole).is_err());
        assert!(set_fail.live.is_empty());
        assert!(set_fail.transferred.is_empty());
        assert_eq!(set_fail.deleted.len(), 2);

        // Combine produced ERROR/NULLREGION: both regions are deleted and SetWindowRgn is never called.
        let mut combine_fail = FakeRegionBackend::new();
        combine_fail.combine_result = RGN_NULL_RESULT;
        assert!(apply_cutout(&mut combine_fail, 7, client, hole).is_err());
        assert!(combine_fail.live.is_empty());
        assert_eq!(combine_fail.last_set, None);
        assert_eq!(combine_fail.deleted.len(), 2);

        // Inner region creation failed: outer is cleaned up immediately.
        let mut inner_fail = FakeRegionBackend::new();
        inner_fail.next_inner_ok = false;
        assert!(apply_cutout(&mut inner_fail, 7, client, hole).is_err());
        assert!(inner_fail.live.is_empty());
        assert!(inner_fail.deleted.contains(&Rgn::Outer));
        assert_eq!(inner_fail.last_set, None);

        // Outer creation failed: no handles exist and no region call is made.
        let mut outer_fail = FakeRegionBackend::new();
        outer_fail.next_outer_ok = false;
        assert!(apply_cutout(&mut outer_fail, 7, client, hole).is_err());
        assert!(outer_fail.live.is_empty());
        assert!(outer_fail.deleted.is_empty());
        assert_eq!(outer_fail.last_set, None);
    }

    #[test]
    fn cutout_source_uses_only_scoped_queries_and_region_apis() {
        let src = include_str!("guest_region.rs");
        let production = src.split("#[cfg(test)]").next().unwrap_or(src);
        for required in [
            "ParentWindow",
            "WRY_WEBVIEW",
            "GetParent",
            "GetWindowThreadProcessId",
            "GetClassNameW",
            "GetClientRect",
            "CreateRectRgn",
            "CombineRgn",
            "SetWindowRgn",
            "DeleteObject",
            "RGN_DIFF",
            "std::process::id()",
        ] {
            assert!(production.contains(required), "missing {required}");
        }
        for forbidden in [
            "EnumWindows",
            "EnumChildWindows",
            "FindWindow",
            "FindWindowEx",
            "GetDesktopWindow",
            "GetForegroundWindow",
            "GetShellWindow",
            "WindowFromPoint",
            "CapturePreview",
            "ExecuteScript",
            "AddScriptToExecuteOnDocumentCreated",
            "DevToolsProtocol",
            "PostMessage",
            "SendMessage",
            "OpenProcess",
            "WriteProcessMemory",
            "DuplicateHandle",
            "CreateProcess",
            "ShellExecute",
            "GIT",
        ] {
            assert!(!production.contains(forbidden), "forbidden {forbidden}");
        }
    }

    #[test]
    fn cutout_rejects_out_of_bounds_hole_and_clear_restores_default_rectangle() {
        let mut backend = FakeRegionBackend::new();
        let client = Size { width: 790, height: 377 };
        for bad in [
            HolePx { left: -1, top: 0, right: 10, bottom: 10 },
            HolePx { left: 0, top: 0, right: 0, bottom: 10 },
            HolePx { left: 0, top: 0, right: 791, bottom: 10 },
            HolePx { left: 0, top: 0, right: 10, bottom: 378 },
            HolePx { left: 10, top: 10, right: 10, bottom: 20 },
        ] {
            assert!(apply_cutout(&mut backend, 7, client, bad).is_err());
        }
        assert_eq!(backend.created, 0, "invalid hole never creates a region");
        assert_eq!(backend.last_set, None);

        assert_eq!(clear_region(&mut backend, 7), Ok(()));
        assert_eq!(backend.last_set, Some(None), "NULL restores original rectangle");
        assert!(backend.live.is_empty());

        backend.set_result = false;
        assert!(clear_region(&mut backend, 7).is_err());
    }
}