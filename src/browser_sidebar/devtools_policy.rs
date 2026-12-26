//! Pure S7 DevTools policy: strict loopback + explicit-port target rule, the S7-exclusive
//! process-lifetime ownership generation, the one-shot confirmation ticket gate and the honest
//! native request receipt. No WebView2, window, process, shell or network calls live here so every
//! boundary is unit-testable.
use std::sync::atomic::{AtomicU64, Ordering};
use super::{page_same_origin, target};
use url::Url;

pub(super) const DEVTOOLS_SITE_UNSUPPORTED: &str =
    "仅带端口的本机测试开发页（localhost、127.0.0.1、[::1]）可用；普通网站不支持开发者工具。";
pub(super) const DEVTOOLS_NOT_READY: &str =
    "当前标签页没有已加载的同源本机页面，无法打开开发者工具。";
pub(super) const DEVTOOLS_LOADING: &str = "页面加载中，无法打开开发者工具。";
pub(super) const DEVTOOLS_HIDDEN: &str = "当前浏览区域不可见，无法打开开发者工具。";
pub(super) const DEVTOOLS_STALE: &str = "页面或标签已变化，已取消打开开发者工具。";
pub(super) const DEVTOOLS_OPEN_FAILED: &str =
    "无法打开原生开发者工具窗口，请更新 WebView2 Runtime 后重试。";
/// Shown only after the native OpenDevToolsWindow call returned Ok (accepted HRESULT). That is a
/// request receipt, never a visual observation of a window. The window belongs to this one private
/// tab: parking the tab keeps it with that old loopback tab, while dropping the tab, resetting the
/// session or closing the browser destroys the owned WebView/profile and ends it. Nothing
/// enumerates, kills or attaches to any other window or process.
pub(super) const DEVTOOLS_REQUESTED_NOTICE: &str =
    "已请求打开原生开发者工具窗口；关闭该标签页会结束它";

/// Largest integer a JS number represents exactly (2^53 - 1).
pub(super) const DEVTOOLS_GENERATION_MAX: u64 = 9_007_199_254_740_991;
/// Process-lifetime S7 ownership generations. Starts at 1 so every issued value is at least 1.
static DEVTOOLS_GENERATION: AtomicU64 = AtomicU64::new(1);

/// S7-exclusive ownership generation: strictly increasing for the whole process lifetime, never
/// reused across new private WebViews, document replacements, close/reopen or session resets, and
/// always inside the JS safe integer range. Returns 0 only when that safe range is exhausted; 0 is
/// never a valid ticket and the gate rejects it (fail closed).
pub(super) fn next_devtools_generation() -> u64 {
    DEVTOOLS_GENERATION
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
            (current < DEVTOOLS_GENERATION_MAX).then_some(current + 1)
        })
        .unwrap_or(0)
}

/// Exactly the three fixed loopback hosts. `Url::host_str` keeps IPv6 brackets (`[::1]`).
const DEVTOOLS_HOSTS: [&str; 3] = ["localhost", "127.0.0.1", "[::1]"];

/// Strict S7 target: the existing strict `target` policy (no userinfo, no whitespace/control/`\`,
/// https or port-loopback) narrowed to loopback-only hosts, http/https and an explicit non-default
/// port. `Url::port()` hides the scheme's default port, matching `target`'s loopback rule.
pub(super) fn devtools_target(s: &str) -> Option<Url> {
    let u = target(s)?;
    let host = u.host_str()?;
    let explicit_port = u.port().is_some_and(|port| port > 0);
    if !(explicit_port
        && matches!(u.scheme(), "http" | "https")
        && DEVTOOLS_HOSTS.contains(&host)
        && u.username().is_empty()
        && u.password().is_none())
    {
        return None;
    }
    Some(u)
}

/// Exact ownership ticket the visible confirmation was issued for: the active private tab and the
/// S7-owned document generation of its current WebView. No target URL, host, path or PID travels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct DevToolsTicket {
    pub(super) tab: u8,
    pub(super) devtools_epoch: u64,
}

/// Live native page facts read at dispatch time, never accepted from the frontend. `devtools_epoch`
/// comes only from the local Tab's S7-owned generation cell, never from the reusable per-tab
/// capture/download document epoch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct DevToolsPageState {
    pub(super) tab_id: u8,
    pub(super) devtools_epoch: u64,
    pub(super) visible: bool,
    pub(super) loading: bool,
    pub(super) loaded: bool,
}

/// Native half of the double gate. Refuses stale/duplicate tickets whose tab or S7 generation does
/// not equal the live local Tab (even when tab id and URL are identical after a rebuild, same-origin
/// document replacement or session reset), background/hidden/blank/loading pages, non-same-origin
/// documents and every non-loopback site.
pub(super) fn devtools_gate(
    page: DevToolsPageState,
    origin: &str,
    url: Option<&str>,
    ticket: DevToolsTicket,
) -> Result<(), &'static str> {
    if ticket.tab == 0
        || page.tab_id != ticket.tab
        || ticket.devtools_epoch == 0
        || page.devtools_epoch == 0
        || page.devtools_epoch != ticket.devtools_epoch
    {
        return Err(DEVTOOLS_STALE);
    }
    if !page.visible {
        return Err(DEVTOOLS_HIDDEN);
    }
    if page.loading {
        return Err(DEVTOOLS_LOADING);
    }
    if !page.loaded || !page_same_origin(origin, url) {
        return Err(DEVTOOLS_NOT_READY);
    }
    if url.and_then(devtools_target).is_none() {
        return Err(DEVTOOLS_SITE_UNSUPPORTED);
    }
    Ok(())
}

/// Maps the real native API result into the only two outcomes the UI may show. A successful call
/// only proves the request was accepted; failure never produces the requested notice, so the
/// frontend cannot present a fake debug window.
pub(super) fn devtools_receipt(result: Result<(), ()>) -> Result<&'static str, &'static str> {
    match result {
        Ok(()) => Ok(DEVTOOLS_REQUESTED_NOTICE),
        Err(()) => Err(DEVTOOLS_OPEN_FAILED),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn ready_loopback() -> DevToolsPageState {
        DevToolsPageState {
            tab_id: 2,
            devtools_epoch: 5,
            visible: true,
            loading: false,
            loaded: true,
        }
    }

    fn ticket() -> DevToolsTicket {
        DevToolsTicket {
            tab: 2,
            devtools_epoch: 5,
        }
    }

    const ORIGIN: &str = "http://127.0.0.1:8080";
    const URL: &str = "http://127.0.0.1:8080/page?q=1";

    #[test]
    fn devtools_target_accepts_only_loopback_with_explicit_nondefault_port() {
        for ok in [
            "http://localhost:8080/",
            "http://127.0.0.1:8080/page",
            "http://[::1]:5173/x?y=1#z",
            "https://localhost:8443/",
            "https://127.0.0.1:1443/a",
            "https://[::1]:9443/",
            "HTTP://LOCALHOST:8080/",
        ] {
            let parsed = devtools_target(ok);
            assert!(parsed.is_some(), "should allow {ok}");
            let parsed = parsed.unwrap();
            assert!(matches!(parsed.scheme(), "http" | "https"));
            assert!(DEVTOOLS_HOSTS.contains(&parsed.host_str().unwrap()));
            assert!(parsed.port().is_some_and(|port| port > 0));
        }

        for bad in [
            "",
            "about:blank",
            "javascript:alert(1)",
            "file:///C:/page.html",
            "ftp://localhost:21/",
            "https://example.com/",
            "https://example.com:8443/",
            "http://example.com:8080/",
            "https://localhost/",
            "https://127.0.0.1/",
            "https://[::1]/",
            "http://localhost/",
            "http://localhost:80/",
            "https://localhost:443/",
            "http://localhost:0/",
            "http://127.0.0.2:8080/",
            "http://0.0.0.0:8080/",
            "http://sub.localhost:8080/",
            "http://localhost.:8080/",
            "http://user@localhost:8080/",
            "http://user:pass@127.0.0.1:8080/",
            "http://[::1]:8080@evil.test/",
            "http://localhost:8080\\@evil.test/",
            " http://localhost:8080/",
            "http://localhost:8080/\n",
            "http://localhost:70000/",
            "//localhost:8080/",
            "localhost:8080",
        ] {
            assert!(devtools_target(bad).is_none(), "should reject {bad:?}");
        }
    }

    #[test]
    fn devtools_generation_is_process_unique_strictly_increasing_and_js_safe() {
        assert_eq!(DEVTOOLS_GENERATION_MAX, (1u64 << 53) - 1);

        let mut previous = 0u64;
        let mut seen = HashSet::new();
        for _ in 0..512 {
            let value = next_devtools_generation();
            assert!(value > 0, "generation 0 is reserved for fail-closed");
            assert!(value <= DEVTOOLS_GENERATION_MAX, "must stay a JS safe integer");
            assert!(value > previous, "must strictly increase");
            assert!(seen.insert(value), "must never be reused");
            previous = value;
        }

        // Concurrent allocation stays unique and inside the JS safe integer range.
        let threads: Vec<_> = (0..4)
            .map(|_| {
                std::thread::spawn(|| {
                    (0..128)
                        .map(|_| next_devtools_generation())
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for handle in threads {
            for value in handle.join().unwrap() {
                assert!(value > 0 && value <= DEVTOOLS_GENERATION_MAX);
                assert!(seen.insert(value), "concurrent duplicate generation {value}");
            }
        }
    }

    #[test]
    fn devtools_gate_accepts_only_the_current_visible_loaded_loopback_ticket() {
        assert_eq!(devtools_gate(ready_loopback(), ORIGIN, Some(URL), ticket()), Ok(()));
        assert_eq!(
            devtools_gate(ready_loopback(), "http://localhost:8080", Some("http://localhost:8080/"), DevToolsTicket { tab: 2, devtools_epoch: 5 }),
            Ok(())
        );
        assert_eq!(
            devtools_gate(ready_loopback(), "http://[::1]:5173", Some("http://[::1]:5173/"), DevToolsTicket { tab: 2, devtools_epoch: 5 }),
            Ok(())
        );
        assert_eq!(
            devtools_gate(ready_loopback(), "https://localhost:8443", Some("https://localhost:8443/x"), DevToolsTicket { tab: 2, devtools_epoch: 5 }),
            Ok(())
        );
        // Large values inside the JS safe integer range are ordinary tickets.
        let large = DEVTOOLS_GENERATION_MAX - 1;
        let page = DevToolsPageState { devtools_epoch: large, ..ready_loopback() };
        assert_eq!(
            devtools_gate(page, ORIGIN, Some(URL), DevToolsTicket { tab: 2, devtools_epoch: large }),
            Ok(())
        );
    }

    #[test]
    fn devtools_gate_rejects_duplicate_stale_and_wrong_tab_tickets_first() {
        let page = ready_loopback();
        // Replayed after a newer generation, from another tab, zero tab or the blank value.
        for wrong in [
            DevToolsTicket { tab: 2, devtools_epoch: 4 },
            DevToolsTicket { tab: 2, devtools_epoch: 6 },
            DevToolsTicket { tab: 1, devtools_epoch: 5 },
            DevToolsTicket { tab: 3, devtools_epoch: 5 },
            DevToolsTicket { tab: 0, devtools_epoch: 5 },
            DevToolsTicket { tab: 2, devtools_epoch: 0 },
        ] {
            assert_eq!(
                devtools_gate(page, ORIGIN, Some(URL), wrong),
                Err(DEVTOOLS_STALE),
                "{wrong:?}"
            );
        }
        let blank_epoch = DevToolsPageState { devtools_epoch: 0, loaded: false, ..page };
        assert_eq!(
            devtools_gate(blank_epoch, "", None, DevToolsTicket { tab: 2, devtools_epoch: 0 }),
            Err(DEVTOOLS_STALE)
        );
        // A stale ticket stays stale even while the switched page is hidden or loading.
        let hidden_loading = DevToolsPageState { visible: false, loading: true, ..page };
        assert_eq!(
            devtools_gate(hidden_loading, ORIGIN, Some(URL), DevToolsTicket { tab: 1, devtools_epoch: 5 }),
            Err(DEVTOOLS_STALE)
        );
    }

    #[test]
    fn devtools_gate_rejects_old_tickets_after_same_identity_document_or_tab_rollover() {
        let old_ticket = ticket();
        // Same-origin main-frame document replacement or reload: same tab id, same URL, new S7
        // generation. The old confirmation ticket must not match the replacement document.
        let replaced = DevToolsPageState { devtools_epoch: 6, ..ready_loopback() };
        assert_eq!(
            devtools_gate(replaced, ORIGIN, Some(URL), old_ticket),
            Err(DEVTOOLS_STALE)
        );
        assert_eq!(
            devtools_gate(replaced, ORIGIN, Some(URL), DevToolsTicket { tab: 2, devtools_epoch: 6 }),
            Ok(())
        );

        // Close/reopen or session reset: a freshly built private WebView reuses tab id 1 and the
        // exact same URL, so only the never-reused S7 generation tells them apart.
        let rebuilt = DevToolsPageState { tab_id: 1, devtools_epoch: 9_007_199_254_740_990, ..ready_loopback() };
        let reset_origin = "http://127.0.0.1:8080";
        let reset_url = Some("http://127.0.0.1:8080/page?q=1");
        assert_eq!(
            devtools_gate(rebuilt, reset_origin, reset_url, DevToolsTicket { tab: 1, devtools_epoch: 5 }),
            Err(DEVTOOLS_STALE),
            "old tab-1 ticket must not hit the rebuilt tab-1 WebView with identical URL"
        );
        assert_eq!(
            devtools_gate(rebuilt, reset_origin, reset_url, DevToolsTicket { tab: 1, devtools_epoch: 9_007_199_254_740_990 }),
            Ok(())
        );

        // Cross-origin replacement rebuilds the WebView and allocates another generation.
        let cross_origin = DevToolsPageState { tab_id: 2, devtools_epoch: 8, ..ready_loopback() };
        assert_eq!(
            devtools_gate(cross_origin, ORIGIN, Some(URL), old_ticket),
            Err(DEVTOOLS_STALE)
        );

        // A later generation never accepts the older document's ticket in reverse either.
        let older_page = DevToolsPageState { devtools_epoch: 5, ..ready_loopback() };
        assert_eq!(
            devtools_gate(older_page, ORIGIN, Some(URL), DevToolsTicket { tab: 2, devtools_epoch: 6 }),
            Err(DEVTOOLS_STALE)
        );
    }

    #[test]
    fn devtools_gate_rejects_hidden_loading_blank_and_unloaded_pages() {
        let page = ready_loopback();
        assert_eq!(
            devtools_gate(DevToolsPageState { visible: false, ..page }, ORIGIN, Some(URL), ticket()),
            Err(DEVTOOLS_HIDDEN)
        );
        assert_eq!(
            devtools_gate(DevToolsPageState { loading: true, ..page }, ORIGIN, Some(URL), ticket()),
            Err(DEVTOOLS_LOADING)
        );
        assert_eq!(
            devtools_gate(DevToolsPageState { loaded: false, ..page }, ORIGIN, Some(URL), ticket()),
            Err(DEVTOOLS_NOT_READY)
        );
        assert_eq!(devtools_gate(page, "", None, ticket()), Err(DEVTOOLS_NOT_READY));
        assert_eq!(devtools_gate(page, "", Some("about:blank"), ticket()), Err(DEVTOOLS_NOT_READY));
        assert_eq!(
            devtools_gate(page, "http://127.0.0.1:8080", Some("http://127.0.0.1:9090/page"), ticket()),
            Err(DEVTOOLS_NOT_READY),
            "different loopback port is a different origin"
        );
        assert_eq!(
            devtools_gate(page, "http://localhost:8080", Some("http://127.0.0.1:8080/page"), ticket()),
            Err(DEVTOOLS_NOT_READY),
            "localhost and 127.0.0.1 are different origins"
        );
        assert_eq!(
            devtools_gate(page, "http://127.0.0.1:8080", Some("https://127.0.0.1:8080/page"), ticket()),
            Err(DEVTOOLS_NOT_READY),
            "scheme change is a different origin"
        );
    }

    #[test]
    fn devtools_gate_rejects_every_non_loopback_site() {
        let page = ready_loopback();
        for (origin, url) in [
            ("https://example.com", "https://example.com/page"),
            ("https://example.com:8443", "https://example.com:8443/page"),
        ] {
            assert_eq!(
                devtools_gate(page, origin, Some(url), ticket()),
                Err(DEVTOOLS_SITE_UNSUPPORTED),
                "{url}"
            );
        }
        // Hosts the existing `target` policy never loads (`.localhost`, plain http non-loopback)
        // and loopback origins without an explicit port are refused before any site check.
        for (origin, url) in [
            ("https://example.localhost", "https://example.localhost/"),
            ("http://intranet.test:8080", "http://intranet.test:8080/"),
            ("https://localhost", "https://localhost/"),
        ] {
            assert_eq!(
                devtools_gate(page, origin, Some(url), ticket()),
                Err(DEVTOOLS_NOT_READY),
                "{url}"
            );
        }
    }

    #[test]
    fn devtools_messages_are_short_honest_and_request_not_observed_success() {
        for message in [
            DEVTOOLS_SITE_UNSUPPORTED,
            DEVTOOLS_NOT_READY,
            DEVTOOLS_LOADING,
            DEVTOOLS_HIDDEN,
            DEVTOOLS_STALE,
            DEVTOOLS_OPEN_FAILED,
        ] {
            assert!(message.ends_with('。'), "{message}");
            assert!(!message.contains("只读"), "{message}");
            assert!(message.chars().count() <= 64, "{message}");
        }
        assert!(DEVTOOLS_SITE_UNSUPPORTED.contains("localhost"));
        assert!(DEVTOOLS_SITE_UNSUPPORTED.contains("127.0.0.1"));
        assert!(DEVTOOLS_SITE_UNSUPPORTED.contains("[::1]"));
        assert!(DEVTOOLS_SITE_UNSUPPORTED.contains("带端口"));
        assert!(DEVTOOLS_OPEN_FAILED.contains("WebView2 Runtime"));
        // HRESULT success only means the open request was accepted; never claim an observed window.
        assert_eq!(DEVTOOLS_REQUESTED_NOTICE, "已请求打开原生开发者工具窗口；关闭该标签页会结束它");
        assert!(DEVTOOLS_REQUESTED_NOTICE.contains("已请求打开"));
        assert!(!DEVTOOLS_REQUESTED_NOTICE.contains("已打开原生"));
        assert!(!DEVTOOLS_REQUESTED_NOTICE.contains("只读"));
        assert!(DEVTOOLS_REQUESTED_NOTICE.chars().count() <= 64);
    }

    #[test]
    fn devtools_receipt_reports_request_only_after_the_native_api_returns_ok() {
        assert_eq!(devtools_receipt(Ok(())), Ok(DEVTOOLS_REQUESTED_NOTICE));
        assert_eq!(devtools_receipt(Err(())), Err(DEVTOOLS_OPEN_FAILED));
        assert_ne!(devtools_receipt(Ok(())), devtools_receipt(Err(())));
        assert!(!matches!(devtools_receipt(Err(())), Ok(_)));
        assert!(!matches!(devtools_receipt(Ok(())), Err(_)));
        assert!(matches!(devtools_receipt(Ok(())), Ok(text) if !text.contains("已打开")));
    }
}