//! Pure per-tab explicit refresh receipt state machine.
//!
//! This module never touches WebView2, the window, the filesystem, the network or page contents. Native
//! navigation callbacks feed it the real main-frame `NavigationId`s; every state is derived from an
//! accepted `NavigationStarting`/`NavigationCompleted` pair for the same authoritative navigation id.
//! A fast page may start and finish between two UI polling ticks: the durable receipt still shows
//! `completed` (or `failed`/`cancelled`) until the document changes or the user explicitly refreshes
//! again, so the renderer never has to infer completion from a `loading` flag that was already false.
use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};

pub(super) const REFRESH_ALREADY_PENDING: &str = "正在刷新当前页面，请稍候。";
pub(super) const REFRESH_PAGE_LOADING: &str = "页面正在加载，请先停止加载后再刷新。";
pub(super) const REFRESH_API_FAILED: &str = "刷新当前页面失败，请稍后重试。";
pub(super) const REFRESH_NAV_FAILED: &str = "刷新失败，页面未能完成加载，请检查网络后重试。";
pub(super) const REFRESH_STOPPED: &str = "已停止加载，刷新已取消。";

/// Largest integer a JS number represents exactly (2^53 - 1).
pub(super) const REFRESH_GENERATION_MAX: u64 = 9_007_199_254_740_991;
/// Process-lifetime monotonic explicit-refresh ids. Starts at 1 so 0 can mean "no request yet".
static REFRESH_GENERATION: AtomicU64 = AtomicU64::new(1);

/// Strictly increasing for the whole process lifetime and always inside the JS safe integer range.
/// Returns 0 only when the safe range is exhausted; callers fail closed on 0 and send no reload.
pub(super) fn next_refresh_id() -> u64 {
    REFRESH_GENERATION
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
            (current < REFRESH_GENERATION_MAX).then_some(current + 1)
        })
        .unwrap_or(0)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum RefreshState {
    #[default]
    Idle,
    Requested,
    Loading,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RefreshReceipt {
    pub(super) id: u64,
    pub(super) tab: u8,
    pub(super) state: RefreshState,
    /// Real main-frame WebView2 NavigationId bound by the matching accepted NavigationStarting.
    pub(super) navigation_id: Option<u64>,
    pub(super) message: String,
}

impl RefreshReceipt {
    pub(super) fn idle(tab: u8) -> Self {
        Self {
            id: 0,
            tab,
            state: RefreshState::Idle,
            navigation_id: None,
            message: String::new(),
        }
    }

    pub(super) fn is_pending(&self) -> bool {
        matches!(self.state, RefreshState::Requested | RefreshState::Loading)
    }
}

/// Per-tab tracker owned by the corresponding private Tab. Parking/switching a tab keeps its own
/// receipt; dropping the tab or resetting the session disposes the tracker so no old callback can
/// project a stale result onto a newly selected or rebuilt page.
#[derive(Clone, Debug)]
pub(super) struct RefreshTracker {
    tab: u8,
    receipt: RefreshReceipt,
}

impl RefreshTracker {
    pub(super) fn new(tab: u8) -> Self {
        Self {
            tab,
            receipt: RefreshReceipt::idle(tab),
        }
    }

    pub(super) fn receipt(&self) -> RefreshReceipt {
        self.receipt.clone()
    }

    /// Begins one explicit refresh. Duplicate pending requests are refused without changing the
    /// existing receipt; terminal receipts are replaced by a fresh monotonic id.
    pub(super) fn begin(&mut self, id: u64) -> Result<RefreshReceipt, &'static str> {
        if id == 0 {
            return Err(REFRESH_API_FAILED);
        }
        if self.receipt.is_pending() {
            return Err(REFRESH_ALREADY_PENDING);
        }
        self.receipt = RefreshReceipt {
            id,
            tab: self.tab,
            state: RefreshState::Requested,
            navigation_id: None,
            message: String::new(),
        };
        Ok(self.receipt.clone())
    }

    /// The reload API itself failed before any real navigation could start.
    pub(super) fn fail_request(&mut self, id: u64, message: &'static str) {
        if self.receipt.id == id && self.receipt.state == RefreshState::Requested {
            self.receipt.state = RefreshState::Failed;
            self.receipt.message = message.to_owned();
        }
    }

    /// An accepted main-frame NavigationStarting event. Only the first one after `begin` binds to
    /// the explicit refresh. A second distinct navigation id means this document was replaced by
    /// something else: the explicit refresh receipt is cleared so its old result cannot be applied
    /// to the new page. Redirect callbacks that keep the same NavigationId remain `loading`.
    pub(super) fn on_navigation_started(&mut self, navigation_id: u64) {
        match self.receipt.state {
            RefreshState::Requested => {
                self.receipt.state = RefreshState::Loading;
                self.receipt.navigation_id = Some(navigation_id);
                self.receipt.message.clear();
            }
            RefreshState::Loading if self.receipt.navigation_id == Some(navigation_id) => {}
            RefreshState::Loading
            | RefreshState::Completed
            | RefreshState::Failed
            | RefreshState::Cancelled => self.clear_for_document_change(),
            RefreshState::Idle => {}
        }
    }

    /// Real NavigationCompleted. Events for any older or unrelated NavigationId (including a
    /// completion that arrives before a matching accepted NavigationStarting) are ignored.
    pub(super) fn on_navigation_completed(&mut self, navigation_id: u64, success: bool) {
        if self.receipt.state != RefreshState::Loading
            || self.receipt.navigation_id != Some(navigation_id)
        {
            return;
        }
        self.receipt.state = if success {
            RefreshState::Completed
        } else {
            RefreshState::Failed
        };
        self.receipt.message = if success {
            String::new()
        } else {
            REFRESH_NAV_FAILED.to_owned()
        };
    }

    /// Explicit Stop while a refresh is pending. Later cancellation NavigationCompleted events with
    /// the old navigation id must not overwrite this honest cancelled receipt.
    pub(super) fn cancel_stopped(&mut self) {
        if self.receipt.is_pending() {
            self.receipt.state = RefreshState::Cancelled;
            self.receipt.message = REFRESH_STOPPED.to_owned();
        }
    }

    /// Document changed by Open/Back/Forward or another main-frame navigation. Keeps the last id
    /// (monotonic, never reused) but drops the old result so it cannot be shown on the new page.
    pub(super) fn clear_for_document_change(&mut self) {
        self.receipt.state = RefreshState::Idle;
        self.receipt.navigation_id = None;
        self.receipt.message.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn refresh_ids_are_strictly_increasing_js_safe_and_unique() {
        assert_eq!(REFRESH_GENERATION_MAX, (1u64 << 53) - 1);
        let mut previous = 0;
        let mut seen = HashSet::new();
        for _ in 0..256 {
            let id = next_refresh_id();
            assert!(id > 0);
            assert!(id <= REFRESH_GENERATION_MAX);
            assert!(id > previous);
            assert!(seen.insert(id));
            previous = id;
        }
        let threads: Vec<_> = (0..4)
            .map(|_| std::thread::spawn(|| (0..64).map(|_| next_refresh_id()).collect::<Vec<_>>()))
            .collect();
        for handle in threads {
            for id in handle.join().unwrap() {
                assert!(id > 0 && id <= REFRESH_GENERATION_MAX);
                assert!(seen.insert(id), "duplicate concurrent refresh id {id}");
            }
        }
    }

    #[test]
    fn one_explicit_refresh_binds_one_real_navigation_and_duplicate_pending_is_refused() {
        let mut tracker = RefreshTracker::new(2);
        assert_eq!(tracker.receipt(), RefreshReceipt::idle(2));
        let first = tracker.begin(11).unwrap();
        assert_eq!(
            first,
            RefreshReceipt {
                id: 11,
                tab: 2,
                state: RefreshState::Requested,
                navigation_id: None,
                message: String::new(),
            }
        );
        // Duplicate while requested is rejected and does not replace the pending id.
        assert_eq!(tracker.begin(12), Err(REFRESH_ALREADY_PENDING));
        assert_eq!(tracker.receipt().id, 11);

        tracker.on_navigation_started(700);
        assert_eq!(tracker.receipt().state, RefreshState::Loading);
        assert_eq!(tracker.receipt().navigation_id, Some(700));
        // Duplicate while loading is still refused.
        assert_eq!(tracker.begin(13), Err(REFRESH_ALREADY_PENDING));

        // An unrelated/old navigation id never completes this request.
        tracker.on_navigation_completed(699, true);
        assert_eq!(tracker.receipt().state, RefreshState::Loading);
        tracker.on_navigation_started(700); // redirect callback with the same NavigationId
        assert_eq!(tracker.receipt().state, RefreshState::Loading);

        tracker.on_navigation_completed(700, true);
        assert_eq!(tracker.receipt().state, RefreshState::Completed);
        assert_eq!(tracker.receipt().navigation_id, Some(700));
        assert!(tracker.receipt().message.is_empty());

        // Completed receipts remain until a new explicit refresh or a real document change.
        let second = tracker.begin(14).unwrap();
        assert!(second.id > first.id);
        assert_eq!(second.state, RefreshState::Requested);
        assert_eq!(second.navigation_id, None);
    }

    #[test]
    fn fast_completion_stays_completed_without_any_loading_poll_observation() {
        let mut tracker = RefreshTracker::new(1);
        tracker.begin(21).unwrap();
        tracker.on_navigation_started(9001);
        tracker.on_navigation_completed(9001, true);
        // Even when the app only polls after both callbacks already ran, the receipt persists.
        assert_eq!(tracker.receipt().state, RefreshState::Completed);
        assert_eq!(tracker.receipt().navigation_id, Some(9001));
        // A late failure for the same id cannot flip a completed refresh.
        tracker.on_navigation_completed(9001, false);
        assert_eq!(tracker.receipt().state, RefreshState::Completed);
    }

    #[test]
    fn failed_navigation_and_api_error_have_readable_distinct_states() {
        let mut tracker = RefreshTracker::new(3);
        tracker.begin(31).unwrap();
        tracker.on_navigation_started(501);
        tracker.on_navigation_completed(501, false);
        assert_eq!(tracker.receipt().state, RefreshState::Failed);
        assert_eq!(tracker.receipt().message, REFRESH_NAV_FAILED);
        assert!(!tracker.receipt().message.is_empty());

        // A new explicit refresh replaces the failed receipt; API failure marks it failed honestly.
        let next = tracker.begin(32).unwrap();
        assert_eq!(next.state, RefreshState::Requested);
        tracker.fail_request(32, REFRESH_API_FAILED);
        assert_eq!(tracker.receipt().state, RefreshState::Failed);
        assert_eq!(tracker.receipt().message, REFRESH_API_FAILED);
        // A stale failure id is ignored.
        tracker.begin(33).unwrap();
        tracker.fail_request(32, REFRESH_API_FAILED);
        assert_eq!(tracker.receipt().state, RefreshState::Requested);
        assert_eq!(tracker.receipt().id, 33);
    }

    #[test]
    fn stop_cancels_only_pending_and_late_completion_cannot_overwrite_cancelled() {
        let mut tracker = RefreshTracker::new(4);
        tracker.begin(41).unwrap();
        tracker.cancel_stopped();
        assert_eq!(tracker.receipt().state, RefreshState::Cancelled);
        assert_eq!(tracker.receipt().message, REFRESH_STOPPED);
        // NavigationCompleted(false) resulting from Stop with the old id must not become Failed.
        tracker.on_navigation_started(600);
        assert_eq!(tracker.receipt().state, RefreshState::Idle, "a later distinct navigation clears the cancelled receipt");
        let mut active = RefreshTracker::new(4);
        active.begin(42).unwrap();
        active.on_navigation_started(601);
        active.cancel_stopped();
        assert_eq!(active.receipt().state, RefreshState::Cancelled);
        active.on_navigation_completed(601, false);
        assert_eq!(active.receipt().state, RefreshState::Cancelled);
        assert_eq!(active.receipt().message, REFRESH_STOPPED);
        // Stop without a pending refresh does not fabricate cancellation.
        let mut idle = RefreshTracker::new(4);
        idle.cancel_stopped();
        assert_eq!(idle.receipt().state, RefreshState::Idle);
    }

    #[test]
    fn stale_navigation_callback_before_real_start_is_ignored() {
        let mut tracker = RefreshTracker::new(1);
        tracker.begin(51).unwrap();
        // A completion for an old navigation before any accepted NavigationStarting binds is ignored.
        tracker.on_navigation_completed(123, true);
        assert_eq!(tracker.receipt().state, RefreshState::Requested);
        assert_eq!(tracker.receipt().navigation_id, None);
        tracker.on_navigation_started(124);
        tracker.on_navigation_completed(123, false);
        assert_eq!(tracker.receipt().state, RefreshState::Loading);
    }

    #[test]
    fn different_navigation_or_explicit_document_change_does_not_project_old_result_to_new_page() {
        let mut tracker = RefreshTracker::new(2);
        tracker.begin(61).unwrap();
        tracker.on_navigation_started(801);
        // Another main-frame navigation supersedes the explicit refresh while it was loading.
        tracker.on_navigation_started(802);
        assert_eq!(tracker.receipt().state, RefreshState::Idle);
        assert_eq!(tracker.receipt().navigation_id, None);
        assert_eq!(tracker.receipt().id, 61, "issued id is never reused or rewound");
        // Completions for either navigation cannot paint a completed refresh onto the new page.
        tracker.on_navigation_completed(801, true);
        tracker.on_navigation_completed(802, true);
        assert_eq!(tracker.receipt().state, RefreshState::Idle);

        // A completed refresh is cleared when the user opens/backs/forwards to another document.
        tracker.begin(62).unwrap();
        tracker.on_navigation_started(803);
        tracker.on_navigation_completed(803, true);
        assert_eq!(tracker.receipt().state, RefreshState::Completed);
        tracker.clear_for_document_change();
        assert_eq!(tracker.receipt().state, RefreshState::Idle);
        assert_eq!(tracker.receipt().id, 62);
        assert!(tracker.receipt().message.is_empty());
    }

    #[test]
    fn per_tab_trackers_are_isolated() {
        let mut tab1 = RefreshTracker::new(1);
        let mut tab2 = RefreshTracker::new(2);
        tab1.begin(71).unwrap();
        tab2.begin(72).unwrap();
        tab1.on_navigation_started(1001);
        tab1.on_navigation_completed(1001, true);
        tab2.on_navigation_started(1002);
        assert_eq!(tab1.receipt().state, RefreshState::Completed);
        assert_eq!(tab1.receipt().tab, 1);
        assert_eq!(tab2.receipt().state, RefreshState::Loading);
        assert_eq!(tab2.receipt().tab, 2);
        // A completion id from tab 1 cannot finish tab 2.
        tab2.on_navigation_completed(1001, true);
        assert_eq!(tab2.receipt().state, RefreshState::Loading);
        tab2.on_navigation_completed(1002, false);
        assert_eq!(tab2.receipt().state, RefreshState::Failed);
    }

    #[test]
    fn receipt_serializes_only_bounded_typed_fields() {
        let receipt = RefreshReceipt {
            id: 9,
            tab: 2,
            state: RefreshState::Failed,
            navigation_id: Some(77),
            message: REFRESH_NAV_FAILED.to_owned(),
        };
        let json = serde_json::to_value(&receipt).unwrap();
        let object = json.as_object().unwrap();
        let mut keys: Vec<_> = object.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["id", "message", "navigationId", "state", "tab"]);
        assert_eq!(json["state"], "failed");
        assert_eq!(json["navigationId"].as_u64(), Some(77));
        assert_eq!(json["tab"].as_u64(), Some(2));
        let idle = serde_json::to_value(RefreshReceipt::idle(2)).unwrap();
        assert_eq!(idle["state"], "idle");
        assert_eq!(idle["navigationId"], serde_json::Value::Null);
        assert_eq!(idle["id"].as_u64(), Some(0));
        assert!(!json.to_string().contains("http"));
    }

    #[test]
    fn messages_are_short_readable_and_do_not_claim_fake_success() {
        for message in [
            REFRESH_ALREADY_PENDING,
            REFRESH_PAGE_LOADING,
            REFRESH_API_FAILED,
            REFRESH_NAV_FAILED,
            REFRESH_STOPPED,
        ] {
            assert!(message.ends_with('。'), "{message}");
            assert!(message.chars().count() <= 64, "{message}");
        }
        assert!(REFRESH_NAV_FAILED.contains("刷新失败"));
        assert!(REFRESH_API_FAILED.contains("刷新当前页面失败"));
        assert!(REFRESH_STOPPED.contains("已取消"));
        assert!(!REFRESH_API_FAILED.contains("刷新完成"));
        assert!(!REFRESH_NAV_FAILED.contains("刷新完成"));
    }
}