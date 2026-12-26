//! Explicit read-only preview of one ordinary HTML response. Never render, follow redirects or load subresources.
use std::{sync::OnceLock, time::Duration};
use reqwest::{Client, Url, header::{ACCEPT, CONTENT_LENGTH, CONTENT_TYPE}};
const LIMIT: usize = 1_048_576;

fn preview_client() -> Result<&'static Client, String> {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c);
    }
    let c = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .user_agent("OpenSilk-HTML-Preview/1.0")
        .build()
        .map_err(|_| "无法建立网页请求。".to_string())?;
    Ok(CLIENT.get_or_init(|| c))
}

pub(super) async fn read(raw: &str) -> Result<String, String> {
    let url = Url::parse(raw).map_err(|_| "网页地址无效")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none()
        || !url.username().is_empty() || url.password().is_some() {
        return Err("仅支持不含账号信息的 HTTP(S) 页面。".into());
    }
    let client = preview_client()?;
    let mut res = client.get(url).timeout(Duration::from_secs(10)).header(ACCEPT, "text/html, application/xhtml+xml")
        .send().await.map_err(|_| "无法读取页面，请检查地址和网络。")?;
    if res.status().is_redirection() { return Err("页面要求跳转。请核对最终地址后重新预览。".into()); }
    if !res.status().is_success() { return Err(format!("页面返回 HTTP {}，未生成小样。",res.status().as_u16())); }
    let kind = res.headers().get(CONTENT_TYPE).and_then(|v|v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    if !matches!(kind.split(';').next().unwrap_or("").trim(), "text/html"|"application/xhtml+xml") {
        return Err("响应不是 HTML 页面。".into());
    }
    if let Some(encoding) = kind.split(';').skip(1).filter_map(|s|s.trim().split_once('='))
        .find(|(key,_)|key.trim()=="charset").map(|(_,v)|v.trim().trim_matches('"')) {
        if !matches!(encoding,"utf-8"|"utf8"|"us-ascii"|"ascii") {return Err("此小样暂不支持该页面编码。".into());}
    }
    if res.headers().get(CONTENT_LENGTH).and_then(|v|v.to_str().ok()).and_then(|v|v.parse::<u64>().ok()).unwrap_or(0)>LIMIT as u64 {
        return Err("HTML 小样超过 1 MiB。".into());
    }
    let mut data=Vec::new();
    while let Some(chunk)=res.chunk().await.map_err(|_| "读取页面内容失败。")? {
        if chunk.len()>LIMIT-data.len(){return Err("HTML 小样超过 1 MiB。".into());}
        data.extend_from_slice(&chunk);
    }
    if data.is_empty(){return Err("页面未返回 HTML 内容。".into());}
    String::from_utf8(data).map_err(|_|"此小样暂不支持该页面编码。".into())
}
