//! 图片图种本地代理。
//!
//! WebView 只访问 `http://127.0.0.1:<port>/image?u=<远端文件 URL>`：
//! - 代理先取远端前 64KB，读 APP15 标记；
//! - 有标记就按 Range 只取真实图片并流式回给 WebView；
//! - 没标记（旧普通图）就原样透传远端内容。
//!
//! 代理只允许配置里的图床线路域名与云 API 线路域名（新版文件先由 API 域名
//! 返回，再由服务端 307 到 R2 图床），避免变成任意 URL 的 SSRF 入口。

use std::net::TcpListener;
use std::sync::OnceLock;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::Query;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::get;
use axum::Router;
use futures_util::StreamExt;
use serde::Deserialize;

use crate::db::cdn;
use crate::db::image_polyglot::{parse_image_header, ImageInfo, COVER, MAGIC};

const PREFIX_BYTES: u64 = 64 * 1024;
/// 建连超时：只负责“连不上”，不负责传输。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 头部/64KB 前缀请求的整请求上限；防止远端只连不回。
const META_TIMEOUT: Duration = Duration::from_secs(30);
/// 真实图片流 / 完整回退的单块停滞上限；大图慢网只要仍在出数据就不会被掐断。
const STALL_TIMEOUT: Duration = Duration::from_secs(20);

static PROXY_BASE: OnceLock<String> = OnceLock::new();
/// 取头部与 64KB 前缀：允许整请求 30s 上限。
static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
/// 真实图片流：不设整请求总超时，避免大图/慢网被 30s 硬掐；由 STALL_TIMEOUT 兜底。
static STREAM_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn client() -> &'static reqwest::Client {
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(META_TIMEOUT)
            // 新版 `/api/user/files/` 会 307 到 R2 图床；只跟随目标仍在白名单内的
            // 跳转，非白名单地址保持不跟随，避免代理被跳到任意主机。
            .redirect(redirect_policy())
            .user_agent(crate::db::user_agent())
            .build()
            .expect("创建图片代理 HTTP 客户端失败")
    })
}

/// 真实图片流用的 client：不设整请求 timeout，由 `stall_guard` / `read_body_with_stall`
/// 按块检查；否则 20MB 图在慢网下会被 30s 总超时直接掐掉。
fn stream_client() -> &'static reqwest::Client {
    STREAM_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(redirect_policy())
            .user_agent(crate::db::user_agent())
            .build()
            .expect("创建图片流 HTTP 客户端失败")
    })
}

/// 最多跟随 5 跳；每一跳都重新走 `validate_remote` 的 scheme / 凭据 / 域名检查。
fn redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            attempt.stop()
        } else if validate_remote(attempt.url().as_str()).is_ok() {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}

/// 图片实际可能落在两类域名：
/// - 图床线路（历史图片与 R2 对象的直接域名）；
/// - 云 API 线路（新版上传返回 `PUBLIC_BASE_URL/api/user/files/...`，
///   请求时再由服务端 307 到图床）。
fn allowed_bases() -> Vec<String> {
    let mut out = crate::api::configured_bases();
    for base in cdn::configured_lines() {
        crate::env_util::push_unique(&mut out, base);
    }
    out
}

fn origin_allowed_in(url: &reqwest::Url, bases: &[String]) -> bool {
    bases.iter().any(|base| {
        let Ok(base) = reqwest::Url::parse(base) else {
            return false;
        };
        base.scheme().eq_ignore_ascii_case(url.scheme())
            && base.port_or_known_default() == url.port_or_known_default()
            && base
                .host_str()
                .map(|h| h.eq_ignore_ascii_case(url.host_str().unwrap_or("")))
                .unwrap_or(false)
    })
}

fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("127.0.0.1")
        || host.eq_ignore_ascii_case("localhost")
        || host == "[::1]"
        || host == "::1"
}

fn host_allowed(url: &reqwest::Url) -> bool {
    let host = url.host_str().unwrap_or("");
    if cfg!(test) && is_loopback_host(host) {
        return true;
    }
    origin_allowed_in(url, &allowed_bases())
}

fn path_allowed_in(url: &reqwest::Url, api_bases: &[String]) -> bool {
    // 只对 API 域名限制路径；图床域名只提供 /file/...，不额外限制。
    if origin_allowed_in(url, api_bases) {
        url.path().starts_with("/api/user/files/")
    } else {
        true
    }
}

fn path_allowed(url: &reqwest::Url) -> bool {
    path_allowed_in(url, &crate::api::configured_bases())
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
    // 生产环境不再维护 http 图床；本地回环开发/测试可继续用 http。
    if url.scheme().eq_ignore_ascii_case("http") && !is_loopback_host(host) {
        return Err("图片 URL 只允许 https（本地回环除外）".into());
    }
    if !host_allowed(&url) {
        return Err(format!("图片代理拒绝非图床域名: {host}"));
    }
    if !path_allowed(&url) {
        return Err(format!("图片代理拒绝非文件路径: {}", url.path()));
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
    body: impl futures_util::Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static,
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
    let resp = match tokio::time::timeout(META_TIMEOUT, stream_client().get(url.clone()).send()).await
    {
        Ok(Ok(resp)) => resp,
        Ok(Err(e)) => return Err(format!("请求远端图片失败: {e}")),
        Err(_) => {
            return Err(format!(
                "等待远端图片响应超时（{} 秒）",
                META_TIMEOUT.as_secs()
            ))
        }
    };
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = read_body_with_stall(resp).await?;
    Ok((status, headers, bytes))
}

/// 完整读取响应体，但每块之间受 `STALL_TIMEOUT` 约束；用于无法流式直出的回退路径。
async fn read_body_with_stall(resp: reqwest::Response) -> Result<Bytes, String> {
    let mut out = Vec::with_capacity(resp.content_length().unwrap_or(0) as usize);
    let mut stream = resp.bytes_stream();
    loop {
        match tokio::time::timeout(STALL_TIMEOUT, stream.next()).await {
            Ok(Some(Ok(chunk))) => out.extend_from_slice(&chunk),
            Ok(Some(Err(e))) => return Err(format!("读取远端图片失败: {e}")),
            Ok(None) => break,
            Err(_) => {
                return Err(format!(
                    "图片流停滞：{} 秒内未收到数据",
                    STALL_TIMEOUT.as_secs()
                ))
            }
        }
    }
    Ok(Bytes::from(out))
}

/// 给真实图片流加逐块停滞保护。`Body::from_stream` 在收到该错误时会中断响应，
/// WebView 侧表现为图片加载失败，而不是一直挂在“加载中”。
fn stall_guard(
    body: impl futures_util::Stream<Item = Result<Bytes, reqwest::Error>> + Send + 'static,
) -> impl futures_util::Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static {
    futures_util::stream::unfold(Box::pin(body), |mut body| async move {
        match tokio::time::timeout(STALL_TIMEOUT, body.next()).await {
            Ok(Some(Ok(bytes))) => Some((Ok(bytes), body)),
            Ok(Some(Err(e))) => Some((
                Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    e.to_string(),
                )),
                body,
            )),
            Ok(None) => None,
            Err(_) => Some((
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    format!("图片流停滞：{} 秒内未收到数据", STALL_TIMEOUT.as_secs()),
                )),
                body,
            )),
        }
    })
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
        // 有 APP15 标记但真实图长度越界：说明图种被截断/上传损坏，
        // 不能再把外层封面当普通图透传，否则用户只会看到“蔡徐坤”。
        Ok(Some(_)) => {
            return error_response(StatusCode::BAD_GATEWAY, "图片图种标记越界或文件不完整")
        }
        Err(e) => {
            // 只有确实带 SFMMMIMG1 标记的图种解析失败才 502；普通旧 JPEG
            // 的 APP 段不规范仍按旧行为透传，避免误伤存量图片。
            if bytes.windows(MAGIC.len()).any(|window| window == MAGIC.as_slice()) {
                return error_response(
                    StatusCode::BAD_GATEWAY,
                    &format!("图片图种解析失败: {e}"),
                );
            }
            None
        }
        Ok(None) => None,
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
            // 白名单 origin 但路径/凭据等不合格时返回错误，避免退回直链后只看到封面。
            let parsed = reqwest::Url::parse(&query.u).ok();
            let trusted_origin = parsed.as_ref().is_some_and(host_allowed);
            if !trusted_origin
                && (query.u.starts_with("http://") || query.u.starts_with("https://"))
            {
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
    // 真实图片流不设整请求超时；只对“等响应头”和“块间停滞”设上限。
    let send = stream_client()
        .get(url)
        .header(header::RANGE, range)
        .send();
    let resp = match tokio::time::timeout(META_TIMEOUT, send).await {
        Ok(Ok(resp)) => resp,
        Ok(Err(e)) => {
            return error_response(StatusCode::BAD_GATEWAY, &format!("请求真实图片失败: {e}"))
        }
        Err(_) => {
            return error_response(
                StatusCode::BAD_GATEWAY,
                &format!("等待真实图片响应超时（{} 秒）", META_TIMEOUT.as_secs()),
            )
        }
    };
    if resp.status() == reqwest::StatusCode::PARTIAL_CONTENT {
        return stream_response(
            stall_guard(resp.bytes_stream()),
            info.mime,
            info.real_len,
            client_range,
        );
    }
    if resp.status() == reqwest::StatusCode::OK {
        // 服务端忽略 Range，回退到完整解析。
        return match read_body_with_stall(resp).await {
            Ok(bytes) => from_full(reqwest::StatusCode::OK, HeaderMap::new(), bytes, client_range),
            Err(e) => error_response(StatusCode::BAD_GATEWAY, &e),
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
    fn whitelist_covers_api_and_imagebed_hosts() {
        // 新版上传返回 API 域名，读取时服务端再 307 到图床域名；两段都必须放行。
        let bases = vec![
            "https://api.example/api/user".to_string(),
            "https://img.example/file".to_string(),
        ];
        let api = reqwest::Url::parse("https://api.example/api/user/files/x.png").unwrap();
        let img = reqwest::Url::parse("https://img.example/file/x.png").unwrap();
        assert!(origin_allowed_in(&api, &bases));
        assert!(origin_allowed_in(&img, &bases));
        assert!(!origin_allowed_in(
            &reqwest::Url::parse("https://evil.example/x.png").unwrap(),
            &bases
        ));
        // 不再兼容 http 与自定义端口：降级/换端口都不是配置里的 origin。
        assert!(!origin_allowed_in(
            &reqwest::Url::parse("http://api.example/api/user/files/x.png").unwrap(),
            &bases
        ));
        assert!(!origin_allowed_in(
            &reqwest::Url::parse("https://api.example:8443/api/user/files/x.png").unwrap(),
            &bases
        ));
    }

    #[test]
    fn api_host_only_allows_file_paths() {
        let api_bases = vec!["https://api.example/api/user".to_string()];
        let file = reqwest::Url::parse("https://api.example/api/user/files/x.png").unwrap();
        let rpc = reqwest::Url::parse("https://api.example/api/user/rpc/x").unwrap();
        let img = reqwest::Url::parse("https://img.example/file/x.png").unwrap();
        assert!(path_allowed_in(&file, &api_bases));
        assert!(!path_allowed_in(&rpc, &api_bases));
        // 图床域名不属于 API origin，不套用 /api/user/files/ 前缀。
        assert!(path_allowed_in(&img, &api_bases));
    }

    #[test]
    fn configured_api_hosts_are_allowed() {
        // 构建期注入了 SFMMM_API_BASE 时，该域名必须直接通过白名单；
        // 干净克隆没有 .env 时列表为空，本测试不做断言。
        for base in crate::api::configured_bases() {
            let url = reqwest::Url::parse(&format!(
                "{}/files/x.png",
                base.trim_end_matches('/')
            ))
            .expect("API 文件地址应可解析");
            assert!(
                host_allowed(&url),
                "API origin 未进入图片代理白名单: {base}"
            );
        }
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
        use axum::response::{IntoResponse, Redirect};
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
            )
            // 模拟新版 `/api/user/files/` 在不同 host 上 307 到 R2 图床。
            // 用 localhost 与监听地址 127.0.0.1 制造跨 origin，覆盖真实链路。
            .route(
                "/redirect",
                get({
                    let port = fake_addr.port();
                    move || async move {
                        let location = format!("http://localhost:{port}/poly");
                        Redirect::temporary(&location)
                    }
                }),
            )
            // 模拟被篡改的远端把代理跳到非白名单主机。
            .route(
                "/redirect-evil",
                get(|| async { Redirect::temporary("https://evil.example/x.png") }),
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

        // 远端 307 到另一个白名单域名（API → 图床）时必须继续取回并剥封面，
        // 不能把 307 当成错误；否则真实图片仍会退化成封面。
        let redirect_resp = reqwest::get(proxy_call(format!("http://{fake_addr}/redirect")))
            .await
            .unwrap();
        assert_eq!(redirect_resp.status(), reqwest::StatusCode::OK);
        assert_eq!(
            redirect_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/png"
        );
        assert_eq!(
            redirect_resp.bytes().await.unwrap().as_ref(),
            true_bytes.as_slice()
        );

        // 跳转到非白名单主机时必须截断，避免代理变成 SSRF 跳板。
        let blocked = reqwest::get(proxy_call(format!("http://{fake_addr}/redirect-evil")))
            .await
            .unwrap();
        assert_eq!(blocked.status(), reqwest::StatusCode::BAD_GATEWAY);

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
