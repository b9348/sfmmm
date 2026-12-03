//! 图片图种本地代理。
//!
//! WebView 只访问 `http://127.0.0.1:<port>/image?u=<远端图床 URL>`：
//! - 代理先取远端前 64KB，读 APP15 标记；
//! - 有标记就按 Range 只取真实图片并流式回给 WebView；
//! - 没标记（旧普通图）就原样透传远端内容。
//!
//! 代理只允许配置里的图床线路域名，避免变成任意 URL 的 SSRF 入口。

use std::net::TcpListener;
use std::sync::OnceLock;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::Query;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::get;
use axum::Router;
use serde::Deserialize;

use crate::db::cdn;
use crate::db::image_polyglot::{parse_image_header, ImageInfo, COVER};

const PREFIX_BYTES: u64 = 64 * 1024;
const REMOTE_TIMEOUT: Duration = Duration::from_secs(30);

static PROXY_BASE: OnceLock<String> = OnceLock::new();
static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn client() -> &'static reqwest::Client {
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(REMOTE_TIMEOUT)
            // 图床域名重定向不在预期内；禁止跟随，避免代理被跳转到非白名单主机。
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(crate::db::user_agent())
            .build()
            .expect("创建图片代理 HTTP 客户端失败")
    })
}

fn host_allowed(host: &str) -> bool {
    let host = host.trim().to_ascii_lowercase();
    if cfg!(test) && (host == "127.0.0.1" || host == "localhost") {
        return true;
    }
    cdn::configured_lines().iter().any(|base| {
        reqwest::Url::parse(base)
            .ok()
            .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case(&host)))
            .unwrap_or(false)
    })
}

fn validate_remote(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw).map_err(|e| format!("图片 URL 无效: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("图片 URL 必须是 http/https".into());
    }
    if url.username() != "" || url.password().is_some() {
        return Err("图片 URL 不允许带用户名/密码".into());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "图片 URL 缺少主机名".to_string())?;
    if !host_allowed(host) {
        return Err(format!("图片代理拒绝非图床域名: {host}"));
    }
    Ok(url)
}

/// 浏览器地址栏打开代理链接时，`Sec-Fetch-Mode` 是 `navigate` / `document`；
/// WebView 里的 <img> 子资源请求则是 `image` / `no-cors`。前者只返回封面，
/// 后者才剥封面取真图，避免把本地代理链接分享出去后看到原图。
fn is_document_navigation(headers: &HeaderMap) -> bool {
    let mode = headers
        .get("sec-fetch-mode")
        .and_then(|value| value.to_str().ok());
    let dest = headers
        .get("sec-fetch-dest")
        .and_then(|value| value.to_str().ok());
    let accept = headers
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok());
    mode.is_some_and(|value| value.eq_ignore_ascii_case("navigate"))
        || dest.is_some_and(|value| value.eq_ignore_ascii_case("document"))
        || accept.is_some_and(|value| value.contains("text/html"))
}

/// 旧 URL 已被 Cloudflare 以旧对象缓存；代理取图时加稳定版本参数绕开缓存，
/// 这样对象覆盖成图种后，客户端无需等 CDN TTL 就能取到新内容。
/// 预签名 URL 的 query 参与签名，不能追加参数，否则会破坏签名。
fn cache_busted_url(url: &reqwest::Url) -> reqwest::Url {
    let signed = url.query_pairs().any(|(key, _)| {
        matches!(
            key.as_ref(),
            "X-Amz-Signature" | "X-Amz-Credential" | "Signature" | "Expires"
        )
    });
    if signed {
        return url.clone();
    }
    let mut out = url.clone();
    if !out
        .query_pairs()
        .any(|(key, _)| key.eq_ignore_ascii_case("sfmmm_proxy"))
    {
        out.query_pairs_mut()
            .append_pair("sfmmm_proxy", "1.2.15");
    }
    out
}

fn router() -> Router {
    Router::new().route("/image", get(proxy_image))
}

/// 启动环回代理。同步完成 bind 并写入 base，避免前端首屏拿到空地址。
pub fn start() -> Result<(), String> {
    if PROXY_BASE.get().is_some() {
        return Ok(());
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("绑定图片代理端口失败: {e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("设置图片代理非阻塞失败: {e}"))?;
    let addr = listener
        .local_addr()
        .map_err(|e| format!("读取图片代理地址失败: {e}"))?;
    PROXY_BASE
        .set(format!("http://{addr}"))
        .map_err(|_| "图片代理地址重复初始化".to_string())?;

    let app = router();
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(listener) {
            Ok(listener) => listener,
            Err(e) => {
                log::warn!("[image-proxy] 转为 tokio listener 失败: {e}");
                return;
            }
        };
        if let Err(e) = axum::serve(listener, app).await {
            log::warn!("[image-proxy] 服务退出: {e}");
        }
    });
    Ok(())
}

pub fn base_url() -> String {
    PROXY_BASE.get().cloned().unwrap_or_default()
}

/// 只对白名单图床 URL 生成代理地址；其它 URL 原样返回。
pub fn proxy_url(raw: &str) -> String {
    if raw.trim().is_empty() {
        return raw.to_string();
    }
    let Some(base) = PROXY_BASE.get() else {
        return raw.to_string();
    };
    if raw.starts_with(base.as_str()) {
        return raw.to_string();
    }
    if validate_remote(raw).is_err() {
        return raw.to_string();
    }
    let Ok(mut out) = reqwest::Url::parse(base) else {
        return raw.to_string();
    };
    out.set_path("/image");
    out.query_pairs_mut().append_pair("u", raw);
    out.to_string()
}

#[tauri::command(rename_all = "snake_case")]
pub fn image_proxy_base() -> String {
    base_url()
}

#[tauri::command(rename_all = "snake_case")]
pub fn image_proxy_url(url: String) -> String {
    proxy_url(&url)
}

#[derive(Debug, Deserialize)]
struct ProxyQuery {
    u: String,
}

fn error_response(status: StatusCode, message: &str) -> Response {
    (status, message.to_string()).into_response()
}

#[derive(Clone, Copy)]
struct ClientRange {
    start: u64,
    end: Option<u64>,
}

fn parse_client_range(headers: &HeaderMap) -> Option<ClientRange> {
    let value = headers.get(header::RANGE)?.to_str().ok()?;
    let value = value.strip_prefix("bytes=")?.trim();
    if value.contains(',') {
        return None;
    }
    let (start, end) = value.split_once('-')?;
    let start = start.trim().parse::<u64>().ok()?;
    let end = if end.trim().is_empty() {
        None
    } else {
        Some(end.trim().parse::<u64>().ok()?)
    };
    if end.is_some_and(|end| end < start) {
        return None;
    }
    Some(ClientRange { start, end })
}

fn slice_range(total: u64, range: ClientRange) -> Option<(usize, usize)> {
    if total == 0 || range.start >= total {
        return None;
    }
    let end = range.end.unwrap_or(total - 1).min(total - 1);
    Some((range.start as usize, end as usize))
}

fn bytes_response(bytes: Bytes, mime: &str, range: Option<ClientRange>) -> Response {
    let total = bytes.len() as u64;
    if let Some(range) = range {
        let Some((start, end)) = slice_range(total, range) else {
            return (
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{total}"))],
            )
                .into_response();
        };
        let len = end - start + 1;
        return (
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, mime.to_string()),
                (header::CONTENT_LENGTH, len.to_string()),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{end}/{total}"),
                ),
                (header::CACHE_CONTROL, "private, max-age=300".to_string()),
            ],
            Body::from(bytes.slice(start..=end)),
        )
            .into_response();
    }
    (
        [
            (header::CONTENT_TYPE, mime.to_string()),
            (header::CONTENT_LENGTH, total.to_string()),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::CACHE_CONTROL, "private, max-age=300".to_string()),
        ],
        Body::from(bytes),
    )
        .into_response()
}

fn stream_response(
    body: impl futures_util::Stream<Item = Result<Bytes, reqwest::Error>> + Send + 'static,
    mime: &str,
    len: u64,
    range: Option<ClientRange>,
) -> Response {
    if let Some(range) = range {
        let Some((start, end)) = slice_range(len, range) else {
            return (
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{len}"))],
            )
                .into_response();
        };
        let end = end as u64;
        let total = len;
        let len = end - start as u64 + 1;
        return (
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, mime.to_string()),
                (header::CONTENT_LENGTH, len.to_string()),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (
                    header::CONTENT_RANGE,
                    format!("bytes {}-{end}/{total}", start),
                ),
                (header::CACHE_CONTROL, "private, max-age=300".to_string()),
            ],
            Body::from_stream(body),
        )
            .into_response();
    }
    (
        [
            (header::CONTENT_TYPE, mime.to_string()),
            (header::CONTENT_LENGTH, len.to_string()),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::CACHE_CONTROL, "private, max-age=300".to_string()),
        ],
        Body::from_stream(body),
    )
        .into_response()
}

fn content_type_of(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or(s).trim().to_string())
}

fn content_range_total(headers: &HeaderMap) -> Option<u64> {
    let value = headers.get(header::CONTENT_RANGE)?.to_str().ok()?;
    let (_, total) = value.rsplit_once('/')?;
    total.parse().ok()
}

async fn fetch_full(url: &reqwest::Url) -> Result<(reqwest::StatusCode, HeaderMap, Bytes), String> {
    let resp = client()
        .get(url.clone())
        .send()
        .await
        .map_err(|e| format!("请求远端图片失败: {e}"))?;
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取远端图片失败: {e}"))?;
    Ok((status, headers, bytes))
}

fn from_full(
    status: reqwest::StatusCode,
    headers: HeaderMap,
    bytes: Bytes,
    client_range: Option<ClientRange>,
) -> Response {
    if !status.is_success() {
        return error_response(
            StatusCode::BAD_GATEWAY,
            &format!("远端图片返回 HTTP {status}"),
        );
    }
    let info = match parse_image_header(&bytes) {
        Ok(Some(info)) if info.end() <= bytes.len() as u64 => Some(info),
        _ => None,
    };
    if let Some(info) = info {
        let start = info.real_offset as usize;
        let end = info.end() as usize;
        return bytes_response(bytes.slice(start..end), info.mime, client_range);
    }
    let mime = content_type_of(&headers).unwrap_or_else(|| "application/octet-stream".into());
    bytes_response(bytes, &mime, client_range)
}

async fn proxy_image(Query(query): Query<ProxyQuery>, headers: HeaderMap) -> Response {
    let client_range = parse_client_range(&headers);
    let url = match validate_remote(&query.u) {
        Ok(url) => url,
        Err(message) => {
            // 外域图片（用户在正文里贴的直链）不经过代理抓取，直接 302 回原地址；
            // 只有配置里的图床域名才会被读取并剥封面。
            if query.u.starts_with("http://") || query.u.starts_with("https://") {
                return Redirect::temporary(&query.u).into_response();
            }
            return error_response(StatusCode::BAD_REQUEST, &message);
        }
    };

    // 浏览器地址栏直接打开本地代理链接时只给封面；WebView 里的图片子资源
    // 才继续走 APP15 解析取真图。这样复制出去的图片链接不会泄露原图。
    if is_document_navigation(&headers) {
        return bytes_response(Bytes::from_static(COVER), "image/jpeg", None);
    }
    let url = cache_busted_url(&url);

    // 先取头部：有 APP15 的图种只需 64KB 就能定位真实图片起点。
    let prefix = client()
        .get(url.clone())
        .header(header::RANGE, format!("bytes=0-{}", PREFIX_BYTES - 1))
        .send()
        .await;
    let prefix = match prefix {
        Ok(resp) => resp,
        Err(e) => return error_response(StatusCode::BAD_GATEWAY, &format!("请求远端图片失败: {e}")),
    };
    let prefix_status = prefix.status();
    let prefix_headers = prefix.headers().clone();
    let prefix_bytes = match prefix.bytes().await {
        Ok(bytes) => bytes,
        Err(e) => return error_response(StatusCode::BAD_GATEWAY, &format!("读取远端图片失败: {e}")),
    };

    // 远端不支持 Range：prefix 实际就是完整响应。
    if prefix_status == reqwest::StatusCode::OK {
        return from_full(prefix_status, prefix_headers, prefix_bytes, client_range);
    }
    if prefix_status != reqwest::StatusCode::PARTIAL_CONTENT {
        return error_response(
            StatusCode::BAD_GATEWAY,
            &format!("远端图片返回 HTTP {prefix_status}"),
        );
    }

    let total = content_range_total(&prefix_headers).unwrap_or(u64::MAX);
    let info: Option<ImageInfo> = match parse_image_header(&prefix_bytes) {
        Ok(info) => info,
        Err(_) => None,
    };
    let Some(info) = info else {
        // 旧普通图：Range 只拿到前 64KB，需要再取完整内容。
        return match fetch_full(&url).await {
            Ok((status, headers, bytes)) => {
                from_full(status, headers, bytes, client_range)
            }
            Err(message) => error_response(StatusCode::BAD_GATEWAY, &message),
        };
    };
    if info.end() > total {
        return error_response(StatusCode::BAD_GATEWAY, "远端图片标记长度越界");
    }

    // 浏览器给代理的 Range 是相对真实图片的；先换算成远端文件的绝对区间。
    let (real_start, real_end) = match client_range {
        Some(range) => {
            let Some((start, end)) = slice_range(info.real_len, range) else {
                return (
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [(header::CONTENT_RANGE, format!("bytes */{}", info.real_len))],
                )
                    .into_response();
            };
            (start as u64, end as u64)
        }
        None => (0, info.real_len.saturating_sub(1)),
    };
    // 真实图片只用 Range 取目标段，响应体直接流给 WebView。
    let range = format!(
        "bytes={}-{}",
        info.real_offset + real_start,
        info.real_offset + real_end
    );
    let resp = match client()
        .get(url)
        .header(header::RANGE, range)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(e) => return error_response(StatusCode::BAD_GATEWAY, &format!("请求真实图片失败: {e}")),
    };
    if resp.status() == reqwest::StatusCode::PARTIAL_CONTENT {
        return stream_response(resp.bytes_stream(), info.mime, info.real_len, client_range);
    }
    if resp.status() == reqwest::StatusCode::OK {
        // 服务端忽略 Range，回退到完整解析。
        return match resp.bytes().await {
            Ok(bytes) => from_full(reqwest::StatusCode::OK, HeaderMap::new(), bytes, client_range),
            Err(e) => error_response(StatusCode::BAD_GATEWAY, &format!("读取真实图片失败: {e}")),
        };
    }
    error_response(
        StatusCode::BAD_GATEWAY,
        &format!("真实图片返回 HTTP {}", resp.status()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_imagebed_host() {
        assert!(validate_remote("https://evil.example/x.jpg").is_err());
        assert!(validate_remote("file:///etc/passwd").is_err());
        assert!(validate_remote("http://127.0.0.1/x.jpg").is_ok());
    }

    #[test]
    fn proxy_url_keeps_foreign_urls_untouched() {
        let old = "https://evil.example/x.jpg";
        assert_eq!(proxy_url(old), old);
    }

    #[test]
    fn proxy_url_encodes_query() {
        // 测试环境没有启动代理时 base 为空，函数应原样返回；这里只验证不 panic。
        let _ = proxy_url("http://127.0.0.1:1/x.jpg?a=b");
    }

    #[test]
    fn document_navigation_is_detected() {
        let mut headers = HeaderMap::new();
        assert!(!is_document_navigation(&headers));
        headers.insert("sec-fetch-mode", "navigate".parse().unwrap());
        assert!(is_document_navigation(&headers));
        headers.clear();
        headers.insert("sec-fetch-dest", "document".parse().unwrap());
        assert!(is_document_navigation(&headers));
    }

    #[test]
    fn cache_busts_presigned_urls_are_not_touched() {
        let url = reqwest::Url::parse("https://img.example/x.jpg?X-Amz-Signature=abc").unwrap();
        assert_eq!(cache_busted_url(&url).query(), Some("X-Amz-Signature=abc"));
        let url = reqwest::Url::parse("https://img.example/x.jpg").unwrap();
        assert_eq!(cache_busted_url(&url).query(), Some("sfmmm_proxy=1.2.15"));
    }

    #[tokio::test]
    async fn proxy_strips_cover_and_passes_old_image() {
        use axum::response::IntoResponse;
        use axum::routing::get;

        fn ranged(body: Bytes, headers: HeaderMap) -> Response {
            let total = body.len() as u64;
            let range = headers
                .get(header::RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("bytes="))
                .and_then(|v| v.split_once('-'));
            let Some((start, end)) = range else {
                return ([(header::CONTENT_TYPE, "image/jpeg")], body).into_response();
            };
            let start: u64 = match start.parse::<u64>() {
                Ok(v) => v,
                Err(_) => return StatusCode::RANGE_NOT_SATISFIABLE.into_response(),
            };
            let end: u64 = match end.parse::<u64>() {
                Ok(v) => v.min(total.saturating_sub(1)),
                Err(_) => total.saturating_sub(1),
            };
            if start >= total || total == 0 {
                return StatusCode::RANGE_NOT_SATISFIABLE.into_response();
            }
            let slice = body.slice(start as usize..=end as usize);
            (
                StatusCode::PARTIAL_CONTENT,
                [
                    (header::CONTENT_TYPE, "image/jpeg".to_string()),
                    (
                        header::CONTENT_RANGE,
                        format!("bytes {start}-{end}/{total}"),
                    ),
                    (header::CONTENT_LENGTH, slice.len().to_string()),
                ],
                slice,
            )
                .into_response()
        }

        let dir = std::env::temp_dir().join(format!(
            "sfmmm-image-proxy-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let true_bytes = {
            let mut v = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
            v.extend_from_slice(b"proxy-true-image");
            v
        };
        let true_file = dir.join("true.png");
        std::fs::write(&true_file, &true_bytes).unwrap();
        let poly_file = dir.join("cover.jpg");
        crate::db::image_polyglot::build_image_polyglot(&true_file, &poly_file).unwrap();
        let poly_bytes = Bytes::from(std::fs::read(&poly_file).unwrap());
        let old_bytes = Bytes::from_static(crate::db::image_polyglot::COVER);

        let fake_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let fake_addr = fake_listener.local_addr().unwrap();
        let fake_app = Router::new()
            .route(
                "/poly",
                get({
                    let body = poly_bytes.clone();
                    move |headers: HeaderMap| {
                        let body = body.clone();
                        async move { ranged(body, headers) }
                    }
                }),
            )
            .route(
                "/old",
                get({
                    let body = old_bytes.clone();
                    move |headers: HeaderMap| {
                        let body = body.clone();
                        async move { ranged(body, headers) }
                    }
                }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(fake_listener, fake_app).await;
        });

        let proxy_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(proxy_listener, router()).await;
        });

        let proxy_call = |remote: String| {
            let mut url = reqwest::Url::parse(&format!("http://{proxy_addr}/image")).unwrap();
            url.query_pairs_mut().append_pair("u", &remote);
            url.to_string()
        };

        let poly_resp = reqwest::get(proxy_call(format!("http://{fake_addr}/poly")))
            .await
            .unwrap();
        assert_eq!(poly_resp.status(), reqwest::StatusCode::OK);
        assert_eq!(
            poly_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/png"
        );
        let got = poly_resp.bytes().await.unwrap();
        assert_eq!(got.as_ref(), true_bytes.as_slice());

        let range_resp = reqwest::Client::new()
            .get(proxy_call(format!("http://{fake_addr}/poly")))
            .header(header::RANGE, "bytes=0-9")
            .send()
            .await
            .unwrap();
        assert_eq!(range_resp.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            range_resp.headers().get(header::CONTENT_RANGE).unwrap(),
            format!("bytes 0-9/{}", true_bytes.len()).as_str()
        );
        assert_eq!(
            range_resp.bytes().await.unwrap().as_ref(),
            &true_bytes[..10]
        );

        let old_range_resp = reqwest::Client::new()
            .get(proxy_call(format!("http://{fake_addr}/old")))
            .header(header::RANGE, "bytes=0-9")
            .send()
            .await
            .unwrap();
        assert_eq!(old_range_resp.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            old_range_resp.headers().get(header::CONTENT_RANGE).unwrap(),
            format!("bytes 0-9/{}", crate::db::image_polyglot::COVER.len()).as_str()
        );
        assert_eq!(
            old_range_resp.bytes().await.unwrap().as_ref(),
            &crate::db::image_polyglot::COVER[..10]
        );

        let old_resp = reqwest::get(proxy_call(format!("http://{fake_addr}/old")))
            .await
            .unwrap();
        assert_eq!(old_resp.status(), reqwest::StatusCode::OK);
        assert_eq!(
            old_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/jpeg"
        );
        let got_old = old_resp.bytes().await.unwrap();
        assert_eq!(got_old.as_ref(), crate::db::image_polyglot::COVER);

        // 浏览器地址栏打开同一个代理链接时，只返回封面，不泄露真图。
        let nav_resp = reqwest::Client::new()
            .get(proxy_call(format!("http://{fake_addr}/poly")))
            .header("sec-fetch-mode", "navigate")
            .send()
            .await
            .unwrap();
        assert_eq!(nav_resp.status(), reqwest::StatusCode::OK);
        assert_eq!(
            nav_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/jpeg"
        );
        assert_eq!(
            nav_resp.bytes().await.unwrap().as_ref(),
            crate::db::image_polyglot::COVER
        );

        let _ = std::fs::remove_dir_all(dir);
    }
}
