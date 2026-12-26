//! Explicit, local screenshot of one visible selected element in the isolated page.
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc::Sender;

type Response = std::result::Result<Vec<u8>, String>;
const MAX_PNG: usize = 12 * 1024 * 1024;
const RECT: &str = "window.__ccVisiblePick?.captureRect() ?? null";
const PICK_ONE: &str = "请点选主网页内一个完整可见、未被遮挡的普通元素。";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Clip { x: f64, y: f64, width: f64, height: f64 }

fn validate_clip(clip: &Clip) -> bool {
    (0.0..=10_000_000.0).contains(&clip.x)
        && (0.0..=10_000_000.0).contains(&clip.y)
        && (1.0..=2560.0).contains(&clip.width)
        && (1.0..=2560.0).contains(&clip.height)
        && clip.width * clip.height <= 4_000_000.0
}

fn decode_png(result: &str) -> Response {
    let error = || "浏览器没有返回可用的 PNG 截图。".to_owned();
    if result.len() > MAX_PNG * 4 / 3 + 4096 { return Err("截图过大，请点选较小的元素。".into()); }
    let envelope: serde_json::Value = serde_json::from_str(result).map_err(|_| error())?;
    let data = envelope["data"].as_str().ok_or_else(error)?;
    let bytes = STANDARD.decode(data).map_err(|_| error())?;
    if bytes.len() < 33 || bytes.len() > MAX_PNG || !bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || &bytes[12..16] != b"IHDR" { return Err(error()); }
    Ok(bytes)
}

fn inner(raw: isize, tx: Sender<Response>) -> Result<()> {
    let p = STATE.with(|slot| {
        let s = slot.borrow();
        (s.parent.0 as isize == raw).then(|| s.pane.clone()).flatten()
    }).ok_or_else(|| fault("请先打开网页。"))?;
    let epoch = p.pick_epoch.get();
    if p.desired.get().is_none() || !p.full.get() || p.pick_armed.get() != Some(epoch) {
        return Err(fault(PICK_ONE));
    }
    let (_, web) = p.browser.borrow().clone().ok_or_else(|| fault("网页未完成加载。"))?;
    let capture_tab = web.clone();
    let done = ExecuteScriptCompletedHandler::create(Box::new(move |status, result| {
        if p.pick_epoch.get() != epoch || p.desired.get().is_none() {
            let _ = tx.try_send(Err("页面已切换，请重新点选。".into()));
            return Ok(());
        }
        let Some(clip) = status.ok().and_then(|_| serde_json::from_str::<Clip>(&result).ok()).filter(validate_clip) else {
            let _ = tx.try_send(Err(PICK_ONE.into()));
            return Ok(());
        };
        let opts = serde_json::json!({
            "format":"png","fromSurface":true,"captureBeyondViewport":false,
            "clip": {"x":clip.x,"y":clip.y,"width":clip.width,"height":clip.height,"scale":1}
        });
        let receiver = tx.clone();
        let page = p.clone();
        let callback = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |status, result| {
            let reply = if page.pick_epoch.get() != epoch || page.desired.get().is_none() {
                Err("截图期间页面已切换，请重新点选。".into())
            } else if status.is_err() {
                Err("浏览器无法截图，请重试。".into())
            } else { decode_png(&result) };
            let _ = receiver.try_send(reply);
            Ok(())
        }));
        if unsafe { capture_tab.CallDevToolsProtocolMethod(
            &HSTRING::from("Page.captureScreenshot"), &HSTRING::from(opts.to_string()), &callback
        ) }.is_err() { let _ = tx.try_send(Err("无法调度浏览器截图。".into())); }
        Ok(())
    }));
    unsafe { web.ExecuteScript(&HSTRING::from(RECT), &done) }?;
    Ok(())
}

pub(in crate::web_lab) fn selected(raw: isize, tx: Sender<Response>) {
    if let Err(e) = inner(raw, tx.clone()) {
        let reason = match e {
            Error::CallbackError(reason) => reason,
            _ => "网页尚未就绪。".into(),
        };
        let _ = tx.try_send(Err(reason));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn element_capture_limits_reject_large_or_invalid_rectangles() {
        assert!(validate_clip(&Clip{x:0.,y:500.,width:300.,height:80.}));
        for clip in [
            Clip{x:f64::NAN,y:0.,width:10.,height:10.},
            Clip{x:-1.,y:0.,width:10.,height:10.},
            Clip{x:0.,y:0.,width:2500.,height:2500.},
            Clip{x:0.,y:0.,width:2.,height:0.},
        ] { assert!(!validate_clip(&clip)); }
        assert!(decode_png("{\"data\": \"not-png\"}").is_err());
        assert!(decode_png("{}").is_err());
    }
}
