//! 云 API 客户端：桌面端不再直连 MySQL，所有云库操作经本地 Tauri 命令代理到
//! `${SFMMM_API_BASE}`（构建期从 `src-tauri/.env` 注入，运行时同名环境变量可覆盖）。
//! 基址不在代码里写死：构建或运行为空时会直接报「未配置」错误。
//!
//! 登录令牌只保存在 Rust 侧（应用配置目录的 `api_token` 文件），前端页面
//! 通过 Tauri command 间接使用，拿不到令牌本身。

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::Duration;

use crate::db::{db_err, ApiResponse, DbErrorKind};
use crate::env_util::{env_value, push_unique, split_bases};

const TOKEN_FILE: &str = "api_token";

static TOKEN: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static CONFIG_DIR: OnceLock<PathBuf> = OnceLock::new();
static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
static RECENT_FAILURE: AtomicBool = AtomicBool::new(false);
/// CLI 进程标记：让 UA 带上 `-cli`，服务端据此对 CLI 发布做独立限流。
/// GUI 不调用，保持原 UA 不受影响。
static CLI_MODE: AtomicBool = AtomicBool::new(false);

/// 仅在 CLI 入口调用：标记后续云请求使用带 `-cli` 的 UA。
pub fn set_cli_mode() {
    CLI_MODE.store(true, Ordering::Relaxed);
}

fn client_user_agent() -> String {
    let base = crate::db::user_agent();
    if CLI_MODE.load(Ordering::Relaxed) {
        // client_gate 按 `sfmmm/<版本>` 解析版本，遇到空格或 '(' 截断，
        // 因此把标记放在版本之后用空格分隔，不影响版本门禁。
        format!("{base} cli")
    } else {
        base
    }
}

pub fn recent_failure() -> bool {
    RECENT_FAILURE.load(Ordering::Relaxed)
}

pub fn mark_failure() {
    RECENT_FAILURE.store(true, Ordering::Relaxed);
}

pub fn mark_success() {
    RECENT_FAILURE.store(false, Ordering::Relaxed);
}

fn token_slot() -> &'static Mutex<Option<String>> {
    TOKEN.get_or_init(|| Mutex::new(None))
}

/// 客户端平台标记：Android 构建带 `X-Client-Platform: android`，
/// 服务端据此对手机端未登录请求做更严格的拦截；桌面端不带该头。
fn platform_headers() -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::new();
    if cfg!(target_os = "android") {
        headers.insert(
            reqwest::header::HeaderName::from_static("x-client-platform"),
            reqwest::header::HeaderValue::from_static("android"),
        );
    }
    headers
}

fn http() -> &'static reqwest::Client {
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(125))
            .default_headers(platform_headers())
            .user_agent(client_user_agent())
            .build()
            .expect("创建 API HTTP 客户端失败")
    })
}

fn upload_http() -> &'static reqwest::Client {
    static UPLOAD: OnceLock<reqwest::Client> = OnceLock::new();
    UPLOAD.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            // 大文件上传不设总超时（与旧下载引擎口径一致）
            .default_headers(platform_headers())
            .user_agent(client_user_agent())
            .build()
            .expect("创建上传 HTTP 客户端失败")
    })
}

// ── 接口线路（多域名 + IP 直连）──────────────────────────────
//
// 运营商会按域名拦截（同一 IP 直连正常），所以默认配多条线路：主域名 + 若干备用域名 +
// 裸 IP 直连，全部指向同一服务端。首次需要基址时并行探测一次 `/health`，可用且最快者
// 生效并落盘到配置目录的 `api_line`（与 `api_token` 同一套机制）；之后启动直接沿用，
// 不再探测。设置页可手动固定线路。
//
// 配置（线路 2..N 逗号分隔，去重保序）：
//   SFMMM_API_BASE      线路 1（主基址）
//   SFMMM_API_BASE_ALT  备用域名列表
//   SFMMM_API_BASE_IP   裸 IP 直连（服务端证书需含 IP SAN）

const LINE_FILE: &str = "api_line";
/// 单路探测超时：被拦截的域名会一直挂到超时，不能套用正常请求的 15s 连接超时。
const PROBE_TIMEOUT: Duration = Duration::from_millis(2500);

#[derive(Clone, Default)]
struct LineState {
    /// 生效线路基址；None = 尚未解析（按第一条线路兜底）
    active: Option<String>,
    /// 选择来源："auto"（首轮探测）或具体基址（用户手动固定）
    source: Option<String>,
    /// 首轮探测延迟（毫秒），按基址记录，仅供设置页展示
    latency: Vec<(String, Option<u64>)>,
}

static LINE: OnceLock<RwLock<LineState>> = OnceLock::new();
static LINE_RESOLVED: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();

fn line_state() -> &'static RwLock<LineState> {
    LINE.get_or_init(|| RwLock::new(LineState::default()))
}

/// 已配置的线路基址，顺序：线路 1 → 备用域名（按配置顺序）→ IP 直连。
pub fn configured_bases() -> Vec<String> {
    let mut out = Vec::new();
    if let Some(raw) = env_value("SFMMM_API_BASE", option_env!("SFMMM_API_BASE")) {
        for base in split_bases(&raw) {
            push_unique(&mut out, base);
        }
    }
    if let Some(raw) = env_value("SFMMM_API_BASE_ALT", option_env!("SFMMM_API_BASE_ALT")) {
        for base in split_bases(&raw) {
            push_unique(&mut out, base);
        }
    }
    if let Some(raw) = env_value("SFMMM_API_BASE_IP", option_env!("SFMMM_API_BASE_IP")) {
        for base in split_bases(&raw) {
            push_unique(&mut out, base);
        }
    }
    out
}

/// 日志/展示用的短名：域名（或 IP）。
fn describe_base(base: &str) -> String {
    reqwest::Url::parse(base)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .unwrap_or_else(|| base.to_string())
}

/// 当前生效线路（未解析时按第一条线路兜底），用于日志。
fn current_base() -> String {
    base_url()
}

fn set_active(base: &str, source: &str) {
    if let Ok(mut state) = line_state().write() {
        state.active = Some(base.to_string());
        state.source = Some(source.to_string());
    }
}

fn record_latency(results: &[(String, Option<u64>)]) {
    if let Ok(mut state) = line_state().write() {
        state.latency = results.to_vec();
    }
}

fn persist_line(base: &str) {
    let Some(dir) = CONFIG_DIR.get() else { return };
    if let Err(e) = std::fs::write(dir.join(LINE_FILE), base) {
        log::warn!("[api] 保存线路选择失败: {e}");
    }
}

fn clear_persisted_line() {
    if let Some(dir) = CONFIG_DIR.get() {
        let _ = std::fs::remove_file(dir.join(LINE_FILE));
    }
}

/// 云 API 基址：当前生效线路，未解析或该线路已不在配置里时回落到第一条线路。
pub fn base_url() -> String {
    let bases = configured_bases();
    let active = line_state().read().ok().and_then(|state| state.active.clone());
    match active {
        Some(base) if bases.iter().any(|b| b == &base) => base,
        _ => bases.into_iter().next().unwrap_or_default(),
    }
}

/// 取基址；首次调用会先解析线路（探测一次），未配置时给出可操作的错误。
async fn require_base() -> Result<String, String> {
    ensure_line().await;
    let base = base_url();
    if base.is_empty() {
        return Err(db_err(
            DbErrorKind::Network,
            "未配置云 API 基址：请在 src-tauri/.env 设置 SFMMM_API_BASE".to_string(),
        ));
    }
    Ok(base)
}

/// 确保线路已解析：已落盘/已切换过则直接返回，否则探测一次；并发调用共享同一结果。
pub async fn ensure_line() {
    LINE_RESOLVED
        .get_or_init(|| async {
            if line_state()
                .read()
                .map(|state| state.active.is_some())
                .unwrap_or(false)
            {
                return; // init() 已从 api_line 恢复（或本会话已手选）
            }
            apply_auto().await;
        })
        .await;
}

/// 自动模式：只有一条线路时不探测，多条时并行测速。
async fn apply_auto() {
    let bases = configured_bases();
    match bases.len() {
        0 => {}
        1 => set_active(&bases[0], "auto"),
        _ => probe_and_apply().await,
    }
}

async fn probe_health(client: &reqwest::Client, base: &str) -> Option<u64> {
    let start = std::time::Instant::now();
    let ok = client
        .get(format!("{base}/health"))
        .timeout(PROBE_TIMEOUT)
        .send()
        .await
        .map(|resp| resp.status().is_success())
        .unwrap_or(false);
    ok.then(|| start.elapsed().as_millis() as u64)
}

/// 并行探测全部线路：可用且最快者生效并落盘；全失败保持线路 1 且不落盘（下次启动重试）。
async fn probe_and_apply() {
    let bases = configured_bases();
    let client = http();
    let results: Vec<(String, Option<u64>)> = futures_util::future::join_all(
        bases
            .iter()
            .map(|base| async move { (base.clone(), probe_health(client, base).await) }),
    )
    .await;
    let best = pick_best(&results);
    log::info!(
        "[api] 线路探测：{} → {}",
        results
            .iter()
            .map(|(base, ms)| format!("{}={}", describe_base(base), fmt_ms(*ms)))
            .collect::<Vec<_>>()
            .join("，"),
        match &best {
            Some(base) => format!("使用 {}", describe_base(base)),
            None => "全部不可用，保持线路 1".to_string(),
        }
    );
    record_latency(&results);
    if let Some(base) = best {
        set_active(&base, "auto");
        persist_line(&base);
    }
}

fn fmt_ms(ms: Option<u64>) -> String {
    ms.map(|v| format!("{v}ms"))
        .unwrap_or_else(|| "不可用".to_string())
}

/// 从探测结果里挑最快且成功的线路（并列时保持列表顺序，即优先线路 1）。
fn pick_best(results: &[(String, Option<u64>)]) -> Option<String> {
    results
        .iter()
        .filter_map(|(base, ms)| ms.map(|ms| (base.clone(), ms)))
        .min_by_key(|(_, ms)| *ms)
        .map(|(base, _)| base)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiLineEntry {
    /// 线路基址（也是持久化与切换时使用的标识）
    pub base: String,
    /// 展示用域名 / IP
    pub host: String,
    pub latency_ms: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiLineStatus {
    /// 选择来源："auto" 或具体基址
    pub mode: String,
    /// 当前生效线路基址
    pub active: String,
    pub entries: Vec<ApiLineEntry>,
}

fn line_status() -> ApiLineStatus {
    let state = line_state().read().map(|s| s.clone()).unwrap_or_default();
    let bases = configured_bases();
    let active = state
        .active
        .clone()
        .filter(|base| bases.iter().any(|b| b == base))
        .or_else(|| bases.first().cloned())
        .unwrap_or_default();
    let entries = bases
        .iter()
        .map(|base| ApiLineEntry {
            base: base.clone(),
            host: describe_base(base),
            latency_ms: state
                .latency
                .iter()
                .find(|(b, _)| b == base)
                .and_then(|(_, ms)| *ms),
        })
        .collect();
    ApiLineStatus {
        mode: state.source.unwrap_or_else(|| "auto".to_string()),
        active,
        entries,
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn api_line_status() -> ApiLineStatus {
    ensure_line().await;
    line_status()
}

/// 手动切换接口线路：`auto` 重新探测一次；其它值必须是已配置的线路基址。
#[tauri::command(rename_all = "snake_case")]
pub async fn api_line_set(mode: String) -> Result<ApiLineStatus, String> {
    if mode == "auto" {
        log::info!("[api] 重新测速线路（手动选择自动）");
        clear_persisted_line();
        apply_auto().await;
    } else {
        if !configured_bases().iter().any(|base| base == &mode) {
            return Err(format!("未配置该线路: {mode}"));
        }
        log::info!(
            "[api] 手动切换线路: {} → {}",
            describe_base(&current_base()),
            describe_base(&mode)
        );
        set_active(&mode, &mode);
        persist_line(&mode);
    }
    Ok(line_status())
}

/// 启动时调用：记录配置目录并恢复上次保存的令牌。
pub fn init(config_dir: PathBuf) {
    let _ = std::fs::create_dir_all(&config_dir);
    let _ = CONFIG_DIR.set(config_dir.clone());
    let token_path = config_dir.join(TOKEN_FILE);
    if let Ok(token) = std::fs::read_to_string(&token_path) {
        let token = token.trim().to_string();
        if !token.is_empty() {
            *token_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(token);
        }
    }
    // 上次选定的接口线路：只认仍然配置着的线路，否则下次请求时重新探测
    if let Ok(raw) = std::fs::read_to_string(config_dir.join(LINE_FILE)) {
        let saved = raw.trim();
        if !saved.is_empty() && configured_bases().iter().any(|base| base == saved) {
            set_active(saved, saved);
            log::info!("[api] 沿用已保存的线路: {}", describe_base(saved));
        } else if !saved.is_empty() {
            // 这条线路在这个构建里已经不存在（换过服务端配置）：丢掉旧选择，下次重新探测
            clear_persisted_line();
        }
    }
}

fn token() -> Option<String> {
    token_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// CLI 专用：用环境变量 `SFMMM_TOKEN` 覆盖内存令牌，不写回 token 文件。
/// GUI 登录态只从文件读（`init`），CLI 显式传令牌时走这里，避免与 GUI 进程内存令牌不同步。
pub fn set_token(token: &str) {
    let token = token.trim();
    if token.is_empty() {
        return;
    }
    *token_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(token.to_string());
}

/// 当前配置目录（`init` 之后可用）。CLI 用它定位与 GUI 同址的 token/config.db。
pub fn config_dir() -> Option<PathBuf> {
    CONFIG_DIR.get().cloned()
}

/// 供通知长连接读取当前令牌（前端永远拿不到令牌本身）。
pub(crate) fn token_snapshot() -> Option<String> {
    token()
}

fn save_token(token: &str) {
    *token_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(token.to_string());
    // 登录/切换账号：唤醒通知长连接监督任务，用新令牌重连
    crate::notify_ws::on_auth_changed();
    let Some(dir) = CONFIG_DIR.get() else {
        return;
    };
    let path = dir.join(TOKEN_FILE);
    let tmp = dir.join(format!("{TOKEN_FILE}.tmp"));
    if std::fs::write(&tmp, token).is_ok() {
        // Windows 上 rename 覆盖已存在文件可能失败：先删再试
        if std::fs::rename(&tmp, &path).is_err() {
            let _ = std::fs::remove_file(&path);
            let _ = std::fs::rename(&tmp, &path);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
    }
}

pub fn clear_token() {
    *token_slot().lock().unwrap_or_else(|e| e.into_inner()) = None;
    // 退出登录/令牌失效：让长连接立即断开，避免继续用已作废令牌
    crate::notify_ws::on_auth_changed();
    if let Some(dir) = CONFIG_DIR.get() {
        let _ = std::fs::remove_file(dir.join(TOKEN_FILE));
    }
}

pub fn has_token() -> bool {
    token().is_some()
}

/// 通用 RPC：返回原始 JSON。
/// RPC 结果：允许 304（内容未变）作为正常返回，调用方据此复用本地缓存。
pub struct RpcOutcome {
    pub not_modified: bool,
    pub etag: Option<String>,
    pub value: Option<Value>,
}

pub async fn rpc_raw(command: &str, args: Value) -> Result<Value, String> {
    match rpc_raw_etag(command, args, None).await? {
        RpcOutcome { value: Some(value), .. } => Ok(value),
        RpcOutcome { value: None, .. } => Err(db_err(DbErrorKind::Network, "云服务响应为空".to_string())),
    }
}

/// 带 ETag 的 RPC：发送 If-None-Match，服务端回 304 时不解析响应体。
pub async fn rpc_raw_etag(
    command: &str,
    args: Value,
    etag: Option<String>,
) -> Result<RpcOutcome, String> {
    if crate::db::offline_dev() {
        return Err(crate::db::offline_dev_err());
    }
    let url = format!("{}/rpc/{command}", require_base().await?);
    // 传输信封：密钥可用时请求体整体加密；信封本身即「新版客户端」能力标记，
    // 服务端据此决定是否加密响应（旧版客户端始终收到明文，完全兼容）。
    let body = crate::xport::seal_args(&args).unwrap_or_else(|| args.clone());
    let mut req = http().post(url).json(&body);
    if let Some(tok) = token() {
        req = req.bearer_auth(tok);
    }
    if let Some(tag) = etag.as_deref() {
        req = req.header(reqwest::header::IF_NONE_MATCH, tag);
    }
    let resp = req.send().await.map_err(|e| {
        mark_failure();
        log::warn!("[api] {command} 请求失败: {e}");
        db_err(
            DbErrorKind::Network,
            format!("无法连接云服务（{}）", describe_reqwest_err(&e)),
        )
    })?;

    let status = resp.status();
    let etag_header = resp
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    if status == reqwest::StatusCode::NOT_MODIFIED {
        mark_success();
        return Ok(RpcOutcome {
            not_modified: true,
            etag: etag_header,
            value: None,
        });
    }
    let text = resp.text().await.unwrap_or_default();

    if status.is_success() {
        mark_success();
        let value: Value = serde_json::from_str(&text)
            .map_err(|e| db_err(DbErrorKind::Network, format!("云服务响应格式异常: {e}")))?;
        let value = crate::xport::unwrap_response(value)
            .map_err(|e| db_err(DbErrorKind::Network, format!("云服务响应解封失败: {e}")))?;

        // 登录/注册成功：保存令牌并从返回体移除，前端页面永远看不到
        if matches!(command, "db_login" | "db_register" | "db_legacy_login") {
            let token = value
                .get("data")
                .and_then(|d| d.get("token"))
                .and_then(|t| t.as_str())
                .map(str::to_string);
            if let Some(tok) = token {
                save_token(&tok);
            }
            let mut value = value;
            if let Some(data) = value.get_mut("data").and_then(|d| d.as_object_mut()) {
                data.remove("token");
            }
            return Ok(RpcOutcome { not_modified: false, etag: etag_header, value: Some(value) });
        }
        return Ok(RpcOutcome { not_modified: false, etag: etag_header, value: Some(value) });
    }

    // 非 2xx：服务端统一返回 { error, code }（新版客户端场景下可能被信封包裹）
    mark_failure();
    let parsed = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| crate::xport::unwrap_response(v).ok());
    let error = parsed
        .as_ref()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()))
        .map(str::to_string)
        .unwrap_or_else(|| format!("云服务返回 HTTP {status}"));
    let error_code = parsed
        .as_ref()
        .and_then(|v| v.get("code").and_then(Value::as_str));

    if status == reqwest::StatusCode::UNAUTHORIZED {
        // 令牌失效：清掉，后续请求以匿名身份失败/降级
        clear_token();
        return Err(db_err(DbErrorKind::AuthFailed, error));
    }
    if status == reqwest::StatusCode::UPGRADE_REQUIRED {
        // 426 是服务端版本门禁，不是普通网络失败：单独类别让前端弹全局升级窗，
        // 而不是在页面里显示一条可重试的“网络错误”。服务端已正常响应，不能
        // 把网络指示灯打成故障。
        mark_success();
        log::warn!("[api] {command} 返回 426: {error}");
        return Err(db_err(DbErrorKind::ClientOutdated, error));
    }
    if status == reqwest::StatusCode::FORBIDDEN && error_code == Some("CLIENT_PUBLISH_OUTDATED") {
        // 发布门禁是 403，不是 426；保留独立类别，前端既不弹全局升级窗，
        // 也不会把这次策略拒绝误判成网络故障。
        mark_success();
        log::warn!("[api] {command} 返回发布门禁 403: {error}");
        return Err(db_err(DbErrorKind::PublishOutdated, error));
    }
    log::warn!("[api] {command} 返回 {status}: {error}");
    Err(error)
}

/// 通用 RPC：反序列化为 ApiResponse。
pub async fn rpc_command(command: &str, args: Value) -> Result<ApiResponse, String> {
    let value = rpc_raw(command, args).await?;
    serde_json::from_value(value)
        .map_err(|e| db_err(DbErrorKind::Network, format!("云服务响应解析失败: {e}")))
}

/// 泛型 RPC（给本地混合流程取 data 用）。
pub async fn rpc_data<T: DeserializeOwned>(command: &str, args: Value) -> Result<T, String> {
    let value = rpc_raw(command, args).await?;
    if value.get("success").and_then(|s| s.as_bool()) == Some(false) {
        let msg = value
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("云服务返回失败");
        return Err(msg.to_string());
    }
    let data = value.get("data").cloned().unwrap_or(Value::Null);
    serde_json::from_value(data)
        .map_err(|e| db_err(DbErrorKind::Network, format!("云服务数据解析失败: {e}")))
}

/// 公共客户端策略（不走 RPC 门禁，旧客户端也能读）。
pub async fn client_policy() -> Result<Value, String> {
    let url = format!("{}/client-policy", require_base().await?);
    let resp = http()
        .get(url)
        .send()
        .await
        .map_err(|e| {
            db_err(
                DbErrorKind::Network,
                format!("无法连接云服务（{}）", describe_reqwest_err(&e)),
            )
        })?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(db_err(
            DbErrorKind::Network,
            format!("客户端策略接口 HTTP {status}: {text}"),
        ));
    }
    serde_json::from_str(&text)
        .map_err(|e| db_err(DbErrorKind::Network, format!("客户端策略响应格式异常: {e}")))
}

/// 上传进度回调类型。
pub type UploadProgressFn = std::sync::Arc<dyn Fn(u64, u64) + Send + Sync + 'static>;

fn upload_mime(file_name: &str, folder: &str) -> &'static str {
    // 评论附件全类型放开：一律按二进制下载，避免 .html/.svg 等被浏览器内联渲染。
    if folder == "sfm/logs" || folder.starts_with("sfm/logs/") {
        return "application/octet-stream";
    }
    match file_name
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "zip" => "application/zip",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

/// RFC 5987 的 `filename*` 编码（不引入额外依赖）。
fn rfc5987_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
            )
        {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn upload_error_text(status: reqwest::StatusCode, text: &str) -> String {
    serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string))
        .unwrap_or_else(|| format!("上传失败：HTTP {status}"))
}

/// 上传路径也认 426，避免旧客户端只在上传时看到一条普通网络错误。
/// 但 426 并非都等于「客户端版本过旧」：服务端在关闭旧版中转上传时也返回 426
/// （code=UPGRADE_REQUIRED），那种情况不能再弹全屏升级窗，否则会把 R2 故障
/// 误报成客户端需要更新。
fn upload_api_err(status: reqwest::StatusCode, text: &str) -> String {
    let error = upload_error_text(status, text);
    let client_outdated = status == reqwest::StatusCode::UPGRADE_REQUIRED
        && serde_json::from_str::<Value>(text)
            .ok()
            .and_then(|v| v.get("code").and_then(Value::as_str).map(str::to_string))
            .as_deref()
            == Some("CLIENT_OUTDATED");
    let kind = if client_outdated {
        DbErrorKind::ClientOutdated
    } else {
        DbErrorKind::Network
    };
    db_err(kind, error)
}

/// 预签名直传：服务端只签发一次性 PUT 地址，文件本体由客户端直飞 R2。
/// 旧服务端无该接口（404/405）时返回 `Ok(None)`，由调用方回退到 multipart 中转。
async fn upload_file_direct(
    file_path: &str,
    file_name: &str,
    folder: &str,
    total: u64,
    on_progress: Option<UploadProgressFn>,
) -> Result<Option<ApiResponse>, String> {
    let base = require_base().await?;
    let payload = serde_json::json!({ "name": file_name, "size": total, "folder": folder });
    let mut req = upload_http()
        .post(format!("{base}/upload/presign"))
        .timeout(Duration::from_secs(30))
        .json(&payload);
    if let Some(tok) = token() {
        req = req.bearer_auth(tok);
    }
    let resp = req.send().await.map_err(|e| {
        db_err(
            DbErrorKind::Network,
            format!("直传签名失败: {}", describe_reqwest_err(&e)),
        )
    })?;
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND || status == reqwest::StatusCode::METHOD_NOT_ALLOWED {
        return Ok(None);
    }
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        if status == reqwest::StatusCode::UNAUTHORIZED {
            clear_token();
        }
        return Err(upload_api_err(status, &text));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|e| db_err(DbErrorKind::Network, format!("直传签名响应异常: {e}")))?;
    let data = value.get("data").cloned().unwrap_or(Value::Null);
    let upload_url = data
        .get("upload_url")
        .and_then(Value::as_str)
        .ok_or_else(|| db_err(DbErrorKind::Network, "直传签名缺少上传地址".to_string()))?
        .to_string();
    let object_key = data
        .get("object_key")
        .and_then(Value::as_str)
        .ok_or_else(|| db_err(DbErrorKind::Network, "直传签名缺少对象路径".to_string()))?
        .to_string();

    let file = tokio::fs::File::open(file_path)
        .await
        .map_err(|e| format!("打开待上传文件失败: {e}"))?;
    let body = reqwest::Body::wrap_stream(file_stream(file, total, on_progress));
    let mut put = upload_http()
        .put(&upload_url)
        .header(reqwest::header::CONTENT_LENGTH, total)
        .header(reqwest::header::CONTENT_TYPE, upload_mime(file_name, folder));
    if folder == "sfm/logs" || folder.starts_with("sfm/logs/") {
        // 对象存储侧也固定为附件下载；文件名只用于下载时的展示。
        let encoded = rfc5987_encode(file_name);
        put = put.header(
            reqwest::header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"attachment\"; filename*=UTF-8''{encoded}"),
        );
    }
    let put = put.body(body).send();
    let put_resp = match tokio::time::timeout(Duration::from_secs(1800), put).await {
        Ok(Ok(resp)) => resp,
        Ok(Err(e)) => {
            abandon_direct_upload(&object_key).await;
            return Err(db_err(
                DbErrorKind::Network,
                format!("直传失败: {}", describe_reqwest_err(&e)),
            ));
        }
        Err(_) => {
            abandon_direct_upload(&object_key).await;
            return Err(db_err(DbErrorKind::Network, "直传超时（30 分钟）"));
        }
    };
    if !put_resp.status().is_success() {
        let status = put_resp.status();
        abandon_direct_upload(&object_key).await;
        return Err(db_err(
            DbErrorKind::Network,
            format!("直传失败：HTTP {status}"),
        ));
    }

    let mut req = upload_http()
        .post(format!("{base}/upload/complete"))
        .timeout(Duration::from_secs(60))
        .json(&serde_json::json!({ "object_key": object_key }));
    if let Some(tok) = token() {
        req = req.bearer_auth(tok);
    }
    let resp = req.send().await.map_err(|e| {
        db_err(
            DbErrorKind::Network,
            format!("直传登记失败: {}", describe_reqwest_err(&e)),
        )
    })?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(upload_api_err(status, &text));
    }
    serde_json::from_str::<ApiResponse>(&text)
        .map(Some)
        .map_err(|e| db_err(DbErrorKind::Network, format!("直传登记响应异常: {e}")))
}

/// 直传失败/取消时尽力清理服务端预占与半成品对象（失败不影响主流程报错）。
async fn abandon_direct_upload(object_key: &str) {
    let Ok(base) = require_base().await else {
        return;
    };
    let mut req = upload_http()
        .post(format!("{base}/upload/abandon"))
        .timeout(Duration::from_secs(15))
        .json(&serde_json::json!({ "object_key": object_key }));
    if let Some(tok) = token() {
        req = req.bearer_auth(tok);
    }
    let _ = req.send().await;
}

/// 上传本地文件。优先预签名直传（不经服务器转发），旧服务端回退 multipart 中转。
/// `on_progress(loaded, total)` 用于 UI 进度。
pub async fn upload_file(
    file_path: String,
    file_name: String,
    folder: String,
    channel: Option<String>,
    upload_name_type: Option<String>,
    upload_id: Option<String>,
    on_progress: Option<UploadProgressFn>,
) -> Result<ApiResponse, String> {
    upload_file_with_limit(
        file_path,
        file_name,
        folder,
        channel,
        upload_name_type,
        upload_id,
        on_progress,
        20 * 1024 * 1024,
    )
    .await
}

/// 与 `upload_file` 相同，但允许调用方指定单文件上限（日志附件用 2 MiB）。
pub async fn upload_file_with_limit(
    file_path: String,
    file_name: String,
    folder: String,
    channel: Option<String>,
    upload_name_type: Option<String>,
    upload_id: Option<String>,
    on_progress: Option<UploadProgressFn>,
    max_bytes: u64,
) -> Result<ApiResponse, String> {
    if crate::db::offline_dev() {
        return Err(crate::db::offline_dev_err());
    }
    let meta = tokio::fs::metadata(&file_path)
        .await
        .map_err(|e| format!("读取待上传文件失败: {e}"))?;
    let total = meta.len();
    if total == 0 || total > max_bytes {
        return Err(format!(
            "待上传文件为空或超过 {} MiB 上限",
            max_bytes / (1024 * 1024)
        ));
    }
    // 优先直传 R2：文件本体不经过 HK；旧服务端返回 Ok(None) 时回退 multipart 中转。
    match upload_file_direct(
        &file_path,
        &file_name,
        &folder,
        total,
        on_progress.clone(),
    )
    .await
    {
        Ok(Some(response)) => return Ok(response),
        Ok(None) => {}
        Err(error) => return Err(error),
    }

    let file = tokio::fs::File::open(&file_path)
        .await
        .map_err(|e| format!("打开待上传文件失败: {e}"))?;

    let body = reqwest::Body::wrap_stream(file_stream(file, total, on_progress));
    let ext = file_name
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "zip" => "application/zip",
        "json" => "application/json",
        _ => "application/octet-stream",
    };
    let part = reqwest::multipart::Part::stream_with_length(body, total)
        .file_name(file_name.clone())
        .mime_str(mime)
        .map_err(|e| format!("设置 MIME 失败: {e}"))?;
    let mut form = reqwest::multipart::Form::new()
        .text("folder", folder)
        .text("file_name", file_name);
    if let Some(channel) = channel {
        form = form.text("channel", channel);
    }
    if let Some(name_type) = upload_name_type {
        form = form.text("upload_name_type", name_type);
    }
    let form = form.part("file", part);

    let url = format!("{}/upload", require_base().await?);
    let mut req = upload_http().post(url).multipart(form);
    if let Some(tok) = token() {
        req = req.bearer_auth(tok);
    }
    let _ = upload_id; // 取消由调用方 drop future 实现
    let resp = tokio::time::timeout(Duration::from_secs(1800), req.send())
        .await
        .map_err(|_| db_err(DbErrorKind::Network, "上传超时（30 分钟）"))?
        .map_err(|e| {
            db_err(
                DbErrorKind::Network,
                format!("上传失败: {}", describe_reqwest_err(&e)),
            )
        })?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        if status == reqwest::StatusCode::UNAUTHORIZED {
            clear_token();
        }
        return Err(upload_api_err(status, &text));
    }
    serde_json::from_str::<ApiResponse>(&text)
        .map_err(|e| db_err(DbErrorKind::Network, format!("上传响应解析失败: {e}")))
}

fn file_stream(
    file: tokio::fs::File,
    total: u64,
    on_progress: Option<UploadProgressFn>,
) -> impl futures_util::Stream<Item = Result<Vec<u8>, std::io::Error>> + Send + 'static {
    use tokio::io::AsyncReadExt;
    futures_util::stream::try_unfold(
        (file, 0u64, total, on_progress),
        move |(mut file, loaded, total, cb)| async move {
            let mut buf = vec![0u8; 256 * 1024];
            let n = file.read(&mut buf).await?;
            if n == 0 {
                return Ok(None);
            }
            buf.truncate(n);
            let loaded = loaded + n as u64;
            if let Some(cb) = &cb {
                cb(loaded, total);
            }
            Ok(Some((buf, (file, loaded, total, cb))))
        },
    )
}

fn describe_reqwest_err(e: &reqwest::Error) -> String {
    use std::error::Error as _;
    let mut msg = e.to_string();
    let mut src = e.source();
    while let Some(s) = src {
        msg.push_str("; ");
        msg.push_str(&s.to_string());
        src = s.source();
    }
    msg
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_mode_appends_marker_without_breaking_version_parse() {
        // GUI 默认 UA：不含 cli 标记
        let gui = client_user_agent();
        assert!(!gui.split_whitespace().any(|p| p == "cli"));

        CLI_MODE.store(true, Ordering::Relaxed);
        let cli = client_user_agent();
        CLI_MODE.store(false, Ordering::Relaxed); // 恢复，避免影响其他测试

        assert!(cli.split_whitespace().any(|p| p == "cli"));
        // 服务端 client_gate 按空格/'(' 截断取版本，标记不能混进版本段
        let version_part = cli.split(|c: char| c == ' ' || c == '(').next().unwrap_or("");
        assert!(version_part.starts_with("sfmmm/"));
        assert!(!version_part.contains("cli"));
    }

    fn results(pairs: &[(&str, Option<u64>)]) -> Vec<(String, Option<u64>)> {
        pairs.iter().map(|(base, ms)| (base.to_string(), *ms)).collect()
    }

    #[test]
    fn pick_best_prefers_fastest_available() {
        let best = pick_best(&results(&[("https://a", Some(300)), ("https://b", Some(120))]));
        assert_eq!(best.as_deref(), Some("https://b"));
    }

    #[test]
    fn pick_best_skips_unreachable_line() {
        // 不可用的线路不参与比较，哪怕线路 1 很慢
        let best = pick_best(&results(&[("https://a", Some(1800)), ("https://b", None)]));
        assert_eq!(best.as_deref(), Some("https://a"));
        // 并列时保持配置顺序（线路 1 优先）
        let tie = pick_best(&results(&[("https://a", Some(200)), ("https://b", Some(200))]));
        assert_eq!(tie.as_deref(), Some("https://a"));
    }

    #[test]
    fn pick_best_handles_ip_direct_only() {
        // 域名全被拦、只有 IP 直连可用（用文档保留地址，避免真实 IP 进仓库）
        let best = pick_best(&results(&[
            ("https://a.example", None),
            ("https://b.example", None),
            ("https://203.0.113.10", Some(2100)),
        ]));
        assert_eq!(best.as_deref(), Some("https://203.0.113.10"));
    }

    #[test]
    fn pick_best_returns_none_when_all_fail() {
        assert_eq!(pick_best(&results(&[("https://a", None), ("https://b", None)])), None);
    }

    #[test]
    fn split_bases_trims_and_keeps_order() {
        assert_eq!(
            crate::env_util::split_bases(" https://a/x/ , https://b/x ,, "),
            vec!["https://a/x".to_string(), "https://b/x".to_string()]
        );
    }

    #[test]
    fn describe_base_returns_host() {
        assert_eq!(describe_base("https://api.example.com/api/user"), "api.example.com");
        assert_eq!(describe_base("https://203.0.113.10/api/user"), "203.0.113.10");
    }
}
